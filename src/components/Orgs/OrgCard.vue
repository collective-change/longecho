<template>
  <q-card class="org-card mipa-card-hover column" data-testid="org-card">
    <q-card-section class="org-card-header" data-testid="org-card-header">
      <div class="text-h6 ellipsis org-card-title">{{ org.name }}</div>
      <q-badge v-if="org.isSample" class="org-sample-badge q-mt-xs" :label="$t('sampleChip')" />
      <div v-if="org.goal" class="text-body2 org-goal q-mt-xs">{{ org.goal }}</div>
    </q-card-section>

    <q-card-section class="q-pa-sm col-grow">
      <q-list dense>
        <q-item
          clickable
          :to="`/org/${org.nameSlug}/model/${id}/${id}`"
          class="rounded-borders org-nav-item"
        >
          <q-item-section avatar>
            <q-icon name="share" class="rotate-90 org-nav-icon" />
          </q-item-section>
          <q-item-section>{{ $t("ModelNoun") }}</q-item-section>
        </q-item>
        <q-item
          clickable
          :to="{
            name: 'actions',
            params: { orgNameSlug: org.nameSlug, orgId: id },
          }"
          class="rounded-borders org-nav-item"
        >
          <q-item-section avatar>
            <q-icon name="wb_incandescent" class="flip-vertical org-nav-icon" />
          </q-item-section>
          <q-item-section>{{ $t("Actions") }}</q-item-section>
        </q-item>
        <q-item
          clickable
          :to="{
            name: 'my-todo',
            params: { orgNameSlug: org.nameSlug, orgId: id },
          }"
          class="rounded-borders org-nav-item"
        >
          <q-item-section avatar>
            <q-icon name="checklist" class="org-nav-icon" />
          </q-item-section>
          <q-item-section>{{ $t("My todo") }}</q-item-section>
        </q-item>
        <q-item
          clickable
          :to="{
            name: 'members',
            params: { orgNameSlug: org.nameSlug, orgId: id },
          }"
          class="rounded-borders org-nav-item"
        >
          <q-item-section avatar>
            <q-icon name="group" class="org-nav-icon" />
          </q-item-section>
          <q-item-section>{{ $t("Members") }}</q-item-section>
        </q-item>
      </q-list>
    </q-card-section>

    <q-card-section v-if="org.aiTokensUsed != null" class="q-pt-none">

      <ai-usage-meter :used="org.aiTokensUsed" :allowance="org.aiTokenAllowance || 50000" />

    </q-card-section>


    <q-separator />

    <q-card-actions align="right" class="org-card-actions">
      <q-btn
        v-if="isOrgAdmin"
        @click.stop="showEditOrgModal"
        flat
        round
        dense
        icon="edit"
        :aria-label="$t('Edit organization')"
      >
        <q-tooltip>{{ $t("Edit organization") }}</q-tooltip>
      </q-btn>
      <q-btn
        v-if="isOrgAdmin"
        @click.stop="promptToDelete(id)"
        flat
        round
        dense
        icon="delete"
        :aria-label="$t('Delete organization')"
      >
        <q-tooltip>{{ $t("Delete organization") }}</q-tooltip>
      </q-btn>
    </q-card-actions>

    <q-dialog v-model="showEditOrg">
      <edit-org @close="showEditOrg = false" :org="org" :id="id" />
    </q-dialog>
  </q-card>
</template>

<script>
import { pickState, pickActions } from "@/store/pinia-helpers";
import { useSettingsStore } from "@/store/store-settings";
import { useAuthStore } from "@/store/store-auth";
import { useOrgsStore } from "@/store/store-orgs";
import EditOrg from "@/components/Orgs/Modals/EditOrg.vue";
import AiUsageMeter from "@/components/Ai/AiUsageMeter.vue";
import { resolveOrgRole } from "@/utils/rbac";

export default {
  props: ["org", "id"],
  data() {
    return {
      showEditOrg: false,
    };
  },
  computed: {
    ...pickState(useSettingsStore, ["settings"]),
    ...pickState(useAuthStore, ["userId"]),
    isOrgAdmin() {
      if (!this.org || !this.userId) return false;
      if (Array.isArray(this.org.users)) {
        return resolveOrgRole(this.org, this.userId) === "admin";
      }
      return (this.org.superAdmins || []).includes(this.userId);
    },
  },
  methods: {
    ...pickActions(useOrgsStore, ["updateOrg", "deleteOrg"]),
    showEditOrgModal() {
      this.showEditOrg = true;
    },
    promptToDelete(orgId) {
      this.$q
        .dialog({
          title: this.$t("Delete organization"),
          message: this.$t("deleteOrgConfirmDetailed", { name: this.org.name }),
          cancel: true,
          persistent: true,
        })
        .onOk(() => {
          this.deleteOrg(orgId);
        });
    },
  },
  components: {
    "edit-org": EditOrg,
    "ai-usage-meter": AiUsageMeter,
  },
};
</script>

<style lang="scss" scoped>
.org-card {
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--le-surface, #ffffff);
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-top: 3px solid #4682b4;
  border-radius: 10px;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
}

.org-card-header {
  background: var(--le-surface, #ffffff);
  border-bottom: 1px solid rgba(15, 23, 42, 0.06);
  color: #0f172a;
  padding: 16px 18px 12px;
}

.org-card-title {
  color: #0f172a;
  font-weight: 700;
  letter-spacing: -0.015em;
}

.org-sample-badge {
  background: rgba(70, 130, 180, 0.08);
  color: #4682b4;
  border: 1px solid rgba(70, 130, 180, 0.24);
  font-weight: 600;
  letter-spacing: 0.01em;
  padding: 3px 8px;
}

.org-goal {
  color: #475569;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.org-nav-item {
  color: var(--le-text-primary, #0f172a);
  transition: background-color 0.16s ease, color 0.16s ease;

  &:hover {
    background-color: rgba(70, 130, 180, 0.08);
  }
}

.org-nav-icon {
  color: #4682b4;
}

.org-card-actions .q-btn {
  color: var(--le-text-secondary, #475569);

  &:hover {
    color: #4682b4;
  }
}

:global(body.body--dark) .org-card {
  border-color: rgba(255, 255, 255, 0.08);
  border-top-color: #7fb2da;
}

:global(body.body--dark) .org-card-header {
  background: var(--le-surface, #0f172a);
  border-bottom-color: rgba(255, 255, 255, 0.08);
  color: #f8fafc;
}

:global(body.body--dark) .org-card-title {
  color: #f8fafc;
}

:global(body.body--dark) .org-sample-badge {
  background: rgba(107, 163, 214, 0.12);
  color: #7fb2da;
  border-color: rgba(107, 163, 214, 0.32);
}

:global(body.body--dark) .org-goal {
  color: #cbd5e1;
}

:global(body.body--dark) .org-nav-icon {
  color: #7fb2da;
}

:global(body.body--dark) .org-nav-item:hover {
  background-color: rgba(107, 163, 214, 0.12);
}

:global(body.body--dark) .org-card-actions .q-btn:hover {
  color: #7fb2da;
}
</style>
