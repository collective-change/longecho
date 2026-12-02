import { signedSqrt } from "@/utils/leverage";

/**
 * Canonical Mipa/Longecho action leverage calculation (matches calcWorker.js & modelDossier.js).
 *
 *   totalCostDenominator = C + E
 *   totalRoi = netBenefit / totalCostDenominator
 *   rawLeverage = ((netBenefit * totalRoi) / C) * Math.sign(netBenefit)
 *   actionLeverage = signedSqrt(rawLeverage)
 *
 * When outstanding direct cost C <= 0, leverage is null.
 *
 * @param {{ netBenefit: number, directCost: number, indirectCost?: number }} params
 * @returns {{ netBenefit: number, directCost: number, indirectCost: number, totalRoi: number|null, actionLeverage: number|null }}
 */
export function computePlaygroundLeverage({ netBenefit, directCost, indirectCost = 0 }) {
  const net = Number.isFinite(Number(netBenefit)) ? Number(netBenefit) : 0;
  const C = Math.max(0, Number.isFinite(Number(directCost)) ? Number(directCost) : 0);
  const E = Math.max(0, Number.isFinite(Number(indirectCost)) ? Number(indirectCost) : 0);
  const totalCostDenominator = C + E;

  let totalRoi = null;
  if (totalCostDenominator > 0) {
    const roi = net / totalCostDenominator;
    totalRoi = Number.isFinite(roi) ? roi : null;
  }

  let actionLeverage = null;
  if (C > 0 && totalRoi !== null) {
    const raw = ((net * totalRoi) / C) * Math.sign(net);
    actionLeverage = signedSqrt(raw);
  }

  return {
    netBenefit: Math.round(net),
    directCost: Math.round(C),
    indirectCost: Math.round(E),
    totalRoi: totalRoi !== null ? Number(totalRoi.toFixed(2)) : null,
    actionLeverage: actionLeverage !== null ? Number(actionLeverage.toFixed(2)) : null
  };
}

function clamp(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function simulateVolunteerMonths({ months, initialVolunteers, monthlyInflow, monthlyChurn }) {
  let volunteers = initialVolunteers;
  let totalVolunteerMonths = 0;
  for (let m = 0; m < months; m++) {
    volunteers = Math.max(0, volunteers + monthlyInflow - volunteers * monthlyChurn);
    totalVolunteerMonths += volunteers;
  }
  return totalVolunteerMonths;
}

/**
 * Preset intuitive dilemmas for the 30-second Onboarding Leverage Playground (todo483).
 * Pure synchronous math (<1ms per evaluation) with zero external/network dependencies.
 */
export const PLAYGROUND_SCENARIOS = [
  {
    id: "price-vs-volume",
    icon: "sell",
    titleKey: "playgroundScenarioPriceTitle",
    promptKey: "playgroundScenarioPricePrompt",
    optionA: {
      id: "adjust-price",
      titleKey: "playgroundPriceOptionATitle",
      descKey: "playgroundPriceOptionADesc"
    },
    optionB: {
      id: "grow-volume",
      titleKey: "playgroundPriceOptionBTitle",
      descKey: "playgroundPriceOptionBDesc"
    },
    sliders: [
      {
        id: "priceChangePct",
        labelKey: "playgroundSliderPriceChange",
        min: -20,
        max: 30,
        step: 1,
        defaultValue: 10,
        unit: "%",
        signed: true
      },
      {
        id: "volumeLiftPct",
        labelKey: "playgroundSliderVolumeLift",
        min: 0,
        max: 60,
        step: 2,
        defaultValue: 24,
        unit: "%",
        signed: true
      },
      {
        id: "priceSensitivity",
        labelKey: "playgroundSliderPriceSensitivity",
        min: 0.2,
        max: 2.0,
        step: 0.1,
        defaultValue: 0.7,
        unit: "x",
        signed: false
      }
    ],
    evaluate(rawValues = {}) {
      const priceChangePct = clamp(rawValues.priceChangePct, -20, 30, 10);
      const volumeLiftPct = clamp(rawValues.volumeLiftPct, 0, 60, 24);
      const priceSensitivity = clamp(rawValues.priceSensitivity, 0.2, 2.0, 0.7);

      const basePrice = 50;
      const unitCost = 20;
      const baseMonthlyUnits = 1000;
      const months = 12;
      const baseAnnualProfit = months * baseMonthlyUnits * (basePrice - unitCost);

      // Option A: Price adjustment (low direct rollout cost, sensitive to elasticity)
      const directCostA = 3000;
      const newPrice = basePrice * (1 + priceChangePct / 100);
      const adjustedUnits = baseMonthlyUnits * Math.max(0.1, 1 - priceSensitivity * (priceChangePct / 100));
      const newAnnualProfitA = months * adjustedUnits * (newPrice - unitCost);
      const netBenefitA = newAnnualProfitA - baseAnnualProfit - directCostA;
      const metricsA = computePlaygroundLeverage({
        netBenefit: netBenefitA,
        directCost: directCostA,
        indirectCost: 0
      });

      // Option B: Volume campaign (higher acquisition spend + fulfillment scaling overhead)
      const directCostB = 15000 + volumeLiftPct * 1200;
      const addedUnits = baseMonthlyUnits * (volumeLiftPct / 100);
      const addedProfitB = months * addedUnits * (basePrice - unitCost);
      const indirectCostB = months * addedUnits * 6;
      const netBenefitB = addedProfitB - directCostB - indirectCostB;
      const metricsB = computePlaygroundLeverage({
        netBenefit: netBenefitB,
        directCost: directCostB,
        indirectCost: indirectCostB
      });

      return {
        optionA: metricsA,
        optionB: metricsB,
        factors: [
          { id: "price", labelKey: "playgroundFactorPrice", value: Number(newPrice.toFixed(2)), format: "currency" },
          { id: "unitCost", labelKey: "playgroundFactorUnitCost", value: unitCost, format: "currency" },
          { id: "volume", labelKey: "playgroundFactorVolume", value: Math.round(adjustedUnits), format: "integer" },
          { id: "marketingSpend", labelKey: "playgroundFactorMarketingSpend", value: Math.round(directCostB), format: "currency" }
        ]
      };
    }
  },
  {
    id: "hiring-vs-runway",
    icon: "groups",
    titleKey: "playgroundScenarioHiringTitle",
    promptKey: "playgroundScenarioHiringPrompt",
    optionA: {
      id: "expand-headcount",
      titleKey: "playgroundHiringOptionATitle",
      descKey: "playgroundHiringOptionADesc"
    },
    optionB: {
      id: "automate-workflow",
      titleKey: "playgroundHiringOptionBTitle",
      descKey: "playgroundHiringOptionBDesc"
    },
    sliders: [
      {
        id: "newHires",
        labelKey: "playgroundSliderNewHires",
        min: 1,
        max: 10,
        step: 1,
        defaultValue: 3,
        unit: "",
        signed: false
      },
      {
        id: "rampMonths",
        labelKey: "playgroundSliderRampMonths",
        min: 1,
        max: 9,
        step: 1,
        defaultValue: 4,
        unitKey: "playgroundUnitMonths",
        signed: false
      },
      {
        id: "automationGainPct",
        labelKey: "playgroundSliderAutomationGain",
        min: 5,
        max: 50,
        step: 5,
        defaultValue: 25,
        unit: "%",
        signed: true
      }
    ],
    evaluate(rawValues = {}) {
      const newHires = clamp(rawValues.newHires, 1, 10, 3);
      const rampMonths = clamp(rawValues.rampMonths, 1, 9, 4);
      const automationGainPct = clamp(rawValues.automationGainPct, 5, 50, 25);

      const horizonMonths = 18;
      const monthlySalary = 10000;
      const monthlyOutputValue = 220000 / 12;
      const existingTeamSize = 8;

      // Option A: Expand headcount (high upfront runway burn + mentor onboarding drag)
      const directCostA = newHires * (monthlySalary * horizonMonths + 12000);
      const indirectCostA = newHires * rampMonths * 4500;
      const productiveMonths = Math.max(0, horizonMonths - rampMonths);
      const grossValueA = newHires * productiveMonths * monthlyOutputValue;
      const netBenefitA = grossValueA - directCostA - indirectCostA;
      const metricsA = computePlaygroundLeverage({
        netBenefit: netBenefitA,
        directCost: directCostA,
        indirectCost: indirectCostA
      });

      // Option B: Automate core workflow bottlenecks (modest direct cost, preserves runway)
      const directCostB = 18000 + automationGainPct * 600;
      const indirectCostB = 9000;
      const postBuildMonths = 15;
      const grossValueB = existingTeamSize * (automationGainPct / 100) * postBuildMonths * monthlyOutputValue * 0.45;
      const netBenefitB = grossValueB - directCostB - indirectCostB;
      const metricsB = computePlaygroundLeverage({
        netBenefit: netBenefitB,
        directCost: directCostB,
        indirectCost: indirectCostB
      });

      return {
        optionA: metricsA,
        optionB: metricsB,
        factors: [
          { id: "teamSize", labelKey: "playgroundFactorTeamSize", value: existingTeamSize + newHires, format: "integer" },
          { id: "runwayBurn", labelKey: "playgroundFactorRunwayBurn", value: Math.round(directCostA), format: "currency" },
          { id: "automationBudget", labelKey: "playgroundFactorAutomationBudget", value: Math.round(directCostB), format: "currency" },
          { id: "horizon", labelKey: "playgroundFactorHorizon", value: horizonMonths, format: "months" }
        ]
      };
    }
  },
  {
    id: "outreach-vs-retention",
    icon: "volunteer_activism",
    titleKey: "playgroundScenarioRetentionTitle",
    promptKey: "playgroundScenarioRetentionPrompt",
    optionA: {
      id: "recruitment-drive",
      titleKey: "playgroundRetentionOptionATitle",
      descKey: "playgroundRetentionOptionADesc"
    },
    optionB: {
      id: "retention-program",
      titleKey: "playgroundRetentionOptionBTitle",
      descKey: "playgroundRetentionOptionBDesc"
    },
    sliders: [
      {
        id: "newRecruitsPerMonth",
        labelKey: "playgroundSliderRecruitsPerMonth",
        min: 1,
        max: 15,
        step: 1,
        defaultValue: 4,
        unit: "",
        signed: true
      },
      {
        id: "churnReductionPct",
        labelKey: "playgroundSliderChurnReduction",
        min: 5,
        max: 60,
        step: 5,
        defaultValue: 30,
        unit: "%",
        signed: false
      },
      {
        id: "baseChurnPct",
        labelKey: "playgroundSliderBaseChurn",
        min: 4,
        max: 20,
        step: 1,
        defaultValue: 10,
        unit: "%",
        signed: false
      }
    ],
    evaluate(rawValues = {}) {
      const newRecruitsPerMonth = clamp(rawValues.newRecruitsPerMonth, 1, 15, 4);
      const churnReductionPct = clamp(rawValues.churnReductionPct, 5, 60, 30);
      const baseChurnPct = clamp(rawValues.baseChurnPct, 4, 20, 10);

      const months = 24;
      const initialVolunteers = 50;
      const baseInflow = 5;
      const baseChurn = baseChurnPct / 100;
      const valuePerVolunteerMonth = 180;

      const baseVolunteerMonths = simulateVolunteerMonths({
        months,
        initialVolunteers,
        monthlyInflow: baseInflow,
        monthlyChurn: baseChurn
      });

      // Option A: Recruitment drive (pouring more people into the top of the funnel)
      const directCostA = 4000 + newRecruitsPerMonth * 1200;
      const monthsA = simulateVolunteerMonths({
        months,
        initialVolunteers,
        monthlyInflow: baseInflow + newRecruitsPerMonth,
        monthlyChurn: baseChurn
      });
      const marginalMonthsA = monthsA - baseVolunteerMonths;
      const indirectCostA = Math.max(0, marginalMonthsA * 18);
      const netBenefitA = marginalMonthsA * valuePerVolunteerMonth - directCostA - indirectCostA;
      const metricsA = computePlaygroundLeverage({
        netBenefit: netBenefitA,
        directCost: directCostA,
        indirectCost: indirectCostA
      });

      // Option B: Retention & support program (plugging the feedback-loop leak)
      const directCostB = 3500 + churnReductionPct * 90;
      const improvedChurn = baseChurn * (1 - churnReductionPct / 100);
      const monthsB = simulateVolunteerMonths({
        months,
        initialVolunteers,
        monthlyInflow: baseInflow,
        monthlyChurn: improvedChurn
      });
      const marginalMonthsB = monthsB - baseVolunteerMonths;
      const indirectCostB = Math.max(0, marginalMonthsB * 12);
      const netBenefitB = marginalMonthsB * valuePerVolunteerMonth - directCostB - indirectCostB;
      const metricsB = computePlaygroundLeverage({
        netBenefit: netBenefitB,
        directCost: directCostB,
        indirectCost: indirectCostB
      });

      return {
        optionA: metricsA,
        optionB: metricsB,
        factors: [
          { id: "initialVolunteers", labelKey: "playgroundFactorInitialVolunteers", value: initialVolunteers, format: "integer" },
          { id: "monthlyInflow", labelKey: "playgroundFactorMonthlyInflow", value: baseInflow + newRecruitsPerMonth, format: "integer" },
          { id: "retentionChurn", labelKey: "playgroundFactorRetentionChurn", value: Number((improvedChurn * 100).toFixed(1)), format: "percent" },
          { id: "horizon", labelKey: "playgroundFactorHorizon", value: months, format: "months" }
        ]
      };
    }
  }
];

export function getPlaygroundScenario(scenarioId) {
  return PLAYGROUND_SCENARIOS.find((s) => s.id === scenarioId) || PLAYGROUND_SCENARIOS[0];
}

export function getDefaultSliderValues(scenarioId) {
  const scenario = getPlaygroundScenario(scenarioId);
  const values = {};
  for (const slider of scenario.sliders) {
    values[slider.id] = slider.defaultValue;
  }
  return values;
}

/**
 * Evaluates a scenario and returns Option A & B metrics, winner, relative bar widths, and insight key.
 *
 * @param {string} scenarioId
 * @param {Record<string, number>} sliderValues
 */
export function evaluatePlaygroundScenario(scenarioId, sliderValues = {}) {
  const scenario = getPlaygroundScenario(scenarioId);
  const { optionA, optionB, factors = [] } = scenario.evaluate(sliderValues);

  const levA = optionA.actionLeverage ?? -Infinity;
  const levB = optionB.actionLeverage ?? -Infinity;

  let winner = "tie";
  if (Math.abs(levA - levB) >= 0.05) {
    winner = levA > levB ? "A" : "B";
  }

  const rankA = levA >= levB ? 1 : 2;
  const rankB = levA >= levB ? 2 : 1;

  const maxAbs = Math.max(
    Math.abs(optionA.actionLeverage || 0),
    Math.abs(optionB.actionLeverage || 0),
    1
  );

  const barPctA = Math.min(100, Math.round((Math.abs(optionA.actionLeverage || 0) / maxAbs) * 100));
  const barPctB = Math.min(100, Math.round((Math.abs(optionB.actionLeverage || 0) / maxAbs) * 100));

  let insightKey = "playgroundInsightTie";
  if (levA < 0 && levB < 0) {
    insightKey = "playgroundInsightBothNegative";
  } else if (winner === "A") {
    insightKey = optionA.directCost < optionB.directCost
      ? "playgroundInsightWinsLowCost"
      : "playgroundInsightWinsScale";
  } else if (winner === "B") {
    insightKey = optionB.directCost < optionA.directCost
      ? "playgroundInsightWinsLowCost"
      : "playgroundInsightWinsScale";
  }

  const enrichedA = {
    ...scenario.optionA,
    ...optionA,
    rank: rankA,
    barPct: barPctA,
    isWinner: winner === "A"
  };

  const enrichedB = {
    ...scenario.optionB,
    ...optionB,
    rank: rankB,
    barPct: barPctB,
    isWinner: winner === "B"
  };

  const rankedActions = [
    { key: "A", ...enrichedA },
    { key: "B", ...enrichedB }
  ].sort((a, b) => a.rank - b.rank);

  return {
    scenarioId: scenario.id,
    optionA: enrichedA,
    optionB: enrichedB,
    rankedActions,
    factors,
    winner,
    insightKey
  };
}
