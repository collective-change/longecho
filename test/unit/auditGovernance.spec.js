import { describe, it, expect, afterEach } from "vitest";
import {
  isFeatureEnabled as isClientFeatureEnabled,
  resetFeatureFlags as resetClientFeatureFlags
} from "../../src/utils/featureFlags.js";
import {
  isFeatureEnabled as isServerFeatureEnabled,
  resetFeatureFlags as resetServerFeatureFlags
} from "../../functions/src/utils/featureFlags";
import {
  AUDIT_GENESIS_HASH,
  IMMUTABLE_AUDIT_LOG_FLAG,
  computeStructuredDiff,
  deriveDeterministicEventId,
  planNextAuditEntry,
  verifyAuditChain
} from "../../functions/src/audit/auditLog";

describe("todo565: Enterprise Governance Immutable Audit Log Invariants", () => {
  afterEach(() => {
    resetClientFeatureFlags();
    resetServerFeatureFlags();
  });

  it("keeps immutableAuditLog feature flag parity between client and Cloud Functions", () => {
    expect(isClientFeatureEnabled(IMMUTABLE_AUDIT_LOG_FLAG, { orgId: "org-1" })).toBe(true);
    expect(isServerFeatureEnabled(IMMUTABLE_AUDIT_LOG_FLAG, { orgId: "org-1" })).toBe(true);
  });

  it("computes deterministic diffs for factor weight/formula revisions and role transitions", () => {
    const factorDiff = computeStructuredDiff(
      { symbol: "unitCost", symbolFormula: "12.5", sysFormula: "12.5", unit: "USD" },
      { symbol: "unitCost", symbolFormula: "19.0", sysFormula: "19.0", unit: "USD" }
    );
    expect(factorDiff.hasMeaningfulChanges).toBe(true);
    expect(factorDiff.diff.changedFields).toEqual(["symbolFormula", "sysFormula"]);

    const modelWeightDiff = computeStructuredDiff(
      { simulationParams: { orgWeightingFactor: 1, worldWeightingFactor: 1 } },
      { simulationParams: { orgWeightingFactor: 2.5, worldWeightingFactor: 1 } }
    );
    expect(modelWeightDiff.hasMeaningfulChanges).toBe(true);
    expect(modelWeightDiff.diff.changedFields).toEqual(["simulationParams.orgWeightingFactor"]);

    const timestampOnly = computeStructuredDiff(
      { symbolFormula: "10", updateTime: { seconds: 1, nanoseconds: 0 } },
      { symbolFormula: "10", updateTime: { seconds: 2, nanoseconds: 0 } }
    );
    expect(timestampOnly.hasMeaningfulChanges).toBe(false);
  });

  it("maintains cryptographic hash-chain invariants and rejects retroactive tampering", () => {
    const step1 = planNextAuditEntry(null, {
      eventId: deriveDeterministicEventId("factor_write", "ev-1"),
      timestamp: "2026-12-02T10:00:00.000Z",
      orgId: "org-1",
      category: "factor_revision",
      action: "factor.updated",
      actor: { uid: "editor-1", authType: "firebase_user", source: "eventarc_auth" },
      resource: { type: "factor", id: "node-1", modelId: "model-1", symbol: "w", name: "Weight" },
      diff: computeStructuredDiff({ symbolFormula: "1" }, { symbolFormula: "2" }).diff
    });
    expect(step1.record.previousHash).toBe(AUDIT_GENESIS_HASH);
    expect(step1.record.sequence).toBe(1);

    const step2 = planNextAuditEntry(step1.nextHead, {
      eventId: deriveDeterministicEventId("role_changed", "ev-2"),
      timestamp: "2026-12-02T10:01:00.000Z",
      orgId: "org-1",
      category: "role_transition",
      action: "role.changed",
      actor: { uid: "admin-1", authType: "firebase_user", source: "callable_auth" },
      resource: { type: "org_member", id: "editor-1", modelId: null, symbol: null, name: null },
      diff: computeStructuredDiff({ role: "editor" }, { role: "viewer" }).diff
    });

    expect(verifyAuditChain([step1.record, step2.record], { expectedHead: step2.nextHead })).toEqual({
      valid: true,
      checkedCount: 2
    });

    // Tamper entry 1's diff retroactively
    const tampered = structuredClone(step1.record);
    tampered.diff.changes[0].after = "999";
    const result = verifyAuditChain([tampered, step2.record], { expectedHead: step2.nextHead });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe("entry_hash_mismatch");
    expect(result.firstBrokenSequence).toBe(1);
  });
});
