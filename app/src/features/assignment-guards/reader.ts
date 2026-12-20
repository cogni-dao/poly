// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/assignment-guards/reader`
 * Purpose: One risk reading for an assignment guard, composed over injected
 *   ports: the tenant ledger's grouped fills for one algorithm and the Gamma
 *   market read.
 * Scope: IO only through its ports; the measurement is `measureAssignmentRisk`.
 * Invariants:
 *   - ONE_READ_PER_WINDOW — each distinct exposure window is read once per
 *     call, then the marks are read in one batch.
 * Side-effects: IO through the injected ports.
 * Links: https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate
 * @public
 */

import type { AlgorithmExposureRow } from "@/features/trading";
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
	/** The quoting tenant's ledger read (`TenantOrderLedger.algorithmExposureSince`). */
	readonly exposureSince: (args: {
		algorithm_id: string;
		since: Date;
	}) => Promise<readonly AlgorithmExposureRow[]>;
	/** Gamma rows of these conditions, open and closed. */
	readonly readMarks: (
		conditionIds: readonly string[],
	) => Promise<readonly AssignmentMarketMark[]>;
	readonly now?: () => number;
}

/** Read each distinct exposure window once per call, then batch the marks. */
export function createAssignmentRiskReader(
	deps: AssignmentRiskReaderDeps,
): () => Promise<AssignmentRiskReading> {
	const now = deps.now ?? Date.now;
	return async () => {
		const nightStartMs = Math.max(
			guardNightStartMs(now()),
			deps.limits.startMs,
		);
		const exposure = (since: number) =>
			deps.exposureSince({
				algorithm_id: deps.algorithmId,
				since: new Date(since),
			});
		const nightRead = exposure(nightStartMs);
		const [night, total] = await Promise.all([
			nightRead,
			nightStartMs === deps.limits.startMs
				? nightRead
				: exposure(deps.limits.startMs),
		]);
		const conditionIds = [
			...new Set(total.map((row) => conditionIdOfMarketId(row.market_id))),
		];
		const marks =
			conditionIds.length > 0 ? await deps.readMarks(conditionIds) : [];
		return measureAssignmentRisk({ nightStartMs, night, total, marks });
	};
}
