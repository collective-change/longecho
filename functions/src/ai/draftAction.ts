// "Idea to complete action": turns a short idea description into a complete
// action proposal with effort hours, spending, and factor impacts.
// Also powers tension-to-action candidate drafting linked to causal graph leverage points.
// Relayed through Cloud Function so the organization's encrypted AI key is kept safe.

import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore, Firestore } from "firebase-admin/firestore";
import { aiKeyEncryptionKey, systemAiProviderKey } from "./keyBox";
import { loadProvider, consumeByoCall } from "./aiSettings";
import {
  getSystemAiProvider,
  withAiCreditProtection,
  AllowanceResult,
  ConsumeAiCreditOptions,
  getCurrentYearMonth
} from "./starterAllowance";
import { adapterFor, ProviderReplyError, ProviderSettings, Turn, Usage } from "./providers";
import {
  ACTION_DRAFT_SYSTEM_PROMPT,
  TENSION_ACTIONS_SYSTEM_PROMPT,
  actionDraftUserPrompt,
  tensionActionCandidatesUserPrompt,
  ConfirmedTensionInput,
  ModelContext
} from "./prompt";
import { DraftActionReply, TensionActionCandidate, TensionActionCandidatesReply } from "./schema";
import { recordAiUsageRow, computeChargeWeight } from "./usageMetering";
import { guardCallable } from "../idempotency";
import { isFeatureEnabled } from "../utils/featureFlags";
import { logger, withCorrelation } from "../utils/logger";
import { hasOrgCapability, OrgCapability, resolveOrgRole } from "../rbac";
import { OrgCreditStore } from "../billing/creditLedger";
import { DeductionHookOutcome } from "../billing/creditHooks";

const MAX_IDEA_LENGTH = 4000;
const MAX_TENSION_FIELD_LENGTH = 4000;
const MAX_ACTION_CANDIDATES = 3;

export async function getModelContext(orgId: string, modelId: string): Promise<ModelContext> {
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

/** Shared authorization and provider resolution for model-scoped AI callables. */
export async function resolveAuthorizedModelAndProvider(params: {
  db: Firestore;
  uid: string;
  orgId: string;
  modelId: string;
  permissionDeniedMessage: string;
  requiredCapability?: OrgCapability;
}): Promise<{ provider: { settings: ProviderSettings; apiKey: string }; useSystemFallback: boolean }> {
  const [modelDoc, orgDoc, memberDoc] = await Promise.all([
    params.db.doc(`models/${params.modelId}`).get(),
    params.db.doc(`orgs/${params.orgId}`).get(),
    params.db.doc(`orgs/${params.orgId}/members/${params.uid}`).get()
  ]);

  if (!modelDoc.exists) {
    throw new HttpsError("not-found", "Model not found.");
  }

  const editors: string[] = modelDoc.get("editors.users") || [];
  const viewerOrgsRaw = modelDoc.get("viewers.org");
  const viewerOrgs: string[] = Array.isArray(viewerOrgsRaw)
    ? viewerOrgsRaw.filter((v): v is string => typeof v === "string")
    : typeof viewerOrgsRaw === "string"
      ? [viewerOrgsRaw]
      : [];
  const modelOrgId = modelDoc.get("orgId");
  const isOrgMatch =
    modelOrgId === params.orgId ||
    params.modelId === params.orgId ||
    viewerOrgs.includes(params.orgId);

  const orgData = orgDoc.exists ? orgDoc.data() : null;
  const orgRole = resolveOrgRole(orgData, params.uid);
  const capability: OrgCapability = params.requiredCapability ?? "proposeActions";
  const allowedByOrg = hasOrgCapability(orgData, params.uid, capability);
  const isExternalEditor = orgRole === null && !memberDoc.exists && editors.includes(params.uid);

  if (!isOrgMatch || (!allowedByOrg && !isExternalEditor)) {
    throw new HttpsError("permission-denied", params.permissionDeniedMessage);
  }

  let provider = await loadProvider(params.orgId, params.db);
  const useSystemFallback = !provider;
  if (provider) await consumeByoCall(params.orgId, getCurrentYearMonth(), params.db);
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

  return { provider, useSystemFallback };
}

function normalizeOptionalTensionContext(raw: unknown): ConfirmedTensionInput | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const whatIs = typeof obj.whatIs === "string" ? obj.whatIs.trim().slice(0, MAX_TENSION_FIELD_LENGTH) : "";
  const whatCouldBe =
    typeof obj.whatCouldBe === "string" ? obj.whatCouldBe.trim().slice(0, MAX_TENSION_FIELD_LENGTH) : "";
  const coreTension =
    typeof obj.coreTension === "string" ? obj.coreTension.trim().slice(0, MAX_TENSION_FIELD_LENGTH) : "";
  if (!whatIs && !whatCouldBe && !coreTension) return undefined;
  const targetLeverageSymbols = Array.isArray(obj.targetLeverageSymbols)
    ? obj.targetLeverageSymbols
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .map((s) => s.trim())
        .slice(0, 10)
    : undefined;
  return { whatIs, whatCouldBe, coreTension, targetLeverageSymbols };
}

/**
 * Strips hallucinated factor symbols and enforces candidate cardinality bounds.
 */
export function sanitizeTensionActionCandidatesReply(
  reply: TensionActionCandidatesReply,
  validSymbols: Set<string>
): TensionActionCandidatesReply {
  const candidates: TensionActionCandidate[] = (reply.candidates || [])
    .slice(0, MAX_ACTION_CANDIDATES)
    .map((candidate, idx) => {
      const rawTargets = Array.isArray(candidate.targetFactorSymbols) ? candidate.targetFactorSymbols : [];
      const seenTargets = new Set<string>();
      const targetFactorSymbols: string[] = [];
      for (const sym of rawTargets) {
        const trimmed = (sym || "").trim();
        if (!trimmed || seenTargets.has(trimmed)) continue;
        if (validSymbols.size > 0 && !validSymbols.has(trimmed)) continue;
        seenTargets.add(trimmed);
        targetFactorSymbols.push(trimmed);
      }

      const rawImpacts = Array.isArray(candidate.proposal?.impacts) ? candidate.proposal.impacts : [];
      const impacts =
        validSymbols.size > 0
          ? rawImpacts.filter((imp) => imp.factorSymbol && validSymbols.has(imp.factorSymbol.trim()))
          : rawImpacts;

      return {
        id: (candidate.id || "").trim() || `candidate-${idx + 1}`,
        leveragePointSummary: (candidate.leveragePointSummary || "").trim(),
        targetFactorSymbols,
        causalPath: (candidate.causalPath || "").trim(),
        proposal: {
          ...candidate.proposal,
          title: (candidate.proposal?.title || "").trim(),
          summary: (candidate.proposal?.summary || "").trim(),
          impacts
        }
      };
    });

  return {
    summary: (reply.summary || "").trim(),
    candidates
  };
}

export async function draftActionWithCreditProtection(params: {
  db: Firestore;
  uid: string;
  orgId: string;
  auth: { token?: { email_verified?: boolean } };
  useSystemFallback: boolean;
  creditOptions?: ConsumeAiCreditOptions;
  userPrompt: string;
  adapter: {
    draftAction: (req: { system: string; turns: Turn[] }) => Promise<{
      reply: DraftActionReply;
      usage: Usage;
    }>;
  };
  recordUsage?: boolean;
  month?: string;
  creditStore?: OrgCreditStore;
  requireInitializedWallet?: boolean;
  executionKey?: string;
}): Promise<{
  proposal: DraftActionReply;
  usage: Usage;
  allowance: AllowanceResult | null;
  walletDeduction?: DeductionHookOutcome;
}> {
  const { result, allowance, walletDeduction } = await withAiCreditProtection(
    params.db,
    params.uid,
    params.orgId,
    params.auth,
    params.useSystemFallback,
    async () => {
      try {
        return await params.adapter.draftAction({
          system: ACTION_DRAFT_SYSTEM_PROMPT,
          turns: [{ role: "user", text: params.userPrompt }]
        });
      } catch (error) {
        if (error instanceof ProviderReplyError) {
          throw new HttpsError("unavailable", error.message, { reason: error.reason });
        }
        throw error;
      }
    },
    {
      ...(params.creditOptions ? { creditOptions: params.creditOptions } : {}),
      reserveEntryPoint: "action draft",
      operationType: "draftAction",
      ...(params.creditStore ? { creditStore: params.creditStore } : {}),
      ...(params.requireInitializedWallet !== undefined
        ? { requireInitializedWallet: params.requireInitializedWallet }
        : {}),
      ...(params.executionKey ? { executionKey: params.executionKey } : {}),
      settle: (r) => computeChargeWeight("action draft", r.usage, 1)
    }
  );

  if (params.recordUsage !== false) {
    await recordAiUsageRow(params.db, {
      entryPoint: "action draft",
      orgId: params.orgId,
      month: params.month || getCurrentYearMonth(),
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      cacheReadTokens: result.usage.cacheReadTokens,
      cacheWriteTokens: result.usage.cacheWriteTokens,
      calls: 1
    });
  }

  return {
    proposal: result.reply,
    usage: result.usage,
    allowance,
    ...(walletDeduction ? { walletDeduction } : {})
  };
}

export async function proposeTensionActionsWithCreditProtection(params: {
  db: Firestore;
  uid: string;
  orgId: string;
  auth: { token?: { email_verified?: boolean } };
  useSystemFallback: boolean;
  creditOptions?: ConsumeAiCreditOptions;
  userPrompt: string;
  validSymbols?: Set<string>;
  adapter: {
    proposeTensionActions: (req: { system: string; turns: Turn[] }) => Promise<{
      reply: TensionActionCandidatesReply;
      usage: Usage;
    }>;
  };
  recordUsage?: boolean;
  month?: string;
  creditStore?: OrgCreditStore;
  requireInitializedWallet?: boolean;
  executionKey?: string;
}): Promise<{
  summary: string;
  candidates: TensionActionCandidate[];
  usage: Usage;
  allowance: AllowanceResult | null;
  walletDeduction?: DeductionHookOutcome;
}> {
  const { result, allowance, walletDeduction } = await withAiCreditProtection(
    params.db,
    params.uid,
    params.orgId,
    params.auth,
    params.useSystemFallback,
    async () => {
      try {
        return await params.adapter.proposeTensionActions({
          system: TENSION_ACTIONS_SYSTEM_PROMPT,
          turns: [{ role: "user", text: params.userPrompt }]
        });
      } catch (error) {
        if (error instanceof ProviderReplyError) {
          throw new HttpsError("unavailable", error.message, { reason: error.reason });
        }
        throw error;
      }
    },
    {
      ...(params.creditOptions ? { creditOptions: params.creditOptions } : {}),
      reserveEntryPoint: "action draft",
      operationType: "proposeTensionActions",
      ...(params.creditStore ? { creditStore: params.creditStore } : {}),
      ...(params.requireInitializedWallet !== undefined
        ? { requireInitializedWallet: params.requireInitializedWallet }
        : {}),
      ...(params.executionKey ? { executionKey: params.executionKey } : {}),
      settle: (r) => computeChargeWeight("action draft", r.usage, 1)
    }
  );

  if (params.recordUsage !== false) {
    await recordAiUsageRow(params.db, {
      entryPoint: "action draft",
      orgId: params.orgId,
      month: params.month || getCurrentYearMonth(),
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      cacheReadTokens: result.usage.cacheReadTokens,
      cacheWriteTokens: result.usage.cacheWriteTokens,
      calls: 1
    });
  }

  const sanitized = sanitizeTensionActionCandidatesReply(result.reply, params.validSymbols ?? new Set());
  return {
    summary: sanitized.summary,
    candidates: sanitized.candidates,
    usage: result.usage,
    allowance,
    ...(walletDeduction ? { walletDeduction } : {})
  };
}

export const draftAction = onCall(
  { secrets: [aiKeyEncryptionKey, systemAiProviderKey], timeoutSeconds: 300, memory: "512MiB" },
  withCorrelation(
    "draftAction",
    async (
      request
    ): Promise<{
      proposal: DraftActionReply;
      usage: { inputTokens: number; outputTokens: number };
      allowance?: AllowanceResult | null;
    }> => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Please sign in.");
      const uid = request.auth.uid;
      const { orgId, modelId, ideaText, tensionContext } = request.data || {};

      if (typeof orgId !== "string" || typeof modelId !== "string" || !orgId || !modelId) {
        throw new HttpsError("invalid-argument", "orgId and modelId are required.");
      }

      const text = typeof ideaText === "string" ? ideaText.trim() : "";
      if (!text) {
        throw new HttpsError("invalid-argument", "Please provide an action idea.");
      }
      if (text.length > MAX_IDEA_LENGTH) {
        throw new HttpsError("invalid-argument", "Action idea text is too long.");
      }

      const db = getFirestore();
      const { provider, useSystemFallback } = await resolveAuthorizedModelAndProvider({
        db,
        uid,
        orgId,
        modelId,
        permissionDeniedMessage: "Your role cannot draft action proposals in this organization.",
        requiredCapability: "proposeActions"
      });

      const context = await getModelContext(orgId, modelId);
      const normalizedTension = normalizeOptionalTensionContext(tensionContext);
      const userPrompt = actionDraftUserPrompt(context, text, normalizedTension);
      const adapter = adapterFor(provider.settings, provider.apiKey);

      return draftActionWithCreditProtection({
        db,
        uid,
        orgId,
        auth: request.auth,
        useSystemFallback,
        userPrompt,
        adapter
      });
    }
  )
);

export const proposeTensionActions = onCall(
  { secrets: [aiKeyEncryptionKey, systemAiProviderKey], timeoutSeconds: 300, memory: "512MiB" },
  withCorrelation(
    "proposeTensionActions",
    guardCallable("proposeTensionActions", async (request) => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Please sign in.");
      const uid = request.auth.uid;
      const { orgId, modelId, whatIs, whatCouldBe, coreTension, targetLeverageSymbols } = request.data || {};

      if (typeof orgId !== "string" || typeof modelId !== "string" || !orgId || !modelId) {
        throw new HttpsError("invalid-argument", "orgId and modelId are required.");
      }

      if (!isFeatureEnabled("aiTensionCoach", { orgId, userId: uid })) {
        throw new HttpsError("failed-precondition", "AI Tension Coach is currently disabled.", {
          reason: "feature-disabled"
        });
      }

      const cleanWhatIs = typeof whatIs === "string" ? whatIs.trim() : "";
      const cleanWhatCouldBe = typeof whatCouldBe === "string" ? whatCouldBe.trim() : "";
      const cleanCoreTension = typeof coreTension === "string" ? coreTension.trim() : "";

      if (!cleanWhatIs || !cleanWhatCouldBe || !cleanCoreTension) {
        throw new HttpsError(
          "invalid-argument",
          "Confirmed tension requires whatIs, whatCouldBe, and coreTension."
        );
      }
      if (
        cleanWhatIs.length > MAX_TENSION_FIELD_LENGTH ||
        cleanWhatCouldBe.length > MAX_TENSION_FIELD_LENGTH ||
        cleanCoreTension.length > MAX_TENSION_FIELD_LENGTH
      ) {
        throw new HttpsError("invalid-argument", "Tension field text is too long.");
      }

      const leverageSymbols = Array.isArray(targetLeverageSymbols)
        ? targetLeverageSymbols
            .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
            .map((s) => s.trim())
            .slice(0, 10)
        : [];

      const db = getFirestore();
      const { provider, useSystemFallback } = await resolveAuthorizedModelAndProvider({
        db,
        uid,
        orgId,
        modelId,
        permissionDeniedMessage: "Your role cannot propose tension actions in this organization.",
        requiredCapability: "proposeActions"
      });

      const context = await getModelContext(orgId, modelId);
      const validSymbols = new Set(context.factors.map((f) => f.symbol).filter(Boolean));
      const userPrompt = tensionActionCandidatesUserPrompt(context, {
        whatIs: cleanWhatIs,
        whatCouldBe: cleanWhatCouldBe,
        coreTension: cleanCoreTension,
        targetLeverageSymbols: leverageSymbols
      });
      const adapter = adapterFor(provider.settings, provider.apiKey);

      const res = await proposeTensionActionsWithCreditProtection({
        db,
        uid,
        orgId,
        auth: request.auth,
        useSystemFallback,
        userPrompt,
        validSymbols,
        adapter
      });

      logger.info("Tension action candidates proposed", {
        orgId,
        modelId,
        candidateCount: res.candidates.length
      });

      return res;
    })
  )
);
