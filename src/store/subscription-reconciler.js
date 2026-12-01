// Declarative subscription reconciler.
// Given the desired set of subscriptions ({ key: spec }), it starts missing
// ones, tears down ones no longer desired, and leaves matching ones untouched.
// A spec is compared by `specKey` (default: JSON of spec) so that e.g. a
// different org path counts as a different subscription.
export class SubscriptionReconciler {
  /**
   * @param {(key: string, spec: any) => (() => void)} subscribe starts a listener, returns unsubscribe
   * @param {{ specKey?: (spec: any) => string }} [options]
   */
  constructor(subscribe, options = {}) {
    this._subscribe = subscribe;
    this._specKey = options.specKey || ((spec) => JSON.stringify(spec));
    this._active = new Map(); // key -> { id, unsubscribe }
  }

  get activeKeys() {
    return [...this._active.keys()];
  }

  get size() {
    return this._active.size;
  }

  /** @returns {{ started: string[], stopped: string[], kept: string[] }} */
  reconcile(desired = {}) {
    const result = { started: [], stopped: [], kept: [] };
    for (const [key, entry] of [...this._active]) {
      const want = Object.prototype.hasOwnProperty.call(desired, key)
        ? desired[key]
        : undefined;
      if (want == null || this._specKey(want) !== entry.id) {
        this._active.delete(key);
        entry.unsubscribe();
        result.stopped.push(key);
      }
    }
    for (const [key, spec] of Object.entries(desired)) {
      if (spec == null) continue;
      const id = this._specKey(spec);
      if (this._active.has(key)) {
        result.kept.push(key);
        continue;
      }
      this._active.set(key, { id, unsubscribe: this._subscribe(key, spec) });
      result.started.push(key);
    }
    return result;
  }

  /** Tear down everything (e.g. on sign-out or store disposal). */
  dispose() {
    return this.reconcile({});
  }
}
