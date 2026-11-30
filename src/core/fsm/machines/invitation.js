import { createMachine, earliest } from "../harness";

export const invitationMachine = createMachine({
  id: "invitation",
  initial: "pending",
  states: {
    pending: {
      on: {
        ACCEPT: { target: "accepted", guard: (p, now) => now < p.expiresAt },
        DECLINE: { target: "declined", guard: (p, now) => now < p.expiresAt },
        REVOKE: "revoked",
        EXPIRE: { target: "expired", guard: (p, now) => now >= p.expiresAt }
      }
    },
    accepted: {},
    declined: {},
    revoked: {},
    expired: {}
  }
});

/** artifacts: { expiresAt, acceptedAt, declinedAt, revokedAt }; earliest terminal artifact wins. */
export function deriveInvitationState(a, now) {
  const hit = earliest(a, ["acceptedAt", "declinedAt", "revokedAt"]);
  const expired = Number.isFinite(a.expiresAt) && now >= a.expiresAt;
  if (hit && !(expired && a.expiresAt <= hit.at)) {
    return { acceptedAt: "accepted", declinedAt: "declined", revokedAt: "revoked" }[hit.key];
  }
  return expired ? "expired" : "pending";
}
