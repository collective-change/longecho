// Lightweight, zero-dependency feature flags.
//
// A flag definition (all fields optional):
//   {
//     enabled: true | false,   // global override; wins over everything else except environments
//     environments: ["prod"],  // flag is only evaluated in these environments; else false
//     orgs: ["orgId", ...],    // org whitelist
//     percentage: 0-100,       // deterministic rollout bucketed by orgId (or userId)
//     default: false           // fallback when nothing above decides
//   }
// Evaluation order: environments -> enabled -> orgs -> percentage -> default.
// Evaluation never throws; any problem returns the safe default.

/** Test org that gets experimental features first. */
export const CANARY_ORG_ID = "uzAnK9rURsUeYCbwrvB4";

/** Flag registry. Add new flags here; ship dark (enabled: false), then widen. */
export const FLAG_DEFINITIONS = {
  onboardingLeveragePlayground: { enabled: true, default: true },
  aiDraftLinter: { enabled: true, default: true },
  aiTensionCoach: { enabled: true, default: true },
  inAppPasswordReset: { enabled: true, default: true },
  mfaTotp: { enabled: true, default: true },
  strictDimensionalSafety: { enabled: true, default: true },
  customUnitConversions: { enabled: true, default: true },
  controlledInviteValidation: { enabled: true, default: true },
  paddleCheckoutOverlay: { enabled: true, default: true },
  supportTicketAlerting: { enabled: true, default: true },
  supportOpsBoardSync: { enabled: true, default: true },
  granularRbac: { enabled: true, default: true },
  inlineGlossaryDrawer: { enabled: true, default: true },
  runwayInvariantGuard: { enabled: true, default: true },
  fxMarginGuard: { enabled: true, default: true },
  dailySpendCap: { enabled: true, default: true },
  immutableAuditLog: { enabled: true, default: true },
  publicApiRateLimit: { enabled: true, default: true },
  dependencyGraphRedesign: { enabled: true, default: true },
  landingPageZenRedesign: { enabled: true, default: true },
  actionsMatrixRedesign: { enabled: true, default: true },
  globalDesignSystemZen: { enabled: true, default: true },
  opsClockDeltaProjection: { enabled: true, default: true },
  launchFunnelSmokeV2: { enabled: true, default: true },
  // Deferred until paying customer count >= 1 (todo635); ships dark by default.
  longechoOfflineRepoGate: { enabled: false, default: false },
  orgCreditLedger: { enabled: true, default: true },
  orgCreditBalanceMenu: { enabled: true, default: true },
  grossMarginTelemetry: { enabled: true, default: true }
};

let config = { flags: FLAG_DEFINITIONS, environment: "prod" };
let logger = null;

function warn(msg) {
  try {
    if (logger && typeof logger.warn === "function") logger.warn("[featureFlags] " + msg);
  } catch (e) {
    // logging must never break evaluation
  }
}

/** Initialise (or reconfigure). Safe to call repeatedly. */
export function initFeatureFlags(options) {
  try {
    const o = options || {};
    config = {
      flags: o.flags && typeof o.flags === "object" ? o.flags : FLAG_DEFINITIONS,
      environment: typeof o.environment === "string" ? o.environment : "prod"
    };
    logger = o.logger || null;
  } catch (e) {
    warn("init failed: " + e);
  }
}

export function resetFeatureFlags() {
  config = { flags: FLAG_DEFINITIONS, environment: "prod" };
  logger = null;
}

/** FNV-1a 32-bit hash. */
export function hashString(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Deterministic bucket 0..99 for a flag + id pair. */
export function bucketFor(flagName, id) {
  return hashString(flagName + ":" + id) % 100;
}

export function isFeatureEnabled(flagName, context, fallback) {
  const safe = fallback === true;
  try {
    const flags = config.flags;
    const def = typeof flagName === "string" && flags && Object.prototype.hasOwnProperty.call(flags, flagName)
      ? flags[flagName]
      : undefined;
    if (!def || typeof def !== "object") {
      warn("unknown flag: " + String(flagName));
      return safe;
    }
    const fb = typeof def.default === "boolean" ? def.default : safe;
    const ctx = context && typeof context === "object" ? context : {};

    if (Array.isArray(def.environments) && !def.environments.includes(config.environment)) return false;
    if (typeof def.enabled === "boolean") return def.enabled;

    const orgId = typeof ctx.orgId === "string" && ctx.orgId ? ctx.orgId : null;
    const userId = typeof ctx.userId === "string" && ctx.userId ? ctx.userId : null;

    if (orgId && Array.isArray(def.orgs) && def.orgs.includes(orgId)) return true;

    const pct = Number(def.percentage);
    if (def.percentage !== undefined && Number.isFinite(pct)) {
      const id = orgId || userId;
      if (!id) {
        warn("percentage flag " + flagName + " evaluated without orgId/userId");
        return fb;
      }
      if (pct <= 0) return false;
      if (pct >= 100) return true;
      return bucketFor(flagName, id) < pct;
    }
    return fb;
  } catch (e) {
    warn("evaluation error: " + e);
    return safe;
  }
}
