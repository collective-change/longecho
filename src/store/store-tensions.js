import { defineStore } from "pinia";
import {
  tensionMachine,
  deriveTensionState,
  nextTensionState
} from "@/core/fsm/machines/tension";
import {
  createTension,
  createTensionRevision,
  adaptLegacySituationToTension,
  normalizeIdArray,
  validateBaselineOverrides
} from "@/models/tension";
import { logger } from "@/utils/logger";
import { firestoreAction } from "./firestore-bind";
import { useUiStore } from "./store-ui";
import { useActionsStore } from "./store-actions";

export const DEFAULT_TENSIONS_LIMIT = 50;

function normalizeTensionRecord(item, fallbackId) {
  if (!item || typeof item !== "object") {
    return null;
  }
  const id = item.id || fallbackId;
  if (!id) {
    return null;
  }
  const isLegacy =
    (Object.prototype.hasOwnProperty.call(item, "name") &&
      !Object.prototype.hasOwnProperty.call(item, "title")) ||
    (Object.prototype.hasOwnProperty.call(item, "baselineValues") &&
      !Object.prototype.hasOwnProperty.call(item, "baselineOverrides"));

  if (isLegacy) {
    return adaptLegacySituationToTension({ ...item, id });
  }
  return {
    ...item,
    id,
    relatedActionIds: normalizeIdArray(item.relatedActionIds)
  };
}

function normalizeTensionsMap(input) {
  const map = {};
  if (!input) {
    return map;
  }
  if (Array.isArray(input)) {
    for (const item of input) {
      const normalized = normalizeTensionRecord(item);
      if (normalized && normalized.id) {
        map[normalized.id] = normalized;
      }
    }
    return map;
  }
  if (typeof input === "object") {
    for (const [key, item] of Object.entries(input)) {
      const normalized = normalizeTensionRecord(item, key);
      if (normalized && normalized.id) {
        map[normalized.id] = normalized;
      }
    }
  }
  return map;
}

function getAllTensionsMap(state) {
  const merged = {};
  if (Array.isArray(state.boundTensions)) {
    for (const item of state.boundTensions) {
      const normalized = normalizeTensionRecord(item);
      if (normalized && normalized.id) {
        merged[normalized.id] = normalized;
      }
    }
  }
  const localMap = normalizeTensionsMap(state.tensions);
  for (const [id, item] of Object.entries(localMap)) {
    merged[id] = item;
  }
  return merged;
}

export const useTensionsStore = defineStore("tensions", {
  state: () => ({
    tensions: {},
    boundTensions: [],
    activeTensionId: null,
    tensionsLimit: DEFAULT_TENSIONS_LIMIT
  }),

  getters: {
    tensionsList: (state) => {
      return Object.values(getAllTensionsMap(state));
    },

    currentTension: (state) => {
      if (!state.activeTensionId) {
        return null;
      }
      const map = getAllTensionsMap(state);
      return map[state.activeTensionId] || null;
    },

    tensionById: (state) => (id) => {
      if (!id) {
        return null;
      }
      const map = getAllTensionsMap(state);
      return map[id] || null;
    },

    tensionsForModel: (state) => (modelId) => {
      if (!modelId) {
        return [];
      }
      return Object.values(getAllTensionsMap(state)).filter(
        (tension) => tension && tension.modelId === modelId
      );
    },

    tensionsForAction: (state) => (actionId) => {
      if (!actionId) {
        return [];
      }
      return Object.values(getAllTensionsMap(state)).filter(
        (tension) =>
          tension &&
          Array.isArray(tension.relatedActionIds) &&
          tension.relatedActionIds.includes(actionId)
      );
    },

    activeTensions: (state) => {
      return Object.values(getAllTensionsMap(state)).filter(
        (tension) => tension && deriveTensionState(tension) === "active"
      );
    }
  },

  actions: {
    setTensions(tensions) {
      this.tensions = normalizeTensionsMap(tensions);
    },

    setActiveTensionId(tensionId) {
      this.activeTensionId = tensionId ?? null;
      try {
        useUiStore(this.$pinia).setSelectedTensionId(this.activeTensionId);
      } catch (err) {
        logger.warn("Unable to sync selectedTensionId to ui store", {
          action: "tensions.setActiveTensionId",
          error: err
        });
      }
    },

    addTension(tensionInput, options = {}) {
      const tension = createTension(tensionInput);
      this.tensions = {
        ...normalizeTensionsMap(this.tensions),
        [tension.id]: tension
      };

      if (options.activate === true) {
        this.setActiveTensionId(tension.id);
      }

      if (tension.relatedActionIds.length > 0 && options._skipActionSync !== true) {
        try {
          const actionsStore = useActionsStore(this.$pinia);
          for (const actionId of tension.relatedActionIds) {
            actionsStore._addRespondsToTensionIdLocal(actionId, tension.id, {
              persist: options.persist === true
            });
          }
        } catch (err) {
          logger.warn("Unable to sync initial relatedActionIds to actions store", {
            action: "tensions.addTension",
            tensionId: tension.id,
            error: err
          });
        }
      }

      if (options.persist === true) {
        this._persistTension(tension);
      }

      return tension;
    },

    updateTension(idOrPayload, maybeUpdates, options = {}) {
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

      const map = getAllTensionsMap(this.$state);
      const existing = map[id];
      if (!existing) {
        logger.warn("Attempted to update unknown tension", {
          action: "tensions.updateTension",
          tensionId: id
        });
        return null;
      }

      if (
        Object.prototype.hasOwnProperty.call(updates, "status") &&
        !tensionMachine.isState(updates.status)
      ) {
        logger.warn("Rejected invalid tension status update", {
          action: "tensions.updateTension",
          tensionId: id,
          status: updates.status
        });
        return null;
      }

      if (Object.prototype.hasOwnProperty.call(updates, "baselineOverrides")) {
        const check = validateBaselineOverrides(updates.baselineOverrides);
        if (!check.valid) {
          logger.warn("Rejected invalid tension baselineOverrides update", {
            action: "tensions.updateTension",
            tensionId: id,
            errors: check.errors
          });
          return null;
        }
      }

      if (
        Object.prototype.hasOwnProperty.call(updates, "relatedActionIds") &&
        !Array.isArray(updates.relatedActionIds)
      ) {
        logger.warn("Rejected non-array tension relatedActionIds update", {
          action: "tensions.updateTension",
          tensionId: id
        });
        return null;
      }

      const updated = {
        ...existing,
        ...updates,
        id: existing.id,
        baselineOverrides: Object.prototype.hasOwnProperty.call(updates, "baselineOverrides")
          ? { ...updates.baselineOverrides }
          : existing.baselineOverrides,
        relatedActionIds: Object.prototype.hasOwnProperty.call(updates, "relatedActionIds")
          ? normalizeIdArray(updates.relatedActionIds)
          : normalizeIdArray(existing.relatedActionIds),
        context: Object.prototype.hasOwnProperty.call(updates, "context")
          ? { ...updates.context }
          : existing.context,
        updatedAt: Date.now()
      };

      this.tensions = {
        ...normalizeTensionsMap(this.tensions),
        [id]: updated
      };

      if (resolvedOptions.persist === true) {
        this._persistTension(updated);
      }

      return updated;
    },

    transitionTension(id, event, options = {}) {
      const existing = this.tensionById(id);
      if (!existing) {
        return null;
      }
      const currentState = deriveTensionState(existing);
      const nextState = nextTensionState(currentState, event);
      if (!nextState) {
        logger.warn("Rejected illegal tension FSM transition", {
          action: "tensions.transitionTension",
          tensionId: id,
          from: currentState,
          event
        });
        return null;
      }

      const now = Date.now();
      const timestampField =
        event === "ACTIVATE"
          ? { activatedAt: now }
          : event === "RESOLVE"
            ? { resolvedAt: now }
            : event === "ARCHIVE"
              ? { archivedAt: now }
              : event === "REOPEN"
                ? { reopenedAt: now }
                : {};

      return this.updateTension(
        id,
        {
          status: nextState,
          ...timestampField
        },
        options
      );
    },

    removeTension(id, options = {}) {
      if (!id) {
        return false;
      }
      const map = normalizeTensionsMap(this.tensions);
      const existed = Object.prototype.hasOwnProperty.call(map, id);
      const existing = map[id] || this.tensionById(id);
      if (existed) {
        delete map[id];
        this.tensions = map;
      }
      if (this.activeTensionId === id) {
        this.setActiveTensionId(null);
      }

      // Clean up dangling references from any loaded actions without deleting those actions.
      if (options._skipActionSync !== true) {
        try {
          const actionsStore = useActionsStore(this.$pinia);
          const candidateIds = new Set(existing?.relatedActionIds || []);
          const allLoaded = [
            ...(Array.isArray(actionsStore.actions)
              ? actionsStore.actions
              : Object.values(actionsStore.actions || {})),
            ...(Array.isArray(actionsStore.matchingActions)
              ? actionsStore.matchingActions
              : [])
          ];
          for (const act of allLoaded) {
            if (
              act &&
              act.id &&
              ((Array.isArray(act.respondsToTensionIds) &&
                act.respondsToTensionIds.includes(id)) ||
                act.targetSituationId === id)
            ) {
              candidateIds.add(act.id);
            }
          }
          for (const actionId of candidateIds) {
            actionsStore._removeRespondsToTensionIdLocal(actionId, id, {
              persist: options.persist === true
            });
          }
        } catch (err) {
          logger.warn("Unable to unlink removed tension from actions store", {
            action: "tensions.removeTension",
            tensionId: id,
            error: err
          });
        }
      }

      if (options.persist === true) {
        this._deletePersistedTension(id);
      }
      return existed;
    },

    _addRelatedActionIdLocal(tensionId, actionId, options = {}) {
      if (!tensionId || !actionId) {
        return null;
      }
      const existing = this.tensionById(tensionId);
      if (!existing) {
        return null;
      }
      const current = normalizeIdArray(existing.relatedActionIds);
      if (current.includes(actionId)) {
        return existing;
      }
      return this.updateTension(
        tensionId,
        { relatedActionIds: [...current, actionId] },
        options
      );
    },

    _removeRelatedActionIdLocal(tensionId, actionId, options = {}) {
      if (!tensionId || !actionId) {
        return null;
      }
      const existing = this.tensionById(tensionId);
      if (!existing) {
        return null;
      }
      const current = normalizeIdArray(existing.relatedActionIds);
      if (!current.includes(actionId)) {
        return existing;
      }
      return this.updateTension(
        tensionId,
        { relatedActionIds: current.filter((id) => id !== actionId) },
        options
      );
    },

    linkActionToTension(tensionId, actionId, options = {}) {
      if (!tensionId || !actionId) {
        return null;
      }
      const updated = this._addRelatedActionIdLocal(tensionId, actionId, options);
      if (!updated) {
        return null;
      }
      if (options._skipActionSync !== true) {
        try {
          useActionsStore(this.$pinia)._addRespondsToTensionIdLocal(
            actionId,
            tensionId,
            options
          );
        } catch (err) {
          logger.warn("Unable to sync linked tension to actions store", {
            action: "tensions.linkActionToTension",
            tensionId,
            actionId,
            error: err
          });
        }
      }
      return updated;
    },

    unlinkActionFromTension(tensionId, actionId, options = {}) {
      if (!tensionId || !actionId) {
        return null;
      }
      const updated = this._removeRelatedActionIdLocal(tensionId, actionId, options);
      if (!updated) {
        return null;
      }
      if (options._skipActionSync !== true) {
        try {
          useActionsStore(this.$pinia)._removeRespondsToTensionIdLocal(
            actionId,
            tensionId,
            options
          );
        } catch (err) {
          logger.warn("Unable to sync unlinked tension to actions store", {
            action: "tensions.unlinkActionFromTension",
            tensionId,
            actionId,
            error: err
          });
        }
      }
      return updated;
    },

    syncActionTensions(actionId, tensionIds, options = {}) {
      if (!actionId) {
        return [];
      }
      const desiredList = normalizeIdArray(tensionIds);
      const desired = new Set(desiredList);
      const allTensions = Object.values(getAllTensionsMap(this.$state));

      for (const tension of allTensions) {
        if (!tension || !tension.id) continue;
        const currentIds = normalizeIdArray(tension.relatedActionIds);
        const hasAction = currentIds.includes(actionId);
        if (desired.has(tension.id) && !hasAction) {
          this._addRelatedActionIdLocal(tension.id, actionId, options);
        } else if (!desired.has(tension.id) && hasAction) {
          this._removeRelatedActionIdLocal(tension.id, actionId, options);
        }
      }

      if (options._skipActionSync !== true) {
        try {
          useActionsStore(this.$pinia).setActionTensions(actionId, desiredList, {
            ...options,
            _skipTensionSync: true
          });
        } catch (err) {
          logger.warn("Unable to sync action tensions to actions store", {
            action: "tensions.syncActionTensions",
            actionId,
            error: err
          });
        }
      }

      return desiredList;
    },

    addRevision(tensionIdOrPayload, maybeMeta, options = {}) {
      let tensionId;
      let meta;
      let resolvedOptions = options;

      if (typeof tensionIdOrPayload === "string") {
        tensionId = tensionIdOrPayload;
        meta = maybeMeta || {};
      } else if (tensionIdOrPayload && typeof tensionIdOrPayload === "object") {
        tensionId = tensionIdOrPayload.tensionId || tensionIdOrPayload.id;
        meta = tensionIdOrPayload;
        resolvedOptions = maybeMeta || {};
      }

      const existing = this.tensionById(tensionId);
      if (!existing) {
        logger.warn("Attempted to add revision to unknown tension", {
          action: "tensions.addRevision",
          tensionId
        });
        return null;
      }

      const revision = createTensionRevision(existing, {
        milestoneName: meta.milestoneName,
        note: meta.note,
        timestamp: meta.timestamp
      });

      const existingRevisions = Array.isArray(existing.revisions)
        ? existing.revisions
        : [];
      const nextRevisions = [...existingRevisions, revision];

      this.updateTension(
        existing.id,
        {
          revisions: nextRevisions
        },
        resolvedOptions
      );

      return revision;
    },

    bindTensions: firestoreAction(async function ({ bindFirestoreRef }, payload) {
      const orgId = typeof payload === "string" ? payload : payload?.orgId;
      const modelId = typeof payload === "object" ? payload?.modelId : null;
      const tensionsLimit =
        typeof payload === "object" && typeof payload?.limit === "number" && payload.limit > 0
          ? payload.limit
          : DEFAULT_TENSIONS_LIMIT;

      const [{ firebaseDb }, { collection, query, where, limit }] = await Promise.all([
        import("@/boot/firebase"),
        import("firebase/firestore")
      ]);

      const filters = [where("orgId", "==", orgId)];
      if (modelId) {
        filters.push(where("modelId", "==", modelId));
      }

      const tensionsQuery = query(
        collection(firebaseDb, "tensions"),
        ...filters,
        limit(tensionsLimit)
      );

      const docs = await bindFirestoreRef("boundTensions", tensionsQuery, {
        reset: true,
        wait: false
      });

      if (Array.isArray(docs) && docs.length > 0) {
        this.setTensions(docs);
      }

      return docs;
    }),

    unbindTensions: firestoreAction(({ unbindFirestoreRef }) => {
      unbindFirestoreRef("boundTensions", true);
    }),

    async _persistTension(tension) {
      try {
        const [{ firebaseDb }, { doc, setDoc }] = await Promise.all([
          import("@/boot/firebase"),
          import("firebase/firestore")
        ]);
        await setDoc(doc(firebaseDb, "tensions", tension.id), tension, {
          merge: true
        });
      } catch (err) {
        logger.error("Failed to persist tension", {
          action: "tensions._persistTension",
          tensionId: tension.id,
          error: err
        });
      }
    },

    async _deletePersistedTension(tensionId) {
      try {
        const [{ firebaseDb }, { doc, deleteDoc }] = await Promise.all([
          import("@/boot/firebase"),
          import("firebase/firestore")
        ]);
        await deleteDoc(doc(firebaseDb, "tensions", tensionId));
      } catch (err) {
        logger.error("Failed to delete persisted tension", {
          action: "tensions._deletePersistedTension",
          tensionId,
          error: err
        });
      }
    }
  }
});

export default useTensionsStore;
