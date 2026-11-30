import { createMachine } from "../harness";

// Action lifecycle, migrated from the legacy xstate machine (same states/events).
export const actionMachine = createMachine({
  id: "action",
  initial: "initiating",
  states: {
    initiating: {
      on: { CANCEL: "canceled", APPROVAL_NOT_NEEDED: "eligible", REQUEST_APPROVAL: "to_approve" }
    },
    eligible: { on: { CANCEL: "canceled", FINISH: "done", APPROVAL_NEEDED: "initiating" } },
    to_approve: { on: { REJECT: "rejected", APPROVE: "approved" } },
    rejected: { on: { REQUEST_APPROVAL: "to_approve" } },
    approved: {
      on: { APPROVAL_NEEDED: "initiating", REQUEST_CANCELLATION: "cancellation_requested", FINISH: "done" }
    },
    cancellation_requested: { on: { APPROVE_CANCELLATION: "canceled", REJECT_CANCELLATION: "approved" } },
    canceled: { on: { REVIVE: "eligible" } },
    done: { on: { REVERT_FINISH: "eligible" } }
  }
});

// Derived reader: the stored legacy { value } wins when valid; a legacy
// `completed` flag with no stored state reads as done.
export function deriveActionState(action) {
  const stored = action && action.actionMchState && action.actionMchState.value;
  if (actionMachine.isState(stored)) return stored;
  if (action && action.completed === true) return "done";
  return actionMachine.initial;
}

export function nextActionState(state, event) {
  const r = actionMachine.transition(state, event);
  return r.ok ? r.state : null;
}
