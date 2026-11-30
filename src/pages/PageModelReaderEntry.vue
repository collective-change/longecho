<template>
  <q-page padding class="model-reader-entry-page row items-center justify-center">
    <div class="col-12 col-sm-8 col-md-5">
      <!-- Opening / Verifying State -->
      <q-card v-if="loading" flat bordered class="q-pa-xl text-center" data-testid="model-reader-loading">
        <q-spinner-dots size="48px" color="primary" />
        <div class="text-h6 text-weight-bold text-grey-9 q-mt-md">
          {{ $t("modelReaderOpeningTitle") }}
        </div>
        <div class="text-body2 text-grey-7 q-mt-xs">
          {{ $t("modelReaderOpeningDesc") }}
        </div>
      </q-card>

      <!-- Refusal / Error State -->
      <q-card v-else-if="errorReason" flat bordered class="q-pa-xl text-center" data-testid="model-reader-error">
        <q-icon :name="errorIcon" size="56px" :color="errorColor" class="q-mb-md" />
        <div class="text-h5 text-weight-bold text-grey-9 q-mb-sm">
          {{ errorTitle }}
        </div>
        <div class="text-body1 text-grey-7 q-mb-md">
          {{ errorDescription }}
        </div>
        <div v-if="errorMessage" class="text-caption text-grey-6 q-mb-lg">
          {{ errorMessage }}
        </div>
        <q-btn
          unelevated
          no-caps
          color="primary"
          icon="login"
          :label="$t('decisionShareSignInInstead')"
          to="/auth"
        />
      </q-card>
    </div>
  </q-page>
</template>

<script>
import { LocalStorage } from "quasar";
import { signInWithCustomToken } from "firebase/auth";
import { httpsCallable } from "firebase/functions";
import { firebaseAuth, firebaseFunctions } from "@/boot/firebase";

function extractReaderErrorReason(err) {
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
  return "invalid_token";
}

export default {
  name: "PageModelReaderEntry",
  data() {
    return {
      loading: true,
      errorReason: null,
      errorMessage: ""
    };
  },
  computed: {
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
      if (this.errorReason === "revoked") return this.$t("modelReaderRevokedTitle");
      if (this.errorReason === "expired") return this.$t("modelReaderExpiredTitle");
      return this.$t("modelReaderInvalidTitle");
    },
    errorDescription() {
      if (this.errorReason === "revoked") return this.$t("modelReaderRevokedDesc");
      if (this.errorReason === "expired") return this.$t("modelReaderExpiredDesc");
      return this.$t("modelReaderInvalidDesc");
    }
  },
  async mounted() {
    await this.redeemLink();
  },
  methods: {
    async redeemLink() {
      this.loading = true;
      this.errorReason = null;
      this.errorMessage = "";
      const token = this.$route?.query?.token;
      if (!token || typeof token !== "string") {
        this.loading = false;
        this.errorReason = "invalid_token";
        return;
      }

      try {
        const redeem = httpsCallable(firebaseFunctions, "redeemModelReaderLink");
        const res = await redeem({ token });
        const data = res?.data;
        if (!data || !data.customToken || !data.modelId) {
          this.errorReason = "invalid_token";
          this.loading = false;
          return;
        }

        await signInWithCustomToken(firebaseAuth, data.customToken);
        LocalStorage.set("loggedIn", true);

        await this.$router.replace({
          name: "model",
          params: {
            orgNameSlug: data.orgNameSlug || "model",
            orgId: data.orgId || data.modelId,
            modelId: data.modelId
          }
        });
      } catch (err) {
        this.errorReason = extractReaderErrorReason(err);
        this.errorMessage = typeof err?.message === "string" ? err.message : "";
        this.loading = false;
      }
    }
  }
};
</script>

<style scoped>
.model-reader-entry-page {
  min-height: calc(100vh - 80px);
  background: #f5f7fa;
}
</style>
