import { describe, it, expect, vi, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  createSituation,
  createSituationRevision,
  validateSituation,
  validateBaselineValues,
  compareSituationToRevision,
  extractSituationBaselineValues,
  SITUATION_SCHEMA_VERSION
} from "@/models/situation";
import { createPiniaInstance, useSituationsStore } from "@/store/index";
import { useUiStore } from "@/store/store-ui";

let addDocCalls = [];

vi.mock("quasar", () => ({
  Notify: { create: vi.fn() }
}));

vi.mock("@/utils/util-show-error-message", () => ({
  showErrorMessage: vi.fn()
}));

vi.mock("@/boot/i18n", () => ({
  i18n: { global: { t: (k) => k } }
}));

vi.mock("@/utils/measure", () => ({
  measure: vi.fn()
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
  onSnapshot: vi.fn(() => () => {}),
  query: (...args) => ({ args }),
  runTransaction: vi.fn(),
  serverTimestamp: () => "SERVER_TS",
  setDoc: vi.fn(async () => {}),
  where: (f, op, v) => ({ f, op, v }),
  writeBatch: vi.fn()
}));

const { useActionsStore, filterActionsForSituation } = await import("@/store/store-actions");

describe("Situation domain model & revisions", () => {
  it("creates and validates Situation entities with defaults and schemaVersion", () => {
    const sit = createSituation({
      id: "sit-q1",
      orgId: "org-1",
      modelId: "model-1",
      name: "Q1 Supply Shock",
      description: "Freight rates doubled after port closure",
      baselineValues: { freightRate: 240, leadTimeDays: 18 },
      context: { region: "APAC", observation: "Port congestion" }
    });

    expect(sit.id).toBe("sit-q1");
    expect(sit.status).toBe("active");
    expect(sit.schemaVersion).toBe(SITUATION_SCHEMA_VERSION);
    expect(sit.revisions).toEqual([]);
    expect(sit.baselineValues).toEqual({ freightRate: 240, leadTimeDays: 18 });
    expect(validateSituation(sit)).toEqual({ valid: true, errors: [] });
    expect(validateBaselineValues({ a: 1, b: "5 USD" }).valid).toBe(true);
    expect(validateBaselineValues({ a: Number.NaN }).valid).toBe(false);
    expect(() => createSituation({ name: "Bad", status: "unknown" })).toThrow(/Invalid situation status/);
  });

  it("creates immutable milestone revisions and computes deltas against live reality", () => {
    const sit = createSituation({
      id: "sit-live",
      name: "Current Reality",
      baselineValues: { demand: 100, price: 10 },
      context: { note: "Initial reading" }
    });

    const rev1 = createSituationRevision(sit, {
      milestoneName: "Jan Baseline",
      note: "Start of year",
      timestamp: 1700000000000
    });

    expect(rev1.milestoneName).toBe("Jan Baseline");
    expect(rev1.status).toBe("active");
    expect(rev1.timestamp).toBe(1700000000000);
    expect(rev1.baselineValues).toEqual({ demand: 100, price: 10 });

    // Mutating the live situation must not corrupt the historical snapshot
    sit.baselineValues.demand = 160;
    sit.baselineValues.fuelCost = 5;
    sit.context.note = "Updated reading";

    expect(rev1.baselineValues.demand).toBe(100);
    expect(rev1.context.note).toBe("Initial reading");

    const diffs = compareSituationToRevision(sit, rev1);
    expect(diffs).toEqual({
      demand: { before: 100, after: 160, delta: 60 },
      fuelCost: { before: null, after: 5, delta: null }
    });
    expect(extractSituationBaselineValues(sit)).toEqual({
      demand: 160,
      price: 10,
      fuelCost: 5
    });
  });
});

describe("store-situations reactive Pinia module", () => {
  beforeEach(() => {
    addDocCalls = [];
    vi.clearAllMocks();
  });

  it("manages situations CRUD, active selection, model filtering, FSM transitions, and revisions", () => {
    const pinia = createPiniaInstance();
    const store = useSituationsStore(pinia);
    const uiStore = useUiStore(pinia);

    const s1 = store.addSituation(
      {
        id: "sit-1",
        orgId: "org-1",
        modelId: "model-a",
        name: "Base Case",
        status: "draft",
        baselineValues: { demand: 100 }
      },
      { activate: true }
    );
    store.addSituation({
      id: "sit-2",
      orgId: "org-1",
      modelId: "model-b",
      name: "Other Model Situation",
      baselineValues: { demand: 50 }
    });

    expect(store.activeSituationId).toBe("sit-1");
    expect(uiStore.selectedSituationId).toBe("sit-1");
    expect(store.currentSituation.id).toBe(s1.id);
    expect(store.situationById("sit-2").modelId).toBe("model-b");
    expect(store.situationsForModel("model-a").map((s) => s.id)).toEqual(["sit-1"]);

    // FSM transitions: draft -> active -> archived -> active
    expect(store.transitionSituation("sit-1", "ARCHIVE")).toBeNull(); // illegal from draft
    expect(store.transitionSituation("sit-1", "ACTIVATE").status).toBe("active");
    expect(store.transitionSituation("sit-1", "ARCHIVE").status).toBe("archived");
    expect(store.transitionSituation("sit-1", "REOPEN").status).toBe("active");

    // Record milestone revision, then evolve live baselineValues
    const rev = store.addRevision("sit-1", {
      milestoneName: "Pre-shift",
      note: "Before Q2 demand jump",
      timestamp: 1710000000000
    });
    expect(rev.baselineValues).toEqual({ demand: 100 });

    store.updateSituation("sit-1", { baselineValues: { demand: 180 } });
    expect(store.currentSituation.baselineValues.demand).toBe(180);
    expect(store.currentSituation.revisions).toHaveLength(1);
    expect(store.currentSituation.revisions[0].baselineValues.demand).toBe(100);

    // Reject invalid status updates
    expect(store.updateSituation("sit-1", { status: "invalid_status" })).toBeNull();

    // Removing active situation clears activeSituationId
    expect(store.removeSituation("sit-1")).toBe(true);
    expect(store.activeSituationId).toBeNull();
    expect(store.currentSituation).toBeNull();

    // setSituations accepts array or map
    store.setSituations([
      createSituation({ id: "sit-x", modelId: "model-a", name: "X" })
    ]);
    expect(store.situationById("sit-x").name).toBe("X");
  });
});

describe("store-actions targetSituationId integration", () => {
  beforeEach(() => {
    addDocCalls = [];
    vi.clearAllMocks();
  });

  it("supports targetSituationId on create, duplicate, and actionsForSituation filtering", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const actionsStore = useActionsStore(pinia);

    await actionsStore.addAction({
      title: "Expand Fleet",
      orgId: "org-1",
      targetSituationId: "sit-1",
      impacts: []
    });
    expect(addDocCalls[0].data.targetSituationId).toBe("sit-1");

    await actionsStore.addAction(
      { title: "Hedge Fuel", orgId: "org-1", impacts: [] },
      { targetSituationId: "sit-2" }
    );
    expect(addDocCalls[1].data.targetSituationId).toBe("sit-2");

    actionsStore.actions = [
      { id: "a1", title: "Expand Fleet", targetSituationId: "sit-1", impacts: [] },
      { id: "a2", title: "Hedge Fuel", targetSituationId: "sit-2", impacts: [] },
      { id: "a3", title: "General Training", targetSituationId: null, impacts: [] }
    ];

    expect(actionsStore.actionsForSituation("sit-1").map((a) => a.id)).toEqual(["a1"]);
    expect(actionsStore.actionsForSituation("sit-2").map((a) => a.id)).toEqual(["a2"]);
    expect(actionsStore.actionsForSituation("missing")).toEqual([]);
    expect(filterActionsForSituation(actionsStore.actions, "sit-1")).toHaveLength(1);

    // Duplicate preserving targetSituationId
    await actionsStore.duplicateAction("a1");
    expect(addDocCalls[2].data.title).toBe("Expand Fleet (Copy)");
    expect(addDocCalls[2].data.targetSituationId).toBe("sit-1");

    // Duplicate re-targeted to a different Situation
    await actionsStore.duplicateAction("a1", {
      title: "Expand Fleet for Q3",
      targetSituationId: "sit-3"
    });
    expect(addDocCalls[3].data.title).toBe("Expand Fleet for Q3");
    expect(addDocCalls[3].data.targetSituationId).toBe("sit-3");
  });
});
