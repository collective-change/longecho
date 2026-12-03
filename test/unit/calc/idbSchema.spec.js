// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  MIPA_IDB_NAME,
  MIPA_IDB_VERSION,
  MIPA_IDB_STORES,
  upgradeMipaIdbSchema
} from "@/utils/idbSchema";
import { createCalcEngine } from "@/workers/calc/engine";
import { logger } from "@/utils/logger";
import { defaultParams, defaultExchangeRates, node } from "./harness.js";

function createFakeIdbFactory({ initialVersion = 0, initialStores = new Map(), failOpen = false, skipUpgrade = false } = {}) {
  let dbVersion = initialVersion;
  const stores = initialStores; // name -> { options, records: Map }

  const makeDb = () => ({
    objectStoreNames: {
      contains: (name) => stores.has(name)
    },
    createObjectStore: (name, options) => {
      if (stores.has(name)) {
        const err = new Error(`ConstraintError: store ${name} already exists`);
        err.name = "ConstraintError";
        throw err;
      }
      stores.set(name, { options, records: new Map() });
      return {};
    },
    transaction: (storeNames) => {
      for (const storeName of storeNames) {
        if (!stores.has(storeName)) {
          const err = new Error(`NotFoundError: object store "${storeName}" not found`);
          err.name = "NotFoundError";
          throw err;
        }
      }
      return {
        objectStore: (storeName) => ({
          put: (data, key) => {
            stores.get(storeName).records.set(key, structuredClone(data));
            const req = {};
            queueMicrotask(() => {
              if (typeof req.onsuccess === "function") req.onsuccess({ target: req });
            });
            return req;
          }
        })
      };
    }
  });

  const open = (name, version) => {
    expect(name).toBe(MIPA_IDB_NAME);
    const req = {};
    queueMicrotask(() => {
      if (failOpen) {
        req.error = new Error("IDB blocked");
        if (typeof req.onerror === "function") req.onerror({ target: req });
        return;
      }
      const db = makeDb();
      req.result = db;
      if (!skipUpgrade && version > dbVersion) {
        const oldVersion = dbVersion;
        dbVersion = version;
        if (typeof req.onupgradeneeded === "function") {
          req.onupgradeneeded({ target: req, oldVersion, newVersion: version });
        }
      }
      if (typeof req.onsuccess === "function") {
        req.onsuccess({ target: req });
      }
    });
    return req;
  };

  return { open, stores, getVersion: () => dbVersion };
}

function makeSimpleCalcPayload(actions = null) {
  const nodes = [
    node("n_hourly", "15", { symbol: "averageEffortCostPerHour", unit: "USD" }),
    node("n_effort", "0", { symbol: "oneTimeEffort", unit: "workhours" }),
    node("n_spend", "0", { symbol: "oneTimeSpending", unit: "USD" }),
    node("n_org_cost", "$n_spend + $n_effort / (1 workhours) * $n_hourly", {
      symbol: "costToOrganizationDuringInterval",
      unit: "USD",
      blockingInfluencers: ["n_spend", "n_effort", "n_hourly"]
    }),
    node("n_world_cost", "0", { symbol: "costToWorldDuringInterval", unit: "USD" }),
    node("n_org_ben", "0", { symbol: "benefitToOrganizationDuringInterval", unit: "USD" }),
    node("n_world_ben", "100", { symbol: "benefitToWorldDuringInterval", unit: "USD" })
  ];
  const roleNodes = {
    averageEffortCostPerHour: "n_hourly",
    effort: "n_effort",
    spending: "n_spend",
    orgCost: "n_org_cost",
    worldCost: "n_world_cost",
    orgBenefit: "n_org_ben",
    worldBenefit: "n_world_ben"
  };
  return {
    firebaseConfig: { projectId: "demo-mipa", apiKey: "test" },
    useEmulators: false,
    calculationType: actions ? "actions" : "baseline",
    orgId: "org_cold",
    modelId: "model_cold",
    modelNodes: nodes,
    exchangeRates: defaultExchangeRates,
    simulationParams: defaultParams,
    roleNodes,
    orgCurrency: "USD",
    actions,
    currentUserId: "user_cold"
  };
}

describe("IndexedDB schema and calcWorker cold-start resilience (todo586)", () => {
  beforeEach(() => {
    for (const level of ["log", "table", "error", "warn"]) {
      vi.spyOn(console, level).mockImplementation(() => {});
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("upgradeMipaIdbSchema creates all 4 object stores on a fresh DB and is idempotent", () => {
    const created = new Map();
    const fakeDb = {
      objectStoreNames: {
        contains: (name) => created.has(name)
      },
      createObjectStore: (name, options) => {
        if (created.has(name)) {
          throw new Error(`Duplicate object store ${name}`);
        }
        created.set(name, options ?? null);
      }
    };

    upgradeMipaIdbSchema(fakeDb);
    expect([...created.keys()]).toEqual([...MIPA_IDB_STORES]);
    expect(created.get("dependencyGraphDisplay")).toEqual({ keyPath: "modelId" });
    expect(created.get("baselines")).toBeNull();
    expect(created.get("resultsOfActions")).toBeNull();
    expect(created.get("adHocDocs")).toBeNull();

    // Second invocation (e.g., partial/healthy upgrade) must not throw ConstraintError
    expect(() => upgradeMipaIdbSchema(fakeDb)).not.toThrow();
    expect([...created.keys()]).toEqual([...MIPA_IDB_STORES]);
  });

  it("calcEngine cold-start initializes all stores via onupgradeneeded and caches action results", async () => {
    const fakeIdb = createFakeIdbFactory({ initialVersion: 0 });
    const messages = [];
    const engine = createCalcEngine({
      post: (msg) => messages.push(structuredClone(msg)),
      prepareEnvironment: () => {},
      fetchActions: async () => [],
      openIdb: fakeIdb.open
    });

    const actions = [
      {
        id: "act_cold_1",
        title: "Cold Action",
        estEffortHrs: 10,
        estSpending: 100,
        outstandingSpending: 100,
        spentAmount: 0,
        effortCompletionPercentage: 0,
        effortCostPerHrType: "use_average",
        effortCostNodeId: null,
        impacts: []
      }
    ];

    engine.actions(makeSimpleCalcPayload(actions));

    await vi.waitFor(
      () => {
        expect(messages.some((m) => m && m.resultsType === "actions")).toBe(true);
      },
      { timeout: 10000, interval: 10 }
    );
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(fakeIdb.getVersion()).toBe(MIPA_IDB_VERSION);
    for (const storeName of MIPA_IDB_STORES) {
      expect(fakeIdb.stores.has(storeName)).toBe(true);
    }
    expect(fakeIdb.stores.get("resultsOfActions").records.has("act_cold_1")).toBe(true);
    expect(messages.filter((m) => typeof m === "string" || (m && "errorType" in m))).toEqual([]);
  });

  it("calcEngine degrades gracefully when IndexedDB open fails or store is missing", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

    // Case A: openIdb fails on error
    const failingIdb = createFakeIdbFactory({ failOpen: true });
    const messagesA = [];
    const engineA = createCalcEngine({
      post: (msg) => messagesA.push(structuredClone(msg)),
      prepareEnvironment: () => {},
      fetchActions: async () => [],
      openIdb: failingIdb.open
    });
    engineA.actions(
      makeSimpleCalcPayload([
        {
          id: "act_fail_open",
          title: "Fail Open",
          estEffortHrs: 5,
          estSpending: 50,
          outstandingSpending: 50,
          spentAmount: 0,
          effortCompletionPercentage: 0,
          effortCostPerHrType: "use_average",
          effortCostNodeId: null,
          impacts: []
        }
      ])
    );

    await vi.waitFor(
      () => {
        expect(messagesA.some((m) => m && m.resultsType === "actions")).toBe(true);
      },
      { timeout: 10000, interval: 10 }
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(messagesA.filter((m) => typeof m === "string" || (m && "errorType" in m))).toEqual([]);

    // Case B: corrupted/empty DB where upgrade did not create stores
    const missingStoreIdb = createFakeIdbFactory({ initialVersion: MIPA_IDB_VERSION, skipUpgrade: true });
    const messagesB = [];
    const engineB = createCalcEngine({
      post: (msg) => messagesB.push(structuredClone(msg)),
      prepareEnvironment: () => {},
      fetchActions: async () => [],
      openIdb: missingStoreIdb.open
    });
    engineB.actions(
      makeSimpleCalcPayload([
        {
          id: "act_missing_store",
          title: "Missing Store",
          estEffortHrs: 5,
          estSpending: 50,
          outstandingSpending: 50,
          spentAmount: 0,
          effortCompletionPercentage: 0,
          effortCostPerHrType: "use_average",
          effortCostNodeId: null,
          impacts: []
        }
      ])
    );

    await vi.waitFor(
      () => {
        expect(messagesB.some((m) => m && m.resultsType === "actions")).toBe(true);
      },
      { timeout: 10000, interval: 10 }
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(messagesB.filter((m) => typeof m === "string" || (m && "errorType" in m))).toEqual([]);
    expect(warnSpy).toHaveBeenCalled();

    // Case C: openIdb throws synchronously (e.g. SecurityError in private browsing)
    warnSpy.mockClear();
    const messagesC = [];
    const engineC = createCalcEngine({
      post: (msg) => messagesC.push(structuredClone(msg)),
      prepareEnvironment: () => {},
      fetchActions: async () => [],
      openIdb: () => {
        throw new Error("SecurityError: IDB disabled");
      }
    });
    engineC.actions(
      makeSimpleCalcPayload([
        {
          id: "act_sync_throw",
          title: "Sync Throw",
          estEffortHrs: 5,
          estSpending: 50,
          outstandingSpending: 50,
          spentAmount: 0,
          effortCompletionPercentage: 0,
          effortCostPerHrType: "use_average",
          effortCostNodeId: null,
          impacts: []
        }
      ])
    );

    await vi.waitFor(
      () => {
        expect(messagesC.some((m) => m && m.resultsType === "actions")).toBe(true);
      },
      { timeout: 10000, interval: 10 }
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(messagesC.filter((m) => typeof m === "string" || (m && "errorType" in m))).toEqual([]);
    expect(warnSpy).toHaveBeenCalled();
  });
});
