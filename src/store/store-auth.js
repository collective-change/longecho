import { CURRENT_SCHEMA_VERSION } from "@/utils/schemaVersion";
import { defineStore } from "pinia";
import { LocalStorage, Loading, Notify } from "quasar";
import { firebaseAuth, firebaseDb, firebaseFunctions } from "@/boot/firebase";
import { httpsCallable } from "firebase/functions";
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  sendPasswordResetEmail,
  verifyPasswordResetCode,
  confirmPasswordReset,
  onAuthStateChanged,
  sendEmailVerification,
  signInWithPopup,
  GoogleAuthProvider,
  OAuthProvider,
  signInWithCustomToken,
  getAdditionalUserInfo
} from "firebase/auth";
import { doc, setDoc, serverTimestamp } from "firebase/firestore";
import { showErrorMessage } from "@/utils/util-show-error-message";
import { isPublicPath } from "@/router/public-paths";
import { i18n } from "@/boot/i18n";
import { validateInviteAccess, verifyUserAccess } from "@/utils/earlyAccess";
import { isFeatureEnabled } from "@/utils/featureFlags";
import { measure } from "@/utils/measure";
import { logger } from "@/utils/logger";
import { withIdempotencyKey } from "@/utils/idempotencyKey";
import {
  isMfaRequiredError,
  getEnrolledTotpFactors,
  extractMfaResolver,
  startTotpEnrollmentSdk,
  completeTotpEnrollmentSdk,
  unenrollTotpFactorSdk,
  resolveTotpSignInSdk
} from "@/utils/mfaFirebaseAdapter";
import { useUsersStore } from "./store-users";
import { useOrgsStore } from "./store-orgs";

// Kept outside reactive Pinia state so Firebase's MultiFactorResolver instance
// is never wrapped in a Vue Proxy.
let activeMfaResolver = null;
// Captures an onAuthStateChanged(user) event that fires while an invite/access
// gate is in flight, so session commit is deferred until admission succeeds.
let deferredAuthUser = null;

function createInitialMfaStatus() {
  return {
    enabled: false,
    enrolledFactors: [],
    remainingBackupCodes: null,
    totalBackupCodes: 0,
    generatedAt: null,
    loaded: false
  };
}

function normalizeInviteContext(raw) {
  if (!raw || typeof raw !== "object") return {};
  const ctx = {};
  if (typeof raw.email === "string" && raw.email.trim()) {
    ctx.email = raw.email.trim().toLowerCase();
  }
  if (typeof raw.orgId === "string" && raw.orgId.trim()) {
    ctx.orgId = raw.orgId.trim();
  }
  if (typeof raw.invitationId === "string" && raw.invitationId.trim()) {
    ctx.invitationId = raw.invitationId.trim();
  }
  if (typeof raw.inviteToken === "string" && raw.inviteToken.trim()) {
    ctx.inviteToken = raw.inviteToken.trim();
  }
  return ctx;
}

function mergeInviteContext(explicitContext, pendingContext) {
  return {
    ...normalizeInviteContext(pendingContext),
    ...normalizeInviteContext(explicitContext)
  };
}

function resolveDenialNotice(access) {
  if (access?.serviceUnavailable) {
    return {
      key: "authValidationUnavailable",
      type: "warning",
      gateState: "service_unavailable"
    };
  }
  if (access?.rateLimited) {
    return {
      key: "authValidationRateLimited",
      type: "warning",
      gateState: "denied"
    };
  }
  if (
    ["invite_token_invalid", "invite_expired", "invite_email_mismatch", "invite_not_found"].includes(
      access?.reason
    )
  ) {
    return {
      key: "authInviteInvalidOrExpired",
      type: "warning",
      gateState: "denied"
    };
  }
  return {
    key: "authAccessNotice",
    type: "info",
    gateState: "denied"
  };
}

async function rollbackUnadmittedUser(user) {
  try {
    if (user && typeof user.delete === "function") {
      await user.delete();
    } else {
      await signOut(firebaseAuth);
    }
  } catch {
    await signOut(firebaseAuth);
  }
}

function buildAuthUserInfo(user) {
  return {
    displayName: user.displayName,
    email: user.email,
    emailVerified: user.emailVerified,
    photoURL: user.photoURL,
    uid: user.uid,
    phoneNumber: user.phoneNumber,
    providerData: user.providerData
  };
}

async function verifyAccessOrGate(result, router, store = null, inviteContext = {}, isNewUserOverride = null) {
  const isNewUser =
    typeof isNewUserOverride === "boolean"
      ? isNewUserOverride
      : Boolean(getAdditionalUserInfo(result)?.isNewUser);
  if (isNewUser) {
    const user = result.user;
    const email = (user && user.email) || "";
    const mergedContext = mergeInviteContext(inviteContext, store?.pendingInviteContext);
    if (store) {
      store.registrationGateState = "verifying_access";
    }
    const access = await verifyUserAccess(user, mergedContext);
    if (!access.allowed) {
      if (store) {
        store.registrationGateState = "rolling_back";
      }
      deferredAuthUser = null;
      await rollbackUnadmittedUser(user);

      const notice = resolveDenialNotice(access);
      if (store) {
        store.registrationGateState = notice.gateState;
      }

      Notify.create({
        message: i18n.global.t(notice.key),
        type: notice.type,
        timeout: 7000
      });
      if (!access.serviceUnavailable && !access.rateLimited && router) {
        router.push({
          path: "/auth",
          query: { tab: "register", email: email || "" }
        });
      }
      return false;
    }

    await setDoc(
      doc(firebaseDb, "users", user.uid),
      {
        email,
        displayName: user.displayName || email.split("@")[0],
        registrationTime: serverTimestamp(),
        schemaVersion: CURRENT_SCHEMA_VERSION.users
      },
      { merge: true }
    );
    measure("signup_completed", { method: "oauth" });
    if (store) {
      store.registrationGateState = "admitted";
      store.pendingInviteContext = null;
    }
  }
  return true;
}

export const useAuthStore = defineStore("auth", {
  state: () => ({
    loggedIn: false,
    userId: null,
    user: null,
    mfaChallenge: null,
    mfaStatus: createInitialMfaStatus(),
    registrationGateState: "idle",
    authGateInFlight: false,
    pendingInviteContext: null
  }),

  actions: {
    setLoggedIn(value) {
      this.loggedIn = value;
    },

    setUserId(value) {
      this.userId = value;
    },

    setUser(value) {
      this.user = value;
    },

    setPendingInviteContext(context) {
      const normalized = normalizeInviteContext(context);
      this.pendingInviteContext = Object.keys(normalized).length ? normalized : null;
    },

    clearPendingInviteContext() {
      this.pendingInviteContext = null;
    },

    commitAuthenticatedSession(user, { skipProfileWrite = false, skipRouterRedirect = false } = {}) {
      if (!user) return;
      this.setLoggedIn(true);
      this.setUserId(firebaseAuth.currentUser?.uid || user.uid);
      const authUserInfo = buildAuthUserInfo(user);
      this.setUser({ ...authUserInfo });
      const enrolledFactors = getEnrolledTotpFactors(user);
      this.mfaStatus = {
        ...this.mfaStatus,
        enabled: enrolledFactors.length > 0,
        enrolledFactors
      };
      if (!skipProfileWrite) {
        const profileUpdates = { ...authUserInfo };
        delete profileUpdates.phoneNumber;
        delete profileUpdates.providerData;
        useUsersStore(this.$pinia).updateUser({
          id: user.uid,
          updates: profileUpdates
        });
      }
      LocalStorage.set("loggedIn", true);
      if (!skipRouterRedirect && this.$router?.currentRoute?.value?.path == "/auth") {
        this.$router.push("/orgs");
      }
    },

    async registerUser(payload) {
      Loading.show();
      const email = String(payload?.email || "").trim().toLowerCase();
      const inviteContext = mergeInviteContext(payload, this.pendingInviteContext);

      try {
        // 1. Pre-validate invite/email server-side BEFORE creating a Firebase Auth user
        if (isFeatureEnabled("controlledInviteValidation")) {
          this.registrationGateState = "validating_invite";
          const preCheck = await validateInviteAccess({
            ...inviteContext,
            email
          });
          if (!preCheck.allowed) {
            const notice = resolveDenialNotice(preCheck);
            this.registrationGateState = notice.gateState;
            Loading.hide();
            Notify.create({
              message: i18n.global.t(notice.key),
              type: notice.type,
              timeout: 7000
            });
            if (!preCheck.serviceUnavailable && !preCheck.rateLimited && this.$router) {
              this.$router.push({
                path: "/auth",
                query: { tab: "register", email: email || "" }
              });
            }
            return;
          }
        }

        // 2. Create Auth user under gate lock so onAuthStateChanged cannot race ahead
        this.authGateInFlight = true;
        deferredAuthUser = null;
        this.registrationGateState = "creating_account";

        const cred = await createUserWithEmailAndPassword(
          firebaseAuth,
          email,
          payload.password
        );

        // 3. Authoritative server-side verification after authentication
        this.registrationGateState = "verifying_access";
        const access = await verifyUserAccess(cred.user, inviteContext);
        if (!access.allowed) {
          this.registrationGateState = "rolling_back";
          deferredAuthUser = null;
          await rollbackUnadmittedUser(cred.user);

          const notice = resolveDenialNotice(access);
          this.registrationGateState = notice.gateState;

          Loading.hide();
          Notify.create({
            message: i18n.global.t(notice.key),
            type: notice.type,
            timeout: 7000
          });
          if (!access.serviceUnavailable && !access.rateLimited && this.$router) {
            this.$router.push({
              path: "/auth",
              query: { tab: "register", email: email || "" }
            });
          }
          return;
        }

        // 4. User is admitted: send verification email and create profile
        sendEmailVerification(cred.user).catch((error) =>
          logger.warn("Could not send verification email", {
            action: "auth.register.sendEmailVerification",
            errorCode: error?.code || "unknown"
          })
        );

        await setDoc(doc(firebaseDb, "users", cred.user.uid), {
          email,
          displayName: email.split("@")[0],
          registrationTime: serverTimestamp(),
          schemaVersion: CURRENT_SCHEMA_VERSION.users
        });
        measure("signup_completed", { method: "email" });

        this.registrationGateState = "admitted";
        this.pendingInviteContext = null;
        this.authGateInFlight = false;
        const pendingUser = deferredAuthUser;
        deferredAuthUser = null;
        if (pendingUser) {
          this.commitAuthenticatedSession(pendingUser, {
            skipProfileWrite: true,
            skipRouterRedirect: true
          });
        } else {
          this.setLoggedIn(true);
          this.setUserId(cred.user.uid);
          this.setUser(buildAuthUserInfo(cred.user));
          LocalStorage.set("loggedIn", true);
        }

        Loading.hide();
        if (this.$router) {
          this.$router.push("/orgs");
        }
      } catch (error) {
        deferredAuthUser = null;
        this.registrationGateState = "idle";
        Loading.hide();
        showErrorMessage("Error", error.message);
      } finally {
        this.authGateInFlight = false;
      }
    },

    loginUser(payload) {
      Loading.show();
      this.mfaChallenge = null;
      activeMfaResolver = null;
      return signInWithEmailAndPassword(
        firebaseAuth,
        payload.email,
        payload.password
      )
        .then(() => {
          if (this.$router) {
            this.$router.push("/");
          }
          Loading.hide();
        })
        .catch((error) => {
          Loading.hide();
          if (isMfaRequiredError(error)) {
            this.beginMfaChallenge(error, { email: payload?.email || "", provider: "password" });
            return { mfaRequired: true };
          }
          showErrorMessage("Error", error.message);
        });
    },

    async _signInWithOAuthProvider(providerName, buildProvider, inviteContext = {}) {
      Loading.show();
      this.mfaChallenge = null;
      activeMfaResolver = null;
      this.authGateInFlight = true;
      deferredAuthUser = null;
      try {
        const provider = buildProvider();
        const result = await signInWithPopup(firebaseAuth, provider);
        const additional = getAdditionalUserInfo(result);
        const isNewUser = Boolean(additional && additional.isNewUser);
        const allowed = await verifyAccessOrGate(result, this.$router, this, inviteContext, isNewUser);
        Loading.hide();
        if (!allowed) return null;

        this.authGateInFlight = false;
        const pendingUser = deferredAuthUser;
        deferredAuthUser = null;
        if (pendingUser) {
          this.commitAuthenticatedSession(pendingUser, { skipProfileWrite: isNewUser });
        }
        return result.user;
      } catch (error) {
        deferredAuthUser = null;
        Loading.hide();
        if (error && error.code === "auth/popup-closed-by-user") {
          return null;
        }
        if (isMfaRequiredError(error)) {
          this.beginMfaChallenge(error, { provider: providerName });
          return { mfaRequired: true };
        }
        if (error && error.code === "auth/account-exists-with-different-credential") {
          showErrorMessage("Account Exists", i18n.global.t("authAccountCollisionMsg"));
          return null;
        }
        showErrorMessage("Error", error.message);
        throw error;
      } finally {
        this.authGateInFlight = false;
      }
    },

    loginWithGoogle(inviteContext = {}) {
      return this._signInWithOAuthProvider(
        "google",
        () => {
          const provider = new GoogleAuthProvider();
          provider.addScope("profile");
          provider.addScope("email");
          return provider;
        },
        inviteContext
      );
    },

    loginWithMicrosoft(inviteContext = {}) {
      return this._signInWithOAuthProvider(
        "microsoft",
        () => {
          const provider = new OAuthProvider("microsoft.com");
          provider.setCustomParameters({ prompt: "select_account" });
          return provider;
        },
        inviteContext
      );
    },

    loginWithApple(inviteContext = {}) {
      return this._signInWithOAuthProvider(
        "apple",
        () => {
          const provider = new OAuthProvider("apple.com");
          provider.addScope("email");
          provider.addScope("name");
          return provider;
        },
        inviteContext
      );
    },

    async loginWithCustomToken(token) {
      Loading.show();
      try {
        const result = await signInWithCustomToken(firebaseAuth, token);
        Loading.hide();
        return result.user;
      } catch (error) {
        Loading.hide();
        showErrorMessage("Error", error.message);
        throw error;
      }
    },

    logoutUser() {
      signOut(firebaseAuth);
    },

    async deleteAccount() {
      Loading.show();
      try {
        const deleteUserAccountFn = httpsCallable(firebaseFunctions, "deleteUserAccount");
        await deleteUserAccountFn();
        Notify.create(i18n.global.t("toastAccountDeleted"));
        await signOut(firebaseAuth);
      } catch (error) {
        logger.warn("deleteUserAccount callable failed, falling back to direct delete", {
          action: "auth.deleteAccount",
          errorCode: error?.code || "unknown"
        });
        try {
          if (firebaseAuth.currentUser) {
            await firebaseAuth.currentUser.delete();
          }
          Notify.create(i18n.global.t("toastAccountDeleted"));
        } catch (authError) {
          showErrorMessage("Error deleting account", authError.message || error.message);
          throw authError;
        }
      } finally {
        Loading.hide();
      }
    },

    async sendPasswordResetEmail(payload) {
      try {
        let sentViaFunction = false;
        if (firebaseFunctions && typeof httpsCallable === "function") {
          try {
            const loc = i18n?.global?.locale;
            const locale =
              typeof loc === "string"
                ? loc
                : loc && typeof loc.value === "string"
                  ? loc.value
                  : "en-us";
            const fn = httpsCallable(firebaseFunctions, "requestPasswordReset");
            await fn({ email: payload.email, locale });
            sentViaFunction = true;
          } catch (fnError) {
            const code = fnError && fnError.code;
            if (
              code === "functions/resource-exhausted" ||
              code === "resource-exhausted" ||
              code === "functions/invalid-argument" ||
              code === "invalid-argument"
            ) {
              throw fnError;
            }
          }
        }
        if (!sentViaFunction) {
          await sendPasswordResetEmail(firebaseAuth, payload.email);
        }
        Notify.create(i18n.global.t("toastEmailSent"));
      } catch (error) {
        showErrorMessage("Error", error.message);
      }
    },

    async verifyPasswordResetCode(oobCode) {
      try {
        const email = await verifyPasswordResetCode(firebaseAuth, oobCode);
        logger.info("Verified password reset action code", {
          action: "auth.verifyPasswordResetCode"
        });
        return email;
      } catch (error) {
        logger.warn("Failed to verify password reset action code", {
          action: "auth.verifyPasswordResetCode",
          errorCode: error?.code || "unknown"
        });
        throw error;
      }
    },

    async confirmPasswordReset({ oobCode, newPassword }) {
      try {
        await confirmPasswordReset(firebaseAuth, oobCode, newPassword);
        logger.info("Confirmed password reset", {
          action: "auth.confirmPasswordReset"
        });
      } catch (error) {
        logger.warn("Failed to confirm password reset", {
          action: "auth.confirmPasswordReset",
          errorCode: error?.code || "unknown"
        });
        throw error;
      }
    },

    beginMfaChallenge(error, { email = "", provider = "password" } = {}) {
      const extracted = extractMfaResolver(firebaseAuth, error);
      activeMfaResolver = extracted.resolver;
      this.mfaChallenge = {
        hints: extracted.hints.map((h) => ({
          uid: h.uid,
          factorId: h.factorId,
          displayName: h.displayName || ""
        })),
        email: email || extracted.email || "",
        provider
      };
      logger.info("MFA challenge state initialized", {
        action: "auth.mfa.challenge",
        provider,
        hintCount: this.mfaChallenge.hints.length
      });
      return this.mfaChallenge;
    },

    clearMfaChallenge() {
      activeMfaResolver = null;
      this.mfaChallenge = null;
    },

    async resolveMfaWithTotp({ code, enrollmentId } = {}) {
      const resolver = activeMfaResolver;
      const hintUid =
        enrollmentId ||
        this.mfaChallenge?.hints?.find((h) => h.factorId === "totp")?.uid ||
        this.mfaChallenge?.hints?.[0]?.uid;
      const provider = this.mfaChallenge?.provider || "password";
      this.authGateInFlight = provider !== "password";
      deferredAuthUser = null;
      try {
        const result = await resolveTotpSignInSdk(resolver, hintUid, code);
        activeMfaResolver = null;
        this.mfaChallenge = null;

        if (provider !== "password") {
          const additional = getAdditionalUserInfo(result);
          const isNewUser = Boolean(additional && additional.isNewUser);
          const allowed = await verifyAccessOrGate(result, this.$router, this, {}, isNewUser);
          if (!allowed) return null;
          this.authGateInFlight = false;
          const pendingUser = deferredAuthUser;
          deferredAuthUser = null;
          if (pendingUser) {
            this.commitAuthenticatedSession(pendingUser, { skipProfileWrite: isNewUser });
          }
        } else if (this.$router) {
          this.$router.push("/");
        }
        return result.user;
      } finally {
        this.authGateInFlight = false;
      }
    },

    async resolveMfaWithBackupCode({ backupCode, email, enrollmentId } = {}) {
      const hintUid =
        enrollmentId ||
        this.mfaChallenge?.hints?.find((h) => h.factorId === "totp")?.uid ||
        this.mfaChallenge?.hints?.[0]?.uid ||
        "";
      const targetEmail = (email || this.mfaChallenge?.email || "").trim();
      const fn = httpsCallable(firebaseFunctions, "consumeMfaBackupCode");
      const response = await fn(
        withIdempotencyKey({
          email: targetEmail,
          backupCode,
          enrollmentId: hintUid
        })
      );
      const { customToken, remainingCodes } = response.data || {};
      const cred = await signInWithCustomToken(firebaseAuth, customToken);
      activeMfaResolver = null;
      this.mfaChallenge = null;
      if (this.$router) {
        this.$router.push("/");
      }
      return {
        user: cred.user,
        remainingCodes
      };
    },

    async refreshMfaStatus() {
      const user = firebaseAuth.currentUser;
      if (!user) {
        this.mfaStatus = createInitialMfaStatus();
        return this.mfaStatus;
      }
      const enrolledFactors = getEnrolledTotpFactors(user);
      let serverStatus = null;
      if (firebaseFunctions && typeof httpsCallable === "function") {
        try {
          const fn = httpsCallable(firebaseFunctions, "getMfaStatus");
          const res = await fn({});
          serverStatus = res?.data || null;
        } catch (err) {
          logger.warn("Could not fetch MFA backup status from Cloud Functions", {
            action: "auth.mfa.status",
            errorCode: err?.code || "unknown"
          });
        }
      }
      this.mfaStatus = {
        enabled: enrolledFactors.length > 0 || Boolean(serverStatus?.enabled),
        enrolledFactors,
        remainingBackupCodes:
          typeof serverStatus?.remainingBackupCodes === "number"
            ? serverStatus.remainingBackupCodes
            : null,
        totalBackupCodes:
          typeof serverStatus?.totalBackupCodes === "number" ? serverStatus.totalBackupCodes : 0,
        generatedAt: serverStatus?.generatedAt || null,
        loaded: true
      };
      return this.mfaStatus;
    },

    async startTotpEnrollment() {
      return startTotpEnrollmentSdk(firebaseAuth.currentUser);
    },

    async completeTotpEnrollment({ totpSecret, code, displayName = "Authenticator App" } = {}) {
      const result = await completeTotpEnrollmentSdk(
        firebaseAuth.currentUser,
        totpSecret,
        code,
        displayName
      );
      this.mfaStatus = {
        ...this.mfaStatus,
        enabled: true,
        enrolledFactors: result.enrolledFactors,
        loaded: true
      };
      return result;
    },

    async generateMfaBackupCodes({ enrollmentId = null, regenerate = false } = {}) {
      const fn = httpsCallable(firebaseFunctions, "generateMfaBackupCodes");
      const res = await fn(withIdempotencyKey({ enrollmentId, regenerate }));
      const data = res?.data || {};
      this.mfaStatus = {
        ...this.mfaStatus,
        enabled: true,
        remainingBackupCodes:
          typeof data.remainingCount === "number"
            ? data.remainingCount
            : Array.isArray(data.codes)
              ? data.codes.length
              : 0,
        totalBackupCodes:
          typeof data.totalCount === "number"
            ? data.totalCount
            : Array.isArray(data.codes)
              ? data.codes.length
              : 0,
        generatedAt: data.generatedAt || null,
        loaded: true
      };
      return data;
    },

    async unenrollTotpFactor(factorInfoOrUid) {
      const remainingFactors = await unenrollTotpFactorSdk(
        firebaseAuth.currentUser,
        factorInfoOrUid
      );
      if (firebaseFunctions && typeof httpsCallable === "function") {
        try {
          const fn = httpsCallable(firebaseFunctions, "revokeMfaBackupCodes");
          await fn(withIdempotencyKey({}));
        } catch (err) {
          logger.warn("Failed to revoke MFA backup codes after unenrollment", {
            action: "auth.mfa.revokeBackupCodes",
            errorCode: err?.code || "unknown"
          });
        }
      }
      this.mfaStatus = {
        ...createInitialMfaStatus(),
        enabled: remainingFactors.length > 0,
        enrolledFactors: remainingFactors,
        loaded: true
      };
      return remainingFactors;
    },

    handleAuthStateChange() {
      onAuthStateChanged(firebaseAuth, (user) => {
        Loading.hide();
        if (user) {
          if (this.authGateInFlight) {
            deferredAuthUser = user;
            logger.debug("Deferring auth session commit while access gate is in flight", {
              action: "auth.onAuthStateChanged.deferred",
              gateState: this.registrationGateState
            });
            return;
          }
          this.commitAuthenticatedSession(user);
        } else {
          deferredAuthUser = null;
          this.setLoggedIn(false);
          this.setUserId(null);
          this.setUser(null);
          activeMfaResolver = null;
          this.mfaChallenge = null;
          this.mfaStatus = createInitialMfaStatus();
          LocalStorage.set("loggedIn", false);
          if (!this.authGateInFlight && !isPublicPath(window.location.pathname) && this.$router) {
            this.$router.replace("/auth");
          }
          useOrgsStore(this.$pinia).clearOrgs();
        }
      });
    }
  }
});

export default useAuthStore;
