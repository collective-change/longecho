import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPiniaInstance } from "@/store/index";
import { initFeatureFlags, resetFeatureFlags } from "@/utils/featureFlags";

const {
  mockLocalStorageSet,
  mockNotifyCreate,
  mockDeleteUser,
  mockUser,
  mockCreateUser,
  mockSignOut,
  mockSendEmailVerification,
  mockGetAdditionalUserInfo,
  mockSignInWithEmailAndPassword,
  mockSignInWithCustomToken,
  mockOnAuthStateChanged,
  mockSetDoc,
  mockFirebaseAuth,
  mockValidateInviteAccess,
  mockVerifyUserAccess,
  mockShowErrorMessage,
  mockIsPublicPath
} = vi.hoisted(() => {
  const deleteUser = vi.fn().mockResolvedValue(undefined);
  return {
    mockLocalStorageSet: vi.fn(),
    mockNotifyCreate: vi.fn(),
    mockDeleteUser: deleteUser,
    mockUser: {
      uid: "test-user-uid",
      email: "invited@tzuchi.org.tw",
      delete: deleteUser
    },
    mockCreateUser: vi.fn(),
    mockSignOut: vi.fn(),
    mockSendEmailVerification: vi.fn().mockResolvedValue(undefined),
    mockGetAdditionalUserInfo: vi.fn(),
    mockSignInWithEmailAndPassword: vi.fn(),
    mockSignInWithCustomToken: vi.fn(),
    mockOnAuthStateChanged: vi.fn(),
    mockSetDoc: vi.fn().mockResolvedValue(undefined),
    mockFirebaseAuth: { currentUser: null },
    mockValidateInviteAccess: vi.fn(),
    mockVerifyUserAccess: vi.fn(),
    mockShowErrorMessage: vi.fn(),
    mockIsPublicPath: vi.fn()
  };
});

vi.mock("quasar", () => ({
  LocalStorage: { set: (...args) => mockLocalStorageSet(...args), get: vi.fn() },
  Loading: { show: vi.fn(), hide: vi.fn() },
  Notify: { create: (...args) => mockNotifyCreate(...args) }
}));

vi.mock("firebase/auth", () => ({
  createUserWithEmailAndPassword: (...args) => mockCreateUser(...args),
  signInWithEmailAndPassword: (...args) => mockSignInWithEmailAndPassword(...args),
  signOut: (...args) => mockSignOut(...args),
  sendPasswordResetEmail: vi.fn(),
  verifyPasswordResetCode: vi.fn(),
  confirmPasswordReset: vi.fn(),
  onAuthStateChanged: (...args) => mockOnAuthStateChanged(...args),
  sendEmailVerification: (...args) => mockSendEmailVerification(...args),
  signInWithPopup: vi.fn(),
  GoogleAuthProvider: vi.fn().mockImplementation(function () {
    this.addScope = vi.fn();
  }),
  OAuthProvider: vi.fn().mockImplementation(function () {
    this.addScope = vi.fn();
    this.setCustomParameters = vi.fn();
  }),
  signInWithCustomToken: (...args) => mockSignInWithCustomToken(...args),
  getAdditionalUserInfo: (...args) => mockGetAdditionalUserInfo(...args)
}));

vi.mock("firebase/firestore", () => ({
  collection: vi.fn(),
  doc: vi.fn((_db, col, id) => ({ path: `${col}/${id}` })),
  setDoc: (...args) => mockSetDoc(...args),
  addDoc: vi.fn(),
  deleteDoc: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
  orderBy: vi.fn(),
  writeBatch: vi.fn(),
  onSnapshot: vi.fn(),
  DocumentReference: class {},
  serverTimestamp: vi.fn(() => "MOCK_TIMESTAMP")
}));

vi.mock("@/boot/firebase", () => ({
  firebaseAuth: mockFirebaseAuth,
  firebaseDb: {},
  firebaseFunctions: {}
}));

vi.mock("@/utils/earlyAccess", () => ({
  validateInviteAccess: (...args) => mockValidateInviteAccess(...args),
  verifyUserAccess: (...args) => mockVerifyUserAccess(...args),
  extractInviteContextFromQuery: vi.fn(() => ({})),
  checkEmailHasPendingInvitation: vi.fn()
}));

vi.mock("@/utils/util-show-error-message", () => ({
  showErrorMessage: (...args) => mockShowErrorMessage(...args)
}));

vi.mock("@/router/public-paths", () => ({
  isPublicPath: (...args) => mockIsPublicPath(...args)
}));

vi.mock("@/boot/i18n", () => ({
  i18n: {
    global: {
      t: vi.fn((k) => k)
    }
  }
}));

import { useAuthStore } from "@/store/store-auth";

describe("MIPA-18 + todo536: store-auth controlled invite registration & OAuth gate", () => {
  let mockRouter;
  let authStore;

  beforeEach(() => {
    vi.clearAllMocks();
    resetFeatureFlags();
    mockFirebaseAuth.currentUser = null;
    mockRouter = {
      push: vi.fn(),
      replace: vi.fn(),
      currentRoute: { value: { path: "/auth" } }
    };
    const pinia = createPiniaInstance(mockRouter);
    authStore = useAuthStore(pinia);
  });

  afterEach(() => {
    resetFeatureFlags();
  });

  describe("registerUser action", () => {
    it("pre-validates invite token BEFORE creating Firebase Auth user, then verifies and admits", async () => {
      const callOrder = [];
      mockValidateInviteAccess.mockImplementationOnce(async () => {
        callOrder.push("validateInviteAccess");
        return { allowed: true, hasInvite: true, isMember: false, reason: "valid_invite_token" };
      });
      mockCreateUser.mockImplementationOnce(async () => {
        callOrder.push("createUserWithEmailAndPassword");
        return { user: mockUser };
      });
      mockVerifyUserAccess.mockImplementationOnce(async () => {
        callOrder.push("verifyUserAccess");
        return { allowed: true, hasInvite: true, isMember: false, reason: "valid_invite_token" };
      });

      await authStore.registerUser({
        email: "  Invited@TzuChi.Org.TW ",
        password: "securePassword123!",
        orgId: "org-1",
        invitationId: "inv-1",
        inviteToken: "secret-tok"
      });

      expect(callOrder).toEqual([
        "validateInviteAccess",
        "createUserWithEmailAndPassword",
        "verifyUserAccess"
      ]);
      expect(mockValidateInviteAccess).toHaveBeenCalledWith({
        email: "invited@tzuchi.org.tw",
        orgId: "org-1",
        invitationId: "inv-1",
        inviteToken: "secret-tok"
      });
      expect(mockVerifyUserAccess).toHaveBeenCalledWith(mockUser, {
        email: "invited@tzuchi.org.tw",
        orgId: "org-1",
        invitationId: "inv-1",
        inviteToken: "secret-tok"
      });

      expect(mockSendEmailVerification).toHaveBeenCalledWith(mockUser);
      expect(mockSetDoc).toHaveBeenCalledWith(
        expect.objectContaining({ path: "users/test-user-uid" }),
        expect.objectContaining({
          email: "invited@tzuchi.org.tw",
          displayName: "invited"
        })
      );
      expect(authStore.registrationGateState).toBe("admitted");
      expect(authStore.authGateInFlight).toBe(false);
      expect(mockRouter.push).toHaveBeenCalledWith("/orgs");
      expect(mockDeleteUser).not.toHaveBeenCalled();
    });

    it("blocks uninvited stranger BEFORE calling createUserWithEmailAndPassword (no orphaned Auth user)", async () => {
      mockValidateInviteAccess.mockResolvedValueOnce({
        allowed: false,
        hasInvite: false,
        isMember: false,
        reason: "not_invited",
        serviceUnavailable: false,
        rateLimited: false
      });

      await authStore.registerUser({
        email: "stranger@unknown.com",
        password: "strangerPassword123!"
      });

      expect(mockValidateInviteAccess).toHaveBeenCalledTimes(1);
      expect(mockCreateUser).not.toHaveBeenCalled();
      expect(mockVerifyUserAccess).not.toHaveBeenCalled();
      expect(mockSetDoc).not.toHaveBeenCalled();
      expect(authStore.registrationGateState).toBe("denied");
      expect(mockNotifyCreate).toHaveBeenCalledWith(
        expect.objectContaining({ message: "authAccessNotice" })
      );
      expect(mockRouter.push).toHaveBeenCalledWith({
        path: "/auth",
        query: { tab: "register", email: "stranger@unknown.com" }
      });
    });

    it("surfaces authInviteInvalidOrExpired for bad or expired invite tokens without creating Auth user", async () => {
      mockValidateInviteAccess.mockResolvedValueOnce({
        allowed: false,
        hasInvite: false,
        isMember: false,
        reason: "invite_token_invalid",
        serviceUnavailable: false,
        rateLimited: false
      });

      await authStore.registerUser({
        email: "invited@tzuchi.org.tw",
        password: "Password123!",
        orgId: "org-1",
        invitationId: "inv-1",
        inviteToken: "wrong-tok"
      });

      expect(mockCreateUser).not.toHaveBeenCalled();
      expect(authStore.registrationGateState).toBe("denied");
      expect(mockNotifyCreate).toHaveBeenCalledWith(
        expect.objectContaining({ message: "authInviteInvalidOrExpired", type: "warning" })
      );
    });

    it("handles transient serviceUnavailable cleanly without authAccessNotice or Auth user creation", async () => {
      mockValidateInviteAccess.mockResolvedValueOnce({
        allowed: false,
        hasInvite: false,
        isMember: false,
        reason: "service_unavailable",
        serviceUnavailable: true,
        rateLimited: false
      });

      await authStore.registerUser({
        email: "invited@tzuchi.org.tw",
        password: "Password123!"
      });

      expect(mockCreateUser).not.toHaveBeenCalled();
      expect(authStore.registrationGateState).toBe("service_unavailable");
      expect(mockNotifyCreate).toHaveBeenCalledWith(
        expect.objectContaining({ message: "authValidationUnavailable", type: "warning" })
      );
      expect(mockRouter.push).not.toHaveBeenCalled();
    });

    it("rolls back Auth user if invite is revoked mid-flight between pre-check and verifyUserAccess", async () => {
      const revokedUser = {
        uid: "revoked-uid",
        email: "revoked@unknown.com",
        delete: vi.fn().mockResolvedValue(undefined)
      };
      mockValidateInviteAccess.mockResolvedValueOnce({
        allowed: true,
        hasInvite: true,
        isMember: false,
        reason: "valid_invite_token"
      });
      mockCreateUser.mockResolvedValueOnce({ user: revokedUser });
      mockVerifyUserAccess.mockResolvedValueOnce({
        allowed: false,
        hasInvite: false,
        isMember: false,
        reason: "invite_not_found",
        serviceUnavailable: false,
        rateLimited: false
      });

      await authStore.registerUser({
        email: "revoked@unknown.com",
        password: "strangerPassword123!"
      });

      expect(mockCreateUser).toHaveBeenCalledTimes(1);
      expect(mockVerifyUserAccess).toHaveBeenCalledWith(revokedUser, { email: "revoked@unknown.com" });
      expect(revokedUser.delete).toHaveBeenCalledTimes(1);
      expect(authStore.registrationGateState).toBe("denied");
      expect(authStore.authGateInFlight).toBe(false);
      expect(mockRouter.push).toHaveBeenCalledWith({
        path: "/auth",
        query: { tab: "register", email: "revoked@unknown.com" }
      });
      expect(mockSetDoc).not.toHaveBeenCalled();
    });

    it("defers onAuthStateChanged session commit while authGateInFlight and prevents /orgs flash on rollback", async () => {
      let authCallback;
      mockOnAuthStateChanged.mockImplementation((_auth, cb) => {
        authCallback = cb;
      });
      authStore.handleAuthStateChange();

      const midFlightUser = {
        uid: "midflight-uid",
        email: "midflight@unknown.com",
        delete: vi.fn().mockResolvedValue(undefined)
      };
      mockValidateInviteAccess.mockResolvedValueOnce({
        allowed: true,
        hasInvite: true,
        isMember: false,
        reason: "valid_email_invite"
      });
      mockCreateUser.mockImplementationOnce(async () => {
        // Firebase Auth triggers onAuthStateChanged right when user is created
        mockFirebaseAuth.currentUser = midFlightUser;
        authCallback(midFlightUser);
        return { user: midFlightUser };
      });
      mockVerifyUserAccess.mockImplementationOnce(async () => {
        // While gate is still verifying, loggedIn must still be false and /orgs must NOT be pushed
        expect(authStore.loggedIn).toBe(false);
        expect(mockRouter.push).not.toHaveBeenCalledWith("/orgs");
        return {
          allowed: false,
          hasInvite: false,
          isMember: false,
          reason: "not_invited"
        };
      });

      await authStore.registerUser({
        email: "midflight@unknown.com",
        password: "Password123!"
      });

      expect(midFlightUser.delete).toHaveBeenCalledTimes(1);
      expect(authStore.loggedIn).toBe(false);
      expect(mockRouter.push).not.toHaveBeenCalledWith("/orgs");
      expect(mockSetDoc).not.toHaveBeenCalled();
    });

    it("handles rateLimited pre-check response without creating Auth user or redirecting", async () => {
      mockValidateInviteAccess.mockResolvedValueOnce({
        allowed: false,
        hasInvite: false,
        isMember: false,
        reason: "rate_limited",
        serviceUnavailable: false,
        rateLimited: true
      });

      await authStore.registerUser({
        email: "invited@tzuchi.org.tw",
        password: "Password123!"
      });

      expect(mockCreateUser).not.toHaveBeenCalled();
      expect(authStore.registrationGateState).toBe("denied");
      expect(mockNotifyCreate).toHaveBeenCalledWith(
        expect.objectContaining({ message: "authValidationRateLimited", type: "warning" })
      );
      expect(mockRouter.push).not.toHaveBeenCalled();
    });

    it("admits invited users via post-auth verifyUserAccess when controlledInviteValidation flag is disabled", async () => {
      initFeatureFlags({
        flags: { controlledInviteValidation: { enabled: false, default: false } }
      });

      mockCreateUser.mockResolvedValueOnce({ user: mockUser });
      mockVerifyUserAccess.mockResolvedValueOnce({
        allowed: true,
        hasInvite: true,
        isMember: false,
        reason: "valid_email_invite"
      });

      await authStore.registerUser({
        email: "invited@tzuchi.org.tw",
        password: "Password123!"
      });

      expect(mockValidateInviteAccess).not.toHaveBeenCalled();
      expect(mockCreateUser).toHaveBeenCalledTimes(1);
      expect(mockVerifyUserAccess).toHaveBeenCalledWith(mockUser, {
        email: "invited@tzuchi.org.tw"
      });
      expect(authStore.registrationGateState).toBe("admitted");
      expect(mockRouter.push).toHaveBeenCalledWith("/orgs");
    });

    it("keeps Ted A-15 invite-only gate intact by rolling back uninvited strangers when controlledInviteValidation flag is disabled", async () => {
      initFeatureFlags({
        flags: { controlledInviteValidation: { enabled: false, default: false } }
      });

      const strangerUser = {
        uid: "stranger-flag-off",
        email: "stranger@unknown.com",
        delete: vi.fn().mockResolvedValue(undefined)
      };
      mockCreateUser.mockResolvedValueOnce({ user: strangerUser });
      mockVerifyUserAccess.mockResolvedValueOnce({
        allowed: false,
        hasInvite: false,
        isMember: false,
        reason: "not_invited",
        serviceUnavailable: false,
        rateLimited: false
      });

      await authStore.registerUser({
        email: "stranger@unknown.com",
        password: "Password123!"
      });

      expect(mockValidateInviteAccess).not.toHaveBeenCalled();
      expect(mockVerifyUserAccess).toHaveBeenCalledWith(strangerUser, {
        email: "stranger@unknown.com"
      });
      expect(strangerUser.delete).toHaveBeenCalledTimes(1);
      expect(authStore.loggedIn).toBe(false);
      expect(authStore.registrationGateState).toBe("denied");
      expect(mockRouter.push).not.toHaveBeenCalledWith("/orgs");
      expect(mockSetDoc).not.toHaveBeenCalled();
    });
  });

  describe("OAuth verifyAccessOrGate logic via loginWithGoogle", () => {
    it("allows invited new OAuth user, forwards pendingInviteContext, and creates user profile", async () => {
      authStore.setPendingInviteContext({
        orgId: "org-9",
        invitationId: "inv-9",
        inviteToken: "oauth-tok"
      });
      mockGetAdditionalUserInfo.mockReturnValueOnce({ isNewUser: true });
      mockVerifyUserAccess.mockResolvedValueOnce({
        allowed: true,
        hasInvite: true,
        isMember: false,
        reason: "valid_invite_token"
      });

      const oauthUser = {
        uid: "google-uid-1",
        email: "invited.oauth@tzuchi.org.tw",
        displayName: "Invited OAuth"
      };

      const { signInWithPopup } = await import("firebase/auth");
      vi.mocked(signInWithPopup).mockResolvedValueOnce({ user: oauthUser });

      const user = await authStore.loginWithGoogle();

      expect(user).toBe(oauthUser);
      expect(mockVerifyUserAccess).toHaveBeenCalledWith(oauthUser, {
        orgId: "org-9",
        invitationId: "inv-9",
        inviteToken: "oauth-tok"
      });
      expect(mockSetDoc).toHaveBeenCalledWith(
        expect.objectContaining({ path: "users/google-uid-1" }),
        expect.objectContaining({
          email: "invited.oauth@tzuchi.org.tw",
          displayName: "Invited OAuth"
        }),
        { merge: true }
      );
      expect(authStore.registrationGateState).toBe("admitted");
      expect(authStore.pendingInviteContext).toBeNull();
    });

    it("blocks uninvited new OAuth user and cleans up credential, redirecting to register", async () => {
      const deleteFn = vi.fn().mockResolvedValue(undefined);
      const strangerOauthUser = {
        uid: "stranger-google-uid",
        email: "stranger.oauth@example.com",
        displayName: "Stranger OAuth",
        delete: deleteFn
      };

      mockGetAdditionalUserInfo.mockReturnValueOnce({ isNewUser: true });
      mockVerifyUserAccess.mockResolvedValueOnce({
        allowed: false,
        hasInvite: false,
        isMember: false,
        reason: "not_invited"
      });

      const { signInWithPopup } = await import("firebase/auth");
      vi.mocked(signInWithPopup).mockResolvedValueOnce({ user: strangerOauthUser });

      const user = await authStore.loginWithGoogle();

      expect(user).toBeNull();
      expect(deleteFn).toHaveBeenCalledTimes(1);
      expect(authStore.registrationGateState).toBe("denied");
      expect(mockRouter.push).toHaveBeenCalledWith({
        path: "/auth",
        query: { tab: "register", email: "stranger.oauth@example.com" }
      });
    });

    it("rolls back new OAuth user on serviceUnavailable with retryable notice (no authAccessNotice)", async () => {
      const deleteFn = vi.fn().mockResolvedValue(undefined);
      const newOauthUser = {
        uid: "outage-google-uid",
        email: "invited.oauth@tzuchi.org.tw",
        displayName: "Outage User",
        delete: deleteFn
      };

      mockGetAdditionalUserInfo.mockReturnValueOnce({ isNewUser: true });
      mockVerifyUserAccess.mockResolvedValueOnce({
        allowed: false,
        hasInvite: false,
        isMember: false,
        reason: "service_unavailable",
        serviceUnavailable: true
      });

      const { signInWithPopup } = await import("firebase/auth");
      vi.mocked(signInWithPopup).mockResolvedValueOnce({ user: newOauthUser });

      const user = await authStore.loginWithGoogle();

      expect(user).toBeNull();
      expect(deleteFn).toHaveBeenCalledTimes(1);
      expect(authStore.registrationGateState).toBe("service_unavailable");
      expect(mockNotifyCreate).toHaveBeenCalledWith(
        expect.objectContaining({ message: "authValidationUnavailable", type: "warning" })
      );
      expect(mockRouter.push).not.toHaveBeenCalled();
    });

    it("bypasses gate for existing OAuth users", async () => {
      mockGetAdditionalUserInfo.mockReturnValueOnce({ isNewUser: false });

      const existingUser = {
        uid: "existing-uid",
        email: "existing@tzuchi.org.tw"
      };

      const { signInWithPopup } = await import("firebase/auth");
      vi.mocked(signInWithPopup).mockResolvedValueOnce({ user: existingUser });

      const user = await authStore.loginWithGoogle();

      expect(user).toBe(existingUser);
      expect(mockVerifyUserAccess).not.toHaveBeenCalled();
    });
  });

  describe("state setters & session actions", () => {
    it("updates loggedIn, userId, and user state directly", () => {
      authStore.setLoggedIn(true);
      expect(authStore.loggedIn).toBe(true);

      authStore.setUserId("user-123");
      expect(authStore.userId).toBe("user-123");

      authStore.setUser({ displayName: "Tester", email: "test@example.com" });
      expect(authStore.user).toEqual({ displayName: "Tester", email: "test@example.com" });
    });

    it("logs in with email/password and redirects to root, or surfaces error on failure", async () => {
      mockSignInWithEmailAndPassword.mockResolvedValueOnce({ user: mockUser });
      await authStore.loginUser({ email: "user@example.com", password: "password" });
      expect(mockRouter.push).toHaveBeenCalledWith("/");

      mockSignInWithEmailAndPassword.mockRejectedValueOnce(new Error("auth/wrong-password"));
      await authStore.loginUser({ email: "user@example.com", password: "wrong" });
      expect(mockShowErrorMessage).toHaveBeenCalledWith("Error", "auth/wrong-password");
    });

    it("supports loginWithMicrosoft and loginWithApple", async () => {
      mockGetAdditionalUserInfo.mockReturnValue({ isNewUser: false });
      const { signInWithPopup } = await import("firebase/auth");

      vi.mocked(signInWithPopup).mockResolvedValueOnce({
        user: { uid: "ms-user", email: "ms@example.com" }
      });
      const msUser = await authStore.loginWithMicrosoft();
      expect(msUser).toEqual({ uid: "ms-user", email: "ms@example.com" });

      vi.mocked(signInWithPopup).mockResolvedValueOnce({
        user: { uid: "apple-user", email: "apple@example.com" }
      });
      const appleUser = await authStore.loginWithApple();
      expect(appleUser).toEqual({ uid: "apple-user", email: "apple@example.com" });
    });

    it("handles loginWithCustomToken success and error", async () => {
      mockSignInWithCustomToken.mockResolvedValueOnce({ user: { uid: "token-user" } });
      const customUser = await authStore.loginWithCustomToken("valid-token");
      expect(customUser).toEqual({ uid: "token-user" });

      mockSignInWithCustomToken.mockRejectedValueOnce(new Error("auth/invalid-custom-token"));
      await expect(authStore.loginWithCustomToken("bad-token")).rejects.toThrow(
        "auth/invalid-custom-token"
      );
      expect(mockShowErrorMessage).toHaveBeenCalledWith("Error", "auth/invalid-custom-token");
    });

    it("calls signOut on logoutUser", () => {
      authStore.logoutUser();
      expect(mockSignOut).toHaveBeenCalled();
    });

    it("handles auth state changes for logged in and logged out users", () => {
      let authCallback;
      mockOnAuthStateChanged.mockImplementation((_auth, cb) => {
        authCallback = cb;
      });

      authStore.handleAuthStateChange();
      expect(authCallback).toBeDefined();

      // Logged in branch
      mockFirebaseAuth.currentUser = { uid: "user-session-1" };
      mockRouter.currentRoute.value = { path: "/auth" };
      authCallback({
        uid: "user-session-1",
        displayName: "Session User",
        email: "session@example.com",
        emailVerified: true,
        photoURL: null,
        phoneNumber: null,
        providerData: []
      });

      expect(authStore.loggedIn).toBe(true);
      expect(authStore.userId).toBe("user-session-1");
      expect(authStore.user.displayName).toBe("Session User");
      expect(mockLocalStorageSet).toHaveBeenCalledWith("loggedIn", true);
      expect(mockRouter.push).toHaveBeenCalledWith("/orgs");

      // Logged out branch
      mockIsPublicPath.mockReturnValue(false);
      authCallback(null);

      expect(authStore.loggedIn).toBe(false);
      expect(authStore.userId).toBeNull();
      expect(authStore.user).toBeNull();
      expect(mockLocalStorageSet).toHaveBeenCalledWith("loggedIn", false);
      expect(mockRouter.replace).toHaveBeenCalledWith("/auth");
    });
  });
});
