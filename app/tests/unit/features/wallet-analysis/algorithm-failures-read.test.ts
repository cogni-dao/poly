// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.account.algorithm-failures.v1` (task.1791071228): the pure parts. The maker reason
 * map covers every reason code, decision rows class correctly, and failures rank first.
 * No database.
 */
import {
	POLY_ALGORITHM_FAILURES_MAX_WINDOW_DAYS,
	PolyAccountAlgorithmFailuresQuerySchema,
} from "@cogni/poly-node-contracts";
import { describe, expect, it } from "vitest";
import {
	ALGORITHM_DEFINITIONS,
	ALGORITHM_REASON_CLASSES,
	classifyAlgorithmDecision,
} from "@/features/algorithms";
import {
	LOGIT_OSCILLATOR_CYCLE_REASONS,
	MARKET_MAKER_BLOCK_REASONS,
	MARKET_MAKER_QUOTE_REASONS,
	MARKET_MAKER_REASON_CLASSES,
	MARKET_MAKER_REFUSAL_REASONS,
	MARKET_MAKER_REWARDS_REASONS,
	MARKET_MAKER_V3_REASONS,
} from "@/features/algorithms/market-maker";
import {
	type AlgorithmFailureGroupDbRow,
	rankAlgorithmFailureRows,
	resolveAlgorithmFailuresWindow,
	totalAlgorithmFailureClasses,
} from "@/features/wallet-analysis/server/algorithm-failures-read";

const MAKER = "poly.market-maker.two-sided";

const group = (
	over: Partial<AlgorithmFailureGroupDbRow> = {},
): AlgorithmFailureGroupDbRow => ({
	mode: "live",
	outcome: "skipped",
	reason: "pair_too_dear",
	decisions: "4",
	markets: "2",
	seconds_in_state: "120.4",
	open_markets: "1",
	first_at: "2026-12-21T00:00:00.000Z",
	last_at: "2026-12-21T01:00:00.000Z",
	sample_condition_ids: ["0xaa", "0xbb"],
	scanned_rows: "40",
	scanned_since: "2026-12-21T00:00:00.000Z",
	...over,
});

describe("maker reason classes", () => {
	it("classes every maker reason code, and only those", () => {
		const all = [
			...new Set([
				...MARKET_MAKER_QUOTE_REASONS,
				...MARKET_MAKER_REFUSAL_REASONS,
				...MARKET_MAKER_BLOCK_REASONS,
				...MARKET_MAKER_REWARDS_REASONS,
				...MARKET_MAKER_V3_REASONS,
				...LOGIT_OSCILLATOR_CYCLE_REASONS,
			]),
		].sort();
		expect(Object.keys(MARKET_MAKER_REASON_CLASSES).sort()).toEqual(all);
		for (const cls of Object.values(MARKET_MAKER_REASON_CLASSES)) {
			expect(ALGORITHM_REASON_CLASSES).toContain(cls);
		}
	});

	it("marks blocked-on-facts reasons as failures and rule waits as holds", () => {
		expect(MARKET_MAKER_REASON_CLASSES.missing_facts).toBe("failure");
		expect(MARKET_MAKER_REASON_CLASSES.stale_facts).toBe("failure");
		expect(MARKET_MAKER_REASON_CLASSES.latency_too_slow).toBe("failure");
		expect(MARKET_MAKER_REASON_CLASSES.pair_too_dear).toBe("expected_hold");
		expect(MARKET_MAKER_REASON_CLASSES.extreme_odds).toBe("expected_hold");
		expect(MARKET_MAKER_REASON_CLASSES.quoted).toBe("acting");
	});

	it("is the map the registered maker definition carries", () => {
		expect(ALGORITHM_DEFINITIONS[MAKER].reasonClasses).toBe(
			MARKET_MAKER_REASON_CLASSES,
		);
	});
});

describe("classifyAlgorithmDecision", () => {
	const classify = (
		outcome: string,
		reason: string | null,
		algorithmId: string | null = MAKER,
	) => classifyAlgorithmDecision({ algorithmId, outcome, reason });

	it("uses the family map", () => {
		expect(classify("skipped", "missing_facts")).toBe("failure");
		expect(classify("skipped", "pair_too_dear")).toBe("expected_hold");
		expect(classify("placed", "quoted")).toBe("acting");
	});

	it("makes outcome error a failure whatever the reason", () => {
		expect(classify("error", "pair_too_dear")).toBe("failure");
		expect(classify("error", null, null)).toBe("failure");
	});

	it("reads an unmapped reason, an unmapped family or an unknown algorithm as unclassified", () => {
		expect(classify("skipped", "brand_new_reason")).toBe("unclassified");
		expect(
			classify("skipped", "below_min_bet", "poly.copy-mirror.min-bet"),
		).toBe("unclassified");
		expect(classify("skipped", "quoted", "poly.unknown.algo")).toBe(
			"unclassified",
		);
		expect(classify("skipped", "toString")).toBe("unclassified");
	});

	it("treats a placed decision with no reason as acting", () => {
		expect(classify("placed", null)).toBe("acting");
		expect(classify("skipped", null)).toBe("unclassified");
	});
});

describe("rankAlgorithmFailureRows", () => {
	it("ranks failures first, then unclassified, holds and acting; then by closed time", () => {
		const ranked = rankAlgorithmFailureRows(MAKER, [
			group({ reason: "quoted", outcome: "placed", seconds_in_state: "9000" }),
			group({ reason: "pair_too_dear", seconds_in_state: "5000" }),
			group({ reason: "mystery", seconds_in_state: "1" }),
			group({ reason: "stale_facts", seconds_in_state: "10" }),
			group({ reason: "missing_facts", seconds_in_state: "300" }),
		]);
		expect(ranked.map((r) => [r.class, r.reason])).toEqual([
			["failure", "missing_facts"],
			["failure", "stale_facts"],
			["unclassified", "mystery"],
			["expected_hold", "pair_too_dear"],
			["acting", "quoted"],
		]);
	});

	it("breaks equal time by open markets", () => {
		const ranked = rankAlgorithmFailureRows(MAKER, [
			group({
				reason: "stale_facts",
				seconds_in_state: "0",
				open_markets: "1",
			}),
			group({
				reason: "missing_facts",
				seconds_in_state: "0",
				open_markets: "3",
			}),
		]);
		expect(ranked[0]?.reason).toBe("missing_facts");
	});

	it("shapes numbers and caps samples at three", () => {
		const [row] = rankAlgorithmFailureRows(MAKER, [
			group({
				reason: "missing_facts",
				seconds_in_state: null,
				sample_condition_ids: ["0x1", "0x2", "0x3", "0x4"],
			}),
		]);
		expect(row).toMatchObject({
			class: "failure",
			decisions: 4,
			markets: 2,
			open_markets: 1,
			seconds_in_state: 0,
			sample_condition_ids: ["0x1", "0x2", "0x3"],
		});
	});

	it("totals only the classes present, in rank order", () => {
		const totals = totalAlgorithmFailureClasses(
			rankAlgorithmFailureRows(MAKER, [
				group({
					reason: "pair_too_dear",
					decisions: "2",
					seconds_in_state: "50",
				}),
				group({
					reason: "missing_facts",
					decisions: "3",
					seconds_in_state: "70",
				}),
				group({
					reason: "stale_facts",
					decisions: "1",
					seconds_in_state: "30",
				}),
			]),
		);
		expect(totals).toEqual([
			{
				class: "failure",
				decisions: 4,
				seconds_in_state: 100,
				open_markets: 2,
			},
			{
				class: "expected_hold",
				decisions: 2,
				seconds_in_state: 50,
				open_markets: 1,
			},
		]);
	});
});

describe("window and query bounds", () => {
	it("defaults until to now, capped at the maximum window", () => {
		const since = "2026-12-01T00:00:00.000Z";
		const now = Date.parse("2026-12-21T00:00:00.000Z");
		const { sinceMs, untilMs } = resolveAlgorithmFailuresWindow({ since }, now);
		expect(untilMs - sinceMs).toBe(
			POLY_ALGORITHM_FAILURES_MAX_WINDOW_DAYS * 86_400_000,
		);
	});

	it("refuses a window longer than 7 days and needs an algorithm id", () => {
		const base = {
			billing_account_id: "2aa53f4c-65bd-40af-8b53-b41722e39d4f",
			algorithm_id: MAKER,
			since: "2026-12-01T00:00:00.000Z",
		};
		expect(
			PolyAccountAlgorithmFailuresQuerySchema.safeParse(base).success,
		).toBe(true);
		expect(
			PolyAccountAlgorithmFailuresQuerySchema.safeParse({
				...base,
				until: "2026-12-09T00:00:00.000Z",
			}).success,
		).toBe(false);
		const { algorithm_id: _omit, ...noAlgorithm } = base;
		expect(
			PolyAccountAlgorithmFailuresQuerySchema.safeParse(noAlgorithm).success,
		).toBe(false);
	});
});
