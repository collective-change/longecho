// Cloud Functions v2 Firestore triggers capturing immutable audit events for
// model and factor (node) revisions, including direct client-SDK writes.

import { Firestore, getFirestore } from "firebase-admin/firestore";
import { onDocumentWrittenWithAuthContext } from "firebase-functions/v2/firestore";
import { getTraceId, logger, runWithContext } from "../utils/logger";
import {
  AuditActor,
  AuditScope,
  computeStructuredDiff,
  deriveDeterministicEventId,
  recordAuditEvent
} from "./auditLog";

export const AUDIT_TRIGGER_REGION = process.env.AUDIT_TRIGGER_REGION ?? "us-central1";
export const EVENTARC_AUDIT_TRIGGERS_FLAG_ENV = "ENABLE_EVENTARC_AUDIT_TRIGGERS";

/**
 * Eventarc Firestore triggers (`onDocumentWrittenWithAuthContext`) require
 * project-owner IAM bindings (`roles/iam.serviceAccountTokenCreator` for
 * pubsub SA, plus `roles/run.invoker` and `roles/eventarc.eventReceiver` for
 * the default compute SA). Gate registration behind an explicit opt-in env
 * var so least-privilege CI deploys succeed until those IAM bindings are
 * provisioned. Callable audit logs (`listOrgAuditLogs`, `verifyOrgAuditChain`,
 * and server-side role/membership hooks) remain deployed regardless.
 */
export function isEventarcAuditTriggersEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env[EVENTARC_AUDIT_TRIGGERS_FLAG_ENV] === "true";
}

export type RevisionOp = "create" | "update" | "delete";

const REVISION_ACTION_SUFFIX: Readonly<Record<RevisionOp, "created" | "updated" | "deleted">> = {
  create: "created",
  update: "updated",
  delete: "deleted"
};

export interface ResolveTriggerActorParams {
  authId?: string;
  authType?: string;
  op: RevisionOp;
  beforeData?: Record<string, unknown> | null;
  afterData?: Record<string, unknown> | null;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Deterministic actor resolution for Eventarc Firestore triggers:
 *  1. Verified Eventarc authId (when authenticated principal is present)
 *  2. Document provenance fields (`createdBy` / `updatedBy` / `revokedBy`)
 *  3. `"system"` fallback for background/Admin SDK mutations without auth context
 */
export function resolveTriggerActor(params: ResolveTriggerActorParams): AuditActor {
  const authId = readNonEmptyString(params.authId);
  const authType = readNonEmptyString(params.authType) ?? "unknown";

  if (authId && authId !== "unknown" && authType !== "unauthenticated") {
    return {
      uid: authId,
      authType,
      source: "eventarc_auth"
    };
  }

  let docUid: string | null;
  if (params.op === "create") {
    docUid = readNonEmptyString(params.afterData?.createdBy) ?? readNonEmptyString(params.afterData?.updatedBy);
  } else if (params.op === "update") {
    docUid =
      readNonEmptyString(params.afterData?.updatedBy) ??
      readNonEmptyString(params.afterData?.revokedBy) ??
      readNonEmptyString(params.afterData?.createdBy);
  } else {
    docUid =
      readNonEmptyString(params.beforeData?.revokedBy) ??
      readNonEmptyString(params.beforeData?.updatedBy) ??
      readNonEmptyString(params.beforeData?.createdBy);
  }

  if (docUid) {
    return {
      uid: docUid,
      authType: "document_field",
      source: "document_field"
    };
  }

  return {
    uid: "system",
    authType: params.authType ? authType : "system",
    source: "system"
  };
}

function determineRevisionOp(
  beforeData: Record<string, unknown> | null | undefined,
  afterData: Record<string, unknown> | null | undefined
): RevisionOp | null {
  const hasBefore = Boolean(beforeData && typeof beforeData === "object");
  const hasAfter = Boolean(afterData && typeof afterData === "object");
  if (!hasBefore && !hasAfter) return null;
  if (!hasBefore && hasAfter) return "create";
  if (hasBefore && !hasAfter) return "delete";
  return "update";
}

export interface ModelDocumentWriteInput {
  eventId: string;
  modelId: string;
  beforeData?: Record<string, unknown> | null;
  afterData?: Record<string, unknown> | null;
  authId?: string;
  authType?: string;
  timestamp?: string;
}

/** Pure/injectable handler for `models/{modelId}` document writes. */
export async function handleModelDocumentWrite(
  db: Firestore,
  input: ModelDocumentWriteInput
): Promise<{ audited: boolean; deduplicated?: boolean; skipped?: boolean; reason?: string; eventId?: string }> {
  const op = determineRevisionOp(input.beforeData, input.afterData);
  if (!op) {
    return { audited: false, reason: "empty_event" };
  }

  const { hasMeaningfulChanges, diff } = computeStructuredDiff(input.beforeData, input.afterData);
  if (op === "update" && !hasMeaningfulChanges) {
    return { audited: false, reason: "no_meaningful_changes" };
  }

  const orgId =
    readNonEmptyString(input.afterData?.orgId) ?? readNonEmptyString(input.beforeData?.orgId) ?? null;
  const scope: AuditScope = orgId ? { kind: "org", orgId } : { kind: "model", modelId: input.modelId };
  const actor = resolveTriggerActor({
    authId: input.authId,
    authType: input.authType,
    op,
    beforeData: input.beforeData,
    afterData: input.afterData
  });
  const modelName =
    readNonEmptyString(input.afterData?.name) ?? readNonEmptyString(input.beforeData?.name) ?? null;

  const eventId = deriveDeterministicEventId("model_write", input.eventId);
  const res = await recordAuditEvent(db, scope, {
    eventId,
    timestamp: input.timestamp,
    orgId,
    category: "model_revision",
    action: `model.${REVISION_ACTION_SUFFIX[op]}`,
    actor,
    resource: {
      type: "model",
      id: input.modelId,
      modelId: input.modelId,
      symbol: null,
      name: modelName
    },
    diff,
    metadata: {
      traceId: getTraceId() ?? input.eventId,
      triggerEventId: input.eventId,
      modelAccessAction: null,
      reason: null
    }
  });

  if (res.skipped) {
    return { audited: false, skipped: true, reason: "feature_flag_disabled" };
  }
  return {
    audited: true,
    deduplicated: res.deduplicated,
    eventId: res.record?.eventId ?? eventId
  };
}

export interface ModelNodeDocumentWriteInput {
  eventId: string;
  modelId: string;
  nodeId: string;
  beforeData?: Record<string, unknown> | null;
  afterData?: Record<string, unknown> | null;
  authId?: string;
  authType?: string;
  timestamp?: string;
}

async function resolveParentModelOrgId(db: Firestore, modelId: string): Promise<string | null> {
  try {
    const modelSnap = await db.doc(`models/${modelId}`).get();
    if (!modelSnap.exists) return null;
    return readNonEmptyString(modelSnap.data()?.orgId);
  } catch (err) {
    logger.warn("Failed to resolve parent model orgId for factor audit", { modelId }, err);
    return null;
  }
}

/** Pure/injectable handler for `models/{modelId}/nodes/{nodeId}` document writes. */
export async function handleModelNodeDocumentWrite(
  db: Firestore,
  input: ModelNodeDocumentWriteInput
): Promise<{ audited: boolean; deduplicated?: boolean; skipped?: boolean; reason?: string; eventId?: string }> {
  const op = determineRevisionOp(input.beforeData, input.afterData);
  if (!op) {
    return { audited: false, reason: "empty_event" };
  }

  const { hasMeaningfulChanges, diff } = computeStructuredDiff(input.beforeData, input.afterData);
  if (op === "update" && !hasMeaningfulChanges) {
    return { audited: false, reason: "no_meaningful_changes" };
  }

  const orgId = await resolveParentModelOrgId(db, input.modelId);
  const scope: AuditScope = orgId ? { kind: "org", orgId } : { kind: "model", modelId: input.modelId };
  const actor = resolveTriggerActor({
    authId: input.authId,
    authType: input.authType,
    op,
    beforeData: input.beforeData,
    afterData: input.afterData
  });

  const symbol =
    readNonEmptyString(input.afterData?.symbol) ?? readNonEmptyString(input.beforeData?.symbol) ?? null;
  const name =
    readNonEmptyString(input.afterData?.name) ?? readNonEmptyString(input.beforeData?.name) ?? null;

  const eventId = deriveDeterministicEventId("factor_write", input.eventId);
  const res = await recordAuditEvent(db, scope, {
    eventId,
    timestamp: input.timestamp,
    orgId,
    category: "factor_revision",
    action: `factor.${REVISION_ACTION_SUFFIX[op]}`,
    actor,
    resource: {
      type: "factor",
      id: input.nodeId,
      modelId: input.modelId,
      symbol,
      name
    },
    diff,
    metadata: {
      traceId: getTraceId() ?? input.eventId,
      triggerEventId: input.eventId,
      modelAccessAction: null,
      reason: null
    }
  });

  if (res.skipped) {
    return { audited: false, skipped: true, reason: "feature_flag_disabled" };
  }
  return {
    audited: true,
    deduplicated: res.deduplicated,
    eventId: res.record?.eventId ?? eventId
  };
}

/** Firestore trigger auditing every create/update/delete on `models/{modelId}`. */
export const auditModelRevision = isEventarcAuditTriggersEnabled()
  ? onDocumentWrittenWithAuthContext(
      { document: "models/{modelId}", region: AUDIT_TRIGGER_REGION },
      async (event) => {
        return runWithContext({ traceId: event.id, action: "auditModelRevision" }, async () => {
          const beforeData = event.data?.before?.exists
            ? (event.data.before.data() as Record<string, unknown>)
            : null;
          const afterData = event.data?.after?.exists
            ? (event.data.after.data() as Record<string, unknown>)
            : null;
          return handleModelDocumentWrite(getFirestore(), {
            eventId: event.id,
            modelId: event.params.modelId,
            beforeData,
            afterData,
            authId: event.authId,
            authType: event.authType,
            timestamp: event.time
          });
        });
      }
    )
  : undefined;

/** Firestore trigger auditing every create/update/delete on `models/{modelId}/nodes/{nodeId}`. */
export const auditModelNodeRevision = isEventarcAuditTriggersEnabled()
  ? onDocumentWrittenWithAuthContext(
      { document: "models/{modelId}/nodes/{nodeId}", region: AUDIT_TRIGGER_REGION },
      async (event) => {
        return runWithContext({ traceId: event.id, action: "auditModelNodeRevision" }, async () => {
          const beforeData = event.data?.before?.exists
            ? (event.data.before.data() as Record<string, unknown>)
            : null;
          const afterData = event.data?.after?.exists
            ? (event.data.after.data() as Record<string, unknown>)
            : null;
          return handleModelNodeDocumentWrite(getFirestore(), {
            eventId: event.id,
            modelId: event.params.modelId,
            nodeId: event.params.nodeId,
            beforeData,
            afterData,
            authId: event.authId,
            authType: event.authType,
            timestamp: event.time
          });
        });
      }
    )
  : undefined;
