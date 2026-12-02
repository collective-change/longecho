// Pages that can be viewed without signing in.
export const PUBLIC_PATHS = [
  "/",
  "/about",
  "/landing",
  "/playground",
  "/auth",
  "/auth/reset-password",
  "/privacy",
  "/instrumentation",
  "/terms",
  "/settings/help",
  "/help",
  "/coverage",
  "/complaints",
  "/complaints/register",
  "/reader/model"
];

/**
 * Checks whether a given path is accessible without authentication.
 * Supports static routes, dynamic public dossier routes (/m/:modelId),
 * decision share links (/share/:token), signed model reader entry (/reader/model),
 * and public register records (/records/:recordId, /coverage).
 *
 * @param {string} path
 * @returns {boolean}
 */
export function isPublicPath(path) {
  if (!path || typeof path !== "string") return false;
  if (PUBLIC_PATHS.includes(path)) return true;
  if (path.startsWith("/m/")) return true;
  if (path.startsWith("/share/")) return true;
  if (path.startsWith("/records/")) return true;
  if (path.startsWith("/complaints/receipt/")) return true;
  if (path === "/support/lookup" || path.startsWith("/support/lookup/")) return true;
  return false;
}
