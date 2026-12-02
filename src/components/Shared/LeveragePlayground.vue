<template>
  <model-leverage-playground v-bind="$attrs" />
</template>

<script>
import ModelLeveragePlayground from "@/components/Model/LeveragePlayground.vue";

export default {
  name: "SharedLeveragePlayground",
  inheritAttrs: false,
  components: {
    ModelLeveragePlayground
  }
};
</script>
