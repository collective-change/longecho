import { parse, SymbolNode } from "mathjs";
import { classifyInfluencers, getBlockingAppearances } from "./util-node-operations";

export const BUILTIN_FORMULA_IDENTIFIERS = new Set([
  "delay",
  "min",
  "max",
  "abs",
  "round",
  "sqrt",
  "exp",
  "log",
  "ceil",
  "floor",
  "sign",
  "dt",
  "pi",
  "e",
  "true",
  "false",
  "best_guess"
]);

export const FORMULA_PRIMITIVES = [
  {
    id: "delay",
    label: "delay()",
    snippet: "delay({symbol}, dt, 0)",
    descKey: "formulaChipDelayDesc",
    icon: "history"
  },
  {
    id: "conditional",
    label: "? :",
    snippet: "condition ? 1 : 0",
    descKey: "formulaChipTernaryDesc",
    icon: "alt_route"
  },
  {
    id: "min",
    label: "min()",
    snippet: "min(a, b)",
    descKey: "formulaChipMinDesc",
    icon: "vertical_align_bottom"
  },
  {
    id: "max",
    label: "max()",
    snippet: "max(a, b)",
    descKey: "formulaChipMaxDesc",
    icon: "vertical_align_top"
  },
  {
    id: "abs",
    label: "abs()",
    snippet: "abs(x)",
    descKey: "formulaChipAbsDesc",
    icon: "all_inclusive"
  },
  {
    id: "round",
    label: "round()",
    snippet: "round(x)",
    descKey: "formulaChipRoundDesc",
    icon: "numbers"
  }
];

export const ALLOWED_FORMULA_CHAR_REGEX = /^[a-z0-9 _,=<>/:%\-\(\)\+\^\.\?\*\$]+$/i;

/**
 * Returns any characters in str that are not allowed in a formula.
 * @param {string} str
 * @returns {string[]} Array of unique invalid characters
 */
export function getInvalidFormulaCharacters(str) {
  if (!str) return [];
  const invalid = [];
  const seen = new Set();
  for (const ch of str) {
    if (!ch.match(/[a-z0-9 _,=<>/:%\-\(\)\+\^\.\?\*\$]/i)) {
      if (!seen.has(ch)) {
        seen.add(ch);
        invalid.push(ch);
      }
    }
  }
  return invalid;
}

/**
 * Validate formula syntax with mathjs and inspect variables.
 * @param {string} formula
 * @param {Object} options
 * @param {string[]} [options.availableSymbols] - Symbols available to this factor (self + influencers)
 * @param {Array} [options.allNodes] - All nodes in the model
 * @param {string} [options.currentNodeId] - ID of node being edited
 * @returns {Object}
 */
export function validateFormulaSyntax(formula = "", options = {}) {
  const trimmed = (formula || "").trim();
  if (!trimmed) {
    return {
      valid: true,
      empty: true,
      error: null,
      errorType: null,
      usedSymbols: [],
      unlinkedSymbols: [],
      unknownSymbols: [],
      usedCustomVariables: [],
      delayWarnings: []
    };
  }

  let ast;
  try {
    ast = parse(trimmed);
  } catch (err) {
    let errorType = "syntax";
    const msg = err.message || "";
    if (msg.toLowerCase().includes("parenthesis") || msg.includes(")")) {
      errorType = "parenthesis";
    } else if (msg.toLowerCase().includes("unexpected end") || msg.toLowerCase().includes("value expected")) {
      errorType = "incomplete";
    } else if (msg.toLowerCase().includes("unexpected character")) {
      errorType = "character";
    }

    return {
      valid: false,
      empty: false,
      error: msg,
      errorType,
      usedSymbols: [],
      unlinkedSymbols: [],
      unknownSymbols: [],
      usedCustomVariables: [],
      delayWarnings: []
    };
  }

  // Extract variables from AST
  const usedSymbolsSet = new Set();
  let invalidDollarRef = false;
  try {
    ast.traverse((node) => {
      if (node.isSymbolNode && !BUILTIN_FORMULA_IDENTIFIERS.has(node.name)) {
        usedSymbolsSet.add(node.name);
        if (node.name.startsWith("$")) {
          // Reject bare '$' or '$$' or invalid non-identifier dollar references
          if (!/^\$[a-zA-Z0-9_]+$/.test(node.name)) {
            invalidDollarRef = true;
          }
        }
      }
    });
  } catch (e) {
    // If traversal fails for any reason
  }

  if (invalidDollarRef) {
    return {
      valid: false,
      empty: false,
      error: "Invalid factor reference starting with '$'",
      errorType: "syntax",
      usedSymbols: Array.from(usedSymbolsSet),
      unlinkedSymbols: [],
      unknownSymbols: [],
      usedCustomVariables: [],
      delayWarnings: []
    };
  }

  const usedSymbols = Array.from(usedSymbolsSet);
  const availableSet = new Set(options.availableSymbols || []);
  const allNodes = options.allNodes || [];
  const customVariables = options.customVariables || [];
  const customVarNames = new Set(
    Array.isArray(customVariables)
      ? customVariables.map((v) => v && (v.name || v.id)).filter(Boolean)
      : Object.keys(customVariables || {})
  );
  const customUnitConversions = Array.isArray(options.customUnitConversions)
    ? options.customUnitConversions
    : [];
  const customUnitNames = new Set();
  for (const rule of customUnitConversions) {
    if (!rule) continue;
    if (rule.fromUnit) customUnitNames.add(String(rule.fromUnit).trim());
    if (rule.toUnit) {
      const targetTokens = String(rule.toUnit).match(/[A-Za-z][A-Za-z0-9]*/g) || [];
      for (const token of targetTokens) {
        customUnitNames.add(token);
      }
    }
    if (Array.isArray(rule.aliases)) {
      for (const alias of rule.aliases) {
        if (alias) customUnitNames.add(String(alias).trim());
      }
    }
  }

  const usedCustomVariables = [];
  const unlinkedSymbols = [];
  const unknownSymbols = [];

  for (const sym of usedSymbols) {
    if (customVarNames.has(sym)) {
      usedCustomVariables.push(sym);
    } else if (customUnitNames.has(sym)) {
      // Declared custom unit conversion identifier or alias
    } else if (sym.startsWith("$")) {
      const refIdOrSymbol = sym.slice(1);
      if (refIdOrSymbol === options.currentNodeId) {
        // Self reference (e.g. in delay($self, dt, 0))
      } else {
        const matchedNode = allNodes.find(
          (n) => (n.id === refIdOrSymbol || n.symbol === refIdOrSymbol) && n.id !== options.currentNodeId
        );
        if (matchedNode) {
          const isLinked = availableSet.has(matchedNode.symbol) || availableSet.has(matchedNode.id) || availableSet.has(sym);
          if (!isLinked) {
            unlinkedSymbols.push({
              symbol: sym,
              nodeId: matchedNode.id,
              name: matchedNode.name,
              unit: matchedNode.unit || ""
            });
          }
        } else {
          unknownSymbols.push(sym);
        }
      }
    } else if (!availableSet.has(sym)) {
      const matchedNode = allNodes.find((n) => n.symbol === sym && n.id !== options.currentNodeId);
      if (matchedNode) {
        unlinkedSymbols.push({
          symbol: sym,
          nodeId: matchedNode.id,
          name: matchedNode.name,
          unit: matchedNode.unit || ""
        });
      } else {
        unknownSymbols.push(sym);
      }
    }
  }

  // Validate delay() calls referencing best_guess (MIPA-32)
  const delayWarnings = [];
  const seenDelayWarnings = new Set();
  try {
    ast.traverse((node) => {
      if (node.isFunctionNode && (node.name === "delay" || node.fn?.name === "delay")) {
        const args = node.args || [];
        if (args.length >= 3) {
          const arg3 = args[2];
          const isBestGuess =
            (arg3 && arg3.isSymbolNode && arg3.name === "best_guess") ||
            (arg3 && arg3.isConstantNode && arg3.value === "best_guess");

          if (isBestGuess) {
            const arg1 = args[0];
            let resolvedNode = null;
            let refIdentifier = null;

            if (arg1 && arg1.isSymbolNode) {
              refIdentifier = arg1.name;
              if (refIdentifier.startsWith("$")) {
                const targetRef = refIdentifier.slice(1);
                if (options.currentNode && (options.currentNode.id === targetRef || options.currentNode.symbol === targetRef)) {
                  resolvedNode = options.currentNode;
                } else if (options.currentNodeId === targetRef) {
                  resolvedNode = options.currentNode || allNodes.find((n) => n.id === targetRef);
                } else {
                  resolvedNode = allNodes.find((n) => n.id === targetRef || n.symbol === targetRef);
                }
              } else {
                if (options.currentNode && (options.currentNode.symbol === refIdentifier || options.currentNode.id === refIdentifier)) {
                  resolvedNode = options.currentNode;
                } else if (options.currentNodeId === refIdentifier) {
                  resolvedNode = options.currentNode || allNodes.find((n) => n.symbol === refIdentifier || n.id === refIdentifier);
                } else {
                  resolvedNode = allNodes.find((n) => n.symbol === refIdentifier || n.id === refIdentifier);
                }
              }
            }

            if (!resolvedNode) {
              // Criterion 4: If the referenced factor cannot be resolved from the AST, say so rather than passing silently.
              const rawRef = arg1 ? (arg1.name || (typeof arg1.toString === "function" ? arg1.toString() : String(arg1))) : "";
              const warnKey = `unresolved:${rawRef}`;
              if (!seenDelayWarnings.has(warnKey)) {
                seenDelayWarnings.add(warnKey);
                delayWarnings.push({
                  type: "unresolved_factor",
                  symbol: rawRef,
                  message: `Referenced factor "${rawRef}" in delay(..., best_guess) could not be resolved.`
                });
              }
            } else {
              // Criterion 2: Check fallback value (latest value or non-empty series)
              const checkNode =
                options.currentNode &&
                (options.currentNode.id === resolvedNode.id ||
                  (options.currentNode.symbol && options.currentNode.symbol === resolvedNode.symbol))
                  ? options.currentNode
                  : resolvedNode;

              const series = checkNode.timeSeries || checkNode.series;
              const hasHistory =
                Array.isArray(series) &&
                series.length > 0 &&
                series.some((pt) => {
                  if (pt === null || pt === undefined) return false;
                  const val = typeof pt === "object" && pt !== null && "value" in pt ? pt.value : pt;
                  return val !== null && val !== "" && val !== undefined && !isNaN(Number(val));
                });

              const hasLatestValue =
                checkNode.latestValue !== undefined &&
                checkNode.latestValue !== null &&
                checkNode.latestValue !== "" &&
                !isNaN(Number(checkNode.latestValue));

              if (!hasHistory && !hasLatestValue) {
                const factorName = checkNode.name || checkNode.symbol || refIdentifier;
                const warnKey = `nofallback:${checkNode.id || refIdentifier}`;
                if (!seenDelayWarnings.has(warnKey)) {
                  seenDelayWarnings.add(warnKey);
                  delayWarnings.push({
                    type: "no_fallback",
                    symbol: refIdentifier,
                    factorName,
                    nodeId: checkNode.id,
                    message: `Factor "${factorName}" referenced by delay(..., best_guess) has no current value or historical series to fall back on.`
                  });
                }
              }
            }
          }
        }
      }
    });
  } catch (e) {
    // Traverse safety
  }

  return {
    valid: true,
    empty: false,
    error: null,
    errorType: null,
    usedSymbols,
    unlinkedSymbols,
    unknownSymbols,
    usedCustomVariables,
    delayWarnings
  };
}

/**
 * Filter and sort factor suggestions based on query token.
 * @param {string} token
 * @param {Array} allNodes
 * @param {string} currentNodeId
 * @param {string[]} influencerIds
 * @param {Array|Object} [customVariables]
 * @returns {Array}
 */
export function getFactorSuggestions(
  token = "",
  allNodes = [],
  currentNodeId = "",
  influencerIds = [],
  customVariables = []
) {
  const query = (token || "").trim().toLowerCase();
  const influencerSet = new Set(influencerIds || []);

  const candidates = [];

  if (Array.isArray(allNodes)) {
    for (const n of allNodes) {
      if (!n || !n.symbol) continue;
      if (n.id === currentNodeId) continue;
      const sym = n.symbol.toLowerCase();
      const name = (n.name || "").toLowerCase();
      if (!query || sym.includes(query) || name.includes(query)) {
        candidates.push({
          ...n,
          isCustomVariable: false
        });
      }
    }
  }

  const varList = Array.isArray(customVariables)
    ? customVariables
    : Object.entries(customVariables || {}).map(([name, item]) => ({
        name,
        ...(typeof item === "object" && item !== null ? item : { value: item })
      }));

  for (const v of varList) {
    if (!v || !v.name) continue;
    const sym = String(v.name).toLowerCase();
    const desc = String(v.description || "").toLowerCase();
    if (!query || sym.includes(query) || desc.includes(query)) {
      candidates.push({
        id: `cvar_${v.name}`,
        symbol: v.name,
        name: v.description || v.name,
        unit: v.unit || "",
        value: v.value,
        isCustomVariable: true
      });
    }
  }

  return candidates.sort((a, b) => {
    // If one is influencer factor, it has top priority
    const aIsInf = !a.isCustomVariable && influencerSet.has(a.id) ? 1 : 0;
    const bIsInf = !b.isCustomVariable && influencerSet.has(b.id) ? 1 : 0;
    if (aIsInf !== bIsInf) return bIsInf - aIsInf;

    if (query) {
      const aStartsSym = (a.symbol || "").toLowerCase().startsWith(query) ? 1 : 0;
      const bStartsSym = (b.symbol || "").toLowerCase().startsWith(query) ? 1 : 0;
      if (aStartsSym !== bStartsSym) return bStartsSym - aStartsSym;
    }

    return (a.symbol || "").localeCompare(b.symbol || "");
  });
}

/**
 * Insert or replace snippet at current cursor or selection position.
 * @param {string} formula
 * @param {string} snippet
 * @param {number} selectionStart
 * @param {number} selectionEnd
 * @param {string} [tokenToReplace]
 * @returns {{ newFormula: string, newCursorPosition: number }}
 */
export function insertSnippetIntoFormula(formula = "", snippet = "", selectionStart = 0, selectionEnd = 0, tokenToReplace = "") {
  const text = formula || "";
  let start = typeof selectionStart === "number" ? Math.max(0, selectionStart) : text.length;
  let end = typeof selectionEnd === "number" ? Math.max(start, selectionEnd) : start;

  if (tokenToReplace && tokenToReplace.length > 0) {
    const tokenLen = tokenToReplace.length;
    // Check if the characters immediately preceding selectionStart match tokenToReplace
    if (start >= tokenLen && text.slice(start - tokenLen, start) === tokenToReplace) {
      start -= tokenLen;
    }
  }

  const before = text.slice(0, start);
  const after = text.slice(end);
  const newFormula = before + snippet + after;
  const newCursorPosition = start + snippet.length;

  return {
    newFormula,
    newCursorPosition
  };
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectCustomVariableNames(customVariables) {
  return new Set(
    Array.isArray(customVariables)
      ? customVariables.map((v) => v && (v.name || v.id)).filter(Boolean)
      : Object.keys(customVariables || {})
  );
}

/**
 * Collect identifier tokens from node unit labels and custom unit conversions
 * so unit expressions like `10 runs/month` or `12 USD / tickets` are not
 * misread as factor references.
 *
 * @param {Array} [allNodes]
 * @param {Array} [customUnitConversions]
 * @returns {Set<string>}
 */
export function collectModelUnitTokens(allNodes = [], customUnitConversions = []) {
  const unitTokens = new Set();
  const tokenRe = /[A-Za-z][A-Za-z0-9_]*/g;
  const addTokens = (text) => {
    if (!text) return;
    const matches = String(text).match(tokenRe);
    if (!matches) return;
    for (const token of matches) {
      unitTokens.add(token);
    }
  };

  if (Array.isArray(allNodes)) {
    for (const n of allNodes) {
      if (n && n.unit) addTokens(n.unit);
    }
  }

  if (Array.isArray(customUnitConversions)) {
    for (const rule of customUnitConversions) {
      if (!rule) continue;
      if (rule.fromUnit) addTokens(rule.fromUnit);
      if (rule.toUnit) addTokens(rule.toUnit);
      if (Array.isArray(rule.aliases)) {
        for (const alias of rule.aliases) {
          addTokens(alias);
        }
      }
    }
  }

  return unitTokens;
}

/**
 * Normalizes a raw ID (such as a hyphenated UUID) into a formula-safe identifier
 * containing only [A-Za-z0-9_] so `$<id>` always parses as a single mathjs SymbolNode.
 *
 * @param {string} [rawId]
 * @returns {string}
 */
export function toFormulaSafeNodeId(rawId = "") {
  const cleaned = String(rawId || "").replace(/[^a-zA-Z0-9_]/g, "");
  if (cleaned) return cleaned;
  return "n_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function endsWithImplicitUnitLiteral(expr) {
  if (!expr) return false;
  if (expr.isParenthesisNode && expr.content) {
    return endsWithImplicitUnitLiteral(expr.content);
  }
  if (!expr.isOperatorNode) return false;
  if (expr.implicit && expr.op === "*" && expr.args?.[0]?.isConstantNode && expr.args?.[1]?.isSymbolNode) {
    return true;
  }
  if (expr.op === "*" && expr.args?.[1]) {
    return endsWithImplicitUnitLiteral(expr.args[1]);
  }
  return false;
}

function isUnitTokenPosition(node, parent) {
  if (!node || !node.isSymbolNode || !parent || !parent.isOperatorNode) {
    return false;
  }
  // e.g. "10 runs", "12 USD"
  if (parent.implicit && parent.op === "*" && parent.args[1] === node && parent.args[0]?.isConstantNode) {
    return true;
  }
  // e.g. "10 runs / month", "12 USD / tickets", "$n_tickets * 12 USD / tickets"
  if (parent.op === "/" && parent.args[1] === node && endsWithImplicitUnitLiteral(parent.args[0])) {
    return true;
  }
  return false;
}

/**
 * Resolves a formula written with factor short names into a sysFormula with $<nodeId> references.
 * Also returns the referenced factor IDs and unlinked factors for auto-linking.
 *
 * @param {string} formula - The human-written formula (e.g. "organisationsReachedPerStep * valueOfBetterDecision")
 * @param {Array} allNodes - All factor nodes available in the model
 * @param {Object} [currentNode] - The node being edited/saved
 * @param {Object} [options] - Optional customVariables, customUnitConversions, preserveUnitTokensWhenDollarPresent
 * @returns {{ sysFormula: string, referencedNodeIds: string[], unlinkedSymbols: Array }}
 */
export function toSysFormula(formula = "", allNodes = [], currentNode = null, options = {}) {
  if (typeof formula !== "string" || !formula.trim()) {
    return { sysFormula: "", referencedNodeIds: [], unlinkedSymbols: [] };
  }

  const trimmedFormula = formula.trim();
  const nodes = Array.isArray(allNodes) ? allNodes : [];
  const existingSelf = currentNode?.id
    ? nodes.find((n) => n && n.id === currentNode.id)
    : null;
  const resolvedSelf = currentNode
    ? {
        ...(existingSelf || {}),
        ...Object.fromEntries(
          Object.entries(currentNode).filter(([, v]) => v !== undefined)
        )
      }
    : null;

  const currentNodeId = resolvedSelf?.id || null;
  const currentInfluencers = new Set(
    Array.isArray(resolvedSelf?.influencers) ? resolvedSelf.influencers : []
  );

  // Gather candidate factor mappings
  const potentials = [];
  const potentialBySymbol = new Map();
  const nodeById = new Map();
  const seenIds = new Set();

  if (resolvedSelf && resolvedSelf.id) {
    seenIds.add(resolvedSelf.id);
    nodeById.set(resolvedSelf.id, resolvedSelf);
    if (resolvedSelf.symbol) {
      const selfEntry = {
        id: resolvedSelf.id,
        symbol: resolvedSelf.symbol,
        name: resolvedSelf.name || resolvedSelf.symbol,
        isSelf: true
      };
      potentials.push(selfEntry);
      potentialBySymbol.set(resolvedSelf.symbol, selfEntry);
    }
  }

  for (const n of nodes) {
    if (!n || !n.id) continue;
    if (!nodeById.has(n.id)) nodeById.set(n.id, n);
    if (seenIds.has(n.id)) continue;
    seenIds.add(n.id);
    if (n.symbol) {
      const entry = {
        id: n.id,
        symbol: n.symbol,
        name: n.name || n.symbol,
        isSelf: false
      };
      potentials.push(entry);
      if (!potentialBySymbol.has(n.symbol)) {
        potentialBySymbol.set(n.symbol, entry);
      }
    }
  }

  // Sort candidate factors by symbol length descending for regex fallback
  potentials.sort((a, b) => (b.symbol || "").length - (a.symbol || "").length);

  const customVarNames = collectCustomVariableNames(options.customVariables);
  const unitTokens = collectModelUnitTokens(nodes, options.customUnitConversions);
  const preserveUnitsWithDollar = Boolean(
    options.preserveUnitTokensWhenDollarPresent && trimmedFormula.includes("$")
  );

  const referencedNodeIdsSet = new Set();
  const unlinkedMap = new Map();

  const recordExternalRef = (nodeId, fallbackSymbol = "") => {
    if (!nodeId || nodeId === currentNodeId) return;
    const targetNode = nodeById.get(nodeId);
    if (!targetNode) return;
    referencedNodeIdsSet.add(nodeId);
    if (!currentInfluencers.has(nodeId) && !unlinkedMap.has(nodeId)) {
      unlinkedMap.set(nodeId, {
        symbol: targetNode.symbol || fallbackSymbol || "$" + nodeId,
        nodeId,
        name: targetNode.name || targetNode.symbol || nodeId
      });
    }
  };

  let ast;
  try {
    ast = parse(trimmedFormula);
  } catch {
    ast = null;
  }

  let sysFormula;
  if (ast) {
    const transformedAst = ast.transform((node, path, parent) => {
      if (!node || !node.isSymbolNode) return node;
      // Preserve function callee names (e.g. min, max, delay)
      if (parent && parent.isFunctionNode && path === "fn") return node;

      const sym = node.name;
      if (BUILTIN_FORMULA_IDENTIFIERS.has(sym) || customVarNames.has(sym)) {
        return node;
      }

      if (sym.startsWith("$")) {
        const ref = sym.slice(1);
        if (
          resolvedSelf &&
          resolvedSelf.id &&
          (ref === resolvedSelf.id || (resolvedSelf.symbol && ref === resolvedSelf.symbol))
        ) {
          return new SymbolNode("$" + resolvedSelf.id);
        }
        if (nodeById.has(ref)) {
          recordExternalRef(ref, sym);
          return node;
        }
        if (potentialBySymbol.has(ref)) {
          const p = potentialBySymbol.get(ref);
          if (!p.isSelf) recordExternalRef(p.id, p.symbol);
          return new SymbolNode("$" + p.id);
        }
        return node;
      }

      if (unitTokens.has(sym) && isUnitTokenPosition(node, parent)) {
        return node;
      }

      if (potentialBySymbol.has(sym)) {
        const p = potentialBySymbol.get(sym);
        if (!p.isSelf) recordExternalRef(p.id, p.symbol);
        return new SymbolNode("$" + p.id);
      }

      return node;
    });

    sysFormula = transformedAst.toString();
  } else {
    // Fallback regex path for non-ASCII identifiers (e.g. CJK) or incomplete syntax
    sysFormula = trimmedFormula;
    for (const p of potentials) {
      if (!p.symbol || customVarNames.has(p.symbol)) continue;
      const escaped = escapeRegex(p.symbol);

      const dollarRegex = new RegExp(
        `"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\\$${escaped}(?![\\p{L}\\p{N}_])`,
        "gu"
      );
      sysFormula = sysFormula.replace(dollarRegex, (match) => {
        if (match.startsWith('"') || match.startsWith("'")) return match;
        if (!p.isSelf) recordExternalRef(p.id, p.symbol);
        return "$" + p.id;
      });

      if (preserveUnitsWithDollar && unitTokens.has(p.symbol)) {
        continue;
      }

      const bareRegex = new RegExp(
        `"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|(?<![\\$\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_]|\\s*\\()`,
        "gu"
      );
      sysFormula = sysFormula.replace(bareRegex, (match) => {
        if (match.startsWith('"') || match.startsWith("'")) return match;
        if (!p.isSelf) recordExternalRef(p.id, p.symbol);
        return "$" + p.id;
      });
    }

    // Collect any remaining $<id> or $<symbol> references outside quotes
    const dollarScanRe = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\$([a-zA-Z0-9_-]+)/gu;
    sysFormula = sysFormula.replace(dollarScanRe, (match, ref) => {
      if (match.startsWith('"') || match.startsWith("'")) return match;
      if (
        resolvedSelf &&
        resolvedSelf.id &&
        (ref === resolvedSelf.id || (resolvedSelf.symbol && ref === resolvedSelf.symbol))
      ) {
        return "$" + resolvedSelf.id;
      }
      if (nodeById.has(ref)) {
        recordExternalRef(ref, "$" + ref);
        return match;
      }
      if (potentialBySymbol.has(ref)) {
        const p = potentialBySymbol.get(ref);
        if (!p.isSelf) recordExternalRef(p.id, p.symbol);
        return "$" + p.id;
      }
      return match;
    });
  }

  sysFormula = sysFormula.trim().replace(/  +/g, " ");

  return {
    sysFormula,
    referencedNodeIds: Array.from(referencedNodeIdsSet),
    unlinkedSymbols: Array.from(unlinkedMap.values())
  };
}

/**
 * Reconciles a single node's sysFormula, influencers, blocking/unused classification,
 * and self-blocking state deterministically from its formula and model context.
 *
 * @param {Object} node
 * @param {Array} [allNodes]
 * @param {Object} [options]
 * @returns {{ sysFormula: string, referencedNodeIds: string[], newlyLinkedIds: string[], influencers: string[], blockingInfluencers: string[], unusedInfluencers: string[], isSelfBlocking: boolean, unlinkedSymbols: Array }}
 */
export function reconcileNodeFormula(node, allNodes = [], options = {}) {
  let sourceFormula = "";
  if (typeof node?.symbolFormula === "string") {
    sourceFormula = node.symbolFormula;
  } else if (typeof node?.formula === "string") {
    sourceFormula = node.formula;
  } else if (typeof node?.sysFormula === "string") {
    sourceFormula = node.sysFormula;
  }

  const { sysFormula, referencedNodeIds, unlinkedSymbols } = toSysFormula(
    sourceFormula,
    allNodes,
    node,
    options
  );

  const currentId = node?.id || null;
  const existingInfluencers = Array.isArray(node?.influencers) ? node.influencers : [];
  const influencers = [];
  const seenInf = new Set();

  for (const id of existingInfluencers) {
    if (id && id !== currentId && !seenInf.has(id)) {
      seenInf.add(id);
      influencers.push(id);
    }
  }

  const newlyLinkedIds = [];
  for (const refId of referencedNodeIds) {
    if (refId && refId !== currentId && !seenInf.has(refId)) {
      seenInf.add(refId);
      influencers.push(refId);
      newlyLinkedIds.push(refId);
    }
  }

  const classified = classifyInfluencers({
    thisNode: {
      ...(node || {}),
      sysFormula,
      influencers
    }
  });
  const isSelfBlocking = Boolean(
    currentId && getBlockingAppearances(sysFormula, currentId) > 0
  );

  return {
    sysFormula,
    referencedNodeIds,
    newlyLinkedIds,
    influencers,
    blockingInfluencers: classified.blocking,
    unusedInfluencers: classified.unused,
    isSelfBlocking,
    unlinkedSymbols
  };
}

/**
 * Deterministically reconciles sysFormula, influencers, reciprocal influencees,
 * blocking/unused classifications, and optionally node class across a full model node list.
 *
 * @param {Array} [nodes]
 * @param {Object} [options]
 * @returns {Array}
 */
export function reconcileModelFormulas(nodes = [], options = {}) {
  if (!Array.isArray(nodes)) return [];

  const cloned = nodes.map((n) => ({
    ...n,
    influencers: Array.isArray(n?.influencers) ? [...n.influencers] : [],
    influencees: Array.isArray(n?.influencees) ? [...n.influencees] : []
  }));

  // Pass 1: reconcile each node's sysFormula, influencers, and classifications
  for (const node of cloned) {
    const reconciled = reconcileNodeFormula(node, cloned, options);
    node.sysFormula = reconciled.sysFormula;
    node.influencers = reconciled.influencers;
    node.blockingInfluencers = reconciled.blockingInfluencers;
    node.unusedInfluencers = reconciled.unusedInfluencers;
    node.isSelfBlocking = reconciled.isSelfBlocking;
  }

  // Pass 2: build reciprocal influencees and optionally recompute node class
  const influenceesMap = new Map();
  for (const node of cloned) {
    if (!node.id) continue;
    influenceesMap.set(node.id, new Set(node.influencees.filter((id) => id && id !== node.id)));
  }
  for (const node of cloned) {
    if (!node.id) continue;
    for (const infId of node.influencers) {
      if (infId && infId !== node.id && influenceesMap.has(infId)) {
        influenceesMap.get(infId).add(node.id);
      }
    }
  }
  for (const node of cloned) {
    if (!node.id) continue;
    node.influencees = Array.from(influenceesMap.get(node.id));
    if (options.recomputeClass) {
      const hasInf = node.influencers.length > 0;
      const hasInfe = node.influencees.length > 0;
      if (hasInf && hasInfe) node.class = "state";
      else if (hasInf) node.class = "output";
      else if (hasInfe) node.class = "input";
      else node.class = "unlinked";
    }
  }

  return cloned;
}
