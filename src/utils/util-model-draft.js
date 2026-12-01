// Turns a model described in plain terms into factor documents as the app
// stores them.
//
// A draft lists factors by their short name (symbol) and gives each formula
// in terms of other short names, the way people type them in the factor
// panel. compileDraftNodes() works out what the app normally works out as
// people edit: which factors each one uses (influencers) and is used by
// (influencees), the formula with $<id> references (sysFormula), which
// references must be calculated first (blockingInfluencers), and each
// factor's class. Used for the sample organization and, later, for drafts
// written with AI help.

import { parse, FunctionNode, SymbolNode, ConstantNode } from "mathjs";
import { classifyInfluencers } from "./util-node-operations";

// The model's role factors and the short names they get in new models
// (see store-model createInitialNodes).
export const ROLE_SYMBOLS = {
  averageEffortCostPerHour: "averageEffortCostPerHour",
  effort: "oneTimeEffort",
  spending: "oneTimeSpending",
  orgCost: "costToOrganizationDuringInterval",
  worldCost: "costToWorldDuringInterval",
  orgBenefit: "benefitToOrganizationDuringInterval",
  worldBenefit: "benefitToWorldDuringInterval"
};

// Role keys and symbols that represent monetary values and must match the organisation's default currency.
// Note: effort is in workhours and must not be coerced to currency.
export const CURRENCY_ROLE_KEYS = [
  "averageEffortCostPerHour",
  "spending",
  "orgCost",
  "worldCost",
  "orgBenefit",
  "worldBenefit",
  "combinedBenefit",
  "combinedCost"
];

export const CURRENCY_ROLE_SYMBOLS = [
  ROLE_SYMBOLS.averageEffortCostPerHour,
  ROLE_SYMBOLS.spending,
  ROLE_SYMBOLS.orgCost,
  ROLE_SYMBOLS.worldCost,
  ROLE_SYMBOLS.orgBenefit,
  ROLE_SYMBOLS.worldBenefit
];

export function isCurrencyRoleNode(node, roleNodes = {}) {
  if (!node) return false;
  if (roleNodes && typeof roleNodes === "object") {
    for (const key of CURRENCY_ROLE_KEYS) {
      if (roleNodes[key] && roleNodes[key] === node.id) {
        return true;
      }
    }
  }
  if (node.symbol && CURRENCY_ROLE_SYMBOLS.includes(node.symbol)) {
    return true;
  }
  return false;
}

export function coerceRoleNodeCurrency(node, orgCurrency, roleNodes = {}) {
  if (!node || !orgCurrency) return node;
  if (isCurrencyRoleNode(node, roleNodes)) {
    return { ...node, unit: orgCurrency };
  }
  return node;
}

const SYMBOL_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function symbolsUsedIn(parsedFormula) {
  const used = new Set();
  parsedFormula.traverse((node, path, parent) => {
    // skip function names: in min(a, b), "min" is the callee, not a factor
    if (node.isSymbolNode && !(parent && parent.isFunctionNode && path == "fn")) {
      used.add(node.name);
    }
  });
  return used;
}

// Same replacement the factor panel makes (NodeSummary.vue): longest short
// names first, so "costs" inside "costsTotal" is not replaced by mistake.
function toSysFormula(parsedFormula, symbolIds) {
  let sysFormula = parsedFormula.toString();
  [...symbolIds]
    .sort((a, b) => b.symbol.length - a.symbol.length)
    .forEach(({ symbol, id }) => {
      sysFormula = sysFormula.replace(new RegExp("\\b" + symbol + "\\b", "g"), "$" + id);
    });
  return sysFormula.trim().replace(/  +/g, " ");
}

function classOf(node) {
  const hasInfluencers = node.influencers.length > 0;
  const hasInfluencees = node.influencees.length > 0;
  if (hasInfluencers && hasInfluencees) return "state";
  if (hasInfluencers) return "output";
  if (hasInfluencees) return "input";
  return "unlinked";
}

// draft.factors: [{ symbol, name, formula, unit?, notes?, isHourlyCost? }]
// idFor(symbol): the document id to give that factor.
// Returns factor documents with an `id` field, in draft order. Throws an
// Error listing every problem found, so a draft is used whole or not at all.
export function compileDraftNodes(draft, idFor) {
  const problems = [];
  const factors = draft.factors || [];
  const bySymbol = new Map();
  factors.forEach((factor, index) => {
    if (!factor.symbol || !SYMBOL_PATTERN.test(factor.symbol))
      problems.push(`Factor ${index + 1} has an invalid short name "${factor.symbol}".`);
    else if (bySymbol.has(factor.symbol))
      problems.push(`The short name "${factor.symbol}" is used twice.`);
    else bySymbol.set(factor.symbol, factor);
  });

  const ids = new Map(factors.map(f => [f.symbol, idFor(f.symbol)]));
  const parsed = new Map();
  const influencerSymbols = new Map();
  factors.forEach(factor => {
    const formula = String(factor.formula ?? "").trim() || "0";
    try {
      const tree = parse(formula);
      parsed.set(factor.symbol, tree);
      const used = [...symbolsUsedIn(tree)].filter(
        s => bySymbol.has(s) && s != factor.symbol
      );
      influencerSymbols.set(factor.symbol, used);
    } catch (error) {
      problems.push(`The formula of "${factor.symbol}" can't be read: ${error.message}`);
    }
  });
  if (problems.length) throw new Error(problems.join("\n"));

  const nodes = factors.map(factor => {
    const id = ids.get(factor.symbol);
    const influencers = influencerSymbols.get(factor.symbol);
    const symbolIds = [factor.symbol, ...influencers].map(symbol => ({
      symbol,
      id: ids.get(symbol)
    }));
    const tree = parsed.get(factor.symbol);
    return {
      id,
      name: factor.name || factor.symbol,
      symbol: factor.symbol,
      symbolFormula: tree.toString(),
      sysFormula: toSysFormula(tree, symbolIds),
      unit: factor.unit || "",
      notes: factor.notes || "",
      isNew: false,
      ...(factor.isHourlyCost ? { isHourlyCost: true } : {}),
      influencers: influencers.map(s => ids.get(s)),
      influencees: []
    };
  });

  const nodeById = new Map(nodes.map(n => [n.id, n]));
  nodes.forEach(node =>
    node.influencers.forEach(influencerId =>
      nodeById.get(influencerId).influencees.push(node.id)
    )
  );
  nodes.forEach(node => {
    node.class = classOf(node);
    const { blocking, unused } = classifyInfluencers({ thisNode: node });
    node.blockingInfluencers = blocking;
    node.unusedInfluencers = unused;
    node.isSelfBlocking = blocking.includes(node.id);
  });
  return nodes;
}

// Applies a draft to an existing model, without writing anything.
//
// draft: { factors: [{ symbol, name, formula, unit, group, notes,
//          isHourlyCost }], changesToExisting: [{ symbol, newFormula }] }
// existingNodes: the model's current factor documents (with id).
// idFor(symbol): the document id to give a new factor.
//
// Returns { creates, updates, problems }:
// - creates: new factor documents (with id), linked to each other and to
//   existing factors;
// - updates: { id, fields, previous } for existing factors whose formula
//   changes or that gain or lose links; `previous` holds the fields as they
//   were, so the draft can be undone;
// - problems: plain descriptions of anything that keeps the draft from
//   being applied (invalid or duplicate short names, unreadable formulas).
//   When there are problems, creates and updates are empty.
export function compileModelDraft(draft, existingNodes, idFor, options = {}) {
  let effectiveDraft = draft;
  let lintResult = null;
  if (options && options.autoRepair === true) {
    lintResult = lintModelDraft(draft, existingNodes, {
      orgCurrency: options.orgCurrency,
      autoRepair: true
    });
    effectiveDraft = lintResult.draft;
  }

  const problems = [];
  const existingBySymbol = new Map(existingNodes.map(n => [n.symbol, n]));
  const factors = effectiveDraft.factors || [];
  const newSymbols = new Set();
  factors.forEach((factor, index) => {
    if (!factor.symbol || !SYMBOL_PATTERN.test(factor.symbol))
      problems.push(`Factor ${index + 1} has an invalid short name "${factor.symbol}".`);
    else if (existingBySymbol.has(factor.symbol))
      problems.push(`The short name "${factor.symbol}" is already used in the model.`);
    else if (newSymbols.has(factor.symbol))
      problems.push(`The short name "${factor.symbol}" is used twice.`);
    else newSymbols.add(factor.symbol);
  });
  const changes = (effectiveDraft.changesToExisting || []).filter(change => {
    if (existingBySymbol.has(change.symbol)) return true;
    problems.push(`The draft changes "${change.symbol}", which isn't in the model.`);
    return false;
  });

  const idOf = new Map(existingNodes.map(n => [n.symbol, n.id]));
  factors.forEach(f => idOf.set(f.symbol, idFor(f.symbol)));

  // Formulas to (re)compile: every new factor and every changed one.
  const toCompile = [
    ...factors.map(f => ({ symbol: f.symbol, formula: f.formula })),
    ...changes.map(c => ({ symbol: c.symbol, formula: c.newFormula }))
  ];
  const compiled = new Map();
  toCompile.forEach(({ symbol, formula }) => {
    try {
      const formulaStr = String(formula ?? "").trim() || "0";
      const tree = parse(formulaStr);
      const selfRef = detectAndRepairSelfReference(symbol, formulaStr);
      if (selfRef.hasSelfReference) {
        problems.push(
          `Factor "${symbol}" references itself without delay(), which causes a circular dependency. ${selfRef.suggestion}`
        );
        return;
      }
      const influencers = [...symbolsUsedIn(tree)].filter(s => idOf.has(s) && s != symbol);
      compiled.set(symbol, {
        symbolFormula: tree.toString(),
        sysFormula: toSysFormula(
          tree,
          [symbol, ...influencers].map(s => ({ symbol: s, id: idOf.get(s) }))
        ),
        influencers: influencers.map(s => idOf.get(s))
      });
    } catch (error) {
      problems.push(`The formula of "${symbol}" can't be read: ${error.message}`);
    }
  });
  if (problems.length) {
    return {
      creates: [],
      updates: [],
      problems,
      ...(lintResult ? { lintResult } : {})
    };
  }

  // Working copies of every factor that may change.
  const LINK_FIELDS = [
    "symbolFormula",
    "sysFormula",
    "influencers",
    "influencees",
    "blockingInfluencers",
    "unusedInfluencers",
    "isSelfBlocking",
    "class"
  ];
  const working = new Map();
  existingNodes.forEach(n =>
    working.set(n.id, {
      ...n,
      influencers: [...(n.influencers || [])],
      influencees: [...(n.influencees || [])]
    })
  );
  const creates = factors.map(f => {
    const c = compiled.get(f.symbol);
    const node = {
      id: idOf.get(f.symbol),
      name: f.name || f.symbol,
      symbol: f.symbol,
      symbolFormula: c.symbolFormula,
      sysFormula: c.sysFormula,
      unit: f.unit || "",
      notes: f.notes || "",
      isNew: false,
      ...(f.isHourlyCost ? { isHourlyCost: true } : {}),
      influencers: c.influencers,
      influencees: []
    };
    working.set(node.id, node);
    return node;
  });
  const touched = new Set(creates.map(n => n.id));

  // Changed formulas: new links replace old ones.
  changes.forEach(change => {
    const node = working.get(idOf.get(change.symbol));
    const c = compiled.get(change.symbol);
    node.influencers.forEach(oldId => {
      if (c.influencers.includes(oldId)) return;
      const old = working.get(oldId);
      if (old) {
        old.influencees = old.influencees.filter(id => id != node.id);
        touched.add(oldId);
      }
    });
    node.symbolFormula = c.symbolFormula;
    node.sysFormula = c.sysFormula;
    node.influencers = c.influencers;
    touched.add(node.id);
  });

  // Every influencer of a new or changed factor lists it as an influencee.
  [...creates.map(n => n.id), ...changes.map(c => idOf.get(c.symbol))].forEach(id => {
    working.get(id).influencers.forEach(influencerId => {
      const influencer = working.get(influencerId);
      if (!influencer.influencees.includes(id)) {
        influencer.influencees.push(id);
        touched.add(influencerId);
      }
    });
  });

  touched.forEach(id => {
    const node = working.get(id);
    node.class = classOf(node);
    const { blocking, unused } = classifyInfluencers({ thisNode: node });
    node.blockingInfluencers = blocking;
    node.unusedInfluencers = unused;
    node.isSelfBlocking = blocking.includes(node.id);
  });

  const createdIds = new Set(creates.map(n => n.id));
  const updates = [...touched]
    .filter(id => !createdIds.has(id))
    .map(id => {
      const before = existingNodes.find(n => n.id == id);
      const after = working.get(id);
      const fields = {};
      const previous = {};
      LINK_FIELDS.forEach(field => {
        if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) {
          fields[field] = after[field];
          previous[field] = before[field] === undefined ? null : before[field];
        }
      });
      return { id, fields, previous };
    })
    .filter(u => Object.keys(u.fields).length);
  return {
    creates,
    updates,
    problems,
    ...(lintResult ? { lintResult } : {})
  };
}

// Role name -> factor id, for the role factors present in the nodes.
export function roleNodesOf(nodes) {
  const roleNodes = {};
  Object.entries(ROLE_SYMBOLS).forEach(([role, symbol]) => {
    const node = nodes.find(n => n.symbol == symbol);
    if (node) roleNodes[role] = node.id;
  });
  return roleNodes;
}

// ---------------------------------------------------------------------------
// Deterministic AI Draft Linter & Auto-Repair (todo506)
// Mirrors functions/src/ai/draftLinter.ts using mathjs AST parsing/transforms.
// ---------------------------------------------------------------------------

const BUILTIN_SCOPE_SYMBOLS = new Set([
  "dt",
  "timeS",
  "initialTimeS",
  "pi",
  "e",
  "tau",
  "phi",
  "true",
  "false",
  "Infinity",
  "NaN",
  "best_guess"
]);

const KNOWN_CURRENCIES = new Set([
  "USD",
  "TWD",
  "EUR",
  "GBP",
  "JPY",
  "CNY",
  "AUD",
  "CAD",
  "CHF",
  "HKD",
  "SGD",
  "KRW",
  "INR",
  "BRL",
  "MXN",
  "NZD",
  "SEK",
  "NOK",
  "DKK",
  "ZAR",
  "MYR",
  "THB",
  "IDR",
  "PHP",
  "VND"
]);

const KNOWN_UNIT_TOKENS = new Set([
  "workhour",
  "workhours",
  "second",
  "seconds",
  "minute",
  "minutes",
  "hour",
  "hours",
  "day",
  "days",
  "week",
  "weeks",
  "month",
  "months",
  "year",
  "years",
  "kg",
  "mg",
  "km",
  "cm",
  "mm",
  "kWh",
  "MWh",
  "mL",
  "tonne",
  "tonnes",
  "lbs",
  "lb",
  "oz",
  "baseproduct",
  "baseproducts",
  "baseProduct",
  "baseProducts",
  "sku",
  "skus"
]);

const RATE_SYMBOL_RE = /(rate|ratio|pct|percent|churn|conversion|retention|share|margin|fraction|factor|multiplier|elasticity|probability|prob)/i;
const MONETARY_SYMBOL_RE = /(price|cost|fee|revenue|income|budget|wage|salary|spend|expense|arpu|mrr|arr|cac|ltv|profit|rent|bill|payroll|sales)/i;

const REVENUE_POSITIVE_RE =
  /(revenue|income|sales|mrr|arr|earnings|receipts|tuition|grant|donation|sponsorship|funding|proceeds|turnover|orgbenefit|收入|營收|收益|銷售額|捐款|補助|會費)/i;
const COST_POSITIVE_RE =
  /(cost|expense|spend|spending|outflow|overhead|opex|capex|cogs|payroll|wage|wages|salary|salaries|rent|burn|fee|fees|bill|bills|hosting|orgcost|成本|費用|支出|開銷|薪資|租金|花費)/i;
const CAMEL_PER_UNIT_RE = /[a-z]Per[A-Z]/;
const PER_UNIT_OR_RATE_EXCLUSION_RE =
  /(_per_|\bper\b|\/|rate\b|ratio\b|pct\b|percent|margin|share\b|growth|churn|price|arpu|ltv|cac|hourly|unitcost|costper|feeper|target|goal|forecast|potential|unmet|lost|missed|capacity|saving|savings|reduction|avoided|efficiency|multiplier|elasticity)/i;
const WORLD_EXCLUSION_RE =
  /(world|social|community|public|external|carbon|emission|pollution|environment|beneficiar|society|環境|社會|外部|碳排)/i;
const STOCK_EXCLUSION_RE =
  /(cashbalance|bankbalance|reserve|reserves|cumulative|accumulated|cashonhand|runway|networth|equity|balance)/i;
const PROFIT_EXCLUSION_RE = /(profit|netincome|ebitda|surplus|netmargin|淨利|利潤|盈餘)/i;

const ALL_ROLE_SYMBOL_SET = new Set(Object.values(ROLE_SYMBOLS));

function collectUnitTokens(unitStr, target) {
  if (!unitStr || typeof unitStr !== "string") return;
  unitStr
    .split(/[^A-Za-z0-9_]+/)
    .filter(Boolean)
    .forEach(part => {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(part)) target.add(part);
    });
}

function buildAllowedUnitSet(existingNodes, draftFactors, orgCurrency) {
  const units = new Set([...KNOWN_CURRENCIES, ...KNOWN_UNIT_TOKENS]);
  collectUnitTokens(orgCurrency, units);
  (existingNodes || []).forEach(n => collectUnitTokens(n?.unit, units));
  (draftFactors || []).forEach(f => collectUnitTokens(f?.unit, units));
  return units;
}

function unwrapParens(node) {
  let cur = node;
  while (cur && cur.isParenthesisNode) cur = cur.content;
  return cur;
}

function isNumericMathNode(node) {
  const unwrapped = unwrapParens(node);
  if (!unwrapped) return false;
  if (unwrapped.isConstantNode && typeof unwrapped.value === "number") return true;
  if (
    unwrapped.isOperatorNode &&
    unwrapped.isUnary() &&
    (unwrapped.op === "-" || unwrapped.op === "+") &&
    unwrapped.args[0]?.isConstantNode &&
    typeof unwrapped.args[0].value === "number"
  ) {
    return true;
  }
  return false;
}

function isImplicitUnitLiteral(node, path, parent) {
  return Boolean(
    node &&
      node.isSymbolNode &&
      parent &&
      parent.isOperatorNode &&
      parent.op === "*" &&
      parent.implicit === true &&
      path === "args[1]" &&
      parent.args &&
      parent.args[0] &&
      parent.args[0].isConstantNode
  );
}

/**
 * Detects undelayed self-references to `symbol` inside `formula` using the mathjs AST.
 * Returns a safe delay()-wrapped transformation and a human-readable suggestion.
 */
export function detectAndRepairSelfReference(symbol, formula) {
  const raw = String(formula ?? "").trim() || "0";
  let tree;
  try {
    tree = parse(raw);
  } catch (error) {
    return {
      hasSelfReference: false,
      undelayedCount: 0,
      repairedFormula: raw,
      suggestion: null,
      parseError: error.message
    };
  }

  let delayStepNode = new SymbolNode("dt");
  let delayInitNode = new ConstantNode(0);

  tree.traverse(node => {
    if (
      node.isFunctionNode &&
      node.fn?.name === "delay" &&
      Array.isArray(node.args) &&
      node.args.length >= 2 &&
      node.args[0]?.isSymbolNode &&
      node.args[0].name === symbol
    ) {
      delayStepNode = node.args[1].cloneDeep();
      if (
        node.args.length >= 3 &&
        (isNumericMathNode(node.args[2]) ||
          (node.args[2]?.isSymbolNode && node.args[2].name === "best_guess"))
      ) {
        delayInitNode = node.args[2].cloneDeep();
      }
    }
  });

  let undelayedCount = 0;
  const transformed = tree.transform((node, path, parent) => {
    if (
      node.isSymbolNode &&
      node.name === symbol &&
      !(parent && parent.isFunctionNode && path === "fn") &&
      !(parent && parent.isFunctionNode && parent.fn?.name === "delay" && path === "args[0]")
    ) {
      undelayedCount++;
      if (parent && parent.isFunctionNode && parent.fn?.name === "delay" && path === "args[2]") {
        return delayInitNode.cloneDeep();
      }
      return new FunctionNode(new SymbolNode("delay"), [
        new SymbolNode(symbol),
        delayStepNode.cloneDeep(),
        delayInitNode.cloneDeep()
      ]);
    }
    return node;
  });

  if (undelayedCount === 0) {
    return {
      hasSelfReference: false,
      undelayedCount: 0,
      repairedFormula: raw,
      suggestion: null,
      parseError: null
    };
  }

  const repairedFormula = transformed.toString();
  const stepStr = delayStepNode.toString();
  const initStr = delayInitNode.toString();
  return {
    hasSelfReference: true,
    undelayedCount,
    repairedFormula,
    suggestion: `Wrap self-reference "${symbol}" in delay(${symbol}, ${stepStr}, ${initStr}) to prevent a circular dependency.`,
    parseError: null
  };
}

function analyzeFormulaSymbolsMathjs(rawFormula, allowedUnits) {
  const meta = {
    usedSymbols: new Set(),
    divisorSymbols: new Set(),
    delayInitialSymbols: new Set(),
    nonDelayInitialSymbols: new Set(),
    additivePairs: [],
    topLevelAdditiveSymbols: new Set()
  };

  let tree;
  try {
    tree = parse(String(rawFormula ?? "").trim() || "0");
  } catch (error) {
    return { meta, parseError: error.message };
  }

  const isModelSymbol = name => {
    if (!name || name.startsWith("$")) return false;
    if (BUILTIN_SCOPE_SYMBOLS.has(name)) return false;
    if (allowedUnits.has(name)) return false;
    return true;
  };

  const collectTopAdditive = node => {
    const u = unwrapParens(node);
    if (!u) return;
    if (u.isOperatorNode && (u.op === "+" || u.op === "-") && u.args.length === 2) {
      collectTopAdditive(u.args[0]);
      collectTopAdditive(u.args[1]);
      return;
    }
    if (u.isSymbolNode && isModelSymbol(u.name)) {
      meta.topLevelAdditiveSymbols.add(u.name);
    }
  };
  collectTopAdditive(tree);

  const walk = (node, parent, path, inDivisor, inDelayInitial) => {
    if (!node) return;
    if (node.isParenthesisNode) {
      walk(node.content, node, "content", inDivisor, inDelayInitial);
      return;
    }
    if (node.isSymbolNode) {
      if (parent && parent.isFunctionNode && path === "fn") return;
      if (isImplicitUnitLiteral(node, path, parent)) return;
      if (isModelSymbol(node.name)) {
        meta.usedSymbols.add(node.name);
        if (inDivisor) meta.divisorSymbols.add(node.name);
        if (inDelayInitial) meta.delayInitialSymbols.add(node.name);
        else meta.nonDelayInitialSymbols.add(node.name);
      }
      return;
    }
    if (node.isOperatorNode) {
      if ((node.op === "+" || node.op === "-") && node.args.length === 2) {
        const l = unwrapParens(node.args[0]);
        const r = unwrapParens(node.args[1]);
        if (l?.isSymbolNode && r?.isSymbolNode && isModelSymbol(l.name) && isModelSymbol(r.name)) {
          meta.additivePairs.push([l.name, r.name]);
        }
      }
      node.args.forEach((arg, idx) => {
        const nextDivisor =
          inDivisor || ((node.op === "/" || node.op === "%") && idx === 1);
        walk(arg, node, `args[${idx}]`, nextDivisor, inDelayInitial);
      });
      return;
    }
    if (node.isFunctionNode) {
      const isDelay = node.fn?.name === "delay";
      (node.args || []).forEach((arg, idx) => {
        walk(arg, node, `args[${idx}]`, inDivisor, isDelay && idx === 2);
      });
      return;
    }
    if (node.isConditionalNode) {
      walk(node.condition, node, "condition", false, inDelayInitial);
      walk(node.trueExpr, node, "trueExpr", inDivisor, inDelayInitial);
      walk(node.falseExpr, node, "falseExpr", inDivisor, inDelayInitial);
    }
  };

  walk(tree, null, "", false, false);
  return { meta, parseError: null };
}

/**
 * Extracts all model factor identifier tokens referenced by a formula,
 * excluding mathjs function callees, built-in variables/constants, and unit literals.
 */
export function extractFormulaSymbols(formula, options = {}) {
  const allowedUnits =
    options.allowedUnits instanceof Set
      ? options.allowedUnits
      : buildAllowedUnitSet(options.existingNodes, options.draftFactors, options.orgCurrency);
  return [...analyzeFormulaSymbolsMathjs(formula, allowedUnits).meta.usedSymbols];
}

function repairPhantomDelayInitialsMathjs(rawFormula, phantomSet, knownNumericConstants) {
  let tree;
  try {
    tree = parse(String(rawFormula ?? "").trim() || "0");
  } catch {
    return { formula: rawFormula, replaced: [] };
  }

  const replaced = [];
  const transformed = tree.transform((node, path, parent) => {
    if (
      parent &&
      parent.isFunctionNode &&
      parent.fn?.name === "delay" &&
      path === "args[2]" &&
      node.isSymbolNode &&
      node.name !== "best_guess"
    ) {
      if (phantomSet.has(node.name)) {
        replaced.push(node.name);
        return new ConstantNode(0);
      }
      if (knownNumericConstants.has(node.name)) {
        replaced.push(node.name);
        return new ConstantNode(Number(knownNumericConstants.get(node.name)));
      }
    }
    return node;
  });

  if (!replaced.length) return { formula: rawFormula, replaced: [] };
  return { formula: transformed.toString(), replaced };
}

function humanizeSymbol(symbol) {
  const spaced = String(symbol || "")
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
  if (!spaced) return String(symbol || "");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

function inferStubDefaultFormula(symbol, usedAsDivisor) {
  if (usedAsDivisor) return "1";
  if (RATE_SYMBOL_RE.test(symbol)) return "0.05";
  return "0";
}

function inferStubUnit(symbol, referencingEntries, unitBySymbol, orgCurrency) {
  for (const entry of referencingEntries) {
    for (const [a, b] of entry.meta.additivePairs) {
      const sibling = a === symbol ? b : b === symbol ? a : null;
      if (sibling) {
        const siblingUnit = unitBySymbol.get(sibling);
        if (siblingUnit) return siblingUnit;
      }
    }
    if (entry.unit && entry.meta.topLevelAdditiveSymbols.has(symbol)) {
      return entry.unit;
    }
  }
  if (MONETARY_SYMBOL_RE.test(symbol) && !RATE_SYMBOL_RE.test(symbol)) {
    for (const entry of referencingEntries) {
      if (
        entry.unit &&
        KNOWN_CURRENCIES.has(entry.unit) &&
        !entry.usedKnownUnits.some(u => KNOWN_CURRENCIES.has(u))
      ) {
        return entry.unit;
      }
    }
    if (orgCurrency && referencingEntries.some(e => e.unit === orgCurrency)) {
      return orgCurrency;
    }
  }
  return "";
}

function isNonCurrencyPhysicalUnit(unit, orgCurrency) {
  const u = String(unit || "").trim();
  if (!u) return false;
  if (u === orgCurrency || KNOWN_CURRENCIES.has(u)) return false;
  return true;
}

function classifyRoleCandidate(factor, orgCurrency) {
  if (!factor || !factor.symbol || ALL_ROLE_SYMBOL_SET.has(factor.symbol)) return null;
  if (factor.isHourlyCost) return null;
  if (isNonCurrencyPhysicalUnit(factor.unit, orgCurrency)) return null;

  const combined = `${factor.symbol} ${factor.name || ""}`;
  if (WORLD_EXCLUSION_RE.test(combined)) return null;
  if (STOCK_EXCLUSION_RE.test(combined)) return null;
  if (CAMEL_PER_UNIT_RE.test(factor.symbol) || PER_UNIT_OR_RATE_EXCLUSION_RE.test(combined)) return null;
  if (PROFIT_EXCLUSION_RE.test(combined)) return null;

  if (COST_POSITIVE_RE.test(combined)) return "cost";
  if (REVENUE_POSITIVE_RE.test(combined)) return "revenue";
  return null;
}

function selectMaximalSinks(candidateSymbols, depsBySymbol) {
  const candidateSet = new Set(candidateSymbols);
  const isUsedByAnotherCandidate = sym => {
    for (const other of candidateSet) {
      if (other === sym) continue;
      const visited = new Set();
      const stack = [...(depsBySymbol.get(other) || [])];
      while (stack.length) {
        const cur = stack.pop();
        if (cur === sym) return true;
        if (visited.has(cur)) continue;
        visited.add(cur);
        const next = depsBySymbol.get(cur);
        if (next) {
          for (const dep of next) stack.push(dep);
        }
      }
    }
    return false;
  };
  const sinks = candidateSymbols.filter(sym => !isUsedByAnotherCandidate(sym));
  return sinks.length > 0 ? sinks : candidateSymbols;
}

function isEmptyOrZeroFormula(formula) {
  const trimmed = String(formula ?? "").trim();
  return !trimmed || /^0+(\.0+)?$/.test(trimmed);
}

function formatRoleTerm(factor, roleUnit) {
  const factorUnit = String(factor.unit || "").trim();
  if (roleUnit && !factorUnit) {
    return `${factor.symbol} * (1 ${roleUnit})`;
  }
  return factor.symbol;
}

/**
 * Deterministic client-side AST linter & auto-repair for AI model drafts.
 *
 * Catches and repairs (when `autoRepair !== false`):
 * 1. Self-referential cycles without delay()
 * 2. Phantom undefined symbols not present in existingNodes or draft.factors[]
 * 3. Disconnected organization role factors when changesToExisting leaves them unwired
 *
 * Pure and idempotent: never mutates its input.
 */
export function lintModelDraft(draft, existingNodes = [], options = {}) {
  const autoRepair = options.autoRepair !== false;
  const cloned = {
    ...(draft || {}),
    ...(Array.isArray(draft?.questions) ? { questions: draft.questions.map(q => ({ ...q })) } : {}),
    ...(Array.isArray(draft?.groups) ? { groups: [...draft.groups] } : {}),
    factors: Array.isArray(draft?.factors) ? draft.factors.map(f => ({ ...f })) : [],
    changesToExisting: Array.isArray(draft?.changesToExisting)
      ? draft.changesToExisting.map(c => ({ ...c }))
      : []
  };

  const issues = [];
  const repairs = [];
  const blockingProblems = [];
  const suggestedRoleWirings = [];

  if (cloned.kind && cloned.kind !== "draft") {
    return {
      draft: cloned,
      repaired: false,
      issues,
      repairs,
      blockingProblems,
      suggestedRoleWirings
    };
  }

  const existingBySymbol = new Map();
  (existingNodes || []).forEach(n => {
    if (n && n.symbol) existingBySymbol.set(n.symbol, n);
  });

  const inferredOrgCurrency =
    options.orgCurrency ||
    existingBySymbol.get(ROLE_SYMBOLS.orgBenefit)?.unit ||
    existingBySymbol.get(ROLE_SYMBOLS.orgCost)?.unit ||
    existingBySymbol.get(ROLE_SYMBOLS.averageEffortCostPerHour)?.unit ||
    "";

  // Pass 1: Detect and repair self-referential formulas without delay()
  cloned.factors.forEach(factor => {
    if (!factor || !factor.symbol) return;
    const before = String(factor.formula ?? "").trim() || "0";
    const analysis = detectAndRepairSelfReference(factor.symbol, before);
    if (analysis.parseError) {
      const msg = `The formula of "${factor.symbol}" could not be parsed: ${analysis.parseError}`;
      issues.push({
        code: "UNPARSEABLE_FORMULA",
        severity: "error",
        symbol: factor.symbol,
        message: msg,
        suggestion: `Fix the syntax error in "${factor.symbol}" (${analysis.parseError}).`,
        repaired: false
      });
      blockingProblems.push(msg);
      return;
    }
    if (analysis.hasSelfReference) {
      const suggestion =
        analysis.suggestion || `Use delay(${factor.symbol}, dt, 0) instead of ${factor.symbol}.`;
      issues.push({
        code: "SELF_REFERENCE_WITHOUT_DELAY",
        severity: "error",
        symbol: factor.symbol,
        message: `Factor "${factor.symbol}" references itself without delay(), which causes a circular dependency.`,
        suggestion,
        repaired: autoRepair,
        details: { before, after: analysis.repairedFormula, count: analysis.undelayedCount }
      });
      if (autoRepair) {
        factor.formula = analysis.repairedFormula;
        repairs.push({
          code: "SELF_REFERENCE_WRAPPED",
          symbol: factor.symbol,
          before,
          after: analysis.repairedFormula,
          message: `Wrapped undelayed self-reference in "${factor.symbol}" with delay().`
        });
      } else {
        blockingProblems.push(
          `Factor "${factor.symbol}" references itself without delay(). ${suggestion}`
        );
      }
    }
  });

  cloned.changesToExisting.forEach(change => {
    if (!change || !change.symbol) return;
    const before = String(change.newFormula ?? "").trim() || "0";
    const analysis = detectAndRepairSelfReference(change.symbol, before);
    if (analysis.parseError) {
      const msg = `The updated formula of "${change.symbol}" could not be parsed: ${analysis.parseError}`;
      issues.push({
        code: "UNPARSEABLE_FORMULA",
        severity: "error",
        symbol: change.symbol,
        message: msg,
        suggestion: `Fix the syntax error in "${change.symbol}" (${analysis.parseError}).`,
        repaired: false
      });
      blockingProblems.push(msg);
      return;
    }
    if (analysis.hasSelfReference) {
      const suggestion =
        analysis.suggestion || `Use delay(${change.symbol}, dt, 0) instead of ${change.symbol}.`;
      issues.push({
        code: "SELF_REFERENCE_WITHOUT_DELAY",
        severity: "error",
        symbol: change.symbol,
        message: `Updated formula for "${change.symbol}" references itself without delay(), which causes a circular dependency.`,
        suggestion,
        repaired: autoRepair,
        details: { before, after: analysis.repairedFormula, count: analysis.undelayedCount }
      });
      if (autoRepair) {
        change.newFormula = analysis.repairedFormula;
        repairs.push({
          code: "SELF_REFERENCE_WRAPPED",
          symbol: change.symbol,
          before,
          after: analysis.repairedFormula,
          message: `Wrapped undelayed self-reference in "${change.symbol}" with delay().`
        });
      } else {
        blockingProblems.push(
          `Updated formula for "${change.symbol}" references itself without delay(). ${suggestion}`
        );
      }
    }
  });

  // Pass 2: Extract formula identifiers and detect/stub phantom undefined symbols
  const allowedUnits = buildAllowedUnitSet(existingNodes, cloned.factors, inferredOrgCurrency);
  const knownSymbols = new Set();
  const unitBySymbol = new Map();
  const knownNumericConstants = new Map();

  (existingNodes || []).forEach(n => {
    if (!n || !n.symbol) return;
    knownSymbols.add(n.symbol);
    if (n.unit) unitBySymbol.set(n.symbol, n.unit);
    const fStr = String(n.symbolFormula ?? n.formula ?? "").trim();
    if (/^-?\d+(\.\d+)?$/.test(fStr)) knownNumericConstants.set(n.symbol, fStr);
  });
  cloned.factors.forEach(f => {
    if (!f || !f.symbol) return;
    knownSymbols.add(f.symbol);
    if (f.unit) unitBySymbol.set(f.symbol, f.unit);
    const fStr = String(f.formula ?? "").trim();
    if (/^-?\d+(\.\d+)?$/.test(fStr)) knownNumericConstants.set(f.symbol, fStr);
  });

  const formulaEntries = [];
  const phantomOrder = [];
  const phantomMeta = new Map();

  const registerFormulaEntry = entry => {
    formulaEntries.push(entry);
    entry.meta.usedSymbols.forEach(sym => {
      if (knownSymbols.has(sym)) return;
      if (!phantomMeta.has(sym)) {
        phantomOrder.push(sym);
        phantomMeta.set(sym, {
          referencedBy: new Set(),
          usedAsDivisor: false,
          usedOutsideDelayInit: false,
          usedInDelayInit: false,
          entries: []
        });
      }
      const pm = phantomMeta.get(sym);
      pm.referencedBy.add(entry.ownerSymbol);
      if (entry.meta.divisorSymbols.has(sym)) pm.usedAsDivisor = true;
      if (entry.meta.nonDelayInitialSymbols.has(sym)) pm.usedOutsideDelayInit = true;
      if (entry.meta.delayInitialSymbols.has(sym)) pm.usedInDelayInit = true;
      pm.entries.push(entry);
    });
  };

  cloned.factors.forEach(factor => {
    if (!factor || !factor.symbol) return;
    const { meta, parseError } = analyzeFormulaSymbolsMathjs(factor.formula, allowedUnits);
    if (parseError) return;
    const usedKnownUnits = [...meta.usedSymbols].map(s => unitBySymbol.get(s) || "").filter(Boolean);
    registerFormulaEntry({
      ownerSymbol: factor.symbol,
      unit: factor.unit || "",
      meta,
      usedKnownUnits,
      targetKind: "factor",
      factorRef: factor
    });
  });

  cloned.changesToExisting.forEach(change => {
    if (!change || !change.symbol) return;
    const { meta, parseError } = analyzeFormulaSymbolsMathjs(change.newFormula, allowedUnits);
    if (parseError) return;
    const existingUnit = existingBySymbol.get(change.symbol)?.unit || "";
    const usedKnownUnits = [...meta.usedSymbols].map(s => unitBySymbol.get(s) || "").filter(Boolean);
    registerFormulaEntry({
      ownerSymbol: change.symbol,
      unit: existingUnit,
      meta,
      usedKnownUnits,
      targetKind: "change",
      changeRef: change
    });
  });

  const phantomSet = new Set(phantomOrder);

  if (autoRepair) {
    formulaEntries.forEach(entry => {
      if (!entry.meta.delayInitialSymbols.size) return;
      const before =
        entry.targetKind === "factor" ? entry.factorRef.formula : entry.changeRef.newFormula;
      const fixed = repairPhantomDelayInitialsMathjs(before, phantomSet, knownNumericConstants);
      if (fixed.replaced.length) {
        if (entry.targetKind === "factor") entry.factorRef.formula = fixed.formula;
        else entry.changeRef.newFormula = fixed.formula;
        repairs.push({
          code: "DELAY_INITIAL_REPAIRED",
          symbol: entry.ownerSymbol,
          before,
          after: fixed.formula,
          message: `Replaced non-numeric delay() initial value (${fixed.replaced.join(", ")}) in "${entry.ownerSymbol}" with a numeric literal.`
        });
      }
    });
  }

  phantomOrder.forEach(phantomSym => {
    const pm = phantomMeta.get(phantomSym);
    const refs = [...pm.referencedBy];
    const onlyInDelayInit = pm.usedInDelayInit && !pm.usedOutsideDelayInit;

    issues.push({
      code: "PHANTOM_SYMBOL",
      severity: "error",
      symbol: phantomSym,
      message: `Formula(s) in ${refs.map(r => `"${r}"`).join(", ")} reference undefined symbol "${phantomSym}".`,
      suggestion: onlyInDelayInit
        ? `Replace "${phantomSym}" inside delay() with a numeric initial value such as 0.`
        : `Define "${phantomSym}" as a constant factor in the draft or remove it from the formula.`,
      repaired: autoRepair,
      details: { referencedBy: refs, onlyInDelayInit }
    });

    if (autoRepair) {
      if (!onlyInDelayInit) {
        const defaultFormula = inferStubDefaultFormula(phantomSym, pm.usedAsDivisor);
        const inferredUnit = inferStubUnit(phantomSym, pm.entries, unitBySymbol, inferredOrgCurrency);
        const stubGroup = "Assumptions";
        if (Array.isArray(cloned.groups) && !cloned.groups.includes(stubGroup)) {
          cloned.groups.push(stubGroup);
        }

        cloned.factors.push({
          name: humanizeSymbol(phantomSym),
          symbol: phantomSym,
          formula: defaultFormula,
          unit: inferredUnit,
          group: stubGroup,
          explanation: `Auto-generated constant placeholder for undefined symbol "${phantomSym}" referenced by ${refs.join(", ")}.`,
          isEstimate: true,
          estimateReasoning: `Auto-stubbed by draft linter because "${phantomSym}" was referenced without a definition; replace with your actual value.`,
          isHourlyCost: false
        });
        knownSymbols.add(phantomSym);
        if (inferredUnit) unitBySymbol.set(phantomSym, inferredUnit);

        repairs.push({
          code: "PHANTOM_SYMBOL_STUBBED",
          symbol: phantomSym,
          addedSymbol: phantomSym,
          after: defaultFormula,
          message: `Auto-stubbed missing constant "${phantomSym}" = ${defaultFormula}${inferredUnit ? ` ${inferredUnit}` : ""}.`
        });
      }
    } else {
      blockingProblems.push(
        `Undefined symbol "${phantomSym}" is referenced by ${refs.join(", ")} but is not defined in the model or draft.`
      );
    }
  });

  // Pass 3: Detect disconnected organization role factors when changesToExisting leaves them unwired
  const existingChangeSymbols = new Set(cloned.changesToExisting.map(c => c.symbol));
  const changesWereEmpty = cloned.changesToExisting.length === 0;

  const depsByDraftSymbol = new Map();
  cloned.factors.forEach(factor => {
    if (!factor || !factor.symbol) return;
    const { meta } = analyzeFormulaSymbolsMathjs(factor.formula, allowedUnits);
    depsByDraftSymbol.set(factor.symbol, meta.usedSymbols);
  });

  const revenueCandidates = [];
  const costCandidates = [];
  cloned.factors.forEach(factor => {
    const cls = classifyRoleCandidate(factor, inferredOrgCurrency);
    if (cls === "revenue") revenueCandidates.push(factor);
    else if (cls === "cost") costCandidates.push(factor);
  });

  const factorBySymbol = new Map(cloned.factors.map(f => [f.symbol, f]));
  const revenueSinks = selectMaximalSinks(
    revenueCandidates.map(f => f.symbol),
    depsByDraftSymbol
  )
    .map(s => factorBySymbol.get(s))
    .filter(Boolean);

  const costSinks = selectMaximalSinks(
    costCandidates.map(f => f.symbol),
    depsByDraftSymbol
  )
    .map(s => factorBySymbol.get(s))
    .filter(Boolean);

  const maybeWireRole = (roleSymbol, sinks, kind) => {
    if (!sinks.length) return;
    const existingRole = existingBySymbol.get(roleSymbol);
    if (!existingRole) return;
    if (existingChangeSymbols.has(roleSymbol)) return;

    const existingFormula = String(existingRole.symbolFormula ?? existingRole.formula ?? "").trim();
    const roleIsBlank = isEmptyOrZeroFormula(existingFormula);
    const existingUsed = analyzeFormulaSymbolsMathjs(existingFormula, allowedUnits).meta.usedSymbols;
    const unwiredSinks = sinks.filter(f => !existingUsed.has(f.symbol));
    if (!unwiredSinks.length) return;

    if (!changesWereEmpty && !roleIsBlank) return;

    const roleUnit = existingRole.unit || inferredOrgCurrency || "";
    const sinkTerms = unwiredSinks.map(f => formatRoleTerm(f, roleUnit));
    let newFormula;

    if (kind === "cost") {
      const hasActionCostRoles =
        existingBySymbol.has(ROLE_SYMBOLS.spending) &&
        existingBySymbol.has(ROLE_SYMBOLS.effort) &&
        existingBySymbol.has(ROLE_SYMBOLS.averageEffortCostPerHour);
      if (roleIsBlank) {
        const directCostExpr = hasActionCostRoles
          ? "oneTimeSpending + oneTimeEffort / (1 workhour) * averageEffortCostPerHour"
          : "";
        newFormula = directCostExpr
          ? `${sinkTerms.join(" + ")} + ${directCostExpr}`
          : sinkTerms.join(" + ");
      } else {
        newFormula = `${existingFormula} + ${sinkTerms.join(" + ")}`;
      }
    } else {
      newFormula = roleIsBlank
        ? sinkTerms.join(" + ")
        : `${existingFormula} + ${sinkTerms.join(" + ")}`;
    }

    const wiredSymbols = unwiredSinks.map(f => f.symbol);
    const explanation =
      kind === "benefit"
        ? `Auto-wired drafted revenue factor(s) (${wiredSymbols.join(", ")}) into organization benefit so actions produce non-zero leverage.`
        : `Auto-wired drafted cost factor(s) (${wiredSymbols.join(", ")}) into organization cost so actions reflect operating and direct costs.`;

    const suggestedChange = {
      symbol: roleSymbol,
      newFormula,
      explanation
    };
    suggestedRoleWirings.push(suggestedChange);

    issues.push({
      code: "DISCONNECTED_ROLE_FACTORS",
      severity: "warning",
      symbol: roleSymbol,
      message: `Draft defines ${kind === "benefit" ? "revenue" : "cost"} factor(s) (${wiredSymbols.join(", ")}) without wiring them into "${roleSymbol}".`,
      suggestion: `Wire "${roleSymbol}" = ${newFormula}.`,
      repaired: autoRepair,
      details: { wiredSymbols, newFormula }
    });

    if (autoRepair) {
      cloned.changesToExisting.push(suggestedChange);
      existingChangeSymbols.add(roleSymbol);
      repairs.push({
        code: "ROLE_FACTOR_WIRED",
        symbol: roleSymbol,
        before: existingFormula || "0",
        after: newFormula,
        wiredSymbols,
        message: `Connected ${wiredSymbols.join(", ")} to "${roleSymbol}".`
      });
    }
  };

  maybeWireRole(ROLE_SYMBOLS.orgBenefit, revenueSinks, "benefit");
  maybeWireRole(ROLE_SYMBOLS.orgCost, costSinks, "cost");

  return {
    draft: cloned,
    repaired: repairs.length > 0,
    issues,
    repairs,
    blockingProblems,
    suggestedRoleWirings
  };
}

export function repairModelDraft(draft, existingNodes = [], options = {}) {
  return lintModelDraft(draft, existingNodes, { ...options, autoRepair: true });
}
