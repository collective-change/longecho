<template>
  <q-dialog
    :model-value="modelValue"
    @update:model-value="onDialogToggle"
    data-test="paddle-checkout-dialog"
  >
    <q-card class="paddle-checkout-card" data-test="paddle-checkout-card">
      <!-- Header -->
      <q-card-section class="row items-center justify-between q-pb-sm">
        <div>
          <div class="row items-center q-gutter-sm">
            <q-icon name="workspace_premium" color="primary" size="26px" />
            <span class="text-h6 text-weight-bold">{{ $t("paddleUpgradeModalTitle") }}</span>
            <q-badge
              v-if="showSandboxBadge"
              color="amber-9"
              text-color="white"
              class="text-caption"
              data-test="paddle-sandbox-badge"
            >
              {{ $t("paddleSandboxBadge") }}
            </q-badge>
          </div>
          <div class="text-body2 text-grey-7 q-mt-xs">
            {{ $t("paddleUpgradeModalSubtitle") }}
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

      <!-- Current plan & RBAC status -->
      <q-card-section class="q-pb-none">
        <div class="row items-center justify-between q-col-gutter-sm">
          <div class="row items-center q-gutter-xs text-caption text-grey-8">
            <span>{{ $t("paddleCurrentPlanLabel") }}:</span>
            <q-chip dense color="blue-1" text-color="primary" class="text-weight-bold">
              {{ currentTierTitle }}
            </q-chip>
            <q-badge
              v-if="isCurrentActive"
              color="positive"
              class="text-caption"
            >
              {{ $t("statusActive") }}
            </q-badge>
          </div>

          <q-btn
            v-if="isAdmin && billingPortalUrl"
            flat
            dense
            no-caps
            size="sm"
            color="primary"
            icon="credit_card"
            :label="$t('manageBilling')"
            :href="billingPortalUrl"
            target="_blank"
            rel="noopener"
          />
        </div>

        <q-banner
          v-if="!isAdmin"
          dense
          rounded
          class="bg-amber-1 text-grey-9 q-mt-md"
          data-test="paddle-admin-only-banner"
        >
          <template v-slot:avatar>
            <q-icon name="lock" color="warning" />
          </template>
          <div class="text-body2">{{ $t("paddleAdminOnlyNotice") }}</div>
        </q-banner>
      </q-card-section>

      <!-- State: Completed -->
      <q-card-section v-if="fsmState === 'completed'" data-test="checkout-completed">
        <q-banner rounded class="bg-green-1 text-grey-9 q-pa-md">
          <template v-slot:avatar>
            <q-icon name="check_circle" color="positive" size="32px" />
          </template>
          <div class="text-subtitle1 text-weight-bold text-positive">
            {{ $t("paddleCompletedTitle") }}
          </div>
          <div class="text-body2 q-mt-xs">
            {{ $t("paddleCompletedDesc", { tier: selectedPlan ? selectedPlan.title : currentTierTitle }) }}
          </div>
          <div class="q-mt-md">
            <q-btn
              unelevated
              no-caps
              color="positive"
              :label="$t('paddleDoneBtn')"
              data-test="paddle-done-btn"
              @click="closeModal"
            />
          </div>
        </q-banner>
      </q-card-section>

      <!-- State: Reconciling -->
      <q-card-section v-else-if="fsmState === 'reconciling'" data-test="checkout-reconciling">
        <div class="column items-center text-center q-py-lg q-gutter-sm">
          <q-spinner color="primary" size="42px" />
          <div class="text-subtitle1 text-weight-bold">{{ $t("paddleReconcilingTitle") }}</div>
          <div class="text-body2 text-grey-7" style="max-width: 460px">
            {{ $t("paddleReconcilingDesc") }}
          </div>
        </div>
      </q-card-section>

      <!-- State: Pending Confirmation (Webhook Timeout) -->
      <q-card-section
        v-else-if="fsmState === 'pending_confirmation'"
        data-test="checkout-pending-confirmation"
      >
        <q-banner rounded class="bg-blue-1 text-grey-9 q-pa-md">
          <template v-slot:avatar>
            <q-icon name="schedule" color="primary" size="32px" />
          </template>
          <div class="text-subtitle1 text-weight-bold text-primary">
            {{ $t("paddlePendingConfirmTitle") }}
          </div>
          <div class="text-body2 q-mt-xs">
            {{ $t("paddlePendingConfirmDesc") }}
          </div>
          <div class="row q-gutter-sm q-mt-md">
            <q-btn
              unelevated
              no-caps
              color="primary"
              :label="$t('paddleCheckStatusBtn')"
              @click="recheckReconciliation"
            />
            <q-btn
              flat
              no-caps
              color="grey-8"
              :label="$t('Close')"
              @click="closeModal"
            />
          </div>
        </q-banner>
      </q-card-section>

      <!-- State: Redirected to Hosted Checkout -->
      <q-card-section v-else-if="fsmState === 'redirected'" data-test="checkout-redirected">
        <q-banner rounded class="bg-blue-1 text-grey-9 q-pa-md">
          <template v-slot:avatar>
            <q-icon name="open_in_new" color="primary" size="30px" />
          </template>
          <div class="text-subtitle1 text-weight-bold text-primary">
            {{ $t("paddleRedirectedTitle") }}
          </div>
          <div class="text-body2 q-mt-xs">
            {{ $t("paddleRedirectedDesc") }}
          </div>
          <div class="row q-gutter-sm q-mt-md">
            <q-btn
              v-if="fallbackCheckoutUrl"
              unelevated
              no-caps
              color="primary"
              icon-right="open_in_new"
              :label="$t('paddleOpenHostedCheckout')"
              :href="fallbackCheckoutUrl"
              target="_blank"
              rel="noopener"
              data-test="paddle-fallback-link"
            />
            <q-btn
              flat
              no-caps
              color="grey-8"
              :label="$t('Close')"
              @click="closeModal"
            />
          </div>
        </q-banner>
      </q-card-section>

      <!-- Plan Selection & Checkout Controls (idle / preparing / overlay_open / error) -->
      <template v-else>
        <q-card-section>
          <!-- Billing Cycle Toggle -->
          <div class="row items-center justify-center q-mb-md">
            <q-btn-toggle
              v-model="selectedBillingCycle"
              no-caps
              unelevated
              toggle-color="primary"
              color="grey-2"
              text-color="grey-9"
              :disable="isBusy"
              :options="billingCycleOptions"
              data-test="billing-cycle-toggle"
              @update:model-value="onBillingCycleChange"
            />
          </div>

          <!-- Plan Cards -->
          <div class="row q-col-gutter-sm">
            <div
              v-for="plan in availablePlans"
              :key="plan.key"
              class="col-12 col-sm-6 col-md-4"
            >
              <q-card
                flat
                bordered
                class="plan-card full-height column justify-between q-pa-sm"
                :class="{
                  'plan-card--selected': selectedTier === plan.key,
                  'plan-card--disabled': isBusy
                }"
                :data-test="`plan-card-${plan.key}`"
                @click="selectPlan(plan.key)"
              >
                <q-card-section class="q-pa-xs">
                  <div class="row items-center justify-between no-wrap q-mb-xs">
                    <span class="text-subtitle1 text-weight-bold">{{ plan.title }}</span>
                    <q-badge
                      v-if="plan.isCurrent"
                      color="positive"
                      dense
                      :label="$t('paddleCurrentBadge')"
                    />
                    <q-badge
                      v-else-if="plan.isRecommended"
                      color="primary"
                      outline
                      dense
                      :label="$t('paddleRecommendedBadge')"
                    />
                  </div>

                  <div class="row items-baseline q-gutter-xs q-my-xs">
                    <span class="text-h5 text-weight-bolder text-primary">
                      ${{ plan.displayPrice }}
                    </span>
                    <span class="text-caption text-grey-7">
                      {{ selectedBillingCycle === 'annual' ? $t('paddlePerYear') : $t('paddlePerMonth') }}
                    </span>
                  </div>

                  <div class="text-caption text-grey-8 text-weight-medium q-mb-sm">
                    {{ plan.seatLimit === 1 ? $t("paddleSeatLimitSingle") : $t("paddleSeatLimitPlural", { count: plan.seatLimit }) }}
                  </div>

                  <q-separator class="q-mb-sm" />

                  <ul class="plan-features q-pl-md q-my-none text-caption text-grey-8">
                    <li v-for="(feat, idx) in plan.features" :key="idx" class="q-mb-xs">
                      {{ feat }}
                    </li>
                  </ul>
                </q-card-section>
              </q-card>
            </div>
          </div>

          <!-- Status Banner: Preparing -->
          <q-banner
            v-if="fsmState === 'preparing'"
            dense
            rounded
            class="bg-blue-1 text-primary q-mt-md"
            data-test="checkout-preparing"
          >
            <template v-slot:avatar>
              <q-spinner color="primary" size="20px" />
            </template>
            <span class="text-body2">{{ $t("paddlePreparingCheckout") }}</span>
          </q-banner>

          <!-- Status Banner: Overlay Open -->
          <q-banner
            v-if="fsmState === 'overlay_open'"
            dense
            rounded
            class="bg-blue-1 text-primary q-mt-md"
            data-test="checkout-overlay-open"
          >
            <template v-slot:avatar>
              <q-icon name="payment" color="primary" />
            </template>
            <span class="text-body2">{{ $t("paddleOverlayOpenNotice") }}</span>
          </q-banner>

          <!-- Status Banner: Error + Recoverable Fallback -->
          <q-banner
            v-if="fsmState === 'error'"
            dense
            rounded
            class="bg-red-1 text-negative q-mt-md q-pa-sm"
            data-test="checkout-error"
          >
            <template v-slot:avatar>
              <q-icon name="error_outline" color="negative" />
            </template>
            <div class="text-subtitle2 text-weight-bold">{{ $t("paddleCheckoutErrorTitle") }}</div>
            <div class="text-body2 q-mt-xs">{{ errorMessage }}</div>
            <div class="row q-gutter-sm q-mt-sm">
              <q-btn
                v-if="canStartCheckout"
                outline
                dense
                no-caps
                color="negative"
                icon="refresh"
                :label="$t('paddleRetryBtn')"
                data-test="paddle-retry-btn"
                @click="startCheckout"
              />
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
                data-test="paddle-fallback-link"
                @click="onOpenFallbackLink"
              />
            </div>
          </q-banner>
        </q-card-section>

        <q-separator />

        <!-- Footer Actions & Terms -->
        <q-card-section class="q-pt-sm q-pb-md">
          <div class="text-caption text-grey-7 q-mb-sm">
            {{ $t("paddleTermsNoticePrefix") }}
            <router-link to="/terms" class="text-primary text-weight-medium" target="_blank">
              {{ $t("Terms of Service") }}
            </router-link>
            {{ $t("and") }}
            <router-link to="/privacy" class="text-primary text-weight-medium" target="_blank">
              {{ $t("Privacy Policy") }}
            </router-link>.
          </div>

          <div class="row items-center justify-end q-gutter-sm">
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
              :loading="fsmState === 'preparing'"
              :disable="!canStartCheckout"
              data-test="paddle-checkout-btn"
              @click="startCheckout"
            />
          </div>
        </q-card-section>
      </template>
    </q-card>
  </q-dialog>
</template>

<script>
import { pickState } from "@/store/pinia-helpers";
import { useAuthStore } from "@/store/store-auth";
import { useOrgsStore } from "@/store/store-orgs";
import {
  TIER_DEFINITIONS,
  PAID_TIERS,
  getNextUpgradeTier,
  getAnnualSavingsPercent,
  requestCheckoutUrl
} from "@/utils/billing";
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
import {
  checkoutMachine,
  reconcileOrgSubscription,
  snapshotOrgBillingBaseline
} from "@/core/fsm";

const TIER_TITLE_KEYS = {
  community: "tierCommunity",
  individual: "tierIndividual",
  starter: "tierStarter",
  growth: "tierGrowth",
  pro: "tierPro",
  enterprise: "tierEnterprise"
};

const TIER_FEATURE_KEYS = {
  individual: ["tierFeatureInd1", "tierFeatureInd2", "tierFeatureInd3", "tierFeatureInd4"],
  starter: ["tierFeatureStarter1", "tierFeatureStarter2", "tierFeatureStarter3", "tierFeatureStarter4"],
  growth: ["tierFeatureGrowth1", "tierFeatureGrowth2", "tierFeatureGrowth3", "tierFeatureGrowth4"],
  pro: ["tierFeaturePro1", "tierFeaturePro2", "tierFeaturePro3", "tierFeaturePro4"],
  enterprise: ["tierFeatureEnt1", "tierFeatureEnt2", "tierFeatureEnt3", "tierFeatureEnt4"]
};

export default {
  name: "PaddleCheckout",
  props: {
    modelValue: {
      type: Boolean,
      default: false
    },
    org: {
      type: Object,
      default: null
    },
    initialTier: {
      type: String,
      default: ""
    },
    initialBillingCycle: {
      type: String,
      default: "monthly"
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
    "checkout-opened",
    "checkout-completed",
    "subscription-reconciled",
    "checkout-closed",
    "checkout-error"
  ],
  data() {
    return {
      fsmState: checkoutMachine.initial,
      selectedTier: "starter",
      selectedBillingCycle: "monthly",
      activeIdempotencyKey: null,
      activeIdempotencyTarget: null,
      activeTransactionId: null,
      fallbackCheckoutUrl: "",
      errorMessage: "",
      reconcileBaseline: null,
      reconcileTimer: null,
      unsubscribePaddle: null,
      sessionSandbox: null,
      checkoutAttemptSeq: 0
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
    currentTierKey() {
      return (this.effectiveOrg && this.effectiveOrg.subscriptionTier) || "community";
    },
    currentTierTitle() {
      const key = TIER_TITLE_KEYS[this.currentTierKey] || "tierCommunity";
      return this.$t(key);
    },
    currentBillingCycle() {
      return (this.effectiveOrg && this.effectiveOrg.billingCycle) || "monthly";
    },
    isCurrentActive() {
      const status = this.effectiveOrg && this.effectiveOrg.subscriptionStatus;
      return status === "active" || status === "trialing";
    },
    recommendedTier() {
      return getNextUpgradeTier(this.currentTierKey);
    },
    maxAnnualSavingsPercent() {
      return Math.max(...PAID_TIERS.map((t) => getAnnualSavingsPercent(t)), 0);
    },
    billingCycleOptions() {
      const annualLabel =
        this.maxAnnualSavingsPercent > 0
          ? `${this.$t("paddleAnnualLabel")} (${this.$t("paddleSavePercent", {
              percent: this.maxAnnualSavingsPercent
            })})`
          : this.$t("paddleAnnualLabel");
      return [
        { label: this.$t("paddleMonthlyLabel"), value: "monthly" },
        { label: annualLabel, value: "annual" }
      ];
    },
    availablePlans() {
      return PAID_TIERS.map((key) => {
        const def = TIER_DEFINITIONS[key];
        const featureKeys = TIER_FEATURE_KEYS[key] || [];
        const localizedFeatures = featureKeys.map((fk, idx) => {
          const translated = this.$t(fk);
          return translated && translated !== fk ? translated : def.features[idx] || fk;
        });
        return {
          key,
          title: this.$t(TIER_TITLE_KEYS[key] || "tierStarter"),
          seatLimit: def.seatLimit,
          priceMonthly: def.priceMonthly,
          priceAnnual: def.priceAnnual,
          displayPrice: this.selectedBillingCycle === "annual" ? def.priceAnnual : def.priceMonthly,
          features: localizedFeatures,
          isCurrent: this.isCurrentActive && this.currentTierKey === key,
          isRecommended: key === this.recommendedTier
        };
      });
    },
    selectedPlan() {
      return this.availablePlans.find((p) => p.key === this.selectedTier) || null;
    },
    isExactCurrentPlan() {
      return (
        this.isCurrentActive &&
        this.selectedTier === this.currentTierKey &&
        this.selectedBillingCycle === this.currentBillingCycle
      );
    },
    isBusy() {
      return this.fsmState === "preparing" || this.fsmState === "overlay_open";
    },
    canStartCheckout() {
      return (
        this.isAdmin &&
        Boolean(this.orgId) &&
        Boolean(this.selectedPlan) &&
        !this.isExactCurrentPlan &&
        (this.fsmState === "idle" || this.fsmState === "error")
      );
    },
    checkoutButtonLabel() {
      if (this.isExactCurrentPlan) {
        return this.$t("paddleCurrentPlanBtn");
      }
      return this.$t("paddleProceedToCheckout");
    },
    overlayFlagEnabled() {
      return isFeatureEnabled(PADDLE_CHECKOUT_FLAG, {
        orgId: this.orgId,
        userId: this.userId
      });
    },
    billingPortalUrl() {
      if (!this.effectiveOrg) return "";
      return this.effectiveOrg.customerPortalUrl || this.effectiveOrg.updatePaymentMethodUrl || "";
    },
    showSandboxBadge() {
      if (this.sessionSandbox === true) return true;
      const cfg = resolvePaddleClientConfig({
        clientToken: this.clientToken,
        environment: this.environment
      });
      return cfg.isSandbox;
    },
    reconcileWatchKey() {
      const org = this.effectiveOrg;
      if (!org) return "";
      return [
        org.subscriptionTier || org.tier || "",
        org.subscriptionStatus || "",
        org.billingCycle || "",
        org.seatLimit ?? "",
        org.lastBillingEventId || "",
        org.paddleSubscriptionId || org.billingSubscriptionId || ""
      ].join("|");
    }
  },
  watch: {
    modelValue: {
      immediate: true,
      handler(open) {
        if (open) {
          this.initializeModalSelection();
        } else {
          this.invalidatePendingAttempt();
          this.cleanupResources();
          if (this.fsmState !== "idle") {
            this.forceResetFsm();
          }
        }
      }
    },
    selectedBillingCycle() {
      this.onBillingCycleChange();
    },
    reconcileWatchKey() {
      if (
        this.fsmState === "reconciling" ||
        this.fsmState === "pending_confirmation" ||
        this.fsmState === "redirected"
      ) {
        this.checkReconciliation();
      }
    }
  },
  beforeUnmount() {
    this.invalidatePendingAttempt();
    this.cleanupResources();
  },
  methods: {
    initializeModalSelection() {
      this.cleanupResources();
      this.forceResetFsm();
      const targetTier =
        this.initialTier && PAID_TIERS.includes(this.initialTier)
          ? this.initialTier
          : this.recommendedTier;
      this.selectedTier = PAID_TIERS.includes(targetTier) ? targetTier : "starter";
      this.selectedBillingCycle =
        this.initialBillingCycle === "annual" ? "annual" : "monthly";
    },
    dispatchFsm(event, payload = {}) {
      const res = checkoutMachine.transition(this.fsmState, event, payload);
      if (!res.ok) {
        logger.debug("Ignored checkout FSM transition", {
          action: "paddle.checkout.fsm_ignored",
          from: this.fsmState,
          event,
          reason: res.reason
        });
        return false;
      }
      this.fsmState = res.state;
      return true;
    },
    invalidatePendingAttempt() {
      this.checkoutAttemptSeq += 1;
    },
    forceResetFsm() {
      this.invalidatePendingAttempt();
      this.fsmState = checkoutMachine.initial;
      this.activeIdempotencyKey = null;
      this.activeIdempotencyTarget = null;
      this.activeTransactionId = null;
      this.fallbackCheckoutUrl = "";
      this.errorMessage = "";
      this.reconcileBaseline = null;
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
    selectPlan(tierKey) {
      if (this.isBusy || !PAID_TIERS.includes(tierKey)) return;
      this.selectedTier = tierKey;
      if (this.fsmState === "error") {
        this.dispatchFsm("RESET");
        this.errorMessage = "";
        this.fallbackCheckoutUrl = "";
      }
    },
    onBillingCycleChange() {
      if (this.isBusy) return;
      if (this.fsmState === "error") {
        this.dispatchFsm("RESET");
        this.errorMessage = "";
        this.fallbackCheckoutUrl = "";
      }
    },
    onDialogToggle(val) {
      this.$emit("update:modelValue", val);
    },
    closeModal() {
      this.$emit("update:modelValue", false);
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
    async startCheckout() {
      if (!this.canStartCheckout) return;

      const orgId = this.orgId;
      const tier = this.selectedTier;
      const billingCycle = this.selectedBillingCycle;
      const targetSignature = `${orgId}:${tier}:${billingCycle}`;
      const isRetry = this.fsmState === "error";

      if (!isRetry) {
        startTrace();
      }
      const traceId = getTraceId();
      const idempotencyKey = this.resolveIdempotencyKey(targetSignature);
      const attemptSeq = ++this.checkoutAttemptSeq;
      const isStale = () => attemptSeq !== this.checkoutAttemptSeq || !this.modelValue;
      this.reconcileBaseline = snapshotOrgBillingBaseline(this.effectiveOrg);
      this.errorMessage = "";

      const startEvent = isRetry ? "RETRY" : "START";
      if (!this.dispatchFsm(startEvent, { orgId, tier })) {
        return;
      }

      logger.info("Initiating subscription checkout", {
        action: "paddle.checkout.start",
        orgId,
        tier,
        billingCycle,
        isRetry,
        traceId
      });

      let session;
      try {
        session = await requestCheckoutUrl({
          orgId,
          tier,
          billingCycle,
          idempotencyKey
        });
      } catch (err) {
        if (isStale()) {
          return;
        }
        this.handleCheckoutFailure(
          err?.message || this.$t("paddleCheckoutErrorGeneric"),
          err
        );
        return;
      }

      if (isStale()) {
        return;
      }

      this.fallbackCheckoutUrl = (session && session.checkoutUrl) || "";
      this.activeTransactionId = (session && session.transactionId) || null;
      this.sessionSandbox = Boolean(session && session.sandbox);

      const paddleConfig = resolvePaddleClientConfig({
        clientToken: this.clientToken,
        environment: this.environment,
        session
      });
      const currentLocale =
        (this.$i18n && this.$i18n.locale) || "en-us";
      const customerEmail = (this.user && this.user.email) || undefined;

      const checkoutOptions = buildPaddleCheckoutOptions({
        transactionId: this.activeTransactionId,
        priceId: session && session.priceId,
        orgId,
        userId: this.userId,
        tier,
        billingCycle,
        customerEmail,
        locale: currentLocale,
        traceId
      });

      const canUseOverlay =
        this.overlayFlagEnabled &&
        (!session?.provider || session.provider === "paddle") &&
        Boolean(paddleConfig.token) &&
        Boolean(checkoutOptions);

      if (!canUseOverlay) {
        this.openHostedFallback(orgId, tier, billingCycle);
        return;
      }

      this.cleanupResources();
      this.unsubscribePaddle = subscribePaddleEvents((event) => {
        this.handlePaddleEvent(event);
      });

      try {
        const overlayResult = await openPaddleCheckoutOverlay({
          token: paddleConfig.token,
          environment: paddleConfig.environment,
          checkoutOptions,
          shouldCancel: isStale,
          onBeforeOpen: () => {
            this.dispatchFsm("OVERLAY_OPENED");
          }
        });
        if (isStale() || overlayResult?.mode === "cancelled") {
          this.cleanupResources();
          return;
        }
        if (this.fsmState !== "error") {
          this.$emit("checkout-opened", {
            orgId,
            tier,
            billingCycle,
            mode: "overlay",
            transactionId: this.activeTransactionId,
            sandbox: paddleConfig.isSandbox
          });
        }
      } catch (err) {
        this.cleanupResources();
        if (isStale()) {
          return;
        }
        logger.warn("Paddle overlay unavailable; offering hosted fallback", {
          action: "paddle.checkout.overlay_failed",
          orgId,
          tier,
          hasFallbackUrl: Boolean(this.fallbackCheckoutUrl),
          error: err
        });
        this.handleCheckoutFailure(
          err?.message || this.$t("paddleCheckoutErrorGeneric"),
          err
        );
      }
    },
    openHostedFallback(orgId, tier, billingCycle) {
      if (!this.fallbackCheckoutUrl) {
        this.handleCheckoutFailure(this.$t("paddleNoCheckoutUrlError"));
        return;
      }
      if (typeof window !== "undefined" && typeof window.open === "function") {
        window.open(this.fallbackCheckoutUrl, "_blank", "noopener");
      }
      this.dispatchFsm("REDIRECTED");
      this.$emit("checkout-opened", {
        orgId,
        tier,
        billingCycle,
        mode: "hosted",
        checkoutUrl: this.fallbackCheckoutUrl
      });
      this.checkReconciliation();
    },
    onOpenFallbackLink() {
      if (this.fsmState === "error") {
        this.dispatchFsm("REDIRECTED");
        this.checkReconciliation();
      }
    },
    handlePaddleEvent(event) {
      if (this.fsmState !== "overlay_open") {
        return;
      }
      const eventName = event?.name || "";
      const eventTxId = event?.data?.transaction_id || event?.data?.id || null;
      if (this.activeTransactionId && eventTxId && eventTxId !== this.activeTransactionId) {
        return;
      }

      if (eventName === "checkout.completed") {
        this.cleanupResources();
        if (!this.dispatchFsm("CHECKOUT_COMPLETED")) return;

        this.$emit("checkout-completed", {
          orgId: this.orgId,
          tier: this.selectedTier,
          billingCycle: this.selectedBillingCycle,
          transactionId: eventTxId || this.activeTransactionId
        });

        this.checkReconciliation();
        if (this.fsmState === "reconciling") {
          this.startReconcileTimer();
        }
        return;
      }

      if (eventName === "checkout.closed") {
        this.cleanupResources();
        if (this.dispatchFsm("OVERLAY_CLOSED")) {
          this.$emit("checkout-closed", {
            orgId: this.orgId,
            tier: this.selectedTier,
            billingCycle: this.selectedBillingCycle
          });
        }
        return;
      }

      if (eventName === "checkout.error" || eventName === "checkout.payment.failed") {
        this.cleanupResources();
        const detail =
          event?.error?.detail ||
          event?.data?.error?.detail ||
          this.$t("paddleCheckoutPaymentFailed");
        this.handleCheckoutFailure(detail);
      }
    },
    startReconcileTimer() {
      if (this.reconcileTimer !== null) {
        clearTimeout(this.reconcileTimer);
      }
      const timeoutMs = Number.isFinite(this.reconcileTimeoutMs) && this.reconcileTimeoutMs > 0
        ? this.reconcileTimeoutMs
        : 25000;
      this.reconcileTimer = setTimeout(() => {
        this.reconcileTimer = null;
        if (this.fsmState === "reconciling") {
          this.dispatchFsm("RECONCILE_TIMEOUT");
          logger.warn("Subscription webhook reconciliation timed out", {
            action: "paddle.checkout.reconcile_timeout",
            orgId: this.orgId,
            tier: this.selectedTier
          });
        }
      }, timeoutMs);
    },
    recheckReconciliation() {
      if (this.fsmState === "pending_confirmation") {
        this.dispatchFsm("RETRY_CHECK");
      }
      this.checkReconciliation();
      if (this.fsmState === "reconciling") {
        this.startReconcileTimer();
      }
    },
    checkReconciliation() {
      const target = {
        tier: this.selectedTier,
        billingCycle: this.selectedBillingCycle,
        minSeatLimit: TIER_DEFINITIONS[this.selectedTier]?.seatLimit
      };
      const result = reconcileOrgSubscription(
        this.effectiveOrg,
        target,
        this.reconcileBaseline || {}
      );
      if (!result.reconciled) {
        return false;
      }

      this.cleanupResources();
      if (!this.dispatchFsm("RECONCILED")) {
        return false;
      }

      logger.info("Subscription state reconciled after checkout", {
        action: "paddle.checkout.reconciled",
        orgId: this.orgId,
        tier: this.selectedTier,
        billingCycle: this.selectedBillingCycle,
        reason: result.reason
      });

      this.$emit("subscription-reconciled", {
        orgId: this.orgId,
        tier: this.selectedTier,
        billingCycle: this.selectedBillingCycle,
        reason: result.reason
      });

      if (this.$q && typeof this.$q.notify === "function") {
        this.$q.notify({
          type: "positive",
          message: this.$t("paddleUpgradeSuccessToast", {
            tier: this.selectedPlan ? this.selectedPlan.title : this.currentTierTitle
          })
        });
      }

      return true;
    },
    handleCheckoutFailure(message, err = null) {
      this.errorMessage = message || this.$t("paddleCheckoutErrorGeneric");
      this.dispatchFsm("FAIL");
      logger.error(
        "Checkout overlay failed",
        {
          action: "paddle.checkout.error",
          orgId: this.orgId,
          tier: this.selectedTier,
          billingCycle: this.selectedBillingCycle
        },
        err
      );
      this.$emit("checkout-error", {
        orgId: this.orgId,
        tier: this.selectedTier,
        billingCycle: this.selectedBillingCycle,
        message: this.errorMessage
      });
    }
  }
};
</script>

<style scoped>
.paddle-checkout-card {
  width: 100%;
  max-width: 920px;
}

.plan-card {
  cursor: pointer;
  border-radius: 8px;
  border: 1px solid #e0e0e0;
  transition: border-color 0.2s ease, background-color 0.2s ease;
}

.plan-card:hover {
  border-color: #90caf9;
  background-color: #fafcfe;
}

.plan-card--selected {
  border: 2px solid var(--q-primary);
  background-color: #f0f7ff;
}

.plan-card--disabled {
  pointer-events: none;
  opacity: 0.7;
}

.plan-features {
  list-style-type: disc;
}
</style>
