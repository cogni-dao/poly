// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Pure validation and monotone merge of durable unresolved accounting. */
import type { FillAccountingPending } from "./order-ledger.types";

export const FILL_ACCOUNTING_QUANTITY_TOLERANCE = 0.000001;

export function parseFillAccountingPending(
	value: unknown,
): FillAccountingPending | null {
	if (!value || typeof value !== "object") return null;
	const marker = value as FillAccountingPending;
	if (
		marker.quantityConflict !== undefined &&
		typeof marker.quantityConflict !== "boolean"
	)
		return null;
	if (
		[
			marker.billingAccountId,
			marker.conditionId,
			marker.tokenId,
			marker.orderId,
			marker.clientOrderId,
		].some((id) => typeof id !== "string" || id.length === 0) ||
		(marker.mode !== "live" && marker.mode !== "paper")
	)
		return null;
	if (
		[
			marker.matchedShares,
			marker.limitPrice,
			marker.firstPositiveAtMs,
			marker.latestMatchedIncreaseAtMs,
		].some(
			(n) =>
				n !== null && (typeof n !== "number" || !Number.isFinite(n) || n <= 0),
		)
	)
		return null;
	if (
		[marker.restingObservedAtMs, marker.nonRestingObservedAtMs].some(
			(n) =>
				n !== undefined &&
				(typeof n !== "number" || !Number.isFinite(n) || n <= 0),
		)
	)
		return null;
	if (marker.limitPrice !== null && marker.limitPrice > 1) return null;
	if (
		marker.matchedShares !== null &&
		(marker.firstPositiveAtMs === null ||
			marker.latestMatchedIncreaseAtMs === null)
	)
		return null;
	if (
		marker.firstPositiveAtMs !== null &&
		marker.latestMatchedIncreaseAtMs !== null &&
		marker.latestMatchedIncreaseAtMs < marker.firstPositiveAtMs
	)
		return null;
	return marker;
}

export function mergeFillAccountingPending(
	previous: unknown,
	incoming: FillAccountingPending,
): FillAccountingPending {
	const next = parseFillAccountingPending(incoming);
	if (!next) throw new Error("fill_accounting_pending_invalid");
	const prior = previous == null ? null : parseFillAccountingPending(previous);
	if (previous != null && !prior)
		throw new Error("fill_accounting_pending_invalid");
	if (!prior) return { ...next };
	for (const key of [
		"billingAccountId",
		"mode",
		"conditionId",
		"tokenId",
		"orderId",
		"clientOrderId",
	] as const) {
		if (prior[key] !== next[key])
			throw new Error("fill_accounting_pending_identity_mismatch");
	}
	const increased = (next.matchedShares ?? 0) > (prior.matchedShares ?? 0);
	return {
		...next,
		...(prior.quantityConflict || next.quantityConflict
			? { quantityConflict: true }
			: {}),
		...(prior.restingObservedAtMs !== undefined ||
		next.restingObservedAtMs !== undefined
			? {
					restingObservedAtMs: Math.max(
						prior.restingObservedAtMs ?? 0,
						next.restingObservedAtMs ?? 0,
					),
				}
			: {}),
		...(prior.nonRestingObservedAtMs !== undefined ||
		next.nonRestingObservedAtMs !== undefined
			? {
					nonRestingObservedAtMs: Math.max(
						prior.nonRestingObservedAtMs ?? 0,
						next.nonRestingObservedAtMs ?? 0,
					),
				}
			: {}),
		matchedShares:
			Math.max(prior.matchedShares ?? 0, next.matchedShares ?? 0) || null,
		limitPrice: Math.max(prior.limitPrice ?? 0, next.limitPrice ?? 0) || null,
		firstPositiveAtMs: prior.firstPositiveAtMs ?? next.firstPositiveAtMs,
		latestMatchedIncreaseAtMs: increased
			? Math.max(
					prior.latestMatchedIncreaseAtMs ?? 0,
					next.latestMatchedIncreaseAtMs ?? 0,
				) || null
			: (prior.latestMatchedIncreaseAtMs ?? next.latestMatchedIncreaseAtMs),
	};
}

/** Authenticated liveness ordering only; never a proof of completed accounting. */
export function isPendingResting(marker: FillAccountingPending): boolean {
	return (
		(marker.restingObservedAtMs ?? 0) > 0 &&
		(marker.restingObservedAtMs ?? 0) >= (marker.nonRestingObservedAtMs ?? 0)
	);
}

/** A successful authenticated quantity observation, without inventing realized cost. */
export function advanceFillAccountingPending(
	marker: FillAccountingPending,
	matchedShares: number,
	observedAtMs: number,
	limitPrice?: number | null,
): FillAccountingPending {
	if (
		!Number.isFinite(matchedShares) ||
		matchedShares <= 0 ||
		!Number.isFinite(observedAtMs) ||
		observedAtMs <= 0
	)
		throw new Error("fill_accounting_pending_invalid");
	const floor = marker.matchedShares ?? 0;
	const tolerance = Math.max(
		FILL_ACCOUNTING_QUANTITY_TOLERANCE,
		floor * 1e-9,
		matchedShares * 1e-9,
	);
	return mergeFillAccountingPending(marker, {
		...marker,
		matchedShares,
		...(limitPrice !== undefined && limitPrice !== null ? { limitPrice } : {}),
		firstPositiveAtMs: marker.firstPositiveAtMs ?? observedAtMs,
		latestMatchedIncreaseAtMs:
			matchedShares > floor
				? observedAtMs
				: (marker.latestMatchedIncreaseAtMs ?? observedAtMs),
		...(matchedShares + tolerance < floor ? { quantityConflict: true } : {}),
	});
}

/** Compare the durable observation token, independent of JSON object key order. */
export function sameFillAccountingPending(
	left: FillAccountingPending,
	right: FillAccountingPending,
): boolean {
	return (
		(
			[
				"billingAccountId",
				"mode",
				"conditionId",
				"tokenId",
				"orderId",
				"clientOrderId",
				"matchedShares",
				"limitPrice",
				"firstPositiveAtMs",
				"latestMatchedIncreaseAtMs",
				"restingObservedAtMs",
				"nonRestingObservedAtMs",
			] as const
		).every((key) => left[key] === right[key]) &&
		(left.quantityConflict ?? false) === (right.quantityConflict ?? false)
	);
}
