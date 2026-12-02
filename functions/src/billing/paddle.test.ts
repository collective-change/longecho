import { afterEach, beforeEach, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { LEASE_MS } from "../idempotency";
import { initFeatureFlags, resetFeatureFlags } from "../utils/featureFlags";
import {
  PADDLE_EVENTS_COLLECTION,
  PADDLE_SUBSCRIPTIONS_COLLECTION,
  PADDLE_WEBHOOK_FLAG,
  PaddleNotificationPayload,
  PaddleWebhookProcessResult,
  PaddleWebhookStore,
  createPaddleWebhookExpressHandler,
  extractPaddleOrgId,
  extractRawBody,
  firestorePaddleWebhookStore,
  handlePaddleWebhookHttp,
  paddleWebhook,
  processPaddleEvent,
  resolvePaddleTierInfo,
  verifyPaddleSignature
} from "./paddle";
import { paddleWebhook as exportedIndexPaddleWebhook } from "../index";

function signPaddleBody(
  body: string | Buffer,
  secret: string,
  ts = Math.floor(Date.now() / 1000)
): string {
  const payload = Buffer.isBuffer(body) ? body.toString("utf8") : body;
  const h1 = crypto.createHmac("sha256", secret).update(`${ts}:${payload}`).digest("hex");
  return `ts=${ts};h1=${h1}`;
}

interface MemoryPaddleStoreState {
  store: PaddleWebhookStore;
  events: Map<
    string,
    {
      status: "processing" | "completed";
      claimedAt: number;
      result?: PaddleWebhookProcessResult;
      eventType: string;
      orgId: string | null;
      traceId: string | null;
    }
  >;
  orgs: Map<string, Record<string, unknown>>;
  subscriptions: Map<string, Record<string, unknown>>;
  billingHistory: Map<string, Record<string, unknown>>;
  subscriptionTransactions: Map<string, Record<string, unknown>>;
  auditLogs: Map<string, Record<string, unknown>>;
  orgWriteCount: number;
  subWriteCount: number;
  historyWriteCount: number;
  auditWriteCount: number;
}

function createMemoryPaddleStore(): MemoryPaddleStoreState {
  const events: MemoryPaddleStoreState["events"] = new Map();
  const orgs = new Map<string, Record<string, unknown>>();
  const subscriptions = new Map<string, Record<string, unknown>>();
  const billingHistory = new Map<string, Record<string, unknown>>();
  const subscriptionTransactions = new Map<string, Record<string, unknown>>();
  const auditLogs = new Map<string, Record<string, unknown>>();

  const state: MemoryPaddleStoreState = {
    events,
    orgs,
    subscriptions,
    billingHistory,
    subscriptionTransactions,
    auditLogs,
    orgWriteCount: 0,
    subWriteCount: 0,
    historyWriteCount: 0,
    auditWriteCount: 0,
    store: {
      async claimEvent(eventId, meta, nowMs) {
        const existing = events.get(eventId);
        if (existing) {
          if (existing.status === "completed") {
            return { status: "duplicate", previousResult: existing.result };
          }
          if (nowMs - existing.claimedAt < LEASE_MS) {
            return { status: "in_progress" };
          }
        }
        events.set(eventId, {
          status: "processing",
          claimedAt: nowMs,
          eventType: meta.eventType,
          orgId: meta.orgId,
          traceId: meta.traceId
        });
        return { status: "claimed" };
      },
      async completeEvent(eventId, result) {
        const prev = events.get(eventId);
        events.set(eventId, {
          status: "completed",
          claimedAt: prev?.claimedAt ?? Date.now(),
          eventType: prev?.eventType ?? result.eventType ?? "",
          orgId: result.orgId ?? prev?.orgId ?? null,
          traceId: prev?.traceId ?? null,
          result
        });
      },
      async releaseEvent(eventId) {
        events.delete(eventId);
      },
      async mergeOrgBilling(orgId, fields, options) {
        state.orgWriteCount++;
        const prev = orgs.get(orgId) ?? {};
        const next: Record<string, unknown> = { ...prev, ...fields };
        if (options?.incrementDunning) {
          next.dunningAttempts = (Number(prev.dunningAttempts) || 0) + 1;
        }
        orgs.set(orgId, next);
      },
      async upsertSubscription(subscriptionId, fields, options) {
        state.subWriteCount++;
        const prev = subscriptions.get(subscriptionId) ?? {};
        const next: Record<string, unknown> = { ...prev, ...fields };
        if (options?.incrementDunning) {
          next.dunningAttempts = (Number(prev.dunningAttempts) || 0) + 1;
        }
        subscriptions.set(subscriptionId, next);
      },
      async getSubscription(subscriptionId) {
        return subscriptions.get(subscriptionId) ?? null;
      },
      async recordBillingHistory(orgId, transactionId, record) {
        state.historyWriteCount++;
        billingHistory.set(`${orgId}/${transactionId}`, { ...record });
      },
      async recordSubscriptionTransaction(subscriptionId, transactionId, record) {
        subscriptionTransactions.set(`${subscriptionId}/${transactionId}`, { ...record });
      },
      async recordAuditLog(orgId, eventId, entry) {
        state.auditWriteCount++;
        auditLogs.set(`${orgId}/${eventId}`, { ...entry });
      }
    }
  };

  return state;
}

function createMockResponse() {
  let statusCode = 200;
  let body: unknown = undefined;
  const headers: Record<string, string> = {};
  const res = {
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return res;
    },
    status(code: number) {
      statusCode = code;
      return {
        json(payload: unknown) {
          body = payload;
          return res;
        },
        send(payload: unknown) {
          body = payload;
          return res;
        }
      };
    }
  };
  return {
    res,
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
    headers
  };
}

beforeEach(() => {
  resetFeatureFlags();
});

afterEach(() => {
  resetFeatureFlags();
});

describe("verifyPaddleSignature", () => {
  it("validates authentic HMAC-SHA256 signatures for string and Buffer payloads", () => {
    const secret = "pdl_ntfset_live_secret_001";
    const rawBody = JSON.stringify({ event_id: "evt_1", event_type: "subscription.created", data: { id: "sub_1" } });
    const now = 1_800_000_000;
    const header = signPaddleBody(rawBody, secret, now);

    assert.equal(verifyPaddleSignature(rawBody, header, secret, 300, now), true);
    assert.equal(verifyPaddleSignature(Buffer.from(rawBody, "utf8"), header, secret, 300, now + 300), true);
    assert.equal(verifyPaddleSignature(rawBody, header, secret, 300, now - 300), true);
  });

  it("supports secret rotation with multiple h1 digests and falls back to PADDLE_WEBHOOK_SECRET", () => {
    const secret = "pdl_ntfset_env_secret_002";
    const rawBody = '{"event_type":"subscription.updated","data":{"id":"sub_2"}}';
    const now = Math.floor(Date.now() / 1000);
    const valid = signPaddleBody(rawBody, secret, now);
    const validH1 = valid.split("h1=")[1];
    const rotatedHeader = `ts=${now};h1=${"aa".repeat(32)};h1=${validH1}`;

    assert.equal(verifyPaddleSignature(rawBody, rotatedHeader, secret, 300, now), true);

    const prevEnv = process.env.PADDLE_WEBHOOK_SECRET;
    try {
      process.env.PADDLE_WEBHOOK_SECRET = secret;
      assert.equal(verifyPaddleSignature(rawBody, valid), true);
    } finally {
      if (prevEnv === undefined) delete process.env.PADDLE_WEBHOOK_SECRET;
      else process.env.PADDLE_WEBHOOK_SECRET = prevEnv;
    }
  });

  it("rejects forged, tampered, missing, or malformed signatures", () => {
    const secret = "pdl_ntfset_secret_003";
    const rawBody = '{"event_type":"subscription.created","data":{"id":"sub_3"}}';
    const now = 1_800_000_000;
    const valid = signPaddleBody(rawBody, secret, now);

    assert.equal(verifyPaddleSignature(`${rawBody} `, valid, secret, 300, now), false);
    assert.equal(verifyPaddleSignature(rawBody, valid, "wrong_secret", 300, now), false);
    assert.equal(verifyPaddleSignature(rawBody, `ts=${now};h1=${"00".repeat(32)}`, secret, 300, now), false);
    assert.equal(verifyPaddleSignature(rawBody, undefined, secret, 300, now), false);
    assert.equal(verifyPaddleSignature(rawBody, "", secret, 300, now), false);
    assert.equal(verifyPaddleSignature(rawBody, valid, "", 300, now), false);
    assert.equal(verifyPaddleSignature(rawBody, "ts=notanumber;h1=deadbeef", secret, 300, now), false);
    assert.equal(verifyPaddleSignature(rawBody, `ts=${now};h1=xyz_not_hex`, secret, 300, now), false);
    assert.equal(verifyPaddleSignature(rawBody, `ts=${now};h1=abc`, secret, 300, now), false);
  });

  it("rejects expired or future-skewed timestamps outside the 5-minute replay window", () => {
    const secret = "pdl_ntfset_secret_004";
    const rawBody = '{"event_type":"subscription.created","data":{"id":"sub_4"}}';
    const ts = 1_800_000_000;
    const sig = signPaddleBody(rawBody, secret, ts);

    // 301 seconds old -> rejected
    assert.equal(verifyPaddleSignature(rawBody, sig, secret, 300, ts + 301), false);
    // 301 seconds in the future -> rejected
    assert.equal(verifyPaddleSignature(rawBody, sig, secret, 300, ts - 301), false);
  });
});

describe("resolvePaddleTierInfo & extractPaddleOrgId", () => {
  it("maps env price IDs, price descriptions, billing intervals, and custom_data orgId variants", () => {
    const env = {
      PADDLE_PRICE_STARTER_MONTHLY: "pri_starter_mo_123",
      PADDLE_PRICE_GROWTH_ANNUAL: "pri_growth_yr_456",
      PADDLE_PRICE_PRO_MONTHLY: "pri_pro_mo_789"
    };

    assert.deepEqual(
      resolvePaddleTierInfo({ id: "sub_1", items: [{ price: { id: "pri_growth_yr_456" } }] }, null, env),
      { tier: "growth", seatLimit: 20, billingCycle: "annual" }
    );
    assert.deepEqual(
      resolvePaddleTierInfo(
        { id: "sub_2", items: [{ price: { description: "Pro Plan", billing_cycle: { interval: "year" } } }] },
        null,
        {}
      ),
      { tier: "pro", seatLimit: 50, billingCycle: "annual" }
    );
    assert.deepEqual(
      resolvePaddleTierInfo(
        { id: "sub_3", items: [{ price: { description: "Starter Monthly" } }] },
        null,
        {}
      ),
      { tier: "starter", seatLimit: 5, billingCycle: "monthly" }
    );
    assert.equal(resolvePaddleTierInfo({ id: "sub_4" }, null, {}), null);

    // Supports both data.custom_data.orgId and top-level custom_data.orgId
    assert.equal(
      extractPaddleOrgId({
        event_type: "subscription.created",
        data: { id: "sub_1", custom_data: { orgId: "org-nested" } }
      }),
      "org-nested"
    );
    assert.equal(
      extractPaddleOrgId({
        event_type: "subscription.created",
        custom_data: { orgId: "org-top-level" },
        data: { id: "sub_1" }
      }),
      "org-top-level"
    );
    assert.equal(
      extractPaddleOrgId({
        event_type: "subscription.created",
        data: { id: "sub_1", custom_data: { org_id: "org-snake" } }
      }),
      "org-snake"
    );
  });
});

describe("Paddle subscription lifecycle state machine", () => {
  it("handles subscription.created and subscription.activated with tier mapping and audit logs", async () => {
    const mem = createMemoryPaddleStore();
    const env = { PADDLE_PRICE_PRO_ANNUAL: "pri_pro_annual_live" };

    const createdPayload: PaddleNotificationPayload = {
      event_id: "evt_sub_created_01",
      event_type: "subscription.created",
      data: {
        id: "sub_paddle_100",
        status: "active",
        customer_id: "ctm_100",
        currency_code: "USD",
        custom_data: { orgId: "org-alpha", userId: "user-1" },
        next_billed_at: "2027-01-02T00:00:00Z",
        current_billing_period: {
          starts_at: "2026-12-02T00:00:00Z",
          ends_at: "2027-01-02T00:00:00Z"
        },
        management_urls: {
          update_payment_method: "https://paddle.com/update/100",
          cancel: "https://paddle.com/cancel/100"
        },
        items: [
          {
            quantity: 1,
            price: {
              id: "pri_growth_monthly",
              description: "Growth Monthly",
              unit_price: { amount: "9900", currency_code: "USD" }
            },
            product: { name: "Longecho" }
          }
        ],
        details: { totals: { subtotal: "9900", total: "9900", currency_code: "USD" } }
      }
    };

    const r1 = await processPaddleEvent(createdPayload, { store: mem.store, env });
    assert.equal(r1.received, true);
    assert.equal(r1.action, "subscription_activated");
    assert.equal(r1.tier, "growth");
    assert.equal(r1.seatLimit, 20);
    assert.equal(r1.subscriptionStatus, "active");

    const orgAlpha = mem.orgs.get("org-alpha")!;
    assert.equal(orgAlpha.tier, "growth");
    assert.equal(orgAlpha.subscriptionTier, "growth");
    assert.equal(orgAlpha.paddleSubscriptionId, "sub_paddle_100");
    assert.equal(orgAlpha.billingSubscriptionId, "sub_paddle_100");
    assert.equal(orgAlpha.subscriptionStatus, "active");
    assert.equal(orgAlpha.seatLimit, 20);
    assert.equal(orgAlpha.billingCycle, "monthly");
    assert.equal(orgAlpha.dunningAttempts, 0);

    const subDoc = mem.subscriptions.get("sub_paddle_100")!;
    assert.equal(subDoc.orgId, "org-alpha");
    assert.equal(subDoc.status, "active");
    assert.equal(subDoc.tier, "growth");

    const audit = mem.auditLogs.get("org-alpha/evt_sub_created_01")!;
    assert.equal(audit.action, "subscription_activated");
    assert.equal(audit.tier, "growth");

    // subscription.activated with top-level custom_data and env Price ID mapping
    const activatedPayload: PaddleNotificationPayload = {
      event_id: "evt_sub_activated_02",
      event_type: "subscription.activated",
      custom_data: { orgId: "org-beta" },
      data: {
        id: "sub_paddle_200",
        status: "active",
        customer_id: "ctm_200",
        items: [{ quantity: 1, price: { id: "pri_pro_annual_live" } }]
      }
    };
    const r2 = await processPaddleEvent(activatedPayload, { store: mem.store, env });
    assert.equal(r2.action, "subscription_activated");
    assert.equal(r2.tier, "pro");
    assert.equal(r2.seatLimit, 50);
    assert.equal(mem.orgs.get("org-beta")!.tier, "pro");
    assert.equal(mem.orgs.get("org-beta")!.billingCycle, "annual");
    assert.equal(mem.orgs.get("org-beta")!.paddleSubscriptionId, "sub_paddle_200");
  });

  it("reconciles subscription.updated for tier changes, seat quantity scaling, and scheduled cancellations", async () => {
    const mem = createMemoryPaddleStore();

    // Seed starter subscription
    await processPaddleEvent(
      {
        event_id: "evt_upd_seed",
        event_type: "subscription.created",
        data: {
          id: "sub_upd_1",
          status: "active",
          custom_data: { orgId: "org-upd" },
          items: [{ quantity: 1, price: { description: "Starter Monthly" } }]
        }
      },
      { store: mem.store }
    );
    assert.equal(mem.orgs.get("org-upd")!.tier, "starter");
    assert.equal(mem.orgs.get("org-upd")!.seatLimit, 5);

    // Upgrade to Growth with quantity 2 -> 40 seats + scheduled cancel
    const updated = await processPaddleEvent(
      {
        event_id: "evt_upd_upgrade",
        event_type: "subscription.updated",
        data: {
          id: "sub_upd_1",
          status: "active",
          custom_data: { orgId: "org-upd" },
          scheduled_change: { action: "cancel", effective_at: "2027-02-01T00:00:00Z" },
          items: [{ quantity: 2, price: { description: "Growth Annual" } }]
        }
      },
      { store: mem.store }
    );
    assert.equal(updated.action, "subscription_updated");
    assert.equal(updated.tier, "growth");
    assert.equal(updated.seatLimit, 40);
    assert.equal(mem.orgs.get("org-upd")!.tier, "growth");
    assert.equal(mem.orgs.get("org-upd")!.seatLimit, 40);
    assert.equal(mem.orgs.get("org-upd")!.subscriptionQuantity, 2);
    assert.equal(mem.orgs.get("org-upd")!.cancelAtPeriodEnd, true);
    assert.equal(mem.orgs.get("org-upd")!.subscriptionEndsAt, "2027-02-01T00:00:00Z");

    // Status-only update without items preserves existing tier and seatLimit
    await processPaddleEvent(
      {
        event_id: "evt_upd_status_only",
        event_type: "subscription.updated",
        data: {
          id: "sub_upd_1",
          status: "paused",
          custom_data: { orgId: "org-upd" }
        }
      },
      { store: mem.store }
    );
    assert.equal(mem.orgs.get("org-upd")!.subscriptionStatus, "paused");
    assert.equal(mem.orgs.get("org-upd")!.tier, "growth");
    assert.equal(mem.orgs.get("org-upd")!.seatLimit, 40);
  });

  it("handles subscription.canceled preserving access until current_billing_period.ends_at or downgrading to community", async () => {
    const mem = createMemoryPaddleStore();
    const fixedNow = Date.parse("2026-12-02T12:00:00Z");

    // Org 1: canceled mid-period with future current_billing_period.ends_at -> preserve Pro access
    await processPaddleEvent(
      {
        event_id: "evt_cancel_seed_1",
        event_type: "subscription.created",
        data: {
          id: "sub_c1",
          status: "active",
          custom_data: { orgId: "org-grace" },
          items: [{ quantity: 1, price: { description: "Pro Monthly" } }]
        }
      },
      { store: mem.store, now: () => fixedNow }
    );

    const graceRes = await processPaddleEvent(
      {
        event_id: "evt_cancel_grace_1",
        event_type: "subscription.canceled",
        data: {
          id: "sub_c1",
          status: "canceled",
          canceled_at: "2026-12-02T12:00:00Z",
          current_billing_period: {
            starts_at: "2026-11-15T00:00:00Z",
            ends_at: "2026-12-15T00:00:00Z"
          },
          custom_data: { orgId: "org-grace" }
        }
      },
      { store: mem.store, now: () => fixedNow }
    );
    assert.equal(graceRes.action, "subscription_canceled_grace_period");
    assert.equal(graceRes.subscriptionStatus, "canceled");
    const graceOrg = mem.orgs.get("org-grace")!;
    assert.equal(graceOrg.subscriptionStatus, "canceled");
    assert.equal(graceOrg.tier, "pro");
    assert.equal(graceOrg.subscriptionTier, "pro");
    assert.equal(graceOrg.seatLimit, 50);
    assert.equal(graceOrg.accessPreservedUntil, "2026-12-15T00:00:00Z");
    assert.equal(graceOrg.downgradeScheduled, true);

    // Org 2: canceled with no future billing period -> immediately fallback to community
    await processPaddleEvent(
      {
        event_id: "evt_cancel_seed_2",
        event_type: "subscription.created",
        data: {
          id: "sub_c2",
          status: "active",
          custom_data: { orgId: "org-immediate" },
          items: [{ quantity: 1, price: { description: "Growth Monthly" } }]
        }
      },
      { store: mem.store, now: () => fixedNow }
    );

    const immediateRes = await processPaddleEvent(
      {
        event_id: "evt_cancel_imm_2",
        event_type: "subscription.canceled",
        data: {
          id: "sub_c2",
          status: "canceled",
          canceled_at: "2026-12-02T12:00:00Z",
          custom_data: { orgId: "org-immediate" }
        }
      },
      { store: mem.store, now: () => fixedNow }
    );
    assert.equal(immediateRes.action, "subscription_canceled_downgraded");
    assert.equal(immediateRes.tier, "community");
    assert.equal(immediateRes.seatLimit, 1);
    const immOrg = mem.orgs.get("org-immediate")!;
    assert.equal(immOrg.subscriptionStatus, "canceled");
    assert.equal(immOrg.tier, "community");
    assert.equal(immOrg.subscriptionTier, "community");
    assert.equal(immOrg.seatLimit, 1);
    assert.equal(immOrg.accessPreservedUntil, null);
    assert.equal(immOrg.downgradeScheduled, false);
  });

  it("handles subscription.past_due dunning attempts and resets counter upon recovery", async () => {
    const mem = createMemoryPaddleStore();

    await processPaddleEvent(
      {
        event_id: "evt_dun_seed",
        event_type: "subscription.created",
        data: {
          id: "sub_dun_1",
          status: "active",
          custom_data: { orgId: "org-dun" },
          items: [{ quantity: 1, price: { description: "Pro Monthly" } }]
        }
      },
      { store: mem.store }
    );

    const d1 = await processPaddleEvent(
      {
        event_id: "evt_dun_attempt_1",
        event_type: "subscription.past_due",
        occurred_at: "2026-12-03T08:00:00Z",
        data: {
          id: "sub_dun_1",
          status: "past_due",
          custom_data: { orgId: "org-dun" },
          management_urls: { update_payment_method: "https://paddle.com/fix/1" }
        }
      },
      { store: mem.store }
    );
    assert.equal(d1.action, "subscription_past_due_recorded");
    assert.equal(d1.subscriptionStatus, "past_due");
    assert.equal(mem.orgs.get("org-dun")!.subscriptionStatus, "past_due");
    assert.equal(mem.orgs.get("org-dun")!.dunningAttempts, 1);
    assert.equal(mem.orgs.get("org-dun")!.updatePaymentMethodUrl, "https://paddle.com/fix/1");
    assert.equal(mem.subscriptions.get("sub_dun_1")!.dunningAttempts, 1);
    assert.equal(mem.auditLogs.get("org-dun/evt_dun_attempt_1")!.kind, "dunning");

    // Second dunning signal increments counter to 2
    await processPaddleEvent(
      {
        event_id: "evt_dun_attempt_2",
        event_type: "transaction.payment_failed",
        occurred_at: "2026-12-06T08:00:00Z",
        data: {
          id: "txn_fail_2",
          subscription_id: "sub_dun_1",
          custom_data: { orgId: "org-dun" }
        }
      },
      { store: mem.store }
    );
    assert.equal(mem.orgs.get("org-dun")!.dunningAttempts, 2);
    assert.equal(mem.subscriptions.get("sub_dun_1")!.dunningAttempts, 2);

    // Recovery via subscription.updated -> active resets dunningAttempts
    await processPaddleEvent(
      {
        event_id: "evt_dun_recovered",
        event_type: "subscription.updated",
        data: {
          id: "sub_dun_1",
          status: "active",
          custom_data: { orgId: "org-dun" }
        }
      },
      { store: mem.store }
    );
    assert.equal(mem.orgs.get("org-dun")!.subscriptionStatus, "active");
    assert.equal(mem.orgs.get("org-dun")!.dunningAttempts, 0);
  });

  it("handles transaction.completed recording receipts in org billingHistory and subscription transactions", async () => {
    const mem = createMemoryPaddleStore();

    // Seed subscription so fallback orgId resolution can be tested too
    await processPaddleEvent(
      {
        event_id: "evt_tx_seed",
        event_type: "subscription.created",
        data: {
          id: "sub_tx_1",
          status: "active",
          custom_data: { orgId: "org-tx" },
          items: [{ quantity: 1, price: { description: "Growth Monthly" } }]
        }
      },
      { store: mem.store }
    );

    const txRes = await processPaddleEvent(
      {
        event_id: "evt_tx_completed_1",
        event_type: "transaction.completed",
        occurred_at: "2026-12-02T10:00:00Z",
        data: {
          id: "txn_01abc",
          subscription_id: "sub_tx_1",
          customer_id: "ctm_tx_1",
          status: "completed",
          origin: "subscription_recurring",
          invoice_id: "inv_001",
          invoice_number: "INV-2026-0001",
          receipt_url: "https://paddle.com/receipts/txn_01abc",
          billed_at: "2026-12-02T10:00:00Z",
          billing_period: {
            starts_at: "2026-12-02T00:00:00Z",
            ends_at: "2027-01-02T00:00:00Z"
          },
          details: {
            totals: { subtotal: "9000", tax: "900", total: "9900", currency_code: "USD" }
          }
        }
      },
      { store: mem.store }
    );

    assert.equal(txRes.action, "transaction_recorded");
    assert.equal(txRes.orgId, "org-tx");
    assert.equal(txRes.transactionId, "txn_01abc");

    const historyDoc = mem.billingHistory.get("org-tx/txn_01abc")!;
    assert.equal(historyDoc.transactionId, "txn_01abc");
    assert.equal(historyDoc.invoiceNumber, "INV-2026-0001");
    assert.equal(historyDoc.receiptUrl, "https://paddle.com/receipts/txn_01abc");
    assert.equal(historyDoc.subtotal, 9000);
    assert.equal(historyDoc.tax, 900);
    assert.equal(historyDoc.total, 9900);
    assert.equal(historyDoc.currency, "USD");

    const subTxDoc = mem.subscriptionTransactions.get("sub_tx_1/txn_01abc")!;
    assert.equal(subTxDoc.transactionId, "txn_01abc");
    assert.equal(mem.orgs.get("org-tx")!.lastTransactionId, "txn_01abc");
  });
});

describe("Idempotent event deduplication & failure recovery", () => {
  it("suppresses duplicate replayed event IDs with 200 OK without mutating state", async () => {
    const mem = createMemoryPaddleStore();
    const secret = "pdl_idem_secret";
    const now = 1_800_000_000_000;
    const body = JSON.stringify({
      event_id: "evt_replay_001",
      event_type: "subscription.created",
      data: {
        id: "sub_replay_1",
        status: "active",
        custom_data: { orgId: "org-replay" },
        items: [{ quantity: 1, price: { description: "Pro Monthly" } }]
      }
    });
    const sig = signPaddleBody(body, secret, Math.floor(now / 1000));

    const first = await handlePaddleWebhookHttp(
      body,
      { "paddle-signature": sig },
      { secret, requireSignature: true, store: mem.store, now: () => now }
    );
    assert.equal(first.status, 200);
    assert.equal((first.body as PaddleWebhookProcessResult).action, "subscription_activated");
    assert.equal(mem.orgWriteCount, 1);
    assert.equal(mem.subWriteCount, 1);
    assert.equal(mem.auditWriteCount, 1);

    // Replay the exact same event_id
    const second = await handlePaddleWebhookHttp(
      body,
      { "paddle-signature": sig },
      { secret, requireSignature: true, store: mem.store, now: () => now + 5_000 }
    );
    assert.equal(second.status, 200);
    const secondBody = second.body as PaddleWebhookProcessResult;
    assert.equal(secondBody.received, true);
    assert.equal(secondBody.duplicate, true);
    assert.equal(secondBody.action, "duplicate_ignored");
    // No state mutations occurred on replay
    assert.equal(mem.orgWriteCount, 1);
    assert.equal(mem.subWriteCount, 1);
    assert.equal(mem.auditWriteCount, 1);
  });

  it("returns 409 for in-flight concurrent delivery, reclaims expired lease, and releases claim on error", async () => {
    const mem = createMemoryPaddleStore();
    const secret = "pdl_lease_secret";
    const t0 = 1_800_000_000_000;

    // Seed an active in-progress claim
    mem.events.set("evt_inflight_1", {
      status: "processing",
      claimedAt: t0,
      eventType: "subscription.updated",
      orgId: "org-1",
      traceId: null
    });

    const body = JSON.stringify({
      event_id: "evt_inflight_1",
      event_type: "subscription.updated",
      data: { id: "sub_1", status: "active", custom_data: { orgId: "org-1" } }
    });
    const sigNow = signPaddleBody(body, secret, Math.floor((t0 + 10_000) / 1000));
    const conflict = await handlePaddleWebhookHttp(
      body,
      { "paddle-signature": sigNow },
      { secret, requireSignature: true, store: mem.store, now: () => t0 + 10_000 }
    );
    assert.equal(conflict.status, 409);

    // After LEASE_MS expires, abandoned claim is safely reclaimed
    const afterLease = t0 + LEASE_MS + 1_000;
    const sigAfter = signPaddleBody(body, secret, Math.floor(afterLease / 1000));
    const reclaimed = await handlePaddleWebhookHttp(
      body,
      { "paddle-signature": sigAfter },
      { secret, requireSignature: true, store: mem.store, now: () => afterLease }
    );
    assert.equal(reclaimed.status, 200);
    assert.equal((reclaimed.body as PaddleWebhookProcessResult).action, "subscription_updated");

    // Failed write releases claim so retry succeeds
    let shouldFail = true;
    const flakyStore: PaddleWebhookStore = {
      ...mem.store,
      async mergeOrgBilling(orgId, fields, options) {
        if (shouldFail) throw new Error("transient firestore failure");
        return mem.store.mergeOrgBilling(orgId, fields, options);
      }
    };
    const retryPayload: PaddleNotificationPayload = {
      event_id: "evt_retry_after_fail",
      event_type: "subscription.created",
      data: { id: "sub_retry", status: "active", custom_data: { orgId: "org-retry" } }
    };
    await assert.rejects(() => processPaddleEvent(retryPayload, { store: flakyStore }));
    assert.equal(mem.events.has("evt_retry_after_fail"), false);

    shouldFail = false;
    const recovered = await processPaddleEvent(retryPayload, { store: flakyStore });
    assert.equal(recovered.action, "subscription_activated");
    assert.equal(mem.events.get("evt_retry_after_fail")?.status, "completed");
  });

  it("respects feature flag rollout gate and handles missing orgId safely", async () => {
    const mem = createMemoryPaddleStore();
    initFeatureFlags({
      flags: { [PADDLE_WEBHOOK_FLAG]: { enabled: false, default: true } }
    });

    const gated = await processPaddleEvent(
      {
        event_id: "evt_flag_off",
        event_type: "subscription.created",
        data: { id: "sub_off", status: "active", custom_data: { orgId: "org-off" } }
      },
      { store: mem.store }
    );
    assert.equal(gated.action, "feature_flag_disabled");
    assert.equal(mem.orgWriteCount, 0);

    resetFeatureFlags();
    const missingOrg = await processPaddleEvent(
      {
        event_id: "evt_no_org",
        event_type: "subscription.created",
        data: { id: "sub_no_org", status: "active" }
      },
      { store: mem.store }
    );
    assert.equal(missingOrg.action, "missing_org_id");
    assert.equal(mem.orgWriteCount, 0);
  });
});

describe("Express/Cloud Function handler & Firestore store adapter", () => {
  it("enforces POST, rawBody signature check, correlation ID echo, and error status codes", async () => {
    const mem = createMemoryPaddleStore();
    const secret = "pdl_http_secret";
    const now = 1_800_000_000_000;
    const handler = createPaddleWebhookExpressHandler({
      secret,
      requireSignature: true,
      store: mem.store,
      now: () => now
    });

    // Non-POST rejected with 405
    const res405 = createMockResponse();
    await handler({ method: "GET", headers: {}, body: {} }, res405.res);
    assert.equal(res405.statusCode, 405);

    // Missing signature -> 401
    const res401 = createMockResponse();
    await handler(
      { method: "POST", headers: { "x-correlation-id": "trace-401" }, rawBody: Buffer.from("{}"), body: {} },
      res401.res
    );
    assert.equal(res401.statusCode, 401);
    assert.equal(res401.headers["x-correlation-id"], "trace-401");

    // Verifies exact rawBody bytes even when req.body has different key ordering
    const rawString =
      '{"data":{"custom_data":{"orgId":"org-raw"},"id":"sub_raw","status":"active","items":[{"price":{"description":"Starter Monthly"}}]},"event_id":"evt_raw_1","event_type":"subscription.created"}';
    const sig = signPaddleBody(rawString, secret, Math.floor(now / 1000));
    const res200 = createMockResponse();
    await handler(
      {
        method: "POST",
        headers: { "Paddle-Signature": sig, "x-correlation-id": "trace-raw-ok" },
        rawBody: Buffer.from(rawString, "utf8"),
        body: { reordered: true }
      },
      res200.res
    );
    assert.equal(res200.statusCode, 200);
    assert.equal(res200.headers["x-correlation-id"], "trace-raw-ok");
    assert.equal((res200.body as PaddleWebhookProcessResult).action, "subscription_activated");
    assert.equal(mem.orgs.get("org-raw")!.paddleSubscriptionId, "sub_raw");

    // Invalid JSON -> 400
    const badJson = "{not-valid-json";
    const res400 = createMockResponse();
    await handler(
      {
        method: "POST",
        headers: { "paddle-signature": signPaddleBody(badJson, secret, Math.floor(now / 1000)) },
        rawBody: Buffer.from(badJson, "utf8"),
        body: {}
      },
      res400.res
    );
    assert.equal(res400.statusCode, 400);

    // Missing event_id -> 400
    const noEventId = JSON.stringify({ event_type: "subscription.created", data: { id: "sub_x" } });
    const resNoId = createMockResponse();
    await handler(
      {
        method: "POST",
        headers: { "paddle-signature": signPaddleBody(noEventId, secret, Math.floor(now / 1000)) },
        rawBody: Buffer.from(noEventId, "utf8"),
        body: {}
      },
      resNoId.res
    );
    assert.equal(resNoId.statusCode, 400);

    // extractRawBody helpers
    assert.equal(extractRawBody({ rawBody: "abc" }).toString("utf8"), "abc");
    assert.equal(extractRawBody({ body: Buffer.from("def") }).toString("utf8"), "def");
    assert.equal(extractRawBody({ body: "ghi" }).toString("utf8"), "ghi");

    // Verify functions/src/index.ts exports the canonical paddleWebhook endpoint
    assert.equal(exportedIndexPaddleWebhook, paddleWebhook);
    assert.equal(typeof exportedIndexPaddleWebhook, "function");
  });

  it("writes to expected Firestore paths via firestorePaddleWebhookStore", async () => {
    const docs = new Map<string, Record<string, unknown>>();
    const makeDocRef = (path: string) => ({
      path,
      async get() {
        const d = docs.get(path);
        return { exists: d !== undefined, data: () => d };
      },
      async set(data: Record<string, unknown>, opts?: { merge?: boolean }) {
        docs.set(path, opts?.merge ? { ...(docs.get(path) ?? {}), ...data } : { ...data });
      },
      async delete() {
        docs.delete(path);
      }
    });

    const mockDb = {
      doc: (path: string) => makeDocRef(path),
      collection: (col: string) => ({
        doc: (id: string) => makeDocRef(`${col}/${id}`)
      }),
      async runTransaction<T>(
        fn: (tx: {
          get: (ref: ReturnType<typeof makeDocRef>) => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>;
          set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) => void;
        }) => Promise<T>
      ) {
        return fn({
          get: (ref) => ref.get(),
          set: (ref, data) => {
            docs.set(ref.path, { ...data });
          }
        });
      }
    } as unknown as Firestore;

    const fsStore = firestorePaddleWebhookStore(() => mockDb);

    await processPaddleEvent(
      {
        event_id: "evt_fs_1",
        event_type: "subscription.created",
        data: {
          id: "sub_fs_1",
          status: "active",
          customer_id: "ctm_fs_1",
          custom_data: { orgId: "org-fs" },
          items: [{ quantity: 1, price: { description: "Pro Monthly" } }]
        }
      },
      { store: fsStore }
    );

    assert.equal(docs.get(`${PADDLE_EVENTS_COLLECTION}/evt_fs_1`)?.status, "completed");
    assert.equal(docs.get("orgs/org-fs")?.tier, "pro");
    assert.equal(docs.get("orgs/org-fs")?.paddleSubscriptionId, "sub_fs_1");
    assert.equal(docs.get(`${PADDLE_SUBSCRIPTIONS_COLLECTION}/sub_fs_1`)?.orgId, "org-fs");
    assert.equal(docs.get("orgs/org-fs/billingAuditLogs/evt_fs_1")?.action, "subscription_activated");

    // Duplicate check through Firestore store
    const dup = await processPaddleEvent(
      {
        event_id: "evt_fs_1",
        event_type: "subscription.created",
        data: {
          id: "sub_fs_1",
          status: "active",
          custom_data: { orgId: "org-fs" },
          items: [{ quantity: 1, price: { description: "Starter Monthly" } }]
        }
      },
      { store: fsStore }
    );
    assert.equal(dup.duplicate, true);
    assert.equal(docs.get("orgs/org-fs")?.tier, "pro");

    // Transaction completed writes both billingHistory and subscriptions/transactions
    await processPaddleEvent(
      {
        event_id: "evt_fs_tx_1",
        event_type: "transaction.completed",
        data: {
          id: "txn_fs_1",
          subscription_id: "sub_fs_1",
          status: "completed",
          invoice_number: "INV-FS-1",
          details: { totals: { total: "19900", currency_code: "USD" } }
        }
      },
      { store: fsStore }
    );
    assert.equal(docs.get("orgs/org-fs/billingHistory/txn_fs_1")?.invoiceNumber, "INV-FS-1");
    assert.equal(
      docs.get(`${PADDLE_SUBSCRIPTIONS_COLLECTION}/sub_fs_1/transactions/txn_fs_1`)?.total,
      19900
    );
  });
});
