import { describe, it, expect, vi, beforeEach } from "vitest";
import { createPiniaInstance } from "@/store/index";

const {
  mockSignInWithEmailAndPassword,
  mockSignInWithPopup,
  mockSignInWithCustomToken,
  mockHttpsCallable,
  mockGetMultiFactorResolver,
  mockMultiFactor,
  mockGenerateSecret,
  mockAssertionForEnrollment,
  mockAssertionForSignIn,
  mockShowErrorMessage,
  mockFirebaseAuth
} = vi.hoisted(() => ({
  mockSignInWithEmailAndPassword: vi.fn(),
  mockSignInWithPopup: vi.fn(),
  mockSignInWithCustomToken: vi.fn(),
  mockHttpsCallable: vi.fn(),
  mockGetMultiFactorResolver: vi.fn(),
  mockMultiFactor: vi.fn(),
  mockGenerateSecret: vi.fn(),
  mockAssertionForEnrollment: vi.fn(),
  mockAssertionForSignIn: vi.fn(),
  mockShowErrorMessage: vi.fn(),
  mockFirebaseAuth: { currentUser: null }
}));

vi.mock("quasar", () => ({
  LocalStorage: { set: vi.fn(), get: vi.fn() },
  Loading: { show: vi.fn(), hide: vi.fn() },
  Notify: { create: vi.fn() }
}));

vi.mock("firebase/functions", () => ({
  httpsCallable: (...args) => mockHttpsCallable(...args)
}));

vi.mock("firebase/auth", () => ({
  createUserWithEmailAndPassword: vi.fn(),
  signInWithEmailAndPassword: (...args) => mockSignInWithEmailAndPassword(...args),
  signOut: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
  verifyPasswordResetCode: vi.fn(),
  confirmPasswordReset: vi.fn(),
  onAuthStateChanged: vi.fn(),
  sendEmailVerification: vi.fn(),
  signInWithPopup: (...args) => mockSignInWithPopup(...args),
  GoogleAuthProvider: vi.fn().mockImplementation(function () {
    this.addScope = vi.fn();
  }),
  OAuthProvider: vi.fn().mockImplementation(function () {
    this.addScope = vi.fn();
    this.setCustomParameters = vi.fn();
  }),
  signInWithCustomToken: (...args) => mockSignInWithCustomToken(...args),
  getAdditionalUserInfo: vi.fn(() => ({ isNewUser: false })),
  getMultiFactorResolver: (...args) => mockGetMultiFactorResolver(...args),
  multiFactor: (...args) => mockMultiFactor(...args),
  TotpMultiFactorGenerator: {
    generateSecret: (...args) => mockGenerateSecret(...args),
    assertionForEnrollment: (...args) => mockAssertionForEnrollment(...args),
    assertionForSignIn: (...args) => mockAssertionForSignIn(...args)
  }
}));

vi.mock("firebase/firestore", () => ({
  collection: vi.fn(),
  doc: vi.fn(),
  setDoc: vi.fn(),
  addDoc: vi.fn(),
  deleteDoc: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
  orderBy: vi.fn(),
  writeBatch: vi.fn(),
  onSnapshot: vi.fn(),
  DocumentReference: class {},
  serverTimestamp: vi.fn()
}));

vi.mock("@/boot/firebase", () => ({
  firebaseAuth: mockFirebaseAuth,
  firebaseDb: {},
  firebaseFunctions: {}
}));

vi.mock("@/utils/earlyAccess", () => ({
  verifyUserAccess: vi.fn().mockResolvedValue({ allowed: true }),
  validateInviteAccess: vi.fn().mockResolvedValue({ allowed: true }),
  extractInviteContextFromQuery: vi.fn(() => ({})),
  checkEmailHasPendingInvitation: vi.fn()
}));

vi.mock("@/utils/util-show-error-message", () => ({
  showErrorMessage: (...args) => mockShowErrorMessage(...args)
}));

vi.mock("@/router/public-paths", () => ({
  isPublicPath: vi.fn(() => true)
}));

vi.mock("@/boot/i18n", () => ({
  i18n: { global: { t: vi.fn((k) => k) } }
}));

import { useAuthStore } from "@/store/store-auth";

describe("store-auth MFA challenge & enrollment actions (todo516)", () => {
  let mockRouter;
  let authStore;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFirebaseAuth.currentUser = null;
    mockRouter = {
      push: vi.fn(),
      replace: vi.fn(),
      currentRoute: { value: { path: "/auth" } }
    };
    const pinia = createPiniaInstance(mockRouter);
    authStore = useAuthStore(pinia);
  });

  it("intercepts auth/multi-factor-auth-required on loginUser without calling showErrorMessage and resolves via TOTP", async () => {
    const mfaError = Object.assign(new Error("MFA required"), {
      code: "auth/multi-factor-auth-required"
    });
    const resolver = {
      hints: [{ uid: "totp-uid-1", factorId: "totp", displayName: "Authy" }],
      resolveSignIn: vi.fn().mockResolvedValueOnce({ user: { uid: "u-1" } })
    };
    mockGetMultiFactorResolver.mockReturnValueOnce(resolver);
    mockSignInWithEmailAndPassword.mockRejectedValueOnce(mfaError);
    mockAssertionForSignIn.mockReturnValueOnce("totp-assertion");

    const loginResult = await authStore.loginUser({
      email: "member@tzuchi.org.tw",
      password: "Password123!"
    });

    expect(loginResult).toEqual({ mfaRequired: true });
    expect(mockShowErrorMessage).not.toHaveBeenCalled();
    expect(authStore.mfaChallenge).toEqual({
      hints: [{ uid: "totp-uid-1", factorId: "totp", displayName: "Authy" }],
      email: "member@tzuchi.org.tw",
      provider: "password"
    });

    const user = await authStore.resolveMfaWithTotp({ code: "123456" });
    expect(mockAssertionForSignIn).toHaveBeenCalledWith("totp-uid-1", "123456");
    expect(resolver.resolveSignIn).toHaveBeenCalledWith("totp-assertion");
    expect(user).toEqual({ uid: "u-1" });
    expect(authStore.mfaChallenge).toBeNull();
    expect(mockRouter.push).toHaveBeenCalledWith("/");
  });

  it("resolves MFA challenge via one-time backup recovery code callable + signInWithCustomToken", async () => {
    const mfaError = Object.assign(new Error("MFA required"), {
      code: "auth/multi-factor-auth-required"
    });
    mockGetMultiFactorResolver.mockReturnValueOnce({
      hints: [{ uid: "totp-uid-2", factorId: "totp" }],
      resolveSignIn: vi.fn()
    });
    mockSignInWithPopup.mockRejectedValueOnce(mfaError);

    const oauthRes = await authStore.loginWithGoogle();
    expect(oauthRes).toEqual({ mfaRequired: true });
    expect(mockShowErrorMessage).not.toHaveBeenCalled();

    const consumeFn = vi.fn().mockResolvedValueOnce({
      data: { customToken: "ct-mfa-123", remainingCodes: 7 }
    });
    mockHttpsCallable.mockReturnValueOnce(consumeFn);
    mockSignInWithCustomToken.mockResolvedValueOnce({ user: { uid: "u-2" } });

    const res = await authStore.resolveMfaWithBackupCode({
      backupCode: "ABCD2EFGH3",
      email: "oauth@tzuchi.org.tw"
    });

    expect(mockHttpsCallable).toHaveBeenCalledWith(expect.anything(), "consumeMfaBackupCode");
    expect(consumeFn).toHaveBeenCalledWith(
      expect.objectContaining({
        email: "oauth@tzuchi.org.tw",
        backupCode: "ABCD2EFGH3",
        enrollmentId: "totp-uid-2",
        idempotencyKey: expect.any(String)
      })
    );
    expect(mockSignInWithCustomToken).toHaveBeenCalledWith(mockFirebaseAuth, "ct-mfa-123");
    expect(res).toEqual({ user: { uid: "u-2" }, remainingCodes: 7 });
    expect(authStore.mfaChallenge).toBeNull();
  });

  it("runs TOTP enrollment, backup code generation, status refresh, and unenrollment", async () => {
    const enrollFn = vi.fn().mockResolvedValueOnce(undefined);
    const unenrollFn = vi.fn().mockResolvedValueOnce(undefined);
    const enrolledList = [{ uid: "totp-new", factorId: "totp", displayName: "Authenticator App" }];
    mockFirebaseAuth.currentUser = { uid: "u-3", email: "u3@tzuchi.org.tw" };

    mockMultiFactor
      .mockReturnValueOnce({ getSession: vi.fn().mockResolvedValueOnce("mfa-session") })
      .mockReturnValueOnce({ enroll: enrollFn, enrolledFactors: enrolledList })
      .mockReturnValueOnce({ enrolledFactors: enrolledList })
      .mockReturnValueOnce({ unenroll: unenrollFn })
      .mockReturnValueOnce({ enrolledFactors: [] });

    mockGenerateSecret.mockResolvedValueOnce({
      secretKey: "JBSWY3DPEHPK3PXP",
      generateQrCodeUrl: () => "otpauth://totp/Longecho:u3@tzuchi.org.tw?secret=JBSWY3DPEHPK3PXP"
    });
    mockAssertionForEnrollment.mockReturnValueOnce("enroll-assertion");

    const secretInfo = await authStore.startTotpEnrollment();
    expect(secretInfo.secretKey).toBe("JBSWY3DPEHPK3PXP");
    expect(secretInfo.qrCodeUri).toContain("otpauth://totp/");

    const completed = await authStore.completeTotpEnrollment({
      totpSecret: secretInfo.totpSecret,
      code: "654321"
    });
    expect(completed.enrollmentId).toBe("totp-new");
    expect(authStore.mfaStatus.enabled).toBe(true);

    const genCodesFn = vi.fn().mockResolvedValueOnce({
      data: {
        codes: ["AAAAA-BBBBB", "CCCCC-DDDDD", "EEEEE-FFFFF", "GGGGG-HHHHH", "JJJJJ-KKKKK", "LLLLL-MMMMM", "NNNNN-PPPPP", "QQQQQ-RRRRR"],
        totalCount: 8,
        remainingCount: 8,
        generatedAt: "2026-12-01T00:00:00.000Z"
      }
    });
    const revokeCodesFn = vi.fn().mockResolvedValueOnce({ data: { revoked: true } });
    mockHttpsCallable
      .mockReturnValueOnce(genCodesFn)
      .mockReturnValueOnce(revokeCodesFn);

    const backupData = await authStore.generateMfaBackupCodes({ enrollmentId: "totp-new" });
    expect(backupData.codes).toHaveLength(8);
    expect(authStore.mfaStatus.remainingBackupCodes).toBe(8);

    await authStore.unenrollTotpFactor("totp-new");
    expect(unenrollFn).toHaveBeenCalledWith("totp-new");
    expect(revokeCodesFn).toHaveBeenCalled();
    expect(authStore.mfaStatus.enabled).toBe(false);
  });
});
