<template>
  <q-page padding>
    <article class="policy">
      <div class="text-h4 q-mb-xs">{{ $t("complaintsTitle") }}</div>
      <div class="text-caption text-grey-7">Draft, last updated 29 November 2026</div>
      <q-banner v-if="$i18n.locale != 'en-us'" class="bg-grey-2 q-my-md" rounded>
        {{ $t("complaintsEnglishOnly") }}
      </q-banner>

      <p class="q-mt-md">
        Longecho is run by {{ operatorName }}, who is accountable for this policy. If something
        Longecho publishes is wrong, or Longecho has treated you unfairly, you can tell us here
        without signing in, and you will get a reference number and a permanent link to your own
        copy of what you sent.
      </p>

      <section v-for="section in sections" :key="section.title">
        <h2 class="text-h6 q-mt-lg q-mb-sm">{{ section.title }}</h2>
        <p v-for="(paragraph, i) in section.paragraphs" :key="i">{{ paragraph }}</p>
        <ul v-if="section.items">
          <li v-for="(item, i) in section.items" :key="i">{{ item }}</li>
        </ul>
      </section>

      <section id="form">
        <h2 class="text-h6 q-mt-lg q-mb-sm">{{ $t("complaintsFormHeading") }}</h2>

        <q-card v-if="receipt" flat bordered class="q-pa-md" data-test="receipt">
          <div class="text-h6">{{ $t("complaintsReceiptHeading") }}</div>
          <div class="q-mt-sm">
            {{ $t("complaintsReceiptRef") }}:
            <strong data-test="receipt-ref">{{ receipt.ref }}</strong>
          </div>
          <div class="q-mt-sm">
            {{ $t("complaintsReceiptLink") }}:
            <a :href="receipt.url" data-test="receipt-link">{{ receipt.url }}</a>
          </div>
          <p class="q-mt-md text-grey-8">{{ $t("complaintsReceiptKeep") }}</p>
        </q-card>

        <form v-else class="q-gutter-md" @submit.prevent="submit">
          <q-input v-model="form.who" :label="$t('complaintsFormWho')" outlined :rules="required" maxlength="200" />
          <q-input v-model="form.contact" :label="$t('complaintsFormContact')" outlined :rules="required" maxlength="200" />
          <q-input v-model="form.record" :label="$t('complaintsFormRecord')" outlined :rules="required" maxlength="500" />
          <q-input v-model="form.wrong" :label="$t('complaintsFormWrong')" type="textarea" outlined :rules="required" maxlength="5000" />
          <q-input v-model="form.harm" :label="$t('complaintsFormHarm')" type="textarea" outlined maxlength="3000" />
          <q-input v-model="form.remedy" :label="$t('complaintsFormRemedy')" type="textarea" outlined maxlength="3000" />
          <q-select
            v-model="form.language"
            :options="languageOptions"
            :label="$t('complaintsFormLanguage')"
            emit-value
            map-options
            outlined
          />
          <q-checkbox v-model="form.publishConsent" :label="$t('complaintsFormPublish')" />
          <!-- Honeypot: hidden from people, filled in by bots. -->
          <input
            v-model="form.website"
            type="text"
            name="website"
            tabindex="-1"
            autocomplete="off"
            class="hp"
            aria-hidden="true"
          />
          <div v-if="error" class="text-negative" role="alert">{{ error }}</div>
          <q-btn type="submit" color="primary" :label="$t('complaintsFormSubmit')" :loading="submitting" />
        </form>
      </section>

      <p class="q-mt-lg">
        <router-link to="/complaints/register">{{ $t("complaintsViewRegister") }}</router-link>
      </p>
    </article>
  </q-page>
</template>

<script>
import { httpsCallable } from "firebase/functions";
import { firebaseFunctions } from "@/boot/firebase";
import { getOperatorName } from "@/utils/operator";

// Keep this in step with what the app actually does: the form below is the channel
// this text promises. The accountable party's name is injected from configuration.
export default {
  name: "PageComplaints",
  data() {
    return {
      operatorName: getOperatorName(),
      form: {
        who: "",
        contact: "",
        record: "",
        wrong: "",
        harm: "",
        remedy: "",
        language: "en-us",
        publishConsent: false,
        website: ""
      },
      submitting: false,
      error: "",
      receipt: null,
      sections: [
        {
          title: "What you can complain about",
          items: [
            "A factual error in a record, model, dossier or ranking that Longecho publishes.",
            "Personal information about you that is published and should not be.",
            "How Longecho, or the person running it, handled your data, your account or an earlier complaint.",
            "Anything else you think Longecho got wrong. If it is not covered here we will still read it and tell you where to take it."
          ]
        },
        {
          title: "How to make a complaint",
          paragraphs: [
            "Use the form on this page. You do not need an account. Tell us who you are, how to reach you, which record is concerned, what is wrong, what harm it causes and what remedy you want.",
            "When you submit, you receive a reference number and a permanent link. The link opens your own copy of the complaint and its current status. Keep it: it is your receipt, and we cannot look it up for you without it."
          ]
        },
        {
          title: "What we promise",
          items: [
            "We acknowledge your complaint within 3 working days.",
            "We decide it, and tell you the decision and the reasons, within 20 working days.",
            "If we find an error in a published record, we correct it and note the correction on the record.",
            "If you are not satisfied with the decision, you may reply to us through the link or the contact you gave, and the decision will be looked at again."
          ]
        },
        {
          title: "Who is accountable",
          paragraphs: [
            `The accountable party is ${getOperatorName()}, who can be reached through the form on this page only, so that every complaint is recorded and receives a reference.`
          ]
        },
        {
          title: "Transparency: the public register",
          paragraphs: [
            "Decided complaints are listed on a public register, but only when you agree to that on the form. The register shows the date, the record concerned, the category and the outcome. It never shows your name, your contact details or what you wrote."
          ]
        },
        {
          title: "Your information",
          paragraphs: [
            "A complaint is personal data. It is stored in a database that web browsers cannot read, and it is used only to deal with your complaint. We keep a short-lived, hashed record of your network address to limit abuse. See the Privacy Policy for the rest."
          ]
        }
      ]
    };
  },
  computed: {
    required() {
      return [v => !!(v && String(v).trim()) || this.$t("complaintsFormRequired")];
    },
    languageOptions() {
      return [
        { value: "en-us", label: this.$t("complaintsLangEnglish") },
        { value: "zh-tw", label: this.$t("complaintsLangChinese") },
        { value: "other", label: this.$t("complaintsLangOther") }
      ];
    }
  },
  methods: {
    async submit() {
      if (this.submitting) return;
      this.error = "";
      this.submitting = true;
      try {
        const fn = httpsCallable(firebaseFunctions, "submitComplaint");
        const { data } = await fn({ ...this.form });
        this.receipt = {
          ref: data.ref,
          url: `${window.location.origin}${data.permalink}`
        };
      } catch (err) {
        this.error =
          err?.code === "functions/resource-exhausted"
            ? this.$t("complaintsRateLimited")
            : this.$t("complaintsSubmitFailed");
      } finally {
        this.submitting = false;
      }
    }
  }
};
</script>

<style scoped>
.policy {
  max-width: 760px;
  margin: 0 auto;
  line-height: 1.6;
}
.policy ul {
  padding-left: 1.2em;
}
.policy li {
  margin-bottom: 0.4em;
}
.hp {
  position: absolute;
  left: -10000px;
  width: 1px;
  height: 1px;
  opacity: 0;
}
</style>
