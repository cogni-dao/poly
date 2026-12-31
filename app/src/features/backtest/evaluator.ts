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
 *     under-sampled input returns `"unavailable"` with typed `refusalReasons`, never `0`
 *     and never leaks untrusted P&L or countermetrics. Aggregate P&L is never substituted
 *     for missing per-condition rows.
 *   - MODE_ISOLATED: each reading refuses inputs from any other mode via `"mode_mismatch"`,
 *     and live evaluation refuses `mixedModes === true` so simulated P&L never enters DAO KPIs.
 *   - EVENT_GROUPED_AND_MULTI_TESTED: paired paper aggregates correlated conditions per
 *     `eventKey` (`poly-algo-experiments`), requires `>= 50` paired events for `"keep"`,
 *     requires explicit `rMin`, checks both time halves (`odd middle -> first half`), and
 *     applies Bonferroni multiple-testing `Φ⁻¹(1 - 0.05 / N)` on both paired paper and live.
 *   - RELATIVE_VS_ABSOLUTE_SEPARATE: development and paired paper readings always report
 *     `relativeDelta`, `absoluteReferenceNet`, `absoluteChallengerNet`, and
 *     `challengerStillNegative` (evaluated against the rounded value `< 0`) separately.
 *   - ZERO_IO_DETERMINISTIC: identical inputs always produce byte-identical outputs.
 * Links: https://poly.cognidao.org/knowledge/poly-rsi-mvp,
 *   https://poly.cognidao.org/knowledge/poly-algo-experiments,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist,
 *   work/items/task.1791071269
 * @public
 */

import { z } from "zod";
import {
	computeEventQuantMetrics,
	type QuantEvaluationMetrics,
} from "./quant-metrics";

/** Paired-paper `KEEP` floor (`poly-algo-experiments` & `quant-proof-checklist` hosted paper arm). */
export const DEFAULT_PAPER_MIN_SETTLED_EVENTS = 50;
/** Paired-paper Gate 3 arm fill floor (`poly-algo-experiments`). */
export const DEFAULT_PAPER_MIN_FILLS = 150;
/** Default live out-of-sample minimum resolved independent events/markets (`quant-proof-checklist`). */
export const DEFAULT_LIVE_MIN_SETTLED_MARKETS = 100;
/** Default `z` threshold for one-sided N=1 significance (`quant-proof-checklist`: 1.64). */
export const DEFAULT_PAPER_Z_THRESHOLD = 1.64;
/** `quant-proof-checklist` level-2 canary `z` floor. */
export const DEFAULT_LIVE_CANARY_Z = 2;
/** `quant-proof-checklist` level-3 `z` floor. */
export const DEFAULT_LIVE_LEVEL3_Z = 3;
/** `poly-algo-experiments` DROP factor for 80% power (`Δ + 0.84 × SE < r_min`). */
export const PAPER_DROP_SE_MULTIPLIER = 0.84;
/** Family-wise one-sided significance level for Bonferroni `0.05 / N`. */
export const BONFERRONI_ALPHA = 0.05;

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

export const LiveProofLevelSchema = z.enum(["canary", "level3"]);
export type LiveProofLevel = z.infer<typeof LiveProofLevelSchema>;

const NonEmptyTextSchema = z.string().trim().min(1);
const NormalizedIdSchema = NonEmptyTextSchema.transform((s) => s.toLowerCase());
const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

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
	referenceManifestSha256: Sha256HexSchema,
	challengerManifestSha256: Sha256HexSchema,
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
	readonly absoluteReferenceNet: number | null;
	readonly absoluteChallengerNet: number | null;
	readonly challengerStillNegative: boolean | null;
	readonly bindingCount: number;
	readonly coverage: number;
	readonly countermetrics: DevelopmentCountermetrics | null;
	readonly note: string;
}

export const ArmLineageSchema = z.strictObject({
	algorithmVersionId: NonEmptyTextSchema.nullable().optional(),
	configHash: NonEmptyTextSchema.nullable().optional(),
	entryConfigHash: NonEmptyTextSchema.nullable().optional(),
});
export type ArmLineage = z.infer<typeof ArmLineageSchema>;

export const ConditionNetRowSchema = z.strictObject({
	conditionId: NormalizedIdSchema,
	eventKey: NormalizedIdSchema,
	netUsd: z.number().finite(),
	settled: z.boolean(),
	settledAtMs: z.number().int().min(0).finite().optional(),
	fills: z.number().int().min(0).finite().optional(),
	placedOrders: z.number().int().min(0).finite().optional(),
});
export type ConditionNetRow = z.input<typeof ConditionNetRowSchema>;
type NormalizedConditionNetRow = z.infer<typeof ConditionNetRowSchema>;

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
	minSettledEvents: z
		.number()
		.int()
		.positive()
		.finite()
		.default(DEFAULT_PAPER_MIN_SETTLED_EVENTS),
	/** Optional override for Gate 3 arm fill floor (defaults to 150 when fills are provided). */
	minFills: z.number().int().positive().finite().optional(),
	/** Pre-registered minimum economically meaningful delta (`quant-proof-checklist`: never defaulted). */
	rMin: z.number().min(0).finite(),
	zThreshold: z.number().positive().finite().default(DEFAULT_PAPER_Z_THRESHOLD),
	/** Number of hypotheses/trials `N` tested (`bonferroniZ(N) = Φ⁻¹(1 - 0.05 / N)`). */
	trialCount: z.number().int().positive().finite().default(1),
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

export type TimeHalfOrder = "settled_at_ms" | "event_key";

export interface PairedPaperReadingResult {
	readonly reading: "paper";
	readonly verdict: PairedPaperVerdict;
	readonly refusalReasons: readonly EvaluatorRefusalReason[];
	readonly relativeDelta: number | null;
	readonly absoluteReferenceNet: number | null;
	readonly absoluteChallengerNet: number | null;
	readonly challengerStillNegative: boolean | null;
	readonly pairedEvents: number;
	readonly settledMarkets: number;
	readonly pairedConditions: number;
	readonly referenceFills: number | null;
	readonly challengerFills: number | null;
	readonly meanDeltaPerEvent: number | null;
	readonly seDeltaPerEvent: number | null;
	readonly tStat: number | null;
	readonly effectiveZThreshold: number;
	readonly meanDeltaWithoutTop3: number | null;
	readonly firstHalfMeanDelta: number | null;
	readonly secondHalfMeanDelta: number | null;
	readonly timeHalfOrder: TimeHalfOrder | null;
	readonly quantMetrics: QuantEvaluationMetrics | null;
	readonly note: string;
}

export const LiveEventSummarySchema = z.strictObject({
	meanEventDelta: z.number().finite(),
	seEventDelta: z.number().min(0).finite(),
	eventCount: z.number().int().min(0).finite(),
});
export type LiveEventSummary = z.infer<typeof LiveEventSummarySchema>;

export const LiveReadingInputSchema = z
	.strictObject({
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
		/** Pre-registered minimum economically meaningful net per market (`quant-proof-checklist`). */
		rMin: z.number().min(0).finite(),
		level: LiveProofLevelSchema.default("canary"),
		zThreshold: z.number().positive().finite().optional(),
		trialCount: z.number().int().positive().finite().default(1),
		eventNets: z.array(z.number().finite()).optional(),
		eventSummary: LiveEventSummarySchema.optional(),
	})
	.refine((v) => !(v.eventNets !== undefined && v.eventSummary !== undefined), {
		message: "Provide either eventNets or eventSummary, not both.",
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
	readonly level: LiveProofLevel;
	readonly absoluteNet: number | null;
	readonly settledMarkets: number;
	readonly eventCount: number | null;
	readonly netPerMarket: number | null;
	readonly meanEventDelta: number | null;
	readonly seEventDelta: number | null;
	readonly tStat: number | null;
	readonly effectiveZThreshold: number;
	readonly quantMetrics: QuantEvaluationMetrics | null;
	readonly note: string;
}

const round6 = (n: number): number => {
	const rounded = Math.round(n * 1e6) / 1e6;
	return Object.is(rounded, -0) ? 0 : rounded;
};

function compareAscii(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Peter John Acklam's rational approximation for the upper-tail inverse standard normal CDF,
 * parameterized by `tail = 0.05 / N` so `1 - (1 - tail)` never loses precision for large `N`.
 * Accurate to `< 6e-9` across `N = 1 .. 1e5` (`N=1: 1.644854`, `N=10: 2.575829`, `N=20: 2.807034`).
 */
export function bonferroniZ(trialCount: number): number {
	if (!Number.isInteger(trialCount) || trialCount < 1) {
		throw new RangeError(
			`trialCount must be a positive integer, got ${trialCount}`,
		);
	}
	const tail = BONFERRONI_ALPHA / trialCount;
	const pLow = 0.02425;
	if (tail < pLow) {
		const q = Math.sqrt(-2 * Math.log(tail));
		const num =
			((((-7.784894002430293e-3 * q - 3.223964580411365e-1) * q -
				2.400758277161838) *
				q -
				2.549732539343734) *
				q +
				4.374664141464968) *
				q +
			2.938163982698783;
		const den =
			(((7.784695709041462e-3 * q + 3.224671290700398e-1) * q +
				2.445134137142996) *
				q +
				3.754408661907416) *
				q +
			1;
		return -(num / den);
	}
	const q = 0.5 - tail;
	const r = q * q;
	const num =
		(((((-3.969683028665376e1 * r + 2.209460984245205e2) * r -
			2.759285104469687e2) *
			r +
			1.38357751867269e2) *
			r -
			3.066479806614716e1) *
			r +
			2.506628277459239) *
		q;
	const den =
		((((-5.447609879822406e1 * r + 1.615858368580409e2) * r -
			1.556989798598866e2) *
			r +
			6.680131188771972e1) *
			r -
			1.328068155288572e1) *
			r +
		1;
	return num / den;
}

function hasCompleteLineage(lineage: ArmLineage): boolean {
	return Boolean(
		lineage.algorithmVersionId && lineage.configHash && lineage.entryConfigHash,
	);
}

function uniqueSortedRefusals(
	reasons: readonly EvaluatorRefusalReason[],
): EvaluatorRefusalReason[] {
	return [...new Set(reasons)].sort(compareAscii);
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
	rows: readonly NormalizedConditionNetRow[],
): Map<string, NormalizedConditionNetRow> | null {
	const map = new Map<string, NormalizedConditionNetRow>();
	for (const row of rows) {
		if (map.has(row.conditionId)) return null;
		map.set(row.conditionId, row);
	}
	return map;
}

function maxTimestamp(
	a: number | undefined,
	b: number | undefined,
): number | null {
	if (a !== undefined && b !== undefined) return Math.max(a, b);
	if (a !== undefined) return a;
	if (b !== undefined) return b;
	return null;
}

interface PairedSettledCondition {
	readonly conditionId: string;
	readonly eventKey: string;
	readonly refNet: number;
	readonly chalNet: number;
	readonly settledAtMs: number | null;
	readonly refFills: number | undefined;
	readonly chalFills: number | undefined;
}

interface GroupedEvent {
	readonly eventKey: string;
	readonly eventDelta: number;
	readonly lastSettledAtMs: number | null;
}

function summarizeFills(values: readonly (number | undefined)[]): {
	total: number | null;
	anyProvided: boolean;
} {
	let total = 0;
	let anyProvided = false;
	let allProvided = values.length > 0;
	for (const v of values) {
		if (v === undefined) {
			allProvided = false;
		} else {
			anyProvided = true;
			total += v;
		}
	}
	return { total: allProvided ? total : null, anyProvided };
}

function normalizeCountermetrics(
	c: DevelopmentCountermetrics,
): DevelopmentCountermetrics {
	return {
		pairCost: c.pairCost === null ? null : round6(c.pairCost),
		unmatchedExposure:
			c.unmatchedExposure === null ? null : round6(c.unmatchedExposure),
		settledNet: c.settledNet === null ? null : round6(c.settledNet),
	};
}

/**
 * Evaluate a direction-only development replay reading (`poly-rsi-mvp` §Three distinct readings).
 * Never emits `"keep"` or `"promote"`, and nulls all P&L and countermetrics on any refusal.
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
	if (refusalReasons.length > 0) {
		return {
			reading: "development",
			verdict: "unavailable",
			refusalReasons,
			relativeDelta: null,
			absoluteReferenceNet: null,
			absoluteChallengerNet: null,
			challengerStillNegative: null,
			bindingCount: input.bindingCount,
			coverage: round6(input.coverage),
			countermetrics: null,
			note: `Development replay unavailable (${refusalReasons.join(", ")}); replay selects candidates for paper only and never judges or promotes.`,
		};
	}

	const absoluteReferenceNet = round6(input.referenceNet);
	const absoluteChallengerNet = round6(input.challengerNet);
	const relativeDelta = round6(input.challengerNet - input.referenceNet);
	const challengerStillNegative = absoluteChallengerNet < 0;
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
		absoluteReferenceNet,
		absoluteChallengerNet,
		challengerStillNegative,
		bindingCount: input.bindingCount,
		coverage: round6(input.coverage),
		countermetrics: normalizeCountermetrics(input.countermetrics),
		note: `Development replay is direction-only (never keep/promote): ${advances ? "advance_to_paper" : "reject"}.${negativityNote}`,
	};
}

/**
 * Evaluate a canonical paired-paper reading (`poly-rsi-mvp`, `poly-algo-experiments`).
 * Groups correlated conditions by normalized `eventKey`, enforces `>= 50` paired events for
 * `"keep"`, applies Bonferroni `0.05 / N` and time-half sign checks, and never substitutes
 * aggregate P&L for missing per-condition rows.
 */
export function evaluatePairedPaperReading(
	rawInput: PairedPaperReadingInput,
): PairedPaperReadingResult {
	const input = PairedPaperReadingInputSchema.parse(rawInput);
	const refusals: EvaluatorRefusalReason[] = [];
	const effectiveZ = Math.max(input.zThreshold, bonferroniZ(input.trialCount));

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

	let pairedSettled: PairedSettledCondition[] = [];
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
			const sortedIds = [...refMap.keys()].sort(compareAscii);
			let matched = true;
			for (const cid of sortedIds) {
				const refRow = refMap.get(cid);
				const chalRow = chalMap.get(cid);
				if (
					!refRow ||
					!chalRow ||
					refRow.settled !== chalRow.settled ||
					refRow.eventKey !== chalRow.eventKey
				) {
					matched = false;
					break;
				}
				if (refRow.settled) {
					pairedSettled.push({
						conditionId: cid,
						eventKey: refRow.eventKey,
						refNet: refRow.netUsd,
						chalNet: chalRow.netUsd,
						settledAtMs: maxTimestamp(refRow.settledAtMs, chalRow.settledAtMs),
						refFills: refRow.fills,
						chalFills: chalRow.fills,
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

	const eventBuckets = new Map<
		string,
		{
			deltas: number[];
			lastSettledAtMs: number | null;
			allTimestamped: boolean;
		}
	>();
	for (const pair of pairedSettled) {
		const existing = eventBuckets.get(pair.eventKey);
		const delta = pair.chalNet - pair.refNet;
		if (!existing) {
			eventBuckets.set(pair.eventKey, {
				deltas: [delta],
				lastSettledAtMs: pair.settledAtMs,
				allTimestamped: pair.settledAtMs !== null,
			});
		} else {
			existing.deltas.push(delta);
			if (pair.settledAtMs === null) {
				existing.allTimestamped = false;
				existing.lastSettledAtMs = null;
			} else if (existing.allTimestamped && existing.lastSettledAtMs !== null) {
				existing.lastSettledAtMs = Math.max(
					existing.lastSettledAtMs,
					pair.settledAtMs,
				);
			}
		}
	}

	const allEventsTimestamped =
		eventBuckets.size > 0 &&
		[...eventBuckets.values()].every(
			(bucket) => bucket.allTimestamped && bucket.lastSettledAtMs !== null,
		);
	const timeHalfOrder: TimeHalfOrder = allEventsTimestamped
		? "settled_at_ms"
		: "event_key";

	const groupedEvents: GroupedEvent[] = [...eventBuckets.entries()]
		.map(([eventKey, bucket]) => ({
			eventKey,
			eventDelta: mean(bucket.deltas),
			lastSettledAtMs: bucket.lastSettledAtMs,
		}))
		.sort((a, b) => {
			if (
				timeHalfOrder === "settled_at_ms" &&
				a.lastSettledAtMs !== null &&
				b.lastSettledAtMs !== null &&
				a.lastSettledAtMs !== b.lastSettledAtMs
			) {
				return a.lastSettledAtMs - b.lastSettledAtMs;
			}
			return compareAscii(a.eventKey, b.eventKey);
		});

	const refFillSummary = summarizeFills(pairedSettled.map((p) => p.refFills));
	const chalFillSummary = summarizeFills(pairedSettled.map((p) => p.chalFills));
	const requiredEventFloor = Math.max(2, input.minSettledEvents);
	const fillFloor = input.minFills ?? DEFAULT_PAPER_MIN_FILLS;
	const fillCheckTriggered =
		input.minFills !== undefined || chalFillSummary.anyProvided;
	const fillFloorFailed =
		fillCheckTriggered &&
		(chalFillSummary.total === null || chalFillSummary.total < fillFloor);

	if (
		!refusals.includes("missing_per_condition_rows") &&
		!refusals.includes("unmatched_opportunity_set") &&
		(groupedEvents.length < requiredEventFloor || fillFloorFailed)
	) {
		refusals.push("insufficient_settled_markets");
	}

	const refusalReasons = uniqueSortedRefusals(refusals);
	if (refusalReasons.length > 0) {
		const fillDetail = fillFloorFailed
			? ` (challengerFills=${chalFillSummary.total ?? "missing"} < minFills=${fillFloor})`
			: "";
		return {
			reading: "paper",
			verdict: "unavailable",
			refusalReasons,
			relativeDelta: null,
			absoluteReferenceNet: null,
			absoluteChallengerNet: null,
			challengerStillNegative: null,
			pairedEvents: groupedEvents.length,
			settledMarkets: pairedSettled.length,
			pairedConditions,
			referenceFills: refFillSummary.total,
			challengerFills: chalFillSummary.total,
			meanDeltaPerEvent: null,
			seDeltaPerEvent: null,
			tStat: null,
			effectiveZThreshold: round6(effectiveZ),
			meanDeltaWithoutTop3: null,
			firstHalfMeanDelta: null,
			secondHalfMeanDelta: null,
			timeHalfOrder: null,
			quantMetrics: null,
			note: `Paired paper reading unavailable (${refusalReasons.join(", ")})${fillDetail}; aggregate P&L is never substituted for missing per-condition rows.`,
		};
	}

	let refTotal = 0;
	let chalTotal = 0;
	for (const pair of pairedSettled) {
		refTotal += pair.refNet;
		chalTotal += pair.chalNet;
	}
	const absoluteReferenceNet = round6(refTotal);
	const absoluteChallengerNet = round6(chalTotal);
	const relativeDelta = round6(chalTotal - refTotal);
	const challengerStillNegative = absoluteChallengerNet < 0;

	const eventDeltas = groupedEvents.map((e) => e.eventDelta);
	const meanDelta = mean(eventDeltas);
	const seDelta = sampleStandardError(eventDeltas);
	const tStat = seDelta === null || seDelta === 0 ? null : meanDelta / seDelta;
	const withoutTop3 = meanWithoutTop3(eventDeltas);

	// Odd middle event belongs to the first half (`poly-algo-experiments` §Verdict rule).
	const splitIndex = Math.ceil(eventDeltas.length / 2);
	const firstHalfMeanDelta = mean(eventDeltas.slice(0, splitIndex));
	const secondHalfMeanDelta = mean(eventDeltas.slice(splitIndex));

	const dropPasses =
		meanDelta <= 0 &&
		seDelta !== null &&
		meanDelta + PAPER_DROP_SE_MULTIPLIER * seDelta < input.rMin;
	const sigPasses =
		seDelta === null
			? false
			: seDelta === 0
				? meanDelta > 0 && meanDelta >= input.rMin
				: meanDelta / seDelta >= effectiveZ;
	const keepPasses =
		groupedEvents.length >= DEFAULT_PAPER_MIN_SETTLED_EVENTS &&
		meanDelta >= input.rMin &&
		sigPasses &&
		withoutTop3 !== null &&
		withoutTop3 > 0 &&
		firstHalfMeanDelta > 0 &&
		secondHalfMeanDelta > 0;

	const verdict: PairedPaperVerdict = dropPasses
		? "drop"
		: keepPasses
			? "keep"
			: "inconclusive";
	const negativityNote = challengerStillNegative
		? " Challenger absolute net remains negative; a relative win over a losing reference is not profitability."
		: "";
	const keepFloorNote =
		verdict === "inconclusive" &&
		groupedEvents.length < DEFAULT_PAPER_MIN_SETTLED_EVENTS
			? ` KEEP requires >= ${DEFAULT_PAPER_MIN_SETTLED_EVENTS} paired events.`
			: "";
	const quantMetrics = computeEventQuantMetrics({
		events: groupedEvents.map((e) => ({
			eventKey: e.eventKey,
			netUsdc: e.eventDelta,
			settledAtMs: timeHalfOrder === "settled_at_ms" ? e.lastSettledAtMs : null,
		})),
		trialCount: input.trialCount,
	});
	return {
		reading: "paper",
		verdict,
		refusalReasons: [],
		relativeDelta,
		absoluteReferenceNet,
		absoluteChallengerNet,
		challengerStillNegative,
		pairedEvents: groupedEvents.length,
		settledMarkets: pairedSettled.length,
		pairedConditions,
		referenceFills: refFillSummary.total,
		challengerFills: chalFillSummary.total,
		meanDeltaPerEvent: round6(meanDelta),
		seDeltaPerEvent: seDelta === null ? null : round6(seDelta),
		tStat: tStat === null ? null : round6(tStat),
		effectiveZThreshold: round6(effectiveZ),
		meanDeltaWithoutTop3: withoutTop3 === null ? null : round6(withoutTop3),
		firstHalfMeanDelta: round6(firstHalfMeanDelta),
		secondHalfMeanDelta: round6(secondHalfMeanDelta),
		timeHalfOrder,
		quantMetrics,
		note: `Paired paper verdict: ${verdict} (events=${groupedEvents.length}, markets=${pairedSettled.length}, minEvents=${input.minSettledEvents}, rMin=${input.rMin}, N=${input.trialCount}, zEff=${round6(effectiveZ)}, halfOrder=${timeHalfOrder}).${keepFloorNote}${negativityNote}`,
	};
}

/**
 * Evaluate a live economic qualification reading (`quant-proof-checklist`).
 * Refuses `paper`, `development`, `mixedModes === true`, missing event-level significance
 * inputs, and samples below `minSettledMarkets` (counting correlated markets once per event).
 */
export function evaluateLiveReading(
	rawInput: LiveReadingInput,
): LiveReadingResult {
	const input = LiveReadingInputSchema.parse(rawInput);
	const refusals: EvaluatorRefusalReason[] = [];
	const levelFloorZ =
		input.level === "level3" ? DEFAULT_LIVE_LEVEL3_Z : DEFAULT_LIVE_CANARY_Z;
	const baseZ = Math.max(levelFloorZ, input.zThreshold ?? levelFloorZ);
	const effectiveZ = Math.max(baseZ, bonferroniZ(input.trialCount));

	if (input.mode !== "live" || input.mixedModes) {
		refusals.push("mode_mismatch");
	}
	if (!input.lineageComplete) refusals.push("missing_lineage");
	if (input.lookbackTruncated) refusals.push("lookback_truncated");

	let eventCount: number | null = null;
	let meanEventDelta: number | null = null;
	let seEventDelta: number | null = null;
	if (input.eventNets !== undefined) {
		eventCount = input.eventNets.length;
		if (eventCount >= 2) {
			meanEventDelta = mean(input.eventNets);
			seEventDelta = sampleStandardError(input.eventNets);
		}
	} else if (input.eventSummary !== undefined) {
		eventCount = input.eventSummary.eventCount;
		if (eventCount >= 2) {
			meanEventDelta = input.eventSummary.meanEventDelta;
			seEventDelta = input.eventSummary.seEventDelta;
		}
	}

	const requiredEventFloor = Math.max(2, input.minSettledMarkets);
	if (
		input.settledMarkets < input.minSettledMarkets ||
		eventCount === null ||
		eventCount < requiredEventFloor ||
		meanEventDelta === null ||
		seEventDelta === null
	) {
		refusals.push("insufficient_settled_markets");
	}

	const refusalReasons = uniqueSortedRefusals(refusals);
	if (
		refusalReasons.length > 0 ||
		meanEventDelta === null ||
		seEventDelta === null ||
		eventCount === null
	) {
		return {
			reading: "live",
			verdict: "unavailable",
			refusalReasons,
			level: input.level,
			absoluteNet: null,
			settledMarkets: input.settledMarkets,
			eventCount,
			netPerMarket: null,
			meanEventDelta: null,
			seEventDelta: null,
			tStat: null,
			effectiveZThreshold: round6(effectiveZ),
			quantMetrics: null,
			note: `Live reading unavailable (${refusalReasons.join(", ")}); simulated paper/development P&L and unproven scalar totals never qualify live DAO profit.`,
		};
	}

	const absoluteNet = round6(input.absoluteNet);
	const netPerMarket = round6(absoluteNet / input.settledMarkets);
	const tStat = seEventDelta === 0 ? null : meanEventDelta / seEventDelta;
	const sigPasses =
		seEventDelta === 0
			? meanEventDelta > 0 && meanEventDelta >= input.rMin
			: meanEventDelta / seEventDelta >= effectiveZ;
	const qualified = absoluteNet > 0 && netPerMarket >= input.rMin && sigPasses;
	const quantMetrics =
		input.eventNets !== undefined
			? computeEventQuantMetrics({
					events: input.eventNets.map((netUsdc, i) => ({
						eventKey: `ev-${String(i).padStart(6, "0")}`,
						netUsdc,
					})),
					trialCount: input.trialCount,
					orderOverride: "event_key",
				})
			: null;
	return {
		reading: "live",
		verdict: qualified ? "qualified" : "negative",
		refusalReasons: [],
		level: input.level,
		absoluteNet,
		settledMarkets: input.settledMarkets,
		eventCount,
		netPerMarket,
		meanEventDelta: round6(meanEventDelta),
		seEventDelta: round6(seEventDelta),
		tStat: tStat === null ? null : round6(tStat),
		effectiveZThreshold: round6(effectiveZ),
		quantMetrics,
		note: `Live reading ${qualified ? "qualified" : "negative"} across ${input.settledMarkets} settled markets / ${eventCount} events (level=${input.level}, min=${input.minSettledMarkets}, rMin=${input.rMin}, N=${input.trialCount}, zEff=${round6(effectiveZ)}, quant-proof-checklist).`,
	};
}
