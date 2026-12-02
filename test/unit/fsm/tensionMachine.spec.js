import { describe, it, expect } from "vitest";
import * as fsm from "@/core/fsm";
import {
  tensionMachine,
  deriveTensionState,
  nextTensionState
} from "@/core/fsm/machines/tension";

describe("tensionMachine FSM (Holacracy lifecycle)", () => {
  it("is exported from src/core/fsm/index.js", () => {
    expect(fsm.tensionMachine).toBe(tensionMachine);
    expect(fsm.deriveTensionState).toBe(deriveTensionState);
    expect(fsm.nextTensionState).toBe(nextTensionState);
  });

  it("declares the exact Holacracy lifecycle states and initial state", () => {
    expect(tensionMachine.id).toBe("tension");
    expect(tensionMachine.initial).toBe("draft");
    expect([...tensionMachine.states]).toEqual(["draft", "active", "resolved", "archived"]);
    expect([...tensionMachine.events].sort()).toEqual([
      "ACTIVATE",
      "ARCHIVE",
      "REOPEN",
      "RESOLVE"
    ]);
    expect(tensionMachine.isTerminal("draft")).toBe(false);
    expect(tensionMachine.isTerminal("active")).toBe(false);
    expect(tensionMachine.isTerminal("resolved")).toBe(false);
    expect(tensionMachine.isTerminal("archived")).toBe(false);
  });

  it("supports all valid Holacracy lifecycle transitions", () => {
    // draft -> active via ACTIVATE
    expect(tensionMachine.transition("draft", "ACTIVATE")).toMatchObject({
      ok: true,
      from: "draft",
      event: "ACTIVATE",
      state: "active"
    });
    expect(nextTensionState("draft", "ACTIVATE")).toBe("active");
    expect(tensionMachine.assertTransition("draft", "ACTIVATE")).toBe("active");

    // active -> resolved via RESOLVE
    expect(tensionMachine.transition("active", "RESOLVE")).toMatchObject({
      ok: true,
      from: "active",
      event: "RESOLVE",
      state: "resolved"
    });
    expect(nextTensionState("active", "RESOLVE")).toBe("resolved");
    expect(tensionMachine.assertTransition("active", "RESOLVE")).toBe("resolved");

    // resolved -> active via REOPEN
    expect(tensionMachine.transition("resolved", "REOPEN")).toMatchObject({
      ok: true,
      from: "resolved",
      event: "REOPEN",
      state: "active"
    });
    expect(nextTensionState("resolved", "REOPEN")).toBe("active");

    // resolved -> archived via ARCHIVE
    expect(tensionMachine.transition("resolved", "ARCHIVE")).toMatchObject({
      ok: true,
      from: "resolved",
      event: "ARCHIVE",
      state: "archived"
    });
    expect(nextTensionState("resolved", "ARCHIVE")).toBe("archived");

    // active -> archived via ARCHIVE
    expect(tensionMachine.transition("active", "ARCHIVE")).toMatchObject({
      ok: true,
      from: "active",
      event: "ARCHIVE",
      state: "archived"
    });
    expect(nextTensionState("active", "ARCHIVE")).toBe("archived");

    // archived -> active via REOPEN
    expect(tensionMachine.transition("archived", "REOPEN")).toMatchObject({
      ok: true,
      from: "archived",
      event: "REOPEN",
      state: "active"
    });
    expect(nextTensionState("archived", "REOPEN")).toBe("active");
    expect(tensionMachine.assertTransition("archived", "REOPEN")).toBe("active");
  });

  it("rejects all invalid transitions without throwing", () => {
    const invalidPairs = [
      ["draft", "RESOLVE"],
      ["draft", "ARCHIVE"],
      ["draft", "REOPEN"],
      ["active", "ACTIVATE"],
      ["active", "REOPEN"],
      ["resolved", "ACTIVATE"],
      ["resolved", "RESOLVE"],
      ["archived", "ACTIVATE"],
      ["archived", "RESOLVE"],
      ["archived", "ARCHIVE"],
      ["draft", "UNKNOWN_EVENT"],
      ["active", "DELETE"]
    ];

    for (const [state, event] of invalidPairs) {
      const res = tensionMachine.transition(state, event);
      expect(res, `${state} + ${event}`).toMatchObject({
        ok: false,
        reason: "illegal_transition",
        from: state,
        event
      });
      expect(tensionMachine.can(state, event)).toBe(false);
      expect(nextTensionState(state, event)).toBeNull();
      expect(() => tensionMachine.assertTransition(state, event)).toThrow();
    }
  });

  it("rejects unknown states cleanly", () => {
    expect(tensionMachine.isState("nonexistent")).toBe(false);
    expect(tensionMachine.transition("nonexistent", "ACTIVATE")).toMatchObject({
      ok: false,
      reason: "unknown_state",
      from: "nonexistent",
      event: "ACTIVATE"
    });
    expect(nextTensionState("nonexistent", "ACTIVATE")).toBeNull();
    expect(() => tensionMachine.assertTransition("nonexistent", "ACTIVATE")).toThrow(
      /unknown_state/
    );
  });

  it("derives tension state from explicit status, machine state, legacy flags, timestamps, and defaults", () => {
    // Explicit status takes precedence
    expect(deriveTensionState({ status: "draft" })).toBe("draft");
    expect(deriveTensionState({ status: "active" })).toBe("active");
    expect(deriveTensionState({ status: "resolved" })).toBe("resolved");
    expect(deriveTensionState({ status: "archived" })).toBe("archived");

    // Stored machine state object fallback (current and legacy situationMchState)
    expect(deriveTensionState({ tensionMchState: { value: "active" } })).toBe("active");
    expect(deriveTensionState({ tensionMchState: { value: "resolved" } })).toBe("resolved");
    expect(deriveTensionState({ situationMchState: { value: "archived" } })).toBe("archived");

    // Invalid explicit status falls through to artifacts/default
    expect(deriveTensionState({ status: "bogus" })).toBe("draft");
    expect(deriveTensionState({ status: "bogus", archived: true })).toBe("archived");
    expect(deriveTensionState({ status: "bogus", resolved: true })).toBe("resolved");

    // Timestamp artifact derivation
    expect(deriveTensionState({ activatedAt: 1000 })).toBe("active");
    expect(deriveTensionState({ activatedAt: 1000, resolvedAt: 2000 })).toBe("resolved");
    expect(deriveTensionState({ activatedAt: 1000, archivedAt: 2000 })).toBe("archived");
    expect(
      deriveTensionState({ activatedAt: 1000, resolvedAt: 2000, reopenedAt: 3000 })
    ).toBe("active");
    expect(
      deriveTensionState({ activatedAt: 1000, archivedAt: 2000, reopenedAt: 3000 })
    ).toBe("active");
    expect(
      deriveTensionState({ activatedAt: 1000, archivedAt: 4000, reopenedAt: 3000 })
    ).toBe("archived");
    expect(
      deriveTensionState({ activatedAt: 1000, resolvedAt: 4000, reopenedAt: 3000 })
    ).toBe("resolved");

    // Missing / null / empty defaults to initial ("draft")
    expect(deriveTensionState({})).toBe("draft");
    expect(deriveTensionState(null)).toBe("draft");
    expect(deriveTensionState(undefined)).toBe("draft");
  });
});
