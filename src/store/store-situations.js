import { defineStore } from "pinia";
import {
  situationMachine,
  deriveSituationState,
  nextSituationState
} from "@/core/fsm/machines/situation";
import {
  createSituation,
  createSituationRevision,
  validateBaselineValues
} from "@/models/situation";
import { logger } from "@/utils/logger";
import { firestoreAction } from "./firestore-bind";
import { useUiStore } from "./store-ui";

export const DEFAULT_SITUATIONS_LIMIT = 50;

function normalizeSituationsMap(input) {
  const map = {};
  if (!input) {
    return map;
  }
  if (Array.isArray(input)) {
    for (const item of input) {
      if (item && item.id) {
        map[item.id] = { ...item, id: item.id };
      }
    }
    return map;
  }
  if (typeof input === "object") {
    for (const [key, item] of Object.entries(input)) {
      if (item && typeof item === "object") {
        const id = item.id || key;
        map[id] = { ...item, id };
      }
    }
  }
  return map;
}

function getAllSituationsMap(state) {
  const merged = {};
  if (Array.isArray(state.boundSituations)) {
    for (const item of state.boundSituations) {
      if (item && item.id) {
        merged[item.id] = { ...item, id: item.id };
      }
    }
  }
  const localMap = normalizeSituationsMap(state.situations);
  for (const [id, item] of Object.entries(localMap)) {
    merged[id] = item;
  }
  return merged;
}

export const useSituationsStore = defineStore("situations", {
  state: () => ({
    situations: {},
    boundSituations: [],
    activeSituationId: null,
    situationsLimit: DEFAULT_SITUATIONS_LIMIT
  }),

  getters: {
    situationsList: (state) => {
      return Object.values(getAllSituationsMap(state));
    },

    currentSituation: (state) => {
      if (!state.activeSituationId) {
        return null;
      }
      const map = getAllSituationsMap(state);
      return map[state.activeSituationId] || null;
    },

    situationById: (state) => (id) => {
      if (!id) {
        return null;
      }
      const map = getAllSituationsMap(state);
      return map[id] || null;
    },

    situationsForModel: (state) => (modelId) => {
      if (!modelId) {
        return [];
      }
      return Object.values(getAllSituationsMap(state)).filter(
        (situation) => situation && situation.modelId === modelId
      );
    }
  },

  actions: {
    setSituations(situations) {
      this.situations = normalizeSituationsMap(situations);
    },

    setActiveSituationId(situationId) {
      this.activeSituationId = situationId ?? null;
      try {
        useUiStore(this.$pinia).setSelectedSituationId(this.activeSituationId);
      } catch (err) {
        logger.warn("Unable to sync selectedSituationId to ui store", {
          action: "situations.setActiveSituationId",
          error: err
        });
      }
    },

    addSituation(situationInput, options = {}) {
      const situation = createSituation(situationInput);
      this.situations = {
        ...normalizeSituationsMap(this.situations),
        [situation.id]: situation
      };

      if (options.activate === true) {
        this.setActiveSituationId(situation.id);
      }

      if (options.persist === true) {
        this._persistSituation(situation);
      }

      return situation;
    },

    updateSituation(idOrPayload, maybeUpdates, options = {}) {
      let id;
      let updates;
      let resolvedOptions = options;

      if (typeof idOrPayload === "string") {
        id = idOrPayload;
        updates = maybeUpdates || {};
      } else if (idOrPayload && typeof idOrPayload === "object") {
        id = idOrPayload.id;
        updates = idOrPayload.updates || {};
        resolvedOptions = maybeUpdates || {};
      }

      if (!id) {
        return null;
      }

      const map = getAllSituationsMap(this.$state);
      const existing = map[id];
      if (!existing) {
        logger.warn("Attempted to update unknown situation", {
          action: "situations.updateSituation",
          situationId: id
        });
        return null;
      }

      if (
        Object.prototype.hasOwnProperty.call(updates, "status") &&
        !situationMachine.isState(updates.status)
      ) {
        logger.warn("Rejected invalid situation status update", {
          action: "situations.updateSituation",
          situationId: id,
          status: updates.status
        });
        return null;
      }

      if (Object.prototype.hasOwnProperty.call(updates, "baselineValues")) {
        const check = validateBaselineValues(updates.baselineValues);
        if (!check.valid) {
          logger.warn("Rejected invalid situation baselineValues update", {
            action: "situations.updateSituation",
            situationId: id,
            errors: check.errors
          });
          return null;
        }
      }

      const updated = {
        ...existing,
        ...updates,
        id: existing.id,
        baselineValues: Object.prototype.hasOwnProperty.call(updates, "baselineValues")
          ? { ...updates.baselineValues }
          : existing.baselineValues,
        context: Object.prototype.hasOwnProperty.call(updates, "context")
          ? { ...updates.context }
          : existing.context,
        updatedAt: Date.now()
      };

      this.situations = {
        ...normalizeSituationsMap(this.situations),
        [id]: updated
      };

      if (resolvedOptions.persist === true) {
        this._persistSituation(updated);
      }

      return updated;
    },

    transitionSituation(id, event, options = {}) {
      const existing = this.situationById(id);
      if (!existing) {
        return null;
      }
      const currentState = deriveSituationState(existing);
      const nextState = nextSituationState(currentState, event);
      if (!nextState) {
        logger.warn("Rejected illegal situation FSM transition", {
          action: "situations.transitionSituation",
          situationId: id,
          from: currentState,
          event
        });
        return null;
      }

      const now = Date.now();
      const timestampField =
        event === "ACTIVATE"
          ? { activatedAt: now }
          : event === "ARCHIVE"
            ? { archivedAt: now }
            : event === "REOPEN"
              ? { reopenedAt: now }
              : {};

      return this.updateSituation(
        id,
        {
          status: nextState,
          ...timestampField
        },
        options
      );
    },

    removeSituation(id, options = {}) {
      if (!id) {
        return false;
      }
      const map = normalizeSituationsMap(this.situations);
      const existed = Object.prototype.hasOwnProperty.call(map, id);
      if (existed) {
        delete map[id];
        this.situations = map;
      }
      if (this.activeSituationId === id) {
        this.setActiveSituationId(null);
      }
      if (options.persist === true) {
        this._deletePersistedSituation(id);
      }
      return existed;
    },

    addRevision(situationIdOrPayload, maybeMeta, options = {}) {
      let situationId;
      let meta;
      let resolvedOptions = options;

      if (typeof situationIdOrPayload === "string") {
        situationId = situationIdOrPayload;
        meta = maybeMeta || {};
      } else if (situationIdOrPayload && typeof situationIdOrPayload === "object") {
        situationId = situationIdOrPayload.situationId || situationIdOrPayload.id;
        meta = situationIdOrPayload;
        resolvedOptions = maybeMeta || {};
      }

      const existing = this.situationById(situationId);
      if (!existing) {
        logger.warn("Attempted to add revision to unknown situation", {
          action: "situations.addRevision",
          situationId
        });
        return null;
      }

      const revision = createSituationRevision(existing, {
        milestoneName: meta.milestoneName,
        note: meta.note,
        timestamp: meta.timestamp
      });

      const existingRevisions = Array.isArray(existing.revisions)
        ? existing.revisions
        : [];
      const nextRevisions = [...existingRevisions, revision];

      this.updateSituation(
        existing.id,
        {
          revisions: nextRevisions
        },
        resolvedOptions
      );

      return revision;
    },

    bindSituations: firestoreAction(async function ({ bindFirestoreRef }, payload) {
      const orgId = typeof payload === "string" ? payload : payload?.orgId;
      const modelId = typeof payload === "object" ? payload?.modelId : null;
      const situationsLimit =
        typeof payload === "object" && typeof payload?.limit === "number" && payload.limit > 0
          ? payload.limit
          : DEFAULT_SITUATIONS_LIMIT;

      const [{ firebaseDb }, { collection, query, where, limit }] = await Promise.all([
        import("@/boot/firebase"),
        import("firebase/firestore")
      ]);

      const filters = [where("orgId", "==", orgId)];
      if (modelId) {
        filters.push(where("modelId", "==", modelId));
      }

      const situationsQuery = query(
        collection(firebaseDb, "situations"),
        ...filters,
        limit(situationsLimit)
      );

      const docs = await bindFirestoreRef("boundSituations", situationsQuery, {
        reset: true,
        wait: false
      });

      if (Array.isArray(docs)) {
        this.setSituations(docs);
      }

      return docs;
    }),

    unbindSituations: firestoreAction(({ unbindFirestoreRef }) => {
      unbindFirestoreRef("boundSituations", true);
    }),

    async _persistSituation(situation) {
      try {
        const [{ firebaseDb }, { doc, setDoc }] = await Promise.all([
          import("@/boot/firebase"),
          import("firebase/firestore")
        ]);
        await setDoc(doc(firebaseDb, "situations", situation.id), situation, {
          merge: true
        });
      } catch (err) {
        logger.error("Failed to persist situation", {
          action: "situations._persistSituation",
          situationId: situation.id,
          error: err
        });
      }
    },

    async _deletePersistedSituation(situationId) {
      try {
        const [{ firebaseDb }, { doc, deleteDoc }] = await Promise.all([
          import("@/boot/firebase"),
          import("firebase/firestore")
        ]);
        await deleteDoc(doc(firebaseDb, "situations", situationId));
      } catch (err) {
        logger.error("Failed to delete persisted situation", {
          action: "situations._deletePersistedSituation",
          situationId,
          error: err
        });
      }
    }
  }
});

export default useSituationsStore;
