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
import { verifyUserAccess } from "@/utils/earlyAccess";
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

async function verifyAccessOrGate(result, router) {
  const additional = getAdditionalUserInfo(result);
  if (additional && additional.isNewUser) {
    const user = result.user;
    const email = (user && user.email) || "";
    const access = await verifyUserAccess(user);
    if (!access.allowed) {
      try {
        await user.delete();
      } catch {
        await signOut(firebaseAuth);
      }

      Notify.create({
        message: i18n.global.t("authAccessNotice"),
        type: "info",
        timeout: 7000
      });
      if (router) {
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
        registrationTime: serverTimestamp()
      },
      { merge: true }
    );
    measure("signup_completed", { method: "oauth" });
  }
  return true;
}

export const useAuthStore = defineStore("auth", {
  state: () => ({
    loggedIn: false,
    userId: null,
    user: null,
    mfaChallenge: null,
    mfaStatus: createInitialMfaStatus()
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

    async registerUser(payload) {
      Loading.show();
      try {
        // 1. Authenticate FIRST: createUserWithEmailAndPassword
        const cred = await createUserWithEmailAndPassword(
          firebaseAuth,
          payload.email,
          payload.password
        );

        // 2. Verify access server-side (or via authenticated query)
        const access = await verifyUserAccess(cred.user);
        if (!access.allowed) {
          try {
            await cred.user.delete();
          } catch {
            await signOut(firebaseAuth);
          }

          Loading.hide();
          Notify.create({
            message: i18n.global.t("authAccessNotice"),
            type: "info",
            timeout: 7000
          });
          if (this.$router) {
            this.$router.push({
              path: "/auth",
              query: { tab: "register", email: payload.email || "" }
            });
          }
          return;
        }

        // 3. User is invited: send verification email and create profile
        sendEmailVerification(cred.user).catch((error) =>
          console.warn("Could not send verification email:", error.message)
        );

        await setDoc(doc(firebaseDb, "users", cred.user.uid), {
          email: payload.email,
          displayName: payload.email.split("@")[0],
          registrationTime: serverTimestamp(),
          schemaVersion: CURRENT_SCHEMA_VERSION.users
        });
        measure("signup_completed", { method: "email" });

        Loading.hide();
        if (this.$router) {
          this.$router.push("/orgs");
        }
      } catch (error) {
        Loading.hide();
        showErrorMessage("Error", error.message);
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

    async loginWithGoogle() {
      Loading.show();
      this.mfaChallenge = null;
      activeMfaResolver = null;
      try {
        const provider = new GoogleAuthProvider();
        provider.addScope("profile");
        provider.addScope("email");
        const result = await signInWithPopup(firebaseAuth, provider);
        const allowed = await verifyAccessOrGate(result, this.$router);
        Loading.hide();
        if (!allowed) return null;
        return result.user;
      } catch (error) {
        Loading.hide();
        if (error && error.code === "auth/popup-closed-by-user") {
          return null;
        }
        if (isMfaRequiredError(error)) {
          this.beginMfaChallenge(error, { provider: "google" });
          return { mfaRequired: true };
        }
        if (error && error.code === "auth/account-exists-with-different-credential") {
          showErrorMessage("Account Exists", i18n.global.t("authAccountCollisionMsg"));
          return null;
        }
        showErrorMessage("Error", error.message);
        throw error;
      }
    },

    async loginWithMicrosoft() {
      Loading.show();
      this.mfaChallenge = null;
      activeMfaResolver = null;
      try {
        const provider = new OAuthProvider("microsoft.com");
        provider.setCustomParameters({ prompt: "select_account" });
        const result = await signInWithPopup(firebaseAuth, provider);
        const allowed = await verifyAccessOrGate(result, this.$router);
        Loading.hide();
        if (!allowed) return null;
        return result.user;
      } catch (error) {
        Loading.hide();
        if (error && error.code === "auth/popup-closed-by-user") {
          return null;
        }
        if (isMfaRequiredError(error)) {
          this.beginMfaChallenge(error, { provider: "microsoft" });
          return { mfaRequired: true };
        }
        if (error && error.code === "auth/account-exists-with-different-credential") {
          showErrorMessage("Account Exists", i18n.global.t("authAccountCollisionMsg"));
          return null;
        }
        showErrorMessage("Error", error.message);
        throw error;
      }
    },

    async loginWithApple() {
      Loading.show();
      this.mfaChallenge = null;
      activeMfaResolver = null;
      try {
        const provider = new OAuthProvider("apple.com");
        provider.addScope("email");
        provider.addScope("name");
        const result = await signInWithPopup(firebaseAuth, provider);
        const allowed = await verifyAccessOrGate(result, this.$router);
        Loading.hide();
        if (!allowed) return null;
        return result.user;
      } catch (error) {
        Loading.hide();
        if (error && error.code === "auth/popup-closed-by-user") {
          return null;
        }
        if (isMfaRequiredError(error)) {
          this.beginMfaChallenge(error, { provider: "apple" });
          return { mfaRequired: true };
        }
        if (error && error.code === "auth/account-exists-with-different-credential") {
          showErrorMessage("Account Exists", i18n.global.t("authAccountCollisionMsg"));
          return null;
        }
        showErrorMessage("Error", error.message);
        throw error;
      }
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
        console.warn("deleteUserAccount callable failed, falling back to direct delete:", error);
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
      const result = await resolveTotpSignInSdk(resolver, hintUid, code);
      activeMfaResolver = null;
      this.mfaChallenge = null;

      if (provider !== "password") {
        const allowed = await verifyAccessOrGate(result, this.$router);
        if (!allowed) return null;
      } else if (this.$router) {
        this.$router.push("/");
      }
      return result.user;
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
          this.setLoggedIn(true);
          this.setUserId(firebaseAuth.currentUser.uid);
          const authUserInfo = {
            displayName: user.displayName,
            email: user.email,
            emailVerified: user.emailVerified,
            photoURL: user.photoURL,
            uid: user.uid,
            phoneNumber: user.phoneNumber,
            providerData: user.providerData
          };
          this.setUser({ ...authUserInfo });
          const enrolledFactors = getEnrolledTotpFactors(user);
          this.mfaStatus = {
            ...this.mfaStatus,
            enabled: enrolledFactors.length > 0,
            enrolledFactors
          };
          const profileUpdates = { ...authUserInfo };
          delete profileUpdates.phoneNumber;
          delete profileUpdates.providerData;
          useUsersStore(this.$pinia).updateUser({
            id: user.uid,
            updates: profileUpdates
          });
          LocalStorage.set("loggedIn", true);
          if (this.$router?.currentRoute?.value?.path == "/auth") {
            this.$router.push("/orgs");
          }
        } else {
          this.setLoggedIn(false);
          this.setUserId(null);
          this.setUser(null);
          activeMfaResolver = null;
          this.mfaChallenge = null;
          this.mfaStatus = createInitialMfaStatus();
          LocalStorage.set("loggedIn", false);
          if (!isPublicPath(window.location.pathname) && this.$router) {
            this.$router.replace("/auth");
          }
          useOrgsStore(this.$pinia).clearOrgs();
        }
      });
    }
  }
});

export default useAuthStore;
