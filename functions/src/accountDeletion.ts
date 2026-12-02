import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { Firestore, getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { withCorrelation, logger, getTraceId } from "./utils/logger";
import { isFeatureEnabled } from "./utils/featureFlags";
import { hasOrgCapability, reconcileOrgMembershipState } from "./rbac";
import {
  IMMUTABLE_AUDIT_LOG_FLAG,
  PreparedAuditSlot,
  commitAuditWriteInTransaction,
  computeStructuredDiff,
  deriveDeterministicEventId,
  prepareAuditWriteInTransaction
} from "./audit/auditLog";

function requireAuth(request: CallableRequest) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Please sign in.");
  }
  return request.auth;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new HttpsError("invalid-argument", `${name} is required.`);
  }
  return value.trim();
}

/**
 * Deletes all documents in a specified Firestore collection/subcollection path.
 */
export async function deleteCollectionDocs(
  db: FirebaseFirestore.Firestore,
  collectionPath: string
): Promise<number> {
  const snap = await db.collection(collectionPath).get();
  if (snap.empty) return 0;

  const batch = db.batch();
  snap.docs.forEach((doc) => batch.delete(doc.ref));
  await batch.commit();
  return snap.size;
}

/**
 * Handles model deletion for an organization.
 *
 * Grounded in Decision M-6 / M-8 ("Revocation != erasure"):
 * - Publicly published models (isPublic === true) are retained with a dated tombstone/archived marker
 *   so counterparty citations and public register integrity remain intact.
 * - Private models and all private subcollections (nodes, snapshots, aiDrafts) are completely deleted.
 */
export async function handleOrgModelsDeletion(
  db: FirebaseFirestore.Firestore,
  orgId: string,
  deletedByUid: string
): Promise<{ retainedPublicCount: number; deletedPrivateCount: number }> {
  const modelsSnap = await db.collection("models").where("orgId", "==", orgId).get();
  let retainedPublicCount = 0;
  let deletedPrivateCount = 0;

  for (const modelDoc of modelsSnap.docs) {
    const data = modelDoc.data();
    if (data.isPublic === true) {
      // Retain published model with dated revocation notice
      await modelDoc.ref.update({
        isArchived: true,
        revokedAt: new Date().toISOString(),
        revokedBy: deletedByUid,
        archivedReason: "Organization deleted"
      });
      // Purge private drafts subcollection while keeping public nodes
      await deleteCollectionDocs(db, `models/${modelDoc.id}/aiDrafts`);
      retainedPublicCount++;
    } else {
      // Private model: purge all subcollections and delete document
      await deleteCollectionDocs(db, `models/${modelDoc.id}/nodes`);
      await deleteCollectionDocs(db, `models/${modelDoc.id}/snapshots`);
      await deleteCollectionDocs(db, `models/${modelDoc.id}/aiDrafts`);
      await modelDoc.ref.delete();
      deletedPrivateCount++;
    }
  }

  return { retainedPublicCount, deletedPrivateCount };
}

/**
 * Internal helper to delete an entire organization and all its associated
 * private resources while honoring register permanence for published dossiers.
 */
export async function executeOrgDeletion(
  db: FirebaseFirestore.Firestore,
  orgId: string,
  deletedByUid: string
) {
  // 1. Process and clean up models (honoring "Revocation != erasure")
  const modelStats = await handleOrgModelsDeletion(db, orgId, deletedByUid);

  // 2. Delete actions belonging to the org
  const actionsSnap = await db.collection("actions").where("orgId", "==", orgId).get();
  if (!actionsSnap.empty) {
    const batch = db.batch();
    actionsSnap.docs.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
  }

  // 2b. Delete tensions belonging to the org
  const tensionsSnap = await db.collection("tensions").where("orgId", "==", orgId).get();
  if (!tensionsSnap.empty) {
    const batch = db.batch();
    tensionsSnap.docs.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
  }

  // 3. Delete chats belonging to the org
  const chatsSnap = await db.collection("chats").where("orgId", "==", orgId).get();
  if (!chatsSnap.empty) {
    const batch = db.batch();
    chatsSnap.docs.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
  }

  // 4. Delete org subcollections (members and invitations)
  await deleteCollectionDocs(db, `orgs/${orgId}/members`);
  await deleteCollectionDocs(db, `orgs/${orgId}/invitations`);

  // 5. Delete org AI settings & secrets
  await db.doc(`orgAiSettings/${orgId}`).delete().catch(() => {});
  await db.doc(`orgSecrets/${orgId}`).delete().catch(() => {});

  // 6. Delete the organization document itself
  await db.doc(`orgs/${orgId}`).delete();

  return {
    orgId,
    ...modelStats,
    deletedActionsCount: actionsSnap.size,
    deletedChatsCount: chatsSnap.size
  };
}

/**
 * Callable Function: Delete an organization.
 * Only organization superAdmins may delete the organization.
 */
export const deleteOrganization = onCall(withCorrelation("deleteOrganization", async (request: CallableRequest) => {
  const auth = requireAuth(request);
  const orgId = requireString(request.data?.orgId, "orgId");

  const db = getFirestore();
  const orgDoc = await db.doc(`orgs/${orgId}`).get();
  if (!orgDoc.exists) {
    throw new HttpsError("not-found", "Organization not found.");
  }

  if (!hasOrgCapability(orgDoc.data(), auth.uid, "manageOrgSettings")) {
    throw new HttpsError(
      "permission-denied",
      "Only organization administrators can delete an organization."
    );
  }

  const result = await executeOrgDeletion(db, orgId, auth.uid);
  return { success: true, ...result };
}));

/**
 * Atomically disaffiliate a deleted user from a multi-member organization,
 * transferring admin ownership if they were the sole remaining admin, and
 * recording an immutable audit event in the same transaction.
 */
export async function executeDisaffiliateMemberFromOrg(
  db: Firestore,
  orgId: string,
  uid: string,
  options: { auditEventId?: string } = {}
): Promise<{ orgId: string; transferredAdminTo: string | null }> {
  const orgRef = db.doc(`orgs/${orgId}`);
  const auditEnabled = isFeatureEnabled(IMMUTABLE_AUDIT_LOG_FLAG, { orgId, userId: uid });
  const auditEventId =
    options.auditEventId || deriveDeterministicEventId("account_disaffiliated", `${orgId}:${uid}`);

  let transferredAdminTo: string | null = null;
  await db.runTransaction(async (tx) => {
    const orgSnap = await tx.get(orgRef);
    if (!orgSnap.exists) return;

    const currentState = reconcileOrgMembershipState(orgSnap.data());
    if (!currentState.users.includes(uid)) return;

    const departedRole = currentState.roles[uid] ?? "editor";
    const remainingUsers = currentState.users.filter((u) => u !== uid);
    const remainingRoles: Record<string, string> = {};
    for (const u of remainingUsers) {
      remainingRoles[u] = currentState.roles[u];
    }
    let remainingAdmins = remainingUsers.filter((u) => remainingRoles[u] === "admin");
    let promotedPrevRole: string | null = null;
    if (remainingAdmins.length === 0 && remainingUsers.length > 0) {
      transferredAdminTo = remainingUsers[0];
      promotedPrevRole = remainingRoles[transferredAdminTo] ?? "editor";
      remainingRoles[transferredAdminTo] = "admin";
      remainingAdmins = [transferredAdminTo];
    }

    const auditSlot: PreparedAuditSlot | null = auditEnabled
      ? await prepareAuditWriteInTransaction(tx, db, { kind: "org", orgId }, auditEventId)
      : null;

    tx.update(orgRef, {
      users: remainingUsers,
      roles: remainingRoles,
      superAdmins: remainingAdmins
    });
    tx.delete(orgRef.collection("members").doc(uid));
    if (transferredAdminTo) {
      tx.set(
        orgRef.collection("members").doc(transferredAdminTo),
        { role: "admin" },
        { merge: true }
      );
    }

    if (auditSlot) {
      if (transferredAdminTo) {
        const { diff } = computeStructuredDiff(
          {
            departingUid: uid,
            departingRole: departedRole,
            promotedUid: transferredAdminTo,
            role: promotedPrevRole
          },
          {
            departingUid: null,
            departingRole: null,
            promotedUid: transferredAdminTo,
            role: "admin"
          }
        );
        commitAuditWriteInTransaction(tx, auditSlot, {
          orgId,
          category: "role_transition",
          action: "role.admin_transferred",
          actor: { uid, authType: "firebase_user", source: "callable_auth" },
          resource: {
            type: "org_member",
            id: transferredAdminTo,
            modelId: null,
            symbol: null,
            name: null
          },
          diff,
          metadata: {
            traceId: getTraceId() ?? null,
            triggerEventId: null,
            modelAccessAction: "grant_editor",
            reason: "account_deleted"
          }
        });
      } else {
        const { diff } = computeStructuredDiff(
          { member: true, role: departedRole },
          { member: false, role: null }
        );
        commitAuditWriteInTransaction(tx, auditSlot, {
          orgId,
          category: "membership",
          action: "member.removed",
          actor: { uid, authType: "firebase_user", source: "callable_auth" },
          resource: {
            type: "org_member",
            id: uid,
            modelId: null,
            symbol: null,
            name: null
          },
          diff,
          metadata: {
            traceId: getTraceId() ?? null,
            triggerEventId: null,
            modelAccessAction: "revoke_all",
            reason: "account_deleted"
          }
        });
      }
    }
  });

  const orgModels = await db.collection("models").where("orgId", "==", orgId).get().catch(() => null);
  if (orgModels && !orgModels.empty) {
    for (const modelDoc of orgModels.docs) {
      const data = modelDoc.data() || {};
      const editors = Array.isArray(data.editors?.users) ? data.editors.users.filter((u: string) => u !== uid) : undefined;
      const owners = Array.isArray(data.owners?.users) ? data.owners.users.filter((u: string) => u !== uid) : undefined;
      const viewers = Array.isArray(data.viewers?.users) ? data.viewers.users.filter((u: string) => u !== uid) : undefined;
      const patch: Record<string, unknown> = {};
      if (editors) patch["editors.users"] = editors;
      if (owners) patch["owners.users"] = owners;
      if (viewers) patch["viewers.users"] = viewers;
      if (Object.keys(patch).length > 0) {
        await modelDoc.ref.update(patch).catch(() => {});
      }
    }
  }

  return { orgId, transferredAdminTo };
}

/**
 * Callable Function: Self-service deletion of a user account.
 * - Deletes or disaffiliates from all organizations.
 * - Deletes user's profile document.
 * - Deletes user from Firebase Authentication.
 */
export const deleteUserAccount = onCall(withCorrelation("deleteUserAccount", async (request: CallableRequest) => {
  const auth = requireAuth(request);
  const uid = auth.uid;

  const db = getFirestore();

  // 1. Process organizations where the user is listed in users
  const orgsSnap = await db.collection("orgs").where("users", "array-contains", uid).get();
  const deletedOrgs: string[] = [];
  const disaffiliatedOrgs: string[] = [];

  for (const orgDoc of orgsSnap.docs) {
    const orgData = orgDoc.data();
    const users: string[] = orgData.users || [];

    if (users.length <= 1) {
      // Sole member: execute complete organization deletion
      await executeOrgDeletion(db, orgDoc.id, uid);
      deletedOrgs.push(orgDoc.id);
    } else {
      // Multiple members: remove this user from membership, roles, and admin arrays
      await executeDisaffiliateMemberFromOrg(db, orgDoc.id, uid);
      disaffiliatedOrgs.push(orgDoc.id);
    }
  }

  // 2. Delete user profile document and MFA backup codes
  await db.doc(`users/${uid}`).delete().catch(() => {});
  await db.doc(`mfaBackupCodes/${uid}`).delete().catch(() => {});

  // 3. Delete user in Firebase Authentication
  try {
    await getAuth().deleteUser(uid);
  } catch (err: unknown) {
    logger.warn("Could not delete auth user record (may already be removed)", {}, err);
  }

  return {
    success: true,
    deletedUid: uid,
    deletedOrgs,
    disaffiliatedOrgs
  };
}));
