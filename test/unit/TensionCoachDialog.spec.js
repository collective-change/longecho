import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import * as All from "quasar";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import TensionCoachDialog from "@/components/Actions/Modals/TensionCoachDialog.vue";
import AddAction from "@/components/Actions/Modals/AddAction.vue";
import { useActionsStore } from "@/store/store-actions";
import { useModelStore } from "@/store/store-model";
import { useOrgsStore } from "@/store/store-orgs";
import { initFeatureFlags, resetFeatureFlags } from "@/utils/featureFlags";
import {
  findRelevantLeverageFactors,
  heuristicRefineTension,
  heuristicProposeTensionActions,
  compileTensionCandidateAction
} from "@/utils/util-tensionCoach";

const { httpsCallableMock } = vi.hoisted(() => ({
  httpsCallableMock: vi.fn()
}));

vi.mock("firebase/functions", () => ({
  httpsCallable: httpsCallableMock,
  getFunctions: vi.fn(() => ({})),
  connectFunctionsEmulator: vi.fn()
}));

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

const SAMPLE_NODES = [
  {
    id: "node-vol",
    name: "Active Volunteers",
    symbol: "activeVolunteers",
    unit: "",
    formula: "delay(activeVolunteers, dt, 40) + signups - volunteerChurn",
    influencers: []
  },
  {
    id: "node-churn",
    name: "Volunteer Churn",
    symbol: "volunteerChurn",
    unit: "",
    formula: "activeVolunteers * 0.15",
    influencers: ["node-vol"]
  },
  {
    id: "node-meals",
    name: "Monthly Meals Served",
    symbol: "monthlyMeals",
    unit: "",
    formula: "activeVolunteers * 25",
    influencers: ["node-vol"]
  },
  {
    id: "node-spend",
    name: "oneTimeSpending",
    symbol: "oneTimeSpending",
    unit: "USD",
    formula: "0",
    influencers: []
  }
];

function mountTensionCoach({ props = {}, locale = "en-us", org = null, model = null, nodes = SAMPLE_NODES } = {}) {
  const store = createPinia();
  setActivePinia(store);

  const actionsStore = useActionsStore(store);
  actionsStore.addAction = vi.fn().mockResolvedValue("new-action-id");

  useModelStore(store).$patch({
    nodes,
    currentModel: model || { id: "model-1", name: "Community Kitchen Model" }
  });
  useOrgsStore(store).$patch({
    currentOrg: org || { id: "org-1", name: "Community Kitchen", goal: "Feed neighbors daily", currency: "USD" }
  });

  const missingKeys = [];
  const i18n = createI18n({
    legacy: true,
    locale,
    messages,
    missing: (_loc, key) => missingKeys.push(key)
  });

  const notifySpy = vi.fn();
  const wrapper = mount(TensionCoachDialog, {
    props,
    global: {
      plugins: [
        [Quasar, { components, directives: { ClosePopup: All.ClosePopup } }],
        store,
        i18n
      ],
      mocks: {
        $route: { params: { orgId: "org-1", modelId: "model-1" } },
        $q: { notify: notifySpy }
      },
      stubs: {
        "q-dialog": { template: "<div><slot /></div>" },
        "q-tooltip": { template: "<span />" }
      }
    }
  });

  return { wrapper, actionsStore, notifySpy, missingKeys, store };
}

describe("todo547: util-tensionCoach helpers", () => {
  it("findRelevantLeverageFactors ranks matching factors and graph centrality while excluding accounting role factors", () => {
    const ranked = findRelevantLeverageFactors("volunteer churn and retention", SAMPLE_NODES);
    expect(ranked.length).toBeGreaterThanOrEqual(2);
    expect(ranked.some((r) => r.factorSymbol === "oneTimeSpending")).toBe(false);
    expect(ranked[0].factorSymbol).toBe("volunteerChurn");
  });

  it("heuristicRefineTension deconstructs comparative statements in English and Chinese", () => {
    const en = heuristicRefineTension(
      "Volunteer onboarding is slow, but community demand keeps rising",
      SAMPLE_NODES,
      { currency: "USD", goal: "Serve daily meals" }
    );
    expect(en.whatIs).toContain("Volunteer onboarding is slow");
    expect(en.whatCouldBe).toContain("community demand keeps rising");
    expect(en.coreTension).toBeTruthy();
    expect(en.suggestedLeveragePoints.length).toBeGreaterThanOrEqual(1);

    const zh = heuristicRefineTension(
      "目前志工培訓太慢，但希望能穩定擴大社區供餐",
      [
        { id: "n1", name: "志工人數", symbol: "activeVolunteers", formula: "50", influencers: [] },
        { id: "n2", name: "每月供餐份數", symbol: "monthlyMeals", formula: "activeVolunteers * 20", influencers: ["n1"] }
      ],
      { currency: "TWD", goal: "穩定供餐" }
    );
    expect(zh.whatIs).toContain("目前志工培訓太慢");
    expect(zh.whatCouldBe).toContain("穩定擴大社區供餐");
    expect(zh.coreTension).toContain("？");
  });

  it("heuristicProposeTensionActions generates 2-3 distinct candidates honoring targetLeverageSymbols", () => {
    const res = heuristicProposeTensionActions(
      {
        whatIs: "High volunteer churn",
        whatCouldBe: "Stable volunteer corps",
        coreTension: "Churn drains capacity",
        targetLeverageSymbols: ["volunteerChurn", "monthlyMeals"]
      },
      SAMPLE_NODES,
      { currency: "USD" }
    );
    expect(res.candidates.length).toBe(3);
    expect(res.candidates[0].targetFactorSymbols).toContain("volunteerChurn");
    expect(res.candidates[0].proposal.impacts.length).toBeGreaterThanOrEqual(1);
    expect(res.candidates[0].proposal.impacts[0].nodeId).toBe("node-churn");
  });

  it("compileTensionCandidateAction creates simulation-ready action with tension provenance", () => {
    const proposed = heuristicProposeTensionActions(
      {
        whatIs: "Coordinator overload",
        whatCouldBe: "Peer onboarding",
        coreTension: "Onboarding bottleneck limits scale",
        targetLeverageSymbols: ["volunteerChurn"]
      },
      SAMPLE_NODES,
      { currency: "USD" }
    );

    const compiled = compileTensionCandidateAction(
      proposed.candidates[0],
      {
        whatIs: "Coordinator overload",
        whatCouldBe: "Peer onboarding",
        coreTension: "Onboarding bottleneck limits scale"
      },
      SAMPLE_NODES,
      "org-1"
    );

    expect(compiled.orgId).toBe("org-1");
    expect(compiled.actionMchState.value).toBe("initiating");
    expect(compiled.notes).toContain("Core Tension: Onboarding bottleneck limits scale");
    expect(compiled.tensionContext.coreTension).toBe("Onboarding bottleneck limits scale");
    expect(compiled.impacts.length).toBeGreaterThanOrEqual(1);
    expect(compiled.impacts[0].nodeId).toBe("node-churn");
  });
});

describe("todo547: TensionCoachDialog.vue interactive two-step flow", () => {
  beforeEach(() => {
    resetFeatureFlags();
    httpsCallableMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetFeatureFlags();
  });

  it("completes Step 1 -> Step 2 -> Step 3 via refineTension and proposeTensionActions callables with user tweaks", async () => {
    const refineFn = vi.fn().mockResolvedValue({
      data: {
        refined: {
          whatIs: "Manual onboarding takes 3 weeks per volunteer.",
          whatCouldBe: "New volunteers become active within 5 days.",
          coreTension: "Slow manual onboarding delays volunteer activation while meal demand climbs.",
          coachingNote: "Look at volunteerChurn and activeVolunteers in the causal graph.",
          suggestedLeveragePoints: [
            {
              factorSymbol: "volunteerChurn",
              factorName: "Volunteer Churn",
              roleInTension: "Outflow draining stock",
              leverageRationale: "Stabilizes volunteer retention."
            },
            {
              factorSymbol: "activeVolunteers",
              factorName: "Active Volunteers",
              roleInTension: "Primary capacity stock",
              leverageRationale: "Drives monthlyMeals."
            }
          ]
        }
      }
    });

    const proposeFn = vi.fn().mockResolvedValue({
      data: {
        summary: "Three initiatives targeting onboarding speed and retention.",
        candidates: [
          {
            id: "peer-pods",
            leveragePointSummary: "Cuts volunteerChurn via peer mentoring.",
            targetFactorSymbols: ["volunteerChurn"],
            causalPath: "Peer mentoring -> volunteerChurn drops -> activeVolunteers rises",
            proposal: {
              title: "Peer Mentor Onboarding Pods",
              summary: "Pair new volunteers with experienced captains.",
              estEffortHrs: 32,
              effortReasoning: "Workshop prep and captain training.",
              estSpending: 1200,
              spendingReasoning: "Training materials.",
              currency: "USD",
              impacts: [
                {
                  factorSymbol: "volunteerChurn",
                  factorName: "Volunteer Churn",
                  operation: "-",
                  operand: "3",
                  durationType: "for_period",
                  durationNumber: 12,
                  durationUnit: "months",
                  thenText: "Reduces monthly churn by 3 volunteers",
                  source: "Internal pilot"
                }
              ],
              notes: "Track 60-day retention."
            }
          },
          {
            id: "self-serve-shifts",
            leveragePointSummary: "Expands activeVolunteers throughput.",
            targetFactorSymbols: ["activeVolunteers"],
            causalPath: "Self-serve shifts -> activeVolunteers increases -> monthlyMeals grows",
            proposal: {
              title: "Self-Serve Shift Portal",
              summary: "Automate weekly kitchen shift scheduling.",
              estEffortHrs: 45,
              effortReasoning: "Tool configuration and training.",
              estSpending: 2400,
              spendingReasoning: "Annual scheduling tool.",
              currency: "USD",
              impacts: [
                {
                  factorSymbol: "activeVolunteers",
                  factorName: "Active Volunteers",
                  operation: "+",
                  operand: "10",
                  durationType: "forever",
                  durationNumber: null,
                  durationUnit: null,
                  thenText: "Adds 10 active volunteer slots",
                  source: "Coordinator capacity audit"
                }
              ],
              notes: "Keep phone hotline for seniors."
            }
          }
        ]
      }
    });

    httpsCallableMock.mockImplementation((_fns, name) => {
      if (name === "refineTension") return refineFn;
      if (name === "proposeTensionActions") return proposeFn;
      return vi.fn();
    });

    const { wrapper, actionsStore, notifySpy } = mountTensionCoach();

    // Step 1: enter raw tension & refine
    expect(wrapper.vm.step).toBe("input");
    const rawInput = wrapper.find('[data-testid="tension-raw-input"]');
    await rawInput.setValue("Volunteers wait weeks to get onboarded while demand is rising.");
    await wrapper.find('[data-testid="tension-refine-btn"]').trigger("click");
    await flushPromises();

    expect(refineFn).toHaveBeenCalledTimes(1);
    const refinePayload = refineFn.mock.calls[0][0];
    expect(refinePayload.orgId).toBe("org-1");
    expect(refinePayload.modelId).toBe("model-1");
    expect(refinePayload.rawTension).toContain("Volunteers wait weeks");
    expect(typeof refinePayload.idempotencyKey).toBe("string");

    // Step 2: confirmation card rendered
    expect(wrapper.vm.step).toBe("confirm");
    expect(wrapper.find('[data-testid="tension-confirmation-card"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="tension-coaching-note"]').text()).toContain("volunteerChurn");

    // Tweak core tension & toggle off one leverage chip
    await wrapper.find('[data-testid="tension-core-input"]').setValue(
      "Tweaked Core Tension: Onboarding latency caps active volunteers."
    );
    await wrapper.find('[data-testid="tension-leverage-chip-activeVolunteers"]').trigger("click");
    expect(wrapper.vm.selectedLeverageSymbols).toEqual(["volunteerChurn"]);

    await wrapper.find('[data-testid="tension-confirm-btn"]').trigger("click");
    await flushPromises();

    expect(proposeFn).toHaveBeenCalledTimes(1);
    const proposePayload = proposeFn.mock.calls[0][0];
    expect(proposePayload.coreTension).toBe("Tweaked Core Tension: Onboarding latency caps active volunteers.");
    expect(proposePayload.targetLeverageSymbols).toEqual(["volunteerChurn"]);

    // Step 3: candidate cards rendered
    expect(wrapper.vm.step).toBe("proposals");
    expect(wrapper.find('[data-testid="tension-candidate-card-0"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="tension-candidate-card-1"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="tension-candidate-causal-path-0"]').text()).toContain("Peer mentoring");

    // Add single action first
    await wrapper.find('[data-testid="tension-create-single-0"]').trigger("click");
    await flushPromises();

    expect(actionsStore.addAction).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="tension-candidate-added-0"]').exists()).toBe(true);
    expect(wrapper.emitted("actions-created")).toHaveLength(1);

    // Add remaining selected action via batch button -> emits actions-created & close
    await wrapper.find('[data-testid="tension-create-selected-btn"]').trigger("click");
    await flushPromises();

    expect(actionsStore.addAction).toHaveBeenCalledTimes(2);
    expect(actionsStore.addAction.mock.calls[1][0].impacts[0].nodeId).toBe("node-vol");
    expect(wrapper.emitted("actions-created")).toHaveLength(2);
    expect(wrapper.emitted("close")).toBeTruthy();
    expect(notifySpy).toHaveBeenCalled();
  });

  it("falls back to offline heuristics when Cloud Functions fail and preserves edits across back navigation", async () => {
    httpsCallableMock.mockImplementation(() =>
      vi.fn().mockRejectedValue(new Error("AI provider not configured"))
    );

    const { wrapper, notifySpy } = mountTensionCoach();

    await wrapper.find('[data-testid="tension-raw-input"]').setValue(
      "Volunteer churn is high, but we want reliable meal service."
    );
    await wrapper.find('[data-testid="tension-refine-btn"]').trigger("click");
    await flushPromises();

    expect(wrapper.vm.step).toBe("confirm");
    expect(wrapper.vm.usedFallback).toBe(true);
    expect(notifySpy).toHaveBeenCalled();

    await wrapper.find('[data-testid="tension-confirm-btn"]').trigger("click");
    await flushPromises();

    expect(wrapper.vm.step).toBe("proposals");
    expect(wrapper.vm.candidates.length).toBeGreaterThanOrEqual(2);

    // Navigate back to Step 2 and Step 1 without losing text
    await wrapper.find('[data-testid="tension-back-to-confirm-btn"]').trigger("click");
    expect(wrapper.vm.step).toBe("confirm");
    await wrapper.find('[data-testid="tension-back-to-input-btn"]').trigger("click");
    expect(wrapper.vm.step).toBe("input");
    expect(wrapper.vm.rawTension).toContain("Volunteer churn is high");
  });

  it("integrates into AddAction.vue behind aiTensionCoach feature flag while keeping aiDraft default", () => {
    const store = createPinia();
    setActivePinia(store);
    useModelStore(store).$patch({ nodes: SAMPLE_NODES, currentModel: { id: "m1" } });
    useOrgsStore(store).$patch({ currentOrg: { id: "org-1", currency: "USD" } });

    const mountAddAction = () =>
      mount(AddAction, {
        global: {
          plugins: [
            [Quasar, { components, directives: { ClosePopup: All.ClosePopup } }],
            store,
            createI18n({ legacy: true, locale: "en-us", messages })
          ],
          mocks: {
            $route: { params: { orgId: "org-1", modelId: "m1" } },
            $q: { notify: vi.fn() }
          },
          stubs: { "q-dialog": { template: "<div><slot /></div>" } }
        }
      });

    const enabledWrapper = mountAddAction();
    expect(enabledWrapper.vm.activeTab).toBe("aiDraft");
    expect(enabledWrapper.find('[data-testid="tab-tension-coach"]').exists()).toBe(true);

    initFeatureFlags({ flags: { aiTensionCoach: { enabled: false } } });
    const disabledWrapper = mountAddAction();
    expect(disabledWrapper.find('[data-testid="tab-tension-coach"]').exists()).toBe(false);
  });

  it("mounts cleanly across all 5 locales with zero missing i18n keys", async () => {
    httpsCallableMock.mockImplementation(() =>
      vi.fn().mockRejectedValue(new Error("offline"))
    );

    for (const locale of ["en-us", "zh-tw", "zh-cn", "es", "ja"]) {
      const { wrapper, missingKeys } = mountTensionCoach({ locale });
      await wrapper.find('[data-testid="tension-raw-input"]').setValue("Volunteer bottleneck");
      await wrapper.find('[data-testid="tension-refine-btn"]').trigger("click");
      await flushPromises();
      await wrapper.find('[data-testid="tension-confirm-btn"]').trigger("click");
      await flushPromises();
      expect(missingKeys, `Missing i18n keys in locale '${locale}'`).toEqual([]);
    }
  });
});
