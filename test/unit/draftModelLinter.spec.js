// Unit tests for todo506: In-App AI Draft Linter & Auto-Repair.
// Verifies detection, deterministic auto-repair, idempotency, real calc-worker
// execution, and DraftModelDialog UI pre-view repair across all 3 failure modes:
//   1. Self-referential cycles without delay()
//   2. Phantom undefined symbols
//   3. Disconnected organization role factors

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import enUs from "@/i18n/en-us";
import zhTw from "@/i18n/zh-tw";
import {
  compileDraftNodes,
  compileModelDraft,
  lintModelDraft,
  repairModelDraft,
  detectAndRepairSelfReference,
  extractFormulaSymbols,
  roleNodesOf
} from "@/utils/util-model-draft";
import { message, runCalc, FIXED_NOW } from "./calc/harness.js";
import DraftModelDialog from "@/components/Model/Modals/DraftModelDialog.vue";
import { useModelStore } from "@/store/store-model";
import { useAdHocDocsStore } from "@/store/store-adHocDocs";

vi.mock("firebase/app", async () => {
  const { mockFirebaseModules } = await import("./calc/harness.js");
  return mockFirebaseModules(() => []).app;
});
vi.mock("firebase/auth", async () => {
  const { mockFirebaseModules } = await import("./calc/harness.js");
  return mockFirebaseModules(() => []).auth;
});
vi.mock("firebase/firestore", async () => {
  const { mockFirebaseModules } = await import("./calc/harness.js");
  const fb = mockFirebaseModules(() => []);
  return {
    ...fb.firestore,
    doc: vi.fn(),
    getDoc: vi.fn(async () => ({
      exists: () => true,
      data: () => ({ provider: "anthropic", model: "claude-sonnet-4-6" })
    }))
  };
});
vi.mock("@/boot/firebase", () => ({
  firebaseDb: {}
}));

const mockRequestDraft = vi.fn();
const mockWriteDraft = vi.fn();
const mockTrialCalculate = vi.fn();

vi.mock("@/utils/util-aiDraft", async () => {
  const actual = await vi.importActual("@/utils/util-aiDraft");
  return {
    ...actual,
    requestDraft: (...args) => mockRequestDraft(...args),
    writeDraft: (...args) => mockWriteDraft(...args)
  };
});

vi.mock("@/utils/util-trialCalc", () => ({
  trialCalculate: (...args) => mockTrialCalculate(...args)
}));

function starterModel(currency = "USD") {
  return compileDraftNodes(
    {
      factors: [
        { symbol: "averageEffortCostPerHour", name: "Avg hourly cost", formula: "50", unit: currency },
        { symbol: "oneTimeEffort", name: "One-time effort", formula: "0", unit: "workhours" },
        { symbol: "oneTimeSpending", name: "One-time spending", formula: "0", unit: currency },
        { symbol: "costToOrganizationDuringInterval", name: "Org cost", formula: "0", unit: currency },
        { symbol: "costToWorldDuringInterval", name: "World cost", formula: "0", unit: currency },
        { symbol: "benefitToOrganizationDuringInterval", name: "Org benefit", formula: "0", unit: currency },
        { symbol: "benefitToWorldDuringInterval", name: "World benefit", formula: "0", unit: currency }
      ]
    },
    symbol => "old_" + symbol
  );
}

function applyCompiledToNodes(existing, compiled) {
  return [
    ...existing.map(n => {
      const u = compiled.updates.find(x => x.id === n.id);
      return u ? { ...n, ...u.fields } : n;
    }),
    ...compiled.creates
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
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

describe("todo506: AI Draft Linter & Auto-Repair", () => {
  describe("1. Self-referential cycles without delay()", () => {
    it("detects and wraps undelayed self-references like Growth = max(0, baseGrowth - rate * Growth)", () => {
      const analysis = detectAndRepairSelfReference("Growth", "max(0, baseGrowth - rate * Growth)");
      expect(analysis.hasSelfReference).toBe(true);
      expect(analysis.undelayedCount).toBe(1);
      expect(analysis.repairedFormula).toBe("max(0, baseGrowth - rate * delay(Growth, dt, 0))");
      expect(analysis.suggestion).toContain("delay(Growth, dt, 0)");
    });

    it("reuses existing delay() initial value when a formula mixes delayed and bare self-references", () => {
      const analysis = detectAndRepairSelfReference(
        "activeUsers",
        "delay(activeUsers, dt, 100) + newUsers - churnRate * activeUsers"
      );
      expect(analysis.hasSelfReference).toBe(true);
      expect(analysis.undelayedCount).toBe(1);
      expect(analysis.repairedFormula).toBe(
        "delay(activeUsers, dt, 100) + newUsers - churnRate * delay(activeUsers, dt, 100)"
      );
    });

    it("does not flag a properly delayed stock formula", () => {
      const analysis = detectAndRepairSelfReference(
        "activeUsers",
        "delay(activeUsers, dt, 100) + newUsers - churnRate * delay(activeUsers, dt, 100)"
      );
      expect(analysis.hasSelfReference).toBe(false);
      expect(analysis.undelayedCount).toBe(0);
    });

    it("blocks self-referential cyclic formulas with a clear UI suggestion when autoRepair is false or in compileModelDraft", () => {
      const existing = starterModel();
      const draft = {
        kind: "draft",
        factors: [
          { symbol: "baseGrowth", name: "Base growth", formula: "50", unit: "" },
          { symbol: "rate", name: "Damping rate", formula: "0.1", unit: "" },
          { symbol: "Growth", name: "Monthly growth", formula: "max(0, baseGrowth - rate * Growth)", unit: "" }
        ],
        changesToExisting: []
      };

      const lintOnly = lintModelDraft(draft, existing, { autoRepair: false });
      expect(lintOnly.repaired).toBe(false);
      expect(lintOnly.issues.some(i => i.code === "SELF_REFERENCE_WITHOUT_DELAY")).toBe(true);
      expect(lintOnly.blockingProblems.some(p => p.includes("delay(Growth, dt, 0)"))).toBe(true);

      // Direct compileModelDraft without autoRepair also blocks with clear suggestion
      const compiled = compileModelDraft(draft, existing, s => "new_" + s);
      expect(compiled.creates).toEqual([]);
      expect(compiled.problems.some(p => p.includes("Growth") && p.includes("delay(Growth, dt, 0)"))).toBe(true);
    });

    it("auto-repairs self-referential cycle so the real calculation worker runs with zero errors", async () => {
      const existing = starterModel();
      const draft = {
        kind: "draft",
        factors: [
          { symbol: "baseGrowth", name: "Base growth", formula: "50", unit: "" },
          { symbol: "rate", name: "Damping rate", formula: "0.1", unit: "" },
          { symbol: "Growth", name: "Monthly growth", formula: "max(0, baseGrowth - rate * Growth)", unit: "" }
        ],
        changesToExisting: []
      };

      const compiled = compileModelDraft(draft, existing, s => "new_" + s, { autoRepair: true });
      expect(compiled.problems).toEqual([]);
      expect(compiled.lintResult.repaired).toBe(true);
      expect(compiled.creates.find(n => n.symbol === "Growth").symbolFormula).toBe(
        "max(0, baseGrowth - rate * delay(Growth, dt, 0))"
      );

      const nodes = applyCompiledToNodes(existing, compiled);
      const run = await runCalc(message(nodes, { roleNodes: roleNodesOf(nodes) }));
      expect(run.error).toBeUndefined();
      // t=0: max(0, 50 - 0.1 * 0) = 50; t=1: max(0, 50 - 0.1 * 50) = 45
      expect(run.results[0].nodesValues.new_Growth[0]).toBeCloseTo(50, 5);
      expect(run.results[0].nodesValues.new_Growth[1]).toBeCloseTo(45, 5);
    });

    it("repairs self-reference inside delay() 3rd initial-value argument to numeric literal without nesting delay()", async () => {
      const analysis = detectAndRepairSelfReference("Growth", "delay(Growth, dt, Growth) + 10");
      expect(analysis.hasSelfReference).toBe(true);
      expect(analysis.undelayedCount).toBe(1);
      expect(analysis.repairedFormula).toBe("delay(Growth, dt, 0) + 10");

      const existing = starterModel();
      const draft = {
        kind: "draft",
        factors: [
          { symbol: "Growth", name: "Growth", formula: "delay(Growth, dt, Growth) + 10", unit: "" }
        ],
        changesToExisting: []
      };
      const compiled = compileModelDraft(draft, existing, s => "new_" + s, { autoRepair: true });
      expect(compiled.problems).toEqual([]);
      expect(compiled.creates.find(n => n.symbol === "Growth").symbolFormula).toBe("delay(Growth, dt, 0) + 10");

      const nodes = applyCompiledToNodes(existing, compiled);
      const run = await runCalc(message(nodes, { roleNodes: roleNodesOf(nodes) }));
      expect(run.error).toBeUndefined();
      expect(run.results[0].nodesValues.new_Growth[0]).toBe(10);
      expect(run.results[0].nodesValues.new_Growth[1]).toBe(20);
    });
  });

  describe("2. Phantom undefined symbols", () => {
    it("extracts identifier tokens accurately while ignoring builtins, function names, and unit literals", () => {
      const syms = extractFormulaSymbols(
        "max(0, delay(activeUsers, dt, best_guess) + initialUsers - churnRate * activeUsers) + oneTimeEffort / (1 workhour) * averageEffortCostPerHour",
        { orgCurrency: "USD" }
      );
      expect(syms).toEqual(
        expect.arrayContaining(["activeUsers", "initialUsers", "churnRate", "oneTimeEffort", "averageEffortCostPerHour"])
      );
      expect(syms).not.toContain("max");
      expect(syms).not.toContain("delay");
      expect(syms).not.toContain("dt");
      expect(syms).not.toContain("best_guess");
      expect(syms).not.toContain("workhour");
    });

    it("catches phantom symbols (churnRate, initialUsers, divisor, currency cost) and stubs safe constants", async () => {
      const existing = starterModel("USD");
      const draft = {
        kind: "draft",
        groups: ["Growth", "Finance"],
        factors: [
          {
            symbol: "activeUsers",
            name: "Active users",
            formula: "delay(activeUsers, dt, 100) + initialUsers / rampDivisor - churnRate * delay(activeUsers, dt, 100)",
            unit: "",
            group: "Growth"
          },
          {
            symbol: "totalCosts",
            name: "Total costs",
            formula: "serverCosts + extraOverhead",
            unit: "USD",
            group: "Finance"
          },
          {
            symbol: "serverCosts",
            name: "Server costs",
            formula: "1000",
            unit: "USD",
            group: "Finance"
          }
        ],
        changesToExisting: []
      };

      const result = repairModelDraft(draft, existing, { orgCurrency: "USD" });
      expect(result.repaired).toBe(true);

      const phantomIssues = result.issues.filter(i => i.code === "PHANTOM_SYMBOL");
      expect(phantomIssues.map(i => i.symbol)).toEqual(
        expect.arrayContaining(["initialUsers", "rampDivisor", "churnRate", "extraOverhead"])
      );

      const stubbedBySym = new Map(result.draft.factors.map(f => [f.symbol, f]));
      expect(stubbedBySym.get("churnRate").formula).toBe("0.05");
      expect(stubbedBySym.get("churnRate").isEstimate).toBe(true);
      expect(stubbedBySym.get("rampDivisor").formula).toBe("1"); // safe non-zero divisor
      expect(stubbedBySym.get("initialUsers").formula).toBe("0");
      expect(stubbedBySym.get("extraOverhead").unit).toBe("USD"); // inferred from additive sibling serverCosts

      // Must calculate cleanly in real calc worker (zero NaN / zero unit mismatch / zero undefined symbol)
      const compiled = compileModelDraft(result.draft, existing, s => "new_" + s);
      expect(compiled.problems).toEqual([]);
      const nodes = applyCompiledToNodes(existing, compiled);
      const run = await runCalc(message(nodes, { roleNodes: roleNodesOf(nodes) }));
      expect(run.error).toBeUndefined();
      expect(run.results[0].nodesValues.new_activeUsers[0]).toBeCloseTo(95, 5);
      expect(run.results[0].nodesValues.new_totalCosts[0]).toBe(1000);
    });

    it("catches phantom symbol used as delay() 3rd initial-value argument and replaces with 0 so engine.js does not crash", async () => {
      const existing = starterModel("USD");
      const draft = {
        kind: "draft",
        groups: ["Growth"],
        factors: [
          {
            symbol: "activeUsers",
            name: "Active users",
            formula: "delay(activeUsers, dt, initialUsers) + 20",
            unit: "",
            group: "Growth"
          }
        ],
        changesToExisting: []
      };

      const result = repairModelDraft(draft, existing, { orgCurrency: "USD" });
      expect(result.issues.some(i => i.code === "PHANTOM_SYMBOL" && i.symbol === "initialUsers")).toBe(true);
      expect(result.draft.factors.find(f => f.symbol === "activeUsers").formula).toBe(
        "delay(activeUsers, dt, 0) + 20"
      );
      // Should not leave an orphaned unlinked stub when initialUsers was only inside delay()'s 3rd arg
      expect(result.draft.factors.some(f => f.symbol === "initialUsers")).toBe(false);

      const compiled = compileModelDraft(result.draft, existing, s => "new_" + s);
      expect(compiled.problems).toEqual([]);
      const nodes = applyCompiledToNodes(existing, compiled);
      const run = await runCalc(message(nodes, { roleNodes: roleNodesOf(nodes) }));
      expect(run.error).toBeUndefined();
      expect(run.results[0].nodesValues.new_activeUsers[0]).toBe(20);
      expect(run.results[0].nodesValues.new_activeUsers[1]).toBe(40);
    });
  });

  describe("3. Disconnected organization role factors", () => {
    it("wires maximal revenue and cost sinks into benefitToOrganizationDuringInterval and costToOrganizationDuringInterval without double counting", async () => {
      const existing = starterModel("USD");
      const draft = {
        kind: "draft",
        groups: ["Revenue", "Costs"],
        factors: [
          { symbol: "activeCustomers", name: "Active customers", formula: "50", unit: "", group: "Revenue" },
          { symbol: "pricePerSeat", name: "Price per seat", formula: "99", unit: "USD", group: "Revenue" },
          { symbol: "subscriptionRevenue", name: "Subscription revenue", formula: "activeCustomers * pricePerSeat", unit: "USD", group: "Revenue" },
          { symbol: "consultingRevenue", name: "Consulting revenue", formula: "2000", unit: "USD", group: "Revenue" },
          { symbol: "totalMonthlyRevenue", name: "Total monthly revenue", formula: "subscriptionRevenue + consultingRevenue", unit: "USD", group: "Revenue" },
          { symbol: "serverCostPerCustomer", name: "Server cost per customer", formula: "5", unit: "USD", group: "Costs" },
          { symbol: "cloudCosts", name: "Cloud costs", formula: "activeCustomers * serverCostPerCustomer", unit: "USD", group: "Costs" },
          { symbol: "teamSalaries", name: "Team salaries", formula: "12000", unit: "USD", group: "Costs" },
          { symbol: "totalOperatingCosts", name: "Total operating costs", formula: "cloudCosts + teamSalaries", unit: "USD", group: "Costs" },
          { symbol: "engineerHourlyCost", name: "Engineer hourly cost", formula: "120", unit: "USD", group: "Costs", isHourlyCost: true },
          { symbol: "monthlyProfit", name: "Monthly profit", formula: "totalMonthlyRevenue - totalOperatingCosts", unit: "USD", group: "Revenue" }
        ],
        changesToExisting: []
      };

      const result = repairModelDraft(draft, existing, { orgCurrency: "USD" });
      expect(result.repaired).toBe(true);

      const benefitChange = result.draft.changesToExisting.find(
        c => c.symbol === "benefitToOrganizationDuringInterval"
      );
      const costChange = result.draft.changesToExisting.find(
        c => c.symbol === "costToOrganizationDuringInterval"
      );

      // Maximal sinks only: totalMonthlyRevenue (not subscriptionRevenue/consultingRevenue/pricePerSeat/monthlyProfit)
      expect(benefitChange).toBeDefined();
      expect(benefitChange.newFormula).toBe("totalMonthlyRevenue");

      // Maximal sinks only: totalOperatingCosts (not cloudCosts/teamSalaries/serverCostPerCustomer/engineerHourlyCost)
      // plus standard oneTimeSpending & oneTimeEffort direct action cost terms
      expect(costChange).toBeDefined();
      expect(costChange.newFormula).toBe(
        "totalOperatingCosts + oneTimeSpending + oneTimeEffort / (1 workhour) * averageEffortCostPerHour"
      );

      // Verify end-to-end calculation produces exact non-zero org benefit and org cost
      const compiled = compileModelDraft(result.draft, existing, s => "new_" + s);
      expect(compiled.problems).toEqual([]);
      const nodes = applyCompiledToNodes(existing, compiled);
      const run = await runCalc(message(nodes, { roleNodes: roleNodesOf(nodes) }));
      expect(run.error).toBeUndefined();
      // 50 * 99 + 2000 = 6950
      expect(run.results[0].nodesValues.old_benefitToOrganizationDuringInterval[0]).toBe(6950);
      // 50 * 5 + 12000 = 12250
      expect(run.results[0].nodesValues.old_costToOrganizationDuringInterval[0]).toBe(12250);
    });

    it("wires multiple independent revenue/cost streams when no summary total factor exists, and supports Traditional Chinese names", () => {
      const existing = starterModel("TWD");
      const draft = {
        kind: "draft",
        groups: ["財務"],
        factors: [
          { symbol: "subRev", name: "訂閱營收", formula: "50000", unit: "TWD", group: "財務" },
          { symbol: "grantRev", name: "專案補助收入", formula: "20000", unit: "TWD", group: "財務" },
          { symbol: "staffExp", name: "人事薪資", formula: "40000", unit: "TWD", group: "財務" },
          { symbol: "cloudExp", name: "主機費用", formula: "8000", unit: "TWD", group: "財務" }
        ],
        changesToExisting: []
      };

      const result = repairModelDraft(draft, existing, { orgCurrency: "TWD" });
      const benefit = result.draft.changesToExisting.find(c => c.symbol === "benefitToOrganizationDuringInterval");
      const cost = result.draft.changesToExisting.find(c => c.symbol === "costToOrganizationDuringInterval");
      expect(benefit.newFormula).toBe("subRev + grantRev");
      expect(cost.newFormula).toBe(
        "staffExp + cloudExp + oneTimeSpending + oneTimeEffort / (1 workhour) * averageEffortCostPerHour"
      );
    });

    it("never overwrites explicit changesToExisting provided by the AI", () => {
      const existing = starterModel("USD");
      const draft = {
        kind: "draft",
        factors: [
          { symbol: "salesRevenue", name: "Sales revenue", formula: "10000", unit: "USD" },
          { symbol: "operatingCosts", name: "Operating costs", formula: "4000", unit: "USD" }
        ],
        changesToExisting: [
          { symbol: "benefitToOrganizationDuringInterval", newFormula: "salesRevenue * 0.9", explanation: "Net of refunds" },
          { symbol: "costToOrganizationDuringInterval", newFormula: "operatingCosts + oneTimeSpending", explanation: "Custom cost" }
        ]
      };

      const result = repairModelDraft(draft, existing, { orgCurrency: "USD" });
      expect(result.repaired).toBe(false);
      expect(result.draft.changesToExisting).toEqual(draft.changesToExisting);
    });
  });

  describe("4. Combined Longecho dogfood scenario, idempotency, resilience, and UI integration", () => {
    it("repairs all 3 failure modes simultaneously, calculates cleanly, and is idempotent on re-run", async () => {
      const existing = starterModel("USD");
      const brokenLongechoDraft = {
        kind: "draft",
        message: "Drafted Longecho SaaS model.",
        questions: [],
        summary: "Longecho business model.",
        groups: ["Growth", "Revenue", "Costs"],
        factors: [
          {
            symbol: "Growth",
            name: "Customer growth",
            formula: "max(0, 10 - churnRate * Growth)",
            unit: "",
            group: "Growth",
            explanation: "Monthly net growth",
            isEstimate: false,
            estimateReasoning: "",
            isHourlyCost: false
          },
          {
            symbol: "activeOrgs",
            name: "Active organizations",
            formula: "delay(activeOrgs, dt, initialUsers) + Growth",
            unit: "",
            group: "Growth",
            explanation: "Paying organizations",
            isEstimate: false,
            estimateReasoning: "",
            isHourlyCost: false
          },
          {
            symbol: "monthlyRevenue",
            name: "Monthly revenue",
            formula: "activeOrgs * pricePerOrg",
            unit: "USD",
            group: "Revenue",
            explanation: "MRR from active orgs",
            isEstimate: false,
            estimateReasoning: "",
            isHourlyCost: false
          },
          {
            symbol: "operatingCosts",
            name: "Operating costs",
            formula: "5000 * (1 USD) + activeOrgs * 10 * (1 USD)",
            unit: "USD",
            group: "Costs",
            explanation: "Base + per-org infra cost",
            isEstimate: true,
            estimateReasoning: "Estimated SaaS spend",
            isHourlyCost: false
          }
        ],
        changesToExisting: []
      };

      const pass1 = repairModelDraft(brokenLongechoDraft, existing, { orgCurrency: "USD" });
      expect(pass1.repaired).toBe(true);
      expect(pass1.blockingProblems).toEqual([]);
      expect(pass1.repairs.some(r => r.code === "SELF_REFERENCE_WRAPPED")).toBe(true);
      expect(pass1.repairs.some(r => r.code === "PHANTOM_SYMBOL_STUBBED")).toBe(true);
      expect(pass1.repairs.some(r => r.code === "ROLE_FACTOR_WIRED" && r.symbol === "benefitToOrganizationDuringInterval")).toBe(true);
      expect(pass1.repairs.some(r => r.code === "ROLE_FACTOR_WIRED" && r.symbol === "costToOrganizationDuringInterval")).toBe(true);

      // Verify idempotency: running the linter a second time makes zero further changes
      const pass2 = repairModelDraft(pass1.draft, existing, { orgCurrency: "USD" });
      expect(pass2.repaired).toBe(false);
      expect(pass2.issues).toEqual([]);
      expect(pass2.repairs).toEqual([]);
      expect(pass2.draft).toEqual(pass1.draft);

      // Verify end-to-end calculation succeeds in real calc worker
      const compiled = compileModelDraft(pass1.draft, existing, s => "new_" + s);
      expect(compiled.problems).toEqual([]);
      const nodes = applyCompiledToNodes(existing, compiled);
      const run = await runCalc(message(nodes, { roleNodes: roleNodesOf(nodes) }));
      expect(run.error).toBeUndefined();
      expect(run.results[0].nodesValues.old_costToOrganizationDuringInterval[0]).toBeGreaterThan(0);
    });

    it("handles malformed unparseable formulas gracefully without throwing", () => {
      const existing = starterModel("USD");
      const broken = {
        kind: "draft",
        factors: [{ symbol: "badFormula", name: "Bad", formula: "1 +* 2", unit: "" }],
        changesToExisting: []
      };
      const result = lintModelDraft(broken, existing);
      expect(result.issues.some(i => i.code === "UNPARSEABLE_FORMULA")).toBe(true);
      expect(result.blockingProblems.length).toBeGreaterThan(0);
    });

    it("repairs phantom symbols, self-ref cycles, and empty changesToExisting before user view in DraftModelDialog.vue", async () => {
      const existing = starterModel("USD");
      mockRequestDraft.mockResolvedValue({
        draftId: "draft-todo506",
        reply: {
          kind: "draft",
          message: "Here is your SaaS model.",
          questions: [],
          summary: "Longecho SaaS model.",
          groups: ["Growth", "Finance"],
          factors: [
            {
              name: "Monthly growth",
              symbol: "Growth",
              formula: "max(0, 10 - churnRate * Growth)",
              unit: "",
              group: "Growth",
              explanation: "Monthly customer growth",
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
        }
      });

      mockTrialCalculate.mockResolvedValue({
        ok: true,
        baseline: {
          timeSPoints: [0, 1, 2, 3],
          nodesValues: {
            old_benefitToOrganizationDuringInterval: [990, 990, 990, 990],
            old_costToOrganizationDuringInterval: [4000, 4000, 4000, 4000]
          }
        }
      });

      const pinia = createPinia();
      setActivePinia(pinia);
      useModelStore(pinia).$patch({
        currentModel: {
          id: "model-1",
          simulationParams: { finalTimeNumber: 12, finalTimeUnit: "months", currency: "USD" },
          roleNodes: {}
        },
        nodes: existing
      });
      useAdHocDocsStore(pinia).$patch({
        exchangeRates: { base: "USD", rates: { USD: 1 } }
      });

      const i18n = createI18n({
        legacy: true,
        locale: "en-us",
        messages: { "en-us": enUs, "zh-tw": zhTw }
      });

      const wrapper = mount(DraftModelDialog, {
        global: {
          plugins: [pinia, i18n],
          mocks: {
            $route: { params: { orgId: "org-1", modelId: "model-1", orgNameSlug: "longecho" } },
            $q: { notify: vi.fn() }
          },
          directives: { "close-popup": {} },
          stubs: {
            "q-card": { template: "<div><slot /></div>" },
            "q-card-section": { template: "<div><slot /></div>" },
            "q-card-actions": { template: "<div><slot /></div>" },
            "q-separator": { template: "<hr />" },
            "q-space": { template: "<span />" },
            "q-icon": { template: "<i></i>" },
            "q-spinner": { template: "<span>...</span>" },
            "q-spinner-dots": { template: "<span>...</span>" },
            "q-banner": { template: "<div class='q-banner'><slot name='avatar' /><slot /></div>" },
            "q-list": { template: "<div><slot /></div>" },
            "q-item": { template: "<div><slot /></div>" },
            "q-item-section": { template: "<div><slot /></div>" },
            "q-item-label": { template: "<div><slot /></div>" },
            "q-checkbox": { template: "<input type='checkbox' />" },
            "q-tooltip": { template: "<span />" },
            "q-badge": { props: ["label"], template: "<span>{{ label }}</span>" },
            "q-btn": {
              props: ["label", "disable", "loading"],
              emits: ["click"],
              template: "<button :disabled='disable' @click='$emit(\"click\")'>{{ label }}</button>"
            },
            "q-input": {
              props: ["modelValue", "label"],
              emits: ["update:modelValue"],
              template: "<label>{{ label }}<input :value='modelValue' @input='$emit(\"update:modelValue\", $event.target.value)' /></label>"
            },
            "router-link": { template: "<a><slot /></a>" }
          }
        }
      });

      await flushPromises();
      await wrapper.vm.send({ text: "Longecho is a SaaS platform with recurring subscriptions and cloud costs." });
      await flushPromises();

      // Draft shown in preview must already be repaired
      const growthFactor = wrapper.vm.reply.factors.find(f => f.symbol === "Growth");
      expect(growthFactor.formula).toBe("max(0, 10 - churnRate * delay(Growth, dt, 0))");
      expect(wrapper.vm.reply.factors.some(f => f.symbol === "churnRate")).toBe(true);
      expect(
        wrapper.vm.reply.changesToExisting.some(c => c.symbol === "benefitToOrganizationDuringInterval")
      ).toBe(true);
      expect(
        wrapper.vm.reply.changesToExisting.some(c => c.symbol === "costToOrganizationDuringInterval")
      ).toBe(true);

      // Auto-repair banner is displayed cleanly in UI
      expect(wrapper.find("[data-testid='draft-lint-repairs']").exists()).toBe(true);
      expect(enUs.aiDraftAutoRepairedTitle).toBeTruthy();
      expect(zhTw.aiDraftAutoRepairedTitle).toBeTruthy();
    });
  });
});
