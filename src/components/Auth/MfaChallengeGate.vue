<template>
  <div class="mfa-challenge-gate q-gutter-y-md" data-test="mfa-challenge-gate">
    <div class="row items-center no-wrap q-gutter-x-sm">
      <q-avatar color="blue-1" text-color="primary" icon="verified_user" size="40px" />
      <div>
        <div class="text-subtitle1 text-weight-bold">{{ $t("mfaChallengeTitle") }}</div>
        <div class="text-caption text-grey-8">
          {{ isBackupMode ? $t("mfaChallengeBackupSubtitle") : $t("mfaChallengeSubtitle") }}
        </div>
      </div>
    </div>

    <q-banner
      v-if="snap.errorMessageKey"
      dense
      rounded
      class="bg-red-1 text-negative text-caption"
      data-test="mfa-challenge-error"
    >
      <template v-slot:avatar>
        <q-icon name="error_outline" color="negative" size="20px" />
      </template>
      {{ $t(snap.errorMessageKey) }}
    </q-banner>

    <q-form @submit.prevent="onSubmit" class="q-gutter-y-md">
      <q-select
        v-if="!isBackupMode && totpHints.length > 1"
        v-model="selectedHintUid"
        outlined
        dense
        emit-value
        map-options
        :options="hintOptions"
        :label="$t('mfaSelectFactorLabel')"
        data-test="mfa-factor-select"
        @update:model-value="onSelectHint"
      />

      <q-input
        v-if="isBackupMode && !snap.email"
        v-model="emailInput"
        outlined
        type="email"
        name="mfaBackupEmail"
        autocomplete="email"
        :label="$t('Email')"
        data-test="mfa-backup-email-input"
      />

      <q-input
        v-if="!isBackupMode"
        v-model="codeInput"
        outlined
        name="mfaTotpCode"
        inputmode="numeric"
        autocomplete="one-time-code"
        maxlength="12"
        :label="$t('mfaTotpCodeLabel')"
        :hint="$t('mfaTotpCodeHint')"
        data-test="mfa-totp-input"
      />

      <q-input
        v-else
        v-model="codeInput"
        outlined
        name="mfaBackupCode"
        autocomplete="off"
        maxlength="20"
        :label="$t('mfaBackupCodeLabel')"
        :hint="$t('mfaBackupCodeHint')"
        data-test="mfa-backup-input"
      />

      <q-btn
        class="full-width"
        color="primary"
        type="submit"
        unelevated
        no-caps
        size="md"
        :loading="isSubmitting"
        :disable="!canSubmit"
        :label="$t('mfaVerifyBtn')"
        data-test="mfa-verify-btn"
      />
    </q-form>

    <div class="row items-center justify-between q-pt-xs">
      <q-btn
        v-if="!isBackupMode"
        flat
        dense
        no-caps
        color="primary"
        :label="$t('mfaUseBackupCode')"
        data-test="mfa-switch-backup"
        @click="switchMode('backup')"
      />
      <q-btn
        v-else
        flat
        dense
        no-caps
        color="primary"
        :label="$t('mfaUseAuthenticatorApp')"
        data-test="mfa-switch-totp"
        @click="switchMode('totp')"
      />

      <q-btn
        flat
        dense
        no-caps
        color="grey-7"
        :label="$t('mfaBackToSignIn')"
        data-test="mfa-cancel-btn"
        @click="onCancel"
      />
    </div>
  </div>
</template>

<script>
import { Notify } from "quasar";
import { pickState, pickActions } from "@/store/pinia-helpers";
import { useAuthStore } from "@/store/store-auth";
import {
  MFA_CHALLENGE_STATES,
  createMfaChallengeController,
  isValidTotpCode,
  isValidBackupCode
} from "@/utils/mfa";

export default {
  name: "MfaChallengeGate",
  data() {
    return {
      codeInput: "",
      emailInput: "",
      selectedHintUid: "",
      snap: {
        state: MFA_CHALLENGE_STATES.IDLE,
        mode: "totp",
        hints: [],
        selectedEnrollmentId: "",
        email: "",
        provider: "password",
        errorKind: null,
        errorMessageKey: null,
        remainingBackupCodes: null
      },
      controller: null
    };
  },
  computed: {
    ...pickState(useAuthStore, ["mfaChallenge"]),
    isBackupMode() {
      return this.snap.mode === "backup";
    },
    isSubmitting() {
      return this.snap.state === MFA_CHALLENGE_STATES.SUBMITTING;
    },
    totpHints() {
      return (this.snap.hints || []).filter((h) => h && h.factorId === "totp");
    },
    hintOptions() {
      return this.totpHints.map((h, idx) => ({
        label: h.displayName || `${this.$t("mfaAuthenticatorLabel")} #${idx + 1}`,
        value: h.uid
      }));
    },
    canSubmit() {
      if (this.isSubmitting || this.snap.state === MFA_CHALLENGE_STATES.ERROR) return false;
      if (this.isBackupMode) {
        const hasEmail = Boolean((this.emailInput || this.snap.email || "").trim());
        return hasEmail && isValidBackupCode(this.codeInput);
      }
      return isValidTotpCode(this.codeInput);
    }
  },
  created() {
    this.controller = createMfaChallengeController({
      resolveTotp: (payload) => this.resolveMfaWithTotp(payload),
      resolveBackupCode: (payload) => this.resolveMfaWithBackupCode(payload)
    });
    if (this.mfaChallenge) {
      this.syncChallenge(this.mfaChallenge);
    }
  },
  watch: {
    mfaChallenge: {
      deep: true,
      handler(val) {
        if (val) {
          this.syncChallenge(val);
        }
      }
    }
  },
  methods: {
    ...pickActions(useAuthStore, [
      "resolveMfaWithTotp",
      "resolveMfaWithBackupCode",
      "clearMfaChallenge"
    ]),
    syncChallenge(challenge) {
      if (!this.controller) return;
      this.codeInput = "";
      this.emailInput = challenge.email || "";
      this.snap = this.controller.startChallenge(challenge);
      this.selectedHintUid = this.snap.selectedEnrollmentId || "";
    },
    onSelectHint(uid) {
      if (!this.controller) return;
      this.snap = this.controller.selectHint(uid);
    },
    switchMode(target) {
      if (!this.controller) return;
      this.codeInput = "";
      this.snap =
        target === "backup"
          ? this.controller.switchToBackup()
          : this.controller.switchToTotp();
    },
    async onSubmit() {
      if (!this.controller) return;
      const res = await this.controller.submitCode(this.codeInput, {
        emailOverride: this.emailInput
      });
      this.snap = res.snapshot;
      if (res.ok) {
        this.codeInput = "";
        if (res.mode === "backup" && typeof res.remainingCodes === "number") {
          Notify.create({
            type: "info",
            message: this.$t("mfaBackupCodeUsedNotice", { count: res.remainingCodes })
          });
        }
      }
    },
    onCancel() {
      this.codeInput = "";
      this.emailInput = "";
      if (this.controller) {
        this.snap = this.controller.cancel();
      }
      if (typeof this.clearMfaChallenge === "function") {
        this.clearMfaChallenge();
      }
    }
  }
};
</script>
