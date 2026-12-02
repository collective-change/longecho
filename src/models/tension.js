// Domain entity schema, validation, and revision helpers for Holacracy Tension.
//
// Architectural triad & M:N flexible action mesh:
//   1. Model: Causal mechanics (laws, relationships, equations, levers).
//   2. Tension: Dynamic gap between "what is" (current observed reality / baselineOverrides)
//      and "what could be" (desired potential / organizational purpose).
//   3. Action: Interventions that can exist independently and respond to zero, one, or
//      many Tensions (`respondsToTensionIds` <-> `relatedActionIds`).

import { tensionMachine, deriveTensionState } from "@/core/fsm/machines/tension";

export const TENSION_SCHEMA_VERSION = 2;

function generateId(prefix) {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") {
    return `${prefix}_${c.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function deepClone(value) {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepClone(item));
  }
  const cloned = {};
  for (const [key, val] of Object.entries(value)) {
    cloned[key] = deepClone(val);
  }
  return cloned;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidBaselineEntry(entry) {
  if (typeof entry === "number") {
    return Number.isFinite(entry);
  }
  if (typeof entry === "string") {
    return entry.trim().length > 0;
  }
  if (isPlainObject(entry) && "value" in entry) {
    return (
      (typeof entry.value === "number" && Number.isFinite(entry.value)) ||
      (typeof entry.value === "string" && entry.value.trim().length > 0)
    );
  }
  return false;
}

/**
 * Normalize an array (or single string) of entity IDs into a deduplicated string[].
 */
export function normalizeIdArray(input) {
  if (input === null || input === undefined) {
    return [];
  }
  const rawList = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? [input]
      : [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Validate a baselineOverrides map (Record<NodeId, number | string | { value, unit?, note? }>).
 */
export function validateBaselineOverrides(baselineOverrides) {
  const errors = [];
  if (!isPlainObject(baselineOverrides)) {
    return { valid: false, errors: ["baselineOverrides must be a plain object"] };
  }
  for (const [nodeId, val] of Object.entries(baselineOverrides)) {
    if (typeof nodeId !== "string" || nodeId.trim().length === 0) {
      errors.push("baselineOverrides keys must be non-empty node IDs");
      continue;
    }
    if (!isValidBaselineEntry(val)) {
      errors.push(`Invalid baseline override value for node "${nodeId}"`);
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate a Tension object against the Holacracy domain schema and FSM states.
 */
export function validateTension(tension) {
  const errors = [];
  if (!isPlainObject(tension)) {
    return { valid: false, errors: ["Tension must be a plain object"] };
  }
  if (typeof tension.id !== "string" || tension.id.trim().length === 0) {
    errors.push("Tension requires a non-empty string id");
  }
  if (typeof tension.title !== "string" || tension.title.trim().length === 0) {
    errors.push("Tension requires a non-empty string title");
  }
  if (typeof tension.whatIs !== "string") {
    errors.push("Tension whatIs must be a string");
  }
  if (typeof tension.whatCouldBe !== "string") {
    errors.push("Tension whatCouldBe must be a string");
  }
  if (!tensionMachine.isState(tension.status)) {
    errors.push(`Invalid tension status: "${String(tension.status)}"`);
  }
  const boCheck = validateBaselineOverrides(tension.baselineOverrides);
  if (!boCheck.valid) {
    errors.push(...boCheck.errors);
  }
  if (!Array.isArray(tension.relatedActionIds)) {
    errors.push("Tension relatedActionIds must be an array");
  } else {
    for (const actionId of tension.relatedActionIds) {
      if (typeof actionId !== "string" || actionId.trim().length === 0) {
        errors.push("Tension relatedActionIds entries must be non-empty strings");
        break;
      }
    }
  }
  if (!isPlainObject(tension.context)) {
    errors.push("Tension context must be a plain object");
  }
  if (!Array.isArray(tension.revisions)) {
    errors.push("Tension revisions must be an array");
  }
  if (!Number.isFinite(tension.createdAt)) {
    errors.push("Tension createdAt must be a finite timestamp");
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Return true when a Tension articulates both sides of the Holacracy gap
 * ("what is" vs "what could be").
 */
export function hasHolacracyGap(tension) {
  if (!isPlainObject(tension)) {
    return false;
  }
  return (
    typeof tension.whatIs === "string" &&
    tension.whatIs.trim().length > 0 &&
    typeof tension.whatCouldBe === "string" &&
    tension.whatCouldBe.trim().length > 0
  );
}

/**
 * Create a new Holacracy Tension entity capturing the gap between "what is" and "what could be".
 */
export function createTension({
  id,
  orgId = null,
  modelId = null,
  title,
  name,
  whatIs,
  description,
  whatCouldBe = "",
  baselineOverrides,
  baselineValues,
  relatedActionIds = [],
  context = {},
  status = "active",
  revisions = [],
  createdAt,
  updatedAt
} = {}) {
  const resolvedTitle = title !== undefined ? title : (name ?? "");
  const resolvedWhatIs = whatIs !== undefined ? whatIs : (description ?? "");
  const resolvedBaselineOverrides =
    baselineOverrides !== undefined
      ? baselineOverrides
      : (baselineValues !== undefined ? baselineValues : {});

  if (!tensionMachine.isState(status)) {
    throw new Error(`Invalid tension status: "${String(status)}"`);
  }
  if (typeof resolvedWhatIs !== "string") {
    throw new Error("Tension whatIs must be a string");
  }
  if (typeof whatCouldBe !== "string") {
    throw new Error("Tension whatCouldBe must be a string");
  }
  if (!isPlainObject(resolvedBaselineOverrides)) {
    throw new Error("Tension baselineOverrides must be a plain object");
  }
  const boCheck = validateBaselineOverrides(resolvedBaselineOverrides);
  if (!boCheck.valid) {
    throw new Error(`Invalid tension baselineOverrides: ${boCheck.errors.join("; ")}`);
  }
  if (!Array.isArray(relatedActionIds)) {
    throw new Error("Tension relatedActionIds must be an array");
  }
  if (!isPlainObject(context)) {
    throw new Error("Tension context must be a plain object");
  }
  if (!Array.isArray(revisions)) {
    throw new Error("Tension revisions must be an array");
  }

  const now = Date.now();
  const createdTs = Number.isFinite(createdAt) ? createdAt : now;
  const updatedTs = Number.isFinite(updatedAt) ? updatedAt : createdTs;

  return {
    id: typeof id === "string" && id.trim().length > 0 ? id.trim() : generateId("ten"),
    orgId: orgId ?? null,
    modelId: modelId ?? null,
    title: typeof resolvedTitle === "string" ? resolvedTitle.trim() : String(resolvedTitle ?? ""),
    whatIs: resolvedWhatIs,
    whatCouldBe,
    baselineOverrides: deepClone(resolvedBaselineOverrides),
    relatedActionIds: normalizeIdArray(relatedActionIds),
    context: deepClone(context),
    status,
    revisions: deepClone(revisions),
    schemaVersion: TENSION_SCHEMA_VERSION,
    createdAt: createdTs,
    updatedAt: updatedTs
  };
}

/**
 * Expand-phase adapter: convert a legacy v1 Situation record into a v2 Tension record
 * without mutating the source object.
 */
export function adaptLegacySituationToTension(record) {
  if (!isPlainObject(record)) {
    return null;
  }
  const rawOverrides = isPlainObject(record.baselineOverrides)
    ? record.baselineOverrides
    : isPlainObject(record.baselineValues)
      ? record.baselineValues
      : {};
  const status = deriveTensionState(record);
  const adapted = createTension({
    id: record.id,
    orgId: record.orgId ?? null,
    modelId: record.modelId ?? null,
    title: record.title ?? record.name ?? "",
    whatIs: record.whatIs ?? record.description ?? "",
    whatCouldBe: typeof record.whatCouldBe === "string" ? record.whatCouldBe : "",
    baselineOverrides: rawOverrides,
    relatedActionIds: Array.isArray(record.relatedActionIds) ? record.relatedActionIds : [],
    context: isPlainObject(record.context) ? record.context : {},
    status,
    revisions: Array.isArray(record.revisions) ? record.revisions : [],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  });
  for (const tsField of ["activatedAt", "resolvedAt", "archivedAt", "reopenedAt"]) {
    if (Number.isFinite(record[tsField])) {
      adapted[tsField] = record[tsField];
    }
  }
  return adapted;
}

/**
 * Create an immutable historical milestone snapshot from a living Tension.
 */
export function createTensionRevision(
  tension,
  { milestoneName, note = "", timestamp } = {}
) {
  if (!isPlainObject(tension)) {
    throw new Error("createTensionRevision requires a valid tension object");
  }

  const existingCount = Array.isArray(tension.revisions) ? tension.revisions.length : 0;
  const resolvedTimestamp = Number.isFinite(timestamp)
    ? timestamp
    : typeof timestamp === "string" && Number.isFinite(Date.parse(timestamp))
      ? Date.parse(timestamp)
      : Date.now();

  const resolvedName =
    typeof milestoneName === "string" && milestoneName.trim().length > 0
      ? milestoneName.trim()
      : `Milestone ${existingCount + 1}`;

  const rawOverrides = isPlainObject(tension.baselineOverrides)
    ? tension.baselineOverrides
    : isPlainObject(tension.baselineValues)
      ? tension.baselineValues
      : {};

  return {
    id: generateId("rev"),
    tensionId: tension.id ?? null,
    milestoneName: resolvedName,
    note: typeof note === "string" ? note : String(note ?? ""),
    status: deriveTensionState(tension),
    whatIs: typeof tension.whatIs === "string" ? tension.whatIs : (tension.description ?? ""),
    whatCouldBe: typeof tension.whatCouldBe === "string" ? tension.whatCouldBe : "",
    baselineOverrides: deepClone(rawOverrides),
    relatedActionIds: normalizeIdArray(tension.relatedActionIds),
    context: deepClone(isPlainObject(tension.context) ? tension.context : {}),
    timestamp: resolvedTimestamp
  };
}

/**
 * Compare the current Tension's baselineOverrides against a past revision snapshot.
 */
export function compareTensionToRevision(tension, revision) {
  const currentValues = isPlainObject(tension?.baselineOverrides)
    ? tension.baselineOverrides
    : isPlainObject(tension?.baselineValues)
      ? tension.baselineValues
      : {};
  const pastValues = isPlainObject(revision?.baselineOverrides)
    ? revision.baselineOverrides
    : isPlainObject(revision?.baselineValues)
      ? revision.baselineValues
      : {};
  const allKeys = new Set([...Object.keys(pastValues), ...Object.keys(currentValues)]);
  const diffs = {};

  for (const nodeId of allKeys) {
    const before = pastValues[nodeId];
    const after = currentValues[nodeId];
    const beforeNum = isPlainObject(before) ? Number(before.value) : Number(before);
    const afterNum = isPlainObject(after) ? Number(after.value) : Number(after);
    const changed = JSON.stringify(before) !== JSON.stringify(after);
    if (changed) {
      diffs[nodeId] = {
        before: before === undefined ? null : deepClone(before),
        after: after === undefined ? null : deepClone(after),
        delta:
          before !== undefined &&
          after !== undefined &&
          Number.isFinite(beforeNum) &&
          Number.isFinite(afterNum)
            ? afterNum - beforeNum
            : null
      };
    }
  }

  return diffs;
}

/**
 * Extract a clean Record<NodeId, Value> override map from either a Tension entity
 * (or legacy Situation entity) or a raw baselineOverrides map. Returns null when empty.
 */
export function extractTensionBaselineOverrides(tensionOrOverrides) {
  if (!isPlainObject(tensionOrOverrides)) {
    return null;
  }
  const isEntityLike =
    Object.prototype.hasOwnProperty.call(tensionOrOverrides, "baselineOverrides") ||
    Object.prototype.hasOwnProperty.call(tensionOrOverrides, "baselineValues") ||
    Object.prototype.hasOwnProperty.call(tensionOrOverrides, "whatIs") ||
    Object.prototype.hasOwnProperty.call(tensionOrOverrides, "whatCouldBe") ||
    (Object.prototype.hasOwnProperty.call(tensionOrOverrides, "id") &&
      (Object.prototype.hasOwnProperty.call(tensionOrOverrides, "title") ||
        Object.prototype.hasOwnProperty.call(tensionOrOverrides, "name")));

  let source;
  if (isPlainObject(tensionOrOverrides.baselineOverrides)) {
    source = tensionOrOverrides.baselineOverrides;
  } else if (isPlainObject(tensionOrOverrides.baselineValues)) {
    source = tensionOrOverrides.baselineValues;
  } else if (isEntityLike) {
    return null;
  } else {
    source = tensionOrOverrides;
  }

  const entries = Object.entries(source).filter(
    ([nodeId, val]) => typeof nodeId === "string" && nodeId.length > 0 && val !== undefined && val !== null
  );
  if (entries.length === 0) {
    return null;
  }
  return Object.fromEntries(entries.map(([k, v]) => [k, deepClone(v)]));
}
