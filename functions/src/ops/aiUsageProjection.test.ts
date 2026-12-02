import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import {
  computeAiUsageProjection,
  isOpsProjectionSecretEnabled,
  publishAiUsageProjection,
  runScheduledAiUsageProjection
} from "./aiUsageProjection";

const ts = (iso: string) => ({ toDate: () => new Date(iso) });

function loadFunctionsManifest(flagValue?: string): {
  params: string[];
  publishAiUsageDaysSecrets: string[];
} {
  const functionsDir = path.resolve(__dirname, "../..");
  const env = { ...process.env };
  if (flagValue === undefined) {
    delete env.ENABLE_OPS_PROJECTION_SECRET;
  } else {
    env.ENABLE_OPS_PROJECTION_SECRET = flagValue;
  }
  const loaderPath = path.join(
    functionsDir,
    "node_modules",
    "firebase-functions",
    "lib",
    "runtime",
    "loader.js"
  );
  const script = [
    "const loader = require(process.argv[2]);",
    "loader.loadStack(process.argv[1]).then((stack) => {",
    "  const params = (stack.params || []).map((p) => p.name);",
    "  const ep = stack.endpoints.publishAiUsageDays || {};",
    "  const secrets = (ep.secretEnvironmentVariables || []).map((s) => s.key);",
    "  process.stdout.write(JSON.stringify({ params, publishAiUsageDaysSecrets: secrets }));",
    "}).catch((err) => { console.error(err); process.exit(1); });"
  ].join(" ");
  const out = execFileSync(process.execPath, ["-e", script, functionsDir, loaderPath], {
    cwd: functionsDir,
    env,
    encoding: "utf8"
  });
  return JSON.parse(out) as { params: string[]; publishAiUsageDaysSecrets: string[] };
}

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

test("isOpsProjectionSecretEnabled only enables when ENABLE_OPS_PROJECTION_SECRET === 'true'", () => {
  assert.equal(isOpsProjectionSecretEnabled({}), false);
  assert.equal(isOpsProjectionSecretEnabled({ ENABLE_OPS_PROJECTION_SECRET: "false" }), false);
  assert.equal(isOpsProjectionSecretEnabled({ ENABLE_OPS_PROJECTION_SECRET: "1" }), false);
  assert.equal(isOpsProjectionSecretEnabled({ ENABLE_OPS_PROJECTION_SECRET: "true" }), true);
});

test("runScheduledAiUsageProjection skips cleanly when secret is missing or blank", async () => {
  let dbFactoryCalled = false;
  const res = await runScheduledAiUsageProjection({
    resolveKey: () => "   ",
    getSourceDb: () => {
      dbFactoryCalled = true;
      return {} as never;
    },
    getOpsDbFn: () => {
      dbFactoryCalled = true;
      return {} as never;
    }
  });
  assert.deepEqual(res, { published: false, skipped: true, reason: "missing_secret" });
  assert.equal(dbFactoryCalled, false);
});

test("runScheduledAiUsageProjection skips cleanly when secret is invalid JSON", async () => {
  for (const invalidValue of ["{not-json", "null", "123", "[]"]) {
    let dbFactoryCalled = false;
    const res = await runScheduledAiUsageProjection({
      resolveKey: () => invalidValue,
      getSourceDb: () => {
        dbFactoryCalled = true;
        return {} as never;
      },
      getOpsDbFn: () => {
        dbFactoryCalled = true;
        return {} as never;
      }
    });
    assert.deepEqual(res, { published: false, skipped: true, reason: "invalid_secret_json" });
    assert.equal(dbFactoryCalled, false);
  }
});

test("runScheduledAiUsageProjection publishes projection when valid JSON key is provided", async () => {
  const writes: unknown[] = [];
  let receivedKey = "";
  const src = {
    collection: () => ({
      select: () => ({
        get: async () => ({ docs: [{ data: () => ({ createdAt: ts("2026-11-08T12:00:00Z") }) }] })
      })
    })
  };
  const opsDb = {
    collection: (c: string) => ({
      doc: (d: string) => ({
        set: async (v: unknown) => {
          writes.push([c, d, v]);
        }
      })
    })
  };
  const keyJson = JSON.stringify({ project_id: "longecho-ops", client_email: "sa@example.com" });
  const res = await runScheduledAiUsageProjection({
    resolveKey: () => keyJson,
    getSourceDb: () => src as never,
    getOpsDbFn: (k: string) => {
      receivedKey = k;
      return opsDb as never;
    },
    now: new Date("2026-12-01T00:00:00Z")
  });
  assert.equal(res.published, true);
  if (res.published) {
    assert.equal(res.projection.distinctDays, 1);
    assert.deepEqual(res.projection.days, ["2026-11-08"]);
    assert.deepEqual(writes, [["projections", "aiUsage", res.projection]]);
  }
  assert.equal(receivedKey, keyJson);
});

test("compiled functions manifest omits OPS_PROJECTION_WRITER_KEY by default and binds it when enabled", () => {
  const defaultManifest = loadFunctionsManifest(undefined);
  assert.equal(defaultManifest.params.includes("OPS_PROJECTION_WRITER_KEY"), false);
  assert.deepEqual(defaultManifest.publishAiUsageDaysSecrets, []);

  const disabledManifest = loadFunctionsManifest("false");
  assert.equal(disabledManifest.params.includes("OPS_PROJECTION_WRITER_KEY"), false);
  assert.deepEqual(disabledManifest.publishAiUsageDaysSecrets, []);

  const enabledManifest = loadFunctionsManifest("true");
  assert.equal(enabledManifest.params.includes("OPS_PROJECTION_WRITER_KEY"), true);
  assert.deepEqual(enabledManifest.publishAiUsageDaysSecrets, ["OPS_PROJECTION_WRITER_KEY"]);
});
