<template>
  <section
    v-if="isEnabled"
    class="leverage-playground no-print"
    :class="{
      'leverage-playground--hero': variant === 'hero',
      'is-dark': isDark
    }"
    data-testid="leverage-playground"
  >
    <!-- Header -->
    <div class="row items-start justify-between q-col-gutter-sm q-mb-md playground-header">
      <div class="col-12 col-sm-9">
        <q-badge
          class="playground-badge q-px-sm q-py-xs text-caption text-weight-medium q-mb-xs"
          data-testid="playground-badge"
        >
          <q-icon name="bolt" size="14px" class="q-mr-xs" />
          <span>{{ $t("playgroundBadge") }}</span>
        </q-badge>
        <h2 class="text-h5 text-weight-bold playground-title q-my-xs">
          {{ $t("playgroundTitle") }}
        </h2>
        <p class="text-body2 playground-subtitle q-mb-none">
          {{ $t("playgroundSubtitle") }}
        </p>
      </div>
      <div class="col-12 col-sm-3 text-sm-right">
        <q-btn
          flat
          dense
          no-caps
          size="sm"
          icon="restart_alt"
          class="playground-reset-btn"
          :label="$t('playgroundResetBtn')"
          data-testid="playground-reset-btn"
          @click="resetScenario"
        />
      </div>
    </div>

    <!-- Preset Dilemma Selector -->
    <div
      class="scenario-tabs row q-mb-md"
      role="tablist"
      :aria-label="$t('playgroundTitle')"
    >
      <q-btn
        v-for="scenario in scenarios"
        :key="scenario.id"
        role="tab"
        :aria-selected="String(activeScenarioId === scenario.id)"
        :unelevated="activeScenarioId === scenario.id"
        :outline="activeScenarioId !== scenario.id"
        no-caps
        dense
        class="q-px-md scenario-pill"
        :class="activeScenarioId === scenario.id ? 'scenario-pill--active' : 'scenario-pill--idle'"
        :icon="scenario.icon"
        :label="$t(scenario.titleKey)"
        :data-testid="`playground-scenario-${scenario.id}`"
        @click="selectScenario(scenario.id)"
      />
    </div>

    <!-- Active Dilemma Prompt -->
    <div class="text-subtitle2 q-mb-md playground-prompt">
      {{ $t(activeScenario.promptKey) }}
    </div>

    <!-- Active Model Factors -->
    <div
      v-if="evaluation.factors && evaluation.factors.length"
      class="q-mb-md"
      data-testid="playground-factors"
    >
      <div class="text-caption text-weight-medium playground-section-label text-uppercase q-mb-xs">
        {{ $t("playgroundFactorsHeading") }}
      </div>
      <div class="row q-col-gutter-sm">
        <div
          v-for="factor in evaluation.factors"
          :key="factor.id"
          class="col-6 col-sm-3"
        >
          <div
            class="factor-chip q-pa-sm"
            :data-testid="`playground-factor-${factor.id}`"
          >
            <div class="text-caption playground-muted ellipsis">
              {{ $t(factor.labelKey) }}
            </div>
            <div class="text-subtitle2 text-weight-bold factor-value">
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
            class="slider-box"
          >
            <div class="row items-center justify-between q-mb-xs">
              <span class="text-body2 text-weight-medium slider-label">
                {{ $t(slider.labelKey) }}
              </span>
              <span
                class="text-subtitle2 text-weight-bold slider-value"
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
              thumb-size="22px"
              track-size="6px"
              dense
              :color="isDark ? 'teal-4' : 'teal-8'"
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
                  <div class="text-subtitle1 text-weight-bold option-title">
                    {{ $t(evaluation.optionA.titleKey) }}
                  </div>
                  <div class="row items-center q-gutter-xs">
                    <q-badge
                      outline
                      class="q-px-xs text-caption text-weight-medium option-rank-badge"
                      data-testid="playground-rank-a"
                    >
                      {{ $t("playgroundRankBadge", { rank: evaluation.optionA.rank }) }}
                    </q-badge>
                    <q-badge
                      v-if="evaluation.optionA.isWinner"
                      class="q-px-sm q-py-xs text-weight-bold winner-badge"
                      data-testid="playground-winner-a"
                    >
                      {{ $t("playgroundHigherLeverageBadge") }}
                    </q-badge>
                  </div>
                </div>
                <p class="text-caption option-desc q-mb-md">
                  {{ $t(evaluation.optionA.descKey) }}
                </p>

                <div class="leverage-readout q-mb-sm">
                  <div class="text-caption playground-muted text-uppercase">
                    {{ $t("playgroundLeverageLabel") }}
                  </div>
                  <div
                    class="text-h4 text-weight-bolder leverage-score"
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

                <div class="metrics-breakdown text-caption q-mt-md">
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
                  <div class="text-subtitle1 text-weight-bold option-title">
                    {{ $t(evaluation.optionB.titleKey) }}
                  </div>
                  <div class="row items-center q-gutter-xs">
                    <q-badge
                      outline
                      class="q-px-xs text-caption text-weight-medium option-rank-badge"
                      data-testid="playground-rank-b"
                    >
                      {{ $t("playgroundRankBadge", { rank: evaluation.optionB.rank }) }}
                    </q-badge>
                    <q-badge
                      v-if="evaluation.optionB.isWinner"
                      class="q-px-sm q-py-xs text-weight-bold winner-badge"
                      data-testid="playground-winner-b"
                    >
                      {{ $t("playgroundHigherLeverageBadge") }}
                    </q-badge>
                  </div>
                </div>
                <p class="text-caption option-desc q-mb-md">
                  {{ $t(evaluation.optionB.descKey) }}
                </p>

                <div class="leverage-readout q-mb-sm">
                  <div class="text-caption playground-muted text-uppercase">
                    {{ $t("playgroundLeverageLabel") }}
                  </div>
                  <div
                    class="text-h4 text-weight-bolder leverage-score"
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

                <div class="metrics-breakdown text-caption q-mt-md">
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
      class="playground-insight q-mt-md"
      data-testid="playground-insight"
    >
      <template v-slot:avatar>
        <q-icon name="lightbulb" class="playground-insight-icon" size="20px" />
      </template>
      <span class="text-body2">{{ insightText }}</span>
    </q-banner>

    <!-- CTA Footer Bar -->
    <div
      class="playground-cta-bar row items-center justify-between q-col-gutter-sm q-mt-md"
      data-testid="playground-cta-bar"
    >
      <div class="col-12 col-md-auto text-caption playground-muted">
        {{ $t("playgroundFooterNote") }}
      </div>
      <div class="col-12 col-md-auto playground-cta-actions row items-center justify-end">
        <router-link
          v-if="showPlaygroundLink"
          to="/playground"
          class="playground-inline-link text-weight-medium text-caption"
          data-testid="playground-fullscreen-link"
        >
          {{ $t("playgroundOpenFullscreenCta") }} →
        </router-link>
        <router-link
          v-if="showSampleLink"
          to="/m/sample"
          class="playground-inline-link text-weight-medium text-caption"
          data-testid="playground-sample-link"
        >
          {{ $t("playgroundExploreSampleCta") }} →
        </router-link>
        <q-btn
          v-if="showCreateCta"
          to="/auth?tab=register"
          unelevated
          no-caps
          size="md"
          icon-right="arrow_forward"
          class="playground-create-btn"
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
    },
    variant: {
      type: String,
      default: "default",
      validator: (val) => ["default", "hero"].includes(val)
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
    isDark() {
      return Boolean(this.$q && this.$q.dark && this.$q.dark.isActive);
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
      if (val === null || val === undefined) return "leverage-score--neutral";
      if (val > 0) return "leverage-score--positive";
      if (val < 0) return "leverage-score--negative";
      return "leverage-score--neutral";
    },
    barColorClass(val) {
      if (val === null || val === undefined || val === 0) return "bar-fill--neutral";
      return val > 0 ? "bar-fill--positive" : "bar-fill--negative";
    }
  }
};
</script>

<style scoped>
.leverage-playground {
  --pg-bg: rgba(255, 255, 255, 0.94);
  --pg-glass-bg: rgba(255, 255, 255, 0.84);
  --pg-surface-soft: #f7f5f0;
  --pg-border: rgba(70, 130, 180, 0.14);
  --pg-border-subtle: rgba(148, 163, 184, 0.28);
  --pg-teal: #4682b4;
  --pg-teal-deep: #3a6d96;
  --pg-teal-soft: #e6f4f1;
  --pg-winner-bg: linear-gradient(180deg, rgba(231, 243, 240, 0.72) 0%, rgba(255, 255, 255, 0.96) 100%);
  --pg-ink: #1e293b;
  --pg-ink-muted: #5b6472;
  --pg-negative: #b43e3e;
  --pg-negative-border: rgba(180, 62, 62, 0.35);
  --pg-track: #e6e3db;
  --pg-shadow: 0 12px 32px rgba(24, 39, 36, 0.06);

  background: var(--pg-bg);
  border: 1px solid var(--pg-border);
  border-radius: 18px;
  padding: 24px;
  box-shadow: var(--pg-shadow);
  color: var(--pg-ink);
  max-width: 100%;
  box-sizing: border-box;
}

.leverage-playground--hero {
  background: var(--pg-glass-bg);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  box-shadow: none;
  border-color: rgba(70, 130, 180, 0.12);
}

.leverage-playground.is-dark,
body.body--dark .leverage-playground {
  --pg-bg: rgba(18, 25, 27, 0.92);
  --pg-glass-bg: rgba(20, 29, 31, 0.84);
  --pg-surface-soft: rgba(30, 41, 44, 0.85);
  --pg-border: rgba(107, 163, 214, 0.24);
  --pg-border-subtle: rgba(148, 163, 184, 0.22);
  --pg-teal: #7fb2da;
  --pg-teal-deep: #3b82f6;
  --pg-teal-soft: rgba(70, 130, 180, 0.28);
  --pg-winner-bg: linear-gradient(180deg, rgba(70, 130, 180, 0.24) 0%, rgba(20, 29, 31, 0.94) 100%);
  --pg-ink: #f1f5f9;
  --pg-ink-muted: #94a3b8;
  --pg-negative: #f87171;
  --pg-negative-border: rgba(248, 113, 113, 0.42);
  --pg-track: rgba(148, 163, 184, 0.24);
  --pg-shadow: 0 18px 40px rgba(0, 0, 0, 0.32);
}

.playground-badge {
  background: var(--pg-teal-soft);
  color: var(--pg-teal);
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  white-space: normal;
  line-height: 1.35;
}

.playground-title {
  color: var(--pg-ink);
  letter-spacing: -0.02em;
  line-height: 1.25;
}

.playground-subtitle,
.playground-muted,
.option-desc {
  color: var(--pg-ink-muted);
}

.playground-reset-btn {
  color: var(--pg-ink-muted);
  min-height: 36px;
}

.playground-reset-btn:focus-visible {
  outline: 2px solid var(--pg-teal);
  outline-offset: 2px;
  border-radius: 6px;
}

.scenario-tabs {
  flex-wrap: wrap;
  gap: 8px;
}

.scenario-pill {
  border-radius: 999px;
  min-height: 38px;
  transition: background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease, transform 0.15s ease;
}

.scenario-pill:focus-visible {
  outline: 2px solid var(--pg-teal);
  outline-offset: 2px;
}

.scenario-pill--active {
  background: var(--pg-teal);
  color: #ffffff;
}

.leverage-playground.is-dark .scenario-pill--active,
body.body--dark .leverage-playground .scenario-pill--active {
  color: #0b1412;
}

.scenario-pill--idle {
  color: var(--pg-ink);
  border-color: var(--pg-border-subtle);
}

.playground-prompt {
  color: var(--pg-ink);
  line-height: 1.55;
}

.playground-section-label {
  color: var(--pg-ink-muted);
  letter-spacing: 0.04em;
}

.factor-chip {
  background: var(--pg-surface-soft);
  border: 1px solid var(--pg-border-subtle);
  border-radius: 12px;
}

.factor-value,
.slider-value,
.leverage-score,
.metrics-breakdown {
  font-variant-numeric: tabular-nums;
}

.factor-value,
.slider-label,
.option-title {
  color: var(--pg-ink);
}

.slider-box {
  background: var(--pg-surface-soft);
  border: 1px solid var(--pg-border-subtle);
  border-radius: 14px;
  padding: 12px 14px;
  min-height: 70px;
}

.slider-value {
  color: var(--pg-teal);
}

.option-card {
  border-radius: 14px;
  background: var(--pg-bg);
  border-color: var(--pg-border-subtle);
  transition: transform 0.2s ease, border-color 0.2s ease, box-shadow 0.25s ease, background-color 0.2s ease;
}

.option-card-winner {
  border-color: var(--pg-teal);
  background: var(--pg-winner-bg);
  box-shadow: 0 8px 22px rgba(70, 130, 180, 0.1);
}

.option-card-negative {
  border-color: var(--pg-negative-border);
}

.option-rank-badge {
  color: var(--pg-ink-muted);
  border-color: var(--pg-border-subtle);
}

.winner-badge {
  background: var(--pg-teal);
  color: #ffffff;
  border-radius: 999px;
}

.leverage-playground.is-dark .winner-badge,
body.body--dark .leverage-playground .winner-badge {
  color: #0b1412;
}

.leverage-score--positive {
  color: var(--pg-teal);
}

.leverage-score--negative {
  color: var(--pg-negative);
}

.leverage-score--neutral {
  color: var(--pg-ink-muted);
}

.leverage-bar-track {
  width: 100%;
  height: 8px;
  border-radius: 999px;
  background-color: var(--pg-track);
  overflow: hidden;
}

.leverage-bar-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 0.24s cubic-bezier(0.22, 1, 0.36, 1), background-color 0.2s ease;
}

.bar-fill--positive {
  background-color: var(--pg-teal);
}

.bar-fill--negative {
  background-color: var(--pg-negative);
}

.bar-fill--neutral {
  background-color: var(--pg-ink-muted);
}

.metrics-breakdown {
  color: var(--pg-ink-muted);
}

.playground-insight {
  background: var(--pg-teal-soft);
  color: var(--pg-ink);
  border: 1px solid var(--pg-border);
  border-radius: 12px;
}

.playground-insight-icon {
  color: var(--pg-teal);
}

.playground-cta-actions {
  flex-wrap: wrap;
  gap: 10px 14px;
}

.playground-inline-link {
  color: var(--pg-teal);
  text-decoration: none;
  padding: 6px 4px;
}

.playground-inline-link:hover {
  text-decoration: underline;
}

.playground-inline-link:focus-visible {
  outline: 2px solid var(--pg-teal);
  outline-offset: 2px;
  border-radius: 4px;
}

.playground-create-btn {
  background: var(--pg-teal);
  color: #ffffff;
  border-radius: 10px;
  min-height: 42px;
  padding: 0 18px;
  font-weight: 600;
  transition: background-color 0.2s ease, transform 0.15s ease;
}

.playground-create-btn:hover {
  background: var(--pg-teal-deep);
  transform: translateY(-1px);
}

.playground-create-btn:focus-visible {
  outline: 2px solid var(--pg-teal);
  outline-offset: 2px;
}

.leverage-playground.is-dark .playground-create-btn,
body.body--dark .leverage-playground .playground-create-btn {
  color: #0b1412;
}

@media (max-width: 599px) {
  .leverage-playground {
    padding: 16px;
    border-radius: 14px;
  }

  .playground-cta-actions {
    justify-content: flex-start;
    width: 100%;
  }

  .playground-create-btn {
    width: 100%;
    padding: 8px 16px;
    line-height: 1.3;
  }
}

@media (prefers-reduced-motion: reduce) {
  .scenario-pill,
  .option-card,
  .leverage-bar-fill,
  .playground-create-btn {
    transition: none;
  }

  .playground-create-btn:hover {
    transform: none;
  }
}
</style>
