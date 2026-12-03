// @vitest-environment node
//
// Regression tests for MIPA-8:
// 1. Bare factor short names in formulas resolve to $<nodeId> on save.
// 2. Factors referenced in formulas are auto-linked as inputs.
// 3. Two-factor model typed with short names saves and calculates successfully.
// 4. The error message no longer instructs the user to link factors that are already linked.
// 5. Dimensional analysis behavior is preserved (Unit mismatch error is actionable).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { node, message, runCalc, mockFirebaseModules, FIXED_NOW } from "./calc/harness.js";
import { toSysFormula, reconcileModelFormulas, toFormulaSafeNodeId } from "@/utils/formulaHelper";
import { PUBLIC_MODEL_TEMPLATES } from "@/utils/modelTemplates";
import { i18n } from "@/boot/i18n";

const fb = mockFirebaseModules(() => []);
vi.mock("firebase/app", () => fb.app);
vi.mock("firebase/auth", () => fb.auth);
vi.mock("firebase/firestore", () => fb.firestore);

beforeEach(() => {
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

describe("MIPA-8 Formula Short Names & Auto-Linking Regression", () => {
  it("builds a two-factor model, types referencing formula using short names, saves, and asserts Calculate succeeds", async () => {
    // 1. Factor 1: Active Volunteers (independent factor)
    const factor1 = node("node_vol", "50", {
      symbol: "volunteers",
      name: "Active Volunteers",
      unit: "people",
      symbolFormula: "50",
      influencers: [],
      influencees: []
    });

    // 2. Factor 2: Meals Served (user types referencing formula using short name "volunteers * 10", unlinked initially)
    const factor2 = node("node_meals", "", {
      symbol: "mealsServed",
      name: "Meals Served",
      unit: "people",
      symbolFormula: "volunteers * 10",
      influencers: [], // Not linked yet!
      influencees: []
    });

    const modelNodes = [factor1, factor2];

    // 3. User saves Factor 2: toSysFormula resolves bare short names and auto-links inputs
    const { sysFormula, referencedNodeIds, unlinkedSymbols } = toSysFormula(
      factor2.symbolFormula,
      modelNodes,
      factor2
    );

    expect(sysFormula).toBe("$node_vol * 10");
    expect(referencedNodeIds).toEqual(["node_vol"]);
    expect(unlinkedSymbols.length).toBe(1);
    expect(unlinkedSymbols[0].symbol).toBe("volunteers");

    // Apply resolved save state with auto-linking
    factor2.sysFormula = sysFormula;
    factor2.influencers = [...referencedNodeIds];
    factor1.influencees = [factor2.id];

    // 4. Run calculation worker
    const msg = message([factor1, factor2], { calculationType: "baseline" });
    const { results, error } = await runCalc(msg);

    expect(error).toBeUndefined();
    expect(results.length).toBeGreaterThan(0);

    const baseline = results.find((r) => r.resultsType === "baseline");
    expect(baseline).toBeDefined();
    expect(baseline.nodesValues).toBeDefined();

    // Volunteers: 50
    expect(baseline.nodesValues["node_vol"]).toEqual([50, 50, 50, 50, 50]);
    // Meals served: 50 * 10 = 500
    expect(baseline.nodesValues["node_meals"]).toEqual([500, 500, 500, 500, 500]);
  });

  it("calculates successfully even when legacy model has short names directly in sysFormula", async () => {
    // Regression defense: model stored with verbatim short names in sysFormula
    const nodeA = node("node_a", "100", {
      symbol: "capacity",
      name: "Capacity",
      unit: ""
    });
    const nodeB = node("node_b", "capacity * 2", {
      symbol: "demand",
      name: "Demand",
      unit: "",
      symbolFormula: "capacity * 2"
    });

    const msg = message([nodeA, nodeB], { calculationType: "baseline" });
    const { results, error } = await runCalc(msg);

    expect(error).toBeUndefined();
    const baseline = results.find((r) => r.resultsType === "baseline");
    expect(baseline.nodesValues["node_b"]).toEqual([200, 200, 200, 200, 200]);
  });

  it("does not instruct the user to link factors that are already linked when an evaluation error occurs", () => {
    const nodeA = node("node_a", "100", { symbol: "income", name: "Income" });
    const nodeB = node("node_b", "$node_a / 0", {
      symbol: "ratio",
      name: "Ratio",
      symbolFormula: "income / 0",
      influencers: ["node_a"] // Already linked!
    });

    const allNodes = [nodeA, nodeB];
    const affectedNode = nodeB;

    // Verify all referenced factors are already in influencers
    const referencedNodes = allNodes.filter(
      (n) => n.id !== affectedNode.id && affectedNode.sysFormula.includes("$" + n.id)
    );
    const allLinked =
      referencedNodes.length > 0 &&
      referencedNodes.every((n) => affectedNode.influencers.includes(n.id));

    expect(allLinked).toBe(true);

    // The advice string should come from errEvalAdviceAlreadyLinked, NOT errEvalAdvice
    const standardAdvice = i18n.global.t("errEvalAdvice");
    const alreadyLinkedAdvice = i18n.global.t("errEvalAdviceAlreadyLinked");

    expect(alreadyLinkedAdvice).not.toContain("linked factor");
    expect(alreadyLinkedAdvice).not.toContain("已連結");
    expect(alreadyLinkedAdvice).not.toContain("已链接");
    expect(alreadyLinkedAdvice).toContain("units can be combined");
    expect(standardAdvice).toContain("linked factor");
  });

  it("preserves dimensional analysis behavior (expected unit mismatch remains actionable)", async () => {
    // Node with expected unit 'USD' whose calculation yields a unitless number (10 * 500 = 5000)
    const factorA = node("node_a", "10");
    const factorMismatch = node("node_mismatch", "$node_a * 500", {
      symbol: "summary",
      name: "Summary",
      unit: "USD",
      blockingInfluencers: ["node_a"]
    });

    const mismatchMsg = message([factorA, factorMismatch], { calculationType: "baseline" });
    const { error: mismatchError } = await runCalc(mismatchMsg);

    expect(mismatchError).toBeDefined();
    expect(mismatchError.errorType).toBe("Unit mismatch");
    expect(mismatchError.errorMessage).toContain("dimensions of expected units and calculated units do not match");
    expect(mismatchError.errorMessage).toContain('Expected unit: "USD"');
    expect(mismatchError.errorMessage).toContain('Calculated result: "5000"');
  });

  it("calculates mixed $<id> + bare short name formulas without error (todo583)", async () => {
    const a = node("node_a", "10", { symbol: "rate", name: "Rate" });
    const b = node("node_b", "5", { symbol: "multiplier", name: "Multiplier" });
    const c = node("node_c", "$node_a * multiplier", {
      symbol: "total",
      name: "Total",
      symbolFormula: "$node_a * multiplier"
    });

    const { results, error } = await runCalc(message([a, b, c], { calculationType: "baseline" }));
    expect(error).toBeUndefined();
    const baseline = results.find((r) => r.resultsType === "baseline");
    expect(baseline.nodesValues["node_c"]).toEqual([50, 50, 50, 50, 50]);
  });

  it("calculates template-style self-reference plus multiple bare short names stored verbatim", async () => {
    const inbound = node("node_in", "100", { symbol: "inboundShipments", name: "Inbound" });
    const out = node("node_out", "25", { symbol: "rationsDistributed", name: "Out" });
    const stock = node("node_stock", "delay(suppliesStock, dt, 100) + inboundShipments - rationsDistributed", {
      symbol: "suppliesStock",
      name: "Supplies Stock"
    });

    const { results, error } = await runCalc(
      message([stock, inbound, out], { calculationType: "baseline" })
    );
    expect(error).toBeUndefined();
    const baseline = results.find((r) => r.resultsType === "baseline");
    expect(baseline.nodesValues["node_stock"]).toEqual([175, 250, 325, 400, 475]);
  });

  it("calculates when symbolFormula names a factor and sysFormula was saved empty", async () => {
    const a = node("node_a", "20", { symbol: "baseUnits", name: "Base Units" });
    const b = node("node_b", "", {
      symbol: "scaledUnits",
      name: "Scaled Units",
      symbolFormula: "baseUnits * 3"
    });

    const { results, error } = await runCalc(message([b, a], { calculationType: "baseline" }));
    expect(error).toBeUndefined();
    const baseline = results.find((r) => r.resultsType === "baseline");
    expect(baseline.nodesValues["node_b"]).toEqual([60, 60, 60, 60, 60]);
  });

  it("calculates delayed feedback loops written with bare short names without false circular dependency errors", async () => {
    const b = node("node_b", "a * 2", { symbol: "b", name: "B" });
    const a = node("node_a", "delay(b, dt, 10) + 1", { symbol: "a", name: "A" });

    const { results, error } = await runCalc(message([b, a], { calculationType: "baseline" }));
    expect(error).toBeUndefined();
    const baseline = results.find((r) => r.resultsType === "baseline");
    // Step 0: a = 10 + 1 = 11, b = 22
    // Step 1: a = 22 + 1 = 23, b = 46
    expect(baseline.nodesValues["node_a"]).toEqual([11, 23, 47, 95, 191]);
    expect(baseline.nodesValues["node_b"]).toEqual([22, 46, 94, 190, 382]);
  });

  it("derives blocking dependencies when $<id> nodes arrive in reverse order without blockingInfluencers", async () => {
    const downstream = node("node_down", "$node_up + 5", {
      symbol: "down",
      name: "Down",
      blockingInfluencers: []
    });
    const upstream = node("node_up", "10", {
      symbol: "up",
      name: "Up",
      blockingInfluencers: []
    });

    const { results, error } = await runCalc(
      message([downstream, upstream], { calculationType: "baseline" })
    );
    expect(error).toBeUndefined();
    const baseline = results.find((r) => r.resultsType === "baseline");
    expect(baseline.nodesValues["node_down"]).toEqual([15, 15, 15, 15, 15]);
  });

  it("detects direct self-cycle without delay() as a Circular dependency", async () => {
    const selfCycle = node("node_self", "selfFactor + 1", {
      symbol: "selfFactor",
      name: "Self Factor"
    });

    const { error } = await runCalc(message([selfCycle], { calculationType: "baseline" }));
    expect(error).toBeDefined();
    expect(error.errorType).toBe("Circular dependency detected");
  });

  it("calculates mixed $<id> + bare short name even when the short name also matches another factor's unit", async () => {
    const volunteers = node("node_vol", "10", {
      symbol: "volunteers",
      name: "Volunteers",
      unit: ""
    });
    const mealsPerVol = node("node_meals", "5", {
      symbol: "meals",
      name: "Meals Per Volunteer",
      unit: "meals"
    });
    const total = node("node_total", "$node_vol * meals", {
      symbol: "totalMeals",
      name: "Total Meals",
      unit: "meals",
      symbolFormula: "$node_vol * meals"
    });

    const { results, error } = await runCalc(
      message([volunteers, mealsPerVol, total], { calculationType: "baseline" })
    );
    expect(error).toBeUndefined();
    const baseline = results.find((r) => r.resultsType === "baseline");
    expect(baseline.nodesValues["node_total"]).toEqual([50, 50, 50, 50, 50]);
  });

  it("clones and reconciles PUBLIC_MODEL_TEMPLATES (community_healthcare_clinic) and runs calc engine to baseline", async () => {
    const clinicTpl = PUBLIC_MODEL_TEMPLATES.find((t) => t.id === "community_healthcare_clinic");
    expect(clinicTpl).toBeDefined();

    const rawNodes = clinicTpl.nodes.map((tplNode, idx) =>
      node(toFormulaSafeNodeId(`tpl_${idx}_${tplNode.symbol}`), "", {
        symbol: tplNode.symbol,
        name: tplNode.name,
        unit: "",
        symbolFormula: tplNode.formula || "",
        latestValue: tplNode.initialValue ?? 0
      })
    );

    const reconciled = reconcileModelFormulas(rawNodes, { recomputeClass: true });
    reconciled.forEach((n) => {
      expect(n.id).toMatch(/^[A-Za-z0-9_]+$/);
    });

    const { results, error } = await runCalc(
      message(reconciled, { calculationType: "baseline" })
    );
    expect(error).toBeUndefined();
    const baseline = results.find((r) => r.resultsType === "baseline");
    expect(baseline).toBeDefined();

    const bySymbol = Object.fromEntries(reconciled.map((n) => [n.symbol, n]));
    expect(baseline.nodesValues[bySymbol.mobileClinics.id][0]).toBe(4);
    expect(baseline.nodesValues[bySymbol.screeningsConducted.id][0]).toBe(1200);
    expect(baseline.nodesValues[bySymbol.earlyDetections.id][0]).toBeCloseTo(144, 5);
    expect(baseline.nodesValues[bySymbol.emergencyAdmissionsAvoided.id][0]).toBeCloseTo(50.4, 5);
    expect(baseline.nodesValues[bySymbol.healthyLifeYearsSaved.id][0]).toBeCloseTo(181.44, 5);
  });
});
