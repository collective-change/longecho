import { describe, it, expect, vi } from "vitest";
import {
  PASSWORD_RECOVERY_STATES,
  passwordRecoveryMachine,
  parseResetQuery,
  evaluatePasswordStrength,
  classifyAuthResetError,
  classifyVerifyError,
  withTimeout,
  createPasswordRecoveryController
} from "@/utils/passwordRecovery";

const EXPECTED_TRANSITIONS = {
  verifying: {
    CODE_VALID: "ready",
    CODE_INVALID: "invalid_code",
    VERIFY_FAILED: "error"
  },
  ready: {
    SUBMIT: "submitting",
    CODE_INVALID: "invalid_code"
  },
  submitting: {
    CONFIRM_SUCCESS: "confirmed",
    CODE_INVALID: "invalid_code",
    CONFIRM_FAILED: "error"
  },
  error: {
    RETRY_VERIFY: "verifying",
    RETRY_INPUT: "ready",
    SUBMIT: "submitting",
    CODE_INVALID: "invalid_code"
  },
  invalid_code: {
    RETRY_VERIFY: "verifying"
  },
  confirmed: {}
};

describe("passwordRecovery.js", () => {
  describe("passwordRecoveryMachine transition matrix", () => {
    it("declares the exact expected states", () => {
      expect([...passwordRecoveryMachine.states].sort()).toEqual(
        Object.keys(EXPECTED_TRANSITIONS).sort()
      );
      expect(passwordRecoveryMachine.initial).toBe(PASSWORD_RECOVERY_STATES.VERIFYING);
    });

    it("enforces every state x event transition cell deterministically", () => {
      for (const state of passwordRecoveryMachine.states) {
        for (const event of passwordRecoveryMachine.events) {
          const expected = EXPECTED_TRANSITIONS[state][event];
          const res = passwordRecoveryMachine.transition(state, event);
          if (expected) {
            expect(res, `${state} --${event}-->`).toMatchObject({ ok: true, state: expected });
          } else {
            expect(res, `${state} --${event}-->`).toMatchObject({
              ok: false,
              reason: "illegal_transition"
            });
          }
        }
      }
    });

    it("marks confirmed as terminal (replay-safe)", () => {
      expect(passwordRecoveryMachine.isTerminal(PASSWORD_RECOVERY_STATES.CONFIRMED)).toBe(true);
      expect(passwordRecoveryMachine.isTerminal(PASSWORD_RECOVERY_STATES.READY)).toBe(false);
    });
  });

  describe("parseResetQuery", () => {
    it("accepts a valid oobCode with default or resetPassword mode", () => {
      expect(parseResetQuery({ oobCode: " abc-123 " })).toEqual({
        valid: true,
        oobCode: "abc-123",
        mode: "resetPassword",
        reason: null
      });
      expect(parseResetQuery({ mode: "resetPassword", oobCode: "xyz" })).toEqual({
        valid: true,
        oobCode: "xyz",
        mode: "resetPassword",
        reason: null
      });
    });

    it("rejects missing or whitespace-only oobCode", () => {
      expect(parseResetQuery({})).toMatchObject({ valid: false, reason: "missing_code" });
      expect(parseResetQuery({ oobCode: "   " })).toMatchObject({
        valid: false,
        reason: "missing_code"
      });
    });

    it("rejects unsupported modes", () => {
      expect(parseResetQuery({ mode: "verifyEmail", oobCode: "xyz" })).toMatchObject({
        valid: false,
        mode: "verifyEmail",
        reason: "unsupported_mode"
      });
    });
  });

  describe("evaluatePasswordStrength", () => {
    it("rates empty, weak, fair, good, and strong passwords accurately", () => {
      const empty = evaluatePasswordStrength("");
      expect(empty).toMatchObject({ score: 0, level: "empty", meetsMinimum: false });

      const shortWeak = evaluatePasswordStrength("Ab1!");
      expect(shortWeak).toMatchObject({ score: 1, level: "weak", meetsMinimum: false });

      const lettersOnly = evaluatePasswordStrength("abcdefghij");
      expect(lettersOnly).toMatchObject({ level: "weak", meetsMinimum: false });

      const fair = evaluatePasswordStrength("password1");
      expect(fair).toMatchObject({ score: 2, level: "fair", meetsMinimum: true });

      const good = evaluatePasswordStrength("Password1");
      expect(good).toMatchObject({ score: 3, level: "good", meetsMinimum: true });

      const strongSymbol = evaluatePasswordStrength("Password1!");
      expect(strongSymbol).toMatchObject({ score: 4, level: "strong", meetsMinimum: true });

      const strongLength = evaluatePasswordStrength("Password1234");
      expect(strongLength).toMatchObject({ score: 4, level: "strong", meetsMinimum: true });
    });
  });

  describe("error classification", () => {
    it("classifies Firebase Auth error codes consistently for confirm and verify", () => {
      expect(classifyAuthResetError({ code: "auth/expired-action-code" })).toEqual({
        kind: "expired",
        event: "CODE_INVALID",
        messageKey: "resetErrorExpiredCode",
        recoverable: false
      });
      expect(classifyAuthResetError({ code: "auth/invalid-action-code" })).toEqual({
        kind: "invalid",
        event: "CODE_INVALID",
        messageKey: "resetErrorInvalidCode",
        recoverable: false
      });
      expect(classifyAuthResetError({ code: "auth/user-not-found" })).toEqual({
        kind: "invalid",
        event: "CODE_INVALID",
        messageKey: "resetErrorInvalidCode",
        recoverable: false
      });
      expect(classifyAuthResetError({ code: "auth/user-disabled" })).toEqual({
        kind: "disabled",
        event: "CODE_INVALID",
        messageKey: "resetErrorUserDisabled",
        recoverable: false
      });
      expect(classifyAuthResetError({ code: "auth/weak-password" })).toEqual({
        kind: "weak_password",
        event: "CONFIRM_FAILED",
        messageKey: "resetErrorWeakPassword",
        recoverable: true
      });
      expect(classifyAuthResetError({ code: "auth/too-many-requests" })).toEqual({
        kind: "rate_limited",
        event: "CONFIRM_FAILED",
        messageKey: "resetErrorTooManyRequests",
        recoverable: true
      });
      expect(classifyAuthResetError({ code: "auth/network-request-failed" })).toEqual({
        kind: "network",
        event: "CONFIRM_FAILED",
        messageKey: "resetErrorNetwork",
        recoverable: true
      });
      expect(classifyVerifyError({ code: "auth/timeout" })).toEqual({
        kind: "network",
        event: "VERIFY_FAILED",
        messageKey: "resetErrorNetwork",
        recoverable: true
      });
      expect(classifyVerifyError(new Error("boom"))).toEqual({
        kind: "unknown",
        event: "VERIFY_FAILED",
        messageKey: "resetErrorGeneric",
        recoverable: true
      });
    });
  });

  describe("withTimeout", () => {
    it("rejects with auth/timeout when a promise exceeds timeoutMs", async () => {
      const never = new Promise(() => {});
      await expect(withTimeout(never, 15)).rejects.toMatchObject({ code: "auth/timeout" });
    });
  });

  describe("createPasswordRecoveryController", () => {
    it("completes the happy path verifying -> ready -> submitting -> confirmed without leaking secrets to logs", async () => {
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const verifyCode = vi.fn().mockResolvedValue("member@tzuchi.org.tw");
      const confirmReset = vi.fn().mockResolvedValue(undefined);
      const ctrl = createPasswordRecoveryController({ verifyCode, confirmReset, log });

      const verified = await ctrl.verify({ mode: "resetPassword", oobCode: "secret-oob-1" });
      expect(verified).toMatchObject({
        state: "ready",
        email: "member@tzuchi.org.tw",
        hasCode: true
      });
      expect(verifyCode).toHaveBeenCalledWith("secret-oob-1");

      const submitted = await ctrl.submit("NewSecret1!", "NewSecret1!");
      expect(submitted.ok).toBe(true);
      expect(submitted.snapshot).toMatchObject({
        state: "confirmed",
        hasCode: false
      });
      expect(confirmReset).toHaveBeenCalledWith({
        oobCode: "secret-oob-1",
        newPassword: "NewSecret1!"
      });

      const loggedText = JSON.stringify([...log.info.mock.calls, ...log.warn.mock.calls]);
      expect(loggedText).not.toContain("secret-oob-1");
      expect(loggedText).not.toContain("NewSecret1!");
      expect(loggedText).not.toContain("member@tzuchi.org.tw");
    });

    it("guards against duplicate / replay submits after confirmation or while in flight", async () => {
      let resolveConfirm;
      const confirmReset = vi.fn(
        () =>
          new Promise((resolve) => {
            resolveConfirm = resolve;
          })
      );
      const ctrl = createPasswordRecoveryController({
        verifyCode: vi.fn().mockResolvedValue("a@b.com"),
        confirmReset,
        log: { info: vi.fn(), warn: vi.fn() }
      });

      await ctrl.verify({ oobCode: "oob-1" });
      const firstPromise = ctrl.submit("StrongPass1!", "StrongPass1!");
      const secondDuringSubmit = await ctrl.submit("StrongPass1!", "StrongPass1!");
      expect(secondDuringSubmit).toMatchObject({ duplicate: true, ok: false });
      expect(confirmReset).toHaveBeenCalledTimes(1);

      resolveConfirm();
      const firstResult = await firstPromise;
      expect(firstResult.ok).toBe(true);

      const thirdAfterConfirm = await ctrl.submit("StrongPass1!", "StrongPass1!");
      expect(thirdAfterConfirm).toMatchObject({ duplicate: true, ok: true });
      expect(confirmReset).toHaveBeenCalledTimes(1);
    });

    it("handles transient verify errors and supports retry", async () => {
      const verifyCode = vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error("offline"), { code: "auth/network-request-failed" }))
        .mockResolvedValueOnce("retry@example.org");
      const ctrl = createPasswordRecoveryController({
        verifyCode,
        confirmReset: vi.fn(),
        log: { info: vi.fn(), warn: vi.fn() }
      });

      const failed = await ctrl.verify({ oobCode: "oob-retry" });
      expect(failed).toMatchObject({
        state: "error",
        errorKind: "network",
        errorMessageKey: "resetErrorNetwork",
        errorPhase: "verify"
      });

      const retried = await ctrl.verify({ oobCode: "oob-retry" });
      expect(retried).toMatchObject({
        state: "ready",
        email: "retry@example.org"
      });
    });

    it("handles submit timeout/error with retry and transitions to invalid_code if code expires mid-flow", async () => {
      const confirmReset = vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error("slow"), { code: "auth/network-request-failed" }))
        .mockRejectedValueOnce(Object.assign(new Error("expired"), { code: "auth/expired-action-code" }));
      const ctrl = createPasswordRecoveryController({
        verifyCode: vi.fn().mockResolvedValue("user@example.org"),
        confirmReset,
        log: { info: vi.fn(), warn: vi.fn() }
      });

      await ctrl.verify({ oobCode: "oob-mid-expire" });

      const firstErr = await ctrl.submit("StrongPass1!", "StrongPass1!");
      expect(firstErr).toMatchObject({
        ok: false,
        errorKind: "network",
        errorMessageKey: "resetErrorNetwork"
      });
      expect(firstErr.snapshot).toMatchObject({ state: "error", errorPhase: "submit" });

      const expiredErr = await ctrl.submit("StrongPass1!", "StrongPass1!");
      expect(expiredErr).toMatchObject({
        ok: false,
        errorKind: "expired",
        errorMessageKey: "resetErrorExpiredCode"
      });
      expect(expiredErr.snapshot).toMatchObject({ state: "invalid_code", hasCode: false });
    });

    it("rejects weak or mismatched passwords before invoking confirmReset", async () => {
      const confirmReset = vi.fn();
      const ctrl = createPasswordRecoveryController({
        verifyCode: vi.fn().mockResolvedValue("user@example.org"),
        confirmReset,
        log: { info: vi.fn(), warn: vi.fn() }
      });

      await ctrl.verify({ oobCode: "oob-val" });

      expect(await ctrl.submit("weak", "weak")).toMatchObject({
        ok: false,
        validationError: "weak_password"
      });
      expect(await ctrl.submit("StrongPass1!", "Different1!")).toMatchObject({
        ok: false,
        validationError: "password_mismatch"
      });
      expect(confirmReset).not.toHaveBeenCalled();
    });
  });
});
