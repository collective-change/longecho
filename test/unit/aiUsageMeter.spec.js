import { describe, it, expect } from "vitest";
import { mount } from "@vue/test-utils";
import * as All from "quasar";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import AiUsageMeter from "@/components/Ai/AiUsageMeter.vue";
import { usagePercent, usageLevel, usageColor, PLAN_ALLOWANCES } from "@/utils/aiUsage";

const { Quasar } = All;
const components = Object.fromEntries(Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function"));
const m = props => mount(AiUsageMeter, {
  props,
  global: { plugins: [[Quasar, { components }], createI18n({ legacy: true, locale: "en-us", messages })] }
});

describe("ai usage helpers", () => {
  it("computes percentages safely", () => {
    expect(usagePercent(25000, 50000)).toBe(50);
    expect(usagePercent(1, 0)).toBe(0);
    expect(usagePercent(-5, 100)).toBe(0);
    expect(usagePercent(250000, PLAN_ALLOWANCES.growth)).toBe(50);
  });
  it("maps thresholds", () => {
    expect(usageLevel(79)).toBe("normal");
    expect(usageLevel(80)).toBe("warning");
    expect(usageLevel(94)).toBe("warning");
    expect(usageLevel(95)).toBe("critical");
    expect(usageColor("critical")).toBe("negative");
    expect(usageColor("warning")).toBe("warning");
  });
});

describe("AiUsageMeter", () => {
  it("shows usage with no banner below 80%", () => {
    const w = m({ used: 10000, allowance: 50000 });
    expect(w.find("[data-test=usage-text]").text()).toContain("10,000 of 50,000");
    expect(w.find("[data-test=banner]").exists()).toBe(false);
    expect(w.find("[data-test=badge]").exists()).toBe(false);
  });
  it("warns at 80%", () => {
    const w = m({ used: 40000, allowance: 50000 });
    expect(w.find("[data-test=banner]").classes()).toContain("bg-warning");
    expect(w.find("[data-test=badge]").text()).toBe("80%");
  });
  it("is critical at 95%", () => {
    const w = m({ used: 475000, allowance: 500000 });
    expect(w.find("[data-test=banner]").classes()).toContain("bg-negative");
    expect(w.find("[data-test=banner]").text()).toContain("95 percent");
  });
  it("caps the bar when over allowance", () => {
    const w = m({ used: 100000, allowance: 50000 });
    expect(w.vm.ratio).toBe(1);
    expect(w.find("[data-test=badge]").text()).toBe("200%");
  });
});
