// "Draft my model": one turn of the conversation with the organization's AI
// provider. The browser sends only the new text; the conversation is kept
// here, in models/{modelId}/aiDrafts/{draftId}, so the AI's earlier turns
// can't be rewritten. Nothing is written to the model: the browser shows the
// draft, test-calculates it and writes it only when the person accepts.

import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore, FieldValue, Timestamp, Firestore } from "firebase-admin/firestore";
import { aiKeyEncryptionKey, systemAiProviderKey } from "./keyBox";
import { loadProvider, consumeByoCall } from "./aiSettings";
import {
  getSystemAiProvider,
  withAiCreditProtection,
  AllowanceResult,
  ConsumeAiCreditOptions,
  getCurrentYearMonth
} from "./starterAllowance";
import { adapterFor, ProviderReplyError, Turn, Usage } from "./providers";
import { SYSTEM_PROMPT, contextText, repairText, ModelContext } from "./prompt";
import { DraftReply } from "./schema";
import { recordAiUsageRow, computeChargeWeight, AiEntryPoint } from "./usageMetering";
import {
  lintAndRepairDraft,
  detectAndRepairSelfReference,
  extractFormulaSymbols,
  ExistingFactorLike,
  DraftLintResult
} from "./draftLinter";
import { isFeatureEnabled } from "../utils/featureFlags";
import { logger, withCorrelation } from "../utils/logger";
import { hasOrgCapability, resolveOrgRole } from "../rbac";
import { OrgCreditStore } from "../billing/creditLedger";
import { DeductionHookOutcome } from "../billing/creditHooks";

export {
  lintAndRepairDraft,
  detectAndRepairSelfReference,
  extractFormulaSymbols
};
export type { ExistingFactorLike, DraftLintResult };

const MAX_TEXT = 8000;
const MAX_REQUESTS_PER_DRAFT = 6;
const KEEP_DAYS = 30;

interface Session {
  orgId: string;
  createdBy: string;
  turns: Turn[];
  questionRounds: number;
  requestCount: number;
}

async function modelContext(orgId: string, modelId: string): Promise<ModelContext> {
  const db = getFirestore();
  const [org, model, nodes] = await Promise.all([
    db.doc(`orgs/${orgId}`).get(),
    db.doc(`models/${modelId}`).get(),
    db.collection(`models/${modelId}/nodes`).get()
  ]);
  const params = model.get("simulationParams") || {};
  const groupOf = new Map<string, string>();
  for (const group of (model.get("nodeGroups") || []) as { name?: string; nodeIds?: string[] }[]) {
    for (const id of group.nodeIds || []) groupOf.set(id, group.name || "");
  }
  return {
    org: {
      name: org.get("name") || "",
      goal: org.get("goal") || "",
      orgType: org.get("orgType") || "",
      currency: org.get("currency") || "USD"
    },
    timeStep: `${params.timeStepNumber || 1} ${params.timeStepUnit || "months"}`,
    horizon: `${params.finalTimeNumber || params.numTimeSteps || 120} ${params.finalTimeUnit || params.timeStepUnit || "months"}`,
    factors: nodes.docs.map((d) => ({
      id: d.id,
      name: d.get("name") || "",
      symbol: d.get("symbol") || "",
      formula: d.get("symbolFormula") || "0",
      unit: d.get("unit") || "",
      group: groupOf.get(d.id) || "",
      influencers: Array.isArray(d.get("influencers")) ? (d.get("influencers") as string[]) : [],
      class: (d.get("class") as string) || ""
    }))
  };
}

/** Which metered operation a draft turn is: a repair, a question round, or a model draft. */
function draftEntryPoint(
  params: { entryPoint?: AiEntryPoint; repair?: boolean },
  reply: DraftReply
): AiEntryPoint {
  if (params.repair) return "parser repair";
  return params.entryPoint || (reply.kind === "questions" ? "question round" : "model draft");
}

export async function draftModelWithCreditProtection(params: {
  db: Firestore;
  uid: string;
  orgId: string;
  auth: { token?: { email_verified?: boolean } };
  useSystemFallback: boolean;
  creditOptions?: ConsumeAiCreditOptions;
  turns: Turn[];
  mustDraft: boolean;
  adapter: {
    draft: (req: {
      system: string;
      turns: Turn[];
      kindHint: "draft" | "questions-or-draft";
    }) => Promise<{ reply: DraftReply; usage: Usage }>;
  };
  entryPoint?: AiEntryPoint;
  // True when this turn repairs a draft our own parser/test-calculation rejected. That costs the customer
  // nothing (todo356); the usage row is still recorded as our cost.
  repair?: boolean;
  recordUsage?: boolean;
  month?: string;
  existingFactors?: ExistingFactorLike[];
  orgCurrency?: string;
  creditStore?: OrgCreditStore;
  requireInitializedWallet?: boolean;
  executionKey?: string;
}): Promise<{
  reply: DraftReply;
  usage: Usage;
  requests: number;
  allowance: AllowanceResult | null;
  walletDeduction?: DeductionHookOutcome;
  lintResult?: DraftLintResult;
}> {
  const { result, allowance, walletDeduction } = await withAiCreditProtection(
    params.db,
    params.uid,
    params.orgId,
    params.auth,
    params.useSystemFallback,
    async () => {
      const usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      let reply: DraftReply | undefined;
      let requests = 0;
      // One retry when the reply doesn't match the format.
      for (let attempt = 0; attempt < 2 && !reply; attempt++) {
        requests++;
        try {
          const draftResult = await params.adapter.draft({
            system: SYSTEM_PROMPT,
            turns: params.turns,
            kindHint: params.mustDraft ? "draft" : "questions-or-draft"
          });
          for (const k of Object.keys(usage) as (keyof Usage)[]) usage[k] += draftResult.usage[k];
          reply = draftResult.reply;
        } catch (error) {
          if (error instanceof ProviderReplyError) {
            if (error.reason == "invalid-reply" && attempt == 0) continue;
            throw new HttpsError("failed-precondition", error.message, { reason: error.reason });
          }
          throw error;
        }
      }
      if (!reply) throw new HttpsError("internal", "No reply.");
      return { reply, usage, requests };
    },
    {
      ...(params.creditOptions ? { creditOptions: params.creditOptions } : {}),
      // Hold the largest weight while the provider works, then settle to what the request measured. Only the
      // reply that was accepted is charged: the retry our own parser forces is not.
      reserveEntryPoint: "model draft",
      operationType: params.repair ? "parserRepair" : "draftModel",
      ...(params.creditStore ? { creditStore: params.creditStore } : {}),
      ...(params.requireInitializedWallet !== undefined
        ? { requireInitializedWallet: params.requireInitializedWallet }
        : {}),
      ...(params.executionKey ? { executionKey: params.executionKey } : {}),
      settle: (r) => computeChargeWeight(draftEntryPoint(params, r.reply), r.usage, 1)
    }
  );

  if (params.recordUsage) {
    const ep = draftEntryPoint(params, result.reply);
    await recordAiUsageRow(params.db, {
      entryPoint: ep,
      orgId: params.orgId,
      month: params.month || getCurrentYearMonth(),
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      cacheReadTokens: result.usage.cacheReadTokens,
      cacheWriteTokens: result.usage.cacheWriteTokens,
      calls: result.requests
    });
  }

  let finalReply = result.reply;
  let lintResult: DraftLintResult | undefined;
  if (
    finalReply.kind === "draft" &&
    Array.isArray(params.existingFactors) &&
    isFeatureEnabled("aiDraftLinter", { orgId: params.orgId, userId: params.uid }, true)
  ) {
    lintResult = lintAndRepairDraft(finalReply, params.existingFactors, {
      orgCurrency: params.orgCurrency,
      autoRepair: true
    });
    finalReply = lintResult.draft;
    if (lintResult.repaired || lintResult.issues.length > 0) {
      logger.info("AI draft linted and repaired before returning to user", {
        action: "draftModel.lint",
        orgId: params.orgId,
        userId: params.uid,
        repaired: lintResult.repaired,
        issueCount: lintResult.issues.length,
        repairCount: lintResult.repairs.length,
        repairCodes: lintResult.repairs.map((r) => r.code)
      });
    }
  }

  return {
    ...result,
    reply: finalReply,
    allowance,
    ...(walletDeduction ? { walletDeduction } : {}),
    ...(lintResult ? { lintResult } : {})
  };
}

export const draftModel = onCall(
  { secrets: [aiKeyEncryptionKey, systemAiProviderKey], timeoutSeconds: 300, memory: "512MiB" },
  withCorrelation("draftModel", async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "Please sign in.");
    const uid = request.auth.uid;
    const { orgId, modelId, draftId } = request.data || {};
    if (typeof orgId != "string" || typeof modelId != "string" || !orgId || !modelId) {
      throw new HttpsError("invalid-argument", "orgId and modelId are required.");
    }
    const text = typeof request.data?.text == "string" ? request.data.text.trim() : "";
    const errors: string[] = Array.isArray(request.data?.errors)
      ? request.data.errors.filter((e: unknown) => typeof e == "string").slice(0, 20)
      : [];
    const draftNow = request.data?.draftNow === true;
    if (text.length > MAX_TEXT || errors.join("").length > MAX_TEXT) {
      throw new HttpsError("invalid-argument", "That text is too long.");
    }
    if (!text && !errors.length && !draftNow) {
      throw new HttpsError("invalid-argument", "Please describe your organization.");
    }

    const db = getFirestore();
    const [model, orgDoc] = await Promise.all([
      db.doc(`models/${modelId}`).get(),
      db.doc(`orgs/${orgId}`).get()
    ]);
    if (!model.exists) throw new HttpsError("not-found", "Model not found.");
    const editors: string[] = model.get("editors.users") || [];
    const viewerOrgs: string[] = model.get("viewers.org") || [];
    const modelOrgId = model.get("orgId");
    const isOrgMatch = modelOrgId === orgId || modelId === orgId || viewerOrgs.includes(orgId);
    const orgData = orgDoc.exists ? orgDoc.data() : null;
    const orgRole = resolveOrgRole(orgData, uid);
    const allowedByOrg = orgRole !== null ? hasOrgCapability(orgData, uid, "editModels") : true;
    if (!editors.includes(uid) || !isOrgMatch || !allowedByOrg) {
      throw new HttpsError("permission-denied", "Only the model's editors can draft it.");
    }

    // Load or start the conversation before resolving/consuming any credit so
    // expired drafts or request-cap errors fail fast with zero credit burn.
    const sessionRef = draftId
      ? db.doc(`models/${modelId}/aiDrafts/${String(draftId)}`)
      : db.collection(`models/${modelId}/aiDrafts`).doc();
    let session: Session;
    if (draftId) {
      const snapshot = await sessionRef.get();
      if (!snapshot.exists || snapshot.get("createdBy") != uid) {
        throw new HttpsError("not-found", "This draft has expired. Please start again.");
      }
      session = snapshot.data() as Session;
    } else {
      session = { orgId, createdBy: uid, turns: [], questionRounds: 0, requestCount: 0 };
    }
    if (session.requestCount >= MAX_REQUESTS_PER_DRAFT) {
      throw new HttpsError(
        "resource-exhausted",
        "This draft has reached its limit of AI requests. Please start a new draft."
      );
    }

    let provider = await loadProvider(orgId);
    const useSystemFallback = !provider;
    if (provider) await consumeByoCall(orgId, getCurrentYearMonth());
    if (!provider) {
      provider = getSystemAiProvider();
      if (!provider) {
        throw new HttpsError(
          "failed-precondition",
          "This organization hasn't connected an AI provider and no system AI fallback is configured.",
          { reason: "no-provider", degraded: true }
        );
      }
    }

    // The new user turn. The organization and model go into the first one,
    // after the cached instructions.
    let loadedContext: ModelContext | null = null;
    let userText: string;
    if (!session.turns.length) {
      loadedContext = await modelContext(orgId, modelId);
      userText = `${contextText(loadedContext)}\n\n# What the user wrote\n${text}`;
    } else if (errors.length) {
      userText = repairText(errors);
    } else if (draftNow) {
      userText =
        (text ? text + "\n\n" : "") +
        "Please draft the model now, making reasonable assumptions for anything still open.";
    } else {
      userText = text;
    }
    const turns: Turn[] = [...session.turns, { role: "user", text: userText }];
    const mustDraft = errors.length > 0 || draftNow || session.questionRounds >= 2;

    const adapter = adapterFor(provider.settings, provider.apiKey);
    const { reply: rawReply, usage, requests, allowance } = await draftModelWithCreditProtection({
      db,
      uid,
      orgId,
      auth: request.auth,
      useSystemFallback,
      turns,
      mustDraft,
      adapter,
      repair: errors.length > 0
    });

    // Run deterministic AST linter & auto-repair before persisting or returning a draft.
    let reply = rawReply;
    let lintReport: { repaired: boolean; issues: DraftLintResult["issues"]; repairs: DraftLintResult["repairs"] } | undefined;
    if (reply.kind === "draft" && isFeatureEnabled("aiDraftLinter", { orgId, userId: uid }, true)) {
      const context = loadedContext || (await modelContext(orgId, modelId));
      const lintResult = lintAndRepairDraft(reply, context.factors, {
        orgCurrency: context.org.currency,
        autoRepair: true
      });
      reply = lintResult.draft;
      lintReport = {
        repaired: lintResult.repaired,
        issues: lintResult.issues,
        repairs: lintResult.repairs
      };
      if (lintResult.repaired || lintResult.issues.length > 0) {
        logger.info("AI draft linted and repaired", {
          action: "draftModel.lint",
          orgId,
          userId: uid,
          draftId: sessionRef.id,
          repaired: lintResult.repaired,
          issueCount: lintResult.issues.length,
          repairCount: lintResult.repairs.length,
          repairCodes: lintResult.repairs.map((r) => r.code)
        });
      }
    }

    // Record usage row for metering: parser repair, question round, or model draft
    const entryPoint: AiEntryPoint =
      errors.length > 0
        ? "parser repair"
        : reply.kind === "questions"
          ? "question round"
          : "model draft";

    await recordAiUsageRow(db, {
      entryPoint,
      orgId,
      month: getCurrentYearMonth(),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      calls: requests
    });

    await sessionRef.set(
      {
        orgId,
        createdBy: uid,
        turns: [...turns, { role: "assistant", text: JSON.stringify(reply) }],
        questionRounds: session.questionRounds + (reply.kind == "questions" ? 1 : 0),
        requestCount: session.requestCount + requests,
        provider: provider.settings.provider,
        model: provider.settings.model,
        usage: {
          inputTokens: FieldValue.increment(usage.inputTokens),
          outputTokens: FieldValue.increment(usage.outputTokens),
          cacheReadTokens: FieldValue.increment(usage.cacheReadTokens),
          cacheWriteTokens: FieldValue.increment(usage.cacheWriteTokens)
        },
        updateTime: FieldValue.serverTimestamp(),
        // Removed by a Firestore TTL policy on aiDrafts.expireAt.
        expireAt: Timestamp.fromMillis(Date.now() + KEEP_DAYS * 24 * 3600 * 1000),
        ...(session.turns.length ? {} : { createTime: FieldValue.serverTimestamp() })
      },
      { merge: true }
    );

    return { draftId: sessionRef.id, reply, allowance, ...(lintReport ? { lintReport } : {}) };
  })
);
