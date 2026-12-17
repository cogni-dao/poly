# market-provider · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** draft

## Purpose

Standalone workspace package (`@cogni/poly-market-provider`) providing a typed port for prediction market platforms (Polymarket, Kalshi). Covers the full provider lifecycle: read markets (Crawl) and submit orders (Run — Polymarket only). Adapters use constructor-injected credentials aligned with the tenant-connections spec. The CLOB adapter takes a viem `LocalAccount` (from `@privy-io/node/viem#createViemAccount`) via constructor — no custom signer port (see task.0315 CP3.1.5).

## Pointers

- [proj.poly-prediction-bot](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/work/projects/proj.poly-prediction-bot.md) — parent project

## Boundaries

```json
{
  "layer": "packages",
  "may_import": ["packages"],
  "must_not_import": [
    "app",
    "features",
    "ports",
    "core",
    "adapters",
    "shared",
    "services"
  ]
}
```

**External deps:** `zod` (schema validation). Node `crypto` (Kalshi RSA-PSS signing — adapter subpath only).

## Public Surface

**Root barrel** (`@cogni/poly-market-provider`):

- Types: `MarketProviderPort`, `MarketCredentials`, `MarketProviderConfig`, `NormalizedMarket`, `MarketProvider`, `ListMarketsParams`, `MarketOutcome`, `OrderIntent`, `OrderReceipt`, `OrderStatus`, `OrderSide`, `Fill`, `FillSource`, `GetOrderResult`, `LimitPriceTickNormalization`
- Schemas: `NormalizedMarketSchema`, `MarketProviderSchema`, `ListMarketsParamsSchema`, `MarketOutcomeSchema`, `OrderIntentSchema`, `OrderReceiptSchema`, `OrderStatusSchema`, `OrderSideSchema`, `FillSchema`, `FillSourceSchema`
- Errors: `OrderNotSupportedError`
- Pure fns: `normalizePolymarketMarket()`, `normalizeKalshiMarket()`, `normalizeLimitPriceToTick()`
- Market facts (task.1791071064): `BookTop`, `BookTopRead` (available | unavailable with one `BookTopUnavailableReason`: `no_snapshot`, `malformed`, `one_sided`, `crossed`, `stale`, `book_desync`, `sequence_gap`, `disconnected`), `assessBookTopFreshness()`, `BOOK_TOP_STALE_AFTER_MS` (5 s); `TokenMetadata`, `TokenMetadataRead`, `PolymarketFeeSchedule`, `TOKEN_METADATA_STALE_AFTER_MS` (10 min). Unknown is unavailable, never a zero or empty default.

**Subpath** (`@cogni/market-provider/adapters/polymarket`):

- `PolymarketAdapter`, `PolymarketAdapterConfig` (optional signal/fetchImpl injection bounds native discovery and body reads; Gamma reads; Run methods throw `OrderNotSupportedError` in CP1 baseline; CP3 lands the CLOB surface)
- `createPolymarketActivitySource`, `WalletActivitySource`, `NextFillsResult`, `POLYMARKET_ACTIVITY_SOURCE_METRICS` for public Data-API wallet activity normalization used by copy trading and research observation.
- Market-channel WebSocket (`createPolymarketWsClient`): `onTrade` for `last_trade_price`; `onBook` / `getBookTop` for BookTop facts rebuilt by the pure `createPolymarketBookTracker` from `book`, `price_change` and `tick_size_change` frames (levels better than the venue's `best_bid`/`best_ask` are pruned and counted in `quality.prunedLevels`, since the venue's best already reflects every removal at that timestamp; a venue level never seen is `book_desync`; NEX `epoch`/`seq` cursor; unsubscribe→subscribe resync with a per-token cooldown, 2 s doubling to 60 s, reset only after the book stays consistent for the cooldown; books cleared on disconnect). `onState`/`onTrade`/`onBook` listeners are isolated (`WS_LISTENER_ERROR_EVENT`). Logs: `POLYMARKET_BOOK_EVENTS` — one summary per token per minute (with `pruned_levels`, `elapsed_ms`; `final: true` on last unsubscribe and `close()`) plus one refusal line per token per reason per minute. A replayable live capture comes from `scripts/quant/capture-ws-frames.mjs`.
- Sports results: `readSportsEvents()` returns `SportsEventReadObservation[]`: existing moneyline candidates plus `SportsEventUnavailable` diagnostics for missing, duplicate, unrequested or over-limit event IDs, empty markets or no applicable moneyline. Unavailable observations carry source/event identity and exact refusal only; they never fabricate condition, token or result facts.
- Token metadata: `PolymarketClobPublicClient.getConditionMetadata()` (`/markets/{conditionId}` + `/clob-markets/{conditionId}` `fd`) and `createPolymarketTokenMetadataReader()` (cached per condition, 10 min TTL, failures not cached). `maker_base_fee` / `taker_base_fee` are an on/off flag, never a rate.
- Protocol registry (`polymarket.protocol.ts`, ONE_PROTOCOL_REGISTRY, task.1791071013): `POLYMARKET_PROTOCOLS` (`ctf` | `pm_v2` -> `OrderFilled` emitters, ledger, EIP-712 domain version, BUY spenders, SELL operators, redeem target), `POLYMARKET_ORDER_FILLED_EMITTERS`, `protocolFromEmitter()`, `buySpendersFor()` / `sellOperatorsFor()` / `redeemTargetFor()`, the V2 address constants, `ledgerFromPositionId()` (zero-network id-layout rule), `createPolymarketMarketProtocolResolver()` (CLOB `/clob-markets` field `v`, LRU 4,096, fill-less paths only; `PolymarketClobPublicClient.getMarketVersion`), and `PolymarketDataApiClient.listTokenModulesV2()` + `findLedgerMismatches()` (batched <=50-id `/v2/tokens` cross-check).

**Subpath** (`@cogni/market-provider/adapters/kalshi`):

- `KalshiAdapter`, `KalshiAdapterConfig` (read-only by design; Run methods always throw)

**Subpath** (`@cogni/market-provider/adapters/paper`):

- `PaperAdapter`, `PaperAdapterConfig` (optional `actionDeadlineAt` checks the absolute epoch-ms qualification lifetime immediately before each HTTP dispatch and forwards it to the native helper; omitted by ordinary callers). Sidecar `OrderReceipt` carries optional realized-fill fields (`fill_price`, `total_shares`, `fees_usdc`) populated by the upstream engine's `Trade` row — see bug.5018.

**Subpath** (`@cogni/poly-market-provider/analysis`):

- Pure fns: `computeWalletMetrics(trades, resolutions, opts)`, `summariseOrderFlow(trades, resolutions, opts)`, `mapExecutionPositions(input)`, `buildPolymarketEventUrl(...)`, `uniqueWinnerTokenId(resolution)` (the one "exactly one `winner:true`" rule; null for 50-50, unresolved or contradictory markets — bug.5086)
- Types: `WalletTradeInput`, `MarketResolutionInput`, `WalletMetrics`, `Distributions`, `Histogram`, `FlatHistogram`, `OutcomeStatus`, `OutcomeBuckets`, `Quantiles`, `TopEvent`, `ExecutionPosition`, `ExecutionEvent`, `ExecutionTimelinePoint`

## Ports

- **Implements:** `MarketProviderPort`
- **Uses:** none

## Responsibilities

- This directory **does**: define port interface, Zod domain schemas (Crawl + Run), pure normalizers, and platform REST adapters.
- This directory **does not**: load env vars, manage lifecycle, persist to DB, hold key material, or know about Privy / any specific wallet backend.

## Notes

- `MarketProviderPort` now carries Run methods (`placeOrder`, `cancelOrder`, `getOrder`). Adapters that do not implement trading (Kalshi, paper stub pre-P3, baseline Polymarket Gamma reader) throw `OrderNotSupportedError` — they satisfy the port at compile time without risking accidental order placement.
- KalshiAdapter is READ-ONLY. It NEVER calls POST/PUT endpoints. The Kalshi API key may have real money — no order placement.
- Baseline `PolymarketAdapter` uses only public Gamma API — no wallet operations. `PolymarketClobAdapter` is the trade-only Run-phase companion: production injects the official unified SDK client bound to a V2 POLY_1271 Deposit Wallet; the legacy signer/client remains for authenticated reads and EOA compatibility. `listMarkets` still throws (use the Gamma adapter for reads).
- CLOB failures classify into a stable `PolyClobErrorCode` enum (`POLY_CLOB_ERROR_CODES`, re-exported from `adapters/polymarket`): `insufficient_balance`, `insufficient_allowance`, `stale_api_key`, `invalid_signature`, `invalid_price_or_tick`, `empty_response`, `http_error`, `unknown`. Rejections throw `ClobRejectionError` carrying `ClobFailureDetails` so callers / tests can branch on the class without string-matching. Pure helpers `classifyClobFailure(response)`, `classifyClientError(err)`, and `normalizeLimitPriceToTick(price, tickSize)` are exported for reuse on any CLOB call path (extend the enum when a new signature appears in Loki and we decide it's worth alerting on).
- `PolymarketClobAdapter.readVenueOpenOrders()` performs a bounded authenticated all-page read and returns exact derived locks; any uncertainty throws without partial results. It supports explicit POLY_1271 Deposit Wallet scope only, using the wallet-wide endpoint across signers; the caller must establish wallet type and binding across the read.
- Authenticated `getOrder` rejects mismatched order identity and missing, blank, malformed or contradictory matched quantities with `FillAccountingPendingError`. A canceled status alone is not final quantity evidence.
- `OrderReceiptSchema` carries optional realized-fill fields `fill_price`, `total_shares`, `fees_usdc` (bug.5018). Both `PaperAdapter` and `PolymarketClobAdapter.mapOrderResponseToReceipt` populate them on realized fills; `mapOpenOrderToReceipt` populates them when `size_matched > 0`. Open / canceled / pending receipts leave them `undefined` — distinct from "the adapter dropped them". Adapter symmetry is CI-gated by `tests/adapter-equivalence.test.ts`.
- Walk phase will add `getPrices()`, `getOrderbook()` methods when the pipeline needs them.
- PollAdapter (Walk) delegates to this port for HTTP calls — one client per platform, not two.
- `PolymarketDataApiClient` (subpath `adapters/polymarket`) wraps the public Data-API **v2** (v1 is retired upstream and answers 410; bug.5049) + Gamma surface: `listTopTraders` (`/v2/leaderboard`), `listUserTrades` (`/v2/trades?user=`, cursor-walked up to `maxPages`), `listUserPositions` (one cursor page of `/v2/positions`) / `listAllUserPositions` (cursor-walks to exhaustion — required for full-funder enumeration; bug.5027) / `listUserPositionsV2` (exact condition cohort), `listActivity` (one cursor page of `/v2/activity`), `getValue`, `getHolders`, `listMarketTrades` (one cursor page of `/v2/trades?condition=`), and `resolveUsername` (hits `gamma-api.polymarket.com/public-search`, override via `gammaBaseUrl`). Pagination is cursor-only (`offset` is a 400 upstream). Wire rows are snake_case; each response runs through a strict zod schema → typed `PolyDataApiValidationError` (`code="VALIDATION_FAILED"`) at the boundary so schema drift is distinct from HTTP failure, and rows are mapped to the camelCase domain types there. Identity is exact: a row missing `token_id` / `condition_id` / `outcome_index` is rejected, never defaulted, and `condition_id` is lowercased. Default request timeout is 5000 ms.
