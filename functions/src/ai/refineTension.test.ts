import { test } from "node:test";
import * as assert from "node:assert/strict";
import { Firestore } from "firebase-admin/firestore";
import {
  parseRefineTensionReply,
  parseTensionActionCandidatesReply,
  ProviderReplyError
} from "./providers";
import {
  TENSION_REFINE_SYSTEM_PROMPT,
  TENSION_ACTIONS_SYSTEM_PROMPT,
  refineTensionUserPrompt,
  tensionActionCandidatesUserPrompt,
  actionDraftUserPrompt,
  ModelContext
} from "./prompt";
import {
  sanitizeRefineTensionReply,
  refineTensionWithCreditProtection
} from "./refineTension";
import {
  sanitizeTensionActionCandidatesReply,
  proposeTensionActionsWithCreditProtection,
  resolveAuthorizedModelAndProvider
} from "./draftAction";
import { initFeatureFlags, resetFeatureFlags, isFeatureEnabled } from "../utils/featureFlags";
import { RefineTensionReply, TensionActionCandidatesReply } from "./schema";
import { computeUsageCostUsd } from "./usageMetering";
import { DEFAULT_AI_UNIT_COST_USD } from "./starterAllowance";

function getMockField(store: Record<string, unknown>, field: string): unknown {
  if (field in store) return store[field];
  if (field.includes(".")) {
    const [parentKey, childKey] = field.split(".", 2);
    const parent = store[parentKey];
    if (typeof parent === "object" && parent !== null) {
      return (parent as Record<string, unknown>)[childKey];
    }
  }
  return undefined;
}

function applyMockMerge(target: Record<string, unknown>, data: Record<string, unknown>) {
  for (const [key, val] of Object.entries(data)) {
    const delta =
      typeof val === "object" && val !== null && "operand" in val
        ? Number((val as { operand?: unknown }).operand)
        : null;
    if (key.includes(".")) {
      const [parentKey, childKey] = key.split(".", 2);
      const rawParent = target[parentKey];
      const existingParent =
        typeof rawParent === "object" && rawParent !== null
          ? { ...(rawParent as Record<string, unknown>) }
          : {};
      if (delta !== null && Number.isFinite(delta)) {
        const cur = typeof existingParent[childKey] === "number" ? existingParent[childKey] : 0;
        existingParent[childKey] = cur + delta;
      } else {
        existingParent[childKey] = val;
      }
      target[parentKey] = existingParent;
      continue;
    }
    if (delta !== null && Number.isFinite(delta)) {
      const cur = typeof target[key] === "number" ? target[key] : 0;
      target[key] = cur + delta;
    } else {
      target[key] = val;
    }
  }
}

function createMockCreditDb() {
  const userStore: Record<string, unknown> = { aiCreditsUsed: 0 };
  const orgStore: Record<string, unknown> = {
    aiCreditsUsed: 0,
    subscriptionTier: "community",
    monthlyAiUsage: {}
  };
  const globalStore: Record<string, unknown> = { creditsUsed: 0 };
  const aiUsageRows: Record<string, unknown>[] = [];
  const auditLogs: Record<string, unknown>[] = [];
  let nextAuditSeq = 1;

  const upsertAudit = (docId: string, data: Record<string, unknown>, merge?: boolean) => {
    const idx = auditLogs.findIndex((l) => l.auditKey === docId);
    if (idx >= 0) {
      if (merge) applyMockMerge(auditLogs[idx], data);
      else auditLogs[idx] = { ...data, auditKey: docId };
    } else {
      auditLogs.push({ ...data, auditKey: docId });
    }
  };

  const readDoc = (path: string) => {
    if (path.startsWith("users/")) {
      return { exists: true, data: () => ({ ...userStore }), get: (k: string) => getMockField(userStore, k) };
    }
    if (path.startsWith("orgs/")) {
      return { exists: true, data: () => ({ ...orgStore }), get: (k: string) => getMockField(orgStore, k) };
    }
    if (path.startsWith("systemUsage/")) {
      return { exists: true, data: () => ({ ...globalStore }), get: (k: string) => getMockField(globalStore, k) };
    }
    if (path.startsWith("systemAuditLogs/")) {
      const docId = path.slice("systemAuditLogs/".length);
      const found = auditLogs.find((l) => l.auditKey === docId);
      return {
        exists: !!found,
        data: () => (found ? { ...found } : undefined),
        get: (k: string) => (found ? getMockField(found, k) : undefined)
      };
    }
    return { exists: false, data: () => undefined, get: () => undefined };
  };

  const writeDoc = (path: string, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
    if (path.startsWith("users/")) applyMockMerge(userStore, data);
    else if (path.startsWith("orgs/")) applyMockMerge(orgStore, data);
    else if (path.startsWith("systemUsage/")) applyMockMerge(globalStore, data);
    else if (path.startsWith("systemAuditLogs/")) {
      upsertAudit(path.slice("systemAuditLogs/".length), data, opts?.merge);
    }
  };

  const db = {
    doc: (path: string) => ({
      path,
      get: async () => readDoc(path),
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => writeDoc(path, data, opts)
    }),
    collection: (name: string) => ({
      where: () => ({ get: async () => ({ empty: true, docs: [] }) }),
      add: async (row: Record<string, unknown>) => {
        if (name === "aiUsage") aiUsageRows.push(row);
        return { id: `row-${aiUsageRows.length}` };
      },
      doc: (id?: string) => {
        const docId = id || `audit-${nextAuditSeq++}`;
        const docPath = `${name}/${docId}`;
        return {
          id: docId,
          path: docPath,
          get: async () => readDoc(docPath),
          set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => writeDoc(docPath, data, opts)
        };
      }
    }),
    runTransaction: async <R>(cb: (tx: unknown) => Promise<R>): Promise<R> => {
      const staged: Array<() => void> = [];
      const tx = {
        get: async (ref: { path: string }) => readDoc(ref.path),
        set: (ref: { path: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
          staged.push(() => writeDoc(ref.path, data, opts));
        }
      };
      const out = await cb(tx);
      for (const fn of staged) fn();
      return out;
    }
  } as unknown as Firestore;

  return { db, userStore, orgStore, globalStore, aiUsageRows };
}

const SAMPLE_CONTEXT: ModelContext = {
  org: {
    name: "Community Kitchen",
    goal: "Provide daily nutritious meals sustainably",
    orgType: "ngo",
    currency: "TWD"
  },
  timeStep: "1 months",
  horizon: "60 months",
  factors: [
    {
      id: "f_vol",
      name: "Active Volunteers",
      symbol: "activeVolunteers",
      formula: "delay(activeVolunteers, dt, 40) + newSignups - volunteerChurn",
      unit: "",
      group: "Capacity",
      influencers: []
    },
    {
      id: "f_churn",
      name: "Volunteer Churn",
      symbol: "volunteerChurn",
      formula: "activeVolunteers * 0.15",
      unit: "",
      group: "Capacity",
      influencers: ["f_vol"]
    },
    {
      id: "f_meals",
      name: "Monthly Meals Served",
      symbol: "monthlyMeals",
      formula: "activeVolunteers * 25",
      unit: "",
      group: "Impact",
      influencers: ["f_vol"]
    }
  ]
};

const SAMPLE_REFINED_REPLY: RefineTensionReply = {
  whatIs: "Coordinator overload slows volunteer onboarding, driving a 15% monthly volunteer churn.",
  whatCouldBe: "Consistent onboarding and peer mentoring keep volunteers engaged and expand monthly meals served.",
  coreTension: "Rising community meal demand collides with coordinator bottlenecks that erode volunteer retention.",
  coachingNote: "Notice how activeVolunteers is a stock with churn outflow; reducing churn compounds capacity.",
  suggestedLeveragePoints: [
    {
      factorSymbol: "volunteerChurn",
      factorName: "Volunteer Churn",
      roleInTension: "Outflow draining volunteer capacity",
      leverageRationale: "Lowering churn preserves existing trained capacity."
    },
    {
      factorSymbol: "activeVolunteers",
      factorName: "Active Volunteers",
      roleInTension: "Core capacity stock",
      leverageRationale: "Higher active volunteer stock directly scales monthlyMeals."
    }
  ]
};

const SAMPLE_CANDIDATES_REPLY: TensionActionCandidatesReply = {
  summary: "Two complementary initiatives targeting onboarding bottlenecks and retention feedback.",
  candidates: [
    {
      id: "peer-onboarding-pods",
      leveragePointSummary: "Reduce volunteerChurn by delegating onboarding to trained peer leads.",
      targetFactorSymbols: ["volunteerChurn", "activeVolunteers"],
      causalPath: "Peer onboarding -> volunteerChurn drops -> activeVolunteers stock grows -> monthlyMeals expands",
      proposal: {
        title: "Launch Peer-Led Volunteer Onboarding Pods",
        summary: "Train 8 experienced volunteers to run weekly 90-minute onboarding sessions.",
        estEffortHrs: 40,
        effortReasoning: "16h curriculum design + 24h lead coaching.",
        estSpending: 15000,
        spendingReasoning: "Printed guides and workshop refreshments.",
        currency: "TWD",
        impacts: [
          {
            factorSymbol: "volunteerChurn",
            factorName: "Volunteer Churn",
            operation: "-",
            operand: "2",
            durationType: "for_period",
            durationNumber: 12,
            durationUnit: "months",
            thenText: "Retains 2 additional volunteers per month",
            source: "Historical mentor cohort retention benchmark"
          }
        ],
        notes: "Start with two neighborhood hubs before scaling."
      }
    },
    {
      id: "shift-scheduling-automation",
      leveragePointSummary: "Expand activeVolunteers throughput with self-serve shift matching.",
      targetFactorSymbols: ["activeVolunteers"],
      causalPath: "Self-serve scheduling -> coordinator time freed -> activeVolunteers grows",
      proposal: {
        title: "Deploy Self-Serve Volunteer Shift Scheduling",
        summary: "Eliminate manual spreadsheet coordination for weekly kitchen shifts.",
        estEffortHrs: 60,
        effortReasoning: "Setup, migration, and volunteer orientation.",
        estSpending: 30000,
        spendingReasoning: "Annual SaaS tooling subscription.",
        currency: "TWD",
        impacts: [
          {
            factorSymbol: "activeVolunteers",
            factorName: "Active Volunteers",
            operation: "+",
            operand: "8",
            durationType: "forever",
            durationNumber: null,
            durationUnit: null,
            thenText: "Supports 8 additional active volunteers without extra coordinator load",
            source: "Coordinator time-motion audit"
          }
        ],
        notes: "Provide phone fallback for senior volunteers."
      }
    }
  ]
};

test("todo547: parseRefineTensionReply and parseTensionActionCandidatesReply parse valid and code-fenced JSON and reject invalid payloads", () => {
  assert.deepEqual(parseRefineTensionReply(JSON.stringify(SAMPLE_REFINED_REPLY)), SAMPLE_REFINED_REPLY);
  assert.deepEqual(
    parseRefineTensionReply("```json\n" + JSON.stringify(SAMPLE_REFINED_REPLY) + "\n```"),
    SAMPLE_REFINED_REPLY
  );
  assert.throws(() => parseRefineTensionReply("not json"), ProviderReplyError);
  assert.throws(
    () => parseRefineTensionReply(JSON.stringify({ ...SAMPLE_REFINED_REPLY, whatIs: 123 })),
    ProviderReplyError
  );

  assert.deepEqual(
    parseTensionActionCandidatesReply(JSON.stringify(SAMPLE_CANDIDATES_REPLY)),
    SAMPLE_CANDIDATES_REPLY
  );
  assert.deepEqual(
    parseTensionActionCandidatesReply("```json\n" + JSON.stringify(SAMPLE_CANDIDATES_REPLY) + "\n```"),
    SAMPLE_CANDIDATES_REPLY
  );
  assert.throws(
    () => parseTensionActionCandidatesReply(JSON.stringify({ summary: "ok", candidates: "invalid" })),
    ProviderReplyError
  );
});

test("todo547: tension prompts contain no per-request dates and include model + tension context", () => {
  assert.doesNotMatch(TENSION_REFINE_SYSTEM_PROMPT, /\d{4}-\d{2}-\d{2}/);
  assert.doesNotMatch(TENSION_ACTIONS_SYSTEM_PROMPT, /\d{4}-\d{2}-\d{2}/);

  const refinePrompt = refineTensionUserPrompt(SAMPLE_CONTEXT, "Volunteers burn out during onboarding");
  assert.match(refinePrompt, /activeVolunteers/);
  assert.match(refinePrompt, /Volunteers burn out during onboarding/);

  const candidatesPrompt = tensionActionCandidatesUserPrompt(SAMPLE_CONTEXT, {
    whatIs: "High coordinator load",
    whatCouldBe: "Smooth volunteer onboarding",
    coreTension: "Demand outpaces onboarding capacity",
    targetLeverageSymbols: ["volunteerChurn"]
  });
  assert.match(candidatesPrompt, /High coordinator load/);
  assert.match(candidatesPrompt, /Smooth volunteer onboarding/);
  assert.match(candidatesPrompt, /Prioritized Leverage Factors: volunteerChurn/);

  const legacyDraftPrompt = actionDraftUserPrompt(SAMPLE_CONTEXT, "Hire coordinator");
  assert.match(legacyDraftPrompt, /Hire coordinator/);
  assert.doesNotMatch(legacyDraftPrompt, /Confirmed Tension Context/);

  const enrichedDraftPrompt = actionDraftUserPrompt(SAMPLE_CONTEXT, "Hire coordinator", {
    whatIs: "Coordinator load high",
    whatCouldBe: "Balanced load",
    coreTension: "Capacity gap"
  });
  assert.match(enrichedDraftPrompt, /Confirmed Tension Context/);
  assert.match(enrichedDraftPrompt, /Core Tension: Capacity gap/);
});

test("todo547: sanitizeRefineTensionReply and sanitizeTensionActionCandidatesReply filter invalid symbols and enforce bounds", () => {
  const validSymbols = new Set(["activeVolunteers", "volunteerChurn", "monthlyMeals"]);

  const dirtyRefined: RefineTensionReply = {
    ...SAMPLE_REFINED_REPLY,
    whatIs: "  Current reality  ",
    suggestedLeveragePoints: [
      ...SAMPLE_REFINED_REPLY.suggestedLeveragePoints,
      ...SAMPLE_REFINED_REPLY.suggestedLeveragePoints, // duplicates
      {
        factorSymbol: "hallucinatedSymbol",
        factorName: "Ghost",
        roleInTension: "none",
        leverageRationale: "none"
      },
      {
        factorSymbol: "monthlyMeals",
        factorName: "Monthly Meals Served",
        roleInTension: "Outcome",
        leverageRationale: "Measures meal output."
      }
    ]
  };
  const cleanRefined = sanitizeRefineTensionReply(dirtyRefined, validSymbols);
  assert.equal(cleanRefined.whatIs, "Current reality");
  assert.deepEqual(
    cleanRefined.suggestedLeveragePoints.map((p) => p.factorSymbol),
    ["volunteerChurn", "activeVolunteers", "monthlyMeals"]
  );

  const dirtyCandidates: TensionActionCandidatesReply = {
    summary: "  Overview  ",
    candidates: [
      {
        ...SAMPLE_CANDIDATES_REPLY.candidates[0],
        id: "",
        targetFactorSymbols: ["volunteerChurn", "fakeFactor", "volunteerChurn"],
        proposal: {
          ...SAMPLE_CANDIDATES_REPLY.candidates[0].proposal,
          impacts: [
            ...SAMPLE_CANDIDATES_REPLY.candidates[0].proposal.impacts,
            {
              factorSymbol: "fakeFactor",
              factorName: "Fake",
              operation: "+",
              operand: "10",
              durationType: "forever",
              durationNumber: null,
              durationUnit: null,
              thenText: "none",
              source: "none"
            }
          ]
        }
      },
      SAMPLE_CANDIDATES_REPLY.candidates[1],
      { ...SAMPLE_CANDIDATES_REPLY.candidates[0], id: "third" },
      { ...SAMPLE_CANDIDATES_REPLY.candidates[1], id: "fourth-should-be-dropped" }
    ]
  };

  const cleanCandidates = sanitizeTensionActionCandidatesReply(dirtyCandidates, validSymbols);
  assert.equal(cleanCandidates.summary, "Overview");
  assert.equal(cleanCandidates.candidates.length, 3);
  assert.equal(cleanCandidates.candidates[0].id, "candidate-1");
  assert.deepEqual(cleanCandidates.candidates[0].targetFactorSymbols, ["volunteerChurn"]);
  assert.equal(cleanCandidates.candidates[0].proposal.impacts.length, 1);
});

test("todo547: refineTensionWithCreditProtection meters usage, supports BYO, and refunds on provider errors", async () => {
  const usage = { inputTokens: 10000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const expectedWeight = Math.round((computeUsageCostUsd(usage) / DEFAULT_AI_UNIT_COST_USD) * 100) / 100;

  // 1. System fallback success debits exact token weight and records aiUsage row
  const m1 = createMockCreditDb();
  const res1 = await refineTensionWithCreditProtection({
    db: m1.db,
    uid: "u1",
    orgId: "o1",
    auth: { token: { email_verified: true } },
    useSystemFallback: true,
    creditOptions: { yearMonth: "2026-12", globalMonthlyCeiling: 5000, orgMonthlyCeiling: 50 },
    userPrompt: "prompt",
    validSymbols: new Set(["volunteerChurn", "activeVolunteers"]),
    month: "2026-12",
    adapter: {
      refineTension: async () => ({ reply: SAMPLE_REFINED_REPLY, usage })
    }
  });
  assert.equal(res1.refined.coreTension, SAMPLE_REFINED_REPLY.coreTension);
  assert.ok(Math.abs(Number(m1.userStore.aiCreditsUsed) - expectedWeight) < 1e-9);
  assert.equal(m1.aiUsageRows.length, 1);
  assert.equal(m1.aiUsageRows[0].entryPoint, "question round");

  // 2. Provider error translates to HttpsError("unavailable") and refunds credit
  const m2 = createMockCreditDb();
  await assert.rejects(
    () =>
      refineTensionWithCreditProtection({
        db: m2.db,
        uid: "u1",
        orgId: "o1",
        auth: { token: { email_verified: true } },
        useSystemFallback: true,
        creditOptions: { yearMonth: "2026-12", globalMonthlyCeiling: 5000, orgMonthlyCeiling: 50 },
        userPrompt: "prompt",
        adapter: {
          refineTension: async () => {
            throw new ProviderReplyError("Refused by provider", "refusal");
          }
        }
      }),
    (err: unknown) => {
      const e = err as { code?: string; details?: { reason?: string } };
      return e.code === "unavailable" && e.details?.reason === "refusal";
    }
  );
  assert.equal(m2.userStore.aiCreditsUsed, 0);

  // 3. BYO provider skips system credit debit
  const m3 = createMockCreditDb();
  const res3 = await refineTensionWithCreditProtection({
    db: m3.db,
    uid: "u1",
    orgId: "o1",
    auth: { token: { email_verified: true } },
    useSystemFallback: false,
    userPrompt: "prompt",
    validSymbols: new Set(["volunteerChurn", "activeVolunteers"]),
    adapter: {
      refineTension: async () => ({ reply: SAMPLE_REFINED_REPLY, usage })
    }
  });
  assert.equal(res3.allowance, null);
  assert.equal(m3.userStore.aiCreditsUsed, 0);
});

test("todo547: proposeTensionActionsWithCreditProtection meters usage, sanitizes symbols, and refunds on failure", async () => {
  const usage = { inputTokens: 12000, outputTokens: 2000, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const expectedWeight = Math.round((computeUsageCostUsd(usage) / DEFAULT_AI_UNIT_COST_USD) * 100) / 100;

  const m1 = createMockCreditDb();
  const res1 = await proposeTensionActionsWithCreditProtection({
    db: m1.db,
    uid: "u1",
    orgId: "o1",
    auth: { token: { email_verified: true } },
    useSystemFallback: true,
    creditOptions: { yearMonth: "2026-12", globalMonthlyCeiling: 5000, orgMonthlyCeiling: 50 },
    userPrompt: "prompt",
    validSymbols: new Set(["volunteerChurn", "activeVolunteers"]),
    month: "2026-12",
    adapter: {
      proposeTensionActions: async () => ({ reply: SAMPLE_CANDIDATES_REPLY, usage })
    }
  });

  assert.equal(res1.candidates.length, 2);
  assert.ok(Math.abs(Number(m1.userStore.aiCreditsUsed) - expectedWeight) < 1e-9);
  assert.equal(m1.aiUsageRows.length, 1);
  assert.equal(m1.aiUsageRows[0].entryPoint, "action draft");

  const m2 = createMockCreditDb();
  await assert.rejects(
    () =>
      proposeTensionActionsWithCreditProtection({
        db: m2.db,
        uid: "u1",
        orgId: "o1",
        auth: { token: { email_verified: true } },
        useSystemFallback: true,
        creditOptions: { yearMonth: "2026-12", globalMonthlyCeiling: 5000, orgMonthlyCeiling: 50 },
        userPrompt: "prompt",
        adapter: {
          proposeTensionActions: async () => {
            throw new ProviderReplyError("Bad JSON", "invalid-reply");
          }
        }
      }),
    (err: unknown) => {
      const e = err as { code?: string; details?: { reason?: string } };
      return e.code === "unavailable" && e.details?.reason === "invalid-reply";
    }
  );
  assert.equal(m2.userStore.aiCreditsUsed, 0);
});

test("todo547: aiTensionCoach feature flag defaults to enabled and respects disabled override", () => {
  resetFeatureFlags();
  assert.equal(isFeatureEnabled("aiTensionCoach", { orgId: "org-1", userId: "u-1" }), true);
  initFeatureFlags({ flags: { aiTensionCoach: { enabled: false } } });
  assert.equal(isFeatureEnabled("aiTensionCoach", { orgId: "org-1", userId: "u-1" }), false);
  resetFeatureFlags();
});

test("todo551: resolveAuthorizedModelAndProvider enforces capability matrix and cross-tenant org match", async () => {
  const docs: Record<string, Record<string, unknown>> = {
    "orgs/org-a": {
      name: "Org A",
      users: ["admin-a", "editor-a", "prop-a", "exec-a", "view-a"],
      superAdmins: ["admin-a"],
      roles: {
        "admin-a": "admin",
        "editor-a": "editor",
        "prop-a": "proposer",
        "exec-a": "executor",
        "view-a": "viewer"
      }
    },
    "orgs/org-b": {
      name: "Org B",
      users: ["admin-b"],
      superAdmins: ["admin-b"],
      roles: { "admin-b": "admin" }
    },
    "models/model-a": {
      orgId: "org-a",
      editors: { users: ["admin-a", "editor-a"] },
      viewers: { org: ["org-a"] }
    },
    "models/model-b": {
      orgId: "org-b",
      editors: { users: ["admin-b"] },
      viewers: { org: ["org-b"] }
    }
  };
  const mockDb = {
    doc: (p: string) => ({
      get: async () => {
        const d = docs[p];
        return {
          exists: Boolean(d),
          data: () => (d ? { ...d } : undefined),
          get: (field: string) => (d ? getMockField(d, field) : undefined)
        };
      }
    })
  } as unknown as Firestore;

  const prevSysKey = process.env.SYSTEM_AI_PROVIDER_KEY;
  delete process.env.SYSTEM_AI_PROVIDER_KEY;
  try {
    // Authorized roles pass the RBAC + tenant gate and reach provider lookup ("no-provider")
    for (const [uid, cap] of [
      ["admin-a", "proposeActions"],
      ["editor-a", "proposeActions"],
      ["prop-a", "proposeActions"],
      ["admin-a", "editTensions"],
      ["editor-a", "editTensions"]
    ] as const) {
      await assert.rejects(
        () =>
          resolveAuthorizedModelAndProvider({
            db: mockDb,
            uid,
            orgId: "org-a",
            modelId: "model-a",
            permissionDeniedMessage: "Denied",
            requiredCapability: cap
          }),
        (err: unknown) => (err as { code?: string }).code === "failed-precondition"
      );
    }

    // Unauthorized roles are rejected with permission-denied before touching provider
    for (const [uid, cap] of [
      ["exec-a", "proposeActions"],
      ["view-a", "proposeActions"],
      ["stranger", "proposeActions"],
      ["prop-a", "editTensions"],
      ["exec-a", "editTensions"],
      ["view-a", "editTensions"]
    ] as const) {
      await assert.rejects(
        () =>
          resolveAuthorizedModelAndProvider({
            db: mockDb,
            uid,
            orgId: "org-a",
            modelId: "model-a",
            permissionDeniedMessage: "Denied",
            requiredCapability: cap
          }),
        (err: unknown) => (err as { code?: string }).code === "permission-denied"
      );
    }

    // Cross-tenant model mismatch: admin of org-a cannot invoke AI on org-b's model
    await assert.rejects(
      () =>
        resolveAuthorizedModelAndProvider({
          db: mockDb,
          uid: "admin-a",
          orgId: "org-a",
          modelId: "model-b",
          permissionDeniedMessage: "Denied",
          requiredCapability: "proposeActions"
        }),
      (err: unknown) => (err as { code?: string }).code === "permission-denied"
    );
  } finally {
    if (prevSysKey !== undefined) process.env.SYSTEM_AI_PROVIDER_KEY = prevSysKey;
  }
});
