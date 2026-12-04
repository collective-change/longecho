# `longecho-offline` Private Repository Architecture Blueprint & Deferred Milestone Gate (todo635)

- **Status**: `DEFERRED` (Gated — do **not** create or initialize repository until milestone is met)
- **Target Repository**: `collective-change/longecho-offline` (`visibility: private`)
- **Recorded By**: Ted (2026-12-04)
- **Schema Version**: `1` (`LONGECHO_OFFLINE_SCHEMA_VERSION`)
- **Feature Flag**: `longechoOfflineRepoGate` (ships dark: `enabled: false, default: false` in `src/utils/featureFlags.js`)
- **Machine-Checkable Contract**: `src/utils/longechoOfflineGate.js`
- **Gated Initializer CLI**: `scripts/init-longecho-offline.mjs`

---

## 1. Backlog Gating Condition (Trigger / Unblock Rule)

> **Unblock Condition**: `payingCustomerCount >= 1`

This repository does **NOT** need to be built right away. Initialization and active engineering on `longecho-offline` are **deferred** and will be activated **ONLY** after Longecho acquires its first cohort of paying customers:

- **Metric**: `payingCustomerCount` (verified active paid organizations).
- **Threshold**: `>= 1`.
- **Excluded Tiers**: `community`, `free`, `trial`, `internal`, and `test` organizations do **not** count toward the milestone.
- **Fail-Closed Discipline**: Missing, negative, non-integer, or unverified metrics always keep the gate in `deferred` state and prevent skeleton creation.

---

## 2. Architecture Invariants

1. **Strict Repository Segregation (Zero Premature Leaks)**
   - `collective-change/longecho-offline` **must** be created with `visibility: "private"`.
   - Must remain completely segregated from public repositories (`collective-change/longecho` and `collective-change/longecho-marketing`) — zero private engine code, Wasm/Worker local solver internals, or direct BYOK adapters may be committed to public repos or nested inside a public repo checkout.
2. **Three Core Local-First / BYOK Subsystems**
   - **`local-file-storage` (`src/storage/`)**: Versioned local file-based storage (File System Access API / OPFS / portable encrypted JSON-ZIP vaults) plus self-contained offline HTML/Markdown report packages (Pillar I §1.3 Human-Readable Data Sovereignty).
   - **`client-wasm-worker-solver` (`src/solver/`)**: Deterministic, zero-server WebAssembly / Web Worker calculation engine for system-dynamics simulation, NPV discounting, and quadratic leverage (`net² / [C · (C + E)]`).
   - **`direct-byok-providers` (`src/byok/`)**: Direct browser/local connections to user-configured AI providers (Anthropic or OpenAI-compatible endpoints) using user-held keys. Zero server key relay, zero cross-tenant training (Pillar III §3.1), protected by circuit breakers, 15s timeouts, and exponential backoff with full jitter.
3. **Strategic Purpose**
   - **Graceful Exit Guarantee**: Ensures any organization can export and continue operating their strategic models indefinitely offline with zero vendor lock-in.
   - **Enterprise On-Premise Offering**: Provides the architectural foundation for future air-gapped or self-hosted enterprise deployments once paying customer demand validates investment.

---

## 3. Deferred Repository Skeleton Manifest

The following skeleton will be materialized **only when** `payingCustomerCount >= 1` and all segregation checks pass:

```text
longecho-offline/                 # Private repo (outside any public repo checkout)
├── .gitignore                    # Blocks .env*, secrets, keys, tokens, local DBs
├── package.json                  # private: true, schemaVersion: 1, todo635 metadata
├── README.md                     # Confidential banner, purpose, segregation rules
├── docs/
│   └── ARCHITECTURE.md           # Subsystem contracts & resilience invariants
├── src/
│   ├── storage/README.md         # local-file-storage boundary
│   ├── solver/README.md          # client-wasm-worker-solver boundary
│   └── byok/README.md            # direct-byok-providers boundary
└── test/
    └── README.md                 # Numerical parity, migration & fault-tolerance suite
```

---

## 4. Production Engineering Readiness

- **Observability**: Gate evaluations emit structured logs via `src/utils/logger.js` with correlation `traceId` propagation (zero raw `console.log`).
- **Data Safety**: Contract and generated `package.json` metadata carry `schemaVersion: 1` for forward-compatible expand/contract evolution.
- **Idempotency**: Both gate evaluation and skeleton materialization carry deterministic idempotency keys (`todo635:longecho-offline:v1:*`) and never overwrite existing files on repeated runs.
- **Resilience**: Fail-closed gate validation; blueprint specifies `timeoutMs: 15000`, `maxAttempts: 3`, full-jitter backoff, and circuit-breaker thresholds (`5` consecutive failures) for future BYOK provider calls.
- **Safe Rollout**: Gated behind `longechoOfflineRepoGate` (default `false` in `src/utils/featureFlags.js`) so continuous deployment to `master` introduces zero runtime side effects.

---

## 5. Activation Runbook (Only After `payingCustomerCount >= 1`)

1. Verify at least 1 active paying customer exists in production billing records (excluding `community`, `free`, `trial`, `internal`, and `test`).
2. Confirm gate status (read-only dry run):
   ```bash
   node scripts/init-longecho-offline.mjs --paying-customers 1 --dry-run --json
   ```
3. Materialize the private skeleton into a segregated directory outside `longecho` / `longecho-marketing`:
   ```bash
   node scripts/init-longecho-offline.mjs \
     --paying-customers 1 \
     --target-dir /path/to/private-workspace/longecho-offline \
     --visibility private \
     --remote-url https://github.com/collective-change/longecho-offline.git
   ```
4. Create the private GitHub repository `collective-change/longecho-offline` (`--private`), verify visibility is `PRIVATE` before pushing, and enable `longechoOfflineRepoGate` if integrating client export handoff.
