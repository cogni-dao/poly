// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { MetarLockControlPolicySchema } from "@cogni/poly-node-contracts";
import { describe, expect, it, vi } from "vitest";
import { roundTenthsToWhole } from "@/adapters/server/market-data/metar-weather-parser";
import { createMetarWeatherScannerService } from "@/bootstrap/metar-weather-scanner";
import {
	bracketContainsDailyLow,
	classifyDailyLowEventSlug,
	DAILY_LOW_REASON_CLASSES,
	DEFAULT_METAR_DAILY_LOW_CONFIG,
	DEFAULT_METAR_LOCK_CONFIG,
	deriveDailyLowState,
	floorToTick,
	HARD_UPPER_TAIL_BAN_PRICE,
	joinMetarDailyLowInput,
	METAR_DAILY_LOW_CODE_VERSION,
	METAR_DAILY_LOW_REASONS,
	METAR_LOCK_ALL_REASON_CLASSES,
	METAR_LOCK_REASON_CLASSES,
	type MetarDailyLowConfig,
	MetarDailyLowConfigSchema,
	type MetarDailyLowInput,
	MetarDailyLowInputSchema,
	MetarLockConfigSchema,
	MIN_MAKER_BID_DEPTH_SHARES,
	metarLockDefinition,
	planMetarDailyLowOrders,
	roundTenthsToWholeDailyLow,
	roundUsdcDailyLow,
	sortedOrdersDailyLow,
	splitMetarDailyLowInput,
	validBookTopDailyLow,
} from "@/features/algorithms/metar-lock";
import {
	METAR_LOCK_PLANNER_DIGEST,
	METAR_LOCK_POST_TROUGH_PLANNER_DIGEST,
} from "@/features/algorithms/metar-lock/runtime";
import {
	classifyMetarTemperatureContract,
	DEFAULT_METAR_WEATHER_BLOCKED_ICAOS,
	DEFAULT_METAR_WEATHER_DAILY_LOW_BLOCKED_ICAOS,
	METAR_WEATHER_RANKER_ABSENT_VERSION,
	METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
	METAR_WEATHER_RANKER_VERSION,
	type MetarWeatherCandidateInput,
	type MetarWeatherVersionedRankRequest,
	rankMetarWeatherAtVersion,
	resolveMetarWeatherRankerVersion,
} from "@/features/algorithms/selectors";

const BASE_NOW_MS = Date.UTC(2026, 11, 30, 10, 0, 0); // 11:00 CET (+60m)
const DAY_END_MS = Date.UTC(2026, 11, 30, 23, 0, 0);

function makePostTroughObs(overrides: {
	lowTempC?: number;
	latestTempC?: number;
	lowAtMs?: number;
	latestAtMs?: number;
	isSpeci?: boolean;
}) {
	return [
		{
			obsAtMs: overrides.lowAtMs ?? BASE_NOW_MS - 2 * 3_600_000,
			tempC: overrides.lowTempC ?? 1,
			isSpeci: false,
		},
		{
			obsAtMs: overrides.latestAtMs ?? BASE_NOW_MS - 300_000,
			tempC: overrides.latestTempC ?? 2,
			isSpeci: overrides.isSpeci ?? false,
		},
	];
}

function makeBaseInput(
	overrides: Partial<MetarDailyLowInput> = {},
): MetarDailyLowInput {
	return {
		conditionId: `0x${"d".repeat(64)}`,
		eventId: "ev-milan-low-20261230",
		eventSlug: "lowest-temperature-in-milan-on-december-30-2026",
		bracketLabel: "1°C",
		unit: "C",
		bracketMinInclusive: 1,
		bracketMaxInclusive: 1,
		yesTokenId: "yes-low-1",
		noTokenId: "no-low-1",
		tickSize: 0.001,
		minOrderShares: 5,
		acceptingOrders: true,
		pendingReview: null,
		dayEndUtcMs: DAY_END_MS,
		stationIcao: "LIMC",
		stationUtcOffsetMin: 60,
		alreadyEntered: false,
		metarObs: makePostTroughObs({}),
		nowMs: BASE_NOW_MS,
		bookObservedAtMs: BASE_NOW_MS - 2_000,
		metarReceiptAtMs: BASE_NOW_MS - 5_000,
		yesBook: { bestBid: 0.91, bestAsk: 0.95, bidQueueAheadSh: 26 },
		noBook: { bestBid: 0.92, bestAsk: 0.96, bidQueueAheadSh: 25 },
		openOrders: [],
		contractKind: "daily_low",
		...overrides,
	};
}

function makeCandidate(
	overrides: Partial<MetarWeatherCandidateInput> & {
		question?: string | null;
		eventTitle?: string | null;
		marketSlug?: string | null;
	} = {},
) {
	return {
		conditionId: "cond-low-1",
		eventId: "ev-low-1",
		eventSlug: "lowest-temperature-in-milan-on-december-30-2026",
		question: "Will the lowest temperature in Milan be 1°C?",
		stationIcao: "LIMC",
		bracketLabel: "1°C",
		unit: "C" as const,
		bracketMinInclusive: 1,
		bracketMaxInclusive: 1,
		yesTokenId: "yes-1",
		noTokenId: "no-1",
		tickSize: 0.001,
		minOrderShares: 5,
		closed: false,
		acceptingOrders: true,
		umaDisputed: false,
		pendingReview: false,
		dayEndUtcMs: BASE_NOW_MS + 6 * 3_600_000,
		liquidityUsd: 1_000,
		spreadCents: 6,
		...overrides,
	};
}

function makeRankRequest(
	overrides: Partial<MetarWeatherVersionedRankRequest> = {},
): MetarWeatherVersionedRankRequest {
	return {
		markets: [makeCandidate()],
		held: [],
		nowMs: BASE_NOW_MS,
		scanComplete: true,
		liveSlots: 5,
		paperSlots: 5,
		...overrides,
	};
}

describe("metar-weather-ranker/daily-low isolation (story.5076, bug.5373)", () => {
	it("registers daily-low alongside unchanged v1 and blocks MMMX and ZGSZ by default", () => {
		expect(METAR_WEATHER_RANKER_ABSENT_VERSION).toBe(
			METAR_WEATHER_RANKER_VERSION,
		);
		expect(DEFAULT_METAR_WEATHER_BLOCKED_ICAOS).toEqual(["MMMX"]);
		expect(DEFAULT_METAR_WEATHER_DAILY_LOW_BLOCKED_ICAOS).toEqual([
			"MMMX",
			"ZGSZ",
		]);
		const dailyLowVer = resolveMetarWeatherRankerVersion(
			METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
		);
		expect(dailyLowVer?.id).toBe("metar-weather-ranker/daily-low");
		expect(dailyLowVer?.config.blockedIcaos).toEqual(["MMMX", "ZGSZ"]);
		expect(resolveMetarWeatherRankerVersion("metar-weather-ranker/nope")).toBe(
			null,
		);
		expect(resolveMetarWeatherRankerVersion("__proto__")).toBeNull();
	});

	it("admits only daily_low, enforces HELD_PRESERVATION / missing_field / COMPLETE_SCAN, and stays permutation-invariant", () => {
		const dailyLowVer = resolveMetarWeatherRankerVersion(
			METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
		);
		const v1Ver = resolveMetarWeatherRankerVersion(
			METAR_WEATHER_RANKER_VERSION,
		);
		if (!dailyLowVer || !v1Ver) {
			throw new Error("Expected both selector versions");
		}

		const lowOk = makeCandidate({ conditionId: "c-low-ok", eventId: "ev-1" });
		const lowZgsz = makeCandidate({
			conditionId: "c-low-zgsz",
			eventId: "ev-zgsz",
			stationIcao: "ZGSZ",
		});
		const lowMmmx = makeCandidate({
			conditionId: "c-low-mmmx",
			eventId: "ev-mmmx",
			stationIcao: "MMMX",
		});
		const high = makeCandidate({
			conditionId: "c-high",
			eventId: "ev-high",
			eventSlug: "highest-temperature-in-milan-on-december-30-2026",
			question: "Will the highest temperature in Milan be 7°C?",
		});
		const heldHigh = makeCandidate({
			conditionId: "c-held-high",
			eventId: "ev-held-high",
			eventSlug: "highest-temperature-in-milan-on-december-30-2026",
			question: "Will the highest temperature in Milan be 7°C?",
		});
		const contradict = makeCandidate({
			conditionId: "c-contradict",
			eventId: "ev-con",
			eventSlug: "lowest-temperature-in-milan-on-december-30-2026",
			question: "Will the highest temperature in Milan be 7°C?",
		});
		const ambig = makeCandidate({
			conditionId: "c-ambig",
			eventId: "ev-ambig",
			eventSlug: "temperature-in-milan-on-december-30-2026",
			question: "Will the temperature in Milan be 7°C?",
		});
		const missingId = makeCandidate({
			conditionId: "c-missing",
			eventId: "",
		});

		const r1 = rankMetarWeatherAtVersion(
			dailyLowVer,
			makeRankRequest({
				markets: [
					lowOk,
					lowOk,
					lowZgsz,
					lowMmmx,
					high,
					heldHigh,
					contradict,
					ambig,
					missingId,
				],
				held: [{ conditionId: "c-held-high" }],
			}),
		);
		const r2 = rankMetarWeatherAtVersion(
			dailyLowVer,
			makeRankRequest({
				markets: [
					missingId,
					ambig,
					contradict,
					heldHigh,
					high,
					lowMmmx,
					lowZgsz,
					lowOk,
				],
				held: [{ conditionId: "c-held-high" }],
			}),
		);
		expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
		expect(r1.ranked.map((r) => r.conditionId).sort()).toEqual([
			"c-held-high",
			"c-low-ok",
		]);
		expect(r1.excludedByReason.non_daily_low_market).toBe(3);
		expect(r1.excludedByReason.gated_icao).toBe(2);
		expect(r1.excludedByReason.missing_field).toBe(1);

		const partial = rankMetarWeatherAtVersion(
			dailyLowVer,
			makeRankRequest({
				scanComplete: false,
				markets: [lowOk, heldHigh],
				held: [{ conditionId: "c-held-high" }],
			}),
		);
		expect(partial.admit).toEqual([]);
		expect(partial.paper).toEqual([]);
		expect(partial.live).toEqual(["c-held-high"]);

		// v1 stays byte-identical without non_daily_low_market key and still admits ZGSZ (only MMMX blocked).
		const v1Res = rankMetarWeatherAtVersion(
			v1Ver,
			makeRankRequest({
				markets: [
					makeCandidate({
						conditionId: "c-v1-zgsz",
						eventId: "ev-z",
						eventSlug: "highest-temperature-in-shenzhen-on-december-30-2026",
						question: "Will the highest temperature in Shenzhen be 20°C?",
						stationIcao: "ZGSZ",
					}),
				],
			}),
		);
		expect("non_daily_low_market" in v1Res.excludedByReason).toBe(false);
		expect(v1Res.ranked.map((r) => r.conditionId)).toEqual(["c-v1-zgsz"]);
	});
});

describe("metar-lock post-trough daily_low planner, helpers, and parity", () => {
	it("prioritizes low_eliminated_no over low_post_trough_below_no and low_post_trough_winner_yes", () => {
		const elimState = deriveDailyLowState(
			makeBaseInput({
				bracketLabel: "2°C",
				bracketMinInclusive: 2,
				bracketMaxInclusive: 2,
			}),
			DEFAULT_METAR_DAILY_LOW_CONFIG,
		);
		expect(elimState.signalKind).toBe("low_eliminated_no");
		expect(elimState.targetSide).toBe("NO");
		expect(elimState.observedLow).toBe(1);
		expect(elimState.lockActivatedAtMs).toBe(BASE_NOW_MS - 2 * 3_600_000);

		const elimPlan = planMetarDailyLowOrders({
			input: makeBaseInput({
				bracketLabel: "2°C",
				bracketMinInclusive: 2,
				bracketMaxInclusive: 2,
				metarObs: [
					{ obsAtMs: BASE_NOW_MS - 1_800_000, tempC: 2, isSpeci: false },
					{ obsAtMs: BASE_NOW_MS - 300_000, tempC: 1, isSpeci: false },
				],
				noBook: { bestBid: 0.915, bestAsk: 0.955 },
			}),
			config: DEFAULT_METAR_DAILY_LOW_CONFIG,
		});
		expect(elimPlan.status).toBe("ready");
		expect(elimPlan.reason).toBe("lock_quote_placed");
		expect(elimPlan.signalKind).toBe("low_eliminated_no");
		expect(elimPlan.orders).toEqual([
			{
				tokenId: "no-low-1",
				outcome: "NO",
				side: "BUY",
				sizeUsdc: 4.58,
				shares: 5,
				limitPrice: 0.915,
				positionBranch: "low_eliminated_no",
			},
		]);

		const belowNo = planMetarDailyLowOrders({
			input: makeBaseInput({
				bracketLabel: "0°C",
				bracketMinInclusive: 0,
				bracketMaxInclusive: 0,
				noBook: { bestBid: 0.92, bestAsk: 0.97 },
			}),
			config: DEFAULT_METAR_DAILY_LOW_CONFIG,
		});
		expect(belowNo.status).toBe("ready");
		expect(belowNo.signalKind).toBe("low_post_trough_below_no");
		expect(belowNo.orders[0]?.outcome).toBe("NO");

		// Margin = 2 blocks bracketMax=0 when observedLow=1.
		const marginBlocked = deriveDailyLowState(
			makeBaseInput({
				bracketLabel: "0°C",
				bracketMinInclusive: 0,
				bracketMaxInclusive: 0,
			}),
			{ ...DEFAULT_METAR_DAILY_LOW_CONFIG, postTroughBelowMargin: 2 },
		);
		expect(marginBlocked.signalKind).toBe("none");

		const winnerYes = planMetarDailyLowOrders({
			input: makeBaseInput({
				bracketLabel: "1°C",
				bracketMinInclusive: 1,
				bracketMaxInclusive: 1,
				yesBook: { bestBid: 0.895, bestAsk: 0.95 },
			}),
			config: DEFAULT_METAR_DAILY_LOW_CONFIG,
		});
		expect(winnerYes.status).toBe("ready");
		expect(winnerYes.signalKind).toBe("low_post_trough_winner_yes");
		expect(winnerYes.orders[0]?.outcome).toBe("YES");
		expect(winnerYes.orders[0]?.limitPrice).toBe(0.895);
	});

	it("requires morning localHour >= 9, hoursSinceLow >= 1.5, and unit-aware rise >= 1C / 2F", () => {
		// 08:50 local hour (07:50 UTC at +60m) must not arm post-trough.
		const earlyNow = Date.UTC(2026, 11, 30, 7, 50, 0);
		const early = deriveDailyLowState(
			makeBaseInput({
				nowMs: earlyNow,
				metarObs: [
					{ obsAtMs: earlyNow - 2 * 3_600_000, tempC: 1, isSpeci: false },
					{ obsAtMs: earlyNow - 300_000, tempC: 3, isSpeci: false },
				],
			}),
			DEFAULT_METAR_DAILY_LOW_CONFIG,
		);
		expect(early.signalKind).toBe("none");

		// Fahrenheit requires +2°F rise (34°F -> 35°F holds; 34°F -> 36°F arms).
		const fTooSmall = deriveDailyLowState(
			makeBaseInput({
				unit: "F",
				bracketLabel: "34°F",
				bracketMinInclusive: 34,
				bracketMaxInclusive: 34,
				metarObs: [
					{ obsAtMs: BASE_NOW_MS - 2 * 3_600_000, tempC: 1.1, isSpeci: false }, // 34°F
					{ obsAtMs: BASE_NOW_MS - 300_000, tempC: 1.7, isSpeci: false }, // 35°F
				],
			}),
			DEFAULT_METAR_DAILY_LOW_CONFIG,
		);
		expect(fTooSmall.signalKind).toBe("none");

		const fArmed = deriveDailyLowState(
			makeBaseInput({
				unit: "F",
				bracketLabel: "34°F",
				bracketMinInclusive: 34,
				bracketMaxInclusive: 34,
				metarObs: [
					{ obsAtMs: BASE_NOW_MS - 2 * 3_600_000, tempC: 1.1, isSpeci: false }, // 34°F
					{ obsAtMs: BASE_NOW_MS - 300_000, tempC: 2.2, isSpeci: false }, // 36°F
				],
			}),
			DEFAULT_METAR_DAILY_LOW_CONFIG,
		);
		expect(fArmed.signalKind).toBe("low_post_trough_winner_yes");
	});

	it("keeps higher temp on duplicate routine obsAtMs, ignores SPECI, and applies downward >5.0C glitch filter", () => {
		const t0 = BASE_NOW_MS - 3 * 3_600_000;
		const deduped = deriveDailyLowState(
			makeBaseInput({
				metarObs: [
					{ obsAtMs: t0, tempC: 1, isSpeci: false },
					{ obsAtMs: t0, tempC: 3, isSpeci: false },
					{ obsAtMs: t0 + 1_800_000, tempC: 4, isSpeci: false },
				],
			}),
			DEFAULT_METAR_DAILY_LOW_CONFIG,
		);
		expect(deduped.observedLow).toBe(3);

		const rejected = deriveDailyLowState(
			makeBaseInput({
				metarObs: [
					{ obsAtMs: t0, tempC: 10, isSpeci: false },
					{ obsAtMs: t0 + 1_800_000, tempC: 2, isSpeci: false },
					{ obsAtMs: t0 + 3_600_000, tempC: 11, isSpeci: false },
				],
			}),
			DEFAULT_METAR_DAILY_LOW_CONFIG,
		);
		expect(rejected.observedLow).toBe(10);
		expect(rejected.latestTemp).toBe(11);

		const confirmed = deriveDailyLowState(
			makeBaseInput({
				metarObs: [
					{ obsAtMs: t0, tempC: 10, isSpeci: false },
					{ obsAtMs: t0 + 3_600_000, tempC: 2, isSpeci: false },
					{ obsAtMs: t0 + 7_200_000, tempC: 3, isSpeci: false },
				],
			}),
			DEFAULT_METAR_DAILY_LOW_CONFIG,
		);
		expect(confirmed.observedLow).toBe(2);
		expect(confirmed.latestTemp).toBe(3);

		const speciTie = planMetarDailyLowOrders({
			input: makeBaseInput({
				metarObs: [
					...makePostTroughObs({}),
					{ obsAtMs: BASE_NOW_MS - 300_000, tempC: -2, isSpeci: true },
				],
			}),
			config: DEFAULT_METAR_DAILY_LOW_CONFIG,
		});
		expect(speciTie.status).toBe("skipped");
		expect(speciTie.reason).toBe("no_lock_signal");
		expect(speciTie.diagnostics.detail).toBe("speci_ignored");
	});

	it("emits pre-book recool_cancel and lock_expired_cancel, even on absent/one-sided books", () => {
		const recool = planMetarDailyLowOrders({
			input: makeBaseInput({
				bookObservedAtMs: null,
				yesBook: null,
				noBook: null,
				metarObs: [
					{ obsAtMs: BASE_NOW_MS - 3 * 3_600_000, tempC: 1, isSpeci: false },
					{ obsAtMs: BASE_NOW_MS - 3_600_000, tempC: 3, isSpeci: false },
					{ obsAtMs: BASE_NOW_MS - 300_000, tempC: 1, isSpeci: false },
				],
				openOrders: [
					{
						orderId: "ord-2",
						tokenId: "yes-low-1",
						side: "BUY",
						price: 0.9,
						shares: 5,
						placedAtMs: BASE_NOW_MS - 600_000,
					},
					{
						orderId: "ord-1",
						tokenId: "yes-low-1",
						side: "BUY",
						price: 0.89,
						shares: 5,
						placedAtMs: BASE_NOW_MS - 500_000,
					},
				],
			}),
			config: DEFAULT_METAR_DAILY_LOW_CONFIG,
		});
		expect(recool.status).toBe("ready");
		expect(recool.reason).toBe("recool_cancel");
		expect(recool.cancellations.map((c) => c.orderId)).toEqual([
			"ord-1",
			"ord-2",
		]);

		const expired = planMetarDailyLowOrders({
			input: makeBaseInput({
				bookObservedAtMs: null,
				yesBook: null,
				openOrders: [
					{
						orderId: "ord-old",
						tokenId: "yes-low-1",
						side: "BUY",
						price: 0.9,
						shares: 5,
						placedAtMs: BASE_NOW_MS - 4_000_000,
					},
				],
			}),
			config: DEFAULT_METAR_DAILY_LOW_CONFIG,
		});
		expect(expired.status).toBe("ready");
		expect(expired.reason).toBe("lock_expired_cancel");
	});

	it("fails closed with contract_mode_mismatch, enforces per-side book freshness, HARD_UPPER_TAIL_BAN 0.96, and tick parity", () => {
		for (const bad of [
			{ contractKind: undefined },
			{ contractKind: "daily_high" as const },
			{ eventSlug: "highest-temperature-in-milan-on-december-30-2026" },
			{ eventSlug: "temperature-in-milan-on-december-30-2026" },
		]) {
			const res = planMetarDailyLowOrders({
				input: makeBaseInput(bad),
				config: DEFAULT_METAR_DAILY_LOW_CONFIG,
			});
			expect(res.status).toBe("blocked");
			expect(res.reason).toBe("contract_mode_mismatch");
			expect(res.orders).toEqual([]);
		}

		// Target YES uses yesBookObservedAtMs independently of null noBookObservedAtMs.
		const targetFresh = planMetarDailyLowOrders({
			input: makeBaseInput({
				bookObservedAtMs: null,
				yesBookObservedAtMs: BASE_NOW_MS - 2_000,
				noBookObservedAtMs: null,
				noBook: null,
			}),
			config: DEFAULT_METAR_DAILY_LOW_CONFIG,
		});
		expect(targetFresh.status).toBe("ready");

		const targetMissing = planMetarDailyLowOrders({
			input: makeBaseInput({
				bookObservedAtMs: null,
				yesBookObservedAtMs: null,
				noBookObservedAtMs: BASE_NOW_MS - 2_000,
			}),
			config: DEFAULT_METAR_DAILY_LOW_CONFIG,
		});
		expect(targetMissing.status).toBe("blocked");
		expect(targetMissing.reason).toBe("invalid_input");
		expect(targetMissing.diagnostics.detail).toBe("missing_book_timestamp:yes");

		// Scale=100 and scale=1000 tick floor parity and hard ban >= 0.96.
		expect(floorToTick(0.9199, 0.01)).toBe(0.91);
		expect(floorToTick(0.9199, 0.001)).toBe(0.919);
		const banned = planMetarDailyLowOrders({
			input: makeBaseInput({
				yesBook: { bestBid: HARD_UPPER_TAIL_BAN_PRICE, bestAsk: 0.98 },
			}),
			config: DEFAULT_METAR_DAILY_LOW_CONFIG,
		});
		expect(banned.status).toBe("skipped");
		expect(banned.reason).toBe("price_banned_upper_tail");
	});

	it("matches private plan.ts helper copies (including exact bestAsk < 1 parity with plan.ts) and daily-high-guard contract classification", () => {
		for (const tenthsC of [-55, -5, 0, 4, 5, 145, 226]) {
			expect(roundTenthsToWholeDailyLow(tenthsC, "C")).toBe(
				roundTenthsToWhole(tenthsC, "C"),
			);
			expect(roundTenthsToWholeDailyLow(tenthsC, "F")).toBe(
				roundTenthsToWhole(tenthsC, "F"),
			);
		}
		expect(Object.is(roundUsdcDailyLow(-0), 0)).toBe(true);
		expect(roundUsdcDailyLow(5 * 0.915)).toBe(4.58);
		expect(bracketContainsDailyLow(null, 3, 3)).toBe(true);
		expect(bracketContainsDailyLow(null, 3, 4)).toBe(false);
		expect(bracketContainsDailyLow(5, null, 5)).toBe(true);
		expect(validBookTopDailyLow({ bestBid: 0.5, bestAsk: 1 })).toBe(false);
		expect(validBookTopDailyLow({ bestBid: 0.5, bestAsk: 0.99 })).toBe(true);
		expect(
			sortedOrdersDailyLow([
				{
					orderId: "b",
					tokenId: "t",
					side: "BUY",
					price: 0.9,
					shares: 5,
					placedAtMs: 1,
				},
				{
					orderId: "a",
					tokenId: "t",
					side: "BUY",
					price: 0.9,
					shares: 5,
					placedAtMs: 1,
				},
			]).map((o) => o.orderId),
		).toEqual(["a", "b"]);
		for (const slug of [
			"lowest-temperature-in-nyc-on-december-30-2026",
			"highest-temperature-in-nyc-on-december-30-2026",
			"lowest-and-highest-temperature-in-nyc",
			"temperature-in-nyc",
			"",
		]) {
			expect(classifyDailyLowEventSlug(slug)).toBe(
				classifyMetarTemperatureContract({ eventSlug: slug }),
			);
		}
	});
});

describe("MetarDailyLow schemas, split/join, reason classes, and digests", () => {
	it("enforces maker_only literal, rejects crossSlippageCents/postPeak*, and round-trips split/join losslessly", () => {
		expect(
			MetarDailyLowConfigSchema.safeParse(DEFAULT_METAR_DAILY_LOW_CONFIG)
				.success,
		).toBe(true);
		for (const bad of [
			{ ...DEFAULT_METAR_DAILY_LOW_CONFIG, executionMode: "diagnostic_cross" },
			{ ...DEFAULT_METAR_DAILY_LOW_CONFIG, crossSlippageCents: 1 },
			{ ...DEFAULT_METAR_DAILY_LOW_CONFIG, postPeakMinLocalHour: 14 },
			{ ...DEFAULT_METAR_DAILY_LOW_CONFIG, maxEntryPrice: 0.96 },
			{
				...DEFAULT_METAR_DAILY_LOW_CONFIG,
				minEntryPrice: 0.95,
				maxEntryPrice: 0.95,
			},
		]) {
			expect(MetarDailyLowConfigSchema.safeParse(bad).success).toBe(false);
		}
		const typed: MetarDailyLowConfig = MetarDailyLowConfigSchema.parse(
			DEFAULT_METAR_DAILY_LOW_CONFIG,
		);
		expect(typed.sizeShares).toBe(5);

		const withOptional = makeBaseInput({
			yesBookObservedAtMs: BASE_NOW_MS - 1_000,
			noBookObservedAtMs: null,
		});
		expect(MetarDailyLowInputSchema.safeParse(withOptional).success).toBe(true);
		const s1 = splitMetarDailyLowInput(withOptional);
		expect(s1.facts.contractKind).toBe("daily_low");
		expect(s1.runFacts.yesBookObservedAtMs).toBe(BASE_NOW_MS - 1_000);
		expect(s1.runFacts.noBookObservedAtMs).toBeNull();
		expect(joinMetarDailyLowInput(s1.facts, s1.runFacts)).toEqual(withOptional);

		const legacy = makeBaseInput({ contractKind: undefined });
		const sLegacy = splitMetarDailyLowInput(legacy);
		expect("contractKind" in sLegacy.facts).toBe(false);
		expect("yesBookObservedAtMs" in sLegacy.runFacts).toBe(false);
		expect(joinMetarDailyLowInput(sLegacy.facts, sLegacy.runFacts)).toEqual({
			...legacy,
		});
		delete (legacy as { contractKind?: unknown }).contractKind;
		expect(joinMetarDailyLowInput(sLegacy.facts, sLegacy.runFacts)).toEqual(
			legacy,
		);
	});

	it("maps every DAILY_LOW reason exhaustively and keeps METAR_LOCK_PLANNER_DIGEST pinned", () => {
		for (const reason of METAR_DAILY_LOW_REASONS) {
			expect(Object.hasOwn(DAILY_LOW_REASON_CLASSES, reason)).toBe(true);
			expect(Object.hasOwn(METAR_LOCK_ALL_REASON_CLASSES, reason)).toBe(true);
		}
		expect("contract_mode_mismatch" in METAR_LOCK_REASON_CLASSES).toBe(false);
		expect("recool_cancel" in METAR_LOCK_REASON_CLASSES).toBe(false);
		expect(METAR_LOCK_PLANNER_DIGEST).toBe(
			"sha256:3aa9e5f42881f28ac43ef3829dda9599e0528e3a79893bf35c68d024a90320d7",
		);
		expect(METAR_LOCK_POST_TROUGH_PLANNER_DIGEST).toBe(
			"sha256:7c79d18e496a66c3c534b7f342fe60f2ac117cbea3257a536ae2cc184a0aa9da",
		);
		expect(METAR_LOCK_POST_TROUGH_PLANNER_DIGEST).not.toBe(
			METAR_LOCK_PLANNER_DIGEST,
		);
	});

	it("routes metar-weather-ranker/daily-low vs v1 strictly in createMetarWeatherScannerService and blocks MMMX/ZGSZ", async () => {
		const baseItem = {
			stationUtcOffsetMin: 60,
			bracketLabel: "1°C",
			unit: "C" as const,
			bracketMinInclusive: 1,
			bracketMaxInclusive: 1,
			tickSize: 0.01,
			minOrderShares: 5,
			closed: false,
			acceptingOrders: true,
			umaDisputed: false,
			pendingReview: false,
			dayStartUtcMs: BASE_NOW_MS - 10 * 3_600_000,
			dayEndUtcMs: DAY_END_MS,
			liquidityUsd: 1000,
			spreadCents: 2,
			resolutionSource:
				"https://aviationweather.gov/api/data/metar?ids=LIMC&format=raw&date=2026-12-30&hours=30",
		};
		const read = vi.fn(async () => ({
			scanComplete: true,
			readAtMs: BASE_NOW_MS,
			warnings: [],
			items: [
				{
					...baseItem,
					conditionId: "0xlow-limc",
					eventId: "ev-low-limc",
					eventSlug: "lowest-temperature-in-milan-on-december-30-2026",
					stationIcao: "LIMC",
					yesTokenId: "y1",
					noTokenId: "n1",
					question: "Will the lowest temperature in Milan be 1°C?",
					contractKind: "daily_low" as const,
				},
				{
					...baseItem,
					conditionId: "0xlow-mmmx",
					eventId: "ev-low-mmmx",
					eventSlug: "lowest-temperature-in-mexico-city-on-december-30-2026",
					stationIcao: "MMMX",
					yesTokenId: "y2",
					noTokenId: "n2",
					question: "Will the lowest temperature in Mexico City be 1°C?",
					contractKind: "daily_low" as const,
				},
				{
					...baseItem,
					conditionId: "0xlow-zgsz",
					eventId: "ev-low-zgsz",
					eventSlug: "lowest-temperature-in-shenzhen-on-december-30-2026",
					stationIcao: "ZGSZ",
					yesTokenId: "y3",
					noTokenId: "n3",
					question: "Will the lowest temperature in Shenzhen be 1°C?",
					contractKind: "daily_low" as const,
				},
				{
					...baseItem,
					conditionId: "0xhigh-limc",
					eventId: "ev-high-limc",
					eventSlug: "highest-temperature-in-milan-on-december-30-2026",
					stationIcao: "LIMC",
					yesTokenId: "y4",
					noTokenId: "n4",
					question: "Will the highest temperature in Milan be 1°C?",
					contractKind: "daily_high" as const,
				},
			],
		}));
		const scanner = createMetarWeatherScannerService({
			source: { read },
			now: () => BASE_NOW_MS,
		});
		const lowRes = await scanner.getCandidates({
			version: METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
			held: [],
			liveSlots: 4,
			limit: 10,
		});
		expect(lowRes.ok).toBe(true);
		if (lowRes.ok) {
			expect(lowRes.snapshot.selectorVersion).toBe(
				METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
			);
			expect(lowRes.snapshot.candidates.map((c) => c.item.conditionId)).toEqual(
				["0xlow-limc"],
			);
		}

		const highRes = await scanner.getCandidates({
			version: undefined,
			held: [],
			liveSlots: 4,
			limit: 10,
		});
		expect(highRes.ok).toBe(true);
		if (highRes.ok) {
			expect(highRes.snapshot.selectorVersion).toBe(
				METAR_WEATHER_RANKER_VERSION,
			);
			expect(
				highRes.snapshot.candidates.map((c) => c.item.conditionId),
			).toEqual(["0xhigh-limc"]);
		}
	});

	it("validates MetarLockControlPolicySchema union, definition dispatch, split/join ABSENT_IS_OLD, and trace reason classes", () => {
		const validDailyLowPolicy = {
			market: {
				kind: "metar_weather_ranked_universe",
				version: METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
			},
			config: DEFAULT_METAR_DAILY_LOW_CONFIG,
			maxMarkets: 4,
			risk: {
				nightLossStopUsd: 30,
				lossBudgetUsd: 100,
				maxOpenCostUsd: 200,
				maxMarketCostUsd: 25,
				maxEventCostUsd: 40,
			},
		};
		expect(
			MetarLockControlPolicySchema.safeParse(validDailyLowPolicy).success,
		).toBe(true);
		expect(
			MetarLockControlPolicySchema.safeParse({
				...validDailyLowPolicy,
				config: {
					...DEFAULT_METAR_DAILY_LOW_CONFIG,
					executionMode: "diagnostic_cross",
				},
			}).success,
		).toBe(false);
		expect(
			MetarLockControlPolicySchema.safeParse({
				...validDailyLowPolicy,
				market: {
					...validDailyLowPolicy.market,
					temperatureMode: "daily_low",
				},
			}).success,
		).toBe(false);
		expect(
			MetarLockConfigSchema.safeParse(DEFAULT_METAR_LOCK_CONFIG).success,
		).toBe(true);
		expect(
			MetarLockConfigSchema.safeParse(DEFAULT_METAR_DAILY_LOW_CONFIG).success,
		).toBe(true);

		const lowDec = metarLockDefinition.decide(
			makeBaseInput(),
			DEFAULT_METAR_DAILY_LOW_CONFIG,
		);
		expect(lowDec.status).toBe("ready");
		expect(lowDec.reason).toBe("lock_quote_placed");

		const highOnLow = metarLockDefinition.decide(
			makeBaseInput({
				contractKind: "daily_high",
				openOrders: [
					{
						orderId: "ord-low-1",
						tokenId: "yes-low-1",
						side: "BUY",
						price: 0.9,
						shares: 5,
						placedAtMs: BASE_NOW_MS - 5_000,
					},
				],
			}),
			DEFAULT_METAR_DAILY_LOW_CONFIG,
		);
		expect(highOnLow.status).toBe("blocked");
		expect(highOnLow.reason).toBe("contract_mode_mismatch");
		expect(highOnLow.cancellations).toEqual([
			{
				order_id: "ord-low-1",
				reason: "contract_mode_mismatch",
				condition_id:
					"0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
				token_id: "yes-low-1",
			},
		]);

		const lowOnHigh = metarLockDefinition.decide(
			makeBaseInput({
				contractKind: "daily_low",
				openOrders: [
					{
						orderId: "ord-1",
						tokenId: "yes-low-1",
						side: "BUY",
						price: 0.9,
						shares: 5,
						placedAtMs: BASE_NOW_MS - 5_000,
					},
				],
			}),
			DEFAULT_METAR_LOCK_CONFIG,
		);
		expect(lowOnHigh.status).toBe("blocked");
		expect(lowOnHigh.reason).toBe("contract_mode_mismatch");
		expect(lowOnHigh.cancellations).toHaveLength(1);

		const legacyInput = makeBaseInput({ contractKind: undefined });
		delete (legacyInput as { contractKind?: unknown }).contractKind;
		const legacySplit = metarLockDefinition.splitInput(legacyInput);
		expect(
			"contractKind" in (legacySplit.facts as Record<string, unknown>),
		).toBe(false);
		expect(
			metarLockDefinition.joinInput(legacySplit.facts, legacySplit.runFacts),
		).toEqual(legacyInput);

		const recoolTrace = metarLockDefinition.projectMarketTrace?.({
			algorithmId: "poly.metar-lock",
			algorithmVersionId: "v-test",
			configHash: "h-test",
			conditionId: "0xlow-1",
			marketTitle: "Lowest temp Milan",
			outcomes: ["Yes", "No"],
			tokenIds: ["yes-low-1", "no-low-1"],
			effectiveConfig: DEFAULT_METAR_DAILY_LOW_CONFIG as unknown as Record<
				string,
				unknown
			>,
			asOfMs: BASE_NOW_MS,
			priceSeries: [],
			fills: [],
			restingOrders: [],
			desiredQuotes: [],
			holdings: [],
			latestDecision: {
				decidedAtMs: BASE_NOW_MS,
				status: "ready",
				outcome: "placed",
				reason: "recool_cancel",
				detail: "recool_cancel",
			},
		});
		expect(recoolTrace?.engineVersion).toBe(METAR_DAILY_LOW_CODE_VERSION);
		expect(recoolTrace?.summary.configAvailable).toBe(true);
		expect(recoolTrace?.summary.activeReasonClass).toBe("acting");

		const mismatchTrace = metarLockDefinition.projectMarketTrace?.({
			algorithmId: "poly.metar-lock",
			algorithmVersionId: "v-test",
			configHash: "h-test",
			conditionId: "0xlow-1",
			marketTitle: "Lowest temp Milan",
			outcomes: ["Yes", "No"],
			tokenIds: ["yes-low-1", "no-low-1"],
			effectiveConfig: DEFAULT_METAR_DAILY_LOW_CONFIG as unknown as Record<
				string,
				unknown
			>,
			asOfMs: BASE_NOW_MS,
			priceSeries: [],
			fills: [],
			restingOrders: [],
			desiredQuotes: [],
			holdings: [],
			latestDecision: {
				decidedAtMs: BASE_NOW_MS,
				status: "blocked",
				outcome: "refused",
				reason: "contract_mode_mismatch",
				detail: "contract_mode_mismatch",
			},
		});
		expect(mismatchTrace?.summary.activeReasonClass).toBe("failure");
	});

	it("enforces fail-closed bidQueueAheadSh validity and maker depth floor while preserving ABSENT_IS_OLD and resting orders", () => {
		const absent = planMetarDailyLowOrders({
			input: makeBaseInput({ yesBook: { bestBid: 0.91, bestAsk: 0.95 } }),
			config: DEFAULT_METAR_DAILY_LOW_CONFIG,
		});
		expect(absent.status).toBe("ready");
		expect(absent.reason).toBe("lock_quote_placed");
		expect("bidQueueAheadSh" in absent.diagnostics).toBe(false);

		for (const thin of [0, MIN_MAKER_BID_DEPTH_SHARES - 0.1]) {
			const res = planMetarDailyLowOrders({
				input: makeBaseInput({
					yesBook: { bestBid: 0.91, bestAsk: 0.95, bidQueueAheadSh: thin },
				}),
				config: DEFAULT_METAR_DAILY_LOW_CONFIG,
			});
			expect(res.status).toBe("skipped");
			expect(res.reason).toBe("below_min_order");
			expect(res.diagnostics).toMatchObject({
				detail: "thin_top_bid_depth",
				targetSide: "YES",
				shares: DEFAULT_METAR_DAILY_LOW_CONFIG.sizeShares,
				bidQueueAheadSh: thin,
				minBidDepthShares: MIN_MAKER_BID_DEPTH_SHARES,
			});
			expect(res.orders).toEqual([]);
		}

		const atFloor = planMetarDailyLowOrders({
			input: makeBaseInput({
				yesBook: {
					bestBid: 0.91,
					bestAsk: 0.95,
					bidQueueAheadSh: MIN_MAKER_BID_DEPTH_SHARES,
				},
			}),
			config: DEFAULT_METAR_DAILY_LOW_CONFIG,
		});
		expect(atFloor.status).toBe("ready");
		expect(atFloor.reason).toBe("lock_quote_placed");
		expect(atFloor.diagnostics.bidQueueAheadSh).toBe(
			MIN_MAKER_BID_DEPTH_SHARES,
		);

		const resting = [
			{
				orderId: "ord-low-1",
				tokenId: "yes-low-1",
				side: "BUY" as const,
				price: 0.91,
				shares: 5,
				placedAtMs: BASE_NOW_MS - 10_000,
			},
		];
		for (const bad of [Number.NaN, -1]) {
			const res = planMetarDailyLowOrders({
				input: makeBaseInput({
					yesBook: { bestBid: 0.91, bestAsk: 0.95, bidQueueAheadSh: bad },
					openOrders: resting,
				}),
				config: DEFAULT_METAR_DAILY_LOW_CONFIG,
			});
			expect(res.status).toBe("blocked");
			expect(res.reason).toBe("invalid_input");
			expect(res.diagnostics.detail).toBe("invalid_target_book");
			expect(res.orders).toEqual([]);
		}

		const thinnedWithResting = planMetarDailyLowOrders({
			input: makeBaseInput({
				yesBook: { bestBid: 0.91, bestAsk: 0.95, bidQueueAheadSh: 5 },
				openOrders: resting,
			}),
			config: DEFAULT_METAR_DAILY_LOW_CONFIG,
		});
		expect(thinnedWithResting.status).toBe("skipped");
		expect(thinnedWithResting.reason).toBe("already_placed");
		expect(thinnedWithResting.cancellations).toEqual([]);
	});
});
