<template>
  <q-card flat bordered class="rounded-borders" data-test="mfa-security-card">
    <q-card-section class="row items-center justify-between">
      <div>
        <div class="text-subtitle1 text-weight-medium">{{ $t("mfaSecurityTitle") }}</div>
        <div class="text-caption text-grey-8 q-mt-xs">{{ $t("mfaSecuritySubtitle") }}</div>
      </div>
      <q-badge
        v-if="mfaFeatureEnabled"
        :color="isEnrolled ? 'positive' : 'grey-6'"
        :label="isEnrolled ? $t('mfaStatusEnabled') : $t('mfaStatusDisabled')"
        :data-test="isEnrolled ? 'mfa-status-enabled' : 'mfa-status-disabled'"
      />
    </q-card-section>

    <q-separator />

    <!-- Feature Flag Disabled State -->
    <q-card-section v-if="!mfaFeatureEnabled" data-test="mfa-disabled-notice">
      <q-banner dense rounded class="bg-blue-1 text-grey-9 text-caption">
        <template v-slot:avatar>
          <q-icon name="info" color="primary" size="20px" />
        </template>
        {{ $t("mfaFeatureDisabledDesc") }}
      </q-banner>
    </q-card-section>

    <template v-else>
      <q-card-section v-if="snap.errorMessageKey" class="q-pb-none">
        <q-banner dense rounded class="bg-red-1 text-negative text-caption" data-test="mfa-enroll-error">
          <template v-slot:avatar>
            <q-icon name="error_outline" color="negative" size="20px" />
          </template>
          {{ $t(snap.errorMessageKey) }}
        </q-banner>
      </q-card-section>

      <!-- Step 1: Generating Secret -->
      <q-card-section
        v-if="snap.state === states.GENERATING_SECRET"
        class="row items-center q-gutter-x-sm"
        data-test="mfa-state-generating"
      >
        <q-spinner color="primary" size="24px" />
        <span class="text-body2 text-grey-8">{{ $t("mfaGeneratingSecret") }}</span>
      </q-card-section>

      <!-- Step 2: QR Code & Verification Token Input -->
      <q-card-section
        v-else-if="snap.state === states.AWAITING_VERIFICATION || snap.state === states.VERIFYING"
        class="q-gutter-y-md"
        data-test="mfa-state-verify"
      >
        <div class="text-body2 text-grey-9">{{ $t("mfaScanQrInstructions") }}</div>

        <div class="row q-col-gutter-md items-center">
          <div class="col-12 col-sm-auto flex flex-center">
            <div
              v-if="qrSvg"
              class="mfa-qr-frame q-pa-sm rounded-borders bg-white"
              data-test="mfa-qr-code"
              v-html="qrSvg"
            />
          </div>
          <div class="col-12 col-sm q-gutter-y-sm">
            <div class="text-caption text-grey-7">{{ $t("mfaManualSecretLabel") }}</div>
            <div class="row items-center q-gutter-x-sm">
              <code class="mfa-secret-code q-pa-xs rounded-borders bg-grey-2" data-test="mfa-manual-secret">
                {{ snap.formattedSecret }}
              </code>
              <q-btn
                flat
                dense
                no-caps
                size="sm"
                color="primary"
                icon="content_copy"
                :label="$t('mfaCopySecretBtn')"
                data-test="mfa-copy-secret-btn"
                @click="copyText(snap.secretKey, 'mfaSecretCopiedToast')"
              />
            </div>
            <div class="text-caption text-grey-7">{{ $t("mfaManualSecretHint") }}</div>
          </div>
        </div>

        <q-form @submit.prevent="onSubmitVerification" class="q-gutter-y-sm">
          <q-input
            v-model="verificationCode"
            outlined
            dense
            name="mfaEnrollCode"
            inputmode="numeric"
            autocomplete="one-time-code"
            maxlength="12"
            :label="$t('mfaVerifyCodeLabel')"
            :hint="$t('mfaTotpCodeHint')"
            data-test="mfa-enroll-code-input"
          />

          <div class="row q-gutter-sm justify-end">
            <q-btn
              flat
              no-caps
              color="grey-7"
              :label="$t('Cancel')"
              :disable="snap.state === states.VERIFYING"
              data-test="mfa-cancel-enroll-btn"
              @click="onCancelEnrollment"
            />
            <q-btn
              color="primary"
              unelevated
              no-caps
              type="submit"
              :loading="snap.state === states.VERIFYING"
              :disable="!canVerifyCode"
              :label="$t('mfaVerifyAndEnableBtn')"
              data-test="mfa-verify-enroll-btn"
            />
          </div>
        </q-form>
      </q-card-section>

      <!-- Step 3: Backup Recovery Codes Display (One-Time) -->
      <q-card-section
        v-else-if="snap.state === states.BACKUP_CODES_READY"
        class="q-gutter-y-md"
        data-test="mfa-state-backup-codes"
      >
        <q-banner
          v-if="snap.backupCodesWarning"
          dense
          rounded
          class="bg-orange-1 text-orange-10 text-caption"
          data-test="mfa-backup-warning"
        >
          <template v-slot:avatar>
            <q-icon name="warning_amber" color="warning" size="20px" />
          </template>
          <div class="row items-center justify-between full-width">
            <span>{{ $t("mfaBackupPartialWarning") }}</span>
            <q-btn
              flat
              dense
              no-caps
              color="primary"
              :label="$t('mfaRegenerateCodesBtn')"
              data-test="mfa-retry-backup-btn"
              @click="onRegenerateCodesDirect"
            />
          </div>
        </q-banner>

        <template v-else>
          <q-banner dense rounded class="bg-blue-1 text-grey-9 text-caption">
            <template v-slot:avatar>
              <q-icon name="vpn_key" color="primary" size="20px" />
            </template>
            {{ $t("mfaBackupCodesSaveWarning") }}
          </q-banner>

          <div class="row q-col-gutter-sm" data-test="mfa-backup-codes-grid">
            <div
              v-for="code in snap.backupCodes"
              :key="code"
              class="col-6 col-sm-3"
            >
              <div
                class="mfa-backup-code-item q-pa-sm rounded-borders bg-grey-2 text-center text-weight-medium"
                data-test="mfa-backup-code-item"
              >
                {{ code }}
              </div>
            </div>
          </div>

          <div class="row q-gutter-sm">
            <q-btn
              outline
              no-caps
              size="sm"
              color="primary"
              icon="content_copy"
              :label="$t('mfaCopyCodesBtn')"
              data-test="mfa-copy-codes-btn"
              @click="copyText(snap.backupCodes.join('\n'), 'mfaCodesCopiedToast')"
            />
            <q-btn
              outline
              no-caps
              size="sm"
              color="primary"
              icon="download"
              :label="$t('mfaDownloadCodesBtn')"
              data-test="mfa-download-codes-btn"
              @click="downloadBackupCodes"
            />
          </div>

          <q-checkbox
            v-model="codesAcknowledged"
            dense
            :label="$t('mfaCodesAcknowledgedLabel')"
            data-test="mfa-ack-checkbox"
          />
        </template>

        <div class="row justify-end">
          <q-btn
            color="primary"
            unelevated
            no-caps
            :disable="!snap.backupCodesWarning && !codesAcknowledged"
            :label="$t('mfaFinishEnrollBtn')"
            data-test="mfa-finish-enroll-btn"
            @click="onFinishBackupCodes"
          />
        </div>
      </q-card-section>

      <!-- Idle / Enrolled / Error Overview -->
      <q-card-section v-else class="q-gutter-y-md">
        <div v-if="isEnrolled" class="q-gutter-y-sm" data-test="mfa-enrolled-summary">
          <div class="row items-center justify-between">
            <div class="row items-center q-gutter-x-sm">
              <q-icon name="phonelink_lock" color="positive" size="24px" />
              <div>
                <div class="text-body2 text-weight-medium">
                  {{ primaryFactorLabel }}
                </div>
                <div v-if="remainingBackupText" class="text-caption text-grey-7">
                  {{ remainingBackupText }}
                </div>
              </div>
            </div>
          </div>

          <div class="row q-gutter-sm q-pt-xs">
            <q-btn
              outline
              no-caps
              color="primary"
              icon="refresh"
              :loading="regeneratingCodes"
              :label="$t('mfaRegenerateCodesBtn')"
              data-test="mfa-regenerate-codes-btn"
              @click="confirmRegenerateCodes"
            />
            <q-btn
              outline
              no-caps
              color="negative"
              icon="lock_open"
              :loading="snap.state === states.UNENROLLING"
              :label="$t('mfaDisableBtn')"
              data-test="mfa-disable-btn"
              @click="confirmDisableMfa"
            />
          </div>
        </div>

        <div v-else class="q-gutter-y-sm" data-test="mfa-unenrolled-summary">
          <div class="text-body2 text-grey-8">{{ $t("mfaEnablePrompt") }}</div>
          <q-btn
            color="primary"
            unelevated
            no-caps
            icon="security"
            :label="$t('mfaEnableBtn')"
            data-test="mfa-start-enroll-btn"
            @click="onStartEnrollment"
          />
        </div>
      </q-card-section>
    </template>
  </q-card>
</template>

<script>
import { Notify } from "quasar";
import { pickState, pickActions } from "@/store/pinia-helpers";
import { useAuthStore } from "@/store/store-auth";
import { isFeatureEnabled } from "@/utils/featureFlags";
import { renderQrCodeSvg } from "@/utils/qrCodeSvg";
import {
  MFA_ENROLLMENT_STATES,
  createMfaEnrollmentController,
  isValidTotpCode
} from "@/utils/mfa";

export default {
  name: "MfaSecurityCard",
  data() {
    return {
      states: MFA_ENROLLMENT_STATES,
      verificationCode: "",
      codesAcknowledged: false,
      regeneratingCodes: false,
      snap: {
        state: MFA_ENROLLMENT_STATES.IDLE,
        hasSecret: false,
        secretKey: "",
        formattedSecret: "",
        qrCodeUri: "",
        accountName: "",
        enrollmentId: null,
        backupCodes: [],
        backupCodesWarning: false,
        errorKind: null,
        errorMessageKey: null
      },
      controller: null
    };
  },
  computed: {
    ...pickState(useAuthStore, ["userId", "user", "mfaStatus"]),
    mfaFeatureEnabled() {
      return isFeatureEnabled("mfaTotp", { userId: this.userId });
    },
    isEnrolled() {
      const factors = this.mfaStatus?.enrolledFactors || [];
      return factors.length > 0 || Boolean(this.mfaStatus?.enabled);
    },
    primaryFactor() {
      const factors = this.mfaStatus?.enrolledFactors || [];
      return factors.find((f) => f && f.factorId === "totp") || factors[0] || null;
    },
    primaryFactorLabel() {
      return this.primaryFactor?.displayName || this.$t("mfaAuthenticatorLabel");
    },
    remainingBackupText() {
      const count = this.mfaStatus?.remainingBackupCodes;
      if (typeof count !== "number") return "";
      return this.$t("mfaRemainingBackupCodes", { count });
    },
    qrSvg() {
      if (!this.snap.qrCodeUri) return "";
      try {
        return renderQrCodeSvg(this.snap.qrCodeUri, {
          size: 200,
          margin: 3,
          ariaLabel: this.$t("mfaQrAriaLabel")
        });
      } catch {
        return "";
      }
    },
    canVerifyCode() {
      return isValidTotpCode(this.verificationCode) && this.snap.state !== MFA_ENROLLMENT_STATES.VERIFYING;
    }
  },
  created() {
    this.controller = createMfaEnrollmentController({
      startEnrollment: () => this.startTotpEnrollment(),
      finishEnrollment: (payload) => this.completeTotpEnrollment(payload),
      generateBackupCodes: (payload) => this.generateMfaBackupCodes(payload),
      unenrollFactor: (factor) => this.unenrollTotpFactor(factor)
    });
  },
  mounted() {
    if (this.mfaFeatureEnabled && this.userId && typeof this.refreshMfaStatus === "function") {
      Promise.resolve(this.refreshMfaStatus()).catch(() => {});
    }
  },
  methods: {
    ...pickActions(useAuthStore, [
      "refreshMfaStatus",
      "startTotpEnrollment",
      "completeTotpEnrollment",
      "generateMfaBackupCodes",
      "unenrollTotpFactor"
    ]),
    async onStartEnrollment() {
      if (!this.controller) return;
      this.verificationCode = "";
      this.codesAcknowledged = false;
      const res = await this.controller.begin();
      this.snap = res.snapshot;
    },
    async onSubmitVerification() {
      if (!this.controller) return;
      const res = await this.controller.verifyAndEnroll({
        code: this.verificationCode,
        displayName: this.$t("mfaAuthenticatorLabel")
      });
      this.snap = res.snapshot;
      if (res.ok) {
        this.verificationCode = "";
        this.codesAcknowledged = false;
      }
    },
    onCancelEnrollment() {
      this.verificationCode = "";
      this.codesAcknowledged = false;
      if (this.controller) {
        this.snap = this.controller.cancel();
      }
    },
    onFinishBackupCodes() {
      if (!this.controller) return;
      this.codesAcknowledged = false;
      this.snap = this.controller.acknowledgeBackupCodes();
      Notify.create({
        type: "positive",
        message: this.$t("mfaEnabledSuccessToast")
      });
    },
    async onRegenerateCodesDirect() {
      if (!this.controller) return;
      this.regeneratingCodes = true;
      try {
        const res = await this.controller.regenerateBackupCodes({
          enrollmentId: this.primaryFactor?.uid || this.snap.enrollmentId || null
        });
        this.snap = res.snapshot;
        this.codesAcknowledged = false;
      } finally {
        this.regeneratingCodes = false;
      }
    },
    confirmRegenerateCodes() {
      this.$q
        .dialog({
          title: this.$t("mfaRegenerateCodesTitle"),
          message: this.$t("mfaRegenerateCodesConfirm"),
          cancel: true,
          persistent: true
        })
        .onOk(async () => {
          await this.onRegenerateCodesDirect();
        });
    },
    confirmDisableMfa() {
      this.$q
        .dialog({
          title: this.$t("mfaDisableTitle"),
          message: this.$t("mfaDisableConfirm"),
          cancel: true,
          persistent: true,
          color: "negative"
        })
        .onOk(async () => {
          if (!this.controller) return;
          const target = this.primaryFactor?.raw || this.primaryFactor?.uid || "totp";
          const res = await this.controller.unenroll(target);
          this.snap = res.snapshot;
          if (res.ok) {
            Notify.create({
              type: "info",
              message: this.$t("mfaDisabledToast")
            });
          }
        });
    },
    async copyText(text, toastKey) {
      if (!text) return;
      try {
        if (navigator?.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          Notify.create({
            type: "positive",
            message: this.$t(toastKey)
          });
        }
      } catch {
        // Clipboard permission denied; manual copy remains available.
      }
    },
    downloadBackupCodes() {
      const codes = this.snap.backupCodes || [];
      if (!codes.length) return;
      const header = [
        "Longecho Two-Factor Authentication Recovery Codes",
        this.user?.email ? `Account: ${this.user.email}` : "",
        `Generated: ${new Date().toISOString()}`,
        "",
        ...codes
      ]
        .filter(Boolean)
        .join("\n");
      const blob = new Blob([header], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `longecho-2fa-recovery-codes-${new Date().toISOString().slice(0, 10)}.txt`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }
  }
};
</script>

<style scoped>
.mfa-qr-frame {
  border: 1px solid #e0e0e0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.mfa-secret-code {
  font-family: monospace;
  font-size: 0.9rem;
  letter-spacing: 0.05em;
  word-break: break-all;
}
.mfa-backup-code-item {
  font-family: monospace;
  font-size: 0.9rem;
  letter-spacing: 0.05em;
  border: 1px solid #e0e0e0;
}
</style>
