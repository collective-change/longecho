import { describe, it, expect } from "vitest";
import {
  onboardingMachine,
  deriveOnboardingState,
  ONBOARDING_STEP_KEYS
} from "@/core/fsm";

const EXPECTED_TABLE = {
  not_started: {
    PROGRESS: "in_progress",
    COMPLETE: "completed",
    DISMISS: "dismissed"
  },
  in_progress: {
    PROGRESS: "in_progress",
    MODEL_EDITED: "baseline_stale",
    COMPLETE: "completed",
    DISMISS: "dismissed"
  },
  baseline_stale: {
    RECALCULATE: "in_progress",
    COMPLETE: "completed",
    DISMISS: "dismissed"
  },
  completed: {
    MODEL_EDITED: "baseline_stale",
    REOPEN: "in_progress",
    DISMISS: "dismissed"
  },
  dismissed: {
    RESTORE: "in_progress"
  }
};

describe("todo585: onboardingMachine & deriveOnboardingState", () => {
  it("declares the exact expected state transition matrix", () => {
    expect([...onboardingMachine.states].sort()).toEqual(Object.keys(EXPECTED_TABLE).sort());
    for (const state of onboardingMachine.states) {
      for (const event of onboardingMachine.events) {
        const expectedTarget = EXPECTED_TABLE[state][event];
        const res = onboardingMachine.transition(state, event);
        if (expectedTarget) {
          expect(res, `${state}+${event}`).toMatchObject({ ok: true, state: expectedTarget });
        } else {
          expect(res, `${state}+${event}`).toMatchObject({ ok: false, reason: "illegal_transition" });
        }
      }
    }
    expect(onboardingMachine.transition("unknown", "PROGRESS").reason).toBe("unknown_state");
    expect(onboardingMachine.transition("not_started", "NOPE").ok).toBe(false);
    expect(onboardingMachine.assertTransition("not_started", "PROGRESS")).toBe("in_progress");
    expect(() => onboardingMachine.assertTransition("dismissed", "PROGRESS")).toThrow();
  });

  it("derives not_started, in_progress, baseline_stale, completed, and dismissed invariants", () => {
    expect(ONBOARDING_STEP_KEYS).toEqual([
      "hourlyCost",
      "addFactors",
      "closeModel",
      "calculate",
      "addAction",
      "compare"
    ]);

    expect(deriveOnboardingState({})).toEqual({
      status: "not_started",
      doneCount: 0,
      totalSteps: 6,
      allDone: false,
      staleBaseline: false,
      nextStepKey: "hourlyCost",
      stepCompletion: {
        hourlyCost: false,
        addFactors: false,
        closeModel: false,
        calculate: false,
        addAction: false,
        compare: false
      }
    });

    const partial = deriveOnboardingState({
      steps: { hourlyCost: true, addFactors: true },
      baselineStatus: "uncalculated"
    });
    expect(partial.status).toBe("in_progress");
    expect(partial.doneCount).toBe(2);
    expect(partial.nextStepKey).toBe("closeModel");

    // Invariant: stale baseline invalidates calculate even if raw step flag was true
    const stale = deriveOnboardingState({
      steps: {
        hourlyCost: true,
        addFactors: true,
        closeModel: true,
        calculate: true,
        addAction: true,
        compare: true
      },
      baselineStatus: "stale"
    });
    expect(stale.status).toBe("baseline_stale");
    expect(stale.staleBaseline).toBe(true);
    expect(stale.allDone).toBe(false);
    expect(stale.doneCount).toBe(5);
    expect(stale.stepCompletion.calculate).toBe(false);
    expect(stale.nextStepKey).toBe("calculate");

    const completed = deriveOnboardingState({
      steps: {
        hourlyCost: true,
        addFactors: true,
        closeModel: true,
        calculate: true,
        addAction: true,
        compare: true
      },
      baselineStatus: "succeeded"
    });
    expect(completed.status).toBe("completed");
    expect(completed.allDone).toBe(true);
    expect(completed.doneCount).toBe(6);
    expect(completed.nextStepKey).toBeNull();

    const dismissed = deriveOnboardingState({
      steps: { hourlyCost: true },
      baselineStatus: "stale",
      dismissed: true
    });
    expect(dismissed.status).toBe("dismissed");
    expect(dismissed.staleBaseline).toBe(true);
  });
});
