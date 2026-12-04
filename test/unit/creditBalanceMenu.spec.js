import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { flushPromises, mount } from "@vue/test-utils";
import * as All from "quasar";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import { useAuthStore } from "@/store/store-auth";
import { useUsersStore } from "@/store/store-users";
import { useOrgsStore } from "@/store/store-orgs";
import { useModelStore } from "@/store/store-model";
import { useActionsStore } from "@/store/store-actions";
import { useAdHocDocsStore } from "@/store/store-adHocDocs";
import { useChatsStore } from "@/store/store-chats";
import { initFeatureFlags, resetFeatureFlags } from "@/utils/featureFlags";
import { PROTECTED_ORG_BILLING_FIELDS } from "@/utils/rbac";
import { dispatchPaddleEvent, resetPaddleSdkState } from "@/utils/paddle";
import {
  ALLOWED_TOPUP_AMOUNTS_USD,
  AUTO_RELOAD_PREF_SCHEMA_VERSION,
  CREDIT_TOPUP_PACKAGES,
  CREDIT_WALLET_UI_SCHEMA_VERSION,
  DEFAULT_STORAGE_QUOTA_BYTES,
  ORG_CREDIT_BALANCE_MENU_FLAG,
  TIER_STORAGE_QUOTA_BYTES,
  buildAutoReloadOrgUpdate,
  extractAutoReloadPreference,
  extractOrgWalletSummary,
  formatCredits,
  formatStorageBytes,
  formatStorageUsage,
  resolveStorageQuotaBytes
} from "@/utils/creditWallet";
import OrgAccountMenu from "@/components/Billing/OrgAccountMenu.vue";
import CreditTopUpModal from "@/components/Billing/CreditTopUpModal.vue";
import EditOrg from "@/components/Orgs/Modals/EditOrg.vue";
import Layout from "@/layouts/Layout.vue";

const { mockRequestCreditTopUpCheckout, mockOrgsRepoUpdateOrg } = vi.hoisted(() => ({
  mockRequestCreditTopUpCheckout: vi.fn(),
  mockOrgsRepoUpdateOrg: vi.fn()
}));

vi.mock("@/utils/billing", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    requestCreditTopUpCheckout: (...args) => mockRequestCreditTopUpCheckout(...args)
  };
});

vi.mock("@/repositories", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    orgsRepository: {
      ...actual.orgsRepository,
      updateOrg: (...args) => mockOrgsRepoUpdateOrg(...args)
    }
  };
});

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

function createPaddleStub() {
  const envSet = vi.fn();
  const initialize = vi.fn();
  const checkoutOpen = vi.fn();
  return {
    Environment: { set: envSet },
    Initialize: initialize,
    Checkout: { open: checkoutOpen },
    _spies: { envSet, initialize, checkoutOpen }
  };
}

function createTestI18n(locale = "en-us") {
  return createI18n({
    legacy: true,
    locale,
    fallbackLocale: "en-us",
    messages
  });
}

const QMenuInlineStub = {
  name: "QMenu",
  props: ["modelValue"],
  emits: ["update:modelValue"],
  methods: {
    updatePosition() {},
    show() {},
    hide() {},
    toggle() {}
  },
  template: "<div class='q-menu-stub' data-testid='org-account-menu'><slot /></div>"
};

const QDialogInlineStub = {
  name: "QDialog",
  props: ["modelValue"],
  emits: ["update:modelValue"],
  template: "<div v-if='modelValue' class='q-dialog-stub'><slot /></div>"
};

function mountLayoutWithOrg({
  org = {
    id: "org-1",
    name: "Collective Action Lab",
    nameSlug: "collective-action-lab",
    users: ["admin-1"],
    superAdmins: ["admin-1"],
    roles: { "admin-1": "admin" },
    subscriptionTier: "starter",
    wallet: {
      schemaVersion: 1,
      balanceCredits: 142.5,
      reservedCredits: 0,
      storageBytes: 18 * 1024 * 1024
    },
    creditAutoReload: {
      schemaVersion: 1,
      enabled: true,
      packageUsd: 50,
      thresholdCredits: 25
    }
  },
  loggedIn = true,
  locale = "en-us"
} = {}) {
  const store = createPinia();
  setActivePinia(store);

  useAuthStore(store).$patch({
    loggedIn,
    userId: loggedIn ? "admin-1" : null,
    user: loggedIn
      ? { uid: "admin-1", email: "lead@collective-change.org", displayName: "Lead Admin" }
      : null
  });
  useUsersStore(store).$patch({
    currentUser: loggedIn ? { email: "lead@collective-change.org", displayName: "Lead Admin" } : null
  });
  Object.assign(useUsersStore(store), {
    bindCurrentUser: () => Promise.resolve(),
    unbindCurrentUser: () => {},
    bindCurrentOrgUsers: () => Promise.resolve()
  });

  useOrgsStore(store).$patch({
    currentOrg: org,
    orgs: org ? [org] : []
  });
  Object.assign(useOrgsStore(store), {
    bindCurrentOrg: () => Promise.resolve(),
    unbindCurrentOrg: () => {}
  });

  useModelStore(store).$patch({ currentModel: { id: "model-1", name: "Baseline" }, nodes: [] });
  Object.assign(useModelStore(store), {
    unbindCurrentModel: () => {},
    unbindNodes: () => {}
  });
  Object.assign(useActionsStore(store), { unbindMatchingActions: () => {} });
  useAdHocDocsStore(store).$patch({ appSummary: {}, exchangeRates: {} });
  Object.assign(useAdHocDocsStore(store), {
    bindAppSummary: () => Promise.resolve(),
    bindExchangeRates: () => Promise.resolve(),
    unbindAppSummary: () => {},
    unbindExchangeRates: () => {}
  });
  useChatsStore(store).$patch({ unreadChats: [] });
  Object.assign(useChatsStore(store), { bindUnreadChats: () => Promise.resolve() });

  const wrapper = mount(Layout, {
    global: {
      plugins: [[Quasar, { components }], store, createTestI18n(locale)],
      directives: {
        ripple: () => {},
        closePopup: () => {}
      },
      mocks: {
        $q: {
          screen: {
            gt: { xs: true, sm: true, md: true },
            lt: { md: false, sm: false },
            width: 1440,
            height: 900
          },
          dark: { isActive: false },
          cookies: { has: () => false, get: () => null, set: () => {} },
          lang: { getLocale: () => "en-US", set: () => {} },
          notify: vi.fn()
        },
        $route: {
          path: "/org/collective-action-lab/model/org-1/model-1",
          params: { orgNameSlug: "collective-action-lab", orgId: "org-1", modelId: "model-1" }
        }
      },
      stubs: {
        "router-link": { props: ["to"], template: "<a><slot /></a>" },
        "router-view": { template: "<div class='router-view'><slot /></div>" },
        "unread-messages": true,
        QMenu: QMenuInlineStub,
        QDialog: QDialogInlineStub
      }
    }
  });

  return { wrapper, store };
}

function mountCreditTopUpModal(options = {}) {
  const store = createPinia();
  setActivePinia(store);

  const userId = options.userId ?? "admin-1";
  useAuthStore(store).$patch({
    loggedIn: true,
    userId,
    user: {
      uid: userId,
      email: "admin@collective-change.org",
      displayName: "Admin User"
    }
  });

  const defaultOrg = {
    id: "org-1",
    name: "Collective Org",
    users: ["admin-1", "viewer-1"],
    superAdmins: ["admin-1"],
    roles: { "admin-1": "admin", "viewer-1": "viewer" },
    subscriptionTier: "starter",
    wallet: {
      schemaVersion: 1,
      balanceCredits: 40,
      reservedCredits: 0,
      storageBytes: 25 * 1024 * 1024
    },
    creditAutoReload: {
      schemaVersion: 1,
      enabled: false,
      packageUsd: 50,
      thresholdCredits: 25
    }
  };

  const org = options.org !== undefined ? options.org : defaultOrg;
  useOrgsStore(store).$patch({ currentOrg: org, orgs: org ? [org] : [] });

  const notifySpy = vi.fn();
  const wrapper = mount(CreditTopUpModal, {
    props: {
      modelValue: options.modelValue ?? true,
      clientToken: options.clientToken !== undefined ? options.clientToken : "test_client_tok_638",
      environment: options.environment || "sandbox",
      reconcileTimeoutMs: options.reconcileTimeoutMs ?? 5000,
      ...(options.props || {})
    },
    global: {
      plugins: [[Quasar, { components }], store, createTestI18n(options.locale || "en-us")],
      directives: {
        ripple: () => {},
        closePopup: () => {}
      },
      mocks: {
        $q: {
          dark: { isActive: false },
          notify: notifySpy
        },
        $route: { params: { orgId: "org-1" } }
      },
      stubs: {
        QDialog: QDialogInlineStub
      }
    }
  });

  return { wrapper, store, notifySpy };
}

describe("todo638: Organization Credit Balance, Storage Usage Menu & Paddle Top-Up Modal", () => {
  let origPaddle;
  let origWindowOpen;

  beforeEach(() => {
    vi.clearAllMocks();
    resetFeatureFlags();
    resetPaddleSdkState();
    origPaddle = window.Paddle;
    origWindowOpen = window.open;
    window.open = vi.fn();
    mockOrgsRepoUpdateOrg.mockResolvedValue({});
  });

  afterEach(() => {
    window.Paddle = origPaddle;
    window.open = origWindowOpen;
    resetFeatureFlags();
    resetPaddleSdkState();
  });

  describe("creditWallet.js utility (expand/contract parsing & formatting)", () => {
    it("defines prepaid packages for $10, $50, $100, and $200", () => {
      expect(ALLOWED_TOPUP_AMOUNTS_USD).toEqual([10, 50, 100, 200]);
      expect(CREDIT_TOPUP_PACKAGES).toHaveLength(4);
      expect(CREDIT_TOPUP_PACKAGES.map((p) => p.amountUsd)).toEqual([10, 50, 100, 200]);
    });

    it("parses nested v1 wallet, flat legacy fields, and pre-wallet orgs safely", () => {
      const nested = extractOrgWalletSummary({
        subscriptionTier: "growth",
        wallet: { balanceCredits: 250.75, reservedCredits: 2.5, storageBytes: 512 * 1024 * 1024 }
      });
      expect(nested).toEqual({
        schemaVersion: CREDIT_WALLET_UI_SCHEMA_VERSION,
        balanceCredits: 250.75,
        reservedCredits: 2.5,
        storageBytes: 512 * 1024 * 1024,
        storageQuotaBytes: TIER_STORAGE_QUOTA_BYTES.growth,
        hasWalletData: true
      });

      const flat = extractOrgWalletSummary({
        balanceCredits: 12.25,
        storageBytes: 2048,
        storageQuotaBytes: 100 * 1024 * 1024
      });
      expect(flat.balanceCredits).toBe(12.25);
      expect(flat.storageBytes).toBe(2048);
      expect(flat.storageQuotaBytes).toBe(100 * 1024 * 1024);
      expect(flat.hasWalletData).toBe(true);

      const legacy = extractOrgWalletSummary({ id: "org-legacy", name: "Old Org" });
      expect(legacy.balanceCredits).toBe(0);
      expect(legacy.storageBytes).toBe(0);
      expect(legacy.storageQuotaBytes).toBe(DEFAULT_STORAGE_QUOTA_BYTES);
      expect(legacy.hasWalletData).toBe(false);

      const negativeSanitized = extractOrgWalletSummary({ balanceCredits: -10, storageBytes: -5 });
      expect(negativeSanitized.balanceCredits).toBe(0);
      expect(negativeSanitized.storageBytes).toBe(0);
    });

    it("resolves explicit storageQuotaBytes over tier-based defaults", () => {
      expect(resolveStorageQuotaBytes({ wallet: { storageQuotaBytes: 2 * 1024 ** 3 } })).toBe(
        2 * 1024 ** 3
      );
      expect(resolveStorageQuotaBytes({ subscriptionTier: "community" })).toBe(
        TIER_STORAGE_QUOTA_BYTES.community
      );
      expect(resolveStorageQuotaBytes(null)).toBe(DEFAULT_STORAGE_QUOTA_BYTES);
    });

    it("formats credits and storage usage cleanly", () => {
      expect(formatCredits(0)).toBe("0");
      expect(formatCredits(1250.5)).toBe("1,250.5");
      expect(formatCredits(0.0025)).toBe("0.0025");

      expect(formatStorageBytes(0)).toBe("0 B");
      expect(formatStorageBytes(512)).toBe("512 B");
      expect(formatStorageBytes(1536)).toBe("1.5 KB");
      expect(formatStorageBytes(18 * 1024 * 1024)).toBe("18 MB");
      expect(formatStorageUsage(18 * 1024 * 1024, 5 * 1024 ** 3)).toBe("18 MB / 5 GB");
    });

    it("parses and builds schema-versioned auto-reload preferences without protected billing keys", () => {
      expect(extractAutoReloadPreference(null)).toEqual({
        schemaVersion: AUTO_RELOAD_PREF_SCHEMA_VERSION,
        enabled: false,
        packageUsd: 50,
        thresholdCredits: 25
      });

      expect(
        extractAutoReloadPreference({
          autoReloadEnabled: true,
          autoReloadPackageUsd: 100,
          autoReloadThresholdCredits: 40
        })
      ).toEqual({
        schemaVersion: AUTO_RELOAD_PREF_SCHEMA_VERSION,
        enabled: true,
        packageUsd: 100,
        thresholdCredits: 40
      });

      const patch = buildAutoReloadOrgUpdate({
        enabled: true,
        packageUsd: 200,
        thresholdCredits: 30,
        nowMs: 1700000000000
      });
      expect(patch).toEqual({
        creditAutoReload: {
          schemaVersion: 1,
          enabled: true,
          packageUsd: 200,
          thresholdCredits: 30,
          updatedAtMs: 1700000000000
        }
      });

      for (const protectedKey of PROTECTED_ORG_BILLING_FIELDS) {
        expect(Object.keys(patch)).not.toContain(protectedKey);
      }
      expect(Object.keys(patch)).not.toContain("balanceCredits");
      expect(Object.keys(patch)).not.toContain("storageBytes");
      expect(Object.keys(patch)).not.toContain("wallet");
    });
  });

  describe("AC 1: Credit balance & storage usage inside organization dropdown menu (Calm UX)", () => {
    it("renders credit balance, storage usage / quota, and auto-reload status inside the top-right org menu", () => {
      const { wrapper } = mountLayoutWithOrg();

      const triggerBtn = wrapper.find('[data-testid="org-account-menu-btn"]');
      expect(triggerBtn.exists()).toBe(true);

      const walletSection = wrapper.find('[data-testid="org-menu-wallet-section"]');
      expect(walletSection.exists()).toBe(true);
      expect(wrapper.find('[data-testid="org-menu-credit-balance"]').text()).toContain("142.5");
      expect(wrapper.find('[data-testid="org-menu-credit-balance"]').text()).toContain("credits");
      expect(wrapper.find('[data-testid="org-menu-storage-usage"]').text()).toBe("18 MB / 5 GB");
      expect(wrapper.find('[data-testid="org-menu-auto-reload-status"]').text()).toContain("$50");

      // Calm UX invariant: no progress bars, no breathing lights, no consumption history list
      expect(walletSection.findComponent({ name: "QLinearProgress" }).exists()).toBe(false);
      expect(walletSection.findComponent({ name: "QCircularProgress" }).exists()).toBe(false);
      expect(walletSection.html()).not.toContain("q-linear-progress");
      expect(walletSection.html()).not.toContain("animate-pulse");
      expect(walletSection.text().toLowerCase()).not.toContain("consumption history");

      wrapper.unmount();
    });

    it("opens CreditTopUpModal when clicking Top up credits in the organization menu", async () => {
      const { wrapper } = mountLayoutWithOrg();
      expect(wrapper.vm.creditTopUpModalOpen).toBe(false);

      const topUpBtn = wrapper.find('[data-testid="org-menu-topup-btn"]');
      expect(topUpBtn.exists()).toBe(true);
      await topUpBtn.trigger("click");
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.creditTopUpModalOpen).toBe(true);
      expect(wrapper.find('[data-testid="credit-topup-card"]').exists()).toBe(true);

      wrapper.unmount();
    });

    it("supports Traditional Chinese (zh-tw) copy inside the organization menu", () => {
      const { wrapper } = mountLayoutWithOrg({ locale: "zh-tw" });
      expect(wrapper.find('[data-testid="org-menu-wallet-section"]').text()).toContain("點數餘額");
      expect(wrapper.find('[data-testid="org-menu-wallet-section"]').text()).toContain("儲存空間");
      expect(wrapper.find('[data-testid="org-menu-topup-btn"]').text()).toContain("儲值點數");
      wrapper.unmount();
    });

    it("hides organization credit menu when orgCreditBalanceMenu feature flag is disabled", () => {
      initFeatureFlags({
        flags: {
          [ORG_CREDIT_BALANCE_MENU_FLAG]: { enabled: false, default: false },
          inlineGlossaryDrawer: { enabled: true, default: true },
          globalDesignSystemZen: { enabled: true, default: true }
        }
      });

      const { wrapper } = mountLayoutWithOrg();
      expect(wrapper.find('[data-testid="org-account-menu-btn"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="org-menu-wallet-section"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it("omits wallet section when no organization is currently selected", () => {
      const wrapper = mount(OrgAccountMenu, {
        props: {
          currentOrg: null,
          userEmail: "user@collective-change.org"
        },
        global: {
          plugins: [[Quasar, { components }], createTestI18n("en-us")],
          directives: { ripple: () => {}, closePopup: () => {} },
          stubs: {
            "router-link": { props: ["to"], template: "<a><slot /></a>" },
            QMenu: QMenuInlineStub
          }
        }
      });

      expect(wrapper.find('[data-testid="org-menu-wallet-section"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="org-menu-header-title"]').text()).toBe(
        "user@collective-change.org"
      );
      wrapper.unmount();
    });
  });

  describe("AC 2: CreditTopUpModal supporting $10, $50, $100, $200 Paddle top-up packages", () => {
    it("renders all four prepaid packages ($10, $50, $100, $200) and updates selection", async () => {
      const { wrapper } = mountCreditTopUpModal();

      for (const amount of [10, 50, 100, 200]) {
        const option = wrapper.find(`[data-testid="credit-package-${amount}"]`);
        expect(option.exists()).toBe(true);
        expect(option.text()).toContain(`$${amount}`);
      }

      // Default selection is $50
      expect(wrapper.find('[data-testid="credit-package-50"]').attributes("aria-checked")).toBe("true");
      expect(wrapper.find('[data-testid="credit-topup-submit-btn"]').text()).toContain("$50");

      // Select $100
      await wrapper.find('[data-testid="credit-package-100"]').trigger("click");
      expect(wrapper.find('[data-testid="credit-package-100"]').attributes("aria-checked")).toBe("true");
      expect(wrapper.find('[data-testid="credit-topup-submit-btn"]').text()).toContain("$100");

      // Select $200
      await wrapper.find('[data-testid="credit-package-200"]').trigger("click");
      expect(wrapper.find('[data-testid="credit-package-200"]').attributes("aria-checked")).toBe("true");
      expect(wrapper.find('[data-testid="credit-topup-submit-btn"]').text()).toContain("$200");

      // Select $10
      await wrapper.find('[data-testid="credit-package-10"]').trigger("click");
      expect(wrapper.find('[data-testid="credit-package-10"]').attributes("aria-checked")).toBe("true");
      expect(wrapper.find('[data-testid="credit-topup-submit-btn"]').text()).toContain("$10");

      wrapper.unmount();
    });

    it("initiates Paddle overlay checkout for selected package and reconciles balance increase", async () => {
      const paddleStub = createPaddleStub();
      window.Paddle = paddleStub;

      mockRequestCreditTopUpCheckout.mockResolvedValue({
        checkoutUrl: "https://sandbox-checkout.paddle.com/txn_topup_100",
        transactionId: "txn_topup_100",
        clientToken: "test_client_tok_638",
        sandbox: true
      });

      const { wrapper, store } = mountCreditTopUpModal();
      await wrapper.find('[data-testid="credit-package-100"]').trigger("click");
      await wrapper.find('[data-testid="credit-topup-submit-btn"]').trigger("click");
      await flushPromises();

      expect(mockRequestCreditTopUpCheckout).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: "org-1",
          packageUsd: 100,
          credits: 1000,
          autoReload: false,
          idempotencyKey: expect.any(String)
        })
      );
      expect(paddleStub._spies.checkoutOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: "txn_topup_100"
        })
      );
      expect(wrapper.find('[data-testid="credit-topup-overlay-open"]').exists()).toBe(true);

      // Simulate Paddle checkout.completed event
      dispatchPaddleEvent({
        name: "checkout.completed",
        data: { transaction_id: "txn_topup_100" }
      });
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-testid="credit-topup-reconciling"]').exists()).toBe(true);

      // Simulate webhook updating live org balanceCredits
      useOrgsStore(store).$patch({
        currentOrg: {
          ...useOrgsStore(store).currentOrg,
          wallet: {
            ...useOrgsStore(store).currentOrg.wallet,
            balanceCredits: 1040
          }
        }
      });
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-testid="credit-topup-completed"]').exists()).toBe(true);
      expect(wrapper.emitted("balance-reconciled")).toBeTruthy();

      wrapper.unmount();
    });

    it("reuses idempotency key on retry and falls back to hosted checkout URL when overlay token is missing", async () => {
      mockRequestCreditTopUpCheckout
        .mockRejectedValueOnce(new Error("Temporary network error"))
        .mockResolvedValueOnce({
          checkoutUrl: "https://checkout.paddle.com/hosted/topup-50",
          sandbox: true
        });

      const { wrapper } = mountCreditTopUpModal({ clientToken: "" });

      await wrapper.find('[data-testid="credit-topup-submit-btn"]').trigger("click");
      await flushPromises();

      expect(wrapper.find('[data-testid="credit-topup-error"]').exists()).toBe(true);
      const firstKey = mockRequestCreditTopUpCheckout.mock.calls[0][0].idempotencyKey;

      // Retry should reuse the same idempotency key
      await wrapper.find('[data-testid="credit-topup-retry-btn"]').trigger("click");
      await flushPromises();

      const secondKey = mockRequestCreditTopUpCheckout.mock.calls[1][0].idempotencyKey;
      expect(secondKey).toBe(firstKey);
      expect(wrapper.find('[data-testid="credit-topup-redirected"]').exists()).toBe(true);
      expect(window.open).toHaveBeenCalledWith(
        "https://checkout.paddle.com/hosted/topup-50",
        "_blank",
        "noopener"
      );

      wrapper.unmount();
    });

    it("restricts top-up checkout and auto-reload changes to organization admins", () => {
      const { wrapper } = mountCreditTopUpModal({ userId: "viewer-1" });

      expect(wrapper.find('[data-testid="credit-topup-admin-only-banner"]').exists()).toBe(true);
      const submitBtn = wrapper.find('[data-testid="credit-topup-submit-btn"]');
      expect(submitBtn.attributes("disabled")).toBeDefined();

      const toggle = wrapper.findComponent({ name: "QToggle" });
      expect(toggle.props("disable")).toBe(true);

      wrapper.unmount();
    });
  });

  describe("AC 3: Auto-reload preference toggle in top-up modal and organization settings", () => {
    it("persists auto-reload toggle from CreditTopUpModal via orgsStore.updateAutoReloadSettings", async () => {
      const { wrapper, store, notifySpy } = mountCreditTopUpModal();
      const orgsStore = useOrgsStore(store);

      // Select $200 package and toggle auto-reload ON
      await wrapper.find('[data-testid="credit-package-200"]').trigger("click");
      const toggle = wrapper.findComponent({ name: "QToggle" });
      toggle.vm.$emit("update:modelValue", true);
      await flushPromises();

      expect(mockOrgsRepoUpdateOrg).toHaveBeenCalledWith(
        "org-1",
        expect.objectContaining({
          creditAutoReload: expect.objectContaining({
            schemaVersion: 1,
            enabled: true,
            packageUsd: 200,
            thresholdCredits: 25
          })
        })
      );
      expect(orgsStore.currentOrg.creditAutoReload.enabled).toBe(true);
      expect(orgsStore.currentOrg.creditAutoReload.packageUsd).toBe(200);
      expect(wrapper.emitted("auto-reload-updated")).toBeTruthy();
      expect(notifySpy).toHaveBeenCalled();

      wrapper.unmount();
    });

    it("rolls back auto-reload toggle cleanly when persistence fails", async () => {
      mockOrgsRepoUpdateOrg.mockRejectedValueOnce(new Error("Permission denied"));
      const { wrapper } = mountCreditTopUpModal();

      const toggle = wrapper.findComponent({ name: "QToggle" });
      toggle.vm.$emit("update:modelValue", true);
      await flushPromises();

      expect(wrapper.vm.autoReloadEnabled).toBe(false);
      expect(wrapper.find('[data-testid="topup-auto-reload-error"]').text()).toContain(
        "Permission denied"
      );

      wrapper.unmount();
    });

    it("renders and saves auto-reload preference toggle inside EditOrg organization settings modal", async () => {
      const store = createPinia();
      setActivePinia(store);
      const orgsStore = useOrgsStore(store);
      const updateOrgSpy = vi.spyOn(orgsStore, "updateOrg").mockResolvedValue();

      const orgDoc = {
        id: "org-settings-1",
        name: "Tzu Chi Relief",
        goal: "Maximize community resilience",
        currency: "USD",
        balanceCredits: 80,
        storageBytes: 4096,
        subscriptionTier: "starter",
        creditAutoReload: {
          schemaVersion: 1,
          enabled: false,
          packageUsd: 50,
          thresholdCredits: 25
        }
      };

      const wrapper = mount(EditOrg, {
        props: { org: orgDoc, id: "org-settings-1" },
        global: {
          plugins: [[Quasar, { components }], store, createTestI18n("en-us")],
          directives: { ripple: () => {}, closePopup: () => {} },
          stubs: {
            "modal-header": { template: "<div><slot /></div>" },
            "modal-buttons": { template: "<button type='submit'>Save</button>" },
            "modal-org-name": {
              props: ["name"],
              emits: ["update:name"],
              methods: {},
              template: "<div><input ref='name' /></div>",
              mounted() {
                this.$refs.name.validate = () => true;
                this.$refs.name.hasError = false;
              }
            },
            "modal-org-currency": {
              props: ["currency"],
              emits: ["update:currency"],
              template: "<div />"
            }
          }
        }
      });

      expect(wrapper.find('[data-testid="edit-org-auto-reload-section"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="edit-org-auto-reload-package"]').exists()).toBe(false);

      // Enable auto-reload and choose $100 package
      const toggle = wrapper.findComponent({ name: "QToggle" });
      toggle.vm.$emit("update:modelValue", true);
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-testid="edit-org-auto-reload-package"]').exists()).toBe(true);
      wrapper.vm.autoReloadPackageUsd = 100;
      await wrapper.vm.$nextTick();

      wrapper.vm.submitOrg();
      expect(updateOrgSpy).toHaveBeenCalledWith({
        id: "org-settings-1",
        updates: expect.objectContaining({
          name: "Tzu Chi Relief",
          goal: "Maximize community resilience",
          currency: "USD",
          creditAutoReload: expect.objectContaining({
            schemaVersion: 1,
            enabled: true,
            packageUsd: 100,
            thresholdCredits: 25
          })
        })
      });

      // Ensure EditOrg never leaks protected billing fields in its update payload
      const sentUpdates = updateOrgSpy.mock.calls[0][0].updates;
      expect(sentUpdates).not.toHaveProperty("balanceCredits");
      expect(sentUpdates).not.toHaveProperty("storageBytes");
      expect(sentUpdates).not.toHaveProperty("subscriptionTier");
      expect(wrapper.emitted("close")).toBeTruthy();

      wrapper.unmount();
    });
  });

  describe("Public Repo Hygiene & Neutral UI Copy", () => {
    it("contains no internal markup or margin terminology in new frontend files", () => {
      const files = [
        "src/utils/creditWallet.js",
        "src/components/Billing/OrgAccountMenu.vue",
        "src/components/Billing/CreditTopUpModal.vue",
        "src/components/Orgs/Modals/EditOrg.vue"
      ];
      const forbiddenPattern = /\b(markup|gross\s*margin|profit\s*margin|net\s*margin)\b/i;

      for (const rel of files) {
        const content = fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
        expect(content, `Unexpected internal margin/markup phrasing in ${rel}`).not.toMatch(
          forbiddenPattern
        );
      }
    });
  });
});
