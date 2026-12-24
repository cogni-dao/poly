// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/backtest/evaluator`
 * Purpose: Pure, zero-I/O, deterministic lineage-refusing evaluator separating the three
 *   readings required by `poly-rsi-mvp` (M3b, `task.1791071269`): development replay, paired
 *   paper verdict, and live economic qualification.
 * Scope: Zod v4 schemas and pure evaluation functions only. No I/O, no clocks, no env, no DB,
 *   no bootstrap/adapter imports, no writes to `contract.ts` or sandbox launchers.
 * Invariants:
 *   - REPLAY_CHOOSES_NEVER_JUDGES: `evaluateDevelopmentReading` can only emit
 *     `"advance_to_paper" | "reject" | "unavailable"`, never `"keep"` or `"promote"`.
 *   - UNKNOWN_REFUSES: every missing, truncated, faulted, mismatched, unproven, or
 *     under-sampled input returns `"unavailable"` with typed `refusalReasons`, never `0`.
 *     Aggregate P&L is never substituted for missing per-condition rows.
 *   - MODE_ISOLATED: each reading refuses inputs from any other mode via `"mode_mismatch"`,
 *     and live evaluation refuses `mixedModes === true` so simulated P&L never enters DAO KPIs.
 *   - RELATIVE_VS_ABSOLUTE_SEPARATE: development and paired paper readings always report
 *     `relativeDelta`, `absoluteReferenceNet`, `absoluteChallengerNet`, and
 *     `challengerStillNegative` (`absoluteChallengerNet < 0`) separately.
 *   - ZERO_IO_DETERMINISTIC: identical inputs always produce byte-identical outputs.
 * Links: https://poly.cognidao.org/knowledge/poly-rsi-mvp,
 *   https://poly.cognidao.org/knowledge/poly-algo-experiments,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist,
 *   work/items/task.1791071269
 * @public
 */

import { z } from "zod";

/** Default paired-paper minimum settled markets (first-look floor in `quant-proof-checklist`). */
export const DEFAULT_PAPER_MIN_SETTLED_MARKETS = 30;
/** Default live out-of-sample minimum resolved markets (`quant-proof-checklist` sample row). */
export const DEFAULT_LIVE_MIN_SETTLED_MARKETS = 100;
/** Default `z` threshold for one-sided N=1 significance (`quant-proof-checklist`: 1.64). */
export const DEFAULT_PAPER_Z_THRESHOLD = 1.64;
/** `poly-algo-experiments` DROP factor for 80% power (`Δ + 0.84 × SE < r_min`). */
export const PAPER_DROP_SE_MULTIPLIER = 0.84;

export const EvaluatorRefusalReasonSchema = z.enum([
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
export type EvaluatorRefusalReason = z.infer<
	typeof EvaluatorRefusalReasonSchema
>;

export const TradingModeSchema = z.enum(["development", "paper", "live"]);
export type TradingMode = z.infer<typeof TradingModeSchema>;

const NonEmptyTextSchema = z.string().trim().min(1);

export const DevelopmentCountermetricsSchema = z.strictObject({
	pairCost: z.number().finite().nullable(),
	unmatchedExposure: z.number().finite().nullable(),
	settledNet: z.number().finite().nullable(),
});
export type DevelopmentCountermetrics = z.infer<
	typeof DevelopmentCountermetricsSchema
>;

export const DevelopmentReadingInputSchema = z.strictObject({
	mode: TradingModeSchema,
	referenceManifestSha256: NonEmptyTextSchema,
	challengerManifestSha256: NonEmptyTextSchema,
	faults: z.number().int().min(0).finite(),
	coverage: z.number().min(0).max(1).finite(),
	bindingCount: z.number().int().min(0).finite(),
	referenceNet: z.number().finite(),
	challengerNet: z.number().finite(),
	countermetrics: DevelopmentCountermetricsSchema,
	minBindingCount: z.number().int().positive().finite().default(1),
	minCoverage: z.number().gt(0).max(1).finite().optional(),
	minDelta: z.number().finite().default(0),
});
export type DevelopmentReadingInput = z.input<
	typeof DevelopmentReadingInputSchema
>;

export const DevelopmentVerdictSchema = z.enum([
	"advance_to_paper",
	"reject",
	"unavailable",
]);
export type DevelopmentVerdict = z.infer<typeof DevelopmentVerdictSchema>;

export interface DevelopmentReadingResult {
	readonly reading: "development";
	readonly verdict: DevelopmentVerdict;
	readonly refusalReasons: readonly EvaluatorRefusalReason[];
	readonly relativeDelta: number | null;
	readonly absoluteReferenceNet: number;
	readonly absoluteChallengerNet: number;
	readonly challengerStillNegative: boolean;
	readonly bindingCount: number;
	readonly coverage: number;
	readonly countermetrics: DevelopmentCountermetrics;
	readonly note: string;
}

export const ArmLineageSchema = z.strictObject({
	algorithmVersionId: NonEmptyTextSchema.nullable().optional(),
	configHash: NonEmptyTextSchema.nullable().optional(),
	entryConfigHash: NonEmptyTextSchema.nullable().optional(),
});
export type ArmLineage = z.infer<typeof ArmLineageSchema>;

export const ConditionNetRowSchema = z.strictObject({
	conditionId: NonEmptyTextSchema,
	netUsd: z.number().finite(),
	settled: z.boolean(),
	eventKey: NonEmptyTextSchema.optional(),
	fills: z.number().int().min(0).finite().optional(),
	placedOrders: z.number().int().min(0).finite().optional(),
});
export type ConditionNetRow = z.infer<typeof ConditionNetRowSchema>;

export const PairedPaperReadingInputSchema = z.strictObject({
	mode: TradingModeSchema,
	lineageComplete: z.boolean(),
	referenceLineage: ArmLineageSchema,
	challengerLineage: ArmLineageSchema,
	lookbackTruncated: z.boolean(),
	twinFidelityPassed: z.boolean(),
	referenceConditions: z.array(ConditionNetRowSchema),
	challengerConditions: z.array(ConditionNetRowSchema),
	/** Accepted only to verify aggregate P&L is never substituted for missing condition rows. */
	aggregateReferenceNetUsd: z.number().finite().optional(),
	aggregateChallengerNetUsd: z.number().finite().optional(),
	minSettledMarkets: z
		.number()
		.int()
		.positive()
		.finite()
		.default(DEFAULT_PAPER_MIN_SETTLED_MARKETS),
	rMin: z.number().min(0).finite().default(0),
	zThreshold: z.number().positive().finite().default(DEFAULT_PAPER_Z_THRESHOLD),
});
export type PairedPaperReadingInput = z.input<
	typeof PairedPaperReadingInputSchema
>;

export const PairedPaperVerdictSchema = z.enum([
	"keep",
	"drop",
	"inconclusive",
	"unavailable",
]);
export type PairedPaperVerdict = z.infer<typeof PairedPaperVerdictSchema>;

export interface PairedPaperReadingResult {
	readonly reading: "paper";
	readonly verdict: PairedPaperVerdict;
	readonly refusalReasons: readonly EvaluatorRefusalReason[];
	readonly relativeDelta: number | null;
	readonly absoluteReferenceNet: number | null;
	readonly absoluteChallengerNet: number | null;
	readonly challengerStillNegative: boolean | null;
	readonly settledMarkets: number;
	readonly pairedConditions: number;
	readonly meanDeltaPerCondition: number | null;
	readonly seDeltaPerCondition: number | null;
	readonly meanDeltaWithoutTop3: number | null;
	readonly note: string;
}

export const LiveReadingInputSchema = z.strictObject({
	mode: TradingModeSchema,
	mixedModes: z.boolean(),
	lineageComplete: z.boolean(),
	lookbackTruncated: z.boolean(),
	settledMarkets: z.number().int().min(0).finite(),
	absoluteNet: z.number().finite(),
	minSettledMarkets: z
		.number()
		.int()
		.positive()
		.finite()
		.default(DEFAULT_LIVE_MIN_SETTLED_MARKETS),
	rMin: z.number().min(0).finite().default(0),
});
export type LiveReadingInput = z.input<typeof LiveReadingInputSchema>;

export const LiveVerdictSchema = z.enum([
	"qualified",
	"negative",
	"unavailable",
]);
export type LiveVerdict = z.infer<typeof LiveVerdictSchema>;

export interface LiveReadingResult {
	readonly reading: "live";
	readonly verdict: LiveVerdict;
	readonly refusalReasons: readonly EvaluatorRefusalReason[];
	readonly absoluteNet: number | null;
	readonly settledMarkets: number;
	readonly netPerMarket: number | null;
	readonly note: string;
}

const round6 = (n: number): number => {
	const rounded = Math.round(n * 1e6) / 1e6;
	return Object.is(rounded, -0) ? 0 : rounded;
};

function hasCompleteLineage(lineage: ArmLineage): boolean {
	return Boolean(
		lineage.algorithmVersionId && lineage.configHash && lineage.entryConfigHash,
	);
}

function uniqueSortedRefusals(
	reasons: readonly EvaluatorRefusalReason[],
): EvaluatorRefusalReason[] {
	return [...new Set(reasons)].sort();
}

function mean(values: readonly number[]): number {
	let sum = 0;
	for (const v of values) sum += v;
	return sum / values.length;
}

function sampleStandardError(values: readonly number[]): number | null {
	if (values.length < 2) return null;
	const avg = mean(values);
	let sq = 0;
	for (const v of values) {
		const d = v - avg;
		sq += d * d;
	}
	return Math.sqrt(sq / (values.length - 1) / values.length);
}

function meanWithoutTop3(values: readonly number[]): number | null {
	if (values.length <= 3) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return mean(sorted.slice(0, sorted.length - 3));
}

function buildConditionMap(
	rows: readonly ConditionNetRow[],
): Map<string, ConditionNetRow> | null {
	const map = new Map<string, ConditionNetRow>();
	for (const row of rows) {
		if (map.has(row.conditionId)) return null;
		map.set(row.conditionId, row);
	}
	return map;
}

/**
 * Evaluate a direction-only development replay reading (`poly-rsi-mvp` §Three distinct readings).
 * Never emits `"keep"` or `"promote"`.
 */
export function evaluateDevelopmentReading(
	rawInput: DevelopmentReadingInput,
): DevelopmentReadingResult {
	const input = DevelopmentReadingInputSchema.parse(rawInput);
	const refusals: EvaluatorRefusalReason[] = [];

	if (input.mode !== "development") refusals.push("mode_mismatch");
	if (input.referenceManifestSha256 !== input.challengerManifestSha256) {
		refusals.push("manifest_mismatch");
	}
	if (input.faults > 0) refusals.push("replay_faults_present");
	if (
		input.coverage <= 0 ||
		(input.minCoverage !== undefined && input.coverage < input.minCoverage)
	) {
		refusals.push("insufficient_coverage");
	}

	const refusalReasons = uniqueSortedRefusals(refusals);
	const challengerStillNegative = input.challengerNet < 0;
	if (refusalReasons.length > 0) {
		return {
			reading: "development",
			verdict: "unavailable",
			refusalReasons,
			relativeDelta: null,
			absoluteReferenceNet: round6(input.referenceNet),
			absoluteChallengerNet: round6(input.challengerNet),
			challengerStillNegative,
			bindingCount: input.bindingCount,
			coverage: round6(input.coverage),
			countermetrics: input.countermetrics,
			note: `Development replay unavailable (${refusalReasons.join(", ")}); replay selects candidates for paper only and never judges or promotes.`,
		};
	}

	const relativeDelta = round6(input.challengerNet - input.referenceNet);
	const advances =
		relativeDelta > input.minDelta &&
		input.bindingCount >= input.minBindingCount;
	const negativityNote = challengerStillNegative
		? " Challenger absolute net remains negative; relative improvement is not profitability."
		: "";
	return {
		reading: "development",
		verdict: advances ? "advance_to_paper" : "reject",
		refusalReasons: [],
		relativeDelta,
		absoluteReferenceNet: round6(input.referenceNet),
		absoluteChallengerNet: round6(input.challengerNet),
		challengerStillNegative,
		bindingCount: input.bindingCount,
		coverage: round6(input.coverage),
		countermetrics: input.countermetrics,
		note: `Development replay is direction-only (never keep/promote): ${advances ? "advance_to_paper" : "reject"}.${negativityNote}`,
	};
}

/**
 * Evaluate a canonical paired-paper reading (`poly-rsi-mvp`, `poly-algo-experiments`).
 * Never substitutes aggregate P&L for missing per-condition rows.
 */
export function evaluatePairedPaperReading(
	rawInput: PairedPaperReadingInput,
): PairedPaperReadingResult {
	const input = PairedPaperReadingInputSchema.parse(rawInput);
	const refusals: EvaluatorRefusalReason[] = [];

	if (input.mode !== "paper") refusals.push("mode_mismatch");
	if (
		!input.lineageComplete ||
		!hasCompleteLineage(input.referenceLineage) ||
		!hasCompleteLineage(input.challengerLineage)
	) {
		refusals.push("missing_lineage");
	}
	if (input.lookbackTruncated) refusals.push("lookback_truncated");
	if (!input.twinFidelityPassed) refusals.push("fidelity_unproven");

	let pairedSettled: Array<{
		conditionId: string;
		refNet: number;
		chalNet: number;
	}> = [];
	let pairedConditions = 0;

	if (
		input.referenceConditions.length === 0 ||
		input.challengerConditions.length === 0
	) {
		refusals.push("missing_per_condition_rows");
	} else {
		const refMap = buildConditionMap(input.referenceConditions);
		const chalMap = buildConditionMap(input.challengerConditions);
		if (!refMap || !chalMap || refMap.size !== chalMap.size) {
			refusals.push("unmatched_opportunity_set");
		} else {
			const sortedIds = [...refMap.keys()].sort();
			let matched = true;
			for (const cid of sortedIds) {
				const refRow = refMap.get(cid);
				const chalRow = chalMap.get(cid);
				if (!refRow || !chalRow || refRow.settled !== chalRow.settled) {
					matched = false;
					break;
				}
				if (refRow.settled) {
					pairedSettled.push({
						conditionId: cid,
						refNet: refRow.netUsd,
						chalNet: chalRow.netUsd,
					});
				}
			}
			if (!matched) {
				refusals.push("unmatched_opportunity_set");
				pairedSettled = [];
			} else {
				pairedConditions = sortedIds.length;
			}
		}
	}

	if (
		pairedSettled.length < input.minSettledMarkets &&
		!refusals.includes("missing_per_condition_rows") &&
		!refusals.includes("unmatched_opportunity_set")
	) {
		refusals.push("insufficient_settled_markets");
	}

	const refusalReasons = uniqueSortedRefusals(refusals);
	if (refusalReasons.length > 0) {
		return {
			reading: "paper",
			verdict: "unavailable",
			refusalReasons,
			relativeDelta: null,
			absoluteReferenceNet: null,
			absoluteChallengerNet: null,
			challengerStillNegative: null,
			settledMarkets: pairedSettled.length,
			pairedConditions,
			meanDeltaPerCondition: null,
			seDeltaPerCondition: null,
			meanDeltaWithoutTop3: null,
			note: `Paired paper reading unavailable (${refusalReasons.join(", ")}); aggregate P&L is never substituted for missing per-condition rows.`,
		};
	}

	let refTotal = 0;
	let chalTotal = 0;
	const deltas: number[] = [];
	for (const pair of pairedSettled) {
		refTotal += pair.refNet;
		chalTotal += pair.chalNet;
		deltas.push(pair.chalNet - pair.refNet);
	}
	const absoluteReferenceNet = round6(refTotal);
	const absoluteChallengerNet = round6(chalTotal);
	const relativeDelta = round6(chalTotal - refTotal);
	const challengerStillNegative = absoluteChallengerNet < 0;
	const meanDelta = mean(deltas);
	const seDelta = sampleStandardError(deltas);
	const withoutTop3 = meanWithoutTop3(deltas);

	const dropPasses =
		meanDelta <= 0 &&
		(seDelta === null ||
			meanDelta + PAPER_DROP_SE_MULTIPLIER * seDelta < input.rMin);
	const sigPasses =
		seDelta === null
			? meanDelta > 0
			: seDelta === 0
				? meanDelta > 0
				: meanDelta / seDelta >= input.zThreshold;
	const keepPasses =
		meanDelta >= input.rMin &&
		sigPasses &&
		withoutTop3 !== null &&
		withoutTop3 > 0;

	const verdict: PairedPaperVerdict = dropPasses
		? "drop"
		: keepPasses
			? "keep"
			: "inconclusive";
	const negativityNote = challengerStillNegative
		? " Challenger absolute net remains negative; a relative win over a losing reference is not profitability."
		: "";
	return {
		reading: "paper",
		verdict,
		refusalReasons: [],
		relativeDelta,
		absoluteReferenceNet,
		absoluteChallengerNet,
		challengerStillNegative,
		settledMarkets: pairedSettled.length,
		pairedConditions,
		meanDeltaPerCondition: round6(meanDelta),
		seDeltaPerCondition: seDelta === null ? null : round6(seDelta),
		meanDeltaWithoutTop3: withoutTop3 === null ? null : round6(withoutTop3),
		note: `Paired paper verdict: ${verdict} (n=${pairedSettled.length}, min=${input.minSettledMarkets}, rMin=${input.rMin}).${negativityNote}`,
	};
}

/**
 * Evaluate a live economic qualification reading (`quant-proof-checklist`).
 * Refuses `paper`, `development`, and `mixedModes === true` so simulated P&L never enters DAO KPIs.
 */
export function evaluateLiveReading(
	rawInput: LiveReadingInput,
): LiveReadingResult {
	const input = LiveReadingInputSchema.parse(rawInput);
	const refusals: EvaluatorRefusalReason[] = [];

	if (input.mode !== "live" || input.mixedModes) {
		refusals.push("mode_mismatch");
	}
	if (!input.lineageComplete) refusals.push("missing_lineage");
	if (input.lookbackTruncated) refusals.push("lookback_truncated");
	if (input.settledMarkets < input.minSettledMarkets) {
		refusals.push("insufficient_settled_markets");
	}

	const refusalReasons = uniqueSortedRefusals(refusals);
	if (refusalReasons.length > 0) {
		return {
			reading: "live",
			verdict: "unavailable",
			refusalReasons,
			absoluteNet: null,
			settledMarkets: input.settledMarkets,
			netPerMarket: null,
			note: `Live reading unavailable (${refusalReasons.join(", ")}); simulated paper/development P&L never enters live DAO profit.`,
		};
	}

	const absoluteNet = round6(input.absoluteNet);
	const netPerMarket = round6(absoluteNet / input.settledMarkets);
	const qualified = absoluteNet > 0 && netPerMarket >= input.rMin;
	return {
		reading: "live",
		verdict: qualified ? "qualified" : "negative",
		refusalReasons: [],
		absoluteNet,
		settledMarkets: input.settledMarkets,
		netPerMarket,
		note: `Live reading ${qualified ? "qualified" : "negative"} across ${input.settledMarkets} settled markets (min=${input.minSettledMarkets}, quant-proof-checklist).`,
	};
}
