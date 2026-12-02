import { createMachine } from "../harness";

// Holacracy Tension lifecycle: dynamic gap between "what is" and "what could be".
// - draft: initial sensing of a tension before active governance/operational response
// - active: live tension actively inspiring actions or counterfactual analysis
// - resolved: gap closed / tension processed (can be reopened if it resurfaces)
// - archived: superseded or historical tension (can be reopened)
export const tensionMachine = createMachine({
  id: "tension",
  initial: "draft",
  states: {
    draft: { on: { ACTIVATE: "active" } },
    active: { on: { RESOLVE: "resolved", ARCHIVE: "archived" } },
    resolved: { on: { REOPEN: "active", ARCHIVE: "archived" } },
    archived: { on: { REOPEN: "active" } }
  }
});

/**
 * Derive lifecycle state from a Tension record.
 * Precedence:
 * 1. Valid explicit `status` (or `tensionMchState.value`, or legacy `situationMchState.value`).
 * 2. Legacy/artifact flags (`archived`, `resolved`) and timestamps (`archivedAt`, `resolvedAt`, `reopenedAt`, `activatedAt`).
 * 3. Initial state (`draft`).
 */
export function deriveTensionState(tension) {
  if (!tension || typeof tension !== "object") {
    return tensionMachine.initial;
  }

  const stored =
    (typeof tension.status === "string" && tension.status) ||
    (tension.tensionMchState && tension.tensionMchState.value) ||
    (tension.situationMchState && tension.situationMchState.value);
  if (tensionMachine.isState(stored)) {
    return stored;
  }

  if (tension.archived === true) {
    return "archived";
  }

  if (tension.resolved === true) {
    return "resolved";
  }

  if (
    Number.isFinite(tension.archivedAt) &&
    !(Number.isFinite(tension.reopenedAt) && tension.reopenedAt >= tension.archivedAt)
  ) {
    return "archived";
  }

  if (
    Number.isFinite(tension.resolvedAt) &&
    !(Number.isFinite(tension.reopenedAt) && tension.reopenedAt >= tension.resolvedAt)
  ) {
    return "resolved";
  }

  if (Number.isFinite(tension.activatedAt) || Number.isFinite(tension.reopenedAt)) {
    return "active";
  }

  return tensionMachine.initial;
}

export function nextTensionState(state, event) {
  const r = tensionMachine.transition(state, event);
  return r.ok ? r.state : null;
}
