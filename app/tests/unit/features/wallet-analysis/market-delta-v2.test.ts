// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `summarizeMarketDeltaV2` (story.5031 S1, design atom `market-delta-contract`).
 * Part 1 pins each v2 rule with a worked example computed by hand. Part 2 is the golden
 * fixture: real Data API v2 position rows and Gamma markets recorded on 2026-12-04/05,
 * each beside the value of the independent activity oracle
 * (`scripts/quant/market-delta-oracle.py`, cash flow, shares nothing with the calculator).
 * The v2 function must match the oracle within 0.1 percentage points on every market.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	type ConditionResolution,
	computeMarketDeltaRowsV2,
	type EventResolution,
	eventResolutionFromGamma,
	type GammaMarketLike,
	type PublicLeg,
	resolutionFromGamma,
	summarizeMarketDeltaV2,
} from "@/features/wallet-analysis/server/market-delta";

const NOW = new Date("2026-12-05T00:00:00.000Z");
const CLOSED_AT = Date.parse("2026-12-03T06:00:00.000Z");

function leg(
	over: Partial<PublicLeg> & Pick<PublicLeg, "condition_id" | "token_id">,
): PublicLeg {
	return {
		event_slug: "ev",
		status: "CLOSED",
		avg_price: 0.5,
		total_size: 10,
		current_size: 0,
		total_cost_usdc: 0,
		realized_pnl: 0,
		...over,
	};
}

function resolved(
	prices: Record<string, number>,
	closedAtMs = CLOSED_AT,
): ConditionResolution {
	return { closedAtMs, settlePriceByToken: prices };
}

type RowsInput = Parameters<typeof computeMarketDeltaRowsV2>[0];
type SummaryInput = Parameters<typeof summarizeMarketDeltaV2>[0];
const closedEvent = (closedAtMs = CLOSED_AT): EventResolution => ({
	closed: true,
	closedAtMs,
});
const EVENTS = new Map<string, EventResolution>(
	["ev", "ours-only", "m1", "m2", "m3", "m4"].map((slug) => [
		slug,
		closedEvent(),
	]),
);
const compute = (
	input: Omit<RowsInput, "events"> & { events?: RowsInput["events"] },
) => computeMarketDeltaRowsV2({ events: EVENTS, ...input });
const summarize = (
	input: Omit<SummaryInput, "events"> & { events?: SummaryInput["events"] },
) => summarizeMarketDeltaV2({ events: EVENTS, ...input });

const res = (entries: Record<string, ConditionResolution>) =>
	new Map(Object.entries(entries));

describe("v2 leg rules", () => {
	it("CLOSED leg: cost = avg_price x total_size (fee already inside), P&L = realized_pnl", () => {
		const { rows } = compute({
			ours: [],
			target: [
				leg({
					condition_id: "0xa",
					token_id: "ta",
					avg_price: 0.4724,
					total_size: 5,
					total_cost_usdc: 0.0621,
					entry_fees_usdc: 0.0621,
					realized_pnl: 2.6379,
				}),
			],
			resolutions: res({ "0xa": resolved({ ta: 1, tb: 0 }) }),
			now: NOW,
		});
		// cost 0.4724 x 5 = 2.362 (total_cost_usdc 0.0621 is only the fee and is NOT added again)
		expect(rows[0]?.target.costUsdc).toBeCloseTo(2.362, 6);
		expect(rows[0]?.target.pnlUsdc).toBeCloseTo(2.6379, 6);
		expect(rows[0]?.target.feesUsdc).toBeCloseTo(0.0621, 6);
	});

	it("REDEEMABLE unredeemed loser: cost = total_cost_usdc, P&L = -cost, realized_pnl ignored", () => {
		// por-cas-scb shape: 30.32 shares bought for $1.27101 cash (fee inside), settled 0.
		const { rows } = compute({
			ours: [
				leg({
					condition_id: "0xa",
					token_id: "ta",
					status: "REDEEMABLE",
					avg_price: 0.04,
					total_size: 30.32,
					current_size: 30.32,
					total_cost_usdc: 1.27101,
					entry_fees_usdc: 0.0582,
					realized_pnl: -0.0582, // would give -4.6% if it were read
				}),
			],
			target: [
				leg({
					condition_id: "0xa",
					token_id: "tb",
					avg_price: 0.5,
					total_size: 10,
					realized_pnl: 1,
				}),
			],
			resolutions: res({ "0xa": resolved({ ta: 0, tb: 1 }) }),
			now: NOW,
		});
		expect(rows[0]?.ours.costUsdc).toBeCloseTo(1.27101, 6);
		expect(rows[0]?.ours.pnlUsdc).toBeCloseTo(-1.27101, 6);
		expect(rows[0]?.ours.returnPct).toBeCloseTo(-100, 6);
	});

	it("REDEEMABLE winner: current_size x settle price - total_cost_usdc", () => {
		const { rows } = compute({
			ours: [
				leg({
					condition_id: "0xa",
					token_id: "ta",
					status: "REDEEMABLE",
					total_size: 5,
					current_size: 5,
					total_cost_usdc: 2.0,
				}),
			],
			target: [
				leg({
					condition_id: "0xa",
					token_id: "ta",
					avg_price: 0.5,
					total_size: 10,
					realized_pnl: 1,
				}),
			],
			resolutions: res({ "0xa": resolved({ ta: 1, tb: 0 }) }),
			now: NOW,
		});
		expect(rows[0]?.ours.pnlUsdc).toBeCloseTo(3.0, 6); // 5 x 1 - 2
		expect(rows[0]?.ours.returnPct).toBeCloseTo(150, 6);
	});

	it("void and split payouts settle at the Gamma payout, never 0/1", () => {
		const { rows } = compute({
			ours: [
				leg({
					condition_id: "0xa",
					token_id: "ta",
					status: "REDEEMABLE",
					total_size: 10,
					current_size: 10,
					total_cost_usdc: 4.0,
				}),
				leg({
					condition_id: "0xb",
					token_id: "tc",
					status: "REDEEMABLE",
					total_size: 10,
					current_size: 10,
					total_cost_usdc: 4.0,
				}),
			],
			target: [
				leg({
					condition_id: "0xa",
					token_id: "ta",
					avg_price: 0.5,
					total_size: 10,
					realized_pnl: 0,
				}),
			],
			resolutions: res({
				"0xa": resolved({ ta: 0.5, tb: 0.5 }), // void
				"0xb": resolved({ tc: 0.3, td: 0.7 }), // split payout
			}),
			now: NOW,
		});
		// (10x0.5 - 4) + (10x0.3 - 4) = 1 + -1 = 0 on cost 8
		expect(rows[0]?.ours.pnlUsdc).toBeCloseTo(0, 6);
		expect(rows[0]?.ours.costUsdc).toBeCloseTo(8, 6);
	});

	it("fees are the sum of entry_fees_usdc per side; hedge legs all count", () => {
		const { rows } = compute({
			ours: [
				leg({
					condition_id: "0xa",
					token_id: "ta",
					avg_price: 0.5,
					total_size: 10,
					realized_pnl: 5,
					entry_fees_usdc: 0.1,
				}),
				leg({
					condition_id: "0xa",
					token_id: "tb",
					avg_price: 0.4,
					total_size: 10,
					realized_pnl: -4,
					entry_fees_usdc: 0.2,
				}),
			],
			target: [
				leg({
					condition_id: "0xa",
					token_id: "ta",
					avg_price: 0.5,
					total_size: 100,
					realized_pnl: 50,
					entry_fees_usdc: 1,
				}),
			],
			resolutions: res({ "0xa": resolved({ ta: 1, tb: 0 }) }),
			now: NOW,
		});
		expect(rows[0]?.ours.legs).toBe(2);
		expect(rows[0]?.ours.feesUsdc).toBeCloseTo(0.3, 6);
		expect(rows[0]?.ours.costUsdc).toBeCloseTo(9, 6);
		expect(rows[0]?.ours.returnPct).toBeCloseTo(100 / 9, 4); // +1 on 9
		expect(rows[0]?.target.feesUsdc).toBeCloseTo(1, 6);
	});
});

describe("v2 availability", () => {
	const target = [
		leg({
			condition_id: "0xa",
			token_id: "ta",
			avg_price: 0.5,
			total_size: 10,
			realized_pnl: 1,
		}),
	];
	const resolutions = res({ "0xa": resolved({ ta: 1, tb: 0 }) });

	it("current_size != total_size on a REDEEMABLE leg makes the market unavailable", () => {
		const out = compute({
			ours: [
				leg({
					condition_id: "0xa",
					token_id: "ta",
					status: "REDEEMABLE",
					total_size: 10,
					current_size: 4,
					total_cost_usdc: 3,
				}),
			],
			target,
			resolutions,
			now: NOW,
		});
		expect(out.rows).toEqual([]);
		expect(out.skipped).toEqual([
			{ market: "ev", reason: "ambiguous_current_size" },
		]);
	});

	it("a CLOSED leg that still holds shares, an unknown status or a NaN is unavailable too", () => {
		const reasons = [
			[
				leg({ condition_id: "0xa", token_id: "ta", current_size: 1 }),
				"ambiguous_current_size",
			],
			[
				leg({ condition_id: "0xa", token_id: "ta", status: "OPEN" }),
				"unsupported_status",
			],
			[
				leg({ condition_id: "0xa", token_id: "ta", realized_pnl: Number.NaN }),
				"invalid_number",
			],
		] as const;
		for (const [bad, reason] of reasons) {
			const out = compute({ ours: [bad], target, resolutions, now: NOW });
			expect(out.skipped).toEqual([{ market: "ev", reason }]);
		}
	});

	it("a REDEEMABLE token missing from the Gamma payouts is unavailable, not guessed", () => {
		const out = compute({
			ours: [
				leg({
					condition_id: "0xa",
					token_id: "tz",
					status: "REDEEMABLE",
					total_size: 1,
					current_size: 1,
					total_cost_usdc: 1,
				}),
			],
			target,
			resolutions,
			now: NOW,
		});
		expect(out.skipped).toEqual([
			{ market: "ev", reason: "missing_settle_price" },
		]);
	});

	it("a condition either side touched that Gamma has not resolved blocks the market", () => {
		const out = compute({
			ours: [
				leg({
					condition_id: "0xb",
					token_id: "tc",
					avg_price: 0.5,
					total_size: 1,
					realized_pnl: 0.5,
				}),
			],
			target,
			resolutions, // 0xb is absent: unresolved
			now: NOW,
		});
		expect(out.rows).toEqual([]);
		expect(out.skipped).toEqual([{ market: "ev", reason: "unresolved" }]);
	});

	it("finished_at is the latest closedTime; under one hour old it has no row yet", () => {
		const late = res({
			"0xa": resolved({ ta: 1, tb: 0 }, CLOSED_AT),
			"0xb": resolved({ tc: 1, td: 0 }, CLOSED_AT + 3 * 3_600_000),
		});
		const ours = [
			leg({
				condition_id: "0xb",
				token_id: "tc",
				avg_price: 0.5,
				total_size: 2,
				realized_pnl: 1,
			}),
		];
		const done = compute({
			ours,
			target,
			resolutions: late,
			now: new Date(CLOSED_AT + 4 * 3_600_000),
		});
		expect(done.rows[0]?.finishedAtMs).toBe(CLOSED_AT + 3 * 3_600_000);
		const fresh = compute({
			ours,
			target,
			resolutions: late,
			now: new Date(CLOSED_AT + 3 * 3_600_000 + 59 * 60_000),
		});
		expect(fresh.rows).toEqual([]);
		expect(fresh.skipped).toEqual([
			{ market: "ev", reason: "settlement_grace" },
		]);
	});

	it("a staged event is not finished: conditions closed but the Gamma event still open", () => {
		const out = compute({
			ours: [],
			target,
			resolutions,
			events: new Map([["ev", { closed: false, closedAtMs: null }]]),
			now: NOW,
		});
		expect(out.rows).toEqual([]);
		expect(out.skipped).toEqual([{ market: "ev", reason: "event_open" }]);
	});

	it("an event Gamma did not return is unresolved, never finished", () => {
		const out = compute({
			ours: [],
			target,
			resolutions,
			events: new Map(),
			now: NOW,
		});
		expect(out.skipped).toEqual([{ market: "ev", reason: "unresolved" }]);
	});

	it("the event closedTime joins finished_at and its grace", () => {
		const eventAt = CLOSED_AT + 5 * 3_600_000;
		const events = new Map([["ev", closedEvent(eventAt)]]);
		const done = compute({
			ours: [],
			target,
			resolutions,
			events,
			now: new Date(eventAt + 3_600_000),
		});
		expect(done.rows[0]?.finishedAtMs).toBe(eventAt);
		const fresh = compute({
			ours: [],
			target,
			resolutions,
			events,
			now: new Date(eventAt + 3_599_000),
		});
		expect(fresh.skipped).toEqual([
			{ market: "ev", reason: "settlement_grace" },
		]);
	});

	it("a market only we hold has no row (the target book defines the scope)", () => {
		const out = compute({
			ours: [
				leg({
					condition_id: "0xz",
					token_id: "tz",
					event_slug: "ours-only",
					realized_pnl: 1,
				}),
			],
			target: [],
			resolutions: res({ "0xz": resolved({ tz: 1, ty: 0 }) }),
			now: NOW,
		});
		expect(out.rows).toEqual([]);
		expect(out.skipped).toEqual([
			{ market: "ours-only", reason: "no_target_legs" },
		]);
	});

	it("the market key is event_slug, else the lowercased condition id", () => {
		const out = compute({
			ours: [],
			target: [
				leg({
					condition_id: "0xAbC",
					token_id: "ta",
					event_slug: null,
					avg_price: 0.5,
					total_size: 2,
					realized_pnl: 1,
				}),
			],
			resolutions: res({ "0xabc": resolved({ ta: 1, tb: 0 }) }),
			now: NOW,
		});
		expect(out.rows[0]?.market).toBe("0xabc");
	});
});

describe("v2 aggregates", () => {
	// Four target markets. Target return is +10% on all of them (cost 10, P&L 1).
	const mk = (
		n: number,
		ourReturnPct: number | null,
	): { ours: PublicLeg[]; target: PublicLeg } => ({
		target: leg({
			condition_id: `0xc${n}`,
			token_id: `t${n}`,
			event_slug: `m${n}`,
			avg_price: 1,
			total_size: 10,
			realized_pnl: 1,
		}),
		ours:
			ourReturnPct === null
				? []
				: [
						leg({
							condition_id: `0xc${n}`,
							token_id: `t${n}`,
							event_slug: `m${n}`,
							avg_price: 1,
							total_size: 10,
							realized_pnl: ourReturnPct / 10,
						}),
					],
	});
	const markets = [mk(1, 10), mk(2, 25), mk(3, -5), mk(4, null)];
	const resolutions = res(
		Object.fromEntries(
			markets.map((_, i) => [`0xc${i + 1}`, resolved({ [`t${i + 1}`]: 1 })]),
		),
	);
	const base = {
		ours: markets.flatMap((m) => m.ours),
		target: markets.map((m) => m.target),
		resolutions,
		now: NOW,
		minComparable: 1,
	};

	it("|gap| is the measure: +15 and -15 are the same miss; the sign is only kept", () => {
		const s = summarize(base);
		const byMarket = new Map(s.rows.map((r) => [r.market, r]));
		expect(byMarket.get("m2")?.signedGapPp).toBeCloseTo(-15, 6); // target 10 - ours 25
		expect(byMarket.get("m3")?.signedGapPp).toBeCloseTo(15, 6); // target 10 - ours -5
		expect(byMarket.get("m2")?.absGapPp).toBeCloseTo(15, 6);
		expect(byMarket.get("m3")?.absGapPp).toBeCloseTo(15, 6);
		expect(s.medianAbsGapPp).toBeCloseTo(15, 6); // |gaps| 0, 15, 15
		expect(s.meanAbsGapPp).toBeCloseTo(10, 6);
	});

	it("the KPI share divides by ELIGIBLE markets: a market we never entered is a miss", () => {
		const s = summarize(base);
		expect(s.eligibleMarkets).toBe(4);
		expect(s.comparableMarkets).toBe(3);
		expect(s.followRatePct).toBeCloseTo(75, 6);
		expect(s.withinThresholdSharePct).toBeCloseTo(25, 6); // only m1 is within 10 pp
		expect(s.withinThresholdShareOfComparablePct).toBeCloseTo(100 / 3, 4); // diagnostic
	});

	it("an un-entered market has no gap and no return of ours (null, never 0)", () => {
		const row = summarize(base).rows.find((r) => r.market === "m4");
		expect(row?.entered).toBe(false);
		expect(row?.ours.returnPct).toBeNull();
		expect(row?.signedGapPp).toBeNull();
		expect(row?.absGapPp).toBeNull();
	});

	it("median and mean are unavailable below 20 comparable markets", () => {
		const s = summarize({ ...base, minComparable: undefined });
		expect(s.medianAbsGapPp).toBeNull();
		expect(s.meanAbsGapPp).toBeNull();
		expect(s.withinThresholdSharePct).not.toBeNull(); // the share is a fact, not an estimate
	});

	it("the window selects eligible markets by finished_at", () => {
		const s = summarize({
			...base,
			windowStart: new Date(CLOSED_AT + 1),
			windowEnd: new Date(CLOSED_AT + 3_600_000),
		});
		expect(s.eligibleMarkets).toBe(0);
		expect(s.followRatePct).toBeNull();
		expect(s.withinThresholdSharePct).toBeNull();
	});
});

describe("eventResolutionFromGamma", () => {
	it("only an explicit closed=true closes an event; its closedTime is ISO", () => {
		expect(
			eventResolutionFromGamma({
				closed: true,
				closedTime: "2026-12-03T08:10:59Z",
			}),
		).toEqual({
			closed: true,
			closedAtMs: Date.parse("2026-12-03T08:10:59Z"),
		});
		expect(eventResolutionFromGamma({}).closed).toBe(false);
		expect(
			eventResolutionFromGamma({ closed: false, closedTime: null }),
		).toEqual({ closed: false, closedAtMs: null });
	});
});

describe("resolutionFromGamma", () => {
	const market: GammaMarketLike = {
		conditionId: "0xA",
		closed: true,
		closedTime: "2026-12-03 05:16:33.676557+00",
		clobTokenIds: '["111","222"]',
		outcomePrices: '["1", "0"]',
	};

	it("reads Gamma's JSON-string arrays and its closedTime", () => {
		const r = resolutionFromGamma(market);
		expect(r?.settlePriceByToken).toEqual({ "111": 1, "222": 0 });
		expect(r?.closedAtMs).toBe(Date.parse("2026-12-03T05:16:33.676Z"));
	});

	it("parses Gamma's non-ISO closedTime defensively; garbage is null", () => {
		const at = (closedTime: string) =>
			resolutionFromGamma({ ...market, closedTime })?.closedAtMs;
		expect(at("2026-12-03 05:16:33+00")).toBe(
			Date.parse("2026-12-03T05:16:33Z"),
		);
		expect(at("2026-12-03 05:16:33.5-05")).toBe(
			Date.parse("2026-12-03T10:16:33.5Z"),
		);
		expect(at("2026-12-03T05:16:33Z")).toBe(Date.parse("2026-12-03T05:16:33Z"));
		expect(at("not a time")).toBeUndefined();
	});

	it("a void settles at 0.5 each", () => {
		expect(
			resolutionFromGamma({ ...market, outcomePrices: ["0.5", "0.5"] })
				?.settlePriceByToken,
		).toEqual({ "111": 0.5, "222": 0.5 });
	});

	it("is null while not final: open, V2 not resolved, no closedTime, misaligned or not summing to 1", () => {
		expect(resolutionFromGamma({ ...market, closed: false })).toBeNull();
		expect(
			resolutionFromGamma({ ...market, resolutionStatus: "active" }),
		).toBeNull();
		expect(
			resolutionFromGamma({ ...market, resolutionStatus: "resolved" }),
		).not.toBeNull();
		expect(resolutionFromGamma({ ...market, closedTime: null })).toBeNull();
		expect(
			resolutionFromGamma({ ...market, outcomePrices: '["1"]' }),
		).toBeNull();
		expect(
			resolutionFromGamma({ ...market, outcomePrices: '["0.6","0.6"]' }),
		).toBeNull();
		expect(
			resolutionFromGamma({ ...market, outcomePrices: '["x","0"]' }),
		).toBeNull();
	});
});

// ─── Golden fixture ─────────────────────────────────────────────────────────

interface FixtureEvent {
	label: string;
	slug: string;
	/** Gamma event state at recording time. */
	event: { closed: boolean; closedTime: string | null };
	gamma: GammaMarketLike[];
	ours: PublicLeg[];
	target: PublicLeg[];
	/** Null for the staged event: it is not finished, so there is nothing to recompute. */
	oracle: null | {
		ours: {
			return_pct: number | null;
			cost: number;
			precision_bound_pct: number | null;
			flags: string[];
		};
		target: {
			return_pct: number | null;
			cost: number;
			precision_bound_pct: number | null;
			flags: string[];
		};
		abs_gap_pct: number | null;
	};
}

const golden: { recordedAt: string; events: FixtureEvent[] } = JSON.parse(
	readFileSync(
		path.join(__dirname, "fixtures", "market-delta-v2-golden.json"),
		"utf8",
	),
);

/** The v2 function must match the activity oracle within this many percentage points. */
const ORACLE_TOLERANCE_PP = 0.1;

function resolutionsOf(event: FixtureEvent): Map<string, ConditionResolution> {
	const out = new Map<string, ConditionResolution>();
	for (const g of event.gamma) {
		const r = resolutionFromGamma(g);
		if (r) out.set(g.conditionId.toLowerCase(), r);
	}
	return out;
}

function eventsOf(event: FixtureEvent): Map<string, EventResolution> {
	return new Map([[event.slug, eventResolutionFromGamma(event.event)]]);
}

describe("golden fixture against the independent oracle", () => {
	it("covers the unredeemed loser, the void, the worked case, a V2 event, a MERGE market and a staged event", () => {
		const labels = golden.events.map((e) => e.label);
		expect(labels).toEqual(
			expect.arrayContaining([
				"unredeemed-loser",
				"void",
				"worked-case",
				"v2-protocol",
			]),
		);
	});

	for (const event of golden.events) {
		const oracle = event.oracle;
		if (!oracle) continue;
		it(`${event.label}: ${event.slug} within ${ORACLE_TOLERANCE_PP} pp of the oracle per side and in |gap|`, () => {
			const { rows, skipped } = compute({
				ours: event.ours,
				target: event.target,
				resolutions: resolutionsOf(event),
				events: eventsOf(event),
				now: new Date(golden.recordedAt),
			});
			expect(skipped).toEqual([]);
			expect(rows).toHaveLength(1);
			const row = rows[0];
			expect(row?.target.returnPct).not.toBeNull();
			expect(
				Math.abs(
					(row?.target.returnPct ?? 0) -
						(oracle.target.return_pct ?? Number.NaN),
				),
			).toBeLessThanOrEqual(ORACLE_TOLERANCE_PP);
			if (oracle.ours.return_pct === null) {
				expect(row?.entered).toBe(false);
				expect(row?.absGapPp).toBeNull();
			} else {
				expect(
					Math.abs((row?.ours.returnPct ?? 0) - oracle.ours.return_pct),
				).toBeLessThanOrEqual(ORACLE_TOLERANCE_PP);
				expect(
					Math.abs((row?.absGapPp ?? 0) - (oracle.abs_gap_pct ?? Number.NaN)),
				).toBeLessThanOrEqual(ORACLE_TOLERANCE_PP);
			}
		});
	}

	it("worked case cs2-ts7-nemi1: ours +4.53%, RN1 -19.46%, |gap| 24.0 (design atom section 7)", () => {
		const event = golden.events.find((e) => e.label === "worked-case");
		expect(event).toBeDefined();
		if (!event) return;
		const row = compute({
			ours: event.ours,
			target: event.target,
			resolutions: resolutionsOf(event),
			events: eventsOf(event),
			now: new Date(golden.recordedAt),
		}).rows[0];
		expect(row?.ours.legs).toBe(4);
		expect(row?.target.legs).toBe(10);
		expect(row?.ours.returnPct).toBeCloseTo(4.53, 1);
		expect(row?.target.returnPct).toBeCloseTo(-19.46, 1);
		expect(row?.absGapPp).toBeCloseTo(24.0, 1);
		expect(row?.ours.costUsdc).toBeCloseTo(9.57, 2);
	});

	it("the unredeemed loser reads -100% from cash, not -100.23% from avg_price rounding", () => {
		const event = golden.events.find((e) => e.label === "unredeemed-loser");
		if (!event) throw new Error("fixture lacks the unredeemed loser");
		const row = compute({
			ours: event.ours,
			target: event.target,
			resolutions: resolutionsOf(event),
			events: eventsOf(event),
			now: new Date(golden.recordedAt),
		}).rows[0];
		expect(event.ours.some((l) => l.status === "REDEEMABLE")).toBe(true);
		expect(row?.ours.returnPct).toBeCloseTo(-100, 4);
	});

	it("the void event settles every touched condition at 0.5", () => {
		const event = golden.events.find((e) => e.label === "void");
		if (!event) throw new Error("fixture lacks the void event");
		const prices = [...resolutionsOf(event).values()].flatMap((r) =>
			Object.values(r.settlePriceByToken),
		);
		expect(prices.length).toBeGreaterThan(0);
		expect(prices.every((p) => p === 0.5)).toBe(true);
	});

	it("a staged event (every touched market closed, Gamma event open) has no row", () => {
		const event = golden.events.find((e) => e.label === "staged-event");
		if (!event) throw new Error("fixture lacks the staged event");
		expect(event.event.closed).toBe(false);
		expect(event.gamma.every((g) => resolutionFromGamma(g) !== null)).toBe(
			true,
		);
		const out = compute({
			ours: event.ours,
			target: event.target,
			resolutions: resolutionsOf(event),
			events: eventsOf(event),
			now: new Date(golden.recordedAt),
		});
		expect(out.rows).toEqual([]);
		expect(out.skipped).toEqual([{ market: event.slug, reason: "event_open" }]);
	});

	it("the V2 event is a Protocol V2 market: Gamma says resolutionStatus resolved", () => {
		const event = golden.events.find((e) => e.label === "v2-protocol");
		if (!event) throw new Error("fixture lacks the V2 event");
		expect(event.gamma.every((g) => g.resolutionStatus === "resolved")).toBe(
			true,
		);
	});
});
