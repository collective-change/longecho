import { afterEach, beforeEach, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { LEASE_MS } from "../idempotency";
import { resetFeatureFlags } from "../utils/featureFlags";
import {
  PADDLE_EVENTS_COLLECTION,
  PADDLE_EVENT_SCHEMA_VERSION,
  PADDLE_SUBSCRIPTIONS_COLLECTION,
  PaddleNotificationPayload,
  PaddleWebhookProcessResult,
  compareEventOrdering,
  computePayloadHash,
  createPaddleWebhookExpressHandler,
  firestorePaddleWebhookStore,
  getPaddleEventRank,
  handlePaddleWebhookHttp,
  parseOccurredAtMs,
  processPaddleEvent,
  validatePaddleEventId,
  verifyPaddleSignature,
  verifyPaddleWebhookSignature
} from "./paddleWebhook";
import { verifyPaddleSignature as adapterVerifyPaddleSignature } from "./adapters/paddleAdapter";

function signPaddleBody(
  body: string | Buffer,
  secret: string,
  ts = Math.floor(Date.now() / 1000)
): string {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  const h1 = crypto.createHmac("sha256", secret).update(`${ts}:`).update(buf).digest("hex");
  return `ts=${ts};h1=${h1}`;
}

function createTransactionalFirestoreMock() {
  const docs = new Map<string, Record<string, unknown>>();
  let commitCount = 0;
  let rollbackCount = 0;
  let failNextCommit: Error | null = null;

  const clone = <T>(val: T): T => (val === undefined ? val : structuredClone(val));

  const makeDocRef = (path: string) => ({
    path,
    async get() {
      const d = docs.get(path);
      return { exists: d !== undefined, data: () => clone(d) };
    },
    async set(data: Record<string, unknown>, opts?: { merge?: boolean }) {
      const prev = docs.get(path) ?? {};
      docs.set(path, opts?.merge ? { ...clone(prev), ...clone(data) } : clone(data));
    },
    async delete() {
      docs.delete(path);
    }
  });

  const db = {
    doc: (path: string) => makeDocRef(path),
    collection: (col: string) => ({
      doc: (id: string) => makeDocRef(`${col}/${id}`)
    }),
    async runTransaction<T>(
      fn: (tx: {
        get: (ref: ReturnType<typeof makeDocRef>) => Promise<{
          exists: boolean;
          data: () => Record<string, unknown> | undefined;
        }>;
        set: (
          ref: ReturnType<typeof makeDocRef>,
          data: Record<string, unknown>,
          opts?: { merge?: boolean }
        ) => void;
        delete: (ref: ReturnType<typeof makeDocRef>) => void;
      }) => Promise<T>
    ): Promise<T> {
      let hasWritten = false;
      const staged = new Map<string, Record<string, unknown> | null>();

      try {
        const result = await fn({
          async get(ref) {
            if (hasWritten) {
              throw new Error(
                `Firestore transaction invariant violated: tx.get(${ref.path}) called after tx.set()`
              );
            }
            const d = docs.get(ref.path);
            return { exists: d !== undefined, data: () => clone(d) };
          },
          set(ref, data, opts) {
            hasWritten = true;
            const current = staged.has(ref.path) ? staged.get(ref.path) : docs.get(ref.path);
            const next =
              opts?.merge && current
                ? { ...clone(current), ...clone(data) }
                : clone(data);
            staged.set(ref.path, next);
          },
          delete(ref) {
            hasWritten = true;
            staged.set(ref.path, null);
          }
        });

        if (failNextCommit) {
          const err = failNextCommit;
          failNextCommit = null;
          throw err;
        }

        for (const [path, val] of staged.entries()) {
          if (val === null) docs.delete(path);
          else docs.set(path, val);
        }
        commitCount += 1;
        return result;
      } catch (err) {
        rollbackCount += 1;
        throw err;
      }
    }
  } as unknown as Firestore;

  return {
    db,
    docs,
    store: firestorePaddleWebhookStore(() => db),
    get commitCount() {
      return commitCount;
    },
    get rollbackCount() {
      return rollbackCount;
    },
    injectCommitFailure(err: Error) {
      failNextCommit = err;
    }
  };
}

beforeEach(() => {
  resetFeatureFlags();
});

afterEach(() => {
  resetFeatureFlags();
});

describe("paddleWebhook signature verification & event_id hardening", () => {
  it("reports structured diagnostics for valid, expired, duplicate-ts, malformed, and forged headers", () => {
    const secret = "pdl_ntfset_hardened_001";
    const now = 1_800_000_000;
    const rawBody = Buffer.from(
      '{"event_id":"evt_sig_1","event_type":"subscription.created","data":{"id":"sub_1"}}',
      "utf8"
    );
    const validSig = signPaddleBody(rawBody, secret, now);

    assert.deepEqual(
      verifyPaddleWebhookSignature(rawBody, validSig, { secret, toleranceSeconds: 300, nowSeconds: now }),
      { valid: true, timestamp: now, skewSeconds: 0 }
    );
    assert.deepEqual(
      verifyPaddleWebhookSignature(rawBody, validSig, {
        secret,
        toleranceSeconds: 300,
        nowSeconds: now + 300
      }),
      { valid: true, timestamp: now, skewSeconds: 300 }
    );
    assert.equal(adapterVerifyPaddleSignature, verifyPaddleSignature);

    // Multi-h1 rotation
    const validH1 = validSig.split("h1=")[1];
    assert.equal(
      verifyPaddleWebhookSignature(rawBody, `ts=${now};h1=${"11".repeat(32)};h1=${validH1}`, {
        secret,
        toleranceSeconds: 300,
        nowSeconds: now
      }).valid,
      true
    );

    // Structured failure reasons
    const assertFailureReason = (
      res: ReturnType<typeof verifyPaddleWebhookSignature>,
      expected: string
    ) => {
      assert.equal(res.valid, false);
      if (!res.valid) {
        assert.equal(res.reason, expected);
      }
    };

    assertFailureReason(
      verifyPaddleWebhookSignature(rawBody, undefined, { secret }),
      "missing_header"
    );
    assertFailureReason(
      verifyPaddleWebhookSignature(rawBody, "   ", { secret }),
      "missing_header"
    );
    assertFailureReason(
      verifyPaddleWebhookSignature(rawBody, validSig, { secret: "   " }),
      "missing_secret"
    );
    assertFailureReason(
      verifyPaddleWebhookSignature(rawBody, validSig, { secret, toleranceSeconds: -1 }),
      "invalid_tolerance"
    );
    assertFailureReason(
      verifyPaddleWebhookSignature(rawBody, `ts=${now};ts=${now - 5};h1=${validH1}`, {
        secret,
        nowSeconds: now
      }),
      "duplicate_timestamp"
    );
    assertFailureReason(
      verifyPaddleWebhookSignature(rawBody, `ts=${now};badsegment`, { secret, nowSeconds: now }),
      "malformed_header"
    );
    assertFailureReason(
      verifyPaddleWebhookSignature(rawBody, `ts=999999999999999999999;h1=${validH1}`, {
        secret,
        nowSeconds: now
      }),
      "malformed_header"
    );
    assert.deepEqual(
      verifyPaddleWebhookSignature(rawBody, validSig, {
        secret,
        toleranceSeconds: 300,
        nowSeconds: now + 301
      }),
      { valid: false, reason: "timestamp_out_of_window", timestamp: now, skewSeconds: 301 }
    );
    assertFailureReason(
      verifyPaddleWebhookSignature(Buffer.concat([rawBody, Buffer.from(" ")]), validSig, {
        secret,
        nowSeconds: now
      }),
      "signature_mismatch"
    );
    assertFailureReason(
      verifyPaddleWebhookSignature(rawBody, `ts=${now};h1=abc`, { secret, nowSeconds: now }),
      "signature_mismatch"
    );
  });

  it("rejects path-unsafe or malformed event_id values with HTTP 400 and zero Firestore writes", async () => {
    const fsMock = createTransactionalFirestoreMock();
    const secret = "pdl_path_safety_secret";
    const now = 1_800_000_000_000;
    const handler = createPaddleWebhookExpressHandler({
      secret,
      requireSignature: true,
      store: fsMock.store,
      now: () => now
    });

    assert.equal(validatePaddleEventId("../orgs/victim"), null);
    assert.equal(validatePaddleEventId("evt/nested"), null);
    assert.equal(validatePaddleEventId("evt\\nested"), null);
    assert.equal(validatePaddleEventId(".."), null);
    assert.equal(validatePaddleEventId(""), null);
    assert.equal(validatePaddleEventId("ab"), null);
    assert.equal(validatePaddleEventId("a".repeat(129)), null);
    assert.equal(validatePaddleEventId("  evt_valid-01:abc.xyz  "), "evt_valid-01:abc.xyz");

    for (const badId of ["../orgs/victim", "evt/nested", "..", "   ", "x".repeat(129)]) {
      const body = JSON.stringify({
        event_id: badId,
        event_type: "subscription.created",
        data: { id: "sub_bad", custom_data: { orgId: "org-victim" } }
      });
      const sig = signPaddleBody(body, secret, Math.floor(now / 1000));
      let statusCode = 0;
      let sentBody: unknown;
      await handler(
        {
          method: "POST",
          headers: { "PADDLE-SIGNATURE": sig },
          rawBody: Buffer.from(body, "utf8"),
          body: {}
        },
        {
          status(code) {
            statusCode = code;
            return {
              json(b) {
                sentBody = b;
              },
              send(b) {
                sentBody = b;
              }
            };
          }
        }
      );
      assert.equal(statusCode, 400);
      assert.match(String(sentBody), /Invalid event_id|Missing event_id/);
    }

    assert.equal(fsMock.docs.size, 0);
    assert.equal(fsMock.commitCount, 0);
  });
});

describe("Atomic Firestore transaction log & rollback invariants", () => {
  it("commits event log, org, subscription, and audit log atomically and rolls back completely on failure", async () => {
    const fsMock = createTransactionalFirestoreMock();
    const now = 1_800_000_000_000;

    const payload: PaddleNotificationPayload = {
      event_id: "evt_atomic_01",
      event_type: "subscription.created",
      occurred_at: "2026-12-01T10:00:00Z",
      data: {
        id: "sub_atomic_1",
        status: "active",
        customer_id: "ctm_atomic_1",
        custom_data: { orgId: "org-atomic", userId: "usr-1" },
        items: [{ quantity: 1, price: { description: "Growth Monthly" } }],
        details: { totals: { subtotal: "9900", total: "9900", currency_code: "USD" } }
      }
    };

    // Inject commit failure -> zero partial state across ALL collections
    fsMock.injectCommitFailure(new Error("Simulated Firestore commit abort"));
    await assert.rejects(
      () => processPaddleEvent(payload, { store: fsMock.store, now: () => now }),
      /Simulated Firestore commit abort/
    );
    assert.equal(fsMock.rollbackCount, 1);
    assert.equal(fsMock.commitCount, 0);
    assert.equal(fsMock.docs.size, 0);

    // Retry succeeds cleanly in one atomic transaction
    const res = await processPaddleEvent(payload, { store: fsMock.store, now: () => now + 1000 });
    assert.equal(res.action, "subscription_activated");
    assert.equal(res.disposition, "applied");
    assert.equal(fsMock.commitCount, 1);

    const eventDoc = fsMock.docs.get(`${PADDLE_EVENTS_COLLECTION}/evt_atomic_01`)!;
    assert.equal(eventDoc.schemaVersion, PADDLE_EVENT_SCHEMA_VERSION);
    assert.equal(eventDoc.status, "completed");
    assert.equal(eventDoc.disposition, "applied");
    assert.equal(eventDoc.applied, true);
    assert.equal(eventDoc.payloadHash, computePayloadHash(payload));
    assert.equal(eventDoc.occurredAtMs, parseOccurredAtMs("2026-12-01T10:00:00Z"));
    assert.equal(eventDoc.eventRank, getPaddleEventRank("subscription.created"));
    assert.equal(fsMock.docs.get("orgs/org-atomic")?.tier, "growth");
    assert.equal(fsMock.docs.get(`${PADDLE_SUBSCRIPTIONS_COLLECTION}/sub_atomic_1`)?.orgId, "org-atomic");
    assert.equal(
      fsMock.docs.get("orgs/org-atomic/billingAuditLogs/evt_atomic_01")?.action,
      "subscription_activated"
    );

    // Replay with identical or modified payload under same event_id does zero writes
    const prevCommits = fsMock.commitCount;
    const replaySame = await processPaddleEvent(payload, {
      store: fsMock.store,
      now: () => now + 2000
    });
    assert.equal(replaySame.duplicate, true);
    assert.equal(replaySame.action, "duplicate_ignored");

    const tamperedReplay: PaddleNotificationPayload = {
      ...payload,
      data: {
        ...payload.data,
        items: [{ quantity: 10, price: { description: "Enterprise Annual" } }]
      }
    };
    const replayTampered = await processPaddleEvent(tamperedReplay, {
      store: fsMock.store,
      now: () => now + 3000
    });
    assert.equal(replayTampered.duplicate, true);
    assert.equal(replayTampered.action, "duplicate_ignored");
    assert.equal(fsMock.docs.get("orgs/org-atomic")?.tier, "growth");
    assert.equal(fsMock.docs.get("orgs/org-atomic")?.seatLimit, 20);
    // Transaction returned early with 0 writes (commitCount only reflects read-only tx)
    assert.equal(fsMock.commitCount, prevCommits + 2);
  });

  it("enforces 409 on active in-flight lease and atomically reclaims expired lease", async () => {
    const fsMock = createTransactionalFirestoreMock();
    const secret = "pdl_lease_tx_secret";
    const t0 = 1_800_000_000_000;

    await fsMock.db
      .collection(PADDLE_EVENTS_COLLECTION)
      .doc("evt_lease_tx")
      .set({
        eventId: "evt_lease_tx",
        eventType: "subscription.updated",
        orgId: "org-lease",
        status: "processing",
        schemaVersion: PADDLE_EVENT_SCHEMA_VERSION,
        claimedAt: t0,
        traceId: null
      });

    const body = JSON.stringify({
      event_id: "evt_lease_tx",
      event_type: "subscription.updated",
      occurred_at: "2026-12-01T12:00:00Z",
      data: {
        id: "sub_lease_1",
        status: "active",
        custom_data: { orgId: "org-lease" },
        items: [{ quantity: 1, price: { description: "Pro Monthly" } }]
      }
    });

    const conflict = await handlePaddleWebhookHttp(
      body,
      { "paddle-signature": signPaddleBody(body, secret, Math.floor((t0 + 5_000) / 1000)) },
      { secret, requireSignature: true, store: fsMock.store, now: () => t0 + 5_000 }
    );
    assert.equal(conflict.status, 409);
    assert.equal(fsMock.docs.has("orgs/org-lease"), false);

    const tExpired = t0 + LEASE_MS + 1;
    const reclaimed = await handlePaddleWebhookHttp(
      body,
      { "paddle-signature": signPaddleBody(body, secret, Math.floor(tExpired / 1000)) },
      { secret, requireSignature: true, store: fsMock.store, now: () => tExpired }
    );
    assert.equal(reclaimed.status, 200);
    assert.equal((reclaimed.body as PaddleWebhookProcessResult).action, "subscription_updated");
    assert.equal(fsMock.docs.get("orgs/org-lease")?.tier, "pro");
    assert.equal(fsMock.docs.get(`${PADDLE_EVENTS_COLLECTION}/evt_lease_tx`)?.status, "completed");
  });
});

describe("Out-of-order delivery & transaction double-credit invariants", () => {
  it("prevents delayed subscription.created from downgrading a newer subscription.updated", async () => {
    const fsMock = createTransactionalFirestoreMock();

    // T2 arrives first: upgraded to Pro
    const upgradeRes = await processPaddleEvent(
      {
        event_id: "evt_ooo_upd_t2",
        event_type: "subscription.updated",
        occurred_at: "2026-12-02T10:05:00Z",
        data: {
          id: "sub_ooo_1",
          status: "active",
          custom_data: { orgId: "org-ooo" },
          items: [{ quantity: 1, price: { description: "Pro Monthly" } }]
        }
      },
      { store: fsMock.store }
    );
    assert.equal(upgradeRes.action, "subscription_updated");
    assert.equal(fsMock.docs.get("orgs/org-ooo")?.tier, "pro");
    assert.equal(fsMock.docs.get("orgs/org-ooo")?.seatLimit, 50);

    // T1 arrives late: delayed Starter subscription.created
    const delayedCreate = await processPaddleEvent(
      {
        event_id: "evt_ooo_crt_t1",
        event_type: "subscription.created",
        occurred_at: "2026-12-02T10:00:00Z",
        data: {
          id: "sub_ooo_1",
          status: "active",
          custom_data: { orgId: "org-ooo" },
          items: [{ quantity: 1, price: { description: "Starter Monthly" } }]
        }
      },
      { store: fsMock.store }
    );
    assert.equal(delayedCreate.stale, true);
    assert.equal(delayedCreate.disposition, "stale_out_of_order");
    assert.equal(delayedCreate.action, "stale_event_ignored");

    // Org & subscription remain on Pro (never downgraded)
    assert.equal(fsMock.docs.get("orgs/org-ooo")?.tier, "pro");
    assert.equal(fsMock.docs.get("orgs/org-ooo")?.seatLimit, 50);
    assert.equal(fsMock.docs.get(`${PADDLE_SUBSCRIPTIONS_COLLECTION}/sub_ooo_1`)?.tier, "pro");

    // Stale event is recorded in paddleEvents and auditLogs
    const staleEventDoc = fsMock.docs.get(`${PADDLE_EVENTS_COLLECTION}/evt_ooo_crt_t1`)!;
    assert.equal(staleEventDoc.status, "completed");
    assert.equal(staleEventDoc.disposition, "stale_out_of_order");
    assert.equal(staleEventDoc.applied, false);
    assert.equal(
      fsMock.docs.get("orgs/org-ooo/billingAuditLogs/evt_ooo_crt_t1")?.action,
      "stale_event_ignored"
    );
  });

  it("uses lifecycle rank tie-breaker at identical timestamps and allows newer reactivation", async () => {
    const fsMock = createTransactionalFirestoreMock();
    const sameTs = "2026-12-02T12:00:00Z";
    const fixedNow = Date.parse("2026-12-02T12:00:00Z");

    assert.equal(
      compareEventOrdering(
        { occurredAtMs: 1000, rank: getPaddleEventRank("subscription.updated") },
        { lastOccurredAtMs: 1000, lastEventRank: getPaddleEventRank("subscription.canceled") }
      ),
      "stale"
    );

    // Immediate cancel arrives first at sameTs
    const canceled = await processPaddleEvent(
      {
        event_id: "evt_tie_cancel",
        event_type: "subscription.canceled",
        occurred_at: sameTs,
        data: {
          id: "sub_tie_1",
          status: "canceled",
          canceled_at: sameTs,
          custom_data: { orgId: "org-tie" }
        }
      },
      { store: fsMock.store, now: () => fixedNow }
    );
    assert.equal(canceled.action, "subscription_canceled_downgraded");
    assert.equal(fsMock.docs.get("orgs/org-tie")?.tier, "community");

    // subscription.updated at the exact same timestamp is lower rank (40 < 60) -> suppressed
    const staleUpdate = await processPaddleEvent(
      {
        event_id: "evt_tie_update",
        event_type: "subscription.updated",
        occurred_at: sameTs,
        data: {
          id: "sub_tie_1",
          status: "active",
          custom_data: { orgId: "org-tie" },
          items: [{ quantity: 1, price: { description: "Pro Monthly" } }]
        }
      },
      { store: fsMock.store, now: () => fixedNow + 1000 }
    );
    assert.equal(staleUpdate.action, "stale_event_ignored");
    assert.equal(fsMock.docs.get("orgs/org-tie")?.subscriptionStatus, "canceled");
    assert.equal(fsMock.docs.get("orgs/org-tie")?.tier, "community");

    // Strictly newer subscription.activated (T3 > T1) reactivates cleanly
    const reactivated = await processPaddleEvent(
      {
        event_id: "evt_tie_reactivate",
        event_type: "subscription.activated",
        occurred_at: "2026-12-02T12:05:00Z",
        data: {
          id: "sub_tie_1",
          status: "active",
          custom_data: { orgId: "org-tie" },
          items: [{ quantity: 1, price: { description: "Pro Monthly" } }]
        }
      },
      { store: fsMock.store, now: () => fixedNow + 2000 }
    );
    assert.equal(reactivated.action, "subscription_activated");
    assert.equal(fsMock.docs.get("orgs/org-tie")?.subscriptionStatus, "active");
    assert.equal(fsMock.docs.get("orgs/org-tie")?.tier, "pro");
  });

  it("blocks delayed past_due/payment_failed after recovery and prevents superseded sub from clobbering org", async () => {
    const fsMock = createTransactionalFirestoreMock();

    // Recovery update on sub_new at T4
    await processPaddleEvent(
      {
        event_id: "evt_rec_t4",
        event_type: "subscription.updated",
        occurred_at: "2026-12-05T10:00:00Z",
        data: {
          id: "sub_new",
          status: "active",
          custom_data: { orgId: "org-guard" },
          items: [{ quantity: 1, price: { description: "Enterprise Monthly" } }]
        }
      },
      { store: fsMock.store }
    );
    assert.equal(fsMock.docs.get("orgs/org-guard")?.dunningAttempts, 0);

    // Delayed transaction.payment_failed from T3 on sub_new -> suppressed
    const staleDunning = await processPaddleEvent(
      {
        event_id: "evt_dun_t3",
        event_type: "transaction.payment_failed",
        occurred_at: "2026-12-04T10:00:00Z",
        data: {
          id: "txn_fail_old",
          subscription_id: "sub_new",
          custom_data: { orgId: "org-guard" }
        }
      },
      { store: fsMock.store }
    );
    assert.equal(staleDunning.action, "stale_event_ignored");
    assert.equal(fsMock.docs.get("orgs/org-guard")?.subscriptionStatus, "active");
    assert.equal(fsMock.docs.get("orgs/org-guard")?.dunningAttempts, 0);

    // Delayed cancel from an older superseded subscription sub_old (T1 < T4) -> suppressed
    const supersededCancel = await processPaddleEvent(
      {
        event_id: "evt_old_sub_cancel",
        event_type: "subscription.canceled",
        occurred_at: "2026-12-01T10:00:00Z",
        data: {
          id: "sub_old",
          status: "canceled",
          custom_data: { orgId: "org-guard" }
        }
      },
      { store: fsMock.store }
    );
    assert.equal(supersededCancel.action, "stale_event_ignored");
    assert.equal(supersededCancel.staleReason, "superseded_by_newer_subscription");
    assert.equal(fsMock.docs.get("orgs/org-guard")?.paddleSubscriptionId, "sub_new");
    assert.equal(fsMock.docs.get("orgs/org-guard")?.tier, "enterprise");
    assert.equal(fsMock.docs.get("orgs/org-guard")?.subscriptionStatus, "active");
  });

  it("resolves orgId from stored subscription for dashboard-initiated subscription events missing custom_data", async () => {
    const fsMock = createTransactionalFirestoreMock();

    await processPaddleEvent(
      {
        event_id: "evt_dash_seed",
        event_type: "subscription.created",
        occurred_at: "2026-12-01T00:00:00Z",
        data: {
          id: "sub_dash_1",
          status: "active",
          custom_data: { orgId: "org-dash" },
          items: [{ quantity: 1, price: { description: "Starter Monthly" } }]
        }
      },
      { store: fsMock.store }
    );

    // Dashboard update omits custom_data.orgId
    const dashUpdate = await processPaddleEvent(
      {
        event_id: "evt_dash_upd",
        event_type: "subscription.updated",
        occurred_at: "2026-12-02T00:00:00Z",
        data: {
          id: "sub_dash_1",
          status: "active",
          items: [{ quantity: 2, price: { description: "Growth Monthly" } }]
        }
      },
      { store: fsMock.store }
    );

    assert.equal(dashUpdate.action, "subscription_updated");
    assert.equal(dashUpdate.orgId, "org-dash");
    assert.equal(fsMock.docs.get("orgs/org-dash")?.tier, "growth");
    assert.equal(fsMock.docs.get("orgs/org-dash")?.seatLimit, 40);
  });

  it("prevents double-credit across distinct event_ids for the same transaction_id and preserves latest payment pointers", async () => {
    const fsMock = createTransactionalFirestoreMock();

    await processPaddleEvent(
      {
        event_id: "evt_tx_seed_sub",
        event_type: "subscription.created",
        occurred_at: "2026-12-01T00:00:00Z",
        data: {
          id: "sub_credit_1",
          status: "active",
          custom_data: { orgId: "org-credit" },
          items: [{ quantity: 1, price: { description: "Growth Monthly" } }]
        }
      },
      { store: fsMock.store }
    );

    // Newer February receipt arrives first
    const febTx = await processPaddleEvent(
      {
        event_id: "evt_tx_feb",
        event_type: "transaction.completed",
        occurred_at: "2026-12-10T00:00:00Z",
        data: {
          id: "txn_feb_01",
          subscription_id: "sub_credit_1",
          status: "completed",
          billed_at: "2026-12-10T00:00:00Z",
          details: { totals: { subtotal: "9900", total: "9900", currency_code: "USD" } }
        }
      },
      { store: fsMock.store }
    );
    assert.equal(febTx.action, "transaction_recorded");
    assert.equal(fsMock.docs.get("orgs/org-credit")?.creditedTransactionCount, 1);
    assert.equal(fsMock.docs.get("orgs/org-credit")?.lastTransactionId, "txn_feb_01");

    // Distinct event_id for the EXACT SAME transaction_id (txn_feb_01) -> double-credit suppressed!
    const dupCredit = await processPaddleEvent(
      {
        event_id: "evt_tx_feb_duplicate_delivery",
        event_type: "transaction.completed",
        occurred_at: "2026-12-10T00:01:00Z",
        data: {
          id: "txn_feb_01",
          subscription_id: "sub_credit_1",
          status: "completed",
          billed_at: "2026-12-10T00:00:00Z",
          details: { totals: { subtotal: "9900", total: "9900", currency_code: "USD" } }
        }
      },
      { store: fsMock.store }
    );
    assert.equal(dupCredit.duplicate, true);
    assert.equal(dupCredit.action, "duplicate_transaction_ignored");
    assert.equal(dupCredit.disposition, "duplicate_transaction_ignored");
    assert.equal(fsMock.docs.get("orgs/org-credit")?.creditedTransactionCount, 1);
    assert.equal(
      fsMock.docs.get("orgs/org-credit/billingHistory/txn_feb_01")?.eventId,
      "evt_tx_feb"
    );

    // Delayed older January receipt (txn_jan_01) arrives out-of-order:
    // Receipt is recorded and counted, but org's latest payment pointer remains txn_feb_01!
    const janTx = await processPaddleEvent(
      {
        event_id: "evt_tx_jan",
        event_type: "transaction.completed",
        occurred_at: "2026-12-01T00:05:00Z",
        data: {
          id: "txn_jan_01",
          subscription_id: "sub_credit_1",
          status: "completed",
          billed_at: "2026-12-01T00:05:00Z",
          details: { totals: { subtotal: "2900", total: "2900", currency_code: "USD" } }
        }
      },
      { store: fsMock.store }
    );
    assert.equal(janTx.action, "transaction_recorded");
    assert.equal(fsMock.docs.get("orgs/org-credit")?.creditedTransactionCount, 2);
    assert.equal(fsMock.docs.get("orgs/org-credit")?.lastTransactionId, "txn_feb_01");
    assert.equal(fsMock.docs.get("orgs/org-credit")?.lastPaidAmount, 9900);
    assert.equal(fsMock.docs.get("orgs/org-credit/billingHistory/txn_jan_01")?.total, 2900);
  });

  it("converges deterministically to identical final state across in-order, reverse, and shuffled event permutations", async () => {
    const lifecycleEvents: PaddleNotificationPayload[] = [
      {
        event_id: "evt_perm_1",
        event_type: "subscription.created",
        occurred_at: "2026-12-01T01:00:00Z",
        data: {
          id: "sub_perm",
          status: "active",
          custom_data: { orgId: "org-perm" },
          items: [{ quantity: 1, price: { description: "Starter Monthly" } }]
        }
      },
      {
        event_id: "evt_perm_2",
        event_type: "subscription.updated",
        occurred_at: "2026-12-01T02:00:00Z",
        data: {
          id: "sub_perm",
          status: "active",
          custom_data: { orgId: "org-perm" },
          items: [{ quantity: 1, price: { description: "Growth Monthly" } }]
        }
      },
      {
        event_id: "evt_perm_3",
        event_type: "subscription.past_due",
        occurred_at: "2026-12-01T03:00:00Z",
        data: {
          id: "sub_perm",
          status: "past_due",
          custom_data: { orgId: "org-perm" }
        }
      },
      {
        event_id: "evt_perm_4",
        event_type: "subscription.updated",
        occurred_at: "2026-12-01T04:00:00Z",
        data: {
          id: "sub_perm",
          status: "active",
          custom_data: { orgId: "org-perm" },
          items: [{ quantity: 1, price: { description: "Pro Annual" } }]
        }
      }
    ];

    const permutations = [
      [0, 1, 2, 3], // chronological
      [3, 2, 1, 0], // completely reversed
      [2, 0, 3, 1], // past_due -> created -> recovery -> middle update
      [1, 3, 0, 2] // growth -> pro -> created -> past_due
    ];

    const snapshots: Array<Record<string, unknown>> = [];
    for (const order of permutations) {
      const fsMock = createTransactionalFirestoreMock();
      for (const idx of order) {
        await processPaddleEvent(lifecycleEvents[idx], { store: fsMock.store });
      }
      const org = fsMock.docs.get("orgs/org-perm")!;
      const sub = fsMock.docs.get(`${PADDLE_SUBSCRIPTIONS_COLLECTION}/sub_perm`)!;
      snapshots.push({
        orgTier: org.tier,
        orgCycle: org.billingCycle,
        orgSeatLimit: org.seatLimit,
        orgStatus: org.subscriptionStatus,
        orgDunning: org.dunningAttempts,
        orgWatermarkMs: org.lastBillingEventOccurredAtMs,
        subTier: sub.tier,
        subStatus: sub.status,
        subDunning: sub.dunningAttempts,
        subWatermarkMs: sub.lastEventOccurredAtMs
      });
    }

    const expected = {
      orgTier: "pro",
      orgCycle: "annual",
      orgSeatLimit: 50,
      orgStatus: "active",
      orgDunning: 0,
      orgWatermarkMs: Date.parse("2026-12-01T04:00:00Z"),
      subTier: "pro",
      subStatus: "active",
      subDunning: 0,
      subWatermarkMs: Date.parse("2026-12-01T04:00:00Z")
    };

    for (const snap of snapshots) {
      assert.deepEqual(snap, expected);
    }
  });
});
