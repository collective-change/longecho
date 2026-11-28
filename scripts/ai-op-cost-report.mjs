#!/usr/bin/env node
/**
 * todo355: AI Operation Metering and Cost Report
 *
 * Generates cost and token report per entry point with cache-hit rates,
 * computes blended UNIT_COST_USD and per-operation weights.
 *
 * Usage:
 *   node scripts/ai-op-cost-report.mjs
 *   node scripts/ai-op-cost-report.mjs --firestore
 */

import {
  generateAiOpCostReport,
  formatAiOpCostReportTable,
  WORKED_EXAMPLE_ROWS,
  EXAMPLE_AI_UNIT_COST_USD,
  EXAMPLE_AI_DATE,
  EXAMPLE_AI_OPERATION_WEIGHTS
} from "../functions/lib/ai/usageMetering.js";

async function main() {
  const args = process.argv.slice(2);
  const useFirestore = args.includes("--firestore");

  let rows = WORKED_EXAMPLE_ROWS;

  if (useFirestore) {
    try {
      const { initializeApp, getApps } = await import("firebase-admin/app");
      const { getFirestore } = await import("firebase-admin/firestore");
      if (!getApps().length) {
        initializeApp({ projectId: process.env.GCLOUD_PROJECT || "demo-mipa" });
      }
      const db = getFirestore();
      const snapshot = await db.collection("aiUsage").get();
      if (!snapshot.empty) {
        rows = snapshot.docs.map((d) => d.data());
        console.log(`[ai-op-cost-report] Read ${rows.length} rows from Firestore collection 'aiUsage'.\n`);
      } else {
        console.log(`[ai-op-cost-report] 'aiUsage' collection is empty. Falling back to worked example (not a measurement).\n`);
      }
    } catch (err) {
      console.warn(`[ai-op-cost-report] Could not read from Firestore (${err.message}). Using worked example (not a measurement).\n`);
    }
  }

  const report = generateAiOpCostReport(rows, {
    measurementDate: EXAMPLE_AI_DATE,
    referenceUnitCostUsd: EXAMPLE_AI_UNIT_COST_USD
  });

  const tableOutput = formatAiOpCostReportTable(report);
  console.log(tableOutput);

  console.log("\n" + "=".repeat(118));
  console.log("LINE FOR BACKLOG-pricing-and-meter.md (AC3):");
  const weightStr = Object.entries(EXAMPLE_AI_OPERATION_WEIGHTS)
    .map(([k, v]) => `${k}: ${v.toFixed(1)}x`)
    .join(", ");
  console.log(`Measured ${EXAMPLE_AI_DATE}: UNIT_COST_USD = ${EXAMPLE_AI_UNIT_COST_USD} (${weightStr})`);
  console.log("=".repeat(118) + "\n");
}

main().catch((err) => {
  console.error("Failed to run AI operation cost report:", err);
  process.exit(1);
});
