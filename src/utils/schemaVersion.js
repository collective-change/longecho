// Client mirror of functions/src/schema/schemaVersion.ts. Keep versions in sync.
export const CURRENT_SCHEMA_VERSION = { models: 1, actions: 1, orgs: 1, users: 1 };

export function getSchemaVersion(doc) {
  const v = doc && doc.schemaVersion;
  return Number.isInteger(v) && v >= 0 ? v : 0;
}

export function stampSchemaVersion(entity, data) {
  return { ...data, schemaVersion: CURRENT_SCHEMA_VERSION[entity] };
}
