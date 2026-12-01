// Deterministic AST linter and auto-repair engine for AI-generated model drafts.
//
// Catches and deterministically repairs three failure modes that break
// simulation calculations before a draft reaches the user:
//   1. Self-referential cycles without delay() (e.g. Growth = max(0, ... - rate * Growth))
//   2. Phantom undefined symbols (e.g. churnRate, initialUsers not in model or factors[])
//   3. Disconnected role factors (empty changesToExisting despite revenue/cost factors)

import { DraftFactor, DraftReply, ChangeToExisting } from "./schema";

export type LintIssueCode =
  | "SELF_REFERENCE_WITHOUT_DELAY"
  | "PHANTOM_SYMBOL"
  | "DISCONNECTED_ROLE_FACTORS"
  | "UNPARSEABLE_FORMULA";

export type LintRepairCode =
  | "SELF_REFERENCE_WRAPPED"
  | "DELAY_INITIAL_REPAIRED"
  | "PHANTOM_SYMBOL_STUBBED"
  | "ROLE_FACTOR_WIRED";

export interface LintIssue {
  code: LintIssueCode;
  severity: "error" | "warning";
  symbol: string;
  message: string;
  suggestion: string;
  repaired: boolean;
  details?: Record<string, unknown>;
}

export interface LintRepair {
  code: LintRepairCode;
  symbol: string;
  message: string;
  before?: string;
  after?: string;
  addedSymbol?: string;
  wiredSymbols?: string[];
}

export interface ExistingFactorLike {
  symbol: string;
  name?: string;
  formula?: string;
  symbolFormula?: string;
  unit?: string;
}

export interface DraftLinterOptions {
  autoRepair?: boolean;
  orgCurrency?: string;
}

export interface DraftLintResult {
  draft: DraftReply;
  repaired: boolean;
  issues: LintIssue[];
  repairs: LintRepair[];
  blockingProblems: string[];
  suggestedRoleWirings: ChangeToExisting[];
}

export const ORG_BENEFIT_SYMBOL = "benefitToOrganizationDuringInterval";
export const ORG_COST_SYMBOL = "costToOrganizationDuringInterval";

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

// Explicit safe unit tokens that are unlikely to be phantom model symbols.
// Generic words like "users", "people", "org", "unit" are intentionally NOT here
// unless they appear in implicit unit syntax (e.g. "1 users") or in a factor's unit field.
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

// ---- Lightweight recursive-descent AST for mathjs formulas ----

type TokenType = "number" | "ident" | "string" | "op" | "paren" | "comma" | "question" | "colon";

interface Token {
  type: TokenType;
  value: string;
}

type AstNode =
  | { type: "number"; value: string }
  | { type: "string"; value: string }
  | { type: "symbol"; name: string }
  | { type: "paren"; expr: AstNode }
  | { type: "unary"; op: string; arg: AstNode }
  | { type: "binary"; op: string; left: AstNode; right: AstNode; implicit?: boolean }
  | { type: "ternary"; cond: AstNode; whenTrue: AstNode; whenFalse: AstNode }
  | { type: "call"; name: string; args: AstNode[] };

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i++;
      while (i < input.length && input[i] !== quote) {
        if (input[i] === "\\" && i + 1 < input.length) i += 2;
        else i++;
      }
      if (i >= input.length) throw new Error("Unterminated string literal");
      i++;
      tokens.push({ type: "string", value: input.slice(start, i) });
      continue;
    }
    if (
      (ch >= "0" && ch <= "9") ||
      (ch === "." && i + 1 < input.length && input[i + 1] >= "0" && input[i + 1] <= "9")
    ) {
      const start = i;
      while (i < input.length && ((input[i] >= "0" && input[i] <= "9") || input[i] === ".")) i++;
      if (i < input.length && (input[i] === "e" || input[i] === "E")) {
        let j = i + 1;
        if (j < input.length && (input[j] === "+" || input[j] === "-")) j++;
        if (j < input.length && input[j] >= "0" && input[j] <= "9") {
          while (j < input.length && input[j] >= "0" && input[j] <= "9") j++;
          i = j;
        }
      }
      tokens.push({ type: "number", value: input.slice(start, i) });
      continue;
    }
    if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_" || ch === "$") {
      const start = i;
      i++;
      while (i < input.length && /[A-Za-z0-9_$]/.test(input[i])) i++;
      tokens.push({ type: "ident", value: input.slice(start, i) });
      continue;
    }
    const two = input.slice(i, i + 2);
    if (["<=", ">=", "==", "!=", "&&", "||"].includes(two)) {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }
    if ("+-*/^%<>!".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i++;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push({ type: "paren", value: ch });
      i++;
      continue;
    }
    if (ch === ",") {
      tokens.push({ type: "comma", value: ch });
      i++;
      continue;
    }
    if (ch === "?") {
      tokens.push({ type: "question", value: ch });
      i++;
      continue;
    }
    if (ch === ":") {
      tokens.push({ type: "colon", value: ch });
      i++;
      continue;
    }
    throw new Error(`Unexpected character "${ch}"`);
  }
  return tokens;
}

export function parseFormulaAst(rawFormula: string): { ast: AstNode | null; error: string | null } {
  const trimmed = String(rawFormula ?? "").trim();
  if (!trimmed) return { ast: { type: "number", value: "0" }, error: null };

  let tokens: Token[];
  try {
    tokens = tokenize(trimmed);
  } catch (err) {
    return { ast: null, error: err instanceof Error ? err.message : String(err) };
  }
  if (!tokens.length) return { ast: { type: "number", value: "0" }, error: null };

  let pos = 0;
  const peek = (): Token | undefined => tokens[pos];
  const consume = (): Token => tokens[pos++];

  const parseTernary = (): AstNode => {
    const cond = parseOr();
    if (peek()?.type === "question") {
      consume();
      const whenTrue = parseTernary();
      if (peek()?.type !== "colon") throw new Error("Expected ':' in conditional expression");
      consume();
      const whenFalse = parseTernary();
      return { type: "ternary", cond, whenTrue, whenFalse };
    }
    return cond;
  };

  const parseOr = (): AstNode => {
    let left = parseAnd();
    while (peek()?.type === "op" && peek()?.value === "||") {
      const op = consume().value;
      const right = parseAnd();
      left = { type: "binary", op, left, right };
    }
    return left;
  };

  const parseAnd = (): AstNode => {
    let left = parseCompare();
    while (peek()?.type === "op" && peek()?.value === "&&") {
      const op = consume().value;
      const right = parseCompare();
      left = { type: "binary", op, left, right };
    }
    return left;
  };

  const parseCompare = (): AstNode => {
    let left = parseAddSub();
    while (peek()?.type === "op" && ["<", "<=", ">", ">=", "==", "!="].includes(peek()!.value)) {
      const op = consume().value;
      const right = parseAddSub();
      left = { type: "binary", op, left, right };
    }
    return left;
  };

  const parseAddSub = (): AstNode => {
    let left = parseMulDiv();
    while (peek()?.type === "op" && (peek()?.value === "+" || peek()?.value === "-")) {
      const op = consume().value;
      const right = parseMulDiv();
      left = { type: "binary", op, left, right };
    }
    return left;
  };

  const parseMulDiv = (): AstNode => {
    let left = parseImplicitMul();
    while (peek()?.type === "op" && (peek()?.value === "*" || peek()?.value === "/" || peek()?.value === "%")) {
      const op = consume().value;
      const right = parseImplicitMul();
      left = { type: "binary", op, left, right };
    }
    return left;
  };

  const canStartImplicitRhs = (tok: Token | undefined): boolean =>
    Boolean(tok && (tok.type === "ident" || (tok.type === "paren" && tok.value === "(")));

  const parseImplicitMul = (): AstNode => {
    let left = parseUnary();
    while (
      (left.type === "number" || left.type === "paren") &&
      canStartImplicitRhs(peek())
    ) {
      const right = parsePower();
      left = { type: "binary", op: "*", left, right, implicit: true };
    }
    return left;
  };

  const parseUnary = (): AstNode => {
    if (peek()?.type === "op" && (peek()?.value === "+" || peek()?.value === "-" || peek()?.value === "!")) {
      const op = consume().value;
      const arg = parseUnary();
      return { type: "unary", op, arg };
    }
    return parsePower();
  };

  const parsePower = (): AstNode => {
    const base = parsePrimary();
    if (peek()?.type === "op" && peek()?.value === "^") {
      consume();
      const exponent = parseUnary();
      return { type: "binary", op: "^", left: base, right: exponent };
    }
    return base;
  };

  const parsePrimary = (): AstNode => {
    const tok = peek();
    if (!tok) throw new Error("Unexpected end of formula");

    if (tok.type === "number") {
      consume();
      return { type: "number", value: tok.value };
    }
    if (tok.type === "string") {
      consume();
      return { type: "string", value: tok.value };
    }
    if (tok.type === "paren" && tok.value === "(") {
      consume();
      const expr = parseTernary();
      if (peek()?.type !== "paren" || peek()?.value !== ")") {
        throw new Error("Expected ')'");
      }
      consume();
      return { type: "paren", expr };
    }
    if (tok.type === "ident") {
      consume();
      if (peek()?.type === "paren" && peek()?.value === "(") {
        consume();
        const args: AstNode[] = [];
        if (!(peek()?.type === "paren" && peek()?.value === ")")) {
          args.push(parseTernary());
          while (peek()?.type === "comma") {
            consume();
            args.push(parseTernary());
          }
        }
        if (peek()?.type !== "paren" || peek()?.value !== ")") {
          throw new Error(`Expected ')' after arguments to ${tok.value}`);
        }
        consume();
        return { type: "call", name: tok.value, args };
      }
      return { type: "symbol", name: tok.value };
    }

    throw new Error(`Unexpected token "${tok.value}"`);
  };

  try {
    const ast = parseTernary();
    if (pos < tokens.length) {
      return { ast: null, error: `Unexpected token "${tokens[pos].value}"` };
    }
    return { ast, error: null };
  } catch (err) {
    return { ast: null, error: err instanceof Error ? err.message : String(err) };
  }
}

export function serializeAst(node: AstNode): string {
  switch (node.type) {
    case "number":
      return node.value;
    case "string":
      return node.value;
    case "symbol":
      return node.name;
    case "paren":
      return `(${serializeAst(node.expr)})`;
    case "unary":
      return `${node.op}${serializeAst(node.arg)}`;
    case "binary":
      if (node.implicit) {
        return `${serializeAst(node.left)} ${serializeAst(node.right)}`;
      }
      return `${serializeAst(node.left)} ${node.op} ${serializeAst(node.right)}`;
    case "ternary":
      return `${serializeAst(node.cond)} ? ${serializeAst(node.whenTrue)} : ${serializeAst(node.whenFalse)}`;
    case "call":
      return `${node.name}(${node.args.map(serializeAst).join(", ")})`;
  }
}

function collectUnitTokensFromString(unitStr: string | undefined, target: Set<string>): void {
  if (!unitStr || typeof unitStr !== "string") return;
  const parts = unitStr.split(/[^A-Za-z0-9_]+/).filter(Boolean);
  for (const part of parts) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(part)) target.add(part);
  }
}

function buildAllowedUnitSet(
  existingFactors: ExistingFactorLike[],
  draftFactors: DraftFactor[],
  orgCurrency?: string
): Set<string> {
  const units = new Set<string>([...KNOWN_CURRENCIES, ...KNOWN_UNIT_TOKENS]);
  collectUnitTokensFromString(orgCurrency, units);
  for (const f of existingFactors) collectUnitTokensFromString(f.unit, units);
  for (const f of draftFactors) collectUnitTokensFromString(f.unit, units);
  return units;
}

function isNumericAst(node: AstNode): boolean {
  if (node.type === "number") return true;
  if (node.type === "unary" && (node.op === "-" || node.op === "+") && node.arg.type === "number") {
    return true;
  }
  if (node.type === "paren") return isNumericAst(node.expr);
  return false;
}

// ---- Rule 1: Self-Reference Detection & Repair ----

export interface SelfReferenceAnalysis {
  hasSelfReference: boolean;
  undelayedCount: number;
  repairedFormula: string;
  suggestion: string | null;
  parseError: string | null;
}

export function detectAndRepairSelfReference(symbol: string, formula: string): SelfReferenceAnalysis {
  const raw = String(formula ?? "").trim() || "0";
  const { ast, error } = parseFormulaAst(raw);
  if (error || !ast) {
    return {
      hasSelfReference: false,
      undelayedCount: 0,
      repairedFormula: raw,
      suggestion: null,
      parseError: error
    };
  }

  // Reuse delay step & numeric/best_guess initial value from an existing delay(symbol, ...) in this formula if present.
  let delayStepAst: AstNode = { type: "symbol", name: "dt" };
  let delayInitAst: AstNode = { type: "number", value: "0" };

  const inspectExistingDelay = (node: AstNode): void => {
    if (node.type === "call" && node.name === "delay" && node.args.length >= 2) {
      if (node.args[0].type === "symbol" && node.args[0].name === symbol) {
        delayStepAst = node.args[1];
        if (
          node.args.length >= 3 &&
          (isNumericAst(node.args[2]) || (node.args[2].type === "symbol" && node.args[2].name === "best_guess"))
        ) {
          delayInitAst = node.args[2];
        }
      }
    }
    switch (node.type) {
      case "paren":
        inspectExistingDelay(node.expr);
        break;
      case "unary":
        inspectExistingDelay(node.arg);
        break;
      case "binary":
        inspectExistingDelay(node.left);
        inspectExistingDelay(node.right);
        break;
      case "ternary":
        inspectExistingDelay(node.cond);
        inspectExistingDelay(node.whenTrue);
        inspectExistingDelay(node.whenFalse);
        break;
      case "call":
        for (const a of node.args) inspectExistingDelay(a);
        break;
    }
  };
  inspectExistingDelay(ast);

  let undelayedCount = 0;

  const transform = (node: AstNode, isDelayFirstArg: boolean, isDelayInitArg = false): AstNode => {
    if (node.type === "symbol") {
      if (node.name === symbol && !isDelayFirstArg) {
        undelayedCount++;
        if (isDelayInitArg) {
          return delayInitAst;
        }
        return {
          type: "call",
          name: "delay",
          args: [{ type: "symbol", name: symbol }, delayStepAst, delayInitAst]
        };
      }
      return node;
    }
    switch (node.type) {
      case "number":
      case "string":
        return node;
      case "paren":
        return { type: "paren", expr: transform(node.expr, false) };
      case "unary":
        return { type: "unary", op: node.op, arg: transform(node.arg, false) };
      case "binary":
        return {
          ...node,
          left: transform(node.left, false),
          right: transform(node.right, false)
        };
      case "ternary":
        return {
          type: "ternary",
          cond: transform(node.cond, false),
          whenTrue: transform(node.whenTrue, false),
          whenFalse: transform(node.whenFalse, false)
        };
      case "call": {
        const isDelay = node.name === "delay";
        return {
          type: "call",
          name: node.name,
          args: node.args.map((arg, idx) => transform(arg, isDelay && idx === 0, isDelay && idx === 2))
        };
      }
    }
  };

  const transformed = transform(ast, false);
  if (undelayedCount === 0) {
    return {
      hasSelfReference: false,
      undelayedCount: 0,
      repairedFormula: raw,
      suggestion: null,
      parseError: null
    };
  }

  const repairedFormula = serializeAst(transformed);
  const initStr = serializeAst(delayInitAst);
  const stepStr = serializeAst(delayStepAst);
  return {
    hasSelfReference: true,
    undelayedCount,
    repairedFormula,
    suggestion: `Wrap self-reference "${symbol}" in delay(${symbol}, ${stepStr}, ${initStr}) to prevent a circular dependency.`,
    parseError: null
  };
}

// ---- Rule 2: Formula Identifier Extraction & Phantom Symbol Stubbing ----

export interface SymbolUsageMeta {
  usedSymbols: Set<string>;
  divisorSymbols: Set<string>;
  delayInitialSymbols: Set<string>;
  nonDelayInitialSymbols: Set<string>;
  additivePairs: Array<[string, string]>;
  topLevelAdditiveSymbols: Set<string>;
}

export function analyzeFormulaSymbols(
  rawFormula: string,
  allowedUnits: Set<string> = new Set([...KNOWN_CURRENCIES, ...KNOWN_UNIT_TOKENS])
): { meta: SymbolUsageMeta; parseError: string | null } {
  const empty: SymbolUsageMeta = {
    usedSymbols: new Set(),
    divisorSymbols: new Set(),
    delayInitialSymbols: new Set(),
    nonDelayInitialSymbols: new Set(),
    additivePairs: [],
    topLevelAdditiveSymbols: new Set()
  };

  const { ast, error } = parseFormulaAst(rawFormula);
  if (error || !ast) return { meta: empty, parseError: error };

  const isModelSymbol = (name: string): boolean => {
    if (!name || name.startsWith("$")) return false;
    if (BUILTIN_SCOPE_SYMBOLS.has(name)) return false;
    if (allowedUnits.has(name)) return false;
    return true;
  };

  const collectAdditiveTerms = (node: AstNode): AstNode[] => {
    if (node.type === "paren") return collectAdditiveTerms(node.expr);
    if (node.type === "binary" && (node.op === "+" || node.op === "-")) {
      return [...collectAdditiveTerms(node.left), ...collectAdditiveTerms(node.right)];
    }
    return [node];
  };

  // Track top-level additive symbol terms (e.g. fixedCost + variableCost)
  for (const term of collectAdditiveTerms(ast)) {
    const unwrapped = term.type === "paren" ? term.expr : term;
    if (unwrapped.type === "symbol" && isModelSymbol(unwrapped.name)) {
      empty.topLevelAdditiveSymbols.add(unwrapped.name);
    }
  }

  const walk = (node: AstNode, inDivisor: boolean, inDelayInitial: boolean): void => {
    switch (node.type) {
      case "number":
      case "string":
        return;
      case "symbol":
        if (isModelSymbol(node.name)) {
          empty.usedSymbols.add(node.name);
          if (inDivisor) empty.divisorSymbols.add(node.name);
          if (inDelayInitial) empty.delayInitialSymbols.add(node.name);
          else empty.nonDelayInitialSymbols.add(node.name);
        }
        return;
      case "paren":
        walk(node.expr, inDivisor, inDelayInitial);
        return;
      case "unary":
        walk(node.arg, inDivisor, inDelayInitial);
        return;
      case "binary":
        // Implicit multiplication right after a number (e.g. "1 workhour", "100 USD", "5 people"):
        // the right-hand identifier is a unit literal, not a factor symbol.
        if (node.implicit && node.left.type === "number" && node.right.type === "symbol") {
          return;
        }
        if (node.op === "+" || node.op === "-") {
          const leftSym = node.left.type === "symbol" ? node.left.name : null;
          const rightSym = node.right.type === "symbol" ? node.right.name : null;
          if (leftSym && rightSym && isModelSymbol(leftSym) && isModelSymbol(rightSym)) {
            empty.additivePairs.push([leftSym, rightSym]);
          }
        }
        walk(node.left, inDivisor, inDelayInitial);
        walk(node.right, inDivisor || node.op === "/" || node.op === "%", inDelayInitial);
        return;
      case "ternary":
        walk(node.cond, false, inDelayInitial);
        walk(node.whenTrue, inDivisor, inDelayInitial);
        walk(node.whenFalse, inDivisor, inDelayInitial);
        return;
      case "call": {
        const isDelay = node.name === "delay";
        node.args.forEach((arg, idx) => {
          walk(arg, inDivisor, isDelay && idx === 2);
        });
        return;
      }
    }
  };

  walk(ast, false, false);
  return { meta: empty, parseError: null };
}

export function extractFormulaSymbols(
  rawFormula: string,
  allowedUnits?: Set<string>
): string[] {
  return [...analyzeFormulaSymbols(rawFormula, allowedUnits).meta.usedSymbols];
}

function repairPhantomDelayInitials(
  rawFormula: string,
  phantomSymbols: Set<string>,
  knownNumericConstants: Map<string, string>
): { formula: string; replaced: string[] } {
  const { ast, error } = parseFormulaAst(rawFormula);
  if (error || !ast) return { formula: rawFormula, replaced: [] };

  const replaced: string[] = [];

  const transform = (node: AstNode): AstNode => {
    switch (node.type) {
      case "number":
      case "string":
      case "symbol":
        return node;
      case "paren":
        return { type: "paren", expr: transform(node.expr) };
      case "unary":
        return { type: "unary", op: node.op, arg: transform(node.arg) };
      case "binary":
        return { ...node, left: transform(node.left), right: transform(node.right) };
      case "ternary":
        return {
          type: "ternary",
          cond: transform(node.cond),
          whenTrue: transform(node.whenTrue),
          whenFalse: transform(node.whenFalse)
        };
      case "call": {
        const args = node.args.map((arg, idx) => {
          if (node.name === "delay" && idx === 2 && arg.type === "symbol" && arg.name !== "best_guess") {
            if (phantomSymbols.has(arg.name)) {
              replaced.push(arg.name);
              return { type: "number" as const, value: "0" };
            }
            const inlineVal = knownNumericConstants.get(arg.name);
            if (inlineVal !== undefined) {
              replaced.push(arg.name);
              return { type: "number" as const, value: inlineVal };
            }
          }
          return transform(arg);
        });
        return { type: "call", name: node.name, args };
      }
    }
  };

  const transformed = transform(ast);
  if (!replaced.length) return { formula: rawFormula, replaced: [] };
  return { formula: serializeAst(transformed), replaced };
}

function humanizeSymbol(symbol: string): string {
  const spaced = symbol
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
  if (!spaced) return symbol;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

const RATE_SYMBOL_RE = /(rate|ratio|pct|percent|churn|conversion|retention|share|margin|fraction|factor|multiplier|elasticity|probability|prob)/i;
const MONETARY_SYMBOL_RE = /(price|cost|fee|revenue|income|budget|wage|salary|spend|expense|arpu|mrr|arr|cac|ltv|profit|rent|bill|payroll|sales)/i;

function inferStubDefaultFormula(symbol: string, usedAsDivisor: boolean): string {
  if (usedAsDivisor) return "1";
  if (RATE_SYMBOL_RE.test(symbol)) return "0.05";
  return "0";
}

function inferStubUnit(
  symbol: string,
  referencingEntries: Array<{ unit: string; meta: SymbolUsageMeta; usedKnownUnits: string[] }>,
  unitBySymbol: Map<string, string>,
  orgCurrency: string
): string {
  // 1. Direct additive sibling with a known non-empty unit
  for (const entry of referencingEntries) {
    for (const [a, b] of entry.meta.additivePairs) {
      const sibling = a === symbol ? b : b === symbol ? a : null;
      if (sibling) {
        const siblingUnit = unitBySymbol.get(sibling);
        if (siblingUnit) return siblingUnit;
      }
    }
    // Top-level additive term inside a factor that has a non-empty unit
    if (entry.unit && entry.meta.topLevelAdditiveSymbols.has(symbol)) {
      return entry.unit;
    }
  }

  // 2. Monetary name used inside a currency-denominated formula that has no other currency factor
  if (MONETARY_SYMBOL_RE.test(symbol) && !RATE_SYMBOL_RE.test(symbol)) {
    for (const entry of referencingEntries) {
      if (entry.unit && KNOWN_CURRENCIES.has(entry.unit) && !entry.usedKnownUnits.some((u) => KNOWN_CURRENCIES.has(u))) {
        return entry.unit;
      }
    }
    if (orgCurrency && referencingEntries.some((e) => e.unit === orgCurrency)) {
      return orgCurrency;
    }
  }

  return "";
}

// ---- Rule 3: Disconnected Role Factor Wiring ----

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

const ROLE_SYMBOL_SET = new Set([
  "averageEffortCostPerHour",
  "oneTimeEffort",
  "oneTimeSpending",
  "costToOrganizationDuringInterval",
  "costToWorldDuringInterval",
  "benefitToOrganizationDuringInterval",
  "benefitToWorldDuringInterval"
]);

function isNonCurrencyPhysicalUnit(unit: string | undefined, orgCurrency: string): boolean {
  const u = String(unit || "").trim();
  if (!u) return false;
  if (u === orgCurrency || KNOWN_CURRENCIES.has(u)) return false;
  return true;
}

function classifyRoleCandidate(
  factor: DraftFactor,
  orgCurrency: string
): "revenue" | "cost" | null {
  if (!factor || !factor.symbol || ROLE_SYMBOL_SET.has(factor.symbol)) return null;
  if (factor.isHourlyCost) return null;
  if (isNonCurrencyPhysicalUnit(factor.unit, orgCurrency)) return null;

  const combined = `${factor.symbol} ${factor.name || ""}`;
  if (WORLD_EXCLUSION_RE.test(combined)) return null;
  if (STOCK_EXCLUSION_RE.test(combined)) return null;
  if (CAMEL_PER_UNIT_RE.test(factor.symbol) || PER_UNIT_OR_RATE_EXCLUSION_RE.test(combined)) return null;
  if (PROFIT_EXCLUSION_RE.test(combined)) return null;

  // Cost checked before revenue so "costOfSales" / "salesCost" / "revenueShareCost" classify as cost.
  if (COST_POSITIVE_RE.test(combined)) return "cost";
  if (REVENUE_POSITIVE_RE.test(combined)) return "revenue";
  return null;
}

function selectMaximalSinks(
  candidateSymbols: string[],
  depsBySymbol: Map<string, Set<string>>
): string[] {
  const candidateSet = new Set(candidateSymbols);
  // A candidate is superseded if another candidate directly or transitively depends on it.
  const isUsedByAnotherCandidate = (sym: string): boolean => {
    const visited = new Set<string>();
    for (const other of candidateSet) {
      if (other !== sym && depsBySymbol.get(other)?.has(sym)) {
        return true;
      }
    }
    // Check transitive path: other -> ... -> sym within drafted factors
    for (const other of candidateSet) {
      if (other === sym) continue;
      visited.clear();
      const q = [...(depsBySymbol.get(other) || [])];
      while (q.length) {
        const cur = q.pop()!;
        if (cur === sym) return true;
        if (visited.has(cur)) continue;
        visited.add(cur);
        const next = depsBySymbol.get(cur);
        if (next) {
          for (const dep of next) q.push(dep);
        }
      }
    }
    return false;
  };

  const sinks = candidateSymbols.filter((sym) => !isUsedByAnotherCandidate(sym));
  return sinks.length > 0 ? sinks : candidateSymbols;
}

function isEmptyOrZeroFormula(formula: string | undefined): boolean {
  const trimmed = String(formula ?? "").trim();
  return !trimmed || /^0+(\.0+)?$/.test(trimmed);
}

function formatRoleTerm(factor: DraftFactor, roleUnit: string): string {
  const factorUnit = String(factor.unit || "").trim();
  if (roleUnit && !factorUnit) {
    return `${factor.symbol} * (1 ${roleUnit})`;
  }
  return factor.symbol;
}

// ---- Main Entry Point ----

export function lintAndRepairDraft(
  reply: DraftReply,
  existingFactors: ExistingFactorLike[] = [],
  options: DraftLinterOptions = {}
): DraftLintResult {
  const autoRepair = options.autoRepair !== false;
  const cloned: DraftReply = {
    ...reply,
    questions: Array.isArray(reply.questions) ? reply.questions.map((q) => ({ ...q })) : [],
    groups: Array.isArray(reply.groups) ? [...reply.groups] : [],
    factors: Array.isArray(reply.factors) ? reply.factors.map((f) => ({ ...f })) : [],
    changesToExisting: Array.isArray(reply.changesToExisting)
      ? reply.changesToExisting.map((c) => ({ ...c }))
      : []
  };

  const issues: LintIssue[] = [];
  const repairs: LintRepair[] = [];
  const blockingProblems: string[] = [];
  const suggestedRoleWirings: ChangeToExisting[] = [];

  if (cloned.kind !== "draft") {
    return {
      draft: cloned,
      repaired: false,
      issues,
      repairs,
      blockingProblems,
      suggestedRoleWirings
    };
  }

  const existingBySymbol = new Map<string, ExistingFactorLike>();
  for (const ef of existingFactors) {
    if (ef && ef.symbol) existingBySymbol.set(ef.symbol, ef);
  }

  const inferredOrgCurrency =
    options.orgCurrency ||
    existingBySymbol.get(ORG_BENEFIT_SYMBOL)?.unit ||
    existingBySymbol.get(ORG_COST_SYMBOL)?.unit ||
    existingBySymbol.get("averageEffortCostPerHour")?.unit ||
    "";

  // Pass 1: Detect and repair self-referential formulas without delay()
  for (const factor of cloned.factors) {
    if (!factor || !factor.symbol) continue;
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
      continue;
    }
    if (analysis.hasSelfReference) {
      const suggestion = analysis.suggestion || `Use delay(${factor.symbol}, dt, 0) instead of ${factor.symbol}.`;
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
  }

  for (const change of cloned.changesToExisting) {
    if (!change || !change.symbol) continue;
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
      continue;
    }
    if (analysis.hasSelfReference) {
      const suggestion = analysis.suggestion || `Use delay(${change.symbol}, dt, 0) instead of ${change.symbol}.`;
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
  }

  // Pass 2: Extract formula symbols and detect/stub phantom undefined symbols
  const allowedUnits = buildAllowedUnitSet(existingFactors, cloned.factors, inferredOrgCurrency);
  const knownSymbols = new Set<string>();
  const unitBySymbol = new Map<string, string>();
  const knownNumericConstants = new Map<string, string>();

  for (const ef of existingFactors) {
    if (!ef || !ef.symbol) continue;
    knownSymbols.add(ef.symbol);
    if (ef.unit) unitBySymbol.set(ef.symbol, ef.unit);
    const fStr = String(ef.symbolFormula ?? ef.formula ?? "").trim();
    if (/^-?\d+(\.\d+)?$/.test(fStr)) knownNumericConstants.set(ef.symbol, fStr);
  }
  for (const df of cloned.factors) {
    if (!df || !df.symbol) continue;
    knownSymbols.add(df.symbol);
    if (df.unit) unitBySymbol.set(df.symbol, df.unit);
    const fStr = String(df.formula ?? "").trim();
    if (/^-?\d+(\.\d+)?$/.test(fStr)) knownNumericConstants.set(df.symbol, fStr);
  }

  interface FormulaEntryRef {
    ownerSymbol: string;
    unit: string;
    meta: SymbolUsageMeta;
    usedKnownUnits: string[];
    targetKind: "factor" | "change";
    factorRef?: DraftFactor;
    changeRef?: ChangeToExisting;
  }

  const formulaEntries: FormulaEntryRef[] = [];
  const phantomOrder: string[] = [];
  const phantomMeta = new Map<
    string,
    {
      referencedBy: Set<string>;
      usedAsDivisor: boolean;
      usedOutsideDelayInit: boolean;
      usedInDelayInit: boolean;
      entries: FormulaEntryRef[];
    }
  >();

  const registerFormulaEntry = (entry: FormulaEntryRef): void => {
    formulaEntries.push(entry);
    for (const sym of entry.meta.usedSymbols) {
      if (knownSymbols.has(sym)) continue;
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
      const pm = phantomMeta.get(sym)!;
      pm.referencedBy.add(entry.ownerSymbol);
      if (entry.meta.divisorSymbols.has(sym)) pm.usedAsDivisor = true;
      if (entry.meta.nonDelayInitialSymbols.has(sym)) pm.usedOutsideDelayInit = true;
      if (entry.meta.delayInitialSymbols.has(sym)) pm.usedInDelayInit = true;
      pm.entries.push(entry);
    }
  };

  for (const factor of cloned.factors) {
    if (!factor || !factor.symbol) continue;
    const { meta, parseError } = analyzeFormulaSymbols(factor.formula, allowedUnits);
    if (parseError) continue;
    const usedKnownUnits = [...meta.usedSymbols]
      .map((s) => unitBySymbol.get(s) || "")
      .filter(Boolean);
    registerFormulaEntry({
      ownerSymbol: factor.symbol,
      unit: factor.unit || "",
      meta,
      usedKnownUnits,
      targetKind: "factor",
      factorRef: factor
    });
  }

  for (const change of cloned.changesToExisting) {
    if (!change || !change.symbol) continue;
    const { meta, parseError } = analyzeFormulaSymbols(change.newFormula, allowedUnits);
    if (parseError) continue;
    const existingUnit = existingBySymbol.get(change.symbol)?.unit || "";
    const usedKnownUnits = [...meta.usedSymbols]
      .map((s) => unitBySymbol.get(s) || "")
      .filter(Boolean);
    registerFormulaEntry({
      ownerSymbol: change.symbol,
      unit: existingUnit,
      meta,
      usedKnownUnits,
      targetKind: "change",
      changeRef: change
    });
  }

  const phantomSet = new Set(phantomOrder);

  // Repair phantom or symbolic 3rd arguments inside delay(sym, dt, init) because the calc engine
  // only accepts a numeric literal or "best_guess" as the 3rd argument of delay().
  if (autoRepair) {
    for (const entry of formulaEntries) {
      if (!entry.meta.delayInitialSymbols.size) continue;
      const before =
        entry.targetKind === "factor" ? entry.factorRef!.formula : entry.changeRef!.newFormula;
      const fixed = repairPhantomDelayInitials(before, phantomSet, knownNumericConstants);
      if (fixed.replaced.length) {
        if (entry.targetKind === "factor") entry.factorRef!.formula = fixed.formula;
        else entry.changeRef!.newFormula = fixed.formula;
        repairs.push({
          code: "DELAY_INITIAL_REPAIRED",
          symbol: entry.ownerSymbol,
          before,
          after: fixed.formula,
          message: `Replaced non-numeric delay() initial value (${fixed.replaced.join(", ")}) in "${entry.ownerSymbol}" with a numeric literal.`
        });
      }
    }
  }

  for (const phantomSym of phantomOrder) {
    const pm = phantomMeta.get(phantomSym)!;
    const refs = [...pm.referencedBy];
    const onlyInDelayInit = pm.usedInDelayInit && !pm.usedOutsideDelayInit;

    issues.push({
      code: "PHANTOM_SYMBOL",
      severity: "error",
      symbol: phantomSym,
      message: `Formula(s) in ${refs.map((r) => `"${r}"`).join(", ")} reference undefined symbol "${phantomSym}".`,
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
        if (!cloned.groups.includes(stubGroup)) cloned.groups.push(stubGroup);

        const stubFactor: DraftFactor = {
          name: humanizeSymbol(phantomSym),
          symbol: phantomSym,
          formula: defaultFormula,
          unit: inferredUnit,
          group: stubGroup,
          explanation: `Auto-generated constant placeholder for undefined symbol "${phantomSym}" referenced by ${refs.join(", ")}.`,
          isEstimate: true,
          estimateReasoning: `Auto-stubbed by draft linter because "${phantomSym}" was referenced without a definition; replace with your actual value.`,
          isHourlyCost: false
        };
        cloned.factors.push(stubFactor);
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
  }

  // Pass 3: Detect disconnected organization role factors when changesToExisting leaves them unwired
  const existingChangeSymbols = new Set(cloned.changesToExisting.map((c) => c.symbol));
  const changesWereEmpty = cloned.changesToExisting.length === 0;

  const depsByDraftSymbol = new Map<string, Set<string>>();
  for (const factor of cloned.factors) {
    if (!factor || !factor.symbol) continue;
    const { meta } = analyzeFormulaSymbols(factor.formula, allowedUnits);
    depsByDraftSymbol.set(factor.symbol, meta.usedSymbols);
  }

  const revenueCandidates: DraftFactor[] = [];
  const costCandidates: DraftFactor[] = [];
  for (const factor of cloned.factors) {
    const cls = classifyRoleCandidate(factor, inferredOrgCurrency);
    if (cls === "revenue") revenueCandidates.push(factor);
    else if (cls === "cost") costCandidates.push(factor);
  }

  const factorBySymbol = new Map(cloned.factors.map((f) => [f.symbol, f]));
  const revenueSinks = selectMaximalSinks(
    revenueCandidates.map((f) => f.symbol),
    depsByDraftSymbol
  )
    .map((s) => factorBySymbol.get(s)!)
    .filter(Boolean);

  const costSinks = selectMaximalSinks(
    costCandidates.map((f) => f.symbol),
    depsByDraftSymbol
  )
    .map((s) => factorBySymbol.get(s)!)
    .filter(Boolean);

  const maybeWireRole = (
    roleSymbol: string,
    sinks: DraftFactor[],
    kind: "benefit" | "cost"
  ): void => {
    if (!sinks.length) return;
    const existingRole = existingBySymbol.get(roleSymbol);
    if (!existingRole) return;
    if (existingChangeSymbols.has(roleSymbol)) return;

    const existingFormula = String(existingRole.symbolFormula ?? existingRole.formula ?? "").trim();
    const roleIsBlank = isEmptyOrZeroFormula(existingFormula);
    const existingUsed = analyzeFormulaSymbols(existingFormula, allowedUnits).meta.usedSymbols;
    const unwiredSinks = sinks.filter((f) => !existingUsed.has(f.symbol));
    if (!unwiredSinks.length) return;

    // Trigger when changesToExisting was empty, OR the role node is still at its default "0"
    // formula while drafted revenue/cost sinks exist.
    if (!changesWereEmpty && !roleIsBlank) return;

    const roleUnit = existingRole.unit || inferredOrgCurrency || "";
    const sinkTerms = unwiredSinks.map((f) => formatRoleTerm(f, roleUnit));
    let newFormula: string;

    if (kind === "cost") {
      const hasActionCostRoles =
        existingBySymbol.has("oneTimeSpending") &&
        existingBySymbol.has("oneTimeEffort") &&
        existingBySymbol.has("averageEffortCostPerHour");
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

    const wiredSymbols = unwiredSinks.map((f) => f.symbol);
    const explanation =
      kind === "benefit"
        ? `Auto-wired drafted revenue factor(s) (${wiredSymbols.join(", ")}) into organization benefit so actions produce non-zero leverage.`
        : `Auto-wired drafted cost factor(s) (${wiredSymbols.join(", ")}) into organization cost so actions reflect operating and direct costs.`;

    const suggestedChange: ChangeToExisting = {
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

  maybeWireRole(ORG_BENEFIT_SYMBOL, revenueSinks, "benefit");
  maybeWireRole(ORG_COST_SYMBOL, costSinks, "cost");

  return {
    draft: cloned,
    repaired: repairs.length > 0,
    issues,
    repairs,
    blockingProblems,
    suggestedRoleWirings
  };
}
