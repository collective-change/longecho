// Domain entity schema, validation, and revision helpers for Situation.
//
// Architectural triad:
//   1. Model: Causal mechanics (laws, relationships, equations, levers).
//   2. Situation: Living, evolving state of reality & understanding
//      (current constraints, updated parameters, external shifts).
//   3. Action: Interventions taken in response to the current Situation (`targetSituationId`).

import { situationMachine, deriveSituationState } from "@/core/fsm/machines/situation";

export const SITUATION_SCHEMA_VERSION = 1;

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
 * Validate a baselineValues map (Record<NodeId, number | string | { value, unit?, note? }>).
 */
export function validateBaselineValues(baselineValues) {
  const errors = [];
  if (!isPlainObject(baselineValues)) {
    return { valid: false, errors: ["baselineValues must be a plain object"] };
  }
  for (const [nodeId, val] of Object.entries(baselineValues)) {
    if (typeof nodeId !== "string" || nodeId.trim().length === 0) {
      errors.push("baselineValues keys must be non-empty node IDs");
      continue;
    }
    if (!isValidBaselineEntry(val)) {
      errors.push(`Invalid baseline value for node "${nodeId}"`);
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate a Situation object against the domain schema and FSM states.
 */
export function validateSituation(situation) {
  const errors = [];
  if (!isPlainObject(situation)) {
    return { valid: false, errors: ["Situation must be a plain object"] };
  }
  if (typeof situation.id !== "string" || situation.id.trim().length === 0) {
    errors.push("Situation requires a non-empty string id");
  }
  if (typeof situation.name !== "string" || situation.name.trim().length === 0) {
    errors.push("Situation requires a non-empty string name");
  }
  if (!situationMachine.isState(situation.status)) {
    errors.push(`Invalid situation status: "${String(situation.status)}"`);
  }
  const bvCheck = validateBaselineValues(situation.baselineValues);
  if (!bvCheck.valid) {
    errors.push(...bvCheck.errors);
  }
  if (!isPlainObject(situation.context)) {
    errors.push("Situation context must be a plain object");
  }
  if (!Array.isArray(situation.revisions)) {
    errors.push("Situation revisions must be an array");
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Create a new living Situation entity representing current observed reality.
 */
export function createSituation({
  id,
  orgId = null,
  modelId = null,
  name = "",
  description = "",
  baselineValues = {},
  context = {},
  status = "active",
  revisions = [],
  createdAt,
  updatedAt
} = {}) {
  if (!situationMachine.isState(status)) {
    throw new Error(`Invalid situation status: "${String(status)}"`);
  }
  if (!isPlainObject(baselineValues)) {
    throw new Error("Situation baselineValues must be a plain object");
  }
  const bvCheck = validateBaselineValues(baselineValues);
  if (!bvCheck.valid) {
    throw new Error(`Invalid situation baselineValues: ${bvCheck.errors.join("; ")}`);
  }
  if (!isPlainObject(context)) {
    throw new Error("Situation context must be a plain object");
  }
  if (!Array.isArray(revisions)) {
    throw new Error("Situation revisions must be an array");
  }

  const now = Date.now();
  const createdTs = Number.isFinite(createdAt) ? createdAt : now;
  const updatedTs = Number.isFinite(updatedAt) ? updatedAt : createdTs;

  return {
    id: typeof id === "string" && id.trim().length > 0 ? id.trim() : generateId("sit"),
    orgId: orgId ?? null,
    modelId: modelId ?? null,
    name: typeof name === "string" ? name.trim() : String(name ?? ""),
    description: typeof description === "string" ? description : String(description ?? ""),
    baselineValues: deepClone(baselineValues),
    context: deepClone(context),
    status,
    revisions: deepClone(revisions),
    schemaVersion: SITUATION_SCHEMA_VERSION,
    createdAt: createdTs,
    updatedAt: updatedTs
  };
}

/**
 * Create an immutable historical milestone snapshot from a living Situation
 * without turning the main Situation into a dead archive.
 */
export function createSituationRevision(
  situation,
  { milestoneName, note = "", timestamp } = {}
) {
  if (!isPlainObject(situation)) {
    throw new Error("createSituationRevision requires a valid situation object");
  }

  const existingCount = Array.isArray(situation.revisions) ? situation.revisions.length : 0;
  const resolvedTimestamp = Number.isFinite(timestamp)
    ? timestamp
    : typeof timestamp === "string" && Number.isFinite(Date.parse(timestamp))
      ? Date.parse(timestamp)
      : Date.now();

  const resolvedName =
    typeof milestoneName === "string" && milestoneName.trim().length > 0
      ? milestoneName.trim()
      : `Milestone ${existingCount + 1}`;

  return {
    id: generateId("rev"),
    situationId: situation.id ?? null,
    milestoneName: resolvedName,
    note: typeof note === "string" ? note : String(note ?? ""),
    status: deriveSituationState(situation),
    baselineValues: deepClone(isPlainObject(situation.baselineValues) ? situation.baselineValues : {}),
    context: deepClone(isPlainObject(situation.context) ? situation.context : {}),
    timestamp: resolvedTimestamp
  };
}

/**
 * Compare the current Situation's baselineValues against a past revision snapshot.
 */
export function compareSituationToRevision(situation, revision) {
  const currentValues = isPlainObject(situation?.baselineValues) ? situation.baselineValues : {};
  const pastValues = isPlainObject(revision?.baselineValues) ? revision.baselineValues : {};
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
 * Extract a clean Record<NodeId, Value> override map from either a Situation entity
 * or a raw baselineValues map. Returns null when no overrides are present.
 */
export function extractSituationBaselineValues(situationOrValues) {
  if (!isPlainObject(situationOrValues)) {
    return null;
  }
  const source = isPlainObject(situationOrValues.baselineValues)
    ? situationOrValues.baselineValues
    : situationOrValues;

  const entries = Object.entries(source).filter(
    ([nodeId, val]) => typeof nodeId === "string" && nodeId.length > 0 && val !== undefined && val !== null
  );
  if (entries.length === 0) {
    return null;
  }
  return Object.fromEntries(entries.map(([k, v]) => [k, deepClone(v)]));
}
