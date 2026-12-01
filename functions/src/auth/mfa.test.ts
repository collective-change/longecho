import { test } from "node:test";
import * as assert from "node:assert/strict";
import { HttpsError } from "firebase-functions/v2/https";
import {
  BACKUP_CODE_COUNT,
  MFA_RATE_LIMIT_MAX_ATTEMPTS,
  MFA_RATE_LIMIT_WINDOW_MS,
  normalizeBackupCode,
  formatBackupCode,
  generateBackupCodesList,
  hashBackupCode,
  verifyBackupCodeHash,
  generateMfaBackupCodesCore,
  getMfaStatusCore,
  revokeMfaBackupCodesCore,
  consumeMfaBackupCodeCore,
  MfaDb,
  MfaAuthService
} from "./mfa";

function createInMemoryMfaEnv() {
  const docs = new Map<string, Record<string, unknown>>();
  const collections = new Map<string, Array<Record<string, unknown>>>();
  let autoId = 0;

  const makeDocRef = (path: string) => ({
    async get() {
      const val = docs.get(path);
      return {
        exists: val !== undefined,
        data: () => (val ? structuredClone(val) : undefined)
      };
    },
    async set(data: Record<string, unknown>, options?: { merge?: boolean }) {
      if (options?.merge && docs.has(path)) {
        docs.set(path, { ...docs.get(path), ...structuredClone(data) });
      } else {
        docs.set(path, structuredClone(data));
      }
    }
  });

  const db: MfaDb = {
    doc: (path: string) => makeDocRef(path),
    collection: (name: string) => ({
      doc: (id?: string) => makeDocRef(`${name}/${id ?? `doc_${++autoId}`}`),
      async add(data: Record<string, unknown>) {
        if (!collections.has(name)) collections.set(name, []);
        collections.get(name)!.push(structuredClone(data));
        return { id: `audit_${++autoId}` };
      }
    }),
    async runTransaction<T>(fn: (tx: Parameters<MfaDb["runTransaction"]>[0] extends (tx: infer X) => Promise<unknown> ? X : never) => Promise<T>) {
      const tx = {
        get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
        set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>, options?: { merge?: boolean }) =>
          ref.set(data, options)
      };
      return fn(tx);
    }
  };

  const usersByEmail = new Map<
    string,
    { uid: string; email: string; multiFactor?: { enrolledFactors?: Array<{ uid: string; factorId?: string }> } }
  >();

  const auth: MfaAuthService = {
    async getUserByEmail(email: string) {
      const u = usersByEmail.get(email.toLowerCase());
      if (!u) throw new Error("auth/user-not-found");
      return u;
    },
    async createCustomToken(uid: string, claims?: Record<string, unknown>) {
      return `custom-token:${uid}:${JSON.stringify(claims ?? {})}`;
    }
  };

  return { db, auth, docs, collections, usersByEmail };
}

test("backup code generation produces 8 unique codes and salted SHA-256 verification works", () => {
  const codes = generateBackupCodesList();
  assert.equal(codes.length, BACKUP_CODE_COUNT);
  assert.equal(new Set(codes).size, BACKUP_CODE_COUNT);
  for (const c of codes) {
    assert.match(c, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    const norm = normalizeBackupCode(c);
    assert.equal(formatBackupCode(norm), c);
  }

  const hash = hashBackupCode(codes[0], "salt-abc");
  assert.equal(verifyBackupCodeHash(codes[0].toLowerCase().replace("-", " "), "salt-abc", hash), true);
  assert.equal(verifyBackupCodeHash("WRONG-CODES", "salt-abc", hash), false);
  assert.equal(verifyBackupCodeHash(codes[0], "wrong-salt", hash), false);
});

test("generateMfaBackupCodesCore stores only salted hashes, writes audit log, and getMfaStatusCore hides secrets", async () => {
  const env = createInMemoryMfaEnv();
  const now = () => 1_700_000_000_000;

  const res = await generateMfaBackupCodesCore(
    { uid: "user-1", enrollmentId: "totp-1", regenerate: false },
    { db: env.db, auth: env.auth, now, traceId: "trace-1", ip: "198.51.100.10" }
  );

  assert.equal(res.codes.length, 8);
  assert.equal(res.totalCount, 8);
  assert.equal(res.remainingCount, 8);

  const stored = env.docs.get("mfaBackupCodes/user-1") as Record<string, unknown>;
  assert.equal(stored.schemaVersion, 1);
  assert.equal(stored.enabled, true);
  const storedJson = JSON.stringify(stored);
  for (const plain of res.codes) {
    assert.equal(storedJson.includes(plain), false);
    assert.equal(storedJson.includes(normalizeBackupCode(plain)), false);
  }

  const status = await getMfaStatusCore("user-1", { db: env.db });
  assert.deepEqual(status, {
    enabled: true,
    remainingBackupCodes: 8,
    totalBackupCodes: 8,
    enrollmentId: "totp-1",
    generatedAt: new Date(now()).toISOString()
  });
  assert.equal(JSON.stringify(status).includes("salt"), false);

  const audits = env.collections.get("mfaAuditLogs") || [];
  assert.equal(audits.length, 1);
  assert.equal(audits[0].event, "backup_codes_generated");
  assert.equal(audits[0].traceId, "trace-1");
});

test("consumeMfaBackupCodeCore verifies one-time codes atomically, rejects replays, and enforces enrollmentId", async () => {
  const env = createInMemoryMfaEnv();
  const clock = 1_700_000_000_000;
  env.usersByEmail.set("alice@tzuchi.org.tw", {
    uid: "alice-uid",
    email: "alice@tzuchi.org.tw",
    multiFactor: { enrolledFactors: [{ uid: "totp-alice-1", factorId: "totp" }] }
  });

  const gen = await generateMfaBackupCodesCore(
    { uid: "alice-uid", enrollmentId: "totp-alice-1" },
    { db: env.db, auth: env.auth, now: () => clock, traceId: "t-gen", ip: "198.51.100.1" }
  );

  // Wrong enrollmentId is rejected
  await assert.rejects(
    () =>
      consumeMfaBackupCodeCore(
        { email: "alice@tzuchi.org.tw", backupCode: gen.codes[0], enrollmentId: "wrong-factor" },
        { db: env.db, auth: env.auth, now: () => clock, traceId: "t-bad-factor", ip: "198.51.100.1" }
      ),
    (err: unknown) => err instanceof HttpsError && err.code === "permission-denied"
  );

  // Valid code succeeds once
  const consumed = await consumeMfaBackupCodeCore(
    {
      email: "  ALICE@tzuchi.org.tw ",
      backupCode: gen.codes[0].toLowerCase().replace("-", " "),
      enrollmentId: "totp-alice-1"
    },
    { db: env.db, auth: env.auth, now: () => clock, traceId: "t-use-1", ip: "198.51.100.1" }
  );
  assert.equal(consumed.remainingCodes, 7);
  assert.match(consumed.customToken, /^custom-token:alice-uid:/);

  // Replay of the exact same code fails
  await assert.rejects(
    () =>
      consumeMfaBackupCodeCore(
        { email: "alice@tzuchi.org.tw", backupCode: gen.codes[0], enrollmentId: "totp-alice-1" },
        { db: env.db, auth: env.auth, now: () => clock + 1000, traceId: "t-replay", ip: "198.51.100.1" }
      ),
    (err: unknown) => err instanceof HttpsError && err.code === "permission-denied"
  );

  const audits = env.collections.get("mfaAuditLogs") || [];
  assert.equal(audits.some((a) => a.event === "backup_code_consumed" && a.remainingCodes === 7), true);
  assert.equal(audits.some((a) => a.event === "backup_code_failed"), true);
});

test("consumeMfaBackupCodeCore enforces sliding-window rate limits and recovers after window expiry", async () => {
  const env = createInMemoryMfaEnv();
  let clock = 1_700_000_000_000;
  env.usersByEmail.set("bob@tzuchi.org.tw", {
    uid: "bob-uid",
    email: "bob@tzuchi.org.tw",
    multiFactor: { enrolledFactors: [{ uid: "totp-bob", factorId: "totp" }] }
  });

  const gen = await generateMfaBackupCodesCore(
    { uid: "bob-uid", enrollmentId: "totp-bob" },
    { db: env.db, auth: env.auth, now: () => clock, traceId: "t-gen", ip: "203.0.113.5" }
  );

  for (let i = 0; i < MFA_RATE_LIMIT_MAX_ATTEMPTS; i++) {
    await assert.rejects(
      () =>
        consumeMfaBackupCodeCore(
          { email: "bob@tzuchi.org.tw", backupCode: "ZZZZZ-ZZZZZ", enrollmentId: "totp-bob" },
          { db: env.db, auth: env.auth, now: () => clock + i * 1000, traceId: `t-fail-${i}`, ip: "203.0.113.5" }
        ),
      (err: unknown) => err instanceof HttpsError && err.code === "permission-denied"
    );
  }

  // 6th attempt within window is rate-limited even with a valid code
  await assert.rejects(
    () =>
      consumeMfaBackupCodeCore(
        { email: "bob@tzuchi.org.tw", backupCode: gen.codes[0], enrollmentId: "totp-bob" },
        { db: env.db, auth: env.auth, now: () => clock + 10_000, traceId: "t-rl", ip: "203.0.113.5" }
      ),
    (err: unknown) => err instanceof HttpsError && err.code === "resource-exhausted"
  );

  const audits = env.collections.get("mfaAuditLogs") || [];
  assert.equal(audits.some((a) => a.event === "backup_code_rate_limited"), true);

  // Advance clock past sliding window -> valid code succeeds
  clock += MFA_RATE_LIMIT_WINDOW_MS + 1000;
  const recovered = await consumeMfaBackupCodeCore(
    { email: "bob@tzuchi.org.tw", backupCode: gen.codes[0], enrollmentId: "totp-bob" },
    { db: env.db, auth: env.auth, now: () => clock, traceId: "t-ok", ip: "203.0.113.5" }
  );
  assert.equal(recovered.remainingCodes, 7);
});

test("revokeMfaBackupCodesCore clears stored codes and marks MFA disabled", async () => {
  const env = createInMemoryMfaEnv();
  const now = () => 1_700_000_000_000;
  await generateMfaBackupCodesCore(
    { uid: "u-rev", enrollmentId: "totp-rev" },
    { db: env.db, auth: env.auth, now, traceId: "t1", ip: "198.51.100.2" }
  );
  const rev = await revokeMfaBackupCodesCore("u-rev", {
    db: env.db,
    auth: env.auth,
    now,
    traceId: "t2",
    ip: "198.51.100.2"
  });
  assert.equal(rev.revoked, true);
  const status = await getMfaStatusCore("u-rev", { db: env.db });
  assert.equal(status.enabled, false);
  assert.equal(status.totalBackupCodes, 0);
  assert.equal(status.remainingBackupCodes, 0);
});
