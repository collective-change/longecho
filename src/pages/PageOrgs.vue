<template>
  <q-page class="orgs-page q-pa-md" data-testid="orgs-page">
    <div class="orgs-container">
      <template v-if="orgs != null">
        <div class="row items-center q-mb-md">
          <div class="text-h5 orgs-page-title">{{ $t("My organizations") }}</div>
          <q-space />
          <q-btn
            v-if="orgs.length && !hasSample"
            @click="createSample"
            :label="$t('sampleTry')"
            :loading="creatingSample"
            icon="explore"
            flat
            no-caps
            class="q-mr-sm orgs-sample-btn"
          >
            <q-tooltip max-width="280px">{{ $t("sampleTryHint") }}</q-tooltip>
          </q-btn>
          <q-btn
            v-if="orgs.length"
            @click="showAddOrg = true"
            :label="$t('Add organization')"
            icon="add"
            unelevated
            no-caps
            class="orgs-add-btn"
          />
        </div>
        <my-invitations />
        <no-orgs
          v-if="orgs.length == 0"
          :creating-sample="creatingSample"
          :buying-individual="buyingIndividual"
          @buy-individual="buyIndividual"
          @add-org="showAddOrg = true"
          @try-sample="createSample"
        />
        <orgs v-else :orgs="orgs" />
      </template>
      <div v-else class="absolute-center">
        <q-spinner color="primary" size="3em" />
      </div>
    </div>
    <q-dialog v-model="showAddOrg">
      <add-org @close="showAddOrg = false" />
    </q-dialog>
  </q-page>
</template>

<script>
import { pickState } from "@/store/pinia-helpers";
import { useSettingsStore } from "@/store/store-settings";
import { useOrgsStore } from "@/store/store-orgs";
import { firebaseApp, firebaseDb, firebaseAuth } from "@/boot/firebase";
import { showErrorMessage } from "@/utils/util-show-error-message";
import { requestPersonalCheckout } from "@/utils/billing";
import NoOrgs from "@/components/Orgs/NoOrgs.vue";
import MyInvitations from "@/components/Orgs/MyInvitations.vue";
import Orgs from "@/components/Orgs/Orgs.vue";
import AddOrg from "@/components/Orgs/Modals/AddOrg.vue";

export default {
  data() {
    return {
      //orgsLoaded: false,
      showAddOrg: false,
      creatingSample: false,
      buyingIndividual: false
    };
  },

  computed: {
    ...pickState(useSettingsStore, ["settings"]),
    ...pickState(useOrgsStore, ["orgs"]),
    hasSample() {
      return (this.orgs || []).some(org => org.isSample);
    }
  },

  methods: {
    async buyIndividual() {
      this.buyingIndividual = true;
      try {
        const orgsStore = useOrgsStore(this.$pinia);
        const { checkoutUrl } = await requestPersonalCheckout({
          createPersonalOrg: () => orgsStore.createPersonalOrg()
        });
        // The orgs list is live, so the tier appears here once the webhook lands.
        if (checkoutUrl) window.open(checkoutUrl, "_blank");
      } catch (error) {
        showErrorMessage(this.$t("individualBuyFailed"), error.message);
      } finally {
        this.buyingIndividual = false;
      }
    },
    async createSample() {
      this.creatingSample = true;
      try {
        const { orgId, nameSlug } = await useOrgsStore(this.$pinia).createSampleOrg();
        this.$router.push(`/org/${nameSlug}/model/${orgId}/${orgId}`);
      } catch (error) {
        showErrorMessage(this.$t("sampleFailed"), error.message);
      } finally {
        this.creatingSample = false;
      }
    }
  },

  created() {
    (async () => {
      //console.log("waiting for currentUser to be defined");
      while (
        !firebaseAuth.currentUser // define the condition as you like
      )
        await new Promise(resolve => setTimeout(resolve, 200));
      useOrgsStore(this.$pinia).bindOrgs();
    })();
    //console.log("above code doesn't block main function stack");
  },


  beforeUnmount() {
    useOrgsStore(this.$pinia).unbindOrgs();
  },

  watch: {
    /*orgs: function(newOrgs, oldOrgs) {
      if (
        oldOrgs != null &&
        newOrgs != null &&
        newOrgs.length == oldOrgs.length
      ) {
        this.orgsLoaded = true;
      }
    }*/
  },

  components: {
    "no-orgs": NoOrgs,
    "my-invitations": MyInvitations,
    orgs: Orgs,
    "add-org": AddOrg
  }
};
</script>

<style lang="scss">
.orgs-container {
  max-width: 1280px;
  margin: 0 auto;
}

.orgs-page-title {
  color: var(--le-text-primary, #0f172a);
  font-weight: 700;
  letter-spacing: -0.02em;
}

.orgs-sample-btn {
  color: var(--le-text-primary, #1e293b);

  .q-icon {
    color: #0f766e;
  }
}

.orgs-add-btn {
  background: #0f766e;
  color: #ffffff;

  &:hover {
    background: #1e293b;
  }
}

body.body--dark {
  .orgs-sample-btn .q-icon {
    color: #2dd4bf;
  }

  .orgs-add-btn {
    background: #0f766e;
    color: #ffffff;

    &:hover {
      background: #14b8a6;
      color: #0f172a;
    }
  }
}

.q-scroll-area-tasks {
  display: flex;
  flex-grow: 1;
}
.electron {
  .q-scroll-area-tasks {
    .scroll {
      height: auto !important;
    }
  }
}
</style>
