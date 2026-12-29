// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	DEFAULT_METAR_LOCK_CONFIG,
	evaluateMetarLock,
	floorToTick,
	HARD_UPPER_TAIL_BAN_PRICE,
	joinMetarLockInput,
	METAR_LOCK_ALGORITHM_ID,
	METAR_LOCK_CODE_VERSION,
	METAR_LOCK_CONFIG_CONTRACT,
	METAR_LOCK_INPUT_CONTRACT,
	METAR_LOCK_REASON_CLASSES,
	METAR_LOCK_REASONS,
	type MetarLockConfig,
	MetarLockConfigSchema,
	type MetarLockInput,
	planMetarLockOrders,
	splitMetarLockInput,
} from "../../../../scripts/quant/weather-metar-lock-planner";
import {
	filterRoutineCadenceRecords,
	parseBracketBounds,
	reduceRoutineMetarTimeline,
} from "../../../../scripts/quant/weather-metar-research";
import type { RawMetarRecord } from "../../../src/adapters/server/market-data/metar-weather-parser";

const BASE_NOW_MS = Date.UTC(2026, 11, 24, 16, 30, 0);
const DAY_START_MS = Date.UTC(2026, 11, 24, 0, 0, 0);
const DAY_END_MS = Date.UTC(2026, 11, 25, 0, 0, 0);

const BASE_METAR: NonNullable<MetarLockInput["metar"]> = {
	icao: "LIMC",
	metarType: "METAR",
	observedHigh: 5,
	latestTemp: 4,
	observedHighAtMs: BASE_NOW_MS - 2 * 3_600_000,
	lockActivatedAtMs: BASE_NOW_MS - 180_000,
	lockInvalidated: false,
	localHour: 17.33,
	routineObsCount: 16,
	observedAtMs: BASE_NOW_MS - 300_000,
};

function makeBaseInput(
	overrides: Partial<MetarLockInput> = {},
): MetarLockInput {
	return {
		conditionId: `0x${"b".repeat(64)}`,
		eventSlug: "highest-temperature-in-milan-on-december-24-2026",
		bracketLabel: "7°C",
		unit: "C",
		bracketMinInclusive: 7,
		bracketMaxInclusive: 7,
		yesTokenId: "yes-token-1",
		noTokenId: "no-token-1",
		tickSize: 0.01,
		minOrderShares: 5,
		acceptingOrders: true,
		pendingReview: null,
		yesBook: { bestBid: 0.08, bestAsk: 0.1, bidQueueAheadSh: 25 },
		noBook: { bestBid: 0.9, bestAsk: 0.92, bidQueueAheadSh: 20 },
		bookObservedAtMs: BASE_NOW_MS - 2_000,
		metar: { ...BASE_METAR },
		heldCostUsdc: 0,
		alreadyEntered: false,
		openOrders: [],
		nowMs: BASE_NOW_MS,
		dayEndUtcMs: DAY_END_MS,
		priorPeakSidePrice: null,
		...overrides,
	};
}

describe("parseBracketBounds", () => {
	it("parses all Polymarket daily temperature bracket formats", () => {
		expect(parseBracketBounds("between 38 and 39°F")).toEqual({
			unit: "F",
			kind: "range",
			minInclusive: 38,
			maxInclusive: 39,
		});
		expect(parseBracketBounds("38°F to 39°F")).toEqual({
			unit: "F",
			kind: "range",
			minInclusive: 38,
			maxInclusive: 39,
		});
		expect(parseBracketBounds("−2-−1°C")).toEqual({
			unit: "C",
			kind: "range",
			minInclusive: -2,
			maxInclusive: -1,
		});
		expect(parseBracketBounds("below 10°C")).toEqual({
			unit: "C",
			kind: "below",
			minInclusive: null,
			maxInclusive: 9,
		});
		expect(parseBracketBounds("10°C or below")).toEqual({
			unit: "C",
			kind: "below",
			minInclusive: null,
			maxInclusive: 10,
		});
		expect(parseBracketBounds("15°C or higher")).toEqual({
			unit: "C",
			kind: "above",
			minInclusive: 15,
			maxInclusive: null,
		});
		expect(parseBracketBounds("above 14°C")).toEqual({
			unit: "C",
			kind: "above",
			minInclusive: 15,
			maxInclusive: null,
		});
		expect(parseBracketBounds("10°C")).toEqual({
			unit: "C",
			kind: "exact",
			minInclusive: 10,
			maxInclusive: 10,
		});
		expect(parseBracketBounds("-4°C")).toEqual({
			unit: "C",
			kind: "exact",
			minInclusive: -4,
			maxInclusive: -4,
		});
	});

	it("returns null for empty, mixed-unit, or inverted ranges", () => {
		expect(parseBracketBounds("")).toBeNull();
		expect(parseBracketBounds("10°C to 50°F")).toBeNull();
		expect(parseBracketBounds("42°F to 40°F")).toBeNull();
		expect(parseBracketBounds("not a temperature")).toBeNull();
	});
});

describe("reduceRoutineMetarTimeline", () => {
	it("applies strict publication lag, local hour, and causal >5C glitch filtering", () => {
		const t0 = Date.UTC(2026, 11, 24, 12, 0, 0);
		const records: RawMetarRecord[] = [
			{
				icaoId: "EHAM",
				obsTime: t0 / 1_000,
				temp: 10,
				metarType: "METAR",
				rawOb: "METAR EHAM 241200Z 10/08 Q1015",
			},
			// Single +8C jump (glitch) must not raise observedHigh immediately.
			{
				icaoId: "EHAM",
				obsTime: (t0 + 1_800_000) / 1_000,
				temp: 18,
				metarType: "METAR",
				rawOb: "METAR EHAM 241230Z 18/08 Q1015",
			},
			// Next obs drops back to 9C, rejecting the glitch cleanly.
			{
				icaoId: "EHAM",
				obsTime: (t0 + 3_600_000) / 1_000,
				temp: 9,
				metarType: "METAR",
				rawOb: "METAR EHAM 241300Z 09/08 Q1015",
			},
			{
				icaoId: "EHAM",
				obsTime: (t0 + 5_400_000) / 1_000,
				temp: 9,
				metarType: "METAR",
				rawOb: "METAR EHAM 241330Z 09/08 Q1015",
			},
		];
		const pubLagMs = 300_000;
		const tl = reduceRoutineMetarTimeline({
			records,
			dayStartUtcMs: DAY_START_MS,
			dayEndUtcMs: DAY_END_MS,
			unit: "C",
			icao: "EHAM",
			pubLagMs,
		});
		expect(tl).toHaveLength(4);
		expect(tl[0]?.atMs).toBe(t0 + pubLagMs);
		expect(tl[0]?.localHour).toBeCloseTo(13, 4);
		expect(tl[1]?.observedHigh).toBe(10);
		expect(tl[2]?.observedHigh).toBe(10);
		expect(tl[2]?.tempDropFromHigh).toBe(1);
		expect(tl[3]?.hoursSinceHigh).toBeCloseTo(1.5, 4);
	});

	it("accepts a genuine >5C jump once confirmed by the following observation", () => {
		const t0 = Date.UTC(2026, 11, 24, 12, 0, 0);
		const records: RawMetarRecord[] = [
			{
				icaoId: "KLGA",
				obsTime: t0 / 1_000,
				temp: 10,
				metarType: "METAR",
				rawOb: "METAR KLGA 241200Z 10/05",
			},
			{
				icaoId: "KLGA",
				obsTime: (t0 + 3_600_000) / 1_000,
				temp: 17,
				metarType: "METAR",
				rawOb: "METAR KLGA 241300Z 17/05",
			},
			{
				icaoId: "KLGA",
				obsTime: (t0 + 7_200_000) / 1_000,
				temp: 16,
				metarType: "METAR",
				rawOb: "METAR KLGA 241400Z 16/05",
			},
		];
		const tl = reduceRoutineMetarTimeline({
			records,
			dayStartUtcMs: DAY_START_MS,
			dayEndUtcMs: DAY_END_MS,
			unit: "C",
			icao: "KLGA",
			pubLagMs: 0,
		});
		expect(tl[1]?.observedHigh).toBe(10);
		expect(tl[2]?.observedHigh).toBe(17);
	});

	it("fails closed with localHour=null for unknown ICAO codes", () => {
		const t0 = Date.UTC(2026, 11, 24, 12, 0, 0);
		const tl = reduceRoutineMetarTimeline({
			records: [
				{
					icaoId: "XXXX",
					obsTime: t0 / 1_000,
					temp: 20,
					metarType: "METAR",
					rawOb: "METAR XXXX 241200Z 20/10",
				},
			],
			dayStartUtcMs: DAY_START_MS,
			dayEndUtcMs: DAY_END_MS,
			unit: "C",
			icao: "XXXX",
			pubLagMs: 0,
		});
		expect(tl[0]?.localHour).toBeNull();
	});
});

describe("filterRoutineCadenceRecords", () => {
	const makeSeries = (
		icao: string,
		routineMins: number[],
		extraMins: number[],
	) => {
		const rows: RawMetarRecord[] = [];
		for (let h = 0; h < 12; h++) {
			for (const m of routineMins) {
				rows.push({
					icaoId: icao,
					obsTime: Date.UTC(2026, 11, 23, h, m, 0) / 1_000,
					temp: 31,
					metarType: "METAR",
					rawOb: `${icao} 23${String(h).padStart(2, "0")}${String(m).padStart(2, "0")}Z 31/25`,
				});
			}
		}
		for (const m of extraMins) {
			rows.push({
				icaoId: icao,
				obsTime: Date.UTC(2026, 11, 23, 5, m, 0) / 1_000,
				temp: 32,
				metarType: "METAR",
				rawOb: `COR ${icao} 2305${String(m).padStart(2, "0")}Z 32/25`,
			});
		}
		return rows;
	};

	it("strips off-cadence non-US SPECIs while keeping routine schedules", () => {
		const wsss = filterRoutineCadenceRecords(makeSeries("WSSS", [0, 30], [11]));
		expect(
			wsss.every((r) =>
				[0, 30].includes(new Date((r.obsTime ?? 0) * 1_000).getUTCMinutes()),
			),
		).toBe(true);
		expect(wsss).toHaveLength(24);

		const mpmg = filterRoutineCadenceRecords(makeSeries("MPMG", [0], [15]));
		expect(
			mpmg.every(
				(r) => new Date((r.obsTime ?? 0) * 1_000).getUTCMinutes() === 0,
			),
		).toBe(true);

		const sbgr = filterRoutineCadenceRecords(makeSeries("SBGR", [0], [10, 35]));
		expect(
			sbgr.every(
				(r) => new Date((r.obsTime ?? 0) * 1_000).getUTCMinutes() === 0,
			),
		).toBe(true);

		const cyyz = filterRoutineCadenceRecords(makeSeries("CYYZ", [0], [18]));
		expect(
			cyyz.every(
				(r) => new Date((r.obsTime ?? 0) * 1_000).getUTCMinutes() === 0,
			),
		).toBe(true);

		const eham = filterRoutineCadenceRecords(makeSeries("EHAM", [25, 55], []));
		expect(eham).toHaveLength(24);

		const eglc = filterRoutineCadenceRecords(makeSeries("EGLC", [20, 50], []));
		expect(eglc).toHaveLength(24);
	});

	it("passes sparse stations (<10 records) through unchanged", () => {
		const sparse: RawMetarRecord[] = [
			{
				icaoId: "TEST",
				obsTime: Date.UTC(2026, 11, 23, 1, 0, 0) / 1_000,
				temp: 10,
				metarType: "METAR",
				rawOb: "TEST 10/08",
			},
			{
				icaoId: "TEST",
				obsTime: Date.UTC(2026, 11, 23, 1, 17, 0) / 1_000,
				temp: 11,
				metarType: "METAR",
				rawOb: "TEST 11/08",
			},
			{
				icaoId: "TEST",
				obsTime: Date.UTC(2026, 11, 23, 2, 0, 0) / 1_000,
				temp: 10,
				metarType: "SPECI",
				rawOb: "SPECI TEST 10/08",
			},
		];
		expect(filterRoutineCadenceRecords(sparse)).toHaveLength(2);
	});
});

describe("planMetarLockOrders & evaluateMetarLock", () => {
	it("places deterministic eliminated_no post-only NO bid in [0.87, 0.95]", () => {
		const input = makeBaseInput({
			bracketLabel: "4°C",
			bracketMinInclusive: 4,
			bracketMaxInclusive: 4,
			noBook: { bestBid: 0.91, bestAsk: 0.93, bidQueueAheadSh: 15 },
		});
		const plan = planMetarLockOrders({
			input,
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(plan.status).toBe("ready");
		expect(plan.reason).toBe("lock_quote_placed");
		expect(plan.signalKind).toBe("eliminated_no");
		expect(plan.orders).toEqual([
			{
				market_id: `prediction-market:polymarket:${input.conditionId}`,
				condition_id: input.conditionId,
				token_id: input.noTokenId,
				outcome: "NO",
				side: "BUY",
				size_usdc: 18.2,
				shares: 20,
				limit_price: 0.91,
				position_branch: "eliminated_no",
			},
		]);
	});

	it("places fresh post-peak S2 NO above high and S3 YES containing high", () => {
		const s2 = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "7°C",
				bracketMinInclusive: 7,
				bracketMaxInclusive: 7,
				noBook: { bestBid: 0.92, bestAsk: 0.94 },
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(s2.status).toBe("ready");
		expect(s2.signalKind).toBe("post_peak_above_no");
		expect(s2.orders[0]?.outcome).toBe("NO");
		expect(s2.orders[0]?.limit_price).toBe(0.92);

		const s3 = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "5°C",
				bracketMinInclusive: 5,
				bracketMaxInclusive: 5,
				yesBook: { bestBid: 0.89, bestAsk: 0.91 },
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(s3.status).toBe("ready");
		expect(s3.signalKind).toBe("post_peak_winner_yes");
		expect(s3.orders[0]?.outcome).toBe("YES");
		expect(s3.orders[0]?.limit_price).toBe(0.89);
	});

	it("hard-bans >= 0.96 (LIMC Dec 24 7C NO @ 0.9695 regression) and schema rejects >= 0.96", () => {
		const limc = makeBaseInput({
			tickSize: 0.001,
			noBook: { bestBid: 0.9695, bestAsk: 0.975 },
		});
		const plan = planMetarLockOrders({
			input: limc,
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(plan.status).toBe("skipped");
		expect(plan.reason).toBe("price_banned_upper_tail");
		expect(plan.orders).toHaveLength(0);

		expect(
			MetarLockConfigSchema.safeParse({
				...DEFAULT_METAR_LOCK_CONFIG,
				maxEntryPrice: HARD_UPPER_TAIL_BAN_PRICE,
			}).success,
		).toBe(false);
	});

	it("refuses crowd-disagreement prices below floor (EHAM 0.74, SAEZ 0.675, KSEA 0.785)", () => {
		for (const badBid of [0.74, 0.675, 0.785]) {
			const plan = planMetarLockOrders({
				input: makeBaseInput({
					tickSize: 0.001,
					noBook: { bestBid: badBid, bestAsk: badBid + 0.01 },
				}),
				config: DEFAULT_METAR_LOCK_CONFIG,
			});
			expect(plan.status).toBe("skipped");
			expect(plan.reason).toBe("price_below_crowd_floor");
		}
	});

	it("blocks falling-knife entries when prior peak side price >= 0.96", () => {
		const plan = planMetarLockOrders({
			input: makeBaseInput({
				noBook: { bestBid: 0.93, bestAsk: 0.94 },
				priorPeakSidePrice: 0.97,
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(plan.status).toBe("skipped");
		expect(plan.reason).toBe("falling_knife_blocked");
	});

	it("refuses stale lock windows beyond maxLockAgeSec", () => {
		const plan = planMetarLockOrders({
			input: makeBaseInput({
				metar: {
					...BASE_METAR,
					lockActivatedAtMs: BASE_NOW_MS - 901_000,
				},
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(plan.status).toBe("skipped");
		expect(plan.reason).toBe("lock_window_expired");
	});

	it("cancels open orders immediately on rewarm or max hold expiration", () => {
		const openOrders = [
			{
				orderId: "ord-2",
				tokenId: "no-token-1",
				side: "BUY" as const,
				price: 0.9,
				shares: 20,
				placedAtMs: BASE_NOW_MS - 60_000,
			},
			{
				orderId: "ord-1",
				tokenId: "no-token-1",
				side: "BUY" as const,
				price: 0.91,
				shares: 10,
				placedAtMs: BASE_NOW_MS - 60_000,
			},
		];
		const rewarm = planMetarLockOrders({
			input: makeBaseInput({
				bookObservedAtMs: null, // rewarm cancel still fires even without fresh book
				openOrders,
				metar: {
					...BASE_METAR,
					lockInvalidated: true,
				},
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(rewarm.status).toBe("ready");
		expect(rewarm.reason).toBe("rewarm_cancel");
		expect(rewarm.orders).toHaveLength(0);
		expect(rewarm.cancellations.map((c) => c.order_id)).toEqual([
			"ord-1",
			"ord-2",
		]);

		const expired = planMetarLockOrders({
			input: makeBaseInput({
				openOrders: [
					{
						orderId: "ord-old",
						tokenId: "no-token-1",
						side: "BUY",
						price: 0.9,
						shares: 20,
						placedAtMs: BASE_NOW_MS - 3_601_000,
					},
				],
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(expired.status).toBe("ready");
		expect(expired.reason).toBe("lock_expired_cancel");
		expect(expired.cancellations[0]?.order_id).toBe("ord-old");
	});

	it("fails closed on SPECI, pendingReview=true, missing/stale facts, and caps", () => {
		expect(
			planMetarLockOrders({
				input: makeBaseInput({
					metar: { ...BASE_METAR, metarType: "SPECI" },
				}),
				config: DEFAULT_METAR_LOCK_CONFIG,
			}).reason,
		).toBe("no_lock_signal");

		expect(
			planMetarLockOrders({
				input: makeBaseInput({ pendingReview: true }),
				config: DEFAULT_METAR_LOCK_CONFIG,
			}).reason,
		).toBe("pending_dispute_review");

		expect(
			planMetarLockOrders({
				input: makeBaseInput({ metar: null }),
				config: DEFAULT_METAR_LOCK_CONFIG,
			}).reason,
		).toBe("invalid_input");

		expect(
			planMetarLockOrders({
				input: makeBaseInput({
					metar: {
						...BASE_METAR,
						observedAtMs: BASE_NOW_MS - 4_300_000,
					},
				}),
				config: DEFAULT_METAR_LOCK_CONFIG,
			}).reason,
		).toBe("stale_metar_fact");

		expect(
			planMetarLockOrders({
				input: makeBaseInput({ bookObservedAtMs: BASE_NOW_MS - 31_000 }),
				config: DEFAULT_METAR_LOCK_CONFIG,
			}).reason,
		).toBe("stale_book_fact");

		expect(
			planMetarLockOrders({
				input: makeBaseInput({ noBook: null }),
				config: DEFAULT_METAR_LOCK_CONFIG,
			}).reason,
		).toBe("invalid_input");

		expect(
			planMetarLockOrders({
				input: makeBaseInput({ alreadyEntered: true }),
				config: DEFAULT_METAR_LOCK_CONFIG,
			}).reason,
		).toBe("already_placed");

		expect(
			planMetarLockOrders({
				input: makeBaseInput({ heldCostUsdc: 50 }),
				config: DEFAULT_METAR_LOCK_CONFIG,
			}).reason,
		).toBe("market_cap_reached");

		expect(
			planMetarLockOrders({
				input: makeBaseInput({ heldCostUsdc: 47 }),
				config: DEFAULT_METAR_LOCK_CONFIG,
			}).reason,
		).toBe("below_min_order");
	});

	it("handles scale=100 (0.01) and scale=1000 (0.001) exact tick parity and diagnostic_cross cap", () => {
		expect(floorToTick(0.9389, 0.001)).toBe(0.938);
		expect(floorToTick(0.9389, 0.01)).toBe(0.93);
		expect(floorToTick(0.87, 0.01)).toBe(0.87);
		expect(floorToTick(0.87, 0.001)).toBe(0.87);

		const p100 = planMetarLockOrders({
			input: makeBaseInput({
				tickSize: 0.01,
				noBook: { bestBid: 0.9, bestAsk: 0.92 },
			}),
			config: { ...DEFAULT_METAR_LOCK_CONFIG, makerTickOffset: 1 },
		});
		const p1000 = planMetarLockOrders({
			input: makeBaseInput({
				tickSize: 0.001,
				noBook: { bestBid: 0.9, bestAsk: 0.92 },
			}),
			config: { ...DEFAULT_METAR_LOCK_CONFIG, makerTickOffset: 5 },
		});
		const p1000Exact = planMetarLockOrders({
			input: makeBaseInput({
				tickSize: 0.001,
				noBook: { bestBid: 0.938, bestAsk: 0.945 },
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		const p100InvalidOffset = planMetarLockOrders({
			input: makeBaseInput({
				tickSize: 0.001,
				noBook: { bestBid: 0.9, bestAsk: 0.92 },
			}),
			config: { ...DEFAULT_METAR_LOCK_CONFIG, makerTickOffset: 10 },
		});
		expect(p100.status).toBe("ready");
		expect(p1000.status).toBe("ready");
		expect(p1000Exact.status).toBe("ready");
		expect(p100.orders[0]?.limit_price).toBe(0.89);
		expect(p1000.orders[0]?.limit_price).toBe(0.895);
		expect(p1000Exact.orders[0]?.limit_price).toBe(0.938);
		expect(p100InvalidOffset.status).toBe("blocked");
		expect(p100InvalidOffset.reason).toBe("invalid_input");

		const crossCfg: MetarLockConfig = {
			...DEFAULT_METAR_LOCK_CONFIG,
			executionMode: "diagnostic_cross",
			crossSlippageCents: 3,
		};
		const cross = planMetarLockOrders({
			input: makeBaseInput({
				tickSize: 0.001,
				noBook: { bestBid: 0.92, bestAsk: 0.94 },
			}),
			config: crossCfg,
		});
		expect(cross.status).toBe("ready");
		expect(cross.orders[0]?.limit_price).toBe(0.95);
	});

	it("produces deterministic lineage invariant to runFacts timestamps and books", () => {
		const inputA = makeBaseInput();
		const inputB = makeBaseInput({
			nowMs: BASE_NOW_MS + 5_000,
			bookObservedAtMs: BASE_NOW_MS + 4_000,
			noBook: { bestBid: 0.91, bestAsk: 0.93 },
			openOrders: [],
		});
		const split = splitMetarLockInput(inputA);
		expect(joinMetarLockInput(split.facts, split.runFacts)).toEqual(inputA);

		const evalA = evaluateMetarLock({
			input: inputA,
			config: DEFAULT_METAR_LOCK_CONFIG,
			assignmentId: "asgn-1",
			correlationId: "corr-1",
		});
		const evalA2 = evaluateMetarLock({
			input: inputA,
			config: DEFAULT_METAR_LOCK_CONFIG,
			assignmentId: "asgn-1",
			correlationId: "corr-1",
		});
		const evalB = evaluateMetarLock({
			input: inputB,
			config: DEFAULT_METAR_LOCK_CONFIG,
			assignmentId: "asgn-1",
			correlationId: "corr-1",
		});

		expect(evalA).toEqual(evalA2);
		expect(evalA.lineage.input_snapshot_id).toBe(
			evalB.lineage.input_snapshot_id,
		);
		expect(evalA.lineage.algorithm_version_id).toMatch(/^sha256:[a-f0-9]{64}$/);
		expect(evalA.lineage.config_hash).toMatch(/^sha256:[a-f0-9]{64}$/);
	});

	it("maps every reason code to a decision class and enforces naming standard", () => {
		const bannedRe =
			/(^|[_./-])(v\d+|intelligent|smart|super|advanced|better|new|final|next|pro|rn1|mm-[a-e]|beefslayer)($|[_./-])/i;
		for (const reason of METAR_LOCK_REASONS) {
			expect(Object.hasOwn(METAR_LOCK_REASON_CLASSES, reason)).toBe(true);
			expect(reason).not.toMatch(bannedRe);
		}
		for (const id of [
			METAR_LOCK_ALGORITHM_ID,
			METAR_LOCK_CODE_VERSION,
			METAR_LOCK_INPUT_CONTRACT,
			METAR_LOCK_CONFIG_CONTRACT,
		]) {
			expect(id).not.toMatch(bannedRe);
		}
	});
});
