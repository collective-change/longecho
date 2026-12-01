// Calculation web worker (bundled by Vite as an ES module worker).
//
// A thin message router: it receives messages, hands them to the pure
// calculation engine (src/workers/calc/), and wires the engine's ports to
// postMessage, Firebase and IndexedDB.
import { initializeApp } from "firebase/app";
import { getAuth, connectAuthEmulator } from "firebase/auth";
import {
  getFirestore,
  connectFirestoreEmulator,
  collection,
  query,
  where,
  getDocs
} from "firebase/firestore";
import { createCalcEngine } from "./calc/engine";
import { runCalculation } from "./calc/strategies";

let firebaseApp, firebaseAuth, firebaseDb;

const ports = {
  post: message => self.postMessage(message),
  prepareEnvironment(data) {
    if (firebaseApp) return;
    firebaseApp = initializeApp(data.firebaseConfig);
    firebaseAuth = getAuth(firebaseApp);
    firebaseDb = getFirestore(firebaseApp);
    if (data.useEmulators) {
      connectAuthEmulator(firebaseAuth, "http://127.0.0.1:9099", {
        disableWarnings: true
      });
      connectFirestoreEmulator(firebaseDb, "127.0.0.1", 5002);
    }
  },
  async fetchActions(actionIds, orgId) {
    await firebaseAuth.authStateReady();
    const snapshot = await getDocs(
      query(
        collection(firebaseDb, "actions"),
        where("id", "in", actionIds),
        where("orgId", "==", orgId)
      )
    );
    const actions = [];
    snapshot.forEach(doc => actions.push(doc.data()));
    return actions;
  },
  openIdb: (name, version) => indexedDB.open(name, version)
};

const engine = createCalcEngine(ports);

onmessage = function(e) {
  if (!runCalculation(engine, e.data)) {
    console.error(`calculationType "${e.data.calculationType}" not recognized.`);
  }
};