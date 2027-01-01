// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/algorithms/metar-lock-runtime`
 * Purpose: Unit tests for `poly.metar-lock` Slice 2: runtime decision
 *   composition (`maker_only` vs isolated `diagnostic_cross` takes),
 *   `frameCancels`, `alreadyEntered` fill overlay, lane correlated-event cap
 *   gating via `guard.scopedCapacityUsd`, `metar-weather-parser` extensions
 *   (bracket bounds, DST afternoon offset, raw observations), and
 *   `algorithm-control-handler` multi-family dispatch + prod/live hard reject.
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import {
	METAR_LOCK_ALGORITHM_ID,
	type MetarLockControlPolicy,
	PolyAlgorithmSlateSchema,
} from "@cogni/poly-node-contracts";
import { describe, expect, it, vi } from "vitest";
import {
	computeStationAfternoonUtcOffsetMin,
	extractDayMetarObservations,
	parseMetarBracketBounds,
} from "@/adapters/server/market-data/metar-weather-parser";
import {
	deriveMetarLockBookFacts,
	mapMetarLockBookTop,
} from "@/bootstrap/jobs/metar-lock-quote.job";
import {
	DEFAULT_METAR_DAILY_LOW_CONFIG,
	DEFAULT_METAR_LOCK_CONFIG,
	type MetarLockConfig,
} from "@/features/algorithms/metar-lock";
import {
	createMetarLockRuntime,
	METAR_LOCK_HEARTBEAT_INTERVAL_MS,
	METAR_LOCK_PLANNER_DIGEST,
	METAR_LOCK_POST_TROUGH_PLANNER_DIGEST,
	type MetarLockFactsFeed,
	type MetarLockMarketFacts,
	type MetarLockSlotCandidate,
	startMetarLockControlRuntime,
	startMetarLockLane,
} from "@/features/algorithms/metar-lock/runtime";
import {
	METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
	METAR_WEATHER_RANKER_VERSION,
} from "@/features/algorithms/selectors";
import {
	createAssignmentRiskGuard,
	measureAssignmentRisk,
} from "@/features/assignment-guards";
import {
	createAlgorithmApplyHandler,
	mapMakerControlRow,
} from "@/features/capability-plane/algorithm-control-handler";
import { EVENT_NAMES } from "@/shared/observability/events";
import { asCaller, currentCaller } from "@/shared/observability/pool-caller";
import { metarLockTargetId } from "@/shared/util/poly-target-id";

const IMPL_REV = "0123456789abcdef0123456789abcdef01234567";
const COND_A =
	"0x1111111111111111111111111111111111111111111111111111111111111111";
const COND_B =
	"0x2222222222222222222222222222222222222222222222222222222222222222";
const COND_C =
	"0x3333333333333333333333333333333333333333333333333333333333333333";
const BASE_NOW_MS = Date.parse("2026-12-24T17:00:00.000Z"); // 18:00 CET

function makeLogger(): LoggerPort {
	return {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		child() {
			return this;
		},
	} as unknown as LoggerPort;
}

function makeFacts(
	overrides: Partial<MetarLockMarketFacts> = {},
): MetarLockMarketFacts {
	return {
		conditionId: COND_A,
		eventId: "98765",
		eventSlug: "highest-temp-milan",
		bracketLabel: "7°C",
		unit: "C",
		bracketMinInclusive: 7,
		bracketMaxInclusive: 7,
		yesTokenId: "yes-token-a",
		noTokenId: "no-token-a",
		tickSize: 0.01,
		minOrderShares: 5,
		acceptingOrders: true,
		pendingReview: null,
		dayEndUtcMs: Date.parse("2026-12-24T23:00:00.000Z"),
		stationIcao: "LIMC",
		stationUtcOffsetMin: 60,
		metarObs: [
			{ obsAtMs: BASE_NOW_MS - 3 * 3_600_000, tempC: 7, isSpeci: false },
			{ obsAtMs: BASE_NOW_MS - 2 * 60_000, tempC: 4, isSpeci: false },
		],
		bookObservedAtMs: BASE_NOW_MS - 1_000,
		metarReceiptAtMs: BASE_NOW_MS - 2_000,
		yesBook: { bestBid: 0.9, bestAsk: 0.92 },
		noBook: { bestBid: 0.08, bestAsk: 0.1 },
		...overrides,
	};
}

function makeFactsFeed(initial: MetarLockMarketFacts | null): {
	feed: MetarLockFactsFeed;
	set(next: MetarLockMarketFacts | null): void;
} {
	let current = initial;
	return {
		feed: {
			current: () => current,
			subscribe: () => () => {},
			stop: () => {},
		},
		set: (next) => {
			current = next;
		},
	};
}

function makePolicy(
	overrides: Partial<MetarLockControlPolicy> = {},
	configOverrides: Partial<MetarLockConfig> = {},
): MetarLockControlPolicy {
	return {
		market: { kind: "metar_weather_ranked_universe" },
		maxMarkets: 4,
		config: { ...DEFAULT_METAR_LOCK_CONFIG, ...configOverrides },
		risk: {
			nightLossStopUsd: 30,
			lossBudgetUsd: 100,
			maxOpenCostUsd: 200,
			maxMarketCostUsd: 25,
			maxEventCostUsd: 40,
		},
		...overrides,
	};
}

describe("createMetarLockRuntime", () => {
	it("routes maker_only orders to post-only QuoteDecision.orders with metar_lock_maker lineage", async () => {
		const { feed } = makeFactsFeed(makeFacts());
		const targetId = metarLockTargetId(COND_A);
		const runtime = createMetarLockRuntime({
			assignment: {
				assignmentId: "metar-lock:preview",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: COND_A,
				yesTokenId: "yes-token-a",
				noTokenId: "no-token-a",
				config: DEFAULT_METAR_LOCK_CONFIG,
			},
			targetId,
			implementationRevision: IMPL_REV,
			facts: feed,
			readMarketExposure: async () => [],
			now: () => BASE_NOW_MS,
		});
		await runtime.refreshAccount();
		const dec = await runtime.decide({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-1",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [],
		});
		expect(dec.status).toBe("ready");
		expect(dec.quoting).toBe(true);
		expect(dec.orders).toHaveLength(1);
		expect(dec.orders[0]).toMatchObject({
			tokenId: "yes-token-a",
			outcome: "YES",
			side: "BUY",
			limitPrice: 0.9,
			positionBranch: "metar_lock_maker",
			placementMeta: { signalKind: "post_peak_winner_yes" },
		});
		expect(dec.takes).toBeUndefined();
		expect(dec.carry().lineage.algorithm_id).toBe(METAR_LOCK_ALGORITHM_ID);
	});

	it("isolates diagnostic_cross onto QuoteDecision.takes when enabled and hard-blocks when disallowed", async () => {
		const crossConfig: MetarLockConfig = {
			...DEFAULT_METAR_LOCK_CONFIG,
			executionMode: "diagnostic_cross",
			crossSlippageCents: 1,
		};
		const { feed } = makeFactsFeed(makeFacts());
		const targetId = metarLockTargetId(COND_A);

		const allowedRuntime = createMetarLockRuntime({
			assignment: {
				assignmentId: "metar-lock:preview",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: COND_A,
				yesTokenId: "yes-token-a",
				noTokenId: "no-token-a",
				config: crossConfig,
			},
			targetId,
			implementationRevision: IMPL_REV,
			facts: feed,
			allowDiagnosticCross: true,
			readMarketExposure: async () => [],
			now: () => BASE_NOW_MS,
		});
		await allowedRuntime.refreshAccount();
		const crossDec = await allowedRuntime.decide({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-cross",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [],
		});
		expect(crossDec.status).toBe("ready");
		expect(crossDec.quoting).toBe(false);
		expect(crossDec.orders).toEqual([]);
		expect(crossDec.takes).toHaveLength(1);
		expect(crossDec.takes?.[0]).toMatchObject({
			tokenId: "yes-token-a",
			outcome: "YES",
			limitPrice: 0.93,
		});

		const blockedRuntime = createMetarLockRuntime({
			assignment: {
				assignmentId: "metar-lock:preview",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: COND_A,
				yesTokenId: "yes-token-a",
				noTokenId: "no-token-a",
				config: crossConfig,
			},
			targetId,
			implementationRevision: IMPL_REV,
			facts: feed,
			allowDiagnosticCross: false,
			readMarketExposure: async () => [],
			now: () => BASE_NOW_MS,
		});
		await blockedRuntime.refreshAccount();
		const blockedDec = await blockedRuntime.decide({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-blocked",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [
				{
					clientOrderId: "coid-1",
					fillId: "fill-1",
					orderId: "ord-1",
					tokenId: "yes-token-a",
					level: 0,
					limitPrice: 0.9,
					shares: 5,
					placedAtMs: BASE_NOW_MS - 10_000,
				},
			],
		});
		expect(blockedDec.status).toBe("blocked");
		expect(blockedDec.reason).toBe("diagnostic_cross_disallowed");
		expect(blockedDec.orders).toEqual([]);
		expect(blockedDec.takes).toBeUndefined();
		expect(blockedDec.cancellations).toEqual([
			{
				orderId: "ord-1",
				tokenId: "yes-token-a",
				reason: "diagnostic_cross_disallowed",
			},
		]);
	});

	it("supports frameCancels on rewarm and overlays session fills as alreadyEntered", async () => {
		const { feed, set } = makeFactsFeed(makeFacts());
		const targetId = metarLockTargetId(COND_A);
		const runtime = createMetarLockRuntime({
			assignment: {
				assignmentId: "metar-lock:preview",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: COND_A,
				yesTokenId: "yes-token-a",
				noTokenId: "no-token-a",
				config: DEFAULT_METAR_LOCK_CONFIG,
			},
			targetId,
			implementationRevision: IMPL_REV,
			facts: feed,
			readMarketExposure: async () => [],
			now: () => BASE_NOW_MS,
		});
		await runtime.refreshAccount();

		// Already entered via immediate session fill overlay.
		const filledDec = await runtime.decide({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-filled",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [],
			ownFills: [
				{
					clientOrderId: "coid-fill",
					tokenId: "yes-token-a",
					shares: 5,
					costUsdc: 4.5,
					observedAtMs: BASE_NOW_MS - 500,
					recordedAtMs: null,
				},
			],
		});
		expect(filledDec.status).toBe("skipped");
		expect(filledDec.reason).toBe("already_placed");

		// Rewarm triggers synchronous frame cancel without waiting on DB.
		set(
			makeFacts({
				metarObs: [
					{ obsAtMs: BASE_NOW_MS - 3 * 3_600_000, tempC: 7, isSpeci: false },
					{ obsAtMs: BASE_NOW_MS - 2 * 60_000, tempC: 8, isSpeci: false },
				],
			}),
		);
		const cancelFrame = runtime.frameCancels({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-rewarm",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [
				{
					clientOrderId: "coid-1",
					fillId: "fill-1",
					orderId: "ord-1",
					tokenId: "yes-token-a",
					level: 0,
					limitPrice: 0.9,
					shares: 5,
					placedAtMs: BASE_NOW_MS - 5_000,
				},
			],
		});
		expect(cancelFrame?.cancellations).toEqual([
			{ orderId: "ord-1", tokenId: "yes-token-a", reason: "rewarm_cancel" },
		]);
	});

	it("exposes specific diagnostic detail on decision and record without swallowing invalid_input causes", async () => {
		const { feed, set } = makeFactsFeed(
			makeFacts({
				bookObservedAtMs: null,
				bookUnavailableReason: "no_snapshot",
				yesBook: null,
				noBook: null,
			}),
		);
		const runtime = createMetarLockRuntime({
			assignment: {
				assignmentId: "metar-lock:preview",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: COND_A,
				yesTokenId: "yes-token-a",
				noTokenId: "no-token-a",
				config: DEFAULT_METAR_LOCK_CONFIG,
			},
			targetId: metarLockTargetId(COND_A),
			implementationRevision: IMPL_REV,
			facts: feed,
			readMarketExposure: async () => [],
			now: () => BASE_NOW_MS,
		});
		await runtime.refreshAccount();

		const noSnapshot = await runtime.decide({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-no-snap",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [],
		});
		expect(noSnapshot.status).toBe("blocked");
		expect(noSnapshot.reason).toBe("invalid_input");
		expect(noSnapshot.detail).toBe("missing_book_timestamp:no_snapshot");
		expect(noSnapshot.record.detail).toBe("missing_book_timestamp:no_snapshot");

		set(
			makeFacts({
				bookObservedAtMs: null,
				bookUnavailableReason: "one_sided",
				yesBook: null,
				noBook: null,
			}),
		);
		const oneSided = await runtime.decide({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-one-sided",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [],
		});
		expect(oneSided.status).toBe("blocked");
		expect(oneSided.reason).toBe("invalid_input");
		expect(oneSided.detail).toBe("missing_book_timestamp:one_sided");
		expect(oneSided.record.detail).toBe("missing_book_timestamp:one_sided");
		expect(oneSided.signature).not.toBe(noSnapshot.signature);

		set(makeFacts({ metarObs: [] }));
		const emptyObs = await runtime.decide({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-empty-obs",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [],
		});
		expect(emptyObs.status).toBe("blocked");
		expect(emptyObs.reason).toBe("invalid_input");
		expect(emptyObs.detail).toBe("invalid_metar_obs:empty_metar_obs");
		expect(emptyObs.record.detail).toBe("invalid_metar_obs:empty_metar_obs");

		set(
			makeFacts({
				metarObs: [
					{ obsAtMs: BASE_NOW_MS - 3 * 3_600_000, tempC: 7, isSpeci: false },
					{ obsAtMs: BASE_NOW_MS - 2 * 60_000, tempC: 4, isSpeci: false },
				],
				yesBook: null,
			}),
		);
		const invalidTargetBook = await runtime.decide({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-target-book",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [],
		});
		expect(invalidTargetBook.status).toBe("blocked");
		expect(invalidTargetBook.reason).toBe("invalid_input");
		expect(invalidTargetBook.detail).toBe("invalid_target_book");
		expect(invalidTargetBook.record.detail).toBe("invalid_target_book");

		set(makeFacts({ stationIcao: "BAD" }));
		const badSchema = await runtime.decide({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-bad-schema",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [],
		});
		expect(badSchema.status).toBe("blocked");
		expect(badSchema.reason).toBe("invalid_input");
		expect(badSchema.detail).toMatch(/^input_validation_failed:stationIcao:/);
		expect(badSchema.record.detail).toBe(badSchema.detail);

		set(
			makeFacts({
				metarObs: [
					{ obsAtMs: BASE_NOW_MS - 3 * 3_600_000, tempC: 7, isSpeci: false },
					{ obsAtMs: BASE_NOW_MS - 120_000, tempC: 4, isSpeci: false },
					{ obsAtMs: BASE_NOW_MS - 60_000, tempC: 4, isSpeci: true },
				],
			}),
		);
		const speci = await runtime.decide({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-speci",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [],
		});
		expect(speci.status).toBe("skipped");
		expect(speci.reason).toBe("no_lock_signal");
		expect(speci.detail).toBe("speci_ignored");
		expect(speci.record.detail).toBe("speci_ignored");

		expect(METAR_LOCK_PLANNER_DIGEST).toBe(
			"sha256:3aa9e5f42881f28ac43ef3829dda9599e0528e3a79893bf35c68d024a90320d7",
		);
	});

	it("mapMetarLockBookTop preserves raw numbers and returns null on non-number bestBidSize", () => {
		expect(mapMetarLockBookTop(0.9, 0.92, 0)).toEqual({
			bestBid: 0.9,
			bestAsk: 0.92,
			bidQueueAheadSh: 0,
		});
		expect(mapMetarLockBookTop(0.9, 0.92, 25)).toEqual({
			bestBid: 0.9,
			bestAsk: 0.92,
			bidQueueAheadSh: 25,
		});
		const nanBook = mapMetarLockBookTop(0.9, 0.92, Number.NaN);
		expect(nanBook).not.toBeNull();
		expect(Number.isNaN(nanBook?.bidQueueAheadSh)).toBe(true);
		expect(mapMetarLockBookTop(0.9, 0.92, -1)).toEqual({
			bestBid: 0.9,
			bestAsk: 0.92,
			bidQueueAheadSh: -1,
		});
		expect(mapMetarLockBookTop(0.9, 0.92, Number.POSITIVE_INFINITY)).toEqual({
			bestBid: 0.9,
			bestAsk: 0.92,
			bidQueueAheadSh: Number.POSITIVE_INFINITY,
		});
		expect(mapMetarLockBookTop(0.9, 0.92, undefined)).toBeNull();
		expect(mapMetarLockBookTop(0.9, 0.92, null)).toBeNull();
		expect(mapMetarLockBookTop(0.9, 0.92, "25")).toBeNull();
	});

	it("deriveMetarLockBookFacts preserves per-side freshness and priority order when both sides are unavailable", () => {
		const yesOnly = deriveMetarLockBookFacts({
			yesBook: { bestBid: 0.9, bestAsk: 0.92 },
			noBook: null,
			yesBookAtMs: BASE_NOW_MS - 1_000,
			noBookAtMs: null,
			yesBookUnavailableReason: null,
			noBookUnavailableReason: "one_sided",
		});
		expect(yesOnly).toEqual({
			bookObservedAtMs: BASE_NOW_MS - 1_000,
			yesBookObservedAtMs: BASE_NOW_MS - 1_000,
			noBookObservedAtMs: null,
			bookUnavailableReason: null,
			yesBookUnavailableReason: null,
			noBookUnavailableReason: "one_sided",
			yesBook: { bestBid: 0.9, bestAsk: 0.92 },
			noBook: null,
		});

		const noOnly = deriveMetarLockBookFacts({
			yesBook: null,
			noBook: { bestBid: 0.91, bestAsk: 0.93 },
			yesBookAtMs: null,
			noBookAtMs: BASE_NOW_MS - 2_000,
			yesBookUnavailableReason: "one_sided",
			noBookUnavailableReason: null,
		});
		expect(noOnly).toEqual({
			bookObservedAtMs: BASE_NOW_MS - 2_000,
			yesBookObservedAtMs: null,
			noBookObservedAtMs: BASE_NOW_MS - 2_000,
			bookUnavailableReason: null,
			yesBookUnavailableReason: "one_sided",
			noBookUnavailableReason: null,
			yesBook: null,
			noBook: { bestBid: 0.91, bestAsk: 0.93 },
		});

		expect(
			deriveMetarLockBookFacts({
				yesBook: null,
				noBook: null,
				yesBookAtMs: null,
				noBookAtMs: null,
				yesBookUnavailableReason: "one_sided",
				noBookUnavailableReason: "crossed",
			}).bookUnavailableReason,
		).toBe("crossed");
		expect(
			deriveMetarLockBookFacts({
				yesBook: null,
				noBook: null,
				yesBookAtMs: null,
				noBookAtMs: null,
				yesBookUnavailableReason: "malformed",
				noBookUnavailableReason: "one_sided",
			}).bookUnavailableReason,
		).toBe("malformed");
		expect(
			deriveMetarLockBookFacts({
				yesBook: null,
				noBook: null,
				yesBookAtMs: null,
				noBookAtMs: null,
				yesBookUnavailableReason: "one_sided",
				noBookUnavailableReason: null,
			}).bookUnavailableReason,
		).toBe("one_sided");
		expect(
			deriveMetarLockBookFacts({
				yesBook: null,
				noBook: null,
				yesBookAtMs: null,
				noBookAtMs: null,
				yesBookUnavailableReason: null,
				noBookUnavailableReason: null,
			}).bookUnavailableReason,
		).toBe("no_snapshot");
	});

	it("quotes target side when opposite book is one-sided, isolates per-side error detail, and fences frameCancels (story.5073)", async () => {
		const yesFreshNoOneSided = deriveMetarLockBookFacts({
			yesBook: { bestBid: 0.9, bestAsk: 0.92 },
			noBook: null,
			yesBookAtMs: BASE_NOW_MS - 1_000,
			noBookAtMs: null,
			yesBookUnavailableReason: null,
			noBookUnavailableReason: "one_sided",
		});
		const { feed, set } = makeFactsFeed(
			makeFacts({
				...yesFreshNoOneSided,
			}),
		);
		const runtime = createMetarLockRuntime({
			assignment: {
				assignmentId: "metar-lock:preview",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: COND_A,
				yesTokenId: "yes-token-a",
				noTokenId: "no-token-a",
				config: DEFAULT_METAR_LOCK_CONFIG,
			},
			targetId: metarLockTargetId(COND_A),
			implementationRevision: IMPL_REV,
			facts: feed,
			readMarketExposure: async () => [],
			now: () => BASE_NOW_MS,
		});
		await runtime.refreshAccount();

		// (a) Target YES fresh + NO one-sided -> ready post-only YES order.
		const yesDec = await runtime.decide({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-yes-ok",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [],
		});
		expect(yesDec.status).toBe("ready");
		expect(yesDec.quoting).toBe(true);
		expect(yesDec.orders[0]).toMatchObject({
			tokenId: "yes-token-a",
			outcome: "YES",
			limitPrice: 0.9,
		});

		// (b) Target NO fresh + YES one-sided -> ready post-only NO order, spreadCents from noBook.
		const noFreshYesOneSided = deriveMetarLockBookFacts({
			yesBook: null,
			noBook: { bestBid: 0.91, bestAsk: 0.93 },
			yesBookAtMs: null,
			noBookAtMs: BASE_NOW_MS - 1_000,
			yesBookUnavailableReason: "one_sided",
			noBookUnavailableReason: null,
		});
		set(
			makeFacts({
				bracketLabel: "4°C",
				bracketMinInclusive: 4,
				bracketMaxInclusive: 4,
				metarObs: [
					{ obsAtMs: BASE_NOW_MS - 1_800_000, tempC: 4, isSpeci: false },
					{ obsAtMs: BASE_NOW_MS - 120_000, tempC: 5, isSpeci: false },
				],
				...noFreshYesOneSided,
			}),
		);
		const noDec = await runtime.decide({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-no-ok",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [],
		});
		expect(noDec.status).toBe("ready");
		expect(noDec.quoting).toBe(true);
		expect(noDec.spreadCents).toBe(2);
		expect(noDec.orders[0]).toMatchObject({
			tokenId: "no-token-a",
			outcome: "NO",
			limitPrice: 0.91,
		});

		// (c) Target YES one-sided + NO fresh -> missing_book_timestamp:one_sided.
		set(makeFacts({ ...noFreshYesOneSided }));
		const yesOneSided = await runtime.decide({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-yes-1s",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [],
		});
		expect(yesOneSided.status).toBe("blocked");
		expect(yesOneSided.reason).toBe("invalid_input");
		expect(yesOneSided.detail).toBe("missing_book_timestamp:one_sided");

		// Non-target reason must not leak: target NO has no_snapshot while YES is one_sided.
		set(
			makeFacts({
				bracketLabel: "4°C",
				bracketMinInclusive: 4,
				bracketMaxInclusive: 4,
				metarObs: [
					{ obsAtMs: BASE_NOW_MS - 1_800_000, tempC: 4, isSpeci: false },
					{ obsAtMs: BASE_NOW_MS - 120_000, tempC: 5, isSpeci: false },
				],
				...deriveMetarLockBookFacts({
					yesBook: null,
					noBook: null,
					yesBookAtMs: null,
					noBookAtMs: null,
					yesBookUnavailableReason: "one_sided",
					noBookUnavailableReason: null,
				}),
			}),
		);
		const noSnapshotNotLeaked = await runtime.decide({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-no-snap-no-leak",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [],
		});
		expect(noSnapshotNotLeaked.status).toBe("blocked");
		expect(noSnapshotNotLeaked.reason).toBe("invalid_input");
		expect(noSnapshotNotLeaked.detail).toBe(
			"missing_book_timestamp:no_snapshot",
		);

		// Target book stale -> stale_book_fact.
		set(
			makeFacts({
				...deriveMetarLockBookFacts({
					yesBook: { bestBid: 0.9, bestAsk: 0.92 },
					noBook: { bestBid: 0.08, bestAsk: 0.1 },
					yesBookAtMs: BASE_NOW_MS - 31_000,
					noBookAtMs: BASE_NOW_MS - 1_000,
					yesBookUnavailableReason: null,
					noBookUnavailableReason: null,
				}),
			}),
		);
		const targetStale = await runtime.decide({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-yes-stale",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [],
		});
		expect(targetStale.status).toBe("blocked");
		expect(targetStale.reason).toBe("stale_book_fact");

		// (d) frameCancels keeps resting YES order when NO goes one-sided, blocks when YES goes one-sided or stale.
		const restingYes = [
			{
				clientOrderId: "coid-yes",
				fillId: "fill-yes",
				orderId: "ord-yes",
				tokenId: "yes-token-a",
				level: 0,
				limitPrice: 0.9,
				shares: 5,
				placedAtMs: BASE_NOW_MS - 5_000,
			},
		];
		set(makeFacts({ ...yesFreshNoOneSided }));
		expect(
			runtime.frameCancels({
				nowMs: BASE_NOW_MS,
				correlationId: "corr-fc-keep",
				trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
				ownOrders: restingYes,
			}),
		).toBeNull();

		set(makeFacts({ ...noFreshYesOneSided }));
		expect(
			runtime.frameCancels({
				nowMs: BASE_NOW_MS,
				correlationId: "corr-fc-1s",
				trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
				ownOrders: restingYes,
			}),
		).toMatchObject({
			status: "blocked",
			reason: "invalid_input",
			detail: "missing_book_timestamp:one_sided",
		});

		set(
			makeFacts({
				...deriveMetarLockBookFacts({
					yesBook: { bestBid: 0.9, bestAsk: 0.92 },
					noBook: { bestBid: 0.08, bestAsk: 0.1 },
					yesBookAtMs: BASE_NOW_MS - 31_000,
					noBookAtMs: BASE_NOW_MS - 1_000,
					yesBookUnavailableReason: null,
					noBookUnavailableReason: null,
				}),
			}),
		);
		expect(
			runtime.frameCancels({
				nowMs: BASE_NOW_MS,
				correlationId: "corr-fc-stale",
				trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
				ownOrders: restingYes,
			}),
		).toMatchObject({
			status: "blocked",
			reason: "stale_book_fact",
		});

		// B1 fail-safe: SPECI + resting order + bad target book still triggers frameCancels blocked cancel.
		const speciObs = [
			{ obsAtMs: BASE_NOW_MS - 3 * 3_600_000, tempC: 7, isSpeci: false },
			{ obsAtMs: BASE_NOW_MS - 120_000, tempC: 4, isSpeci: false },
			{ obsAtMs: BASE_NOW_MS - 60_000, tempC: 4, isSpeci: true },
		];
		set(makeFacts({ metarObs: speciObs, ...noFreshYesOneSided }));
		expect(
			runtime.frameCancels({
				nowMs: BASE_NOW_MS,
				correlationId: "corr-fc-speci-1s",
				trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
				ownOrders: restingYes,
			}),
		).toMatchObject({
			status: "blocked",
			reason: "invalid_input",
			detail: "missing_book_timestamp:one_sided",
		});

		set(
			makeFacts({
				metarObs: speciObs,
				...deriveMetarLockBookFacts({
					yesBook: { bestBid: 0.9, bestAsk: 0.92 },
					noBook: { bestBid: 0.08, bestAsk: 0.1 },
					yesBookAtMs: BASE_NOW_MS - 31_000,
					noBookAtMs: BASE_NOW_MS - 1_000,
					yesBookUnavailableReason: null,
					noBookUnavailableReason: null,
				}),
			}),
		);
		expect(
			runtime.frameCancels({
				nowMs: BASE_NOW_MS,
				correlationId: "corr-fc-speci-stale",
				trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
				ownOrders: restingYes,
			}),
		).toMatchObject({
			status: "blocked",
			reason: "stale_book_fact",
		});

		set(makeFacts({ metarObs: speciObs, ...yesFreshNoOneSided }));
		expect(
			runtime.frameCancels({
				nowMs: BASE_NOW_MS,
				correlationId: "corr-fc-speci-keep",
				trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
				ownOrders: restingYes,
			}),
		).toBeNull();

		// Explicit null target reason must not fall back to bookUnavailableReason.
		set(
			makeFacts({
				bookObservedAtMs: null,
				yesBookObservedAtMs: null,
				noBookObservedAtMs: null,
				yesBook: null,
				noBook: null,
				bookUnavailableReason: "one_sided",
				yesBookUnavailableReason: null,
				noBookUnavailableReason: "one_sided",
			}),
		);
		const explicitNullTarget = await runtime.decide({
			nowMs: BASE_NOW_MS,
			correlationId: "corr-explicit-null-reason",
			trigger: { reason: "book_change", observedAtMs: BASE_NOW_MS },
			ownOrders: [],
		});
		expect(explicitNullTarget.status).toBe("blocked");
		expect(explicitNullTarget.reason).toBe("invalid_input");
		expect(explicitNullTarget.detail).toBe("missing_book_timestamp:yes");
	});
});

describe("startMetarLockLane scoped event/market caps and halt handling", () => {
	const candidate = (
		conditionId: string,
		eventId: string,
		eventSlug: string,
		rank: number,
	): MetarLockSlotCandidate => ({
		conditionId,
		rank,
		score: 10 - rank,
		eventId,
		eventSlug,
		stationIcao: "LIMC",
		stationUtcOffsetMin: 60,
		bracketLabel: "7°C",
		unit: "C",
		bracketMinInclusive: 7,
		bracketMaxInclusive: 7,
		yesTokenId: `${conditionId}-yes`,
		noTokenId: `${conditionId}-no`,
		tickSize: 0.01,
		minOrderShares: 5,
		dayStartUtcMs: BASE_NOW_MS - 12 * 3_600_000,
		dayEndUtcMs: BASE_NOW_MS + 6 * 3_600_000,
		liquidityUsd: 5_000,
		spreadCents: 2,
		question: `Temp ${conditionId}`,
		resolutionSource: "https://aviationweather.gov/api/data/metar?ids=LIMC",
		pendingReview: null,
	});

	it("skips correlated city-day siblings blocked by risk.maxEventCostUsd while admitting unrelated events", async () => {
		const policy = makePolicy(
			{ maxMarkets: 4 },
			{ sizeShares: 10, maxEntryPrice: 0.95 }, // requiredEntryCostUsd = 9.50
		);
		const reading = measureAssignmentRisk({
			nightStartMs: BASE_NOW_MS - 3_600_000,
			night: [],
			total: [
				{
					market_id: `prediction-market:polymarket:${COND_A}`,
					token_id: `${COND_A}-yes`,
					executed_usdc: 35,
					executed_shares: 40,
				},
			],
			marks: [
				{
					conditionId: COND_A,
					closed: false,
					tokens: [{ tokenId: `${COND_A}-yes` }],
					outcomePrices: [0.9],
					eventId: "98765",
					eventSlug: "highest-temp-milan",
				},
			],
			trackScopedOpenCost: true,
		});
		const guard = createAssignmentRiskGuard({
			limits: { ...policy.risk, startMs: BASE_NOW_MS - 86_400_000 },
			read: async () => reading,
		});
		const started: string[] = [];
		const stoppedSlots: string[] = [];
		const lane = startMetarLockLane({
			billingAccountId: "acct-1",
			assignmentId: "metar-lock:preview",
			policy,
			guard,
			logger: makeLogger(),
			pollMs: 60_000,
			now: () => BASE_NOW_MS,
			getCandidates: async () => ({
				selectorVersion: "metar-weather-ranker/v1",
				scanComplete: true,
				candidates: [
					// Same event via slug alias (35 + 9.5 > 40) -> skipped.
					candidate(COND_B, "", "highest-temp-milan", 1),
					// Unrelated event -> admitted.
					candidate(COND_C, "11111", "highest-temp-denver", 2),
				],
			}),
			startSlot: async ({ candidate: c }) => {
				started.push(c.conditionId);
				return {
					stop: async () => {
						stoppedSlots.push(c.conditionId);
					},
				};
			},
		});
		await lane.pollNow();
		expect(started).toEqual([COND_C]);
		expect(lane.activeConditionIds()).toEqual([COND_C]);
		await lane.stop();
		expect(stoppedSlots).toEqual([COND_C]);
	});

	it("reserves unfilled slot capacity across same-poll and subsequent-poll correlated event siblings", async () => {
		const policy = makePolicy(
			{
				maxMarkets: 4,
				risk: {
					nightLossStopUsd: 30,
					lossBudgetUsd: 100,
					maxOpenCostUsd: 200,
					maxMarketCostUsd: 25,
					maxEventCostUsd: 25,
				},
			},
			{ sizeShares: 20, maxEntryPrice: 0.95 }, // requiredEntryCostUsd = 19.00
		);
		const emptyReading = measureAssignmentRisk({
			nightStartMs: BASE_NOW_MS - 3_600_000,
			night: [],
			total: [],
			marks: [],
			trackScopedOpenCost: true,
		});
		const guard = createAssignmentRiskGuard({
			limits: { ...policy.risk, startMs: BASE_NOW_MS - 86_400_000 },
			read: async () => emptyReading,
		});
		const started: string[] = [];
		const lane = startMetarLockLane({
			billingAccountId: "acct-1",
			assignmentId: "metar-lock:preview",
			policy,
			guard,
			logger: makeLogger(),
			pollMs: 60_000,
			now: () => BASE_NOW_MS,
			getCandidates: async () => ({
				selectorVersion: "metar-weather-ranker/v1",
				scanComplete: true,
				candidates: [
					// First Milan bracket reserves $19 of the $25 maxEventCostUsd cap.
					candidate(COND_A, "98765", "highest-temp-milan", 1),
					// Correlated siblings in the same event (id match and slug alias) must wait.
					candidate(COND_B, "98765", "highest-temp-milan", 2),
					candidate(COND_C, "", "highest-temp-milan", 3),
					// Unrelated Denver event still gets admitted.
					candidate(
						"0x4444444444444444444444444444444444444444444444444444444444444444",
						"11111",
						"highest-temp-denver",
						4,
					),
				],
			}),
			startSlot: async ({ candidate: c }) => {
				started.push(c.conditionId);
				return { stop: async () => {} };
			},
		});
		await lane.pollNow();
		expect(started).toEqual([
			COND_A,
			"0x4444444444444444444444444444444444444444444444444444444444444444",
		]);
		// Subsequent poll while COND_A remains unfilled must still block siblings.
		await lane.pollNow();
		expect(started).toEqual([
			COND_A,
			"0x4444444444444444444444444444444444444444444444444444444444444444",
		]);
		await lane.stop();
	});

	it("keeps filled active slots as zero-cost transitive eventId/eventSlug bridges without double-counting", async () => {
		const policy = makePolicy(
			{
				maxMarkets: 4,
				risk: {
					nightLossStopUsd: 30,
					lossBudgetUsd: 100,
					maxOpenCostUsd: 200,
					maxMarketCostUsd: 25,
					maxEventCostUsd: 40,
				},
			},
			{ sizeShares: 20, maxEntryPrice: 0.95 }, // requiredEntryCostUsd = 19.00
		);
		let reading = measureAssignmentRisk({
			nightStartMs: BASE_NOW_MS - 3_600_000,
			night: [],
			total: [],
			marks: [],
			trackScopedOpenCost: true,
		});
		const guard = createAssignmentRiskGuard({
			limits: { ...policy.risk, startMs: BASE_NOW_MS - 86_400_000 },
			read: async () => reading,
		});
		const started: string[] = [];
		const lane = startMetarLockLane({
			billingAccountId: "acct-1",
			assignmentId: "metar-lock:preview",
			policy,
			guard,
			logger: makeLogger(),
			pollMs: 60_000,
			now: () => BASE_NOW_MS,
			getCandidates: async () => ({
				selectorVersion: "metar-weather-ranker/v1",
				scanComplete: true,
				candidates: [
					candidate(COND_A, "98765", "highest-temp-milan", 1),
					candidate(COND_B, "", "highest-temp-milan", 2),
					candidate(COND_C, "98765", "", 3),
				],
			}),
			startSlot: async ({ candidate: c }) => {
				started.push(c.conditionId);
				return { stop: async () => {} };
			},
		});
		// Poll 1 (empty reading): COND_A + COND_B fit (19+19=38 <= 40); COND_C waits.
		await lane.pollNow();
		expect(started).toEqual([COND_A, COND_B]);

		// Poll 2: COND_A fills $19 with partial mark metadata (eventId only, no eventSlug).
		// Without COND_A's bridge edge, COND_C would miss COND_B's $19 unfilled reservation.
		reading = measureAssignmentRisk({
			nightStartMs: BASE_NOW_MS - 3_600_000,
			night: [],
			total: [
				{
					market_id: `prediction-market:polymarket:${COND_A}`,
					token_id: `${COND_A}-yes`,
					executed_usdc: 19,
					executed_shares: 20,
				},
			],
			marks: [
				{
					conditionId: COND_A,
					closed: false,
					tokens: [{ tokenId: `${COND_A}-yes` }],
					outcomePrices: [0.95],
					eventId: "98765",
				},
			],
			trackScopedOpenCost: true,
		});
		await lane.pollNow();
		expect(started).toEqual([COND_A, COND_B]);
		await lane.stop();

		// Non-double-counting check: when maxEventCostUsd = 40 and COND_A fills $19
		// on a complete mark, COND_B still fits (40 - 19 - 0 = 21 >= 19).
		const cap40Started: string[] = [];
		let cap40Reading = measureAssignmentRisk({
			nightStartMs: BASE_NOW_MS - 3_600_000,
			night: [],
			total: [],
			marks: [],
			trackScopedOpenCost: true,
		});
		const cap40Guard = createAssignmentRiskGuard({
			limits: { ...policy.risk, startMs: BASE_NOW_MS - 86_400_000 },
			read: async () => cap40Reading,
		});
		let list = [candidate(COND_A, "98765", "highest-temp-milan", 1)];
		const cap40Lane = startMetarLockLane({
			billingAccountId: "acct-1",
			assignmentId: "metar-lock:preview",
			policy,
			guard: cap40Guard,
			logger: makeLogger(),
			pollMs: 60_000,
			now: () => BASE_NOW_MS,
			getCandidates: async () => ({
				selectorVersion: "metar-weather-ranker/v1",
				scanComplete: true,
				candidates: list,
			}),
			startSlot: async ({ candidate: c }) => {
				cap40Started.push(c.conditionId);
				return { stop: async () => {} };
			},
		});
		await cap40Lane.pollNow();
		expect(cap40Started).toEqual([COND_A]);
		cap40Reading = measureAssignmentRisk({
			nightStartMs: BASE_NOW_MS - 3_600_000,
			night: [],
			total: [
				{
					market_id: `prediction-market:polymarket:${COND_A}`,
					token_id: `${COND_A}-yes`,
					executed_usdc: 19,
					executed_shares: 20,
				},
			],
			marks: [
				{
					conditionId: COND_A,
					closed: false,
					tokens: [{ tokenId: `${COND_A}-yes` }],
					outcomePrices: [0.95],
					eventId: "98765",
					eventSlug: "highest-temp-milan",
				},
			],
			trackScopedOpenCost: true,
		});
		list = [
			candidate(COND_A, "98765", "highest-temp-milan", 1),
			candidate(COND_B, "98765", "highest-temp-milan", 2),
		];
		await cap40Lane.pollNow();
		expect(cap40Started).toEqual([COND_A, COND_B]);
		await cap40Lane.stop();
	});

	it("accepts default extractDayMetarObservations output count (256) through runtime.decide", async () => {
		const startMs = Date.parse("2026-12-24T00:00:00.000Z");
		const endMs = Date.parse("2026-12-25T00:00:00.000Z");
		const records = Array.from({ length: 300 }, (_, i) => ({
			obsTime: Math.floor(startMs / 1_000) + i * 240,
			temp: 5 + (i % 4) * 0.2,
			metarType: i % 5 === 0 ? "SPECI" : "METAR",
		}));
		const obs = extractDayMetarObservations({
			dayStartUtcMs: startMs,
			dayEndUtcMs: endMs,
			fixedCadenceMinutes: new Set([0, 20, 40]),
			records,
		});
		expect(obs).toHaveLength(256);
		const lastObsMs = obs[obs.length - 1]?.obsAtMs ?? endMs - 1_000;
		const evalNowMs = lastObsMs + 60_000;
		const runtime = createMetarLockRuntime({
			assignment: {
				assignmentId: "metar-lock:preview",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: COND_A,
				yesTokenId: "yes-token-a",
				noTokenId: "no-token-a",
				config: DEFAULT_METAR_LOCK_CONFIG,
			},
			targetId: metarLockTargetId(COND_A),
			implementationRevision: IMPL_REV,
			facts: makeFactsFeed(
				makeFacts({
					metarObs: obs,
					dayEndUtcMs: endMs,
					bookObservedAtMs: evalNowMs - 1_000,
					metarReceiptAtMs: evalNowMs - 2_000,
				}),
			).feed,
			readMarketExposure: async () => [],
			now: () => evalNowMs,
		});
		await runtime.refreshAccount();
		const dec = await runtime.decide({
			nowMs: evalNowMs,
			correlationId: "corr-256-obs",
			trigger: { reason: "book_change", observedAtMs: evalNowMs },
			ownOrders: [],
		});
		expect(dec.status).not.toBe("blocked");
	});

	it("forwards warnings, pagesFetched, and eventsScanned onto poly.metar_lock.slate logs", async () => {
		const policy = makePolicy({ maxMarkets: 1 });
		const emptyReading = measureAssignmentRisk({
			nightStartMs: BASE_NOW_MS - 3_600_000,
			night: [],
			total: [],
			marks: [],
			trackScopedOpenCost: true,
		});
		const guard = createAssignmentRiskGuard({
			limits: { ...policy.risk, startMs: BASE_NOW_MS - 86_400_000 },
			read: async () => emptyReading,
		});
		const logger = makeLogger();
		const infoSpy = logger.info as ReturnType<typeof vi.fn>;
		let nextSnapshot = {
			selectorVersion: "metar-weather-ranker/v1",
			scanComplete: true,
			warnings: [] as readonly string[],
			pagesFetched: 3,
			eventsScanned: 259,
			candidates: [candidate(COND_A, "98765", "highest-temp-milan", 1)],
		};
		const lane = startMetarLockLane({
			billingAccountId: "acct-1",
			assignmentId: "metar-lock:preview",
			policy,
			guard,
			logger,
			pollMs: 60_000,
			now: () => BASE_NOW_MS,
			getCandidates: async () => nextSnapshot,
			startSlot: async () => ({ stop: async () => {} }),
		});

		await lane.pollNow();
		expect(infoSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				event: EVENT_NAMES.POLY_METAR_LOCK_SLATE,
				scan_complete: true,
				warnings: [],
				pages_fetched: 3,
				events_scanned: 259,
			}),
			"metar-lock slate refreshed",
		);

		infoSpy.mockClear();
		nextSnapshot = {
			selectorVersion: "metar-weather-ranker/v1",
			scanComplete: false,
			warnings: ["gamma_weather_http_502"],
			pagesFetched: 1,
			eventsScanned: 100,
			candidates: [],
		};
		await lane.pollNow();
		expect(infoSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				event: EVENT_NAMES.POLY_METAR_LOCK_SLATE,
				scan_complete: false,
				warnings: ["gamma_weather_http_502"],
				pages_fetched: 1,
				events_scanned: 100,
			}),
			"metar-lock slate refreshed",
		);
		await lane.stop();
	});
});

describe("metar-weather-parser extensions", () => {
	it("parses full bracket bounds including top-tail markets", () => {
		expect(parseMetarBracketBounds("7°C")).toEqual({
			unit: "C",
			minInclusive: 7,
			maxInclusive: 7,
		});
		expect(parseMetarBracketBounds("50-51°F")).toEqual({
			unit: "F",
			minInclusive: 50,
			maxInclusive: 51,
		});
		expect(parseMetarBracketBounds("4°C or below")).toEqual({
			unit: "C",
			minInclusive: null,
			maxInclusive: 4,
		});
		expect(parseMetarBracketBounds("10°C or higher")).toEqual({
			unit: "C",
			minInclusive: 10,
			maxInclusive: null,
		});
		expect(parseMetarBracketBounds("above 68°F")).toEqual({
			unit: "F",
			minInclusive: 69,
			maxInclusive: null,
		});
	});

	it("computes afternoon station UTC offset across DST transitions and fails closed on unknown ICAOs", () => {
		// Spring-forward in New York (2026-03-08): 23:00 EDT is UTC-4 (-240 min).
		expect(
			computeStationAfternoonUtcOffsetMin(
				"KLGA",
				Date.parse("2026-03-09T04:00:00.000Z"),
			),
		).toBe(-240);
		// Winter standard time in New York (2026-12-24): 23:00 EST is UTC-5 (-300 min).
		expect(
			computeStationAfternoonUtcOffsetMin(
				"KLGA",
				Date.parse("2026-12-25T05:00:00.000Z"),
			),
		).toBe(-300);
		expect(
			computeStationAfternoonUtcOffsetMin(
				"XXXX",
				Date.parse("2026-12-25T05:00:00.000Z"),
			),
		).toBeNull();
	});

	it("extracts bounded chronological routine + SPECI observations and tags off-cadence reports", () => {
		const startMs = Date.parse("2026-12-24T00:00:00.000Z");
		const endMs = Date.parse("2026-12-25T00:00:00.000Z");
		const obs = extractDayMetarObservations({
			dayStartUtcMs: startMs,
			dayEndUtcMs: endMs,
			fixedCadenceMinutes: new Set([51]),
			maxCount: 2,
			records: [
				{
					obsTime: Math.floor(Date.parse("2026-12-24T10:51:00.000Z") / 1_000),
					temp: 5,
					metarType: "METAR",
				},
				{
					obsTime: Math.floor(Date.parse("2026-12-24T11:12:00.000Z") / 1_000),
					temp: 6.2,
					metarType: "METAR", // off-cadence -> tagged isSpeci: true
				},
				{
					obsTime: Math.floor(Date.parse("2026-12-24T11:51:00.000Z") / 1_000),
					temp: 5.5,
					metarType: "SPECI",
				},
			],
		});
		expect(obs).toEqual([
			{
				obsAtMs: Date.parse("2026-12-24T11:12:00.000Z"),
				tempC: 6.2,
				isSpeci: true,
			},
			{
				obsAtMs: Date.parse("2026-12-24T11:51:00.000Z"),
				tempC: 5.5,
				isSpeci: true,
			},
		]);
	});
});

describe("algorithm-control-handler multi-family dispatch & diagnostic_cross guard", () => {
	function makeFakeTx(args: {
		connectionKinds: string[];
		controlRow?: Record<string, unknown>;
	}) {
		const queries: string[] = [];
		const tx = {
			execute: vi.fn(async (q: { queryChunks?: unknown[] }) => {
				const text = JSON.stringify(q);
				queries.push(text);
				if (text.includes("pg_advisory_xact_lock")) return [];
				if (text.includes("poly_paper_experiments")) return [];
				if (text.includes("from poly_algorithm_controls")) {
					return args.controlRow ? [args.controlRow] : [];
				}
				if (text.includes("poly_wallet_connections")) {
					return args.connectionKinds.map((kind) => ({ kind }));
				}
				if (text.includes("insert into poly_algorithm_controls")) {
					return [{ revision: 1 }];
				}
				if (text.includes("update poly_algorithm_controls")) {
					return [{ revision: 2 }];
				}
				return [];
			}),
		};
		return { tx, queries };
	}

	const ctx = {
		accountId: "acct-1",
		principalId: "user-1",
		access: { kind: "owner" as const, grantId: null },
	};

	it("maps poly.metar-lock rows with metar-lock:<env> assignmentId", () => {
		const mapped = mapMakerControlRow(
			{
				environment: "preview",
				algorithm_id: METAR_LOCK_ALGORITHM_ID,
				desired_enabled: 0,
				revision: 1,
				config: makePolicy(),
				risk_start: new Date(BASE_NOW_MS).toISOString(),
				observed_revision: null,
				leader_epoch: null,
				build_sha: null,
				stop_status: null,
				observed_at: null,
			},
			BASE_NOW_MS,
		);
		expect(mapped.assignmentId).toBe("metar-lock:preview");
		expect(mapped.configStatus).toBe("available");
	});

	it("rejects unknown metar_weather_ranked_universe version on configure", async () => {
		const { tx } = makeFakeTx({ connectionKinds: ["paper"] });
		const handler = createAlgorithmApplyHandler("preview");
		const res = await handler(
			tx as never,
			{
				billing_account_id: "acct-1",
				algorithm_id: METAR_LOCK_ALGORITHM_ID,
				action: "configure",
				expected_revision: 0,
				idempotency_key: "k-ver",
				config: makePolicy({
					market: {
						kind: "metar_weather_ranked_universe",
						version: "metar-weather-ranker/v99",
					},
				}),
			},
			ctx,
		);
		expect(res).toMatchObject({
			status: "invalid_input",
			code: "unknown_selector_version",
		});
	});

	it("enforces bidirectional daily_low/daily_high selector pairing and paper/non-prod gating on configure and enable", async () => {
		const dailyLowPolicy = {
			market: {
				kind: "metar_weather_ranked_universe" as const,
				version: METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
			},
			maxMarkets: 4,
			config: DEFAULT_METAR_DAILY_LOW_CONFIG,
			risk: {
				nightLossStopUsd: 30,
				lossBudgetUsd: 100,
				maxOpenCostUsd: 200,
				maxMarketCostUsd: 25,
				maxEventCostUsd: 40,
			},
		};
		const previewHandler = createAlgorithmApplyHandler("preview");
		const prodHandler = createAlgorithmApplyHandler("production");

		// (a) Mismatched pairings -> selector_mode_mismatch.
		const mismatches = [
			makePolicy({
				market: {
					kind: "metar_weather_ranked_universe",
					version: METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
				},
			}),
			{
				...dailyLowPolicy,
				market: {
					kind: "metar_weather_ranked_universe" as const,
					version: METAR_WEATHER_RANKER_VERSION,
				},
			},
			{
				...dailyLowPolicy,
				market: { kind: "metar_weather_ranked_universe" as const },
			},
		];
		for (const [i, cfg] of mismatches.entries()) {
			const cfgTx = makeFakeTx({ connectionKinds: ["paper"] });
			expect(
				await previewHandler(
					cfgTx.tx as never,
					{
						billing_account_id: "acct-1",
						algorithm_id: METAR_LOCK_ALGORITHM_ID,
						action: "configure",
						expected_revision: 0,
						idempotency_key: `k-mismatch-cfg-${i}`,
						config: cfg,
					},
					ctx,
				),
			).toMatchObject({
				status: "invalid_input",
				code: "selector_mode_mismatch",
			});
		}

		// Unknown daily-low-v1 version -> unknown_selector_version.
		const unknownVerTx = makeFakeTx({ connectionKinds: ["paper"] });
		expect(
			await previewHandler(
				unknownVerTx.tx as never,
				{
					billing_account_id: "acct-1",
					algorithm_id: METAR_LOCK_ALGORITHM_ID,
					action: "configure",
					expected_revision: 0,
					idempotency_key: "k-dl-v1",
					config: {
						...dailyLowPolicy,
						market: {
							kind: "metar_weather_ranked_universe",
							version: "metar-weather-ranker/daily-low-v1",
						},
					},
				},
				ctx,
			),
		).toMatchObject({
			status: "invalid_input",
			code: "unknown_selector_version",
		});

		// Enable seeded DB row with daily_high config + daily-low selector -> selector_mode_mismatch without updating row.
		const mismatchedEnableTx = makeFakeTx({
			connectionKinds: ["paper"],
			controlRow: {
				environment: "preview",
				revision: 1,
				desired_enabled: 0,
				config: mismatches[0],
				risk_start: new Date(BASE_NOW_MS).toISOString(),
				observed_revision: 1,
				stop_status: "STOPPED",
				observation_fresh: true,
				has_wallet_connection: true,
			},
		});
		expect(
			await previewHandler(
				mismatchedEnableTx.tx as never,
				{
					billing_account_id: "acct-1",
					algorithm_id: METAR_LOCK_ALGORITHM_ID,
					action: "enable",
					expected_revision: 1,
					idempotency_key: "k-mismatch-en",
				},
				ctx,
			),
		).toMatchObject({
			status: "invalid_input",
			code: "selector_mode_mismatch",
		});
		expect(
			mismatchedEnableTx.queries.some((q) =>
				q.includes("update poly_algorithm_controls"),
			),
		).toBe(false);

		// (b) Production & non-paper wallet gates -> hard reject on configure and enable.
		const prodCfgTx = makeFakeTx({ connectionKinds: ["paper"] });
		expect(
			await prodHandler(
				prodCfgTx.tx as never,
				{
					billing_account_id: "acct-1",
					algorithm_id: METAR_LOCK_ALGORITHM_ID,
					action: "configure",
					expected_revision: 0,
					idempotency_key: "k-dl-prod-cfg",
					config: dailyLowPolicy,
				},
				ctx,
			),
		).toMatchObject({
			status: "invalid_input",
			code: "daily_low_blocked_on_production",
		});

		const liveCfgTx = makeFakeTx({ connectionKinds: ["privy_live"] });
		expect(
			await previewHandler(
				liveCfgTx.tx as never,
				{
					billing_account_id: "acct-1",
					algorithm_id: METAR_LOCK_ALGORITHM_ID,
					action: "configure",
					expected_revision: 0,
					idempotency_key: "k-dl-live-cfg",
					config: dailyLowPolicy,
				},
				ctx,
			),
		).toMatchObject({
			status: "invalid_input",
			code: "daily_low_requires_paper_venue",
		});

		const storedDailyLow = {
			environment: "production",
			revision: 1,
			desired_enabled: 0,
			config: dailyLowPolicy,
			risk_start: new Date(BASE_NOW_MS).toISOString(),
			observed_revision: 1,
			stop_status: "STOPPED",
			observation_fresh: true,
			has_wallet_connection: true,
		};
		const prodEnTx = makeFakeTx({
			connectionKinds: ["paper"],
			controlRow: storedDailyLow,
		});
		expect(
			await prodHandler(
				prodEnTx.tx as never,
				{
					billing_account_id: "acct-1",
					algorithm_id: METAR_LOCK_ALGORITHM_ID,
					action: "enable",
					expected_revision: 1,
					idempotency_key: "k-dl-prod-en",
				},
				ctx,
			),
		).toMatchObject({
			status: "invalid_input",
			code: "daily_low_blocked_on_production",
		});

		const liveEnTx = makeFakeTx({
			connectionKinds: ["privy_live"],
			controlRow: { ...storedDailyLow, environment: "preview" },
		});
		expect(
			await previewHandler(
				liveEnTx.tx as never,
				{
					billing_account_id: "acct-1",
					algorithm_id: METAR_LOCK_ALGORITHM_ID,
					action: "enable",
					expected_revision: 1,
					idempotency_key: "k-dl-live-en",
				},
				ctx,
			),
		).toMatchObject({
			status: "invalid_input",
			code: "daily_low_requires_paper_venue",
		});

		// (c) Preview + paper-only daily_low configure and enable succeed.
		const paperCfgTx = makeFakeTx({ connectionKinds: ["paper"] });
		expect(
			await previewHandler(
				paperCfgTx.tx as never,
				{
					billing_account_id: "acct-1",
					algorithm_id: METAR_LOCK_ALGORITHM_ID,
					action: "configure",
					expected_revision: 0,
					idempotency_key: "k-dl-paper-cfg",
					config: dailyLowPolicy,
				},
				ctx,
			),
		).toMatchObject({
			status: "ok",
			data: { revision: 1, status: "accepted" },
		});

		const paperEnTx = makeFakeTx({
			connectionKinds: ["paper"],
			controlRow: { ...storedDailyLow, environment: "preview" },
		});
		expect(
			await previewHandler(
				paperEnTx.tx as never,
				{
					billing_account_id: "acct-1",
					algorithm_id: METAR_LOCK_ALGORITHM_ID,
					action: "enable",
					expected_revision: 1,
					idempotency_key: "k-dl-paper-en",
				},
				ctx,
			),
		).toMatchObject({
			status: "ok",
			data: { revision: 2, status: "accepted" },
		});

		// (d) daily_high configure with version omitted (ABSENT_IS_OLD) still succeeds.
		const absentVerTx = makeFakeTx({ connectionKinds: ["paper"] });
		expect(
			await previewHandler(
				absentVerTx.tx as never,
				{
					billing_account_id: "acct-1",
					algorithm_id: METAR_LOCK_ALGORITHM_ID,
					action: "configure",
					expected_revision: 0,
					idempotency_key: "k-absent-ver",
					config: makePolicy({
						market: { kind: "metar_weather_ranked_universe" },
					}),
				},
				ctx,
			),
		).toMatchObject({
			status: "ok",
			data: { revision: 1, status: "accepted" },
		});
	});

	it("runs daily_low assignments through ALGORITHM_DEFINITIONS with post-trough digest and blocks daily_high facts", async () => {
		const morningNowMs = Date.UTC(2026, 11, 24, 10, 0, 0); // 11:00 CET
		const lowFacts = makeFacts({
			eventSlug: "lowest-temperature-in-milan-on-december-24-2026",
			bracketLabel: "1°C",
			unit: "C",
			bracketMinInclusive: 1,
			bracketMaxInclusive: 1,
			stationIcao: "LIMC",
			stationUtcOffsetMin: 60,
			dayEndUtcMs: Date.UTC(2026, 11, 24, 23, 0, 0),
			metarObs: [
				{
					obsAtMs: morningNowMs - 2 * 3_600_000,
					tempC: 1,
					isSpeci: false,
				},
				{
					obsAtMs: morningNowMs - 60_000,
					tempC: 2.2,
					isSpeci: false,
				},
			],
			bookObservedAtMs: morningNowMs - 1_000,
			yesBookObservedAtMs: morningNowMs - 1_000,
			noBookObservedAtMs: morningNowMs - 1_000,
			metarReceiptAtMs: morningNowMs - 2_000,
			yesBook: { bestBid: 0.9, bestAsk: 0.94, bidQueueAheadSh: 25 },
			noBook: { bestBid: 0.05, bestAsk: 0.1 },
			contractKind: "daily_low",
		});
		const runtime = createMetarLockRuntime({
			assignment: {
				assignmentId: "metar-lock:preview",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: COND_A,
				yesTokenId: "yes-token-a",
				noTokenId: "no-token-a",
				config: DEFAULT_METAR_DAILY_LOW_CONFIG,
			},
			targetId: metarLockTargetId(COND_A),
			implementationRevision: IMPL_REV,
			facts: makeFactsFeed(lowFacts).feed,
			readMarketExposure: async () => [],
			now: () => morningNowMs,
		});
		await runtime.refreshAccount();
		const dec = await runtime.decide({
			nowMs: morningNowMs,
			correlationId: "corr-dl-ok",
			trigger: { reason: "book_change", observedAtMs: morningNowMs },
			ownOrders: [],
		});
		expect(dec.status).toBe("ready");
		expect(dec.reason).toBe("lock_quote_placed");
		expect(dec.plannerDigest).toBe(METAR_LOCK_POST_TROUGH_PLANNER_DIGEST);
		expect(dec.orders).toHaveLength(1);
		expect(dec.orders[0]?.positionBranch).toBe("metar_lock_maker");
		expect(dec.takes).toBeUndefined();

		const badRuntime = createMetarLockRuntime({
			assignment: {
				assignmentId: "metar-lock:preview",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: COND_A,
				yesTokenId: "yes-token-a",
				noTokenId: "no-token-a",
				config: DEFAULT_METAR_DAILY_LOW_CONFIG,
			},
			targetId: metarLockTargetId(COND_A),
			implementationRevision: IMPL_REV,
			facts: makeFactsFeed({ ...lowFacts, contractKind: "daily_high" }).feed,
			readMarketExposure: async () => [],
			now: () => morningNowMs,
		});
		await badRuntime.refreshAccount();
		const badDec = await badRuntime.decide({
			nowMs: morningNowMs,
			correlationId: "corr-dl-mismatch",
			trigger: { reason: "book_change", observedAtMs: morningNowMs },
			ownOrders: [],
		});
		expect(badDec.status).toBe("blocked");
		expect(badDec.reason).toBe("contract_mode_mismatch");
	});

	it("hard-rejects diagnostic_cross on production and on live/non-paper wallets for both configure and enable", async () => {
		const crossPolicy = makePolicy({}, { executionMode: "diagnostic_cross" });

		// Configure on production -> blocked.
		const prodTx = makeFakeTx({ connectionKinds: ["paper"] });
		const prodHandler = createAlgorithmApplyHandler("production");
		expect(
			await prodHandler(
				prodTx.tx as never,
				{
					billing_account_id: "acct-1",
					algorithm_id: METAR_LOCK_ALGORITHM_ID,
					action: "configure",
					expected_revision: 0,
					idempotency_key: "k-prod-cfg",
					config: crossPolicy,
				},
				ctx,
			),
		).toMatchObject({
			status: "invalid_input",
			code: "diagnostic_cross_blocked_on_production",
		});

		// Configure on preview with live wallet -> blocked.
		const liveTx = makeFakeTx({ connectionKinds: ["privy_live"] });
		const previewHandler = createAlgorithmApplyHandler("preview");
		expect(
			await previewHandler(
				liveTx.tx as never,
				{
					billing_account_id: "acct-1",
					algorithm_id: METAR_LOCK_ALGORITHM_ID,
					action: "configure",
					expected_revision: 0,
					idempotency_key: "k-live-cfg",
					config: crossPolicy,
				},
				ctx,
			),
		).toMatchObject({
			status: "invalid_input",
			code: "diagnostic_cross_requires_paper_venue",
		});

		// Configure on preview with paper-only wallet -> allowed.
		const paperTx = makeFakeTx({ connectionKinds: ["paper"] });
		expect(
			await previewHandler(
				paperTx.tx as never,
				{
					billing_account_id: "acct-1",
					algorithm_id: METAR_LOCK_ALGORITHM_ID,
					action: "configure",
					expected_revision: 0,
					idempotency_key: "k-paper-cfg",
					config: crossPolicy,
				},
				ctx,
			),
		).toMatchObject({
			status: "ok",
			data: { revision: 1, status: "accepted" },
		});

		// Enable previously configured diagnostic_cross on production -> blocked.
		const storedControl = {
			environment: "production",
			revision: 1,
			desired_enabled: 0,
			config: crossPolicy,
			risk_start: new Date(BASE_NOW_MS).toISOString(),
			observed_revision: 1,
			stop_status: "STOPPED",
			observation_fresh: true,
			has_wallet_connection: true,
		};
		const prodEnableTx = makeFakeTx({
			connectionKinds: ["paper"],
			controlRow: storedControl,
		});
		expect(
			await prodHandler(
				prodEnableTx.tx as never,
				{
					billing_account_id: "acct-1",
					algorithm_id: METAR_LOCK_ALGORITHM_ID,
					action: "enable",
					expected_revision: 1,
					idempotency_key: "k-prod-en",
				},
				ctx,
			),
		).toMatchObject({
			status: "invalid_input",
			code: "diagnostic_cross_blocked_on_production",
		});

		// Enable previously configured diagnostic_cross after switching to live wallet -> blocked.
		const liveEnableTx = makeFakeTx({
			connectionKinds: ["privy_live"],
			controlRow: { ...storedControl, environment: "preview" },
		});
		expect(
			await previewHandler(
				liveEnableTx.tx as never,
				{
					billing_account_id: "acct-1",
					algorithm_id: METAR_LOCK_ALGORITHM_ID,
					action: "enable",
					expected_revision: 1,
					idempotency_key: "k-live-en",
				},
				ctx,
			),
		).toMatchObject({
			status: "invalid_input",
			code: "diagnostic_cross_requires_paper_venue",
		});
	});

	it("writes METAR_LOCK_POST_TROUGH_PLANNER_DIGEST for daily_low and METAR_LOCK_PLANNER_DIGEST for daily_high in control-runtime observations (story.5076 B2b)", async () => {
		const dailyLowPolicy = {
			market: {
				kind: "metar_weather_ranked_universe" as const,
				version: METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
			},
			maxMarkets: 4,
			config: DEFAULT_METAR_DAILY_LOW_CONFIG,
			risk: {
				nightLossStopUsd: 30,
				lossBudgetUsd: 100,
				maxOpenCostUsd: 200,
				maxMarketCostUsd: 25,
				maxEventCostUsd: 40,
			},
		};
		const dailyHighPolicy = makePolicy({
			market: {
				kind: "metar_weather_ranked_universe",
				version: METAR_WEATHER_RANKER_VERSION,
			},
		});
		const sqlWrites: string[] = [];
		const emitted: Array<Record<string, unknown>> = [];
		const nowIso = new Date(BASE_NOW_MS).toISOString();
		const rows = [
			{
				billing_account_id: "acct-low",
				environment: "preview",
				algorithm_id: METAR_LOCK_ALGORITHM_ID,
				desired_enabled: 1,
				revision: 3,
				enabled_revision: 3,
				config: dailyLowPolicy,
				risk_start: nowIso,
				updated_at: nowIso,
			},
			{
				billing_account_id: "acct-high",
				environment: "preview",
				algorithm_id: METAR_LOCK_ALGORITHM_ID,
				desired_enabled: 1,
				revision: 7,
				enabled_revision: 7,
				config: dailyHighPolicy,
				risk_start: nowIso,
				updated_at: nowIso,
			},
		];
		const control = startMetarLockControlRuntime({
			db: {
				execute: vi.fn(async (q: unknown) => {
					sqlWrites.push(JSON.stringify(q));
					return [];
				}),
			} as never,
			readDb: {
				$client: vi.fn(async () => rows),
			} as never,
			environment: "preview",
			leaderEpoch: 1,
			buildSha: IMPL_REV,
			current: () => true,
			ledger: {} as never,
			recoveryModes: async () => ["paper"],
			inferRealizedFillSource: () => "paper_order_receipt",
			supportsTradeLookup: () => false,
			supportsSimulatorLost: () => true,
			executor: async () => ({
				cancelOrderWithOutcome: async () => ({
					status: "cancelled" as const,
				}),
				getOrder: async () => ({ status: "not_found" as const }),
			}),
			bootLane: async () => ({ stop: async () => {} }),
			emit: (fields) => {
				emitted.push(fields);
			},
			intervalMs: 60_000,
			orphanSweepIntervalMs: 60_000,
			now: () => BASE_NOW_MS,
		});

		try {
			await vi.waitFor(() => {
				expect(
					emitted.some(
						(e) =>
							e.billing_account_id === "acct-low" &&
							e.stop_status === "ENABLED",
					),
				).toBe(true);
				expect(
					emitted.some(
						(e) =>
							e.billing_account_id === "acct-high" &&
							e.stop_status === "ENABLED",
					),
				).toBe(true);
			});

			const lowEmit = emitted.find(
				(e) =>
					e.billing_account_id === "acct-low" && e.stop_status === "ENABLED",
			);
			const highEmit = emitted.find(
				(e) =>
					e.billing_account_id === "acct-high" && e.stop_status === "ENABLED",
			);
			expect(lowEmit?.planner_digest).toBe(
				METAR_LOCK_POST_TROUGH_PLANNER_DIGEST,
			);
			expect(lowEmit?.planner_digest).toBe(
				"sha256:7c79d18e496a66c3c534b7f342fe60f2ac117cbea3257a536ae2cc184a0aa9da",
			);
			expect(highEmit?.planner_digest).toBe(METAR_LOCK_PLANNER_DIGEST);
			expect(highEmit?.planner_digest).toBe(
				"sha256:3aa9e5f42881f28ac43ef3829dda9599e0528e3a79893bf35c68d024a90320d7",
			);

			expect(
				sqlWrites.some(
					(s) =>
						s.includes("acct-low") &&
						s.includes(METAR_LOCK_POST_TROUGH_PLANNER_DIGEST),
				),
			).toBe(true);
			expect(
				sqlWrites.some(
					(s) =>
						s.includes("acct-high") && s.includes(METAR_LOCK_PLANNER_DIGEST),
				),
			).toBe(true);
		} finally {
			await control.stop();
		}
	});

	it("widens heartbeat to 10s, batches steady-state enabled observations per row digest, skips confirmed STOPPED rows, evicts deleted rows, and preserves asCaller (bug.5378)", async () => {
		expect(METAR_LOCK_HEARTBEAT_INTERVAL_MS).toBe(10_000);
		expect(METAR_LOCK_HEARTBEAT_INTERVAL_MS * 3).toBe(30_000);

		const dailyLowPolicy: MetarLockControlPolicy = {
			market: {
				kind: "metar_weather_ranked_universe",
				version: METAR_WEATHER_RANKER_DAILY_LOW_VERSION,
				maxEvents: 5,
			},
			maxMarkets: 2,
			risk: {
				nightLossStopUsd: 25,
				lossBudgetUsd: 50,
				maxOpenCostUsd: 100,
			},
			config: {
				...DEFAULT_METAR_DAILY_LOW_CONFIG,
				temperatureMode: "daily_low",
				executionMode: "maker_only",
			},
		};
		const dailyHighPolicy = makePolicy({
			market: {
				kind: "metar_weather_ranked_universe",
				version: METAR_WEATHER_RANKER_VERSION,
			},
		});
		const nowIso = new Date(BASE_NOW_MS).toISOString();
		let rows: Array<Record<string, unknown>> = [
			{
				billing_account_id: "acct-low",
				environment: "preview",
				algorithm_id: METAR_LOCK_ALGORITHM_ID,
				desired_enabled: 1,
				revision: 3,
				enabled_revision: 3,
				config: dailyLowPolicy,
				risk_start: nowIso,
				updated_at: nowIso,
			},
			{
				billing_account_id: "acct-high",
				environment: "preview",
				algorithm_id: METAR_LOCK_ALGORITHM_ID,
				desired_enabled: 1,
				revision: 7,
				enabled_revision: 7,
				config: dailyHighPolicy,
				risk_start: nowIso,
				updated_at: nowIso,
			},
			{
				billing_account_id: "acct-off",
				environment: "preview",
				algorithm_id: METAR_LOCK_ALGORITHM_ID,
				desired_enabled: 0,
				revision: 2,
				enabled_revision: null,
				config: dailyHighPolicy,
				risk_start: nowIso,
				updated_at: nowIso,
			},
		];
		const sqlWrites: string[] = [];
		const callers: string[] = [];
		let failNextWrite = false;
		const listMakerRecoveryPage = vi.fn(async () => []);
		const control = asCaller(
			"metar-lock-control-runtime",
			startMetarLockControlRuntime,
		)({
			db: {
				execute: vi.fn(async (q: unknown) => {
					callers.push(currentCaller());
					if (failNextWrite) {
						failNextWrite = false;
						throw new Error("transient_db_error");
					}
					sqlWrites.push(JSON.stringify(q));
					return [];
				}),
			} as never,
			readDb: {
				$client: vi.fn(async () => rows),
			} as never,
			environment: "preview",
			leaderEpoch: 1,
			buildSha: IMPL_REV,
			current: () => true,
			ledger: { listMakerRecoveryPage } as never,
			recoveryModes: async () => ["paper"],
			inferRealizedFillSource: () => "paper_order_receipt",
			supportsTradeLookup: () => false,
			supportsSimulatorLost: () => true,
			executor: async () => ({
				cancelOrderWithOutcome: async () => ({ status: "canceled" as const }),
				getOrder: async () => ({ status: "not_found" as const }),
			}),
			bootLane: async () => ({ stop: async () => {} }),
			emit: vi.fn(),
			intervalMs: 25,
			orphanSweepIntervalMs: 60_000,
			now: () => BASE_NOW_MS,
		});

		try {
			// Tick 1 boots both enabled lanes and confirms acct-off STOPPED once.
			await vi.waitFor(() => {
				expect(sqlWrites.length).toBeGreaterThanOrEqual(3);
			});
			expect(listMakerRecoveryPage).toHaveBeenCalledTimes(1);
			expect(callers.every((c) => c === "metar-lock-control-runtime")).toBe(
				true,
			);

			// Subsequent ticks batch both enabled lanes into 1 jsonb_to_recordset statement
			// and skip recoverStoppedOrders + writeObservation for acct-off.
			await vi.waitFor(() => {
				const batched = sqlWrites.filter((s) =>
					s.includes("jsonb_to_recordset"),
				);
				expect(batched.length).toBeGreaterThanOrEqual(2);
				const latest = batched.at(-1) ?? "";
				expect(latest).toContain("acct-low");
				expect(latest).toContain(METAR_LOCK_POST_TROUGH_PLANNER_DIGEST);
				expect(latest).toContain("acct-high");
				expect(latest).toContain(METAR_LOCK_PLANNER_DIGEST);
				expect(latest).not.toContain("acct-off");
			});
			expect(listMakerRecoveryPage).toHaveBeenCalledTimes(1);

			// Deleting acct-off evicts lastObserved (Note 1); re-inserting re-confirms STOPPED.
			const offRow = rows[2] as Record<string, unknown>;
			rows = rows.slice(0, 2);
			await new Promise((r) => setTimeout(r, 70));
			rows = [...rows, offRow];
			await vi.waitFor(() => {
				expect(listMakerRecoveryPage).toHaveBeenCalledTimes(2);
			});

			// Bumping revision re-verifies STOPPED; transient write failure retries on next tick.
			failNextWrite = true;
			rows = [
				rows[0] as Record<string, unknown>,
				rows[1] as Record<string, unknown>,
				{ ...offRow, revision: 3 },
			];
			await vi.waitFor(() => {
				expect(listMakerRecoveryPage.mock.calls.length).toBeGreaterThanOrEqual(
					4,
				);
			});
		} finally {
			await control.stop();
		}
	});

	it("strips changedAt from slateDigest so unchanged polls emit zero writes (bug.5382)", async () => {
		let slateWrites = 0;
		const writtenSlates: Array<Record<string, unknown>> = [];
		const db = {
			execute: vi.fn(async (query: unknown) => {
				const text = JSON.stringify(query);
				if (text.includes("with target as")) {
					slateWrites += 1;
					writtenSlates.push({ text });
					return [{ row_exists: true, updated: true }];
				}
				return [];
			}),
		} as unknown as Database;
		const readDb = {
			$client: async () => [
				{
					billing_account_id: "acct-1",
					environment: "preview",
					algorithm_id: METAR_LOCK_ALGORITHM_ID,
					desired_enabled: 1,
					revision: 1,
					enabled_revision: 1,
					config: makePolicy(),
					risk_start: new Date(BASE_NOW_MS - 10_000),
					updated_at: new Date(BASE_NOW_MS),
				},
			],
		} as unknown as Database;
		const baseSlate = {
			counts: { candidates: 2, eligible: 2, prepared: 0, active: 1 },
			items: [],
		};
		let report:
			| ((s: ReturnType<typeof PolyAlgorithmSlateSchema.parse>) => void)
			| undefined;
		const handle = startMetarLockControlRuntime({
			db,
			readDb,
			environment: "preview",
			leaderEpoch: 1,
			buildSha: IMPL_REV,
			current: () => true,
			ledger: {} as never,
			recoveryModes: async () => ["paper"],
			inferRealizedFillSource: () => "paper_order_receipt",
			supportsTradeLookup: () => false,
			supportsSimulatorLost: () => true,
			executor: async () => ({
				cancelOrderWithOutcome: async () => ({ status: "canceled" as const }),
				getOrder: async () => ({ status: "not_found" as const }),
			}),
			bootLane: async (_control, helpers) => {
				report = helpers.reportSlate;
				return { stop: async () => {} };
			},
			emit: vi.fn(),
			intervalMs: 600_000,
			now: () => BASE_NOW_MS,
		});
		try {
			await vi.waitFor(() => {
				expect(report).toBeDefined();
			});
			report?.(
				PolyAlgorithmSlateSchema.parse({
					...baseSlate,
					changedAt: new Date(BASE_NOW_MS).toISOString(),
				}),
			);
			await vi.waitFor(() => {
				expect(slateWrites).toBe(1);
			});

			// Identical slate content with a later changedAt must emit 0 additional writes.
			report?.(
				PolyAlgorithmSlateSchema.parse({
					...baseSlate,
					changedAt: new Date(BASE_NOW_MS + 60_000).toISOString(),
				}),
			);
			await new Promise((r) => setTimeout(r, 20));
			expect(slateWrites).toBe(1);

			// Real content change writes once with the updated changedAt.
			const changedIso = new Date(BASE_NOW_MS + 120_000).toISOString();
			report?.(
				PolyAlgorithmSlateSchema.parse({
					counts: { candidates: 3, eligible: 2, prepared: 0, active: 1 },
					items: [],
					changedAt: changedIso,
				}),
			);
			await vi.waitFor(() => {
				expect(slateWrites).toBe(2);
			});
			expect(writtenSlates.at(-1)?.text).toContain(changedIso);
		} finally {
			await handle.stop();
		}
	});
});
