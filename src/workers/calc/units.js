import { logger } from "@/utils/logger";
import { validateCustomUnitConversions } from "@/utils/customUnitConversions";

const DIMENSIONLESS_LABELS = new Set(["", "%"]);
const ATOMIC_IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9]*$/;
const ALPHA_ONLY_RE = /^[A-Za-z]+$/;
const ALGEBRAIC_EXPR_RE = /^[A-Za-z0-9_/*^()\s+-]+$/;
const TOKEN_RE = /[A-Za-z][A-Za-z0-9_]*/g;

/**
 * Return true when an error thrown by mathjs evaluation represents a
 * dimensional mismatch (e.g. adding USD + runs, comparing km > USD,
 * or combining a Unit with a bare scalar).
 * @param {unknown} err
 * @returns {boolean}
 */
export function isDimensionalMismatchError(err) {
  const msg = String(err && err.message ? err.message : err);
  if (/Units do not match/i.test(msg)) return true;
  if (/Cannot compare units with different base/i.test(msg)) return true;
  if (
    /Unexpected type of argument in function (addScalar|add|subtract|larger|smaller|largerEq|smallerEq|compare)/i.test(
      msg
    ) &&
    /\bUnit\b/.test(msg)
  ) {
    return true;
  }
  return false;
}

function pascalCaseSanitized(label) {
  const parts = String(label)
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  if (parts.length === 0) return "Custom";
  return parts
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

function isAlgebraicUnitExpression(trimmed) {
  if (!ALGEBRAIC_EXPR_RE.test(trimmed) || !/[A-Za-z]/.test(trimmed)) {
    return false;
  }
  // Treat multi-word labels without algebraic operators (e.g. "customer leads")
  // as a single opaque dimension rather than an implicit product.
  if (!/[/*^]/.test(trimmed) && /\s/.test(trimmed)) {
    return false;
  }
  return true;
}

/**
 * Create a per-engine registry that decomposes composite business unit
 * expressions into atomic dimensions, registers missing tokens dynamically
 * (with singular/plural aliases), and avoids collapsing unknown units to
 * dimensionless scalars.
 *
 * @param {import("mathjs").MathJsInstance} math
 * @param {{ strict?: boolean }} [options]
 */
export function createUnitRegistry(math, options = {}) {
  const strict = options.strict !== false;
  const opaqueCanonicalMap = new Map();
  const resolvedExprMap = new Map();

  function isKnownMathUnit(name) {
    try {
      math.unit(name);
      return true;
    } catch {
      return false;
    }
  }

  function deriveCounterpartAliases(token) {
    if (!ALPHA_ONLY_RE.test(token)) return [];
    const candidates = [];

    if (token.length >= 4 && /ies$/i.test(token)) {
      candidates.push(token.slice(0, -3) + (token.endsWith("IES") ? "Y" : "y"));
    } else if (token.length >= 4 && /(ch|sh|x|z)es$/i.test(token)) {
      candidates.push(token.slice(0, -2));
    } else if (
      token.length >= 3 &&
      token.endsWith("s") &&
      !/(ss|us|is)$/i.test(token)
    ) {
      candidates.push(token.slice(0, -1));
    } else if (
      token.length >= 2 &&
      !token.endsWith("s") &&
      !token.endsWith("S")
    ) {
      if (/[^aeiou]y$/i.test(token)) {
        candidates.push(
          token.slice(0, -1) + (token.endsWith("Y") ? "IES" : "ies")
        );
      } else if (/(ch|sh|x|z)$/i.test(token)) {
        candidates.push(token + "es");
      } else {
        candidates.push(token + "s");
      }
    }

    return candidates.filter(
      alias =>
        alias !== token &&
        alias.length >= 2 &&
        ATOMIC_IDENTIFIER_RE.test(alias) &&
        !(alias in math) &&
        !isKnownMathUnit(alias)
    );
  }

  function registerCanonicalOpaqueUnit(label) {
    if (opaqueCanonicalMap.has(label)) {
      return opaqueCanonicalMap.get(label);
    }
    const base = "mipaDim" + pascalCaseSanitized(label || "Custom");
    let candidate = base;
    let suffix = 2;
    while (candidate in math || isKnownMathUnit(candidate)) {
      candidate = base + suffix;
      suffix += 1;
    }
    math.createUnit(candidate);
    opaqueCanonicalMap.set(label, candidate);
    logger.debug("Registered canonical opaque business dimension", {
      label,
      canonical: candidate
    });
    return candidate;
  }

  function registerAtomicToken(token) {
    // Check known units before `token in math` so built-in units like "min"
    // remain valid time units instead of being treated as math.min.
    if (isKnownMathUnit(token)) {
      return token;
    }

    if (ATOMIC_IDENTIFIER_RE.test(token) && !(token in math)) {
      const aliases = deriveCounterpartAliases(token);
      try {
        if (aliases.length > 0) {
          math.createUnit(token, { aliases });
        } else {
          math.createUnit(token);
        }
        logger.debug("Registered atomic business unit", { unit: token, aliases });
        return token;
      } catch {
        try {
          math.createUnit(token);
          logger.debug("Registered atomic business unit without aliases", {
            unit: token
          });
          return token;
        } catch {
          return registerCanonicalOpaqueUnit(token);
        }
      }
    }

    return registerCanonicalOpaqueUnit(token);
  }

  function resolveLegacyUnitString(trimmed) {
    if (isKnownMathUnit(trimmed)) {
      return trimmed;
    }
    if (ATOMIC_IDENTIFIER_RE.test(trimmed) && !(trimmed in math)) {
      try {
        math.createUnit(trimmed);
        return trimmed;
      } catch {
        return "";
      }
    }
    return "";
  }

  function resolveMathUnitString(unitStr) {
    if (typeof unitStr !== "string") return "";
    const trimmed = unitStr.trim();
    if (DIMENSIONLESS_LABELS.has(trimmed)) return "";
    if (resolvedExprMap.has(trimmed)) {
      return resolvedExprMap.get(trimmed);
    }

    if (!strict) {
      const legacyResolved = resolveLegacyUnitString(trimmed);
      if (legacyResolved) {
        resolvedExprMap.set(trimmed, legacyResolved);
      }
      return legacyResolved;
    }

    if (isKnownMathUnit(trimmed)) {
      resolvedExprMap.set(trimmed, trimmed);
      return trimmed;
    }

    const normalized = /[/*^]/.test(trimmed)
      ? trimmed.replace(/(^|[(\s/*])%(?=$|[\s/*)^])/g, "$11")
      : trimmed;

    if (isAlgebraicUnitExpression(normalized)) {
      const rewritten = normalized.replace(TOKEN_RE, token =>
        registerAtomicToken(token)
      );
      if (isKnownMathUnit(rewritten)) {
        resolvedExprMap.set(trimmed, rewritten);
        return rewritten;
      }
    }

    const canonical = registerCanonicalOpaqueUnit(trimmed);
    resolvedExprMap.set(trimmed, canonical);
    return canonical;
  }

  function registerUnitExpression(unitStr) {
    return Boolean(resolveMathUnitString(unitStr));
  }

  function resolveExpectedUnit(unitStr) {
    const mathUnitStr = resolveMathUnitString(unitStr);
    return mathUnitStr ? math.unit(mathUnitStr) : math.unit("");
  }

  function createUnitValue(value, unitStr) {
    if (math.isUnit(value)) return value;
    const numeric = Number(value);
    const mathUnitStr = resolveMathUnitString(unitStr);
    if (mathUnitStr) {
      return math.unit(numeric, mathUnitStr);
    }
    return numeric;
  }

  function toNumberInUnit(val, unitStr) {
    if (typeof val === "number") return val;
    if (val && typeof val.toNumber === "function") {
      const mathUnitStr = resolveMathUnitString(unitStr);
      if (mathUnitStr) {
        return val.toNumber(mathUnitStr);
      }
      try {
        return val.toNumber();
      } catch {
        return typeof val.toNumeric === "function"
          ? Number(val.toNumeric())
          : Number(val);
      }
    }
    return Number(val);
  }

  function registerCustomUnitConversions(conversions, regOptions = {}) {
    const validation = validateCustomUnitConversions(conversions, regOptions);
    if (!validation.valid) {
      logger.warn("Custom unit conversion validation failed", {
        errorCount: validation.errors.length
      });
      return { valid: false, errors: validation.errors, registered: [] };
    }

    const claimedNames = new Set();
    for (const rule of validation.ordered) {
      claimedNames.add(rule.fromUnit);
      for (const alias of rule.aliases) {
        claimedNames.add(alias);
      }
    }

    const registered = [];
    for (const rule of validation.ordered) {
      const { fromUnit, toUnit, ratio, aliases } = rule;
      let resolvedToUnit = toUnit;
      if (!isKnownMathUnit(toUnit)) {
        resolvedToUnit = resolveMathUnitString(toUnit);
      }
      if (!resolvedToUnit) {
        return {
          valid: false,
          errors: [
            {
              field: "toUnit",
              code: "to_unit_invalid",
              message: `Unable to resolve target unit "${toUnit}".`
            }
          ],
          registered
        };
      }

      const explicitSet = new Set(aliases);
      const autoAliases = deriveCounterpartAliases(fromUnit).filter(
        alias => !explicitSet.has(alias) && !claimedNames.has(alias)
      );
      const mergedAliases = [...aliases, ...autoAliases];
      const definition = `${ratio} ${resolvedToUnit}`;
      const unitOptions =
        mergedAliases.length > 0
          ? { definition, aliases: mergedAliases }
          : { definition };

      try {
        math.createUnit(fromUnit, unitOptions, { override: true });
      } catch (err) {
        logger.warn("Failed to register custom unit conversion", {
          fromUnit,
          toUnit: resolvedToUnit,
          error: err && err.message ? err.message : String(err)
        });
        return {
          valid: false,
          errors: [
            {
              field: "fromUnit",
              code: "registration_failed",
              message: `Failed to register custom unit "${fromUnit}": ${err && err.message ? err.message : String(err)}`
            }
          ],
          registered
        };
      }

      resolvedExprMap.set(fromUnit, fromUnit);
      for (const alias of mergedAliases) {
        resolvedExprMap.set(alias, alias);
      }
      registered.push({
        fromUnit,
        toUnit: resolvedToUnit,
        ratio,
        aliases: mergedAliases
      });
      logger.debug("Registered custom unit conversion", {
        fromUnit,
        toUnit: resolvedToUnit,
        ratio,
        aliases: mergedAliases
      });
    }

    return { valid: true, errors: [], registered };
  }

  function rewriteShadowedUnitSymbols(ast, customVarNames = new Set()) {
    if (!ast || typeof ast.transform !== "function") return ast;
    return ast.transform((node, path, parent) => {
      if (
        node.isSymbolNode &&
        !node.name.startsWith("$") &&
        !customVarNames.has(node.name) &&
        !(parent && parent.isFunctionNode && path === "fn") &&
        !(parent && parent.isAssignmentNode && path === "object") &&
        typeof math[node.name] === "function" &&
        isKnownMathUnit(node.name)
      ) {
        return new math.FunctionNode("unit", [new math.ConstantNode(node.name)]);
      }
      return node;
    });
  }

  function formatExpectedUnitForError(expectedUnit, displayUnit) {
    const raw = expectedUnit ? expectedUnit.toString() : "";
    if (
      raw.includes("mipaDim") &&
      typeof displayUnit === "string" &&
      displayUnit.trim() !== ""
    ) {
      return displayUnit.trim();
    }
    return raw;
  }

  return {
    isKnownMathUnit,
    registerCustomUnitConversions,
    rewriteShadowedUnitSymbols,
    registerUnitExpression,
    resolveMathUnitString,
    resolveExpectedUnit,
    createUnitValue,
    toNumberInUnit,
    formatExpectedUnitForError
  };
}
