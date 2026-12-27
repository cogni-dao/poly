// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/poly-merge-jobs-rls.int.test`
 * Purpose: Verify migration `0141_poly_merge_jobs.sql` constraints, partial
 *   unique active index (including `failed_transient`), lowercase normalization,
 *   atomic numeric CHECKs, `FORCE ROW LEVEL SECURITY` tenant isolation under
 *   `withTenantScope(appDb, ...)`, and funder-scoped `claimReaperCandidates`
 *   (task.1791071364).
 * Scope: Real Postgres component testcontainer.
 * Links: work/items/task.1791071364
 * @internal
 */

import { randomUUID } from "node:crypto";
import { toUserId, userActor } from "@cogni/ids";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppDb, withTenantScope } from "@/adapters/server/db/client";
import { DrizzleMergeJobsAdapter } from "@/adapters/server/merge";
import { billingAccounts, polyMergeJobs, users } from "@/shared/db/schema";

const FUNDER_A = `0x${"a".repeat(40)}` as const;
const FUNDER_B = `0x${"b".repeat(40)}` as const;
const PUSD = "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb" as const;
const CID_1 = `0x${"1".repeat(62)}00` as const;
const CID_2 = `0x${"2".repeat(62)}00` as const;

describe("poly_merge_jobs schema, RLS & adapter invariants (task.1791071364)", () => {
	const appDb = getAppDb();
	const seedDb = getSeedDb();
	const adapter = new DrizzleMergeJobsAdapter(seedDb);

	const userA = randomUUID();
	const userB = randomUUID();
	const acctA = randomUUID();
	const acctB = randomUUID();

	beforeAll(async () => {
		await seedDb.insert(users).values([
			{ id: userA, name: "merge-rls-a", walletAddress: FUNDER_A },
			{ id: userB, name: "merge-rls-b", walletAddress: FUNDER_B },
		]);
		await seedDb.insert(billingAccounts).values([
			{ id: acctA, ownerUserId: userA, balanceCredits: 0n },
			{ id: acctB, ownerUserId: userB, balanceCredits: 0n },
		]);
	}, 60_000);

	afterAll(async () => {
		await seedDb
			.delete(polyMergeJobs)
			.where(inArray(polyMergeJobs.billingAccountId, [acctA, acctB]));
		await seedDb
			.delete(billingAccounts)
			.where(inArray(billingAccounts.id, [acctA, acctB]));
		await seedDb.delete(users).where(inArray(users.id, [userA, userB]));
	}, 60_000);

	it("enforces owner-scoped SELECT, blocks cross-tenant reads, and blocks tenant INSERTs", async () => {
		const upperFunderA = `0x${"A".repeat(40)}` as `0x${string}`;
		const enqueued = await adapter.enqueue({
			billingAccountId: acctA,
			funderAddress: upperFunderA,
			conditionId: CID_1,
			yesPositionId: "10",
			noPositionId: "11",
			protocol: "pm_v2",
			flavor: "pm-v2-router",
			collateralToken: PUSD,
			mergeAmountAtomic: "20000000",
			expectedUsdcAtomic: "20000000",
		});
		expect(enqueued.alreadyActive).toBe(false);
		expect(enqueued.jobId).not.toBeNull();

		const ownRows = await withTenantScope(
			appDb,
			userActor(toUserId(userA)),
			(tx) =>
				tx
					.select()
					.from(polyMergeJobs)
					.where(eq(polyMergeJobs.billingAccountId, acctA)),
		);
		expect(ownRows).toHaveLength(1);
		expect(ownRows[0]?.funderAddress).toBe(FUNDER_A);
		expect(ownRows[0]?.dryRun).toBe(true);

		const otherRows = await withTenantScope(
			appDb,
			userActor(toUserId(userB)),
			(tx) =>
				tx
					.select()
					.from(polyMergeJobs)
					.where(eq(polyMergeJobs.billingAccountId, acctA)),
		);
		expect(otherRows).toHaveLength(0);

		await expect(
			withTenantScope(appDb, userActor(toUserId(userA)), (tx) =>
				tx.execute(sql`
					INSERT INTO poly_merge_jobs (
						billing_account_id, funder_address, condition_id,
						yes_position_id, no_position_id, protocol, flavor,
						collateral_token, merge_amount_atomic, expected_usdc_atomic
					) VALUES (
						${acctA}, ${FUNDER_A}, ${CID_2},
						'12', '13', 'pm_v2', 'pm-v2-router',
						${PUSD}, '20000000', '20000000'
					)
				`),
			),
		).rejects.toMatchObject({
			cause: expect.objectContaining({
				code: "42501",
				message: expect.stringMatching(/row-level security/i),
			}),
		});
	});

	it("blocks duplicate active jobs including failed_transient and allows re-enqueue after confirmed", async () => {
		const dup = await adapter.enqueue({
			billingAccountId: acctA,
			funderAddress: FUNDER_A,
			conditionId: CID_1,
			yesPositionId: "10",
			noPositionId: "11",
			protocol: "pm_v2",
			flavor: "pm-v2-router",
			collateralToken: PUSD,
			mergeAmountAtomic: "20000000",
			expectedUsdcAtomic: "20000000",
		});
		expect(dup.alreadyActive).toBe(true);

		const claimed = await adapter.claimNextPending(FUNDER_A);
		expect(claimed?.id).toBe(dup.jobId);
		await adapter.markTransientFailure({
			jobId: claimed?.id as string,
			error: "rpc blip",
		});

		const dupWhileTransient = await adapter.enqueue({
			billingAccountId: acctA,
			funderAddress: FUNDER_A,
			conditionId: CID_1,
			yesPositionId: "10",
			noPositionId: "11",
			protocol: "pm_v2",
			flavor: "pm-v2-router",
			collateralToken: PUSD,
			mergeAmountAtomic: "20000000",
			expectedUsdcAtomic: "20000000",
		});
		expect(dupWhileTransient.alreadyActive).toBe(true);

		const reclaimed = await adapter.claimNextPending(FUNDER_A);
		expect(reclaimed?.id).toBe(dup.jobId);
		await adapter.markSubmitted({
			jobId: reclaimed?.id as string,
			txHash: `0x${"1".repeat(64)}`,
			submittedAtBlock: 100n,
			receiptBurnObserved: true,
			mergeAmountAtomic: "20000000",
			expectedUsdcAtomic: "20000000",
		});

		// Reaper must strictly isolate by funder (REAPER_IS_FUNDER_SCOPED)
		expect(await adapter.claimReaperCandidates(FUNDER_B, 110n, 5n)).toEqual([]);
		const candsA = await adapter.claimReaperCandidates(FUNDER_A, 110n, 5n);
		expect(candsA.map((j) => j.id)).toEqual([dup.jobId]);

		await adapter.markConfirmed({ jobId: dup.jobId as string });
		const second = await adapter.enqueue({
			billingAccountId: acctA,
			funderAddress: FUNDER_A,
			conditionId: CID_1,
			yesPositionId: "10",
			noPositionId: "11",
			protocol: "pm_v2",
			flavor: "pm-v2-router",
			collateralToken: PUSD,
			mergeAmountAtomic: "25000000",
			expectedUsdcAtomic: "25000000",
		});
		expect(second.alreadyActive).toBe(false);
		expect(second.jobId).not.toBe(dup.jobId);

		// submittedAtBlock: null is NOT reaped within 2m, IS reaped past 2m (funder-scoped), and supports backfill
		const secondClaimed = await adapter.claimNextPending(FUNDER_A);
		expect(secondClaimed?.id).toBe(second.jobId);
		await adapter.markSubmitted({
			jobId: second.jobId as string,
			txHash: `0x${"2".repeat(64)}`,
			submittedAtBlock: null,
			receiptBurnObserved: false,
			mergeAmountAtomic: "25000000",
			expectedUsdcAtomic: "25000000",
		});
		expect(await adapter.claimReaperCandidates(FUNDER_A, 110n, 5n)).toEqual([]);
		await seedDb.execute(sql`
			UPDATE poly_merge_jobs
			SET submitted_at = now() - interval '3 minutes'
			WHERE id = ${second.jobId as string}
		`);
		expect(await adapter.claimReaperCandidates(FUNDER_B, 110n, 5n)).toEqual([]);
		const nullBlockCands = await adapter.claimReaperCandidates(
			FUNDER_A,
			110n,
			5n,
		);
		expect(nullBlockCands.map((j) => j.id)).toEqual([second.jobId]);

		await adapter.backfillSubmittedAtBlock({
			jobId: second.jobId as string,
			submittedAtBlock: 109n,
			receiptBurnObserved: true,
		});
		// Now depth = 110 - 109 = 1 < 5, so not reaped until head >= 114
		expect(await adapter.claimReaperCandidates(FUNDER_A, 110n, 5n)).toEqual([]);
		const finalizedAfterBackfill = await adapter.claimReaperCandidates(
			FUNDER_A,
			114n,
			5n,
		);
		expect(finalizedAfterBackfill.map((j) => j.id)).toEqual([second.jobId]);
		await adapter.markAbandoned({
			jobId: second.jobId as string,
			errorClass: "transient_exhausted",
			error: "exhausted",
			incrementAttemptCount: true,
		});
		const [abandonedRow] = await seedDb
			.select()
			.from(polyMergeJobs)
			.where(eq(polyMergeJobs.id, second.jobId as string));
		expect(abandonedRow?.attemptCount).toBe(2);
	});

	it("enforces lowercase hex and positive atomic numeric CHECK constraints", async () => {
		await expect(
			seedDb.execute(sql`
				INSERT INTO poly_merge_jobs (
					billing_account_id, funder_address, condition_id,
					yes_position_id, no_position_id, protocol, flavor,
					collateral_token, merge_amount_atomic, expected_usdc_atomic
				) VALUES (
					${acctA}, ${`0x${"A".repeat(40)}`}, ${CID_2},
					'12', '13', 'pm_v2', 'pm-v2-router',
					${PUSD}, '20000000', '20000000'
				)
			`),
		).rejects.toThrow();

		await expect(
			seedDb.execute(sql`
				INSERT INTO poly_merge_jobs (
					billing_account_id, funder_address, condition_id,
					yes_position_id, no_position_id, protocol, flavor,
					collateral_token, merge_amount_atomic, expected_usdc_atomic
				) VALUES (
					${acctA}, ${FUNDER_A}, ${CID_2},
					'12', '13', 'pm_v2', 'pm-v2-router',
					${PUSD}, '0', '20000000'
				)
			`),
		).rejects.toThrow();
	});
});
