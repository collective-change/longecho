import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import * as clientRbac from "@/utils/rbac";
import * as backendRbac from "../../functions/src/rbac";

describe("Granular RBAC client/backend parity & Firestore rules invariants (todo551)", () => {
  it("keeps canonical role lists, capabilities, and field allowlists identical between client and backend", () => {
    expect([...clientRbac.ORG_ROLES]).toEqual([...backendRbac.ORG_ROLES]);
    expect([...clientRbac.INPUT_ORG_ROLES]).toEqual([...backendRbac.INPUT_ORG_ROLES]);
    expect([...clientRbac.ACTION_EXECUTOR_ALLOWED_FIELDS]).toEqual([...backendRbac.ACTION_EXECUTOR_ALLOWED_FIELDS]);
    expect([...clientRbac.PROPOSER_CREATE_ALLOWED_STATES]).toEqual([...backendRbac.PROPOSER_CREATE_ALLOWED_STATES]);
    expect([...clientRbac.PROPOSER_EDITABLE_PREV_STATES]).toEqual([...backendRbac.PROPOSER_EDITABLE_PREV_STATES]);
    expect([...clientRbac.PROPOSER_EDITABLE_NEXT_STATES]).toEqual([...backendRbac.PROPOSER_EDITABLE_NEXT_STATES]);
    expect([...clientRbac.EXECUTOR_TRANSITION_PREV_STATES]).toEqual([...backendRbac.EXECUTOR_TRANSITION_PREV_STATES]);
    expect([...clientRbac.EXECUTOR_TRANSITION_NEXT_STATES]).toEqual([...backendRbac.EXECUTOR_TRANSITION_NEXT_STATES]);
    expect([...clientRbac.PROTECTED_ORG_BILLING_FIELDS]).toEqual([...backendRbac.PROTECTED_ORG_BILLING_FIELDS]);

    for (const role of clientRbac.ORG_ROLES) {
      expect([...clientRbac.ORG_CAPABILITY_MATRIX[role]]).toEqual([
        ...backendRbac.ORG_CAPABILITY_MATRIX[role]
      ]);
    }
  });

  it("resolves identical roles across granular, legacy, and non-member org documents", () => {
    const orgDocs = [
      null,
      { users: ["u1", "u2"], superAdmins: ["u1"] },
      {
        users: ["u1", "u2", "u3", "u4", "u5", "u6"],
        superAdmins: ["u1"],
        roles: {
          u1: "admin",
          u2: "editor",
          u3: "proposer",
          u4: "executor",
          u5: "viewer",
          u6: "member",
          ghost: "admin"
        }
      }
    ];
    const uids = ["u1", "u2", "u3", "u4", "u5", "u6", "ghost", "stranger", ""];
    for (const org of orgDocs) {
      for (const uid of uids) {
        expect(clientRbac.resolveOrgRole(org, uid)).toBe(backendRbac.resolveOrgRole(org, uid));
        for (const cap of backendRbac.ORG_CAPABILITY_MATRIX.admin) {
          expect(clientRbac.hasOrgCapability(org, uid, cap)).toBe(
            backendRbac.hasOrgCapability(org, uid, cap)
          );
        }
      }
    }
  });

  it("matches proposer and executor action state-machine helpers on client and backend", () => {
    const baseAction = {
      orgId: "org-1",
      initiator: "prop-1",
      responsiblePerson: "exec-1",
      title: "Action",
      estSpending: 100,
      actionMchState: { value: "initiating" },
      completed: false
    };

    expect(clientRbac.canProposerCreateAction(baseAction, "prop-1")).toBe(
      backendRbac.canProposerCreateAction(baseAction, "prop-1")
    );
    const spoofedAction = { ...baseAction, createdBy: "prop-1", initiator: "victim" };
    expect(clientRbac.canProposerCreateAction(spoofedAction, "prop-1")).toBe(false);
    expect(backendRbac.canProposerCreateAction(spoofedAction, "prop-1")).toBe(false);
    expect(
      clientRbac.canProposerUpdateAction(
        baseAction,
        { ...baseAction, actionMchState: { value: "approved" } },
        "prop-1"
      )
    ).toBe(false);

    const approvedAction = { ...baseAction, actionMchState: { value: "approved" } };
    expect(
      clientRbac.canExecutorUpdateAction(
        approvedAction,
        { ...approvedAction, effortCompletionPercentage: 75, actionMchState: { value: "done" }, completed: true },
        "exec-1"
      )
    ).toBe(true);
    expect(
      clientRbac.canExecutorUpdateAction(
        approvedAction,
        { ...approvedAction, title: "Bypassed" },
        "exec-1"
      )
    ).toBe(false);
  });

  it("verifies firestore.rules encodes all 5 roles, billing/role field locks, tension guards, and action guards", () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), "firestore.rules"), "utf8");

    expect(rules).toContain("function orgRoleFromData(orgData, uid)");
    expect(rules).toContain("function protectedOrgBillingKeys()");
    expect(rules).toContain("function isModelEditorUser(modelData)");
    expect(rules).toContain("function canReadModel(modelData)");
    expect(rules).toContain("function canEditModel(modelData)");
    expect(rules).toContain("function canEditTensionsInOrg(orgId)");
    expect(rules).toContain("function canCreateAction(incoming)");
    expect(rules).toContain("function canUpdateAction(existing, incoming)");
    expect(rules).toContain("function canProposerCreateAction(incoming)");
    expect(rules).toContain("function canProposerUpdateAction(existing, incoming)");
    expect(rules).toContain("function canExecutorUpdateAction(existing, incoming)");

    for (const role of ["admin", "editor", "proposer", "executor", "viewer", "member"]) {
      expect(rules).toContain(`"${role}"`);
    }

    // Member doc cannot escalate its own role directly from browser
    expect(rules).toMatch(/match \/members\/\{memberId\}[\s\S]*?!request\.resource\.data\.diff\(resource\.data\)\.affectedKeys\(\)\.hasAny\(\["role"\]\)/);
    // Tensions require admin or editor to write
    expect(rules).toMatch(/match \/tensions\/\{tension\}[\s\S]*?canEditTensionsInOrg\(request\.resource\.data\.orgId\)/);
    // Billing history remains admin-read only
    expect(rules).toMatch(/match \/billingHistory\/\{transactionId\}[\s\S]*?allow read: if isOrgAdmin\(org\);[\s\S]*?allow write: if false;/);
  });
});
