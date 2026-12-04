/**
 * System Archetype Detection Cloud Function with atomic organization credit
 * pre-check, deduction on success, and zero-deduction rollback on failure (todo637).
 */

import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore, Firestore } from "firebase-admin/firestore";
import {
  detectFeedbackLoops,
  detectSystemArchetypes,
  FeedbackLoop,
  ModelContextFactor,
  SystemArchetypeDiagnosis
} from "./prompt";
import {
  firestoreOrgCreditStore,
  OrgCreditStore
} from "../billing/creditLedger";
import {
  DeductionHookOutcome,
  withDirectAiCreditDeduction
} from "../billing/creditHooks";
import { hasOrgCapability, resolveOrgRole } from "../rbac";
import { logger, withCorrelation } from "../utils/logger";

export interface DetectArchetypesWorkResult {
  loops: FeedbackLoop[];
  archetypes: SystemArchetypeDiagnosis[];
  notes?: string;
}

export interface DetectArchetypesParams {
  orgId: string;
  uid: string;
  factors: ModelContextFactor[];
  /** Optional AI enrichment/validator step executed inside the credit-protected boundary. */
  analyze?: (structural: {
    loops: FeedbackLoop[];
    archetypes: SystemArchetypeDiagnosis[];
  }) => Promise<DetectArchetypesWorkResult>;
  reserveCredits?: number;
  settleCredits?: (result: DetectArchetypesWorkResult) => number;
  creditStore?: OrgCreditStore;
  db?: Firestore;
  requireInitializedWallet?: boolean;
  executionKey?: string;
}

export interface DetectArchetypesResult extends DetectArchetypesWorkResult {
  walletDeduction: DeductionHookOutcome;
}

/**
 * Runs system archetype detection wrapped in atomic organization credit pre-check,
 * settlement on success, and full rollback (0 credits deducted) on any failure.
 */
export async function detectArchetypesWithCreditProtection(
  params: DetectArchetypesParams
): Promise<DetectArchetypesResult> {
  const store = params.creditStore ?? firestoreOrgCreditStore(() => params.db ?? getFirestore());

  const { result, deduction } = await withDirectAiCreditDeduction<DetectArchetypesWorkResult>(
    {
      orgId: params.orgId,
      uid: params.uid,
      operationType: "detectArchetypes",
      executionKey: params.executionKey,
      reserveCredits: params.reserveCredits,
      settleCredits: params.settleCredits,
      store,
      requireInitializedWallet: params.requireInitializedWallet
    },
    async () => {
      const loops = detectFeedbackLoops(params.factors);
      const archetypes = detectSystemArchetypes(params.factors, loops);
      if (params.analyze) {
        return params.analyze({ loops, archetypes });
      }
      return { loops, archetypes };
    }
  );

  return {
    ...result,
    walletDeduction: deduction
  };
}

/**
 * Callable Cloud Function for detecting system archetypes in a model.
 * Performs authorization and input validation before reserving any credits.
 */
export const detectArchetypes = onCall(
  { timeoutSeconds: 180, memory: "512MiB" },
  withCorrelation("detectArchetypes", async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Please sign in.");
    }
    const uid = request.auth.uid;
    const { orgId, modelId, executionKey } = (request.data || {}) as {
      orgId?: unknown;
      modelId?: unknown;
      executionKey?: unknown;
    };

    if (typeof orgId !== "string" || typeof modelId !== "string" || !orgId.trim() || !modelId.trim()) {
      throw new HttpsError("invalid-argument", "orgId and modelId are required.");
    }

    const db = getFirestore();
    const [modelDoc, orgDoc] = await Promise.all([
      db.doc(`models/${modelId}`).get(),
      db.doc(`orgs/${orgId}`).get()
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
    const isOrgMatch = modelOrgId === orgId || modelId === orgId || viewerOrgs.includes(orgId);
    const orgData = orgDoc.exists ? orgDoc.data() : null;
    const orgRole = resolveOrgRole(orgData, uid);
    const allowedByOrg = orgRole !== null ? hasOrgCapability(orgData, uid, "editModels") : editors.includes(uid);

    if (!isOrgMatch || (!allowedByOrg && !editors.includes(uid))) {
      throw new HttpsError("permission-denied", "Only authorized model members can detect archetypes.");
    }

    const nodesSnap = await db.collection(`models/${modelId}/nodes`).limit(500).get();
    const groupOf = new Map<string, string>();
    for (const group of (modelDoc.get("nodeGroups") || []) as { name?: string; nodeIds?: string[] }[]) {
      for (const id of group.nodeIds || []) groupOf.set(id, group.name || "");
    }
    const factors: ModelContextFactor[] = nodesSnap.docs.map((d) => ({
      id: d.id,
      name: (d.get("name") as string) || "",
      symbol: (d.get("symbol") as string) || "",
      formula: (d.get("symbolFormula") as string) || "0",
      unit: (d.get("unit") as string) || "",
      group: groupOf.get(d.id) || "",
      influencers: Array.isArray(d.get("influencers")) ? (d.get("influencers") as string[]) : [],
      class: (d.get("class") as string) || ""
    }));

    const out = await detectArchetypesWithCreditProtection({
      orgId,
      uid,
      factors,
      db,
      executionKey: typeof executionKey === "string" ? executionKey : undefined
    });

    logger.info("System archetypes detected", {
      action: "detectArchetypes",
      orgId,
      modelId,
      loopCount: out.loops.length,
      archetypeCount: out.archetypes.length,
      creditsDeducted: out.walletDeduction.creditsDeducted
    });

    return out;
  })
);
