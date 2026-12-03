import { describe, it, expect } from "vitest";
import * as fsm from "@/core/fsm";

const {
  makeLease,
  launchSmokeRunMachine,
  launchFunnelMonitorMachine,
  deriveLaunchSmokeRunState,
  normalizeMonitorState,
  reconcileFunnelMonitor,
  LAUNCH_SMOKE_SCHEMA_VERSION,
  LAUNCH_FUNNEL_REQUIRED_STEPS
} = fsm;

const NOW = 2_000_000;
const lease = makeLease("smoke-runner-1", NOW, 60_000);
const ALL_PASSED_STEPS = LAUNCH_FUNNEL_REQUIRED_STEPS.map((step) => ({
  step,
  required: true,
  status: "passed"
}));

const RUN_EXPECTED = {
  pending: { START: "running", ABORT: "aborted" },
  running: {
    HEARTBEAT: "running",
    PASS: "passed",
    BLOCK: "blocked",
    FAIL: "failed",
    ABORT: "aborted"
  },
  passed: {},
  blocked: {},
  failed: {},
  aborted: {}
};

const MONITOR_EXPECTED = {
  unknown: { RECORD_PASS: "healthy", RECORD_BLOCKED: "degraded", RECORD_FAIL: "failing" },
  healthy: { RECORD_PASS: "healthy", RECORD_BLOCKED: "degraded", RECORD_FAIL: "failing" },
  degraded: { RECORD_PASS: "healthy", RECORD_BLOCKED: "degraded", RECORD_FAIL: "failing" },
  failing: { RECORD_PASS: "recovering", RECORD_BLOCKED: "degraded", RECORD_FAIL: "failing" },
  recovering: {
    CONFIRM_RECOVERY: "healthy",
    RECORD_PASS: "recovering",
    RECORD_BLOCKED: "degraded",
    RECORD_FAIL: "failing"
  }
};

describe("Launch-Funnel Smoke State Machines (C-5 / MIPA-5, todo586)", () => {
  describe("launchSmokeRunMachine transition matrix", () => {
    it("declares expected states", () => {
      expect([...launchSmokeRunMachine.states].sort()).toEqual(Object.keys(RUN_EXPECTED).sort());
    });

    it("enforces every state x event cell with domain guards", () => {
      for (const state of launchSmokeRunMachine.states) {
        for (const event of launchSmokeRunMachine.events) {
          const expected = RUN_EXPECTED[state][event];
          let payload = { lease };
          if (event === "PASS") {
            payload = { lease, steps: ALL_PASSED_STEPS, positiveControl: false };
          } else if (event === "BLOCK") {
            payload = {
              lease,
              steps: [...ALL_PASSED_STEPS, { step: "step5_launch_readiness", required: false, status: "blocked" }],
              positiveControl: false
            };
          } else if (event === "FAIL") {
            payload = {
              lease,
              steps: [
                { step: "step1_landing", required: true, status: "failed" },
                ...ALL_PASSED_STEPS.slice(1)
              ]
            };
          }

          const r = launchSmokeRunMachine.transition(state, event, payload, NOW);
          if (expected) {
            expect(r, `launchSmokeRun:${state}+${event}`).toMatchObject({ ok: true, state: expected });
          } else {
            expect(r, `launchSmokeRun:${state}+${event}`).toMatchObject({
              ok: false,
              reason: "illegal_transition"
            });
          }
        }
      }
    });

    it("rejects PASS when required steps are missing, blocked, failed, or positiveControl is set", () => {
      expect(
        launchSmokeRunMachine.transition("running", "PASS", { steps: ALL_PASSED_STEPS.slice(0, 3) }, NOW)
          .reason
      ).toBe("guard_failed");
      expect(
        launchSmokeRunMachine.transition(
          "running",
          "PASS",
          { steps: ALL_PASSED_STEPS, positiveControl: true },
          NOW
        ).reason
      ).toBe("guard_failed");
      expect(
        launchSmokeRunMachine.transition(
          "running",
          "PASS",
          {
            steps: [...ALL_PASSED_STEPS, { step: "step5_launch_readiness", required: false, status: "blocked" }]
          },
          NOW
        ).reason
      ).toBe("guard_failed");
      expect(
        launchSmokeRunMachine.transition(
          "running",
          "BLOCK",
          {
            steps: [
              { step: "step1_landing", required: true, status: "blocked" },
              ...ALL_PASSED_STEPS.slice(1)
            ]
          },
          NOW
        ).reason
      ).toBe("guard_failed");
    });
  });

  describe("launchFunnelMonitorMachine transition matrix", () => {
    it("declares expected states", () => {
      expect([...launchFunnelMonitorMachine.states].sort()).toEqual(
        Object.keys(MONITOR_EXPECTED).sort()
      );
    });

    it("enforces every state x event cell", () => {
      const payload = { consecutivePasses: 2, recoveryThreshold: 1 };
      for (const state of launchFunnelMonitorMachine.states) {
        for (const event of launchFunnelMonitorMachine.events) {
          const expected = MONITOR_EXPECTED[state][event];
          const r = launchFunnelMonitorMachine.transition(state, event, payload, NOW);
          if (expected) {
            expect(r, `launchFunnelMonitor:${state}+${event}`).toMatchObject({
              ok: true,
              state: expected
            });
          } else {
            expect(r, `launchFunnelMonitor:${state}+${event}`).toMatchObject({
              ok: false,
              reason: "illegal_transition"
            });
          }
        }
      }
    });

    it("guards CONFIRM_RECOVERY against recoveryThreshold", () => {
      expect(
        launchFunnelMonitorMachine.transition(
          "recovering",
          "CONFIRM_RECOVERY",
          { consecutivePasses: 1, recoveryThreshold: 2 },
          NOW
        ).reason
      ).toBe("guard_failed");
      expect(
        launchFunnelMonitorMachine.transition(
          "recovering",
          "CONFIRM_RECOVERY",
          { consecutivePasses: 2, recoveryThreshold: 2 },
          NOW
        )
      ).toMatchObject({ ok: true, state: "healthy" });
    });
  });

  describe("deriveLaunchSmokeRunState & reconcileFunnelMonitor invariants", () => {
    it("derives pending, running, aborted (expired lease), blocked, failed, and passed deterministically", () => {
      expect(deriveLaunchSmokeRunState({ steps: ALL_PASSED_STEPS.slice(0, 2) }, NOW)).toEqual({
        status: "pending",
        missingRequiredSteps: ["step3_calculation", "step4_dossier"]
      });

      expect(deriveLaunchSmokeRunState({ steps: [], lease }, NOW)).toMatchObject({
        status: "running",
        owner: "smoke-runner-1"
      });

      expect(deriveLaunchSmokeRunState({ steps: [], lease }, NOW + 60_000)).toMatchObject({
        status: "aborted",
        reason: "lease_expired"
      });

      expect(
        deriveLaunchSmokeRunState(
          { steps: [...ALL_PASSED_STEPS, { step: "step5_launch_readiness", required: false, status: "blocked" }] },
          NOW
        ).status
      ).toBe("blocked");

      expect(
        deriveLaunchSmokeRunState({ steps: ALL_PASSED_STEPS, positiveControl: true }, NOW)
      ).toMatchObject({ status: "failed", reason: "positive_control" });

      expect(deriveLaunchSmokeRunState({ steps: ALL_PASSED_STEPS }, NOW)).toEqual({
        status: "passed",
        missingRequiredSteps: []
      });
    });

    it("normalizes legacy v1 monitor state to schema v2", () => {
      expect(normalizeMonitorState(null)).toEqual({
        schemaVersion: LAUNCH_SMOKE_SCHEMA_VERSION,
        status: "unknown",
        consecutiveFailures: 0,
        consecutivePasses: 0,
        lastFailedStep: null,
        lastAlertAtMs: null,
        lastRunAtMs: null,
        lastRunState: null
      });

      expect(
        normalizeMonitorState({ last_status: "ok", last_err: "", timestamp: 1700000000 })
      ).toMatchObject({
        schemaVersion: 2,
        status: "healthy",
        lastRunState: "passed",
        lastRunAtMs: 1700000000000
      });

      expect(
        normalizeMonitorState({ last_status: "fail", last_err: "step2_auth", timestamp: 1700000000 })
      ).toMatchObject({
        schemaVersion: 2,
        status: "failing",
        consecutiveFailures: 1,
        lastFailedStep: "step2_auth",
        lastRunState: "failed"
      });
    });

    it("reconciles alerts with cooldown deduplication, step-change escalation, positive-control isolation, and recovery", () => {
      const s1 = reconcileFunnelMonitor(
        null,
        { runState: "failed", failedStep: "step2_auth" },
        { now: 10_000, alertCooldownMs: 60_000 }
      );
      expect(s1.nextStatus).toBe("failing");
      expect(s1.alertAction).toBe("dispatch_critical");
      expect(s1.persistState).toBe(true);

      // Same step inside cooldown -> deduplicated
      const s2 = reconcileFunnelMonitor(
        s1.nextState,
        { runState: "failed", failedStep: "step2_auth" },
        { now: 20_000, alertCooldownMs: 60_000 }
      );
      expect(s2.alertAction).toBe("none");
      expect(s2.nextState.consecutiveFailures).toBe(2);

      // Different failing step inside cooldown -> alerts immediately
      const s3 = reconcileFunnelMonitor(
        s2.nextState,
        { runState: "failed", failedStep: "step4_dossier" },
        { now: 25_000, alertCooldownMs: 60_000 }
      );
      expect(s3.alertAction).toBe("dispatch_critical");
      expect(s3.reason).toBe("failed_step_changed");

      // Cooldown elapsed -> alerts again
      const s4 = reconcileFunnelMonitor(
        s3.nextState,
        { runState: "failed", failedStep: "step4_dossier" },
        { now: 90_000, alertCooldownMs: 60_000 }
      );
      expect(s4.alertAction).toBe("dispatch_critical");
      expect(s4.reason).toBe("alert_cooldown_elapsed");

      // Recovery -> emits dispatch_recovery and resets counters
      const s5 = reconcileFunnelMonitor(
        s4.nextState,
        { runState: "passed" },
        { now: 100_000, alertCooldownMs: 60_000 }
      );
      expect(s5.nextStatus).toBe("healthy");
      expect(s5.alertAction).toBe("dispatch_recovery");
      expect(s5.nextState.consecutiveFailures).toBe(0);

      // Positive control never mutates healthy monitor state
      const pc = reconcileFunnelMonitor(
        s5.nextState,
        { runState: "failed", failedStep: "step3_calculation", isPositiveControl: true },
        { now: 110_000 }
      );
      expect(pc.persistState).toBe(false);
      expect(pc.alertAction).toBe("dispatch_critical");
      expect(pc.nextState).toEqual(s5.nextState);
    });
  });
});
