# AI cost optimization and DeepSeek V4.1 Flash evaluation (todo476)

Status: assessment and first implementation step. Principle: script-first. Call an LLM only for genuine reasoning, never for work we can compute locally.

> Figures for DeepSeek below come from one web-search summary of DeepSeek's pricing page. Confirm them on the official page and benchmark on Mipa prompts before any rollout. Competitor prices are not re-verified here. They are marked "check".

## 1. Audit of AI invocation points

| Entry point | File | Trigger | Model path | Notes |
|---|---|---|---|---|
| `draftModel` (callable) | `functions/src/ai/draftModel.ts` | User turn in "Draft my model": question round, model draft, or parser repair | Org BYO provider, else system provider | Largest prompts. `SYSTEM_PROMPT` (in the ~66 KB `prompt.ts`) plus the full node collection as context. Multi-turn, with history in `aiDrafts`. |
| `draftAction` (callable) | `functions/src/ai/draftAction.ts` | `AddAction.vue`, an idea turned into an action with impacts | Same | Single turn, so cheaper than `draftModel`. |
| `setAiSettings` | `aiSettings.ts` | Admin connects a provider | Org's key | One `test()` call with `max_tokens: 5`. Negligible. |
| `getAiAllowanceStatus` | `starterAllowance.ts` | Client reads quota | None | No LLM call. Reads 5-6 Firestore docs. |
| Client | `src/components/Actions/Modals/AddAction.vue` | Calls the callables | None | No browser-side model calls. |

Cost control already in place: starter credit reservation and settlement (`withAiCreditProtection`), monthly global and org ceilings, a BYO monthly call limit, refunds on failure, and Anthropic `cache_control: ephemeral` on the system prompt.

Findings:
- **Hard-coded system model.** `getSystemAiProvider()` chose only `claude-haiku-5-5` or `gpt-4o-mini`. Changing models needed a code deploy. Fixed in this change (section 2).
- **Prompt cost is dominated by input.** The static system prompt is large and the whole model is re-sent on every turn. Input caching and context trimming matter more than output limits.
- **Prompt caching is Anthropic-only.** The OpenAI-compatible adapter sends no cache hints. DeepSeek caches prefixes automatically, so a stable prefix (system prompt first, volatile context last) is enough.
- **Deterministic work.** Repair rounds go to the LLM even when the fault is mechanical (see 4.2).

## 2. Environment-driven model configuration (implemented)

`getSystemAiProvider()` in `functions/src/ai/starterAllowance.ts` now reads `functions/.env`:

| Variable | Meaning | Default when unset |
|---|---|---|
| `AI_MODEL_PROVIDER` | `anthropic` or `openai-compatible` | Existing key-based auto-detection |
| `AI_MODEL_NAME` | Provider model id | `DEFAULT_SYSTEM_*_MODEL` |
| `AI_MODEL_BASE_URL` | Endpoint (openai-compatible only) | `https://api.openai.com/v1` |

The API key stays in the `SYSTEM_AI_PROVIDER_KEY` secret and never goes in `.env`. Behaviour is unchanged when the variables are unset, so the rollout is safe by default. Rolling back means unsetting the variables and redeploying. Unit tests cover the override and the fallback.

The `DEFAULT_SYSTEM_*` constants in `providers.ts` remain as fallbacks, and `RECOMMENDED_*_MODELS` is the list the settings UI suggests. Neither blocks `AI_MODEL_NAME`.

Follow-ups, not in this change:
- Add `AI_MODEL_TEMPERATURE`, `AI_MODEL_MAX_OUTPUT_TOKENS` and `AI_MODEL_TIMEOUT_MS`.
- Run `AI_MODEL_BASE_URL` through `isAllowedEndpoint` in `providers.ts`.
- Read the per-entry-point model (cheap model for questions, strong model for the final draft) from env.

## 3. DeepSeek V4.1 Flash assessment

| Property | DeepSeek V4.1 Flash (per search summary, verify) | Current system default |
|---|---|---|
| Input, cache miss | $0.15 per 1M off-peak, $0.30 peak | check Claude Haiku and GPT-4o-mini prices |
| Input, cache hit | $0.003 per 1M off-peak, $0.006 peak | Anthropic cache reads are billed at a fraction of base input |
| Output | $0.60 per 1M off-peak, $1.20 peak | check |
| Context window | about 1M tokens | well beyond Mipa's needs |
| JSON output | Supported | OpenAI adapter already uses `response_format` |
| Peak hours | Mon-Fri 01:00-04:00 and 06:00-10:00 UTC | n/a |

- **Compatibility.** DeepSeek exposes an OpenAI-compatible API, so the existing `OpenAiCompatibleAdapter` should work with only env changes. No new SDK. Verify three things: whether `response_format: json_schema` is accepted or only `json_object`, how reasoning-mode output is returned, and the `max_tokens` field name.
- **Cost.** A rough estimate for one model draft with 20k input tokens (85% cache hits) and 4k output tokens, off-peak, is about 20k × (0.85 × $0.003 + 0.15 × $0.15) / 1M + 4k × $0.60 / 1M ≈ $0.0005 + $0.0024 ≈ **$0.003 per draft**. Peak hours roughly double it. This is an estimate, not a measurement.
- **Latency.** No measured numbers. Benchmark p50 and p95 on real prompts. Flash-class models are normally fast, and the function timeout is 300 s.
- **Quality.** Unproven for Mipa's prompts, which need valid mathjs formulas and consistent factor graphs. Run an evaluation before switching (4.5).
- **Data governance.** Content is sent to a China-hosted API. For Tzu Chi organizations this needs an explicit decision and a notice in the privacy copy. Restrict DeepSeek to the system starter tier. Orgs keep the option to bring their own provider.
- **Recommendation.** Use it as a starter-tier candidate behind a flag, and A/B it against the current default on the golden set. Roll out only if the validity rate is within about 3 points of the baseline.

## 4. Roadmap, ordered by value per effort

1. **Stable prompt prefix.** Put the static system prompt and the model context first, and the new user turn last. This raises automatic cache hits on DeepSeek and on OpenAI. Effort is small. Check cache hit rate in the usage logs.
2. **Deterministic pre-filtering and repair.** Validate the reply locally (mathjs parse, unknown factor names, cycles) and auto-fix mechanical faults such as trailing whitespace, a renamed short name, or unit typos, with no LLM call. Only ask the model again with a minimal diff of the errors. Skip the "question round" when the user's prompt already names an org and a goal.
3. **Prompt minification and context trimming.** Send only factor names, short names, formulas and units, with no descriptions or UI metadata. For `draftAction`, send only the factors the idea text matches (keyword or embedding-free token overlap), plus one hop of neighbours. Trim history to the last N turns plus a summary. Target a 30-50% input cut. Measure it as tokens per call from `usageMetering`.
4. **Semantic and exact caching.** Key: a hash of the model version, the prompt version and the normalized idea text. Value: the validated reply, stored in Firestore with a TTL of 24h. Caching only exact normalized matches avoids wrong answers. Add a similarity cache only after exact-match hit rates justify it. Cached replies must be charged at weight 0 and flagged in the usage rows.
5. **Tiered quota limits.** Split the starter weights between cheap and strong models and set them from measured cost, not from the todo355 assumptions. Add a per-user daily cap and a hard cap on `max_output_tokens` per entry point. Keep the existing global and org ceilings. When the ceiling is reached, degrade to the cheap tier before refusing.
6. **Model routing.** Questions and repairs go to the cheap model. The final model draft goes to the stronger one if the evaluation shows it matters. This needs the per-entry-point env vars from section 2.
7. **Evaluation harness.** Build a golden set of 20-30 real prompts. Score parse validity, simulation success and reviewer rating for each candidate model. This is the gate for any model switch.

Metrics to track from the existing usage rows: tokens in and out per entry point, cache hit rate, repair rate, cost per accepted draft, and p95 latency.

## 5. Production engineering checklist

- **Observability:** the existing structured logger is used. Log the resolved provider and model name, never the key.
- **Data safety:** no schema change in this change. The cache in 4.4 needs a versioned doc.
- **Idempotency:** unchanged. Cache writes use deterministic keys.
- **Resilience:** the adapters keep their timeouts and retries. Add a circuit breaker if DeepSeek becomes the default.
- **Safe rollout:** defaults are unchanged. The model switches only when `AI_MODEL_*` is set, so enabling it is a config change and rollback is unsetting it.
