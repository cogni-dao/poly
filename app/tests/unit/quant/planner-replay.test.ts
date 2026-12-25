// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
// Fixtures are hand-built frames in the capture-game.mjs shape: they prove
// arithmetic and code paths only, never venue behaviour. No result uses them.
// Links: https://poly.cognidao.org/work/items/task.1791071211
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	calibrate,
	type PlanFn,
	pairedDifference,
	pairingLine,
	pairingStats,
	parseCaptureText,
	parseConfigSpec,
	type ReplayOptions,
	realFillsInWindows,
	replayWarnings,
	runReplay,
	tstat,
	wilson,
} from "../../../../scripts/quant/planner-replay-lib";
import {
	RN1_V2_REFERENCE_CONFIG,
	resolveReplayConfig,
} from "../../../../scripts/quant/replay-config";
import { hashCanonical } from "../../../src/features/algorithms/contract";
import { MarketMakerConfigSchema } from "../../../src/features/algorithms/market-maker/definition";
import {
	type MarketMakerConfig,
	type MarketMakerInput,
	type MarketMakerPlan,
	marketMakerGameStateKey,
	planTwoSidedQuotes,
} from "../../../src/features/algorithms/market-maker/planner/plan";
import { MARKET_MAKER_REFERENCE_CONFIG } from "../../../src/features/algorithms/market-maker/presets";

const CFG = MARKET_MAKER_REFERENCE_CONFIG as MarketMakerConfig;
const OPTS: ReplayOptions = {
	cycleMs: 1_000,
	placeLatencyMs: 100,
	orderRefreshMs: 300_000,
	markoutsMs: [60_000, 300_000],
};
const A = "A";
const B = "B";

const line = (o: unknown): string => JSON.stringify(o);
const book = (
	t: number,
	token: string,
	bid: string,
	ask: string,
	size = "10",
) =>
	line({
		kind: "ws",
		recvMs: t,
		frame: [
			{
				event_type: "book",
				asset_id: token,
				timestamp: String(t),
				bids: [{ price: bid, size }],
				asks: [{ price: ask, size }],
			},
		],
	});
const trade = (
	t: number,
	token: string,
	price: string,
	size: string,
	side = "SELL",
) =>
	line({
		kind: "ws",
		recvMs: t,
		frame: [
			{
				event_type: "last_trade_price",
				asset_id: token,
				timestamp: String(t),
				price,
				size,
				side,
			},
		],
	});
const head = (extra: string[] = []): string[] => [
	line({
		kind: "header",
		startedAtMs: 0,
		event: { slug: "ev" },
		markets: [
			{
				conditionId: "c1",
				slug: "m1",
				tokenIds: [A, B],
				outcomes: ["Aa", "Bb"],
			},
		],
	}),
	line({
		kind: "metadata",
		recvMs: 0,
		key: "c1",
		body: {
			minimum_tick_size: 0.01,
			minimum_order_size: 5,
			neg_risk: false,
			accepting_orders: true,
			maker_base_fee: 0,
		},
	}),
	line({
		kind: "game",
		recvMs: 0,
		key: "c1",
		body: [
			{
				closed: false,
				outcomePrices: '["0.5","0.5"]',
				events: {
					startTime: "1970-01-01T00:00:00Z",
					ended: false,
					live: true,
					period: "Q1",
				},
			},
		],
	}),
	...extra,
];

// A stub planner: one BUY of A at 0.40 x5 whenever the market holds no own order.
const seen: MarketMakerInput[] = [];
const stub: PlanFn = (input) => {
	seen.push(input);
	const intents =
		input.ownOrders.length === 0
			? [
					{
						tokenId: A,
						outcome: "Aa",
						level: 0,
						limitPrice: 0.4,
						shares: 5,
						sizeUsdc: 2,
					},
				]
			: [];
	return {
		status: "ready",
		reason: "quoted",
		detail: null,
		quotes: intents,
		intents,
		cancels: [],
		takes: [],
		diagnostics: { fairA: 0.5 },
	} as unknown as MarketMakerPlan;
};
const planner = { plan: stub, gameStateKey: marketMakerGameStateKey };
const both = (t: number) => [
	book(t, A, "0.40", "0.60"),
	book(t, B, "0.40", "0.60"),
];

describe("planner replay lib", () => {
	it("queue-behind: a print under the queue ahead does not fill, a bigger one fills the excess only", () => {
		const cap = parseCaptureText(
			head([
				...both(1_000),
				trade(3_000, A, "0.40", "7"), // queue 10 -> 3, no fill
				trade(3_500, A, "0.40", "4"), // 4 > 3: fills 1 share
				book(400_000, A, "0.40", "0.60"),
			]).join("\n"),
		);
		const r = runReplay(cap, CFG, planner, OPTS);
		expect(r.fills).toHaveLength(1);
		expect(r.fills[0]?.shares).toBeCloseTo(1, 9);
		expect(r.fills[0]?.price).toBe(0.4);
		expect(r.fills[0]?.queueAheadAtPlacement).toBe(10);
	});

	it("a print through our price fills us without queue; a print above does not", () => {
		const cap = parseCaptureText(
			head([
				...both(1_000),
				trade(3_000, A, "0.41", "50"),
				trade(3_200, A, "0.39", "50"),
			]).join("\n"),
		);
		const r = runReplay(cap, CFG, planner, OPTS);
		expect(r.fills.map((f) => f.price)).toEqual([0.4]);
		expect(r.fills[0]?.shares).toBe(5);
	});

	it("a BUY print on the complement presses the token at 1 - q", () => {
		const cap = parseCaptureText(
			head([...both(1_000), trade(3_000, B, "0.60", "20", "BUY")]).join("\n"),
		);
		const r = runReplay(cap, CFG, planner, OPTS);
		expect(r.fills).toHaveLength(1); // 1 - 0.60 = 0.40 at our price, 20 > queue 10
	});

	it("markout is mid at t+h minus price in cents, and None when the capture ends first", () => {
		const frames = [
			...both(1_000),
			trade(3_000, A, "0.39", "50"),
			book(30_000, A, "0.44", "0.46"),
		];
		const long = runReplay(
			parseCaptureText(
				head([...frames, book(400_000, A, "0.44", "0.46")]).join("\n"),
			),
			CFG,
			planner,
			OPTS,
		);
		expect(long.fills[0]?.markoutCents[0]).toBeCloseTo(5, 6);
		expect(long.fills[0]?.markoutCents[1]).toBeCloseTo(5, 6);
		const short = runReplay(
			parseCaptureText(
				head([...frames, book(40_000, A, "0.44", "0.46")]).join("\n"),
			),
			CFG,
			planner,
			OPTS,
		);
		expect(short.fills[0]?.markoutCents).toEqual([null, null]);
	});

	it("net is a mark and UNSETTLED until a game record says closed with prices in {0,1}", () => {
		const frames = [
			...both(1_000),
			trade(3_000, A, "0.39", "50"),
			book(10_000, A, "0.44", "0.46"),
		];
		const open = runReplay(
			parseCaptureText(head(frames).join("\n")),
			CFG,
			planner,
			OPTS,
		);
		expect(open.markets[0]?.settled).toBe(false);
		expect(open.markets[0]?.netUsdc).toBeCloseTo(5 * (0.45 - 0.4), 6);
		const closed = line({
			kind: "game",
			recvMs: 20_000,
			key: "c1",
			body: [
				{
					closed: true,
					outcomePrices: '["1","0"]',
					events: { ended: true, live: false },
				},
			],
		});
		const won = runReplay(
			parseCaptureText(head([...frames, closed]).join("\n")),
			CFG,
			planner,
			OPTS,
		);
		expect(won.markets[0]?.settled).toBe(true);
		expect(won.markets[0]?.netUsdc).toBeCloseTo(5 * (1 - 0.4), 6);
	});

	it("a game record with prices 1/0 but closed=false stays UNSETTLED", () => {
		const open = line({
			kind: "game",
			recvMs: 20_000,
			key: "c1",
			body: [
				{
					closed: false,
					outcomePrices: '["1","0"]',
					events: { ended: false, live: true },
				},
			],
		});
		const r = runReplay(
			parseCaptureText(
				head([...both(1_000), trade(3_000, A, "0.39", "50"), open]).join("\n"),
			),
			CFG,
			planner,
			OPTS,
		);
		expect(r.markets[0]?.settled).toBe(false);
	});

	it("markout 60 s is present and 300 s is None when the capture ends between them", () => {
		const r = runReplay(
			parseCaptureText(
				head([
					...both(1_000),
					trade(3_000, A, "0.39", "50"),
					book(30_000, A, "0.44", "0.46"),
					book(100_000, A, "0.44", "0.46"),
				]).join("\n"),
			),
			CFG,
			planner,
			OPTS,
		);
		expect(r.fills[0]?.markoutCents[0]).toBeCloseTo(5, 6);
		expect(r.fills[0]?.markoutCents[1]).toBeNull();
	});

	it("a gap clears own orders and books: no fill after it until a new book frame", () => {
		const gap = line({ kind: "gap", fromMs: 2_500, toMs: 2_900 });
		const frames = [...both(1_000), trade(3_000, A, "0.39", "50")];
		const without = parseCaptureText(head(frames).join("\n"));
		expect(runReplay(without, CFG, planner, OPTS).fills).toHaveLength(1);
		const withGap = parseCaptureText(
			head([
				frames[0] as string,
				frames[1] as string,
				gap,
				frames[2] as string,
			]).join("\n"),
		);
		expect(runReplay(withGap, CFG, planner, OPTS).fills).toHaveLength(0);
	});

	it("passes the placement metadata the quote hold needs on the next cycle", () => {
		seen.length = 0;
		runReplay(
			parseCaptureText(
				head([...both(1_000), book(8_000, A, "0.40", "0.60")]).join("\n"),
			),
			CFG,
			planner,
			OPTS,
		);
		const withOrder = seen.find((i) => i.ownOrders.length > 0);
		expect(withOrder?.ownOrders[0]?.fairAtPlacement).toBe(0.5);
		expect(withOrder?.ownOrders[0]?.gameStateKeyAtPlacement).toContain("Q1");
		expect(withOrder?.tokens[0]?.bookHistory?.length).toBeGreaterThan(0);
	});

	it("warns, never refuses, for takes and lane-only keys, and still runs", () => {
		const cap = parseCaptureText(head(both(1_000)).join("\n"));
		const cfg = { ...CFG, takerHedgeBandShares: 5 };
		expect(() => runReplay(cap, cfg, planner, OPTS)).not.toThrow();
		const w = replayWarnings("X", cfg, { lookaheadMs: 1 });
		expect(w).toHaveLength(2);
		expect(w[0]).toContain("never executes the take");
		expect(replayWarnings("X", CFG, {})).toEqual([]);
	});

	it("hedgeCapBasis: passes the simulated fills as lots, oldest first, counts bound plans and warns SIMULATED", () => {
		const cap = parseCaptureText(
			head([
				...both(1_000),
				trade(3_000, A, "0.39", "50"), // fills our 5 @0.40
				trade(9_000, A, "0.39", "50"), // the next order fills 5 more
				book(20_000, A, "0.40", "0.60"),
			]).join("\n"),
		);
		const cfg = { ...CFG, hedgeCapBasis: "unmatched" as const };
		const bound: PlanFn = (input) => {
			const p = stub(input) as unknown as { diagnostics: object };
			return {
				...p,
				diagnostics: { ...p.diagnostics, hedgeCapBound: true },
			} as unknown as MarketMakerPlan;
		};
		seen.length = 0;
		const r = runReplay(
			cap,
			cfg,
			{ plan: bound, gameStateKey: marketMakerGameStateKey },
			OPTS,
		);
		expect(r.fills.length).toBeGreaterThanOrEqual(2);
		const last = seen[seen.length - 1];
		const held = last?.account.holdings.find((h) => h.tokenId === A);
		expect(held?.lots?.map((l) => l.shares)).toEqual(
			r.fills.map((f) => f.shares),
		);
		expect(held?.lots?.reduce((a, l) => a + l.shares, 0)).toBeCloseTo(
			held?.shares ?? -1,
			9,
		);
		expect(r.plans).toBeGreaterThan(0);
		expect(r.hedgeCapBound).toBe(r.plans);
		expect(replayWarnings("X", cfg, {})[0]).toContain("SIMULATED");

		seen.length = 0;
		const plain = runReplay(cap, CFG, planner, OPTS);
		expect(plain.hedgeCapBound).toBe(0);
		expect(
			seen.every((i) => i.account.holdings.every((h) => h.lots === undefined)),
		).toBe(true);
	});

	it("the real planner refuses a one-sided book and the replay quotes nothing (falsifier)", () => {
		const cap = parseCaptureText(
			head([
				book(1_000, A, "0.40", "0.60"),
				line({
					kind: "ws",
					recvMs: 1_000,
					frame: [
						{
							event_type: "book",
							asset_id: B,
							timestamp: "1000",
							bids: [],
							asks: [{ price: "0.60", size: "10" }],
						},
					],
				}),
				trade(5_000, A, "0.30", "100"),
			]).join("\n"),
		);
		const r = runReplay(
			cap,
			CFG,
			{ plan: planTwoSidedQuotes, gameStateKey: marketMakerGameStateKey },
			OPTS,
		);
		expect(r.fills).toHaveLength(0);
		expect(
			Object.keys(r.refusedByReason).every((k) =>
				k.startsWith("one_sided_book"),
			),
		).toBe(true);
	});
});

describe("config spec and statistics", () => {
	it("parses preset id and key=value overrides and hashes like the app", () => {
		const { presetId, overrides } = parseConfigSpec(
			"R,minHalfSpreadCents=1,pairSum=0.98,realizedLegCap=false",
		);
		expect(presetId).toBe("R");
		expect(overrides).toEqual({
			minHalfSpreadCents: 1,
			pairSum: 0.98,
			realizedLegCap: false,
		});
		const cfg = MarketMakerConfigSchema.parse({ ...CFG, ...overrides });
		expect(hashCanonical(cfg)).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(() => parseConfigSpec("R,bad")).toThrow();
	});

	it("paired difference counts a no-fill event as 0 and the t statistic is the paired t", () => {
		const ref = [
			{ eventSlug: "a", net: 0, settledMarkets: 0, markets: 1, fills: 0 },
			{ eventSlug: "b", net: 1, settledMarkets: 0, markets: 1, fills: 1 },
			{ eventSlug: "c", net: 0, settledMarkets: 0, markets: 1, fills: 0 },
		];
		const arm = [
			{ eventSlug: "a", net: 0, settledMarkets: 0, markets: 1, fills: 0 },
			{ eventSlug: "b", net: 2, settledMarkets: 0, markets: 1, fills: 2 },
			{ eventSlug: "c", net: 1, settledMarkets: 0, markets: 1, fills: 1 },
		];
		const d = pairedDifference(ref, arm);
		expect(d).toMatchObject({ n: 3, noFillEvents: 1 });
		expect(d.mean).toBeCloseTo(2 / 3, 9);
		expect(d.t).toBeCloseTo(tstat([0, 1, 1]), 9);
	});

	it("calibration reports recall within 30 s and 1 tick, and says UNDERPOWERED under 20 real fills", () => {
		const real = [
			{ tMs: 100_000, tokenId: A, price: 0.4, shares: 5 },
			{ tMs: 500_000, tokenId: A, price: 0.4, shares: 5 },
		];
		const replay = [
			{ t: 110_000, tokenId: A, price: 0.41, shares: 5 },
		] as never;
		const c = calibrate(real, replay, 0.01);
		expect(c.recallHits).toBe(1);
		expect(c.recall).toBeCloseTo(0.5, 9);
		expect(c.underpowered).toBe(true);
		const [lo, hi] = wilson(1, 2);
		expect(lo).toBeLessThan(0.5);
		expect(hi).toBeGreaterThan(0.5);
	});
});

describe("calibration windows", () => {
	it("keeps a real fill only inside a captured segment of its own token, both ends", () => {
		const w = [
			{ tokenIds: [A, B], startMs: 1_000, endMs: 5_000 },
			{ tokenIds: [A, B], startMs: 9_000, endMs: 12_000 },
		];
		const fill = (tMs: number, tokenId = A) => ({
			tMs,
			tokenId,
			price: 0.4,
			shares: 5,
		});
		const kept = realFillsInWindows(
			[fill(2_000), fill(7_000), fill(10_000), fill(13_000), fill(2_000, "Z")],
			w,
		);
		expect(kept.map((f) => f.tMs)).toEqual([2_000, 10_000]);
	});
});

describe("planner replay CLI", () => {
	const src = readFileSync(
		join(__dirname, "../../../../scripts/quant/planner-replay.ts"),
		"utf8",
	);
	it("imports the real planner entry point and mutates no hub or config", () => {
		expect(src).toContain("market-maker/planner/plan");
		expect(src).toContain("planTwoSidedQuotes");
		expect(src).not.toMatch(/method:\s*"(POST|PATCH|PUT|DELETE)"/);
		expect(src).not.toMatch(/writeFileSync|COGNI_NODE_API_KEY/);
	});
	it("prints the never-judge label and checks the planner tree against git", () => {
		expect(src).toContain("NEVER JUDGES A PRESET");
		expect(src).toContain("git");
		expect(src).toContain("MISMATCH");
	});
});

describe("pairingStats", () => {
	const mk = (
		fills: number,
		held: { shares: number; costUsdc: number }[],
	): Parameters<typeof pairingStats>[0][number] => ({
		conditionId: "c",
		slug: "m",
		fills,
		costUsdc: 0,
		valueUsdc: 0,
		netUsdc: 0,
		settled: true,
		held: held.map((h, i) => ({ tokenId: `t${i}`, outcome: `o${i}`, ...h })),
	});

	it("counts matched shares on both legs and takes the median whole-token pair cost", () => {
		const r = pairingStats([
			// 10 @ 0.46 and 5 @ 0.50: matched 5 pairs (10 shares), pair cost 0.96
			mk(3, [
				{ shares: 10, costUsdc: 4.6 },
				{ shares: 5, costUsdc: 2.5 },
			]),
			// 4 @ 0.49 and 4 @ 0.50: matched 4 pairs (8 shares), pair cost 0.99
			mk(2, [
				{ shares: 4, costUsdc: 1.96 },
				{ shares: 4, costUsdc: 2.0 },
			]),
			// one leg only: held, never matched
			mk(1, [{ shares: 5, costUsdc: 2.4 }]),
			// no fills
			mk(0, []),
		]);
		expect(r.marketsWithFills).toBe(3);
		expect(r.marketsPaired).toBe(2);
		expect(r.heldShares).toBe(28);
		expect(r.matchedShares).toBe(18);
		expect(r.matchedSharePct).toBeCloseTo((100 * 18) / 28, 10);
		expect(r.bothOutcomesPct).toBeCloseTo((100 * 2) / 3, 10);
		expect(r.medianPairCost).toBeCloseTo((0.96 + 0.99) / 2, 10);
	});

	it("counts markets with fills, not fills, for the readable floor input", () => {
		// 14 fills in 8 markets: marketsWithFills is 8, which the printed line marks UNREADABLE (under 10).
		const r = pairingStats(
			Array.from({ length: 8 }, (_, i) =>
				mk(i < 6 ? 2 : 1, [{ shares: 5, costUsdc: 2.4 }]),
			),
		);
		expect(r.marketsWithFills).toBe(8);
		expect(r.marketsPaired).toBe(0);
	});

	it("marks an arm UNREADABLE under 10 markets with fills, whatever the fill count", () => {
		const some = (n: number) =>
			Array.from({ length: n }, () => mk(5, [{ shares: 5, costUsdc: 2.4 }]));
		expect(pairingLine("", "arm", some(9))).toContain(
			"UNREADABLE (under 10 markets with fills)",
		);
		expect(pairingLine("", "arm", some(10))).not.toContain("UNREADABLE");
		expect(pairingLine("-settled", "arm", some(10))).toMatch(
			/^summary-pairing-settled arm: both-outcomes markets 0 of 10 with fills \(0\.0%\), n 10 markets, 50 fills;.*median pair cost n\/a/,
		);
	});

	it("is zero and null when nothing is held or paired", () => {
		expect(pairingStats([])).toMatchObject({
			matchedSharePct: 0,
			bothOutcomesPct: 0,
			medianPairCost: null,
			marketsPaired: 0,
		});
		expect(
			pairingStats([mk(1, [{ shares: 5, costUsdc: 2 }])]).medianPairCost,
		).toBeNull();
	});
});

describe("RN1_V2 planner replay (task.1791071299)", () => {
	it("runs runReplay cleanly under RN1_V2 and forwards lots for hedgeCapBasis=unmatched", () => {
		const { config } = resolveReplayConfig("RN1_V2");
		expect(config).toEqual(RN1_V2_REFERENCE_CONFIG);
		const t0 = 1_766_200_000_000;
		const capture = parseCaptureText(
			[
				line({
					kind: "header",
					eventSlug: "nba-test-rn1-v2",
					startedAtMs: t0,
					markets: [
						{
							conditionId: `0x${"aa".repeat(32)}`,
							slug: "nba-test-rn1-v2",
							tokenIds: [A, B],
							outcomes: ["Yes", "No"],
						},
					],
				}),
				line({
					kind: "metadata",
					recvMs: t0,
					key: `0x${"aa".repeat(32)}`,
					body: {
						minimum_tick_size: 0.01,
						minimum_order_size: 5,
						neg_risk: false,
						accepting_orders: true,
						maker_base_fee: 0,
					},
				}),
				line({
					kind: "game",
					recvMs: t0,
					key: `0x${"aa".repeat(32)}`,
					body: [
						{
							events: {
								live: true,
								ended: false,
								startTime: new Date(t0 - 60_000).toISOString(),
							},
							closed: false,
						},
					],
				}),
				book(t0, A, "0.49", "0.51", "20"),
				book(t0, B, "0.49", "0.51", "20"),
				trade(t0 + 2_000, A, "0.48", "10", "SELL"),
				book(t0 + 5_000, A, "0.49", "0.51", "20"),
				book(t0 + 5_000, B, "0.49", "0.51", "20"),
			].join("\n"),
		);
		const res = runReplay(
			capture,
			config,
			{ plan: planTwoSidedQuotes, gameStateKey: marketMakerGameStateKey },
			OPTS,
		);
		expect(res.plans).toBeGreaterThan(0);
		expect(res.hedgeLotsUnknown).toBe(0);
	});
});

describe("bidDepthWithin2c legacy planner replay parity (task.1791071306)", () => {
	const t0 = 1_766_200_000_000;
	const cond = `0x${"bb".repeat(32)}`;
	const multiBook = (
		t: number,
		token: string,
		bids: ReadonlyArray<{ price: string; size: string }>,
		asks: ReadonlyArray<{ price: string; size: string }>,
	) =>
		line({
			kind: "ws",
			recvMs: t,
			frame: [
				{
					event_type: "book",
					asset_id: token,
					timestamp: String(t),
					bids,
					asks,
				},
			],
		});

	const preamble = () => [
		line({
			kind: "header",
			eventSlug: "nba-test-depth2c",
			startedAtMs: t0,
			markets: [
				{
					conditionId: cond,
					slug: "nba-test-depth2c",
					tokenIds: [A, B],
					outcomes: ["Yes", "No"],
				},
			],
		}),
		line({
			kind: "metadata",
			recvMs: t0,
			key: cond,
			body: {
				minimum_tick_size: 0.01,
				minimum_order_size: 5,
				neg_risk: false,
				accepting_orders: true,
				maker_base_fee: 0,
			},
		}),
		line({
			kind: "game",
			recvMs: t0,
			key: cond,
			body: [
				{
					events: {
						live: true,
						ended: false,
						startTime: new Date(t0 - 60_000).toISOString(),
					},
					closed: false,
				},
			],
		}),
	];

	it("sums bids within 2c cutoff (excluding deeper levels) and triggers depth_collapse_pause", () => {
		const capture = parseCaptureText(
			[
				...preamble(),
				// Token A within 2c of 0.49 = 0.49(40)+0.48(30)+0.47(30) = 100; 0.46(999) excluded.
				multiBook(
					t0,
					A,
					[
						{ price: "0.49", size: "40" },
						{ price: "0.48", size: "30" },
						{ price: "0.47", size: "30" },
						{ price: "0.46", size: "999" },
					],
					[{ price: "0.51", size: "20" }],
				),
				multiBook(
					t0,
					B,
					[
						{ price: "0.49", size: "50" },
						{ price: "0.47", size: "50" },
						{ price: "0.45", size: "500" },
					],
					[{ price: "0.51", size: "20" }],
				),
				// Dual collapse at t0 + 1_000 (100 -> 20 on both legs = 80% drop).
				multiBook(
					t0 + 1_000,
					A,
					[
						{ price: "0.49", size: "20" },
						{ price: "0.46", size: "999" },
					],
					[{ price: "0.51", size: "20" }],
				),
				multiBook(
					t0 + 1_000,
					B,
					[
						{ price: "0.49", size: "10" },
						{ price: "0.47", size: "10" },
					],
					[{ price: "0.51", size: "20" }],
				),
				// Advance past t0 + 2_000 so the collapsed frame is evaluated on cycle.
				multiBook(
					t0 + 2_500,
					A,
					[{ price: "0.49", size: "20" }],
					[{ price: "0.51", size: "20" }],
				),
				multiBook(
					t0 + 2_500,
					B,
					[{ price: "0.49", size: "20" }],
					[{ price: "0.51", size: "20" }],
				),
			].join("\n"),
		);
		const inputs: MarketMakerInput[] = [];
		const reasons: string[] = [];
		const pauseCfg = {
			...RN1_V2_REFERENCE_CONFIG,
			depthCollapsePauseMs: 2_000,
		} as MarketMakerConfig;
		const plan: PlanFn = (input, cfg) => {
			inputs.push(input);
			const res = planTwoSidedQuotes(input, cfg);
			reasons.push(res.reason);
			return res;
		};
		runReplay(
			capture,
			pauseCfg,
			{ plan, gameStateKey: marketMakerGameStateKey },
			OPTS,
		);
		expect(inputs[0]?.tokens[0]?.bookHistory?.[0]?.bidDepthWithin2c).toBe(100);
		expect(inputs[0]?.tokens[1]?.bookHistory?.[0]?.bidDepthWithin2c).toBe(100);
		expect(reasons).toContain("depth_collapse_pause");
	});

	it("strips prior bidDepthWithin2c immutably on crossed and one-sided book updates", () => {
		const invalidCases = [
			// Crossed A at t0 + 1_000.
			{
				bids: [{ price: "0.52", size: "10" }],
				asks: [{ price: "0.51", size: "20" }],
			},
			// One-sided A at t0 + 1_000.
			{
				bids: [{ price: "0.49", size: "10" }],
				asks: [],
			},
		];
		for (const badBook of invalidCases) {
			const capture = parseCaptureText(
				[
					...preamble(),
					multiBook(
						t0,
						A,
						[{ price: "0.49", size: "100" }],
						[{ price: "0.51", size: "20" }],
					),
					multiBook(
						t0,
						B,
						[{ price: "0.49", size: "100" }],
						[{ price: "0.51", size: "20" }],
					),
					multiBook(t0 + 1_000, A, badBook.bids, badBook.asks),
					multiBook(
						t0 + 1_000,
						B,
						[{ price: "0.49", size: "10" }],
						[{ price: "0.51", size: "20" }],
					),
					// Re-open A at 20 (would look like 100 -> 20 collapse if prior depth survived).
					multiBook(
						t0 + 2_000,
						A,
						[{ price: "0.49", size: "20" }],
						[{ price: "0.51", size: "20" }],
					),
					multiBook(
						t0 + 2_000,
						B,
						[{ price: "0.49", size: "20" }],
						[{ price: "0.51", size: "20" }],
					),
					// Advance to t0 + 3_000 so cycle(t0 + 3_000) evaluates the uncrossed re-open
					// while t0 is still inside BOOK_WINDOW_MS (5_000 ms) and 2_000 ms of t0 + 2_000.
					multiBook(
						t0 + 3_000,
						A,
						[{ price: "0.49", size: "20" }],
						[{ price: "0.51", size: "20" }],
					),
					multiBook(
						t0 + 3_000,
						B,
						[{ price: "0.49", size: "20" }],
						[{ price: "0.51", size: "20" }],
					),
				].join("\n"),
			);
			const inputs: MarketMakerInput[] = [];
			const reasons: string[] = [];
			const pauseCfg = {
				...RN1_V2_REFERENCE_CONFIG,
				depthCollapsePauseMs: 2_000,
			} as MarketMakerConfig;
			const plan: PlanFn = (input, cfg) => {
				inputs.push(input);
				const res = planTwoSidedQuotes(input, cfg);
				reasons.push(res.reason);
				return res;
			};
			runReplay(
				capture,
				pauseCfg,
				{ plan, gameStateKey: marketMakerGameStateKey },
				OPTS,
			);
			expect(inputs.length).toBe(3);
			expect(inputs[0]?.tokens[0]?.bookHistory?.[0]?.bidDepthWithin2c).toBe(
				100,
			);
			expect(
				inputs[2]?.tokens[0]?.bookHistory?.[0]?.bidDepthWithin2c,
			).toBeUndefined();
			expect(
				inputs[2]?.tokens[0]?.bookHistory?.find(
					(f) => f.observedAtMs === t0 + 2_000,
				)?.bidDepthWithin2c,
			).toBe(20);
			expect(reasons).not.toContain("depth_collapse_pause");
		}
	});
});
