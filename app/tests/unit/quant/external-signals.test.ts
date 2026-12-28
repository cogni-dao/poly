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
	createMetarWeatherTimeline,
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
