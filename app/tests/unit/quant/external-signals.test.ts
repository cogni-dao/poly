// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	type CatalogReplayMarketMeta,
	type CatalogReplayMeta,
	DEFAULT_CATALOG_REPLAY_OPTIONS,
	runCatalogReplay,
} from "../../../../scripts/quant/catalog-replay-lib";
import {
	AWC_METAR_STREAM_KEY,
	BINANCE_SPOT_STREAM_KEY,
	type BinanceKlineTuple,
	createCryptoFairTimeline,
	createExternalSignalCursor,
	createKalshiOrderbookTimeline,
	createMetarObsTimeline,
	createMetarWeatherTimeline,
	DERIBIT_OPTIONS_STREAM_KEY,
	KALSHI_LIVENESS_ENTITY_KEY,
	KALSHI_ORDERBOOK_STREAM_KEY,
} from "../../../../scripts/quant/external-signals";
import { resolveRewardsMakerReplayConfig } from "../../../../scripts/quant/replay-config";
import {
	BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID,
	BINANCE_DERIBIT_SOURCE_ID,
	computeCryptoDigitalProb,
	interpolateDeribitSurfaceIv,
	parseCryptoDigitalMarket,
} from "../../../src/adapters/server/market-data/crypto-digital-market-parser";
import { parseWeatherMarketSpec } from "../../../src/adapters/server/market-data/metar-weather-parser";
import { BacktestSummarySchema } from "../../../src/features/backtest/contract";
import { createCryptoRvSviEnsembleEvaluator } from "../../../src/features/fair-value/crypto-distribution-model";

const COND_ID = `0x${"a".repeat(64)}`;
const YES_TOK = "1001";
const NO_TOK = "1002";

const WEATHER_SPEC_ARGS = {
	resolutionSource:
		"https://aviationweather.gov/api/data/metar?ids=KLGA&date=2026-12-27T08:00:00Z",
	groupItemTitle: "40-41°F",
	question: "Will the highest temperature in New York City be between 40-41°F?",
};

describe("external-signals PIT cursor and METAR weather timeline", () => {
	it("enforces strict atMs <= nowMs with zero look-ahead", () => {
		const cursor = createExternalSignalCursor([
			{ atMs: 1_000, obsTimeMs: 900, payload: { n: 1 } },
			{ atMs: 2_000, obsTimeMs: 1_900, payload: { n: 2 } },
			{ atMs: 3_000, obsTimeMs: 2_900, payload: { n: 3 } },
		]);
		expect(cursor.seenAt(999)).toEqual([]);
		expect(cursor.latestObservedAtMs()).toBeNull();
		expect(cursor.seenAt(1_000).map((e) => e.payload.n)).toEqual([1]);
		expect(cursor.drainUntil(2_500).map((e) => e.payload.n)).toEqual([2]);
		expect(cursor.latestObservedAtMs()).toBe(2_000);
		expect(cursor.drainUntil(5_000).map((e) => e.payload.n)).toEqual([3]);
	});

	it("excludes SPECI, converts obsTimeMs to seconds, parses RMK T-group, and keeps high monotonic", () => {
		const spec = parseWeatherMarketSpec(WEATHER_SPEC_ARGS);
		expect(spec).not.toBeNull();
		if (!spec) return;

		const obs1Ms = Date.parse("2026-12-26T16:51:00Z");
		const obs2Ms = Date.parse("2026-12-26T17:51:00Z");
		const obs3Ms = Date.parse("2026-12-26T18:51:00Z");

		const timeline = createMetarWeatherTimeline({
			[AWC_METAR_STREAM_KEY]: {
				KLGA: [
					// SPECI hot spike must be ignored.
					{
						atMs: obs1Ms + 60_000,
						obsTimeMs: obs1Ms,
						payload: {
							icao_id: "KLGA",
							metar_type: "SPECI",
							temp_c: 10.0,
							raw_ob: "SPECI KLGA 261651Z 10/00",
						},
					},
					// Routine 4.4°C (~40°F) -> below/inside 40-41°F bracket.
					{
						atMs: obs1Ms + 120_000,
						obsTimeMs: obs1Ms,
						payload: {
							icao_id: "KLGA",
							metar_type: "METAR",
							temp_c: 4.4,
							raw_ob: "KLGA 261651Z 04/00 RMK AO2 T00440000",
						},
					},
					// Routine 6.1°C (~43°F) -> eliminates 40-41°F bracket once arrived.
					{
						atMs: obs2Ms + 120_000,
						obsTimeMs: obs2Ms,
						payload: {
							icao_id: "KLGA",
							metar_type: "METAR",
							temp_c: 6.1,
							raw_ob: "KLGA 261751Z 06/00 RMK AO2 T00610000",
						},
					},
					// Later cooler corrected report at same obs2Ms must not lower cached monotonic high.
					{
						atMs: obs3Ms + 120_000,
						obsTimeMs: obs2Ms,
						payload: {
							icao_id: "KLGA",
							metar_type: "METAR",
							temp_c: 3.0,
							raw_ob: "KLGA 261751Z 03/00 RMK AO2 T00300000",
						},
					},
				],
			},
		});

		expect(timeline.hasEvents).toBe(true);
		// SPECI spike ignored; single isolated routine report waits for adjacent confirmation (glitch filter).
		expect(timeline.at(spec, obs1Ms + 60_000)).toBeNull();
		expect(timeline.at(spec, obs1Ms + 120_000)).toBeNull();
		// Second routine report confirms obs1 (4.4°C -> 40°F) and advances high to obs2 (6.1°C -> 43°F).
		expect(timeline.at(spec, obs2Ms + 119_999)).toBeNull();
		expect(timeline.at(spec, obs2Ms + 120_000)).toEqual({
			unit: "F",
			bracketMaxInclusive: 41,
			observedHigh: 43,
			observedAtMs: obs2Ms + 120_000,
		});
		// Later cooler corrected report at obs2Ms cannot lower cached monotonic high.
		expect(timeline.at(spec, obs3Ms + 120_000)?.observedHigh).toBe(43);
	});

	it("wires weather_floor_eliminated cancel shield inside runCatalogReplay", async () => {
		const startMs = Date.parse("2026-12-26T16:50:00Z");
		const metarAtMs = startMs + 5_000;
		const endMs = startMs + 10_000;
		const market: CatalogReplayMarketMeta = {
			conditionId: COND_ID,
			eventSlug: "highest-temperature-in-nyc-on-december-26-2026",
			marketSlug: "nyc-40-41f",
			question: WEATHER_SPEC_ARGS.question,
			groupItemTitle: WEATHER_SPEC_ARGS.groupItemTitle,
			resolutionSource: WEATHER_SPEC_ARGS.resolutionSource,
			gameStartTime: null,
			endDateIso: "2026-12-27T08:00:00Z",
			tickSize: 0.01,
			minOrderShares: 5,
			minOrderUsdc: 1,
			winnerTokenId: null,
			tokens: [
				{ tokenId: YES_TOK, outcome: "Yes", tapeOutcome: "Yes" },
				{ tokenId: NO_TOK, outcome: "No", tapeOutcome: "No" },
			],
			acceptingOrders: true,
			closed: false,
			rewardsParamSource: "marker",
			rewardsDailyRateUsd: 25,
			rewardsMaxSpreadCents: 4,
			rewardsMinSizeShares: 5,
			rewardsParamChanges: [
				{
					atMs: startMs,
					dailyRateUsd: 25,
					maxSpreadCents: 4,
					minSizeShares: 5,
					acceptingOrders: true,
					closed: false,
					takerFeeRate: null,
				},
			],
		};
		const meta: CatalogReplayMeta = {
			startMs,
			endMs,
			externalSignals: {
				[AWC_METAR_STREAM_KEY]: {
					KLGA: [
						{
							atMs: metarAtMs - 1_000,
							obsTimeMs: metarAtMs - 120_000,
							payload: {
								icao_id: "KLGA",
								metar_type: "METAR",
								temp_c: 5.5,
								raw_ob: "KLGA 261648Z 06/00 RMK AO2 T00550000",
							},
						},
						{
							atMs: metarAtMs,
							obsTimeMs: metarAtMs - 60_000,
							payload: {
								icao_id: "KLGA",
								metar_type: "METAR",
								temp_c: 6.1,
								raw_ob: "KLGA 261649Z 06/00 RMK AO2 T00610000",
							},
						},
					],
				},
			},
			markets: [market],
		};

		let currentMs = startMs;
		const placed: string[] = [];
		const fakeClient = {
			async state() {
				return {
					now_ns: String(BigInt(startMs) * 1_000_000n),
					boot_id: "test-boot",
					subscribed: [],
					books: {},
				};
			},
			async advance(untilMs: number) {
				currentMs = untilMs;
				return {
					now_ns: String(BigInt(untilMs) * 1_000_000n),
					boot_id: "test-boot",
					subscribed: [
						`${COND_ID}-${YES_TOK}.POLYMARKET`,
						`${COND_ID}-${NO_TOK}.POLYMARKET`,
					],
					books: {
						[`${COND_ID}-${YES_TOK}.POLYMARKET`]: {
							bid: 0.48,
							ask: 0.52,
							bid_size: 100,
							ask_size: 100,
							bid_depth_2c: 100,
							epoch: 1,
							l2_bids: [{ price: 0.48, size: 100 }],
							l2_asks: [{ price: 0.52, size: 100 }],
						},
						[`${COND_ID}-${NO_TOK}.POLYMARKET`]: {
							bid: 0.48,
							ask: 0.52,
							bid_size: 100,
							ask_size: 100,
							bid_depth_2c: 100,
							epoch: 1,
						},
					},
					exhausted: untilMs >= endMs,
					tape_gaps: 0,
					instrument_updates: 0,
					book_resets: 0,
					read_errors: 0,
				};
			},
			async orders() {
				return [];
			},
			async history() {
				return [];
			},
			async balance() {
				return { cash: 1000, free: 1000, locked: 0, starting_balance: 1000 };
			},
			async cancel() {
				return;
			},
			async placeMaker(req: { tokenId: string }) {
				placed.push(req.tokenId);
				return {
					orderId: `ord-${placed.length}`,
					status: "open",
					limitPrice: 0.49,
					shares: 25,
					sizeUsdc: 12.25,
					placedAtMs: currentMs,
					bootId: "test-boot",
					accountId: "arm-0",
					conditionId: COND_ID,
					tokenId: req.tokenId,
				};
			},
		};

		const armCfg = resolveRewardsMakerReplayConfig("DEFAULT");
		const unusedPlanner = {
			name: "unused",
			plan() {
				throw new Error("sports planner should not be called");
			},
		};
		const report = await runCatalogReplay(
			fakeClient as never,
			meta,
			[{ spec: "DEFAULT", hash: armCfg.hash, config: armCfg.config }],
			unusedPlanner as never,
			{
				...DEFAULT_CATALOG_REPLAY_OPTIONS,
				algorithmId: "poly.rewards-maker",
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				startMs,
				endMs,
				latencyMs: 0,
			},
		);

		const arm = report.arms[0];
		expect(arm).toBeDefined();
		expect(
			arm?.result.refusedByReason.weather_floor_eliminated,
		).toBeGreaterThan(0);
	});

	it("validates externalSignalCounts and rejects forbidden prototype keys", () => {
		const base = {
			runId: "11111111-1111-4111-8111-111111111111",
			status: "done" as const,
			commitSha: "a".repeat(40),
			envPrefix: "preview/",
			bootId: "boot1",
			sinceHours: 0,
			config: "DEFAULT",
			versus: "",
			heapMb: 2048,
			waveMb: 768,
			waves: 1,
			maxWaveBytes: 0,
			convertPeakKb: null,
			replayPeakKb: null,
			parityPeakKb: null,
			parityExit: 0,
			parityStatus: "skipped_requested" as const,
			parityCacheHits: 0,
			parityBootsChecked: 0,
			captureCacheHits: 0,
			captureCacheMisses: 0,
			captureCacheBytes: 0,
			patchSha256: null,
			patchedFiles: [],
			parity: null,
			tapeBytes: 0,
			tapeObjects: 0,
			roots: [],
			plannerSummary: [],
			durationSeconds: 10,
			startedAt: "2026-12-27T00:00:00Z",
			finishedAt: "2026-12-27T00:00:10Z",
		};
		expect(
			BacktestSummarySchema.safeParse({
				...base,
				externalSignalCounts: {
					"awc_metar:metar_obs": 12,
					"kalshi_orderbook:orderbook_delta": 5,
				},
			}).success,
		).toBe(true);

		const cursor = createExternalSignalCursor([
			{
				atMs: 1_200,
				obsTimeMs: 1_100,
				payload: { best_bid: 0.45, best_ask: 0.47, micro_price: 0.465 },
			},
			{
				atMs: 1_500,
				obsTimeMs: 1_450,
				payload: { best_bid: 0.46, best_ask: 0.48, micro_price: 0.472 },
			},
		]);
		expect(cursor.seenAt(1_199)).toEqual([]);
		expect(cursor.seenAt(1_200).map((e) => e.payload.micro_price)).toEqual([
			0.465,
		]);
		expect(cursor.drainUntil(1_500).map((e) => e.payload.micro_price)).toEqual([
			0.472,
		]);

		const evil = JSON.parse(
			'{"__proto__": 1, "awc_metar:metar_obs": 2}',
		) as Record<string, number>;
		expect(
			BacktestSummarySchema.safeParse({
				...base,
				externalSignalCounts: evil,
			}).success,
		).toBe(false);
	});
});

describe("external-signals Kalshi orderbook timeline", () => {
	const MIXED_COND = `0x${"AbCdEf01".repeat(8)}`;
	const LOWER_COND = MIXED_COND.toLowerCase();

	it("enforces strict atMs <= nowMs cursor monotonicity and case-insensitive conditionId lookup", () => {
		const timeline = createKalshiOrderbookTimeline({
			[KALSHI_ORDERBOOK_STREAM_KEY]: {
				[MIXED_COND]: [
					{
						atMs: 1_200,
						obsTimeMs: 1_100,
						payload: {
							kalshi_ticker: "KXNFLGAME-26DEC28CHIBUF-CHI",
							sport: "nfl",
							market_type: "moneyline",
							inverted: false,
							best_bid: 0.45,
							best_ask: 0.47,
							best_bid_size: 120,
							best_ask_size: 80,
							mid: 0.46,
							micro_price: 0.465,
							spread_cents: 2,
							seq: 1,
						},
					},
					{
						atMs: 1_500,
						obsTimeMs: 1_450,
						payload: {
							best_bid: 0.46,
							best_ask: 0.48,
							micro_price: 0.472,
							seq: 2,
						},
					},
				],
			},
		});

		expect(timeline.streamKey).toBe(KALSHI_ORDERBOOK_STREAM_KEY);
		expect(timeline.hasEvents).toBe(true);
		expect(timeline.at(LOWER_COND, 1_199)).toBeNull();
		expect(timeline.at(`  ${MIXED_COND}  `, 1_200)).toEqual({
			pStar: 0.465,
			sigmaModel: null,
			observedAtMs: 1_100,
			receivedAtMs: 1_200,
			sourceId: KALSHI_ORDERBOOK_STREAM_KEY,
			kalshiTicker: "KXNFLGAME-26DEC28CHIBUF-CHI",
			sport: "nfl",
			marketType: "moneyline",
			inverted: false,
			bestBid: 0.45,
			bestAsk: 0.47,
			bestBidSize: 120,
			bestAskSize: 80,
			mid: 0.46,
			spreadCents: 2,
			seq: 1,
		});
		expect(timeline.at(LOWER_COND, 1_499)?.pStar).toBe(0.465);
		expect(timeline.at(LOWER_COND, 1_500)?.pStar).toBe(0.472);
		expect(timeline.at("0x0000", 5_000)).toBeNull();
	});

	it("never double-inverts polarity when inverted is true", () => {
		const timeline = createKalshiOrderbookTimeline({
			[KALSHI_ORDERBOOK_STREAM_KEY]: {
				"0xfalse": [
					{
						atMs: 1_000,
						obsTimeMs: 950,
						payload: {
							inverted: false,
							best_bid: 0.45,
							best_ask: 0.48,
							mid: 0.465,
							micro_price: 0.465,
						},
					},
				],
				"0xtrue": [
					{
						atMs: 1_000,
						obsTimeMs: 950,
						payload: {
							// kalshi_orderbook.py:966,1693 already flipped prices to tokens[0] polarity.
							inverted: true,
							best_bid: 0.52,
							best_ask: 0.55,
							mid: 0.535,
							micro_price: 0.535,
						},
					},
				],
			},
		});

		const nonInverted = timeline.at("0xfalse", 1_000);
		expect(nonInverted?.pStar).toBe(0.465);
		expect(nonInverted?.inverted).toBe(false);
		expect(nonInverted?.bestBid).toBe(0.45);
		expect(nonInverted?.bestAsk).toBe(0.48);

		const inverted = timeline.at("0xtrue", 1_000);
		expect(inverted?.pStar).toBe(0.535);
		expect(inverted?.inverted).toBe(true);
		expect(inverted?.bestBid).toBe(0.52);
		expect(inverted?.bestAsk).toBe(0.55);
		expect(inverted?.mid).toBe(0.535);
	});

	it("rejects out-of-bounds/crossed/negative-size corrupt frames without overwriting lastValid or observedAtMs", () => {
		const badFrames = [
			{ micro_price: Number.NaN },
			{ micro_price: Number.POSITIVE_INFINITY },
			{ micro_price: 0 },
			{ micro_price: 1 },
			{ micro_price: 0.00005 },
			{ micro_price: 0.99995 },
			{ micro_price: 0.5, best_bid: 0.55, best_ask: 0.55 },
			{ micro_price: 0.5, best_bid: 0.6, best_ask: 0.5 },
			{ micro_price: 0.5, best_bid: 0.4, best_ask: 0.6, best_bid_size: -1 },
			{ micro_price: 0.5, best_bid: 0.4, best_ask: 0.6, best_ask_size: -0.01 },
		];
		const timeline = createKalshiOrderbookTimeline({
			[KALSHI_ORDERBOOK_STREAM_KEY]: {
				[LOWER_COND]: [
					{
						atMs: 1_000,
						obsTimeMs: 900,
						payload: {
							best_bid: 0.49,
							best_ask: 0.51,
							best_bid_size: 10,
							best_ask_size: 12,
							micro_price: 0.502,
						},
					},
					...badFrames.map((payload, idx) => ({
						atMs: 2_000 + idx * 100,
						obsTimeMs: 1_950 + idx * 100,
						payload,
					})),
				],
			},
		});

		const initial = timeline.at(LOWER_COND, 1_000);
		expect(initial?.pStar).toBe(0.502);
		expect(initial?.observedAtMs).toBe(900);

		const afterBad = timeline.at(LOWER_COND, 5_000);
		expect(afterBad).toEqual(initial);
		expect(afterBad?.observedAtMs).toBe(900);
		expect(afterBad?.receivedAtMs).toBe(1_000);
	});

	it("clamps obsTimeMs > atMs, falls back on null obsTimeMs, and leaves sigmaModel null", () => {
		const timeline = createKalshiOrderbookTimeline({
			[KALSHI_ORDERBOOK_STREAM_KEY]: {
				[LOWER_COND]: [
					{
						atMs: 1_000,
						obsTimeMs: 850,
						payload: { micro_price: 0.45 },
					},
					{
						atMs: 2_000,
						obsTimeMs: 2_500,
						payload: { micro_price: 0.48 },
					},
					{
						atMs: 3_000,
						obsTimeMs: null,
						payload: { micro_price: 0.51 },
					},
				],
			},
		});

		const s1 = timeline.at(LOWER_COND, 1_000);
		expect(s1?.observedAtMs).toBe(850);
		expect(s1?.receivedAtMs).toBe(1_000);
		expect(s1?.sigmaModel).toBeNull();

		const s2 = timeline.at(LOWER_COND, 2_000);
		expect(s2?.observedAtMs).toBe(2_000);
		expect(s2?.receivedAtMs).toBe(2_000);
		expect(s2?.sigmaModel).toBeNull();

		const s3 = timeline.at(LOWER_COND, 3_000);
		expect(s3?.observedAtMs).toBe(3_000);
		expect(s3?.receivedAtMs).toBe(3_000);
		expect(s3?.sigmaModel).toBeNull();
	});

	it("consumes __ws_liveness__ 2s heartbeats strictly on matching session and active_cids without fabricating or hiding gaps", () => {
		const OTHER_COND = `0x${"22".repeat(32)}`;
		const timeline = createKalshiOrderbookTimeline({
			[KALSHI_ORDERBOOK_STREAM_KEY]: {
				[KALSHI_LIVENESS_ENTITY_KEY]: [
					// Heartbeat before any snapshot must NEVER fabricate a sample.
					{
						atMs: 500,
						obsTimeMs: null,
						payload: {
							event: "heartbeat",
							epoch: 1,
							ws_ms: 100,
							sid: 7,
							active_cids: [LOWER_COND],
						},
					},
					// Matching 2s quiet-book heartbeat refreshes observedAtMs only.
					{
						atMs: 3_000,
						obsTimeMs: null,
						payload: {
							event: "heartbeat",
							epoch: 1,
							ws_ms: 100,
							sid: 7,
							active_cids: [MIXED_COND],
						},
					},
					// Mismatched epoch/sid/ws_ms must freeze observedAtMs.
					{
						atMs: 5_000,
						obsTimeMs: null,
						payload: {
							event: "heartbeat",
							epoch: 2,
							ws_ms: 100,
							sid: 7,
							active_cids: [LOWER_COND],
						},
					},
					{
						atMs: 5_500,
						obsTimeMs: null,
						payload: {
							event: "heartbeat",
							epoch: 1,
							ws_ms: 100,
							sid: 8,
							active_cids: [LOWER_COND],
						},
					},
					// Matching session missing this condition_id invalidates to null (UNKNOWN_REFUSES).
					{
						atMs: 6_000,
						obsTimeMs: null,
						payload: {
							event: "heartbeat",
							epoch: 1,
							ws_ms: 100,
							sid: 7,
							active_cids: [OTHER_COND],
						},
					},
					// Resync invalidates immediately and is surfaced by nextEventAtMs.
					{
						atMs: 8_000,
						obsTimeMs: null,
						payload: {
							event: "resync",
							reason: "seq_gap",
							epoch: 1,
							ws_ms: 100,
							sid: 7,
						},
					},
				],
				[LOWER_COND]: [
					{
						atMs: 1_000,
						obsTimeMs: 950,
						payload: {
							event: "snapshot",
							epoch: 1,
							ws_ms: 100,
							sid: 7,
							micro_price: 0.465,
							seq: 1,
						},
					},
					{
						atMs: 7_000,
						obsTimeMs: 6_950,
						payload: {
							event: "snapshot",
							epoch: 1,
							ws_ms: 100,
							sid: 7,
							micro_price: 0.48,
							seq: 10,
						},
					},
				],
			},
		});

		expect(timeline.hasEvents).toBe(true);
		expect(timeline.at(LOWER_COND, 600)).toBeNull();
		// nextEventAtMs returns next book snapshot (1_000), skipping quiet heartbeat (3_000).
		expect(timeline.nextEventAtMs(LOWER_COND)).toBe(1_000);

		const snap = timeline.at(LOWER_COND, 1_000);
		expect(snap?.pStar).toBe(0.465);
		expect(snap?.observedAtMs).toBe(950);
		expect(snap?.receivedAtMs).toBe(1_000);
		// Quiet heartbeat at 3_000 is skipped by nextEventAtMs (jumps to next book event 7_000).
		expect(timeline.nextEventAtMs(LOWER_COND)).toBe(7_000);

		const refreshed = timeline.at(LOWER_COND, 3_000);
		expect(refreshed?.pStar).toBe(0.465);
		expect(refreshed?.receivedAtMs).toBe(1_000);
		expect(refreshed?.observedAtMs).toBe(3_000);

		// Epoch & sid mismatches freeze observedAtMs at 3_000.
		expect(timeline.at(LOWER_COND, 5_600)?.observedAtMs).toBe(3_000);

		// Market omitted from active_cids on matching session clears to null.
		expect(timeline.at(LOWER_COND, 6_000)).toBeNull();

		// Fresh snapshot restores; nextEventAtMs surfaces resync at 8_000.
		expect(timeline.at(LOWER_COND, 7_000)?.pStar).toBe(0.48);
		expect(timeline.nextEventAtMs(LOWER_COND)).toBe(8_000);
		expect(timeline.at(LOWER_COND, 8_000)).toBeNull();
	});

	it("handles same-ms tie-breaks, book_invalid, per-market heartbeats, and liveness-only streams", () => {
		const livenessOnly = createKalshiOrderbookTimeline({
			[KALSHI_ORDERBOOK_STREAM_KEY]: {
				[KALSHI_LIVENESS_ENTITY_KEY]: [
					{
						atMs: 1_000,
						obsTimeMs: null,
						payload: {
							event: "heartbeat",
							epoch: 1,
							ws_ms: 100,
							sid: 1,
							active_cids: [LOWER_COND],
						},
					},
				],
			},
		});
		expect(livenessOnly.hasEvents).toBe(false);
		expect(livenessOnly.at(LOWER_COND, 2_000)).toBeNull();

		const timeline = createKalshiOrderbookTimeline({
			[KALSHI_ORDERBOOK_STREAM_KEY]: {
				[KALSHI_LIVENESS_ENTITY_KEY]: [
					// Same-ms resync for session 1 MUST invalidate session-1 snapshot at 1_000.
					{
						atMs: 1_000,
						obsTimeMs: null,
						payload: {
							event: "resync",
							reason: "seq_gap",
							epoch: 1,
							ws_ms: 100,
							sid: 1,
						},
					},
					// Same-ms resync for session 1 MUST run BEFORE new session-2 snapshot at 2_000.
					{
						atMs: 2_000,
						obsTimeMs: null,
						payload: {
							event: "resync",
							reason: "disconnect",
							epoch: 1,
							ws_ms: 100,
							sid: 1,
						},
					},
					// Same-ms heartbeat for session 2 runs BEFORE book_invalid at 5_000 (fail closed).
					{
						atMs: 5_000,
						obsTimeMs: null,
						payload: {
							event: "heartbeat",
							epoch: 2,
							ws_ms: 150,
							sid: 2,
							active_cids: [LOWER_COND],
						},
					},
				],
				[LOWER_COND]: [
					{
						atMs: 1_000,
						obsTimeMs: 990,
						payload: {
							event: "snapshot",
							epoch: 1,
							ws_ms: 100,
							sid: 1,
							micro_price: 0.45,
						},
					},
					{
						atMs: 2_000,
						obsTimeMs: 1_990,
						payload: {
							event: "snapshot",
							epoch: 2,
							ws_ms: 150,
							sid: 2,
							micro_price: 0.55,
						},
					},
					// Per-market heartbeat accepts legacy connection_epoch/ws_opened_ms aliases on matching session.
					{
						atMs: 4_000,
						obsTimeMs: null,
						payload: {
							event: "heartbeat",
							connection_epoch: 2,
							ws_opened_ms: 150,
							sid: 2,
						},
					},
					{
						atMs: 5_000,
						obsTimeMs: null,
						payload: {
							event: "book_invalid",
							epoch: 2,
							ws_ms: 150,
							sid: 2,
						},
					},
				],
			},
		});

		expect(timeline.at(LOWER_COND, 1_000)).toBeNull();
		expect(timeline.at(LOWER_COND, 2_000)?.pStar).toBe(0.55);
		expect(timeline.at(LOWER_COND, 4_000)?.observedAtMs).toBe(4_000);
		expect(timeline.at(LOWER_COND, 5_000)).toBeNull();
	});
});

describe("external-signals raw PIT METAR obs timeline (task.1791071430)", () => {
	const dayStart = Date.parse("2026-12-26T05:00:00Z");
	const dayEnd = Date.parse("2026-12-27T05:00:00Z");

	it("enforces atMs/obsAtMs <= nowMs, preserves SPECI, dedupes routine to lowest temp, and drops null obsTimeMs", () => {
		const obs1 = Date.parse("2026-12-26T16:51:00Z");
		const obs2 = Date.parse("2026-12-26T17:51:00Z");
		const speciObs = Date.parse("2026-12-26T17:55:00Z");
		const timeline = createMetarObsTimeline({
			[AWC_METAR_STREAM_KEY]: {
				klga: [
					{
						atMs: obs1 + 30_000,
						obsTimeMs: null,
						payload: {
							icao_id: "KLGA",
							temp_c: 9.0,
							raw_ob: "KLGA 261651Z 09/00",
						},
					},
					{
						atMs: obs1 + 60_000,
						obsTimeMs: dayStart - 60_000,
						payload: {
							icao_id: "KLGA",
							temp_c: 15.0,
							raw_ob: "KLGA 260459Z 15/00 RMK T01500000",
						},
					},
					{
						atMs: obs1 + 60_000,
						obsTimeMs: obs1,
						payload: {
							icao_id: "KLGA",
							temp_c: 6.0,
							raw_ob: "KLGA 261651Z 06/00 RMK T00600000",
						},
					},
					{
						atMs: obs1 + 120_000,
						obsTimeMs: obs1,
						payload: {
							icao_id: "KLGA",
							temp_c: 5.5,
							raw_ob: "KLGA 261651Z 05/00 RMK T00550000",
						},
					},
					{
						atMs: obs2 + 30_000,
						obsTimeMs: obs2,
						payload: {
							icao_id: "KLGA",
							temp_c: 7.0,
							raw_ob: "KLGA 261751Z 07/00 RMK T00700000",
						},
					},
					{
						atMs: speciObs + 10_000,
						obsTimeMs: speciObs,
						payload: {
							icao_id: "KLGA",
							metar_type: "SPECI",
							temp_c: 12.0,
							raw_ob: "SPECI KLGA 261755Z 12/00 RMK T01200000",
						},
					},
				],
			},
		});

		expect(timeline.hasEvents).toBe(true);
		expect(
			timeline.snapshotAt("KLGA", dayStart, dayEnd, obs1 + 59_999),
		).toEqual({
			metarObs: [],
			metarReceiptAtMs: null,
		});
		expect(
			timeline.snapshotAt("KLGA", dayStart, dayEnd, obs1 + 60_000),
		).toEqual({
			metarObs: [{ obsAtMs: obs1, tempC: 6, isSpeci: false }],
			metarReceiptAtMs: obs1 + 60_000,
		});
		const afterSpeci = timeline.snapshotAt(
			"KLGA",
			dayStart,
			dayEnd,
			speciObs + 10_000,
		);
		expect(afterSpeci.metarReceiptAtMs).toBe(speciObs + 10_000);
		expect(afterSpeci.metarObs).toEqual([
			{ obsAtMs: obs1, tempC: 5.5, isSpeci: false },
			{ obsAtMs: obs2, tempC: 7, isSpeci: false },
			{ obsAtMs: speciObs, tempC: 12, isSpeci: true },
		]);
		expect(
			timeline.snapshotAt("ZZZZ", dayStart, dayEnd, speciObs + 10_000),
		).toEqual({
			metarObs: [],
			metarReceiptAtMs: null,
		});
	});

	it("tags untagged off-cadence records as SPECI on fixed-cadence stations while preserving MMMX jitter", () => {
		const fixedEvents = [];
		for (let h = 0; h < 6; h += 1) {
			const t20 = dayStart + h * 3_600_000 + 20 * 60_000;
			const t50 = dayStart + h * 3_600_000 + 50 * 60_000;
			fixedEvents.push(
				{
					atMs: t20 + 5_000,
					obsTimeMs: t20,
					payload: {
						icao_id: "LTFM",
						metar_type: "METAR",
						raw_ob: "LTFM 260020Z 10/05",
					},
				},
				{
					atMs: t50 + 5_000,
					obsTimeMs: t50,
					payload: {
						icao_id: "LTFM",
						metar_type: "METAR",
						raw_ob: "LTFM 260050Z 11/05",
					},
				},
			);
		}
		const offCad = dayStart + 2 * 3_600_000 + 37 * 60_000;
		fixedEvents.push({
			atMs: offCad + 5_000,
			obsTimeMs: offCad,
			payload: {
				icao_id: "LTFM",
				metar_type: "METAR",
				raw_ob: "LTFM 260237Z 19/05",
			},
		});

		const mmmxMins = [45, 40, 42, 43, 41, 44, 50, 48, 46, 47, 49, 51];
		const mmmxEvents = mmmxMins.map((m, i) => {
			const t = dayStart + i * 3_600_000 + m * 60_000;
			return {
				atMs: t + 5_000,
				obsTimeMs: t,
				payload: {
					icao_id: "MMMX",
					metar_type: "METAR",
					raw_ob: `MMMX 2600${m}Z ${m === 48 ? 24 : 20}/05`,
				},
			};
		});

		const tl = createMetarObsTimeline({
			[AWC_METAR_STREAM_KEY]: { LTFM: fixedEvents, MMMX: mmmxEvents },
		});
		const ltfm = tl.snapshotAt("LTFM", dayStart, dayEnd, dayEnd);
		const offItem = ltfm.metarObs.find((o) => o.obsAtMs === offCad);
		expect(offItem?.isSpeci).toBe(true);
		expect(ltfm.metarObs.filter((o) => !o.isSpeci)).toHaveLength(12);

		const mmmx = tl.snapshotAt("MMMX", dayStart, dayEnd, dayEnd);
		expect(mmmx.metarObs).toHaveLength(12);
		expect(mmmx.metarObs.every((o) => !o.isSpeci)).toBe(true);
	});

	it("bounds >96 observations while retaining observedHigh, confirmation obs, tail, and latest SPECI", () => {
		const events = [];
		const base = dayStart;
		for (let i = 0; i < 110; i += 1) {
			const t = base + i * 60_000;
			const temp = i === 10 ? 22 : i === 11 ? 21 : 10;
			events.push({
				atMs: t + 1_000,
				obsTimeMs: t,
				payload: { icao_id: "KLGA", metar_type: "METAR", temp_c: temp },
			});
		}
		const latestSpeciMs = base + 111 * 60_000;
		events.push({
			atMs: latestSpeciMs + 1_000,
			obsTimeMs: latestSpeciMs,
			payload: { icao_id: "KLGA", metar_type: "SPECI", temp_c: 11 },
		});
		const tl = createMetarObsTimeline({
			[AWC_METAR_STREAM_KEY]: { KLGA: events },
		});
		const snap = tl.snapshotAt("KLGA", dayStart, dayEnd, latestSpeciMs + 1_000);
		expect(snap.metarObs).toHaveLength(96);
		expect(
			snap.metarObs.some(
				(o) => o.obsAtMs === base + 10 * 60_000 && o.tempC === 22,
			),
		).toBe(true);
		expect(
			snap.metarObs.some(
				(o) => o.obsAtMs === base + 11 * 60_000 && o.tempC === 21,
			),
		).toBe(true);
		expect(snap.metarObs[snap.metarObs.length - 1]).toEqual({
			obsAtMs: latestSpeciMs,
			tempC: 11,
			isSpeci: true,
		});
	});

	it("dedupes duplicate routine obsAtMs conservatively by mode and preserves both peak and trough when >96 obs", () => {
		const dupObs = Date.parse("2026-12-26T12:51:00Z");
		const dupTl = createMetarObsTimeline({
			[AWC_METAR_STREAM_KEY]: {
				KLGA: [
					{
						atMs: dupObs + 10_000,
						obsTimeMs: dupObs,
						payload: { icao_id: "KLGA", metar_type: "METAR", temp_c: 2.0 },
					},
					{
						atMs: dupObs + 20_000,
						obsTimeMs: dupObs,
						payload: { icao_id: "KLGA", metar_type: "METAR", temp_c: 4.5 },
					},
				],
			},
		});
		const highDefault = dupTl.snapshotAt("KLGA", dayStart, dayEnd, dayEnd);
		expect(highDefault.metarObs).toEqual([
			{ obsAtMs: dupObs, tempC: 2, isSpeci: false },
		]);
		const lowTl = createMetarObsTimeline({
			[AWC_METAR_STREAM_KEY]: {
				KLGA: [
					{
						atMs: dupObs + 10_000,
						obsTimeMs: dupObs,
						payload: { icao_id: "KLGA", metar_type: "METAR", temp_c: 2.0 },
					},
					{
						atMs: dupObs + 20_000,
						obsTimeMs: dupObs,
						payload: { icao_id: "KLGA", metar_type: "METAR", temp_c: 4.5 },
					},
				],
			},
		});
		const lowSnap = lowTl.snapshotAt("KLGA", dayStart, dayEnd, dayEnd, {
			temperatureMode: "daily_low",
		});
		expect(lowSnap.metarObs).toEqual([
			{ obsAtMs: dupObs, tempC: 4.5, isSpeci: false },
		]);

		const events = [];
		for (let i = 0; i < 110; i += 1) {
			const t = dayStart + i * 60_000;
			const temp =
				i === 8 ? 22 : i === 9 ? 21 : i === 18 ? -4 : i === 19 ? -3 : 10;
			events.push({
				atMs: t + 1_000,
				obsTimeMs: t,
				payload: { icao_id: "KLGA", metar_type: "METAR", temp_c: temp },
			});
		}
		const boundTl = createMetarObsTimeline({
			[AWC_METAR_STREAM_KEY]: { KLGA: events },
		});
		const snap = boundTl.snapshotAt("KLGA", dayStart, dayEnd, dayEnd, {
			temperatureMode: "daily_low",
		});
		expect(snap.metarObs).toHaveLength(96);
		expect(
			snap.metarObs.some(
				(o) => o.obsAtMs === dayStart + 8 * 60_000 && o.tempC === 22,
			),
		).toBe(true);
		expect(
			snap.metarObs.some(
				(o) => o.obsAtMs === dayStart + 9 * 60_000 && o.tempC === 21,
			),
		).toBe(true);
		expect(
			snap.metarObs.some(
				(o) => o.obsAtMs === dayStart + 18 * 60_000 && o.tempC === -4,
			),
		).toBe(true);
		expect(
			snap.metarObs.some(
				(o) => o.obsAtMs === dayStart + 19 * 60_000 && o.tempC === -3,
			),
		).toBe(true);
	});
});

describe("createCryptoFairTimeline (PR #986 Binance spot + Deribit SVI replay parity)", () => {
	const BASE_MS = Date.parse("2026-12-30T04:00:00Z");
	const EXPIRY_ISO = "2026-12-31T17:00:00Z";
	const btcSpec = (() => {
		const spec = parseCryptoDigitalMarket({
			conditionId: `0x${"b".repeat(64)}`,
			marketTitle:
				"Will the price of Bitcoin be above $90,000 on December 31, 2026?",
			marketSlug: "bitcoin-above-90000-on-december-31",
			eventSlug: "bitcoin-above-on-december-31",
			sportsMarketType: null,
			endDate: EXPIRY_ISO,
			outcomes: ["Yes", "No"],
		});
		if (!spec) throw new Error("expected parsed BTC spec");
		return spec;
	})();

	function makeKlinesTuples(endMs: number, hours: number): BinanceKlineTuple[] {
		const barMs = 5 * 60_000;
		const count = hours * 12;
		const endAligned = Math.floor(endMs / barMs) * barMs;
		const start = endAligned - count * barMs;
		const rows: BinanceKlineTuple[] = [];
		for (let i = 0; i < count; i += 1) {
			const openMs = start + i * barMs;
			const closeMs = openMs + barMs - 1;
			const wave =
				(i % 2 === 0 ? 1 : -1) * (120 + (i % 7) * 18) +
				(Math.floor(i / 12) % 24) * 12;
			rows.push([openMs, closeMs, 90_000 + wave]);
		}
		return rows;
	}

	function makeDeribitStrikes(fwd: number, baseIv: number): unknown[][] {
		const strikes = [80_000, 84_000, 87_000, 90_000, 93_000, 96_000, 100_000];
		return strikes.map((strike) => {
			const cp = strike < fwd ? "P" : "C";
			const dist = Math.abs(Math.log(strike / fwd));
			return [strike, cp, (baseIv + dist * 60) / 100, 0.05, 0.06, 0.055, 100];
		});
	}

	it("matches evaluateCryptoRvSviEnsemble and bs_iv within 1e-12 with strict causality and honest obsTimeMs", () => {
		const klines = makeKlinesTuples(BASE_MS, 48);
		const exp1Ms = Date.parse("2026-12-31T08:00:00Z");
		const exp2Ms = Date.parse("2027-01-02T08:00:00Z");
		const strikes1 = makeDeribitStrikes(90_000, 56);
		const strikes2 = makeDeribitStrikes(90_000, 60);
		const extSignals = {
			[BINANCE_SPOT_STREAM_KEY]: {
				BTCUSDT: [
					{
						atMs: BASE_MS + 1_000,
						obsTimeMs: BASE_MS + 800,
						payload: {
							bid_price: 90_490,
							ask_price: 90_510,
							bid_qty: 3,
							ask_qty: 1,
							mid_price: 90_500,
						},
					},
					{
						atMs: BASE_MS + 20_000,
						obsTimeMs: BASE_MS + 25_000, // Future obsTimeMs clamped to atMs.
						payload: {
							bid_price: 91_000,
							ask_price: 91_020,
							bid_qty: 1,
							ask_qty: 1,
							mid_price: 91_010,
						},
					},
				],
			},
			[DERIBIT_OPTIONS_STREAM_KEY]: {
				"BTC:31DEC26": [
					{
						atMs: BASE_MS + 500,
						obsTimeMs: BASE_MS - 1_000_000, // Old instrument creation_timestamp must not falsely expire slice.
						payload: {
							currency: "BTC",
							expiry: "31DEC26",
							expiry_ms: exp1Ms,
							underlying_price: 90_000,
							strikes: strikes1,
						},
					},
				],
				"BTC:2JAN27": [
					{
						atMs: BASE_MS + 600,
						obsTimeMs: BASE_MS - 1_000_000,
						payload: {
							currency: "BTC",
							expiry: "2JAN27",
							expiry_ms: exp2Ms,
							underlying_price: 90_000,
							strikes: strikes2,
						},
					},
				],
			},
		};
		const timeline = createCryptoFairTimeline(extSignals, {
			binanceKlines: { BTCUSDT: klines },
		});
		expect(timeline.hasEvents).toBe(true);
		// Before spot arrives: fail closed and peek next event.
		expect(timeline.at(btcSpec, BASE_MS + 999, "bs_iv")).toBeNull();
		expect(timeline.nextEventAtMs(btcSpec)).toBe(BASE_MS + 1_000);

		const nowMs = BASE_MS + 2_000;
		const microSpot = (90_510 * 3 + 90_490 * 1) / 4; // 90,505 Stoikov micro-price.

		const bsSample = timeline.at(btcSpec, nowMs, "bs_iv");
		expect(bsSample).not.toBeNull();
		expect(bsSample?.sourceId).toBe(BINANCE_DERIBIT_SOURCE_ID);
		expect(bsSample?.observedAtMs).toBe(BASE_MS + 800);
		expect(timeline.peekObservedAtMs(btcSpec)).toBe(BASE_MS + 800);
		const expectedSigma = interpolateDeribitSurfaceIv(
			{
				currency: "BTC",
				receiptAtMs: BASE_MS + 500,
				slices: [
					{
						expiry: "31DEC26",
						expiryMs: exp1Ms,
						forward: 90_000,
						points: (strikes1 as [number, string, number][]).map((r) => ({
							strike: r[0],
							iv: r[2],
						})),
					},
					{
						expiry: "2JAN27",
						expiryMs: exp2Ms,
						forward: 90_000,
						points: (strikes2 as [number, string, number][]).map((r) => ({
							strike: r[0],
							iv: r[2],
						})),
					},
				],
			},
			btcSpec.strike,
			btcSpec.expiryAtMs,
			nowMs,
		);
		if (expectedSigma === null) throw new Error("expected sigma");
		const expectedBs = computeCryptoDigitalProb({
			spot: microSpot,
			strike: btcSpec.strike,
			sigmaAnn: expectedSigma,
			tYears: (btcSpec.expiryAtMs - nowMs) / (365 * 86_400_000),
			direction: btcSpec.direction,
			inverted: btcSpec.inverted,
		});
		if (expectedBs === null) throw new Error("expected bs");
		expect(Math.abs((bsSample?.pStar ?? 0) - expectedBs)).toBeLessThan(1e-12);

		const ensSample = timeline.at(btcSpec, nowMs, "rv_svi_total_var_ensemble");
		expect(ensSample).not.toBeNull();
		expect(ensSample?.sourceId).toBe(BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID);
		const ev = createCryptoRvSviEnsembleEvaluator();
		const klineBars = klines.map(([openMs, closeMs, close]) => ({
			openMs,
			closeMs,
			close,
		}));
		const sviCache = ev.prepareSurface(
			[
				{
					expiryMs: exp1Ms,
					forward: 90_000,
					observedAtMs: BASE_MS + 500,
					points: (strikes1 as [number, string, number][]).map((r) => ({
						strike: r[0],
						iv: r[2],
					})),
				},
				{
					expiryMs: exp2Ms,
					forward: 90_000,
					observedAtMs: BASE_MS + 600,
					points: (strikes2 as [number, string, number][]).map((r) => ({
						strike: r[0],
						iv: r[2],
					})),
				},
			],
			BASE_MS + 500,
		);
		const rvCache = ev.prepareRv(klineBars, nowMs);
		if (!sviCache || !rvCache) throw new Error("expected caches");
		const expectedEns = ev.evaluate({
			strike: btcSpec.strike,
			direction: btcSpec.direction,
			inverted: btcSpec.inverted,
			expiryAtMs: btcSpec.expiryAtMs,
			spot: microSpot,
			spotObservedAtMs: BASE_MS + 800,
			rvCache,
			rvObservedAtMs: Math.min(
				klineBars[klineBars.length - 1]?.closeMs ?? 0,
				nowMs,
			),
			sviCache,
			asOfMs: nowMs,
			maxSpotAgeMs: 15_000,
			maxRvAgeMs: 1_800_000,
			maxSviAgeMs: 180_000,
		});
		if (expectedEns === null) throw new Error("expected ensemble");
		expect(Math.abs((ensSample?.pStar ?? 0) - expectedEns)).toBeLessThan(1e-12);

		// Stale spot (> 15s) fails closed.
		expect(timeline.at(btcSpec, BASE_MS + 16_000, "bs_iv")).toBeNull();
		// Future obsTimeMs clamped to atMs (20_000).
		const clamped = timeline.at(btcSpec, BASE_MS + 20_500, "bs_iv");
		expect(clamped?.observedAtMs).toBe(BASE_MS + 20_000);
		// Stale IV (> 180s) fails closed.
		expect(
			timeline.at(btcSpec, BASE_MS + 185_000, "rv_svi_total_var_ensemble"),
		).toBeNull();
	});

	it("synthesizes causal 5m bars from binance_spot ticks when binanceKlines is absent", () => {
		const startMs = BASE_MS - 16 * 3_600_000;
		const spotEvents = [];
		for (let i = 0; i < 16 * 12 + 2; i += 1) {
			const t = startMs + i * 5 * 60_000;
			const px = 90_000 + (i % 2 === 0 ? 150 : -150);
			spotEvents.push({
				atMs: t + 500,
				obsTimeMs: t,
				payload: { mid_price: px },
			});
		}
		const evalAtMs = startMs + (16 * 12 + 1) * 5 * 60_000 + 1_000;
		const tl = createCryptoFairTimeline({
			[BINANCE_SPOT_STREAM_KEY]: { BTCUSDT: spotEvents },
			[DERIBIT_OPTIONS_STREAM_KEY]: {
				"BTC:31DEC26": [
					{
						atMs: evalAtMs - 1_000,
						obsTimeMs: evalAtMs - 1_000,
						payload: {
							currency: "BTC",
							expiry: "31DEC26",
							expiry_ms: Date.parse("2026-12-31T08:00:00Z"),
							underlying_price: 90_000,
							strikes: makeDeribitStrikes(90_000, 56),
						},
					},
				],
				"BTC:2JAN27": [
					{
						atMs: evalAtMs - 1_000,
						obsTimeMs: evalAtMs - 1_000,
						payload: {
							currency: "BTC",
							expiry: "2JAN27",
							expiry_ms: Date.parse("2027-01-02T08:00:00Z"),
							underlying_price: 90_000,
							strikes: makeDeribitStrikes(90_000, 60),
						},
					},
				],
			},
		});
		const sample = tl.at(btcSpec, evalAtMs, "rv_svi_total_var_ensemble");
		expect(sample).not.toBeNull();
		expect(sample?.sourceId).toBe(BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID);
	});
});
