// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { readFileSync } from "node:fs";
import { PolyAlgorithmIdSchema } from "@cogni/poly-node-contracts";
import { describe, expect, it } from "vitest";

import {
	ALGORITHM_DEFINITIONS,
	ALGORITHM_FAMILY_IDS,
	ALGORITHM_PLUGINS,
	classifyAlgorithmDecision,
	evaluateAlgorithm,
	getAlgorithmControlDescriptor,
	getAlgorithmPlugin,
	hashCanonical,
	LEGACY_COPY_MIRROR_ALGORITHM_IDS,
	POLY_ALGORITHM_IDS,
	type PolyAlgorithmId,
} from "@/features/algorithms";
import { DEFAULT_MACRO_PARITY_CONFIG } from "@/features/algorithms/macro-parity";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	type MarketMakerInput,
} from "@/features/algorithms/market-maker";
import { planTwoSidedQuotes } from "@/features/algorithms/market-maker/planner/plan";
import { marketMakerDecisionDetail } from "@/features/algorithms/market-maker/runtime";
import { DEFAULT_METAR_LOCK_CONFIG } from "@/features/algorithms/metar-lock";
import { DEFAULT_REWARDS_MAKER_CONFIG } from "@/features/algorithms/rewards-maker";
import { DEFAULT_WEATHER_PARITY_CONFIG } from "@/features/algorithms/weather-parity";

const CLIENT_ORDER_ID = `0x${"1".repeat(64)}`;
const IMPLEMENTATION_REVISION = "0123456789abcdef0123456789abcdef01234567";
const NOW = Date.parse("2026-10-08T02:30:00.000Z");

function lateSettleConfig() {
	return {
		levels: [0.99, 0.995],
		marginPerShare: 0.002,
		perMarketFraction: 0.1,
		allocatedCashUsdc: 100,
		resultMaxAgeSec: 60,
		bookMaxAgeSec: 5,
		maxFinalAgeSec: 300,
		tailStopRate: 0.005,
		pricingLossRate: 0.001,
		forecastResolutionHours: 2,
		forecastProvenance: "fixture",
	};
}

function marketMakerInput() {
	return {
		nowMs: NOW,
		conditionId: "condition-1",
		tokens: [],
		game: null,
		account: null,
		ownOrders: [],
	};
}

function rewardsMakerInput() {
	return {
		conditionId: "condition-1",
		yesTokenId: "yes-1",
		noTokenId: "no-1",
		tickSize: 0.01,
		acceptingOrders: true,
		minOrderUsdc: null,
		rewardsMaxSpreadCents: 4.5,
		rewardsMinSizeShares: 10,
		yesBook: { bestBid: 0.48, bestAsk: 0.52 },
		noBook: { bestBid: 0.48, bestAsk: 0.52 },
		holdings: [],
		openOrders: [],
		nowMs: NOW,
		endDateMs: NOW + 12 * 3_600_000,
		bookObservedAtMs: NOW - 1_000,
		metadataObservedAtMs: NOW - 2_000,
		accountObservedAtMs: NOW - 3_000,
	};
}

function metarLockInput() {
	return {
		conditionId: "condition-1",
		eventId: "event-1",
		eventSlug: "highest-temperature-in-milan-on-december-24-2026",
		bracketLabel: "4°C",
		unit: "C" as const,
		bracketMinInclusive: 4,
		bracketMaxInclusive: 4,
		yesTokenId: "yes-1",
		noTokenId: "no-1",
		tickSize: 0.01,
		minOrderShares: 5,
		acceptingOrders: true,
		pendingReview: null,
		dayEndUtcMs: NOW + 12 * 3_600_000,
		stationIcao: "LIMC",
		stationUtcOffsetMin: 60,
		alreadyEntered: false,
		metarObs: [{ obsAtMs: NOW - 300_000, tempC: 5, isSpeci: false }],
		nowMs: NOW,
		bookObservedAtMs: NOW - 1_000,
		metarReceiptAtMs: NOW - 1_000,
		yesBook: { bestBid: 0.08, bestAsk: 0.1 },
		noBook: { bestBid: 0.9, bestAsk: 0.92 },
		openOrders: [],
	};
}

function weatherParityInput() {
	return {
		conditionId: "condition-wp-1",
		eventId: "event-wp-1",
		eventSlug: "highest-temperature-in-austin-on-december-31-2026",
		bracketLabel: "72-73°F",
		stationIcao: "KAUS",
		temperatureMode: "daily_high" as const,
		unit: "F" as const,
		bracketMinInclusive: 72,
		bracketMaxInclusive: 73,
		yesTokenId: "yes-wp-1",
		noTokenId: "no-wp-1",
		tickSize: 0.01,
		minOrderShares: 5,
		dayStartUtcMs: NOW - 3_600_000,
		dayEndUtcMs: NOW + 20 * 3_600_000,
		preLockEndUtcMs: NOW + 8 * 3_600_000,
		referenceLadder: {
			stationIcao: "KAUS",
			temperatureMode: "daily_high" as const,
			localDateIso: "2026-12-31",
			unit: "F" as const,
			brackets: [
				{ lo: null, hi: 69, mid: 0.1, halfSpread: 0.01 },
				{ lo: 70, hi: 71, mid: 0.25, halfSpread: 0.01 },
				{ lo: 72, hi: 73, mid: 0.35, halfSpread: 0.01 },
				{ lo: 74, hi: 75, mid: 0.2, halfSpread: 0.01 },
				{ lo: 76, hi: null, mid: 0.1, halfSpread: 0.01 },
			],
			observedAtMs: NOW - 10_000,
			receiptAtMs: NOW - 5_000,
		},
		heldTokenId: null,
		heldShares: 0,
		yesShares: 0,
		noShares: 0,
		nowMs: NOW,
		acceptingOrders: true,
		umaDisputed: false,
		pendingReview: false,
		yesBook: { bestBid: 0.25, bestAsk: 0.27 },
		noBook: { bestBid: 0.73, bestAsk: 0.75 },
		yesBookObservedAtMs: NOW - 1_000,
		noBookObservedAtMs: NOW - 1_000,
		openOrders: [],
		firstEntryFilledAtMs: null,
		slotCapacityUsd: 100,
	};
}

function macroParityInput() {
	return {
		conditionId: "condition-mp-1",
		eventId: "event-mp-1",
		eventSlug: "january-inflation-us-annual-2027",
		bracketLabel: "2.6%",
		seriesTicker: "KXCPIYOY" as const,
		bracket: { op: "eq" as const, lo10: 26, hi10: 26 },
		yesTokenId: "yes-mp-1",
		noTokenId: "no-mp-1",
		tickSize: 0.01,
		minOrderShares: 5,
		polyCloseUtcMs: NOW + 10 * 24 * 3_600_000,
		kalshiCloseUtcMs: NOW + 10 * 24 * 3_600_000,
		referenceCurve: {
			seriesTicker: "KXCPIYOY" as const,
			eventTicker: "KXCPIYOY-27JAN",
			strikes: [
				{ k10: 25, yesBid: 0.68, yesAsk: 0.72 },
				{ k10: 26, yesBid: 0.43, yesAsk: 0.47 },
			],
			observedAtMs: NOW - 10_000,
			receiptAtMs: NOW - 5_000,
		},
		feeDescriptor: { r: 0.01, e: 1, to: true },
		heldTokenId: null,
		heldShares: 0,
		yesShares: 0,
		noShares: 0,
		nowMs: NOW,
		acceptingOrders: true,
		umaDisputed: false,
		pendingReview: false,
		yesBook: { bestBid: 0.17, bestAsk: 0.19 },
		noBook: { bestBid: 0.81, bestAsk: 0.83 },
		yesBookObservedAtMs: NOW - 1_000,
		noBookObservedAtMs: NOW - 1_000,
		openOrders: [],
		firstEntryFilledAtMs: null,
		slotCapacityUsd: 100,
	};
}

function familyConfig(id: PolyAlgorithmId) {
	if (id === "poly.market-maker.two-sided") return DEFAULT_MARKET_MAKER_CONFIG;
	if (id === "poly.rewards-maker") return DEFAULT_REWARDS_MAKER_CONFIG;
	if (id === "poly.metar-lock") return DEFAULT_METAR_LOCK_CONFIG;
	if (id === "poly.weather-parity") return DEFAULT_WEATHER_PARITY_CONFIG;
	if (id === "poly.macro-parity") return DEFAULT_MACRO_PARITY_CONFIG;
	return lateSettleConfig();
}

function evaluate(id: PolyAlgorithmId) {
	return evaluateAlgorithm({
		definition: ALGORITHM_DEFINITIONS[id],
		input:
			id === "poly.market-maker.two-sided"
				? marketMakerInput()
				: id === "poly.rewards-maker"
					? rewardsMakerInput()
					: id === "poly.metar-lock"
						? metarLockInput()
						: id === "poly.weather-parity"
							? weatherParityInput()
							: id === "poly.macro-parity"
								? macroParityInput()
								: {
										nowMs: NOW,
										candidates: [],
										committedCashUsdc: 0,
										tailHistory: { entered: 0, toZero: 0 },
									},
		config: familyConfig(id),
		implementationRevision: IMPLEMENTATION_REVISION,
		assignmentId: "assignment-1",
		correlationId: CLIENT_ORDER_ID,
	});
}

function allKeys(value: unknown): string[] {
	if (!value || typeof value !== "object") return [];
	if (Array.isArray(value)) return value.flatMap(allKeys);
	return Object.entries(value as Record<string, unknown>).flatMap(
		([key, nested]) => [key, ...allKeys(nested)],
	);
}

describe("Poly AlgorithmDefinition conformance", () => {
	it("is the only runtime module that imports family planners", () => {
		const registry = readFileSync(
			new URL(
				"../../../../src/features/algorithms/registry.ts",
				import.meta.url,
			),
			"utf8",
		);
		expect(registry).toContain('from "./market-maker/definition"');
		expect(registry).toContain('from "./late-settle/definition"');
		expect(registry).toContain('from "./rewards-maker/definition"');
		expect(registry).toContain('from "./metar-lock/definition"');
		expect(registry).toContain('from "./weather-parity/definition"');
		expect(registry).toContain('from "./macro-parity/definition"');
		expect(registry).not.toContain("copy-trade");
		expect(registry).not.toMatch(
			/from ["'](?:@\/)?(?:adapters|bootstrap|app|features\/trading)/,
		);
		expect(registry).not.toMatch(
			/\b(?:fetch|process\.env|Date\.now|Math\.random)\s*\(/,
		);
	});

	it("registers exactly the six current families once", () => {
		expect([...ALGORITHM_FAMILY_IDS].sort()).toEqual([
			"late-settle",
			"macro-parity",
			"market-maker",
			"metar-lock",
			"rewards-maker",
			"weather-parity",
		]);
		expect(Object.keys(ALGORITHM_PLUGINS).sort()).toEqual(
			[...ALGORITHM_FAMILY_IDS].sort(),
		);
		expect([...POLY_ALGORITHM_IDS].sort()).toEqual([
			"poly.late-settle",
			"poly.macro-parity",
			"poly.market-maker.two-sided",
			"poly.metar-lock",
			"poly.rewards-maker",
			"poly.weather-parity",
		]);
		expect(Object.keys(ALGORITHM_DEFINITIONS).sort()).toEqual(
			[...POLY_ALGORITHM_IDS].sort(),
		);
		expect(Object.isFrozen(ALGORITHM_DEFINITIONS)).toBe(true);
		for (const definition of Object.values(ALGORITHM_DEFINITIONS)) {
			expect(Object.isFrozen(definition)).toBe(true);
		}
	});

	it("does not resolve a deleted copy-mirror id as a plugin, control or definition", () => {
		expect(getAlgorithmPlugin("copy-trade")).toBeUndefined();
		for (const id of LEGACY_COPY_MIRROR_ALGORITHM_IDS) {
			expect(getAlgorithmControlDescriptor(id)).toBeUndefined();
			expect(Object.hasOwn(ALGORITHM_DEFINITIONS, id)).toBe(false);
			// Old rows read unclassified, never acting or failure by their reason alone.
			expect(
				classifyAlgorithmDecision({
					algorithmId: id,
					outcome: "skipped",
					reason: "below_market_floor",
				}),
			).toBe("unclassified");
		}
	});

	it.each(POLY_ALGORITHM_IDS)(
		"is deterministic for identical %s facts and config",
		(id) => {
			expect(evaluate(id)).toEqual(evaluate(id));
		},
	);

	it.each(POLY_ALGORITHM_IDS)(
		"fails %s closed before planning invalid facts",
		(id) => {
			const result = evaluateAlgorithm({
				definition: ALGORITHM_DEFINITIONS[id],
				input: {},
				config: familyConfig(id),
				implementationRevision: IMPLEMENTATION_REVISION,
				assignmentId: "assignment-1",
				correlationId: CLIENT_ORDER_ID,
			});
			expect(result.decision).toMatchObject({
				status: "blocked",
				reason: "invalid_input",
				orders: [],
				cancellations: [],
			});
		},
	);

	it.each(POLY_ALGORITHM_IDS)(
		"keeps %s decisions free of runtime and presentation I/O",
		(id) => {
			const keys = allKeys(evaluate(id).decision);
			for (const forbidden of [
				"provider",
				"placement",
				"order_type",
				"client_order_id",
				"market_title",
				"market_slug",
				"event_title",
				"transaction_hash",
			]) {
				expect(keys).not.toContain(forbidden);
			}
		},
	);

	it("binds the exact config hash into immutable version identity", () => {
		const definition = ALGORITHM_DEFINITIONS["poly.late-settle"];
		const base = evaluate("poly.late-settle");
		const changed = evaluateAlgorithm({
			definition,
			input: {
				nowMs: NOW,
				candidates: [],
				committedCashUsdc: 0,
				tailHistory: { entered: 0, toZero: 0 },
			},
			config: { ...lateSettleConfig(), perMarketFraction: 0.2 },
			implementationRevision: IMPLEMENTATION_REVISION,
			assignmentId: "assignment-1",
			correlationId: CLIENT_ORDER_ID,
		});
		expect(changed.lineage.config_hash).not.toBe(base.lineage.config_hash);
		expect(changed.lineage.algorithm_version_id).not.toBe(
			base.lineage.algorithm_version_id,
		);
		expect(changed.lineage.input_snapshot_id).toBe(
			base.lineage.input_snapshot_id,
		);
	});

	it("addresses the validated input envelope and returns its canonical payload", () => {
		const result = evaluate("poly.market-maker.two-sided");
		expect(result.inputSnapshot).toMatchObject({
			algorithm_id: "poly.market-maker.two-sided",
			quality: { validation: "validated" },
		});
		expect(result.lineage.input_snapshot_id).toBe(
			hashCanonical({
				algorithm_id: result.inputSnapshot.algorithm_id,
				input_contract_version: result.inputSnapshot.input_contract_version,
				canonical_input: result.inputSnapshot.canonical_input,
			}),
		);
	});

	it("binds the exact implementation revision into version identity only", () => {
		const base = evaluate("poly.late-settle");
		const changed = evaluateAlgorithm({
			definition: ALGORITHM_DEFINITIONS["poly.late-settle"],
			input: {
				nowMs: NOW,
				candidates: [],
				committedCashUsdc: 0,
				tailHistory: { entered: 0, toZero: 0 },
			},
			config: lateSettleConfig(),
			implementationRevision: "fedcba9876543210fedcba9876543210fedcba98",
			assignmentId: "assignment-1",
			correlationId: CLIENT_ORDER_ID,
		});
		expect(changed.lineage.algorithm_version_id).not.toBe(
			base.lineage.algorithm_version_id,
		);
		expect(changed.lineage.config_hash).toBe(base.lineage.config_hash);
		expect(changed.lineage.input_snapshot_id).toBe(
			base.lineage.input_snapshot_id,
		);
	});
});

describe("account read contract lists the families that write decision rows", () => {
	it("projects maker rows with their algorithm id, not as legacy (task.1791071054)", () => {
		// The tape filter still parses old copy-mirror rows (task.1791071283 deleted
		// the runtime, not the history), and every registered id.
		expect([...PolyAlgorithmIdSchema.options].sort()).toEqual(
			[...LEGACY_COPY_MIRROR_ALGORITHM_IDS, ...POLY_ALGORITHM_IDS].sort(),
		);
		for (const id of POLY_ALGORITHM_IDS) {
			expect(PolyAlgorithmIdSchema.options).toContain(id);
		}
	});
});

describe("market-maker decision detail names the stale fact (task.1791071054)", () => {
	const NOW_MS = Date.parse("2026-12-12T01:23:53.000Z");
	const tokenFacts = (tokenId: string, bookAgeMs: number) => ({
		tokenId,
		outcome: tokenId,
		book: {
			bestBid: 0.47,
			bestBidShares: 100,
			bestAsk: 0.49,
			bestAskShares: 100,
			observedAtMs: NOW_MS - bookAgeMs,
		},
		metadata: {
			tickSize: 0.01,
			minOrderShares: 5,
			minOrderUsdc: null,
			feeRateBps: 0,
			negRisk: false,
			acceptingOrders: true,
			observedAtMs: NOW_MS - 30_000,
		},
	});
	const makerInput = (bookAgesMs: [number, number]): MarketMakerInput => ({
		nowMs: NOW_MS,
		conditionId: "0xc0ffee",
		tokens: [
			tokenFacts("1001", bookAgesMs[0]),
			tokenFacts("1002", bookAgesMs[1]),
		],
		game: {
			startedAtMs: NOW_MS - 10 * 60_000,
			ended: false,
			period: "Q1",
			observedAtMs: NOW_MS - 2_000,
		},
		account: {
			holdings: [],
			foreignExposure: [],
			observedAtMs: NOW_MS - 3_000,
		},
		ownOrders: [],
	});

	it("adds each token's book age and the limit to a stale_facts detail", () => {
		const input = makerInput([1_100, 6_100]);
		const plan = planTwoSidedQuotes(input, DEFAULT_MARKET_MAKER_CONFIG);
		expect(plan).toMatchObject({ reason: "stale_facts", detail: "book" });
		expect(marketMakerDecisionDetail(input, plan)).toBe(
			"book age_ms=1100/6100 stale_after_ms=5000",
		);
	});

	it("passes any other detail through unchanged", () => {
		const input = makerInput([200, 200]);
		const plan = planTwoSidedQuotes(input, DEFAULT_MARKET_MAKER_CONFIG);
		expect(plan.reason).not.toBe("stale_facts");
		expect(marketMakerDecisionDetail(input, plan)).toBe(plan.detail);
		expect(marketMakerDecisionDetail(input, null)).toBeNull();
	});
});
