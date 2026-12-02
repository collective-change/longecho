<template>
  <q-dialog v-model="isOpen">
    <q-card style="width: 600px; max-width: 95vw;">
      <modal-header>{{ $t("tensionLinkModalTitle") }}</modal-header>

      <q-card-section class="q-pt-none q-pb-sm text-body2 text-grey-7">
        {{ $t("tensionLinkModalSubtitle") }}
      </q-card-section>

      <q-separator />

      <q-card-section class="q-gutter-sm">
        <q-input
          v-model="searchQuery"
          dense
          filled
          clearable
          :placeholder="$t('tensionSearchPlaceholder')"
        >
          <template v-slot:prepend>
            <q-icon name="search" />
          </template>
        </q-input>

        <div
          v-if="filteredTensions.length === 0"
          class="text-center text-grey-6 q-pa-lg"
        >
          <q-icon name="bolt" size="32px" color="grey-4" class="q-mb-xs" />
          <div class="text-body2">{{ $t("tensionEmptyTitle") }}</div>
        </div>

        <q-list
          v-else
          bordered
          separator
          class="rounded-borders"
          style="max-height: 360px; overflow-y: auto;"
        >
          <q-item
            v-for="tension in filteredTensions"
            :key="tension.id"
            tag="label"
            clickable
            v-ripple
          >
            <q-item-section avatar>
              <q-checkbox
                v-model="localSelectedIds"
                :val="tension.id"
                color="primary"
              />
            </q-item-section>
            <q-item-section>
              <q-item-label class="row items-center q-gutter-xs">
                <span class="text-weight-medium">{{ tension.title }}</span>
                <q-badge
                  dense
                  outline
                  :color="statusColor(tension.status)"
                >
                  {{ statusLabel(tension.status) }}
                </q-badge>
              </q-item-label>
              <q-item-label v-if="tension.whatIs" caption lines="2">
                <strong>{{ $t("tensionWhatIsLabel") }}:</strong> {{ tension.whatIs }}
              </q-item-label>
              <q-item-label v-if="tension.whatCouldBe" caption lines="2">
                <strong>{{ $t("tensionWhatCouldBeLabel") }}:</strong> {{ tension.whatCouldBe }}
              </q-item-label>
            </q-item-section>
          </q-item>
        </q-list>
      </q-card-section>

      <q-separator />

      <q-card-actions align="between" class="q-pa-md">
        <q-chip dense outline color="primary">
          {{ $t("tensionCountBadge", { count: localSelectedIds.length }) }}
        </q-chip>
        <div class="q-gutter-sm">
          <q-btn flat no-caps :label="$t('Cancel')" v-close-popup />
          <q-btn
            unelevated
            no-caps
            color="primary"
            icon="link"
            :label="$t('tensionSaveLinksBtn')"
            @click="saveSelection"
          />
        </div>
      </q-card-actions>
    </q-card>
  </q-dialog>
</template>

<script>
import { pickState } from "@/store/pinia-helpers";
import { useTensionsStore } from "@/store/store-tensions";
import { normalizeIdArray } from "@/models/tension";
import ModalHeader from "@/components/Shared/ModalComponents/ModalHeader.vue";

export default {
  name: "LinkTensionsModal",
  components: {
    "modal-header": ModalHeader
  },
  props: {
    modelValue: {
      type: Boolean,
      default: false
    },
    actionId: {
      type: String,
      default: ""
    },
    selectedTensionIds: {
      type: Array,
      default: () => []
    }
  },
  emits: ["update:modelValue", "save"],
  data() {
    return {
      searchQuery: "",
      localSelectedIds: normalizeIdArray(this.selectedTensionIds)
    };
  },
  computed: {
    ...pickState(useTensionsStore, ["tensionsList"]),
    isOpen: {
      get() {
        return this.modelValue;
      },
      set(val) {
        this.$emit("update:modelValue", val);
      }
    },
    filteredTensions() {
      const list = this.tensionsList || [];
      const needle = (this.searchQuery || "").trim().toLowerCase();
      if (!needle) {
        return list;
      }
      return list.filter((tension) => {
        if (!tension) return false;
        const haystack = [tension.title, tension.whatIs, tension.whatCouldBe]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return haystack.includes(needle);
      });
    }
  },
  watch: {
    modelValue(open) {
      if (open) {
        this.localSelectedIds = normalizeIdArray(this.selectedTensionIds);
        this.searchQuery = "";
      }
    },
    selectedTensionIds: {
      deep: true,
      handler(next) {
        if (this.modelValue) {
          this.localSelectedIds = normalizeIdArray(next);
        }
      }
    }
  },
  methods: {
    statusColor(status) {
      switch (status) {
        case "active":
          return "primary";
        case "resolved":
          return "positive";
        case "archived":
          return "grey";
        default:
          return "warning";
      }
    },
    statusLabel(status) {
      switch (status) {
        case "active":
          return this.$t("tensionStatusActive");
        case "resolved":
          return this.$t("tensionStatusResolved");
        case "archived":
          return this.$t("tensionStatusArchived");
        default:
          return this.$t("tensionStatusDraft");
      }
    },
    toggleTension(tensionId) {
      if (!tensionId) return;
      if (this.localSelectedIds.includes(tensionId)) {
        this.localSelectedIds = this.localSelectedIds.filter((id) => id !== tensionId);
      } else {
        this.localSelectedIds = [...this.localSelectedIds, tensionId];
      }
    },
    saveSelection() {
      this.$emit("save", normalizeIdArray(this.localSelectedIds));
      this.isOpen = false;
    }
  }
};
</script>
