import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  checkEmailHasPendingInvitation,
  validateInviteAccess,
  verifyUserAccess,
  extractInviteContextFromQuery,
  resetEarlyAccessCircuitBreaker,
  getEarlyAccessCircuitMetrics
} from "@/utils/earlyAccess";

const mockCallable = vi.fn();
const mockHttpsCallable = vi.fn(() => mockCallable);

vi.mock("@/boot/firebase", () => ({
  firebaseFunctions: {},
  firebaseAuth: { currentUser: null }
}));

vi.mock("firebase/functions", () => ({
  httpsCallable: (...args) => mockHttpsCallable(...args)
}));

describe("earlyAccess.js utility (todo536)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetEarlyAccessCircuitBreaker();
  });

  it("contains zero client-side Firestore or collectionGroup imports/queries", () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), "src/utils/earlyAccess.js"), "utf8");
    expect(src).not.toContain("firebase/firestore");
    expect(src).not.toContain("collectionGroup");
    expect(src).not.toContain("getDocs");
    expect(src).not.toContain("firebaseDb");
  });

  describe("extractInviteContextFromQuery", () => {
    it("normalizes email, orgId, invitationId, and inviteToken from route query", () => {
      const ctx = extractInviteContextFromQuery({
        email: "  Leader@TzuChi.Org  ",
        orgId: [" org-1 "],
        invitationId: " inv-9 ",
        inviteToken: " tok-secret "
      });
      expect(ctx).toEqual({
        email: "leader@tzuchi.org",
        orgId: "org-1",
        invitationId: "inv-9",
        inviteToken: "tok-secret"
      });
    });

    it("accepts legacy token alias and handles empty/missing query", () => {
      expect(extractInviteContextFromQuery(null)).toEqual({
        email: "",
        orgId: "",
        invitationId: "",
        inviteToken: ""
      });
      expect(extractInviteContextFromQuery({ token: "alt-tok" }).inviteToken).toBe("alt-tok");
    });
  });

  describe("validateInviteAccess", () => {
    it("short-circuits invalid email or empty input without calling Cloud Function", async () => {
      const emptyRes = await validateInviteAccess({});
      expect(emptyRes.allowed).toBe(false);
      expect(emptyRes.reason).toBe("invalid_input");

      const badEmailRes = await validateInviteAccess({ email: "bad-email" });
      expect(badEmailRes.allowed).toBe(false);
      expect(badEmailRes.reason).toBe("invalid_input");
      expect(mockHttpsCallable).not.toHaveBeenCalled();
    });

    it("calls validateInviteAccess Cloud Function with normalized email and invite token", async () => {
      mockCallable.mockResolvedValueOnce({
        data: {
          allowed: true,
          hasInvite: true,
          isMember: false,
          reason: "valid_invite_token",
          orgId: "org-1",
          invitationId: "inv-1"
        }
      });

      const res = await validateInviteAccess({
        email: "  Alice@TzuChi.org ",
        orgId: "org-1",
        invitationId: "inv-1",
        inviteToken: "tok-abc"
      });

      expect(mockHttpsCallable).toHaveBeenCalledWith(expect.anything(), "validateInviteAccess");
      expect(mockCallable).toHaveBeenCalledWith({
        email: "alice@tzuchi.org",
        orgId: "org-1",
        invitationId: "inv-1",
        inviteToken: "tok-abc"
      });
      expect(res).toEqual({
        allowed: true,
        hasInvite: true,
        isMember: false,
        reason: "valid_invite_token",
        serviceUnavailable: false,
        rateLimited: false,
        orgId: "org-1",
        invitationId: "inv-1"
      });
    });

    it("retries transient unavailable errors with backoff and succeeds on retry", async () => {
      const sleep = vi.fn().mockResolvedValue(undefined);
      const transientErr = Object.assign(new Error("Service unavailable"), {
        code: "functions/unavailable"
      });
      mockCallable
        .mockRejectedValueOnce(transientErr)
        .mockResolvedValueOnce({
          data: { allowed: true, hasInvite: true, isMember: false, reason: "valid_email_invite" }
        });

      const res = await validateInviteAccess(
        { email: "invited@tzuchi.org" },
        { sleep, random: () => 0.5, baseDelayMs: 100, maxDelayMs: 1000 }
      );

      expect(mockCallable).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(res.allowed).toBe(true);
      expect(res.serviceUnavailable).toBe(false);
    });

    it("does not retry rate-limited responses and surfaces rateLimited: true", async () => {
      const sleep = vi.fn().mockResolvedValue(undefined);
      const rateLimitErr = Object.assign(new Error("Too many attempts"), {
        code: "functions/resource-exhausted"
      });
      mockCallable.mockRejectedValueOnce(rateLimitErr);

      const res = await validateInviteAccess(
        { email: "invited@tzuchi.org" },
        { sleep }
      );

      expect(mockCallable).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(res.allowed).toBe(false);
      expect(res.rateLimited).toBe(true);
      expect(res.serviceUnavailable).toBe(false);
      expect(res.reason).toBe("rate_limited");
    });

    it("fails closed with serviceUnavailable: true when retries exhaust and opens circuit breaker", async () => {
      const sleep = vi.fn().mockResolvedValue(undefined);
      const transientErr = Object.assign(new Error("Backend down"), {
        code: "functions/unavailable"
      });
      mockCallable.mockRejectedValue(transientErr);

      // Failure threshold is 3 calls through the breaker
      for (let i = 0; i < 3; i++) {
        const res = await validateInviteAccess(
          { email: "invited@tzuchi.org" },
          { sleep, maxAttempts: 2, random: () => 0.5 }
        );
        expect(res.allowed).toBe(false);
        expect(res.serviceUnavailable).toBe(true);
        expect(res.reason).toBe("service_unavailable");
      }

      expect(getEarlyAccessCircuitMetrics().state).toBe("OPEN");
      const callsBeforeOpen = mockCallable.mock.calls.length;

      // Next call should be rejected immediately by open circuit breaker
      const openRes = await validateInviteAccess({ email: "invited@tzuchi.org" }, { sleep });
      expect(openRes.allowed).toBe(false);
      expect(openRes.serviceUnavailable).toBe(true);
      expect(mockCallable).toHaveBeenCalledTimes(callsBeforeOpen);
    });
  });

  describe("checkEmailHasPendingInvitation", () => {
    it("returns false for invalid email input", async () => {
      expect(await checkEmailHasPendingInvitation(null)).toBe(false);
      expect(await checkEmailHasPendingInvitation("")).toBe(false);
      expect(await checkEmailHasPendingInvitation("bad-email")).toBe(false);
    });

    it("returns true when validateInviteAccess confirms a pending invite", async () => {
      mockCallable.mockResolvedValueOnce({
        data: { allowed: true, hasInvite: true, isMember: false, reason: "valid_email_invite" }
      });
      const hasInvite = await checkEmailHasPendingInvitation("invited@tzuchi.org");
      expect(hasInvite).toBe(true);
    });

    it("returns false when validateInviteAccess returns not_invited", async () => {
      mockCallable.mockResolvedValueOnce({
        data: { allowed: false, hasInvite: false, isMember: false, reason: "not_invited" }
      });
      const hasInvite = await checkEmailHasPendingInvitation("notinvited@example.com");
      expect(hasInvite).toBe(false);
    });
  });

  describe("verifyUserAccess", () => {
    it("returns allowed: false when user is null", async () => {
      const res = await verifyUserAccess(null);
      expect(res.allowed).toBe(false);
      expect(res.reason).toBe("unauthenticated");
    });

    it("uses Cloud Function checkUserAccess with inviteContext when available", async () => {
      mockCallable.mockResolvedValueOnce({
        data: {
          allowed: true,
          hasInvite: true,
          isMember: false,
          reason: "valid_invite_token",
          orgId: "org-1",
          invitationId: "inv-1"
        }
      });
      const res = await verifyUserAccess(
        { uid: "user-1", email: "invited@tzuchi.org" },
        { orgId: "org-1", invitationId: "inv-1", inviteToken: "tok-1" }
      );
      expect(mockHttpsCallable).toHaveBeenCalledWith(expect.anything(), "checkUserAccess");
      expect(mockCallable).toHaveBeenCalledWith({
        email: "invited@tzuchi.org",
        orgId: "org-1",
        invitationId: "inv-1",
        inviteToken: "tok-1"
      });
      expect(res.allowed).toBe(true);
      expect(res.hasInvite).toBe(true);
      expect(res.reason).toBe("valid_invite_token");
    });

    it("fails closed with serviceUnavailable: true when checkUserAccess fails (no Firestore fallback)", async () => {
      const sleep = vi.fn().mockResolvedValue(undefined);
      mockCallable.mockRejectedValue(new Error("Functions unavailable"));

      const res = await verifyUserAccess(
        { uid: "user-2", email: "invited@tzuchi.org" },
        {},
        { sleep, maxAttempts: 2, random: () => 0.5 }
      );

      expect(res.allowed).toBe(false);
      expect(res.hasInvite).toBe(false);
      expect(res.serviceUnavailable).toBe(true);
      expect(res.reason).toBe("service_unavailable");
    });
  });
});
