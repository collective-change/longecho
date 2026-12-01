<template>
  <q-page padding>
    <article class="lookup">
      <div class="text-h4 q-mb-sm">{{ $t("statusLookupHeading") }}</div>
      <p class="text-grey-8">{{ $t("statusLookupIntro") }}</p>
      <q-form @submit.prevent="search" class="q-mb-md">
        <q-input v-model="input" outlined :label="$t('statusLookupLabel')" data-test="token-input" />
        <q-btn type="submit" color="primary" class="q-mt-sm" :label="$t('statusLookupButton')" data-test="lookup-btn" />
      </q-form>
      <q-spinner v-if="loading" />
      <div v-else-if="notFound" class="text-negative" role="alert" data-test="not-found">
        {{ $t("statusLookupNotFound") }}
      </div>
      <q-card v-else-if="result" flat bordered data-test="result">
        <q-card-section>
          <q-badge :color="color" :label="$t('statusLookup_' + result.status)" data-test="status" />
          <div class="q-mt-sm text-grey-8" data-test="updated">{{ result.updatedAt }}</div>
          <div class="q-mt-sm" data-test="note">{{ result.note }}</div>
        </q-card-section>
      </q-card>
    </article>
  </q-page>
</template>

<script>
import { lookupComplaintStatus } from "@/utils/complaintStatus";

export default {
  name: "PageComplaintStatus",
  data() {
    return { input: "", loading: false, notFound: false, result: null };
  },
  computed: {
    color() {
      return { received: "info", investigating: "warning", resolved: "positive" }[this.result?.status] || "grey";
    }
  },
  mounted() {
    const t = this.$route?.params?.token;
    if (t) {
      this.input = t;
      this.search();
    }
  },
  methods: {
    async search() {
      this.loading = true;
      this.notFound = false;
      this.result = null;
      const r = await lookupComplaintStatus(this.input);
      this.loading = false;
      if (r) this.result = r;
      else this.notFound = true;
    }
  }
};
</script>

<style scoped>
.lookup { max-width: 640px; margin: 0 auto; }
</style>
