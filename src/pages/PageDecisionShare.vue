<template>
  <q-page padding class="decision-share-page">
    <div class="decision-share-container">
      <!-- Loading State -->
      <div v-if="loading" class="text-center q-pa-xl" data-testid="decision-share-loading">
        <q-spinner-dots size="48px" color="primary" />
        <div class="text-subtitle1 text-grey-8 q-mt-md">
          {{ $t("decisionShareLoading") }}
        </div>
      </div>

      <!-- Refusal / Error State -->
      <div
        v-else-if="errorReason"
        class="bg-white q-pa-xl rounded-borders border-grey text-center"
        data-testid="decision-share-error"
      >
        <q-icon :name="errorIcon" size="56px" :color="errorColor" class="q-mb-md" />
        <h1 class="text-h5 text-weight-bold text-grey-9 q-my-sm">
          {{ errorTitle }}
        </h1>
        <p class="text-body1 text-grey-7 q-mb-md">
          {{ errorDescription }}
        </p>
        <p v-if="errorMessage" class="text-caption text-grey-6 q-mb-lg">
          {{ errorMessage }}
        </p>
        <q-btn
          outline
          no-caps
          color="primary"
          icon="login"
          :label="$t('decisionShareSignInInstead')"
          to="/auth"
        />
      </div>

      <!-- Curated Decision Projection -->
      <div v-else-if="projection" data-testid="decision-share-content">
        <!-- Reader Scope Notice: What You Can See & Ask for More Access -->
        <q-banner
          rounded
          class="bg-blue-1 text-grey-9 q-mb-md border-blue"
          data-testid="reader-scope-banner"
        >
          <template v-slot:avatar>
            <q-icon name="visibility" color="primary" size="28px" />
          </template>
          <div class="row items-center justify-between q-col-gutter-sm">
            <div class="col-12 col-md-8">
              <div class="row items-center q-gutter-xs q-mb-xs">
                <q-badge color="primary" text-color="white" class="q-px-sm q-py-xs">
                  {{ $t("decisionShareBadge") }}
                </q-badge>
                <span class="text-caption text-grey-7">
                  {{ expiryLabel }}
                </span>
              </div>
              <div class="text-subtitle2 text-weight-bold text-grey-9">
                {{ $t("decisionShareScopeTitle") }}
              </div>
              <div class="text-body2 text-grey-8">
                {{ $t("decisionShareScopeDesc") }}
              </div>
            </div>
            <div class="col-12 col-md-4 text-right">
              <q-btn
                unelevated
                no-caps
                color="primary"
                icon="mail_outline"
                :label="$t('askForMoreAccessBtn')"
                data-testid="ask-more-access-btn"
                @click="openRequestAccessDialog"
              />
            </div>
          </div>
        </q-banner>

        <!-- Decision Summary Header -->
        <div class="bg-white q-pa-lg rounded-borders border-grey q-mb-lg">
          <div
            v-if="projection.orgName"
            class="text-caption text-grey-7 text-uppercase text-weight-bold letter-spacing"
          >
            {{ projection.orgName }}
          </div>
          <h1 class="text-h4 text-weight-bolder text-grey-9 q-my-xs" data-testid="decision-share-title">
            {{ projection.title }}
          </h1>

          <div class="row q-col-gutter-md q-mt-md">
            <div class="col-6 col-sm-4">
              <q-card flat class="bg-green-1 text-positive q-pa-md text-center rounded-borders">
                <div class="text-h5 text-weight-bolder" data-testid="decision-share-actions-count">
                  {{ projection.actions.length }}
                </div>
                <div class="text-caption text-grey-8">
                  {{ $t("decisionShareActionsRanked") }}
                </div>
              </q-card>
            </div>
            <div class="col-6 col-sm-4">
              <q-card flat class="bg-blue-1 text-primary q-pa-md text-center rounded-borders">
                <div class="text-h5 text-weight-bolder" data-testid="decision-share-top-leverage">
                  {{ topLeverageFormatted }}
                </div>
                <div class="text-caption text-grey-8">
                  {{ $t("decisionShareTopLeverage") }}
                </div>
              </q-card>
            </div>
          </div>
        </div>

        <!-- Ranked Actions Table (title + leverage only) -->
        <div class="bg-white q-pa-md rounded-borders border-grey q-mb-lg">
          <div class="row items-center justify-between q-mb-sm">
            <div class="text-subtitle1 text-weight-bold text-grey-9 row items-center">
              <q-icon name="trending_up" color="primary" class="q-mr-xs" size="20px" />
              {{ $t("dossierActionsRankTitle") }}
            </div>
            <span class="text-caption text-grey-7">{{ $t("rankedByLeverageDesc") }}</span>
          </div>

          <q-table
            v-if="rankedRows.length > 0"
            flat
            dense
            :rows="rankedRows"
            :columns="actionColumns"
            row-key="id"
            :pagination="{ rowsPerPage: 20 }"
            data-testid="decision-share-actions-table"
          >
            <template v-slot:body-cell-actionLeverage="props">
              <q-td :props="props">
                <q-chip dense color="blue-1" text-color="primary" class="text-weight-bold">
                  {{ formatNumber(props.value, 2) }}
                </q-chip>
              </q-td>
            </template>
          </q-table>

          <div v-else class="text-body2 text-grey-6 q-pa-md text-center">
            {{ $t("decisionShareEmptyActions") }}
          </div>
        </div>

        <!-- Bottom Request More Access Card -->
        <div class="bg-white q-pa-md rounded-borders border-grey">
          <div class="row items-center justify-between q-col-gutter-md">
            <div class="col-12 col-sm-8">
              <div class="text-subtitle1 text-weight-bold text-grey-9">
                {{ $t("decisionShareMoreAccessTitle") }}
              </div>
              <div class="text-body2 text-grey-7">
                {{ $t("decisionShareMoreAccessDesc") }}
              </div>
            </div>
            <div class="col-12 col-sm-4 text-right q-gutter-sm">
              <q-btn
                unelevated
                no-caps
                color="primary"
                icon="mail_outline"
                :label="$t('askForMoreAccessBtn')"
                @click="openRequestAccessDialog"
              />
              <q-btn
                flat
                no-caps
                color="grey-8"
                :label="$t('decisionShareSignInInstead')"
                to="/auth"
              />
            </div>
          </div>
        </div>
      </div>

      <!-- Request More Access Dialog -->
      <q-dialog v-model="showRequestDialog">
        <q-card style="min-width: 340px; max-width: 480px; width: 100%;">
          <q-card-section class="row items-center justify-between">
            <div class="text-h6">{{ $t("requestAccessDialogTitle") }}</div>
            <q-btn icon="close" flat round dense v-close-popup />
          </q-card-section>

          <q-separator />

          <q-card-section v-if="requestSent" class="text-center q-pa-lg" data-testid="request-access-success">
            <q-icon name="check_circle" color="positive" size="48px" class="q-mb-sm" />
            <div class="text-body1 text-grey-9">
              {{ $t("requestAccessSentSuccess") }}
            </div>
          </q-card-section>

          <q-form v-else @submit.prevent="submitAccessRequest">
            <q-card-section class="q-gutter-md">
              <div class="text-body2 text-grey-8">
                {{ $t("requestAccessDialogDesc") }}
              </div>
              <q-input
                v-model="requestEmail"
                :label="$t('requestAccessEmailLabel')"
                type="email"
                filled
                dense
                :rules="[val => !!val && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val.trim()) || $t('invalidViewerEmail')]"
              />
              <q-input
                v-model="requestName"
                :label="$t('requestAccessNameLabel')"
                filled
                dense
              />
              <q-input
                v-model="requestNote"
                :label="$t('requestAccessNoteLabel')"
                type="textarea"
                rows="3"
                filled
                dense
              />
              <div v-if="requestError" class="text-negative text-caption">
                {{ requestError }}
              </div>
            </q-card-section>

            <q-card-actions align="right" class="q-px-md q-pb-md">
              <q-btn flat no-caps :label="$t('Cancel')" v-close-popup />
              <q-btn
                type="submit"
                unelevated
                no-caps
                color="primary"
                :loading="submittingRequest"
                :label="$t('requestAccessSubmitBtn')"
              />
            </q-card-actions>
          </q-form>
        </q-card>
      </q-dialog>
    </div>
  </q-page>
</template>

<script>
import { httpsCallable } from "firebase/functions";
import { firebaseFunctions } from "@/boot/firebase";

function extractRefusalReason(err) {
  const detailsReason = err?.details?.reason;
  if (typeof detailsReason === "string" && detailsReason) {
    return detailsReason;
  }
  const msg = String(err?.message || "").toLowerCase();
  if (msg.includes("revoked")) return "revoked";
  if (msg.includes("expired")) return "expired";
  if (err?.code === "functions/permission-denied" || err?.code === "permission-denied") {
    return "revoked";
  }
  if (err?.code === "functions/failed-precondition" || err?.code === "failed-precondition") {
    return "expired";
  }
  return "not_found";
}

export default {
  name: "PageDecisionShare",
  data() {
    return {
      loading: true,
      projection: null,
      errorReason: null,
      errorMessage: "",
      showRequestDialog: false,
      requestEmail: "",
      requestName: "",
      requestNote: "",
      submittingRequest: false,
      requestSent: false,
      requestError: ""
    };
  },
  computed: {
    token() {
      return this.$route?.params?.token || "";
    },
    rankedRows() {
      const actions = Array.isArray(this.projection?.actions) ? this.projection.actions : [];
      return actions.map((a, idx) => ({
        rank: idx + 1,
        id: a.id || String(idx),
        title: a.title,
        actionLeverage: a.actionLeverage
      }));
    },
    actionColumns() {
      return [
        { name: "rank", label: this.$t("decisionShareRankCol"), field: "rank", align: "center" },
        { name: "title", label: this.$t("decisionShareActionCol"), field: "title", align: "left", sortable: true },
        {
          name: "actionLeverage",
          label: this.$t("decisionShareLeverageCol"),
          field: "actionLeverage",
          align: "center",
          sortable: true
        }
      ];
    },
    topLeverageFormatted() {
      if (this.projection?.topLeverage === null || this.projection?.topLeverage === undefined) {
        return "-";
      }
      return this.formatNumber(this.projection.topLeverage, 2);
    },
    expiryLabel() {
      if (!this.projection?.expiresAt) {
        return this.$t("decisionShareNoExpiry");
      }
      const d = new Date(this.projection.expiresAt);
      if (Number.isNaN(d.getTime())) {
        return this.$t("decisionShareNoExpiry");
      }
      const formatted = d.toLocaleDateString(this.$i18n ? this.$i18n.locale : "en-US", {
        year: "numeric",
        month: "short",
        day: "numeric"
      });
      return this.$t("decisionShareExpiresOn", { date: formatted });
    },
    errorIcon() {
      if (this.errorReason === "revoked") return "block";
      if (this.errorReason === "expired") return "schedule";
      return "link_off";
    },
    errorColor() {
      if (this.errorReason === "revoked") return "negative";
      if (this.errorReason === "expired") return "warning";
      return "grey-6";
    },
    errorTitle() {
      if (this.errorReason === "revoked") return this.$t("decisionShareRevokedTitle");
      if (this.errorReason === "expired") return this.$t("decisionShareExpiredTitle");
      return this.$t("decisionShareNotFoundTitle");
    },
    errorDescription() {
      if (this.errorReason === "revoked") return this.$t("decisionShareRevokedDesc");
      if (this.errorReason === "expired") return this.$t("decisionShareExpiredDesc");
      return this.$t("decisionShareNotFoundDesc");
    }
  },
  async mounted() {
    await this.loadDecisionShare();
  },
  watch: {
    token() {
      this.loadDecisionShare();
    }
  },
  methods: {
    formatNumber(val, decimals = 2) {
      if (typeof val !== "number" || !Number.isFinite(val)) return "-";
      return val.toLocaleString(undefined, {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals
      });
    },
    async loadDecisionShare() {
      this.loading = true;
      this.errorReason = null;
      this.errorMessage = "";
      this.projection = null;
      try {
        const fn = httpsCallable(firebaseFunctions, "getDecisionShare");
        const res = await fn({ token: this.token });
        this.projection = res?.data || null;
        if (!this.projection) {
          this.errorReason = "not_found";
        }
      } catch (err) {
        this.errorReason = extractRefusalReason(err);
        this.errorMessage = typeof err?.message === "string" ? err.message : "";
      } finally {
        this.loading = false;
      }
    },
    openRequestAccessDialog() {
      this.requestSent = false;
      this.requestError = "";
      this.showRequestDialog = true;
    },
    async submitAccessRequest() {
      this.requestError = "";
      const email = String(this.requestEmail || "").trim().toLowerCase();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        this.requestError = this.$t("invalidViewerEmail");
        return;
      }
      this.submittingRequest = true;
      try {
        const fn = httpsCallable(firebaseFunctions, "requestMoreAccess");
        await fn({
          token: this.token,
          requesterEmail: email,
          requesterName: String(this.requestName || "").trim(),
          note: String(this.requestNote || "").trim()
        });
        this.requestSent = true;
      } catch (err) {
        this.requestError = err?.message || this.$t("requestAccessError");
      } finally {
        this.submittingRequest = false;
      }
    }
  }
};
</script>

<style scoped>
.decision-share-page {
  background: #f5f7fa;
  min-height: calc(100vh - 50px);
}
.decision-share-container {
  max-width: 920px;
  margin: 0 auto;
}
.border-grey {
  border: 1px solid #e0e6ed;
}
.border-blue {
  border: 1px solid #bbdefb;
}
.letter-spacing {
  letter-spacing: 0.06em;
}
</style>
