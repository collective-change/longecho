import { test } from "node:test";
import * as assert from "node:assert/strict";
import { HttpsError, CallableRequest } from "firebase-functions/v2/https";
import {
  checkSeatCapacity,
  evaluateUserAccess,
  evaluateInviteAccess,
  enforceInviteValidationRateLimit,
  executeCreateInvitation,
  executeAcceptInvitation,
  executeSetMemberRole,
  executeRemoveMember,
  executeValidateInviteAccess,
  extractClientIp,
  generateInviteToken,
  hashInviteToken,
  INVITE_RATE_LIMIT_MAX_ATTEMPTS,
  EMAIL_INVITE_LOOKUP_LIMIT
} from "./orgMembers";
import { initFeatureFlags, resetFeatureFlags } from "./utils/featureFlags";
import {
  AuditChainHead,
  AuditEventRecord,
  verifyAuditChain
} from "./audit/auditLog";
import { getEmulatorOutbox, clearEmulatorOutbox } from "./notifications/transactionalEmail";

test("checkSeatCapacity enforces seat limits correctly", () => {
  // Free / Community tier default (1 seat limit)
  assert.deepEqual(checkSeatCapacity(1, 0, 1), { allowed: false, remaining: 0 });
  assert.deepEqual(checkSeatCapacity(0, 0, 1), { allowed: true, remaining: 1 });
  assert.deepEqual(checkSeatCapacity(0, 1, 1), { allowed: false, remaining: 0 });

  // Starter tier (5 seat limit)
  assert.deepEqual(checkSeatCapacity(3, 1, 5), { allowed: true, remaining: 1 });
  assert.deepEqual(checkSeatCapacity(4, 1, 5), { allowed: false, remaining: 0 });
  assert.deepEqual(checkSeatCapacity(5, 0, 5), { allowed: false, remaining: 0 });

  // Growth tier (20 seat limit)
  assert.deepEqual(checkSeatCapacity(15, 4, 20), { allowed: true, remaining: 1 });
  assert.deepEqual(checkSeatCapacity(18, 2, 20), { allowed: false, remaining: 0 });

  // Pro tier (50 seat limit)
  assert.deepEqual(checkSeatCapacity(45, 3, 50), { allowed: true, remaining: 2 });

  // Fallback when seatLimit <= 0 defaults to 1
  assert.deepEqual(checkSeatCapacity(1, 0, 0), { allowed: false, remaining: 0 });
});

test("evaluateUserAccess allows active members without requiring invite", async () => {
  const fakeDb = {
    collection(name: string) {
      assert.equal(name, "orgs");
      return {
        where(field: string, op: string, val: string) {
          assert.equal(field, "users");
          assert.equal(op, "array-contains");
          assert.equal(val, "member-uid-1");
          return {
            limit() {
              return {
                async get() {
                  return { empty: false, docs: [{ id: "org-1" }] };
                }
              };
            }
          };
        }
      };
    }
  } as unknown as FirebaseFirestore.Firestore;

  const res = await evaluateUserAccess(fakeDb, "member-uid-1", "user@tzuchi.org.tw");
  assert.deepEqual(res, { allowed: true, isMember: true, hasInvite: false });
});

test("evaluateUserAccess allows invited emails even for new unverified UIDs", async () => {
  const fakeDb = {
    collection(name: string) {
      assert.equal(name, "orgs");
      return {
        where() {
          return {
            limit() {
              return {
                async get() {
                  return { empty: true, docs: [] };
                }
              };
            }
          };
        }
      };
    },
    collectionGroup(name: string) {
      assert.equal(name, "invitations");
      return {
        where(field: string, op: string, val: string) {
          assert.equal(field, "email");
          assert.equal(op, "==");
          assert.equal(val, "invited-person@tzuchi.org.tw");
          return {
            limit() {
              return {
                async get() {
                  return { empty: false, docs: [{ id: "inv-1" }] };
                }
              };
            }
          };
        }
      };
    }
  } as unknown as FirebaseFirestore.Firestore;

  // Case insensitive check
  const res = await evaluateUserAccess(fakeDb, "new-uid", "  Invited-Person@TzuChi.Org.TW  ");
  assert.deepEqual(res, { allowed: true, isMember: false, hasInvite: true });
});

test("evaluateUserAccess rejects uninvited strangers with no org membership", async () => {
  const fakeDb = {
    collection() {
      return {
        where() {
          return {
            limit() {
              return {
                async get() {
                  return { empty: true, docs: [] };
                }
              };
            }
          };
        }
      };
    },
    collectionGroup() {
      return {
        where() {
          return {
            limit() {
              return {
                async get() {
                  return { empty: true, docs: [] };
                }
              };
            }
          };
        }
      };
    }
  } as unknown as FirebaseFirestore.Firestore;

  const res = await evaluateUserAccess(fakeDb, "stranger-uid", "stranger@unknown.com");
  assert.deepEqual(res, { allowed: false, isMember: false, hasInvite: false });
});

function createInviteTestDb(initialDocs: Record<string, Record<string, unknown>> = {}) {
  const docs = new Map<string, Record<string, unknown>>(Object.entries(initialDocs));
  let autoId = 1;

  const makeSnap = (path: string, id: string) => {
    const data = docs.get(path);
    return {
      id,
      exists: Boolean(data),
      data: () => (data ? { ...data } : undefined),
      get: (field: string) => (data ? data[field] : undefined)
    };
  };

  const makeDocRef = (path: string, id: string) => ({
    id,
    path,
    get: async () => makeSnap(path, id),
    set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
      const prev = opts?.merge ? docs.get(path) || {} : {};
      docs.set(path, { ...prev, ...data });
    },
    collection: (sub: string) => makeColRef(`${path}/${sub}`)
  });

  const makeColRef = (colPath: string) => ({
    doc: (id?: string) => {
      const resolvedId = id || `inv-${autoId++}`;
      return makeDocRef(`${colPath}/${resolvedId}`, resolvedId);
    },
    get: async () => {
      const matched = Array.from(docs.entries()).filter(([p]) => {
        if (!p.startsWith(`${colPath}/`)) return false;
        return !p.slice(colPath.length + 1).includes("/");
      });
      return {
        empty: matched.length === 0,
        docs: matched.map(([p, d]) => ({
          id: p.slice(colPath.length + 1),
          data: () => ({ ...d })
        }))
      };
    },
    where: (field: string, op: string, val: unknown) => {
      const runQuery = async (lim?: number) => {
        const matched = Array.from(docs.entries()).filter(([p, d]) => {
          if (!p.startsWith(`${colPath}/`) || p.slice(colPath.length + 1).includes("/")) {
            return false;
          }
          const parts = field.split(".");
          let cur: unknown = d;
          for (const part of parts) {
            cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[part] : undefined;
          }
          if (op === "array-contains") return Array.isArray(cur) && cur.includes(val);
          return cur === val;
        });
        const sliced = typeof lim === "number" ? matched.slice(0, lim) : matched;
        return {
          empty: sliced.length === 0,
          docs: sliced.map(([p, d]) => {
            const id = p.slice(colPath.length + 1);
            return {
              id,
              ref: makeDocRef(p, id),
              data: () => ({ ...d })
            };
          })
        };
      };
      return {
        get: () => runQuery(),
        limit: (n: number) => ({
          get: () => runQuery(n)
        })
      };
    }
  });

  const db = {
    doc: (path: string) => {
      const segs = path.split("/");
      return makeDocRef(path, segs[segs.length - 1]);
    },
    collection: (name: string) => {
      if (name === "orgs") {
        return {
          ...makeColRef("orgs"),
          doc: (orgId: string) => ({
            ...makeDocRef(`orgs/${orgId}`, orgId),
            collection: (sub: string) => makeColRef(`orgs/${orgId}/${sub}`)
          })
        };
      }
      return makeColRef(name);
    },
    collectionGroup: (groupName: string) => ({
      where: (field: string, op: string, val: unknown) => ({
        limit: (n: number) => ({
          get: async () => {
            const matched = Array.from(docs.entries())
              .filter(([p, d]) => {
                const segs = p.split("/");
                return (
                  segs.length >= 2 &&
                  segs[segs.length - 2] === groupName &&
                  (op === "==" ? d[field] === val : false)
                );
              })
              .slice(0, n);
            return {
              empty: matched.length === 0,
              docs: matched.map(([p, d]) => {
                const segs = p.split("/");
                return {
                  id: segs[segs.length - 1],
                  data: () => ({ ...d }),
                  ref: { parent: { parent: { id: segs[1] } } }
                };
              })
            };
          }
        })
      })
    }),
    runTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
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
          cur[leaf] = value;
        }
      };

      const tx = {
        get: async (target: { get: () => Promise<unknown> }) => target.get(),
        set: (ref: { path: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
          const prev = opts?.merge ? docs.get(ref.path) || {} : {};
          docs.set(ref.path, { ...prev, ...data });
        },
        update: (ref: { path: string }, data: Record<string, unknown>) => {
          const prev = { ...(docs.get(ref.path) || {}) };
          for (const [k, v] of Object.entries(data)) {
            applyFieldUpdate(prev, k, v);
          }
          docs.set(ref.path, prev);
        },
        delete: (ref: { path: string }) => {
          docs.delete(ref.path);
        }
      };
      return fn(tx);
    }
  } as unknown as FirebaseFirestore.Firestore;

  return { db, docs };
}

test("evaluateInviteAccess validates cryptographic tokens, composite tokens, expiry, and email mismatch", async () => {
  const token = generateInviteToken();
  const tokenHash = hashInviteToken(token);
  const { db } = createInviteTestDb({
    "orgs/org-1/invitations/inv-1": {
      email: "invitee@tzuchi.org.tw",
      orgId: "org-1",
      role: "member",
      inviteTokenHash: tokenHash
    },
    "orgs/org-1/invitations/inv-expired": {
      email: "expired@tzuchi.org.tw",
      orgId: "org-1",
      role: "member",
      inviteTokenHash: hashInviteToken("expired-secret"),
      expiresAt: "2020-01-01T00:00:00.000Z"
    }
  });

  // 1. O(1) lookup with orgId + invitationId + inviteToken
  const validDirect = await evaluateInviteAccess(db, {
    email: "Invitee@TzuChi.Org.TW",
    orgId: "org-1",
    invitationId: "inv-1",
    inviteToken: token
  });
  assert.deepEqual(validDirect, {
    allowed: true,
    isMember: false,
    hasInvite: true,
    reason: "valid_invite_token",
    orgId: "org-1",
    invitationId: "inv-1"
  });

  // 2. Composite <orgId>.<invitationId>.<secret> token
  const validComposite = await evaluateInviteAccess(db, {
    email: "invitee@tzuchi.org.tw",
    inviteToken: `org-1.inv-1.${token}`
  });
  assert.equal(validComposite.allowed, true);
  assert.equal(validComposite.reason, "valid_invite_token");
  assert.equal(validComposite.orgId, "org-1");

  // 3. Standalone opaque token via inviteTokenHash lookup
  const validStandalone = await evaluateInviteAccess(db, {
    email: "invitee@tzuchi.org.tw",
    inviteToken: token
  });
  assert.equal(validStandalone.allowed, true);
  assert.equal(validStandalone.reason, "valid_invite_token");

  // 4. Invalid token rejected
  const invalidToken = await evaluateInviteAccess(db, {
    email: "invitee@tzuchi.org.tw",
    orgId: "org-1",
    invitationId: "inv-1",
    inviteToken: "wrong-token"
  });
  assert.equal(invalidToken.allowed, false);
  assert.equal(invalidToken.reason, "invite_token_invalid");

  // 5. Email mismatch rejected
  const emailMismatch = await evaluateInviteAccess(db, {
    email: "other@tzuchi.org.tw",
    orgId: "org-1",
    invitationId: "inv-1",
    inviteToken: token
  });
  assert.equal(emailMismatch.allowed, false);
  assert.equal(emailMismatch.reason, "invite_email_mismatch");

  // 6. Expired invitation rejected
  const expired = await evaluateInviteAccess(db, {
    email: "expired@tzuchi.org.tw",
    orgId: "org-1",
    invitationId: "inv-expired",
    inviteToken: "expired-secret"
  });
  assert.equal(expired.allowed, false);
  assert.equal(expired.reason, "invite_expired");

  // 7. Legacy orgId + invitationId + email without token still validates
  const legacyRef = await evaluateInviteAccess(db, {
    email: "invitee@tzuchi.org.tw",
    orgId: "org-1",
    invitationId: "inv-1"
  });
  assert.equal(legacyRef.allowed, true);
  assert.equal(legacyRef.reason, "valid_invite_ref");

  // 8. Email-only lookup succeeds without leaking orgId/invitationId
  const emailOnly = await evaluateInviteAccess(db, {
    email: "invitee@tzuchi.org.tw"
  });
  assert.deepEqual(emailOnly, {
    allowed: true,
    isMember: false,
    hasInvite: true,
    reason: "valid_email_invite"
  });

  // 9. Path traversal / malformed inputs rejected deterministically
  const badPath = await evaluateInviteAccess(db, {
    email: "invitee@tzuchi.org.tw",
    orgId: "org-1/../../evil",
    invitationId: "inv-1"
  });
  assert.equal(badPath.allowed, false);
  assert.equal(badPath.reason, "invalid_input");
});

test("enforceInviteValidationRateLimit throttles excessive unauthenticated checks and resets after window", async () => {
  const { db } = createInviteTestDb();
  let currentNow = 1_700_000_000_000;

  for (let i = 0; i < INVITE_RATE_LIMIT_MAX_ATTEMPTS; i++) {
    await enforceInviteValidationRateLimit(db, "203.0.113.10", () => currentNow);
  }

  await assert.rejects(
    () => enforceInviteValidationRateLimit(db, "203.0.113.10", () => currentNow),
    (err: unknown) => err instanceof HttpsError && err.code === "resource-exhausted"
  );

  // Different IP is unaffected
  await enforceInviteValidationRateLimit(db, "203.0.113.11", () => currentNow);

  // Advance past 15-minute window
  currentNow += 16 * 60 * 1000;
  await enforceInviteValidationRateLimit(db, "203.0.113.10", () => currentNow);
});

test("executeCreateInvitation stores inviteTokenHash (never raw token) and includes inviteToken in email URL", async () => {
  clearEmulatorOutbox();
  const { db, docs } = createInviteTestDb({
    "orgs/org-tc": {
      name: "Tzu Chi",
      users: ["admin-1"],
      superAdmins: ["admin-1"],
      seatLimit: 5
    }
  });

  const res = await executeCreateInvitation(db, {
    uid: "admin-1",
    callerEmail: "admin@tzuchi.org.tw",
    orgId: "org-tc",
    email: "new.invitee@tzuchi.org.tw",
    role: "member",
    locale: "en-us"
  });

  const savedDoc = docs.get(`orgs/org-tc/invitations/${res.invitationId}`);
  assert.ok(savedDoc);
  assert.equal(typeof savedDoc.inviteTokenHash, "string");
  assert.equal(savedDoc.schemaVersion, 2);
  assert.equal(savedDoc.inviteToken, undefined);

  const outbox = getEmulatorOutbox();
  assert.equal(outbox.length, 1);
  const tokenMatch = outbox[0].text.match(/inviteToken=([^&\s]+)/);
  assert.ok(tokenMatch && tokenMatch[1]);
  const rawToken = decodeURIComponent(tokenMatch[1]);
  assert.equal(hashInviteToken(rawToken), savedDoc.inviteTokenHash);
  clearEmulatorOutbox();
});

test("executeCreateInvitation normalizes legacy member role and accepts all 5 canonical RBAC roles", async () => {
  clearEmulatorOutbox();
  const { db, docs } = createInviteTestDb({
    "orgs/org-roles": {
      name: "Role Test Org",
      users: ["admin-1"],
      superAdmins: ["admin-1"],
      roles: { "admin-1": "admin" },
      seatLimit: 20
    }
  });

  const cases: Array<[Parameters<typeof executeCreateInvitation>[1]["role"], string]> = [
    ["member", "editor"],
    ["editor", "editor"],
    ["proposer", "proposer"],
    ["executor", "executor"],
    ["viewer", "viewer"],
    ["admin", "admin"]
  ];

  for (let i = 0; i < cases.length; i++) {
    const [inputRole, expectedRole] = cases[i];
    const res = await executeCreateInvitation(db, {
      uid: "admin-1",
      callerEmail: "admin@tzuchi.org.tw",
      orgId: "org-roles",
      email: `user${i}@tzuchi.org.tw`,
      role: inputRole,
      locale: "en-us"
    });
    const inv = docs.get(`orgs/org-roles/invitations/${res.invitationId}`);
    assert.ok(inv);
    assert.equal(inv.role, expectedRole);
  }
  clearEmulatorOutbox();
});

test("executeAcceptInvitation, executeSetMemberRole, and executeRemoveMember atomically reconcile org, members, and models", async () => {
  const { db, docs } = createInviteTestDb({
    "orgs/org-sync": {
      name: "Sync Org",
      users: ["admin-1"],
      superAdmins: ["admin-1"],
      roles: { "admin-1": "admin" },
      seatLimit: 10
    },
    "orgs/org-sync/members/admin-1": {
      email: "admin@tzuchi.org.tw",
      displayName: "Admin One",
      role: "admin"
    },
    "models/model-sync": {
      name: "Main Model",
      orgId: "org-sync",
      owners: { users: ["admin-1"] },
      editors: { users: ["admin-1"] },
      viewers: { org: ["org-sync"], users: [], emails: [] }
    },
    "orgs/org-sync/invitations/inv-proposer": {
      email: "proposer@tzuchi.org.tw",
      role: "proposer",
      orgId: "org-sync",
      invitedBy: "admin-1"
    }
  });

  // 1. Accept invitation as proposer -> added to org.roles as proposer, member.role=proposer, model viewers.users (NOT editors.users)
  const acceptRes = await executeAcceptInvitation(db, {
    uid: "prop-1",
    email: "proposer@tzuchi.org.tw",
    emailVerified: true,
    displayName: "Proposer One",
    orgId: "org-sync",
    invitationId: "inv-proposer"
  });
  assert.equal(acceptRes.role, "proposer");

  const orgAfterAccept = docs.get("orgs/org-sync")!;
  assert.deepEqual(orgAfterAccept.users, ["admin-1", "prop-1"]);
  assert.deepEqual(orgAfterAccept.superAdmins, ["admin-1"]);
  assert.deepEqual(orgAfterAccept.roles, { "admin-1": "admin", "prop-1": "proposer" });

  const memberAfterAccept = docs.get("orgs/org-sync/members/prop-1")!;
  assert.equal(memberAfterAccept.role, "proposer");

  const modelAfterAccept = docs.get("models/model-sync")!;
  assert.deepEqual((modelAfterAccept.editors as { users: string[] }).users, ["admin-1"]);
  assert.deepEqual((modelAfterAccept.viewers as { users: string[] }).users, ["prop-1"]);
  assert.equal(docs.get("orgs/org-sync/invitations/inv-proposer"), undefined);

  // 2. Non-admin cannot change roles
  await assert.rejects(
    () => executeSetMemberRole(db, { uid: "prop-1", orgId: "org-sync", memberId: "prop-1", role: "admin" }),
    (err: unknown) => err instanceof HttpsError && err.code === "permission-denied"
  );

  // 3. Admin promotes prop-1 -> editor: gains editors.users
  const promoteToEditor = await executeSetMemberRole(db, {
    uid: "admin-1",
    orgId: "org-sync",
    memberId: "prop-1",
    role: "editor"
  });
  assert.equal(promoteToEditor.previousRole, "proposer");
  assert.equal(promoteToEditor.nextRole, "editor");
  assert.equal(docs.get("orgs/org-sync/members/prop-1")!.role, "editor");
  assert.deepEqual((docs.get("models/model-sync")!.editors as { users: string[] }).users, ["admin-1", "prop-1"]);

  // 4. Admin switches prop-1 -> executor: removed from editors.users, added to viewers.users
  const switchToExecutor = await executeSetMemberRole(db, {
    uid: "admin-1",
    orgId: "org-sync",
    memberId: "prop-1",
    role: "executor"
  });
  assert.equal(switchToExecutor.nextRole, "executor");
  assert.equal(docs.get("orgs/org-sync/members/prop-1")!.role, "executor");
  assert.deepEqual((docs.get("models/model-sync")!.editors as { users: string[] }).users, ["admin-1"]);
  assert.deepEqual((docs.get("models/model-sync")!.viewers as { users: string[] }).users, ["prop-1"]);

  // 5. Last admin cannot demote or remove themselves
  await assert.rejects(
    () => executeSetMemberRole(db, { uid: "admin-1", orgId: "org-sync", memberId: "admin-1", role: "viewer" }),
    (err: unknown) => err instanceof HttpsError && err.code === "failed-precondition"
  );
  await assert.rejects(
    () => executeRemoveMember(db, { uid: "admin-1", orgId: "org-sync", memberId: "admin-1" }),
    (err: unknown) => err instanceof HttpsError && err.code === "failed-precondition"
  );

  // 6. Removing prop-1 revokes org membership, member doc, and all model access arrays
  await executeRemoveMember(db, { uid: "admin-1", orgId: "org-sync", memberId: "prop-1" });
  assert.deepEqual(docs.get("orgs/org-sync")!.users, ["admin-1"]);
  assert.deepEqual(docs.get("orgs/org-sync")!.roles, { "admin-1": "admin" });
  assert.equal(docs.get("orgs/org-sync/members/prop-1"), undefined);
  assert.deepEqual((docs.get("models/model-sync")!.editors as { users: string[] }).users, ["admin-1"]);
  assert.deepEqual((docs.get("models/model-sync")!.viewers as { users: string[] }).users, []);

  // 7. todo565: Atomic audit trail recorded only the 4 committed transitions (never the 3 rejected calls)
  const auditEntries = Array.from(docs.entries())
    .filter(([p]) => p.startsWith("orgs/org-sync/auditLogs/"))
    .map(([, d]) => d as unknown as AuditEventRecord)
    .sort((a, b) => a.sequence - b.sequence);
  assert.deepEqual(
    auditEntries.map((e) => e.action),
    ["member.joined", "role.changed", "role.changed", "member.removed"]
  );
  const auditHead = docs.get("orgs/org-sync/auditChain/head") as unknown as AuditChainHead;
  assert.deepEqual(verifyAuditChain(auditEntries, { expectedHead: auditHead }), {
    valid: true,
    checkedCount: 4
  });
});

test("MIPA-18: evaluateInviteAccess email-only lookup skips expired invites when an active invite exists", async () => {
  assert.equal(EMAIL_INVITE_LOOKUP_LIMIT, 10);
  const { db } = createInviteTestDb({
    "orgs/org-expired/invitations/inv-old": {
      email: "multi@tzuchi.org.tw",
      orgId: "org-expired",
      role: "editor",
      expiresAt: "2020-01-01T00:00:00.000Z"
    },
    "orgs/org-active/invitations/inv-new": {
      email: "multi@tzuchi.org.tw",
      orgId: "org-active",
      role: "editor",
      expiresAt: "2099-01-01T00:00:00.000Z"
    },
    "orgs/org-only-expired/invitations/inv-dead": {
      email: "onlyexpired@tzuchi.org.tw",
      orgId: "org-only-expired",
      role: "editor",
      expiresAt: "2020-01-01T00:00:00.000Z"
    }
  });

  const activeRes = await evaluateInviteAccess(db, { email: "multi@tzuchi.org.tw" });
  assert.equal(activeRes.allowed, true);
  assert.equal(activeRes.hasInvite, true);
  assert.equal(activeRes.reason, "valid_email_invite");

  const expiredRes = await evaluateInviteAccess(db, { email: "onlyexpired@tzuchi.org.tw" });
  assert.equal(expiredRes.allowed, false);
  assert.equal(expiredRes.hasInvite, false);
  assert.equal(expiredRes.reason, "invite_expired");
});

test("MIPA-18: executeAcceptInvitation rejects expired invitations and accepts unexpired ones", async () => {
  const { db } = createInviteTestDb({
    "orgs/org-exp": {
      name: "Exp Org",
      users: ["admin-1"],
      superAdmins: ["admin-1"],
      roles: { "admin-1": "admin" },
      seatLimit: 5
    },
    "orgs/org-exp/invitations/inv-expired": {
      email: "invitee@tzuchi.org.tw",
      role: "editor",
      orgId: "org-exp",
      expiresAt: 1_000_000
    },
    "orgs/org-exp/invitations/inv-valid": {
      email: "invitee@tzuchi.org.tw",
      role: "editor",
      orgId: "org-exp",
      expiresAt: 2_000_000_000_000
    }
  });

  await assert.rejects(
    () =>
      executeAcceptInvitation(db, {
        uid: "user-1",
        email: "invitee@tzuchi.org.tw",
        emailVerified: true,
        orgId: "org-exp",
        invitationId: "inv-expired",
        nowMs: 1_700_000_000_000
      }),
    (err: unknown) => err instanceof HttpsError && err.code === "failed-precondition"
  );

  const okRes = await executeAcceptInvitation(db, {
    uid: "user-1",
    email: "invitee@tzuchi.org.tw",
    emailVerified: true,
    orgId: "org-exp",
    invitationId: "inv-valid",
    nowMs: 1_700_000_000_000
  });
  assert.equal(okRes.orgId, "org-exp");
  assert.equal(okRes.role, "editor");
});

test("MIPA-18: extractClientIp normalizes x-forwarded-for and strips ::ffff: IPv4-mapped IPv6 prefixes", () => {
  const mkReq = (rawRequest: unknown) => ({ rawRequest } as unknown as CallableRequest);
  assert.equal(
    extractClientIp(mkReq({ headers: { "x-forwarded-for": "::ffff:203.0.113.42, 10.0.0.1" } })),
    "203.0.113.42"
  );
  assert.equal(extractClientIp(mkReq({ ip: "::FFFF:198.51.100.7" })), "198.51.100.7");
  assert.equal(extractClientIp(mkReq(undefined)), "unknown");
});

test("MIPA-18: executeValidateInviteAccess enforces rate limits, blocks auth-without-email probing, and honors feature flag", async () => {
  const { db } = createInviteTestDb({
    "orgs/org-1/invitations/inv-1": {
      email: "invited@tzuchi.org.tw",
      orgId: "org-1",
      role: "editor"
    }
  });
  const now = () => 1_700_000_000_000;

  try {
    // 1. Unauthenticated caller with valid invite succeeds server-side
    const allowedRes = await executeValidateInviteAccess(
      db,
      {
        isAuthenticated: false,
        clientIp: "203.0.113.99",
        data: { email: "invited@tzuchi.org.tw" }
      },
      { now }
    );
    assert.equal(allowedRes.allowed, true);
    assert.equal(allowedRes.hasInvite, true);

    // 2. Unauthenticated caller with uninvited email is denied
    const deniedRes = await executeValidateInviteAccess(
      db,
      {
        isAuthenticated: false,
        clientIp: "203.0.113.99",
        data: { email: "stranger@example.com" }
      },
      { now }
    );
    assert.equal(deniedRes.allowed, false);
    assert.equal(deniedRes.reason, "not_invited");

    // 3. Authenticated caller WITHOUT email claim CANNOT probe another user's invited email
    const probeRes = await executeValidateInviteAccess(
      db,
      {
        authUid: "anon-or-no-email-uid",
        authEmail: "",
        isAuthenticated: true,
        clientIp: "203.0.113.99",
        data: { email: "invited@tzuchi.org.tw" }
      },
      { now }
    );
    assert.equal(probeRes.allowed, false);
    assert.equal(probeRes.reason, "invalid_input");

    // 4. Rate limit exhausts after remaining unauthenticated attempts
    for (let i = 2; i < INVITE_RATE_LIMIT_MAX_ATTEMPTS; i++) {
      await executeValidateInviteAccess(
        db,
        {
          isAuthenticated: false,
          clientIp: "203.0.113.99",
          data: { email: "invited@tzuchi.org.tw" }
        },
        { now }
      );
    }
    await assert.rejects(
      () =>
        executeValidateInviteAccess(
          db,
          {
            isAuthenticated: false,
            clientIp: "203.0.113.99",
            data: { email: "invited@tzuchi.org.tw" }
          },
          { now }
        ),
      (err: unknown) => err instanceof HttpsError && err.code === "resource-exhausted"
    );

    // 5. Feature flag disabled fails closed with failed-precondition
    initFeatureFlags({
      flags: { controlledInviteValidation: { enabled: false, default: false } }
    });
    await assert.rejects(
      () =>
        executeValidateInviteAccess(
          db,
          {
            isAuthenticated: false,
            clientIp: "203.0.113.100",
            data: { email: "invited@tzuchi.org.tw" }
          },
          { now }
        ),
      (err: unknown) => err instanceof HttpsError && err.code === "failed-precondition"
    );
  } finally {
    resetFeatureFlags();
  }
});
