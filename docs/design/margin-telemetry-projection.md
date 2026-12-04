# Gross Margin & Resource Consumption Telemetry Projection (todo639)

## Purpose
Provides private operational visibility into Longecho's unit economics against the **80% gross margin target** without exposing any internal cost telemetry on public or marketing surfaces (`longecho.app` / `www.longecho.app`).

## Architecture Boundary
1. **Producer (`mipa-2` Cloud Function)**: `publishMarginTelemetry` (`functions/src/ops/marginTelemetryProjection.ts`, hourly schedule) performs bounded queries across `orgs`, `aiUsage`, and `orgUsageBuckets` for the current UTC month, computes versioned (`schemaVersion: 1`) gross margin & anomaly telemetry, and publishes ONLY the sanitized projection to the private `longecho-ops` Firestore project at `projections/marginTelemetry` using `OPS_PROJECTION_WRITER_KEY`.
2. **CLI Query / Snapshot Sync (`scripts/margin-telemetry-query.mjs`)**: Reads `projections/marginTelemetry` from `longecho-ops` (never holds a `mipa-2` credential) and optionally writes `%LOCALAPPDATA%/hermes/state/margin-telemetry.json` atomically.
3. **Consumer (`longecho-ops/dashboard/`)**:
   - `longecho-ops/dashboard/margin-telemetry.mjs` computes/loads the live Gross Margin gauge, Monthly Provider Burn Rate vs. Customer Credit Consumption, and Organization-Level High-Consumption Alert Monitor.
   - `longecho-ops/dashboard/cockpit-data.mjs` merges `grossMarginTelemetry` into `/api/business`.
   - `longecho-ops/dashboard/index.html` renders the Executive Business Dashboard widgets.

## Metrics & Thresholds
- **Gross Margin Target**: `80%` (`healthy >= 80%`, `warning 65%..79.99%`, `critical < 65%`, `pre_launch` when recognized revenue is `$0`).
- **Credit Valuation**: `1 Credit = $0.01 USD`.
- **Provider Burn Components**:
  - **LLM Tokens**: Live token USD from `aiUsage` (`costUsd`, fallback via `computeUsageCostUsd`).
  - **Firestore Ops**: GCP billable reads (`$0.036/100k`), writes (`$0.108/100k`), deletes (`$0.012/100k`) above daily free tier.
  - **Storage**: GCP Firestore storage (`$0.18/GB-month`) above per-org `50 MB` free baseline.
- **Organization Anomaly Triggers**:
  - `spike_multiplier`: 24h credits >= `3.0x` (warning) / `5.0x` (critical) rolling daily baseline (min 25 credits).
  - `spike_zscore`: peer z-score >= `2.5` (warning) / `3.5` (critical).
  - `high_monthly_burn`: >= `2,500` credits or `$5` cost (warning) / >= `10,000` credits or `$20` cost (critical).
  - `margin_erosion`: org gross margin < `70%` (warning) / < `50%` (critical) with provider cost >= `$0.25`.
  - `firestore_ops_spike`: >= `100,000` ops (warning) / >= `500,000` ops (critical).
  - `storage_overage`: >= `250 MB` (warning) / >= `1 GB` (critical).

## Production Engineering Invariants
- **Observability**: Structured logging via `logger` with `runWithContext` correlation `traceId`.
- **Data Safety**: `schemaVersion: 1` versioned projection payload; expand-only fields.
- **Idempotency**: Deterministic hourly `executionKey` (`margin-telemetry:{YYYY-MM}:{YYYY-MM-DDTHH}`).
- **Resilience**: `CircuitBreaker` (timeout + failure threshold) wrapped in `withRetry` exponential backoff with full jitter.
- **Safe Rollout**: Gated behind `grossMarginTelemetry` feature flag and `ENABLE_OPS_PROJECTION_SECRET=true` secret binding guard.
