/**
 * Domain Repository for the `orgs` Firestore collection.
 * Isolates all Firestore access for organizations behind the Cache-Aside
 * BaseRepository with shared listener deduplication.
 */
import { BaseRepository } from "./baseRepository";

/**
 * @typedef {Object} OrgEntity
 * @property {string} id
 * @property {string} name
 * @property {string} [nameSlug]
 * @property {string} [goal]
 * @property {string} [currency]
 * @property {string[]} [users]
 * @property {string[]} [superAdmins]
 * @property {boolean} [isPersonal]
 * @property {number} [schemaVersion]
 * @property {string} [createdBy]
 * @property {any} [createTime]
 */

/**
 * @extends {BaseRepository<OrgEntity>}
 */
export class OrgsRepository extends BaseRepository {
  /**
   * @param {Omit<ConstructorParameters<typeof BaseRepository>[0], "collectionName">} [options]
   */
  constructor(options = {}) {
    super({ ...options, collectionName: "orgs" });
  }

  /**
   * Create a new organization document with serverTimestamp createTime.
   *
   * @param {Omit<OrgEntity, "id">} orgData
   * @returns {Promise<OrgEntity>}
   */
  create(orgData) {
    const payload = {
      ...orgData,
      createTime: orgData.createTime ?? this._fs.serverTimestamp()
    };
    return this.save(payload);
  }

  /**
   * Merge updates into an existing organization document and invalidate caches.
   *
   * @param {string} orgId
   * @param {Partial<OrgEntity>} updates
   * @returns {Promise<OrgEntity>}
   */
  updateOrg(orgId, updates) {
    return this.save(updates, { id: orgId, merge: true });
  }

  /**
   * Write an organization member record under `orgs/{orgId}/members/{userId}`.
   *
   * @param {string} orgId
   * @param {string} userId
   * @param {{ email?: string, displayName?: string }} memberData
   * @returns {Promise<void>}
   */
  async saveMember(orgId, userId, memberData) {
    const memberRef = this._fs.doc(this._getDb(), this.collectionName, orgId, "members", userId);
    await this._fs.setDoc(memberRef, memberData);
  }

  /**
   * List organizations where `userId` is a member (bounded by `maxResults`).
   *
   * @param {string} userId
   * @param {{ maxResults?: number, bypassCache?: boolean, skipCache?: boolean, ttlMs?: number }} [options]
   * @returns {Promise<OrgEntity[]>}
   */
  listByUser(userId, { maxResults = 200, ...options } = {}) {
    const userOrgsQuery = this._fs.query(
      this.colRef(),
      this._fs.where("users", "array-contains", userId),
      this._fs.limit(maxResults)
    );
    return this.list({ key: `user:${userId}:limit:${maxResults}`, query: userOrgsQuery }, options);
  }

  /**
   * Subscribe to organizations where `userId` is an active member, ordered by name and goal.
   * Multiple subscribers for the same `userId` share a single Firestore listener.
   *
   * @param {string} userId
   * @param {(orgs: OrgEntity[]) => void} callback
   * @param {{ onError?: (error: Error) => void, ttlMs?: number }} [options]
   * @returns {() => void}
   */
  subscribeByUser(userId, callback, options = {}) {
    const userOrgsQuery = this._fs.query(
      this.colRef(),
      this._fs.where("users", "array-contains", userId),
      this._fs.orderBy("name", "asc"),
      this._fs.orderBy("goal", "asc")
    );
    return this.subscribeQuery(`user:${userId}`, userOrgsQuery, callback, options);
  }

  /**
   * Generate a new Firestore document ID for a model node.
   *
   * @param {string} modelId
   * @returns {string}
   */
  allocateNodeId(modelId) {
    const nodesCol = this._fs.collection(this._getDb(), "models", modelId, "nodes");
    return this._fs.doc(nodesCol).id;
  }

  /**
   * Generate a new Firestore document ID for an action.
   *
   * @returns {string}
   */
  allocateActionId() {
    const actionsCol = this._fs.collection(this._getDb(), "actions");
    return this._fs.doc(actionsCol).id;
  }

  /**
   * Bounded read of an organization's actions for first-run checklist status.
   *
   * @param {string} orgId
   * @param {{ maxResults?: number }} [options]
   * @returns {Promise<{ count: number, calculated: boolean }>}
   */
  async listOrgActionsSummary(orgId, { maxResults = 50 } = {}) {
    if (!orgId) return { count: 0, calculated: false };
    const db = this._getDb();
    const q = this._fs.query(
      this._fs.collection(db, "actions"),
      this._fs.where("orgId", "==", orgId),
      this._fs.limit(maxResults)
    );
    const snapshot = await this._fs.getDocs(q);
    const actions = (snapshot?.docs || []).map((d) => d.data());
    return {
      count: actions.length,
      calculated: actions.some((a) => typeof a?.actionLeverage === "number")
    };
  }

  /**
   * Atomically commit sample workspace nodes, model roleNodes, and actions
   * using a Firestore writeBatch.
   *
   * @param {{
   *   orgId: string,
   *   userId: string,
   *   nodes: Array<Record<string, any>>,
   *   roleNodes: Record<string, any>,
   *   actions: Array<{ id: string, data: Record<string, any> }>,
   *   actionsSchemaVersion: number
   * }} params
   * @returns {Promise<void>}
   */
  async commitSampleWorkspace({ orgId, userId, nodes, roleNodes, actions, actionsSchemaVersion }) {
    const db = this._getDb();
    const nodesCol = this._fs.collection(db, "models", orgId, "nodes");
    const batch = this._fs.writeBatch(db);
    const nowTs = this._fs.serverTimestamp();

    nodes.forEach(({ id, ...node }) => {
      batch.set(this._fs.doc(nodesCol, id), {
        ...node,
        createTime: nowTs,
        createdBy: userId
      });
    });

    batch.set(
      this._fs.doc(db, "models", orgId),
      { roleNodes, updateTime: nowTs, updatedBy: userId },
      { merge: true }
    );

    actions.forEach(({ id, data }) => {
      batch.set(this._fs.doc(db, "actions", id), {
        ...data,
        createTime: nowTs,
        createdBy: userId,
        schemaVersion: actionsSchemaVersion,
        updateTime: nowTs,
        updatedBy: userId
      });
    });

    await batch.commit();
    this._cache.invalidateByPrefix(this.queryCacheKey(""));
  }
}

export const orgsRepository = new OrgsRepository();
export default orgsRepository;
