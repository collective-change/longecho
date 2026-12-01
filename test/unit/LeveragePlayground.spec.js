import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import * as All from "quasar";
import { createI18n } from "vue-i18n";
import { createPinia } from "pinia";
import messages from "@/i18n";
import LeveragePlayground from "@/components/Shared/LeveragePlayground.vue";
import PageLanding from "@/pages/PageLanding.vue";
import PageModelDossier from "@/pages/PageModelDossier.vue";
import { useAuthStore } from "@/store/store-auth";
import { isPublicPath } from "@/router/public-paths";
import { signedSqrt } from "@/utils/leverage";
import { initFeatureFlags, resetFeatureFlags } from "@/utils/featureFlags";
import {
  PLAYGROUND_SCENARIOS,
  computePlaygroundLeverage,
  evaluatePlaygroundScenario,
  getDefaultSliderValues
} from "@/utils/leveragePlayground";

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

vi.mock("@/boot/firebase", () => ({
  firebaseDb: {},
  firebaseFunctions: {}
}));

vi.mock("firebase/functions", () => ({
  httpsCallable: vi.fn(() => vi.fn(async () => ({ data: { actions: [] } })))
}));

vi.mock("firebase/firestore", () => ({
  doc: vi.fn(),
  getDoc: vi.fn(async () => ({
    exists: () => false,
    id: "sample",
    data: () => undefined
  }))
}));

function mountPlayground(props = {}, locale = "en-us") {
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
      stubs: {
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
      }
    }
  });

  return { wrapper, missingKeys };
}

describe("todo483: Onboarding Poka-Yoke LeveragePlayground", () => {
  beforeEach(() => {
    resetFeatureFlags();
  });

  afterEach(() => {
    resetFeatureFlags();
  });

  describe("1. Canonical leverage calculation engine & preset dilemmas", () => {
    it("matches canonical signedSqrt leverage formula and returns null when C <= 0", () => {
      const pos = computePlaygroundLeverage({ netBenefit: 10000, directCost: 2000, indirectCost: 500 });
      const expectedRoi = 10000 / 2500;
      const expectedLev = signedSqrt(((10000 * expectedRoi) / 2000) * 1);
      expect(pos.totalRoi).toBeCloseTo(expectedRoi, 2);
      expect(pos.actionLeverage).toBeCloseTo(expectedLev, 2);

      const neg = computePlaygroundLeverage({ netBenefit: -10000, directCost: 2000, indirectCost: 500 });
      expect(neg.actionLeverage).toBe(-pos.actionLeverage);

      const zeroCost = computePlaygroundLeverage({ netBenefit: 10000, directCost: 0, indirectCost: 500 });
      expect(zeroCost.actionLeverage).toBeNull();
      expect(zeroCost.totalRoi).toBeCloseTo(20, 2);

      const negCost = computePlaygroundLeverage({ netBenefit: 10000, directCost: -500, indirectCost: 500 });
      expect(negCost.directCost).toBe(0);
      expect(negCost.actionLeverage).toBeNull();
    });

    it("provides 3 intuitive preset dilemmas including Price vs Volume and Hiring vs Runway", () => {
      expect(PLAYGROUND_SCENARIOS.length).toBe(3);
      const ids = PLAYGROUND_SCENARIOS.map((s) => s.id);
      expect(ids).toContain("price-vs-volume");
      expect(ids).toContain("hiring-vs-runway");
      expect(ids).toContain("outreach-vs-retention");

      for (const scenario of PLAYGROUND_SCENARIOS) {
        const defaults = getDefaultSliderValues(scenario.id);
        const result = evaluatePlaygroundScenario(scenario.id, defaults);
        expect(Number.isFinite(result.optionA.actionLeverage)).toBe(true);
        expect(Number.isFinite(result.optionB.actionLeverage)).toBe(true);
        expect(result.optionA.barPct).toBeGreaterThanOrEqual(0);
        expect(result.optionA.barPct).toBeLessThanOrEqual(100);
        expect(result.optionB.barPct).toBeGreaterThanOrEqual(0);
        expect(result.optionB.barPct).toBeLessThanOrEqual(100);
      }
    });

    it("safely clamps out-of-range, NaN, and Infinity slider inputs", () => {
      const res = evaluatePlaygroundScenario("price-vs-volume", {
        priceChangePct: NaN,
        volumeLiftPct: Infinity,
        priceSensitivity: -99
      });
      expect(Number.isFinite(res.optionA.actionLeverage)).toBe(true);
      expect(Number.isFinite(res.optionB.actionLeverage)).toBe(true);
    });

    it("evaluates slider drags well under the 16ms frame budget", () => {
      const start = performance.now();
      for (let i = 0; i < 100; i++) {
        evaluatePlaygroundScenario("price-vs-volume", {
          priceChangePct: -20 + (i % 51),
          volumeLiftPct: i % 60,
          priceSensitivity: 0.2 + (i % 18) * 0.1
        });
        evaluatePlaygroundScenario("hiring-vs-runway", {
          newHires: 1 + (i % 10),
          rampMonths: 1 + (i % 9),
          automationGainPct: 5 + (i % 10) * 5
        });
        evaluatePlaygroundScenario("outreach-vs-retention", {
          newRecruitsPerMonth: 1 + (i % 15),
          churnReductionPct: 5 + (i % 12) * 5,
          baseChurnPct: 4 + (i % 17)
        });
      }
      const elapsedMs = performance.now() - start;
      const avgPerDragMs = elapsedMs / 300;
      expect(avgPerDragMs).toBeLessThan(16);
      expect(elapsedMs).toBeLessThan(50);
    });
  });

  describe("2. Instant visual calculation updates (<16ms) & interactive UX", () => {
    it("updates leverage readout, visual bar, and winner immediately on slider drag", async () => {
      const { wrapper, missingKeys } = mountPlayground({}, "en-us");
      expect(missingKeys).toEqual([]);

      // Default Price vs. Volume: Option A (Adjust Pricing) wins on leverage
      expect(wrapper.find('[data-testid="playground-winner-a"]').exists()).toBe(true);
      const initialLevA = wrapper.find('[data-testid="playground-leverage-a"]').text();

      // Drag priceSensitivity slider high (2.0) -> Option A becomes negative, Option B flips to winner
      const sensitivitySlider = wrapper.find('[data-testid="playground-slider-priceSensitivity"]');
      const t0 = performance.now();
      await sensitivitySlider.setValue("2.0");
      const updateMs = performance.now() - t0;

      expect(updateMs).toBeLessThan(150);
      const updatedLevA = wrapper.find('[data-testid="playground-leverage-a"]').text();
      expect(updatedLevA).not.toBe(initialLevA);
      expect(updatedLevA.startsWith("-")).toBe(true);
      expect(wrapper.find('[data-testid="playground-winner-b"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="playground-bar-b"]').attributes("style")).toContain("width:");
    });

    it("switches preset dilemmas and resets slider defaults idempotently", async () => {
      const { wrapper } = mountPlayground({}, "en-us");

      // Switch to Hiring vs. Runway
      await wrapper.find('[data-testid="playground-scenario-hiring-vs-runway"]').trigger("click");
      expect(wrapper.text()).toContain("Expand Headcount");
      expect(wrapper.text()).toContain("Automate Bottlenecks");

      // Modify newHires slider, then reset
      const hiresSlider = wrapper.find('[data-testid="playground-slider-newHires"]');
      await hiresSlider.setValue("9");
      expect(wrapper.find('[data-testid="playground-value-newHires"]').text()).toBe("9");

      await wrapper.find('[data-testid="playground-reset-btn"]').trigger("click");
      expect(wrapper.find('[data-testid="playground-value-newHires"]').text()).toBe("3");
      // Calling reset again is idempotent
      await wrapper.find('[data-testid="playground-reset-btn"]').trigger("click");
      expect(wrapper.find('[data-testid="playground-value-newHires"]').text()).toBe("3");

      // Switch to Recruit vs. Retain
      await wrapper.find('[data-testid="playground-scenario-outreach-vs-retention"]').trigger("click");
      expect(wrapper.text()).toContain("Recruitment Drive");
      expect(wrapper.text()).toContain("Retention Program");
    });

    it("respects the onboardingLeveragePlayground feature flag for safe rollout", () => {
      initFeatureFlags({ flags: { onboardingLeveragePlayground: { enabled: false } } });
      const { wrapper } = mountPlayground({}, "en-us");
      expect(wrapper.find('[data-testid="leverage-playground"]').exists()).toBe(false);
    });
  });

  describe("3. Zero onboarding friction, no login required, and embedded views", () => {
    it("is accessible on public paths without authentication (/m/sample and /landing)", () => {
      expect(isPublicPath("/m/sample")).toBe(true);
      expect(isPublicPath("/landing")).toBe(true);

      // Component mounts cleanly with NO Pinia/Vuex auth store and NO login state
      const { wrapper } = mountPlayground({}, "en-us");
      expect(wrapper.find('[data-testid="leverage-playground"]').exists()).toBe(true);
      expect(wrapper.text()).toContain("No Account Needed");
    });

    it("is embedded in the sample model view (PageModelDossier at /m/sample)", async () => {
      const missingKeys = [];
      const i18n = createI18n({
        legacy: true,
        locale: "en-us",
        messages,
        missing: (_loc, key) => missingKeys.push(key)
      });

      const wrapper = mount(PageModelDossier, {
        global: {
          plugins: [[Quasar, { components }], i18n],
          mocks: { $route: { params: { modelId: "sample" } } },
          stubs: {
            "q-page": { template: "<div class='q-page'><slot /></div>" },
            "q-slider": {
              props: ["modelValue", "min", "max", "step"],
              emits: ["update:modelValue"],
              template:
                "<input type='range' class='q-slider' :value='modelValue' @input=\"$emit('update:modelValue', Number($event.target.value))\" />"
            },
            "q-table": {
              props: ["rows", "columns"],
              template: "<div class='q-table'></div>"
            }
          }
        }
      });

      await flushPromises();
      expect(wrapper.find('[data-testid="leverage-playground"]').exists()).toBe(true);
      expect(wrapper.text()).toContain("Feel How Systemic Leverage Works");
      expect(missingKeys).toEqual([]);
    });

    it("is embedded on the landing page (PageLanding) with a link to /m/sample", () => {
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
            "q-page": { template: "<div class='q-page'><slot /></div>" },
            "router-link": {
              props: ["to"],
              template: "<a :href='to'><slot /></a>"
            }
          }
        }
      });

      expect(wrapper.find('[data-testid="leverage-playground"]').exists()).toBe(true);
      const sampleCta = wrapper.find('[data-testid="playground-sample-link"]');
      expect(sampleCta.exists()).toBe(true);
      expect(sampleCta.attributes("href")).toBe("/m/sample");
    });

    it("renders cleanly in en-us (zero Chinese chars) and zh-tw (with 效應比) with zero missing keys", () => {
      const en = mountPlayground({}, "en-us");
      expect(en.missingKeys).toEqual([]);
      expect(en.wrapper.text().match(/[\u4e00-\u9fff]/g)).toBeNull();

      const zh = mountPlayground({}, "zh-tw");
      expect(zh.missingKeys).toEqual([]);
      expect(zh.wrapper.text()).toContain("效應比");
      expect(zh.wrapper.text()).toContain("定價與銷量");
      expect(zh.wrapper.text()).toContain("擴編與現金跑道");
    });
  });
});
