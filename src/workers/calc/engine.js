// Pure calculation engine for the calculation worker.
//
// No Worker or browser globals are used here. Everything that touches the
// outside world (posting messages, Firestore, IndexedDB) goes through the
// `ports` object, so the engine can be imported and run directly in Node.
import { create, all } from "mathjs";
import { evaluateGuardrailViolations } from "@/utils/guardrails";
import { isCurrencyRoleNode } from "@/utils/util-model-draft";
import { signedSqrt } from "@/utils/leverage";
import { isFeatureEnabled } from "@/utils/featureFlags";
import {
  getCounterfactualMethodLabel,
  formatCounterfactualStatement,
  ARM_TYPES,
  VALUE_FLAGS
} from "@/utils/counterfactual";
import { createUnitRegistry, isDimensionalMismatchError } from "./units";
import { reconcileNodeFormula } from "@/utils/formulaHelper";
import { logger } from "@/utils/logger";
import {
  computeCumulativeCashSeries,
  evaluateRunwayFromCashFlows
} from "@/utils/runwayInvariant";
import {
  MIPA_IDB_NAME,
  MIPA_IDB_VERSION,
  upgradeMipaIdbSchema
} from "@/utils/idbSchema";

/**
 * @param {object} ports
 * @param {(message: any) => void} ports.post  send a message to the caller
 * @param {(data: object) => void} ports.prepareEnvironment  one-time setup (e.g. Firebase)
 * @param {(actionIds: string[], orgId: string) => Promise<object[]>} ports.fetchActions
 * @param {(name: string, version: number) => object} ports.openIdb
 */
export function createCalcEngine(ports) {
  const math = create(all);



  // Shared state between functions. These used to be implicit globals, which
  // throw in strict mode (module workers are always strict).
  let scenario, timeSPoints, expectedUnit, expressionsArray, expectedUnits;
  let prevItem, nodes, unitRegistry;

  const parser = math.parser();
  const mipaIdbVersion = MIPA_IDB_VERSION;

  var modelNodes = [];
  var workerGlobalActions = [];
  var currentUserId;
  var orgId;

  //variables for performance profiling
  var perf = {
    evalCount: 0,
    evalTime: 0,
    delayFuncTime: 0,
    compileEvalTimeInDelayFunc: 0
  };


  function coordinateScenarioSimulations(data) {
    let sim;
    //prep environment, scope, etc
    // Initialize Firebase
    ports.prepareEnvironment(data);

    sim = prepSim(data);
    if (sim.errorOccurred) {
      if (!sim.errorPosted) {
        ports.post({
          errorType: "Error preparing simulation"
          //errorMessage: `For node "${sim.sortedNodes[nodeIndex].name}",  <br/> ${err}`
        });
      }
      return;
    }

    if (sim.errorOcurred) return;

    currentUserId = data.currentUserId;
    orgId = data.orgId;

    testInitializeIdb();

    const defaultBaseline = calculateBaseline(sim);
    if (!defaultBaseline || sim.errorOccurred) return;

    if (data.calculationType == "baseline") return;

    let actions = data.actions;

    calculateResultsOfActions(sim, actions, defaultBaseline);
  }

  async function calculateResultsOfActions(
    sim,
    actionsToCalculate,
    defaultBaseline
  ) {
    //let yearlyDiscountRate = 0.05;

    let actionResults = {}; // for one action
    let actionsResults = []; // for multiple actions

    let calcTimeMs = 0;

    let averageEffortCostPerHour = buildAverageEffortCostPerHour(
      sim,
      defaultBaseline
    );

    const tensionBaselineCache = new Map();
    const defaultTensionKey = canonicalOverridesKey(
      sim.topLevelTension?.baselineOverrides || null
    );
    tensionBaselineCache.set(defaultTensionKey, {
      baseline: defaultBaseline,
      averageEffortCostPerHour
    });

    function getBaselineContextForOverrides(overrides) {
      const key = canonicalOverridesKey(overrides);
      if (tensionBaselineCache.has(key)) {
        return tensionBaselineCache.get(key);
      }
      const prevOverrides = sim.activeTensionOverrides;
      let tensionBaseline = defaultBaseline;
      try {
        sim.activeTensionOverrides = overrides;
        resetScope(sim);
        iterateThroughTime(sim, { type: "tension_baseline" });
        if (!sim.errorOccurred) {
          const nodesValues = extractTimeSeriesNodesValues(sim);
          if (!sim.errorOccurred) {
            tensionBaseline = {
              ...defaultBaseline,
              timeSPoints: sim.scope.timeSeries.timeSPoints,
              nodesValues
            };
          }
        }
      } finally {
        sim.activeTensionOverrides = prevOverrides;
      }
      const context = {
        baseline: tensionBaseline,
        averageEffortCostPerHour: buildAverageEffortCostPerHour(sim, tensionBaseline)
      };
      tensionBaselineCache.set(key, context);
      return context;
    }

    //simulate each action
    let completedLoops = 0;
    //actions.forEach(async function(action) {
    await asyncForEach(
      actionsToCalculate,
      async (action, index, actionsToCalculate) => {
        let startTimeMs = new Date();
        let uncalculatedChildrenAdded = false;

        console.log("calculating for action: ", action.title);

        //if action has children that are not in actionsResults:
        //1. add/move them to this index and after in actionsToCalculate array
        //2. change current action to newly added child action at indexx
        if (action.childrenActionIds) {
          const uncalculatedChildren = action.childrenActionIds.filter(
            childActionId => !actionsResults.some(ar => ar.id === childActionId)
          );
          if (uncalculatedChildren.length > 0) {
            console.log("uncalculated children: ", uncalculatedChildren);
            await addOrMoveUncalculatedActionsToAfterIndex(
              uncalculatedChildren,
              actionsToCalculate,
              index
            );
            uncalculatedChildrenAdded = true;
          }
        }
        if (uncalculatedChildrenAdded) {
          action = actionsToCalculate[index];
          console.log("Switched to child action: ", action.title);
        }

        const actionTension = resolveActionTension(
          sim.data,
          action,
          sim.topLevelTension
        );
        const {
          baseline: effectiveBaseline,
          averageEffortCostPerHour: effectiveAverageEffortCostPerHour
        } = getBaselineContextForOverrides(actionTension.baselineOverrides);

        const prevOverrides = sim.activeTensionOverrides;
        let branchAndBlockeesResults;
        try {
          sim.activeTensionOverrides = actionTension.baselineOverrides;
          //calculate branchAndBlockeesResults, save effectiveChainedCostsAndImpacts of self
          branchAndBlockeesResults = await simulateActionWithDependencies(
            sim,
            action,
            effectiveAverageEffortCostPerHour,
            effectiveBaseline,
            actionsResults
            //yearlyDiscountRate
          );
        } finally {
          sim.activeTensionOverrides = prevOverrides;
        }

        // Evaluate guardrail violations across trajectories
        const guardrailViolations = evaluateGuardrailViolations(
          sim.data.modelNodes,
          branchAndBlockeesResults.ifDoneNodesValues,
          branchAndBlockeesResults.ifNotDoneNodesValues,
          sim.scope.timeSeries.timeSPoints
        );
        branchAndBlockeesResults.actionResultsNumbers.guardrailViolations = guardrailViolations;

        let actionEffectiveResults = branchAndBlockeesResults;

        actionResults = {
          id: action.id,
          respondsToTensionIds: actionTension.respondsToTensionIds,
          evaluatedTensionId: actionTension.tensionId || null,
          evaluatedTensionIds: actionTension.tensionIds || [],
          appliedTensionBaselineOverrides: actionTension.baselineOverrides || null,
          effectiveResultsNumbers: actionEffectiveResults.actionResultsNumbers,
          branchAndBlockeesResultsNumbers:
            branchAndBlockeesResults.actionResultsNumbers,
          effectiveChainedCostsAndImpacts:
            branchAndBlockeesResults.effectiveChainedCostsAndImpacts,
          effectiveChainedCostsAndImpactsExcludingSelf:
            branchAndBlockeesResults.effectiveChainedCostsAndImpactsExcludingSelf,
          guardrailViolations,
          runwayBreach: actionEffectiveResults.actionResultsNumbers.runwayBreach,
          disqualificationTag:
            actionEffectiveResults.actionResultsNumbers.disqualificationTag,
          runwayEvaluation:
            actionEffectiveResults.actionResultsNumbers.runwayEvaluation,
          calcDate: sim.scope.calcDate,
          startTimeS: sim.scope.initialTimeS
          //calcTimeMs: calcTimeMs,
        };
        //if action has a parent, then retain its inherited results (will be overwritten at end of parent's calculation)
        if (action.parentActionId) {
          actionResults.inheritedResultsNumbers = action.inheritedResultsNumbers;
        }

        //if action is in actionsResults, then replace it, else add it
        const foundIndex = actionsResults.findIndex(
          element => element.id == action.id
        );
        if (foundIndex > -1) {
          actionsResults[foundIndex] = Object.assign({}, actionResults);
        } else {
          actionsResults.push(Object.assign({}, actionResults));
        }

        if (
          true || //TODO: get rid of this line when we can include parent's impacts when calculating children actions
          (action.branchAndBlockeesResultsNumbers &&
            resultsNumbersChangedSignificantly(
              branchAndBlockeesResults.actionResultsNumbers,
              action.branchAndBlockeesResultsNumbers
            ))
        ) {
          console.log(
            "branchAndBlockeesResults changed significantly for",
            action.title
          );
          //if action has a parent: add/move parent to end of actionsToCalculate array
          if (action.parentActionId) {
            await addOrMoveActionsToEndOfArray(
              [action.parentActionId],
              actionsToCalculate,
              index
            );
          }

          //if action has a blocker: add / move blocker to end of actionsToCalculate array
          if (action.blockerActionIds && action.blockerActionIds.length) {
            await addOrMoveActionsToEndOfArray(
              action.blockerActionIds,
              actionsToCalculate,
              index
            );
          }

          //if action has children:
          //recursively write branchAndBlockeesResults to
          //descendants in actionsResults array (add in if missing) as
          //inheritedResults (if leverage is higher) and update
          //descendants' effectiveResults
          if (action.childrenActionIds) {
            console.log(
              "calling writeInheritedResultsOfActions on: ",
              action.childrenActionIds
            );
            await writeInheritedResultsOfActions(
              branchAndBlockeesResults.actionResultsNumbers,
              action.childrenActionIds,
              actionsResults
            );
          }
        }

        //add in nodes values and calc time then save actionResults in IDB
        actionResults.nodesUnit = branchAndBlockeesResults.nodesUnit;
        actionResults.timeSPoints = sim.scope.timeSeries.timeSPoints;
        actionResults.baselineNodesValues =
          branchAndBlockeesResults.baselineNodesValues;
        actionResults.ifDoneNodesValues =
          branchAndBlockeesResults.ifDoneNodesValues;
        actionResults.ifNotDoneNodesValues =
          branchAndBlockeesResults.ifNotDoneNodesValues;
        actionResults.calcTimeMs = new Date() - startTimeMs;
        if (!action.saveResultsOnDevice) {
          delete actionResults.timeSPoints;
          delete actionResults.baselineNodesValues;
          delete actionResults.ifDoneNodesValues;
          delete actionResults.ifNotDoneNodesValues;
        }
        putActionResultsInIdb(actionResults, action.id);

        if (sim.errorOccurred) return;

        let stage =
          "process " +
          scenario.type +
          " " +
          (scenario.type == "action" ? action.title : "");
        sim.calcTimeLog.push({
          stage: stage,
          endTime: new Date()
        });

        completedLoops++;
        //report progress every 500 ms
        if (
          new Date() - sim.lastProgressReportTime >= 100 ||
          completedLoops == actionsToCalculate.length
        ) {
          ports.post({
            progressValue: completedLoops / actionsToCalculate.length
          });
          sim.lastProgressReportTime = new Date();
        }
      }
    ); //end of actions.forEach

    const log = sim.calcTimeLog;
    calcTimeMs = log[log.length - 1].endTime - log[0].endTime;
    const calcTimeStages = getCalcTimeStages(log);

    const workerResults = {
      resultsType: "actions",
      actionsResults,
      calcTimeLog: sim.calcTimeLog,
      calcTimeStages,
      calcTimeMs
    };

    console.log("calcTime:", calcTimeMs, "ms");

    ports.post(workerResults);
  }

  async function asyncForEach(array, callback) {
    for (let index = 0; index < array.length; index++) {
      await callback(array[index], index, array);
    }
  }

  async function simulateActionWithDependencies(
    sim,
    action,
    averageEffortCostPerHour,
    defaultBaseline,
    actionsResults
    //yearlyDiscountRate
  ) {
    let costsAndImpactsOfSelf = composeCostsAndImpactsOfSelf(
      action,
      averageEffortCostPerHour
    );
    //add costs and impacts from children
    let {
      costsAndImpacts: effectiveChainedCostsAndImpactsFromBranch,
      childrensCostsAndImpacts
    } = await includeCostsAndImpactsFromChildren(
      action,
      costsAndImpactsOfSelf,
      actionsResults
    );

    // simulate impact sets by including more blockees one by one until leverage drops

    let testCostsAndImpacts = effectiveChainedCostsAndImpactsFromBranch;
    let testActionResults = simulateCostsAndImpacts(
      testCostsAndImpacts,
      sim,
      defaultBaseline,
      action.saveFullResults,
      action.saveResultsOnDevice,
      action.nodeIdsToChart
    );
    let actionResults = testActionResults;
    actionResults.effectiveChainedCostsAndImpacts = testCostsAndImpacts;
    actionResults.effectiveChainedCostsAndImpactsExcludingSelf = childrensCostsAndImpacts;
    let highestLeverageFound =
      testActionResults.actionResultsNumbers.actionLeverage;

    let blockees = [];
    //get blockees
    if (action.blockeeActionIds && action.blockeeActionIds.length) {
      //console.log("blockeeActionIds", action.blockeeActionIds);
      blockees = await getActionsFromFirestoreAndUpdateWithNewestValues(
        action.blockeeActionIds,
        actionsResults
      );

      //console.log("blockees", blockees);
    }
    //sort blockees by descending leverage
    blockees.sort(function(a, b) {
      return (b.actionLeverage ?? -Infinity) - (a.actionLeverage ?? -Infinity);
    });
    let testCostsAndImpactsExcludingSelf = getEmptyCostsAndImpacts();
    //if (blockees.length) console.log("blockees for", action.title, blockees);
    //include each blockee until resulting leverage drops
    while (
      blockees.length &&
      blockees[0].actionLeverage != null &&
      (highestLeverageFound == null ||
        blockees[0].actionLeverage > highestLeverageFound)
    ) {
      //console.log("blockee leverage", blockees[0].actionLeverage);
      testCostsAndImpacts = includeActionInCostsAndImpacts(
        blockees[0],
        testCostsAndImpacts
      );

      testCostsAndImpactsExcludingSelf = includeActionInCostsAndImpacts(
        blockees[0],
        testCostsAndImpactsExcludingSelf
      );

      testActionResults = simulateCostsAndImpacts(
        testCostsAndImpacts,
        sim,
        defaultBaseline,
        action.saveFullResults,
        action.saveResultsOnDevice,
        action.nodeIdsToChart
      );
      const triggersNewRunwayBreach =
        !actionResults.actionResultsNumbers.runwayBreach &&
        testActionResults.actionResultsNumbers.runwayBreach;
      if (
        !triggersNewRunwayBreach &&
        testActionResults.actionResultsNumbers.actionLeverage != null &&
        (highestLeverageFound == null ||
          testActionResults.actionResultsNumbers.actionLeverage >
            highestLeverageFound)
      ) {
        highestLeverageFound =
          testActionResults.actionResultsNumbers.actionLeverage;
        actionResults = testActionResults;
        actionResults.effectiveChainedCostsAndImpacts = testCostsAndImpacts;
        actionResults.effectiveChainedCostsAndImpactsExcludingSelf = testCostsAndImpactsExcludingSelf;
      }
      blockees.shift();
    }

    actionResults.counterfactual = action.counterfactual || null;
    actionResults.counterfactualArm = actionResults.actionResultsNumbers?.counterfactualArm || null;
    actionResults.counterfactualStatus = actionResults.actionResultsNumbers?.counterfactualStatus || "declared";
    actionResults.valueFlags = actionResults.actionResultsNumbers?.valueFlags || null;
    actionResults.measuredArm = actionResults.actionResultsNumbers?.measuredArm || "none (declared)";

    /*delete actionResults.timeSPoints;
    delete actionResults.baselineNodesValues;
    delete actionResults.ifDoneNodesValues;
    delete actionResults.ifNotDoneNodesValues;*/

    return actionResults;
  }

  function composeCostsAndImpactsOfSelf(action, averageEffortCostPerHour) {
    // averageEffortCostPerHour: { average, ofNode(nodeId) }
    let effortCostPerHour = averageEffortCostPerHour.average;
    if (action.effortCostPerHrType == "use_custom") {
      effortCostPerHour = action.customEffortCostPerHr;
    } else if (action.effortCostPerHrType == "use_factor") {
      const ofNode = averageEffortCostPerHour.ofNode(action.effortCostNodeId);
      if (!isNaN(ofNode)) effortCostPerHour = ofNode;
    }
    let estEffortHrs = isNaN(action.estEffortHrs) ? 0 : 0 + action.estEffortHrs;
    let estEffortCosts = estEffortHrs * effortCostPerHour;
    let outstandingDirectEffortHrs = Math.max(
      0,
      estEffortHrs *
        (100 -
          (isNaN(action.effortCompletionPercentage)
            ? 0
            : action.effortCompletionPercentage)) *
        0.01
    );
    let outstandingDirectEffortCosts =
      outstandingDirectEffortHrs * effortCostPerHour;
    // Clamped non-negative: outstanding spending cannot be negative when an initiative
    // is complete or over-budget, preventing inverted leverage rankings.
    let outstandingSpending = isNaN(action.outstandingSpending)
      ? 0
      : Math.max(0, 0 + action.outstandingSpending);
    let outstandingDirectCosts = Math.max(
      0,
      outstandingDirectEffortCosts + outstandingSpending
    );
    let estSpending = isNaN(action.estSpending) ? 0 : 0 + action.estSpending;
    let spentAmount = isNaN(action.spentAmount) ? 0 : 0 + action.spentAmount;
    let estDirectCosts = estEffortCosts + estSpending;

    let newCostsAndImpacts = {
      estEffortHrs,
      estEffortCosts,
      estSpending,
      estDirectCosts,

      spentAmount,

      outstandingDirectEffortHrs,
      outstandingDirectEffortCosts,
      outstandingSpending,
      outstandingDirectCosts,

      deadweight: action.deadweight || 0,
      attribution: action.attribution || 0,
      displacement: action.displacement || 0,
      dropOffRate: action.dropOffRate || 0,

      impacts: [...action.impacts],
      includedActionIds: [action.id],
      counterfactual: action.counterfactual || null,
      treatmentStatus: action.treatmentStatus || "declared"
    };
    //console.log("newCostsAndImpacts", newCostsAndImpacts);
    return newCostsAndImpacts;
  }

  function includeActionInCostsAndImpacts(action, costsAndImpacts) {
    if (action.effectiveChainedCostsAndImpacts) {
      let ae = action.effectiveChainedCostsAndImpacts;
      let newCostsAndImpacts = {
        estEffortHrs: costsAndImpacts.estEffortHrs + ae.estEffortHrs,
        estEffortCosts: costsAndImpacts.estEffortCosts + ae.estEffortCosts,
        outstandingDirectEffortHrs:
          costsAndImpacts.outstandingDirectEffortHrs +
          ae.outstandingDirectEffortHrs,
        outstandingDirectEffortCosts:
          costsAndImpacts.outstandingDirectEffortCosts +
          ae.outstandingDirectEffortCosts,
        estSpending: costsAndImpacts.estSpending + ae.estSpending,
        estDirectCosts: costsAndImpacts.estDirectCosts + ae.estDirectCosts,
        spentAmount: costsAndImpacts.spentAmount + ae.spentAmount,
        outstandingSpending:
          costsAndImpacts.outstandingSpending + ae.outstandingSpending,
        outstandingDirectCosts:
          costsAndImpacts.outstandingDirectCosts + ae.outstandingDirectCosts,
        deadweight: costsAndImpacts.deadweight || ae.deadweight || 0,
        attribution: costsAndImpacts.attribution || ae.attribution || 0,
        displacement: costsAndImpacts.displacement || ae.displacement || 0,
        dropOffRate: costsAndImpacts.dropOffRate || ae.dropOffRate || 0,
        impacts: [...costsAndImpacts.impacts, ...ae.impacts],
        includedActionIds: [...costsAndImpacts.includedActionIds, action.id],
        counterfactual: costsAndImpacts.counterfactual || (ae && ae.counterfactual) || null,
        treatmentStatus: costsAndImpacts.treatmentStatus || (ae && ae.treatmentStatus) || "declared"
      };
      return newCostsAndImpacts;
    } else {
      console.log(
        "effectiveChainedCostsAndImpacts do not exist for " + action.title
      );
      return costsAndImpacts;
    }
  }

  function simulateCostsAndImpacts(
    testCostsAndImpacts,
    sim,
    defaultBaseline,
    saveFullResults,
    saveResultsOnDevice,
    nodeIdsToChart
  ) {
    let effortImpact = {
      nodeId: sim.roleNodes.effort,
      durationType: "just_once",
      impactType: "if_done",
      operation: "+",
      operand: testCostsAndImpacts.outstandingDirectEffortHrs
    };

    let spendingImpact = {
      nodeId: sim.roleNodes.spending,
      durationType: "just_once",
      impactType: "if_done",
      operation: "+",
      operand: testCostsAndImpacts.outstandingSpending
    };

    let impactsToSimulate = [
      effortImpact,
      spendingImpact,
      ...testCostsAndImpacts.impacts
    ];

    //console.log("impactsToSimulate", impactsToSimulate);

    //TODO: gather begin and end times
    impactsToSimulate.forEach(function(impact) {
      if (impact.durationType == "with_half_life") {
        impact.halfLifeS = math
          .unit(impact.durationNumber, impact.durationUnit)
          .toNumber("seconds");
      }
    });

    //gather nodes for which to extract and save timeSeries
    let onlyNodeIds = [];
    if (saveFullResults) {
      sim.nodes.forEach(function(node) {
        onlyNodeIds.push(node.id);
      });
    } else {
      if (saveResultsOnDevice) {
        onlyNodeIds = nodeIdsToChart;
      }

      impactsToSimulate.forEach(function(impact) {
        onlyNodeIds.indexOf(impact.nodeId) === -1
          ? onlyNodeIds.push(impact.nodeId)
          : {};
      });
      onlyNodeIds.indexOf(sim.roleNodes.orgBenefit) === -1
        ? onlyNodeIds.push(sim.roleNodes.orgBenefit)
        : {};
      onlyNodeIds.indexOf(sim.roleNodes.orgCost) === -1
        ? onlyNodeIds.push(sim.roleNodes.orgCost)
        : {};
      onlyNodeIds.indexOf(sim.roleNodes.worldBenefit) === -1
        ? onlyNodeIds.push(sim.roleNodes.worldBenefit)
        : {};
      onlyNodeIds.indexOf(sim.roleNodes.worldCost) === -1
        ? onlyNodeIds.push(sim.roleNodes.worldCost)
        : {};
    }

    //extract relevant baselineNodesValues
    let baselineNodesValues = {};
    let nodesUnit = {};
    console.log(sim.nodes);
    onlyNodeIds.forEach(function(nodeId) {
      baselineNodesValues[nodeId] = defaultBaseline.nodesValues[nodeId];
      nodesUnit[nodeId] = sim.nodes.find(n => n.id == nodeId).unit;
    });

    //TODO: if extra timepoints are required then build customTimeSPoints
    //TODO: simulate using either default or customTimeSPoints
    //TODO: also simulate baseline using customTimeSPoints, if any
    let hasIfDoneImpacts = false;
    let hasIfNotDoneImpacts = false;
    impactsToSimulate.forEach(function(impact) {
      if (impact.impactType == "if_done") hasIfDoneImpacts = true;
      if (impact.impactType == "if_not_done") hasIfNotDoneImpacts = true;
    });
    let ifDoneNodesValues, ifNotDoneNodesValues;

    if (hasIfDoneImpacts) {
      scenario = {
        type: "action",
        impactType: "if_done",
        impactsToSimulate
      };
      resetScope(sim);
      iterateThroughTime(sim, scenario);
      if (sim.errorOccurred) return;
      //only extract the basic few nodes for calculation and display
      ifDoneNodesValues = extractTimeSeriesNodesValues(sim, onlyNodeIds);
    } else {
      //use baseline values as ifNotDone values
      ifDoneNodesValues = baselineNodesValues;
    }

    if (hasIfNotDoneImpacts) {
      scenario = {
        type: "action",
        impactType: "if_not_done",
        impactsToSimulate
      };
      resetScope(sim);
      iterateThroughTime(sim, scenario);
      if (sim.errorOccurred) return;
      //TODO: extract and save all node values if requested by
      //user for this device
      //only extract the basic few nodes for calculation and display
      ifNotDoneNodesValues = extractTimeSeriesNodesValues(sim, onlyNodeIds);
    } else {
      //use baseline values as ifNotDone values
      ifNotDoneNodesValues = baselineNodesValues;
    }

    // MIPA-40: Apply observed counterfactual series if present
    ifNotDoneNodesValues = applyObservedCounterfactual(
      sim,
      defaultBaseline,
      onlyNodeIds,
      testCostsAndImpacts,
      ifNotDoneNodesValues,
      hasIfNotDoneImpacts,
      impactsToSimulate
    );

    timeSPoints = defaultBaseline.timeSPoints;

    let actionResultsNumbers = calcActionResultsFromTimeSeries(
      testCostsAndImpacts.outstandingDirectCosts,
      ifDoneNodesValues,
      ifNotDoneNodesValues,
      timeSPoints,
      sim,
      testCostsAndImpacts
    );

    let simulateCostsAndImpactsResults = {
      nodesUnit,
      baselineNodesValues,
      ifDoneNodesValues,
      ifNotDoneNodesValues,
      actionResultsNumbers
    };

    return simulateCostsAndImpactsResults;
  }

  function applyObservedCounterfactual(
    sim,
    defaultBaseline,
    onlyNodeIds,
    testCostsAndImpacts,
    ifNotDoneNodesValues,
    hasIfNotDoneImpacts,
    impactsToSimulate
  ) {
    const cf = testCostsAndImpacts.counterfactual;
    if (
      !cf ||
      cf.armType !== ARM_TYPES.MEASURED ||
      !Array.isArray(cf.series) ||
      cf.series.length === 0
    ) {
      return ifNotDoneNodesValues;
    }

    // Clone ifNotDoneNodesValues so baselineNodesValues is never mutated
    const result = {};
    onlyNodeIds.forEach(nid => {
      result[nid] = ifNotDoneNodesValues[nid] ? [...ifNotDoneNodesValues[nid]] : [];
    });

    const defaultTargetNodeId =
      (testCostsAndImpacts.impacts &&
        testCostsAndImpacts.impacts[0] &&
        testCostsAndImpacts.impacts[0].nodeId) ||
      onlyNodeIds[0];

    const pointsByNode = {};
    cf.series.forEach(item => {
      if (!item) return;
      const targetId = item.nodeId || defaultTargetNodeId;
      if (!targetId) return;
      if (!pointsByNode[targetId]) pointsByNode[targetId] = [];

      let timeS = null;
      if (item.timeS !== undefined && item.timeS !== null) {
        timeS = Number(item.timeS);
      } else if (item.date) {
        const d = new Date(item.date);
        if (!isNaN(d.getTime())) {
          timeS = Math.floor(d.getTime() / 1000);
        }
      }
      const val = Number(item.value);
      if (timeS !== null && !isNaN(timeS) && !isNaN(val)) {
        pointsByNode[targetId].push({
          timeS,
          value: val,
          isPredicted: Boolean(item.isPredicted || item.type === VALUE_FLAGS.FORECAST)
        });
      }
    });

    const nodeIdsWithPoints = Object.keys(pointsByNode);
    if (nodeIdsWithPoints.length === 0) return result;

    // Check if any downstream formula depends on these nodes
    const hasDownstreamFormulas = Array.isArray(sim.sortedNodes) &&
      sim.sortedNodes.some(n =>
        n && n.sysFormula && n.sysFormula !== "0" &&
        nodeIdsWithPoints.some(id => n.sysFormula.includes("$" + id))
      );

    if (hasDownstreamFormulas) {
      const savedNodeTimeSeries = sim.nodeTimeSeries ? { ...sim.nodeTimeSeries } : {};
      nodeIdsWithPoints.forEach(nid => {
        const pts = pointsByNode[nid].sort((a, b) => a.timeS - b.timeS);
        sim.nodeTimeSeries = sim.nodeTimeSeries || {};
        sim.nodeTimeSeries[nid] = {
          timeSPoints: pts.map(p => p.timeS),
          values: pts.map(p => p.value),
          rawPoints: pts
        };
      });

      const scenario = {
        type: "action",
        impactType: "if_not_done",
        impactsToSimulate: hasIfNotDoneImpacts ? impactsToSimulate : []
      };
      resetScope(sim);
      iterateThroughTime(sim, scenario);
      sim.nodeTimeSeries = savedNodeTimeSeries;

      if (!sim.errorOccurred) {
        const extracted = extractTimeSeriesNodesValues(sim, onlyNodeIds);
        onlyNodeIds.forEach(nid => {
          if (extracted[nid]) result[nid] = extracted[nid];
        });
      }
    }

    // Directly interpolate points across defaultBaseline.timeSPoints for each specified node
    const timeSPoints = defaultBaseline.timeSPoints;
    nodeIdsWithPoints.forEach(nid => {
      const pts = pointsByNode[nid].sort((a, b) => a.timeS - b.timeS);
      const tArr = pts.map(p => p.timeS);
      const vArr = pts.map(p => p.value);
      const seriesValues = [];

      timeSPoints.forEach((t, idx) => {
        const interp = interpolateFromLookup(tArr, vArr, t);
        seriesValues.push(interp !== undefined ? interp : (result[nid] ? result[nid][idx] : 0));
      });

      result[nid] = seriesValues;
    });

    return result;
  }

  function getEmptyCostsAndImpacts() {
    let costsAndImpacts = {
      estEffortHrs: 0,
      estEffortCosts: 0,
      estSpending: 0,
      estDirectCosts: 0,

      spentAmount: 0,

      outstandingDirectEffortHrs: 0,
      outstandingSpending: 0,
      outstandingDirectEffortCosts: 0,
      outstandingDirectCosts: 0,

      impacts: [],
      includedActionIds: []
    };
    return costsAndImpacts;
  }

  async function includeCostsAndImpactsFromChildren(
    action,
    costsAndImpacts,
    actionsResults
  ) {
    let childrensCostsAndImpacts = getEmptyCostsAndImpacts();
    if (action.childrenActionIds && action.childrenActionIds.length) {
      console.log("getting children for", action.title);
      let childrenActions = await getActionsFromFirestoreAndUpdateWithNewestValues(
        action.childrenActionIds,
        actionsResults
      );

      childrenActions.forEach(function(child) {
        console.log("include costs and impacts of child action", child.title);
        costsAndImpacts = includeActionInCostsAndImpacts(child, costsAndImpacts);
        childrensCostsAndImpacts = includeActionInCostsAndImpacts(
          child,
          childrensCostsAndImpacts
        );
      });
    }
    return { costsAndImpacts, childrensCostsAndImpacts };
  }

  async function getActionsFromFirestoreAndUpdateWithNewestValues(
    actionIds,
    actionsResults
  ) {
    let actions = await getActionsFromFirestore(actionIds);
    actions.forEach(action => {
      const foundAction = actionsResults.find(a => a.id == action.id);
      if (foundAction) {
        action.effectiveChainedCostsAndImpacts =
          foundAction.effectiveChainedCostsAndImpacts;
        console.log("action.effectiveChainedCostsAndImpacts updated");
      }
    });
    return actions;
  }

  async function getActionsFromFirestore(actionIds) {
    return ports.fetchActions(actionIds, orgId);
  }

  function calcActionResultsFromTimeSeries(
    outstandingDirectCosts,
    ifDoneTimeSeriesNodesValues,
    ifNotDoneTimeSeriesNodesValues,
    timeSPoints,
    sim,
    actionAdjustments = {}
  ) {
    const roleNodes = sim.roleNodes;
    const yearlyDiscountRate = sim.yearlyDiscountRate;

    // Architectural invariant (Decisions M-5 & M-6):
    // Money may not substitute for a boundary. No code path converts a limit or a label into a scalar that enters the net.
    if (Array.isArray(sim.sortedNodes) && roleNodes) {
      const forbiddenRoleIds = new Set(
        [
          roleNodes.orgBenefit,
          roleNodes.orgCost,
          roleNodes.worldBenefit,
          roleNodes.worldCost
        ].filter(Boolean)
      );

      for (const node of sim.sortedNodes) {
        if (!node) continue;
        const isLimit = node.dimensionKind === "limit" || Boolean(node.isGuardrail);
        const isLabel = node.dimensionKind === "label";
        if (isLimit || isLabel) {
          if (forbiddenRoleIds.has(node.id)) {
            const err = `Architectural violation (M-5 / M-6): node "${node.name || node.id}" is a ${isLimit ? "limit" : "label"} dimension and cannot be assigned as a monetary netBenefit role node.`;
            console.error(err);
            throw err;
          }
        }
      }
    }

    //prepare inputs for calculating NPVs
    const ifDoneOrgBenefitSeries =
      ifDoneTimeSeriesNodesValues[roleNodes.orgBenefit];
    const ifNotDoneOrgBenefitSeries =
      ifNotDoneTimeSeriesNodesValues[roleNodes.orgBenefit];
    const ifDoneOrgCostSeries = ifDoneTimeSeriesNodesValues[roleNodes.orgCost];
    const ifNotDoneOrgCostSeries =
      ifNotDoneTimeSeriesNodesValues[roleNodes.orgCost];

    const ifDoneWorldBenefitSeries =
      ifDoneTimeSeriesNodesValues[roleNodes.worldBenefit];
    const ifNotDoneWorldBenefitSeries =
      ifNotDoneTimeSeriesNodesValues[roleNodes.worldBenefit];
    const ifDoneWorldCostSeries =
      ifDoneTimeSeriesNodesValues[roleNodes.worldCost];
    const ifNotDoneWorldCostSeries =
      ifNotDoneTimeSeriesNodesValues[roleNodes.worldCost];

    //calculate org benefit and cost net present values
    const rawMarginalOrgBenefitNpv = getMarginalNpv(
      ifDoneOrgBenefitSeries,
      ifNotDoneOrgBenefitSeries,
      timeSPoints,
      yearlyDiscountRate
    );

    const rawMarginalOrgCostNpv = getMarginalNpv(
      ifDoneOrgCostSeries,
      ifNotDoneOrgCostSeries,
      timeSPoints,
      yearlyDiscountRate
    );

    //treat negative benefit as cost, negative cost as benefit
    const marginalOrgBenefitNpv =
      (rawMarginalOrgBenefitNpv > 0 ? rawMarginalOrgBenefitNpv : 0) +
      (rawMarginalOrgCostNpv < 0 ? -rawMarginalOrgCostNpv : 0);

    const marginalOrgCostNpv =
      (rawMarginalOrgCostNpv > 0 ? rawMarginalOrgCostNpv : 0) +
      (rawMarginalOrgBenefitNpv < 0 ? -rawMarginalOrgBenefitNpv : 0);

    //calculate world benefit and cost net present values
    const rawMarginalWorldBenefitNpv = getMarginalNpv(
      ifDoneWorldBenefitSeries,
      ifNotDoneWorldBenefitSeries,
      timeSPoints,
      yearlyDiscountRate
    );

    const rawMarginalWorldCostNpv = getMarginalNpv(
      ifDoneWorldCostSeries,
      ifNotDoneWorldCostSeries,
      timeSPoints,
      yearlyDiscountRate
    );

    //treat negative benefit as cost, negative cost as benefit
    const marginalWorldBenefitNpv =
      (rawMarginalWorldBenefitNpv > 0 ? rawMarginalWorldBenefitNpv : 0) +
      (rawMarginalWorldCostNpv < 0 ? -rawMarginalWorldCostNpv : 0);

    const marginalWorldCostNpv =
      (rawMarginalWorldCostNpv > 0 ? rawMarginalWorldCostNpv : 0) +
      (rawMarginalWorldBenefitNpv < 0 ? -rawMarginalWorldBenefitNpv : 0);

    const worldWeightingFactor = sim.params.worldWeightingFactor;
    const orgWeightingFactor = sim.params.orgWeightingFactor;
    const marginalTotalBenefitNpv =
      marginalOrgBenefitNpv * orgWeightingFactor +
      marginalWorldBenefitNpv * worldWeightingFactor;
    const marginalTotalCostNpv =
      marginalOrgCostNpv * orgWeightingFactor +
      marginalWorldCostNpv * worldWeightingFactor;

    // Calculate actionLeverage and prepare results
    const marginalNetTotalBenefitNpv =
      marginalTotalBenefitNpv - marginalTotalCostNpv;
    const marginalTotalCostExcludingAction =
      marginalTotalCostNpv - outstandingDirectCosts;
    const totalCostDenominator =
      outstandingDirectCosts + Math.max(0, marginalTotalCostExcludingAction);

    let totalRoi = null;
    if (totalCostDenominator > 0) {
      totalRoi = marginalNetTotalBenefitNpv / totalCostDenominator;
    }

    // Leverage is signedSqrt(sign(net) * net^2 / (C * (C + E))) where C = outstandingDirectCosts (todo242).
    // Defined as null when C <= 0 (e.g. fully complete or zero outstanding cost),
    // preventing unbounded Infinity or NaN values from dominating action rankings.
    let actionLeverage = null;
    if (outstandingDirectCosts > 0 && totalRoi !== null) {
      actionLeverage = signedSqrt(
        ((marginalNetTotalBenefitNpv * totalRoi) / outstandingDirectCosts) *
        Math.sign(marginalNetTotalBenefitNpv)
      );
    }

    if (isNaN(totalRoi) || !isFinite(totalRoi)) totalRoi = null;
    if (isNaN(actionLeverage) || !isFinite(actionLeverage)) actionLeverage = null;

    // SROI (Social Return on Investment) calculation
    const deadweight = Math.min(100, Math.max(0, Number(actionAdjustments.deadweight) || 0)) / 100;
    const attribution = Math.min(100, Math.max(0, Number(actionAdjustments.attribution) || 0)) / 100;
    const displacement = Math.min(100, Math.max(0, Number(actionAdjustments.displacement) || 0)) / 100;
    const sroiAdjustmentFactor = Math.max(0, (1 - deadweight) * (1 - attribution) * (1 - displacement));

    const grossSocialBenefitNpv = marginalWorldBenefitNpv;
    const adjustedSocialBenefitNpv = grossSocialBenefitNpv * sroiAdjustmentFactor;
    const netSocialBenefitNpv = adjustedSocialBenefitNpv - marginalWorldCostNpv;
    let sroiRatio = outstandingDirectCosts > 0 ? (netSocialBenefitNpv / outstandingDirectCosts) : null;
    if (isNaN(sroiRatio)) sroiRatio = null;

    // MIPA-40: Counterfactual arm status, attribution design, and value flags
    const counterfactual = actionAdjustments.counterfactual || null;
    const isCfMeasured = Boolean(
      counterfactual &&
      counterfactual.armType === ARM_TYPES.MEASURED &&
      Array.isArray(counterfactual.series) &&
      counterfactual.series.length > 0
    );

    let counterfactualStatus = VALUE_FLAGS.DECLARED;
    if (isCfMeasured) {
      const hasForecast = counterfactual.series.some(
        pt => pt && (pt.type === VALUE_FLAGS.FORECAST || pt.isPredicted)
      );
      counterfactualStatus = hasForecast ? VALUE_FLAGS.FORECAST : VALUE_FLAGS.MEASURED;
    }

    const treatmentStatus = actionAdjustments.treatmentStatus || VALUE_FLAGS.DECLARED;

    let rankingValueFlag = VALUE_FLAGS.DECLARED;
    if (counterfactualStatus === VALUE_FLAGS.FORECAST || treatmentStatus === VALUE_FLAGS.FORECAST) {
      rankingValueFlag = VALUE_FLAGS.FORECAST;
    } else if (counterfactualStatus === VALUE_FLAGS.MEASURED || treatmentStatus === VALUE_FLAGS.MEASURED) {
      rankingValueFlag = VALUE_FLAGS.MEASURED;
    }

    const methodLabel = counterfactual?.method
      ? getCounterfactualMethodLabel(counterfactual.method)
      : null;
    const attributionDate = counterfactual?.attributionDate || null;
    const counterfactualStatement = formatCounterfactualStatement(counterfactual);
    const counterfactualAssumptions = counterfactual?.assumptions || "";
    const counterfactualLimits = counterfactual?.limits || "";
    const measuredArm =
      counterfactualStatus === VALUE_FLAGS.MEASURED || counterfactualStatus === VALUE_FLAGS.FORECAST
        ? (treatmentStatus === VALUE_FLAGS.MEASURED ? "both" : "counterfactual")
        : (treatmentStatus === VALUE_FLAGS.MEASURED ? "treatment" : "none (declared)");

    // Evaluate cash runway invariant across simulation time steps
    const stepCount = Array.isArray(timeSPoints) ? timeSPoints.length : 0;
    const ifDoneStepCashFlows = [];
    const ifNotDoneStepCashFlows = [];
    for (let i = 0; i < stepCount; i++) {
      ifDoneStepCashFlows.push(
        (Number(ifDoneOrgBenefitSeries?.[i]) || 0) -
          (Number(ifDoneOrgCostSeries?.[i]) || 0)
      );
      ifNotDoneStepCashFlows.push(
        (Number(ifNotDoneOrgBenefitSeries?.[i]) || 0) -
          (Number(ifNotDoneOrgCostSeries?.[i]) || 0)
      );
    }

    const runwayEvaluation = sim.runwayGuardEnabled
      ? evaluateRunwayFromCashFlows({
          stepCashFlows: ifDoneStepCashFlows,
          baselineStepCashFlows: ifNotDoneStepCashFlows,
          timeSPoints,
          simulationParams: sim.params || {},
          modelCurrency: sim.orgCurrency || "USD",
          exchangeRates: sim.data?.exchangeRates || null,
          mathInstance: math
        })
      : {
          configured: false,
          breached: false,
          status: "unconfigured",
          disqualificationTag: null,
          disqualificationTags: [],
          isDisqualified: false,
          rankingStatus: "ELIGIBLE",
          minCumulativeCash: null,
          minCashStepIndex: 0,
          minCashTimeS: null,
          floorAmount: null,
          floorCurrency: null,
          floorInModelCurrency: null,
          modelCurrency: sim.orgCurrency || "USD",
          safetyMargin: null,
          safetyMarginInFloorCurrency: null,
          warningBuffer: null,
          belowBuffer: false,
          isActionCaused: false,
          cumulativeCashSeries: [],
          marginalCashFlowSeries: []
        };

    if (runwayEvaluation.breached) {
      logger.info("Action flagged with RUNWAY_BREACH", {
        orgId,
        modelId: sim.data?.modelId,
        minCumulativeCash: runwayEvaluation.minCumulativeCash,
        floorInModelCurrency: runwayEvaluation.floorInModelCurrency,
        modelCurrency: runwayEvaluation.modelCurrency
      });
    }

    const roiResults = {
      outstandingDirectCosts,
      rawMarginalOrgBenefitNpv,
      rawMarginalOrgCostNpv,
      rawMarginalWorldBenefitNpv,
      rawMarginalWorldCostNpv,
      marginalOrgBenefitNpv,
      marginalOrgCostNpv,
      marginalWorldBenefitNpv,
      marginalWorldCostNpv,
      marginalTotalBenefitNpv,
      marginalNetTotalBenefitNpv,
      marginalTotalCostNpv,
      totalRoi,
      actionLeverage,
      grossSocialBenefitNpv,
      adjustedSocialBenefitNpv,
      netSocialBenefitNpv,
      sroiRatio,
      sroiAdjustmentFactor,
      runwayBreach: runwayEvaluation.breached,
      disqualificationTag: runwayEvaluation.disqualificationTag,
      disqualificationTags: runwayEvaluation.disqualificationTags,
      isDisqualified: runwayEvaluation.isDisqualified,
      rankingStatus: runwayEvaluation.rankingStatus,
      runwayMinCash: runwayEvaluation.minCumulativeCash,
      runwaySafetyMargin: runwayEvaluation.safetyMargin,
      runwayFloorInModelCurrency: runwayEvaluation.floorInModelCurrency,
      runwayEvaluation,
      counterfactualStatus,
      counterfactualMethod: counterfactual?.method || null,
      counterfactualMethodLabel: methodLabel,
      counterfactualDate: attributionDate,
      counterfactualStatement,
      counterfactualAssumptions,
      counterfactualLimits,
      counterfactualArm: {
        armType: isCfMeasured ? ARM_TYPES.MEASURED : ARM_TYPES.DECLARED,
        status: counterfactualStatus,
        method: counterfactual?.method || null,
        methodLabel,
        attributionDate,
        statement: counterfactualStatement,
        assumptions: counterfactualAssumptions,
        limits: counterfactualLimits,
        series: counterfactual?.series || []
      },
      valueFlags: {
        actionLeverage: rankingValueFlag,
        marginalNetTotalBenefitNpv: rankingValueFlag,
        totalRoi: rankingValueFlag,
        outstandingDirectCosts: VALUE_FLAGS.DECLARED,
        counterfactual: counterfactualStatus,
        treatment: treatmentStatus
      },
      measuredArm
    };
    //console.log({ roiResults });
    return roiResults;
  }

  function getMarginalNpv(
    ifDoneSeries,
    ifNotDoneSeries,
    timeSPoints,
    yearlyDiscountRate
  ) {
    //marginal npv = sum of discounted difference of the same node in the ifDone and ifNotDone series
    let tYears; //time since beginning of simulation in years
    let doneMinusNotDone;
    let Rt; //the Rt in NPV formula: sum over t of Rt/(1+i)^t
    //let npvIncrement, denominator;
    let npv = 0;
    //let debuggingArr = [];
    timeSPoints.forEach(function(timeS, index) {
      doneMinusNotDone = ifDoneSeries[index] - ifNotDoneSeries[index];
      //if (index == 0) prevDoneMinusNotDone = 0;
      tYears = (timeS - timeSPoints[0]) / 31556952; // 31556952 seconds in a year
      Rt = doneMinusNotDone; // - prevDoneMinusNotDone;
      npv += Rt / Math.pow(1 + yearlyDiscountRate, tYears);
      /*debuggingArr.push({
        doneMinusNotDone: doneMinusNotDone,
        tYears: tYears,
        Rt: Rt,
        npv: npv
      });*/
      //prevDoneMinusNotDone = doneMinusNotDone;
    });
    //console.table(debuggingArr);
    return npv;
  }

  function iterateThroughTime(sim, scenario) {
    //console.log("impacts to simulate", scenario.impactsToSimulate);

    let timeSPoints = sim.defaultTimeSPoints;

    /*let completedLoops = 0;
    let expectedUnit = null;*/
    const totalNodeCount = sim.sortedNodes.length;

    timeSPoints.forEach(function(timeS, timeSIndex) {
      if (!sim.errorOccurred) {
        sim.scope.timeS = timeS;
        sim.scope.calendarMonths = sim.calendarMonthOffsets
          ? sim.calendarMonthOffsets[timeSIndex]
          : null;
        //prepare dt
        if (timeSIndex == 0) {
          if (sim.calendarStepMonths) {
            // the length of the calendar step that would end at the start
            sim.scope.dt = math.unit(
              timeS -
                calendarTimeS(sim.scope.initialTimeS, -sim.calendarStepMonths),
              "seconds"
            );
          } else {
            sim.scope.dt = sim.initialDt; //delta time
          }
        } else {
          //we're not on the first timeSPoint
          sim.scope.dt = math.unit(
            timeS - timeSPoints[timeSIndex - 1],
            "seconds"
          );
        }

        // evaluate the expressions for each node
        sim.compiledExpressions.forEach(function(code, nodeIndex) {
          if (!sim.errorOccurred) {
            //TODO: if simulating an action, set a changedFromBaseline
            //flag for each node. If influencer nodes of the current node
            //haven't changed for this iteration, then use the baseline's
            //value instead of evaluating.

            sim.scope.currentNodeIndex = nodeIndex;
            sim.scope.currentNodeId = sim.sortedNodes[nodeIndex].id;
            sim.scope.currentNodeName = sim.sortedNodes[nodeIndex].name;

            const currentNode = sim.sortedNodes[nodeIndex];
            const imported = sim.nodeTimeSeries && sim.nodeTimeSeries[currentNode.id];
            const isPureSeriesNode = imported && imported.timeSPoints && imported.timeSPoints.length > 0 &&
              (!currentNode.sysFormula || currentNode.sysFormula === "0" || !currentNode.sysFormula.includes("$"));
            const hasTensionOverride =
              sim.activeTensionOverrides &&
              Object.prototype.hasOwnProperty.call(
                sim.activeTensionOverrides,
                currentNode.id
              ) &&
              sim.activeTensionOverrides[currentNode.id] !== undefined &&
              sim.activeTensionOverrides[currentNode.id] !== null;

            if (hasTensionOverride && !isSelfDelayedBestGuessNode(currentNode)) {
              try {
                sim.scope["$" + currentNode.id] = evaluateTensionOverrideValue(
                  sim.activeTensionOverrides[currentNode.id],
                  currentNode
                );
              } catch (err) {
                sim.errorOccurred = true;
                ports.post({
                  errorType: "Evaluation error",
                  errorMessage: `For node "${
                    sim.sortedNodes[nodeIndex].name
                  }" tension override, <br/> ${err} <br/> (node ${nodeIndex +
                    1} of ${totalNodeCount})`,
                  errorData: { nodeId: sim.sortedNodes[nodeIndex].id }
                });
              }
            } else if (isPureSeriesNode) {
              const interpolatedVal = interpolateFromLookup(imported.timeSPoints, imported.values, timeS);
              if (interpolatedVal !== undefined) {
                sim.scope["$" + currentNode.id] = getValueWithUnitIfAvailable(interpolatedVal, currentNode.unit);
              }
            } else {
              try {
                const t0 = performance.now();
                code.evaluate(sim.scope);
                const t1 = performance.now();
                perf.evalCount += 1;
                perf.evalTime += t1 - t0;
              } catch (err) {
                sim.errorOccurred = true;
                const errorType = isDimensionalMismatchError(err)
                  ? "Unit mismatch"
                  : "Evaluation error";
                ports.post({
                  errorType,
                  errorMessage: `For node "${
                    sim.sortedNodes[nodeIndex].name
                  }",  <br/> ${err} <br/> (node ${nodeIndex +
                    1} of ${totalNodeCount})`,
                  errorData: { nodeId: sim.sortedNodes[nodeIndex].id }
                });
              }
            }

            if (sim.errorOccurred) return;

            if (scenario.type == "action") {
              //adjust the node value by action's impacts
              //loop through each of action's impacts to see if it impacts the node just calculated
              //TODO: sort impacts by order of impact.operation (=, *, / , +, -)
              scenario.impactsToSimulate.forEach(function(impact) {
                if (impact.nodeId == sim.sortedNodes[nodeIndex].id) {
                  if (impact.impactType == scenario.impactType)
                    try {
                      doImpactIfItAffectsCurrentTime(
                        sim,
                        timeS,
                        nodeIndex,
                        impact
                      );
                    } catch (err) {
                      sim.errorOccurred = true;
                      ports.post({
                        errorType: "Adjustment by impact error",
                        errorMessage: `For node "${sim.sortedNodes[nodeIndex].name}", impact operation "${impact.operation}" <br/> ${err} <br/> ${nodeIndex}`
                      });
                    }
                }
              });
            }
            //check result of evaluation against units expected by user.
            try {
              checkUnits(sim, nodeIndex);
            } catch (err) {
              sim.errorOccurred = true;
              ports.post({
                errorType: "Unit mismatch",
                errorMessage: `For node "${
                  sim.sortedNodes[nodeIndex].name
                }" ${err} <br/> (node ${nodeIndex + 1} of ${totalNodeCount})`,
                errorData: { nodeId: sim.sortedNodes[nodeIndex].id }
              });
            }
          }
        });
        if (!sim.errorOccurred) composeTimeSeries(sim);
      }
    });

    if (scenario.type == "baseline")
      sim.calcTimeLog.push({
        stage: "iterate for baseline",
        endTime: new Date()
      });
  }

  function doImpactIfItAffectsCurrentTime(sim, timeS, nodeIndex, impact) {
    switch (impact.durationType) {
      case "just_once":
        if (timeS == sim.scope.initialTimeS) doImpact(sim, nodeIndex, impact);
        break;
      case "forever":
        doImpact(sim, nodeIndex, impact);
        break;
      case "for_period":
        //if timeS <= initialTimeS + unit(durationNumber, durationUnit).to('seconds')
        if (
          timeS <=
          sim.scope.initialTimeS +
            math
              .unit(impact.durationNumber, impact.durationUnit)
              .toNumber("seconds")
        ) {
          doImpact(sim, nodeIndex, impact);
        }
        break;
      case "with_half_life":
        doImpactWithHalfLife(sim, nodeIndex, impact);
        break;
    }
  }

  function doImpact(sim, nodeIndex, impact, operandScalingFactor = 1) {
    switch (impact.operation) {
      case "+":
        sim.scope["$" + sim.sortedNodes[nodeIndex].id] = math.add(
          sim.scope["$" + sim.sortedNodes[nodeIndex].id],
          sim.expectedUnits[nodeIndex].units.length
            ? math.multiply(
                impact.operand * operandScalingFactor,
                sim.expectedUnits[nodeIndex]
              )
            : impact.operand * operandScalingFactor
        );
        break;
      case "-":
        sim.scope["$" + sim.sortedNodes[nodeIndex].id] = math.subtract(
          sim.scope["$" + sim.sortedNodes[nodeIndex].id],
          sim.expectedUnits[nodeIndex].units.length
            ? math.multiply(
                impact.operand * operandScalingFactor,
                sim.expectedUnits[nodeIndex]
              )
            : impact.operand * operandScalingFactor
        );
        break;
      case "*":
        sim.scope["$" + sim.sortedNodes[nodeIndex].id] = math.multiply(
          sim.scope["$" + sim.sortedNodes[nodeIndex].id],
          1 + (impact.operand - 1) * operandScalingFactor
        );
        break;
      case "/":
        sim.scope["$" + sim.sortedNodes[nodeIndex].id] = math.divide(
          sim.scope["$" + sim.sortedNodes[nodeIndex].id],
          1 + (impact.operand - 1) * operandScalingFactor
        );
        break;
      case "=":
        sim.scope["$" + sim.sortedNodes[nodeIndex].id] = sim.expectedUnits[
          nodeIndex
        ].units.length
          ? math.multiply(
              impact.operand * operandScalingFactor,
              sim.expectedUnits[nodeIndex]
            )
          : impact.operand * operandScalingFactor;
        break;
    }
  }

  function doImpactWithHalfLife(sim, nodeIndex, impact) {
    let timeElapsedS = sim.scope.timeS - sim.scope.initialTimeS;
    let scalingFactor = Math.pow(0.5, timeElapsedS / impact.halfLifeS);
    //determine scaling factor due to half life
    //doImpact() with scaling factor
    doImpact(sim, nodeIndex, impact, scalingFactor);
  }

  function checkUnits(sim, nodeIndex) {
    expectedUnit = sim.expectedUnits[nodeIndex];
    const currentNode = sim.sortedNodes[nodeIndex];
    const val = sim.scope["$" + currentNode.id];
    if (
      // calculation result is a unitless number and the expected isn't
      (typeof val == "number" && expectedUnit.units.length > 0) ||
      // or calculation result is an object (should be a math.unit) and
      // doesn't have the same base as the expected unit
      (val !== null &&
        typeof val == "object" &&
        !expectedUnit.equalBase(val) &&
        !val.equalBase(expectedUnit))
    ) {
      const expectedLabel = unitRegistry.formatExpectedUnitForError(
        expectedUnit,
        currentNode.unit
      );
      throw `dimensions of expected units and calculated units do not match.
                <br/> Expected unit: "${expectedLabel}"
                <br/> Calculated result: "${val.toString()}"`;
    }
  }

  function composeTimeSeries(sim) {
    try {
      //save time and node values into time points and value time series
      sim.scope.timeSeries.timeSPoints.push(sim.scope.timeS);
      sim.sortedNodes.forEach(function(node, index) {
        sim.scope.timeSeries.nodes[node.id].push(sim.scope["$" + node.id]);
      });
    } catch (err) {
      console.log(err);
      ports.post(err);
      sim.errorOccurred = true;
    }
  }

  function calculateBaseline(sim) {
    let scenario = { type: "baseline" };
    iterateThroughTime(sim, scenario);
    if (sim.errorOccurred) return;

    const resultTimeSeriesNodesValues = extractTimeSeriesNodesValues(sim);
    if (sim.errorOccurred) return;

    const log = sim.calcTimeLog;
    const calcTimeMs = log[log.length - 1].endTime - log[0].endTime;
    const calcTimeStages = getCalcTimeStages(log);

    const nodesUnit = {};
    sim.sortedNodes.forEach(function(node) {
      nodesUnit[node.id] = node.unit;
    });

    const orgBenefitSeries = sim.roleNodes?.orgBenefit
      ? resultTimeSeriesNodesValues[sim.roleNodes.orgBenefit]
      : null;
    const orgCostSeries = sim.roleNodes?.orgCost
      ? resultTimeSeriesNodesValues[sim.roleNodes.orgCost]
      : null;
    const baselineTimeSPoints = sim.scope.timeSeries.timeSPoints || [];
    const baselineCashFlowSeries = baselineTimeSPoints.map(
      (_, i) =>
        (Number(orgBenefitSeries?.[i]) || 0) -
        (Number(orgCostSeries?.[i]) || 0)
    );
    const { cumulativeCashSeries: baselineCumulativeCashSeries } =
      computeCumulativeCashSeries(
        baselineCashFlowSeries,
        sim.params?.initialCashBalance || 0
      );

    const results = {
      resultsType: "baseline",
      modelId: sim.data.modelId,
      tensionId: sim.topLevelTension?.tensionId || null,
      appliedTensionBaselineOverrides: sim.topLevelTension?.baselineOverrides || null,
      calcDate: sim.scope.calcDate,
      startTimeS: sim.scope.initialTimeS,
      timeSPoints: sim.scope.timeSeries.timeSPoints,
      nodesValues: resultTimeSeriesNodesValues,
      nodesUnit,
      baselineCashFlowSeries,
      baselineCumulativeCashSeries,
      calcTimeLog: sim.calcTimeLog,
      calcTimeStages: calcTimeStages,
      calcTimeMs: calcTimeMs
    };

    //save to IndexedDb
    //putBaselineResultsInIdb(results, sim.data.modelId);

    console.table(perf);
    console.log("baseline calcTime:", calcTimeMs, "ms");

    ports.post(results);

    return results;
  }

  function prepSim(data) {
    let sim = prepEnvironment(data);
    if (sim.errorOccurred) return sim;

    sim.nodes = prepNodesForSort(sim);
    if (sim.errorOccurred) return sim;

    // Architectural invariant (Decisions M-5 & M-6):
    // Money may not substitute for a boundary. No code path converts a limit or a label into a scalar that enters the net.
    if (data.roleNodes && Array.isArray(sim.nodes)) {
      const forbiddenRoleIds = new Set(
        [
          data.roleNodes.orgBenefit,
          data.roleNodes.orgCost,
          data.roleNodes.worldBenefit,
          data.roleNodes.worldCost
        ].filter(Boolean)
      );

      for (const node of sim.nodes) {
        if (!node) continue;
        const isLimit =
          node.dimensionKind === "limit" || Boolean(node.isGuardrail);
        const isLabel = node.dimensionKind === "label";
        if (isLimit || isLabel) {
          if (forbiddenRoleIds.has(node.id)) {
            const err = `Architectural violation (M-5 / M-6): node "${node.name ||
              node.id}" is a ${
              isLimit ? "limit" : "label"
            } dimension and cannot be assigned as a monetary netBenefit role node.`;
            console.error(err);
            sim.errorOccurred = true;
            sim.errorPosted = true;
            ports.post({
              errorType: "Architectural violation",
              errorMessage: err
            });
            return sim;
          }
        }
      }
    }

    sim.nodeTimeSeries = prepNodeTimeSeries(data.modelNodes || data.nodes || sim.nodes);

    sim.sortedNodes = topoSortNodes(sim);
    if (sim.errorOccurred) return sim;

    sim.scope = prepScope(sim);
    if (sim.errorOccurred) return sim;

    sim.defaultTimeSPoints = prepDefaultTimeSPoints(sim);
    if (sim.errorOccurred) return sim;

    sim.expectedUnits = prepExpectedUnits(sim);
    if (sim.errorOccurred) return sim;

    loadLatestValues(sim);
    if (sim.errorOccurred) return sim;

    sim.expressionsArray = prepExpressionsArray(sim);
    if (sim.errorOccurred) return sim;

    sim.parsedExpressions = parseExpressions(sim);
    if (sim.errorOccurred) return sim;

    sim.compiledExpressions = compileExpressions(sim);
    if (sim.errorOccurred) return sim;

    return sim;
  }

  function prepEnvironment(data) {
    let sim = {
      calcTimeLog: [], //used for tracking calculation times of different sections
      data: data,
      errorOccurred: false,
      params: data.simulationParams,
      roleNodes: data.roleNodes,
      yearlyDiscountRate: 0.05,
      maxLoops: data.simulationParams.numTimeSteps + 1,
      initialDt: math.unit(
        data.simulationParams.timeStepNumber,
        data.simulationParams.timeStepUnit
      ) //delta time
    };

    sim.calcTimeLog.push({ stage: "start", endTime: new Date() });
    ports.post({ progressValue: 0 });
    sim.lastProgressReportTime = new Date();

    const orgCurrency =
      data.orgCurrency ||
      data.simulationParams?.currency ||
      (data.exchangeRates && data.exchangeRates.base) ||
      "USD";
    sim.orgCurrency = orgCurrency;
    sim.runwayGuardEnabled = isFeatureEnabled(
      "runwayInvariantGuard",
      { orgId: data.orgId, userId: data.currentUserId },
      true
    );
    if (Array.isArray(data.modelNodes)) {
      data.modelNodes.forEach(node => {
        if (node && isCurrencyRoleNode(node, data.roleNodes)) {
          if (!node.unit || node.unit !== orgCurrency) {
            node.unit = orgCurrency;
          }
        }
      });
    }

    modelNodes = data.modelNodes; //make modelNodes globally accessible

    //import custom functions
    math.import(
      {
        delay: rawArgsFunction(delay),
        getSimDayOfWeek: rawArgsFunction(getSimDayOfWeek),
        getSimMonth: rawArgsFunction(getSimMonth),
        getSimCalendarMonth: rawArgsFunction(getSimCalendarMonth),
        getSimYear: rawArgsFunction(getSimYear),
        valueInUnit
      },
      { override: true }
    );

    //create currency units
    math.createUnit(data.exchangeRates.base);
    Object.keys(data.exchangeRates.rates)
      .filter(function(currency) {
        return currency !== data.exchangeRates.base;
      })
      .forEach(function(currency) {
        math.createUnit(
          currency,
          math.unit(
            1 / data.exchangeRates.rates[currency],
            data.exchangeRates.base
          )
        );
      });

    //create custom units
    math.createUnit({
      person: {
        baseName: "person",
        aliases: ["persons", "people", "user", "users"]
      },
      workhour: {
        baseName: "workhour",
        aliases: ["workhours"]
      },
      operation: {
        baseName: "operation",
        aliases: ["operations", "ops"]
      },
      organization: {
        baseName: "organization",
        aliases: ["organizations", "org", "orgs", "company", "companies"]
      },
      baseproduct: {
        baseName: "baseproduct",
        aliases: ["baseproducts", "baseProduct", "baseProducts", "bp"]
      },
      sku: {
        baseName: "sku",
        aliases: ["skus"]
      },
      count: {
        baseName: "count",
        aliases: ["counts", "unit", "units", "piece", "pieces"]
      }
    });

    const strictDimensionalSafety = isFeatureEnabled(
      "strictDimensionalSafety",
      { orgId: data.orgId, userId: data.currentUserId },
      true
    );
    unitRegistry = createUnitRegistry(math, { strict: strictDimensionalSafety });

    const customUnitConversionsEnabled = isFeatureEnabled(
      "customUnitConversions",
      { orgId: data.orgId, userId: data.currentUserId },
      true
    );
    sim.customUnitConversions =
      data.customUnitConversions ||
      data.model?.customUnitConversions ||
      null;
    if (
      customUnitConversionsEnabled &&
      Array.isArray(sim.customUnitConversions) &&
      sim.customUnitConversions.length > 0
    ) {
      const currencyNames = new Set(
        [
          data.exchangeRates?.base,
          ...Object.keys(data.exchangeRates?.rates || {})
        ].filter(Boolean)
      );
      const reg = unitRegistry.registerCustomUnitConversions(
        sim.customUnitConversions,
        { extraKnownUnits: currencyNames }
      );
      if (!reg.valid) {
        const errMsg = reg.errors.map(e => e.message).join("<br/>");
        logger.error("Rejected invalid custom unit conversions", {
          action: "prepEnvironment",
          orgId: data.orgId,
          modelId: data.modelId,
          errorCount: reg.errors.length
        });
        ports.post({
          errorType: "Unit loading error",
          errorMessage: errMsg,
          errorData: { errors: reg.errors }
        });
        sim.errorOccurred = true;
        sim.errorPosted = true;
        return sim;
      }
    }

    sim.calcTimeLog.push({ stage: "prepEnv", endTime: new Date() });
    sim.customVariables = data.customVariables || data.model?.customVariables || null;
    registerCustomVariableUnits(sim.customVariables);
    sim.topLevelTension = resolveTopLevelTension(data);
    sim.activeTensionOverrides = sim.topLevelTension.baselineOverrides;
    sim.nodeTimeSeries = prepNodeTimeSeries(sim.nodes);
    return sim;
  }

  function buildAverageEffortCostPerHour(sim, baselineResults) {
    // Hourly costs of work come from the baseline: the organization's average
    // and any factor an action names as the hourly cost of a role or person.
    const hourlyCostOfNode = nodeId => {
      const values = nodeId && baselineResults.nodesValues[nodeId];
      return values && typeof values[0] == "number" ? values[0] : NaN;
    };
    const averageEffortCostPerHourNode = modelNodes.find(
      node => node.id == sim.roleNodes?.averageEffortCostPerHour
    );
    let average = hourlyCostOfNode(sim.roleNodes?.averageEffortCostPerHour);
    if (isNaN(average)) {
      average = averageEffortCostPerHourNode
        ? Number(averageEffortCostPerHourNode.symbolFormula)
        : 0;
    }
    if (isNaN(average)) average = 0;
    return { average, ofNode: hourlyCostOfNode };
  }

  function normalizeBaselineOverridesMap(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return null;
    }
    const isEntityLike =
      Object.prototype.hasOwnProperty.call(raw, "baselineOverrides") ||
      Object.prototype.hasOwnProperty.call(raw, "baselineValues") ||
      Object.prototype.hasOwnProperty.call(raw, "whatIs") ||
      Object.prototype.hasOwnProperty.call(raw, "whatCouldBe") ||
      (Object.prototype.hasOwnProperty.call(raw, "id") &&
        (Object.prototype.hasOwnProperty.call(raw, "title") ||
          Object.prototype.hasOwnProperty.call(raw, "name")));

    let source;
    if (
      raw.baselineOverrides &&
      typeof raw.baselineOverrides === "object" &&
      !Array.isArray(raw.baselineOverrides)
    ) {
      source = raw.baselineOverrides;
    } else if (
      raw.baselineValues &&
      typeof raw.baselineValues === "object" &&
      !Array.isArray(raw.baselineValues)
    ) {
      source = raw.baselineValues;
    } else if (isEntityLike) {
      return null;
    } else {
      source = raw;
    }

    const entries = Object.entries(source).filter(
      ([k, v]) => typeof k === "string" && k.length > 0 && v !== undefined && v !== null
    );
    if (entries.length === 0) {
      return null;
    }
    return Object.fromEntries(entries);
  }

  function mergeOverrides(...maps) {
    const merged = {};
    let hasAny = false;
    for (const m of maps) {
      if (!m || typeof m !== "object") continue;
      for (const [k, v] of Object.entries(m)) {
        if (typeof k === "string" && k.length > 0 && v !== undefined && v !== null) {
          merged[k] = v;
          hasAny = true;
        }
      }
    }
    return hasAny ? merged : null;
  }

  function normalizeActionTensionIds(action) {
    if (!action || typeof action !== "object") return [];
    const seen = new Set();
    const out = [];
    if (Array.isArray(action.respondsToTensionIds)) {
      for (const tid of action.respondsToTensionIds) {
        if (typeof tid === "string" && tid.trim().length > 0) {
          const trimmed = tid.trim();
          if (!seen.has(trimmed)) {
            seen.add(trimmed);
            out.push(trimmed);
          }
        }
      }
      return out;
    }
    if (
      typeof action.targetSituationId === "string" &&
      action.targetSituationId.trim().length > 0
    ) {
      return [action.targetSituationId.trim()];
    }
    return [];
  }

  function findTensionInData(data, tensionId) {
    if (!tensionId || !data) return null;
    const activeTen =
      data.activeTension ||
      data.tension ||
      data.situation ||
      data.activeSituation ||
      null;
    if (activeTen && activeTen.id === tensionId) {
      return activeTen;
    }
    const collections = [data.tensions, data.situations];
    for (const col of collections) {
      if (Array.isArray(col)) {
        const hit = col.find(t => t && t.id === tensionId);
        if (hit) return hit;
      } else if (col && typeof col === "object") {
        if (col[tensionId]) return col[tensionId];
      }
    }
    return null;
  }

  function resolveTopLevelTension(data) {
    const activeTen =
      data.activeTension ||
      data.tension ||
      findTensionInData(data, data.activeTensionId || data.tensionId) ||
      data.situation ||
      data.activeSituation ||
      findTensionInData(data, data.situationId) ||
      null;
    const tenOverrides = activeTen
      ? normalizeBaselineOverridesMap(activeTen)
      : null;
    const directOverrides = normalizeBaselineOverridesMap(
      data.tensionBaselineOverrides || data.situationBaselineValues
    );
    return {
      tensionId:
        activeTen?.id ||
        data.activeTensionId ||
        data.tensionId ||
        data.situationId ||
        null,
      baselineOverrides: mergeOverrides(tenOverrides, directOverrides)
    };
  }

  function resolveActionTension(data, action, topLevelTension) {
    const respondsToTensionIds = normalizeActionTensionIds(action);
    const actionDirectOverrides = normalizeBaselineOverridesMap(
      action && (action.tensionBaselineOverrides || action.situationBaselineValues)
    );

    if (
      topLevelTension &&
      (topLevelTension.tensionId || topLevelTension.baselineOverrides)
    ) {
      return {
        tensionId: topLevelTension.tensionId || null,
        tensionIds: topLevelTension.tensionId ? [topLevelTension.tensionId] : [],
        respondsToTensionIds,
        baselineOverrides: mergeOverrides(
          topLevelTension.baselineOverrides,
          actionDirectOverrides
        )
      };
    }

    if (respondsToTensionIds.length > 0) {
      const matchedOverridesList = respondsToTensionIds
        .map(tid => {
          const matched = findTensionInData(data, tid);
          return matched ? normalizeBaselineOverridesMap(matched) : null;
        })
        .filter(Boolean);
      return {
        tensionId: respondsToTensionIds[0] || null,
        tensionIds: respondsToTensionIds,
        respondsToTensionIds,
        baselineOverrides: mergeOverrides(
          ...matchedOverridesList,
          actionDirectOverrides
        )
      };
    }

    if (actionDirectOverrides) {
      return {
        tensionId: null,
        tensionIds: [],
        respondsToTensionIds: [],
        baselineOverrides: actionDirectOverrides
      };
    }

    return {
      tensionId: null,
      tensionIds: [],
      respondsToTensionIds: [],
      baselineOverrides: null
    };
  }

  function canonicalOverridesKey(overrides) {
    if (!overrides) return "__default__";
    const keys = Object.keys(overrides).sort();
    if (keys.length === 0) return "__default__";
    return JSON.stringify(keys.map(k => [k, overrides[k]]));
  }

  function isSelfDelayedBestGuessNode(node) {
    if (!node || typeof node.sysFormula !== "string") return false;
    return (
      node.sysFormula.includes("delay($" + node.id) &&
      node.sysFormula.includes("best_guess")
    );
  }

  function evaluateTensionOverrideValue(rawOverride, node) {
    const isObj =
      rawOverride !== null &&
      typeof rawOverride === "object" &&
      !Array.isArray(rawOverride) &&
      "value" in rawOverride;
    const rawValue = isObj ? rawOverride.value : rawOverride;
    const effectiveUnit =
      (isObj && typeof rawOverride.unit === "string" && rawOverride.unit.trim()) ||
      (node && node.unit) ||
      "";

    if (typeof rawValue === "number") {
      return unitRegistry.createUnitValue(rawValue, effectiveUnit);
    }
    if (typeof rawValue === "string") {
      const trimmed = rawValue.trim();
      const asNum = Number(trimmed);
      if (trimmed !== "" && !isNaN(asNum)) {
        return unitRegistry.createUnitValue(asNum, effectiveUnit);
      }
      if (effectiveUnit) {
        unitRegistry.registerUnitExpression(effectiveUnit);
      }
      const evaluated = unitRegistry
        .rewriteShadowedUnitSymbols(math.parse(trimmed))
        .compile()
        .evaluate();
      if (math.isUnit(evaluated)) {
        return evaluated;
      }
      if (typeof evaluated === "number") {
        return unitRegistry.createUnitValue(evaluated, effectiveUnit);
      }
      return evaluated;
    }
    const fallbackNum = Number(rawValue);
    return unitRegistry.createUnitValue(fallbackNum, effectiveUnit);
  }

  function getCustomVariableNameSet(customVars) {
    const names = new Set();
    if (!customVars) return names;
    if (Array.isArray(customVars)) {
      for (const v of customVars) {
        if (v && v.name) names.add(String(v.name).trim());
      }
    } else if (typeof customVars === "object") {
      for (const k of Object.keys(customVars)) {
        if (k) names.add(String(k).trim());
      }
    }
    return names;
  }

  function registerCustomVariableUnits(customVars) {
    if (!customVars) return;
    const entries = Array.isArray(customVars)
      ? customVars
      : Object.values(customVars);
    for (const v of entries) {
      if (v && v.unit && typeof v.unit === "string" && v.unit.trim()) {
        unitRegistry.registerUnitExpression(v.unit);
      }
    }
  }

  function loadCustomVariables(sim) {
    const customVars = sim.customVariables || sim.data?.customVariables || sim.data?.model?.customVariables;
    if (!customVars || !sim.scope) return;

    const entries = Array.isArray(customVars)
      ? customVars
      : Object.entries(customVars).map(([name, item]) => ({
          name,
          ...(typeof item === "object" && item !== null ? item : { value: item })
        }));

    for (const v of entries) {
      if (!v || !v.name) continue;
      const name = String(v.name).trim();
      if (!name) continue;
      try {
        const numVal = Number(v.value);
        if (v.unit && typeof v.unit === "string" && v.unit.trim()) {
          sim.scope[name] = unitRegistry.createUnitValue(numVal, v.unit);
        } else {
          sim.scope[name] = numVal;
        }
      } catch {
        sim.scope[name] = Number(v.value) || 0;
      }
    }
  }

  function prepNodeTimeSeries(nodes) {
    const result = {};
    if (!Array.isArray(nodes)) return result;

    nodes.forEach(node => {
      if (!node || !node.id) return;
      const series = node.timeSeries || node.series;
      if (!Array.isArray(series) || series.length === 0) return;

      const points = [];
      series.forEach(item => {
        if (!item) return;
        let timeS = null;
        if (item.timeS !== undefined && item.timeS !== null) {
          timeS = Number(item.timeS);
        } else if (item.date) {
          const d = new Date(item.date);
          if (!isNaN(d.getTime())) {
            timeS = Math.floor(d.getTime() / 1000);
          }
        } else if (item.timestamp) {
          timeS = Math.floor(Number(item.timestamp) / 1000);
        }

        const val = Number(item.value);
        if (timeS !== null && !isNaN(timeS) && !isNaN(val)) {
          points.push({
            timeS,
            value: val,
            isPredicted: Boolean(item.isPredicted)
          });
        }
      });

      if (points.length > 0) {
        points.sort((a, b) => a.timeS - b.timeS);
        result[node.id] = {
          timeSPoints: points.map(p => p.timeS),
          values: points.map(p => p.value),
          rawPoints: points
        };
      }
    });

    return result;
  }

  function getEffectiveTimeSeriesForNode(nodeId, scope) {
    const simTimeSPoints = (scope.timeSeries && scope.timeSeries.timeSPoints) || [];
    const simValues = (scope.timeSeries && scope.timeSeries.nodes && scope.timeSeries.nodes[nodeId]) || [];
    const imported = (scope.importedSeries && scope.importedSeries[nodeId]) || null;

    if (!imported || imported.timeSPoints.length === 0) {
      return {
        timeSPoints: simTimeSPoints,
        values: simValues
      };
    }

    const node = Array.isArray(scope.sortedNodes) ? scope.sortedNodes.find(n => n.id === nodeId) : null;
    const isPureSeriesNode = !node || !node.sysFormula || node.sysFormula === "0" || !node.sysFormula.includes("$");

    if (isPureSeriesNode && simTimeSPoints.length === 0) {
      return {
        timeSPoints: imported.timeSPoints,
        values: imported.values
      };
    }

    const combinedTimeS = [];
    const combinedValues = [];

    for (let i = 0; i < imported.timeSPoints.length; i++) {
      if (imported.timeSPoints[i] < scope.initialTimeS) {
        combinedTimeS.push(imported.timeSPoints[i]);
        combinedValues.push(imported.values[i]);
      }
    }

    for (let i = 0; i < simTimeSPoints.length; i++) {
      combinedTimeS.push(simTimeSPoints[i]);
      combinedValues.push(simValues[i]);
    }

    if (isPureSeriesNode) {
      for (let i = 0; i < imported.timeSPoints.length; i++) {
        const ptTime = imported.timeSPoints[i];
        if (ptTime >= scope.initialTimeS && !combinedTimeS.includes(ptTime)) {
          combinedTimeS.push(ptTime);
          combinedValues.push(imported.values[i]);
        }
      }
      const combined = combinedTimeS.map((t, idx) => ({ t, v: combinedValues[idx] }))
        .sort((a, b) => a.t - b.t);
      return {
        timeSPoints: combined.map(c => c.t),
        values: combined.map(c => c.v)
      };
    }

    return {
      timeSPoints: combinedTimeS,
      values: combinedValues
    };
  }

  function prepScope(sim) {
    //prepare scope object
    let calcDate = Date.now();
    let scope = {
      calcDate: calcDate,
      initialTimeS: Math.floor(calcDate / 1000), //this will remain constant throughout the simulation
      //timeS: initialTimeS, //timeS will increment with each iteration
      timeSeries: { timeSPoints: [], nodes: {} },
      compiledDelayArg1s: {},
      importedSeries: sim.nodeTimeSeries || {},
      sortedNodes: sim.sortedNodes || []
    };

    sim.sortedNodes.forEach(function(node) {
      scope.timeSeries.nodes[node.id] = [];
    });

    sim.calcTimeLog.push({
      stage: "prep timeSeries",
      endTime: new Date()
    });
    sim.scope = scope;
    loadCustomVariables(sim);
    return scope;
  }

  // Months per calendar unit, by the unit names mathjs uses. mathjs gives these
  // units fixed lengths (a year is 365.25 days), which drift against the
  // calendar, so time steps and delays in these units are taken on the UTC
  // calendar instead.
  const CALENDAR_UNIT_MONTHS = {
    month: 1,
    months: 1,
    year: 12,
    years: 12,
    decade: 120,
    decades: 120,
    century: 1200,
    centuries: 1200,
    millennium: 12000,
    millennia: 12000
  };

  // Number of calendar months in a mathjs Unit such as "2 years", or null if
  // the unit is not a single calendar unit (e.g. seconds, days, kg / month).
  function calendarMonthsOf(unit) {
    if (!unit || !unit.units || unit.units.length != 1) return null;
    const { unit: u, power } = unit.units[0];
    if (power != 1 || !(u.name in CALENDAR_UNIT_MONTHS)) return null;
    return unit.toNumeric() * CALENDAR_UNIT_MONTHS[u.name];
  }

  // UTC time (in seconds) a whole number of calendar months after startS,
  // keeping the day of month and time of day, and clamping the day to the
  // length of the target month (Jan 31 + 1 month = Feb 28 or 29).
  function addCalendarMonthsS(startS, months) {
    const d = new Date(startS * 1000);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth() + months;
    const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return (
      Date.UTC(
        year,
        month,
        Math.min(d.getUTCDate(), daysInMonth),
        d.getUTCHours(),
        d.getUTCMinutes(),
        d.getUTCSeconds(),
        d.getUTCMilliseconds()
      ) / 1000
    );
  }

  // UTC time (in seconds) a possibly fractional number of calendar months after
  // startS. A fraction of a month is that fraction of the month it falls in.
  // Always counted from the same start, so equal offsets give equal times,
  // which delay() relies on to find past time points exactly.
  function calendarTimeS(startS, months) {
    const whole = Math.floor(months);
    const fraction = months - whole;
    const a = addCalendarMonthsS(startS, whole);
    if (fraction == 0) return a;
    const b = addCalendarMonthsS(startS, whole + 1);
    return Math.round(a + fraction * (b - a));
  }

  function prepDefaultTimeSPoints(sim) {
    const stepMonths = calendarMonthsOf(sim.initialDt);
    if (stepMonths) return prepCalendarTimeSPoints(sim, stepMonths);

    let timeSPoint = sim.scope.initialTimeS;
    let completedLoops = 0;
    let defaultTimeSPoints = [];
    let dt = sim.initialDt;
    while (completedLoops < sim.maxLoops) {
      //Save time point into defaultTimeSPoints.
      //Has implicit unit of seconds; not wrapped with math.unit
      defaultTimeSPoints.push(timeSPoint);
      if (completedLoops > 0) {
        if (sim.params.timeStepGrowthRate != 0) {
          dt = math.multiply(dt, 1 + sim.params.timeStepGrowthRate);
        }
      }
      timeSPoint = timeSPoint + dt.toNumber("seconds");
      completedLoops++;
    }
    return defaultTimeSPoints;
  }

  // Time points for steps in calendar units: step k is stepMonths * (1 + growth
  // rate)^k calendar months long.
  function prepCalendarTimeSPoints(sim, stepMonths) {
    const startS = sim.scope.initialTimeS;
    sim.calendarStepMonths = stepMonths;
    sim.calendarMonthOffsets = [];
    const defaultTimeSPoints = [];
    let months = 0;
    let step = stepMonths;
    for (let i = 0; i < sim.maxLoops; i++) {
      sim.calendarMonthOffsets.push(months);
      defaultTimeSPoints.push(calendarTimeS(startS, months));
      if (i > 0 && sim.params.timeStepGrowthRate != 0) {
        step = step * (1 + sim.params.timeStepGrowthRate);
      }
      months += step;
    }
    return defaultTimeSPoints;
  }

  // Simulation time (in seconds) offset by a mathjs Unit of time, which can be
  // negative. Calendar units move along the UTC calendar; other units are exact.
  function offsetTimeS(scope, offset) {
    const months = calendarMonthsOf(offset);
    if (months === null) return scope.timeS + offset.toNumber("seconds");
    if (scope.calendarMonths !== null && scope.calendarMonths !== undefined) {
      // calendar time steps: count from the start like the time points do
      return calendarTimeS(scope.initialTimeS, scope.calendarMonths + months);
    }
    return calendarTimeS(scope.timeS, months);
  }

  function resetScope(sim) {
    sim.scope.timeSeries = { timeSPoints: [], nodes: {} };
    sim.scope.importedSeries = sim.nodeTimeSeries || {};
    sim.scope.sortedNodes = sim.sortedNodes || [];
    sim.sortedNodes.forEach(function(node) {
      sim.scope.timeSeries.nodes[node.id] = [];
      delete sim.scope["$" + node.id];
    });
    loadLatestValues(sim);
    loadCustomVariables(sim);
  }

  function loadLatestValues(sim) {
    // gather up latest values from nodes into scope
    //console.log("begin loading latestValues");
    sim.sortedNodes.forEach(function(node, index) {
      if (!sim.errorOccurred)
        try {
          sim.scope["$" + node.id + "_unit"] = node.unit;
          const hasTensionOverride =
            sim.activeTensionOverrides &&
            Object.prototype.hasOwnProperty.call(
              sim.activeTensionOverrides,
              node.id
            ) &&
            sim.activeTensionOverrides[node.id] !== undefined &&
            sim.activeTensionOverrides[node.id] !== null;
          if (hasTensionOverride) {
            sim.scope["$" + node.id] = evaluateTensionOverrideValue(
              sim.activeTensionOverrides[node.id],
              node
            );
          } else if ("latestValue" in node && node.latestValue !== "") {
            if (node.unit) {
              sim.scope["$" + node.id] = unitRegistry.createUnitValue(
                Number(node.latestValue),
                node.unit
              );
            } else {
              sim.scope["$" + node.id] = Number(node.latestValue);
            }
          }
        } catch (err) {
          ports.post({
            errorType: "Latest value loading error",
            errorMessage: `For node "${node.name}", latest value "${node.latestValue}", unit "${node.unit}" <br/> ${err}`
          });
          sim.errorOccurred = true;
        }
    });
    sim.calcTimeLog.push({
      stage: "load latestValues",
      endTime: new Date()
    });
  }

  function prepExpressionsArray(sim) {
    // gather up formulas from nodes into an array ordered by calculation order
    expressionsArray = [];
    sim.sortedNodes.forEach(function(node) {
      if (!sim.errorOccurred)
        try {
          // A factor just added has no formula yet; it counts as 0.
          if (typeof node.sysFormula !== "string" || node.sysFormula.trim() === "") {
            node.sysFormula = "0";
          }

          //if formula includes a variable then save it
          if (node.sysFormula.includes("$")) {
            expressionsArray.push("$" + node.id + " = " + node.sysFormula);
          } else {
            //else set as value and units
            if (node.unit == "") {
              expressionsArray.push(
                //"$" + node.id + " = unit(" + node.sysFormula + ")"//
                "$" + node.id + " = " + node.sysFormula
              );
            } else {
              // A plain number gets the node's unit; a value that already has
              // a unit ("5 km", "dt") is kept and checked by checkUnits().
              expressionsArray.push(
                "$" +
                  node.id +
                  " = valueInUnit(" +
                  node.sysFormula +
                  "," +
                  JSON.stringify(node.unit) +
                  ")"
              );
            }
          }
        } catch (err) {
          console.log(err);
          ports.post({
            errorType: "Expression array error",
            errorMessage: `For node "${node.name}" <br/> ${err}`
          });
          sim.errorOccurred = true;
        }
    });
    sim.calcTimeLog.push({
      stage: "load expressions",
      endTime: new Date()
    });
    return expressionsArray;
  }

  function parseExpressions(sim) {
    var parsedExpressions = [];
    const customVarNames = getCustomVariableNameSet(sim.customVariables);
    sim.expressionsArray.forEach(function(expression) {
      if (!sim.errorOccurred)
        try {
          const parsed = unitRegistry.rewriteShadowedUnitSymbols(
            math.parse(expression),
            customVarNames
          );
          parsedExpressions.push(parsed);
        } catch (err) {
          let nodeName = replace$NodeIdsWithName(
            expression.split(" =")[0]
            //data.modelNodes
          );
          let replacedExpression = replace$NodeIdsWithSymbol(
            expression
            //data.modelNodes
          );
          ports.post({
            errorType: "Parse error",
            errorMessage: `For node "${nodeName}"<br/>Expression: ${replacedExpression} <br/> ${err}`
          });
          sim.errorOccurred = true;
        }
    });
    sim.calcTimeLog.push({
      stage: "parse expressions",
      endTime: new Date()
    });
    return parsedExpressions;
  }

  function compileExpressions(sim) {
    try {
      var compiledExpressions = sim.parsedExpressions.map(function(expression) {
        return expression.compile();
      });
    } catch (err) {
      console.log(err);
      ports.post(err);
      sim.errorOccurred = true;
    }
    sim.calcTimeLog.push({
      stage: "compile expressions",
      endTime: new Date()
    });
    return compiledExpressions;
  }

  function prepExpectedUnits(sim) {
    expectedUnits = [];
    // Pass 1: decompose and register atomic/composite business units before
    // resolving expected units (ensuring order independence across nodes).
    sim.sortedNodes.forEach(function(node) {
      if (!sim.errorOccurred && node && node.unit) {
        unitRegistry.registerUnitExpression(node.unit);
      }
    });
    // Pass 2: resolve each node's expected unit via strict atomic dimension
    // algebra while preserving the original display label in scope metadata.
    sim.sortedNodes.forEach(function(node) {
      if (!sim.errorOccurred) {
        if (sim.scope) {
          sim.scope["$" + node.id + "_unit"] = node.unit;
        }
        expectedUnits.push(unitRegistry.resolveExpectedUnit(node.unit));
      }
    });
    sim.calcTimeLog.push({ stage: "load units", endTime: new Date() });
    return expectedUnits;
  }

  function extractTimeSeriesNodesValues(sim, onlyNodeIds = null) {
    //clean up scope.timeSeries for posting back to main script
    //console.log(scope);
    let resultTimeSeriesNodesValues = {};
    sim.sortedNodes.forEach(function(node, index) {
      if (onlyNodeIds == null || onlyNodeIds.includes(node.id))
        try {
          let nodeValues = sim.scope.timeSeries.nodes[node.id].map(function(val) {
            return unitRegistry.toNumberInUnit(val, node.unit);
          });
          resultTimeSeriesNodesValues[node.id] = nodeValues;
        } catch (err) {
          //console.log(err);
          ports.post({
            errorType: "Results extraction error",
            errorMessage: `For node "${node.name}", timeSeries [${
              sim.scope.timeSeries.nodes[node.id]
            }] <br/> ${err}`
          });
          sim.errorOccurred = true;
        }
    });

    //sim.calcTimeLog.push({ stage: "prepare results", endTime: new Date() });
    return resultTimeSeriesNodesValues;
  }

  function getCalcTimeStages(log) {
    let calcTimeStages = [];
    log.forEach(function(item, index) {
      if (index > 0) {
        calcTimeStages.push({
          stageName: item.stage,
          stageTimeMs: item.endTime - prevItem.endTime
        });
      }
      prevItem = item;
    });
    return calcTimeStages;
  }

  function topoSortNodes(sim) {
    let L = []; //for storing sorted elements
    let S = sim.nodes.filter(node => node.blockingInDegree == 0); //nodes with no incoming edges
    let unvisitedNodes = sim.nodes.filter(node => node.blockingInDegree != 0);
    let n = null; //node to process
    let influencee = null; //a working variable

    while (S.length) {
      // remove a node n from S and append to tail of L
      n = S.shift();
      L.push(n);
      n.blockedInfluencees.forEach(function(influenceeId, index) {
        influencee = unvisitedNodes.find(node => node.id == influenceeId);
        if (influencee) {
          influencee.blockingInDegree--;
          if (influencee.blockingInDegree == 0) {
            S.push(influencee);
            //remove influencee from unvisited nodes
            for (var i = 0; i < unvisitedNodes.length; i++) {
              if (unvisitedNodes[i] === influencee) {
                unvisitedNodes.splice(i, 1);
              }
            }
          }
        }
      });
    }

    //now try to sort out unvisited nodes (ones in or blocked by a cycle)

    //If there are unvisited nodes, then graph has at least one cycle,
    //but there may be nodes that come after the circle that are unvisited,
    //so let's remove them first before notifying the user.
    if (unvisitedNodes.length) {
      //topoSort the unvisited nodes using reverse direction of the links
      //to get nodes remaining in circular dependency
      let L2 = []; //for storing sorted elements
      let S2 = unvisitedNodes.filter(node => node.blockingOutDegree == 0); //nodes with no outgoing edges
      let unvisitedNodes2 = unvisitedNodes.filter(
        node => node.blockingOutDegree != 0
      );
      let n2 = null; //node to process
      let influencer = null; //a working variable

      while (S2.length) {
        // remove a node n from S and append to tail of L
        n2 = S2.shift();
        L2.push(n2);
        n2.blockingInfluencers.forEach(function(influencerId, index) {
          influencer = unvisitedNodes.find(node => node.id == influencerId);
          if (influencer) {
            influencer.blockingOutDegree--;
            if (influencer.blockingOutDegree == 0) {
              S2.push(influencer);
              //remove influencer from unvisited nodes
              for (var i = 0; i < unvisitedNodes2.length; i++) {
                if (unvisitedNodes2[i] === influencer) {
                  unvisitedNodes2.splice(i, 1);
                }
              }
            }
          }
        });
      }

      const nodeNames = unvisitedNodes2.map(node => node.name).join(" | ");
      sim.errorOccurred = true;
      ports.post({
        errorType: "Circular dependency detected", //Don't change the type string; store-calculator looks for it
        errorMessage:
          "Please check affected parts marked in orange, and add a delay at an appropriate place. Tip: start with fixing small loops first.",
        errorData: unvisitedNodes2
      });
    }

    sim.calcTimeLog.push({ stage: "topoSort", endTime: new Date() });
    return L;
  }

  function prepNodesForSort(sim) {
    nodes = sim.data.modelNodes;
    const customVariables = sim.customVariables || sim.data?.customVariables || [];
    const customUnitConversions =
      sim.customUnitConversions || sim.data?.customUnitConversions || [];

    // Reconcile short names / $shortName references to $<id> and derive blocking dependencies
    nodes.forEach(function(outerNode) {
      const sourceFormula =
        typeof outerNode.sysFormula === "string" && outerNode.sysFormula.trim() !== ""
          ? outerNode.sysFormula
          : typeof outerNode.symbolFormula === "string" && outerNode.symbolFormula.trim() !== ""
            ? outerNode.symbolFormula
            : "";

      if (sourceFormula) {
        const reconciled = reconcileNodeFormula(
          {
            ...outerNode,
            symbolFormula: sourceFormula,
            sysFormula: sourceFormula
          },
          nodes,
          {
            customVariables,
            customUnitConversions,
            preserveUnitTokensWhenDollarPresent: true
          }
        );
        outerNode.sysFormula = reconciled.sysFormula;
        outerNode.blockingInfluencers = reconciled.isSelfBlocking
          ? [...reconciled.blockingInfluencers, outerNode.id]
          : reconciled.blockingInfluencers;
      }
    });

    let preppedNodes = [];
    nodes.forEach(function(outerNode) {
      // calculate blockedInfluencees
      let blockedInfluencees = [];
      //examine each candidate node to check for current node being in blockingInfluencers
      nodes.forEach(function(innerNode) {
        if (innerNode.id != outerNode.id) {
          //skip self
          if (
            "blockingInfluencers" in innerNode &&
            innerNode.blockingInfluencers.includes(outerNode.id)
          ) {
            blockedInfluencees.push(innerNode.id);
          }
        }
      });
      preppedNodes.push({
        id: outerNode.id,
        name: outerNode.name,
        symbol: outerNode.symbol,
        blockingInDegree:
          typeof outerNode.blockingInfluencers !== "undefined"
            ? outerNode.blockingInfluencers.length
            : 0,
        blockingOutDegree: blockedInfluencees.length,
        blockedInfluencees: blockedInfluencees,
        blockingInfluencers: outerNode.blockingInfluencers,
        sysFormula:
          typeof outerNode.sysFormula !== "undefined" ? outerNode.sysFormula : "",
        unit: typeof outerNode.unit !== "undefined" ? outerNode.unit : "",
        latestValue:
          typeof outerNode.latestValue !== "undefined"
            ? outerNode.latestValue
            : "",
        dimensionKind:
          outerNode.dimensionKind || (outerNode.isGuardrail ? "limit" : "value"),
        isGuardrail: Boolean(outerNode.isGuardrail),
        timeSeries: outerNode.timeSeries || outerNode.series || null
      });
    });
    sim.calcTimeLog.push({ stage: "prepNodesForSort", endTime: new Date() });
    return preppedNodes;
  }

  // Used for formulas without node references on nodes that have a unit.
  function valueInUnit(value, unit) {
    if (math.isUnit(value)) return value;
    return unitRegistry.createUnitValue(value, unit);
  }

  // The date functions read the simulated date in UTC, so results don't depend
  // on the time zone of the browser running the calculation.
  function getSimDayOfWeek(args, math, scope) {
    const adjustedDate = getAdjustedDate(args, math, scope, "getSimDayOfWeek()");
    return adjustedDate.getUTCDay();
  }

  function getSimMonth(args, math, scope) {
    const adjustedDate = getAdjustedDate(args, math, scope, "getSimMonth()");
    return adjustedDate.getUTCMonth();
  }

  function getSimCalendarMonth(args, math, scope) {
    const adjustedDate = getAdjustedDate(
      args,
      math,
      scope,
      "getSimCalendarMonth()"
    );
    return adjustedDate.getUTCMonth() + 1;
  }

  function getSimYear(args, math, scope) {
    const adjustedDate = getAdjustedDate(args, math, scope, "getSimYear()");
    return adjustedDate.getUTCFullYear();
  }

  // Since mathjs 9+, functions with `rawArgs` receive the scope as a Map rather
  // than a plain object. This wrapper gives the custom functions below an
  // object-style view (scope.timeS, scope[$nodeId]) over that Map. Use
  // `scope.__map` when passing the scope back into mathjs (e.g. evaluate()).
  function rawArgsFunction(fn) {
    const wrapped = (args, mathInstance, scopeMap) =>
      fn(args, mathInstance, scopeView(scopeMap));
    wrapped.rawArgs = true;
    return wrapped;
  }

  function scopeView(scopeMap) {
    return new Proxy(scopeMap, {
      get(target, key) {
        if (key === "__map") return target;
        return typeof key === "string" && target.has(key)
          ? target.get(key)
          : undefined;
      }
    });
  }

  function getAdjustedDate(args, math, scope, caller) {
    switch (true) {
      case args.length == 0:
        return new Date(scope.timeS * 1000);
        break;
      case args.length == 1: {
        const rawAst = args[0].args
          ? args[0]
          : math.parse(args[0].value);
        const n = unitRegistry.rewriteShadowedUnitSymbols(rawAst);
        const timeAdjustment = n.compile().evaluate(scope.__map);
        return new Date(offsetTimeS(scope, timeAdjustment) * 1000);
      }
      case args.length > 1:
        throw new Error(
          caller + " takes at most one argument. " + args.length + " received."
        );
        break;
    }
  }

  function delay(args, math, scope) {
    const delayT0 = performance.now();
    const $nodeId = args[0].name;
    const nodeId = $nodeId.substr(1);

    const t0 = performance.now();

    // Ted: The following statement is actually faster than caching the
    // compiled args[1], because toString() and stringify() are slow.
    const delayTime = args[1].compile().evaluate(scope.__map);
    const t1 = performance.now();
    perf.compileEvalTimeInDelayFunc += t1 - t0;

    const effective = getEffectiveTimeSeriesForNode(nodeId, scope);
    const values = effective.values;
    const timeSPoints = effective.timeSPoints;
    let targetTimeS = offsetTimeS(scope, math.unaryMinus(delayTime));

    //quick case: if the last value in the time series is for the target time, then return it
    if (timeSPoints.length > 0 && timeSPoints[timeSPoints.length - 1] == targetTimeS && values.length > 0) {
      return values[values.length - 1];
    }

    let initialValue = null;
    let latestValue = typeof scope[$nodeId] !== "undefined" ? scope[$nodeId] : "";

    if (args.length <= 1) {
      console.error('"delay" function needs at least 2 arguments.');
      throw '"delay" function needs at least 2 arguments.';
    } else if (args.length == 2) {
      //no initial value defined
    } else if (args.length == 3) {
      if (!isNaN(args[2])) initialValue = Number(args[2]);
      else if (args[2] == "best_guess") initialValue = "best_guess";
      else {
        console.error(
          `Initial value not recognized for "${replaceNodeIdsWithName(
            nodeId
          )}" <br/> ${args}`
        );
        throw `Initial value not recognized for "${replaceNodeIdsWithName(
          nodeId
        )}" <br/> ${args}`;
      }
    } else {
      console.error('"delay" function takes at most 3 arguments.');
      throw '"delay" function takes at most 3 arguments.';
    }

    //interpolate value at targetTimeS
    const interpolated = interpolate(
      timeSPoints,
      values,
      targetTimeS,
      initialValue,
      latestValue,
      nodeId,
      scope
    );
    const delayT1 = performance.now();
    perf.delayFuncTime += delayT1 - delayT0;
    const unit = scope["$" + nodeId + "_unit"];
    return getValueWithUnitIfAvailable(interpolated, unit);
  }

  function interpolate(
    rawTimeSPoints,
    rawValues,
    targetTimeS,
    initialValue,
    latestValue,
    nodeId,
    scope
  ) {
    if (!rawTimeSPoints)
      throw `Missing values for node. Did you get symbols correct in the formula?`;

    //quick case: if the last value in the time series is for the target time, then return it
    if (
      rawTimeSPoints &&
      rawTimeSPoints[rawTimeSPoints.length - 1] == targetTimeS
    ) {
      //console.log("match");
      return rawValues[rawValues.length - 1];
    }

    let timeSPoints = [];
    let values = [];

    if (rawTimeSPoints) {
      //extract only available data points
      //TODO: only extract data points surrounding targetTimeS
      for (var i = 0; i < rawTimeSPoints.length; i++) {
        timeSPoints.push(rawTimeSPoints[i]);
        values.push(rawValues[i]);
      }
    }

    //if symbol has no history, then return initial value
    if (values.length == 0) {
      //console.log("No history; using initial value.");
      if (valueIsANumber(initialValue)) {
        return getValueWithUnitIfAvailable(
          Number(initialValue),
          scope["$" + nodeId + "_unit"]
        );
      } else if (initialValue == "best_guess") {
        //if latestValue is available then return latest value
        if (latestValue !== "" && typeof latestValue !== "undefined") return latestValue;
        else {
          console.error(
            `No history, no initial value, and no latest value available for best guess for node "${replaceNodeIdsWithName(
              nodeId
            )}", initialValue: (${typeof initialValue}) ${initialValue}`
          );
          throw `No history, no initial value, and no latest value available for best guess for node "${replaceNodeIdsWithName(
            nodeId
          )}", initialValue: (${typeof initialValue}) ${initialValue}`;
        }
      } else {
        console.error(
          `No history and no initial value available for node "${replaceNodeIdsWithName(
            nodeId
          )}", initialValue: (${typeof initialValue}) ${initialValue}`
        );
        throw `No history and no initial value available for node "${replaceNodeIdsWithName(
          nodeId
        )}", initialValue: (${typeof initialValue}) ${initialValue}`;
      }
    }
    //else if history starts after target time, then return initial value if available, or first value in history
    else if (timeSPoints[0] > targetTimeS) {
      //console.log("History starts after target time; using default value if available, else first value in history.");
      if (valueIsANumber(initialValue))
        return getValueWithUnitIfAvailable(
          Number(initialValue),
          scope["$" + nodeId + "_unit"]
        );
      else if (initialValue == "best_guess") return values[0];
    }
    //else if history ends before target time, then return last value in history
    else if (timeSPoints[timeSPoints.length - 1] < targetTimeS) {
      //console.log("History ends before target time; using initialValue or best_guess.");
      if (valueIsANumber(initialValue))
        return getValueWithUnitIfAvailable(
          Number(initialValue),
          scope["$" + nodeId + "_unit"]
        );
      else if (initialValue == "best_guess") return values[values.length - 1];
    }
    //else if history is only one point (should be at targetTimeS) then return its value
    else if (timeSPoints.length == 1) {
      //console.log("History is only one point; using it.");
      return values[0];
    }
    //else interpolate
    else {
      //console.log("Going to interpolate.");
      return interpolateFromLookup(timeSPoints, values, targetTimeS);
    }
  }

  function getValueWithUnitIfAvailable(value, unit) {
    if (math.isUnit(value)) return value;
    if (unit) {
      return unitRegistry.createUnitValue(Number(value), unit);
    }
    return value;
  }

  function interpolateFromLookup(timeSPoints, values, targetTimeS) {
    //console.log({ timeSPoints, values, targetTimeS });

    var i = 0;
    //find index when targetTimeS equals or exceeds position in timeSPoints
    try {
      while (timeSPoints[i] < targetTimeS) {
        i++;
      }
      if (i == 0) return values[0];
      let t0 = timeSPoints[i - 1];
      let t1 = timeSPoints[i];
      let v0 = values[i - 1];
      let v1 = values[i];
      //let vt = v0 + ((targetTimeS - t0) * (v1 - v0)) / (t1 - t0);
      let vt = math.add(
        v0,
        math.divide(
          math.multiply(targetTimeS - t0, math.subtract(v1, v0)),
          t1 - t0
        )
      );
      //console.log({ t0, t1, v0, v1, targetTimeS, vt });
      return vt;
    } catch (err) {
      console.log(err);
    }
  }

  function openMipaIdb() {
    let request;
    try {
      request = ports.openIdb(MIPA_IDB_NAME, mipaIdbVersion);
    } catch (err) {
      logger.warn("Could not invoke indexedDB.open", {
        action: "calcWorker.idb.open",
        error: err?.message || String(err)
      });
      return null;
    }
    if (request && typeof request === "object") {
      request.onupgradeneeded = function(e) {
        upgradeMipaIdbSchema((e && e.target && e.target.result) || request.result);
      };
    }
    return request;
  }

  function testInitializeIdb() {
    let request = openMipaIdb();
    if (!request || typeof request !== "object") return;
    request.onsuccess = function() {
      const idb = request.result;
      if (idb && typeof idb.close === "function") idb.close();
    };
    request.onerror = function() {
      logger.warn("Error initializing idb", { action: "calcWorker.idb.init" });
    };
  }
  function putBaselineResultsInIdb(baselineResults, modelId) {
    putDataInIdb({
      data: baselineResults,
      objectStore: "baselines",
      key: modelId
    });
  }

  function putActionResultsInIdb(actionResults, actionId) {
    putDataInIdb({
      data: actionResults,
      objectStore: "resultsOfActions",
      key: actionId
    });
  }

  function putDataInIdb(payload) {
    let request = openMipaIdb();
    if (!request || typeof request !== "object") return;
    request.onsuccess = function() {
      let idb = request.result;
      const closeIdb = () => {
        if (idb && typeof idb.close === "function") idb.close();
      };
      if (idb && typeof idb.close === "function") {
        idb.onversionchange = closeIdb;
      }
      if (
        !idb ||
        !idb.objectStoreNames ||
        !idb.objectStoreNames.contains(payload.objectStore)
      ) {
        logger.warn("IndexedDB object store missing; skipping result cache write", {
          action: "calcWorker.idb.put",
          objectStore: payload.objectStore,
          key: payload.key
        });
        closeIdb();
        return;
      }
      try {
        const tx = idb.transaction([payload.objectStore], "readwrite");
        tx.oncomplete = closeIdb;
        tx.onerror = closeIdb;
        tx.onabort = closeIdb;
        let requesttrans = tx
          .objectStore(payload.objectStore)
          .put(payload.data, payload.key);
        requesttrans.onerror = function() {
          logger.warn("Error putting calculation result in idb", {
            action: "calcWorker.idb.put",
            objectStore: payload.objectStore,
            key: payload.key
          });
        };
        requesttrans.onsuccess = function() {};
      } catch (err) {
        logger.warn("Failed to cache calculation result in idb", {
          action: "calcWorker.idb.put",
          objectStore: payload.objectStore,
          key: payload.key,
          error: err?.message || String(err)
        });
        closeIdb();
      }
    };
    request.onerror = function() {
      logger.warn("Could not open idb for calculation result cache", {
        action: "calcWorker.idb.open",
        objectStore: payload.objectStore,
        key: payload.key
      });
    };
  }

  function valueIsANumber(val) {
    //console.log(val, typeof val != "undefined", val !== "", !isNaN(Number(val)));
    return typeof val != "undefined" && val !== "" && !isNaN(Number(val));
  }

  function replace$NodeIdsWithName(workingString) {
    return replaceNodeIdsWithName(workingString.substr(1));
  }

  function replaceNodeIdsWithName(workingString) {
    modelNodes.forEach(
      node => (workingString = workingString.replace(node.id, node.name))
    );
    return workingString;
  }

  function replace$NodeIdsWithSymbol(workingString) {
    modelNodes.forEach(
      node => (workingString = workingString.replaceAll("$" + node.id, node.symbol))
    );
    return workingString;
  }

  function changedSignificantly(newObj, oldObj, propertyName) {
    const vNew = newObj ? newObj[propertyName] : undefined;
    const vOld = oldObj ? oldObj[propertyName] : undefined;
    if (vNew === vOld) return false;
    if ((vNew == null && vOld != null) || (vNew != null && vOld == null)) return true;
    if (isNaN(vNew) && !isNaN(vOld)) return true;
    if (!isNaN(vNew) && isNaN(vOld)) return true;
    if (Math.abs(vNew / vOld) > 1.001) return true;
    if (Math.abs(vOld / vNew) > 1.001) return true;
    return false;
  }

  function resultsNumbersChangedSignificantly(newObj, oldObj) {
    if (typeof oldObj.actionLeverage == "undefined") return true;

    if (changedSignificantly(newObj, oldObj, "actionLeverage")) return true;
    if (changedSignificantly(newObj, oldObj, "marginalNetTotalBenefitNpv"))
      return true;
    if (changedSignificantly(newObj, oldObj, "marginalTotalCostNpv")) return true;
    if (Boolean(newObj.runwayBreach) !== Boolean(oldObj.runwayBreach))
      return true;
    if (
      (newObj.disqualificationTag || null) !==
      (oldObj.disqualificationTag || null)
    )
      return true;
    if (changedSignificantly(newObj, oldObj, "runwaySafetyMargin")) return true;
    return false;
  }

  async function addOrMoveActionsToEndOfArray(
    actionIds,
    actionsToCalculate,
    currentIndex
  ) {
    await asyncForEach(actionIds, async function(actionId) {
      //get index of actionId in actionsToCalculate
      let foundIndex = actionsToCalculate.findIndex(
        action => action.id == actionId
      );
      //console.log("found index", foundIndex, "currentIndex", currentIndex);
      //if not found (foundIndex == -1) then add action to end of actionsToCalculate
      if (foundIndex == -1) {
        let singleActionArray = await getActionsFromFirestore([actionId]);
        actionsToCalculate.push(singleActionArray[0]);
        //console.log("got action and added to end of array");
      }
      //else if foundIndex <= currentIndex then add to end of actionsToCalculate
      else if (foundIndex <= currentIndex) {
        actionsToCalculate.push(actionsToCalculate[foundIndex]);
        //console.log("added processed action to end of array");
      }
      //else move to end of array
      else {
        actionsToCalculate.push(actionsToCalculate.splice(foundIndex, 1)[0]);
        //console.log("moved action to end of array");
      }
    });
  }

  async function addOrMoveUncalculatedActionsToAfterIndex(
    actionIds,
    actionsToCalculate,
    currentIndex
  ) {
    let actionIdsNotFoundInArray = [];
    await asyncForEach(actionIds, async function(actionId) {
      //get index of actionId in actionsToCalculate
      const foundIndex = actionsToCalculate.findIndex(
        action => action.id == actionId
      );
      //if not found (foundIndex == -1) then add action to actionIdsNotFoundInArray array
      if (foundIndex == -1) actionIdsNotFoundInArray.push(actionId);
      //else if foundIndex > currentIndex then move to currentIndex
      else if (foundIndex > currentIndex) {
        actionsToCalculate.splice(
          currentIndex,
          0,
          actionsToCalculate[foundIndex]
        ); //splice the element in at currentIndex
        actionsToCalculate.splice(foundIndex + 1, 1); //delete the element at original position
        console.log("moved action to currentIndex");
      }
    });
    let actionsToAddArray = await getActionsFromFirestore(
      actionIdsNotFoundInArray
    );
    console.log(
      "actionsToAddArray for " +
        actionIdsNotFoundInArray +
        ": " +
        actionsToAddArray
    );
    actionsToCalculate.splice(currentIndex, 0, ...actionsToAddArray);
    console.log("got actions and added at currentIndex");
  }

  async function writeInheritedResultsOfActions(
    branchAndBlockeesResultsNumbers,
    actionIds,
    actionsResults
  ) {
    //write branchAndBlockeesResultsNumbers to
    //action in actionsResults array (add in if missing) as
    //inheritedResults (if leverage is higher) and update
    //action' effectiveResults
    await asyncForEach(actionIds, async function(actionId) {
      let foundResults = actionsResults.find(ar => ar.id == actionId);
      if (foundResults) {
        console.log(
          "Results for",
          foundResults.id,
          "branch leverage",
          branchAndBlockeesResultsNumbers.actionLeverage,
          "effective leverage",
          foundResults.effectiveResultsNumbers.actionLeverage
        );
        foundResults.inheritedResultsNumbers = branchAndBlockeesResultsNumbers;
        if (
          branchAndBlockeesResultsNumbers.actionLeverage != null &&
          (foundResults.effectiveResultsNumbers.actionLeverage == null ||
            branchAndBlockeesResultsNumbers.actionLeverage >
              foundResults.effectiveResultsNumbers.actionLeverage)
        ) {
          foundResults.effectiveResultsNumbers = branchAndBlockeesResultsNumbers;
        }
      } else console.log("results not found for ", actionId);
      //TODO: call writeInheritedResultsOfActions on action's children
    });
  }


  return {
    baseline: data => coordinateScenarioSimulations(data),
    actions: data => coordinateScenarioSimulations(data)
  };
}
