// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `features/merge`
 * Purpose: Barrel for on-demand gasless CTF matched-pair merge recycling (task.1791071119 Phase A).
 * @public
 */

export {
	isAutoMergeEnabled,
	type MergeLoggerLike,
	type MergeMatchedPairsDeps,
	type MergeMatchedPairsInput,
	type MergeMatchedPairsResult,
	type MergePositionsCallInput,
	type MergePositionsCallResult,
	type MergePositionsFn,
	type MergeReceiptLog,
	type MergeTransactionReceipt,
	mergeMatchedPairsForCondition,
} from "./merge-matched-pairs";
