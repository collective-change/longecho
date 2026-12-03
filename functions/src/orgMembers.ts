// Organization membership: accepting invitations, removing members and
// changing roles. These run on the server so the organization's member lists
// and its models' access lists always change together.
//
// Data:
//   orgs/{orgId}                     users[], superAdmins[] (admins)
//   orgs/{orgId}/members/{uid}       email, displayName (visible to members)
//   orgs/{orgId}/invitations/{id}    email (lowercase), role, orgName,
//                                    invitedBy, invitedByName, createTime
//   models/{modelId}                 viewers.org[] names the organization;
//                                    editors.users[], owners.users[]

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { guardCallable } from "./idempotency";
import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { Firestore, getFirestore, FieldValue, Transaction } from "firebase-admin/firestore";
import { aiKeyEncryptionKey } from "./ai/keyBox";
import { sendInvitationEmail, SendEmailOptions } from "./notifications/transactionalEmail";
import { getEligibilityConfig } from "./eligibility/config";
import { FreeOrgKind, planJoinFreeOrg } from "./eligibility/groups";
import { logger, withCorrelation, getTraceId } from "./utils/logger";
import { isFeatureEnabled } from "./utils/featureFlags";
import {
  IMMUTABLE_AUDIT_LOG_FLAG,
  PreparedAuditSlot,
  commitAuditWriteInTransaction,
  computeStructuredDiff,
  deriveDeterministicEventId,
  prepareAuditWriteInTransaction
} from "./audit/auditLog";
import {
  OrgRole,
  InputOrgRole,
  hasOrgCapability,
  normalizeOrgRole,
  requireOrgRole,
  resolveOrgRole,
  planMemberJoin,
  planRoleChange,
  planMemberRemoval
} from "./rbac";

export type { OrgRole, InputOrgRole };

function requireAuth(request: CallableRequest) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Please sign in.");
  }
  return request.auth;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value === "") {
    throw new HttpsError("invalid-argument", `${name} is required.`);
  }
  return value;
}

function requireRole(value: unknown): OrgRole {
  return requireOrgRole(value);
}

async function orgModelRefs(tx: Transaction, orgId: string, db: Firestore = getFirestore()) {
  const [byOrgId, byLegacy] = await Promise.all([
    tx.get(db.collection("models").where("orgId", "==", orgId)),
    tx.get(db.collection("models").where("viewers.org", "array-contains", orgId))
  ]);
  const refs = new Map<string, FirebaseFirestore.DocumentReference>();
  for (const d of byOrgId.docs) refs.set(d.id, d.ref);
  for (const d of byLegacy.docs) refs.set(d.id, d.ref);
  return Array.from(refs.values());
}

export function checkSeatCapacity(usersCount: number, pendingInvitesCount: number, seatLimit: number): { allowed: boolean; remaining: number } {
  const effectiveLimit = seatLimit > 0 ? seatLimit : 1;
  const used = usersCount + pendingInvitesCount;
  return {
    allowed: used < effectiveLimit,
    remaining: Math.max(0, effectiveLimit - used)
  };
}

export interface AcceptInvitationInput {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName?: string;
  orgId: string;
  invitationId: string;
  auditEventId?: string;
  nowMs?: number;
}

export async function executeAcceptInvitation(
  db: Firestore,
  input: AcceptInvitationInput
): Promise<{ orgId: string; role: OrgRole }> {
  const email = input.email.toLowerCase();
  if (!input.emailVerified) {
    throw new HttpsError(
      "failed-precondition",
      "Please verify your email address before accepting invitations."
    );
  }

  const orgRef = db.doc(`orgs/${input.orgId}`);
  const invitationRef = orgRef.collection("invitations").doc(input.invitationId);
  const auditEnabled = isFeatureEnabled(IMMUTABLE_AUDIT_LOG_FLAG, {
    orgId: input.orgId,
    userId: input.uid
  });
  const auditEventId =
    input.auditEventId ||
    deriveDeterministicEventId("member_joined", `${input.orgId}:${input.invitationId}:${input.uid}`);

  let assignedRole: OrgRole = "editor";
  await db.runTransaction(async (tx) => {
    const [org, invitation] = await Promise.all([
      tx.get(orgRef),
      tx.get(invitationRef),
    ]);
    if (!org.exists || !invitation.exists) {
      throw new HttpsError("not-found", "This invitation no longer exists.");
    }
    if (isInvitationExpired(readSnapData(invitation), input.nowMs ?? Date.now())) {
      throw new HttpsError("failed-precondition", "This invitation has expired.");
    }
    if (invitation.get("email") !== email) {
      throw new HttpsError(
        "permission-denied",
        "This invitation is for a different email address."
      );
    }

    const currentUsers = (org.get("users") as string[]) || [];
    const seatLimit = Number(org.get("seatLimit")) || 1;
    if (!currentUsers.includes(input.uid) && currentUsers.length >= seatLimit) {
      throw new HttpsError(
        "failed-precondition",
        `The organization has reached its seat limit (${seatLimit}). Please ask an administrator to upgrade the workspace tier.`
      );
    }

    const modelRefs = await orgModelRefs(tx, input.orgId, db);

    // Free groups (todo337): same group domain for every member, at most the seat cap, and a person
    // holds one free org at a time (joining another releases the previous one). There is no cap
    // on how many free orgs share a domain.
    const freeTier = org.get("freeTier") as { kind?: FreeOrgKind; domain?: string } | undefined;
    let release: { orgRef: FirebaseFirestore.DocumentReference; modelRefs: FirebaseFirestore.DocumentReference[] } | null = null;
    const membershipRef = db.doc(`freeOrgMemberships/${input.uid}`);
    if (freeTier?.kind && freeTier.domain) {
      const membership = await tx.get(membershipRef);
      const plan = planJoinFreeOrg({
        uid: input.uid,
        email,
        emailVerified: true,
        org: { orgId: input.orgId, kind: freeTier.kind, domain: freeTier.domain, memberUids: currentUsers },
        currentFreeOrgId: membership.exists ? (membership.get("orgId") as string) : null,
        config: getEligibilityConfig()
      });
      if (!plan.allowed && plan.reason !== "already_member") {
        throw new HttpsError(
          "failed-precondition",
          `This free group cannot take you (${plan.reason}). You keep the individual free allowance.`,
          { reason: plan.reason, fallback: plan.fallback }
        );
      }
      if (plan.allowed && plan.releaseOrgId) {
        release = {
          orgRef: db.doc(`orgs/${plan.releaseOrgId}`),
          modelRefs: await orgModelRefs(tx, plan.releaseOrgId, db)
        };
      }
    }

    const previousRole = resolveOrgRole(org.data(), input.uid);
    const wasMember = currentUsers.includes(input.uid);
    const requestedRole = normalizeOrgRole(invitation.get("role")) ?? "editor";
    const joinPlan = planMemberJoin(org.data(), input.uid, requestedRole);
    assignedRole = joinPlan.role;

    const auditSlot: PreparedAuditSlot | null = auditEnabled
      ? await prepareAuditWriteInTransaction(tx, db, { kind: "org", orgId: input.orgId }, auditEventId)
      : null;

    if (release) {
      tx.update(release.orgRef, {
        users: FieldValue.arrayRemove(input.uid),
        superAdmins: FieldValue.arrayRemove(input.uid),
        [`roles.${input.uid}`]: FieldValue.delete(),
      });
      tx.delete(release.orgRef.collection("members").doc(input.uid));
      for (const ref of release.modelRefs) {
        tx.update(ref, {
          "editors.users": FieldValue.arrayRemove(input.uid),
          "owners.users": FieldValue.arrayRemove(input.uid),
          "viewers.users": FieldValue.arrayRemove(input.uid),
        });
      }
    }
    if (freeTier?.kind) {
      tx.set(membershipRef, { orgId: input.orgId, since: new Date().toISOString() });
    }
    tx.update(orgRef, {
      users: joinPlan.users,
      roles: joinPlan.roles,
      superAdmins: joinPlan.superAdmins,
    });
    tx.set(orgRef.collection("members").doc(input.uid), {
      email,
      displayName: input.displayName || email.split("@")[0],
      role: joinPlan.role,
    });
    for (const ref of modelRefs) {
      if (joinPlan.modelAccessAction === "grant_editor") {
        tx.update(ref, { "editors.users": FieldValue.arrayUnion(input.uid) });
      } else {
        tx.update(ref, {
          "editors.users": FieldValue.arrayRemove(input.uid),
          "owners.users": FieldValue.arrayRemove(input.uid),
          "viewers.users": FieldValue.arrayUnion(input.uid),
        });
      }
    }
    tx.delete(invitationRef);

    if (auditSlot) {
      const { diff } = computeStructuredDiff(
        { member: wasMember, role: previousRole },
        { member: true, role: joinPlan.role }
      );
      commitAuditWriteInTransaction(tx, auditSlot, {
        orgId: input.orgId,
        category: "membership",
        action: "member.joined",
        actor: { uid: input.uid, authType: "firebase_user", source: "callable_auth" },
        resource: {
          type: "org_member",
          id: input.uid,
          modelId: null,
          symbol: null,
          name: input.displayName || null
        },
        diff,
        metadata: {
          traceId: getTraceId() ?? null,
          triggerEventId: null,
          modelAccessAction: joinPlan.modelAccessAction,
          reason: `invitation:${input.invitationId}`
        }
      });
    }
  });

  logger.info("Accepted organization invitation", {
    action: "orgMembers.acceptInvitation",
    orgId: input.orgId,
    userId: input.uid,
    role: assignedRole
  });
  return { orgId: input.orgId, role: assignedRole };
}

/** The signed-in user accepts an invitation addressed to their email. */
export const acceptInvitation = onCall(withCorrelation("acceptInvitation", guardCallable("acceptInvitation", async (request) => {
  const auth = requireAuth(request);
  const orgId = requireString(request.data?.orgId, "orgId");
  const invitationId = requireString(request.data?.invitationId, "invitationId");
  const email = (auth.token.email || "").toLowerCase();
  const db = getFirestore();
  const result = await executeAcceptInvitation(db, {
    uid: auth.uid,
    email,
    emailVerified: Boolean(auth.token.email_verified),
    displayName: typeof auth.token.name === "string" ? auth.token.name : undefined,
    orgId,
    invitationId
  });
  return { orgId: result.orgId };
})));

export interface CreateInvitationInput {
  uid: string;
  callerName?: string;
  callerEmail?: string;
  orgId: string;
  email: string;
  role: InputOrgRole;
  locale?: string;
  auditEventId?: string;
}

export async function executeCreateInvitation(
  db: Firestore,
  input: CreateInvitationInput,
  emailOptions?: SendEmailOptions & { throwOnRateLimit?: boolean; throwOnFailure?: boolean }
): Promise<{ success: boolean; invitationId: string; emailSent: boolean; messageId?: string }> {
  const orgRef = db.doc(`orgs/${input.orgId}`);
  const invitationsCol = orgRef.collection("invitations");
  const cleanEmail = input.email.trim().toLowerCase();
  const normalizedRole = requireOrgRole(input.role);
  const inviterName = input.callerName || input.callerEmail || "";
  const auditEnabled = isFeatureEnabled(IMMUTABLE_AUDIT_LOG_FLAG, {
    orgId: input.orgId,
    userId: input.uid
  });

  const { invitationId, orgName, inviteToken } = await db.runTransaction(async (tx) => {
    const org = await tx.get(orgRef);
    if (!org.exists) {
      throw new HttpsError("not-found", "Organization does not exist.");
    }
    if (!hasOrgCapability(org.data(), input.uid, "manageMembers")) {
      throw new HttpsError("permission-denied", "Only administrators can invite new members.");
    }

    const currentUsers = (org.get("users") as string[]) || [];
    const seatLimit = Number(org.get("seatLimit")) || 1;

    // Check pending invitations
    const pendingInvites = await tx.get(invitationsCol);
    const capacity = checkSeatCapacity(currentUsers.length, pendingInvites.docs.length, seatLimit);

    if (!capacity.allowed) {
      throw new HttpsError(
        "failed-precondition",
        `Seat limit (${seatLimit}) reached for this organization tier. Please upgrade your tier or remove inactive members to invite more teammates.`
      );
    }

    const newDocRef = invitationsCol.doc();
    const auditEventId =
      input.auditEventId || deriveDeterministicEventId("member_invited", `${input.orgId}:${newDocRef.id}`);
    const auditSlot: PreparedAuditSlot | null = auditEnabled
      ? await prepareAuditWriteInTransaction(tx, db, { kind: "org", orgId: input.orgId }, auditEventId)
      : null;

    const resolvedOrgName = (org.get("name") as string) || "";
    const inviteToken = generateInviteToken();
    const inviteTokenHash = hashInviteToken(inviteToken);
    tx.set(newDocRef, {
      email: cleanEmail,
      role: normalizedRole,
      orgId: input.orgId,
      orgName: resolvedOrgName,
      invitedBy: input.uid,
      invitedByName: inviterName,
      inviteTokenHash,
      schemaVersion: 2,
      createTime: FieldValue.serverTimestamp()
    });

    if (auditSlot) {
      const { diff } = computeStructuredDiff(null, {
        invitationId: newDocRef.id,
        role: normalizedRole
      });
      commitAuditWriteInTransaction(tx, auditSlot, {
        orgId: input.orgId,
        category: "membership",
        action: "member.invited",
        actor: { uid: input.uid, authType: "firebase_user", source: "callable_auth" },
        resource: {
          type: "org_invitation",
          id: newDocRef.id,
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

    return { invitationId: newDocRef.id, orgName: resolvedOrgName, inviteToken };
  });

  const mailRes = await sendInvitationEmail(
    db,
    {
      recipientEmail: cleanEmail,
      orgId: input.orgId,
      orgName,
      role: normalizedRole,
      invitedBy: input.uid,
      invitedByName: inviterName,
      invitationId,
      inviteToken,
      locale: input.locale
    },
    emailOptions
  );

  const invRef = invitationsCol.doc(invitationId);
  if (typeof invRef?.set === "function") {
    await invRef.set(
      {
        lastSentTime: FieldValue.serverTimestamp(),
        emailDeliveryStatus: mailRes.sent ? "sent" : "failed",
        lastMessageId: mailRes.messageId || null
      },
      { merge: true }
    );
  }

  return {
    success: true,
    invitationId,
    emailSent: mailRes.sent,
    ...(mailRes.messageId ? { messageId: mailRes.messageId } : {})
  };
}

/** An administrator invites someone by email, enforcing tier seat limit and sending invitation email. */
export const createInvitation = onCall({ secrets: [aiKeyEncryptionKey] }, withCorrelation("createInvitation", guardCallable("createInvitation", async (request) => {
  const auth = requireAuth(request);
  const orgId = requireString(request.data?.orgId, "orgId");
  const email = requireString(request.data?.email, "email").trim().toLowerCase();
  const role = requireRole(request.data?.role);
  const locale = typeof request.data?.locale === "string" ? request.data.locale : undefined;

  const db = getFirestore();
  return executeCreateInvitation(db, {
    uid: auth.uid,
    callerName: auth.token.name,
    callerEmail: auth.token.email,
    orgId,
    email,
    role,
    locale
  });
})));

export interface ResendInvitationInput {
  uid: string;
  callerName?: string;
  callerEmail?: string;
  orgId: string;
  invitationId: string;
  locale?: string;
}

export async function executeResendInvitation(
  db: Firestore,
  input: ResendInvitationInput,
  emailOptions?: SendEmailOptions & { throwOnRateLimit?: boolean; throwOnFailure?: boolean }
): Promise<{ success: boolean; invitationId: string; emailSent: boolean; messageId?: string }> {
  const orgRef = db.doc(`orgs/${input.orgId}`);
  const invitationRef = orgRef.collection("invitations").doc(input.invitationId);
  const [org, invitation] = await Promise.all([orgRef.get(), invitationRef.get()]);

  if (!org.exists) {
    throw new HttpsError("not-found", "Organization does not exist.");
  }
  if (!hasOrgCapability(org.data(), input.uid, "manageMembers")) {
    throw new HttpsError("permission-denied", "Only administrators can resend invitations.");
  }
  if (!invitation.exists) {
    throw new HttpsError("not-found", "This invitation no longer exists.");
  }

  const email = String(invitation.get("email") || "").trim().toLowerCase();
  const role: OrgRole = normalizeOrgRole(invitation.get("role")) ?? "editor";
  const orgName = String(invitation.get("orgName") || org.get("name") || "");
  const invitedByName = String(
    invitation.get("invitedByName") || input.callerName || input.callerEmail || ""
  );
  const inviteToken = generateInviteToken();
  const inviteTokenHash = hashInviteToken(inviteToken);

  const mailRes = await sendInvitationEmail(
    db,
    {
      recipientEmail: email,
      orgId: input.orgId,
      orgName,
      role,
      invitedBy: input.uid,
      invitedByName,
      invitationId: input.invitationId,
      inviteToken,
      locale: input.locale
    },
    emailOptions
  );

  if (typeof invitationRef.set === "function") {
    await invitationRef.set(
      {
        inviteTokenHash,
        schemaVersion: 2,
        lastSentTime: FieldValue.serverTimestamp(),
        resendCount: FieldValue.increment(1),
        emailDeliveryStatus: mailRes.sent ? "sent" : "failed",
        lastMessageId: mailRes.messageId || null
      },
      { merge: true }
    );
  }

  return {
    success: true,
    invitationId: input.invitationId,
    emailSent: mailRes.sent,
    ...(mailRes.messageId ? { messageId: mailRes.messageId } : {})
  };
}

/** An administrator resends a pending organization invitation email (rate-limited). */
export const resendInvitation = onCall({ secrets: [aiKeyEncryptionKey] }, withCorrelation("resendInvitation", guardCallable("resendInvitation", async (request) => {
  const auth = requireAuth(request);
  const orgId = requireString(request.data?.orgId, "orgId");
  const invitationId = requireString(request.data?.invitationId, "invitationId");
  const locale = typeof request.data?.locale === "string" ? request.data.locale : undefined;

  const db = getFirestore();
  return executeResendInvitation(db, {
    uid: auth.uid,
    callerName: auth.token.name,
    callerEmail: auth.token.email,
    orgId,
    invitationId,
    locale
  });
})));

export async function executeRemoveMember(
  db: Firestore,
  input: { uid: string; orgId: string; memberId: string; auditEventId?: string }
): Promise<{ orgId: string }> {
  const orgRef = db.doc(`orgs/${input.orgId}`);
  const auditEnabled = isFeatureEnabled(IMMUTABLE_AUDIT_LOG_FLAG, {
    orgId: input.orgId,
    userId: input.uid
  });
  const auditEventId =
    input.auditEventId ||
    deriveDeterministicEventId(
      "member_removed",
      `${input.orgId}:${input.memberId}:${getTraceId() || randomUUID()}`
    );
  let removedRole: OrgRole = "editor";
  await db.runTransaction(async (tx) => {
    const org = await tx.get(orgRef);
    if (!org.exists) throw new HttpsError("not-found", "Organization not found.");
    const plan = planMemberRemoval(org.data(), input.uid, input.memberId);
    removedRole = plan.removedRole;
    const modelRefs = await orgModelRefs(tx, input.orgId, db);
    const auditSlot: PreparedAuditSlot | null = auditEnabled
      ? await prepareAuditWriteInTransaction(tx, db, { kind: "org", orgId: input.orgId }, auditEventId)
      : null;

    tx.update(orgRef, {
      users: plan.users,
      roles: plan.roles,
      superAdmins: plan.superAdmins,
    });
    tx.delete(orgRef.collection("members").doc(input.memberId));
    for (const ref of modelRefs) {
      tx.update(ref, {
        "editors.users": FieldValue.arrayRemove(input.memberId),
        "owners.users": FieldValue.arrayRemove(input.memberId),
        "viewers.users": FieldValue.arrayRemove(input.memberId),
      });
    }

    if (auditSlot) {
      const { diff } = computeStructuredDiff(
        { member: true, role: plan.removedRole, isAdmin: plan.removedRole === "admin" },
        { member: false, role: null, isAdmin: false }
      );
      commitAuditWriteInTransaction(tx, auditSlot, {
        orgId: input.orgId,
        category: "membership",
        action: "member.removed",
        actor: { uid: input.uid, authType: "firebase_user", source: "callable_auth" },
        resource: {
          type: "org_member",
          id: input.memberId,
          modelId: null,
          symbol: null,
          name: null
        },
        diff,
        metadata: {
          traceId: getTraceId() ?? null,
          triggerEventId: null,
          modelAccessAction: "revoke_all",
          reason: input.uid === input.memberId ? "self_leave" : "admin_removed"
        }
      });
    }
  });
  logger.info("Removed organization member", {
    action: "orgMembers.removeMember",
    orgId: input.orgId,
    actorUid: input.uid,
    memberId: input.memberId,
    removedRole
  });
  return { orgId: input.orgId };
}

/**
 * An admin removes a member, or a member leaves (memberId = own uid).
 * The last admin can't leave or be removed.
 */
export const removeMember = onCall(withCorrelation("removeMember", guardCallable("removeMember", async (request) => {
  const auth = requireAuth(request);
  const orgId = requireString(request.data?.orgId, "orgId");
  const memberId = requireString(request.data?.memberId, "memberId");

  return executeRemoveMember(getFirestore(), {
    uid: auth.uid,
    orgId,
    memberId
  });
})));

export async function executeSetMemberRole(
  db: Firestore,
  input: { uid: string; orgId: string; memberId: string; role: unknown; auditEventId?: string }
): Promise<{ orgId: string; previousRole: OrgRole; nextRole: OrgRole }> {
  const orgRef = db.doc(`orgs/${input.orgId}`);
  let previousRole: OrgRole = "editor";
  let nextRole: OrgRole = requireRole(input.role);
  const auditEnabled = isFeatureEnabled(IMMUTABLE_AUDIT_LOG_FLAG, {
    orgId: input.orgId,
    userId: input.uid
  });

  await db.runTransaction(async (tx) => {
    const org = await tx.get(orgRef);
    if (!org.exists) throw new HttpsError("not-found", "Organization not found.");
    const plan = planRoleChange(org.data(), input.uid, input.memberId, nextRole);
    previousRole = plan.previousRole;
    nextRole = plan.nextRole;
    const modelRefs = await orgModelRefs(tx, input.orgId, db);
    const auditEventId =
      input.auditEventId ||
      deriveDeterministicEventId(
        "role_changed",
        `${input.orgId}:${input.memberId}:${plan.previousRole}->${plan.nextRole}:${getTraceId() || randomUUID()}`
      );
    const auditSlot: PreparedAuditSlot | null = auditEnabled
      ? await prepareAuditWriteInTransaction(tx, db, { kind: "org", orgId: input.orgId }, auditEventId)
      : null;

    tx.update(orgRef, {
      users: plan.users,
      roles: plan.roles,
      superAdmins: plan.superAdmins,
    });
    tx.set(
      orgRef.collection("members").doc(input.memberId),
      { role: plan.nextRole },
      { merge: true }
    );
    for (const ref of modelRefs) {
      if (plan.modelAccessAction === "grant_editor") {
        tx.update(ref, { "editors.users": FieldValue.arrayUnion(input.memberId) });
      } else {
        tx.update(ref, {
          "editors.users": FieldValue.arrayRemove(input.memberId),
          "owners.users": FieldValue.arrayRemove(input.memberId),
          "viewers.users": FieldValue.arrayUnion(input.memberId),
        });
      }
    }

    if (auditSlot) {
      const { diff } = computeStructuredDiff(
        { role: plan.previousRole, isAdmin: plan.previousRole === "admin" },
        { role: plan.nextRole, isAdmin: plan.nextRole === "admin" }
      );
      commitAuditWriteInTransaction(tx, auditSlot, {
        orgId: input.orgId,
        category: "role_transition",
        action: "role.changed",
        actor: { uid: input.uid, authType: "firebase_user", source: "callable_auth" },
        resource: {
          type: "org_member",
          id: input.memberId,
          modelId: null,
          symbol: null,
          name: null
        },
        diff,
        metadata: {
          traceId: getTraceId() ?? null,
          triggerEventId: null,
          modelAccessAction: plan.modelAccessAction,
          reason: null
        }
      });
    }
  });

  logger.info("Updated member role", {
    action: "orgMembers.setMemberRole",
    orgId: input.orgId,
    actorUid: input.uid,
    memberId: input.memberId,
    previousRole,
    nextRole
  });
  return { orgId: input.orgId, previousRole, nextRole };
}

/** An admin changes a member's organization role and reconciles model access. */
export const setMemberRole = onCall(withCorrelation("setMemberRole", guardCallable("setMemberRole", async (request) => {
  const auth = requireAuth(request);
  const orgId = requireString(request.data?.orgId, "orgId");
  const memberId = requireString(request.data?.memberId, "memberId");
  const role = requireRole(request.data?.role);

  const result = await executeSetMemberRole(getFirestore(), {
    uid: auth.uid,
    orgId,
    memberId,
    role
  });
  return { orgId: result.orgId, role: result.nextRole };
})));

export const INVITE_VALIDATION_RATE_LIMITS_COLLECTION = "inviteValidationRateLimits";
export const INVITE_RATE_LIMIT_MAX_ATTEMPTS = 20;
export const INVITE_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
export const INVITE_TOKEN_BYTES = 24;
export const EMAIL_INVITE_LOOKUP_LIMIT = 10;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type InviteAccessReason =
  | "active_member"
  | "valid_invite_token"
  | "valid_invite_ref"
  | "valid_email_invite"
  | "invite_email_mismatch"
  | "invite_token_invalid"
  | "invite_expired"
  | "invite_not_found"
  | "not_invited"
  | "invalid_input";

export interface ValidateInviteInput {
  uid?: string;
  email?: string;
  orgId?: string;
  invitationId?: string;
  inviteToken?: string;
}

export interface InviteAccessResult {
  allowed: boolean;
  isMember: boolean;
  hasInvite: boolean;
  reason: InviteAccessReason;
  orgId?: string;
  invitationId?: string;
}

export function generateInviteToken(): string {
  return randomBytes(INVITE_TOKEN_BYTES).toString("base64url");
}

export function hashInviteToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function constantTimeHashEquals(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    const bufA = Buffer.from(a, "hex");
    const bufB = Buffer.from(b, "hex");
    if (bufA.length === 0 || bufA.length !== bufB.length) return false;
    return timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

function isValidDocId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    !value.includes("/") &&
    !/\s/.test(value)
  );
}

function parseCompositeInviteToken(rawToken: string): {
  orgId?: string;
  invitationId?: string;
  secret: string;
} {
  const parts = rawToken.split(".");
  if (parts.length === 3 && isValidDocId(parts[0]) && isValidDocId(parts[1]) && parts[2].length > 0) {
    return { orgId: parts[0], invitationId: parts[1], secret: parts[2] };
  }
  return { secret: rawToken };
}

function readSnapData(snap: {
  data?: () => Record<string, unknown> | undefined;
}): Record<string, unknown> {
  if (typeof snap.data === "function") {
    const d = snap.data();
    if (d && typeof d === "object") return d;
  }
  return {};
}

function isInvitationExpired(data: Record<string, unknown>, nowMs: number): boolean {
  const raw = data.expiresAt;
  if (raw === undefined || raw === null) return false;
  if (typeof raw === "number") return Number.isFinite(raw) && nowMs > raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) && nowMs > parsed;
  }
  if (typeof raw === "object") {
    const ts = raw as { toMillis?: () => number; seconds?: number };
    if (typeof ts.toMillis === "function") return nowMs > ts.toMillis();
    if (typeof ts.seconds === "number") return nowMs > ts.seconds * 1000;
  }
  return false;
}

export function extractClientIp(request: CallableRequest): string {
  const raw = request.rawRequest as
    | { ip?: string; headers?: Record<string, string | string[] | undefined> }
    | undefined;
  const fwd = raw?.headers?.["x-forwarded-for"];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
  const candidate = (first || raw?.ip || "unknown").trim();
  return candidate.replace(/^::ffff:/i, "") || "unknown";
}

export async function enforceInviteValidationRateLimit(
  db: Firestore,
  ip: string,
  now: () => number = Date.now
): Promise<void> {
  const bucketId = createHash("sha256").update(ip || "unknown").digest("hex");
  const rateLimitRef = db.collection(INVITE_VALIDATION_RATE_LIMITS_COLLECTION).doc(bucketId);
  const nowMs = now();
  const cutoff = nowMs - INVITE_RATE_LIMIT_WINDOW_MS;

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(rateLimitRef);
    const data = snap.exists ? readSnapData(snap) : {};
    const existing = Array.isArray(data.attempts) ? data.attempts : [];
    const recent = existing.filter(
      (ts): ts is number => typeof ts === "number" && Number.isFinite(ts) && ts > cutoff
    );

    if (recent.length >= INVITE_RATE_LIMIT_MAX_ATTEMPTS) {
      throw new HttpsError(
        "resource-exhausted",
        "Too many invitation verification attempts. Please wait a few minutes and try again."
      );
    }

    const next = [...recent, nowMs].slice(-INVITE_RATE_LIMIT_MAX_ATTEMPTS);
    tx.set(rateLimitRef, {
      schemaVersion: 1,
      attempts: next,
      updatedAt: nowMs
    });
  });
}

export async function evaluateInviteAccess(
  db: Firestore,
  input: ValidateInviteInput,
  options: { now?: () => number; isAuthenticated?: boolean } = {}
): Promise<InviteAccessResult> {
  const nowMs = (options.now ?? Date.now)();
  const uid = typeof input.uid === "string" ? input.uid.trim() : "";

  if (uid) {
    const orgsSnap = await db.collection("orgs").where("users", "array-contains", uid).limit(1).get();
    if (!orgsSnap.empty) {
      return { allowed: true, isMember: true, hasInvite: false, reason: "active_member" };
    }
  }

  const rawEmail = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  const rawOrgId = typeof input.orgId === "string" ? input.orgId.trim() : "";
  const rawInvitationId = typeof input.invitationId === "string" ? input.invitationId.trim() : "";
  const rawInviteToken = typeof input.inviteToken === "string" ? input.inviteToken.trim() : "";

  if (rawEmail && !EMAIL_REGEX.test(rawEmail)) {
    return { allowed: false, isMember: false, hasInvite: false, reason: "invalid_input" };
  }
  if (rawOrgId && !isValidDocId(rawOrgId)) {
    return { allowed: false, isMember: false, hasInvite: false, reason: "invalid_input" };
  }
  if (rawInvitationId && !isValidDocId(rawInvitationId)) {
    return { allowed: false, isMember: false, hasInvite: false, reason: "invalid_input" };
  }
  if (rawInviteToken.length > 256) {
    return { allowed: false, isMember: false, hasInvite: false, reason: "invalid_input" };
  }

  if (!rawEmail && !rawInviteToken && !(rawOrgId && rawInvitationId)) {
    return { allowed: false, isMember: false, hasInvite: false, reason: "invalid_input" };
  }

  // 1. Cryptographic invite token path
  if (rawInviteToken) {
    const parsed = parseCompositeInviteToken(rawInviteToken);
    const resolvedOrgId = rawOrgId || parsed.orgId || "";
    const resolvedInvitationId = rawInvitationId || parsed.invitationId || "";

    if (resolvedOrgId && resolvedInvitationId) {
      const snap = await db.doc(`orgs/${resolvedOrgId}/invitations/${resolvedInvitationId}`).get();
      if (!snap.exists) {
        return { allowed: false, isMember: false, hasInvite: false, reason: "invite_not_found" };
      }
      const data = readSnapData(snap);
      if (isInvitationExpired(data, nowMs)) {
        return { allowed: false, isMember: false, hasInvite: false, reason: "invite_expired" };
      }
      const storedHash = typeof data.inviteTokenHash === "string" ? data.inviteTokenHash : "";
      if (!storedHash || !constantTimeHashEquals(hashInviteToken(parsed.secret), storedHash)) {
        return { allowed: false, isMember: false, hasInvite: false, reason: "invite_token_invalid" };
      }
      const docEmail = typeof data.email === "string" ? data.email.trim().toLowerCase() : "";
      if (rawEmail && docEmail !== rawEmail) {
        return { allowed: false, isMember: false, hasInvite: false, reason: "invite_email_mismatch" };
      }
      return {
        allowed: true,
        isMember: false,
        hasInvite: true,
        reason: "valid_invite_token",
        orgId: resolvedOrgId,
        invitationId: resolvedInvitationId
      };
    }

    const tokenHash = hashInviteToken(parsed.secret);
    const tokenSnap = await db
      .collectionGroup("invitations")
      .where("inviteTokenHash", "==", tokenHash)
      .limit(1)
      .get();
    if (tokenSnap.empty) {
      return { allowed: false, isMember: false, hasInvite: false, reason: "invite_token_invalid" };
    }
    const matchedDoc = tokenSnap.docs[0];
    const data = readSnapData(matchedDoc);
    if (isInvitationExpired(data, nowMs)) {
      return { allowed: false, isMember: false, hasInvite: false, reason: "invite_expired" };
    }
    const docEmail = typeof data.email === "string" ? data.email.trim().toLowerCase() : "";
    if (rawEmail && docEmail !== rawEmail) {
      return { allowed: false, isMember: false, hasInvite: false, reason: "invite_email_mismatch" };
    }
    const docOrgId =
      typeof data.orgId === "string" && data.orgId
        ? data.orgId
        : matchedDoc.ref?.parent?.parent?.id;
    return {
      allowed: true,
      isMember: false,
      hasInvite: true,
      reason: "valid_invite_token",
      ...(docOrgId ? { orgId: docOrgId } : {}),
      invitationId: matchedDoc.id
    };
  }

  // 2. Legacy orgId + invitationId + email reference path
  if (rawOrgId && rawInvitationId) {
    if (!rawEmail) {
      return { allowed: false, isMember: false, hasInvite: false, reason: "invalid_input" };
    }
    const snap = await db.doc(`orgs/${rawOrgId}/invitations/${rawInvitationId}`).get();
    if (!snap.exists) {
      return { allowed: false, isMember: false, hasInvite: false, reason: "invite_not_found" };
    }
    const data = readSnapData(snap);
    if (isInvitationExpired(data, nowMs)) {
      return { allowed: false, isMember: false, hasInvite: false, reason: "invite_expired" };
    }
    const docEmail = typeof data.email === "string" ? data.email.trim().toLowerCase() : "";
    if (docEmail !== rawEmail) {
      return { allowed: false, isMember: false, hasInvite: false, reason: "invite_email_mismatch" };
    }
    return {
      allowed: true,
      isMember: false,
      hasInvite: true,
      reason: "valid_invite_ref",
      orgId: rawOrgId,
      invitationId: rawInvitationId
    };
  }

  // 3. Bounded email-only invitation lookup
  if (rawEmail) {
    const invitesSnap = await db
      .collectionGroup("invitations")
      .where("email", "==", rawEmail)
      .limit(EMAIL_INVITE_LOOKUP_LIMIT)
      .get();
    if (invitesSnap.empty) {
      return { allowed: false, isMember: false, hasInvite: false, reason: "not_invited" };
    }
    for (const matchedDoc of invitesSnap.docs) {
      const data = readSnapData(matchedDoc);
      if (!isInvitationExpired(data, nowMs)) {
        return { allowed: true, isMember: false, hasInvite: true, reason: "valid_email_invite" };
      }
    }
    return { allowed: false, isMember: false, hasInvite: false, reason: "invite_expired" };
  }

  return { allowed: false, isMember: false, hasInvite: false, reason: "not_invited" };
}

export async function evaluateUserAccess(
  db: FirebaseFirestore.Firestore,
  uid: string,
  email: string
): Promise<{ allowed: boolean; isMember: boolean; hasInvite: boolean }> {
  const result = await evaluateInviteAccess(db, { uid, email }, { isAuthenticated: Boolean(uid) });
  return {
    allowed: result.allowed,
    isMember: result.isMember,
    hasInvite: result.hasInvite
  };
}

export interface ExecuteValidateInviteInput {
  authUid?: string;
  authEmail?: string;
  isAuthenticated: boolean;
  clientIp: string;
  data?: Record<string, unknown>;
}

export async function executeValidateInviteAccess(
  db: Firestore,
  input: ExecuteValidateInviteInput,
  options: { now?: () => number } = {}
): Promise<InviteAccessResult> {
  if (!isFeatureEnabled("controlledInviteValidation", { userId: input.authUid })) {
    logger.warn("validateInviteAccess blocked because controlledInviteValidation flag is disabled", {
      action: "auth.validateInviteAccess",
      authenticated: input.isAuthenticated
    });
    throw new HttpsError(
      "failed-precondition",
      "Pre-registration invite validation is temporarily unavailable."
    );
  }
  if (!input.isAuthenticated) {
    await enforceInviteValidationRateLimit(db, input.clientIp, options.now);
  }
  const data = input.data && typeof input.data === "object" ? input.data : {};
  const authEmail = typeof input.authEmail === "string" ? input.authEmail : "";
  const inputEmail = typeof data.email === "string" ? data.email : "";
  // Never allow an authenticated caller without an email claim to probe arbitrary input emails.
  const effectiveEmail = input.isAuthenticated ? authEmail : inputEmail;
  const result = await evaluateInviteAccess(
    db,
    {
      uid: input.authUid,
      email: effectiveEmail,
      orgId: typeof data.orgId === "string" ? data.orgId : undefined,
      invitationId: typeof data.invitationId === "string" ? data.invitationId : undefined,
      inviteToken: typeof data.inviteToken === "string" ? data.inviteToken : undefined
    },
    { now: options.now, isAuthenticated: input.isAuthenticated }
  );
  logger.info("Evaluated invite access", {
    action: "auth.validateInviteAccess",
    allowed: result.allowed,
    reason: result.reason,
    authenticated: input.isAuthenticated
  });
  return result;
}

/**
 * Validates an invitation token, invite reference, or email address server-side
 * before account creation (rate-limited per IP when unauthenticated).
 */
export const validateInviteAccess = onCall(withCorrelation("validateInviteAccess", async (request) => {
  const db = getFirestore();
  const data = (request.data && typeof request.data === "object" ? request.data : {}) as Record<string, unknown>;
  const authEmail = typeof request.auth?.token?.email === "string" ? request.auth.token.email : "";
  return executeValidateInviteAccess(db, {
    authUid: request.auth?.uid,
    authEmail,
    isAuthenticated: Boolean(request.auth),
    clientIp: extractClientIp(request),
    data
  });
}));

/**
 * Verifies whether the authenticated user has pending invitations or is already an org member.
 * Runs on the server so the client does not rely on unauthenticated or brittle queries.
 */
export const checkUserAccess = onCall(withCorrelation("checkUserAccess", async (request) => {
  const auth = requireAuth(request);
  const email = (auth.token.email || "").toLowerCase().trim();
  const uid = auth.uid;
  const data = (request.data && typeof request.data === "object" ? request.data : {}) as Record<string, unknown>;
  const db = getFirestore();
  const result = await evaluateInviteAccess(
    db,
    {
      uid,
      email,
      orgId: typeof data.orgId === "string" ? data.orgId : undefined,
      invitationId: typeof data.invitationId === "string" ? data.invitationId : undefined,
      inviteToken: typeof data.inviteToken === "string" ? data.inviteToken : undefined
    },
    { isAuthenticated: true }
  );
  logger.info("Checked authenticated user access", {
    action: "auth.checkUserAccess",
    allowed: result.allowed,
    reason: result.reason
  });
  return result;
}));
