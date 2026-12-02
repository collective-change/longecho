// Client mirror of `functions/src/rbac.ts`. Keep roles, capabilities, and
// state-machine invariants identical to the Cloud Functions and `firestore.rules`.

export const ORG_ROLES = Object.freeze(["admin", "editor", "proposer", "executor", "viewer"]);
export const INPUT_ORG_ROLES = Object.freeze([...ORG_ROLES, "member"]);

export const ORG_CAPABILITY_MATRIX = Object.freeze({
  admin: Object.freeze([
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
  ]),
  editor: Object.freeze([
    "editModels",
    "editTensions",
    "proposeActions",
    "executeAssignedActions",
    "approveActions",
    "deleteActions",
    "participateInChats",
    "readOrgResources"
  ]),
  proposer: Object.freeze([
    "proposeActions",
    "participateInChats",
    "readOrgResources"
  ]),
  executor: Object.freeze([
    "executeAssignedActions",
    "participateInChats",
    "readOrgResources"
  ]),
  viewer: Object.freeze([
    "readOrgResources"
  ])
});

export const ACTION_EXECUTOR_ALLOWED_FIELDS = Object.freeze([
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
]);

export const PROPOSER_CREATE_ALLOWED_STATES = Object.freeze(["initiating", "to_approve"]);
export const PROPOSER_EDITABLE_PREV_STATES = Object.freeze(["initiating", "rejected", "to_approve"]);
export const PROPOSER_EDITABLE_NEXT_STATES = Object.freeze(["initiating", "to_approve", "canceled"]);
export const EXECUTOR_TRANSITION_PREV_STATES = Object.freeze(["eligible", "approved", "done"]);
export const EXECUTOR_TRANSITION_NEXT_STATES = Object.freeze([
  "eligible",
  "approved",
  "done",
  "cancellation_requested"
]);

export const PROTECTED_ORG_BILLING_FIELDS = Object.freeze([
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
]);

export const ORG_ROLE_METADATA = Object.freeze({
  admin: Object.freeze({
    value: "admin",
    labelKey: "roleAdminLabel",
    tooltipKey: "roleAdminTooltip",
    descKey: "roleAdminDesc",
    color: "primary",
    outline: false
  }),
  editor: Object.freeze({
    value: "editor",
    labelKey: "roleEditorLabel",
    tooltipKey: "roleEditorTooltip",
    descKey: "roleEditorDesc",
    color: "secondary",
    outline: false
  }),
  proposer: Object.freeze({
    value: "proposer",
    labelKey: "roleProposerLabel",
    tooltipKey: "roleProposerTooltip",
    descKey: "roleProposerDesc",
    color: "indigo-7",
    outline: true
  }),
  executor: Object.freeze({
    value: "executor",
    labelKey: "roleExecutorLabel",
    tooltipKey: "roleExecutorTooltip",
    descKey: "roleExecutorDesc",
    color: "teal-7",
    outline: true
  }),
  viewer: Object.freeze({
    value: "viewer",
    labelKey: "roleViewerLabel",
    tooltipKey: "roleViewerTooltip",
    descKey: "roleViewerDesc",
    color: "grey-7",
    outline: true
  })
});

function isPlainRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asStringArray(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** Normalize raw/legacy role input (`"member"` -> `"editor"`). Returns null if invalid. */
export function normalizeOrgRole(role) {
  if (typeof role !== "string") return null;
  const clean = role.trim().toLowerCase();
  if (clean === "member") return "editor";
  return ORG_ROLES.includes(clean) ? clean : null;
}

/**
 * Deterministic expand/contract role resolution matching `functions/src/rbac.ts`:
 *  1. Non-member (not in `orgData.users`) -> null
 *  2. Explicit valid entry in `orgData.roles[uid]` -> normalized canonical role
 *  3. Legacy fallback -> `"admin"` if in `orgData.superAdmins`, else `"editor"`
 */
export function resolveOrgRole(orgData, uid) {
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
export function hasOrgCapability(orgData, uid, capability) {
  const role = resolveOrgRole(orgData, uid);
  if (!role) return false;
  return ORG_CAPABILITY_MATRIX[role].includes(capability);
}

/** Whether a role grants write access to models, nodes, snapshots, and tensions. */
export function roleGrantsModelEdit(role) {
  return role === "admin" || role === "editor";
}

/** Return UI metadata (labelKey, tooltipKey, descKey, color, outline) for a role. */
export function getOrgRoleMeta(role) {
  const normalized = normalizeOrgRole(role) || "editor";
  return ORG_ROLE_METADATA[normalized];
}

function actionStateValue(data) {
  if (!data || !isPlainRecord(data.actionMchState)) return "initiating";
  return typeof data.actionMchState.value === "string" && data.actionMchState.value
    ? data.actionMchState.value
    : "initiating";
}

function isActionOwner(data, uid) {
  return Boolean(data && (data.initiator === uid || data.createdBy === uid));
}

function isActionAssignee(data, uid) {
  if (!data) return false;
  if (data.responsiblePerson === uid || data.accountablePerson === uid) return true;
  return Array.isArray(data.assignees) && data.assignees.includes(uid);
}

function valuesEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => valuesEqual(v, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => Object.prototype.hasOwnProperty.call(b, k) && valuesEqual(a[k], b[k]));
  }
  return false;
}

export function canProposerCreateAction(incoming, uid) {
  if (!uid || !incoming || typeof incoming.orgId !== "string" || !incoming.orgId) return false;
  if (!isActionOwner(incoming, uid)) return false;
  if ("initiator" in incoming && incoming.initiator != null && incoming.initiator !== uid) return false;
  if ("createdBy" in incoming && incoming.createdBy != null && incoming.createdBy !== uid) return false;
  if (incoming.completed === true) return false;
  return PROPOSER_CREATE_ALLOWED_STATES.includes(actionStateValue(incoming));
}

export function canProposerUpdateAction(existing, incoming, uid) {
  if (!uid || !existing || !incoming || typeof existing.orgId !== "string" || !existing.orgId) return false;
  if (incoming.orgId !== existing.orgId) return false;
  if (!isActionOwner(existing, uid)) return false;
  if ("initiator" in existing && incoming.initiator !== existing.initiator) return false;
  if ("createdBy" in existing && incoming.createdBy !== existing.createdBy) return false;
  if (incoming.completed === true) return false;

  return (
    PROPOSER_EDITABLE_PREV_STATES.includes(actionStateValue(existing)) &&
    PROPOSER_EDITABLE_NEXT_STATES.includes(actionStateValue(incoming))
  );
}

export function canExecutorUpdateAction(existing, incoming, uid) {
  if (!uid || !existing || !incoming || typeof existing.orgId !== "string" || !existing.orgId) return false;
  if (incoming.orgId !== existing.orgId) return false;
  if (!isActionAssignee(existing, uid)) return false;

  const allowedSet = new Set(ACTION_EXECUTOR_ALLOWED_FIELDS);
  const allKeys = new Set([...Object.keys(existing), ...Object.keys(incoming)]);
  const changedKeys = [];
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

  if (changedKeys.includes("actionMchState") || changedKeys.includes("completed")) {
    return (
      EXECUTOR_TRANSITION_PREV_STATES.includes(actionStateValue(existing)) &&
      EXECUTOR_TRANSITION_NEXT_STATES.includes(actionStateValue(incoming))
    );
  }
  return true;
}
