// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/fair-value/negrisk-parity-model`
 * Purpose: Pure causal structural fair-value model for complete multi-outcome
 *   NegRisk simplices (power-law devigging vs proportional normalization) and
 *   clause-verified cross-event Binary-vs-NegRisk cumulative date ladders.
 * Scope: Zero I/O, zero `node:*`, zero clocks, relative `./` imports only.
 * Side-effects: none.
 * Links: work/items/story.5074, https://poly.cognidao.org/knowledge/fair-value-models,
 *   https://poly.cognidao.org/knowledge/negrisk-passive-surface-physics
 * @public
 */

import {
	buildFairValueEstimate,
	buildFairValueRefusal,
	type FairValueModel,
	type FairValueResult,
	validateCausalTimestamp,
} from "./contract";
import { clampProb, solvePowerDevigExponent } from "./math";

export const NEGRISK_PARITY_MODEL_ID = "negrisk-structural-parity" as const;
export const NEGRISK_PARITY_MODEL_SEMVER = "1.0.0" as const;
export const NEGRISK_PARITY_STATE_SCHEMA = "negrisk-parity-state" as const;

export interface NegRiskLegQuote {
	readonly legId: string;
	readonly bestBid: number;
	readonly bestAsk: number;
	readonly bidSize?: number | null;
	readonly askSize?: number | null;
	readonly observedAtMs: number;
}

export type NegRiskParityState =
	| {
			readonly structure: "complete_partition_simplex";
			readonly completePartition: boolean;
			readonly targetLegId: string;
			readonly legs: readonly NegRiskLegQuote[];
			readonly asOfMs: number;
	  }
	| {
			readonly structure: "cross_event_date_ladder";
			readonly clauseVerified: boolean;
			readonly binaryLeg: NegRiskLegQuote;
			readonly coveredBuckets: readonly NegRiskLegQuote[];
			readonly asOfMs: number;
	  };

export interface NegRiskParityParams {
	readonly maxQuoteAgeMs: number;
	readonly maxLegSkewMs: number;
	readonly minDepthShares: number;
	readonly simplexMethod: "power_devig" | "proportional";
}

export const DEFAULT_NEGRISK_PARITY_PARAMS: NegRiskParityParams = Object.freeze(
	{
		maxQuoteAgeMs: 60_000,
		maxLegSkewMs: 15_000,
		minDepthShares: 25,
		simplexMethod: "power_devig",
	},
);

function areParamsValid(params: NegRiskParityParams): boolean {
	return (
		Number.isFinite(params.maxQuoteAgeMs) &&
		params.maxQuoteAgeMs >= 0 &&
		Number.isFinite(params.maxLegSkewMs) &&
		params.maxLegSkewMs >= 0 &&
		Number.isFinite(params.minDepthShares) &&
		params.minDepthShares >= 0 &&
		(params.simplexMethod === "power_devig" ||
			params.simplexMethod === "proportional")
	);
}

function fail(
	reason: Parameters<typeof buildFairValueRefusal>[0]["reason"],
	detail: string,
	asOfMs: number,
): FairValueResult {
	return buildFairValueRefusal({
		modelId: NEGRISK_PARITY_MODEL_ID,
		modelSemver: NEGRISK_PARITY_MODEL_SEMVER,
		vertical: "negrisk_non_sports",
		reason,
		detail,
		asOfMs,
	});
}

function validateAndPriceLeg(
	leg: NegRiskLegQuote,
	asOfMs: number,
	params: NegRiskParityParams,
):
	| {
			readonly ok: true;
			readonly mid: number;
			readonly halfSpread: number;
	  }
	| {
			readonly ok: false;
			readonly reason: Parameters<typeof buildFairValueRefusal>[0]["reason"];
			readonly detail: string;
	  } {
	if (typeof leg.legId !== "string" || leg.legId.trim().length === 0) {
		return { ok: false, reason: "invalid_state", detail: "empty_leg_id" };
	}
	const tsCheck = validateCausalTimestamp(
		leg.observedAtMs,
		asOfMs,
		params.maxQuoteAgeMs,
		`leg_${leg.legId}`,
	);
	if (!tsCheck.ok) return tsCheck;
	if (
		!Number.isFinite(leg.bestBid) ||
		!Number.isFinite(leg.bestAsk) ||
		leg.bestBid <= 0 ||
		leg.bestAsk >= 1 ||
		leg.bestAsk <= leg.bestBid
	) {
		return {
			ok: false,
			reason: "invalid_state",
			detail: `invalid_quote_${leg.legId}`,
		};
	}
	const hasBidSize = leg.bidSize !== undefined && leg.bidSize !== null;
	const hasAskSize = leg.askSize !== undefined && leg.askSize !== null;
	if (hasBidSize) {
		if (!Number.isFinite(leg.bidSize) || (leg.bidSize as number) < 0) {
			return {
				ok: false,
				reason: "invalid_state",
				detail: `invalid_bid_size_${leg.legId}`,
			};
		}
		if ((leg.bidSize as number) < params.minDepthShares) {
			return {
				ok: false,
				reason: "invalid_state",
				detail: `thin_bid_depth_${leg.legId}`,
			};
		}
	}
	if (hasAskSize) {
		if (!Number.isFinite(leg.askSize) || (leg.askSize as number) < 0) {
			return {
				ok: false,
				reason: "invalid_state",
				detail: `invalid_ask_size_${leg.legId}`,
			};
		}
		if ((leg.askSize as number) < params.minDepthShares) {
			return {
				ok: false,
				reason: "invalid_state",
				detail: `thin_ask_depth_${leg.legId}`,
			};
		}
	}
	const useMicro =
		hasBidSize &&
		hasAskSize &&
		(leg.bidSize as number) > 0 &&
		(leg.askSize as number) > 0;
	const mid = useMicro
		? (leg.bestBid * (leg.askSize as number) +
				leg.bestAsk * (leg.bidSize as number)) /
			((leg.bidSize as number) + (leg.askSize as number))
		: 0.5 * (leg.bestBid + leg.bestAsk);
	if (!Number.isFinite(mid) || mid <= 0 || mid >= 1) {
		return {
			ok: false,
			reason: "invalid_state",
			detail: `non_interior_mid_${leg.legId}`,
		};
	}
	return { ok: true, mid, halfSpread: 0.5 * (leg.bestAsk - leg.bestBid) };
}

/** Evaluate pure causal structural fair value for NegRisk partitions and date ladders. */
export function evaluateNegRiskParityFairValue(
	state: NegRiskParityState,
	params: NegRiskParityParams = DEFAULT_NEGRISK_PARITY_PARAMS,
): FairValueResult {
	const asOfMs = state.asOfMs;
	if (!areParamsValid(params)) {
		return fail("invalid_params", "invalid_negrisk_params", asOfMs);
	}
	if (!Number.isFinite(asOfMs)) {
		return fail("invalid_state", "non_finite_as_of", asOfMs);
	}

	if (state.structure === "complete_partition_simplex") {
		if (state.completePartition !== true) {
			return fail("incomplete_partition", "partition_not_complete", asOfMs);
		}
		if (state.legs.length < 2) {
			return fail("invalid_state", "fewer_than_two_legs", asOfMs);
		}
		const targetNormId = state.targetLegId.trim();
		const seenIds = new Set<string>();
		const mids: number[] = [];
		const halfSpreads: number[] = [];
		let minObs = Number.POSITIVE_INFINITY;
		let maxObs = Number.NEGATIVE_INFINITY;
		let targetIdx = -1;

		for (let i = 0; i < state.legs.length; i += 1) {
			const leg = state.legs[i] as NegRiskLegQuote;
			const priced = validateAndPriceLeg(leg, asOfMs, params);
			if (!priced.ok) return fail(priced.reason, priced.detail, asOfMs);
			const normLegId = leg.legId.trim();
			if (seenIds.has(normLegId)) {
				return fail("invalid_state", "duplicate_leg_id", asOfMs);
			}
			seenIds.add(normLegId);
			if (leg.observedAtMs < minObs) minObs = leg.observedAtMs;
			if (leg.observedAtMs > maxObs) maxObs = leg.observedAtMs;
			mids.push(priced.mid);
			halfSpreads.push(priced.halfSpread);
			if (normLegId === targetNormId) targetIdx = i;
		}
		if (targetIdx < 0) {
			return fail("invalid_state", "target_leg_not_found", state.asOfMs);
		}
		if (maxObs - minObs > params.maxLegSkewMs) {
			return fail("stale_observation", "leg_timestamp_skew", state.asOfMs);
		}

		const sumMid = mids.reduce((acc, m) => acc + m, 0);
		if (!Number.isFinite(sumMid) || sumMid <= 0) {
			return fail("invalid_state", "invalid_mid_sum", state.asOfMs);
		}
		const targetMid = mids[targetIdx] as number;
		const targetHalfSpread = halfSpreads[targetIdx] as number;
		const pProportional = targetMid / sumMid;
		const exponent = solvePowerDevigExponent(mids);
		if (exponent === null) {
			return fail(
				"arbitrage_surface_violation",
				"power_devig_no_solution",
				state.asOfMs,
			);
		}
		const powerWeights = mids.map((m) => m ** exponent);
		const pPower = powerWeights[targetIdx] as number;
		const pStar =
			params.simplexMethod === "power_devig" ? pPower : pProportional;
		const uncertaintyProb = Math.min(
			0.5,
			Math.max(Math.abs(pPower - pProportional), targetHalfSpread),
		);

		return buildFairValueEstimate({
			modelId: NEGRISK_PARITY_MODEL_ID,
			modelSemver: NEGRISK_PARITY_MODEL_SEMVER,
			vertical: "negrisk_non_sports",
			pStar,
			uncertaintyProb,
			sigmaLogit: null,
			observedAtMs: minObs,
			asOfMs: state.asOfMs,
			sourceId: "fair_value:negrisk_simplex",
			regime:
				params.simplexMethod === "power_devig"
					? "simplex_power_devig"
					: "simplex_proportional",
			diagnostics: {
				structure: state.structure,
				legCount: state.legs.length,
				sumMid: Number(sumMid.toFixed(6)),
				overround: Number((sumMid - 1).toFixed(6)),
				powerExponent: Number(exponent.toFixed(6)),
				pPower: Number(pPower.toFixed(6)),
				pProportional: Number(pProportional.toFixed(6)),
				legSkewMs: maxObs - minObs,
			},
		});
	}

	if (state.structure === "cross_event_date_ladder") {
		if (state.clauseVerified !== true) {
			return fail(
				"unsupported_contract",
				"date_ladder_clause_unverified",
				state.asOfMs,
			);
		}
		if (state.coveredBuckets.length === 0) {
			return fail("invalid_state", "empty_covered_buckets", state.asOfMs);
		}
		const binPriced = validateAndPriceLeg(
			state.binaryLeg,
			state.asOfMs,
			params,
		);
		if (!binPriced.ok) {
			return fail(binPriced.reason, binPriced.detail, state.asOfMs);
		}
		const seenIds = new Set<string>([state.binaryLeg.legId.trim()]);
		let minObs = state.binaryLeg.observedAtMs;
		let maxObs = state.binaryLeg.observedAtMs;
		let sumBucketMids = 0;
		let sumBucketVar = 0;

		for (const bucket of state.coveredBuckets) {
			const priced = validateAndPriceLeg(bucket, asOfMs, params);
			if (!priced.ok) return fail(priced.reason, priced.detail, asOfMs);
			const normBucketId = bucket.legId.trim();
			if (seenIds.has(normBucketId)) {
				return fail("invalid_state", "duplicate_bucket_leg_id", asOfMs);
			}
			seenIds.add(normBucketId);
			if (bucket.observedAtMs < minObs) minObs = bucket.observedAtMs;
			if (bucket.observedAtMs > maxObs) maxObs = bucket.observedAtMs;
			sumBucketMids += priced.mid;
			sumBucketVar += priced.halfSpread * priced.halfSpread;
		}
		if (maxObs - minObs > params.maxLegSkewMs) {
			return fail("stale_observation", "leg_timestamp_skew", state.asOfMs);
		}

		const pNrSum = clampProb(sumBucketMids);
		const binVar = Math.max(1e-8, binPriced.halfSpread * binPriced.halfSpread);
		const nrVar = Math.max(1e-8, sumBucketVar);
		const wBin = 1 / binVar;
		const wNr = 1 / nrVar;
		const pStar = clampProb(
			(wBin * binPriced.mid + wNr * pNrSum) / (wBin + wNr),
		);
		const combinedHalfSpread = Math.sqrt(1 / (wBin + wNr));
		const parityGap = pNrSum - binPriced.mid;
		const uncertaintyProb = Math.min(
			0.5,
			Math.max(0.5 * Math.abs(parityGap), combinedHalfSpread),
		);

		return buildFairValueEstimate({
			modelId: NEGRISK_PARITY_MODEL_ID,
			modelSemver: NEGRISK_PARITY_MODEL_SEMVER,
			vertical: "negrisk_non_sports",
			pStar,
			uncertaintyProb,
			sigmaLogit: null,
			observedAtMs: minObs,
			asOfMs: state.asOfMs,
			sourceId: "fair_value:negrisk_date_ladder",
			regime: "cross_event_date_ladder_parity",
			diagnostics: {
				structure: state.structure,
				bucketCount: state.coveredBuckets.length,
				pBinary: Number(binPriced.mid.toFixed(6)),
				sumBucketMids: Number(sumBucketMids.toFixed(6)),
				pNrSum: Number(pNrSum.toFixed(6)),
				parityGap: Number(parityGap.toFixed(6)),
				legSkewMs: maxObs - minObs,
			},
		});
	}

	return fail("unsupported_contract", "unknown_negrisk_structure", asOfMs);
}

export const negriskParityFairValueModel: FairValueModel<
	NegRiskParityState,
	NegRiskParityParams
> = Object.freeze({
	modelId: NEGRISK_PARITY_MODEL_ID,
	modelSemver: NEGRISK_PARITY_MODEL_SEMVER,
	vertical: "negrisk_non_sports",
	stateSchemaVersion: NEGRISK_PARITY_STATE_SCHEMA,
	defaultParams: DEFAULT_NEGRISK_PARITY_PARAMS,
	evaluate: evaluateNegRiskParityFairValue,
});
