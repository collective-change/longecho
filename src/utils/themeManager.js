import { logger } from "@/utils/logger";

export const THEME_STORAGE_KEY = "longecho:theme:v1";
export const THEME_SCHEMA_VERSION = 1;
export const VALID_THEMES = new Set(["light", "dark"]);

function getDefaultStorage() {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Storage access may be blocked in restricted contexts
  }
  return null;
}

function getDefaultDocument() {
  return typeof document !== "undefined" ? document : null;
}

/**
 * Normalize any theme input into "light" or "dark", defaulting to "light".
 */
export function normalizeThemeMode(value) {
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (VALID_THEMES.has(lower)) {
      return lower;
    }
  }
  return "light";
}

/**
 * Read versioned theme preference from storage with safe fallback on corrupt/missing data.
 */
export function readStoredTheme(storage = getDefaultStorage()) {
  if (!storage || typeof storage.getItem !== "function") {
    return "light";
  }

  try {
    const raw = storage.getItem(THEME_STORAGE_KEY);
    if (!raw || typeof raw !== "string") {
      return "light";
    }

    const trimmed = raw.trim();
    if (VALID_THEMES.has(trimmed.toLowerCase())) {
      return normalizeThemeMode(trimmed);
    }

    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && typeof parsed.mode === "string") {
      return normalizeThemeMode(parsed.mode);
    }
  } catch {
    return "light";
  }

  return "light";
}

/**
 * Persist versioned theme payload safely without throwing on storage restrictions.
 */
export function persistTheme(mode, storage = getDefaultStorage()) {
  const normalized = normalizeThemeMode(mode);
  if (!storage || typeof storage.setItem !== "function") {
    return false;
  }

  try {
    storage.setItem(
      THEME_STORAGE_KEY,
      JSON.stringify({
        version: THEME_SCHEMA_VERSION,
        mode: normalized
      })
    );
    return true;
  } catch (err) {
    logger.warn("Failed to persist theme preference", {
      action: "theme_persist_error",
      error: err?.message || String(err)
    });
    return false;
  }
}

/**
 * Idempotently apply theme mode to Quasar Dark plugin and DOM body/root attributes.
 */
export function applyTheme(quasar, mode, doc = getDefaultDocument()) {
  const normalized = normalizeThemeMode(mode);
  const isDark = normalized === "dark";

  if (quasar && quasar.dark) {
    if (typeof quasar.dark.set === "function") {
      quasar.dark.set(isDark);
    } else {
      quasar.dark.isActive = isDark;
    }
  }

  if (doc) {
    if (doc.body && doc.body.classList) {
      doc.body.classList.toggle("body--dark", isDark);
      doc.body.classList.toggle("body--light", !isDark);
    }
    if (doc.documentElement && doc.documentElement.dataset) {
      doc.documentElement.dataset.theme = normalized;
    }
  }

  return normalized;
}

/**
 * Initialize app theme from persisted preference.
 */
export function initStoredTheme(quasar, options = {}) {
  const mode = readStoredTheme(options.storage);
  return applyTheme(quasar, mode, options.doc);
}

/**
 * Toggle between light and dark mode, persist, apply idempotently, and log structured event.
 */
export function toggleThemeMode(quasar, options = {}) {
  const currentIsDark =
    typeof options.currentIsDark === "boolean"
      ? options.currentIsDark
      : Boolean(quasar && quasar.dark && quasar.dark.isActive);

  const nextMode = currentIsDark ? "light" : "dark";
  applyTheme(quasar, nextMode, options.doc);
  persistTheme(nextMode, options.storage);

  logger.info("Theme mode updated", {
    action: "theme_toggle",
    theme: nextMode,
    source: options.source || "user"
  });

  return nextMode;
}
