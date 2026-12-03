import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import * as frontendFsm from "@/core/fsm/machines/launchSmoke";
import { FLAG_DEFINITIONS as FRONTEND_FLAGS } from "@/utils/featureFlags";
import { FLAG_DEFINITIONS as BACKEND_FLAGS } from "../../functions/src/utils/featureFlags.ts";
import {
  LAUNCH_SMOKE_SCHEMA_VERSION as BACKEND_SCHEMA_VERSION,
  LAUNCH_FUNNEL_REQUIRED_STEPS as BACKEND_REQUIRED_STEPS,
  deriveLaunchSmokeRunState as backendDeriveRunState,
  normalizeMonitorState as backendNormalizeMonitorState,
  reconcileFunnelMonitor as backendReconcileMonitor
} from "../../functions/src/monitoring/launchSmokeStateMachine.ts";

describe("todo586: Launch-Funnel Smoke Parity & Regression Guards", () => {
  it("keeps frontend and backend launchSmoke state-machine constants and behavior in strict parity", () => {
    expect(frontendFsm.LAUNCH_SMOKE_SCHEMA_VERSION).toBe(BACKEND_SCHEMA_VERSION);
    expect([...frontendFsm.LAUNCH_FUNNEL_REQUIRED_STEPS]).toEqual([...BACKEND_REQUIRED_STEPS]);

    const passedSteps = frontendFsm.LAUNCH_FUNNEL_REQUIRED_STEPS.map((step) => ({
      step,
      required: true,
      status: "passed"
    }));

    const cases = [
      { steps: passedSteps },
      { steps: [...passedSteps, { step: "step5_launch_readiness", required: false, status: "blocked" }] },
      { steps: passedSteps, positiveControl: true },
      { steps: passedSteps.slice(0, 2) }
    ];

    for (const c of cases) {
      expect(frontendFsm.deriveLaunchSmokeRunState(c, 5000)).toEqual(backendDeriveRunState(c, 5000));
    }

    const legacyV1 = { last_status: "fail", last_err: "step2_auth", timestamp: 1700000000 };
    expect(frontendFsm.normalizeMonitorState(legacyV1)).toEqual(backendNormalizeMonitorState(legacyV1));

    const prev = frontendFsm.normalizeMonitorState(legacyV1);
    expect(
      frontendFsm.reconcileFunnelMonitor(prev, { runState: "passed" }, { now: 2_000_000 })
    ).toEqual(backendReconcileMonitor(prev, { runState: "passed" }, { now: 2_000_000 }));
  });

  it("registers launchFunnelSmokeV2 feature flag in both frontend and backend registries", () => {
    expect(FRONTEND_FLAGS.launchFunnelSmokeV2).toEqual({ enabled: true, default: true });
    expect(BACKEND_FLAGS.launchFunnelSmokeV2).toEqual({ enabled: true, default: true });
  });

  it("prevents regression of false-green 404 acceptance and tautological mockAction in syntheticCheck.ts", () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), "functions/src/monitoring/syntheticCheck.ts"),
      "utf8"
    );

    expect(src).not.toContain("authStatus !== 404");
    expect(src).not.toContain("const mockAction =");
    expect(src).toContain("validateSpaHtmlShell");
    expect(src).toContain("projectPublicActions");
    expect(src).toContain("/auth?tab=register");
    expect(src).toContain("/m/sample");
    expect(src).toContain("isSuperAdmin");
    expect(src).toContain("validateBaseUrl");
    expect(src).toContain("CircuitBreaker");
    expect(src).toContain("fetchWithRetry");
  });

  it("prevents regression in scripts/production-watch.py (no 404 bypass, signedSqrt leverage, /m/sample probe)", () => {
    const py = fs.readFileSync(
      path.resolve(process.cwd(), "scripts/production-watch.py"),
      "utf8"
    );

    expect(py).not.toContain("code != 404");
    expect(py).toContain("/auth?tab=register");
    expect(py).toContain("/m/sample");
    expect(py).toContain("math.sqrt");
    expect(py).toContain("validate_spa_html");
  });

  it("keeps system_monitor and system_alerts explicitly closed to browser clients in firestore.rules", () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), "firestore.rules"), "utf8");
    expect(rules).toMatch(/match\s+\/system_monitor\/\{docId\}\s*\{\s*allow\s+read,\s*write:\s*if\s+false;/);
    expect(rules).toMatch(/match\s+\/system_alerts\/\{docId\}\s*\{\s*allow\s+read,\s*write:\s*if\s+false;/);
  });
});
