// node --test lib/ai/draftLinter.test.js (npm --prefix functions test)
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  lintAndRepairDraft,
  detectAndRepairSelfReference,
  extractFormulaSymbols
} from "./draftLinter";
import { draftModelWithCreditProtection } from "./draftModel";
import { DraftReply } from "./schema";
import { initFeatureFlags, isFeatureEnabled, resetFeatureFlags } from "../utils/featureFlags";

const STARTER_EXISTING = [
  { symbol: "averageEffortCostPerHour", name: "Avg hourly cost", formula: "50", unit: "USD" },
  { symbol: "oneTimeEffort", name: "One-time effort", formula: "0", unit: "workhours" },
  { symbol: "oneTimeSpending", name: "One-time spending", formula: "0", unit: "USD" },
  { symbol: "costToOrganizationDuringInterval", name: "Org cost", formula: "0", unit: "USD" },
  { symbol: "costToWorldDuringInterval", name: "World cost", formula: "0", unit: "USD" },
  { symbol: "benefitToOrganizationDuringInterval", name: "Org benefit", formula: "0", unit: "USD" },
  { symbol: "benefitToWorldDuringInterval", name: "World benefit", formula: "0", unit: "USD" }
];

function makeDraft(overrides: Partial<DraftReply> = {}): DraftReply {
  return {
    kind: "draft",
    message: "Draft ready.",
    questions: [],
    summary: "Model summary.",
    groups: ["Core"],
    factors: [],
    changesToExisting: [],
    ...overrides
  };
}

test("1. Self-referential cycle without delay() is detected and wrapped safely", () => {
  const res = detectAndRepairSelfReference("Growth", "max(0, baseGrowth - rate * Growth)");
  assert.equal(res.hasSelfReference, true);
  assert.equal(res.undelayedCount, 1);
  assert.equal(res.repairedFormula, "max(0, baseGrowth - rate * delay(Growth, dt, 0))");
  assert.match(res.suggestion || "", /delay\(Growth, dt, 0\)/);
});

test("1b. Mixed delayed + undelayed self-reference reuses existing delay initial value", () => {
  const res = detectAndRepairSelfReference(
    "activeUsers",
    "delay(activeUsers, dt, 100) + newUsers - churnRate * activeUsers"
  );
  assert.equal(res.hasSelfReference, true);
  assert.equal(
    res.repairedFormula,
    "delay(activeUsers, dt, 100) + newUsers - churnRate * delay(activeUsers, dt, 100)"
  );
});

test("1c. Self-reference in delay() 3rd initial-value arg resolves to numeric literal without nested delay()", () => {
  const res = detectAndRepairSelfReference("Growth", "delay(Growth, dt, Growth) + 10");
  assert.equal(res.hasSelfReference, true);
  assert.equal(res.undelayedCount, 1);
  assert.equal(res.repairedFormula, "delay(Growth, dt, 0) + 10");
});

test("2. Phantom undefined symbols are extracted, caught, and stubbed with safe defaults", () => {
  const extracted = extractFormulaSymbols(
    "max(0, delay(users, dt, best_guess) + initialUsers - churnRate * users) + oneTimeEffort / (1 workhour)"
  );
  assert.ok(extracted.includes("users"));
  assert.ok(extracted.includes("initialUsers"));
  assert.ok(extracted.includes("churnRate"));
  assert.ok(!extracted.includes("max"));
  assert.ok(!extracted.includes("delay"));
  assert.ok(!extracted.includes("dt"));
  assert.ok(!extracted.includes("best_guess"));
  assert.ok(!extracted.includes("workhour"));

  const draft = makeDraft({
    factors: [
      {
        name: "Users",
        symbol: "users",
        formula: "delay(users, dt, 50) + initialUsers / scaleDivisor - churnRate * delay(users, dt, 50)",
        unit: "",
        group: "Core",
        explanation: "Active user stock",
        isEstimate: false,
        estimateReasoning: "",
        isHourlyCost: false
      }
    ]
  });

  const linted = lintAndRepairDraft(draft, STARTER_EXISTING, { orgCurrency: "USD" });
  assert.equal(linted.repaired, true);
  const bySym = new Map(linted.draft.factors.map((f) => [f.symbol, f]));
  assert.equal(bySym.get("churnRate")?.formula, "0.05");
  assert.equal(bySym.get("scaleDivisor")?.formula, "1");
  assert.equal(bySym.get("initialUsers")?.formula, "0");
  assert.equal(bySym.get("churnRate")?.isEstimate, true);
});

test("2b. Phantom symbol inside delay() 3rd arg is replaced with 0 rather than leaving an unlinked stub", () => {
  const draft = makeDraft({
    factors: [
      {
        name: "Users",
        symbol: "users",
        formula: "delay(users, dt, initialUsers) + 10",
        unit: "",
        group: "Core",
        explanation: "Users",
        isEstimate: false,
        estimateReasoning: "",
        isHourlyCost: false
      }
    ]
  });
  const linted = lintAndRepairDraft(draft, STARTER_EXISTING, { orgCurrency: "USD" });
  assert.equal(linted.draft.factors.find((f) => f.symbol === "users")?.formula, "delay(users, dt, 0) + 10");
  assert.equal(linted.draft.factors.some((f) => f.symbol === "initialUsers"), false);
  assert.ok(linted.issues.some((i) => i.code === "PHANTOM_SYMBOL" && i.symbol === "initialUsers"));
});

test("3. Empty changesToExisting with revenue and cost nodes wires maximal sinks to org role factors", () => {
  const draft = makeDraft({
    factors: [
      {
        name: "Subscription revenue",
        symbol: "subscriptionRevenue",
        formula: "4000",
        unit: "USD",
        group: "Finance",
        explanation: "Recurring revenue",
        isEstimate: true,
        estimateReasoning: "Est",
        isHourlyCost: false
      },
      {
        name: "Total revenue",
        symbol: "totalRevenue",
        formula: "subscriptionRevenue + 1000 * (1 USD)",
        unit: "USD",
        group: "Finance",
        explanation: "All revenue",
        isEstimate: false,
        estimateReasoning: "",
        isHourlyCost: false
      },
      {
        name: "Cloud costs",
        symbol: "cloudCosts",
        formula: "1200",
        unit: "USD",
        group: "Finance",
        explanation: "Cloud hosting",
        isEstimate: true,
        estimateReasoning: "Est",
        isHourlyCost: false
      },
      {
        name: "Total operating costs",
        symbol: "totalOperatingCosts",
        formula: "cloudCosts + 8000 * (1 USD)",
        unit: "USD",
        group: "Finance",
        explanation: "All operating costs",
        isEstimate: false,
        estimateReasoning: "",
        isHourlyCost: false
      },
      {
        name: "Net profit",
        symbol: "netProfit",
        formula: "totalRevenue - totalOperatingCosts",
        unit: "USD",
        group: "Finance",
        explanation: "Profit",
        isEstimate: false,
        estimateReasoning: "",
        isHourlyCost: false
      }
    ],
    changesToExisting: []
  });

  const linted = lintAndRepairDraft(draft, STARTER_EXISTING, { orgCurrency: "USD" });
  assert.equal(linted.repaired, true);

  const benefit = linted.draft.changesToExisting.find(
    (c) => c.symbol === "benefitToOrganizationDuringInterval"
  );
  const cost = linted.draft.changesToExisting.find(
    (c) => c.symbol === "costToOrganizationDuringInterval"
  );

  assert.equal(benefit?.newFormula, "totalRevenue");
  assert.equal(
    cost?.newFormula,
    "totalOperatingCosts + oneTimeSpending + oneTimeEffort / (1 workhour) * averageEffortCostPerHour"
  );
});

test("4. Linter is idempotent and passes through questions replies untouched", () => {
  const broken = makeDraft({
    factors: [
      {
        name: "Growth",
        symbol: "Growth",
        formula: "max(0, 20 - churnRate * Growth)",
        unit: "",
        group: "Growth",
        explanation: "Growth",
        isEstimate: false,
        estimateReasoning: "",
        isHourlyCost: false
      },
      {
        name: "Monthly revenue",
        symbol: "monthlyRevenue",
        formula: "Growth * 50 * (1 USD)",
        unit: "USD",
        group: "Finance",
        explanation: "Revenue",
        isEstimate: false,
        estimateReasoning: "",
        isHourlyCost: false
      }
    ],
    changesToExisting: []
  });

  const pass1 = lintAndRepairDraft(broken, STARTER_EXISTING, { orgCurrency: "USD" });
  assert.equal(pass1.repaired, true);

  const pass2 = lintAndRepairDraft(pass1.draft, STARTER_EXISTING, { orgCurrency: "USD" });
  assert.equal(pass2.repaired, false);
  assert.deepEqual(pass2.issues, []);
  assert.deepEqual(pass2.repairs, []);
  assert.deepEqual(pass2.draft, pass1.draft);

  const questionsReply: DraftReply = {
    kind: "questions",
    message: "A few questions",
    questions: [{ question: "What limits growth?", why: "Need balancing loop" }],
    summary: "",
    groups: [],
    factors: [],
    changesToExisting: []
  };
  const qRes = lintAndRepairDraft(questionsReply, STARTER_EXISTING);
  assert.equal(qRes.repaired, false);
  assert.deepEqual(qRes.draft, questionsReply);
});

test("5. aiDraftLinter feature flag defaults to enabled and autoRepair:false blocks with suggestions", () => {
  resetFeatureFlags();
  assert.equal(isFeatureEnabled("aiDraftLinter", { orgId: "org-1" }, false), true);
  initFeatureFlags({ flags: { aiDraftLinter: { enabled: false, default: false } } });
  assert.equal(isFeatureEnabled("aiDraftLinter", { orgId: "org-1" }, true), false);
  resetFeatureFlags();

  const broken = makeDraft({
    factors: [
      {
        name: "Growth",
        symbol: "Growth",
        formula: "max(0, 20 - churnRate * Growth)",
        unit: "",
        group: "Growth",
        explanation: "Growth",
        isEstimate: false,
        estimateReasoning: "",
        isHourlyCost: false
      }
    ]
  });
  const lintOnly = lintAndRepairDraft(broken, STARTER_EXISTING, { autoRepair: false });
  assert.equal(lintOnly.repaired, false);
  assert.ok(lintOnly.blockingProblems.some((p) => p.includes("delay(Growth, dt, 0)")));
  assert.ok(lintOnly.blockingProblems.some((p) => p.includes("churnRate")));
});

test("6. draftModelWithCreditProtection lints and repairs all 3 failure modes before returning draft", async () => {
  resetFeatureFlags();
  const brokenDraft = makeDraft({
    factors: [
      {
        name: "Growth",
        symbol: "Growth",
        formula: "max(0, 10 - churnRate * Growth)",
        unit: "",
        group: "Growth",
        explanation: "Monthly growth",
        isEstimate: false,
        estimateReasoning: "",
        isHourlyCost: false
      },
      {
        name: "Monthly revenue",
        symbol: "monthlyRevenue",
        formula: "Growth * 99 * (1 USD)",
        unit: "USD",
        group: "Finance",
        explanation: "Monthly recurring revenue",
        isEstimate: false,
        estimateReasoning: "",
        isHourlyCost: false
      },
      {
        name: "Operating costs",
        symbol: "operatingCosts",
        formula: "4000",
        unit: "USD",
        group: "Finance",
        explanation: "Monthly operating costs",
        isEstimate: true,
        estimateReasoning: "Estimated",
        isHourlyCost: false
      }
    ],
    changesToExisting: []
  });

  const result = await draftModelWithCreditProtection({
    db: {} as never,
    uid: "user-1",
    orgId: "org-1",
    auth: { token: { email_verified: true } },
    useSystemFallback: false,
    turns: [{ role: "user", text: "Draft Longecho model" }],
    mustDraft: true,
    existingFactors: STARTER_EXISTING,
    orgCurrency: "USD",
    adapter: {
      draft: async () => ({
        reply: brokenDraft,
        usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 }
      })
    }
  });

  assert.equal(result.lintResult?.repaired, true);
  const repairCodes = result.lintResult?.repairs.map((r) => r.code) || [];
  assert.ok(repairCodes.includes("SELF_REFERENCE_WRAPPED"));
  assert.ok(repairCodes.includes("PHANTOM_SYMBOL_STUBBED"));
  assert.ok(repairCodes.includes("ROLE_FACTOR_WIRED"));

  const growthFactor = result.reply.factors.find((f) => f.symbol === "Growth");
  assert.equal(growthFactor?.formula, "max(0, 10 - churnRate * delay(Growth, dt, 0))");
  assert.ok(result.reply.factors.some((f) => f.symbol === "churnRate"));
  assert.ok(result.reply.changesToExisting.some((c) => c.symbol === "benefitToOrganizationDuringInterval"));
  assert.ok(result.reply.changesToExisting.some((c) => c.symbol === "costToOrganizationDuringInterval"));
});
