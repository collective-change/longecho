import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { flushPromises, mount } from "@vue/test-utils";
import * as All from "quasar";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import { useAuthStore } from "@/store/store-auth";
import { useOrgsStore } from "@/store/store-orgs";
import { initFeatureFlags, resetFeatureFlags } from "@/utils/featureFlags";
import { CircuitOpenError } from "@/utils/circuitBreaker";
import {
  checkoutMachine,
  reconcileOrgSubscription,
  snapshotOrgBillingBaseline
} from "@/core/fsm";
import {
  PADDLE_V2_SCRIPT_URL,
  paddleSdkCircuitBreaker,
  mapAppLocaleToPaddleLocale,
  resolvePaddleEnvironment,
  resolvePaddleClientConfig,
  subscribePaddleEvents,
  dispatchPaddleEvent,
  loadPaddleScript,
  initializePaddleSdk,
  buildPaddleCheckoutOptions,
  openPaddleCheckoutOverlay,
  resetPaddleSdkState
} from "@/utils/paddle";
import PaddleCheckout from "@/components/Billing/PaddleCheckout.vue";

const { mockRequestCheckoutUrl } = vi.hoisted(() => ({
  mockRequestCheckoutUrl: vi.fn()
}));

vi.mock("@/utils/billing", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    requestCheckoutUrl: (...args) => mockRequestCheckoutUrl(...args)
  };
});

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

function createFakeDom(options = {}) {
  const appendedScripts = [];
  const existingScripts = [];
  let windowPaddle = options.initialPaddle || undefined;

  const documentRef = {
    head: {
      appendChild(el) {
        appendedScripts.push(el);
        existingScripts.push(el);
        if (typeof options.onAppend === "function") {
          options.onAppend(el, appendedScripts.length);
        }
      }
    },
    querySelector(selector) {
      return existingScripts.find((s) => `script[src="${s.src}"]` === selector) || null;
    },
    createElement() {
      const listeners = { load: [], error: [] };
      const el = {
        src: "",
        async: false,
        attrs: {},
        parentNode: {
          removeChild(child) {
            const idx = existingScripts.indexOf(child);
            if (idx >= 0) existingScripts.splice(idx, 1);
          }
        },
        setAttribute(k, v) {
          this.attrs[k] = v;
        },
        addEventListener(type, cb) {
          (listeners[type] ||= []).push(cb);
        },
        removeEventListener(type, cb) {
          const list = listeners[type];
          if (!list) return;
          const idx = list.indexOf(cb);
          if (idx >= 0) list.splice(idx, 1);
        },
        trigger(type) {
          for (const cb of [...(listeners[type] || [])]) cb();
        }
      };
      return el;
    }
  };

  const windowRef = {
    get Paddle() {
      return windowPaddle;
    },
    set Paddle(val) {
      windowPaddle = val;
    }
  };

  return { documentRef, windowRef, appendedScripts, existingScripts };
}

function createPaddleStub(overrides = {}) {
  const envSet = vi.fn();
  const initialize = vi.fn();
  const checkoutOpen = vi.fn();
  return {
    Environment: { set: envSet },
    Initialize: initialize,
    Checkout: { open: checkoutOpen },
    _spies: { envSet, initialize, checkoutOpen },
    ...overrides
  };
}

function mountPaddleCheckout(options = {}) {
  const store = createPinia();
  setActivePinia(store);

  const auth = useAuthStore(store);
  auth.$patch({
    userId: options.userId ?? "user-admin-1",
    user: {
      uid: options.userId ?? "user-admin-1",
      email: "admin@collective-change.org",
      displayName: "Admin User"
    }
  });

  const orgs = useOrgsStore(store);
  const currentOrg = options.org !== undefined
    ? options.org
    : {
        id: "org-1",
        name: "Collective Org",
        superAdmins: ["user-admin-1"],
        subscriptionTier: "community",
        subscriptionStatus: null,
        seatLimit: 1
      };
  orgs.$patch({ currentOrg });

  const i18n = createI18n({
    legacy: true,
    locale: options.locale || "en-us",
    fallbackLocale: "en-us",
    messages
  });

  const wrapper = mount(PaddleCheckout, {
    props: {
      modelValue: options.modelValue ?? true,
      clientToken: options.clientToken !== undefined ? options.clientToken : "test_client_tok_123",
      environment: options.environment || "sandbox",
      reconcileTimeoutMs: options.reconcileTimeoutMs ?? 5000,
      ...(options.props || {})
    },
    global: {
      plugins: [[Quasar, { components }], store, i18n],
      directives: {
        ripple: () => {},
        closePopup: () => {}
      },
      mocks: {
        $route: { params: { orgId: "org-1" } }
      },
      stubs: {
        "router-link": {
          props: ["to"],
          template: "<a :href='to'><slot /></a>"
        },
        QDialog: {
          props: ["modelValue"],
          emits: ["update:modelValue"],
          template: "<div v-if='modelValue' class='q-dialog-stub'><slot /></div>"
        }
      }
    }
  });

  return { wrapper, store, auth, orgs };
}

describe("todo535: Paddle.js v2 Checkout Overlay & Subscription Upgrade Modal", () => {
  let origPaddle;
  let origWindowOpen;

  beforeEach(() => {
    vi.clearAllMocks();
    resetPaddleSdkState();
    resetFeatureFlags();
    origPaddle = window.Paddle;
    origWindowOpen = window.open;
    delete window.Paddle;
  });

  afterEach(() => {
    vi.useRealTimers();
    resetPaddleSdkState();
    resetFeatureFlags();
    if (origPaddle !== undefined) {
      window.Paddle = origPaddle;
    } else {
      delete window.Paddle;
    }
    window.open = origWindowOpen;
  });

  describe("checkoutMachine FSM & Deterministic Reconciliation", () => {
    it("enforces START/RETRY guards requiring orgId and a paid tier", () => {
      expect(checkoutMachine.transition("idle", "START", {}).reason).toBe("guard_failed");
      expect(checkoutMachine.transition("idle", "START", { orgId: "org-1", tier: "community" }).reason).toBe("guard_failed");
      expect(checkoutMachine.transition("idle", "START", { orgId: "org-1", tier: "starter" })).toMatchObject({
        ok: true,
        state: "preparing"
      });
    });

    it("ignores trailing OVERLAY_CLOSED once CHECKOUT_COMPLETED moves into reconciling", () => {
      const s1 = checkoutMachine.assertTransition("preparing", "OVERLAY_OPENED");
      expect(s1).toBe("overlay_open");
      const s2 = checkoutMachine.assertTransition(s1, "CHECKOUT_COMPLETED");
      expect(s2).toBe("reconciling");
      const trailingClose = checkoutMachine.transition(s2, "OVERLAY_CLOSED");
      expect(trailingClose).toMatchObject({ ok: false, reason: "illegal_transition" });
    });

    it("supports timeout -> pending_confirmation -> late RECONCILED -> completed", () => {
      const s1 = checkoutMachine.assertTransition("reconciling", "RECONCILE_TIMEOUT");
      expect(s1).toBe("pending_confirmation");
      const s2 = checkoutMachine.assertTransition(s1, "RECONCILED");
      expect(s2).toBe("completed");
    });

    it("deterministically reconciles tier upgrades, seat limits, and same-tier billing cycle switches", () => {
      const baseline = snapshotOrgBillingBaseline({
        subscriptionTier: "community",
        subscriptionStatus: null,
        seatLimit: 1
      });
      expect(
        reconcileOrgSubscription(
          { subscriptionTier: "starter", subscriptionStatus: "trialing", seatLimit: 1 },
          { tier: "starter", billingCycle: "monthly", minSeatLimit: 5 },
          baseline
        )
      ).toEqual({ reconciled: false, reason: "seat_limit_pending" });

      expect(
        reconcileOrgSubscription(
          { subscriptionTier: "starter", subscriptionStatus: "active", seatLimit: 5 },
          { tier: "starter", billingCycle: "monthly", minSeatLimit: 5 },
          baseline
        )
      ).toEqual({ reconciled: true, reason: "tier_activated" });

      // Same-tier monthly -> annual switch must wait for billingCycle === "annual"
      const activeMonthlyBaseline = snapshotOrgBillingBaseline({
        subscriptionTier: "starter",
        subscriptionStatus: "active",
        billingCycle: "monthly",
        seatLimit: 5,
        lastBillingEventId: "evt_1"
      });
      expect(
        reconcileOrgSubscription(
          {
            subscriptionTier: "starter",
            subscriptionStatus: "active",
            billingCycle: "monthly",
            seatLimit: 5,
            lastBillingEventId: "evt_1"
          },
          { tier: "starter", billingCycle: "annual", minSeatLimit: 5 },
          activeMonthlyBaseline
        )
      ).toEqual({ reconciled: false, reason: "billing_cycle_pending" });

      expect(
        reconcileOrgSubscription(
          {
            subscriptionTier: "starter",
            subscriptionStatus: "active",
            billingCycle: "annual",
            seatLimit: 5,
            lastBillingEventId: "evt_2"
          },
          { tier: "starter", billingCycle: "annual", minSeatLimit: 5 },
          activeMonthlyBaseline
        )
      ).toEqual({ reconciled: true, reason: "billing_cycle_updated" });
    });
  });

  describe("src/utils/paddle.js SDK Loader, Circuit Breaker & Event Bus", () => {
    it("deduplicates concurrent script loads into a single <script> tag", async () => {
      const stubPaddle = createPaddleStub();
      let pendingEl = null;
      const { documentRef, windowRef, appendedScripts } = createFakeDom({
        onAppend(el) {
          pendingEl = el;
        }
      });

      const p1 = loadPaddleScript({ documentRef, windowRef, timeoutMs: 2000 });
      const p2 = loadPaddleScript({ documentRef, windowRef, timeoutMs: 2000 });

      await Promise.resolve();
      await Promise.resolve();

      expect(appendedScripts).toHaveLength(1);
      expect(appendedScripts[0].src).toBe(PADDLE_V2_SCRIPT_URL);
      expect(appendedScripts[0].async).toBe(true);

      windowRef.Paddle = stubPaddle;
      pendingEl.trigger("load");

      const [res1, res2] = await Promise.all([p1, p2]);
      expect(res1).toBe(stubPaddle);
      expect(res2).toBe(stubPaddle);
    });

    it("retries transient script failures with jitter, cleans failed scripts, and trips circuit breaker", async () => {
      const sleeps = [];
      const { documentRef, windowRef, existingScripts } = createFakeDom({
        onAppend(el) {
          queueMicrotask(() => el.trigger("error"));
        }
      });

      for (let i = 0; i < 3; i += 1) {
        await expect(
          loadPaddleScript({
            documentRef,
            windowRef,
            maxAttempts: 2,
            baseDelayMs: 50,
            random: () => 0.5,
            sleep: async (ms) => {
              sleeps.push(ms);
            },
            timeoutMs: 100
          })
        ).rejects.toThrow(/Failed to load Paddle\.js/);
      }

      // 3 calls * 1 retry delay each = 3 jittered sleeps; failed <script> elements cleaned up
      expect(sleeps).toEqual([25, 25, 25]);
      expect(existingScripts).toHaveLength(0);
      expect(paddleSdkCircuitBreaker.isOpen()).toBe(true);

      await expect(
        loadPaddleScript({ documentRef, windowRef })
      ).rejects.toBeInstanceOf(CircuitOpenError);
    });

    it("calls Environment.set('sandbox') before Initialize and initializes idempotently", async () => {
      const callOrder = [];
      const stubPaddle = {
        Environment: {
          set: vi.fn((mode) => callOrder.push(`env:${mode}`))
        },
        Initialize: vi.fn((opts) => callOrder.push(`init:${opts.token}`)),
        Checkout: { open: vi.fn() }
      };
      window.Paddle = stubPaddle;

      await initializePaddleSdk({ token: "test_tok_1", environment: "sandbox" });
      await initializePaddleSdk({ token: "test_tok_1", environment: "sandbox" });

      expect(callOrder).toEqual(["env:sandbox", "init:test_tok_1"]);
      expect(stubPaddle.Environment.set).toHaveBeenCalledTimes(1);
      expect(stubPaddle.Initialize).toHaveBeenCalledTimes(1);
    });

    it("routes Paddle events to active subscribers and isolates faulty listeners", () => {
      const goodSpy = vi.fn();
      const badSpy = vi.fn(() => {
        throw new Error("listener boom");
      });
      const unsubBad = subscribePaddleEvents(badSpy);
      const unsubGood = subscribePaddleEvents(goodSpy);

      dispatchPaddleEvent({ name: "checkout.completed", data: { transaction_id: "txn_99" } });
      expect(badSpy).toHaveBeenCalledTimes(1);
      expect(goodSpy).toHaveBeenCalledWith(
        expect.objectContaining({ name: "checkout.completed" })
      );

      unsubGood();
      unsubBad();
      dispatchPaddleEvent({ name: "checkout.closed" });
      expect(goodSpy).toHaveBeenCalledTimes(1);
    });

    it("maps locales, environments, client config, and checkout options accurately", () => {
      expect(mapAppLocaleToPaddleLocale("en-us")).toBe("en");
      expect(mapAppLocaleToPaddleLocale("zh-tw")).toBe("zh-Hant");
      expect(mapAppLocaleToPaddleLocale("zh-cn")).toBe("zh-Hans");
      expect(mapAppLocaleToPaddleLocale("ja")).toBe("ja");
      expect(mapAppLocaleToPaddleLocale("es")).toBe("es");

      expect(resolvePaddleEnvironment({ clientToken: "test_abc" })).toBe("sandbox");
      expect(resolvePaddleEnvironment({ clientToken: "live_abc" })).toBe("production");
      expect(
        resolvePaddleClientConfig({
          session: { clientToken: "test_from_fn", sandbox: true },
          env: {}
        })
      ).toEqual({
        token: "test_from_fn",
        environment: "sandbox",
        isSandbox: true
      });

      expect(
        buildPaddleCheckoutOptions({
          transactionId: "txn_server_123",
          priceId: "pri_ignored",
          locale: "zh-tw"
        })
      ).toEqual({
        transactionId: "txn_server_123",
        settings: {
          displayMode: "overlay",
          theme: "light",
          locale: "zh-Hant",
          allowLogout: false
        }
      });

      expect(
        buildPaddleCheckoutOptions({
          priceId: "pri_starter_mo",
          orgId: "org-1",
          userId: "u-1",
          tier: "starter",
          billingCycle: "monthly",
          customerEmail: "admin@example.com",
          locale: "en-us"
        })
      ).toEqual({
        items: [{ priceId: "pri_starter_mo", quantity: 1 }],
        customData: {
          orgId: "org-1",
          userId: "u-1",
          tier: "starter",
          billingCycle: "monthly"
        },
        customer: { email: "admin@example.com" },
        settings: {
          displayMode: "overlay",
          theme: "light",
          locale: "en",
          allowLogout: false
        }
      });

      expect(buildPaddleCheckoutOptions({})).toBeNull();
    });

    it("opens Paddle.Checkout.open via openPaddleCheckoutOverlay", async () => {
      const stubPaddle = createPaddleStub();
      window.Paddle = stubPaddle;
      const checkoutOptions = buildPaddleCheckoutOptions({ transactionId: "txn_1" });
      const res = await openPaddleCheckoutOverlay({
        token: "live_tok",
        environment: "production",
        checkoutOptions
      });
      expect(res).toEqual({ mode: "overlay" });
      expect(stubPaddle._spies.checkoutOpen).toHaveBeenCalledWith(checkoutOptions);
    });

    it("honors shouldCancel in openPaddleCheckoutOverlay without calling Paddle.Checkout.open", async () => {
      const stubPaddle = createPaddleStub();
      window.Paddle = stubPaddle;
      const checkoutOptions = buildPaddleCheckoutOptions({ transactionId: "txn_cancel_late" });
      const res = await openPaddleCheckoutOverlay({
        token: "test_tok",
        environment: "sandbox",
        checkoutOptions,
        shouldCancel: () => true
      });
      expect(res).toEqual({ mode: "cancelled" });
      expect(stubPaddle._spies.checkoutOpen).not.toHaveBeenCalled();
    });
  });

  describe("PaddleCheckout.vue Component Integration", () => {
    it("defaults to recommended next tier, toggles annual pricing, and disables exact current plan", async () => {
      const { wrapper } = mountPaddleCheckout({
        org: {
          id: "org-1",
          name: "Collective Org",
          superAdmins: ["user-admin-1"],
          subscriptionTier: "starter",
          subscriptionStatus: "active",
          billingCycle: "monthly",
          seatLimit: 5
        }
      });

      // Recommended next tier after starter is growth
      expect(wrapper.vm.selectedTier).toBe("growth");
      expect(wrapper.find("[data-test='paddle-sandbox-badge']").exists()).toBe(true);

      // Monthly price for starter is $29; switching to annual updates prices to $290
      expect(wrapper.find("[data-test='plan-card-starter']").text()).toContain("$29");
      wrapper.vm.selectedBillingCycle = "annual";
      await flushPromises();
      expect(wrapper.find("[data-test='plan-card-starter']").text()).toContain("$290");

      // Selecting exact current active plan disables checkout button
      await wrapper.find("[data-test='plan-card-starter']").trigger("click");
      wrapper.vm.selectedBillingCycle = "monthly";
      await flushPromises();
      expect(wrapper.find("[data-test='paddle-checkout-btn']").attributes("disabled")).toBeDefined();
    });

    it("enforces admin-only RBAC guard for non-admin members", () => {
      const { wrapper } = mountPaddleCheckout({
        userId: "regular-member-2"
      });
      expect(wrapper.find("[data-test='paddle-admin-only-banner']").exists()).toBe(true);
      expect(wrapper.find("[data-test='paddle-checkout-btn']").attributes("disabled")).toBeDefined();
    });

    it("completes full Paddle.js overlay lifecycle and reconciles when webhook updates org", async () => {
      const stubPaddle = createPaddleStub();
      window.Paddle = stubPaddle;

      mockRequestCheckoutUrl.mockResolvedValueOnce({
        checkoutUrl: "https://sandbox-buy.paddle.com/txn_live_overlay",
        provider: "paddle",
        sandbox: true,
        transactionId: "txn_live_overlay",
        priceId: "pri_growth_mo"
      });

      const { wrapper, orgs } = mountPaddleCheckout();
      await wrapper.find("[data-test='plan-card-growth']").trigger("click");
      await wrapper.find("[data-test='paddle-checkout-btn']").trigger("click");
      await flushPromises();

      expect(mockRequestCheckoutUrl).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: "org-1",
          tier: "growth",
          billingCycle: "monthly",
          idempotencyKey: expect.any(String)
        })
      );
      expect(stubPaddle._spies.environment?.set ?? stubPaddle._spies.envSet).toHaveBeenCalledWith("sandbox");
      expect(stubPaddle._spies.checkoutOpen).toHaveBeenCalledWith({
        transactionId: "txn_live_overlay",
        settings: {
          displayMode: "overlay",
          theme: "light",
          locale: "en",
          allowLogout: false
        }
      });
      expect(wrapper.find("[data-test='checkout-overlay-open']").exists()).toBe(true);
      expect(wrapper.emitted("checkout-opened")).toBeTruthy();

      // Simulate Paddle checkout.completed followed by a trailing checkout.closed event
      const initializedArgs = stubPaddle._spies.initialize.mock.calls[0][0];
      initializedArgs.eventCallback({
        name: "checkout.completed",
        data: { transaction_id: "txn_live_overlay" }
      });
      initializedArgs.eventCallback({
        name: "checkout.closed",
        data: { transaction_id: "txn_live_overlay" }
      });
      await flushPromises();

      expect(wrapper.find("[data-test='checkout-reconciling']").exists()).toBe(true);
      expect(wrapper.emitted("checkout-completed")).toBeTruthy();
      expect(wrapper.emitted("checkout-closed")).toBeFalsy();

      // Simulate authoritative Firestore webhook landing in useOrgsStore
      orgs.$patch({
        currentOrg: {
          id: "org-1",
          name: "Collective Org",
          superAdmins: ["user-admin-1"],
          subscriptionTier: "growth",
          subscriptionStatus: "active",
          billingCycle: "monthly",
          seatLimit: 20,
          lastBillingEventId: "evt_paddle_100"
        }
      });
      await flushPromises();

      expect(wrapper.find("[data-test='checkout-completed']").exists()).toBe(true);
      expect(wrapper.emitted("subscription-reconciled")).toBeTruthy();
      expect(wrapper.emitted("subscription-reconciled")[0][0]).toMatchObject({
        orgId: "org-1",
        tier: "growth",
        billingCycle: "monthly",
        reason: "tier_activated"
      });
    });

    it("returns cleanly to idle when user closes overlay before completing payment", async () => {
      const stubPaddle = createPaddleStub();
      window.Paddle = stubPaddle;

      mockRequestCheckoutUrl.mockResolvedValueOnce({
        checkoutUrl: "https://buy.paddle.com/txn_cancel_1",
        provider: "paddle",
        transactionId: "txn_cancel_1"
      });

      const { wrapper } = mountPaddleCheckout();
      await wrapper.find("[data-test='paddle-checkout-btn']").trigger("click");
      await flushPromises();

      expect(wrapper.find("[data-test='checkout-overlay-open']").exists()).toBe(true);

      const initializedArgs = stubPaddle._spies.initialize.mock.calls[0][0];
      initializedArgs.eventCallback({
        name: "checkout.closed",
        data: { transaction_id: "txn_cancel_1" }
      });
      await flushPromises();

      expect(wrapper.vm.fsmState).toBe("idle");
      expect(wrapper.emitted("checkout-closed")).toBeTruthy();
      expect(wrapper.find("[data-test='paddle-checkout-btn']").attributes("disabled")).toBeUndefined();
    });

    it("transitions to pending_confirmation on reconciliation timeout and still accepts late webhook", async () => {
      vi.useFakeTimers();
      const stubPaddle = createPaddleStub();
      window.Paddle = stubPaddle;

      mockRequestCheckoutUrl.mockResolvedValueOnce({
        checkoutUrl: "https://buy.paddle.com/txn_slow_1",
        provider: "paddle",
        transactionId: "txn_slow_1"
      });

      const { wrapper, orgs } = mountPaddleCheckout({ reconcileTimeoutMs: 1000 });
      await wrapper.find("[data-test='paddle-checkout-btn']").trigger("click");
      await flushPromises();

      const initializedArgs = stubPaddle._spies.initialize.mock.calls[0][0];
      initializedArgs.eventCallback({
        name: "checkout.completed",
        data: { transaction_id: "txn_slow_1" }
      });
      await flushPromises();

      expect(wrapper.find("[data-test='checkout-reconciling']").exists()).toBe(true);

      vi.advanceTimersByTime(1000);
      await flushPromises();
      expect(wrapper.find("[data-test='checkout-pending-confirmation']").exists()).toBe(true);

      // Late webhook arrives
      orgs.$patch({
        currentOrg: {
          id: "org-1",
          name: "Collective Org",
          superAdmins: ["user-admin-1"],
          subscriptionTier: "starter",
          subscriptionStatus: "active",
          billingCycle: "monthly",
          seatLimit: 5
        }
      });
      await flushPromises();
      expect(wrapper.find("[data-test='checkout-completed']").exists()).toBe(true);
    });

    it("exposes Retry with same idempotencyKey and hosted fallback link when Paddle.js SDK fails", async () => {
      // Force circuit breaker open so overlay fails deterministically
      paddleSdkCircuitBreaker.failureThreshold = 1;
      try {
        await loadPaddleScript({
          documentRef: {
            head: {
              appendChild(el) {
                queueMicrotask(() => el.trigger("error"));
              }
            },
            querySelector: () => null,
            createElement: createFakeDom().documentRef.createElement
          },
          windowRef: {},
          maxAttempts: 1
        });
      } catch {
        /* expected */
      }

      mockRequestCheckoutUrl.mockResolvedValue({
        checkoutUrl: "https://checkout.paddle.com/fallback/txn_1",
        provider: "paddle",
        transactionId: "txn_1"
      });

      const { wrapper } = mountPaddleCheckout();
      await wrapper.find("[data-test='paddle-checkout-btn']").trigger("click");
      await flushPromises();

      expect(wrapper.find("[data-test='checkout-error']").exists()).toBe(true);
      expect(wrapper.find("[data-test='paddle-fallback-link']").attributes("href")).toBe(
        "https://checkout.paddle.com/fallback/txn_1"
      );

      const firstKey = mockRequestCheckoutUrl.mock.calls[0][0].idempotencyKey;

      // Retry reuses the exact same idempotencyKey for the same target
      await wrapper.find("[data-test='paddle-retry-btn']").trigger("click");
      await flushPromises();
      const secondKey = mockRequestCheckoutUrl.mock.calls[1][0].idempotencyKey;
      expect(secondKey).toBe(firstKey);
    });

    it("falls back cleanly to hosted checkout when paddleCheckoutOverlay flag is disabled", async () => {
      initFeatureFlags({ flags: { paddleCheckoutOverlay: { enabled: false } } });
      const openSpy = vi.fn();
      window.open = openSpy;

      mockRequestCheckoutUrl.mockResolvedValueOnce({
        checkoutUrl: "https://checkout.paddle.com/hosted/txn_9",
        provider: "paddle"
      });

      const { wrapper } = mountPaddleCheckout();
      await wrapper.find("[data-test='paddle-checkout-btn']").trigger("click");
      await flushPromises();

      expect(openSpy).toHaveBeenCalledWith(
        "https://checkout.paddle.com/hosted/txn_9",
        "_blank",
        "noopener"
      );
      expect(wrapper.find("[data-test='checkout-redirected']").exists()).toBe(true);
    });

    it("aborts cleanly when modal closes while requestCheckoutUrl is still pending", async () => {
      const stubPaddle = createPaddleStub();
      window.Paddle = stubPaddle;

      let resolveSession;
      mockRequestCheckoutUrl.mockImplementationOnce(
        () => new Promise((resolve) => { resolveSession = resolve; })
      );

      const { wrapper } = mountPaddleCheckout();
      await wrapper.find("[data-test='paddle-checkout-btn']").trigger("click");
      expect(wrapper.vm.fsmState).toBe("preparing");

      await wrapper.setProps({ modelValue: false });
      await flushPromises();
      expect(wrapper.vm.fsmState).toBe("idle");

      resolveSession({
        checkoutUrl: "https://sandbox-buy.paddle.com/txn_stale_1",
        provider: "paddle",
        sandbox: true,
        transactionId: "txn_stale_1"
      });
      await flushPromises();

      expect(stubPaddle._spies.checkoutOpen).not.toHaveBeenCalled();
      expect(wrapper.emitted("checkout-opened")).toBeFalsy();
      expect(wrapper.emitted("checkout-error")).toBeFalsy();
      expect(wrapper.vm.fsmState).toBe("idle");
    });

    it("aborts cleanly via shouldCancel when modal closes while Paddle.js SDK is loading", async () => {
      const stubPaddle = createPaddleStub();
      let resolveInitLoad;
      const origCreateElement = document.createElement.bind(document);
      const createdScripts = [];
      const createElementSpy = vi.spyOn(document, "createElement").mockImplementation((tag) => {
        if (String(tag).toLowerCase() === "script") {
          const fakeScript = {
            src: "",
            async: false,
            attrs: {},
            listeners: {},
            parentNode: { removeChild: vi.fn() },
            setAttribute(k, v) {
              this.attrs[k] = v;
            },
            addEventListener(type, cb) {
              (this.listeners[type] ||= []).push(cb);
            },
            removeEventListener(type, cb) {
              const list = this.listeners[type] || [];
              const idx = list.indexOf(cb);
              if (idx >= 0) list.splice(idx, 1);
            }
          };
          createdScripts.push(fakeScript);
          resolveInitLoad = () => {
            window.Paddle = stubPaddle;
            for (const cb of [...(fakeScript.listeners.load || [])]) cb();
          };
          return fakeScript;
        }
        return origCreateElement(tag);
      });
      const appendSpy = vi.spyOn(document.head, "appendChild").mockImplementation((node) => node);

      try {
        mockRequestCheckoutUrl.mockResolvedValueOnce({
          checkoutUrl: "https://sandbox-buy.paddle.com/txn_inflight_1",
          provider: "paddle",
          sandbox: true,
          transactionId: "txn_inflight_1"
        });

        const { wrapper } = mountPaddleCheckout();
        await wrapper.find("[data-test='paddle-checkout-btn']").trigger("click");
        await flushPromises();

        expect(createdScripts).toHaveLength(1);
        expect(wrapper.vm.fsmState).toBe("preparing");

        await wrapper.setProps({ modelValue: false });
        await flushPromises();
        expect(wrapper.vm.fsmState).toBe("idle");

        resolveInitLoad();
        await flushPromises();

        expect(stubPaddle._spies.checkoutOpen).not.toHaveBeenCalled();
        expect(wrapper.emitted("checkout-opened")).toBeFalsy();
        expect(wrapper.vm.unsubscribePaddle).toBeNull();
        expect(wrapper.vm.fsmState).toBe("idle");

        // Verify no dangling listener reacts to subsequent Paddle events
        dispatchPaddleEvent({ name: "checkout.completed", data: { transaction_id: "txn_inflight_1" } });
        await flushPromises();
        expect(wrapper.emitted("checkout-completed")).toBeFalsy();
        expect(wrapper.vm.fsmState).toBe("idle");
      } finally {
        createElementSpy.mockRestore();
        appendSpy.mockRestore();
      }
    });

    it("resets error state and clears error/fallback when switching billing cycle", async () => {
      mockRequestCheckoutUrl.mockRejectedValueOnce(new Error("Temporary billing outage"));

      const { wrapper } = mountPaddleCheckout();
      await wrapper.find("[data-test='paddle-checkout-btn']").trigger("click");
      await flushPromises();

      expect(wrapper.vm.fsmState).toBe("error");
      expect(wrapper.vm.errorMessage).toContain("Temporary billing outage");
      wrapper.vm.fallbackCheckoutUrl = "https://checkout.paddle.com/stale";

      wrapper.vm.selectedBillingCycle = "annual";
      await flushPromises();

      expect(wrapper.vm.fsmState).toBe("idle");
      expect(wrapper.vm.errorMessage).toBe("");
      expect(wrapper.vm.fallbackCheckoutUrl).toBe("");
    });

    it("handles synchronous checkout.error emitted inside Paddle.Checkout.open without getting stuck in overlay_open", async () => {
      let capturedCallback = null;
      const stubPaddle = {
        Environment: { set: vi.fn() },
        Initialize: vi.fn((opts) => {
          capturedCallback = opts.eventCallback;
        }),
        Checkout: {
          open: vi.fn(() => {
            capturedCallback({
              name: "checkout.error",
              data: { transaction_id: "txn_sync_err" },
              error: { detail: "Invalid price configuration" }
            });
          })
        }
      };
      window.Paddle = stubPaddle;

      mockRequestCheckoutUrl.mockResolvedValueOnce({
        checkoutUrl: "https://sandbox-buy.paddle.com/txn_sync_err",
        provider: "paddle",
        sandbox: true,
        transactionId: "txn_sync_err"
      });

      const { wrapper } = mountPaddleCheckout();
      await wrapper.find("[data-test='paddle-checkout-btn']").trigger("click");
      await flushPromises();

      expect(wrapper.vm.fsmState).toBe("error");
      expect(wrapper.find("[data-test='checkout-error']").exists()).toBe(true);
      expect(wrapper.text()).toContain("Invalid price configuration");
      expect(wrapper.emitted("checkout-error")).toBeTruthy();
      expect(wrapper.emitted("checkout-opened")).toBeFalsy();
    });

    it("transitions from error -> redirected -> completed when clicking hosted fallback link", async () => {
      paddleSdkCircuitBreaker.failureThreshold = 1;
      try {
        await loadPaddleScript({
          documentRef: {
            head: {
              appendChild(el) {
                queueMicrotask(() => el.trigger("error"));
              }
            },
            querySelector: () => null,
            createElement: createFakeDom().documentRef.createElement
          },
          windowRef: {},
          maxAttempts: 1
        });
      } catch {
        /* expected */
      }

      mockRequestCheckoutUrl.mockResolvedValueOnce({
        checkoutUrl: "https://checkout.paddle.com/fallback/txn_link_1",
        provider: "paddle",
        transactionId: "txn_link_1"
      });

      const { wrapper, orgs } = mountPaddleCheckout();
      await wrapper.find("[data-test='paddle-checkout-btn']").trigger("click");
      await flushPromises();

      expect(wrapper.vm.fsmState).toBe("error");
      await wrapper.find("[data-test='paddle-fallback-link']").trigger("click");
      await flushPromises();

      expect(wrapper.vm.fsmState).toBe("redirected");
      expect(wrapper.find("[data-test='checkout-redirected']").exists()).toBe(true);

      orgs.$patch({
        currentOrg: {
          id: "org-1",
          name: "Collective Org",
          superAdmins: ["user-admin-1"],
          subscriptionTier: "starter",
          subscriptionStatus: "active",
          billingCycle: "monthly",
          seatLimit: 5,
          lastBillingEventId: "evt_fallback_1"
        }
      });
      await flushPromises();

      expect(wrapper.vm.fsmState).toBe("completed");
      expect(wrapper.find("[data-test='checkout-completed']").exists()).toBe(true);
    });

    it("localizes in zh-tw and en-us with zero Chinese in en-us, pure zh-tw seat labels, and no duplicate i18n keys", () => {
      const zhWrapper = mountPaddleCheckout({ locale: "zh-tw" }).wrapper;
      expect(zhWrapper.text()).toContain("升級工作區方案");
      expect(zhWrapper.text()).toContain("前往結帳");
      expect(zhWrapper.text()).toContain("最多 1 個席位");
      expect(zhWrapper.text()).toContain("最多 5 個席位");
      expect(zhWrapper.text()).not.toContain("1 seat");
      expect(zhWrapper.text()).not.toContain("seats");

      const enWrapper = mountPaddleCheckout({ locale: "en-us" }).wrapper;
      expect(enWrapper.text()).toContain("Upgrade Workspace Plan");
      expect(enWrapper.text()).toContain("Continue to Checkout");
      expect(enWrapper.text()).toContain("Up to 1 seat");
      expect(enWrapper.text()).toContain("Up to 5 seats");
      expect(/[\u4e00-\u9fff]/.test(enWrapper.text())).toBe(false);

      const enSrc = fs.readFileSync(path.resolve(process.cwd(), "src/i18n/en-us/index.js"), "utf8");
      const zhSrc = fs.readFileSync(path.resolve(process.cwd(), "src/i18n/zh-tw/index.js"), "utf8");
      expect(/[\u4e00-\u9fff]/.test(enSrc)).toBe(false);

      // Verify no duplicate top-level keys in en-us or zh-tw
      for (const [label, src] of [["en-us", enSrc], ["zh-tw", zhSrc]]) {
        const seen = new Set();
        const dupes = [];
        for (const line of src.split(/\r?\n/)) {
          const m = line.match(/^  (?:"([^"]+)"|([A-Za-z0-9_]+))\s*:/);
          if (!m) continue;
          const k = m[1] || m[2];
          if (seen.has(k)) dupes.push(k);
          seen.add(k);
        }
        expect(dupes, `duplicate keys in ${label}`).toEqual([]);
      }
    });
  });
});
