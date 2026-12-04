// Backend mirror of src/utils/featureFlags.js (zero dependencies).
// Keep semantics and the hash identical so client and server agree on rollout buckets.
// Evaluation order: environments -> enabled -> orgs -> percentage -> default. Never throws.

export const CANARY_ORG_ID = "uzAnK9rURsUeYCbwrvB4";

export interface FlagDefinition {
  enabled?: boolean;
  environments?: string[];
  orgs?: string[];
  percentage?: number;
  default?: boolean;
}

export interface FlagContext {
  orgId?: string;
  userId?: string;
}

export interface FlagLogger {
  warn: (msg: string) => void;
}

export interface FlagConfig {
  flags?: Record<string, FlagDefinition>;
  environment?: string;
  logger?: FlagLogger | null;
}

export const FLAG_DEFINITIONS: Record<string, FlagDefinition> = {
  aiDraftLinter: { enabled: true, default: true },
  aiTensionCoach: { enabled: true, default: true },
  billing_provider_paddle: { default: true },
  mfaTotp: { enabled: true, default: true },
  controlledInviteValidation: { enabled: true, default: true },
  supportTicketAlerting: { enabled: true, default: true },
  supportOpsBoardSync: { enabled: true, default: true },
  granularRbac: { enabled: true, default: true },
  fxMarginGuard: { enabled: true, default: true },
  dailySpendCap: { enabled: true, default: true },
  immutableAuditLog: { enabled: true, default: true },
  publicApiRateLimit: { enabled: true, default: true },
  opsClockDeltaProjection: { enabled: true, default: true },
  launchFunnelSmokeV2: { enabled: true, default: true },
  orgCreditLedger: { enabled: true, default: true },
  grossMarginTelemetry: { enabled: true, default: true },
};

let config = { flags: FLAG_DEFINITIONS, environment: "prod" };
let logger: FlagLogger | null = null;

function warn(msg: string): void {
  try {
    if (logger && typeof logger.warn === "function") logger.warn("[featureFlags] " + msg);
  } catch {
    // logging must never break evaluation
  }
}

export function initFeatureFlags(options?: FlagConfig): void {
  try {
    const o = options || {};
    config = {
      flags: o.flags && typeof o.flags === "object" ? o.flags : FLAG_DEFINITIONS,
      environment: typeof o.environment === "string" ? o.environment : "prod",
    };
    logger = o.logger || null;
  } catch (e) {
    warn("init failed: " + e);
  }
}

export function resetFeatureFlags(): void {
  config = { flags: FLAG_DEFINITIONS, environment: "prod" };
  logger = null;
}

export function hashString(str: string): number {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function bucketFor(flagName: string, id: string): number {
  return hashString(flagName + ":" + id) % 100;
}

export function isFeatureEnabled(flagName: string, context?: FlagContext | null, fallback?: boolean): boolean {
  const safe = fallback === true;
  try {
    const flags = config.flags;
    const def: FlagDefinition | undefined =
      typeof flagName === "string" && flags && Object.prototype.hasOwnProperty.call(flags, flagName)
        ? flags[flagName]
        : undefined;
    if (!def || typeof def !== "object") {
      warn("unknown flag: " + String(flagName));
      return safe;
    }
    const fb = typeof def.default === "boolean" ? def.default : safe;
    const ctx: FlagContext = context && typeof context === "object" ? context : {};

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
