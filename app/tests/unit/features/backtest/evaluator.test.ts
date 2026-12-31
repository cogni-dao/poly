// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `app/src/features/backtest/evaluator.ts` (`task.1791071269`):
 *   - Every refusal reason across development, paired paper, and live readings
 *   - Strict mode isolation (`development` vs `paper` vs `live`, `mixedModes`)
 *   - Event-level grouping, case-insensitive ID normalization, and Gate 3 fill floor
 *   - Bonferroni multiple-testing `Φ⁻¹(1 - 0.05 / N)`, explicit `rMin`, time-half splits,
 *     and top-3 concentration check
 *   - Refused development readings null out all untrusted P&L and countermetrics
 *   - Live significance (`canary` z=2 vs `level3` z=3), `rMin` boundary, determinism,
 *     strictObject rejection, SHA-256 manifest validation, and `-0` normalization
 */
import { describe, expect, it } from "vitest";
import {
	bonferroniZ,
	type ConditionNetRow,
	DEFAULT_LIVE_CANARY_Z,
	DEFAULT_LIVE_LEVEL3_Z,
	DEFAULT_LIVE_MIN_SETTLED_MARKETS,
	DEFAULT_PAPER_MIN_FILLS,
	DEFAULT_PAPER_MIN_SETTLED_EVENTS,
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

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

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
		referenceManifestSha256: SHA_A,
		challengerManifestSha256: SHA_A,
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
	opts: {
		eventKeyFn?: (i: number) => string;
		settledAtMsFn?: (i: number) => number;
		fillsFn?: (i: number) => number;
		settledFn?: (i: number) => boolean;
	} = {},
): { ref: ConditionNetRow[]; chal: ConditionNetRow[] } {
	const ref: ConditionNetRow[] = [];
	const chal: ConditionNetRow[] = [];
	for (let i = 0; i < count; i += 1) {
		const id = `0x${i.toString(16).padStart(4, "0")}`;
		const eventKey = opts.eventKeyFn
			? opts.eventKeyFn(i)
			: `event-${i.toString().padStart(4, "0")}`;
		const settled = opts.settledFn ? opts.settledFn(i) : true;
		const settledAtMs = opts.settledAtMsFn ? opts.settledAtMsFn(i) : undefined;
		const fills = opts.fillsFn ? opts.fillsFn(i) : undefined;
		ref.push({
			conditionId: id,
			eventKey,
			netUsd: refFn(i),
			settled,
			...(settledAtMs !== undefined ? { settledAtMs } : {}),
			...(fills !== undefined ? { fills } : {}),
		});
		chal.push({
			conditionId: id,
			eventKey,
			netUsd: chalFn(i),
			settled,
			...(settledAtMs !== undefined ? { settledAtMs } : {}),
			...(fills !== undefined ? { fills } : {}),
		});
	}
	return { ref, chal };
}

function paperInput(
	over: Partial<PairedPaperReadingInput> = {},
): PairedPaperReadingInput {
	const { ref, chal } = makePairs(
		DEFAULT_PAPER_MIN_SETTLED_EVENTS,
		() => -1,
		(i) => (i % 2 === 0 ? -0.2 : -0.1),
		{ settledAtMsFn: (i) => 1_700_000_000_000 + i * 60_000 },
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
		rMin: 0.05,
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
		rMin: 0.5,
		eventSummary: {
			meanEventDelta: 1.255,
			seEventDelta: 0.3,
			eventCount: DEFAULT_LIVE_MIN_SETTLED_MARKETS,
		},
		...over,
	};
}

describe("evaluator refusal union, defaults, and bonferroniZ", () => {
	it("exposes all ten canonical refusal codes and canon floors", () => {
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
		expect(DEFAULT_PAPER_MIN_SETTLED_EVENTS).toBe(50);
		expect(DEFAULT_PAPER_MIN_FILLS).toBe(150);
		expect(DEFAULT_LIVE_MIN_SETTLED_MARKETS).toBe(100);
		expect(DEFAULT_LIVE_CANARY_Z).toBe(2);
		expect(DEFAULT_LIVE_LEVEL3_Z).toBe(3);
	});

	it("matches quant-proof-checklist Bonferroni inverse normal anchors", () => {
		expect(bonferroniZ(1)).toBeCloseTo(1.644854, 5);
		expect(bonferroniZ(10)).toBeCloseTo(2.575829, 5);
		expect(bonferroniZ(20)).toBeCloseTo(2.807034, 5);
		expect(bonferroniZ(1000)).toBeCloseTo(3.890592, 5);
		expect(() => bonferroniZ(0)).toThrow(RangeError);
		expect(() => bonferroniZ(1.5)).toThrow(RangeError);
	});

	it("rejects bad thresholds, missing rMin, invalid SHA-256 manifests, and extra keys", () => {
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
			DevelopmentReadingInputSchema.safeParse(
				devInput({ referenceManifestSha256: "m-1" }),
			).success,
		).toBe(false);
		expect(
			DevelopmentReadingInputSchema.safeParse(
				devInput({ challengerManifestSha256: "A".repeat(64) }),
			).success,
		).toBe(false);
		expect(
			DevelopmentReadingInputSchema.safeParse({
				...devInput(),
				extraKey: true,
			}).success,
		).toBe(false);
		expect(
			DevelopmentReadingInputSchema.safeParse(devInput({ minBindingCount: 0 }))
				.success,
		).toBe(false);
		expect(
			DevelopmentReadingInputSchema.safeParse(devInput({ minCoverage: 0 }))
				.success,
		).toBe(false);

		const { rMin: _omittedPaperRMin, ...paperNoRMin } = paperInput();
		expect(PairedPaperReadingInputSchema.safeParse(paperNoRMin).success).toBe(
			false,
		);
		expect(
			PairedPaperReadingInputSchema.safeParse(
				paperInput({ minSettledEvents: 0 }),
			).success,
		).toBe(false);
		expect(
			PairedPaperReadingInputSchema.safeParse(paperInput({ rMin: -0.01 }))
				.success,
		).toBe(false);
		expect(
			PairedPaperReadingInputSchema.safeParse(paperInput({ rMin: Number.NaN }))
				.success,
		).toBe(false);
		expect(
			PairedPaperReadingInputSchema.safeParse(
				paperInput({ zThreshold: Number.POSITIVE_INFINITY }),
			).success,
		).toBe(false);
		expect(
			PairedPaperReadingInputSchema.safeParse(paperInput({ zThreshold: 0 }))
				.success,
		).toBe(false);
		expect(
			PairedPaperReadingInputSchema.safeParse(paperInput({ trialCount: 0 }))
				.success,
		).toBe(false);
		expect(
			PairedPaperReadingInputSchema.safeParse({
				...paperInput(),
				extraKey: 1,
			}).success,
		).toBe(false);

		const { rMin: _omittedLiveRMin, ...liveNoRMin } = liveInput();
		expect(LiveReadingInputSchema.safeParse(liveNoRMin).success).toBe(false);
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
		expect(
			LiveReadingInputSchema.safeParse(
				liveInput({
					eventNets: [1, 2],
					eventSummary: { meanEventDelta: 1, seEventDelta: 0.1, eventCount: 2 },
				}),
			).success,
		).toBe(false);
		expect(
			LiveReadingInputSchema.safeParse({ ...liveInput(), extraKey: 1 }).success,
		).toBe(false);
	});
});

describe("evaluateDevelopmentReading", () => {
	it("returns advance_to_paper (never keep/promote), flags challengerStillNegative, and normalizes -0", () => {
		const res = evaluateDevelopmentReading(devInput());
		expect(res.reading).toBe("development");
		expect(res.verdict).toBe("advance_to_paper");
		expect(res.refusalReasons).toEqual([]);
		expect(res.relativeDelta).toBe(7);
		expect(res.absoluteReferenceNet).toBe(-10);
		expect(res.absoluteChallengerNet).toBe(-3);
		expect(res.challengerStillNegative).toBe(true);
		expect(res.note).toMatch(/negative/i);

		const roundedZero = evaluateDevelopmentReading(
			devInput({
				challengerNet: -1e-9,
				countermetrics: {
					pairCost: 0.98,
					unmatchedExposure: -0,
					settledNet: -1e-9,
				},
			}),
		);
		expect(Object.is(roundedZero.absoluteChallengerNet, 0)).toBe(true);
		expect(roundedZero.challengerStillNegative).toBe(false);
		expect(Object.is(roundedZero.countermetrics?.unmatchedExposure, 0)).toBe(
			true,
		);
		expect(Object.is(roundedZero.countermetrics?.settledNet, 0)).toBe(true);
	});

	it("returns reject when delta does not improve or binding count is below floor", () => {
		expect(
			evaluateDevelopmentReading(devInput({ challengerNet: -10 })).verdict,
		).toBe("reject");
		expect(
			evaluateDevelopmentReading(devInput({ bindingCount: 0 })).verdict,
		).toBe("reject");
	});

	it("nulls all untrusted P&L and countermetrics on any refusal and sorts simultaneous refusals", () => {
		for (const mode of ["paper", "live"] as const) {
			const res = evaluateDevelopmentReading(devInput({ mode }));
			expect(res.verdict).toBe("unavailable");
			expect(res.refusalReasons).toEqual(["mode_mismatch"]);
			expect(res.relativeDelta).toBeNull();
			expect(res.absoluteReferenceNet).toBeNull();
			expect(res.absoluteChallengerNet).toBeNull();
			expect(res.challengerStillNegative).toBeNull();
			expect(res.countermetrics).toBeNull();
		}
		const multi = evaluateDevelopmentReading(
			devInput({
				mode: "paper",
				challengerManifestSha256: SHA_B,
				faults: 2,
				coverage: 0,
			}),
		);
		expect(multi.refusalReasons).toEqual([
			"insufficient_coverage",
			"manifest_mismatch",
			"mode_mismatch",
			"replay_faults_present",
		]);
		expect(multi.absoluteReferenceNet).toBeNull();
		expect(multi.absoluteChallengerNet).toBeNull();
		expect(multi.challengerStillNegative).toBeNull();
		expect(multi.countermetrics).toBeNull();
		expect(
			evaluateDevelopmentReading(devInput({ coverage: 0.5, minCoverage: 0.8 }))
				.refusalReasons,
		).toEqual(["insufficient_coverage"]);
	});
});

describe("evaluatePairedPaperReading", () => {
	it("returns keep at >= 50 paired events while keeping challengerStillNegative explicit", () => {
		const res = evaluatePairedPaperReading(paperInput());
		expect(res.reading).toBe("paper");
		expect(res.verdict).toBe("keep");
		expect(res.refusalReasons).toEqual([]);
		expect(res.pairedEvents).toBe(50);
		expect(res.settledMarkets).toBe(50);
		expect(res.absoluteReferenceNet).toBe(-50);
		expect(res.absoluteChallengerNet).toBe(-7.5);
		expect(res.relativeDelta).toBe(42.5);
		expect(res.challengerStillNegative).toBe(true);
		expect(res.meanDeltaPerEvent).toBe(0.85);
		expect(res.meanDeltaWithoutTop3).toBeGreaterThan(0);
		expect(res.firstHalfMeanDelta).toBeGreaterThan(0);
		expect(res.secondHalfMeanDelta).toBeGreaterThan(0);
		expect(res.timeHalfOrder).toBe("settled_at_ms");
		expect(res.effectiveZThreshold).toBeCloseTo(1.644854, 5);
	});

	it("groups correlated conditions by eventKey so 60 markets in 30 events cannot emit keep", () => {
		const { ref, chal } = makePairs(
			60,
			() => 0,
			() => 1,
			{ eventKeyFn: (i) => `event-${Math.floor(i / 2)}` },
		);
		const refusedDefault = evaluatePairedPaperReading(
			paperInput({ referenceConditions: ref, challengerConditions: chal }),
		);
		expect(refusedDefault.verdict).toBe("unavailable");
		expect(refusedDefault.refusalReasons).toEqual([
			"insufficient_settled_markets",
		]);
		expect(refusedDefault.pairedEvents).toBe(30);
		expect(refusedDefault.settledMarkets).toBe(60);

		const lowerFloor = evaluatePairedPaperReading(
			paperInput({
				referenceConditions: ref,
				challengerConditions: chal,
				minSettledEvents: 30,
			}),
		);
		expect(lowerFloor.verdict).toBe("inconclusive");
		expect(lowerFloor.pairedEvents).toBe(30);
		expect(lowerFloor.note).toMatch(/KEEP requires >= 50/);
	});

	it("enforces Gate 3 arm fill floor when fills are provided or minFills is set", () => {
		const lowFills = makePairs(
			50,
			() => 0,
			(i) => (i % 2 === 0 ? 1 : 0.8),
			{ fillsFn: () => 2 }, // 100 total < 150
		);
		const resLow = evaluatePairedPaperReading(
			paperInput({
				referenceConditions: lowFills.ref,
				challengerConditions: lowFills.chal,
			}),
		);
		expect(resLow.verdict).toBe("unavailable");
		expect(resLow.refusalReasons).toEqual(["insufficient_settled_markets"]);
		expect(resLow.challengerFills).toBe(100);
		expect(resLow.note).toContain("minFills=150");

		const enoughFills = makePairs(
			50,
			() => 0,
			(i) => (i % 2 === 0 ? 1 : 0.8),
			{ fillsFn: () => 3 }, // 150 total
		);
		const resOk = evaluatePairedPaperReading(
			paperInput({
				referenceConditions: enoughFills.ref,
				challengerConditions: enoughFills.chal,
			}),
		);
		expect(resOk.verdict).toBe("keep");
		expect(resOk.challengerFills).toBe(150);

		const missingFills = evaluatePairedPaperReading(
			paperInput({ minFills: 10 }),
		);
		expect(missingFills.verdict).toBe("unavailable");
		expect(missingFills.refusalReasons).toEqual([
			"insufficient_settled_markets",
		]);
		expect(missingFills.challengerFills).toBeNull();
	});

	it("returns drop when challenger loses to reference and fails power bound (even at 30 events)", () => {
		const { ref, chal } = makePairs(
			30,
			() => 0.5,
			(i) => (i % 2 === 0 ? -0.5 : -0.4),
		);
		const res = evaluatePairedPaperReading(
			paperInput({
				referenceConditions: ref,
				challengerConditions: chal,
				minSettledEvents: 30,
				rMin: 0.05,
			}),
		);
		expect(res.verdict).toBe("drop");
		expect(res.challengerStillNegative).toBe(true);
	});

	it("blocks keep when Bonferroni trialCount raises z threshold above tStat", () => {
		const { ref, chal } = makePairs(
			50,
			() => 0,
			(i) => (i % 2 === 0 ? 0.5 : -0.25),
		);
		const n1 = evaluatePairedPaperReading(
			paperInput({
				referenceConditions: ref,
				challengerConditions: chal,
				trialCount: 1,
			}),
		);
		expect(n1.tStat).not.toBeNull();
		expect(n1.verdict).toBe("keep");

		const n20 = evaluatePairedPaperReading(
			paperInput({
				referenceConditions: ref,
				challengerConditions: chal,
				trialCount: 20,
			}),
		);
		expect(n20.effectiveZThreshold).toBeCloseTo(2.807034, 5);
		expect(n20.verdict).toBe("inconclusive");
	});

	it("blocks keep when meanDeltaWithoutTop3 <= 0", () => {
		const { ref, chal } = makePairs(
			50,
			() => 0,
			(i) => (i === 5 || i === 25 || i === 45 ? 100 : -0.01),
		);
		const res = evaluatePairedPaperReading(
			paperInput({ referenceConditions: ref, challengerConditions: chal }),
		);
		expect(res.meanDeltaPerEvent).toBeGreaterThan(0);
		expect(res.tStat).toBeGreaterThan(1.645);
		expect(res.meanDeltaWithoutTop3).toBe(-0.01);
		expect(res.verdict).toBe("inconclusive");
	});

	it("splits time halves with the odd middle event in the first half", () => {
		const { ref, chal } = makePairs(
			51,
			() => 0,
			(i) => (i === 25 ? -3 : i < 25 ? 0.1 : 1),
			{ settledAtMsFn: (i) => 1_700_000_000_000 + i * 1_000 },
		);
		const res = evaluatePairedPaperReading(
			paperInput({ referenceConditions: ref, challengerConditions: chal }),
		);
		expect(res.timeHalfOrder).toBe("settled_at_ms");
		expect(res.firstHalfMeanDelta).toBeCloseTo((2.5 - 3) / 26, 6);
		expect(res.secondHalfMeanDelta).toBeCloseTo(1, 6);
		expect(res.verdict).toBe("inconclusive");
	});

	it("handles n < 2 refusal and seDelta === 0 deterministically", () => {
		const one = makePairs(
			1,
			() => 0,
			() => 1,
		);
		const resOne = evaluatePairedPaperReading(
			paperInput({
				referenceConditions: one.ref,
				challengerConditions: one.chal,
				minSettledEvents: 1,
			}),
		);
		expect(resOne.verdict).toBe("unavailable");
		expect(resOne.refusalReasons).toEqual(["insufficient_settled_markets"]);

		const flatWin = makePairs(
			50,
			() => 0,
			() => 0.25,
		);
		const resFlatWin = evaluatePairedPaperReading(
			paperInput({
				referenceConditions: flatWin.ref,
				challengerConditions: flatWin.chal,
				rMin: 0.1,
			}),
		);
		expect(resFlatWin.seDeltaPerEvent).toBe(0);
		expect(resFlatWin.tStat).toBeNull();
		expect(resFlatWin.verdict).toBe("keep");

		const flatZero = makePairs(
			50,
			() => 0,
			() => 0,
		);
		const resFlatZero = evaluatePairedPaperReading(
			paperInput({
				referenceConditions: flatZero.ref,
				challengerConditions: flatZero.chal,
				rMin: 0,
			}),
		);
		expect(resFlatZero.verdict).toBe("inconclusive");
		expect(Object.is(resFlatZero.relativeDelta, 0)).toBe(true);
	});

	it("never substitutes aggregate P&L for missing or single-arm empty condition rows", () => {
		const bothEmpty = evaluatePairedPaperReading(
			paperInput({
				referenceConditions: [],
				challengerConditions: [],
				aggregateReferenceNetUsd: -10,
				aggregateChallengerNetUsd: 20,
			}),
		);
		expect(bothEmpty.verdict).toBe("unavailable");
		expect(bothEmpty.refusalReasons).toEqual(["missing_per_condition_rows"]);
		expect(bothEmpty.relativeDelta).toBeNull();

		const oneEmpty = evaluatePairedPaperReading(
			paperInput({ challengerConditions: [] }),
		);
		expect(oneEmpty.refusalReasons).toEqual(["missing_per_condition_rows"]);
	});

	it("refuses mode, partial lineage, lookback, fidelity, case-variant duplicates, mismatched eventKey/length/settled, and unsettled shortfall", () => {
		expect(
			evaluatePairedPaperReading(paperInput({ mode: "development" }))
				.refusalReasons,
		).toEqual(["mode_mismatch"]);
		expect(
			evaluatePairedPaperReading(paperInput({ mode: "live" })).refusalReasons,
		).toEqual(["mode_mismatch"]);
		const missingRefLineages = [
			{
				configHash: LINEAGE_REF.configHash,
				entryConfigHash: LINEAGE_REF.entryConfigHash,
			},
			{
				algorithmVersionId: LINEAGE_REF.algorithmVersionId,
				entryConfigHash: LINEAGE_REF.entryConfigHash,
			},
			{
				algorithmVersionId: LINEAGE_REF.algorithmVersionId,
				configHash: LINEAGE_REF.configHash,
			},
		];
		for (const refLineage of missingRefLineages) {
			expect(
				evaluatePairedPaperReading(paperInput({ referenceLineage: refLineage }))
					.refusalReasons,
			).toEqual(["missing_lineage"]);
		}
		for (const field of [
			"algorithmVersionId",
			"configHash",
			"entryConfigHash",
		] as const) {
			expect(
				evaluatePairedPaperReading(
					paperInput({
						challengerLineage: { ...LINEAGE_CHAL, [field]: null },
					}),
				).refusalReasons,
			).toEqual(["missing_lineage"]);
		}
		expect(
			evaluatePairedPaperReading(paperInput({ lookbackTruncated: true }))
				.refusalReasons,
		).toEqual(["lookback_truncated"]);
		expect(
			evaluatePairedPaperReading(paperInput({ twinFidelityPassed: false }))
				.refusalReasons,
		).toEqual(["fidelity_unproven"]);

		const base = makePairs(
			50,
			() => 0,
			() => 1,
		);
		const firstRef = base.ref[0];
		const firstChal = base.chal[0];
		if (!firstRef || !firstChal) throw new Error("expected fixture rows");

		// Case-variant duplicate hex conditionId
		expect(
			evaluatePairedPaperReading(
				paperInput({
					referenceConditions: [
						{ ...firstRef, conditionId: "0xab" },
						{ ...firstRef, conditionId: "0xAB" },
					],
					challengerConditions: base.chal.slice(0, 2),
				}),
			).refusalReasons,
		).toEqual(["unmatched_opportunity_set"]);

		// Array-length mismatch
		expect(
			evaluatePairedPaperReading(
				paperInput({
					referenceConditions: base.ref,
					challengerConditions: base.chal.slice(0, 49),
				}),
			).refusalReasons,
		).toEqual(["unmatched_opportunity_set"]);

		// Mismatched eventKey
		expect(
			evaluatePairedPaperReading(
				paperInput({
					referenceConditions: base.ref,
					challengerConditions: [
						{ ...firstChal, eventKey: "event-other" },
						...base.chal.slice(1),
					],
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

		// Settled false keeps settled events < 50
		const oneUnsettled = makePairs(
			50,
			() => 0,
			() => 1,
			{ settledFn: (i) => i !== 0 },
		);
		const resUnsettled = evaluatePairedPaperReading(
			paperInput({
				referenceConditions: oneUnsettled.ref,
				challengerConditions: oneUnsettled.chal,
			}),
		);
		expect(resUnsettled.pairedEvents).toBe(49);
		expect(resUnsettled.pairedConditions).toBe(50);
		expect(resUnsettled.refusalReasons).toEqual([
			"insufficient_settled_markets",
		]);
	});
});

describe("evaluateLiveReading", () => {
	it("requires positive net, netPerMarket >= rMin, AND t >= max(levelZ, bonferroniZ(N))", () => {
		const q = evaluateLiveReading(liveInput());
		expect(q.reading).toBe("live");
		expect(q.verdict).toBe("qualified");
		expect(q.refusalReasons).toEqual([]);
		expect(q.level).toBe("canary");
		expect(q.absoluteNet).toBe(125.5);
		expect(q.netPerMarket).toBe(1.255);
		expect(q.effectiveZThreshold).toBe(2);

		// Fails rMin boundary
		const belowRMin = evaluateLiveReading(liveInput({ rMin: 1.256 }));
		expect(belowRMin.verdict).toBe("negative");

		// Fails canary z=2 significance even with positive scalar profit
		const weakSig = evaluateLiveReading(
			liveInput({
				eventSummary: {
					meanEventDelta: 1.255,
					seEventDelta: 0.8,
					eventCount: 100,
				},
			}),
		);
		expect(weakSig.verdict).toBe("negative");

		// level3 raises z floor from 2 to 3 (even if caller passes lower zThreshold)
		const level3Fail = evaluateLiveReading(
			liveInput({
				level: "level3",
				zThreshold: 1.5,
				eventSummary: {
					meanEventDelta: 1.255,
					seEventDelta: 0.5, // t = 2.51 < 3
					eventCount: 100,
				},
			}),
		);
		expect(level3Fail.effectiveZThreshold).toBe(3);
		expect(level3Fail.verdict).toBe("negative");

		// Bonferroni N=100 (~3.29) overrides level3 (3.0)
		const bonfFail = evaluateLiveReading(
			liveInput({
				level: "level3",
				trialCount: 100,
				eventSummary: {
					meanEventDelta: 1.255,
					seEventDelta: 0.4, // t = 3.1375 < 3.2905
					eventCount: 100,
				},
			}),
		);
		expect(bonfFail.effectiveZThreshold).toBeCloseTo(3.290527, 5);
		expect(bonfFail.verdict).toBe("negative");

		// eventNets array input works directly
		const eventNets = Array.from({ length: 100 }, (_, i) =>
			i % 2 === 0 ? 1.5 : 1.0,
		);
		const fromArray = evaluateLiveReading({
			mode: "live",
			mixedModes: false,
			lineageComplete: true,
			lookbackTruncated: false,
			settledMarkets: DEFAULT_LIVE_MIN_SETTLED_MARKETS,
			absoluteNet: 125.5,
			rMin: 0.5,
			eventNets,
		});
		expect(fromArray.verdict).toBe("qualified");
		expect(fromArray.eventCount).toBe(100);
	});

	it("strictly refuses paper, development, mixedModes, missing_lineage, lookback_truncated, missing significance, and < 100 events/markets", () => {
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
		// Refuses scalar-only profit when neither eventNets nor eventSummary is supplied
		expect(
			evaluateLiveReading({
				mode: "live",
				mixedModes: false,
				lineageComplete: true,
				lookbackTruncated: false,
				settledMarkets: DEFAULT_LIVE_MIN_SETTLED_MARKETS,
				absoluteNet: 125.5,
				rMin: 0.5,
			}).refusalReasons,
		).toEqual(["insufficient_settled_markets"]);
		// Refuses correlated events < minSettledMarkets even if settledMarkets >= 100
		expect(
			evaluateLiveReading(
				liveInput({
					eventSummary: {
						meanEventDelta: 1.255,
						seEventDelta: 0.1,
						eventCount: 40,
					},
				}),
			).refusalReasons,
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

describe("quantMetrics integration (task.1791071450)", () => {
	it("computes paired-paper quantMetrics on event deltas, live quantMetrics only on eventNets, and nulls on refusal", () => {
		const dev = evaluateDevelopmentReading(devInput());
		expect("quantMetrics" in dev).toBe(false);

		const paper = evaluatePairedPaperReading(paperInput());
		expect(paper.quantMetrics).not.toBeNull();
		expect(paper.quantMetrics?.eventCount).toBe(
			DEFAULT_PAPER_MIN_SETTLED_EVENTS,
		);
		expect(paper.quantMetrics?.orderUsed).toBe("settled_at_ms");
		expect(paper.quantMetrics?.quarterKellyFraction).toBeNull();
		expect(paper.quantMetrics?.fiveTermMarkoutCents).toBeNull();

		const paperRefused = evaluatePairedPaperReading(
			paperInput({ lookbackTruncated: true }),
		);
		expect(paperRefused.verdict).toBe("unavailable");
		expect(paperRefused.quantMetrics).toBeNull();

		const liveScalar = evaluateLiveReading(liveInput());
		expect(liveScalar.verdict).toBe("qualified");
		expect(liveScalar.quantMetrics).toBeNull();

		const eventNets = Array.from(
			{ length: DEFAULT_LIVE_MIN_SETTLED_MARKETS },
			(_, i) => (i % 5 === 0 ? -0.5 : 1.5),
		);
		const { eventSummary: _omit, ...liveBase } = liveInput();
		const liveVec = evaluateLiveReading({ ...liveBase, eventNets });
		expect(liveVec.quantMetrics).not.toBeNull();
		expect(liveVec.quantMetrics?.eventCount).toBe(
			DEFAULT_LIVE_MIN_SETTLED_MARKETS,
		);
		expect(liveVec.quantMetrics?.orderUsed).toBe("event_key");
		expect(liveVec.quantMetrics?.sharpePerEvent).not.toBeNull();
		expect(liveVec.quantMetrics?.sortinoPerEvent).not.toBeNull();
		expect(liveVec.quantMetrics?.quarterKellyFraction).toBeNull();

		const liveRefused = evaluateLiveReading({
			...liveBase,
			eventNets,
			mixedModes: true,
		});
		expect(liveRefused.verdict).toBe("unavailable");
		expect(liveRefused.quantMetrics).toBeNull();
	});
});
