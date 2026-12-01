import { describe, it, expect } from "vitest";
import * as fsm from "@/core/fsm";
import {
  situationMachine,
  deriveSituationState,
  nextSituationState
} from "@/core/fsm/machines/situation";

describe("situationMachine FSM", () => {
  it("is exported from src/core/fsm/index.js", () => {
    expect(fsm.situationMachine).toBe(situationMachine);
    expect(fsm.deriveSituationState).toBe(deriveSituationState);
    expect(fsm.nextSituationState).toBe(nextSituationState);
  });

  it("declares the exact lifecycle states and initial state", () => {
    expect(situationMachine.id).toBe("situation");
    expect(situationMachine.initial).toBe("draft");
    expect([...situationMachine.states]).toEqual(["draft", "active", "archived"]);
    expect([...situationMachine.events].sort()).toEqual(["ACTIVATE", "ARCHIVE", "REOPEN"]);
    expect(situationMachine.isTerminal("draft")).toBe(false);
    expect(situationMachine.isTerminal("active")).toBe(false);
    expect(situationMachine.isTerminal("archived")).toBe(false);
  });

  it("supports all valid lifecycle transitions", () => {
    // draft -> active via ACTIVATE
    expect(situationMachine.transition("draft", "ACTIVATE")).toMatchObject({
      ok: true,
      from: "draft",
      event: "ACTIVATE",
      state: "active"
    });
    expect(nextSituationState("draft", "ACTIVATE")).toBe("active");
    expect(situationMachine.assertTransition("draft", "ACTIVATE")).toBe("active");

    // active -> archived via ARCHIVE
    expect(situationMachine.transition("active", "ARCHIVE")).toMatchObject({
      ok: true,
      from: "active",
      event: "ARCHIVE",
      state: "archived"
    });
    expect(nextSituationState("active", "ARCHIVE")).toBe("archived");
    expect(situationMachine.assertTransition("active", "ARCHIVE")).toBe("archived");

    // archived -> active via REOPEN
    expect(situationMachine.transition("archived", "REOPEN")).toMatchObject({
      ok: true,
      from: "archived",
      event: "REOPEN",
      state: "active"
    });
    expect(nextSituationState("archived", "REOPEN")).toBe("active");
    expect(situationMachine.assertTransition("archived", "REOPEN")).toBe("active");
  });

  it("rejects all invalid transitions without throwing", () => {
    const invalidPairs = [
      ["draft", "ARCHIVE"],
      ["draft", "REOPEN"],
      ["active", "ACTIVATE"],
      ["active", "REOPEN"],
      ["archived", "ACTIVATE"],
      ["archived", "ARCHIVE"],
      ["draft", "UNKNOWN_EVENT"],
      ["active", "DELETE"]
    ];

    for (const [state, event] of invalidPairs) {
      const res = situationMachine.transition(state, event);
      expect(res, `${state} + ${event}`).toMatchObject({
        ok: false,
        reason: "illegal_transition",
        from: state,
        event
      });
      expect(situationMachine.can(state, event)).toBe(false);
      expect(nextSituationState(state, event)).toBeNull();
      expect(() => situationMachine.assertTransition(state, event)).toThrow();
    }
  });

  it("rejects unknown states cleanly", () => {
    expect(situationMachine.isState("nonexistent")).toBe(false);
    expect(situationMachine.transition("nonexistent", "ACTIVATE")).toMatchObject({
      ok: false,
      reason: "unknown_state",
      from: "nonexistent",
      event: "ACTIVATE"
    });
    expect(nextSituationState("nonexistent", "ACTIVATE")).toBeNull();
    expect(() => situationMachine.assertTransition("nonexistent", "ACTIVATE")).toThrow(
      /unknown_state/
    );
  });

  it("derives situation state from explicit status, machine state, timestamps, and defaults", () => {
    // Explicit status takes precedence
    expect(deriveSituationState({ status: "draft" })).toBe("draft");
    expect(deriveSituationState({ status: "active" })).toBe("active");
    expect(deriveSituationState({ status: "archived" })).toBe("archived");

    // Stored machine state object fallback
    expect(deriveSituationState({ situationMchState: { value: "active" } })).toBe("active");
    expect(deriveSituationState({ situationMchState: { value: "archived" } })).toBe("archived");

    // Invalid explicit status falls through to artifacts/default
    expect(deriveSituationState({ status: "bogus" })).toBe("draft");
    expect(deriveSituationState({ status: "bogus", archived: true })).toBe("archived");

    // Timestamp artifact derivation
    expect(deriveSituationState({ activatedAt: 1000 })).toBe("active");
    expect(deriveSituationState({ activatedAt: 1000, archivedAt: 2000 })).toBe("archived");
    expect(
      deriveSituationState({ activatedAt: 1000, archivedAt: 2000, reopenedAt: 3000 })
    ).toBe("active");
    expect(
      deriveSituationState({ activatedAt: 1000, archivedAt: 4000, reopenedAt: 3000 })
    ).toBe("archived");

    // Missing / null / empty defaults to initial ("draft")
    expect(deriveSituationState({})).toBe("draft");
    expect(deriveSituationState(null)).toBe("draft");
    expect(deriveSituationState(undefined)).toBe("draft");
  });
});
