// Enterprise Governance: Immutable, hash-chained audit event log (todo565).
//
// Design invariants:
//   1. Append-only & tamper-evident: every entry stores a monotonic `sequence`,
//      `previousHash`, and deterministic SHA-256 `entryHash` over the canonical
//      payload (`stableStringify`), chained via `auditChain/head` inside a
//      single Firestore transaction.
//   2. Replay-safe & idempotent: deterministic `eventId` is checked inside the
//      transaction before advancing `auditChain/head`; duplicate deliveries
//      return the existing entry without advancing the chain.
//   3. Client-immutable: `firestore.rules` denies all client writes/updates/deletes
//      on `auditLogs/*` and `auditChain/*` (including org admins).

import { createHash } from "node:crypto";
import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { Firestore, Transaction, getFirestore } from "firebase-admin/firestore";
import { stableStringify } from "../idempotency";
import { hasOrgCapability } from "../rbac";
import { isFeatureEnabled } from "../utils/featureFlags";
import { logger, withCorrelation } from "../utils/logger";

export const AUDIT_LOG_SCHEMA_VERSION = 1;
export const AUDIT_LOGS_SUBCOLLECTION = "auditLogs";
export const AUDIT_CHAIN_SUBCOLLECTION = "auditChain";
export const AUDIT_CHAIN_HEAD_DOC_ID = "head";
export const AUDIT_GENESIS_HASH = "0".repeat(64);
export const IMMUTABLE_AUDIT_LOG_FLAG = "immutableAuditLog";

export const DEFAULT_AUDIT_PAGE_LIMIT = 50;
export const MAX_AUDIT_PAGE_LIMIT = 200;
export const MAX_DIFF_CHANGES = 100;
export const MAX_VALUE_STRING_LENGTH = 512;
export const MAX_DIFF_DEPTH = 4;
export const MAX_DIFF_ARRAY_ITEMS = 50;
export const AUDIT_EVENT_ID_PATTERN = /^[A-Za-z0-9_\-:.]{4,128}$/;

export const DEFAULT_IGNORED_VOLATILE_KEYS: ReadonlySet<string> = new Set([
  "updateTime",
  "updatedAt",
  "createTime",
  "createdAt",
  "lastSentTime"
]);

const SENSITIVE_AUDIT_KEY =
  /(inviteTokenHash|sealedKey|api[-_]?key|secret|token|password|passwd|credential|private[-_]?key|authorization|cookie|encrypted|ciphertext)/i;

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

export type AuditScope =
  | { kind: "org"; orgId: string }
  | { kind: "model"; modelId: string };

export type AuditCategory =
  | "role_transition"
  | "membership"
  | "model_revision"
  | "factor_revision";

export type AuditAction =
  | "member.invited"
  | "member.joined"
  | "member.removed"
  | "role.changed"
  | "role.admin_transferred"
  | "role.ai_managers_updated"
  | "model.created"
  | "model.updated"
  | "model.deleted"
  | "factor.created"
  | "factor.updated"
  | "factor.deleted";

export type AuditActorSource =
  | "callable_auth"
  | "eventarc_auth"
  | "document_field"
  | "system";

export interface AuditActor {
  uid: string;
  authType: string;
  source: AuditActorSource;
}

export type AuditResourceType =
  | "org_member"
  | "org_invitation"
  | "org_ai_settings"
  | "model"
  | "factor";

export interface AuditResource {
  type: AuditResourceType;
  id: string;
  modelId: string | null;
  symbol: string | null;
  name: string | null;
}

export interface AuditFieldChange {
  path: string;
  before: unknown;
  after: unknown;
}

export interface AuditDiff {
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  changedFields: string[];
  changes: AuditFieldChange[];
  truncated: boolean;
}

export interface AuditMetadata {
  traceId: string | null;
  triggerEventId: string | null;
  modelAccessAction: string | null;
  reason: string | null;
}

export interface AuditEventRecord {
  schemaVersion: number;
  eventId: string;
  sequence: number;
  previousHash: string;
  entryHash: string;
  timestamp: string;
  orgId: string | null;
  category: AuditCategory;
  action: AuditAction;
  actor: AuditActor;
  resource: AuditResource;
  diff: AuditDiff;
  metadata: AuditMetadata;
}

export interface AuditChainHead {
  schemaVersion: number;
  lastSequence: number;
  lastEventId: string | null;
  lastEntryHash: string;
  updatedAt: string;
}

export interface AuditDraftInput {
  eventId: string;
  timestamp?: string;
  orgId: string | null;
  category: AuditCategory;
  action: AuditAction;
  actor: AuditActor;
  resource: AuditResource;
  diff: AuditDiff;
  metadata?: Partial<AuditMetadata>;
}

export interface AuditChainVerificationResult {
  valid: boolean;
  checkedCount: number;
  firstBrokenSequence?: number;
  reason?: string;
}

export interface PreparedAuditSlot {
  scope: AuditScope;
  eventId: string;
  eventRef: FirebaseFirestore.DocumentReference;
  headRef: FirebaseFirestore.DocumentReference;
  existingRecord: AuditEventRecord | null;
  currentHead: AuditChainHead | null;
}

function assertValidScopeSegment(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("/") || value.length > 128) {
    throw new HttpsError("invalid-argument", `${name} must be a valid non-empty document ID.`);
  }
  return value.trim();
}

/** Return the Firestore document prefix (`orgs/{orgId}` or `models/{modelId}`) for a scope. */
export function scopeBasePath(scope: AuditScope): string {
  if (scope.kind === "org") {
    return `orgs/${assertValidScopeSegment(scope.orgId, "orgId")}`;
  }
  return `models/${assertValidScopeSegment(scope.modelId, "modelId")}`;
}

/** Validate an audit event document ID against path-safety and length constraints. */
export function isValidAuditEventId(id: unknown): id is string {
  return typeof id === "string" && AUDIT_EVENT_ID_PATTERN.test(id);
}

/** Derive a deterministic, path-safe event ID for replay-safe idempotency. */
export function deriveDeterministicEventId(namespace: string, uniqueKey: string): string {
  const digest = createHash("sha256").update(`${namespace}:${uniqueKey}`).digest("hex").slice(0, 32);
  return `evt_${digest}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function tryConvertTimestampIso(value: unknown): string | null {
  if (value === null || typeof value !== "object") return null;
  const maybeDateFn = (value as { toDate?: unknown }).toDate;
  if (typeof maybeDateFn === "function") {
    try {
      const date = (maybeDateFn as () => Date).call(value);
      if (date instanceof Date && Number.isFinite(date.getTime())) {
        return date.toISOString();
      }
    } catch {
      return null;
    }
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (
    keys.length === 2 &&
    typeof rec.seconds === "number" &&
    Number.isFinite(rec.seconds) &&
    typeof rec.nanoseconds === "number" &&
    Number.isFinite(rec.nanoseconds)
  ) {
    const ms = rec.seconds * 1000 + Math.floor(rec.nanoseconds / 1_000_000);
    const d = new Date(ms);
    if (Number.isFinite(d.getTime())) return d.toISOString();
  }
  return null;
}

/** Sanitize arbitrary Firestore values for safe, bounded, JSON-canonical audit storage. */
export function sanitizeAuditValue(
  value: unknown,
  depth = 0,
  keyHint?: string
): { value: unknown; truncated: boolean } {
  if (keyHint && SENSITIVE_AUDIT_KEY.test(keyHint)) {
    return { value: "[REDACTED]", truncated: false };
  }
  if (value === undefined || value === null) {
    return { value: null, truncated: false };
  }
  if (typeof value === "boolean") {
    return { value, truncated: false };
  }
  if (typeof value === "number") {
    return { value: Number.isFinite(value) ? value : String(value), truncated: false };
  }
  if (typeof value === "string") {
    if (value.length > MAX_VALUE_STRING_LENGTH) {
      return {
        value: `${value.slice(0, MAX_VALUE_STRING_LENGTH)}...[TRUNCATED]`,
        truncated: true
      };
    }
    return { value, truncated: false };
  }

  const tsIso = tryConvertTimestampIso(value);
  if (tsIso !== null) {
    return { value: tsIso, truncated: false };
  }

  if (depth >= MAX_DIFF_DEPTH) {
    return { value: "[MAX_DEPTH]", truncated: true };
  }

  if (Array.isArray(value)) {
    if (value.length > MAX_DIFF_ARRAY_ITEMS) {
      const sample = value.slice(0, 10).map((item) => sanitizeAuditValue(item, depth + 1).value);
      return {
        value: {
          __truncated: true,
          length: value.length,
          sample
        },
        truncated: true
      };
    }
    let anyTruncated = false;
    const out = value.map((item) => {
      const sanitized = sanitizeAuditValue(item, depth + 1);
      if (sanitized.truncated) anyTruncated = true;
      return sanitized.value;
    });
    return { value: out, truncated: anyTruncated };
  }

  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    let anyTruncated = false;
    for (const k of Object.keys(rec).sort()) {
      if (rec[k] === undefined) continue;
      const sanitized = sanitizeAuditValue(rec[k], depth + 1, k);
      if (sanitized.truncated) anyTruncated = true;
      out[k] = sanitized.value;
    }
    return { value: out, truncated: anyTruncated };
  }

  return { value: String(value), truncated: false };
}

function sanitizeTopLevelRecord(
  record: Record<string, unknown>,
  ignoredKeys: ReadonlySet<string>
): { sanitized: Record<string, unknown>; truncated: boolean } {
  const out: Record<string, unknown> = {};
  let anyTruncated = false;
  for (const key of Object.keys(record).sort()) {
    if (ignoredKeys.has(key)) continue;
    if (record[key] === undefined) continue;
    const res = sanitizeAuditValue(record[key], 0, key);
    if (res.truncated) anyTruncated = true;
    out[key] = res.value;
  }
  return { sanitized: out, truncated: anyTruncated };
}

function collectLeafChangesForSingleSide(
  obj: Record<string, unknown>,
  side: "create" | "delete",
  prefix: string,
  changes: AuditFieldChange[]
): void {
  for (const key of Object.keys(obj).sort()) {
    const path = prefix ? `${prefix}.${key}` : key;
    const val = obj[key];
    if (isPlainObject(val) && Object.keys(val).length > 0 && !SENSITIVE_AUDIT_KEY.test(key)) {
      collectLeafChangesForSingleSide(val, side, path, changes);
    } else {
      changes.push({
        path,
        before: side === "create" ? null : val,
        after: side === "create" ? val : null
      });
    }
  }
}

function diffSanitizedObjects(
  beforeObj: Record<string, unknown>,
  afterObj: Record<string, unknown>,
  prefix: string,
  changes: AuditFieldChange[]
): void {
  const keys = Array.from(new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)])).sort();
  for (const key of keys) {
    const path = prefix ? `${prefix}.${key}` : key;
    const hasBefore = Object.prototype.hasOwnProperty.call(beforeObj, key);
    const hasAfter = Object.prototype.hasOwnProperty.call(afterObj, key);
    const bVal = hasBefore ? beforeObj[key] : null;
    const aVal = hasAfter ? afterObj[key] : null;

    if (hasBefore && hasAfter && isPlainObject(bVal) && isPlainObject(aVal)) {
      diffSanitizedObjects(bVal, aVal, path, changes);
      continue;
    }

    if (hasBefore === hasAfter && stableStringify(bVal) === stableStringify(aVal)) {
      continue;
    }

    changes.push({ path, before: bVal, after: aVal });
  }
}

/**
 * Compute a deterministic, bounded before/after diff between two Firestore document states.
 * Volatile timestamp keys (`updateTime`, `createTime`, etc.) are ignored so no-op writes
 * produce `hasMeaningfulChanges: false`.
 */
export function computeStructuredDiff(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
  options: { ignoredKeys?: ReadonlySet<string> } = {}
): { hasMeaningfulChanges: boolean; diff: AuditDiff } {
  const ignoredKeys = options.ignoredKeys ?? DEFAULT_IGNORED_VOLATILE_KEYS;
  const hasBefore = Boolean(before && typeof before === "object");
  const hasAfter = Boolean(after && typeof after === "object");

  if (!hasBefore && !hasAfter) {
    return {
      hasMeaningfulChanges: false,
      diff: { before: null, after: null, changedFields: [], changes: [], truncated: false }
    };
  }

  const allChanges: AuditFieldChange[] = [];

  if (!hasBefore && hasAfter) {
    const afterRes = sanitizeTopLevelRecord(after as Record<string, unknown>, ignoredKeys);
    let truncated = afterRes.truncated;
    collectLeafChangesForSingleSide(afterRes.sanitized, "create", "", allChanges);
    allChanges.sort((a, b) => a.path.localeCompare(b.path));
    const capped = allChanges.length > MAX_DIFF_CHANGES;
    if (capped) truncated = true;
    const boundedChanges = capped ? allChanges.slice(0, MAX_DIFF_CHANGES) : allChanges;
    return {
      hasMeaningfulChanges: true,
      diff: {
        before: null,
        after: afterRes.sanitized,
        changedFields: boundedChanges.map((c) => c.path),
        changes: boundedChanges,
        truncated
      }
    };
  }

  if (hasBefore && !hasAfter) {
    const beforeRes = sanitizeTopLevelRecord(before as Record<string, unknown>, ignoredKeys);
    let truncated = beforeRes.truncated;
    collectLeafChangesForSingleSide(beforeRes.sanitized, "delete", "", allChanges);
    allChanges.sort((a, b) => a.path.localeCompare(b.path));
    const capped = allChanges.length > MAX_DIFF_CHANGES;
    if (capped) truncated = true;
    const boundedChanges = capped ? allChanges.slice(0, MAX_DIFF_CHANGES) : allChanges;
    return {
      hasMeaningfulChanges: true,
      diff: {
        before: beforeRes.sanitized,
        after: null,
        changedFields: boundedChanges.map((c) => c.path),
        changes: boundedChanges,
        truncated
      }
    };
  }

  const beforeRes = sanitizeTopLevelRecord(before as Record<string, unknown>, ignoredKeys);
  const afterRes = sanitizeTopLevelRecord(after as Record<string, unknown>, ignoredKeys);
  let truncated = beforeRes.truncated || afterRes.truncated;

  diffSanitizedObjects(beforeRes.sanitized, afterRes.sanitized, "", allChanges);
  if (allChanges.length === 0) {
    return {
      hasMeaningfulChanges: false,
      diff: { before: {}, after: {}, changedFields: [], changes: [], truncated: false }
    };
  }

  allChanges.sort((a, b) => a.path.localeCompare(b.path));
  const changedTopKeys = new Set(allChanges.map((c) => c.path.split(".")[0]));
  const changedBefore: Record<string, unknown> = {};
  const changedAfter: Record<string, unknown> = {};
  for (const key of Array.from(changedTopKeys).sort()) {
    changedBefore[key] = Object.prototype.hasOwnProperty.call(beforeRes.sanitized, key)
      ? beforeRes.sanitized[key]
      : null;
    changedAfter[key] = Object.prototype.hasOwnProperty.call(afterRes.sanitized, key)
      ? afterRes.sanitized[key]
      : null;
  }

  const capped = allChanges.length > MAX_DIFF_CHANGES;
  if (capped) truncated = true;
  const boundedChanges = capped ? allChanges.slice(0, MAX_DIFF_CHANGES) : allChanges;

  return {
    hasMeaningfulChanges: true,
    diff: {
      before: changedBefore,
      after: changedAfter,
      changedFields: boundedChanges.map((c) => c.path),
      changes: boundedChanges,
      truncated
    }
  };
}

/** Compute the canonical SHA-256 hash for an audit record (excluding `entryHash`). */
export function computeAuditEntryHash(record: Omit<AuditEventRecord, "entryHash">): string {
  const canonicalPayload = {
    schemaVersion: record.schemaVersion,
    eventId: record.eventId,
    sequence: record.sequence,
    previousHash: record.previousHash,
    timestamp: record.timestamp,
    orgId: record.orgId,
    category: record.category,
    action: record.action,
    actor: record.actor,
    resource: record.resource,
    diff: record.diff,
    metadata: record.metadata
  };
  return createHash("sha256").update(stableStringify(canonicalPayload)).digest("hex");
}

function validateChainHead(head: AuditChainHead): void {
  if (
    !Number.isInteger(head.lastSequence) ||
    head.lastSequence < 0 ||
    typeof head.lastEntryHash !== "string" ||
    !SHA256_HEX_PATTERN.test(head.lastEntryHash)
  ) {
    throw new HttpsError("data-loss", "Corrupted audit chain head state.");
  }
}

/**
 * Pure state-machine step: advance `head` to the next cryptographic hash-chained
 * `AuditEventRecord` and `AuditChainHead`. Fails closed if `head` is corrupted.
 */
export function planNextAuditEntry(
  head: AuditChainHead | null | undefined,
  draft: AuditDraftInput
): { record: AuditEventRecord; nextHead: AuditChainHead } {
  if (!isValidAuditEventId(draft.eventId)) {
    throw new HttpsError("invalid-argument", "Invalid audit eventId.");
  }
  if (head) {
    validateChainHead(head);
  }

  const sequence = (head?.lastSequence ?? 0) + 1;
  const previousHash = head?.lastEntryHash ?? AUDIT_GENESIS_HASH;
  const timestamp = draft.timestamp ?? new Date().toISOString();

  const metadata: AuditMetadata = {
    traceId: draft.metadata?.traceId ?? null,
    triggerEventId: draft.metadata?.triggerEventId ?? null,
    modelAccessAction: draft.metadata?.modelAccessAction ?? null,
    reason: draft.metadata?.reason ?? null
  };

  const baseRecord: Omit<AuditEventRecord, "entryHash"> = {
    schemaVersion: AUDIT_LOG_SCHEMA_VERSION,
    eventId: draft.eventId,
    sequence,
    previousHash,
    timestamp,
    orgId: draft.orgId ?? null,
    category: draft.category,
    action: draft.action,
    actor: draft.actor,
    resource: draft.resource,
    diff: draft.diff,
    metadata
  };

  const entryHash = computeAuditEntryHash(baseRecord);
  const record: AuditEventRecord = {
    ...baseRecord,
    entryHash
  };

  const nextHead: AuditChainHead = {
    schemaVersion: AUDIT_LOG_SCHEMA_VERSION,
    lastSequence: sequence,
    lastEventId: draft.eventId,
    lastEntryHash: entryHash,
    updatedAt: timestamp
  };

  return { record, nextHead };
}

/**
 * Deterministically verify the cryptographic integrity and monotonic sequence
 * invariant across a slice of ascending audit entries.
 */
export function verifyAuditChain(
  entries: readonly AuditEventRecord[],
  options: { expectGenesis?: boolean; expectedHead?: AuditChainHead | null } = {}
): AuditChainVerificationResult {
  if (entries.length === 0) {
    if (options.expectedHead && options.expectedHead.lastSequence > 0) {
      return { valid: false, checkedCount: 0, reason: "missing_entries_for_head" };
    }
    return { valid: true, checkedCount: 0 };
  }

  const expectGenesis = options.expectGenesis ?? entries[0].sequence === 1;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!Number.isInteger(entry.sequence) || entry.sequence < 1) {
      return {
        valid: false,
        checkedCount: i,
        firstBrokenSequence: entry.sequence,
        reason: "invalid_sequence"
      };
    }

    if (i === 0 && expectGenesis) {
      if (entry.sequence !== 1) {
        return {
          valid: false,
          checkedCount: 0,
          firstBrokenSequence: entry.sequence,
          reason: "missing_genesis_sequence"
        };
      }
      if (entry.previousHash !== AUDIT_GENESIS_HASH) {
        return {
          valid: false,
          checkedCount: 0,
          firstBrokenSequence: entry.sequence,
          reason: "invalid_genesis_previous_hash"
        };
      }
    }

    if (i > 0) {
      const prev = entries[i - 1];
      if (entry.sequence !== prev.sequence + 1) {
        return {
          valid: false,
          checkedCount: i,
          firstBrokenSequence: entry.sequence,
          reason: "sequence_gap_or_out_of_order"
        };
      }
      if (entry.previousHash !== prev.entryHash) {
        return {
          valid: false,
          checkedCount: i,
          firstBrokenSequence: entry.sequence,
          reason: "previous_hash_mismatch"
        };
      }
    }

    const expectedEntryHash = computeAuditEntryHash(entry);
    if (entry.entryHash !== expectedEntryHash) {
      return {
        valid: false,
        checkedCount: i,
        firstBrokenSequence: entry.sequence,
        reason: "entry_hash_mismatch"
      };
    }
  }

  if (options.expectedHead) {
    const last = entries[entries.length - 1];
    if (
      last.sequence !== options.expectedHead.lastSequence ||
      last.entryHash !== options.expectedHead.lastEntryHash
    ) {
      return {
        valid: false,
        checkedCount: entries.length,
        firstBrokenSequence: last.sequence,
        reason: "head_mismatch"
      };
    }
  }

  return { valid: true, checkedCount: entries.length };
}

/**
 * Transaction Phase 1 (READ): read both the target audit event slot (for
 * idempotency) and `auditChain/head` BEFORE any writes occur in the transaction.
 */
export async function prepareAuditWriteInTransaction(
  tx: Transaction,
  db: Firestore,
  scope: AuditScope,
  eventId: string
): Promise<PreparedAuditSlot> {
  if (!isValidAuditEventId(eventId)) {
    throw new HttpsError("invalid-argument", "Invalid audit eventId.");
  }
  const base = scopeBasePath(scope);
  const eventRef = db.doc(`${base}/${AUDIT_LOGS_SUBCOLLECTION}/${eventId}`);
  const headRef = db.doc(`${base}/${AUDIT_CHAIN_SUBCOLLECTION}/${AUDIT_CHAIN_HEAD_DOC_ID}`);

  const [eventSnap, headSnap] = await Promise.all([tx.get(eventRef), tx.get(headRef)]);
  return {
    scope,
    eventId,
    eventRef,
    headRef,
    existingRecord: eventSnap.exists ? (eventSnap.data() as AuditEventRecord) : null,
    currentHead: headSnap.exists ? (headSnap.data() as AuditChainHead) : null
  };
}

/**
 * Transaction Phase 2 (WRITE): atomically append the hash-chained audit record
 * and advance `auditChain/head`, or no-op safely on replay.
 */
export function commitAuditWriteInTransaction(
  tx: Transaction,
  slot: PreparedAuditSlot,
  draft: Omit<AuditDraftInput, "eventId">
): { written: boolean; deduplicated: boolean; record: AuditEventRecord } {
  if (slot.existingRecord) {
    return {
      written: false,
      deduplicated: true,
      record: slot.existingRecord
    };
  }
  const { record, nextHead } = planNextAuditEntry(slot.currentHead, {
    ...draft,
    eventId: slot.eventId
  });
  tx.set(slot.eventRef, record);
  tx.set(slot.headRef, nextHead);
  return {
    written: true,
    deduplicated: false,
    record
  };
}

/**
 * Standalone idempotent transactional writer used by Eventarc document triggers
 * and out-of-band governance recorders.
 */
export async function recordAuditEvent(
  db: Firestore,
  scope: AuditScope,
  draft: AuditDraftInput
): Promise<{
  written: boolean;
  deduplicated: boolean;
  skipped?: boolean;
  record?: AuditEventRecord;
}> {
  if (!isFeatureEnabled(IMMUTABLE_AUDIT_LOG_FLAG, { orgId: draft.orgId ?? undefined, userId: draft.actor.uid })) {
    return { written: false, deduplicated: false, skipped: true };
  }

  const result = await db.runTransaction(async (tx) => {
    const slot = await prepareAuditWriteInTransaction(tx, db, scope, draft.eventId);
    return commitAuditWriteInTransaction(tx, slot, draft);
  });

  logger.info("Recorded immutable audit event", {
    action: `audit.${draft.action}`,
    orgId: draft.orgId ?? undefined,
    userId: draft.actor.uid,
    eventId: result.record.eventId,
    sequence: result.record.sequence,
    deduplicated: result.deduplicated,
    resourceType: draft.resource.type,
    resourceId: draft.resource.id,
    changedFields: draft.diff.changedFields
  });

  return result;
}

function clampPageLimit(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_AUDIT_PAGE_LIMIT;
  const intVal = Math.trunc(raw);
  if (intVal < 1) return 1;
  if (intVal > MAX_AUDIT_PAGE_LIMIT) return MAX_AUDIT_PAGE_LIMIT;
  return intVal;
}

async function assertOrgAdmin(db: Firestore, orgId: string, actorUid: string): Promise<void> {
  const cleanOrgId = assertValidScopeSegment(orgId, "orgId");
  const orgSnap = await db.doc(`orgs/${cleanOrgId}`).get();
  if (!orgSnap.exists) {
    throw new HttpsError("not-found", "Organization not found.");
  }
  if (!hasOrgCapability(orgSnap.data(), actorUid, "manageMembers")) {
    throw new HttpsError("permission-denied", "Only organization admins can access audit logs.");
  }
}

export interface ListOrgAuditLogsInput {
  actorUid: string;
  orgId: string;
  limit?: unknown;
  category?: unknown;
  resourceId?: unknown;
  startAfterSequence?: unknown;
}

/** Bounded admin-only query for an organization's immutable audit event log. */
export async function executeListAuditLogs(
  db: Firestore,
  input: ListOrgAuditLogsInput
): Promise<{
  orgId: string;
  entries: AuditEventRecord[];
  head: AuditChainHead | null;
  nextCursorSequence: number | null;
}> {
  const cleanOrgId = assertValidScopeSegment(input.orgId, "orgId");
  await assertOrgAdmin(db, cleanOrgId, input.actorUid);

  const pageLimit = clampPageLimit(input.limit);
  const categoryFilter = typeof input.category === "string" && input.category.trim() ? input.category.trim() : null;
  const resourceIdFilter =
    typeof input.resourceId === "string" && input.resourceId.trim() ? input.resourceId.trim() : null;
  const hasFilters = Boolean(categoryFilter || resourceIdFilter);
  const fetchLimit = hasFilters ? MAX_AUDIT_PAGE_LIMIT : pageLimit;

  const baseCol = db.collection(`orgs/${cleanOrgId}/${AUDIT_LOGS_SUBCOLLECTION}`);
  let queryRef = baseCol.orderBy("sequence", "desc");
  if (
    typeof input.startAfterSequence === "number" &&
    Number.isInteger(input.startAfterSequence) &&
    input.startAfterSequence > 0
  ) {
    queryRef = queryRef.where("sequence", "<", input.startAfterSequence);
  }

  const [logsSnap, headSnap] = await Promise.all([
    queryRef.limit(fetchLimit).get(),
    db.doc(`orgs/${cleanOrgId}/${AUDIT_CHAIN_SUBCOLLECTION}/${AUDIT_CHAIN_HEAD_DOC_ID}`).get()
  ]);

  const rawEntries = logsSnap.docs.map((d) => d.data() as AuditEventRecord);
  const filtered = rawEntries.filter((entry) => {
    if (categoryFilter && entry.category !== categoryFilter) return false;
    if (resourceIdFilter && entry.resource?.id !== resourceIdFilter) return false;
    return true;
  });

  const entries = filtered.slice(0, pageLimit);
  const head = headSnap.exists ? (headSnap.data() as AuditChainHead) : null;

  let nextCursorSequence: number | null = null;
  if (entries.length === pageLimit) {
    nextCursorSequence = entries[entries.length - 1].sequence;
  } else if (hasFilters && rawEntries.length === fetchLimit) {
    nextCursorSequence = rawEntries[rawEntries.length - 1].sequence;
  }

  return {
    orgId: cleanOrgId,
    entries,
    head,
    nextCursorSequence
  };
}

/** Bounded admin-only cryptographic verification of an organization's latest audit tail. */
export async function executeVerifyOrgAuditChain(
  db: Firestore,
  input: { actorUid: string; orgId: string; limit?: unknown }
): Promise<AuditChainVerificationResult & { orgId: string; head: AuditChainHead | null }> {
  const cleanOrgId = assertValidScopeSegment(input.orgId, "orgId");
  await assertOrgAdmin(db, cleanOrgId, input.actorUid);

  const pageLimit = clampPageLimit(input.limit);
  const [logsSnap, headSnap] = await Promise.all([
    db
      .collection(`orgs/${cleanOrgId}/${AUDIT_LOGS_SUBCOLLECTION}`)
      .orderBy("sequence", "desc")
      .limit(pageLimit)
      .get(),
    db.doc(`orgs/${cleanOrgId}/${AUDIT_CHAIN_SUBCOLLECTION}/${AUDIT_CHAIN_HEAD_DOC_ID}`).get()
  ]);

  const ascending = logsSnap.docs.map((d) => d.data() as AuditEventRecord).reverse();
  const head = headSnap.exists ? (headSnap.data() as AuditChainHead) : null;
  const verification = verifyAuditChain(ascending, {
    expectGenesis: ascending[0]?.sequence === 1,
    expectedHead: head
  });

  return {
    orgId: cleanOrgId,
    ...verification,
    head
  };
}

function requireCallableAuth(request: CallableRequest) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Please sign in.");
  }
  return request.auth;
}

function requireCallableString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpsError("invalid-argument", `${name} is required.`);
  }
  return value.trim();
}

/** Callable: Organization admins list bounded immutable audit events. */
export const listOrgAuditLogs = onCall(
  withCorrelation("listOrgAuditLogs", async (request) => {
    const auth = requireCallableAuth(request);
    const orgId = requireCallableString(request.data?.orgId, "orgId");
    return executeListAuditLogs(getFirestore(), {
      actorUid: auth.uid,
      orgId,
      limit: request.data?.limit,
      category: request.data?.category,
      resourceId: request.data?.resourceId,
      startAfterSequence: request.data?.startAfterSequence
    });
  })
);

/** Callable: Organization admins verify hash-chain integrity of recent audit events. */
export const verifyOrgAuditChain = onCall(
  withCorrelation("verifyOrgAuditChain", async (request) => {
    const auth = requireCallableAuth(request);
    const orgId = requireCallableString(request.data?.orgId, "orgId");
    return executeVerifyOrgAuditChain(getFirestore(), {
      actorUid: auth.uid,
      orgId,
      limit: request.data?.limit
    });
  })
);
