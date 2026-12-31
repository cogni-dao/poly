# api · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derek @core-dev
- **Last reviewed:** 2026-12-31
- **Status:** draft

## Purpose

HTTP API endpoints using Next.js App Router. Contract-validated entry points that delegate to feature services.

## Pointers

- [App AGENTS.md](../AGENTS.md)
- [Architecture](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/architecture.md)
- [Feature Development Guide](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/guides/feature-development.md)

## Boundaries

```json
{
  "layer": "app",
  "may_import": ["app/_facades", "app/_lib", "bootstrap/otel", "features", "contracts", "shared"],
  "must_not_import": [
    "adapters/server",
    "adapters/worker",
    "core",
    "ports",
    "components"
  ]
}
```

Facades and app helpers bind the HTTP context and lifetime. The bootstrap entry
point here is telemetry only; resolve native resources through a facade after
authentication. This makes the API's delivery role explicit without granting
routes direct adapter, persistence or feature-policy ownership.

## Public Surface

- **Exports:** none
- **Routes (if any):**
  - `/api/v1/poly/account/venue-open-orders` [GET] — fresh authenticated wallet-wide venue orders and derived locks
  - `/api/v1/deploy/qualification` [POST] — purpose-separated, signed release proof; fixed agent-owned paper fixtures only
  - `/api/auth/[...nextauth]` [GET, POST]
  - `/api/setup/verify` [POST] - DAO formation verification
  - `/api/internal/billing/ingest` [POST] - LiteLLM generic_api callback receiver (bearer auth, Docker-internal only)
  - `/api/v1/poly/wallet/reset-connection` [POST] - owner-scoped wallet reset; billing account derived from session
  - `/api/v1/chat/completions` [POST] - OpenAI-compatible chat completions (streaming + non-streaming, `cogni_status` extension); see [completions spec](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/completions-api.md)
  - `/api/v1/ai/chat` [POST] - streaming chat with server-authoritative thread persistence
  - `/api/v1/activity` [GET]
  - `/api/v1/identity/bindings/import/start` [POST] - mint a session-owned nonce and return the pinned operator broker URL
  - `/api/v1/identity/bindings/import` [POST] - verify and consume an operator identity attestation into this node's binding ledger
  - `/api/v1/public/attribution/epochs` [GET] - closed epochs list (public, no auth)
  - `/api/v1/public/attribution/epochs/[id]/user-projections` [GET] - closed epoch user projections (public)
  - `/api/v1/public/attribution/epochs/[id]/claimants` [GET] - closed epoch claimant attribution (public)
  - `/api/v1/public/attribution/epochs/[id]/statement` [GET] - epoch statement (public)
  - `/api/v1/attribution/epochs` [GET] - all epochs (SIWE auth)
  - `/api/v1/attribution/epochs/[id]/activity` [GET] - epoch activity events (SIWE auth)
  - `/api/v1/attribution/epochs/[id]/claimants` [GET] - claimant-aware finalized attribution (SIWE auth)
  - `/api/v1/attribution/epochs/[id]/user-projections` [GET, PATCH=410] - read per-user unsigned projections; edits are deprecated
  - `/api/v1/attribution/epochs/[id]/review-subject-overrides` [GET, PATCH, DELETE] - review-time subject overrides (SIWE + approver)
  - `/api/v1/attribution/settlement-lifecycle` [GET] - settlement and chain-proven publication lifecycle (SIWE auth)
  - `/api/v1/attribution/epochs/[id]/pool-components` [POST] - record pool component (SIWE + approver)
  - `/api/v1/users/me` [GET, PATCH] - current profile
  - `/api/v1/users/me/ownership` [GET] - current ownership summary derived from linked identities
  - `/api/v1/work/summaries` [GET] - one bounded page (default 25, max 100; text scans ≤1000 rows) of projected Work summaries; auth + logging + the published `handleWorkSummariesRequest` (task.0056)
  - `/api/v1/work/board` [GET] - first page (≤20) of each visible status column in one composed read; auth + logging + the published `handleWorkBoardRequest`; column cursors continue through `/summaries` (task.0056)
  - `/api/v1/work/items` [GET, POST] - list/create Dolt-backed work items (SIWE or node-agent auth)
  - `/api/v1/work/items/[id]` [GET, PATCH] (DELETE answers 410) - read/update a Dolt-backed work item (SIWE or node-agent auth); GET returns each `moves` entry with its metric, KPI and goal, and `?include=links` adds the first page of citation links; create and PATCH accept `moves` (server pins the baseline)
  - `/api/v1/work/items/[id]/artifacts` [POST, GET] - record / list immutable triage, review and validation artifacts (bug.5077; same door as the status PATCH); `/artifacts/[artifactId]` [GET] reads one in full
  - `/api/v1/work/items/[id]/expectations` [GET] - recorded EDO expectations and their metric assessments for one item
  - `/api/v1/work/items/[id]/{claims,heartbeat,coordination}` - Dolt-backed agent coordination state
  - `/api/v1/knowledge/domains/[domain]` [GET, PATCH, DELETE] - authenticated domain read/update/delete; baseline and nonempty deletion refused
  - `/api/v1/knowledge/index` [GET] - content-free knowledge routing projection with optional useWhen filter
  - `/api/v1/agent/register` [POST] - unauthenticated machine actor registration (returns Bearer API key)
  - `/api/v1/agent/access-requests` [GET, POST] - bearer-only: an agent asks for a permission for itself (the shared `@cogni/agent-grants/http` core) and lists its own asks and grants
  - `/api/v1/agent-access/mine` [GET, POST, DELETE] and `/api/v1/agent-access/mine/preview` [POST] - the account owner, by session (a write needs Poly's canonical Origin) or by its own key (SAME_DOOR, node-template bug.0112), turns an AI's `account:read` On or Off; a person does it on `/profile`
  - `/api/v1/poly/account/target-positions` [GET] - delegated, account-scoped saved target positions
  - `/api/v1/poly/research/target-positions` [GET] - owner-session saved target positions
  - `/api/v1/poly/account/market-deltas` [GET] - delegated, account-scoped saved market-delta rows and SQL aggregates (story.5031)
  - `/api/v1/poly/account/maker-ledger-snapshot` [GET] - delegated, account-scoped saved maker fills (live by default, `mode=paper` on request), resting open orders, Carve-out 1 outcomes, writer-guard, and telemetry snapshot (`task.1791071099`)
  - `/api/v1/poly/wallet/market-deltas` [GET] - owner-session saved market-delta rows and SQL aggregates
  - `/api/v1/poly/account/maker-order-lifecycle` [GET] - delegated, account-scoped placed live orders of one algorithm per order from the saved ledger (bounded window, cursor; task.1791071199)
  - `/api/v1/poly/account/algorithm-failures` [GET] - delegated, account-scoped decision reasons of one algorithm in a window, classed failure/hold/acting from the family reason map, failures ranked first (bounded scan; task.1791071228)
  - `/api/v1/poly/account/maker-status` [GET] - delegated, account-scoped maker status in one fixed schema: mode, control and lane observation, orders placed, quoting_now, config_hash, a `net_pnl_read` pointer to `algorithm-net-pnl` (fills, open, settled net), slate, decision counts, named errors (task.1791071233)
  - `/api/v1/poly/fleet/maker-status` [GET] - session or agent key: that status for every account the principal can read, one at a time with a 15 s deadline; accounts not read go to `skipped` with a reason (`poly.fleet-status.v1`, task.1791071233)
  - `/api/v1/poly/backtest` [GET, POST] - `requireBacktestAccess` (node admin OR bearer holding live `poly.backtest:run` grant): `GET` lists newest-first merged live sandbox + 90d DB-persisted run history (`?limit=1..100`, sandbox clamped `<= 50`); `POST` dispatches one wave-streamed market-tape backtest on `poly-sandbox` with immutable `manifest.json` and optional idempotency (`202` started, `200` deduplicated, `409` active or `idempotency_conflict`, `503` when sandbox or read keys absent; task.1791071242, task.1791071268, task.1791071422)
  - `/api/v1/poly/backtest/[runId]` [GET] - `requireBacktestAccess` (node admin OR bearer holding live `poly.backtest:run` grant): poll status, PID liveness, peaks, parity summary, immutable manifest, and scrubbed log tail for a sandbox backtest run; falls back to persisted 90d summary when evicted from sandbox disk (`persistedOnly: true`; task.1791071242, task.1791071268, task.1791071422)
  - `/api/v1/poly/backtest/[runId]/stop` [POST] - `requireBacktestAccess` (node admin OR bearer holding live `poly.backtest:run` grant): idempotently stop a running backtest, reap candidate UID if active, and release lock only if owner matches (task.1791071268)
  - `/api/v1/poly/backtest/research` [GET, POST] - `requireBacktestAccess` (`poly.backtest:run` or node admin): `GET` lists newest-first merged live sandbox + 90d `poly_research_runs` rows (`?limit=1..100`, optional `?label=`, `?workItemId=`, `?verdict=`, `?vertical=`); `POST` launches a zero-CI TS/ESM research script (`scriptPath` or `inlineScript <= 64 KiB`, optional `workItemId`, `vertical`, `verdict`) in one of 2 concurrent `node_permission` slots under `/workspace/.research` (`202` started, `409 research_slots_busy`, `503` unavailable/headroom; task.1791071425, task.1791071447)
  - `/api/v1/poly/backtest/research/[runId]` [GET] - `requireBacktestAccess` (`poly.backtest:run` or node admin): poll research run status, `resultJson` (or `?fields=meta` / `?path=<dot.path>` SQL `#>` projection), scrubbed `stdoutTail`/`stderrTail`, and optional `?include=output`; falls back to 90d `poly_research_runs` when evicted (`persistedOnly: true`, `phase: "evicted_persisted"`; task.1791071425, task.1791071447)
  - `/api/v1/poly/backtest/research/[runId]/stop` [POST] - `requireBacktestAccess` (`poly.backtest:run` or node admin): idempotently stop a running research script and release its slot lock only if owner matches (task.1791071425)
  - `/api/v1/poly/account/own-trades` [GET] - delegated, account-scoped own CLOB executions per trade from saved `poly_order_trades` (bounded window, cursor, per-row order completeness; task.1791071157)
  - `/api/v1/poly/account/algorithm-net-pnl` [GET] - delegated net P&L after fees of one algorithm in one account, from the order ledger and saved payouts (task.1791071044)
  - `/api/internal/quant/maker-review` [POST] - production-only scheduler-token internal maker review tick (`task.1791071099`)
  - `/api/v1/ai/runs/[runId]/ui-stream` [GET] - session-authenticated AI SDK chat replay stream
- **Files considered API:** v1/_/route.ts, admin/_/route.ts

## Responsibilities

- This directory **does**: validate HTTP requests/responses with contracts; delegate to features
- This directory **does not**: contain business logic, direct port usage, or data transformations

## Usage

```bash
curl -X POST http://localhost:3000/api/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model": "gpt-4o", "messages": [{"role": "user", "content": "Hello"}]}'
```

## Standards

- All routes must validate with contract schemas
- Parse input before processing, parse output before responding
- Use NextResponse for consistent HTTP responses

## Dependencies

- **Internal:** contracts (for validation), shared (for types)
- **External:** next (NextResponse)

## Change Protocol

- Update this file when **Routes** change
- Bump **Last reviewed** date
- Ensure contract tests pass

## Notes

- v1 API prefix for versioned product routes
