// Deterministic model calculation fingerprinting and baseline freshness derivation.
// Aligns client-side baseline status with src/core/fsm/machines/calcRun.js.

function canonicalizeValue(value) {
  if (value === undefined) return null;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item));
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    const entry = value[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeValue(entry);
    }
  }
  return sorted;
}

function canonicalizeIdList(list) {
  if (!Array.isArray(list)) return [];
  return [...list].map((item) => String(item)).sort();
}

function canonicalizeNode(node) {
  if (!node || typeof node !== "object") return null;
  // Exclude cosmetic/UI fields (x, y, fx, fy, notes, isNew, name, groupId, class)
  // so graph layout drags or note edits never falsely invalidate a baseline.
  return {
    id: node.id != null ? String(node.id) : "",
    symbol: node.symbol != null ? String(node.symbol) : "",
    sysFormula: node.sysFormula != null ? String(node.sysFormula) : "",
    symbolFormula: node.symbolFormula != null ? String(node.symbolFormula) : "",
    unit: node.unit != null ? String(node.unit) : "",
    influencers: canonicalizeIdList(node.influencers),
    blockingInfluencers: canonicalizeIdList(node.blockingInfluencers),
    isHourlyCost: Boolean(node.isHourlyCost),
    initialValue: canonicalizeValue(node.initialValue ?? null),
    timeSeries: canonicalizeValue(node.timeSeries ?? null)
  };
}

function fnv1a64Hex(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (c + (i & 0xff)) & 0xffff;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

/**
 * Compute a deterministic calculation fingerprint for a model's semantic inputs.
 */
export function computeModelCalcHash({
  nodes = [],
  simulationParams = null,
  roleNodes = null,
  customVariables = null,
  customUnitConversions = null
} = {}) {
  const safeNodes = Array.isArray(nodes)
    ? nodes
        .map(canonicalizeNode)
        .filter(Boolean)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    : [];

  const canonicalPayload = {
    nodes: safeNodes,
    simulationParams: canonicalizeValue(simulationParams ?? null),
    roleNodes: canonicalizeValue(roleNodes ?? null),
    customVariables: canonicalizeValue(customVariables ?? null),
    customUnitConversions: canonicalizeValue(customUnitConversions ?? null)
  };

  return fnv1a64Hex(JSON.stringify(canonicalPayload));
}

const ROLE_SUMMARY_KEYS = ["worldBenefit", "orgBenefit", "orgCost", "worldCost"];

/**
 * Extract the final finite numeric value for each role factor from a baseline result.
 */
export function extractRoleEndValues(baseline, roleNodes = {}) {
  const out = {
    worldBenefit: null,
    orgBenefit: null,
    orgCost: null,
    worldCost: null
  };
  const nodesValues = baseline && baseline.nodesValues;
  if (!nodesValues || typeof nodesValues !== "object" || !roleNodes || typeof roleNodes !== "object") {
    return out;
  }
  for (const key of ROLE_SUMMARY_KEYS) {
    const nodeId = roleNodes[key];
    if (!nodeId) continue;
    const series = nodesValues[nodeId];
    if (!Array.isArray(series) || series.length === 0) continue;
    for (let i = series.length - 1; i >= 0; i--) {
      const val = series[i];
      if (typeof val === "number" && Number.isFinite(val)) {
        out[key] = val;
        break;
      }
    }
  }
  return out;
}

/**
 * Derive the current baseline status for a model, enforcing staleness when the
 * model's calculation hash changes after a baseline run.
 */
export function deriveModelBaselineStatus({
  modelId,
  currentModelHash = null,
  baseline = null,
  isRunning = false,
  lastRun = null,
  roleNodes = {}
} = {}) {
  if (isRunning) {
    return {
      status: "running",
      isFresh: false,
      isStale: false,
      reason: null,
      factorCount: 0,
      horizonPoints: 0,
      roleEndValues: {}
    };
  }

  const hasMatchingBaseline = Boolean(
    modelId &&
      baseline &&
      String(baseline.modelId) === String(modelId) &&
      Array.isArray(baseline.timeSPoints) &&
      baseline.timeSPoints.length > 0
  );

  const baselineIsStale =
    hasMatchingBaseline &&
    typeof baseline.modelHash === "string" &&
    baseline.modelHash.length > 0 &&
    typeof currentModelHash === "string" &&
    currentModelHash.length > 0 &&
    baseline.modelHash !== currentModelHash;

  const hasFreshBaseline = hasMatchingBaseline && !baselineIsStale;

  if (
    !hasFreshBaseline &&
    lastRun &&
    lastRun.status === "failed" &&
    modelId &&
    String(lastRun.modelId) === String(modelId) &&
    (!currentModelHash || !lastRun.modelHash || lastRun.modelHash === currentModelHash)
  ) {
    return {
      status: "failed",
      isFresh: false,
      isStale: false,
      reason: lastRun.errorType || "calc_failed",
      errorMessage: lastRun.errorMessage || "",
      factorCount: 0,
      horizonPoints: 0,
      roleEndValues: {}
    };
  }

  if (!hasMatchingBaseline) {
    return {
      status: "uncalculated",
      isFresh: false,
      isStale: false,
      reason: null,
      factorCount: 0,
      horizonPoints: 0,
      roleEndValues: {}
    };
  }

  const factorCount =
    baseline.nodesValues && typeof baseline.nodesValues === "object"
      ? Object.keys(baseline.nodesValues).length
      : 0;
  const horizonPoints = baseline.timeSPoints.length;
  const roleEndValues = extractRoleEndValues(baseline, roleNodes);

  if (baselineIsStale) {
    return {
      status: "stale",
      isFresh: false,
      isStale: true,
      reason: "model_edited",
      factorCount,
      horizonPoints,
      roleEndValues
    };
  }

  return {
    status: "succeeded",
    isFresh: true,
    isStale: false,
    reason: null,
    factorCount,
    horizonPoints,
    roleEndValues
  };
}
