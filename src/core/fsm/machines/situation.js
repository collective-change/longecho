import { createMachine } from "../harness";

// Situation lifecycle: living representation of observed reality & understanding.
// - draft: initial formulation of an observed situation
// - active: current live, evolving understanding of reality
// - archived: superseded or historical snapshot (can be reopened)
export const situationMachine = createMachine({
  id: "situation",
  initial: "draft",
  states: {
    draft: { on: { ACTIVATE: "active" } },
    active: { on: { ARCHIVE: "archived" } },
    archived: { on: { REOPEN: "active" } }
  }
});

/**
 * Derive lifecycle state from a Situation record.
 * Precedence:
 * 1. Valid explicit `status` (or `situationMchState.value`) when stored.
 * 2. Legacy/artifact flags & timestamps (`archived`, `archivedAt`, `reopenedAt`, `activatedAt`).
 * 3. Initial state (`draft`).
 */
export function deriveSituationState(situation) {
  if (!situation || typeof situation !== "object") {
    return situationMachine.initial;
  }

  const stored =
    (typeof situation.status === "string" && situation.status) ||
    (situation.situationMchState && situation.situationMchState.value);
  if (situationMachine.isState(stored)) {
    return stored;
  }

  if (situation.archived === true) {
    return "archived";
  }

  if (
    Number.isFinite(situation.archivedAt) &&
    !(Number.isFinite(situation.reopenedAt) && situation.reopenedAt >= situation.archivedAt)
  ) {
    return "archived";
  }

  if (Number.isFinite(situation.activatedAt) || Number.isFinite(situation.reopenedAt)) {
    return "active";
  }

  return situationMachine.initial;
}

export function nextSituationState(state, event) {
  const r = situationMachine.transition(state, event);
  return r.ok ? r.state : null;
}
