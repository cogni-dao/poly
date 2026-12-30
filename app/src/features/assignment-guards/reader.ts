// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/assignment-guards/reader`
 * Purpose: One risk reading for an assignment guard, composed over injected
 *   ports: the tenant ledger's grouped fills for one algorithm and the Gamma
 *   market read.
 * Scope: IO only through its ports; the measurement is `measureAssignmentRisk`.
 * Invariants:
 *   - ONE_EXPOSURE_READ — both exposure windows come from one ledger read per
 *     call (bug.5281), then the marks are read in one batch.
 *   - ABSENT_IS_OLD — when `readRewardsIncome` is omitted, no income offset is
 *     passed to `measureAssignmentRisk` (defaults to `0`).
 *   - CONSERVATIVE_INCOME_CREDIT — a failing, incomplete, non-finite, negative,
 *     or invalid-wallet rewards income read credits `0` and never triggers the
 *     ledger/mark unreadable halt.
 * Side-effects: IO through the injected ports.
 * Links: https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate
 * @public
 */

import type { AlgorithmExposureWindows } from "@/features/trading";
import {
	type AssignmentGuardLimits,
	type AssignmentMarketMark,
	type AssignmentRiskReading,
	conditionIdOfMarketId,
	guardNightStartMs,
	measureAssignmentRisk,
} from "./limits";

const LOWERCASE_WALLET_PATTERN = /^0x[0-9a-f]{40}$/;

export interface AssignmentRewardsIncomeReading {
	readonly totalUsd: number;
	readonly nightUsd: number;
	/** Optional completeness flag; false conservatively credits `0`. */
	readonly complete?: boolean;
}

export interface AssignmentRiskReaderDeps {
	readonly limits: AssignmentGuardLimits;
	readonly algorithmId: string;
	/** Optional Slice B cutover safeguard: include open/unsettled `poly.rewards-maker` exposure. */
	readonly includeRewardsMakerOpen?: boolean;
	/** Lowercased funder/wallet address scoped to this executor (`NO_ENV_FORK`). */
	readonly walletAddress?: string | undefined;
	/** The quoting tenant's two-window ledger read (`TenantOrderLedger.algorithmExposureWindows`). */
	readonly exposureWindows: (args: {
		algorithm_id: string;
		since: Date;
		night_since: Date;
		include_rewards_maker_open?: boolean;
	}) => Promise<AlgorithmExposureWindows>;
	/** Gamma rows of these conditions, open and closed. */
	readonly readMarks: (
		conditionIds: readonly string[],
	) => Promise<readonly AssignmentMarketMark[]>;
	/**
	 * Optional DB-only read of verified Liquidity Rewards income unambiguously
	 * attributed to `(algorithm_id, wallet_address)`. Never calls HTTP upstream.
	 */
	readonly readRewardsIncome?: (args: {
		algorithm_id: string;
		wallet_address: string;
		since: Date;
		night_since: Date;
	}) => Promise<AssignmentRewardsIncomeReading | null>;
	/** Optional hook invoked only when `readRewardsIncome` fails or returns invalid data. */
	readonly onRewardsIncomeError?: (error: unknown) => void;
	readonly now?: () => number;
}

function sanitizePositiveUsd(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: 0;
}

/** Read both exposure windows in one ledger read per call, then batch the marks. */
export function createAssignmentRiskReader(
	deps: AssignmentRiskReaderDeps,
): () => Promise<AssignmentRiskReading> {
	const now = deps.now ?? Date.now;
	return async () => {
		const nightStartMs = Math.max(
			guardNightStartMs(now()),
			deps.limits.startMs,
		);
		const since = new Date(deps.limits.startMs);
		const nightSince = new Date(nightStartMs);
		const {
			night,
			total,
			own_gross_total,
			merged_realized_loss_usd,
			night_merged_realized_loss_usd,
		} = await deps.exposureWindows({
			algorithm_id: deps.algorithmId,
			since,
			night_since: nightSince,
			...(deps.includeRewardsMakerOpen
				? { include_rewards_maker_open: true }
				: {}),
		});
		const mergedLossFields = {
			...(merged_realized_loss_usd !== undefined
				? { mergedRealizedLossUsd: merged_realized_loss_usd }
				: {}),
			...(night_merged_realized_loss_usd !== undefined
				? { nightMergedRealizedLossUsd: night_merged_realized_loss_usd }
				: {}),
		};
		const eProcessFields = deps.limits.eProcess
			? {
					eProcess: deps.limits.eProcess,
					eProcessRows:
						own_gross_total ??
						(merged_realized_loss_usd === undefined ? total : []),
				}
			: {};
		const scopedCapFields =
			deps.limits.maxMarketCostUsd !== undefined ||
			deps.limits.maxEventCostUsd !== undefined
				? { trackScopedOpenCost: true }
				: {};
		const conditionIds = [
			...new Set([
				...total.map((row) => conditionIdOfMarketId(row.market_id)),
				...(deps.limits.eProcess
					? (own_gross_total ?? []).map((row) =>
							conditionIdOfMarketId(row.market_id),
						)
					: []),
			]),
		];
		const marks =
			conditionIds.length > 0 ? await deps.readMarks(conditionIds) : [];

		if (!deps.readRewardsIncome) {
			return measureAssignmentRisk({
				nightStartMs,
				night,
				total,
				marks,
				...mergedLossFields,
				...eProcessFields,
				...scopedCapFields,
			});
		}

		const walletAddress = deps.walletAddress?.toLowerCase();
		if (!walletAddress || !LOWERCASE_WALLET_PATTERN.test(walletAddress)) {
			return measureAssignmentRisk({
				nightStartMs,
				night,
				total,
				marks,
				...mergedLossFields,
				...eProcessFields,
				...scopedCapFields,
			});
		}

		let rewardsIncomeUsd = 0;
		let nightRewardsIncomeUsd = 0;
		try {
			const income = await deps.readRewardsIncome({
				algorithm_id: deps.algorithmId,
				wallet_address: walletAddress,
				since,
				night_since: nightSince,
			});
			if (income !== null && income.complete !== false) {
				if (
					!Number.isFinite(income.totalUsd) ||
					income.totalUsd < 0 ||
					!Number.isFinite(income.nightUsd) ||
					income.nightUsd < 0
				) {
					deps.onRewardsIncomeError?.(
						new Error("rewards_income_invalid_reading"),
					);
				} else {
					rewardsIncomeUsd = sanitizePositiveUsd(income.totalUsd);
					nightRewardsIncomeUsd = sanitizePositiveUsd(income.nightUsd);
				}
			}
		} catch (error) {
			deps.onRewardsIncomeError?.(error);
		}

		return measureAssignmentRisk({
			nightStartMs,
			night,
			total,
			marks,
			...mergedLossFields,
			...eProcessFields,
			...scopedCapFields,
			rewardsIncomeUsd,
			nightRewardsIncomeUsd,
		});
	};
}
