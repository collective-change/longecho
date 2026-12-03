<template>
  <q-card
    v-if="visible"
    flat
    bordered
    class="getting-started q-mx-sm q-mb-sm"
    data-testid="getting-started-card"
    :data-onboarding-state="onboardingState.status"
  >
    <q-expansion-item v-model="expanded" header-class="q-py-sm">
      <template v-slot:header>
        <q-item-section avatar>
          <q-circular-progress
            :value="(doneCount / steps.length) * 100"
            size="36px"
            :thickness="0.2"
            color="primary"
            track-color="grey-3"
            show-value
            class="text-caption"
          >
            {{ doneCount }}/{{ steps.length }}
          </q-circular-progress>
        </q-item-section>
        <q-item-section>
          <q-item-label class="text-subtitle1 text-weight-medium">
            {{ allDone ? $t("gsAllDoneTitle") : $t("Getting started") }}
          </q-item-label>
          <q-item-label caption>
            {{ allDone ? $t("gsAllDoneText") : $t("gsIntro") }}
          </q-item-label>
        </q-item-section>
        <q-item-section side>
          <q-btn flat dense no-caps size="sm" :label="$t('Hide')" @click.stop="hide" />
        </q-item-section>
      </template>

      <q-list dense class="q-pb-sm">
        <q-item v-for="(step, index) in steps" :key="step.key" class="q-py-sm">
          <q-item-section avatar top>
            <q-icon
              :name="step.done ? 'check_circle' : 'radio_button_unchecked'"
              :color="step.done ? 'positive' : 'grey-5'"
              size="sm"
            />
          </q-item-section>
          <q-item-section>
            <q-item-label :class="step.done ? 'text-grey-7' : 'text-weight-medium'">
              {{ index + 1 }}. {{ $t(`gs.${step.key}.title`) }}
            </q-item-label>
            <q-item-label caption>{{ $t(`gs.${step.key}.text`) }}</q-item-label>
            <div v-if="step.key === 'closeModel'" class="q-mt-xs">
              <div
                v-if="namedLimitNames.length > 0"
                class="text-caption text-primary text-weight-medium limits-notice"
              >
                {{ $t("gs.closeModel.limitsNotice", { limits: namedLimitNames.join(", ") }) }}
              </div>
              <div v-else class="text-caption text-grey-6 limits-notice">
                {{ $t("gs.closeModel.noLimits") }}
              </div>
              <div
                v-if="unconnectedDefaultNames.length > 0"
                class="text-caption text-negative q-mt-xs unconnected-defaults"
              >
                {{ $t("gs.closeModel.unconnectedDefaults", { factors: unconnectedDefaultNames.join(", ") }) }}
              </div>
            </div>
            <div
              v-if="step.key === 'calculate' && baselineState.isStale"
              class="text-caption text-warning text-weight-medium q-mt-xs stale-baseline-notice"
              data-testid="gs-stale-baseline-notice"
            >
              {{ $t("gs.calculate.staleNotice") }}
            </div>
          </q-item-section>
          <q-item-section side top>
            <calculator-ui
              v-if="step.key == 'calculate'"
              calculationType="baseline"
              :buttonLabel="$t('Calculate')"
              :outline="step.done"
              unelevated
              no-caps
              size="sm"
            />
            <q-btn
              v-else
              :outline="step.done"
              :unelevated="!step.done"
              color="primary"
              no-caps
              size="sm"
              :label="$t(`gs.${step.key}.button`)"
              @click="step.go"
            />
          </q-item-section>
        </q-item>
      </q-list>

      <div class="row items-center justify-between q-px-md q-pt-xs q-pb-sm bg-grey-1 border-top">
        <div class="row items-center q-gutter-sm">
          <div class="text-caption text-grey-7">
            {{ $t("gsStarterTemplatesPrompt") }}
          </div>
          <a
            :href="finishedExampleHref"
            class="text-primary text-caption text-weight-medium finished-example-link q-mr-sm"
            data-testid="finished-example-link"
            @click.prevent="openFinishedExample"
          >
            {{ $t("gsSeeFinishedExample") }}
          </a>
        </div>
        <div class="row q-gutter-xs">
          <q-btn
            flat
            dense
            color="primary"
            size="sm"
            no-caps
            icon="hub"
            :label="$t('templateLibraryBtn')"
            @click="$emit('open-templates')"
          />
          <q-btn
            flat
            dense
            color="grey-8"
            size="sm"
            no-caps
            icon="help_outline"
            :label="$t('guidedTourBtn')"
            @click="$emit('open-tour')"
          />
        </div>
      </div>
    </q-expansion-item>
  </q-card>
</template>

<script>
import { pickState, pickActions } from "@/store/pinia-helpers";
import { useModelStore } from "@/store/store-model";
import { useCalcResultsStore } from "@/store/store-calcResults";
import { useUiStore } from "@/store/store-ui";
import { useOrgsStore } from "@/store/store-orgs";
import { useActionsStore } from "@/store/store-actions";
import { useCalculatorStore } from "@/store/store-calculator";
import { orgsRepository } from "@/repositories";
import CalculatorUi from "@/components/Calc/CalculatorUi.vue";
import { assessDraftLimits } from "@/utils/draftLimitCheck";
import { computeModelCalcHash, deriveModelBaselineStatus } from "@/utils/modelCalcHash";
import { deriveOnboardingState } from "@/core/fsm";
import { logger } from "@/utils/logger";
import { measure } from "@/utils/measure";
import { showErrorMessage } from "@/utils/util-show-error-message";

// Starter factors created with every new model (see store-model createInitialNodes).
const STARTER_FACTOR_COUNT = 7;

export default {
  components: { "calculator-ui": CalculatorUi },
  emits: ["add-factor", "open-templates", "open-tour"],
  data() {
    return {
      expanded: true,
      hidden: false,
      openingSample: false,
      actionsLoadSeq: 0,
      actionsInfoOrgId: null,
      actionsInfo: { count: 0, calculated: false }
    };
  },
  computed: {
    ...pickState(useModelStore, ["currentModel"]),
    ...pickState(useModelStore, { nodes: "nodesList" }),
    ...pickState(useCalcResultsStore, ["baseline"]),
    ...pickState(useCalculatorStore, ["calculatorIsRunning", "activeModelId", "lastRun"]),
    orgId() {
      return this.$route?.params?.orgId;
    },
    modelId() {
      return this.$route?.params?.modelId || this.orgId;
    },
    roleNodes() {
      return (this.currentModel && this.currentModel.roleNodes) || {};
    },
    nodeById() {
      return Object.fromEntries(this.nodes.map((n) => [n.id, n]));
    },
    storeActionsInfo() {
      const actionsStore = useActionsStore(this.$pinia);
      const list = Array.isArray(actionsStore.actions) ? actionsStore.actions : [];
      const matching = list.filter((a) => a && a.orgId === this.orgId);
      return {
        count: matching.length,
        calculated: matching.some((a) => typeof a.actionLeverage === "number")
      };
    },
    effectiveActionsInfo() {
      const fetched =
        this.actionsInfoOrgId === this.orgId
          ? this.actionsInfo
          : { count: 0, calculated: false };
      const fromStore = this.storeActionsInfo;
      return {
        count: Math.max(fetched.count, fromStore.count),
        calculated: Boolean(fetched.calculated || fromStore.calculated)
      };
    },
    currentModelHash() {
      return computeModelCalcHash({
        nodes: this.nodes,
        simulationParams: this.currentModel?.simulationParams,
        roleNodes: this.currentModel?.roleNodes,
        customVariables: this.currentModel?.customVariables || null,
        customUnitConversions: this.currentModel?.customUnitConversions || null
      });
    },
    baselineState() {
      return deriveModelBaselineStatus({
        modelId: this.modelId,
        currentModelHash: this.currentModelHash,
        baseline: this.baseline,
        isRunning:
          this.calculatorIsRunning &&
          (!this.activeModelId || this.activeModelId === this.modelId),
        lastRun: this.lastRun,
        roleNodes: this.roleNodes
      });
    },
    limitAssessment() {
      return assessDraftLimits({
        nodes: this.nodes || [],
        baseline: this.baseline,
        simulationParams: this.currentModel?.simulationParams
      });
    },
    namedLimitNames() {
      if (!this.limitAssessment?.namedLimits) return [];
      const seen = new Set();
      const names = [];
      for (const limit of this.limitAssessment.namedLimits) {
        for (const name of limit.factorNames || []) {
          if (name && !seen.has(name)) {
            seen.add(name);
            names.push(name);
          }
        }
      }
      return names;
    },
    unconnectedDefaultFactors() {
      const defaultRoleKeys = ["orgBenefit", "orgCost", "worldBenefit", "worldCost"];
      const unlinkedIds = new Set(
        (this.limitAssessment?.unlinkedFactors || []).map((f) => f.id)
      );

      return defaultRoleKeys
        .map((k) => this.nodeById[this.roleNodes[k]])
        .filter((n) => {
          if (!n) return false;
          if (unlinkedIds.has(n.id)) return true;
          const hasIn = Array.isArray(n.influencers) && n.influencers.length > 0;
          const hasOut = Array.isArray(n.influencees) && n.influencees.length > 0;
          return (!hasIn && !hasOut) || n.class === "unlinked";
        });
    },
    unconnectedDefaultNames() {
      return this.unconnectedDefaultFactors.map((n) => n.name || n.symbol || n.id);
    },
    isModelClosed() {
      const hasBalancingLoop = (this.limitAssessment?.balancingLoops || []).length > 0;
      const noUnboundedLoops = (this.limitAssessment?.unboundedReinforcingLoops || []).length === 0;
      const noUnboundedGrowth = (this.limitAssessment?.growingFactors || []).length === 0;
      const boundsGrowth = hasBalancingLoop && noUnboundedLoops && noUnboundedGrowth;
      const noUnconnectedDefaults = this.unconnectedDefaultFactors.length === 0;

      return boundsGrowth && noUnconnectedDefaults;
    },
    steps() {
      const hourly = this.nodeById[this.roleNodes.averageEffortCostPerHour];
      const calculated = this.baselineState.isFresh;
      const actionsRoute = {
        name: "actions",
        params: { orgNameSlug: this.$route.params.orgNameSlug, orgId: this.orgId }
      };
      return [
        {
          key: "hourlyCost",
          done: !!hourly && hourly.isNew === false,
          go: () => this.selectNode(this.roleNodes.averageEffortCostPerHour)
        },
        {
          key: "addFactors",
          done: this.nodes.length > STARTER_FACTOR_COUNT,
          go: () => this.$emit("add-factor")
        },
        {
          key: "closeModel",
          done: this.isModelClosed,
          go: () => {
            const targetNode =
              (this.unconnectedDefaultFactors[0] && this.unconnectedDefaultFactors[0].id) ||
              this.roleNodes.worldBenefit ||
              this.roleNodes.orgBenefit;
            this.selectNode(targetNode);
          }
        },
        { key: "calculate", done: calculated, stale: this.baselineState.isStale },
        {
          key: "addAction",
          done: this.effectiveActionsInfo.count > 0,
          go: () => this.$router.push(actionsRoute)
        },
        {
          key: "compare",
          done: this.effectiveActionsInfo.calculated,
          go: () => this.$router.push(actionsRoute)
        }
      ];
    },
    onboardingState() {
      const stepMap = Object.fromEntries(this.steps.map((s) => [s.key, s.done]));
      return deriveOnboardingState({
        steps: stepMap,
        baselineStatus: this.baselineState.status,
        dismissed: this.hidden
      });
    },
    doneCount() {
      return this.onboardingState.doneCount;
    },
    allDone() {
      return this.onboardingState.allDone;
    },
    visible() {
      return !this.hidden && !!this.currentModel && this.currentModel.isOrgMainModel;
    },
    storageKey() {
      return `longecho.gettingStarted.hidden.${this.modelId}`;
    },
    sampleOrg() {
      const orgsStore = useOrgsStore(this.$pinia);
      const orgs = orgsStore.orgs;
      if (Array.isArray(orgs)) {
        const match = orgs.find((o) => o && o.isSample);
        if (match) return match;
      }
      const currentOrg = orgsStore.currentOrg;
      return currentOrg && currentOrg.isSample ? currentOrg : null;
    },
    finishedExampleRoute() {
      if (this.sampleOrg) {
        return {
          name: "actions",
          params: {
            orgNameSlug: this.sampleOrg.nameSlug || this.$route?.params?.orgNameSlug || "sample",
            orgId: this.sampleOrg.id || this.sampleOrg.orgId || this.orgId
          }
        };
      }
      return {
        name: "actions",
        params: {
          orgNameSlug: this.$route?.params?.orgNameSlug || "sample",
          orgId: this.orgId || "sample"
        }
      };
    },
    finishedExampleHref() {
      const { orgNameSlug, orgId } = this.finishedExampleRoute.params;
      return `/org/${orgNameSlug}/ideate/actions/${orgId}`;
    }
  },
  methods: {
    ...pickActions(useUiStore, ["setSelectedNodeId"]),
    syncHiddenForModel() {
      try {
        this.hidden = localStorage.getItem(this.storageKey) == "1";
      } catch {
        this.hidden = false;
      }
    },
    async openFinishedExample() {
      if (this.sampleOrg) {
        this.$router.push(this.finishedExampleRoute);
        return;
      }
      if (this.openingSample) return;
      this.openingSample = true;
      try {
        const orgsStore = useOrgsStore(this.$pinia);
        if (typeof orgsStore.createSampleOrg === "function") {
          const created = await orgsStore.createSampleOrg();
          if (created && created.orgId) {
            this.$router.push({
              name: "actions",
              params: {
                orgNameSlug: created.nameSlug || "sample",
                orgId: created.orgId
              }
            });
            return;
          }
        }
        this.$router.push(this.finishedExampleRoute);
      } catch (err) {
        logger.warn("Getting started: failed to create sample organization", {
          action: "getting_started_open_sample_failed",
          error: err?.message || String(err)
        });
        showErrorMessage(this.$t("sampleFailed"), err?.message || "");
      } finally {
        this.openingSample = false;
      }
    },
    selectNode(nodeId) {
      if (nodeId) this.setSelectedNodeId(nodeId);
    },
    hide() {
      this.hidden = true;
      if (!this.allDone) {
        measure("first_run_abandon", {
          doneCount: this.doneCount,
          total: this.steps.length
        });
      }
      try {
        localStorage.setItem(this.storageKey, "1");
      } catch {
        // storage unavailable (private window); hiding lasts for this visit
      }
    },
    async loadActionsInfo() {
      const targetOrgId = this.orgId;
      const seq = ++this.actionsLoadSeq;
      if (!targetOrgId) {
        this.actionsInfo = { count: 0, calculated: false };
        this.actionsInfoOrgId = null;
        return;
      }
      try {
        const summary = await orgsRepository.listOrgActionsSummary(targetOrgId);
        if (seq !== this.actionsLoadSeq || this.orgId !== targetOrgId) return;
        this.actionsInfo = summary || { count: 0, calculated: false };
        this.actionsInfoOrgId = targetOrgId;
      } catch (error) {
        if (seq !== this.actionsLoadSeq || this.orgId !== targetOrgId) return;
        logger.warn("Getting started: could not read actions", {
          action: "getting_started_load_actions",
          orgId: targetOrgId,
          error: error?.message || String(error)
        });
      }
    }
  },
  created() {
    this.syncHiddenForModel();
    this.expanded = !this.allDone;
    this.loadActionsInfo();
  },
  watch: {
    modelId(newId, oldId) {
      if (newId !== oldId) {
        this.syncHiddenForModel();
        this.expanded = !this.allDone;
      }
    },
    orgId(newId, oldId) {
      if (newId !== oldId) {
        this.actionsInfo = { count: 0, calculated: false };
        this.actionsInfoOrgId = null;
        this.loadActionsInfo();
      }
    },
    allDone(done) {
      if (done) this.expanded = false;
    }
  }
};
</script>

<style scoped>
.getting-started {
  background: #f7fafd;
}
</style>
