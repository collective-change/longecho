/**
 * Support Intake & In-App Customer Service (MIPA-36, todo543)
 *
 * Provides structured customer support intake with stated response expectations,
 * persists tickets in Firestore `supportTickets`, dispatches immediate operator
 * alerts via `dispatchProductionAlert`, and auto-mints triage cards in the
 * Firestore `ops/items/all` store (plus a scheduled reconciliation sweep).
 * (Note: docs/BACKLOG.md filing was retired on 2026-11-26 in favor of the Firestore ops-store).
 */

import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { getFirestore, FieldValue, Firestore } from "firebase-admin/firestore";
import { withCorrelation, runWithContext, logger, getTraceId } from "../utils/logger";
import { guardCallable } from "../idempotency";
import {
  dispatchProductionAlert,
  AlertPayload,
  AlertResult,
  AlertSeverity
} from "../monitoring/alerting";
import {
  executeOpsMutation,
  OpsLane,
  OpsPutPayload
} from "../ops/opsStoreManager";
import { createCircuitBreaker } from "../utils/circuitBreaker";
import { isFeatureEnabled } from "../utils/featureFlags";

export type SupportCategory = "defect" | "billing" | "modeling" | "feature_request" | "general";
export type CustomerTier = "community" | "starter" | "growth" | "pro" | "enterprise";

export const SUPPORT_TICKETS_COLLECTION = "supportTickets";
export const SUPPORT_TICKET_SCHEMA_VERSION = 2;
export const SUPPORT_SYNC_BATCH_LIMIT = 100;

export const VALID_SUPPORT_CATEGORIES: readonly SupportCategory[] = [
  "defect",
  "billing",
  "modeling",
  "feature_request",
  "general"
];

export interface StatedResponseExpectation {
  hours: number;
  displayText: string;
  guaranteed: boolean;
}

export interface SupportTicketRecord {
  schemaVersion: number;
  ticketId: string;
  uid: string;
  email: string;
  orgId: string | null;
  tier: CustomerTier;
  category: SupportCategory;
  subject: string;
  message: string;
  status: string;
  responseExpectationHours: number;
  responseExpectationText: string;
  responseGuaranteed: boolean;
  slaDueIso: string | null;
  opsCardCode: string | null;
  opsSyncedAt: string | null;
  alertDispatched: boolean;
  alertId: string | null;
  alertChannel: string | null;
  traceId: string | null;
  isoTime: string;
}

export interface SupportIntakeDeps {
  db?: Firestore;
  alertDispatcher?: (payload: AlertPayload) => Promise<AlertResult>;
  now?: () => number;
  skipAlertFirestore?: boolean;
}

export interface SubmitSupportTicketResult {
  success: true;
  ticketId: string;
  tier: CustomerTier;
  responseExpectation: string;
  responseHours: number;
  responseGuaranteed: boolean;
  slaDueIso: string | null;
  alertDispatched: boolean;
  alertId: string | null;
  alertChannel: string | null;
  boardFiled: boolean;
  boardTaskId: string | null;
}

export interface ReconcileSupportTicketsResult {
  scanned: number;
  synced: number;
  deduplicated: number;
  alertsDispatched: number;
  skipped: number;
  failed: number;
  cardCodes: string[];
}

/**
 * Stated response expectations per tier (§2 business plan alignment).
 */
export const SUPPORT_RESPONSE_EXPECTATIONS: Record<CustomerTier, StatedResponseExpectation> = {
  community: {
    hours: 0,
    displayText: "Community support via public GitHub Issues (no guaranteed SLA)",
    guaranteed: false
  },
  starter: {
    hours: 48,
    displayText: "48 business hours response expectation",
    guaranteed: true
  },
  growth: {
    hours: 24,
    displayText: "24 business hours response expectation",
    guaranteed: true
  },
  pro: {
    hours: 12,
    displayText: "12 business hours response expectation (priority)",
    guaranteed: true
  },
  enterprise: {
    hours: 4,
    displayText: "4 business hours SLA (mission-critical response)",
    guaranteed: true
  }
};

const supportAlertBreaker = createCircuitBreaker({
  name: "support-alert-dispatch",
  failureThreshold: 5,
  cooldownMs: 30_000,
  timeoutMs: 10_000
});

const supportOpsSyncBreaker = createCircuitBreaker({
  name: "support-ops-sync",
  failureThreshold: 5,
  cooldownMs: 30_000,
  timeoutMs: 10_000
});

/**
 * Resets module circuit breakers (intended for deterministic unit tests).
 */
export function resetSupportPipelineBreakers(): void {
  supportAlertBreaker.reset();
  supportOpsSyncBreaker.reset();
}

/**
 * Finds the highest MIPA-<n> identifier in a task string or backlog content.
 */
export function findHighestMipaId(content: string): number {
  const matches = content.matchAll(/MIPA-(\d+)/g);
  let highest = 0;
  for (const m of matches) {
    const num = parseInt(m[1], 10);
    if (!isNaN(num) && num > highest) {
      highest = num;
    }
  }
  return highest;
}

/**
 * Automatically appends a support ticket as a board task.
 * (Retired: The markdown queue docs/BACKLOG.md was retired on 2026-11-26;
 * support tickets are persisted to Firestore `supportTickets` and bridged
 * to `ops/items/all` via `syncSupportTicketToOpsBoard`).
 */
export function fileSupportBoardTask(
  ticketId: string,
  subject: string,
  message?: string,
  email?: string,
  orgId?: string,
  tier?: CustomerTier,
  backlogPath?: string
): { success: boolean; taskTitle: string; taskId?: string } {
  void ticketId;
  void message;
  void email;
  void orgId;
  void tier;
  void backlogPath;
  return {
    success: false,
    taskTitle: `Support: ${subject}`
  };
}

function normalizeCustomerTier(rawTier: unknown): CustomerTier {
  if (
    typeof rawTier === "string" &&
    Object.prototype.hasOwnProperty.call(SUPPORT_RESPONSE_EXPECTATIONS, rawTier)
  ) {
    return rawTier as CustomerTier;
  }
  return "community";
}

function normalizeSupportCategory(rawCategory: unknown): SupportCategory {
  if (
    typeof rawCategory === "string" &&
    (VALID_SUPPORT_CATEGORIES as readonly string[]).includes(rawCategory)
  ) {
    return rawCategory as SupportCategory;
  }
  return "general";
}

/**
 * Maps customer tier and ticket category to an operator alert severity.
 */
export function resolveSupportAlertSeverity(
  tier: CustomerTier,
  category: SupportCategory
): AlertSeverity {
  if (tier === "enterprise") {
    return "CRITICAL";
  }
  if (tier === "pro") {
    return "ERROR";
  }
  if (tier === "growth" || tier === "starter") {
    return category === "defect" || category === "billing" ? "ERROR" : "WARNING";
  }
  return category === "defect" ? "WARNING" : "INFO";
}

/**
 * Routes support tickets to the appropriate ops board lane.
 */
export function resolveSupportOpsLane(category: SupportCategory): OpsLane {
  if (category === "defect" || category === "modeling") {
    return "eng";
  }
  return "free";
}

/**
 * Maps customer tier to ops board priority flag.
 */
export function resolveSupportOpsFlag(tier: CustomerTier): string {
  if (tier === "enterprise" || tier === "pro") {
    return "high";
  }
  if (tier === "growth" || tier === "starter") {
    return "mid";
  }
  return "low";
}

/**
 * Builds a valid `ops/items/all/{code}` document key from a support ticket ID.
 */
export function buildSupportOpsCardCode(ticketId: string): string {
  const cleaned = String(ticketId || "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "");
  const suffix = cleaned || "ticket";
  return `sup_${suffix}`.slice(0, 64);
}

/**
 * Computes the ISO timestamp by which the stated SLA response is due, or null if best-effort.
 */
export function computeSlaDueIso(
  expectation: StatedResponseExpectation,
  nowMs: number = Date.now()
): string | null {
  if (!expectation.guaranteed || expectation.hours <= 0) {
    return null;
  }
  return new Date(nowMs + expectation.hours * 3600 * 1000).toISOString();
}

/**
 * Builds an idempotent `opsStoreManager` put payload for a customer support ticket.
 */
export function buildSupportOpsPutPayload(ticket: SupportTicketRecord): OpsPutPayload {
  const code = buildSupportOpsCardCode(ticket.ticketId);
  const slaLabel = ticket.slaDueIso
    ? `${ticket.responseExpectationText} (due ${ticket.slaDueIso})`
    : ticket.responseExpectationText;

  const detailLines = [
    `Ticket ID: ${ticket.ticketId}`,
    `Customer Tier: ${ticket.tier.toUpperCase()}`,
    `SLA Expectation: ${slaLabel}`,
    `Category: ${ticket.category}`,
    `Organization: ${ticket.orgId || "none"}`,
    `Reporter: ${ticket.email}`,
    `Submitted At: ${ticket.isoTime}`,
    "",
    ticket.message
  ];

  return {
    op: "put",
    idempotencyKey: `support-intake:${ticket.ticketId}`,
    code,
    title: `Support [${ticket.tier.toUpperCase()}] (${ticket.category}): ${ticket.subject}`.slice(0, 200),
    stage: "triaged",
    marker: "TODO",
    lane: resolveSupportOpsLane(ticket.category),
    flag: resolveSupportOpsFlag(ticket.tier),
    section: "Customer Support Intake",
    source: SUPPORT_TICKETS_COLLECTION,
    tags: ["customer-support", `tier:${ticket.tier}`, `category:${ticket.category}`],
    detail: detailLines.join("\n"),
    fields: {
      ticket_id: ticket.ticketId,
      tier: ticket.tier,
      category: ticket.category,
      sla: ticket.responseExpectationText,
      sla_hours: String(ticket.responseExpectationHours),
      sla_due: ticket.slaDueIso || "best-effort",
      org_id: ticket.orgId || "none",
      customer_email: ticket.email
    },
    acceptance_criteria: [
      `Respond to customer within stated SLA (${ticket.responseExpectationText})`,
      `Resolve or disposition support ticket ${ticket.ticketId}`
    ],
    provenance: {
      discovered_from: `${SUPPORT_TICKETS_COLLECTION}/${ticket.ticketId}`,
      collector: "supportIntake",
      from: ticket.email
    },
    why: `Auto-minted support triage card for ticket ${ticket.ticketId} (${ticket.tier}/${ticket.category})`
  };
}

/**
 * Auto-mints or reconciles an idempotent triage card in `ops/items/all` for a support ticket.
 */
export async function syncSupportTicketToOpsBoard(
  db: Firestore,
  ticket: SupportTicketRecord
): Promise<{
  synced: boolean;
  deduplicated: boolean;
  code: string | null;
  transitionId: string | null;
  error?: string;
}> {
  if (!isFeatureEnabled("supportOpsBoardSync", { orgId: ticket.orgId || undefined, userId: ticket.uid })) {
    logger.info("[Support] Ops board sync disabled by feature flag", {
      action: "supportOpsSync",
      ticketId: ticket.ticketId
    });
    return { synced: false, deduplicated: false, code: null, transitionId: null };
  }

  const payload = buildSupportOpsPutPayload(ticket);
  return supportOpsSyncBreaker.exec(
    async () => {
      const res = await executeOpsMutation(db, payload, "system:support-intake");
      return {
        synced: true,
        deduplicated: res.deduplicated,
        code: res.code,
        transitionId: res.transitionId
      };
    },
    (err: Error) => {
      logger.warn(
        "[Support] Failed to mint ops triage card for support ticket",
        { action: "supportOpsSync", ticketId: ticket.ticketId },
        err
      );
      return {
        synced: false,
        deduplicated: false,
        code: null,
        transitionId: null,
        error: err.message
      };
    }
  );
}

/**
 * Immediately dispatches a customer support alert to the operator Telegram/Hermes channel.
 */
export async function dispatchSupportTicketAlert(
  ticket: SupportTicketRecord,
  options: {
    opsCardCode?: string | null;
    alertDispatcher?: (payload: AlertPayload) => Promise<AlertResult>;
    skipFirestore?: boolean;
  } = {}
): Promise<{
  dispatched: boolean;
  alertId: string | null;
  channel: string | null;
  error?: string;
}> {
  if (!isFeatureEnabled("supportTicketAlerting", { orgId: ticket.orgId || undefined, userId: ticket.uid })) {
    logger.info("[Support] Support alert dispatch disabled by feature flag", {
      action: "supportAlertDispatch",
      ticketId: ticket.ticketId
    });
    return { dispatched: false, alertId: null, channel: null };
  }

  const dispatcher = options.alertDispatcher ?? dispatchProductionAlert;
  const payload: AlertPayload = {
    severity: resolveSupportAlertSeverity(ticket.tier, ticket.category),
    component: "customer-support",
    summary: `[${ticket.tier.toUpperCase()} | ${ticket.category}] ${ticket.subject} (${ticket.ticketId})`,
    details: {
      ticketId: ticket.ticketId,
      subject: ticket.subject,
      tier: ticket.tier,
      email: ticket.email,
      uid: ticket.uid,
      orgId: ticket.orgId,
      category: ticket.category,
      slaHours: ticket.responseExpectationHours,
      slaExpectation: ticket.responseExpectationText,
      slaGuaranteed: ticket.responseGuaranteed,
      slaDueIso: ticket.slaDueIso,
      opsCardCode: options.opsCardCode ?? ticket.opsCardCode ?? null,
      messagePreview: ticket.message.slice(0, 300)
    },
    skipFirestore: options.skipFirestore
  };

  return supportAlertBreaker.exec(
    async () => {
      const result = await dispatcher(payload);
      return {
        dispatched: Boolean(result.dispatched),
        alertId: result.alertId ?? null,
        channel: result.channel ?? null
      };
    },
    (err: Error) => {
      logger.warn(
        "[Support] Operator alert dispatch failed; ticket preserved for reconciliation",
        { action: "supportAlertDispatch", ticketId: ticket.ticketId },
        err
      );
      return {
        dispatched: false,
        alertId: null,
        channel: null,
        error: err.message
      };
    }
  );
}

/**
 * Core handler for `submitSupportTicket` (injectable dependencies for unit tests).
 */
export async function handleSubmitSupportTicket(
  request: CallableRequest,
  deps: SupportIntakeDeps = {}
): Promise<SubmitSupportTicketResult> {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Please sign in to submit a support request.");
  }

  const subject = String(request.data?.subject || "").trim();
  const message = String(request.data?.message || "").trim();
  const category = normalizeSupportCategory(request.data?.category);
  const orgId = String(request.data?.orgId || "").trim();

  if (!subject) {
    throw new HttpsError("invalid-argument", "Subject is required.");
  }
  if (!message || message.length < 10) {
    throw new HttpsError("invalid-argument", "Message must be at least 10 characters.");
  }

  const email = request.auth.token.email || "unknown@user";
  const uid = request.auth.uid;
  const db = deps.db || getFirestore();
  const nowFn = deps.now || Date.now;

  // Resolve customer tier
  let tier: CustomerTier = "community";
  if (orgId) {
    try {
      const orgDoc = await db.doc(`orgs/${orgId}`).get();
      if (orgDoc.exists) {
        tier = normalizeCustomerTier(orgDoc.get("subscriptionTier"));
      }
    } catch {
      // Fallback to community if read fails
      tier = "community";
    }
  }

  const expectation = SUPPORT_RESPONSE_EXPECTATIONS[tier] || SUPPORT_RESPONSE_EXPECTATIONS.community;
  const nowMs = nowFn();
  const isoTime = new Date(nowMs).toISOString();
  const slaDueIso = computeSlaDueIso(expectation, nowMs);
  const ticketId = `TICK-${nowMs}-${Math.random().toString(36).slice(2, 7)}`;

  const ticketRecord: SupportTicketRecord = {
    schemaVersion: SUPPORT_TICKET_SCHEMA_VERSION,
    ticketId,
    uid,
    email,
    orgId: orgId || null,
    tier,
    category,
    subject,
    message,
    status: "open",
    responseExpectationHours: expectation.hours,
    responseExpectationText: expectation.displayText,
    responseGuaranteed: expectation.guaranteed,
    slaDueIso,
    opsCardCode: null,
    opsSyncedAt: null,
    alertDispatched: false,
    alertId: null,
    alertChannel: null,
    traceId: getTraceId() ?? null,
    isoTime
  };

  // 1. Record ticket in Firestore
  await db.collection(SUPPORT_TICKETS_COLLECTION).doc(ticketId).set({
    ...ticketRecord,
    createdAt: FieldValue.serverTimestamp()
  });

  // 2. Auto-mint triage card in ops/items/all
  const opsSync = await syncSupportTicketToOpsBoard(db, ticketRecord);
  const opsSyncedAt = opsSync.synced && opsSync.code ? new Date(nowFn()).toISOString() : null;
  if (opsSync.synced && opsSync.code) {
    ticketRecord.opsCardCode = opsSync.code;
    ticketRecord.opsSyncedAt = opsSyncedAt;
  }

  // 3. Immediately dispatch operator alert via dispatchProductionAlert
  const alertResult = await dispatchSupportTicketAlert(ticketRecord, {
    opsCardCode: opsSync.code,
    alertDispatcher: deps.alertDispatcher,
    skipFirestore: deps.skipAlertFirestore
  });

  // 4. Persist ops tracking & alert audit fields back onto the ticket
  try {
    await db.collection(SUPPORT_TICKETS_COLLECTION).doc(ticketId).set(
      {
        opsCardCode: opsSync.code,
        opsSyncedAt,
        alertDispatched: alertResult.dispatched,
        alertId: alertResult.alertId,
        alertChannel: alertResult.channel
      },
      { merge: true }
    );
  } catch (err) {
    logger.warn(
      "[Support] Failed to update ticket tracking metadata",
      { action: "supportIntake", ticketId },
      err
    );
  }

  return {
    success: true,
    ticketId,
    tier,
    responseExpectation: expectation.displayText,
    responseHours: expectation.hours,
    responseGuaranteed: expectation.guaranteed,
    slaDueIso,
    alertDispatched: alertResult.dispatched,
    alertId: alertResult.alertId,
    alertChannel: alertResult.channel,
    boardFiled: Boolean(opsSync.code),
    boardTaskId: opsSync.code
  };
}

/**
 * Callable Cloud Function: In-app support ticket intake.
 * Validates requester, persists ticket in Firestore `supportTickets`,
 * auto-mints an ops triage card, and dispatches an immediate operator alert.
 */
export const submitSupportTicket = onCall(
  withCorrelation(
    "submitSupportTicket",
    guardCallable("submitSupportTicket", async (request: CallableRequest) => {
      return handleSubmitSupportTicket(request);
    })
  )
);

/**
 * Reconciles open `supportTickets` that have not yet been reflected onto `ops/items/all`
 * or alerted to operators (including legacy schema v1 tickets).
 */
export async function reconcileOpenSupportTickets(
  db: Firestore,
  options: {
    limit?: number;
    alertDispatcher?: (payload: AlertPayload) => Promise<AlertResult>;
    skipAlertFirestore?: boolean;
    now?: () => number;
  } = {}
): Promise<ReconcileSupportTicketsResult> {
  const cap = Math.min(
    Math.max(Number(options.limit) || SUPPORT_SYNC_BATCH_LIMIT, 1),
    SUPPORT_SYNC_BATCH_LIMIT
  );
  const nowFn = options.now || Date.now;

  // Bounded query per MIPA-45 guard
  const snap = await db
    .collection(SUPPORT_TICKETS_COLLECTION)
    .where("status", "==", "open")
    .limit(cap)
    .get();

  let synced = 0;
  let deduplicated = 0;
  let alertsDispatched = 0;
  let skipped = 0;
  let failed = 0;
  const cardCodes: string[] = [];

  for (const docSnap of snap.docs) {
    try {
      const data = (docSnap.data() || {}) as Record<string, unknown>;
      const existingCardCode =
        typeof data.opsCardCode === "string" && data.opsCardCode.trim()
          ? data.opsCardCode.trim()
          : null;
      const alreadyAlerted = data.alertDispatched === true;

      if (existingCardCode && alreadyAlerted) {
        skipped++;
        continue;
      }

      const ticketId =
        typeof data.ticketId === "string" && data.ticketId.trim() ? data.ticketId.trim() : docSnap.id;
      const tier = normalizeCustomerTier(data.tier);
      const category = normalizeSupportCategory(data.category);
      const expectation =
        SUPPORT_RESPONSE_EXPECTATIONS[tier] || SUPPORT_RESPONSE_EXPECTATIONS.community;
      const isoTime =
        typeof data.isoTime === "string" && data.isoTime.trim()
          ? data.isoTime.trim()
          : new Date(nowFn()).toISOString();
      const parsedCreatedMs = Date.parse(isoTime);
      const baseMs = Number.isFinite(parsedCreatedMs) ? parsedCreatedMs : nowFn();
      const slaDueIso =
        typeof data.slaDueIso === "string" && data.slaDueIso.trim()
          ? data.slaDueIso.trim()
          : computeSlaDueIso(expectation, baseMs);

      const ticket: SupportTicketRecord = {
        schemaVersion: SUPPORT_TICKET_SCHEMA_VERSION,
        ticketId,
        uid: typeof data.uid === "string" ? data.uid : "unknown",
        email: typeof data.email === "string" ? data.email : "unknown@user",
        orgId: typeof data.orgId === "string" && data.orgId.trim() ? data.orgId.trim() : null,
        tier,
        category,
        subject: typeof data.subject === "string" && data.subject.trim() ? data.subject.trim() : `Support Ticket ${ticketId}`,
        message: typeof data.message === "string" ? data.message : "",
        status: typeof data.status === "string" ? data.status : "open",
        responseExpectationHours:
          typeof data.responseExpectationHours === "number"
            ? data.responseExpectationHours
            : expectation.hours,
        responseExpectationText:
          typeof data.responseExpectationText === "string" && data.responseExpectationText.trim()
            ? data.responseExpectationText.trim()
            : expectation.displayText,
        responseGuaranteed:
          typeof data.responseGuaranteed === "boolean"
            ? data.responseGuaranteed
            : expectation.guaranteed,
        slaDueIso,
        opsCardCode: existingCardCode,
        opsSyncedAt: typeof data.opsSyncedAt === "string" ? data.opsSyncedAt : null,
        alertDispatched: alreadyAlerted,
        alertId: typeof data.alertId === "string" ? data.alertId : null,
        alertChannel: typeof data.alertChannel === "string" ? data.alertChannel : null,
        traceId: typeof data.traceId === "string" ? data.traceId : null,
        isoTime
      };

      let effectiveCardCode = existingCardCode;
      let effectiveOpsSyncedAt = ticket.opsSyncedAt;
      if (!existingCardCode) {
        const opsSync = await syncSupportTicketToOpsBoard(db, ticket);
        if (opsSync.synced && opsSync.code) {
          effectiveCardCode = opsSync.code;
          effectiveOpsSyncedAt = new Date(nowFn()).toISOString();
          cardCodes.push(opsSync.code);
          if (opsSync.deduplicated) {
            deduplicated++;
          } else {
            synced++;
          }
        } else {
          failed++;
        }
      }

      let effectiveAlertDispatched = alreadyAlerted;
      let effectiveAlertId = ticket.alertId;
      let effectiveAlertChannel = ticket.alertChannel;
      if (!alreadyAlerted) {
        const alertRes = await dispatchSupportTicketAlert(ticket, {
          opsCardCode: effectiveCardCode,
          alertDispatcher: options.alertDispatcher,
          skipFirestore: options.skipAlertFirestore
        });
        if (alertRes.dispatched) {
          alertsDispatched++;
          effectiveAlertDispatched = true;
          effectiveAlertId = alertRes.alertId;
          effectiveAlertChannel = alertRes.channel;
        } else {
          failed++;
        }
      }

      await db.collection(SUPPORT_TICKETS_COLLECTION).doc(docSnap.id).set(
        {
          schemaVersion: SUPPORT_TICKET_SCHEMA_VERSION,
          responseExpectationHours: ticket.responseExpectationHours,
          responseExpectationText: ticket.responseExpectationText,
          responseGuaranteed: ticket.responseGuaranteed,
          slaDueIso: ticket.slaDueIso,
          opsCardCode: effectiveCardCode,
          opsSyncedAt: effectiveOpsSyncedAt,
          alertDispatched: effectiveAlertDispatched,
          alertId: effectiveAlertId,
          alertChannel: effectiveAlertChannel
        },
        { merge: true }
      );
    } catch (err) {
      failed++;
      logger.warn(
        "[Support] Failed to reconcile open support ticket",
        { action: "syncOpenSupportTicketsToOps", docId: docSnap.id },
        err
      );
    }
  }

  logger.info("[Support] Reconciled open support tickets", {
    action: "syncOpenSupportTicketsToOps",
    scanned: snap.size,
    synced,
    deduplicated,
    alertsDispatched,
    skipped,
    failed
  });

  return {
    scanned: snap.size,
    synced,
    deduplicated,
    alertsDispatched,
    skipped,
    failed,
    cardCodes
  };
}

/**
 * Scheduled Cloud Function: Periodically reconciles any open `supportTickets`
 * that have not yet been mirrored to `ops/items/all` or alerted to operators.
 */
export const syncOpenSupportTicketsToOps = onSchedule(
  {
    schedule: process.env.SUPPORT_SYNC_SCHEDULE ?? "every 15 minutes",
    timeZone: "Asia/Taipei",
    region: process.env.SUPPORT_SYNC_REGION ?? "us-central1"
  },
  async () => {
    await runWithContext({ action: "syncOpenSupportTicketsToOps" }, async () => {
      await reconcileOpenSupportTickets(getFirestore());
    });
  }
);
