import { describe, it, expect, vi, beforeEach } from "vitest";
import { reactive } from "vue";
import { mount, flushPromises } from "@vue/test-utils";
import * as All from "quasar";
import { createI18n } from "vue-i18n";
import { getDoc, getDocs } from "firebase/firestore";
import messages from "@/i18n";
import PageModelDossier from "@/pages/PageModelDossier.vue";

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

// Mock Firestore getDoc and getDocs
const mockGetActions = vi.fn();

vi.mock("@/boot/firebase", () => ({
  firebaseDb: {},
  firebaseFunctions: {}
}));

vi.mock("firebase/functions", () => ({
  httpsCallable: vi.fn(() => (...args) => mockGetActions(...args))
}));

vi.mock("firebase/firestore", () => ({
  doc: vi.fn(),
  getDoc: vi.fn(async () => ({
    exists: () => true,
    id: "test-model-public",
    data: () => ({
      name: "Emergency Mobile Health Model",
      description: "Regional preventative clinic coverage and medical supply surge simulation."
    })
  })),
  collection: vi.fn(),
  query: vi.fn((col) => col),
  limit: vi.fn(),
  getCountFromServer: vi.fn(async () => ({ data: () => ({ count: 2 }) })),
  getDocs: vi.fn(async () => ({
    docs: [
      { id: "n1", data: () => ({ symbol: "MC", name: "Mobile Clinics", initialValue: 10, units: "clinics" }) },
      { id: "n2", data: () => ({ symbol: "PT", name: "Patients Treated", initialValue: 500, units: "people" }) }
    ]
  }))
}));

function mountDossier(locale = "en-us", modelId = "test-model-public", { missingKeys = null } = {}) {
  const i18n = createI18n({
    legacy: true,
    locale,
    messages,
    ...(missingKeys ? { missing: (_loc, key) => missingKeys.push(key) } : {})
  });
  return mount(PageModelDossier, {
    global: {
      plugins: [[Quasar, { components }], i18n],
      mocks: {
        $route: reactive({ params: { modelId } })
      },
      stubs: {
        "q-page": { template: "<div class='q-page'><slot /></div>" },
        "q-slider": { props: ["modelValue"], template: "<input type='range' class='q-slider' />" },
        "q-table": {
          props: ["rows", "columns"],
          template: "<div class='q-table'><div v-for='r in rows' :key='r.id'>{{ r.title }}</div><slot name='body-cell-leverage' :value='3.45' /></div>"
        }
      }
    }
  });
}

describe("PageModelDossier.vue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetActions.mockResolvedValue({ data: { actions: [] } });
  });

  it("MIPA-14: loads actions through the public callable and ranks them by leverage", async () => {
    mockGetActions.mockResolvedValue({
      data: {
        actions: [
          { id: "a1", title: "Low action", actionLeverage: 1.5 },
          { id: "a2", title: "Top action", actionLeverage: 12.25 }
        ]
      }
    });
    const wrapper = mountDossier("en-us");
    await wrapper.vm.fetchDossierData();

    expect(mockGetActions).toHaveBeenCalledWith({ modelId: "test-model-public" });
    expect(wrapper.vm.rawActions).toHaveLength(2);
    expect(wrapper.vm.dossier.actionsCount).toBe(2);
    expect(wrapper.vm.dossier.rankedActions[0].title).toBe("Top action");
    expect(wrapper.vm.topLeverageFormatted).toBe("12.25");
  });

  it("MIPA-14: a failed actions read leaves the dossier rendering with zero actions", async () => {
    mockGetActions.mockRejectedValue(new Error("not-found"));
    const wrapper = mountDossier("en-us");
    await wrapper.vm.fetchDossierData();

    expect(wrapper.vm.dossier.actionsCount).toBe(0);
    expect(wrapper.vm.dossier.factorsCount).toBe(0);
    expect(wrapper.vm.topLeverageFormatted).toBe("-");
  });

  it("MIPA-14 (measured): a slider changes the factor's displayed value but not the ranking", async () => {
    mockGetActions.mockResolvedValue({
      data: {
        actions: [
          { id: "a1", title: "B", actionLeverage: 2 },
          { id: "a2", title: "A", actionLeverage: 8 }
        ]
      }
    });
    const wrapper = mountDossier("en-us");
    await wrapper.vm.fetchDossierData();
    wrapper.vm.rawNodes = [{ id: "n1", symbol: "MC", name: "Mobile Clinics", initialValue: 10, units: "clinics" }];
    const before = wrapper.vm.dossier;
    expect(before.factors[0].perturbedValue).toBe(10);

    wrapper.vm.perturbations["n1"] = 50;
    const after = wrapper.vm.dossier;
    expect(after.factors[0].perturbedValue).toBe(15);
    expect(after.rankedActions.map((a) => a.actionLeverage)).toEqual(
      before.rankedActions.map((a) => a.actionLeverage)
    );
  });

  it("renders the public dossier in English with zero Chinese characters", async () => {
    const wrapper = mountDossier("en-us");
    await wrapper.vm.fetchDossierData();

    const text = wrapper.text();
    expect(text).toContain("Public Strategic Dossier");
    expect(text).toContain("Emergency Mobile Health Model");
    expect(text).not.toContain("System Factors"); // factor graph is not public (todo357)
    expect(text).toContain("Strategic Actions");
    expect(text).toContain("Print / Export PDF");

    const chineseMatches = text.match(/[\u4e00-\u9fff]/g);
    expect(chineseMatches).toBeNull();
  });

  it("renders in Traditional Chinese with elegant phrasing and 效應比", async () => {
    const wrapper = mountDossier("zh-tw");
    await wrapper.vm.fetchDossierData();

    const text = wrapper.text();
    expect(text).toContain("公開策略決策檔案");
    expect(text).toContain("訪客唯讀模擬沙盒");
    expect(text).toContain("策略行動方案");
    expect(text).toContain("最高效應比");
  });

  it("resets factor perturbations when requested", async () => {
    const wrapper = mountDossier("en-us");
    await wrapper.vm.fetchDossierData();
    wrapper.vm.rawNodes = [{ id: "n1", symbol: "MC", name: "Mobile Clinics", initialValue: 10, units: "clinics" }];

    wrapper.vm.perturbations["n1"] = 30;
    expect(wrapper.vm.perturbations["n1"]).toBe(30);

    wrapper.vm.resetPerturbations();
    expect(wrapper.vm.resetPerturbations).toBeDefined();
    expect(wrapper.vm.perturbations["n1"]).toBe(0);
  });

  it("renders portfolio climate pressure and action climate pressure provenance (MIPA-30)", async () => {
    mockGetActions.mockResolvedValue({
      data: {
        actions: [
          {
            id: "act-solar",
            title: "Solar Deployment",
            actionLeverage: 5.5,
            climatePressure: {
              activityQuantity: 100000,
              activityUnit: "kWh",
              pressureValue: 49.5,
              pressureUnit: "tCO2e",
              scope: 2,
              factorId: "elec-grid-tw-2023",
              factorName: "Electricity Grid Mix (Taiwan)",
              authority: "Bureau of Energy, MOEA & IPCC AR6",
              citationUrl: "https://www.moeaea.gov.tw",
              licence: "Open Government Data Licence v1.0",
              version: "AR6-2023v1",
              geography: "TW"
            }
          }
        ]
      }
    });

    const wrapper = mountDossier("en-us");
    await wrapper.vm.fetchDossierData();

    expect(wrapper.vm.dossier.portfolioPressures).toBeDefined();
    expect(wrapper.vm.dossier.portfolioPressures.totalTCO2e).toBe(49.5);
    expect(wrapper.vm.dossier.portfolioPressures.byScope.scope2).toBe(49.5);
    expect(wrapper.vm.dossier.actionPressures).toHaveLength(1);
    expect(wrapper.vm.dossier.actionPressures[0].authority).toBe("Bureau of Energy, MOEA & IPCC AR6");
    expect(wrapper.vm.dossier.actionPressures[0].citationUrl).toBe("https://www.moeaea.gov.tw");

    const text = wrapper.text();
    expect(text).toContain("Portfolio Climate Pressure");
    expect(text).toContain("49.5 tCO2e");
    expect(text).toContain("Action Climate Pressures and Emission Factor Provenance");
  });

  it("renders counterfactual arm status, value flags, and method statement in ranked actions table (MIPA-40)", async () => {
    mockGetActions.mockResolvedValue({
      data: {
        actions: [
            {
              id: "act-cf-measured",
              title: "Clinical Trial Outreach",
              actionLeverage: 18.2,
              marginalTotalBenefitNpv: 54000,
              totalRoi: 3.2,
              counterfactual: {
                armType: "measured",
                method: "difference_in_differences",
                attributionDate: "2026-11-18",
                assumptions: "Parallel trends in pre-treatment cohorts",
                limits: "Cross-district referral spillover",
                series: [{ date: "2026-11-18", value: 42, type: "measured" }]
              }
            },
            {
              id: "act-cf-declared",
              title: "General Maintenance",
              actionLeverage: 4.1,
              marginalTotalBenefitNpv: 12000,
              totalRoi: 1.1
            }
          ]
        }
    });

    const wrapper = mountDossier("en-us");
    await wrapper.vm.fetchDossierData();

    const ranked = wrapper.vm.dossier.rankedActions;
    expect(ranked).toHaveLength(2);
    expect(ranked[0].id).toBe("act-cf-measured");
    expect(ranked[0].counterfactualArm.isMeasured).toBe(true);
    expect(ranked[0].valueFlags.actionLeverage).toBe("measured");
    expect(ranked[0].counterfactualArm.statement).toBe(
      "The counterfactual is observed, chosen by Difference-in-Differences (DiD), on 2026-11-18."
    );
    expect(ranked[0].counterfactualArm.assumptions).toBe("Parallel trends in pre-treatment cohorts");
    expect(ranked[0].counterfactualArm.limits).toBe("Cross-district referral spillover");

    expect(ranked[1].id).toBe("act-cf-declared");
    expect(ranked[1].counterfactualArm.isMeasured).toBe(false);
    expect(ranked[1].valueFlags.actionLeverage).toBe("declared");

    const cfCol = wrapper.vm.actionColumns.find(c => c.name === "counterfactualArm");
    expect(cfCol).toBeDefined();
    expect(cfCol.field(ranked[0])).toBe("measured");
    expect(cfCol.field(ranked[1])).toBe("declared");
  });

  it("MIPA-60 / todo542: /m/sample explicitly loads localized English sample model without reading Firestore", async () => {
    const missingKeys = [];
    const wrapper = mountDossier("en-us", "sample", { missingKeys });
    await flushPromises();

    expect(getDoc).not.toHaveBeenCalled();
    expect(wrapper.vm.notFound).toBe(false);
    expect(wrapper.find("[data-testid='dossier-not-found']").exists()).toBe(false);
    expect(wrapper.find("[data-testid='dossier-main-content']").exists()).toBe(true);
    expect(wrapper.text()).not.toContain("Community Emergency Surge & Relief Model");
    expect(wrapper.text()).toContain("Riverside Food Bank (sample)");
    expect(wrapper.text()).toContain("Run a volunteer recruitment drive");
    expect(wrapper.vm.dossier.factorsCount).toBe(20);
    expect(wrapper.vm.dossier.actionsCount).toBe(3);
    expect(wrapper.vm.dossier.rankedActions[0].key).toBe("recruit");
    expect(wrapper.vm.dossier.rankedActions[0].actionLeverage).toBeGreaterThan(0);
    expect(wrapper.vm.dossier.rankedActions[1].actionLeverage).toBeLessThan(0);
    expect(wrapper.vm.dossier.rankedActions[2].actionLeverage).toBeLessThan(0);
    expect(wrapper.vm.dossier.factors.find(f => f.symbol === "mealsServed")?.baseValue).toBeGreaterThan(0);
    expect(missingKeys).toEqual([]);
  });

  it("MIPA-60 / todo542: /m/sample renders Traditional Chinese sample model and updates on locale switch", async () => {
    const missingKeys = [];
    const wrapper = mountDossier("zh-tw", "sample", { missingKeys });
    await flushPromises();

    expect(getDoc).not.toHaveBeenCalled();
    expect(wrapper.vm.notFound).toBe(false);
    expect(wrapper.text()).toContain("河濱食物銀行（範例）");
    expect(wrapper.text()).toContain("舉辦志工招募活動");
    expect(wrapper.text()).not.toContain("Community Emergency Surge & Relief Model");
    expect(wrapper.vm.rawModel.currency).toBe("TWD");
    expect(missingKeys).toEqual([]);

    // Switching locale live updates the sample model text without re-fetching Firestore
    wrapper.vm.$i18n.locale = "en-us";
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("Riverside Food Bank (sample)");
    expect(wrapper.vm.rawModel.currency).toBe("USD");
  });

  it("todo542: /m/non-existent-id renders explicit Not Found / Private state and never displays Riverside Food Bank", async () => {
    const missingKeys = [];
    getDoc.mockResolvedValueOnce({ exists: () => false, id: "non-existent-id", data: () => undefined });

    const wrapper = mountDossier("en-us", "non-existent-id", { missingKeys });
    await flushPromises();

    expect(wrapper.vm.notFound).toBe(true);
    expect(wrapper.vm.rawOrg).toBeNull();
    expect(wrapper.find("[data-testid='dossier-not-found']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='dossier-main-content']").exists()).toBe(false);

    const text = wrapper.text();
    expect(text).toContain("Dossier Not Found or Private");
    expect(text).not.toContain("Riverside Food Bank");
    expect(text).not.toContain("河濱食物銀行");
    expect(text.match(/[\u4e00-\u9fff]/g)).toBeNull();
    expect(missingKeys).toEqual([]);

    const sampleBtn = wrapper.findComponent("[data-testid='dossier-not-found-sample-btn']");
    const signInBtn = wrapper.findComponent("[data-testid='dossier-not-found-signin-btn']");
    const homeBtn = wrapper.findComponent("[data-testid='dossier-not-found-home-btn']");
    expect(sampleBtn.exists()).toBe(true);
    expect(sampleBtn.props("to")).toBe("/m/sample");
    expect(signInBtn.exists()).toBe(true);
    expect(signInBtn.props("to")).toBe("/auth");
    expect(homeBtn.exists()).toBe(true);
    expect(homeBtn.props("to")).toBe("/");
  });

  it("todo542: /m/non-existent-id renders localized Traditional Chinese Not Found / Private state", async () => {
    const missingKeys = [];
    getDoc.mockResolvedValueOnce({ exists: () => false, id: "non-existent-id", data: () => undefined });

    const wrapper = mountDossier("zh-tw", "non-existent-id", { missingKeys });
    await flushPromises();

    expect(wrapper.vm.notFound).toBe(true);
    expect(wrapper.find("[data-testid='dossier-not-found']").exists()).toBe(true);
    const text = wrapper.text();
    expect(text).toContain("找不到此決策檔案，或檔案為非公開");
    expect(text).toContain("探索範例決策檔案");
    expect(text).toContain("返回首頁");
    expect(text).not.toContain("河濱食物銀行");
    expect(text).not.toContain("Riverside Food Bank");
    expect(missingKeys).toEqual([]);
  });

  it("todo542: private model (isPublic: false) renders explicit Not Found / Private state without leaking title or sample", async () => {
    const missingKeys = [];
    getDoc.mockResolvedValueOnce({
      exists: () => true,
      id: "private-model",
      data: () => ({ name: "Secret Strategic Plan", isPublic: false })
    });

    const wrapper = mountDossier("en-us", "private-model", { missingKeys });
    await flushPromises();

    expect(wrapper.vm.notFound).toBe(true);
    expect(wrapper.vm.rawOrg).toBeNull();
    expect(wrapper.find("[data-testid='dossier-not-found']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='dossier-main-content']").exists()).toBe(false);
    expect(wrapper.text()).toContain("Dossier Not Found or Private");
    expect(wrapper.text()).not.toContain("Secret Strategic Plan");
    expect(wrapper.text()).not.toContain("Riverside Food Bank");
    expect(wrapper.text()).not.toContain("河濱食物銀行");
    expect(missingKeys).toEqual([]);
  });

  it("todo542: transitions to Not Found / Private when getDoc rejects, and never reads nodes directly", async () => {
    getDoc.mockRejectedValueOnce(new Error("permission-denied"));
    const firstWrapper = mountDossier("en-us", "restricted-model");
    await flushPromises();
    expect(firstWrapper.vm.notFound).toBe(true);
    expect(firstWrapper.vm.rawOrg).toBeNull();
    expect(firstWrapper.find("[data-testid='dossier-not-found']").exists()).toBe(true);
    expect(firstWrapper.text()).not.toContain("Riverside Food Bank");

    // todo357: the public page never reads nodes/snapshots directly; the callable alone feeds it.
    getDocs.mockClear();
    const secondWrapper = mountDossier("en-us");
    await flushPromises();
    expect(getDocs).not.toHaveBeenCalled();
    expect(secondWrapper.vm.rawNodes).toEqual([]);
  });

  it("todo542: navigating from /m/non-existent-id to /m/sample clears notFound and loads the sample dossier", async () => {
    getDoc.mockResolvedValueOnce({ exists: () => false, id: "non-existent-id", data: () => undefined });

    const wrapper = mountDossier("en-us", "non-existent-id");
    await flushPromises();
    expect(wrapper.vm.notFound).toBe(true);
    expect(wrapper.find("[data-testid='dossier-not-found']").exists()).toBe(true);

    wrapper.vm.$route.params.modelId = "sample";
    await flushPromises();
    expect(wrapper.vm.notFound).toBe(false);
    expect(wrapper.find("[data-testid='dossier-not-found']").exists()).toBe(false);
    expect(wrapper.find("[data-testid='dossier-main-content']").exists()).toBe(true);
    expect(wrapper.text()).toContain("Riverside Food Bank (sample)");
  });

  it("todo236: dossier table headers carry units for benefit (currency) and roi (dimensionless multiple)", async () => {
    mockGetActions.mockResolvedValue({
      data: {
        actions: [
          { id: "a1", title: "Action A", actionLeverage: 94928.48, marginalTotalBenefitNpv: 278194, totalRoi: 308.1 }
        ]
      }
    });
    const wrapper = mountDossier("en-us");
    await wrapper.vm.fetchDossierData();

    // Leverage formatted with thousands separator and unitless (no 'x')
    expect(wrapper.vm.topLeverageFormatted).toBe("94,928.48");

    // Column headers carry units
    const cols = wrapper.vm.actionColumns;
    const benefitCol = cols.find(c => c.name === "benefit");
    const roiCol = cols.find(c => c.name === "roi");
    const leverageCol = cols.find(c => c.name === "leverage");

    expect(benefitCol).toBeDefined();
    expect(benefitCol.label).toBe("Total benefit (USD)");

    expect(roiCol).toBeDefined();
    expect(roiCol.label).toBe("ROI (x)");

    expect(leverageCol).toBeDefined();
    expect(leverageCol.label).toContain("Leverage");

    // In zh-tw locale with TWD currency
    wrapper.vm.rawModel = { ...wrapper.vm.rawModel, currency: "TWD" };
    wrapper.vm.$i18n.locale = "zh-tw";
    await wrapper.vm.$nextTick();
    const colsZh = wrapper.vm.actionColumns;
    const benefitColZh = colsZh.find(c => c.name === "benefit");
    const roiColZh = colsZh.find(c => c.name === "roi");
    expect(benefitColZh.label).toBe("總邊際效益 (TWD)");
    expect(roiColZh.label).toBe("總 ROI (x)");
  });
});
