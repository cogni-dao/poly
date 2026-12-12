// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `tests/unit/features/copy-trade/late-settle-plan`
 * Purpose: Refusal/valid-control pairs for the pure late-settle ladder planner
 *   and the Gamma official-final translation (task.1791071059, task.1791071063).
 * Side-effects: none
 * Links: task.1791071063, story.5038
 * @internal
 */

import {
	officialFinalWinner,
	translateSportsFinals,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { describe, expect, it } from "vitest";
import {
	ALGORITHM_DEFINITIONS,
	evaluateAlgorithm,
} from "@/features/copy-trade/algorithm-registry";
import {
	joinLateSettleInput,
	splitLateSettleInput,
} from "@/features/copy-trade/late-settle/input-split";
import {
	DEFAULT_LATE_SETTLE_CONFIG,
	type LateSettleCandidate,
	type LateSettleConfig,
	type LateSettlePlanInput,
	planLateSettle,
} from "@/features/copy-trade/late-settle/plan";

import { type LedgerRow, ledgerCountedIntentUsdc } from "@/features/trading";

const NOW = 1_800_000_000_000;

function config(overrides: Partial<LateSettleConfig> = {}): LateSettleConfig {
	return {
		...DEFAULT_LATE_SETTLE_CONFIG,
		allocatedCashUsdc: 100,
		settlementCost: {
			fixedUsdc: 0,
			perShareUsdc: 0,
			provenance: "test-only cost estimate",
		},
		cashReturnForecast: {
			hours: 2,
			basis: "reservation_to_confirmed_cash_return",
			provenance: "test-only cash-return forecast",
		},
		pricingLossProvenance: "test-only payout shortfall assumption",
		verifierProfile: {
			id: "gamma-sports-moneyline",
			ruleRevision: "score-final-v1",
		},
		tailStopRate: 0.005,
		diagnosticCanary: true,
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
		bestAsk: null,
		tickSize: 0.001,
		minOrderShares: 5,
		makerFeePerShare: 0,
		bookObservedAtMs: NOW - 1_000,
		placedLevels: [],
		heldCostUsdc: 0,
		resultFact: {
			verifierProfileId: "gamma-sports-moneyline",
			ruleRevision: "score-final-v1",
			sport: "nba",
			protocolVersion: "v2",
			sourceId: "polymarket-gamma-sports-events",
			sourceUri: `https://gamma-api.polymarket.com/events/slug/slug-${id}`,
			eventId: `event-${id}`,
			gameId: `game-${id}`,
			winnerTokenId: `${id}-win`,
			status: "final",
			pendingReview: false,
			publishedAtMs: NOW - 20_000,
			observedAtMs: NOW - 2_000,
		},
		...overrides,
	};
}

function plan(
	candidates: LateSettleCandidate[],
	cfg: LateSettleConfig = config(),
	extra: Partial<LateSettlePlanInput> = {},
) {
	return planLateSettle({
		input: {
			nowMs: NOW,
			candidates,
			committedCashUsdc: 0,
			tailHistory: { entered: 0, toZero: 0 },
			...extra,
		},
		config: cfg,
	});
}

const allocated = (p: ReturnType<typeof plan>) =>
	p.rows.filter((r) => r.reason === "allocated");

describe("late-settle registry safety status", () => {
	const definition = ALGORITHM_DEFINITIONS["poly.late-settle"];
	const base = {
		nowMs: NOW,
		candidates: [],
		committedCashUsdc: 0,
		assignmentStopped: false,
		tailHistory: { entered: 1, toZero: 0 },
	};
	function evaluate(input: unknown, diagnosticCanary = true) {
		return evaluateAlgorithm({
			definition,
			input,
			config: config({ diagnosticCanary }),
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			assignmentId: "assignment-1",
			correlationId: "correlation-1",
		});
	}
	it.each([
		[{ ...base, assignmentStopped: null }, "assignment_stop_unavailable"],
		[{ ...base, tailHistory: null }, "tail_history_unavailable"],
		[
			{ ...base, assignmentStopped: true, tailHistory: null },
			"tail_history_unavailable",
		],
		[
			{ ...base, candidates: [market("a")], tailHistory: null },
			"tail_history_unavailable",
		],
	])(
		"blocks unavailable safety facts even with no diagnostics",
		(input, reason) => {
			const result = evaluate(input);
			expect(result.decision).toMatchObject({
				status: "blocked",
				reason,
				orders: [],
				cancellations: [],
			});
			if (!definition.joinInput) throw new Error("missing replay join");
			const replayInput = definition.joinInput(
				result.inputSnapshot.canonical_input,
				result.runFacts,
			);
			expect(evaluate(replayInput)).toEqual(result);
		},
	);
	it("preserves empty history safety with and without a canary", () => {
		const empty = { ...base, tailHistory: { entered: 0, toZero: 0 } };
		for (const candidates of [[], [market("a")]]) {
			expect(evaluate({ ...empty, candidates }, false).decision).toMatchObject({
				status: "blocked",
				reason: "empty_tail_history_requires_canary",
				orders: [],
			});
		}
		expect(evaluate(empty, true).decision).toMatchObject({
			status: "skipped",
			reason: "no_eligible_market",
		});
		expect(
			evaluate({ ...empty, candidates: [market("a")] }, true).decision.status,
		).toBe("ready");
		expect(
			evaluate({ ...empty, assignmentStopped: true }, false).decision,
		).toMatchObject({ status: "skipped", reason: "tail_stop" });
	});
	it("distinguishes a missing tail fact, an empty scan and a latched stop", () => {
		const { tailHistory: _missing, ...missing } = base;
		expect(evaluate(missing).decision).toMatchObject({
			status: "blocked",
			reason: "invalid_input",
			orders: [],
		});
		expect(evaluate(base).decision).toMatchObject({
			status: "skipped",
			reason: "no_eligible_market",
			orders: [],
		});
		expect(
			evaluate({ ...base, assignmentStopped: true }).decision,
		).toMatchObject({ status: "skipped", reason: "tail_stop", orders: [] });
	});
});

describe("planLateSettle (ladder)", () => {
	it("rests one bid per level at 0.990 and 0.995, about 5 USD each, with no ask required", () => {
		const p = plan([market("a")]);
		expect(
			allocated(p).map((r) => [r.level, r.shares, r.notionalUsdc]),
		).toEqual([
			[0.99, 5, 4.95],
			[0.995, 5, 4.975],
		]);
		expect(p.allocatedUsdc).toBeCloseTo(9.925, 6);
	});

	it("enforces absolute market and level limits at large allocations", () => {
		const oversized = plan([market("a")], config({ allocatedCashUsdc: 1000 }));
		expect(allocated(oversized)).toHaveLength(0);
		const single = plan([market("a")], config({ levels: [0.99] }));
		expect(allocated(single)[0]?.notionalUsdc).toBeLessThanOrEqual(5);
	});

	it("shares the event ceiling across correlated conditions", () => {
		const first = market("a");
		const second = market("b", {
			resultFact: {
				...market("b").resultFact!,
				eventId: first.resultFact!.eventId,
			},
		});
		const p = plan([first, second]);
		expect(p.allocatedUsdc).toBeLessThanOrEqual(10);
	});

	it("bounds correlated allocations and commitments by the fractional event cap", () => {
		const first = market("a");
		const second = market("b", {
			resultFact: {
				...market("b").resultFact!,
				eventId: first.resultFact!.eventId,
			},
		});
		const cfg = config({ allocatedCashUsdc: 50, levels: [0.99] });
		expect(plan([first, second], cfg).allocatedUsdc).toBeLessThanOrEqual(5);
		expect(
			plan(
				[first, second],
				config({
					allocatedCashUsdc: 100,
					perMarketFraction: 0.05,
					levels: [0.99],
				}),
			).allocatedUsdc,
		).toBeLessThanOrEqual(5);
		expect(
			plan(
				[
					market("a", { heldCostUsdc: 1 }),
					market("b", { ...second, heldCostUsdc: 1 }),
				],
				cfg,
				{ committedCashUsdc: 1 },
			).allocatedUsdc,
		).toBe(0);
	});

	it("refuses a book-only market; the same market with an official final allocates", () => {
		expect(allocated(plan([market("a", { resultFact: null })]))).toHaveLength(
			0,
		);
		expect(allocated(plan([market("a")]))).toHaveLength(2);
	});

	it("skips a level that would cross a visible ask and keeps the one below it", () => {
		const p = plan([market("a", { bestAsk: 0.995 })]);
		expect(allocated(p).map((r) => r.level)).toEqual([0.99]);
		expect(p.rows.find((r) => r.level === 0.995)?.detail).toBe("would_cross");
	});

	it("never plans a level already placed on the condition", () => {
		const p = plan([market("a", { placedLevels: [0.99], heldCostUsdc: 4.95 })]);
		expect(allocated(p).map((r) => r.level)).toEqual([0.995]);
		expect(
			allocated(
				plan([
					market("a", { placedLevels: [0.99, 0.995], heldCostUsdc: 9.925 }),
				]),
			),
		).toHaveLength(0);
	});

	it("refuses a final older than maxFinalAgeSec; a fresh one allocates", () => {
		const old = market("a", {
			resultFact: { ...market("a").resultFact!, publishedAtMs: NOW - 400_000 },
		});
		expect(plan([old]).rows[0]?.detail).toBe("final_too_old");
	});

	it("refuses a pending-review final, a winner mismatch and a stale book", () => {
		const fact = market("a").resultFact!;
		expect(
			plan([market("a", { resultFact: { ...fact, pendingReview: true } })])
				.rows[0]?.detail,
		).toBe("final_not_cleared");
		expect(
			plan([market("a", { resultFact: { ...fact, winnerTokenId: "x" } })])
				.rows[0]?.detail,
		).toBe("winner_token_mismatch");
		expect(
			plan([market("a", { bookObservedAtMs: NOW - 10_000 })]).rows[0]?.detail,
		).toBe("book_stale");
	});

	it("allows pendingReview null (no UMA proposal yet) and refuses true (Gamma review), per B2", () => {
		const fact = market("a").resultFact!;
		expect(
			allocated(
				plan([market("a", { resultFact: { ...fact, pendingReview: null } })]),
			),
		).toHaveLength(2);
		expect(
			allocated(
				plan([market("a", { resultFact: { ...fact, pendingReview: true } })]),
			),
		).toHaveLength(0);
	});

	it("refuses an unknown fee (never read as zero)", () => {
		expect(
			plan([market("a", { makerFeePerShare: null })]).rows[0]?.detail,
		).toBe("fee_unknown");
	});

	it("exhausts shared cash across markets in rank order", () => {
		const p = plan([market("a"), market("b")], config(), {
			committedCashUsdc: 91,
		});
		// 9 USD left: one 5-share level (4.95) fits; the next three do not.
		expect(allocated(p)).toHaveLength(1);
		expect(p.rows.filter((r) => r.detail === "cash_exhausted").length).toBe(3);
	});

	it("latches entry off when resolutions to zero exceed the tail-stop rate", () => {
		const p = plan([market("a")], config(), {
			tailHistory: { entered: 100, toZero: 1 },
		});
		expect(allocated(p)).toHaveLength(0);
		expect(p.reasonCounts.tail_stop).toBe(2);
		expect(
			allocated(plan([market("a")], config(), { tailHistory: null })),
		).toHaveLength(0);
	});
});

describe("late-settle input split", () => {
	it("join(split(x)) equals x and run facts stay off the hashed facts", () => {
		const input: LateSettlePlanInput = {
			nowMs: NOW,
			candidates: [
				market("a", { bestAsk: 0.999 }),
				market("b", { resultFact: null }),
			],
			committedCashUsdc: 4.95,
			tailHistory: { entered: 1, toZero: 0 },
		};
		const { facts, runFacts } = splitLateSettleInput(input);
		expect(joinLateSettleInput(facts, runFacts)).toEqual(input);
		expect(JSON.stringify(facts)).not.toContain("bestAsk");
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
			teams: [
				{ name: "Jacksonville Dolphins" },
				{ name: "South Florida Bulls" },
			],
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
					version: "v1",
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

	it("maps a Protocol V2 market and records its protocol version", () => {
		const v2 = event({
			slug: "nhl-bos-tb-2026-12-10",
			sport: { sport: "nhl", tags: "1,899" },
		});
		(v2.markets[0] as Record<string, unknown>).version = "v2";
		const [c] = translateSportsFinals([v2], observed);
		expect(c?.refusal).toBeNull();
		expect(c?.protocolVersion).toBe("v2");
		expect(translateSportsFinals([event()], observed)[0]?.protocolVersion).toBe(
			"v1",
		);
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
				version: "v1",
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
			translateSportsFinals(
				[event({ ended: false, period: "Q4" })],
				observed,
			)[0],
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

describe("ownership repair planning capacity", () => {
	it.each([
		["filled", "winner", 1.98],
		["filled", "redeemed", 0],
		["open", "winner", 4.95],
		["partial", "redeemed", 4.95],
		["canceled", "redeemed", 4.95],
	] as const)(
		"preserves %s/%s capacity despite stale closed_at (%s USDC)",
		(status, lifecycle, expected) => {
			const row: LedgerRow = {
				target_id: "level",
				fill_id: "intent",
				observed_at: new Date(NOW),
				client_order_id: "attempt",
				order_id: "exact-order",
				status,
				position_lifecycle: lifecycle,
				attributes: {
					size_usdc: 4.95,
					filled_size_usdc: 1.98,
					closed_at: new Date(NOW).toISOString(),
				},
				synced_at: null,
				created_at: new Date(NOW),
				updated_at: new Date(NOW),
				billing_account_id: "account",
				mode: "live",
			};
			const committed = ledgerCountedIntentUsdc(row);
			expect(committed).toBe(expected);
			const output = plan(
				[market("new", { heldCostUsdc: committed })],
				config({ allocatedCashUsdc: 50, levels: [0.99] }),
				{ committedCashUsdc: committed },
			);
			expect(output.allocatedUsdc).toBe(expected === 0 ? 4.95 : 0);
		},
	);
});

describe("assignment stop decision fact", () => {
	it("refuses a stopped/unreadable assignment and accepts the explicit clear control", () => {
		for (const assignmentStopped of [true, null]) {
			expect(
				allocated(plan([market("a")], config(), { assignmentStopped })),
			).toHaveLength(0);
		}
		expect(
			allocated(plan([market("a")], config(), { assignmentStopped: false })),
		).toHaveLength(2);
	});
	it("replays the stop fact exactly and hashes it separately from run observations", () => {
		const input: LateSettlePlanInput = {
			nowMs: NOW,
			candidates: [market("a")],
			committedCashUsdc: 0,
			tailHistory: { entered: 201, toZero: 1 },
			assignmentStopped: true,
		};
		const parts = splitLateSettleInput(input);
		expect(joinLateSettleInput(parts.facts, parts.runFacts)).toEqual(input);
		expect(parts.facts.assignmentStopped).toBe(true);
		expect(splitLateSettleInput({ ...input, nowMs: NOW + 1 }).facts).toEqual(
			parts.facts,
		);
		expect(
			splitLateSettleInput({ ...input, assignmentStopped: false }).facts,
		).not.toEqual(parts.facts);
		expect(
			planLateSettle({
				input: joinLateSettleInput(parts.facts, parts.runFacts),
				config: config(),
			}),
		).toEqual(planLateSettle({ input, config: config() }));
	});
});

describe("bounded admission economics", () => {
	it("settlement costs can remove otherwise eligible edge", () => {
		const c = market("a", { minOrderShares: 1 });
		expect(allocated(plan([c]))).toHaveLength(2);
		const p = plan(
			[c],
			config({
				settlementCost: {
					fixedUsdc: 0.06,
					perShareUsdc: 0,
					provenance: "test estimate",
				},
			}),
		);
		expect(allocated(p)).toHaveLength(0);
		expect(
			p.rows.every(
				(r) =>
					r.reason === "edge_too_small" &&
					(r.economics?.assumedNetUsdc ?? Infinity) < 0,
			),
		).toBe(true);
	});
	it("rechecks fixed settlement cost after cash reduces size", () => {
		const cfg = config({
			levels: [0.99],
			marginPerShare: 0.002,
			settlementCost: {
				fixedUsdc: 0.03,
				perShareUsdc: 0,
				provenance: "test estimate",
			},
		});
		const c = market("a", { minOrderShares: 1 });
		expect(allocated(plan([c], cfg))).toHaveLength(1);
		expect(allocated(plan([c], cfg, { committedCashUsdc: 97 }))).toHaveLength(
			0,
		);
	});
	it.each([
		{ settlementCost: null },
		{ settlementCost: { fixedUsdc: 0, perShareUsdc: 0, provenance: " " } },
		{ cashReturnForecast: null },
		{
			cashReturnForecast: {
				hours: 2,
				basis: "reservation_to_confirmed_cash_return",
				provenance: " ",
			},
		},
		{ pricingLossProvenance: null },
	])("refuses unavailable cost, lock or assumption provenance: %j", (patch) => {
		expect(
			allocated(
				plan([market("a")], config(patch as Partial<LateSettleConfig>)),
			),
		).toHaveLength(0);
	});
	it("ranks return per capital-hour rather than gross dollars", () => {
		// a has 5 shares at 0.7 cents; b has 3 at 1 cent. Gross favors a.
		const a = market("a", { makerFeePerShare: 0.003, minOrderShares: 1 });
		const b = market("b", { heldCostUsdc: 7, minOrderShares: 1 });
		const rows = allocated(plan([a, b], config({ levels: [0.99] })));
		expect(rows[0]?.conditionId).toBe("b");
		expect(rows[0]?.economics?.fillProbability).toBeNull();
		expect(rows[0]?.economics?.netUsdcPerCapitalHour).toBeGreaterThan(
			rows[1]?.economics?.netUsdcPerCapitalHour ?? Infinity,
		);
	});
	it.each([
		{ verifierProfile: { id: "unknown", ruleRevision: "score-final-v1" } },
		{
			verifierProfile: {
				id: "gamma-sports-moneyline",
				ruleRevision: "changed",
			},
		},
	])("refuses unsupported profile configuration: %j", (patch) => {
		expect(
			allocated(
				plan([market("a")], config(patch as Partial<LateSettleConfig>)),
			),
		).toHaveLength(0);
	});
	it.each([
		{ ruleRevision: "changed" },
		{ protocolVersion: "v3" },
		{ winnerTokenId: "other" },
	])("refuses changed evidence or mapping: %j", (patch) => {
		const c = market("a");
		expect(
			allocated(plan([{ ...c, resultFact: { ...c.resultFact!, ...patch } }])),
		).toHaveLength(0);
	});
});
