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
	createExternalSignalCursor,
	createKalshiOrderbookTimeline,
	createMetarWeatherTimeline,
	KALSHI_ORDERBOOK_STREAM_KEY,
} from "../../../../scripts/quant/external-signals";
import { resolveRewardsMakerReplayConfig } from "../../../../scripts/quant/replay-config";
import { parseWeatherMarketSpec } from "../../../src/adapters/server/market-data/metar-weather-parser";
import { BacktestSummarySchema } from "../../../src/features/backtest/contract";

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
});
