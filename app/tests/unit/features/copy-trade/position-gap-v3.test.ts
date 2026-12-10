// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { TargetBookSnapshotV1 } from "@cogni/poly-market-provider";
import { describe, expect, it } from "vitest";
import { floorPositionGapHoldingsAtAcquiredShares } from "@/features/copy-trade/position-gap-actor";
import { allocatePositionGapLots } from "@/features/copy-trade/position-gap-v3/allocator";
import { planPositionGapBook } from "@/features/copy-trade/position-gap-v3/batch-plan";
import {
	marketEntryCohortKey,
	selectEntryVenueReads,
} from "@/features/copy-trade/position-gap-v3/market-entry";
import type {
	PositionGapBookInputV1,
	PositionGapCandidateV1,
} from "@/features/copy-trade/position-gap-v3/model";
import { strictBuyLimitPrice } from "@/features/copy-trade/position-gap-v3/price-cohort";
import { grossTargetBook } from "@/features/copy-trade/position-gap-v3/target-book";

const TARGET = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
const NOW = Date.parse("2026-10-08T02:30:00.000Z");

function snapshot(
	conditions: TargetBookSnapshotV1["conditions"],
): TargetBookSnapshotV1 {
	return {
		version: 1,
		snapshotId: "snapshot-1",
		targetWallet: TARGET,
		fullRefreshAtMs: NOW - 1_000,
		updatedAtMs: NOW - 500,
		expiresAtMs: NOW + 30_000,
		complete: true,
		refreshStats: {
			kind: "full",
			discoveryRows: conditions.length * 2,
			conditionCount: conditions.length,
			dataApiCalls: 2,
			sourceComputedAt: "2026-10-08T02:29:59.000Z",
			sourceMaxSyncedBlock: 95_148_252,
		},
		conditions,
	};
}

function condition(params: {
	conditionId?: string;
	/** Defaults to `event-<conditionId>`; `null` models a book row without a slug. */
	eventSlug?: string | null;
	leftShares: number;
	rightShares: number;
	leftMark?: number;
	rightMark?: number;
	leftAverage?: number;
	rightAverage?: number;
}): TargetBookSnapshotV1["conditions"][number] {
	const conditionId = params.conditionId ?? "condition-1";
	return {
		conditionId,
		eventSlug:
			params.eventSlug === undefined
				? `event-${conditionId}`
				: params.eventSlug,
		status: "OPEN",
		redeemable: false,
		endDate: null,
		negativeRisk: false,
		tokens: [
			{
				tokenId: `${conditionId}-yes`,
				oppositeTokenId: `${conditionId}-no`,
				outcomeIndex: 0,
				shares: params.leftShares,
				markPrice: params.leftMark ?? 0.5,
				averagePrice: params.leftAverage ?? 0.5,
			},
			{
				tokenId: `${conditionId}-no`,
				oppositeTokenId: `${conditionId}-yes`,
				outcomeIndex: 1,
				shares: params.rightShares,
				markPrice: params.rightMark ?? 0.5,
				averagePrice: params.rightAverage ?? 0.5,
			},
		],
	};
}

/**
 * Planner input where every market of `book` is already entered at `ratio`
 * (default 1) with one `market_entry` cohort per token sized `ratio × shares`.
 * Pass `entered: false` to model markets not yet entered (no cohorts).
 */
function input(
	book: TargetBookSnapshotV1,
	overrides: Partial<PositionGapBookInputV1> = {},
	options: { entered?: boolean } = {},
): PositionGapBookInputV1 {
	const ratio = overrides.ratio ?? 1;
	const entered = options.entered ?? true;
	const cohorts = entered
		? book.conditions.flatMap((entry) =>
				entry.tokens.map((token) => ({
					cohortId: `entry:${token.tokenId}`,
					conditionId: entry.conditionId,
					tokenId: token.tokenId,
					kind: "market_entry" as const,
					allowedMirrorShares: token.shares * ratio,
					acquiredMirrorShares: 0,
					availableNewBuyShares: token.shares * ratio,
					targetVwap: token.averagePrice,
				})),
			)
		: [];
	const enteredMarkets = entered
		? [
				...new Set(
					book.conditions.flatMap((entry) =>
						entry.eventSlug ? [entry.eventSlug] : [],
					),
				),
			]
				.sort()
				.map((marketKey) => ({ marketKey, ratio }))
		: [];
	const venues = book.conditions.map((entry) => ({
		conditionId: entry.conditionId,
		status: "accepting_orders" as const,
		quotes: entry.tokens.map((token) => ({
			tokenId: token.tokenId,
			bestAsk: null,
			tickSize: 0.01,
			minOrderShares: 1,
			minOrderUsdc: 1,
			observedAtMs: NOW - 1_000,
		})),
	}));
	return {
		nowMs: NOW,
		snapshot: book,
		ratio,
		marketGateFloorMultiple: 2,
		enteredMarkets,
		targetCashPusdUsdc: 0,
		targetCashUsdcEUsdc: 0,
		targetCashObservedBlock: book.refreshStats.sourceMaxSyncedBlock,
		actualWalletCashUsdc: 110,
		confirmedBuyNotionalCashHeadroomUsdc: 100,
		confirmedAccountCapHeadroomUsdc: 100,
		confirmedPerOrderCapUsdc: 100,
		confirmedRemainingIntentCount: 8,
		maxIntents: 8,
		venues,
		cohorts,
		holdings: [],
		openBuyOrders: [],
		unmanagedBuyExposure: [],
		...overrides,
	};
}

describe("position-gap-v3 gross target book", () => {
	it("keeps both legs of a complete set gross", () => {
		const result = grossTargetBook(
			snapshot([
				condition({
					leftShares: 100,
					rightShares: 60,
					leftMark: 0.4,
					rightMark: 0.6,
				}),
			]),
			new Map([["condition-1", "accepting_orders"]]),
		);

		expect(result.grossPositionValueUsdc).toBeCloseTo(76, 10);
		expect(result.completeSetShares).toBe(60);
		expect(result.legs).toEqual([
			expect.objectContaining({
				conditionId: "condition-1",
				tokenId: "condition-1-no",
				marketKey: "event-condition-1",
				shares: 60,
			}),
			expect.objectContaining({
				conditionId: "condition-1",
				tokenId: "condition-1-yes",
				marketKey: "event-condition-1",
				shares: 100,
			}),
		]);
	});

	it("carries each leg's own VWAP as its benchmark, never a net break-even", () => {
		const result = grossTargetBook(
			snapshot([
				condition({
					leftShares: 100,
					rightShares: 60,
					leftAverage: 0.8,
					rightAverage: 0.1,
				}),
			]),
			new Map([["condition-1", "accepting_orders"]]),
		);

		expect(result.legs.map((leg) => [leg.tokenId, leg.averagePrice])).toEqual([
			["condition-1-no", 0.1],
			["condition-1-yes", 0.8],
		]);
		expect(JSON.stringify(result)).not.toContain("BreakEven");
	});

	it("gives a condition without an event slug no market key", () => {
		const result = grossTargetBook(
			snapshot([
				condition({ eventSlug: null, leftShares: 10, rightShares: 0 }),
			]),
			new Map(),
		);

		expect(result.legs).toEqual([
			expect.objectContaining({ tokenId: "condition-1-yes", marketKey: null }),
		]);
	});

	it("excludes a positive leg whose target mark is zero", () => {
		const result = grossTargetBook(
			snapshot([
				condition({
					leftShares: 100,
					rightShares: 60,
					leftMark: 0,
					rightMark: 0.5,
				}),
			]),
			new Map([["condition-1", "accepting_orders"]]),
		);

		expect(result.grossPositionValueUsdc).toBe(30);
		expect(result.legs.map((leg) => leg.tokenId)).toEqual(["condition-1-no"]);
		expect(result.ineligibleTargetPositions).toEqual([
			{
				conditionId: "condition-1",
				tokenId: "condition-1-yes",
				reason: "invalid_mark_price",
			},
		]);
	});

	it("keeps unknown venue state in the book but removes authoritative closure", () => {
		const book = snapshot([
			condition({ conditionId: "unknown", leftShares: 10, rightShares: 0 }),
			condition({ conditionId: "closed", leftShares: 20, rightShares: 10 }),
		]);
		const result = grossTargetBook(
			book,
			new Map([
				["unknown", "unknown"],
				["closed", "closed"],
			]),
		);

		expect(result.grossPositionValueUsdc).toBe(5);
		expect(result.completeSetShares).toBe(10);
		expect(result.legs.map((leg) => leg.conditionId)).toEqual(["unknown"]);
		expect(result.closedConditionIds).toEqual(["closed"]);
	});
});

describe("position-gap-v3 strict price cohorts", () => {
	it("rests at the strict tick-floored VWAP when the ask is above it or absent", () => {
		expect(
			strictBuyLimitPrice({ targetVwap: 0.507, bestAsk: 0.7, tickSize: 0.01 }),
		).toEqual({ ok: true, price: 0.5 });
		expect(
			strictBuyLimitPrice({
				targetVwap: 0.507,
				bestAsk: null,
				tickSize: 0.01,
			}),
		).toEqual({ ok: true, price: 0.5 });
	});

	it("takes an ask at or below the target VWAP and never prices above it", () => {
		expect(
			strictBuyLimitPrice({
				targetVwap: 0.507,
				bestAsk: 0.493,
				tickSize: 0.01,
			}),
		).toEqual({ ok: true, price: 0.49 });
		expect(
			strictBuyLimitPrice({ targetVwap: 0.5, bestAsk: 0.5, tickSize: 0.01 }),
		).toEqual({ ok: true, price: 0.5 });
	});
});

describe("position-gap-v3 deterministic lot allocator", () => {
	function candidate(
		id: string,
		weight: number,
		maxNotionalUsdc: number,
	): PositionGapCandidateV1 {
		return {
			id,
			conditionId: `condition-${id}`,
			tokenId: `token-${id}`,
			cohortId: `cohort-${id}`,
			cohortKind: "market_entry",
			targetWeight: weight,
			limitPrice: 0.5,
			targetVwap: 0.5,
			maxNotionalUsdc,
			maxShares: maxNotionalUsdc / 0.5,
			floorShares: 2,
			floorNotionalUsdc: 1,
		};
	}

	it("reserves floors before distributing remainder, so one large gap cannot monopolize", () => {
		const result = allocatePositionGapLots(
			[candidate("large", 0.9, 100), candidate("small", 0.1, 10)],
			11,
			8,
		);

		expect(result).toHaveLength(2);
		expect(result.reduce((sum, lot) => sum + lot.notionalUsdc, 0)).toBeCloseTo(
			11,
			8,
		);
		expect(result.every((lot) => lot.notionalUsdc >= 1)).toBe(true);
	});

	it("selects at most eight highest-weight affordable floors with stable ties", () => {
		const candidates = Array.from({ length: 10 }, (_, index) =>
			candidate(String.fromCharCode(97 + index), 1, 2),
		).reverse();
		const result = allocatePositionGapLots(candidates, 100, 8);

		expect(result).toHaveLength(8);
		expect(result.map((lot) => lot.id)).toEqual([
			"a",
			"b",
			"c",
			"d",
			"e",
			"f",
			"g",
			"h",
		]);
	});

	it("matches its declared floor-first proportional objective over generated inputs", () => {
		let seed = 0xa110ca7e;
		const random = () => {
			seed = (1664525 * seed + 1013904223) >>> 0;
			return seed / 2 ** 32;
		};

		for (let run = 0; run < 500; run += 1) {
			const candidates = Array.from(
				{ length: 1 + Math.floor(random() * 15) },
				(_, index) => {
					const floorNotionalUsdc = 0.1 + random() * 5;
					const maxNotionalUsdc = floorNotionalUsdc + random() * 20;
					return {
						...candidate(
							String.fromCharCode(97 + index),
							random(),
							maxNotionalUsdc,
						),
						floorShares: floorNotionalUsdc / 0.5,
						floorNotionalUsdc,
					};
				},
			).reverse();
			const headroom = random() * 80;
			const maxIntents = Math.floor(random() * 12);
			const effectiveMax = Math.min(8, maxIntents);
			const ordered = [...candidates].sort(
				(left, right) =>
					right.targetWeight - left.targetWeight ||
					left.conditionId.localeCompare(right.conditionId) ||
					left.tokenId.localeCompare(right.tokenId) ||
					left.cohortId.localeCompare(right.cohortId),
			);
			const expected: PositionGapCandidateV1[] = [];
			let remaining = headroom;
			for (const entry of ordered) {
				if (expected.length >= effectiveMax) break;
				if (entry.floorNotionalUsdc > remaining + 1e-9) continue;
				expected.push(entry);
				remaining -= entry.floorNotionalUsdc;
			}

			const result = allocatePositionGapLots(
				[...candidates].reverse(),
				headroom,
				maxIntents,
			);
			const expectedSpend = Math.min(
				headroom,
				expected.reduce(
					(sum, entry) => sum + entry.maxShares * entry.limitPrice,
					0,
				),
			);

			expect(result.map((lot) => lot.id)).toEqual(
				expected.map((entry) => entry.id),
			);
			expect(
				result.reduce((sum, lot) => sum + lot.notionalUsdc, 0),
			).toBeCloseTo(expectedSpend, 8);
			for (const lot of result) {
				expect(lot.notionalUsdc + 1e-9).toBeGreaterThanOrEqual(
					lot.floorNotionalUsdc,
				);
				expect(lot.notionalUsdc).toBeLessThanOrEqual(
					lot.maxShares * lot.limitPrice + 1e-9,
				);
			}
		}
	});
});

describe("position-gap-v3 whole-book planning", () => {
	it("caps cross-token spend by confirmed cash headroom after a canceled partial fill", () => {
		const book = snapshot([
			condition({
				conditionId: "condition-a",
				leftShares: 50,
				rightShares: 0,
				leftMark: 0.5,
			}),
			condition({
				conditionId: "condition-b",
				leftShares: 50,
				rightShares: 0,
				leftMark: 0.5,
			}),
		]);
		const base = input(book, { ratio: 1.2 });
		const cohorts = base.cohorts.map((cohort) =>
			cohort.tokenId === "condition-a-yes"
				? {
						...cohort,
						acquiredMirrorShares: 10,
						availableNewBuyShares: 50,
					}
				: cohort,
		);
		const provisionalFilledHoldings = [
			{
				conditionId: "condition-a",
				tokenId: "condition-a-yes",
				shares: 60,
			},
		];
		const authoritative = book.conditions.flatMap((entry) =>
			entry.tokens.map((token) => ({
				conditionId: entry.conditionId,
				tokenId: token.tokenId,
				shares: 0,
			})),
		);
		const first = floorPositionGapHoldingsAtAcquiredShares({
			holdings: authoritative,
			cohorts,
			provisionalFilledHoldings,
		});
		const repeated = floorPositionGapHoldingsAtAcquiredShares({
			holdings: first,
			cohorts,
			provisionalFilledHoldings,
		});
		const plan = planPositionGapBook({
			...base,
			cohorts,
			holdings: repeated,
			confirmedBuyNotionalCashHeadroomUsdc: 20,
		});

		expect(first).toEqual(repeated);
		expect(
			first.find((holding) => holding.tokenId === "condition-a-yes")?.shares,
		).toBe(60);
		expect(plan.intents).toEqual([
			expect.objectContaining({
				tokenId: "condition-b-yes",
				notionalUsdc: 20,
			}),
		]);
		expect(plan.newReservedUsdc).toBeCloseTo(20);
	});

	it("keeps gross position value, complete sets and both target cash legs as diagnostics", () => {
		const book = snapshot([
			condition({
				leftShares: 100,
				rightShares: 60,
				leftMark: 0.4,
				rightMark: 0.6,
			}),
		]);
		const plan = planPositionGapBook(
			input(book, {
				ratio: 0.5,
				targetCashPusdUsdc: 20,
				targetCashUsdcEUsdc: 10,
			}),
		);

		expect(plan).toMatchObject({
			eligibleNetNavUsdc: 76,
			targetCompleteSetValueUsdc: 60,
			targetCashPusdUsdc: 20,
			targetCashUsdcEUsdc: 10,
			targetCashUsdc: 30,
			targetTotalWealthUsdc: 106,
			scale: 0.5,
			sleeveBudgetUsdc: 53,
		});
	});

	it("never shrinks an entered leg when the target deploys cash (RN1 2026-10-09)", () => {
		const rn1Under = condition({
			conditionId: "rn1-under",
			leftShares: 3_048.001,
			rightShares: 0,
			leftMark: 0.755,
			leftAverage: 0.83,
		});
		const activationBook = snapshot([
			rn1Under,
			condition({
				conditionId: "other",
				leftShares: 27_214.524,
				rightShares: 0,
				leftMark: 0.5,
			}),
		]);
		const deployedBook = snapshot([
			rn1Under,
			condition({
				conditionId: "other",
				leftShares: 106_135.524,
				rightShares: 0,
				leftMark: 0.5,
			}),
		]);
		const ratio = 5.833 / 3_048.001;
		const common = {
			ratio,
			holdings: [
				{ conditionId: "rn1-under", tokenId: "rn1-under-yes", shares: 9.4 },
			],
			confirmedPerOrderCapUsdc: 10,
		};
		const activation = planPositionGapBook(
			input(activationBook, { ...common, targetCashPusdUsdc: 39_460.96 }),
		);
		const afterDeployment = planPositionGapBook(
			input(deployedBook, { ...common, targetCashPusdUsdc: 0.46 }),
		);
		const desired = (plan: typeof activation) =>
			plan.diagnostics.find((entry) => entry.conditionId === "rn1-under")
				?.desiredShares;

		expect(desired(activation)).toBeCloseTo(5.833, 6);
		expect(desired(afterDeployment)).toBeCloseTo(5.833, 6);
		expect(
			[...activation.intents, ...afterDeployment.intents].filter(
				(intent) => intent.conditionId === "rn1-under",
			),
		).toEqual([]);
		expect(afterDeployment.lockedOverweights).toContainEqual(
			expect.objectContaining({ tokenId: "rn1-under-yes" }),
		);
	});

	it("bounds an entered leg by its cohort allowance and pinned ratio, never the configured ratio", () => {
		const book = snapshot([
			condition({ leftShares: 100, rightShares: 0, leftMark: 0.5 }),
		]);
		const base = input(book, { ratio: 2, confirmedPerOrderCapUsdc: 1_000 });
		const withAllowance = (allowedMirrorShares: number) =>
			base.cohorts.map((cohort) => ({
				...cohort,
				allowedMirrorShares,
				availableNewBuyShares: allowedMirrorShares,
			}));
		const initial = planPositionGapBook({
			...base,
			cohorts: withAllowance(100),
		});
		const largerConfig = planPositionGapBook({
			...base,
			ratio: 3,
			cohorts: withAllowance(100),
		});
		const largerAllowance = planPositionGapBook({
			...base,
			ratio: 3,
			cohorts: withAllowance(250),
		});

		expect(initial.intents[0]?.desiredShares).toBe(100);
		expect(largerConfig.intents[0]?.desiredShares).toBe(100);
		expect(largerAllowance.intents[0]?.desiredShares).toBe(200);
	});

	it("fails closed with zero actions on expired, incomplete or misconfigured input", () => {
		const book = snapshot([
			condition({ leftShares: 100, rightShares: 0, leftMark: 0.5 }),
		]);
		const expired = planPositionGapBook({
			...input(book),
			nowMs: book.expiresAtMs,
		});
		const incomplete = planPositionGapBook(
			input({ ...book, complete: false } as unknown as TargetBookSnapshotV1),
		);
		const uncertainMark = planPositionGapBook(
			input(
				snapshot([
					condition({ leftShares: 100, rightShares: 0, leftMark: 0 }),
					condition({
						conditionId: "otherwise-orderable",
						leftShares: 100,
						rightShares: 0,
						leftMark: 0.5,
					}),
				]),
			),
		);
		const zeroRatio = planPositionGapBook({ ...input(book), ratio: 0 });
		const duplicateEntry = planPositionGapBook({
			...input(book),
			enteredMarkets: [
				{ marketKey: "event-condition-1", ratio: 1 },
				{ marketKey: "event-condition-1", ratio: 2 },
			],
		});

		expect(expired).toMatchObject({
			status: "blocked",
			blockReason: "stale_snapshot",
			intents: [],
			cancellations: [],
			entries: [],
		});
		for (const plan of [incomplete, uncertainMark, zeroRatio, duplicateEntry]) {
			expect(plan).toMatchObject({
				status: "blocked",
				blockReason: "invalid_input",
				intents: [],
				cancellations: [],
				entries: [],
			});
		}
	});

	it("subtracts held and retained open shares from a cohort gap", () => {
		const book = snapshot([
			condition({ leftShares: 100, rightShares: 0, leftMark: 0.5 }),
		]);
		const plan = planPositionGapBook(
			input(book, {
				ratio: 0.5,
				holdings: [
					{
						conditionId: "condition-1",
						tokenId: "condition-1-yes",
						shares: 10,
					},
				],
				openBuyOrders: [
					{
						orderId: "order-1",
						conditionId: "condition-1",
						tokenId: "condition-1-yes",
						cohortId: "entry:condition-1-yes",
						remainingShares: 5,
						reservedUsdc: 2.5,
						limitPrice: 0.5,
					},
				],
			}),
		);

		expect(plan.intents[0]).toMatchObject({
			desiredShares: 50,
			heldShares: 10,
			openShares: 5,
			gapShares: 35,
		});
	});

	it("subtracts unmanaged account and venue BUY exposure without canceling it", () => {
		const book = snapshot([
			condition({ leftShares: 100, rightShares: 0, leftMark: 0.5 }),
		]);
		const plan = planPositionGapBook(
			input(book, {
				ratio: 0.5,
				unmanagedBuyExposure: [
					{
						conditionId: "condition-1",
						tokenId: "condition-1-yes",
						remainingShares: 20,
						source: "account_ledger",
					},
					{
						conditionId: "condition-1",
						tokenId: "condition-1-yes",
						remainingShares: 5,
						source: "venue",
					},
				],
			}),
		);

		expect(plan.intents[0]).toMatchObject({
			desiredShares: 50,
			heldShares: 0,
			openShares: 25,
			gapShares: 25,
		});
		expect(plan.cancellations).toEqual([]);
	});

	it("fails closed when the target cash proof is not at the book source block", () => {
		const book = snapshot([
			condition({ leftShares: 100, rightShares: 0, leftMark: 0.5 }),
		]);
		const plan = planPositionGapBook(
			input(book, {
				targetCashPusdUsdc: 20,
				targetCashObservedBlock: book.refreshStats.sourceMaxSyncedBlock + 1,
			}),
		);

		expect(plan).toMatchObject({
			status: "blocked",
			blockReason: "invalid_input",
			intents: [],
		});
	});

	it("never nets our holdings across the two tokens of a condition", () => {
		const book = snapshot([
			condition({ leftShares: 20, rightShares: 0, leftMark: 0.5 }),
		]);
		const base = input(book, {
			holdings: [
				{
					conditionId: "condition-1",
					tokenId: "condition-1-yes",
					shares: 10,
				},
				{
					conditionId: "condition-1",
					tokenId: "condition-1-no",
					shares: 10,
				},
			],
		});
		const plan = planPositionGapBook(base);
		const reversed = planPositionGapBook({
			...base,
			holdings: [...base.holdings].reverse(),
		});

		expect(reversed).toEqual(plan);
		expect(plan.intents).toEqual([
			expect.objectContaining({
				tokenId: "condition-1-yes",
				heldShares: 10,
				gapShares: 10,
			}),
		]);
		expect(plan.lockedOverweights).toEqual([
			expect.objectContaining({
				tokenId: "condition-1-no",
				excessShares: 10,
			}),
		]);
	});

	it("plans token B while we hold token A: no opposite-side block (S7)", () => {
		const book = snapshot([
			condition({ leftShares: 10, rightShares: 0, leftMark: 0.5 }),
		]);
		const plan = planPositionGapBook(
			input(book, {
				holdings: [
					{
						conditionId: "condition-1",
						tokenId: "condition-1-no",
						shares: 5,
					},
				],
				openBuyOrders: [
					{
						orderId: "yes-order",
						conditionId: "condition-1",
						tokenId: "condition-1-yes",
						cohortId: "entry:condition-1-yes",
						remainingShares: 2,
						reservedUsdc: 1,
						limitPrice: 0.5,
					},
				],
			}),
		);

		expect(plan.cancellations).toEqual([]);
		expect(plan.intents).toEqual([
			expect.objectContaining({
				tokenId: "condition-1-yes",
				openShares: 2,
				gapShares: 8,
			}),
		]);
		expect(JSON.stringify(plan)).not.toContain("opposite");
		expect(JSON.stringify(plan)).not.toContain('"SELL"');
	});

	it("never rounds a sub-floor gap upward (S5)", () => {
		const book = snapshot([
			condition({ leftShares: 1, rightShares: 0, leftMark: 0.5 }),
		]);
		const plan = planPositionGapBook(input(book, { ratio: 0.5 }));

		expect(plan.intents).toEqual([]);
		expect(plan.diagnostics).toContainEqual(
			expect.objectContaining({ reason: "below_market_floor" }),
		);
	});

	it("skips a sub-$1 limit-GTC gap instead of rounding it upward", () => {
		const book = snapshot([
			condition({
				leftShares: 100,
				rightShares: 0,
				leftMark: 0.01,
				leftAverage: 0.01,
			}),
		]);
		const base = input(book, { ratio: 0.05 });
		const plan = planPositionGapBook({
			...base,
			venues: base.venues.map((venue) => ({
				...venue,
				quotes: venue.quotes.map((quote) => ({
					...quote,
					minOrderShares: 5,
					minOrderUsdc: 0,
				})),
			})),
			confirmedBuyNotionalCashHeadroomUsdc: 0.05,
			confirmedAccountCapHeadroomUsdc: 0.05,
			confirmedPerOrderCapUsdc: 1,
		});

		expect(plan.intents).toEqual([]);
		expect(plan.diagnostics).toContainEqual(
			expect.objectContaining({
				reason: "below_market_floor",
				gapShares: 5,
				floorNotionalUsdc: 1,
			}),
		);
	});

	it("reports the notional sleeve a $1 GTC needs without manufacturing an RN1 order", () => {
		const currentSleeve = 24.21285;
		const currentGapShares = 1.087455525259;
		const targetNavUsdc = 47_338.14592945;
		const ratio = currentSleeve / targetNavUsdc;
		const selectedShares = currentGapShares / ratio;
		const ballastShares = (targetNavUsdc - selectedShares * 0.18) / 0.5;
		const book = snapshot([
			condition({
				conditionId: "selected",
				leftShares: selectedShares,
				rightShares: 0,
				leftMark: 0.18,
				leftAverage: 0.18,
			}),
			condition({
				conditionId: "ballast",
				leftShares: ballastShares,
				rightShares: 0,
				leftMark: 0.5,
			}),
		]);
		const base = input(book, { ratio });
		const plan = planPositionGapBook({
			...base,
			venues: base.venues.map((venue) => ({
				...venue,
				quotes: venue.quotes.map((quote) => ({
					...quote,
					minOrderShares: 5,
					minOrderUsdc: 0,
				})),
			})),
			cohorts: base.cohorts
				.filter((cohort) => cohort.tokenId === "selected-yes")
				.map((cohort) => ({
					...cohort,
					allowedMirrorShares: currentGapShares,
				})),
		});

		expect(plan.intents).toEqual([]);
		const selected = plan.diagnostics.find(
			(row) => row.tokenId === "selected-yes",
		);
		expect(selected).toMatchObject({ reason: "below_market_floor" });
		expect(selected?.floorNotionalUsdc).toBeCloseTo(1, 10);
		expect(plan.minimumFeasibleSleeveUsdc).toBeCloseTo(
			(currentSleeve * (1 / 0.18)) / currentGapShares,
			6,
		);
	});

	it("cancels reduced open BUYs, reports filled overweight, and emits no SELL (S8)", () => {
		const book = snapshot([
			condition({ leftShares: 10, rightShares: 0, leftMark: 0.5 }),
		]);
		const plan = planPositionGapBook(
			input(book, {
				holdings: [
					{
						conditionId: "condition-1",
						tokenId: "condition-1-yes",
						shares: 12,
					},
				],
				openBuyOrders: [
					{
						orderId: "order-1",
						conditionId: "condition-1",
						tokenId: "condition-1-yes",
						cohortId: "entry:condition-1-yes",
						remainingShares: 3,
						reservedUsdc: 1.5,
						limitPrice: 0.5,
					},
				],
			}),
		);

		expect(plan.intents).toEqual([]);
		expect(plan.cancellations).toEqual([
			expect.objectContaining({ orderId: "order-1", reason: "target_reduced" }),
		]);
		expect(plan.lockedOverweights).toEqual([
			expect.objectContaining({ excessShares: 2 }),
		]);
		expect(JSON.stringify(plan)).not.toContain('"SELL"');
	});

	it("cancels and locks a token that leaves the target book", () => {
		const book = snapshot([
			condition({ leftShares: 0, rightShares: 10, leftMark: 0.5 }),
		]);
		const plan = planPositionGapBook(
			input(book, {
				holdings: [
					{
						conditionId: "condition-1",
						tokenId: "condition-1-yes",
						shares: 2,
					},
				],
				openBuyOrders: [
					{
						orderId: "stale-target-leg",
						conditionId: "condition-1",
						tokenId: "condition-1-yes",
						cohortId: "entry:condition-1-yes",
						remainingShares: 3,
						reservedUsdc: 1.5,
						limitPrice: 0.5,
					},
				],
			}),
		);

		expect(plan.cancellations).toEqual([
			expect.objectContaining({
				orderId: "stale-target-leg",
				reason: "target_reduced",
			}),
		]);
		expect(plan.lockedOverweights).toEqual([
			expect.objectContaining({
				tokenId: "condition-1-yes",
				excessShares: 2,
			}),
		]);
		expect(plan.intents.map((intent) => intent.tokenId)).toEqual([
			"condition-1-no",
		]);
	});

	it("cancels an order above its cohort benchmark without reusing its cash", () => {
		const book = snapshot([
			condition({ leftShares: 100, rightShares: 0, leftMark: 0.5 }),
		]);
		const plan = planPositionGapBook(
			input(book, {
				openBuyOrders: [
					{
						orderId: "too-expensive",
						conditionId: "condition-1",
						tokenId: "condition-1-yes",
						cohortId: "entry:condition-1-yes",
						remainingShares: 10,
						reservedUsdc: 6,
						limitPrice: 0.6,
					},
				],
			}),
		);

		expect(plan.cancellations).toEqual([
			expect.objectContaining({
				orderId: "too-expensive",
				reason: "price_cap_lowered",
			}),
		]);
		expect(plan.existingReservedUsdc).toBe(6);
		expect(plan.newReservedUsdc).toBe(0);
		expect(plan.intents).toEqual([]);
	});

	it("distinguishes empty asks, a cheaper ask, cash headroom, and authoritative closure (S13)", () => {
		const book = snapshot([
			condition({ leftShares: 100, rightShares: 0, leftMark: 0.5 }),
		]);
		const base = input(book, { ratio: 0.5 });
		const withAsk = (bestAsk: number | null) =>
			planPositionGapBook({
				...base,
				venues: base.venues.map((venue) => ({
					...venue,
					quotes: venue.quotes.map((quote) => ({ ...quote, bestAsk })),
				})),
			});
		const noNotionalHeadroom = planPositionGapBook({
			...base,
			actualWalletCashUsdc: 11,
			confirmedBuyNotionalCashHeadroomUsdc: 0,
		});
		const closed = planPositionGapBook({
			...base,
			venues: base.venues.map((venue) => ({ ...venue, status: "closed" })),
		});

		expect(withAsk(null).intents[0]?.limitPrice).toBe(0.5);
		expect(withAsk(0.8).intents[0]?.limitPrice).toBe(0.5);
		expect(withAsk(0.45).intents[0]?.limitPrice).toBe(0.45);
		expect(noNotionalHeadroom.intents).toEqual([]);
		expect(noNotionalHeadroom.actualWalletCashUsdc).toBe(11);
		expect(noNotionalHeadroom.minimumFeasibleSleeveUsdc).toBe(1);
		expect(closed.eligibleNetNavUsdc).toBe(0);
		expect(closed.intents).toEqual([]);
	});

	it("allocates only executor-confirmed notional headroom, not raw wallet cash", () => {
		const book = snapshot([
			condition({ leftShares: 100, rightShares: 0, leftMark: 0.5 }),
		]);
		const plan = planPositionGapBook(
			input(book, {
				actualWalletCashUsdc: 11,
				confirmedBuyNotionalCashHeadroomUsdc: 10,
			}),
		);

		expect(plan.actualWalletCashUsdc).toBe(11);
		expect(plan.confirmedBuyNotionalCashHeadroomUsdc).toBe(10);
		expect(plan.newReservedUsdc).toBeCloseTo(10, 10);
		expect(plan.remainingBuyNotionalCashHeadroomUsdc).toBeCloseTo(0, 10);
	});

	it("caps allocation by the grant's 24 h headroom as well as cash", () => {
		const book = snapshot([
			condition({ leftShares: 100, rightShares: 0, leftMark: 0.5 }),
		]);
		const plan = planPositionGapBook(
			input(book, { confirmedAccountCapHeadroomUsdc: 7 }),
		);

		expect(plan.confirmedAllocationHeadroomUsdc).toBe(7);
		expect(plan.newReservedUsdc).toBeCloseTo(7, 10);
	});

	it("clips each order to per-order and remaining intent-count caps", () => {
		const book = snapshot([
			condition({ leftShares: 100, rightShares: 0, leftMark: 0.5 }),
		]);
		const base = input(book, { confirmedPerOrderCapUsdc: 3 });
		const clipped = planPositionGapBook(base);
		const countBlocked = planPositionGapBook({
			...base,
			confirmedRemainingIntentCount: 0,
		});

		expect(clipped.intents[0]?.notionalUsdc).toBe(3);
		expect(countBlocked.intents).toEqual([]);
	});

	it("caps a whole-book plan by the hourly count and hard maximum of eight", () => {
		const conditions = Array.from({ length: 10 }, (_, index) =>
			condition({
				conditionId: `condition-${index}`,
				leftShares: 10,
				rightShares: 0,
				leftMark: 0.5,
			}),
		);
		const base = input(snapshot(conditions), {
			confirmedRemainingIntentCount: 99,
			maxIntents: 99,
		});
		const hardCapped = planPositionGapBook(base);
		const hourlyCapped = planPositionGapBook({
			...base,
			confirmedRemainingIntentCount: 3,
		});

		expect(hardCapped.intents).toHaveLength(8);
		expect(hourlyCapped.intents).toHaveLength(3);
	});

	it("emits at most one candidate per token and orders cohorts by strict cap", () => {
		const book = snapshot([
			condition({ leftShares: 100, rightShares: 0, leftMark: 0.5 }),
		]);
		const base = input(book);
		const cohorts = [
			{
				cohortId: "high",
				conditionId: "condition-1",
				tokenId: "condition-1-yes",
				kind: "forward" as const,
				allowedMirrorShares: 20,
				acquiredMirrorShares: 0,
				availableNewBuyShares: 20,
				targetVwap: 0.6,
			},
			{
				cohortId: "low",
				conditionId: "condition-1",
				tokenId: "condition-1-yes",
				kind: "forward" as const,
				allowedMirrorShares: 20,
				acquiredMirrorShares: 0,
				availableNewBuyShares: 20,
				targetVwap: 0.4,
			},
		];
		const forward = planPositionGapBook({ ...base, cohorts });
		const reversed = planPositionGapBook({
			...base,
			cohorts: [...cohorts].reverse(),
		});

		expect(reversed).toEqual(forward);
		expect(forward.intents).toHaveLength(1);
		expect(forward.intents[0]).toMatchObject({
			cohortId: "low",
			limitPrice: 0.4,
		});
		expect(forward.diagnostics).toContainEqual(
			expect.objectContaining({ cohortId: "high", reason: "cohort_waiting" }),
		);
	});

	it("clamps persisted cohort attribution to actual wallet holdings", () => {
		const book = snapshot([
			condition({ leftShares: 100, rightShares: 0, leftMark: 0.5 }),
		]);
		const base = input(book);
		const cohorts = [
			{
				cohortId: "high",
				conditionId: "condition-1",
				tokenId: "condition-1-yes",
				kind: "forward" as const,
				allowedMirrorShares: 20,
				acquiredMirrorShares: 20,
				availableNewBuyShares: 20,
				targetVwap: 0.6,
			},
			{
				cohortId: "low",
				conditionId: "condition-1",
				tokenId: "condition-1-yes",
				kind: "forward" as const,
				allowedMirrorShares: 20,
				acquiredMirrorShares: 20,
				availableNewBuyShares: 20,
				targetVwap: 0.4,
			},
		];
		const holdings = [
			{ conditionId: "condition-1", tokenId: "condition-1-yes", shares: 25 },
		];
		const plan = planPositionGapBook({ ...base, cohorts, holdings });
		const reversed = planPositionGapBook({
			...base,
			cohorts: [...cohorts].reverse(),
			holdings,
		});

		expect(reversed).toEqual(plan);
		expect(plan.intents).toHaveLength(1);
		expect(plan.intents[0]).toMatchObject({
			cohortId: "high",
			heldShares: 5,
			gapShares: 15,
		});
	});

	it("blocks the whole plan when a target leg has an uncertain zero mark", () => {
		const book = snapshot([
			condition({
				leftShares: 100,
				rightShares: 60,
				leftMark: 0,
				rightMark: 0.5,
			}),
		]);
		const plan = planPositionGapBook(input(book));

		expect(plan).toMatchObject({
			status: "blocked",
			blockReason: "invalid_input",
			intents: [],
		});
	});

	it("reports no sleeve-only remedy when cohort allowance cannot clear a floor", () => {
		const book = snapshot([
			condition({ leftShares: 100, rightShares: 0, leftMark: 0.5 }),
		]);
		const base = input(book);
		const plan = planPositionGapBook({
			...base,
			cohorts: base.cohorts.map((cohort) => ({
				...cohort,
				allowedMirrorShares: 0.5,
			})),
		});

		expect(plan.intents).toEqual([]);
		expect(plan.minimumFeasibleSleeveUsdc).toBeNull();
	});

	it("keeps unknown venue legs in the book while failing their candidates closed", () => {
		const book = snapshot([
			condition({ conditionId: "known", leftShares: 10, rightShares: 0 }),
			condition({ conditionId: "unknown", leftShares: 10, rightShares: 0 }),
		]);
		const base = input(book);
		const plan = planPositionGapBook({
			...base,
			venues: base.venues.map((venue) =>
				venue.conditionId === "unknown"
					? { ...venue, status: "unknown", quotes: [] }
					: venue,
			),
		});

		expect(plan.eligibleNetNavUsdc).toBe(10);
		expect(plan.intents.map((intent) => intent.conditionId)).toEqual(["known"]);
		expect(plan.diagnostics).toContainEqual(
			expect.objectContaining({
				conditionId: "unknown",
				reason: "venue_unknown",
			}),
		);
	});

	it("satisfies conservation, legality, and input-order determinism over generated books", () => {
		let seed = 0x5eed1234;
		const random = () => {
			seed = (1664525 * seed + 1013904223) >>> 0;
			return seed / 2 ** 32;
		};

		for (let run = 0; run < 500; run += 1) {
			const count = 1 + Math.floor(random() * 15);
			const conditions = Array.from({ length: count }, (_, index) =>
				condition({
					conditionId: `c-${String(index).padStart(2, "0")}`,
					// Some conditions share an event, some have none.
					eventSlug: index % 7 === 6 ? null : `event-${Math.floor(index / 2)}`,
					leftShares: Math.floor(random() * 1_000),
					rightShares: Math.floor(random() * 1_000),
					leftMark: 0.1 + random() * 0.8,
					rightMark: 0.1 + random() * 0.8,
					leftAverage: 0.05 + random() * 0.9,
					rightAverage: 0.05 + random() * 0.9,
				}),
			);
			const cash = 1 + random() * 500;
			const grant = 1 + random() * 500;
			const base = input(
				snapshot(conditions),
				{
					ratio: 0.01 + random() * 0.5,
					actualWalletCashUsdc: cash * 1.1,
					confirmedBuyNotionalCashHeadroomUsdc: cash,
					confirmedAccountCapHeadroomUsdc: grant,
				},
				{ entered: random() < 0.5 },
			);
			const forward = planPositionGapBook(base);
			const reversed = planPositionGapBook({
				...base,
				snapshot: { ...base.snapshot, conditions: [...conditions].reverse() },
				venues: [...base.venues].reverse(),
				holdings: [...base.holdings].reverse(),
				openBuyOrders: [...base.openBuyOrders].reverse(),
				cohorts: [...base.cohorts].reverse(),
				enteredMarkets: [...base.enteredMarkets].reverse(),
			});

			expect(reversed).toEqual(forward);
			expect(forward.intents.length).toBeLessThanOrEqual(8);
			expect(
				forward.intents.reduce((sum, intent) => sum + intent.notionalUsdc, 0),
			).toBeLessThanOrEqual(Math.min(cash, grant) + 1e-7);
			expect(
				forward.entries.reduce((sum, entry) => sum + entry.entryNeedUsdc, 0),
			).toBeLessThanOrEqual(Math.min(cash, grant) + 1e-7);
			const plannedMarkets = new Set([
				...base.enteredMarkets.map((market) => market.marketKey),
				...forward.entries.map((entry) => entry.marketKey),
			]);
			for (const intent of forward.intents) {
				const slug = conditions.find(
					(entry) => entry.conditionId === intent.conditionId,
				)?.eventSlug;
				expect(slug && plannedMarkets.has(slug)).toBe(true);
				expect(intent.side).toBe("BUY");
				expect(intent.limitPrice).toBeLessThanOrEqual(
					intent.targetVwap + 1e-12,
				);
				expect(intent.notionalUsdc + 1e-9).toBeGreaterThanOrEqual(
					intent.floorNotionalUsdc,
				);
				expect(intent.shares).toBeLessThanOrEqual(intent.gapShares + 1e-9);
			}
		}
	});
});

describe("position-gap-v3 market entry (story.5035)", () => {
	function twoSided(overrides: Parameters<typeof condition>[0] | object = {}) {
		return condition({
			leftShares: 1_000,
			rightShares: 600,
			leftMark: 0.6,
			rightMark: 0.4,
			leftAverage: 0.55,
			rightAverage: 0.4,
			...overrides,
		});
	}

	it("enters a two-sided market and buys both tokens at one ratio (S1)", () => {
		const book = snapshot([twoSided()]);
		const plan = planPositionGapBook(
			input(book, { ratio: 0.02 }, { entered: false }),
		);

		expect(plan.markets).toEqual([
			expect.objectContaining({
				marketKey: "event-condition-1",
				reason: "market_entered",
				ratio: 0.02,
				legCount: 2,
			}),
		]);
		expect(plan.entries).toHaveLength(1);
		expect(plan.entries[0]).toMatchObject({
			marketKey: "event-condition-1",
			ratio: 0.02,
		});
		expect(plan.entries[0]?.entryNeedUsdc).toBeCloseTo(
			0.02 * (1_000 * 0.55 + 600 * 0.4),
			10,
		);
		expect(plan.entries[0]?.legs).toEqual([
			{
				cohortId: marketEntryCohortKey(
					"event-condition-1",
					"condition-1",
					"condition-1-no",
				),
				conditionId: "condition-1",
				tokenId: "condition-1-no",
				targetShares: 600,
				allowedMirrorShares: 12,
				benchmarkTargetVwap: 0.4,
			},
			{
				cohortId: marketEntryCohortKey(
					"event-condition-1",
					"condition-1",
					"condition-1-yes",
				),
				conditionId: "condition-1",
				tokenId: "condition-1-yes",
				targetShares: 1_000,
				allowedMirrorShares: 20,
				benchmarkTargetVwap: 0.55,
			},
		]);
		expect(
			plan.intents.map((intent) => [
				intent.tokenId,
				intent.cohortKind,
				intent.desiredShares,
				intent.limitPrice,
			]),
		).toEqual([
			["condition-1-yes", "market_entry", 20, 0.55],
			["condition-1-no", "market_entry", 12, 0.4],
		]);
		expect(plan.status).toBe("ready");
	});

	it("refuses the whole market when one leg is below twice the floor (S2)", () => {
		const book = snapshot([
			twoSided({ rightShares: 400 }),
			condition({
				conditionId: "condition-2",
				eventSlug: "event-condition-1",
				leftShares: 1_000,
				rightShares: 0,
			}),
		]);
		// 0.02 × 400 = 8 shares < 2 × max(5 shares, $1 ÷ 0.4) = 10 shares.
		const base = input(book, { ratio: 0.02 }, { entered: false });
		const plan = planPositionGapBook({
			...base,
			venues: base.venues.map((venue) => ({
				...venue,
				quotes: venue.quotes.map((quote) => ({ ...quote, minOrderShares: 5 })),
			})),
		});

		expect(plan.intents).toEqual([]);
		expect(plan.entries).toEqual([]);
		expect(plan.markets).toEqual([
			expect.objectContaining({
				marketKey: "event-condition-1",
				conditionIds: ["condition-1", "condition-2"],
				reason: "market_gate_leg_below_floor",
				blockingTokenId: "condition-1-no",
			}),
		]);
		expect(
			plan.diagnostics.every((row) => row.reason === "market_not_entered"),
		).toBe(true);
	});

	it("enters the smallest catch-up first and refuses a market whose catch-up does not fit cash (S11)", () => {
		const book = snapshot([
			twoSided(),
			condition({
				conditionId: "small",
				leftShares: 500,
				rightShares: 0,
				leftAverage: 0.5,
			}),
		]);
		// Big market needs 0.02 × 790 = $15.80; small needs 0.02 × 250 = $5.
		const plan = planPositionGapBook(
			input(
				book,
				{
					ratio: 0.02,
					confirmedBuyNotionalCashHeadroomUsdc: 10,
				},
				{ entered: false },
			),
		);

		expect(plan.markets).toEqual([
			expect.objectContaining({
				marketKey: "event-condition-1",
				reason: "market_gate_cash",
			}),
			expect.objectContaining({
				marketKey: "event-small",
				reason: "market_entered",
			}),
		]);
		expect(plan.intents.map((intent) => intent.tokenId)).toEqual(["small-yes"]);
		// $16 fits either market alone; smallest first enters the $5 market and
		// leaves $11, so the $15.80 market waits (largest first would enter it).
		const both = planPositionGapBook(
			input(
				book,
				{ ratio: 0.02, confirmedBuyNotionalCashHeadroomUsdc: 16 },
				{ entered: false },
			),
		);
		expect(both.entries.map((entry) => entry.marketKey)).toEqual([
			"event-small",
		]);
		expect(both.markets).toContainEqual(
			expect.objectContaining({
				marketKey: "event-condition-1",
				reason: "market_gate_cash",
			}),
		);
		expect(
			planPositionGapBook(
				input(
					book,
					{
						ratio: 0.02,
						confirmedBuyNotionalCashHeadroomUsdc: 100,
						confirmedAccountCapHeadroomUsdc: 4,
					},
					{ entered: false },
				),
			).entries,
		).toEqual([]);
	});

	it("waits for a fresh floor quote before entering (S10)", () => {
		const book = snapshot([twoSided()]);
		const base = input(book, { ratio: 0.02 }, { entered: false });
		const withQuoteAge = (ageMs: number) =>
			planPositionGapBook({
				...base,
				venues: base.venues.map((venue) => ({
					...venue,
					quotes: venue.quotes.map((quote) =>
						quote.tokenId === "condition-1-no"
							? { ...quote, observedAtMs: NOW - ageMs }
							: quote,
					),
				})),
			});
		const missingQuote = planPositionGapBook({
			...base,
			venues: base.venues.map((venue) => ({
				...venue,
				quotes: venue.quotes.filter(
					(quote) => quote.tokenId !== "condition-1-no",
				),
			})),
		});

		expect(withQuoteAge(10 * 60_000).entries).toHaveLength(1);
		for (const plan of [withQuoteAge(10 * 60_000 + 1), missingQuote]) {
			expect(plan.intents).toEqual([]);
			expect(plan.markets).toEqual([
				expect.objectContaining({
					reason: "market_gate_pending",
					blockingTokenId: "condition-1-no",
				}),
			]);
		}
	});

	it("refuses a sub-floor market with no venue quote as below the floor, not pending (B1)", () => {
		// Entry reads never fetch a quote for a market below the universal floor,
		// so the planner must name the refusal from the quote-free floor.
		const book = snapshot([
			twoSided({ rightShares: 200 }),
			condition({ conditionId: "quoted", leftShares: 1_000, rightShares: 0 }),
		]);
		const base = input(book, { ratio: 0.02 }, { entered: false });
		const plan = planPositionGapBook({
			...base,
			venues: base.venues.map((venue) =>
				venue.conditionId === "condition-1"
					? { ...venue, status: "unknown" as const, quotes: [] }
					: venue,
			),
		});

		// 0.02 × 200 = 4 shares < 2 × 5 shares (universal minimum).
		expect(plan.markets).toContainEqual(
			expect.objectContaining({
				marketKey: "event-condition-1",
				reason: "market_gate_leg_below_floor",
				blockingTokenId: "condition-1-no",
			}),
		);
		expect(
			plan.intents.filter((intent) => intent.conditionId === "condition-1"),
		).toEqual([]);
		expect(plan.entries.map((entry) => entry.marketKey)).toEqual([
			"event-quoted",
		]);
	});

	it("adds no entry and no BUY on an unchanged tick after the entry filled", () => {
		const book = snapshot([twoSided()]);
		const first = planPositionGapBook(
			input(book, { ratio: 0.02 }, { entered: false }),
		);
		const entry = first.entries[0];
		if (!entry) throw new Error("expected an entry");
		const filled = new Map(
			first.intents.map((intent) => [intent.tokenId, intent.shares]),
		);
		const next = planPositionGapBook({
			...input(book, { ratio: 0.02 }, { entered: false }),
			enteredMarkets: [{ marketKey: entry.marketKey, ratio: entry.ratio }],
			cohorts: entry.legs.map((leg) => ({
				cohortId: leg.cohortId,
				conditionId: leg.conditionId,
				tokenId: leg.tokenId,
				kind: "market_entry" as const,
				allowedMirrorShares: leg.allowedMirrorShares,
				acquiredMirrorShares: filled.get(leg.tokenId) ?? 0,
				availableNewBuyShares:
					leg.allowedMirrorShares - (filled.get(leg.tokenId) ?? 0),
				targetVwap: leg.benchmarkTargetVwap,
			})),
			holdings: entry.legs.map((leg) => ({
				conditionId: leg.conditionId,
				tokenId: leg.tokenId,
				shares: filled.get(leg.tokenId) ?? 0,
			})),
		});

		expect(first.intents).toHaveLength(2);
		expect(next.entries).toEqual([]);
		expect(next.intents).toEqual([]);
		expect(next.cancellations).toEqual([]);
		expect(next.markets).toEqual([
			expect.objectContaining({
				marketKey: entry.marketKey,
				reason: "market_followed",
			}),
		]);
	});

	it("never enters a market where the account already holds exposure (S14)", () => {
		const book = snapshot([twoSided()]);
		const base = input(book, { ratio: 0.02 }, { entered: false });
		const held = planPositionGapBook({
			...base,
			holdings: [
				{ conditionId: "condition-1", tokenId: "condition-1-no", shares: 3 },
			],
		});
		const unmanaged = planPositionGapBook({
			...base,
			unmanagedBuyExposure: [
				{
					conditionId: "condition-1",
					tokenId: "condition-1-yes",
					remainingShares: 1,
					source: "venue",
				},
			],
		});

		for (const plan of [held, unmanaged]) {
			expect(plan.intents).toEqual([]);
			expect(plan.entries).toEqual([]);
			expect(plan.markets).toEqual([
				expect.objectContaining({ reason: "market_gate_prior_holding" }),
			]);
		}
		expect(held.lockedOverweights).toEqual([
			expect.objectContaining({ tokenId: "condition-1-no", excessShares: 3 }),
		]);
	});

	it("refuses a condition without an event slug and still enters the rest (S15)", () => {
		const book = snapshot([
			condition({
				conditionId: "no-slug",
				eventSlug: null,
				leftShares: 1_000,
				rightShares: 0,
			}),
			twoSided(),
		]);
		const plan = planPositionGapBook(
			input(book, { ratio: 0.02 }, { entered: false }),
		);

		expect(plan.markets).toEqual([
			expect.objectContaining({
				marketKey: null,
				conditionIds: ["no-slug"],
				reason: "market_gate_unknown_event",
			}),
			expect.objectContaining({
				marketKey: "event-condition-1",
				reason: "market_entered",
			}),
		]);
		expect(
			plan.intents.every((intent) => intent.conditionId !== "no-slug"),
		).toBe(true);
	});

	it("keeps an entered market's pinned ratio when config and target wealth change", () => {
		const book = snapshot([
			twoSided(),
			condition({ conditionId: "fresh", leftShares: 1_000, rightShares: 0 }),
		]);
		const pinned = {
			...input(book, { ratio: 0.01 }),
			enteredMarkets: [{ marketKey: "event-condition-1", ratio: 0.01 }],
			cohorts: input(book, { ratio: 0.01 }).cohorts.filter(
				(cohort) => cohort.conditionId === "condition-1",
			),
		};
		const before = planPositionGapBook(pinned);
		const after = planPositionGapBook({
			...pinned,
			ratio: 0.02,
			targetCashPusdUsdc: 1_000_000,
		});
		const desired = (plan: typeof before, tokenId: string) =>
			plan.diagnostics.find((row) => row.tokenId === tokenId)?.desiredShares;

		expect(desired(before, "condition-1-yes")).toBeCloseTo(10, 10);
		expect(desired(after, "condition-1-yes")).toBeCloseTo(10, 10);
		expect(desired(after, "condition-1-no")).toBeCloseTo(6, 10);
		expect(after.markets).toContainEqual(
			expect.objectContaining({
				marketKey: "event-condition-1",
				reason: "market_followed",
				ratio: 0.01,
			}),
		);
		expect(after.entries).toEqual([
			expect.objectContaining({ marketKey: "event-fresh", ratio: 0.02 }),
		]);
	});

	it("names a late leg below the floor and never rounds it up (S6)", () => {
		const book = snapshot([twoSided()]);
		const base = input(book, { ratio: 0.01 });
		const plan = planPositionGapBook({
			...base,
			cohorts: [
				...base.cohorts.filter(
					(cohort) => cohort.tokenId === "condition-1-yes",
				),
				{
					cohortId: "follow:condition-1-no",
					conditionId: "condition-1",
					tokenId: "condition-1-no",
					kind: "forward",
					allowedMirrorShares: 1.5,
					acquiredMirrorShares: 0,
					availableNewBuyShares: 1.5,
					targetVwap: 0.4,
				},
			],
		});

		expect(
			plan.intents.find((intent) => intent.tokenId === "condition-1-no"),
		).toBeUndefined();
		expect(plan.diagnostics).toContainEqual(
			expect.objectContaining({
				tokenId: "condition-1-no",
				reason: "late_leg_below_floor",
				gapShares: 1.5,
			}),
		);
	});

	it("follows a later target buy on an entered leg at the pinned ratio (S4)", () => {
		const book = snapshot([twoSided({ leftShares: 1_500 })]);
		const base = input(snapshot([twoSided()]), { ratio: 0.02 });
		const plan = planPositionGapBook({
			...base,
			snapshot: book,
			holdings: [
				{ conditionId: "condition-1", tokenId: "condition-1-yes", shares: 20 },
				{ conditionId: "condition-1", tokenId: "condition-1-no", shares: 12 },
			],
			cohorts: [
				...base.cohorts.map((cohort) => ({
					...cohort,
					acquiredMirrorShares: cohort.allowedMirrorShares,
					availableNewBuyShares: 0,
				})),
				{
					cohortId: "follow:condition-1-yes",
					conditionId: "condition-1",
					tokenId: "condition-1-yes",
					kind: "forward",
					allowedMirrorShares: 10,
					acquiredMirrorShares: 0,
					availableNewBuyShares: 10,
					targetVwap: 0.6,
				},
			],
		});

		expect(plan.intents).toEqual([
			expect.objectContaining({
				tokenId: "condition-1-yes",
				cohortId: "follow:condition-1-yes",
				desiredShares: 10,
				gapShares: 10,
				limitPrice: 0.6,
			}),
		]);
	});

	it("returns byte-identical output for repeated identical input", () => {
		const book = snapshot([
			twoSided(),
			condition({ conditionId: "small", leftShares: 500, rightShares: 0 }),
			condition({
				conditionId: "no-slug",
				eventSlug: null,
				leftShares: 10,
				rightShares: 0,
			}),
		]);
		const value = input(book, { ratio: 0.02 }, { entered: false });
		const first = JSON.stringify(planPositionGapBook(value));

		expect(JSON.stringify(planPositionGapBook(structuredClone(value)))).toBe(
			first,
		);
		expect(JSON.stringify(planPositionGapBook(value))).toBe(first);
	});

	it("ranks entry venue reads smallest catch-up first and reads whole markets only", () => {
		const book = snapshot([
			twoSided(),
			condition({ conditionId: "small", leftShares: 500, rightShares: 0 }),
			condition({ conditionId: "held", leftShares: 5_000, rightShares: 0 }),
			condition({ conditionId: "tiny", leftShares: 10, rightShares: 0 }),
		]);
		const reads = selectEntryVenueReads({
			snapshot: book,
			ratio: 0.02,
			marketGateFloorMultiple: 2,
			enteredMarketKeys: new Set(),
			exposedConditionIds: new Set(["held"]),
			entryHeadroomUsdc: 100,
			maxTokens: 2,
		});
		const roomForAll = selectEntryVenueReads({
			snapshot: book,
			ratio: 0.02,
			marketGateFloorMultiple: 2,
			enteredMarketKeys: new Set(["event-condition-1"]),
			exposedConditionIds: new Set(),
			entryHeadroomUsdc: 100,
			maxTokens: 16,
		});

		// small ($5, 1 token) first; the two-token market no longer fits 2 tokens.
		expect([...reads]).toEqual(["small-yes"]);
		expect([...roomForAll].sort()).toEqual(["held-yes", "small-yes"]);
	});
});
