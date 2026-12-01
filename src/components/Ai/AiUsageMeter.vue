<template>
  <div class="ai-usage-meter" data-test="ai-usage-meter">
    <div class="row justify-between text-caption">
      <span data-test="usage-text">{{ $t("aiMeterUsage", { used: usedText, allowance: allowanceText }) }}</span>
      <q-badge v-if="level !== 'normal'" :color="color" :label="`${percent}%`" data-test="badge" />
    </div>
    <q-linear-progress :value="ratio" :color="color" rounded size="10px" class="q-mt-xs" data-test="bar" />
    <q-banner v-if="level !== 'normal'" dense rounded :class="'q-mt-sm bg-' + color + ' text-white'" data-test="banner">
      {{ $t(level === "critical" ? "aiMeterCritical" : "aiMeterWarning", { percent }) }}
    </q-banner>
  </div>
</template>

<script>
import { usagePercent, usageLevel, usageColor } from "@/utils/aiUsage";

export default {
  name: "AiUsageMeter",
  props: {
    used: { type: Number, default: 0 },
    allowance: { type: Number, default: 50000 }
  },
  computed: {
    percent() { return usagePercent(this.used, this.allowance); },
    ratio() { return Math.min(1, this.percent / 100); },
    level() { return usageLevel(this.percent); },
    color() { return usageColor(this.level); },
    usedText() { return this.used.toLocaleString("en-US"); },
    allowanceText() { return this.allowance.toLocaleString("en-US"); }
  }
};
</script>
