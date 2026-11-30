/**
 * aiUsage day-count projection (todo445).
 *
 * A scheduled mipa-2 function counts the distinct UTC days on which an
 * `aiUsage` row was written and publishes ONLY that count (a projection, not
 * content) into the `longecho-ops` project at `projections/aiUsage`.
 *
 * The shift's `metric:aiUsage.distinctDays` provider reads that doc through
 * the ops service account, so no scheduled script holds a mipa-2 credential.
 *
 * Doc shape: { distinctDays: number, days: string[] (YYYY-MM-DD),
 *              rowCount: number, updatedAt: ISO string, source: "mipa-2" }
 * `days` holds dates only - no org ids, no token counts, no costs.
 */
import { onSchedule } from "firebase-functions/v2/scheduler";
import { defineSecret } from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import { initializeApp, getApps, cert } from "firebase-admin/app";
import { getFirestore, Firestore } from "firebase-admin/firestore";
import { AI_USAGE_COLLECTION } from "../ai/usageMetering";

export const OPS_PROJECTION_COLLECTION = "projections";
export const AI_USAGE_PROJECTION_DOC = "aiUsage";

// Write-scoped service account JSON for longecho-ops (NOT a mipa-2 key).
const opsProjectionWriterKey = defineSecret("OPS_PROJECTION_WRITER_KEY");

export interface AiUsageProjection {
  distinctDays: number;
  days: string[];
  rowCount: number;
  updatedAt: string;
  source: "mipa-2";
}

function toDate(v: unknown): Date | null {
  if (!v) return null;
  if (v instanceof Date) return v;
  const t = v as { toDate?: () => Date };
  if (typeof t.toDate === "function") return t.toDate();
  return null;
}

export function computeAiUsageProjection(
  rows: Array<{ createdAt?: unknown }>,
  now: Date = new Date()
): AiUsageProjection {
  const days = new Set<string>();
  for (const r of rows) {
    const d = toDate(r.createdAt);
    if (d && !isNaN(d.getTime())) days.add(d.toISOString().slice(0, 10));
  }
  const sorted = [...days].sort();
  return {
    distinctDays: sorted.length,
    days: sorted,
    rowCount: rows.length,
    updatedAt: now.toISOString(),
    source: "mipa-2"
  };
}

export async function publishAiUsageProjection(
  source: Firestore,
  opsDb: Firestore,
  now: Date = new Date()
): Promise<AiUsageProjection> {
  const snap = await source.collection(AI_USAGE_COLLECTION).select("createdAt").get();
  const projection = computeAiUsageProjection(
    snap.docs.map((d) => d.data() as { createdAt?: unknown }),
    now
  );
  await opsDb
    .collection(OPS_PROJECTION_COLLECTION)
    .doc(AI_USAGE_PROJECTION_DOC)
    .set(projection);
  return projection;
}

function getOpsDb(keyJson: string): Firestore {
  const existing = getApps().find((a) => a.name === "longecho-ops");
  const app =
    existing ||
    initializeApp({ credential: cert(JSON.parse(keyJson)), projectId: "longecho-ops" }, "longecho-ops");
  return getFirestore(app);
}

export const publishAiUsageDays = onSchedule(
  {
    schedule: process.env.PUBLISH_AI_USAGE_DAYS_SCHEDULE ?? "every 1 hours",
    timeZone: "Etc/UTC",
    region: process.env.PUBLISH_AI_USAGE_DAYS_REGION ?? "us-central1",
    secrets: [opsProjectionWriterKey]
  },
  async () => {
    const p = await publishAiUsageProjection(
      getFirestore(),
      getOpsDb(opsProjectionWriterKey.value())
    );
    logger.info("Published aiUsage projection", { distinctDays: p.distinctDays });
  }
);
