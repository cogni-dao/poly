// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Direct Nautilus AccountEngine catalog replay driver core (task.1791071267).
 *
 * Drives base + challenger maker configs in ONE single forward pass over a
 * `PAPER_FEED=catalog` paper-trader sidecar using isolated per-arm
 * `account_id`s (`arm-0`, `arm-1`, ...). All matching, queue position,
 * post-only refusal, cash checks, and fees come from NautilusTrader inside the
 * sidecar; this module only steps the simulated clock, runs the real
 * `planTwoSidedQuotes` planner, tracks rolling 5 s book history and fill
 * deltas, and formats results using `planner-replay-lib.ts` helpers.
 *
 * A replay may CHOOSE an experiment; it never JUDGES a preset.
 */

import {
	type CryptoDigitalMarketSpec,
	parseCryptoDigitalMarket,
} from "../../app/src/adapters/server/market-data/crypto-digital-market-parser";
import {
	classifyMetarTemperatureContract,
	getVerifiedIcaoUtcOffsetMin,
	parseWeatherDailyLowMarketSpec,
	parseWeatherFullMarketSpec,
	parseWeatherLocalDayWindow,
	parseWeatherMarketSpec,
	type WeatherFullMarketSpec,
	type WeatherMarketSpec,
} from "../../app/src/adapters/server/market-data/metar-weather-parser";
import type {
	MarketMakerAccountFacts,
	MarketMakerBookFrame,
	MarketMakerConfig,
	MarketMakerGameState,
	MarketMakerHoldingLot,
	MarketMakerOwnOrder,
	MarketMakerTokenFacts,
} from "../../app/src/features/algorithms/market-maker/planner/plan";
import { staleOwnedBids } from "../../app/src/features/algorithms/market-maker/planner/stale-bids";
import {
	type MarketMakerRewardsConfig,
	type MarketMakerRewardsFacts,
	planRewardsOverlay,
	staleOwnedRewardsBids,
} from "../../app/src/features/algorithms/market-maker/rewards-overlay";
import {
	DEFAULT_V3_MAX_FEED_AGE_MS,
	type MarketMakerExternalFairFact,
	type MarketMakerV3Config,
	type MarketMakerV3Input,
	planV3Intelligent,
	staleOwnedV3Bids,
} from "../../app/src/features/algorithms/market-maker/v3-intelligent";
import {
	type MetarLockBookTop,
	type MetarLockConfig,
	type MetarLockOpenOrder,
	planMetarLockOrders,
} from "../../app/src/features/algorithms/metar-lock/planner/plan";
import {
	type MetarDailyLowConfig,
	planMetarDailyLowOrders,
} from "../../app/src/features/algorithms/metar-lock/post-trough";
import type {
	RewardsMakerConfig,
	RewardsMakerOpenOrder,
} from "../../app/src/features/algorithms/rewards-maker/planner/plan";
import { planRewardsMakerWithFeatures } from "../../app/src/features/algorithms/rewards-maker/regime-gate";
import {
	classifyMarket,
	METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
	type MetarWeatherHeldMarket,
	type MetarWeatherRankerVersion,
	type MetarWeatherVersionedCandidateInput,
	type RewardsBookLevel,
	type RewardsCandidateCategory,
	type RewardsCandidateInput,
	type RewardsPreselectSeed,
	type RewardsPricePoint,
	type RewardsRankerVersion,
	type RewardsRankResult,
	rankMetarWeatherAtVersion,
	rankRewardsAtVersion,
	resolveMetarWeatherRankerVersion,
	resolveRewardsRankerVersion,
	selectRewardsSeedsAtVersion,
} from "../../app/src/features/algorithms/selectors";
import {
	computeCscvPbo,
	computeEventQuantMetrics,
	type FiveTermMarkoutFillInput,
	type PboResult,
	type QuantEvaluationMetrics,
} from "../../app/src/features/backtest/quant-metrics";
import {
	createStreamingFeatureEngine,
	type StreamingBookObservation,
	type StreamingExternalFairObservation,
	type StreamingFeatureEngine,
	type StreamingFeatureEngineConfig,
	type StreamingFeatureSnapshot,
	type StreamingTradeObservation,
} from "../../app/src/features/market-features";
import {
	HEDGE_LOT_SUM_TOLERANCE,
	retireMergedLotsFifo,
} from "../../app/src/features/trading/merge-lot-reduction";
import {
	type BinanceKlineTuple,
	createCryptoFairTimeline,
	createKalshiOrderbookTimeline,
	createMetarObsTimeline,
	createMetarWeatherTimeline,
	type ExternalSignalMap,
} from "./external-signals";
import {
	BOOK_WINDOW_MS,
	DEFAULT_REPLAY_OPTIONS,
	type EventNet,
	eventNet,
	type MarketResult,
	type ReplayFill,
	type ReplayPlanner,
	type ReplayResult,
	replayWarnings,
} from "./planner-replay-lib";
import type {
	CryptoFairReplayMode,
	MetarSelectorReplayConfig,
	RewardsSelectorReplayConfig,
} from "./replay-config";
import {
	finalizeDailyRewards,
	mergeDailyGrossRewards,
	type RewardsParamChange,
	rewardsParamsAt,
	scoreRewardsMinute,
} from "./rewards-scoring";

export const REPLAY_CHOOSES_NEVER_JUDGES =
	"REPLAY: CHOOSES AN EXPERIMENT, NEVER JUDGES A PRESET";

export interface CatalogStreamingFeatureTracker {
	observeBook(
		tokenId: string,
		book: StreamingBookObservation | null,
		nowMs?: number,
	): StreamingFeatureSnapshot;
	observeTrade(tokenId: string, trade: StreamingTradeObservation): void;
	observeExternalFair(
		tokenId: string,
		fair: StreamingExternalFairObservation | null,
	): void;
	setEndDateMs(tokenId: string, endDateMs: number | null): void;
	snapshot(tokenId: string, nowMs: number): StreamingFeatureSnapshot;
	reset(tokenId?: string): void;
}

/**
 * Shared replay wrapper over `createStreamingFeatureEngine()` (story.5071 / task.1791071432).
 * Uses the exact same pure engine as live `facts-feed.ts` and `rewards-maker-quote.job.ts`;
 * when `include_features: true` is passed to `/replay/advance-v1` / `/replay/state-v1`,
 * `askDepthWithin2c`, `topBids`/`topAsks` (`obiL5`), `depthImbalance2c`, and `lastTrade*`
 * flow identically from recorded tapes; absent fields fail closed to `null`.
 */
export function createCatalogStreamingFeatureTracker(
	config: StreamingFeatureEngineConfig = {},
): CatalogStreamingFeatureTracker {
	const engines = new Map<string, StreamingFeatureEngine>();
	const getOrCreate = (tokenId: string): StreamingFeatureEngine => {
		let engine = engines.get(tokenId);
		if (!engine) {
			engine = createStreamingFeatureEngine(config);
			engines.set(tokenId, engine);
		}
		return engine;
	};
	return {
		observeBook(tokenId, book, nowMs) {
			return getOrCreate(tokenId).observeBook(book, nowMs);
		},
		observeTrade(tokenId, trade) {
			getOrCreate(tokenId).observeTrade(trade);
		},
		observeExternalFair(tokenId, fair) {
			getOrCreate(tokenId).observeExternalFair(fair);
		},
		setEndDateMs(tokenId, endDateMs) {
			getOrCreate(tokenId).setEndDateMs(endDateMs);
		},
		snapshot(tokenId, nowMs) {
			return getOrCreate(tokenId).snapshot(nowMs);
		},
		reset(tokenId) {
			if (tokenId !== undefined) {
				engines.get(tokenId)?.reset();
				return;
			}
			for (const engine of engines.values()) engine.reset();
		},
	};
}

/** True when a resolved config selects isolated `daily_low` post-trough METAR lock mode. */
export function isMetarDailyLowConfig(
	config: unknown,
): config is MetarDailyLowConfig {
	return (
		typeof config === "object" &&
		config !== null &&
		(config as { temperatureMode?: unknown }).temperatureMode === "daily_low"
	);
}

/** True when a resolved config opts into converged `market-maker` `rewardsBand`. */
export function armHasRewardsBand(
	config:
		| MarketMakerConfig
		| RewardsMakerConfig
		| MetarLockConfig
		| MetarDailyLowConfig,
): boolean {
	return (
		typeof config === "object" &&
		config !== null &&
		"rewardsBand" in config &&
		(config as MarketMakerRewardsConfig).rewardsBand !== undefined
	);
}

/** True when a resolved config opts into `v3` intelligent market making. */
export function isV3Arm(config: unknown): boolean {
	return (
		typeof config === "object" &&
		config !== null &&
		(config as { engineVersion?: unknown }).engineVersion === "v3"
	);
}

/** Exact live Polymarket `fd` taker fee: `round5(shares * r * p * (1 - p))`. */
export function computeTakerFeeUsdc(
	shares: number,
	takerFeeRate: number,
	price: number,
): number {
	if (
		!Number.isFinite(shares) ||
		shares <= 0 ||
		!Number.isFinite(takerFeeRate) ||
		takerFeeRate < 0 ||
		!Number.isFinite(price) ||
		price <= 0 ||
		price >= 1
	) {
		return 0;
	}
	return Math.round(shares * takerFeeRate * price * (1 - price) * 1e5) / 1e5;
}

interface ReplayIntentLike {
	readonly tokenId: string;
	readonly outcome: string;
	readonly level: number;
	readonly limitPrice: number;
	readonly shares: number;
	readonly sizeUsdc: number;
	readonly side?: "BUY" | "SELL";
}

function toExternalFairWire(
	sample: Pick<
		MarketMakerExternalFairFact,
		"pStar" | "sigmaModel" | "observedAtMs" | "sourceId"
	> | null,
): MarketMakerExternalFairFact | null {
	if (!sample) return null;
	// Strictly 4 keys so extra provenance never enters hashed planner facts.
	return {
		pStar: sample.pStar,
		sigmaModel: sample.sigmaModel,
		observedAtMs: sample.observedAtMs,
		sourceId: sample.sourceId,
	};
}

function resolvePitTakerFeeRate(
	m: CatalogReplayMarketMeta,
	nowMs: number,
): number | null {
	const pit = rewardsParamsAt(m, nowMs);
	if (pit.takerFeeRate !== null && pit.takerFeeRate >= 0) {
		return pit.takerFeeRate;
	}
	// Strict NO_LOOKAHEAD: never fall back to top-level copied rm_rows[0] before first marker.
	if (m.rewardsParamSource === "marker") {
		return null;
	}
	if (
		typeof m.takerFeeRate === "number" &&
		Number.isFinite(m.takerFeeRate) &&
		m.takerFeeRate >= 0
	) {
		return m.takerFeeRate;
	}
	return null;
}

const MID_MAX_SPREAD = 0.1;
const HISTORY_LIMIT_MAX = 500;
const EPS = 1e-9;

export interface CatalogReplayTokenMeta {
	readonly tokenId: string;
	readonly outcome: string;
	/** Exact `BinaryOption.outcome` string from the tape (avoids Gamma wording mismatch on `_leg()`). */
	readonly tapeOutcome?: string;
}

export interface CatalogReplayTickChange {
	readonly atMs: number;
	readonly tickSize: number;
}

export interface CatalogReplayMarketMeta {
	readonly conditionId: string;
	readonly eventSlug: string;
	readonly marketSlug: string;
	readonly question: string | null;
	readonly groupItemTitle?: string | null;
	readonly resolutionSource?: string | null;
	readonly sport?: string | null;
	readonly marketType?: string | null;
	readonly volumeUsd?: number | null;
	readonly liquidityUsd?: number | null;
	readonly gameStartTime: string | null;
	readonly endDateIso: string | null;
	readonly scheduledEndDateIso?: string | null;
	readonly tickSize: number;
	readonly minOrderShares: number;
	readonly minOrderUsdc: number | null;
	readonly winnerTokenId: string | null;
	readonly tokens: readonly [CatalogReplayTokenMeta, CatalogReplayTokenMeta];
	readonly feeRateBps?: number | null;
	readonly negRisk?: boolean;
	readonly acceptingOrders?: boolean;
	readonly closed?: boolean;
	readonly endedAtMs?: number | null;
	readonly tickChanges?: readonly CatalogReplayTickChange[];
	readonly bytes?: number;
	readonly rewardsParamSource?: string | null;
	readonly rewardsParamChanges?: readonly RewardsParamChange[] | null;
	readonly rewardsDailyRateUsd?: number | null;
	readonly rewardsMaxSpreadCents?: number | null;
	readonly rewardsMinSizeShares?: number | null;
	readonly takerFeeRate?: number | null;
	readonly category?: string | null;
	readonly volume24hUsd?: number | null;
	readonly initialPriceHistory?: readonly RewardsPricePoint[];
}

export interface CatalogMarketResult extends MarketResult {
	readonly eventSlug: string;
	readonly sport: string | null;
	readonly marketType: string | null;
	readonly negRisk: boolean;
	readonly volumeUsd: number | null;
	readonly liquidityUsd: number | null;
	readonly winnerTokenId: string | null;
	readonly feesUsdc: number;
	readonly makerRebateUsdc: number;
	readonly markout60sMeanCents: number | null;
	readonly markout300sMeanCents: number | null;
	readonly sellProceedsUsdc?: number;
	readonly realizedSellPnlUsdc?: number;
}

export interface CatalogGammaRefreshStats {
	readonly attempted: boolean;
	readonly total: number;
	readonly refreshed: number;
	readonly settled: number;
	readonly errors: number;
	readonly ok: boolean;
}

export interface CatalogReplayMeta {
	readonly startMs: number | null;
	readonly endMs: number | null;
	readonly eventBytes?: Readonly<Record<string, number>>;
	readonly gammaRefresh?: CatalogGammaRefreshStats;
	readonly externalSignals?: ExternalSignalMap;
	readonly binanceKlines?: Readonly<
		Record<string, readonly BinanceKlineTuple[]>
	>;
	readonly markets: readonly CatalogReplayMarketMeta[];
}

export interface CatalogTradeFrame {
	readonly t: number;
	readonly price: number;
	readonly size: number;
	readonly side: "BUY" | "SELL";
	readonly boot_id: string;
}

export interface CatalogBookLastTrade {
	readonly t: number;
	readonly price: number;
	readonly size: number;
	readonly side: "BUY" | "SELL";
}

export interface CatalogDepthFrame {
	readonly t: number;
	readonly bid: number | null;
	readonly ask: number | null;
	readonly bid_depth_2c: number | null;
	readonly epoch: number;
	readonly boot_id: string;
	readonly invalid?: boolean;
	readonly bid_size?: number | null;
	readonly ask_size?: number | null;
	readonly ask_depth_2c?: number | null;
	readonly top_bids?: readonly RewardsBookLevel[] | null;
	readonly top_asks?: readonly RewardsBookLevel[] | null;
}

export interface CatalogFillEvent {
	readonly seq: number;
	readonly order_id: string;
	readonly client_order_id: string;
	readonly token_id: string;
	readonly side: string;
	readonly qty: number;
	readonly notional: number;
	readonly avg_price: number | null;
	readonly fee_usdc: number;
	readonly maker_rebate_usdc: number;
	readonly liquidity: string;
	readonly ts_event_ns: number;
	readonly status: string;
}

export interface CatalogOpenOrdersEntry {
	readonly status: number;
	readonly orders?: readonly PaperOrderReceipt[];
	readonly detail?: unknown;
}

export interface CatalogFillsEntry {
	readonly status: number;
	readonly cursor?: number;
	readonly events?: readonly CatalogFillEvent[];
	readonly detail?: unknown;
}

export interface CatalogAdvanceOptions {
	readonly untilNsStr?: string;
	readonly includeState?: boolean;
	readonly includeBidDepth2c?: boolean;
	readonly depthSampleMs?: number | null;
	readonly maxDepthSamplesPerToken?: number;
	readonly openOrdersAccounts?: readonly string[];
	readonly fillCursors?: Readonly<Record<string, number>>;
	readonly includeL2BandCents?: number | null;
	readonly watchAllSubscribed?: boolean;
	readonly watchTopIids?: readonly string[];
	readonly checkpointStartNsStr?: string;
	readonly checkpointStepMs?: number;
	readonly watchFillAccounts?: readonly string[];
	readonly includeFeatures?: boolean;
}

export interface CatalogAdvanceResponse {
	readonly now_ns: number;
	/** Exact decimal `now_ns` text extracted before `JSON.parse` (avoids float64 ULP loss above 2^53). */
	readonly now_ns_str?: string;
	readonly boot_id: string;
	readonly exhausted: boolean;
	readonly instrument_updates: number;
	readonly book_resets: number;
	readonly tape_gap_count: number;
	readonly read_error_count: number;
	readonly subscribed?: readonly string[];
	readonly books?: Readonly<Record<string, CatalogBookSnapshot>>;
	readonly depth_frames?: Readonly<
		Record<string, readonly CatalogDepthFrame[]>
	>;
	readonly depth_invalidated?: readonly string[];
	readonly trade_frames?: Readonly<
		Record<string, readonly CatalogTradeFrame[]>
	>;
	readonly open_orders?: Readonly<Record<string, CatalogOpenOrdersEntry>>;
	readonly fills?: Readonly<Record<string, CatalogFillsEntry>>;
	readonly checkpoint_scanned?: boolean;
	readonly checkpoint_stopped?: boolean;
	readonly changed_iids?: readonly string[];
	readonly skipped_checkpoint_ms?: readonly number[];
	readonly next_boot_start_ns?: number;
	readonly next_boot_start_ns_str?: string;
	/** Gapped/dropped token InstrumentId strings drained on stitched boot handoffs. */
	readonly gapped_iids?: readonly string[];
	/** Deterministic 12-hex boot id from `X-Paper-Boot-Id` header (distinguishes same-root restarts). */
	readonly paperBootId?: string | null;
}

export type CatalogBatchCommand =
	| {
			readonly op: "cancel";
			readonly account_id: string;
			readonly starting_balance_usdc: number;
			readonly order_id: string;
	  }
	| {
			readonly op: "place_maker";
			readonly request: PlaceMakerRequest;
	  }
	| {
			readonly op: "place_taker_fok";
			readonly request: PlaceTakerFokRequest;
	  }
	| {
			readonly op: "merge_positions";
			readonly request: MergePositionsRequest;
	  };

export interface CatalogBatchCommandResult {
	readonly index: number;
	readonly op: "cancel" | "place_maker" | "place_taker_fok" | "merge_positions";
	readonly status: number;
	readonly boot_id: string;
	readonly body?: PaperOrderReceipt | PaperMergeReceipt;
	readonly detail?: unknown;
}

export interface CatalogBatchCommandsResponse {
	readonly boot_id: string;
	readonly paperBootId?: string | null;
	readonly results: readonly CatalogBatchCommandResult[];
}

export interface CatalogBookSnapshot {
	readonly bid: number | null;
	readonly ask: number | null;
	readonly bid_size: number | null;
	readonly ask_size: number | null;
	readonly bid_depth_2c?: number | null;
	readonly ask_depth_2c?: number | null;
	readonly top_bids?: readonly RewardsBookLevel[] | null;
	readonly top_asks?: readonly RewardsBookLevel[] | null;
	readonly last_trade?: CatalogBookLastTrade | null;
	readonly epoch: number;
	readonly l2_bids?: readonly RewardsBookLevel[];
	readonly l2_asks?: readonly RewardsBookLevel[];
}

function stripBidDepth(hist: MarketMakerBookFrame[]): void {
	for (let i = 0; i < hist.length; i += 1) {
		const frame = hist[i] as MarketMakerBookFrame;
		if (frame.bidDepthWithin2c !== undefined) {
			hist[i] = {
				bestBid: frame.bestBid,
				bestAsk: frame.bestAsk,
				observedAtMs: frame.observedAtMs,
			};
		}
	}
}

export interface CatalogStateResponse {
	readonly now_ns: number;
	/** Exact decimal `now_ns` text extracted before `JSON.parse` (avoids float64 ULP loss above 2^53). */
	readonly now_ns_str?: string;
	readonly boot_id: string;
	readonly exhausted: boolean;
	readonly subscribed: readonly string[];
	readonly books: Readonly<Record<string, CatalogBookSnapshot>>;
	readonly paperBootId?: string | null;
}

export interface PlaceMakerRequest {
	readonly account_id: string;
	readonly starting_balance_usdc: number;
	readonly client_order_id: string;
	readonly market_id: string;
	readonly token_id: string;
	readonly maker_post_only: true;
	readonly outcome: string;
	readonly side: "BUY" | "SELL";
	readonly size_usdc: number;
	readonly limit_price: number;
	readonly attributes: {
		readonly token_id: string;
		readonly orderType: "GTC";
		readonly placement: "limit";
	};
}

export interface PlaceTakerFokRequest {
	readonly account_id: string;
	readonly starting_balance_usdc: number;
	readonly client_order_id: string;
	readonly market_id: string;
	readonly token_id: string;
	readonly maker_post_only: false;
	readonly outcome: string;
	readonly side: "BUY";
	readonly size_usdc: number;
	readonly limit_price: number;
	readonly attributes: {
		readonly token_id: string;
		readonly condition_id: string;
		readonly orderType: "FOK";
		readonly placement: "market_fok";
	};
}

export interface MergePositionsRequest {
	readonly account_id: string;
	readonly starting_balance_usdc: number;
	readonly market_id: string;
	readonly shares?: number;
	readonly min_merge_shares?: number;
	readonly safety_buffer_shares?: number;
	readonly gas_usd?: number;
	readonly action_deadline_at_ms?: number;
	readonly attributes?: Readonly<Record<string, unknown>>;
}

export interface PaperMergeReceipt {
	readonly merge_id: string;
	readonly bootId?: string;
	readonly condition_id: string;
	readonly token_ids: readonly string[];
	readonly merged_shares: number;
	readonly proceeds_usdc: number;
	readonly gas_usd: number;
	readonly recycled_usdc: number;
	readonly remaining_yes_shares: number;
	readonly remaining_no_shares: number;
	readonly balance?: PaperBalanceResponse;
}

export interface PaperOrderReceipt {
	readonly order_id: string;
	readonly client_order_id: string;
	readonly status: string;
	readonly filled_size_usdc: number;
	readonly fill_price?: number;
	readonly total_shares?: number;
	readonly fees_usdc?: number;
	readonly submitted_at: string;
	readonly bootId?: string;
	readonly attributes: {
		readonly tokenId?: string;
		readonly price?: number;
		readonly originalSize?: number;
		readonly sizeMatched?: number;
		readonly side?: string;
		readonly outcome?: string;
		readonly maker_rebate_usdc?: number;
		readonly [k: string]: unknown;
	};
}

export interface PaperHistoryRow {
	readonly order_id: string;
	readonly client_order_id: string;
	readonly token_id: string;
	readonly side: string;
	readonly shares: number;
	readonly amount_usd: number;
	readonly avg_price: number | null;
	readonly fees_usdc: number;
	readonly maker_rebate_usdc: number;
	readonly liquidity: readonly string[];
}

export interface PaperBalanceResponse {
	readonly cash: number;
	readonly free?: number;
	readonly locked?: number;
	readonly starting_balance: number;
	readonly balanceMode?: "single" | "sharded_sum";
}

export type CatalogBootMode = "reset" | "stitched";

export function normalizeCatalogBootMode(
	raw: string | undefined | null,
): CatalogBootMode {
	if (raw === undefined || raw === null || raw === "") {
		return "reset";
	}
	if (raw === "reset" || raw === "stitched") {
		return raw;
	}
	throw new Error(
		`invalid catalog boot mode "${raw}" (expected "reset" or "stitched")`,
	);
}

export interface CatalogReplayHealthDetailsWire {
	readonly boot_mode?: CatalogBootMode;
	readonly boot_change_keys: readonly string[];
	readonly boot_handoff_seamless_keys?: readonly string[];
	readonly boot_handoff_gapped_keys?: readonly string[];
	readonly boot_gap_canceled_orders?: number;
	readonly tape_gap_keys: readonly string[];
	readonly global_read_errors: readonly string[];
	readonly shard_read_errors: number;
}

export interface CatalogReplayClient {
	advance(
		untilMs: number,
		opts?: CatalogAdvanceOptions,
	): Promise<CatalogAdvanceResponse>;
	state(
		includeL2BandCents?: number | null,
		includeFeatures?: boolean,
	): Promise<CatalogStateResponse>;
	placeMaker(req: PlaceMakerRequest): Promise<PaperOrderReceipt>;
	placeTakerFok?(req: PlaceTakerFokRequest): Promise<PaperOrderReceipt>;
	mergePositions?(req: MergePositionsRequest): Promise<PaperMergeReceipt>;
	cancel(accountId: string, orderId: string): Promise<boolean>;
	orders(accountId: string): Promise<PaperOrderReceipt[]>;
	history(accountId: string, limit: number): Promise<PaperHistoryRow[]>;
	balance(accountId: string): Promise<PaperBalanceResponse | null>;
	commandsBatch?(
		commands: readonly CatalogBatchCommand[],
	): Promise<CatalogBatchCommandsResponse>;
	readonly supportsCheckpointAdvance?: boolean;
	replayHealth?(): Promise<CatalogReplayHealthDetailsWire | null>;
	replayProfile?(): Promise<Readonly<Record<string, number>> | null>;
}

export class CatalogHttpError extends Error {
	readonly status: number;
	readonly detail: unknown;

	constructor(status: number, detail: unknown, message?: string) {
		super(
			message ??
				`sidecar HTTP ${status}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`,
		);
		this.name = "CatalogHttpError";
		this.status = status;
		this.detail = detail;
	}
}

export interface HttpCatalogReplayClientOptions {
	readonly startingBalanceUsdc: number;
	readonly fetchFn?: typeof fetch;
}

function detailFromBody(text: string): unknown {
	if (!text) return "";
	try {
		const parsed = JSON.parse(text) as { detail?: unknown };
		return parsed && typeof parsed === "object" && "detail" in parsed
			? parsed.detail
			: parsed;
	} catch {
		return text;
	}
}

const NOW_NS_RE = /"now_ns"\s*:\s*(\d+)/;
const NEXT_BOOT_START_NS_RE = /"next_boot_start_ns"\s*:\s*(\d+)/;

function extractNowNsStr(text: string): string | undefined {
	const match = NOW_NS_RE.exec(text);
	return match?.[1];
}

function extractNextBootStartNsStr(text: string): string | undefined {
	const match = NEXT_BOOT_START_NS_RE.exec(text);
	return match?.[1];
}

function nowNsToBigInt(nowNs: number, nowNsStr?: string): bigint {
	if (nowNsStr && /^\d+$/.test(nowNsStr)) return BigInt(nowNsStr);
	return BigInt(Math.round(nowNs));
}

function ceilNsToMs(ns: bigint): number {
	return Number((ns + 999_999n) / 1_000_000n);
}

function floorNsToMs(ns: bigint): number {
	return Number(ns / 1_000_000n);
}

export function createHttpCatalogReplayClient(
	baseUrl: string,
	options: HttpCatalogReplayClientOptions,
): CatalogReplayClient {
	const root = baseUrl.replace(/\/+$/, "");
	const fetchImpl = options.fetchFn ?? fetch;
	const starting = String(options.startingBalanceUsdc);

	async function requestJson<T>(
		path: string,
		init?: RequestInit,
	): Promise<{
		body: T;
		paperBootId: string | null;
		nowNsStr?: string;
		nextBootStartNsStr?: string;
	}> {
		const res = await fetchImpl(`${root}${path}`, init);
		const paperBootId = res.headers.get("x-paper-boot-id");
		const text = await res.text();
		if (!res.ok) {
			throw new CatalogHttpError(res.status, detailFromBody(text));
		}
		const body = JSON.parse(text) as T;
		return {
			body,
			paperBootId,
			nowNsStr: extractNowNsStr(text),
			nextBootStartNsStr: extractNextBootStartNsStr(text),
		};
	}

	return {
		supportsCheckpointAdvance: true,
		async advance(
			untilMs: number,
			opts?: CatalogAdvanceOptions,
		): Promise<CatalogAdvanceResponse> {
			const extra: Record<string, unknown> = {};
			if (opts?.includeState) extra.include_state = true;
			if (opts?.includeBidDepth2c === false) extra.include_bid_depth_2c = false;
			if (opts?.depthSampleMs !== undefined && opts.depthSampleMs !== null) {
				extra.depth_sample_ms = Math.floor(opts.depthSampleMs);
			}
			if (opts?.maxDepthSamplesPerToken !== undefined) {
				extra.max_depth_samples_per_token = Math.floor(
					opts.maxDepthSamplesPerToken,
				);
			}
			if (opts?.openOrdersAccounts !== undefined) {
				extra.open_orders_accounts = opts.openOrdersAccounts;
			}
			if (opts?.fillCursors !== undefined) {
				extra.fill_cursors = opts.fillCursors;
			}
			if (
				opts?.includeL2BandCents !== undefined &&
				opts.includeL2BandCents !== null
			) {
				extra.include_l2_band_cents = opts.includeL2BandCents;
			}
			if (opts?.watchAllSubscribed) extra.watch_all_subscribed = true;
			if (opts?.watchTopIids !== undefined) {
				extra.watch_top_iids = opts.watchTopIids;
			}
			if (opts?.includeFeatures === true) {
				extra.include_features = true;
			}
			if (opts?.checkpointStepMs !== undefined) {
				extra.checkpoint_step_ns =
					Math.floor(opts.checkpointStepMs) * 1_000_000;
			}
			if (opts?.watchFillAccounts !== undefined) {
				extra.watch_fill_accounts = opts.watchFillAccounts;
			}
			// Inject exact decimal ns fields before JSON stringification to avoid float64 ULP loss.
			const rawFields: string[] = [];
			if (opts?.untilNsStr && /^\d+$/.test(opts.untilNsStr)) {
				rawFields.push(`"until_ns":${opts.untilNsStr}`);
			} else {
				rawFields.push(`"until_ms":${Math.floor(untilMs)}`);
			}
			if (
				opts?.checkpointStartNsStr &&
				/^\d+$/.test(opts.checkpointStartNsStr)
			) {
				rawFields.push(`"checkpoint_start_ns":${opts.checkpointStartNsStr}`);
			}
			const extraJson = JSON.stringify(extra);
			const rawBody =
				extraJson === "{}"
					? `{${rawFields.join(",")}}`
					: `{${rawFields.join(",")},${extraJson.slice(1)}`;
			const { body, paperBootId, nowNsStr, nextBootStartNsStr } =
				await requestJson<CatalogAdvanceResponse>("/replay/advance-v1", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: rawBody,
				});
			return {
				...body,
				paperBootId,
				...(nowNsStr ? { now_ns_str: nowNsStr } : {}),
				...(nextBootStartNsStr
					? { next_boot_start_ns_str: nextBootStartNsStr }
					: {}),
			};
		},
		async commandsBatch(
			commands: readonly CatalogBatchCommand[],
		): Promise<CatalogBatchCommandsResponse> {
			const { body, paperBootId } =
				await requestJson<CatalogBatchCommandsResponse>("/replay/commands-v1", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ commands }),
				});
			return {
				...body,
				paperBootId,
			};
		},
		async state(
			includeL2BandCents?: number | null,
			includeFeatures?: boolean,
		): Promise<CatalogStateResponse> {
			const params: string[] = [];
			if (includeL2BandCents !== undefined && includeL2BandCents !== null) {
				params.push(
					`include_l2_band_cents=${encodeURIComponent(String(includeL2BandCents))}`,
				);
			}
			if (includeFeatures === true) {
				params.push("include_features=true");
			}
			const qs = params.length > 0 ? `?${params.join("&")}` : "";
			const { body, paperBootId, nowNsStr } =
				await requestJson<CatalogStateResponse>(`/replay/state-v1${qs}`);
			return {
				...body,
				paperBootId,
				...(nowNsStr ? { now_ns_str: nowNsStr } : {}),
			};
		},
		async placeMaker(req: PlaceMakerRequest): Promise<PaperOrderReceipt> {
			const { body } = await requestJson<PaperOrderReceipt>(
				"/place-maker-order-v1",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(req),
				},
			);
			return body;
		},
		async placeTakerFok(req: PlaceTakerFokRequest): Promise<PaperOrderReceipt> {
			const { body } = await requestJson<PaperOrderReceipt>(
				"/place-taker-fok-v1",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(req),
				},
			);
			return body;
		},
		async mergePositions(
			req: MergePositionsRequest,
		): Promise<PaperMergeReceipt> {
			const { body } = await requestJson<PaperMergeReceipt>(
				"/merge-positions-v1",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(req),
				},
			);
			return body;
		},
		async cancel(accountId: string, orderId: string): Promise<boolean> {
			const q = new URLSearchParams({
				account_id: accountId,
				starting_balance_usdc: starting,
			});
			const res = await fetchImpl(
				`${root}/orders/${encodeURIComponent(orderId)}/cancel?${q.toString()}`,
				{ method: "POST" },
			);
			if (res.status === 204) return true;
			if (res.status === 404) return false;
			throw new CatalogHttpError(res.status, detailFromBody(await res.text()));
		},
		async orders(accountId: string): Promise<PaperOrderReceipt[]> {
			const q = new URLSearchParams({
				account_id: accountId,
				starting_balance_usdc: starting,
			});
			const { body } = await requestJson<PaperOrderReceipt[]>(
				`/orders?${q.toString()}`,
			);
			return body;
		},
		async history(
			accountId: string,
			limit: number,
		): Promise<PaperHistoryRow[]> {
			const clamped = Math.min(
				HISTORY_LIMIT_MAX,
				Math.max(1, Math.floor(limit)),
			);
			const q = new URLSearchParams({
				account_id: accountId,
				limit: String(clamped),
			});
			const { body } = await requestJson<PaperHistoryRow[]>(
				`/history?${q.toString()}`,
			);
			return body;
		},
		async balance(accountId: string): Promise<PaperBalanceResponse | null> {
			const q = new URLSearchParams({ account_id: accountId });
			const res = await fetchImpl(`${root}/balance?${q.toString()}`);
			if (res.status === 404) return null;
			if (!res.ok) {
				throw new CatalogHttpError(
					res.status,
					detailFromBody(await res.text()),
				);
			}
			return (await res.json()) as PaperBalanceResponse;
		},
		async replayHealth(): Promise<CatalogReplayHealthDetailsWire | null> {
			const res = await fetchImpl(`${root}/replay/health`);
			if (res.status === 404) return null;
			if (!res.ok) {
				throw new CatalogHttpError(
					res.status,
					detailFromBody(await res.text()),
				);
			}
			return (await res.json()) as CatalogReplayHealthDetailsWire;
		},
		async replayProfile(): Promise<Readonly<Record<string, number>> | null> {
			const res = await fetchImpl(`${root}/replay/health?include_profile=1`);
			if (res.status === 404) return null;
			if (!res.ok) {
				throw new CatalogHttpError(
					res.status,
					detailFromBody(await res.text()),
				);
			}
			const body = (await res.json()) as {
				profile?: Record<string, number>;
			};
			return body.profile ?? null;
		},
	};
}

export type CatalogAlgorithmId =
	| "poly.market-maker.two-sided"
	| "poly.rewards-maker"
	| "poly.metar-lock";

export interface CatalogArmSpec {
	readonly spec: string;
	readonly config:
		| MarketMakerConfig
		| RewardsMakerConfig
		| MetarLockConfig
		| MetarDailyLowConfig;
	readonly hash: string;
	readonly overrides?: Readonly<Record<string, unknown>>;
	readonly accountId?: string;
	readonly rewardsSelector?: RewardsSelectorReplayConfig;
	readonly metarSelector?: MetarSelectorReplayConfig | null;
	readonly cryptoFairMode?: CryptoFairReplayMode;
}

export interface CatalogArmMetarSelectorSummary {
	readonly version: string;
	readonly maxMarkets: number | null;
	readonly evaluations: number;
	readonly uniqueAdmittedMarkets: number;
	readonly totalAdmittedMarketMinutes: number;
	readonly excludedByReason: Readonly<Record<string, number>>;
}

export interface CatalogArmRewardsSelectorSummary {
	readonly version: string;
	readonly scoringSlotCapUsd: number;
	readonly maxMarkets: number | null;
	readonly evaluations: number;
	readonly uniqueAdmittedMarkets: number;
	readonly totalAdmittedMarketMinutes: number;
	readonly preselectFiltered: number;
	readonly excludedByReason: Readonly<Record<string, number>>;
}

export interface MergeSimOptions {
	readonly enabled: boolean;
	readonly minMergeShares: number;
	readonly safetyBufferShares: number;
	readonly gasUsdPerMerge: number;
}

export const DEFAULT_CATALOG_PLACE_LATENCY_MS = 170;
export const DEFAULT_CATALOG_CANCEL_LATENCY_MS = 40;
export const DEFAULT_CATALOG_FRAME_CHECK_MS = 500;
export const MAX_CATALOG_LATENCY_MS = 5_000;

export interface CatalogExecutionModel {
	readonly placeLatencyMs: number;
	readonly cancelLatencyMs: number;
	readonly frameCheckMs: number;
}

export interface CatalogReplayProfile {
	readonly advanceCalls: number;
	readonly advanceHttpMs: number;
	readonly commandsCalls: number;
	readonly commandsHttpMs: number;
	readonly jsPlanMs: number;
	readonly jsFrameCheckMs: number;
	readonly jsRecordBooksMs: number;
	readonly interBootSkips: number;
}

export interface CatalogReplayOptions {
	readonly cycleMs: number;
	readonly startingBalanceUsdc: number;
	readonly markoutsMs: readonly number[];
	/** Sub-cycle bidDepthWithin2c sample period in ms (null disables). */
	readonly depthSampleMs?: number | null;
	/** Max buffered sub-cycle samples per token per cycle (1..64, default 16). */
	readonly maxDepthSamplesPerToken?: number;
	/** Simulated one-way order placement latency in ms (programmatic default 0; CLI/runner default 170). */
	readonly placeLatencyMs?: number;
	/** Simulated one-way order cancel latency in ms (programmatic default 0; CLI/runner default 40). */
	readonly cancelLatencyMs?: number;
	/** Sub-cycle eager stale-bid frame-cancel interval in ms (0 disables; programmatic default 0; CLI/runner default 500). */
	readonly frameCheckMs?: number;
	/** Use batched advance-v1 + commands-v1 IPC when supported by client (default true). */
	readonly useBatchedIpc?: boolean;
	/** Target algorithm family (defaults to `poly.market-maker.two-sided`). */
	readonly algorithmId?: CatalogAlgorithmId;
	/** Opt-in Arm 3 TS-only slot-cap recycling simulation (default disabled, task.1791071372). */
	readonly mergeSim?: MergeSimOptions;
	/** Optional rewards selector version resolver (defaults to `resolveRewardsRankerVersion`). */
	readonly resolveRewardsSelector?: (
		version: string | undefined,
	) => RewardsRankerVersion | null;
	/** Optional callback invoked once with per-shard profiling timers on completion. */
	readonly onProfile?: (profile: CatalogReplayProfile) => void;
	/** Optional metar-weather selector version resolver (defaults to `resolveMetarWeatherRankerVersion`). */
	readonly resolveMetarSelector?: (
		version: string | undefined,
	) => MetarWeatherRankerVersion | null;
	/** Cross-boot handoff continuity mode (defaults to `"reset"` for `ABSENT_IS_OLD` parity). */
	readonly bootMode?: CatalogBootMode;
}

export const DEFAULT_CATALOG_REPLAY_OPTIONS: CatalogReplayOptions =
	Object.freeze({
		cycleMs: DEFAULT_REPLAY_OPTIONS.cycleMs,
		startingBalanceUsdc: 1_000,
		markoutsMs: DEFAULT_REPLAY_OPTIONS.markoutsMs,
		placeLatencyMs: DEFAULT_CATALOG_PLACE_LATENCY_MS,
		cancelLatencyMs: DEFAULT_CATALOG_CANCEL_LATENCY_MS,
		frameCheckMs: DEFAULT_CATALOG_FRAME_CHECK_MS,
	});

export interface CatalogHealthStats {
	readonly bootChanges: number;
	readonly tapeGaps: number;
	readonly feedGapUnknownEvents: number;
	readonly readErrors: number;
	readonly instrumentUpdates: number;
	readonly bookResets: number;
	readonly stateLostEvents: number;
	readonly accountFaults: number;
	readonly placeRefused: number;
	readonly placeRefusedByReason: Readonly<Record<string, number>>;
	readonly historyTruncated: boolean;
	readonly freeBalanceRejects?: number;
	readonly bootHandoffsSeamless?: number;
	readonly bootHandoffsGapped?: number;
	readonly bootGapCanceledOrders?: number;
	readonly gammaRefreshOk?: boolean | null;
	readonly gammaRefreshErrors?: number;
}

export interface CatalogArmResult {
	readonly accountId: string;
	readonly spec: string;
	readonly hash: string;
	readonly result: Omit<ReplayResult, "markets"> & {
		readonly markets: readonly CatalogMarketResult[];
	};
	readonly feesUsdc: number;
	readonly makerRebateUsdc: number;
	readonly finalBalance: PaperBalanceResponse | null;
	readonly unpricedMarkets: readonly string[];
	readonly eventNets: readonly EventNet[];
	readonly modeledRewardsUsdc?: number | null;
	readonly modeledGrossRewardsUsdc?: number | null;
	readonly scoringMinutes?: number;
	readonly quotedMinutes?: number;
	/** Optional Arm 3 simulated merge metrics (omitted when mergeSim is disabled, task.1791071372). */
	readonly simulatedMergesCount?: number;
	readonly simulatedMergedPairs?: number;
	readonly simulatedMergeCostRetiredUsdc?: number;
	readonly simulatedMergeGasUsdc?: number;
	readonly simulatedRecycledUsdc?: number;
	/** Internal per-UTC-day gross rewards map for cross-shard cliff merging (never serialized). */
	readonly dailyGrossRewardsByUtcDay?: Readonly<Record<string, number>>;
	/** Optional per-arm rewards-ranker selector replay telemetry (CLI `--json-out`; omitted when unused). */
	readonly rewardsSelector?: CatalogArmRewardsSelectorSummary;
	/** Optional per-arm metar-weather-ranker selector replay telemetry (omitted when unused). */
	readonly metarSelector?: CatalogArmMetarSelectorSummary;
	/** Optional post-only SELL and taker FOK telemetry (omitted when zero/unused). */
	readonly sellProceedsUsdc?: number;
	readonly realizedSellPnlUsdc?: number;
	readonly sellFillsCount?: number;
	readonly sellsRefusedInsufficientInventory?: number;
	readonly sellOverfillAnomalies?: number;
	readonly takerFillsCount?: number;
	readonly takerFeesUsdc?: number;
	readonly takerFeePatchedCount?: number;
	readonly takesSkippedCancelRace?: number;
	readonly takesNoMatch?: number;
	readonly takesRefusedByReason?: Readonly<Record<string, number>>;
	/** Optional sub-cycle eager frame-cancel telemetry (omitted when zero). */
	readonly frameCancelsSent?: number;
	readonly frameCancelsRaced?: number;
	/** Standardized event-grouped quant metrics (task.1791071450). */
	readonly quantMetrics?: QuantEvaluationMetrics | null;
}

export interface CatalogHealthDetails {
	readonly bootMode?: CatalogBootMode;
	readonly bootChangeKeys?: readonly string[];
	readonly bootHandoffSeamlessKeys?: readonly string[];
	readonly bootHandoffGappedKeys?: readonly string[];
	readonly bootGapCanceledOrders?: number;
	readonly tapeGapKeys?: readonly string[];
	readonly globalReadErrors?: readonly string[];
	readonly shardReadErrors?: number;
}

export interface CatalogReplayReport {
	readonly banner: typeof REPLAY_CHOOSES_NEVER_JUDGES;
	readonly startMs: number;
	readonly endMs: number;
	readonly cycles: number;
	readonly warnings: readonly string[];
	readonly health: CatalogHealthStats;
	readonly healthDetails?: CatalogHealthDetails;
	readonly shardStartingBalanceUsdc?: number;
	readonly executionModel?: CatalogExecutionModel;
	/** Run-level cross-arm CSCV Probability of Backtest Overfitting (task.1791071450). */
	readonly cscvPbo?: PboResult | null;
	readonly arms: readonly CatalogArmResult[];
}

export const CATALOG_RSS_CONSTANTS = Object.freeze({
	BASE_SIDECAR_MB: 300,
	MB_PER_MARKET: 6,
	TS_CLIENT_MB: 350,
	RSS_PRELAUNCH_LIMIT_MB: 3072,
	RSS_RUNTIME_KILL_MB: 3328,
});

export interface CatalogEventShard {
	readonly index: number;
	readonly eventSlugs: readonly string[];
	readonly conditions: readonly string[];
	readonly markets: readonly CatalogReplayMarketMeta[];
	readonly weight: number;
}

export interface CatalogShardPlan {
	readonly workers: number;
	readonly estimatedMb: number;
	readonly throttled: boolean;
	readonly exceedsLimit: boolean;
	readonly warning: string | null;
	readonly shards: readonly CatalogEventShard[];
}

export function planEventShards(
	meta: CatalogReplayMeta,
	requestedWorkers: number,
	rssPrelaunchLimitMb: number = CATALOG_RSS_CONSTANTS.RSS_PRELAUNCH_LIMIT_MB,
): CatalogShardPlan {
	if (
		!Number.isInteger(requestedWorkers) ||
		requestedWorkers < 1 ||
		requestedWorkers > 16
	) {
		throw new Error(
			`workers must be an integer between 1 and 16 (got ${requestedWorkers})`,
		);
	}
	if (
		!Number.isInteger(rssPrelaunchLimitMb) ||
		!Number.isFinite(rssPrelaunchLimitMb) ||
		rssPrelaunchLimitMb < 512
	) {
		throw new Error(
			`rssPrelaunchLimitMb must be an integer >= 512 (got ${rssPrelaunchLimitMb})`,
		);
	}
	const groups = new Map<string, CatalogReplayMarketMeta[]>();
	for (const m of meta.markets) {
		const slug = m.eventSlug || m.conditionId;
		const list = groups.get(slug) ?? [];
		list.push(m);
		groups.set(slug, list);
	}
	const weights = new Map<string, number>();
	for (const [slug, items] of groups) {
		const eb = meta.eventBytes?.[slug];
		if (typeof eb === "number" && Number.isFinite(eb) && eb > 0) {
			weights.set(slug, eb);
		} else {
			const mBytes = items.reduce(
				(acc, m) =>
					acc +
					(typeof m.bytes === "number" &&
					Number.isFinite(m.bytes) &&
					m.bytes > 0
						? m.bytes
						: 0),
				0,
			);
			weights.set(slug, mBytes > 0 ? mBytes : items.length);
		}
	}
	const sortedSlugs = [...groups.keys()].sort((a, b) => {
		const wa = weights.get(a) ?? 0;
		const wb = weights.get(b) ?? 0;
		if (wb !== wa) return wb - wa;
		return cmpStr(a, b);
	});
	const pack = (
		k: number,
	): { shards: CatalogEventShard[]; estimatedMb: number } => {
		const bins = Array.from({ length: k }, (_, index) => ({
			index,
			weight: 0,
			eventSlugs: [] as string[],
			markets: [] as CatalogReplayMarketMeta[],
		}));
		for (const slug of sortedSlugs) {
			const items = groups.get(slug) as CatalogReplayMarketMeta[];
			let target = bins[0] as (typeof bins)[number];
			for (let i = 1; i < bins.length; i++) {
				const cand = bins[i] as (typeof bins)[number];
				if (
					cand.weight < target.weight ||
					(cand.weight === target.weight &&
						cand.markets.length < target.markets.length)
				) {
					target = cand;
				}
			}
			target.weight += weights.get(slug) ?? 0;
			target.eventSlugs.push(slug);
			target.markets.push(...items);
		}
		const shards: CatalogEventShard[] = bins.map((b) => ({
			index: b.index,
			eventSlugs: [...b.eventSlugs].sort(cmpStr),
			conditions: [
				...new Set(b.markets.map((m) => m.conditionId.toLowerCase())),
			].sort(cmpStr),
			markets: [...b.markets].sort(
				(a, bM) =>
					cmpStr(a.eventSlug, bM.eventSlug) ||
					cmpStr(a.marketSlug, bM.marketSlug) ||
					cmpStr(a.conditionId, bM.conditionId),
			),
			weight: b.weight,
		}));
		const estimatedMb =
			shards.reduce(
				(acc, s) =>
					acc +
					CATALOG_RSS_CONSTANTS.BASE_SIDECAR_MB +
					s.markets.length * CATALOG_RSS_CONSTANTS.MB_PER_MARKET,
				0,
			) + CATALOG_RSS_CONSTANTS.TS_CLIENT_MB;
		return { shards, estimatedMb };
	};

	let workers = Math.min(requestedWorkers, Math.max(1, sortedSlugs.length));
	let packed = pack(workers);
	let throttled = false;
	let exceedsLimit = false;
	let warning: string | null = null;
	const condHexRe = /^0x[0-9a-f]{64}$/;
	const allHex = packed.shards.every((s) =>
		s.conditions.every((c) => condHexRe.test(c)),
	);
	if (workers > 1 && !allHex) {
		workers = 1;
		packed = pack(1);
		throttled = true;
		warning = "non-hex conditionId detected in metadata; forcing workers=1";
	}
	if (packed.estimatedMb > rssPrelaunchLimitMb && workers > 1) {
		const prevWorkers = workers;
		const prevMb = packed.estimatedMb;
		while (workers > 1 && packed.estimatedMb > rssPrelaunchLimitMb) {
			workers -= 1;
			packed = pack(workers);
		}
		throttled = true;
		warning = `estimated RSS ${prevMb} MiB for ${prevWorkers} shards exceeds ${rssPrelaunchLimitMb} MiB limit; auto-throttled to workers=${workers} (${packed.estimatedMb} MiB)`;
	}
	if (packed.estimatedMb > rssPrelaunchLimitMb) {
		exceedsLimit = true;
		warning = `estimated RSS ${packed.estimatedMb} MiB for ${meta.markets.length} markets (workers=${workers}) exceeds ${rssPrelaunchLimitMb} MiB pre-launch limit`;
	}
	return {
		workers,
		estimatedMb: packed.estimatedMb,
		throttled,
		exceedsLimit,
		warning,
		shards: packed.shards,
	};
}

function sumNumberMaps(
	maps: readonly Readonly<Record<string, number>>[],
): Record<string, number> {
	const acc = new Map<string, number>();
	for (const m of maps) {
		for (const [k, v] of Object.entries(m)) {
			if (FORBIDDEN_REASON_KEYS.has(k)) continue;
			acc.set(k, (acc.get(k) ?? 0) + v);
		}
	}
	const out: Record<string, number> = {};
	for (const k of [...acc.keys()].sort(cmpStr)) {
		out[k] = acc.get(k) as number;
	}
	return out;
}

/**
 * Shard-invariant bankroll allocation (bug.5349).
 *
 * - Auto-sized (`startingBalanceUsdc === null`): allocates `shardMarkets * perMarketDefaultUsdc`
 *   (or `perMarketDefaultUsdc` on shard 0 when `totalMarkets === 0`).
 * - Explicit (`startingBalanceUsdc !== null`): allocates exact integer cents across shards
 *   using Hamilton largest-remainder rounding over `shardMarketCounts` with deterministic
 *   lowest-`shardIndex` tie-breaks so `sum(allocations) === startingBalanceUsdc`.
 */
export function computeShardStartingBalanceUsdc(args: {
	readonly startingBalanceUsdc: number | null;
	readonly totalMarkets: number;
	readonly shardMarkets: number;
	readonly perMarketDefaultUsdc?: number;
	readonly shardIndex?: number;
	readonly shardMarketCounts?: readonly number[];
}): number {
	const perMarket =
		args.perMarketDefaultUsdc ??
		DEFAULT_CATALOG_REPLAY_OPTIONS.startingBalanceUsdc;
	if (!Number.isFinite(perMarket) || !(perMarket > 0)) {
		throw new Error("perMarketDefaultUsdc must be a positive finite number");
	}
	const shardIndex = args.shardIndex ?? 0;
	const totalMarkets = Math.max(0, Math.trunc(args.totalMarkets));
	const shardMarkets = Math.max(0, Math.trunc(args.shardMarkets));

	if (args.startingBalanceUsdc === null) {
		if (totalMarkets === 0) {
			return shardIndex === 0 ? perMarket : 0;
		}
		return shardMarkets === 0 ? 0 : shardMarkets * perMarket;
	}

	if (
		!Number.isFinite(args.startingBalanceUsdc) ||
		!(args.startingBalanceUsdc > 0)
	) {
		throw new Error("startingBalanceUsdc must be a positive finite number");
	}
	if (totalMarkets === 0) {
		return shardIndex === 0 ? args.startingBalanceUsdc : 0;
	}
	if (shardMarkets === 0) {
		return 0;
	}

	const counts = args.shardMarketCounts;
	if (!counts || counts.length === 0) {
		return (args.startingBalanceUsdc * shardMarkets) / totalMarkets;
	}
	const totalCents = Math.round(args.startingBalanceUsdc * 100);
	const activeIndices: number[] = [];
	let sumCount = 0;
	for (let i = 0; i < counts.length; i++) {
		const c = Math.max(0, Math.trunc(counts[i] ?? 0));
		if (c > 0) {
			activeIndices.push(i);
			sumCount += c;
		}
	}
	if (activeIndices.length === 0 || sumCount === 0) {
		return shardIndex === 0 ? args.startingBalanceUsdc : 0;
	}
	if (totalCents < activeIndices.length) {
		throw new Error(
			`startingBalanceUsdc (${args.startingBalanceUsdc}) must be at least $0.01 per active shard (${activeIndices.length} active shard(s))`,
		);
	}
	const allocCents = new Array<number>(counts.length).fill(0);
	const remainders: { index: number; rem: number }[] = [];
	let assigned = 0;
	for (const i of activeIndices) {
		const c = Math.max(0, Math.trunc(counts[i] ?? 0));
		const exact = (totalCents * c) / sumCount;
		const floored = Math.floor(exact);
		allocCents[i] = floored;
		assigned += floored;
		remainders.push({ index: i, rem: exact - floored });
	}
	remainders.sort((a, b) => b.rem - a.rem || a.index - b.index);
	const left = totalCents - assigned;
	for (let k = 0; k < left; k++) {
		const idx = (remainders[k] as { index: number }).index;
		allocCents[idx] = (allocCents[idx] ?? 0) + 1;
	}
	const mine = allocCents[shardIndex] ?? 0;
	if (mine <= 0) {
		// Guarantee non-empty shards remain > 0 for tiny CLI float bankrolls.
		throw new Error(
			`startingBalanceUsdc (${args.startingBalanceUsdc}) allocated $0.00 to non-empty shard ${shardIndex}`,
		);
	}
	return mine / 100;
}

function attachCatalogQuantMetrics(arms: readonly CatalogArmResult[]): {
	readonly arms: CatalogArmResult[];
	readonly cscvPbo: PboResult | null;
} {
	const trials = Math.max(1, arms.length);
	const settledByArm: Map<string, EventNet>[] = [];
	const updatedArms = arms.map((arm) => {
		const fullySettled = arm.eventNets.filter(
			(ev) =>
				ev.markets > 0 &&
				ev.settledMarkets === ev.markets &&
				Number.isFinite(ev.net),
		);
		const evMap = new Map<string, EventNet>();
		for (const ev of fullySettled) evMap.set(ev.eventSlug, ev);
		settledByArm.push(evMap);

		const marketByCond = new Map<string, CatalogMarketResult>();
		for (const m of arm.result.markets) {
			marketByCond.set(m.conditionId.toLowerCase(), m);
		}
		const fillInputs: FiveTermMarkoutFillInput[] = arm.result.fills.map((f) => {
			const m = marketByCond.get(f.conditionId.toLowerCase());
			const settlementOutcome: 0 | 1 | null =
				m?.settled && m.winnerTokenId !== null
					? f.tokenId === m.winnerTokenId
						? 1
						: 0
					: null;
			const side: 1 | -1 | null =
				f.side === "BUY" ? 1 : f.side === "SELL" ? -1 : null;
			return {
				side,
				midAtDecision: f.midAtDecision ?? null,
				fillPrice: f.price,
				midAt60s: f.midAt60s ?? null,
				settlementOutcome,
				feePerShare: f.feePerShare ?? null,
			};
		});

		const quantMetrics = computeEventQuantMetrics({
			events: fullySettled.map((ev) => ({
				eventKey: ev.eventSlug,
				netUsdc: ev.net,
				costUsdc: ev.costUsdc ?? null,
				settledAtMs: ev.endedAtMs ?? null,
			})),
			trialCount: trials,
			fills: fillInputs,
		});
		return { ...arm, quantMetrics };
	});

	let cscvPbo: PboResult | null = null;
	if (updatedArms.length >= 2 && settledByArm.length >= 2) {
		const firstMap = settledByArm[0] as Map<string, EventNet>;
		const commonSlugs = [...firstMap.keys()].filter((slug) =>
			settledByArm.every((mp) => mp.has(slug)),
		);
		if (commonSlugs.length >= 8) {
			const allTimestamped = commonSlugs.every((slug) =>
				settledByArm.every((mp) => {
					const ts = mp.get(slug)?.endedAtMs;
					return typeof ts === "number" && Number.isFinite(ts);
				}),
			);
			const orderedSlugs = [...commonSlugs].sort((a, b) => {
				if (allTimestamped) {
					const ta = firstMap.get(a)?.endedAtMs as number;
					const tb = firstMap.get(b)?.endedAtMs as number;
					if (ta !== tb) return ta - tb;
				}
				return cmpStr(a, b);
			});
			const matrix = settledByArm.map((mp) =>
				orderedSlugs.map((slug) => (mp.get(slug) as EventNet).net),
			);
			const res = computeCscvPbo(matrix, 8);
			cscvPbo = res.pbo === null ? null : res;
		}
	}

	return { arms: updatedArms, cscvPbo };
}

export function mergeCatalogReplayReports(
	shards: readonly CatalogReplayReport[],
	options: {
		readonly startingBalanceUsdc: number;
		readonly meta?: CatalogReplayMeta;
	},
): CatalogReplayReport {
	if (shards.length === 0) {
		throw new Error("cannot merge zero shard reports");
	}
	if (shards.length === 1) {
		return shards[0] as CatalogReplayReport;
	}
	const first = shards[0] as CatalogReplayReport;
	const armCount = first.arms.length;
	const hasAnyExecutionModel = shards.some(
		(s) => s.executionModel !== undefined,
	);
	let mergedExecutionModel: CatalogExecutionModel | undefined;
	if (hasAnyExecutionModel) {
		const refEm = first.executionModel;
		if (!refEm) {
			throw new Error(
				"shard 0 is missing executionModel while another shard specifies it",
			);
		}
		for (let s = 1; s < shards.length; s++) {
			const em = (shards[s] as CatalogReplayReport).executionModel;
			if (
				!em ||
				em.placeLatencyMs !== refEm.placeLatencyMs ||
				em.cancelLatencyMs !== refEm.cancelLatencyMs ||
				em.frameCheckMs !== refEm.frameCheckMs
			) {
				throw new Error(
					`shard ${s} executionModel (${JSON.stringify(em)}) does not match shard 0 (${JSON.stringify(refEm)})`,
				);
			}
		}
		mergedExecutionModel = { ...refEm };
	}
	for (let s = 1; s < shards.length; s++) {
		const sh = shards[s] as CatalogReplayReport;
		if (sh.arms.length !== armCount) {
			throw new Error(
				`shard ${s} arm count ${sh.arms.length} does not match shard 0 (${armCount})`,
			);
		}
		for (let i = 0; i < armCount; i++) {
			const a0 = first.arms[i] as CatalogArmResult;
			const as = sh.arms[i] as CatalogArmResult;
			if (a0.spec !== as.spec || a0.hash !== as.hash) {
				throw new Error(
					`shard ${s} arm ${i} (${as.spec}/${as.hash}) does not match shard 0 (${a0.spec}/${a0.hash})`,
				);
			}
		}
	}

	const eventSlugByCond = new Map<string, string>();
	if (options.meta) {
		for (const m of options.meta.markets) {
			eventSlugByCond.set(m.conditionId.toLowerCase(), m.eventSlug);
		}
	}

	const startBal = options.startingBalanceUsdc;
	const totalStartBal = shards.reduce(
		(acc, s) => acc + (s.shardStartingBalanceUsdc ?? startBal),
		0,
	);
	const warningsSet = new Set<string>();
	const warnings: string[] = [];
	const pushWarn = (w: string): void => {
		if (!warningsSet.has(w)) {
			warningsSet.add(w);
			warnings.push(w);
		}
	};
	for (const sh of shards) {
		for (const w of sh.warnings) pushWarn(w);
	}
	pushWarn(
		`sharded_sum bankroll across ${shards.length} shards: total starting balance ${totalStartBal.toFixed(2)} USDC (cross-event cash contention is not pooled across shards)`,
	);

	const mergedArms: CatalogArmResult[] = [];
	for (let i = 0; i < armCount; i++) {
		const armShards = shards.map((sh) => sh.arms[i] as CatalogArmResult);
		const ref = armShards[0] as CatalogArmResult;

		const fills = armShards
			.flatMap((a) => a.result.fills)
			.sort(
				(a, b) =>
					a.t - b.t ||
					cmpStr(a.conditionId, b.conditionId) ||
					cmpStr(a.tokenId, b.tokenId) ||
					a.price - b.price ||
					a.shares - b.shares ||
					(Number.isFinite(a.queueAheadAtPlacement)
						? a.queueAheadAtPlacement
						: -1) -
						(Number.isFinite(b.queueAheadAtPlacement)
							? b.queueAheadAtPlacement
							: -1),
			);
		const markets = armShards
			.flatMap((a) => a.result.markets)
			.sort((a, b) => {
				const ea = eventSlugByCond.get(a.conditionId.toLowerCase()) ?? a.slug;
				const eb = eventSlugByCond.get(b.conditionId.toLowerCase()) ?? b.slug;
				return (
					cmpStr(ea, eb) ||
					cmpStr(a.slug, b.slug) ||
					cmpStr(a.conditionId, b.conditionId)
				);
			});

		const seenEvents = new Set<string>();
		const eventNets: EventNet[] = [];
		for (const a of armShards) {
			for (const en of a.eventNets) {
				if (seenEvents.has(en.eventSlug)) {
					throw new Error(
						`eventSlug ${en.eventSlug} appeared in multiple shards (events must not split across shards)`,
					);
				}
				seenEvents.add(en.eventSlug);
				eventNets.push(en);
			}
		}
		eventNets.sort((a, b) => cmpStr(a.eventSlug, b.eventSlug));

		const unpricedMarkets = armShards
			.flatMap((a) => a.unpricedMarkets)
			.sort(cmpStr);
		const cycles = Math.max(...armShards.map((a) => a.result.cycles));
		const endMs = Math.max(...armShards.map((a) => a.result.endMs));
		const postOnlyRejects = armShards.reduce(
			(acc, a) => acc + a.result.postOnlyRejects,
			0,
		);
		const plans = armShards.reduce((acc, a) => acc + a.result.plans, 0);
		const hedgeCapBound = armShards.reduce(
			(acc, a) => acc + a.result.hedgeCapBound,
			0,
		);
		const hedgeLotsUnknown = armShards.reduce(
			(acc, a) => acc + a.result.hedgeLotsUnknown,
			0,
		);
		const feesUsdc = armShards.reduce((acc, a) => acc + a.feesUsdc, 0);
		const makerRebateUsdc = armShards.reduce(
			(acc, a) => acc + a.makerRebateUsdc,
			0,
		);
		const refusedByReason = sumNumberMaps(
			armShards.map((a) => a.result.refusedByReason),
		);

		const hasLostBalance = armShards.some((a) => a.finalBalance === null);
		const bals = armShards
			.map((a) => a.finalBalance)
			.filter((b): b is PaperBalanceResponse => b !== null);
		if (hasLostBalance) {
			const lostCount = armShards.filter((a) => a.finalBalance === null).length;
			pushWarn(
				`arm ${ref.spec} (${ref.accountId}) lost finalBalance on ${lostCount}/${armShards.length} shard(s); aggregate balance is ${bals.length > 0 ? "partial" : "unavailable"}`,
			);
		}
		let finalBalance: PaperBalanceResponse | null = null;
		if (bals.length > 0) {
			const cash = bals.reduce((acc, b) => acc + b.cash, 0);
			const locked = bals.reduce((acc, b) => acc + (b.locked ?? 0), 0);
			const free = bals.reduce((acc, b) => acc + (b.free ?? b.cash), 0);
			const startingSum = bals.reduce(
				(acc, b) => acc + (b.starting_balance ?? startBal),
				0,
			);
			finalBalance = {
				cash,
				free,
				locked,
				starting_balance: startingSum,
				balanceMode: "sharded_sum",
			};
		}

		const hasRewards = armShards.some(
			(a) =>
				a.dailyGrossRewardsByUtcDay !== undefined ||
				a.scoringMinutes !== undefined ||
				a.quotedMinutes !== undefined,
		);
		let rewardsFields: Partial<
			Pick<
				CatalogArmResult,
				| "modeledRewardsUsdc"
				| "modeledGrossRewardsUsdc"
				| "scoringMinutes"
				| "quotedMinutes"
				| "dailyGrossRewardsByUtcDay"
			>
		> = {};
		if (hasRewards) {
			const mergedDaily = mergeDailyGrossRewards(
				armShards.map((a) => a.dailyGrossRewardsByUtcDay),
			);
			const finalized = finalizeDailyRewards(mergedDaily);
			rewardsFields = {
				modeledRewardsUsdc: finalized.modeledRewardsUsdc,
				modeledGrossRewardsUsdc: finalized.modeledGrossRewardsUsdc,
				scoringMinutes: armShards.reduce(
					(acc, a) => acc + (a.scoringMinutes ?? 0),
					0,
				),
				quotedMinutes: armShards.reduce(
					(acc, a) => acc + (a.quotedMinutes ?? 0),
					0,
				),
				dailyGrossRewardsByUtcDay: mergedDaily,
			};
		}

		const hasSimMerge = armShards.some(
			(a) => a.simulatedMergesCount !== undefined,
		);
		const simMergeFields: Partial<
			Pick<
				CatalogArmResult,
				| "simulatedMergesCount"
				| "simulatedMergedPairs"
				| "simulatedMergeCostRetiredUsdc"
				| "simulatedMergeGasUsdc"
				| "simulatedRecycledUsdc"
			>
		> = hasSimMerge
			? {
					simulatedMergesCount: armShards.reduce(
						(acc, a) => acc + (a.simulatedMergesCount ?? 0),
						0,
					),
					simulatedMergedPairs: armShards.reduce(
						(acc, a) => acc + (a.simulatedMergedPairs ?? 0),
						0,
					),
					simulatedMergeCostRetiredUsdc: armShards.reduce(
						(acc, a) => acc + (a.simulatedMergeCostRetiredUsdc ?? 0),
						0,
					),
					simulatedMergeGasUsdc: armShards.reduce(
						(acc, a) => acc + (a.simulatedMergeGasUsdc ?? 0),
						0,
					),
					simulatedRecycledUsdc: armShards.reduce(
						(acc, a) => acc + (a.simulatedRecycledUsdc ?? 0),
						0,
					),
				}
			: {};

		const selectorShards = armShards
			.map((a) => a.rewardsSelector)
			.filter((s): s is CatalogArmRewardsSelectorSummary => s !== undefined);
		let rewardsSelectorFields: Partial<
			Pick<CatalogArmResult, "rewardsSelector">
		> = {};
		if (selectorShards.length > 0) {
			const firstSel = selectorShards[0] as CatalogArmRewardsSelectorSummary;
			if (firstSel.maxMarkets !== null && shards.length > 1) {
				pushWarn(
					`arm ${ref.spec} (${ref.accountId}) applied rewardsSelectorMaxMarkets=${firstSel.maxMarkets} per shard across ${shards.length} shards (global top-K is not pooled across shards)`,
				);
			}
			rewardsSelectorFields = {
				rewardsSelector: {
					version: firstSel.version,
					scoringSlotCapUsd: firstSel.scoringSlotCapUsd,
					maxMarkets: firstSel.maxMarkets,
					evaluations: Math.max(...selectorShards.map((s) => s.evaluations)),
					uniqueAdmittedMarkets: selectorShards.reduce(
						(acc, s) => acc + s.uniqueAdmittedMarkets,
						0,
					),
					totalAdmittedMarketMinutes: selectorShards.reduce(
						(acc, s) => acc + s.totalAdmittedMarketMinutes,
						0,
					),
					preselectFiltered: selectorShards.reduce(
						(acc, s) => acc + s.preselectFiltered,
						0,
					),
					excludedByReason: sumNumberMaps(
						selectorShards.map((s) => s.excludedByReason),
					),
				},
			};
		}

		const metarSelectorShards = armShards
			.map((a) => a.metarSelector)
			.filter((s): s is CatalogArmMetarSelectorSummary => s !== undefined);
		let metarSelectorFields: Partial<Pick<CatalogArmResult, "metarSelector">> =
			{};
		if (metarSelectorShards.length > 0) {
			const firstMetarSel =
				metarSelectorShards[0] as CatalogArmMetarSelectorSummary;
			if (firstMetarSel.maxMarkets !== null && shards.length > 1) {
				pushWarn(
					`arm ${ref.spec} (${ref.accountId}) applied metarSelectorMaxMarkets=${firstMetarSel.maxMarkets} per shard across ${shards.length} shards (global top-K is not pooled across shards)`,
				);
			}
			metarSelectorFields = {
				metarSelector: {
					version: firstMetarSel.version,
					maxMarkets: firstMetarSel.maxMarkets,
					evaluations: Math.max(
						...metarSelectorShards.map((s) => s.evaluations),
					),
					uniqueAdmittedMarkets: metarSelectorShards.reduce(
						(acc, s) => acc + s.uniqueAdmittedMarkets,
						0,
					),
					totalAdmittedMarketMinutes: metarSelectorShards.reduce(
						(acc, s) => acc + s.totalAdmittedMarketMinutes,
						0,
					),
					excludedByReason: sumNumberMaps(
						metarSelectorShards.map((s) => s.excludedByReason),
					),
				},
			};
		}

		const sellProceedsUsdc = armShards.reduce(
			(acc, a) => acc + (a.sellProceedsUsdc ?? 0),
			0,
		);
		const realizedSellPnlUsdc = armShards.reduce(
			(acc, a) => acc + (a.realizedSellPnlUsdc ?? 0),
			0,
		);
		const sellFillsCount = armShards.reduce(
			(acc, a) => acc + (a.sellFillsCount ?? 0),
			0,
		);
		const sellsRefusedInsufficientInventory = armShards.reduce(
			(acc, a) => acc + (a.sellsRefusedInsufficientInventory ?? 0),
			0,
		);
		const sellOverfillAnomalies = armShards.reduce(
			(acc, a) => acc + (a.sellOverfillAnomalies ?? 0),
			0,
		);
		const takerFillsCount = armShards.reduce(
			(acc, a) => acc + (a.takerFillsCount ?? 0),
			0,
		);
		const takerFeesUsdc = armShards.reduce(
			(acc, a) => acc + (a.takerFeesUsdc ?? 0),
			0,
		);
		const takerFeePatchedCount = armShards.reduce(
			(acc, a) => acc + (a.takerFeePatchedCount ?? 0),
			0,
		);
		const takesSkippedCancelRace = armShards.reduce(
			(acc, a) => acc + (a.takesSkippedCancelRace ?? 0),
			0,
		);
		const takesNoMatch = armShards.reduce(
			(acc, a) => acc + (a.takesNoMatch ?? 0),
			0,
		);
		const frameCancelsSent = armShards.reduce(
			(acc, a) => acc + (a.frameCancelsSent ?? 0),
			0,
		);
		const frameCancelsRaced = armShards.reduce(
			(acc, a) => acc + (a.frameCancelsRaced ?? 0),
			0,
		);
		const mergedTakesRefused = sumNumberMaps(
			armShards
				.map((a) => a.takesRefusedByReason)
				.filter((m): m is Readonly<Record<string, number>> => m !== undefined),
		);
		const sellTakeFields: Partial<
			Pick<
				CatalogArmResult,
				| "sellProceedsUsdc"
				| "realizedSellPnlUsdc"
				| "sellFillsCount"
				| "sellsRefusedInsufficientInventory"
				| "sellOverfillAnomalies"
				| "takerFillsCount"
				| "takerFeesUsdc"
				| "takerFeePatchedCount"
				| "takesSkippedCancelRace"
				| "takesNoMatch"
				| "takesRefusedByReason"
				| "frameCancelsSent"
				| "frameCancelsRaced"
			>
		> = {
			...(sellProceedsUsdc > 0 ? { sellProceedsUsdc } : {}),
			...(realizedSellPnlUsdc !== 0 ? { realizedSellPnlUsdc } : {}),
			...(sellFillsCount > 0 ? { sellFillsCount } : {}),
			...(sellsRefusedInsufficientInventory > 0
				? { sellsRefusedInsufficientInventory }
				: {}),
			...(sellOverfillAnomalies > 0 ? { sellOverfillAnomalies } : {}),
			...(takerFillsCount > 0 ? { takerFillsCount } : {}),
			...(takerFeesUsdc > 0 ? { takerFeesUsdc } : {}),
			...(takerFeePatchedCount > 0 ? { takerFeePatchedCount } : {}),
			...(takesSkippedCancelRace > 0 ? { takesSkippedCancelRace } : {}),
			...(takesNoMatch > 0 ? { takesNoMatch } : {}),
			...(Object.keys(mergedTakesRefused).length > 0
				? { takesRefusedByReason: mergedTakesRefused }
				: {}),
			...(frameCancelsSent > 0 ? { frameCancelsSent } : {}),
			...(frameCancelsRaced > 0 ? { frameCancelsRaced } : {}),
		};

		mergedArms.push({
			accountId: ref.accountId,
			spec: ref.spec,
			hash: ref.hash,
			result: {
				fills,
				markets,
				cycles,
				refusedByReason,
				postOnlyRejects,
				endMs,
				plans,
				hedgeCapBound,
				hedgeLotsUnknown,
			},
			feesUsdc,
			makerRebateUsdc,
			finalBalance,
			unpricedMarkets,
			eventNets,
			...rewardsFields,
			...simMergeFields,
			...rewardsSelectorFields,
			...metarSelectorFields,
			...sellTakeFields,
		});
	}

	const hasBootKeys = shards.every(
		(s) => s.healthDetails?.bootChangeKeys !== undefined,
	);
	const hasSeamlessKeys = shards.every(
		(s) => s.healthDetails?.bootHandoffSeamlessKeys !== undefined,
	);
	const hasGappedKeys = shards.every(
		(s) => s.healthDetails?.bootHandoffGappedKeys !== undefined,
	);
	const anyStitchedField = shards.some(
		(s) =>
			s.healthDetails?.bootMode === "stitched" ||
			s.health.bootHandoffsSeamless !== undefined ||
			s.health.bootHandoffsGapped !== undefined ||
			s.health.bootGapCanceledOrders !== undefined,
	);
	const hasGapKeys = shards.every(
		(s) => s.healthDetails?.tapeGapKeys !== undefined,
	);
	const hasErrKeys = shards.every(
		(s) =>
			s.healthDetails?.globalReadErrors !== undefined &&
			s.healthDetails?.shardReadErrors !== undefined,
	);
	const bootKeys = new Set<string>();
	const seamlessKeys = new Set<string>();
	const gappedKeys = new Set<string>();
	const gapKeys = new Set<string>();
	const globalErrKeys = new Set<string>();
	let shardReadErrorsSum = 0;
	if (
		hasBootKeys ||
		hasSeamlessKeys ||
		hasGappedKeys ||
		hasGapKeys ||
		hasErrKeys
	) {
		for (const sh of shards) {
			const hd = sh.healthDetails;
			if (hasBootKeys && hd?.bootChangeKeys) {
				for (const k of hd.bootChangeKeys) bootKeys.add(k);
			}
			if (hasSeamlessKeys && hd?.bootHandoffSeamlessKeys) {
				for (const k of hd.bootHandoffSeamlessKeys) seamlessKeys.add(k);
			}
			if (hasGappedKeys && hd?.bootHandoffGappedKeys) {
				for (const k of hd.bootHandoffGappedKeys) gappedKeys.add(k);
			}
			if (hasGapKeys && hd?.tapeGapKeys) {
				for (const k of hd.tapeGapKeys) gapKeys.add(k);
			}
			if (hasErrKeys && hd?.globalReadErrors !== undefined) {
				for (const k of hd.globalReadErrors) globalErrKeys.add(k);
				shardReadErrorsSum += hd.shardReadErrors ?? 0;
			}
		}
		if (hasSeamlessKeys && hasGappedKeys) {
			for (const k of gappedKeys) {
				seamlessKeys.delete(k);
			}
		}
	}

	const stitchedHealthFields: Partial<
		Pick<
			CatalogHealthStats,
			"bootHandoffsSeamless" | "bootHandoffsGapped" | "bootGapCanceledOrders"
		>
	> = anyStitchedField
		? {
				bootHandoffsSeamless: hasSeamlessKeys
					? seamlessKeys.size
					: Math.max(...shards.map((s) => s.health.bootHandoffsSeamless ?? 0)),
				bootHandoffsGapped: hasGappedKeys
					? gappedKeys.size
					: Math.max(...shards.map((s) => s.health.bootHandoffsGapped ?? 0)),
				bootGapCanceledOrders: shards.reduce(
					(acc, s) =>
						acc +
						(s.healthDetails?.bootGapCanceledOrders ??
							s.health.bootGapCanceledOrders ??
							0),
					0,
				),
			}
		: {};

	const gammaErrVals = shards
		.map((s) => s.health.gammaRefreshErrors)
		.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
	const gammaOkVals = shards
		.map((s) => s.health.gammaRefreshOk)
		.filter((v): v is boolean => typeof v === "boolean");
	const gammaRefreshErrors =
		gammaErrVals.length > 0 ? Math.max(...gammaErrVals) : undefined;
	const gammaRefreshOk =
		gammaOkVals.length > 0 ? gammaOkVals.every(Boolean) : undefined;

	const freeBalanceRejectsSum = shards.reduce(
		(acc, s) =>
			acc +
			(typeof s.health.freeBalanceRejects === "number"
				? s.health.freeBalanceRejects
				: (s.health.placeRefusedByReason.insufficient_balance ?? 0)),
		0,
	);
	if (freeBalanceRejectsSum > 0) {
		pushWarn(
			`catalog hit ${freeBalanceRejectsSum} insufficient_balance (FREE_BALANCE) rejection(s) across ${shards.length} shard(s); increase startingBalanceUsdc to avoid mid-boot cash exhaustion confounds`,
		);
	}

	const health: CatalogHealthStats = {
		bootChanges: hasBootKeys
			? bootKeys.size
			: Math.max(...shards.map((s) => s.health.bootChanges)),
		tapeGaps: hasGapKeys
			? gapKeys.size
			: Math.max(...shards.map((s) => s.health.tapeGaps)),
		feedGapUnknownEvents: shards.reduce(
			(acc, s) => acc + s.health.feedGapUnknownEvents,
			0,
		),
		readErrors: hasErrKeys
			? globalErrKeys.size + shardReadErrorsSum
			: Math.max(...shards.map((s) => s.health.readErrors)),
		instrumentUpdates: shards.reduce(
			(acc, s) => acc + s.health.instrumentUpdates,
			0,
		),
		bookResets: shards.reduce((acc, s) => acc + s.health.bookResets, 0),
		stateLostEvents: shards.reduce(
			(acc, s) => acc + s.health.stateLostEvents,
			0,
		),
		accountFaults: shards.reduce((acc, s) => acc + s.health.accountFaults, 0),
		placeRefused: shards.reduce((acc, s) => acc + s.health.placeRefused, 0),
		freeBalanceRejects: freeBalanceRejectsSum,
		...stitchedHealthFields,
		placeRefusedByReason: sumNumberMaps(
			shards.map((s) => s.health.placeRefusedByReason),
		),
		historyTruncated: shards.some((s) => s.health.historyTruncated),
		...(gammaRefreshOk !== undefined ? { gammaRefreshOk } : {}),
		...(gammaRefreshErrors !== undefined ? { gammaRefreshErrors } : {}),
	};

	const withQuant = attachCatalogQuantMetrics(mergedArms);
	return {
		banner: REPLAY_CHOOSES_NEVER_JUDGES,
		startMs: Math.min(...shards.map((s) => s.startMs)),
		endMs: Math.max(...shards.map((s) => s.endMs)),
		cycles: Math.max(...shards.map((s) => s.cycles)),
		warnings,
		health,
		shardStartingBalanceUsdc: totalStartBal,
		...(mergedExecutionModel ? { executionModel: mergedExecutionModel } : {}),
		cscvPbo: withQuant.cscvPbo,
		arms: withQuant.arms,
	};
}

interface TrackedOrder {
	orderId: string;
	conditionId: string;
	tokenId: string;
	level: number;
	limitPrice: number;
	shares: number;
	placedAtMs: number;
	fairAtPlacement: number | null;
	gameStateKeyAtPlacement: string | null;
	side?: "BUY" | "SELL";
}

interface HoldingState {
	shares: number;
	costUsdc: number;
	feesUsdc: number;
	rebateUsdc: number;
	lots: MarketMakerHoldingLot[];
	sellProceedsUsdc: number;
	retiredSellShares: number;
	retiredSellCostUsdc: number;
	realizedSellPnlUsdc: number;
}

interface OrderFillTotals {
	shares: number;
	amountUsd: number;
	feesUsdc: number;
	rebateUsdc: number;
	appliedFeePatchUsdc?: number;
}

interface RawFill {
	t: number;
	conditionId: string;
	tokenId: string;
	price: number;
	shares: number;
	queueAheadAtPlacement: number;
	side?: "BUY" | "SELL";
	midAtDecision?: number | null;
	feePerShare?: number | null;
}

interface MarketMergeTotals {
	count: number;
	mergedPairs: number;
	proceedsUsdc: number;
	costRetiredUsdc: number;
	gasUsdc: number;
}

interface ArmRewardsSelectorState {
	readonly resolved: RewardsRankerVersion;
	readonly scoringSlotCapUsd: number;
	readonly maxMarkets: number | null;
	admittedIds: Set<string>;
	evaluations: number;
	uniqueAdmitted: Set<string>;
	totalAdmittedMarketMinutes: number;
	preselectFiltered: number;
	excludedByReason: Map<string, number>;
}

interface ArmMetarSelectorState {
	readonly resolved: MetarWeatherRankerVersion;
	readonly maxMarkets: number | null;
	admittedIds: Set<string>;
	evaluations: number;
	uniqueAdmitted: Set<string>;
	totalAdmittedMarketMinutes: number;
	excludedByReason: Map<string, number>;
}

interface ArmState {
	readonly accountId: string;
	readonly spec: string;
	readonly hash: string;
	readonly config:
		| MarketMakerConfig
		| RewardsMakerConfig
		| MetarLockConfig
		| MetarDailyLowConfig;
	hasInteracted: boolean;
	faulted: boolean;
	gapUnknown: boolean;
	seq: number;
	fillCursor: number;
	ownOrders: TrackedOrder[];
	holdings: Map<string, HoldingState>;
	mergesByMarket: Map<string, MarketMergeTotals>;
	lastFillAt: Map<string, number>;
	lastSellAtByMarket: Map<string, number>;
	seenOrderTotals: Map<string, OrderFillTotals>;
	fills: RawFill[];
	refusedByReason: Record<string, number>;
	postOnlyRejects: number;
	plans: number;
	hedgeCapBound: number;
	hedgeLotsUnknown: number;
	feesUsdc: number;
	makerRebateUsdc: number;
	finalBalance: PaperBalanceResponse | null;
	historyTruncated: boolean;
	dailyGrossRewardsByUtcDay: Record<string, number>;
	scoringMinutes: number;
	quotedMinutes: number;
	readonly selectorState: ArmRewardsSelectorState | null;
	readonly metarSelectorState: ArmMetarSelectorState | null;
	readonly cryptoFairMode?: CryptoFairReplayMode;
	metarEnteredMarkets: Set<string>;
	sellFillsCount: number;
	sellsRefusedInsufficientInventory: number;
	sellOverfillAnomalies: number;
	takerFillsCount: number;
	takerFeesUsdc: number;
	takerFeePatchedCount: number;
	takesSkippedCancelRace: number;
	takesNoMatch: number;
	takesRefusedByReason: Record<string, number>;
	lastTakeNoFillAtMsByMarket: Map<string, number>;
	patchedTakerFeeByOrder: Map<string, number>;
	takerOrders: Set<string>;
	frameCancelsSent: number;
	frameCancelsRaced: number;
}

const FORBIDDEN_REASON_KEYS = new Set([
	"__proto__",
	"constructor",
	"prototype",
]);
const CRYPTO_CATEGORY_RE =
	/\b(?:bitcoin|ethereum|btc|eth|solana|sol|xrp|dogecoin|satoshi|crypto)\b/;
const CULTURE_TECH_CATEGORY_RE =
	/\b(?:ai|openai|anthropic|gemini|h200|h100|box office|avengers|oscar|oscars|grammy|tweet|tweets)\b/;
const EXPLICIT_REWARDS_CATEGORIES = new Set<RewardsCandidateCategory>([
	"weather_daily",
	"macro_politics",
	"culture_tech",
	"crypto",
	"other",
]);
const DEFAULT_MAX_ENRICH = 72;
const DAY_MS = 86_400_000;

/**
 * Pure classification adapter mapping catalog metadata into `rewards-ranker`
 * inputs. Intentionally omits `market.sport` (because `catalog_replay_meta.py`'s
 * `_infer_sport` puts slug prefixes such as `"highest"`/`"weather"` there) and
 * omits `market.marketType` as `sportsMarketType` (`_infer_market_type` sets
 * `"moneyline"` whenever `market_slug == event_slug`).
 */
export function classifyCatalogMarketForRewards(
	market: CatalogReplayMarketMeta,
): {
	readonly category: RewardsCandidateCategory;
	readonly isSports: boolean;
} {
	const profile = classifyMarket({
		eventSlug: market.eventSlug,
		marketSlug: market.marketSlug,
		question: market.question,
		category: market.category,
	});
	if (profile.vertical === "sports") {
		return { isSports: true, category: "other" };
	}
	if (profile.vertical === "weather") {
		return { isSports: false, category: "weather_daily" };
	}
	if (profile.vertical === "macro_politics") {
		return { isSports: false, category: "macro_politics" };
	}
	if (profile.vertical === "crypto_short") {
		return { isSports: false, category: "crypto" };
	}
	if (
		parseWeatherMarketSpec({
			resolutionSource: market.resolutionSource,
			groupItemTitle: market.groupItemTitle,
			question: market.question,
		}) !== null
	) {
		return { isSports: false, category: "weather_daily" };
	}
	const rawCat =
		typeof market.category === "string"
			? market.category.trim().toLowerCase()
			: "";
	if (EXPLICIT_REWARDS_CATEGORIES.has(rawCat as RewardsCandidateCategory)) {
		return {
			isSports: false,
			category: rawCat as RewardsCandidateCategory,
		};
	}
	const text = `${market.eventSlug} ${market.question ?? ""}`
		.toLowerCase()
		.replace(/['’]+/g, "")
		.replace(/[-_]+/g, " ");
	if (CRYPTO_CATEGORY_RE.test(text)) {
		return { isSports: false, category: "crypto" };
	}
	if (CULTURE_TECH_CATEGORY_RE.test(text)) {
		return { isSports: false, category: "culture_tech" };
	}
	return { isSports: false, category: "other" };
}

export interface RewardsSelectorSnapshotEvalResult {
	readonly admittedIds: Set<string>;
	readonly rankResult: RewardsRankResult;
	readonly preselectFiltered: number;
	readonly nonPositiveNetExcluded: number;
}

/**
 * Pure point-in-time evaluation of a resolved `rewards-ranker` version over
 * catalog replay markets (`UNKNOWN_REFUSES`, zero `volumeUsd` fallback,
 * conservative `feesEnabled` mapping).
 */
export function evaluateRewardsSelectorSnapshot(args: {
	readonly selectorVersion: RewardsRankerVersion;
	readonly markets: readonly CatalogReplayMarketMeta[];
	readonly nowMs: number;
	readonly books: Readonly<Record<string, CatalogBookSnapshot>>;
	readonly booksLower: Map<string, CatalogBookSnapshot>;
	readonly priceHistoryByCond: ReadonlyMap<
		string,
		readonly RewardsPricePoint[]
	>;
	readonly scoringSlotCapUsd: number;
	readonly maxMarkets: number | null;
	readonly maxEnrich?: number;
}): RewardsSelectorSnapshotEvalResult {
	const {
		selectorVersion,
		markets,
		nowMs,
		books,
		booksLower,
		priceHistoryByCond,
		scoringSlotCapUsd,
		maxMarkets,
		maxEnrich = DEFAULT_MAX_ENRICH,
	} = args;

	const candidates: RewardsCandidateInput[] = [];
	const validSeeds: RewardsPreselectSeed[] = [];
	const validSeedIds = new Set<string>();

	for (const m of markets) {
		const pit = rewardsParamsAt(m, nowMs);
		const cls = classifyCatalogMarketForRewards(m);
		const yesBookSnap = lookupBook(
			books,
			booksLower,
			m.conditionId,
			m.tokens[0].tokenId,
		);
		const rawHistory = priceHistoryByCond.get(m.conditionId) ?? [];
		const causalHistory = rawHistory.filter(
			(pt) =>
				Number.isFinite(pt.tsMs) &&
				pt.tsMs <= nowMs &&
				Number.isFinite(pt.price) &&
				pt.price >= 0 &&
				pt.price <= 1,
		);
		let feesEnabled: boolean | null = null;
		if (pit.takerFeeRate !== null) {
			feesEnabled = pit.takerFeeRate > 0;
		} else if (
			typeof m.feeRateBps === "number" &&
			Number.isFinite(m.feeRateBps) &&
			m.feeRateBps > 0
		) {
			// `feeRateBps` derives from `maker_fee * 10_000`; never map `0` to `false`.
			// Top-level `m.takerFeeRate` is omitted here because `gamma_fallback_non_pit`
			// already populates `pit.takerFeeRate` and `marker` rows copy `rm_rows[0]`.
			feesEnabled = true;
		}
		const volume24hUsd =
			typeof m.volume24hUsd === "number" &&
			Number.isFinite(m.volume24hUsd) &&
			m.volume24hUsd >= 0
				? m.volume24hUsd
				: null;
		const liquidityUsd =
			typeof m.liquidityUsd === "number" &&
			Number.isFinite(m.liquidityUsd) &&
			m.liquidityUsd >= 0
				? m.liquidityUsd
				: null;
		const endDateMs = parseStartMs(m.endDateIso);

		candidates.push({
			conditionId: m.conditionId,
			eventSlug: m.eventSlug,
			marketSlug: m.marketSlug || null,
			question: m.question ?? "",
			category: cls.category,
			isSports: cls.isSports,
			outcomes: [m.tokens[0].outcome, m.tokens[1].outcome],
			tokenIds: [m.tokens[0].tokenId, m.tokens[1].tokenId],
			dailyRateUsd: pit.dailyRateUsd,
			maxSpreadCents: pit.maxSpreadCents,
			minSizeShares: pit.minSizeShares,
			feesEnabled,
			closed: pit.closed,
			endDateMs,
			volume24hUsd,
			liquidityUsd,
			bids: yesBookSnap?.l2_bids ?? [],
			asks: yesBookSnap?.l2_asks ?? [],
			priceHistory: causalHistory,
		});

		if (
			selectorVersion.config.preselect !== undefined &&
			pit.closed !== true &&
			pit.dailyRateUsd !== null &&
			Number.isFinite(pit.dailyRateUsd) &&
			pit.dailyRateUsd > 0 &&
			pit.maxSpreadCents !== null &&
			Number.isFinite(pit.maxSpreadCents) &&
			pit.maxSpreadCents > 0 &&
			pit.minSizeShares !== null &&
			Number.isFinite(pit.minSizeShares) &&
			pit.minSizeShares > 0
		) {
			validSeedIds.add(m.conditionId);
			validSeeds.push({
				conditionId: m.conditionId,
				eventSlug: m.eventSlug,
				category: cls.category,
				isSports: cls.isSports,
				dailyRateUsd: pit.dailyRateUsd,
				maxSpreadCents: pit.maxSpreadCents,
				minSizeShares: pit.minSizeShares,
				endDateMs,
				gammaBestBid: yesBookSnap?.bid ?? null,
				gammaBestAsk: yesBookSnap?.ask ?? null,
			});
		}
	}

	let candidatesForRank = candidates;
	let preselectFiltered = 0;
	if (selectorVersion.config.preselect !== undefined && validSeeds.length > 0) {
		const keptSeeds = selectRewardsSeedsAtVersion(selectorVersion, validSeeds, {
			maxEnrich,
			nowMs,
			samplingOnlyIds: undefined,
		});
		const keptIds = new Set(keptSeeds.map((s) => s.conditionId));
		preselectFiltered = validSeeds.length - keptIds.size;
		candidatesForRank = candidates.filter(
			(c) => !validSeedIds.has(c.conditionId) || keptIds.has(c.conditionId),
		);
	}

	const rankResult = rankRewardsAtVersion(selectorVersion, {
		markets: candidatesForRank,
		nowMs,
		scoringSlotCapUsd,
	});
	const positiveRanked = rankResult.ranked.filter(
		(r) =>
			Number.isFinite(r.metrics.netExpectedDailyUsd) &&
			r.metrics.netExpectedDailyUsd > 0,
	);
	const nonPositiveNetExcluded =
		rankResult.ranked.length - positiveRanked.length;
	const sliced =
		maxMarkets !== null ? positiveRanked.slice(0, maxMarkets) : positiveRanked;
	const admittedIds = new Set(sliced.map((r) => r.conditionId));
	return {
		admittedIds,
		rankResult,
		preselectFiltered,
		nonPositiveNetExcluded,
	};
}

function lastAtOrBefore<T extends { t: number }>(
	series: readonly T[],
	t: number,
): T | null {
	let lo = 0;
	let hi = series.length - 1;
	let ans = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if ((series[mid] as T).t <= t) {
			ans = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return ans < 0 ? null : (series[ans] as T);
}

function parseStartMs(iso: string | null): number | null {
	if (!iso) return null;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : null;
}

function validMid(snap: CatalogBookSnapshot | undefined): number | null {
	if (
		!snap ||
		snap.bid === null ||
		snap.ask === null ||
		!Number.isFinite(snap.bid) ||
		!Number.isFinite(snap.ask) ||
		snap.ask <= snap.bid ||
		snap.ask - snap.bid > MID_MAX_SPREAD + EPS
	) {
		return null;
	}
	return (snap.bid + snap.ask) / 2;
}

function lookupBook(
	books: Readonly<Record<string, CatalogBookSnapshot>>,
	booksLower: Map<string, CatalogBookSnapshot>,
	conditionId: string,
	tokenId: string,
): CatalogBookSnapshot | undefined {
	const exact = `${conditionId}-${tokenId}.POLYMARKET`;
	return books[exact] ?? booksLower.get(exact.toLowerCase());
}

function tickSizeAt(meta: CatalogReplayMarketMeta, tMs: number): number {
	const changes = meta.tickChanges;
	if (!changes || changes.length === 0) return meta.tickSize;
	let active = meta.tickSize;
	for (const c of changes) {
		if (c.atMs <= tMs) active = c.tickSize;
		else break;
	}
	return active;
}

function gameStateAt(
	meta: CatalogReplayMarketMeta,
	startedAtMs: number | null,
	tMs: number,
): MarketMakerGameState {
	if (meta.closed === true && meta.endedAtMs != null && tMs >= meta.endedAtMs) {
		return {
			startedAtMs,
			ended: true,
			endedConfirmed: true,
			lifecyclePhase: "terminal",
			period: null,
			observedAtMs: tMs,
		};
	}
	if (startedAtMs !== null) {
		return {
			startedAtMs,
			ended: false,
			endedConfirmed: true,
			lifecyclePhase: tMs >= startedAtMs ? "live" : "pre_start",
			period: null,
			observedAtMs: tMs,
		};
	}
	return {
		startedAtMs: null,
		ended: false,
		period: null,
		observedAtMs: tMs,
	};
}

function cmpStr(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function sortMarkets(
	markets: readonly CatalogReplayMarketMeta[],
): CatalogReplayMarketMeta[] {
	return [...markets].sort(
		(a, b) =>
			cmpStr(a.eventSlug, b.eventSlug) ||
			cmpStr(a.marketSlug, b.marketSlug) ||
			cmpStr(a.conditionId, b.conditionId),
	);
}

function detailCode(err: CatalogHttpError): string {
	if (typeof err.detail === "string" && err.detail.length > 0)
		return err.detail;
	if (
		err.detail &&
		typeof err.detail === "object" &&
		"code" in err.detail &&
		typeof (err.detail as { code?: unknown }).code === "string"
	) {
		return (err.detail as { code: string }).code;
	}
	if (Array.isArray(err.detail) && err.detail.length > 0) {
		const first = err.detail[0] as { msg?: unknown };
		if (typeof first?.msg === "string" && first.msg.length > 0) {
			return `http_${err.status}:${first.msg}`;
		}
	}
	return `http_${err.status}`;
}

/** Pure lot-sum integrity check matching `plan.ts:1001-1007` for Arm 3 merge simulation. */
export function isMergeLotsIntegrityOk(h: {
	readonly shares: number;
	readonly lots: readonly {
		readonly shares: number;
		readonly costUsdc: number;
	}[];
}): boolean {
	let sum = 0;
	for (const lot of h.lots) {
		if (
			!(lot.shares > 0) ||
			!Number.isFinite(lot.shares) ||
			!Number.isFinite(lot.costUsdc) ||
			lot.costUsdc < 0
		) {
			return false;
		}
		sum += lot.shares;
	}
	return Math.abs(sum - h.shares) <= HEDGE_LOT_SUM_TOLERANCE * h.shares;
}

export async function runCatalogReplay(
	client: CatalogReplayClient,
	meta: CatalogReplayMeta,
	armsInput: readonly CatalogArmSpec[],
	planner: ReplayPlanner,
	options: CatalogReplayOptions = DEFAULT_CATALOG_REPLAY_OPTIONS,
): Promise<CatalogReplayReport> {
	if (armsInput.length === 0) {
		throw new Error("at least one config arm is required");
	}
	if (
		!Number.isFinite(options.cycleMs) ||
		!Number.isInteger(options.cycleMs) ||
		options.cycleMs < 1
	) {
		throw new Error("cycleMs must be a positive integer >= 1");
	}
	if (
		!(options.startingBalanceUsdc > 0) ||
		!Number.isFinite(options.startingBalanceUsdc)
	) {
		throw new Error("startingBalanceUsdc must be a positive finite number");
	}
	const placeLatencyMs = options.placeLatencyMs ?? 0;
	const cancelLatencyMs = options.cancelLatencyMs ?? 0;
	const frameCheckMs = options.frameCheckMs ?? 0;
	if (
		!Number.isFinite(placeLatencyMs) ||
		!Number.isInteger(placeLatencyMs) ||
		placeLatencyMs < 0 ||
		placeLatencyMs > MAX_CATALOG_LATENCY_MS
	) {
		throw new Error(
			`placeLatencyMs must be an integer between 0 and ${MAX_CATALOG_LATENCY_MS}`,
		);
	}
	if (
		!Number.isFinite(cancelLatencyMs) ||
		!Number.isInteger(cancelLatencyMs) ||
		cancelLatencyMs < 0 ||
		cancelLatencyMs > MAX_CATALOG_LATENCY_MS
	) {
		throw new Error(
			`cancelLatencyMs must be an integer between 0 and ${MAX_CATALOG_LATENCY_MS}`,
		);
	}
	if (
		!Number.isFinite(frameCheckMs) ||
		!Number.isInteger(frameCheckMs) ||
		frameCheckMs < 0 ||
		frameCheckMs > options.cycleMs
	) {
		throw new Error(
			`frameCheckMs must be an integer between 0 and cycleMs (${options.cycleMs})`,
		);
	}
	const executionModel: CatalogExecutionModel = {
		placeLatencyMs,
		cancelLatencyMs,
		frameCheckMs,
	};
	const useLatencyLoop =
		placeLatencyMs > 0 || cancelLatencyMs > 0 || frameCheckMs > 0;
	const mergeSim = options.mergeSim?.enabled ? options.mergeSim : null;
	if (mergeSim) {
		if (
			!(mergeSim.minMergeShares > 0) ||
			!Number.isFinite(mergeSim.minMergeShares)
		) {
			throw new Error(
				"mergeSim.minMergeShares must be a positive finite number",
			);
		}
		if (
			!(mergeSim.safetyBufferShares >= 0) ||
			!Number.isFinite(mergeSim.safetyBufferShares)
		) {
			throw new Error(
				"mergeSim.safetyBufferShares must be a non-negative finite number",
			);
		}
		if (
			!(mergeSim.gasUsdPerMerge >= 0) ||
			!Number.isFinite(mergeSim.gasUsdPerMerge)
		) {
			throw new Error(
				"mergeSim.gasUsdPerMerge must be a non-negative finite number",
			);
		}
	}

	const resolvedBootMode = normalizeCatalogBootMode(options.bootMode);
	const markets = sortMarkets(meta.markets);
	const tokenMeta = new Map<
		string,
		{ market: CatalogReplayMarketMeta; outcome: string; tapeOutcome?: string }
	>();
	const iidLowerToToken = new Map<
		string,
		{ readonly tokenId: string; readonly conditionId: string }
	>();
	const startByCond = new Map<string, number | null>();
	const endDateMsByCond = new Map<string, number | null>();
	const marketByCond = new Map<string, CatalogReplayMarketMeta>();
	for (const m of markets) {
		if (m.tokens.length !== 2) {
			throw new Error(`market ${m.conditionId} must have exactly 2 tokens`);
		}
		if (m.tokens[0].tokenId === m.tokens[1].tokenId) {
			throw new Error(`market ${m.conditionId} has duplicate token ids`);
		}
		marketByCond.set(m.conditionId, m);
		startByCond.set(m.conditionId, parseStartMs(m.gameStartTime));
		endDateMsByCond.set(m.conditionId, parseStartMs(m.endDateIso));
		for (const tok of m.tokens) {
			tokenMeta.set(tok.tokenId, {
				market: m,
				outcome: tok.outcome,
				...(tok.tapeOutcome ? { tapeOutcome: tok.tapeOutcome } : {}),
			});
			iidLowerToToken.set(
				`${m.conditionId.toLowerCase()}-${tok.tokenId.toLowerCase()}.polymarket`,
				{ tokenId: tok.tokenId, conditionId: m.conditionId },
			);
		}
	}

	const initialState = await client.state();
	// Use exact BigInt decimal ns so float64 ULP (~256 ns in 2026) never floors `now_ns` backwards.
	let lastNowNsBig = nowNsToBigInt(
		initialState.now_ns,
		initialState.now_ns_str,
	);
	const stateMinMs = ceilNsToMs(lastNowNsBig);
	const startMs = Math.max(meta.startMs ?? stateMinMs, stateMinMs);
	const hasExplicitEnd = meta.endMs !== null;
	const endMs = hasExplicitEnd
		? Math.max(meta.endMs as number, startMs)
		: startMs;
	if (
		meta.startMs !== null &&
		meta.endMs !== null &&
		meta.endMs < meta.startMs
	) {
		throw new Error(
			`meta endMs (${meta.endMs}) precedes startMs (${meta.startMs})`,
		);
	}

	const isRewardsMaker = options.algorithmId === "poly.rewards-maker";
	const isMetarLock = options.algorithmId === "poly.metar-lock";
	const resolveSelectorFn =
		options.resolveRewardsSelector ?? resolveRewardsRankerVersion;
	const resolveMetarSelectorFn =
		options.resolveMetarSelector ?? resolveMetarWeatherRankerVersion;

	const arms: ArmState[] = armsInput.map((a, i) => {
		const armIsRewards =
			!isMetarLock && (isRewardsMaker || armHasRewardsBand(a.config));
		let selectorState: ArmRewardsSelectorState | null = null;
		if (a.rewardsSelector !== undefined) {
			if (!armIsRewards) {
				throw new Error(
					`arm "${a.spec}" sets rewardsSelector without poly.rewards-maker or rewardsBand`,
				);
			}
			const resolved = resolveSelectorFn(a.rewardsSelector.versionId);
			if (!resolved) {
				throw new Error(
					`unknown rewards-ranker selector version "${a.rewardsSelector.versionId}"`,
				);
			}
			selectorState = {
				resolved,
				scoringSlotCapUsd:
					a.rewardsSelector.scoringSlotCapUsd ??
					resolved.config.defaultScoringSlotCapUsd,
				maxMarkets: a.rewardsSelector.maxMarkets ?? null,
				admittedIds: new Set<string>(),
				evaluations: 0,
				uniqueAdmitted: new Set<string>(),
				totalAdmittedMarketMinutes: 0,
				preselectFiltered: 0,
				excludedByReason: new Map<string, number>(),
			};
		}
		let metarSelectorState: ArmMetarSelectorState | null = null;
		if (a.metarSelector !== undefined && a.metarSelector !== null) {
			if (!isMetarLock) {
				throw new Error(
					`arm "${a.spec}" sets metarSelector without algorithmId poly.metar-lock`,
				);
			}
			const resolved = resolveMetarSelectorFn(a.metarSelector.versionId);
			if (!resolved) {
				throw new Error(
					`unknown metar-weather-ranker selector version "${a.metarSelector.versionId}"`,
				);
			}
			const isDailyLowArm = isMetarDailyLowConfig(a.config);
			if (
				isDailyLowArm &&
				resolved.id !== METAR_WEATHER_RANKER_DAILY_LOW_VERSION
			) {
				throw new Error(
					`daily_low arm "${a.spec}" requires metarSelector="${METAR_WEATHER_RANKER_DAILY_LOW_VERSION}" (got "${resolved.id}")`,
				);
			}
			if (
				!isDailyLowArm &&
				resolved.id === METAR_WEATHER_RANKER_DAILY_LOW_VERSION
			) {
				throw new Error(
					`daily_high arm "${a.spec}" cannot use metarSelector="${METAR_WEATHER_RANKER_DAILY_LOW_VERSION}"`,
				);
			}
			metarSelectorState = {
				resolved,
				maxMarkets: a.metarSelector.maxMarkets ?? null,
				admittedIds: new Set<string>(),
				evaluations: 0,
				uniqueAdmitted: new Set<string>(),
				totalAdmittedMarketMinutes: 0,
				excludedByReason: new Map<string, number>(),
			};
		}
		return {
			accountId: a.accountId ?? `arm-${i}`,
			spec: a.spec,
			hash: a.hash,
			config: a.config,
			hasInteracted: false,
			faulted: false,
			gapUnknown: false,
			seq: 0,
			fillCursor: 0,
			ownOrders: [],
			holdings: new Map(),
			mergesByMarket: new Map(),
			lastFillAt: new Map(),
			lastSellAtByMarket: new Map(),
			seenOrderTotals: new Map(),
			fills: [],
			refusedByReason: {},
			postOnlyRejects: 0,
			plans: 0,
			hedgeCapBound: 0,
			hedgeLotsUnknown: 0,
			feesUsdc: 0,
			makerRebateUsdc: 0,
			finalBalance: null,
			historyTruncated: false,
			dailyGrossRewardsByUtcDay: {},
			scoringMinutes: 0,
			quotedMinutes: 0,
			selectorState,
			metarSelectorState,
			...(a.cryptoFairMode !== undefined
				? { cryptoFairMode: a.cryptoFairMode }
				: {}),
			metarEnteredMarkets: new Set(),
			sellFillsCount: 0,
			sellsRefusedInsufficientInventory: 0,
			sellOverfillAnomalies: 0,
			takerFillsCount: 0,
			takerFeesUsdc: 0,
			takerFeePatchedCount: 0,
			takesSkippedCancelRace: 0,
			takesNoMatch: 0,
			takesRefusedByReason: {},
			lastTakeNoFillAtMsByMarket: new Map(),
			patchedTakerFeeByOrder: new Map(),
			takerOrders: new Set(),
			frameCancelsSent: 0,
			frameCancelsRaced: 0,
		};
	});

	const seenAccounts = new Set<string>();
	for (const arm of arms) {
		if (seenAccounts.has(arm.accountId)) {
			throw new Error(`duplicate arm accountId "${arm.accountId}"`);
		}
		seenAccounts.add(arm.accountId);
	}

	const midsByToken = new Map<string, { t: number; m: number | null }[]>();
	const lastBidByToken = new Map<string, number>();
	const lastTopByToken = new Map<
		string,
		{ present: boolean; bid: number | null; ask: number | null }
	>();
	const lastEpochByToken = new Map<string, number>();
	const historyByToken = new Map<string, MarketMakerBookFrame[]>();
	const lastObservedBookSigByToken = new Map<string, string>();
	const lastDrainedTradeMsByToken = new Map<string, number>();
	const lastObservedTradeKeyByToken = new Map<string, string>();
	const needsStreamingFeatures = arms.some((arm) => {
		const cfg = arm.config as Record<string, unknown>;
		if (isRewardsMaker) return cfg.regimeFreezeEnabled === true;
		if (isMetarLock) return false;
		if (
			isV3Arm(cfg) &&
			(cfg.regimeFreezeEnabled === true || cfg.cycleMode === "logit_oscillator")
		) {
			return true;
		}
		const rb = cfg.rewardsBand;
		return (
			rb !== null &&
			typeof rb === "object" &&
			(rb as { regimeFreezeEnabled?: unknown }).regimeFreezeEnabled === true
		);
	});
	const featureTracker: CatalogStreamingFeatureTracker | null =
		needsStreamingFeatures ? createCatalogStreamingFeatureTracker() : null;
	const placementQueueByOrder = new Map<string, number>();
	const placementMidByOrder = new Map<string, number | null>();
	const prof = {
		advanceCalls: 0,
		advanceHttpMs: 0,
		commandsCalls: 0,
		commandsHttpMs: 0,
		jsPlanMs: 0,
		jsFrameCheckMs: 0,
		jsRecordBooksMs: 0,
		interBootSkips: 0,
	};
	const initialPriceHistoryByCond = new Map<
		string,
		readonly RewardsPricePoint[]
	>();
	const liveMinuteHistoryByCond = new Map<string, RewardsPricePoint[]>();
	for (const tokId of tokenMeta.keys()) {
		midsByToken.set(tokId, []);
		historyByToken.set(tokId, []);
	}
	for (const m of markets) {
		if (m.initialPriceHistory && m.initialPriceHistory.length > 0) {
			initialPriceHistoryByCond.set(m.conditionId, m.initialPriceHistory);
		}
		liveMinuteHistoryByCond.set(m.conditionId, []);
	}

	let bootKey: string | null =
		initialState.paperBootId || initialState.boot_id || null;
	let bootGen = 0;
	let bootChanges = 0;
	let stitchedBootGapsObserved = 0;
	let tapeGaps = 0;
	let feedGapUnknownEvents = 0;
	let readErrors = 0;
	let instrumentUpdates = 0;
	let bookResets = 0;
	let stateLostEvents = 0;
	let accountFaults = 0;
	let placeRefused = 0;
	const placeRefusedByReason: Record<string, number> = {};
	let cycles = 0;
	let lastNowMs = startMs;

	const handleBootTransition = (
		nextBootKey: string | null,
		tMs: number,
	): void => {
		if (!nextBootKey) return;
		if (bootKey !== null && nextBootKey !== bootKey) {
			bootChanges += 1;
			bootGen += 1;
			// Previous boot's Venue is gone; drop resting orders and reset epoch-indexed book histories
			// (a new _BootState restarts token epochs from 0, so stale frames would otherwise survive).
			for (const arm of arms) {
				arm.ownOrders = [];
				arm.gapUnknown = false;
				arm.fillCursor = 0;
			}
			lastTopByToken.clear();
			for (const tokId of tokenMeta.keys()) {
				const hist = historyByToken.get(tokId);
				if (hist) hist.length = 0;
				lastEpochByToken.delete(tokId);
				lastObservedBookSigByToken.delete(tokId);
				lastDrainedTradeMsByToken.delete(tokId);
				lastObservedTradeKeyByToken.delete(tokId);
				const series = midsByToken.get(tokId);
				if (
					series &&
					series.length > 0 &&
					series[series.length - 1]?.m !== null
				) {
					series.push({ t: tMs, m: null });
				}
			}
			featureTracker?.reset();
			for (const liveHist of liveMinuteHistoryByCond.values()) {
				liveHist.length = 0;
			}
		}
		bootKey = nextBootKey;
	};

	const handleGappedTokens = (
		gappedIids: readonly string[] | undefined,
		tMs: number,
	): Set<string> => {
		const gappedTokenIds = new Set<string>();
		if (!gappedIids || gappedIids.length === 0) {
			return gappedTokenIds;
		}
		stitchedBootGapsObserved += 1;
		for (const rawIid of gappedIids) {
			const lower = rawIid.toLowerCase();
			let entry = iidLowerToToken.get(lower);
			if (!entry) {
				const stripped = lower.endsWith(".polymarket")
					? lower.slice(0, -".polymarket".length)
					: lower;
				const sep = stripped.indexOf("-");
				if (sep > 0 && sep + 1 < stripped.length) {
					entry = iidLowerToToken.get(`${stripped}.polymarket`);
				}
			}
			if (!entry) continue;
			const { tokenId, conditionId } = entry;
			gappedTokenIds.add(tokenId);
			const hist = historyByToken.get(tokenId);
			if (hist) hist.length = 0;
			lastEpochByToken.delete(tokenId);
			lastTopByToken.delete(tokenId);
			lastObservedBookSigByToken.delete(tokenId);
			lastDrainedTradeMsByToken.delete(tokenId);
			lastObservedTradeKeyByToken.delete(tokenId);
			featureTracker?.reset(tokenId);
			const series = midsByToken.get(tokenId);
			if (
				series &&
				series.length > 0 &&
				series[series.length - 1]?.m !== null
			) {
				series.push({ t: tMs, m: null });
			}
			const liveHist = liveMinuteHistoryByCond.get(conditionId);
			if (liveHist) liveHist.length = 0;
		}
		if (gappedTokenIds.size > 0) {
			for (const arm of arms) {
				arm.ownOrders = arm.ownOrders.filter(
					(o) => !gappedTokenIds.has(o.tokenId),
				);
			}
		}
		return gappedTokenIds;
	};

	const recordFillDelta = (
		arm: ArmState,
		k: string,
		tokenId: string,
		totalShares: number,
		totalAmountUsd: number,
		rawTotalFeesUsdc: number,
		totalRebateUsdc: number,
		fallbackPrice: number,
		tMs: number,
		side: "BUY" | "SELL" = "BUY",
		isTaker = false,
	): void => {
		const prev = arm.seenOrderTotals.get(k) ?? {
			shares: 0,
			amountUsd: 0,
			feesUsdc: 0,
			rebateUsdc: 0,
			appliedFeePatchUsdc: 0,
		};
		const prevPatch = prev.appliedFeePatchUsdc ?? 0;
		const nextPatch = arm.patchedTakerFeeByOrder.get(k) ?? 0;
		const prevEffFees = prev.feesUsdc + prevPatch;
		const nextEffFees = rawTotalFeesUsdc + nextPatch;
		const dShares = totalShares - prev.shares;
		const dAmount = totalAmountUsd - prev.amountUsd;
		const dFees = nextEffFees - prevEffFees;
		const dRebate = totalRebateUsdc - prev.rebateUsdc;
		if (dShares <= EPS && Math.abs(dFees) <= EPS && Math.abs(dRebate) <= EPS) {
			return;
		}
		arm.seenOrderTotals.set(k, {
			shares: totalShares,
			amountUsd: totalAmountUsd,
			feesUsdc: rawTotalFeesUsdc,
			rebateUsdc: totalRebateUsdc,
			...(nextPatch > 0 ? { appliedFeePatchUsdc: nextPatch } : {}),
		});
		const info = tokenMeta.get(tokenId);
		if (!info) return;
		const h = arm.holdings.get(tokenId) ?? {
			shares: 0,
			costUsdc: 0,
			feesUsdc: 0,
			rebateUsdc: 0,
			lots: [],
			sellProceedsUsdc: 0,
			retiredSellShares: 0,
			retiredSellCostUsdc: 0,
			realizedSellPnlUsdc: 0,
		};
		const addShares = Math.max(0, dShares);
		const addAmount = Math.max(0, dAmount);
		const orderIsTaker = isTaker || arm.takerOrders.has(k);
		h.feesUsdc += dFees;
		h.rebateUsdc += dRebate;
		if (side === "SELL") {
			if (addShares > EPS) {
				const overfill =
					addShares > h.shares + EPS || !isMergeLotsIntegrityOk(h);
				const retireQty = Math.min(addShares, h.shares);
				const ret = retireMergedLotsFifo(h.lots, retireQty);
				if (overfill || ret.anomalousCost) {
					arm.sellOverfillAnomalies += 1;
				}
				h.lots = ret.remaining;
				const nextShares = ret.remaining.reduce((s, l) => s + l.shares, 0);
				h.shares = nextShares <= EPS ? 0 : nextShares;
				h.costUsdc =
					h.shares === 0
						? 0
						: ret.remaining.reduce((s, l) => s + l.costUsdc, 0);
				h.sellProceedsUsdc += addAmount;
				h.retiredSellShares +=
					ret.retiredShares > EPS ? ret.retiredShares : addShares;
				h.retiredSellCostUsdc += ret.retiredCostUsdc;
				h.realizedSellPnlUsdc += addAmount - ret.retiredCostUsdc;
				arm.sellFillsCount += 1;
				const prevSellTs =
					arm.lastSellAtByMarket.get(info.market.conditionId) ??
					Number.NEGATIVE_INFINITY;
				if (tMs > prevSellTs) {
					arm.lastSellAtByMarket.set(info.market.conditionId, tMs);
				}
				// Do NOT bump arm.lastFillAt on SELL fills (keeps BUY filled-leg pause scoped to BUYs).
				const fillPx = addAmount > 0 ? addAmount / addShares : fallbackPrice;
				const feePerShare = Number.isFinite(dFees) ? dFees / addShares : null;
				arm.fills.push({
					t: tMs,
					conditionId: info.market.conditionId,
					tokenId,
					price: fillPx,
					shares: addShares,
					queueAheadAtPlacement: placementQueueByOrder.get(k) ?? Number.NaN,
					side: "SELL",
					midAtDecision: placementMidByOrder.get(k) ?? null,
					feePerShare,
				});
			}
		} else {
			h.shares += addShares;
			h.costUsdc += addAmount;
			if (addShares > EPS) {
				h.lots.push({ shares: addShares, costUsdc: addAmount });
				arm.lastFillAt.set(tokenId, tMs);
				if (isMetarLock) {
					arm.metarEnteredMarkets.add(info.market.conditionId);
				}
				if (orderIsTaker) {
					arm.takerFillsCount += 1;
				}
				const fillPx = addAmount > 0 ? addAmount / addShares : fallbackPrice;
				const feePerShare = Number.isFinite(dFees) ? dFees / addShares : null;
				arm.fills.push({
					t: tMs,
					conditionId: info.market.conditionId,
					tokenId,
					price: fillPx,
					shares: addShares,
					queueAheadAtPlacement: placementQueueByOrder.get(k) ?? Number.NaN,
					side: "BUY",
					midAtDecision: placementMidByOrder.get(k) ?? null,
					feePerShare,
				});
			}
		}
		if (orderIsTaker) {
			arm.takerFeesUsdc += dFees;
		}
		arm.feesUsdc += dFees;
		arm.makerRebateUsdc += dRebate;
		// Keep HoldingState even when shares hits 0 so proceeds, retired cost, fees, and rebates settle.
		arm.holdings.set(tokenId, h);
	};

	const useBatched =
		options.useBatchedIpc !== false &&
		typeof client.commandsBatch === "function";
	const depthSampleMs =
		options.depthSampleMs !== undefined && options.depthSampleMs !== null
			? options.depthSampleMs
			: needsStreamingFeatures
				? 500
				: null;
	const maxDepthSamples = options.maxDepthSamplesPerToken ?? 16;
	const COMMAND_BATCH_MAX = 2048;

	const mapOpenOrders = (
		arm: ArmState,
		open: readonly PaperOrderReceipt[],
		tMs: number,
	): void => {
		const prevById = new Map(arm.ownOrders.map((o) => [o.orderId, o]));
		arm.ownOrders = open
			.map((r) => {
				const prev = prevById.get(r.order_id);
				const orig = Number(r.attributes.originalSize ?? prev?.shares ?? 0);
				const matched = Number(r.attributes.sizeMatched ?? 0);
				const remaining = orig - matched;
				const rawSide =
					typeof r.attributes.side === "string"
						? r.attributes.side.toUpperCase()
						: undefined;
				const side: "BUY" | "SELL" | undefined =
					rawSide === "SELL" ? "SELL" : rawSide === "BUY" ? "BUY" : prev?.side;
				return {
					orderId: r.order_id,
					conditionId: prev?.conditionId ?? "",
					tokenId: String(r.attributes.tokenId ?? prev?.tokenId ?? ""),
					level: prev?.level ?? 0,
					limitPrice: Number(r.attributes.price ?? prev?.limitPrice ?? 0),
					shares: remaining,
					placedAtMs: prev?.placedAtMs ?? tMs,
					fairAtPlacement: prev?.fairAtPlacement ?? null,
					gameStateKeyAtPlacement: prev?.gameStateKeyAtPlacement ?? null,
					...(side === "SELL" ? { side: "SELL" as const } : {}),
				};
			})
			.filter((o) => o.shares > EPS);
	};

	const applyCoalescedFills = (
		arm: ArmState,
		events: readonly CatalogFillEvent[],
		tMs: number,
	): void => {
		if (events.length === 0) return;
		const genPrefix = bootKey ?? `g${bootGen}`;
		// Coalesce multiple OrderFilled events for the same order inside one cycle
		// so fillsCount and arm.fills match legacy GET /history semantics bit-identically.
		const grouped = new Map<
			string,
			{
				orderId: string;
				tokenId: string;
				side: "BUY" | "SELL";
				isTaker: boolean;
				dShares: number;
				dNotional: number;
				dFees: number;
				dRebate: number;
				fallbackPx: number;
			}
		>();
		for (const ev of events) {
			const evSide: "BUY" | "SELL" =
				ev.side?.toUpperCase() === "SELL" ? "SELL" : "BUY";
			const evTaker = ev.liquidity?.toUpperCase() === "TAKER";
			const g = grouped.get(ev.order_id) ?? {
				orderId: ev.order_id,
				tokenId: ev.token_id,
				side: evSide,
				isTaker: evTaker,
				dShares: 0,
				dNotional: 0,
				dFees: 0,
				dRebate: 0,
				fallbackPx: ev.avg_price ?? 0,
			};
			if (evSide === "SELL") g.side = "SELL";
			if (evTaker) g.isTaker = true;
			g.dShares += ev.qty;
			g.dNotional += ev.notional;
			g.dFees += ev.fee_usdc;
			g.dRebate += ev.maker_rebate_usdc;
			if (ev.avg_price !== null) g.fallbackPx = ev.avg_price;
			grouped.set(ev.order_id, g);
		}
		for (const g of grouped.values()) {
			const k = `${genPrefix}:${g.orderId}`;
			const prev = arm.seenOrderTotals.get(k) ?? {
				shares: 0,
				amountUsd: 0,
				feesUsdc: 0,
				rebateUsdc: 0,
			};
			recordFillDelta(
				arm,
				k,
				g.tokenId,
				prev.shares + g.dShares,
				prev.amountUsd + g.dNotional,
				prev.feesUsdc + g.dFees,
				prev.rebateUsdc + g.dRebate,
				g.fallbackPx,
				tMs,
				g.side,
				g.isTaker,
			);
		}
	};

	const sendCommandsChunked = async (
		cmds: readonly CatalogBatchCommand[],
	): Promise<CatalogBatchCommandResult[]> => {
		const out: CatalogBatchCommandResult[] = [];
		const batchFn = client.commandsBatch as NonNullable<
			CatalogReplayClient["commandsBatch"]
		>;
		for (let off = 0; off < cmds.length; off += COMMAND_BATCH_MAX) {
			const slice = cmds.slice(off, off + COMMAND_BATCH_MAX);
			const cmdT0 = performance.now();
			const res = await batchFn(slice);
			prof.commandsCalls += 1;
			prof.commandsHttpMs += performance.now() - cmdT0;
			for (const r of res.results) {
				out.push({ ...r, index: off + r.index });
			}
		}
		return out;
	};

	const syncArmFromBatch = async (
		arm: ArmState,
		adv: CatalogAdvanceResponse,
		tMs: number,
	): Promise<void> => {
		if (!arm.hasInteracted) return;
		const oo = adv.open_orders?.[arm.accountId];
		if (oo) {
			if (oo.status === 200) {
				arm.gapUnknown = false;
				mapOpenOrders(arm, oo.orders ?? [], tMs);
			} else if (oo.status === 410) {
				stateLostEvents += 1;
				arm.ownOrders = [];
				arm.gapUnknown = false;
				arm.fillCursor = 0;
				return;
			} else if (oo.status === 404) {
				arm.ownOrders = [];
				arm.gapUnknown = false;
				return;
			} else if (oo.status === 503) {
				const errCode =
					typeof oo.detail === "string"
						? oo.detail
						: detailCode(new CatalogHttpError(503, oo.detail));
				if (errCode === "paper_account_faulted") {
					arm.faulted = true;
					accountFaults += 1;
					arm.ownOrders = [];
					return;
				}
				if (errCode === "feed_gap_unknown") {
					feedGapUnknownEvents += 1;
					arm.gapUnknown = true;
					let sawStateLost = false;
					const remainingOrders: TrackedOrder[] = [];
					if (arm.ownOrders.length > 0) {
						const cancelCmds: CatalogBatchCommand[] = arm.ownOrders.map(
							(o) => ({
								op: "cancel",
								account_id: arm.accountId,
								starting_balance_usdc: options.startingBalanceUsdc,
								order_id: o.orderId,
							}),
						);
						const results = await sendCommandsChunked(cancelCmds);
						for (const r of results) {
							if (r.status === 410) {
								stateLostEvents += 1;
								sawStateLost = true;
								remainingOrders.length = 0;
								arm.fillCursor = 0;
								break;
							}
							if (
								r.status === 503 &&
								detailCode(new CatalogHttpError(503, r.detail)) ===
									"paper_account_faulted"
							) {
								arm.faulted = true;
								accountFaults += 1;
								remainingOrders.length = 0;
								break;
							}
							if (r.status !== 204 && r.status !== 404) {
								remainingOrders.push(arm.ownOrders[r.index] as TrackedOrder);
							}
						}
					}
					arm.ownOrders = remainingOrders;
					if (arm.faulted || sawStateLost) {
						if (sawStateLost) arm.gapUnknown = false;
						return;
					}
				} else {
					throw new CatalogHttpError(oo.status, oo.detail);
				}
			} else {
				throw new CatalogHttpError(oo.status, oo.detail);
			}
		}

		const fe = adv.fills?.[arm.accountId];
		if (fe) {
			if (fe.status === 200) {
				if (typeof fe.cursor === "number" && fe.cursor >= arm.fillCursor) {
					arm.fillCursor = fe.cursor;
				}
				applyCoalescedFills(arm, fe.events ?? [], tMs);
			} else if (fe.status === 404) {
				// Account absent (e.g. wiped after boot reset).
				return;
			} else if (
				fe.status === 503 &&
				detailCode(new CatalogHttpError(503, fe.detail)) ===
					"paper_account_faulted"
			) {
				arm.faulted = true;
				accountFaults += 1;
				arm.ownOrders = [];
			} else {
				throw new CatalogHttpError(fe.status, fe.detail);
			}
		}
	};

	const applySubCycleDepth = (
		adv: CatalogAdvanceResponse,
		tokKey: string,
		tokId: string,
		hist: MarketMakerBookFrame[],
		activeBoot: string | null,
		depthFramesLower: Map<string, readonly CatalogDepthFrame[]> | null,
		depthInvalidatedLower: Set<string> | null,
	): void => {
		const tokLower = tokKey.toLowerCase();
		const frames =
			adv.depth_frames?.[tokKey] ?? depthFramesLower?.get(tokLower);
		const isInvalidated = depthInvalidatedLower?.has(tokLower) === true;
		// Seat 6E note #1a: sticky depth_invalidated guarantees stripBidDepth even if {invalid:true} was evicted.
		if (isInvalidated && !frames?.some((f) => f.invalid)) {
			stripBidDepth(hist);
		}
		if (!frames || frames.length === 0) return;
		let prevEpoch = lastEpochByToken.get(tokId);
		for (const f of frames) {
			if (activeBoot && f.boot_id && f.boot_id !== activeBoot) {
				continue;
			}
			if (prevEpoch !== undefined && prevEpoch !== f.epoch) {
				hist.length = 0;
			}
			prevEpoch = f.epoch;
			lastEpochByToken.set(tokId, f.epoch);
			if (f.invalid) {
				stripBidDepth(hist);
				continue;
			}
			const validDepth =
				typeof f.bid_depth_2c === "number" &&
				Number.isFinite(f.bid_depth_2c) &&
				f.bid_depth_2c >= 0
					? f.bid_depth_2c
					: null;
			if (
				f.bid !== null &&
				f.ask !== null &&
				Number.isFinite(f.bid) &&
				Number.isFinite(f.ask) &&
				f.ask > f.bid
			) {
				if (
					hist.length > 0 &&
					f.t < (hist[hist.length - 1] as MarketMakerBookFrame).observedAtMs
				) {
					stripBidDepth(hist);
				}
				if (validDepth === null) stripBidDepth(hist);
				hist.push({
					bestBid: f.bid,
					bestAsk: f.ask,
					observedAtMs: f.t,
					...(validDepth !== null ? { bidDepthWithin2c: validDepth } : {}),
				});
			} else {
				stripBidDepth(hist);
			}
		}
		void tokId;
	};

	const syncArm = async (arm: ArmState, tMs: number): Promise<void> => {
		if (!arm.hasInteracted) return;
		let openReceipts: PaperOrderReceipt[] = [];
		try {
			const open = await client.orders(arm.accountId);
			arm.gapUnknown = false;
			openReceipts = open;
			mapOpenOrders(arm, open, tMs);
		} catch (err) {
			if (err instanceof CatalogHttpError && err.status === 410) {
				stateLostEvents += 1;
				arm.ownOrders = [];
				arm.gapUnknown = false;
				return;
			}
			if (err instanceof CatalogHttpError && err.status === 404) {
				arm.ownOrders = [];
				arm.gapUnknown = false;
				return;
			}
			if (err instanceof CatalogHttpError && err.status === 503) {
				const code = detailCode(err);
				if (code === "paper_account_faulted") {
					arm.faulted = true;
					accountFaults += 1;
					arm.ownOrders = [];
					return;
				}
				if (code === "feed_gap_unknown") {
					// UNKNOWN_NOT_ZERO: never pretend open orders are []. Mark this arm gap-unknown,
					// attempt best-effort cancel on tracked orders, and skip new placements this cycle.
					feedGapUnknownEvents += 1;
					arm.gapUnknown = true;
					let sawStateLost = false;
					const remainingOrders: TrackedOrder[] = [];
					for (const o of arm.ownOrders) {
						try {
							await client.cancel(arm.accountId, o.orderId);
						} catch (cancelErr) {
							if (
								cancelErr instanceof CatalogHttpError &&
								cancelErr.status === 410
							) {
								stateLostEvents += 1;
								sawStateLost = true;
								remainingOrders.length = 0;
								break;
							}
							if (
								cancelErr instanceof CatalogHttpError &&
								cancelErr.status === 503 &&
								detailCode(cancelErr) === "paper_account_faulted"
							) {
								arm.faulted = true;
								accountFaults += 1;
								remainingOrders.length = 0;
								break;
							}
							remainingOrders.push(o);
						}
					}
					arm.ownOrders = remainingOrders;
					if (arm.faulted || sawStateLost) {
						if (sawStateLost) arm.gapUnknown = false;
						return;
					}
					// Proceed to history() so fills recorded before the gap are still captured.
				} else {
					throw err;
				}
			} else {
				throw err;
			}
		}

		let rows: PaperHistoryRow[];
		try {
			rows = await client.history(arm.accountId, HISTORY_LIMIT_MAX);
		} catch (err) {
			if (err instanceof CatalogHttpError && err.status === 404) return;
			throw err;
		}
		if (rows.length >= HISTORY_LIMIT_MAX) {
			arm.historyTruncated = true;
		}

		const genPrefix = bootKey ?? `g${bootGen}`;
		const seenInHistory = new Set<string>();
		for (const row of rows) {
			const k = `${genPrefix}:${row.order_id}`;
			seenInHistory.add(row.order_id);
			const rowSide: "BUY" | "SELL" =
				row.side?.toUpperCase() === "SELL" ? "SELL" : "BUY";
			const rowTaker =
				Array.isArray(row.liquidity) &&
				row.liquidity.some((l) => l?.toUpperCase() === "TAKER");
			recordFillDelta(
				arm,
				k,
				row.token_id,
				row.shares,
				row.amount_usd,
				row.fees_usdc,
				row.maker_rebate_usdc,
				row.avg_price ?? 0,
				tMs,
				rowSide,
				rowTaker,
			);
		}
		// AccountEngine.history() sorts closed_ns desc (0 for open), so open partial fills
		// can drop past limit=500 once 500 closed filled orders exist.
		if (rows.length >= HISTORY_LIMIT_MAX) {
			for (const r of openReceipts) {
				if (seenInHistory.has(r.order_id)) continue;
				const matched = Number(r.attributes.sizeMatched ?? 0);
				if (matched <= EPS) continue;
				const tokId = String(r.attributes.tokenId ?? "");
				const px = Number(r.fill_price ?? r.attributes.price ?? 0);
				const k = `${genPrefix}:${r.order_id}`;
				const prev = arm.seenOrderTotals.get(k);
				if (prev && matched <= prev.shares + EPS) continue;
				const rawSide =
					typeof r.attributes.side === "string"
						? r.attributes.side.toUpperCase()
						: undefined;
				const openSide: "BUY" | "SELL" = rawSide === "SELL" ? "SELL" : "BUY";
				const openLiq = r.attributes.liquidity;
				const openTaker =
					r.attributes.taker === true ||
					(Array.isArray(openLiq) &&
						openLiq.some(
							(l) => typeof l === "string" && l.toUpperCase() === "TAKER",
						));
				recordFillDelta(
					arm,
					k,
					tokId,
					matched,
					matched * px,
					prev?.feesUsdc ?? 0,
					prev?.rebateUsdc ?? 0,
					px,
					tMs,
					openSide,
					openTaker,
				);
			}
		}
	};

	const armRewardsFlags = armsInput.map(
		(a) => !isRewardsMaker && !isMetarLock && armHasRewardsBand(a.config),
	);
	const anyRewardsBand = armRewardsFlags.some(Boolean);
	const anyRewardsSelector = arms.some((a) => a.selectorState !== null);
	const anyMetarSelector =
		isMetarLock && arms.some((a) => a.metarSelectorState !== null);
	const enableRewardsSubstrate =
		!isMetarLock && (isRewardsMaker || anyRewardsBand);
	const anyV3Arm =
		!isRewardsMaker && !isMetarLock && arms.some((a) => isV3Arm(a.config));
	const anyLogitOscillator =
		!isRewardsMaker &&
		!isMetarLock &&
		arms.some(
			(a) =>
				(a.config as { cycleMode?: unknown }).cycleMode === "logit_oscillator",
		);
	const anyLightLegTake =
		!isRewardsMaker &&
		!isMetarLock &&
		arms.some(
			(a) => (a.config as MarketMakerConfig).lightLegTake?.enabled === true,
		);
	const needsBidDepth2c =
		depthSampleMs !== null ||
		needsStreamingFeatures ||
		(!isRewardsMaker &&
			!isMetarLock &&
			arms.some(
				(a) => ((a.config as MarketMakerConfig).depthCollapsePauseMs ?? 0) > 0,
			)) ||
		anyLogitOscillator;
	const canUseCheckpointAdvance =
		useBatched &&
		client.supportsCheckpointAdvance === true &&
		depthSampleMs === null &&
		!needsStreamingFeatures &&
		!isMetarLock &&
		!anyLogitOscillator &&
		!anyLightLegTake;
	const groupOwnOrdersByMarket = (
		arm: ArmState,
	): Map<string, TrackedOrder[]> => {
		const byCond = new Map<string, TrackedOrder[]>();
		for (const o of arm.ownOrders) {
			const cid = o.conditionId || tokenMeta.get(o.tokenId)?.market.conditionId;
			if (!cid) continue;
			let list = byCond.get(cid);
			if (!list) {
				list = [];
				byCond.set(cid, list);
			}
			list.push(o);
		}
		return byCond;
	};
	const kalshiTimeline = anyV3Arm
		? createKalshiOrderbookTimeline(meta.externalSignals)
		: null;
	const anyCryptoFairArm =
		!isRewardsMaker &&
		!isMetarLock &&
		arms.some((a) => isV3Arm(a.config) && a.cryptoFairMode !== undefined);
	const cryptoFairTimeline = anyCryptoFairArm
		? createCryptoFairTimeline(meta.externalSignals, {
				...(meta.binanceKlines !== undefined
					? { binanceKlines: meta.binanceKlines }
					: {}),
			})
		: null;
	const cryptoSpecsByCond = new Map<string, CryptoDigitalMarketSpec>();
	if (anyCryptoFairArm && cryptoFairTimeline?.hasEvents) {
		for (const m of markets) {
			const spec = parseCryptoDigitalMarket({
				conditionId: m.conditionId,
				marketTitle: m.question,
				eventTitle: null,
				marketSlug: m.marketSlug,
				eventSlug: m.eventSlug,
				// Never pass m.sport (`_infer_sport` sets "bitcoin" from event slug prefix).
				sportsMarketType: null,
				endDate: m.scheduledEndDateIso ?? m.endDateIso,
				outcomes: [m.tokens[0].outcome, m.tokens[1].outcome],
			});
			if (spec) cryptoSpecsByCond.set(m.conditionId, spec);
		}
	}
	const metarTimeline = enableRewardsSubstrate
		? createMetarWeatherTimeline(meta.externalSignals)
		: null;
	const metarObsTimeline = isMetarLock
		? createMetarObsTimeline(meta.externalSignals)
		: null;
	const weatherSpecs = new Map<string, WeatherMarketSpec>();
	if (enableRewardsSubstrate && metarTimeline?.hasEvents) {
		for (const m of markets) {
			const spec = parseWeatherMarketSpec({
				resolutionSource: m.resolutionSource,
				groupItemTitle: m.groupItemTitle,
				question: m.question,
			});
			if (spec) weatherSpecs.set(m.conditionId, spec);
		}
	}
	const metarWeatherSpecByCond = new Map<
		string,
		WeatherFullMarketSpec | null
	>();
	const metarDailyLowSpecByCond = new Map<
		string,
		WeatherFullMarketSpec | null
	>();
	const metarNonDailyHighReasonByCond = new Map<
		string,
		| "non_daily_high_weather_market:daily_low"
		| "non_daily_high_weather_market:ambiguous"
	>();
	const metarNonDailyLowReasonByCond = new Map<
		string,
		| "non_daily_low_weather_market:daily_high"
		| "non_daily_low_weather_market:ambiguous"
	>();
	const metarTokensByCond = new Map<
		string,
		{
			readonly yesTokenId: string;
			readonly noTokenId: string;
			readonly yesOutcome: string;
			readonly noOutcome: string;
		} | null
	>();
	if (isMetarLock) {
		for (const m of markets) {
			const fullSpec = parseWeatherFullMarketSpec({
				resolutionSource: m.resolutionSource,
				groupItemTitle: m.groupItemTitle,
				question: m.question,
				eventSlug: m.eventSlug,
				marketSlug: m.marketSlug,
			});
			metarWeatherSpecByCond.set(m.conditionId, fullSpec);
			const fullLowSpec = parseWeatherDailyLowMarketSpec({
				resolutionSource: m.resolutionSource,
				groupItemTitle: m.groupItemTitle,
				question: m.question,
				eventSlug: m.eventSlug,
				marketSlug: m.marketSlug,
			});
			metarDailyLowSpecByCond.set(m.conditionId, fullLowSpec);
			if (parseWeatherLocalDayWindow(m.resolutionSource) !== null) {
				const kind = classifyMetarTemperatureContract({
					eventSlug: m.eventSlug,
					marketSlug: m.marketSlug,
					question: m.question,
				});
				if (fullSpec === null) {
					if (kind === "daily_low") {
						metarNonDailyHighReasonByCond.set(
							m.conditionId,
							"non_daily_high_weather_market:daily_low",
						);
					} else if (kind === "unknown") {
						metarNonDailyHighReasonByCond.set(
							m.conditionId,
							"non_daily_high_weather_market:ambiguous",
						);
					}
				}
				if (fullLowSpec === null) {
					if (kind === "daily_high") {
						metarNonDailyLowReasonByCond.set(
							m.conditionId,
							"non_daily_low_weather_market:daily_high",
						);
					} else if (kind === "unknown") {
						metarNonDailyLowReasonByCond.set(
							m.conditionId,
							"non_daily_low_weather_market:ambiguous",
						);
					}
				}
			}
			const t0Label = (m.tokens[0].tapeOutcome ?? m.tokens[0].outcome)
				.trim()
				.toLowerCase();
			const t1Label = (m.tokens[1].tapeOutcome ?? m.tokens[1].outcome)
				.trim()
				.toLowerCase();
			if (t0Label === "yes" && t1Label === "no") {
				metarTokensByCond.set(m.conditionId, {
					yesTokenId: m.tokens[0].tokenId,
					noTokenId: m.tokens[1].tokenId,
					yesOutcome: m.tokens[0].tapeOutcome ?? m.tokens[0].outcome,
					noOutcome: m.tokens[1].tapeOutcome ?? m.tokens[1].outcome,
				});
			} else if (t0Label === "no" && t1Label === "yes") {
				metarTokensByCond.set(m.conditionId, {
					yesTokenId: m.tokens[1].tokenId,
					noTokenId: m.tokens[0].tokenId,
					yesOutcome: m.tokens[1].tapeOutcome ?? m.tokens[1].outcome,
					noOutcome: m.tokens[0].tapeOutcome ?? m.tokens[0].outcome,
				});
			} else {
				metarTokensByCond.set(m.conditionId, null);
			}
		}
	}
	const resolveMetarMarketPitFlags = (
		m: CatalogReplayMarketMeta,
		nowMs: number,
	): { readonly closed: boolean | null; readonly acceptingOrders: boolean } => {
		const pit = rewardsParamsAt(m, nowMs);
		const isEndedByClock =
			m.closed === true && m.endedAtMs != null && nowMs >= m.endedAtMs;
		if (isEndedByClock) {
			return { closed: true, acceptingOrders: false };
		}
		if (pit.source !== "unavailable") {
			return {
				closed: pit.closed,
				acceptingOrders: pit.acceptingOrders === true && pit.closed !== true,
			};
		}
		return {
			closed: m.closed === true,
			acceptingOrders: m.acceptingOrders === true,
		};
	};
	const evaluateMetarSelectorForArm = (
		arm: ArmState,
		snap: CatalogStateResponse,
		booksLower: Map<string, CatalogBookSnapshot>,
		nowMs: number,
	): void => {
		const st = arm.metarSelectorState;
		if (!st) return;
		const candidates: MetarWeatherVersionedCandidateInput[] = [];
		const held: MetarWeatherHeldMarket[] = [];
		const isArmDailyLow = isMetarDailyLowConfig(arm.config);
		for (const m of markets) {
			const spec = isArmDailyLow
				? metarDailyLowSpecByCond.get(m.conditionId)
				: metarWeatherSpecByCond.get(m.conditionId);
			const tokPair = metarTokensByCond.get(m.conditionId);
			if (!spec || !tokPair) continue;
			const eventSlug =
				m.eventSlug && m.eventSlug.trim() !== ""
					? m.eventSlug.trim()
					: m.conditionId;
			const flags = resolveMetarMarketPitFlags(m, nowMs);
			const yesBookSnap = lookupBook(
				snap.books,
				booksLower,
				m.conditionId,
				tokPair.yesTokenId,
			);
			const spreadCents =
				yesBookSnap &&
				yesBookSnap.bid !== null &&
				yesBookSnap.ask !== null &&
				Number.isFinite(yesBookSnap.bid) &&
				Number.isFinite(yesBookSnap.ask) &&
				yesBookSnap.ask >= yesBookSnap.bid
					? Number(((yesBookSnap.ask - yesBookSnap.bid) * 100).toFixed(4))
					: null;
			candidates.push({
				conditionId: m.conditionId,
				eventId: eventSlug,
				eventSlug,
				marketSlug: m.marketSlug,
				question: m.question,
				stationIcao: spec.icao,
				bracketLabel: spec.bracketLabel,
				unit: spec.unit,
				bracketMinInclusive: spec.bracketMinInclusive,
				bracketMaxInclusive: spec.bracketMaxInclusive,
				yesTokenId: tokPair.yesTokenId,
				noTokenId: tokPair.noTokenId,
				tickSize: tickSizeAt(m, nowMs),
				minOrderShares: m.minOrderShares,
				closed: flags.closed,
				acceptingOrders: flags.acceptingOrders,
				umaDisputed: null,
				pendingReview: null,
				dayEndUtcMs: spec.dayEndUtcMs,
				liquidityUsd: m.liquidityUsd ?? null,
				spreadCents,
			});
			const holdsInv =
				(arm.holdings.get(m.tokens[0].tokenId)?.shares ?? 0) > EPS ||
				(arm.holdings.get(m.tokens[1].tokenId)?.shares ?? 0) > EPS;
			const hasOpen = arm.ownOrders.some(
				(o) =>
					o.conditionId === m.conditionId ||
					o.tokenId === m.tokens[0].tokenId ||
					o.tokenId === m.tokens[1].tokenId,
			);
			if (holdsInv || hasOpen) {
				held.push({ conditionId: m.conditionId });
			}
		}
		const rankRes = rankMetarWeatherAtVersion(st.resolved, {
			markets: candidates,
			held,
			nowMs,
			scanComplete: true,
			liveSlots: st.maxMarkets ?? candidates.length,
			paperSlots: 0,
		});
		const nextAdmitted = new Set<string>();
		for (const k of rankRes.keep) nextAdmitted.add(k.conditionId);
		for (const cid of rankRes.admit) nextAdmitted.add(cid);
		st.admittedIds = nextAdmitted;
		st.evaluations += 1;
		st.totalAdmittedMarketMinutes += nextAdmitted.size;
		for (const cid of nextAdmitted) st.uniqueAdmitted.add(cid);
		for (const [reason, count] of Object.entries(rankRes.excludedByReason)) {
			if (
				FORBIDDEN_REASON_KEYS.has(reason) ||
				typeof count !== "number" ||
				!Number.isFinite(count) ||
				count <= 0
			) {
				continue;
			}
			st.excludedByReason.set(
				reason,
				(st.excludedByReason.get(reason) ?? 0) + count,
			);
		}
	};
	const clampSubStep = (at: number, nextCycleMs: number): number =>
		hasExplicitEnd
			? Math.min(at, nextCycleMs, endMs)
			: Math.min(at, nextCycleMs);

	const synthesizeSkippedCheckpoints = (skippedMs: readonly number[]): void => {
		for (const tMs of skippedMs) {
			for (const m of markets) {
				for (const tok of m.tokens) {
					const prev = lastTopByToken.get(tok.tokenId);
					if (
						!prev?.present ||
						prev.bid === null ||
						prev.ask === null ||
						!Number.isFinite(prev.bid) ||
						!Number.isFinite(prev.ask) ||
						!(prev.ask > prev.bid)
					) {
						continue;
					}
					const hist = historyByToken.get(
						tok.tokenId,
					) as MarketMakerBookFrame[];
					hist.push({
						bestBid: prev.bid,
						bestAsk: prev.ask,
						observedAtMs: tMs,
					});
					while (
						hist.length > 0 &&
						tMs - (hist[0] as MarketMakerBookFrame).observedAtMs >
							BOOK_WINDOW_MS
					) {
						hist.shift();
					}
				}
			}
		}
	};

	const bookFeatureSig = (b: {
		readonly epoch: number;
		readonly bid: number | null;
		readonly ask: number | null;
		readonly bid_size?: number | null;
		readonly ask_size?: number | null;
		readonly bid_depth_2c?: number | null;
		readonly ask_depth_2c?: number | null;
		readonly top_bids?: readonly RewardsBookLevel[] | null;
		readonly top_asks?: readonly RewardsBookLevel[] | null;
	}): string =>
		`${b.epoch}|${b.bid}|${b.ask}|${b.bid_size ?? null}|${b.ask_size ?? null}|${b.bid_depth_2c ?? null}|${b.ask_depth_2c ?? null}|${JSON.stringify(b.top_bids ?? null)}|${JSON.stringify(b.top_asks ?? null)}`;

	const featuresForMarket = (
		m: CatalogReplayMarketMeta,
		nowMs: number,
		externalFair: MarketMakerExternalFairFact | null = null,
	): Readonly<Record<string, StreamingFeatureSnapshot>> | undefined => {
		if (!featureTracker) return undefined;
		const endDateMs = parseStartMs(m.endDateIso);
		const out: Record<string, StreamingFeatureSnapshot> = {};
		for (let i = 0; i < m.tokens.length; i += 1) {
			const tokId = (m.tokens[i] as { readonly tokenId: string }).tokenId;
			featureTracker.setEndDateMs(tokId, endDateMs);
			if (externalFair !== null) {
				featureTracker.observeExternalFair(tokId, {
					observedAtMs: externalFair.observedAtMs,
					pStar: i === 0 ? externalFair.pStar : 1 - externalFair.pStar,
				});
			} else {
				featureTracker.observeExternalFair(tokId, null);
			}
			out[tokId] = featureTracker.snapshot(tokId, nowMs);
		}
		return out;
	};

	const recordBooksAt = (
		adv: CatalogAdvanceResponse,
		snap: CatalogStateResponse,
		booksLower: Map<string, CatalogBookSnapshot>,
		nowMs: number,
	): void => {
		const recT0 = performance.now();
		let depthFramesLower: Map<string, readonly CatalogDepthFrame[]> | null =
			null;
		let depthInvalidatedLower: Set<string> | null = null;
		if (useBatched && depthSampleMs !== null) {
			if (adv.depth_frames) {
				depthFramesLower = new Map();
				for (const [k, v] of Object.entries(adv.depth_frames)) {
					const lk = k.toLowerCase();
					if (!depthFramesLower.has(lk)) depthFramesLower.set(lk, v);
				}
			}
			if (adv.depth_invalidated && adv.depth_invalidated.length > 0) {
				depthInvalidatedLower = new Set(
					adv.depth_invalidated.map((k) => k.toLowerCase()),
				);
			}
		}
		for (const m of markets) {
			for (const tok of m.tokens) {
				const tokKey = `${m.conditionId}-${tok.tokenId}.POLYMARKET`;
				const b = lookupBook(
					snap.books,
					booksLower,
					m.conditionId,
					tok.tokenId,
				);
				const series = midsByToken.get(tok.tokenId) as {
					t: number;
					m: number | null;
				}[];
				const hist = historyByToken.get(tok.tokenId) as MarketMakerBookFrame[];
				if (!b) {
					lastTopByToken.set(tok.tokenId, {
						present: false,
						bid: null,
						ask: null,
					});
					hist.length = 0;
					lastEpochByToken.delete(tok.tokenId);
					if (featureTracker) {
						featureTracker.observeBook(tok.tokenId, null, nowMs);
						lastObservedBookSigByToken.delete(tok.tokenId);
						lastDrainedTradeMsByToken.delete(tok.tokenId);
						lastObservedTradeKeyByToken.delete(tok.tokenId);
					}
					const prev =
						series.length > 0 ? series[series.length - 1]?.m : undefined;
					if (prev !== null) series.push({ t: nowMs, m: null });
					continue;
				}
				const prevFeatureEpoch = lastEpochByToken.get(tok.tokenId);
				if (useBatched && depthSampleMs !== null) {
					applySubCycleDepth(
						adv,
						tokKey,
						tok.tokenId,
						hist,
						bootKey,
						depthFramesLower,
						depthInvalidatedLower,
					);
				}
				lastTopByToken.set(tok.tokenId, {
					present: true,
					bid: b.bid,
					ask: b.ask,
				});
				if (prevFeatureEpoch !== undefined && prevFeatureEpoch !== b.epoch) {
					hist.length = 0;
				}
				if (featureTracker) {
					let curFeatEpoch = prevFeatureEpoch;
					const resetFeatureToken = () => {
						featureTracker.reset(tok.tokenId);
						lastObservedBookSigByToken.delete(tok.tokenId);
						lastDrainedTradeMsByToken.delete(tok.tokenId);
						lastObservedTradeKeyByToken.delete(tok.tokenId);
					};
					const dFrames =
						adv.depth_frames?.[tokKey] ??
						Object.entries(adv.depth_frames ?? {}).find(
							([k]) => k.toLowerCase() === tokKey.toLowerCase(),
						)?.[1];
					const tFrames =
						adv.trade_frames?.[tokKey] ??
						Object.entries(adv.trade_frames ?? {}).find(
							([k]) => k.toLowerCase() === tokKey.toLowerCase(),
						)?.[1];
					const isInvalidated = adv.depth_invalidated?.some(
						(k) => k.toLowerCase() === tokKey.toLowerCase(),
					);
					if (isInvalidated && !dFrames?.some((f) => f.invalid)) {
						featureTracker.observeBook(tok.tokenId, null, nowMs);
						lastObservedBookSigByToken.delete(tok.tokenId);
					}
					type MergedEv =
						| {
								readonly kind: "depth";
								readonly t: number;
								readonly f: CatalogDepthFrame;
						  }
						| {
								readonly kind: "trade";
								readonly t: number;
								readonly tr: CatalogTradeFrame;
						  };
					const merged: MergedEv[] = [];
					for (const f of dFrames ?? []) {
						if (
							(bootKey && f.boot_id && f.boot_id !== bootKey) ||
							f.t > nowMs
						) {
							continue;
						}
						merged.push({ kind: "depth", t: f.t, f });
					}
					for (const tr of tFrames ?? []) {
						if (
							(bootKey && tr.boot_id && tr.boot_id !== bootKey) ||
							tr.t > nowMs
						) {
							continue;
						}
						merged.push({ kind: "trade", t: tr.t, tr });
					}
					merged.sort((a, z) =>
						a.t !== z.t
							? a.t - z.t
							: a.kind === "depth"
								? -1
								: z.kind === "depth"
									? 1
									: 0,
					);
					for (const ev of merged) {
						if (ev.kind === "depth") {
							const f = ev.f;
							if (curFeatEpoch !== undefined && curFeatEpoch !== f.epoch) {
								resetFeatureToken();
							}
							curFeatEpoch = f.epoch;
							if (
								f.invalid ||
								f.bid === null ||
								f.ask === null ||
								!Number.isFinite(f.bid) ||
								!Number.isFinite(f.ask) ||
								f.ask <= f.bid
							) {
								featureTracker.observeBook(tok.tokenId, null, f.t);
								lastObservedBookSigByToken.delete(tok.tokenId);
								continue;
							}
							const sig = bookFeatureSig(f);
							featureTracker.observeBook(
								tok.tokenId,
								{
									observedAtMs: f.t,
									bestBid: f.bid,
									bestBidShares: f.bid_size ?? 0,
									bestAsk: f.ask,
									bestAskShares: f.ask_size ?? 0,
									bidDepthWithin2c: f.bid_depth_2c ?? null,
									askDepthWithin2c: f.ask_depth_2c ?? null,
									topBids: f.top_bids ?? null,
									topAsks: f.top_asks ?? null,
								},
								f.t,
							);
							lastObservedBookSigByToken.set(tok.tokenId, sig);
						} else {
							const tr = ev.tr;
							featureTracker.observeTrade(tok.tokenId, {
								observedAtMs: tr.t,
								price: tr.price,
								size: tr.size,
								side: tr.side,
							});
							const prevMs =
								lastDrainedTradeMsByToken.get(tok.tokenId) ??
								Number.NEGATIVE_INFINITY;
							if (tr.t > prevMs)
								lastDrainedTradeMsByToken.set(tok.tokenId, tr.t);
							lastObservedTradeKeyByToken.set(
								tok.tokenId,
								`${tr.t}|${tr.price}|${tr.size}|${tr.side}`,
							);
						}
					}
					if (curFeatEpoch !== undefined && curFeatEpoch !== b.epoch) {
						resetFeatureToken();
					}
					const snapSig = bookFeatureSig(b);
					// R2-B1 replay parity: skip unchanged end-of-cycle books so quiet cycles
					// never inject synthetic 0 logit returns or advance sampleCount.
					if (lastObservedBookSigByToken.get(tok.tokenId) !== snapSig) {
						if (
							b.bid !== null &&
							b.ask !== null &&
							Number.isFinite(b.bid) &&
							Number.isFinite(b.ask) &&
							b.ask > b.bid
						) {
							featureTracker.observeBook(
								tok.tokenId,
								{
									observedAtMs: nowMs,
									bestBid: b.bid,
									bestBidShares: b.bid_size ?? 0,
									bestAsk: b.ask,
									bestAskShares: b.ask_size ?? 0,
									bidDepthWithin2c: b.bid_depth_2c ?? null,
									askDepthWithin2c: b.ask_depth_2c ?? null,
									topBids: b.top_bids ?? null,
									topAsks: b.top_asks ?? null,
								},
								nowMs,
							);
							lastObservedBookSigByToken.set(tok.tokenId, snapSig);
						} else {
							featureTracker.observeBook(tok.tokenId, null, nowMs);
							lastObservedBookSigByToken.delete(tok.tokenId);
						}
					}
					const lt = b.last_trade;
					if (
						lt &&
						lt.t <= nowMs &&
						lt.t >
							(lastDrainedTradeMsByToken.get(tok.tokenId) ??
								Number.NEGATIVE_INFINITY)
					) {
						const ltKey = `${lt.t}|${lt.price}|${lt.size}|${lt.side}`;
						if (lastObservedTradeKeyByToken.get(tok.tokenId) !== ltKey) {
							featureTracker.observeTrade(tok.tokenId, {
								observedAtMs: lt.t,
								price: lt.price,
								size: lt.size,
								side: lt.side,
							});
							lastObservedTradeKeyByToken.set(tok.tokenId, ltKey);
						}
					}
				}
				lastEpochByToken.set(tok.tokenId, b.epoch);
				if (b.bid !== null && Number.isFinite(b.bid)) {
					lastBidByToken.set(tok.tokenId, b.bid);
				}
				const mid = validMid(b);
				const prev =
					series.length > 0 ? series[series.length - 1]?.m : undefined;
				if (prev !== mid) series.push({ t: nowMs, m: mid });
				if (
					hist.length > 0 &&
					nowMs < (hist[hist.length - 1] as MarketMakerBookFrame).observedAtMs
				) {
					stripBidDepth(hist);
				}
				const rawDepth = b.bid_depth_2c;
				const validDepth =
					typeof rawDepth === "number" &&
					Number.isFinite(rawDepth) &&
					rawDepth >= 0
						? rawDepth
						: null;
				if (
					b.bid !== null &&
					b.ask !== null &&
					Number.isFinite(b.bid) &&
					Number.isFinite(b.ask) &&
					b.ask > b.bid
				) {
					// Exact 2-way facts-feed.ts RESET_ON_INVALID parity (undefined, null, negative, NaN, Infinity).
					if (validDepth === null) stripBidDepth(hist);
					hist.push({
						bestBid: b.bid,
						bestAsk: b.ask,
						observedAtMs: nowMs,
						...(validDepth !== null ? { bidDepthWithin2c: validDepth } : {}),
					});
					while (
						hist.length > 0 &&
						nowMs - (hist[0] as MarketMakerBookFrame).observedAtMs >
							BOOK_WINDOW_MS
					) {
						hist.shift();
					}
				} else {
					stripBidDepth(hist);
				}
			}
		}
		prof.jsRecordBooksMs += performance.now() - recT0;
	};

	const advanceAndSyncSubStep = async (
		targetMs: number,
		opts?: {
			readonly wantL2Band?: boolean;
			readonly syncArms?: boolean;
			readonly watchAllSubscribed?: boolean;
			readonly checkpointStartNsStr?: string;
			readonly checkpointStepMs?: number;
			readonly watchFillAccounts?: readonly string[];
		},
	): Promise<{
		readonly adv: CatalogAdvanceResponse;
		readonly snap: CatalogStateResponse;
		readonly booksLower: Map<string, CatalogBookSnapshot>;
		readonly nowMs: number;
		readonly scoreThisCycle: boolean;
		readonly bootChanged: boolean;
		readonly gappedTokenIds: ReadonlySet<string>;
	}> => {
		const prevBootKey = bootKey;
		const wantL2Band = opts?.wantL2Band === true;
		const interacted = useBatched
			? arms.filter((a) => a.hasInteracted && !a.faulted)
			: [];
		// Always preserve depthSampleMs/maxDepthSamplesPerToken so server.py never wipes _depth_frames.
		const advT0 = performance.now();
		const adv = useBatched
			? await client.advance(targetMs, {
					includeState: true,
					includeBidDepth2c: needsBidDepth2c,
					...(wantL2Band ? { includeL2BandCents: 25 } : {}),
					...(needsStreamingFeatures ? { includeFeatures: true } : {}),
					...(depthSampleMs !== null
						? {
								depthSampleMs,
								maxDepthSamplesPerToken: maxDepthSamples,
							}
						: {}),
					openOrdersAccounts: interacted.map((a) => a.accountId),
					fillCursors: Object.fromEntries(
						interacted.map((a) => [a.accountId, a.fillCursor]),
					),
					...(opts?.watchAllSubscribed ? { watchAllSubscribed: true } : {}),
					...(opts?.checkpointStartNsStr !== undefined
						? { checkpointStartNsStr: opts.checkpointStartNsStr }
						: {}),
					...(opts?.checkpointStepMs !== undefined
						? { checkpointStepMs: opts.checkpointStepMs }
						: {}),
					...(opts?.watchFillAccounts !== undefined
						? { watchFillAccounts: opts.watchFillAccounts }
						: {}),
				})
			: await client.advance(targetMs, {
					...(needsStreamingFeatures ? { includeFeatures: true } : {}),
					...(needsStreamingFeatures && depthSampleMs !== null
						? {
								depthSampleMs,
								maxDepthSamplesPerToken: maxDepthSamples,
							}
						: {}),
				});
		prof.advanceCalls += 1;
		prof.advanceHttpMs += performance.now() - advT0;
		lastNowNsBig =
			nowNsToBigInt(adv.now_ns, adv.now_ns_str) > lastNowNsBig
				? nowNsToBigInt(adv.now_ns, adv.now_ns_str)
				: lastNowNsBig;
		const nowMs = floorNsToMs(lastNowNsBig);
		lastNowMs = Math.max(lastNowMs, nowMs);
		const advBootKey = adv.paperBootId || adv.boot_id || null;
		handleBootTransition(advBootKey, nowMs);
		tapeGaps = adv.tape_gap_count;
		readErrors = adv.read_error_count;
		instrumentUpdates = adv.instrument_updates;
		bookResets = adv.book_resets;
		exhausted = adv.exhausted;

		const nowMinuteBucket = Math.floor(nowMs / 60_000);
		const scoreThisCycle =
			opts?.wantL2Band !== undefined &&
			enableRewardsSubstrate &&
			nowMinuteBucket > lastSampledMinuteBucket;
		let snap: CatalogStateResponse;
		if (
			useBatched &&
			adv.books !== undefined &&
			!(scoreThisCycle && !wantL2Band)
		) {
			snap = {
				now_ns: adv.now_ns,
				...(adv.now_ns_str ? { now_ns_str: adv.now_ns_str } : {}),
				boot_id: adv.boot_id,
				exhausted: adv.exhausted,
				subscribed: adv.subscribed ?? [],
				books: adv.books,
				paperBootId: adv.paperBootId,
			};
		} else {
			snap = await client.state(
				wantL2Band || scoreThisCycle ? 25 : undefined,
				needsStreamingFeatures,
			);
			handleBootTransition(snap.paperBootId || snap.boot_id || null, nowMs);
		}
		const bootChanged =
			prevBootKey !== null && bootKey !== null && bootKey !== prevBootKey;
		const booksLower = new Map<string, CatalogBookSnapshot>();
		for (const [k, v] of Object.entries(snap.books)) {
			booksLower.set(k.toLowerCase(), v);
		}
		if (
			!bootChanged &&
			adv.skipped_checkpoint_ms &&
			adv.skipped_checkpoint_ms.length > 0
		) {
			// Synthesize strictly BEFORE recordBooksAt/handleGappedTokens so lastTopByToken still holds the pre-stop price.
			synthesizeSkippedCheckpoints(adv.skipped_checkpoint_ms);
		}
		const gappedTokenIds = handleGappedTokens(adv.gapped_iids, nowMs);
		recordBooksAt(adv, snap, booksLower, nowMs);
		if (opts?.syncArms && !bootChanged) {
			for (const arm of arms) {
				if (arm.faulted) continue;
				if (useBatched && (adv.open_orders || adv.fills)) {
					await syncArmFromBatch(arm, adv, nowMs);
				} else {
					await syncArm(arm, nowMs);
				}
			}
		}
		return {
			adv,
			snap,
			booksLower,
			nowMs,
			scoreThisCycle,
			bootChanged,
			gappedTokenIds,
		};
	};

	const buildPlannerContextForMarket = (
		arm: ArmState,
		m: CatalogReplayMarketMeta,
		snap: CatalogStateResponse,
		booksLower: Map<string, CatalogBookSnapshot>,
		nowMs: number,
		hasRewardsBand: boolean,
		mktOwnOrders?: readonly TrackedOrder[],
	) => {
		const mmCfg = arm.config as MarketMakerRewardsConfig;
		const feeRateBps = m.feeRateBps ?? 0;
		const tickSize = tickSizeAt(m, nowMs);
		const pit = hasRewardsBand ? rewardsParamsAt(m, nowMs) : null;
		const tokenAccepting = hasRewardsBand
			? !(pit?.closed === true || pit?.acceptingOrders === false)
			: (m.acceptingOrders ?? true);
		const tokens: MarketMakerTokenFacts[] = m.tokens.map((tok) => {
			const b = lookupBook(snap.books, booksLower, m.conditionId, tok.tokenId);
			const hist = historyByToken.get(tok.tokenId) as MarketMakerBookFrame[];
			return {
				tokenId: tok.tokenId,
				outcome: tok.outcome,
				book: b
					? {
							bestBid: b.bid,
							bestBidShares: b.bid_size,
							bestAsk: b.ask,
							bestAskShares: b.ask_size,
							observedAtMs: nowMs,
						}
					: null,
				...(hist.length > 0 ? { bookHistory: [...hist] } : {}),
				metadata: {
					tickSize,
					minOrderShares: m.minOrderShares,
					minOrderUsdc: m.minOrderUsdc,
					feeRateBps,
					negRisk: m.negRisk ?? false,
					acceptingOrders: tokenAccepting,
					observedAtMs: nowMs,
				},
			};
		});
		// 3-way filter matches mapOpenOrders() which leaves conditionId="" when no prior entry existed.
		const filteredOrders =
			mktOwnOrders ??
			arm.ownOrders.filter(
				(o) =>
					o.conditionId === m.conditionId ||
					o.tokenId === m.tokens[0].tokenId ||
					o.tokenId === m.tokens[1].tokenId,
			);
		const ownOrders: MarketMakerOwnOrder[] = filteredOrders.map((o) => ({
			orderId: o.orderId,
			tokenId: o.tokenId,
			level: o.level,
			limitPrice: o.limitPrice,
			shares: o.shares,
			placedAtMs: o.placedAtMs,
			...(o.fairAtPlacement !== null
				? { fairAtPlacement: o.fairAtPlacement }
				: {}),
			gameStateKeyAtPlacement: o.gameStateKeyAtPlacement,
			...(o.side === "SELL" ? { side: "SELL" as const } : {}),
		}));
		const lastTakeNoFillAtMs = arm.lastTakeNoFillAtMsByMarket.get(
			m.conditionId,
		);
		const account: MarketMakerAccountFacts = {
			holdings: m.tokens
				.filter((tok) => arm.holdings.has(tok.tokenId))
				.map((tok) => {
					const h = arm.holdings.get(tok.tokenId) as HoldingState;
					return {
						tokenId: tok.tokenId,
						shares: h.shares,
						costUsdc: h.costUsdc,
						...(mmCfg.hedgeCapBasis !== undefined || isV3Arm(mmCfg)
							? { lots: h.lots }
							: {}),
					};
				}),
			foreignExposure: [],
			observedAtMs: nowMs,
			lastFillAtByToken: Object.fromEntries(
				m.tokens
					.filter((tok) => arm.lastFillAt.has(tok.tokenId))
					.map((tok) => [
						tok.tokenId,
						arm.lastFillAt.get(tok.tokenId) as number,
					]),
			),
			...(lastTakeNoFillAtMs !== undefined ? { lastTakeNoFillAtMs } : {}),
		};
		const weatherSpec = hasRewardsBand ? weatherSpecs.get(m.conditionId) : null;
		const weatherEnabled = mmCfg.weatherFloor?.enabled !== false;
		const weatherState =
			hasRewardsBand && weatherEnabled && weatherSpec && metarTimeline
				? metarTimeline.at(weatherSpec, nowMs)
				: null;
		const rewardsFacts: MarketMakerRewardsFacts | undefined =
			hasRewardsBand &&
			pit?.hasParams &&
			pit.maxSpreadCents !== null &&
			pit.maxSpreadCents > 0 &&
			pit.minSizeShares !== null &&
			pit.minSizeShares > 0
				? {
						maxSpreadCents: pit.maxSpreadCents,
						minSizeShares: pit.minSizeShares,
					}
				: undefined;
		let externalFair: MarketMakerExternalFairFact | null = null;
		if (isV3Arm(mmCfg)) {
			const kalshiSample = kalshiTimeline
				? kalshiTimeline.at(m.conditionId, nowMs)
				: null;
			if (kalshiSample) {
				externalFair = toExternalFairWire(kalshiSample);
			} else if (arm.cryptoFairMode !== undefined && cryptoFairTimeline) {
				const cryptoSpec = cryptoSpecsByCond.get(m.conditionId);
				if (cryptoSpec) {
					externalFair = toExternalFairWire(
						cryptoFairTimeline.at(cryptoSpec, nowMs, arm.cryptoFairMode),
					);
				}
			}
		}
		return {
			mmCfg,
			tokens,
			ownOrders,
			account,
			rewardsFacts,
			weatherState,
			externalFair,
		};
	};

	const sellGuardFactsFor = (
		arm: ArmState,
		m: CatalogReplayMarketMeta,
		v3Cfg: MarketMakerV3Config,
	): Pick<
		MarketMakerV3Input,
		"retiredSellShares" | "retiredSellCostUsdc" | "lastSellAtMs"
	> => {
		if (v3Cfg.sellStrictTpCapGuard !== true) return {};
		let retiredSellShares = 0;
		let retiredSellCostUsdc = 0;
		for (const tok of m.tokens) {
			const h = arm.holdings.get(tok.tokenId);
			if (!h) continue;
			retiredSellShares += h.retiredSellShares;
			retiredSellCostUsdc += h.retiredSellCostUsdc;
		}
		return {
			retiredSellShares,
			retiredSellCostUsdc,
			lastSellAtMs: arm.lastSellAtByMarket.get(m.conditionId) ?? null,
		};
	};

	const recordTakerReceiptFeePatch = (
		arm: ArmState,
		receipt: PaperOrderReceipt,
		takerFeeRate: number,
	): void => {
		const genPrefix = bootKey ?? `g${bootGen}`;
		const ok = `${genPrefix}:${receipt.order_id}`;
		arm.takerOrders.add(ok);
		placementQueueByOrder.set(ok, Number.NaN);
		placementMidByOrder.set(ok, null);
		const filledShares = Number(
			receipt.total_shares ?? receipt.attributes.sizeMatched ?? 0,
		);
		const fillPrice = Number(
			receipt.fill_price ??
				(filledShares > 0 ? receipt.filled_size_usdc / filledShares : 0),
		);
		const rawReceiptFee = Number(receipt.fees_usdc ?? 0);
		if (
			filledShares > EPS &&
			rawReceiptFee <= EPS &&
			takerFeeRate > 0 &&
			!arm.patchedTakerFeeByOrder.has(ok)
		) {
			const patch = computeTakerFeeUsdc(filledShares, takerFeeRate, fillPrice);
			if (patch > 0) {
				arm.patchedTakerFeeByOrder.set(ok, patch);
				arm.takerFeePatchedCount += 1;
			}
		}
	};

	const resolveValidatedIntentSide = (
		arm: ArmState,
		q: ReplayIntentLike,
		pendingSellSharesByToken: Map<string, number>,
	): "BUY" | "SELL" | null => {
		const rawSide = q.side;
		if (rawSide !== undefined && rawSide !== "BUY" && rawSide !== "SELL") {
			arm.refusedByReason.invalid_order_side =
				(arm.refusedByReason.invalid_order_side ?? 0) + 1;
			return null;
		}
		const side: "BUY" | "SELL" = rawSide === "SELL" ? "SELL" : "BUY";
		if (side === "SELL") {
			const heldShares = arm.holdings.get(q.tokenId)?.shares ?? 0;
			let reservedSellShares = pendingSellSharesByToken.get(q.tokenId) ?? 0;
			for (const o of arm.ownOrders) {
				if (o.tokenId === q.tokenId && o.side === "SELL") {
					reservedSellShares += o.shares;
				}
			}
			if (
				!(heldShares > EPS) ||
				q.shares > heldShares - reservedSellShares + EPS
			) {
				arm.sellsRefusedInsufficientInventory += 1;
				return null;
			}
			pendingSellSharesByToken.set(
				q.tokenId,
				(pendingSellSharesByToken.get(q.tokenId) ?? 0) + q.shares,
			);
		}
		return side;
	};

	const computeBookMid = (
		tokBook: CatalogBookSnapshot | undefined,
	): number | null => {
		if (
			!tokBook ||
			tokBook.bid === null ||
			tokBook.ask === null ||
			!Number.isFinite(tokBook.bid) ||
			!Number.isFinite(tokBook.ask) ||
			tokBook.bid >= tokBook.ask
		) {
			return null;
		}
		return (tokBook.bid + tokBook.ask) / 2;
	};

	const computeQueueAtPlacement = (
		tokBook: CatalogBookSnapshot | undefined,
		side: "BUY" | "SELL",
		limitPrice: number,
	): number => {
		if (side === "SELL") {
			return tokBook &&
				tokBook.ask !== null &&
				Math.abs(limitPrice - tokBook.ask) <= EPS &&
				tokBook.ask_size !== null
				? tokBook.ask_size
				: Number.NaN;
		}
		return tokBook &&
			tokBook.bid !== null &&
			Math.abs(limitPrice - tokBook.bid) <= EPS &&
			tokBook.bid_size !== null
			? tokBook.bid_size
			: Number.NaN;
	};

	const runMergeSimAndRewardsScore = async (
		arm: ArmState,
		hasRewardsBand: boolean,
		snap: CatalogStateResponse,
		booksLower: Map<string, CatalogBookSnapshot>,
		nowMs: number,
		scoreThisCycle: boolean,
		ordersByCond?: Map<string, TrackedOrder[]>,
	): Promise<{ skipPlanning: boolean }> => {
		let skipPlanning = false;
		// Opt-in YES+NO MERGE capital-recycling parity (task.1791071372, task.1791071433).
		if (mergeSim) {
			const reservedSellByToken = new Map<string, number>();
			for (const o of arm.ownOrders) {
				if (o.side === "SELL" && o.shares > 0 && Number.isFinite(o.shares)) {
					reservedSellByToken.set(
						o.tokenId,
						(reservedSellByToken.get(o.tokenId) ?? 0) + o.shares,
					);
				}
			}

			const applyMergeTotals = (
				conditionId: string,
				yesH: HoldingState,
				noH: HoldingState,
				mergedShares: number,
				proceedsUsdc: number,
				gasUsdc: number,
			): void => {
				const yesRet = retireMergedLotsFifo(yesH.lots, mergedShares);
				const noRet = retireMergedLotsFifo(noH.lots, mergedShares);
				const applyRet = (h: HoldingState, remaining: typeof yesH.lots) => {
					h.lots = remaining;
					const nextShares = remaining.reduce((s, l) => s + l.shares, 0);
					h.shares = nextShares <= EPS ? 0 : nextShares;
					h.costUsdc =
						h.shares === 0 ? 0 : remaining.reduce((s, l) => s + l.costUsdc, 0);
				};
				// Keep HoldingState in arm.holdings even when shares hits 0 so h.feesUsdc/h.rebateUsdc settle.
				applyRet(yesH, yesRet.remaining);
				applyRet(noH, noRet.remaining);

				const prev = arm.mergesByMarket.get(conditionId) ?? {
					count: 0,
					mergedPairs: 0,
					proceedsUsdc: 0,
					costRetiredUsdc: 0,
					gasUsdc: 0,
				};
				prev.count += 1;
				prev.mergedPairs += mergedShares;
				prev.proceedsUsdc += proceedsUsdc;
				prev.costRetiredUsdc += yesRet.retiredCostUsdc + noRet.retiredCostUsdc;
				prev.gasUsdc += gasUsdc;
				arm.mergesByMarket.set(conditionId, prev);
			};

			const candidates: {
				readonly market: CatalogReplayMarketMeta;
				readonly yesH: HoldingState;
				readonly noH: HoldingState;
				readonly mergeable: number;
				readonly req: MergePositionsRequest;
			}[] = [];
			for (const m of markets) {
				if (
					m.endedAtMs != null &&
					Number.isFinite(m.endedAtMs) &&
					nowMs >= m.endedAtMs
				) {
					continue;
				}
				const yesH = arm.holdings.get(m.tokens[0].tokenId);
				const noH = arm.holdings.get(m.tokens[1].tokenId);
				if (!yesH || !noH) continue;
				if (!isMergeLotsIntegrityOk(yesH) || !isMergeLotsIntegrityOk(noH))
					continue;
				const availYes = Math.max(
					0,
					yesH.shares - (reservedSellByToken.get(m.tokens[0].tokenId) ?? 0),
				);
				const availNo = Math.max(
					0,
					noH.shares - (reservedSellByToken.get(m.tokens[1].tokenId) ?? 0),
				);
				const matched = Math.min(availYes, availNo);
				const mergeable =
					Math.floor((matched - mergeSim.safetyBufferShares) * 100 + 1e-9) /
					100;
				if (!(mergeable >= mergeSim.minMergeShares)) continue;
				if (mergeSim.gasUsdPerMerge > mergeable) continue;
				candidates.push({
					market: m,
					yesH,
					noH,
					mergeable,
					req: {
						account_id: arm.accountId,
						starting_balance_usdc: options.startingBalanceUsdc,
						market_id: `prediction-market:polymarket:${m.conditionId}`,
						shares: mergeable,
						min_merge_shares: mergeSim.minMergeShares,
						safety_buffer_shares: mergeSim.safetyBufferShares,
						gas_usd: mergeSim.gasUsdPerMerge,
					},
				});
			}

			const useSidecarMerge = typeof client.mergePositions === "function";
			if (!useSidecarMerge) {
				// Pure-TS fallback when client does not implement mergePositions (legacy mocks).
				for (const cand of candidates) {
					applyMergeTotals(
						cand.market.conditionId,
						cand.yesH,
						cand.noH,
						cand.mergeable,
						cand.mergeable * 1.0,
						mergeSim.gasUsdPerMerge,
					);
				}
			} else if (candidates.length > 0) {
				const isValidMergeReceipt = (
					rec: PaperMergeReceipt | undefined,
				): rec is PaperMergeReceipt =>
					rec !== undefined &&
					typeof rec.merged_shares === "number" &&
					Number.isFinite(rec.merged_shares) &&
					rec.merged_shares > 0 &&
					typeof rec.proceeds_usdc === "number" &&
					Number.isFinite(rec.proceeds_usdc) &&
					typeof rec.gas_usd === "number" &&
					Number.isFinite(rec.gas_usd);

				const handleMergeOk = (
					cand: (typeof candidates)[number],
					rec: PaperMergeReceipt | undefined,
				): boolean => {
					if (!isValidMergeReceipt(rec)) {
						throw new CatalogHttpError(502, "invalid_merge_receipt");
					}
					if (rec.bootId && rec.bootId !== bootKey) {
						handleBootTransition(rec.bootId, nowMs);
						skipPlanning = true;
						return false;
					}
					arm.hasInteracted = true;
					applyMergeTotals(
						cand.market.conditionId,
						cand.yesH,
						cand.noH,
						rec.merged_shares,
						rec.proceeds_usdc,
						rec.gas_usd,
					);
					return true;
				};

				const handleMergeError = (status: number, detail: unknown): boolean => {
					if (status === 422) {
						return true;
					}
					if (status === 410) {
						stateLostEvents += 1;
						arm.ownOrders = [];
						arm.gapUnknown = false;
						arm.fillCursor = 0;
						skipPlanning = true;
						return false;
					}
					if (
						status === 503 &&
						detailCode(new CatalogHttpError(503, detail)) ===
							"paper_account_faulted"
					) {
						arm.faulted = true;
						accountFaults += 1;
						arm.ownOrders = [];
						skipPlanning = true;
						return false;
					}
					throw new CatalogHttpError(status, detail);
				};

				if (useBatched && typeof client.commandsBatch === "function") {
					const results = await sendCommandsChunked(
						candidates.map((cand) => ({
							op: "merge_positions" as const,
							request: cand.req,
						})),
					);
					for (const r of results) {
						const cand = candidates[r.index] as (typeof candidates)[number];
						if (r.status === 200) {
							if (!handleMergeOk(cand, r.body as PaperMergeReceipt | undefined))
								break;
						} else if (!handleMergeError(r.status, r.detail)) {
							break;
						}
					}
				} else {
					const mergeFn = client.mergePositions as NonNullable<
						CatalogReplayClient["mergePositions"]
					>;
					for (const cand of candidates) {
						try {
							const receipt = await mergeFn(cand.req);
							if (!handleMergeOk(cand, receipt)) break;
						} catch (err) {
							if (err instanceof CatalogHttpError) {
								if (!handleMergeError(err.status, err.detail)) break;
							} else {
								throw err;
							}
						}
					}
				}
			}
		}

		if (skipPlanning) {
			return { skipPlanning: true };
		}

		// Score orders resting into the UTC-minute boundary AFTER sync and BEFORE placing new orders.
		if (scoreThisCycle && (isRewardsMaker || hasRewardsBand)) {
			for (const m of markets) {
				const yesBook = lookupBook(
					snap.books,
					booksLower,
					m.conditionId,
					m.tokens[0].tokenId,
				);
				const filteredOrders =
					ordersByCond?.get(m.conditionId) ??
					(ordersByCond
						? []
						: arm.ownOrders.filter(
								(o) =>
									o.conditionId === m.conditionId ||
									o.tokenId === m.tokens[0].tokenId ||
									o.tokenId === m.tokens[1].tokenId,
							));
				const mktOrders = filteredOrders.map((o) => ({
					tokenId: o.tokenId,
					side: o.side ?? ("BUY" as const),
					price: o.limitPrice,
					shares: o.shares,
				}));
				const scoreRes = scoreRewardsMinute({
					market: m,
					nowMs,
					yesBook,
					openOrders: mktOrders,
					dailyGrossByUtcDay: arm.dailyGrossRewardsByUtcDay,
				});
				if (scoreRes.quoted) arm.quotedMinutes += 1;
				if (scoreRes.scoring) arm.scoringMinutes += 1;
			}
		}
		return { skipPlanning: false };
	};

	const planMarketForArm = (
		arm: ArmState,
		m: CatalogReplayMarketMeta,
		hasRewardsBand: boolean,
		snap: CatalogStateResponse,
		booksLower: Map<string, CatalogBookSnapshot>,
		nowMs: number,
		mktOwnOrders?: readonly TrackedOrder[],
	): {
		readonly planCancels: readonly { readonly orderId: string }[];
		readonly planIntents: readonly ReplayIntentLike[];
		readonly planTakes: readonly {
			readonly tokenId: string;
			readonly outcome: string;
			readonly limitPrice: number;
			readonly shares: number;
			readonly sizeUsdc: number;
		}[];
		readonly fairA: number | null;
		readonly gameKey: string;
	} => {
		const tickSize = tickSizeAt(m, nowMs);
		let planCancels: readonly { readonly orderId: string }[];
		let planIntents: readonly ReplayIntentLike[];
		let planTakes: readonly {
			readonly tokenId: string;
			readonly outcome: string;
			readonly limitPrice: number;
			readonly shares: number;
			readonly sizeUsdc: number;
		}[] = [];
		let fairA: number | null;
		let gameKey: string;

		if (isMetarLock) {
			const mktOpen =
				mktOwnOrders ??
				arm.ownOrders.filter(
					(o) =>
						o.conditionId === m.conditionId ||
						o.tokenId === m.tokens[0].tokenId ||
						o.tokenId === m.tokens[1].tokenId,
				);
			const holdsInventory =
				(arm.holdings.get(m.tokens[0].tokenId)?.shares ?? 0) > EPS ||
				(arm.holdings.get(m.tokens[1].tokenId)?.shares ?? 0) > EPS;
			const heldOrOpen = holdsInventory || mktOpen.length > 0;
			const isArmDailyLow = isMetarDailyLowConfig(arm.config);
			const spec =
				(isArmDailyLow
					? metarDailyLowSpecByCond.get(m.conditionId)
					: metarWeatherSpecByCond.get(m.conditionId)) ?? null;
			const tokPair = metarTokensByCond.get(m.conditionId) ?? null;
			fairA = null;
			gameKey = "metar-lock";
			if (!spec || !tokPair) {
				const skipReason =
					(isArmDailyLow
						? metarNonDailyLowReasonByCond.get(m.conditionId)
						: metarNonDailyHighReasonByCond.get(m.conditionId)) ??
					"non_metar_weather_market";
				arm.refusedByReason[skipReason] =
					(arm.refusedByReason[skipReason] ?? 0) + 1;
				arm.plans += 1;
				planCancels = mktOpen.map((o) => ({ orderId: o.orderId }));
				planIntents = [];
			} else if (
				arm.metarSelectorState !== null &&
				!arm.metarSelectorState.admittedIds.has(m.conditionId) &&
				!heldOrOpen
			) {
				planCancels = [];
				planIntents = [];
			} else {
				const stationUtcOffsetMin = isArmDailyLow
					? getVerifiedIcaoUtcOffsetMin(
							spec.icao,
							spec.dayEndUtcMs - 12 * 3_600_000,
						)
					: getVerifiedIcaoUtcOffsetMin(spec.icao, nowMs);
				if (stationUtcOffsetMin === null) {
					arm.refusedByReason.unverified_icao_offset =
						(arm.refusedByReason.unverified_icao_offset ?? 0) + 1;
					arm.plans += 1;
					planCancels = mktOpen.map((o) => ({ orderId: o.orderId }));
					planIntents = [];
				} else {
					const metarObsTl = metarObsTimeline as NonNullable<
						typeof metarObsTimeline
					>;
					const metarSnap = isArmDailyLow
						? metarObsTl.snapshotAt(
								spec.icao,
								spec.dayStartUtcMs,
								spec.dayEndUtcMs,
								nowMs,
								{ temperatureMode: "daily_low" },
							)
						: metarObsTl.snapshotAt(
								spec.icao,
								spec.dayStartUtcMs,
								spec.dayEndUtcMs,
								nowMs,
							);
					const classifyMetarBookSnapshot = (
						b: CatalogBookSnapshot | undefined,
					): {
						readonly book: MetarLockBookTop | null;
						readonly status:
							| "ok"
							| "absent_book"
							| "one_sided_book"
							| "crossed_book";
					} => {
						if (!b || (b.bid === null && b.ask === null)) {
							return { book: null, status: "absent_book" };
						}
						if (
							b.bid === null ||
							b.ask === null ||
							!Number.isFinite(b.bid) ||
							!Number.isFinite(b.ask) ||
							b.bid <= 0 ||
							b.bid >= 1 ||
							b.ask <= 0 ||
							b.ask >= 1
						) {
							return { book: null, status: "one_sided_book" };
						}
						if (b.ask <= b.bid + EPS) {
							return { book: null, status: "crossed_book" };
						}
						return {
							book: {
								bestBid: b.bid,
								bestAsk: b.ask,
								...(b.bid_size !== null &&
								Number.isFinite(b.bid_size) &&
								b.bid_size >= 0
									? { bidQueueAheadSh: b.bid_size }
									: {}),
							},
							status: "ok",
						};
					};
					const yesSnap = classifyMetarBookSnapshot(
						lookupBook(
							snap.books,
							booksLower,
							m.conditionId,
							tokPair.yesTokenId,
						),
					);
					const noSnap = classifyMetarBookSnapshot(
						lookupBook(
							snap.books,
							booksLower,
							m.conditionId,
							tokPair.noTokenId,
						),
					);
					const yesBook = yesSnap.book;
					const noBook = noSnap.book;
					const flags = resolveMetarMarketPitFlags(m, nowMs);
					const eventSlug =
						m.eventSlug && m.eventSlug.trim() !== ""
							? m.eventSlug.trim()
							: m.conditionId;
					const openOrders: MetarLockOpenOrder[] = mktOpen.map((o) => ({
						orderId: o.orderId,
						tokenId: o.tokenId,
						side: o.side ?? "BUY",
						price: o.limitPrice,
						shares: o.shares,
						placedAtMs: o.placedAtMs,
					}));
					const baseMetarInput = {
						conditionId: m.conditionId,
						eventId: eventSlug,
						eventSlug,
						bracketLabel: spec.bracketLabel,
						unit: spec.unit,
						bracketMinInclusive: spec.bracketMinInclusive,
						bracketMaxInclusive: spec.bracketMaxInclusive,
						yesTokenId: tokPair.yesTokenId,
						noTokenId: tokPair.noTokenId,
						tickSize,
						minOrderShares: m.minOrderShares,
						acceptingOrders: flags.acceptingOrders,
						pendingReview: null,
						dayEndUtcMs: spec.dayEndUtcMs,
						stationIcao: spec.icao,
						stationUtcOffsetMin,
						alreadyEntered:
							holdsInventory || arm.metarEnteredMarkets.has(m.conditionId),
						metarObs: metarSnap.metarObs,
						nowMs,
						bookObservedAtMs:
							yesBook !== null || noBook !== null ? nowMs : null,
						yesBookObservedAtMs: yesBook !== null ? nowMs : null,
						noBookObservedAtMs: noBook !== null ? nowMs : null,
						metarReceiptAtMs: metarSnap.metarReceiptAtMs,
						yesBook,
						noBook,
						openOrders,
					};
					const mlPlan = isArmDailyLow
						? planMetarDailyLowOrders({
								input: { ...baseMetarInput, contractKind: "daily_low" },
								config: arm.config as MetarDailyLowConfig,
							})
						: planMetarLockOrders({
								input: baseMetarInput,
								config: arm.config as MetarLockConfig,
							});
					const detail =
						typeof mlPlan.diagnostics.detail === "string"
							? mlPlan.diagnostics.detail
							: null;
					let rk = detail ? `${mlPlan.reason}:${detail}` : mlPlan.reason;
					if (
						mlPlan.reason === "invalid_input" &&
						(detail === "missing_book_timestamp" ||
							detail === "missing_book_timestamp:yes" ||
							detail === "missing_book_timestamp:no")
					) {
						const bookReason =
							detail === "missing_book_timestamp:yes"
								? yesSnap.status === "ok"
									? "absent_book"
									: yesSnap.status
								: detail === "missing_book_timestamp:no"
									? noSnap.status === "ok"
										? "absent_book"
										: noSnap.status
									: yesSnap.status === "crossed_book" ||
											noSnap.status === "crossed_book"
										? "crossed_book"
										: yesSnap.status === "one_sided_book" ||
												noSnap.status === "one_sided_book"
											? "one_sided_book"
											: "absent_book";
						rk = `invalid_input:${bookReason}`;
					} else if (
						mlPlan.reason === "invalid_input" &&
						detail === "invalid_metar_obs" &&
						metarSnap.metarObs.length === 0
					) {
						rk =
							(metarSnap.unparseableTempCount ?? 0) > 0
								? "invalid_input:unparseable_temp_c"
								: "invalid_input:empty_metar_obs";
					}
					arm.refusedByReason[rk] = (arm.refusedByReason[rk] ?? 0) + 1;
					arm.plans += 1;
					planCancels = mlPlan.cancellations.map((c) => ({
						orderId: c.orderId,
					}));
					if (
						!isArmDailyLow &&
						(arm.config as MetarLockConfig).executionMode === "diagnostic_cross"
					) {
						planIntents = [];
						planTakes = mlPlan.orders.map((o) => ({
							tokenId: o.tokenId,
							outcome:
								o.outcome === "YES" ? tokPair.yesOutcome : tokPair.noOutcome,
							limitPrice: o.limitPrice,
							shares: o.shares,
							sizeUsdc: o.shares * o.limitPrice,
						}));
					} else {
						planIntents = mlPlan.orders.map((o, idx) => ({
							tokenId: o.tokenId,
							outcome:
								o.outcome === "YES" ? tokPair.yesOutcome : tokPair.noOutcome,
							level: idx,
							limitPrice: o.limitPrice,
							shares: o.shares,
							sizeUsdc: o.shares * o.limitPrice,
							side: o.side,
						}));
					}
				}
			}
		} else if (isRewardsMaker) {
			const mktOpen =
				mktOwnOrders ??
				arm.ownOrders.filter(
					(o) =>
						o.conditionId === m.conditionId ||
						o.tokenId === m.tokens[0].tokenId ||
						o.tokenId === m.tokens[1].tokenId,
				);
			const holdsInventory =
				(arm.holdings.get(m.tokens[0].tokenId)?.shares ?? 0) > EPS ||
				(arm.holdings.get(m.tokens[1].tokenId)?.shares ?? 0) > EPS;
			if (
				arm.selectorState !== null &&
				!arm.selectorState.admittedIds.has(m.conditionId) &&
				!holdsInventory
			) {
				fairA = null;
				gameKey = "rewards";
				arm.refusedByReason.selector_excluded =
					(arm.refusedByReason.selector_excluded ?? 0) + 1;
				arm.plans += 1;
				planCancels = mktOpen.map((o) => ({ orderId: o.orderId }));
				planIntents = [];
			} else {
				const pit = rewardsParamsAt(m, nowMs);
				const yesBookSnap = lookupBook(
					snap.books,
					booksLower,
					m.conditionId,
					m.tokens[0].tokenId,
				);
				const noBookSnap = lookupBook(
					snap.books,
					booksLower,
					m.conditionId,
					m.tokens[1].tokenId,
				);
				fairA = null;
				gameKey = "rewards";
				if (
					pit.closed === true ||
					!pit.hasParams ||
					pit.maxSpreadCents === null ||
					!(pit.maxSpreadCents > 0) ||
					pit.minSizeShares === null ||
					!(pit.minSizeShares > 0)
				) {
					const reason =
						pit.closed === true
							? "market_closed"
							: "rewards_params_unavailable";
					arm.refusedByReason[reason] = (arm.refusedByReason[reason] ?? 0) + 1;
					arm.plans += 1;
					planCancels = mktOpen.map((o) => ({ orderId: o.orderId }));
					planIntents = [];
				} else {
					const rmOpen: RewardsMakerOpenOrder[] = mktOpen.map((o) => ({
						orderId: o.orderId,
						tokenId: o.tokenId,
						side: "BUY",
						price: o.limitPrice,
						shares: o.shares,
						placedAtMs: o.placedAtMs,
					}));
					const weatherSpec = weatherSpecs.get(m.conditionId);
					const weatherState =
						weatherSpec && metarTimeline
							? metarTimeline.at(weatherSpec, nowMs)
							: null;
					const rmCfg = arm.config as RewardsMakerConfig;
					const rmFeatures =
						rmCfg.regimeFreezeEnabled === true
							? featuresForMarket(m, nowMs, null)
							: undefined;
					const rmPlan = planRewardsMakerWithFeatures({
						input: {
							conditionId: m.conditionId,
							yesTokenId: m.tokens[0].tokenId,
							noTokenId: m.tokens[1].tokenId,
							tickSize,
							acceptingOrders: pit.acceptingOrders === true,
							minOrderUsdc: m.minOrderUsdc,
							rewardsMaxSpreadCents: pit.maxSpreadCents,
							rewardsMinSizeShares: pit.minSizeShares,
							weatherFloor: weatherState
								? {
										unit: weatherState.unit,
										bracketMaxInclusive: weatherState.bracketMaxInclusive,
										observedHigh: weatherState.observedHigh,
									}
								: null,
							yesBook:
								yesBookSnap &&
								yesBookSnap.bid !== null &&
								yesBookSnap.ask !== null
									? { bestBid: yesBookSnap.bid, bestAsk: yesBookSnap.ask }
									: null,
							noBook:
								noBookSnap && noBookSnap.bid !== null && noBookSnap.ask !== null
									? { bestBid: noBookSnap.bid, bestAsk: noBookSnap.ask }
									: null,
							holdings: m.tokens
								.filter((tok) => arm.holdings.has(tok.tokenId))
								.map((tok) => {
									const h = arm.holdings.get(tok.tokenId) as HoldingState;
									return {
										tokenId: tok.tokenId,
										shares: h.shares,
										costUsdc: h.costUsdc,
									};
								}),
							openOrders: rmOpen,
							nowMs,
							endDateMs: endDateMsByCond.get(m.conditionId) ?? null,
							bookObservedAtMs: yesBookSnap && noBookSnap ? nowMs : null,
							metadataObservedAtMs: pit.hasParams ? nowMs : null,
							accountObservedAtMs: nowMs,
							weatherObservedAtMs: weatherState?.observedAtMs ?? null,
							...(rmFeatures !== undefined
								? {
										yesFeatures: rmFeatures[m.tokens[0].tokenId] ?? null,
										noFeatures: rmFeatures[m.tokens[1].tokenId] ?? null,
									}
								: {}),
						},
						config: rmCfg,
					});
					arm.refusedByReason[rmPlan.reason] =
						(arm.refusedByReason[rmPlan.reason] ?? 0) + 1;
					arm.plans += 1;
					planCancels = rmPlan.cancellations;
					// Use exact float shares * limitPrice so 0.001-tick markets avoid rounding churn/undersize.
					planIntents = rmPlan.orders.map((o) => ({
						tokenId: o.tokenId,
						outcome: o.outcome,
						level: 0,
						limitPrice: o.limitPrice,
						shares: o.shares,
						sizeUsdc: o.shares * o.limitPrice,
					}));
				}
			}
		} else {
			const ctx = buildPlannerContextForMarket(
				arm,
				m,
				snap,
				booksLower,
				nowMs,
				hasRewardsBand,
				mktOwnOrders,
			);
			const {
				mmCfg,
				tokens,
				ownOrders,
				account,
				rewardsFacts,
				weatherState,
				externalFair,
			} = ctx;
			if (hasRewardsBand) {
				const holdsInventory =
					(arm.holdings.get(m.tokens[0].tokenId)?.shares ?? 0) > EPS ||
					(arm.holdings.get(m.tokens[1].tokenId)?.shares ?? 0) > EPS;
				if (
					arm.selectorState !== null &&
					!arm.selectorState.admittedIds.has(m.conditionId) &&
					!holdsInventory
				) {
					arm.refusedByReason.selector_excluded =
						(arm.refusedByReason.selector_excluded ?? 0) + 1;
					arm.plans += 1;
					planCancels = ownOrders.map((o) => ({ orderId: o.orderId }));
					planIntents = [];
					fairA = null;
					gameKey = "rewards";
				} else {
					const rewardsStreamingFeatures =
						mmCfg.rewardsBand?.regimeFreezeEnabled === true
							? featuresForMarket(m, nowMs, null)
							: undefined;
					const plan = planRewardsOverlay(
						{
							nowMs,
							conditionId: m.conditionId,
							tokens,
							game: null,
							account,
							ownOrders,
							...(rewardsFacts ? { rewards: rewardsFacts } : {}),
							endDateMs: endDateMsByCond.get(m.conditionId) ?? null,
							externalSignals: {
								weatherFloor: weatherState
									? {
											unit: weatherState.unit,
											bracketMaxInclusive: weatherState.bracketMaxInclusive,
											observedHigh: weatherState.observedHigh,
										}
									: null,
								weatherObservedAtMs: weatherState?.observedAtMs ?? null,
							},
							...(rewardsStreamingFeatures !== undefined
								? { streamingFeatures: rewardsStreamingFeatures }
								: {}),
						},
						mmCfg,
					);
					const rk = plan.detail
						? `${plan.reason}:${plan.detail}`
						: plan.reason;
					arm.refusedByReason[rk] = (arm.refusedByReason[rk] ?? 0) + 1;
					arm.plans += 1;
					if (plan.diagnostics.hedgeCapBound) arm.hedgeCapBound += 1;
					if (plan.diagnostics.hedgeLotsUnknown) arm.hedgeLotsUnknown += 1;
					planCancels = plan.cancels;
					planIntents = plan.intents;
					fairA = plan.diagnostics.fairA;
					gameKey = "rewards";
				}
			} else if (isV3Arm(mmCfg)) {
				const game = gameStateAt(
					m,
					startByCond.get(m.conditionId) ?? null,
					nowMs,
				);
				const v3Cfg = mmCfg as unknown as MarketMakerV3Config;
				const v3Features =
					v3Cfg.regimeFreezeEnabled === true ||
					v3Cfg.cycleMode === "logit_oscillator"
						? featuresForMarket(m, nowMs, externalFair)
						: undefined;
				const v3Input: MarketMakerV3Input = {
					nowMs,
					conditionId: m.conditionId,
					tokens,
					game,
					account,
					ownOrders,
					externalFair,
					endDateMs: endDateMsByCond.get(m.conditionId) ?? null,
					...(v3Features !== undefined ? { features: v3Features } : {}),
					...sellGuardFactsFor(arm, m, v3Cfg),
				};
				const v3Plan = planV3Intelligent(v3Input, v3Cfg);
				const rk =
					v3Plan.reason === "external_fair_stale"
						? v3Plan.reason
						: v3Plan.detail
							? `${v3Plan.reason}:${v3Plan.detail}`
							: v3Plan.reason;
				arm.refusedByReason[rk] = (arm.refusedByReason[rk] ?? 0) + 1;
				arm.plans += 1;
				if (v3Plan.diagnostics.hedgeCapBound) arm.hedgeCapBound += 1;
				if (v3Plan.diagnostics.hedgeLotsUnknown) arm.hedgeLotsUnknown += 1;
				planCancels = v3Plan.cancels;
				planIntents = [...v3Plan.intents, ...v3Plan.sellIntents];
				fairA = v3Plan.diagnostics.pStarA;
				gameKey = planner.gameStateKey(game);
			} else {
				const game = gameStateAt(
					m,
					startByCond.get(m.conditionId) ?? null,
					nowMs,
				);
				const plan = planner.plan(
					{
						nowMs,
						conditionId: m.conditionId,
						tokens,
						game,
						account,
						ownOrders,
					},
					mmCfg,
				);
				const rk = plan.detail ? `${plan.reason}:${plan.detail}` : plan.reason;
				arm.refusedByReason[rk] = (arm.refusedByReason[rk] ?? 0) + 1;
				arm.plans += 1;
				if (plan.diagnostics.hedgeCapBound) arm.hedgeCapBound += 1;
				if (plan.diagnostics.hedgeLotsUnknown) arm.hedgeLotsUnknown += 1;
				planCancels = plan.cancels;
				planIntents = plan.intents;
				planTakes = plan.takes ?? [];
				fairA = plan.diagnostics.fairA;
				gameKey = planner.gameStateKey(game);
			}
		}
		return { planCancels, planIntents, planTakes, fairA, gameKey };
	};

	const executeCancelItems = async (
		arm: ArmState,
		items: readonly {
			readonly orderId: string;
			readonly marketConditionId?: string;
			readonly isTakeCancel?: boolean;
		}[],
		opts?: {
			readonly on404?: (item: {
				readonly orderId: string;
				readonly marketConditionId?: string;
				readonly isTakeCancel?: boolean;
			}) => void;
			readonly on204?: (item: {
				readonly orderId: string;
				readonly marketConditionId?: string;
				readonly isTakeCancel?: boolean;
			}) => void;
		},
	): Promise<{ readonly sawBootLost: boolean }> => {
		let sawBootLost = false;
		if (items.length === 0 || arm.faulted) return { sawBootLost };
		if (useBatched) {
			const cancelResults = await sendCommandsChunked(
				items.map((c) => ({
					op: "cancel" as const,
					account_id: arm.accountId,
					starting_balance_usdc: options.startingBalanceUsdc,
					order_id: c.orderId,
				})),
			);
			for (const r of cancelResults) {
				const item = items[r.index] as (typeof items)[number];
				if (r.status === 204) {
					arm.ownOrders = arm.ownOrders.filter(
						(o) => o.orderId !== item.orderId,
					);
					opts?.on204?.(item);
				} else if (r.status === 404) {
					arm.ownOrders = arm.ownOrders.filter(
						(o) => o.orderId !== item.orderId,
					);
					opts?.on404?.(item);
				} else if (r.status === 410) {
					stateLostEvents += 1;
					sawBootLost = true;
					arm.ownOrders = [];
					arm.fillCursor = 0;
					break;
				} else if (
					r.status === 503 &&
					detailCode(new CatalogHttpError(503, r.detail)) ===
						"paper_account_faulted"
				) {
					arm.faulted = true;
					accountFaults += 1;
					arm.ownOrders = [];
					break;
				} else {
					throw new CatalogHttpError(r.status, r.detail);
				}
			}
		} else {
			for (const item of items) {
				let canceled = true;
				try {
					canceled = await client.cancel(arm.accountId, item.orderId);
				} catch (err) {
					if (err instanceof CatalogHttpError && err.status === 410) {
						stateLostEvents += 1;
						sawBootLost = true;
						arm.ownOrders = [];
						break;
					}
					if (
						err instanceof CatalogHttpError &&
						err.status === 503 &&
						detailCode(err) === "paper_account_faulted"
					) {
						arm.faulted = true;
						accountFaults += 1;
						arm.ownOrders = [];
						break;
					}
					throw err;
				}
				arm.ownOrders = arm.ownOrders.filter((o) => o.orderId !== item.orderId);
				if (canceled) {
					opts?.on204?.(item);
				} else {
					opts?.on404?.(item);
				}
			}
		}
		return { sawBootLost };
	};

	const executePlaceItems = async (
		arm: ArmState,
		items: readonly {
			readonly market: CatalogReplayMarketMeta;
			readonly intent: ReplayIntentLike;
			readonly fairA: number | null;
			readonly gameKey: string;
			readonly validatedSide?: "BUY" | "SELL";
		}[],
		snap: CatalogStateResponse,
		booksLower: Map<string, CatalogBookSnapshot>,
		arrivalNowMs: number,
	): Promise<{
		readonly sawBootLost: boolean;
		readonly sawBootChange: boolean;
	}> => {
		let sawBootLost = false;
		let sawBootChange = false;
		if (items.length === 0 || arm.faulted) {
			return { sawBootLost, sawBootChange };
		}
		const pendingSellSharesByToken = new Map<string, number>();
		const prepared: {
			market: CatalogReplayMarketMeta;
			tokenId: string;
			side: "BUY" | "SELL";
			level: number;
			limitPrice: number;
			shares: number;
			queueAtPlacement: number;
			midAtDecision: number | null;
			fairAtPlacement: number | null;
			gameKey: string;
			req: PlaceMakerRequest;
		}[] = [];
		for (const item of items) {
			const side =
				item.validatedSide ??
				resolveValidatedIntentSide(arm, item.intent, pendingSellSharesByToken);
			if (side === null) continue;
			arm.seq += 1;
			arm.hasInteracted = true;
			const clientOrderId = `${arm.accountId}-b${bootGen}-${arm.seq}`;
			const tokBook = lookupBook(
				snap.books,
				booksLower,
				item.market.conditionId,
				item.intent.tokenId,
			);
			const queueAtPlacement = computeQueueAtPlacement(
				tokBook,
				side,
				item.intent.limitPrice,
			);
			const midAtDecision = computeBookMid(tokBook);
			const outcome =
				tokenMeta.get(item.intent.tokenId)?.tapeOutcome ||
				item.intent.outcome ||
				"0";
			prepared.push({
				market: item.market,
				tokenId: item.intent.tokenId,
				side,
				level: item.intent.level,
				limitPrice: item.intent.limitPrice,
				shares: item.intent.shares,
				queueAtPlacement,
				midAtDecision,
				fairAtPlacement:
					item.fairA === null
						? null
						: item.intent.tokenId === item.market.tokens[0].tokenId
							? item.fairA
							: Number((1 - item.fairA).toFixed(8)),
				gameKey: item.gameKey,
				req: {
					account_id: arm.accountId,
					starting_balance_usdc: options.startingBalanceUsdc,
					client_order_id: clientOrderId,
					market_id: `prediction-market:polymarket:${item.market.conditionId}`,
					token_id: item.intent.tokenId,
					maker_post_only: true,
					outcome,
					side,
					size_usdc: item.intent.sizeUsdc,
					limit_price: item.intent.limitPrice,
					attributes: {
						token_id: item.intent.tokenId,
						orderType: "GTC",
						placement: "limit",
					},
				},
			});
		}
		if (prepared.length === 0) return { sawBootLost, sawBootChange };

		const applyPlaceReceipt = (
			metaItem: (typeof prepared)[number],
			receipt: PaperOrderReceipt,
		): boolean => {
			if (receipt.bootId && receipt.bootId !== bootKey) {
				handleBootTransition(receipt.bootId, arrivalNowMs);
				sawBootLost = true;
				sawBootChange = true;
				return false;
			}
			const genPrefix = bootKey ?? `g${bootGen}`;
			placementQueueByOrder.set(
				`${genPrefix}:${receipt.order_id}`,
				metaItem.queueAtPlacement,
			);
			placementMidByOrder.set(
				`${genPrefix}:${receipt.order_id}`,
				metaItem.midAtDecision,
			);
			if (receipt.status === "open" || receipt.status === "partial") {
				const orig = Number(receipt.attributes.originalSize ?? metaItem.shares);
				const matched = Number(receipt.attributes.sizeMatched ?? 0);
				const remaining = orig - matched;
				if (remaining > EPS) {
					arm.ownOrders.push({
						orderId: receipt.order_id,
						conditionId: metaItem.market.conditionId,
						tokenId: metaItem.tokenId,
						level: metaItem.level,
						limitPrice: metaItem.limitPrice,
						shares: remaining,
						placedAtMs: arrivalNowMs,
						fairAtPlacement: metaItem.fairAtPlacement,
						gameStateKeyAtPlacement: metaItem.gameKey,
						...(metaItem.side === "SELL" ? { side: "SELL" as const } : {}),
					});
				}
			}
			return true;
		};

		if (useBatched) {
			const placeResults = await sendCommandsChunked(
				prepared.map((x) => ({ op: "place_maker" as const, request: x.req })),
			);
			for (const r of placeResults) {
				const metaItem = prepared[r.index];
				if (!metaItem) continue;
				if (r.status === 422) {
					const code = detailCode(new CatalogHttpError(422, r.detail));
					placeRefused += 1;
					placeRefusedByReason[code] = (placeRefusedByReason[code] ?? 0) + 1;
					arm.postOnlyRejects += 1;
					continue;
				}
				if (r.status === 410) {
					stateLostEvents += 1;
					sawBootLost = true;
					arm.ownOrders = [];
					arm.fillCursor = 0;
					break;
				}
				if (
					r.status === 503 &&
					detailCode(new CatalogHttpError(503, r.detail)) ===
						"paper_account_faulted"
				) {
					arm.faulted = true;
					accountFaults += 1;
					arm.ownOrders = [];
					break;
				}
				if (r.status !== 200 || !r.body) {
					throw new CatalogHttpError(r.status, r.detail);
				}
				if (!applyPlaceReceipt(metaItem, r.body as PaperOrderReceipt)) break;
			}
		} else {
			for (const metaItem of prepared) {
				let receipt: PaperOrderReceipt;
				try {
					receipt = await client.placeMaker(metaItem.req);
				} catch (err) {
					if (err instanceof CatalogHttpError && err.status === 422) {
						const code = detailCode(err);
						placeRefused += 1;
						placeRefusedByReason[code] = (placeRefusedByReason[code] ?? 0) + 1;
						arm.postOnlyRejects += 1;
						continue;
					}
					if (err instanceof CatalogHttpError && err.status === 410) {
						stateLostEvents += 1;
						sawBootLost = true;
						arm.ownOrders = [];
						break;
					}
					if (
						err instanceof CatalogHttpError &&
						err.status === 503 &&
						detailCode(err) === "paper_account_faulted"
					) {
						arm.faulted = true;
						accountFaults += 1;
						arm.ownOrders = [];
						break;
					}
					throw err;
				}
				if (!applyPlaceReceipt(metaItem, receipt)) break;
			}
		}
		return { sawBootLost, sawBootChange };
	};

	const executeTakeItems = async (
		arm: ArmState,
		items: readonly {
			readonly market: CatalogReplayMarketMeta;
			readonly take: {
				readonly tokenId: string;
				readonly outcome: string;
				readonly limitPrice: number;
				readonly shares: number;
				readonly sizeUsdc: number;
			};
		}[],
		racedTakeMarkets: ReadonlySet<string>,
		arrivalNowMs: number,
	): Promise<{
		readonly sawBootLost: boolean;
		readonly sawBootChange: boolean;
	}> => {
		let sawBootLost = false;
		let sawBootChange = false;
		if (items.length === 0 || arm.faulted) {
			return { sawBootLost, sawBootChange };
		}
		for (const item of items) {
			const m = item.market;
			const take = item.take;
			if (racedTakeMarkets.has(m.conditionId)) continue;
			const takerFeeRate = resolvePitTakerFeeRate(m, arrivalNowMs);
			if (takerFeeRate === null) {
				arm.takesRefusedByReason.taker_fee_unknown =
					(arm.takesRefusedByReason.taker_fee_unknown ?? 0) + 1;
				continue;
			}
			arm.seq += 1;
			arm.hasInteracted = true;
			const clientOrderId = `${arm.accountId}-b${bootGen}-${arm.seq}`;
			const outcome =
				tokenMeta.get(take.tokenId)?.tapeOutcome || take.outcome || "0";
			const req: PlaceTakerFokRequest = {
				account_id: arm.accountId,
				starting_balance_usdc: options.startingBalanceUsdc,
				client_order_id: clientOrderId,
				market_id: `prediction-market:polymarket:${m.conditionId}`,
				token_id: take.tokenId,
				maker_post_only: false,
				outcome,
				side: "BUY",
				size_usdc: take.sizeUsdc,
				limit_price: take.limitPrice,
				attributes: {
					token_id: take.tokenId,
					condition_id: m.conditionId,
					orderType: "FOK",
					placement: "market_fok",
				},
			};
			if (useBatched) {
				const [r0] = await sendCommandsChunked([
					{ op: "place_taker_fok", request: req },
				]);
				if (!r0) continue;
				if (r0.status === 409) {
					arm.takesNoMatch += 1;
					arm.lastTakeNoFillAtMsByMarket.set(m.conditionId, arrivalNowMs);
					continue;
				}
				if (r0.status === 422) {
					const code = detailCode(new CatalogHttpError(422, r0.detail));
					arm.takesRefusedByReason[code] =
						(arm.takesRefusedByReason[code] ?? 0) + 1;
					arm.lastTakeNoFillAtMsByMarket.set(m.conditionId, arrivalNowMs);
					continue;
				}
				if (r0.status === 410) {
					stateLostEvents += 1;
					sawBootLost = true;
					arm.ownOrders = [];
					arm.fillCursor = 0;
					break;
				}
				if (
					r0.status === 503 &&
					detailCode(new CatalogHttpError(503, r0.detail)) ===
						"paper_account_faulted"
				) {
					arm.faulted = true;
					accountFaults += 1;
					arm.ownOrders = [];
					break;
				}
				if (r0.status !== 200 || !r0.body) {
					throw new CatalogHttpError(r0.status, r0.detail);
				}
				const takeReceipt = r0.body as PaperOrderReceipt;
				if (takeReceipt.bootId && takeReceipt.bootId !== bootKey) {
					handleBootTransition(takeReceipt.bootId, arrivalNowMs);
					sawBootLost = true;
					sawBootChange = true;
					break;
				}
				recordTakerReceiptFeePatch(arm, takeReceipt, takerFeeRate);
				if (
					isMetarLock &&
					Number(
						takeReceipt.total_shares ?? takeReceipt.attributes.sizeMatched ?? 0,
					) > EPS
				) {
					arm.metarEnteredMarkets.add(m.conditionId);
				}
			} else {
				if (typeof client.placeTakerFok !== "function") {
					throw new Error(
						"catalog client does not implement placeTakerFok (Path B required)",
					);
				}
				let receipt: PaperOrderReceipt;
				try {
					receipt = await client.placeTakerFok(req);
				} catch (err) {
					if (err instanceof CatalogHttpError && err.status === 409) {
						arm.takesNoMatch += 1;
						arm.lastTakeNoFillAtMsByMarket.set(m.conditionId, arrivalNowMs);
						continue;
					}
					if (err instanceof CatalogHttpError && err.status === 422) {
						const code = detailCode(err);
						arm.takesRefusedByReason[code] =
							(arm.takesRefusedByReason[code] ?? 0) + 1;
						arm.lastTakeNoFillAtMsByMarket.set(m.conditionId, arrivalNowMs);
						continue;
					}
					if (err instanceof CatalogHttpError && err.status === 410) {
						stateLostEvents += 1;
						sawBootLost = true;
						arm.ownOrders = [];
						break;
					}
					if (
						err instanceof CatalogHttpError &&
						err.status === 503 &&
						detailCode(err) === "paper_account_faulted"
					) {
						arm.faulted = true;
						accountFaults += 1;
						arm.ownOrders = [];
						break;
					}
					throw err;
				}
				if (receipt.bootId && receipt.bootId !== bootKey) {
					handleBootTransition(receipt.bootId, arrivalNowMs);
					sawBootLost = true;
					sawBootChange = true;
					break;
				}
				recordTakerReceiptFeePatch(arm, receipt, takerFeeRate);
				if (
					isMetarLock &&
					Number(receipt.total_shares ?? receipt.attributes.sizeMatched ?? 0) >
						EPS
				) {
					arm.metarEnteredMarkets.add(m.conditionId);
				}
			}
		}
		return { sawBootLost, sawBootChange };
	};

	const canCheckpointFastForwardNow = (
		curSnap: CatalogStateResponse,
		curBooksLower: Map<string, CatalogBookSnapshot>,
		curNowMs: number,
		openArms: readonly { arm: ArmState; hasRewardsBand: boolean }[],
	): boolean => {
		for (const { arm, hasRewardsBand } of openArms) {
			const ordersByCond = groupOwnOrdersByMarket(arm);
			for (const [condId, mktOpen] of ordersByCond) {
				const m = marketByCond.get(condId);
				if (!m || mktOpen.length === 0) continue;
				const ctx = buildPlannerContextForMarket(
					arm,
					m,
					curSnap,
					curBooksLower,
					curNowMs,
					hasRewardsBand,
					mktOpen,
				);
				const {
					mmCfg,
					tokens,
					ownOrders,
					account,
					rewardsFacts,
					weatherState,
					externalFair,
				} = ctx;
				if (ownOrders.length === 0) continue;
				if (isV3Arm(mmCfg)) {
					const game = gameStateAt(
						m,
						startByCond.get(m.conditionId) ?? null,
						curNowMs,
					);
					const v3Input: MarketMakerV3Input = {
						nowMs: curNowMs,
						conditionId: m.conditionId,
						tokens,
						game,
						account,
						ownOrders,
						externalFair,
						endDateMs: endDateMsByCond.get(m.conditionId) ?? null,
					};
					if (
						staleOwnedV3Bids(v3Input, mmCfg as unknown as MarketMakerV3Config)
							.length > 0
					) {
						return false;
					}
				} else if (hasRewardsBand) {
					const rewardsInput = {
						nowMs: curNowMs,
						conditionId: m.conditionId,
						tokens,
						game: null,
						account,
						ownOrders,
						...(rewardsFacts ? { rewards: rewardsFacts } : {}),
						endDateMs: endDateMsByCond.get(m.conditionId) ?? null,
						externalSignals: {
							weatherFloor: weatherState
								? {
										unit: weatherState.unit,
										bracketMaxInclusive: weatherState.bracketMaxInclusive,
										observedHigh: weatherState.observedHigh,
									}
								: null,
							weatherObservedAtMs: weatherState?.observedAtMs ?? null,
						},
					};
					if (staleOwnedRewardsBids(rewardsInput, mmCfg).length > 0) {
						return false;
					}
				} else {
					if (mmCfg.engineVersion === "v1") {
						for (const tok of m.tokens) {
							const b = lookupBook(
								curSnap.books,
								curBooksLower,
								m.conditionId,
								tok.tokenId,
							);
							if (
								!b ||
								b.bid === null ||
								b.ask === null ||
								!Number.isFinite(b.bid) ||
								!Number.isFinite(b.ask) ||
								!(b.ask > b.bid)
							) {
								return false;
							}
							const hist = historyByToken.get(
								tok.tokenId,
							) as MarketMakerBookFrame[];
							for (const frame of hist) {
								if (frame.bestBid !== b.bid || frame.bestAsk !== b.ask) {
									return false;
								}
							}
						}
					}
					const game = gameStateAt(
						m,
						startByCond.get(m.conditionId) ?? null,
						curNowMs,
					);
					const mmInput = {
						nowMs: curNowMs,
						conditionId: m.conditionId,
						tokens,
						game,
						account,
						ownOrders,
					};
					if (staleOwnedBids(mmInput, mmCfg).length > 0) {
						return false;
					}
				}
			}
		}
		return true;
	};

	const computeSafeCheckpointUpperMs = (
		curNowMs: number,
		nextCycleMs: number,
		openArms: readonly { arm: ArmState; hasRewardsBand: boolean }[],
	): number => {
		let upper = hasExplicitEnd ? Math.min(nextCycleMs, endMs) : nextCycleMs;
		const cap = (ts: number | null | undefined): void => {
			if (
				typeof ts === "number" &&
				Number.isFinite(ts) &&
				ts > curNowMs &&
				ts < upper
			) {
				upper = Math.floor(ts);
			}
		};
		for (const { arm, hasRewardsBand } of openArms) {
			const mmCfg = arm.config as MarketMakerRewardsConfig;
			const armIsV3 = !hasRewardsBand && isV3Arm(mmCfg);
			const ordersByCond = groupOwnOrdersByMarket(arm);
			for (const condId of ordersByCond.keys()) {
				const m = marketByCond.get(condId);
				if (!m) continue;
				if (m.tickChanges) {
					for (const c of m.tickChanges) cap(c.atMs);
				}
				cap(startByCond.get(m.conditionId));
				if (m.closed === true && m.endedAtMs != null) {
					cap(m.endedAtMs);
				}
				const endDateMs = endDateMsByCond.get(m.conditionId) ?? null;
				if (hasRewardsBand) {
					if (m.rewardsParamChanges) {
						for (const c of m.rewardsParamChanges) cap(c.atMs);
					}
					const minHours = mmCfg.rewardsBand?.minHoursToExpiry ?? 0;
					if (endDateMs !== null && minHours > 0) {
						cap(endDateMs - minHours * 3_600_000);
					}
					const weatherSpec = weatherSpecs.get(m.conditionId);
					if (
						weatherSpec &&
						metarTimeline &&
						mmCfg.weatherFloor?.enabled !== false
					) {
						cap(metarTimeline.nextEventAtMs(weatherSpec));
					}
				}
				if (armIsV3) {
					const v3Cfg = mmCfg as unknown as MarketMakerV3Config;
					if (endDateMs !== null) {
						cap(endDateMs);
					}
					if (kalshiTimeline) {
						cap(kalshiTimeline.nextEventAtMs(m.conditionId));
						const obsMs = kalshiTimeline.peekObservedAtMs(m.conditionId);
						if (obsMs !== null) {
							cap(
								obsMs + (v3Cfg.maxFeedAgeMs ?? DEFAULT_V3_MAX_FEED_AGE_MS) + 1,
							);
						}
					}
					if (arm.cryptoFairMode !== undefined && cryptoFairTimeline) {
						const cryptoSpec = cryptoSpecsByCond.get(m.conditionId);
						if (cryptoSpec) {
							cap(cryptoSpec.expiryAtMs);
							cap(cryptoFairTimeline.nextEventAtMs(cryptoSpec));
							const obsMs = cryptoFairTimeline.peekObservedAtMs(cryptoSpec);
							if (obsMs !== null) {
								cap(
									obsMs +
										(v3Cfg.maxFeedAgeMs ?? DEFAULT_V3_MAX_FEED_AGE_MS) +
										1,
								);
							}
						}
					}
				}
			}
		}
		return upper;
	};

	let lastSampledMinuteBucket = -1;
	let lastMetarSelectorMinuteBucket = -1;
	let exhausted = false;
	let prefetchedStep: {
		readonly targetMs: number;
		readonly step: Awaited<ReturnType<typeof advanceAndSyncSubStep>>;
	} | null = null;
	for (let stepMs = startMs; ; stepMs += options.cycleMs) {
		const minNextMs = ceilNsToMs(lastNowNsBig);
		const targetMs = hasExplicitEnd
			? Math.max(Math.min(stepMs, endMs), minNextMs)
			: Math.max(stepMs, minNextMs);
		const wantL2Band =
			enableRewardsSubstrate &&
			Math.floor(targetMs / 60_000) > lastSampledMinuteBucket;
		let step0: Awaited<ReturnType<typeof advanceAndSyncSubStep>>;
		if (prefetchedStep !== null && prefetchedStep.targetMs === targetMs) {
			step0 = prefetchedStep.step;
			prefetchedStep = null;
		} else {
			prefetchedStep = null;
			step0 = await advanceAndSyncSubStep(targetMs, {
				wantL2Band,
				syncArms: useLatencyLoop,
			});
		}
		const { adv, nowMs, scoreThisCycle } = step0;
		let curSnap = step0.snap;
		let curBooksLower = step0.booksLower;
		let curNowMs = nowMs;
		cycles += 1;

		const nowMinuteBucket = Math.floor(nowMs / 60_000);

		if (scoreThisCycle && anyRewardsSelector) {
			const cutoffMs = nowMs - DAY_MS;
			const combinedHistoryByCond = new Map<string, RewardsPricePoint[]>();
			for (const m of markets) {
				const live = liveMinuteHistoryByCond.get(m.conditionId) ?? [];
				const yesBookSnap = lookupBook(
					curSnap.books,
					curBooksLower,
					m.conditionId,
					m.tokens[0].tokenId,
				);
				let pushedLiveNow = false;
				if (
					yesBookSnap &&
					yesBookSnap.bid !== null &&
					yesBookSnap.ask !== null &&
					Number.isFinite(yesBookSnap.bid) &&
					Number.isFinite(yesBookSnap.ask) &&
					yesBookSnap.bid > 0 &&
					yesBookSnap.ask < 1 &&
					yesBookSnap.ask >= yesBookSnap.bid
				) {
					live.push({
						tsMs: nowMs,
						price: (yesBookSnap.bid + yesBookSnap.ask) / 2,
					});
					pushedLiveNow = true;
				}
				while (
					live.length > 0 &&
					(live[0] as RewardsPricePoint).tsMs < cutoffMs
				) {
					live.shift();
				}
				liveMinuteHistoryByCond.set(m.conditionId, live);
				const init = initialPriceHistoryByCond.get(m.conditionId);
				if (init && init.length > 0) {
					combinedHistoryByCond.set(m.conditionId, [
						...init.filter(
							(pt) =>
								pt.tsMs >= cutoffMs &&
								(pushedLiveNow ? pt.tsMs < nowMs : pt.tsMs <= nowMs),
						),
						...live,
					]);
				} else {
					combinedHistoryByCond.set(m.conditionId, live);
				}
			}
			const evalCache = new Map<string, RewardsSelectorSnapshotEvalResult>();
			for (const arm of arms) {
				const st = arm.selectorState;
				if (!st) continue;
				const cacheKey = `${st.resolved.id}|${st.scoringSlotCapUsd}|${st.maxMarkets ?? ""}`;
				let evalRes = evalCache.get(cacheKey);
				if (!evalRes) {
					evalRes = evaluateRewardsSelectorSnapshot({
						selectorVersion: st.resolved,
						markets,
						nowMs,
						books: curSnap.books,
						booksLower: curBooksLower,
						priceHistoryByCond: combinedHistoryByCond,
						scoringSlotCapUsd: st.scoringSlotCapUsd,
						maxMarkets: st.maxMarkets,
					});
					evalCache.set(cacheKey, evalRes);
				}
				st.admittedIds = evalRes.admittedIds;
				st.evaluations += 1;
				st.totalAdmittedMarketMinutes += evalRes.admittedIds.size;
				for (const cid of evalRes.admittedIds) {
					st.uniqueAdmitted.add(cid);
				}
				st.preselectFiltered += evalRes.preselectFiltered;
				for (const [reason, count] of Object.entries(
					evalRes.rankResult.excludedByReason,
				)) {
					if (
						FORBIDDEN_REASON_KEYS.has(reason) ||
						typeof count !== "number" ||
						!Number.isFinite(count) ||
						count <= 0
					) {
						continue;
					}
					st.excludedByReason.set(
						reason,
						(st.excludedByReason.get(reason) ?? 0) + count,
					);
				}
				if (evalRes.nonPositiveNetExcluded > 0) {
					st.excludedByReason.set(
						"non_positive_net_ev",
						(st.excludedByReason.get("non_positive_net_ev") ?? 0) +
							evalRes.nonPositiveNetExcluded,
					);
				}
			}
		}

		if (!useLatencyLoop) {
			const shouldEvalMetarSelector =
				anyMetarSelector && nowMinuteBucket > lastMetarSelectorMinuteBucket;
			for (let armIdx = 0; armIdx < arms.length; armIdx += 1) {
				const arm = arms[armIdx] as (typeof arms)[number];
				const hasRewardsBand = armRewardsFlags[armIdx] === true;
				if (arm.faulted) continue;
				if (useBatched && (adv.open_orders || adv.fills)) {
					await syncArmFromBatch(arm, adv, nowMs);
				} else {
					await syncArm(arm, nowMs);
				}
				if (arm.faulted || arm.gapUnknown) continue;
				if (shouldEvalMetarSelector && arm.metarSelectorState !== null) {
					evaluateMetarSelectorForArm(arm, curSnap, curBooksLower, nowMs);
				}
				const armOrdersByCond = groupOwnOrdersByMarket(arm);
				const mergeRes = await runMergeSimAndRewardsScore(
					arm,
					hasRewardsBand,
					curSnap,
					curBooksLower,
					nowMs,
					scoreThisCycle,
					armOrdersByCond,
				);
				if (mergeRes.skipPlanning || arm.faulted) continue;

				const pendingCancels: {
					orderId: string;
				}[] = [];
				const pendingSellSharesByToken = new Map<string, number>();
				const pendingIntents: {
					market: CatalogReplayMarketMeta;
					intent: ReplayIntentLike;
					fairA: number | null;
					gameKey: string;
					validatedSide: "BUY" | "SELL";
				}[] = [];
				let sawBootLost = false;
				const planT0 = performance.now();
				for (const m of markets) {
					const planned = planMarketForArm(
						arm,
						m,
						hasRewardsBand,
						curSnap,
						curBooksLower,
						nowMs,
						armOrdersByCond.get(m.conditionId) ?? [],
					);
					if (planned.planTakes.length > 0) {
						let sawCancelRace = false;
						const cRes = await executeCancelItems(arm, planned.planCancels, {
							on404: () => {
								sawCancelRace = true;
							},
						});
						if (cRes.sawBootLost) sawBootLost = true;
						if (arm.faulted || sawBootLost) break;
						if (sawCancelRace) {
							arm.takesSkippedCancelRace += 1;
							continue;
						}
						const tRes = await executeTakeItems(
							arm,
							planned.planTakes.map((take) => ({ market: m, take })),
							new Set(),
							nowMs,
						);
						if (tRes.sawBootLost) sawBootLost = true;
						if (arm.faulted || sawBootLost) break;
						continue;
					}
					if (useBatched) {
						for (const c of planned.planCancels) {
							pendingCancels.push({ orderId: c.orderId });
						}
						for (const q of planned.planIntents) {
							// Keep 0/0/0 batched mode bit-identical: reserve SELL shares pre-cancel.
							const side = resolveValidatedIntentSide(
								arm,
								q,
								pendingSellSharesByToken,
							);
							if (side === null) continue;
							pendingIntents.push({
								market: m,
								intent: q,
								fairA: planned.fairA,
								gameKey: planned.gameKey,
								validatedSide: side,
							});
						}
						continue;
					}
					const cRes = await executeCancelItems(arm, planned.planCancels);
					if (cRes.sawBootLost) sawBootLost = true;
					if (arm.faulted || sawBootLost) break;
					const pRes = await executePlaceItems(
						arm,
						planned.planIntents.map((intent) => ({
							market: m,
							intent,
							fairA: planned.fairA,
							gameKey: planned.gameKey,
						})),
						curSnap,
						curBooksLower,
						nowMs,
					);
					if (pRes.sawBootLost) sawBootLost = true;
					if (arm.faulted || sawBootLost) break;
				}
				prof.jsPlanMs += performance.now() - planT0;
				if (useBatched && !arm.faulted && !sawBootLost) {
					const cRes = await executeCancelItems(arm, pendingCancels);
					if (cRes.sawBootLost) sawBootLost = true;
					if (!arm.faulted && !sawBootLost && pendingIntents.length > 0) {
						await executePlaceItems(
							arm,
							pendingIntents,
							curSnap,
							curBooksLower,
							nowMs,
						);
					}
				}
			}
			if (shouldEvalMetarSelector) {
				lastMetarSelectorMinuteBucket = nowMinuteBucket;
			}
		} else {
			// Latency + sub-cycle frameCancels execution loop (Slice 2b + Slice 3).
			const cycleStartMs = nowMs;
			if (anyMetarSelector && nowMinuteBucket > lastMetarSelectorMinuteBucket) {
				for (const arm of arms) {
					if (arm.faulted || arm.gapUnknown || !arm.metarSelectorState) {
						continue;
					}
					evaluateMetarSelectorForArm(
						arm,
						curSnap,
						curBooksLower,
						cycleStartMs,
					);
				}
				lastMetarSelectorMinuteBucket = nowMinuteBucket;
			}
			const nextCycleMs = hasExplicitEnd
				? Math.min(stepMs + options.cycleMs, endMs)
				: stepMs + options.cycleMs;
			const cyclePlans: {
				readonly arm: ArmState;
				readonly hasRewardsBand: boolean;
				aborted: boolean;
				readonly cancels: {
					readonly orderId: string;
					readonly marketConditionId: string;
					readonly isTakeCancel: boolean;
				}[];
				readonly takes: {
					readonly market: CatalogReplayMarketMeta;
					readonly take: {
						readonly tokenId: string;
						readonly outcome: string;
						readonly limitPrice: number;
						readonly shares: number;
						readonly sizeUsdc: number;
					};
				}[];
				readonly intents: {
					readonly market: CatalogReplayMarketMeta;
					readonly intent: ReplayIntentLike;
					readonly fairA: number | null;
					readonly gameKey: string;
				}[];
				readonly racedTakeMarkets: Set<string>;
				readonly takeRaceCountedMarkets: Set<string>;
			}[] = [];

			// Step 1: MergeSim, rewards minute scoring, and market planning at cycleStartMs (T).
			for (let armIdx = 0; armIdx < arms.length; armIdx += 1) {
				const arm = arms[armIdx] as (typeof arms)[number];
				const hasRewardsBand = armRewardsFlags[armIdx] === true;
				if (arm.faulted || arm.gapUnknown) continue;
				const armOrdersByCond = groupOwnOrdersByMarket(arm);
				const mergeRes = await runMergeSimAndRewardsScore(
					arm,
					hasRewardsBand,
					curSnap,
					curBooksLower,
					cycleStartMs,
					scoreThisCycle,
					armOrdersByCond,
				);
				if (mergeRes.skipPlanning || arm.faulted) continue;
				const cp = {
					arm,
					hasRewardsBand,
					aborted: false,
					cancels: [] as {
						readonly orderId: string;
						readonly marketConditionId: string;
						readonly isTakeCancel: boolean;
					}[],
					takes: [] as {
						readonly market: CatalogReplayMarketMeta;
						readonly take: {
							readonly tokenId: string;
							readonly outcome: string;
							readonly limitPrice: number;
							readonly shares: number;
							readonly sizeUsdc: number;
						};
					}[],
					intents: [] as {
						readonly market: CatalogReplayMarketMeta;
						readonly intent: ReplayIntentLike;
						readonly fairA: number | null;
						readonly gameKey: string;
					}[],
					racedTakeMarkets: new Set<string>(),
					takeRaceCountedMarkets: new Set<string>(),
				};
				const planT0 = performance.now();
				for (const m of markets) {
					const planned = planMarketForArm(
						arm,
						m,
						hasRewardsBand,
						curSnap,
						curBooksLower,
						cycleStartMs,
						armOrdersByCond.get(m.conditionId) ?? [],
					);
					if (planned.planTakes.length > 0) {
						for (const c of planned.planCancels) {
							cp.cancels.push({
								orderId: c.orderId,
								marketConditionId: m.conditionId,
								isTakeCancel: true,
							});
						}
						for (const take of planned.planTakes) {
							cp.takes.push({ market: m, take });
						}
						continue;
					}
					for (const c of planned.planCancels) {
						cp.cancels.push({
							orderId: c.orderId,
							marketConditionId: m.conditionId,
							isTakeCancel: false,
						});
					}
					for (const intent of planned.planIntents) {
						cp.intents.push({
							market: m,
							intent,
							fairA: planned.fairA,
							gameKey: planned.gameKey,
						});
					}
				}
				prof.jsPlanMs += performance.now() - planT0;
				cyclePlans.push(cp);
			}

			// Step 2: Advance to cancelAtMs and placeAtMs (preserving strict CANCEL_THEN_TAKE).
			const cancelAtMs = clampSubStep(
				cycleStartMs + cancelLatencyMs,
				nextCycleMs,
			);
			const placeAtMs = clampSubStep(
				cycleStartMs + placeLatencyMs,
				nextCycleMs,
			);
			let cycleBootChanged = false;
			const cycleGappedTokenIds = new Set<string>();
			const maybeAdvanceTo = async (atMs: number): Promise<boolean> => {
				if (exhausted) {
					return false;
				}
				const minMs = ceilNsToMs(lastNowNsBig);
				const target = Math.max(atMs, minMs);
				if (target <= lastNowMs) return true;
				if (hasExplicitEnd && lastNowMs >= endMs) return true;
				const sub = await advanceAndSyncSubStep(target, { syncArms: true });
				curSnap = sub.snap;
				curBooksLower = sub.booksLower;
				curNowMs = sub.nowMs;
				for (const tokId of sub.gappedTokenIds) {
					cycleGappedTokenIds.add(tokId);
				}
				if (sub.bootChanged) {
					cycleBootChanged = true;
					return false;
				}
				return true;
			};

			const runAllCancels = async (): Promise<void> => {
				const active = cyclePlans.filter(
					(cp) => !cp.arm.faulted && !cp.aborted && cp.cancels.length > 0,
				);
				if (active.length === 0) return;
				if (cancelLatencyMs > 0) {
					const ok = await maybeAdvanceTo(cancelAtMs);
					if (!ok) return;
				}
				for (const cp of active) {
					if (cp.arm.faulted || cp.aborted) continue;
					const cRes = await executeCancelItems(cp.arm, cp.cancels, {
						on404: (item) => {
							if (item.isTakeCancel && item.marketConditionId) {
								cp.racedTakeMarkets.add(item.marketConditionId);
								if (!cp.takeRaceCountedMarkets.has(item.marketConditionId)) {
									cp.takeRaceCountedMarkets.add(item.marketConditionId);
									cp.arm.takesSkippedCancelRace += 1;
								}
							}
						},
					});
					if (cRes.sawBootLost) {
						cp.aborted = true;
					}
				}
			};
			const runAllPlaces = async (): Promise<void> => {
				const active = cyclePlans.filter(
					(cp) => !cp.arm.faulted && !cp.aborted && cp.intents.length > 0,
				);
				if (active.length === 0) return;
				if (placeLatencyMs > 0) {
					const ok = await maybeAdvanceTo(placeAtMs);
					if (!ok) return;
				}
				for (const cp of active) {
					if (cp.arm.faulted || cp.aborted) continue;
					const intents =
						cycleGappedTokenIds.size > 0
							? cp.intents.filter(
									(item) => !cycleGappedTokenIds.has(item.intent.tokenId),
								)
							: cp.intents;
					if (intents.length === 0) continue;
					const pRes = await executePlaceItems(
						cp.arm,
						intents,
						curSnap,
						curBooksLower,
						curNowMs,
					);
					if (pRes.sawBootLost) {
						cp.aborted = true;
					}
					if (pRes.sawBootChange) {
						cycleBootChanged = true;
						break;
					}
				}
			};
			const runAllTakes = async (): Promise<void> => {
				const active = cyclePlans.filter(
					(cp) => !cp.arm.faulted && !cp.aborted && cp.takes.length > 0,
				);
				if (active.length === 0) return;
				if (Math.max(placeLatencyMs, cancelLatencyMs) > 0) {
					const ok = await maybeAdvanceTo(Math.max(placeAtMs, cancelAtMs));
					if (!ok) return;
				}
				for (const cp of active) {
					if (cp.arm.faulted || cp.aborted) continue;
					const takes =
						cycleGappedTokenIds.size > 0
							? cp.takes.filter(
									(item) => !cycleGappedTokenIds.has(item.take.tokenId),
								)
							: cp.takes;
					if (takes.length === 0) continue;
					const tRes = await executeTakeItems(
						cp.arm,
						takes,
						cp.racedTakeMarkets,
						curNowMs,
					);
					if (tRes.sawBootLost) {
						cp.aborted = true;
					}
					if (tRes.sawBootChange) {
						cycleBootChanged = true;
						break;
					}
				}
			};

			if (placeLatencyMs >= cancelLatencyMs) {
				await runAllCancels();
				if (!cycleBootChanged) await runAllTakes();
				if (!cycleBootChanged) await runAllPlaces();
			} else {
				await runAllPlaces();
				if (!cycleBootChanged) await runAllCancels();
				if (!cycleBootChanged) await runAllTakes();
			}

			// Step 3: Sub-cycle eager frameCancels matching runtime.ts frameCancels().
			if (
				!cycleBootChanged &&
				frameCheckMs > 0 &&
				!isRewardsMaker &&
				!isMetarLock &&
				!exhausted &&
				!(hasExplicitEnd && lastNowMs >= endMs)
			) {
				for (
					let fMs = cycleStartMs + frameCheckMs;
					fMs < nextCycleMs;
					fMs += frameCheckMs
				) {
					if (exhausted || (hasExplicitEnd && lastNowMs >= endMs)) break;
					if (fMs < lastNowMs) continue;
					const openArms: { arm: ArmState; hasRewardsBand: boolean }[] = [];
					for (let armIdx = 0; armIdx < arms.length; armIdx += 1) {
						const arm = arms[armIdx] as (typeof arms)[number];
						if (arm.faulted || arm.gapUnknown || arm.ownOrders.length === 0) {
							continue;
						}
						openArms.push({
							arm,
							hasRewardsBand: armRewardsFlags[armIdx] === true,
						});
					}
					if (openArms.length === 0) continue;
					const frameTarget = Math.max(
						clampSubStep(fMs, nextCycleMs),
						ceilNsToMs(lastNowNsBig),
					);
					const effectiveMinuteBucket = scoreThisCycle
						? nowMinuteBucket
						: lastSampledMinuteBucket;
					const wantNextCycleL2Band =
						enableRewardsSubstrate &&
						Math.floor(nextCycleMs / 60_000) > effectiveMinuteBucket;
					const safeUpperMs = canUseCheckpointAdvance
						? computeSafeCheckpointUpperMs(curNowMs, nextCycleMs, openArms)
						: fMs;
					const cpTargetMs =
						safeUpperMs >= nextCycleMs && !wantNextCycleL2Band
							? nextCycleMs
							: (() => {
									const steps = Math.floor((safeUpperMs - fMs) / frameCheckMs);
									return steps > 0 ? fMs + steps * frameCheckMs : fMs;
								})();
					const tryCheckpoint =
						canUseCheckpointAdvance &&
						frameTarget > lastNowMs &&
						BigInt(fMs) * 1_000_000n >= lastNowNsBig &&
						cpTargetMs > fMs &&
						canCheckpointFastForwardNow(
							curSnap,
							curBooksLower,
							curNowMs,
							openArms,
						);
					if (tryCheckpoint) {
						const frameSub = await advanceAndSyncSubStep(cpTargetMs, {
							syncArms: true,
							watchAllSubscribed: true,
							checkpointStartNsStr: (BigInt(fMs) * 1_000_000n).toString(),
							checkpointStepMs: frameCheckMs,
							watchFillAccounts: openArms
								.filter((x) => x.arm.hasInteracted)
								.map((x) => x.arm.accountId),
						});
						if (
							frameSub.adv.checkpoint_scanned === true &&
							frameSub.adv.checkpoint_stopped === false &&
							!frameSub.bootChanged &&
							frameSub.gappedTokenIds.size === 0 &&
							cpTargetMs === nextCycleMs
						) {
							prefetchedStep = { targetMs: nextCycleMs, step: frameSub };
							break;
						}
						curSnap = frameSub.snap;
						curBooksLower = frameSub.booksLower;
						curNowMs = frameSub.nowMs;
						if (frameSub.bootChanged) {
							cycleBootChanged = true;
							break;
						}
					} else if (frameTarget > lastNowMs) {
						const frameSub = await advanceAndSyncSubStep(frameTarget, {
							syncArms: true,
						});
						curSnap = frameSub.snap;
						curBooksLower = frameSub.booksLower;
						curNowMs = frameSub.nowMs;
						if (frameSub.bootChanged) {
							cycleBootChanged = true;
							break;
						}
					}
					const fcT0 = performance.now();
					const staleByArm: { arm: ArmState; orderIds: string[] }[] = [];
					for (const { arm, hasRewardsBand } of openArms) {
						if (arm.faulted || arm.gapUnknown || arm.ownOrders.length === 0) {
							continue;
						}
						const staleIds = new Set<string>();
						const ordersByCond = groupOwnOrdersByMarket(arm);
						for (const [condId, mktOpen] of ordersByCond) {
							const m = marketByCond.get(condId);
							if (!m || mktOpen.length === 0) continue;
							const ctx = buildPlannerContextForMarket(
								arm,
								m,
								curSnap,
								curBooksLower,
								curNowMs,
								hasRewardsBand,
								mktOpen,
							);
							const {
								mmCfg,
								tokens,
								ownOrders,
								account,
								rewardsFacts,
								weatherState,
								externalFair,
							} = ctx;
							if (ownOrders.length === 0) continue;
							if (isV3Arm(mmCfg)) {
								const game = gameStateAt(
									m,
									startByCond.get(m.conditionId) ?? null,
									curNowMs,
								);
								const v3Cfg = mmCfg as unknown as MarketMakerV3Config;
								const v3Features =
									v3Cfg.regimeFreezeEnabled === true ||
									v3Cfg.cycleMode === "logit_oscillator"
										? featuresForMarket(m, curNowMs, externalFair)
										: undefined;
								const v3Input: MarketMakerV3Input = {
									nowMs: curNowMs,
									conditionId: m.conditionId,
									tokens,
									game,
									account,
									ownOrders,
									externalFair,
									endDateMs: endDateMsByCond.get(m.conditionId) ?? null,
									...(v3Features !== undefined ? { features: v3Features } : {}),
									...sellGuardFactsFor(arm, m, v3Cfg),
								};
								const stale = staleOwnedV3Bids(v3Input, v3Cfg);
								const v3Plan = planV3Intelligent(v3Input, v3Cfg);
								if (
									stale.length === 0 &&
									v3Plan.status !== "blocked" &&
									v3Plan.cancels.length === 0
								) {
									continue;
								}
								for (const c of stale) {
									staleIds.add(c.orderId);
								}
								// R2-B2 parity with live runtime.ts:1312-1322: include regime_freeze cancels and,
								// when strict TP guard is enabled, adverse_freeze plus any resting SELL cancels.
								const restingSellOrderIds =
									v3Cfg.sellStrictTpCapGuard === true
										? new Set(
												ownOrders
													.filter((o) => o.side === "SELL")
													.map((o) => o.orderId),
											)
										: null;
								for (const c of v3Plan.cancels) {
									if (
										c.reason === "regime_freeze" ||
										(restingSellOrderIds !== null &&
											(c.reason === "adverse_freeze" ||
												restingSellOrderIds.has(c.orderId)))
									) {
										staleIds.add(c.orderId);
									}
								}
							} else if (hasRewardsBand) {
								const rewardsStreamingFeatures =
									mmCfg.rewardsBand?.regimeFreezeEnabled === true
										? featuresForMarket(m, curNowMs, null)
										: undefined;
								const rewardsInput = {
									nowMs: curNowMs,
									conditionId: m.conditionId,
									tokens,
									game: null,
									account,
									ownOrders,
									...(rewardsFacts ? { rewards: rewardsFacts } : {}),
									endDateMs: endDateMsByCond.get(m.conditionId) ?? null,
									externalSignals: {
										weatherFloor: weatherState
											? {
													unit: weatherState.unit,
													bracketMaxInclusive: weatherState.bracketMaxInclusive,
													observedHigh: weatherState.observedHigh,
												}
											: null,
										weatherObservedAtMs: weatherState?.observedAtMs ?? null,
									},
									...(rewardsStreamingFeatures !== undefined
										? { streamingFeatures: rewardsStreamingFeatures }
										: {}),
								};
								const stale = staleOwnedRewardsBids(rewardsInput, mmCfg);
								if (stale.length === 0) continue;
								const rewardsPlan = planRewardsOverlay(rewardsInput, mmCfg);
								if (
									rewardsPlan.status !== "blocked" &&
									rewardsPlan.cancels.length === 0
								) {
									continue;
								}
								for (const c of stale) {
									staleIds.add(c.orderId);
								}
								for (const c of rewardsPlan.cancels) {
									if (c.reason === "regime_freeze") {
										staleIds.add(c.orderId);
									}
								}
							} else {
								const game = gameStateAt(
									m,
									startByCond.get(m.conditionId) ?? null,
									curNowMs,
								);
								const mmInput = {
									nowMs: curNowMs,
									conditionId: m.conditionId,
									tokens,
									game,
									account,
									ownOrders,
								};
								const stale = staleOwnedBids(mmInput, mmCfg);
								if (stale.length === 0) continue;
								const plan = planner.plan(mmInput, mmCfg);
								if (plan.status !== "blocked" && plan.cancels.length === 0) {
									continue;
								}
								for (const c of stale) {
									staleIds.add(c.orderId);
								}
							}
						}
						if (staleIds.size > 0) {
							staleByArm.push({ arm, orderIds: [...staleIds].sort(cmpStr) });
						}
					}
					prof.jsFrameCheckMs += performance.now() - fcT0;
					if (staleByArm.length === 0) {
						if (tryCheckpoint) {
							while (fMs + frameCheckMs <= curNowMs) fMs += frameCheckMs;
						}
						continue;
					}
					const eagerCancelAtMs = clampSubStep(
						curNowMs + cancelLatencyMs,
						nextCycleMs,
					);
					if (cancelLatencyMs > 0 && eagerCancelAtMs > lastNowMs) {
						const cancelSub = await advanceAndSyncSubStep(
							Math.max(eagerCancelAtMs, ceilNsToMs(lastNowNsBig)),
							{ syncArms: true },
						);
						curSnap = cancelSub.snap;
						curBooksLower = cancelSub.booksLower;
						curNowMs = cancelSub.nowMs;
						if (cancelSub.bootChanged) {
							cycleBootChanged = true;
							break;
						}
					}
					for (const entry of staleByArm) {
						if (entry.arm.faulted) continue;
						await executeCancelItems(
							entry.arm,
							entry.orderIds.map((orderId) => ({ orderId })),
							{
								on204: () => {
									entry.arm.frameCancelsSent += 1;
								},
								on404: () => {
									entry.arm.frameCancelsRaced += 1;
								},
							},
						);
					}
					if (tryCheckpoint) {
						while (fMs + frameCheckMs <= curNowMs) fMs += frameCheckMs;
					}
				}
			}
		}

		if (scoreThisCycle) {
			lastSampledMinuteBucket = nowMinuteBucket;
		}
		if (
			!prefetchedStep &&
			!exhausted &&
			!anyRewardsSelector &&
			!anyMetarSelector &&
			adv.next_boot_start_ns_str &&
			Object.keys(curSnap.books).length === 0 &&
			arms.every((a) => a.ownOrders.length === 0)
		) {
			const nextBootMs = floorNsToMs(BigInt(adv.next_boot_start_ns_str));
			const targetJumpMs = hasExplicitEnd
				? Math.min(nextBootMs, endMs)
				: nextBootMs;
			const skipSteps = Math.floor(
				(targetJumpMs - stepMs - 1) / options.cycleMs,
			);
			if (skipSteps >= 1) {
				stepMs += skipSteps * options.cycleMs;
				prof.interBootSkips += skipSteps;
			}
		}
		if (
			!prefetchedStep &&
			(exhausted || (hasExplicitEnd && targetMs >= endMs))
		) {
			break;
		}
	}

	// Final sync of fills and Nautilus balances for every arm that interacted.
	if (useBatched) {
		const active = arms.filter((a) => a.hasInteracted && !a.faulted);
		if (active.length > 0) {
			const finalAdv = await client.advance(lastNowMs, {
				untilNsStr: lastNowNsBig.toString(),
				openOrdersAccounts: active.map((a) => a.accountId),
				fillCursors: Object.fromEntries(
					active.map((a) => [a.accountId, a.fillCursor]),
				),
			});
			for (const arm of active) {
				await syncArmFromBatch(arm, finalAdv, lastNowMs);
			}
		}
		for (const arm of arms) {
			if (!arm.hasInteracted) {
				arm.finalBalance = {
					cash: options.startingBalanceUsdc,
					free: options.startingBalanceUsdc,
					locked: 0,
					starting_balance: options.startingBalanceUsdc,
				};
				continue;
			}
			try {
				arm.finalBalance = await client.balance(arm.accountId);
			} catch (err) {
				if (err instanceof CatalogHttpError && err.status === 410) {
					stateLostEvents += 1;
				} else {
					throw err;
				}
			}
		}
	} else {
		for (const arm of arms) {
			if (!arm.hasInteracted) {
				arm.finalBalance = {
					cash: options.startingBalanceUsdc,
					free: options.startingBalanceUsdc,
					locked: 0,
					starting_balance: options.startingBalanceUsdc,
				};
				continue;
			}
			if (!arm.faulted) {
				await syncArm(arm, lastNowMs);
			}
			try {
				arm.finalBalance = await client.balance(arm.accountId);
			} catch (err) {
				if (err instanceof CatalogHttpError && err.status === 410) {
					stateLostEvents += 1;
				} else {
					throw err;
				}
			}
		}
	}

	let healthDetails: CatalogHealthDetails | undefined;
	const hd = client.replayHealth ? await client.replayHealth() : null;
	if (hd !== null) {
		healthDetails = {
			...(hd.boot_mode !== undefined ? { bootMode: hd.boot_mode } : {}),
			bootChangeKeys: hd.boot_change_keys,
			...(hd.boot_handoff_seamless_keys !== undefined
				? { bootHandoffSeamlessKeys: hd.boot_handoff_seamless_keys }
				: {}),
			...(hd.boot_handoff_gapped_keys !== undefined
				? { bootHandoffGappedKeys: hd.boot_handoff_gapped_keys }
				: {}),
			...(hd.boot_gap_canceled_orders !== undefined
				? { bootGapCanceledOrders: hd.boot_gap_canceled_orders }
				: {}),
			tapeGapKeys: hd.tape_gap_keys,
			globalReadErrors: hd.global_read_errors,
			shardReadErrors: hd.shard_read_errors,
		};
	}
	const effectiveBootMode: CatalogBootMode =
		hd?.boot_mode === "stitched" || hd?.boot_mode === "reset"
			? hd.boot_mode
			: resolvedBootMode;
	const isStitchedMode = effectiveBootMode === "stitched";
	const effectiveBootChanges = isStitchedMode
		? hd !== null
			? hd.boot_change_keys.length
			: Math.max(bootChanges, stitchedBootGapsObserved)
		: bootChanges;
	const bootHandoffsSeamless = isStitchedMode
		? (hd?.boot_handoff_seamless_keys?.length ?? 0)
		: undefined;
	const bootHandoffsGapped = isStitchedMode
		? (hd?.boot_handoff_gapped_keys?.length ?? stitchedBootGapsObserved)
		: undefined;
	const bootGapCanceledOrders = isStitchedMode
		? (hd?.boot_gap_canceled_orders ?? 0)
		: undefined;

	const warnings =
		isRewardsMaker || isMetarLock
			? []
			: armsInput.flatMap((a) =>
					replayWarnings(
						a.spec,
						a.config as MarketMakerConfig,
						a.overrides ?? {},
					),
				);
	if (!isStitchedMode && effectiveBootChanges > 0) {
		warnings.push(
			`catalog crossed ${effectiveBootChanges} boot boundary/boundaries: open orders were dropped on each Venue reset, fills inside the final sub-cycle before reset cannot be recovered, and finalBalance reflects only the final boot's Venue`,
		);
	} else if (isStitchedMode && (bootHandoffsGapped ?? 0) > 0) {
		warnings.push(
			`catalog stitched replay crossed ${bootHandoffsGapped} gapped/restart boot boundary/boundaries: ${bootGapCanceledOrders ?? 0} resting order(s) were canceled to release locked cash while keeping LONG positions and fill history`,
		);
	}
	if (tapeGaps > 0) {
		warnings.push(`catalog reported ${tapeGaps} recorder tape gap(s)`);
	}
	if (feedGapUnknownEvents > 0) {
		warnings.push(
			`encountered ${feedGapUnknownEvents} GET /orders 503 feed_gap_unknown response(s); best-effort cancels were attempted and placements skipped while gap-unknown`,
		);
	}
	if (readErrors > 0) {
		warnings.push(`catalog reported ${readErrors} read error(s)`);
	}
	if (arms.some((a) => a.historyTruncated)) {
		warnings.push(
			`at least one arm hit GET /history cap (${HISTORY_LIMIT_MAX}); oldest closed orders may have been truncated and open partial fills were supplemented from GET /orders without per-fill fee/rebate updates until close`,
		);
	}
	const gammaRefresh = meta.gammaRefresh;
	const hasGammaRefresh =
		gammaRefresh !== undefined &&
		gammaRefresh.attempted === true &&
		typeof gammaRefresh.ok === "boolean" &&
		typeof gammaRefresh.errors === "number" &&
		Number.isFinite(gammaRefresh.errors);
	if (hasGammaRefresh && !gammaRefresh.ok) {
		warnings.push(
			`catalog Gamma refresh failed with ${gammaRefresh.errors} error(s); settledMarkets may be undercounted`,
		);
	}

	const armResults: CatalogArmResult[] = arms.map((arm) => {
		const filled: ReplayFill[] = arm.fills.map((f) => {
			const hit60 =
				f.t + 60_000 <= lastNowMs
					? lastAtOrBefore(
							midsByToken.get(f.tokenId) as { t: number; m: number | null }[],
							f.t + 60_000,
						)
					: null;
			return {
				t: f.t,
				conditionId: f.conditionId,
				tokenId: f.tokenId,
				price: f.price,
				shares: f.shares,
				queueAheadAtPlacement: f.queueAheadAtPlacement,
				...(f.side ? { side: f.side } : {}),
				midAtDecision: f.midAtDecision ?? null,
				midAt60s: hit60 === null || hit60.m === null ? null : hit60.m,
				feePerShare: f.feePerShare ?? null,
				markoutCents: options.markoutsMs.map((h) => {
					if (f.t + h > lastNowMs) return null;
					const hit = lastAtOrBefore(
						midsByToken.get(f.tokenId) as { t: number; m: number | null }[],
						f.t + h,
					);
					return hit === null || hit.m === null
						? null
						: f.side === "SELL"
							? 100 * (f.price - hit.m)
							: 100 * (hit.m - f.price);
				}),
			};
		});

		const idx60 = options.markoutsMs.indexOf(60_000);
		const idx300 = options.markoutsMs.indexOf(300_000);
		const finiteMean = (
			vals: readonly (number | null | undefined)[],
		): number | null => {
			const nums = vals.filter(
				(x): x is number => x !== null && x !== undefined && Number.isFinite(x),
			);
			if (nums.length === 0) return null;
			return nums.reduce((a, b) => a + b, 0) / nums.length;
		};

		const unpricedMarkets: string[] = [];
		const marketResults: CatalogMarketResult[] = markets.map((m) => {
			const winnerKnown =
				m.winnerTokenId !== null &&
				(m.winnerTokenId === m.tokens[0].tokenId ||
					m.winnerTokenId === m.tokens[1].tokenId);
			let costUsdc = 0;
			let valueUsdc = 0;
			let feesUsdc = 0;
			let makerRebateUsdc = 0;
			let sellProceedsUsdc = 0;
			let realizedSellPnlUsdc = 0;
			let unpriced = false;
			const held: MarketResult["held"][number][] = [];
			for (const tok of m.tokens) {
				const h = arm.holdings.get(tok.tokenId);
				if (!h) continue;
				// Accumulate per-market fees/rebates and SELL proceeds/retired cost before the EPS share skip.
				feesUsdc += h.feesUsdc;
				makerRebateUsdc += h.rebateUsdc;
				// quant-proof-checklist #5: never net rebates into fill cost, pair cost, or settled PnL.
				costUsdc += h.feesUsdc;
				if (h.sellProceedsUsdc > 0 || h.retiredSellCostUsdc > 0) {
					costUsdc += h.retiredSellCostUsdc;
					valueUsdc += h.sellProceedsUsdc;
					sellProceedsUsdc += h.sellProceedsUsdc;
					realizedSellPnlUsdc += h.realizedSellPnlUsdc;
				}
				if (h.shares <= EPS) continue;
				const effectiveCost = h.costUsdc + h.feesUsdc;
				costUsdc += h.costUsdc;
				held.push({
					tokenId: tok.tokenId,
					outcome: tok.outcome,
					shares: h.shares,
					costUsdc: effectiveCost,
				});
				if (winnerKnown) {
					const payoff = tok.tokenId === m.winnerTokenId ? 1 : 0;
					valueUsdc += h.shares * payoff;
				} else {
					const lastMid = (
						midsByToken.get(tok.tokenId) as { m: number | null }[]
					)
						.filter((x) => x.m !== null)
						.pop()?.m;
					const mark = lastMid ?? lastBidByToken.get(tok.tokenId);
					if (mark === undefined || !Number.isFinite(mark)) {
						// UNKNOWN_NOT_ZERO: never fabricate a missing mark as 0.
						unpriced = true;
					} else {
						valueUsdc += h.shares * mark;
					}
				}
			}
			if (unpriced) {
				unpricedMarkets.push(m.conditionId);
			}
			const mktFills = filled.filter((f) => f.conditionId === m.conditionId);
			const markout60sMeanCents =
				idx60 >= 0
					? finiteMean(mktFills.map((f) => f.markoutCents[idx60]))
					: null;
			const markout300sMeanCents =
				idx300 >= 0
					? finiteMean(mktFills.map((f) => f.markoutCents[idx300]))
					: null;
			const sportNorm =
				typeof m.sport === "string" && m.sport.trim() !== ""
					? m.sport.trim().toLowerCase()
					: null;
			const typeNorm =
				typeof m.marketType === "string" && m.marketType.trim() !== ""
					? m.marketType.trim().toLowerCase()
					: null;
			const vol =
				typeof m.volumeUsd === "number" && Number.isFinite(m.volumeUsd)
					? m.volumeUsd
					: null;
			const liq =
				typeof m.liquidityUsd === "number" && Number.isFinite(m.liquidityUsd)
					? m.liquidityUsd
					: null;
			const mm = arm.mergesByMarket.get(m.conditionId);
			if (mm) {
				costUsdc += mm.costRetiredUsdc + mm.gasUsdc;
				valueUsdc += mm.proceedsUsdc;
			}
			return {
				conditionId: m.conditionId,
				eventSlug: m.eventSlug,
				slug: m.marketSlug || m.conditionId,
				sport: sportNorm,
				marketType: typeNorm,
				negRisk: Boolean(m.negRisk),
				volumeUsd: vol,
				liquidityUsd: liq,
				fills: mktFills.length,
				costUsdc,
				valueUsdc: unpriced ? Number.NaN : valueUsdc,
				netUsdc: unpriced ? Number.NaN : valueUsdc - costUsdc,
				settled: winnerKnown,
				winnerTokenId: winnerKnown ? m.winnerTokenId : null,
				feesUsdc,
				makerRebateUsdc,
				markout60sMeanCents,
				markout300sMeanCents,
				held,
				...(sellProceedsUsdc > 0 || realizedSellPnlUsdc !== 0
					? { sellProceedsUsdc, realizedSellPnlUsdc }
					: {}),
			};
		});

		const result: CatalogArmResult["result"] = {
			fills: filled,
			markets: marketResults,
			cycles,
			refusedByReason: arm.refusedByReason,
			postOnlyRejects: arm.postOnlyRejects,
			endMs: lastNowMs,
			plans: arm.plans,
			hedgeCapBound: arm.hedgeCapBound,
			hedgeLotsUnknown: arm.hedgeLotsUnknown,
		};

		// Group per-event nets using planner-replay-lib's eventNet().
		const byEvent = new Map<
			string,
			{ mrs: MarketResult[]; metas: CatalogReplayMarketMeta[] }
		>();
		for (let i = 0; i < markets.length; i++) {
			const metaM = markets[i] as CatalogReplayMarketMeta;
			const slug = metaM.eventSlug;
			const mr = marketResults[i] as MarketResult;
			const entry = byEvent.get(slug) ?? { mrs: [], metas: [] };
			entry.mrs.push(mr);
			entry.metas.push(metaM);
			byEvent.set(slug, entry);
		}
		const eventNets: EventNet[] = [...byEvent.entries()]
			.sort(([a], [b]) => cmpStr(a, b))
			.map(([eventSlug, entry]) => {
				const base = eventNet(eventSlug, { ...result, markets: entry.mrs });
				const allSettledWithEnd =
					entry.mrs.length > 0 &&
					entry.mrs.every(
						(mr, idx) =>
							mr.settled &&
							typeof entry.metas[idx]?.endedAtMs === "number" &&
							Number.isFinite(entry.metas[idx]?.endedAtMs),
					);
				const endedAtMs = allSettledWithEnd
					? Math.max(...entry.metas.map((m) => m.endedAtMs as number))
					: null;
				return { ...base, endedAtMs };
			});

		let rewardsFields: Partial<
			Pick<
				CatalogArmResult,
				| "modeledRewardsUsdc"
				| "modeledGrossRewardsUsdc"
				| "scoringMinutes"
				| "quotedMinutes"
				| "dailyGrossRewardsByUtcDay"
			>
		> = {};
		if (isRewardsMaker || armRewardsFlags[arms.indexOf(arm)] === true) {
			const finalized = finalizeDailyRewards(arm.dailyGrossRewardsByUtcDay);
			rewardsFields = {
				modeledRewardsUsdc: finalized.modeledRewardsUsdc,
				modeledGrossRewardsUsdc: finalized.modeledGrossRewardsUsdc,
				scoringMinutes: arm.scoringMinutes,
				quotedMinutes: arm.quotedMinutes,
				dailyGrossRewardsByUtcDay: { ...arm.dailyGrossRewardsByUtcDay },
			};
		}

		let simMergeFields: Partial<
			Pick<
				CatalogArmResult,
				| "simulatedMergesCount"
				| "simulatedMergedPairs"
				| "simulatedMergeCostRetiredUsdc"
				| "simulatedMergeGasUsdc"
				| "simulatedRecycledUsdc"
			>
		> = {};
		if (mergeSim) {
			let count = 0;
			let mergedPairs = 0;
			let proceedsUsdc = 0;
			let costRetiredUsdc = 0;
			let gasUsdc = 0;
			for (const mm of arm.mergesByMarket.values()) {
				count += mm.count;
				mergedPairs += mm.mergedPairs;
				proceedsUsdc += mm.proceedsUsdc;
				costRetiredUsdc += mm.costRetiredUsdc;
				gasUsdc += mm.gasUsdc;
			}
			simMergeFields = {
				simulatedMergesCount: count,
				simulatedMergedPairs: mergedPairs,
				simulatedMergeCostRetiredUsdc: costRetiredUsdc,
				simulatedMergeGasUsdc: gasUsdc,
				simulatedRecycledUsdc: proceedsUsdc - gasUsdc,
			};
		}

		const rewardsSelectorFields: Partial<
			Pick<CatalogArmResult, "rewardsSelector">
		> = arm.selectorState
			? (() => {
					const excludedByReason: Record<string, number> = {};
					for (const k of [...arm.selectorState.excludedByReason.keys()].sort(
						cmpStr,
					)) {
						if (FORBIDDEN_REASON_KEYS.has(k)) continue;
						excludedByReason[k] = arm.selectorState.excludedByReason.get(
							k,
						) as number;
					}
					return {
						rewardsSelector: {
							version: arm.selectorState.resolved.id,
							scoringSlotCapUsd: arm.selectorState.scoringSlotCapUsd,
							maxMarkets: arm.selectorState.maxMarkets,
							evaluations: arm.selectorState.evaluations,
							uniqueAdmittedMarkets: arm.selectorState.uniqueAdmitted.size,
							totalAdmittedMarketMinutes:
								arm.selectorState.totalAdmittedMarketMinutes,
							preselectFiltered: arm.selectorState.preselectFiltered,
							excludedByReason,
						},
					};
				})()
			: {};

		let armSellProceedsUsdc = 0;
		let armRealizedSellPnlUsdc = 0;
		for (const mr of marketResults) {
			armSellProceedsUsdc += mr.sellProceedsUsdc ?? 0;
			armRealizedSellPnlUsdc += mr.realizedSellPnlUsdc ?? 0;
		}
		const sellTakeFields: Partial<
			Pick<
				CatalogArmResult,
				| "sellProceedsUsdc"
				| "realizedSellPnlUsdc"
				| "sellFillsCount"
				| "sellsRefusedInsufficientInventory"
				| "sellOverfillAnomalies"
				| "takerFillsCount"
				| "takerFeesUsdc"
				| "takerFeePatchedCount"
				| "takesSkippedCancelRace"
				| "takesNoMatch"
				| "takesRefusedByReason"
				| "frameCancelsSent"
				| "frameCancelsRaced"
			>
		> = {
			...(armSellProceedsUsdc > 0
				? { sellProceedsUsdc: armSellProceedsUsdc }
				: {}),
			...(armRealizedSellPnlUsdc !== 0
				? { realizedSellPnlUsdc: armRealizedSellPnlUsdc }
				: {}),
			...(arm.sellFillsCount > 0 ? { sellFillsCount: arm.sellFillsCount } : {}),
			...(arm.sellsRefusedInsufficientInventory > 0
				? {
						sellsRefusedInsufficientInventory:
							arm.sellsRefusedInsufficientInventory,
					}
				: {}),
			...(arm.sellOverfillAnomalies > 0
				? { sellOverfillAnomalies: arm.sellOverfillAnomalies }
				: {}),
			...(arm.takerFillsCount > 0
				? { takerFillsCount: arm.takerFillsCount }
				: {}),
			...(arm.takerFeesUsdc > 0 ? { takerFeesUsdc: arm.takerFeesUsdc } : {}),
			...(arm.takerFeePatchedCount > 0
				? { takerFeePatchedCount: arm.takerFeePatchedCount }
				: {}),
			...(arm.takesSkippedCancelRace > 0
				? { takesSkippedCancelRace: arm.takesSkippedCancelRace }
				: {}),
			...(arm.takesNoMatch > 0 ? { takesNoMatch: arm.takesNoMatch } : {}),
			...(Object.keys(arm.takesRefusedByReason).length > 0
				? { takesRefusedByReason: { ...arm.takesRefusedByReason } }
				: {}),
			...(arm.frameCancelsSent > 0
				? { frameCancelsSent: arm.frameCancelsSent }
				: {}),
			...(arm.frameCancelsRaced > 0
				? { frameCancelsRaced: arm.frameCancelsRaced }
				: {}),
		};

		const metarSelectorFields: Partial<
			Pick<CatalogArmResult, "metarSelector">
		> = arm.metarSelectorState
			? (() => {
					const excludedByReason: Record<string, number> = {};
					for (const k of [
						...arm.metarSelectorState.excludedByReason.keys(),
					].sort(cmpStr)) {
						if (FORBIDDEN_REASON_KEYS.has(k)) continue;
						excludedByReason[k] = arm.metarSelectorState.excludedByReason.get(
							k,
						) as number;
					}
					return {
						metarSelector: {
							version: arm.metarSelectorState.resolved.id,
							maxMarkets: arm.metarSelectorState.maxMarkets,
							evaluations: arm.metarSelectorState.evaluations,
							uniqueAdmittedMarkets: arm.metarSelectorState.uniqueAdmitted.size,
							totalAdmittedMarketMinutes:
								arm.metarSelectorState.totalAdmittedMarketMinutes,
							excludedByReason,
						},
					};
				})()
			: {};

		return {
			accountId: arm.accountId,
			spec: arm.spec,
			hash: arm.hash,
			result,
			feesUsdc: arm.feesUsdc,
			makerRebateUsdc: arm.makerRebateUsdc,
			finalBalance: arm.finalBalance,
			unpricedMarkets,
			eventNets,
			...rewardsFields,
			...simMergeFields,
			...rewardsSelectorFields,
			...metarSelectorFields,
			...sellTakeFields,
		};
	});

	for (const ar of armResults) {
		if (ar.unpricedMarkets.length > 0) {
			warnings.push(
				`arm ${ar.spec} (${ar.accountId}) has ${ar.unpricedMarkets.length} held market(s) with no winnerTokenId and no observed book mark; netUsdc reported as NaN`,
			);
		}
		if ((ar.takerFeePatchedCount ?? 0) > 0) {
			warnings.push(
				`arm ${ar.spec} (${ar.accountId}) patched taker fees on ${ar.takerFeePatchedCount} FOK fill(s) where sidecar returned fees_usdc=0 with PIT takerFeeRate > 0`,
			);
		}
	}

	const freeBalanceRejects = placeRefusedByReason.insufficient_balance ?? 0;
	if (freeBalanceRejects > 0) {
		warnings.push(
			`catalog hit ${freeBalanceRejects} insufficient_balance (FREE_BALANCE) rejection(s); increase startingBalanceUsdc to avoid mid-boot cash exhaustion confounds`,
		);
	}

	options.onProfile?.({ ...prof });

	const withQuant = attachCatalogQuantMetrics(armResults);
	return {
		banner: REPLAY_CHOOSES_NEVER_JUDGES,
		startMs,
		endMs: lastNowMs,
		cycles,
		warnings,
		health: {
			bootChanges: effectiveBootChanges,
			tapeGaps,
			feedGapUnknownEvents,
			readErrors,
			instrumentUpdates,
			bookResets,
			stateLostEvents,
			accountFaults,
			placeRefused,
			freeBalanceRejects,
			...(isStitchedMode
				? {
						bootHandoffsSeamless,
						bootHandoffsGapped,
						bootGapCanceledOrders,
					}
				: {}),
			placeRefusedByReason,
			historyTruncated: arms.some((a) => a.historyTruncated),
			...(hasGammaRefresh
				? {
						gammaRefreshOk: gammaRefresh.ok,
						gammaRefreshErrors: Math.max(0, Math.trunc(gammaRefresh.errors)),
					}
				: {}),
		},
		...(healthDetails ? { healthDetails } : {}),
		shardStartingBalanceUsdc: options.startingBalanceUsdc,
		executionModel,
		cscvPbo: withQuant.cscvPbo,
		arms: withQuant.arms,
	};
}
