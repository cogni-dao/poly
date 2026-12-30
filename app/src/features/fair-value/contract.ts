// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/fair-value/contract`
 * Purpose: Pure, zero-I/O, cross-vertical causal `FairValueModel<TState, TParams>`
 *   contract, typed fail-closed refusals, causal timestamp validator, and
 *   zero-import bridge payload matching downstream external-fair planner inputs.
 * Scope: Zero I/O, zero `node:*`, zero clocks, zero randomness, zero cross-feature imports.
 * Invariants:
 *   - PURE_AND_CAUSAL — every estimate depends strictly on facts with `observedAtMs <= asOfMs`.
 *   - UNKNOWN_REFUSES — missing, stale, future, or incoherent facts return typed `FairValueRefusal`.
 *   - LOGIT_SAFE_BRIDGE — `toExternalFairFact` clamps `pStar` strictly inside `(0, 1)`.
 * Side-effects: none.
 * Links: work/items/story.5074, https://poly.cognidao.org/knowledge/fair-value-models
 * @public
 */

export type FairValueVertical =
	| "crypto"
	| "weather"
	| "negrisk_non_sports"
	| "sports_pregame_halftime"
	| "sports_inplay";

export type FairValueRefusalReason =
	| "invalid_state"
	| "invalid_params"
	| "future_observation_leak"
	| "stale_observation"
	| "incomplete_partition"
	| "arbitrage_surface_violation"
	| "insufficient_history"
	| "unsupported_contract";

export interface FairValueEstimate {
	readonly ok: true;
	readonly modelId: string;
	readonly modelSemver: string;
	readonly vertical: FairValueVertical;
	readonly pStar: number;
	readonly uncertaintyProb: number;
	/** Model-native dimensionless log-return std dev (or `null` when unavailable/degenerate). */
	readonly sigmaLogit: number | null;
	readonly observedAtMs: number;
	readonly asOfMs: number;
	readonly sourceId: string;
	readonly regime: string;
	readonly diagnostics: Readonly<Record<string, unknown>>;
}

export interface FairValueRefusal {
	readonly ok: false;
	readonly modelId: string;
	readonly modelSemver: string;
	readonly vertical: FairValueVertical;
	readonly reason: FairValueRefusalReason;
	readonly detail: string;
	readonly asOfMs: number;
}

export type FairValueResult = FairValueEstimate | FairValueRefusal;

/**
 * Structurally compatible with `MarketMakerExternalFairFact` without importing
 * `features/algorithms/`. Downstream maker planners treat `sigmaModel` as per-interval
 * delta-logit RMS volatility, so `toExternalFairFact` defaults `sigmaModel` to `null`.
 */
export interface ExternalFairFactPayload {
	readonly pStar: number;
	readonly sigmaModel: number | null;
	readonly observedAtMs: number;
	readonly sourceId: string;
}

export interface ToExternalFairFactOptions {
	/** Strict interior probability clamp in `(0, 0.5)`. Default `1e-4`. */
	readonly clampEps?: number;
	/**
	 * Opt-in forwarding of `estimate.sigmaLogit` into `sigmaModel`. Leave `false`
	 * unless the consumer expects the model's exact `sigmaLogit` unit.
	 */
	readonly includeSigmaModel?: boolean;
}

export interface FairValueModel<TState, TParams> {
	readonly modelId: string;
	readonly modelSemver: string;
	readonly vertical: FairValueVertical;
	readonly stateSchemaVersion: string;
	readonly defaultParams: TParams;
	evaluate(state: TState, params?: TParams): FairValueResult;
}

export type CausalTimestampCheck =
	| { readonly ok: true }
	| {
			readonly ok: false;
			readonly reason:
				| "invalid_state"
				| "future_observation_leak"
				| "stale_observation";
			readonly detail: string;
	  };

export const DEFAULT_EXTERNAL_FAIR_CLAMP_EPS = 1e-4;

export function buildFairValueEstimate(args: {
	readonly modelId: string;
	readonly modelSemver: string;
	readonly vertical: FairValueVertical;
	readonly pStar: number;
	readonly uncertaintyProb: number;
	readonly sigmaLogit: number | null;
	readonly observedAtMs: number;
	readonly asOfMs: number;
	readonly sourceId: string;
	readonly regime: string;
	readonly diagnostics: Readonly<Record<string, unknown>>;
}): FairValueEstimate {
	const safeP = Number.isFinite(args.pStar)
		? Math.min(1, Math.max(0, args.pStar))
		: 0.5;
	const safeU = Number.isFinite(args.uncertaintyProb)
		? Math.min(1, Math.max(0, args.uncertaintyProb))
		: 0.5;
	const safeSigma =
		args.sigmaLogit !== null &&
		Number.isFinite(args.sigmaLogit) &&
		args.sigmaLogit > 0
			? args.sigmaLogit
			: null;
	return {
		ok: true,
		modelId: args.modelId,
		modelSemver: args.modelSemver,
		vertical: args.vertical,
		pStar: safeP === 0 ? 0 : safeP,
		uncertaintyProb: safeU === 0 ? 0 : safeU,
		sigmaLogit: safeSigma,
		observedAtMs: args.observedAtMs,
		asOfMs: args.asOfMs,
		sourceId: args.sourceId,
		regime: args.regime,
		diagnostics: args.diagnostics,
	};
}

export function buildFairValueRefusal(args: {
	readonly modelId: string;
	readonly modelSemver: string;
	readonly vertical: FairValueVertical;
	readonly reason: FairValueRefusalReason;
	readonly detail: string;
	readonly asOfMs: number;
}): FairValueRefusal {
	return {
		ok: false,
		modelId: args.modelId,
		modelSemver: args.modelSemver,
		vertical: args.vertical,
		reason: args.reason,
		detail: args.detail,
		asOfMs: args.asOfMs,
	};
}

/**
 * Enforce strict point-in-time causality and freshness for one observation.
 * Rejects non-finite stamps, `observedAtMs > asOfMs`, and age `> maxAgeMs`.
 */
export function validateCausalTimestamp(
	observedAtMs: number | null | undefined,
	asOfMs: number,
	maxAgeMs: number,
	label: string,
): CausalTimestampCheck {
	if (!Number.isFinite(asOfMs)) {
		return { ok: false, reason: "invalid_state", detail: "non_finite_as_of" };
	}
	if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
		return {
			ok: false,
			reason: "invalid_state",
			detail: `invalid_max_age_${label}`,
		};
	}
	if (
		typeof observedAtMs !== "number" ||
		!Number.isFinite(observedAtMs) ||
		observedAtMs < 0
	) {
		return {
			ok: false,
			reason: "invalid_state",
			detail: `missing_or_invalid_${label}_timestamp`,
		};
	}
	if (observedAtMs > asOfMs) {
		return {
			ok: false,
			reason: "future_observation_leak",
			detail: `${label}_observed_after_as_of`,
		};
	}
	if (asOfMs - observedAtMs > maxAgeMs) {
		return {
			ok: false,
			reason: "stale_observation",
			detail: `${label}_stale`,
		};
	}
	return { ok: true };
}

/**
 * Convert a `FairValueResult` into a structurally compatible external-fair fact
 * payload without importing `features/algorithms/`. Returns `null` on refusal or
 * invalid `clampEps`. Defaults `sigmaModel` to `null` to prevent unit mismatch.
 */
export function toExternalFairFact(
	result: FairValueResult,
	options: ToExternalFairFactOptions = {},
): ExternalFairFactPayload | null {
	if (!result.ok) return null;
	const clampEps = options.clampEps ?? DEFAULT_EXTERNAL_FAIR_CLAMP_EPS;
	if (!Number.isFinite(clampEps) || clampEps <= 0 || clampEps >= 0.5) {
		return null;
	}
	if (
		!Number.isFinite(result.pStar) ||
		!Number.isFinite(result.observedAtMs) ||
		typeof result.sourceId !== "string" ||
		result.sourceId.trim().length === 0
	) {
		return null;
	}
	const pStar = Math.min(1 - clampEps, Math.max(clampEps, result.pStar));
	const includeSigma = options.includeSigmaModel === true;
	const sigmaModel =
		includeSigma &&
		result.sigmaLogit !== null &&
		Number.isFinite(result.sigmaLogit) &&
		result.sigmaLogit > 0
			? result.sigmaLogit
			: null;
	return {
		pStar,
		sigmaModel,
		observedAtMs: result.observedAtMs,
		sourceId: result.sourceId,
	};
}
