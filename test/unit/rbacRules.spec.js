import { describe, it, beforeAll, afterAll } from "vitest";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import fs from "node:fs";
import path from "node:path";
import { doc, getDoc, setDoc, updateDoc, deleteDoc } from "firebase/firestore";

describe("todo551: Granular RBAC Firestore Rules Matrix (Emulator Verified)", { timeout: 60000 }, () => {
  let testEnv;

  beforeAll(async () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), "firestore.rules"), "utf8");
    testEnv = await initializeTestEnvironment({
      projectId: "demo-mipa-rbac",
      firestore: {
        host: "127.0.0.1",
        port: 5002,
        rules
      }
    });
  }, 60000);

  afterAll(async () => {
    if (testEnv) {
      await testEnv.cleanup();
    }
  }, 30000);

  it("enforces Admin, Editor, Proposer, Executor, and Viewer permissions across orgs, models, tensions, actions, and chats", async () => {
    await testEnv.clearFirestore();
    const orgId = `org-rbac-${Date.now()}`;
    const modelId = `model-rbac-${Date.now()}`;

    await testEnv.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, `orgs/${orgId}`), {
        name: "Tzu Chi Relief",
        users: ["admin-1", "editor-1", "proposer-1", "executor-1", "viewer-1"],
        superAdmins: ["admin-1"],
        roles: {
          "admin-1": "admin",
          "editor-1": "editor",
          "proposer-1": "proposer",
          "executor-1": "executor",
          "viewer-1": "viewer"
        },
        seatLimit: 20,
        subscriptionTier: "growth"
      });
      for (const [uid, role] of [
        ["admin-1", "admin"],
        ["editor-1", "editor"],
        ["proposer-1", "proposer"],
        ["executor-1", "executor"],
        ["viewer-1", "viewer"]
      ]) {
        await setDoc(doc(db, `orgs/${orgId}/members/${uid}`), {
          email: `${uid}@tzuchi.org.tw`,
          displayName: uid,
          role
        });
      }
      await setDoc(doc(db, `orgs/${orgId}/billingHistory/tx-1`), {
        amount: 9900,
        currency: "USD"
      });
      await setDoc(doc(db, `models/${modelId}`), {
        name: "Main Model",
        orgId,
        isPublic: false,
        owners: { users: ["admin-1"] },
        editors: { users: ["admin-1", "editor-1"] },
        viewers: { org: [orgId], users: ["proposer-1", "executor-1", "viewer-1"], emails: [] }
      });
      await setDoc(doc(db, `models/${modelId}/nodes/node-1`), {
        name: "Cash",
        symbol: "cash",
        symbolFormula: "100"
      });
      await setDoc(doc(db, `tensions/tension-1`), {
        orgId,
        modelId,
        title: "Volunteer bottleneck",
        status: "active"
      });
      await setDoc(doc(db, `actions/action-prop-own`), {
        orgId,
        title: "Proposer Draft",
        initiator: "proposer-1",
        actionMchState: { value: "initiating" },
        completed: false,
        estSpending: 500
      });
      await setDoc(doc(db, `actions/action-exec-assigned`), {
        orgId,
        title: "Approved Field Action",
        initiator: "editor-1",
        responsiblePerson: "executor-1",
        actionMchState: { value: "approved" },
        completed: false,
        estSpending: 2000,
        spentAmount: 200,
        effortCompletionPercentage: 10,
        impacts: []
      });
      await setDoc(doc(db, `actions/action-pending-assigned`), {
        orgId,
        title: "Pending Approval Action",
        initiator: "proposer-1",
        responsiblePerson: "executor-1",
        actionMchState: { value: "to_approve" },
        completed: false
      });
      await setDoc(doc(db, `chats/chat-org`), {
        orgId,
        membersOnly: false,
        members: ["admin-1", "editor-1", "proposer-1", "executor-1", "viewer-1"]
      });
    });

    const adminDb = testEnv.authenticatedContext("admin-1", { email: "admin-1@tzuchi.org.tw" }).firestore();
    const editorDb = testEnv.authenticatedContext("editor-1", { email: "editor-1@tzuchi.org.tw" }).firestore();
    const proposerDb = testEnv.authenticatedContext("proposer-1", { email: "proposer-1@tzuchi.org.tw" }).firestore();
    const executorDb = testEnv.authenticatedContext("executor-1", { email: "executor-1@tzuchi.org.tw" }).firestore();
    const viewerDb = testEnv.authenticatedContext("viewer-1", { email: "viewer-1@tzuchi.org.tw" }).firestore();
    const strangerDb = testEnv.authenticatedContext("stranger-1", { email: "stranger@other.org" }).firestore();

    // 1. Org settings, billingHistory, and member role immutability
    await assertSucceeds(updateDoc(doc(adminDb, `orgs/${orgId}`), { goal: "Updated Goal" }));
    await assertSucceeds(getDoc(doc(adminDb, `orgs/${orgId}/billingHistory/tx-1`)));
    await assertFails(updateDoc(doc(adminDb, `orgs/${orgId}`), { seatLimit: 999 }));
    await assertFails(updateDoc(doc(adminDb, `orgs/${orgId}`), { roles: { "viewer-1": "admin" } }));

    for (const db of [editorDb, proposerDb, executorDb, viewerDb, strangerDb]) {
      await assertFails(updateDoc(doc(db, `orgs/${orgId}`), { goal: "Hijack" }));
      await assertFails(getDoc(doc(db, `orgs/${orgId}/billingHistory/tx-1`)));
      await assertFails(deleteDoc(doc(db, `orgs/${orgId}`)));
    }

    // Members cannot escalate their own role in orgs/{orgId}/members/{uid}
    await assertSucceeds(updateDoc(doc(viewerDb, `orgs/${orgId}/members/viewer-1`), { displayName: "Viewer Name" }));
    await assertFails(updateDoc(doc(viewerDb, `orgs/${orgId}/members/viewer-1`), { role: "admin" }));

    // 2. Models, nodes, and tensions: Admin & Editor can write; Proposer/Executor/Viewer are read-only
    await assertSucceeds(updateDoc(doc(editorDb, `models/${modelId}`), { name: "Edited Model" }));
    await assertFails(updateDoc(doc(editorDb, `models/${modelId}`), { orgId: "other-org" }));
    await assertSucceeds(setDoc(doc(editorDb, `models/${modelId}/nodes/node-2`), { name: "Reserve", symbol: "res" }));
    await assertSucceeds(setDoc(doc(editorDb, `tensions/tension-2`), { orgId, modelId, title: "New Tension" }));
    await assertSucceeds(updateDoc(doc(editorDb, `tensions/tension-1`), { title: "Updated Tension" }));

    for (const db of [proposerDb, executorDb, viewerDb]) {
      await assertSucceeds(getDoc(doc(db, `models/${modelId}`)));
      await assertSucceeds(getDoc(doc(db, `models/${modelId}/nodes/node-1`)));
      await assertSucceeds(getDoc(doc(db, `tensions/tension-1`)));

      await assertFails(updateDoc(doc(db, `models/${modelId}`), { name: "Blocked" }));
      await assertFails(setDoc(doc(db, `models/${modelId}/nodes/node-bad`), { name: "Blocked" }));
      await assertFails(setDoc(doc(db, `tensions/tension-bad`), { orgId, title: "Blocked" }));
      await assertFails(updateDoc(doc(db, `tensions/tension-1`), { title: "Blocked" }));
      await assertFails(deleteDoc(doc(db, `tensions/tension-1`)));
    }

    // 3. Action Proposer: can create/submit own drafts, cannot self-approve, cannot edit others or delete
    await assertSucceeds(
      setDoc(doc(proposerDb, `actions/action-prop-new`), {
        orgId,
        title: "New Proposal",
        initiator: "proposer-1",
        actionMchState: { value: "to_approve" },
        completed: false
      })
    );
    await assertSucceeds(
      updateDoc(doc(proposerDb, `actions/action-prop-own`), {
        title: "Refined Draft",
        actionMchState: { value: "to_approve" }
      })
    );
    await assertFails(
      setDoc(doc(proposerDb, `actions/action-prop-autoapprove`), {
        orgId,
        title: "Self Approved",
        initiator: "proposer-1",
        actionMchState: { value: "approved" }
      })
    );
    await assertFails(
      setDoc(doc(proposerDb, `actions/action-prop-spoof`), {
        orgId,
        title: "Spoofed Initiator",
        createdBy: "proposer-1",
        initiator: "admin-1",
        actionMchState: { value: "initiating" }
      })
    );
    await assertFails(
      updateDoc(doc(proposerDb, `actions/action-prop-own`), {
        actionMchState: { value: "approved" }
      })
    );
    await assertFails(
      updateDoc(doc(proposerDb, `actions/action-exec-assigned`), {
        title: "Other Action"
      })
    );
    await assertFails(deleteDoc(doc(proposerDb, `actions/action-prop-own`)));

    // 4. Action Executor: can update execution status/actuals on assigned approved actions only
    await assertSucceeds(
      updateDoc(doc(executorDb, `actions/action-exec-assigned`), {
        effortCompletionPercentage: 100,
        spentAmount: 1850,
        actionMchState: { value: "done" },
        completed: true,
        executionNotes: "Delivered"
      })
    );
    await assertFails(
      updateDoc(doc(executorDb, `actions/action-exec-assigned`), {
        title: "Tampered Title"
      })
    );
    await assertFails(
      updateDoc(doc(executorDb, `actions/action-exec-assigned`), {
        estSpending: 99999
      })
    );
    await assertFails(
      updateDoc(doc(executorDb, `actions/action-pending-assigned`), {
        actionMchState: { value: "approved" }
      })
    );
    await assertFails(
      updateDoc(doc(executorDb, `actions/action-prop-own`), {
        effortCompletionPercentage: 50
      })
    );
    await assertFails(
      setDoc(doc(executorDb, `actions/action-exec-create`), {
        orgId,
        title: "Executor Created",
        initiator: "executor-1"
      })
    );
    await assertFails(deleteDoc(doc(executorDb, `actions/action-exec-assigned`)));

    // 5. Viewer: strictly read-only across actions & chats
    await assertSucceeds(getDoc(doc(viewerDb, `actions/action-exec-assigned`)));
    await assertSucceeds(getDoc(doc(viewerDb, `chats/chat-org`)));
    await assertFails(
      setDoc(doc(viewerDb, `actions/action-viewer`), {
        orgId,
        title: "Blocked",
        initiator: "viewer-1"
      })
    );
    await assertFails(updateDoc(doc(viewerDb, `actions/action-exec-assigned`), { notes: "Blocked" }));
    await assertFails(updateDoc(doc(viewerDb, `chats/chat-org`), { lastMessage: "Blocked" }));

    // 6. Editor can approve & delete actions
    await assertSucceeds(
      updateDoc(doc(editorDb, `actions/action-pending-assigned`), {
        actionMchState: { value: "approved" }
      })
    );
    await assertSucceeds(deleteDoc(doc(editorDb, `actions/action-prop-own`)));

    // 7. todo565: Immutable org auditLogs & auditChain (admin read-only; all clients write-denied) & actor spoofing guard
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, `orgs/${orgId}/auditLogs/evt-seed-1`), {
        sequence: 1,
        action: "role.changed"
      });
      await setDoc(doc(db, `orgs/${orgId}/auditChain/head`), {
        lastSequence: 1
      });
    });

    await assertSucceeds(getDoc(doc(adminDb, `orgs/${orgId}/auditLogs/evt-seed-1`)));
    await assertSucceeds(getDoc(doc(adminDb, `orgs/${orgId}/auditChain/head`)));
    await assertFails(setDoc(doc(adminDb, `orgs/${orgId}/auditLogs/evt-forged`), { sequence: 2 }));
    await assertFails(updateDoc(doc(adminDb, `orgs/${orgId}/auditLogs/evt-seed-1`), { action: "tampered" }));
    await assertFails(deleteDoc(doc(adminDb, `orgs/${orgId}/auditLogs/evt-seed-1`)));
    await assertFails(updateDoc(doc(adminDb, `orgs/${orgId}/auditChain/head`), { lastSequence: 0 }));

    for (const db of [editorDb, proposerDb, executorDb, viewerDb, strangerDb]) {
      await assertFails(getDoc(doc(db, `orgs/${orgId}/auditLogs/evt-seed-1`)));
      await assertFails(getDoc(doc(db, `orgs/${orgId}/auditChain/head`)));
      await assertFails(setDoc(doc(db, `orgs/${orgId}/auditLogs/evt-forged`), { sequence: 2 }));
    }

    // Actor provenance guard blocks updatedBy spoofing on models
    await assertFails(
      updateDoc(doc(editorDb, `models/${modelId}`), {
        name: "Spoofed Model",
        updatedBy: "admin-1"
      })
    );
    await assertSucceeds(
      updateDoc(doc(editorDb, `models/${modelId}`), {
        name: "Attributed Model",
        updatedBy: "editor-1"
      })
    );
  }, 60000);
});
