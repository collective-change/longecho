import { toPlain } from "@/utils/util-toPlain";
import {
  MIPA_IDB_NAME,
  MIPA_IDB_VERSION,
  upgradeMipaIdbSchema
} from "@/utils/idbSchema";
import { logger } from "@/utils/logger";

let DB;

export default {
  async getDb() {
    return new Promise((resolve, reject) => {
      if (DB) {
        return resolve(DB);
      }
      let request = window.indexedDB.open(MIPA_IDB_NAME, MIPA_IDB_VERSION);

      request.onerror = e => {
        logger.warn("Error opening IndexedDB", {
          action: "idb.open",
          error: e?.target?.error?.message || "unknown"
        });
        reject("Error");
      };

      request.onsuccess = e => {
        const openedDb = e.target.result;
        DB = openedDb;
        if (openedDb && typeof openedDb === "object") {
          openedDb.onversionchange = () => {
            if (typeof openedDb.close === "function") openedDb.close();
            if (DB === openedDb) DB = null;
          };
        }
        resolve(openedDb);
      };

      request.onupgradeneeded = function(event) {
        logger.debug("Upgrading IndexedDB schema", {
          action: "idb.upgrade",
          oldVersion: event.oldVersion,
          newVersion: MIPA_IDB_VERSION
        });
        let db = event.target.result;

        db.onerror = function(errorEvent) {
          logger.error("Error loading database", {
            action: "idb.dbError",
            error: errorEvent?.target?.error?.message || "unknown"
          });
        };

        upgradeMipaIdbSchema(db);
      };
    });
  },
  async deleteResultsOfActions(resultsOfActions) {
    let db = await this.getDb();

    return new Promise(resolve => {
      let trans = db.transaction(["resultsOfActions"], "readwrite");
      trans.oncomplete = () => {
        resolve();
      };

      let store = trans.objectStore("resultsOfActions");
      store.delete(resultsOfActions.id);
    });
  },
  async getResultsOfActions() {
    let db = await this.getDb();

    return new Promise(resolve => {
      let trans = db.transaction(["resultsOfActions"], "readonly");
      trans.oncomplete = () => {
        resolve(resultsOfActions);
      };

      let store = trans.objectStore("resultsOfActions");
      let resultsOfActions = [];

      store.openCursor().onsuccess = e => {
        let cursor = e.target.result;
        if (cursor) {
          resultsOfActions.push(cursor.value);
          cursor.continue();
        }
      };
    });
  },

  async getBaseline(key) {
    let db = await this.getDb();

    return new Promise(resolve => {
      let trans = db.transaction(["baselines"], "readonly");
      trans.oncomplete = () => {
        resolve(baseline);
      };

      let store = trans.objectStore("baselines");
      let baseline = {};

      store.get(key).onsuccess = e => {
        baseline = e.target.result;
      };
    });
  },

  async getResultsOfAction(key) {
    let db = await this.getDb();

    return new Promise(resolve => {
      let trans = db.transaction(["resultsOfActions"], "readonly");
      trans.oncomplete = () => {
        resolve(resultsOfAction);
      };

      let store = trans.objectStore("resultsOfActions");
      let resultsOfAction = {};

      let entry = store.get(key);
      entry.onsuccess = e => {
        resultsOfAction = e.target.result;
      };
      entry.onerror = e => {
        resultsOfAction = null;
      };
    });
  },

  async saveBaseline(baseline) {
    //console.log("saveBaseline");
    let db = await this.getDb();

    return new Promise(resolve => {
      let trans = db.transaction(["baselines"], "readwrite");
      trans.oncomplete = () => {
        resolve();
      };

      let store = trans.objectStore("baselines");
      store.put(toPlain(baseline), baseline.modelId);
    });
  },

  async saveResultsOfActions(resultsOfActions) {
    let db = await this.getDb();

    return new Promise(resolve => {
      let trans = db.transaction(["resultsOfActions"], "readwrite");
      trans.oncomplete = () => {
        resolve();
      };

      let store = trans.objectStore("resultsOfActions");
      store.put(toPlain(resultsOfActions));
    });
  },

  async saveDependencyGraphDisplay(saveFile) {
    let db = await this.getDb();

    return new Promise(resolve => {
      let trans = db.transaction(["dependencyGraphDisplay"], "readwrite");
      trans.oncomplete = () => {
        resolve();
      };
      let store = trans.objectStore("dependencyGraphDisplay");
      store.put(toPlain(saveFile));
    });
  },

  async getDependencyGraphDisplay(key) {
    let db = await this.getDb();

    return new Promise(resolve => {
      let trans = db.transaction(["dependencyGraphDisplay"], "readonly");
      trans.oncomplete = () => {
        resolve(saveFile);
      };

      let store = trans.objectStore("dependencyGraphDisplay");
      let saveFile = {};

      store.get(key).onsuccess = e => {
        saveFile = e.target.result;
      };
    });
  },

  async setSaveResultsOnDeviceForAction(actionId, val) {
    let db = await this.getDb();

    return new Promise(resolve => {
      let trans = db.transaction(["adHocDocs"], "readwrite");
      trans.oncomplete = () => {
        resolve();
      };

      let store = trans.objectStore("adHocDocs");
      let actionIds = [];

      store.get("SaveResultsOnDeviceForActions").onsuccess = e => {
        actionIds = e.target.result;
        if (val === true) {
          // add actionId to array
          if (actionIds == undefined)
            store.put([actionId], "SaveResultsOnDeviceForActions");
          else if (!actionIds.includes(actionId)) {
            store.put(
              [...actionIds, actionId],
              "SaveResultsOnDeviceForActions"
            );
          }
        } else {
          //val is false, remove actionId from array
          store.put(
            actionIds.filter(id => id != actionId),
            "SaveResultsOnDeviceForActions"
          );
        }
      };
    });
  },

  async getSaveResultsOnDeviceForAction(actionId) {
    let db = await this.getDb();

    return new Promise(resolve => {
      let trans = db.transaction(["adHocDocs"], "readonly");
      trans.oncomplete = () => {
        if (actionIds != undefined) {
          resolve(actionIds.includes(actionId));
        } else {
          resolve(false);
        }
      };

      let store = trans.objectStore("adHocDocs");
      let actionIds = [];

      store.get("SaveResultsOnDeviceForActions").onsuccess = e => {
        actionIds = e.target.result;
      };
    });
  }
};
