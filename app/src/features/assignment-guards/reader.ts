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

export interface AssignmentRiskReaderDeps {
	readonly limits: AssignmentGuardLimits;
	readonly algorithmId: string;
	/** Optional Slice B cutover safeguard: include open/unsettled `poly.rewards-maker` exposure. */
	readonly includeRewardsMakerOpen?: boolean;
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
	readonly now?: () => number;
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
		const { night, total } = await deps.exposureWindows({
			algorithm_id: deps.algorithmId,
			since: new Date(deps.limits.startMs),
			night_since: new Date(nightStartMs),
			...(deps.includeRewardsMakerOpen
				? { include_rewards_maker_open: true }
				: {}),
		});
		const conditionIds = [
			...new Set(total.map((row) => conditionIdOfMarketId(row.market_id))),
		];
		const marks =
			conditionIds.length > 0 ? await deps.readMarks(conditionIds) : [];
		return measureAssignmentRisk({ nightStartMs, night, total, marks });
	};
}
