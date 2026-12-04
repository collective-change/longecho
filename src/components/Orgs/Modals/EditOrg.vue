<template>
  <q-card class="edit-org-card">
    <modal-header>{{ $t("Edit organization") }}</modal-header>
    <q-form @submit.prevent="submitForm">
      <q-card-section class="q-gutter-sm">
        <modal-org-name v-model:name="orgToSubmit.name" ref="modalOrgName" />
        <q-input
          v-model="orgToSubmit.goal"
          label="Goal"
          :rules="[val => !!val || 'Field is required']"
          clearable
        />
        <modal-org-currency v-model:currency="orgToSubmit.currency" ref="modalOrgCurrency" />

        <q-separator class="q-my-sm" />

        <!-- Auto-Reload Credits Preference -->
        <div class="q-pt-xs" data-testid="edit-org-auto-reload-section">
          <div class="row items-center justify-between no-wrap">
            <div class="q-pr-sm">
              <div class="text-body2 text-weight-medium">
                {{ $t("creditAutoReloadLabel") }}
              </div>
              <div class="text-caption text-grey-7">
                {{
                  $t("creditAutoReloadHint", {
                    amount: `$${autoReloadPackageUsd}`,
                    threshold: autoReloadThresholdCredits
                  })
                }}
              </div>
            </div>
            <q-toggle
              v-model="autoReloadEnabled"
              color="primary"
              dense
              :aria-label="$t('creditAutoReloadLabel')"
              data-testid="edit-org-auto-reload-toggle"
            />
          </div>

          <q-select
            v-if="autoReloadEnabled"
            v-model="autoReloadPackageUsd"
            :options="packageOptions"
            :label="$t('creditAutoReloadPackageLabel')"
            emit-value
            map-options
            outlined
            dense
            class="q-mt-sm"
            data-testid="edit-org-auto-reload-package"
          />
        </div>
      </q-card-section>
      <modal-buttons />
    </q-form>
  </q-card>
</template>

<script>
import { pickActions } from "@/store/pinia-helpers";
import { useOrgsStore } from "@/store/store-orgs";
import mixinAddEditOrg from "@/mixins/mixin-add-edit-org";
import {
  CREDIT_TOPUP_PACKAGES,
  DEFAULT_AUTO_RELOAD_PACKAGE_USD,
  DEFAULT_AUTO_RELOAD_THRESHOLD_CREDITS,
  buildAutoReloadOrgUpdate,
  extractAutoReloadPreference
} from "@/utils/creditWallet";

export default {
  name: "EditOrg",
  mixins: [mixinAddEditOrg],
  props: ["org", "id"],
  data() {
    return {
      orgToSubmit: {
        name: "",
        goal: "",
        currency: ""
      },
      autoReloadEnabled: false,
      autoReloadPackageUsd: DEFAULT_AUTO_RELOAD_PACKAGE_USD,
      autoReloadThresholdCredits: DEFAULT_AUTO_RELOAD_THRESHOLD_CREDITS
    };
  },
  computed: {
    packageOptions() {
      return CREDIT_TOPUP_PACKAGES.map((pkg) => ({
        label: `$${pkg.amountUsd} (${pkg.credits} ${this.$t("orgMenuCreditsUnit")})`,
        value: pkg.amountUsd
      }));
    }
  },
  methods: {
    ...pickActions(useOrgsStore, ["updateOrg"]),
    submitOrg() {
      const autoReloadPatch = buildAutoReloadOrgUpdate({
        enabled: this.autoReloadEnabled,
        packageUsd: this.autoReloadPackageUsd,
        thresholdCredits: this.autoReloadThresholdCredits
      });
      this.updateOrg({
        id: this.id,
        updates: {
          name: this.orgToSubmit.name,
          goal: this.orgToSubmit.goal,
          currency: this.orgToSubmit.currency,
          ...autoReloadPatch
        }
      });
      this.$emit("close");
    }
  },
  mounted() {
    const src = this.org || {};
    this.orgToSubmit = {
      name: src.name || "",
      goal: src.goal || "",
      currency: src.currency || ""
    };
    const pref = extractAutoReloadPreference(src);
    this.autoReloadEnabled = pref.enabled;
    this.autoReloadPackageUsd = pref.packageUsd;
    this.autoReloadThresholdCredits = pref.thresholdCredits;
  }
};
</script>

<style scoped>
.edit-org-card {
  min-width: 340px;
  max-width: 480px;
  width: 92vw;
}
</style>
