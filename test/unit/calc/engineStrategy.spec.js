// @vitest-environment node
//
// The engine and strategies run directly: no Worker, no onmessage, no
// Firebase mocks, no browser globals.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createCalcEngine } from "@/workers/calc/engine";
import {
  calculationStrategies,
  getCalculationStrategy,
  runCalculation
} from "@/workers/calc/strategies";
import { node, message, FIXED_NOW } from "./harness.js";

function makeEngine() {
  const posted = [];
  const ports = {
    post: m => posted.push(structuredClone(m)),
    prepareEnvironment: vi.fn(),
    fetchActions: vi.fn(async () => []),
    openIdb: vi.fn(() => ({}))
  };
  return { engine: createCalcEngine(ports), posted, ports };
}

const nodes = () => [
  node("a", "2"),
  node("b", "$a * 10"),
  node("c", "$b + 1")
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIXED_NOW);
  for (const level of ["log", "table", "error", "warn"]) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("calc strategies", () => {
  it("registers the existing calculation types", () => {
    expect(Object.keys(calculationStrategies).sort()).toEqual([
      "actions",
      "baseline"
    ]);
    expect(getCalculationStrategy("nope")).toBeNull();
    expect(getCalculationStrategy("toString")).toBeNull();
  });

  it("does not run unknown calculation types", () => {
    const { engine, posted, ports } = makeEngine();
    expect(runCalculation(engine, { calculationType: "bogus" })).toBe(false);
    expect(runCalculation(engine, undefined)).toBe(false);
    expect(posted).toEqual([]);
    expect(ports.prepareEnvironment).not.toHaveBeenCalled();
  });

  it("calculates a baseline directly with exact numbers", () => {
    const { engine, posted, ports } = makeEngine();
    const ran = runCalculation(engine, message(nodes()));
    expect(ran).toBe(true);
    expect(ports.prepareEnvironment).toHaveBeenCalledTimes(1);

    const results = posted.find(m => m.resultsType === "baseline");
    expect(results).toBeDefined();
    expect(results.nodesValues.a.slice(0, 4)).toEqual([2, 2, 2, 2]);
    expect(results.nodesValues.b.slice(0, 4)).toEqual([20, 20, 20, 20]);
    expect(results.nodesValues.c.slice(0, 4)).toEqual([21, 21, 21, 21]);
  });

  it("reports formula errors through the post port, not Worker globals", () => {
    const { engine, posted } = makeEngine();
    expect(globalThis.postMessage).toBeUndefined();
    runCalculation(engine, message([node("a", "1 +")]));
    expect(posted.some(m => m && m.errorType)).toBe(true);
  });

  it("keeps engines independent of each other", () => {
    const one = makeEngine();
    const two = makeEngine();
    runCalculation(one.engine, message(nodes()));
    expect(two.posted).toEqual([]);
    expect(one.posted.length).toBeGreaterThan(0);
  });
});