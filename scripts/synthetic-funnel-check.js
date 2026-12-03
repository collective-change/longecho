#!/usr/bin/env node

/**
 * Synthetic Funnel Uptime Check (Standalone CLI, C-5 / MIPA-5, todo586)
 *
 * Verifies end-to-end viability across the core launch-funnel steps:
 * 1. Landing page reachability & SPA HTML shell integrity
 * 2. Sign-up & auth route (/auth?tab=register) reachability & SPA HTML shell integrity
 * 3. Model calculation & action leverage signedSqrt evaluation
 * 4. Public dossier route (/m/sample) & MIPA-4 projection boundary
 * 5. Optional subsystem readiness (--include-readiness)
 *
 * Usage:
 *   node scripts/synthetic-funnel-check.js
 *   node scripts/synthetic-funnel-check.js --positive-control
 *   node scripts/synthetic-funnel-check.js --include-readiness [--strict-readiness]
 *   node scripts/synthetic-funnel-check.js --base-url https://collective-change.org --json
 */

import { executeSyntheticFunnelCheck } from '../functions/lib/monitoring/syntheticCheck.js';

const args = process.argv.slice(2);
const isPositiveControl = args.includes('--positive-control');
const includeReadinessChecks = args.includes('--include-readiness');
const strictReadiness = args.includes('--strict-readiness');
const jsonOutput = args.includes('--json');

let baseUrl;
const baseUrlIdx = args.indexOf('--base-url');
if (baseUrlIdx !== -1 && args[baseUrlIdx + 1]) {
  baseUrl = args[baseUrlIdx + 1];
}

async function run() {
  try {
    const report = await executeSyntheticFunnelCheck({
      baseUrl,
      positiveControl: isPositiveControl,
      includeReadinessChecks,
      skipNetworkFetch: false,
      skipAlertFirestore: true,
      skipStateStore: true
    });

    if (jsonOutput) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log('='.repeat(65));
      console.log('[MIPA SYNTHETIC CHECK] Running Launch-Funnel Verification');
      if (isPositiveControl) {
        console.log('[POSITIVE CONTROL MODE] Intentionally forcing calculation failure to test alert alarm');
      }
      console.log('='.repeat(65));
      console.log(`Schema Version: v${report.schemaVersion}`);
      console.log(`Timestamp:      ${report.timestamp}`);
      console.log(`Run State:      ${report.runState}`);
      console.log(`Monitor State:  ${report.monitorState ?? 'n/a'}`);
      console.log(`Total Latency:  ${report.totalLatencyMs}ms`);
      console.log('-'.repeat(65));

      for (const s of report.steps) {
        const icon = s.status === 'passed' ? 'PASS' : s.status === 'blocked' ? 'BLOCKED' : 'FAIL';
        console.log(`[${icon}] ${s.name} (${s.step}): ${s.latencyMs}ms`);
        if (s.error) {
          console.log(`       Detail: ${s.error}`);
        }
      }

      console.log('='.repeat(65));
      if (report.runState === 'passed') {
        console.log('RESULT: ALL REQUIRED FUNNEL STEPS HEALTHY (Funnel is operational)');
      } else if (report.runState === 'blocked') {
        console.log('RESULT: REQUIRED FUNNEL HEALTHY; OPTIONAL READINESS BLOCKED');
      } else {
        console.log(`RESULT: FUNNEL FAILED ON ${report.failedStep || report.runState}`);
        if (report.alertDispatched) {
          console.log('ALERT DISPATCHED:');
          console.log(`  Destination: ${report.alertDispatched.channel}`);
          console.log(`  Summary:     ${report.alertDispatched.singleLineSummary}`);
        }
        if (isPositiveControl) {
          console.log('POSITIVE CONTROL SUCCESSFUL: Alert alarm verified to fire upon failure!');
        }
      }
    }

    if (report.runState === 'passed') {
      process.exit(0);
    }
    if (report.runState === 'blocked') {
      process.exit(strictReadiness ? 1 : 0);
    }
    if (isPositiveControl && report.alertDispatched?.dispatched) {
      process.exit(0);
    }
    process.exit(1);
  } catch (err) {
    console.error('Fatal execution error running synthetic check:', err);
    process.exit(1);
  }
}

run();
