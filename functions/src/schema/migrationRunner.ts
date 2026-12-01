// Idempotent, resumable, batched background migration runner.
import { getSchemaVersion, upgradeDoc, CURRENT_SCHEMA_VERSION, Doc, EntityName, ENTITY_NAMES } from "./schemaVersion";

// Minimal Firestore surface (keeps the runner unit-testable with fakes).
export interface DocSnap { id: string; ref: { path: string }; data(): Doc }
export interface MigrationDb {
  collection(path: string): {
    orderBy(field: "__name__"): {
      startAfter(id: string): unknown;
      limit(n: number): unknown;
    };
  };
  batch(): {
    update(ref: unknown, data: Doc): void;
    commit(): Promise<unknown>;
  };
}

export interface MigrationOptions {
  batchSize?: number;      // docs per page / write batch (max 500)
  maxBatches?: number;     // stop after N pages (time budgeting); resume via cursor
  dryRun?: boolean;
  startAfter?: string;     // resume cursor (last doc id processed)
}

export interface MigrationResult {
  entity: EntityName;
  scanned: number;
  upgraded: number;
  skipped: number;
  failed: number;
  done: boolean;
  cursor?: string;
}

interface Page { docs: Array<DocSnap & { ref: unknown }> }
interface PagedQuery { get(): Promise<Page> }

export async function migrateCollection(
  db: MigrationDb,
  entity: EntityName,
  opts: MigrationOptions = {}
): Promise<MigrationResult> {
  const batchSize = Math.min(Math.max(opts.batchSize ?? 200, 1), 500);
  const target = CURRENT_SCHEMA_VERSION[entity];
  const res: MigrationResult = { entity, scanned: 0, upgraded: 0, skipped: 0, failed: 0, done: false };
  let cursor = opts.startAfter;
  let pages = 0;

  for (;;) {
    if (opts.maxBatches !== undefined && pages >= opts.maxBatches) { res.cursor = cursor; return res; }
    let q: unknown = db.collection(entity).orderBy("__name__");
    if (cursor) q = (q as { startAfter(id: string): unknown }).startAfter(cursor);
    q = (q as { limit(n: number): unknown }).limit(batchSize);
    const page = await (q as PagedQuery).get();
    if (page.docs.length === 0) { res.done = true; res.cursor = undefined; return res; }
    pages += 1;

    const batch = db.batch();
    let writes = 0;
    for (const d of page.docs) {
      res.scanned += 1;
      const data = d.data();
      if (getSchemaVersion(data) >= target) { res.skipped += 1; continue; }
      try {
        const upgraded = upgradeDoc(entity, data);
        // Write only changed fields' superset; merge semantics via update().
        const patch: Doc = {};
        for (const k of Object.keys(upgraded)) {
          if (JSON.stringify(upgraded[k]) !== JSON.stringify(data[k])) patch[k] = upgraded[k];
        }
        if (!opts.dryRun) batch.update(d.ref, patch);
        writes += 1;
        res.upgraded += 1;
      } catch {
        res.failed += 1;
      }
    }
    if (writes > 0 && !opts.dryRun) await batch.commit();
    cursor = page.docs[page.docs.length - 1].id;
    if (page.docs.length < batchSize) { res.done = true; res.cursor = undefined; return res; }
  }
}

export async function migrateAll(db: MigrationDb, opts: MigrationOptions = {}): Promise<MigrationResult[]> {
  const out: MigrationResult[] = [];
  for (const e of ENTITY_NAMES) out.push(await migrateCollection(db, e, opts));
  return out;
}
