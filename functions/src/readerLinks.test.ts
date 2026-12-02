import { test, beforeEach, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { CallableRequest, HttpsError } from "firebase-functions/v2/https";
import {
  DECISION_TOKEN_BYTES,
  DEFAULT_MODEL_LINK_EXPIRY_HOURS,
  generateDecisionToken,
  hashDecisionToken,
  isValidDecisionTokenFormat,
  createGetDecisionShareHandler,
  executeCreateDecisionShare,
  executeListDecisionShares,
  executeRevokeDecisionShare,
  executeGetDecisionShare,
  executeSendModelViewerInvite,
  executeRedeemModelReaderLink,
  executeRequestMoreAccess,
  signModelReaderToken,
  verifyModelReaderToken,
  ReaderAuthAdapter
} from "./readerLinks";
import { InMemoryRateLimitStore, RATE_LIMIT_POLICIES } from "./middleware/rateLimit";
import { clearEmulatorOutbox, getEmulatorOutbox } from "./notifications/transactionalEmail";

// ---------------------------------------------------------------------------
// Minimal in-memory Firestore double. Records every path that is read so the
// tests can prove no token path ever touches models/{id}/nodes.
// ---------------------------------------------------------------------------
type Doc = Record<string, unknown>;

class FakeDb {
  store = new Map<string, Doc>();
  reads: string[] = [];
  writes: { path: string; data: Doc }[] = [];

  seed(path: string, data: Doc) {
    this.store.set(path, JSON.parse(JSON.stringify(data)));
  }

  collection(name: string) {
    return new FakeCollection(this, name);
  }
}

class FakeCollection {
  private filters: [string, unknown][] = [];
  constructor(private db: FakeDb, private path: string) {}

  doc(id: string) {
    return new FakeDocRef(this.db, `${this.path}/${id}`, id);
  }

  where(field: string, _op: string, value: unknown) {
    const c = new FakeCollection(this.db, this.path);
    c.filters = [...this.filters, [field, value]];
    return c;
  }

  limit() {
    return this;
  }

  async get() {
    this.db.reads.push(`${this.path}/*`);
    const prefix = `${this.path}/`;
    const docs = [...this.db.store.entries()]
      .filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
      .filter(([, d]) => this.filters.every(([f, v]) => d[f] === v))
      .map(([p, d]) => ({ id: p.slice(prefix.length), data: () => ({ ...d }) }));
    return { docs, empty: docs.length === 0, size: docs.length };
  }

  async add(data: Doc) {
    const id = `auto-${Math.random().toString(36).slice(2)}`;
    this.db.store.set(`${this.path}/${id}`, data);
    return { id };
  }
}

class FakeDocRef {
  constructor(private db: FakeDb, private path: string, public id: string) {}

  async get() {
    this.db.reads.push(this.path);
    const d = this.db.store.get(this.path);
    return { exists: d !== undefined, id: this.id, data: () => (d ? { ...d } : undefined) };
  }

  collection(name: string) {
    return new FakeCollection(this.db, `${this.path}/${name}`);
  }

  async create(data: Doc) {
    if (this.db.store.has(this.path)) {
      throw Object.assign(new Error("ALREADY_EXISTS"), { code: 6 });
    }
    this.db.writes.push({ path: this.path, data });
    this.db.store.set(this.path, { ...data });
  }

  async set(data: Doc, opts?: { merge?: boolean }) {
    this.db.writes.push({ path: this.path, data });
    const prev = opts?.merge ? this.db.store.get(this.path) || {} : {};
    this.db.store.set(this.path, { ...prev, ...JSON.parse(JSON.stringify(data)) });
  }

  async update(data: Doc) {
    this.db.writes.push({ path: this.path, data });
    const prev = this.db.store.get(this.path) || {};
    const next = JSON.parse(JSON.stringify(prev)) as Doc;
    for (const [k, v] of Object.entries(data)) {
      if (k === "viewers.emails") {
        // FieldValue.arrayUnion sentinel: pull the elements it carries.
        const elements = ((v as { elements?: unknown[] }).elements ??
          (v as { _elements?: unknown[] })._elements ??
          []) as unknown[];
        const viewers = (next.viewers as Doc) || {};
        const emails = Array.isArray(viewers.emails) ? (viewers.emails as unknown[]) : [];
        viewers.emails = [...new Set([...emails, ...elements])];
        next.viewers = viewers;
      } else {
        next[k] = v;
      }
    }
    this.db.store.set(this.path, next);
  }
}

const asDb = (db: FakeDb) => db as unknown as Firestore;

const SECRET = "test-only-signing-secret";
const OWNER = "owner-uid";
const EDITOR = "editor-uid";
const STRANGER = "stranger-uid";
const READER = "recipient@example.org"
const MODEL = "model-1";
const ORG = "org-1";

// Fields that must never reach a decision-link reader.
const SECRET_MARKERS = [
  "SECRET-NOTE",
  "SECRET-FORMULA",
  "owner-person-uid",
  "987654321",
  "123456789",
  "Cash Reserves Node"
];

function seedModel(db: FakeDb, extra: Doc = {}) {
  db.seed(`models/${MODEL}`, {
    name: "Relief Logistics",
    orgId: ORG,
    owners: { users: [OWNER] },
    editors: { users: [EDITOR] },
    viewers: { users: [], emails: [] },
    ...extra
  });
  db.seed(`orgs/${ORG}`, { name: "Example Org" });
  db.seed("actions/a1", {
    orgId: ORG,
    title: "Train volunteers",
    actionLeverage: 4.2,
    notes: "SECRET-NOTE",
    description: "SECRET-NOTE",
    outstandingDirectCosts: 987654321,
    outstandingSpending: 123456789,
    responsiblePersons: ["owner-person-uid"],
    owner: "owner-person-uid",
    formula: "SECRET-FORMULA"
  });
  db.seed("actions/a2", { orgId: ORG, title: "Pre-position supplies", actionLeverage: 9.1 });
  db.seed("actions/other", { orgId: "org-other", title: "Not ours", actionLeverage: 99 });
  db.seed(`models/${MODEL}/nodes/n1`, { name: "Cash Reserves Node", formula: "SECRET-FORMULA" });
}

// Capture everything written to the console (firebase-functions' logger writes there too).
let captured: string[] = [];
const originals: Record<string, (...a: unknown[]) => void> = {};
const METHODS = ["log", "info", "warn", "error", "debug"] as const;

beforeEach(() => {
  captured = [];
  for (const m of METHODS) {
    originals[m] = console[m] as (...a: unknown[]) => void;
    (console as unknown as Record<string, unknown>)[m] = (...args: unknown[]) => {
      captured.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    };
  }
  clearEmulatorOutbox();
});

afterEach(() => {
  for (const m of METHODS) {
    (console as unknown as Record<string, unknown>)[m] = originals[m];
  }
});

function assertNotLogged(secret: string) {
  for (const line of captured) {
    assert.ok(!line.includes(secret), "a token value appeared in a log line");
  }
}

async function rejectsWithReason(p: Promise<unknown>, reason: string, messageFragment: string) {
  await assert.rejects(p, (err: unknown) => {
    const e = err as { details?: { reason?: string }; message?: string };
    assert.equal(e.details?.reason, reason);
    assert.match(String(e.message), new RegExp(messageFragment, "i"));
    return true;
  });
}

// ---------------------------------------------------------------------------
// Decision link
// ---------------------------------------------------------------------------

test("decision token: >= 120 bits from the CSPRNG, base64url, unique", () => {
  assert.ok(DECISION_TOKEN_BYTES * 8 >= 120);
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const t = generateDecisionToken();
    assert.equal(Buffer.from(t, "base64url").length, DECISION_TOKEN_BYTES);
    assert.ok(isValidDecisionTokenFormat(t));
    seen.add(t);
  }
  assert.equal(seen.size, 200);
  assert.equal(isValidDecisionTokenFormat("short"), false);
  assert.equal(isValidDecisionTokenFormat("a/b".repeat(10)), false);
});

test("decision link: the row stores only the SHA-256 of the token, never the token", async () => {
  const db = new FakeDb();
  seedModel(db);
  const res = await executeCreateDecisionShare(asDb(db), {
    uid: EDITOR,
    modelId: MODEL,
    baseUrl: "https://example.org"
  });

  const expectedId = createHash("sha256").update(res.token).digest("hex");
  assert.equal(res.shareId, expectedId);
  assert.equal(hashDecisionToken(res.token), expectedId);
  assert.equal(res.url, `https://example.org/share/${res.token}`);

  const row = db.store.get(`shares/${expectedId}`);
  assert.ok(row, "share row written under the hash");
  assert.ok(!JSON.stringify(row).includes(res.token), "token not stored in the row");
  assert.equal(row.modelId, MODEL);
  assert.equal(row.createdBy, EDITOR);
  assert.equal(row.revoked, false);
  assert.ok(typeof row.expiresAt === "string");
  for (const key of db.store.keys()) {
    assert.ok(!key.includes(res.token), "token not used as any document path");
  }

  // Listing never returns the token.
  const listed = await executeListDecisionShares(asDb(db), { uid: EDITOR, modelId: MODEL });
  assert.equal(listed.shares.length, 1);
  assert.ok(!JSON.stringify(listed).includes(res.token));

  assertNotLogged(res.token);
});

test("decision link: only editors/owners may create, list or revoke", async () => {
  const db = new FakeDb();
  seedModel(db);
  await assert.rejects(
    executeCreateDecisionShare(asDb(db), { uid: STRANGER, modelId: MODEL }),
    /Only model editors/
  );
  const res = await executeCreateDecisionShare(asDb(db), { uid: OWNER, modelId: MODEL });
  await assert.rejects(
    executeListDecisionShares(asDb(db), { uid: STRANGER, modelId: MODEL }),
    /Only model editors/
  );
  await assert.rejects(
    executeRevokeDecisionShare(asDb(db), { uid: STRANGER, shareId: res.shareId }),
    /Only model editors/
  );
});

test("decision link opens the projection without sign-in: title, leverage, actions - nothing else", async () => {
  const db = new FakeDb();
  seedModel(db);
  const { token } = await executeCreateDecisionShare(asDb(db), { uid: EDITOR, modelId: MODEL });
  db.reads = [];

  const p = await executeGetDecisionShare(asDb(db), { token });

  assert.equal(p.title, "Relief Logistics");
  assert.equal(p.topLeverage, 9.1);
  assert.deepEqual(p.actions, [
    { id: "a2", title: "Pre-position supplies", actionLeverage: 9.1 },
    { id: "a1", title: "Train volunteers", actionLeverage: 4.2 }
  ]);
  assert.deepEqual(Object.keys(p).sort(), [
    "accessLevel",
    "actions",
    "canRequestMoreAccess",
    "expiresAt",
    "generatedAt",
    "orgName",
    "title",
    "topLeverage"
  ]);
  for (const a of p.actions) {
    assert.deepEqual(Object.keys(a).sort(), ["actionLeverage", "id", "title"]);
  }

  const payload = JSON.stringify(p);
  for (const marker of SECRET_MARKERS) {
    assert.ok(!payload.includes(marker), `payload leaked ${marker}`);
  }
  for (const banned of ["cost", "Cost", "note", "owner", "formula", "responsible", "orgId", "modelId"]) {
    assert.ok(!payload.includes(`"${banned}`), `payload has a ${banned} key`);
  }

  // No token path reads the raw graph.
  assert.ok(db.reads.every((r) => !r.includes("/nodes")), `read nodes: ${db.reads.join(", ")}`);
  assertNotLogged(token);
});

test("revoking the row refuses the next read, naming the reason", async () => {
  const db = new FakeDb();
  seedModel(db);
  const { token, shareId } = await executeCreateDecisionShare(asDb(db), {
    uid: EDITOR,
    modelId: MODEL
  });
  await executeGetDecisionShare(asDb(db), { token }); // opens before revocation

  const r = await executeRevokeDecisionShare(asDb(db), { uid: EDITOR, shareId });
  assert.equal(r.revoked, true);
  assert.equal(db.store.get(`shares/${shareId}`)?.revoked, true);
  assert.equal(db.store.get(`shares/${shareId}`)?.revokedBy, EDITOR);

  await rejectsWithReason(executeGetDecisionShare(asDb(db), { token }), "revoked", "revoked");
  // The "ask for more access" path refuses a revoked link too.
  await rejectsWithReason(
    executeRequestMoreAccess(asDb(db), { token, requesterEmail: READER }),
    "revoked",
    "revoked"
  );
  assertNotLogged(token);
});

test("an expired row refuses the same way, naming the reason", async () => {
  const db = new FakeDb();
  seedModel(db);
  const t0 = Date.parse("2026-01-01T00:00:00Z");
  const { token } = await executeCreateDecisionShare(asDb(db), {
    uid: EDITOR,
    modelId: MODEL,
    expiresInDays: 1,
    nowMs: t0
  });

  await executeGetDecisionShare(asDb(db), { token, nowMs: t0 + 60_000 });
  await rejectsWithReason(
    executeGetDecisionShare(asDb(db), { token, nowMs: t0 + 2 * 24 * 3600 * 1000 }),
    "expired",
    "expired"
  );
});

test("an unknown or malformed token is refused without revealing anything", async () => {
  const db = new FakeDb();
  seedModel(db);
  await rejectsWithReason(
    executeGetDecisionShare(asDb(db), { token: generateDecisionToken() }),
    "not_found",
    "invalid"
  );
  await rejectsWithReason(executeGetDecisionShare(asDb(db), { token: "x" }), "invalid_token", "invalid");
  await rejectsWithReason(executeGetDecisionShare(asDb(db), { token: 42 }), "invalid_token", "invalid");
});

// ---------------------------------------------------------------------------
// Model link (signed invitation; permission stays in viewers.emails)
// ---------------------------------------------------------------------------

function fakeAuth() {
  const users = new Map<string, { uid: string; email: string; emailVerified: boolean }>();
  const minted: { uid: string; claims?: Record<string, unknown> }[] = [];
  const adapter: ReaderAuthAdapter = {
    async getUserByEmail(email) {
      const u = [...users.values()].find((x) => x.email === email);
      if (!u) throw Object.assign(new Error("no user"), { code: "auth/user-not-found" });
      return u;
    },
    async createUser(p) {
      const u = { uid: `uid-${users.size + 1}`, email: p.email, emailVerified: p.emailVerified };
      users.set(u.uid, u);
      return u;
    },
    async updateUser(uid, p) {
      const u = users.get(uid)!;
      u.emailVerified = p.emailVerified ?? u.emailVerified;
      return u;
    },
    async createCustomToken(uid, claims) {
      minted.push({ uid, claims });
      return `custom-token-for-${uid}`;
    }
  };
  return { adapter, users, minted };
}

const EMAIL_OPTS = { useEmulatorMock: true, skipRateLimit: true, skipFirestoreLog: true };

function tokenFromOutbox(): string {
  const box = getEmulatorOutbox();
  assert.equal(box.length, 1);
  const m = /\/reader\/model\?token=([A-Za-z0-9._%-]+)/.exec(box[0].text || "");
  assert.ok(m, "signed link present in the invitation email");
  return decodeURIComponent(m[1]);
}

test("model link: invitation adds the address to viewers.emails and emails the signed link (never returned)", async () => {
  const db = new FakeDb();
  seedModel(db);
  const res = await executeSendModelViewerInvite(
    asDb(db),
    { uid: EDITOR, modelId: MODEL, email: READER.toUpperCase(), baseUrl: "https://example.org" },
    { signingSecret: SECRET, emailOptions: EMAIL_OPTS }
  );
  assert.equal(res.email, READER);
  assert.deepEqual(Object.keys(res).sort().filter((k) => k !== "messageId"), [
    "email",
    "emailSent",
    "expiresAt",
    "success"
  ]);

  const box = getEmulatorOutbox();
  assert.equal(box[0].to, READER);
  const token = tokenFromOutbox();
  assert.ok(!JSON.stringify(res).includes(token), "signed token is not returned to the inviter");
  assert.deepEqual((db.store.get(`models/${MODEL}`)?.viewers as Doc).emails, [READER]);
  assertNotLogged(token);

  await assert.rejects(
    executeSendModelViewerInvite(
      asDb(db),
      { uid: STRANGER, modelId: MODEL, email: READER },
      { signingSecret: SECRET, emailOptions: EMAIL_OPTS }
    ),
    /Only model editors/
  );
});

test("model link reaches the model for that address alone; removing it from viewers.emails revokes it", async () => {
  const db = new FakeDb();
  seedModel(db);
  await executeSendModelViewerInvite(
    asDb(db),
    { uid: EDITOR, modelId: MODEL, email: READER },
    { signingSecret: SECRET, emailOptions: EMAIL_OPTS }
  );
  const token = tokenFromOutbox();
  const { adapter, minted, users } = fakeAuth();

  const out = await executeRedeemModelReaderLink(
    asDb(db),
    { token },
    { signingSecret: SECRET, auth: adapter }
  );
  assert.equal(out.modelId, MODEL);
  assert.equal(out.email, READER);
  assert.equal(minted.length, 1);
  const user = users.get(minted[0].uid)!;
  assert.equal(user.email, READER, "session minted for the invited address only");
  assert.equal(user.emailVerified, true);
  assert.equal(minted[0].claims?.readerModelId, MODEL);

  // A tampered payload (another address) fails the signature check.
  const [payload, sig] = token.split(".");
  const forged = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  forged.email = "someone-else@example.org";
  const forgedToken = `${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${sig}`;
  await rejectsWithReason(
    executeRedeemModelReaderLink(asDb(db), { token: forgedToken }, { signingSecret: SECRET, auth: adapter }),
    "invalid_signature",
    "signature"
  );

  // Revocation is inherited from viewers.emails, as managed in ConfigOrgModel.vue.
  const model = db.store.get(`models/${MODEL}`)!;
  (model.viewers as Doc).emails = [];
  await rejectsWithReason(
    executeRedeemModelReaderLink(asDb(db), { token }, { signingSecret: SECRET, auth: adapter }),
    "revoked",
    "revoked"
  );
  assert.equal(minted.length, 1, "no session minted after revocation");
  assertNotLogged(token);
});

test("model link: a token redeems once; a replay is refused and mints no second session", async () => {
  const db = new FakeDb();
  seedModel(db, { viewers: { users: [], emails: [READER] } });
  const { token, payload } = signModelReaderToken(
    { modelId: MODEL, orgId: ORG, email: READER },
    SECRET
  );
  const { adapter, minted } = fakeAuth();
  const opts = { signingSecret: SECRET, auth: adapter };

  await executeRedeemModelReaderLink(asDb(db), { token }, opts);
  assert.equal(minted.length, 1);
  const marker = db.store.get(`models/${MODEL}/readerLinkRedemptions/${payload.jti}`);
  assert.ok(marker, "redeemed marker persisted under the model");
  assert.equal(
    (marker.expireAt as Date).getTime(),
    payload.exp * 1000,
    "marker TTL is the link expiry"
  );

  await rejectsWithReason(
    executeRedeemModelReaderLink(asDb(db), { token }, opts),
    "already_used",
    "already been used"
  );
  assert.equal(minted.length, 1, "replay mints no session");
  assertNotLogged(token);
});

test("model link: the default lifetime is hours, and a token past it is refused", async () => {
  assert.ok(DEFAULT_MODEL_LINK_EXPIRY_HOURS >= 1 && DEFAULT_MODEL_LINK_EXPIRY_HOURS <= 6);
  const t0 = Date.parse("2026-01-01T00:00:00Z");
  const db = new FakeDb();
  seedModel(db, { viewers: { users: [], emails: [READER] } });
  const { token, payload } = signModelReaderToken(
    { modelId: MODEL, orgId: ORG, email: READER, nowMs: t0 },
    SECRET
  );
  assert.equal(payload.exp - payload.iat, DEFAULT_MODEL_LINK_EXPIRY_HOURS * 3600);
  const { adapter, minted } = fakeAuth();

  await rejectsWithReason(
    executeRedeemModelReaderLink(
      asDb(db),
      { token, nowMs: t0 + (DEFAULT_MODEL_LINK_EXPIRY_HOURS * 3600 + 1) * 1000 },
      { signingSecret: SECRET, auth: adapter }
    ),
    "expired",
    "expired"
  );
  assert.equal(minted.length, 0);
  assert.equal(
    db.store.has(`models/${MODEL}/readerLinkRedemptions/${payload.jti}`),
    false,
    "an expired token leaves no marker"
  );
});

test("model link: a token whose email is not in viewers.emails is refused and not consumed", async () => {
  const db = new FakeDb();
  seedModel(db, { viewers: { users: [], emails: ["someone-else@example.org"] } });
  const { token, payload } = signModelReaderToken(
    { modelId: MODEL, orgId: ORG, email: READER },
    SECRET
  );
  const { adapter, minted } = fakeAuth();
  await rejectsWithReason(
    executeRedeemModelReaderLink(asDb(db), { token }, { signingSecret: SECRET, auth: adapter }),
    "revoked",
    "revoked"
  );
  assert.equal(minted.length, 0);
  assert.equal(db.store.has(`models/${MODEL}/readerLinkRedemptions/${payload.jti}`), false);
});

test("model link: expired or wrongly-signed links are refused with a reason", () => {
  const t0 = Date.parse("2026-01-01T00:00:00Z");
  const { token } = signModelReaderToken(
    { modelId: MODEL, orgId: ORG, email: READER, expiresInHours: 1, nowMs: t0 },
    SECRET
  );
  assert.equal(verifyModelReaderToken(token, SECRET, t0 + 1000).email, READER);
  assert.throws(
    () => verifyModelReaderToken(token, SECRET, t0 + 2 * 3600 * 1000),
    (e: { details?: { reason?: string } }) => e.details?.reason === "expired"
  );
  assert.throws(
    () => verifyModelReaderToken(token, "another-secret", t0 + 1000),
    (e: { details?: { reason?: string } }) => e.details?.reason === "invalid_signature"
  );
  assert.throws(
    () => verifyModelReaderToken("garbage", SECRET),
    (e: { details?: { reason?: string } }) => e.details?.reason === "invalid_token"
  );
});

// ---------------------------------------------------------------------------
// Ask for more access
// ---------------------------------------------------------------------------

test("a decision-link reader can ask for more access; the request is recorded", async () => {
  const db = new FakeDb();
  seedModel(db);
  const { token } = await executeCreateDecisionShare(asDb(db), { uid: EDITOR, modelId: MODEL });
  const res = await executeRequestMoreAccess(
    asDb(db),
    { token, requesterEmail: READER, note: "Please" },
    { emailOptions: EMAIL_OPTS, auth: fakeAuth().adapter }
  );
  assert.equal(res.requestedLevel, "model_viewer");
  const row = db.store.get(`accessRequests/${res.requestId}`)!;
  assert.equal(row.modelId, MODEL);
  assert.equal(row.requesterEmail, READER);
  assert.ok(!JSON.stringify(row).includes(token), "token not stored with the request");
});

test("a signed-in viewer can ask for editor access; a stranger cannot", async () => {
  const db = new FakeDb();
  seedModel(db, { viewers: { users: [], emails: [READER] } });
  const res = await executeRequestMoreAccess(
    asDb(db),
    { modelId: MODEL, authUid: "reader-uid", authEmail: READER },
    { emailOptions: EMAIL_OPTS, auth: fakeAuth().adapter }
  );
  assert.equal(res.requestedLevel, "editor");
  await assert.rejects(
    executeRequestMoreAccess(asDb(db), {
      modelId: MODEL,
      authUid: STRANGER,
      authEmail: "stranger@example.org"
    }),
    /do not have reader access/
  );
  await assert.rejects(executeRequestMoreAccess(asDb(db), { modelId: MODEL }), /sign in/);
});

test("todo551: downgraded org roles (viewer/proposer/executor) cannot manage decision shares or viewer invites even with stale editors.users", async () => {
  const db = new FakeDb();
  seedModel(db, {
    editors: { users: ["admin-1", "editor-1", "prop-1", "exec-1", "view-1"] },
    owners: { users: ["admin-1"] }
  });
  db.seed(`orgs/${ORG}`, {
    name: "Org",
    users: ["admin-1", "editor-1", "prop-1", "exec-1", "view-1"],
    superAdmins: ["admin-1"],
    roles: {
      "admin-1": "admin",
      "editor-1": "editor",
      "prop-1": "proposer",
      "exec-1": "executor",
      "view-1": "viewer"
    }
  });

  const created = await executeCreateDecisionShare(asDb(db), { uid: "editor-1", modelId: MODEL });
  const listed = await executeListDecisionShares(asDb(db), { uid: "admin-1", modelId: MODEL });
  assert.equal(listed.shares.length, 1);

  for (const deniedUid of ["prop-1", "exec-1", "view-1"]) {
    await assert.rejects(
      executeCreateDecisionShare(asDb(db), { uid: deniedUid, modelId: MODEL }),
      /Only model editors/
    );
    await assert.rejects(
      executeListDecisionShares(asDb(db), { uid: deniedUid, modelId: MODEL }),
      /Only model editors/
    );
    await assert.rejects(
      executeRevokeDecisionShare(asDb(db), { uid: deniedUid, shareId: created.shareId }),
      /Only model editors/
    );
    await assert.rejects(
      executeSendModelViewerInvite(
        asDb(db),
        { uid: deniedUid, modelId: MODEL, email: READER },
        { signingSecret: SECRET, emailOptions: EMAIL_OPTS }
      ),
      /Only model editors/
    );
  }
});

test("todo567: getDecisionShare enforces IP and hashed-token sliding-window rate limits without leaking tokens", async () => {
  const db = new FakeDb();
  seedModel(db);
  const { token } = await executeCreateDecisionShare(asDb(db), { uid: EDITOR, modelId: MODEL });

  const store = new InMemoryRateLimitStore();
  let now = 1_700_000_000_000;
  const handler = createGetDecisionShareHandler({
    db: () => asDb(db),
    rateLimitStore: store,
    now: () => now
  });

  const makeReq = (ip: string) =>
    ({
      data: { token },
      rawRequest: { headers: { "x-forwarded-for": ip } }
    }) as unknown as CallableRequest;

  const ipBurst = RATE_LIMIT_POLICIES.decisionShare.ip.burstCapacity ?? 20;
  for (let i = 0; i < ipBurst; i++) {
    const res = await handler(makeReq("203.0.113.77"));
    assert.equal(res.title, "Relief Logistics");
  }

  let retryAfterMs = 0;
  await assert.rejects(
    () => handler(makeReq("203.0.113.77")),
    (err: unknown) => {
      assert.ok(err instanceof HttpsError);
      assert.equal(err.code, "resource-exhausted");
      const serialized = JSON.stringify({ message: err.message, details: err.details });
      assert.equal(serialized.includes(token), false);
      assert.equal(serialized.includes("203.0.113.77"), false);
      retryAfterMs = Number((err.details as { retryAfterMs: number }).retryAfterMs);
      return true;
    }
  );

  // Confirm raw token does not appear in any InMemoryRateLimitStore key
  assert.equal(store.getState(token), undefined);

  // Advance clock by retryAfterMs and confirm progress
  now += retryAfterMs;
  const recovered = await handler(makeReq("203.0.113.77"));
  assert.equal(recovered.accessLevel, "decision_projection");
});
