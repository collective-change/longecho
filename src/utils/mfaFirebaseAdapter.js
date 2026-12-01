// Thin adapter around Firebase Auth MFA APIs using namespace import so unit tests
// that mock partial `firebase/auth` exports remain unaffected.
import * as firebaseAuthSdk from "firebase/auth";
import { buildOtpAuthUri, TOTP_ISSUER } from "@/utils/mfa";

function getSdkExport(name) {
  try {
    return firebaseAuthSdk ? firebaseAuthSdk[name] : undefined;
  } catch {
    return undefined;
  }
}

export function isMfaRequiredError(error) {
  return Boolean(error && error.code === "auth/multi-factor-auth-required");
}

export function getEnrolledTotpFactors(user) {
  const multiFactorFn = getSdkExport("multiFactor");
  if (!user || typeof multiFactorFn !== "function") {
    return [];
  }
  try {
    const mfUser = multiFactorFn(user);
    const factors = Array.isArray(mfUser?.enrolledFactors) ? mfUser.enrolledFactors : [];
    return factors.map((f) => ({
      uid: f.uid,
      factorId: f.factorId,
      displayName: f.displayName || "",
      enrollmentTime: f.enrollmentTime || null,
      raw: f
    }));
  } catch {
    return [];
  }
}

export function extractMfaResolver(auth, error) {
  if (!isMfaRequiredError(error)) {
    throw new Error("Expected auth/multi-factor-auth-required error.");
  }
  const getResolverFn = getSdkExport("getMultiFactorResolver");
  const resolver =
    typeof getResolverFn === "function" ? getResolverFn(auth, error) : error.resolver;
  if (!resolver) {
    throw new Error("Multi-factor resolver is unavailable.");
  }
  const hints = Array.isArray(resolver.hints) ? resolver.hints : [];
  const totpHints = hints.filter((h) => h && h.factorId === "totp");
  return {
    resolver,
    hints,
    totpHints,
    email: error?.customData?.email || ""
  };
}

export async function startTotpEnrollmentSdk(user, issuer = TOTP_ISSUER) {
  if (!user) {
    const err = new Error("User must be signed in to enroll 2FA.");
    err.code = "auth/requires-recent-login";
    throw err;
  }
  const multiFactorFn = getSdkExport("multiFactor");
  const TotpGenerator = getSdkExport("TotpMultiFactorGenerator");
  if (typeof multiFactorFn !== "function" || !TotpGenerator) {
    const err = new Error("Firebase Auth TOTP MFA is unavailable.");
    err.code = "auth/operation-not-allowed";
    throw err;
  }

  const mfUser = multiFactorFn(user);
  const session = await mfUser.getSession();
  const totpSecret = await TotpGenerator.generateSecret(session);
  const accountName = user.email || user.displayName || user.uid || "user";
  const qrCodeUri =
    typeof totpSecret.generateQrCodeUrl === "function"
      ? totpSecret.generateQrCodeUrl(accountName, issuer)
      : buildOtpAuthUri({
          secret: totpSecret.secretKey,
          accountName,
          issuer
        });

  return {
    totpSecret,
    secretKey: totpSecret.secretKey,
    qrCodeUri,
    accountName,
    issuer
  };
}

export async function completeTotpEnrollmentSdk(
  user,
  totpSecret,
  code,
  displayName = "Authenticator App"
) {
  if (!user || !totpSecret) {
    const err = new Error("Missing active TOTP enrollment session.");
    err.code = "auth/session-expired";
    throw err;
  }
  const multiFactorFn = getSdkExport("multiFactor");
  const TotpGenerator = getSdkExport("TotpMultiFactorGenerator");
  const mfUser = multiFactorFn(user);
  const assertion = TotpGenerator.assertionForEnrollment(totpSecret, code);
  await mfUser.enroll(assertion, displayName);
  const enrolledFactors = getEnrolledTotpFactors(user);
  const totpFactor =
    enrolledFactors.find((f) => f.factorId === "totp") ||
    enrolledFactors[enrolledFactors.length - 1] ||
    null;
  return {
    enrollmentId: totpFactor?.uid || null,
    enrolledFactors
  };
}

export async function unenrollTotpFactorSdk(user, factorInfoOrUid) {
  if (!user) {
    const err = new Error("User must be signed in to disable 2FA.");
    err.code = "auth/requires-recent-login";
    throw err;
  }
  const multiFactorFn = getSdkExport("multiFactor");
  const mfUser = multiFactorFn(user);
  await mfUser.unenroll(factorInfoOrUid);
  return getEnrolledTotpFactors(user);
}

export async function resolveTotpSignInSdk(resolver, enrollmentId, code) {
  if (!resolver) {
    const err = new Error("MFA challenge session has expired.");
    err.code = "auth/session-expired";
    throw err;
  }
  const TotpGenerator = getSdkExport("TotpMultiFactorGenerator");
  const assertion = TotpGenerator.assertionForSignIn(enrollmentId, code);
  return resolver.resolveSignIn(assertion);
}
