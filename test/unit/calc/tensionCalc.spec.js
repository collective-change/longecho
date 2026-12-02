// @vitest-environment node
//
// Tests for Tension-bound calculation engine evaluation:
// proves that overlaying active Tension baselineOverrides (and M:N action tension links)
// onto a Causal Model yields exact, counterfactual deltas, ROI, and action leverage.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { signedSqrt } from "@/utils/leverage";
import { createTension } from "@/models/tension";
import {
  node,
  message,
  runCalc,
  mockFirebaseModules,
  FIXED_NOW,
  YEAR_S
} from "./harness.js";

let actionsInFirestore = [];
const fb = mockFirebaseModules(() => actionsInFirestore);
vi.mock("firebase/app", () => fb.app);
vi.mock("firebase/auth", () => fb.auth);
vi.mock("firebase/firestore", () => fb.firestore);

const utcS = iso => Date.parse(iso) / 1000;

function npvOfConstant(amount, points = 5) {
  let npv = 0;
  for (let i = 0; i < points; i++) {
    const tYears =
      (utcS(`${2026 + i}-01-01T00:00:00Z`) - utcS("2026-01-01T00:00:00Z")) /
      YEAR_S;
    npv += amount / Math.pow(1.05, tYears);
  }
  return npv;
}

function tensionActionModel() {
  return {
    nodes: [
      node("avgCost", "50"),
      node("effort", "0"),
      node("spending", "0", { unit: "USD" }),
      node("trees", "100"),
      node("pricePerTree", "1", { unit: "USD" }),
      node("worldBenefit", "$trees * $pricePerTree", {
        unit: "USD",
        blockingInfluencers: ["trees", "pricePerTree"]
      }),
      node("orgBenefit", "0", { unit: "USD" }),
      node("orgCost", "$spending + $effort * $avgCost", {
        unit: "USD",
        blockingInfluencers: ["spending", "effort", "avgCost"]
      }),
      node("worldCost", "0", { unit: "USD" })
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

function makeAction(id, extra = {}) {
  return {
    id,
    title: id,
    impacts: [],
    respondsToTensionIds: [],
    estEffortHrs: 10,
    effortCompletionPercentage: 0,
    estSpending: 100,
    outstandingSpending: 100,
    spentAmount: 0,
    effortCostPerHrType: "use_average",
    ...extra
  };
}

beforeEach(() => {
  actionsInFirestore = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIXED_NOW);
  for (const level of ["log", "table", "error", "warn"]) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Tension-bound calculation engine", { timeout: 45000 }, () => {
  it("overlays activeTension baselineOverrides onto model baseline and updates downstream nodes", async () => {
    const { nodes, roleNodes } = tensionActionModel();
    const ten = createTension({
      id: "ten-high-value",
      orgId: "org1",
      modelId: "model1",
      title: "High Carbon Price Tension",
      whatIs: "Carbon credits trading at 1 USD",
      whatCouldBe: "Capture 3 USD credit valuation",
      baselineOverrides: {
        trees: 200,
        pricePerTree: 3
      }
    });

    const run = await runCalc(
      message(nodes, {
        calculationType: "baseline",
        roleNodes,
        activeTension: ten
      })
    );

    expect(run.error).toBeUndefined();
    expect(run.results).toHaveLength(1);
    const baseline = run.results[0];
    expect(baseline.resultsType).toBe("baseline");
    expect(baseline.tensionId).toBe("ten-high-value");
    expect(baseline.nodesValues.trees).toEqual([200, 200, 200, 200, 200]);
    expect(baseline.nodesValues.pricePerTree).toEqual([3, 3, 3, 3, 3]);
    expect(baseline.nodesValues.worldBenefit).toEqual([600, 600, 600, 600, 600]);
  });

  it("simulates unlinked action interventions against selected activeTension baseline", async () => {
    const { nodes, roleNodes } = tensionActionModel();
    const multiplyTreesAction = makeAction("boost-trees", {
      respondsToTensionIds: [],
      impacts: [
        {
          nodeId: "trees",
          operation: "*",
          operand: 1.5,
          durationType: "forever",
          impactType: "if_done"
        }
      ]
    });

    // 1. Default model baseline: trees=100, pricePerTree=1 USD => +50 trees * 1 USD = +50 USD/step
    const defaultRun = await runCalc(
      message(nodes, {
        calculationType: "actions",
        roleNodes,
        actions: [multiplyTreesAction]
      })
    );
    expect(defaultRun.error).toBeUndefined();
    const defaultRes = defaultRun.results[1].actionsResults[0].effectiveResultsNumbers;

    const defaultCost = 10 * 50 + 100; // 600
    const defaultBenefit = npvOfConstant(50);
    const defaultNet = defaultBenefit - defaultCost;
    const defaultRoi = defaultNet / defaultCost;
    const defaultLev = signedSqrt(
      ((defaultNet * defaultRoi) / defaultCost) * Math.sign(defaultNet)
    );

    expect(defaultRes.outstandingDirectCosts).toBe(defaultCost);
    expect(defaultRes.marginalWorldBenefitNpv).toBeCloseTo(defaultBenefit, 9);
    expect(defaultRes.marginalNetTotalBenefitNpv).toBeCloseTo(defaultNet, 9);
    expect(defaultRes.totalRoi).toBeCloseTo(defaultRoi, 9);
    expect(defaultRes.actionLeverage).toBeCloseTo(defaultLev, 9);

    // 2. Active tension baseline: trees=200, pricePerTree=2 USD => +100 trees * 2 USD = +200 USD/step
    const activeTension = createTension({
      id: "ten-active-sim",
      title: "High Value Baseline",
      whatIs: "200 baseline trees at 2 USD",
      whatCouldBe: "50% expansion",
      baselineOverrides: {
        trees: 200,
        pricePerTree: 2
      }
    });
    const tensionRun = await runCalc(
      message(nodes, {
        calculationType: "actions",
        roleNodes,
        actions: [multiplyTreesAction],
        activeTension
      })
    );
    expect(tensionRun.error).toBeUndefined();
    const actionResult = tensionRun.results[1].actionsResults[0];
    expect(actionResult.evaluatedTensionId).toBe("ten-active-sim");
    expect(actionResult.respondsToTensionIds).toEqual([]);
    const tenRes = actionResult.effectiveResultsNumbers;

    const tenBenefit = npvOfConstant(200);
    const tenNet = tenBenefit - defaultCost;
    const tenRoi = tenNet / defaultCost;
    const tenLev = signedSqrt(
      ((tenNet * tenRoi) / defaultCost) * Math.sign(tenNet)
    );

    expect(tenRes.marginalWorldBenefitNpv).toBeCloseTo(tenBenefit, 9);
    expect(tenRes.marginalNetTotalBenefitNpv).toBeCloseTo(tenNet, 9);
    expect(tenRes.totalRoi).toBeCloseTo(tenRoi, 9);
    expect(tenRes.actionLeverage).toBeCloseTo(tenLev, 9);

    expect(defaultRes.marginalNetTotalBenefitNpv).toBeLessThan(0);
    expect(tenRes.marginalNetTotalBenefitNpv).toBeGreaterThan(0);
    expect(tenRes.actionLeverage).toBeGreaterThan(0);
    expect(tenRes.marginalWorldBenefitNpv / defaultRes.marginalWorldBenefitNpv).toBeCloseTo(
      4,
      9
    );
  });

  it("merges M:N respondsToTensionIds overrides per action without leaking across actions", async () => {
    const { nodes, roleNodes } = tensionActionModel();

    const tenTrees = createTension({
      id: "ten-trees",
      title: "Expanded Nursery Stock",
      baselineOverrides: { trees: 300 }
    });
    const tenBoom = createTension({
      id: "ten-boom",
      title: "High Credit Valuation",
      baselineOverrides: { pricePerTree: 4 }
    });
    const tenSlump = createTension({
      id: "ten-slump",
      title: "Low Credit Valuation",
      baselineOverrides: { pricePerTree: 0.5 }
    });

    const plantImpact = [
      {
        nodeId: "trees",
        operation: "+",
        operand: 50,
        durationType: "forever",
        impactType: "if_done"
      }
    ];

    // Linked to multiple tensions (ten-trees + ten-boom)
    const actionMulti = makeAction("act-multi", {
      respondsToTensionIds: ["ten-trees", "ten-boom"],
      impacts: plantImpact
    });
    const actionSlump = makeAction("act-slump", {
      respondsToTensionIds: ["ten-slump"],
      impacts: plantImpact
    });
    const actionDefault = makeAction("act-default", {
      respondsToTensionIds: [],
      impacts: plantImpact
    });

    const run = await runCalc(
      message(nodes, {
        calculationType: "actions",
        roleNodes,
        tensions: {
          [tenTrees.id]: tenTrees,
          [tenBoom.id]: tenBoom,
          [tenSlump.id]: tenSlump
        },
        actions: [actionMulti, actionSlump, actionDefault]
      })
    );

    expect(run.error).toBeUndefined();
    expect(run.results.map(r => r.resultsType)).toEqual(["baseline", "actions"]);

    const byId = Object.fromEntries(
      run.results[1].actionsResults.map(r => [r.id, r])
    );

    expect(byId["act-multi"].respondsToTensionIds).toEqual(["ten-trees", "ten-boom"]);
    expect(byId["act-multi"].evaluatedTensionIds).toEqual(["ten-trees", "ten-boom"]);
    expect(byId["act-multi"].appliedTensionBaselineOverrides).toEqual({
      trees: 300,
      pricePerTree: 4
    });
    expect(byId["act-slump"].evaluatedTensionIds).toEqual(["ten-slump"]);
    expect(byId["act-default"].evaluatedTensionId).toBeNull();
    expect(byId["act-default"].appliedTensionBaselineOverrides).toBeNull();

    // Multi: 50 * 4 = 200/step; Slump: 50 * 0.5 = 25/step; Default: 50 * 1 = 50/step
    expect(byId["act-multi"].effectiveResultsNumbers.marginalWorldBenefitNpv).toBeCloseTo(
      npvOfConstant(200),
      9
    );
    expect(byId["act-slump"].effectiveResultsNumbers.marginalWorldBenefitNpv).toBeCloseTo(
      npvOfConstant(25),
      9
    );
    expect(byId["act-default"].effectiveResultsNumbers.marginalWorldBenefitNpv).toBeCloseTo(
      npvOfConstant(50),
      9
    );

    expect(byId["act-multi"].effectiveResultsNumbers.actionLeverage).toBeGreaterThan(
      byId["act-default"].effectiveResultsNumbers.actionLeverage
    );
    expect(byId["act-default"].effectiveResultsNumbers.actionLeverage).toBeGreaterThan(
      byId["act-slump"].effectiveResultsNumbers.actionLeverage
    );
  });

  it("recalculates direct effort costs when a Tension perturbs hourly effort cost", async () => {
    const { nodes, roleNodes } = tensionActionModel();
    const tenInflation = createTension({
      id: "ten-labor-surge",
      title: "Labor Cost Surge",
      baselineOverrides: { avgCost: 100 }
    });

    const act = makeAction("labor-heavy", {
      respondsToTensionIds: ["ten-labor-surge"],
      estEffortHrs: 10,
      estSpending: 100,
      outstandingSpending: 100,
      impacts: [
        {
          nodeId: "trees",
          operation: "+",
          operand: 400,
          durationType: "forever",
          impactType: "if_done"
        }
      ]
    });

    const run = await runCalc(
      message(nodes, {
        calculationType: "actions",
        roleNodes,
        tensions: [tenInflation],
        actions: [act]
      })
    );

    expect(run.error).toBeUndefined();
    const res = run.results[1].actionsResults[0];
    const n = res.effectiveResultsNumbers;

    // 10 hrs * 100 USD/hr + 100 USD spending = 1100 USD (instead of 600 USD default)
    const expectedCost = 10 * 100 + 100;
    const expectedBenefit = npvOfConstant(400);
    const expectedNet = expectedBenefit - expectedCost;
    const expectedRoi = expectedNet / expectedCost;

    expect(n.outstandingDirectCosts).toBe(expectedCost);
    expect(n.marginalOrgCostNpv).toBeCloseTo(expectedCost, 9);
    expect(n.marginalNetTotalBenefitNpv).toBeCloseTo(expectedNet, 9);
    expect(n.totalRoi).toBeCloseTo(expectedRoi, 9);
  });

  it("supports currency-unit string overrides, delay(..., best_guess) stock initial values, and legacy fallback", async () => {
    const modelNodes = [
      node("inflow", "10"),
      node("stock", "delay($stock, dt, best_guess) + $inflow", {
        latestValue: 5,
        blockingInfluencers: ["inflow"]
      }),
      node("price", "1", { unit: "USD" }),
      node("value", "$stock * $price", {
        unit: "USD",
        blockingInfluencers: ["stock", "price"]
      })
    ];

    const run = await runCalc(
      message(modelNodes, {
        calculationType: "baseline",
        tensionBaselineOverrides: {
          stock: 100,
          // 64 TWD = 2 USD with defaultExchangeRates (USD: 1, TWD: 32)
          price: "64 TWD"
        }
      })
    );

    expect(run.error).toBeUndefined();
    const baseline = run.results[0];
    // Stock starts at Tension's 100 and accumulates +10 per step
    expect(baseline.nodesValues.stock).toEqual([110, 120, 130, 140, 150]);
    expect(baseline.nodesValues.price).toEqual([2, 2, 2, 2, 2]);
    expect(baseline.nodesValues.value).toEqual([220, 240, 260, 280, 300]);

    // Expand-phase legacy fallback via situationBaselineValues
    const legacyRun = await runCalc(
      message(modelNodes, {
        calculationType: "baseline",
        situationBaselineValues: { stock: 50 }
      })
    );
    expect(legacyRun.error).toBeUndefined();
    expect(legacyRun.results[0].nodesValues.stock).toEqual([60, 70, 80, 90, 100]);
  });

  it("does not treat Tension metadata fields as overrides when baselineOverrides is absent", async () => {
    const { nodes, roleNodes } = tensionActionModel();
    const metadataOnlyTension = {
      id: "ten-meta",
      title: "Metadata Only",
      whatIs: "Current",
      whatCouldBe: "Future",
      status: "active"
    };

    const run = await runCalc(
      message(nodes, {
        calculationType: "baseline",
        roleNodes,
        activeTension: metadataOnlyTension
      })
    );

    expect(run.error).toBeUndefined();
    const baseline = run.results[0];
    expect(baseline.tensionId).toBe("ten-meta");
    expect(baseline.appliedTensionBaselineOverrides).toBeNull();
    expect(baseline.nodesValues.trees).toEqual([100, 100, 100, 100, 100]);
    expect(baseline.nodesValues.pricePerTree).toEqual([1, 1, 1, 1, 1]);
  });
});
