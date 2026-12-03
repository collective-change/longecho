import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { minimatch, escape, unescape } from "minimatch";

const MIN_VERSION = [11, 0, 8];

function parseSemver(versionSpec) {
  const cleaned = String(versionSpec).trim().replace(/^[\^~>=<=\s]+/, "");
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) {
    throw new Error(`Invalid semver string: ${versionSpec}`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isAtLeast(versionSpec, minTuple = MIN_VERSION) {
  const parsed = parseSemver(versionSpec);
  for (let i = 0; i < 3; i += 1) {
    if (parsed[i] > minTuple[i]) return true;
    if (parsed[i] < minTuple[i]) return false;
  }
  return true;
}

function assertMinOverrideSpec(versionSpec) {
  expect(versionSpec).toBeDefined();
  const trimmed = String(versionSpec).trim();
  expect(trimmed).not.toMatch(/</);
  expect(trimmed).toMatch(/^(?:\^|>=|~)?\d+\.\d+\.\d+/);
  expect(isAtLeast(trimmed)).toBe(true);
}

function readJson(relPath) {
  const fullPath = path.resolve(process.cwd(), relPath);
  return JSON.parse(fs.readFileSync(fullPath, "utf8"));
}

function collectMinimatchEntries(lockfile) {
  const entries = [];
  for (const [pkgPath, pkgMeta] of Object.entries(lockfile.packages || {})) {
    if (pkgPath === "node_modules/minimatch" || pkgPath.endsWith("/minimatch")) {
      entries.push({ pkgPath, version: pkgMeta.version });
    }
  }
  return entries;
}

describe("todo589: minimatch >= 11.0.8 security override (CVE-2026-118764)", () => {
  it("enforces minimatch >= 11.0.8 in root and functions package.json overrides", () => {
    const rootPkg = readJson("package.json");
    const functionsPkg = readJson("functions/package.json");

    expect(rootPkg.overrides?.["@grpc/grpc-js"]).toBe("^1.14.7");
    assertMinOverrideSpec(rootPkg.overrides?.minimatch);
    assertMinOverrideSpec(functionsPkg.overrides?.minimatch);
  });

  it("resolves zero instances of minimatch < 11.0.8 in root and functions lockfiles", () => {
    const rootLock = readJson("package-lock.json");
    const functionsLock = readJson("functions/package-lock.json");

    const rootEntries = collectMinimatchEntries(rootLock);
    const functionsEntries = collectMinimatchEntries(functionsLock);

    expect(rootEntries.length).toBeGreaterThan(0);
    expect(functionsEntries.length).toBeGreaterThan(0);

    for (const entry of [...rootEntries, ...functionsEntries]) {
      expect(entry.version, `${entry.pkgPath} had ${entry.version}`).toBeDefined();
      expect(isAtLeast(entry.version), `${entry.pkgPath} resolved ${entry.version}`).toBe(true);
    }
  });

  it("installs minimatch >= 11.0.8 in root and functions node_modules", () => {
    const rootInstalled = readJson("node_modules/minimatch/package.json");
    const functionsInstalled = readJson("functions/node_modules/minimatch/package.json");

    expect(isAtLeast(rootInstalled.version)).toBe(true);
    expect(isAtLeast(functionsInstalled.version)).toBe(true);
  });

  it("handles glob matching, globparts amplification (CVE-2026-118764), and escape/unescape (GHSA-c859-jr93-m5j4) safely", () => {
    expect(minimatch("src/foo/bar.js", "src/**/*.js")).toBe(true);
    expect(minimatch("src/foo/bar.ts", "src/**/*.js")).toBe(false);

    // Repeated globstar/globparts amplification pattern against a non-matching deep path
    const deepPattern = `${"**/".repeat(12)}*a*b*c*d*e*f*`;
    const deepNonMatchingPath = `${"seg/".repeat(25)}zzzzzzzz`;
    const start = performance.now();
    const matched = minimatch(deepNonMatchingPath, deepPattern);
    const elapsedMs = performance.now() - start;

    expect(matched).toBe(false);
    expect(elapsedMs).toBeLessThan(500);

    const literal = "dir/[special]*(chars)?.txt";
    const escaped = escape(literal);
    expect(minimatch(literal, escaped)).toBe(true);
    expect(unescape(escaped)).toBe(literal);
  });
});
