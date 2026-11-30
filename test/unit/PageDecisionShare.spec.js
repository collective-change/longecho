import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import * as All from "quasar";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import PageDecisionShare from "@/pages/PageDecisionShare.vue";
import { isPublicPath } from "@/router/public-paths";

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

const callables = {};
vi.mock("@/boot/firebase", () => ({ firebaseFunctions: {} }));
vi.mock("firebase/functions", () => ({
  httpsCallable: vi.fn((_fns, name) => (...args) => callables[name](...args))
}));

const TOKEN = "T".repeat(32); // placeholder, not a real token

function mountPage(locale = "en-us") {
  return mount(PageDecisionShare, {
    global: {
      plugins: [[Quasar, { components }], createI18n({ legacy: true, locale, messages })],
      mocks: { $route: { params: { token: TOKEN } } },
      stubs: {
        "q-page": { template: "<div class='q-page'><slot /></div>" },
        "q-dialog": { template: "<div class='q-dialog'><slot /></div>" },
        "q-table": {
          props: ["rows", "columns"],
          template:
            "<div class='q-table'><div v-for='r in rows' :key='r.id' class='row-title'>{{ r.title }} {{ r.actionLeverage }}</div></div>"
        }
      }
    }
  });
}

function refusal(reason, message) {
  return Object.assign(new Error(message), { code: "functions/permission-denied", details: { reason } });
}

describe("PageDecisionShare.vue (todo358)", () => {
  beforeEach(() => {
    for (const k of Object.keys(callables)) delete callables[k];
  });

  it("is reachable signed-out", () => {
    expect(isPublicPath(`/share/${TOKEN}`)).toBe(true);
    expect(isPublicPath("/reader/model")).toBe(true);
  });

  it("shows title, leverage and ranked actions, says what the reader can see, and offers more access", async () => {
    callables.getDecisionShare = vi.fn().mockResolvedValue({
      data: {
        title: "Relief Logistics",
        orgName: "Example Org",
        topLeverage: 9.1,
        actions: [
          { id: "a2", title: "Pre-position supplies", actionLeverage: 9.1 },
          { id: "a1", title: "Train volunteers", actionLeverage: 4.2 }
        ],
        accessLevel: "decision_projection",
        expiresAt: null,
        canRequestMoreAccess: true
      }
    });
    const w = mountPage();
    await flushPromises();

    expect(callables.getDecisionShare).toHaveBeenCalledWith({ token: TOKEN });
    expect(w.find("[data-testid='decision-share-title']").text()).toBe("Relief Logistics");
    expect(w.find("[data-testid='decision-share-top-leverage']").text()).toContain("9.10");
    expect(w.text()).toContain("Pre-position supplies");
    expect(w.text()).toContain("Train volunteers");

    const banner = w.find("[data-testid='reader-scope-banner']");
    expect(banner.exists()).toBe(true);
    expect(banner.text()).toContain(messages["en-us"].decisionShareScopeDesc);
    expect(w.find("[data-testid='ask-more-access-btn']").exists()).toBe(true);
  });

  it("names the reason when a revoked link is refused", async () => {
    callables.getDecisionShare = vi.fn().mockRejectedValue(refusal("revoked", "This decision link has been revoked."));
    const w = mountPage();
    await flushPromises();
    const err = w.find("[data-testid='decision-share-error']");
    expect(err.exists()).toBe(true);
    expect(err.text()).toContain(messages["en-us"].decisionShareRevokedTitle);
    expect(w.find("[data-testid='decision-share-content']").exists()).toBe(false);
  });

  it("names the reason when an expired link is refused", async () => {
    callables.getDecisionShare = vi.fn().mockRejectedValue(
      Object.assign(new Error("This decision link has expired."), {
        code: "functions/failed-precondition",
        details: { reason: "expired" }
      })
    );
    const w = mountPage("zh-tw");
    await flushPromises();
    expect(w.find("[data-testid='decision-share-error']").text()).toContain(
      messages["zh-tw"].decisionShareExpiredTitle
    );
  });

  it("sends an access request carrying the link, not a model id", async () => {
    callables.getDecisionShare = vi.fn().mockResolvedValue({
      data: { title: "M", orgName: "", topLeverage: null, actions: [], expiresAt: null }
    });
    callables.requestMoreAccess = vi.fn().mockResolvedValue({ data: { success: true } });
    const w = mountPage();
    await flushPromises();
    w.vm.requestEmail = "recipient@example.org";
    w.vm.requestNote = "Please";
    await w.vm.submitAccessRequest();
    expect(callables.requestMoreAccess).toHaveBeenCalledWith({
      token: TOKEN,
      requesterEmail: "recipient@example.org",
      requesterName: "",
      note: "Please"
    });
    expect(w.vm.requestSent).toBe(true);
  });
});
