<template>
  <q-dialog v-model="isOpen" persistent>
    <q-card style="width: 720px; max-width: 95vw;">
      <modal-header>
        {{ isEdit ? $t("tensionEditTitle") : $t("tensionCreateTitle") }}
      </modal-header>

      <q-separator />

      <q-form @submit.prevent="handleSubmit">
        <q-card-section class="q-gutter-md">
          <q-input
            v-model="form.title"
            filled
            dense
            :label="$t('tensionTitleLabel')"
            :rules="[(val) => (!!val && val.trim().length > 0) || 'Required']"
            ref="titleInput"
          />

          <div class="row q-col-gutter-md">
            <div class="col-12 col-md-6">
              <q-input
                v-model="form.whatIs"
                filled
                type="textarea"
                rows="4"
                autogrow
                :label="$t('tensionWhatIsLabel')"
                :hint="$t('tensionWhatIsHint')"
              />
            </div>
            <div class="col-12 col-md-6">
              <q-input
                v-model="form.whatCouldBe"
                filled
                type="textarea"
                rows="4"
                autogrow
                :label="$t('tensionWhatCouldBeLabel')"
                :hint="$t('tensionWhatCouldBeHint')"
              />
            </div>
          </div>

          <div class="row q-col-gutter-md items-center">
            <div class="col-12 col-sm-5">
              <q-select
                v-model="form.status"
                :options="statusOptions"
                emit-value
                map-options
                filled
                dense
                :label="$t('State')"
              />
            </div>
            <div class="col-12 col-sm-7">
              <q-select
                v-model="form.relatedActionIds"
                :options="actionOptions"
                multiple
                use-chips
                emit-value
                map-options
                filled
                dense
                :label="$t('tensionLinkedActions')"
              />
            </div>
          </div>

          <div>
            <div class="row items-center justify-between q-mb-xs">
              <div>
                <div class="text-subtitle2 text-weight-medium">
                  {{ $t("tensionBaselineOverridesLabel") }}
                </div>
                <div class="text-caption text-grey-7">
                  {{ $t("tensionBaselineOverridesHint") }}
                </div>
              </div>
              <q-btn
                flat
                dense
                no-caps
                size="sm"
                color="primary"
                icon="add"
                :label="$t('tensionAddOverrideRow')"
                @click="addOverrideRow"
              />
            </div>

            <div
              v-for="(row, idx) in form.overrideRows"
              :key="idx"
              class="row q-col-gutter-sm items-center q-mb-xs"
            >
              <div class="col-6">
                <q-select
                  v-model="row.nodeId"
                  :options="factorOptions"
                  emit-value
                  map-options
                  filled
                  dense
                  :label="$t('tensionBaselineOverrideFactor')"
                />
              </div>
              <div class="col-5">
                <q-input
                  v-model="row.value"
                  filled
                  dense
                  :label="$t('tensionBaselineOverrideValue')"
                />
              </div>
              <div class="col-1 text-right">
                <q-btn
                  flat
                  round
                  dense
                  icon="delete"
                  color="negative"
                  size="sm"
                  @click="removeOverrideRow(idx)"
                />
              </div>
            </div>
          </div>
        </q-card-section>

        <q-separator />

        <q-card-actions align="right" class="q-pa-md">
          <q-btn flat no-caps :label="$t('Cancel')" v-close-popup />
          <q-btn
            unelevated
            no-caps
            color="primary"
            type="submit"
            :label="$t('Save')"
          />
        </q-card-actions>
      </q-form>
    </q-card>
  </q-dialog>
</template>

<script>
import ModalHeader from "@/components/Shared/ModalComponents/ModalHeader.vue";
import { normalizeIdArray } from "@/models/tension";

export default {
  name: "TensionFormModal",
  components: {
    "modal-header": ModalHeader
  },
  props: {
    modelValue: {
      type: Boolean,
      default: false
    },
    tension: {
      type: Object,
      default: null
    },
    nodes: {
      type: Array,
      default: () => []
    },
    actions: {
      type: Array,
      default: () => []
    }
  },
  emits: ["update:modelValue", "save"],
  data() {
    return {
      form: this.buildInitialForm(this.tension)
    };
  },
  computed: {
    isOpen: {
      get() {
        return this.modelValue;
      },
      set(val) {
        this.$emit("update:modelValue", val);
      }
    },
    isEdit() {
      return !!(this.tension && this.tension.id);
    },
    statusOptions() {
      return [
        { label: this.$t("tensionStatusDraft"), value: "draft" },
        { label: this.$t("tensionStatusActive"), value: "active" },
        { label: this.$t("tensionStatusResolved"), value: "resolved" },
        { label: this.$t("tensionStatusArchived"), value: "archived" }
      ];
    },
    factorOptions() {
      return (this.nodes || [])
        .filter((n) => n && n.id)
        .map((n) => ({
          label: n.symbol ? `${n.name} (${n.symbol})` : n.name || n.id,
          value: n.id
        }));
    },
    actionOptions() {
      return (this.actions || [])
        .filter((a) => a && a.id)
        .map((a) => ({
          label: a.title || a.name || a.id,
          value: a.id
        }));
    }
  },
  watch: {
    modelValue(open) {
      if (open) {
        this.form = this.buildInitialForm(this.tension);
      }
    },
    tension(next) {
      if (this.modelValue) {
        this.form = this.buildInitialForm(next);
      }
    }
  },
  methods: {
    buildInitialForm(tension) {
      const overrides =
        (tension && (tension.baselineOverrides || tension.baselineValues)) || {};
      const overrideRows = Object.entries(overrides).map(([nodeId, raw]) => ({
        nodeId,
        value:
          raw && typeof raw === "object" && "value" in raw
            ? String(raw.value)
            : String(raw)
      }));
      return {
        title: tension?.title || tension?.name || "",
        whatIs: tension?.whatIs ?? tension?.description ?? "",
        whatCouldBe: tension?.whatCouldBe ?? "",
        status: tension?.status || "active",
        relatedActionIds: normalizeIdArray(tension?.relatedActionIds),
        overrideRows
      };
    },
    addOverrideRow() {
      const defaultNodeId = this.nodes && this.nodes[0] ? this.nodes[0].id : "";
      this.form.overrideRows.push({ nodeId: defaultNodeId, value: "" });
    },
    removeOverrideRow(idx) {
      this.form.overrideRows.splice(idx, 1);
    },
    buildBaselineOverrides() {
      const map = {};
      for (const row of this.form.overrideRows) {
        const nodeId = typeof row.nodeId === "string" ? row.nodeId.trim() : "";
        const raw = typeof row.value === "string" ? row.value.trim() : String(row.value ?? "").trim();
        if (!nodeId || !raw) continue;
        const num = Number(raw);
        map[nodeId] = Number.isFinite(num) ? num : raw;
      }
      return map;
    },
    handleSubmit() {
      if (this.$refs.titleInput && typeof this.$refs.titleInput.validate === "function") {
        this.$refs.titleInput.validate();
        if (this.$refs.titleInput.hasError) {
          return;
        }
      }
      const trimmedTitle = (this.form.title || "").trim();
      if (!trimmedTitle) {
        return;
      }
      this.$emit("save", {
        title: trimmedTitle,
        whatIs: this.form.whatIs || "",
        whatCouldBe: this.form.whatCouldBe || "",
        status: this.form.status || "active",
        baselineOverrides: this.buildBaselineOverrides(),
        relatedActionIds: normalizeIdArray(this.form.relatedActionIds)
      });
      this.isOpen = false;
    }
  }
};
</script>
