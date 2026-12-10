// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `tests/unit/features/copy-trade/late-settle-plan`
 * Purpose: Refusal/valid-control pairs for the pure late-settle planner and the
 *   Gamma official-final translation (task.1791071059).
 * Side-effects: none
 * Links: task.1791071059, story.5038
 * @internal
 */

import {
	officialFinalWinner,
	translateSportsFinals,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { describe, expect, it } from "vitest";
import {
	joinLateSettleInput,
	splitLateSettleInput,
} from "@/features/copy-trade/late-settle/input-split";
import {
	DEFAULT_LATE_SETTLE_CONFIG,
	type LateSettleCandidate,
	type LateSettleConfig,
	planLateSettle,
} from "@/features/copy-trade/late-settle/plan";

const NOW = 1_800_000_000_000;

function config(overrides: Partial<LateSettleConfig> = {}): LateSettleConfig {
	return {
		...DEFAULT_LATE_SETTLE_CONFIG,
		allocatedCashUsdc: 1000,
		tailStopRate: 0.001,
		...overrides,
	};
}

function market(
	id: string,
	overrides: Partial<LateSettleCandidate> = {},
): LateSettleCandidate {
	return {
		conditionId: id,
		slug: `slug-${id}`,
		winningTokenId: `${id}-win`,
		losingTokenId: `${id}-lose`,
		bestAsk: 0.97,
		opportunityDepthShares: 50,
		tickSize: 0.01,
		minOrderShares: 5,
		makerFeePerShare: 0,
		bookObservedAtMs: NOW - 1_000,
		resultFact: {
			sourceId: "polymarket-gamma-sports-events",
			sourceUri: `https://gamma-api.polymarket.com/events/slug/slug-${id}`,
			eventId: `event-${id}`,
			gameId: `game-${id}`,
			winnerTokenId: `${id}-win`,
			status: "final",
			pendingReview: false,
			publishedAtMs: NOW - 600_000,
			observedAtMs: NOW - 5_000,
		},
		...overrides,
	};
}

function only(candidates: LateSettleCandidate[], cfg = config()) {
	return planLateSettle({ nowMs: NOW, candidates, config: cfg });
}

describe("planLateSettle", () => {
	it("refuses a book-only 0.97 market; the same market with an official final allocates", () => {
		const refused = only([market("a", { resultFact: null })]).rows[0];
		expect(refused).toMatchObject({
			reason: "not_eligible",
			detail: "no_official_final",
			allocation: null,
			wouldAllocate: null,
		});
		const control = only([market("a")]).rows[0];
		expect(control?.reason).toBe("allocated");
		expect(control?.resultFact?.sourceId).toBe(
			"polymarket-gamma-sports-events",
		);
		// maker: one tick below the ask, never crossing
		expect(control?.limit).toBe(0.96);
		// min(depth 50, cap 100/0.96=104, cash) = 50
		expect(control?.allocation).toEqual({ shares: 50, notionalUsdc: 48 });
	});

	it("refuses a stale result fact; a fresh one allocates", () => {
		const stale = market("a");
		const fact = stale.resultFact;
		if (!fact) throw new Error("fixture");
		expect(
			only([
				market("a", { resultFact: { ...fact, observedAtMs: NOW - 61_000 } }),
			]).rows[0],
		).toMatchObject({ reason: "invalid_facts", detail: "result_stale" });
		expect(only([stale]).rows[0]?.reason).toBe("allocated");
	});

	it("refuses an unknowable review state", () => {
		const fact = market("a").resultFact;
		if (!fact) throw new Error("fixture");
		expect(
			only([market("a", { resultFact: { ...fact, pendingReview: null } })])
				.rows[0],
		).toMatchObject({ reason: "not_eligible", detail: "review_unknown" });
	});

	it("refuses a pending-review final and a winner mismatch", () => {
		const fact = market("a").resultFact;
		if (!fact) throw new Error("fixture");
		expect(
			only([market("a", { resultFact: { ...fact, pendingReview: true } })])
				.rows[0]?.reason,
		).toBe("not_eligible");
		expect(
			only([
				market("a", { resultFact: { ...fact, winnerTokenId: "a-lose" } }),
			]).rows[0],
		).toMatchObject({
			reason: "invalid_facts",
			detail: "winner_token_mismatch",
		});
	});

	it("refuses an ask outside the 0.95–0.995 band; an in-band ask allocates", () => {
		expect(only([market("a", { bestAsk: 0.94 })]).rows[0]).toMatchObject({
			reason: "not_eligible",
			detail: "ask_out_of_band",
		});
		expect(
			only([market("a", { bestAsk: 0.999, tickSize: 0.001 })]).rows[0]?.reason,
		).toBe("not_eligible");
		expect(only([market("a", { bestAsk: 0.95 })]).rows[0]?.reason).toBe(
			"allocated",
		);
	});

	it("refuses an edge below margin; a wider edge allocates", () => {
		// 0.995 ask, 0.001 tick → limit 0.994; fee 0.002 → net 0.004 < 0.005
		const tight = market("a", {
			bestAsk: 0.995,
			tickSize: 0.001,
			makerFeePerShare: 0.002,
		});
		expect(only([tight]).rows[0]).toMatchObject({
			reason: "edge_too_small",
			detail: "below_margin",
		});
		expect(
			only([{ ...tight, makerFeePerShare: 0 }]).rows[0]?.reason,
		).toBe("allocated");
	});

	it("refuses an unknown fee and a stale book (never read as zero)", () => {
		expect(only([market("a", { makerFeePerShare: null })]).rows[0]).toMatchObject(
			{ reason: "invalid_facts", detail: "fee_unknown" },
		);
		expect(
			only([market("a", { bookObservedAtMs: NOW - 6_000 })]).rows[0],
		).toMatchObject({ reason: "invalid_facts", detail: "book_stale" });
	});

	it("exhausts shared cash across markets in rank order", () => {
		// cash 100, per-market cap 0.5 → 50 USDC each; depth 100 shares.
		const cfg = config({ allocatedCashUsdc: 100, perMarketFraction: 0.5 });
		const plan = only(
			[
				market("a", { opportunityDepthShares: 100, bestAsk: 0.96 }),
				market("b", { opportunityDepthShares: 100, bestAsk: 0.96 }),
				market("c", { opportunityDepthShares: 100, bestAsk: 0.96 }),
			],
			cfg,
		);
		expect(plan.rows.map((r) => [r.conditionId, r.reason])).toEqual([
			["a", "allocated"],
			["b", "allocated"],
			["c", "no_capacity"],
		]);
		expect(plan.allocatedUsdc).toBeLessThanOrEqual(100);
	});

	it("ranks by USDC per locked hour with a stable conditionId tie-break", () => {
		const plan = only([
			market("z", { bestAsk: 0.97 }),
			market("b", { bestAsk: 0.96 }),
			market("a", { bestAsk: 0.97 }),
		]);
		// 0.96 ask has the widest spread → first; 0.97 ties broken a before z
		expect(plan.rows.map((r) => r.conditionId)).toEqual(["b", "a", "z"]);
		const reversed = only([
			market("a", { bestAsk: 0.97 }),
			market("b", { bestAsk: 0.96 }),
			market("z", { bestAsk: 0.97 }),
		]);
		expect(reversed.rows.map((r) => r.conditionId)).toEqual(["b", "a", "z"]);
	});

	it("tail-stops every row without an approved tail rate but records wouldAllocate", () => {
		const plan = only([market("a"), market("b", { resultFact: null })], config({
			tailStopRate: null,
		}));
		const a = plan.rows.find((r) => r.conditionId === "a");
		expect(a).toMatchObject({
			reason: "tail_stop",
			allocation: null,
			wouldAllocate: { shares: 50, notionalUsdc: 48 },
		});
		expect(plan.allocatedUsdc).toBe(0);
		expect(plan.reasonCounts).toMatchObject({
			tail_stop: 1,
			not_eligible: 1,
			allocated: 0,
		});
		for (const row of plan.rows) {
			if (row.wouldAllocate) expect(row.resultFact).not.toBeNull();
		}
	});

	it("refuses below the minimum order size", () => {
		expect(only([market("a", { opportunityDepthShares: 4 })]).rows[0]).toMatchObject({
			reason: "no_capacity",
		});
	});
});

describe("late-settle input split", () => {
	it("join(split(x)) equals x and run facts stay off the hashed facts", () => {
		const input = {
			nowMs: NOW,
			candidates: [market("a"), market("b", { resultFact: null, bestAsk: null })],
		};
		const { facts, runFacts } = splitLateSettleInput(input);
		expect(joinLateSettleInput(facts, runFacts)).toEqual(input);
		const later = splitLateSettleInput({
			nowMs: NOW + 60_000,
			candidates: [
				market("a", {
					bestAsk: 0.98,
					opportunityDepthShares: 7,
					bookObservedAtMs: NOW + 59_000,
				}),
				market("b", { resultFact: null, bestAsk: 0.97 }),
			],
		});
		expect(later.facts).toEqual(facts);
		expect(JSON.stringify(facts)).not.toContain("observedAtMs");
	});
});

describe("translateSportsFinals", () => {
	const observed = NOW;
	type Ev = Parameters<typeof translateSportsFinals>[0][number];
	function event(overrides: Partial<Ev> = {}): Ev {
		return {
			id: "1",
			slug: "cbb-jax-sfl-2026-12-09",
			gameId: 74001,
			ended: true,
			period: "VFT",
			score: "82-85",
			startTime: "2026-12-10T00:30:00Z",
			finishedTimestamp: "2026-12-10T02:31:55.115239Z",
			sport: { sport: "cbb", tags: "1,101178,100639,101954" },
			teams: [{ name: "Jacksonville Dolphins" }, { name: "South Florida Bulls" }],
			markets: [
				{
					conditionId: "0xc1",
					question: "Jacksonville Dolphins vs. South Florida Bulls",
					sportsMarketType: "moneyline",
					outcomes: '["Jacksonville Dolphins", "South Florida Bulls"]',
					clobTokenIds: '["t-jax", "t-sfl"]',
					acceptingOrders: true,
					closed: false,
					orderPriceMinTickSize: 0.001,
					orderMinSize: 5,
					feesEnabled: true,
					feeSchedule: { takerOnly: true },
					umaResolutionStatus: "proposed",
				},
			],
			...overrides,
		};
	}

	it("maps the higher score (teams order) to the exact winner token", () => {
		const [c] = translateSportsFinals([event()], observed);
		expect(c?.refusal).toBeNull();
		expect(c?.fact).toMatchObject({
			winnerTokenId: "t-sfl",
			winnerName: "South Florida Bulls",
			sport: "cbb",
			pendingReview: false,
			publishedAtMs: Date.parse("2026-12-10T02:31:55.115239Z"),
			observedAtMs: observed,
		});
		expect(c?.makerFeePerShare).toBe(0);
	});

	it("officialFinalWinner is pure over the game state", () => {
		const state = {
			teams: ["A", "B"],
			period: "VFT",
			ended: true,
			score: "3-1",
			startedAt: "2026-12-10T00:00:00Z",
			finishedAt: "2026-12-10T02:00:00Z",
			sport: "nhl",
		};
		expect(officialFinalWinner(state)).toEqual({
			kind: "final",
			winnerName: "A",
			finishedAtMs: Date.parse("2026-12-10T02:00:00Z"),
		});
		expect(officialFinalWinner({ ...state, sport: null })).toEqual({
			kind: "refused",
			refusal: "sport_unsupported",
		});
		expect(officialFinalWinner({ ...state, score: "2-2" })).toMatchObject({
			refusal: "draw",
		});
	});

	it("names no token for a market without an official final", () => {
		const [c] = translateSportsFinals(
			[event({ ended: false, period: "Q4" })],
			observed,
		);
		expect(c).toMatchObject({
			fact: null,
			winningTokenId: null,
			losingTokenId: null,
		});
	});

	it("maps the first-listed team when it has the higher score", () => {
		const [c] = translateSportsFinals([event({ score: "85-82" })], observed);
		expect(c?.fact).toMatchObject({
			winnerTokenId: "t-jax",
			winnerName: "Jacksonville Dolphins",
		});
		expect(c?.losingTokenId).toBe("t-sfl");
	});

	it("refuses a multi-day cricket draw shaped like cricshield-wea-tig (576-580)", () => {
		const cricket = event({
			slug: "cricshield-wea-tig-2026-11-22",
			period: "FT",
			score: "576-580",
			sport: { sport: "cricshield", tags: "1,100639,517,102817" },
			teams: [{ name: "Western Australia" }, { name: "Tasmania Tigers" }],
			markets: [
				{
					conditionId: "0xcr",
					question: "Will Tasmania Tigers win?",
					groupItemTitle: "Tasmania Tigers",
					sportsMarketType: "moneyline",
					outcomes: '["Yes", "No"]',
					clobTokenIds: '["tig-yes", "tig-no"]',
					acceptingOrders: true,
					closed: false,
					umaResolutionStatus: "proposed",
				},
			],
		});
		expect(translateSportsFinals([cricket], observed)[0]).toMatchObject({
			fact: null,
			refusal: "sport_unsupported",
		});
	});

	it("derives review state: dispute → true, no UMA status → null", () => {
		const disputed = event();
		(disputed.markets[0] as Record<string, unknown>).umaResolutionStatus =
			"disputed";
		expect(
			translateSportsFinals([disputed], observed)[0]?.fact?.pendingReview,
		).toBe(true);
		const unknown = event();
		delete (unknown.markets[0] as Record<string, unknown>).umaResolutionStatus;
		expect(
			translateSportsFinals([unknown], observed)[0]?.fact?.pendingReview,
		).toBeNull();
	});

	it("maps three-way soccer team legs exactly, refuses the draw leg and possible extra time", () => {
		const legs = event({
			slug: "uel-hbs-juv-2026-12-10",
			score: "1-5",
			startTime: "2026-12-10T17:45:00Z",
			finishedTimestamp: "2026-12-10T19:39:38Z",
			sport: { sport: "uel", tags: "1,100639,101787,100350" },
			teams: [{ name: "Hapoel" }, { name: "Juventus FC" }],
			markets: [
				["0xh", "Will Hapoel win on 2026-12-10?", "Hapoel", "h"],
				[
					"0xd",
					"Will Hapoel vs. Juventus FC end in a draw?",
					"Draw (Hapoel vs. Juventus FC)",
					"d",
				],
				["0xj", "Will Juventus FC win on 2026-12-10?", "Juventus FC", "j"],
			].map(([conditionId, question, groupItemTitle, t]) => ({
				conditionId: conditionId as string,
				question,
				groupItemTitle,
				sportsMarketType: "moneyline",
				outcomes: '["Yes", "No"]',
				clobTokenIds: `["${t}-yes", "${t}-no"]`,
				acceptingOrders: true,
				closed: false,
				feesEnabled: false,
			})),
		});
		const out = translateSportsFinals([legs], observed);
		expect(
			out.map((c) => [c.conditionId, c.fact?.winnerTokenId ?? c.refusal]),
		).toEqual([
			["0xh", "h-no"],
			["0xd", "not_two_team_moneyline"],
			["0xj", "j-yes"],
		]);
		const extraTime = translateSportsFinals(
			[{ ...legs, finishedTimestamp: "2026-12-10T20:20:00Z" }],
			observed,
		);
		expect(extraTime.every((c) => c.refusal === "possible_extra_time")).toBe(
			true,
		);
	});

	it("refuses not-final, draws, yes/no legs and unknown fee schedules", () => {
		expect(
			translateSportsFinals([event({ ended: false, period: "Q4" })], observed)[0],
		).toMatchObject({ fact: null, refusal: "not_final" });
		expect(
			translateSportsFinals([event({ score: "70-70" })], observed)[0],
		).toMatchObject({ fact: null, refusal: "draw" });
		const yesNo = event();
		(yesNo.markets[0] as Record<string, unknown>).outcomes = '["Yes", "No"]';
		(yesNo.markets[0] as Record<string, unknown>).groupItemTitle =
			"Jacksonville";
		expect(translateSportsFinals([yesNo], observed)[0]).toMatchObject({
			fact: null,
			refusal: "not_two_team_moneyline",
		});
		const noFee = event();
		delete (noFee.markets[0] as Record<string, unknown>).feeSchedule;
		expect(
			translateSportsFinals([noFee], observed)[0]?.makerFeePerShare,
		).toBeNull();
	});
});
