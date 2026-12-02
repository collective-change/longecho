<template>
  <q-card>
    <modal-header v-if="modelToSubmit.isOrgMainModel">
      <template v-slot:header>{{ $t("Model settings") }}</template>
    </modal-header>
    <modal-header v-else>
      <template v-slot:header>{{ $t("Model settings") }}</template>
    </modal-header>

    <q-form @submit.prevent="submitModel">
      <q-card-section>
        <q-input
          v-model="modelToSubmit.name"
          :label="$t('Model name')"
          :rules="[val => !!val || $t('Required')]"
          filled
        />
      </q-card-section>
      <div class="row">
        <div class="col">
          <q-card-section>
            <div class="text-h6">{{ $t("Time") }}</div>
            <div class="text-body2 text-grey-8 q-mb-sm">{{ $t("timeIntro") }}</div>
            <!-- <q-select
          v-model="modelToSubmit.simulationParams.timeStepType"
          :options="timeStepTypeOptions"
          label="Time step type"
          emit-value
          map-options
          :rules="[val => !!val || $t('Required')]"
          filled
            />-->

            <div class="row">
              <q-input
                v-model.number="modelToSubmit.simulationParams.timeStepNumber"
                :label="$t('Calculate every')"
                :rules="[
                  val => val > 0 || $t('Enter a number greater than 0')
                ]"
                filled
              />
              <q-select
                v-model="modelToSubmit.simulationParams.timeStepUnit"
                :options="timeUnitOptions"
                :label="$t('Time unit')"
                style="min-width: 140px"
                :option-label="(opt) => $t(opt.label)"
                emit-value
                map-options
                :rules="[val => !!val || $t('Required')]"
                filled
              />
            </div>
            <q-input
              v-model.number="modelToSubmit.simulationParams.numTimeSteps"
              :label="$t('Number of steps')"
              :rules="[
                val =>
                  (val == parseInt(val) && val > 0) ||
                  $t('Enter a whole number greater than 0')
              ]"
              filled
            />
            <q-input
              v-model.number="modelToSubmit.simulationParams.timeStepGrowthRate"
              :label="$t('Step growth (advanced)')"
              :hint="$t('stepGrowthHint')"
              filled
            />
            <div class="row">
              <q-input
                v-model.number="modelToSubmit.simulationParams.finalTimeNumber"
                :label="$t('Looks ahead to')"
                :suffix="modelToSubmit.simulationParams.finalTimeUnit"
                readonly
              />
              <!--<q-select
                v-model="modelToSubmit.simulationParams.finalTimeUnit"
                :options="timeUnitOptions"
                label="units"
                emit-value
                map-options
                readonly
              />-->
            </div>

            <template v-if="runwayGuardEnabled">
              <q-separator class="q-my-md" />
              <div class="text-subtitle2 text-weight-bold text-primary row items-center q-mb-xs">
                <q-icon name="shield" class="q-mr-xs" size="18px" />
                {{ $t("runwayInvariantSectionTitle") }}
              </div>
              <div class="text-caption text-grey-8 q-mb-sm">
                {{ $t("runwayInvariantHelp") }}
              </div>
              <div class="row q-col-gutter-sm">
                <div class="col-12 col-sm-7">
                  <q-input
                    v-model.number="modelToSubmit.simulationParams.runwayFloorAmount"
                    :label="$t('runwayFloorAmountLabel')"
                    :hint="$t('runwayFloorAmountHint')"
                    type="number"
                    step="any"
                    clearable
                    dense
                    filled
                    data-testid="runway-floor-amount-input"
                  />
                </div>
                <div class="col-12 col-sm-5">
                  <q-select
                    v-model="modelToSubmit.simulationParams.runwayFloorCurrency"
                    :options="currencyOptions"
                    :label="$t('runwayFloorCurrencyLabel')"
                    dense
                    filled
                    data-testid="runway-floor-currency-select"
                  />
                </div>
              </div>
            </template>
          </q-card-section>
        </div>
        <div class="col" v-if="modelToSubmit.isOrgMainModel">
          <q-card-section>
            <div class="text-h6">{{ $t("Key factors") }}</div>
            <div class="text-body2 text-grey-8 q-mb-sm">{{ $t("keyFactorsIntro") }}</div>
            <q-select
              :label="$t('Hourly cost of work')"
              v-model="modelToSubmit.roleNodes.averageEffortCostPerHour"
              @filter="filterFn"
              @filter-abort="abortFilterFn"
              :options="filteredNodeOptions"
              :rules="[val => !!val || $t('Required')]"
              emit-value
              map-options
              filled
              use-input
              hide-selected
              fill-input
            />
            <q-select
              :label="$t('Work hours an action needs')"
              v-model="modelToSubmit.roleNodes.effort"
              @filter="filterFn"
              @filter-abort="abortFilterFn"
              :options="filteredNodeOptions"
              :rules="[val => !!val || $t('Required')]"
              emit-value
              map-options
              filled
              use-input
              hide-selected
              fill-input
            />
            <q-select
              :label="$t('Money an action needs')"
              v-model="modelToSubmit.roleNodes.spending"
              @filter="filterFn"
              @filter-abort="abortFilterFn"
              :options="filteredNodeOptions"
              :rules="[val => !!val || $t('Required')]"
              emit-value
              map-options
              filled
              use-input
              hide-selected
              fill-input
            />

            <q-select
              :label="$t('Cost to the organization (per step)')"
              v-model="modelToSubmit.roleNodes.orgCost"
              @filter="filterFn"
              @filter-abort="abortFilterFn"
              :options="filteredNodeOptions"
              :rules="[val => !!val || $t('Required')]"
              emit-value
              map-options
              filled
              use-input
              hide-selected
              fill-input
            />
            <q-select
              :label="$t('Cost to the world (per step)')"
              v-model="modelToSubmit.roleNodes.worldCost"
              @filter="filterFn"
              @filter-abort="abortFilterFn"
              :options="filteredNodeOptions"
              :rules="[val => !!val || $t('Required')]"
              emit-value
              map-options
              filled
              use-input
              hide-selected
              fill-input
            />
            <q-select
              :label="$t('Benefit to the organization (per step)')"
              v-model="modelToSubmit.roleNodes.orgBenefit"
              @filter="filterFn"
              @filter-abort="abortFilterFn"
              :options="filteredNodeOptions"
              :rules="[val => !!val || $t('Required')]"
              emit-value
              map-options
              filled
              use-input
              hide-selected
              fill-input
            />
            <q-select
              :label="$t('Benefit to the world (per step)')"
              v-model="modelToSubmit.roleNodes.worldBenefit"
              @filter="filterFn"
              @filter-abort="abortFilterFn"
              :options="filteredNodeOptions"
              :rules="[val => !!val || $t('Required')]"
              emit-value
              map-options
              filled
              use-input
              hide-selected
              fill-input
            />
            <div class="text-subtitle2 q-mt-md">{{ $t("Weight of the world's benefit") }}</div>
            <div class="text-caption text-grey-8">{{ $t("weightHint") }}</div>
            <q-slider
              v-model.number="
                modelToSubmit.simulationParams.worldToOrgWeightingRatio
              "
              :min="0"
              :max="1"
              :step="0.01"
              color="primary"
            />
            <div style="position: relative" class="q-mb-lg">
              <q-badge color="primary" class="q-mb-sm absolute-center">
                {{ $t("Organization") }}
                {{ modelToSubmit.simulationParams.orgWeightingFactor }} :
                {{ modelToSubmit.simulationParams.worldWeightingFactor }}
                {{ $t("World") }}
              </q-badge>
            </div>
            <!--
            <q-select
              label="Combined benefit for interval (before subtracting costs and investments)"
              v-model="modelToSubmit.roleNodes.combinedBenefit"
              @filter="filterFn"
              @filter-abort="abortFilterFn"
              :options="filteredNodeOptions"
              :rules="[val => !!val || $t('Required')]"
              emit-value
              map-options
              filled
              use-input
              hide-selected
              fill-input
            />
            <q-select
              label="Combined cost for interval"
              v-model="modelToSubmit.roleNodes.combinedCost"
              @filter="filterFn"
              @filter-abort="abortFilterFn"
              :options="filteredNodeOptions"
              :rules="[val => !!val || $t('Required')]"
              emit-value
              map-options
              filled
              use-input
              hide-selected
              fill-input
            />-->
          </q-card-section>
        </div>
      </div>

      <q-separator />

      <q-card-section>
        <div class="row items-center justify-between q-mb-xs">
          <div class="text-h6 row items-center">
            <q-icon name="visibility" color="primary" class="q-mr-xs" size="22px" />
            {{ $t("stakeholderViewersTitle") }}
          </div>
          <q-badge color="blue-1" text-color="primary" class="q-px-sm q-py-xs text-caption">
            {{ $t("freeStakeholderViewersNotice") }}
          </q-badge>
        </div>
        <div class="text-body2 text-grey-8 q-mb-md">
          {{ $t("stakeholderViewersHelp") }}
        </div>

        <div class="row q-col-gutter-sm items-start q-mb-md">
          <div class="col">
            <q-input
              v-model="newViewerEmail"
              :label="$t('viewerEmailLabel')"
              placeholder="stakeholder@example.com"
              type="email"
              dense
              filled
              :error="!!viewerEmailError"
              :error-message="viewerEmailError"
              @keydown.enter.prevent="addViewer"
            />
          </div>
          <div class="col-auto">
            <q-btn
              no-caps
              unelevated
              color="primary"
              icon="person_add"
              :label="$t('addViewerBtn')"
              @click="addViewer"
            />
          </div>
        </div>

        <div v-if="viewerEmails.length" class="q-gutter-xs q-mb-sm">
          <div
            v-for="email in viewerEmails"
            :key="email"
            class="row items-center inline-block q-mr-xs q-mb-xs"
          >
            <q-chip
              removable
              @remove="removeViewer(email)"
              color="grey-2"
              text-color="grey-9"
              icon="visibility"
            >
              {{ email }}
            </q-chip>
            <q-btn
              flat
              dense
              no-caps
              size="sm"
              color="primary"
              icon="mail_outline"
              :label="$t('sendModelLinkBtn')"
              :loading="sendingViewerLinkEmail === email"
              data-testid="send-model-link-btn"
              @click="sendViewerModelLink(email)"
            />
          </div>
        </div>
        <div v-else class="text-caption text-grey-6 italic q-mb-xs">
          {{ $t("noViewersConfigured") }}
        </div>
        <div class="text-caption text-grey-7">
          {{ $t("stakeholderViewersRevokeHint") }}
        </div>
      </q-card-section>

      <q-separator />

      <q-card-section>
        <div class="row items-center justify-between q-mb-xs">
          <div class="text-h6 row items-center">
            <q-icon name="link" color="primary" class="q-mr-xs" size="22px" />
            {{ $t("decisionLinksTitle") }}
          </div>
        </div>
        <div class="text-body2 text-grey-8 q-mb-md">
          {{ $t("decisionLinksHelp") }}
        </div>

        <div class="row q-col-gutter-sm items-start q-mb-md">
          <div class="col-12 col-sm">
            <q-input
              v-model="newDecisionLinkLabel"
              :label="$t('decisionLinkLabelInput')"
              :placeholder="$t('decisionLinkLabelPlaceholder')"
              dense
              filled
            />
          </div>
          <div class="col-12 col-sm-auto" style="min-width: 150px;">
            <q-select
              v-model="newDecisionLinkExpiryDays"
              :options="decisionLinkExpiryOptions"
              :label="$t('decisionLinkExpiryLabel')"
              :option-label="(opt) => $t(opt.label)"
              emit-value
              map-options
              dense
              filled
            />
          </div>
          <div class="col-12 col-sm-auto">
            <q-btn
              no-caps
              unelevated
              color="primary"
              icon="add_link"
              :label="$t('createDecisionLinkBtn')"
              :loading="creatingDecisionLink"
              data-testid="create-decision-link-btn"
              @click="createDecisionLink"
            />
          </div>
        </div>

        <q-banner
          v-if="newlyCreatedDecisionLink"
          rounded
          dense
          class="bg-green-1 text-grey-9 q-mb-md"
          data-testid="created-decision-link-banner"
        >
          <div class="text-caption text-weight-bold q-mb-xs">
            {{ $t("decisionLinkCreatedNotice") }}
          </div>
          <div class="row items-center q-gutter-sm">
            <code class="col ellipsis text-caption">{{ newlyCreatedDecisionLink.url }}</code>
            <q-btn
              unelevated
              dense
              no-caps
              size="sm"
              color="primary"
              icon="content_copy"
              :label="$t('copyLinkBtn')"
              @click="copyDecisionLink(newlyCreatedDecisionLink.url)"
            />
          </div>
        </q-banner>

        <div v-if="decisionShares.length" class="q-gutter-xs">
          <q-item
            v-for="share in decisionShares"
            :key="share.shareId"
            dense
            class="bg-grey-1 rounded-borders"
          >
            <q-item-section>
              <q-item-label class="text-body2 text-weight-medium">
                {{ share.label || $t("decisionShareBadge") }}
                <q-badge
                  class="q-ml-xs"
                  :color="share.revoked ? 'negative' : share.isExpired ? 'warning' : 'positive'"
                >
                  {{
                    share.revoked
                      ? $t("decisionLinkStatusRevoked")
                      : share.isExpired
                        ? $t("decisionLinkStatusExpired")
                        : $t("decisionLinkStatusActive")
                  }}
                </q-badge>
              </q-item-label>
              <q-item-label caption>
                {{
                  share.expiresAt
                    ? $t("decisionShareExpiresOn", { date: share.expiresAt.slice(0, 10) })
                    : $t("decisionShareNoExpiry")
                }}
              </q-item-label>
            </q-item-section>
            <q-item-section side>
              <q-btn
                v-if="!share.revoked"
                flat
                dense
                no-caps
                size="sm"
                color="negative"
                icon="block"
                :label="$t('revokeDecisionLinkBtn')"
                :loading="revokingShareId === share.shareId"
                data-testid="revoke-decision-link-btn"
                @click="revokeDecisionLink(share.shareId)"
              />
            </q-item-section>
          </q-item>
        </div>
        <div v-else class="text-caption text-grey-6 italic">
          {{ $t("noDecisionLinksYet") }}
        </div>
      </q-card-section>

      <q-separator />

      <q-card-section>
        <div class="row items-center justify-between q-mb-xs">
          <div class="text-h6 row items-center">
            <q-icon name="data_object" color="primary" class="q-mr-xs" size="22px" />
            {{ $t("customVariablesTitle") }}
          </div>
          <q-badge color="primary" class="q-px-sm q-py-xs text-caption">
            {{ customVariablesCount }}
          </q-badge>
        </div>
        <div class="text-body2 text-grey-8 q-mb-md">
          {{ $t("customVariablesHelp") }}
        </div>

        <div v-if="customVariablesList.length" class="q-gutter-xs q-mb-md">
          <q-chip
            v-for="v in customVariablesList"
            :key="v.name"
            color="grey-2"
            text-color="primary"
            icon="data_object"
            dense
          >
            <span class="text-weight-bold q-mr-xs">{{ v.name }}</span>
            <span class="text-grey-8">= {{ v.value }}{{ v.unit ? ' ' + v.unit : '' }}</span>
          </q-chip>
        </div>
        <div v-else class="text-caption text-grey-6 italic q-mb-md">
          {{ $t("noCustomVariables") }}
        </div>

        <q-btn
          no-caps
          outline
          color="primary"
          icon="tune"
          :label="$t('customVariablesTitle')"
          @click="showCustomVariablesModal = true"
        />
      </q-card-section>

      <template v-if="customUnitConversionsEnabled">
        <q-separator />

        <q-card-section data-testid="custom-unit-conversions-section">
          <div class="row items-center justify-between q-mb-xs">
            <div class="text-h6 row items-center">
              <q-icon name="straighten" color="primary" class="q-mr-xs" size="22px" />
              {{ $t("customUnitConversionsTitle") }}
            </div>
            <q-badge color="primary" class="q-px-sm q-py-xs text-caption" data-testid="custom-unit-conversions-count">
              {{ customUnitConversionsCount }}
            </q-badge>
          </div>
          <div class="text-body2 text-grey-8 q-mb-md">
            {{ $t("customUnitConversionsHelp") }}
          </div>

          <div v-if="customUnitConversionsList.length" class="q-gutter-xs q-mb-md">
            <q-chip
              v-for="c in customUnitConversionsList"
              :key="c.fromUnit"
              color="grey-2"
              text-color="primary"
              icon="straighten"
              dense
            >
              <span class="text-weight-bold q-mr-xs">1 {{ c.fromUnit }}</span>
              <span class="text-grey-8">= {{ c.ratio }} {{ c.toUnit }}</span>
            </q-chip>
          </div>
          <div v-else class="text-caption text-grey-6 italic q-mb-md">
            {{ $t("noCustomUnitConversions") }}
          </div>

          <q-btn
            no-caps
            outline
            color="primary"
            icon="straighten"
            :label="$t('conversionManageBtn')"
            data-testid="manage-unit-conversions-btn"
            @click="showCustomUnitConversionsModal = true"
          />
        </q-card-section>
      </template>

      <modal-buttons />
    </q-form>

    <custom-variables-modal
      v-model="showCustomVariablesModal"
      :model="currentModel"
    />
    <custom-unit-conversions-modal
      v-if="customUnitConversionsEnabled"
      v-model="showCustomUnitConversionsModal"
      :model="currentModel"
    />
  </q-card>
</template>

<script>
import { pickState, pickActions } from "@/store/pinia-helpers";
import { useOrgsStore } from "@/store/store-orgs";
import { useModelStore } from "@/store/store-model";
import { useAdHocDocsStore } from "@/store/store-adHocDocs";
import { getOrderedCurrencies } from "@/components/Orgs/Modals/Shared/ModalOrgCurrency.vue";
import { httpsCallable } from "firebase/functions";
import { firebaseFunctions } from "@/boot/firebase";
import ModalHeader from "@/components/Shared/ModalComponents/ModalHeader.vue";
import ModalButtons from "@/components/Shared/ModalComponents/ModalButtons.vue";
import ModalOrgName from "@/components/Orgs/Modals/Shared/ModalOrgName.vue";
import CustomVariablesModal from "@/components/Model/Modals/CustomVariablesModal.vue";
import CustomUnitConversionsModal from "@/components/Model/Modals/CustomUnitConversionsModal.vue";
import { isFeatureEnabled } from "@/utils/featureFlags";
import { normalizeCustomUnitConversions } from "@/utils/customUnitConversions";
//import { parse } from "mathjs";

export default {
  data() {
    return {
      showCustomVariablesModal: false,
      showCustomUnitConversionsModal: false,
      modelToSubmit: {
        name: "",
        simulationParams: {},
        roleNodes: {},
        viewers: { users: [], emails: [] },
      },
      newViewerEmail: "",
      viewerEmailError: "",
      sendingViewerLinkEmail: null,
      newDecisionLinkLabel: "",
      newDecisionLinkExpiryDays: 7,
      decisionLinkExpiryOptions: [
        { label: "decisionLinkExpiry1d", value: 1 },
        { label: "decisionLinkExpiry7d", value: 7 },
        { label: "decisionLinkExpiry30d", value: 30 },
        { label: "decisionLinkExpiry90d", value: 90 },
        { label: "decisionLinkExpiryNone", value: null }
      ],
      creatingDecisionLink: false,
      newlyCreatedDecisionLink: null,
      decisionShares: [],
      revokingShareId: null,
      timeUnitOptions: [
        { label: "seconds", value: "seconds" },
        { label: "minutes", value: "minutes" },
        { label: "hours", value: "hours" },
        { label: "days", value: "days" },
        { label: "weeks", value: "weeks" },
        { label: "months", value: "months" },
        { label: "years", value: "years" },
        { label: "decades", value: "decades" },
        { label: "centuries", value: "centuries" },
        { label: "millennia", value: "millennia" },
      ],
      filteredNodeOptions: [],
    };
  },
  components: {
    "modal-header": ModalHeader,
    "modal-buttons": ModalButtons,
    "modal-org-name": ModalOrgName,
    "custom-variables-modal": CustomVariablesModal,
    "custom-unit-conversions-modal": CustomUnitConversionsModal,
  },
  computed: {
    ...pickState(useOrgsStore, ["currentOrg"]),
    ...pickState(useModelStore, ["currentModel", "nodes"]),
    ...pickState(useAdHocDocsStore, ["exchangeRates"]),
    currencyOptions() {
      return getOrderedCurrencies(this.exchangeRates?.rates);
    },
    runwayGuardEnabled() {
      return isFeatureEnabled(
        "runwayInvariantGuard",
        { orgId: this.currentOrg?.id || this.currentModel?.orgId },
        true
      );
    },
    customUnitConversionsEnabled() {
      return isFeatureEnabled(
        "customUnitConversions",
        { orgId: this.currentOrg?.id || this.currentModel?.orgId },
        true
      );
    },
    customUnitConversionsList() {
      return normalizeCustomUnitConversions(this.currentModel?.customUnitConversions);
    },
    customUnitConversionsCount() {
      return this.customUnitConversionsList.length;
    },
    customVariablesList() {
      const vars = this.currentModel?.customVariables;
      if (Array.isArray(vars)) return vars;
      if (vars && typeof vars === "object") {
        return Object.entries(vars).map(([name, item]) => ({
          name,
          ...(typeof item === "object" && item !== null ? item : { value: item })
        }));
      }
      return [];
    },
    customVariablesCount() {
      return this.customVariablesList.length;
    },
    computedFinalTime() {
      let finalTime = { number: 0, unit: "months" };
      let simulationParams = this.modelToSubmit.simulationParams;
      if (simulationParams.timeStepGrowthRate == 0) {
        finalTime.number =
          simulationParams.timeStepNumber * simulationParams.numTimeSteps;
        finalTime.unit = simulationParams.timeStepUnit;
      } else {
        let r = 1 + simulationParams.timeStepGrowthRate;
        let N = simulationParams.numTimeSteps;
        finalTime.number =
          simulationParams.timeStepNumber * ((1 - Math.pow(r, N)) / (1 - r));
        finalTime.unit = simulationParams.timeStepUnit;
      }
      return finalTime;
    },
    nodeOptions() {
      return this.nodes.map((node) => {
        return { label: node.name, value: node.id };
      });
    },
    worldToOrgWeightingRatio() {
      return this.modelToSubmit.simulationParams.worldToOrgWeightingRatio;
    },
    viewerEmails() {
      return (this.modelToSubmit.viewers && this.modelToSubmit.viewers.emails) || [];
    },
  },
  methods: {
    ...pickActions(useModelStore, ["updateModel"]),
    addViewer() {
      this.viewerEmailError = "";
      if (!this.newViewerEmail) return;
      const email = this.newViewerEmail.trim().toLowerCase();
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        this.viewerEmailError = this.$t("invalidViewerEmail");
        return;
      }
      if (!this.modelToSubmit.viewers) {
        this.modelToSubmit.viewers = { users: [], emails: [] };
      }
      if (!Array.isArray(this.modelToSubmit.viewers.emails)) {
        this.modelToSubmit.viewers.emails = [];
      }
      if (!Array.isArray(this.modelToSubmit.viewers.users)) {
        this.modelToSubmit.viewers.users = [];
      }
      if (this.modelToSubmit.viewers.emails.includes(email)) {
        this.viewerEmailError = this.$t("alreadyViewer");
        return;
      }
      this.modelToSubmit.viewers.emails.push(email);
      this.newViewerEmail = "";
    },
    removeViewer(email) {
      if (this.modelToSubmit.viewers && Array.isArray(this.modelToSubmit.viewers.emails)) {
        this.modelToSubmit.viewers.emails = this.modelToSubmit.viewers.emails.filter(
          (e) => e !== email
        );
      }
    },
    async sendViewerModelLink(email) {
      if (!this.currentModel?.id || !email) return;
      this.sendingViewerLinkEmail = email;
      try {
        const sendInvite = httpsCallable(firebaseFunctions, "sendModelViewerInvite");
        await sendInvite({
          modelId: this.currentModel.id,
          email,
          locale: this.$i18n ? String(this.$i18n.locale || "en-us") : "en-us"
        });
        if (this.$q && typeof this.$q.notify === "function") {
          this.$q.notify({
            type: "positive",
            message: this.$t("modelLinkSentToast", { email })
          });
        }
      } catch (err) {
        if (this.$q && typeof this.$q.notify === "function") {
          this.$q.notify({
            type: "negative",
            message: err?.message || this.$t("modelLinkSendFailed")
          });
        }
      } finally {
        this.sendingViewerLinkEmail = null;
      }
    },
    async loadDecisionShares() {
      if (!this.currentModel?.id) return;
      try {
        const listFn = httpsCallable(firebaseFunctions, "listDecisionShares");
        const res = await listFn({ modelId: this.currentModel.id });
        this.decisionShares = Array.isArray(res?.data?.shares) ? res.data.shares : [];
      } catch {
        // Non-fatal in offline/unit-test contexts
      }
    },
    async createDecisionLink() {
      if (!this.currentModel?.id) return;
      this.creatingDecisionLink = true;
      try {
        const createFn = httpsCallable(firebaseFunctions, "createDecisionShare");
        const res = await createFn({
          modelId: this.currentModel.id,
          expiresInDays: this.newDecisionLinkExpiryDays,
          label: this.newDecisionLinkLabel.trim() || null
        });
        if (res?.data) {
          this.newlyCreatedDecisionLink = res.data;
          this.decisionShares = [
            {
              shareId: res.data.shareId,
              label: res.data.label || null,
              createdAt: res.data.createdAt,
              expiresAt: res.data.expiresAt,
              revoked: false,
              revokedAt: null,
              isExpired: false
            },
            ...this.decisionShares
          ];
          this.newDecisionLinkLabel = "";
        }
      } catch (err) {
        if (this.$q && typeof this.$q.notify === "function") {
          this.$q.notify({
            type: "negative",
            message: err?.message || this.$t("decisionLinkCreateFailed")
          });
        }
      } finally {
        this.creatingDecisionLink = false;
      }
    },
    async copyDecisionLink(url) {
      if (!url) return;
      try {
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(url);
        }
        if (this.$q && typeof this.$q.notify === "function") {
          this.$q.notify({
            type: "positive",
            message: this.$t("decisionLinkCopiedToast")
          });
        }
      } catch {
        // Clipboard permission unavailable
      }
    },
    async revokeDecisionLink(shareId) {
      if (!shareId) return;
      this.revokingShareId = shareId;
      try {
        const revokeFn = httpsCallable(firebaseFunctions, "revokeDecisionShare");
        const res = await revokeFn({ shareId });
        const revokedAt = res?.data?.revokedAt || new Date().toISOString();
        this.decisionShares = this.decisionShares.map((s) =>
          s.shareId === shareId ? { ...s, revoked: true, revokedAt } : s
        );
        if (this.newlyCreatedDecisionLink?.shareId === shareId) {
          this.newlyCreatedDecisionLink = null;
        }
        if (this.$q && typeof this.$q.notify === "function") {
          this.$q.notify({
            type: "info",
            message: this.$t("decisionLinkRevokedToast")
          });
        }
      } catch (err) {
        if (this.$q && typeof this.$q.notify === "function") {
          this.$q.notify({
            type: "negative",
            message: err?.message || this.$t("decisionLinkRevokeFailed")
          });
        }
      } finally {
        this.revokingShareId = null;
      }
    },
    filterFn(val, update, abort) {
      update(() => {
        if (val === "") {
          this.filteredNodeOptions = this.nodeOptions;
        } else {
          const needle = val.toLowerCase();
          this.filteredNodeOptions = this.nodeOptions.filter(
            (v) => v.label.toLowerCase().indexOf(needle) > -1
          );
        }
      });
    },
    abortFilterFn() {
      // console.log('delayed filter aborted')
    },
    submitModel() {
      const updates = { ...this.modelToSubmit };
      if (updates.simulationParams) {
        const rawFloor = updates.simulationParams.runwayFloorAmount;
        if (
          rawFloor === "" ||
          rawFloor === null ||
          rawFloor === undefined ||
          !Number.isFinite(Number(rawFloor))
        ) {
          updates.simulationParams.runwayFloorAmount = null;
        } else {
          updates.simulationParams.runwayFloorAmount = Number(rawFloor);
        }
        if (!updates.simulationParams.runwayFloorCurrency) {
          updates.simulationParams.runwayFloorCurrency =
            this.currentOrg?.currency || "USD";
        }
      }
      if (this.currentModel && "customVariables" in this.currentModel) {
        updates.customVariables = this.currentModel.customVariables;
      }
      if (this.currentModel && "customUnitConversions" in this.currentModel) {
        updates.customUnitConversions = this.currentModel.customUnitConversions;
      }
      this.updateModel({
        modelId: this.currentModel.id,
        updates,
      });
      this.$emit("close");
    },
  },
  created: function () {
    //compose option values first, so we don't need to wait
    //for filteredNodeOptions to compute, which results in q-select
    //displaying option value instead of option label.
    this.filteredNodeOptions = this.nodeOptions;
  },
  mounted() {
    //We need to do deep cloning here because Object.assign() copies property values.
    //If the source value is a reference to an object, it only copies the reference value.
    Object.assign(
      this.modelToSubmit,
      JSON.parse(JSON.stringify(this.currentModel))
    );
    if (!this.modelToSubmit.simulationParams || typeof this.modelToSubmit.simulationParams !== "object") {
      this.modelToSubmit.simulationParams = {};
    }
    if (this.modelToSubmit.simulationParams.runwayFloorAmount === undefined) {
      this.modelToSubmit.simulationParams.runwayFloorAmount = null;
    }
    if (!this.modelToSubmit.simulationParams.runwayFloorCurrency) {
      this.modelToSubmit.simulationParams.runwayFloorCurrency =
        this.currentOrg?.currency || "USD";
    }
    if (!this.modelToSubmit.viewers || typeof this.modelToSubmit.viewers !== "object") {
      this.modelToSubmit.viewers = { users: [], emails: [] };
    } else {
      if (!Array.isArray(this.modelToSubmit.viewers.users)) this.modelToSubmit.viewers.users = [];
      if (!Array.isArray(this.modelToSubmit.viewers.emails)) this.modelToSubmit.viewers.emails = [];
      delete this.modelToSubmit.viewers.org;
    }
    if (import.meta.env.MODE !== "test" && this.currentModel?.id) {
      this.loadDecisionShares();
    }
  },

  watch: {
    computedFinalTime(newVal) {
      if (newVal) {
        this.modelToSubmit.simulationParams.finalTimeNumber = newVal.number;
        this.modelToSubmit.simulationParams.finalTimeUnit = newVal.unit;
      }
    },

    worldToOrgWeightingRatio(ratio) {
      if (ratio <= 0.5) {
        this.modelToSubmit.simulationParams.orgWeightingFactor = 1;
        this.modelToSubmit.simulationParams.worldWeightingFactor =
          Math.round((ratio / (1 - ratio)) * 100) / 100;
      } else {
        this.modelToSubmit.simulationParams.worldWeightingFactor = 1;
        this.modelToSubmit.simulationParams.orgWeightingFactor =
          Math.round(((1 - ratio) / ratio) * 100) / 100;
      }
    },
  },
};
</script>
