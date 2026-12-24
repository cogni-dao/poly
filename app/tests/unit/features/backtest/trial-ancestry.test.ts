// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `app/src/features/backtest/trial-ancestry.ts` (`task.1791071272`):
 *   - Schema mirroring & untrusted payload rejection (including invalid UUID/SHA/datetime/extra keys)
 *   - `buildTrialLineageChain`: normal root->target chain, `not_found`, `missing_parent`,
 *     self-cycle, 2-cycle, 3-cycle with tail, case-variant UUID normalization, `duplicate_run_id`
 *   - `summarizeTrialHistory`: ordering determinism across mixed offsets, budget exhaustion
 *     across all 3 dimensions independently & combined, duplicate rejection, and
 *     `REPLAY_CHOOSES_NEVER_JUDGES` `bestCandidate` exclusion and tie-breaking
 *   - `composeNextTrialFeedback`: all 6 outcomes (`improved_positive`,
 *     `improved_but_still_negative`, `regressed`, `flat`, `refused`, `incomplete`),
 *     null deltas (never `0`) on refused/incomplete/missing fields, and `-0` normalization
 */
import { describe, expect, it } from "vitest";
import type { DevelopmentReadingResult } from "@/features/backtest/evaluator";
import {
	buildTrialLineageChain,
	composeNextTrialFeedback,
	summarizeTrialHistory,
	TrialBudgetSchema,
	TrialChangedComponentSchema,
	TrialLossTermSchema,
	type TrialRecordInput,
	TrialRecordSchema,
	TrialStatusSchema,
} from "@/features/backtest/trial-ancestry";

const ID_1 = "11111111-1111-4111-8111-111111111111";
const ID_2 = "22222222-2222-4222-8222-222222222222";
const ID_3 = "33333333-3333-4333-8333-333333333333";
const ID_4 = "44444444-4444-4444-8444-444444444444";
const ID_MISSING = "99999999-9999-4999-8999-999999999999";

const SHA_1 = "1".repeat(64);
const SHA_2 = "2".repeat(64);
const SHA_3 = "3".repeat(64);
const COMMIT_1 = "a".repeat(40);

function devReading(
	over: Partial<DevelopmentReadingResult> = {},
): DevelopmentReadingResult {
	return {
		reading: "development",
		verdict: "advance_to_paper",
		refusalReasons: [],
		relativeDelta: 5,
		absoluteReferenceNet: -10,
		absoluteChallengerNet: -5,
		challengerStillNegative: true,
		bindingCount: 8,
		coverage: 0.92,
		countermetrics: {
			pairCost: 0.98,
			unmatchedExposure: 12,
			settledNet: -5,
		},
		note: "Development replay is direction-only.",
		...over,
	};
}

function makeTrial(over: Partial<TrialRecordInput> = {}): TrialRecordInput {
	return {
		runId: ID_1,
		manifestSha256: SHA_1,
		parentTrialId: null,
		createdAt: "2026-12-24T08:00:00Z",
		hypothesis: "Tighter maxFairPrice avoids adverse fills",
		lossTerm: "adverse_markout",
		changedComponent: "config_only",
		commitSha: COMMIT_1,
		patchSha256: null,
		status: "done",
		durationSeconds: 120,
		developmentReading: devReading(),
		...over,
	};
}

describe("trial-ancestry schemas", () => {
	it("mirrors exact M3a enum sets without importing contract.ts", () => {
		expect(TrialLossTermSchema.options).toEqual([
			"half_spread",
			"incentives",
			"adverse_markout",
			"unmatched_variance",
			"execution_fidelity",
		]);
		expect(TrialChangedComponentSchema.options).toEqual([
			"algorithm",
			"selector",
			"guard",
			"config_only",
		]);
		expect(TrialStatusSchema.options).toEqual([
			"running",
			"done",
			"failed",
			"stopped",
		]);
	});

	it("rejects malformed UUIDs, SHAs, datetimes, extra keys, and untrusted development readings", () => {
		expect(
			TrialRecordSchema.safeParse(makeTrial({ runId: "not-a-uuid" })).success,
		).toBe(false);
		expect(
			TrialRecordSchema.safeParse(makeTrial({ parentTrialId: "not-a-uuid" }))
				.success,
		).toBe(false);
		expect(
			TrialRecordSchema.safeParse(
				makeTrial({ developmentReading: devReading({ coverage: -0.01 }) }),
			).success,
		).toBe(false);
		expect(
			TrialRecordSchema.safeParse(
				makeTrial({ developmentReading: devReading({ coverage: 1.01 }) }),
			).success,
		).toBe(false);
		expect(
			TrialRecordSchema.safeParse(makeTrial({ manifestSha256: "short" }))
				.success,
		).toBe(false);
		expect(
			TrialRecordSchema.safeParse(makeTrial({ commitSha: "A".repeat(40) }))
				.success,
		).toBe(false);
		expect(
			TrialRecordSchema.safeParse(makeTrial({ patchSha256: "Z".repeat(64) }))
				.success,
		).toBe(false);
		expect(
			TrialRecordSchema.safeParse(makeTrial({ createdAt: "yesterday" }))
				.success,
		).toBe(false);
		expect(
			TrialRecordSchema.safeParse(
				makeTrial({ createdAt: "2026-12-24T08:00:00" }),
			).success,
		).toBe(false);
		expect(
			TrialRecordSchema.safeParse(makeTrial({ hypothesis: "   " })).success,
		).toBe(false);
		expect(TrialRecordSchema.safeParse(makeTrial({ faults: -1 })).success).toBe(
			false,
		);
		expect(
			TrialRecordSchema.safeParse(makeTrial({ durationSeconds: -1 })).success,
		).toBe(false);
		expect(
			TrialRecordSchema.safeParse({ ...makeTrial(), extra: 1 }).success,
		).toBe(false);
		expect(
			TrialRecordSchema.safeParse(
				makeTrial({
					developmentReading: devReading({ relativeDelta: Number.NaN }),
				}),
			).success,
		).toBe(false);
		expect(
			TrialRecordSchema.safeParse(
				makeTrial({
					developmentReading: devReading({
						verdict: "advance_to_paper",
						refusalReasons: ["manifest_mismatch"],
					}),
				}),
			).success,
		).toBe(false);
		expect(
			TrialRecordSchema.safeParse(
				makeTrial({
					developmentReading: devReading({
						verdict: "reject",
						refusalReasons: ["replay_faults_present"],
					}),
				}),
			).success,
		).toBe(false);
		expect(
			TrialRecordSchema.safeParse(
				makeTrial({
					developmentReading: {
						...devReading(),
						reading: "paper" as "development",
					},
				}),
			).success,
		).toBe(false);
		expect(
			TrialBudgetSchema.safeParse({ maxTrials: 0, maxWallSeconds: 10 }).success,
		).toBe(false);
		expect(
			TrialBudgetSchema.safeParse({ maxTrials: 1, maxWallSeconds: 0 }).success,
		).toBe(false);
		expect(
			TrialBudgetSchema.safeParse({
				maxTrials: 1,
				maxWallSeconds: 10,
				maxUniquePatches: 0,
			}).success,
		).toBe(false);
	});
});

describe("buildTrialLineageChain", () => {
	it("resolves deterministic [root, ..., target] chain with case-normalized UUIDs", () => {
		const root = makeTrial({ runId: ID_1, parentTrialId: null });
		const mid = makeTrial({
			runId: ID_2.toUpperCase(),
			parentTrialId: ID_1.toUpperCase(),
			createdAt: "2026-12-24T08:05:00Z",
		});
		const leaf = makeTrial({
			runId: ID_3,
			parentTrialId: ID_2,
			createdAt: "2026-12-24T08:10:00Z",
		});
		const res = buildTrialLineageChain(
			[leaf, root, mid],
			`  ${ID_3.toUpperCase()}  `,
		);
		expect(res.status).toBe("ok");
		expect(res.chain.map((r) => r.runId)).toEqual([ID_1, ID_2, ID_3]);
		expect(res.missingParentId).toBeNull();
		expect(res.cycleRunIds).toEqual([]);
		expect(res.duplicateRunIds).toEqual([]);

		expect(buildTrialLineageChain([], ID_1).status).toBe("not_found");
	});

	it("fails closed on not_found, missing_parent, and duplicate_run_id", () => {
		const notFound = buildTrialLineageChain([makeTrial()], ID_MISSING);
		expect(notFound.status).toBe("not_found");
		expect(notFound.chain).toEqual([]);

		const orphan = makeTrial({ runId: ID_2, parentTrialId: ID_MISSING });
		const child = makeTrial({ runId: ID_3, parentTrialId: ID_2 });
		const missing = buildTrialLineageChain([child, orphan], ID_3);
		expect(missing.status).toBe("missing_parent");
		expect(missing.missingParentId).toBe(ID_MISSING);
		expect(missing.chain.map((r) => r.runId)).toEqual([ID_2, ID_3]);

		const dup = buildTrialLineageChain(
			[
				makeTrial({ runId: ID_1 }),
				makeTrial({ runId: ID_2 }),
				makeTrial({ runId: ID_2.toUpperCase() }),
			],
			ID_1,
		);
		expect(dup.status).toBe("duplicate_run_id");
		expect(dup.duplicateRunIds).toEqual([ID_2]);
		expect(dup.chain).toEqual([]);
	});

	it("detects self-cycle, 2-cycle, and 3-cycle with non-cyclic tail without looping", () => {
		const self = buildTrialLineageChain(
			[makeTrial({ runId: ID_1, parentTrialId: ID_1 })],
			ID_1,
		);
		expect(self.status).toBe("cycle_detected");
		expect(self.cycleRunIds).toEqual([ID_1]);
		expect(self.chain.map((r) => r.runId)).toEqual([ID_1]);

		const twoCycle = buildTrialLineageChain(
			[
				makeTrial({ runId: ID_2, parentTrialId: ID_1 }),
				makeTrial({ runId: ID_1, parentTrialId: ID_2 }),
			],
			ID_2,
		);
		expect(twoCycle.status).toBe("cycle_detected");
		expect(twoCycle.cycleRunIds).toEqual([ID_1, ID_2]);

		const threeCycleTail = buildTrialLineageChain(
			[
				makeTrial({ runId: ID_4, parentTrialId: ID_3 }),
				makeTrial({ runId: ID_3, parentTrialId: ID_2 }),
				makeTrial({ runId: ID_2, parentTrialId: ID_1 }),
				makeTrial({ runId: ID_1, parentTrialId: ID_3 }),
			],
			ID_4,
		);
		expect(threeCycleTail.status).toBe("cycle_detected");
		expect(threeCycleTail.cycleRunIds).toEqual([ID_1, ID_2, ID_3]);
		expect(threeCycleTail.chain.map((r) => r.runId)).toEqual([
			ID_1,
			ID_2,
			ID_3,
			ID_4,
		]);
	});
});

describe("summarizeTrialHistory", () => {
	it("is deterministic across input ordering and mixed ISO offsets", () => {
		const r1 = makeTrial({
			runId: ID_1,
			createdAt: "2026-12-24T10:00:00+02:00", // 08:00Z
			durationSeconds: 100,
			patchSha256: SHA_1,
		});
		const r2 = makeTrial({
			runId: ID_2,
			createdAt: "2026-12-24T08:30:00Z",
			durationSeconds: 50,
			patchSha256: SHA_1,
			status: "running",
			developmentReading: null,
		});
		const r3 = makeTrial({
			runId: ID_3,
			createdAt: "2026-12-24T08:30:00Z",
			durationSeconds: null,
			patchSha256: SHA_2,
			status: "failed",
			developmentReading: null,
		});
		const r4 = makeTrial({
			runId: ID_4,
			createdAt: "2026-12-24T09:00:00Z",
			durationSeconds: 25,
			patchSha256: null,
			status: "stopped",
			developmentReading: null,
		});
		const budget = { maxTrials: 10, maxWallSeconds: 1000 };
		const s1 = summarizeTrialHistory([r1, r2, r3, r4], budget);
		const s2 = summarizeTrialHistory([r4, r3, r1, r2], budget);
		expect(JSON.stringify(s1)).toBe(JSON.stringify(s2));
		expect(s1.orderedRunIds).toEqual([ID_1, ID_2, ID_3, ID_4]);
		expect(s1.total).toBe(4);
		expect(s1.running).toBe(1);
		expect(s1.done).toBe(1);
		expect(s1.failed).toBe(1);
		expect(s1.stopped).toBe(1);
		expect(s1.totalWallSeconds).toBe(175);
		expect(s1.missingDurationCount).toBe(1);
		expect(s1.uniquePatchCount).toBe(2);
		expect(s1.budgetExhausted).toBe(false);
		expect(s1.budgetReasons).toEqual([]);
		expect(s1.note).toContain("lower bound");

		// Same UTC instant with different ISO offsets resolves deterministically via ASCII ISO tie-break.
		const sameInstantZ = makeTrial({
			runId: ID_2,
			createdAt: "2026-12-24T08:00:00Z",
		});
		const sameInstantOffset = makeTrial({
			runId: ID_1,
			createdAt: "2026-12-24T10:00:00+02:00",
		});
		const tied = summarizeTrialHistory(
			[sameInstantZ, sameInstantOffset],
			budget,
		);
		expect(tied.orderedRunIds).toEqual([ID_2, ID_1]);

		const empty = summarizeTrialHistory([], budget);
		expect(empty.total).toBe(0);
		expect(empty.bestCandidate).toBeNull();
		expect(empty.budgetExhausted).toBe(false);
		expect(empty.missingDurationCount).toBe(0);
	});

	it("reports budget exhaustion for each dimension independently and combined, and rejects duplicates", () => {
		const trials = [
			makeTrial({ runId: ID_1, durationSeconds: 50, patchSha256: SHA_1 }),
			makeTrial({ runId: ID_2, durationSeconds: 60, patchSha256: SHA_2 }),
		];
		expect(
			summarizeTrialHistory(trials, {
				maxTrials: 2,
				maxWallSeconds: 500,
				maxUniquePatches: 5,
			}).budgetReasons,
		).toEqual(["max_trials"]);
		expect(
			summarizeTrialHistory(trials, {
				maxTrials: 5,
				maxWallSeconds: 110,
				maxUniquePatches: 5,
			}).budgetReasons,
		).toEqual(["max_wall_seconds"]);
		expect(
			summarizeTrialHistory(trials, {
				maxTrials: 5,
				maxWallSeconds: 500,
				maxUniquePatches: 2,
			}).budgetReasons,
		).toEqual(["max_unique_patches"]);

		const allHit = summarizeTrialHistory(trials, {
			maxTrials: 2,
			maxWallSeconds: 100,
			maxUniquePatches: 2,
		});
		expect(allHit.budgetExhausted).toBe(true);
		expect(allHit.budgetReasons).toEqual([
			"max_trials",
			"max_unique_patches",
			"max_wall_seconds",
		]);

		expect(() =>
			summarizeTrialHistory(
				[makeTrial({ runId: ID_1 }), makeTrial({ runId: ID_1.toUpperCase() })],
				{ maxTrials: 5, maxWallSeconds: 500 },
			),
		).toThrow(RangeError);
	});

	it("excludes unavailable, reject, null-delta, failed, running, and stopped runs from bestCandidate and tie-breaks by ASCII runId", () => {
		const ineligible = [
			makeTrial({
				runId: ID_1,
				status: "done",
				developmentReading: devReading({
					verdict: "unavailable",
					refusalReasons: ["manifest_mismatch"],
					relativeDelta: 999,
				}),
			}),
			makeTrial({
				runId: ID_2,
				status: "done",
				developmentReading: devReading({
					verdict: "reject",
					relativeDelta: 500,
				}),
			}),
			makeTrial({
				runId: ID_3,
				status: "failed",
				developmentReading: devReading({ relativeDelta: 400 }),
			}),
			makeTrial({
				runId: ID_4,
				status: "running",
				developmentReading: devReading({ relativeDelta: 300 }),
			}),
			makeTrial({
				runId: "55555555-5555-4555-8555-555555555555",
				status: "stopped",
				developmentReading: devReading({ relativeDelta: 250 }),
			}),
			makeTrial({
				runId: "66666666-6666-4666-8666-666666666666",
				status: "done",
				developmentReading: devReading({ relativeDelta: null }),
			}),
		];
		const none = summarizeTrialHistory(ineligible, {
			maxTrials: 10,
			maxWallSeconds: 1000,
		});
		expect(none.bestCandidate).toBeNull();

		const tieA = makeTrial({
			runId: ID_2,
			patchSha256: SHA_2,
			developmentReading: devReading({
				relativeDelta: 7.5,
				absoluteChallengerNet: -2.5,
				challengerStillNegative: true,
			}),
		});
		const tieB = makeTrial({
			runId: ID_3,
			patchSha256: SHA_3,
			developmentReading: devReading({
				relativeDelta: 7.5,
				absoluteChallengerNet: -2.5,
				challengerStillNegative: true,
			}),
		});
		const picked = summarizeTrialHistory([tieB, tieA], {
			maxTrials: 10,
			maxWallSeconds: 1000,
		});
		expect(picked.bestCandidate?.runId).toBe(ID_2);
		expect(picked.bestCandidate?.relativeDelta).toBe(7.5);
		expect(picked.bestCandidate?.challengerStillNegative).toBe(true);
		expect(picked.bestCandidate?.note).toContain("REPLAY_CHOOSES_NEVER_JUDGES");
		expect(picked.bestCandidate?.note).toMatch(/negative/i);

		const positive = summarizeTrialHistory(
			[
				makeTrial({
					runId: ID_1,
					developmentReading: devReading({
						relativeDelta: 12,
						absoluteChallengerNet: 2,
						challengerStillNegative: false,
						bindingCount: -0,
					}),
				}),
			],
			{ maxTrials: 10, maxWallSeconds: 1000 },
		);
		expect(positive.bestCandidate?.challengerStillNegative).toBe(false);
		expect(Object.is(positive.bestCandidate?.bindingCount, 0)).toBe(true);
		expect(positive.bestCandidate?.note).not.toMatch(/negative/i);

		const unconfirmed = summarizeTrialHistory(
			[
				makeTrial({
					runId: ID_1,
					developmentReading: devReading({
						relativeDelta: 4,
						absoluteChallengerNet: null,
						challengerStillNegative: null,
					}),
				}),
			],
			{ maxTrials: 10, maxWallSeconds: 1000 },
		);
		expect(unconfirmed.bestCandidate?.challengerStillNegative).toBeNull();
		expect(unconfirmed.bestCandidate?.note).toMatch(/unconfirmed/i);
	});
});

describe("composeNextTrialFeedback", () => {
	it("distinguishes improved_positive, improved_but_still_negative, regressed, and flat with -0 normalization", () => {
		const parent = makeTrial({
			runId: ID_1,
			faults: 1,
			developmentReading: devReading({
				relativeDelta: 2,
				absoluteReferenceNet: -10,
				absoluteChallengerNet: -8,
				coverage: 0.9,
				countermetrics: {
					pairCost: 0.99,
					unmatchedExposure: 15,
					settledNet: -8,
				},
			}),
		});

		const stillNeg = composeNextTrialFeedback(
			parent,
			makeTrial({
				runId: ID_2,
				parentTrialId: ID_1,
				changedComponent: "algorithm",
				lossTerm: "half_spread",
				faults: 0,
				developmentReading: devReading({
					relativeDelta: 7,
					absoluteReferenceNet: -10,
					absoluteChallengerNet: -3,
					coverage: 0.95,
					countermetrics: {
						pairCost: 0.97,
						unmatchedExposure: 10,
						settledNet: -3,
					},
				}),
			}),
		);
		expect(stillNeg.outcome).toBe("improved_but_still_negative");
		expect(stillNeg.changedComponent).toBe("algorithm");
		expect(stillNeg.lossTerm).toBe("half_spread");
		expect(stillNeg.relativeDeltaVsParent).toBe(5);
		expect(stillNeg.childAbsoluteNet).toBe(-3);
		expect(stillNeg.referenceBaselineMismatch).toBe(false);
		expect(stillNeg.settledNetDelta).toBe(5);
		expect(stillNeg.pairCostDelta).toBe(-0.02);
		expect(stillNeg.unmatchedExposureDelta).toBe(-5);
		expect(stillNeg.faultsDelta).toBe(-1);
		expect(stillNeg.coverageDelta).toBe(0.05);
		expect(stillNeg.summary).toMatch(/negative/i);

		const breakEven = composeNextTrialFeedback(
			parent,
			makeTrial({
				runId: ID_2,
				parentTrialId: ID_1,
				developmentReading: devReading({
					relativeDelta: 10,
					absoluteReferenceNet: -10 - 5e-7, // within 1e-6 tolerance
					absoluteChallengerNet: -1e-9, // rounds to 0
					challengerStillNegative: false,
				}),
			}),
		);
		expect(breakEven.outcome).toBe("improved_positive");
		expect(Object.is(breakEven.childAbsoluteNet, 0)).toBe(true);
		expect(breakEven.referenceBaselineMismatch).toBe(false);
		expect(breakEven.summary).not.toMatch(/differing reference baselines/i);

		const baselineDiff = composeNextTrialFeedback(
			parent,
			makeTrial({
				runId: ID_2,
				parentTrialId: ID_1,
				developmentReading: devReading({
					relativeDelta: 6,
					absoluteReferenceNet: -12,
					absoluteChallengerNet: -6,
					challengerStillNegative: true,
				}),
			}),
		);
		expect(baselineDiff.referenceBaselineMismatch).toBe(true);
		expect(baselineDiff.childAbsoluteNet).toBe(-6);
		expect(baselineDiff.summary).toMatch(/differing reference baselines/i);

		const nullRefs = composeNextTrialFeedback(
			parent,
			makeTrial({
				runId: ID_2,
				parentTrialId: ID_1,
				developmentReading: devReading({
					relativeDelta: 6,
					absoluteReferenceNet: null,
					absoluteChallengerNet: -4,
				}),
			}),
		);
		expect(nullRefs.referenceBaselineMismatch).toBe(false);

		const parentNullRef = composeNextTrialFeedback(
			makeTrial({
				runId: ID_1,
				developmentReading: devReading({
					relativeDelta: 2,
					absoluteReferenceNet: null,
					absoluteChallengerNet: -8,
				}),
			}),
			makeTrial({
				runId: ID_2,
				parentTrialId: ID_1,
				developmentReading: devReading({
					relativeDelta: 6,
					absoluteReferenceNet: -10,
					absoluteChallengerNet: -4,
				}),
			}),
		);
		expect(parentNullRef.referenceBaselineMismatch).toBe(false);

		const exactTol = composeNextTrialFeedback(
			makeTrial({
				runId: ID_1,
				developmentReading: devReading({
					relativeDelta: 2,
					absoluteReferenceNet: 0,
					absoluteChallengerNet: -8,
				}),
			}),
			makeTrial({
				runId: ID_2,
				developmentReading: devReading({
					relativeDelta: 6,
					absoluteReferenceNet: 1e-6,
					absoluteChallengerNet: -4,
				}),
			}),
		);
		expect(exactTol.referenceBaselineMismatch).toBe(false);

		const overTol = composeNextTrialFeedback(
			makeTrial({
				runId: ID_1,
				developmentReading: devReading({
					relativeDelta: 2,
					absoluteReferenceNet: 0,
					absoluteChallengerNet: -8,
				}),
			}),
			makeTrial({
				runId: ID_2,
				developmentReading: devReading({
					relativeDelta: 6,
					absoluteReferenceNet: 1.000001e-6,
					absoluteChallengerNet: -4,
				}),
			}),
		);
		expect(overTol.referenceBaselineMismatch).toBe(true);

		const pos = composeNextTrialFeedback(
			parent,
			makeTrial({
				runId: ID_2,
				parentTrialId: ID_1,
				developmentReading: devReading({
					relativeDelta: 12,
					absoluteReferenceNet: -10,
					absoluteChallengerNet: 2,
					challengerStillNegative: false,
					coverage: 0.9,
					countermetrics: {
						pairCost: null,
						unmatchedExposure: 15,
						settledNet: 2,
					},
				}),
			}),
		);
		expect(pos.outcome).toBe("improved_positive");
		expect(pos.pairCostDelta).toBeNull();
		expect(pos.faultsDelta).toBeNull();
		expect(Object.is(pos.coverageDelta, 0)).toBe(true);

		const regressed = composeNextTrialFeedback(
			parent,
			makeTrial({
				runId: ID_2,
				developmentReading: devReading({
					verdict: "reject",
					relativeDelta: 0.5,
					absoluteChallengerNet: -9.5,
				}),
			}),
		);
		expect(regressed.outcome).toBe("regressed");
		expect(regressed.relativeDeltaVsParent).toBe(-1.5);

		const flat = composeNextTrialFeedback(
			parent,
			makeTrial({
				runId: ID_2,
				developmentReading: devReading({
					relativeDelta: 2 - 1e-9, // rounds to -0 before normalization
					absoluteChallengerNet: -8,
					coverage: 0.9,
					countermetrics: null,
				}),
			}),
		);
		expect(flat.outcome).toBe("flat");
		expect(Object.is(flat.relativeDeltaVsParent, 0)).toBe(true);
		expect(flat.settledNetDelta).toBeNull();
		expect(flat.pairCostDelta).toBeNull();
		expect(flat.unmatchedExposureDelta).toBeNull();
	});

	it("returns refused and incomplete with strictly null deltas (never 0)", () => {
		const refused = composeNextTrialFeedback(
			makeTrial({
				runId: ID_1,
				developmentReading: devReading({
					verdict: "unavailable",
					refusalReasons: ["replay_faults_present", "manifest_mismatch"],
					relativeDelta: null,
					absoluteReferenceNet: null,
					absoluteChallengerNet: null,
					challengerStillNegative: null,
					countermetrics: null,
				}),
			}),
			makeTrial({
				runId: ID_2,
				developmentReading: devReading({
					verdict: "unavailable",
					refusalReasons: ["insufficient_coverage", "manifest_mismatch"],
					relativeDelta: null,
					absoluteReferenceNet: null,
					absoluteChallengerNet: null,
					challengerStillNegative: null,
					countermetrics: null,
				}),
			}),
		);
		expect(refused.outcome).toBe("refused");
		expect(refused.refusalReasons).toEqual([
			"insufficient_coverage",
			"manifest_mismatch",
			"replay_faults_present",
		]);
		expect(refused.relativeDeltaVsParent).toBeNull();
		expect(refused.childAbsoluteNet).toBeNull();
		expect(refused.referenceBaselineMismatch).toBe(false);
		expect(refused.settledNetDelta).toBeNull();
		expect(refused.pairCostDelta).toBeNull();
		expect(refused.unmatchedExposureDelta).toBeNull();
		expect(refused.faultsDelta).toBeNull();
		expect(refused.coverageDelta).toBeNull();

		const oneSidedEmptyRefusal = composeNextTrialFeedback(
			makeTrial({ runId: ID_1 }),
			makeTrial({
				runId: ID_2,
				developmentReading: devReading({
					verdict: "unavailable",
					refusalReasons: [],
					relativeDelta: null,
				}),
			}),
		);
		expect(oneSidedEmptyRefusal.outcome).toBe("refused");
		expect(oneSidedEmptyRefusal.refusalReasons).toEqual([]);
		expect(oneSidedEmptyRefusal.summary).toContain("unavailable");
		expect(oneSidedEmptyRefusal.relativeDeltaVsParent).toBeNull();

		const notDoneParent = composeNextTrialFeedback(
			makeTrial({ runId: ID_1, status: "running" }),
			makeTrial({ runId: ID_2 }),
		);
		expect(notDoneParent.outcome).toBe("incomplete");
		expect(notDoneParent.relativeDeltaVsParent).toBeNull();
		expect(notDoneParent.childAbsoluteNet).toBeNull();
		expect(notDoneParent.referenceBaselineMismatch).toBe(false);
		expect(notDoneParent.coverageDelta).toBeNull();

		const notDoneChild = composeNextTrialFeedback(
			makeTrial({ runId: ID_1 }),
			makeTrial({ runId: ID_2, status: "failed" }),
		);
		expect(notDoneChild.outcome).toBe("incomplete");

		const missingParentReading = composeNextTrialFeedback(
			makeTrial({ runId: ID_1, developmentReading: null }),
			makeTrial({ runId: ID_2 }),
		);
		expect(missingParentReading.outcome).toBe("incomplete");

		const missingReading = composeNextTrialFeedback(
			makeTrial({ runId: ID_1 }),
			makeTrial({ runId: ID_2, developmentReading: null }),
		);
		expect(missingReading.outcome).toBe("incomplete");
		expect(missingReading.relativeDeltaVsParent).toBeNull();
		expect(missingReading.settledNetDelta).toBeNull();
		expect(missingReading.faultsDelta).toBeNull();

		const nullNumeric = composeNextTrialFeedback(
			makeTrial({ runId: ID_1 }),
			makeTrial({
				runId: ID_2,
				developmentReading: devReading({ relativeDelta: null }),
			}),
		);
		expect(nullNumeric.outcome).toBe("incomplete");
		expect(nullNumeric.relativeDeltaVsParent).toBeNull();
		expect(nullNumeric.childAbsoluteNet).toBeNull();
		expect(nullNumeric.referenceBaselineMismatch).toBe(false);
		expect(nullNumeric.coverageDelta).toBeNull();
	});
});
