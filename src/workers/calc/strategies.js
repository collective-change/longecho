// Calculation strategies, keyed by the `calculationType` of a worker message.
// Each strategy is a pure function: (engine, data) => void. Results leave the
// engine through its ports, never through Worker globals.

export const calculationStrategies = {
  // Simulate the baseline (no actions) and post its results.
  baseline: (engine, data) => engine.baseline(data),
  // Simulate the baseline, then the requested actions.
  actions: (engine, data) => engine.actions(data)
};

export function getCalculationStrategy(calculationType) {
  return Object.prototype.hasOwnProperty.call(
    calculationStrategies,
    calculationType
  )
    ? calculationStrategies[calculationType]
    : null;
}

// Routes a message payload to its strategy. Returns false if the
// calculationType is not recognized.
export function runCalculation(engine, data) {
  const strategy = getCalculationStrategy(data && data.calculationType);
  if (!strategy) return false;
  strategy(engine, data);
  return true;
}