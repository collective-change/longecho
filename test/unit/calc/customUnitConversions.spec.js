// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { create, all } from "mathjs";
import { createUnitRegistry } from "@/workers/calc/units";
import { createCalcEngine } from "@/workers/calc/engine";
import { runCalculation } from "@/workers/calc/strategies";
import {
  validateCustomUnitConversions,
  validateSingleConversionRule,
  formatConversionPreview,
  parseAliasesInput
} from "@/utils/customUnitConversions";
import { initFeatureFlags, resetFeatureFlags, FLAG_DEFINITIONS } from "@/utils/featureFlags";
import {
  node,
  message,
  runCalc,
  mockFirebaseModules,
  defaultParams,
  FIXED_NOW
} from "./harness.js";

let actionsInFirestore = [];
const fb = mockFirebaseModules(() => actionsInFirestore);
vi.mock("firebase/app", () => fb.app);
vi.mock("firebase/auth", () => fb.auth);
vi.mock("firebase/firestore", () => fb.firestore);

beforeEach(() => {
  actionsInFirestore = [];
  resetFeatureFlags();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIXED_NOW);
  for (const level of ["log", "table", "error", "warn"]) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

afterEach(() => {
  resetFeatureFlags();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function baseline(nodes, overrides) {
  const run = await runCalc(message(nodes, overrides));
  expect(run.error).toBeUndefined();
  const [results] = run.results;
  expect(results.resultsType).toBe("baseline");
  return results;
}

const steps = n => Array(defaultParams.numTimeSteps + 1).fill(n);

describe("Custom Unit Conversion Registry: validation, ordering & preview", () => {
  it("validates valid single, decimal/scientific, compound-target, and alias rules", () => {
    const res = validateCustomUnitConversions([
      { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] },
      { fromUnit: "FTE", toUnit: "workhours", ratio: 40, aliases: ["FTEs", "fte"] },
      { fromUnit: "microbox", toUnit: "count", ratio: 1e-6, aliases: [] },
      { fromUnit: "fteWeek", toUnit: "workhour / week", ratio: 40, aliases: ["fteWeeks"] }
    ]);

    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.ordered).toHaveLength(4);
    expect(parseAliasesInput(" boxes , bxs , boxes , ")).toEqual(["boxes", "bxs"]);
  });

  it("rejects non-positive, NaN, Infinity, or empty ratios", () => {
    for (const badRatio of [0, -1, -0.5, NaN, Infinity, "", null]) {
      const res = validateCustomUnitConversions([
        { fromUnit: "box", toUnit: "count", ratio: badRatio, aliases: ["boxes"] }
      ]);
      expect(res.valid).toBe(false);
      expect(res.errors.some(e => e.code === "ratio_invalid")).toBe(true);
    }
  });

  it("rejects invalid unit names, built-in/reserved names, duplicates, and alias collisions", () => {
    for (const badName of ["big_box", "1box", ""]) {
      const res = validateCustomUnitConversions([
        { fromUnit: badName, toUnit: "count", ratio: 12, aliases: [] }
      ]);
      expect(res.valid).toBe(false);
      expect(
        res.errors.some(e => e.code === "from_unit_invalid" || e.code === "from_unit_required")
      ).toBe(true);
    }

    for (const reserved of ["kg", "count", "min", "USD", "workhour", "delay"]) {
      const res = validateCustomUnitConversions(
        [{ fromUnit: reserved, toUnit: "count", ratio: 12, aliases: [] }],
        { extraKnownUnits: new Set(["USD"]) }
      );
      expect(res.valid).toBe(false);
      expect(res.errors.some(e => e.code === "from_unit_reserved")).toBe(true);
    }

    const dupRes = validateCustomUnitConversions([
      { fromUnit: "box", toUnit: "count", ratio: 12, aliases: [] },
      { fromUnit: "box", toUnit: "count", ratio: 24, aliases: [] }
    ]);
    expect(dupRes.valid).toBe(false);
    expect(dupRes.errors.some(e => e.code === "from_unit_duplicate")).toBe(true);

    const aliasColRes = validateCustomUnitConversions([
      { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["pack"] },
      { fromUnit: "crate", toUnit: "count", ratio: 24, aliases: ["pack"] }
    ]);
    expect(aliasColRes.valid).toBe(false);
    expect(aliasColRes.errors.some(e => e.code === "alias_collision")).toBe(true);
  });

  it("rejects self-cycles, 2-cycles, 3-cycles, alias-mediated cycles, and compound-target cycles", () => {
    // Self-cycle direct & via alias
    expect(
      validateCustomUnitConversions([{ fromUnit: "box", toUnit: "box", ratio: 1 }]).errors.some(
        e => e.code === "self_cycle"
      )
    ).toBe(true);
    expect(
      validateCustomUnitConversions([
        { fromUnit: "box", toUnit: "boxes", ratio: 1, aliases: ["boxes"] }
      ]).errors.some(e => e.code === "self_cycle")
    ).toBe(true);

    // 2-cycle
    const twoCycle = validateCustomUnitConversions([
      { fromUnit: "box", toUnit: "crate", ratio: 2 },
      { fromUnit: "crate", toUnit: "box", ratio: 0.5 }
    ]);
    expect(twoCycle.valid).toBe(false);
    expect(twoCycle.errors.some(e => e.code === "cycle_detected")).toBe(true);

    // 3-cycle with alias mediation
    const threeCycle = validateCustomUnitConversions([
      { fromUnit: "box", toUnit: "packs", ratio: 2, aliases: ["boxes"] },
      { fromUnit: "pack", toUnit: "crates", ratio: 3, aliases: ["packs"] },
      { fromUnit: "crate", toUnit: "boxes", ratio: 4, aliases: ["crates"] }
    ]);
    expect(threeCycle.valid).toBe(false);
    expect(threeCycle.errors.some(e => e.code === "cycle_detected")).toBe(true);

    // Compound-target cycle
    const compoundCycle = validateCustomUnitConversions([
      { fromUnit: "rateA", toUnit: "rateB / week", ratio: 2 },
      { fromUnit: "rateB", toUnit: "rateA * week", ratio: 0.5 }
    ]);
    expect(compoundCycle.valid).toBe(false);
    expect(compoundCycle.errors.some(e => e.code === "cycle_detected")).toBe(true);
  });

  it("topologically orders reverse-declared chains and validates single edits", () => {
    const res = validateCustomUnitConversions([
      { fromUnit: "pallet", toUnit: "boxes", ratio: 10, aliases: ["pallets"] },
      { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] }
    ]);
    expect(res.valid).toBe(true);
    expect(res.ordered.map(r => r.fromUnit)).toEqual(["box", "pallet"]);

    const editValid = validateSingleConversionRule(
      { fromUnit: "box", toUnit: "count", ratio: 24, aliases: ["boxes"] },
      res.normalized,
      { editingFromUnit: "box" }
    );
    expect(editValid.valid).toBe(true);
  });

  it("formats instant conversion previews with base, inverse, and sample cross-addition", () => {
    const preview = formatConversionPreview({
      fromUnit: "box",
      toUnit: "count",
      ratio: 12,
      aliases: ["boxes"]
    });
    expect(preview).toEqual({
      baseEquation: "1 box = 12 count",
      inverseEquation: "1 count = 0.0833333 box",
      sampleCrossAdd: "10 boxes + 24 count = 12 boxes (144 count)"
    });
    expect(formatConversionPreview({ fromUnit: "box", toUnit: "count", ratio: 0 })).toBeNull();
  });
});

describe("Custom Unit Conversion Registry in calcWorker (todo524)", () => {
  it("evaluates cross-unit node additions and outputs in either box or count", async () => {
    const customUnitConversions = [
      { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] }
    ];
    const r = await baseline(
      [
        node("boxQty", "10", { unit: "boxes" }),
        node("itemQty", "24", { unit: "count" }),
        node("totalBoxes", "$boxQty + $itemQty", {
          unit: "boxes",
          blockingInfluencers: ["boxQty", "itemQty"]
        }),
        node("totalCount", "$boxQty + $itemQty", {
          unit: "count",
          blockingInfluencers: ["boxQty", "itemQty"]
        })
      ],
      { customUnitConversions }
    );

    expect(r.nodesValues.totalBoxes).toEqual(steps(12));
    expect(r.nodesValues.totalCount).toEqual(steps(144));
    expect(r.nodesUnit.totalBoxes).toBe("boxes");
    expect(r.nodesUnit.totalCount).toBe("count");
  });

  it("evaluates inline cross-unit expressions (10 boxes + 24 count and 10 boxes + 24 counts)", async () => {
    const customUnitConversions = [
      { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] }
    ];
    const r = await baseline(
      [
        node("inlineBoxes", "10 boxes + 24 count", { unit: "boxes" }),
        node("inlineCount", "10 boxes + 24 count", { unit: "count" }),
        node("inlinePluralCounts", "10 boxes + 24 counts", { unit: "boxes" })
      ],
      { customUnitConversions }
    );

    expect(r.nodesValues.inlineBoxes).toEqual(steps(12));
    expect(r.nodesValues.inlineCount).toEqual(steps(144));
    expect(r.nodesValues.inlinePluralCounts).toEqual(steps(12));
  });

  it("supports 1 FTE = 40 workhours across aliases (FTE, FTEs, fte)", async () => {
    const customUnitConversions = [
      { fromUnit: "FTE", toUnit: "workhours", ratio: 40, aliases: ["FTEs", "fte"] }
    ];
    const r = await baseline(
      [
        node("staffFte", "2", { unit: "FTE" }),
        node("extraHours", "20", { unit: "workhours" }),
        node("totalFte", "$staffFte + $extraHours", {
          unit: "fte",
          blockingInfluencers: ["staffFte", "extraHours"]
        }),
        node("totalHours", "$staffFte + $extraHours", {
          unit: "workhours",
          blockingInfluencers: ["staffFte", "extraHours"]
        })
      ],
      { customUnitConversions }
    );

    expect(r.nodesValues.totalFte).toEqual(steps(2.5));
    expect(r.nodesValues.totalHours).toEqual(steps(100));
  });

  it("handles cross-unit multiplication and unit cancellation", async () => {
    const customUnitConversions = [
      { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] },
      { fromUnit: "FTE", toUnit: "workhours", ratio: 40, aliases: ["FTEs"] }
    ];
    const r = await baseline(
      [
        node("boxes", "10", { unit: "boxes" }),
        node("pricePerCount", "2", { unit: "USD/count" }),
        node("inventoryCost", "$boxes * $pricePerCount", {
          unit: "USD",
          blockingInfluencers: ["boxes", "pricePerCount"]
        }),
        node("team", "3", { unit: "FTEs" }),
        node("hourlyRate", "50", { unit: "USD/workhour" }),
        node("weeklyPayroll", "$team * $hourlyRate", {
          unit: "USD",
          blockingInfluencers: ["team", "hourlyRate"]
        })
      ],
      { customUnitConversions }
    );

    expect(r.nodesValues.inventoryCost).toEqual(steps(240));
    expect(r.nodesValues.weeklyPayroll).toEqual(steps(6000));
  });

  it("handles chained conversions declared in reverse order", async () => {
    const customUnitConversions = [
      { fromUnit: "pallet", toUnit: "boxes", ratio: 10, aliases: ["pallets"] },
      { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] }
    ];
    const r = await baseline(
      [
        node("p", "1", { unit: "pallet" }),
        node("b", "2", { unit: "boxes" }),
        node("c", "24", { unit: "count" }),
        node("totalInCount", "$p + $b + $c", {
          unit: "count",
          blockingInfluencers: ["p", "b", "c"]
        }),
        node("totalInBoxes", "$p + $b + $c", {
          unit: "boxes",
          blockingInfluencers: ["p", "b", "c"]
        })
      ],
      { customUnitConversions }
    );

    expect(r.nodesValues.totalInCount).toEqual(steps(168));
    expect(r.nodesValues.totalInBoxes).toEqual(steps(14));
  });

  it("supports brand-new non-built-in target units, compound targets, and dimensionless ratios", async () => {
    const customUnitConversions = [
      { fromUnit: "crate", toUnit: "bottles", ratio: 6, aliases: ["crates"] },
      { fromUnit: "fteWeek", toUnit: "workhour / week", ratio: 40, aliases: ["fteWeeks"] },
      { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] }
    ];
    const r = await baseline(
      [
        node("crates", "2", { unit: "crates" }),
        node("looseBottles", "6", { unit: "bottles" }),
        node("totalCrates", "$crates + $looseBottles", {
          unit: "crates",
          blockingInfluencers: ["crates", "looseBottles"]
        }),
        node("totalBottles", "$crates + $looseBottles", {
          unit: "bottles",
          blockingInfluencers: ["crates", "looseBottles"]
        }),
        node("capacity", "2", { unit: "fteWeek" }),
        node("duration", "3", { unit: "weeks" }),
        node("totalHours", "$capacity * $duration", {
          unit: "workhours",
          blockingInfluencers: ["capacity", "duration"]
        }),
        node("boxes", "10", { unit: "boxes" }),
        node("items", "5", { unit: "count" }),
        node("ratio", "$boxes / $items", {
          unit: "",
          blockingInfluencers: ["boxes", "items"]
        })
      ],
      { customUnitConversions }
    );

    expect(r.nodesValues.totalCrates).toEqual(steps(3));
    expect(r.nodesValues.totalBottles).toEqual(steps(18));
    r.nodesValues.totalHours.forEach(v => expect(v).toBeCloseTo(240, 9));
    expect(r.nodesValues.ratio).toEqual(steps(24));
  });

  it("integrates custom variables, delay(..., best_guess), and action simulations with custom units", async () => {
    const customUnitConversions = [
      { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] }
    ];
    const customVariables = [{ name: "batchSize", value: 5, unit: "boxes" }];

    const nodes = [
      node("avgCost", "10"),
      node("effort", "0"),
      node("spending", "0", { unit: "USD" }),
      node("shipments", "batchSize", { unit: "boxes" }),
      node("stock", "delay($stock, dt, best_guess) + $shipments", {
        unit: "count",
        latestValue: 120,
        blockingInfluencers: ["shipments"]
      }),
      node("orgBenefit", "$shipments * 2 USD / count", {
        unit: "USD",
        blockingInfluencers: ["shipments"]
      }),
      node("orgCost", "$spending + $effort * 10 USD", {
        unit: "USD",
        blockingInfluencers: ["spending", "effort"]
      }),
      node("worldBenefit", "0", { unit: "USD" }),
      node("worldCost", "0", { unit: "USD" })
    ];
    const roleNodes = {
      averageEffortCostPerHour: "avgCost",
      effort: "effort",
      spending: "spending",
      orgBenefit: "orgBenefit",
      orgCost: "orgCost",
      worldBenefit: "worldBenefit",
      worldCost: "worldCost"
    };
    const actions = [
      {
        id: "add-boxes",
        title: "Add 2 Boxes Per Step",
        impacts: [
          {
            nodeId: "shipments",
            operation: "+",
            operand: 2,
            durationType: "forever",
            impactType: "if_done"
          }
        ],
        estEffortHrs: 1,
        effortCompletionPercentage: 0,
        estSpending: 10,
        outstandingSpending: 10,
        spentAmount: 0,
        effortCostPerHrType: "use_average",
        saveFullResults: true,
        saveResultsOnDevice: true
      }
    ];

    const run = await runCalc(
      message(nodes, {
        calculationType: "actions",
        roleNodes,
        actions,
        customUnitConversions,
        customVariables
      })
    );
    expect(run.error).toBeUndefined();
    const [baselineRes, actionsRes] = run.results;
    expect(baselineRes.nodesValues.shipments).toEqual(steps(5));
    // stock starts at latestValue=120 count and adds 5 boxes (60 count) each step
    expect(baselineRes.nodesValues.stock).toEqual([180, 240, 300, 360, 420]);

    const [actRes] = actionsRes.actionsResults;
    // +2 boxes = +24 count * 2 USD/count = +48 USD per step across 5 steps
    expect(actRes.effectiveResultsNumbers.marginalOrgBenefitNpv).toBeGreaterThan(200);
  });

  it("rejects incompatible dimensions across unrelated custom unit families and preserves builtins", async () => {
    const customUnitConversions = [
      { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] },
      { fromUnit: "FTE", toUnit: "workhours", ratio: 40, aliases: ["FTEs"] }
    ];

    const mismatch = await runCalc(
      message(
        [
          node("b", "10", { unit: "boxes" }),
          node("f", "2", { unit: "FTE" }),
          node("bad", "$b + $f", {
            unit: "boxes",
            blockingInfluencers: ["b", "f"]
          })
        ],
        { customUnitConversions }
      )
    );
    expect(mismatch.error).toMatchObject({ errorType: "Unit mismatch" });

    // Built-in functions min(5, 10) and unit(5, "km") remain intact
    const builtins = await baseline(
      [
        node("mVal", "min(5, 10)"),
        node("dist", 'unit(5, "km")', { unit: "km" })
      ],
      { customUnitConversions }
    );
    expect(builtins.nodesValues.mVal).toEqual(steps(5));
    expect(builtins.nodesValues.dist).toEqual(steps(5));
  });

  it("rejects cyclic or non-positive definitions in calcWorker with Unit loading error", async () => {
    const cyclic = await runCalc(
      message([node("a", "1", { unit: "box" })], {
        customUnitConversions: [
          { fromUnit: "box", toUnit: "crate", ratio: 2 },
          { fromUnit: "crate", toUnit: "box", ratio: 0.5 }
        ]
      })
    );
    expect(cyclic.error).toMatchObject({ errorType: "Unit loading error" });

    const nonPositive = await runCalc(
      message([node("a", "1", { unit: "box" })], {
        customUnitConversions: [{ fromUnit: "box", toUnit: "count", ratio: 0 }]
      })
    );
    expect(nonPositive.error).toMatchObject({ errorType: "Unit loading error" });
  });

  it("supports data.model.customUnitConversions fallback, idempotency, and feature flag", async () => {
    const viaModel = await baseline(
      [node("sum", "10 boxes + 24 count", { unit: "boxes" })],
      {
        model: {
          customUnitConversions: [
            { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] }
          ]
        }
      }
    );
    expect(viaModel.nodesValues.sum).toEqual(steps(12));

    // Idempotency on unitRegistry
    const math = create(all);
    math.createUnit({ count: { baseName: "count", aliases: ["counts"] } });
    const registry = createUnitRegistry(math, { strict: true });
    const first = registry.registerCustomUnitConversions([
      { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] }
    ]);
    const second = registry.registerCustomUnitConversions([
      { fromUnit: "box", toUnit: "count", ratio: 24, aliases: ["boxes"] }
    ]);
    expect(first.valid).toBe(true);
    expect(second.valid).toBe(true);
    expect(math.unit(1, "boxes").toNumber("count")).toBe(24);

    // Feature flag off skips custom conversion registration cleanly
    initFeatureFlags({
      flags: {
        ...FLAG_DEFINITIONS,
        customUnitConversions: { enabled: false, default: false }
      }
    });
    const posted = [];
    const flaggedEngine = createCalcEngine({
      post: m => posted.push(m),
      prepareEnvironment: () => {},
      fetchActions: async () => [],
      openIdb: () => ({})
    });
    runCalculation(
      flaggedEngine,
      message(
        [
          node("b", "10", { unit: "boxes" }),
          node("c", "24", { unit: "count" }),
          node("sum", "$b + $c", {
            unit: "boxes",
            blockingInfluencers: ["b", "c"]
          })
        ],
        {
          customUnitConversions: [
            { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] }
          ]
        }
      )
    );
    const flaggedErr = posted.find(m => m && "errorType" in m);
    expect(flaggedErr).toMatchObject({ errorType: "Unit mismatch" });
  });
});
