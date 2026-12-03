// @vitest-environment node
import { describe, it, expect } from "vitest";
import { Buffer } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import * as frontendFsm from "@/core/fsm/machines/launchSmoke";
import { FLAG_DEFINITIONS as FRONTEND_FLAGS } from "@/utils/featureFlags";
import { FLAG_DEFINITIONS as BACKEND_FLAGS } from "../../functions/src/utils/featureFlags.ts";
import { hashInviteToken as backendHashInviteToken } from "../../functions/src/orgMembers.ts";
import {
  LAUNCH_SMOKE_SCHEMA_VERSION as BACKEND_SCHEMA_VERSION,
  LAUNCH_FUNNEL_REQUIRED_STEPS as BACKEND_REQUIRED_STEPS,
  deriveLaunchSmokeRunState as backendDeriveRunState,
  normalizeMonitorState as backendNormalizeMonitorState,
  reconcileFunnelMonitor as backendReconcileMonitor
} from "../../functions/src/monitoring/launchSmokeStateMachine.ts";
import {
  LAUNCH_FUNNEL_E2E_STAGES,
  LAUNCH_FUNNEL_E2E_SCHEMA_VERSION,
  EMULATOR_DEFAULTS,
  isLocalSmokeBaseUrl,
  hashInviteSecret,
  buildCompositeInviteToken,
  parseCompositeInviteToken,
  buildInviteRegistrationPath,
  resolveLaunchSmokeTargetConfig,
  parseRenderedLeverageValue,
  verifyActionRankingOrder,
  evaluateLaunchFunnelStages,
  decodeEmulatorJwtPayload,
  toFirestoreValue,
  fromFirestoreValue,
  fromFirestoreFields,
  seedEmulatorInvitation,
  completeEmulatorEmailVerification,
  isFunctionsEmulatorReachable,
  handleLocalEmulatorCallable,
  buildLocalCallableCorsHeaders,
  installLocalCallableBridge
} from "../e2e/helpers/launchFunnelSmokeHarness.js";

describe("todo586: Launch-Funnel Smoke Parity & Regression Guards", () => {
  it("keeps frontend and backend launchSmoke state-machine constants and behavior in strict parity", () => {
    expect(frontendFsm.LAUNCH_SMOKE_SCHEMA_VERSION).toBe(BACKEND_SCHEMA_VERSION);
    expect([...frontendFsm.LAUNCH_FUNNEL_REQUIRED_STEPS]).toEqual([...BACKEND_REQUIRED_STEPS]);

    const passedSteps = frontendFsm.LAUNCH_FUNNEL_REQUIRED_STEPS.map((step) => ({
      step,
      required: true,
      status: "passed"
    }));

    const cases = [
      { steps: passedSteps },
      { steps: [...passedSteps, { step: "step5_launch_readiness", required: false, status: "blocked" }] },
      { steps: passedSteps, positiveControl: true },
      { steps: passedSteps.slice(0, 2) }
    ];

    for (const c of cases) {
      expect(frontendFsm.deriveLaunchSmokeRunState(c, 5000)).toEqual(backendDeriveRunState(c, 5000));
    }

    const legacyV1 = { last_status: "fail", last_err: "step2_auth", timestamp: 1700000000 };
    expect(frontendFsm.normalizeMonitorState(legacyV1)).toEqual(backendNormalizeMonitorState(legacyV1));

    const prev = frontendFsm.normalizeMonitorState(legacyV1);
    expect(
      frontendFsm.reconcileFunnelMonitor(prev, { runState: "passed" }, { now: 2_000_000 })
    ).toEqual(backendReconcileMonitor(prev, { runState: "passed" }, { now: 2_000_000 }));
  });

  it("registers launchFunnelSmokeV2 feature flag in both frontend and backend registries", () => {
    expect(FRONTEND_FLAGS.launchFunnelSmokeV2).toEqual({ enabled: true, default: true });
    expect(BACKEND_FLAGS.launchFunnelSmokeV2).toEqual({ enabled: true, default: true });
  });

  it("prevents regression of false-green 404 acceptance and tautological mockAction in syntheticCheck.ts", () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), "functions/src/monitoring/syntheticCheck.ts"),
      "utf8"
    );

    expect(src).not.toContain("authStatus !== 404");
    expect(src).not.toContain("const mockAction =");
    expect(src).toContain("validateSpaHtmlShell");
    expect(src).toContain("projectPublicActions");
    expect(src).toContain("/auth?tab=register");
    expect(src).toContain("/m/sample");
    expect(src).toContain("isSuperAdmin");
    expect(src).toContain("validateBaseUrl");
    expect(src).toContain("CircuitBreaker");
    expect(src).toContain("fetchWithRetry");
  });

  it("prevents regression in scripts/production-watch.py (no 404 bypass, signedSqrt leverage, /m/sample probe)", () => {
    const py = fs.readFileSync(
      path.resolve(process.cwd(), "scripts/production-watch.py"),
      "utf8"
    );

    expect(py).not.toContain("code != 404");
    expect(py).toContain("/auth?tab=register");
    expect(py).toContain("/m/sample");
    expect(py).toContain("math.sqrt");
    expect(py).toContain("validate_spa_html");
  });

  it("keeps system_monitor and system_alerts explicitly closed to browser clients in firestore.rules", () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), "firestore.rules"), "utf8");
    expect(rules).toMatch(/match\s+\/system_monitor\/\{docId\}\s*\{\s*allow\s+read,\s*write:\s*if\s+false;/);
    expect(rules).toMatch(/match\s+\/system_alerts\/\{docId\}\s*\{\s*allow\s+read,\s*write:\s*if\s+false;/);
  });
});

function createFakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `Bearer ${header}.${body}.`;
}

function createMemoryFirestoreFetch(initialDocs = {}) {
  const docs = new Map();
  for (const [docPath, data] of Object.entries(initialDocs)) {
    const fields = {};
    for (const [k, v] of Object.entries(data)) {
      fields[k] = toFirestoreValue(v);
    }
    docs.set(docPath, fields);
  }

  const DOC_PREFIX = "/v1/projects/demo-mipa/databases/(default)/documents/";

  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const method = (init.method || "GET").toUpperCase();
    const docPath = parsed.pathname.startsWith(DOC_PREFIX)
      ? parsed.pathname.slice(DOC_PREFIX.length)
      : parsed.pathname;

    if (method === "GET") {
      const existing = docs.get(docPath);
      if (!existing) {
        return { ok: false, status: 404, json: async () => ({ error: { status: "NOT_FOUND" } }) };
      }
      return { ok: true, status: 200, json: async () => ({ fields: existing }) };
    }

    if (method === "PATCH") {
      const payload = JSON.parse(init.body || "{}");
      const nextFields = payload.fields || {};
      const masks = parsed.searchParams.getAll("updateMask.fieldPaths");
      const current = docs.get(docPath) || {};
      if (masks.length > 0) {
        const merged = { ...current };
        for (const key of masks) {
          if (key in nextFields) {
            merged[key] = nextFields[key];
          }
        }
        docs.set(docPath, merged);
      } else {
        docs.set(docPath, { ...nextFields });
      }
      return { ok: true, status: 200, json: async () => ({ fields: docs.get(docPath) }) };
    }

    if (method === "DELETE") {
      docs.delete(docPath);
      return { ok: true, status: 200, json: async () => ({}) };
    }

    return { ok: false, status: 405, text: async () => "Method Not Allowed" };
  };

  return {
    fetchImpl,
    getDocData: (docPath) => {
      const fields = docs.get(docPath);
      return fields ? fromFirestoreFields(fields) : null;
    }
  };
}

describe("todo586 / C-5 (MIPA-5): E2E Launch-Funnel Smoke Harness & Static Guards", () => {
  it("detects local vs production base URLs accurately", () => {
    expect(isLocalSmokeBaseUrl("http://127.0.0.1:9000")).toBe(true);
    expect(isLocalSmokeBaseUrl("http://localhost:9000/")).toBe(true);
    expect(isLocalSmokeBaseUrl("https://localhost:9000")).toBe(true);
    expect(isLocalSmokeBaseUrl("https://collective-change.org")).toBe(false);
    expect(isLocalSmokeBaseUrl("")).toBe(false);
  });

  it("maintains hashInviteSecret parity with backend hashInviteToken and round-trips composite tokens", () => {
    const secret = "s3cr3t-smoke-token";
    expect(hashInviteSecret(secret)).toBe(backendHashInviteToken(secret));

    const composite = buildCompositeInviteToken("org-123", "inv-456", secret);
    expect(composite).toBe("org-123.inv-456.s3cr3t-smoke-token");
    expect(parseCompositeInviteToken(composite)).toEqual({
      orgId: "org-123",
      invitationId: "inv-456",
      secret
    });
    expect(parseCompositeInviteToken("raw-only-token")).toEqual({ secret: "raw-only-token" });

    const regPath = buildInviteRegistrationPath({
      email: "Stranger@Example.ORG",
      orgId: "org-123",
      invitationId: "inv-456",
      inviteToken: composite
    });
    const parsedUrl = new URL(`https://collective-change.org${regPath}`);
    expect(parsedUrl.pathname).toBe("/auth");
    expect(parsedUrl.searchParams.get("tab")).toBe("register");
    expect(parsedUrl.searchParams.get("email")).toBe("stranger@example.org");
    expect(parsedUrl.searchParams.get("orgId")).toBe("org-123");
    expect(parsedUrl.searchParams.get("invitationId")).toBe("inv-456");
    expect(parsedUrl.searchParams.get("inviteToken")).toBe(composite);
  });

  it("resolves emulator config deterministically and fails loudly on missing production env vars", () => {
    const localCfg = resolveLaunchSmokeTargetConfig({
      baseUrl: "http://127.0.0.1:9000",
      runId: "Run_42",
      env: {
        TEST_USER_EMAIL: "viewer@demo-mipa.local",
        TEST_USER_PASSWORD: "secret-password"
      }
    });
    expect(localCfg.mode).toBe("emulator");
    expect(localCfg.email).toBe("stranger-run42@demo-mipa.local");
    expect(localCfg.uninvitedEmail).toBe("uninvited-run42@demo-mipa.local");
    expect(localCfg.inviteTokenHash).toBe(backendHashInviteToken(localCfg.inviteSecret));
    expect(localCfg.cleanup).toBe(false);

    expect(() =>
      resolveLaunchSmokeTargetConfig({
        baseUrl: "http://127.0.0.1:9000",
        env: {}
      })
    ).toThrow(/TEST_USER_EMAIL/);

    expect(() =>
      resolveLaunchSmokeTargetConfig({
        baseUrl: "https://collective-change.org",
        env: { LAUNCH_SMOKE_EMAIL: "smoke@example.org" }
      })
    ).toThrow(/LAUNCH_SMOKE_PASSWORD.*LAUNCH_SMOKE_ORG_ID.*LAUNCH_SMOKE_INVITATION_ID.*LAUNCH_SMOKE_INVITE_TOKEN/);

    const prodCfg = resolveLaunchSmokeTargetConfig({
      baseUrl: "https://collective-change.org/",
      env: {
        LAUNCH_SMOKE_EMAIL: "Smoke@Example.org",
        LAUNCH_SMOKE_PASSWORD: "prod-password",
        LAUNCH_SMOKE_ORG_ID: "org-prod-1",
        LAUNCH_SMOKE_INVITATION_ID: "inv-prod-1",
        LAUNCH_SMOKE_INVITE_TOKEN: "org-prod-1.inv-prod-1.secret",
        LAUNCH_SMOKE_ORG_NAME: "Production Org",
        LAUNCH_SMOKE_CLEANUP: "true"
      }
    });
    expect(prodCfg.mode).toBe("production");
    expect(prodCfg.baseUrl).toBe("https://collective-change.org");
    expect(prodCfg.email).toBe("smoke@example.org");
    expect(prodCfg.cleanup).toBe(true);
  });

  it("parses rendered leverage strings and enforces descending positive-top action ranking", () => {
    expect(parseRenderedLeverageValue("308.10")).toBe(308.1);
    expect(parseRenderedLeverageValue("1,234.56")).toBe(1234.56);
    expect(parseRenderedLeverageValue("1.5K")).toBe(1500);
    expect(parseRenderedLeverageValue("-2.5M")).toBe(-2500000);
    expect(parseRenderedLeverageValue("3B")).toBe(3000000000);
    expect(parseRenderedLeverageValue("1.2T")).toBe(1200000000000);
    expect(parseRenderedLeverageValue("\u22120.60")).toBe(-0.6);
    expect(parseRenderedLeverageValue("-")).toBeNull();
    expect(parseRenderedLeverageValue("N/A")).toBeNull();

    const valid = verifyActionRankingOrder([
      { title: "Run a volunteer recruitment drive", leverageText: "308.10" },
      { title: "Partner with supermarkets for surplus food", leverageText: "-0.60" },
      { title: "Print a glossy annual report", leverageText: "-1.00" }
    ]);
    expect(valid.ok).toBe(true);
    expect(valid.violations).toEqual([]);

    const unsorted = verifyActionRankingOrder([
      { title: "Low", leverageText: "-1.00" },
      { title: "High", leverageText: "308.10" },
      { title: "Mid", leverageText: "0.50" }
    ]);
    expect(unsorted.ok).toBe(false);
    expect(unsorted.violations.some((v) => v.includes("out of descending order"))).toBe(true);

    const nonPositiveTop = verifyActionRankingOrder([
      { title: "A", leverageText: "0.00" },
      { title: "B", leverageText: "-0.50" },
      { title: "C", leverageText: "-1.00" }
    ]);
    expect(nonPositiveTop.ok).toBe(false);
    expect(nonPositiveTop.violations.some((v) => v.includes("strictly positive"))).toBe(true);

    const tooFew = verifyActionRankingOrder([{ title: "Only one", leverageText: "10.00" }]);
    expect(tooFew.ok).toBe(false);
    expect(tooFew.violations[0]).toContain("Expected at least 3");

    const nonNumeric = verifyActionRankingOrder([
      { title: "A", leverageText: "-" },
      { title: "B", leverageText: "1.0" },
      { title: "C", leverageText: "0.5" }
    ]);
    expect(nonNumeric.ok).toBe(false);
    expect(nonNumeric.violations.some((v) => v.includes("non-numeric leverage"))).toBe(true);
  });

  it("evaluates all 5 required launch-funnel E2E stages cleanly", () => {
    expect(LAUNCH_FUNNEL_E2E_STAGES).toEqual([
      "cold_landing",
      "invite_acceptance",
      "organization_creation",
      "model_view",
      "action_ranking"
    ]);
    expect(LAUNCH_FUNNEL_E2E_SCHEMA_VERSION).toBe(2);

    const allPassed = evaluateLaunchFunnelStages(
      LAUNCH_FUNNEL_E2E_STAGES.map((stage, i) => ({ stage, status: "passed", durationMs: (i + 1) * 100 }))
    );
    expect(allPassed.ok).toBe(true);
    expect(allPassed.completedStages).toEqual([...LAUNCH_FUNNEL_E2E_STAGES]);
    expect(allPassed.missingStages).toEqual([]);
    expect(allPassed.failedStage).toBeNull();
    expect(allPassed.totalDurationMs).toBe(1500);

    const incomplete = evaluateLaunchFunnelStages([
      { stage: "cold_landing", status: "passed", durationMs: 120 },
      { stage: "invite_acceptance", status: "failed", durationMs: 240 }
    ]);
    expect(incomplete.ok).toBe(false);
    expect(incomplete.failedStage).toBe("invite_acceptance");
    expect(incomplete.missingStages).toEqual([
      "organization_creation",
      "model_view",
      "action_ranking"
    ]);
  });

  it("decodes emulator JWT payloads and Firestore REST value representations", () => {
    const authHeader = createFakeJwt({
      user_id: "uid-smoke-1",
      email: "Smoke@Demo.Local",
      email_verified: true,
      name: "Smoke User"
    });
    expect(decodeEmulatorJwtPayload(authHeader)).toEqual({
      uid: "uid-smoke-1",
      email: "smoke@demo.local",
      emailVerified: true,
      displayName: "Smoke User"
    });
    expect(decodeEmulatorJwtPayload("invalid")).toBeNull();
    expect(decodeEmulatorJwtPayload("")).toBeNull();

    const roundTrip = fromFirestoreValue(
      toFirestoreValue({
        name: "Mipa Ops",
        seatLimit: 5,
        ratio: 1.5,
        active: true,
        empty: null,
        users: ["u1", "u2"]
      })
    );
    expect(roundTrip).toEqual({
      name: "Mipa Ops",
      seatLimit: 5,
      ratio: 1.5,
      active: true,
      empty: null,
      users: ["u1", "u2"]
    });
  });

  it("handles validateInviteAccess, checkUserAccess, and acceptInvitation in the local emulator callable adapter", async () => {
    const secret = "smoke-secret-xyz";
    const token = buildCompositeInviteToken("org-1", "inv-1", secret);
    const store = createMemoryFirestoreFetch({
      "orgs/org-1": {
        name: "Mipa Ops",
        users: ["uid-admin"],
        superAdmins: ["uid-admin"],
        roles: { "uid-admin": "admin" },
        seatLimit: 5
      },
      "models/org-1": {
        name: "Mipa Ops Model",
        editors: { users: ["uid-admin"] },
        viewers: { org: ["org-1"], users: [] }
      }
    });

    await seedEmulatorInvitation({
      firestoreOrigin: EMULATOR_DEFAULTS.firestoreOrigin,
      projectId: EMULATOR_DEFAULTS.projectId,
      orgId: "org-1",
      orgName: "Mipa Ops",
      invitationId: "inv-1",
      email: "stranger@demo-mipa.local",
      role: "editor",
      invitedBy: "uid-admin",
      invitedByName: "cfo@demo-mipa.local",
      inviteTokenHash: hashInviteSecret(secret),
      fetchImpl: store.fetchImpl
    });

    const validInvite = await handleLocalEmulatorCallable({
      fnName: "validateInviteAccess",
      data: { email: "stranger@demo-mipa.local", orgId: "org-1", invitationId: "inv-1", inviteToken: token },
      fetchImpl: store.fetchImpl
    });
    expect(validInvite.status).toBe(200);
    expect(validInvite.body.result).toMatchObject({
      allowed: true,
      hasInvite: true,
      reason: "valid_invite_token"
    });

    const badToken = await handleLocalEmulatorCallable({
      fnName: "validateInviteAccess",
      data: { email: "stranger@demo-mipa.local", orgId: "org-1", invitationId: "inv-1", inviteToken: "org-1.inv-1.wrong" },
      fetchImpl: store.fetchImpl
    });
    expect(badToken.body.result).toMatchObject({ allowed: false, reason: "invite_token_invalid" });

    const emailMismatch = await handleLocalEmulatorCallable({
      fnName: "validateInviteAccess",
      data: { email: "other@demo-mipa.local", orgId: "org-1", invitationId: "inv-1", inviteToken: token },
      fetchImpl: store.fetchImpl
    });
    expect(emailMismatch.body.result).toMatchObject({ allowed: false, reason: "invite_email_mismatch" });

    const uninvited = await handleLocalEmulatorCallable({
      fnName: "validateInviteAccess",
      data: { email: "uninvited@demo-mipa.local" },
      fetchImpl: store.fetchImpl
    });
    expect(uninvited.body.result).toMatchObject({ allowed: false, reason: "not_invited" });

    const unauthCheck = await handleLocalEmulatorCallable({
      fnName: "checkUserAccess",
      data: { orgId: "org-1", invitationId: "inv-1", inviteToken: token },
      fetchImpl: store.fetchImpl
    });
    expect(unauthCheck.status).toBe(401);

    const authUnverifiedHeader = createFakeJwt({
      user_id: "uid-stranger",
      email: "stranger@demo-mipa.local",
      email_verified: false
    });
    const checkValid = await handleLocalEmulatorCallable({
      fnName: "checkUserAccess",
      data: { orgId: "org-1", invitationId: "inv-1", inviteToken: token },
      authHeader: authUnverifiedHeader,
      fetchImpl: store.fetchImpl
    });
    expect(checkValid.status).toBe(200);
    expect(checkValid.body.result.allowed).toBe(true);

    const acceptUnverified = await handleLocalEmulatorCallable({
      fnName: "acceptInvitation",
      data: { orgId: "org-1", invitationId: "inv-1" },
      authHeader: authUnverifiedHeader,
      fetchImpl: store.fetchImpl
    });
    expect(acceptUnverified.status).toBe(400);
    expect(acceptUnverified.body.error.status).toBe("FAILED_PRECONDITION");

    const wrongCallerHeader = createFakeJwt({
      user_id: "uid-other",
      email: "other@demo-mipa.local",
      email_verified: true
    });
    const acceptWrongEmail = await handleLocalEmulatorCallable({
      fnName: "acceptInvitation",
      data: { orgId: "org-1", invitationId: "inv-1" },
      authHeader: wrongCallerHeader,
      fetchImpl: store.fetchImpl
    });
    expect(acceptWrongEmail.status).toBe(403);
    expect(acceptWrongEmail.body.error.status).toBe("PERMISSION_DENIED");

    const verifiedCallerHeader = createFakeJwt({
      user_id: "uid-stranger",
      email: "stranger@demo-mipa.local",
      email_verified: true
    });
    const acceptOk = await handleLocalEmulatorCallable({
      fnName: "acceptInvitation",
      data: { orgId: "org-1", invitationId: "inv-1" },
      authHeader: verifiedCallerHeader,
      fetchImpl: store.fetchImpl
    });
    expect(acceptOk.status).toBe(200);
    expect(acceptOk.body.result).toEqual({ orgId: "org-1", role: "editor" });

    expect(store.getDocData("orgs/org-1").users).toEqual(["uid-admin", "uid-stranger"]);
    expect(store.getDocData("orgs/org-1").roles).toEqual({ "uid-admin": "admin", "uid-stranger": "editor" });
    expect(store.getDocData("orgs/org-1/members/uid-stranger")).toMatchObject({
      email: "stranger@demo-mipa.local",
      role: "editor"
    });
    expect(store.getDocData("models/org-1").editors.users).toEqual(["uid-admin", "uid-stranger"]);
    expect(store.getDocData("orgs/org-1/invitations/inv-1")).toBeNull();
  });

  it("completes emulator email verification via oobCodes and probes reachability safely", async () => {
    const calledUrls = [];
    const mockFetch = async (url) => {
      const urlStr = String(url);
      calledUrls.push(urlStr);
      if (urlStr.endsWith("/oobCodes")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            oobCodes: [
              {
                requestType: "VERIFY_EMAIL",
                email: "stranger@demo-mipa.local",
                oobLink: "http://127.0.0.1:9099/emulator/action?mode=verifyEmail&oobCode=abc"
              }
            ]
          })
        };
      }
      return { ok: true, status: 200 };
    };

    const res = await completeEmulatorEmailVerification({
      email: "Stranger@Demo-Mipa.Local",
      fetchImpl: mockFetch
    });
    expect(res.verified).toBe(true);
    expect(calledUrls).toHaveLength(2);
    expect(calledUrls[1]).toContain("oobCode=abc");

    expect(
      await isFunctionsEmulatorReachable({
        fetchImpl: async () => ({ status: 404 })
      })
    ).toBe(true);
    expect(
      await isFunctionsEmulatorReachable({
        fetchImpl: async () => {
          throw new Error("ECONNREFUSED");
        }
      })
    ).toBe(false);
  });

  it("buildLocalCallableCorsHeaders & installLocalCallableBridge allow x-correlation-id and handle bridge errors", async () => {
    const defaultHeaders = buildLocalCallableCorsHeaders();
    expect(defaultHeaders["access-control-allow-origin"]).toBe("*");
    expect(defaultHeaders.vary).toBeUndefined();
    expect(defaultHeaders["access-control-allow-headers"]).toContain("x-correlation-id");

    const customHeaders = buildLocalCallableCorsHeaders({
      Origin: "http://127.0.0.1:9000",
      "Access-Control-Request-Headers": "content-type, X-Correlation-Id, X-Extra-Header"
    });
    expect(customHeaders["access-control-allow-origin"]).toBe("http://127.0.0.1:9000");
    expect(customHeaders.vary).toBe("Origin");
    expect(customHeaders["access-control-allow-headers"].split(",").map((h) => h.trim())).toEqual([
      "content-type",
      "authorization",
      "firebase-instance-id-token",
      "x-firebase-appcheck",
      "x-correlation-id",
      "x-extra-header"
    ]);

    const untrustedHeaders = buildLocalCallableCorsHeaders({
      Origin: "https://untrusted.example",
      "Access-Control-Request-Headers": "x-valid-token, bad header, evil\r\nheader"
    });
    expect(untrustedHeaders["access-control-allow-origin"]).toBe("*");
    expect(untrustedHeaders.vary).toBeUndefined();
    expect(untrustedHeaders["access-control-allow-headers"].split(",").map((h) => h.trim())).toEqual([
      "content-type",
      "authorization",
      "firebase-instance-id-token",
      "x-firebase-appcheck",
      "x-correlation-id",
      "x-valid-token"
    ]);

    const injectedOriginHeaders = buildLocalCallableCorsHeaders({
      Origin: "http://127.0.0.1:9000/evil\r\nX-Injected: 1"
    });
    expect(injectedOriginHeaders["access-control-allow-origin"]).toBe("*");
    expect(injectedOriginHeaders.vary).toBeUndefined();

    const routes = [];
    const mockPage = {
      route: async (pattern, handler) => {
        routes.push({ pattern, handler });
      }
    };

    const store = createMemoryFirestoreFetch({});
    await installLocalCallableBridge(mockPage, {
      firestoreOrigin: "http://127.0.0.1:5002",
      functionsOrigin: "http://127.0.0.1:5001",
      projectId: "demo-mipa",
      fetchImpl: store.fetchImpl
    });

    expect(routes).toHaveLength(1);
    expect(routes[0].pattern).toBe("http://127.0.0.1:5001/**");

    const preflightResponses = [];
    await routes[0].handler({
      request: () => ({
        method: () => "OPTIONS",
        url: () => "http://127.0.0.1:5001/demo-mipa/us-central1/validateInviteAccess",
        headers: () => ({
          origin: "http://127.0.0.1:9000",
          "access-control-request-headers": "content-type, authorization, x-correlation-id, X-Custom-Test"
        })
      }),
      fulfill: async (res) => {
        preflightResponses.push(res);
      }
    });

    expect(preflightResponses).toHaveLength(1);
    expect(preflightResponses[0].status).toBe(204);
    expect(preflightResponses[0].headers["access-control-allow-origin"]).toBe("http://127.0.0.1:9000");
    expect(preflightResponses[0].headers.vary).toBe("Origin");
    const allowedHeaders = preflightResponses[0].headers["access-control-allow-headers"]
      .split(",")
      .map((h) => h.trim().toLowerCase());
    expect(allowedHeaders).toContain("x-correlation-id");
    expect(allowedHeaders).toContain("x-custom-test");

    const postResponses = [];
    await routes[0].handler({
      request: () => ({
        method: () => "POST",
        url: () => "http://127.0.0.1:5001/demo-mipa/us-central1/validateInviteAccess",
        headers: () => ({
          origin: "http://127.0.0.1:9000",
          "x-correlation-id": "trace-smoke-1"
        }),
        postDataJSON: () => ({ data: { email: "uninvited@demo-mipa.local" } })
      }),
      fulfill: async (res) => {
        postResponses.push(res);
      }
    });

    expect(postResponses).toHaveLength(1);
    expect(postResponses[0].status).toBe(200);
    expect(postResponses[0].headers["access-control-allow-origin"]).toBe("http://127.0.0.1:9000");
    expect(postResponses[0].headers["access-control-allow-headers"]).toContain("x-correlation-id");
    expect(JSON.parse(postResponses[0].body)).toMatchObject({
      result: { allowed: false, reason: "not_invited" }
    });

    const failingRoutes = [];
    await installLocalCallableBridge(
      { route: async (pattern, handler) => failingRoutes.push({ pattern, handler }) },
      {
        fetchImpl: async () => {
          throw new Error("emulator network down");
        }
      }
    );
    const errorResponses = [];
    await failingRoutes[0].handler({
      request: () => ({
        method: () => "POST",
        url: () => "http://127.0.0.1:5001/demo-mipa/us-central1/validateInviteAccess",
        headers: () => ({ origin: "http://127.0.0.1:9000" }),
        postDataJSON: () => ({ data: { email: "uninvited@demo-mipa.local", orgId: "o1", invitationId: "i1" } })
      }),
      fulfill: async (res) => {
        errorResponses.push(res);
      }
    });
    expect(errorResponses).toHaveLength(1);
    expect(errorResponses[0].status).toBe(500);
    expect(errorResponses[0].headers["access-control-allow-headers"]).toContain("x-correlation-id");
    expect(JSON.parse(errorResponses[0].body)).toMatchObject({
      error: { status: "INTERNAL", message: "emulator network down" }
    });
  });

  it("enforces all 5 launch-funnel stages, fail-loud assertions, and npm script wiring", () => {
    const root = process.cwd();
    const spec = fs.readFileSync(path.join(root, "test/e2e/launch-funnel-smoke.spec.js"), "utf8");
    const harness = fs.readFileSync(path.join(root, "test/e2e/helpers/launchFunnelSmokeHarness.js"), "utf8");
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

    for (const stage of LAUNCH_FUNNEL_E2E_STAGES) {
      expect(spec).toContain(`"${stage}"`);
    }
    expect(spec).toContain("not.toHaveURL(/\\/auth\\b/");
    expect(spec).toContain("not open yet|尚未全面開放");
    expect(harness).toContain('"x-correlation-id"');
    expect(spec).not.toContain("#dependencyGraph svg");
    expect(spec).toContain("svg#dependencyGraph");
    expect(spec).not.toContain('leverageCell?.querySelector("span")');
    expect(spec).not.toContain("waitForTimeout(");
    expect(spec).not.toContain("test.skip(");
    expect(pkg.scripts["test:smoke:funnel"]).toContain("launch-funnel-smoke.spec.js");
  });
});
