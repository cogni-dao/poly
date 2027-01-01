# poly-paper-sidecar · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** draft

## Purpose

Hosted paper venue for Poly. Each paper account owns one streaming NautilusTrader `BacktestEngine`; one live Polymarket market-data client feeds every engine. The TS `PaperAdapter` in `@cogni/poly-market-provider/adapters/paper` speaks HTTP to this sidecar over an operator-derived private allocation binding. Together they back `mode='paper'` accounts and the always-paper `candidate-a` / `preview` overlays (task.1791071147, design atom `hosted-paper-fill-engine`).

## Pointers

- [TS adapter](../../packages/poly-market-provider/src/adapters/paper/paper.adapter.ts)
- NautilusTrader `nautilus_trader[polymarket]==1.231.0` (LGPL-3.0), pinned in the `Dockerfile`, installed from PyPI, not vendored

## Boundaries

```json
{
  "layer": "infra",
  "may_import": [],
  "must_not_import": [
    "app",
    "features",
    "ports",
    "core",
    "adapters",
    "shared",
    "services",
    "packages"
  ]
}
```

**External deps:** `nautilus_trader[polymarket]` (pinned), `fastapi`, `uvicorn`, `pydantic`, `httpx`, `s3fs` (recorder object store), `cryptography`, `websockets` (optional Kalshi `orderbook_delta` signal stream).

## Public Surface

- `server.py` — FastAPI routes, request mapping, receipts, deadlines, bootId.
- `paper_engine.py` — `Venue` (accounts, market admission, event fan-out, housekeeping) and `AccountEngine` (one `BacktestEngine` per account: `L2_MBP`, `trade_execution=True`, `queue_position` per `PAPER_QUEUE_POSITION`, `PolymarketFeeModel(maker_rebates_enabled=...)` per `PAPER_MAKER_REBATE_ENABLED`, `use_message_queue=False`).
- `live_feed.py` — one NT `TradingNode` with NT's `PolymarketDataClient` (public market WS, random placeholder credentials, no authenticated calls, no execution client) and a fan-out actor that hands every book delta, trade print and instrument update to the `Venue`. Uses `AdaptiveInstrumentProvider` (`instrument_loader.py`) + streaming `_flush_pending_loads` (task.1791071257).
- `instrument_loader.py` — pure 4-layer instrument metadata loader (no NT imports): L1 single-flight coalescing, L2 bounded atomic disk cache (`PAPER_INSTRUMENT_CACHE_DIR`, TTL 900 s, 512 entries / 8 MiB), L3 Gamma `/markets/keyset?condition_ids=...` batch-first (100/call, inline `feeSchedule`), L4 CLOB fallback under AIMD concurrency (`cwnd` starts 2, +1/clean window up to `RLIMIT_NOFILE//64` capped at 16, halves + honors `Retry-After` on 429/5xx).
- `recorder.py` — market-tape recorder (task.1791071223, hub `hosted-market-tape`); see Recorder below.
- `catalog_feed.py` — `CatalogFeed`, a `MarketFeed` over recorded tape roots (local or fsspec/s3) with a simulated clock; see Replay below.
- `replay_tape.py` — CLI: replays recorded `paper_commands` through `Venue` and scores them against `paper_fills`.
- `slate.py` — record-only market slate (capability-gated via `PAPER_RECORD_SLATE`); see Slate below. `export_tape.py` — slice the tape into a directory (Export below). `external_signals.py` + `kalshi_orderbook.py` — pluggable external signal recorder (`awc_metar:metar_obs`, `binance_spot:spot_ticker`, `deribit_options:option_surface`, `kalshi_rest_quotes:parity_quote` via `PAPER_RECORD_KALSHI_QUOTES` over 7 macro + 30 US weather series at 30 s round-robin with 429 cooldown, and optional `kalshi_orderbook:orderbook_delta` stream for `sd=1s` NFL/CFB/NHL, excluding `sd=0s` NBA; `"ok"` control frames advance `_last_seq` only on active-`sid` exact `+1` continuity, preserving fail-closed `resync`). All are in the image (`test` stage imports them).
- `tests/` — hosted-engine and HTTP-contract suites on a recorded real public market-WS tape (`tests/fixtures/*.market-ws.json.gz`, decoded by NT's own parsers in `tests/tape_feed.py`). One opt-in live test (`PAPER_LIVE_TEST=1`, optional `PAPER_LIVE_CONDITION`). The image `test` stage runs the suite; `base` copies its proof, so red tests block publication.

## Matching (all NautilusTrader, none in Poly)

- **Snapshot start:** the first time an account touches a token, its engine receives the shared book as a `CLEAR` + snapshot delta batch (`OrderBook.to_deltas_c`), then the same deltas and prints every other engine receives. A feed reconnect or tick change bumps the token epoch and each engine reseeds on next use.
- **Complement prints:** each print on one token is also fed to its complement token at `1 − p` with the opposite aggressor, same size and timestamp.
- **Commands at receipt / live arrival latency:** at zero latency (and always in `PAPER_FEED=catalog`, which fails closed on non-zero latency env vars; Slice 2b owns catalog latency in `catalog-replay-lib.ts`), a command drains earlier feed events and applies at once. In live mode with `PAPER_PLACE_LATENCY_MS=170` / `PAPER_CANCEL_LATENCY_MS=40`, commands check deadline budget before `await asyncio.sleep`, keep pumping WS frames (`cancel_pending_fill`), and re-verify deadline, `account.faulted`, `settle()`, and `book_ready` before mutating the engine.
- **No book, no admission:** a market whose two token books have not both arrived inside the action deadline is refused `422 paper_book_unavailable`.
- **Fault isolation:** an engine that raises or sets NT's process-global FORCE_STOP is marked faulted and FORCE_STOP is cleared before the next account runs. The faulted account answers `503 paper_account_faulted`; other accounts keep serving.
- **Taker FOK:** a NautilusTrader limit BUY with `TimeInForce.FOK`, price = cap, quantity = `size_usdc / cap` shares. The matching engine fills it whole at or under the cap or cancels it (→ `409 fok_no_match`); it never rests.
- **Fees:** `PolymarketFeeModel(maker_rebates_enabled=...)` (taker pays `qty × feeSchedule.rate × p(1−p)`; the live instrument provider attaches Gamma's `feeSchedule`). Taker fees surface as `fees_usdc`. `PAPER_MAKER_REBATE_ENABLED=false` (default) passes `maker_rebates_enabled=False` natively to NT `1.231.0` with zero instrument metadata mutation, keeping un-earned rebates out of paper cash; opt-in `true` surfaces NT negative commission as `attributes.maker_rebate_usdc`.
- Poly code must not add fill, queue or fee logic here. If matching needs to change, change the NT pin or configuration, or stop and report.

## HTTP contract (consumed by `PaperAdapter` and deploy qualification)

Every response carries header `X-Paper-Boot-Id`; every receipt carries `bootId`.

| Method + Path | Purpose | Success | Error |
| --- | --- | --- | --- |
| `GET /healthz` | Liveness | `200 {status}` | — |
| `GET /readyz` | Feed + memory health | `200 {status, feed, memory}` | `503 feed_not_running`; `503 feed_down` when subscribed and down > `PAPER_FEED_DOWN_READY_SECONDS` (30) |
| `GET /version` | Build + engine identity | `200 {buildSha, bootId, makerAdmission, takerFok, engine, engineVersion, queueMode, placeLatencyMs, cancelLatencyMs, makerRebateEnabled, positionReconciliation?}` (`positionReconciliation` live mode only) | — |
| `POST /reconcile-position-v1` | Once-per-boot prior-boot LONG position hydration (live mode only; bug.5372) | `200 {bootId, reconciled, alreadyReconciled, shares}` | `404 catalog_mode_disabled`, `409 boot_id_mismatch`/`account_seed_mismatch`, `422 paper_reconcile_invalid`/`paper_market_unavailable`/`paper_book_unavailable`, `503 paper_account_faulted`, `504` |
| `POST /place-maker-order-v1` | Exact-token post-only maker admission | `200 OrderReceipt` | `422 paper_maker_admission_refused` (would take), other `422` identity refusals, `504 paper_action_expired` |
| `POST /place-taker-fok-v1` | Exact-token fill-or-kill BUY capped at `limit_price` (task.1791071183) | `200` filled `OrderReceipt` (`attributes.placement=market_fok`, `taker=true`) | `409 fok_no_match`; `422 paper_taker_admission_refused` (SELL, placement ≠ `market_fok`, orderType ≠ `FOK`, identity, off-tick cap), `422 insufficient_balance`, `422 paper_order_rejected`, `504` |
| `POST /merge-positions-v1` | Atomic YES+NO pair MERGE (`$1.00 pUSD − gas`, no fake `SELL` rows; task.1791071433) | `200 MergeReceipt` (`merged_shares`, `proceeds_usdc`, `gas_usd`, `recycled_usdc`, `balance`) | `422 invalid_merge_params` / `below_min_merge_shares` / `insufficient_matched_shares` / `merge_gas_exceeds_proceeds` / `paper_market_unavailable`, `503 paper_account_faulted`, `504` |
| `POST /place-order` | Limit order (maker path when `maker_post_only`) | `200 OrderReceipt` | `422` refusal (`paper_book_unavailable`, `paper_outcome_unmapped`, `paper_price_off_tick`, `paper_order_refused`, …), `504`, `503` |
| `GET /orders?account_id&starting_balance_usdc` | Open orders | `200 OrderReceipt[]` | `409` seed mismatch, `503 feed_gap_unknown`, `503 paper_account_faulted` |
| `POST /orders/{id}/cancel` | Cancel | `204` | `404` not open/unknown, `410` prior boot, `503`, `504` |
| `GET /orders/{id}` | Status | `200 OrderReceipt` | `404`, `410` prior boot, `503 feed_gap_unknown` |
| `GET /balance`, `/portfolio`, `/history?account_id` | Engine account state | `200` | `404 account_not_found` |
| `GET /recorder-v1` | Recorder counters (additive) | `200 {enabled:false, reason}` when off; else `{enabled, root, events, bytes, flush_age_s, buffer_depth, buffer_bytes, bytes_today, upload_failures, dropped_events, markets_held, total_events, total_bytes, seq, cap_reached, rss_mb, rss_anon_mb, rss_peak_mb, cgroup_mb, mem_limit_mb, pyarrow_mb}` | — |

Receipts match `OrderReceiptSchema`. Statuses: `open`, `partial`, `filled`, `canceled`, `error`. `fill_price`, `total_shares`, `fees_usdc` appear only once shares have filled and come from NT fills. `attributes` carries `tokenId`, `outcome`, `side`, `price`, `originalSize`, `sizeMatched`, `liquidity` (MAKER/TAKER per fill), `post_only`, `engine`.

`action_deadline_at_ms` (optional) bounds market discovery, book wait and command. Expired work returns `504` and creates no order.

Market identity: `market_id` `prediction-market:polymarket:<conditionId>` (or `attributes.condition_id`); the condition must be `0x` + 64 hex and resolve on CLOB `/markets/{id}` to exactly two tokens. Non-maker outcomes resolve by token id, outcome index, then outcome name (case-insensitive).

## Recorder (off unless configured)

- **On when** `PAPER_RECORD_URI` (`file://…`, tests and local runs) or all four `POLY_TAPE_S3_ENDPOINT|BUCKET|WRITE_KEY_ID|WRITE_SECRET` are set (catalog rows, `workloads: [paper-trader]`, `required: false`). Otherwise it logs `adapter.paper_sidecar.recorder_disabled` once and changes nothing.
- **Store:** `<uri>/<DEPLOY_ENVIRONMENT>/<bootId>/`, one writer per root. `data/…` is NautilusTrader's `ParquetDataCatalog` (raw `OrderBookDelta`, `TradeTick`, instruments). `tables/{feed_markers,paper_commands,paper_fills}` are pyarrow Parquet. Markers (subscribe, unsubscribe, raw_book, book_reset, gap, reconnect, boot_start, boot_end, record_release), commands (place maker, place taker FOK, place order, cancel: receipt time, request, result or refusal) and fills share one `seq` counter. The account id is stored only as `account_key`.
- **Raw only:** `Venue.on_trade` records before `_mirror`. `Venue` and `LiveFeed` call the injected recorder; `MarketFeed` and the prior HTTP routes are unchanged.
- **Holds:** an account touch holds the market until the CLOB reports `closed` (polled at most every 5 min) or 6 h after first touch with no account on it (never while an account quotes it). A re-hold while the feed kept delivering writes a `gap` marker (`record_resumed`) and a book snapshot. `Venue.housekeep` unsubscribes a token only when no account and no recorder holds it; `/readyz` counts only account-held tokens.
- **Write path:** the feed thread only appends. Flush every 120 s or 120,000 events (early wake at `0.75 * cgroup_memory_limit_mb` in `_rss_loop` preferring `cgroup_mb` with floor and cooldown), and once on shutdown (bug.5331); `_flush_loop` drains immediately after a clean flush only when `not self._pending and self._open.events >= flush_events` (backoff-safe). A flush is one Parquet per instrument and type uploaded through a sliding bounded pool of `upload_concurrency` (8) with per-job deadlines (no wave barriers; `upload_wave_files` is a deprecated no-op), retiring each finished job immediately to free buffer headroom mid-flush (bug.5355). `s3fs` runs with `use_listings_cache=False`, `skip_instance_cache=True` and invalidates cache after flush. PyArrow C++ pools are pinned to 1, `encode_concurrency` (2) bounds concurrent `pq.write_table` encodes releasing each Arrow table into compressed retry bytes before PUT, and completed flushes call `gc.collect()`, `release_unused()` and Linux `malloc_trim(0)` (`MALLOC_ARENA_MAX=2` in `Dockerfile`). Buffer cap 320,000 events and 64 MB (200 B/ev). Past it the oldest batch's market data is dropped (markers, commands and fills stay under 20,000 rows / 8 MB) and a `gap` marker (`recorder_buffer_overflow`, `recorder_rows_overflow`, `recorder_prepare_failed`, or `recorder_prepare_cancelled`) is written. Each flush, `housekeeping` tick, and `/readyz` reports `rss_mb`, `rss_anon_mb`, `rss_peak_mb`, `cgroup_mb`, `mem_limit_mb`, `pyarrow_mb`. 2 GB/day cap: no new market, `recorder_cap_reached`.
- **Never breaks serving:** every recorder hook is exception-safe (first error logged, all counted as `hook_errors` in `/recorder-v1`); a store or s3fs init error turns the recorder off with a reason instead of aborting boot; the final flush runs even if the feed stop raises.
- **No NautilusTrader call off the loop thread.** `write_data` in a worker hung forever beside a live `TradingNode`. The loop thread builds each Arrow table (slices of 10,000 rows, yielding between slices: 22 ms for the 11,365-event NFL tape); the upload pool (8 threads, encode capped at 2) does only pyarrow encode and fsspec upload.

## Replay (task.1791071223 slice 2; hosted runner `scripts/quant/run-sandbox-backtest.sh` via `/api/v1/poly/backtest`)

- `python replay_tape.py <root-or-parent>... --json r.json --md r.md` (roots: path, `file://`, `s3://` with JSON options in the env var named by `--storage-options-env`, never argv). Each applied command runs through the same `Venue` with `queue_position=True` at its recorded `applied_ns` (else `received_ns`), ordered by `seq`; each order is compared with `paper_fills` on qty, average price, fee and rebate.
- `CatalogFeed` queries one catalog file at a time (NT will not merge files of different `price_precision`), plays instrument updates, deltas, trades and markers in time order, makes `book_ready` true only after a `raw_book` marker, and ends every open order at a boot change (fresh `Venue`). Boots overlap by shadow state: only the active boot reaches the `Venue`.
- Report: orders, agree, filled_live, filled_live_agree, replay_only_fills, refused, fills per account per hour (live and replay), faults per account with cause. Orders placed before the tape holds a raw book for the token are skipped as `before_record`, not scored.
- Replay writes no fill logic and never changes the recorder.
- **Server catalog mode (`PAPER_FEED=catalog`):** requires `PAPER_CATALOG_ROOTS` (optional JSON `PAPER_CATALOG_STORAGE_OPTIONS`); forces recorder and slate off; serves catalog metadata with zero external CLOB HTTP calls. Exposes `POST /replay/advance-v1` (`until_ns` xor `until_ms`, rejects backwards clock `400`), `POST /replay/commands-v1` (supports `cancel`, `place_maker`, `place_taker_fok`, `merge_positions`), and `GET /replay/state-v1` (`404` in live mode). Enforces `PAPER_CATALOG_MAX_ACCOUNTS` (default `32`, strict ASCII integer `>= 1`, `429 account_limit_exceeded` on new accounts past cap, preserved across boot resets). Uses an explicit HTTP allowlist (`/healthz`, `/readyz`, `/version`, `/replay/advance-v1`, `/replay/commands-v1`, `/replay/state-v1`, `/replay/health`, `/place-maker-order-v1`, `/place-taker-fok-v1`, `/merge-positions-v1`, `/orders`, `GET /orders/{id}`, `POST /orders/{id}/cancel`, `/history`, `/balance`); all other routes plus `/docs`, `/openapi.json`, and `/redoc` return `404`.

## Slate (record-only, capability-gated)

- **On when** `PAPER_RECORD_SLATE=true` (declared in `.cogni/workloads/poly.yaml` under `containers.paper-trader.variables`, never in `.cogni/secrets-catalog.yaml`) and the recorder is on. Unset disables (`slate_disabled`), `0|false|no|off` disables (`slate_off`), unrecognized values fail closed (`slate_flag_invalid`), and deployment lane name is never read. `PAPER_RECORD_SLATE_MAX` and `PAPER_RECORD_SLATE_REFRESH_SECONDS` (60; non-finite or `<= 0` fails closed `slate_refresh_invalid`) tune the sports pool. The cap is `DEFAULT_MAX_MARKETS` in `slate.py` (60 markets, 2 tokens each): the sidecar lease is 500m CPU / 768Mi (bug.5267) and rung 2 paper arms share the process, so raise caps only after measured headroom.
- **Rule** (production's timing rule; 96.5% of its fills are in a game under 4 h old): a Gamma market with `sportsMarketType` in moneyline, totals, spreads, not closed, two tokens, and `gameStartTime − 15 min ≤ now ≤ gameStartTime + 4 h`. Held until the CLOB reports it closed (`Recorder.sweep`, 5-minute poll) or 6 h pass; a released market is not re-added for 8 h (Gamma `closed` lags). Held markets are never evicted by the cap; new ones come in by `volumeNum` order.
- **Gamma** `/markets` (100 per page, `sports_market_types=moneyline|totals|spreads`, `order=volumeNum&ascending=false`, `max_pages=2`): ~0.67 MB/page vs 18.6 MB for `/events` (inline props, bug.5331); filtered per page to slim candidate keys, and skipped completely when `held >= max_markets`. `clobTokenIds` and `outcomes` are JSON strings; `gameStartTime` is `2026-12-22 01:15:00+00`.
- **Backoff:** a refresh adds no market while `feed.pending()` is above `BACKOFF_PENDING` (1,000); it logs `slate_backoff` (pending, skipped) and retries next minute, so paper arms are served first.
- **Off the hot path:** discovery is async httpx every 60 s, JSON decode and the rule in a worker thread; only the per-market subscribe runs on the loop, 10 at a time. One `slate_refreshed` event per refresh (candidates, held, added, released, capped_out, fetch_ms). `/recorder-v1` adds `slate{}`.
- **Weather pool (`task.1791071426`):** `Slate.weather_markets` (`PAPER_RECORD_WEATHER_SLATE_MAX`, default `30`, `0` disables) records unrewarded AWC daily-temperature brackets (`clobRewards=[]` or `None`, `mid in [0.05, 0.97]`, `30 h` hold, once-only `rewards_params` preserving Rule 5 `None -> null`) via windowed Gamma `/events?tag_slug=weather&end_date_min=now-30h&end_date_max=now+30h&order=volume24hr&ascending=false` (`<= 4` pages, per-page lock). `weather_station_metadata()` exposes all discovered AWC ICAOs (`<= 100`) to `AwcMetarSignalSource` (`AWC_MAX_ICAOS=100`, `DEFAULT_DEDUPE_CAPACITY=8_192`, round-robin TGFTP fallback `timeout=8 s`, concurrency `4`, `<= 16`/poll, never warming cold keys).
- **Crypto & non-tweet NegRisk pools (`task.1791071431`):** `Slate.crypto_markets` (`PAPER_RECORD_CRYPTO_SLATE_MAX`, default `12`, `0` disables, `30 h` hold, `mid [0.005, 0.995]`, `daily_above <= 7 d` & `barrier <= 45 d` for BTC/ETH/SOL/XRP, serialized `crypto-prices` + `hit-price` `limit=30`, `<= 8 MiB` each) and `Slate.negrisk_markets` (`PAPER_RECORD_NEGRISK_SLATE_MAX`, default `12`, `0` disables, `36 h` hold, `mid [0.02, 0.98]`, `min_legs_per_event=2`, `exclude_tag_id=1`, `<= 2` pages, rejects sports/tweets/weather/ethics). Both enforce `SLATE_CGROUP_BACKOFF_RATIO=0.72` per fetch page and before add (fail-open when cgroup is `None`), 5-pool exclusivity, and `add_rewards()` promotion. `ExternalSignalManager.poll_once()` checks `_is_under_pressure()` pre- and post-fetch; `BinanceSpotSignalSource` (`PAPER_RECORD_BINANCE_SIGNALS`, `15 s`) and `DeribitOptionsSignalSource` (`PAPER_RECORD_DERIBIT_SIGNALS`, `60 s`, nearest `<= 3` expiries, `<= 25` OTM strikes, coin-denominated quotes) poll active `crypto_symbols()`.
- **Never visible to accounts:** `Venue.slate_hold` takes a recorder hold and subscribes the feed; no engine, no `Venue.subscribed` entry. `/readyz` counts account-held tokens only, and `LiveFeed.health` ignores a down WebSocket client that carries no account-held token.
- **Budget (measured 2026-12-21, 60 markets, 10-min local live run on the real feed):** about 2,800 events/s (1.8M events in 640 s; 120 markets looked quieter over a 30 s sample, so use the longer run), 22 bytes an event in Parquet: about 220 MB/h, so a 9-hour evening reaches the 2 GB/day cap. Peak RSS was 435 MB at 900k events and 317 MB at 200k-event flushes locally (no live engines, instant `file://`); on preview with `s3://` 52-197 s uploads, 20/20 boots OOM-killed inside 768 MiB (bug.5331), so defaults are now 120 s / 120k flush / 320k max / 64 MB / sliding pool 8 / encode 2 (bug.5355; ~3,692 ev/s at 1.3 s RTT across ~200 files, −33% fewer PUTs than 80k). Raise the 60-market cap only after a measured preview hour.

## Export

`export_tape.py --env preview --from <UTC> --to <UTC> [--tokens a,b | --tokens-file f] --out DIR [--uri file://…]` copies the data files that meet the window (whole files), the instruments of those tokens, and the window's table rows (rows with no token, such as gaps and reconnects, always stay) to `DIR/<bootId>/`, each a `ParquetDataCatalog` root, plus `manifest.json`. Reads `POLY_TAPE_S3_ENDPOINT|BUCKET|READ_KEY_ID|READ_SECRET` from the environment only. Exit 3 when the slice is empty. A workflow job uploads `DIR` as an artifact.

## Honesty rules

- **Unknown is not zero.** A feed disconnect, gap or reconnect taints every open order on the affected tokens: reads answer `503 feed_gap_unknown` rather than a fill count that might be wrong. Cancel still works.
- **No silent reseed across restarts.** State is in memory only. An order id from another boot answers `410 {code: simulator_state_lost, issuedBoot, currentBoot}`; any other unknown id is `404`. Exactly one uvicorn worker per sidecar: bootId names that process.
- **App half (bug.5203).** `PaperAdapter` pins the `X-Paper-Boot-Id` it first sees per (sidecar, account). A different boot or a 410 opens a `paper_simulator_lost` segment: `adapter.paper.simulator_lost` is logged, the detecting `listOpenOrders` refuses once, and later receipts carry `attributes.paper_boot_id`, `paper_segment`, `paper_simulator_lost`. The pin is per app process; durable replay is a gap on task.1791071141.
- Account starting balance is the tenant's immutable `paper_seed_usdc`; a different seed for a live account is `409 account_seed_mismatch`. Grant caps stay the authorization gate.

## Memory and lifetime

- Closed orders and positions are purged from NT caches 60 s after close; receipts of closed orders are kept 24 h for reads.
- `TradingNodeConfig` and `BacktestEngineConfig` set `CacheConfig(tick_capacity=1, bar_capacity=1, persist_account_events=False)` (`drop_instruments_on_reset=False` on `BacktestEngine`) so slate ticks cannot grow NT caches unbounded (bug.5331).
- Markets with no open order for 10 min are unsubscribed from the feed unless the recorder holds them. Workload request: 768Mi.
- Settlement payouts are not credited (pre-existing gap); resolved markets simply stop printing.

## Notes

- Trusted private companion in the same workload allocation; no public ingress. Local Compose may use loopback.
- **App hydration note (task.1791071257):** passing raw CLOB JSON from `app` is unnecessary today: L3 Gamma batch loads 60 live markets in ~0.94 s (1 GET, inline `feeSchedule`), L2 disk cache serves warm restarts in milliseconds, and streaming removes head-of-line blocking with zero `PaperAdapter` coupling.
- Logging: JSON single line to stdout with `event=…` and `client_order_id=…` for Loki joins.
