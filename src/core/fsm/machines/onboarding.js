import { createMachine } from "../harness";

export const ONBOARDING_STEP_KEYS = Object.freeze([
  "hourlyCost",
  "addFactors",
  "closeModel",
  "calculate",
  "addAction",
  "compare"
]);

export const onboardingMachine = createMachine({
  id: "onboarding",
  initial: "not_started",
  states: {
    not_started: {
      on: {
        PROGRESS: "in_progress",
        COMPLETE: "completed",
        DISMISS: "dismissed"
      }
    },
    in_progress: {
      on: {
        PROGRESS: "in_progress",
        MODEL_EDITED: "baseline_stale",
        COMPLETE: "completed",
        DISMISS: "dismissed"
      }
    },
    baseline_stale: {
      on: {
        RECALCULATE: "in_progress",
        COMPLETE: "completed",
        DISMISS: "dismissed"
      }
    },
    completed: {
      on: {
        MODEL_EDITED: "baseline_stale",
        REOPEN: "in_progress",
        DISMISS: "dismissed"
      }
    },
    dismissed: {
      on: {
        RESTORE: "in_progress"
      }
    }
  }
});

/**
 * Derive first-run onboarding state deterministically from checklist step completions,
 * baseline calculation status, and dismissal flag.
 *
 * Invariant: Step 4 (`calculate`) is only complete when `baselineStatus === "succeeded"`.
 */
export function deriveOnboardingState(artifacts = {}) {
  const safe = artifacts && typeof artifacts === "object" ? artifacts : {};
  const rawSteps = safe.steps && typeof safe.steps === "object" ? safe.steps : {};
  const baselineStatus = typeof safe.baselineStatus === "string" ? safe.baselineStatus : "uncalculated";
  const dismissed = Boolean(safe.dismissed);

  const stepCompletion = {};
  let doneCount = 0;
  let firstIncomplete = null;

  for (const key of ONBOARDING_STEP_KEYS) {
    const isDone =
      key === "calculate"
        ? Boolean(rawSteps.calculate) && baselineStatus === "succeeded"
        : Boolean(rawSteps[key]);
    stepCompletion[key] = isDone;
    if (isDone) {
      doneCount += 1;
    } else if (firstIncomplete === null) {
      firstIncomplete = key;
    }
  }

  const totalSteps = ONBOARDING_STEP_KEYS.length;
  const allDone = doneCount === totalSteps;
  const staleBaseline = baselineStatus === "stale";
  const nextStepKey = staleBaseline ? "calculate" : allDone ? null : firstIncomplete;

  let status;
  if (dismissed) {
    status = "dismissed";
  } else if (allDone) {
    status = "completed";
  } else if (staleBaseline) {
    status = "baseline_stale";
  } else if (doneCount === 0) {
    status = "not_started";
  } else {
    status = "in_progress";
  }

  return {
    status,
    doneCount,
    totalSteps,
    allDone,
    staleBaseline,
    nextStepKey,
    stepCompletion
  };
}
