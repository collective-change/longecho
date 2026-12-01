<template>
  <q-page padding class="reset-password-page">
    <div class="row justify-center items-center reset-content">
      <div class="col-12 col-sm-9 col-md-6 col-lg-5">
        <div class="text-center q-mb-lg">
          <div class="text-h4 text-weight-bold text-primary">Longecho</div>
          <div class="text-subtitle1 text-grey-8 q-mt-xs">{{ $t("resetPasswordTitle") }}</div>
        </div>

        <!-- Feature-flag disabled fallback -->
        <q-card v-if="!featureEnabled" class="reset-card q-pa-lg" data-test="reset-state-disabled">
          <q-banner rounded class="bg-blue-1 text-grey-9">
            <template v-slot:avatar>
              <q-icon name="info" color="primary" />
            </template>
            {{ $t("resetFeatureDisabledNotice") }}
          </q-banner>
          <div class="q-mt-md text-center">
            <q-btn
              color="primary"
              unelevated
              no-caps
              to="/auth?tab=login"
              :label="$t('resetBackToLogin')"
            />
          </div>
        </q-card>

        <q-card v-else class="reset-card">
          <!-- State: Verifying -->
          <q-card-section
            v-if="state === 'verifying'"
            class="q-pa-xl text-center"
            data-test="reset-state-verifying"
          >
            <q-spinner-dots color="primary" size="40px" />
            <div class="text-body1 text-grey-8 q-mt-md">
              {{ $t("resetVerifyingCode") }}
            </div>
          </q-card-section>

          <!-- State: Ready / Submitting / Submit Error -->
          <q-card-section
            v-else-if="isFormVisible"
            class="q-pa-lg"
            data-test="reset-state-ready"
          >
            <div class="text-body2 text-grey-8 q-mb-md">
              {{ $t("resetPasswordSubtitle") }}
            </div>

            <q-banner
              v-if="accountEmail"
              dense
              rounded
              class="bg-blue-1 text-grey-9 q-mb-md"
              data-test="reset-account-banner"
            >
              <template v-slot:avatar>
                <q-icon name="verified_user" color="primary" size="20px" />
              </template>
              <span class="text-caption">
                {{ $t("resetForAccount") }}
                <strong class="text-weight-medium">{{ accountEmail }}</strong>
              </span>
            </q-banner>

            <q-banner
              v-if="state === 'error' && errorPhase === 'submit'"
              dense
              rounded
              class="bg-red-1 text-negative q-mb-md"
              data-test="reset-inline-error"
            >
              <template v-slot:avatar>
                <q-icon name="error_outline" color="negative" size="20px" />
              </template>
              {{ $t(errorMessageKey || "resetErrorGeneric") }}
            </q-banner>

            <q-form @submit.prevent="handleSubmit" class="q-gutter-y-md">
              <q-input
                v-model="newPassword"
                outlined
                :type="showNewPassword ? 'text' : 'password'"
                name="newPassword"
                autocomplete="new-password"
                data-test="reset-new-password"
                :label="$t('resetNewPasswordLabel')"
                :disable="state === 'submitting'"
                :rules="[
                  (val) => strength.meetsMinimum || $t('resetErrorWeakPassword')
                ]"
                lazy-rules
              >
                <template v-slot:append>
                  <q-icon
                    :name="showNewPassword ? 'visibility_off' : 'visibility'"
                    class="cursor-pointer"
                    @click="showNewPassword = !showNewPassword"
                  />
                </template>
              </q-input>

              <!-- Password strength indicator -->
              <div class="strength-box q-pa-sm rounded-borders bg-grey-1" data-test="password-strength-meter">
                <div class="row items-center justify-between text-caption q-mb-xs">
                  <span class="text-grey-7">{{ $t("passwordStrengthLabel") }}</span>
                  <span :class="`text-${strength.color} text-weight-medium`" data-test="password-strength-label">
                    {{ strengthLabel }}
                  </span>
                </div>
                <q-linear-progress
                  :value="strength.progress"
                  :color="strength.color"
                  track-color="grey-3"
                  rounded
                  size="6px"
                />
                <div class="q-mt-sm q-gutter-y-xs" data-test="password-requirements">
                  <div
                    v-for="req in requirementItems"
                    :key="req.key"
                    class="row items-center text-caption"
                    :class="req.met ? 'text-positive' : 'text-grey-7'"
                  >
                    <q-icon
                      :name="req.met ? 'check_circle' : 'radio_button_unchecked'"
                      size="14px"
                      class="q-mr-xs"
                    />
                    <span>{{ $t(req.labelKey) }}</span>
                  </div>
                </div>
              </div>

              <q-input
                v-model="confirmPassword"
                outlined
                :type="showConfirmPassword ? 'text' : 'password'"
                name="confirmPassword"
                autocomplete="new-password"
                data-test="reset-confirm-password"
                :label="$t('resetConfirmPasswordLabel')"
                :disable="state === 'submitting'"
                :rules="[
                  (val) => (!!val && val === newPassword) || $t('resetPasswordsMustMatch')
                ]"
                lazy-rules
              >
                <template v-slot:append>
                  <q-icon
                    :name="showConfirmPassword ? 'visibility_off' : 'visibility'"
                    class="cursor-pointer"
                    @click="showConfirmPassword = !showConfirmPassword"
                  />
                </template>
              </q-input>

              <q-btn
                type="submit"
                color="primary"
                unelevated
                no-caps
                class="full-width"
                size="md"
                data-test="reset-submit-btn"
                :loading="state === 'submitting'"
                :disable="!canSubmit || state === 'submitting'"
                :label="state === 'submitting' ? $t('resetSubmittingBtn') : $t('resetSubmitBtn')"
              />
            </q-form>

            <div class="text-center q-mt-md">
              <q-btn
                flat
                dense
                no-caps
                color="primary"
                to="/auth?tab=login"
                :label="$t('resetBackToLogin')"
              />
            </div>
          </q-card-section>

          <!-- State: Confirmed -->
          <q-card-section
            v-else-if="state === 'confirmed'"
            class="q-pa-xl text-center"
            data-test="reset-state-confirmed"
          >
            <q-icon name="check_circle" color="positive" size="56px" />
            <div class="text-h6 text-weight-bold q-mt-md">
              {{ $t("resetSuccessTitle") }}
            </div>
            <div class="text-body2 text-grey-8 q-mt-sm q-mb-lg">
              {{ $t("resetSuccessDesc") }}
            </div>
            <q-btn
              color="primary"
              unelevated
              no-caps
              data-test="reset-go-login-btn"
              :label="$t('resetGoToLogin')"
              @click="goToLogin"
            />
          </q-card-section>

          <!-- State: Invalid / Expired Code -->
          <q-card-section
            v-else-if="state === 'invalid_code'"
            class="q-pa-lg"
            data-test="reset-state-invalid"
          >
            <div class="text-center q-mb-md">
              <q-icon name="link_off" color="negative" size="48px" />
              <div class="text-h6 text-weight-bold q-mt-sm">
                {{ errorKind === "expired" ? $t("resetExpiredTitle") : $t("resetInvalidTitle") }}
              </div>
              <div class="text-body2 text-grey-8 q-mt-xs" data-test="reset-invalid-message">
                {{ $t(errorMessageKey || "resetErrorInvalidCode") }}
              </div>
            </div>

            <q-separator class="q-my-md" />

            <div class="text-subtitle2 text-weight-medium q-mb-xs">
              {{ $t("resetRequestNewHeading") }}
            </div>
            <div class="text-caption text-grey-7 q-mb-md">
              {{ $t("resetRequestNewDesc") }}
            </div>

            <q-banner
              v-if="recoveryLinkSent"
              dense
              rounded
              class="bg-green-1 text-positive q-mb-md"
              data-test="reset-new-link-sent"
            >
              <template v-slot:avatar>
                <q-icon name="mark_email_read" color="positive" size="20px" />
              </template>
              {{ $t("resetRequestNewSent") }}
            </q-banner>

            <q-form @submit.prevent="handleRequestNewLink" class="q-gutter-y-sm">
              <q-input
                v-model="recoveryEmail"
                outlined
                dense
                type="email"
                name="recoveryEmail"
                autocomplete="email"
                data-test="reset-request-new-email"
                :label="$t('Email')"
                :rules="[(val) => isValidEmail(val) || $t('Please enter a valid email address.')]"
                lazy-rules
              />
              <q-btn
                type="submit"
                color="primary"
                unelevated
                no-caps
                class="full-width"
                data-test="reset-request-new-btn"
                :loading="sendingRecoveryEmail"
                :disable="!isValidEmail(recoveryEmail) || sendingRecoveryEmail"
                :label="$t('resetRequestNewBtn')"
              />
            </q-form>

            <div class="text-center q-mt-md">
              <q-btn
                flat
                dense
                no-caps
                color="primary"
                to="/auth?tab=login"
                :label="$t('resetBackToLogin')"
              />
            </div>
          </q-card-section>

          <!-- State: Transient Verify Error -->
          <q-card-section
            v-else
            class="q-pa-lg text-center"
            data-test="reset-state-verify-error"
          >
            <q-icon name="cloud_off" color="warning" size="48px" />
            <div class="text-h6 text-weight-bold q-mt-sm">
              {{ $t("resetVerifyErrorTitle") }}
            </div>
            <div class="text-body2 text-grey-8 q-mt-xs q-mb-lg">
              {{ $t(errorMessageKey || "resetErrorGeneric") }}
            </div>
            <div class="q-gutter-sm">
              <q-btn
                color="primary"
                unelevated
                no-caps
                data-test="reset-retry-verify-btn"
                :label="$t('resetTryAgainBtn')"
                @click="runVerification"
              />
              <q-btn
                flat
                no-caps
                color="primary"
                to="/auth?tab=login"
                :label="$t('resetBackToLogin')"
              />
            </div>
          </q-card-section>
        </q-card>
      </div>
    </div>
  </q-page>
</template>

<script>
import { Notify } from "quasar";
import { useAuthStore } from "@/store/store-auth";
import { isFeatureEnabled } from "@/utils/featureFlags";
import {
  PASSWORD_RECOVERY_STATES,
  createPasswordRecoveryController,
  evaluatePasswordStrength
} from "@/utils/passwordRecovery";

const EMAIL_RE = /^(([^<>()[\]\\.,;:\s@"]+(\.[^<>()[\]\\.,;:\s@"]+)*)|(".+"))@((\[[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\])|(([a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))$/;

export default {
  name: "ResetPassword",
  props: {
    redirectDelayMs: {
      type: Number,
      default: 1500
    }
  },
  data() {
    return {
      state: PASSWORD_RECOVERY_STATES.VERIFYING,
      accountEmail: "",
      errorKind: null,
      errorMessageKey: null,
      errorPhase: null,
      newPassword: "",
      confirmPassword: "",
      showNewPassword: false,
      showConfirmPassword: false,
      recoveryEmail: "",
      sendingRecoveryEmail: false,
      recoveryLinkSent: false,
      redirectTimer: null,
      controller: null
    };
  },
  computed: {
    featureEnabled() {
      return isFeatureEnabled("inAppPasswordReset", {}, true);
    },
    isFormVisible() {
      return (
        this.state === PASSWORD_RECOVERY_STATES.READY ||
        this.state === PASSWORD_RECOVERY_STATES.SUBMITTING ||
        (this.state === PASSWORD_RECOVERY_STATES.ERROR && this.errorPhase === "submit")
      );
    },
    strength() {
      return evaluatePasswordStrength(this.newPassword);
    },
    strengthLabel() {
      const map = {
        empty: "passwordStrengthEmpty",
        weak: "passwordStrengthWeak",
        fair: "passwordStrengthFair",
        good: "passwordStrengthGood",
        strong: "passwordStrengthStrong"
      };
      return this.$t(map[this.strength.level] || "passwordStrengthEmpty");
    },
    requirementItems() {
      const { checks } = this.strength;
      return [
        { key: "minLength", met: checks.minLength, labelKey: "resetReqMinLength" },
        {
          key: "letter",
          met: checks.hasLower || checks.hasUpper,
          labelKey: "resetReqLetter"
        },
        { key: "number", met: checks.hasNumber, labelKey: "resetReqNumber" },
        {
          key: "mixedOrSymbol",
          met: (checks.hasLower && checks.hasUpper) || checks.hasSymbol || checks.longEnough,
          labelKey: "resetReqMixedOrSymbol"
        }
      ];
    },
    passwordsMatch() {
      return Boolean(this.newPassword) && this.newPassword === this.confirmPassword;
    },
    canSubmit() {
      return this.strength.meetsMinimum && this.passwordsMatch;
    }
  },
  created() {
    const authStore = useAuthStore();
    this.controller = createPasswordRecoveryController({
      verifyCode: (oobCode) => authStore.verifyPasswordResetCode(oobCode),
      confirmReset: (payload) => authStore.confirmPasswordReset(payload)
    });
  },
  mounted() {
    if (this.featureEnabled) {
      this.runVerification();
    }
  },
  beforeUnmount() {
    if (this.redirectTimer) {
      clearTimeout(this.redirectTimer);
      this.redirectTimer = null;
    }
  },
  watch: {
    "$route.query.oobCode"() {
      if (this.featureEnabled) {
        this.runVerification();
      }
    },
    "$route.query.mode"() {
      if (this.featureEnabled) {
        this.runVerification();
      }
    }
  },
  methods: {
    syncSnapshot(snap) {
      this.state = snap.state;
      this.accountEmail = snap.email;
      this.errorKind = snap.errorKind;
      this.errorMessageKey = snap.errorMessageKey;
      this.errorPhase = snap.errorPhase;
    },
    async runVerification() {
      if (!this.controller) return;
      this.state = PASSWORD_RECOVERY_STATES.VERIFYING;
      this.errorKind = null;
      this.errorMessageKey = null;
      this.errorPhase = null;
      this.recoveryLinkSent = false;
      const snap = await this.controller.verify(this.$route?.query || {});
      this.syncSnapshot(snap);
    },
    async handleSubmit() {
      if (!this.controller || !this.canSubmit) return;
      this.state = PASSWORD_RECOVERY_STATES.SUBMITTING;
      const res = await this.controller.submit(this.newPassword, this.confirmPassword);
      this.syncSnapshot(res.snapshot);
      if (res.ok && !res.duplicate) {
        this.newPassword = "";
        this.confirmPassword = "";
        Notify.create({
          type: "positive",
          message: this.$t("resetSuccessToast"),
          timeout: 5000
        });
        this.scheduleLoginRedirect();
      }
    },
    scheduleLoginRedirect() {
      if (this.redirectTimer) {
        clearTimeout(this.redirectTimer);
        this.redirectTimer = null;
      }
      if (this.redirectDelayMs <= 0) {
        this.goToLogin();
        return;
      }
      this.redirectTimer = setTimeout(() => {
        this.redirectTimer = null;
        this.goToLogin();
      }, this.redirectDelayMs);
    },
    goToLogin() {
      if (this.$router) {
        this.$router.replace({ path: "/auth", query: { tab: "login" } });
      }
    },
    isValidEmail(email) {
      return EMAIL_RE.test(String(email || "").trim().toLowerCase());
    },
    async handleRequestNewLink() {
      if (!this.isValidEmail(this.recoveryEmail) || this.sendingRecoveryEmail) return;
      this.sendingRecoveryEmail = true;
      try {
        const authStore = useAuthStore();
        await authStore.sendPasswordResetEmail({ email: this.recoveryEmail.trim() });
        this.recoveryLinkSent = true;
      } finally {
        this.sendingRecoveryEmail = false;
      }
    }
  }
};
</script>

<style scoped>
.reset-content {
  min-height: calc(100vh - 120px);
}
.reset-card {
  max-width: 460px;
  margin: 0 auto;
}
.strength-box {
  border: 1px solid #e5e7eb;
}
</style>
