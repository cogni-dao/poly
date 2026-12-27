// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@ports/merge-jobs`
 * Purpose: Persistence contract for `poly_merge_jobs` (task.1791071364).
 * Scope: Interface only — no DB queries, no chain reads.
 * Invariants:
 *   - REAPER_IS_FUNDER_SCOPED — `claimReaperCandidates` MUST take `funderAddress`
 *     and filter strictly by lowercase `funder_address` (avoids `bug.5085`).
 *   - LOWERCASE_HEX — adapters lowercase `funderAddress`, `conditionId`, and
 *     `collateralToken` on every write and lookup.
 * Side-effects: none
 * Links: work/items/task.1791071364
 * @public
 */

import type {
	MergeFailureClass,
	MergeFlavor,
	MergeJob,
	MergeJobStatus,
	PolymarketProtocol,
} from "@/core";

export interface EnqueueMergeJobInput {
	readonly billingAccountId: string;
	readonly funderAddress: `0x${string}`;
	readonly conditionId: `0x${string}`;
	readonly yesPositionId: string;
	readonly noPositionId: string;
	readonly protocol: PolymarketProtocol;
	readonly flavor: MergeFlavor;
	readonly collateralToken: `0x${string}`;
	readonly mergeAmountAtomic: string;
	readonly expectedUsdcAtomic: string;
	readonly gasUsdEst?: string | null;
	readonly dryRun?: boolean;
	readonly status?: MergeJobStatus;
}

export interface EnqueueMergeJobResult {
	readonly jobId: string | null;
	readonly alreadyActive: boolean;
}

export interface MergeJobsPort {
	enqueue(input: EnqueueMergeJobInput): Promise<EnqueueMergeJobResult>;

	claimNextPending(funderAddress: `0x${string}`): Promise<MergeJob | null>;

	/** Returns true if at least one `status = 'submitted'` row exists for this funder (zero RPC when false). */
	hasSubmitted(funderAddress: `0x${string}`): Promise<boolean>;

	claimReaperCandidates(
		funderAddress: `0x${string}`,
		headBlock: bigint,
		finalityBlocks: bigint,
	): Promise<MergeJob[]>;

	markSubmitted(input: {
		readonly jobId: string;
		readonly txHash: `0x${string}`;
		readonly submittedAtBlock: bigint | null;
		readonly receiptBurnObserved: boolean;
		readonly mergeAmountAtomic: string;
		readonly expectedUsdcAtomic: string;
	}): Promise<void>;

	backfillSubmittedAtBlock(input: {
		readonly jobId: string;
		readonly submittedAtBlock: bigint;
		readonly receiptBurnObserved: boolean;
	}): Promise<void>;

	markConfirmed(input: {
		readonly jobId: string;
		readonly lastError?: string | null;
	}): Promise<void>;

	markSkipped(input: {
		readonly jobId: string;
		readonly reason: string;
	}): Promise<void>;

	markTransientFailure(input: {
		readonly jobId: string;
		readonly error: string;
	}): Promise<void>;

	markAbandoned(input: {
		readonly jobId: string;
		readonly errorClass: MergeFailureClass;
		readonly error: string;
		readonly incrementAttemptCount?: boolean;
	}): Promise<void>;
}
