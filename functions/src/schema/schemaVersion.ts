// Schema versioning + expand/contract support for core Firestore entities.
//
// Convention: a document with no `schemaVersion` is version 0 (legacy). The
// current writer version is CURRENT_SCHEMA_VERSION[entity]. Readers accept
// version N (current) and N-1 (previous) via `readAdapted`; anything older is
// upgraded by chaining steps; anything NEWER than this code understands is
// returned untouched (never downgraded or clobbered).
//
// Expand/contract rollout: (1) EXPAND - deploy readers that accept N and N-1
// and writers that stamp N; (2) MIGRATE - run the background runner;
// (3) CONTRACT - once no N-1 docs remain, drop N-1 handling in a later release.

export type EntityName = "models" | "actions" | "orgs" | "users";

export const ENTITY_NAMES: readonly EntityName[] = ["models", "actions", "orgs", "users"];

export const CURRENT_SCHEMA_VERSION: Readonly<Record<EntityName, number>> = {
  models: 1,
  actions: 1,
  orgs: 1,
  users: 1
};

export type Doc = Record<string, unknown>;
export type UpgradeStep = (doc: Doc) => Doc;

/** UPGRADE_STEPS[entity][n] upgrades a version-n doc to version n+1. */
export const UPGRADE_STEPS: Record<EntityName, Record<number, UpgradeStep>> = {
  // v0 -> v1 only introduces the marker; the shape is otherwise unchanged.
  models: { 0: (d) => ({ ...d }) },
  actions: { 0: (d) => ({ ...d }) },
  orgs: { 0: (d) => ({ ...d }) },
  users: { 0: (d) => ({ ...d }) }
};

export function getSchemaVersion(doc: Doc | null | undefined): number {
  const v = doc?.schemaVersion;
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0;
}

/** Writer helper: stamp the current version on data about to be written. */
export function stampSchemaVersion<T extends Doc>(entity: EntityName, data: T): T & { schemaVersion: number } {
  return { ...data, schemaVersion: CURRENT_SCHEMA_VERSION[entity] };
}

/** Pure upgrade of one document to `target` (default current). Idempotent. */
export function upgradeDoc(
  entity: EntityName,
  doc: Doc,
  target: number = CURRENT_SCHEMA_VERSION[entity],
  steps: Record<number, UpgradeStep> = UPGRADE_STEPS[entity]
): Doc {
  let version = getSchemaVersion(doc);
  if (version >= target) return doc; // current or newer: leave alone
  let out: Doc = { ...doc };
  while (version < target) {
    const step = steps[version];
    if (!step) throw new Error(`No upgrade step for ${entity} v${version}`);
    out = step(out);
    version += 1;
    out.schemaVersion = version;
  }
  return out;
}

/**
 * Expand-phase reader: returns the doc in the current shape whether it is
 * stored at N, N-1 (or older). Does not write.
 */
export function readAdapted(entity: EntityName, doc: Doc | null | undefined): Doc | null {
  if (!doc) return null;
  return upgradeDoc(entity, doc);
}
