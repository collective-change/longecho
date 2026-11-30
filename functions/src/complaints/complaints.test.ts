import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  validateComplaint,
  makeReference,
  isValidReference,
  secretMatches,
  sha256,
  rateBucketId,
  toPublicRow
} from "./complaints";

const valid = {
  who: "A. Person",
  contact: "a@example.org",
  record: "/records/abc",
  wrong: "The figure is wrong.",
  harm: "",
  remedy: "Correct it."
};

test("validateComplaint accepts a complete form and defaults language and consent", () => {
  const out = validateComplaint(valid);
  assert.equal(out.language, "en-us");
  assert.equal(out.publishConsent, false);
});

test("validateComplaint rejects missing, oversized, honeypot and bad-language input", () => {
  assert.throws(() => validateComplaint({ ...valid, wrong: " " }));
  assert.throws(() => validateComplaint({ ...valid, wrong: "x".repeat(5001) }));
  assert.throws(() => validateComplaint({ ...valid, website: "http://spam" }));
  assert.throws(() => validateComplaint({ ...valid, language: "klingon" }));
  assert.throws(() => validateComplaint(null));
});

test("references and receipt secrets", () => {
  const ref = makeReference(new Date("2026-11-29T00:00:00Z"));
  assert.match(ref, /^CMP-20261129-[0-9A-F]{8}$/);
  assert.ok(isValidReference(ref));
  assert.ok(!isValidReference("../x"));
  assert.ok(secretMatches("s3cret", sha256("s3cret")));
  assert.ok(!secretMatches("other", sha256("s3cret")));
  assert.ok(!secretMatches(undefined, sha256("s3cret")));
});

test("rate bucket is per IP per hour and never contains the raw IP", () => {
  const t = new Date("2026-11-29T10:05:00Z");
  const a = rateBucketId("203.0.113.9", t);
  assert.equal(a, rateBucketId("203.0.113.9", new Date("2026-11-29T10:55:00Z")));
  assert.notEqual(a, rateBucketId("203.0.113.9", new Date("2026-11-29T11:00:00Z")));
  assert.notEqual(a, rateBucketId("203.0.113.10", t));
  assert.ok(!a.includes("203.0.113.9"));
});

test("public row exposes only date, record, category and outcome", () => {
  const row = toPublicRow("CMP-1", {
    who: "secret",
    contact: "secret",
    wrong: "secret",
    publicRecord: "Record X",
    category: "factual error",
    outcome: "corrected"
  });
  assert.deepEqual(Object.keys(row).sort(), ["category", "date", "outcome", "record", "ref"]);
  assert.equal(JSON.stringify(row).includes("secret"), false);
});
