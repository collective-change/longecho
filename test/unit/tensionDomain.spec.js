import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount } from "@vue/test-utils";
import * as All from "quasar";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import {
  createTension,
  createTensionRevision,
  validateTension,
  validateBaselineOverrides,
  compareTensionToRevision,
  extractTensionBaselineOverrides,
  adaptLegacySituationToTension,
  hasHolacracyGap,
  normalizeIdArray,
  TENSION_SCHEMA_VERSION
} from "@/models/tension";
import { createPiniaInstance, useTensionsStore } from "@/store/index";
import { useUiStore } from "@/store/store-ui";
import { useOrgsStore } from "@/store/store-orgs";
import { useModelStore } from "@/store/store-model";
import { useCalcResultsStore } from "@/store/store-calcResults";
import { useUiActionStore } from "@/store/store-uiAction";

const addDocCalls = [];

vi.mock("quasar", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    Notify: { create: vi.fn() }
  };
});

vi.mock("@/utils/util-show-error-message", () => ({
  showErrorMessage: vi.fn()
}));

vi.mock("@/boot/i18n", () => ({
  i18n: { global: { t: (k) => k } }
}));

vi.mock("@/utils/measure", () => ({
  measure: vi.fn()
}));

vi.mock("@/api/idb", () => ({
  default: {
    getSaveResultsOnDeviceForAction: vi.fn().mockResolvedValue(false),
    setSaveResultsOnDeviceForAction: vi.fn().mockResolvedValue(undefined),
    getResultsOfAction: vi.fn().mockResolvedValue(null)
  }
}));

vi.mock("@/boot/firebase", () => ({
  firebaseDb: {},
  firebaseAuth: { currentUser: { uid: "user-1" } }
}));

vi.mock("firebase/firestore", () => ({
  addDoc: vi.fn(async (col, data) => {
    addDocCalls.push({ path: col.path, data: structuredClone(data) });
    return { id: `act_${addDocCalls.length}` };
  }),
  arrayRemove: vi.fn(),
  arrayUnion: vi.fn(),
  collection: (_db, ...segs) => ({ path: segs.join("/") }),
  deleteDoc: vi.fn(async () => {}),
  deleteField: vi.fn(),
  doc: (_db, ...segs) => ({ path: segs.join("/") }),
  getCountFromServer: vi.fn(async () => ({ data: () => ({ count: 0 }) })),
  limit: (n) => ({ type: "limit", n }),
  DocumentReference: class DocumentReference {},
  onSnapshot: vi.fn(() => () => {}),
  query: (...args) => ({ args }),
  runTransaction: vi.fn(),
  serverTimestamp: () => "SERVER_TS",
  setDoc: vi.fn(async () => {}),
  where: (f, op, v) => ({ f, op, v }),
  writeBatch: vi.fn()
}));

const { useActionsStore, filterActionsForTension, normalizeActionTensionIds } =
  await import("@/store/store-actions");
const { default: LinkTensionsModal } = await import(
  "@/components/Actions/Modals/LinkTensionsModal.vue"
);
const { default: ActionSummary } = await import(
  "@/components/Actions/ActionSummary.vue"
);
const { default: PageTensions } = await import("@/pages/PageTensions.vue");

const { Quasar } = All;
const quasarComponents = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

describe("Holacracy Tension domain model, validation & revisions", () => {
  it("creates and validates Tension entities with whatIs vs whatCouldBe semantics", () => {
    const tension = createTension({
      id: "ten-q1",
      orgId: "org-1",
      modelId: "model-1",
      title: "Port Congestion Capacity Gap",
      whatIs: "Freight rates doubled to 240 and lead time is 18 days",
      whatCouldBe: "Diversified regional shipping routes keeping lead time under 7 days",
      baselineOverrides: { freightRate: 240, leadTimeDays: 18 },
      relatedActionIds: ["act-1", "act-1", "  act-2  "],
      context: { region: "APAC" }
    });

    expect(tension.id).toBe("ten-q1");
    expect(tension.title).toBe("Port Congestion Capacity Gap");
    expect(tension.whatIs).toBe("Freight rates doubled to 240 and lead time is 18 days");
    expect(tension.whatCouldBe).toBe(
      "Diversified regional shipping routes keeping lead time under 7 days"
    );
    expect(tension.baselineOverrides).toEqual({ freightRate: 240, leadTimeDays: 18 });
    expect(tension.relatedActionIds).toEqual(["act-1", "act-2"]);
    expect(tension.status).toBe("active");
    expect(tension.schemaVersion).toBe(TENSION_SCHEMA_VERSION);
    expect(Number.isFinite(tension.createdAt)).toBe(true);
    expect(hasHolacracyGap(tension)).toBe(true);
    expect(validateTension(tension)).toEqual({ valid: true, errors: [] });

    expect(validateBaselineOverrides({ a: 1, b: "5 USD" }).valid).toBe(true);
    expect(validateBaselineOverrides({ a: Number.NaN }).valid).toBe(false);
    expect(normalizeIdArray([" t1 ", "", "t1", "t2", null])).toEqual(["t1", "t2"]);
    expect(() => createTension({ title: "Bad", status: "unknown" })).toThrow(
      /Invalid tension status/
    );
  });

  it("adapts legacy v1 Situation records via expand-phase adapter", () => {
    const legacy = {
      id: "sit-legacy",
      orgId: "org-1",
      modelId: "model-1",
      name: "Legacy Supply Shock",
      description: "Observed freight surge",
      baselineValues: { freightRate: 300 },
      status: "active",
      createdAt: 1700000000000
    };
    const adapted = adaptLegacySituationToTension(legacy);
    expect(adapted.id).toBe("sit-legacy");
    expect(adapted.title).toBe("Legacy Supply Shock");
    expect(adapted.whatIs).toBe("Observed freight surge");
    expect(adapted.whatCouldBe).toBe("");
    expect(adapted.baselineOverrides).toEqual({ freightRate: 300 });
    expect(adapted.relatedActionIds).toEqual([]);
    expect(adapted.schemaVersion).toBe(TENSION_SCHEMA_VERSION);
    expect(validateTension(adapted)).toEqual({ valid: true, errors: [] });
    expect(adaptLegacySituationToTension(null)).toBeNull();
  });

  it("creates immutable milestone revisions and computes deltas against live reality", () => {
    const tension = createTension({
      id: "ten-live",
      title: "Volunteer Capacity Gap",
      whatIs: "100 active volunteers",
      whatCouldBe: "200 trained regional leads",
      baselineOverrides: { demand: 100, price: 10 },
      relatedActionIds: ["act-1"],
      context: { note: "Initial reading" }
    });

    const rev1 = createTensionRevision(tension, {
      milestoneName: "Jan Baseline",
      note: "Start of year",
      timestamp: 1700000000000
    });

    expect(rev1.tensionId).toBe("ten-live");
    expect(rev1.milestoneName).toBe("Jan Baseline");
    expect(rev1.status).toBe("active");
    expect(rev1.timestamp).toBe(1700000000000);
    expect(rev1.baselineOverrides).toEqual({ demand: 100, price: 10 });
    expect(rev1.relatedActionIds).toEqual(["act-1"]);

    // Mutating live tension must not corrupt historical snapshot
    tension.baselineOverrides.demand = 160;
    tension.baselineOverrides.fuelCost = 5;
    tension.relatedActionIds.push("act-2");
    tension.context.note = "Updated reading";

    expect(rev1.baselineOverrides.demand).toBe(100);
    expect(rev1.relatedActionIds).toEqual(["act-1"]);
    expect(rev1.context.note).toBe("Initial reading");

    const diffs = compareTensionToRevision(tension, rev1);
    expect(diffs).toEqual({
      demand: { before: 100, after: 160, delta: 60 },
      fuelCost: { before: null, after: 5, delta: null }
    });
    expect(extractTensionBaselineOverrides(tension)).toEqual({
      demand: 160,
      price: 10,
      fuelCost: 5
    });
    expect(
      extractTensionBaselineOverrides({
        id: "ten-empty",
        title: "No Overrides",
        status: "active"
      })
    ).toBeNull();
    expect(
      extractTensionBaselineOverrides({
        id: "ten-null",
        title: "Null Overrides",
        baselineOverrides: null
      })
    ).toBeNull();
  });
});

describe("store-tensions reactive Pinia module & Holacracy FSM", () => {
  beforeEach(() => {
    addDocCalls.length = 0;
    vi.clearAllMocks();
  });

  it("manages tensions CRUD, active selection, model filtering, Holacracy transitions, and revisions", () => {
    const pinia = createPiniaInstance();
    const store = useTensionsStore(pinia);
    const uiStore = useUiStore(pinia);

    const t1 = store.addTension(
      {
        id: "ten-1",
        orgId: "org-1",
        modelId: "model-a",
        title: "Grid Reliability Tension",
        whatIs: "Frequent brownouts in rural clinic",
        whatCouldBe: "100% microgrid uptime",
        status: "draft",
        baselineOverrides: { demand: 100 }
      },
      { activate: true }
    );
    store.addTension({
      id: "ten-2",
      orgId: "org-1",
      modelId: "model-b",
      title: "Other Model Tension",
      whatIs: "Slow logistics",
      whatCouldBe: "Same-day dispatch",
      baselineOverrides: { demand: 50 }
    });

    expect(t1.relatedActionIds).toEqual([]);
    expect(store.activeTensionId).toBe("ten-1");
    expect(uiStore.selectedTensionId).toBe("ten-1");
    expect(store.currentTension.id).toBe(t1.id);
    expect(store.tensionById("ten-2").modelId).toBe("model-b");
    expect(store.tensionsForModel("model-a").map((t) => t.id)).toEqual(["ten-1"]);

    // Holacracy FSM flow: draft -> active -> resolved -> active -> archived -> active
    expect(store.transitionTension("ten-1", "RESOLVE")).toBeNull(); // illegal from draft
    expect(store.transitionTension("ten-1", "ARCHIVE")).toBeNull(); // illegal from draft
    expect(store.transitionTension("ten-1", "ACTIVATE").status).toBe("active");
    expect(store.transitionTension("ten-1", "RESOLVE").status).toBe("resolved");
    expect(store.transitionTension("ten-1", "REOPEN").status).toBe("active");
    expect(store.transitionTension("ten-1", "ARCHIVE").status).toBe("archived");
    expect(store.transitionTension("ten-1", "REOPEN").status).toBe("active");
    expect(store.activeTensions.map((t) => t.id)).toEqual(["ten-1", "ten-2"]);

    // Record milestone revision, then evolve live baselineOverrides
    const rev = store.addRevision("ten-1", {
      milestoneName: "Pre-shift",
      note: "Before Q2 demand jump",
      timestamp: 1710000000000
    });
    expect(rev.baselineOverrides).toEqual({ demand: 100 });

    store.updateTension("ten-1", { baselineOverrides: { demand: 180 } });
    expect(store.currentTension.baselineOverrides.demand).toBe(180);
    expect(store.currentTension.revisions).toHaveLength(1);
    expect(store.currentTension.revisions[0].baselineOverrides.demand).toBe(100);

    // Reject invalid status updates
    expect(store.updateTension("ten-1", { status: "invalid_status" })).toBeNull();

    // Removing active tension clears activeTensionId
    expect(store.removeTension("ten-1")).toBe(true);
    expect(store.activeTensionId).toBeNull();
    expect(store.currentTension).toBeNull();

    // setTensions accepts array or legacy map
    store.setTensions([
      createTension({ id: "ten-x", modelId: "model-a", title: "X" })
    ]);
    expect(store.tensionById("ten-x").title).toBe("X");
  });
});

describe("M:N Flexible Action Mesh (store-actions <-> store-tensions)", () => {
  beforeEach(() => {
    addDocCalls.length = 0;
    vi.clearAllMocks();
  });

  it("allows creating Actions with no tensions, Tensions with no actions, and retroactive M:N bi-directional linking", async () => {
    const pinia = createPiniaInstance();
    const tensionsStore = useTensionsStore(pinia);
    const actionsStore = useActionsStore(pinia);

    // 1. Create Tensions independently with no actions
    const t1 = tensionsStore.addTension({
      id: "ten-1",
      orgId: "org-1",
      modelId: "model-1",
      title: "High Fuel Volatility",
      whatIs: "Diesel prices fluctuate 40%",
      whatCouldBe: "Predictable electric fleet operating costs"
    });
    const t2 = tensionsStore.addTension({
      id: "ten-2",
      orgId: "org-1",
      modelId: "model-1",
      title: "Urban Air Quality",
      whatIs: "Delivery vans emit particulates",
      whatCouldBe: "Zero-emission last-mile delivery"
    });
    const t3 = tensionsStore.addTension({
      id: "ten-3",
      orgId: "org-1",
      modelId: "model-1",
      title: "Driver Retention",
      whatIs: "High turnover due to noisy vehicles",
      whatCouldBe: "Quiet ergonomic fleet with >90% retention"
    });
    expect(t1.relatedActionIds).toEqual([]);
    expect(t2.relatedActionIds).toEqual([]);

    // 2. Create Action with NO tension
    await actionsStore.addAction({
      title: "Electrify Delivery Fleet",
      orgId: "org-1",
      impacts: []
    });
    expect(addDocCalls[0].data.respondsToTensionIds).toEqual([]);
    expect(addDocCalls[0].data.targetSituationId).toBeUndefined();

    // Seed loaded actions for reactive mesh tests
    actionsStore.actions = [
      { id: "a1", title: "Electrify Delivery Fleet", respondsToTensionIds: [], impacts: [] },
      { id: "a2", title: "Route Optimization", respondsToTensionIds: [], impacts: [] },
      { id: "a3", title: "Independent Audit", respondsToTensionIds: [], impacts: [] }
    ];
    expect(actionsStore.unlinkedActions.map((a) => a.id)).toEqual(["a1", "a2", "a3"]);

    // 3. Retroactively link a1 to MULTIPLE tensions (t1 and t2) from either side
    actionsStore.linkActionToTension("a1", "ten-1");
    tensionsStore.linkActionToTension("ten-2", "a1");
    // Idempotent duplicate link
    actionsStore.linkActionToTension("a1", "ten-1");

    expect(actionsStore.actions.find((a) => a.id === "a1").respondsToTensionIds).toEqual([
      "ten-1",
      "ten-2"
    ]);
    expect(tensionsStore.tensionById("ten-1").relatedActionIds).toEqual(["a1"]);
    expect(tensionsStore.tensionById("ten-2").relatedActionIds).toEqual(["a1"]);
    expect(tensionsStore.tensionsForAction("a1").map((t) => t.id)).toEqual([
      "ten-1",
      "ten-2"
    ]);

    // 4. Link a2 to ten-1 as well -> M:N mesh (ten-1 has [a1, a2], a1 has [ten-1, ten-2])
    actionsStore.linkActionToTension("a2", "ten-1");
    expect(tensionsStore.tensionById("ten-1").relatedActionIds).toEqual(["a1", "a2"]);
    expect(actionsStore.actionsForTension("ten-1").map((a) => a.id)).toEqual(["a1", "a2"]);
    expect(actionsStore.actionsForTension("ten-2").map((a) => a.id)).toEqual(["a1"]);
    expect(filterActionsForTension(actionsStore.actions, "ten-1")).toHaveLength(2);
    expect(actionsStore.unlinkedActions.map((a) => a.id)).toEqual(["a3"]);

    // 5. Bulk setActionTensions replaces links bi-directionally (move a1 from [ten-1, ten-2] to [ten-2, ten-3])
    actionsStore.setActionTensions("a1", ["ten-2", "ten-3"]);
    expect(actionsStore.actions.find((a) => a.id === "a1").respondsToTensionIds).toEqual([
      "ten-2",
      "ten-3"
    ]);
    expect(tensionsStore.tensionById("ten-1").relatedActionIds).toEqual(["a2"]);
    expect(tensionsStore.tensionById("ten-2").relatedActionIds).toEqual(["a1"]);
    expect(tensionsStore.tensionById("ten-3").relatedActionIds).toEqual(["a1"]);

    // 6. Unlink a1 from ten-2
    tensionsStore.unlinkActionFromTension("ten-2", "a1");
    expect(tensionsStore.tensionById("ten-2").relatedActionIds).toEqual([]);
    expect(actionsStore.actions.find((a) => a.id === "a1").respondsToTensionIds).toEqual([
      "ten-3"
    ]);

    // 7. Removing ten-3 cleans up dangling respondsToTensionIds without deleting action a1
    expect(tensionsStore.removeTension("ten-3")).toBe(true);
    expect(actionsStore.actions.find((a) => a.id === "a1")).toBeDefined();
    expect(actionsStore.actions.find((a) => a.id === "a1").respondsToTensionIds).toEqual([]);
  });

  it("supports duplicateAction with respondsToTensionIds and legacy targetSituationId adaptation", async () => {
    const pinia = createPiniaInstance();
    const tensionsStore = useTensionsStore(pinia);
    const actionsStore = useActionsStore(pinia);

    tensionsStore.addTension({ id: "ten-1", title: "Tension 1" });
    tensionsStore.addTension({ id: "ten-2", title: "Tension 2" });

    actionsStore.actions = [
      {
        id: "a1",
        title: "Expand Fleet",
        respondsToTensionIds: ["ten-1", "ten-2"],
        impacts: []
      },
      {
        id: "a-legacy",
        title: "Legacy Action",
        targetSituationId: "ten-1",
        impacts: []
      }
    ];

    expect(normalizeActionTensionIds(actionsStore.actions[1])).toEqual(["ten-1"]);
    expect(actionsStore.actionsForTension("ten-1").map((a) => a.id)).toEqual([
      "a1",
      "a-legacy"
    ]);

    // Duplicate preserving respondsToTensionIds
    await actionsStore.duplicateAction("a1");
    expect(addDocCalls[0].data.title).toBe("Expand Fleet (Copy)");
    expect(addDocCalls[0].data.respondsToTensionIds).toEqual(["ten-1", "ten-2"]);

    // Duplicate with overridden respondsToTensionIds
    await actionsStore.duplicateAction("a1", {
      title: "Expand Fleet Solo",
      respondsToTensionIds: ["ten-2"]
    });
    expect(addDocCalls[1].data.title).toBe("Expand Fleet Solo");
    expect(addDocCalls[1].data.respondsToTensionIds).toEqual(["ten-2"]);
  });
});

describe("UI & i18n Alignment for Holacracy Tensions", () => {
  it("provides Tensions terminology in en-us and zh-tw with zero Chinese characters in en-us", () => {
    expect(messages["en-us"].Tensions).toBe("Tensions");
    expect(messages["zh-tw"].Tensions).toBe("組織張力");
    expect(messages["en-us"].tensionWhatIsLabel).toBeDefined();
    expect(messages["en-us"].tensionWhatCouldBeLabel).toBeDefined();
    expect(messages["zh-tw"].tensionWhatIsLabel).toContain("現況");
    expect(messages["zh-tw"].tensionWhatCouldBeLabel).toContain("願景潛能");

    const enValues = JSON.stringify(messages["en-us"]);
    expect(/[\u4e00-\u9fff]/.test(enValues)).toBe(false);
  });

  it("mounts LinkTensionsModal, filters tensions, selects multiple retroactively, and emits save", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const tensionsStore = useTensionsStore(pinia);
    tensionsStore.addTension({
      id: "ten-1",
      title: "Energy Cost Spike",
      whatIs: "Utility bills up 30%",
      whatCouldBe: "Solar self-sufficiency"
    });
    tensionsStore.addTension({
      id: "ten-2",
      title: "Volunteer Burnout",
      whatIs: "Weekend shifts understaffed",
      whatCouldBe: "Balanced rotating schedule"
    });

    const wrapper = mount(LinkTensionsModal, {
      props: {
        modelValue: true,
        actionId: "act-1",
        selectedTensionIds: ["ten-1"]
      },
      global: {
        plugins: [
          [Quasar, { components: quasarComponents, directives: { ClosePopup: All.ClosePopup } }],
          pinia,
          createI18n({ legacy: true, locale: "en-us", messages })
        ],
        stubs: {
          "q-dialog": { template: "<div class='q-dialog-stub'><slot /></div>" }
        }
      }
    });

    expect(wrapper.text()).toContain("Link Tensions");
    expect(wrapper.text()).toContain("Energy Cost Spike");
    expect(wrapper.text()).toContain("Volunteer Burnout");

    wrapper.vm.searchQuery = "burnout";
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.filteredTensions.map((t) => t.id)).toEqual(["ten-2"]);

    wrapper.vm.searchQuery = "";
    wrapper.vm.toggleTension("ten-2");
    wrapper.vm.saveSelection();

    expect(wrapper.emitted("save")).toBeTruthy();
    expect(wrapper.emitted("save")[0][0]).toEqual(["ten-1", "ten-2"]);
  });

  it("integrates retroactive Tension selector in ActionSummary.vue and syncs M:N links", async () => {
    const { setDoc } = await import("firebase/firestore");
    setDoc.mockClear();
    const pinia = createPinia();
    setActivePinia(pinia);

    useOrgsStore(pinia).$patch({
      currentOrg: { id: "org-1", name: "Clean Energy Org", nameSlug: "clean-energy", currency: "USD" }
    });
    useUiStore(pinia).$patch({ selectedActionId: "action-1" });
    useModelStore(pinia).$patch({
      currentModel: { id: "model-1", roleNodes: { averageEffortCostPerHour: "node-cost" } },
      nodes: [
        { id: "node-cost", name: "Average Hourly Cost", unit: "USD", symbolFormula: "30", isHourlyCost: true }
      ]
    });
    useModelStore(pinia).bindCurrentModel = vi.fn();
    useModelStore(pinia).bindNodes = vi.fn();
    useCalcResultsStore(pinia).$patch({
      resultsOfAction: {},
      baseline: { nodesValues: { "node-cost": [30] } }
    });

    const tensionsStore = useTensionsStore(pinia);
    tensionsStore.addTension({
      id: "ten-1",
      title: "Peak Grid Load",
      whatIs: "High daytime tariff",
      whatCouldBe: "Off-peak battery dispatch"
    });
    tensionsStore.addTension({
      id: "ten-2",
      title: "Diesel Backup Emissions",
      whatIs: "Backup generator runs 20h/mo",
      whatCouldBe: "Zero backup diesel"
    });

    const initialAction = {
      id: "action-1",
      title: "Battery Storage Array",
      actionMchState: { value: "initiating" },
      respondsToTensionIds: ["ten-1"],
      nodeIdsToChart: [],
      impacts: []
    };

    const actionsStore = useActionsStore(pinia);
    actionsStore.$patch({ actions: [initialAction], matchingActions: [initialAction] });
    actionsStore.updateAction = vi.fn();

    const uiActionStore = useUiActionStore(pinia);
    uiActionStore.$patch({
      uiAction: { ...initialAction },
      uiActionChanged: false,
      uiActionChangedFields: []
    });
    uiActionStore.addNodeIdsToChart = vi.fn();
    uiActionStore.setNodeIdsToChart = vi.fn();

    const wrapper = mount(ActionSummary, {
      props: { action: initialAction },
      global: {
        plugins: [
          [Quasar, { components: quasarComponents, directives: { ClosePopup: All.ClosePopup } }],
          pinia,
          createI18n({ legacy: true, locale: "en-us", messages })
        ],
        mocks: {
          $route: { params: { actionId: "action-1", orgId: "org-1" } }
        },
        stubs: {
          "calculator-ui": true,
          "export-calc-results": true,
          impacts: true,
          "action-relationships": true,
          simpleCostsAndImpacts: true,
          "q-chart": true,
          "actions-chart": true,
          "action-sim-charts": true,
          chat: true,
          "select-user": true,
          "explain-ranking-modal": true,
          "decision-brief-modal": true,
          "sroi-impact-map-modal": true,
          "q-dialog": { template: "<div><slot /></div>" }
        }
      }
    });

    expect(wrapper.text()).toContain("Responds to Tensions");
    expect(wrapper.text()).toContain("Peak Grid Load");

    wrapper.vm.openLinkTensionsModal();
    expect(wrapper.vm.showLinkTensions).toBe(true);

    // Retroactively link both ten-1 and ten-2
    wrapper.vm.onSaveLinkedTensions(["ten-1", "ten-2"]);
    expect(wrapper.vm.respondsToTensionIds).toEqual(["ten-1", "ten-2"]);
    expect(tensionsStore.tensionById("ten-2").relatedActionIds).toEqual(["action-1"]);
    expect(actionsStore.updateAction).toHaveBeenCalledWith({
      id: "action-1",
      updates: { respondsToTensionIds: ["ten-1", "ten-2"] }
    });
    await vi.waitFor(() => {
      expect(setDoc).toHaveBeenCalledWith(
        expect.objectContaining({ path: "tensions/ten-2" }),
        expect.objectContaining({
          id: "ten-2",
          relatedActionIds: ["action-1"]
        }),
        { merge: true }
      );
    });

    // Unlink ten-1 retroactively
    wrapper.vm.unlinkTension("ten-1");
    expect(wrapper.vm.respondsToTensionIds).toEqual(["ten-2"]);
    expect(tensionsStore.tensionById("ten-1").relatedActionIds).toEqual([]);
  });

  it("mounts PageTensions in zh-tw and en-us, creates tensions without actions, and toggles active baseline", () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    useOrgsStore(pinia).$patch({
      currentOrg: { id: "org-1", name: "Test Org", nameSlug: "test-org", currency: "USD" }
    });
    const modelStore = useModelStore(pinia);
    modelStore.$patch({
      currentModel: { id: "model-1" },
      nodes: [{ id: "n1", name: "Energy Cost", symbol: "EC" }]
    });
    modelStore.bindCurrentModel = vi.fn();
    modelStore.bindNodes = vi.fn();
    const actionsStore = useActionsStore(pinia);
    actionsStore.bindActions = vi.fn();
    const tensionsStore = useTensionsStore(pinia);
    tensionsStore.bindTensions = vi.fn();
    tensionsStore.addTension({
      id: "ten-1",
      orgId: "org-1",
      modelId: "model-1",
      title: "Energy Deficit",
      whatIs: "Diesel dependency",
      whatCouldBe: "100% solar microgrid",
      baselineOverrides: { n1: 500 }
    });

    const wrapper = mount(PageTensions, {
      global: {
        plugins: [
          [Quasar, { components: quasarComponents, directives: { ClosePopup: All.ClosePopup } }],
          pinia,
          createI18n({ legacy: true, locale: "zh-tw", messages })
        ],
        mocks: {
          $route: { params: { orgId: "org-1", modelId: "model-1" } }
        },
        stubs: {
          "q-page": { template: "<div class='q-page-stub'><slot /></div>" },
          "q-dialog": { template: "<div><slot /></div>" }
        }
      }
    });

    expect(wrapper.text()).toContain("組織張力");
    expect(wrapper.text()).toContain("Energy Deficit");
    expect(wrapper.text()).toContain("Diesel dependency");
    expect(wrapper.text()).toContain("100% solar microgrid");

    wrapper.vm.toggleActiveBaseline("ten-1");
    expect(tensionsStore.activeTensionId).toBe("ten-1");

    wrapper.vm.onSaveTension({
      title: "Standalone Tension",
      whatIs: "Manual intake bottleneck",
      whatCouldBe: "Automated intake",
      status: "active",
      baselineOverrides: {},
      relatedActionIds: []
    });
    expect(tensionsStore.tensionsList.some((t) => t.title === "Standalone Tension")).toBe(
      true
    );
  });
});
