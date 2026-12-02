import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount } from "@vue/test-utils";
import * as All from "quasar";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import {
  RUNWAY_BREACH_TAG,
  convertCurrencyWithMath,
  resolveRunwayFloorInCurrency,
  computeCumulativeCashSeries,
  evaluateRunwayFromCashFlows,
  evaluatePortfolioRunway
} from "@/utils/runwayInvariant";
import { solvePortfolioOptimization } from "@/utils/portfolioOptimizer";
import { initFeatureFlags, resetFeatureFlags } from "@/utils/featureFlags";
import { createCalcEngine } from "@/workers/calc/engine";
import { useTensionsStore } from "@/store/store-tensions";
import ActionSummary from "@/components/Actions/ActionSummary.vue";
import PortfolioOptimizerModal from "@/components/Actions/Modals/PortfolioOptimizerModal.vue";
import { useOrgsStore } from "@/store/store-orgs";
import { useUiStore } from "@/store/store-ui";
import { useModelStore } from "@/store/store-model";
import { useCalcResultsStore } from "@/store/store-calcResults";
import { useActionsStore } from "@/store/store-actions";
import { useUiActionStore } from "@/store/store-uiAction";
import {
  node,
  message,
  runCalc,
  defaultParams,
  FIXED_NOW
} from "./calc/harness.js";

const { fb, resetActionsInFirestore } = vi.hoisted(() => {
  let list = [];
  return {
    resetActionsInFirestore: (next = []) => {
      list = next;
    },
    fb: {
      app: { initializeApp: () => ({}) },
      auth: {
        getAuth: () => ({ authStateReady: async () => {} }),
        connectAuthEmulator: () => {}
      },
      firestore: {
        getFirestore: () => ({}),
        connectFirestoreEmulator: () => {},
        collection: () => ({}),
        doc: () => ({}),
        DocumentReference: class DocumentReference {},
        where: (field, op, value) => ({ field, op, value }),
        query: (_col, ...wheres) => ({ wheres }),
        limit: () => ({}),
        onSnapshot: () => () => {},
        getDocs: async (q) => {
          const idWhere = q?.wheres?.find((w) => w.field === "id");
          const ids = idWhere ? idWhere.value : [];
          const docs = list.filter((a) => ids.includes(a.id));
          return {
            size: docs.length,
            forEach: (cb) => docs.forEach((a) => cb({ data: () => structuredClone(a) }))
          };
        },
        getCountFromServer: async () => ({ data: () => ({ count: 0 }) }),
        addDoc: async () => ({ id: "mock-id" }),
        setDoc: async () => {},
        updateDoc: async () => {},
        deleteDoc: async () => {},
        writeBatch: () => ({ set: () => {}, update: () => {}, commit: async () => {} }),
        runTransaction: async () => {},
        serverTimestamp: () => ({}),
        arrayUnion: () => ({}),
        arrayRemove: () => ({}),
        deleteField: () => ({})
      }
    }
  };
});

vi.mock("firebase/app", () => fb.app);
vi.mock("firebase/auth", () => fb.auth);
vi.mock("firebase/firestore", () => fb.firestore);
vi.mock("@/boot/firebase", () => ({
  firebaseApp: {},
  firebaseAuth: { currentUser: { uid: "user-1" } },
  firebaseDb: {},
  firebaseFunctions: {},
  firebaseConfig: { projectId: "demo-mipa", apiKey: "test" },
  useEmulators: false
}));
vi.mock("@/api/idb", () => ({
  default: {
    getSaveResultsOnDeviceForAction: vi.fn().mockResolvedValue(false),
    setSaveResultsOnDeviceForAction: vi.fn().mockResolvedValue(undefined),
    getResultsOfAction: vi.fn().mockResolvedValue(null)
  }
}));

const { Quasar } = All;
const quasarComponents = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

const USD_BASE_RATES = {
  base: "USD",
  rates: { USD: 1, TWD: 32, EUR: 0.8 }
};

const FIXER_EUR_BASE_RATES = {
  base: "EUR",
  rates: { EUR: 1, USD: 1.08, TWD: 34.56 } // 34.56 / 1.08 = 32 TWD per USD
};

describe("Runway Invariant: Multi-Currency Conversion Parity", () => {
  it("converts -50,000 TWD to -1,562.5 USD under USD-base and Fixer EUR-base rates", () => {
    const usdFromUsdBase = convertCurrencyWithMath(-50000, "TWD", "USD", USD_BASE_RATES);
    const usdFromEurBase = convertCurrencyWithMath(-50000, "TWD", "USD", FIXER_EUR_BASE_RATES);

    expect(usdFromUsdBase).toBeCloseTo(-1562.5, 8);
    expect(usdFromEurBase).toBeCloseTo(-1562.5, 8);

    // Round-trip parity back to TWD
    const roundTripTwd = convertCurrencyWithMath(usdFromEurBase, "USD", "TWD", FIXER_EUR_BASE_RATES);
    expect(roundTripTwd).toBeCloseTo(-50000, 8);
  });

  it("resolves runwayFloorAmount and runwayFloorCurrency into model base currency", () => {
    const resolvedUsd = resolveRunwayFloorInCurrency(
      { runwayFloorAmount: -50000, runwayFloorCurrency: "TWD" },
      "USD",
      FIXER_EUR_BASE_RATES
    );
    expect(resolvedUsd.configured).toBe(true);
    expect(resolvedUsd.floorCurrency).toBe("TWD");
    expect(resolvedUsd.targetCurrency).toBe("USD");
    expect(resolvedUsd.floorInTargetCurrency).toBeCloseTo(-1562.5, 8);

    const resolvedTwd = resolveRunwayFloorInCurrency(
      { runwayFloorAmount: -50000, runwayFloorCurrency: "TWD" },
      "TWD",
      FIXER_EUR_BASE_RATES
    );
    expect(resolvedTwd.configured).toBe(true);
    expect(resolvedTwd.floorInTargetCurrency).toBe(-50000);
  });

  it("returns unconfigured when runwayFloorAmount is null or empty, and null on unknown currency", () => {
    expect(resolveRunwayFloorInCurrency({ runwayFloorAmount: null }, "USD", USD_BASE_RATES).configured).toBe(false);
    expect(resolveRunwayFloorInCurrency({ runwayFloorAmount: "" }, "USD", USD_BASE_RATES).configured).toBe(false);
    expect(convertCurrencyWithMath(-50000, "ZZZ", "USD", USD_BASE_RATES)).toBeNull();
    const invalid = resolveRunwayFloorInCurrency(
      { runwayFloorAmount: -50000, runwayFloorCurrency: "ZZZ" },
      "USD",
      USD_BASE_RATES
    );
    expect(invalid.configured).toBe(false);
    expect(invalid.conversionError).toBe(true);
  });

  it("evaluates cumulative cash trajectory and enforces exact boundary vs breach", () => {
    const acc = computeCumulativeCashSeries([-1000, -1000, 5000]);
    expect(acc.cumulativeCashSeries).toEqual([-1000, -2000, 3000]);
    expect(acc.minCumulativeCash).toBe(-2000);
    expect(acc.minCashStepIndex).toBe(1);

    // -1,562.5 USD exact match to -50,000 TWD is NOT a breach, but within warning buffer
    const boundaryEval = evaluateRunwayFromCashFlows({
      stepCashFlows: [-1562.5, 500, 500],
      simulationParams: { runwayFloorAmount: -50000, runwayFloorCurrency: "TWD" },
      modelCurrency: "USD",
      exchangeRates: FIXER_EUR_BASE_RATES
    });
    expect(boundaryEval.breached).toBe(false);
    expect(boundaryEval.disqualificationTag).toBeNull();
    expect(boundaryEval.belowBuffer).toBe(true);
    expect(boundaryEval.status).toBe("warning");
    expect(boundaryEval.safetyMargin).toBeCloseTo(0, 8);

    // -2,000 USD breaches -1,562.5 USD
    const breachEval = evaluateRunwayFromCashFlows({
      stepCashFlows: [-1000, -1000, 5000],
      simulationParams: { runwayFloorAmount: -50000, runwayFloorCurrency: "TWD" },
      modelCurrency: "USD",
      exchangeRates: FIXER_EUR_BASE_RATES
    });
    expect(breachEval.breached).toBe(true);
    expect(breachEval.status).toBe("breach");
    expect(breachEval.disqualificationTag).toBe(RUNWAY_BREACH_TAG);
    expect(breachEval.isDisqualified).toBe(true);
    expect(breachEval.rankingStatus).toBe("DISQUALIFIED");
    expect(breachEval.safetyMargin).toBeCloseTo(-437.5, 8);
    expect(breachEval.safetyMarginInFloorCurrency).toBeCloseTo(-14000, 8);
  });
});

describe("Runway Invariant: Action Ranking Circuit Breaker (calcWorker)", () => {
  beforeEach(() => {
    resetActionsInFirestore([]);
    resetFeatureFlags();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(FIXED_NOW);
    for (const level of ["log", "table", "error", "warn"]) {
      vi.spyOn(console, level).mockImplementation(() => {});
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetFeatureFlags();
  });

  function buildCashModel(currency = "USD", fxRate = 1) {
    const rateStr = String(fxRate);
    return {
      nodes: [
        node("avgCost", String(50 * fxRate), { unit: currency }),
        node("effort", "0", { unit: "workhours" }),
        node("spending", "0", { unit: currency }),
        node("recurringRev", "0", { unit: currency }),
        node("orgBenefit", "$recurringRev", {
          unit: currency,
          blockingInfluencers: ["recurringRev"]
        }),
        node("orgCost", "$spending + $effort / (1 workhour) * $avgCost", {
          unit: currency,
          blockingInfluencers: ["spending", "effort", "avgCost"]
        }),
        node("worldBenefit", String(1000 * Number(rateStr)), { unit: currency }),
        node("worldCost", "0", { unit: currency })
      ],
      roleNodes: {
        averageEffortCostPerHour: "avgCost",
        effort: "effort",
        spending: "spending",
        orgBenefit: "orgBenefit",
        orgCost: "orgCost",
        worldBenefit: "worldBenefit",
        worldCost: "worldCost"
      }
    };
  }

  function makeAction(id, outstandingSpending, impacts = []) {
    return {
      id,
      title: id,
      impacts,
      estEffortHrs: 0,
      effortCompletionPercentage: 0,
      estSpending: outstandingSpending,
      outstandingSpending,
      spentAmount: 0,
      effortCostPerHrType: "use_average"
    };
  }

  it("flags high-NPV actions that breach -50,000 TWD floor in a USD model with RUNWAY_BREACH", async () => {
    const { nodes, roleNodes } = buildCashModel("USD", 1);
    const breachingAction = makeAction("breach_action", 2000, [
      // Huge delayed world benefit, but burns $2,000 upfront (> $1,562.50 ceiling)
      {
        nodeId: "worldBenefit",
        operation: "+",
        operand: 50000,
        durationType: "forever",
        impactType: "if_done"
      }
    ]);
    const boundaryAction = makeAction("boundary_action", 1562.5);
    const safeAction = makeAction("safe_action", 1000);

    const run = await runCalc(
      message(nodes, {
        calculationType: "actions",
        orgCurrency: "USD",
        exchangeRates: FIXER_EUR_BASE_RATES,
        simulationParams: {
          ...defaultParams,
          currency: "USD",
          runwayFloorAmount: -50000,
          runwayFloorCurrency: "TWD"
        },
        roleNodes,
        actions: [breachingAction, boundaryAction, safeAction]
      })
    );

    expect(run.error).toBeUndefined();
    const actionsResults = run.results[1].actionsResults;
    expect(actionsResults).toHaveLength(3);

    const rBreach = actionsResults.find((a) => a.id === "breach_action");
    expect(rBreach.runwayBreach).toBe(true);
    expect(rBreach.disqualificationTag).toBe(RUNWAY_BREACH_TAG);
    expect(rBreach.effectiveResultsNumbers.runwayBreach).toBe(true);
    expect(rBreach.effectiveResultsNumbers.isDisqualified).toBe(true);
    expect(rBreach.effectiveResultsNumbers.rankingStatus).toBe("DISQUALIFIED");
    expect(rBreach.effectiveResultsNumbers.runwayMinCash).toBeCloseTo(-2000, 6);
    expect(rBreach.effectiveResultsNumbers.runwayFloorInModelCurrency).toBeCloseTo(-1562.5, 6);
    expect(rBreach.effectiveResultsNumbers.runwaySafetyMargin).toBeCloseTo(-437.5, 6);

    const rBoundary = actionsResults.find((a) => a.id === "boundary_action");
    expect(rBoundary.runwayBreach).toBe(false);
    expect(rBoundary.disqualificationTag).toBeNull();
    expect(rBoundary.runwayEvaluation.belowBuffer).toBe(true);
    expect(rBoundary.runwayEvaluation.status).toBe("warning");

    const rSafe = actionsResults.find((a) => a.id === "safe_action");
    expect(rSafe.runwayBreach).toBe(false);
    expect(rSafe.disqualificationTag).toBeNull();
    expect(rSafe.runwayEvaluation.status).toBe("safe");
    expect(rSafe.effectiveResultsNumbers.runwaySafetyMargin).toBeCloseTo(562.5, 6);
  });

  it("detects multi-step cumulative burn breaching floor even when later steps recover", async () => {
    // At t=0: -1,000 USD (via spending), plus a forever impact on orgCost of +1,000/step.
    // Wait: step 0 = -2,000? Let's make spending = 0 and recurringRev = -1000/step (forever)
    // wait: if spending = 1000 (just_once at t=0) and orgCost has +1000/step or recurringRev = -600 forever:
    // Step 0: -1000 - 600 = -1600 -> already breaches. Better: spending = 800, recurringRev = -300 forever:
    // t=0: -1100 (cum -1100 >= -1562.5)
    // t=1: -300  (cum -1400 >= -1562.5)
    // t=2: -300  (cum -1700 < -1562.5 -> BREACH at step 2!)
    const { nodes, roleNodes } = buildCashModel("USD", 1);
    const slowBurnAction = makeAction("slow_burn", 800, [
      {
        nodeId: "recurringRev",
        operation: "-",
        operand: 300,
        durationType: "forever",
        impactType: "if_done"
      }
    ]);

    const run = await runCalc(
      message(nodes, {
        calculationType: "actions",
        orgCurrency: "USD",
        exchangeRates: FIXER_EUR_BASE_RATES,
        simulationParams: {
          ...defaultParams,
          currency: "USD",
          runwayFloorAmount: -50000,
          runwayFloorCurrency: "TWD"
        },
        roleNodes,
        actions: [slowBurnAction]
      })
    );

    expect(run.error).toBeUndefined();
    const res = run.results[1].actionsResults[0];
    expect(res.runwayBreach).toBe(true);
    expect(res.disqualificationTag).toBe(RUNWAY_BREACH_TAG);
    expect(res.runwayEvaluation.cumulativeCashSeries[0]).toBeCloseTo(-1100, 6);
    expect(res.runwayEvaluation.cumulativeCashSeries[1]).toBeCloseTo(-1400, 6);
    expect(res.runwayEvaluation.cumulativeCashSeries[2]).toBeCloseTo(-1700, 6);
    expect(res.runwayEvaluation.minCashStepIndex).toBe(4);
  });

  it("maintains exact USD vs TWD currency parity across calcWorker action simulations", async () => {
    const usdModel = buildCashModel("USD", 1);
    const twdModel = buildCashModel("TWD", 32);

    const usdRun = await runCalc(
      message(usdModel.nodes, {
        calculationType: "actions",
        orgCurrency: "USD",
        exchangeRates: FIXER_EUR_BASE_RATES,
        simulationParams: {
          ...defaultParams,
          currency: "USD",
          runwayFloorAmount: -50000,
          runwayFloorCurrency: "TWD"
        },
        roleNodes: usdModel.roleNodes,
        actions: [makeAction("breach", 2000), makeAction("safe", 1000)]
      })
    );

    const twdRun = await runCalc(
      message(twdModel.nodes, {
        calculationType: "actions",
        orgCurrency: "TWD",
        exchangeRates: FIXER_EUR_BASE_RATES,
        simulationParams: {
          ...defaultParams,
          currency: "TWD",
          runwayFloorAmount: -50000,
          runwayFloorCurrency: "TWD"
        },
        roleNodes: twdModel.roleNodes,
        actions: [makeAction("breach", 64000), makeAction("safe", 32000)]
      })
    );

    const usdRes = usdRun.results[1].actionsResults;
    const twdRes = twdRun.results[1].actionsResults;

    expect(usdRes[0].runwayBreach).toBe(twdRes[0].runwayBreach);
    expect(usdRes[0].disqualificationTag).toBe(twdRes[0].disqualificationTag);
    expect(usdRes[1].runwayBreach).toBe(twdRes[1].runwayBreach);

    // Margin in TWD must equal Margin in USD * 32
    expect(twdRes[0].effectiveResultsNumbers.runwaySafetyMargin).toBeCloseTo(
      usdRes[0].effectiveResultsNumbers.runwaySafetyMargin * 32,
      6
    );
    expect(twdRes[1].effectiveResultsNumbers.runwaySafetyMargin).toBeCloseTo(
      usdRes[1].effectiveResultsNumbers.runwaySafetyMargin * 32,
      6
    );
  });

  it("respects runwayInvariantGuard feature flag when disabled", async () => {
    initFeatureFlags({
      flags: { runwayInvariantGuard: { enabled: false, default: false } }
    });
    const { nodes, roleNodes } = buildCashModel("USD", 1);
    const messagesPosted = [];
    const engine = createCalcEngine({
      post: (m) => messagesPosted.push(structuredClone(m)),
      prepareEnvironment: () => {},
      fetchActions: async () => [],
      openIdb: () => ({})
    });
    engine.actions(
      structuredClone(
        message(nodes, {
          calculationType: "actions",
          orgCurrency: "USD",
          exchangeRates: FIXER_EUR_BASE_RATES,
          simulationParams: {
            ...defaultParams,
            currency: "USD",
            runwayFloorAmount: -50000,
            runwayFloorCurrency: "TWD"
          },
          roleNodes,
          actions: [makeAction("breach_action", 5000)]
        })
      )
    );

    await vi.waitFor(
      () => {
        if (!messagesPosted.some((m) => m.resultsType === "actions")) {
          throw new Error("waiting for engine.actions");
        }
      },
      { timeout: 5000, interval: 5 }
    );

    const actionsMsg = messagesPosted.find((m) => m.resultsType === "actions");
    expect(actionsMsg).toBeDefined();
    const res = actionsMsg.actionsResults[0];
    expect(res.runwayBreach).toBe(false);
    expect(res.disqualificationTag).toBeNull();
    expect(res.runwayEvaluation.configured).toBe(false);
  });
});

describe("Runway Invariant: Portfolio Optimizer Dynamic Cash Constraint", () => {
  it("excludes single action breaching -50,000 TWD floor with runway_breach", () => {
    const actions = [
      {
        id: "act_breach",
        title: "Excessive Burn",
        marginalNetTotalBenefitNpv: 50000,
        outstandingDirectCosts: 2000,
        estEffortHrs: 20,
        cashFlowSeries: [-2000, 5000]
      },
      {
        id: "act_safe",
        title: "Prudent Spend",
        marginalNetTotalBenefitNpv: 10000,
        outstandingDirectCosts: 1000,
        estEffortHrs: 20,
        cashFlowSeries: [-1000, 3000]
      }
    ];

    const result = solvePortfolioOptimization(actions, {
      maxTotalBudget: 100000,
      runwayFloorAmount: -50000,
      runwayFloorCurrency: "TWD",
      modelCurrency: "USD",
      exchangeRates: FIXER_EUR_BASE_RATES
    });

    expect(result.selectedActions.map((a) => a.id)).toEqual(["act_safe"]);
    const excluded = result.excludedActions.find((e) => e.action.id === "act_breach");
    expect(excluded).toBeDefined();
    expect(excluded.bottleneckReason).toBe("runway_breach");
    expect(result.runwayStatus.breached).toBe(false);
  });

  it("prevents concurrent selection of individually safe actions whose combined burn breaches floor", () => {
    const actions = [
      {
        id: "act_a",
        title: "Initiative A",
        marginalNetTotalBenefitNpv: 20000,
        outstandingDirectCosts: 1000,
        estEffortHrs: 10,
        cashFlowSeries: [-1000, 0]
      },
      {
        id: "act_b",
        title: "Initiative B",
        marginalNetTotalBenefitNpv: 15000,
        outstandingDirectCosts: 1000,
        estEffortHrs: 10,
        cashFlowSeries: [-1000, 0]
      }
    ];

    // Total budget allows $2,500, but dynamic runway floor is -$1,562.50 (-50,000 TWD)
    const result = solvePortfolioOptimization(actions, {
      maxTotalBudget: 2500,
      runwayFloorAmount: -50000,
      runwayFloorCurrency: "TWD",
      modelCurrency: "USD",
      exchangeRates: FIXER_EUR_BASE_RATES
    });

    expect(result.selectedActions.map((a) => a.id)).toEqual(["act_a"]);
    expect(result.excludedActions).toHaveLength(1);
    expect(result.excludedActions[0].action.id).toBe("act_b");
    expect(result.excludedActions[0].bottleneckReason).toBe("runway_breach");
  });

  it("allows staggered actions when cumulative cash never drops below floor", () => {
    const actions = [
      {
        id: "act_a",
        title: "Wave 1",
        marginalNetTotalBenefitNpv: 12000,
        outstandingDirectCosts: 1000,
        estEffortHrs: 10,
        cashFlowSeries: [-1000, 1500]
      },
      {
        id: "act_b",
        title: "Wave 2",
        marginalNetTotalBenefitNpv: 12000,
        outstandingDirectCosts: 1000,
        estEffortHrs: 10,
        cashFlowSeries: [0, -1000]
      }
    ];

    // Combined cash flows: [-1000, +500] -> cumulative [-1000, -500] >= -1562.5
    const result = solvePortfolioOptimization(actions, {
      maxTotalBudget: 5000,
      runwayFloorAmount: -50000,
      runwayFloorCurrency: "TWD",
      modelCurrency: "USD",
      exchangeRates: FIXER_EUR_BASE_RATES
    });

    expect(result.selectedActions.map((a) => a.id)).toEqual(["act_a", "act_b"]);
    expect(result.runwayStatus.minCumulativeCash).toBeCloseTo(-1000, 6);
    expect(result.runwayStatus.safetyMargin).toBeCloseTo(562.5, 6);
    expect(result.runwayStatus.breached).toBe(false);
  });

  it("verifies USD vs TWD parity in solvePortfolioOptimization and greedy solver (>16 actions)", () => {
    const usdActions = [
      {
        id: "a1",
        title: "A1",
        marginalNetTotalBenefitNpv: 5000,
        outstandingDirectCosts: 1000,
        estEffortHrs: 10,
        cashFlowSeries: [-1000]
      },
      {
        id: "a2",
        title: "A2",
        marginalNetTotalBenefitNpv: 8000,
        outstandingDirectCosts: 2000,
        estEffortHrs: 10,
        cashFlowSeries: [-2000]
      }
    ];
    const twdActions = usdActions.map((a) => ({
      ...a,
      marginalNetTotalBenefitNpv: a.marginalNetTotalBenefitNpv * 32,
      outstandingDirectCosts: a.outstandingDirectCosts * 32,
      cashFlowSeries: a.cashFlowSeries.map((c) => c * 32)
    }));

    const usdOpt = solvePortfolioOptimization(usdActions, {
      runwayFloorAmount: -50000,
      runwayFloorCurrency: "TWD",
      modelCurrency: "USD",
      exchangeRates: FIXER_EUR_BASE_RATES
    });
    const twdOpt = solvePortfolioOptimization(twdActions, {
      runwayFloorAmount: -50000,
      runwayFloorCurrency: "TWD",
      modelCurrency: "TWD",
      exchangeRates: FIXER_EUR_BASE_RATES
    });

    expect(usdOpt.selectedActions.map((a) => a.id)).toEqual(
      twdOpt.selectedActions.map((a) => a.id)
    );
    expect(twdOpt.runwayStatus.safetyMargin).toBeCloseTo(
      usdOpt.runwayStatus.safetyMargin * 32,
      6
    );

    // Greedy path (> 16 actions)
    const manyActions = Array.from({ length: 18 }, (_, i) => ({
      id: `many_${i}`,
      title: `Action ${i}`,
      marginalNetTotalBenefitNpv: 1000 - i * 10,
      outstandingDirectCosts: 500,
      estEffortHrs: 5,
      cashFlowSeries: [-500]
    }));
    const greedyOpt = solvePortfolioOptimization(manyActions, {
      runwayFloorAmount: -50000,
      runwayFloorCurrency: "TWD",
      modelCurrency: "USD",
      exchangeRates: FIXER_EUR_BASE_RATES
    });
    expect(greedyOpt.selectedActions.length).toBe(3); // 3 * -500 = -1500 >= -1562.5; 4th would be -2000
    expect(greedyOpt.runwayStatus.breached).toBe(false);

    const directPortfolioCheck = evaluatePortfolioRunway(greedyOpt.selectedActions, {
      runwayFloorAmount: -50000,
      runwayFloorCurrency: "TWD",
      modelCurrency: "USD",
      exchangeRates: FIXER_EUR_BASE_RATES
    });
    expect(directPortfolioCheck.feasible).toBe(true);
  });
});

describe("Runway Invariant: UI Alerts & i18n Completeness", () => {
  it("displays RUNWAY_BREACH badge and deficit details in ActionSummary.vue", () => {
    const action = {
      id: "act-breach",
      title: "Risky Initiative",
      actionMchState: { value: "initiating" },
      actionLeverage: 25,
      totalRoi: 5,
      estEffortHrs: 20,
      effortCompletionPercentage: 0,
      estSpending: 2000,
      spentAmount: 0,
      effortCostPerHrType: "use_average",
      impacts: [],
      runwayBreach: true,
      disqualificationTag: RUNWAY_BREACH_TAG,
      runwayMinCash: -2000,
      runwayFloorInModelCurrency: -1562.5,
      runwaySafetyMargin: -437.5,
      runwayEvaluation: {
        configured: true,
        breached: true,
        belowBuffer: false,
        status: "breach",
        disqualificationTag: RUNWAY_BREACH_TAG,
        minCumulativeCash: -2000,
        floorAmount: -50000,
        floorCurrency: "TWD",
        floorInModelCurrency: -1562.5,
        modelCurrency: "USD",
        safetyMargin: -437.5,
        warningBuffer: 312.5
      }
    };

    const store = createPinia();
    setActivePinia(store);
    useOrgsStore(store).$patch({
      currentOrg: { id: "org-1", name: "Test Org", nameSlug: "test", currency: "USD" }
    });
    useUiStore(store).$patch({ selectedActionId: "act-breach" });
    const model = useModelStore(store);
    model.$patch({
      currentModel: { id: "model-1", roleNodes: { averageEffortCostPerHour: "node-cost" } },
      nodes: [{ id: "node-cost", name: "Hourly Cost", unit: "USD", symbolFormula: "30", isHourlyCost: true }]
    });
    model.bindCurrentModel = vi.fn();
    model.bindNodes = vi.fn();
    useCalcResultsStore(store).$patch({ resultsOfAction: {}, baseline: { nodesValues: { "node-cost": [30] } } });
    useActionsStore(store).$patch({ matchingActions: [] });
    useTensionsStore(store).bindTensions = vi.fn();
    const uiActionStore = useUiActionStore(store);
    uiActionStore.$patch({
      uiAction: { ...action, nodeIdsToChart: [] },
      uiActionChanged: false,
      uiActionChangedFields: []
    });
    uiActionStore.addNodeIdsToChart = vi.fn();
    uiActionStore.setNodeIdsToChart = vi.fn();

    const wrapper = mount(ActionSummary, {
      props: { action },
      global: {
        plugins: [
          [Quasar, { components: quasarComponents, directives: { ClosePopup: All.ClosePopup } }],
          store,
          createI18n({ legacy: true, locale: "en-us", messages })
        ],
        mocks: { $route: { params: { actionId: "act-breach", orgId: "org-1" } } },
        stubs: {
          "calculator-ui": true,
          "export-calc-results": true,
          impacts: true,
          "action-relationships": true,
          simpleCostsAndImpacts: true,
          "q-chart": true,
          "action-sim-charts": true,
          "actions-chart": true,
          chat: true,
          "select-user": true,
          "explain-ranking-modal": true,
          "decision-brief-modal": true,
          "sroi-impact-map-modal": true,
          "link-tensions-modal": true,
          "climate-pressure-card": true,
          "counterfactual-card": true
        }
      }
    });

    expect(wrapper.find("[data-testid='action-runway-breach-badge']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='action-runway-card']").exists()).toBe(true);
    expect(wrapper.text()).toContain("RUNWAY_BREACH");
    expect(wrapper.text()).toContain("Disqualified: Runway Breach");
  });

  it("displays low runway buffer warning and safe badges in ActionSummary.vue", () => {
    function mountWithRunway(runwayEvaluation) {
      const action = {
        id: "act-1",
        title: "Test Initiative",
        actionMchState: { value: "initiating" },
        actionLeverage: 10,
        totalRoi: 2,
        estEffortHrs: 10,
        effortCompletionPercentage: 0,
        estSpending: 1400,
        spentAmount: 0,
        effortCostPerHrType: "use_average",
        impacts: [],
        runwayBreach: false,
        disqualificationTag: null,
        runwayEvaluation
      };
      const store = createPinia();
      setActivePinia(store);
      useOrgsStore(store).$patch({
        currentOrg: { id: "org-1", name: "Test Org", nameSlug: "test", currency: "USD" }
      });
      useUiStore(store).$patch({ selectedActionId: "act-1" });
      const model = useModelStore(store);
      model.$patch({
        currentModel: { id: "model-1", roleNodes: { averageEffortCostPerHour: "node-cost" } },
        nodes: [{ id: "node-cost", name: "Hourly Cost", unit: "USD", symbolFormula: "30", isHourlyCost: true }]
      });
      model.bindCurrentModel = vi.fn();
      model.bindNodes = vi.fn();
      useCalcResultsStore(store).$patch({ resultsOfAction: {}, baseline: { nodesValues: { "node-cost": [30] } } });
      useActionsStore(store).$patch({ matchingActions: [] });
      useTensionsStore(store).bindTensions = vi.fn();
      const uiActionStore = useUiActionStore(store);
      uiActionStore.$patch({
        uiAction: { ...action, nodeIdsToChart: [] },
        uiActionChanged: false,
        uiActionChangedFields: []
      });
      uiActionStore.addNodeIdsToChart = vi.fn();
      uiActionStore.setNodeIdsToChart = vi.fn();

      return mount(ActionSummary, {
        props: { action },
        global: {
          plugins: [
            [Quasar, { components: quasarComponents, directives: { ClosePopup: All.ClosePopup } }],
            store,
            createI18n({ legacy: true, locale: "en-us", messages })
          ],
          mocks: { $route: { params: { actionId: "act-1", orgId: "org-1" } } },
          stubs: {
            "calculator-ui": true,
            "export-calc-results": true,
            impacts: true,
            "action-relationships": true,
            simpleCostsAndImpacts: true,
            "q-chart": true,
            "action-sim-charts": true,
            "actions-chart": true,
            chat: true,
            "select-user": true,
            "explain-ranking-modal": true,
            "decision-brief-modal": true,
            "sroi-impact-map-modal": true,
            "link-tensions-modal": true,
            "climate-pressure-card": true,
            "counterfactual-card": true
          }
        }
      });
    }

    const warnWrapper = mountWithRunway({
      configured: true,
      breached: false,
      belowBuffer: true,
      status: "warning",
      disqualificationTag: null,
      minCumulativeCash: -1400,
      floorAmount: -50000,
      floorCurrency: "TWD",
      floorInModelCurrency: -1562.5,
      modelCurrency: "USD",
      safetyMargin: 162.5,
      warningBuffer: 312.5
    });
    expect(warnWrapper.find("[data-testid='action-runway-warning-badge']").exists()).toBe(true);
    expect(warnWrapper.text()).toContain("Low Runway Buffer");

    const safeWrapper = mountWithRunway({
      configured: true,
      breached: false,
      belowBuffer: false,
      status: "safe",
      disqualificationTag: null,
      minCumulativeCash: -500,
      floorAmount: -50000,
      floorCurrency: "TWD",
      floorInModelCurrency: -1562.5,
      modelCurrency: "USD",
      safetyMargin: 1062.5,
      warningBuffer: 312.5
    });
    expect(safeWrapper.find("[data-testid='action-runway-safe-badge']").exists()).toBe(true);
    expect(safeWrapper.text()).toContain("Runway Safe");
  });

  it("displays dynamic runway indicator and FX conversion in PortfolioOptimizerModal.vue", () => {
    const store = createPinia();
    setActivePinia(store);
    useOrgsStore(store).$patch({ currentOrg: { currency: "USD" } });

    const wrapper = mount(PortfolioOptimizerModal, {
      props: {
        modelValue: true,
        runwayFloorAmount: -50000,
        runwayFloorCurrency: "TWD",
        exchangeRates: FIXER_EUR_BASE_RATES,
        actions: [
          {
            id: "a_breach",
            title: "Overbudget Burn",
            marginalNetTotalBenefitNpv: 50000,
            outstandingDirectCosts: 2000,
            estEffortHrs: 20,
            cashFlowSeries: [-2000]
          },
          {
            id: "a_warn",
            title: "Near Floor Action",
            marginalNetTotalBenefitNpv: 15000,
            outstandingDirectCosts: 1400,
            estEffortHrs: 20,
            cashFlowSeries: [-1400]
          }
        ]
      },
      global: {
        plugins: [
          [Quasar, { components: quasarComponents }],
          store,
          createI18n({ legacy: true, locale: "en-us", messages })
        ],
        stubs: {
          QDialog: { template: "<div class='q-dialog-stub'><slot /></div>" }
        }
      }
    });

    expect(wrapper.find("[data-testid='portfolio-runway-controls']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='portfolio-runway-converted-floor']").text()).toContain("-1.6K USD");
    expect(wrapper.vm.convertedRunwayFloor.floorInTargetCurrency).toBeCloseTo(-1562.5, 6);
    expect(wrapper.find("[data-testid='portfolio-runway-indicator']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='portfolio-runway-status-badge']").text()).toContain("Low Runway Buffer");
    expect(wrapper.text()).toContain("Near Floor Action");
    expect(wrapper.text()).toContain("Breaches minimum cash runway floor");
  });

  it("verifies bilingual i18n completeness and formatting rules for all runway keys", () => {
    const keys = [
      "runwayInvariantSectionTitle",
      "runwayInvariantHelp",
      "runwayFloorAmountLabel",
      "runwayFloorAmountHint",
      "runwayFloorCurrencyLabel",
      "runwayConvertedFloorLabel",
      "runwayBreachTag",
      "runwayDisqualifiedBadge",
      "runwayWarningBadge",
      "runwaySafeBadge",
      "runwaySafetyIndicatorTitle",
      "runwayMinProjectedCash",
      "runwayConfiguredFloor",
      "runwaySafetyMarginLabel",
      "runwayDeficitLabel",
      "runwayBreachAlertText",
      "runwayWarningAlertText",
      "runwaySafeAlertText",
      "runway_breach",
      "portfolioRunwayConstraintTitle",
      "portfolioRunwayBreachNotice"
    ];

    const en = messages["en-us"];
    const zh = messages["zh-tw"];
    const chineseRegex = /[\u4e00-\u9fa5]/;
    const forbiddenLiterals = /[@|{]/;

    for (const key of keys) {
      expect(en[key], `Missing en-us key: ${key}`).toBeDefined();
      expect(zh[key], `Missing zh-tw key: ${key}`).toBeDefined();
      expect(en[key].length).toBeGreaterThan(0);
      expect(zh[key].length).toBeGreaterThan(0);
      expect(chineseRegex.test(en[key]), `en-us key ${key} contains Chinese`).toBe(false);
      expect(forbiddenLiterals.test(en[key]), `en-us key ${key} has @, |, or {`).toBe(false);
      expect(forbiddenLiterals.test(zh[key]), `zh-tw key ${key} has @, |, or {`).toBe(false);
    }
  });
});
