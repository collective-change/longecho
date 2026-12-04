#!/usr/bin/env node

/**
 * Deferred milestone-gated initializer for the private `longecho-offline` repo (todo635).
 *
 * Refuses to create ANY directories or files unless:
 *   1. Verified paying customer count >= 1 (`--paying-customers <n>`), AND
 *   2. Repository segregation invariants pass (`visibility: "private"`,
 *      segregated target directory outside public repositories, private remote URL).
 *
 * Usage:
 *   node scripts/init-longecho-offline.mjs --paying-customers 0 --json
 *   node scripts/init-longecho-offline.mjs --paying-customers 1 --dry-run --json
 *   node scripts/init-longecho-offline.mjs --paying-customers 1 --target-dir /segregated/longecho-offline
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LONGECHO_OFFLINE_REPO_SPEC,
  buildOfflineRepoSkeletonPlan
} from "../src/utils/longechoOfflineGate.js";
import { logger, newTraceId } from "../src/utils/logger.js";

/**
 * Idempotently materializes the `longecho-offline` repository skeleton ONLY when
 * the paying customer milestone gate is unblocked and segregation checks pass.
 *
 * Existing files are never overwritten (replay-safe).
 *
 * @param {{
 *   payingCustomerCount?: number,
 *   payingOrgs?: Array<object>,
 *   targetDir?: string,
 *   visibility?: string,
 *   repoOwner?: string,
 *   repoName?: string,
 *   remoteUrl?: string,
 *   publicRepoRoots?: string[],
 *   dryRun?: boolean,
 *   enforceFeatureFlag?: boolean,
 *   flagEnabled?: boolean,
 *   traceId?: string,
 *   log?: boolean
 * }} options
 */
export function materializeOfflineRepoSkeleton(options = {}) {
  const traceId = options.traceId || newTraceId();
  const dryRun = options.dryRun === true;
  const metrics = {};
  if (Object.prototype.hasOwnProperty.call(options, "payingCustomerCount")) {
    metrics.payingCustomerCount = options.payingCustomerCount;
  }
  if (Array.isArray(options.payingOrgs)) {
    metrics.payingOrgs = options.payingOrgs;
  }

  const publicRepoRoots = Array.isArray(options.publicRepoRoots)
    ? options.publicRepoRoots
    : [process.cwd()];

  const repoConfig = {
    repoOwner: options.repoOwner ?? LONGECHO_OFFLINE_REPO_SPEC.repoOwner,
    repoName: options.repoName ?? LONGECHO_OFFLINE_REPO_SPEC.repoName,
    visibility: options.visibility ?? LONGECHO_OFFLINE_REPO_SPEC.visibility,
    publicRepoRoots
  };
  if (options.targetDir !== undefined) repoConfig.targetDir = options.targetDir;
  if (options.remoteUrl !== undefined) repoConfig.remoteUrl = options.remoteUrl;

  const plan = buildOfflineRepoSkeletonPlan(metrics, repoConfig, {
    enforceFeatureFlag: options.enforceFeatureFlag,
    flagEnabled: options.flagEnabled,
    traceId,
    log: options.log
  });

  if (!plan.allowed) {
    return {
      schemaVersion: plan.schemaVersion,
      todoId: plan.todoId,
      status: plan.status,
      allowed: false,
      materialized: false,
      dryRun,
      idempotencyKey: plan.idempotencyKey,
      traceId,
      createdDirs: [],
      createdFiles: [],
      skippedFiles: [],
      reason: plan.reason,
      plan
    };
  }

  if (dryRun) {
    return {
      schemaVersion: plan.schemaVersion,
      todoId: plan.todoId,
      status: "dry-run",
      allowed: true,
      materialized: false,
      dryRun: true,
      idempotencyKey: plan.idempotencyKey,
      traceId,
      createdDirs: [],
      createdFiles: [],
      skippedFiles: [],
      reason: "Dry run succeeded: milestone met and segregation invariants passed.",
      plan
    };
  }

  if (!options.targetDir || !String(options.targetDir).trim()) {
    return {
      schemaVersion: plan.schemaVersion,
      todoId: plan.todoId,
      status: "rejected",
      allowed: false,
      materialized: false,
      dryRun: false,
      idempotencyKey: plan.idempotencyKey,
      traceId,
      createdDirs: [],
      createdFiles: [],
      skippedFiles: [],
      reason: "A segregated targetDir is required to materialize the repository skeleton.",
      plan
    };
  }

  const resolvedRoot = path.resolve(String(options.targetDir));
  const createdDirs = [];
  const createdFiles = [];
  const skippedFiles = [];

  if (!fs.existsSync(resolvedRoot)) {
    fs.mkdirSync(resolvedRoot, { recursive: true });
    createdDirs.push(".");
  }

  for (const relDir of plan.directories) {
    const absDir = path.join(resolvedRoot, relDir);
    if (!fs.existsSync(absDir)) {
      fs.mkdirSync(absDir, { recursive: true });
      createdDirs.push(relDir);
    }
  }

  for (const file of plan.files) {
    const absFile = path.join(resolvedRoot, file.path);
    const parentDir = path.dirname(absFile);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    if (fs.existsSync(absFile)) {
      skippedFiles.push(file.path);
    } else {
      fs.writeFileSync(absFile, file.content, "utf8");
      createdFiles.push(file.path);
    }
  }

  if (options.log !== false) {
    logger.info("longecho-offline private skeleton materialized", {
      action: "longechoOffline.materializeSkeleton",
      traceId,
      idempotencyKey: plan.idempotencyKey,
      createdCount: createdFiles.length,
      skippedCount: skippedFiles.length
    });
  }

  return {
    schemaVersion: plan.schemaVersion,
    todoId: plan.todoId,
    status: "materialized",
    allowed: true,
    materialized: true,
    dryRun: false,
    idempotencyKey: plan.idempotencyKey,
    traceId,
    targetDir: resolvedRoot,
    createdDirs,
    createdFiles,
    skippedFiles,
    reason:
      skippedFiles.length > 0 && createdFiles.length === 0
        ? "Skeleton already present (idempotent no-op)."
        : `Materialized ${createdFiles.length} file(s), skipped ${skippedFiles.length} existing file(s).`,
    plan
  };
}

function parseCliArgs(argv) {
  const args = {
    payingCustomerCount: 0,
    visibility: "private",
    dryRun: false,
    json: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--paying-customers" && i + 1 < argv.length) {
      args.payingCustomerCount = Number(argv[i + 1]);
      i += 1;
    } else if (token === "--target-dir" && i + 1 < argv.length) {
      args.targetDir = argv[i + 1];
      i += 1;
    } else if (token === "--visibility" && i + 1 < argv.length) {
      args.visibility = argv[i + 1];
      i += 1;
    } else if (token === "--remote-url" && i + 1 < argv.length) {
      args.remoteUrl = argv[i + 1];
      i += 1;
    } else if (token === "--dry-run") {
      args.dryRun = true;
    } else if (token === "--json") {
      args.json = true;
    }
  }

  return args;
}

const isDirectExecution =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isDirectExecution) {
  const cli = parseCliArgs(process.argv.slice(2));
  const result = materializeOfflineRepoSkeleton({
    payingCustomerCount: cli.payingCustomerCount,
    targetDir: cli.targetDir,
    visibility: cli.visibility,
    remoteUrl: cli.remoteUrl,
    dryRun: cli.dryRun,
    log: !cli.json
  });

  if (cli.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`[todo635] status=${result.status} allowed=${result.allowed}: ${result.reason}\n`);
  }

  if (result.status === "rejected") {
    process.exitCode = 1;
  }
}
