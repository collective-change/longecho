import { describe, it, beforeAll, afterAll } from "vitest";
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds
} from "@firebase/rules-unit-testing";
import fs from "fs";
import path from "path";
import { doc, getDoc, setDoc, getDocs, collection } from "firebase/firestore";

// todo358: reader links. Decision-link rows (`shares`) and access requests are
// server-only; holding a share row (or its token) opens no path into `nodes`.
// The model link signs in as the invited address and reads only through
// `viewers.emails`, so removing the address revokes it.
describe("todo358: reader-link rules (emulator)", { timeout: 60000 }, () => {
  let testEnv;

  beforeAll(async () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), "firestore.rules"), "utf8");
    testEnv = await initializeTestEnvironment({
      projectId: "demo-mipa-reader-link",
      firestore: { host: "127.0.0.1", port: 5002, rules }
    });
  }, 60000);

  afterAll(async () => {
    if (testEnv) await testEnv.cleanup();
  }, 30000);

  it("closes shares and accessRequests to every browser, and a share opens no path to nodes", async () => {
    const modelId = `model-share-${Date.now()}`;
    const shareId = "a".repeat(64);

    await testEnv.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, `models/${modelId}`), {
        name: "Shared Model",
        owners: { users: ["owner-1"] },
        editors: { users: ["editor-1"] },
        viewers: { users: [], emails: [] }
      });
      await setDoc(doc(adminDb, `models/${modelId}/nodes/node-1`), {
        name: "Cash Reserves",
        symbol: "cash",
        formula: "100"
      });
      await setDoc(doc(adminDb, `shares/${shareId}`), {
        modelId,
        createdBy: "editor-1",
        expiresAt: null,
        revoked: false
      });
      await setDoc(doc(adminDb, "accessRequests/req-1"), { modelId, status: "pending" });
    });

    const anonDb = testEnv.unauthenticatedContext().firestore();
    const strangerDb = testEnv.authenticatedContext("stranger-1").firestore();
    const editorDb = testEnv.authenticatedContext("editor-1").firestore();

    for (const db of [anonDb, strangerDb, editorDb]) {
      await assertFails(getDoc(doc(db, `shares/${shareId}`)));
      await assertFails(getDocs(collection(db, "shares")));
      await assertFails(setDoc(doc(db, "shares/forged"), { modelId, revoked: false }));
      await assertFails(getDoc(doc(db, "accessRequests/req-1")));
      await assertFails(setDoc(doc(db, "accessRequests/forged"), { modelId }));
    }

    // A live share row does not open the raw graph to anyone outside the model.
    await assertFails(getDoc(doc(anonDb, `models/${modelId}/nodes/node-1`)));
    await assertFails(getDoc(doc(strangerDb, `models/${modelId}/nodes/node-1`)));
    await assertFails(getDocs(collection(anonDb, `models/${modelId}/nodes`)));

    // The editor path is unchanged.
    await assertSucceeds(getDoc(doc(editorDb, `models/${modelId}/nodes/node-1`)));
  });

  it("a model-link session reads the model only while its address is in viewers.emails", async () => {
    const modelId = `model-reader-${Date.now()}`;
    const reader = "recipient@example.org";

    await testEnv.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, `models/${modelId}`), {
        name: "Reader Model",
        owners: { users: ["owner-1"] },
        editors: { users: ["editor-1"] },
        viewers: { users: [], emails: [reader] }
      });
      await setDoc(doc(adminDb, `models/${modelId}/nodes/node-1`), { name: "Factor", formula: "1" });
    });

    // The session minted by redeemModelReaderLink carries the invited address.
    const readerDb = testEnv
      .authenticatedContext("reader-uid", { email: reader, email_verified: true, readerLink: true })
      .firestore();
    const otherDb = testEnv
      .authenticatedContext("other-uid", { email: "someone-else@example.org", email_verified: true })
      .firestore();

    await assertSucceeds(getDoc(doc(readerDb, `models/${modelId}`)));
    await assertSucceeds(getDoc(doc(readerDb, `models/${modelId}/nodes/node-1`)));
    await assertFails(getDoc(doc(otherDb, `models/${modelId}`)));
    await assertFails(getDoc(doc(otherDb, `models/${modelId}/nodes/node-1`)));
    // Read-only: a reader cannot write the graph.
    await assertFails(setDoc(doc(readerDb, `models/${modelId}/nodes/node-2`), { name: "x" }));

    // Removing the address from viewers.emails revokes the session's access.
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(
        doc(context.firestore(), `models/${modelId}`),
        { viewers: { users: [], emails: [] } },
        { merge: true }
      );
    });
    await assertFails(getDoc(doc(readerDb, `models/${modelId}`)));
    await assertFails(getDoc(doc(readerDb, `models/${modelId}/nodes/node-1`)));
  });
});
