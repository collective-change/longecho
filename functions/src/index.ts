import { initializeApp } from "firebase-admin/app";

initializeApp();

export { updateExchangeRates } from "./exchangeRates";
export {
  acceptInvitation,
  removeMember,
  setMemberRole,
  createInvitation,
  resendInvitation,
  checkUserAccess,
  validateInviteAccess
} from "./orgMembers";
export { setAiSettings, disconnectAi, setAiManagers } from "./ai/aiSettings";
export { draftModel } from "./ai/draftModel";
export { detectArchetypes } from "./ai/detectArchetypes";
export { draftAction, proposeTensionActions } from "./ai/draftAction";
export { refineTension } from "./ai/refineTension";
export { getAiAllowanceStatus } from "./ai/starterAllowance";
export {
  sendAcademicVerification,
  confirmAcademicEmail,
  claimFreeOrgCallable,
  dailyEligibilityMaintenance
} from "./eligibility/eligibility";
export { recordAiUsageRow, generateAiOpCostReport, AI_USAGE_COLLECTION } from "./ai/usageMetering";
export { exchangeWeChatCode } from "./wechatAuth";
export { getPublicDossierActions } from "./publicDossier";
export {
  createDecisionShare,
  listDecisionShares,
  revokeDecisionShare,
  getDecisionShare,
  sendModelViewerInvite,
  redeemModelReaderLink,
  requestMoreAccess
} from "./readerLinks";
export { paddleWebhook } from "./billing/paddleWebhook";
export { lemonSqueezyWebhook, getCheckoutUrl, getCustomerPortalUrl } from "./billing/lemonSqueezy";
export { flushOrgUsageBuckets, getOrgWalletStatus } from "./billing/creditHooks";
export {
  sendWeeklyStrategicDigest,
  triggerStrategicDigestNow,
  unsubscribeWeeklyDigest
} from "./notifications/weeklyDigest";
export { requestPasswordReset } from "./notifications/transactionalEmail";
export {
  scheduledFirestoreBackup,
  triggerManualBackup
} from "./backups/scheduledBackup";
export {
  deleteOrganization,
  deleteUserAccount
} from "./accountDeletion";
export {
  scheduledSyntheticFunnelCheck,
  triggerSyntheticCheck
} from "./monitoring/syntheticCheck";
export {
  collectTelemetry
} from "./monitoring/telemetryCollector";
export {
  submitSupportTicket,
  syncOpenSupportTicketsToOps
} from "./support/supportIntake";
export {
  opsStoreManager
} from "./ops/opsStoreManager";
export {
  scheduledOpsClock
} from "./ops/opsClock";
export {
  submitComplaint,
  getComplaintReceipt,
  getPublicComplaints
} from "./complaints/complaints";
export { publishAiUsageDays } from "./ops/aiUsageProjection";
export { publishMarginTelemetry } from "./ops/marginTelemetryProjection";
export { runSchemaMigration } from "./schema/runSchemaMigration";
export {
  generateMfaBackupCodes,
  getMfaStatus,
  revokeMfaBackupCodes,
  consumeMfaBackupCode
} from "./auth/mfa";
export {
  listOrgAuditLogs,
  verifyOrgAuditChain
} from "./audit/auditLog";
export {
  auditModelRevision,
  auditModelNodeRevision
} from "./audit/auditTriggers";
