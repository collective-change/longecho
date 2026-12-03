import crypto from "node:crypto";
import { Buffer } from "node:buffer";
import { E2E_ORG_ID, resolveSeedCredentials } from "../../../scripts/e2eSeedPlan.mjs";

export const LAUNCH_FUNNEL_E2E_STAGES = Object.freeze([
  "cold_landing",
  "invite_acceptance",
  "organization_creation",
  "model_view",
  "action_ranking"
]);

export const LAUNCH_FUNNEL_E2E_SCHEMA_VERSION = 2;

export const EMULATOR_DEFAULTS = Object.freeze({
  projectId: "demo-mipa",
  authOrigin: "http://127.0.0.1:9099",
  firestoreOrigin: "http://127.0.0.1:5002",
  functionsOrigin: "http://127.0.0.1:5001"
});

const PRODUCTION_REQUIRED_ENV_KEYS = Object.freeze([
  "LAUNCH_SMOKE_EMAIL",
  "LAUNCH_SMOKE_PASSWORD",
  "LAUNCH_SMOKE_ORG_ID",
  "LAUNCH_SMOKE_INVITATION_ID",
  "LAUNCH_SMOKE_INVITE_TOKEN"
]);

/**
 * Returns true if the target base URL points to a local development host.
 */
export function isLocalSmokeBaseUrl(baseUrl) {
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(String(baseUrl || "").trim());
}

/**
 * Computes the SHA-256 hex digest of an invitation secret, matching backend hashInviteToken.
 */
export function hashInviteSecret(secret) {
  return crypto.createHash("sha256").update(String(secret)).digest("hex");
}

/**
 * Formats a composite invite token `<orgId>.<invitationId>.<secret>`.
 */
export function buildCompositeInviteToken(orgId, invitationId, secret) {
  return `${String(orgId || "").trim()}.${String(invitationId || "").trim()}.${String(secret || "").trim()}`;
}

/**
 * Parses a composite `<orgId>.<invitationId>.<secret>` token or falls back to raw secret.
 */
export function parseCompositeInviteToken(rawToken) {
  const trimmed = String(rawToken || "").trim();
  const parts = trimmed.split(".");
  if (parts.length === 3 && parts[0] && parts[1] && parts[2]) {
    return { orgId: parts[0], invitationId: parts[1], secret: parts[2] };
  }
  return { secret: trimmed };
}

/**
 * Constructs the /auth?tab=register path carrying invite query parameters.
 */
export function buildInviteRegistrationPath({ email, orgId, invitationId, inviteToken }) {
  const params = new URLSearchParams();
  params.set("tab", "register");
  if (email) params.set("email", String(email).trim().toLowerCase());
  if (orgId) params.set("orgId", String(orgId).trim());
  if (invitationId) params.set("invitationId", String(invitationId).trim());
  if (inviteToken) params.set("inviteToken", String(inviteToken).trim());
  return `/auth?${params.toString()}`;
}

function readOptionalEnv(env, key) {
  const source = env && typeof env === "object" ? env : {};
  const raw = source[key];
  return typeof raw === "string" ? raw.trim() : "";
}

function sanitizeRunId(rawRunId) {
  const fallback = `${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`;
  const candidate = String(rawRunId || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  return candidate || fallback;
}

/**
 * Resolves launch-smoke target credentials and invitation parameters for either
 * local emulator execution or explicit production execution.
 */
export function resolveLaunchSmokeTargetConfig({ baseUrl, env = process.env, runId } = {}) {
  const normalizedBaseUrl = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!normalizedBaseUrl) {
    throw new Error("resolveLaunchSmokeTargetConfig requires a non-empty baseUrl");
  }

  if (isLocalSmokeBaseUrl(normalizedBaseUrl)) {
    const seedCreds = resolveSeedCredentials(env);
    const domain = seedCreds.viewer.email.split("@")[1].toLowerCase();
    const effectiveRunId = sanitizeRunId(runId);
    const orgId = E2E_ORG_ID;
    const invitationId = `inv_smoke_${effectiveRunId}`;
    const inviteSecret = crypto.randomBytes(16).toString("base64url");
    const inviteToken = buildCompositeInviteToken(orgId, invitationId, inviteSecret);

    return {
      mode: "emulator",
      baseUrl: normalizedBaseUrl,
      runId: effectiveRunId,
      email: `stranger-${effectiveRunId}@${domain}`,
      uninvitedEmail: `uninvited-${effectiveRunId}@${domain}`,
      password: `SmokeFunnel!${effectiveRunId}`,
      orgId,
      orgName: "Mipa Ops",
      invitedByEmail: seedCreds.cfo.email,
      invitationId,
      inviteSecret,
      inviteToken,
      inviteTokenHash: hashInviteSecret(inviteSecret),
      cleanup: false
    };
  }

  const missing = PRODUCTION_REQUIRED_ENV_KEYS.filter((key) => !readOptionalEnv(env, key));
  if (missing.length > 0) {
    throw new Error(
      `Missing required production launch-smoke environment variable(s): ${missing.join(", ")}`
    );
  }

  const email = readOptionalEnv(env, "LAUNCH_SMOKE_EMAIL").toLowerCase();
  const orgId = readOptionalEnv(env, "LAUNCH_SMOKE_ORG_ID");
  const invitationId = readOptionalEnv(env, "LAUNCH_SMOKE_INVITATION_ID");
  const inviteToken = readOptionalEnv(env, "LAUNCH_SMOKE_INVITE_TOKEN");
  const effectiveRunId = sanitizeRunId(runId);

  return {
    mode: "production",
    baseUrl: normalizedBaseUrl,
    runId: effectiveRunId,
    email,
    uninvitedEmail:
      readOptionalEnv(env, "LAUNCH_SMOKE_UNINVITED_EMAIL").toLowerCase() ||
      `uninvited-${effectiveRunId}@example.invalid`,
    password: readOptionalEnv(env, "LAUNCH_SMOKE_PASSWORD"),
    orgId,
    orgName: readOptionalEnv(env, "LAUNCH_SMOKE_ORG_NAME"),
    invitationId,
    inviteToken,
    cleanup: readOptionalEnv(env, "LAUNCH_SMOKE_CLEANUP").toLowerCase() === "true"
  };
}

/**
 * Parses a rendered leverage value (handles commas and Unicode minus) into a finite number or null.
 */
export function parseRenderedLeverageValue(rawText) {
  if (typeof rawText === "number") {
    return Number.isFinite(rawText) ? rawText : null;
  }
  const normalized = String(rawText ?? "")
    .trim()
    .replace(/\u2212/g, "-")
    .replace(/,/g, "")
    .replace(/\s+/g, "");
  if (!normalized || normalized === "-" || normalized === "N/A") {
    return null;
  }
  const abbrMatch = normalized.match(/^([+-]?(?:\d+\.?\d*|\.\d+))([kmbt])$/i);
  if (abbrMatch) {
    const multipliers = { k: 1e3, m: 1e6, b: 1e9, t: 1e12 };
    const value = Number(abbrMatch[1]) * multipliers[abbrMatch[2].toLowerCase()];
    return Number.isFinite(value) ? value : null;
  }
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Validates that action rows are populated, finite, strictly sorted descending by leverage,
 * and contain a top action with strictly positive leverage above the lowest-ranked action.
 */
export function verifyActionRankingOrder(rows, { minRows = 3 } = {}) {
  const violations = [];
  if (!Array.isArray(rows) || rows.length < minRows) {
    violations.push(
      `Expected at least ${minRows} ranked action row(s), got ${Array.isArray(rows) ? rows.length : 0}`
    );
    return { ok: false, violations, parsed: [] };
  }

  const parsed = rows.map((row, idx) => {
    const title = String(row?.title ?? "").trim();
    const leverage = parseRenderedLeverageValue(row?.leverageText ?? row?.leverage);
    if (!title) {
      violations.push(`Row ${idx} has an empty action title`);
    }
    if (leverage === null) {
      violations.push(`Row ${idx} (${title || "untitled"}) has non-numeric leverage "${row?.leverageText ?? row?.leverage}"`);
    }
    return { title, leverage };
  });

  if (violations.length === 0) {
    for (let i = 0; i < parsed.length - 1; i += 1) {
      if (parsed[i].leverage < parsed[i + 1].leverage) {
        violations.push(
          `Action ranking out of descending order at index ${i}: "${parsed[i].title}" (${parsed[i].leverage}) < "${parsed[i + 1].title}" (${parsed[i + 1].leverage})`
        );
      }
    }
    if (!(parsed[0].leverage > 0)) {
      violations.push(
        `Top ranked action "${parsed[0].title}" must have strictly positive leverage, got ${parsed[0].leverage}`
      );
    }
    if (!(parsed[0].leverage > parsed[parsed.length - 1].leverage)) {
      violations.push(
        `Top ranked action leverage (${parsed[0].leverage}) must exceed lowest ranked action leverage (${parsed[parsed.length - 1].leverage})`
      );
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    parsed
  };
}

/**
 * Summarizes and validates all 5 required launch-funnel E2E stages.
 */
export function evaluateLaunchFunnelStages(stageResults) {
  const list = Array.isArray(stageResults) ? stageResults : [];
  const byStage = new Map();
  for (const entry of list) {
    if (entry && typeof entry.stage === "string" && entry.stage) {
      byStage.set(entry.stage, entry);
    }
  }

  const completedStages = [];
  const missingStages = [];
  let failedStage = null;
  let totalDurationMs = 0;

  for (const stage of LAUNCH_FUNNEL_E2E_STAGES) {
    const record = byStage.get(stage);
    if (!record) {
      missingStages.push(stage);
      continue;
    }
    if (typeof record.durationMs === "number" && Number.isFinite(record.durationMs) && record.durationMs >= 0) {
      totalDurationMs += record.durationMs;
    }
    if (record.status === "passed") {
      completedStages.push(stage);
    } else if (!failedStage) {
      failedStage = stage;
    }
  }

  const ok = missingStages.length === 0 && failedStage === null && completedStages.length === LAUNCH_FUNNEL_E2E_STAGES.length;
  return {
    schemaVersion: LAUNCH_FUNNEL_E2E_SCHEMA_VERSION,
    ok,
    completedStages,
    failedStage,
    missingStages,
    totalDurationMs,
    stages: list
  };
}

/**
 * Decodes an unsigned Firebase Auth Emulator Bearer JWT payload.
 */
export function decodeEmulatorJwtPayload(authHeader) {
  if (typeof authHeader !== "string") return null;
  const match = authHeader.trim().match(/^Bearer\s+([^\s]+)$/i);
  if (!match) return null;
  const parts = match[1].split(".");
  if (parts.length < 2) return null;
  try {
    const decoded = Buffer.from(parts[1], "base64url").toString("utf8");
    const payload = JSON.parse(decoded);
    const uid = String(payload.user_id || payload.sub || "").trim();
    if (!uid) return null;
    return {
      uid,
      email: String(payload.email || "").trim().toLowerCase(),
      emailVerified: Boolean(payload.email_verified),
      displayName: typeof payload.name === "string" ? payload.name : ""
    };
  } catch {
    return null;
  }
}

export function toFirestoreValue(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === "string") return { stringValue: value };
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map((item) => toFirestoreValue(item)) } };
  }
  if (typeof value === "object") {
    const fields = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        fields[k] = toFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

export function fromFirestoreValue(field) {
  if (!field || typeof field !== "object") return undefined;
  if ("nullValue" in field) return null;
  if ("booleanValue" in field) return Boolean(field.booleanValue);
  if ("integerValue" in field) return Number(field.integerValue);
  if ("doubleValue" in field) return Number(field.doubleValue);
  if ("stringValue" in field) return field.stringValue;
  if ("timestampValue" in field) return field.timestampValue;
  if ("arrayValue" in field) {
    const values = Array.isArray(field.arrayValue?.values) ? field.arrayValue.values : [];
    return values.map((item) => fromFirestoreValue(item));
  }
  if ("mapValue" in field) {
    return fromFirestoreFields(field.mapValue?.fields || {});
  }
  return undefined;
}

export function fromFirestoreFields(fields) {
  if (!fields || typeof fields !== "object") return {};
  const result = {};
  for (const [key, val] of Object.entries(fields)) {
    result[key] = fromFirestoreValue(val);
  }
  return result;
}

function firestoreDocUrl(firestoreOrigin, projectId, docPath) {
  const cleanOrigin = String(firestoreOrigin || EMULATOR_DEFAULTS.firestoreOrigin).replace(/\/+$/, "");
  const cleanPath = String(docPath || "").replace(/^\/+/, "");
  return `${cleanOrigin}/v1/projects/${projectId}/databases/(default)/documents/${cleanPath}`;
}

async function getEmulatorDoc({ firestoreOrigin, projectId, docPath, fetchImpl }) {
  const url = firestoreDocUrl(firestoreOrigin, projectId, docPath);
  const res = await fetchImpl(url, {
    method: "GET",
    headers: { Authorization: "Bearer owner" }
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Firestore emulator GET ${docPath} failed: ${res.status}`);
  }
  const json = await res.json();
  return fromFirestoreFields(json.fields || {});
}

async function patchEmulatorDoc({ firestoreOrigin, projectId, docPath, fieldsObj, maskPaths, fetchImpl }) {
  const baseUrl = firestoreDocUrl(firestoreOrigin, projectId, docPath);
  const params = new URLSearchParams();
  if (Array.isArray(maskPaths)) {
    for (const fieldPath of maskPaths) {
      params.append("updateMask.fieldPaths", fieldPath);
    }
  }
  const url = params.toString() ? `${baseUrl}?${params.toString()}` : baseUrl;
  const firestoreFields = {};
  for (const [k, v] of Object.entries(fieldsObj)) {
    firestoreFields[k] = toFirestoreValue(v);
  }
  const res = await fetchImpl(url, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer owner"
    },
    body: JSON.stringify({ fields: firestoreFields })
  });
  if (!res.ok) {
    const errBody = typeof res.text === "function" ? await res.text() : "";
    throw new Error(`Firestore emulator PATCH ${docPath} failed: ${res.status} ${errBody}`);
  }
  return res.json();
}

async function deleteEmulatorDoc({ firestoreOrigin, projectId, docPath, fetchImpl }) {
  const url = firestoreDocUrl(firestoreOrigin, projectId, docPath);
  const res = await fetchImpl(url, {
    method: "DELETE",
    headers: { Authorization: "Bearer owner" }
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`Firestore emulator DELETE ${docPath} failed: ${res.status}`);
  }
}

/**
 * Seeds a pending organization invitation document in the Firestore emulator.
 */
export async function seedEmulatorInvitation({
  firestoreOrigin = EMULATOR_DEFAULTS.firestoreOrigin,
  projectId = EMULATOR_DEFAULTS.projectId,
  orgId,
  orgName,
  invitationId,
  email,
  role = "editor",
  invitedBy = "smoke-admin",
  invitedByName = "Smoke Admin",
  inviteTokenHash,
  fetchImpl = fetch
}) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  const payload = {
    email: normalizedEmail,
    role,
    orgId,
    orgName,
    invitedBy,
    invitedByName,
    inviteTokenHash,
    createTime: new Date().toISOString()
  };

  return patchEmulatorDoc({
    firestoreOrigin,
    projectId,
    docPath: `orgs/${orgId}/invitations/${invitationId}`,
    fieldsObj: payload,
    fetchImpl
  });
}

/**
 * Completes email verification against the Firebase Auth Emulator OOB codes endpoint.
 */
export async function completeEmulatorEmailVerification({
  authOrigin = EMULATOR_DEFAULTS.authOrigin,
  projectId = EMULATOR_DEFAULTS.projectId,
  email,
  fetchImpl = fetch
}) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  const cleanOrigin = String(authOrigin).replace(/\/+$/, "");
  const oobListUrl = `${cleanOrigin}/emulator/v1/projects/${projectId}/oobCodes`;
  const listRes = await fetchImpl(oobListUrl, { method: "GET" });
  if (!listRes.ok) {
    throw new Error(`Auth emulator oobCodes fetch failed: ${listRes.status}`);
  }
  const body = await listRes.json();
  const codes = Array.isArray(body?.oobCodes) ? body.oobCodes : [];
  const matching = codes.filter(
    (entry) =>
      entry &&
      entry.requestType === "VERIFY_EMAIL" &&
      String(entry.email || "").trim().toLowerCase() === normalizedEmail
  );
  if (matching.length === 0) {
    throw new Error(`No pending VERIFY_EMAIL oobCode found in Auth emulator for ${normalizedEmail}`);
  }

  const latest = matching[matching.length - 1];
  const oobLink = latest.oobLink;
  if (!oobLink) {
    throw new Error(`Auth emulator oobCode entry for ${normalizedEmail} is missing oobLink`);
  }

  const verifyRes = await fetchImpl(oobLink, { method: "GET" });
  if (!verifyRes.ok) {
    throw new Error(`Failed to complete emulator email verification via oobLink: ${verifyRes.status}`);
  }
  return { verified: true, oobLink };
}

/**
 * Checks whether the Cloud Functions emulator is listening on functionsOrigin.
 */
export async function isFunctionsEmulatorReachable({
  functionsOrigin = EMULATOR_DEFAULTS.functionsOrigin,
  fetchImpl = fetch,
  timeoutMs = 1200
} = {}) {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    await fetchImpl(functionsOrigin, {
      method: "GET",
      signal: controller ? controller.signal : undefined
    });
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function evaluateEmulatorInvite({
  firestoreOrigin,
  projectId,
  email,
  orgId,
  invitationId,
  inviteToken,
  fetchImpl
}) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  const rawToken = String(inviteToken || "").trim();
  const parsed = rawToken ? parseCompositeInviteToken(rawToken) : null;
  const resolvedOrgId = String(orgId || parsed?.orgId || "").trim();
  const resolvedInvitationId = String(invitationId || parsed?.invitationId || "").trim();

  if (resolvedOrgId && resolvedInvitationId) {
    const inviteDoc = await getEmulatorDoc({
      firestoreOrigin,
      projectId,
      docPath: `orgs/${resolvedOrgId}/invitations/${resolvedInvitationId}`,
      fetchImpl
    });
    if (!inviteDoc) {
      return { allowed: false, isMember: false, hasInvite: false, reason: "invite_not_found" };
    }
    const docEmail = String(inviteDoc.email || "").trim().toLowerCase();
    if (rawToken) {
      const expectedHash = String(inviteDoc.inviteTokenHash || "");
      const providedHash = hashInviteSecret(parsed.secret);
      if (!expectedHash || expectedHash !== providedHash) {
        return { allowed: false, isMember: false, hasInvite: false, reason: "invite_token_invalid" };
      }
      if (normalizedEmail && docEmail !== normalizedEmail) {
        return { allowed: false, isMember: false, hasInvite: false, reason: "invite_email_mismatch" };
      }
      return {
        allowed: true,
        isMember: false,
        hasInvite: true,
        reason: "valid_invite_token",
        orgId: resolvedOrgId,
        invitationId: resolvedInvitationId
      };
    }
    if (!normalizedEmail || docEmail !== normalizedEmail) {
      return { allowed: false, isMember: false, hasInvite: false, reason: "invite_email_mismatch" };
    }
    return {
      allowed: true,
      isMember: false,
      hasInvite: true,
      reason: "valid_invite_ref",
      orgId: resolvedOrgId,
      invitationId: resolvedInvitationId
    };
  }

  return { allowed: false, isMember: false, hasInvite: false, reason: "not_invited" };
}

/**
 * Emulates the membership/invite Cloud Functions callables against the local Firestore emulator
 * when CI runs `--only auth,firestore` without starting the Functions emulator.
 */
export async function handleLocalEmulatorCallable({
  fnName,
  data = {},
  authHeader = "",
  firestoreOrigin = EMULATOR_DEFAULTS.firestoreOrigin,
  projectId = EMULATOR_DEFAULTS.projectId,
  fetchImpl = fetch
}) {
  if (fnName === "validateInviteAccess") {
    const result = await evaluateEmulatorInvite({
      firestoreOrigin,
      projectId,
      email: data.email,
      orgId: data.orgId,
      invitationId: data.invitationId,
      inviteToken: data.inviteToken,
      fetchImpl
    });
    return { status: 200, body: { result } };
  }

  if (fnName === "checkUserAccess") {
    const caller = decodeEmulatorJwtPayload(authHeader);
    if (!caller) {
      return { status: 401, body: { error: { status: "UNAUTHENTICATED", message: "Please sign in." } } };
    }
    const result = await evaluateEmulatorInvite({
      firestoreOrigin,
      projectId,
      email: caller.email || data.email,
      orgId: data.orgId,
      invitationId: data.invitationId,
      inviteToken: data.inviteToken,
      fetchImpl
    });
    return { status: 200, body: { result } };
  }

  if (fnName === "acceptInvitation") {
    const caller = decodeEmulatorJwtPayload(authHeader);
    if (!caller) {
      return { status: 401, body: { error: { status: "UNAUTHENTICATED", message: "Please sign in." } } };
    }
    if (!caller.emailVerified) {
      return {
        status: 400,
        body: {
          error: {
            status: "FAILED_PRECONDITION",
            message: "Please verify your email address before accepting invitations."
          }
        }
      };
    }

    const orgId = String(data.orgId || "").trim();
    const invitationId = String(data.invitationId || "").trim();
    if (!orgId || !invitationId) {
      return {
        status: 400,
        body: { error: { status: "INVALID_ARGUMENT", message: "orgId and invitationId are required." } }
      };
    }

    const [orgDoc, inviteDoc] = await Promise.all([
      getEmulatorDoc({ firestoreOrigin, projectId, docPath: `orgs/${orgId}`, fetchImpl }),
      getEmulatorDoc({ firestoreOrigin, projectId, docPath: `orgs/${orgId}/invitations/${invitationId}`, fetchImpl })
    ]);

    if (!orgDoc || !inviteDoc) {
      return {
        status: 404,
        body: { error: { status: "NOT_FOUND", message: "This invitation no longer exists." } }
      };
    }
    if (String(inviteDoc.email || "").trim().toLowerCase() !== caller.email) {
      return {
        status: 403,
        body: { error: { status: "PERMISSION_DENIED", message: "This invitation is for a different email address." } }
      };
    }

    const currentUsers = Array.isArray(orgDoc.users) ? [...orgDoc.users] : [];
    const seatLimit = Number(orgDoc.seatLimit) || 1;
    if (!currentUsers.includes(caller.uid) && currentUsers.length >= seatLimit) {
      return {
        status: 400,
        body: {
          error: {
            status: "FAILED_PRECONDITION",
            message: `The organization has reached its seat limit (${seatLimit}).`
          }
        }
      };
    }

    const role = String(inviteDoc.role || "editor").trim() || "editor";
    if (!currentUsers.includes(caller.uid)) {
      currentUsers.push(caller.uid);
    }
    const existingRoles = orgDoc.roles && typeof orgDoc.roles === "object" ? { ...orgDoc.roles } : {};
    existingRoles[caller.uid] = role;
    const superAdmins = Array.isArray(orgDoc.superAdmins) ? [...orgDoc.superAdmins] : [];
    const orgUpdates = { users: currentUsers, roles: existingRoles };
    const orgMask = ["users", "roles"];
    if (role === "admin" && !superAdmins.includes(caller.uid)) {
      superAdmins.push(caller.uid);
      orgUpdates.superAdmins = superAdmins;
      orgMask.push("superAdmins");
    }

    await patchEmulatorDoc({
      firestoreOrigin,
      projectId,
      docPath: `orgs/${orgId}`,
      fieldsObj: orgUpdates,
      maskPaths: orgMask,
      fetchImpl
    });

    await patchEmulatorDoc({
      firestoreOrigin,
      projectId,
      docPath: `orgs/${orgId}/members/${caller.uid}`,
      fieldsObj: {
        email: caller.email,
        displayName: caller.displayName || caller.email.split("@")[0],
        role
      },
      fetchImpl
    });

    const modelDoc = await getEmulatorDoc({
      firestoreOrigin,
      projectId,
      docPath: `models/${orgId}`,
      fetchImpl
    });
    if (modelDoc) {
      const editors = modelDoc.editors && typeof modelDoc.editors === "object" ? { ...modelDoc.editors } : {};
      const viewers = modelDoc.viewers && typeof modelDoc.viewers === "object" ? { ...modelDoc.viewers } : {};
      if (role === "viewer") {
        const viewerUsers = Array.isArray(viewers.users) ? [...viewers.users] : [];
        if (!viewerUsers.includes(caller.uid)) viewerUsers.push(caller.uid);
        viewers.users = viewerUsers;
        await patchEmulatorDoc({
          firestoreOrigin,
          projectId,
          docPath: `models/${orgId}`,
          fieldsObj: { viewers },
          maskPaths: ["viewers"],
          fetchImpl
        });
      } else {
        const editorUsers = Array.isArray(editors.users) ? [...editors.users] : [];
        if (!editorUsers.includes(caller.uid)) editorUsers.push(caller.uid);
        editors.users = editorUsers;
        await patchEmulatorDoc({
          firestoreOrigin,
          projectId,
          docPath: `models/${orgId}`,
          fieldsObj: { editors },
          maskPaths: ["editors"],
          fetchImpl
        });
      }
    }

    await deleteEmulatorDoc({
      firestoreOrigin,
      projectId,
      docPath: `orgs/${orgId}/invitations/${invitationId}`,
      fetchImpl
    });

    return { status: 200, body: { result: { orgId, role } } };
  }

  if (fnName === "deleteOrganization") {
    const orgId = String(data.orgId || "").trim();
    if (orgId) {
      await deleteEmulatorDoc({ firestoreOrigin, projectId, docPath: `orgs/${orgId}`, fetchImpl });
    }
    return { status: 200, body: { result: { deleted: true } } };
  }

  return {
    status: 404,
    body: { error: { status: "NOT_FOUND", message: `Unknown callable: ${fnName}` } }
  };
}

const BASE_CALLABLE_ALLOW_HEADERS = Object.freeze([
  "content-type",
  "authorization",
  "firebase-instance-id-token",
  "x-firebase-appcheck",
  "x-correlation-id"
]);

const LOCAL_CORS_ORIGIN_PATTERN = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i;

/**
 * Builds CORS headers for the local emulator callable bridge, including x-correlation-id
 * and any requested preflight headers.
 */
export function buildLocalCallableCorsHeaders(requestHeaders = {}) {
  const headers = requestHeaders && typeof requestHeaders === "object" ? requestHeaders : {};
  const rawOrigin = String(headers.origin || headers.Origin || "").trim();
  const allowedOrigin = LOCAL_CORS_ORIGIN_PATTERN.test(rawOrigin) ? rawOrigin : "*";
  const requestedRaw =
    headers["access-control-request-headers"] || headers["Access-Control-Request-Headers"] || "";
  const allowedHeaders = [...BASE_CALLABLE_ALLOW_HEADERS];
  const seen = new Set(allowedHeaders);

  for (const part of String(requestedRaw).split(",")) {
    const normalized = part.trim().toLowerCase();
    if (/^[a-z0-9-]+$/.test(normalized) && !seen.has(normalized)) {
      seen.add(normalized);
      allowedHeaders.push(normalized);
    }
  }

  const corsHeaders = {
    "access-control-allow-origin": allowedOrigin,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": allowedHeaders.join(", ")
  };
  if (allowedOrigin !== "*") {
    corsHeaders.vary = "Origin";
  }
  return corsHeaders;
}

/**
 * Intercepts callable requests to the local Functions emulator origin and routes them
 * through handleLocalEmulatorCallable against the live Firestore emulator.
 */
export async function installLocalCallableBridge(
  page,
  {
    firestoreOrigin = EMULATOR_DEFAULTS.firestoreOrigin,
    functionsOrigin = EMULATOR_DEFAULTS.functionsOrigin,
    projectId = EMULATOR_DEFAULTS.projectId,
    fetchImpl = fetch
  } = {}
) {
  const cleanFunctionsOrigin = String(functionsOrigin).replace(/\/+$/, "");
  await page.route(`${cleanFunctionsOrigin}/**`, async (route) => {
    const request = route.request();
    const requestHeaders = (typeof request.headers === "function" ? request.headers() : {}) || {};
    const corsHeaders = buildLocalCallableCorsHeaders(requestHeaders);

    if (request.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: corsHeaders });
      return;
    }

    const parsedUrl = new URL(request.url());
    const segments = parsedUrl.pathname.split("/").filter(Boolean);
    const fnName = segments[segments.length - 1] || "";

    let bodyJson;
    try {
      bodyJson = request.postDataJSON() || {};
    } catch {
      bodyJson = {};
    }

    const authHeader = requestHeaders.authorization || requestHeaders.Authorization || "";
    let response;
    try {
      response = await handleLocalEmulatorCallable({
        fnName,
        data: bodyJson?.data || {},
        authHeader,
        firestoreOrigin,
        projectId,
        fetchImpl
      });
    } catch (err) {
      response = {
        status: 500,
        body: {
          error: {
            status: "INTERNAL",
            message: err instanceof Error ? err.message : String(err)
          }
        }
      };
    }

    await route.fulfill({
      status: response.status,
      headers: {
        ...corsHeaders,
        "content-type": "application/json"
      },
      body: JSON.stringify(response.body)
    });
  });
}
