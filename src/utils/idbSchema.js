/**
 * Shared IndexedDB schema definition and idempotent upgrade logic for the
 * "mipa" client database (used by both the main thread and calcWorker).
 */

export const MIPA_IDB_NAME = "mipa";
export const MIPA_IDB_VERSION = 4;
export const MIPA_IDB_STORES = Object.freeze([
  "baselines",
  "resultsOfActions",
  "dependencyGraphDisplay",
  "adHocDocs"
]);

const STORE_SPECS = [
  { name: "baselines", options: undefined },
  { name: "resultsOfActions", options: undefined },
  { name: "dependencyGraphDisplay", options: { keyPath: "modelId" } },
  { name: "adHocDocs", options: undefined }
];

/**
 * Idempotently creates any missing object stores on the provided IDBDatabase.
 * Safe to invoke across any oldVersion -> MIPA_IDB_VERSION transition.
 *
 * @param {IDBDatabase} db
 */
export function upgradeMipaIdbSchema(db) {
  if (!db || !db.objectStoreNames || typeof db.createObjectStore !== "function") {
    return;
  }
  for (const spec of STORE_SPECS) {
    if (!db.objectStoreNames.contains(spec.name)) {
      if (spec.options) {
        db.createObjectStore(spec.name, spec.options);
      } else {
        db.createObjectStore(spec.name);
      }
    }
  }
}
