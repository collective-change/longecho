import { test } from "node:test";
import * as assert from "node:assert/strict";
import { HttpsError } from "firebase-functions/v2/https";
import {
  ORG_ROLES,
  ORG_CAPABILITY_MATRIX,
  normalizeOrgRole,
  requireOrgRole,
  resolveOrgRole,
  hasOrgCapability,
  requireOrgCapability,
  roleGrantsModelEdit,
  reconcileOrgMembershipState,
  planMemberJoin,
  planRoleChange,
  planMemberRemoval,
  canProposerCreateAction,
  canProposerUpdateAction,
  canExecutorUpdateAction
} from "./rbac";

test("normalizeOrgRole maps legacy member to editor and rejects invalid roles", () => {
  assert.equal(normalizeOrgRole("admin"), "admin");
  assert.equal(normalizeOrgRole("ADMIN"), "admin");
  assert.equal(normalizeOrgRole("editor"), "editor");
  assert.equal(normalizeOrgRole("member"), "editor");
  assert.equal(normalizeOrgRole("proposer"), "proposer");
  assert.equal(normalizeOrgRole("executor"), "executor");
  assert.equal(normalizeOrgRole("viewer"), "viewer");
  assert.equal(normalizeOrgRole("superadmin"), null);
  assert.equal(normalizeOrgRole(""), null);
  assert.equal(normalizeOrgRole(null), null);

  assert.equal(requireOrgRole("member"), "editor");
  assert.throws(
    () => requireOrgRole("unknown"),
    (err: unknown) => err instanceof HttpsError && err.code === "invalid-argument"
  );
});

test("resolveOrgRole handles explicit roles, legacy superAdmins/members fallback, and non-members", () => {
  const legacyOrg = {
    users: ["u-admin", "u-member"],
    superAdmins: ["u-admin"]
  };
  assert.equal(resolveOrgRole(legacyOrg, "u-admin"), "admin");
  assert.equal(resolveOrgRole(legacyOrg, "u-member"), "editor");
  assert.equal(resolveOrgRole(legacyOrg, "u-stranger"), null);

  const granularOrg = {
    users: ["u-admin", "u-editor", "u-prop", "u-exec", "u-view", "u-legacy"],
    superAdmins: ["u-admin"],
    roles: {
      "u-admin": "admin",
      "u-editor": "editor",
      "u-prop": "proposer",
      "u-exec": "executor",
      "u-view": "viewer",
      "u-legacy": "member",
      "u-ghost": "admin" // stale entry not in users[] must be ignored
    }
  };
  assert.equal(resolveOrgRole(granularOrg, "u-admin"), "admin");
  assert.equal(resolveOrgRole(granularOrg, "u-editor"), "editor");
  assert.equal(resolveOrgRole(granularOrg, "u-prop"), "proposer");
  assert.equal(resolveOrgRole(granularOrg, "u-exec"), "executor");
  assert.equal(resolveOrgRole(granularOrg, "u-view"), "viewer");
  assert.equal(resolveOrgRole(granularOrg, "u-legacy"), "editor");
  assert.equal(resolveOrgRole(granularOrg, "u-ghost"), null);
});

test("ORG_CAPABILITY_MATRIX enforces strict privilege separation across all 5 roles", () => {
  const org = {
    users: ["u-admin", "u-editor", "u-prop", "u-exec", "u-view"],
    superAdmins: ["u-admin"],
    roles: {
      "u-admin": "admin",
      "u-editor": "editor",
      "u-prop": "proposer",
      "u-exec": "executor",
      "u-view": "viewer"
    }
  };

  for (const role of ORG_ROLES) {
    assert.ok(ORG_CAPABILITY_MATRIX[role].includes("readOrgResources"));
  }

  // Admin-only capabilities
  for (const cap of ["manageBilling", "manageMembers", "manageOrgSettings", "manageAiSettings"] as const) {
    assert.equal(hasOrgCapability(org, "u-admin", cap), true);
    assert.equal(hasOrgCapability(org, "u-editor", cap), false);
    assert.equal(hasOrgCapability(org, "u-prop", cap), false);
    assert.equal(hasOrgCapability(org, "u-exec", cap), false);
    assert.equal(hasOrgCapability(org, "u-view", cap), false);
  }

  // Model & tension editing: admin + editor only
  for (const cap of ["editModels", "editTensions", "approveActions", "deleteActions"] as const) {
    assert.equal(hasOrgCapability(org, "u-admin", cap), true);
    assert.equal(hasOrgCapability(org, "u-editor", cap), true);
    assert.equal(hasOrgCapability(org, "u-prop", cap), false);
    assert.equal(hasOrgCapability(org, "u-exec", cap), false);
    assert.equal(hasOrgCapability(org, "u-view", cap), false);
  }

  // Propose actions: admin, editor, proposer
  assert.equal(hasOrgCapability(org, "u-prop", "proposeActions"), true);
  assert.equal(hasOrgCapability(org, "u-exec", "proposeActions"), false);
  assert.equal(hasOrgCapability(org, "u-view", "proposeActions"), false);

  // Execute assigned actions: admin, editor, executor
  assert.equal(hasOrgCapability(org, "u-exec", "executeAssignedActions"), true);
  assert.equal(hasOrgCapability(org, "u-prop", "executeAssignedActions"), false);
  assert.equal(hasOrgCapability(org, "u-view", "executeAssignedActions"), false);

  // Viewer cannot participate in chats or write anything
  assert.equal(hasOrgCapability(org, "u-view", "participateInChats"), false);
  assert.equal(hasOrgCapability(org, "u-stranger", "readOrgResources"), false);

  assert.throws(
    () => requireOrgCapability(org, "u-view", "editModels"),
    (err: unknown) => err instanceof HttpsError && err.code === "permission-denied"
  );
});

test("reconcileOrgMembershipState strips non-members and derives superAdmins strictly from roles", () => {
  const reconciled = reconcileOrgMembershipState({
    users: ["u1", "u2", "u3", "u1"],
    superAdmins: ["u1", "u-stale"],
    roles: {
      u1: "admin",
      u2: "member",
      u3: "viewer",
      "u-stale": "admin"
    }
  });

  assert.deepEqual(reconciled.users, ["u1", "u2", "u3"]);
  assert.deepEqual(reconciled.roles, {
    u1: "admin",
    u2: "editor",
    u3: "viewer"
  });
  assert.deepEqual(reconciled.superAdmins, ["u1"]);
  assert.equal(roleGrantsModelEdit("admin"), true);
  assert.equal(roleGrantsModelEdit("editor"), true);
  assert.equal(roleGrantsModelEdit("proposer"), false);
  assert.equal(roleGrantsModelEdit("executor"), false);
  assert.equal(roleGrantsModelEdit("viewer"), false);
});

test("planMemberJoin, planRoleChange, and planMemberRemoval enforce state-machine & last-admin invariants", () => {
  const org = {
    users: ["u-admin", "u-editor"],
    superAdmins: ["u-admin"],
    roles: { "u-admin": "admin", "u-editor": "editor" }
  };

  // Join as proposer -> viewer-level model access directive
  const joinProp = planMemberJoin(org, "u-prop", "proposer");
  assert.equal(joinProp.role, "proposer");
  assert.equal(joinProp.modelAccessAction, "downgrade_to_viewer");
  assert.deepEqual(joinProp.superAdmins, ["u-admin"]);
  assert.equal(joinProp.roles["u-prop"], "proposer");

  // Join as legacy member -> editor + grant_editor
  const joinMember = planMemberJoin(org, "u-mem", "member");
  assert.equal(joinMember.role, "editor");
  assert.equal(joinMember.modelAccessAction, "grant_editor");

  // Non-admin cannot change roles
  assert.throws(
    () => planRoleChange(org, "u-editor", "u-editor", "admin"),
    (err: unknown) => err instanceof HttpsError && err.code === "permission-denied"
  );

  // Last admin cannot be demoted to ANY non-admin role
  for (const targetRole of ["editor", "proposer", "executor", "viewer", "member"] as const) {
    assert.throws(
      () => planRoleChange(org, "u-admin", "u-admin", targetRole),
      (err: unknown) => err instanceof HttpsError && err.code === "failed-precondition"
    );
  }

  // Last admin cannot be removed or leave
  assert.throws(
    () => planMemberRemoval(org, "u-admin", "u-admin"),
    (err: unknown) => err instanceof HttpsError && err.code === "failed-precondition"
  );

  // Non-admin cannot remove another member, but can leave themselves
  assert.throws(
    () => planMemberRemoval(org, "u-editor", "u-admin"),
    (err: unknown) => err instanceof HttpsError && err.code === "permission-denied"
  );
  const selfLeave = planMemberRemoval(org, "u-editor", "u-editor");
  assert.deepEqual(selfLeave.users, ["u-admin"]);
  assert.equal(selfLeave.modelAccessAction, "revoke_all");

  // Promoting second admin unlocks demoting first admin
  const promoted = planRoleChange(org, "u-admin", "u-editor", "admin");
  assert.deepEqual(promoted.superAdmins, ["u-admin", "u-editor"]);
  const demoted = planRoleChange(promoted, "u-editor", "u-admin", "executor");
  assert.deepEqual(demoted.superAdmins, ["u-editor"]);
  assert.equal(demoted.nextRole, "executor");
  assert.equal(demoted.modelAccessAction, "downgrade_to_viewer");
});

test("canProposerCreateAction and canProposerUpdateAction enforce proposer invariants", () => {
  assert.equal(
    canProposerCreateAction(
      { orgId: "o1", initiator: "p1", actionMchState: { value: "initiating" }, completed: false },
      "p1"
    ),
    true
  );
  assert.equal(
    canProposerCreateAction(
      { orgId: "o1", createdBy: "p1", actionMchState: { value: "to_approve" } },
      "p1"
    ),
    true
  );
  // Cannot create directly as approved or done or for someone else
  assert.equal(
    canProposerCreateAction(
      { orgId: "o1", initiator: "p1", actionMchState: { value: "approved" } },
      "p1"
    ),
    false
  );
  assert.equal(
    canProposerCreateAction(
      { orgId: "o1", initiator: "p2", actionMchState: { value: "initiating" } },
      "p1"
    ),
    false
  );
  // Cannot spoof initiator or createdBy when both fields are supplied
  assert.equal(
    canProposerCreateAction(
      { orgId: "o1", createdBy: "p1", initiator: "victim", actionMchState: { value: "initiating" } },
      "p1"
    ),
    false
  );
  assert.equal(
    canProposerCreateAction(
      { orgId: "o1", initiator: "p1", createdBy: "victim", actionMchState: { value: "initiating" } },
      "p1"
    ),
    false
  );

  const existing = {
    orgId: "o1",
    initiator: "p1",
    title: "Solar Roof",
    actionMchState: { value: "initiating" },
    completed: false
  };
  assert.equal(
    canProposerUpdateAction(
      existing,
      { ...existing, title: "Updated Solar Roof", actionMchState: { value: "to_approve" } },
      "p1"
    ),
    true
  );
  // Cannot self-approve or cross-tenant move or edit another proposer's action
  assert.equal(
    canProposerUpdateAction(existing, { ...existing, actionMchState: { value: "approved" } }, "p1"),
    false
  );
  assert.equal(
    canProposerUpdateAction(existing, { ...existing, orgId: "o2" }, "p1"),
    false
  );
  assert.equal(
    canProposerUpdateAction(existing, { ...existing, title: "Hijack" }, "p2"),
    false
  );
  // Cannot edit an already-approved action
  assert.equal(
    canProposerUpdateAction(
      { ...existing, actionMchState: { value: "approved" } },
      { ...existing, actionMchState: { value: "canceled" } },
      "p1"
    ),
    false
  );
});

test("canExecutorUpdateAction enforces assignee, field allowlist, and execution state transitions", () => {
  const existing = {
    orgId: "o1",
    title: "Field Deployment",
    initiator: "p1",
    responsiblePerson: "exec-1",
    accountablePerson: "lead-1",
    estSpending: 5000,
    spentAmount: 1000,
    effortCompletionPercentage: 25,
    impacts: [{ nodeId: "n1", operand: "10" }],
    actionMchState: { value: "approved" },
    completed: false
  };

  // Valid execution update by responsiblePerson
  assert.equal(
    canExecutorUpdateAction(
      existing,
      {
        ...existing,
        effortCompletionPercentage: 100,
        spentAmount: 4200,
        actionMchState: { value: "done" },
        completed: true,
        executionNotes: "Completed on schedule",
        updatedBy: "exec-1"
      },
      "exec-1"
    ),
    true
  );

  // Valid execution update by accountablePerson or assignees array
  assert.equal(
    canExecutorUpdateAction(
      { ...existing, assignees: ["exec-2"] },
      { ...existing, assignees: ["exec-2"], effortCompletionPercentage: 50 },
      "exec-2"
    ),
    true
  );
  assert.equal(
    canExecutorUpdateAction(existing, { ...existing, executionStatus: "in_progress" }, "lead-1"),
    true
  );

  // Unassigned user denied
  assert.equal(
    canExecutorUpdateAction(existing, { ...existing, effortCompletionPercentage: 50 }, "other-exec"),
    false
  );

  // Tampering with non-execution fields (title, impacts, estSpending, responsiblePerson) denied
  assert.equal(
    canExecutorUpdateAction(existing, { ...existing, title: "Tampered" }, "exec-1"),
    false
  );
  assert.equal(
    canExecutorUpdateAction(existing, { ...existing, estSpending: 999999 }, "exec-1"),
    false
  );
  assert.equal(
    canExecutorUpdateAction(existing, { ...existing, impacts: [] }, "exec-1"),
    false
  );

  // Executor cannot approve a pending proposal (`to_approve` -> `approved`)
  const pendingProposal = { ...existing, actionMchState: { value: "to_approve" } };
  assert.equal(
    canExecutorUpdateAction(pendingProposal, { ...pendingProposal, actionMchState: { value: "approved" } }, "exec-1"),
    false
  );
});
