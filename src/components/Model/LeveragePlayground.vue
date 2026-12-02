<template>
  <section
    v-if="isEnabled"
    class="leverage-playground q-pa-md bg-white rounded-borders border-playground no-print"
    data-testid="leverage-playground"
  >
    <!-- Header -->
    <div class="row items-start justify-between q-col-gutter-sm q-mb-md">
      <div class="col-12 col-sm-9">
        <q-badge
          color="blue-1"
          text-color="primary"
          class="q-px-sm q-py-xs text-caption text-weight-medium rounded-borders q-mb-xs"
          data-testid="playground-badge"
        >
          <q-icon name="bolt" size="14px" class="q-mr-xs" />
          {{ $t("playgroundBadge") }}
        </q-badge>
        <h2 class="text-h5 text-weight-bold text-grey-9 q-my-xs">
          {{ $t("playgroundTitle") }}
        </h2>
        <p class="text-body2 text-grey-7 q-mb-none">
          {{ $t("playgroundSubtitle") }}
        </p>
      </div>
      <div class="col-12 col-sm-3 text-sm-right">
        <q-btn
          flat
          dense
          no-caps
          size="sm"
          color="grey-7"
          icon="restart_alt"
          :label="$t('playgroundResetBtn')"
          data-testid="playground-reset-btn"
          @click="resetScenario"
        />
      </div>
    </div>

    <!-- Preset Dilemma Selector -->
    <div class="row q-gutter-sm q-mb-md" role="tablist">
      <q-btn
        v-for="scenario in scenarios"
        :key="scenario.id"
        :unelevated="activeScenarioId === scenario.id"
        :outline="activeScenarioId !== scenario.id"
        :color="activeScenarioId === scenario.id ? 'primary' : 'grey-7'"
        no-caps
        dense
        class="q-px-md scenario-pill"
        :icon="scenario.icon"
        :label="$t(scenario.titleKey)"
        :data-testid="`playground-scenario-${scenario.id}`"
        @click="selectScenario(scenario.id)"
      />
    </div>

    <!-- Active Dilemma Prompt -->
    <div class="text-subtitle2 text-grey-9 q-mb-md playground-prompt">
      {{ $t(activeScenario.promptKey) }}
    </div>

    <!-- Active Model Factors -->
    <div
      v-if="evaluation.factors && evaluation.factors.length"
      class="q-mb-md"
      data-testid="playground-factors"
    >
      <div class="text-caption text-weight-medium text-grey-7 text-uppercase q-mb-xs">
        {{ $t("playgroundFactorsHeading") }}
      </div>
      <div class="row q-col-gutter-sm">
        <div
          v-for="factor in evaluation.factors"
          :key="factor.id"
          class="col-6 col-sm-3"
        >
          <div
            class="factor-chip q-pa-sm rounded-borders bg-grey-1"
            :data-testid="`playground-factor-${factor.id}`"
          >
            <div class="text-caption text-grey-7 ellipsis">
              {{ $t(factor.labelKey) }}
            </div>
            <div class="text-subtitle2 text-weight-bold text-grey-9">
              {{ formatFactorValue(factor) }}
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Interactive Controls + Live Visual Leverage Comparison -->
    <div class="row q-col-gutter-lg items-stretch">
      <!-- Sliders Column -->
      <div class="col-12 col-md-5">
        <div class="column q-gutter-md">
          <div
            v-for="slider in activeScenario.sliders"
            :key="`${activeScenario.id}-${slider.id}`"
            class="slider-box q-pa-sm rounded-borders bg-grey-1"
          >
            <div class="row items-center justify-between q-mb-xs">
              <span class="text-body2 text-weight-medium text-grey-9">
                {{ $t(slider.labelKey) }}
              </span>
              <span
                class="text-subtitle2 text-weight-bold text-primary"
                :data-testid="`playground-value-${slider.id}`"
              >
                {{ formatSliderValue(slider, sliderValues[slider.id]) }}
              </span>
            </div>
            <q-slider
              :model-value="sliderValues[slider.id]"
              :min="slider.min"
              :max="slider.max"
              :step="slider.step"
              dense
              color="primary"
              :aria-label="$t(slider.labelKey)"
              :data-testid="`playground-slider-${slider.id}`"
              @update:model-value="updateSlider(slider.id, $event)"
            />
          </div>
        </div>
      </div>

      <!-- Visual Results Column -->
      <div class="col-12 col-md-7">
        <div class="row q-col-gutter-md full-height">
          <!-- Option A Card -->
          <div class="col-12 col-sm-6">
            <q-card
              flat
              bordered
              class="option-card full-height"
              :class="{
                'option-card-winner': evaluation.optionA.isWinner,
                'option-card-negative': (evaluation.optionA.actionLeverage || 0) < 0
              }"
              data-testid="playground-option-a"
            >
              <q-card-section class="q-pa-md">
                <div class="row items-center justify-between q-mb-xs q-gutter-xs">
                  <div class="text-subtitle1 text-weight-bold text-grey-9">
                    {{ $t(evaluation.optionA.titleKey) }}
                  </div>
                  <div class="row items-center q-gutter-xs">
                    <q-badge
                      outline
                      color="grey-7"
                      class="q-px-xs text-caption text-weight-medium"
                      data-testid="playground-rank-a"
                    >
                      {{ $t("playgroundRankBadge", { rank: evaluation.optionA.rank }) }}
                    </q-badge>
                    <q-badge
                      v-if="evaluation.optionA.isWinner"
                      color="positive"
                      text-color="white"
                      class="q-px-sm py-xs text-weight-bold"
                      data-testid="playground-winner-a"
                    >
                      {{ $t("playgroundHigherLeverageBadge") }}
                    </q-badge>
                  </div>
                </div>
                <p class="text-caption text-grey-7 q-mb-md">
                  {{ $t(evaluation.optionA.descKey) }}
                </p>

                <div class="leverage-readout q-mb-sm">
                  <div class="text-caption text-grey-7 text-uppercase">
                    {{ $t("playgroundLeverageLabel") }}
                  </div>
                  <div
                    class="text-h4 text-weight-bolder"
                    :class="leverageColorClass(evaluation.optionA.actionLeverage)"
                    data-testid="playground-leverage-a"
                  >
                    {{ formatLeverage(evaluation.optionA.actionLeverage) }}
                  </div>
                  <div class="leverage-bar-track q-mt-xs">
                    <div
                      class="leverage-bar-fill"
                      :class="barColorClass(evaluation.optionA.actionLeverage)"
                      :style="{ width: `${evaluation.optionA.barPct}%` }"
                      data-testid="playground-bar-a"
                    />
                  </div>
                </div>

                <div class="metrics-breakdown text-caption text-grey-8 q-mt-md">
                  <div class="row justify-between q-mb-xs">
                    <span>{{ $t("playgroundNetBenefitLabel") }}</span>
                    <span class="text-weight-bold">{{ formatMoney(evaluation.optionA.netBenefit) }}</span>
                  </div>
                  <div class="row justify-between q-mb-xs">
                    <span>{{ $t("playgroundDirectCostLabel") }}</span>
                    <span class="text-weight-bold">{{ formatMoney(evaluation.optionA.directCost) }}</span>
                  </div>
                  <div class="row justify-between">
                    <span>{{ $t("playgroundRoiLabel") }}</span>
                    <span class="text-weight-bold">{{ formatRoi(evaluation.optionA.totalRoi) }}</span>
                  </div>
                </div>
              </q-card-section>
            </q-card>
          </div>

          <!-- Option B Card -->
          <div class="col-12 col-sm-6">
            <q-card
              flat
              bordered
              class="option-card full-height"
              :class="{
                'option-card-winner': evaluation.optionB.isWinner,
                'option-card-negative': (evaluation.optionB.actionLeverage || 0) < 0
              }"
              data-testid="playground-option-b"
            >
              <q-card-section class="q-pa-md">
                <div class="row items-center justify-between q-mb-xs q-gutter-xs">
                  <div class="text-subtitle1 text-weight-bold text-grey-9">
                    {{ $t(evaluation.optionB.titleKey) }}
                  </div>
                  <div class="row items-center q-gutter-xs">
                    <q-badge
                      outline
                      color="grey-7"
                      class="q-px-xs text-caption text-weight-medium"
                      data-testid="playground-rank-b"
                    >
                      {{ $t("playgroundRankBadge", { rank: evaluation.optionB.rank }) }}
                    </q-badge>
                    <q-badge
                      v-if="evaluation.optionB.isWinner"
                      color="positive"
                      text-color="white"
                      class="q-px-sm py-xs text-weight-bold"
                      data-testid="playground-winner-b"
                    >
                      {{ $t("playgroundHigherLeverageBadge") }}
                    </q-badge>
                  </div>
                </div>
                <p class="text-caption text-grey-7 q-mb-md">
                  {{ $t(evaluation.optionB.descKey) }}
                </p>

                <div class="leverage-readout q-mb-sm">
                  <div class="text-caption text-grey-7 text-uppercase">
                    {{ $t("playgroundLeverageLabel") }}
                  </div>
                  <div
                    class="text-h4 text-weight-bolder"
                    :class="leverageColorClass(evaluation.optionB.actionLeverage)"
                    data-testid="playground-leverage-b"
                  >
                    {{ formatLeverage(evaluation.optionB.actionLeverage) }}
                  </div>
                  <div class="leverage-bar-track q-mt-xs">
                    <div
                      class="leverage-bar-fill"
                      :class="barColorClass(evaluation.optionB.actionLeverage)"
                      :style="{ width: `${evaluation.optionB.barPct}%` }"
                      data-testid="playground-bar-b"
                    />
                  </div>
                </div>

                <div class="metrics-breakdown text-caption text-grey-8 q-mt-md">
                  <div class="row justify-between q-mb-xs">
                    <span>{{ $t("playgroundNetBenefitLabel") }}</span>
                    <span class="text-weight-bold">{{ formatMoney(evaluation.optionB.netBenefit) }}</span>
                  </div>
                  <div class="row justify-between q-mb-xs">
                    <span>{{ $t("playgroundDirectCostLabel") }}</span>
                    <span class="text-weight-bold">{{ formatMoney(evaluation.optionB.directCost) }}</span>
                  </div>
                  <div class="row justify-between">
                    <span>{{ $t("playgroundRoiLabel") }}</span>
                    <span class="text-weight-bold">{{ formatRoi(evaluation.optionB.totalRoi) }}</span>
                  </div>
                </div>
              </q-card-section>
            </q-card>
          </div>
        </div>
      </div>
    </div>

    <!-- Dynamic Insight Strip -->
    <q-banner
      dense
      rounded
      class="bg-blue-1 text-grey-9 q-mt-md"
      data-testid="playground-insight"
    >
      <template v-slot:avatar>
        <q-icon name="lightbulb" color="primary" size="20px" />
      </template>
      <span class="text-body2">{{ insightText }}</span>
    </q-banner>

    <!-- CTA Footer Bar -->
    <div
      class="row items-center justify-between q-col-gutter-sm q-mt-md"
      data-testid="playground-cta-bar"
    >
      <div class="col-12 col-md-auto text-caption text-grey-7">
        {{ $t("playgroundFooterNote") }}
      </div>
      <div class="col-12 col-md-auto row items-center q-gutter-md justify-end">
        <router-link
          v-if="showPlaygroundLink"
          to="/playground"
          class="text-primary text-weight-medium text-caption"
          data-testid="playground-fullscreen-link"
        >
          {{ $t("playgroundOpenFullscreenCta") }} →
        </router-link>
        <router-link
          v-if="showSampleLink"
          to="/m/sample"
          class="text-primary text-weight-medium text-caption"
          data-testid="playground-sample-link"
        >
          {{ $t("playgroundExploreSampleCta") }} →
        </router-link>
        <q-btn
          v-if="showCreateCta"
          to="/auth?tab=register"
          color="primary"
          unelevated
          no-caps
          size="md"
          icon-right="arrow_forward"
          :label="$t('playgroundCreateModelCta')"
          data-testid="playground-create-cta"
        />
      </div>
    </div>
  </section>
</template>

<script>
import {
  PLAYGROUND_SCENARIOS,
  getPlaygroundScenario,
  getDefaultSliderValues,
  evaluatePlaygroundScenario
} from "@/utils/leveragePlayground";
import { isFeatureEnabled } from "@/utils/featureFlags";
import { logger } from "@/utils/logger";

export default {
  name: "LeveragePlayground",
  props: {
    initialScenario: {
      type: String,
      default: "price-vs-volume"
    },
    showSampleLink: {
      type: Boolean,
      default: false
    },
    showCreateCta: {
      type: Boolean,
      default: true
    },
    showPlaygroundLink: {
      type: Boolean,
      default: false
    }
  },
  data() {
    const startScenario = getPlaygroundScenario(this.initialScenario);
    return {
      activeScenarioId: startScenario.id,
      sliderValues: getDefaultSliderValues(startScenario.id)
    };
  },
  watch: {
    initialScenario(nextId) {
      const scenario = getPlaygroundScenario(nextId);
      if (scenario.id !== this.activeScenarioId) {
        this.activeScenarioId = scenario.id;
        this.sliderValues = getDefaultSliderValues(scenario.id);
      }
    }
  },
  computed: {
    isEnabled() {
      return isFeatureEnabled("onboardingLeveragePlayground", {}, true);
    },
    scenarios() {
      return PLAYGROUND_SCENARIOS;
    },
    activeScenario() {
      return getPlaygroundScenario(this.activeScenarioId);
    },
    evaluation() {
      return evaluatePlaygroundScenario(this.activeScenarioId, this.sliderValues);
    },
    insightText() {
      const ev = this.evaluation;
      const winnerTitle =
        ev.winner === "A"
          ? this.$t(ev.optionA.titleKey)
          : ev.winner === "B"
            ? this.$t(ev.optionB.titleKey)
            : "";
      return this.$t(ev.insightKey, { winner: winnerTitle });
    }
  },
  methods: {
    selectScenario(scenarioId) {
      const scenario = getPlaygroundScenario(scenarioId);
      this.activeScenarioId = scenario.id;
      this.sliderValues = getDefaultSliderValues(scenario.id);
      logger.debug("Playground scenario selected", {
        action: "playground_scenario_select",
        scenarioId: scenario.id
      });
    },
    updateSlider(sliderId, val) {
      this.sliderValues = {
        ...this.sliderValues,
        [sliderId]: Number(val)
      };
    },
    resetScenario() {
      this.sliderValues = getDefaultSliderValues(this.activeScenarioId);
      logger.debug("Playground scenario reset", {
        action: "playground_reset",
        scenarioId: this.activeScenarioId
      });
    },
    formatFactorValue(factor) {
      const val = Number(factor.value);
      if (!Number.isFinite(val)) return "-";
      if (factor.format === "currency") {
        if (Math.abs(val) < 100 && !Number.isInteger(val)) {
          return `$${val.toFixed(2)}`;
        }
        return this.formatMoney(val);
      }
      if (factor.format === "percent") {
        return `${val.toFixed(1)}%`;
      }
      if (factor.format === "months") {
        return `${Math.round(val)}${this.$t("playgroundUnitMonths")}`;
      }
      return Math.round(val).toLocaleString("en-US");
    },
    formatSliderValue(slider, rawVal) {
      const val = Number(rawVal);
      const formattedNum = Number.isInteger(slider.step) ? String(Math.round(val)) : val.toFixed(1);
      const prefix = slider.signed && val > 0 ? "+" : "";
      const suffix = slider.unitKey ? this.$t(slider.unitKey) : slider.unit || "";
      return `${prefix}${formattedNum}${suffix}`;
    },
    formatLeverage(val) {
      if (val === null || val === undefined || !Number.isFinite(val)) return "-";
      const sign = val > 0 ? "+" : "";
      return `${sign}${val.toFixed(2)}`;
    },
    formatMoney(val) {
      if (val === null || val === undefined || !Number.isFinite(val)) return "-";
      const abs = Math.abs(Math.round(val)).toLocaleString("en-US");
      return val < 0 ? `-$${abs}` : `$${abs}`;
    },
    formatRoi(val) {
      if (val === null || val === undefined || !Number.isFinite(val)) return "-";
      return `${val.toFixed(2)}x`;
    },
    leverageColorClass(val) {
      if (val === null || val === undefined) return "text-grey-6";
      if (val > 0) return "text-primary";
      if (val < 0) return "text-negative";
      return "text-grey-7";
    },
    barColorClass(val) {
      if (val === null || val === undefined || val === 0) return "bg-grey-4";
      return val > 0 ? "bg-primary" : "bg-negative";
    }
  }
};
</script>

<style scoped>
.border-playground {
  border: 1px solid #d6e4f0;
  box-shadow: 0 2px 12px rgba(70, 130, 180, 0.06);
}

.scenario-pill {
  border-radius: 20px;
}

.playground-prompt {
  line-height: 1.5;
}

.factor-chip {
  border: 1px solid #e2e8f0;
}

.slider-box {
  border: 1px solid #e2e8f0;
}

.option-card {
  border-radius: 10px;
  border-color: #e2e8f0;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}

.option-card-winner {
  border-color: #4682b4;
  background-color: #f7fbff;
}

.option-card-negative {
  border-color: #f5c2c7;
}

.leverage-bar-track {
  width: 100%;
  height: 8px;
  border-radius: 999px;
  background-color: #e2e8f0;
  overflow: hidden;
}

.leverage-bar-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 0.08s linear;
}
</style>
