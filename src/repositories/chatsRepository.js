/**
 * Domain Repository for the `chats` Firestore collection.
 * Isolates all Firestore access for chats behind the Cache-Aside BaseRepository
 * with shared listener deduplication for both individual chats and unread queries.
 */
import { BaseRepository } from "./baseRepository";

/**
 * @typedef {Object} ChatEntity
 * @property {string} id
 * @property {string} orgId
 * @property {string} [orgNameCached]
 * @property {string} [orgNameSlugCached]
 * @property {string[]} members
 * @property {boolean} [membersOnly]
 * @property {string} [subjectDocType]
 * @property {Record<string, any>} [subjectDocLineage]
 * @property {string} [subjectDocTitle]
 * @property {Array<Record<string, any>>} [newestMessages]
 * @property {Record<string, number>} [unreadCounts]
 * @property {Record<string, boolean>} [unreadBy]
 * @property {any} [updateTime]
 */

/**
 * @extends {BaseRepository<ChatEntity>}
 */
export class ChatsRepository extends BaseRepository {
  /**
   * @param {Omit<ConstructorParameters<typeof BaseRepository>[0], "collectionName">} [options]
   */
  constructor(options = {}) {
    super({ ...options, collectionName: "chats" });
  }

  /**
   * Create a new chat document and return it with its generated ID.
   *
   * @param {Omit<ChatEntity, "id">} chatData
   * @returns {Promise<ChatEntity>}
   */
  create(chatData) {
    return this.save(chatData);
  }

  /**
   * Add a member to a chat and initialize their unread counters.
   *
   * @param {string} chatId
   * @param {string} memberId
   * @returns {Promise<void>}
   */
  addMember(chatId, memberId) {
    return this.update(chatId, {
      members: this._fs.arrayUnion(memberId),
      [`unreadCounts.${memberId}`]: 0,
      [`unreadBy.${memberId}`]: false
    });
  }

  /**
   * Remove a member from a chat and delete their unread tracking fields.
   *
   * @param {string} chatId
   * @param {string} memberId
   * @returns {Promise<void>}
   */
  removeMember(chatId, memberId) {
    return this.update(chatId, {
      members: this._fs.arrayRemove(memberId),
      [`unreadCounts.${memberId}`]: this._fs.deleteField(),
      [`unreadBy.${memberId}`]: this._fs.deleteField()
    });
  }

  /**
   * Append a message to a chat, ensuring sender membership and updating unread state.
   *
   * @param {string} chatId
   * @param {{
   *   senderId: string,
   *   message: Record<string, any>,
   *   unreadCounts: Record<string, number>,
   *   unreadBy: Record<string, boolean>
   * }} payload
   * @returns {Promise<void>}
   */
  addMessage(chatId, { senderId, message, unreadCounts, unreadBy }) {
    return this.update(chatId, {
      members: this._fs.arrayUnion(senderId),
      newestMessages: this._fs.arrayUnion(message),
      unreadCounts,
      unreadBy,
      updateTime: this._fs.serverTimestamp()
    });
  }

  /**
   * Reset unread counters for a specific user in a chat.
   *
   * @param {string} chatId
   * @param {string} userId
   * @returns {Promise<void>}
   */
  resetReadCount(chatId, userId) {
    return this.update(chatId, {
      [`unreadCounts.${userId}`]: 0,
      [`unreadBy.${userId}`]: false
    });
  }

  /**
   * Create a Firestore Timestamp representing the current time without requiring
   * callers (e.g. Vue components) to import `firebase/firestore`.
   *
   * @returns {any}
   */
  nowTimestamp() {
    return this._fs.Timestamp.now();
  }

  /**
   * Build the Firestore query for a user's unread chats.
   *
   * @param {string} userId
   */
  _unreadQuery(userId) {
    return this._fs.query(
      this.colRef(),
      this._fs.where("members", "array-contains", userId),
      this._fs.where(`unreadBy.${userId}`, "==", true)
    );
  }

  /**
   * List unread chats for a user using Cache-Aside caching.
   *
   * @param {string} userId
   * @param {Record<string, any>} [options]
   * @returns {Promise<ChatEntity[]>}
   */
  listUnread(userId, options = {}) {
    return this.list({ key: `unread:${userId}`, query: this._unreadQuery(userId) }, options);
  }

  /**
   * Subscribe to a user's unread chats with shared listener deduplication.
   * Scoped strictly to signed-in user's currently unread chats.
   *
   * @param {string} userId
   * @param {(chats: ChatEntity[]) => void} callback
   * @param {{ onError?: (error: Error) => void, ttlMs?: number }} [options]
   * @returns {() => void}
   */
  subscribeUnread(userId, callback, options = {}) {
    const unreadQuery = this._fs.query(
      this.colRef(),
      this._fs.where("members", "array-contains", userId),
      this._fs.where(`unreadBy.${userId}`, "==", true)
    );
    return this.subscribeQuery(`unread:${userId}`, unreadQuery, callback, options);
  }
}

export const chatsRepository = new ChatsRepository();
export default chatsRepository;
