export const PLAN_ALLOWANCES = { starter: 50000, growth: 500000 };

export function usagePercent(used, allowance) {
  if (!(allowance > 0) || !(used > 0)) return 0;
  return Math.floor((used / allowance) * 100);
}
export function usageLevel(percent) {
  if (percent >= 95) return "critical";
  if (percent >= 80) return "warning";
  return "normal";
}
export function usageColor(level) {
  return { critical: "negative", warning: "warning", normal: "positive" }[level] || "positive";
}
