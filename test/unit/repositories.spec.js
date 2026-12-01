import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { defineComponent, nextTick } from "vue";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import fs from "node:fs";
import path from "node:path";
import { ESLint } from "eslint";

// Shared mock Firestore state controlled by tests
const listeners = [];
let getDocMock = vi.fn();
let getDocsMock = vi.fn();
let setDocMock = vi.fn();
let addDocMock = vi.fn();
let updateDocMock = vi.fn();
let deleteDocMock = vi.fn();
let onSnapshotMock = vi.fn();
let writeBatchMock = vi.fn();
let batchOps = [];
let batchCommitMock = vi.fn();
let autoIdCounter = 0;

const mockNotifyCreate = vi.fn();
const mockShowErrorMessage = vi.fn();
const mockHttpsCallable = vi.fn();

vi.mock("quasar", () => ({
  uid: () => "uid_test",
  Notify: { create: (...args) => mockNotifyCreate(...args) }
}));

vi.mock("@/utils/util-show-error-message", () => ({
  showErrorMessage: (...args) => mockShowErrorMessage(...args)
}));

vi.mock("@/boot/i18n", () => ({
  i18n: {
    global: {
      locale: "en-us",
      t: (key) => key
    }
  }
}));

vi.mock("firebase/functions", () => ({
  httpsCallable: (...args) => mockHttpsCallable(...args)
}));

vi.mock("@/boot/firebase", () => ({
  firebaseDb: { __type: "mockDb" },
  firebaseAuth: {
    currentUser: { uid: "user-1", email: "user1@example.com", displayName: "User One" }
  },
  firebaseFunctions: {}
}));

vi.mock("firebase/firestore", () => {
  class DocumentReference {
    constructor(pathStr, id) {
      this.path = pathStr;
      this.id = id;
    }
  }

  return {
    DocumentReference,
    Timestamp: {
      now: vi.fn(() => ({ seconds: 1700000000, nanoseconds: 0, toDate: () => new Date(1700000000000) }))
    },
    collection: (_db, ...segments) => ({ type: "collection", path: segments.join("/") }),
    doc: (first, ...rest) => {
      if (first && first.type === "collection") {
        const id = rest[0] || `auto_${++autoIdCounter}`;
        return new DocumentReference(`${first.path}/${id}`, id);
      }
      const fullPath = rest.join("/");
      const id = rest[rest.length - 1] || `auto_${++autoIdCounter}`;
      return new DocumentReference(fullPath, id);
    },
    query: (col, ...constraints) => ({
      type: "query",
      path: `${col.path}|${JSON.stringify(constraints)}`,
      col,
      constraints
    }),
    where: (field, op, val) => ({ type: "where", field, op, val }),
    orderBy: (field, dir) => ({ type: "orderBy", field, dir }),
    limit: (n) => ({ type: "limit", n }),
    serverTimestamp: () => "__SERVER_TS__",
    deleteField: () => "__DELETE_FIELD__",
    arrayUnion: (...items) => ({ __op: "arrayUnion", items }),
    arrayRemove: (...items) => ({ __op: "arrayRemove", items }),
    getDoc: (...args) => getDocMock(...args),
    getDocs: (...args) => getDocsMock(...args),
    setDoc: (...args) => setDocMock(...args),
    addDoc: (...args) => addDocMock(...args),
    updateDoc: (...args) => updateDocMock(...args),
    deleteDoc: (...args) => deleteDocMock(...args),
    writeBatch: (...args) => writeBatchMock(...args),
    onSnapshot: (...args) => onSnapshotMock(...args)
  };
});

const {
  BaseRepository,
  ChatsRepository,
  chatsRepository,
  OrgsRepository,
  orgsRepository
} = await import("@/repositories");
const { useChatsStore } = await import("@/store/store-chats");
const { useOrgsStore } = await import("@/store/store-orgs");

function makeDocSnap(id, data) {
  return {
    id,
    exists: () => data != null,
    data: () => (data != null ? structuredClone(data) : undefined)
  };
}

function makeQuerySnap(items) {
  return {
    docs: items.map(([id, data]) => makeDocSnap(id, data))
  };
}

function createControlledPromise() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  listeners.length = 0;
  batchOps = [];
  autoIdCounter = 0;
  vi.clearAllMocks();

  getDocMock = vi.fn(async (ref) => makeDocSnap(ref.id, null));
  getDocsMock = vi.fn(async () => makeQuerySnap([]));
  setDocMock = vi.fn(async () => {});
  addDocMock = vi.fn(async (colRef) => ({
    id: `created_${++autoIdCounter}`,
    path: `${colRef.path}/created_${autoIdCounter}`
  }));
  updateDocMock = vi.fn(async () => {});
  deleteDocMock = vi.fn(async () => {});
  batchCommitMock = vi.fn(async () => {});
  writeBatchMock = vi.fn(() => ({
    set: (ref, data, options) => batchOps.push({ type: "set", path: ref.path, data, options }),
    commit: batchCommitMock
  }));
  onSnapshotMock = vi.fn((ref, onNext, onError) => {
    const entry = {
      ref,
      onNext,
      onError,
      unsubscribed: false,
      unsubscribeSpy: null
    };
    const unsub = vi.fn(() => {
      entry.unsubscribed = true;
    });
    entry.unsubscribeSpy = unsub;
    listeners.push(entry);
    return unsub;
  });

  chatsRepository.dispose();
  orgsRepository.dispose();
});

afterEach(() => {
  chatsRepository.dispose();
  orgsRepository.dispose();
});

describe("Design Pattern 3: Repository Pattern & Cache-Aside (todo472)", () => {
  describe("BaseRepository Cache-Aside & Concurrent Read Deduplication", () => {
    it("caches get(id) within TTL, expires after TTL, and supports bypassCache", async () => {
      let currentTime = 1_000;
      const repo = new BaseRepository({
        collectionName: "items",
        ttlMs: 5_000,
        now: () => currentTime
      });

      getDocMock.mockResolvedValueOnce(makeDocSnap("item-1", { name: "First" }));
      const first = await repo.get("item-1");
      expect(first).toEqual({ name: "First" });
      expect(first.id).toBe("item-1");
      expect(Object.keys(first)).toEqual(["name"]); // id is non-enumerable
      expect(getDocMock).toHaveBeenCalledTimes(1);

      // Cache hit within TTL
      currentTime = 4_000;
      const second = await repo.get("item-1");
      expect(second).toEqual({ name: "First" });
      expect(getDocMock).toHaveBeenCalledTimes(1);

      // Expired after TTL
      currentTime = 6_000;
      getDocMock.mockResolvedValueOnce(makeDocSnap("item-1", { name: "Refreshed" }));
      const third = await repo.get("item-1");
      expect(third).toEqual({ name: "Refreshed" });
      expect(getDocMock).toHaveBeenCalledTimes(2);

      // Explicit bypassCache ignores valid cached entry
      getDocMock.mockResolvedValueOnce(makeDocSnap("item-1", { name: "Bypassed" }));
      const fourth = await repo.get("item-1", { bypassCache: true });
      expect(fourth).toEqual({ name: "Bypassed" });
      expect(getDocMock).toHaveBeenCalledTimes(3);
    });

    it("returns and caches null for non-existent documents", async () => {
      const repo = new BaseRepository({ collectionName: "items", ttlMs: 10_000 });
      getDocMock.mockResolvedValueOnce(makeDocSnap("missing-1", null));

      const first = await repo.get("missing-1");
      const second = await repo.get("missing-1");

      expect(first).toBeNull();
      expect(second).toBeNull();
      expect(getDocMock).toHaveBeenCalledTimes(1);
    });

    it("coalesces concurrent get(id) reads into a single getDoc call", async () => {
      const repo = new BaseRepository({ collectionName: "items" });
      const deferred = createControlledPromise();
      getDocMock.mockImplementationOnce(() => deferred.promise);

      const p1 = repo.get("item-concurrent");
      const p2 = repo.get("item-concurrent");
      const p3 = repo.get("item-concurrent");

      expect(getDocMock).toHaveBeenCalledTimes(1);
      deferred.resolve(makeDocSnap("item-concurrent", { count: 42 }));

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(r1).toEqual({ count: 42 });
      expect(r2).toEqual({ count: 42 });
      expect(r3).toEqual({ count: 42 });
      expect(r1.id).toBe("item-concurrent");
    });

    it("coalesces concurrent list(query) reads, caches list results, and warms per-doc cache", async () => {
      const repo = new BaseRepository({ collectionName: "items" });
      const deferred = createControlledPromise();
      getDocsMock.mockImplementationOnce(() => deferred.promise);

      const spec = { key: "active", query: { path: "items|active" } };
      const p1 = repo.list(spec);
      const p2 = repo.list(spec);

      expect(getDocsMock).toHaveBeenCalledTimes(1);
      deferred.resolve(
        makeQuerySnap([
          ["a", { title: "Alpha" }],
          ["b", { title: "Beta" }]
        ])
      );

      const [list1, list2] = await Promise.all([p1, p2]);
      expect(list1.map((x) => x.id)).toEqual(["a", "b"]);
      expect(list2.map((x) => x.id)).toEqual(["a", "b"]);

      // Subsequent list and individual get hits cache without Firestore reads
      const cachedList = await repo.list(spec);
      const cachedDocA = await repo.get("a");
      expect(cachedList).toHaveLength(2);
      expect(cachedDocA).toEqual({ title: "Alpha" });
      expect(cachedDocA.id).toBe("a");
      expect(getDocsMock).toHaveBeenCalledTimes(1);
      expect(getDocMock).not.toHaveBeenCalled();
    });

    it("invalidates document and query caches on save(), update(), and delete()", async () => {
      const repo = new BaseRepository({ collectionName: "items" });
      const spec = { key: "all", query: { path: "items|all" } };

      getDocsMock.mockResolvedValueOnce(makeQuerySnap([["i1", { v: 1 }]]));
      await repo.list(spec);
      expect(await repo.get("i1")).toEqual({ v: 1 });
      expect(getDocMock).not.toHaveBeenCalled();

      // update() invalidates doc and queries
      await repo.update("i1", { v: 2 });
      getDocMock.mockResolvedValueOnce(makeDocSnap("i1", { v: 2 }));
      expect(await repo.get("i1")).toEqual({ v: 2 });
      expect(getDocMock).toHaveBeenCalledTimes(1);

      getDocsMock.mockResolvedValueOnce(makeQuerySnap([["i1", { v: 2 }]]));
      await repo.list(spec);
      expect(getDocsMock).toHaveBeenCalledTimes(2);

      // save() with id invalidates doc and queries
      await repo.save({ id: "i1", v: 3 });
      getDocMock.mockResolvedValueOnce(makeDocSnap("i1", { v: 3 }));
      expect(await repo.get("i1")).toEqual({ v: 3 });
      expect(getDocMock).toHaveBeenCalledTimes(2);

      // delete() invalidates doc and queries
      await repo.delete("i1");
      getDocMock.mockResolvedValueOnce(makeDocSnap("i1", null));
      expect(await repo.get("i1")).toBeNull();
      expect(getDocMock).toHaveBeenCalledTimes(3);
    });

    it("returns live listener snapshot from get(id) without issuing getDoc", async () => {
      const repo = new BaseRepository({ collectionName: "items" });
      const updates = [];
      const unsub = repo.subscribe("live-1", (val) => updates.push(val));

      listeners[0].onNext(makeDocSnap("live-1", { status: "ready" }));
      const fetched = await repo.get("live-1");

      expect(fetched).toEqual({ status: "ready" });
      expect(fetched.id).toBe("live-1");
      expect(getDocMock).not.toHaveBeenCalled();
      unsub();
    });
  });

  describe("Shared Listener Deduplication Across Two Components", () => {
    it("two mounted Vue components requesting the same document share ONE Firestore listener", async () => {
      const makeOrgViewerComponent = (name, orgId) =>
        defineComponent({
          name,
          data() {
            return { org: null, unsubscribe: null };
          },
          created() {
            this.unsubscribe = orgsRepository.subscribe(orgId, (entity) => {
              this.org = entity;
            });
          },
          unmounted() {
            if (this.unsubscribe) {
              this.unsubscribe();
            }
          },
          template: `<div class="org-name">{{ org ? org.name : "loading" }}</div>`
        });

      const CompA = makeOrgViewerComponent("OrgHeaderWidget", "org-shared");
      const CompB = makeOrgViewerComponent("OrgSidebarWidget", "org-shared");

      const wrapperA = mount(CompA);
      const wrapperB = mount(CompB);

      // Acceptance criterion: two components requesting the same document share a single listener
      expect(onSnapshotMock).toHaveBeenCalledTimes(1);
      expect(listeners).toHaveLength(1);
      expect(orgsRepository.activeListenerCount).toBe(1);
      expect(orgsRepository.subscriberCountForDoc("org-shared")).toBe(2);

      // Initial snapshot updates both components
      listeners[0].onNext(makeDocSnap("org-shared", { name: "Collective Change" }));
      await nextTick();
      expect(wrapperA.text()).toBe("Collective Change");
      expect(wrapperB.text()).toBe("Collective Change");

      // Subsequent snapshot update propagates to both components
      listeners[0].onNext(makeDocSnap("org-shared", { name: "Collective Change v2" }));
      await nextTick();
      expect(wrapperA.text()).toBe("Collective Change v2");
      expect(wrapperB.text()).toBe("Collective Change v2");

      // Unmounting first component keeps the single shared listener alive
      wrapperA.unmount();
      expect(listeners[0].unsubscribed).toBe(false);
      expect(orgsRepository.activeListenerCount).toBe(1);
      expect(orgsRepository.subscriberCountForDoc("org-shared")).toBe(1);

      listeners[0].onNext(makeDocSnap("org-shared", { name: "Collective Change v3" }));
      await nextTick();
      expect(wrapperB.text()).toBe("Collective Change v3");

      // Unmounting the last component tears down the underlying Firestore listener
      wrapperB.unmount();
      expect(listeners[0].unsubscribed).toBe(true);
      expect(orgsRepository.activeListenerCount).toBe(0);
      expect(orgsRepository.subscriberCountForDoc("org-shared")).toBe(0);
    });

    it("delivers cached last snapshot immediately to late-joining subscribers without a second listener", () => {
      const firstValues = [];
      const secondValues = [];

      const unsub1 = orgsRepository.subscribe("org-late", (v) => firstValues.push(v));
      listeners[0].onNext(makeDocSnap("org-late", { name: "Initial" }));

      const unsub2 = orgsRepository.subscribe("org-late", (v) => secondValues.push(v));
      expect(onSnapshotMock).toHaveBeenCalledTimes(1);
      expect(secondValues).toEqual([{ name: "Initial" }]);
      expect(secondValues[0].id).toBe("org-late");

      unsub1();
      unsub2();
      expect(listeners[0].unsubscribed).toBe(true);
    });

    it("cleans up listener if subscriber disposes synchronously during onSnapshot registration", () => {
      const repo2 = new BaseRepository({ collectionName: "syncItems2" });
      const syncUnsubSpy = vi.fn();

      onSnapshotMock.mockImplementationOnce((_ref, onNext) => {
        onNext(makeDocSnap("sync-2", { ok: true }));
        return syncUnsubSpy;
      });

      repo2.subscribe("sync-2", () => {
        repo2.dispose();
      });

      expect(syncUnsubSpy).toHaveBeenCalledTimes(1);
      expect(repo2.activeListenerCount).toBe(0);
    });
  });

  describe("Domain Repositories: ChatsRepository & OrgsRepository", () => {
    it("ChatsRepository handles CRUD, membership, messages, unread queries, shared unread listeners, and Timestamp", async () => {
      const created = await chatsRepository.create({
        orgId: "org-1",
        members: ["user-1"],
        newestMessages: []
      });
      expect(created.id).toBe("created_1");
      expect(addDocMock).toHaveBeenCalledTimes(1);

      await chatsRepository.addMember("chat-1", "user-2");
      expect(updateDocMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ path: "chats/chat-1" }),
        expect.objectContaining({
          "unreadCounts.user-2": 0,
          "unreadBy.user-2": false
        })
      );

      await chatsRepository.removeMember("chat-1", "user-2");
      expect(updateDocMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ path: "chats/chat-1" }),
        expect.objectContaining({
          "unreadCounts.user-2": "__DELETE_FIELD__",
          "unreadBy.user-2": "__DELETE_FIELD__"
        })
      );

      await chatsRepository.addMessage("chat-1", {
        senderId: "user-1",
        message: { text: "hi" },
        unreadCounts: { "user-2": 1 },
        unreadBy: { "user-2": true }
      });
      expect(updateDocMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ path: "chats/chat-1" }),
        expect.objectContaining({
          unreadCounts: { "user-2": 1 },
          unreadBy: { "user-2": true },
          updateTime: "__SERVER_TS__"
        })
      );

      await chatsRepository.resetReadCount("chat-1", "user-2");
      expect(updateDocMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ path: "chats/chat-1" }),
        { "unreadCounts.user-2": 0, "unreadBy.user-2": false }
      );

      getDocsMock.mockResolvedValueOnce(makeQuerySnap([["chat-1", { orgId: "org-1" }]]));
      const unread = await chatsRepository.listUnread("user-1");
      expect(unread).toHaveLength(1);
      expect(unread[0].id).toBe("chat-1");

      // Two unread subscribers for the same user share one listener
      const cb1 = vi.fn();
      const cb2 = vi.fn();
      const u1 = chatsRepository.subscribeUnread("user-1", cb1);
      const u2 = chatsRepository.subscribeUnread("user-1", cb2);
      expect(onSnapshotMock).toHaveBeenCalledTimes(1);
      listeners[0].onNext(makeQuerySnap([["chat-1", { orgId: "org-1" }]]));
      expect(cb1).toHaveBeenCalledTimes(1);
      expect(cb2).toHaveBeenCalledTimes(1);
      u1();
      expect(listeners[0].unsubscribed).toBe(false);
      u2();
      expect(listeners[0].unsubscribed).toBe(true);

      const ts = chatsRepository.nowTimestamp();
      expect(ts).toHaveProperty("seconds", 1700000000);
    });

    it("OrgsRepository handles create, updateOrg, delete, saveMember, listByUser, subscribeByUser, ID allocation, and commitSampleWorkspace", async () => {
      const created = await orgsRepository.create({ name: "Impact Org", currency: "USD" });
      expect(created.id).toBe("created_1");
      expect(addDocMock).toHaveBeenCalledWith(
        expect.objectContaining({ path: "orgs" }),
        expect.objectContaining({ name: "Impact Org", createTime: "__SERVER_TS__" })
      );

      await orgsRepository.updateOrg("org-1", { name: "Renamed Org" });
      expect(setDocMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ path: "orgs/org-1" }),
        { name: "Renamed Org" },
        { merge: true }
      );

      await orgsRepository.saveMember("org-1", "user-1", { email: "u1@example.com", displayName: "U1" });
      expect(setDocMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ path: "orgs/org-1/members/user-1" }),
        { email: "u1@example.com", displayName: "U1" }
      );

      await orgsRepository.delete("org-1");
      expect(deleteDocMock).toHaveBeenCalledWith(expect.objectContaining({ path: "orgs/org-1" }));

      getDocsMock.mockResolvedValueOnce(makeQuerySnap([["org-1", { name: "Impact Org" }]]));
      const userOrgs = await orgsRepository.listByUser("user-1");
      expect(userOrgs).toHaveLength(1);
      expect(userOrgs[0].id).toBe("org-1");

      // Two subscribeByUser callers share one listener
      const cbA = vi.fn();
      const cbB = vi.fn();
      const unsubA = orgsRepository.subscribeByUser("user-1", cbA);
      const unsubB = orgsRepository.subscribeByUser("user-1", cbB);
      expect(onSnapshotMock).toHaveBeenCalledTimes(1);
      unsubA();
      expect(listeners[0].unsubscribed).toBe(false);
      unsubB();
      expect(listeners[0].unsubscribed).toBe(true);

      const nodeId = orgsRepository.allocateNodeId("model-1");
      const actionId = orgsRepository.allocateActionId();
      expect(nodeId).toMatch(/^auto_/);
      expect(actionId).toMatch(/^auto_/);

      await orgsRepository.commitSampleWorkspace({
        orgId: "org-sample",
        userId: "user-1",
        nodes: [{ id: "n1", symbol: "meals" }],
        roleNodes: { orgBenefit: "n1" },
        actions: [{ id: "a1", data: { title: "Feed" } }],
        actionsSchemaVersion: 2
      });
      expect(writeBatchMock).toHaveBeenCalledTimes(1);
      expect(batchOps.map((op) => op.path)).toEqual([
        "models/org-sample/nodes/n1",
        "models/org-sample",
        "actions/a1"
      ]);
      expect(batchCommitMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("Store Integration & Listener Stability", () => {
    it("useChatsStore binds/unbinds via chatsRepository and rebinding the same chat avoids listener churn", async () => {
      setActivePinia(createPinia());
      const chatsStore = useChatsStore();

      const bindPromise1 = chatsStore.bindCurrentChat("chat-42");
      expect(onSnapshotMock).toHaveBeenCalledTimes(1);
      listeners[0].onNext(makeDocSnap("chat-42", { orgId: "org-1", newestMessages: [] }));
      await bindPromise1;
      expect(chatsStore.currentChat.id).toBe("chat-42");

      // Rebinding same chatId subscribes before tearing down previous stream -> 1 listener stays alive
      await chatsStore.bindCurrentChat("chat-42");
      expect(onSnapshotMock).toHaveBeenCalledTimes(1);
      expect(listeners[0].unsubscribed).toBe(false);

      chatsStore.unbindCurrentChat();
      expect(listeners[0].unsubscribed).toBe(true);
      expect(chatsStore.currentChat).toBeNull();

      // Unread chats binding
      const unreadPromise = chatsStore.bindUnreadChats("user-1");
      expect(onSnapshotMock).toHaveBeenCalledTimes(2);
      listeners[1].onNext(makeQuerySnap([["chat-42", { updateTime: 20 }]]));
      await unreadPromise;
      expect(chatsStore.unreadChats).toHaveLength(1);

      chatsStore.unbindUnreadChats();
      expect(listeners[1].unsubscribed).toBe(true);
      expect(chatsStore.unreadChats).toEqual([]);
    });

    it("useOrgsStore binds/unbinds via orgsRepository, reuses personal org, and invalidates cache on deleteOrg", async () => {
      setActivePinia(createPinia());
      const orgsStore = useOrgsStore();

      const bindOrgsPromise = orgsStore.bindOrgs();
      expect(onSnapshotMock).toHaveBeenCalledTimes(1);
      listeners[0].onNext(makeQuerySnap([["org-1", { name: "Alpha", goal: "Impact" }]]));
      await bindOrgsPromise;
      expect(orgsStore.orgs).toHaveLength(1);

      // unbindOrgs preserves state (reset = false)
      orgsStore.unbindOrgs();
      expect(listeners[0].unsubscribed).toBe(true);
      expect(orgsStore.orgs).toHaveLength(1);

      // bindCurrentOrg + rebind keeps single listener
      const bindCurrentPromise = orgsStore.bindCurrentOrg("org-1");
      expect(onSnapshotMock).toHaveBeenCalledTimes(2);
      listeners[1].onNext(makeDocSnap("org-1", { name: "Alpha" }));
      await bindCurrentPromise;
      await orgsStore.bindCurrentOrg("org-1");
      expect(onSnapshotMock).toHaveBeenCalledTimes(2);
      expect(listeners[1].unsubscribed).toBe(false);
      orgsStore.unbindCurrentOrg();
      expect(listeners[1].unsubscribed).toBe(true);
      expect(orgsStore.currentOrg).toBeNull();

      // createPersonalOrg reuses existing personal org via orgsRepository.listByUser
      getDocsMock.mockResolvedValueOnce(
        makeQuerySnap([
          ["personal-1", { isPersonal: true, superAdmins: ["user-1"], nameSlug: "user-one" }]
        ])
      );
      const personal = await orgsStore.createPersonalOrg();
      expect(personal).toEqual({ orgId: "personal-1", nameSlug: "user-one" });

      // deleteOrg invalidates org cache after callable succeeds
      getDocMock.mockResolvedValueOnce(makeDocSnap("org-del", { name: "To Delete" }));
      await orgsRepository.get("org-del");
      mockHttpsCallable.mockReturnValueOnce(vi.fn().mockResolvedValue({}));
      await orgsStore.deleteOrg("org-del");
      getDocMock.mockResolvedValueOnce(makeDocSnap("org-del", null));
      expect(await orgsRepository.get("org-del")).toBeNull();
    });

    it("migrated stores and Chat.vue contain no direct firebase/firestore or firestore-bind imports", () => {
      const migratedFiles = [
        "src/store/store-chats.js",
        "src/store/store-orgs.js",
        "src/components/Chats/Chat.vue"
      ];
      for (const relPath of migratedFiles) {
        const content = fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
        expect(content).not.toMatch(/from\s+["']firebase\/firestore["']/);
        expect(content).not.toMatch(/import\s*\(\s*["']firebase\/firestore["']\s*\)/);
        expect(content).not.toMatch(/firestore-bind/);
      }
    });
  });

  describe("ESLint Boundary Enforcement (no-restricted-imports)", () => {
    it("blocks direct firebase/firestore imports in components and migrated stores while allowing them in src/repositories/", async () => {
      const eslint = new ESLint({ cwd: process.cwd() });

      const componentResults = await eslint.lintText(
        `<template><div /></template>\n<script>\nimport { doc, getDoc } from "firebase/firestore";\nexport default { mounted() { void doc; void getDoc; } };\n</script>\n`,
        { filePath: path.resolve(process.cwd(), "src/components/NewWidget.vue") }
      );
      const componentRuleIds = componentResults[0].messages
        .filter((m) => m.severity === 2)
        .map((m) => m.ruleId);
      expect(componentRuleIds).toContain("no-restricted-imports");

      const newStoreResults = await eslint.lintText(
        `import { collection } from "firebase/firestore";\nexport const x = collection;\n`,
        { filePath: path.resolve(process.cwd(), "src/store/store-new.js") }
      );
      expect(
        newStoreResults[0].messages.filter((m) => m.severity === 2).map((m) => m.ruleId)
      ).toContain("no-restricted-imports");

      const storeResults = await eslint.lintText(
        `import { collection } from "firebase/firestore";\nexport const x = collection;\n`,
        { filePath: path.resolve(process.cwd(), "src/store/store-chats.js") }
      );
      const storeRuleIds = storeResults[0].messages
        .filter((m) => m.severity === 2)
        .map((m) => m.ruleId);
      expect(storeRuleIds).toContain("no-restricted-imports");

      const orgsStoreResults = await eslint.lintText(
        `import { collection } from "firebase/firestore";\nexport const x = collection;\n`,
        { filePath: path.resolve(process.cwd(), "src/store/store-orgs.js") }
      );
      const orgsRuleIds = orgsStoreResults[0].messages
        .filter((m) => m.severity === 2)
        .map((m) => m.ruleId);
      expect(orgsRuleIds).toContain("no-restricted-imports");

      const repoResults = await eslint.lintText(
        `import { doc } from "firebase/firestore";\nexport const x = doc;\n`,
        { filePath: path.resolve(process.cwd(), "src/repositories/newRepository.js") }
      );
      const repoRestrictedMsgs = repoResults[0].messages.filter(
        (m) => m.ruleId === "no-restricted-imports"
      );
      expect(repoRestrictedMsgs).toEqual([]);
    });
  });
});
