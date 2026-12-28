// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/merge/drizzle-merge-jobs`
 * Purpose: Service-role Drizzle/Postgres implementation of `MergeJobsPort`
 *   backing `poly_merge_jobs` (task.1791071364).
 * Scope: Persistence only (`getServiceDb()` / `BYPASSRLS`). Tenant reads use
 *   `withTenantScope(appDb, ...)` via the `poly_merge_jobs_select` RLS policy.
 * Invariants:
 *   - LOWERCASE_HEX: all hex addresses and condition ids are lowercased before writes and lookups.
 *   - ACTIVE_PARTIAL_UNIQUE: `enqueue` conflicts on
 *     `(funder_address, condition_id) WHERE status IN ('pending', 'claimed', 'submitted', 'failed_transient')`.
 *   - REAPER_IS_FUNDER_SCOPED: `claimReaperCandidates` filters strictly on
 *     `funder_address = lower($funder)` (avoids `bug.5085`).
 *   - SKIP_LOCKED_FOR_WORKER: `claimNextPending` atomically claims one row in one `UPDATE`.
 * Side-effects: IO (Postgres).
 * Links: work/items/task.1791071364
 * @public
 */

import { and, eq, sql } from "drizzle-orm";

import type { Database } from "@/adapters/server/db/client";
import type {
	MergeFailureClass,
	MergeFlavor,
	MergeJob,
	MergeJobStatus,
	PolymarketProtocol,
} from "@/core";
import type {
	EnqueueMergeJobInput,
	EnqueueMergeJobResult,
	MergeJobsPort,
} from "@/ports";
import { polyMergeJobs } from "@/shared/db";

type Row = typeof polyMergeJobs.$inferSelect;

const STALE_CLAIM_RECLAIM_AFTER_MINUTES = 10;
const STALE_NULL_BLOCK_REAP_AFTER_MINUTES = 2;

function lowerHex(value: `0x${string}`): `0x${string}` {
	return value.toLowerCase() as `0x${string}`;
}

function mapRow(row: Row): MergeJob {
	return {
		id: row.id,
		billingAccountId: row.billingAccountId,
		funderAddress: row.funderAddress as `0x${string}`,
		conditionId: row.conditionId as `0x${string}`,
		yesPositionId: row.yesPositionId,
		noPositionId: row.noPositionId,
		protocol: row.protocol as PolymarketProtocol,
		flavor: row.flavor as MergeFlavor,
		collateralToken: row.collateralToken as `0x${string}`,
		mergeAmountAtomic: row.mergeAmountAtomic,
		expectedUsdcAtomic: row.expectedUsdcAtomic,
		status: row.status as MergeJobStatus,
		txHashes: (row.txHashes ?? []) as `0x${string}`[],
		attemptCount: row.attemptCount,
		errorClass: (row.errorClass as MergeFailureClass | null) ?? null,
		lastError: row.lastError,
		gasUsdEst: row.gasUsdEst,
		receiptBurnObserved: row.receiptBurnObserved,
		submittedAtBlock: row.submittedAtBlock ?? null,
		dryRun: row.dryRun,
		enqueuedAt: row.enqueuedAt,
		submittedAt: row.submittedAt,
		confirmedAt: row.confirmedAt,
		abandonedAt: row.abandonedAt,
		updatedAt: row.updatedAt,
	};
}

export class DrizzleMergeJobsAdapter implements MergeJobsPort {
	constructor(private readonly db: Database) {}

	async enqueue(input: EnqueueMergeJobInput): Promise<EnqueueMergeJobResult> {
		const funder = lowerHex(input.funderAddress);
		const conditionId = lowerHex(input.conditionId);
		const collateral = lowerHex(input.collateralToken);

		const inserted = await this.db
			.insert(polyMergeJobs)
			.values({
				billingAccountId: input.billingAccountId,
				funderAddress: funder,
				conditionId,
				yesPositionId: input.yesPositionId,
				noPositionId: input.noPositionId,
				protocol: input.protocol,
				flavor: input.flavor,
				collateralToken: collateral,
				mergeAmountAtomic: input.mergeAmountAtomic,
				expectedUsdcAtomic: input.expectedUsdcAtomic,
				gasUsdEst: input.gasUsdEst ?? null,
				dryRun: input.dryRun ?? true,
				...(input.status !== undefined ? { status: input.status } : {}),
			})
			.onConflictDoNothing({
				target: [polyMergeJobs.funderAddress, polyMergeJobs.conditionId],
				where: sql`${polyMergeJobs.status} IN ('pending', 'claimed', 'submitted', 'failed_transient')`,
			})
			.returning({ id: polyMergeJobs.id });

		const insertedRow = inserted[0];
		if (insertedRow !== undefined) {
			return { jobId: insertedRow.id, alreadyActive: false };
		}

		const existing = await this.db
			.select({ id: polyMergeJobs.id })
			.from(polyMergeJobs)
			.where(
				and(
					eq(polyMergeJobs.funderAddress, funder),
					eq(polyMergeJobs.conditionId, conditionId),
					sql`${polyMergeJobs.status} IN ('pending', 'claimed', 'submitted', 'failed_transient')`,
				),
			)
			.limit(1);

		return { jobId: existing[0]?.id ?? null, alreadyActive: true };
	}

	async claimNextPending(
		funderAddress: `0x${string}`,
	): Promise<MergeJob | null> {
		const funder = lowerHex(funderAddress);
		const result = await this.db.execute(sql`
			WITH next_job AS (
				SELECT id FROM ${polyMergeJobs}
				WHERE (
						status IN ('pending', 'failed_transient')
						OR (
							status = 'claimed'
							AND updated_at < now() - make_interval(mins => ${STALE_CLAIM_RECLAIM_AFTER_MINUTES})
						)
					)
					AND ${polyMergeJobs.funderAddress} = ${funder}
				ORDER BY enqueued_at ASC
				FOR UPDATE SKIP LOCKED
				LIMIT 1
			)
			UPDATE ${polyMergeJobs} AS j
			SET status = 'claimed', updated_at = now()
			FROM next_job
			WHERE j.id = next_job.id
			RETURNING j.id
		`);

		const rows = result as unknown as Array<{ id: string }>;
		const claimedId = rows[0]?.id;
		if (claimedId === undefined) return null;

		const fetched = await this.db
			.select()
			.from(polyMergeJobs)
			.where(eq(polyMergeJobs.id, claimedId))
			.limit(1);
		const row = fetched[0];
		return row ? mapRow(row) : null;
	}

	async hasSubmitted(funderAddress: `0x${string}`): Promise<boolean> {
		const funder = lowerHex(funderAddress);
		const rows = await this.db
			.select({ id: polyMergeJobs.id })
			.from(polyMergeJobs)
			.where(
				and(
					eq(polyMergeJobs.funderAddress, funder),
					eq(polyMergeJobs.status, "submitted"),
				),
			)
			.limit(1);
		return rows.length > 0;
	}

	async claimReaperCandidates(
		funderAddress: `0x${string}`,
		headBlock: bigint,
		finalityBlocks: bigint,
	): Promise<MergeJob[]> {
		const funder = lowerHex(funderAddress);
		const cutoff = headBlock - finalityBlocks;
		const rows = await this.db
			.select()
			.from(polyMergeJobs)
			.where(
				sql`${polyMergeJobs.funderAddress} = ${funder}
					AND ${polyMergeJobs.status} = 'submitted'
					AND (
						(${polyMergeJobs.submittedAtBlock} IS NOT NULL AND ${polyMergeJobs.submittedAtBlock} <= ${cutoff})
						OR (
							${polyMergeJobs.submittedAtBlock} IS NULL
							AND ${polyMergeJobs.submittedAt} < now() - make_interval(mins => ${STALE_NULL_BLOCK_REAP_AFTER_MINUTES})
						)
					)`,
			);
		return rows.map(mapRow);
	}

	async backfillSubmittedAtBlock(input: {
		readonly jobId: string;
		readonly submittedAtBlock: bigint;
		readonly receiptBurnObserved: boolean;
	}): Promise<void> {
		await this.db
			.update(polyMergeJobs)
			.set({
				submittedAtBlock: input.submittedAtBlock,
				receiptBurnObserved: input.receiptBurnObserved,
				updatedAt: new Date(),
			})
			.where(
				sql`${polyMergeJobs.id} = ${input.jobId}
					AND ${polyMergeJobs.status} = 'submitted'
					AND ${polyMergeJobs.submittedAtBlock} IS NULL`,
			);
	}

	async markSubmitted(input: {
		readonly jobId: string;
		readonly txHash: `0x${string}`;
		readonly submittedAtBlock: bigint | null;
		readonly receiptBurnObserved: boolean;
		readonly mergeAmountAtomic: string;
		readonly expectedUsdcAtomic: string;
	}): Promise<void> {
		await this.db
			.update(polyMergeJobs)
			.set({
				status: "submitted",
				txHashes: sql`array_append(${polyMergeJobs.txHashes}, ${lowerHex(input.txHash)})`,
				submittedAtBlock: input.submittedAtBlock,
				receiptBurnObserved: input.receiptBurnObserved,
				mergeAmountAtomic: input.mergeAmountAtomic,
				expectedUsdcAtomic: input.expectedUsdcAtomic,
				attemptCount: sql`${polyMergeJobs.attemptCount} + 1`,
				lastError: null,
				submittedAt: new Date(),
				updatedAt: new Date(),
			})
			.where(eq(polyMergeJobs.id, input.jobId));
	}

	async markConfirmed(input: {
		readonly jobId: string;
		readonly lastError?: string | null;
	}): Promise<void> {
		await this.db
			.update(polyMergeJobs)
			.set({
				status: "confirmed",
				...(input.lastError !== undefined
					? { lastError: input.lastError }
					: {}),
				confirmedAt: new Date(),
				updatedAt: new Date(),
			})
			.where(eq(polyMergeJobs.id, input.jobId));
	}

	async markSkipped(input: {
		readonly jobId: string;
		readonly reason: string;
	}): Promise<void> {
		await this.db
			.update(polyMergeJobs)
			.set({
				status: "skipped",
				lastError: input.reason,
				updatedAt: new Date(),
			})
			.where(eq(polyMergeJobs.id, input.jobId));
	}

	async markTransientFailure(input: {
		readonly jobId: string;
		readonly error: string;
	}): Promise<void> {
		await this.db
			.update(polyMergeJobs)
			.set({
				status: "failed_transient",
				lastError: input.error,
				attemptCount: sql`${polyMergeJobs.attemptCount} + 1`,
				updatedAt: new Date(),
			})
			.where(eq(polyMergeJobs.id, input.jobId));
	}

	async markAbandoned(input: {
		readonly jobId: string;
		readonly errorClass: MergeFailureClass;
		readonly error: string;
		readonly incrementAttemptCount?: boolean;
	}): Promise<void> {
		await this.db
			.update(polyMergeJobs)
			.set({
				status: "abandoned",
				errorClass: input.errorClass,
				lastError: input.error,
				...(input.incrementAttemptCount
					? { attemptCount: sql`${polyMergeJobs.attemptCount} + 1` }
					: {}),
				abandonedAt: new Date(),
				updatedAt: new Date(),
			})
			.where(eq(polyMergeJobs.id, input.jobId));
	}
}
