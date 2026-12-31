// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/lineage-retention`
 * Purpose: Public barrel for the stored algorithm-lineage retention service and
 *   its dry-run walk (poly-storage-retention). SQL-only; imports `shared` and `@cogni/db-client` only.
 * Scope: Retention of stored position-gap lineage rows. Never plans, places or cancels orders.
 * Side-effects: none at import.
 * @public
 */

export {
	type AdvanceDryRunWalkOptions,
	advanceDryRunWalk,
	DRY_RUN_MIN_WINDOW_ROWS,
	DRY_RUN_REFRESH_MS,
	DRY_RUN_TICK_FAILURES,
	DRY_RUN_UNIT_FAILURES,
	DRY_RUN_WINDOW_ROWS,
	type DryRunGroup,
	type DryRunRuns,
	type DryRunSnapshots,
	type DryRunStore,
	isWalkDone,
	resetDryRunWalk,
	startDryRunWalk,
	summarizeDryRunWalk,
	WALK_BEGINNING,
	WALK_END,
	type WalkUnit,
} from "./position-gap-lineage-dry-run";
export * from "./position-gap-lineage-retention";
