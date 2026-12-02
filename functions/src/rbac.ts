// Canonical Role-Based Access Control (RBAC) engine & state-machine reconciliation.
//
// Mirrored in `src/utils/rbac.js` and enforced in `firestore.rules`.
//
// Five canonical roles (expand/contract compatible with legacy `"member"` -> `"editor"`):
//   - admin:    Org governance, billing, invites, role changes, AI provider settings, full model/tension/action CRUD
//   - editor:   Modeler/editor; create/edit models, nodes, snapshots, tensions, and all actions; AI model & action drafts
//   - proposer: Action proposer; read-only on models/tensions; draft/submit & manage own unapproved actions; AI action drafts
//   - executor: Action executor/assignee; read-only on models/tensions; update execution status/progress on assigned actions
//   - viewer:   Read-only stakeholder/team viewer across models, tensions, actions, and org-wide chats

import { HttpsError } from "firebase-functions/v2/https";

export const ORG_ROLES = ["admin", "editor", "proposer", "executor", "viewer"] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

export const INPUT_ORG_ROLES = [...ORG_ROLES, "member"] as const;
export type InputOrgRole = (typeof INPUT_ORG_ROLES)[number];

export type OrgCapability =
  | "manageBilling"
  | "manageMembers"
  | "manageOrgSettings"
  | "manageAiSettings"
  | "editModels"
  | "editTensions"
  | "proposeActions"
  | "executeAssignedActions"
  | "approveActions"
  | "deleteActions"
  | "participateInChats"
  | "readOrgResources";

export const ORG_CAPABILITY_MATRIX: Readonly<Record<OrgRole, readonly OrgCapability[]>> = {
  admin: [
    "manageBilling",
    "manageMembers",
    "manageOrgSettings",
    "manageAiSettings",
    "editModels",
    "editTensions",
    "proposeActions",
    "executeAssignedActions",
    "approveActions",
    "deleteActions",
    "participateInChats",
    "readOrgResources"
  ],
  editor: [
    "editModels",
    "editTensions",
    "proposeActions",
    "executeAssignedActions",
    "approveActions",
    "deleteActions",
    "participateInChats",
    "readOrgResources"
  ],
  proposer: [
    "proposeActions",
    "participateInChats",
    "readOrgResources"
  ],
  executor: [
    "executeAssignedActions",
    "participateInChats",
    "readOrgResources"
  ],
  viewer: [
    "readOrgResources"
  ]
};

export const ACTION_EXECUTOR_ALLOWED_FIELDS = [
  "effortCompletionPercentage",
  "spentAmount",
  "outstandingSpending",
  "outstandingDirectCost",
  "sunkenDirectCost",
  "outstandingDirectEffortHrs",
  "outstandingDirectEffortCost",
  "ownDirectCost",
  "actionMchState",
  "completed",
  "executionStatus",
  "executionNotes",
  "notes",
  "dueDate",
  "updateTime",
  "updatedBy"
] as const;

export const PROPOSER_CREATE_ALLOWED_STATES = ["initiating", "to_approve"] as const;
export const PROPOSER_EDITABLE_PREV_STATES = ["initiating", "rejected", "to_approve"] as const;
export const PROPOSER_EDITABLE_NEXT_STATES = ["initiating", "to_approve", "canceled"] as const;
export const EXECUTOR_TRANSITION_PREV_STATES = ["eligible", "approved", "done"] as const;
export const EXECUTOR_TRANSITION_NEXT_STATES = [
  "eligible",
  "approved",
  "done",
  "cancellation_requested"
] as const;

export const PROTECTED_ORG_BILLING_FIELDS = [
  "freeTier",
  "verifiedIdentityKey",
  "subscriptionTier",
  "subscriptionStatus",
  "seatLimit",
  "billingCycle",
  "paddleCustomerId",
  "paddleSubscriptionId",
  "customerPortalUrl",
  "updatePaymentMethodUrl",
  "lemonSqueezyCustomerId",
  "lemonSqueezySubscriptionId"
] as const;

export interface OrgMembershipDoc {
  users?: unknown;
  superAdmins?: unknown;
  roles?: unknown;
}

export interface ReconciledOrgMembership {
  users: string[];
  roles: Record<string, OrgRole>;
  superAdmins: string[];
}

export type ModelAccessDirective = "grant_editor" | "downgrade_to_viewer" | "revoke_all";

export interface MemberJoinPlan extends ReconciledOrgMembership {
  uid: string;
  role: OrgRole;
  modelAccessAction: "grant_editor" | "downgrade_to_viewer";
}

export interface RoleTransitionPlan extends ReconciledOrgMembership {
  targetUid: string;
  previousRole: OrgRole;
  nextRole: OrgRole;
  modelAccessAction: "grant_editor" | "downgrade_to_viewer";
}

export interface MemberRemovalPlan extends ReconciledOrgMembership {
  targetUid: string;
  removedRole: OrgRole;
  modelAccessAction: "revoke_all";
}

/** Normalize raw/legacy role input (`"member"` -> `"editor"`). Returns null if invalid. */
export function normalizeOrgRole(role: unknown): OrgRole | null {
  if (typeof role !== "string") return null;
  const clean = role.trim().toLowerCase();
  if (clean === "member") return "editor";
  if ((ORG_ROLES as readonly string[]).includes(clean)) {
    return clean as OrgRole;
  }
  return null;
}

/** Validate and normalize an organization role or throw invalid-argument. */
export function requireOrgRole(role: unknown): OrgRole {
  const normalized = normalizeOrgRole(role);
  if (!normalized) {
    throw new HttpsError(
      "invalid-argument",
      "role must be one of admin, editor, proposer, executor, viewer (or legacy member)."
    );
  }
  return normalized;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Deterministic expand/contract role resolution:
 *  1. Non-member (not in `orgData.users`) -> null
 *  2. Explicit valid entry in `orgData.roles[uid]` -> normalized canonical role
 *  3. Legacy fallback -> `"admin"` if in `orgData.superAdmins`, else `"editor"`
 */
export function resolveOrgRole(orgData: OrgMembershipDoc | null | undefined, uid: unknown): OrgRole | null {
  if (!orgData || typeof uid !== "string" || !uid.trim()) return null;
  const users = asStringArray(orgData.users);
  if (!users.includes(uid)) return null;

  if (isPlainRecord(orgData.roles) && Object.prototype.hasOwnProperty.call(orgData.roles, uid)) {
    const explicit = normalizeOrgRole(orgData.roles[uid]);
    if (explicit) return explicit;
  }

  const superAdmins = asStringArray(orgData.superAdmins);
  return superAdmins.includes(uid) ? "admin" : "editor";
}

/** Check whether a user holds a given capability within an organization. */
export function hasOrgCapability(
  orgData: OrgMembershipDoc | null | undefined,
  uid: unknown,
  capability: OrgCapability
): boolean {
  const role = resolveOrgRole(orgData, uid);
  if (!role) return false;
  return ORG_CAPABILITY_MATRIX[role].includes(capability);
}

/** Enforce a required capability on `orgData` or throw `permission-denied`. */
export function requireOrgCapability(
  orgData: OrgMembershipDoc | null | undefined,
  uid: unknown,
  capability: OrgCapability,
  message?: string
): OrgRole {
  const role = resolveOrgRole(orgData, uid);
  if (!role || !ORG_CAPABILITY_MATRIX[role].includes(capability)) {
    throw new HttpsError(
      "permission-denied",
      message || `Permission denied: missing capability '${capability}'.`
    );
  }
  return role;
}

/** Whether a role grants write access to models, nodes, snapshots, and tensions. */
export function roleGrantsModelEdit(role: OrgRole): boolean {
  return role === "admin" || role === "editor";
}

/**
 * Reconcile `users`, `roles`, and `superAdmins` into a canonical, self-consistent tuple:
 * - Only members in `users` exist in `roles`
 * - Every member in `users` has an explicit canonical role
 * - `superAdmins` is derived strictly as `[u for u in users where roles[u] === "admin"]`
 */
export function reconcileOrgMembershipState(orgData: OrgMembershipDoc | null | undefined): ReconciledOrgMembership {
  const users = asStringArray(orgData?.users);
  const roles: Record<string, OrgRole> = {};
  const superAdmins: string[] = [];

  for (const uid of users) {
    const role = resolveOrgRole(orgData, uid) ?? "editor";
    roles[uid] = role;
    if (role === "admin") {
      superAdmins.push(uid);
    }
  }

  return { users, roles, superAdmins };
}

/** Plan a member joining or updating their role on invitation acceptance. */
export function planMemberJoin(
  orgData: OrgMembershipDoc | null | undefined,
  uid: string,
  roleInput: unknown
): MemberJoinPlan {
  if (typeof uid !== "string" || !uid.trim()) {
    throw new HttpsError("invalid-argument", "uid is required.");
  }
  const role = requireOrgRole(roleInput);
  const base = reconcileOrgMembershipState(orgData);
  const users = base.users.includes(uid) ? [...base.users] : [...base.users, uid];
  const roles: Record<string, OrgRole> = { ...base.roles, [uid]: role };
  const superAdmins = users.filter((u) => roles[u] === "admin");
  const modelAccessAction: "grant_editor" | "downgrade_to_viewer" = roleGrantsModelEdit(role)
    ? "grant_editor"
    : "downgrade_to_viewer";

  return {
    uid,
    role,
    users,
    roles,
    superAdmins,
    modelAccessAction
  };
}

/** Plan an admin-initiated role change while enforcing the last-admin invariant. */
export function planRoleChange(
  orgData: OrgMembershipDoc | null | undefined,
  actorUid: string,
  targetUid: string,
  nextRoleInput: unknown
): RoleTransitionPlan {
  requireOrgCapability(orgData, actorUid, "manageMembers", "Only admins can change roles.");
  const nextRole = requireOrgRole(nextRoleInput);
  const base = reconcileOrgMembershipState(orgData);

  if (!base.users.includes(targetUid)) {
    throw new HttpsError("not-found", "Not a member of this organization.");
  }

  const previousRole = base.roles[targetUid];
  if (previousRole === "admin" && nextRole !== "admin" && base.superAdmins.length <= 1) {
    throw new HttpsError("failed-precondition", "An organization needs at least one admin.");
  }

  const roles: Record<string, OrgRole> = { ...base.roles, [targetUid]: nextRole };
  const superAdmins = base.users.filter((u) => roles[u] === "admin");
  const modelAccessAction: "grant_editor" | "downgrade_to_viewer" = roleGrantsModelEdit(nextRole)
    ? "grant_editor"
    : "downgrade_to_viewer";

  return {
    targetUid,
    previousRole,
    nextRole,
    users: base.users,
    roles,
    superAdmins,
    modelAccessAction
  };
}

/** Plan member removal or voluntary leave while enforcing the last-admin invariant. */
export function planMemberRemoval(
  orgData: OrgMembershipDoc | null | undefined,
  actorUid: string,
  targetUid: string
): MemberRemovalPlan {
  const base = reconcileOrgMembershipState(orgData);
  const actorIsAdmin = hasOrgCapability(orgData, actorUid, "manageMembers");

  if (targetUid !== actorUid && !actorIsAdmin) {
    throw new HttpsError("permission-denied", "Only admins can remove members.");
  }
  if (!base.users.includes(targetUid)) {
    throw new HttpsError("not-found", "Not a member of this organization.");
  }

  const removedRole = base.roles[targetUid];
  if (removedRole === "admin" && base.superAdmins.length <= 1) {
    throw new HttpsError(
      "failed-precondition",
      "Make someone else an admin first: an organization needs at least one admin."
    );
  }

  const users = base.users.filter((u) => u !== targetUid);
  const roles: Record<string, OrgRole> = {};
  for (const u of users) {
    roles[u] = base.roles[u];
  }
  const superAdmins = users.filter((u) => roles[u] === "admin");

  return {
    targetUid,
    removedRole,
    users,
    roles,
    superAdmins,
    modelAccessAction: "revoke_all"
  };
}

function actionStateValue(data: Record<string, unknown> | null | undefined): string {
  if (!data) return "initiating";
  const mch = data.actionMchState;
  if (isPlainRecord(mch) && typeof mch.value === "string" && mch.value) {
    return mch.value;
  }
  return "initiating";
}

function isActionOwner(data: Record<string, unknown>, uid: string): boolean {
  return data.initiator === uid || data.createdBy === uid;
}

function isActionAssignee(data: Record<string, unknown>, uid: string): boolean {
  if (data.responsiblePerson === uid || data.accountablePerson === uid) return true;
  return Array.isArray(data.assignees) && data.assignees.includes(uid);
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => valuesEqual(v, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA);
    const keysB = Object.keys(recB);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => Object.prototype.hasOwnProperty.call(recB, k) && valuesEqual(recA[k], recB[k]));
  }
  return false;
}

/** Mirror of `firestore.rules` `canProposerCreateAction`. */
export function canProposerCreateAction(incoming: Record<string, unknown>, uid: string): boolean {
  if (!uid || typeof incoming.orgId !== "string" || !incoming.orgId) return false;
  if (!isActionOwner(incoming, uid)) return false;
  if ("initiator" in incoming && incoming.initiator != null && incoming.initiator !== uid) return false;
  if ("createdBy" in incoming && incoming.createdBy != null && incoming.createdBy !== uid) return false;
  if (incoming.completed === true) return false;
  const state = actionStateValue(incoming);
  return (PROPOSER_CREATE_ALLOWED_STATES as readonly string[]).includes(state);
}

/** Mirror of `firestore.rules` `canProposerUpdateAction`. */
export function canProposerUpdateAction(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
  uid: string
): boolean {
  if (!uid || typeof existing.orgId !== "string" || !existing.orgId) return false;
  if (incoming.orgId !== existing.orgId) return false;
  if (!isActionOwner(existing, uid)) return false;
  if ("initiator" in existing && incoming.initiator !== existing.initiator) return false;
  if ("createdBy" in existing && incoming.createdBy !== existing.createdBy) return false;
  if (incoming.completed === true) return false;

  const prevState = actionStateValue(existing);
  const nextState = actionStateValue(incoming);
  return (
    (PROPOSER_EDITABLE_PREV_STATES as readonly string[]).includes(prevState) &&
    (PROPOSER_EDITABLE_NEXT_STATES as readonly string[]).includes(nextState)
  );
}

/** Mirror of `firestore.rules` `canExecutorUpdateAction`. */
export function canExecutorUpdateAction(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
  uid: string
): boolean {
  if (!uid || typeof existing.orgId !== "string" || !existing.orgId) return false;
  if (incoming.orgId !== existing.orgId) return false;
  if (!isActionAssignee(existing, uid)) return false;

  const allowedSet = new Set<string>(ACTION_EXECUTOR_ALLOWED_FIELDS);
  const allKeys = new Set<string>([...Object.keys(existing), ...Object.keys(incoming)]);
  const changedKeys: string[] = [];
  for (const key of allKeys) {
    const inExisting = Object.prototype.hasOwnProperty.call(existing, key);
    const inIncoming = Object.prototype.hasOwnProperty.call(incoming, key);
    if (inExisting !== inIncoming || !valuesEqual(existing[key], incoming[key])) {
      changedKeys.push(key);
    }
  }
  if (changedKeys.some((k) => !allowedSet.has(k))) {
    return false;
  }

  const stateChanged =
    changedKeys.includes("actionMchState") || changedKeys.includes("completed");
  if (stateChanged) {
    const prevState = actionStateValue(existing);
    const nextState = actionStateValue(incoming);
    if (
      !(EXECUTOR_TRANSITION_PREV_STATES as readonly string[]).includes(prevState) ||
      !(EXECUTOR_TRANSITION_NEXT_STATES as readonly string[]).includes(nextState)
    ) {
      return false;
    }
  }

  return true;
}
