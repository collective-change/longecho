import { test } from "node:test";
import * as assert from "node:assert/strict";
import { HttpsError } from "firebase-functions/v2/https";
import {
  checkSeatCapacity,
  evaluateUserAccess,
  evaluateInviteAccess,
  enforceInviteValidationRateLimit,
  executeCreateInvitation,
  generateInviteToken,
  hashInviteToken,
  INVITE_RATE_LIMIT_MAX_ATTEMPTS
} from "./orgMembers";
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
    where: (field: string, op: string, val: unknown) => ({
      limit: (n: number) => ({
        get: async () => {
          const matched = Array.from(docs.entries())
            .filter(([p, d]) => {
              if (!p.startsWith(`${colPath}/`) || p.slice(colPath.length + 1).includes("/")) {
                return false;
              }
              const cur = d[field];
              if (op === "array-contains") return Array.isArray(cur) && cur.includes(val);
              return cur === val;
            })
            .slice(0, n);
          return {
            empty: matched.length === 0,
            docs: matched.map(([p, d]) => ({
              id: p.slice(colPath.length + 1),
              data: () => ({ ...d })
            }))
          };
        }
      })
    })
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
      const tx = {
        get: async (target: { get: () => Promise<unknown> }) => target.get(),
        set: (ref: { path: string }, data: Record<string, unknown>) => {
          docs.set(ref.path, { ...data });
        },
        update: (ref: { path: string }, data: Record<string, unknown>) => {
          const prev = docs.get(ref.path) || {};
          docs.set(ref.path, { ...prev, ...data });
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
