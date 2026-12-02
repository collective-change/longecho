import { describe, it, beforeAll, afterAll } from "vitest";
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds
} from "@firebase/rules-unit-testing";
import fs from "fs";
import path from "path";
import { doc, getDoc, setDoc } from "firebase/firestore";

// todo357: publishing a model must not publish its factor graph. The public flag
// reaches the model record (and the getPublicDossierActions callable) and stops there.
describe("todo357: a public model's nodes and snapshots are not publicly readable (emulator)", { timeout: 60000 }, () => {
  let testEnv;

  beforeAll(async () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), "firestore.rules"), "utf8");
    testEnv = await initializeTestEnvironment({
      projectId: "demo-mipa-public-model",
      firestore: { host: "127.0.0.1", port: 5002, rules }
    });
  }, 60000);

  afterAll(async () => {
    if (testEnv) await testEnv.cleanup();
  }, 30000);

  it("refuses signed-out and unrelated signed-in reads of nodes/snapshots, keeps the record and the editor path open", async () => {
    const modelId = `model-public-${Date.now()}`;

    await testEnv.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, `models/${modelId}`), {
        name: "Public Model",
        isPublic: true,
        owners: { users: ["owner-1"] },
        editors: { users: ["editor-1"] },
        viewers: { users: [], emails: [] }
      });
      await setDoc(doc(adminDb, `models/${modelId}/nodes/node-1`), {
        name: "Cash Reserves",
        symbol: "cash",
        formula: "100"
      });
      await setDoc(doc(adminDb, `models/${modelId}/snapshots/snap-1`), {
        title: "Q4 Baseline",
        nodesCount: 1
      });
    });

    const anonDb = testEnv.unauthenticatedContext().firestore();
    const strangerDb = testEnv.authenticatedContext("stranger-1").firestore();
    const editorDb = testEnv.authenticatedContext("editor-1").firestore();

    // The factor graph and history do not answer to the public flag.
    await assertFails(getDoc(doc(anonDb, `models/${modelId}/nodes/node-1`)));
    await assertFails(getDoc(doc(anonDb, `models/${modelId}/snapshots/snap-1`)));
    await assertFails(getDoc(doc(strangerDb, `models/${modelId}/nodes/node-1`)));
    await assertFails(getDoc(doc(strangerDb, `models/${modelId}/snapshots/snap-1`)));

    // A public record still opens for a signed-out visitor.
    await assertSucceeds(getDoc(doc(anonDb, `models/${modelId}`)));

    // The named path is unchanged.
    await assertSucceeds(getDoc(doc(editorDb, `models/${modelId}/nodes/node-1`)));
    await assertSucceeds(getDoc(doc(editorDb, `models/${modelId}/snapshots/snap-1`)));
  });
});
