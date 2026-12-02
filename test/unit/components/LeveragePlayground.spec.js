import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount } from "@vue/test-utils";
import * as All from "quasar";
import { createI18n } from "vue-i18n";
import { createPinia } from "pinia";
import messages from "@/i18n";
import LeveragePlayground from "@/components/Model/LeveragePlayground.vue";
import SharedLeveragePlayground from "@/components/Shared/LeveragePlayground.vue";
import PageLanding from "@/pages/PageLanding.vue";
import PagePlayground from "@/pages/PagePlayground.vue";
import routes from "@/router/routes";
import { PUBLIC_PATHS, isPublicPath } from "@/router/public-paths";
import { useAuthStore } from "@/store/store-auth";
import { initFeatureFlags, resetFeatureFlags } from "@/utils/featureFlags";
import {
  PLAYGROUND_SCENARIOS,
  evaluatePlaygroundScenario,
  getDefaultSliderValues
} from "@/utils/leveragePlayground";

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

const commonStubs = {
  "q-page": { template: "<div class='q-page'><slot /></div>" },
  "router-link": {
    props: ["to"],
    template: "<a :href='to'><slot /></a>"
  },
  "q-slider": {
    props: ["modelValue", "min", "max", "step"],
    emits: ["update:modelValue"],
    template:
      "<input type='range' class='q-slider' :min='min' :max='max' :step='step' :value='modelValue' @input=\"$emit('update:modelValue', Number($event.target.value))\" />"
  }
};

function mountModelPlayground(props = {}, locale = "en-us") {
  const missingKeys = [];
  const i18n = createI18n({
    legacy: true,
    locale,
    messages,
    missing: (_loc, key) => missingKeys.push(key)
  });

  const wrapper = mount(LeveragePlayground, {
    props,
    global: {
      plugins: [[Quasar, { components }], i18n],
      stubs: commonStubs
    }
  });

  return { wrapper, missingKeys };
}

describe("todo530: Zero-Friction Guest Playground (<LeveragePlayground /> & /playground)", () => {
  beforeEach(() => {
    resetFeatureFlags();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetFeatureFlags();
  });

  it("renders pre-populated factors and responsive interactive sliders with zero auth state", () => {
    const { wrapper, missingKeys } = mountModelPlayground({}, "en-us");
    expect(missingKeys).toEqual([]);
    expect(wrapper.find('[data-testid="leverage-playground"]').exists()).toBe(true);

    // Pre-populated factors for default Price vs. Volume scenario
    const factorsSection = wrapper.find('[data-testid="playground-factors"]');
    expect(factorsSection.exists()).toBe(true);
    expect(factorsSection.text()).toContain("Unit Price");
    expect(factorsSection.text()).toContain("Unit Cost");
    expect(factorsSection.text()).toContain("Monthly Volume");
    expect(factorsSection.text()).toContain("Marketing Spend");

    expect(wrapper.find('[data-testid="playground-factor-price"]').text()).toContain("$55");
    expect(wrapper.find('[data-testid="playground-factor-unitCost"]').text()).toContain("$20");
    expect(wrapper.find('[data-testid="playground-factor-volume"]').text()).toContain("930");
    expect(wrapper.find('[data-testid="playground-factor-marketingSpend"]').text()).toContain("$43,800");

    // Interactive sliders
    const sliders = wrapper.findAll("input.q-slider");
    expect(sliders.length).toBe(3);

    // Action leverage rankings
    expect(wrapper.find('[data-testid="playground-rank-a"]').text()).toContain("Rank #1");
    expect(wrapper.find('[data-testid="playground-rank-b"]').text()).toContain("Rank #2");
  });

  it("reactively recalculates factors, leverage, and action ranking on slider perturbation with zero network calls", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { wrapper } = mountModelPlayground({}, "en-us");

    const initialLevA = wrapper.find('[data-testid="playground-leverage-a"]').text();
    const initialLevB = wrapper.find('[data-testid="playground-leverage-b"]').text();

    // Perturb price change slider -> updates Unit Price & Monthly Volume factors + Option A leverage
    const priceSlider = wrapper.find('[data-testid="playground-slider-priceChangePct"]');
    const t0 = performance.now();
    await priceSlider.setValue("20");
    const elapsedPriceMs = performance.now() - t0;
    expect(elapsedPriceMs).toBeLessThan(150);

    expect(wrapper.find('[data-testid="playground-factor-price"]').text()).toContain("$60");
    expect(wrapper.find('[data-testid="playground-factor-volume"]').text()).toContain("860");
    expect(wrapper.find('[data-testid="playground-leverage-a"]').text()).not.toBe(initialLevA);

    // Perturb volume lift slider -> updates Marketing Spend factor + Option B leverage
    const volumeSlider = wrapper.find('[data-testid="playground-slider-volumeLiftPct"]');
    await volumeSlider.setValue("50");
    expect(wrapper.find('[data-testid="playground-factor-marketingSpend"]').text()).toContain("$75,000");
    expect(wrapper.find('[data-testid="playground-leverage-b"]').text()).not.toBe(initialLevB);

    // Perturb price sensitivity high enough to flip rank #1 from Option A to Option B
    const sensitivitySlider = wrapper.find('[data-testid="playground-slider-priceSensitivity"]');
    await sensitivitySlider.setValue("2.0");
    expect(wrapper.find('[data-testid="playground-rank-a"]').text()).toContain("Rank #2");
    expect(wrapper.find('[data-testid="playground-rank-b"]').text()).toContain("Rank #1");
    expect(wrapper.find('[data-testid="playground-winner-b"]').exists()).toBe(true);

    // Zero server/network calls
    expect(fetchSpy).not.toHaveBeenCalled();

    // Pure engine evaluation stays well under 16ms per perturbation
    const evalStart = performance.now();
    for (let i = 0; i < 100; i++) {
      evaluatePlaygroundScenario("price-vs-volume", {
        priceChangePct: -20 + (i % 51),
        volumeLiftPct: i % 60,
        priceSensitivity: 0.2 + (i % 18) * 0.1
      });
    }
    const avgMs = (performance.now() - evalStart) / 100;
    expect(avgMs).toBeLessThan(16);
  });

  it("switches all 3 preset scenarios, updates factors, and resets defaults idempotently", async () => {
    const { wrapper } = mountModelPlayground({}, "en-us");

    // Switch to Hiring vs. Runway
    const priceTab = wrapper.find('[data-testid="playground-scenario-price-vs-volume"]');
    const hiringTab = wrapper.find('[data-testid="playground-scenario-hiring-vs-runway"]');
    expect(priceTab.attributes("role")).toBe("tab");
    expect(hiringTab.attributes("role")).toBe("tab");
    expect(priceTab.attributes("aria-selected")).toBe("true");
    expect(hiringTab.attributes("aria-selected")).toBe("false");

    await hiringTab.trigger("click");
    expect(priceTab.attributes("aria-selected")).toBe("false");
    expect(hiringTab.attributes("aria-selected")).toBe("true");
    expect(wrapper.find('[data-testid="playground-factor-teamSize"]').text()).toContain("11");
    expect(wrapper.find('[data-testid="playground-factor-runwayBurn"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="playground-factor-automationBudget"]').exists()).toBe(true);

    await wrapper.find('[data-testid="playground-slider-newHires"]').setValue("7");
    expect(wrapper.find('[data-testid="playground-factor-teamSize"]').text()).toContain("15");

    await wrapper.find('[data-testid="playground-reset-btn"]').trigger("click");
    expect(wrapper.find('[data-testid="playground-factor-teamSize"]').text()).toContain("11");
    await wrapper.find('[data-testid="playground-reset-btn"]').trigger("click");
    expect(wrapper.find('[data-testid="playground-factor-teamSize"]').text()).toContain("11");

    // Switch to Recruit vs. Retain
    await wrapper.find('[data-testid="playground-scenario-outreach-vs-retention"]').trigger("click");
    expect(wrapper.find('[data-testid="playground-factor-initialVolunteers"]').text()).toContain("50");
    expect(wrapper.find('[data-testid="playground-factor-monthlyInflow"]').text()).toContain("9");
    expect(wrapper.find('[data-testid="playground-factor-retentionChurn"]').text()).toContain("7.0%");

    // Verify rankedActions array returned by engine is sorted ascending by rank
    for (const scenario of PLAYGROUND_SCENARIOS) {
      const res = evaluatePlaygroundScenario(scenario.id, getDefaultSliderValues(scenario.id));
      expect(res.factors.length).toBe(4);
      expect(res.rankedActions.length).toBe(2);
      expect(res.rankedActions[0].rank).toBe(1);
      expect(res.rankedActions[1].rank).toBe(2);
    }
  });

  it("embeds LeveragePlayground on PageLanding.vue with CTAs to /auth?tab=register, /playground, and /m/sample", () => {
    const store = createPinia();
    useAuthStore(store).$patch({ loggedIn: false });

    const wrapper = mount(PageLanding, {
      global: {
        plugins: [
          [Quasar, { components }],
          store,
          createI18n({ legacy: true, locale: "en-us", messages })
        ],
        stubs: {
          "q-page": commonStubs["q-page"],
          "router-link": commonStubs["router-link"],
          "q-slider": commonStubs["q-slider"]
        }
      }
    });

    expect(wrapper.find('[data-testid="leverage-playground"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="playground-factors"]').exists()).toBe(true);

    const createCta = wrapper.find('[data-testid="playground-create-cta"]');
    expect(createCta.exists()).toBe(true);
    expect(createCta.text()).toContain("Run full simulation");
    expect(createCta.findComponent({ name: "QBtn" }).props("to")).toBe("/auth?tab=register");

    const fullscreenLink = wrapper.find('[data-testid="playground-fullscreen-link"]');
    expect(fullscreenLink.exists()).toBe(true);
    expect(fullscreenLink.attributes("href")).toBe("/playground");

    const heroPlaygroundLink = wrapper.find('[data-testid="landing-playground-link"]');
    expect(heroPlaygroundLink.exists()).toBe(true);
    expect(heroPlaygroundLink.attributes("href")).toBe("/playground");

    const heroDemoLink = wrapper.find('[data-testid="landing-demo-link"]');
    expect(heroDemoLink.exists()).toBe(true);
    expect(heroDemoLink.attributes("href")).toBe("/m/sample");

    const sampleLink = wrapper.find('[data-testid="playground-sample-link"]');
    expect(sampleLink.exists()).toBe(true);
    expect(sampleLink.attributes("href")).toBe("/m/sample");
  });

  it("registers /playground in src/router/routes.js and PUBLIC_PATHS for guest access", () => {
    expect(PUBLIC_PATHS).toContain("/playground");
    expect(isPublicPath("/playground")).toBe(true);

    const rootRoute = routes.find((r) => r.path === "/");
    expect(rootRoute).toBeDefined();
    const playgroundRoute = rootRoute.children.find((r) => r.path === "/playground");
    expect(playgroundRoute).toBeDefined();
    expect(playgroundRoute.name).toBe("playground");
    expect(String(playgroundRoute.component)).toContain("PagePlayground");
  });

  it("mounts PagePlayground.vue without authentication, honors ?scenario query, and supports feature flag fallback", () => {
    const missingKeys = [];
    const i18n = createI18n({
      legacy: true,
      locale: "en-us",
      messages,
      missing: (_loc, key) => missingKeys.push(key)
    });

    const wrapper = mount(PagePlayground, {
      global: {
        plugins: [[Quasar, { components }], i18n],
        mocks: {
          $route: {
            path: "/playground",
            query: { scenario: "hiring-vs-runway" }
          }
        },
        stubs: commonStubs
      }
    });

    expect(missingKeys).toEqual([]);
    expect(wrapper.find('[data-testid="playground-back-link"]').attributes("href")).toBe("/landing");
    expect(wrapper.find('[data-testid="leverage-playground"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="playground-factor-teamSize"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("Interactive Leverage Playground");

    // Disabled feature flag fallback
    initFeatureFlags({ flags: { onboardingLeveragePlayground: { enabled: false } } });
    const disabledWrapper = mount(PagePlayground, {
      global: {
        plugins: [[Quasar, { components }], i18n],
        mocks: { $route: { path: "/playground", query: {} } },
        stubs: commonStubs
      }
    });
    expect(disabledWrapper.find('[data-testid="leverage-playground"]').exists()).toBe(false);
    expect(disabledWrapper.find('[data-testid="playground-disabled-fallback"]').exists()).toBe(true);
  });

  it("renders cleanly across all 5 locales with zero missing i18n keys and keeps Shared wrapper forwarding", () => {
    for (const locale of ["en-us", "zh-tw", "zh-cn", "es", "ja"]) {
      const { wrapper, missingKeys } = mountModelPlayground({}, locale);
      expect(missingKeys, `Missing i18n keys in locale '${locale}'`).toEqual([]);
      expect(wrapper.find('[data-testid="playground-factors"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="playground-create-cta"]').exists()).toBe(true);
    }

    const i18n = createI18n({ legacy: true, locale: "en-us", messages });
    const sharedWrapper = mount(SharedLeveragePlayground, {
      props: { showSampleLink: true, showCreateCta: false },
      global: {
        plugins: [[Quasar, { components }], i18n],
        stubs: commonStubs
      }
    });
    expect(sharedWrapper.find('[data-testid="leverage-playground"]').exists()).toBe(true);
    expect(sharedWrapper.find('[data-testid="playground-sample-link"]').exists()).toBe(true);
    expect(sharedWrapper.find('[data-testid="playground-create-cta"]').exists()).toBe(false);
  });
});
