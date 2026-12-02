import { test } from "node:test";
import * as assert from "node:assert/strict";
import type { Firestore } from "firebase-admin/firestore";
import { CallableRequest, HttpsError } from "firebase-functions/v2/https";
import {
  PUBLIC_DOSSIER_ACTIONS_LIMIT,
  createGetPublicDossierActionsHandler,
  projectPublicActions
} from "./publicDossier";
import { InMemoryRateLimitStore, RATE_LIMIT_POLICIES } from "./middleware/rateLimit";

test("projectPublicActions exposes only id, title and leverage, ranked", () => {
  const out = projectPublicActions([
    {
      id: "a1",
      title: "Low",
      actionLeverage: 1,
      orgId: "org-secret",
      description: "private notes",
      outstandingSpending: 5000,
      responsiblePersons: ["uid-1"],
      marginalTotalBenefitNpv: 99
    },
    { id: "a2", title: "High", actionLeverage: 9.5, notes: "x" }
  ]);
  assert.deepEqual(out, [
    { id: "a2", title: "High", actionLeverage: 9.5 },
    { id: "a1", title: "Low", actionLeverage: 1 }
  ]);
  for (const row of out) {
    assert.deepEqual(Object.keys(row).sort(), ["actionLeverage", "id", "title"]);
  }
});

test("projectPublicActions normalises bad leverage and skips untitled rows", () => {
  const out = projectPublicActions([
    { id: "a", title: "Inf", actionLeverage: Infinity },
    { id: "b", title: "NaN", actionLeverage: NaN },
    { id: "c", title: "Str", actionLeverage: "7" },
    { id: "d", title: "", actionLeverage: 3 },
    { id: "e", actionLeverage: 3 }
  ]);
  assert.equal(out.length, 3);
  assert.ok(out.every((r) => r.actionLeverage === 0));
});

test("projectPublicActions caps the number of rows", () => {
  const many = Array.from({ length: PUBLIC_DOSSIER_ACTIONS_LIMIT + 20 }, (_, i) => ({
    id: `a${i}`,
    title: `T${i}`,
    actionLeverage: i
  }));
  assert.equal(projectPublicActions(many).length, PUBLIC_DOSSIER_ACTIONS_LIMIT);
});

function createFakeDossierDb(): Firestore {
  return {
    collection: (name: string) => {
      if (name === "models") {
        return {
          doc: (id: string) => ({
            get: async () =>
              id === "pub-model-1"
                ? { exists: true, data: () => ({ isPublic: true, orgId: "org-pub-1" }) }
                : { exists: false, data: () => undefined }
          })
        };
      }
      if (name === "actions") {
        return {
          where: () => ({
            limit: () => ({
              get: async () => ({
                docs: [
                  { id: "act-1", data: () => ({ title: "Action 1", actionLeverage: 4.5, orgId: "org-pub-1" }) }
                ]
              })
            })
          })
        };
      }
      throw new Error(`Unexpected collection: ${name}`);
    }
  } as unknown as Firestore;
}

test("getPublicDossierActions enforces sliding-window IP & model rate limits and recovers after retryAfterMs", async () => {
  const store = new InMemoryRateLimitStore();
  let now = 1_700_000_000_000;
  const db = createFakeDossierDb();
  const handler = createGetPublicDossierActionsHandler({
    db: () => db,
    rateLimitStore: store,
    now: () => now
  });

  const headers: Record<string, string> = {};
  const makeReq = (ip: string, modelId = "pub-model-1") =>
    ({
      data: { modelId },
      rawRequest: {
        headers: { "x-forwarded-for": ip },
        res: {
          setHeader: (k: string, v: string) => {
            headers[k] = v;
          }
        }
      }
    }) as unknown as CallableRequest;

  const ipBurst = RATE_LIMIT_POLICIES.publicDossier.ip.burstCapacity ?? 20;
  for (let i = 0; i < ipBurst; i++) {
    const res = await handler(makeReq("203.0.113.10"));
    assert.equal(res.actions.length, 1);
  }
  assert.equal(headers["X-RateLimit-Remaining"], "0");

  let retryAfterMs = 0;
  await assert.rejects(
    () => handler(makeReq("203.0.113.10")),
    (err: unknown) => {
      assert.ok(err instanceof HttpsError);
      assert.equal(err.code, "resource-exhausted");
      retryAfterMs = Number((err.details as { retryAfterMs: number }).retryAfterMs);
      assert.ok(retryAfterMs >= 1);
      return true;
    }
  );

  // Advancing by retryAfterMs guarantees progress
  now += retryAfterMs;
  const recovered = await handler(makeReq("203.0.113.10"));
  assert.equal(recovered.actions.length, 1);

  // Distributed multi-IP flood against a single modelId is blocked by the model cap without leaking modelId or IP
  const modelBurst = RATE_LIMIT_POLICIES.publicDossier.target.burstCapacity ?? 100;
  const freshStore = new InMemoryRateLimitStore();
  const distributedHandler = createGetPublicDossierActionsHandler({
    db: () => db,
    rateLimitStore: freshStore,
    now: () => now
  });
  for (let i = 0; i < modelBurst; i++) {
    await distributedHandler(makeReq(`198.51.100.${i + 1}`, "pub-model-1"));
  }
  await assert.rejects(
    () => distributedHandler(makeReq("198.51.100.250", "pub-model-1")),
    (err: unknown) => {
      assert.ok(err instanceof HttpsError);
      assert.equal(err.code, "resource-exhausted");
      const msg = JSON.stringify({ message: err.message, details: err.details });
      assert.equal(msg.includes("pub-model-1"), false);
      assert.equal(msg.includes("198.51.100.250"), false);
      return true;
    }
  );
});
