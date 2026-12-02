import { defineStore } from "pinia";
import { Notify } from "quasar";
import { firebaseDb, firebaseAuth } from "@/boot/firebase";
import {
  addDoc,
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getCountFromServer,
  limit,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  where,
  writeBatch
} from "firebase/firestore";
import { firestoreAction } from "./firestore-bind";
import { actionMachine } from "@/core/fsm";
import { showErrorMessage } from "@/utils/util-show-error-message";
import { CURRENT_SCHEMA_VERSION } from "@/utils/schemaVersion";
import { i18n } from "@/boot/i18n";
import { measure } from "@/utils/measure";
import { logger } from "@/utils/logger";
import { normalizeIdArray } from "@/models/tension";
import { useUiStore } from "./store-ui";
import { useUiActionStore } from "./store-uiAction";
import { useTensionsStore } from "./store-tensions";

export const DEFAULT_ACTIONS_LIMIT = 50;

export function normalizeActionTensionIds(actionOrIds) {
  if (Array.isArray(actionOrIds)) {
    return normalizeIdArray(actionOrIds);
  }
  if (actionOrIds && typeof actionOrIds === "object") {
    if (Array.isArray(actionOrIds.respondsToTensionIds)) {
      return normalizeIdArray(actionOrIds.respondsToTensionIds);
    }
    if (
      typeof actionOrIds.targetSituationId === "string" &&
      actionOrIds.targetSituationId.trim().length > 0
    ) {
      return [actionOrIds.targetSituationId.trim()];
    }
  }
  return [];
}

export function filterActionsForTension(actions, tensionId) {
  if (!tensionId || !actions) {
    return [];
  }
  const list = Array.isArray(actions) ? actions : Object.values(actions);
  return list
    .filter((action) => action && normalizeActionTensionIds(action).includes(tensionId))
    .map((action) => ({ ...action, id: action.id }));
}

export const useActionsStore = defineStore("actions", {
  state: () => ({
    currentAction: null,
    actions: [],
    matchingActions: [],
    actionsTotalCount: null,
    matchingActionsTotalCount: null,
    actionsLimit: DEFAULT_ACTIONS_LIMIT,
    actionsDownloaded: false,
    search: "",
    sort: "name"
  }),

  getters: {
    actionsList: (state) => {
      if (!state.actions) {
        return [];
      }
      return state.actions.map((action) => ({ ...action, id: action.id }));
    },

    actionsForTension: (state) => (tensionId) => {
      return filterActionsForTension(state.actions, tensionId);
    },

    unlinkedActions: (state) => {
      if (!state.actions) {
        return [];
      }
      const list = Array.isArray(state.actions)
        ? state.actions
        : Object.values(state.actions);
      return list
        .filter((action) => action && normalizeActionTensionIds(action).length === 0)
        .map((action) => ({ ...action, id: action.id }));
    },

    actionsSorted: (state) => {
      const actionsSorted = {};
      const keysOrdered = Object.keys(state.actions);

      keysOrdered.sort((a, b) => {
        const actionAProp = state.actions[a][state.sort].toLowerCase();
        const actionBProp = state.actions[b][state.sort].toLowerCase();
        if (actionAProp > actionBProp) return 1;
        if (actionAProp < actionBProp) return -1;
        return 0;
      });

      keysOrdered.forEach((key) => {
        actionsSorted[key] = state.actions[key];
      });

      return actionsSorted;
    },

    actionsFiltered(state) {
      const actionsSorted = this.actionsSorted;
      const actionsFiltered = {};
      if (state.search) {
        Object.keys(actionsSorted).forEach(function (key) {
          const action = actionsSorted[key];
          const actionNameLowerCase = action.name.toLowerCase();
          const searchLowerCase = state.search.toLowerCase();
          if (actionNameLowerCase.includes(searchLowerCase)) {
            actionsFiltered[key] = action;
          }
        });
        return actionsFiltered;
      }
      return actionsSorted;
    },

    actionsTODO() {
      const actionsFiltered = this.actionsFiltered;
      const actions = {};
      Object.keys(actionsFiltered).forEach(function (key) {
        const action = actionsFiltered[key];
        if (!action.completed) {
          actions[key] = action;
        }
      });
      return actions;
    },

    actionsCompleted() {
      const actionsFiltered = this.actionsFiltered;
      const actions = {};
      Object.keys(actionsFiltered).forEach(function (key) {
        const action = actionsFiltered[key];
        if (action.completed) {
          actions[key] = action;
        }
      });
      return actions;
    },

    blockingRelationships: (state) => {
      const relationships = [];
      state.actions.forEach(function (action) {
        if ("blockerActionIds" in action) {
          action.blockerActionIds.forEach(function (blockerId) {
            relationships.push({
              blockerId,
              blockeeId: action.id
            });
          });
        }
      });
      return relationships;
    },

    blockingRelationshipsOfMatchingActions: (state) => {
      let relationships = [];
      state.matchingActions.forEach(function (action) {
        if ("blockerActionIds" in action) {
          action.blockerActionIds.forEach(function (blockerId) {
            relationships.push({
              blockerId,
              blockeeId: action.id
            });
          });
        }
        if ("blockeeActionIds" in action) {
          action.blockeeActionIds.forEach(function (blockeeId) {
            relationships.push({
              blockerId: action.id,
              blockeeId
            });
          });
        }
        relationships = relationships.reduce(
          (acc, r) =>
            acc.concat(
              acc.find(
                (r1) => r1.blockerId == r.blockerId && r1.blockeeId == r.blockeeId
              )
                ? []
                : [r]
            ),
          []
        );
      });
      return relationships;
    }
  },

  actions: {
    clearActions() {
      this.actions = {};
    },

    setSearch(value) {
      this.search = value;
    },

    setSort(value) {
      this.sort = value;
    },

    setActionsDownloaded(value) {
      this.actionsDownloaded = value;
    },

    setActionsTotalCount(count) {
      this.actionsTotalCount = count;
    },

    setMatchingActionsTotalCount(count) {
      this.matchingActionsTotalCount = count;
    },

    setActionsLimit(limitVal) {
      this.actionsLimit = limitVal;
    },

    bindCurrentAction: firestoreAction(({ bindFirestoreRef }, actionId) => {
      return bindFirestoreRef(
        "currentAction",
        doc(firebaseDb, "actions", actionId),
        {
          wait: false,
          reset: true
        }
      );
    }),

    unbindCurrentAction: firestoreAction(({ unbindFirestoreRef }) => {
      unbindFirestoreRef("currentAction", true);
    }),

    updateAction(originalPayload) {
      const payload = JSON.parse(JSON.stringify(originalPayload));
      // never persist a state the action machine does not define
      const mch = payload.updates.actionMchState;
      if (mch && !actionMachine.isState(mch.value)) {
        showErrorMessage("Error updating action", `Invalid action state: ${mch.value}`);
        return Promise.resolve();
      }
      payload.updates.updateTime = serverTimestamp();
      payload.updates.updatedBy = firebaseAuth.currentUser.uid;
      return setDoc(doc(firebaseDb, "actions", payload.id), payload.updates, {
        merge: true
      })
        .then(function () {
          const keys = Object.keys(payload.updates);
          if (!(keys.includes("completed") && keys.length == 1)) {
            Notify.create(i18n.global.t("toastActionUpdated"));
          }
        })
        .catch(function (error) {
          showErrorMessage("Error updating action", error.message);
        });
    },

    updateActionsResults(data) {
      const actionsResults = data.actionsResults;
      let batch = writeBatch(firebaseDb);
      const actionsRef = collection(firebaseDb, "actions");
      let batchedWrites = 0;
      const storeActions = Array.isArray(this.actions) ? this.actions : [];

      actionsResults.forEach((actionResults, index, fullArray) => {
        const matchedStoreAction = storeActions.find(
          (action) => action.id == actionResults.id
        );
        if (
          matchedStoreAction == undefined ||
          resultsNumbersChangedSignificantly(
            actionResults.effectiveResultsNumbers,
            matchedStoreAction.effectiveResultsNumbers
          )
        ) {
          console.log("action results changed significantly: ", actionResults.id);

          const actionUpdates = {
            ...actionResults.effectiveResultsNumbers,
            effectiveResultsNumbers: actionResults.effectiveResultsNumbers,
            branchAndBlockeesResultsNumbers:
              actionResults.branchAndBlockeesResultsNumbers,
            effectiveChainedCostsAndImpacts:
              actionResults.effectiveChainedCostsAndImpacts,
            effectiveChainedCostsAndImpactsExcludingSelf:
              actionResults.effectiveChainedCostsAndImpactsExcludingSelf
          };
          if (actionResults.inheritedResultsNumbers) {
            actionUpdates.inheritedResultsNumbers =
              actionResults.inheritedResultsNumbers;
          } else {
            actionUpdates.inheritedResultsNumbers = deleteField();
          }

          batch.update(doc(actionsRef, actionResults.id), actionUpdates);
          batchedWrites++;
        }
        if (
          batchedWrites == 500 ||
          (batchedWrites > 0 && index == fullArray.length - 1)
        ) {
          batch
            .commit()
            .then(function () {
              batchedWrites = 0;
              batch = writeBatch(firebaseDb);
              console.log("action results updated");
              Notify.create(i18n.global.t("toastActionResults"));
            })
            .catch(function (error) {
              showErrorMessage("Error updating actions results", error.message);
            });
        }
      });
    },

    deleteAction(actionId) {
      return deleteDoc(doc(firebaseDb, "actions", actionId))
        .then(function () {
          Notify.create(i18n.global.t("toastActionDeleted"));
        })
        .catch(function (error) {
          showErrorMessage("Error removing action", error.message);
        });
    },

    addAction(action, options = {}) {
      const resolvedTensionIds =
        options && Object.prototype.hasOwnProperty.call(options, "respondsToTensionIds")
          ? normalizeIdArray(options.respondsToTensionIds)
          : Object.prototype.hasOwnProperty.call(action, "respondsToTensionIds")
            ? normalizeIdArray(action.respondsToTensionIds)
            : typeof action.targetSituationId === "string" &&
                action.targetSituationId.trim().length > 0
              ? normalizeIdArray([action.targetSituationId])
              : [];
      action.respondsToTensionIds = resolvedTensionIds;
      delete action.targetSituationId;
      action.initiator = firebaseAuth.currentUser.uid;
      action.responsiblePerson = firebaseAuth.currentUser.uid;
      action.accountablePerson = firebaseAuth.currentUser.uid;
      action.createTime = serverTimestamp();
      action.schemaVersion = CURRENT_SCHEMA_VERSION.actions;
      action.createdBy = firebaseAuth.currentUser.uid;
      action.updateTime = serverTimestamp();
      action.updatedBy = firebaseAuth.currentUser.uid;

      const pinia = this.$pinia;
      return addDoc(collection(firebaseDb, "actions"), action)
        .then(function (docRef) {
          Notify.create(i18n.global.t("toastActionAdded"));
          useUiStore(pinia).setSelectedActionId(docRef.id);
          measure("goal_created");
          if (docRef && docRef.id && resolvedTensionIds.length > 0) {
            try {
              const tensionsStore = useTensionsStore(pinia);
              for (const tensionId of resolvedTensionIds) {
                tensionsStore._addRelatedActionIdLocal(tensionId, docRef.id);
              }
            } catch (err) {
              logger.warn("Unable to sync newly created action to tensions store", {
                action: "actions.addAction",
                actionId: docRef.id,
                error: err
              });
            }
          }
          return docRef;
        })
        .catch(function (error) {
          showErrorMessage("Error adding action", error.message);
        });
    },

    duplicateAction(actionOrId, overrides = {}) {
      let source = null;
      if (typeof actionOrId === "string") {
        const list = Array.isArray(this.actions)
          ? this.actions
          : Object.values(this.actions || {});
        source =
          list.find((a) => a && a.id === actionOrId) ||
          (this.currentAction && this.currentAction.id === actionOrId
            ? this.currentAction
            : null);
      } else if (actionOrId && typeof actionOrId === "object") {
        source = actionOrId;
      }

      if (!source) {
        showErrorMessage("Error duplicating action", "Source action not found");
        return Promise.resolve(null);
      }

      const cloned = JSON.parse(JSON.stringify(source));
      const fieldsToStrip = [
        "id",
        "createTime",
        "updateTime",
        "createdBy",
        "updatedBy",
        "effectiveResultsNumbers",
        "branchAndBlockeesResultsNumbers",
        "inheritedResultsNumbers",
        "effectiveChainedCostsAndImpacts",
        "effectiveChainedCostsAndImpactsExcludingSelf",
        "childrenActionIds",
        "parentActionId",
        "blockerActionIds",
        "blockeeActionIds",
        "targetSituationId",
        "runwayBreach",
        "disqualificationTag",
        "disqualificationTags",
        "isDisqualified",
        "rankingStatus",
        "runwayEvaluation",
        "runwayMinCash",
        "runwaySafetyMargin",
        "runwayFloorInModelCurrency"
      ];
      fieldsToStrip.forEach((field) => {
        delete cloned[field];
      });

      const resolvedTensionIds = Object.prototype.hasOwnProperty.call(
        overrides,
        "respondsToTensionIds"
      )
        ? normalizeIdArray(overrides.respondsToTensionIds)
        : normalizeActionTensionIds(source);

      const duplicated = {
        ...cloned,
        ...overrides,
        respondsToTensionIds: resolvedTensionIds
      };

      if (!Object.prototype.hasOwnProperty.call(overrides, "title") && cloned.title) {
        duplicated.title = `${cloned.title} (Copy)`;
      }
      if (!Object.prototype.hasOwnProperty.call(overrides, "name") && cloned.name) {
        duplicated.name = `${cloned.name} (Copy)`;
      }

      return this.addAction(duplicated, {
        respondsToTensionIds: resolvedTensionIds
      });
    },

    bindActions: firestoreAction(async function ({ bindFirestoreRef }, payload) {
      const orgId = typeof payload === "string" ? payload : payload?.orgId;
      const actionsLimit =
        typeof payload === "object" && typeof payload?.limit === "number" && payload.limit > 0
          ? payload.limit
          : DEFAULT_ACTIONS_LIMIT;

      const baseQuery = query(collection(firebaseDb, "actions"), where("orgId", "==", orgId));
      const actionsQuery = query(
        collection(firebaseDb, "actions"),
        where("orgId", "==", orgId),
        limit(actionsLimit)
      );

      try {
        const countSnap = await getCountFromServer(baseQuery);
        this.setActionsTotalCount(countSnap.data().count);
      } catch {
        this.setActionsTotalCount(null);
      }

      return bindFirestoreRef("actions", actionsQuery, {
        reset: true, // reset actions so they don't linger when switching orgs
        wait: false
      });
    }),

    unbindActions: firestoreAction(({ unbindFirestoreRef }) => {
      unbindFirestoreRef("actions", true);
    }),

    bindMatchingActions: firestoreAction(async function ({ bindFirestoreRef }, payload) {
      const filters = [where("orgId", "==", payload.orgId)];
      if (
        Array.isArray(payload.actionStatesToSearch) &&
        payload.actionStatesToSearch.length > 0
      ) {
        filters.push(where("actionMchState.value", "in", payload.actionStatesToSearch));
      }
      if (payload.responsiblePersonToSearch) {
        filters.push(
          where("responsiblePerson", "==", payload.responsiblePersonToSearch)
        );
      }
      if (payload.accountablePersonToSearch) {
        filters.push(
          where("accountablePerson", "==", payload.accountablePersonToSearch)
        );
      }
      if (payload.tensionId) {
        filters.push(
          where("respondsToTensionIds", "array-contains", payload.tensionId)
        );
      }

      const actionsLimit =
        typeof payload.limit === "number" && payload.limit > 0
          ? payload.limit
          : DEFAULT_ACTIONS_LIMIT;

      const baseQuery = query(collection(firebaseDb, "actions"), ...filters);
      const actionsQuery = query(
        collection(firebaseDb, "actions"),
        ...filters,
        limit(actionsLimit)
      );

      try {
        const countSnap = await getCountFromServer(baseQuery);
        this.setMatchingActionsTotalCount(countSnap.data().count);
      } catch {
        this.setMatchingActionsTotalCount(null);
      }

      return bindFirestoreRef("matchingActions", actionsQuery, {
        reset: true, // reset actions so they don't linger when switching orgs
        wait: false
      });
    }),

    unbindMatchingActions: firestoreAction(({ unbindFirestoreRef }) => {
      unbindFirestoreRef("matchingActions", true);
    }),

    addParent(parentId) {
      const childId = useUiActionStore(this.$pinia).uiAction.id;
      return addNestingRelationship(parentId, childId);
    },

    addChild(childId) {
      const parentId = useUiActionStore(this.$pinia).uiAction.id;
      return addNestingRelationship(parentId, childId);
    },

    addBlocker(blockerId) {
      const blockeeId = useUiActionStore(this.$pinia).uiAction.id;
      return addBlockingRelationship(blockerId, blockeeId);
    },

    addBlockee(blockeeId) {
      const blockerId = useUiActionStore(this.$pinia).uiAction.id;
      return addBlockingRelationship(blockerId, blockeeId);
    },

    deleteRelationship(payload) {
      switch (payload.type) {
        case "nesting":
          return deleteNestingRelationship(payload.parent, payload.child);
        case "blocking":
          return deleteBlockingRelationship(payload.blocker, payload.blockee);
        default:
          showErrorMessage(
            "Error deleting relationship",
            `"${payload.type}" not recognized`
          );
      }
    },

    _findActionById(actionId) {
      if (!actionId) return null;
      if (Array.isArray(this.actions)) {
        const hit = this.actions.find((a) => a && a.id === actionId);
        if (hit) return hit;
      } else if (this.actions && typeof this.actions === "object") {
        const hit =
          this.actions[actionId] ||
          Object.values(this.actions).find((a) => a && a.id === actionId);
        if (hit) return hit;
      }
      if (Array.isArray(this.matchingActions)) {
        const hit = this.matchingActions.find((a) => a && a.id === actionId);
        if (hit) return hit;
      }
      if (this.currentAction && this.currentAction.id === actionId) {
        return this.currentAction;
      }
      try {
        const uiAction = useUiActionStore(this.$pinia).uiAction;
        if (uiAction && uiAction.id === actionId) {
          return uiAction;
        }
      } catch {
        // uiAction store not available
      }
      return null;
    },

    _applyActionTensionIdsLocal(actionId, nextIds, options = {}) {
      const normalized = normalizeIdArray(nextIds);
      if (Array.isArray(this.actions)) {
        this.actions = this.actions.map((a) => {
          if (!a || a.id !== actionId) return a;
          const updated = { ...a, respondsToTensionIds: normalized };
          delete updated.targetSituationId;
          return updated;
        });
      } else if (this.actions && typeof this.actions === "object") {
        const updatedMap = { ...this.actions };
        for (const [k, a] of Object.entries(updatedMap)) {
          if (a && a.id === actionId) {
            const updated = { ...a, respondsToTensionIds: normalized };
            delete updated.targetSituationId;
            updatedMap[k] = updated;
          }
        }
        this.actions = updatedMap;
      }
      if (Array.isArray(this.matchingActions)) {
        this.matchingActions = this.matchingActions.map((a) => {
          if (!a || a.id !== actionId) return a;
          const updated = { ...a, respondsToTensionIds: normalized };
          delete updated.targetSituationId;
          return updated;
        });
      }
      if (this.currentAction && this.currentAction.id === actionId) {
        const updated = { ...this.currentAction, respondsToTensionIds: normalized };
        delete updated.targetSituationId;
        this.currentAction = updated;
      }
      try {
        const uiActionStore = useUiActionStore(this.$pinia);
        if (uiActionStore.uiAction && uiActionStore.uiAction.id === actionId) {
          uiActionStore.uiAction.respondsToTensionIds = [...normalized];
          delete uiActionStore.uiAction.targetSituationId;
        }
      } catch {
        // uiAction store not available
      }
      if (options.persist === true) {
        this.updateAction({
          id: actionId,
          updates: { respondsToTensionIds: normalized }
        });
      }
      return normalized;
    },

    _addRespondsToTensionIdLocal(actionId, tensionId, options = {}) {
      if (!actionId || !tensionId) {
        return null;
      }
      const existing = this._findActionById(actionId);
      if (!existing) {
        return null;
      }
      const current = normalizeActionTensionIds(existing);
      const next = current.includes(tensionId) ? current : [...current, tensionId];
      return this._applyActionTensionIdsLocal(actionId, next, options);
    },

    _removeRespondsToTensionIdLocal(actionId, tensionId, options = {}) {
      if (!actionId || !tensionId) {
        return null;
      }
      const existing = this._findActionById(actionId);
      if (!existing) {
        return null;
      }
      const current = normalizeActionTensionIds(existing);
      const next = current.filter((id) => id !== tensionId);
      return this._applyActionTensionIdsLocal(actionId, next, options);
    },

    linkActionToTension(actionId, tensionId, options = {}) {
      if (!actionId || !tensionId) {
        return null;
      }
      const existing = this._findActionById(actionId);
      const current = existing ? normalizeActionTensionIds(existing) : [];
      const next = current.includes(tensionId) ? current : [...current, tensionId];
      if (existing) {
        this._applyActionTensionIdsLocal(actionId, next, options);
      } else if (options.persist === true) {
        this.updateAction({
          id: actionId,
          updates: { respondsToTensionIds: next }
        });
      }
      if (options._skipTensionSync !== true) {
        try {
          useTensionsStore(this.$pinia)._addRelatedActionIdLocal(
            tensionId,
            actionId,
            options
          );
        } catch (err) {
          logger.warn("Unable to sync linked action to tensions store", {
            action: "actions.linkActionToTension",
            actionId,
            tensionId,
            error: err
          });
        }
      }
      return next;
    },

    unlinkActionFromTension(actionId, tensionId, options = {}) {
      if (!actionId || !tensionId) {
        return null;
      }
      const existing = this._findActionById(actionId);
      const current = existing ? normalizeActionTensionIds(existing) : [];
      const next = current.filter((id) => id !== tensionId);
      if (existing) {
        this._applyActionTensionIdsLocal(actionId, next, options);
      } else if (options.persist === true) {
        this.updateAction({
          id: actionId,
          updates: { respondsToTensionIds: next }
        });
      }
      if (options._skipTensionSync !== true) {
        try {
          useTensionsStore(this.$pinia)._removeRelatedActionIdLocal(
            tensionId,
            actionId,
            options
          );
        } catch (err) {
          logger.warn("Unable to sync unlinked action to tensions store", {
            action: "actions.unlinkActionFromTension",
            actionId,
            tensionId,
            error: err
          });
        }
      }
      return next;
    },

    setActionTensions(actionId, tensionIds, options = {}) {
      if (!actionId) {
        return [];
      }
      const nextIds = normalizeIdArray(tensionIds);
      const existing = this._findActionById(actionId);
      if (existing) {
        this._applyActionTensionIdsLocal(actionId, nextIds, options);
      } else if (options.persist === true) {
        this.updateAction({
          id: actionId,
          updates: { respondsToTensionIds: nextIds }
        });
      }
      if (options._skipTensionSync !== true) {
        try {
          useTensionsStore(this.$pinia).syncActionTensions(actionId, nextIds, {
            ...options,
            _skipActionSync: true
          });
        } catch (err) {
          logger.warn("Unable to sync action tensions to tensions store", {
            action: "actions.setActionTensions",
            actionId,
            error: err
          });
        }
      }
      return nextIds;
    }
  }
});

export default useActionsStore;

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
  if (!oldObj || typeof oldObj.actionLeverage == "undefined") return true;

  if (changedSignificantly(newObj, oldObj, "actionLeverage")) return true;
  if (changedSignificantly(newObj, oldObj, "marginalNetTotalBenefitNpv")) {
    return true;
  }
  if (changedSignificantly(newObj, oldObj, "marginalTotalCostNpv")) return true;
  if (Boolean(newObj.runwayBreach) !== Boolean(oldObj.runwayBreach)) return true;
  if ((newObj.disqualificationTag || null) !== (oldObj.disqualificationTag || null)) {
    return true;
  }
  if (changedSignificantly(newObj, oldObj, "runwaySafetyMargin")) return true;
  return false;
}

function relationshipExists(action, targetActionId) {
  if (action.blockerActionIds && action.blockerActionIds.includes(targetActionId)) {
    return true;
  }
  if (action.blockeeActionIds && action.blockeeActionIds.includes(targetActionId)) {
    return true;
  }
  if (action.childrenActionIds && action.childrenActionIds.includes(targetActionId)) {
    return true;
  }
  if (action.parentActionId && action.parentActionId == targetActionId) {
    return true;
  }
  return false;
}

async function addNestingRelationship(parentId, childId) {
  const parentActionRef = doc(firebaseDb, "actions", parentId);
  const childActionRef = doc(firebaseDb, "actions", childId);
  try {
    await runTransaction(firebaseDb, async (t) => {
      const parentActionDoc = await t.get(parentActionRef);
      const childActionDoc = await t.get(childActionRef);
      const parentAction = parentActionDoc.data();
      const childAction = childActionDoc.data();
      if (
        relationshipExists(parentAction, childId) ||
        relationshipExists(childAction, parentId)
      ) {
        throw new Error("A relationship already exists with the target action.");
      }
      if (childAction.parentActionId) {
        console.log("parent exists");
        throw new Error("Parent action already exists.");
      }
      t.update(parentActionRef, {
        childrenActionIds: arrayUnion(childId)
      });
      t.update(childActionRef, {
        parentActionId: parentId
      });
      Notify.create(i18n.global.t("toastRelationshipAdded"));
    });
  } catch (error) {
    console.log("Transaction failure:", error);
    showErrorMessage("Error adding relationship", error.message);
  }
}

async function addBlockingRelationship(blockerId, blockeeId) {
  const blockerActionRef = doc(firebaseDb, "actions", blockerId);
  const blockeeActionRef = doc(firebaseDb, "actions", blockeeId);
  try {
    await runTransaction(firebaseDb, async (t) => {
      const blockerActionDoc = await t.get(blockerActionRef);
      const blockeeActionDoc = await t.get(blockeeActionRef);
      const blockerAction = blockerActionDoc.data();
      const blockeeAction = blockeeActionDoc.data();
      if (
        relationshipExists(blockerAction, blockeeId) ||
        relationshipExists(blockeeAction, blockerId)
      ) {
        throw "A relationship already exists with the target action.";
      }
      t.update(blockerActionRef, {
        blockeeActionIds: arrayUnion(blockeeId)
      });
      t.update(blockeeActionRef, {
        blockerActionIds: arrayUnion(blockerId)
      });
      Notify.create(i18n.global.t("toastRelationshipAdded"));
    });
  } catch (error) {
    console.log("Transaction failure:", error);
    showErrorMessage("Error adding relationship", error.message);
  }
}

async function deleteNestingRelationship(parentId, childId) {
  const parentActionRef = doc(firebaseDb, "actions", parentId);
  const childActionRef = doc(firebaseDb, "actions", childId);
  try {
    await runTransaction(firebaseDb, async (t) => {
      t.update(parentActionRef, {
        childrenActionIds: arrayRemove(childId)
      });
      t.update(childActionRef, {
        parentActionId: deleteField()
      });
      Notify.create(i18n.global.t("toastRelationshipRemoved"));
    });
  } catch (error) {
    console.log("Transaction failure:", error);
    showErrorMessage("Error removing nesting relationship", error.message);
  }
}

async function deleteBlockingRelationship(blockerId, blockeeId) {
  const blockerActionRef = doc(firebaseDb, "actions", blockerId);
  const blockeeActionRef = doc(firebaseDb, "actions", blockeeId);
  try {
    await runTransaction(firebaseDb, async (t) => {
      t.update(blockerActionRef, {
        blockeeActionIds: arrayRemove(blockeeId)
      });
      t.update(blockeeActionRef, {
        blockerActionIds: arrayRemove(blockerId)
      });
      Notify.create(i18n.global.t("toastRelationshipRemoved"));
    });
  } catch (error) {
    console.log("Transaction failure:", error);
    showErrorMessage("Error removing blocking relationship", error.message);
  }
}
