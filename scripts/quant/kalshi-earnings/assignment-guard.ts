// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/kalshi-earnings/assignment-guard.ts
 * Purpose: Pure assignment guard owning capital limits, cross-sector topic-factor caps, drawdown halts, stale-feed halts, and Ramdas et al. (2023) sequential e-process stops.
 * Scope: Component #3 (Assignment Guard) only. Imports zero planner or selector modules (NO_BLEED, ONE_CAP_LAYER). Zero external dependencies.
 * Invariants:
 *   - NO_BLEED — imports only TopicFactor type and normalizeMentionWord from calendar.ts.
 *   - ONE_CAP_LAYER — every USD spend/loss cap lives strictly here.
 *   - BOUNDED_E_PROCESS — betting e-values stay strictly non-negative and bounded via clamp on lambda.
 * Side-effects: none.
 * Links: https://poly.cognidao.org/work/items/spike.5037, https://poly.cognidao.org/knowledge/quant-proof-checklist, https://poly.cognidao.org/knowledge/poly-algorithm-principles-expert
 * @internal
 */

import { normalizeMentionWord, type TopicFactor } from "./calendar";

export type TopicCapMode = "isolated_other_by_word" | "legacy_shared_other";

/**
 * Resolve the topic-factor exposure cap bucket.
 * Correlated macro factors stay pooled across words and calls.
 * Under `isolated_other_by_word` (default), uncategorized `"other"` words
 * isolate by normalized word (or event/ticker fallback when word is empty)
 * so unrelated company-specific words do not share a single `$500` cap.
 */
export function resolveTopicCapBucket(args: {
	readonly topicFactor: TopicFactor;
	readonly word: string;
	readonly eventTicker?: string;
	readonly ticker?: string;
	readonly mode?: TopicCapMode;
}): string {
	if (args.mode === "legacy_shared_other") {
		return args.topicFactor;
	}
	if (args.topicFactor !== "other") {
		return args.topicFactor;
	}
	const norm = normalizeMentionWord(args.word);
	if (norm.length > 0) {
		return `other:${norm}`;
	}
	const fallback = (args.eventTicker ?? args.ticker ?? "unknown")
		.trim()
		.toUpperCase();
	return `other:event:${fallback || "UNKNOWN"}`;
}

export interface SequentialEProcessConfig {
	readonly alpha: number;
	readonly rMin: number;
	readonly minSettledCalls: number;
	readonly betFraction: number;
}

export interface EarningsGuardLimits {
	readonly perWordCapUsd: number;
	readonly perCallCapUsd: number;
	readonly perTopicFactorCapUsd: number;
	readonly maxPortfolioExposureUsd: number;
	readonly maxDrawdownUsd: number;
	readonly maxFeedStaleMs: number;
	readonly eProcess?: SequentialEProcessConfig;
}

const EPROC_KEYS = new Set(["alpha", "rMin", "minSettledCalls", "betFraction"]);
const GUARD_LIMIT_KEYS = new Set([
	"perWordCapUsd",
	"perCallCapUsd",
	"perTopicFactorCapUsd",
	"maxPortfolioExposureUsd",
	"maxDrawdownUsd",
	"maxFeedStaleMs",
	"eProcess",
]);

function isFiniteRange(v: unknown, min: number, max: number): v is number {
	return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
}

export function parseEarningsGuardLimits(
	value: unknown,
):
	| Readonly<{ success: true; data: EarningsGuardLimits }>
	| Readonly<{ success: false }> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return { success: false };
	}
	const rec = value as Record<string, unknown>;
	for (const k of Object.keys(rec)) {
		if (!GUARD_LIMIT_KEYS.has(k)) return { success: false };
	}
	if (
		!isFiniteRange(rec.perWordCapUsd, Number.MIN_VALUE, 10_000) ||
		!isFiniteRange(rec.perCallCapUsd, Number.MIN_VALUE, 50_000) ||
		!isFiniteRange(rec.perTopicFactorCapUsd, Number.MIN_VALUE, 50_000) ||
		!isFiniteRange(rec.maxPortfolioExposureUsd, Number.MIN_VALUE, 250_000) ||
		!isFiniteRange(rec.maxDrawdownUsd, Number.MIN_VALUE, 100_000) ||
		typeof rec.maxFeedStaleMs !== "number" ||
		!Number.isInteger(rec.maxFeedStaleMs) ||
		rec.maxFeedStaleMs < 1_000 ||
		rec.maxFeedStaleMs > 86_400_000
	) {
		return { success: false };
	}
	let eProcess: SequentialEProcessConfig | undefined;
	if (rec.eProcess !== undefined) {
		if (
			rec.eProcess === null ||
			typeof rec.eProcess !== "object" ||
			Array.isArray(rec.eProcess)
		) {
			return { success: false };
		}
		const ep = rec.eProcess as Record<string, unknown>;
		for (const k of Object.keys(ep)) {
			if (!EPROC_KEYS.has(k)) return { success: false };
		}
		const betFraction = ep.betFraction === undefined ? 0.25 : ep.betFraction;
		if (
			!isFiniteRange(ep.alpha, Number.MIN_VALUE, 0.25) ||
			!isFiniteRange(ep.rMin, Number.MIN_VALUE, 0.5 - 1e-12) ||
			typeof ep.minSettledCalls !== "number" ||
			!Number.isInteger(ep.minSettledCalls) ||
			ep.minSettledCalls < 1 ||
			ep.minSettledCalls > 500 ||
			!isFiniteRange(betFraction, Number.MIN_VALUE, 0.5)
		) {
			return { success: false };
		}
		eProcess = {
			alpha: ep.alpha,
			rMin: ep.rMin,
			minSettledCalls: ep.minSettledCalls,
			betFraction,
		};
	}
	return {
		success: true,
		data: {
			perWordCapUsd: rec.perWordCapUsd,
			perCallCapUsd: rec.perCallCapUsd,
			perTopicFactorCapUsd: rec.perTopicFactorCapUsd,
			maxPortfolioExposureUsd: rec.maxPortfolioExposureUsd,
			maxDrawdownUsd: rec.maxDrawdownUsd,
			maxFeedStaleMs: rec.maxFeedStaleMs,
			...(eProcess ? { eProcess } : {}),
		},
	};
}

export interface SequentialEProcessStatus {
	readonly settledCalls: number;
	readonly edgeWealth: number;
	readonly killWealth: number;
	readonly edgeThreshold: number;
	readonly killThreshold: number;
	readonly edgeProven: boolean;
	readonly killTriggered: boolean;
}

export interface EarningsGuardState {
	readonly eventTicker: string;
	readonly topicFactor: TopicFactor;
	readonly topicCapBucket?: string;
	readonly currentWordExposureUsd: number;
	readonly currentCallExposureUsd: number;
	readonly currentTopicExposureUsd: number;
	readonly currentPortfolioExposureUsd: number;
	readonly realizedDrawdownUsd: number;
	readonly feedAgeMs: number | null;
	readonly settledCallReturns: readonly number[];
}

export type EarningsGuardHaltReason =
	| "none"
	| "feed_stale_or_missing"
	| "drawdown_exceeded"
	| "e_process_kill"
	| "word_cap_exhausted"
	| "call_cap_exhausted"
	| "topic_factor_cap_exhausted"
	| "portfolio_cap_exhausted";

export interface EarningsGuardDecision {
	readonly status: "allow" | "halt";
	readonly haltReason: EarningsGuardHaltReason;
	readonly topicCapBucket?: string;
	readonly effectiveWordCapUsd: number;
	readonly remainingWordUsd: number;
	readonly remainingCallUsd: number;
	readonly remainingTopicUsd: number;
	readonly remainingPortfolioUsd: number;
	readonly eProcess: SequentialEProcessStatus | null;
}

/**
 * Compute anytime-valid sequential wealth processes over call-clustered bounded returns in [-1, 1].
 * edgeWealth tests H0: E[r] <= 0 (rejects when >= 1/alpha).
 * killWealth tests H0: E[r] >= rMin (rejects/halts when >= 1/alpha after minSettledCalls).
 */
export function evaluateSequentialEProcess(
	returns: readonly number[],
	config: SequentialEProcessConfig,
): SequentialEProcessStatus {
	let edgeLogWealth = 0;
	let killLogWealth = 0;
	const lambdaEdge = Math.min(0.45, Math.max(0.02, config.betFraction));
	const lambdaKill = Math.min(0.45, Math.max(0.02, config.betFraction));

	for (const raw of returns) {
		if (!Number.isFinite(raw)) continue;
		const r = Math.max(-1, Math.min(1, raw));
		const edgeFactor = Math.max(1e-12, 1 + lambdaEdge * r);
		const killFactor = Math.max(1e-12, 1 + lambdaKill * (config.rMin - r));
		edgeLogWealth += Math.log(edgeFactor);
		killLogWealth += Math.log(killFactor);
	}

	const threshold = 1 / config.alpha;
	const edgeWealth = Math.exp(Math.min(700, edgeLogWealth));
	const killWealth = Math.exp(Math.min(700, killLogWealth));
	const settledCalls = returns.filter((r) => Number.isFinite(r)).length;
	return {
		settledCalls,
		edgeWealth,
		killWealth,
		edgeThreshold: threshold,
		killThreshold: threshold,
		edgeProven:
			settledCalls >= config.minSettledCalls && edgeWealth >= threshold,
		killTriggered:
			settledCalls >= config.minSettledCalls && killWealth >= threshold,
	};
}

export function evaluateEarningsAssignmentGuard(
	state: EarningsGuardState,
	limits: EarningsGuardLimits,
): EarningsGuardDecision {
	const remainingWordUsd = Math.max(
		0,
		limits.perWordCapUsd - Math.max(0, state.currentWordExposureUsd),
	);
	const remainingCallUsd = Math.max(
		0,
		limits.perCallCapUsd - Math.max(0, state.currentCallExposureUsd),
	);
	const remainingTopicUsd = Math.max(
		0,
		limits.perTopicFactorCapUsd - Math.max(0, state.currentTopicExposureUsd),
	);
	const remainingPortfolioUsd = Math.max(
		0,
		limits.maxPortfolioExposureUsd -
			Math.max(0, state.currentPortfolioExposureUsd),
	);
	const eProcess = limits.eProcess
		? evaluateSequentialEProcess(state.settledCallReturns, limits.eProcess)
		: null;

	const zeroBase = {
		...(state.topicCapBucket !== undefined
			? { topicCapBucket: state.topicCapBucket }
			: {}),
		effectiveWordCapUsd: 0,
		remainingWordUsd,
		remainingCallUsd,
		remainingTopicUsd,
		remainingPortfolioUsd,
		eProcess,
	};

	if (
		state.feedAgeMs === null ||
		!Number.isFinite(state.feedAgeMs) ||
		state.feedAgeMs < 0 ||
		state.feedAgeMs > limits.maxFeedStaleMs
	) {
		return {
			status: "halt",
			haltReason: "feed_stale_or_missing",
			...zeroBase,
		};
	}

	if (state.realizedDrawdownUsd >= limits.maxDrawdownUsd) {
		return {
			status: "halt",
			haltReason: "drawdown_exceeded",
			...zeroBase,
		};
	}

	if (eProcess?.killTriggered) {
		return {
			status: "halt",
			haltReason: "e_process_kill",
			...zeroBase,
		};
	}

	if (remainingWordUsd <= 1e-9) {
		return { status: "halt", haltReason: "word_cap_exhausted", ...zeroBase };
	}
	if (remainingCallUsd <= 1e-9) {
		return { status: "halt", haltReason: "call_cap_exhausted", ...zeroBase };
	}
	if (remainingTopicUsd <= 1e-9) {
		return {
			status: "halt",
			haltReason: "topic_factor_cap_exhausted",
			...zeroBase,
		};
	}
	if (remainingPortfolioUsd <= 1e-9) {
		return {
			status: "halt",
			haltReason: "portfolio_cap_exhausted",
			...zeroBase,
		};
	}

	const effectiveWordCapUsd = Math.min(
		remainingWordUsd,
		remainingCallUsd,
		remainingTopicUsd,
		remainingPortfolioUsd,
	);

	return {
		status: "allow",
		haltReason: "none",
		...(state.topicCapBucket !== undefined
			? { topicCapBucket: state.topicCapBucket }
			: {}),
		effectiveWordCapUsd,
		remainingWordUsd,
		remainingCallUsd,
		remainingTopicUsd,
		remainingPortfolioUsd,
		eProcess,
	};
}
