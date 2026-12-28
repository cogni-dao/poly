// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	type AssignmentMarketMark,
	computeSettledEventReturns,
	E_PROCESS_BET_FRACTIONS,
	evaluateSequentialEProcess,
	isSingleWinnerFinalMark,
} from "@/features/assignment-guards";
import type { AlgorithmExposureRow } from "@/features/trading";

function mulberry32(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s += 0x6d2b79f5;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function row(
	condId: string,
	tokenId: string | null,
	shares: number,
	usdc: number,
): AlgorithmExposureRow {
	return {
		market_id: `prediction-market:polymarket:${condId}`,
		token_id: tokenId,
		executed_shares: shares,
		executed_usdc: usdc,
	};
}

function mark(
	condId: string,
	outcomePrices: readonly number[],
	extra: Partial<AssignmentMarketMark> = {},
): AssignmentMarketMark {
	return {
		conditionId: condId,
		closed: true,
		tokens: outcomePrices.map((_, idx) => ({ tokenId: `${condId}-t${idx}` })),
		outcomePrices,
		...extra,
	};
}

describe("assignment-guards/e-process (task.1791071403)", () => {
	it("accepts strictly single-winner final marks (rejects [1, 1] and [0, 0])", () => {
		expect(isSingleWinnerFinalMark(mark("c1", [1, 0]))).toBe(true);
		expect(isSingleWinnerFinalMark(mark("c1", [0, 1]))).toBe(true);
		expect(isSingleWinnerFinalMark(mark("c1", [1, 1]))).toBe(false);
		expect(isSingleWinnerFinalMark(mark("c1", [0, 0]))).toBe(false);
		expect(isSingleWinnerFinalMark(mark("c1", [0.5, 0.5]))).toBe(false);
		expect(
			isSingleWinnerFinalMark(mark("c1", [1, 0], { closed: false })),
		).toBe(false);
		expect(E_PROCESS_BET_FRACTIONS).toEqual([0.1, 0.25, 0.5, 0.75, 0.9]);
	});

	it("uses predictable scaleUsd = max(cost, maxTokenShares) and rejects invalid/incomplete conditions & events", () => {
		const rows: AlgorithmExposureRow[] = [
			// Valid pre-merge hedged pair held to settlement: 10 YES @ 0.45 + 10 NO @ 0.45 = $9 cost, $10 payout, scale=10 -> +0.10
			row("c-hedged", "c-hedged-t0", 10, 4.5),
			row("c-hedged", "c-hedged-t1", 10, 4.5),
			// Duplicate rows for same (conditionId, tokenId) summed before maxTokenShares
			row("c-dup", "c-dup-t0", 4, 2),
			row("c-dup", "c-dup-t0", 6, 3),
			row("c-dup", "c-dup-t1", 8, 3.2),
			// Corrupt [1, 1] and void [0, 0] marks excluded (B1)
			row("c-multi", "c-multi-t0", 10, 5),
			row("c-multi", "c-multi-t1", 10, 5),
			row("c-void", "c-void-t0", 10, 5),
			// Null token_id or missing mark.tokens match excluded (m2)
			row("c-null-tok", null, 10, 5),
			row("c-unknown-tok", "other-tok", 10, 5),
			// Multi-condition event where one leg is still open -> whole event excluded (M2)
			row("c-ev-open-1", "c-ev-open-1-t0", 10, 5),
			row("c-ev-open-2", "c-ev-open-2-t0", 10, 5),
			// Multi-condition settled event aggregated into ONE observation (M2)
			row("c-ev-a", "c-ev-a-t0", 10, 6), // wins -> payout 10, max 10
			row("c-ev-b", "c-ev-b-t1", 10, 6), // loses -> payout 0, max 10
		];
		const marks: AssignmentMarketMark[] = [
			mark("c-hedged", [1, 0], { eventId: "ev-hedged" }),
			mark("c-dup", [0, 1], { eventSlug: "ev-dup-slug" }),
			mark("c-multi", [1, 1]),
			mark("c-void", [0, 0]),
			mark("c-null-tok", [1, 0]),
			mark("c-unknown-tok", [1, 0]),
			mark("c-ev-open-1", [1, 0], { eventId: "ev-open" }),
			mark("c-ev-open-2", [0.4, 0.6], { closed: false, eventId: "ev-open" }),
			mark("c-ev-a", [1, 0], { eventId: "EV-MULTI" }),
			mark("c-ev-b", [1, 0], { eventId: "ev-multi" }),
		];

		const res = computeSettledEventReturns(rows, marks);
		expect(res.map((r) => r.eventKey)).toEqual([
			"ev-dup-slug",
			"ev-hedged",
			"ev-multi",
		]);
		// c-hedged: (10 - 9) / max(9, 10) = 0.1
		expect(res[1]).toMatchObject({
			costUsd: 9,
			payoutUsd: 10,
			maxPayoutUsd: 10,
			scaleUsd: 10,
		});
		expect(res[1]?.normalizedReturn).toBeCloseTo(0.1, 12);
		// c-dup: token0=10, token1=8 (wins -> payout 8), cost=8.2, maxTokenShares=10 -> (8 - 8.2)/10 = -0.02
		expect(res[0]?.scaleUsd).toBe(10);
		expect(res[0]?.normalizedReturn).toBeCloseTo(-0.02, 12);
		// ev-multi: cost=12, payout=10, maxPayout=20 -> (10 - 12)/20 = -0.10
		expect(res[2]).toMatchObject({
			costUsd: 12,
			payoutUsd: 10,
			maxPayoutUsd: 20,
			scaleUsd: 20,
		});
		expect(res[2]?.normalizedReturn).toBeCloseTo(-0.1, 12);
	});

	it("is strictly invariant to input permutation and safe against overflow", () => {
		const rows: AlgorithmExposureRow[] = [];
		const marks: AssignmentMarketMark[] = [];
		for (let i = 0; i < 40; i++) {
			const id = `c-${String(i).padStart(3, "0")}`;
			const win = i % 3 === 0;
			rows.push(row(id, `${id}-t0`, 10, 5.5));
			marks.push(mark(id, win ? [1, 0] : [0, 1]));
		}
		const cfg = { alpha: 0.05, rMin: 0, minSettledMarkets: 5 };
		const forward = evaluateSequentialEProcess(
			computeSettledEventReturns(rows, marks),
			cfg,
		);
		const reversed = evaluateSequentialEProcess(
			computeSettledEventReturns([...rows].reverse(), [...marks].reverse()),
			cfg,
		);
		expect(reversed.eValue).toBeCloseTo(forward.eValue, 12);
		expect(reversed.triggered).toBe(forward.triggered);

		// Overflow safety: 200 severe losses stay finite JSON-safe and trigger.
		const extremeReturns = Array.from({ length: 200 }, (_, i) => ({
			eventKey: `e-${i}`,
			costUsd: 10,
			payoutUsd: 0,
			maxPayoutUsd: 10,
			scaleUsd: 10,
			normalizedReturn: -1,
		}));
		const extreme = evaluateSequentialEProcess(extremeReturns, cfg);
		expect(Number.isFinite(extreme.eValue)).toBe(true);
		expect(extreme.eValue).toBeGreaterThanOrEqual(20);
		expect(extreme.triggered).toBe(true);
	});

	it("controls anytime-valid Type-I error <= alpha under fair null and triggers reliably on negative edge", () => {
		const rng = mulberry32(20261228);
		const cfg = { alpha: 0.05, rMin: 0, minSettledMarkets: 1 };
		const trials = 300;
		let falseHalts = 0;
		for (let t = 0; t < trials; t++) {
			const seq = [];
			let halted = false;
			for (let n = 0; n < 60; n++) {
				// Fair binary bet at 0.50: Z in {-1, +1} with E[Z] = 0
				const z = rng() < 0.5 ? 1 : -1;
				seq.push({
					eventKey: `e-${n}`,
					costUsd: 10,
					payoutUsd: z > 0 ? 20 : 0,
					maxPayoutUsd: 20,
					scaleUsd: 20,
					normalizedReturn: z * 0.5,
				});
				if (evaluateSequentialEProcess(seq, cfg).triggered) {
					halted = true;
					break;
				}
			}
			if (halted) falseHalts += 1;
		}
		expect(falseHalts / trials).toBeLessThanOrEqual(0.05);

		// Persistent negative edge (-0.25 per settled event) triggers cleanly and respects minSettledMarkets.
		const losing = Array.from({ length: 60 }, (_, n) => ({
			eventKey: `l-${n}`,
			costUsd: 10,
			payoutUsd: 7.5,
			maxPayoutUsd: 10,
			scaleUsd: 10,
			normalizedReturn: -0.25,
		}));
		expect(
			evaluateSequentialEProcess(losing, {
				alpha: 0.05,
				rMin: 0,
				minSettledMarkets: 61,
			}).triggered,
		).toBe(false);
		const triggered = evaluateSequentialEProcess(losing, {
			alpha: 0.05,
			rMin: 0,
			minSettledMarkets: 10,
		});
		expect(triggered.triggered).toBe(true);
		expect(triggered.eValue).toBeGreaterThanOrEqual(20);
	});
});
