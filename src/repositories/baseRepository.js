/**
 * Generic Firestore Repository<T> with Cache-Aside caching, concurrent read
 * deduplication (in-flight coalescing), and reference-counted listener sharing
 * (one Firestore onSnapshot listener per document or query path).
 *
 * @template T
 * @typedef {Object} Repository
 * @property {(id: string, options?: Record<string, any>) => Promise<(T & { id: string }) | null>} get
 * @property {(querySpec?: any, options?: Record<string, any>) => Promise<Array<T & { id: string }>>} list
 * @property {(entity: Partial<T> & { id?: string }, options?: Record<string, any>) => Promise<T & { id: string }>} save
 * @property {(id: string, callback: (entity: (T & { id: string }) | null) => void, options?: Record<string, any>) => (() => void)} subscribe
 */
import * as defaultFirestore from "firebase/firestore";
import { firebaseDb } from "@/boot/firebase";
import { logger } from "@/utils/logger";

export const DEFAULT_CACHE_TTL_MS = 30_000;

/**
 * Return a shallow copy of `data` with a non-enumerable `id` property,
 * matching the convention expected by Pinia stores and Vue components.
 *
 * @template T
 * @param {Record<string, any>} data
 * @param {string} id
 * @returns {T & { id: string }}
 */
export function attachEntityId(data, id) {
  const entity = { ...data };
  Object.defineProperty(entity, "id", {
    value: id,
    enumerable: false,
    configurable: true
  });
  return entity;
}

/**
 * Normalize a Firestore DocumentSnapshot into a plain object with non-enumerable `id`,
 * or `null` when the document does not exist.
 *
 * @template T
 * @param {any} snap
 * @returns {(T & { id: string }) | null}
 */
export function snapshotToEntity(snap) {
  if (!snap) return null;
  if (typeof snap.exists === "function" && !snap.exists()) {
    return null;
  }
  const data = typeof snap.data === "function" ? snap.data() : null;
  if (!data) return null;
  return attachEntityId(data, snap.id);
}

/**
 * In-memory Cache-Aside store, in-flight promise coalescer, and shared
 * listener registry keyed by canonical document or query path.
 */
export class RepositoryCache {
  /**
   * @param {{ ttlMs?: number, now?: () => number }} [options]
   */
  constructor(options = {}) {
    this._ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    this._now = options.now || (() => Date.now());
    this._entries = new Map(); // key -> { value, expiresAt }
    this._inFlight = new Map(); // key -> Promise
    this._listeners = new Map(); // key -> { subscribers: Set, hasSnapshot, lastValue, unsubscribe }
  }

  /**
   * Look up a cached value by key. Expired entries are evicted lazily.
   *
   * @param {string} key
   * @returns {{ hit: boolean, value: any }}
   */
  get(key) {
    const entry = this._entries.get(key);
    if (!entry) return { hit: false, value: undefined };
    if (entry.expiresAt !== Infinity && this._now() >= entry.expiresAt) {
      this._entries.delete(key);
      return { hit: false, value: undefined };
    }
    return { hit: true, value: entry.value };
  }

  /**
   * Store a value in the cache with an optional TTL override.
   *
   * @param {string} key
   * @param {any} value
   * @param {number} [ttlMs]
   */
  set(key, value, ttlMs = this._ttlMs) {
    const ttl = ttlMs ?? this._ttlMs;
    if (ttl <= 0) {
      this._entries.delete(key);
      return;
    }
    const expiresAt = ttl === Infinity ? Infinity : this._now() + ttl;
    this._entries.set(key, { value, expiresAt });
  }

  /** @param {string} key */
  invalidate(key) {
    this._entries.delete(key);
  }

  /** @param {string} prefix */
  invalidateByPrefix(prefix) {
    for (const key of [...this._entries.keys()]) {
      if (key.startsWith(prefix)) {
        this._entries.delete(key);
      }
    }
  }

  /** @param {string} key */
  getInFlight(key) {
    return this._inFlight.get(key) || null;
  }

  /**
   * @param {string} key
   * @param {Promise<any>} promise
   */
  setInFlight(key, promise) {
    this._inFlight.set(key, promise);
  }

  /** @param {string} key */
  clearInFlight(key) {
    this._inFlight.delete(key);
  }

  /** @param {string} key */
  getListener(key) {
    return this._listeners.get(key) || null;
  }

  /**
   * @param {string} key
   * @param {any} entry
   */
  setListener(key, entry) {
    this._listeners.set(key, entry);
  }

  /** @param {string} key */
  deleteListener(key) {
    this._listeners.delete(key);
  }

  /**
   * Count active Firestore listeners (optionally filtered by key prefix).
   *
   * @param {string} [prefix]
   * @returns {number}
   */
  activeListenerCount(prefix = "") {
    if (!prefix) return this._listeners.size;
    let count = 0;
    for (const key of this._listeners.keys()) {
      if (key.startsWith(prefix)) count++;
    }
    return count;
  }

  /** Clear cached values without tearing down active listeners. */
  clear() {
    this._entries.clear();
  }

  /** Tear down all active listeners and clear caches. */
  dispose() {
    for (const [, entry] of [...this._listeners]) {
      entry.disposed = true;
      if (entry.subscribers && typeof entry.subscribers.clear === "function") {
        entry.subscribers.clear();
      }
      if (typeof entry.unsubscribe === "function") {
        entry.unsubscribe();
      }
    }
    this._listeners.clear();
    this._inFlight.clear();
    this._entries.clear();
  }
}

function serializeQueryFallback(q) {
  if (!q || typeof q !== "object") return "default";
  if (typeof q.path === "string") return q.path;
  const canonical = q._query?.path?.canonicalString?.();
  if (canonical) {
    return `${canonical}|${JSON.stringify(q._query?.filters ?? "")}|${JSON.stringify(q._query?.explicitOrderBy ?? "")}|${q._query?.limit ?? ""}`;
  }
  try {
    return JSON.stringify(q);
  } catch {
    return "query";
  }
}

/**
 * Base Firestore Repository implementing Cache-Aside reads, concurrent read
 * deduplication, write-invalidate caching, and shared real-time listeners.
 *
 * @template T
 */
export class BaseRepository {
  /**
   * @param {{
   *   collectionName: string,
   *   db?: any,
   *   ttlMs?: number,
   *   cache?: RepositoryCache | null,
   *   now?: () => number,
   *   firestore?: Record<string, any> | null
   * }} config
   */
  constructor({
    collectionName,
    db = null,
    ttlMs = DEFAULT_CACHE_TTL_MS,
    cache = null,
    now = () => Date.now(),
    firestore = null
  }) {
    if (!collectionName || typeof collectionName !== "string") {
      throw new Error("BaseRepository requires a non-empty collectionName");
    }
    this.collectionName = collectionName;
    this._db = db;
    this._ttlMs = ttlMs;
    this._now = now;
    this._cache = cache || new RepositoryCache({ ttlMs, now });
    this._fs = firestore ? { ...defaultFirestore, ...firestore } : defaultFirestore;
  }

  /** Resolve the Firestore instance lazily so test mocks are respected. */
  _getDb() {
    if (typeof this._db === "function") return this._db();
    return this._db || firebaseDb;
  }

  /**
   * Canonical document path used as the cache and listener key.
   * @param {string} id
   * @returns {string}
   */
  docPath(id) {
    return `${this.collectionName}/${id}`;
  }

  /**
   * Canonical query key used for query caching and listener deduplication.
   * @param {string} key
   * @returns {string}
   */
  queryCacheKey(key) {
    return `query:${this.collectionName}:${key}`;
  }

  /** @param {string} id */
  docRef(id) {
    return this._fs.doc(this._getDb(), this.collectionName, id);
  }

  colRef() {
    return this._fs.collection(this._getDb(), this.collectionName);
  }

  /**
   * Fetch a single document by ID using Cache-Aside + in-flight coalescing.
   * If an active listener has already received a snapshot for this document,
   * returns the live value without issuing a Firestore read.
   *
   * @param {string} id
   * @param {{ bypassCache?: boolean, skipCache?: boolean, ttlMs?: number }} [options]
   * @returns {Promise<(T & { id: string }) | null>}
   */
  async get(id, options = {}) {
    if (!id) return null;
    const path = this.docPath(id);

    if (!options.bypassCache) {
      const listener = this._cache.getListener(path);
      if (listener && listener.hasSnapshot) {
        return listener.lastValue;
      }
      const cached = this._cache.get(path);
      if (cached.hit) {
        return cached.value;
      }
    }

    const existingInFlight = this._cache.getInFlight(path);
    if (existingInFlight) {
      return existingInFlight;
    }

    const readPromise = (async () => {
      try {
        const snap = await this._fs.getDoc(this.docRef(id));
        const entity = snapshotToEntity(snap);
        if (!options.skipCache) {
          this._cache.set(path, entity, options.ttlMs);
        }
        return entity;
      } catch (error) {
        logger.error("Repository get failed", {
          action: "repository.get",
          collection: this.collectionName,
          path,
          error
        });
        throw error;
      } finally {
        this._cache.clearInFlight(path);
      }
    })();

    this._cache.setInFlight(path, readPromise);
    return readPromise;
  }

  /**
   * Execute a collection query using Cache-Aside + in-flight coalescing.
   *
   * Accepts a Firestore Query/CollectionReference directly, or a descriptor:
   *   { key: string, query: FirestoreQuery }
   *   { key: string, constraints: QueryConstraint[] }
   *
   * @param {any} querySpec
   * @param {{ cacheKey?: string, bypassCache?: boolean, skipCache?: boolean, ttlMs?: number }} [options]
   * @returns {Promise<Array<T & { id: string }>>}
   */
  async list(querySpec, options = {}) {
    const { firestoreQuery, rawKey } = this._resolveQuerySpec(querySpec, options);
    const cacheKey = this.queryCacheKey(rawKey);

    if (!options.bypassCache) {
      const listener = this._cache.getListener(cacheKey);
      if (listener && listener.hasSnapshot) {
        return listener.lastValue;
      }
      const cached = this._cache.get(cacheKey);
      if (cached.hit) {
        return cached.value;
      }
    }

    const existingInFlight = this._cache.getInFlight(cacheKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const listPromise = (async () => {
      try {
        const snap = await this._fs.getDocs(firestoreQuery);
        const docs = Array.isArray(snap?.docs) ? snap.docs : [];
        const entities = docs.map(snapshotToEntity).filter((item) => item !== null);
        if (!options.skipCache) {
          this._cache.set(cacheKey, entities, options.ttlMs);
          for (const entity of entities) {
            if (entity && entity.id) {
              this._cache.set(this.docPath(entity.id), entity, options.ttlMs);
            }
          }
        }
        return entities;
      } catch (error) {
        logger.error("Repository list failed", {
          action: "repository.list",
          collection: this.collectionName,
          cacheKey,
          error
        });
        throw error;
      } finally {
        this._cache.clearInFlight(cacheKey);
      }
    })();

    this._cache.setInFlight(cacheKey, listPromise);
    return listPromise;
  }

  /**
   * Persist an entity.
   * - When `entity.id` (or `options.id`) is present: upserts via `setDoc(..., { merge })`.
   * - Otherwise: creates a new document via `addDoc(...)`.
   * Invalidates affected cache entries (Cache-Aside write-invalidate).
   *
   * @param {Partial<T> & { id?: string }} entity
   * @param {{ id?: string, merge?: boolean }} [options]
   * @returns {Promise<T & { id: string }>}
   */
  async save(entity, options = {}) {
    if (!entity || typeof entity !== "object") {
      throw new Error("BaseRepository.save requires an entity object");
    }

    const id = options.id ?? entity.id ?? null;
    if (id) {
      const { id: _ignoredId, ...data } = entity;
      const merge = options.merge !== false;
      await this._fs.setDoc(this.docRef(id), data, { merge });
      this._cache.invalidate(this.docPath(id));
      this._cache.invalidateByPrefix(this.queryCacheKey(""));
      return attachEntityId(data, id);
    }

    const docRef = await this._fs.addDoc(this.colRef(), entity);
    this._cache.invalidateByPrefix(this.queryCacheKey(""));
    return attachEntityId(entity, docRef.id);
  }

  /**
   * Apply a partial Firestore update (supports dotted field paths, arrayUnion,
   * arrayRemove, deleteField, serverTimestamp) and invalidate affected caches.
   *
   * @param {string} id
   * @param {Record<string, any>} updates
   * @returns {Promise<void>}
   */
  async update(id, updates) {
    if (!id) {
      throw new Error("BaseRepository.update requires a document id");
    }
    await this._fs.updateDoc(this.docRef(id), updates);
    this._cache.invalidate(this.docPath(id));
    this._cache.invalidateByPrefix(this.queryCacheKey(""));
  }

  /**
   * Delete a document by ID and evict affected cache entries.
   *
   * @param {string} id
   * @returns {Promise<void>}
   */
  async delete(id) {
    if (!id) {
      throw new Error("BaseRepository.delete requires a document id");
    }
    await this._fs.deleteDoc(this.docRef(id));
    this._cache.invalidate(this.docPath(id));
    this._cache.invalidateByPrefix(this.queryCacheKey(""));
  }

  /**
   * Subscribe to real-time updates for a single document by ID.
   * Multiple callers subscribing to the same document path share ONE underlying
   * Firestore onSnapshot listener, which is torn down only when the last caller
   * unsubscribes.
   *
   * @param {string} id
   * @param {(entity: (T & { id: string }) | null) => void} callback
   * @param {{ onError?: (error: Error) => void, ttlMs?: number }} [options]
   * @returns {() => void} unsubscribe function
   */
  subscribe(id, callback, options = {}) {
    if (!id) {
      throw new Error("BaseRepository.subscribe requires a document id");
    }
    const path = this.docPath(id);
    return this._subscribeShared(
      path,
      () => this.docRef(id),
      (snap) => snapshotToEntity(snap),
      callback,
      options
    );
  }

  /**
   * Subscribe to real-time updates for a collection query, deduplicated by `queryKey`.
   * Multiple callers subscribing with the same `queryKey` share ONE underlying
   * Firestore onSnapshot listener.
   *
   * @param {string} queryKey
   * @param {any} firestoreQuery
   * @param {(entities: Array<T & { id: string }>) => void} callback
   * @param {{ onError?: (error: Error) => void, ttlMs?: number }} [options]
   * @returns {() => void} unsubscribe function
   */
  subscribeQuery(queryKey, firestoreQuery, callback, options = {}) {
    const key = this.queryCacheKey(queryKey);
    return this._subscribeShared(
      key,
      () => firestoreQuery,
      (snap) => {
        const docs = Array.isArray(snap?.docs) ? snap.docs : [];
        const entities = docs.map(snapshotToEntity).filter((item) => item !== null);
        for (const entity of entities) {
          if (entity && entity.id) {
            const path = this.docPath(entity.id);
            if (!this._cache.getListener(path)) {
              this._cache.set(path, entity, options.ttlMs);
            }
          }
        }
        return entities;
      },
      callback,
      options
    );
  }

  /**
   * Shared reference-counted listener implementation for both document and query paths.
   *
   * @param {string} key
   * @param {() => any} getRef
   * @param {(snap: any) => any} parseSnap
   * @param {(value: any) => void} callback
   * @param {{ onError?: (error: Error) => void, ttlMs?: number }} [options]
   * @returns {() => void}
   */
  _subscribeShared(key, getRef, parseSnap, callback, options = {}) {
    const subscriber = {
      callback,
      onError: typeof options.onError === "function" ? options.onError : null
    };

    let entry = this._cache.getListener(key);
    if (!entry) {
      entry = {
        subscribers: new Set([subscriber]),
        hasSnapshot: false,
        lastValue: undefined,
        unsubscribe: null
      };
      this._cache.setListener(key, entry);

      const ref = getRef();
      try {
        const unsubscribe = this._fs.onSnapshot(
          ref,
          (snap) => {
            const value = parseSnap(snap);
            entry.hasSnapshot = true;
            entry.lastValue = value;
            this._cache.set(key, value, options.ttlMs);
            for (const sub of [...entry.subscribers]) {
              sub.callback(value);
            }
          },
          (error) => {
            logger.error("Repository listener error", {
              action: "repository.subscribe",
              collection: this.collectionName,
              key,
              error
            });
            for (const sub of [...entry.subscribers]) {
              if (sub.onError) {
                sub.onError(error);
              }
            }
          }
        );
        // Guard against synchronous unsubscribe or dispose triggered inside onSnapshot's first callback.
        if (entry.disposed || entry.subscribers.size === 0) {
          this._cache.deleteListener(key);
          if (typeof unsubscribe === "function") {
            unsubscribe();
          }
        } else {
          entry.unsubscribe = unsubscribe;
        }
      } catch (error) {
        this._cache.deleteListener(key);
        throw error;
      }
    } else {
      entry.subscribers.add(subscriber);
      if (entry.hasSnapshot) {
        subscriber.callback(entry.lastValue);
      }
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      entry.subscribers.delete(subscriber);
      if (entry.subscribers.size === 0) {
        this._cache.deleteListener(key);
        if (typeof entry.unsubscribe === "function") {
          entry.unsubscribe();
        }
      }
    };
  }

  _resolveQuerySpec(querySpec, options = {}) {
    if (!querySpec) {
      const firestoreQuery = this.colRef();
      return {
        firestoreQuery,
        rawKey: options.cacheKey || serializeQueryFallback(firestoreQuery)
      };
    }
    if (querySpec.query) {
      return {
        firestoreQuery: querySpec.query,
        rawKey: options.cacheKey || querySpec.key || serializeQueryFallback(querySpec.query)
      };
    }
    if (Array.isArray(querySpec.constraints)) {
      const firestoreQuery = this._fs.query(this.colRef(), ...querySpec.constraints);
      return {
        firestoreQuery,
        rawKey: options.cacheKey || querySpec.key || serializeQueryFallback(firestoreQuery)
      };
    }
    return {
      firestoreQuery: querySpec,
      rawKey: options.cacheKey || serializeQueryFallback(querySpec)
    };
  }

  /** Number of active underlying Firestore listeners managed by this repository. */
  get activeListenerCount() {
    return this._cache.activeListenerCount();
  }

  /** Number of active subscribers sharing a specific document path. */
  subscriberCountForDoc(id) {
    const entry = this._cache.getListener(this.docPath(id));
    return entry ? entry.subscribers.size : 0;
  }

  /** Number of active subscribers sharing a specific query key. */
  subscriberCountForQuery(queryKey) {
    const entry = this._cache.getListener(this.queryCacheKey(queryKey));
    return entry ? entry.subscribers.size : 0;
  }

  /** Invalidate a single cached document entry. */
  invalidate(id) {
    this._cache.invalidate(this.docPath(id));
  }

  /** Invalidate all cached query results for this repository. */
  invalidateQueries() {
    this._cache.invalidateByPrefix(this.queryCacheKey(""));
  }

  /** Clear in-memory cached entries without tearing down active listeners. */
  clearCache() {
    this._cache.clear();
  }

  /** Tear down all active listeners and clear caches. */
  dispose() {
    this._cache.dispose();
  }
}

export default BaseRepository;
