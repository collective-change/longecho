import fs from "node:fs";
import path from "node:path";
import { initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, setDoc } from "firebase/firestore";
import { resolveSeedCredentials, buildE2eSeedPlan } from "./e2eSeedPlan.mjs";

const PROJECT_ID = "demo-mipa";
const AUTH_EMULATOR = "http://127.0.0.1:9099";

async function clearAuthAccounts() {
  const clearRes = await fetch(`${AUTH_EMULATOR}/emulator/v1/projects/${PROJECT_ID}/accounts`, {
    method: "DELETE"
  });
  if (!clearRes.ok) {
    throw new Error(`Failed to clear Auth emulator accounts: ${clearRes.status} ${clearRes.statusText}`);
  }
}

async function createAuthUser(email, password) {
  const signUpRes = await fetch(
    `${AUTH_EMULATOR}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-api-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        password,
        returnSecureToken: true
      })
    }
  );
  if (!signUpRes.ok) {
    const errText = await signUpRes.text();
    throw new Error(`Failed to create emulator E2E user (${email}): ${signUpRes.status} ${errText}`);
  }
  const data = await signUpRes.json();
  if (!data.localId) {
    throw new Error(`Auth emulator did not return localId for E2E user (${email})`);
  }
  return data.localId;
}

async function main() {
  const credentials = resolveSeedCredentials(process.env);

  await clearAuthAccounts();
  const viewerUid = await createAuthUser(credentials.viewer.email, credentials.viewer.password);
  const cfoUid = await createAuthUser(credentials.cfo.email, credentials.cfo.password);
  const funderUid = await createAuthUser(credentials.funder.email, credentials.funder.password);

  const seedPlan = buildE2eSeedPlan({
    viewer: { uid: viewerUid, email: credentials.viewer.email },
    cfo: { uid: cfoUid, email: credentials.cfo.email },
    funder: { uid: funderUid, email: credentials.funder.email }
  });

  const rules = fs.readFileSync(path.resolve(process.cwd(), "firestore.rules"), "utf8");
  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      host: "127.0.0.1",
      port: 5002,
      rules
    }
  });

  try {
    await testEnv.clearFirestore();
    await testEnv.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      for (const entry of seedPlan) {
        await setDoc(doc(db, entry.path), entry.data);
      }
    });
    console.log(
      `Seeded E2E emulator state for viewer=${viewerUid}, cfo=${cfoUid}, funder=${funderUid} (${seedPlan.length} docs)`
    );
  } finally {
    await testEnv.cleanup();
  }
}

main().catch(err => {
  console.error("Failed to seed E2E emulator:", err);
  process.exit(1);
});
