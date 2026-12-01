// Pillar 4: self-serve receipt status lookup. Sample tokens let the page work with no backend.
export const SAMPLE_RECEIPTS = {
  "MIPA63-SAMPLE-RECEIVED": { status: "received", updatedAt: "2026-11-20T09:00:00Z", note: "We have your message and will read it within two working days." },
  "MIPA63-SAMPLE-INVESTIGATING": { status: "investigating", updatedAt: "2026-11-22T10:30:00Z", note: "A team member is looking into what happened." },
  "MIPA63-SAMPLE-RESOLVED": { status: "resolved", updatedAt: "2026-11-25T15:45:00Z", note: "The issue was corrected. Thank you for telling us." }
};
export const STATUSES = ["received", "investigating", "resolved"];

export function normalizeToken(token) {
  return typeof token === "string" ? token.trim().toUpperCase() : "";
}

/**
 * Resolves { token, status, updatedAt, note } or null when not found.
 * An optional fetcher(token) may supply real records; its failures count as not found.
 */
export async function lookupComplaintStatus(token, { fetcher } = {}) {
  const key = normalizeToken(token);
  if (!key) return null;
  const sample = SAMPLE_RECEIPTS[key];
  if (sample) return { token: key, ...sample };
  if (typeof fetcher === "function") {
    try {
      const r = await fetcher(key);
      if (r && STATUSES.includes(r.status)) return { token: key, note: "", updatedAt: "", ...r };
    } catch {
      return null;
    }
  }
  return null;
}
