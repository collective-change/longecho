# Design-patterns assessment (todo462)

Scope: `src/` (Vue/Vuex client) and `functions/src/` (Cloud Functions). Method: size and
churn survey of modules, then reading the ones with provider-, tier- or store-specific
branching. This is a first-pass audit, not an exhaustive one.

## Top 3 candidates

| # | Module | Pattern | Why |
|---|--------|---------|-----|
| 1 | `functions/src/ai/providers.ts` (+ `draftModel.ts`, `draftAction.ts`) | Adapter / Facade | Vendor SDK and HTTP quirks were duplicated per reply kind (`draft` vs `draftAction`) in each adapter; adding a reply kind meant copy-pasting ~50 lines per vendor. **Reference implementation done in this PR.** |
| 2 | `functions/src/ai/starterAllowance.ts` (~41 KB), `usageMetering.ts`, `billing/lemonSqueezy.ts` | Strategy | Tier allowances (`TIER_AI_ALLOWANCES`, verified/unverified starter limits), margin-guard ceilings and per-model pricing (`ClaudePricingConfig`) are constants plus conditionals inside one file that also does Firestore transactions and an `onCall` handler. Rules are not swappable or testable apart from I/O. |
| 3 | `src/store/store-model.js` (~38 KB), `store-actions.js`, `store-calculator.js`, `firestore-bind.js` | Repository / Reconciler | Stores call Firestore bind/snapshot APIs directly (`firestore-bind.js`, `store-model.js`, `store-actions.js`, `store-calculator.js`, `store-chats.js`) and each hand-rolls listener lifecycle. No single owner for "one reader per fact". |

Also noted, not prioritised: `src/workers/calcWorker.js` (~95 KB) mixes the mathjs
evaluation engine with message routing (Strategy candidate for calculation phases).

## Proposed patterns and boundary contracts

### 1. Adapter (AI providers) — implemented
- Contract: `Adapter { draft, draftAction, test }` in `providers.ts`. Core code
  (`draftModel`, `draftAction`) imports only `adapterFor()` and the types.
- Vendor concerns that must stay inside an adapter: SDK/HTTP calls, stop-reason and
  HTTP-status mapping to `ProviderReplyError`, usage normalisation to `Usage`.
- Each adapter has one private `complete()` that performs the vendor call for any reply
  kind; public methods only choose schema and parse. Shared `parseStructured()` does
  fence-stripping and schema validation.

### 2. Strategy (tiers, pricing)
- Contract: `AllowancePolicy { limitFor(ctx): number }` and
  `PricingStrategy { costUsd(usage): number }`, selected by a registry keyed by tier /
  model id. Pure functions; no Firestore, no clock (inject `now`).
- `evaluateAiAllowance` becomes a lookup plus a call.

### 3. Repository / Cache-Aside (Firestore)
- Contract: `XRepository { get(id), list(query), save(entity), subscribe(id, cb) }`.
  Stores depend on the interface; the Firestore implementation owns an in-memory
  cache keyed by path and de-duplicates concurrent reads and listeners.
- Reconciler: a `Reconciler` per bound collection compares desired subscriptions
  (derived from current org/route) with active ones and subscribes/unsubscribes to
  converge; no store calls bind/unbind directly.

## Follow-up scopes (each its own PR)

1. **Pricing/allowance strategies**
   - Boundary: extract pure policy modules from `starterAllowance.ts` and
     `usageMetering.ts`; I/O and `onCall` handlers stay put.
   - Acceptance: existing `starterAllowance.test.ts`, `ai.test.ts` pass unchanged; new
     unit tests for each strategy without Firestore mocks; no tier/model literal
     branching left in handlers.
2. **Billing adapter** (`lemonSqueezy.ts`)
   - Boundary: `BillingProvider` interface (checkout, webhook-verify, subscription
     status) with Lemon Squeezy as one implementation; webhook payloads mapped to domain
     events at the edge.
   - Acceptance: `lemonSqueezy.test.ts` passes; core billing logic imports no vendor
     field names.
3. **Client repositories**
   - Boundary: start with `chats` (smallest, `store-chats.js`), then `orgs`, then model.
   - Acceptance: store tests pass; Firestore imports confined to `src/repositories/`
     (enforce with an ESLint `no-restricted-imports` rule); a test proves two readers of
     one path produce one listener.
4. **Subscription reconciler** — after 3; replaces `firestore-bind.js` ad-hoc
   lifecycle. Acceptance: tests show repeated reconcile with the same desired state is
   a no-op, and org switch tears down stale listeners.
5. **calcWorker split** — separate engine from message routing. Acceptance: calc
   regression tests identical output.

## Verification of this PR
Only `providers.ts` changed behaviourally-neutral: public exports (`adapterFor`,
`parseReply`, `parseActionReply`, `ProviderReplyError`, model lists) and request
payloads are unchanged. Cloud Functions tests and `tsc` are run before merge.
