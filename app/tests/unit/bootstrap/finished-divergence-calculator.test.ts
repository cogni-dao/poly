// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.finished-divergence@1` (story.5027): the shared return formula, the
 * summary (weighted |Δ|, coverage, validity floor) and the thin calculator.
 * The reader is mocked; its SQL is exercised on candidate and production.
 */
import type { CalculatorContext } from "@cogni-dao/metrics";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FinishedDivergencePair } from "@/features/wallet-analysis/server/finished-position-divergence";

const read = vi.fn();
vi.mock(
	"@/features/wallet-analysis/server/finished-position-divergence",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@/features/wallet-analysis/server/finished-position-divergence")
		>()),
		readFinishedPositionDivergence: (...args: unknown[]) => read(...args),
	}),
);

const {
	summarizeFinishedDivergence,
	terminalReturnPct,
	MIN_COMPARABLE_PAIRS,
} = await import(
	"@/features/wallet-analysis/server/finished-position-divergence"
);
const { createFinishedDivergenceCalculator } = await import(
	"@/bootstrap/capabilities/finished-divergence-calculator"
);

const WALLET = "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296";
const ctx: CalculatorContext = {
	window: { start: "2026-11-25T00:00:00.000Z", end: "2026-12-02T00:00:00.000Z" },
	signal: new AbortController().signal,
	budget: {
		timeoutMs: 10_000,
		maxSourceCalls: 3,
		maxRows: 5_000,
		maxResponseBytes: 1,
	},
	read: (source) => source(new AbortController().signal, ctx.budget),
};

function pair(
	gap: number | null,
	ourBuy = 10,
	omitReason: FinishedDivergencePair["omitReason"] = null,
): FinishedDivergencePair {
	return {
		conditionId: "0xc",
		tokenId: "1",
		targetWallet: "0xt",
		resolvedAt: "2026-11-30T00:00:00.000Z",
		payout: 1,
		ourBuyUsdc: ourBuy,
		ourReturnPct: 0,
		targetBuyUsdc: 100,
		targetReturnPct: gap,
		signedGapPp: gap,
		omitReason,
	};
}

describe("terminalReturnPct", () => {
	it("values held shares at the payout: a winner bought at 0.40 returns +150%", () => {
		expect(
			terminalReturnPct(
				{ buyUsdc: 4, sellUsdc: 0, buyShares: 10, sellShares: 0 },
				1,
			),
		).toBeCloseTo(150);
	});
	it("a held loser is -100%; a fully sold position is sell - buy", () => {
		expect(
			terminalReturnPct({ buyUsdc: 4, sellUsdc: 0, buyShares: 10, sellShares: 0 }, 0),
		).toBeCloseTo(-100);
		expect(
			terminalReturnPct({ buyUsdc: 4, sellUsdc: 5, buyShares: 10, sellShares: 10 }, 0),
		).toBeCloseTo(25);
	});
	it("is unknown without a buy or when more shares were sold than bought", () => {
		expect(
			terminalReturnPct({ buyUsdc: 0, sellUsdc: 1, buyShares: 0, sellShares: 1 }, 1),
		).toBeNull();
		expect(
			terminalReturnPct({ buyUsdc: 4, sellUsdc: 6, buyShares: 10, sellShares: 12 }, 1),
		).toBeNull();
	});
});

describe("summarizeFinishedDivergence", () => {
	it("weights |gap| by our buy USDC, takes abs before averaging, keeps E = C + D", () => {
		const pairs = [
			...Array.from({ length: MIN_COMPARABLE_PAIRS - 1 }, (_, i) => ({
				...pair(-2, 1),
				tokenId: String(i + 100),
			})),
			pair(40, 100),
			pair(null, 0, "not_mirrored"),
		];
		const s = summarizeFinishedDivergence(pairs);
		expect(s.eligibleCount).toBe(MIN_COMPARABLE_PAIRS + 1);
		expect(s.comparableCount + s.omittedCount).toBe(s.eligibleCount);
		expect(s.omitted.not_mirrored).toBe(1);
		const w = MIN_COMPARABLE_PAIRS - 1 + 100;
		expect(s.weightedMeanAbsGapPp).toBeCloseTo(((MIN_COMPARABLE_PAIRS - 1) * 2 + 4000) / w, 3);
		expect(s.unweightedMeanAbsGapPp).toBeCloseTo(
			((MIN_COMPARABLE_PAIRS - 1) * 2 + 40) / MIN_COMPARABLE_PAIRS,
			3,
		);
		expect(s.overThreshold).toHaveLength(1);
		expect(s.withinThresholdRatio).toBeCloseTo((MIN_COMPARABLE_PAIRS - 1) / MIN_COMPARABLE_PAIRS);
	});
	it("splits our weight when two targets share one of our tokens", () => {
		const shared = (gap: number, target: string): FinishedDivergencePair => ({
			...pair(gap, 100),
			conditionId: "0xshared",
			targetWallet: target,
		});
		const filler = Array.from({ length: MIN_COMPARABLE_PAIRS - 2 }, (_, i) => ({
			...pair(0, 1),
			tokenId: String(i + 10),
		}));
		const s = summarizeFinishedDivergence([shared(10, "0xa"), shared(30, "0xb"), ...filler]);
		// 100 USDC split 50/50 across the two targets, plus 18 × 1 USDC at 0pp.
		expect(s.comparableExposureUsdc).toBeCloseTo(100 + (MIN_COMPARABLE_PAIRS - 2));
		expect(s.weightedMeanAbsGapPp).toBeCloseTo((50 * 10 + 50 * 30) / (100 + MIN_COMPARABLE_PAIRS - 2), 3);
	});
	it("is unavailable below the validity floor, never a number", () => {
		const s = summarizeFinishedDivergence([pair(1), pair(2)]);
		expect(s.weightedMeanAbsGapPp).toBeNull();
		expect(s.withinThresholdRatio).toBeNull();
		expect(s.coverageRatio).toBe(1);
	});
});

describe("poly.finished-divergence@1", () => {
	const calc = createFinishedDivergenceCalculator({ db: () => ({}) as never });
	beforeEach(() => read.mockReset());

	it("publishes the weighted mean with count-only evidence", async () => {
		read.mockResolvedValue(Array.from({ length: MIN_COMPARABLE_PAIRS }, () => pair(5)));
		const sample = await calc.compute(
			{ wallet: WALLET, days: 7, output: "weighted_mean_abs_gap_pp" },
			ctx,
		);
		expect(sample).toMatchObject({ value: 5, unit: "pp", complete: true });
		expect(sample.evidenceRefs.join(" ")).not.toContain("0xt");
		expect(read.mock.calls[0]?.[1]).toMatchObject({ walletAddress: WALLET });
	});
	it("maps too few pairs to insufficient_history", async () => {
		read.mockResolvedValueOnce([pair(5)]);
		expect(
			await calc.compute({ wallet: WALLET, days: 7, output: "weighted_mean_abs_gap_pp" }, ctx),
		).toMatchObject({ complete: false, reason: "insufficient_history" });
	});
	it("maps reader bounds to invalid source and rethrows other failures", async () => {
		read.mockImplementationOnce(async () => {
			throw new Error("divergence_wallet_not_observed");
		});
		expect(
			await calc.compute({ wallet: WALLET, days: 7, output: "comparable_count" }, ctx),
		).toMatchObject({ complete: false, reason: "incomplete_or_invalid_source", unit: "positions" });
		read.mockImplementationOnce(async () => {
			throw new Error("connection reset");
		});
		await expect(
			calc.compute({ wallet: WALLET, days: 7, output: "comparable_count" }, ctx),
		).rejects.toThrow("connection reset");
	});
	it("refuses any wallet that is not the declared flagship, before reading", async () => {
		const other = "0x0000000000000000000000000000000000000001";
		expect(
			await calc.compute({ wallet: other, days: 7, output: "comparable_count" }, ctx),
		).toMatchObject({ complete: false, reason: "metric_authority_unavailable" });
		expect(read).not.toHaveBeenCalled();
	});
	it("declares unit and display per output", () => {
		expect(calc.unitFor?.({ wallet: WALLET, days: 7, output: "within_10pp_ratio" })).toBe("ratio");
		expect(calc.displayFor?.({ wallet: WALLET, days: 7, output: "comparable_count" })).toBe("volume");
		expect(() => calc.paramsSchema.parse({ wallet: WALLET, days: 31, output: "comparable_count" })).toThrow();
	});
});
