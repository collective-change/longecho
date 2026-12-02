# aiUsage day-count projection (todo445)

Scheduled `publishAiUsageDays` (mipa-2, hourly) writes `projections/aiUsage` in the
`longecho-ops` project:

    { distinctDays, days: ["YYYY-MM-DD"], rowCount, updatedAt, source: "mipa-2" }

It is a projection: dates and counts only, no org ids, tokens or costs.
The function authenticates to longecho-ops with the secret `OPS_PROJECTION_WRITER_KEY`
(a longecho-ops service account limited to writing `projections/*`).

## Consumer: `hermes/scripts/metric-ai-usage-days.mjs`
`hermes/` is gitignored (not in this repo), so the repoint is applied there by hand:
read `projections/aiUsage` from `longecho-ops` with the ops SA and print `distinctDays`.
It must never load `mipa/service-account.json`. Check:
`grep -rl "mipa/service-account.json" hermes/scripts` returns nothing.

## Deploy
`publishAiUsageDays` deploys safely without secret binding until `OPS_PROJECTION_WRITER_KEY`
is provisioned in Secret Manager and `ENABLE_OPS_PROJECTION_SECRET=true` is set in
`functions/.env` (or the `FUNCTIONS_ENV_FILE` repository variable in GitHub Actions).
To enable publishing:
1. `firebase functions:secrets:set OPS_PROJECTION_WRITER_KEY`
2. Set `ENABLE_OPS_PROJECTION_SECRET=true` in `functions/.env` / `FUNCTIONS_ENV_FILE`, then deploy (merge to `master`).
