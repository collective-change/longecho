import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

const MIN_VERSION: readonly [number, number, number] = [11, 0, 8];

function parseSemver(versionSpec: string): [number, number, number] {
  const cleaned = versionSpec.trim().replace(/^[\^~>=<=\s]+/, "");
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) {
    throw new Error(`Invalid semver string: ${versionSpec}`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isAtLeast(versionSpec: string, minTuple = MIN_VERSION): boolean {
  const parsed = parseSemver(versionSpec);
  for (let i = 0; i < 3; i += 1) {
    if (parsed[i] > minTuple[i]) return true;
    if (parsed[i] < minTuple[i]) return false;
  }
  return true;
}

function assertMinOverrideSpec(versionSpec: string | undefined): void {
  assert.ok(versionSpec, "functions/package.json must define overrides.minimatch");
  const trimmed = versionSpec.trim();
  assert.equal(/</.test(trimmed), false, `Override spec must not contain '<': ${versionSpec}`);
  assert.equal(
    /^(?:\^|>=|~)?\d+\.\d+\.\d+/.test(trimmed),
    true,
    `Expected lower-bound semver spec, got ${versionSpec}`
  );
  assert.equal(
    isAtLeast(trimmed),
    true,
    `Expected overrides.minimatch >= 11.0.8, got ${versionSpec}`
  );
}

function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
}

const functionsDir = path.resolve(__dirname, "..");

test("todo589: functions/package.json enforces minimatch >= 11.0.8 via overrides", () => {
  const pkg = readJson<{ overrides?: Record<string, string> }>(
    path.join(functionsDir, "package.json")
  );
  assertMinOverrideSpec(pkg.overrides?.minimatch);
});

test("todo589: functions/package-lock.json and node_modules have zero minimatch < 11.0.8", () => {
  const lockfile = readJson<{ packages?: Record<string, { version?: string }> }>(
    path.join(functionsDir, "package-lock.json")
  );
  const entries = Object.entries(lockfile.packages ?? {}).filter(
    ([pkgPath]) => pkgPath === "node_modules/minimatch" || pkgPath.endsWith("/minimatch")
  );

  assert.ok(entries.length > 0, "Expected at least one minimatch entry in functions/package-lock.json");
  for (const [pkgPath, meta] of entries) {
    assert.ok(meta.version, `Missing version for ${pkgPath}`);
    assert.equal(
      isAtLeast(meta.version),
      true,
      `Expected ${pkgPath} >= 11.0.8, found ${meta.version}`
    );
  }

  const installedPkg = readJson<{ version: string }>(
    path.join(functionsDir, "node_modules/minimatch/package.json")
  );
  assert.equal(
    isAtLeast(installedPkg.version),
    true,
    `Expected installed functions minimatch >= 11.0.8, found ${installedPkg.version}`
  );
});
