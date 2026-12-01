import { afterEach, beforeEach, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as crypto from "crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { IdempotencyRecord, IdempotencyStore, LEASE_MS } from "../idempotency";
import { initFeatureFlags, resetFeatureFlags } from "../utils/featureFlags";
import {
  BILLING_PADDLE_FLAG,
  DEFAULT_BILLING_PROVIDER,
  getBillingProvider,
  resolveProviderName
} from "./providerFactory";
import {
  BILLING_SCHEMA_VERSION,
  BillingDomainEvent,
  BillingProviderError
} from "./types";
import {
  BillingOrgStore,
  handleBillingWebhook,
  processDomainEvent
} from "./billingWebhook";
import {
  PADDLE_LIVE_API,
  PADDLE_SANDBOX_API,
  PaddleAdapter,
  PaddleBillingAdapter,
  PaddleWebhookPayload,
  mapPaddleStatus,
  verifyPaddleSignature
} from "./adapters/paddleAdapter";
import {
  LemonSqueezyAdapter,
  LemonSqueezyWebhookPayload,
  mapLemonSqueezyStatus
} from "./adapters/lemonSqueezyAdapter";
import { StripeAdapter, StripeEvent, mapStripeStatus } from "./adapters/stripeAdapter";
import {
  BILLING_FAILURE_THRESHOLD,
  getBillingCircuitMetrics,
  resetBillingCircuits
} from "./resilience";
import { processWebhookPayload } from "./lemonSqueezy";

function memoryIdempotencyStore() {
  const docs = new Map<string, IdempotencyRecord>();
  const store: IdempotencyStore = {
    async claim(id, fingerprint, now) {
      const rec = docs.get(id);
      if (rec) {
        if (rec.fingerprint !== fingerprint) return { status: "mismatch" };
        if (rec.state === "completed") return { status: "replay", result: rec.result ?? "null" };
        if (now - rec.claimedAt < LEASE_MS) return { status: "in_progress" };
      }
      docs.set(id, { state: "in_progress", fingerprint, claimedAt: now });
      return { status: "claimed" };
    },
    async complete(id, result) {
      docs.set(id, { ...docs.get(id)!, state: "completed", result });
    },
    async release(id) {
      docs.delete(id);
    }
  };
  return { store, docs };
}

function memoryOrgStore() {
  const orgs = new Map<string, Record<string, unknown>>();
  const writes: Array<{ orgId: string; fields: Record<string, unknown> }> = [];
  const store: BillingOrgStore = {
    async mergeOrgBilling(orgId, fields) {
      writes.push({ orgId, fields });
      const prev = orgs.get(orgId) ?? {};
      orgs.set(orgId, { ...prev, ...fields });
    }
  };
  return { store, orgs, writes };
}

function signPaddle(body: string, secret: string, ts = Math.floor(Date.now() / 1000)): string {
  const h1 = crypto.createHmac("sha256", secret).update(`${ts}:${body}`).digest("hex");
  return `ts=${ts};h1=${h1}`;
}

function signStripe(body: string, secret: string, ts = Math.floor(Date.now() / 1000)): string {
  const v1 = crypto.createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
  return `t=${ts},v1=${v1}`;
}

function signLemonSqueezy(body: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(body).digest("hex");
}

const noopSleep = async () => {};
const zeroRandom = () => 0;

beforeEach(() => {
  resetBillingCircuits();
  resetFeatureFlags();
});

afterEach(() => {
  resetBillingCircuits();
  resetFeatureFlags();
});

describe("providerFactory & safe rollout", () => {
  it("defaults to Paddle as primary MoR (Decision M-2)", () => {
    assert.equal(DEFAULT_BILLING_PROVIDER, "paddle");
    assert.equal(resolveProviderName({}), "paddle");
    assert.equal(getBillingProvider("paddle").name, "paddle");
    assert.equal(getBillingProvider("lemonSqueezy").name, "lemonSqueezy");
    assert.equal(getBillingProvider("stripe").name, "stripe");
  });

  it("supports BILLING_PROVIDER env override and rejects unknown vendors", () => {
    assert.equal(resolveProviderName({ BILLING_PROVIDER: "lemonSqueezy" }), "lemonSqueezy");
    assert.equal(resolveProviderName({ BILLING_PROVIDER: "stripe" }), "stripe");
    assert.equal(resolveProviderName({ BILLING_PROVIDER: " paddle " }), "paddle");
    assert.throws(
      () => resolveProviderName({ BILLING_PROVIDER: "braintree" }),
      (err: unknown) => err instanceof BillingProviderError && err.code === "not_configured"
    );
  });

  it("supports feature flag rollback, org whitelist, and percentage rollout", () => {
    initFeatureFlags({
      flags: {
        [BILLING_PADDLE_FLAG]: { enabled: false, default: true }
      }
    });
    assert.equal(resolveProviderName({}, { orgId: "org-1" }), "lemonSqueezy");
    // Explicit env override wins over feature flag
    assert.equal(resolveProviderName({ BILLING_PROVIDER: "paddle" }, { orgId: "org-1" }), "paddle");

    initFeatureFlags({
      flags: {
        [BILLING_PADDLE_FLAG]: { orgs: ["canary-org"], default: false }
      }
    });
    assert.equal(resolveProviderName({}, { orgId: "canary-org" }), "paddle");
    assert.equal(resolveProviderName({}, { orgId: "other-org" }), "lemonSqueezy");
  });
});

describe("PaddleAdapter", () => {
  it("exposes PaddleBillingAdapter alias, metadata, and resolves price IDs from env", () => {
    assert.equal(PaddleBillingAdapter, PaddleAdapter);
    const adapter = new PaddleBillingAdapter();
    assert.equal(adapter.name, "paddle");
    assert.equal(adapter.webhookSignatureHeader, "paddle-signature");
    assert.equal(
      adapter.resolvePlanId("growth", "annual", { PADDLE_PRICE_GROWTH_ANNUAL: "pri_growth_yr" }),
      "pri_growth_yr"
    );
    assert.equal(adapter.resolvePlanId("pro", "monthly", {}), "");
  });

  it("verifies Paddle-Signature including key rotation and replay protection", () => {
    const secret = "pdl_ntfset_secret_123";
    const body = JSON.stringify({ event_type: "subscription.created", data: { id: "sub_1" } });
    const now = 1_800_000_000;
    const goodSig = signPaddle(body, secret, now);

    assert.equal(verifyPaddleSignature(body, goodSig, secret, 300, now + 100), true);
    assert.equal(verifyPaddleSignature(Buffer.from(body), goodSig, secret, 300, now), true);

    // Secret rotation: multiple h1 entries, second matches
    const rotated = `ts=${now};h1=${"00".repeat(32)};h1=${goodSig.split("h1=")[1]}`;
    assert.equal(verifyPaddleSignature(body, rotated, secret, 300, now), true);

    // Tampered body / wrong secret / expired timestamp / malformed
    assert.equal(verifyPaddleSignature(`${body} `, goodSig, secret, 300, now), false);
    assert.equal(verifyPaddleSignature(body, goodSig, "wrong_secret", 300, now), false);
    assert.equal(verifyPaddleSignature(body, goodSig, secret, 300, now + 301), false);
    assert.equal(verifyPaddleSignature(body, goodSig, secret, 300, now - 301), false);
    assert.equal(verifyPaddleSignature(body, "ts=abc;h1=deadbeef", secret, 300, now), false);
    assert.equal(verifyPaddleSignature(body, "ts=1800000000;h1=abc", secret, 300, now), false);
    assert.equal(verifyPaddleSignature(body, undefined, secret, 300, now), false);
    assert.equal(verifyPaddleSignature(body, goodSig, "", 300, now), false);

    const adapter = new PaddleAdapter({ webhookSecret: secret, toleranceSeconds: 0 });
    assert.equal(adapter.verifyWebhookSignature(body, goodSig), true);
  });

  it("creates sandbox fallback checkout URL when unconfigured and calls /transactions when configured", async () => {
    const mockAdapter = new PaddleAdapter();
    const fallback = await mockAdapter.createCheckoutSession({
      orgId: "org 1",
      userId: "u1",
      planId: "",
      tier: "pro",
      billingCycle: "annual"
    });
    assert.equal(fallback.sandbox, true);
    assert.equal(fallback.checkoutUrl, "https://checkout.paddle.com/mock/pro-annual?orgId=org%201");

    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const liveAdapter = new PaddleAdapter({
      apiKey: "pdl_live_key",
      sandbox: true,
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(
          JSON.stringify({ data: { checkout: { url: "https://sandbox-buy.paddle.com/txn_1" } } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });
    const res = await liveAdapter.createCheckoutSession({
      orgId: "org-99",
      userId: "user-7",
      planId: "pri_starter_mo"
    });
    assert.equal(res.checkoutUrl, "https://sandbox-buy.paddle.com/txn_1");
    assert.equal(res.sandbox, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${PADDLE_SANDBOX_API}/transactions`);
    assert.equal((calls[0].init?.headers as Record<string, string>).Authorization, "Bearer pdl_live_key");
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
      items: [{ price_id: "pri_starter_mo", quantity: 1 }],
      custom_data: { orgId: "org-99", userId: "user-7" },
      collection_mode: "automatic"
    });

    // Live endpoint + 4xx error + missing URL
    const prodAdapter = new PaddleAdapter({
      apiKey: "pdl_prod",
      fetchImpl: async (url) => {
        assert.equal(String(url), `${PADDLE_LIVE_API}/transactions`);
        return new Response("invalid price", { status: 400 });
      }
    });
    await assert.rejects(
      () => prodAdapter.createCheckoutSession({ orgId: "o1", userId: "u1", planId: "pri_bad" }),
      (err: unknown) => err instanceof BillingProviderError && err.code === "api_error" && err.statusCode === 400
    );

    const noUrlAdapter = new PaddleAdapter({
      apiKey: "pdl_prod",
      fetchImpl: async () => new Response(JSON.stringify({ data: {} }), { status: 200 })
    });
    await assert.rejects(
      () => noUrlAdapter.createCheckoutSession({ orgId: "o1", userId: "u1", planId: "pri_1" }),
      (err: unknown) => err instanceof BillingProviderError && err.code === "api_error"
    );
  });

  it("normalizes all Paddle webhook events, amounts, scheduled cancels, and statuses", () => {
    const adapter = new PaddleAdapter();
    assert.equal(mapPaddleStatus("active"), "active");
    assert.equal(mapPaddleStatus("trialing"), "trialing");
    assert.equal(mapPaddleStatus("past_due"), "past_due");
    assert.equal(mapPaddleStatus("paused"), "paused");
    assert.equal(mapPaddleStatus("canceled"), "cancelled");
    assert.equal(mapPaddleStatus("weird"), "unknown");

    const createdPayload: PaddleWebhookPayload = {
      event_id: "evt_paddle_1",
      event_type: "subscription.created",
      data: {
        id: "sub_pdl_1",
        status: "active",
        customer_id: "ctm_1",
        currency_code: "USD",
        custom_data: { orgId: "org-1", userId: "user-1" },
        next_billed_at: "2027-01-01T00:00:00Z",
        management_urls: { update_payment_method: "https://paddle.com/pay/1" },
        items: [
          {
            price: { name: "Growth", description: "Annual", unit_price: { amount: "99000", currency_code: "USD" } },
            product: { name: "Longecho" }
          }
        ],
        details: { totals: { subtotal: "99000", total: "99000", currency_code: "USD" } }
      }
    };
    const created = adapter.parseWebhookEvent(JSON.stringify(createdPayload));
    assert.deepEqual(created, {
      provider: "paddle",
      type: "subscription.created",
      rawType: "subscription.created",
      orgId: "org-1",
      userId: "user-1",
      subscriptionId: "sub_pdl_1",
      customerId: "ctm_1",
      status: "active",
      planName: "Growth Annual",
      productName: "Longecho",
      subtotal: 99000,
      total: 99000,
      currency: "USD",
      customerPortalUrl: null,
      updatePaymentMethodUrl: "https://paddle.com/pay/1",
      renewsAt: "2027-01-01T00:00:00Z",
      endsAt: null,
      eventId: "evt_paddle_1"
    });

    // Scheduled cancellation + empty string amount guard
    const scheduled = adapter.normalizePayload({
      event_id: "evt_2",
      event_type: "subscription.updated",
      data: {
        id: "sub_pdl_1",
        status: "active",
        scheduled_change: { action: "cancel", effective_at: "2027-02-01T00:00:00Z" },
        details: { totals: { subtotal: "", total: "" } }
      }
    });
    assert.equal(scheduled.type, "subscription.updated");
    assert.equal(scheduled.endsAt, "2027-02-01T00:00:00Z");
    assert.equal(scheduled.subtotal, null);
    assert.equal(scheduled.total, null);

    // Immediate cancellation maps to domain subscription.expired
    const canceled = adapter.normalizePayload({
      event_id: "evt_3",
      event_type: "subscription.canceled",
      data: { id: "sub_pdl_1", status: "canceled", canceled_at: "2026-12-15T00:00:00Z" }
    });
    assert.equal(canceled.type, "subscription.expired");
    assert.equal(canceled.status, "cancelled");
    assert.equal(canceled.endsAt, "2026-12-15T00:00:00Z");

    // Payment failed transaction uses subscription_id
    const failed = adapter.normalizePayload({
      event_id: "evt_4",
      event_type: "transaction.payment_failed",
      data: {
        id: "txn_1",
        subscription_id: "sub_pdl_1",
        status: "past_due",
        custom_data: { orgId: "org-1" }
      }
    });
    assert.equal(failed.type, "payment.failed");
    assert.equal(failed.status, "past_due");
    assert.equal(failed.subscriptionId, "sub_pdl_1");

    // Unknown event & invalid JSON/payload
    const unknown = adapter.normalizePayload({ event_type: "customer.updated", data: { id: "ctm_1" } });
    assert.equal(unknown.type, "unknown");

    assert.throws(
      () => adapter.parseWebhookEvent("{not-json"),
      (err: unknown) => err instanceof BillingProviderError && err.code === "invalid_payload"
    );
    assert.throws(
      () => adapter.parseWebhookEvent(JSON.stringify({ event_type: "subscription.created" })),
      (err: unknown) => err instanceof BillingProviderError && err.code === "invalid_payload"
    );
  });

  it("looks up subscription status or throws not_configured / api_error", async () => {
    const unconfigured = new PaddleAdapter();
    await assert.rejects(
      () => unconfigured.getSubscriptionStatus("sub_1"),
      (err: unknown) => err instanceof BillingProviderError && err.code === "not_configured"
    );

    const adapter = new PaddleAdapter({
      apiKey: "pdl_key",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            data: {
              id: "sub_1",
              status: "active",
              next_billed_at: "2027-01-01T00:00:00Z",
              scheduled_change: { action: "cancel", effective_at: "2027-01-01T00:00:00Z" }
            }
          }),
          { status: 200 }
        )
    });
    const status = await adapter.getSubscriptionStatus("sub_1");
    assert.deepEqual(status, {
      subscriptionId: "sub_1",
      status: "active",
      renewsAt: "2027-01-01T00:00:00Z",
      endsAt: "2027-01-01T00:00:00Z",
      customerPortalUrl: null
    });
  });

  it("supports subscribe, cancel, and resume lifecycle operations on PaddleBillingAdapter", async () => {
    const unconfigured = new PaddleBillingAdapter();
    await assert.rejects(
      () => unconfigured.cancel("sub_1"),
      (err: unknown) => err instanceof BillingProviderError && err.code === "not_configured"
    );
    await assert.rejects(
      () => unconfigured.resume("sub_1"),
      (err: unknown) => err instanceof BillingProviderError && err.code === "not_configured"
    );

    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const adapter = new PaddleBillingAdapter({
      apiKey: "pdl_live_key",
      fetchImpl: async (url, init) => {
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url: String(url), method: init?.method || "GET", body: parsedBody });
        if (String(url).endsWith("/transactions")) {
          return new Response(
            JSON.stringify({ data: { checkout: { url: "https://checkout.paddle.com/sub_tx" } } }),
            { status: 200 }
          );
        }
        if (String(url).endsWith("/cancel")) {
          const immediate = (parsedBody as { effective_from?: string })?.effective_from === "immediately";
          return new Response(
            JSON.stringify({
              data: {
                id: "sub_1",
                status: immediate ? "canceled" : "active",
                canceled_at: immediate ? "2026-12-01T00:00:00Z" : null,
                scheduled_change: immediate
                  ? null
                  : { action: "cancel", effective_at: "2027-01-01T00:00:00Z" }
              }
            }),
            { status: 200 }
          );
        }
        if (String(url).endsWith("/resume")) {
          return new Response(
            JSON.stringify({
              data: {
                id: "sub_1",
                status: "active",
                next_billed_at: "2027-02-01T00:00:00Z",
                scheduled_change: null
              }
            }),
            { status: 200 }
          );
        }
        return new Response("not found", { status: 404 });
      }
    });

    const sub = await adapter.subscribe({ orgId: "org-1", userId: "u1", planId: "pri_1" });
    assert.equal(sub.checkoutUrl, "https://checkout.paddle.com/sub_tx");

    const cancelDefault = await adapter.cancel("sub_1");
    assert.equal(cancelDefault.status, "active");
    assert.equal(cancelDefault.endsAt, "2027-01-01T00:00:00Z");

    const cancelImmediate = await adapter.cancel("sub_1", { effectiveFrom: "immediately" });
    assert.equal(cancelImmediate.status, "cancelled");
    assert.equal(cancelImmediate.endsAt, "2026-12-01T00:00:00Z");

    const resumedDefault = await adapter.resume("sub_1");
    assert.equal(resumedDefault.status, "active");
    assert.equal(resumedDefault.renewsAt, "2027-02-01T00:00:00Z");
    assert.equal(resumedDefault.endsAt, null);

    const resumedNextPeriod = await adapter.resume("sub_1", { effectiveFrom: "next_billing_period" });
    assert.equal(resumedNextPeriod.status, "active");

    assert.deepEqual(calls, [
      {
        url: `${PADDLE_LIVE_API}/transactions`,
        method: "POST",
        body: {
          items: [{ price_id: "pri_1", quantity: 1 }],
          custom_data: { orgId: "org-1", userId: "u1" },
          collection_mode: "automatic"
        }
      },
      {
        url: `${PADDLE_LIVE_API}/subscriptions/sub_1/cancel`,
        method: "POST",
        body: { effective_from: "next_billing_period" }
      },
      {
        url: `${PADDLE_LIVE_API}/subscriptions/sub_1/cancel`,
        method: "POST",
        body: { effective_from: "immediately" }
      },
      {
        url: `${PADDLE_LIVE_API}/subscriptions/sub_1/resume`,
        method: "POST",
        body: { effective_from: "immediately" }
      },
      {
        url: `${PADDLE_LIVE_API}/subscriptions/sub_1/resume`,
        method: "POST",
        body: { effective_from: "next_billing_period" }
      }
    ]);

    const errAdapter = new PaddleBillingAdapter({
      apiKey: "pdl_live_key",
      fetchImpl: async () => new Response("bad subscription", { status: 422 })
    });
    await assert.rejects(
      () => errAdapter.cancel("sub_bad"),
      (err: unknown) => err instanceof BillingProviderError && err.code === "api_error" && err.statusCode === 422
    );
    await assert.rejects(
      () => errAdapter.resume("sub_bad"),
      (err: unknown) => err instanceof BillingProviderError && err.code === "api_error" && err.statusCode === 422
    );
  });
});

describe("LemonSqueezyAdapter", () => {
  it("exposes metadata, resolves variant IDs, and verifies signatures", () => {
    const secret = "ls_secret_123";
    const adapter = new LemonSqueezyAdapter({ webhookSecret: secret });
    assert.equal(adapter.name, "lemonSqueezy");
    assert.equal(adapter.webhookSignatureHeader, "x-signature");
    assert.equal(
      adapter.resolvePlanId("pro", "monthly", { LEMON_SQUEEZY_VARIANT_PRO_MONTHLY: "var_pro" }),
      "var_pro"
    );

    const body = JSON.stringify({ meta: { event_name: "subscription_created" }, data: { id: "1", type: "subscriptions", attributes: { customer_id: 2, status: "active" } } });
    const sig = signLemonSqueezy(body, secret);
    assert.equal(adapter.verifyWebhookSignature(body, sig), true);
    assert.equal(adapter.verifyWebhookSignature(body, "not-hex!"), false);
    assert.equal(adapter.verifyWebhookSignature(body, "abc"), false);
  });

  it("creates checkout sessions (sandbox mock and JSON:API) and looks up subscription status", async () => {
    const mockAdapter = new LemonSqueezyAdapter();
    const fallback = await mockAdapter.createCheckoutSession({
      orgId: "org-1",
      userId: "u1",
      planId: "",
      tier: "starter",
      billingCycle: "monthly"
    });
    assert.equal(fallback.sandbox, true);
    assert.match(fallback.checkoutUrl, /lemonsqueezy\.com\/checkout\/buy\/mock-starter-monthly/);

    const liveAdapter = new LemonSqueezyAdapter({
      apiKey: "ls_key",
      storeId: "store_1",
      fetchImpl: async (url) => {
        if (String(url).endsWith("/checkouts")) {
          return new Response(
            JSON.stringify({ data: { attributes: { url: "https://mipa.lemonsqueezy.com/checkout/live" } } }),
            { status: 201 }
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              attributes: {
                customer_id: 99,
                status: "on_trial",
                renews_at: "2027-01-01T00:00:00Z",
                urls: { customer_portal: "https://mipa.lemonsqueezy.com/portal/99" }
              }
            }
          }),
          { status: 200 }
        );
      }
    });
    const session = await liveAdapter.createCheckoutSession({
      orgId: "org-1",
      userId: "u1",
      planId: "var_1"
    });
    assert.equal(session.checkoutUrl, "https://mipa.lemonsqueezy.com/checkout/live");

    const status = await liveAdapter.getSubscriptionStatus("sub_99");
    assert.equal(status.status, "trialing");
    assert.equal(status.customerPortalUrl, "https://mipa.lemonsqueezy.com/portal/99");
  });

  it("supports subscribe, cancel, and resume lifecycle operations and error handling", async () => {
    const unconfigured = new LemonSqueezyAdapter();
    await assert.rejects(
      () => unconfigured.cancel("sub_99"),
      (err: unknown) => err instanceof BillingProviderError && err.code === "not_configured"
    );
    await assert.rejects(
      () => unconfigured.resume("sub_99"),
      (err: unknown) => err instanceof BillingProviderError && err.code === "not_configured"
    );

    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const liveAdapter = new LemonSqueezyAdapter({
      apiKey: "ls_key",
      storeId: "store_1",
      fetchImpl: async (url, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url: String(url), method: init?.method || "GET", body });
        if (String(url).endsWith("/checkouts")) {
          return new Response(
            JSON.stringify({ data: { attributes: { url: "https://mipa.lemonsqueezy.com/checkout/sub" } } }),
            { status: 201 }
          );
        }
        if (init?.method === "DELETE") {
          return new Response(
            JSON.stringify({
              data: {
                attributes: {
                  customer_id: 99,
                  status: "cancelled",
                  ends_at: "2027-01-15T00:00:00Z",
                  urls: { customer_portal: "https://mipa.lemonsqueezy.com/portal/99" }
                }
              }
            }),
            { status: 200 }
          );
        }
        if (init?.method === "PATCH") {
          return new Response(
            JSON.stringify({
              data: {
                attributes: {
                  customer_id: 99,
                  status: "active",
                  renews_at: "2027-02-15T00:00:00Z",
                  ends_at: null,
                  urls: { customer_portal: "https://mipa.lemonsqueezy.com/portal/99" }
                }
              }
            }),
            { status: 200 }
          );
        }
        return new Response("not found", { status: 404 });
      }
    });

    const sub = await liveAdapter.subscribe({ orgId: "org-1", userId: "u1", planId: "var_1" });
    assert.equal(sub.checkoutUrl, "https://mipa.lemonsqueezy.com/checkout/sub");

    const cancelled = await liveAdapter.cancel("sub_99");
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.endsAt, "2027-01-15T00:00:00Z");

    const resumed = await liveAdapter.resume("sub_99");
    assert.equal(resumed.status, "active");
    assert.equal(resumed.renewsAt, "2027-02-15T00:00:00Z");
    assert.equal(resumed.endsAt, null);

    assert.equal(calls[1].method, "DELETE");
    assert.match(calls[1].url, /\/subscriptions\/sub_99$/);
    assert.equal(calls[2].method, "PATCH");
    assert.match(calls[2].url, /\/subscriptions\/sub_99$/);
    assert.deepEqual(calls[2].body, {
      data: {
        type: "subscriptions",
        id: "sub_99",
        attributes: { cancelled: false }
      }
    });

    const errAdapter = new LemonSqueezyAdapter({
      apiKey: "ls_key",
      fetchImpl: async () => new Response("server error", { status: 400 })
    });
    await assert.rejects(
      () => errAdapter.cancel("sub_bad"),
      (err: unknown) => err instanceof BillingProviderError && err.code === "api_error" && err.statusCode === 400
    );
  });

  it("normalizes Lemon Squeezy payloads with item fallbacks and legacyOrgFields", () => {
    const adapter = new LemonSqueezyAdapter();
    assert.equal(mapLemonSqueezyStatus("on_trial"), "trialing");
    assert.equal(mapLemonSqueezyStatus("expired"), "expired");

    const payload: LemonSqueezyWebhookPayload = {
      meta: { event_name: "subscription_created" },
      data: {
        id: 42,
        type: "subscriptions",
        attributes: {
          customer_id: 77,
          status: "active",
          product_name: "Mipa",
          variant_name: "Pro Monthly",
          urls: { customer_portal: "https://portal", update_payment_method: "https://pay" },
          first_subscription_item: {
            price: 19900,
            meta: { custom_data: { orgId: "org-ls-1" } }
          }
        }
      }
    };
    const event = adapter.parseWebhookEvent(JSON.stringify(payload), { "x-event-id": ["evt_ls_1"] });
    assert.equal(event.provider, "lemonSqueezy");
    assert.equal(event.type, "subscription.created");
    assert.equal(event.orgId, "org-ls-1");
    assert.equal(event.total, 19900);
    assert.equal(event.eventId, "evt_ls_1");
    assert.deepEqual(event.legacyOrgFields, {
      lemonSqueezySubscriptionId: "42",
      lemonSqueezyCustomerId: "77"
    });
  });
});

describe("StripeAdapter (extensibility proof)", () => {
  it("verifies Stripe-Signature, maps Stripe events, and reports not_configured/not_implemented", async () => {
    const secret = "whsec_test_123";
    const adapter = new StripeAdapter({ webhookSecret: secret, toleranceSeconds: 300 });
    assert.equal(adapter.name, "stripe");
    assert.equal(adapter.webhookSignatureHeader, "stripe-signature");
    assert.equal(
      adapter.resolvePlanId("starter", "monthly", { STRIPE_PRICE_STARTER_MONTHLY: "price_123" }),
      "price_123"
    );
    assert.equal(mapStripeStatus("incomplete_expired"), "expired");

    const eventPayload: StripeEvent = {
      id: "evt_stripe_1",
      type: "customer.subscription.created",
      data: {
        object: {
          id: "sub_str_1",
          customer: "cus_1",
          status: "active",
          currency: "usd",
          metadata: { orgId: "org-stripe-1", userId: "u-stripe-1" },
          current_period_end: 1_800_000_000,
          items: { data: [{ price: { nickname: "Growth Monthly", unit_amount: 9900, product: "Longecho" } }] }
        }
      }
    };
    const raw = JSON.stringify(eventPayload);
    const sig = signStripe(raw, secret);
    assert.equal(adapter.verifyWebhookSignature(raw, sig), true);
    assert.equal(adapter.verifyWebhookSignature(raw, "t=1,v1=deadbeef"), false);

    const domain = adapter.parseWebhookEvent(raw);
    assert.equal(domain.provider, "stripe");
    assert.equal(domain.type, "subscription.created");
    assert.equal(domain.orgId, "org-stripe-1");
    assert.equal(domain.currency, "USD");
    assert.equal(domain.total, 9900);
    assert.equal(domain.renewsAt, new Date(1_800_000_000 * 1000).toISOString());

    const failed = adapter.parseWebhookEvent(
      JSON.stringify({
        id: "evt_stripe_2",
        type: "invoice.payment_failed",
        data: { object: { id: "in_1", subscription: "sub_str_1", amount_due: 9900, metadata: { orgId: "org-1" } } }
      })
    );
    assert.equal(failed.type, "payment.failed");
    assert.equal(failed.status, "past_due");
    assert.equal(failed.subscriptionId, "sub_str_1");

    await assert.rejects(
      () => adapter.subscribe(),
      (err: unknown) => err instanceof BillingProviderError && err.code === "not_configured"
    );
    await assert.rejects(
      () => adapter.createCheckoutSession(),
      (err: unknown) => err instanceof BillingProviderError && err.code === "not_configured"
    );
    await assert.rejects(
      () => adapter.cancel(),
      (err: unknown) => err instanceof BillingProviderError && err.code === "not_configured"
    );
    await assert.rejects(
      () => adapter.resume(),
      (err: unknown) => err instanceof BillingProviderError && err.code === "not_configured"
    );
    const configured = new StripeAdapter({ secretKey: "sk_test_1" });
    await assert.rejects(
      () => configured.subscribe(),
      (err: unknown) => err instanceof BillingProviderError && err.code === "not_implemented"
    );
    await assert.rejects(
      () => configured.createCheckoutSession(),
      (err: unknown) => err instanceof BillingProviderError && err.code === "not_implemented"
    );
    await assert.rejects(
      () => configured.cancel(),
      (err: unknown) => err instanceof BillingProviderError && err.code === "not_implemented"
    );
    await assert.rejects(
      () => configured.resume(),
      (err: unknown) => err instanceof BillingProviderError && err.code === "not_implemented"
    );
    await assert.rejects(
      () => configured.getSubscriptionStatus(),
      (err: unknown) => err instanceof BillingProviderError && err.code === "not_implemented"
    );
  });
});

describe("billingWebhook pipeline & idempotency", () => {
  it("enforces signature verification, payload validation, and required eventId", async () => {
    const secret = "pdl_wh_secret";
    const adapter = new PaddleAdapter({ webhookSecret: secret });
    const { store: idempotencyStore } = memoryIdempotencyStore();
    const { store: orgStore } = memoryOrgStore();

    const missingSig = await handleBillingWebhook(adapter, "{}", undefined, {}, {
      requireSignature: true,
      orgStore,
      idempotencyStore
    });
    assert.equal(missingSig.status, 401);

    const badSig = await handleBillingWebhook(adapter, "{}", "ts=1;h1=abcd", {}, {
      requireSignature: true,
      orgStore,
      idempotencyStore
    });
    assert.equal(badSig.status, 401);

    const badJson = await handleBillingWebhook(adapter, "{bad", undefined, {}, {
      requireSignature: false,
      orgStore,
      idempotencyStore
    });
    assert.equal(badJson.status, 400);

    const missingEvtBody = JSON.stringify({ event_type: "subscription.created", data: { id: "sub_1" } });
    const missingEvt = await handleBillingWebhook(
      adapter,
      missingEvtBody,
      signPaddle(missingEvtBody, secret),
      {},
      { requireSignature: true, requireEventId: true, orgStore, idempotencyStore }
    );
    assert.equal(missingEvt.status, 400);
  });

  it("syncs Paddle subscriptions, handles cancellations/failures, and enforces atomic replay idempotency", async () => {
    const secret = "pdl_wh_secret";
    const adapter = new PaddleAdapter({ webhookSecret: secret });
    const { store: idempotencyStore } = memoryIdempotencyStore();
    const { store: orgStore, orgs, writes } = memoryOrgStore();

    const body = JSON.stringify({
      event_id: "evt_sync_0001",
      event_type: "subscription.created",
      data: {
        id: "sub_pdl_99",
        status: "active",
        customer_id: "ctm_99",
        currency_code: "USD",
        custom_data: { orgId: "org-paddle-1", userId: "user-1" },
        next_billed_at: "2027-01-01T00:00:00Z",
        management_urls: { update_payment_method: "https://paddle.com/update" },
        items: [{ price: { name: "Pro Monthly" }, product: { name: "Longecho" } }],
        details: { totals: { subtotal: "19900", total: "19900", currency_code: "USD" } }
      }
    });
    const sig = signPaddle(body, secret);

    const first = await handleBillingWebhook(adapter, body, sig, {}, {
      requireSignature: true,
      requireEventId: true,
      orgStore,
      idempotencyStore
    });
    assert.equal(first.status, 200);
    assert.deepEqual(first.body, { success: true, action: "subscription_synced", orgId: "org-paddle-1" });
    assert.equal(writes.length, 1);

    const saved = orgs.get("org-paddle-1")!;
    assert.equal(saved.billingSchemaVersion, BILLING_SCHEMA_VERSION);
    assert.equal(saved.billingProvider, "paddle");
    assert.equal(saved.billingSubscriptionId, "sub_pdl_99");
    assert.equal(saved.billingCustomerId, "ctm_99");
    assert.equal(saved.subscriptionTier, "pro");
    assert.equal(saved.seatLimit, 50);
    assert.equal(saved.billingCycle, "monthly");
    assert.equal(saved.paidAmount, 19900);
    assert.equal(saved.lemonSqueezySubscriptionId, undefined);

    // Exact replay returns cached result without writing again
    const replay = await handleBillingWebhook(adapter, body, sig, {}, {
      requireSignature: true,
      requireEventId: true,
      orgStore,
      idempotencyStore
    });
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body, first.body);
    assert.equal(writes.length, 1);

    // Reused eventId with mismatched payload returns 409 Conflict
    const tampered = JSON.stringify({
      event_id: "evt_sync_0001",
      event_type: "subscription.canceled",
      data: { id: "sub_pdl_99", status: "canceled", custom_data: { orgId: "org-paddle-1" } }
    });
    const mismatch = await handleBillingWebhook(
      adapter,
      tampered,
      signPaddle(tampered, secret),
      {},
      { requireSignature: true, requireEventId: true, orgStore, idempotencyStore }
    );
    assert.equal(mismatch.status, 409);

    // Cancellation downgrades to community
    const cancelBody = JSON.stringify({
      event_id: "evt_cancel_0002",
      event_type: "subscription.canceled",
      data: {
        id: "sub_pdl_99",
        status: "canceled",
        canceled_at: "2026-12-20T00:00:00Z",
        custom_data: { orgId: "org-paddle-1" }
      }
    });
    const canceled = await handleBillingWebhook(
      adapter,
      cancelBody,
      signPaddle(cancelBody, secret),
      {},
      { requireSignature: true, requireEventId: true, orgStore, idempotencyStore }
    );
    assert.equal(canceled.status, 200);
    assert.deepEqual(canceled.body, {
      success: true,
      action: "downgraded_to_community",
      orgId: "org-paddle-1"
    });
    assert.equal(orgs.get("org-paddle-1")!.subscriptionTier, "community");
    assert.equal(orgs.get("org-paddle-1")!.seatLimit, 1);

    // Payment failed marks past_due
    const failedBody = JSON.stringify({
      event_id: "evt_fail_0003",
      event_type: "transaction.payment_failed",
      data: {
        id: "txn_1",
        subscription_id: "sub_pdl_99",
        custom_data: { orgId: "org-paddle-1" },
        management_urls: { update_payment_method: "https://paddle.com/fix-card" }
      }
    });
    const failed = await handleBillingWebhook(
      adapter,
      failedBody,
      signPaddle(failedBody, secret),
      {},
      { requireSignature: true, requireEventId: true, orgStore, idempotencyStore }
    );
    assert.equal(failed.status, 200);
    assert.deepEqual(failed.body, {
      success: true,
      action: "payment_failed_marked",
      orgId: "org-paddle-1"
    });
    assert.equal(orgs.get("org-paddle-1")!.subscriptionStatus, "past_due");
    assert.equal(orgs.get("org-paddle-1")!.updatePaymentMethodUrl, "https://paddle.com/fix-card");
  });

  it("supports legacy Lemon Squeezy processWebhookPayload expand/contract fields and missing orgId", async () => {
    const { store: idempotencyStore } = memoryIdempotencyStore();
    const { store: orgStore, orgs } = memoryOrgStore();

    const res = await processWebhookPayload(
      {
        meta: { event_name: "subscription_created", custom_data: { orgId: "org-ls-legacy" } },
        data: {
          id: "ls_sub_1",
          type: "subscriptions",
          attributes: {
            customer_id: 555,
            status: "active",
            product_name: "Mipa",
            variant_name: "Starter Annual",
            total: 29000,
            currency: "USD"
          }
        }
      },
      "evt_ls_legacy_01",
      orgStore,
      idempotencyStore
    );
    assert.deepEqual(res, { success: true, action: "subscription_synced", orgId: "org-ls-legacy" });
    const saved = orgs.get("org-ls-legacy")!;
    assert.equal(saved.billingProvider, "lemonSqueezy");
    assert.equal(saved.lemonSqueezySubscriptionId, "ls_sub_1");
    assert.equal(saved.lemonSqueezyCustomerId, "555");

    // Missing orgId returns missing_org_id without writing
    const missingOrg: BillingDomainEvent = {
      provider: "paddle",
      type: "subscription.created",
      rawType: "subscription.created",
      orgId: null,
      userId: null,
      subscriptionId: "sub_none",
      customerId: "ctm_none",
      status: "active",
      planName: "Starter Monthly",
      productName: "Longecho",
      subtotal: null,
      total: null,
      currency: "USD",
      customerPortalUrl: null,
      updatePaymentMethodUrl: null,
      renewsAt: null,
      endsAt: null,
      eventId: null
    };
    const noOrgRes = await processDomainEvent(missingOrg, orgStore);
    assert.deepEqual(noOrgRes, { success: false, action: "missing_org_id" });
  });
});

describe("resilience (retry + circuit breaker)", () => {
  it("retries transient 503 responses and succeeds without tripping the circuit", async () => {
    let calls = 0;
    const adapter = new PaddleAdapter({
      apiKey: "pdl_key",
      sleep: noopSleep,
      random: zeroRandom,
      maxAttempts: 3,
      fetchImpl: async () => {
        calls++;
        if (calls < 3) return new Response("busy", { status: 503 });
        return new Response(
          JSON.stringify({ data: { checkout: { url: "https://checkout.paddle.com/ok" } } }),
          { status: 200 }
        );
      }
    });

    const result = await adapter.createCheckoutSession({
      orgId: "org-1",
      userId: "u1",
      planId: "pri_1"
    });
    assert.equal(result.checkoutUrl, "https://checkout.paddle.com/ok");
    assert.equal(calls, 3);
    const metric = getBillingCircuitMetrics().find((m) => m.name === "billing:paddle");
    assert.equal(metric?.state, "CLOSED");
    assert.equal(metric?.successes, 1);
  });

  it("opens circuit after 5 consecutive 5xx failures and fails fast with degraded; 4xx does not trip circuit", async () => {
    let calls = 0;
    const adapter4xx = new PaddleAdapter({
      apiKey: "pdl_key",
      sleep: noopSleep,
      random: zeroRandom,
      maxAttempts: 1,
      fetchImpl: async () => {
        calls++;
        return new Response("bad request", { status: 400 });
      }
    });

    for (let i = 0; i < BILLING_FAILURE_THRESHOLD + 2; i++) {
      await assert.rejects(
        () => adapter4xx.createCheckoutSession({ orgId: "org-1", userId: "u1", planId: "pri_1" }),
        (err: unknown) => err instanceof BillingProviderError && err.code === "api_error"
      );
    }
    assert.equal(getBillingCircuitMetrics().find((m) => m.name === "billing:paddle")?.state, "CLOSED");

    calls = 0;
    const adapter5xx = new PaddleAdapter({
      apiKey: "pdl_key",
      sleep: noopSleep,
      random: zeroRandom,
      maxAttempts: 1,
      fetchImpl: async () => {
        calls++;
        return new Response("down", { status: 502 });
      }
    });

    for (let i = 0; i < BILLING_FAILURE_THRESHOLD; i++) {
      await assert.rejects(
        () => adapter5xx.createCheckoutSession({ orgId: "org-1", userId: "u1", planId: "pri_1" }),
        (err: unknown) => err instanceof BillingProviderError && err.code === "unavailable"
      );
    }
    assert.equal(calls, BILLING_FAILURE_THRESHOLD);
    const opened = getBillingCircuitMetrics().find((m) => m.name === "billing:paddle");
    assert.equal(opened?.state, "OPEN");

    // Next call fails fast with "degraded" without invoking fetchImpl
    await assert.rejects(
      () => adapter5xx.createCheckoutSession({ orgId: "org-1", userId: "u1", planId: "pri_1" }),
      (err: unknown) => err instanceof BillingProviderError && err.code === "degraded"
    );
    assert.equal(calls, BILLING_FAILURE_THRESHOLD);
  });

  it("issues a fresh non-aborted timeout signal on each retry attempt after a timeout", async () => {
    let calls = 0;
    const signals: Array<AbortSignal | null | undefined> = [];
    const adapter = new PaddleAdapter({
      apiKey: "pdl_key",
      timeoutMs: 25,
      sleep: noopSleep,
      random: zeroRandom,
      maxAttempts: 2,
      fetchImpl: async (_url, init) => {
        calls++;
        signals.push(init?.signal);
        if (calls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            const onAbort = () => {
              init?.signal?.removeEventListener("abort", onAbort);
              reject(init?.signal?.reason ?? new Error("aborted"));
            };
            if (init?.signal?.aborted) {
              return onAbort();
            }
            init?.signal?.addEventListener("abort", onAbort);
          });
        }
        assert.equal(init?.signal?.aborted, false);
        return new Response(
          JSON.stringify({ data: { checkout: { url: "https://checkout.paddle.com/retried" } } }),
          { status: 200 }
        );
      }
    });

    const result = await adapter.createCheckoutSession({
      orgId: "org-1",
      userId: "u1",
      planId: "pri_1"
    });
    assert.equal(result.checkoutUrl, "https://checkout.paddle.com/retried");
    assert.equal(calls, 2);
    assert.equal(signals[0]?.aborted, true);
    assert.equal(signals[1]?.aborted, false);
    assert.notEqual(signals[0], signals[1]);
    const metric = getBillingCircuitMetrics().find((m) => m.name === "billing:paddle");
    assert.equal(metric?.state, "CLOSED");
    assert.equal(metric?.successes, 1);
  });
});

describe("LemonSqueezy to Paddle cutover parity", () => {
  it("produces identical vendor-neutral org state across full subscription lifecycle", async () => {
    const lsSecret = "ls_parity_secret";
    const pdlSecret = "pdl_parity_secret";
    const lsAdapter = new LemonSqueezyAdapter({ webhookSecret: lsSecret });
    const pdlAdapter = new PaddleBillingAdapter({ webhookSecret: pdlSecret });

    const { store: lsIdem } = memoryIdempotencyStore();
    const { store: lsStore, orgs: lsOrgs } = memoryOrgStore();
    const { store: pdlIdem } = memoryIdempotencyStore();
    const { store: pdlStore, orgs: pdlOrgs } = memoryOrgStore();

    const extractNeutralState = (org: Record<string, unknown>) => ({
      billingSchemaVersion: org.billingSchemaVersion,
      subscriptionTier: org.subscriptionTier,
      seatLimit: org.seatLimit,
      billingCycle: org.billingCycle,
      subscriptionStatus: org.subscriptionStatus,
      paidAmount: org.paidAmount,
      currency: org.currency
    });

    // 1. Pro Monthly created
    const lsCreated = JSON.stringify({
      meta: { event_name: "subscription_created", custom_data: { orgId: "org-parity", userId: "u-1" } },
      data: {
        id: "ls_sub_p1",
        type: "subscriptions",
        attributes: {
          customer_id: 101,
          status: "active",
          product_name: "Longecho",
          variant_name: "Pro Monthly",
          subtotal: 19900,
          total: 19900,
          currency: "USD",
          renews_at: "2027-01-01T00:00:00Z"
        }
      }
    });
    const pdlCreated = JSON.stringify({
      event_id: "evt_parity_1",
      event_type: "subscription.created",
      data: {
        id: "pdl_sub_p1",
        status: "active",
        customer_id: "ctm_p1",
        currency_code: "USD",
        custom_data: { orgId: "org-parity", userId: "u-1" },
        next_billed_at: "2027-01-01T00:00:00Z",
        items: [{ price: { name: "Pro Monthly" }, product: { name: "Longecho" } }],
        details: { totals: { subtotal: "19900", total: "19900", currency_code: "USD" } }
      }
    });

    const lsR1 = await handleBillingWebhook(lsAdapter, lsCreated, signLemonSqueezy(lsCreated, lsSecret), { "x-event-id": "evt_parity_1" }, { requireSignature: true, requireEventId: true, orgStore: lsStore, idempotencyStore: lsIdem });
    const pdlR1 = await handleBillingWebhook(pdlAdapter, pdlCreated, signPaddle(pdlCreated, pdlSecret), {}, { requireSignature: true, requireEventId: true, orgStore: pdlStore, idempotencyStore: pdlIdem });
    assert.deepEqual(lsR1, pdlR1);
    assert.deepEqual(extractNeutralState(lsOrgs.get("org-parity")!), extractNeutralState(pdlOrgs.get("org-parity")!));

    // 2. Payment failed
    const lsFailed = JSON.stringify({
      meta: { event_name: "subscription_payment_failed", custom_data: { orgId: "org-parity" } },
      data: {
        id: "ls_sub_p1",
        type: "subscriptions",
        attributes: { customer_id: 101, status: "past_due", urls: { update_payment_method: "https://pay/ls" } }
      }
    });
    const pdlFailed = JSON.stringify({
      event_id: "evt_parity_2",
      event_type: "transaction.payment_failed",
      data: {
        id: "txn_p1",
        subscription_id: "pdl_sub_p1",
        status: "past_due",
        custom_data: { orgId: "org-parity" },
        management_urls: { update_payment_method: "https://pay/pdl" }
      }
    });
    const lsR2 = await handleBillingWebhook(lsAdapter, lsFailed, signLemonSqueezy(lsFailed, lsSecret), { "x-event-id": "evt_parity_2" }, { requireSignature: true, requireEventId: true, orgStore: lsStore, idempotencyStore: lsIdem });
    const pdlR2 = await handleBillingWebhook(pdlAdapter, pdlFailed, signPaddle(pdlFailed, pdlSecret), {}, { requireSignature: true, requireEventId: true, orgStore: pdlStore, idempotencyStore: pdlIdem });
    assert.deepEqual(lsR2, pdlR2);
    assert.deepEqual(extractNeutralState(lsOrgs.get("org-parity")!), extractNeutralState(pdlOrgs.get("org-parity")!));

    // 3. Upgrade to Enterprise Annual
    const lsUpdated = JSON.stringify({
      meta: { event_name: "subscription_updated", custom_data: { orgId: "org-parity" } },
      data: {
        id: "ls_sub_p1",
        type: "subscriptions",
        attributes: {
          customer_id: 101,
          status: "active",
          product_name: "Longecho",
          variant_name: "Enterprise Annual",
          subtotal: 499000,
          total: 499000,
          currency: "USD"
        }
      }
    });
    const pdlUpdated = JSON.stringify({
      event_id: "evt_parity_3",
      event_type: "subscription.updated",
      data: {
        id: "pdl_sub_p1",
        status: "active",
        customer_id: "ctm_p1",
        currency_code: "USD",
        custom_data: { orgId: "org-parity" },
        items: [{ price: { name: "Enterprise", description: "Annual" }, product: { name: "Longecho" } }],
        details: { totals: { subtotal: "499000", total: "499000", currency_code: "USD" } }
      }
    });
    const lsR3 = await handleBillingWebhook(lsAdapter, lsUpdated, signLemonSqueezy(lsUpdated, lsSecret), { "x-event-id": "evt_parity_3" }, { requireSignature: true, requireEventId: true, orgStore: lsStore, idempotencyStore: lsIdem });
    const pdlR3 = await handleBillingWebhook(pdlAdapter, pdlUpdated, signPaddle(pdlUpdated, pdlSecret), {}, { requireSignature: true, requireEventId: true, orgStore: pdlStore, idempotencyStore: pdlIdem });
    assert.deepEqual(lsR3, pdlR3);
    assert.deepEqual(extractNeutralState(lsOrgs.get("org-parity")!), extractNeutralState(pdlOrgs.get("org-parity")!));

    // 4. Expired / Canceled (note Paddle subscription.canceled maps to domain subscription.expired -> community downgrade, with status "cancelled" vs LS expired status "expired")
    const lsExpired = JSON.stringify({
      meta: { event_name: "subscription_expired", custom_data: { orgId: "org-parity" } },
      data: { id: "ls_sub_p1", type: "subscriptions", attributes: { customer_id: 101, status: "expired", ends_at: "2027-06-01T00:00:00Z" } }
    });
    const pdlCanceled = JSON.stringify({
      event_id: "evt_parity_4",
      event_type: "subscription.canceled",
      data: { id: "pdl_sub_p1", status: "canceled", canceled_at: "2027-06-01T00:00:00Z", custom_data: { orgId: "org-parity" } }
    });
    const lsR4 = await handleBillingWebhook(lsAdapter, lsExpired, signLemonSqueezy(lsExpired, lsSecret), { "x-event-id": "evt_parity_4" }, { requireSignature: true, requireEventId: true, orgStore: lsStore, idempotencyStore: lsIdem });
    const pdlR4 = await handleBillingWebhook(pdlAdapter, pdlCanceled, signPaddle(pdlCanceled, pdlSecret), {}, { requireSignature: true, requireEventId: true, orgStore: pdlStore, idempotencyStore: pdlIdem });
    assert.deepEqual(lsR4, pdlR4);
    assert.equal(lsOrgs.get("org-parity")!.subscriptionTier, "community");
    assert.equal(pdlOrgs.get("org-parity")!.subscriptionTier, "community");
    assert.equal(lsOrgs.get("org-parity")!.seatLimit, 1);
    assert.equal(pdlOrgs.get("org-parity")!.seatLimit, 1);
  });

  it("migrates existing LemonSqueezy orgs without breaking stored state and supports rollback", async () => {
    const lsSecret = "ls_existing_secret";
    const pdlSecret = "pdl_cutover_secret";
    const lsAdapter = new LemonSqueezyAdapter({ webhookSecret: lsSecret });
    const pdlAdapter = new PaddleBillingAdapter({ webhookSecret: pdlSecret });
    const { store: idempotencyStore } = memoryIdempotencyStore();
    const { store: orgStore, orgs } = memoryOrgStore();

    // Seed an existing pre-cutover organization subscribed via Lemon Squeezy
    orgs.set("org-existing-ls", {
      subscriptionTier: "growth",
      seatLimit: 20,
      billingCycle: "monthly",
      subscriptionStatus: "active",
      lemonSqueezySubscriptionId: "ls_legacy_900",
      lemonSqueezyCustomerId: "ls_cust_900",
      customerPortalUrl: "https://mipa.lemonsqueezy.com/portal/900"
    });

    // 1. With Paddle primary flag enabled, an incoming LS renewal still updates cleanly without breaking existing state
    assert.equal(resolveProviderName({}, { orgId: "org-existing-ls" }), "paddle");
    const lsRenewal = JSON.stringify({
      meta: { event_name: "subscription_updated", custom_data: { orgId: "org-existing-ls" } },
      data: {
        id: "ls_legacy_900",
        type: "subscriptions",
        attributes: {
          customer_id: "ls_cust_900",
          status: "active",
          product_name: "Longecho",
          variant_name: "Growth Monthly",
          subtotal: 9900,
          total: 9900,
          currency: "USD",
          renews_at: "2027-03-01T00:00:00Z",
          urls: { customer_portal: "https://mipa.lemonsqueezy.com/portal/900" }
        }
      }
    });
    const r1 = await handleBillingWebhook(
      lsAdapter,
      lsRenewal,
      signLemonSqueezy(lsRenewal, lsSecret),
      { "x-event-id": "evt_ls_renew_900" },
      { requireSignature: true, requireEventId: true, orgStore, idempotencyStore }
    );
    assert.equal(r1.status, 200);
    assert.equal(orgs.get("org-existing-ls")!.subscriptionTier, "growth");
    assert.equal(orgs.get("org-existing-ls")!.seatLimit, 20);
    assert.equal(orgs.get("org-existing-ls")!.lemonSqueezySubscriptionId, "ls_legacy_900");

    // 2. When org cuts over to Paddle, Paddle webhook updates vendor-neutral fields while preserving legacy LS identifiers
    const pdlCutover = JSON.stringify({
      event_id: "evt_pdl_cutover_900",
      event_type: "subscription.created",
      data: {
        id: "sub_pdl_900",
        status: "active",
        customer_id: "ctm_pdl_900",
        currency_code: "USD",
        custom_data: { orgId: "org-existing-ls" },
        next_billed_at: "2027-04-01T00:00:00Z",
        management_urls: { update_payment_method: "https://paddle.com/update/900" },
        items: [{ price: { name: "Growth Monthly" }, product: { name: "Longecho" } }],
        details: { totals: { subtotal: "9900", total: "9900", currency_code: "USD" } }
      }
    });
    const r2 = await handleBillingWebhook(
      pdlAdapter,
      pdlCutover,
      signPaddle(pdlCutover, pdlSecret),
      {},
      { requireSignature: true, requireEventId: true, orgStore, idempotencyStore }
    );
    assert.equal(r2.status, 200);
    const afterCutover = orgs.get("org-existing-ls")!;
    assert.equal(afterCutover.billingProvider, "paddle");
    assert.equal(afterCutover.billingSubscriptionId, "sub_pdl_900");
    assert.equal(afterCutover.billingCustomerId, "ctm_pdl_900");
    assert.equal(afterCutover.subscriptionTier, "growth");
    assert.equal(afterCutover.seatLimit, 20);
    assert.equal(afterCutover.subscriptionStatus, "active");
    // Expand/contract: historical LemonSqueezy references remain intact
    assert.equal(afterCutover.lemonSqueezySubscriptionId, "ls_legacy_900");
    assert.equal(afterCutover.lemonSqueezyCustomerId, "ls_cust_900");

    // 3. Feature-flag / env rollback restores lemonSqueezy without mutating stored org billing state
    initFeatureFlags({ flags: { [BILLING_PADDLE_FLAG]: { enabled: false, default: true } } });
    assert.equal(resolveProviderName({}, { orgId: "org-existing-ls" }), "lemonSqueezy");
    assert.equal(resolveProviderName({ BILLING_PROVIDER: "lemonSqueezy" }), "lemonSqueezy");
    assert.equal(orgs.get("org-existing-ls")!.subscriptionTier, "growth");
    assert.equal(orgs.get("org-existing-ls")!.billingSubscriptionId, "sub_pdl_900");
  });
});

describe("architectural boundary check", () => {
  it("keeps core billing modules free of vendor-specific field and header identifiers", () => {
    const billingDir = path.resolve(__dirname, "../../src/billing");
    const coreFiles = ["types.ts", "tiers.ts", "billingWebhook.ts"];
    const forbiddenVendorTokens = [
      "lemonSqueezySubscriptionId",
      "lemonSqueezyCustomerId",
      "variant_name",
      "product_name",
      "first_subscription_item",
      "paddle-signature",
      "x-signature",
      "stripe-signature",
      "price_id",
      "management_urls",
      "next_billed_at",
      "custom_data",
      "unit_price"
    ];

    for (const file of coreFiles) {
      const content = fs.readFileSync(path.join(billingDir, file), "utf8");
      for (const token of forbiddenVendorTokens) {
        assert.equal(
          content.includes(token),
          false,
          `Core billing file ${file} must not contain vendor identifier "${token}"`
        );
      }
    }
  });
});
