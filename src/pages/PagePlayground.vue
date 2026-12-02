<template>
  <q-page class="playground-page q-py-lg q-px-md">
    <div class="playground-container">
      <!-- Navigation & Header -->
      <div class="q-mb-lg">
        <router-link
          to="/landing"
          class="inline-flex items-center text-primary text-weight-medium text-body2 q-mb-sm"
          style="text-decoration: none;"
          data-testid="playground-back-link"
        >
          <q-icon name="arrow_back" size="18px" class="q-mr-xs" />
          {{ $t("playgroundPageBackHome") }}
        </router-link>
        <h1 class="text-h4 text-weight-bold text-grey-9 q-my-xs">
          {{ $t("playgroundPageTitle") }}
        </h1>
        <p class="text-subtitle1 text-grey-7 q-mb-none">
          {{ $t("playgroundPageSubtitle") }}
        </p>
      </div>

      <!-- Interactive Playground -->
      <leverage-playground
        v-if="isPlaygroundEnabled"
        :initial-scenario="initialScenario"
        :show-sample-link="true"
        :show-create-cta="true"
        :show-playground-link="false"
      />

      <!-- Feature-flag disabled fallback -->
      <q-banner
        v-else
        rounded
        class="bg-blue-1 text-grey-9 q-pa-md q-mb-lg"
        data-testid="playground-disabled-fallback"
      >
        <template v-slot:avatar>
          <q-icon name="info" color="primary" size="24px" />
        </template>
        <div class="text-subtitle2 text-weight-medium q-mb-xs">
          {{ $t("playgroundPageTitle") }}
        </div>
        <div class="row q-gutter-md q-mt-sm">
          <router-link to="/m/sample" class="text-primary text-weight-medium">
            {{ $t("playgroundExploreSampleCta") }} →
          </router-link>
          <router-link to="/auth?tab=register" class="text-primary text-weight-medium">
            {{ $t("playgroundCreateModelCta") }} →
          </router-link>
        </div>
      </q-banner>

      <!-- Formula & Systemic Leverage Explanation -->
      <q-card flat bordered class="q-mt-lg bg-grey-1">
        <q-card-section>
          <div class="row items-center q-mb-xs">
            <q-icon name="functions" color="primary" size="20px" class="q-mr-sm" />
            <div class="text-subtitle1 text-weight-bold text-grey-9">
              {{ $t("playgroundFormulaTitle") }}
            </div>
          </div>
          <p class="text-body2 text-grey-8 q-mb-none">
            {{ $t("playgroundFormulaDesc") }}
          </p>
        </q-card-section>
      </q-card>
    </div>
  </q-page>
</template>

<script>
import LeveragePlayground from "@/components/Model/LeveragePlayground.vue";
import { isFeatureEnabled } from "@/utils/featureFlags";

export default {
  name: "PagePlayground",
  components: {
    LeveragePlayground
  },
  computed: {
    isPlaygroundEnabled() {
      return isFeatureEnabled("onboardingLeveragePlayground", {}, true);
    },
    initialScenario() {
      const q = this.$route && this.$route.query ? this.$route.query.scenario : null;
      return typeof q === "string" && q ? q : "price-vs-volume";
    }
  }
};
</script>

<style scoped>
.playground-page {
  background-color: #ffffff;
}

.playground-container {
  max-width: 1080px;
  margin: 0 auto;
}
</style>
