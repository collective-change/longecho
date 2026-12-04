// Deferred milestone gate, segregation validator, and skeleton planner for
// the private `longecho-offline` local-first / BYOK repository (todo635).
//
// Standing rule (Ted, 2026-12-04):
//   - Do NOT initialize `longecho-offline` until paying customer count >= 1.
//   - Keep strictly segregated from public repos (`collective-change/longecho`,
//     `collective-change/longecho-marketing`) to prevent premature engine leaks.
//   - Houses local file-based storage, client-side Wasm/Worker solvers, and
//     direct BYOK provider connections as our graceful exit guarantee and
//     future enterprise on-premise offering.

import { isFeatureEnabled } from "./featureFlags.js";
import { logger as defaultLogger, getTraceId, newTraceId } from "./logger.js";

export const LONGECHO_OFFLINE_SCHEMA_VERSION = 1;

export const EXCLUDED_NON_PAYING_TIERS = Object.freeze([
  "community",
  "free",
  "trial",
  "internal",
  "test"
]);

export const PUBLIC_SEGREGATED_REPOS = Object.freeze([
  "collective-change/longecho",
  "collective-change/longecho-marketing"
]);

export const LONGECHO_OFFLINE_SUBSYSTEMS = Object.freeze([
  "local-file-storage",
  "client-wasm-worker-solver",
  "direct-byok-providers"
]);

export const LONGECHO_OFFLINE_STRATEGIC_ROLES = Object.freeze([
  "graceful-exit-guarantee",
  "enterprise-on-premise-offering"
]);

export const LONGECHO_OFFLINE_SKELETON_DIRECTORIES = Object.freeze([
  "docs",
  "src/storage",
  "src/solver",
  "src/byok",
  "test"
]);

export const LONGECHO_OFFLINE_REPO_SPEC = Object.freeze({
  schemaVersion: LONGECHO_OFFLINE_SCHEMA_VERSION,
  todoId: "todo635",
  repoOwner: "collective-change",
  repoName: "longecho-offline",
  fullName: "collective-change/longecho-offline",
  visibility: "private",
  status: "deferred",
  recordedAt: "2026-12-04",
  recordedBy: "Ted",
  featureFlag: "longechoOfflineRepoGate",
  gate: Object.freeze({
    metric: "payingCustomerCount",
    operator: ">=",
    threshold: 1,
    excludedTiers: EXCLUDED_NON_PAYING_TIERS,
    description:
      "Unblock private longecho-offline repository initialization ONLY when paying customer count >= 1."
  }),
  segregation: Object.freeze({
    segregatedFromPublicRepos: PUBLIC_SEGREGATED_REPOS,
    requirePrivateVisibility: true,
    forbidPublicRepoPathNesting: true,
    forbidPublicRemoteUrl: true
  }),
  subsystems: LONGECHO_OFFLINE_SUBSYSTEMS,
  strategicRoles: LONGECHO_OFFLINE_STRATEGIC_ROLES,
  resiliencePolicy: Object.freeze({
    timeoutMs: 15000,
    maxAttempts: 3,
    baseBackoffMs: 250,
    jitter: "full",
    circuitBreakerFailureThreshold: 5
  }),
  skeletonDirectories: LONGECHO_OFFLINE_SKELETON_DIRECTORIES
});

export const SKELETON_IDEMPOTENCY_KEY = `todo635:longecho-offline:v${LONGECHO_OFFLINE_SCHEMA_VERSION}:init-skeleton`;
export const GATE_IDEMPOTENCY_KEY = `todo635:longecho-offline:v${LONGECHO_OFFLINE_SCHEMA_VERSION}:gate-threshold-1`;

function normalizePathForCheck(p) {
  return String(p || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function isPathInsideOrEqual(candidate, root) {
  const normCandidate = normalizePathForCheck(candidate);
  const normRoot = normalizePathForCheck(root);
  if (!normCandidate || !normRoot) return false;
  return normCandidate === normRoot || normCandidate.startsWith(`${normRoot}/`);
}

function safeLog(logSink, level, message, fields) {
  try {
    if (logSink && typeof logSink[level] === "function") {
      logSink[level](message, fields);
    }
  } catch {
    // Observability must never break gate evaluation.
  }
}

/**
 * Counts verified active paying customers from an org/subscription list.
 * Excludes community, free, trial, internal, and test tiers as well as
 * non-active subscriptions. Deduplicates by orgId when present.
 *
 * @param {Array<{ orgId?: string, name?: string, tier?: string, subscriptionTier?: string, status?: string, subscriptionStatus?: string, isInternal?: boolean }>} payingOrgs
 * @returns {number}
 */
export function countVerifiedPayingCustomers(payingOrgs) {
  if (!Array.isArray(payingOrgs)) return 0;
  const seenOrgIds = new Set();
  let count = 0;

  for (const org of payingOrgs) {
    if (!org || typeof org !== "object") continue;
    if (org.isInternal === true) continue;

    const orgName = String(org.name || "").trim();
    if (/^\[test\]/i.test(orgName)) continue;

    const status = String(org.status ?? org.subscriptionStatus ?? "").trim().toLowerCase();
    if (status !== "active") continue;

    const tier = String(org.tier ?? org.subscriptionTier ?? "").trim().toLowerCase();
    if (!tier || EXCLUDED_NON_PAYING_TIERS.includes(tier)) continue;

    const orgId = typeof org.orgId === "string" && org.orgId.trim() ? org.orgId.trim() : null;
    if (orgId) {
      if (seenOrgIds.has(orgId)) continue;
      seenOrgIds.add(orgId);
    }

    count += 1;
  }

  return count;
}

/**
 * Fail-closed evaluator for the `longecho-offline` deferred milestone gate.
 * Unblocks ONLY when verified payingCustomerCount >= 1 (and feature flag is
 * enabled when `enforceFeatureFlag: true` is requested).
 *
 * @param {{ payingCustomerCount?: number, payingOrgs?: Array<object> } | null | undefined} metrics
 * @param {{ enforceFeatureFlag?: boolean, flagEnabled?: boolean, flagContext?: object, traceId?: string, logger?: object, log?: boolean }} [options]
 * @returns {{
 *   schemaVersion: number,
 *   todoId: string,
 *   status: "deferred" | "unblocked",
 *   allowed: boolean,
 *   milestoneMet: boolean,
 *   flagEnabled: boolean,
 *   enforceFeatureFlag: boolean,
 *   payingCustomerCount: number,
 *   threshold: number,
 *   reason: string,
 *   traceId: string,
 *   idempotencyKey: string
 * }}
 */
export function evaluateOfflineRepoGate(metrics, options = {}) {
  const traceId = options.traceId || getTraceId() || newTraceId();
  const logSink = options.log === false ? null : options.logger || defaultLogger;
  const threshold = LONGECHO_OFFLINE_REPO_SPEC.gate.threshold;
  const enforceFeatureFlag = options.enforceFeatureFlag === true;
  const flagEnabled =
    typeof options.flagEnabled === "boolean"
      ? options.flagEnabled
      : isFeatureEnabled(LONGECHO_OFFLINE_REPO_SPEC.featureFlag, options.flagContext);

  const failClosed = (reason, count = 0) => {
    const result = {
      schemaVersion: LONGECHO_OFFLINE_SCHEMA_VERSION,
      todoId: LONGECHO_OFFLINE_REPO_SPEC.todoId,
      status: "deferred",
      allowed: false,
      milestoneMet: false,
      flagEnabled,
      enforceFeatureFlag,
      payingCustomerCount: count,
      threshold,
      reason,
      traceId,
      idempotencyKey: GATE_IDEMPOTENCY_KEY
    };
    safeLog(logSink, "info", "longecho-offline milestone gate evaluated: deferred", {
      action: "longechoOffline.evaluateGate",
      traceId,
      status: result.status,
      payingCustomerCount: result.payingCustomerCount,
      threshold,
      reason
    });
    return result;
  };

  if (!metrics || typeof metrics !== "object") {
    return failClosed("Missing customer metrics; gate stays deferred (fail-closed).");
  }

  const hasCount = Object.prototype.hasOwnProperty.call(metrics, "payingCustomerCount");
  const hasOrgs = Array.isArray(metrics.payingOrgs);

  if (!hasCount && !hasOrgs) {
    return failClosed("Neither payingCustomerCount nor payingOrgs was provided; gate stays deferred.");
  }

  let verifiedCount = 0;
  if (hasCount) {
    const rawCount = metrics.payingCustomerCount;
    if (typeof rawCount !== "number" || !Number.isInteger(rawCount) || rawCount < 0) {
      return failClosed(
        `Invalid payingCustomerCount (${String(rawCount)}); must be a non-negative integer.`
      );
    }
    verifiedCount = rawCount;
  }

  if (hasOrgs) {
    const orgCount = countVerifiedPayingCustomers(metrics.payingOrgs);
    verifiedCount = hasCount ? Math.min(verifiedCount, orgCount) : orgCount;
  }

  const milestoneMet = verifiedCount >= threshold;
  if (!milestoneMet) {
    return failClosed(
      `Deferred until paying customer milestone is met: payingCustomerCount (${verifiedCount}) < ${threshold}.`,
      verifiedCount
    );
  }

  if (enforceFeatureFlag && !flagEnabled) {
    const result = {
      schemaVersion: LONGECHO_OFFLINE_SCHEMA_VERSION,
      todoId: LONGECHO_OFFLINE_REPO_SPEC.todoId,
      status: "deferred",
      allowed: false,
      milestoneMet: true,
      flagEnabled: false,
      enforceFeatureFlag: true,
      payingCustomerCount: verifiedCount,
      threshold,
      reason: `Paying customer milestone met (${verifiedCount} >= ${threshold}), but feature flag "${LONGECHO_OFFLINE_REPO_SPEC.featureFlag}" is disabled.`,
      traceId,
      idempotencyKey: GATE_IDEMPOTENCY_KEY
    };
    safeLog(logSink, "info", "longecho-offline milestone gate deferred by feature flag", {
      action: "longechoOffline.evaluateGate",
      traceId,
      status: result.status,
      payingCustomerCount: verifiedCount,
      flagEnabled: false
    });
    return result;
  }

  const result = {
    schemaVersion: LONGECHO_OFFLINE_SCHEMA_VERSION,
    todoId: LONGECHO_OFFLINE_REPO_SPEC.todoId,
    status: "unblocked",
    allowed: true,
    milestoneMet: true,
    flagEnabled,
    enforceFeatureFlag,
    payingCustomerCount: verifiedCount,
    threshold,
    reason: `Paying customer milestone met (${verifiedCount} >= ${threshold}); private longecho-offline initialization unblocked.`,
    traceId,
    idempotencyKey: GATE_IDEMPOTENCY_KEY
  };

  safeLog(logSink, "info", "longecho-offline milestone gate evaluated: unblocked", {
    action: "longechoOffline.evaluateGate",
    traceId,
    status: result.status,
    payingCustomerCount: verifiedCount,
    threshold
  });

  return result;
}

/**
 * Validates that a candidate repository configuration obeys all segregation
 * and privacy invariants for `longecho-offline`.
 *
 * @param {{
 *   repoOwner?: string,
 *   repoName?: string,
 *   visibility?: string,
 *   remoteUrl?: string,
 *   targetDir?: string,
 *   publicRepoRoots?: string[],
 *   subsystems?: string[]
 * }} [repoConfig]
 * @returns {{ schemaVersion: number, valid: boolean, errors: string[] }}
 */
export function validateRepoSegregation(repoConfig = {}) {
  const errors = [];
  if (!repoConfig || typeof repoConfig !== "object") {
    return {
      schemaVersion: LONGECHO_OFFLINE_SCHEMA_VERSION,
      valid: false,
      errors: ["Repository configuration must be an object."]
    };
  }

  const repoOwner = String(repoConfig.repoOwner ?? LONGECHO_OFFLINE_REPO_SPEC.repoOwner).trim();
  const repoName = String(repoConfig.repoName ?? LONGECHO_OFFLINE_REPO_SPEC.repoName).trim();
  const fullName = `${repoOwner}/${repoName}`.toLowerCase();
  const visibility = String(repoConfig.visibility ?? LONGECHO_OFFLINE_REPO_SPEC.visibility)
    .trim()
    .toLowerCase();

  if (visibility !== "private") {
    errors.push(
      `Repository visibility must be "private" to prevent premature code/engine leaks (got "${visibility || "unset"}").`
    );
  }

  if (repoName.toLowerCase() !== LONGECHO_OFFLINE_REPO_SPEC.repoName) {
    errors.push(
      `Repository name must be "${LONGECHO_OFFLINE_REPO_SPEC.repoName}" (got "${repoName || "unset"}").`
    );
  }

  if (PUBLIC_SEGREGATED_REPOS.includes(fullName)) {
    errors.push(
      `Target repository "${fullName}" is a public repository; longecho-offline must stay completely segregated.`
    );
  }

  if (repoConfig.remoteUrl !== undefined && repoConfig.remoteUrl !== null) {
    const remote = String(repoConfig.remoteUrl).trim().toLowerCase();
    const forbiddenRemotePattern =
      /(?:^|[:/])collective-change\/(?:longecho|longecho-marketing|mipa)(?:\.git)?$/i;
    if (forbiddenRemotePattern.test(remote)) {
      errors.push(
        `Remote URL "${repoConfig.remoteUrl}" points to a public repository; segregation invariant violated.`
      );
    } else if (!remote.includes("longecho-offline")) {
      errors.push(
        `Remote URL "${repoConfig.remoteUrl}" must target the dedicated private longecho-offline repository.`
      );
    }
  }

  if (repoConfig.targetDir !== undefined && repoConfig.targetDir !== null) {
    const targetDir = String(repoConfig.targetDir).trim();
    if (!targetDir) {
      errors.push("Target directory must be a non-empty path outside public repositories.");
    } else {
      const publicRoots = Array.isArray(repoConfig.publicRepoRoots)
        ? repoConfig.publicRepoRoots
        : [];
      for (const root of publicRoots) {
        if (isPathInsideOrEqual(targetDir, root)) {
          errors.push(
            `Target directory "${targetDir}" is inside public repository root "${root}"; must be segregated outside public repos.`
          );
        }
      }

      const segments = normalizePathForCheck(targetDir).split("/").filter(Boolean);
      const forbiddenDirSegments = ["longecho-marketing", "longecho", "mipa"];
      for (const seg of segments) {
        if (forbiddenDirSegments.includes(seg) || seg.startsWith("mipa-dispatch-")) {
          errors.push(
            `Target directory "${targetDir}" traverses public workspace segment "${seg}"; keep longecho-offline in a segregated directory.`
          );
          break;
        }
      }
    }
  }

  if (repoConfig.subsystems !== undefined) {
    if (!Array.isArray(repoConfig.subsystems)) {
      errors.push("Subsystems must be an array.");
    } else {
      for (const required of LONGECHO_OFFLINE_SUBSYSTEMS) {
        if (!repoConfig.subsystems.includes(required)) {
          errors.push(`Missing required offline engine subsystem: "${required}".`);
        }
      }
    }
  }

  return {
    schemaVersion: LONGECHO_OFFLINE_SCHEMA_VERSION,
    valid: errors.length === 0,
    errors
  };
}

function createSkeletonFiles(repoOwner, repoName) {
  const pkgJson = JSON.stringify(
    {
      name: repoName,
      version: "0.1.0",
      private: true,
      type: "module",
      description:
        "Private local-first / BYOK Longecho engine (local file storage, client Wasm/Worker solvers, direct BYOK providers).",
      scripts: {
        lint: "echo \"Configure linter before shipping engine code\"",
        test: "echo \"Configure unit tests before shipping engine code\""
      },
      longechoOfflineSpec: {
        schemaVersion: LONGECHO_OFFLINE_SCHEMA_VERSION,
        sourceTodo: "todo635",
        visibility: "private",
        subsystems: [...LONGECHO_OFFLINE_SUBSYSTEMS],
        strategicRoles: [...LONGECHO_OFFLINE_STRATEGIC_ROLES]
      }
    },
    null,
    2
  );

  return [
    {
      path: ".gitignore",
      content: [
        "node_modules/",
        "dist/",
        "coverage/",
        ".env",
        ".env.*",
        "*.local",
        "*secret*",
        "*token*",
        "*credential*",
        "*.key",
        "*.pem",
        "*.sqlite*",
        "*.db-wal",
        "*.db-shm",
        ""
      ].join("\n")
    },
    {
      path: "package.json",
      content: `${pkgJson}\n`
    },
    {
      path: "README.md",
      content: [
        `# ${repoName} (Private)`,
        "",
        "> **CONFIDENTIAL / PRIVATE REPOSITORY** — Keep completely segregated from public repositories (`collective-change/longecho`, `collective-change/longecho-marketing`).",
        "",
        "## Purpose",
        "Dedicated private local-first and BYOK (Bring Your Own Key) engine for Longecho:",
        "- **Local file-based storage** (`src/storage/`): zero-cloud local vaults and human-readable offline exports.",
        "- **Client-side Wasm / Web Worker solvers** (`src/solver/`): deterministic system-dynamics and leverage computation completely off-server.",
        "- **Direct BYOK AI provider connections** (`src/byok/`): browser/local direct connections to user-configured Anthropic or OpenAI-compatible endpoints.",
        "",
        "Serves as Longecho's ultimate graceful exit guarantee (zero lock-in) and future enterprise on-premise offering.",
        "",
        `Initialized under \`${repoOwner}/${repoName}\` after verifying paying customer milestone (\`payingCustomerCount >= 1\`, todo635).`,
        ""
      ].join("\n")
    },
    {
      path: "docs/ARCHITECTURE.md",
      content: [
        "# longecho-offline Architecture",
        "",
        `- **Schema Version**: ${LONGECHO_OFFLINE_SCHEMA_VERSION}`,
        "- **Visibility**: `private` (mandatory)",
        "- **Origin Milestone**: `todo635` (unblocked at `payingCustomerCount >= 1`)",
        "",
        "## Architectural Invariants",
        "1. Strict segregation from public repositories (`collective-change/longecho`, `collective-change/longecho-marketing`).",
        "2. Zero cross-tenant training or server-side key relay for BYOK calls.",
        "3. Deterministic client-side Wasm/Worker solvers matching Longecho leverage formulas.",
        "4. Resilience: circuit breakers, 15s request timeout, and exponential backoff with full jitter on external BYOK calls.",
        ""
      ].join("\n")
    },
    {
      path: "src/storage/README.md",
      content: [
        "# Local File-Based Storage (`local-file-storage`)",
        "",
        "Implements versioned local file-based model persistence (File System Access API / OPFS / portable JSON-ZIP archives) and self-contained offline HTML/Markdown dossier exports.",
        ""
      ].join("\n")
    },
    {
      path: "src/solver/README.md",
      content: [
        "# Client-Side Wasm / Worker Solvers (`client-wasm-worker-solver`)",
        "",
        "Implements deterministic, zero-server system-dynamics simulation, NPV discounting, and quadratic leverage calculation inside Web Workers / WebAssembly modules.",
        ""
      ].join("\n")
    },
    {
      path: "src/byok/README.md",
      content: [
        "# Direct BYOK Provider Connections (`direct-byok-providers`)",
        "",
        "Implements direct client-to-provider AI adapters (Anthropic and OpenAI-compatible endpoints) using user-held keys with circuit breakers, timeouts, and retry-with-jitter. Keys never leave the user's device.",
        ""
      ].join("\n")
    },
    {
      path: "test/README.md",
      content: [
        "# Verification Suite",
        "",
        "Unit and integration tests verifying local storage schema migrations, solver numerical parity, and BYOK fault tolerance.",
        ""
      ].join("\n")
    }
  ];
}

/**
 * Pure, deterministic planner for `longecho-offline` repository initialization.
 * Guarantees that ZERO files or directories are planned unless BOTH:
 *   1. The paying customer milestone gate is unblocked (`payingCustomerCount >= 1`), AND
 *   2. All repository segregation invariants pass (`visibility: "private"`, segregated path/remote).
 *
 * @param {{ payingCustomerCount?: number, payingOrgs?: Array<object> } | null | undefined} metrics
 * @param {object} [repoConfig]
 * @param {object} [options]
 * @returns {{
 *   schemaVersion: number,
 *   todoId: string,
 *   status: "deferred" | "rejected" | "ready",
 *   allowed: boolean,
 *   idempotencyKey: string,
 *   gate: ReturnType<typeof evaluateOfflineRepoGate>,
 *   segregation: ReturnType<typeof validateRepoSegregation>,
 *   directories: string[],
 *   files: Array<{ path: string, content: string }>,
 *   reason: string
 * }}
 */
export function buildOfflineRepoSkeletonPlan(metrics, repoConfig = {}, options = {}) {
  const gate = evaluateOfflineRepoGate(metrics, options);
  const segregation = validateRepoSegregation(repoConfig);

  if (!gate.allowed) {
    return {
      schemaVersion: LONGECHO_OFFLINE_SCHEMA_VERSION,
      todoId: LONGECHO_OFFLINE_REPO_SPEC.todoId,
      status: "deferred",
      allowed: false,
      idempotencyKey: SKELETON_IDEMPOTENCY_KEY,
      gate,
      segregation,
      directories: [],
      files: [],
      reason: gate.reason
    };
  }

  if (!segregation.valid) {
    return {
      schemaVersion: LONGECHO_OFFLINE_SCHEMA_VERSION,
      todoId: LONGECHO_OFFLINE_REPO_SPEC.todoId,
      status: "rejected",
      allowed: false,
      idempotencyKey: SKELETON_IDEMPOTENCY_KEY,
      gate,
      segregation,
      directories: [],
      files: [],
      reason: segregation.errors.join(" ")
    };
  }

  const repoOwner = String(repoConfig.repoOwner ?? LONGECHO_OFFLINE_REPO_SPEC.repoOwner).trim();
  const repoName = String(repoConfig.repoName ?? LONGECHO_OFFLINE_REPO_SPEC.repoName).trim();

  return {
    schemaVersion: LONGECHO_OFFLINE_SCHEMA_VERSION,
    todoId: LONGECHO_OFFLINE_REPO_SPEC.todoId,
    status: "ready",
    allowed: true,
    idempotencyKey: SKELETON_IDEMPOTENCY_KEY,
    gate,
    segregation,
    directories: [...LONGECHO_OFFLINE_SKELETON_DIRECTORIES],
    files: createSkeletonFiles(repoOwner, repoName),
    reason: "Paying customer milestone verified and segregation invariants passed; skeleton ready."
  };
}
