import { test, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { HttpsError } from "firebase-functions/v2/https";
import { Firestore } from "firebase-admin/firestore";
import {
  AUDIT_GENESIS_HASH,
  AUDIT_LOG_SCHEMA_VERSION,
  AuditChainHead,
  AuditEventRecord,
  IMMUTABLE_AUDIT_LOG_FLAG,
  computeAuditEntryHash,
  computeStructuredDiff,
  deriveDeterministicEventId,
  executeListAuditLogs,
  executeVerifyOrgAuditChain,
  planNextAuditEntry,
  recordAuditEvent,
  sanitizeAuditValue,
  verifyAuditChain
} from "./auditLog";
import {
  handleModelDocumentWrite,
  handleModelNodeDocumentWrite,
  isEventarcAuditTriggersEnabled,
  resolveTriggerActor
} from "./auditTriggers";
import {
  executeAcceptInvitation,
  executeCreateInvitation,
  executeRemoveMember,
  executeSetMemberRole
} from "../orgMembers";
import { executeDisaffiliateMemberFromOrg } from "../accountDeletion";
import { executeSetAiManagers } from "../ai/aiSettings";
import { clearEmulatorOutbox } from "../notifications/transactionalEmail";
import { initFeatureFlags, isFeatureEnabled, resetFeatureFlags } from "../utils/featureFlags";

afterEach(() => {
  resetFeatureFlags();
  clearEmulatorOutbox();
});

function createAuditTestDb(initialDocs: Record<string, Record<string, unknown>> = {}) {
  const docs = new Map<string, Record<string, unknown>>(
    Object.entries(initialDocs).map(([k, v]) => [k, structuredClone(v)])
  );
  let autoId = 1;

  const makeSnap = (path: string, id: string) => {
    const data = docs.get(path);
    return {
      id,
      exists: Boolean(data),
      data: () => (data ? structuredClone(data) : undefined),
      get: (field: string) => (data ? data[field] : undefined)
    };
  };

  const makeDocRef = (path: string, id: string) => ({
    id,
    path,
    get: async () => makeSnap(path, id),
    set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
      const prev = opts?.merge ? docs.get(path) || {} : {};
      docs.set(path, { ...prev, ...structuredClone(data) });
    },
    update: async (data: Record<string, unknown>) => {
      const prev = docs.get(path) || {};
      docs.set(path, { ...prev, ...structuredClone(data) });
    },
    delete: async () => {
      docs.delete(path);
    },
    collection: (sub: string) => makeColRef(`${path}/${sub}`)
  });

  const applyFieldUpdate = (target: Record<string, unknown>, keyPath: string, value: unknown) => {
    const parts = keyPath.split(".");
    let cur: Record<string, unknown> = target;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!cur[part] || typeof cur[part] !== "object" || Array.isArray(cur[part])) {
        cur[part] = {};
      } else {
        cur[part] = { ...(cur[part] as Record<string, unknown>) };
      }
      cur = cur[part] as Record<string, unknown>;
    }
    const leaf = parts[parts.length - 1];
    const ctorName = value && typeof value === "object" ? value.constructor?.name : "";
    if (ctorName === "ArrayUnionTransform") {
      const existing = Array.isArray(cur[leaf]) ? [...(cur[leaf] as unknown[])] : [];
      const elems = (value as { elements?: unknown[] }).elements || [];
      for (const el of elems) {
        if (!existing.includes(el)) existing.push(el);
      }
      cur[leaf] = existing;
    } else if (ctorName === "ArrayRemoveTransform") {
      const existing = Array.isArray(cur[leaf]) ? (cur[leaf] as unknown[]) : [];
      const elems = new Set((value as { elements?: unknown[] }).elements || []);
      cur[leaf] = existing.filter((el) => !elems.has(el));
    } else if (ctorName === "DeleteTransform") {
      delete cur[leaf];
    } else {
      cur[leaf] = structuredClone(value);
    }
  };

  interface FilterSpec {
    field: string;
    op: string;
    val: unknown;
  }

  const makeQuery = (
    colPath: string,
    filters: FilterSpec[] = [],
    orderSpec: { field: string; dir: "asc" | "desc" } | null = null,
    limitCount?: number
  ) => ({
    where: (field: string, op: string, val: unknown) =>
      makeQuery(colPath, [...filters, { field, op, val }], orderSpec, limitCount),
    orderBy: (field: string, dir: "asc" | "desc" = "asc") =>
      makeQuery(colPath, filters, { field, dir }, limitCount),
    limit: (n: number) => makeQuery(colPath, filters, orderSpec, n),
    get: async () => {
      let matched = Array.from(docs.entries()).filter(([p, d]) => {
        if (!p.startsWith(`${colPath}/`) || p.slice(colPath.length + 1).includes("/")) {
          return false;
        }
        return filters.every(({ field, op, val }) => {
          const parts = field.split(".");
          let cur: unknown = d;
          for (const part of parts) {
            cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[part] : undefined;
          }
          if (op === "array-contains") return Array.isArray(cur) && cur.includes(val);
          if (op === "<") return typeof cur === "number" && typeof val === "number" && cur < val;
          return cur === val;
        });
      });

      if (orderSpec) {
        matched = matched.sort(([, a], [, b]) => {
          const av = Number(a[orderSpec.field] ?? 0);
          const bv = Number(b[orderSpec.field] ?? 0);
          return orderSpec.dir === "desc" ? bv - av : av - bv;
        });
      }

      if (typeof limitCount === "number") {
        matched = matched.slice(0, limitCount);
      }

      return {
        empty: matched.length === 0,
        size: matched.length,
        docs: matched.map(([p, d]) => {
          const id = p.slice(colPath.length + 1);
          return {
            id,
            ref: makeDocRef(p, id),
            data: () => structuredClone(d)
          };
        })
      };
    }
  });

  const makeColRef = (colPath: string) => ({
    doc: (id?: string) => {
      const resolvedId = id || `auto_${autoId++}`;
      return makeDocRef(`${colPath}/${resolvedId}`, resolvedId);
    },
    ...makeQuery(colPath)
  });

  const db = {
    doc: (fullPath: string) => {
      const parts = fullPath.split("/");
      return makeDocRef(fullPath, parts[parts.length - 1]);
    },
    collection: (path: string) => makeColRef(path),
    runTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      // Snapshot-copy rollback simulation so thrown errors leave store untouched
      const staged = new Map<string, Record<string, unknown>>(
        Array.from(docs.entries()).map(([k, v]) => [k, structuredClone(v)])
      );
      const tx = {
        get: async (target: { path?: string; get: () => Promise<unknown> }) => {
          if (target.path) {
            const segs = target.path.split("/");
            const id = segs[segs.length - 1];
            const data = staged.get(target.path);
            return {
              id,
              exists: Boolean(data),
              data: () => (data ? structuredClone(data) : undefined),
              get: (field: string) => (data ? data[field] : undefined)
            };
          }
          return target.get();
        },
        set: (ref: { path: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
          const prev = opts?.merge ? staged.get(ref.path) || {} : {};
          staged.set(ref.path, { ...prev, ...structuredClone(data) });
        },
        update: (ref: { path: string }, data: Record<string, unknown>) => {
          const prev = { ...(staged.get(ref.path) || {}) };
          for (const [k, v] of Object.entries(data)) {
            applyFieldUpdate(prev, k, v);
          }
          staged.set(ref.path, prev);
        },
        delete: (ref: { path: string }) => {
          staged.delete(ref.path);
        }
      };
      const result = await fn(tx);
      docs.clear();
      for (const [k, v] of staged.entries()) {
        docs.set(k, v);
      }
      return result;
    }
  } as unknown as Firestore;

  return { db, docs };
}

function readOrgAuditEntries(docs: Map<string, Record<string, unknown>>, orgId: string): AuditEventRecord[] {
  const prefix = `orgs/${orgId}/auditLogs/`;
  return Array.from(docs.entries())
    .filter(([p]) => p.startsWith(prefix))
    .map(([, d]) => d as unknown as AuditEventRecord)
    .sort((a, b) => a.sequence - b.sequence);
}

test("todo565: hash chain state-machine links genesis -> seq 1..3 and verifies intact chain", () => {
  const diff1 = computeStructuredDiff(null, { name: "Main", simulationParams: { orgWeightingFactor: 1 } }).diff;
  const step1 = planNextAuditEntry(null, {
    eventId: "evt_0001",
    timestamp: "2026-12-02T01:00:00.000Z",
    orgId: "org-1",
    category: "model_revision",
    action: "model.created",
    actor: { uid: "admin-1", authType: "firebase_user", source: "eventarc_auth" },
    resource: { type: "model", id: "model-1", modelId: "model-1", symbol: null, name: "Main" },
    diff: diff1
  });
  assert.equal(step1.record.sequence, 1);
  assert.equal(step1.record.previousHash, AUDIT_GENESIS_HASH);
  assert.equal(step1.record.schemaVersion, AUDIT_LOG_SCHEMA_VERSION);
  assert.equal(step1.nextHead.lastSequence, 1);
  assert.equal(step1.nextHead.lastEntryHash, step1.record.entryHash);

  const diff2 = computeStructuredDiff(
    { symbolFormula: "10", sysFormula: "10" },
    { symbolFormula: "25", sysFormula: "25" }
  ).diff;
  const step2 = planNextAuditEntry(step1.nextHead, {
    eventId: "evt_0002",
    timestamp: "2026-12-02T01:01:00.000Z",
    orgId: "org-1",
    category: "factor_revision",
    action: "factor.updated",
    actor: { uid: "editor-1", authType: "firebase_user", source: "eventarc_auth" },
    resource: { type: "factor", id: "node-1", modelId: "model-1", symbol: "cost", name: "Cost" },
    diff: diff2
  });
  assert.equal(step2.record.sequence, 2);
  assert.equal(step2.record.previousHash, step1.record.entryHash);

  const diff3 = computeStructuredDiff({ role: "editor" }, { role: "admin" }).diff;
  const step3 = planNextAuditEntry(step2.nextHead, {
    eventId: "evt_0003",
    timestamp: "2026-12-02T01:02:00.000Z",
    orgId: "org-1",
    category: "role_transition",
    action: "role.changed",
    actor: { uid: "admin-1", authType: "firebase_user", source: "callable_auth" },
    resource: { type: "org_member", id: "editor-1", modelId: null, symbol: null, name: null },
    diff: diff3
  });
  assert.equal(step3.record.sequence, 3);
  assert.equal(step3.record.previousHash, step2.record.entryHash);

  const fullVerify = verifyAuditChain([step1.record, step2.record, step3.record], {
    expectedHead: step3.nextHead
  });
  assert.deepEqual(fullVerify, { valid: true, checkedCount: 3 });

  // Tail slice starting at sequence 2 also verifies cleanly
  const tailVerify = verifyAuditChain([step2.record, step3.record], {
    expectGenesis: false,
    expectedHead: step3.nextHead
  });
  assert.deepEqual(tailVerify, { valid: true, checkedCount: 2 });
});

test("todo565: verifyAuditChain detects tampered diffs, actors, timestamps, gaps, and truncated tails", () => {
  const e1 = planNextAuditEntry(null, {
    eventId: "evt_t1",
    timestamp: "2026-12-02T01:00:00.000Z",
    orgId: "org-1",
    category: "factor_revision",
    action: "factor.created",
    actor: { uid: "editor-1", authType: "firebase_user", source: "eventarc_auth" },
    resource: { type: "factor", id: "n1", modelId: "m1", symbol: "w", name: "Weight" },
    diff: computeStructuredDiff(null, { symbolFormula: "1.5" }).diff
  });
  const e2 = planNextAuditEntry(e1.nextHead, {
    eventId: "evt_t2",
    timestamp: "2026-12-02T01:01:00.000Z",
    orgId: "org-1",
    category: "factor_revision",
    action: "factor.updated",
    actor: { uid: "editor-1", authType: "firebase_user", source: "eventarc_auth" },
    resource: { type: "factor", id: "n1", modelId: "m1", symbol: "w", name: "Weight" },
    diff: computeStructuredDiff({ symbolFormula: "1.5" }, { symbolFormula: "2.0" }).diff
  });
  const e3 = planNextAuditEntry(e2.nextHead, {
    eventId: "evt_t3",
    timestamp: "2026-12-02T01:02:00.000Z",
    orgId: "org-1",
    category: "role_transition",
    action: "role.changed",
    actor: { uid: "admin-1", authType: "firebase_user", source: "callable_auth" },
    resource: { type: "org_member", id: "editor-1", modelId: null, symbol: null, name: null },
    diff: computeStructuredDiff({ role: "editor" }, { role: "viewer" }).diff
  });

  // 1. Tamper factor weight inside diff
  const tamperedWeight = structuredClone(e2.record);
  tamperedWeight.diff.changes[0].after = "999.0";
  const resWeight = verifyAuditChain([e1.record, tamperedWeight, e3.record]);
  assert.equal(resWeight.valid, false);
  assert.equal(resWeight.reason, "entry_hash_mismatch");
  assert.equal(resWeight.firstBrokenSequence, 2);

  // 2. Tamper actor uid
  const tamperedActor = structuredClone(e1.record);
  tamperedActor.actor.uid = "attacker-uid";
  const resActor = verifyAuditChain([tamperedActor, e2.record, e3.record]);
  assert.equal(resActor.valid, false);
  assert.equal(resActor.reason, "entry_hash_mismatch");
  assert.equal(resActor.firstBrokenSequence, 1);

  // 3. Tamper timestamp
  const tamperedTs = structuredClone(e3.record);
  tamperedTs.timestamp = "2026-12-02T02:00:00.000Z";
  const resTs = verifyAuditChain([e1.record, e2.record, tamperedTs]);
  assert.equal(resTs.valid, false);
  assert.equal(resTs.reason, "entry_hash_mismatch");
  assert.equal(resTs.firstBrokenSequence, 3);

  // 4. Delete middle entry (sequence gap)
  const resGap = verifyAuditChain([e1.record, e3.record]);
  assert.equal(resGap.valid, false);
  assert.equal(resGap.reason, "sequence_gap_or_out_of_order");
  assert.equal(resGap.firstBrokenSequence, 3);

  // 5. Truncated tail vs expectedHead
  const resTrunc = verifyAuditChain([e1.record, e2.record], { expectedHead: e3.nextHead });
  assert.equal(resTrunc.valid, false);
  assert.equal(resTrunc.reason, "head_mismatch");

  // 6. Corrupted head fails closed in planNextAuditEntry
  assert.throws(
    () =>
      planNextAuditEntry(
        {
          schemaVersion: 1,
          lastSequence: -1,
          lastEventId: "bad",
          lastEntryHash: "not-a-sha256",
          updatedAt: "2026-12-02T00:00:00.000Z"
        },
        {
          eventId: "evt_next",
          orgId: "org-1",
          category: "model_revision",
          action: "model.updated",
          actor: { uid: "u1", authType: "firebase_user", source: "callable_auth" },
          resource: { type: "model", id: "m1", modelId: "m1", symbol: null, name: null },
          diff: computeStructuredDiff({ name: "A" }, { name: "B" }).diff
        }
      ),
    (err: unknown) => err instanceof HttpsError && err.code === "data-loss"
  );
});

test("todo565: computeStructuredDiff captures model weights/factor formulas, suppresses timestamp-only writes, redacts secrets, and bounds oversized arrays", () => {
  const modelDiff = computeStructuredDiff(
    {
      name: "Relief Model",
      simulationParams: {
        orgWeightingFactor: 1,
        worldWeightingFactor: 1,
        worldToOrgWeightingRatio: 0.5,
        runwayFloorAmount: 10000
      },
      customVariables: [{ name: "rate", value: 0.05 }],
      updateTime: { seconds: 1000, nanoseconds: 0 }
    },
    {
      name: "Relief Model",
      simulationParams: {
        orgWeightingFactor: 2,
        worldWeightingFactor: 1,
        worldToOrgWeightingRatio: 0.75,
        runwayFloorAmount: 25000
      },
      customVariables: [{ name: "rate", value: 0.08 }],
      updateTime: { seconds: 2000, nanoseconds: 0 }
    }
  );
  assert.equal(modelDiff.hasMeaningfulChanges, true);
  assert.deepEqual(modelDiff.diff.changedFields, [
    "customVariables",
    "simulationParams.orgWeightingFactor",
    "simulationParams.runwayFloorAmount",
    "simulationParams.worldToOrgWeightingRatio"
  ]);
  assert.equal(
    modelDiff.diff.changes.find((c) => c.path === "simulationParams.orgWeightingFactor")?.before,
    1
  );
  assert.equal(
    modelDiff.diff.changes.find((c) => c.path === "simulationParams.orgWeightingFactor")?.after,
    2
  );

  // Timestamp-only write produces zero meaningful changes
  const noopDiff = computeStructuredDiff(
    { name: "Main", updateTime: { seconds: 100, nanoseconds: 0 } },
    { name: "Main", updateTime: { seconds: 200, nanoseconds: 0 } }
  );
  assert.equal(noopDiff.hasMeaningfulChanges, false);
  assert.equal(noopDiff.diff.changes.length, 0);

  // Redaction + bounded oversized strings/arrays
  const largeArray = Array.from({ length: 80 }, (_, i) => i);
  const longText = "x".repeat(700);
  const sanitized = sanitizeAuditValue({
    apiKey: "sk-secret-value",
    inviteTokenHash: "deadbeef",
    sealedKey: "cipher",
    notes: longText,
    items: largeArray
  });
  assert.equal(sanitized.truncated, true);
  const rec = sanitized.value as Record<string, unknown>;
  assert.equal(rec.apiKey, "[REDACTED]");
  assert.equal(rec.inviteTokenHash, "[REDACTED]");
  assert.equal(rec.sealedKey, "[REDACTED]");
  assert.ok(String(rec.notes).endsWith("...[TRUNCATED]"));
  assert.equal((rec.items as { __truncated: boolean; length: number }).__truncated, true);
  assert.equal((rec.items as { length: number }).length, 80);
});

test("todo565: recordAuditEvent and Eventarc handlers are idempotent on replay and route org vs personal models", async () => {
  const { db, docs } = createAuditTestDb({
    "orgs/org-1": { name: "Tzu Chi", users: ["admin-1", "editor-1"], superAdmins: ["admin-1"] },
    "models/model-org": { name: "Org Model", orgId: "org-1" },
    "models/model-personal": { name: "Personal Model", orgId: null }
  });

  // 1. Model create in org
  const createRes = await handleModelDocumentWrite(db, {
    eventId: "ev-model-create-1",
    modelId: "model-org",
    beforeData: null,
    afterData: {
      name: "Org Model",
      orgId: "org-1",
      createdBy: "editor-1",
      simulationParams: { orgWeightingFactor: 1 }
    },
    authId: "editor-1",
    authType: "firebase_user",
    timestamp: "2026-12-02T03:00:00.000Z"
  });
  assert.equal(createRes.audited, true);
  assert.equal(createRes.deduplicated, false);

  // Replay exact same Eventarc eventId -> deduplicated, head stays at sequence 1
  const replayRes = await handleModelDocumentWrite(db, {
    eventId: "ev-model-create-1",
    modelId: "model-org",
    beforeData: null,
    afterData: {
      name: "Org Model",
      orgId: "org-1",
      createdBy: "editor-1",
      simulationParams: { orgWeightingFactor: 1 }
    },
    authId: "editor-1",
    authType: "firebase_user",
    timestamp: "2026-12-02T03:00:00.000Z"
  });
  assert.equal(replayRes.audited, true);
  assert.equal(replayRes.deduplicated, true);
  assert.equal((docs.get("orgs/org-1/auditChain/head") as unknown as AuditChainHead).lastSequence, 1);

  // 2. Factor weight update in org model routes into the SAME org chain (sequence 2)
  const factorRes = await handleModelNodeDocumentWrite(db, {
    eventId: "ev-node-update-1",
    modelId: "model-org",
    nodeId: "node-cost",
    beforeData: { name: "Hourly Cost", symbol: "cost", symbolFormula: "10", sysFormula: "10" },
    afterData: {
      name: "Hourly Cost",
      symbol: "cost",
      symbolFormula: "18",
      sysFormula: "18",
      updatedBy: "editor-1"
    },
    timestamp: "2026-12-02T03:05:00.000Z"
  });
  assert.equal(factorRes.audited, true);
  assert.equal(factorRes.deduplicated, false);

  // Timestamp-only node touch is suppressed
  const noopFactorRes = await handleModelNodeDocumentWrite(db, {
    eventId: "ev-node-noop",
    modelId: "model-org",
    nodeId: "node-cost",
    beforeData: { symbolFormula: "18", updateTime: "t1" },
    afterData: { symbolFormula: "18", updateTime: "t2" }
  });
  assert.equal(noopFactorRes.audited, false);
  assert.equal(noopFactorRes.reason, "no_meaningful_changes");

  // 3. Personal model (no orgId) routes to models/{modelId}/auditLogs
  const personalRes = await handleModelNodeDocumentWrite(db, {
    eventId: "ev-personal-factor",
    modelId: "model-personal",
    nodeId: "node-p1",
    beforeData: { symbol: "p1", symbolFormula: "1" },
    afterData: null,
    authId: "owner-1",
    authType: "firebase_user",
    timestamp: "2026-12-02T03:06:00.000Z"
  });
  assert.equal(personalRes.audited, true);
  const personalEntry = docs.get(
    `models/model-personal/auditLogs/${deriveDeterministicEventId("factor_write", "ev-personal-factor")}`
  ) as unknown as AuditEventRecord;
  assert.equal(personalEntry.action, "factor.deleted");
  assert.equal(personalEntry.sequence, 1);

  // Verify actor resolution precedence
  assert.deepEqual(
    resolveTriggerActor({
      authId: "auth-uid",
      authType: "firebase_user",
      op: "update",
      afterData: { updatedBy: "doc-uid" }
    }),
    { uid: "auth-uid", authType: "firebase_user", source: "eventarc_auth" }
  );
  assert.deepEqual(
    resolveTriggerActor({
      authType: "unauthenticated",
      op: "update",
      afterData: { updatedBy: "doc-uid" }
    }),
    { uid: "doc-uid", authType: "document_field", source: "document_field" }
  );
  assert.deepEqual(resolveTriggerActor({ op: "delete", beforeData: {} }), {
    uid: "system",
    authType: "system",
    source: "system"
  });

  // Verify org audit chain integrity
  const orgEntries = readOrgAuditEntries(docs, "org-1");
  assert.equal(orgEntries.length, 2);
  assert.equal(orgEntries[1].actor.uid, "editor-1");
  assert.equal(orgEntries[1].actor.source, "document_field");
  assert.equal(orgEntries[1].resource.symbol, "cost");
  const head = docs.get("orgs/org-1/auditChain/head") as unknown as AuditChainHead;
  assert.deepEqual(verifyAuditChain(orgEntries, { expectedHead: head }), {
    valid: true,
    checkedCount: 2
  });
});

test("todo565: role & membership transitions atomically record audit events and roll back cleanly on failure", async () => {
  const { db, docs } = createAuditTestDb({
    "orgs/org-gov": {
      name: "Governance Org",
      users: ["admin-1", "editor-1"],
      superAdmins: ["admin-1"],
      roles: { "admin-1": "admin", "editor-1": "editor" },
      seatLimit: 10
    },
    "orgs/org-gov/members/admin-1": { email: "admin1@tzuchi.org.tw", role: "admin" },
    "orgs/org-gov/members/editor-1": { email: "editor1@tzuchi.org.tw", role: "editor" },
    "models/m-gov": {
      name: "Strategic Model",
      orgId: "org-gov",
      owners: { users: ["admin-1"] },
      editors: { users: ["admin-1", "editor-1"] },
      viewers: { org: ["org-gov"], users: [], emails: [] }
    }
  });

  // 1. Invite member
  const invRes = await executeCreateInvitation(db, {
    uid: "admin-1",
    callerEmail: "admin1@tzuchi.org.tw",
    orgId: "org-gov",
    email: "new.proposer@tzuchi.org.tw",
    role: "proposer",
    locale: "en-us"
  });

  // 2. Accept invitation
  await executeAcceptInvitation(db, {
    uid: "prop-1",
    email: "new.proposer@tzuchi.org.tw",
    emailVerified: true,
    displayName: "Proposer",
    orgId: "org-gov",
    invitationId: invRes.invitationId
  });

  // 3. Rejected transition (non-admin tries to promote self) -> MUST NOT write audit entry
  await assert.rejects(
    () =>
      executeSetMemberRole(db, {
        uid: "prop-1",
        orgId: "org-gov",
        memberId: "prop-1",
        role: "admin"
      }),
    (err: unknown) => err instanceof HttpsError && err.code === "permission-denied"
  );
  assert.equal(readOrgAuditEntries(docs, "org-gov").length, 2);

  // 4. Rejected last-admin demotion -> MUST NOT write audit entry
  await assert.rejects(
    () =>
      executeSetMemberRole(db, {
        uid: "admin-1",
        orgId: "org-gov",
        memberId: "admin-1",
        role: "viewer"
      }),
    (err: unknown) => err instanceof HttpsError && err.code === "failed-precondition"
  );
  assert.equal(readOrgAuditEntries(docs, "org-gov").length, 2);

  // 5. Admin assigns AI managers
  await executeSetAiManagers(db, {
    actorUid: "admin-1",
    orgId: "org-gov",
    managers: ["editor-1", "prop-1"] // prop-1 lacks editModels so filtered out
  });

  // 6. Admin promotes prop-1 -> editor
  await executeSetMemberRole(db, {
    uid: "admin-1",
    orgId: "org-gov",
    memberId: "prop-1",
    role: "editor"
  });

  // 7. Admin removes prop-1
  await executeRemoveMember(db, {
    uid: "admin-1",
    orgId: "org-gov",
    memberId: "prop-1"
  });

  // 8. Sole admin deletes own account -> admin role auto-transferred to editor-1
  const disaffRes = await executeDisaffiliateMemberFromOrg(db, "org-gov", "admin-1");
  assert.equal(disaffRes.transferredAdminTo, "editor-1");

  const entries = readOrgAuditEntries(docs, "org-gov");
  assert.deepEqual(
    entries.map((e) => e.action),
    [
      "member.invited",
      "member.joined",
      "role.ai_managers_updated",
      "role.changed",
      "member.removed",
      "role.admin_transferred"
    ]
  );

  // Invite diff must never contain raw email or token
  assert.equal(JSON.stringify(entries[0].diff).includes("new.proposer@tzuchi.org.tw"), false);
  assert.equal(entries[3].diff.before?.role, "proposer");
  assert.equal(entries[3].diff.after?.role, "editor");
  assert.equal(entries[5].diff.after?.role, "admin");
  assert.equal(entries[5].resource.id, "editor-1");

  const head = docs.get("orgs/org-gov/auditChain/head") as unknown as AuditChainHead;
  assert.deepEqual(verifyAuditChain(entries, { expectedHead: head }), {
    valid: true,
    checkedCount: 6
  });
});

test("todo565: executeListAuditLogs and executeVerifyOrgAuditChain enforce admin RBAC, pagination, filtering, and tamper detection", async () => {
  const { db, docs } = createAuditTestDb({
    "orgs/org-read": {
      name: "Audit Read Org",
      users: ["admin-1", "editor-1", "viewer-1"],
      superAdmins: ["admin-1"],
      roles: { "admin-1": "admin", "editor-1": "editor", "viewer-1": "viewer" }
    }
  });

  for (let i = 1; i <= 4; i++) {
    await recordAuditEvent(
      db,
      { kind: "org", orgId: "org-read" },
      {
        eventId: `evt_read_${i}`,
        timestamp: `2026-12-02T04:0${i}:00.000Z`,
        orgId: "org-read",
        category: i % 2 === 0 ? "role_transition" : "factor_revision",
        action: i % 2 === 0 ? "role.changed" : "factor.updated",
        actor: { uid: "admin-1", authType: "firebase_user", source: "callable_auth" },
        resource: {
          type: i % 2 === 0 ? "org_member" : "factor",
          id: i % 2 === 0 ? "editor-1" : "node-1",
          modelId: i % 2 === 0 ? null : "model-1",
          symbol: null,
          name: null
        },
        diff: computeStructuredDiff({ v: i - 1 }, { v: i }).diff
      }
    );
  }

  // Non-admins rejected
  for (const uid of ["editor-1", "viewer-1", "stranger-1"]) {
    await assert.rejects(
      () => executeListAuditLogs(db, { actorUid: uid, orgId: "org-read" }),
      (err: unknown) => err instanceof HttpsError && err.code === "permission-denied"
    );
    await assert.rejects(
      () => executeVerifyOrgAuditChain(db, { actorUid: uid, orgId: "org-read" }),
      (err: unknown) => err instanceof HttpsError && err.code === "permission-denied"
    );
  }

  // Admin paginates newest-first with limit=2
  const page1 = await executeListAuditLogs(db, { actorUid: "admin-1", orgId: "org-read", limit: 2 });
  assert.deepEqual(
    page1.entries.map((e) => e.sequence),
    [4, 3]
  );
  assert.equal(page1.nextCursorSequence, 3);

  const page2 = await executeListAuditLogs(db, {
    actorUid: "admin-1",
    orgId: "org-read",
    limit: 2,
    startAfterSequence: page1.nextCursorSequence
  });
  assert.deepEqual(
    page2.entries.map((e) => e.sequence),
    [2, 1]
  );

  const filtered = await executeListAuditLogs(db, {
    actorUid: "admin-1",
    orgId: "org-read",
    category: "factor_revision"
  });
  assert.deepEqual(
    filtered.entries.map((e) => e.sequence),
    [3, 1]
  );

  // Verify intact chain
  const verifyOk = await executeVerifyOrgAuditChain(db, { actorUid: "admin-1", orgId: "org-read" });
  assert.equal(verifyOk.valid, true);
  assert.equal(verifyOk.checkedCount, 4);

  // Tamper stored entry and confirm verify detects it
  const tampered = docs.get("orgs/org-read/auditLogs/evt_read_2")!;
  (tampered.diff as { changes: Array<{ after: unknown }> }).changes[0].after = 9999;
  const verifyBroken = await executeVerifyOrgAuditChain(db, { actorUid: "admin-1", orgId: "org-read" });
  assert.equal(verifyBroken.valid, false);
  assert.equal(verifyBroken.reason, "entry_hash_mismatch");
  assert.equal(verifyBroken.firstBrokenSequence, 2);
});

test("todo565: immutableAuditLog feature flag defaults enabled and gates audit writes cleanly when disabled", async () => {
  assert.equal(isFeatureEnabled(IMMUTABLE_AUDIT_LOG_FLAG, { orgId: "org-1" }), true);

  initFeatureFlags({
    flags: {
      immutableAuditLog: { enabled: false, default: false }
    }
  });
  assert.equal(isFeatureEnabled(IMMUTABLE_AUDIT_LOG_FLAG, { orgId: "org-1" }), false);

  const { db, docs } = createAuditTestDb({
    "orgs/org-flag": {
      name: "Flag Org",
      users: ["admin-1", "editor-1"],
      superAdmins: ["admin-1"],
      roles: { "admin-1": "admin", "editor-1": "editor" }
    },
    "orgs/org-flag/members/editor-1": { role: "editor" }
  });

  // Role transition succeeds without writing audit log when flag is off
  const res = await executeSetMemberRole(db, {
    uid: "admin-1",
    orgId: "org-flag",
    memberId: "editor-1",
    role: "viewer"
  });
  assert.equal(res.nextRole, "viewer");
  assert.equal(readOrgAuditEntries(docs, "org-flag").length, 0);

  // Model trigger skips cleanly when flag is off
  const triggerRes = await handleModelDocumentWrite(db, {
    eventId: "ev-flag-off",
    modelId: "m-flag",
    beforeData: null,
    afterData: { orgId: "org-flag", name: "Flag Model" }
  });
  assert.equal(triggerRes.audited, false);
  assert.equal(triggerRes.skipped, true);

  // Direct computeAuditEntryHash sanity check
  const sample = planNextAuditEntry(null, {
    eventId: "evt_hash_check",
    timestamp: "2026-12-02T00:00:00.000Z",
    orgId: "org-1",
    category: "model_revision",
    action: "model.created",
    actor: { uid: "u1", authType: "firebase_user", source: "callable_auth" },
    resource: { type: "model", id: "m1", modelId: "m1", symbol: null, name: "M1" },
    diff: computeStructuredDiff(null, { name: "M1" }).diff
  });
  assert.equal(computeAuditEntryHash(sample.record), sample.record.entryHash);
});

function loadFunctionsManifestEndpoints(flagValue?: string): {
  endpointNames: string[];
  eventTriggerEndpoints: string[];
  auditModelRevisionEventType: string | null;
  auditModelNodeRevisionEventType: string | null;
} {
  const functionsDir = path.resolve(__dirname, "../..");
  const env = { ...process.env };
  if (flagValue === undefined) {
    delete env.ENABLE_EVENTARC_AUDIT_TRIGGERS;
  } else {
    env.ENABLE_EVENTARC_AUDIT_TRIGGERS = flagValue;
  }
  const loaderPath = path.join(
    functionsDir,
    "node_modules",
    "firebase-functions",
    "lib",
    "runtime",
    "loader.js"
  );
  const script = [
    "const loader = require(process.argv[2]);",
    "loader.loadStack(process.argv[1]).then((stack) => {",
    "  const endpoints = stack.endpoints || {};",
    "  const endpointNames = Object.keys(endpoints).sort();",
    "  const eventTriggerEndpoints = endpointNames.filter((k) => Boolean(endpoints[k] && endpoints[k].eventTrigger));",
    "  const auditModelRevisionEventType = endpoints.auditModelRevision?.eventTrigger?.eventType ?? null;",
    "  const auditModelNodeRevisionEventType = endpoints.auditModelNodeRevision?.eventTrigger?.eventType ?? null;",
    "  process.stdout.write(JSON.stringify({ endpointNames, eventTriggerEndpoints, auditModelRevisionEventType, auditModelNodeRevisionEventType }));",
    "}).catch((err) => { console.error(err); process.exit(1); });"
  ].join(" ");
  const out = execFileSync(process.execPath, ["-e", script, functionsDir, loaderPath], {
    cwd: functionsDir,
    env,
    encoding: "utf8"
  });
  return JSON.parse(out) as {
    endpointNames: string[];
    eventTriggerEndpoints: string[];
    auditModelRevisionEventType: string | null;
    auditModelNodeRevisionEventType: string | null;
  };
}

test("todo580: isEventarcAuditTriggersEnabled only enables when ENABLE_EVENTARC_AUDIT_TRIGGERS === 'true'", () => {
  assert.equal(isEventarcAuditTriggersEnabled({}), false);
  assert.equal(isEventarcAuditTriggersEnabled({ ENABLE_EVENTARC_AUDIT_TRIGGERS: "false" }), false);
  assert.equal(isEventarcAuditTriggersEnabled({ ENABLE_EVENTARC_AUDIT_TRIGGERS: "1" }), false);
  assert.equal(isEventarcAuditTriggersEnabled({ ENABLE_EVENTARC_AUDIT_TRIGGERS: "TRUE" }), false);
  assert.equal(isEventarcAuditTriggersEnabled({ ENABLE_EVENTARC_AUDIT_TRIGGERS: "true" }), true);
});

test("todo580: functions manifest omits Eventarc Firestore audit triggers by default and exposes zero eventTrigger endpoints", () => {
  for (const flagValue of [undefined, "false"]) {
    const manifest = loadFunctionsManifestEndpoints(flagValue);
    assert.equal(manifest.endpointNames.includes("auditModelRevision"), false);
    assert.equal(manifest.endpointNames.includes("auditModelNodeRevision"), false);
    assert.deepEqual(manifest.eventTriggerEndpoints, []);
    assert.equal(manifest.auditModelRevisionEventType, null);
    assert.equal(manifest.auditModelNodeRevisionEventType, null);
    assert.equal(manifest.endpointNames.includes("listOrgAuditLogs"), true);
    assert.equal(manifest.endpointNames.includes("verifyOrgAuditChain"), true);
  }
});

test("todo580: functions manifest registers auditModelRevision and auditModelNodeRevision when ENABLE_EVENTARC_AUDIT_TRIGGERS=true", () => {
  const manifest = loadFunctionsManifestEndpoints("true");
  assert.equal(manifest.endpointNames.includes("auditModelRevision"), true);
  assert.equal(manifest.endpointNames.includes("auditModelNodeRevision"), true);
  assert.equal(
    manifest.auditModelRevisionEventType,
    "google.cloud.firestore.document.v1.written.withAuthContext"
  );
  assert.equal(
    manifest.auditModelNodeRevisionEventType,
    "google.cloud.firestore.document.v1.written.withAuthContext"
  );
});
