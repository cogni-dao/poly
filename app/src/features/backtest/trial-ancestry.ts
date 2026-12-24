// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/backtest/trial-ancestry`
 * Purpose: Pure, zero-I/O, deterministic trial ancestry resolution, budget ledger, and
 *   parent-to-child feedback helper for `poly-rsi-mvp` (M3c / Exit 4, `task.1791071272`).
 * Scope: Zod v4 schemas and pure functions only. Imports only `zod` and schemas/types from
 *   `./evaluator` — zero coupling to `./contract`, zero I/O, no clocks, no env, no DB.
 *   Mirrors M3a `contract.ts` enums (`BacktestLossTermSchema`, `BacktestChangedComponentSchema`,
 *   `BacktestRunStateSchema`) verbatim.
 *   Note: M3a `BacktestTrialInputSchema` on `origin/main` has no `intent` enum field (its
 *   Intent group is `{ parentTrialId, hypothesis, lossTerm, changedComponent }`), so
 *   `TrialRecordSchema` omits an ungrounded `intent` enum. `DevelopmentReadingResult` in
 *   `./evaluator` does not carry `faults`, so `faults` is an optional nullable field on
 *   `TrialRecordSchema`; `faultsDelta` stays `null` whenever either side omits it.
 * Invariants:
 *   - REPLAY_CHOOSES_NEVER_JUDGES: `bestCandidate` only selects direction-only
 *     `status === "done"` runs with `developmentReading.verdict === "advance_to_paper"` and
 *     finite `relativeDelta`, never `"unavailable"`, `"reject"`, or non-done runs, and always
 *     surfaces `challengerStillNegative`.
 *   - FAIL_CLOSED_UNKNOWN_IS_NULL: lineage resolution never loops on cycles and reports
 *     missing parents / duplicates explicitly; `composeNextTrialFeedback` returns `null`
 *     deltas (never `0`) on `"refused"` or `"incomplete"` comparisons or null countermetrics.
 *   - ZERO_IO_DETERMINISTIC: identical record sets produce byte-identical summaries regardless
 *     of input order (sorted by UTC timestamp, ISO string, then ASCII `runId`).
 * Links: https://poly.cognidao.org/knowledge/poly-rsi-mvp,
 *   work/items/task.1791071272
 * @public
 */

import { z } from "zod";
import {
	DevelopmentCountermetricsSchema,
	type DevelopmentReadingResult,
	DevelopmentVerdictSchema,
	type EvaluatorRefusalReason,
	EvaluatorRefusalReasonSchema,
} from "./evaluator";

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

export const TrialRunIdSchema = z
	.string()
	.trim()
	.toLowerCase()
	.regex(UUID_RE, "runId must be a UUID");

/** Mirrors M3a `BacktestLossTermSchema` in `app/src/features/backtest/contract.ts`. */
export const TrialLossTermSchema = z.enum([
	"half_spread",
	"incentives",
	"adverse_markout",
	"unmatched_variance",
	"execution_fidelity",
]);
export type TrialLossTerm = z.infer<typeof TrialLossTermSchema>;

/** Mirrors M3a `BacktestChangedComponentSchema` in `app/src/features/backtest/contract.ts`. */
export const TrialChangedComponentSchema = z.enum([
	"algorithm",
	"selector",
	"guard",
	"config_only",
]);
export type TrialChangedComponent = z.infer<typeof TrialChangedComponentSchema>;

/** Mirrors M3a `BacktestRunStateSchema` in `app/src/features/backtest/contract.ts`. */
export const TrialStatusSchema = z.enum([
	"running",
	"done",
	"failed",
	"stopped",
]);
export type TrialStatus = z.infer<typeof TrialStatusSchema>;

/** Strict Zod schema matching `DevelopmentReadingResult` from `./evaluator`. */
export const DevelopmentReadingResultSchema = z
	.strictObject({
		reading: z.literal("development"),
		verdict: DevelopmentVerdictSchema,
		refusalReasons: z.array(EvaluatorRefusalReasonSchema),
		relativeDelta: z.number().finite().nullable(),
		absoluteReferenceNet: z.number().finite().nullable(),
		absoluteChallengerNet: z.number().finite().nullable(),
		challengerStillNegative: z.boolean().nullable(),
		bindingCount: z.number().int().min(0).finite(),
		coverage: z.number().min(0).max(1).finite(),
		countermetrics: DevelopmentCountermetricsSchema.nullable(),
		note: z.string(),
	})
	.superRefine((reading, ctx) => {
		if (
			reading.verdict !== "unavailable" &&
			reading.refusalReasons.length > 0
		) {
			ctx.addIssue({
				code: "custom",
				path: ["refusalReasons"],
				message:
					"Non-unavailable development readings must not carry refusalReasons.",
			});
		}
	});

// Bidirectional compile-time check that `DevelopmentReadingResultSchema` matches `./evaluator`.
type MutableArrays<T> = {
	[K in keyof T]: T[K] extends readonly (infer U)[] ? U[] : T[K];
};
type ParsedDevelopmentReading = z.infer<typeof DevelopmentReadingResultSchema>;
const _assertDevelopmentReadingMatches: readonly [
	ParsedDevelopmentReading extends DevelopmentReadingResult ? true : false,
	MutableArrays<DevelopmentReadingResult> extends ParsedDevelopmentReading
		? true
		: false,
] = [true, true];
void _assertDevelopmentReadingMatches;

export const TrialRecordSchema = z.strictObject({
	runId: TrialRunIdSchema,
	manifestSha256: z
		.string()
		.regex(SHA256_RE, "manifestSha256 must be a 64-char lowercase hex SHA-256"),
	parentTrialId: TrialRunIdSchema.nullable(),
	createdAt: z.iso.datetime({ offset: true }),
	hypothesis: z.string().trim().min(1).max(512).nullable(),
	lossTerm: TrialLossTermSchema.nullable(),
	changedComponent: TrialChangedComponentSchema.nullable(),
	commitSha: z
		.string()
		.regex(COMMIT_SHA_RE, "commitSha must be a 40-char lowercase hex SHA")
		.nullable(),
	patchSha256: z
		.string()
		.regex(SHA256_RE, "patchSha256 must be a 64-char lowercase hex SHA-256")
		.nullable(),
	status: TrialStatusSchema,
	durationSeconds: z.number().int().min(0).finite().nullable(),
	/** Optional replay fault count (`DevelopmentReadingResult` does not expose `faults`). */
	faults: z.number().int().min(0).finite().nullable().optional(),
	developmentReading: DevelopmentReadingResultSchema.nullable(),
});
export type TrialRecordInput = z.input<typeof TrialRecordSchema>;
export type TrialRecord = z.infer<typeof TrialRecordSchema>;

export const TrialBudgetSchema = z.strictObject({
	maxTrials: z.number().int().min(1).finite(),
	maxWallSeconds: z.number().int().min(1).finite(),
	maxUniquePatches: z.number().int().min(1).finite().optional(),
});
export type TrialBudget = z.input<typeof TrialBudgetSchema>;

export type TrialLineageStatus =
	| "ok"
	| "not_found"
	| "missing_parent"
	| "cycle_detected"
	| "duplicate_run_id";

export interface TrialLineageChainResult {
	readonly status: TrialLineageStatus;
	readonly targetRunId: string;
	/** Deterministic `[root, ..., target]` chain when `status === "ok"`, or partial walked suffix on error. */
	readonly chain: readonly TrialRecord[];
	readonly missingParentId: string | null;
	readonly cycleRunIds: readonly string[];
	readonly duplicateRunIds: readonly string[];
}

export type TrialBudgetReason =
	| "max_trials"
	| "max_wall_seconds"
	| "max_unique_patches";

export interface TrialBestCandidate {
	readonly runId: string;
	readonly manifestSha256: string;
	readonly patchSha256: string | null;
	readonly commitSha: string | null;
	readonly relativeDelta: number;
	readonly absoluteReferenceNet: number | null;
	readonly absoluteChallengerNet: number | null;
	readonly challengerStillNegative: boolean | null;
	readonly coverage: number;
	readonly bindingCount: number;
	readonly note: string;
}

export interface TrialHistorySummary {
	readonly total: number;
	readonly running: number;
	readonly done: number;
	readonly failed: number;
	readonly stopped: number;
	readonly totalWallSeconds: number;
	readonly missingDurationCount: number;
	readonly uniquePatchCount: number;
	readonly budgetExhausted: boolean;
	readonly budgetReasons: readonly TrialBudgetReason[];
	readonly orderedRunIds: readonly string[];
	readonly bestCandidate: TrialBestCandidate | null;
	readonly note: string;
}

export type TrialFeedbackOutcome =
	| "improved_positive"
	| "improved_but_still_negative"
	| "regressed"
	| "flat"
	| "refused"
	| "incomplete";

export interface TrialFeedbackResult {
	readonly outcome: TrialFeedbackOutcome;
	readonly parentRunId: string;
	readonly childRunId: string;
	readonly changedComponent: TrialChangedComponent | null;
	readonly lossTerm: TrialLossTerm | null;
	readonly refusalReasons: readonly EvaluatorRefusalReason[];
	readonly relativeDeltaVsParent: number | null;
	readonly childAbsoluteNet: number | null;
	readonly referenceBaselineMismatch: boolean;
	readonly settledNetDelta: number | null;
	readonly pairCostDelta: number | null;
	readonly unmatchedExposureDelta: number | null;
	readonly faultsDelta: number | null;
	readonly coverageDelta: number | null;
	readonly summary: string;
}

const REPLAY_DIRECTION_NOTE =
	"REPLAY_CHOOSES_NEVER_JUDGES: development replay selects candidates for paired paper testing only and never judges or promotes.";

const round6 = (n: number): number => {
	const rounded = Math.round(n * 1e6) / 1e6;
	return Object.is(rounded, -0) ? 0 : rounded;
};

function compareAscii(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function nullableDelta(a: number | null, b: number | null): number | null {
	if (a === null || b === null) return null;
	return round6(b - a);
}

function uniqueSortedRefusals(
	reasons: readonly EvaluatorRefusalReason[],
): EvaluatorRefusalReason[] {
	return [...new Set(reasons)].sort(compareAscii);
}

function indexRecordsByRunId(records: readonly TrialRecord[]): {
	byId: Map<string, TrialRecord>;
	duplicateRunIds: string[];
} {
	const byId = new Map<string, TrialRecord>();
	const duplicates = new Set<string>();
	for (const record of records) {
		if (byId.has(record.runId)) {
			duplicates.add(record.runId);
		} else {
			byId.set(record.runId, record);
		}
	}
	return { byId, duplicateRunIds: [...duplicates].sort(compareAscii) };
}

function compareRecordsChronologically(a: TrialRecord, b: TrialRecord): number {
	const timeDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
	if (timeDiff !== 0) return timeDiff;
	const isoDiff = compareAscii(a.createdAt, b.createdAt);
	if (isoDiff !== 0) return isoDiff;
	return compareAscii(a.runId, b.runId);
}

/**
 * Resolve the deterministic `[root, ..., target]` ancestry chain by walking `parentTrialId`.
 * Fails closed on `duplicate_run_id`, `not_found`, `missing_parent`, and `cycle_detected`.
 */
export function buildTrialLineageChain(
	rawRecords: readonly TrialRecordInput[],
	rawTargetRunId: string,
): TrialLineageChainResult {
	const records = z.array(TrialRecordSchema).parse(rawRecords);
	const targetRunId = TrialRunIdSchema.parse(rawTargetRunId);
	const { byId, duplicateRunIds } = indexRecordsByRunId(records);

	if (duplicateRunIds.length > 0) {
		return {
			status: "duplicate_run_id",
			targetRunId,
			chain: [],
			missingParentId: null,
			cycleRunIds: [],
			duplicateRunIds,
		};
	}

	const visitedIndex = new Map<string, number>();
	const walked: TrialRecord[] = [];
	let currentId: string | null = targetRunId;

	while (currentId !== null) {
		const cycleStart = visitedIndex.get(currentId);
		if (cycleStart !== undefined) {
			const cycleRunIds = [
				...new Set(walked.slice(cycleStart).map((r) => r.runId)),
			].sort(compareAscii);
			return {
				status: "cycle_detected",
				targetRunId,
				chain: [...walked].reverse(),
				missingParentId: null,
				cycleRunIds,
				duplicateRunIds: [],
			};
		}
		const record = byId.get(currentId);
		if (!record) {
			if (walked.length === 0) {
				return {
					status: "not_found",
					targetRunId,
					chain: [],
					missingParentId: null,
					cycleRunIds: [],
					duplicateRunIds: [],
				};
			}
			return {
				status: "missing_parent",
				targetRunId,
				chain: [...walked].reverse(),
				missingParentId: currentId,
				cycleRunIds: [],
				duplicateRunIds: [],
			};
		}
		visitedIndex.set(currentId, walked.length);
		walked.push(record);
		currentId = record.parentTrialId;
	}

	return {
		status: "ok",
		targetRunId,
		chain: [...walked].reverse(),
		missingParentId: null,
		cycleRunIds: [],
		duplicateRunIds: [],
	};
}

/**
 * Deterministically summarize trial history, compute budget exhaustion across all configured
 * limits, and pick the best direction-only `advance_to_paper` candidate (if any).
 * Throws `RangeError` if duplicate `runId` values are present so budgets are never double-counted.
 */
export function summarizeTrialHistory(
	rawRecords: readonly TrialRecordInput[],
	rawBudget: TrialBudget,
): TrialHistorySummary {
	const records = z.array(TrialRecordSchema).parse(rawRecords);
	const budget = TrialBudgetSchema.parse(rawBudget);
	const { duplicateRunIds } = indexRecordsByRunId(records);
	if (duplicateRunIds.length > 0) {
		throw new RangeError(
			`Duplicate runId(s) in trial history: ${duplicateRunIds.join(", ")}`,
		);
	}

	const ordered = [...records].sort(compareRecordsChronologically);
	let running = 0;
	let done = 0;
	let failed = 0;
	let stopped = 0;
	let totalWallSeconds = 0;
	let missingDurationCount = 0;
	const uniquePatches = new Set<string>();
	const eligible: Array<TrialRecord & { readonly relativeDelta: number }> = [];

	for (const record of ordered) {
		if (record.status === "running") running += 1;
		else if (record.status === "done") done += 1;
		else if (record.status === "failed") failed += 1;
		else stopped += 1;

		if (record.durationSeconds === null) {
			missingDurationCount += 1;
		} else {
			totalWallSeconds += record.durationSeconds;
		}
		if (record.patchSha256 !== null) {
			uniquePatches.add(record.patchSha256);
		}
		const reading = record.developmentReading;
		if (
			record.status === "done" &&
			reading !== null &&
			reading.verdict === "advance_to_paper" &&
			reading.refusalReasons.length === 0 &&
			reading.relativeDelta !== null &&
			Number.isFinite(reading.relativeDelta)
		) {
			eligible.push({ ...record, relativeDelta: reading.relativeDelta });
		}
	}

	const total = ordered.length;
	const uniquePatchCount = uniquePatches.size;
	const budgetReasons: TrialBudgetReason[] = [];
	if (total >= budget.maxTrials) budgetReasons.push("max_trials");
	if (totalWallSeconds >= budget.maxWallSeconds) {
		budgetReasons.push("max_wall_seconds");
	}
	if (
		budget.maxUniquePatches !== undefined &&
		uniquePatchCount >= budget.maxUniquePatches
	) {
		budgetReasons.push("max_unique_patches");
	}
	budgetReasons.sort(compareAscii);

	eligible.sort((a, b) => {
		const deltaDiff = b.relativeDelta - a.relativeDelta;
		if (deltaDiff !== 0) return deltaDiff;
		return compareAscii(a.runId, b.runId);
	});

	const winner = eligible[0];
	const winnerReading = winner?.developmentReading ?? null;
	const winnerAbsChalNet =
		winnerReading && winnerReading.absoluteChallengerNet !== null
			? round6(winnerReading.absoluteChallengerNet)
			: null;
	const winnerStillNegative = winnerReading
		? winnerAbsChalNet !== null
			? winnerAbsChalNet < 0
			: winnerReading.challengerStillNegative
		: null;
	const winnerNegNote =
		winnerStillNegative === true
			? " Challenger absolute net remains negative; relative improvement is not profitability."
			: winnerStillNegative === null
				? " Challenger absolute net is unconfirmed; relative improvement is not profitability."
				: "";
	const bestCandidate: TrialBestCandidate | null =
		winner && winnerReading
			? {
					runId: winner.runId,
					manifestSha256: winner.manifestSha256,
					patchSha256: winner.patchSha256,
					commitSha: winner.commitSha,
					relativeDelta: round6(winner.relativeDelta),
					absoluteReferenceNet:
						winnerReading.absoluteReferenceNet === null
							? null
							: round6(winnerReading.absoluteReferenceNet),
					absoluteChallengerNet: winnerAbsChalNet,
					challengerStillNegative: winnerStillNegative,
					coverage: round6(winnerReading.coverage),
					bindingCount: Object.is(winnerReading.bindingCount, -0)
						? 0
						: winnerReading.bindingCount,
					note: `${REPLAY_DIRECTION_NOTE}${winnerNegNote}`,
				}
			: null;

	const missingDurationNote =
		missingDurationCount > 0
			? ` (${missingDurationCount} trial(s) missing durationSeconds; wall time is a lower bound.)`
			: "";
	return {
		total,
		running,
		done,
		failed,
		stopped,
		totalWallSeconds,
		missingDurationCount,
		uniquePatchCount,
		budgetExhausted: budgetReasons.length > 0,
		budgetReasons,
		orderedRunIds: ordered.map((r) => r.runId),
		bestCandidate,
		note: `${REPLAY_DIRECTION_NOTE} Budget exhausted: ${budgetReasons.length > 0 ? budgetReasons.join(", ") : "no"}.${missingDurationNote}`,
	};
}

/**
 * Pure fail-closed parent-to-child comparison producing structured feedback for the next trial.
 * Returns `null` deltas (never `0`) whenever either trial is incomplete, refused, or lacks
 * the corresponding numeric field. Callers requiring verified ancestry linkage should check
 * `buildTrialLineageChain` first (`child.parentTrialId` is not asserted here).
 */
export function composeNextTrialFeedback(
	rawParentRecord: TrialRecordInput,
	rawChildRecord: TrialRecordInput,
): TrialFeedbackResult {
	const parent = TrialRecordSchema.parse(rawParentRecord);
	const child = TrialRecordSchema.parse(rawChildRecord);
	const base = {
		parentRunId: parent.runId,
		childRunId: child.runId,
		changedComponent: child.changedComponent,
		lossTerm: child.lossTerm,
	};

	const parentReading = parent.developmentReading;
	const childReading = child.developmentReading;
	if (
		parent.status !== "done" ||
		child.status !== "done" ||
		parentReading === null ||
		childReading === null
	) {
		return {
			outcome: "incomplete",
			...base,
			refusalReasons: [],
			relativeDeltaVsParent: null,
			childAbsoluteNet: null,
			referenceBaselineMismatch: false,
			settledNetDelta: null,
			pairCostDelta: null,
			unmatchedExposureDelta: null,
			faultsDelta: null,
			coverageDelta: null,
			summary: `Incomplete comparison (${parent.runId} status=${parent.status} reading=${parentReading ? "present" : "missing"}, ${child.runId} status=${child.status} reading=${childReading ? "present" : "missing"}); deltas withheld as null.`,
		};
	}

	if (
		parentReading.verdict === "unavailable" ||
		childReading.verdict === "unavailable" ||
		parentReading.refusalReasons.length > 0 ||
		childReading.refusalReasons.length > 0
	) {
		const refusalReasons = uniqueSortedRefusals([
			...parentReading.refusalReasons,
			...childReading.refusalReasons,
		]);
		return {
			outcome: "refused",
			...base,
			refusalReasons,
			relativeDeltaVsParent: null,
			childAbsoluteNet: null,
			referenceBaselineMismatch: false,
			settledNetDelta: null,
			pairCostDelta: null,
			unmatchedExposureDelta: null,
			faultsDelta: null,
			coverageDelta: null,
			summary: `Refused comparison (${refusalReasons.join(", ") || "unavailable"}); deltas withheld as null.`,
		};
	}

	if (
		parentReading.relativeDelta === null ||
		childReading.relativeDelta === null ||
		parentReading.absoluteChallengerNet === null ||
		childReading.absoluteChallengerNet === null
	) {
		return {
			outcome: "incomplete",
			...base,
			refusalReasons: [],
			relativeDeltaVsParent: null,
			childAbsoluteNet: null,
			referenceBaselineMismatch: false,
			settledNetDelta: null,
			pairCostDelta: null,
			unmatchedExposureDelta: null,
			faultsDelta: null,
			coverageDelta: null,
			summary:
				"Incomplete comparison: missing numeric reading fields; deltas withheld as null.",
		};
	}

	const relativeDeltaVsParent = round6(
		childReading.relativeDelta - parentReading.relativeDelta,
	);
	const childAbsNet = round6(childReading.absoluteChallengerNet);
	const parentRefNet = parentReading.absoluteReferenceNet;
	const childRefNet = childReading.absoluteReferenceNet;
	const referenceBaselineMismatch =
		parentRefNet !== null &&
		childRefNet !== null &&
		Number.isFinite(parentRefNet) &&
		Number.isFinite(childRefNet) &&
		Math.abs(parentRefNet - childRefNet) > 1e-6;
	const outcome: TrialFeedbackOutcome =
		relativeDeltaVsParent > 0
			? childAbsNet >= 0
				? "improved_positive"
				: "improved_but_still_negative"
			: relativeDeltaVsParent < 0
				? "regressed"
				: "flat";

	const settledNetDelta = nullableDelta(
		parentReading.countermetrics?.settledNet ?? null,
		childReading.countermetrics?.settledNet ?? null,
	);
	const pairCostDelta = nullableDelta(
		parentReading.countermetrics?.pairCost ?? null,
		childReading.countermetrics?.pairCost ?? null,
	);
	const unmatchedExposureDelta = nullableDelta(
		parentReading.countermetrics?.unmatchedExposure ?? null,
		childReading.countermetrics?.unmatchedExposure ?? null,
	);
	const faultsDelta = nullableDelta(
		parent.faults ?? null,
		child.faults ?? null,
	);
	const coverageDelta = round6(childReading.coverage - parentReading.coverage);

	const negativityNote =
		outcome === "improved_but_still_negative"
			? " Child absolute net remains negative; relative improvement is not profitability."
			: "";
	const baselineNote =
		referenceBaselineMismatch && parentRefNet !== null && childRefNet !== null
			? ` Warning: reference baselines differ (parentRef=${round6(parentRefNet)}, childRef=${round6(childRefNet)}); relativeDeltaVsParent compares against differing reference baselines.`
			: "";
	return {
		outcome,
		...base,
		refusalReasons: [],
		relativeDeltaVsParent,
		childAbsoluteNet: childAbsNet,
		referenceBaselineMismatch,
		settledNetDelta,
		pairCostDelta,
		unmatchedExposureDelta,
		faultsDelta,
		coverageDelta,
		summary: `Trial ${child.runId} vs parent ${parent.runId} (${child.changedComponent ?? "unspecified"}/${child.lossTerm ?? "unspecified"}): ${outcome} (relativeDeltaVsParent=${relativeDeltaVsParent}, coverageDelta=${coverageDelta}).${negativityNote}${baselineNote} ${REPLAY_DIRECTION_NOTE}`,
	};
}
