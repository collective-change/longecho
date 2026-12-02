<template>
  <q-dialog :model-value="modelValue" @update:model-value="$emit('update:modelValue', $event)">
    <q-card style="min-width: 660px; max-width: 920px; width: 100%">
      <q-card-section class="row items-center justify-between q-pb-none">
        <div class="row items-center text-h6 text-primary">
          <q-icon name="straighten" class="q-mr-sm" size="24px" />
          {{ $t("customUnitConversionsTitle") }}
        </div>
        <q-btn flat round dense icon="close" v-close-popup />
      </q-card-section>

      <q-card-section class="q-pt-sm">
        <div class="text-body2 text-grey-8 q-mb-sm">
          {{ $t("customUnitConversionsHelp") }}
        </div>

        <q-banner v-if="readOnly" dense rounded class="bg-blue-1 text-primary q-mb-md">
          <template v-slot:avatar>
            <q-icon name="visibility" color="primary" />
          </template>
          {{ $t("stakeholderViewerNotice") }}
        </q-banner>

        <!-- Add / Edit Conversion Form (for editors only) -->
        <q-card v-if="!readOnly" flat bordered class="q-pa-md bg-grey-1 q-mb-md">
          <div class="text-subtitle2 text-weight-bold q-mb-sm text-grey-9">
            {{ isEditing ? $t("editConversionBtn") : $t("addConversionBtn") }}
          </div>
          <q-form @submit.prevent="saveConversion" ref="conversionForm">
            <div class="row q-col-gutter-sm items-start">
              <div class="col-12 col-sm-3">
                <q-input
                  v-model.trim="form.fromUnit"
                  :label="$t('conversionFromUnitLabel')"
                  dense
                  filled
                  class="font-mono"
                  placeholder="e.g. box, FTE"
                  data-testid="conversion-from-input"
                />
              </div>

              <div class="col-12 col-sm-2">
                <q-input
                  v-model="form.ratio"
                  :label="$t('conversionRatioLabel')"
                  type="number"
                  step="any"
                  dense
                  filled
                  placeholder="e.g. 12"
                  data-testid="conversion-ratio-input"
                />
              </div>

              <div class="col-12 col-sm-3">
                <q-input
                  v-model.trim="form.toUnit"
                  :label="$t('conversionToUnitLabel')"
                  dense
                  filled
                  class="font-mono"
                  placeholder="e.g. count, workhours"
                  data-testid="conversion-to-input"
                />
              </div>

              <div class="col-12 col-sm-4">
                <q-input
                  v-model="form.aliasesInput"
                  :label="$t('conversionAliasesLabel')"
                  dense
                  filled
                  class="font-mono"
                  placeholder="e.g. boxes"
                  data-testid="conversion-aliases-input"
                />
              </div>
            </div>

            <!-- Instant Live Preview -->
            <q-banner
              v-if="livePreview && formValidation.valid"
              dense
              rounded
              class="bg-blue-1 text-grey-9 q-mt-sm"
              data-testid="conversion-preview-banner"
            >
              <template v-slot:avatar>
                <q-icon name="preview" color="primary" />
              </template>
              <div class="text-caption text-weight-bold text-primary">
                {{ $t("conversionPreviewTitle") }}
              </div>
              <div class="text-body2 font-mono">
                {{ livePreview.baseEquation }}
                <span v-if="livePreview.inverseEquation" class="text-grey-7 q-ml-md">
                  ({{ livePreview.inverseEquation }})
                </span>
              </div>
              <div class="text-caption text-grey-8 q-mt-xs">
                <span class="text-weight-medium">{{ $t("conversionPreviewExampleLabel") }}:</span>
                <span class="font-mono q-ml-xs">{{ livePreview.sampleCrossAdd }}</span>
              </div>
            </q-banner>

            <!-- Validation Errors Banner -->
            <q-banner
              v-if="showValidationErrors && !formValidation.valid"
              dense
              rounded
              class="bg-red-1 text-negative q-mt-sm"
              data-testid="conversion-error-banner"
            >
              <template v-slot:avatar>
                <q-icon name="error_outline" color="negative" />
              </template>
              <div v-for="(msg, idx) in visibleErrorMessages" :key="idx" class="text-body2">
                {{ msg }}
              </div>
            </q-banner>

            <div class="row justify-end q-mt-sm q-gutter-sm">
              <q-btn
                v-if="isEditing"
                flat
                dense
                no-caps
                color="grey-7"
                :label="$t('Cancel')"
                @click="cancelEditing"
              />
              <q-btn
                type="submit"
                color="primary"
                unelevated
                no-caps
                :icon="isEditing ? 'check' : 'add'"
                :label="isEditing ? $t('editConversionBtn') : $t('addConversionBtn')"
                data-testid="save-conversion-btn"
              />
            </div>
          </q-form>
        </q-card>

        <!-- Search Bar & Count -->
        <div class="row items-center justify-between q-mb-sm">
          <div class="row items-center q-gutter-x-sm">
            <span class="text-subtitle2 text-weight-bold">{{ $t("customUnitConversionsTitle") }}</span>
            <q-badge color="primary" class="q-px-sm">
              {{ conversionsList.length }}
            </q-badge>
          </div>

          <div style="min-width: 220px">
            <q-input
              v-model="searchQuery"
              dense
              filled
              clearable
              :placeholder="$t('conversionSearchPlaceholder')"
            >
              <template v-slot:append>
                <q-icon name="search" />
              </template>
            </q-input>
          </div>
        </div>

        <!-- Conversions Table -->
        <q-table
          :rows="filteredConversions"
          :columns="columns"
          row-key="fromUnit"
          dense
          flat
          bordered
          :pagination="{ rowsPerPage: 10 }"
          :no-data-label="$t('noCustomUnitConversions')"
        >
          <template v-slot:body-cell-fromUnit="props">
            <q-td :props="props">
              <q-chip
                dense
                color="blue-1"
                text-color="primary"
                class="font-mono text-weight-bold cursor-pointer"
                icon="straighten"
                @click="copySnippet(props.row.fromUnit)"
              >
                {{ props.row.fromUnit }}
                <q-tooltip>{{ $t("clickToCopy") }}</q-tooltip>
              </q-chip>
            </q-td>
          </template>

          <template v-slot:body-cell-definition="props">
            <q-td :props="props" class="font-mono">
              1 {{ props.row.fromUnit }} = {{ props.row.ratio }} {{ props.row.toUnit }}
            </q-td>
          </template>

          <template v-slot:body-cell-aliases="props">
            <q-td :props="props">
              <template v-if="props.row.aliases && props.row.aliases.length">
                <q-chip
                  v-for="alias in props.row.aliases"
                  :key="alias"
                  dense
                  color="grey-2"
                  text-color="grey-9"
                  class="font-mono q-mr-xs"
                >
                  {{ alias }}
                </q-chip>
              </template>
              <span v-else class="text-grey-6">-</span>
            </q-td>
          </template>

          <template v-slot:body-cell-actions="props">
            <q-td :props="props" class="text-right">
              <q-btn
                v-if="!readOnly"
                flat
                round
                dense
                color="primary"
                icon="edit"
                size="sm"
                @click="startEditing(props.row)"
              >
                <q-tooltip>{{ $t("editConversionBtn") }}</q-tooltip>
              </q-btn>
              <q-btn
                v-if="!readOnly"
                flat
                round
                dense
                color="negative"
                icon="delete"
                size="sm"
                @click="confirmDelete(props.row.fromUnit)"
              >
                <q-tooltip>{{ $t("deleteConversionBtn") }}</q-tooltip>
              </q-btn>
            </q-td>
          </template>
        </q-table>
      </q-card-section>

      <q-card-actions align="right" class="q-pa-md">
        <q-btn flat :label="$t('Close')" color="primary" v-close-popup no-caps />
      </q-card-actions>
    </q-card>
  </q-dialog>
</template>

<script>
import { pickActions, pickState } from "@/store/pinia-helpers";
import { useModelStore } from "@/store/store-model";
import { useOrgsStore } from "@/store/store-orgs";
import { useAdHocDocsStore } from "@/store/store-adHocDocs";
import { copyToClipboard, Notify } from "quasar";
import {
  parseAliasesInput,
  normalizeCustomUnitConversion,
  normalizeCustomUnitConversions,
  validateSingleConversionRule,
  formatConversionPreview
} from "@/utils/customUnitConversions";

const ERROR_KEY_BY_CODE = {
  from_unit_required: "conversionErrFromRequired",
  from_unit_invalid: "conversionErrFromInvalid",
  from_unit_reserved: "conversionErrFromReserved",
  from_unit_duplicate: "conversionErrFromDuplicate",
  to_unit_required: "conversionErrToRequired",
  to_unit_invalid: "conversionErrToInvalid",
  ratio_invalid: "conversionErrRatioInvalid",
  alias_invalid: "conversionErrAliasInvalid",
  alias_reserved: "conversionErrAliasReserved",
  alias_collision: "conversionErrAliasCollision",
  self_cycle: "conversionErrSelfCycle",
  cycle_detected: "conversionErrCycle"
};

const REQUIRED_ERROR_CODES = new Set([
  "from_unit_required",
  "to_unit_required"
]);

export default {
  props: {
    modelValue: {
      type: Boolean,
      default: false
    },
    model: {
      type: Object,
      default: () => ({})
    },
    readOnly: {
      type: Boolean,
      default: false
    }
  },
  emits: ["update:modelValue"],
  data() {
    return {
      searchQuery: "",
      isEditing: false,
      editingFromUnit: "",
      submittedOnce: false,
      form: {
        fromUnit: "",
        ratio: "",
        toUnit: "",
        aliasesInput: ""
      }
    };
  },
  computed: {
    ...pickState(useOrgsStore, ["currentOrg"]),
    ...pickState(useAdHocDocsStore, ["exchangeRates"]),
    knownCurrencyUnits() {
      return new Set(
        [
          this.currentOrg?.currency,
          this.model?.currency,
          this.exchangeRates?.base,
          ...Object.keys(this.exchangeRates?.rates || {})
        ].filter(Boolean)
      );
    },
    modelId() {
      return this.model?.id || this.$route?.params?.modelId || this.$route?.params?.orgId || "";
    },
    conversionsList() {
      return normalizeCustomUnitConversions(this.model?.customUnitConversions);
    },
    filteredConversions() {
      if (!this.searchQuery || !this.searchQuery.trim()) {
        return this.conversionsList;
      }
      const q = this.searchQuery.trim().toLowerCase();
      return this.conversionsList.filter(
        c =>
          c.fromUnit.toLowerCase().includes(q) ||
          c.toUnit.toLowerCase().includes(q) ||
          (c.aliases || []).some(a => a.toLowerCase().includes(q))
      );
    },
    candidateRule() {
      return normalizeCustomUnitConversion({
        fromUnit: this.form.fromUnit,
        toUnit: this.form.toUnit,
        ratio: this.form.ratio,
        aliases: parseAliasesInput(this.form.aliasesInput)
      });
    },
    formValidation() {
      return validateSingleConversionRule(this.candidateRule, this.conversionsList, {
        editingFromUnit: this.isEditing ? this.editingFromUnit : null,
        extraKnownUnits: this.knownCurrencyUnits
      });
    },
    livePreview() {
      return formatConversionPreview(this.candidateRule);
    },
    visibleErrors() {
      const errs = this.formValidation.errors || [];
      if (this.submittedOnce) return errs;
      return errs.filter(err => {
        if (REQUIRED_ERROR_CODES.has(err.code)) return false;
        if (
          err.code === "ratio_invalid" &&
          (this.form.ratio === "" || this.form.ratio === null || this.form.ratio === undefined)
        ) {
          return false;
        }
        return true;
      });
    },
    showValidationErrors() {
      return this.visibleErrors.length > 0;
    },
    visibleErrorMessages() {
      return this.visibleErrors.map(err => {
        const key = ERROR_KEY_BY_CODE[err.code];
        const base = key && this.$t ? this.$t(key) : err.message;
        if (err.code === "cycle_detected" && Array.isArray(err.cycle) && err.cycle.length > 0) {
          return `${base}: ${err.cycle.join(" -> ")}`;
        }
        return base;
      });
    },
    columns() {
      return [
        {
          name: "fromUnit",
          required: true,
          label: this.$t ? this.$t("conversionFromUnitLabel") : "Custom unit",
          align: "left",
          field: "fromUnit",
          sortable: true
        },
        {
          name: "definition",
          label: this.$t ? this.$t("conversionDefinitionCol") : "Definition",
          align: "left",
          field: "toUnit"
        },
        {
          name: "aliases",
          label: this.$t ? this.$t("conversionAliasesCol") : "Aliases",
          align: "left",
          field: "aliases"
        },
        {
          name: "actions",
          label: "",
          align: "right",
          field: "fromUnit"
        }
      ];
    }
  },
  methods: {
    ...pickActions(useModelStore, [
      "addCustomUnitConversion",
      "updateCustomUnitConversion",
      "deleteCustomUnitConversion"
    ]),

    async saveConversion() {
      if (this.readOnly) return;
      this.submittedOnce = true;
      if (!this.formValidation.valid) return;

      const ruleData = this.candidateRule;
      let res;
      if (this.isEditing) {
        res = await this.updateCustomUnitConversion({
          modelId: this.modelId,
          fromUnit: this.editingFromUnit,
          updates: ruleData
        });
      } else {
        res = await this.addCustomUnitConversion({
          modelId: this.modelId,
          conversion: ruleData
        });
      }

      if (res && res.ok === false) {
        return;
      }
      this.cancelEditing();
    },

    startEditing(row) {
      this.isEditing = true;
      this.editingFromUnit = row.fromUnit;
      this.submittedOnce = false;
      this.form = {
        fromUnit: row.fromUnit,
        ratio: row.ratio,
        toUnit: row.toUnit,
        aliasesInput: Array.isArray(row.aliases) ? row.aliases.join(", ") : ""
      };
    },

    cancelEditing() {
      this.isEditing = false;
      this.editingFromUnit = "";
      this.submittedOnce = false;
      this.form = {
        fromUnit: "",
        ratio: "",
        toUnit: "",
        aliasesInput: ""
      };
    },

    confirmDelete(fromUnit) {
      if (this.readOnly) return;
      this.deleteCustomUnitConversion({
        modelId: this.modelId,
        fromUnit
      });
    },

    copySnippet(text) {
      if (typeof copyToClipboard === "function") {
        copyToClipboard(text);
      }
      if (typeof Notify !== "undefined" && Notify.create) {
        Notify.create({
          message: `${text} copied to clipboard`,
          color: "positive",
          icon: "content_copy",
          timeout: 1500
        });
      }
    }
  }
};
</script>

<style scoped>
.font-mono {
  font-family: SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
}
</style>
