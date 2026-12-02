// An organization's AI provider settings.
//
// Data:
//   orgAiSettings/{orgId}  provider, model, baseUrl, keyLast4, managers[],
//                          updatedBy, updateTime. Members can read it; only
//                          these functions write it.
//   orgSecrets/{orgId}     sealedKey. No browser can read or write it.
//
// Who may change the settings: the organization's admins (superAdmins) and
// any members an admin names as AI settings managers.

import { randomUUID } from "node:crypto";
import { guardCallable } from "../idempotency";
import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { getFirestore, FieldValue, Firestore } from "firebase-admin/firestore";
import { aiKeyEncryptionKey, seal, open } from "./keyBox";
import { mayUseOwnKey, withinByoLimit, FREE_TIER_KEY_REFUSAL, BYO_MONTHLY_CALL_LIMIT } from "./keyPolicy";
import { adapterFor, isAllowedEndpoint, ProviderId, ProviderReplyError, ProviderSettings } from "./providers";
import { getTraceId, withCorrelation } from "../utils/logger";
import { isFeatureEnabled } from "../utils/featureFlags";
import { hasOrgCapability } from "../rbac";
import {
  IMMUTABLE_AUDIT_LOG_FLAG,
  PreparedAuditSlot,
  commitAuditWriteInTransaction,
  computeStructuredDiff,
  deriveDeterministicEventId,
  prepareAuditWriteInTransaction
} from "../audit/auditLog";

const PROVIDERS: ProviderId[] = ["anthropic", "openai-compatible"];

function requireAuth(request: CallableRequest) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Please sign in.");
  return request.auth;
}

function requireString(value: unknown, name: string, max = 500): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) {
    throw new HttpsError("invalid-argument", `${name} is required.`);
  }
  return value.trim();
}

async function loadOrg(orgId: string, db: Firestore = getFirestore()) {
  const org = await db.doc(`orgs/${orgId}`).get();
  if (!org.exists) throw new HttpsError("not-found", "Organization not found.");
  return org.data() as {
    users?: string[];
    superAdmins?: string[];
    roles?: Record<string, string>;
    subscriptionTier?: string;
    verifiedStatus?: string;
  };
}

export async function canManageAi(
  orgId: string,
  uid: string,
  db: Firestore = getFirestore()
): Promise<boolean> {
  const org = await loadOrg(orgId, db);
  if (hasOrgCapability(org, uid, "manageAiSettings")) return true;
  const settings = await db.doc(`orgAiSettings/${orgId}`).get();
  const managers: string[] = settings.get("managers") || [];
  return managers.includes(uid) && hasOrgCapability(org, uid, "editModels");
}

/** Forget the organization's provider and stored key. */
export async function disconnectProvider(
  orgId: string,
  by: string,
  db: Firestore = getFirestore()
): Promise<void> {
  const batch = db.batch();
  batch.delete(db.doc(`orgSecrets/${orgId}`));
  batch.set(
    db.doc(`orgAiSettings/${orgId}`),
    {
      provider: FieldValue.delete(),
      model: FieldValue.delete(),
      baseUrl: FieldValue.delete(),
      keyLast4: FieldValue.delete(),
      updatedBy: by,
      updateTime: FieldValue.serverTimestamp()
    },
    { merge: true }
  );
  await batch.commit();
}

/**
 * Count one call on the organization's own key against its monthly limit.
 * Each call reads the whole node collection, so the count is per organization.
 */
export async function consumeByoCall(
  orgId: string,
  yearMonth: string,
  db: Firestore = getFirestore()
): Promise<void> {
  const ref = db.doc(`orgByoUsage/${orgId}`);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const used = (snap.get(`calls.${yearMonth}`) as number) || 0;
    if (!withinByoLimit(used)) {
      throw new HttpsError(
        "resource-exhausted",
        `This organization has reached its limit of ${BYO_MONTHLY_CALL_LIMIT} AI calls this month on its own key.`,
        { reason: "byo-rate-limit" }
      );
    }
    tx.set(ref, { calls: { [yearMonth]: used + 1 } }, { merge: true });
  });
}

// The organization's provider settings and decrypted key, for server use.
// An organization that no longer holds the key right (it dropped to the free
// tier) has its stored key disconnected here and gets null: the key path is
// closed on the next call.
export async function loadProvider(
  orgId: string,
  db: Firestore = getFirestore()
): Promise<{ settings: ProviderSettings; apiKey: string } | null> {
  const [settings, secret] = await Promise.all([
    db.doc(`orgAiSettings/${orgId}`).get(),
    db.doc(`orgSecrets/${orgId}`).get()
  ]);
  if (!settings.exists || !secret.exists || !settings.get("provider")) return null;
  const org = await loadOrg(orgId, db);
  if (!mayUseOwnKey(org)) {
    await disconnectProvider(orgId, "system:tier-downgrade", db);
    return null;
  }
  return {
    settings: {
      provider: settings.get("provider"),
      model: settings.get("model"),
      baseUrl: settings.get("baseUrl") || undefined
    },
    apiKey: open(secret.get("sealedKey"), aiKeyEncryptionKey.value())
  };
}

function providerMessage(error: unknown): HttpsError {
  if (error instanceof ProviderReplyError) {
    return new HttpsError("failed-precondition", error.message, { reason: error.reason });
  }
  return new HttpsError("internal", "Couldn't check the connection.");
}

/** Connect or change the organization's AI provider. Tests it first. */
export const setAiSettings = onCall(
  { secrets: [aiKeyEncryptionKey] },
  withCorrelation("setAiSettings", guardCallable("setAiSettings", (request) =>
    setAiSettingsHandler(request)
  ))
);

export async function setAiSettingsHandler(request: CallableRequest, db: Firestore = getFirestore()) {
  const auth = requireAuth(request);
  const orgId = requireString(request.data?.orgId, "orgId");
  if (!(await canManageAi(orgId, auth.uid, db))) {
    throw new HttpsError("permission-denied", "Only admins and AI settings managers can do this.");
  }
  const org = await loadOrg(orgId, db);
  if (!mayUseOwnKey(org)) {
    throw new HttpsError("failed-precondition", FREE_TIER_KEY_REFUSAL, { reason: "free-tier-key" });
  }
  const provider = request.data?.provider as ProviderId;
  if (!PROVIDERS.includes(provider)) throw new HttpsError("invalid-argument", "Unknown provider.");
  const model = requireString(request.data?.model, "model", 200);
  const baseUrl =
    provider == "openai-compatible" ? requireString(request.data?.baseUrl, "baseUrl", 500) : "";
  if (baseUrl && !isAllowedEndpoint(baseUrl)) {
    throw new HttpsError("invalid-argument", "The endpoint must be an https:// address.");
  }

  // A new key replaces the stored one; without one, keep the stored key.
  let apiKey: string | undefined =
    typeof request.data?.apiKey == "string" && request.data.apiKey.trim()
      ? request.data.apiKey.trim()
      : undefined;
  if (!apiKey) {
    const existing = await loadProvider(orgId, db);
    if (!existing) throw new HttpsError("invalid-argument", "An API key is required.");
    apiKey = existing.apiKey;
  }
  if (apiKey.length > 1000) throw new HttpsError("invalid-argument", "That API key is too long.");

  try {
    await adapterFor({ provider, model, baseUrl }, apiKey).test();
  } catch (error) {
    throw providerMessage(error);
  }

  const batch = db.batch();
  batch.set(db.doc(`orgSecrets/${orgId}`), {
    sealedKey: seal(apiKey, aiKeyEncryptionKey.value())
  });
  batch.set(
    db.doc(`orgAiSettings/${orgId}`),
    {
      provider,
      model,
      baseUrl,
      keyLast4: apiKey.slice(-4),
      updatedBy: auth.uid,
      updateTime: FieldValue.serverTimestamp()
    },
    { merge: true }
  );
  await batch.commit();
  return { ok: true };
}

/** Turn AI off for the organization: forget the provider and key. */
export const disconnectAi = onCall(withCorrelation("disconnectAi", guardCallable("disconnectAi", async (request) => {
  const auth = requireAuth(request);
  const orgId = requireString(request.data?.orgId, "orgId");
  if (!(await canManageAi(orgId, auth.uid))) {
    throw new HttpsError("permission-denied", "Only admins and AI settings managers can do this.");
  }
  const db = getFirestore();
  const batch = db.batch();
  batch.delete(db.doc(`orgSecrets/${orgId}`));
  // Keep the list of managers; clear the provider.
  batch.set(
    db.doc(`orgAiSettings/${orgId}`),
    {
      provider: FieldValue.delete(),
      model: FieldValue.delete(),
      baseUrl: FieldValue.delete(),
      keyLast4: FieldValue.delete(),
      updatedBy: auth.uid,
      updateTime: FieldValue.serverTimestamp()
    },
    { merge: true }
  );
  await batch.commit();
  return { ok: true };
})));

export async function executeSetAiManagers(
  db: Firestore,
  input: { actorUid: string; orgId: string; managers: unknown; auditEventId?: string }
): Promise<{ managers: string[] }> {
  if (!Array.isArray(input.managers) || input.managers.some((m) => typeof m !== "string")) {
    throw new HttpsError("invalid-argument", "managers must be a list of members.");
  }

  const orgRef = db.doc(`orgs/${input.orgId}`);
  const settingsRef = db.doc(`orgAiSettings/${input.orgId}`);
  const auditEnabled = isFeatureEnabled(IMMUTABLE_AUDIT_LOG_FLAG, {
    orgId: input.orgId,
    userId: input.actorUid
  });
  const auditEventId =
    input.auditEventId ||
    deriveDeterministicEventId("ai_managers_updated", `${input.orgId}:${getTraceId() || randomUUID()}`);

  let valid: string[] = [];
  await db.runTransaction(async (tx) => {
    const [orgSnap, settingsSnap] = await Promise.all([tx.get(orgRef), tx.get(settingsRef)]);
    if (!orgSnap.exists) {
      throw new HttpsError("not-found", "Organization not found.");
    }
    const orgData = orgSnap.data() as { users?: string[]; superAdmins?: string[]; roles?: Record<string, string> };
    if (!hasOrgCapability(orgData, input.actorUid, "manageAiSettings")) {
      throw new HttpsError("permission-denied", "Only admins can do this.");
    }

    const members = new Set(orgData.users || []);
    valid = [...new Set(input.managers as string[])].filter(
      (m) => members.has(m) && hasOrgCapability(orgData, m, "editModels")
    );

    const prevManagers = Array.isArray(settingsSnap.exists ? settingsSnap.get("managers") : undefined)
      ? (settingsSnap.get("managers") as string[])
      : [];
    const { hasMeaningfulChanges, diff } = computeStructuredDiff(
      { managers: prevManagers },
      { managers: valid }
    );

    const auditSlot: PreparedAuditSlot | null =
      auditEnabled && hasMeaningfulChanges
        ? await prepareAuditWriteInTransaction(tx, db, { kind: "org", orgId: input.orgId }, auditEventId)
        : null;

    tx.set(
      settingsRef,
      { managers: valid, updatedBy: input.actorUid, updateTime: FieldValue.serverTimestamp() },
      { merge: true }
    );

    if (auditSlot) {
      commitAuditWriteInTransaction(tx, auditSlot, {
        orgId: input.orgId,
        category: "role_transition",
        action: "role.ai_managers_updated",
        actor: { uid: input.actorUid, authType: "firebase_user", source: "callable_auth" },
        resource: {
          type: "org_ai_settings",
          id: input.orgId,
          modelId: null,
          symbol: null,
          name: null
        },
        diff,
        metadata: {
          traceId: getTraceId() ?? null,
          triggerEventId: null,
          modelAccessAction: null,
          reason: null
        }
      });
    }
  });

  return { managers: valid };
}

/** Admins choose which members may also change the AI settings. */
export const setAiManagers = onCall(withCorrelation("setAiManagers", guardCallable("setAiManagers", async (request) => {
  const auth = requireAuth(request);
  const orgId = requireString(request.data?.orgId, "orgId");
  return executeSetAiManagers(getFirestore(), {
    actorUid: auth.uid,
    orgId,
    managers: request.data?.managers
  });
})));
