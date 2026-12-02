/**
 * Runway Invariant & Financial Feasibility Guard
 *
 * Enforces a hard cumulative cash floor across simulation time steps and
 * portfolio optimization bundles, using mathjs currency units wired to
 * Fixer exchange rates.
 */

import { create, all } from "mathjs";
import { logger } from "@/utils/logger";

export const RUNWAY_BREACH_TAG = "RUNWAY_BREACH";
export const RUNWAY_WARNING_BUFFER_RATIO = 0.2;
export const RUNWAY_EPSILON = 1e-9;

/**
 * Create a mathjs instance with currency units registered from Fixer-style exchangeRates.
 * Mirrors the unit registration in src/workers/calc/engine.js.
 *
 * @param {Object|null} exchangeRates - { base: string, rates: Record<string, number> }
 * @returns {import("mathjs").MathJsInstance}
 */
export function createCurrencyMath(exchangeRates) {
  const math = create(all);
  if (!exchangeRates || !exchangeRates.base) {
    return math;
  }

  const base = String(exchangeRates.base).trim().toUpperCase();
  if (!base) return math;

  math.createUnit(base);
  const rates = exchangeRates.rates || {};
  Object.keys(rates)
    .filter((currency) => {
      const normalized = String(currency).trim().toUpperCase();
      return normalized && normalized !== base && Number(rates[currency]) > 0;
    })
    .forEach((currency) => {
      const normalized = String(currency).trim().toUpperCase();
      math.createUnit(
        normalized,
        math.unit(1 / Number(rates[currency]), base)
      );
    });

  return math;
}

/**
 * Convert a monetary amount between two currencies using mathjs units and FX rates.
 *
 * @param {number|string|null|undefined} amount
 * @param {string|null|undefined} fromCurrency
 * @param {string|null|undefined} toCurrency
 * @param {Object|null} exchangeRates
 * @param {import("mathjs").MathJsInstance|null} [mathInstance=null]
 * @returns {number|null}
 */
export function convertCurrencyWithMath(
  amount,
  fromCurrency,
  toCurrency,
  exchangeRates,
  mathInstance = null
) {
  if (amount === null || amount === undefined || amount === "") {
    return null;
  }
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount)) {
    return null;
  }

  const from = fromCurrency ? String(fromCurrency).trim().toUpperCase() : "";
  const to = toCurrency ? String(toCurrency).trim().toUpperCase() : "";

  if (!from || !to || from === to) {
    return numericAmount;
  }

  try {
    const m = mathInstance || createCurrencyMath(exchangeRates);
    return m.unit(numericAmount, from).toNumber(to);
  } catch (err) {
    logger.warn("Runway currency conversion failed", {
      fromCurrency: from,
      toCurrency: to,
      error: err?.message || String(err)
    });
    return null;
  }
}

/**
 * Resolve the configured runway floor from simulationParams into a target currency.
 *
 * @param {Object} simulationParams
 * @param {string} targetCurrency
 * @param {Object|null} exchangeRates
 * @param {import("mathjs").MathJsInstance|null} [mathInstance=null]
 * @returns {Object}
 */
export function resolveRunwayFloorInCurrency(
  simulationParams = {},
  targetCurrency = "USD",
  exchangeRates = null,
  mathInstance = null
) {
  const rawAmount = simulationParams?.runwayFloorAmount;
  const normalizedTarget =
    (targetCurrency || simulationParams?.currency || "USD").trim().toUpperCase() || null;

  if (
    rawAmount === null ||
    rawAmount === undefined ||
    rawAmount === "" ||
    !Number.isFinite(Number(rawAmount))
  ) {
    return {
      configured: false,
      floorInTargetCurrency: null,
      rawFloorAmount: null,
      floorCurrency: null,
      targetCurrency: normalizedTarget,
      fxRate: null
    };
  }

  const numericFloor = Number(rawAmount);
  const floorCurrency = (
    simulationParams?.runwayFloorCurrency ||
    simulationParams?.currency ||
    targetCurrency ||
    "USD"
  )
    .trim()
    .toUpperCase();

  const resolvedTarget = (
    targetCurrency ||
    simulationParams?.currency ||
    floorCurrency
  )
    .trim()
    .toUpperCase();

  const floorInTargetCurrency = convertCurrencyWithMath(
    numericFloor,
    floorCurrency,
    resolvedTarget,
    exchangeRates,
    mathInstance
  );

  if (floorInTargetCurrency === null) {
    return {
      configured: false,
      conversionError: true,
      rawFloorAmount: numericFloor,
      floorCurrency,
      targetCurrency: resolvedTarget,
      floorInTargetCurrency: null,
      fxRate: null
    };
  }

  const fxRate = convertCurrencyWithMath(
    1,
    floorCurrency,
    resolvedTarget,
    exchangeRates,
    mathInstance
  );

  return {
    configured: true,
    rawFloorAmount: numericFloor,
    floorCurrency,
    targetCurrency: resolvedTarget,
    floorInTargetCurrency,
    fxRate
  };
}

/**
 * Accumulate per-step cash flows into a cumulative cash balance series.
 *
 * @param {number[]} [stepCashFlows=[]]
 * @param {number} [initialCashBalance=0]
 * @returns {{ cumulativeCashSeries: number[], minCumulativeCash: number, minCashStepIndex: number }}
 */
export function computeCumulativeCashSeries(stepCashFlows = [], initialCashBalance = 0) {
  const start = Number(initialCashBalance) || 0;
  if (!Array.isArray(stepCashFlows) || stepCashFlows.length === 0) {
    return {
      cumulativeCashSeries: [],
      minCumulativeCash: start,
      minCashStepIndex: 0
    };
  }

  const cumulativeCashSeries = [];
  let running = start;
  let minCumulativeCash = Infinity;
  let minCashStepIndex = 0;

  for (let i = 0; i < stepCashFlows.length; i++) {
    running += Number(stepCashFlows[i]) || 0;
    cumulativeCashSeries.push(running);
    if (running < minCumulativeCash) {
      minCumulativeCash = running;
      minCashStepIndex = i;
    }
  }

  return {
    cumulativeCashSeries,
    minCumulativeCash,
    minCashStepIndex
  };
}

/**
 * Evaluate cumulative cash runway against the configured runway floor across time steps.
 *
 * @param {Object} params
 * @param {number[]} params.stepCashFlows
 * @param {number[]|null} [params.baselineStepCashFlows=null]
 * @param {number[]} [params.timeSPoints=[]]
 * @param {Object} [params.simulationParams={}]
 * @param {string} [params.modelCurrency='USD']
 * @param {Object|null} [params.exchangeRates=null]
 * @param {import("mathjs").MathJsInstance|null} [params.mathInstance=null]
 * @param {number} [params.initialCashBalance]
 * @param {number} [params.bufferRatio=RUNWAY_WARNING_BUFFER_RATIO]
 * @returns {Object}
 */
export function evaluateRunwayFromCashFlows({
  stepCashFlows = [],
  baselineStepCashFlows = null,
  timeSPoints = [],
  simulationParams = {},
  modelCurrency = "USD",
  exchangeRates = null,
  mathInstance = null,
  initialCashBalance,
  bufferRatio = RUNWAY_WARNING_BUFFER_RATIO
}) {
  const effectiveInitialCash =
    initialCashBalance !== undefined && initialCashBalance !== null
      ? Number(initialCashBalance) || 0
      : Number(simulationParams?.initialCashBalance) || 0;

  const resolved = resolveRunwayFloorInCurrency(
    simulationParams,
    modelCurrency,
    exchangeRates,
    mathInstance
  );

  const {
    cumulativeCashSeries,
    minCumulativeCash,
    minCashStepIndex
  } = computeCumulativeCashSeries(stepCashFlows, effectiveInitialCash);

  const marginalCashFlowSeries = Array.isArray(stepCashFlows)
    ? stepCashFlows.map(
        (val, idx) =>
          (Number(val) || 0) -
          (Array.isArray(baselineStepCashFlows)
            ? Number(baselineStepCashFlows[idx]) || 0
            : 0)
      )
    : [];

  if (!resolved.configured) {
    return {
      configured: false,
      breached: false,
      status: "unconfigured",
      disqualificationTag: null,
      disqualificationTags: [],
      isDisqualified: false,
      rankingStatus: "ELIGIBLE",
      minCumulativeCash,
      minCashStepIndex,
      minCashTimeS: timeSPoints[minCashStepIndex] ?? null,
      floorAmount: null,
      floorCurrency: null,
      floorInModelCurrency: null,
      modelCurrency: resolved.targetCurrency || modelCurrency,
      safetyMargin: null,
      safetyMarginInFloorCurrency: null,
      warningBuffer: null,
      belowBuffer: false,
      isActionCaused: false,
      cumulativeCashSeries,
      marginalCashFlowSeries
    };
  }

  const floor = resolved.floorInTargetCurrency;
  const safetyMargin = minCumulativeCash - floor;
  const breached = safetyMargin < -RUNWAY_EPSILON;
  const effectiveBufferRatio =
    typeof bufferRatio === "number" && Number.isFinite(bufferRatio) && bufferRatio >= 0
      ? bufferRatio
      : RUNWAY_WARNING_BUFFER_RATIO;
  const warningBuffer = Math.abs(floor) * effectiveBufferRatio;
  const belowBuffer =
    !breached &&
    (warningBuffer > 0
      ? safetyMargin <= warningBuffer + RUNWAY_EPSILON
      : safetyMargin <= RUNWAY_EPSILON);
  const status = breached ? "breach" : belowBuffer ? "warning" : "safe";

  let isActionCaused = breached;
  if (Array.isArray(baselineStepCashFlows) && baselineStepCashFlows.length > 0) {
    const baselineAcc = computeCumulativeCashSeries(
      baselineStepCashFlows,
      effectiveInitialCash
    );
    isActionCaused = breached && baselineAcc.minCumulativeCash >= floor - RUNWAY_EPSILON;
  }

  const safetyMarginInFloorCurrency = convertCurrencyWithMath(
    safetyMargin,
    resolved.targetCurrency,
    resolved.floorCurrency,
    exchangeRates,
    mathInstance
  );

  const disqualificationTag = breached ? RUNWAY_BREACH_TAG : null;
  const disqualificationTags = breached ? [RUNWAY_BREACH_TAG] : [];

  return {
    configured: true,
    breached,
    status,
    disqualificationTag,
    disqualificationTags,
    isDisqualified: breached,
    rankingStatus: breached ? "DISQUALIFIED" : "ELIGIBLE",
    minCumulativeCash,
    minCashStepIndex,
    minCashTimeS: timeSPoints[minCashStepIndex] ?? null,
    floorAmount: resolved.rawFloorAmount,
    floorCurrency: resolved.floorCurrency,
    floorInModelCurrency: floor,
    modelCurrency: resolved.targetCurrency,
    safetyMargin,
    safetyMarginInFloorCurrency,
    warningBuffer,
    belowBuffer,
    isActionCaused,
    cumulativeCashSeries,
    marginalCashFlowSeries
  };
}

/**
 * Extract per-step marginal cash flow series for an action, falling back to
 * an upfront outflow of outstandingDirectCosts if no time-series is present.
 *
 * @param {Object} action
 * @returns {number[]}
 */
export function extractActionCashFlowSeries(action = {}) {
  if (Array.isArray(action.cashFlowSeries) && action.cashFlowSeries.length > 0) {
    return action.cashFlowSeries.map((v) => Number(v) || 0);
  }
  const evalSeries =
    action.runwayEvaluation?.marginalCashFlowSeries ||
    action.effectiveResultsNumbers?.runwayEvaluation?.marginalCashFlowSeries;
  if (Array.isArray(evalSeries) && evalSeries.length > 0) {
    return evalSeries.map((v) => Number(v) || 0);
  }
  const cost = Math.max(
    0,
    Number(action.outstandingDirectCosts ?? action.outstandingDirectCost) || 0
  );
  return [-cost];
}

/**
 * Evaluate cumulative cash runway feasibility for a portfolio bundle of actions.
 *
 * @param {Array} [actions=[]]
 * @param {Object} [constraints={}]
 * @returns {Object}
 */
export function evaluatePortfolioRunway(actions = [], constraints = {}) {
  const baselineCashFlowSeries = Array.isArray(constraints.baselineCashFlowSeries)
    ? constraints.baselineCashFlowSeries
    : [];

  const actionSeriesList = Array.isArray(actions)
    ? actions.map((act) => extractActionCashFlowSeries(act))
    : [];

  const maxLen = Math.max(
    1,
    baselineCashFlowSeries.length,
    ...actionSeriesList.map((s) => s.length)
  );

  const combinedStepCashFlows = [];
  for (let t = 0; t < maxLen; t++) {
    let stepTotal = Number(baselineCashFlowSeries[t]) || 0;
    for (const s of actionSeriesList) {
      stepTotal += Number(s[t]) || 0;
    }
    combinedStepCashFlows.push(stepTotal);
  }

  const evalResult = evaluateRunwayFromCashFlows({
    stepCashFlows: combinedStepCashFlows,
    baselineStepCashFlows: baselineCashFlowSeries.length > 0 ? baselineCashFlowSeries : null,
    simulationParams: {
      runwayFloorAmount: constraints.runwayFloorAmount,
      runwayFloorCurrency: constraints.runwayFloorCurrency,
      initialCashBalance: constraints.initialCashBalance
    },
    modelCurrency: constraints.modelCurrency || "USD",
    exchangeRates: constraints.exchangeRates || null,
    bufferRatio: constraints.runwayBufferRatio
  });

  return {
    feasible: !evalResult.breached,
    reason: evalResult.breached ? "runway_breach" : null,
    ...evalResult
  };
}
