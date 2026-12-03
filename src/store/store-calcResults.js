import { defineStore } from "pinia";
import idb from "@/api/idb";

export const useCalcResultsStore = defineStore("calcResults", {
  state: () => ({
    baseline: {},
    resultsOfAction: {},
    _baselineLoadSeq: 0,
    _actionLoadSeq: 0
  }),

  actions: {
    setBaseline(baseline) {
      this.baseline = baseline && typeof baseline === "object" ? baseline : {};
    },

    setResultsOfAction(resultsOfAction) {
      this.resultsOfAction =
        resultsOfAction && typeof resultsOfAction === "object" ? resultsOfAction : {};
    },

    async saveBaseline(baseline) {
      await idb.saveBaseline(baseline);
    },

    async loadBaseline(modelId) {
      const seq = ++this._baselineLoadSeq;
      if (
        this.baseline &&
        this.baseline.modelId &&
        String(this.baseline.modelId) !== String(modelId)
      ) {
        this.baseline = {};
      }
      const result = await idb.getBaseline(modelId);
      if (seq !== this._baselineLoadSeq) return;
      this.setBaseline(result);
    },

    async loadResultsOfAction(actionId) {
      const seq = ++this._actionLoadSeq;
      const result = await idb.getResultsOfAction(actionId);
      if (seq !== this._actionLoadSeq) return;
      this.setResultsOfAction(result);
    },

    clearBaseline() {
      this._baselineLoadSeq++;
      this.baseline = {};
    },

    clearResultsOfAction() {
      this._actionLoadSeq++;
      this.resultsOfAction = {};
    }
  }
});

export default useCalcResultsStore;
