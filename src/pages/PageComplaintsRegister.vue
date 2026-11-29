<template>
  <q-page padding>
    <article class="register">
      <div class="text-h4 q-mb-xs">{{ $t("complaintsRegisterTitle") }}</div>
      <p class="q-mt-md">{{ $t("complaintsRegisterIntro") }}</p>
      <q-spinner v-if="loading" />
      <div v-else-if="failed" class="text-negative" role="alert">
        {{ $t("complaintsRegisterLoadFailed") }}
      </div>
      <p v-else-if="!rows.length">{{ $t("complaintsRegisterEmpty") }}</p>
      <table v-else class="reg">
        <thead>
          <tr>
            <th>{{ $t("complaintsRegisterDate") }}</th>
            <th>{{ $t("complaintsRegisterRecord") }}</th>
            <th>{{ $t("complaintsRegisterCategory") }}</th>
            <th>{{ $t("complaintsRegisterOutcome") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.ref">
            <td>{{ row.date }}</td>
            <td>{{ row.record }}</td>
            <td>{{ row.category }}</td>
            <td>{{ row.outcome }}</td>
          </tr>
        </tbody>
      </table>
    </article>
  </q-page>
</template>

<script>
import { httpsCallable } from "firebase/functions";
import { firebaseFunctions } from "@/boot/firebase";

// Read-only. The server returns only date, record, category and outcome of
// decided complaints whose authors agreed to publish them.
export default {
  name: "PageComplaintsRegister",
  data() {
    return { loading: true, failed: false, rows: [] };
  },
  async mounted() {
    try {
      const fn = httpsCallable(firebaseFunctions, "getPublicComplaints");
      const { data } = await fn();
      this.rows = data.rows || [];
    } catch {
      this.failed = true;
    } finally {
      this.loading = false;
    }
  }
};
</script>

<style scoped>
.register {
  max-width: 900px;
  margin: 0 auto;
}
.reg {
  width: 100%;
  border-collapse: collapse;
}
.reg th,
.reg td {
  text-align: left;
  padding: 0.4em 0.6em;
  border-bottom: 1px solid #ddd;
}
</style>
