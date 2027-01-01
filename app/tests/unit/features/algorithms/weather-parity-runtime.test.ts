// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/algorithms/weather-parity-runtime`
 * Purpose: Unit tests for `poly.weather-parity` Slice 2: runtime decision
 *   composer (entry BUY, resting-order dedup, post-only SELL exit on YES & NO,
 *   immutable `firstEntryFilledAtMs`, DST-exact `preLockEndUtcMs`, dynamic
 *   `slotCapacityUsd`), lane guard/event reservations, shared scanner cache,
 *   control-runtime scoping, and contract schema defaults.
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import {
	WeatherParityControlPolicySchema,
	WeatherParityPlannerConfigSchema,
} from "@cogni/poly-node-contracts";
import { describe, expect, it, vi } from "vitest";
import { createMetarWeatherScannerService } from "@/bootstrap/metar-weather-scanner";
import { createWeatherParityScannerService } from "@/bootstrap/weather-parity-scanner";
import { DEFAULT_WEATHER_PARITY_CONFIG } from "@/features/algorithms/weather-parity";
import {
	computeDstExactPreLockEndUtcMs,
	createWeatherParityRuntime,
	startWeatherParityControlRuntime,
	startWeatherParityLane,
	WEATHER_PARITY_PLANNER_DIGEST,
	WEATHER_PARITY_RUNTIME_ALGORITHM_ID,
	type WeatherParityMarketFacts,
	type WeatherParitySlotCandidate,
} from "@/features/algorithms/weather-parity/runtime";
import { mapMakerControlRow } from "@/features/capability-plane/algorithm-control-handler";
import {
	isSelfManagedQuoteAlgorithmId,
	type MarketExposureRow,
} from "@/features/trading";
import { ALLOWED_QUOTE_POSITION_BRANCHES } from "@/features/trading/order-ledger.types";
import { weatherParityTargetId } from "@/shared/util/poly-target-id";

const COND_ID = `0x${"ab".repeat(32)}`;
const YES_TOKEN = "1001";
const NO_TOKEN = "1002";
const TARGET_ID = weatherParityTargetId(COND_ID);
const REVISION = "a".repeat(40);
const ACCOUNT_ID = "acc-weather-parity-1";
const USER_ID = "user-weather-parity-1";

function makeLogger(): LoggerPort {
	const logger: LoggerPort = {
		info() {},
		warn() {},
		error() {},
		debug() {},
		child() {
			return logger;
		},
	};
	return logger;
}

function makeFacts(
	overrides?: Partial<WeatherParityMarketFacts>,
): WeatherParityMarketFacts {
	const dayStartUtcMs = Date.parse("2026-12-31T05:00:00Z"); // 00:00 EST
	const dayEndUtcMs = Date.parse("2027-01-01T05:00:00Z"); // next 00:00 EST
	const nowMs = Date.parse("2026-12-31T14:00:00Z"); // 09:00 EST (< 12:00 EST pre-lock)
	return {
		conditionId: COND_ID,
		eventId: "ev-mia-20261231",
		eventSlug: "highest-temperature-in-miami-on-december-31-2026",
		bracketLabel: "75-76°F",
		stationIcao: "KMIA",
		stationTimezone: "America/New_York",
		temperatureMode: "daily_high",
		unit: "F",
		bracketMinInclusive: 75,
		bracketMaxInclusive: 76,
		yesTokenId: YES_TOKEN,
		noTokenId: NO_TOKEN,
		tickSize: 0.01,
		minOrderShares: 5,
		dayStartUtcMs,
		dayEndUtcMs,
		referenceLadder: {
			stationIcao: "KMIA",
			temperatureMode: "daily_high",
			localDateIso: "2026-12-31",
			unit: "F",
			brackets: [
				{ lo: null, hi: 74, mid: 0.15, halfSpread: 0.01 },
				{ lo: 75, hi: 76, mid: 0.6, halfSpread: 0.01 },
				{ lo: 77, hi: null, mid: 0.25, halfSpread: 0.01 },
			],
			observedAtMs: nowMs,
			receiptAtMs: nowMs,
		},
		acceptingOrders: true,
		umaDisputed: false,
		pendingReview: false,
		// YES market undervalued relative to shifted Kalshi CDF (pStar ~= 0.48+)
		yesBook: { bestBid: 0.3, bestAsk: 0.34 },
		noBook: { bestBid: 0.66, bestAsk: 0.7 },
		yesBookObservedAtMs: nowMs,
		noBookObservedAtMs: nowMs,
		...overrides,
	};
}

describe("computeDstExactPreLockEndUtcMs", () => {
	it("computes DST-exact local hours across spring-forward (23h), fall-back (25h), and Phoenix (no DST)", () => {
		// Spring-forward: 2026-03-08 America/New_York (EST UTC-5 -> EDT UTC-4 at 02:00)
		const springStart = Date.parse("2026-03-08T05:00:00Z"); // 00:00 EST
		const springEnd = Date.parse("2026-03-09T04:00:00Z"); // 00:00 EDT (23h day)
		expect(
			computeDstExactPreLockEndUtcMs({
				dayStartUtcMs: springStart,
				dayEndUtcMs: springEnd,
				stationTimezone: "America/New_York",
				localHour: 12,
			}),
		).toBe(Date.parse("2026-03-08T16:00:00Z")); // 12:00 EDT (11h after start!)

		// Fall-back: 2026-11-01 America/New_York (EDT UTC-4 -> EST UTC-5 at 02:00)
		const fallStart = Date.parse("2026-11-01T04:00:00Z"); // 00:00 EDT
		const fallEnd = Date.parse("2026-11-02T05:00:00Z"); // 00:00 EST (25h day)
		expect(
			computeDstExactPreLockEndUtcMs({
				dayStartUtcMs: fallStart,
				dayEndUtcMs: fallEnd,
				stationTimezone: "America/New_York",
				localHour: 6,
			}),
		).toBe(Date.parse("2026-11-01T11:00:00Z")); // 06:00 EST (7h after start!)

		// Phoenix never observes DST (UTC-7 year-round)
		const phxStart = Date.parse("2026-07-15T07:00:00Z");
		const phxEnd = Date.parse("2026-07-16T07:00:00Z");
		expect(
			computeDstExactPreLockEndUtcMs({
				dayStartUtcMs: phxStart,
				dayEndUtcMs: phxEnd,
				stationTimezone: "America/Phoenix",
				localHour: 12,
			}),
		).toBe(Date.parse("2026-07-15T19:00:00Z"));
	});
});

describe("createWeatherParityRuntime", () => {
	it("places BUY entry on weather_parity_maker, sizes from slotCapacityUsd, and deduplicates matching non-stale resting orders", async () => {
		const nowMs = Date.parse("2026-12-31T14:00:00Z");
		const facts = makeFacts();
		let capacity = 3.5; // Enough for ~11 shares at 0.31 (< config.sizeShares=20)
		const runtime = createWeatherParityRuntime({
			assignment: {
				assignmentId: "weather-parity:preview",
				billingAccountId: ACCOUNT_ID,
				createdByUserId: USER_ID,
				conditionId: COND_ID,
				yesTokenId: YES_TOKEN,
				noTokenId: NO_TOKEN,
				config: DEFAULT_WEATHER_PARITY_CONFIG,
			},
			targetId: TARGET_ID,
			implementationRevision: REVISION,
			facts: {
				current: () => facts,
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => [],
			slotCapacityUsd: () => capacity,
			now: () => nowMs,
		});

		await runtime.refreshAccount();
		const entry = await runtime.decide({
			correlationId: "corr-1",
			nowMs,
			ownOrders: [],
		});
		expect(entry.status).toBe("ready");
		expect(entry.reason).toBe("entry_quote_placed");
		expect(entry.takes).toBeUndefined();
		expect(entry.orders).toHaveLength(1);
		expect(entry.orders[0]).toMatchObject({
			tokenId: YES_TOKEN,
			side: "BUY",
			positionBranch: "weather_parity_maker",
			limitPrice: 0.31,
		});
		expect(entry.orders[0]?.shares).toBeLessThanOrEqual(12);
		expect(entry.orders[0]?.shares).toBeGreaterThanOrEqual(5);

		// Matching non-stale resting order is deduplicated (orders: []).
		const deduped = await runtime.decide({
			correlationId: "corr-2",
			nowMs: nowMs + 10_000,
			ownOrders: [
				{
					orderId: "ord-1",
					tokenId: YES_TOKEN,
					side: "BUY",
					limitPrice: entry.orders[0]?.limitPrice ?? 0,
					shares: entry.orders[0]?.shares ?? 0,
					level: 0,
					placedAtMs: nowMs,
				},
			],
		});
		expect(deduped.status).toBe("ready");
		expect(deduped.orders).toEqual([]);
		expect(deduped.cancellations).toEqual([]);
		expect(deduped.quoting).toBe(false);

		// Larger slotCapacityUsd allows full sizeShares=20.
		capacity = 20;
		const resized = await runtime.decide({
			correlationId: "corr-3",
			nowMs: nowMs + 10_000,
			ownOrders: [
				{
					orderId: "ord-1",
					tokenId: YES_TOKEN,
					side: "BUY",
					limitPrice: entry.orders[0]?.limitPrice ?? 0,
					shares: entry.orders[0]?.shares ?? 0,
					level: 0,
					placedAtMs: nowMs,
				},
			],
		});
		expect(resized.orders).toHaveLength(1);
		expect(resized.orders[0]?.shares).toBe(20);
		expect(resized.cancellations.map((c) => c.orderId)).toEqual(["ord-1"]);
	});

	it("emits post-only SELL exit on held YES and NO and pins immutable firstEntryFilledAtMs across partial fills", async () => {
		const entryFillAtMs = Date.parse("2026-12-31T10:00:00Z");
		const partialFillLaterMs = Date.parse("2026-12-31T21:00:00Z");
		const nowBeforeExpiry = entryFillAtMs + 11 * 3_600_000; // 21:00Z (11h held < 12h)
		const nowAfterExpiry = entryFillAtMs + 12 * 3_600_000 + 60_000; // 22:01Z (> 12h held)

		let heldToken = YES_TOKEN;
		let currentNowMs = nowBeforeExpiry;
		const exposure = (): MarketExposureRow[] => [
			{
				target_id: TARGET_ID,
				algorithm_id: WEATHER_PARITY_RUNTIME_ALGORITHM_ID,
				token_id: heldToken,
				executed_shares: 10,
				executed_usdc: 3.1,
				open_orders: 0,
				// Trap: mutable last_fill_increase_ms / lots[].a is far newer than entryFillAtMs!
				last_fill_increase_ms: partialFillLaterMs,
				lots: [
					{
						shares: 10,
						costUsdc: 3.1,
						atMs: partialFillLaterMs,
						clientOrderId: "coid-partial",
					},
				],
			},
		];

		const readFirstEntryFilledAtMs = vi.fn(async () => entryFillAtMs);
		const runtime = createWeatherParityRuntime({
			assignment: {
				assignmentId: "weather-parity:preview",
				billingAccountId: ACCOUNT_ID,
				createdByUserId: USER_ID,
				conditionId: COND_ID,
				yesTokenId: YES_TOKEN,
				noTokenId: NO_TOKEN,
				config: DEFAULT_WEATHER_PARITY_CONFIG,
			},
			targetId: TARGET_ID,
			implementationRevision: REVISION,
			facts: {
				current: () =>
					makeFacts({
						referenceLadder: {
							stationIcao: "KMIA",
							temperatureMode: "daily_high",
							localDateIso: "2026-12-31",
							unit: "F",
							brackets: [
								{ lo: null, hi: 74, mid: 0.15, halfSpread: 0.01 },
								{ lo: 75, hi: 76, mid: 0.6, halfSpread: 0.01 },
								{ lo: 77, hi: null, mid: 0.25, halfSpread: 0.01 },
							],
							observedAtMs: currentNowMs,
							receiptAtMs: currentNowMs,
						},
						yesBook: { bestBid: 0.4, bestAsk: 0.44 },
						noBook: { bestBid: 0.56, bestAsk: 0.6 },
						yesBookObservedAtMs: currentNowMs,
						noBookObservedAtMs: currentNowMs,
					}),
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => exposure(),
			readFirstEntryFilledAtMs,
			slotCapacityUsd: () => 20,
			now: () => currentNowMs,
		});

		// YES held -> post-only SELL on weather_parity_exit
		await runtime.refreshAccount();
		expect(readFirstEntryFilledAtMs).toHaveBeenCalledWith({
			tokenId: YES_TOKEN,
		});
		const yesExit = await runtime.decide({
			correlationId: "exit-yes",
			nowMs: currentNowMs,
			ownOrders: [],
		});
		expect(yesExit.status).toBe("ready");
		expect(yesExit.reason).toBe("exit_quote_placed");
		expect(yesExit.takes).toBeUndefined();
		expect(yesExit.orders).toHaveLength(1);
		expect(yesExit.orders[0]).toMatchObject({
			tokenId: YES_TOKEN,
			side: "SELL",
			outcome: "YES",
			positionBranch: "weather_parity_exit",
			shares: 10,
		});

		// Past 12h from immutable MIN BUY fill -> exit_window_expired_hold (even though lots[].a is newer!)
		currentNowMs = nowAfterExpiry;
		const expired = await runtime.decide({
			correlationId: "exit-expired",
			nowMs: currentNowMs,
			ownOrders: [
				{
					orderId: "sell-1",
					tokenId: YES_TOKEN,
					side: "SELL",
					limitPrice: yesExit.orders[0]?.limitPrice ?? 0.45,
					shares: 10,
					level: 0,
					placedAtMs: nowBeforeExpiry,
				},
			],
		});
		expect(expired.reason).toBe("exit_window_expired_hold");
		expect(expired.orders).toEqual([]);
		expect(expired.cancellations.map((c) => c.orderId)).toEqual(["sell-1"]);

		// NO held -> post-only SELL on weather_parity_exit
		heldToken = NO_TOKEN;
		currentNowMs = nowBeforeExpiry;
		await runtime.refreshAccount();
		const noExit = await runtime.decide({
			correlationId: "exit-no",
			nowMs: currentNowMs,
			ownOrders: [],
		});
		expect(noExit.status).toBe("ready");
		expect(noExit.reason).toBe("exit_quote_placed");
		expect(noExit.orders[0]).toMatchObject({
			tokenId: NO_TOKEN,
			side: "SELL",
			outcome: "NO",
			positionBranch: "weather_parity_exit",
			shares: 10,
		});
	});

	it("cancels all orders when umaDisputed or pendingReview is true", async () => {
		const nowMs = Date.parse("2026-12-31T14:00:00Z");
		const runtime = createWeatherParityRuntime({
			assignment: {
				assignmentId: "weather-parity:preview",
				billingAccountId: ACCOUNT_ID,
				createdByUserId: USER_ID,
				conditionId: COND_ID,
				yesTokenId: YES_TOKEN,
				noTokenId: NO_TOKEN,
				config: DEFAULT_WEATHER_PARITY_CONFIG,
			},
			targetId: TARGET_ID,
			implementationRevision: REVISION,
			facts: {
				current: () => makeFacts({ umaDisputed: true }),
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => [],
			slotCapacityUsd: () => 20,
			now: () => nowMs,
		});

		const dec = await runtime.decide({
			correlationId: "dispute-1",
			nowMs,
			ownOrders: [
				{
					orderId: "ord-open",
					tokenId: YES_TOKEN,
					side: "BUY",
					limitPrice: 0.31,
					shares: 10,
					level: 0,
					placedAtMs: nowMs - 1000,
				},
			],
		});
		expect(dec.status).toBe("blocked");
		expect(dec.reason).toBe("pending_dispute_review");
		expect(dec.orders).toEqual([]);
		expect(dec.cancellations.map((c) => c.orderId)).toEqual(["ord-open"]);
	});
});

describe("weather-parity lane, shared scanner cache, control-runtime, and contracts", () => {
	it("registers poly.weather-parity in self-managed ledger constants and contracts (17 defaults, <0.96 cap)", () => {
		expect(isSelfManagedQuoteAlgorithmId("poly.weather-parity")).toBe(true);
		expect(ALLOWED_QUOTE_POSITION_BRANCHES.has("weather_parity_maker")).toBe(
			true,
		);
		expect(ALLOWED_QUOTE_POSITION_BRANCHES.has("weather_parity_exit")).toBe(
			true,
		);

		const parsedCfg = WeatherParityPlannerConfigSchema.parse({});
		expect(parsedCfg).toEqual(DEFAULT_WEATHER_PARITY_CONFIG);
		expect(Object.keys(parsedCfg)).toHaveLength(17);
		expect(() =>
			WeatherParityPlannerConfigSchema.parse({ maxEntryPrice: 0.96 }),
		).toThrow();

		const parsedPolicy = WeatherParityControlPolicySchema.parse({
			market: { kind: "weather_parity_ranked_universe" },
			config: {},
			maxMarkets: 4,
			risk: {
				nightLossStopUsd: 25,
				lossBudgetUsd: 50,
				maxOpenCostUsd: 100,
				maxMarketCostUsd: 20,
			},
		});
		expect(parsedPolicy.maxMarkets).toBe(4);

		const mapped = mapMakerControlRow(
			{
				environment: "preview",
				algorithm_id: "poly.weather-parity",
				desired_enabled: 1,
				revision: 1,
				config: parsedPolicy,
				risk_start: "2026-12-31T00:00:00.000Z",
				observed_revision: 1,
				leader_epoch: 1,
				build_sha: REVISION,
				planner_digest: WEATHER_PARITY_PLANNER_DIGEST,
				stop_status: "ENABLED",
				observed_at: "2026-12-31T14:00:00.000Z",
			},
			Date.parse("2026-12-31T14:00:05.000Z"),
		);
		expect(mapped.assignmentId).toBe("weather-parity:preview");
		expect(mapped.configStatus).toBe("available");
	});

	it("shares one cached Gamma universe read across metar-weather-scanner and weather-parity-scanner", async () => {
		const read = vi.fn(async () => ({
			items: [
				{
					conditionId: COND_ID,
					eventId: "ev-1",
					eventSlug: "highest-temperature-in-miami-on-december-31-2026",
					stationIcao: "KMIA",
					stationUtcOffsetMin: -300,
					bracketLabel: "75-76°F",
					unit: "F" as const,
					bracketMinInclusive: 75,
					bracketMaxInclusive: 76,
					yesTokenId: YES_TOKEN,
					noTokenId: NO_TOKEN,
					tickSize: 0.01,
					minOrderShares: 5,
					closed: false,
					acceptingOrders: true,
					umaDisputed: false,
					pendingReview: false,
					dayStartUtcMs: Date.parse("2026-12-31T05:00:00Z"),
					dayEndUtcMs: Date.parse("2027-01-01T05:00:00Z"),
					liquidityUsd: 1000,
					spreadCents: 4,
					question: "75-76°F?",
					resolutionSource: "https://aviationweather.gov/api/data/metar",
					contractKind: "daily_high" as const,
				},
			],
			scanComplete: true,
			readAtMs: Date.parse("2026-12-31T14:00:00Z"),
			warnings: [],
		}));

		const nowMs = Date.parse("2026-12-31T14:00:01Z");
		const metarScanner = createMetarWeatherScannerService({
			source: { read },
			now: () => nowMs,
		});
		const parityScanner = createWeatherParityScannerService({
			reader: {
				read: async () => read(),
			},
			now: () => nowMs,
		});
		// Sanity: reusing the exact same cached reader hits source.read() once.
		const sharedRead = vi.fn(read);
		const sharedCache = (
			await import("@/bootstrap/metar-weather-scanner")
		).createCachedMetarWeatherUniverseReader({
			source: { read: sharedRead },
			now: () => nowMs,
		});
		const s1 = createMetarWeatherScannerService({
			source: { read: sharedRead },
			reader: sharedCache,
			now: () => nowMs,
		});
		const s2 = createWeatherParityScannerService({
			reader: sharedCache,
			now: () => nowMs,
		});
		const [r1, r2] = await Promise.all([
			s1.getCandidates({ held: [], liveSlots: 2, limit: 10 }),
			s2.getCandidates({ held: [], liveSlots: 2, limit: 10 }),
		]);
		expect(sharedRead).toHaveBeenCalledTimes(1);
		expect(r1.ok).toBe(true);
		expect(r2.ok).toBe(true);
		expect(metarScanner).toBeDefined();
		expect(parityScanner).toBeDefined();
	});

	it("threads dynamic guard slotCapacityUsd through startWeatherParityLane across polls (including 0 on non-admit) and respects maxEventCostUsd", async () => {
		const nowMs = Date.parse("2026-12-31T14:00:00Z");
		const capGetters: Array<() => number | null> = [];
		const started: string[] = [];
		let verdictKind: "admit" | "freeze" = "admit";
		let remainingUsd = 20;
		const cand = (id: string): WeatherParitySlotCandidate => ({
			conditionId: id,
			rank: 1,
			eventId: "ev-mia",
			eventSlug: "miami-20261231",
			stationIcao: "KMIA",
			stationTimezone: "America/New_York",
			temperatureMode: "daily_high",
			bracketLabel: "75-76°F",
			unit: "F",
			bracketMinInclusive: 75,
			bracketMaxInclusive: 76,
			yesTokenId: YES_TOKEN,
			noTokenId: NO_TOKEN,
			tickSize: 0.01,
			minOrderShares: 5,
			dayStartUtcMs: Date.parse("2026-12-31T05:00:00Z"),
			dayEndUtcMs: Date.parse("2027-01-01T05:00:00Z"),
			liquidityUsd: 1000,
			spreadCents: 4,
			question: "75-76°F?",
			umaDisputed: false,
			pendingReview: false,
		});

		const lane = startWeatherParityLane({
			billingAccountId: ACCOUNT_ID,
			assignmentId: "weather-parity:preview",
			policy: {
				market: { kind: "weather_parity_ranked_universe" },
				config: {
					...DEFAULT_WEATHER_PARITY_CONFIG,
					sizeShares: 20,
					maxEntryPrice: 0.5, // minOrderCostUsd = $10
				},
				maxMarkets: 2,
				risk: {
					nightLossStopUsd: 50,
					lossBudgetUsd: 100,
					maxOpenCostUsd: 40,
					maxMarketCostUsd: 20,
					maxEventCostUsd: 15, // Fits only 1 of the 2 brackets on ev-mia!
				},
			},
			guard: {
				refuseBeforeRead: () => null,
				read: async () => ({}),
				readingArrived: () => ({ kind: verdictKind }),
				readFailed: () => ({ kind: "admit" as const }),
				recordHalt: () => {},
				haltReason: () => null,
				slotCapUsd: () => 20,
				scopedCapacityUsd: () => ({
					allowed: true,
					remainingUsd,
					assignmentRemainingUsd: 40,
					marketOpenCostUsd: 0,
					eventOpenCostUsd: 0,
				}),
			} as never,
			getCandidates: async () => ({
				selectorVersion: "weather-parity-ranker/exact-icao",
				scanComplete: true,
				candidates: [cand("0x1"), cand("0x2")],
			}),
			startSlot: async ({ candidate, getSlotCapacityUsd }) => {
				started.push(candidate.conditionId);
				capGetters.push(getSlotCapacityUsd);
				return { stop: async () => {} };
			},
			logger: makeLogger(),
			pollMs: 60_000,
			now: () => nowMs,
		});

		await lane.pollNow();
		expect(started).toEqual(["0x1"]);
		expect(capGetters[0]?.()).toBe(15);

		// Subsequent poll shrinks remaining capacity dynamically on the live slotState object.
		remainingUsd = 7.5;
		await lane.pollNow();
		expect(capGetters[0]?.()).toBe(7.5);

		// Non-admit guard verdict drops active slot capacity to 0.
		verdictKind = "freeze";
		await lane.pollNow();
		expect(capGetters[0]?.()).toBe(0);
		await lane.stop();
	});

	it("does not overwrite an observed in-session BUY fill time with an order_observed fallback", async () => {
		const fillMs = Date.parse("2026-12-31T13:00:00Z");
		const earlierIntentMs = Date.parse("2026-12-31T01:00:00Z");
		const nowMs = Date.parse("2026-12-31T14:00:00Z");
		let exposureRows: MarketExposureRow[] = [
			{
				target_id: TARGET_ID,
				algorithm_id: WEATHER_PARITY_RUNTIME_ALGORITHM_ID,
				token_id: YES_TOKEN,
				executed_shares: 10,
				executed_usdc: 3.1,
				open_orders: 0,
			},
		];
		const runtime = createWeatherParityRuntime({
			assignment: {
				assignmentId: "weather-parity:preview",
				billingAccountId: ACCOUNT_ID,
				createdByUserId: USER_ID,
				conditionId: COND_ID,
				yesTokenId: YES_TOKEN,
				noTokenId: NO_TOKEN,
				config: DEFAULT_WEATHER_PARITY_CONFIG,
			},
			targetId: TARGET_ID,
			implementationRevision: REVISION,
			facts: {
				current: () =>
					makeFacts({
						yesBook: { bestBid: 0.4, bestAsk: 0.44 },
						noBook: { bestBid: 0.56, bestAsk: 0.6 },
						yesBookObservedAtMs: nowMs,
						noBookObservedAtMs: nowMs,
					}),
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () => exposureRows,
			readFirstEntryFilledAtMs: async () => ({
				tsMs: earlierIntentMs,
				source: "order_observed",
			}),
			slotCapacityUsd: () => 20,
			now: () => nowMs,
		});

		// First learn actual fillMs in-session via ownFills.
		const d1 = await runtime.decide({
			correlationId: "in-session-fill",
			nowMs,
			ownOrders: [],
			ownFills: [
				{
					clientOrderId: "coid-1",
					tokenId: YES_TOKEN,
					side: "BUY",
					shares: 10,
					price: 0.31,
					observedAtMs: fillMs,
					recordedAtMs: fillMs,
				},
			],
		});
		expect(d1.reason).toBe("exit_quote_placed");

		// Now refreshAccount receives an earlier intent-placement order_observed timestamp (13h ago).
		// It MUST NOT overwrite fillMs (1h ago) -> still within 12h exit window!
		exposureRows = [...exposureRows];
		await runtime.refreshAccount();
		const d2 = await runtime.decide({
			correlationId: "after-refresh",
			nowMs,
			ownOrders: [],
		});
		expect(d2.reason).toBe("exit_quote_placed");
	});

	it("threads executionMode into readFirstEntryFilledAtMs so live/paper fills stay isolated", async () => {
		const { startWeatherParityQuoteJob } = await import(
			"@/bootstrap/jobs/weather-parity-quote.job"
		);
		const readFirstEntryFilledAtMs = vi.fn(async () => null);
		const job = startWeatherParityQuoteJob({
			assignment: {
				assignmentId: "weather-parity:preview",
				billingAccountId: ACCOUNT_ID,
				createdByUserId: USER_ID,
				conditionId: COND_ID,
				yesTokenId: YES_TOKEN,
				noTokenId: NO_TOKEN,
				config: DEFAULT_WEATHER_PARITY_CONFIG,
			},
			facts: {
				current: () => makeFacts(),
				subscribe: () => () => {},
				stop: () => {},
			},
			ledger: {
				forTenant: () => ({
					marketExposure: async () => [],
				}),
				readMakerMarketExposure: async () => [
					{
						target_id: TARGET_ID,
						algorithm_id: WEATHER_PARITY_RUNTIME_ALGORITHM_ID,
						token_id: YES_TOKEN,
						executed_shares: 10,
						executed_usdc: 3.1,
						open_orders: 0,
					},
				],
				readFirstEntryFilledAtMs,
				findOpenForMakerMarket: async () => [],
				findPendingFillMarkers: async () => [],
				isMakerOrderSettled: async () => true,
				insertQuotePending: async () => {},
				markOrderId: async () => {},
				markError: async () => {},
				markCanceled: async () => {},
				updateStatus: async () => {},
				recordMakerCancelAck: async () => {},
			} as never,
			decisionWriter: {
				write: async () => {},
			} as never,
			venue: {
				placeOrder: async () => {
					throw new Error("unused");
				},
				cancelOrder: async () => ({ status: "canceled" }),
				getOrder: async () => ({ status: "not_found" }),
			},
			executionMode: "paper",
			implementationRevision: REVISION,
			slotCapacityUsd: () => 20,
			logger: makeLogger(),
		});
		await new Promise((r) => setTimeout(r, 25));
		expect(readFirstEntryFilledAtMs).toHaveBeenCalledWith(
			expect.objectContaining({
				billing_account_id: ACCOUNT_ID,
				mode: "paper",
				algorithm_id: "poly.weather-parity",
				token_id: YES_TOKEN,
			}),
		);
		await job.stop();
	});

	it("polls poly.weather-parity strictly on control-runtime using readDb and writes observations on db", async () => {
		const queries: string[] = [];
		const readQuery = vi.fn(
			async (strings: TemplateStringsArray, ...values: unknown[]) => {
				queries.push(strings.join("?") + JSON.stringify(values));
				return [];
			},
		);
		const handle = startWeatherParityControlRuntime({
			db: { execute: vi.fn(async () => []) } as never,
			readDb: { $client: readQuery } as never,
			environment: "preview",
			leaderEpoch: 1,
			buildSha: REVISION,
			current: () => true,
			ledger: {} as never,
			recoveryModes: async () => ["paper"],
			inferRealizedFillSource: () => "paper_order_receipt",
			supportsTradeLookup: () => false,
			supportsSimulatorLost: () => true,
			executor: async () => {
				throw new Error("unexpected");
			},
			bootLane: async () => undefined,
			emit: () => {},
			intervalMs: 60_000,
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(readQuery).toHaveBeenCalled();
		expect(queries[0]).toContain("poly.weather-parity");
		await handle.stop();
	});

	it("mapWeatherParityBookTop preserves raw numbers and returns null on non-number bestBidSize", async () => {
		const { mapWeatherParityBookTop } = await import(
			"@/bootstrap/jobs/weather-parity-quote.job"
		);
		expect(mapWeatherParityBookTop(0.4, 0.44, 0)).toEqual({
			bestBid: 0.4,
			bestAsk: 0.44,
			bidQueueAheadSh: 0,
		});
		expect(mapWeatherParityBookTop(0.4, 0.44, 25)).toEqual({
			bestBid: 0.4,
			bestAsk: 0.44,
			bidQueueAheadSh: 25,
		});
		const nanBook = mapWeatherParityBookTop(0.4, 0.44, Number.NaN);
		expect(nanBook).not.toBeNull();
		expect(Number.isNaN(nanBook?.bidQueueAheadSh)).toBe(true);
		expect(mapWeatherParityBookTop(0.4, 0.44, -1)).toEqual({
			bestBid: 0.4,
			bestAsk: 0.44,
			bidQueueAheadSh: -1,
		});
		expect(
			mapWeatherParityBookTop(0.4, 0.44, Number.POSITIVE_INFINITY),
		).toEqual({
			bestBid: 0.4,
			bestAsk: 0.44,
			bidQueueAheadSh: Number.POSITIVE_INFINITY,
		});
		expect(mapWeatherParityBookTop(0.4, 0.44, undefined)).toBeNull();
		expect(mapWeatherParityBookTop(0.4, 0.44, null)).toBeNull();
		expect(mapWeatherParityBookTop(0.4, 0.44, "25")).toBeNull();
	});

	it("fails closed as malformed, bumps generation, and notifies on non-number WS or REST bestBidSize", async () => {
		vi.useFakeTimers();
		vi.resetModules();

		let onBookListener: ((read: unknown) => void) | null = null;
		let resolveSlowYes: ((value: unknown) => void) | null = null;
		let slowYesPromise: Promise<unknown> | null = null;
		let yesCall = 0;
		let noCall = 0;
		const flushMicrotasks = async () => {
			for (let i = 0; i < 10; i += 1) {
				await Promise.resolve();
			}
		};

		vi.doMock("@cogni/poly-market-provider/adapters/polymarket", () => ({
			createPolymarketWsClient: () => ({
				onBook(cb: (read: unknown) => void) {
					onBookListener = cb;
					return () => {
						onBookListener = null;
					};
				},
				subscribeAsset() {},
				unsubscribeAsset() {},
				async close() {},
			}),
			createPolymarketTokenMetadataReader: () => ({
				async read() {
					return { status: "unavailable", reason: "stub" };
				},
			}),
			PolymarketClobPublicClient: class {},
		}));
		vi.doMock("@/adapters/server/market-data/kalshi-weather-feed", () => ({
			createKalshiWeatherFeed: () => ({
				subscribe: () => ({ current: () => null, stop() {} }),
				close() {},
			}),
		}));
		vi.doMock("@/bootstrap/jobs/rest-book-top", () => ({
			REST_BOOK_REFRESH_MS: 15_000,
			fetchRestBookTop: vi.fn(async (tokenId: string) => {
				if (tokenId === YES_TOKEN) {
					yesCall += 1;
					if (yesCall === 1) {
						return {
							bestBid: 0.4,
							bestAsk: 0.44,
							bestBidShares: 50,
							bestAskShares: 50,
						};
					}
					if (yesCall === 2) {
						slowYesPromise = new Promise((resolve) => {
							resolveSlowYes = resolve;
						});
						return await slowYesPromise;
					}
					return {
						bestBid: 0.4,
						bestAsk: 0.44,
						bestBidShares: "25",
						bestAskShares: 50,
					};
				}
				noCall += 1;
				if (noCall === 1) {
					return {
						bestBid: 0.56,
						bestAsk: 0.6,
						bestBidShares: 40,
						bestAskShares: 40,
					};
				}
				if (noCall === 2) {
					return {
						bestBid: 0.56,
						bestAsk: 0.6,
						bestBidShares: 99,
						bestAskShares: 99,
					};
				}
				return {
					bestBid: 0.56,
					bestAsk: 0.6,
					bestBidShares: 45,
					bestAskShares: 45,
				};
			}),
		}));

		try {
			const { createWeatherParitySources } = await import(
				"@/bootstrap/jobs/weather-parity-quote.job"
			);
			const nowMs = Date.parse("2026-12-31T14:00:00Z");
			const sources = createWeatherParitySources({
				logger: makeLogger(),
				now: () => nowMs,
			});
			const feed = sources.createFeed({
				conditionId: COND_ID,
				eventId: "ev-mia-20261231",
				eventSlug: "highest-temperature-in-miami-on-december-31-2026",
				bracketLabel: "75-76°F",
				stationIcao: "KMIA",
				stationTimezone: "America/New_York",
				temperatureMode: "daily_high",
				unit: "F",
				bracketMinInclusive: 75,
				bracketMaxInclusive: 76,
				yesTokenId: YES_TOKEN,
				noTokenId: NO_TOKEN,
				dayStartUtcMs: Date.parse("2026-12-31T05:00:00Z"),
				dayEndUtcMs: Date.parse("2027-01-01T05:00:00Z"),
				umaDisputed: false,
				pendingReview: false,
			});
			const notifications: number[] = [];
			feed.subscribe((atMs) => notifications.push(atMs));

			// Initial REST load populates both books with bidQueueAheadSh.
			await vi.advanceTimersByTimeAsync(0);
			await flushMicrotasks();
			expect(feed.current().yesBook).toEqual({
				bestBid: 0.4,
				bestAsk: 0.44,
				bidQueueAheadSh: 50,
			});
			expect(feed.current().noBook).toEqual({
				bestBid: 0.56,
				bestAsk: 0.6,
				bidQueueAheadSh: 40,
			});
			expect(notifications).toHaveLength(1);

			// WS non-number bestBidSize on NO fails closed as malformed and notifies.
			const emitBook = onBookListener as ((read: unknown) => void) | null;
			expect(emitBook).not.toBeNull();
			emitBook?.({
				status: "available",
				top: {
					tokenId: NO_TOKEN,
					bestBid: 0.56,
					bestAsk: 0.6,
					bestBidSize: undefined,
					receivedAtWallMs: nowMs + 100,
				},
			});
			expect(feed.current().noBook).toBeNull();
			expect(feed.current().noBookObservedAtMs).toBeNull();
			expect(feed.current().noBookUnavailableReason).toBe("malformed");
			expect(notifications).toHaveLength(2);

			// Trigger slow REST #2 (YES hangs, NO returns stale 99), then REST #3 (YES malformed, NO valid 45).
			await vi.advanceTimersByTimeAsync(15_000);
			await flushMicrotasks();
			expect(resolveSlowYes).not.toBeNull();
			expect(slowYesPromise).not.toBeNull();
			await vi.advanceTimersByTimeAsync(15_000);
			await flushMicrotasks();

			expect(yesCall).toBe(3);
			expect(noCall).toBe(3);
			expect(feed.current().yesBook).toBeNull();
			expect(feed.current().yesBookObservedAtMs).toBeNull();
			expect(feed.current().yesBookUnavailableReason).toBe("malformed");
			expect(feed.current().noBook).toEqual({
				bestBid: 0.56,
				bestAsk: 0.6,
				bidQueueAheadSh: 45,
			});
			const notifyCountAfterMalformed = notifications.length;
			expect(notifyCountAfterMalformed).toBeGreaterThan(2);

			// Resolving stale REST #2 MUST NOT overwrite YES malformed or newer valid NO (45)
			// because REST #3 bumped both yesBookGen and noBookGen.
			(resolveSlowYes as (value: unknown) => void)({
				bestBid: 0.4,
				bestAsk: 0.44,
				bestBidShares: 99,
				bestAskShares: 99,
			});
			await slowYesPromise;
			await flushMicrotasks();
			expect(feed.current().yesBook).toBeNull();
			expect(feed.current().yesBookUnavailableReason).toBe("malformed");
			expect(feed.current().noBook).toEqual({
				bestBid: 0.56,
				bestAsk: 0.6,
				bidQueueAheadSh: 45,
			});
			expect(notifications).toHaveLength(notifyCountAfterMalformed);

			feed.stop();
			await sources.close();
		} finally {
			vi.doUnmock("@cogni/poly-market-provider/adapters/polymarket");
			vi.doUnmock("@/adapters/server/market-data/kalshi-weather-feed");
			vi.doUnmock("@/bootstrap/jobs/rest-book-top");
			vi.resetModules();
			vi.useRealTimers();
		}
	});
});
