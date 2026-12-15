// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/copy-trade/runtime`
 * Purpose: Runtime barrel for `poly.copy-mirror.*` fill-mirror and
 *   position-gap execution, target sources, book reads, and lineage retention.
 * @public
 */

export * from "./mirror-pipeline";
export * from "./position-gap-actor";
export * from "./position-gap-failure-backoff";
export * from "./position-gap-fill-evidence";
export {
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
export * from "./position-gap-placement-errors";
export * from "./position-gap-runtime-store";
export * from "./position-gap-target-refresh";
export * from "./target-book-reads";
export * from "./target-fill-book";
export * from "./target-source";
