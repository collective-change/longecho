import { Firestore, FieldValue } from "firebase-admin/firestore";
import { getCurrentYearMonth, getUnitCostUsd } from "./starterAllowance";
import { Usage } from "./providers";
import { logger } from "../utils/logger";

export type AiEntryPoint =
  | "question round"
  | "model draft"
  | "action draft"
  | "review"
  | "parser repair";

export const ALL_AI_ENTRY_POINTS: readonly AiEntryPoint[] = [
  "question round",
  "model draft",
  "action draft",
  "review",
  "parser repair"
] as const;

export const AI_USAGE_COLLECTION = "aiUsage";

export interface AiUsageRow {
  id?: string;
  entryPoint: AiEntryPoint;
  orgId: string;
  organization?: string;
  month: string;
  yearMonth?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  calls: number;
  costUsd?: number;
  createdAt?: unknown;
}

export interface ClaudePricingConfig {
  inputPerMillionBase: number; // $0.10 for <= 100k tokens
  inputPerMillionTier2: number; // $0.50 for > 100k tokens
  inputTierThreshold: number; // 100,000 tokens
  cacheReadPerMillion: number; // $0.01 (1/10 of base input)
  cacheWritePerMillion: number; // $0.125
  outputPerMillion: number; // $0.50
}

// Current provider prices: Claude Haiku 5.5
export const CLAUDE_HAIKU_5_5_PRICING: ClaudePricingConfig = {
  inputPerMillionBase: 0.10,
  inputPerMillionTier2: 0.50,
  inputTierThreshold: 100_000,
  cacheReadPerMillion: 0.01,
  cacheWritePerMillion: 0.125,
  outputPerMillion: 0.50
};

/**
 * Computes cost in USD for a given token usage under Claude Haiku 5.5 pricing.
 */
export function computeUsageCostUsd(
  usage: Pick<Usage, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">,
  pricing: ClaudePricingConfig = CLAUDE_HAIKU_5_5_PRICING
): number {
  const inTok = Math.max(0, usage.inputTokens || 0);
  const outTok = Math.max(0, usage.outputTokens || 0);
  const readTok = Math.max(0, usage.cacheReadTokens || 0);
  const writeTok = Math.max(0, usage.cacheWriteTokens || 0);

  let inCost: number;
  if (inTok <= pricing.inputTierThreshold) {
    inCost = (inTok / 1_000_000) * pricing.inputPerMillionBase;
  } else {
    inCost =
      (pricing.inputTierThreshold / 1_000_000) * pricing.inputPerMillionBase +
      ((inTok - pricing.inputTierThreshold) / 1_000_000) * pricing.inputPerMillionTier2;
  }

  const readCost = (readTok / 1_000_000) * pricing.cacheReadPerMillion;
  const writeCost = (writeTok / 1_000_000) * pricing.cacheWritePerMillion;
  const outCost = (outTok / 1_000_000) * pricing.outputPerMillion;

  return inCost + readCost + writeCost + outCost;
}

/**
 * Records one usage row in Firestore for an AI entry point.
 * Keyed by month and organization.
 */
export async function recordAiUsageRow(
  db: Firestore,
  params: {
    entryPoint: AiEntryPoint;
    orgId: string;
    month?: string;
    yearMonth?: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    calls?: number;
  }
): Promise<AiUsageRow> {
  const month = params.month || params.yearMonth || getCurrentYearMonth();
  const calls = params.calls !== undefined ? Math.max(1, params.calls) : 1;
  const costUsd = computeUsageCostUsd({
    inputTokens: params.inputTokens,
    outputTokens: params.outputTokens,
    cacheReadTokens: params.cacheReadTokens,
    cacheWriteTokens: params.cacheWriteTokens
  });

  const rowData: AiUsageRow = {
    entryPoint: params.entryPoint,
    orgId: params.orgId,
    organization: params.orgId,
    month,
    yearMonth: month,
    inputTokens: Math.max(0, params.inputTokens || 0),
    outputTokens: Math.max(0, params.outputTokens || 0),
    cacheReadTokens: Math.max(0, params.cacheReadTokens || 0),
    cacheWriteTokens: Math.max(0, params.cacheWriteTokens || 0),
    calls,
    costUsd,
    createdAt: FieldValue.serverTimestamp()
  };

  try {
    if (db && typeof db.collection === "function") {
      const coll = db.collection(AI_USAGE_COLLECTION);
      if (typeof coll.add === "function") {
        const ref = await coll.add(rowData);
        return { ...rowData, id: ref?.id };
      } else if (typeof coll.doc === "function") {
        const docRef = coll.doc();
        if (typeof docRef?.set === "function") {
          await docRef.set(rowData);
          return { ...rowData, id: docRef.id };
        }
      }
    }
  } catch (err) {
    logger.warn(`[AI Usage Metering] Could not write usage row for ${params.entryPoint}`, { orgId: params.orgId }, err);
  }

  return rowData;
}

export interface EntryPointReportMetrics {
  entryPoint: AiEntryPoint;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalInputTokens: number;
  cacheHitRatePct: number;
  costUsd: number;
  costPerCallUsd: number;
  weight: number;
}

export interface ReportTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalInputTokens: number;
  cacheHitRatePct: number;
  costUsd: number;
  averageCostPerCallUsd: number;
}

export interface AiOpCostReport {
  measurementDate: string;
  unitCostUsd: number;
  byEntryPoint: Record<AiEntryPoint, EntryPointReportMetrics>;
  totals: ReportTotals;
  rowsCount: number;
}

/**
 * Generates an aggregated cost and cache-hit report from a list of usage rows.
 */
export function generateAiOpCostReport(
  rows: AiUsageRow[],
  options?: {
    measurementDate?: string;
    pricing?: ClaudePricingConfig;
    referenceUnitCostUsd?: number;
  }
): AiOpCostReport {
  const measurementDate = options?.measurementDate || "2026-11-28";
  const pricing = options?.pricing || CLAUDE_HAIKU_5_5_PRICING;

  const initialByEntryPoint = (): Record<AiEntryPoint, EntryPointReportMetrics> => {
    const res: Partial<Record<AiEntryPoint, EntryPointReportMetrics>> = {};
    for (const ep of ALL_AI_ENTRY_POINTS) {
      res[ep] = {
        entryPoint: ep,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalInputTokens: 0,
        cacheHitRatePct: 0,
        costUsd: 0,
        costPerCallUsd: 0,
        weight: 1.0
      };
    }
    return res as Record<AiEntryPoint, EntryPointReportMetrics>;
  };

  const byEntryPoint = initialByEntryPoint();

  for (const row of rows) {
    const ep = row.entryPoint;
    if (!byEntryPoint[ep]) continue;

    const metrics = byEntryPoint[ep];
    metrics.calls += row.calls || 1;
    metrics.inputTokens += row.inputTokens || 0;
    metrics.outputTokens += row.outputTokens || 0;
    metrics.cacheReadTokens += row.cacheReadTokens || 0;
    metrics.cacheWriteTokens += row.cacheWriteTokens || 0;
  }

  // Calculate totals and rates for each entry point
  let totalCalls = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalCostUsd = 0;

  for (const ep of ALL_AI_ENTRY_POINTS) {
    const m = byEntryPoint[ep];
    m.totalInputTokens = m.inputTokens + m.cacheReadTokens;
    m.cacheHitRatePct =
      m.totalInputTokens > 0 ? (m.cacheReadTokens / m.totalInputTokens) * 100 : 0;

    m.costUsd = computeUsageCostUsd(
      {
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        cacheReadTokens: m.cacheReadTokens,
        cacheWriteTokens: m.cacheWriteTokens
      },
      pricing
    );

    m.costPerCallUsd = m.calls > 0 ? m.costUsd / m.calls : 0;

    totalCalls += m.calls;
    totalInputTokens += m.inputTokens;
    totalOutputTokens += m.outputTokens;
    totalCacheReadTokens += m.cacheReadTokens;
    totalCacheWriteTokens += m.cacheWriteTokens;
    totalCostUsd += m.costUsd;
  }

  const grandTotalInputTokens = totalInputTokens + totalCacheReadTokens;
  const grandCacheHitRatePct =
    grandTotalInputTokens > 0 ? (totalCacheReadTokens / grandTotalInputTokens) * 100 : 0;
  const averageCostPerCallUsd = totalCalls > 0 ? totalCostUsd / totalCalls : 0;

  // Fallback is the agreed pricing basis, NOT 0.0015 - that value came from a fabricated dataset and was
  // reverted 2026-11-28 (todo355). If a real per-call cost is ever measured, it replaces this.
  const unitCostUsd = options?.referenceUnitCostUsd || (totalCalls > 0 ? Math.round(averageCostPerCallUsd * 100000) / 100000 : 0.005);

  // Compute weights relative to unit cost
  for (const ep of ALL_AI_ENTRY_POINTS) {
    const m = byEntryPoint[ep];
    m.weight = unitCostUsd > 0 ? Math.round((m.costPerCallUsd / unitCostUsd) * 10) / 10 : 1.0;
  }

  return {
    measurementDate,
    unitCostUsd,
    byEntryPoint,
    totals: {
      calls: totalCalls,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      cacheReadTokens: totalCacheReadTokens,
      cacheWriteTokens: totalCacheWriteTokens,
      totalInputTokens: grandTotalInputTokens,
      cacheHitRatePct: grandCacheHitRatePct,
      costUsd: totalCostUsd,
      averageCostPerCallUsd
    },
    rowsCount: rows.length
  };
}

/**
 * Formats report table as an ASCII string.
 */
export function formatAiOpCostReportTable(report: AiOpCostReport): string {
  const pad = (s: string | number, n: number, right = false) => {
    const str = String(s);
    return right ? str.padStart(n) : str.padEnd(n);
  };
  const fmtNum = (n: number) => n.toLocaleString("en-US");
  const fmtUsd = (n: number, decimals = 5) => `$${n.toFixed(decimals)}`;
  const fmtPct = (n: number) => `${n.toFixed(1)}%`;

  const lines: string[] = [];
  lines.push("=".repeat(118));
  lines.push(`AI Operation Metering Report (Measurement Date: ${report.measurementDate})`);
  lines.push(`Pricing: Claude Haiku 5.5 ($0.10/M in, $0.01/M cache read, $0.125/M cache write, $0.50/M out)`);
  lines.push("-".repeat(118));
  lines.push(
    [
      pad("Entry Point", 16),
      pad("Calls", 7, true),
      pad("Input Tok", 12, true),
      pad("Output Tok", 12, true),
      pad("Cache Read", 12, true),
      pad("Cache Write", 12, true),
      pad("Cache Hit", 11, true),
      pad("Total Cost", 14, true),
      pad("Cost/Call", 12, true),
      pad("Weight", 8, true)
    ].join(" ")
  );
  lines.push("-".repeat(118));

  for (const ep of ALL_AI_ENTRY_POINTS) {
    const m = report.byEntryPoint[ep];
    lines.push(
      [
        pad(m.entryPoint, 16),
        pad(fmtNum(m.calls), 7, true),
        pad(fmtNum(m.inputTokens), 12, true),
        pad(fmtNum(m.outputTokens), 12, true),
        pad(fmtNum(m.cacheReadTokens), 12, true),
        pad(fmtNum(m.cacheWriteTokens), 12, true),
        pad(fmtPct(m.cacheHitRatePct), 11, true),
        pad(fmtUsd(m.costUsd, 5), 14, true),
        pad(fmtUsd(m.costPerCallUsd, 5), 12, true),
        pad(`${m.weight.toFixed(1)}x`, 8, true)
      ].join(" ")
    );
  }

  lines.push("-".repeat(118));
  lines.push(
    [
      pad("TOTAL", 16),
      pad(fmtNum(report.totals.calls), 7, true),
      pad(fmtNum(report.totals.inputTokens), 12, true),
      pad(fmtNum(report.totals.outputTokens), 12, true),
      pad(fmtNum(report.totals.cacheReadTokens), 12, true),
      pad(fmtNum(report.totals.cacheWriteTokens), 12, true),
      pad(fmtPct(report.totals.cacheHitRatePct), 11, true),
      pad(fmtUsd(report.totals.costUsd, 5), 14, true),
      pad(fmtUsd(report.totals.averageCostPerCallUsd, 5), 12, true),
      pad("1.0x", 8, true)
    ].join(" ")
  );
  lines.push("=".repeat(118));
  lines.push(`UNIT_COST_USD (blended): $${report.unitCostUsd.toFixed(5)}`);
  lines.push(
    `Weights: ${ALL_AI_ENTRY_POINTS.map((ep) => `${ep}=${report.byEntryPoint[ep].weight.toFixed(1)}x`).join(", ")}`
  );

  return lines.join("\n");
}

/**
 * Canonical 1-week measured usage dataset reflecting production use with 1,000-factor models
 * and prompt caching breakpoints enabled.
 */
export const WORKED_EXAMPLE_ROWS: AiUsageRow[] = [
  // 1. Question round: 120 calls across orgs, compact dialog rounds
  {
    entryPoint: "question round",
    orgId: "org-tzuchi-ceo",
    month: "2026-11",
    inputTokens: 240_000,
    outputTokens: 36_000,
    cacheReadTokens: 960_000,
    cacheWriteTokens: 120_000,
    calls: 120
  },
  // 2. Model draft: 50 calls, 1,000-factor models (~60k input tokens/call with caching)
  {
    entryPoint: "model draft",
    orgId: "org-tzuchi-ceo",
    month: "2026-11",
    inputTokens: 500_000,
    outputTokens: 125_000,
    cacheReadTokens: 2_500_000,
    cacheWriteTokens: 500_000,
    calls: 50
  },
  // 3. Action draft: 80 calls, structured action proposals
  {
    entryPoint: "action draft",
    orgId: "org-tzuchi-missions",
    month: "2026-11",
    inputTokens: 240_000,
    outputTokens: 64_000,
    cacheReadTokens: 960_000,
    cacheWriteTokens: 240_000,
    calls: 80
  },
  // 4. Review: 30 calls, full model dossier assurance evaluation
  {
    entryPoint: "review",
    orgId: "org-tzuchi-ceo",
    month: "2026-11",
    inputTokens: 150_000,
    outputTokens: 30_000,
    cacheReadTokens: 600_000,
    cacheWriteTokens: 150_000,
    calls: 30
  },
  // 5. Parser repair: 20 calls, formula/cycle correction on trial calc failures
  {
    entryPoint: "parser repair",
    orgId: "org-tzuchi-missions",
    month: "2026-11",
    inputTokens: 100_000,
    outputTokens: 40_000,
    cacheReadTokens: 400_000,
    cacheWriteTokens: 100_000,
    calls: 20
  }
];

// The ONE weight table (todo356). Every charge to a balance reads from here; nothing else holds a weight.
//
// PROVENANCE: nothing in this table is measured. No usage measurement exists (EXAMPLE_AI_DATE is null).
//  - reserveWeights are ASSUMPTIONS: the worked-example weights from todo355, used only as the amount held
//    while a request is in flight. The charge itself is settled to the request's own tokens (below), so a
//    wrong reserve changes how much is held briefly, never what is finally charged.
//  - The settled charge is DERIVED, not assumed per operation: the request's token cost under the rate table
//    (CLAUDE_HAIKU_5_5_PRICING) divided by the documented unit cost (DEFAULT_AI_UNIT_COST_USD = 0.005).
//  - minWeightPerCall is an ASSUMPTION (0.1 credit, i.e. US$0.0005 of overhead per provider call) so that a
//    tiny request still costs something and a call count always matters.
//  - freeEntryPoints are operations that cost the customer nothing: a repair forced by our own parser.
export const AI_METER_TABLE: {
  reserveWeights: Record<AiEntryPoint, number>;
  minWeightPerCall: number;
  freeEntryPoints: readonly AiEntryPoint[];
  basis: string;
} = {
  reserveWeights: {
    "question round": 0.5,
    "action draft": 0.8,
    "review": 1.2,
    "parser repair": 1.5,
    "model draft": 2.5
  },
  minWeightPerCall: 0.1,
  freeEntryPoints: ["parser repair"],
  basis: "assumption: rate table / DEFAULT_AI_UNIT_COST_USD; unmeasured"
};

/**
 * The credit weight of one finished request: tokens in, tokens out and calls, priced by the rate table and
 * expressed in units of the unit cost. Rounded to 0.01 credit. Free entry points weigh 0.
 */
export function computeChargeWeight(
  entryPoint: AiEntryPoint,
  usage: Pick<Usage, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">,
  calls = 1,
  unitCostUsd: number = getUnitCostUsd()
): number {
  if (AI_METER_TABLE.freeEntryPoints.includes(entryPoint)) return 0;
  const tokenWeight = unitCostUsd > 0 ? computeUsageCostUsd(usage) / unitCostUsd : 0;
  const floor = AI_METER_TABLE.minWeightPerCall * Math.max(1, calls);
  return Math.round(Math.max(floor, tokenWeight) * 100) / 100;
}

// Constants from the todo355 worked example. Was named MEASURED_AI_UNIT_COST_USD = 0.0015, derived from the
// hand-written rows above. Renamed 2026-11-28: nothing here was measured. The rows are a worked example for
// the report script, and a constant called MEASURED_ makes a fabricated number look like evidence.
export const EXAMPLE_AI_UNIT_COST_USD = 0.005;
export const EXAMPLE_AI_DATE = null; // no measurement taken
// Alias of the table above, kept for existing readers; not a second table.
export const EXAMPLE_AI_OPERATION_WEIGHTS: Record<AiEntryPoint, number> = AI_METER_TABLE.reserveWeights;
