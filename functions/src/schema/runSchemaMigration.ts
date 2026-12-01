import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";
import { migrateCollection, MigrationDb } from "./migrationRunner";
import { ENTITY_NAMES, EntityName } from "./schemaVersion";

/**
 * Platform-admin only (custom claim `platformAdmin`). Runs a bounded number of
 * batches and returns a cursor so the caller can resume - no downtime, safe to
 * re-run (idempotent).
 */
export const runSchemaMigration = onCall(async (request) => {
  if (!request.auth || request.auth.token.platformAdmin !== true) {
    throw new HttpsError("permission-denied", "Platform admins only.");
  }
  const { entity, dryRun, startAfter, batchSize, maxBatches } = (request.data ?? {}) as {
    entity?: string; dryRun?: boolean; startAfter?: string; batchSize?: number; maxBatches?: number;
  };
  if (!entity || !ENTITY_NAMES.includes(entity as EntityName)) {
    throw new HttpsError("invalid-argument", `entity must be one of ${ENTITY_NAMES.join(", ")}`);
  }
  return migrateCollection(getFirestore() as unknown as MigrationDb, entity as EntityName, {
    dryRun: dryRun === true, startAfter, batchSize, maxBatches: maxBatches ?? 20
  });
});
