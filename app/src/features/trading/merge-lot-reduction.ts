// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/trading/merge-lot-reduction`
 * Purpose: Pure, zero-I/O FIFO lot retirement and chronological confirmed
 *   `poly_merge_jobs` reducer shared by `order-ledger.ts` and
 *   `scripts/quant/catalog-replay-lib.ts` (task.1791071372).
 * Scope: Pure deterministic math only. Zero DB/network/clock/env imports.
 * Invariants:
 *   - OLDEST_FIRST_FIFO — retires oldest lots first, matching
 *     `exposureExpressions().lots` and `plan.ts:1005-1022` (`unmatchedHeavyBasis`).
 *   - OVER_SUBTRACTION_CLAMP — each confirmed job clamps `jobMerged` to
 *     `min(mergedShares, remainingYes, remainingNo)` and scales proceeds
 *     proportionally (`expectedUsdc * (jobMerged / mergedShares)`).
 *   - ANOMALOUS_COST_FAIL_SAFE — if any retired lot has missing, non-finite,
 *     or `<= 0` cost, `jobLoss` clamps `>= 0` so broken cost data can never
 *     fabricate profit credit inside risk guards.
 * Links: work/items/task.1791071372, https://poly.cognidao.org/knowledge/rewards-maker-design
 * @public
 */

/** Matches `HEDGE_LOT_SUM_TOLERANCE` in `app/src/features/algorithms/market-maker/planner/plan.ts:982` without editing `plan.ts`. */
export const HEDGE_LOT_SUM_TOLERANCE = 1e-6;

/** Warn threshold when a confirmed merge exceeds open paired lots (`CAP_DUST_SHARES` parity). */
export const MERGE_OVER_SUBTRACTION_WARN_EPS = 0.05;

const LOT_DUST_EPS = 1e-9;

export interface MergeableLot {
	readonly shares: number;
	readonly costUsdc: number;
}

export interface TimedMergeableLot extends MergeableLot {
	readonly atMs: number;
	readonly clientOrderId: string;
	readonly createdAtMs: number;
}

export interface ConfirmedMergeJob {
	readonly id: string;
	readonly yesPositionId: string;
	readonly noPositionId: string;
	readonly mergeAmountAtomic: string;
	readonly expectedUsdcAtomic: string;
	readonly confirmedAtMs: number;
}

export interface RetireMergedLotsResult<T extends MergeableLot> {
	readonly remaining: T[];
	readonly retired: T[];
	readonly retiredShares: number;
	readonly retiredCostUsdc: number;
	readonly anomalousCost: boolean;
}

export interface ApplyConfirmedMergesResult<T extends MergeableLot> {
	readonly remainingByToken: Map<string, T[]>;
	readonly retiredSharesByToken: Map<string, number>;
	readonly retiredCostByToken: Map<string, number>;
	readonly retiredNightSharesByToken: Map<string, number>;
	readonly retiredNightCostByToken: Map<string, number>;
	readonly totalMergedLossUsd: number;
	readonly nightMergedLossUsd: number;
	readonly exceedsOpenLotsCount: number;
	readonly anomalousCostCount: number;
	readonly invalidProceedsCount: number;
	readonly appliedJobs: number;
}

function parsePositiveAtomicUsdOrShares(raw: string): number | null {
	if (!/^[1-9][0-9]*$/.test(raw)) return null;
	try {
		const atomic = BigInt(raw);
		if (atomic <= 0n) return null;
		const scaled = Number(atomic) / 1e6;
		return Number.isFinite(scaled) && scaled > 0 ? scaled : null;
	} catch {
		return null;
	}
}

function sumShares(lots: readonly MergeableLot[]): number {
	let total = 0;
	for (const lot of lots) {
		if (Number.isFinite(lot.shares) && lot.shares > 0) total += lot.shares;
	}
	return total;
}

function addToMap(map: Map<string, number>, key: string, delta: number): void {
	if (!(delta > 0)) return;
	map.set(key, (map.get(key) ?? 0) + delta);
}

/**
 * Retire `mergedShares` from `lots` oldest-first without mutating inputs.
 * Full lots drop cleanly; partial lots split linearly; dust `<= 1e-9` drops.
 */
export function retireMergedLotsFifo<T extends MergeableLot>(
	lots: readonly T[],
	mergedShares: number,
): RetireMergedLotsResult<T> {
	const remaining: T[] = [];
	const retired: T[] = [];
	if (!(mergedShares > 0) || !Number.isFinite(mergedShares)) {
		for (const lot of lots) {
			if (Number.isFinite(lot.shares) && lot.shares > LOT_DUST_EPS) {
				remaining.push({ ...lot });
			}
		}
		return {
			remaining,
			retired,
			retiredShares: 0,
			retiredCostUsdc: 0,
			anomalousCost: false,
		};
	}

	let left = mergedShares;
	let retiredShares = 0;
	let retiredCostUsdc = 0;
	let anomalousCost = false;

	for (const lot of lots) {
		if (!Number.isFinite(lot.shares) || lot.shares <= LOT_DUST_EPS) continue;
		if (left <= LOT_DUST_EPS) {
			remaining.push({ ...lot });
			continue;
		}
		const badCost = !Number.isFinite(lot.costUsdc) || lot.costUsdc <= 0;
		if (lot.shares <= left + LOT_DUST_EPS) {
			const take = lot.shares;
			const takeCost = badCost ? 0 : lot.costUsdc;
			if (badCost) anomalousCost = true;
			retiredShares += take;
			retiredCostUsdc += takeCost;
			retired.push({ ...lot, shares: take, costUsdc: takeCost });
			left = Math.max(0, left - take);
		} else {
			const take = left;
			const remainShares = lot.shares - take;
			const takeCost = badCost ? 0 : lot.costUsdc * (take / lot.shares);
			const remainCost = badCost
				? lot.costUsdc
				: lot.costUsdc * (remainShares / lot.shares);
			if (badCost) anomalousCost = true;
			retiredShares += take;
			retiredCostUsdc += takeCost;
			retired.push({ ...lot, shares: take, costUsdc: takeCost });
			if (remainShares > LOT_DUST_EPS) {
				remaining.push({ ...lot, shares: remainShares, costUsdc: remainCost });
			}
			left = 0;
		}
	}

	return {
		remaining,
		retired,
		retiredShares,
		retiredCostUsdc,
		anomalousCost,
	};
}

/**
 * Apply confirmed non-dry-run merge jobs chronologically (`confirmedAtMs ASC, id ASC`)
 * over per-token FIFO lots. Pair-level realized loss (`retiredCost - expectedUsdc`)
 * is signed (`+` = loss, `-` = profit) and attributed to `night` iff
 * `job.confirmedAtMs >= nightSinceMs`. Surviving `night` deltas track retired
 * lots whose own `createdAtMs >= nightSinceMs`.
 */
export function applyConfirmedMergesFifo<T extends TimedMergeableLot>(input: {
	readonly lotsByToken: ReadonlyMap<string, readonly T[]>;
	readonly jobs: readonly ConfirmedMergeJob[];
	readonly nightSinceMs?: number | undefined;
}): ApplyConfirmedMergesResult<T> {
	const remainingByToken = new Map<string, T[]>();
	for (const [tokenId, lots] of input.lotsByToken) {
		remainingByToken.set(
			tokenId,
			lots.map((l) => ({ ...l })),
		);
	}
	const retiredSharesByToken = new Map<string, number>();
	const retiredCostByToken = new Map<string, number>();
	const retiredNightSharesByToken = new Map<string, number>();
	const retiredNightCostByToken = new Map<string, number>();

	let totalMergedLossUsd = 0;
	let nightMergedLossUsd = 0;
	let exceedsOpenLotsCount = 0;
	let anomalousCostCount = 0;
	let invalidProceedsCount = 0;
	let appliedJobs = 0;

	const orderedJobs = [...input.jobs].sort(
		(a, b) =>
			a.confirmedAtMs - b.confirmedAtMs ||
			(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	);

	for (const job of orderedJobs) {
		const mergedShares = parsePositiveAtomicUsdOrShares(job.mergeAmountAtomic);
		const rawExpectedUsdc = parsePositiveAtomicUsdOrShares(
			job.expectedUsdcAtomic,
		);
		if (mergedShares === null || rawExpectedUsdc === null) {
			invalidProceedsCount += 1;
			continue;
		}
		if (job.yesPositionId === job.noPositionId) {
			invalidProceedsCount += 1;
			continue;
		}

		const yesLots = remainingByToken.get(job.yesPositionId) ?? [];
		const noLots = remainingByToken.get(job.noPositionId) ?? [];
		const remYes = sumShares(yesLots);
		const remNo = sumShares(noLots);
		const minRem = Math.min(remYes, remNo);

		if (mergedShares > minRem + MERGE_OVER_SUBTRACTION_WARN_EPS) {
			exceedsOpenLotsCount += 1;
		}

		const jobMerged = Math.min(mergedShares, minRem);
		if (!(jobMerged > LOT_DUST_EPS)) continue;

		const yesRet = retireMergedLotsFifo(yesLots, jobMerged);
		const noRet = retireMergedLotsFifo(noLots, jobMerged);
		remainingByToken.set(job.yesPositionId, yesRet.remaining);
		remainingByToken.set(job.noPositionId, noRet.remaining);

		addToMap(retiredSharesByToken, job.yesPositionId, yesRet.retiredShares);
		addToMap(retiredCostByToken, job.yesPositionId, yesRet.retiredCostUsdc);
		addToMap(retiredSharesByToken, job.noPositionId, noRet.retiredShares);
		addToMap(retiredCostByToken, job.noPositionId, noRet.retiredCostUsdc);

		if (input.nightSinceMs !== undefined) {
			for (const slice of yesRet.retired) {
				if (slice.createdAtMs >= input.nightSinceMs) {
					addToMap(retiredNightSharesByToken, job.yesPositionId, slice.shares);
					addToMap(retiredNightCostByToken, job.yesPositionId, slice.costUsdc);
				}
			}
			for (const slice of noRet.retired) {
				if (slice.createdAtMs >= input.nightSinceMs) {
					addToMap(retiredNightSharesByToken, job.noPositionId, slice.shares);
					addToMap(retiredNightCostByToken, job.noPositionId, slice.costUsdc);
				}
			}
		}

		const jobExpectedUsdc = rawExpectedUsdc * (jobMerged / mergedShares);
		const jobRetiredCost = yesRet.retiredCostUsdc + noRet.retiredCostUsdc;
		const rawJobLoss = jobRetiredCost - jobExpectedUsdc;
		if (!Number.isFinite(jobExpectedUsdc) || !Number.isFinite(rawJobLoss)) {
			invalidProceedsCount += 1;
			appliedJobs += 1;
			continue;
		}

		let jobLoss = rawJobLoss;
		if (yesRet.anomalousCost || noRet.anomalousCost) {
			anomalousCostCount += 1;
			jobLoss = Math.max(0, rawJobLoss);
		}
		totalMergedLossUsd += jobLoss;
		if (
			input.nightSinceMs !== undefined &&
			job.confirmedAtMs >= input.nightSinceMs
		) {
			nightMergedLossUsd += jobLoss;
		}
		appliedJobs += 1;
	}

	return {
		remainingByToken,
		retiredSharesByToken,
		retiredCostByToken,
		retiredNightSharesByToken,
		retiredNightCostByToken,
		totalMergedLossUsd,
		nightMergedLossUsd,
		exceedsOpenLotsCount,
		anomalousCostCount,
		invalidProceedsCount,
		appliedJobs,
	};
}
