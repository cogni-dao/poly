// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { roundTenthsToWhole } from "@/adapters/server/market-data/metar-weather-parser";
import {
	ALGORITHM_DEFINITIONS,
	classifyAlgorithmDecision,
	computeAlgorithmTraceDigests,
	evaluateAlgorithm,
	projectAlgorithmMarketTrace,
} from "@/features/algorithms";
import {
	computeLocalHour,
	DEFAULT_METAR_LOCK_CONFIG,
	deriveMetarLockState,
	floorToTick,
	HARD_UPPER_TAIL_BAN_PRICE,
	joinMetarLockInput,
	MAX_BOOK_AGE_SEC,
	MAX_METAR_AGE_SEC,
	METAR_LOCK_ALGORITHM_ID,
	METAR_LOCK_CODE_VERSION,
	METAR_LOCK_CONFIG_CONTRACT,
	METAR_LOCK_CONTROL,
	METAR_LOCK_INPUT_CONTRACT,
	METAR_LOCK_REASON_CLASSES,
	METAR_LOCK_REASONS,
	type MetarLockConfig,
	MetarLockConfigSchema,
	type MetarLockInput,
	MetarLockInputSchema,
	MIN_MAKER_BID_DEPTH_SHARES,
	planMetarLockOrders,
	splitMetarLockInput,
} from "@/features/algorithms/metar-lock";
import { METAR_LOCK_PLANNER_DIGEST } from "@/features/algorithms/metar-lock/runtime";

const IMPLEMENTATION_REVISION = "0123456789abcdef0123456789abcdef01234567";
const BASE_NOW_MS = Date.UTC(2026, 11, 24, 16, 30, 0);
const DAY_END_MS = Date.UTC(2026, 11, 24, 23, 0, 0);

function makePostPeakObs(overrides: {
	highTempC?: number;
	latestTempC?: number;
	highAtMs?: number;
	latestAtMs?: number;
	isSpeci?: boolean;
}) {
	return [
		{
			obsAtMs: overrides.highAtMs ?? BASE_NOW_MS - 2 * 3_600_000,
			tempC: overrides.highTempC ?? 5,
			isSpeci: false,
		},
		{
			obsAtMs: overrides.latestAtMs ?? BASE_NOW_MS - 300_000,
			tempC: overrides.latestTempC ?? 4,
			isSpeci: overrides.isSpeci ?? false,
		},
	];
}

function makeBaseInput(
	overrides: Partial<MetarLockInput> = {},
): MetarLockInput {
	return {
		conditionId: `0x${"b".repeat(64)}`,
		eventId: "ev-milan-20261224",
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
		dayEndUtcMs: DAY_END_MS,
		stationIcao: "LIMC",
		stationUtcOffsetMin: 60,
		alreadyEntered: false,
		metarObs: makePostPeakObs({}),
		nowMs: BASE_NOW_MS,
		bookObservedAtMs: BASE_NOW_MS - 2_000,
		metarReceiptAtMs: BASE_NOW_MS - 5_000,
		yesBook: { bestBid: 0.08, bestAsk: 0.1, bidQueueAheadSh: 25 },
		noBook: { bestBid: 0.9, bestAsk: 0.92, bidQueueAheadSh: 25 },
		openOrders: [],
		...overrides,
	};
}

describe("metar-lock pure derivation from raw metarObs[]", () => {
	it("computes local hours across negative, positive, and half-hour UTC offsets", () => {
		const utcNoon = Date.UTC(2026, 11, 24, 12, 0, 0);
		expect(computeLocalHour(utcNoon, -300)).toBe(7);
		expect(computeLocalHour(utcNoon, 60)).toBe(13);
		expect(computeLocalHour(utcNoon, 330)).toBe(17.5);
		expect(computeLocalHour(Date.UTC(2026, 11, 24, 2, 0, 0), -300)).toBe(21);
	});

	it("prioritizes eliminated_no over post_peak_above_no and post_peak_winner_yes", () => {
		const elimPriority = deriveMetarLockState(
			makeBaseInput({
				bracketLabel: "4°C",
				bracketMinInclusive: 4,
				bracketMaxInclusive: 4,
			}),
			DEFAULT_METAR_LOCK_CONFIG,
		);
		expect(elimPriority.signalKind).toBe("eliminated_no");
		expect(elimPriority.targetSide).toBe("NO");
		expect(elimPriority.lockActivatedAtMs).toBe(BASE_NOW_MS - 2 * 3_600_000);

		const elim = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "4°C",
				bracketMinInclusive: 4,
				bracketMaxInclusive: 4,
				metarObs: [
					{ obsAtMs: BASE_NOW_MS - 1_800_000, tempC: 4, isSpeci: false },
					{ obsAtMs: BASE_NOW_MS - 300_000, tempC: 5, isSpeci: false },
				],
				noBook: { bestBid: 0.91, bestAsk: 0.93 },
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(elim.status).toBe("ready");
		expect(elim.reason).toBe("lock_quote_placed");
		expect(elim.signalKind).toBe("eliminated_no");
		expect(elim.orders).toEqual([
			{
				tokenId: "no-token-1",
				outcome: "NO",
				side: "BUY",
				sizeUsdc: 18.2,
				shares: 20,
				limitPrice: 0.91,
				positionBranch: "eliminated_no",
			},
		]);

		const postPeakNo = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "7°C",
				bracketMinInclusive: 7,
				bracketMaxInclusive: 7,
				noBook: { bestBid: 0.92, bestAsk: 0.94 },
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(postPeakNo.status).toBe("ready");
		expect(postPeakNo.signalKind).toBe("post_peak_above_no");
		expect(postPeakNo.orders[0]?.outcome).toBe("NO");
		expect(postPeakNo.orders[0]?.limitPrice).toBe(0.92);

		const postPeakYes = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "5°C",
				bracketMinInclusive: 5,
				bracketMaxInclusive: 5,
				yesBook: { bestBid: 0.89, bestAsk: 0.91 },
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(postPeakYes.status).toBe("ready");
		expect(postPeakYes.signalKind).toBe("post_peak_winner_yes");
		expect(postPeakYes.orders[0]?.outcome).toBe("YES");
		expect(postPeakYes.orders[0]?.limitPrice).toBe(0.89);
	});

	it("applies causal >5.0C glitch rejection and confirms genuine jumps on next routine obs", () => {
		const t0 = BASE_NOW_MS - 3 * 3_600_000;
		const rejected = deriveMetarLockState(
			makeBaseInput({
				metarObs: [
					{ obsAtMs: t0, tempC: 10, isSpeci: false },
					{ obsAtMs: t0 + 1_800_000, tempC: 18, isSpeci: false },
					{ obsAtMs: t0 + 3_600_000, tempC: 9, isSpeci: false },
				],
			}),
			DEFAULT_METAR_LOCK_CONFIG,
		);
		expect(rejected.observedHigh).toBe(10);
		expect(rejected.latestTemp).toBe(9);

		const confirmed = deriveMetarLockState(
			makeBaseInput({
				metarObs: [
					{ obsAtMs: t0, tempC: 10, isSpeci: false },
					{ obsAtMs: t0 + 3_600_000, tempC: 17, isSpeci: false },
					{ obsAtMs: t0 + 7_200_000, tempC: 16, isSpeci: false },
				],
			}),
			DEFAULT_METAR_LOCK_CONFIG,
		);
		expect(confirmed.observedHigh).toBe(17);
		expect(confirmed.latestTemp).toBe(16);
	});

	it("matches roundTenthsToWhole for C and F brackets and ignores SPECI records", () => {
		for (const tenthsC of [-55, -5, 0, 4, 5, 145, 226]) {
			const inputC = makeBaseInput({
				unit: "C",
				metarObs: [
					{
						obsAtMs: BASE_NOW_MS - 300_000,
						tempC: tenthsC / 10,
						isSpeci: false,
					},
				],
			});
			const inputF = makeBaseInput({
				unit: "F",
				metarObs: [
					{
						obsAtMs: BASE_NOW_MS - 300_000,
						tempC: tenthsC / 10,
						isSpeci: false,
					},
				],
			});
			expect(
				deriveMetarLockState(inputC, DEFAULT_METAR_LOCK_CONFIG).latestTemp,
			).toBe(roundTenthsToWhole(tenthsC, "C"));
			expect(
				deriveMetarLockState(inputF, DEFAULT_METAR_LOCK_CONFIG).latestTemp,
			).toBe(roundTenthsToWhole(tenthsC, "F"));
		}

		const speciLatest = planMetarLockOrders({
			input: makeBaseInput({
				metarObs: [
					...makePostPeakObs({}),
					{ obsAtMs: BASE_NOW_MS - 60_000, tempC: 8, isSpeci: true },
				],
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(speciLatest.status).toBe("skipped");
		expect(speciLatest.reason).toBe("no_lock_signal");
	});
});

describe("metar-lock FSM, safety bands, cancel-first, and tick parity", () => {
	it("hard-bans >= 0.96 (LIMC Dec 24 7C NO @ 0.9695) and refuses < 0.87 crowd floor", () => {
		const upper = planMetarLockOrders({
			input: makeBaseInput({
				tickSize: 0.001,
				noBook: { bestBid: 0.9695, bestAsk: 0.975 },
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(upper.status).toBe("skipped");
		expect(upper.reason).toBe("price_banned_upper_tail");
		expect(upper.orders).toEqual([]);

		expect(
			MetarLockConfigSchema.safeParse({
				...DEFAULT_METAR_LOCK_CONFIG,
				maxEntryPrice: HARD_UPPER_TAIL_BAN_PRICE,
			}).success,
		).toBe(false);

		for (const badBid of [0.74, 0.675, 0.785]) {
			const low = planMetarLockOrders({
				input: makeBaseInput({
					tickSize: 0.001,
					noBook: { bestBid: badBid, bestAsk: badBid + 0.01 },
				}),
				config: DEFAULT_METAR_LOCK_CONFIG,
			});
			expect(low.status).toBe("skipped");
			expect(low.reason).toBe("price_below_crowd_floor");
		}
	});

	it("enforces maxLockAgeSec fresh-lock window and already_placed guards", () => {
		const staleLock = planMetarLockOrders({
			input: makeBaseInput({
				metarObs: makePostPeakObs({
					latestAtMs: BASE_NOW_MS - 901_000,
				}),
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(staleLock.status).toBe("skipped");
		expect(staleLock.reason).toBe("lock_window_expired");

		const alreadyFlag = planMetarLockOrders({
			input: makeBaseInput({ alreadyEntered: true }),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(alreadyFlag.reason).toBe("already_placed");

		const openResting = planMetarLockOrders({
			input: makeBaseInput({
				openOrders: [
					{
						orderId: "ord-live",
						tokenId: "no-token-1",
						side: "BUY",
						price: 0.9,
						shares: 20,
						placedAtMs: BASE_NOW_MS - 60_000,
					},
				],
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(openResting.status).toBe("skipped");
		expect(openResting.reason).toBe("already_placed");
	});

	it("cancels open orders first on rewarm (even without book timestamp), contradicted token, or hold expiry", () => {
		const rewarmNoBook = planMetarLockOrders({
			input: makeBaseInput({
				bookObservedAtMs: null,
				metarReceiptAtMs: null,
				metarObs: [
					{ obsAtMs: BASE_NOW_MS - 3 * 3_600_000, tempC: 5, isSpeci: false },
					{ obsAtMs: BASE_NOW_MS - 1_800_000, tempC: 4, isSpeci: false },
					{ obsAtMs: BASE_NOW_MS - 300_000, tempC: 5, isSpeci: false },
				],
				openOrders: [
					{
						orderId: "ord-2",
						tokenId: "no-token-1",
						side: "BUY",
						price: 0.9,
						shares: 20,
						placedAtMs: BASE_NOW_MS - 60_000,
					},
					{
						orderId: "ord-1",
						tokenId: "no-token-1",
						side: "BUY",
						price: 0.91,
						shares: 10,
						placedAtMs: BASE_NOW_MS - 60_000,
					},
				],
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(rewarmNoBook.status).toBe("ready");
		expect(rewarmNoBook.reason).toBe("rewarm_cancel");
		expect(rewarmNoBook.cancellations.map((c) => c.orderId)).toEqual([
			"ord-1",
			"ord-2",
		]);

		// Resting YES bid contradicted when routine obs pushes high past bracket (eliminated_no).
		const contradicted = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "5°C",
				bracketMinInclusive: 5,
				bracketMaxInclusive: 5,
				metarObs: [
					{ obsAtMs: BASE_NOW_MS - 2 * 3_600_000, tempC: 5, isSpeci: false },
					{ obsAtMs: BASE_NOW_MS - 1_800_000, tempC: 4, isSpeci: false },
					{ obsAtMs: BASE_NOW_MS - 300_000, tempC: 6, isSpeci: false },
				],
				openOrders: [
					{
						orderId: "ord-yes",
						tokenId: "yes-token-1",
						side: "BUY",
						price: 0.9,
						shares: 20,
						placedAtMs: BASE_NOW_MS - 60_000,
					},
				],
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(contradicted.status).toBe("ready");
		expect(contradicted.reason).toBe("rewarm_cancel");
		expect(contradicted.cancellations[0]?.orderId).toBe("ord-yes");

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
		expect(expired.cancellations[0]?.orderId).toBe("ord-old");
	});

	it("enforces frozen freshness constants, pending_dispute_review, and below_min_order", () => {
		expect(
			planMetarLockOrders({
				input: makeBaseInput({ pendingReview: true }),
				config: DEFAULT_METAR_LOCK_CONFIG,
			}).reason,
		).toBe("pending_dispute_review");

		expect(
			planMetarLockOrders({
				input: makeBaseInput({
					metarObs: makePostPeakObs({
						latestAtMs: BASE_NOW_MS - (MAX_METAR_AGE_SEC + 1) * 1_000,
					}),
				}),
				config: DEFAULT_METAR_LOCK_CONFIG,
			}).reason,
		).toBe("stale_metar_fact");

		expect(
			planMetarLockOrders({
				input: makeBaseInput({
					metarObs: makePostPeakObs({ latestAtMs: BASE_NOW_MS + 1_000 }),
				}),
				config: DEFAULT_METAR_LOCK_CONFIG,
			}).reason,
		).toBe("stale_metar_fact");

		expect(
			planMetarLockOrders({
				input: makeBaseInput({ metarReceiptAtMs: null }),
				config: DEFAULT_METAR_LOCK_CONFIG,
			}).reason,
		).toBe("invalid_input");

		expect(
			planMetarLockOrders({
				input: makeBaseInput({ bookObservedAtMs: null }),
				config: DEFAULT_METAR_LOCK_CONFIG,
			}).reason,
		).toBe("invalid_input");

		expect(
			planMetarLockOrders({
				input: makeBaseInput({
					bookObservedAtMs: BASE_NOW_MS - (MAX_BOOK_AGE_SEC + 1) * 1_000,
				}),
				config: DEFAULT_METAR_LOCK_CONFIG,
			}).reason,
		).toBe("stale_book_fact");

		const belowMin = planMetarLockOrders({
			input: makeBaseInput({ minOrderShares: 25 }),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(belowMin.reason).toBe("below_min_order");
		expect(belowMin.diagnostics.detail).toBeUndefined();
	});

	it("preserves exact tick parity at scale=100 (0.01) and scale=1000 (0.001)", () => {
		expect(floorToTick(0.9389, 0.01)).toBe(0.93);
		expect(floorToTick(0.9389, 0.001)).toBe(0.938);
		expect(floorToTick(0.87, 0.01)).toBe(0.87);
		expect(floorToTick(0.87, 0.001)).toBe(0.87);

		const p100 = planMetarLockOrders({
			input: makeBaseInput({
				tickSize: 0.01,
				noBook: { bestBid: 0.91, bestAsk: 0.92 },
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		const p1000 = planMetarLockOrders({
			input: makeBaseInput({
				tickSize: 0.001,
				noBook: { bestBid: 0.938, bestAsk: 0.945 },
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(p100.status).toBe("ready");
		expect(p100.orders[0]?.limitPrice).toBe(0.91);
		expect(p1000.status).toBe("ready");
		expect(p1000.orders[0]?.limitPrice).toBe(0.938);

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
		expect(cross.orders[0]?.limitPrice).toBe(0.95);
	});
});

describe("metar-lock contract, split/join, schema strictness, trace, and naming", () => {
	it("losslessly round-trips split/join and keeps input_snapshot_id invariant to runFacts", () => {
		const inputA = makeBaseInput();
		const inputB = makeBaseInput({
			nowMs: BASE_NOW_MS + 5_000,
			bookObservedAtMs: BASE_NOW_MS + 4_000,
			metarReceiptAtMs: BASE_NOW_MS + 3_000,
			noBook: { bestBid: 0.91, bestAsk: 0.93 },
			openOrders: [],
		});
		const inputDifferentObs = makeBaseInput({
			metarObs: makePostPeakObs({ latestTempC: 3 }),
		});
		const split = splitMetarLockInput(inputA);
		expect(joinMetarLockInput(split.facts, split.runFacts)).toEqual(inputA);

		const def = ALGORITHM_DEFINITIONS[METAR_LOCK_ALGORITHM_ID];
		const evalA = evaluateAlgorithm({
			definition: def,
			input: inputA,
			config: DEFAULT_METAR_LOCK_CONFIG,
			implementationRevision: IMPLEMENTATION_REVISION,
			assignmentId: "asgn-1",
			correlationId: "corr-1",
		});
		const evalB = evaluateAlgorithm({
			definition: def,
			input: inputB,
			config: DEFAULT_METAR_LOCK_CONFIG,
			implementationRevision: IMPLEMENTATION_REVISION,
			assignmentId: "asgn-1",
			correlationId: "corr-1",
		});
		const evalC = evaluateAlgorithm({
			definition: def,
			input: inputDifferentObs,
			config: DEFAULT_METAR_LOCK_CONFIG,
			implementationRevision: IMPLEMENTATION_REVISION,
			assignmentId: "asgn-1",
			correlationId: "corr-1",
		});

		expect(def.decide(inputA, DEFAULT_METAR_LOCK_CONFIG)).toEqual(
			def.decide(
				joinMetarLockInput(split.facts, split.runFacts),
				DEFAULT_METAR_LOCK_CONFIG,
			),
		);
		expect(evalA.lineage.input_snapshot_id).toBe(
			evalB.lineage.input_snapshot_id,
		);
		expect(evalA.lineage.input_snapshot_id).not.toBe(
			evalC.lineage.input_snapshot_id,
		);
		expect(METAR_LOCK_CONTROL).toMatchObject({
			family: "metar-lock",
			controlSurface: "account_algorithm_control",
			capabilityIds: [
				"poly.account.algorithms.v1",
				"poly.account.algorithms-apply.v1",
			],
			supportsAccountWrite: true,
		});
		expect(METAR_LOCK_PLANNER_DIGEST).toMatch(/^sha256:[a-f0-9]{64}$/);
	});

	it("rejects removed config/input fields under .strict()", () => {
		for (const removedConfigKey of [
			"marketCapUsd",
			"makerTickOffset",
			"maxMetarAgeSec",
			"maxBookAgeSec",
		]) {
			expect(
				MetarLockConfigSchema.safeParse({
					...DEFAULT_METAR_LOCK_CONFIG,
					[removedConfigKey]: 1,
				}).success,
			).toBe(false);
		}
		expect(
			MetarLockInputSchema.safeParse({
				...makeBaseInput(),
				priorPeakSidePrice: 0.97,
			}).success,
		).toBe(false);
	});

	it("classifies all 14 reasons and produces deterministic hold_to_settlement market traces", () => {
		for (const reason of METAR_LOCK_REASONS) {
			expect(Object.hasOwn(METAR_LOCK_REASON_CLASSES, reason)).toBe(true);
			expect(
				classifyAlgorithmDecision({
					algorithmId: METAR_LOCK_ALGORITHM_ID,
					outcome: reason === "lock_quote_placed" ? "placed" : "skipped",
					reason,
				}),
			).toBe(METAR_LOCK_REASON_CLASSES[reason]);
		}

		const traceInput = {
			algorithmId: METAR_LOCK_ALGORITHM_ID,
			algorithmVersionId: `sha256:${"a".repeat(64)}`,
			configHash: `sha256:${"c".repeat(64)}`,
			conditionId: `0x${"d".repeat(64)}`,
			marketTitle: "Milan 7°C",
			outcomes: ["YES", "NO"] as const,
			tokenIds: ["yes-token-1", "no-token-1"] as const,
			asOfMs: BASE_NOW_MS,
			effectiveConfig: DEFAULT_METAR_LOCK_CONFIG as unknown as Record<
				string,
				unknown
			>,
			priceSeries: [
				{ tsMs: BASE_NOW_MS - 60_000, mid: 0.1 },
				{ tsMs: BASE_NOW_MS, mid: 0.08 },
			],
			fills: [],
			restingOrders: [],
			desiredQuotes: [],
			holdings: [],
			latestDecision: { reason: "lock_quote_placed", detail: null },
		};
		const trace1 = projectAlgorithmMarketTrace(traceInput);
		const trace2 = projectAlgorithmMarketTrace(traceInput);
		expect(trace1.exitMechanism).toBe("hold_to_settlement");
		expect(trace1.summary.configAvailable).toBe(true);
		expect(trace1.summary.activeReasonClass).toBe("acting");
		expect(computeAlgorithmTraceDigests(trace1, "<svg/>").traceDigest).toBe(
			computeAlgorithmTraceDigests(trace2, "<svg/>").traceDigest,
		);

		const invalidCfgTrace = projectAlgorithmMarketTrace({
			...traceInput,
			effectiveConfig: { invalid: true },
		});
		expect(invalidCfgTrace.summary.configAvailable).toBe(false);
	});

	it("obeys poly-naming-structure-standard across identifiers, filenames, and reasons", () => {
		const bannedRe =
			/(^|[_./-])(v\d+|intelligent|smart|super|advanced|better|new|final|next|pro|rn1|mm-[a-e]|beefslayer)($|[_./-])/i;
		for (const id of [
			METAR_LOCK_ALGORITHM_ID,
			METAR_LOCK_CODE_VERSION,
			METAR_LOCK_INPUT_CONTRACT,
			METAR_LOCK_CONFIG_CONTRACT,
			...METAR_LOCK_REASONS,
		]) {
			expect(id).not.toMatch(bannedRe);
		}
		const dirFiles = [
			...readdirSync(path.resolve("src/features/algorithms/metar-lock")),
			...readdirSync(
				path.resolve("src/features/algorithms/metar-lock/planner"),
			),
			...readdirSync(
				path.resolve("src/features/algorithms/selectors/metar-weather-ranker"),
			),
			...readdirSync(
				path.resolve(
					"src/features/algorithms/selectors/metar-weather-ranker/rules",
				),
			),
		];
		for (const file of dirFiles) {
			expect(file).not.toMatch(bannedRe);
		}
	});

	it("handles Slice 1 review nits: future obs block, same-timestamp SPECI tie-break, post-floor minEntryPrice, and stationUtcOffsetMin bounds", () => {
		// Nit #1: future obs fails closed before deriveMetarLockState even with openOrders.
		const futureObs = planMetarLockOrders({
			input: makeBaseInput({
				openOrders: [
					{
						orderId: "ord-1",
						tokenId: "no-token-1",
						side: "BUY",
						price: 0.9,
						shares: 10,
						placedAtMs: BASE_NOW_MS - 1_000,
					},
				],
				metarObs: [
					...makePostPeakObs({}),
					{ obsAtMs: BASE_NOW_MS + 60_000, tempC: 10, isSpeci: false },
				],
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(futureObs.status).toBe("blocked");
		expect(futureObs.reason).toBe("stale_metar_fact");
		expect(futureObs.diagnostics.detail).toBe("future_metar_obs");

		// Nit #2: same-obsAtMs SPECI + routine sorts SPECI last -> fail-safe speci_ignored.
		const sameTs = BASE_NOW_MS - 2 * 60_000;
		const tiedSpeci = planMetarLockOrders({
			input: makeBaseInput({
				metarObs: [
					{ obsAtMs: sameTs - 3 * 3_600_000, tempC: 7, isSpeci: false },
					{ obsAtMs: sameTs, tempC: 4, isSpeci: false },
					{ obsAtMs: sameTs, tempC: 4.1, isSpeci: true },
				],
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(tiedSpeci.status).toBe("skipped");
		expect(tiedSpeci.diagnostics.detail).toBe("speci_ignored");

		// Nit #3: off-tick bestBid above minEntryPrice whose floored tick falls below minEntryPrice skips.
		const flooredBelowMin = planMetarLockOrders({
			input: makeBaseInput({
				tickSize: 0.01,
				noBook: { bestBid: 0.875, bestAsk: 0.92 },
			}),
			config: { ...DEFAULT_METAR_LOCK_CONFIG, minEntryPrice: 0.872 },
		});
		expect(flooredBelowMin.status).toBe("skipped");
		expect(flooredBelowMin.reason).toBe("price_below_crowd_floor");
		expect(flooredBelowMin.diagnostics.limitPrice).toBe(0.87);

		// Nit #6: direct planner call rejects non-integer or out-of-range stationUtcOffsetMin.
		for (const badOffset of [60.5, -721, 841]) {
			const res = planMetarLockOrders({
				input: makeBaseInput({ stationUtcOffsetMin: badOffset }),
				config: DEFAULT_METAR_LOCK_CONFIG,
			});
			expect(res.status).toBe("blocked");
			expect(res.reason).toBe("invalid_input");
			expect(res.diagnostics.detail).toBe("invalid_clock_or_offset");
		}
	});
});

describe("metar-lock per-side book freshness and split/join parity (story.5073)", () => {
	it("(a) allows target YES fresh when opposite NO book is one-sided/null or stale", () => {
		const yesNoMissing = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "5°C",
				bracketMinInclusive: 5,
				bracketMaxInclusive: 5,
				bookObservedAtMs: BASE_NOW_MS - 1_000,
				yesBookObservedAtMs: BASE_NOW_MS - 1_000,
				noBookObservedAtMs: null,
				yesBook: { bestBid: 0.89, bestAsk: 0.91 },
				noBook: null,
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(yesNoMissing.status).toBe("ready");
		expect(yesNoMissing.reason).toBe("lock_quote_placed");
		expect(yesNoMissing.signalKind).toBe("post_peak_winner_yes");
		expect(yesNoMissing.orders).toEqual([
			{
				tokenId: "yes-token-1",
				outcome: "YES",
				side: "BUY",
				sizeUsdc: 17.8,
				shares: 20,
				limitPrice: 0.89,
				positionBranch: "post_peak_winner_yes",
			},
		]);

		const yesNoStale = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "5°C",
				bracketMinInclusive: 5,
				bracketMaxInclusive: 5,
				bookObservedAtMs: BASE_NOW_MS - (MAX_BOOK_AGE_SEC + 10) * 1_000,
				yesBookObservedAtMs: BASE_NOW_MS - 1_000,
				noBookObservedAtMs: BASE_NOW_MS - (MAX_BOOK_AGE_SEC + 10) * 1_000,
				yesBook: { bestBid: 0.9, bestAsk: 0.92 },
				noBook: { bestBid: 0.08, bestAsk: 0.1 },
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(yesNoStale.status).toBe("ready");
		expect(yesNoStale.reason).toBe("lock_quote_placed");
		expect(yesNoStale.orders[0]?.outcome).toBe("YES");
	});

	it("(b) allows target NO fresh for eliminated_no and post_peak_above_no when YES book is one-sided/null or stale", () => {
		const elimNo = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "4°C",
				bracketMinInclusive: 4,
				bracketMaxInclusive: 4,
				metarObs: [
					{ obsAtMs: BASE_NOW_MS - 1_800_000, tempC: 4, isSpeci: false },
					{ obsAtMs: BASE_NOW_MS - 300_000, tempC: 5, isSpeci: false },
				],
				bookObservedAtMs: BASE_NOW_MS - 1_000,
				yesBookObservedAtMs: null,
				noBookObservedAtMs: BASE_NOW_MS - 1_000,
				yesBook: null,
				noBook: { bestBid: 0.91, bestAsk: 0.93 },
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(elimNo.status).toBe("ready");
		expect(elimNo.reason).toBe("lock_quote_placed");
		expect(elimNo.signalKind).toBe("eliminated_no");
		expect(elimNo.orders[0]?.outcome).toBe("NO");
		expect(elimNo.orders[0]?.limitPrice).toBe(0.91);

		const aboveNoStaleYes = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "7°C",
				bracketMinInclusive: 7,
				bracketMaxInclusive: 7,
				bookObservedAtMs: BASE_NOW_MS - (MAX_BOOK_AGE_SEC + 5) * 1_000,
				yesBookObservedAtMs: BASE_NOW_MS - (MAX_BOOK_AGE_SEC + 5) * 1_000,
				noBookObservedAtMs: BASE_NOW_MS - 2_000,
				yesBook: null,
				noBook: { bestBid: 0.92, bestAsk: 0.94 },
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(aboveNoStaleYes.status).toBe("ready");
		expect(aboveNoStaleYes.reason).toBe("lock_quote_placed");
		expect(aboveNoStaleYes.signalKind).toBe("post_peak_above_no");
		expect(aboveNoStaleYes.orders[0]?.outcome).toBe("NO");
		expect(aboveNoStaleYes.orders[0]?.limitPrice).toBe(0.92);
	});

	it("(c) blocks cleanly when target book is stale, missing, one-sided, or empty-ask, while preserving idle/expired/resting semantics and invariants", () => {
		const targetYesStale = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "5°C",
				bracketMinInclusive: 5,
				bracketMaxInclusive: 5,
				yesBookObservedAtMs: BASE_NOW_MS - (MAX_BOOK_AGE_SEC + 1) * 1_000,
				noBookObservedAtMs: BASE_NOW_MS - 1_000,
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(targetYesStale.status).toBe("blocked");
		expect(targetYesStale.reason).toBe("stale_book_fact");
		expect(targetYesStale.diagnostics.targetSide).toBe("YES");

		const targetNoMissing = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "7°C",
				bracketMinInclusive: 7,
				bracketMaxInclusive: 7,
				yesBookObservedAtMs: BASE_NOW_MS - 1_000,
				noBookObservedAtMs: null,
				noBook: null,
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(targetNoMissing.status).toBe("blocked");
		expect(targetNoMissing.reason).toBe("invalid_input");
		expect(targetNoMissing.diagnostics).toMatchObject({
			detail: "missing_book_timestamp:no",
			targetSide: "NO",
		});

		const targetYesMissing = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "5°C",
				bracketMinInclusive: 5,
				bracketMaxInclusive: 5,
				yesBookObservedAtMs: null,
				noBookObservedAtMs: BASE_NOW_MS - 1_000,
				yesBook: null,
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(targetYesMissing.status).toBe("blocked");
		expect(targetYesMissing.reason).toBe("invalid_input");
		expect(targetYesMissing.diagnostics).toMatchObject({
			detail: "missing_book_timestamp:yes",
			targetSide: "YES",
		});

		for (const badBook of [
			{ bestBid: 0.91, bestAsk: 1 },
			{ bestBid: 0.91, bestAsk: 0 },
			null,
		]) {
			const res = planMetarLockOrders({
				input: makeBaseInput({
					bracketLabel: "7°C",
					bracketMinInclusive: 7,
					bracketMaxInclusive: 7,
					noBookObservedAtMs: BASE_NOW_MS - 1_000,
					noBook: badBook,
				}),
				config: DEFAULT_METAR_LOCK_CONFIG,
			});
			expect(res.status).toBe("blocked");
			expect(res.reason).toBe("invalid_input");
			expect(res.diagnostics.detail).toBe("invalid_target_book");
			expect(res.orders).toEqual([]);
		}

		// Resting order stays already_placed when opposite side drops, blocks when target side drops/stales.
		const restingOrder = {
			orderId: "ord-yes",
			tokenId: "yes-token-1",
			side: "BUY" as const,
			price: 0.9,
			shares: 20,
			placedAtMs: BASE_NOW_MS - 60_000,
		};
		const restingOppMissing = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "5°C",
				bracketMinInclusive: 5,
				bracketMaxInclusive: 5,
				yesBookObservedAtMs: BASE_NOW_MS - 1_000,
				noBookObservedAtMs: null,
				yesBook: { bestBid: 0.9, bestAsk: 0.92 },
				noBook: null,
				openOrders: [restingOrder],
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(restingOppMissing.status).toBe("skipped");
		expect(restingOppMissing.reason).toBe("already_placed");

		const restingTargetMissing = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "5°C",
				bracketMinInclusive: 5,
				bracketMaxInclusive: 5,
				yesBookObservedAtMs: null,
				noBookObservedAtMs: BASE_NOW_MS - 1_000,
				yesBook: null,
				openOrders: [restingOrder],
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(restingTargetMissing.status).toBe("blocked");
		expect(restingTargetMissing.reason).toBe("invalid_input");
		expect(restingTargetMissing.diagnostics.detail).toBe(
			"missing_book_timestamp:yes",
		);

		const restingTargetStale = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "5°C",
				bracketMinInclusive: 5,
				bracketMaxInclusive: 5,
				yesBookObservedAtMs: BASE_NOW_MS - (MAX_BOOK_AGE_SEC + 1) * 1_000,
				noBookObservedAtMs: BASE_NOW_MS - 1_000,
				openOrders: [restingOrder],
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(restingTargetStale.status).toBe("blocked");
		expect(restingTargetStale.reason).toBe("stale_book_fact");

		// B1 fail-safe: resting order + SPECI (or !acceptingOrders) still blocks when target book is stale/missing.
		const speciObs = [
			...makePostPeakObs({}),
			{ obsAtMs: BASE_NOW_MS - 60_000, tempC: 4, isSpeci: true },
		];
		const restingSpeciStaleTarget = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "5°C",
				bracketMinInclusive: 5,
				bracketMaxInclusive: 5,
				metarObs: speciObs,
				yesBookObservedAtMs: BASE_NOW_MS - (MAX_BOOK_AGE_SEC + 1) * 1_000,
				noBookObservedAtMs: BASE_NOW_MS - 1_000,
				openOrders: [restingOrder],
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(restingSpeciStaleTarget.status).toBe("blocked");
		expect(restingSpeciStaleTarget.reason).toBe("stale_book_fact");

		const restingSpeciMissingTarget = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "5°C",
				bracketMinInclusive: 5,
				bracketMaxInclusive: 5,
				metarObs: speciObs,
				yesBookObservedAtMs: null,
				noBookObservedAtMs: BASE_NOW_MS - 1_000,
				yesBook: null,
				openOrders: [restingOrder],
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(restingSpeciMissingTarget.status).toBe("blocked");
		expect(restingSpeciMissingTarget.reason).toBe("invalid_input");
		expect(restingSpeciMissingTarget.diagnostics.detail).toBe(
			"missing_book_timestamp:yes",
		);

		const restingNotAcceptingStaleTarget = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "5°C",
				bracketMinInclusive: 5,
				bracketMaxInclusive: 5,
				acceptingOrders: false,
				yesBookObservedAtMs: BASE_NOW_MS - (MAX_BOOK_AGE_SEC + 1) * 1_000,
				noBookObservedAtMs: BASE_NOW_MS - 1_000,
				openOrders: [restingOrder],
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(restingNotAcceptingStaleTarget.status).toBe("blocked");
		expect(restingNotAcceptingStaleTarget.reason).toBe("stale_book_fact");

		const restingSpeciHealthyTarget = planMetarLockOrders({
			input: makeBaseInput({
				bracketLabel: "5°C",
				bracketMinInclusive: 5,
				bracketMaxInclusive: 5,
				metarObs: speciObs,
				yesBookObservedAtMs: BASE_NOW_MS - 1_000,
				noBookObservedAtMs: null,
				yesBook: { bestBid: 0.9, bestAsk: 0.92 },
				noBook: null,
				openOrders: [restingOrder],
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(restingSpeciHealthyTarget.status).toBe("skipped");
		expect(restingSpeciHealthyTarget.reason).toBe("no_lock_signal");
		expect(restingSpeciHealthyTarget.diagnostics.detail).toBe("speci_ignored");

		// Idle market and expired lock window with no open orders skip cleanly even with null books.
		const idleNoBooks = planMetarLockOrders({
			input: makeBaseInput({
				metarObs: [
					{ obsAtMs: BASE_NOW_MS - 300_000, tempC: 3, isSpeci: false },
				],
				bookObservedAtMs: null,
				yesBookObservedAtMs: null,
				noBookObservedAtMs: null,
				yesBook: null,
				noBook: null,
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(idleNoBooks.status).toBe("skipped");
		expect(idleNoBooks.reason).toBe("no_lock_signal");

		const expiredNoBooks = planMetarLockOrders({
			input: makeBaseInput({
				metarObs: makePostPeakObs({ latestAtMs: BASE_NOW_MS - 901_000 }),
				bookObservedAtMs: null,
				yesBookObservedAtMs: null,
				noBookObservedAtMs: null,
				yesBook: null,
				noBook: null,
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(expiredNoBooks.status).toBe("skipped");
		expect(expiredNoBooks.reason).toBe("lock_window_expired");

		// Hard upper tail ban, would_cross_book, and tick parity remain enforced with per-side timestamps.
		const upperBan = planMetarLockOrders({
			input: makeBaseInput({
				tickSize: 0.001,
				yesBookObservedAtMs: null,
				noBookObservedAtMs: BASE_NOW_MS - 1_000,
				yesBook: null,
				noBook: { bestBid: 0.96, bestAsk: 0.97 },
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(upperBan.status).toBe("skipped");
		expect(upperBan.reason).toBe("price_banned_upper_tail");

		for (const lockedOrCrossed of [
			{ bestBid: 0.91, bestAsk: 0.91 },
			{ bestBid: 0.91, bestAsk: 0.9 },
		]) {
			const res = planMetarLockOrders({
				input: makeBaseInput({
					tickSize: 0.01,
					yesBookObservedAtMs: null,
					noBookObservedAtMs: BASE_NOW_MS - 1_000,
					yesBook: null,
					noBook: lockedOrCrossed,
				}),
				config: DEFAULT_METAR_LOCK_CONFIG,
			});
			expect(res.status).toBe("blocked");
			expect(res.reason).toBe("invalid_input");
			expect(res.diagnostics.detail).toBe("invalid_target_book");
			expect(res.orders).toEqual([]);
		}

		// Valid tight spread still emits strictly non-crossing post-only bid (< bestAsk) at scale=100 and scale=1000.
		const tightSpread = planMetarLockOrders({
			input: makeBaseInput({
				tickSize: 0.001,
				yesBookObservedAtMs: null,
				noBookObservedAtMs: BASE_NOW_MS - 1_000,
				yesBook: null,
				noBook: { bestBid: 0.9129, bestAsk: 0.913 },
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(tightSpread.status).toBe("ready");
		expect(tightSpread.orders[0]?.limitPrice).toBe(0.912);
		expect(tightSpread.orders[0]?.limitPrice).toBeLessThan(0.913);
	});

	it("(d) preserves strict split/join round-trip parity and snapshot-id invariance for per-side timestamps", () => {
		const def = ALGORITHM_DEFINITIONS[METAR_LOCK_ALGORITHM_ID];
		const legacyInput = makeBaseInput();
		const yesFreshNoNull = makeBaseInput({
			bracketLabel: "5°C",
			bracketMinInclusive: 5,
			bracketMaxInclusive: 5,
			yesBookObservedAtMs: BASE_NOW_MS - 1_000,
			noBookObservedAtMs: null,
			noBook: null,
		});
		const yesNullNoFresh = makeBaseInput({
			yesBookObservedAtMs: null,
			noBookObservedAtMs: BASE_NOW_MS - 1_500,
			yesBook: null,
		});

		for (const sample of [legacyInput, yesFreshNoNull, yesNullNoFresh]) {
			expect(MetarLockInputSchema.safeParse(sample).success).toBe(true);
			const split = splitMetarLockInput(sample);
			const joined = joinMetarLockInput(split.facts, split.runFacts);
			expect(joined).toEqual(sample);
			expect("yesBookObservedAtMs" in joined).toBe(
				"yesBookObservedAtMs" in sample,
			);
			expect("noBookObservedAtMs" in joined).toBe(
				"noBookObservedAtMs" in sample,
			);
			expect(def.decide(sample, DEFAULT_METAR_LOCK_CONFIG)).toEqual(
				def.decide(joined, DEFAULT_METAR_LOCK_CONFIG),
			);
		}

		const evalBase = evaluateAlgorithm({
			definition: def,
			input: yesNullNoFresh,
			config: DEFAULT_METAR_LOCK_CONFIG,
			implementationRevision: IMPLEMENTATION_REVISION,
			assignmentId: "asgn-1",
			correlationId: "corr-1",
		});
		const evalShifted = evaluateAlgorithm({
			definition: def,
			input: {
				...yesNullNoFresh,
				yesBookObservedAtMs: BASE_NOW_MS - 500,
				noBookObservedAtMs: BASE_NOW_MS - 250,
			},
			config: DEFAULT_METAR_LOCK_CONFIG,
			implementationRevision: IMPLEMENTATION_REVISION,
			assignmentId: "asgn-1",
			correlationId: "corr-1",
		});
		expect(evalBase.lineage.input_snapshot_id).toBe(
			evalShifted.lineage.input_snapshot_id,
		);
	});

	it("(e) enforces fail-closed bidQueueAheadSh validity and maker depth floor while preserving ABSENT_IS_OLD, resting orders, and diagnostic_cross", () => {
		const absent = planMetarLockOrders({
			input: makeBaseInput({ noBook: { bestBid: 0.9, bestAsk: 0.92 } }),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(absent.status).toBe("ready");
		expect(absent.reason).toBe("lock_quote_placed");
		expect("bidQueueAheadSh" in absent.diagnostics).toBe(false);

		for (const thin of [0, MIN_MAKER_BID_DEPTH_SHARES - 0.1]) {
			const res = planMetarLockOrders({
				input: makeBaseInput({
					noBook: { bestBid: 0.9, bestAsk: 0.92, bidQueueAheadSh: thin },
				}),
				config: DEFAULT_METAR_LOCK_CONFIG,
			});
			expect(res.status).toBe("skipped");
			expect(res.reason).toBe("below_min_order");
			expect(res.diagnostics).toMatchObject({
				detail: "thin_top_bid_depth",
				targetSide: "NO",
				shares: DEFAULT_METAR_LOCK_CONFIG.sizeShares,
				bidQueueAheadSh: thin,
				minBidDepthShares: MIN_MAKER_BID_DEPTH_SHARES,
			});
			expect(res.orders).toEqual([]);
		}

		const atFloor = planMetarLockOrders({
			input: makeBaseInput({
				noBook: {
					bestBid: 0.9,
					bestAsk: 0.92,
					bidQueueAheadSh: MIN_MAKER_BID_DEPTH_SHARES,
				},
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(atFloor.status).toBe("ready");
		expect(atFloor.reason).toBe("lock_quote_placed");
		expect(atFloor.diagnostics.bidQueueAheadSh).toBe(
			MIN_MAKER_BID_DEPTH_SHARES,
		);

		const resting = [
			{
				orderId: "ord-high-1",
				tokenId: "no-token-1",
				side: "BUY" as const,
				price: 0.9,
				shares: 20,
				placedAtMs: BASE_NOW_MS - 10_000,
			},
		];
		for (const bad of [Number.NaN, -1]) {
			const res = planMetarLockOrders({
				input: makeBaseInput({
					noBook: { bestBid: 0.9, bestAsk: 0.92, bidQueueAheadSh: bad },
					openOrders: resting,
				}),
				config: DEFAULT_METAR_LOCK_CONFIG,
			});
			expect(res.status).toBe("blocked");
			expect(res.reason).toBe("invalid_input");
			expect(res.diagnostics.detail).toBe("invalid_target_book");
			expect(res.orders).toEqual([]);
		}

		const thinnedWithResting = planMetarLockOrders({
			input: makeBaseInput({
				noBook: { bestBid: 0.9, bestAsk: 0.92, bidQueueAheadSh: 5 },
				openOrders: resting,
			}),
			config: DEFAULT_METAR_LOCK_CONFIG,
		});
		expect(thinnedWithResting.status).toBe("skipped");
		expect(thinnedWithResting.reason).toBe("already_placed");
		expect(thinnedWithResting.cancellations).toEqual([]);

		const diagCross = planMetarLockOrders({
			input: makeBaseInput({
				noBook: { bestBid: 0.9, bestAsk: 0.92, bidQueueAheadSh: 1 },
			}),
			config: {
				...DEFAULT_METAR_LOCK_CONFIG,
				executionMode: "diagnostic_cross",
			},
		});
		expect(diagCross.status).toBe("ready");
		expect(diagCross.reason).toBe("lock_quote_placed");
		expect(diagCross.diagnostics.bidQueueAheadSh).toBe(1);
	});
});
