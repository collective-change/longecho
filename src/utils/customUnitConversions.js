import { create, all } from "mathjs";

export const UNIT_NAME_RE = /^[A-Za-z][A-Za-z0-9]*$/;
export const TARGET_UNIT_EXPR_RE = /^[A-Za-z0-9/*^()\s-]+$/;
const TOKEN_RE = /[A-Za-z][A-Za-z0-9]*/g;

export const MIPA_BUILTIN_UNITS = new Set([
  "person",
  "persons",
  "people",
  "user",
  "users",
  "workhour",
  "workhours",
  "operation",
  "operations",
  "ops",
  "organization",
  "organizations",
  "org",
  "orgs",
  "company",
  "companies",
  "baseproduct",
  "baseproducts",
  "baseProduct",
  "baseProducts",
  "bp",
  "sku",
  "skus",
  "count",
  "counts",
  "unit",
  "units",
  "piece",
  "pieces"
]);

export const RESERVED_IDENTIFIERS = new Set([
  "delay",
  "dt",
  "best_guess",
  "getSimDayOfWeek",
  "getSimMonth",
  "getSimCalendarMonth",
  "getSimYear",
  "valueInUnit",
  "true",
  "false",
  "NaN",
  "Infinity",
  "in",
  "to",
  "and",
  "or",
  "not",
  "xor",
  "mod",
  "end"
]);

const READONLY_BASE_MATH_KEY = Symbol.for(
  "mipa.customUnitConversions.readonlyBaseMath"
);

// Read-only mathjs instance used strictly for checking built-in unit/symbol names
// and parsing target unit expressions. Never mutated; initialized lazily and
// cached so importing this module (e.g. from calcWorker) adds zero startup cost.
function getBaseMath() {
  if (!globalThis[READONLY_BASE_MATH_KEY]) {
    globalThis[READONLY_BASE_MATH_KEY] = create(all);
  }
  return globalThis[READONLY_BASE_MATH_KEY];
}

/**
 * Returns true if `name` collides with a built-in Math.js unit/symbol,
 * a built-in Mipa unit, a reserved formula identifier, or an extra known unit
 * (e.g. an organization currency code).
 *
 * @param {string} name
 * @param {Set<string>|string[]} [extraKnownUnits]
 * @returns {boolean}
 */
export function isBuiltInOrReservedUnitName(name, extraKnownUnits) {
  if (!name || typeof name !== "string") return false;
  if (RESERVED_IDENTIFIERS.has(name) || MIPA_BUILTIN_UNITS.has(name)) {
    return true;
  }
  if (extraKnownUnits) {
    if (extraKnownUnits instanceof Set && extraKnownUnits.has(name)) return true;
    if (Array.isArray(extraKnownUnits) && extraKnownUnits.includes(name)) return true;
  }
  const baseMath = getBaseMath();
  if (name in baseMath) {
    return true;
  }
  try {
    baseMath.unit(name);
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalizes an alias list from either an array of strings or a comma-separated string.
 * Preserves order, trims whitespace, and removes empty entries and duplicates.
 *
 * @param {string[]|string|null|undefined} aliases
 * @returns {string[]}
 */
export function parseAliasesInput(aliases) {
  const rawList = Array.isArray(aliases)
    ? aliases
    : typeof aliases === "string"
      ? aliases.split(",")
      : [];

  const seen = new Set();
  const result = [];
  for (const item of rawList) {
    const trimmed = String(item ?? "").trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * Normalizes a single custom unit conversion rule into canonical shape.
 *
 * @param {object} raw
 * @returns {{ fromUnit: string, toUnit: string, ratio: number, aliases: string[] }}
 */
export function normalizeCustomUnitConversion(raw) {
  const fromUnit = String(raw?.fromUnit ?? "").trim();
  const toUnit = String(raw?.toUnit ?? "").trim();
  const rawRatio = raw?.ratio;
  const ratio =
    rawRatio === "" || rawRatio === null || rawRatio === undefined
      ? NaN
      : Number(rawRatio);
  const aliases = parseAliasesInput(raw?.aliases).filter(a => a !== fromUnit);
  return {
    fromUnit,
    toUnit,
    ratio,
    aliases
  };
}

/**
 * Normalizes a list of custom unit conversion rules.
 *
 * @param {unknown} list
 * @returns {Array<{ fromUnit: string, toUnit: string, ratio: number, aliases: string[] }>}
 */
export function normalizeCustomUnitConversions(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(item => item && typeof item === "object")
    .map(normalizeCustomUnitConversion);
}

function isValidTargetUnitExpression(toUnit) {
  if (!TARGET_UNIT_EXPR_RE.test(toUnit) || !/[A-Za-z]/.test(toUnit)) {
    return false;
  }
  if (/^\s*[-+\d*/^)]/.test(toUnit)) {
    return false;
  }
  try {
    const parsed = getBaseMath().parse(toUnit);
    // Disallow implicit multiplication with bare numeric factors inside target expr
    let hasDisallowedNumber = false;
    parsed.traverse((node, path, parent) => {
      if (node.isConstantNode) {
        const isExponent = parent && parent.isOperatorNode && parent.op === "^" && path === "args[1]";
        const isNegatedExponent =
          parent &&
          parent.isOperatorNode &&
          parent.op === "-" &&
          parent.args.length === 1;
        if (!isExponent && !isNegatedExponent) {
          hasDisallowedNumber = true;
        }
      }
    });
    return !hasDisallowedNumber;
  } catch {
    return false;
  }
}

function findCyclePath(remainingKeys, deps) {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map();
  const stack = [];
  for (const key of remainingKeys) color.set(key, WHITE);

  function dfs(u) {
    color.set(u, GRAY);
    stack.push(u);
    for (const v of deps.get(u) || []) {
      if (!color.has(v)) continue;
      if (color.get(v) === GRAY) {
        const startIdx = stack.indexOf(v);
        return [...stack.slice(startIdx), v];
      }
      if (color.get(v) === WHITE) {
        const found = dfs(v);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(u, BLACK);
    return null;
  }

  for (const key of remainingKeys) {
    if (color.get(key) === WHITE) {
      const found = dfs(key);
      if (found) return found;
    }
  }
  return [...remainingKeys, remainingKeys[0]];
}

/**
 * Validates a collection of custom unit conversion rules, detects duplicates,
 * invalid/reserved identifiers, non-positive ratios, alias collisions, and
 * cyclic dependencies, and computes a topological registration order.
 *
 * @param {unknown} conversions
 * @param {{ extraKnownUnits?: Set<string>|string[] }} [options]
 * @returns {{ valid: boolean, errors: Array<object>, ordered: Array<object>, normalized: Array<object> }}
 */
export function validateCustomUnitConversions(conversions, options = {}) {
  if (conversions === null || conversions === undefined) {
    return { valid: true, errors: [], ordered: [], normalized: [] };
  }
  if (!Array.isArray(conversions)) {
    return {
      valid: false,
      errors: [
        {
          index: -1,
          field: "customUnitConversions",
          code: "invalid_list",
          message: "Custom unit conversions must be an array."
        }
      ],
      ordered: [],
      normalized: []
    };
  }

  const extraKnownUnits = options.extraKnownUnits;
  const normalized = normalizeCustomUnitConversions(conversions);
  const errors = [];
  const seenFromUnits = new Map();
  const claimedNames = new Map(); // name -> { index, fromUnit }

  for (let i = 0; i < normalized.length; i++) {
    const rule = normalized[i];
    const { fromUnit, toUnit, ratio, aliases } = rule;

    if (!fromUnit) {
      errors.push({
        index: i,
        field: "fromUnit",
        code: "from_unit_required",
        message: "Source unit name is required."
      });
    } else if (!UNIT_NAME_RE.test(fromUnit)) {
      errors.push({
        index: i,
        field: "fromUnit",
        code: "from_unit_invalid",
        message: `Source unit "${fromUnit}" must start with a letter and contain only letters and numbers.`
      });
    } else if (isBuiltInOrReservedUnitName(fromUnit, extraKnownUnits)) {
      errors.push({
        index: i,
        field: "fromUnit",
        code: "from_unit_reserved",
        message: `Source unit "${fromUnit}" conflicts with a built-in or reserved unit.`
      });
    } else if (seenFromUnits.has(fromUnit)) {
      errors.push({
        index: i,
        field: "fromUnit",
        code: "from_unit_duplicate",
        message: `Duplicate conversion rule for unit "${fromUnit}".`
      });
    } else {
      seenFromUnits.set(fromUnit, i);
      if (!claimedNames.has(fromUnit)) {
        claimedNames.set(fromUnit, { index: i, fromUnit });
      } else {
        errors.push({
          index: i,
          field: "fromUnit",
          code: "alias_collision",
          message: `Unit "${fromUnit}" collides with an existing unit or alias.`
        });
      }
    }

    if (!toUnit) {
      errors.push({
        index: i,
        field: "toUnit",
        code: "to_unit_required",
        message: "Target unit is required."
      });
    } else if (!isValidTargetUnitExpression(toUnit)) {
      errors.push({
        index: i,
        field: "toUnit",
        code: "to_unit_invalid",
        message: `Target unit "${toUnit}" is not a valid unit expression.`
      });
    }

    if (!Number.isFinite(ratio) || ratio <= 0) {
      errors.push({
        index: i,
        field: "ratio",
        code: "ratio_invalid",
        message: "Conversion ratio must be a finite number greater than 0."
      });
    }

    for (const alias of aliases) {
      if (!UNIT_NAME_RE.test(alias)) {
        errors.push({
          index: i,
          field: "aliases",
          code: "alias_invalid",
          message: `Alias "${alias}" must start with a letter and contain only letters and numbers.`
        });
      } else if (isBuiltInOrReservedUnitName(alias, extraKnownUnits)) {
        errors.push({
          index: i,
          field: "aliases",
          code: "alias_reserved",
          message: `Alias "${alias}" conflicts with a built-in or reserved unit.`
        });
      } else if (claimedNames.has(alias)) {
        errors.push({
          index: i,
          field: "aliases",
          code: "alias_collision",
          message: `Alias "${alias}" collides with another custom unit or alias.`
        });
      } else {
        claimedNames.set(alias, { index: i, fromUnit });
      }
    }
  }

  // Build rule lookup and dependency graph for cycle detection & topological ordering.
  const ruleByFromUnit = new Map();
  const indexByFromUnit = new Map();
  const nameToRuleKey = new Map();

  for (let i = 0; i < normalized.length; i++) {
    const rule = normalized[i];
    if (!rule.fromUnit || !UNIT_NAME_RE.test(rule.fromUnit)) continue;
    if (ruleByFromUnit.has(rule.fromUnit)) continue;
    ruleByFromUnit.set(rule.fromUnit, rule);
    indexByFromUnit.set(rule.fromUnit, i);
    nameToRuleKey.set(rule.fromUnit, rule.fromUnit);
    for (const alias of rule.aliases) {
      if (!nameToRuleKey.has(alias)) {
        nameToRuleKey.set(alias, rule.fromUnit);
      }
    }
  }

  const deps = new Map();
  const dependents = new Map();
  for (const key of ruleByFromUnit.keys()) {
    deps.set(key, new Set());
    dependents.set(key, new Set());
  }

  let hasSelfCycle = false;
  for (const [key, rule] of ruleByFromUnit.entries()) {
    if (!rule.toUnit) continue;
    const tokens = rule.toUnit.match(TOKEN_RE) || [];
    for (const token of tokens) {
      const targetKey = nameToRuleKey.get(token);
      if (!targetKey) continue;
      if (targetKey === key) {
        hasSelfCycle = true;
        errors.push({
          index: indexByFromUnit.get(key),
          field: "toUnit",
          code: "self_cycle",
          cycle: [key, key],
          message: `Unit "${key}" cannot convert to itself.`
        });
      } else {
        deps.get(key).add(targetKey);
        dependents.get(targetKey).add(key);
      }
    }
  }

  // Kahn's topological sort: emit rules with zero unresolved dependencies first
  // so `box -> count` is registered before `pallet -> boxes`.
  const inDegree = new Map();
  const queue = [];
  for (const [key, depSet] of deps.entries()) {
    inDegree.set(key, depSet.size);
    if (depSet.size === 0) {
      queue.push(key);
    }
  }

  const ordered = [];
  while (queue.length > 0) {
    const current = queue.shift();
    ordered.push(ruleByFromUnit.get(current));
    for (const depUser of dependents.get(current)) {
      const nextDeg = inDegree.get(depUser) - 1;
      inDegree.set(depUser, nextDeg);
      if (nextDeg === 0) {
        queue.push(depUser);
      }
    }
  }

  if (ordered.length < ruleByFromUnit.size && !hasSelfCycle) {
    const remainingKeys = Array.from(ruleByFromUnit.keys()).filter(
      k => inDegree.get(k) > 0
    );
    const cycle = findCyclePath(remainingKeys, deps);
    const cycleChain = cycle.join(" -> ");
    const firstKey = cycle[0];
    errors.push({
      index: indexByFromUnit.get(firstKey) ?? 0,
      field: "toUnit",
      code: "cycle_detected",
      cycle,
      message: `Cyclic unit conversion detected: ${cycleChain}`
    });
  }

  return {
    valid: errors.length === 0,
    errors,
    ordered: errors.length === 0 ? ordered : [],
    normalized
  };
}

/**
 * Validates adding or updating a single conversion rule against existing rules.
 *
 * @param {object} candidate
 * @param {Array<object>} [existingRules]
 * @param {{ editingFromUnit?: string|null, extraKnownUnits?: Set<string>|string[] }} [options]
 * @returns {{ valid: boolean, errors: Array<object> }}
 */
export function validateSingleConversionRule(candidate, existingRules = [], options = {}) {
  const existing = normalizeCustomUnitConversions(existingRules);
  const editingFromUnit = options.editingFromUnit || null;
  let targetIndex;
  let combined;

  if (editingFromUnit) {
    targetIndex = existing.findIndex(r => r.fromUnit === editingFromUnit);
    if (targetIndex !== -1) {
      combined = existing.map((r, idx) => (idx === targetIndex ? candidate : r));
    } else {
      targetIndex = existing.length;
      combined = [...existing, candidate];
    }
  } else {
    targetIndex = existing.length;
    combined = [...existing, candidate];
  }

  const result = validateCustomUnitConversions(combined, options);
  const relevantErrors = result.errors.filter(
    err => err.index === targetIndex || err.code === "cycle_detected" || err.code === "self_cycle"
  );

  return {
    valid: result.valid && relevantErrors.length === 0,
    errors: relevantErrors.length > 0 ? relevantErrors : result.errors
  };
}

function formatNumberCompact(n) {
  if (!Number.isFinite(n)) return "";
  return Number(n.toPrecision(6)).toString();
}

/**
 * Builds human-readable instant preview equations for a conversion rule.
 *
 * @param {object} rule
 * @param {number} [sampleQty]
 * @returns {{ baseEquation: string, inverseEquation: string|null, sampleCrossAdd: string }|null}
 */
export function formatConversionPreview(rule, sampleQty = 10) {
  const norm = normalizeCustomUnitConversion(rule);
  if (!norm.fromUnit || !norm.toUnit || !Number.isFinite(norm.ratio) || norm.ratio <= 0) {
    return null;
  }
  const fromDisplay = (norm.aliases && norm.aliases[0]) || norm.fromUnit;
  const ratioStr = formatNumberCompact(norm.ratio);
  const baseEquation = `1 ${norm.fromUnit} = ${ratioStr} ${norm.toUnit}`;

  const isSimpleTarget = UNIT_NAME_RE.test(norm.toUnit);
  const inverseEquation = isSimpleTarget
    ? `1 ${norm.toUnit} = ${formatNumberCompact(1 / norm.ratio)} ${norm.fromUnit}`
    : null;

  const addTargetQty = 2 * norm.ratio;
  const totalFromQty = sampleQty + 2;
  const totalToQty = totalFromQty * norm.ratio;
  const sampleCrossAdd = `${sampleQty} ${fromDisplay} + ${formatNumberCompact(addTargetQty)} ${norm.toUnit} = ${formatNumberCompact(totalFromQty)} ${fromDisplay} (${formatNumberCompact(totalToQty)} ${norm.toUnit})`;

  return {
    baseEquation,
    inverseEquation,
    sampleCrossAdd
  };
}
