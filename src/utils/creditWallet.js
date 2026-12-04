/**
 * Organization credit wallet formatting, storage quota resolution, prepaid
 * top-up package definitions, and auto-reload preference helpers (todo638).
 *
 * Expand/contract compatible with both versioned nested `org.wallet` maps
 * (todo637) and flat `balanceCredits` / `storageBytes` fields on `orgs/{orgId}`.
 */

export const CREDIT_WALLET_UI_SCHEMA_VERSION = 1;
export const AUTO_RELOAD_PREF_SCHEMA_VERSION = 1;
export const ORG_CREDIT_BALANCE_MENU_FLAG = "orgCreditBalanceMenu";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/** Default storage quota (bytes) per organization tier when org doc has no explicit quota. */
export const TIER_STORAGE_QUOTA_BYTES = Object.freeze({
  community: 256 * MIB,
  individual: 1 * GIB,
  starter: 5 * GIB,
  growth: 25 * GIB,
  pro: 100 * GIB,
  enterprise: 500 * GIB
});

export const DEFAULT_STORAGE_QUOTA_BYTES = 1 * GIB;

/**
 * Prepaid credit top-up packages supported by the top-up modal.
 * Neutral public package catalog ($10, $50, $100, $200).
 */
export const CREDIT_TOPUP_PACKAGES = Object.freeze([
  Object.freeze({
    id: "credits_10",
    amountUsd: 10,
    credits: 100,
    priceEnvKey: "VITE_PADDLE_PRICE_CREDITS_10",
    recommended: false
  }),
  Object.freeze({
    id: "credits_50",
    amountUsd: 50,
    credits: 500,
    priceEnvKey: "VITE_PADDLE_PRICE_CREDITS_50",
    recommended: true
  }),
  Object.freeze({
    id: "credits_100",
    amountUsd: 100,
    credits: 1000,
    priceEnvKey: "VITE_PADDLE_PRICE_CREDITS_100",
    recommended: false
  }),
  Object.freeze({
    id: "credits_200",
    amountUsd: 200,
    credits: 2000,
    priceEnvKey: "VITE_PADDLE_PRICE_CREDITS_200",
    recommended: false
  })
]);

export const ALLOWED_TOPUP_AMOUNTS_USD = Object.freeze(
  CREDIT_TOPUP_PACKAGES.map((pkg) => pkg.amountUsd)
);

export const DEFAULT_AUTO_RELOAD_PACKAGE_USD = 50;
export const DEFAULT_AUTO_RELOAD_THRESHOLD_CREDITS = 25;

function readViteEnv() {
  try {
    return (typeof import.meta !== "undefined" && import.meta.env) || {};
  } catch {
    return {};
  }
}

/** Rounds credit values to 4 decimal places without floating-point drift. */
export function roundCredits(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 1e4) / 1e4;
}

function sanitizeNonNegativeCredits(value, fallback = 0) {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return roundCredits(num);
}

function sanitizeNonNegativeBytes(value, fallback = 0) {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.trunc(num);
}

/**
 * Resolves the storage quota (in bytes) for an organization document.
 * Explicit `wallet.storageQuotaBytes` or `storageQuotaBytes` takes precedence
 * over tier-based defaults.
 *
 * @param {Record<string, any> | null | undefined} org
 * @returns {number}
 */
export function resolveStorageQuotaBytes(org) {
  if (!org || typeof org !== "object") {
    return DEFAULT_STORAGE_QUOTA_BYTES;
  }
  const nested = org.wallet && typeof org.wallet === "object" ? org.wallet : null;
  const explicitQuota = nested?.storageQuotaBytes ?? org.storageQuotaBytes;
  if (typeof explicitQuota === "number" && Number.isFinite(explicitQuota) && explicitQuota > 0) {
    return Math.trunc(explicitQuota);
  }
  const tier = typeof org.subscriptionTier === "string"
    ? org.subscriptionTier.toLowerCase()
    : typeof org.tier === "string"
      ? org.tier.toLowerCase()
      : "";
  return TIER_STORAGE_QUOTA_BYTES[tier] || DEFAULT_STORAGE_QUOTA_BYTES;
}

/**
 * Expand/contract reader for an organization's credit balance and storage footprint.
 * Safely handles v1 nested `org.wallet`, flat `balanceCredits` / `storageBytes`,
 * and pre-wallet organization documents.
 *
 * @param {Record<string, any> | null | undefined} org
 * @returns {{
 *   schemaVersion: number,
 *   balanceCredits: number,
 *   reservedCredits: number,
 *   storageBytes: number,
 *   storageQuotaBytes: number,
 *   hasWalletData: boolean
 * }}
 */
export function extractOrgWalletSummary(org) {
  if (!org || typeof org !== "object") {
    return {
      schemaVersion: CREDIT_WALLET_UI_SCHEMA_VERSION,
      balanceCredits: 0,
      reservedCredits: 0,
      storageBytes: 0,
      storageQuotaBytes: DEFAULT_STORAGE_QUOTA_BYTES,
      hasWalletData: false
    };
  }
  const nested = org.wallet && typeof org.wallet === "object" ? org.wallet : null;
  const rawBalance = nested?.balanceCredits ?? org.balanceCredits;
  const rawStorage = nested?.storageBytes ?? org.storageBytes;
  const hasWalletData =
    (typeof rawBalance === "number" && Number.isFinite(rawBalance)) ||
    (typeof rawStorage === "number" && Number.isFinite(rawStorage));

  return {
    schemaVersion: CREDIT_WALLET_UI_SCHEMA_VERSION,
    balanceCredits: sanitizeNonNegativeCredits(rawBalance, 0),
    reservedCredits: sanitizeNonNegativeCredits(nested?.reservedCredits ?? org.reservedCredits, 0),
    storageBytes: sanitizeNonNegativeBytes(rawStorage, 0),
    storageQuotaBytes: resolveStorageQuotaBytes(org),
    hasWalletData
  };
}

/**
 * Returns the prepaid package metadata for a supported USD amount, or null.
 *
 * @param {number} amountUsd
 */
export function getTopUpPackageByAmount(amountUsd) {
  const num = Number(amountUsd);
  return CREDIT_TOPUP_PACKAGES.find((pkg) => pkg.amountUsd === num) || null;
}

/**
 * Resolves an optional Paddle priceId from Vite environment variables for a given package.
 *
 * @param {number} amountUsd
 * @param {Record<string, any>} [env]
 * @returns {string}
 */
export function resolveTopUpPriceId(amountUsd, env) {
  const pkg = getTopUpPackageByAmount(amountUsd);
  if (!pkg) return "";
  const envObj = env || readViteEnv();
  const val = envObj && typeof envObj[pkg.priceEnvKey] === "string" ? envObj[pkg.priceEnvKey].trim() : "";
  return val;
}

/**
 * Expand/contract reader for an organization's auto-reload preference.
 * Supports nested `org.creditAutoReload` (schema v1) and legacy flat `org.autoReloadEnabled`.
 *
 * @param {Record<string, any> | null | undefined} org
 * @returns {{
 *   schemaVersion: number,
 *   enabled: boolean,
 *   packageUsd: number,
 *   thresholdCredits: number
 * }}
 */
export function extractAutoReloadPreference(org) {
  if (!org || typeof org !== "object") {
    return {
      schemaVersion: AUTO_RELOAD_PREF_SCHEMA_VERSION,
      enabled: false,
      packageUsd: DEFAULT_AUTO_RELOAD_PACKAGE_USD,
      thresholdCredits: DEFAULT_AUTO_RELOAD_THRESHOLD_CREDITS
    };
  }
  const nested =
    org.creditAutoReload && typeof org.creditAutoReload === "object"
      ? org.creditAutoReload
      : null;

  const enabled =
    typeof nested?.enabled === "boolean"
      ? nested.enabled
      : typeof org.autoReloadEnabled === "boolean"
        ? org.autoReloadEnabled
        : false;

  const rawPkg = Number(nested?.packageUsd ?? org.autoReloadPackageUsd);
  const packageUsd = ALLOWED_TOPUP_AMOUNTS_USD.includes(rawPkg)
    ? rawPkg
    : DEFAULT_AUTO_RELOAD_PACKAGE_USD;

  const rawThreshold = Number(nested?.thresholdCredits ?? org.autoReloadThresholdCredits);
  const thresholdCredits =
    Number.isFinite(rawThreshold) && rawThreshold >= 0
      ? roundCredits(rawThreshold)
      : DEFAULT_AUTO_RELOAD_THRESHOLD_CREDITS;

  return {
    schemaVersion: AUTO_RELOAD_PREF_SCHEMA_VERSION,
    enabled,
    packageUsd,
    thresholdCredits
  };
}

/**
 * Builds a schema-versioned Firestore patch for `orgs/{orgId}` containing ONLY
 * the organization auto-reload preference (never touches server-protected billing keys).
 *
 * @param {{ enabled: boolean, packageUsd?: number, thresholdCredits?: number, nowMs?: number }} params
 * @returns {{ creditAutoReload: { schemaVersion: number, enabled: boolean, packageUsd: number, thresholdCredits: number, updatedAtMs: number } }}
 */
export function buildAutoReloadOrgUpdate({
  enabled,
  packageUsd = DEFAULT_AUTO_RELOAD_PACKAGE_USD,
  thresholdCredits = DEFAULT_AUTO_RELOAD_THRESHOLD_CREDITS,
  nowMs = Date.now()
} = {}) {
  const pkgNum = Number(packageUsd);
  const safePackageUsd = ALLOWED_TOPUP_AMOUNTS_USD.includes(pkgNum)
    ? pkgNum
    : DEFAULT_AUTO_RELOAD_PACKAGE_USD;
  const thresholdNum = Number(thresholdCredits);
  const safeThreshold =
    Number.isFinite(thresholdNum) && thresholdNum >= 0
      ? roundCredits(thresholdNum)
      : DEFAULT_AUTO_RELOAD_THRESHOLD_CREDITS;

  return {
    creditAutoReload: {
      schemaVersion: AUTO_RELOAD_PREF_SCHEMA_VERSION,
      enabled: Boolean(enabled),
      packageUsd: safePackageUsd,
      thresholdCredits: safeThreshold,
      updatedAtMs: Number.isFinite(nowMs) ? Math.trunc(nowMs) : Date.now()
    }
  };
}

/**
 * Formats a credit balance cleanly without visual noise.
 *
 * @param {number} credits
 * @param {string} [locale]
 * @returns {string}
 */
export function formatCredits(credits, locale = "en-US") {
  const safe = sanitizeNonNegativeCredits(credits, 0);
  const isTinyNonZero = safe > 0 && safe < 0.01;
  const maxFrac = isTinyNonZero ? 4 : 2;
  try {
    return new Intl.NumberFormat(locale || "en-US", {
      minimumFractionDigits: 0,
      maximumFractionDigits: maxFrac
    }).format(safe);
  } catch {
    return safe.toFixed(maxFrac).replace(/\.?0+$/, "");
  }
}

/**
 * Formats a byte count into a calm, compact human-readable label (e.g. "12.4 MB", "1 GB").
 *
 * @param {number} bytes
 * @returns {string}
 */
export function formatStorageBytes(bytes) {
  const safe = sanitizeNonNegativeBytes(bytes, 0);
  if (safe === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = safe;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  if (unitIdx === 0) {
    return `${Math.trunc(value)} B`;
  }
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  const formatted = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  return `${formatted} ${units[unitIdx]}`;
}

/**
 * Formats storage usage against quota as a quiet text summary (e.g. "18.4 MB / 5 GB").
 *
 * @param {number} storageBytes
 * @param {number} storageQuotaBytes
 * @returns {string}
 */
export function formatStorageUsage(storageBytes, storageQuotaBytes = DEFAULT_STORAGE_QUOTA_BYTES) {
  const used = formatStorageBytes(storageBytes);
  const quota = formatStorageBytes(
    Number.isFinite(storageQuotaBytes) && storageQuotaBytes > 0
      ? storageQuotaBytes
      : DEFAULT_STORAGE_QUOTA_BYTES
  );
  return `${used} / ${quota}`;
}
