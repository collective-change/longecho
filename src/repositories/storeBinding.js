/**
 * Pinia store binding bridge for Repositories.
 * Connects a repository's shared subscription (`subscribe` / `subscribeQuery`)
 * to a Pinia store state key, preserving promise-on-first-snapshot semantics
 * and avoiding listener churn when rebinding the same path.
 */
import { logger } from "@/utils/logger";

const storeSubscriptions = new WeakMap(); // store.$state -> Map(stateKey -> unsubscribe)

function getSubscriptionMap(stateObj) {
  let map = storeSubscriptions.get(stateObj);
  if (!map) {
    map = new Map();
    storeSubscriptions.set(stateObj, map);
  }
  return map;
}

/**
 * Bind a repository subscription stream to `store[stateKey]`.
 *
 * Subscribes to the new stream BEFORE unsubscribing the previous one for the
 * same `stateKey`, so rebinding the exact same path keeps the shared Firestore
 * listener alive with zero teardown/recreation churn.
 *
 * @param {any} store Pinia store instance
 * @param {string} stateKey State property name on `store`
 * @param {(onData: (val: any) => void, onError: (err: Error) => void) => (() => void)} startSubscribe
 * @param {{ reset?: boolean }} [options]
 * @returns {Promise<any>} Resolves with the first snapshot value
 */
export function bindRepositoryStream(store, stateKey, startSubscribe, options = {}) {
  const map = getSubscriptionMap(store.$state);
  const prevUnsub = map.get(stateKey);

  if (options.reset === true) {
    store[stateKey] = Array.isArray(store[stateKey]) ? [] : null;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let disposed = false;

    const onData = (value) => {
      if (disposed) return;
      store[stateKey] = value;
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    const onError = (error) => {
      if (disposed) return;
      if (!settled) {
        settled = true;
        reject(error);
      } else {
        logger.error("Repository store binding failed", {
          action: "bindRepositoryStream",
          storeId: store.$id,
          stateKey,
          error
        });
      }
    };

    let nextUnsub;
    try {
      nextUnsub = startSubscribe(onData, onError);
    } catch (error) {
      if (prevUnsub) {
        map.delete(stateKey);
        prevUnsub();
      }
      if (!settled) {
        settled = true;
        reject(error);
      }
      return;
    }

    const wrappedUnsub = () => {
      disposed = true;
      if (typeof nextUnsub === "function") {
        nextUnsub();
      }
    };

    map.set(stateKey, wrappedUnsub);

    // Tear down previous subscription AFTER subscribing to the new one
    // so identical paths keep their shared listener alive.
    if (prevUnsub) {
      prevUnsub();
    }
  });
}

/**
 * Unbind a repository subscription from `store[stateKey]`.
 *
 * @param {any} store Pinia store instance
 * @param {string} stateKey State property name on `store`
 * @param {boolean} [reset=true] Whether to reset state to `[]` or `null`
 */
export function unbindRepositoryStream(store, stateKey, reset = true) {
  const map = getSubscriptionMap(store.$state);
  const unsubscribe = map.get(stateKey);
  if (unsubscribe) {
    map.delete(stateKey);
    unsubscribe();
  }
  if (reset) {
    store[stateKey] = Array.isArray(store[stateKey]) ? [] : null;
  }
}
