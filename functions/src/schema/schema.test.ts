import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  CURRENT_SCHEMA_VERSION, ENTITY_NAMES, getSchemaVersion, stampSchemaVersion, upgradeDoc, readAdapted
} from "./schemaVersion";
import { migrateCollection, MigrationDb } from "./migrationRunner";

test("all core entities have a schemaVersion", () => {
  assert.deepEqual([...ENTITY_NAMES].sort(), ["actions", "models", "orgs", "users"]);
  for (const e of ENTITY_NAMES) assert.ok(CURRENT_SCHEMA_VERSION[e] >= 1);
});

test("getSchemaVersion: missing/invalid is v0", () => {
  assert.equal(getSchemaVersion({}), 0);
  assert.equal(getSchemaVersion(null), 0);
  assert.equal(getSchemaVersion({ schemaVersion: "1" }), 0);
  assert.equal(getSchemaVersion({ schemaVersion: 2 }), 2);
});

test("writers stamp current version without mutating input", () => {
  const input = { name: "x" };
  const out = stampSchemaVersion("models", input);
  assert.equal(out.schemaVersion, CURRENT_SCHEMA_VERSION.models);
  assert.equal("schemaVersion" in input, false);
});

test("readers handle N-1 (v0) and N docs alike", () => {
  for (const e of ENTITY_NAMES) {
    const legacy = readAdapted(e, { a: 1 })!;
    const current = readAdapted(e, { a: 1, schemaVersion: CURRENT_SCHEMA_VERSION[e] })!;
    assert.deepEqual(legacy, current);
  }
  assert.equal(readAdapted("orgs", null), null);
});

test("newer-than-known docs are left untouched", () => {
  const future = { a: 1, schemaVersion: 99 };
  assert.equal(upgradeDoc("actions", future), future);
});

test("upgradeDoc chains steps, is idempotent, and errors on gaps", () => {
  const steps = { 0: (d: Record<string, unknown>) => ({ ...d, b: 1 }), 1: (d: Record<string, unknown>) => ({ ...d, c: 2 }) };
  const up = upgradeDoc("models", { a: 0 }, 2, steps);
  assert.deepEqual(up, { a: 0, b: 1, c: 2, schemaVersion: 2 });
  assert.deepEqual(upgradeDoc("models", up, 2, steps), up);
  assert.throws(() => upgradeDoc("models", { a: 0 }, 2, { 0: (d) => d }), /No upgrade step/);
});

// ---- fake Firestore ----
function fakeDb(store: Map<string, Record<string, unknown>>, failOn?: string): MigrationDb & { commits: number } {
  const db = {
    commits: 0,
    collection() {
      let after: string | undefined; let lim = 1000;
      const q = {
        orderBy() { return q; },
        startAfter(id: string) { after = id; return q; },
        limit(n: number) { lim = n; return q; },
        async get() {
          const ids = [...store.keys()].sort().filter((i) => after === undefined || i > after).slice(0, lim);
          return { docs: ids.map((id) => ({ id, ref: id, data: () => store.get(id)! })) };
        }
      };
      return q;
    },
    batch() {
      const ops: Array<[string, Record<string, unknown>]> = [];
      return {
        update(ref: unknown, data: Record<string, unknown>) { ops.push([ref as string, data]); },
        async commit() { db.commits++; for (const [id, d] of ops) store.set(id, { ...store.get(id)!, ...d }); }
      };
    }
  };
  void failOn;
  return db as unknown as MigrationDb & { commits: number };
}

function seed(n: number) {
  const m = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < n; i++) {
    const id = `d${String(i).padStart(3, "0")}`;
    m.set(id, i % 3 === 0 ? { v: i, schemaVersion: 1 } : { v: i });
  }
  return m;
}

test("runner upgrades only legacy docs across batches, and is idempotent", async () => {
  const store = seed(10);
  const db = fakeDb(store);
  const r1 = await migrateCollection(db, "actions", { batchSize: 3 });
  assert.equal(r1.scanned, 10);
  assert.equal(r1.upgraded, 6);
  assert.equal(r1.skipped, 4);
  assert.equal(r1.done, true);
  for (const d of store.values()) assert.equal(d.schemaVersion, 1);
  assert.equal(store.get("d001")!.v, 1); // data preserved

  const commitsBefore = db.commits;
  const r2 = await migrateCollection(db, "actions", { batchSize: 3 });
  assert.equal(r2.upgraded, 0);
  assert.equal(db.commits, commitsBefore); // no writes on rerun
});

test("dryRun writes nothing", async () => {
  const store = seed(5);
  const db = fakeDb(store);
  const r = await migrateCollection(db, "users", { dryRun: true });
  assert.equal(r.upgraded, 3);
  assert.equal(db.commits, 0);
  assert.equal(store.get("d001")!.schemaVersion, undefined);
});

test("maxBatches returns a resumable cursor", async () => {
  const store = seed(9);
  const db = fakeDb(store);
  const a = await migrateCollection(db, "orgs", { batchSize: 3, maxBatches: 1 });
  assert.equal(a.done, false);
  assert.equal(a.cursor, "d002");
  const b = await migrateCollection(db, "orgs", { batchSize: 3, startAfter: a.cursor });
  assert.equal(b.done, true);
  assert.equal(a.scanned + b.scanned, 9);
  for (const d of store.values()) assert.equal(d.schemaVersion, 1);
});
