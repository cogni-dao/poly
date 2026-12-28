// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `features/merge`
 * Purpose: Barrel export for the CTF / Protocol V2 merge worker.
 * Scope: Re-exports only.
 * Side-effects: none
 * Links: work/items/task.1791071364
 * @public
 */

export {
	type EnqueueMatchedPairsDeps,
	type EnqueueMatchedPairsResult,
	enqueueMatchedPairsForAccount,
	MERGE_SKIP_COOLDOWN_MS,
	type OpenLiveFillLotRow,
	type ReadRecentlySkippedParams,
} from "./matched-pair-scanner";
export {
	type AccountMergePolicy,
	type MergeDispatchInput,
	type MergePipelineMode,
	MergeWorker,
	type MergeWorkerDeps,
	observeReceiptBurn,
} from "./merge-worker";
