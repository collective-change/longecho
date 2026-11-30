import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  computeAiUsageProjection,
  publishAiUsageProjection
} from "./aiUsageProjection";

const ts = (iso: string) => ({ toDate: () => new Date(iso) });

test("projection counts distinct UTC days and exposes no row content", () => {
  const p = computeAiUsageProjection(
    [
      { createdAt: ts("2026-11-01T01:00:00Z") },
      { createdAt: ts("2026-11-01T23:00:00Z") },
      { createdAt: ts("2026-11-03T00:00:00Z") },
      {}
    ],
    new Date("2026-12-01T00:00:00Z")
  );
  assert.equal(p.distinctDays, 2);
  assert.deepEqual(p.days, ["2026-11-01", "2026-11-03"]);
  assert.equal(p.rowCount, 4);
  assert.deepEqual(Object.keys(p).sort(), ["days", "distinctDays", "rowCount", "source", "updatedAt"]);
});

test("projection is zero for no rows", () => {
  assert.equal(computeAiUsageProjection([]).distinctDays, 0);
});

test("publish writes projections/aiUsage in the ops db", async () => {
  const calls: unknown[] = [];
  const opsDb = {
    collection: (c: string) => ({
      doc: (d: string) => ({
        set: async (v: unknown) => {
          calls.push([c, d, v]);
        }
      })
    })
  };
  const src = {
    collection: () => ({
      select: () => ({
        get: async () => ({ docs: [{ data: () => ({ createdAt: ts("2026-11-05T10:00:00Z") }) }] })
      })
    })
  };
  const p = await publishAiUsageProjection(src as never, opsDb as never);
  assert.deepEqual(calls, [["projections", "aiUsage", p]]);
  assert.equal(p.distinctDays, 1);
});
