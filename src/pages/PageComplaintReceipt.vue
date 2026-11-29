<template>
  <q-page padding>
    <article class="receipt">
      <div class="text-h4 q-mb-md">{{ $t("complaintsReceiptHeading") }}</div>
      <q-spinner v-if="loading" />
      <div v-else-if="notFound" class="text-negative" role="alert">
        {{ $t("complaintsReceiptNotFound") }}
      </div>
      <dl v-else-if="copy">
        <dt>{{ $t("complaintsReceiptRef") }}</dt>
        <dd data-test="ref">{{ copy.ref }}</dd>
        <dt>{{ $t("complaintsReceiptReceived") }}</dt>
        <dd>{{ copy.receivedAt }}</dd>
        <dt>{{ $t("complaintsReceiptStatus") }}</dt>
        <dd>{{ copy.status }}</dd>
        <template v-if="copy.outcome">
          <dt>{{ $t("complaintsReceiptOutcome") }}</dt>
          <dd>{{ copy.outcome }}</dd>
        </template>
        <template v-for="f in fields" :key="f.key">
          <dt>{{ $t(f.label) }}</dt>
          <dd class="pre">{{ copy[f.key] }}</dd>
        </template>
      </dl>
    </article>
  </q-page>
</template>

<script>
import { httpsCallable } from "firebase/functions";
import { firebaseFunctions } from "@/boot/firebase";

// The complainant's own copy. The secret in the link (?k=) proves ownership; the
// server answers "not found" for a wrong reference and a wrong secret alike.
export default {
  name: "PageComplaintReceipt",
  data() {
    return {
      loading: true,
      notFound: false,
      copy: null,
      fields: [
        { key: "who", label: "complaintsFormWho" },
        { key: "contact", label: "complaintsFormContact" },
        { key: "record", label: "complaintsFormRecord" },
        { key: "wrong", label: "complaintsFormWrong" },
        { key: "harm", label: "complaintsFormHarm" },
        { key: "remedy", label: "complaintsFormRemedy" },
        { key: "language", label: "complaintsFormLanguage" }
      ]
    };
  },
  async mounted() {
    try {
      const fn = httpsCallable(firebaseFunctions, "getComplaintReceipt");
      const { data } = await fn({ ref: this.$route.params.ref, secret: this.$route.query.k });
      this.copy = data;
    } catch {
      this.notFound = true;
    } finally {
      this.loading = false;
    }
  }
};
</script>

<style scoped>
.receipt {
  max-width: 760px;
  margin: 0 auto;
}
dt {
  font-weight: 600;
  margin-top: 0.8em;
}
dd {
  margin-left: 0;
}
.pre {
  white-space: pre-wrap;
}
</style>
