import { defineStore } from "pinia";
import { Notify } from "quasar";
import { showErrorMessage } from "@/utils/util-show-error-message";
import { toPlain } from "@/utils/util-toPlain";
import { computeModelCalcHash } from "@/utils/modelCalcHash";
import { logger, newTraceId } from "@/utils/logger";
import { i18n } from "@/boot/i18n";
import { firebaseAuth, firebaseConfig, useEmulators } from "@/boot/firebase";
import { useUiStore } from "./store-ui";
import { useCalcResultsStore } from "./store-calcResults";
import { useActionsStore } from "./store-actions";

// Plain-language titles and advice for the calculator's error types
// (the types themselves stay as the worker sends them).
const FRIENDLY_ERRORS = {
  "Unit mismatch": { title: "errUnitTitle", advice: "errUnitAdvice" },
  "Circular dependency detected": { title: "errLoopTitle", advice: "errLoopAdvice" },
  "Parse error": { title: "errParseTitle", advice: "errParseAdvice" },
  "Evaluation error": { title: "errEvalTitle", advice: "errEvalAdvice" },
  "Unit loading error": { title: "errUnknownUnitTitle", advice: "errUnknownUnitAdvice" },
  "Latest value loading error": { title: "errValueTitle", advice: "errValueAdvice" }
};

export const useCalculatorStore = defineStore("calculator", {
  state: () => ({
    calculatorIsRunning: false,
    calculationProgress: 0,
    activeModelId: null,
    lastRun: null
  }),

  actions: {
    setCalculatorIsRunning(value) {
      this.calculatorIsRunning = value;
    },

    setCalculationProgress(value) {
      this.calculationProgress = value;
    },

    getNewCalcWorker() {
      if (!window.Worker) {
        showErrorMessage(
          "Web worker not supported by browser. Aborting calculations.",
          ""
        );
        return;
      }
      if (this.calculatorIsRunning) {
        showErrorMessage(
          "Error updating Calculator is currently busy. Please retry in a bit, or reload the page if you believe the calculator has crashed.",
          ""
        );
        return;
      }
      this.setCalculatorIsRunning(true);
      this.setCalculationProgress(0);

      return new Worker(new URL("../workers/calcWorker.js", import.meta.url), {
        type: "module"
      });
    },

    async calculate(payload) {
      const calcWorker = this.getNewCalcWorker();
      if (!calcWorker) return;

      const customVariables =
        payload.customVariables ||
        (payload.model && payload.model.customVariables) ||
        null;
      const customUnitConversions =
        payload.customUnitConversions ||
        (payload.model && payload.model.customUnitConversions) ||
        null;
      const modelHash = computeModelCalcHash({
        nodes: payload.nodes,
        simulationParams: payload.simulationParams,
        roleNodes: payload.roleNodes,
        customVariables,
        customUnitConversions
      });
      const traceId = newTraceId();
      this.activeModelId = payload.modelId || null;

      let settled = false;
      const finishRun = ({
        status,
        errorType = null,
        errorMessage = null,
        notifySuccess = false,
        calcTimeMs = null
      }) => {
        if (settled) return;
        settled = true;
        try {
          calcWorker.terminate();
        } catch {
          // ignore worker termination errors
        }
        this.setCalculatorIsRunning(false);
        this.setCalculationProgress(0);
        this.activeModelId = null;
        this.lastRun = {
          modelId: payload.modelId || null,
          modelHash,
          status,
          errorType,
          errorMessage,
          traceId,
          finishedAt: Date.now()
        };
        if (status === "succeeded") {
          logger.info("Calculation finished", {
            action: "calc_run_succeeded",
            traceId,
            modelId: payload.modelId || null,
            calculationType: payload.calculationType,
            calcTimeMs
          });
        } else {
          logger.warn("Calculation failed", {
            action: "calc_run_failed",
            traceId,
            modelId: payload.modelId || null,
            calculationType: payload.calculationType,
            errorType,
            errorMessage
          });
        }
        if (notifySuccess) {
          Notify.create({
            type: "positive",
            message: i18n.global.t("Calculation finished"),
            timeout: 2000
          });
        }
      };

      calcWorker.onerror = (err) => {
        const msg = err && err.message ? err.message : "Calculation worker crashed.";
        showErrorMessage("Calculation error", msg);
        finishRun({
          status: "failed",
          errorType: "Worker error",
          errorMessage: msg
        });
      };

      calcWorker.onmessageerror = () => {
        const msg = "Failed to decode calculation worker message.";
        showErrorMessage("Calculation error", msg);
        finishRun({
          status: "failed",
          errorType: "Worker message error",
          errorMessage: msg
        });
      };

      calcWorker.onmessage = async (e) => {
        const uiStore = useUiStore(this.$pinia);
        const calcResultsStore = useCalcResultsStore(this.$pinia);
        const actionsStore = useActionsStore(this.$pinia);
        let done = false;

        try {
          if (typeof e.data == "string") {
            showErrorMessage("Calculation error", e.data);
            uiStore.setCircularNodeIds([]);
            finishRun({
              status: "failed",
              errorType: "Calculation error",
              errorMessage: e.data
            });
          } else if (e.data && typeof e.data === "object" && "errorType" in e.data) {
            const data = e.data;
            const friendly = FRIENDLY_ERRORS[data.errorType];
            let adviceText = friendly ? i18n.global.t(friendly.advice) : "";

            // If evaluation failed on an affected node whose referenced factors are already linked,
            // do not misleadingly advise the user to link factors that are already linked.
            if (
              data.errorType === "Evaluation error" &&
              data.errorData &&
              data.errorData.nodeId &&
              Array.isArray(payload.nodes)
            ) {
              const affectedNode = payload.nodes.find(
                (n) => n.id === data.errorData.nodeId
              );
              if (affectedNode) {
                const formulaText =
                  affectedNode.symbolFormula || affectedNode.sysFormula || "";
                const referencedNodes = payload.nodes.filter(
                  (n) =>
                    n.id !== affectedNode.id &&
                    ((affectedNode.sysFormula &&
                      affectedNode.sysFormula.includes("$" + n.id)) ||
                      (n.symbol &&
                        new RegExp(
                          `(?<![\\$\\p{L}\\p{N}_])${n.symbol.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_])`,
                          "u"
                        ).test(formulaText)))
                );
                const influencers = Array.isArray(affectedNode.influencers)
                  ? affectedNode.influencers
                  : [];
                const allLinked =
                  referencedNodes.length > 0 &&
                  referencedNodes.every((n) => influencers.includes(n.id));
                if (allLinked) {
                  adviceText = i18n.global.t("errEvalAdviceAlreadyLinked");
                }
              }
            }

            showErrorMessage(
              friendly ? i18n.global.t(friendly.title) : data.errorType,
              friendly
                ? `${adviceText}<br/><br/><small>${i18n.global.t("Details")}: ${data.errorMessage || ""}</small>`
                : data.errorMessage,
              true // useHtml
            );
            if (data.errorType == "Circular dependency detected") {
              uiStore.setCircularNodeIds(data.errorData.map((node) => node.id));
            } else {
              uiStore.setCircularNodeIds([]);
              if (data.errorData && data.errorData.nodeId) {
                uiStore.setSelectedNodeId(null);
                uiStore.setSelectedNodeId(data.errorData.nodeId);
              }
            }
            finishRun({
              status: "failed",
              errorType: data.errorType,
              errorMessage: data.errorMessage || ""
            });
          } else if (e.data && typeof e.data === "object" && "resultsType" in e.data) {
            uiStore.setCircularNodeIds([]);
            switch (e.data.resultsType) {
              case "baseline":
                await calcResultsStore.saveBaseline({ ...e.data, modelHash });
                if (payload.calculationType == "baseline") {
                  await calcResultsStore.loadBaseline(payload.modelId);
                  done = true;
                }
                break;
              case "actions":
                await actionsStore.updateActionsResults(e.data);
                if (payload.calculationType == "actions") {
                  if (e.data.actionsResults.length == 1) {
                    await calcResultsStore.loadResultsOfAction(
                      e.data.actionsResults[0].id
                    );
                  }
                  done = true;
                }
                break;
            }

            if (done) {
              finishRun({
                status: "succeeded",
                notifySuccess: true,
                calcTimeMs: e.data.calcTimeMs ?? null
              });
            }
          } else if (e.data && typeof e.data === "object" && "progressValue" in e.data) {
            this.setCalculationProgress(e.data.progressValue);
          } else {
            uiStore.setCircularNodeIds([]);
            showErrorMessage(
              "Error message received from worker. Please see console log.",
              ""
            );
            finishRun({
              status: "failed",
              errorType: "Unexpected worker message",
              errorMessage: String(e.data)
            });
          }
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          showErrorMessage("Calculation error", msg);
          finishRun({
            status: "failed",
            errorType: "Result handling error",
            errorMessage: msg
          });
        }
      };

      try {
        calcWorker.postMessage(
          toPlain({
            firebaseConfig,
            useEmulators,
            calculationType: payload.calculationType,
            orgId: payload.orgId,
            modelId: payload.modelId,
            modelNodes: payload.nodes,
            exchangeRates: payload.exchangeRates,
            simulationParams: payload.simulationParams,
            roleNodes: payload.roleNodes,
            orgCurrency: payload.orgCurrency,
            customVariables,
            customUnitConversions,
            actions: payload.actions ? payload.actions : null,
            activeTension: payload.activeTension || payload.tension || null,
            tension: payload.tension || payload.activeTension || null,
            tensions: payload.tensions || null,
            tensionBaselineOverrides: payload.tensionBaselineOverrides || null,
            currentUserId: firebaseAuth.currentUser?.uid || null
          })
        );
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        showErrorMessage("Calculation error", msg);
        finishRun({
          status: "failed",
          errorType: "Dispatch error",
          errorMessage: msg
        });
      }
    }
  }
});

export default useCalculatorStore;
