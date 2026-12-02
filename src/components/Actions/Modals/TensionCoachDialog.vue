<template>
  <q-card :flat="embedded" :style="embedded ? 'width: 100%;' : 'width: 880px; max-width: 95vw;'">
    <modal-header v-if="!embedded">{{ $t("tensionCoachTitle") }}</modal-header>

    <q-card-section class="q-pb-sm">
      <!-- Progressive 3-step indicator -->
      <div
        class="row items-center q-gutter-sm q-mb-md"
        data-testid="tension-coach-steps"
      >
        <q-chip
          dense
          :color="step === 'input' ? 'primary' : 'grey-3'"
          :text-color="step === 'input' ? 'white' : 'grey-8'"
          icon="edit_note"
        >
          1. {{ $t("tensionCoachStepInput") }}
        </q-chip>
        <q-icon name="chevron_right" color="grey-5" />
        <q-chip
          dense
          :color="step === 'confirm' ? 'primary' : 'grey-3'"
          :text-color="step === 'confirm' ? 'white' : 'grey-8'"
          icon="fact_check"
        >
          2. {{ $t("tensionCoachStepConfirm") }}
        </q-chip>
        <q-icon name="chevron_right" color="grey-5" />
        <q-chip
          dense
          :color="step === 'proposals' ? 'primary' : 'grey-3'"
          :text-color="step === 'proposals' ? 'white' : 'grey-8'"
          icon="auto_awesome"
        >
          3. {{ $t("tensionCoachStepProposals") }}
        </q-chip>
      </div>

      <!-- STEP 1: Raw Tension Input -->
      <div v-if="step === 'input'" class="q-gutter-md">
        <q-banner dense rounded class="bg-blue-1 text-grey-9">
          <template v-slot:avatar>
            <q-icon name="psychology" color="primary" />
          </template>
          <div class="text-body2">{{ $t("tensionCoachIntro") }}</div>
        </q-banner>

        <q-input
          v-model="rawTension"
          filled
          type="textarea"
          rows="4"
          autogrow
          counter
          maxlength="4000"
          :label="$t('tensionCoachInputLabel')"
          :placeholder="$t('tensionCoachInputPlaceholder')"
          data-testid="tension-raw-input"
          @keydown.enter.ctrl="refineRawTension"
        />

        <div class="row justify-end q-gutter-sm">
          <q-btn
            v-if="!embedded"
            flat
            no-caps
            :label="$t('Cancel')"
            v-close-popup
          />
          <q-btn
            unelevated
            no-caps
            color="primary"
            icon="auto_awesome"
            :label="$t('tensionCoachRefineBtn')"
            :loading="isRefining"
            :disable="!rawTension.trim()"
            data-testid="tension-refine-btn"
            @click="refineRawTension"
          />
        </div>
      </div>

      <!-- STEP 2: Interactive Confirmation Card (What Is vs What Could Be) -->
      <div v-else-if="step === 'confirm'" class="q-gutter-md">
        <q-card bordered flat class="bg-grey-1" data-testid="tension-confirmation-card">
          <q-card-section class="q-gutter-md">
            <div class="text-subtitle1 text-weight-bold text-primary row items-center">
              <q-icon name="balance" class="q-mr-xs" />
              {{ $t("tensionCoachConfirmCardTitle") }}
            </div>

            <div class="row q-col-gutter-md">
              <div class="col-12 col-md-6">
                <q-input
                  v-model="confirmedWhatIs"
                  filled
                  type="textarea"
                  autogrow
                  :label="$t('tensionCoachWhatIsLabel')"
                  bg-color="white"
                  data-testid="tension-what-is-input"
                />
              </div>
              <div class="col-12 col-md-6">
                <q-input
                  v-model="confirmedWhatCouldBe"
                  filled
                  type="textarea"
                  autogrow
                  :label="$t('tensionCoachWhatCouldBeLabel')"
                  bg-color="white"
                  data-testid="tension-what-could-be-input"
                />
              </div>
            </div>

            <q-input
              v-model="confirmedCoreTension"
              filled
              type="textarea"
              autogrow
              :label="$t('tensionCoachCoreLabel')"
              bg-color="white"
              data-testid="tension-core-input"
            />

            <q-banner
              v-if="coachingNote"
              dense
              rounded
              class="bg-amber-1 text-grey-9"
              data-testid="tension-coaching-note"
            >
              <template v-slot:avatar>
                <q-icon name="tips_and_updates" color="amber-9" />
              </template>
              <div class="text-caption">{{ coachingNote }}</div>
            </q-banner>

            <!-- Causal Factor Graph Leverage Points -->
            <div v-if="suggestedLeveragePoints.length" data-testid="tension-leverage-chips">
              <div class="text-caption text-weight-bold text-grey-8 q-mb-xs">
                {{ $t("tensionCoachLeveragePointsTitle") }}
              </div>
              <div class="column q-gutter-xs">
                <q-chip
                  v-for="lp in suggestedLeveragePoints"
                  :key="lp.factorSymbol"
                  clickable
                  :outline="!isLeverageSelected(lp.factorSymbol)"
                  :color="isLeverageSelected(lp.factorSymbol) ? 'primary' : 'grey-6'"
                  :text-color="isLeverageSelected(lp.factorSymbol) ? 'white' : 'grey-9'"
                  :icon="isLeverageSelected(lp.factorSymbol) ? 'check_circle' : 'radio_button_unchecked'"
                  :data-testid="`tension-leverage-chip-${lp.factorSymbol}`"
                  @click="toggleLeverageSymbol(lp.factorSymbol)"
                >
                  <span class="text-weight-medium">{{ lp.factorName }}</span>
                  <span class="q-ml-xs text-caption">({{ lp.roleInTension }})</span>
                  <q-tooltip v-if="lp.leverageRationale" max-width="320px">
                    {{ lp.leverageRationale }}
                  </q-tooltip>
                </q-chip>
              </div>
            </div>
          </q-card-section>
        </q-card>

        <div class="row justify-between items-center">
          <q-btn
            flat
            no-caps
            color="grey-7"
            icon="arrow_back"
            :label="$t('tensionCoachEditRawBtn')"
            data-testid="tension-back-to-input-btn"
            @click="step = 'input'"
          />
          <div class="q-gutter-sm">
            <q-btn
              v-if="!embedded"
              flat
              no-caps
              :label="$t('Cancel')"
              v-close-popup
            />
            <q-btn
              unelevated
              no-caps
              color="primary"
              icon="auto_awesome"
              :label="$t('tensionCoachConfirmAndProposeBtn')"
              :loading="isProposing"
              :disable="!canConfirmTension"
              data-testid="tension-confirm-btn"
              @click="confirmAndProposeActions"
            />
          </div>
        </div>
      </div>

      <!-- STEP 3: Candidate Action Proposals -->
      <div v-else class="q-gutter-md">
        <q-banner dense rounded class="bg-blue-1 text-grey-9">
          <template v-slot:avatar>
            <q-icon name="hub" color="primary" />
          </template>
          <div class="text-subtitle2 text-weight-bold">{{ confirmedCoreTension }}</div>
          <div v-if="proposalSummary" class="text-caption text-grey-8 q-mt-xs">
            {{ proposalSummary }}
          </div>
        </q-banner>

        <div class="column q-gutter-md">
          <q-card
            v-for="(candidate, idx) in candidates"
            :key="candidate.id || idx"
            bordered
            flat
            :data-testid="`tension-candidate-card-${idx}`"
          >
            <q-card-section class="q-gutter-sm">
              <div class="row items-start justify-between no-wrap">
                <div class="row items-center q-gutter-xs">
                  <q-checkbox
                    v-model="candidate.selected"
                    :disable="candidate.added"
                    :data-testid="`tension-candidate-select-${idx}`"
                  />
                  <div>
                    <div class="text-subtitle1 text-weight-bold">
                      {{ candidate.proposal.title }}
                    </div>
                    <div class="text-body2 text-grey-8">
                      {{ candidate.proposal.summary }}
                    </div>
                  </div>
                </div>
                <q-badge
                  v-if="candidate.added"
                  color="positive"
                  text-color="white"
                  :data-testid="`tension-candidate-added-${idx}`"
                >
                  {{ $t("tensionCoachActionAddedBadge") }}
                </q-badge>
              </div>

              <!-- Causal Leverage Point & Path -->
              <div class="bg-grey-1 q-pa-sm rounded-borders">
                <div class="row items-center q-gutter-xs q-mb-xs">
                  <q-icon name="account_tree" color="secondary" size="xs" />
                  <span class="text-caption text-weight-bold text-secondary">
                    {{ $t("tensionCoachCausalLeverageLabel") }}:
                  </span>
                  <q-badge
                    v-for="sym in candidate.targetFactorSymbols"
                    :key="sym"
                    outline
                    color="secondary"
                    :label="factorLabelForSymbol(sym)"
                  />
                </div>
                <div v-if="candidate.leveragePointSummary" class="text-caption text-grey-9">
                  {{ candidate.leveragePointSummary }}
                </div>
                <div
                  v-if="candidate.causalPath"
                  class="text-caption text-grey-7 q-mt-xs"
                  :data-testid="`tension-candidate-causal-path-${idx}`"
                >
                  {{ candidate.causalPath }}
                </div>
              </div>

              <!-- Effort, Spending & Formula Impacts -->
              <div class="row q-col-gutter-md text-caption">
                <div class="col-6 col-sm-4">
                  <span class="text-grey-7">{{ $t("estEffortHrsLabel") }}:</span>
                  <span class="text-weight-bold q-ml-xs">
                    {{ candidate.proposal.estEffortHrs ?? 0 }} workhours
                  </span>
                </div>
                <div class="col-6 col-sm-4">
                  <span class="text-grey-7">{{ $t("estSpendingLabel") }}:</span>
                  <span class="text-weight-bold q-ml-xs">
                    {{ candidate.proposal.estSpending ?? 0 }} {{ currentCurrency }}
                  </span>
                </div>
                <div class="col-12 col-sm-4">
                  <span class="text-grey-7">{{ $t("factorImpactsTitle") }}:</span>
                  <span class="text-weight-bold q-ml-xs">
                    {{ (candidate.proposal.impacts || []).length }}
                  </span>
                </div>
              </div>

              <div
                v-if="candidate.proposal.impacts && candidate.proposal.impacts.length"
                class="q-pl-sm"
              >
                <div
                  v-for="(imp, impIdx) in candidate.proposal.impacts"
                  :key="impIdx"
                  class="text-caption text-grey-8"
                >
                  • <span class="text-weight-medium">{{ imp.factorName || imp.factorSymbol }}</span>
                  {{ imp.operation }} {{ imp.operand }}
                  <span v-if="imp.thenText" class="text-grey-6"> — {{ imp.thenText }}</span>
                </div>
              </div>

              <!-- Inline Customization -->
              <q-expansion-item
                dense
                switch-toggle-side
                icon="tune"
                :label="$t('tensionCoachCustomizeProposal')"
                :data-testid="`tension-candidate-customize-${idx}`"
              >
                <div class="q-pa-sm q-gutter-sm bg-grey-1 rounded-borders">
                  <q-input
                    v-model="candidate.proposal.title"
                    dense
                    filled
                    bg-color="white"
                    :label="$t('actionProposalTitle')"
                  />
                  <div class="row q-col-gutter-sm">
                    <div class="col-6">
                      <q-input
                        v-model.number="candidate.proposal.estEffortHrs"
                        type="number"
                        dense
                        filled
                        bg-color="white"
                        :label="$t('estEffortHrsLabel')"
                        suffix="workhours"
                      />
                    </div>
                    <div class="col-6">
                      <q-input
                        v-model.number="candidate.proposal.estSpending"
                        type="number"
                        dense
                        filled
                        bg-color="white"
                        :label="$t('estSpendingLabel')"
                        :suffix="currentCurrency"
                      />
                    </div>
                  </div>
                  <div
                    v-for="(imp, impIdx) in candidate.proposal.impacts"
                    :key="impIdx"
                    class="row q-col-gutter-xs items-center"
                  >
                    <div class="col-12 col-sm-4">
                      <q-select
                        v-model="imp.nodeId"
                        :options="factorOptions"
                        emit-value
                        map-options
                        dense
                        filled
                        bg-color="white"
                        :label="$t('impactFactorCol')"
                      />
                    </div>
                    <div class="col-3 col-sm-2">
                      <q-select
                        v-model="imp.operation"
                        :options="operationOptions"
                        emit-value
                        map-options
                        dense
                        filled
                        bg-color="white"
                        :label="$t('impactOperationCol')"
                      />
                    </div>
                    <div class="col-5 col-sm-3">
                      <q-input
                        v-model="imp.operand"
                        dense
                        filled
                        bg-color="white"
                        :label="$t('impactValueCol')"
                      />
                    </div>
                    <div class="col-4 col-sm-3">
                      <q-select
                        v-model="imp.durationType"
                        :options="durationTypeOptions"
                        emit-value
                        map-options
                        dense
                        filled
                        bg-color="white"
                        :label="$t('impactDurationCol')"
                      />
                    </div>
                  </div>
                </div>
              </q-expansion-item>

              <div class="row justify-end">
                <q-btn
                  flat
                  dense
                  no-caps
                  color="primary"
                  icon="add_circle_outline"
                  :label="candidate.added ? $t('tensionCoachActionAddedBadge') : $t('tensionCoachAddSingleBtn')"
                  :disable="candidate.added || isSaving"
                  :data-testid="`tension-create-single-${idx}`"
                  @click="createSingleAction(idx)"
                />
              </div>
            </q-card-section>
          </q-card>
        </div>

        <div class="row justify-between items-center q-mt-md">
          <q-btn
            flat
            no-caps
            color="grey-7"
            icon="arrow_back"
            :label="$t('tensionCoachBackToTensionBtn')"
            data-testid="tension-back-to-confirm-btn"
            @click="step = 'confirm'"
          />
          <div class="q-gutter-sm">
            <q-btn
              flat
              no-caps
              :label="$t('Close')"
              @click="$emit('close')"
            />
            <q-btn
              unelevated
              no-caps
              color="primary"
              icon="check"
              :label="$t('tensionCoachAddSelectedBtn')"
              :loading="isSaving"
              :disable="!hasSelectedPendingCandidates"
              data-testid="tension-create-selected-btn"
              @click="createSelectedActions"
            />
          </div>
        </div>
      </div>
    </q-card-section>
  </q-card>
</template>

<script>
import { pickState, pickActions } from "@/store/pinia-helpers";
import { useOrgsStore } from "@/store/store-orgs";
import { useModelStore } from "@/store/store-model";
import { useActionsStore } from "@/store/store-actions";
import ModalHeader from "@/components/Shared/ModalComponents/ModalHeader.vue";
import { logger } from "@/utils/logger";
import {
  requestTensionRefinement,
  requestTensionActionCandidates,
  heuristicRefineTension,
  heuristicProposeTensionActions,
  compileTensionCandidateAction
} from "@/utils/util-tensionCoach";

export default {
  name: "TensionCoachDialog",
  components: {
    "modal-header": ModalHeader
  },
  props: {
    initialTension: {
      type: String,
      default: ""
    },
    embedded: {
      type: Boolean,
      default: false
    }
  },
  emits: ["close", "actions-created"],
  data() {
    return {
      step: "input",
      rawTension: this.initialTension || "",
      confirmedWhatIs: "",
      confirmedWhatCouldBe: "",
      confirmedCoreTension: "",
      coachingNote: "",
      suggestedLeveragePoints: [],
      selectedLeverageSymbols: [],
      proposalSummary: "",
      candidates: [],
      usedFallback: false,
      isRefining: false,
      isProposing: false,
      isSaving: false,
      operationOptions: [
        { label: "+", value: "+" },
        { label: "−", value: "-" },
        { label: "×", value: "*" },
        { label: "÷", value: "/" },
        { label: "=", value: "=" }
      ],
      durationTypeOptions: [
        { label: "forever", value: "forever" },
        { label: "just once", value: "just_once" },
        { label: "for period of", value: "for_period" },
        { label: "with half life of", value: "with_half_life" }
      ]
    };
  },
  computed: {
    ...pickState(useOrgsStore, ["currentOrg"]),
    ...pickState(useModelStore, ["currentModel"]),
    ...pickState(useModelStore, { nodes: "nodesList" }),

    currentCurrency() {
      return this.currentOrg?.currency || "USD";
    },
    canConfirmTension() {
      return Boolean(
        this.confirmedWhatIs.trim() &&
          this.confirmedWhatCouldBe.trim() &&
          this.confirmedCoreTension.trim()
      );
    },
    hasSelectedPendingCandidates() {
      return this.candidates.some((c) => c.selected && !c.added);
    },
    factorOptions() {
      if (!this.nodes) return [];
      return this.nodes.map((n) => ({
        label: `${n.name} (${n.symbol})`,
        value: n.id,
        symbol: n.symbol
      }));
    }
  },
  methods: {
    ...pickActions(useActionsStore, ["addAction"]),

    isLeverageSelected(symbol) {
      return this.selectedLeverageSymbols.includes(symbol);
    },

    toggleLeverageSymbol(symbol) {
      if (this.isLeverageSelected(symbol)) {
        this.selectedLeverageSymbols = this.selectedLeverageSymbols.filter((s) => s !== symbol);
      } else {
        this.selectedLeverageSymbols = [...this.selectedLeverageSymbols, symbol];
      }
    },

    factorLabelForSymbol(symbol) {
      const node = (this.nodes || []).find((n) => n.symbol === symbol);
      return node?.name ? `${node.name} (${symbol})` : symbol;
    },

    notify(options) {
      if (this.$q && typeof this.$q.notify === "function") {
        this.$q.notify(options);
      }
    },

    async refineRawTension() {
      const trimmed = (this.rawTension || "").trim();
      if (!trimmed) return;
      this.isRefining = true;
      this.usedFallback = false;

      const orgId = this.currentOrg?.id || this.$route?.params?.orgId || "";
      const modelId = this.currentModel?.id || this.$route?.params?.modelId || "";

      try {
        let refined = null;
        if (orgId && modelId) {
          try {
            const res = await requestTensionRefinement({
              orgId,
              modelId,
              rawTension: trimmed
            });
            refined = res?.refined || null;
          } catch (err) {
            logger.warn("refineTension callable unavailable, using heuristic fallback", {
              action: "refineTension",
              error: err?.message
            });
            this.usedFallback = true;
            this.notify({
              message: this.$t("tensionCoachHeuristicNotice"),
              color: "secondary",
              icon: "lightbulb",
              timeout: 3000
            });
          }
        } else {
          this.usedFallback = true;
        }

        if (!refined) {
          refined = heuristicRefineTension(trimmed, this.nodes || [], this.currentOrg);
        }

        this.confirmedWhatIs = refined.whatIs || "";
        this.confirmedWhatCouldBe = refined.whatCouldBe || "";
        this.confirmedCoreTension = refined.coreTension || "";
        this.coachingNote = refined.coachingNote || "";
        this.suggestedLeveragePoints = Array.isArray(refined.suggestedLeveragePoints)
          ? refined.suggestedLeveragePoints
          : [];
        this.selectedLeverageSymbols = this.suggestedLeveragePoints
          .map((lp) => lp.factorSymbol)
          .filter(Boolean);
        this.step = "confirm";
      } catch (err) {
        logger.error("Failed to refine tension", { action: "refineTension", error: err?.message });
        this.notify({
          message: err?.message || "Failed to refine tension",
          color: "negative"
        });
      } finally {
        this.isRefining = false;
      }
    },

    normalizeCandidateImpacts(candidate) {
      const nodeMap = new Map();
      for (const n of this.nodes || []) {
        if (n.symbol) nodeMap.set(n.symbol, n.id);
        if (n.name) nodeMap.set(n.name, n.id);
      }
      const impacts = (candidate.proposal?.impacts || []).map((imp) => {
        let nodeId = imp.nodeId;
        if (!nodeId && imp.factorSymbol && nodeMap.has(imp.factorSymbol)) {
          nodeId = nodeMap.get(imp.factorSymbol);
        }
        if (!nodeId && imp.factorName && nodeMap.has(imp.factorName)) {
          nodeId = nodeMap.get(imp.factorName);
        }
        if (!nodeId && this.nodes && this.nodes[0]) {
          nodeId = this.nodes[0].id;
        }
        return { ...imp, nodeId };
      });
      return {
        ...candidate,
        selected: true,
        added: false,
        proposal: {
          ...candidate.proposal,
          impacts
        }
      };
    },

    async confirmAndProposeActions() {
      if (!this.canConfirmTension) return;
      this.isProposing = true;

      const orgId = this.currentOrg?.id || this.$route?.params?.orgId || "";
      const modelId = this.currentModel?.id || this.$route?.params?.modelId || "";
      const confirmedPayload = {
        whatIs: this.confirmedWhatIs.trim(),
        whatCouldBe: this.confirmedWhatCouldBe.trim(),
        coreTension: this.confirmedCoreTension.trim(),
        targetLeverageSymbols: [...this.selectedLeverageSymbols]
      };

      try {
        let reply = null;
        if (orgId && modelId) {
          try {
            const res = await requestTensionActionCandidates({
              orgId,
              modelId,
              ...confirmedPayload
            });
            if (Array.isArray(res?.candidates) && res.candidates.length > 0) {
              reply = res;
            }
          } catch (err) {
            logger.warn("proposeTensionActions callable unavailable, using heuristic fallback", {
              action: "proposeTensionActions",
              error: err?.message
            });
            this.usedFallback = true;
            this.notify({
              message: this.$t("tensionCoachHeuristicNotice"),
              color: "secondary",
              icon: "lightbulb",
              timeout: 3000
            });
          }
        } else {
          this.usedFallback = true;
        }

        if (!reply) {
          reply = heuristicProposeTensionActions(
            confirmedPayload,
            this.nodes || [],
            this.currentOrg
          );
        }

        this.proposalSummary = reply.summary || "";
        this.candidates = (reply.candidates || []).map((c) => this.normalizeCandidateImpacts(c));
        this.step = "proposals";
      } catch (err) {
        logger.error("Failed to propose tension actions", {
          action: "proposeTensionActions",
          error: err?.message
        });
        this.notify({
          message: err?.message || "Failed to propose action candidates",
          color: "negative"
        });
      } finally {
        this.isProposing = false;
      }
    },

    async persistCandidate(idx) {
      const candidate = this.candidates[idx];
      if (!candidate || candidate.added) return null;
      const title = candidate.proposal?.title?.trim();
      if (!title) {
        this.notify({ message: "Action title is required", color: "negative" });
        return null;
      }

      const orgId = this.currentOrg?.id || this.$route?.params?.orgId || "";
      const confirmedTension = {
        whatIs: this.confirmedWhatIs.trim(),
        whatCouldBe: this.confirmedWhatCouldBe.trim(),
        coreTension: this.confirmedCoreTension.trim()
      };
      const compiled = compileTensionCandidateAction(
        candidate,
        confirmedTension,
        this.nodes || [],
        orgId
      );
      await this.addAction(compiled);
      candidate.added = true;
      return compiled;
    },

    async createSingleAction(idx) {
      this.isSaving = true;
      try {
        const compiled = await this.persistCandidate(idx);
        if (compiled) {
          this.notify({
            message: this.$t("actionCreatedSuccess"),
            color: "positive",
            icon: "check"
          });
          this.$emit("actions-created", [compiled]);
        }
      } catch (err) {
        logger.error("Error adding single tension action", { error: err?.message });
        this.notify({
          message: err?.message || "Error saving action",
          color: "negative"
        });
      } finally {
        this.isSaving = false;
      }
    },

    async createSelectedActions() {
      const indices = this.candidates
        .map((c, idx) => (c.selected && !c.added ? idx : -1))
        .filter((idx) => idx >= 0);
      if (!indices.length) return;

      this.isSaving = true;
      const created = [];
      try {
        for (const idx of indices) {
          const compiled = await this.persistCandidate(idx);
          if (compiled) created.push(compiled);
        }
        if (created.length) {
          this.notify({
            message: this.$t("tensionCoachActionsCreatedSuccess", { count: created.length }),
            color: "positive",
            icon: "check"
          });
          this.$emit("actions-created", created);
          this.$emit("close");
        }
      } catch (err) {
        logger.error("Error adding selected tension actions", { error: err?.message });
        this.notify({
          message: err?.message || "Error saving actions",
          color: "negative"
        });
      } finally {
        this.isSaving = false;
      }
    }
  }
};
</script>
