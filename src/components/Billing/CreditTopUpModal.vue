<template>
  <q-dialog
    :model-value="modelValue"
    @update:model-value="onDialogToggle"
    data-testid="credit-topup-dialog"
  >
    <q-card class="credit-topup-card" data-testid="credit-topup-card">
      <!-- Header -->
      <q-card-section class="row items-center justify-between q-pb-sm">
        <div>
          <div class="row items-center q-gutter-xs">
            <span class="text-subtitle1 text-weight-bold">{{ $t("creditTopUpTitle") }}</span>
            <q-badge
              v-if="showSandboxBadge"
              color="grey-7"
              text-color="white"
              class="text-caption"
              data-testid="credit-topup-sandbox-badge"
            >
              {{ $t("paddleSandboxBadge") }}
            </q-badge>
          </div>
          <div class="text-caption text-grey-7 q-mt-xs">
            {{ $t("creditTopUpSubtitle") }}
          </div>
        </div>
        <q-btn
          flat
          round
          dense
          icon="close"
          :aria-label="$t('Close')"
          @click="closeModal"
        />
      </q-card-section>

      <q-separator />

      <!-- Quiet current balance & storage summary -->
      <q-card-section class="q-py-sm">
        <div
          class="row items-center justify-between text-body2 credit-topup-summary"
          data-testid="credit-topup-summary"
        >
          <div>
            <div class="text-caption text-grey-7">{{ $t("orgMenuCreditsLabel") }}</div>
            <div class="text-weight-semibold tabular-nums" data-testid="credit-topup-current-balance">
              {{ formattedBalance }}
            </div>
          </div>
          <div class="text-right">
            <div class="text-caption text-grey-7">{{ $t("orgMenuStorageLabel") }}</div>
            <div class="text-weight-medium tabular-nums" data-testid="credit-topup-storage-usage">
              {{ formattedStorageUsage }}
            </div>
          </div>
        </div>

        <q-banner
          v-if="!isAdmin"
          dense
          rounded
          class="bg-grey-2 text-grey-9 q-mt-sm"
          data-testid="credit-topup-admin-only-banner"
        >
          <template v-slot:avatar>
            <q-icon name="lock" color="grey-7" size="18px" />
          </template>
          <div class="text-caption">{{ $t("creditTopUpAdminOnlyNotice") }}</div>
        </q-banner>
      </q-card-section>

      <!-- State: Completed -->
      <q-card-section v-if="status === 'completed'" data-testid="credit-topup-completed">
        <div class="column items-start q-gutter-sm q-pa-sm rounded-borders credit-topup-status-box">
          <div class="row items-center q-gutter-xs text-positive text-weight-semibold">
            <q-icon name="check_circle" size="20px" />
            <span>{{ $t("creditTopUpCompletedTitle") }}</span>
          </div>
          <div class="text-body2 text-grey-8">
            {{ $t("creditTopUpCompletedDesc", { amount: `$${selectedPackageUsd}`, credits: formattedSelectedCredits }) }}
          </div>
          <div class="row justify-end full-width q-pt-xs">
            <q-btn
              unelevated
              no-caps
              color="primary"
              :label="$t('paddleDoneBtn')"
              data-testid="credit-topup-done-btn"
              @click="closeModal"
            />
          </div>
        </div>
      </q-card-section>

      <!-- State: Reconciling -->
      <q-card-section v-else-if="status === 'reconciling'" data-testid="credit-topup-reconciling">
        <div class="column items-center text-center q-py-md q-gutter-sm">
          <q-spinner color="primary" size="28px" />
          <div class="text-subtitle2 text-weight-medium">{{ $t("creditTopUpReconcilingTitle") }}</div>
          <div class="text-caption text-grey-7">{{ $t("creditTopUpReconcilingDesc") }}</div>
        </div>
      </q-card-section>

      <!-- State: Pending Confirmation -->
      <q-card-section
        v-else-if="status === 'pending_confirmation'"
        data-testid="credit-topup-pending"
      >
        <div class="column items-start q-gutter-sm q-pa-sm rounded-borders credit-topup-status-box">
          <div class="text-subtitle2 text-weight-semibold">{{ $t("creditTopUpPendingTitle") }}</div>
          <div class="text-caption text-grey-7">{{ $t("creditTopUpPendingDesc") }}</div>
          <div class="row q-gutter-sm q-pt-xs">
            <q-btn
              outline
              dense
              no-caps
              color="primary"
              :label="$t('paddleCheckStatusBtn')"
              @click="recheckBalanceReconciliation"
            />
            <q-btn
              flat
              dense
              no-caps
              color="grey-8"
              :label="$t('Close')"
              @click="closeModal"
            />
          </div>
        </div>
      </q-card-section>

      <!-- State: Redirected to hosted Paddle checkout -->
      <q-card-section v-else-if="status === 'redirected'" data-testid="credit-topup-redirected">
        <div class="column items-start q-gutter-sm q-pa-sm rounded-borders credit-topup-status-box">
          <div class="text-subtitle2 text-weight-semibold">{{ $t("paddleRedirectedTitle") }}</div>
          <div class="text-caption text-grey-7">{{ $t("creditTopUpRedirectedDesc") }}</div>
          <div class="row q-gutter-sm q-pt-xs">
            <q-btn
              v-if="fallbackCheckoutUrl"
              unelevated
              dense
              no-caps
              color="primary"
              icon-right="open_in_new"
              :label="$t('paddleOpenHostedCheckout')"
              :href="fallbackCheckoutUrl"
              target="_blank"
              rel="noopener"
              data-testid="credit-topup-fallback-link"
            />
            <q-btn
              flat
              dense
              no-caps
              color="grey-8"
              :label="$t('Close')"
              @click="closeModal"
            />
          </div>
        </div>
      </q-card-section>

      <!-- Package Selection & Auto-Reload Controls -->
      <template v-else>
        <q-card-section class="q-pt-xs">
          <div class="text-caption text-weight-medium text-grey-7 q-mb-sm">
            {{ $t("creditTopUpSelectPackage") }}
          </div>

          <div
            class="row q-col-gutter-sm"
            role="radiogroup"
            :aria-label="$t('creditTopUpSelectPackage')"
          >
            <div
              v-for="pkg in packages"
              :key="pkg.id"
              class="col-6"
            >
              <button
                type="button"
                role="radio"
                :aria-checked="String(selectedPackageUsd === pkg.amountUsd)"
                :disabled="isBusy"
                class="credit-package-option full-width text-left"
                :class="{
                  'credit-package-option--selected': selectedPackageUsd === pkg.amountUsd
                }"
                :data-testid="`credit-package-${pkg.amountUsd}`"
                @click="selectPackage(pkg.amountUsd)"
              >
                <div class="row items-center justify-between no-wrap">
                  <span class="text-subtitle1 text-weight-bold tabular-nums">
                    ${{ pkg.amountUsd }}
                  </span>
                  <span
                    v-if="pkg.recommended"
                    class="credit-package-tag text-caption"
                  >
                    {{ $t("creditTopUpPopular") }}
                  </span>
                </div>
                <div class="text-caption text-grey-7 tabular-nums q-mt-xs">
                  {{ $t("creditTopUpPackageCredits", { credits: formatCreditsValue(pkg.credits) }) }}
                </div>
              </button>
            </div>
          </div>

          <!-- Optional Auto-Reload Toggle -->
          <div
            class="credit-auto-reload-row q-mt-md q-pa-sm rounded-borders"
            data-testid="topup-auto-reload-section"
          >
            <div class="row items-center justify-between no-wrap">
              <div class="q-pr-sm">
                <div class="text-body2 text-weight-medium">
                  {{ $t("creditAutoReloadLabel") }}
                </div>
                <div class="text-caption text-grey-7">
                  {{
                    $t("creditAutoReloadHint", {
                      amount: `$${selectedPackageUsd}`,
                      threshold: formatCreditsValue(autoReloadThreshold)
                    })
                  }}
                </div>
              </div>
              <q-toggle
                :model-value="autoReloadEnabled"
                color="primary"
                dense
                :disable="!isAdmin || savingAutoReload || isBusy"
                :aria-label="$t('creditAutoReloadLabel')"
                data-testid="topup-auto-reload-toggle"
                @update:model-value="onToggleAutoReload"
              />
            </div>
            <div
              v-if="autoReloadError"
              class="text-caption text-negative q-mt-xs"
              data-testid="topup-auto-reload-error"
            >
              {{ autoReloadError }}
            </div>
          </div>

          <!-- Inline Status Messages -->
          <div
            v-if="status === 'preparing'"
            class="row items-center q-gutter-xs text-caption text-primary q-mt-md"
            data-testid="credit-topup-preparing"
          >
            <q-spinner color="primary" size="16px" />
            <span>{{ $t("paddlePreparingCheckout") }}</span>
          </div>

          <div
            v-else-if="status === 'overlay_open'"
            class="row items-center q-gutter-xs text-caption text-primary q-mt-md"
            data-testid="credit-topup-overlay-open"
          >
            <q-icon name="payment" size="16px" />
            <span>{{ $t("paddleOverlayOpenNotice") }}</span>
          </div>

          <q-banner
            v-else-if="status === 'error'"
            dense
            rounded
            class="bg-red-1 text-negative q-mt-md"
            data-testid="credit-topup-error"
          >
            <div class="text-caption text-weight-medium">{{ $t("paddleCheckoutErrorTitle") }}</div>
            <div class="text-caption q-mt-xs">{{ errorMessage }}</div>
            <div class="row q-gutter-xs q-mt-sm">
              <q-btn
                v-if="canStartTopUp"
                outline
                dense
                no-caps
                size="sm"
                color="negative"
                :label="$t('paddleRetryBtn')"
                data-testid="credit-topup-retry-btn"
                @click="startTopUpCheckout"
              />
              <q-btn
                v-if="fallbackCheckoutUrl"
                unelevated
                dense
                no-caps
                size="sm"
                color="primary"
                icon-right="open_in_new"
                :label="$t('paddleOpenHostedCheckout')"
                :href="fallbackCheckoutUrl"
                target="_blank"
                rel="noopener"
                data-testid="credit-topup-fallback-link"
                @click="onOpenFallbackLink"
              />
            </div>
          </q-banner>
        </q-card-section>

        <q-separator />

        <!-- Footer -->
        <q-card-section class="row items-center justify-end q-gutter-sm q-py-sm">
          <q-btn
            flat
            no-caps
            color="grey-8"
            :label="$t('Cancel')"
            @click="closeModal"
          />
          <q-btn
            unelevated
            no-caps
            color="primary"
            icon="lock"
            :label="checkoutButtonLabel"
            :loading="status === 'preparing'"
            :disable="!canStartTopUp"
            data-testid="credit-topup-submit-btn"
            @click="startTopUpCheckout"
          />
        </q-card-section>
      </template>
    </q-card>
  </q-dialog>
</template>

<script>
import { pickState } from "@/store/pinia-helpers";
import { useAuthStore } from "@/store/store-auth";
import { useOrgsStore } from "@/store/store-orgs";
import { requestCreditTopUpCheckout } from "@/utils/billing";
import {
  CREDIT_TOPUP_PACKAGES,
  DEFAULT_AUTO_RELOAD_PACKAGE_USD,
  DEFAULT_AUTO_RELOAD_THRESHOLD_CREDITS,
  extractAutoReloadPreference,
  extractOrgWalletSummary,
  formatCredits,
  formatStorageUsage,
  getTopUpPackageByAmount,
  resolveTopUpPriceId
} from "@/utils/creditWallet";
import { isFeatureEnabled } from "@/utils/featureFlags";
import { hasOrgCapability } from "@/utils/rbac";
import { newIdempotencyKey } from "@/utils/idempotencyKey";
import { getTraceId, logger, startTrace } from "@/utils/logger";
import {
  PADDLE_CHECKOUT_FLAG,
  buildPaddleCheckoutOptions,
  openPaddleCheckoutOverlay,
  resolvePaddleClientConfig,
  subscribePaddleEvents
} from "@/utils/paddle";

export default {
  name: "CreditTopUpModal",
  props: {
    modelValue: {
      type: Boolean,
      default: false
    },
    org: {
      type: Object,
      default: null
    },
    clientToken: {
      type: String,
      default: ""
    },
    environment: {
      type: String,
      default: ""
    },
    reconcileTimeoutMs: {
      type: Number,
      default: 25000
    }
  },
  emits: [
    "update:modelValue",
    "topup-opened",
    "topup-completed",
    "balance-reconciled",
    "topup-error",
    "auto-reload-updated"
  ],
  data() {
    return {
      packages: CREDIT_TOPUP_PACKAGES,
      selectedPackageUsd: DEFAULT_AUTO_RELOAD_PACKAGE_USD,
      autoReloadEnabled: false,
      autoReloadThreshold: DEFAULT_AUTO_RELOAD_THRESHOLD_CREDITS,
      savingAutoReload: false,
      autoReloadError: "",
      status: "idle",
      errorMessage: "",
      fallbackCheckoutUrl: "",
      activeTransactionId: null,
      activeIdempotencyKey: null,
      activeIdempotencyTarget: null,
      baselineBalanceCredits: 0,
      reconcileTimer: null,
      unsubscribePaddle: null,
      sessionSandbox: null,
      attemptSeq: 0
    };
  },
  computed: {
    ...pickState(useAuthStore, ["userId", "user"]),
    ...pickState(useOrgsStore, ["currentOrg"]),
    effectiveOrg() {
      return this.org || this.currentOrg || null;
    },
    orgId() {
      return (this.effectiveOrg && this.effectiveOrg.id) || this.$route?.params?.orgId || "";
    },
    isAdmin() {
      if (!this.effectiveOrg || !this.userId) return false;
      if (Array.isArray(this.effectiveOrg.users)) {
        return hasOrgCapability(this.effectiveOrg, this.userId, "manageBilling");
      }
      const admins = this.effectiveOrg.superAdmins || [];
      return admins.includes(this.userId);
    },
    walletSummary() {
      return extractOrgWalletSummary(this.effectiveOrg);
    },
    currentLocale() {
      return (this.$i18n && this.$i18n.locale) || "en-us";
    },
    formattedBalance() {
      return `${formatCredits(this.walletSummary.balanceCredits, this.currentLocale)} ${this.$t("orgMenuCreditsUnit")}`;
    },
    formattedStorageUsage() {
      return formatStorageUsage(
        this.walletSummary.storageBytes,
        this.walletSummary.storageQuotaBytes
      );
    },
    selectedPackage() {
      return getTopUpPackageByAmount(this.selectedPackageUsd) || CREDIT_TOPUP_PACKAGES[1];
    },
    formattedSelectedCredits() {
      return formatCredits(this.selectedPackage.credits, this.currentLocale);
    },
    isBusy() {
      return this.status === "preparing" || this.status === "overlay_open";
    },
    canStartTopUp() {
      return (
        this.isAdmin &&
        Boolean(this.orgId) &&
        Boolean(this.selectedPackage) &&
        (this.status === "idle" || this.status === "error")
      );
    },
    checkoutButtonLabel() {
      return this.$t("creditTopUpContinueBtn", { amount: `$${this.selectedPackageUsd}` });
    },
    overlayFlagEnabled() {
      return isFeatureEnabled(PADDLE_CHECKOUT_FLAG, {
        orgId: this.orgId,
        userId: this.userId
      });
    },
    isDarkMode() {
      return Boolean(this.$q && this.$q.dark && this.$q.dark.isActive);
    },
    showSandboxBadge() {
      if (this.sessionSandbox === true) return true;
      const cfg = resolvePaddleClientConfig({
        clientToken: this.clientToken,
        environment: this.environment
      });
      return cfg.isSandbox;
    }
  },
  watch: {
    modelValue: {
      immediate: true,
      handler(open) {
        if (open) {
          this.syncFromOrg();
        } else {
          this.invalidatePendingAttempt();
          this.cleanupResources();
          this.resetTransientState();
        }
      }
    },
    "walletSummary.balanceCredits"() {
      if (
        this.status === "reconciling" ||
        this.status === "pending_confirmation" ||
        this.status === "redirected"
      ) {
        this.checkBalanceReconciliation();
      }
    }
  },
  beforeUnmount() {
    this.invalidatePendingAttempt();
    this.cleanupResources();
  },
  methods: {
    formatCreditsValue(value) {
      return formatCredits(value, this.currentLocale);
    },
    syncFromOrg() {
      this.cleanupResources();
      this.resetTransientState();
      const pref = extractAutoReloadPreference(this.effectiveOrg);
      this.autoReloadEnabled = pref.enabled;
      this.autoReloadThreshold = pref.thresholdCredits;
      this.selectedPackageUsd = pref.packageUsd;
    },
    invalidatePendingAttempt() {
      this.attemptSeq += 1;
    },
    resetTransientState() {
      this.status = "idle";
      this.errorMessage = "";
      this.autoReloadError = "";
      this.fallbackCheckoutUrl = "";
      this.activeTransactionId = null;
      this.activeIdempotencyKey = null;
      this.activeIdempotencyTarget = null;
      this.sessionSandbox = null;
    },
    cleanupResources() {
      if (this.reconcileTimer !== null) {
        clearTimeout(this.reconcileTimer);
        this.reconcileTimer = null;
      }
      if (typeof this.unsubscribePaddle === "function") {
        this.unsubscribePaddle();
        this.unsubscribePaddle = null;
      }
    },
    onDialogToggle(val) {
      this.$emit("update:modelValue", val);
    },
    closeModal() {
      this.$emit("update:modelValue", false);
    },
    selectPackage(amountUsd) {
      if (this.isBusy || !getTopUpPackageByAmount(amountUsd)) return;
      this.selectedPackageUsd = Number(amountUsd);
      if (this.status === "error") {
        this.status = "idle";
        this.errorMessage = "";
        this.fallbackCheckoutUrl = "";
      }
    },
    async onToggleAutoReload(nextEnabled) {
      if (!this.isAdmin || !this.orgId || this.savingAutoReload) return;
      const previous = this.autoReloadEnabled;
      const enabled = Boolean(nextEnabled);
      this.autoReloadEnabled = enabled;
      this.autoReloadError = "";
      this.savingAutoReload = true;

      try {
        const saved = await useOrgsStore(this.$pinia).updateAutoReloadSettings({
          orgId: this.orgId,
          enabled,
          packageUsd: this.selectedPackageUsd,
          thresholdCredits: this.autoReloadThreshold
        });
        this.$emit("auto-reload-updated", saved);
        if (this.$q && typeof this.$q.notify === "function") {
          this.$q.notify({
            type: "positive",
            message: enabled
              ? this.$t("creditAutoReloadEnabledToast", { amount: `$${saved.packageUsd}` })
              : this.$t("creditAutoReloadDisabledToast")
          });
        }
      } catch (err) {
        this.autoReloadEnabled = previous;
        this.autoReloadError = err?.message || this.$t("creditAutoReloadSaveError");
        logger.warn("Failed to update auto-reload preference", {
          action: "credit.topup.auto_reload_error",
          orgId: this.orgId,
          error: err
        });
      } finally {
        this.savingAutoReload = false;
      }
    },
    resolveIdempotencyKey(targetSignature) {
      if (
        this.activeIdempotencyKey &&
        this.activeIdempotencyTarget === targetSignature
      ) {
        return this.activeIdempotencyKey;
      }
      this.activeIdempotencyKey = newIdempotencyKey();
      this.activeIdempotencyTarget = targetSignature;
      return this.activeIdempotencyKey;
    },
    async startTopUpCheckout() {
      if (!this.canStartTopUp) return;

      const orgId = this.orgId;
      const pkg = this.selectedPackage;
      const targetSignature = `${orgId}:topup:${pkg.amountUsd}`;
      const isRetry = this.status === "error";

      if (!isRetry) {
        startTrace();
      }
      const traceId = getTraceId();
      const idempotencyKey = this.resolveIdempotencyKey(targetSignature);
      const attemptSeq = ++this.attemptSeq;
      const isStale = () => attemptSeq !== this.attemptSeq || !this.modelValue;

      this.baselineBalanceCredits = this.walletSummary.balanceCredits;
      this.errorMessage = "";
      this.status = "preparing";

      logger.info("Initiating credit top-up checkout", {
        action: "credit.topup.start",
        orgId,
        packageUsd: pkg.amountUsd,
        credits: pkg.credits,
        autoReload: this.autoReloadEnabled,
        isRetry,
        traceId
      });

      const configuredPriceId = resolveTopUpPriceId(pkg.amountUsd);
      let session;
      try {
        session = await requestCreditTopUpCheckout({
          orgId,
          packageUsd: pkg.amountUsd,
          credits: pkg.credits,
          priceId: configuredPriceId || undefined,
          autoReload: this.autoReloadEnabled,
          idempotencyKey
        });
      } catch (err) {
        if (isStale()) return;
        this.handleFailure(err?.message || this.$t("paddleCheckoutErrorGeneric"), err);
        return;
      }

      if (isStale()) return;

      this.fallbackCheckoutUrl = (session && session.checkoutUrl) || "";
      this.activeTransactionId = (session && session.transactionId) || null;
      this.sessionSandbox = Boolean(session && session.sandbox);

      const paddleConfig = resolvePaddleClientConfig({
        clientToken: this.clientToken,
        environment: this.environment,
        session
      });
      const customerEmail = (this.user && this.user.email) || undefined;
      const checkoutOptions = buildPaddleCheckoutOptions({
        transactionId: session && session.transactionId,
        priceId: (session && session.priceId) || configuredPriceId,
        orgId,
        userId: this.userId,
        customerEmail,
        locale: this.currentLocale,
        theme: this.isDarkMode ? "dark" : "light",
        traceId
      });

      if (this.overlayFlagEnabled && paddleConfig.token && checkoutOptions) {
        try {
          this.cleanupResources();
          this.unsubscribePaddle = subscribePaddleEvents((event) => {
            this.handlePaddleEvent(event);
          });
          const openResult = await openPaddleCheckoutOverlay({
            token: paddleConfig.token,
            environment: paddleConfig.environment,
            checkoutOptions,
            shouldCancel: isStale,
            onBeforeOpen: () => {
              this.status = "overlay_open";
            }
          });
          if (openResult?.mode === "cancelled" || isStale()) {
            this.cleanupResources();
            return;
          }
          this.$emit("topup-opened", {
            mode: "overlay",
            packageUsd: pkg.amountUsd,
            credits: pkg.credits,
            transactionId: this.activeTransactionId
          });
          return;
        } catch (err) {
          this.cleanupResources();
          if (isStale()) return;
          logger.warn("Paddle overlay unavailable for top-up; falling back to hosted checkout", {
            action: "credit.topup.overlay_fallback",
            orgId,
            packageUsd: pkg.amountUsd,
            error: err
          });
        }
      }

      if (this.fallbackCheckoutUrl) {
        this.status = "redirected";
        if (typeof window !== "undefined" && typeof window.open === "function") {
          window.open(this.fallbackCheckoutUrl, "_blank", "noopener");
        }
        this.$emit("topup-opened", {
          mode: "redirect",
          packageUsd: pkg.amountUsd,
          credits: pkg.credits,
          checkoutUrl: this.fallbackCheckoutUrl
        });
        return;
      }

      this.handleFailure(this.$t("paddleCheckoutErrorGeneric"));
    },
    handlePaddleEvent(event) {
      if (!event || !event.name) return;
      if (event.name === "checkout.completed") {
        this.cleanupResources();
        this.status = "reconciling";
        this.$emit("topup-completed", {
          packageUsd: this.selectedPackageUsd,
          credits: this.selectedPackage.credits,
          transactionId: event.data?.transaction_id || this.activeTransactionId
        });
        this.startReconcileTimer();
        this.checkBalanceReconciliation();
        return;
      }
      if (event.name === "checkout.closed") {
        if (this.status === "overlay_open") {
          this.cleanupResources();
          this.status = "idle";
        }
        return;
      }
      if (event.name === "checkout.error") {
        this.cleanupResources();
        this.handleFailure(
          event.data?.detail || event.data?.message || this.$t("paddleCheckoutErrorGeneric")
        );
      }
    },
    startReconcileTimer() {
      if (this.reconcileTimer !== null) {
        clearTimeout(this.reconcileTimer);
      }
      this.reconcileTimer = setTimeout(() => {
        this.reconcileTimer = null;
        if (this.status === "reconciling") {
          this.status = "pending_confirmation";
        }
      }, this.reconcileTimeoutMs);
    },
    checkBalanceReconciliation() {
      if (this.walletSummary.balanceCredits > this.baselineBalanceCredits) {
        this.cleanupResources();
        this.status = "completed";
        this.$emit("balance-reconciled", {
          orgId: this.orgId,
          balanceCredits: this.walletSummary.balanceCredits
        });
      }
    },
    recheckBalanceReconciliation() {
      this.status = "reconciling";
      this.startReconcileTimer();
      this.checkBalanceReconciliation();
    },
    onOpenFallbackLink() {
      this.status = "redirected";
    },
    handleFailure(message, err) {
      this.errorMessage = message || this.$t("paddleCheckoutErrorGeneric");
      this.status = "error";
      logger.error("Credit top-up checkout failed", {
        action: "credit.topup.error",
        orgId: this.orgId,
        packageUsd: this.selectedPackageUsd,
        message: this.errorMessage
      }, err);
      this.$emit("topup-error", {
        message: this.errorMessage,
        packageUsd: this.selectedPackageUsd
      });
    }
  }
};
</script>

<style lang="scss" scoped>
.credit-topup-card {
  width: 94vw;
  max-width: 480px;
}

.credit-topup-summary {
  padding: 6px 2px;
}

.tabular-nums {
  font-variant-numeric: tabular-nums;
}

.credit-package-option {
  appearance: none;
  border: 1px solid var(--le-border-subtle, rgba(15, 23, 42, 0.14));
  border-radius: var(--le-radius-md, 10px);
  background: var(--le-surface, #ffffff);
  color: var(--le-text-primary, #0f172a);
  padding: 12px 14px;
  cursor: pointer;
  transition: border-color 0.16s ease, background-color 0.16s ease;

  &:hover:not(:disabled) {
    border-color: var(--le-primary, #4682b4);
  }

  &:focus-visible {
    outline: 2px solid var(--le-focus-ring, #4682b4);
    outline-offset: 2px;
  }

  &:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
}

.credit-package-option--selected {
  border-color: var(--le-primary, #4682b4);
  background: var(--le-primary-soft, rgba(70, 130, 180, 0.08));
}

.credit-package-tag {
  color: var(--le-primary, #4682b4);
  font-weight: 600;
}

.credit-auto-reload-row {
  border: 1px solid var(--le-border-subtle, rgba(15, 23, 42, 0.1));
  background: var(--le-surface-muted, #f8fafc);
}

.credit-topup-status-box {
  border: 1px solid var(--le-border-subtle, rgba(15, 23, 42, 0.1));
  background: var(--le-surface-muted, #f8fafc);
}
</style>
