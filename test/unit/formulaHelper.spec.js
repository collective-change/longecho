import { describe, it, expect } from "vitest";
import {
  FORMULA_PRIMITIVES,
  validateFormulaSyntax,
  getFactorSuggestions,
  insertSnippetIntoFormula,
  toSysFormula,
  reconcileNodeFormula,
  reconcileModelFormulas,
  getInvalidFormulaCharacters
} from "@/utils/formulaHelper";
import { classifyInfluencers } from "@/utils/util-node-operations";

describe("Formula Helper Utilities for Model Builders", () => {
  const mockNodes = [
    { id: "node_volunteers", symbol: "volunteers", name: "Active Volunteers", unit: "people" },
    { id: "node_meals", symbol: "mealsServed", name: "Meals Served", unit: "meals" },
    { id: "node_food_cost", symbol: "costPerMeal", name: "Cost Per Meal", unit: "USD" },
    { id: "node_budget", symbol: "totalBudget", name: "Total Budget", unit: "USD" }
  ];

  describe("validateFormulaSyntax", () => {
    it("handles empty formula as valid and empty", () => {
      const result = validateFormulaSyntax("");
      expect(result.valid).toBe(true);
      expect(result.empty).toBe(true);
      expect(result.usedSymbols).toEqual([]);
    });

    it("validates correct mathjs formula and extracts symbols", () => {
      const result = validateFormulaSyntax("volunteers * 2 + delay(volunteers, dt, 0)", {
        availableSymbols: ["volunteers"],
        allNodes: mockNodes,
        currentNodeId: "node_meals"
      });

      expect(result.valid).toBe(true);
      expect(result.error).toBeNull();
      expect(result.usedSymbols).toContain("volunteers");
      expect(result.unlinkedSymbols).toEqual([]);
      expect(result.unknownSymbols).toEqual([]);
    });

    it("detects syntax error with incomplete expression", () => {
      const result = validateFormulaSyntax("volunteers + * 2");
      expect(result.valid).toBe(false);
      expect(result.error).toBeDefined();
    });

    it("detects unclosed parentheses", () => {
      const result = validateFormulaSyntax("min(volunteers, mealsServed");
      expect(result.valid).toBe(false);
      expect(result.errorType).toBe("parenthesis");
    });

    it("identifies unlinked factors available in the model", () => {
      const result = validateFormulaSyntax("volunteers * costPerMeal", {
        availableSymbols: ["volunteers"], // costPerMeal is not linked yet
        allNodes: mockNodes,
        currentNodeId: "node_meals"
      });

      expect(result.valid).toBe(true);
      expect(result.unlinkedSymbols.length).toBe(1);
      expect(result.unlinkedSymbols[0].symbol).toBe("costPerMeal");
      expect(result.unlinkedSymbols[0].name).toBe("Cost Per Meal");
    });

    it("identifies completely unknown symbols", () => {
      const result = validateFormulaSyntax("volunteers + mysteriousVariable", {
        availableSymbols: ["volunteers"],
        allNodes: mockNodes,
        currentNodeId: "node_meals"
      });

      expect(result.valid).toBe(true);
      expect(result.unknownSymbols).toContain("mysteriousVariable");
    });

    it("allows $ in valid factor references and resolves linked/unlinked states (MIPA-25)", () => {
      // 1. Linked factor reference with $<nodeId>
      const linkedRes = validateFormulaSyntax("$node_volunteers * 2", {
        availableSymbols: ["volunteers"],
        allNodes: mockNodes,
        currentNodeId: "node_meals"
      });
      expect(linkedRes.valid).toBe(true);
      expect(linkedRes.usedSymbols).toContain("$node_volunteers");
      expect(linkedRes.unlinkedSymbols).toEqual([]);
      expect(linkedRes.unknownSymbols).toEqual([]);

      // 2. Unlinked factor reference with $<nodeId>
      const unlinkedRes = validateFormulaSyntax("$node_food_cost * 2", {
        availableSymbols: ["volunteers"], // costPerMeal not linked yet
        allNodes: mockNodes,
        currentNodeId: "node_meals"
      });
      expect(unlinkedRes.valid).toBe(true);
      expect(unlinkedRes.unlinkedSymbols.length).toBe(1);
      expect(unlinkedRes.unlinkedSymbols[0].nodeId).toBe("node_food_cost");
      expect(unlinkedRes.unlinkedSymbols[0].symbol).toBe("$node_food_cost");

      // 3. Self-reference with $<currentNodeId> (e.g. in delay)
      const selfRes = validateFormulaSyntax("delay($node_meals, dt, 0)", {
        availableSymbols: ["volunteers"],
        allNodes: mockNodes,
        currentNodeId: "node_meals"
      });
      expect(selfRes.valid).toBe(true);
      expect(selfRes.unlinkedSymbols).toEqual([]);
      expect(selfRes.unknownSymbols).toEqual([]);

      // 4. Unknown factor reference with $<unknownNodeId>
      const unknownRes = validateFormulaSyntax("$nonExistentNode * 2", {
        availableSymbols: ["volunteers"],
        allNodes: mockNodes,
        currentNodeId: "node_meals"
      });
      expect(unknownRes.valid).toBe(true);
      expect(unknownRes.unknownSymbols).toContain("$nonExistentNode");

      // 5. Bare '$' or '$$' or invalid dollar references are rejected as syntax errors
      const bareDollar = validateFormulaSyntax("$");
      expect(bareDollar.valid).toBe(false);
      expect(bareDollar.errorType).toBe("syntax");

      const doubleDollar = validateFormulaSyntax("$$node_volunteers");
      expect(doubleDollar.valid).toBe(false);
      expect(doubleDollar.errorType).toBe("syntax");

      const trailingDollar = validateFormulaSyntax("volunteers + $");
      expect(trailingDollar.valid).toBe(false);
      expect(trailingDollar.errorType).toBe("syntax");
    });

    describe("delay() and best_guess validation (MIPA-32)", () => {
      const nodesWithData = [
        {
          id: "node_with_latest",
          symbol: "hasLatest",
          name: "Factor With Latest Value",
          latestValue: 42
        },
        {
          id: "node_with_series",
          symbol: "hasSeries",
          name: "Factor With Series",
          timeSeries: [{ timeS: 1000, value: 10 }]
        },
        {
          id: "node_empty",
          symbol: "noFallback",
          name: "Factor Without Fallback",
          latestValue: ""
        }
      ];

      it("raises no unrecognized-symbol warning for best_guess in delay()", () => {
        const result = validateFormulaSyntax("delay(hasLatest, dt, best_guess)", {
          availableSymbols: ["hasLatest"],
          allNodes: nodesWithData,
          currentNodeId: "node_other"
        });

        expect(result.valid).toBe(true);
        expect(result.unknownSymbols).toEqual([]);
        expect(result.delayWarnings).toEqual([]);
      });

      it("warns and names the factor when referenced factor has neither latest value nor series", () => {
        const result = validateFormulaSyntax("delay(noFallback, dt, best_guess)", {
          availableSymbols: ["noFallback"],
          allNodes: nodesWithData,
          currentNodeId: "node_other"
        });

        expect(result.valid).toBe(true); // Advisory warning: does not block validity
        expect(result.unknownSymbols).toEqual([]);
        expect(result.delayWarnings.length).toBe(1);
        expect(result.delayWarnings[0].type).toBe("no_fallback");
        expect(result.delayWarnings[0].factorName).toBe("Factor Without Fallback");
        expect(result.delayWarnings[0].symbol).toBe("noFallback");
      });

      it("warns when referencing factor via $nodeId without fallback value", () => {
        const result = validateFormulaSyntax("delay($node_empty, dt, best_guess)", {
          availableSymbols: ["$node_empty"],
          allNodes: nodesWithData,
          currentNodeId: "node_other"
        });

        expect(result.valid).toBe(true);
        expect(result.delayWarnings.length).toBe(1);
        expect(result.delayWarnings[0].type).toBe("no_fallback");
        expect(result.delayWarnings[0].factorName).toBe("Factor Without Fallback");
      });

      it("clears delay warning when currentNode has reactive latestValue", () => {
        // Node in allNodes has no latest value, but currentNode has unsaved latestValue
        const currentNode = {
          id: "node_empty",
          symbol: "noFallback",
          name: "Factor Without Fallback",
          latestValue: 99
        };

        const result = validateFormulaSyntax("delay(noFallback, dt, best_guess)", {
          availableSymbols: ["noFallback"],
          allNodes: nodesWithData,
          currentNodeId: "node_empty",
          currentNode
        });

        expect(result.valid).toBe(true);
        expect(result.delayWarnings).toEqual([]);
      });

      it("warns when referenced factor cannot be resolved from AST", () => {
        const complexRef = validateFormulaSyntax("delay(a + b, dt, best_guess)", {
          availableSymbols: ["a", "b"],
          allNodes: nodesWithData
        });

        expect(complexRef.valid).toBe(true);
        expect(complexRef.delayWarnings.length).toBe(1);
        expect(complexRef.delayWarnings[0].type).toBe("unresolved_factor");

        const unknownFactorRef = validateFormulaSyntax("delay(completelyNonExistent, dt, best_guess)", {
          availableSymbols: [],
          allNodes: nodesWithData
        });

        expect(unknownFactorRef.valid).toBe(true);
        expect(unknownFactorRef.delayWarnings.length).toBe(1);
        expect(unknownFactorRef.delayWarnings[0].type).toBe("unresolved_factor");
        expect(unknownFactorRef.delayWarnings[0].symbol).toBe("completelyNonExistent");
      });

      it("does not warn if third argument is numeric rather than best_guess", () => {
        const result = validateFormulaSyntax("delay(noFallback, dt, 0)", {
          availableSymbols: ["noFallback"],
          allNodes: nodesWithData
        });

        expect(result.valid).toBe(true);
        expect(result.delayWarnings).toEqual([]);
      });
    });
  });

  describe("getInvalidFormulaCharacters (MIPA-25)", () => {
    it("returns empty array for valid formula characters including $", () => {
      expect(getInvalidFormulaCharacters("volunteers * 2 + delay(volunteers, dt, 0)")).toEqual([]);
      expect(getInvalidFormulaCharacters("$node_volunteers * 10.5 - 3 / 2 ^ 2")).toEqual([]);
      expect(getInvalidFormulaCharacters("a ? b : c")).toEqual([]);
      expect(getInvalidFormulaCharacters("")).toEqual([]);
      expect(getInvalidFormulaCharacters(null)).toEqual([]);
    });

    it("identifies and names offending characters", () => {
      expect(getInvalidFormulaCharacters("volunteers @ 2")).toEqual(["@"]);
      expect(getInvalidFormulaCharacters("100 # 50 & 20 ~ 5")).toEqual(["#", "&", "~"]);
      expect(getInvalidFormulaCharacters("test!value")).toEqual(["!"]);
    });
  });

  describe("getFactorSuggestions", () => {
    it("returns suggestions filtered by token matching symbol or name", () => {
      const suggestions = getFactorSuggestions("meal", mockNodes, "node_volunteers", ["node_meals"]);
      expect(suggestions.length).toBe(2);
      expect(suggestions.map((s) => s.symbol)).toContain("mealsServed");
      expect(suggestions.map((s) => s.symbol)).toContain("costPerMeal");
    });

    it("prioritizes currently linked influencers at the top", () => {
      const suggestions = getFactorSuggestions("", mockNodes, "node_volunteers", ["node_food_cost"]);
      expect(suggestions[0].symbol).toBe("costPerMeal");
    });

    it("excludes the current node from suggestions", () => {
      const suggestions = getFactorSuggestions("", mockNodes, "node_volunteers", []);
      expect(suggestions.find((s) => s.id === "node_volunteers")).toBeUndefined();
    });
  });

  describe("insertSnippetIntoFormula", () => {
    it("inserts snippet at cursor position", () => {
      const result = insertSnippetIntoFormula("volunteers + ", "costPerMeal", 13, 13);
      expect(result.newFormula).toBe("volunteers + costPerMeal");
      expect(result.newCursorPosition).toBe(24);
    });

    it("replaces typed token prefix with selected factor symbol", () => {
      // User typed "vol" (start: 3, end: 3)
      const result = insertSnippetIntoFormula("vol", "volunteers", 3, 3, "vol");
      expect(result.newFormula).toBe("volunteers");
      expect(result.newCursorPosition).toBe(10);
    });

    it("replaces selected text range with primitive snippet", () => {
      const result = insertSnippetIntoFormula("10 + x", "min(a, b)", 5, 6);
      expect(result.newFormula).toBe("10 + min(a, b)");
    });
  });

  describe("FORMULA_PRIMITIVES", () => {
    it("includes system dynamics and mathjs primitives", () => {
      const ids = FORMULA_PRIMITIVES.map((p) => p.id);
      expect(ids).toContain("delay");
      expect(ids).toContain("conditional");
      expect(ids).toContain("min");
      expect(ids).toContain("max");
    });
  });

  describe("toSysFormula (MIPA-8)", () => {
    it("resolves bare factor short names to $<nodeId> in formulas", () => {
      const result = toSysFormula("volunteers * costPerMeal", mockNodes, {
        id: "node_meals",
        symbol: "mealsServed",
        influencers: []
      });

      expect(result.sysFormula).toBe("$node_volunteers * $node_food_cost");
      expect(result.referencedNodeIds).toContain("node_volunteers");
      expect(result.referencedNodeIds).toContain("node_food_cost");
      expect(result.referencedNodeIds).not.toContain("node_meals");
      expect(result.unlinkedSymbols.map(u => u.symbol)).toEqual(
        expect.arrayContaining(["volunteers", "costPerMeal"])
      );
    });

    it("prioritizes longer symbol names over substrings to prevent partial corruption", () => {
      const extendedNodes = [
        ...mockNodes,
        { id: "node_vol_active", symbol: "volunteersActive", name: "Active Volunteers Count", unit: "people" }
      ];

      const result = toSysFormula("volunteersActive + volunteers", extendedNodes, {
        id: "node_meals",
        symbol: "mealsServed",
        influencers: []
      });

      expect(result.sysFormula).toBe("$node_vol_active + $node_volunteers");
    });

    it("preserves already resolved $<nodeId> references without re-replacing or corrupting them", () => {
      const result = toSysFormula("$node_volunteers * 10", mockNodes, {
        id: "node_meals",
        symbol: "mealsServed",
        influencers: ["node_volunteers"]
      });

      expect(result.sysFormula).toBe("$node_volunteers * 10");
      expect(result.referencedNodeIds).toContain("node_volunteers");
      expect(result.unlinkedSymbols).toEqual([]);
    });

    it("handles self-referencing nodes with delay()", () => {
      const result = toSysFormula("delay(mealsServed, dt, 0) + volunteers", mockNodes, {
        id: "node_meals",
        symbol: "mealsServed",
        influencers: []
      });

      expect(result.sysFormula).toBe("delay($node_meals, dt, 0) + $node_volunteers");
      expect(result.referencedNodeIds).toContain("node_volunteers");
      expect(result.referencedNodeIds).not.toContain("node_meals");
    });

    it("returns empty sysFormula and empty references for blank input", () => {
      const result = toSysFormula("", mockNodes);
      expect(result.sysFormula).toBe("");
      expect(result.referencedNodeIds).toEqual([]);
      expect(result.unlinkedSymbols).toEqual([]);
    });

    it("supports Unicode Traditional Chinese factor symbols with proper word boundaries", () => {
      const zhNodes = [
        { id: "node_zh_1", symbol: "志工人數", name: "志工人數", unit: "people" },
        { id: "node_zh_2", symbol: "餐點數量", name: "餐點數量", unit: "meals" }
      ];

      const result = toSysFormula("志工人數 * 10", zhNodes, {
        id: "node_zh_2",
        symbol: "餐點數量",
        influencers: []
      });

      expect(result.sysFormula).toBe("$node_zh_1 * 10");
      expect(result.referencedNodeIds).toContain("node_zh_1");
    });

    it("resolves $ownSymbol self-references to $<selfId> without self-linking", () => {
      const result = toSysFormula("delay($mealsServed, dt, 0) + volunteers", mockNodes, {
        id: "node_meals",
        symbol: "mealsServed",
        influencers: []
      });

      expect(result.sysFormula).toBe("delay($node_meals, dt, 0) + $node_volunteers");
      expect(result.referencedNodeIds).toEqual(["node_volunteers"]);
      expect(result.referencedNodeIds).not.toContain("node_meals");
      expect(result.unlinkedSymbols.map(u => u.nodeId)).toEqual(["node_volunteers"]);
    });

    it("resolves self-references accurately even when currentNode is partial (missing symbol)", () => {
      const result = toSysFormula("delay(mealsServed, dt, 0) + volunteers", mockNodes, {
        id: "node_meals"
      });

      expect(result.sysFormula).toBe("delay($node_meals, dt, 0) + $node_volunteers");
      expect(result.referencedNodeIds).toEqual(["node_volunteers"]);
      expect(result.referencedNodeIds).not.toContain("node_meals");
    });

    it("resolves mixed $<nodeId> and bare short-name formulas", () => {
      const result = toSysFormula("$node_volunteers * costPerMeal", mockNodes, {
        id: "node_meals",
        symbol: "mealsServed",
        influencers: ["node_volunteers"]
      });

      expect(result.sysFormula).toBe("$node_volunteers * $node_food_cost");
      expect(result.referencedNodeIds).toEqual(expect.arrayContaining(["node_volunteers", "node_food_cost"]));
      expect(result.unlinkedSymbols.map(u => u.nodeId)).toEqual(["node_food_cost"]);
    });

    it("reports unlinked $<nodeId> references in unlinkedSymbols", () => {
      const result = toSysFormula("$node_food_cost * 2", mockNodes, {
        id: "node_meals",
        symbol: "mealsServed",
        influencers: ["node_volunteers"]
      });

      expect(result.sysFormula).toBe("$node_food_cost * 2");
      expect(result.referencedNodeIds).toEqual(["node_food_cost"]);
      expect(result.unlinkedSymbols).toEqual([
        { symbol: "costPerMeal", nodeId: "node_food_cost", name: "Cost Per Meal" }
      ]);
    });

    it("preserves unit tokens in unit expressions without corrupting them into factor IDs", () => {
      const unitNodes = [
        { id: "n_runs", symbol: "runs", name: "Runs", unit: "runs/month" },
        { id: "n_tickets", symbol: "tickets", name: "Tickets", unit: "tickets" }
      ];

      const implicitRes = toSysFormula("delay($n_runs, dt, best_guess) + 10 runs/month", unitNodes, {
        id: "n_runs",
        symbol: "runs",
        unit: "runs/month"
      });
      expect(implicitRes.sysFormula).toBe("delay($n_runs, dt, best_guess) + 10 runs / month");

      const preservedRes = toSysFormula(
        "$n_tickets * 12 USD / tickets",
        unitNodes,
        { id: "n_cost", symbol: "ticketCost", unit: "USD" },
        { preserveUnitTokensWhenDollarPresent: true }
      );
      expect(preservedRes.sysFormula).toBe("$n_tickets * 12 USD / tickets");
      expect(preservedRes.referencedNodeIds).toEqual(["n_tickets"]);

      // Unit-rate denominator without $ is also preserved as a unit token
      const noDollarUnitRes = toSysFormula(
        "12 USD / tickets",
        unitNodes,
        { id: "n_cost", symbol: "ticketCost", unit: "USD" }
      );
      expect(noDollarUnitRes.sysFormula).toBe("12 USD / tickets");
      expect(noDollarUnitRes.referencedNodeIds).toEqual([]);

      // Bare factor short name matching a unit name on another factor still resolves in factor position
      const mealsNodes = [
        { id: "node_a", symbol: "volunteers", name: "Volunteers", unit: "people" },
        { id: "node_meals", symbol: "meals", name: "Meals Per Volunteer", unit: "meals" },
        { id: "node_summary", symbol: "summary", name: "Summary", unit: "meals" }
      ];
      const mixedFactorRes = toSysFormula(
        "$node_a * meals",
        mealsNodes,
        { id: "node_total", symbol: "totalMeals", unit: "meals" },
        { preserveUnitTokensWhenDollarPresent: true }
      );
      expect(mixedFactorRes.sysFormula).toBe("$node_a * $node_meals");
      expect(mixedFactorRes.referencedNodeIds).toEqual(["node_a", "node_meals"]);
    });

    it("preserves custom variables and string literals without rewriting them", () => {
      const nodesWithShadow = [
        ...mockNodes,
        { id: "node_tax", symbol: "taxRate", name: "Tax Rate", unit: "" }
      ];

      const customVarRes = toSysFormula(
        "volunteers * taxRate",
        nodesWithShadow,
        { id: "node_meals", symbol: "mealsServed", influencers: [] },
        { customVariables: [{ name: "taxRate", value: 0.15 }] }
      );
      expect(customVarRes.sysFormula).toBe("$node_volunteers * taxRate");
      expect(customVarRes.referencedNodeIds).toEqual(["node_volunteers"]);

      const stringRes = toSysFormula('10 + "volunteers"', mockNodes, {
        id: "node_meals",
        symbol: "mealsServed",
        influencers: []
      });
      expect(stringRes.sysFormula).toBe('10 + "volunteers"');
      expect(stringRes.referencedNodeIds).toEqual([]);
    });
  });

  describe("reconcileNodeFormula, reconcileModelFormulas & boundary-safe classification (todo583)", () => {
    it("is idempotent, clears sysFormula when symbolFormula is empty, and avoids prefix collisions", () => {
      const nodes = [
        { id: "n1", symbol: "alpha", name: "Alpha" },
        { id: "n10", symbol: "alphaTen", name: "Alpha Ten" },
        { id: "n_target", symbol: "target", name: "Target", symbolFormula: "alphaTen * 2", influencers: ["n1"] }
      ];

      const first = reconcileNodeFormula(nodes[2], nodes);
      expect(first.sysFormula).toBe("$n10 * 2");
      expect(first.influencers).toEqual(["n1", "n10"]);
      expect(first.blockingInfluencers).toEqual(["n10"]);
      expect(first.unusedInfluencers).toEqual(["n1"]);
      expect(first.isSelfBlocking).toBe(false);

      // Idempotency: re-reconciling the reconciled node yields identical state
      const second = reconcileNodeFormula(
        {
          ...nodes[2],
          sysFormula: first.sysFormula,
          influencers: first.influencers,
          blockingInfluencers: first.blockingInfluencers,
          unusedInfluencers: first.unusedInfluencers,
          isSelfBlocking: first.isSelfBlocking
        },
        nodes
      );
      expect(second).toEqual({
        ...first,
        newlyLinkedIds: [],
        unlinkedSymbols: []
      });

      // Clearing symbolFormula clears sysFormula
      const cleared = reconcileNodeFormula({ id: "n_target", symbol: "target", symbolFormula: "" }, nodes);
      expect(cleared.sysFormula).toBe("");
      expect(cleared.blockingInfluencers).toEqual([]);

      // Whitespace-tolerant delay() classification
      const delayed = classifyInfluencers({
        thisNode: {
          id: "n_target",
          sysFormula: "delay( $n1 , dt, 0) + $n10",
          influencers: ["n1", "n10"]
        }
      });
      expect(delayed.blocking).toEqual(["n10"]);
      expect(delayed.unused).toEqual([]);
    });

    it("reconciles full model graphs with reciprocal influencees and node classes", () => {
      const rawNodes = [
        { id: "n_in", symbol: "rate", name: "Rate", symbolFormula: "10", influencers: [], influencees: [] },
        { id: "n_mid", symbol: "stock", name: "Stock", symbolFormula: "delay(stock, dt, 0) + rate", influencers: [], influencees: [] },
        { id: "n_out", symbol: "total", name: "Total", symbolFormula: "stock * 2", influencers: [], influencees: [] },
        { id: "n_iso", symbol: "isolated", name: "Isolated", symbolFormula: "5", influencers: [], influencees: [] }
      ];

      const reconciled = reconcileModelFormulas(rawNodes, { recomputeClass: true });
      const byId = Object.fromEntries(reconciled.map(n => [n.id, n]));

      expect(byId.n_in.class).toBe("input");
      expect(byId.n_in.influencees).toEqual(["n_mid"]);

      expect(byId.n_mid.sysFormula).toBe("delay($n_mid, dt, 0) + $n_in");
      expect(byId.n_mid.influencers).toEqual(["n_in"]);
      expect(byId.n_mid.blockingInfluencers).toEqual(["n_in"]);
      expect(byId.n_mid.influencees).toEqual(["n_out"]);
      expect(byId.n_mid.isSelfBlocking).toBe(false);
      expect(byId.n_mid.class).toBe("state");

      expect(byId.n_out.sysFormula).toBe("$n_mid * 2");
      expect(byId.n_out.influencers).toEqual(["n_mid"]);
      expect(byId.n_out.blockingInfluencers).toEqual(["n_mid"]);
      expect(byId.n_out.class).toBe("output");

      expect(byId.n_iso.class).toBe("unlinked");
    });
  });
});
