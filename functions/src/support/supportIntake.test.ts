import { test, beforeEach, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import { CallableRequest, HttpsError } from "firebase-functions/v2/https";
import { Firestore } from "firebase-admin/firestore";
import {
  SUPPORT_RESPONSE_EXPECTATIONS,
  SUPPORT_TICKETS_COLLECTION,
  SUPPORT_TICKET_SCHEMA_VERSION,
  findHighestMipaId,
  fileSupportBoardTask,
  resolveSupportAlertSeverity,
  resolveSupportOpsLane,
  resolveSupportOpsFlag,
  buildSupportOpsCardCode,
  computeSlaDueIso,
  handleSubmitSupportTicket,
  syncSupportTicketToOpsBoard,
  reconcileOpenSupportTickets,
  resetSupportPipelineBreakers,
  SupportTicketRecord
} from "./supportIntake";
import { ALERT_THRESHOLDS, AlertPayload, AlertResult, formatAlertMessage } from "../monitoring/alerting";
import {
  OPS_ITEMS_COLLECTION,
  OPS_BOARD_CARDS_COLLECTION,
  OPS_TRANSITIONS_COLLECTION,
  OPS_DIGEST_DOC_PATH,
  readBackOpsCounts
} from "../ops/opsStoreManager";
import { initFeatureFlags, resetFeatureFlags, FLAG_DEFINITIONS } from "../utils/featureFlags";

class InMemoryFirestore {
  public readonly store = new Map<string, Record<string, unknown>>();

  private clone<T>(val: T): T {
    return JSON.parse(
      JSON.stringify(val, (_k, v) => {
        if (v && typeof v === "object" && v.constructor && v.constructor.name.includes("Timestamp")) {
          return { _serverTs: true };
        }
        return v;
      })
    );
  }

  doc(docPath: string) {
    const clean = docPath.replace(/^\/+|\/+$/g, "");
    return {
      path: clean,
      id: clean.split("/").pop() || "",
      get: async () => {
        const exists = this.store.has(clean);
        const raw = exists ? this.clone(this.store.get(clean)!) : undefined;
        return {
          id: clean.split("/").pop() || "",
          exists,
          data: () => raw,
          get: (field: string) => (raw ? raw[field] : undefined)
        };
      },
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        const next =
          opts?.merge && this.store.has(clean)
            ? { ...this.store.get(clean)!, ...this.clone(data) }
            : this.clone(data);
        this.store.set(clean, next);
      },
      create: async (data: Record<string, unknown>) => {
        if (this.store.has(clean)) {
          throw new Error(`ALREADY_EXISTS: document ${clean} already exists`);
        }
        this.store.set(clean, this.clone(data));
      },
      delete: async () => {
        this.store.delete(clean);
      }
    };
  }

  collection(colPath: string) {
    const prefix = colPath.replace(/^\/+|\/+$/g, "") + "/";
    const listMatching = () => {
      const entries: Array<{ id: string; path: string; data: Record<string, unknown> }> = [];
      for (const [k, v] of this.store.entries()) {
        if (k.startsWith(prefix)) {
          const rest = k.slice(prefix.length);
          if (!rest.includes("/")) {
            entries.push({ id: rest, path: k, data: this.clone(v) });
          }
        }
      }
      entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return entries;
    };

    const buildQuery = (opts: {
      whereField?: string;
      whereVal?: unknown;
      afterId?: string;
      cap?: number;
    }) => ({
      orderBy: () => buildQuery(opts),
      where: (field: string, _op: string, val: unknown) =>
        buildQuery({ ...opts, whereField: field, whereVal: val }),
      startAfter: (cursorId: string) => buildQuery({ ...opts, afterId: cursorId }),
      limit: (n: number) => buildQuery({ ...opts, cap: n }),
      count: () => ({
        get: async () => ({
          data: () => ({ count: listMatching().length })
        })
      }),
      get: async () => {
        let rows = listMatching();
        if (opts.whereField !== undefined) {
          rows = rows.filter((r) => r.data[opts.whereField!] === opts.whereVal);
        }
        if (opts.afterId !== undefined) {
          rows = rows.filter((r) => r.id > opts.afterId!);
        }
        if (opts.cap !== undefined) {
          rows = rows.slice(0, opts.cap);
        }
        return {
          size: rows.length,
          docs: rows.map((r) => ({
            id: r.id,
            data: () => r.data
          }))
        };
      }
    });

    return {
      ...buildQuery({}),
      doc: (id: string) => this.doc(`${colPath}/${id}`)
    };
  }

  async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
    const stagedSets = new Map<string, Record<string, unknown>>();
    const stagedCreates = new Map<string, Record<string, unknown>>();
    const stagedDeletes = new Set<string>();

    const tx = {
      get: async (ref: { path: string }) => {
        return this.doc(ref.path).get();
      },
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        stagedDeletes.delete(ref.path);
        stagedSets.set(ref.path, this.clone(data));
      },
      create: (ref: { path: string }, data: Record<string, unknown>) => {
        if (this.store.has(ref.path) || stagedCreates.has(ref.path) || stagedSets.has(ref.path)) {
          throw new Error(`ALREADY_EXISTS: transition/doc ${ref.path} is immutable`);
        }
        stagedDeletes.delete(ref.path);
        stagedCreates.set(ref.path, this.clone(data));
      },
      delete: (ref: { path: string }) => {
        stagedSets.delete(ref.path);
        stagedCreates.delete(ref.path);
        stagedDeletes.add(ref.path);
      }
    };

    const result = await fn(tx);
    for (const delPath of stagedDeletes) {
      this.store.delete(delPath);
    }
    for (const [k, v] of stagedCreates.entries()) {
      if (this.store.has(k)) {
        throw new Error(`ALREADY_EXISTS: ${k}`);
      }
      this.store.set(k, v);
    }
    for (const [k, v] of stagedSets.entries()) {
      this.store.set(k, v);
    }
    return result;
  }
}

function makeSupportRequest(
  data: Record<string, unknown>,
  auth: { uid: string; email?: string } | null = { uid: "user-1", email: "buyer@tzuchi.org.tw" }
): CallableRequest {
  return {
    data,
    auth: auth
      ? {
          uid: auth.uid,
          token: { email: auth.email }
        }
      : undefined
  } as unknown as CallableRequest;
}

function createSpyAlertDispatcher(captured: AlertPayload[]) {
  return async (payload: AlertPayload): Promise<AlertResult> => {
    captured.push(payload);
    const { singleLine, multiLine } = formatAlertMessage(payload);
    return {
      dispatched: true,
      alertId: `alert-${captured.length}`,
      channel: payload.destination || "telegram:8949762543:1471",
      singleLineSummary: singleLine,
      formattedMessage: multiLine,
      payload
    };
  };
}

beforeEach(() => {
  resetFeatureFlags();
  resetSupportPipelineBreakers();
});

afterEach(() => {
  resetFeatureFlags();
  resetSupportPipelineBreakers();
});

test("SUPPORT_RESPONSE_EXPECTATIONS declares stated response times across all tiers", () => {
  assert.equal(SUPPORT_RESPONSE_EXPECTATIONS.community.hours, 0);
  assert.equal(SUPPORT_RESPONSE_EXPECTATIONS.community.guaranteed, false);

  assert.equal(SUPPORT_RESPONSE_EXPECTATIONS.starter.hours, 48);
  assert.equal(SUPPORT_RESPONSE_EXPECTATIONS.starter.guaranteed, true);

  assert.equal(SUPPORT_RESPONSE_EXPECTATIONS.growth.hours, 24);
  assert.equal(SUPPORT_RESPONSE_EXPECTATIONS.growth.guaranteed, true);

  assert.equal(SUPPORT_RESPONSE_EXPECTATIONS.pro.hours, 12);
  assert.equal(SUPPORT_RESPONSE_EXPECTATIONS.pro.guaranteed, true);

  assert.equal(SUPPORT_RESPONSE_EXPECTATIONS.enterprise.hours, 4);
  assert.equal(SUPPORT_RESPONSE_EXPECTATIONS.enterprise.guaranteed, true);
});

test("findHighestMipaId finds highest integer MIPA-ID", () => {
  const sample = `
  ### [DONE] MIPA-10: Test
  ### [TODO] MIPA-34: Backup drill
  ### [TODO] MIPA-35: Terms
  ### [TODO] MIPA-51: Viewers
  `;
  assert.equal(findHighestMipaId(sample), 51);
  assert.equal(findHighestMipaId("No tasks here"), 0);
});

test("fileSupportBoardTask is retired and safely returns without reading markdown files", () => {
  // (Note: docs/BACKLOG.md was retired on 2026-11-26 in favor of the Firestore ops-store)
  const result = fileSupportBoardTask(
    "TICK-1795000000-xyz",
    "Calculations show NaN on delayed factors",
    "When I run delay() with 3 steps on monthly frequency, leverage shows NaN.",
    "buyer@tzuchi.org.tw",
    "org-tzuchi-1",
    "starter"
  );

  assert.equal(result.success, false);
  assert.ok(result.taskTitle.includes("Support: Calculations show NaN on delayed factors"));
});

test("submitSupportTicket persists ticket with SLA, dispatches operator alert, and mints ops triage card", async () => {
  const mem = new InMemoryFirestore();
  const db = mem as unknown as Firestore;
  await mem.doc("orgs/org-ent").set({ subscriptionTier: "enterprise" });

  const fixedNow = Date.UTC(2026, 11, 1, 10, 0, 0);
  const alerts: AlertPayload[] = [];

  const result = await handleSubmitSupportTicket(
    makeSupportRequest({
      subject: "Simulation freezes on circular delay",
      category: "defect",
      message: "Running the monthly scenario with 4 delayed factors stalls the worker.",
      orgId: "org-ent"
    }),
    {
      db,
      now: () => fixedNow,
      alertDispatcher: createSpyAlertDispatcher(alerts),
      skipAlertFirestore: true
    }
  );

  assert.equal(result.success, true);
  assert.equal(result.tier, "enterprise");
  assert.equal(result.responseHours, 4);
  assert.equal(result.responseGuaranteed, true);
  assert.equal(result.slaDueIso, new Date(fixedNow + 4 * 3600 * 1000).toISOString());
  assert.equal(result.alertDispatched, true);
  assert.equal(result.alertId, "alert-1");
  assert.equal(result.alertChannel, "telegram:8949762543:1471");
  assert.equal(result.boardFiled, true);
  assert.ok(result.boardTaskId?.startsWith("sup_TICK-"));

  // 1. Verify supportTickets/{ticketId} record
  const ticketDoc = await mem.doc(`${SUPPORT_TICKETS_COLLECTION}/${result.ticketId}`).get();
  assert.equal(ticketDoc.exists, true);
  const ticketData = ticketDoc.data()!;
  assert.equal(ticketData.schemaVersion, SUPPORT_TICKET_SCHEMA_VERSION);
  assert.equal(ticketData.tier, "enterprise");
  assert.equal(ticketData.responseExpectationHours, 4);
  assert.equal(ticketData.responseGuaranteed, true);
  assert.equal(ticketData.slaDueIso, result.slaDueIso);
  assert.equal(ticketData.opsCardCode, result.boardTaskId);
  assert.equal(ticketData.alertDispatched, true);
  assert.equal(ticketData.alertId, "alert-1");

  // 2. Verify dispatchProductionAlert payload
  assert.equal(alerts.length, 1);
  const alert = alerts[0];
  assert.equal(alert.component, "customer-support");
  assert.equal(alert.severity, "CRITICAL");
  const details = alert.details as Record<string, unknown>;
  assert.equal(details.subject, "Simulation freezes on circular delay");
  assert.equal(details.tier, "enterprise");
  assert.equal(details.email, "buyer@tzuchi.org.tw");
  assert.equal(details.slaHours, 4);
  assert.equal(details.opsCardCode, result.boardTaskId);

  // 3. Verify ops/items/all, ops/board/cards, ops/transitions/log, and ops/views/meta/digest
  const opsItemSnap = await mem.doc(`${OPS_ITEMS_COLLECTION}/${result.boardTaskId}`).get();
  assert.equal(opsItemSnap.exists, true);
  const opsItem = opsItemSnap.data()!;
  assert.equal(opsItem.lane, "eng");
  assert.equal(opsItem.flag, "high");
  assert.equal(opsItem.stage, "triaged");
  assert.equal(opsItem.marker, "TODO");
  assert.equal(
    (opsItem.provenance as Record<string, unknown>).discovered_from,
    `${SUPPORT_TICKETS_COLLECTION}/${result.ticketId}`
  );

  const boardCardSnap = await mem.doc(`${OPS_BOARD_CARDS_COLLECTION}/${result.boardTaskId}`).get();
  assert.equal(boardCardSnap.exists, true);

  const digestSnap = await mem.doc(OPS_DIGEST_DOC_PATH).get();
  assert.equal(digestSnap.exists, true);

  const counts = await readBackOpsCounts(db);
  assert.equal(counts.items, 1);
  assert.equal(counts.board_cards, 1);
  assert.equal(counts.transitions, 1);
});

test("tier SLA, severity, lane, and flag routing matrix handles all customer tiers and categories", async () => {
  assert.equal(resolveSupportAlertSeverity("enterprise", "general"), "CRITICAL");
  assert.equal(resolveSupportAlertSeverity("pro", "feature_request"), "ERROR");
  assert.equal(resolveSupportAlertSeverity("growth", "defect"), "ERROR");
  assert.equal(resolveSupportAlertSeverity("growth", "billing"), "ERROR");
  assert.equal(resolveSupportAlertSeverity("starter", "general"), "WARNING");
  assert.equal(resolveSupportAlertSeverity("community", "defect"), "WARNING");
  assert.equal(resolveSupportAlertSeverity("community", "general"), "INFO");

  assert.equal(resolveSupportOpsLane("defect"), "eng");
  assert.equal(resolveSupportOpsLane("modeling"), "eng");
  assert.equal(resolveSupportOpsLane("billing"), "free");
  assert.equal(resolveSupportOpsLane("feature_request"), "free");
  assert.equal(resolveSupportOpsLane("general"), "free");

  assert.equal(resolveSupportOpsFlag("enterprise"), "high");
  assert.equal(resolveSupportOpsFlag("pro"), "high");
  assert.equal(resolveSupportOpsFlag("growth"), "mid");
  assert.equal(resolveSupportOpsFlag("starter"), "mid");
  assert.equal(resolveSupportOpsFlag("community"), "low");

  assert.equal(computeSlaDueIso(SUPPORT_RESPONSE_EXPECTATIONS.community, 1000), null);
  assert.equal(
    computeSlaDueIso(SUPPORT_RESPONSE_EXPECTATIONS.growth, Date.UTC(2026, 0, 1, 0, 0, 0)),
    "2026-01-02T00:00:00.000Z"
  );
  assert.ok(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(buildSupportOpsCardCode("TICK-123/abc@xyz")));

  // Community fallback when org is omitted
  const mem = new InMemoryFirestore();
  const db = mem as unknown as Firestore;
  const alerts: AlertPayload[] = [];
  const res = await handleSubmitSupportTicket(
    makeSupportRequest({
      subject: "Question about leverage units",
      category: "general",
      message: "How do I change currency display in the action summary?"
    }),
    { db, alertDispatcher: createSpyAlertDispatcher(alerts), skipAlertFirestore: true }
  );

  assert.equal(res.tier, "community");
  assert.equal(res.responseHours, 0);
  assert.equal(res.responseGuaranteed, false);
  assert.equal(res.slaDueIso, null);
  assert.equal(alerts[0].severity, "INFO");

  const card = (await mem.doc(`${OPS_ITEMS_COLLECTION}/${res.boardTaskId}`).get()).data()!;
  assert.equal(card.lane, "free");
  assert.equal(card.flag, "low");
});

test("submitSupportTicket validates auth, subject, and message length", async () => {
  const mem = new InMemoryFirestore();
  const db = mem as unknown as Firestore;

  await assert.rejects(
    () => handleSubmitSupportTicket(makeSupportRequest({ subject: "Test", message: "1234567890" }, null), { db }),
    (err: unknown) => err instanceof HttpsError && err.code === "unauthenticated"
  );

  await assert.rejects(
    () => handleSubmitSupportTicket(makeSupportRequest({ subject: "   ", message: "Valid message body" }), { db }),
    (err: unknown) => err instanceof HttpsError && err.code === "invalid-argument"
  );

  await assert.rejects(
    () => handleSubmitSupportTicket(makeSupportRequest({ subject: "Bug", message: "Too short" }), { db }),
    (err: unknown) => err instanceof HttpsError && err.code === "invalid-argument"
  );
});

test("syncSupportTicketToOpsBoard is idempotent across repeated invocations", async () => {
  const mem = new InMemoryFirestore();
  const db = mem as unknown as Firestore;

  const ticket: SupportTicketRecord = {
    schemaVersion: SUPPORT_TICKET_SCHEMA_VERSION,
    ticketId: "TICK-1796000000-abcde",
    uid: "user-1",
    email: "ops@tzuchi.org.tw",
    orgId: "org-1",
    tier: "pro",
    category: "modeling",
    subject: "Delay factor documentation link",
    message: "Please clarify step duration when monthly frequency is active.",
    status: "open",
    responseExpectationHours: 12,
    responseExpectationText: SUPPORT_RESPONSE_EXPECTATIONS.pro.displayText,
    responseGuaranteed: true,
    slaDueIso: "2026-12-02T00:00:00.000Z",
    opsCardCode: null,
    opsSyncedAt: null,
    alertDispatched: false,
    alertId: null,
    alertChannel: null,
    traceId: "trace-1",
    isoTime: "2026-12-01T12:00:00.000Z"
  };

  const first = await syncSupportTicketToOpsBoard(db, ticket);
  assert.equal(first.synced, true);
  assert.equal(first.deduplicated, false);
  assert.equal(first.code, "sup_TICK-1796000000-abcde");

  const second = await syncSupportTicketToOpsBoard(db, ticket);
  assert.equal(second.synced, true);
  assert.equal(second.deduplicated, true);
  assert.equal(second.code, first.code);

  const counts = await readBackOpsCounts(db);
  assert.equal(counts.items, 1);
  assert.equal(counts.transitions, 1);
  assert.equal((await mem.collection(OPS_TRANSITIONS_COLLECTION).get()).size, 1);
});

test("handleSubmitSupportTicket preserves ticket and ops card when alert dispatch fails, then reconciles alert", async () => {
  const mem = new InMemoryFirestore();
  const db = mem as unknown as Firestore;
  await mem.doc("orgs/org-pro").set({ subscriptionTier: "pro" });

  const result = await handleSubmitSupportTicket(
    makeSupportRequest({
      subject: "Billing receipt download returns 500",
      category: "billing",
      message: "Clicking download invoice on the billing tab gives a server error.",
      orgId: "org-pro"
    }),
    {
      db,
      alertDispatcher: async () => {
        throw new Error("Simulated Telegram transport outage");
      },
      skipAlertFirestore: true
    }
  );

  assert.equal(result.success, true);
  assert.equal(result.boardFiled, true);
  assert.equal(result.alertDispatched, false);

  const stored = (await mem.doc(`${SUPPORT_TICKETS_COLLECTION}/${result.ticketId}`).get()).data()!;
  assert.equal(stored.alertDispatched, false);
  assert.equal(stored.opsCardCode, result.boardTaskId);

  // Reconcile recovers the missed alert without creating a duplicate ops card
  const recoveredAlerts: AlertPayload[] = [];
  const rec = await reconcileOpenSupportTickets(db, {
    alertDispatcher: createSpyAlertDispatcher(recoveredAlerts),
    skipAlertFirestore: true
  });

  assert.equal(rec.scanned, 1);
  assert.equal(rec.synced, 0);
  assert.equal(rec.alertsDispatched, 1);
  assert.equal(rec.failed, 0);
  assert.equal(recoveredAlerts.length, 1);
  assert.equal(recoveredAlerts[0].component, "customer-support");

  const updated = (await mem.doc(`${SUPPORT_TICKETS_COLLECTION}/${result.ticketId}`).get()).data()!;
  assert.equal(updated.alertDispatched, true);
  assert.equal(updated.alertId, "alert-1");
});

test("reconcileOpenSupportTickets backfills legacy v1 open tickets, skips closed/synced tickets, and is a no-op on rerun", async () => {
  const mem = new InMemoryFirestore();
  const db = mem as unknown as Firestore;

  // Legacy v1 open ticket (missing opsCardCode, alertDispatched, slaDueIso)
  await mem.doc(`${SUPPORT_TICKETS_COLLECTION}/TICK-legacy-1`).set({
    ticketId: "TICK-legacy-1",
    uid: "u-legacy",
    email: "legacy@org.org",
    orgId: "org-growth",
    tier: "growth",
    category: "defect",
    subject: "Legacy open bug report",
    message: "Chart legend clips on narrow viewports.",
    status: "open",
    responseExpectationHours: 24,
    isoTime: "2026-11-30T08:00:00.000Z"
  });

  // Already synced + alerted open ticket (should be skipped)
  await mem.doc(`${SUPPORT_TICKETS_COLLECTION}/TICK-synced-2`).set({
    ticketId: "TICK-synced-2",
    uid: "u-synced",
    email: "synced@org.org",
    orgId: null,
    tier: "community",
    category: "general",
    subject: "Already handled",
    message: "Everything already bridged.",
    status: "open",
    opsCardCode: "sup_TICK-synced-2",
    alertDispatched: true,
    isoTime: "2026-11-30T09:00:00.000Z"
  });

  // Closed ticket (should be ignored by status == "open" query)
  await mem.doc(`${SUPPORT_TICKETS_COLLECTION}/TICK-closed-3`).set({
    ticketId: "TICK-closed-3",
    uid: "u-closed",
    email: "closed@org.org",
    orgId: null,
    tier: "starter",
    category: "general",
    subject: "Closed ticket",
    message: "Resolved already.",
    status: "closed",
    isoTime: "2026-11-29T09:00:00.000Z"
  });

  const alerts: AlertPayload[] = [];
  const firstRun = await reconcileOpenSupportTickets(db, {
    alertDispatcher: createSpyAlertDispatcher(alerts),
    skipAlertFirestore: true
  });

  assert.equal(firstRun.scanned, 2);
  assert.equal(firstRun.synced, 1);
  assert.equal(firstRun.alertsDispatched, 1);
  assert.equal(firstRun.skipped, 1);
  assert.equal(firstRun.failed, 0);
  assert.deepEqual(firstRun.cardCodes, ["sup_TICK-legacy-1"]);
  assert.equal(alerts.length, 1);

  const legacyDoc = (await mem.doc(`${SUPPORT_TICKETS_COLLECTION}/TICK-legacy-1`).get()).data()!;
  assert.equal(legacyDoc.schemaVersion, SUPPORT_TICKET_SCHEMA_VERSION);
  assert.equal(legacyDoc.slaDueIso, "2026-12-01T08:00:00.000Z");
  assert.equal(legacyDoc.opsCardCode, "sup_TICK-legacy-1");
  assert.equal(legacyDoc.alertDispatched, true);

  // Second run must be a pure no-op
  const secondRun = await reconcileOpenSupportTickets(db, {
    alertDispatcher: createSpyAlertDispatcher(alerts),
    skipAlertFirestore: true
  });
  assert.equal(secondRun.scanned, 2);
  assert.equal(secondRun.synced, 0);
  assert.equal(secondRun.alertsDispatched, 0);
  assert.equal(secondRun.skipped, 2);
  assert.equal(alerts.length, 1);
});

test("feature flags gate alert dispatch and ops board sync without breaking ticket persistence", async () => {
  initFeatureFlags({
    flags: {
      ...FLAG_DEFINITIONS,
      supportTicketAlerting: { enabled: false },
      supportOpsBoardSync: { enabled: false }
    }
  });

  const mem = new InMemoryFirestore();
  const db = mem as unknown as Firestore;
  const alerts: AlertPayload[] = [];

  const res = await handleSubmitSupportTicket(
    makeSupportRequest({
      subject: "Flagged rollout test",
      category: "general",
      message: "Verify ticket still persists when rollout flags are off."
    }),
    { db, alertDispatcher: createSpyAlertDispatcher(alerts), skipAlertFirestore: true }
  );

  assert.equal(res.success, true);
  assert.equal(res.alertDispatched, false);
  assert.equal(res.boardFiled, false);
  assert.equal(res.boardTaskId, null);
  assert.equal(alerts.length, 0);
  assert.equal((await mem.doc(`${SUPPORT_TICKETS_COLLECTION}/${res.ticketId}`).get()).exists, true);
  assert.equal((await readBackOpsCounts(db)).items, 0);
});

test("handleSubmitSupportTicket invokes default dispatchProductionAlert with ticket details when no custom alertDispatcher is injected", async () => {
  const mem = new InMemoryFirestore();
  const db = mem as unknown as Firestore;
  await mem.doc("orgs/org-growth").set({ subscriptionTier: "growth" });

  const fixedNow = Date.UTC(2026, 11, 2, 8, 30, 0);
  const expectedChannel = process.env.HERMES_ALERT_CHANNEL || ALERT_THRESHOLDS.DEFAULT_HERMES_ALERT_CHANNEL;

  const res = await handleSubmitSupportTicket(
    makeSupportRequest({
      subject: "CSV import drops negative values",
      category: "defect",
      message: "Importing a CSV with negative deltas drops those rows silently.",
      orgId: "org-growth"
    }),
    {
      db,
      now: () => fixedNow,
      skipAlertFirestore: true
    }
  );

  assert.equal(res.success, true);
  assert.equal(res.tier, "growth");
  assert.equal(res.responseHours, 24);
  assert.equal(res.responseGuaranteed, true);
  assert.equal(res.slaDueIso, new Date(fixedNow + 24 * 3600 * 1000).toISOString());
  assert.equal(res.alertDispatched, true);
  assert.equal(res.alertChannel, expectedChannel);
  assert.equal(res.boardFiled, true);
  assert.ok(res.boardTaskId?.startsWith("sup_TICK-"));

  const ticketDoc = await mem.doc(`${SUPPORT_TICKETS_COLLECTION}/${res.ticketId}`).get();
  assert.equal(ticketDoc.exists, true);
  const ticketData = ticketDoc.data()!;
  assert.equal(ticketData.alertDispatched, true);
  assert.equal(ticketData.alertChannel, expectedChannel);
  assert.equal(ticketData.opsCardCode, res.boardTaskId);
  assert.equal(ticketData.responseExpectationHours, 24);
  assert.equal(ticketData.slaDueIso, res.slaDueIso);
});
