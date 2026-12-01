// @vitest-environment node
//
// Regression tests for resilient business unit handling in the calculation
// engine (todo481 / architectural decision M-4).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { create, all } from "mathjs";
import { createUnitRegistry } from "@/workers/calc/units";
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

async function baseline(nodes, overrides) {
  const run = await runCalc(message(nodes, overrides));
  expect(run.error).toBeUndefined();
  const [results] = run.results;
  expect(results.resultsType).toBe("baseline");
  return results;
}

const steps = n => Array(defaultParams.numTimeSteps + 1).fill(n);

describe("resilient business unit handling (todo481)", () => {
  it("runs baseline simulations for natural business units without Unit loading error", async () => {
    const r = await baseline([
      node("runs", "120", { unit: "runs/month" }),
      node("prs", "45", { unit: "PRs/month" }),
      node("points", "80", { unit: "points" }),
      node("tickets", "30", { unit: "tickets" }),
      node("widgets", "500", { unit: "widgets" }),
      node("cases", "15", { unit: "cases" }),
      node("customers", "200", { unit: "customers" }),
      node("sessions", "1500", { unit: "sessions" }),
      node("churn", "0.05", { unit: "churn_rate" })
    ]);

    expect(r.nodesValues.runs).toEqual(steps(120));
    expect(r.nodesValues.prs).toEqual(steps(45));
    expect(r.nodesValues.points).toEqual(steps(80));
    expect(r.nodesValues.tickets).toEqual(steps(30));
    expect(r.nodesValues.widgets).toEqual(steps(500));
    expect(r.nodesValues.cases).toEqual(steps(15));
    expect(r.nodesValues.customers).toEqual(steps(200));
    expect(r.nodesValues.sessions).toEqual(steps(1500));
    expect(r.nodesValues.churn).toEqual(steps(0.05));

    // Original display labels must be preserved intact
    expect(r.nodesUnit).toEqual({
      runs: "runs/month",
      prs: "PRs/month",
      points: "points",
      tickets: "tickets",
      widgets: "widgets",
      cases: "cases",
      customers: "customers",
      sessions: "sessions",
      churn: "churn_rate"
    });
  });

  it("computes downstream formulas and stocks across business units", async () => {
    const r = await baseline([
      node("runs", "100", { unit: "runs/month" }),
      node("scaledRuns", "$runs * 1.5", {
        unit: "runs/month",
        blockingInfluencers: ["runs"]
      }),
      node("prs", "20", { unit: "PRs/month" }),
      node("cumPrs", "delay($cumPrs, dt, 10) + $prs", {
        unit: "PRs/month",
        blockingInfluencers: ["prs"]
      }),
      node("tickets", "50", { unit: "tickets" }),
      node("resolvedTickets", "$tickets * 0.8", {
        unit: "tickets",
        blockingInfluencers: ["tickets"]
      }),
      node("ticketCost", "$tickets * 12 USD / tickets", {
        unit: "USD",
        blockingInfluencers: ["tickets"]
      }),
      node("widgetBacklog", "delay($widgetBacklog, dt, 100) + $widgets", {
        unit: "widgets",
        blockingInfluencers: ["widgets"]
      }),
      node("widgets", "25", { unit: "widgets" })
    ]);

    expect(r.nodesValues.runs).toEqual(steps(100));
    expect(r.nodesValues.scaledRuns).toEqual(steps(150));
    expect(r.nodesValues.cumPrs).toEqual([30, 50, 70, 90, 110]);
    expect(r.nodesValues.resolvedTickets).toEqual(steps(40));
    expect(r.nodesValues.ticketCost).toEqual(steps(600));
    expect(r.nodesValues.widgetBacklog).toEqual([125, 150, 175, 200, 225]);
    expect(r.nodesUnit.cumPrs).toBe("PRs/month");
    expect(r.nodesUnit.widgetBacklog).toBe("widgets");
  });

  it("handles latestValue and delay(..., best_guess) with composite and identifier business units", async () => {
    const r = await baseline([
      node("runs", "delay($runs, dt, best_guess) + 10 runs/month", {
        unit: "runs/month",
        latestValue: 50
      }),
      node("points", "delay($points, dt, best_guess)", {
        unit: "points",
        latestValue: 42
      })
    ]);

    expect(r.nodesValues.runs).toEqual([60, 70, 80, 90, 100]);
    expect(r.nodesValues.points).toEqual(steps(42));
    expect(r.nodesUnit.runs).toBe("runs/month");
    expect(r.nodesUnit.points).toBe("points");
  });

  it("handles order independence between base identifier and composite business units", async () => {
    // 'rate' uses 'runs/month' before 'total' defines 'runs'; both must resolve cleanly
    const r = await baseline([
      node("rate", "10", { unit: "runs/month" }),
      node("total", "$rate * 12 months", {
        unit: "runs",
        blockingInfluencers: ["rate"]
      })
    ]);

    expect(r.nodesValues.rate).toEqual(steps(10));
    expect(r.nodesValues.total).toEqual(steps(120));
    expect(r.nodesUnit.rate).toBe("runs/month");
    expect(r.nodesUnit.total).toBe("runs");
  });

  it("handles special characters and symbols in unit labels without breaking mathjs parsing or builtins", async () => {
    const r = await baseline([
      node("pct", "25", { unit: "%" }),
      node("apostrophe", "10", { unit: "partner's tickets" }),
      node("maxMetric", "max(5, 12)", { unit: "max" }),
      node("usesMax", "max($pct, 10)", {
        unit: "%",
        blockingInfluencers: ["pct"]
      })
    ]);

    expect(r.nodesValues.pct).toEqual(steps(25));
    expect(r.nodesValues.apostrophe).toEqual(steps(10));
    expect(r.nodesValues.maxMetric).toEqual(steps(12));
    expect(r.nodesValues.usesMax).toEqual(steps(25));
    expect(r.nodesUnit.pct).toBe("%");
    expect(r.nodesUnit.apostrophe).toBe("partner's tickets");
    expect(r.nodesUnit.maxMetric).toBe("max");
  });

  it("handles imported time series and situation overrides on factors with business units", async () => {
    const startS = Math.floor(FIXED_NOW.getTime() / 1000);
    const r = await baseline(
      [
        node("importedRuns", "0", {
          unit: "runs/month",
          timeSeries: [
            { timeS: startS, value: 80 },
            { timeS: startS + 4 * 365 * 86400, value: 160 }
          ]
        }),
        node("overridePrs", "10", { unit: "PRs/month" }),
        node("overrideTickets", "5", { unit: "tickets" })
      ],
      {
        situationBaselineValues: {
          overridePrs: 35,
          overrideTickets: 18
        }
      }
    );

    expect(r.nodesValues.importedRuns[0]).toBeCloseTo(80, 5);
    expect(r.nodesValues.overridePrs).toEqual(steps(35));
    expect(r.nodesValues.overrideTickets).toEqual(steps(18));
    expect(r.nodesUnit.importedRuns).toBe("runs/month");
    expect(r.nodesUnit.overridePrs).toBe("PRs/month");
    expect(r.nodesUnit.overrideTickets).toBe("tickets");
  });

  it("simulates actions impacting business-unit factors and preserves nodesUnit labels", async () => {
    const nodes = [
      node("avgCost", "50"),
      node("effort", "0"),
      node("spending", "0", { unit: "USD" }),
      node("runs", "100", { unit: "runs/month" }),
      node("tickets", "40", { unit: "tickets" }),
      node("orgBenefit", "$runs * 1 month * 2 USD / runs + $tickets * 5 USD / tickets", {
        unit: "USD",
        blockingInfluencers: ["runs", "tickets"]
      }),
      node("orgCost", "$spending + $effort * 50 USD", {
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
        id: "automate-ci",
        title: "Automate CI Pipeline",
        impacts: [
          {
            nodeId: "runs",
            operation: "+",
            operand: 50,
            durationType: "forever",
            impactType: "if_done"
          },
          {
            nodeId: "tickets",
            operation: "+",
            operand: 10,
            durationType: "forever",
            impactType: "if_done"
          }
        ],
        estEffortHrs: 4,
        effortCompletionPercentage: 0,
        estSpending: 100,
        outstandingSpending: 100,
        spentAmount: 0,
        effortCostPerHrType: "use_average",
        saveFullResults: true,
        saveResultsOnDevice: true
      }
    ];

    const run = await runCalc(
      message(nodes, { calculationType: "actions", roleNodes, actions })
    );
    expect(run.error).toBeUndefined();
    expect(run.results.map(r => r.resultsType)).toEqual(["baseline", "actions"]);

    const [baselineRes, actionsRes] = run.results;
    expect(baselineRes.nodesUnit.runs).toBe("runs/month");
    expect(baselineRes.nodesUnit.tickets).toBe("tickets");

    const [actionResult] = actionsRes.actionsResults;
    expect(actionResult.id).toBe("automate-ci");
    expect(actionResult.effectiveResultsNumbers.marginalOrgBenefitNpv).toBeGreaterThan(0);
    expect(actionResult.effectiveResultsNumbers.actionLeverage).toBeGreaterThan(0);
    // +50 runs/month * 1 month * 2 USD/run + 10 tickets * 5 USD/ticket = +150 USD at each of 5 steps
    expect(actionResult.effectiveResultsNumbers.marginalOrgBenefitNpv).toBeGreaterThan(600);
  });

  it("still detects genuine dimensional mismatches on physical and currency units", async () => {
    const run = await runCalc(
      message([
        node("distance", "10", { unit: "km" }),
        node("money", "$distance", {
          unit: "USD",
          blockingInfluencers: ["distance"]
        })
      ])
    );
    expect(run.error).toMatchObject({ errorType: "Unit mismatch" });
  });
});

describe("strict dimensional safety & composite unit algebra (todo522)", () => {
  it("decomposes composite business units into atomic dimensions rather than dimensionless fallback", () => {
    const math = create(all);
    math.createUnit("USD");
    const registry = createUnitRegistry(math, { strict: true });

    const runsPerMonth = registry.resolveExpectedUnit("runs/month");
    expect(runsPerMonth.units).toHaveLength(2);
    expect(runsPerMonth.units.map(u => `${u.unit.name}^${u.power}`)).toEqual([
      "runs^1",
      "month^-1"
    ]);

    const usdPerLead = registry.resolveExpectedUnit("USD/lead");
    expect(usdPerLead.units).toHaveLength(2);
    expect(usdPerLead.units.map(u => `${u.unit.name}^${u.power}`)).toEqual([
      "USD^1",
      "lead^-1"
    ]);

    const compoundRate = registry.resolveExpectedUnit("USD / (lead * month)");
    expect(compoundRate.units).toHaveLength(3);
    expect(compoundRate.units.map(u => `${u.unit.name}^${u.power}`)).toEqual([
      "USD^1",
      "lead^-1",
      "month^-1"
    ]);

    // Opaque / underscored / special / built-in-name labels still get distinct non-dimensionless dimensions
    for (const label of ["churn_rate", "partner's tickets", "max"]) {
      const dim = registry.resolveExpectedUnit(label);
      expect(dim.units.length).toBe(1);
    }

    // Empty string and percentage remain dimensionless
    expect(registry.resolveExpectedUnit("").units).toHaveLength(0);
    expect(registry.resolveExpectedUnit("%").units).toHaveLength(0);

    // Registration is idempotent
    expect(registry.registerUnitExpression("runs/month")).toBe(true);
    expect(registry.registerUnitExpression("runs/month")).toBe(true);
    expect(registry.resolveExpectedUnit("runs/month").equalBase(runsPerMonth)).toBe(true);
  });

  it("supports legacy fallback when strict mode is disabled", () => {
    const math = create(all);
    const legacy = createUnitRegistry(math, { strict: false });
    expect(legacy.resolveExpectedUnit("runs/month").units).toHaveLength(0);
    expect(legacy.resolveExpectedUnit("churn_rate").units).toHaveLength(0);
  });

  it("rejects incompatible dimensional addition (100 USD + 10 runs, 100 USD + 50 runs/month, churn_rate)", async () => {
    const run1 = await runCalc(
      message([
        node("budget", "100", { unit: "USD" }),
        node("ciRuns", "10", { unit: "runs" }),
        node("invalidSum", "$budget + $ciRuns", {
          unit: "USD",
          blockingInfluencers: ["budget", "ciRuns"]
        })
      ])
    );
    expect(run1.error).toMatchObject({
      errorType: "Unit mismatch",
      errorData: { nodeId: "invalidSum" }
    });

    const run2 = await runCalc(
      message([
        node("budget", "100", { unit: "USD" }),
        node("rate", "50", { unit: "runs/month" }),
        node("invalidCompositeSum", "$budget + $rate", {
          unit: "USD",
          blockingInfluencers: ["budget", "rate"]
        })
      ])
    );
    expect(run2.error).toMatchObject({
      errorType: "Unit mismatch",
      errorData: { nodeId: "invalidCompositeSum" }
    });

    const run3 = await runCalc(
      message([
        node("budget", "100", { unit: "USD" }),
        node("churn", "0.05", { unit: "churn_rate" }),
        node("invalidOpaqueSum", "$budget + $churn", {
          unit: "USD",
          blockingInfluencers: ["budget", "churn"]
        })
      ])
    );
    expect(run3.error).toMatchObject({
      errorType: "Unit mismatch",
      errorData: { nodeId: "invalidOpaqueSum" }
    });
  });

  it("rejects adding a bare scalar to a composite business unit or assigning uncancelled dimensions", async () => {
    const scalarAdd = await runCalc(
      message([
        node("runs", "delay($runs, dt, best_guess) + 10", {
          unit: "runs/month",
          latestValue: 50
        })
      ])
    );
    expect(scalarAdd.error).toMatchObject({
      errorType: "Unit mismatch",
      errorData: { nodeId: "runs" }
    });

    const uncancelled = await runCalc(
      message([
        node("runs", "100", { unit: "runs/month" }),
        node("badCost", "$runs * 2 USD", {
          unit: "USD",
          blockingInfluencers: ["runs"]
        })
      ])
    );
    expect(uncancelled.error).toMatchObject({
      errorType: "Unit mismatch",
      errorData: { nodeId: "badCost" }
    });
  });

  it("simplifies multiplicative dimension cancellation (10 leads * 50 USD/lead = 500 USD) regardless of node order", async () => {
    const forward = await baseline([
      node("leads", "10", { unit: "leads" }),
      node("cpl", "50", { unit: "USD/lead" }),
      node("totalCost", "$leads * $cpl", {
        unit: "USD",
        blockingInfluencers: ["leads", "cpl"]
      })
    ]);
    expect(forward.nodesValues.totalCost).toEqual(steps(500));
    expect(forward.nodesUnit.leads).toBe("leads");
    expect(forward.nodesUnit.cpl).toBe("USD/lead");
    expect(forward.nodesUnit.totalCost).toBe("USD");

    const reversed = await baseline([
      node("cpl", "50", { unit: "USD/lead" }),
      node("leads", "10", { unit: "leads" }),
      node("totalCost", "$leads * $cpl", {
        unit: "USD",
        blockingInfluencers: ["leads", "cpl"]
      })
    ]);
    expect(reversed.nodesValues.totalCost).toEqual(steps(500));

    const inlineRate = await baseline([
      node("leads", "10", { unit: "leads" }),
      node("totalCost", "$leads * 50 USD/lead", {
        unit: "USD",
        blockingInfluencers: ["leads"]
      })
    ]);
    expect(inlineRate.nodesValues.totalCost).toEqual(steps(500));
  });

  it("handles multi-factor cancellation, currency conversion, custom variables, dimensionless ratios, and underscore rates", async () => {
    const r = await baseline(
      [
        node("leads", "10", { unit: "leads" }),
        node("mrrPerLead", "25", { unit: "USD / (lead * month)" }),
        node("horizon", "6", { unit: "months" }),
        node("totalMrr", "$leads * $mrrPerLead * $horizon", {
          unit: "USD",
          blockingInfluencers: ["leads", "mrrPerLead", "horizon"]
        }),
        node("cplTwd", "1600", { unit: "TWD/lead" }),
        node("spendUsd", "$leads * $cplTwd", {
          unit: "USD",
          blockingInfluencers: ["leads", "cplTwd"]
        }),
        node("varSpend", "$leads * cplVar", {
          unit: "USD",
          blockingInfluencers: ["leads"]
        }),
        node("leadsB", "2", { unit: "leads" }),
        node("ratio", "$leads / $leadsB", {
          unit: "",
          blockingInfluencers: ["leads", "leadsB"]
        }),
        node("dau", "100", { unit: "active_users/day" }),
        node("monthlyActive", "$dau * 30 days", {
          unit: "active_users",
          blockingInfluencers: ["dau"]
        })
      ],
      {
        customVariables: [{ name: "cplVar", value: 50, unit: "USD/lead" }]
      }
    );

    r.nodesValues.totalMrr.forEach(v => expect(v).toBeCloseTo(1500, 9));
    r.nodesValues.spendUsd.forEach(v => expect(v).toBeCloseTo(500, 9));
    expect(r.nodesValues.varSpend).toEqual(steps(500));
    expect(r.nodesValues.ratio).toEqual(steps(5));
    expect(r.nodesValues.monthlyActive).toEqual(steps(3000));
    expect(r.nodesUnit.dau).toBe("active_users/day");
    expect(r.nodesUnit.monthlyActive).toBe("active_users");
  });
});
