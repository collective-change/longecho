import { describe, it, expect } from "vitest";
import {
  computeModelCalcHash,
  extractRoleEndValues,
  deriveModelBaselineStatus
} from "@/utils/modelCalcHash";

describe("todo585: computeModelCalcHash & deriveModelBaselineStatus", () => {
  const baseNodes = [
    {
      id: "n2",
      symbol: "worldBenefit",
      name: "World Benefit",
      sysFormula: "$n1 * 3",
      symbolFormula: "meals * 3",
      unit: "USD",
      influencers: ["n1"],
      blockingInfluencers: ["n1"],
      isNew: true,
      x: 100,
      y: 200,
      notes: "initial note"
    },
    {
      id: "n1",
      symbol: "meals",
      name: "Meals",
      sysFormula: "50",
      symbolFormula: "50",
      unit: "meals",
      influencers: [],
      blockingInfluencers: [],
      isNew: false,
      x: 10,
      y: 20
    }
  ];

  it("is deterministic across node order and object key order", () => {
    const h1 = computeModelCalcHash({
      nodes: baseNodes,
      simulationParams: { finalTimeNumber: 120, timeStepUnit: "months" },
      roleNodes: { worldBenefit: "n2", orgCost: "n3" },
      customVariables: { rate: 1.5, cap: 10 }
    });
    const h2 = computeModelCalcHash({
      nodes: [baseNodes[1], baseNodes[0]],
      simulationParams: { timeStepUnit: "months", finalTimeNumber: 120 },
      roleNodes: { orgCost: "n3", worldBenefit: "n2" },
      customVariables: { cap: 10, rate: 1.5 }
    });
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{16}$/);
  });

  it("ignores cosmetic/layout edits but changes when calculation semantics change", () => {
    const baseHash = computeModelCalcHash({
      nodes: baseNodes,
      simulationParams: { finalTimeNumber: 120 },
      roleNodes: { worldBenefit: "n2" }
    });

    const cosmeticEditedNodes = baseNodes.map((n) => ({
      ...n,
      x: 999,
      y: 888,
      fx: 500,
      fy: 600,
      name: "Renamed Label",
      notes: "updated note",
      isNew: !n.isNew,
      class: "state",
      groupId: "g1"
    }));
    expect(
      computeModelCalcHash({
        nodes: cosmeticEditedNodes,
        simulationParams: { finalTimeNumber: 120 },
        roleNodes: { worldBenefit: "n2" }
      })
    ).toBe(baseHash);

    const formulaEdited = baseNodes.map((n) =>
      n.id === "n1" ? { ...n, sysFormula: "60", symbolFormula: "60" } : n
    );
    expect(
      computeModelCalcHash({
        nodes: formulaEdited,
        simulationParams: { finalTimeNumber: 120 },
        roleNodes: { worldBenefit: "n2" }
      })
    ).not.toBe(baseHash);

    expect(
      computeModelCalcHash({
        nodes: baseNodes,
        simulationParams: { finalTimeNumber: 60 },
        roleNodes: { worldBenefit: "n2" }
      })
    ).not.toBe(baseHash);

    expect(
      computeModelCalcHash({
        nodes: baseNodes,
        simulationParams: { finalTimeNumber: 120 },
        roleNodes: { worldBenefit: "n2" },
        customVariables: { discountRate: 0.05 }
      })
    ).not.toBe(baseHash);
  });

  it("derives uncalculated, running, failed, succeeded, stale, and legacy baselines deterministically", () => {
    const hashA = computeModelCalcHash({ nodes: baseNodes });
    const hashB = computeModelCalcHash({
      nodes: [{ ...baseNodes[1], sysFormula: "99" }, baseNodes[0]]
    });
    const roleNodes = { worldBenefit: "n2", orgBenefit: "n_ob", orgCost: "n_oc", worldCost: "n_wc" };
    const baseline = {
      modelId: "m1",
      modelHash: hashA,
      timeSPoints: [0, 1, 2],
      nodesValues: { n1: [50, 50, 50], n2: [150, 150, 150] }
    };

    expect(deriveModelBaselineStatus({ modelId: "m1", currentModelHash: hashA })).toMatchObject({
      status: "uncalculated",
      isFresh: false,
      isStale: false
    });

    expect(
      deriveModelBaselineStatus({
        modelId: "m1",
        currentModelHash: hashA,
        baseline,
        isRunning: true
      })
    ).toMatchObject({
      status: "running",
      isFresh: false,
      isStale: false
    });

    expect(
      deriveModelBaselineStatus({
        modelId: "m1",
        currentModelHash: hashA,
        baseline,
        roleNodes
      })
    ).toMatchObject({
      status: "succeeded",
      isFresh: true,
      isStale: false,
      factorCount: 2,
      horizonPoints: 3,
      roleEndValues: {
        worldBenefit: 150,
        orgBenefit: null,
        orgCost: null,
        worldCost: null
      }
    });

    // Editing a factor changes currentModelHash -> baseline becomes stale
    expect(
      deriveModelBaselineStatus({
        modelId: "m1",
        currentModelHash: hashB,
        baseline,
        roleNodes
      })
    ).toMatchObject({
      status: "stale",
      isFresh: false,
      isStale: true,
      reason: "model_edited"
    });

    // Failed run on current hash without a fresh baseline surfaces as failed
    expect(
      deriveModelBaselineStatus({
        modelId: "m1",
        currentModelHash: hashB,
        baseline,
        lastRun: {
          modelId: "m1",
          modelHash: hashB,
          status: "failed",
          errorType: "Parse error",
          errorMessage: "Unexpected token"
        }
      })
    ).toMatchObject({
      status: "failed",
      isFresh: false,
      isStale: false,
      reason: "Parse error",
      errorMessage: "Unexpected token"
    });

    // Cross-model isolation: m1 baseline does not satisfy m2
    expect(
      deriveModelBaselineStatus({
        modelId: "m2",
        currentModelHash: hashA,
        baseline
      })
    ).toMatchObject({
      status: "uncalculated",
      isFresh: false
    });

    // Legacy hashless baseline remains accepted (expand/contract data safety)
    expect(
      deriveModelBaselineStatus({
        modelId: "m1",
        currentModelHash: hashA,
        baseline: { modelId: "m1", timeSPoints: [0, 1], nodesValues: { n1: [1, 2] } }
      })
    ).toMatchObject({
      status: "succeeded",
      isFresh: true,
      isStale: false
    });

    expect(extractRoleEndValues(null, roleNodes)).toEqual({
      worldBenefit: null,
      orgBenefit: null,
      orgCost: null,
      worldCost: null
    });
  });
});
