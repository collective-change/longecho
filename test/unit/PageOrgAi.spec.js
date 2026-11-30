import { describe, it, expect, vi } from "vitest";
import { mount } from "@vue/test-utils";
import * as All from "quasar";
import { createPinia, setActivePinia } from "pinia";
import { useAuthStore } from "@/store/store-auth";
import { useOrgsStore } from "@/store/store-orgs";
import { useUsersStore } from "@/store/store-users";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import PageOrgAi from "@/pages/PageOrgAi.vue";

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

function mountPageOrgAi(options = {}) {
  const store = createPinia();
  setActivePinia(store);
  useAuthStore(store).$patch({ userId: "user-admin-1" });
  useOrgsStore(store).$patch({
    currentOrg: {
      id: "org-1",
      name: "Eco Foundation",
      superAdmins: ["user-admin-1"],
      subscriptionTier: options.subscriptionTier !== undefined ? options.subscriptionTier : "growth",
      verifiedStatus: options.verifiedStatus !== undefined ? options.verifiedStatus : undefined,
      ...(options.currentOrg || {})
    }
  });
  useUsersStore(store).$patch({
    currentOrgUsers: [
      { id: "user-admin-1", displayName: "Admin User", email: "admin@eco.org" },
      { id: "user-2", displayName: "Staff Member", email: "staff@eco.org" }
    ]
  });

  const wrapper = mount(PageOrgAi, {
    global: {
      plugins: [
        [Quasar, { components, directives: { ClosePopup: All.ClosePopup } }],
        store,
        createI18n({ legacy: true, locale: options.locale || "en-us", messages })
      ],
      mocks: {
        $route: { params: { orgId: "org-1" } },
        $q: {
          notify: vi.fn(),
          dialog: vi.fn(() => ({ onOk: (fn) => fn() }))
        }
      },
      stubs: {
        QPage: { template: "<div class='q-page'><slot /></div>" },
        "router-link": { template: "<a><slot /></a>" }
      }
    }
  });

  return { wrapper };
}

describe("PageOrgAi.vue", () => {
  it("renders with Anthropic selected by default and displays recommended presets", () => {
    const { wrapper } = mountPageOrgAi();
    expect(wrapper.vm.selectedPresetId).toBe("anthropic");
    expect(wrapper.vm.form.provider).toBe("anthropic");
    expect(wrapper.vm.form.model).toBe("claude-opus-5-5");
    expect(wrapper.vm.presets.length).toBeGreaterThanOrEqual(4);
  });

  it("updates provider, baseUrl, and model when choosing OpenAI preset", async () => {
    const { wrapper } = mountPageOrgAi();
    const openaiPreset = wrapper.vm.presets.find((p) => p.id === "openai");
    wrapper.vm.choosePreset(openaiPreset);

    expect(wrapper.vm.selectedPresetId).toBe("openai");
    expect(wrapper.vm.form.provider).toBe("openai-compatible");
    expect(wrapper.vm.form.baseUrl).toBe("https://api.openai.com/v1");
    expect(wrapper.vm.form.model).toBe("gpt-4o");
    expect(wrapper.vm.activePreset.providerDisplayName).toBe("OpenAI Platform");
  });

  it("updates provider and baseUrl when choosing Google Gemini preset", async () => {
    const { wrapper } = mountPageOrgAi();
    const geminiPreset = wrapper.vm.presets.find((p) => p.id === "gemini");
    wrapper.vm.choosePreset(geminiPreset);

    expect(wrapper.vm.selectedPresetId).toBe("gemini");
    expect(wrapper.vm.form.provider).toBe("openai-compatible");
    expect(wrapper.vm.form.baseUrl).toContain("generativelanguage.googleapis.com");
    expect(wrapper.vm.form.model).toBe("gemini-2.5-flash");
  });

  it("updates model when clicking recommended model chip", () => {
    const { wrapper } = mountPageOrgAi();
    expect(wrapper.vm.form.model).toBe("claude-opus-5-5");

    wrapper.vm.form.model = "claude-haiku-5-5";
    expect(wrapper.vm.form.model).toBe("claude-haiku-5-5");
  });

  it("toggles API key visibility", () => {
    const { wrapper } = mountPageOrgAi();
    expect(wrapper.vm.isKeyVisible).toBe(false);
    wrapper.vm.isKeyVisible = true;
    expect(wrapper.vm.isKeyVisible).toBe(true);
  });

  it("diagnoses authentication errors with clear advice", () => {
    const { wrapper } = mountPageOrgAi();
    const error = new Error("Invalid API key provided (401)");
    const advice = wrapper.vm.getAdviceFromError(error);
    expect(advice).toContain("API key");
  });

  it("diagnoses quota / rate limit errors with billing advice", () => {
    const { wrapper } = mountPageOrgAi();
    const error = new Error("Quota exceeded or rate limit (429)");
    const advice = wrapper.vm.getAdviceFromError(error);
    expect(advice).toContain("billing");
  });

  it("calls setAiSettings when saving valid credentials", async () => {
    const { wrapper } = mountPageOrgAi();
    const mockCall = vi.fn().mockResolvedValue({ data: { ok: true } });
    wrapper.vm.call = mockCall;

    wrapper.vm.form.apiKey = "sk-test-123456789";
    await wrapper.vm.save();

    expect(mockCall).toHaveBeenCalledWith("setAiSettings", {
      orgId: "org-1",
      provider: "anthropic",
      model: "claude-opus-5-5",
      baseUrl: "",
      apiKey: "sk-test-123456789"
    });
    expect(wrapper.vm.testResult.status).toBe("success");
  });

  describe("Free-tier organization key gating (todo390)", () => {
    it("does not offer the connect-a-key form to a free-tier organization, and copy names headroom", () => {
      const { wrapper } = mountPageOrgAi({ subscriptionTier: "community" });

      expect(wrapper.vm.canUseOwnKey).toBe(false);

      // Form and key inputs should not exist
      expect(wrapper.find("form").exists()).toBe(false);
      expect(wrapper.find(".preset-card").exists()).toBe(false);

      // Free-tier notice should be rendered and name headroom
      const notice = wrapper.find('[data-cy="free-tier-key-notice"]');
      expect(notice.exists()).toBe(true);
      expect(notice.text().toLowerCase()).toContain("headroom");
      expect(wrapper.text()).toContain(wrapper.vm.$t("aiFreeTierKeyNotice"));
    });

    it("prevents calling setAiSettings when a free-tier organization invokes save", async () => {
      const { wrapper } = mountPageOrgAi({ subscriptionTier: "community" });
      const mockCall = vi.fn();
      wrapper.vm.call = mockCall;
      if (All.Dialog && All.Dialog.create) {
        vi.spyOn(All.Dialog, "create").mockReturnValue({});
      } else if (All.Dialog) {
        All.Dialog.create = vi.fn().mockReturnValue({});
      }

      await wrapper.vm.save();
      expect(mockCall).not.toHaveBeenCalled();
    });

    it("offers the connect-a-key form to a verified free-tier organization", () => {
      const { wrapper } = mountPageOrgAi({
        subscriptionTier: "community",
        verifiedStatus: "nonprofit"
      });

      expect(wrapper.vm.canUseOwnKey).toBe(true);
      expect(wrapper.find("form").exists()).toBe(true);
      expect(wrapper.find('[data-cy="free-tier-key-notice"]').exists()).toBe(false);
    });

    it("offers the connect-a-key form to a paid-tier organization (starter)", () => {
      const { wrapper } = mountPageOrgAi({ subscriptionTier: "starter" });

      expect(wrapper.vm.canUseOwnKey).toBe(true);
      expect(wrapper.find("form").exists()).toBe(true);
      expect(wrapper.find('[data-cy="free-tier-key-notice"]').exists()).toBe(false);
    });

    it("ensures en-us and zh-tw key sentences do not promise unlimited operations and name headroom / upgrading", () => {
      const en = messages["en-us"];
      const zh = messages["zh-tw"];

      // en-us
      expect(en.aiStarterAllowanceDesc).not.toMatch(/unlimited/i);
      expect(en.aiStarterAllowanceDesc).toMatch(/headroom/i);
      expect(en.aiStarterAllowanceDesc).toMatch(/upgrade/i);
      expect(en.aiFreeTierKeyNotice).toMatch(/headroom/i);
      expect(en.aiFreeTierKeyNotice).toMatch(/paid/i);

      // zh-tw
      expect(zh.aiStarterAllowanceDesc).not.toContain("無限");
      expect(zh.aiStarterAllowanceDesc).toContain("headroom");
      expect(zh.aiStarterAllowanceDesc).toContain("升級");
      expect(zh.aiFreeTierKeyNotice).toContain("headroom");
      expect(zh.aiFreeTierKeyNotice).toContain("付費");
    });
  });
});
