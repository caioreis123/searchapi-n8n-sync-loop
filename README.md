# searchapi-n8n-sync-loop

An unattended, self-verifying AI loop that detects OpenAPI-to-n8n drift against `SearchApi/n8n-nodes-searchapi`, generates or updates TypeScript engine code and tests via OpenRouter (CI/API) or Claude Code CLI (local subscription), verifies changes against the target repo's gates, and opens a Draft PR on a fork.

> **Deep-dive write-up:** [Stop Asking LLMs to Write Boilerplate: A Self-Verifying OpenAPI Sync Loop](https://caioreis123.com/blog/searchapi-n8n-sync-loop/)

## Why Deterministic-First + Two-Tier Model Routing

Most of the work—discovering engines, caching OpenAPI specs, sanitizing descriptions, and diffing parameters—needs zero LLM tokens (`npm run detect` costs `$0`). The LLM is invoked only when drift exists, scoped to a single engine per run:

- **Primary tier (`openai/gpt-6-luna`):** Fast, ultra-low-cost first generation pass (`5/5` attempt-1 pass rate, `5/5` group match, `$0.0007`/engine, `12.0s`/engine in the 4-provider benchmark) with prompt caching (`cache_control: { type: 'ephemeral' }`) on the system prompt; also handles the first v3 repair retry when `MAX_RETRIES >= 2`.
- **Escalation tier (`anthropic/claude-sonnet-4.5`):** Triggered automatically only on the final retry (or retry 1 when `MAX_RETRIES=1`) if deterministic verification gates still fail, staying strictly in v3 JSON `EnginePlan` mode (`ENGINE_PLAN_SCHEMA`, no raw-code LLM fallback) while receiving the exact gate failure output to repair the plan.

## 6-Stage Architecture

```text
  [1. Discover & Parse] ──▶ [2. Zero-LLM Drift] ──▶ [3. OpenRouter LLM]
   searchapi.io/openapi      nodes/SearchApi/         GPT-6 Luna (attempt 1)
   ETag cache + sanitize     engines/*.ts diff        Sonnet 4.5 (retries)
                                                            │
  [6. Replay Evals]         [5. Draft PR Handoff] ◀── [4. Apply & Verify]
   5 real engines x          Target FORK_REPO only     Allowlisted paths +
   2 models -> scorecard.md  + audit-logs/*.json       10 checks (3 LLM-response + 6 code + live smoke)
```

1. **Discovery & Sanitized Parsing (`src/openapi/`):** Scrapes public engine slugs from `https://www.searchapi.io/docs/google`, fetches `https://www.searchapi.io/openapi/<engine>.yaml` with `If-None-Match` ETag caching into `.cache/openapi/`, and strips untrusted instruction patterns from descriptions.
2. **Zero-LLM Drift Detection (`src/detector/`):** Scans `nodes/SearchApi/engines/*.ts` for `routing.request.qs` keys and diffs against parsed OpenAPI specs to report `missingEngines` and `parameterDrift`.
3. **LLM Adapter & Prompt Builder (`src/llm/`):** Selects `OpenRouterClient` (`LLM_PROVIDER=openrouter`, `/chat/completions` with temperature `0` and JSON response format) or `ClaudeCliClient` (`LLM_PROVIDER=claude-cli`, `claude -p --output-format json` with tools and MCP disabled), injecting 2 sibling engine reference files, catalog files (`index.ts`, `groups.ts`, `actions.ts`), and `test/bing-pagination.test.mjs`.
4. **Least-Privilege Applier & Verification Gates (`src/generator/validate-plan.ts`, `src/runner/apply.ts`, `src/runner/verify.ts`, `src/runner/live-smoke.ts`):**
   - Before writing any files in `plan` mode, runs 3 deterministic LLM-response validation checks: `catalog-group` (prefix-to-group mapping and camelCase/collision/duplication checks), `omit-when-zero` (blocks `omitWhenZero: true` when `0` is valid), and `ux-quality` (rejects empty/snake_case/placeholder labels, missing `collectionDisplayName`, and single-bucket sprawl across distinct parameter families).
   - Path allowlist restricts writes strictly to:
     - `nodes/SearchApi/engines/<engine>.ts`
     - `nodes/SearchApi/engines/index.ts`
     - `nodes/SearchApi/shared/groups.ts`
     - `nodes/SearchApi/shared/actions.ts`
     - `test/<engine>.test.mjs`
   - Runs 6 generated-code validation checks: pre-write TypeScript AST safety (`ast-safety`, blocking unsafe imports/calls before disk write and re-checked in `verify.ts`), `check:enums --strict` (with an isolated `OPENAPI_DIR`), `npm run lint`, `npm run build`, `npm test` (inside a hardened `--network=none --read-only` Docker sandbox), and `openapi-parity`.
   - Runs the 10th check (`live-api-smoke`, `src/runner/live-smoke.ts`) after all 9 offline checks pass when `SEARCH_API_KEY` is configured: sends a controlled `GET https://www.searchapi.io/api/v1/search` request with `Authorization: Bearer <SEARCH_API_KEY>` (never exposed to `verify.ts` child-process `env`, URLs, logs, or PR bodies), verifies `HTTP 200` and `search_metadata.status === 'Success'`, flags stale OpenAPI YAML parameters (`HTTP 400/422` failure or missing `search_parameters` echo warnings), skips cleanly when `SEARCH_API_KEY` is unset or a required ID parameter (`data_id`, `place_id`, `asin`, `video_id`) lacks a deterministic sample, and appends a `## Live API Smoke Evidence` section to the Draft PR description.
5. **Repair Loop & Draft PR Handoff (`src/runner/loop.ts`, `src/handoff/pr.ts`):** Retries up to `MAX_RETRIES` (default `2`) strictly in v3 JSON `EnginePlan` mode (`ENGINE_PLAN_SCHEMA`), escalating only the model to `OPENROUTER_ESCALATION_MODEL` on the final retry (no raw-code LLM fallback), writes JSON telemetry to `audit-logs/run-<timestamp>.json`, and opens a Draft PR on `FORK_REPO` via `gh` (never upstream).
6. **Replay Evals (`src/evals/`):** Strips existing engines in isolated git worktrees and replays generation across models (configurable via `--models` or `EVAL_MODELS`) to measure gate pass rate, `Group Match`, parameter recall/precision, attempts, cost, and latency.

## Example: What the LLM Actually Outputs (`EnginePlan` JSON)

The LLM never writes TypeScript, imports, or unit tests directly. Instead, it returns a compact JSON object matching `ENGINE_PLAN_SCHEMA` (`src/generator/plan-schema.ts`):

```json
{
  "summary": "Add DuckDuckGo News Search operation to the DuckDuckGo group.",
  "riskFlags": [],
  "resourceDisplayName": "DuckDuckGo News",
  "catalog": {
    "groupValue": "duckduckgo",
    "groupName": "DuckDuckGo",
    "action": "Search DuckDuckGo News",
    "description": "Search news articles via DuckDuckGo News"
  },
  "params": [
    {
      "name": "q",
      "displayName": "Search Query",
      "description": "The search query for news articles",
      "bucket": "top",
      "collectionDisplayName": null,
      "placeholder": "e.g. climate tech",
      "omitWhenZero": false,
      "optionLabels": null
    },
    {
      "name": "locale",
      "displayName": "Locale",
      "description": "Region and language code for news results",
      "bucket": "localization",
      "collectionDisplayName": "Localization",
      "placeholder": null,
      "omitWhenZero": false,
      "optionLabels": null
    },
    {
      "name": "time_period",
      "displayName": "Time Period",
      "description": "Filter news articles by publication window",
      "bucket": "filters",
      "collectionDisplayName": "Filters",
      "placeholder": null,
      "omitWhenZero": false,
      "optionLabels": [
        { "value": "last_day", "label": "Last Day" },
        { "value": "last_week", "label": "Last Week" },
        { "value": "last_month", "label": "Last Month" }
      ]
    }
  ]
}
```

From this small JSON payload (~300–600 output tokens, `~$0.0007` on `openai/gpt-6-luna`), the deterministic generator (`src/generator/emit-engine.ts`, `src/generator/emit-test.ts`, `src/runner/apply.ts`) emits:

- `nodes/SearchApi/engines/duckduckgo_news.ts` — full n8n `INodeProperties[]` definition with `routing.request.qs`, shared enum helpers, and docs notice
- `test/duckduckgo_news.test.mjs` — zero-LLM unit test verifying v1/v2 catalog wiring and 100% OpenAPI parameter routing
- Idempotent patches to `index.ts`, `groups.ts`, and `actions.ts`

## Safety Controls

| Control | Env Var | Default | Behavior |
|---|---|---|---|
| **Kill Switch** | `LOOP_ENABLED` | `false` | Aborts `run` immediately before any network or LLM call unless set to `'true'`. |
| **Hard Budget Cap** | `MAX_COST_USD` | `0.50` | Aborts before issuing an LLM request (and immediately after any response) once `spentUsd >= effectiveCapUsd`. |
| **100× Cost Spike Cap & Alerting** | `COST_SPIKE_MULTIPLIER`, `BASELINE_COST_USD`, `COST_ALERT_WEBHOOK_URL` | `100`× baseline, `""` | Caps the run at `min(MAX_COST_USD, multiplier × median baseline)` using `metrics/cost-ledger.jsonl` (or `audit-logs/*.json` fallback), aborts on breach, emits a GitHub Actions `::error::` annotation, records `costAlert` in `audit-logs/*.json`, and sends a Slack/Discord webhook alert. |
| **Scope Cap** | — | `1` engine / run | Processes at most one missing or drifted engine per execution. |
| **Retry Cap** | `MAX_RETRIES` | `2` | Maximum 3 total attempts (1 primary + 2 escalated repair passes). |
| **Fork-Only PRs** | `FORK_REPO` | `""` | Refuses to open a PR if `FORK_REPO` is unset; never targets upstream directly. |
| **PR Deduplication** | `FORK_REPO` | Enabled when `!dryRun && FORK_REPO` | Queries `gh pr list --repo <FORK_REPO> --state open --json headRefName` before calling any LLM (`loop/sync-<engine>-<timestamp>`). Returns `skipped_duplicate_pr` at `$0` cost for `--engine` or skips open-PR engines in auto mode; fails loudly if `gh` errors. |
| **AST Safety Gate** | — | Always on | Parses generated/patched `.ts`/`.js`/`.mjs`/`.cjs` files via the TypeScript AST (`src/runner/ast-safety.ts`) before writing files or running `npm test`, blocking forbidden imports/dynamic `import()`/`require()` (`child_process`, `fs`, `net`, `http`, `https`, `dgram`, `vm`, `worker_threads`, `os`, `cluster`, `dns`, `tls`), non-literal `require()`/`import()`, `eval()`, `Function()`, `new Function()`, `fetch()`, `process.env`, `process.exit`, and `globalThis.process`. |
| **Docker Test Sandbox** | `SANDBOX_TESTS`, `SANDBOX_DOCKER_IMAGE` | `true` (opt out with `'false'`), `node:22-slim` | Runs the `test` gate (`node --test`) inside an ephemeral `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --pids-limit=64 --memory=512m` container with `/repo:ro` and sanitized host env (`$0` extra cost), failing closed if Docker fails or is unavailable. `live-api-smoke` stays outside the container since it requires network access to `searchapi.io` and executes no generated code. |

## Subscription vs. API (`LLM_PROVIDER`)

The loop supports two interchangeable `LlmClient` adapters so local development and CI follow provider terms of service:

- **Local development & evals (`LLM_PROVIDER=claude-cli`):** Runs the local `claude` CLI in isolated, non-interactive print mode (`claude -p --output-format json --no-session-persistence --disable-slash-commands --strict-mcp-config --mcp-config '{"mcpServers":{}}' --tools ''`) using your local Claude Code subscription. Defaults to `haiku` (primary) and `sonnet` (escalation) with no `OPENROUTER_API_KEY` required.
- **GitHub Actions CI & automated runs (`LLM_PROVIDER=openrouter`, default):** Calls the OpenRouter API with `OPENROUTER_API_KEY`. Use API credentials for CI and unattended remote workflows; keep subscription auth (`claude-cli`) strictly local.

## Usage

Install dependencies (Node.js 22+ required):

```bash
npm install
```

### Configuration

| Variable | Default | Description |
|---|---|---|
| `LOOP_ENABLED` | `false` | Must be `'true'` to execute `run`. |
| `LLM_PROVIDER` | `'openrouter'` | `'openrouter'` (CI/API) or `'claude-cli'` (local Claude Code subscription). |
| `OPENROUTER_API_KEY` | `""` | Required for `run` and `eval` when `LLM_PROVIDER=openrouter`. |
| `ANTHROPIC_API_KEY` | `""` | Required for `npm run eval -- --batch` via Anthropic Message Batches API. |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | Base URL for Anthropic Batch API requests. |
| `SEARCH_API_KEY` | `""` | Optional SearchApi API key for the 10th check (`live-api-smoke`); never passed to `npm build` / `npm test` child-process `env` or logged. |
| `OPENROUTER_PRIMARY_MODEL` | `openai/gpt-6-luna` (or `haiku` for `claude-cli`) | Initial model used on attempt 1. |
| `OPENROUTER_ESCALATION_MODEL` | `anthropic/claude-sonnet-4.5` (or `sonnet` for `claude-cli`) | Model used on repair retries. |
| `EVAL_MODELS` | `undefined` | Optional comma-separated model list fallback for `eval` when `--models` is omitted. |
| `MAX_COST_USD` | `0.50` | Per-run USD spend cap. |
| `COST_SPIKE_MULTIPLIER` | `100` | Multiplier applied to the historical median baseline cost to compute the spike cap (`> 0`). |
| `BASELINE_COST_USD` | `undefined` | Optional fallback baseline cost (USD, `> 0`) when `metrics/cost-ledger.jsonl` and `audit-logs/` have no qualifying history yet. |
| `COST_LEDGER_PATH` | `<cwd>/metrics/cost-ledger.jsonl` | Path to the persistent JSONL cost ledger (`COST-HISTORY.md` is updated alongside `cost-ledger.jsonl`). |
| `COST_ALERT_WEBHOOK_URL` | `""` | Optional Slack or Discord incoming webhook URL for cost-guard breach alerts. |
| `MAX_RETRIES` | `2` | Repair attempts after initial gate failure. |
| `SANDBOX_TESTS` | `true` | Enabled by default locally and in CI (set `'false'` to opt out). Runs the `test` gate (`node --test`) inside a hardened `--network=none --read-only` Docker container (`$0` extra cost; fails closed; `live-api-smoke` runs outside the container). |
| `SANDBOX_DOCKER_IMAGE` | `node:22-slim` | Docker image used for the `test` gate when `SANDBOX_TESTS=true`. |
| `TARGET_REPO_PATH` | `/Users/caio.reis/caito/n8n-nodes-searchapi` | Local checkout of the target fork. |
| `FORK_REPO` | `""` | GitHub `owner/repo` fork for Draft PR creation. |

### Commands

```bash
# 1. Zero-LLM drift report (safe, $0 cost)
npm run detect
npm run detect -- --engine google_finance
npm run detect -- --offline

# 2. Run sync loop in dry-run mode (generates + verifies locally, no PR)
LOOP_ENABLED=true npm run run -- --dry-run
LOOP_ENABLED=true npm run run -- --engine google_finance --dry-run
LOOP_ENABLED=true npm run run -- --engine google_finance --dry-run --offline
LOOP_ENABLED=true LLM_PROVIDER=claude-cli npm run run -- --engine google_finance --dry-run

# 3. Run full sync loop and open a Draft PR on FORK_REPO
LOOP_ENABLED=true FORK_REPO=your-user/n8n-nodes-searchapi npm run run

# 4. Run replay evaluation suite across primary and escalation models (or custom --models)
OPENROUTER_API_KEY=... npm run eval
LLM_PROVIDER=claude-cli npm run eval
LLM_PROVIDER=claude-cli npm run eval -- --models haiku,sonnet --runs 3 --min-pass-rate 0.8 --offline
ANTHROPIC_API_KEY=... npm run eval -- --batch --models=claude-haiku-4-5-20251001,claude-sonnet-4-5-20250929

# 5. Render the 3-level ASCII trace tree from a run audit log
npm run trace -- audit-logs/run-1234567890.json

# 6. Run unit tests and TypeScript typecheck
npm test
npm run typecheck
```

## Cost Optimization

The loop applies six cost-control principles across local runs, evals, and CI:

1. **Static Prefix Cache (`sharedContextPrompt`):** `buildGenerationPrompts` places the static instructions (`systemPrompt`) and the shared repository context (`nodes/SearchApi/engines/index.ts`, `nodes/SearchApi/shared/groups.ts`, `nodes/SearchApi/shared/actions.ts`, and `test/bing-pagination.test.mjs`, ~15k+ tokens—well above Anthropic's 1,024–4,096 token cache minimum) before the engine-specific `userPrompt`. `OpenRouterClient` and `AnthropicBatchClient` mark `sharedContextPrompt` with `cache_control: { type: 'ephemeral' }`, and `ClaudeCliClient` places it first in `stdin`, giving up to **90% input discount** on repair retries and across engines.
2. **Model Tiering (`gpt-6-luna` → `gpt-6-luna` repair → `sonnet`):** Attempt 1 and the first v3 repair retry (when `MAX_RETRIES >= 2`) run on the primary model (`openai/gpt-6-luna`, or `haiku` for `claude-cli`), escalating to `anthropic/claude-sonnet-4.5` (or `sonnet`) on the final retry if deterministic verification gates still fail—while every attempt stays strictly in v3 JSON `EnginePlan` mode with no raw-code LLM fallback.
3. **Subscription vs. API (`LLM_PROVIDER`):** Local development and evals run through `ClaudeCliClient` (`LLM_PROVIDER=claude-cli`) on your local Claude Code subscription with `$0` API spend, while CI uses `OpenRouterClient` (`LLM_PROVIDER=openrouter`).
4. **Anthropic Batch API (`--batch`):** Running `ANTHROPIC_API_KEY=... npm run eval -- --batch` prepares each model's 5 eval worktrees up front and submits all 5 initial generation requests in a single `/v1/messages/batches` job. This stacks the **50% Batch API discount** with the **90% prompt cache read discount** before applying patches and running the 5 local verification gates per worktree.
5. **100× Baseline Cost Spike Cap & Alerting (`src/runner/cost-guard.ts`, `src/runner/cost-ledger.ts`):** Before each run, `computeBaselineCostUsd` computes the median `totalCostUsd` across the last 20 qualifying runs (`pr_opened` or `verified_dry_run` with `totalCostUsd > 0`) in `metrics/cost-ledger.jsonl` (falling back to `audit-logs/*.json`, then `BASELINE_COST_USD`). After each run targeting an engine, `appendCostLedgerEntry` appends a summary entry to `metrics/cost-ledger.jsonl` and refreshes `metrics/COST-HISTORY.md`. `resolveEffectiveCostCap` caps the run at `min(MAX_COST_USD, COST_SPIKE_MULTIPLIER × baseline)` (`100×` by default) and checks spend immediately after every LLM response; on breach, it resets the target repo, logs a `::error title=Cost Guard Alert::` GitHub Actions annotation, posts a Slack/Discord JSON alert to `COST_ALERT_WEBHOOK_URL`, and writes `costAlert` into `audit-logs/<runId>.json` without opening a PR.
6. **Strict Structured Outputs & Deterministic Catalog Patching (`src/llm/schema.ts`, `src/runner/apply.ts`):** All three adapters enforce `ENGINE_SYNC_PATCH_SCHEMA` (`response_format: { type: 'json_schema', strict: true }` on OpenRouter, `--json-schema` on Claude CLI, and forced `emit_engine_patch` tool use on Anthropic Batch). Instead of re-emitting `index.ts`, `groups.ts`, and `actions.ts`, the LLM returns a compact `{ summary, riskFlags, catalog, engineFile, testFile }` payload and `patchCatalogFiles` patches the 3 catalog files idempotently—cutting output tokens by ~40–60% per new engine and eliminating schema-drift parsing failures.

## Eval Scorecard

`npm run eval` replays 5 real engines from `n8n-nodes-searchapi` across `OPENROUTER_PRIMARY_MODEL` and `OPENROUTER_ESCALATION_MODEL`:

- `google_ai_overview` (`simple`)
- `google_news` (`simple`)
- `google_jobs` (`medium`)
- `redfin_search` (`medium`)
- `youtube_comments` (`complex`)

Each fixture is stripped from a detached git worktree, regenerated in `--dry-run` mode, verified against all 9 offline deterministic checks (3 LLM-response checks: `catalog-group`, `omit-when-zero`, `ux-quality`; plus 6 generated-code checks: `ast-safety`, `check:enums --strict`, `lint`, `build`, `test`, `openapi-parity`), and scored for `Group Match` plus parameter recall and precision against the ground-truth engine source. Pass `--models m1,m2,m3` (or `EVAL_MODELS`) to benchmark any comma-separated list of models, `--runs <N>` to repeat each model/fixture pair and compute Wilson 95% CI (`Pass Rate (95% CI)`) plus `Std Cost`, `--min-pass-rate <0..1>` to fail CI (`exit 1`) if any model falls below threshold, and `--offline` to replay strictly from cached `.cache/openapi/*.yaml` files. Results are written to `eval-output/scorecard.md` and `eval-output/eval-results.json`.

## Observability & Reproducibility

- **Reproducibility Pins (`LoopRunAudit.pins`):** Every run records `targetRepoSha` (`git rev-parse HEAD` or `'unknown'`), `specSha256` (SHA-256 of the cached OpenAPI YAML or parsed spec), `promptVersion` (`PROMPT_VERSION`), `modelId`, and `temperature` (`0`).
- **Offline Replay (`--offline`):** Forces `fetchOpenApiSpecs` across `detect`, `run`, and `eval` to read strictly from `.cache/openapi/<engine>.yaml` with zero network requests, failing fast with a clear error on cache miss.
- **3-Level Structured Tracing (`src/runner/trace.ts`, `npm run trace`):** Each run records `trace: TraceSpan[]` across `run` -> `stage` (`detect`, `plan`, `validate_plan`, `emit`, `verify`, `live_smoke`, `handoff`) -> `attempt` (`attempt-0`, `attempt-1`, ...). Inspect any audit log as an ASCII tree with `npm run trace -- audit-logs/<runId>.json`.
- **Failure Taxonomy (`FailureCategory`):** Gate and budget failures are classified into `schema_parse`, `catalog_group`, `omit_when_zero`, `ux_quality`, `enum_strict`, `eslint`, `tsc_build`, `unit_test`, `openapi_parity`, `ast_safety`, `live_api_smoke`, `budget_cap`, or `unknown`, and persisted in both `audit-logs/<runId>.json` and `metrics/cost-ledger.jsonl`.

### Live Benchmark Results (`SearchApi/n8n-nodes-searchapi@9c6642e`, `LLM_PROVIDER=claude-cli`)

#### v3 (Deterministic Engine Emitter + AST Drift Patcher + Zero-LLM Test Generator, `47f8339`)

| Model | Engine | Gates Passed | Param Recall | Param Precision | Attempts | Cost (USD) | Duration (ms) |
|---|---|---|---:|---:|---:|---:|---:|
| `haiku` | `google_ai_overview` | PASS | 50% | 100% | 1 | $0.0023 | 14774 |
| `haiku` | `google_news` | PASS | 94% | 100% | 1 | $0.0045 | 30350 |
| `haiku` | `google_jobs` | PASS | 86% | 75% | 1 | $0.0030 | 19806 |
| `haiku` | `redfin_search` | PASS | 100% | 100% | 1 | $0.0067 | 43430 |
| `haiku` | `youtube_comments` | PASS | 100% | 100% | 1 | $0.0024 | 16664 |
| `sonnet` | `google_ai_overview` | PASS | 50% | 100% | 1 | $0.0372 | 10204 |
| `sonnet` | `google_news` | PASS | 94% | 100% | 1 | $0.0560 | 22030 |
| `sonnet` | `google_jobs` | PASS | 86% | 75% | 1 | $0.0395 | 14551 |
| `sonnet` | `redfin_search` | PASS | 100% | 100% | 1 | $0.0804 | 30630 |
| `sonnet` | `youtube_comments` | PASS | 100% | 100% | 1 | $0.0330 | 10921 |

#### Architecture Evolution: v1 -> v2 -> v3

| Metric | v1 (Full-file LLM) | v2 (Prefix cache + Catalog patcher) | v3 (Deterministic emitter + Zero-LLM tests) | v1 -> v3 Delta |
|---|---:|---:|---:|---:|
| `haiku` gate pass rate | `2/5` (40%) | `3/5` (60%) | **`5/5` (100%, all attempt 1)** | **`+60 pp`** |
| `haiku` total cost (5 engines) | `$0.1694` | `$0.1381` | **`$0.0189` (`$0.0038` avg)** | **`-88.8%` (`8.9x`)** |
| `sonnet` gate pass rate | `5/5` (100%) | `5/5` (100%) | **`5/5` (100%, all attempt 1)** | unchanged (0 retries) |
| `sonnet` total cost (5 engines) | `$1.8095` (`$0.3619` avg) | `$1.2909` (`$0.2582` avg) | **`$0.2461` (`$0.0492` avg)** | **`-86.4%` (`7.4x`)** |
| `sonnet` total duration (5 engines) | `589.8s` | `327.1s` | **`88.3s`** | **`-85.0%`** |
| `openai/gpt-6-luna` gate pass rate | `2/5` (40%) | not run | **`5/5` (100%, all attempt 1)** | **`+60 pp`** |
| `openai/gpt-6-luna` cost (5 engines)\* | `$0.0365` (`$0.0073` avg / `$0.0183` per pass) | not run | **`$0.0037` (`$0.000746` avg)** | **`9.8x` / engine · `24.5x` / pass** |
| `openai/gpt-6-luna` avg duration | `69.9s` | not run | **`12.0s`** | **`5.8x` faster** |
| Full 10-run Claude eval wall-clock | `22m 56s` | `16m 04s` | **`3m 36s`** | **`-84.3%`** |

*\*Conservative lower bound on `v1` (`3fa041d`) `openai/gpt-6-luna`: `google_news` and `redfin_search` crashed during `JSON.parse` on truncated full-file outputs (chars `24,677` and `27,299`) and logged `$0.0000` before audit return; `google_jobs` failed `n8n-node lint` (`missing-final-period`, 4 errors) after 3 attempts (`$0.0176`).*

**What the numbers show:**
- **Evals acted on:** Pushing all syntax, OpenAPI types/enums/routing, 20 `n8n-node lint` rules, catalog patching, and `test/<engine>.test.mjs` generation into deterministic TypeScript reduced the LLM's job to a strict 19-field JSON layout plan (`ENGINE_PLAN_SCHEMA`). Holding the model fixed cut cost **`7.4x`** on `sonnet`, **`8.9x`** on `haiku`, and **`9.8x` per engine / `24.5x` per passing engine** (lower bound) on `openai/gpt-6-luna`, lifting `gpt-6-luna` pass rate from **`40%` (`2/5`) to `100%` (`5/5` on attempt 1)**.
- **Projected cost for full backlog:** Syncing all `298` missing SearchApi engines drops from `~$108` (`v1 sonnet`) to **`$0.22` sync / `$0.11` est. batch** on `v3 openai/gpt-6-luna` (**`485x`** cheaper sync, **`970x`** estimated batch).
- **Why `google_ai_overview` is `50%` recall and `google_jobs` is `86% / 75%`:** Both expose real drift between `searchapi.io/openapi/*.yaml` and the hand-authored repo files (`google_ai_overview.ts` has `link` absent from `google_ai_overview.yaml`; `google_jobs.yaml` has `latitude`/`longitude` absent from `google_jobs.ts`, while `google_jobs.ts` has `google_domain` absent from `google_jobs.yaml`).

#### 4-Provider Cross-Vendor Benchmark (v3 + Semantic Plan Gates, OpenRouter, `c25c81f`)

| Model | Gates Passed | Group Match | Total Sync Cost (5 engines) | Avg / Engine | Est. Batch / Engine (50%) | Est. All 298 Engines (Sync / Batch) | Avg Duration / Engine (ms) |
|---|---|---|---:|---:|---:|---:|---:|
| **`openai/gpt-6-luna`** *(winner)* | **`5/5`** (all attempt 1) | **`5/5`** | **`$0.0037`** | **`$0.0007`** | **`$0.0004`** | **`$0.22` / `$0.11`** | **`12023`** |
| `anthropic/claude-haiku-5.5` | `5/5` | `5/5` | `$0.0128` | `$0.0026` | `$0.0013` | `$0.76` / `$0.38` | `20729` |
| `google/gemini-3.1-flash-lite` | `5/5` | `5/5` | `$0.0192` | `$0.0038` | `$0.0019` | `$1.14` / `$0.57` | `13440` |
| `deepseek/deepseek-v4-flash` | `4/5` (`redfin_search` failed) | `4/5` | `$0.0017` | `$0.0003` | `$0.0002` | — | `22483` |

- **Why `openai/gpt-6-luna` wins for production:** `100%` first-attempt pass rate across all 9 offline checks (3 LLM-response checks + 6 generated-code checks including AST safety), `5/5` exact catalog group match, fastest (`12.0s` avg), and **3.5x cheaper** than `claude-haiku-5.5` (`$0.0037` vs `$0.0128` total across 5 engines).
- **Why semantic gates mattered:** `claude-haiku-5.5` (`google_jobs`, `redfin_search`) and `gemini-3.1-flash-lite` (`redfin_search`) each caught a plan issue on attempt 1 and self-repaired on attempt 2; `deepseek-v4-flash` failed cleanly on `redfin_search` without shipping broken code.

### Live Drift Scan Snapshot (`npm run detect`, `$0.00` LLM cost)

- **352** OpenAPI engines discovered on `searchapi.io` vs. **58** implemented in `n8n-nodes-searchapi` (`298` missing engines, `17` existing engines with missing query parameters).
- Also surfaced a real upstream YAML bug: `https://www.searchapi.io/openapi/gemini.yaml` has a duplicate `enum:` key at line 42 (handled via `{ uniqueKeys: false }`).
- **Live fork PRs (`openai/gpt-6-luna`):** 22 PRs opened on [`caioreis123/n8n-nodes-searchapi`](https://github.com/caioreis123/n8n-nodes-searchapi/pulls) (`#2` to `#23`) for `$0.0199` total (`$0.0007` median, `$0.0009` mean), with 20 promoted to Ready after live SearchApi `HTTP 200` (`Success`) verification.
- **Open upstream PR:** [SearchApi/n8n-nodes-searchapi#28](https://github.com/SearchApi/n8n-nodes-searchapi/pull/28) (derived from fork PR [`#1`](https://github.com/caioreis123/n8n-nodes-searchapi/pull/1): `google_ai_mode` `conversation_token` pagination + `hl` enum alignment, verified end-to-end in local n8n).

## GitHub Actions

`.github/workflows/weekly-sync.yml` runs every Sunday at `11:00 UTC` (`0 11 * * 0`) and supports manual `workflow_dispatch` with optional `engine` and `dry_run` inputs (defaulting `dry_run` to `true` on manual dispatch).

- **Kill switch:** Job skips completely unless repository variable `vars.LOOP_ENABLED == 'true'`.
- **Least-privilege permissions:** Top-level `permissions: contents: read`; the `sync-loop` job grants `contents: write` only on this repo to commit and push `metrics/cost-ledger.jsonl` and `metrics/COST-HISTORY.md`, while target fork pushes and Draft PRs use `secrets.FORK_PR_TOKEN` scoped to `vars.FORK_REPO`.
- **Audit trail & persistent cost ledger:** Uploads `audit-logs/` as a workflow artifact and commits updated `metrics/cost-ledger.jsonl` and `metrics/COST-HISTORY.md` on every run (`if: always()`).

## Known Failure Modes

1. **Non-standard pagination:** Engines with custom cursor/token pagination or multi-step response wrapping (e.g., upstream PR `#22` patterns) can fail `test/<engine>.test.mjs` or require human adjustment beyond `qs` routing.
2. **Subjective n8n UI grouping & labels:** Assigning a new engine to the right category in `nodes/SearchApi/shared/groups.ts` or action metadata in `nodes/SearchApi/shared/actions.ts` has product-judgment tradeoffs that deterministic gates cannot fully validate.
3. **Upstream OpenAPI spec lag:** When `searchapi.io/openapi/<engine>.yaml` lags behind docs or omits undocumented parameters, `detect` and `openapi-parity` mirror the spec rather than live API behavior.
4. **Gate exhaustion:** If all `MAX_RETRIES + 1` attempts fail verification (or `MAX_COST_USD` is hit), the loop aborts with `aborted_gate_failure` or `aborted_budget_exceeded`, resets the working tree in `TARGET_REPO_PATH`, writes the audit log, exits non-zero, and opens no PR.
