<template>
  <q-page padding>
    <div class="row items-center justify-between q-mb-md q-gutter-sm">
      <div>
        <div class="text-h5 text-weight-bold row items-center">
          <q-icon name="bolt" color="primary" class="q-mr-sm" />
          {{ $t("tensionsTitle") }}
        </div>
        <div class="text-body2 text-grey-7">
          {{ $t("tensionsSubtitle") }}
        </div>
      </div>

      <div class="row q-gutter-sm">
        <q-btn
          v-if="tensionCoachEnabled"
          color="primary"
          icon="psychology"
          outline
          no-caps
          :label="$t('tensionCoachBtn')"
          data-testid="open-tension-coach-btn"
          @click="showTensionCoach = true"
        />
        <q-btn
          color="primary"
          icon="add"
          unelevated
          no-caps
          :label="$t('tensionAddBtn')"
          @click="openCreateModal"
        />
      </div>
    </div>

    <q-banner
      v-if="currentTension"
      rounded
      class="bg-blue-1 text-primary q-mb-md"
    >
      <template v-slot:avatar>
        <q-icon name="tune" color="primary" />
      </template>
      <div class="row items-center justify-between full-width">
        <div>
          <span class="text-weight-bold">{{ $t("tensionActiveBaselineBadge") }}:</span>
          {{ currentTension.title }}
        </div>
        <q-btn
          flat
          dense
          no-caps
          color="primary"
          :label="$t('tensionClearActiveBaseline')"
          @click="setActiveTensionId(null)"
        />
      </div>
    </q-banner>

    <q-tabs
      v-model="statusFilter"
      dense
      align="left"
      class="text-grey-7 q-mb-md"
      active-color="primary"
      indicator-color="primary"
      no-caps
    >
      <q-tab name="all" :label="$t('tensionAllFilter')" />
      <q-tab name="active" :label="$t('tensionStatusActive')" />
      <q-tab name="draft" :label="$t('tensionStatusDraft')" />
      <q-tab name="resolved" :label="$t('tensionStatusResolved')" />
      <q-tab name="archived" :label="$t('tensionStatusArchived')" />
    </q-tabs>

    <empty-state
      v-if="filteredTensions.length === 0"
      icon="bolt"
      icon-color="primary"
      :title="$t('tensionEmptyTitle')"
      :description="$t('tensionEmptyDesc')"
      :action-label="$t('tensionAddBtn')"
      action-icon="add"
      @action="openCreateModal"
    />

    <div v-else class="row q-col-gutter-md">
      <div
        v-for="tension in filteredTensions"
        :key="tension.id"
        class="col-12 col-md-6"
      >
        <q-card flat bordered class="full-height column justify-between">
          <q-card-section>
            <div class="row items-start justify-between q-gutter-xs q-mb-sm">
              <div class="text-subtitle1 text-weight-bold">
                {{ tension.title }}
              </div>
              <div class="row items-center q-gutter-xs">
                <q-chip
                  v-if="activeTensionId === tension.id"
                  dense
                  color="primary"
                  text-color="white"
                  icon="tune"
                >
                  {{ $t("tensionActiveBaselineBadge") }}
                </q-chip>
                <q-badge :color="statusColor(tension.status)">
                  {{ statusLabel(tension.status) }}
                </q-badge>
              </div>
            </div>

            <div class="row q-col-gutter-sm q-mb-sm">
              <div class="col-12 col-sm-6">
                <div class="bg-grey-2 q-pa-sm rounded-borders full-height">
                  <div class="text-caption text-weight-bold text-grey-8">
                    {{ $t("tensionWhatIsLabel") }}
                  </div>
                  <div class="text-body2 q-mt-xs">
                    {{ tension.whatIs || "-" }}
                  </div>
                </div>
              </div>
              <div class="col-12 col-sm-6">
                <div class="bg-blue-1 q-pa-sm rounded-borders full-height">
                  <div class="text-caption text-weight-bold text-primary">
                    {{ $t("tensionWhatCouldBeLabel") }}
                  </div>
                  <div class="text-body2 q-mt-xs">
                    {{ tension.whatCouldBe || "-" }}
                  </div>
                </div>
              </div>
            </div>

            <div
              v-if="overrideEntries(tension).length > 0"
              class="q-mb-sm"
            >
              <div class="text-caption text-weight-bold text-grey-7 q-mb-xs">
                {{ $t("tensionBaselineOverridesLabel") }}
              </div>
              <div class="row q-gutter-xs">
                <q-chip
                  v-for="entry in overrideEntries(tension)"
                  :key="entry.nodeId"
                  dense
                  outline
                  color="secondary"
                >
                  {{ entry.label }}: {{ entry.displayValue }}
                </q-chip>
              </div>
            </div>

            <div>
              <div class="text-caption text-weight-bold text-grey-7 q-mb-xs">
                {{ $t("tensionLinkedActions") }}
              </div>
              <div
                v-if="linkedActionIdsFor(tension).length === 0"
                class="text-caption text-grey-6"
              >
                {{ $t("tensionNoLinkedActions") }}
              </div>
              <div v-else class="row q-gutter-xs">
                <q-chip
                  v-for="actionId in linkedActionIdsFor(tension)"
                  :key="actionId"
                  dense
                  color="grey-3"
                  text-color="grey-9"
                >
                  {{ getActionTitle(actionId) }}
                </q-chip>
              </div>
            </div>
          </q-card-section>

          <q-separator />

          <q-card-actions align="between" class="q-px-md q-py-sm">
            <div class="row q-gutter-xs">
              <q-btn
                flat
                dense
                no-caps
                size="sm"
                :color="activeTensionId === tension.id ? 'grey-7' : 'primary'"
                icon="tune"
                :label="
                  activeTensionId === tension.id
                    ? $t('tensionClearActiveBaseline')
                    : $t('tensionSetActiveBaseline')
                "
                @click="toggleActiveBaseline(tension.id)"
              />
              <q-btn
                v-if="tension.status === 'draft'"
                flat
                dense
                no-caps
                size="sm"
                color="primary"
                :label="$t('tensionActivateBtn')"
                @click="transitionTension(tension.id, 'ACTIVATE', { persist: true })"
              />
              <q-btn
                v-if="tension.status === 'active'"
                flat
                dense
                no-caps
                size="sm"
                color="positive"
                :label="$t('tensionResolveBtn')"
                @click="transitionTension(tension.id, 'RESOLVE', { persist: true })"
              />
              <q-btn
                v-if="tension.status === 'active' || tension.status === 'resolved'"
                flat
                dense
                no-caps
                size="sm"
                color="grey-7"
                :label="$t('tensionArchiveBtn')"
                @click="transitionTension(tension.id, 'ARCHIVE', { persist: true })"
              />
              <q-btn
                v-if="tension.status === 'resolved' || tension.status === 'archived'"
                flat
                dense
                no-caps
                size="sm"
                color="primary"
                :label="$t('tensionReopenBtn')"
                @click="transitionTension(tension.id, 'REOPEN', { persist: true })"
              />
            </div>

            <div class="row q-gutter-xs">
              <q-btn
                flat
                round
                dense
                size="sm"
                icon="edit"
                color="primary"
                @click="openEditModal(tension)"
              />
              <q-btn
                flat
                round
                dense
                size="sm"
                icon="delete"
                color="negative"
                @click="confirmRemoveTension(tension.id)"
              />
            </div>
          </q-card-actions>
        </q-card>
      </div>
    </div>

    <tension-form-modal
      v-model="showFormModal"
      :tension="editingTension"
      :nodes="nodes"
      :actions="allActions"
      @save="onSaveTension"
    />
    <q-dialog v-model="showTensionCoach">
      <tension-coach-dialog @close="showTensionCoach = false" />
    </q-dialog>
  </q-page>
</template>

<script>
import { firebaseAuth } from "@/boot/firebase";
import { pickState, pickActions } from "@/store/pinia-helpers";
import { useTensionsStore } from "@/store/store-tensions";
import { useActionsStore } from "@/store/store-actions";
import { useModelStore } from "@/store/store-model";
import { useOrgsStore } from "@/store/store-orgs";
import { deriveTensionState } from "@/core/fsm/machines/tension";
import { normalizeIdArray } from "@/models/tension";
import EmptyState from "@/components/Shared/EmptyState.vue";
import TensionFormModal from "@/components/Tensions/TensionFormModal.vue";
import TensionCoachDialog from "@/components/Actions/Modals/TensionCoachDialog.vue";
import { isFeatureEnabled } from "@/utils/featureFlags";

export default {
  name: "PageTensions",
  components: {
    "empty-state": EmptyState,
    "tension-form-modal": TensionFormModal,
    "tension-coach-dialog": TensionCoachDialog
  },
  data() {
    return {
      statusFilter: "all",
      showFormModal: false,
      showTensionCoach: false,
      editingTension: null
    };
  },
  computed: {
    ...pickState(useTensionsStore, [
      "tensionsList",
      "currentTension",
      "activeTensionId"
    ]),
    ...pickState(useActionsStore, ["actions", "matchingActions"]),
    ...pickState(useModelStore, { nodes: "nodesList" }),
    ...pickState(useModelStore, ["currentModel"]),
    ...pickState(useOrgsStore, ["currentOrg"]),
    tensionCoachEnabled() {
      return isFeatureEnabled("aiTensionCoach", { orgId: this.currentOrg?.id });
    },
    allActions() {
      const byId = new Map();
      const lists = [
        Array.isArray(this.actions)
          ? this.actions
          : Object.values(this.actions || {}),
        Array.isArray(this.matchingActions) ? this.matchingActions : []
      ];
      for (const list of lists) {
        for (const item of list) {
          if (item && item.id) {
            byId.set(item.id, item);
          }
        }
      }
      return [...byId.values()];
    },
    filteredTensions() {
      const list = this.tensionsList || [];
      if (this.statusFilter === "all") {
        return list;
      }
      return list.filter(
        (tension) => deriveTensionState(tension) === this.statusFilter
      );
    }
  },
  created() {
    const orgId = this.$route?.params?.orgId || this.currentOrg?.id;
    if (orgId && firebaseAuth && firebaseAuth.currentUser) {
      useTensionsStore(this.$pinia).bindTensions({ orgId });
      useModelStore(this.$pinia).bindCurrentModel(orgId);
      useModelStore(this.$pinia).bindNodes(orgId);
      useActionsStore(this.$pinia).bindActions({ orgId });
    }
  },
  methods: {
    ...pickActions(useTensionsStore, [
      "setActiveTensionId",
      "addTension",
      "updateTension",
      "transitionTension",
      "removeTension",
      "linkActionToTension",
      "unlinkActionFromTension"
    ]),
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
    overrideEntries(tension) {
      const overrides =
        (tension && (tension.baselineOverrides || tension.baselineValues)) || {};
      return Object.entries(overrides).map(([nodeId, raw]) => {
        const node = (this.nodes || []).find((n) => n && n.id === nodeId);
        const displayValue =
          raw && typeof raw === "object" && "value" in raw
            ? `${raw.value}${raw.unit ? " " + raw.unit : ""}`
            : String(raw);
        return {
          nodeId,
          label: node ? node.name || node.symbol || nodeId : nodeId,
          displayValue
        };
      });
    },
    linkedActionIdsFor(tension) {
      const set = new Set(normalizeIdArray(tension?.relatedActionIds));
      for (const action of this.allActions) {
        if (
          action &&
          action.id &&
          Array.isArray(action.respondsToTensionIds) &&
          action.respondsToTensionIds.includes(tension.id)
        ) {
          set.add(action.id);
        }
      }
      return [...set];
    },
    getActionTitle(actionId) {
      const match = this.allActions.find((a) => a && a.id === actionId);
      return match ? match.title || match.name || actionId : actionId;
    },
    toggleActiveBaseline(tensionId) {
      if (this.activeTensionId === tensionId) {
        this.setActiveTensionId(null);
      } else {
        this.setActiveTensionId(tensionId);
      }
    },
    openCreateModal() {
      this.editingTension = null;
      this.showFormModal = true;
    },
    openEditModal(tension) {
      this.editingTension = tension;
      this.showFormModal = true;
    },
    onSaveTension(payload) {
      const orgId = this.$route?.params?.orgId || this.currentOrg?.id || null;
      const modelId =
        this.$route?.params?.modelId || this.currentModel?.id || orgId || null;
      if (this.editingTension && this.editingTension.id) {
        const tensionId = this.editingTension.id;
        const prevIds = new Set(this.linkedActionIdsFor(this.editingTension));
        const nextIds = new Set(normalizeIdArray(payload.relatedActionIds));
        this.updateTension(tensionId, payload, { persist: true });
        for (const aid of nextIds) {
          if (!prevIds.has(aid)) {
            this.linkActionToTension(tensionId, aid, { persist: true });
          }
        }
        for (const aid of prevIds) {
          if (!nextIds.has(aid)) {
            this.unlinkActionFromTension(tensionId, aid, { persist: true });
          }
        }
      } else {
        this.addTension(
          {
            ...payload,
            orgId,
            modelId
          },
          { persist: true }
        );
      }
      this.editingTension = null;
    },
    confirmRemoveTension(tensionId) {
      if (this.$q && typeof this.$q.dialog === "function") {
        this.$q
          .dialog({
            title: this.$t("Tension"),
            message: this.$t("tensionDeleteConfirm"),
            cancel: true,
            persistent: true
          })
          .onOk(() => {
            this.removeTension(tensionId, { persist: true });
          });
      } else {
        this.removeTension(tensionId, { persist: true });
      }
    }
  }
};
</script>
