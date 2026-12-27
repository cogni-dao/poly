// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@core/merge/types`
 * Purpose: Pure domain types for the CTF / Protocol V2 (`pm_v2`) matched-share
 *   `mergePositions` / `Router.merge` pipeline (task.1791071364).
 * Scope: Types only — no DB, no chain, no I/O.
 * Invariants: Mirrors `poly_merge_jobs` CHECK constraints in migration `0141_poly_merge_jobs.sql`.
 * Side-effects: none
 * Links: work/items/task.1791071364
 * @public
 */

import type { PolymarketProtocol } from "@cogni/poly-market-provider/adapters/polymarket";
import type { MergeFlavor } from "@cogni/poly-market-provider/policy";

export type { PolymarketProtocol } from "@cogni/poly-market-provider/adapters/polymarket";
export type { MergeFlavor } from "@cogni/poly-market-provider/policy";

export type MergeJobStatus =
	| "pending"
	| "claimed"
	| "submitted"
	| "confirmed"
	| "failed_transient"
	| "abandoned"
	| "skipped";

export type MergeFailureClass = "transient_exhausted" | "malformed";

export type MergePipelineMode = "off" | "dry_run" | "live";

export interface MergeJob {
	readonly id: string;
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
	readonly status: MergeJobStatus;
	readonly txHashes: readonly `0x${string}`[];
	readonly attemptCount: number;
	readonly errorClass: MergeFailureClass | null;
	readonly lastError: string | null;
	readonly gasUsdEst: string | null;
	readonly receiptBurnObserved: boolean | null;
	readonly submittedAtBlock: bigint | null;
	readonly dryRun: boolean;
	readonly enqueuedAt: Date;
	readonly submittedAt: Date | null;
	readonly confirmedAt: Date | null;
	readonly abandonedAt: Date | null;
	readonly updatedAt: Date;
}
