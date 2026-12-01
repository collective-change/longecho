import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  MFA_ENROLLMENT_STATES,
  mfaEnrollmentMachine,
  MFA_CHALLENGE_STATES,
  mfaChallengeMachine,
  normalizeTotpCode,
  isValidTotpCode,
  normalizeBackupCode,
  formatBackupCode,
  isValidBackupCode,
  formatManualSecret,
  buildOtpAuthUri,
  classifyMfaError,
  createMfaEnrollmentController,
  createMfaChallengeController
} from "@/utils/mfa";

const ENROLL_EXPECTED = {
  idle: {
    START_ENROLL: "generating_secret",
    START_UNENROLL: "unenrolling",
    SHOW_BACKUP_CODES: "backup_codes_ready"
  },
  generating_secret: {
    SECRET_READY: "awaiting_verification",
    ENROLL_FAILED: "error",
    CANCEL: "idle"
  },
  awaiting_verification: {
    SUBMIT_CODE: "verifying",
    CANCEL: "idle"
  },
  verifying: {
    ENROLL_SUCCESS: "backup_codes_ready",
    VERIFY_FAILED: "awaiting_verification",
    ENROLL_FAILED: "error",
    CANCEL: "idle"
  },
  backup_codes_ready: {
    ACKNOWLEDGE_CODES: "complete",
    RESET: "idle"
  },
  complete: {
    RESET: "idle",
    START_UNENROLL: "unenrolling",
    SHOW_BACKUP_CODES: "backup_codes_ready"
  },
  unenrolling: {
    UNENROLL_SUCCESS: "idle",
    UNENROLL_FAILED: "error"
  },
  error: {
    RETRY: "generating_secret",
    RESET: "idle",
    CANCEL: "idle"
  }
};

const CHALLENGE_EXPECTED = {
  idle: {
    CHALLENGE_REQUIRED: "challenge_totp"
  },
  challenge_totp: {
    SWITCH_TO_BACKUP: "challenge_backup",
    SUBMIT: "submitting",
    CANCEL: "idle"
  },
  challenge_backup: {
    SWITCH_TO_TOTP: "challenge_totp",
    SUBMIT: "submitting",
    CANCEL: "idle"
  },
  submitting: {
    VERIFY_SUCCESS: "resolved",
    RETRY_TOTP: "challenge_totp",
    RETRY_BACKUP: "challenge_backup",
    CHALLENGE_EXPIRED: "error",
    CANCEL: "idle"
  },
  error: {
    CANCEL: "idle",
    CHALLENGE_REQUIRED: "challenge_totp"
  },
  resolved: {
    RESET: "idle"
  }
};

describe("MFA state machines & pure helpers (todo516)", () => {
  it("validates the complete mfaEnrollmentMachine transition matrix", () => {
    expect([...mfaEnrollmentMachine.states].sort()).toEqual(Object.keys(ENROLL_EXPECTED).sort());
    for (const state of mfaEnrollmentMachine.states) {
      for (const event of mfaEnrollmentMachine.events) {
        const expected = ENROLL_EXPECTED[state][event];
        const res = mfaEnrollmentMachine.transition(state, event);
        if (expected) {
          expect(res).toMatchObject({ ok: true, state: expected });
        } else {
          expect(res).toMatchObject({ ok: false, reason: "illegal_transition" });
        }
      }
    }
  });

  it("validates the complete mfaChallengeMachine transition matrix", () => {
    expect([...mfaChallengeMachine.states].sort()).toEqual(Object.keys(CHALLENGE_EXPECTED).sort());
    for (const state of mfaChallengeMachine.states) {
      for (const event of mfaChallengeMachine.events) {
        const expected = CHALLENGE_EXPECTED[state][event];
        const res = mfaChallengeMachine.transition(state, event);
        if (expected) {
          expect(res).toMatchObject({ ok: true, state: expected });
        } else {
          expect(res).toMatchObject({ ok: false, reason: "illegal_transition" });
        }
      }
    }
  });

  it("normalizes and validates TOTP codes, backup codes, manual secrets, and otpauth URIs", () => {
    expect(normalizeTotpCode(" 123 456 ")).toBe("123456");
    expect(isValidTotpCode("123-456")).toBe(true);
    expect(isValidTotpCode("12345")).toBe(false);
    expect(isValidTotpCode("12345a")).toBe(false);

    expect(normalizeBackupCode(" abcd2-efgh3 ")).toBe("ABCD2EFGH3");
    expect(formatBackupCode("abcd2efgh3")).toBe("ABCD2-EFGH3");
    expect(isValidBackupCode("ABCD2-EFGH3")).toBe(true);
    expect(isValidBackupCode("short")).toBe(false);

    expect(formatManualSecret("jbswy3dpehpk3pxp")).toBe("JBSW Y3DP EHPK 3PXP");
    const uri = buildOtpAuthUri({
      secret: "jbswy3dpehpk3pxp",
      accountName: "alice@example.org",
      issuer: "Longecho"
    });
    expect(uri).toContain("otpauth://totp/Longecho:alice%40example.org?");
    expect(uri).toContain("secret=JBSWY3DPEHPK3PXP");
    expect(uri).toContain("issuer=Longecho");
    expect(uri).toContain("digits=6");
    expect(uri).toContain("period=30");
  });

  it("classifies Firebase Auth and Cloud Functions MFA errors accurately", () => {
    expect(classifyMfaError({ code: "auth/invalid-totp-code" })).toMatchObject({
      kind: "invalid_code",
      messageKey: "mfaErrorInvalidCode",
      recoverable: true
    });
    expect(classifyMfaError({ code: "auth/session-expired" })).toMatchObject({
      kind: "session_expired",
      messageKey: "mfaErrorSessionExpired",
      recoverable: false,
      requiresReauth: true
    });
    expect(classifyMfaError({ code: "functions/resource-exhausted" })).toMatchObject({
      kind: "rate_limited",
      messageKey: "mfaErrorRateLimited",
      recoverable: true
    });
    expect(classifyMfaError({ code: "functions/permission-denied" })).toMatchObject({
      kind: "invalid_backup_code",
      messageKey: "mfaErrorInvalidBackupCode",
      recoverable: true
    });
  });
});

describe("createMfaEnrollmentController (todo516)", () => {
  const mockCodes = [
    "AAAAA-BBBBB",
    "CCCCC-DDDDD",
    "EEEEE-FFFFF",
    "GGGGG-HHHHH",
    "JJJJJ-KKKKK",
    "LLLLL-MMMMM",
    "NNNNN-PPPPP",
    "QQQQQ-RRRRR"
  ];
  let mockLog;

  beforeEach(() => {
    mockLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  });

  it("drives full enrollment flow: secret -> verify -> 8 backup codes -> acknowledge", async () => {
    const startEnrollment = vi.fn().mockResolvedValue({
      totpSecret: { secretKey: "JBSWY3DPEHPK3PXP" },
      secretKey: "JBSWY3DPEHPK3PXP",
      qrCodeUri: "otpauth://totp/Longecho:a@b.org?secret=JBSWY3DPEHPK3PXP&issuer=Longecho",
      accountName: "a@b.org"
    });
    const finishEnrollment = vi.fn().mockResolvedValue({ enrollmentId: "totp-uid-1" });
    const generateBackupCodes = vi.fn().mockResolvedValue({ codes: mockCodes });

    const ctrl = createMfaEnrollmentController({
      startEnrollment,
      finishEnrollment,
      generateBackupCodes,
      log: mockLog
    });

    expect(ctrl.getState().state).toBe(MFA_ENROLLMENT_STATES.IDLE);

    const beginRes = await ctrl.begin();
    expect(beginRes.ok).toBe(true);
    expect(beginRes.snapshot.state).toBe(MFA_ENROLLMENT_STATES.AWAITING_VERIFICATION);
    expect(beginRes.snapshot.formattedSecret).toBe("JBSW Y3DP EHPK 3PXP");

    // Rejects invalid format before hitting SDK
    const badFormat = await ctrl.verifyAndEnroll({ code: "123" });
    expect(badFormat.ok).toBe(false);
    expect(badFormat.validationError).toBe("invalid_code_format");
    expect(finishEnrollment).not.toHaveBeenCalled();

    const verifyRes = await ctrl.verifyAndEnroll({ code: "123 456" });
    expect(verifyRes.ok).toBe(true);
    expect(verifyRes.snapshot.state).toBe(MFA_ENROLLMENT_STATES.BACKUP_CODES_READY);
    expect(verifyRes.snapshot.backupCodes).toEqual(mockCodes);
    expect(verifyRes.snapshot.secretKey).toBe("");
    expect(generateBackupCodes).toHaveBeenCalledWith({
      enrollmentId: "totp-uid-1",
      regenerate: false
    });

    const ackSnap = ctrl.acknowledgeBackupCodes();
    expect(ackSnap.state).toBe(MFA_ENROLLMENT_STATES.COMPLETE);
    expect(ackSnap.backupCodes).toEqual([]);

    // Ensure sensitive secret and backup codes were never logged
    const allLogs = JSON.stringify([...mockLog.info.mock.calls, ...mockLog.warn.mock.calls]);
    expect(allLogs).not.toContain("JBSWY3DPEHPK3PXP");
    expect(allLogs).not.toContain("AAAAA-BBBBB");
    expect(allLogs).not.toContain("123456");
  });

  it("allows retry on invalid TOTP code and handles partial backup code failure gracefully", async () => {
    const ctrl = createMfaEnrollmentController({
      startEnrollment: vi.fn().mockResolvedValue({
        totpSecret: { secretKey: "SECRET1234567890" },
        secretKey: "SECRET1234567890",
        qrCodeUri: "otpauth://totp/Longecho:u@x.org?secret=SECRET1234567890",
        accountName: "u@x.org"
      }),
      finishEnrollment: vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error("Invalid"), { code: "auth/invalid-totp-code" }))
        .mockResolvedValueOnce({ enrollmentId: "factor-2" }),
      generateBackupCodes: vi.fn().mockRejectedValueOnce(new Error("Functions offline")),
      log: mockLog
    });

    await ctrl.begin();
    const fail1 = await ctrl.verifyAndEnroll({ code: "000000" });
    expect(fail1.ok).toBe(false);
    expect(fail1.snapshot.state).toBe(MFA_ENROLLMENT_STATES.AWAITING_VERIFICATION);
    expect(fail1.errorMessageKey).toBe("mfaErrorInvalidCode");

    const ok2 = await ctrl.verifyAndEnroll({ code: "654321" });
    expect(ok2.ok).toBe(true);
    expect(ok2.snapshot.state).toBe(MFA_ENROLLMENT_STATES.BACKUP_CODES_READY);
    expect(ok2.snapshot.backupCodesWarning).toBe(true);
    expect(ok2.snapshot.backupCodes).toEqual([]);
  });

  it("blocks duplicate concurrent verify submissions and clears secret on cancel", async () => {
    let resolveFinish;
    const ctrl = createMfaEnrollmentController({
      startEnrollment: vi.fn().mockResolvedValue({
        totpSecret: { secretKey: "SECRETKEY1234567" },
        secretKey: "SECRETKEY1234567",
        qrCodeUri: "otpauth://totp/Longecho:u@x.org?secret=SECRETKEY1234567",
        accountName: "u@x.org"
      }),
      finishEnrollment: vi.fn().mockReturnValue(
        new Promise((r) => {
          resolveFinish = r;
        })
      ),
      generateBackupCodes: vi.fn().mockResolvedValue({ codes: mockCodes }),
      log: mockLog
    });

    await ctrl.begin();
    const firstPromise = ctrl.verifyAndEnroll({ code: "111222" });
    const dupRes = await ctrl.verifyAndEnroll({ code: "111222" });
    expect(dupRes.duplicate).toBe(true);

    const cancelSnap = ctrl.cancel();
    expect(cancelSnap.state).toBe(MFA_ENROLLMENT_STATES.IDLE);
    expect(cancelSnap.secretKey).toBe("");
    expect(cancelSnap.qrCodeUri).toBe("");

    resolveFinish({ enrollmentId: "f1" });
    await firstPromise;
  });

  it("supports regenerating backup codes and unenrolling", async () => {
    const unenrollFactor = vi.fn().mockResolvedValue([]);
    const ctrl = createMfaEnrollmentController({
      generateBackupCodes: vi.fn().mockResolvedValue({ codes: mockCodes }),
      unenrollFactor,
      log: mockLog
    });

    const regen = await ctrl.regenerateBackupCodes({ enrollmentId: "f-99" });
    expect(regen.ok).toBe(true);
    expect(regen.snapshot.state).toBe(MFA_ENROLLMENT_STATES.BACKUP_CODES_READY);
    expect(regen.snapshot.backupCodes).toHaveLength(8);

    ctrl.acknowledgeBackupCodes();
    const unenrollRes = await ctrl.unenroll("f-99");
    expect(unenrollRes.ok).toBe(true);
    expect(unenrollFactor).toHaveBeenCalledWith("f-99");
    expect(unenrollRes.snapshot.state).toBe(MFA_ENROLLMENT_STATES.IDLE);
  });
});

describe("createMfaChallengeController (todo516)", () => {
  let mockLog;

  beforeEach(() => {
    mockLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  });

  it("handles TOTP challenge verification, retry on wrong code, and session expiration", async () => {
    const resolveTotp = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("Bad code"), { code: "auth/invalid-totp-code" }))
      .mockResolvedValueOnce({ uid: "u1" });

    const ctrl = createMfaChallengeController({ resolveTotp, log: mockLog });
    const started = ctrl.startChallenge({
      hints: [{ uid: "totp-1", factorId: "totp", displayName: "Phone App" }],
      email: "member@tzuchi.org.tw",
      provider: "password"
    });
    expect(started.state).toBe(MFA_CHALLENGE_STATES.CHALLENGE_TOTP);
    expect(started.selectedEnrollmentId).toBe("totp-1");

    const badFormat = await ctrl.submitCode("12");
    expect(badFormat.ok).toBe(false);
    expect(badFormat.validationError).toBe("invalid_code_format");

    const wrongCode = await ctrl.submitCode("000000");
    expect(wrongCode.ok).toBe(false);
    expect(wrongCode.snapshot.state).toBe(MFA_CHALLENGE_STATES.CHALLENGE_TOTP);
    expect(wrongCode.errorMessageKey).toBe("mfaErrorInvalidCode");

    const okRes = await ctrl.submitCode("123456");
    expect(okRes.ok).toBe(true);
    expect(okRes.snapshot.state).toBe(MFA_CHALLENGE_STATES.RESOLVED);
    expect(resolveTotp).toHaveBeenCalledWith({ code: "123456", enrollmentId: "totp-1" });

    // Expired session transitions to terminal error state requiring restart
    const expCtrl = createMfaChallengeController({
      resolveTotp: vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error("Expired"), { code: "auth/session-expired" })),
      log: mockLog
    });
    expCtrl.startChallenge({
      hints: [{ uid: "totp-1", factorId: "totp" }],
      email: "member@tzuchi.org.tw"
    });
    const expRes = await expCtrl.submitCode("123456");
    expect(expRes.ok).toBe(false);
    expect(expRes.snapshot.state).toBe(MFA_CHALLENGE_STATES.ERROR);
    expect(expRes.errorMessageKey).toBe("mfaErrorSessionExpired");
  });

  it("switches to backup recovery mode, enforces email & format, and resolves with remaining count", async () => {
    const resolveBackupCode = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("Rate limited"), { code: "functions/resource-exhausted" })
      )
      .mockResolvedValueOnce({ remainingCodes: 6 });

    const ctrl = createMfaChallengeController({ resolveBackupCode, log: mockLog });
    ctrl.startChallenge({
      hints: [{ uid: "totp-2", factorId: "totp" }],
      email: "",
      provider: "google"
    });

    const backupSnap = ctrl.switchToBackup();
    expect(backupSnap.state).toBe(MFA_CHALLENGE_STATES.CHALLENGE_BACKUP);

    const missingEmail = await ctrl.submitCode("ABCD2-EFGH3");
    expect(missingEmail.ok).toBe(false);
    expect(missingEmail.validationError).toBe("missing_email");

    const rateLimited = await ctrl.submitCode("abcd2-efgh3", { emailOverride: "user@org.org" });
    expect(rateLimited.ok).toBe(false);
    expect(rateLimited.errorMessageKey).toBe("mfaErrorRateLimited");
    expect(rateLimited.snapshot.state).toBe(MFA_CHALLENGE_STATES.CHALLENGE_BACKUP);

    const recovered = await ctrl.submitCode("abcd2-efgh3");
    expect(recovered.ok).toBe(true);
    expect(recovered.mode).toBe("backup");
    expect(recovered.remainingCodes).toBe(6);
    expect(recovered.snapshot.state).toBe(MFA_CHALLENGE_STATES.RESOLVED);

    const allLogs = JSON.stringify([...mockLog.info.mock.calls, ...mockLog.warn.mock.calls]);
    expect(allLogs).not.toContain("ABCD2EFGH3");
    expect(allLogs).not.toContain("user@org.org");
  });
});
