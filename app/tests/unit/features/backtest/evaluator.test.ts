// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `app/src/features/backtest/evaluator.ts` (`task.1791071269`):
 *   - Every refusal reason across development, paired paper, and live readings
 *   - Strict mode isolation (`development` vs `paper` vs `live`, `mixedModes`)
 *   - Missing per-condition rows never fall back to aggregate P&L
 *   - Unmatched condition IDs, duplicate condition IDs, mismatched settled flags
 *   - `challengerStillNegative === true` when improving over a losing reference
 *   - Determinism (byte-identical repeated evaluations) and Zod validation on bad thresholds
 */
import { describe, expect, it } from "vitest";
import {
	type ConditionNetRow,
	DEFAULT_LIVE_MIN_SETTLED_MARKETS,
	DEFAULT_PAPER_MIN_SETTLED_MARKETS,
	type DevelopmentReadingInput,
	DevelopmentReadingInputSchema,
	EvaluatorRefusalReasonSchema,
	evaluateDevelopmentReading,
	evaluateLiveReading,
	evaluatePairedPaperReading,
	type LiveReadingInput,
	LiveReadingInputSchema,
	type PairedPaperReadingInput,
	PairedPaperReadingInputSchema,
} from "@/features/backtest/evaluator";

const LINEAGE_REF = {
	algorithmVersionId: "sha256:aaa",
	configHash: "sha256:bbb",
	entryConfigHash: "sha256:ccc",
};
const LINEAGE_CHAL = {
	algorithmVersionId: "sha256:aaa",
	configHash: "sha256:ddd",
	entryConfigHash: "sha256:eee",
};

function devInput(
	over: Partial<DevelopmentReadingInput> = {},
): DevelopmentReadingInput {
	return {
		mode: "development",
		referenceManifestSha256: "m-1",
		challengerManifestSha256: "m-1",
		faults: 0,
		coverage: 0.95,
		bindingCount: 12,
		referenceNet: -10,
		challengerNet: -3,
		countermetrics: {
			pairCost: 0.97,
			unmatchedExposure: 4.5,
			settledNet: -3,
		},
		...over,
	};
}

function makePairs(
	count: number,
	refFn: (i: number) => number,
	chalFn: (i: number) => number,
): { ref: ConditionNetRow[]; chal: ConditionNetRow[] } {
	const ref: ConditionNetRow[] = [];
	const chal: ConditionNetRow[] = [];
	for (let i = 0; i < count; i += 1) {
		const id = `0x${i.toString(16).padStart(4, "0")}`;
		ref.push({ conditionId: id, netUsd: refFn(i), settled: true });
		chal.push({ conditionId: id, netUsd: chalFn(i), settled: true });
	}
	return { ref, chal };
}

function paperInput(
	over: Partial<PairedPaperReadingInput> = {},
): PairedPaperReadingInput {
	const { ref, chal } = makePairs(
		DEFAULT_PAPER_MIN_SETTLED_MARKETS,
		() => -1,
		(i) => (i % 2 === 0 ? -0.2 : -0.1),
	);
	return {
		mode: "paper",
		lineageComplete: true,
		referenceLineage: LINEAGE_REF,
		challengerLineage: LINEAGE_CHAL,
		lookbackTruncated: false,
		twinFidelityPassed: true,
		referenceConditions: ref,
		challengerConditions: chal,
		...over,
	};
}

function liveInput(over: Partial<LiveReadingInput> = {}): LiveReadingInput {
	return {
		mode: "live",
		mixedModes: false,
		lineageComplete: true,
		lookbackTruncated: false,
		settledMarkets: DEFAULT_LIVE_MIN_SETTLED_MARKETS,
		absoluteNet: 125.5,
		...over,
	};
}

describe("evaluator refusal union and defaults", () => {
	it("exposes all ten canonical refusal codes", () => {
		expect(EvaluatorRefusalReasonSchema.options).toEqual([
			"mode_mismatch",
			"missing_lineage",
			"lookback_truncated",
			"unmatched_opportunity_set",
			"missing_per_condition_rows",
			"fidelity_unproven",
			"replay_faults_present",
			"insufficient_coverage",
			"insufficient_settled_markets",
			"manifest_mismatch",
		]);
		expect(DEFAULT_PAPER_MIN_SETTLED_MARKETS).toBe(30);
		expect(DEFAULT_LIVE_MIN_SETTLED_MARKETS).toBe(100);
	});

	it("rejects zero, NaN, Infinity, and negative thresholds via Zod", () => {
		expect(
			DevelopmentReadingInputSchema.safeParse(devInput({ coverage: -0.1 }))
				.success,
		).toBe(false);
		expect(
			DevelopmentReadingInputSchema.safeParse(devInput({ coverage: 1.1 }))
				.success,
		).toBe(false);
		expect(
			DevelopmentReadingInputSchema.safeParse(
				devInput({ referenceNet: Number.NaN }),
			).success,
		).toBe(false);
		expect(
			DevelopmentReadingInputSchema.safeParse(
				devInput({ challengerNet: Number.POSITIVE_INFINITY }),
			).success,
		).toBe(false);
		expect(
			DevelopmentReadingInputSchema.safeParse(devInput({ minBindingCount: 0 }))
				.success,
		).toBe(false);
		expect(
			DevelopmentReadingInputSchema.safeParse(devInput({ minCoverage: 0 }))
				.success,
		).toBe(false);
		expect(
			PairedPaperReadingInputSchema.safeParse(
				paperInput({ minSettledMarkets: 0 }),
			).success,
		).toBe(false);
		expect(
			PairedPaperReadingInputSchema.safeParse(paperInput({ rMin: -0.01 }))
				.success,
		).toBe(false);
		expect(
			PairedPaperReadingInputSchema.safeParse(paperInput({ zThreshold: 0 }))
				.success,
		).toBe(false);
		expect(
			LiveReadingInputSchema.safeParse(liveInput({ minSettledMarkets: 0 }))
				.success,
		).toBe(false);
		expect(
			LiveReadingInputSchema.safeParse(liveInput({ settledMarkets: -1 }))
				.success,
		).toBe(false);
		expect(
			LiveReadingInputSchema.safeParse(liveInput({ absoluteNet: Number.NaN }))
				.success,
		).toBe(false);
	});
});

describe("evaluateDevelopmentReading", () => {
	it("returns advance_to_paper (never keep/promote) and flags challengerStillNegative", () => {
		const res = evaluateDevelopmentReading(devInput());
		expect(res.reading).toBe("development");
		expect(res.verdict).toBe("advance_to_paper");
		expect(res.refusalReasons).toEqual([]);
		expect(res.relativeDelta).toBe(7);
		expect(res.absoluteReferenceNet).toBe(-10);
		expect(res.absoluteChallengerNet).toBe(-3);
		expect(res.challengerStillNegative).toBe(true);
		expect(res.note).toMatch(/negative/i);
	});

	it("returns reject when delta does not improve or binding count is below floor", () => {
		expect(
			evaluateDevelopmentReading(devInput({ challengerNet: -10 })).verdict,
		).toBe("reject");
		expect(
			evaluateDevelopmentReading(devInput({ bindingCount: 0 })).verdict,
		).toBe("reject");
	});

	it("refuses wrong mode, manifest mismatch, replay faults, and zero/low coverage", () => {
		for (const mode of ["paper", "live"] as const) {
			const res = evaluateDevelopmentReading(devInput({ mode }));
			expect(res.verdict).toBe("unavailable");
			expect(res.refusalReasons).toContain("mode_mismatch");
			expect(res.relativeDelta).toBeNull();
		}
		expect(
			evaluateDevelopmentReading(devInput({ challengerManifestSha256: "m-2" }))
				.refusalReasons,
		).toEqual(["manifest_mismatch"]);
		expect(
			evaluateDevelopmentReading(devInput({ faults: 2 })).refusalReasons,
		).toEqual(["replay_faults_present"]);
		expect(
			evaluateDevelopmentReading(devInput({ coverage: 0 })).refusalReasons,
		).toEqual(["insufficient_coverage"]);
		expect(
			evaluateDevelopmentReading(devInput({ coverage: 0.5, minCoverage: 0.8 }))
				.refusalReasons,
		).toEqual(["insufficient_coverage"]);
	});
});

describe("evaluatePairedPaperReading", () => {
	it("returns keep on strong paired improvement while keeping challengerStillNegative explicit", () => {
		const res = evaluatePairedPaperReading(paperInput());
		expect(res.reading).toBe("paper");
		expect(res.verdict).toBe("keep");
		expect(res.refusalReasons).toEqual([]);
		expect(res.settledMarkets).toBe(30);
		expect(res.absoluteReferenceNet).toBe(-30);
		expect(res.absoluteChallengerNet).toBe(-4.5);
		expect(res.relativeDelta).toBe(25.5);
		expect(res.challengerStillNegative).toBe(true);
		expect(res.meanDeltaPerCondition).toBe(0.85);
		expect(res.meanDeltaWithoutTop3).toBeGreaterThan(0);
	});

	it("returns drop when challenger loses to reference and fails power bound", () => {
		const { ref, chal } = makePairs(
			30,
			() => 0.5,
			(i) => (i % 2 === 0 ? -0.5 : -0.4),
		);
		const res = evaluatePairedPaperReading(
			paperInput({
				referenceConditions: ref,
				challengerConditions: chal,
				rMin: 0.05,
			}),
		);
		expect(res.verdict).toBe("drop");
		expect(res.challengerStillNegative).toBe(true);
	});

	it("returns inconclusive when delta is positive but fails significance", () => {
		const { ref, chal } = makePairs(
			30,
			() => 0,
			(i) => (i % 2 === 0 ? 1.0 : -0.95),
		);
		const res = evaluatePairedPaperReading(
			paperInput({ referenceConditions: ref, challengerConditions: chal }),
		);
		expect(res.verdict).toBe("inconclusive");
	});

	it("never substitutes aggregate P&L for missing per-condition rows", () => {
		const res = evaluatePairedPaperReading(
			paperInput({
				referenceConditions: [],
				challengerConditions: [],
				aggregateReferenceNetUsd: -10,
				aggregateChallengerNetUsd: 20,
			}),
		);
		expect(res.verdict).toBe("unavailable");
		expect(res.refusalReasons).toEqual(["missing_per_condition_rows"]);
		expect(res.relativeDelta).toBeNull();
		expect(res.absoluteChallengerNet).toBeNull();
	});

	it("refuses mode_mismatch, missing_lineage, lookback_truncated, fidelity_unproven, unmatched_opportunity_set, and insufficient_settled_markets", () => {
		expect(
			evaluatePairedPaperReading(paperInput({ mode: "development" }))
				.refusalReasons,
		).toEqual(["mode_mismatch"]);
		expect(
			evaluatePairedPaperReading(paperInput({ mode: "live" })).refusalReasons,
		).toEqual(["mode_mismatch"]);
		expect(
			evaluatePairedPaperReading(
				paperInput({
					lineageComplete: false,
					challengerLineage: { ...LINEAGE_CHAL, entryConfigHash: null },
				}),
			).refusalReasons,
		).toEqual(["missing_lineage"]);
		expect(
			evaluatePairedPaperReading(paperInput({ lookbackTruncated: true }))
				.refusalReasons,
		).toEqual(["lookback_truncated"]);
		expect(
			evaluatePairedPaperReading(paperInput({ twinFidelityPassed: false }))
				.refusalReasons,
		).toEqual(["fidelity_unproven"]);

		const base = makePairs(
			30,
			() => 0,
			() => 1,
		);
		// Different condition ID set
		expect(
			evaluatePairedPaperReading(
				paperInput({
					referenceConditions: base.ref,
					challengerConditions: [
						...base.chal.slice(0, 29),
						{ conditionId: "0xffff", netUsd: 1, settled: true },
					],
				}),
			).refusalReasons,
		).toEqual(["unmatched_opportunity_set"]);
		const firstRef = base.ref[0];
		const firstChal = base.chal[0];
		if (!firstRef || !firstChal) throw new Error("expected fixture rows");
		// Duplicate condition ID
		expect(
			evaluatePairedPaperReading(
				paperInput({
					referenceConditions: [firstRef, firstRef],
					challengerConditions: base.chal.slice(0, 2),
				}),
			).refusalReasons,
		).toEqual(["unmatched_opportunity_set"]);
		// Mismatched settled flag
		expect(
			evaluatePairedPaperReading(
				paperInput({
					referenceConditions: base.ref,
					challengerConditions: [
						{ ...firstChal, settled: false },
						...base.chal.slice(1),
					],
				}),
			).refusalReasons,
		).toEqual(["unmatched_opportunity_set"]);

		const small = makePairs(
			29,
			() => 0,
			() => 1,
		);
		expect(
			evaluatePairedPaperReading(
				paperInput({
					referenceConditions: small.ref,
					challengerConditions: small.chal,
				}),
			).refusalReasons,
		).toEqual(["insufficient_settled_markets"]);
	});
});

describe("evaluateLiveReading", () => {
	it("returns qualified for positive live net at >= 100 settled markets, negative otherwise", () => {
		const q = evaluateLiveReading(liveInput());
		expect(q.reading).toBe("live");
		expect(q.verdict).toBe("qualified");
		expect(q.refusalReasons).toEqual([]);
		expect(q.absoluteNet).toBe(125.5);
		expect(q.netPerMarket).toBe(1.255);

		const neg = evaluateLiveReading(liveInput({ absoluteNet: -0.01 }));
		expect(neg.verdict).toBe("negative");
		expect(neg.netPerMarket).toBe(-0.0001);
	});

	it("strictly refuses paper, development, mixedModes, missing_lineage, lookback_truncated, and < 100 settled markets", () => {
		for (const mode of ["paper", "development"] as const) {
			const res = evaluateLiveReading(liveInput({ mode }));
			expect(res.verdict).toBe("unavailable");
			expect(res.refusalReasons).toEqual(["mode_mismatch"]);
			expect(res.absoluteNet).toBeNull();
			expect(res.netPerMarket).toBeNull();
		}
		expect(
			evaluateLiveReading(liveInput({ mixedModes: true })).refusalReasons,
		).toEqual(["mode_mismatch"]);
		expect(
			evaluateLiveReading(liveInput({ lineageComplete: false })).refusalReasons,
		).toEqual(["missing_lineage"]);
		expect(
			evaluateLiveReading(liveInput({ lookbackTruncated: true }))
				.refusalReasons,
		).toEqual(["lookback_truncated"]);
		expect(
			evaluateLiveReading(liveInput({ settledMarkets: 99 })).refusalReasons,
		).toEqual(["insufficient_settled_markets"]);
	});
});

describe("determinism", () => {
	it("produces byte-identical outputs across repeated runs and reordered condition rows", () => {
		const d1 = evaluateDevelopmentReading(devInput());
		const d2 = evaluateDevelopmentReading(devInput());
		expect(JSON.stringify(d1)).toBe(JSON.stringify(d2));

		const base = paperInput();
		const p1 = evaluatePairedPaperReading(base);
		const p2 = evaluatePairedPaperReading({
			...base,
			referenceConditions: [...base.referenceConditions].reverse(),
			challengerConditions: [...base.challengerConditions].reverse(),
		});
		expect(JSON.stringify(p1)).toBe(JSON.stringify(p2));

		const l1 = evaluateLiveReading(liveInput());
		const l2 = evaluateLiveReading(liveInput());
		expect(JSON.stringify(l1)).toBe(JSON.stringify(l2));
	});
});
