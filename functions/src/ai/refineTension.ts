// "Refine tension": deconstructs a raw organizational tension into
// What Is (factual baseline), What Could Be (aspirational potential),
// a crisp Core Tension statement, and suggested causal model leverage points.

import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore, Firestore } from "firebase-admin/firestore";
import { aiKeyEncryptionKey, systemAiProviderKey } from "./keyBox";
import { AllowanceResult, ConsumeAiCreditOptions, getCurrentYearMonth, withAiCreditProtection } from "./starterAllowance";
import { adapterFor, ProviderReplyError, Turn, Usage } from "./providers";
import { TENSION_REFINE_SYSTEM_PROMPT, refineTensionUserPrompt } from "./prompt";
import { RefineTensionReply, TensionLeveragePoint } from "./schema";
import { recordAiUsageRow, computeChargeWeight } from "./usageMetering";
import { getModelContext, resolveAuthorizedModelAndProvider } from "./draftAction";
import { guardCallable } from "../idempotency";
import { isFeatureEnabled } from "../utils/featureFlags";
import { logger, withCorrelation } from "../utils/logger";
import { OrgCreditStore } from "../billing/creditLedger";
import { DeductionHookOutcome } from "../billing/creditHooks";

export const MAX_TENSION_LENGTH = 4000;
const MAX_LEVERAGE_POINTS = 4;

/**
 * Strips hallucinated factor symbols, deduplicates leverage points, and trims text fields.
 */
export function sanitizeRefineTensionReply(
  reply: RefineTensionReply,
  validSymbols: Set<string>
): RefineTensionReply {
  const seen = new Set<string>();
  const suggestedLeveragePoints: TensionLeveragePoint[] = [];

  for (const point of reply.suggestedLeveragePoints || []) {
    const symbol = (point.factorSymbol || "").trim();
    if (!symbol || seen.has(symbol)) continue;
    if (validSymbols.size > 0 && !validSymbols.has(symbol)) continue;
    seen.add(symbol);
    suggestedLeveragePoints.push({
      factorSymbol: symbol,
      factorName: (point.factorName || symbol).trim(),
      roleInTension: (point.roleInTension || "").trim(),
      leverageRationale: (point.leverageRationale || "").trim()
    });
    if (suggestedLeveragePoints.length >= MAX_LEVERAGE_POINTS) break;
  }

  return {
    whatIs: (reply.whatIs || "").trim(),
    whatCouldBe: (reply.whatCouldBe || "").trim(),
    coreTension: (reply.coreTension || "").trim(),
    coachingNote: (reply.coachingNote || "").trim(),
    suggestedLeveragePoints
  };
}

export async function refineTensionWithCreditProtection(params: {
  db: Firestore;
  uid: string;
  orgId: string;
  auth: { token?: { email_verified?: boolean } };
  useSystemFallback: boolean;
  creditOptions?: ConsumeAiCreditOptions;
  userPrompt: string;
  validSymbols?: Set<string>;
  adapter: {
    refineTension: (req: { system: string; turns: Turn[] }) => Promise<{
      reply: RefineTensionReply;
      usage: Usage;
    }>;
  };
  recordUsage?: boolean;
  month?: string;
  creditStore?: OrgCreditStore;
  requireInitializedWallet?: boolean;
  executionKey?: string;
}): Promise<{
  refined: RefineTensionReply;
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
        return await params.adapter.refineTension({
          system: TENSION_REFINE_SYSTEM_PROMPT,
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
      reserveEntryPoint: "question round",
      operationType: "refineTension",
      ...(params.creditStore ? { creditStore: params.creditStore } : {}),
      ...(params.requireInitializedWallet !== undefined
        ? { requireInitializedWallet: params.requireInitializedWallet }
        : {}),
      ...(params.executionKey ? { executionKey: params.executionKey } : {}),
      settle: (r) => computeChargeWeight("question round", r.usage, 1)
    }
  );

  if (params.recordUsage !== false) {
    await recordAiUsageRow(params.db, {
      entryPoint: "question round",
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
    refined: sanitizeRefineTensionReply(result.reply, params.validSymbols ?? new Set()),
    usage: result.usage,
    allowance,
    ...(walletDeduction ? { walletDeduction } : {})
  };
}

export const refineTension = onCall(
  { secrets: [aiKeyEncryptionKey, systemAiProviderKey], timeoutSeconds: 180, memory: "512MiB" },
  withCorrelation(
    "refineTension",
    guardCallable("refineTension", async (request) => {
      if (!request.auth) throw new HttpsError("unauthenticated", "Please sign in.");
      const uid = request.auth.uid;
      const { orgId, modelId, rawTension } = request.data || {};

      if (typeof orgId !== "string" || typeof modelId !== "string" || !orgId || !modelId) {
        throw new HttpsError("invalid-argument", "orgId and modelId are required.");
      }

      if (!isFeatureEnabled("aiTensionCoach", { orgId, userId: uid })) {
        throw new HttpsError("failed-precondition", "AI Tension Coach is currently disabled.", {
          reason: "feature-disabled"
        });
      }

      const text = typeof rawTension === "string" ? rawTension.trim() : "";
      if (!text) {
        throw new HttpsError("invalid-argument", "Please describe the tension you want to refine.");
      }
      if (text.length > MAX_TENSION_LENGTH) {
        throw new HttpsError("invalid-argument", "Tension description is too long.");
      }

      const db = getFirestore();
      const { provider, useSystemFallback } = await resolveAuthorizedModelAndProvider({
        db,
        uid,
        orgId,
        modelId,
        permissionDeniedMessage: "Your role cannot refine tensions in this organization.",
        requiredCapability: "editTensions"
      });

      const context = await getModelContext(orgId, modelId);
      const validSymbols = new Set(context.factors.map((f) => f.symbol).filter(Boolean));
      const userPrompt = refineTensionUserPrompt(context, text);
      const adapter = adapterFor(provider.settings, provider.apiKey);

      const res = await refineTensionWithCreditProtection({
        db,
        uid,
        orgId,
        auth: request.auth,
        useSystemFallback,
        userPrompt,
        validSymbols,
        adapter
      });

      logger.info("Tension refined successfully", {
        orgId,
        modelId,
        leveragePointCount: res.refined.suggestedLeveragePoints.length
      });

      return res;
    })
  )
);
