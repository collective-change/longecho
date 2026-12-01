// @vitest-environment node
//
// Tests for Situation-bound calculation engine evaluation:
// proves that overlaying Situation baselineValues onto a Causal Model yields
// exact, scenario-specific counterfactual deltas, ROI, and action leverage.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { signedSqrt } from "@/utils/leverage";
import { createSituation } from "@/models/situation";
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

function situationActionModel() {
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

describe("Situation-bound calculation engine", () => {
  it("overlays top-level situationBaselineValues onto model baseline and updates downstream nodes", async () => {
    const { nodes, roleNodes } = situationActionModel();
    const sit = createSituation({
      id: "sit-high-value",
      orgId: "org1",
      modelId: "model1",
      name: "High Carbon Price",
      baselineValues: {
        trees: 200,
        pricePerTree: 3
      }
    });

    const run = await runCalc(
      message(nodes, {
        calculationType: "baseline",
        roleNodes,
        situation: sit
      })
    );

    expect(run.error).toBeUndefined();
    expect(run.results).toHaveLength(1);
    const baseline = run.results[0];
    expect(baseline.resultsType).toBe("baseline");
    expect(baseline.situationId).toBe("sit-high-value");
    expect(baseline.nodesValues.trees).toEqual([200, 200, 200, 200, 200]);
    expect(baseline.nodesValues.pricePerTree).toEqual([3, 3, 3, 3, 3]);
    expect(baseline.nodesValues.worldBenefit).toEqual([600, 600, 600, 600, 600]);
  });

  it("yields exact scenario-specific marginal benefit, ROI, and leverage when evaluating an action against a perturbed Situation", async () => {
    const { nodes, roleNodes } = situationActionModel();
    const multiplyTreesAction = makeAction("boost-trees", {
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

    // 2. Perturbed Situation baseline: trees=200, pricePerTree=2 USD => +100 trees * 2 USD = +200 USD/step
    const situationRun = await runCalc(
      message(nodes, {
        calculationType: "actions",
        roleNodes,
        actions: [multiplyTreesAction],
        situationBaselineValues: {
          trees: 200,
          pricePerTree: 2
        }
      })
    );
    expect(situationRun.error).toBeUndefined();
    const sitRes = situationRun.results[1].actionsResults[0].effectiveResultsNumbers;

    const sitBenefit = npvOfConstant(200);
    const sitNet = sitBenefit - defaultCost;
    const sitRoi = sitNet / defaultCost;
    const sitLev = signedSqrt(
      ((sitNet * sitRoi) / defaultCost) * Math.sign(sitNet)
    );

    expect(sitRes.marginalWorldBenefitNpv).toBeCloseTo(sitBenefit, 9);
    expect(sitRes.marginalNetTotalBenefitNpv).toBeCloseTo(sitNet, 9);
    expect(sitRes.totalRoi).toBeCloseTo(sitRoi, 9);
    expect(sitRes.actionLeverage).toBeCloseTo(sitLev, 9);

    // Under default baseline net is negative; under Situation net & leverage turn strongly positive
    expect(defaultRes.marginalNetTotalBenefitNpv).toBeLessThan(0);
    expect(sitRes.marginalNetTotalBenefitNpv).toBeGreaterThan(0);
    expect(sitRes.actionLeverage).toBeGreaterThan(0);
    expect(sitRes.marginalWorldBenefitNpv / defaultRes.marginalWorldBenefitNpv).toBeCloseTo(4, 9);
  });

  it("resolves per-action targetSituationId from payload situations without leaking overrides between actions", async () => {
    const { nodes, roleNodes } = situationActionModel();

    const sitBoom = createSituation({
      id: "sit-boom",
      orgId: "org1",
      modelId: "model1",
      name: "High Value Regime",
      baselineValues: { pricePerTree: 4 }
    });
    const sitSlump = createSituation({
      id: "sit-slump",
      orgId: "org1",
      modelId: "model1",
      name: "Low Value Regime",
      baselineValues: { pricePerTree: 0.5 }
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

    const actionBoom = makeAction("act-boom", {
      targetSituationId: "sit-boom",
      impacts: plantImpact
    });
    const actionSlump = makeAction("act-slump", {
      targetSituationId: "sit-slump",
      impacts: plantImpact
    });
    const actionDefault = makeAction("act-default", {
      impacts: plantImpact
    });

    const run = await runCalc(
      message(nodes, {
        calculationType: "actions",
        roleNodes,
        situations: {
          [sitBoom.id]: sitBoom,
          [sitSlump.id]: sitSlump
        },
        actions: [actionBoom, actionSlump, actionDefault]
      })
    );

    expect(run.error).toBeUndefined();
    expect(run.results.map(r => r.resultsType)).toEqual(["baseline", "actions"]);

    const byId = Object.fromEntries(
      run.results[1].actionsResults.map(r => [r.id, r])
    );

    expect(byId["act-boom"].targetSituationId).toBe("sit-boom");
    expect(byId["act-slump"].targetSituationId).toBe("sit-slump");
    expect(byId["act-default"].targetSituationId).toBeNull();

    // Boom: 50 * 4 USD = 200 USD/step; Slump: 50 * 0.5 = 25 USD/step; Default: 50 * 1 = 50 USD/step
    expect(byId["act-boom"].effectiveResultsNumbers.marginalWorldBenefitNpv).toBeCloseTo(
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

    expect(byId["act-boom"].effectiveResultsNumbers.actionLeverage).toBeGreaterThan(
      byId["act-default"].effectiveResultsNumbers.actionLeverage
    );
    expect(byId["act-default"].effectiveResultsNumbers.actionLeverage).toBeGreaterThan(
      byId["act-slump"].effectiveResultsNumbers.actionLeverage
    );
  });

  it("recalculates direct effort costs when a Situation perturbs hourly effort cost", async () => {
    const { nodes, roleNodes } = situationActionModel();
    const sitInflation = createSituation({
      id: "sit-labor-surge",
      name: "Labor Cost Surge",
      baselineValues: { avgCost: 100 }
    });

    const act = makeAction("labor-heavy", {
      targetSituationId: "sit-labor-surge",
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
        situations: [sitInflation],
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

  it("supports currency-unit string overrides and stock initial values via delay(..., best_guess)", async () => {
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
        situationBaselineValues: {
          stock: 100,
          // 64 TWD = 2 USD with defaultExchangeRates (USD: 1, TWD: 32)
          price: "64 TWD"
        }
      })
    );

    expect(run.error).toBeUndefined();
    const baseline = run.results[0];
    // Stock starts at Situation's 100 and accumulates +10 per step
    expect(baseline.nodesValues.stock).toEqual([110, 120, 130, 140, 150]);
    expect(baseline.nodesValues.price).toEqual([2, 2, 2, 2, 2]);
    expect(baseline.nodesValues.value).toEqual([220, 240, 260, 280, 300]);
  });
});
