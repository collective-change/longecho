// Zero-dependency finite-state-machine harness (todo461).
//
// A machine is a frozen transition table. Transitions are pure functions:
// transition(machine, state, event, payload, now) -> { ok, state, ... } and
// never mutate or throw. States that are "active" (non-terminal work in
// flight) are declared `lease: true`; entering or staying in one requires a
// live lease { owner, heartbeatAt, ttlMs } so abandoned work can be detected.

export function isValidLease(lease) {
  return (
    !!lease &&
    typeof lease.owner === "string" &&
    lease.owner.length > 0 &&
    Number.isFinite(lease.heartbeatAt) &&
    Number.isFinite(lease.ttlMs) &&
    lease.ttlMs > 0
  );
}

export function makeLease(owner, now, ttlMs) {
  return Object.freeze({ owner, heartbeatAt: now, ttlMs });
}

export function heartbeat(lease, now) {
  return Object.freeze({ ...lease, heartbeatAt: now });
}

export function isLeaseLive(lease, now) {
  return isValidLease(lease) && now < lease.heartbeatAt + lease.ttlMs;
}

export function isLeaseExpired(lease, now) {
  return isValidLease(lease) && !isLeaseLive(lease, now);
}

function normalize(entry) {
  return typeof entry === "string" ? { target: entry } : entry;
}

/**
 * def: { id, initial, states: { name: { on: { EVENT: "target" | { target, guard(payload, now) } }, lease?: true } } }
 * A state with no `on` entries is terminal.
 */
export function createMachine(def) {
  const names = Object.keys(def.states);
  if (!names.includes(def.initial)) {
    throw new Error(`${def.id}: unknown initial state ${def.initial}`);
  }
  const eventSet = new Set();
  for (const name of names) {
    const on = def.states[name].on || {};
    for (const [event, entry] of Object.entries(on)) {
      eventSet.add(event);
      const { target } = normalize(entry);
      if (!names.includes(target)) {
        throw new Error(`${def.id}: ${name} --${event}--> unknown state ${target}`);
      }
    }
  }
  const states = Object.freeze(names);
  const events = Object.freeze([...eventSet]);

  const machine = {
    id: def.id,
    initial: def.initial,
    states,
    events,
    isState: (s) => states.includes(s),
    isTerminal: (s) => states.includes(s) && Object.keys(def.states[s].on || {}).length === 0,
    needsLease: (s) => !!(def.states[s] && def.states[s].lease),
    // events that are structurally defined for a state (ignores guards)
    eventsFrom: (s) => (machine.isState(s) ? Object.keys(def.states[s].on || {}) : []),
    transition(state, event, payload = {}, now = 0) {
      if (!machine.isState(state)) {
        return { ok: false, reason: "unknown_state", from: state, event };
      }
      const entry = (def.states[state].on || {})[event];
      if (!entry) return { ok: false, reason: "illegal_transition", from: state, event };
      const { target, guard } = normalize(entry);
      if (guard && !guard(payload, now)) {
        return { ok: false, reason: "guard_failed", from: state, event };
      }
      if (def.states[target].lease && !isLeaseLive(payload && payload.lease, now)) {
        return { ok: false, reason: "lease_required", from: state, event };
      }
      return { ok: true, from: state, event, state: target };
    },
    can: (state, event, payload, now) => machine.transition(state, event, payload, now).ok,
    // throws on illegal transitions: for store write paths
    assertTransition(state, event, payload, now) {
      const r = machine.transition(state, event, payload, now);
      if (!r.ok) {
        throw new Error(`${def.id}: ${r.reason} (${String(state)} --${event}-->)`);
      }
      return r.state;
    }
  };
  return Object.freeze(machine);
}

// Returns the first present (non-null) timestamp key that is the earliest, so
// competing terminal artifacts resolve deterministically.
export function earliest(artifacts, keys) {
  let best = null;
  for (const k of keys) {
    const v = artifacts[k];
    if (Number.isFinite(v) && (best === null || v < best.at)) best = { key: k, at: v };
  }
  return best;
}
