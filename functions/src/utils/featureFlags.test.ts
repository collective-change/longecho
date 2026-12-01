import { test } from "node:test";
import assert from "node:assert/strict";
import {
  initFeatureFlags,
  resetFeatureFlags,
  isFeatureEnabled,
  bucketFor,
  hashString,
  CANARY_ORG_ID,
} from "./featureFlags";

test("unknown flag returns safe default and warns", () => {
  resetFeatureFlags();
  const msgs: string[] = [];
  initFeatureFlags({ flags: {}, logger: { warn: (m) => msgs.push(m) } });
  assert.equal(isFeatureEnabled("nope"), false);
  assert.equal(isFeatureEnabled("nope", {}, true), true);
  assert.ok(msgs.length > 0);
});

test("org whitelist, global override, environment", () => {
  initFeatureFlags({
    flags: {
      wl: { orgs: [CANARY_ORG_ID] },
      off: { enabled: false, orgs: [CANARY_ORG_ID] },
      dev: { enabled: true, environments: ["dev"] },
    },
  });
  assert.equal(isFeatureEnabled("wl", { orgId: CANARY_ORG_ID }), true);
  assert.equal(isFeatureEnabled("wl", { orgId: "x" }), false);
  assert.equal(isFeatureEnabled("off", { orgId: CANARY_ORG_ID }), false);
  assert.equal(isFeatureEnabled("dev"), false);
  resetFeatureFlags();
});

test("percentage rollout is deterministic and matches client hash", () => {
  initFeatureFlags({ flags: { f: { percentage: 30 } } });
  let on = 0;
  for (let i = 0; i < 2000; i++) {
    const c = { orgId: "org" + i };
    const r = isFeatureEnabled("f", c);
    assert.equal(isFeatureEnabled("f", c), r);
    if (r) on++;
  }
  assert.ok(on / 2000 > 0.25 && on / 2000 < 0.35);
  // parity vector with src/utils/featureFlags.js (FNV-1a 32-bit)
  assert.equal(hashString("a"), 0xe40c292c);
  assert.equal(bucketFor("f", "org1"), bucketFor("f", "org1"));
  resetFeatureFlags();
});

test("invalid context never throws", () => {
  initFeatureFlags({ flags: { f: { percentage: 50 } } });
  for (const c of [undefined, null, {}, { orgId: "" }]) {
    assert.equal(isFeatureEnabled("f", c as never), false);
  }
  resetFeatureFlags();
});
