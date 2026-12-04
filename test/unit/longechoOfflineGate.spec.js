import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  LONGECHO_OFFLINE_SCHEMA_VERSION,
  LONGECHO_OFFLINE_REPO_SPEC,
  LONGECHO_OFFLINE_SUBSYSTEMS,
  LONGECHO_OFFLINE_STRATEGIC_ROLES,
  PUBLIC_SEGREGATED_REPOS,
  GATE_IDEMPOTENCY_KEY,
  SKELETON_IDEMPOTENCY_KEY,
  countVerifiedPayingCustomers,
  evaluateOfflineRepoGate,
  validateRepoSegregation,
  buildOfflineRepoSkeletonPlan
} from "@/utils/longechoOfflineGate";
import { FLAG_DEFINITIONS, isFeatureEnabled, resetFeatureFlags } from "@/utils/featureFlags";
import { materializeOfflineRepoSkeleton } from "../../scripts/init-longecho-offline.mjs";

describe("longecho-offline deferred milestone gate & architecture blueprint (todo635)", () => {
  let tmpRoot;

  beforeEach(() => {
    resetFeatureFlags();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "offline-gate-test-"));
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  describe("AC1: Backlog gating condition and declarative specification", () => {
    it("records deferred status, threshold payingCustomerCount >= 1, private visibility, and Ted 2026-12-04 trigger", () => {
      expect(LONGECHO_OFFLINE_REPO_SPEC.schemaVersion).toBe(LONGECHO_OFFLINE_SCHEMA_VERSION);
      expect(LONGECHO_OFFLINE_REPO_SPEC.todoId).toBe("todo635");
      expect(LONGECHO_OFFLINE_REPO_SPEC.repoOwner).toBe("collective-change");
      expect(LONGECHO_OFFLINE_REPO_SPEC.repoName).toBe("longecho-offline");
      expect(LONGECHO_OFFLINE_REPO_SPEC.visibility).toBe("private");
      expect(LONGECHO_OFFLINE_REPO_SPEC.status).toBe("deferred");
      expect(LONGECHO_OFFLINE_REPO_SPEC.recordedBy).toBe("Ted");
      expect(LONGECHO_OFFLINE_REPO_SPEC.recordedAt).toBe("2026-12-04");
      expect(LONGECHO_OFFLINE_REPO_SPEC.gate.metric).toBe("payingCustomerCount");
      expect(LONGECHO_OFFLINE_REPO_SPEC.gate.operator).toBe(">=");
      expect(LONGECHO_OFFLINE_REPO_SPEC.gate.threshold).toBe(1);
    });

    it("declares public repo segregation, 3 offline subsystems, and 2 strategic roles", () => {
      expect(PUBLIC_SEGREGATED_REPOS).toContain("collective-change/longecho");
      expect(PUBLIC_SEGREGATED_REPOS).toContain("collective-change/longecho-marketing");
      expect(LONGECHO_OFFLINE_SUBSYSTEMS).toEqual([
        "local-file-storage",
        "client-wasm-worker-solver",
        "direct-byok-providers"
      ]);
      expect(LONGECHO_OFFLINE_STRATEGIC_ROLES).toEqual([
        "graceful-exit-guarantee",
        "enterprise-on-premise-offering"
      ]);
    });

    it("ships the longechoOfflineRepoGate feature flag dark by default", () => {
      expect(FLAG_DEFINITIONS.longechoOfflineRepoGate).toEqual({
        enabled: false,
        default: false
      });
      expect(isFeatureEnabled("longechoOfflineRepoGate")).toBe(false);
    });

    it("keeps docs/architecture/longecho-offline-blueprint.md in sync with the code contract", () => {
      const blueprintPath = path.resolve(
        process.cwd(),
        "docs/architecture/longecho-offline-blueprint.md"
      );
      const doc = fs.readFileSync(blueprintPath, "utf8");
      expect(doc).toContain("todo635");
      expect(doc).toContain("payingCustomerCount >= 1");
      expect(doc).toContain("collective-change/longecho-offline");
      expect(doc).toContain("collective-change/longecho-marketing");
      expect(doc).toContain("local-file-storage");
      expect(doc).toContain("client-wasm-worker-solver");
      expect(doc).toContain("direct-byok-providers");
      expect(doc).toContain("Graceful Exit Guarantee");
      expect(doc).toContain("Enterprise On-Premise Offering");
      expect(doc).toContain("longechoOfflineRepoGate");
    });
  });

  describe("countVerifiedPayingCustomers", () => {
    it("counts only active paid organizations and excludes community/free/trial/internal/test/inactive", () => {
      const orgs = [
        { orgId: "org-free", tier: "community", status: "active" },
        { orgId: "org-trial", tier: "trial", status: "active" },
        { orgId: "org-internal", tier: "growth", status: "active", isInternal: true },
        { orgId: "org-test-tier", tier: "test", status: "active" },
        {
          orgId: "org-test-grant",
          subscriptionTier: "starter",
          subscriptionStatus: "test-grant",
          name: "[TEST] Teammates Persona"
        },
        { orgId: "org-test-prefixed", tier: "enterprise", status: "active", name: "[TEST] Sandbox Org" },
        { orgId: "org-canceled", tier: "growth", status: "canceled" },
        { orgId: "org-past-due", tier: "growth", status: "past_due" },
        { orgId: "org-paid-1", tier: "growth", status: "active" },
        { orgId: "org-paid-1", tier: "growth", status: "active" }, // duplicate orgId
        { orgId: "org-paid-2", tier: "enterprise", status: "active" }
      ];
      expect(countVerifiedPayingCustomers(orgs)).toBe(2);
    });

    it("returns 0 for invalid or empty inputs", () => {
      expect(countVerifiedPayingCustomers(null)).toBe(0);
      expect(countVerifiedPayingCustomers([])).toBe(0);
      expect(countVerifiedPayingCustomers([null, {}, { tier: "free", status: "active" }])).toBe(0);
    });
  });

  describe("evaluateOfflineRepoGate (fail-closed milestone gate)", () => {
    it("stays deferred when payingCustomerCount is 0 or invalid", () => {
      const invalidCases = [
        null,
        undefined,
        {},
        { payingCustomerCount: 0 },
        { payingCustomerCount: -1 },
        { payingCustomerCount: 0.5 },
        { payingCustomerCount: Number.NaN },
        { payingCustomerCount: Number.POSITIVE_INFINITY },
        { payingCustomerCount: "1" }
      ];

      for (const metrics of invalidCases) {
        const res = evaluateOfflineRepoGate(metrics, { log: false });
        expect(res.status).toBe("deferred");
        expect(res.allowed).toBe(false);
        expect(res.milestoneMet).toBe(false);
        expect(res.threshold).toBe(1);
        expect(res.idempotencyKey).toBe(GATE_IDEMPOTENCY_KEY);
      }
    });

    it("unblocks strictly when payingCustomerCount >= 1", () => {
      const one = evaluateOfflineRepoGate({ payingCustomerCount: 1 }, { log: false });
      expect(one.status).toBe("unblocked");
      expect(one.allowed).toBe(true);
      expect(one.milestoneMet).toBe(true);
      expect(one.payingCustomerCount).toBe(1);

      const five = evaluateOfflineRepoGate({ payingCustomerCount: 5 }, { log: false });
      expect(five.status).toBe("unblocked");
      expect(five.allowed).toBe(true);
      expect(five.payingCustomerCount).toBe(5);
    });

    it("cross-checks payingOrgs so inflated payingCustomerCount cannot bypass the gate", () => {
      const inflated = evaluateOfflineRepoGate(
        {
          payingCustomerCount: 3,
          payingOrgs: [
            { orgId: "free-1", tier: "community", status: "active" },
            { orgId: "trial-1", tier: "trial", status: "active" }
          ]
        },
        { log: false }
      );
      expect(inflated.status).toBe("deferred");
      expect(inflated.allowed).toBe(false);
      expect(inflated.payingCustomerCount).toBe(0);

      const verified = evaluateOfflineRepoGate(
        {
          payingOrgs: [{ orgId: "cust-1", tier: "growth", status: "active" }]
        },
        { log: false }
      );
      expect(verified.status).toBe("unblocked");
      expect(verified.allowed).toBe(true);
      expect(verified.payingCustomerCount).toBe(1);
    });

    it("honors enforceFeatureFlag when requested (safe rollout)", () => {
      const blockedByFlag = evaluateOfflineRepoGate(
        { payingCustomerCount: 2 },
        { enforceFeatureFlag: true, log: false }
      );
      expect(blockedByFlag.milestoneMet).toBe(true);
      expect(blockedByFlag.flagEnabled).toBe(false);
      expect(blockedByFlag.allowed).toBe(false);
      expect(blockedByFlag.status).toBe("deferred");

      const allowedWithFlag = evaluateOfflineRepoGate(
        { payingCustomerCount: 2 },
        { enforceFeatureFlag: true, flagEnabled: true, log: false }
      );
      expect(allowedWithFlag.allowed).toBe(true);
      expect(allowedWithFlag.status).toBe("unblocked");
    });

    it("emits structured observability logs with traceId correlation", () => {
      const mockLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const res = evaluateOfflineRepoGate(
        { payingCustomerCount: 0 },
        { logger: mockLogger, traceId: "trace-todo635-1" }
      );
      expect(res.traceId).toBe("trace-todo635-1");
      expect(mockLogger.info).toHaveBeenCalledTimes(1);
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining("deferred"),
        expect.objectContaining({
          action: "longechoOffline.evaluateGate",
          traceId: "trace-todo635-1",
          payingCustomerCount: 0,
          threshold: 1
        })
      );
    });
  });

  describe("validateRepoSegregation (architecture invariants)", () => {
    it("accepts a properly segregated private collective-change/longecho-offline config", () => {
      const result = validateRepoSegregation({
        repoOwner: "collective-change",
        repoName: "longecho-offline",
        visibility: "private",
        remoteUrl: "https://github.com/collective-change/longecho-offline.git",
        targetDir: path.join(tmpRoot, "longecho-offline"),
        publicRepoRoots: [process.cwd()],
        subsystems: [...LONGECHO_OFFLINE_SUBSYSTEMS]
      });
      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
    });

    it("rejects public visibility, public repo names, public remotes, and nested public workspace paths", () => {
      const publicVis = validateRepoSegregation({ visibility: "public" });
      expect(publicVis.valid).toBe(false);
      expect(publicVis.errors.some((e) => e.includes('"private"'))).toBe(true);

      const publicName = validateRepoSegregation({
        repoOwner: "collective-change",
        repoName: "longecho-marketing",
        visibility: "private"
      });
      expect(publicName.valid).toBe(false);
      expect(publicName.errors.some((e) => e.includes("public repository"))).toBe(true);

      const publicRemote = validateRepoSegregation({
        visibility: "private",
        remoteUrl: "https://github.com/collective-change/longecho.git"
      });
      expect(publicRemote.valid).toBe(false);
      expect(publicRemote.errors.some((e) => e.includes("segregation invariant"))).toBe(true);

      const nestedTarget = validateRepoSegregation({
        visibility: "private",
        targetDir: path.join(process.cwd(), "nested-offline"),
        publicRepoRoots: [process.cwd()]
      });
      expect(nestedTarget.valid).toBe(false);
      expect(nestedTarget.errors.some((e) => e.includes("inside public repository root"))).toBe(
        true
      );
    });

    it("rejects incomplete subsystem declarations", () => {
      const missingByok = validateRepoSegregation({
        visibility: "private",
        subsystems: ["local-file-storage", "client-wasm-worker-solver"]
      });
      expect(missingByok.valid).toBe(false);
      expect(missingByok.errors.some((e) => e.includes("direct-byok-providers"))).toBe(true);
    });
  });

  describe("AC2: Create repository skeleton ONLY when triggered by paying customer milestone", () => {
    it("plans ZERO files and writes NOTHING to disk when payingCustomerCount is 0", () => {
      const targetDir = path.join(tmpRoot, "should-not-exist-offline");
      const plan = buildOfflineRepoSkeletonPlan(
        { payingCustomerCount: 0 },
        { visibility: "private", targetDir },
        { log: false }
      );
      expect(plan.status).toBe("deferred");
      expect(plan.allowed).toBe(false);
      expect(plan.directories).toEqual([]);
      expect(plan.files).toEqual([]);

      const mat = materializeOfflineRepoSkeleton({
        payingCustomerCount: 0,
        targetDir,
        visibility: "private",
        log: false
      });
      expect(mat.status).toBe("deferred");
      expect(mat.allowed).toBe(false);
      expect(mat.materialized).toBe(false);
      expect(mat.createdFiles).toEqual([]);
      expect(fs.existsSync(targetDir)).toBe(false);
    });

    it("refuses to materialize when segregation invariants fail even if payingCustomerCount >= 1", () => {
      const targetDir = path.join(tmpRoot, "public-leak-attempt");
      const mat = materializeOfflineRepoSkeleton({
        payingCustomerCount: 2,
        targetDir,
        visibility: "public",
        log: false
      });
      expect(mat.status).toBe("rejected");
      expect(mat.allowed).toBe(false);
      expect(mat.materialized).toBe(false);
      expect(fs.existsSync(targetDir)).toBe(false);
    });

    it("supports dry-run verification without creating files when milestone is met", () => {
      const targetDir = path.join(tmpRoot, "dry-run-offline");
      const dry = materializeOfflineRepoSkeleton({
        payingCustomerCount: 1,
        targetDir,
        visibility: "private",
        dryRun: true,
        log: false
      });
      expect(dry.status).toBe("dry-run");
      expect(dry.allowed).toBe(true);
      expect(dry.materialized).toBe(false);
      expect(dry.plan.files.length).toBeGreaterThan(0);
      expect(fs.existsSync(targetDir)).toBe(false);
    });

    it("materializes the complete private skeleton idempotently ONLY when payingCustomerCount >= 1", () => {
      const targetDir = path.join(tmpRoot, "longecho-offline");

      // First run: creates skeleton
      const first = materializeOfflineRepoSkeleton({
        payingCustomerCount: 1,
        targetDir,
        visibility: "private",
        remoteUrl: "https://github.com/collective-change/longecho-offline.git",
        log: false
      });
      expect(first.status).toBe("materialized");
      expect(first.allowed).toBe(true);
      expect(first.materialized).toBe(true);
      expect(first.idempotencyKey).toBe(SKELETON_IDEMPOTENCY_KEY);
      expect(first.createdFiles).toContain("package.json");
      expect(first.createdFiles).toContain(".gitignore");
      expect(first.createdFiles).toContain("README.md");
      expect(first.createdFiles).toContain("docs/ARCHITECTURE.md");
      expect(first.createdFiles).toContain("src/storage/README.md");
      expect(first.createdFiles).toContain("src/solver/README.md");
      expect(first.createdFiles).toContain("src/byok/README.md");
      expect(first.createdFiles).toContain("test/README.md");

      const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, "package.json"), "utf8"));
      expect(pkg.name).toBe("longecho-offline");
      expect(pkg.private).toBe(true);
      expect(pkg.longechoOfflineSpec.schemaVersion).toBe(LONGECHO_OFFLINE_SCHEMA_VERSION);
      expect(pkg.longechoOfflineSpec.visibility).toBe("private");
      expect(pkg.longechoOfflineSpec.subsystems).toEqual([...LONGECHO_OFFLINE_SUBSYSTEMS]);

      // Modify README.md to prove replay never clobbers existing files
      const readmePath = path.join(targetDir, "README.md");
      fs.appendFileSync(readmePath, "\nCustom local note\n", "utf8");

      // Second run: idempotent no-op
      const second = materializeOfflineRepoSkeleton({
        payingCustomerCount: 1,
        targetDir,
        visibility: "private",
        remoteUrl: "https://github.com/collective-change/longecho-offline.git",
        log: false
      });
      expect(second.status).toBe("materialized");
      expect(second.createdFiles).toEqual([]);
      expect(second.skippedFiles.length).toBe(first.createdFiles.length);
      expect(second.idempotencyKey).toBe(first.idempotencyKey);
      expect(fs.readFileSync(readmePath, "utf8")).toContain("Custom local note");
    });
  });
});
