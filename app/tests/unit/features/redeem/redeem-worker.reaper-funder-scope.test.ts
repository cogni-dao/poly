// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/redeem/redeem-worker.reaper-funder-scope.test`
 * Purpose: bug.5085 — a tenant's reaper decides only its OWN funder's
 *   `submitted` jobs. Worker B with funder A's row in the store must not
 *   confirm, abandon, or mirror it; worker A still reaps its own row.
 * Scope: RedeemWorker.tick() reaper path against an in-memory RedeemJobsPort
 *   that honours the funder predicate. The SQL predicate itself is proven in
 *   tests/component/db/redeem-reaper-funder-scope.int.test.ts.
 * Side-effects: none
 * Links: work/items/bug.5085
 * @internal
 */

import { describe, expect, it, vi } from "vitest";
import type { RedeemJob } from "@/core";
import { RedeemWorker } from "@/features/redeem";

const FUNDER_A = `0x${"aa".repeat(20)}` as `0x${string}`;
const FUNDER_B = `0x${"bb".repeat(20)}` as `0x${string}`;
const HEAD = 1_000n;
const FINALITY = 5n;

function submittedJob(funderAddress: `0x${string}`): RedeemJob {
	const now = new Date();
	return {
		id: `job-${funderAddress.slice(2, 6)}`,
		funderAddress,
		conditionId: `0x${"12".repeat(32)}`,
		positionId: "123456789",
		outcomeIndex: 0,
		status: "submitted",
		flavor: "binary",
		indexSet: ["1", "2"],
		collateralToken: "0x2222222222222222222222222222222222222222",
		expectedShares: "1000000",
		expectedPayoutUsdc: "1000000",
		txHashes: [`0x${"ab".repeat(32)}`],
		attemptCount: 1,
		lastError: null,
		errorClass: null,
		lifecycleState: "redeem_pending",
		receiptBurnObserved: false,
		submittedAtBlock: 100n,
		enqueuedAt: now,
		submittedAt: now,
		confirmedAt: null,
		abandonedAt: null,
		updatedAt: now,
	};
}

function harness(
	workerFunder: `0x${string}`,
	store: RedeemJob[],
	balance = 0n,
) {
	const redeemJobs = {
		claimNextPending: vi.fn(async () => null),
		claimReaperCandidates: vi.fn(async (funder: `0x${string}`) =>
			store.filter(
				(j) => j.status === "submitted" && j.funderAddress === funder,
			),
		),
		markConfirmed: vi.fn(async () => undefined),
		markAbandoned: vi.fn(async () => undefined),
		setLifecycleState: vi.fn(async () => undefined),
	};
	const markPositionLifecycleByAsset = vi.fn(async () => 1);
	const readContract = vi.fn(async () => balance);
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
	const worker = new RedeemWorker({
		redeemJobs: redeemJobs as never,
		orderLedger: { markPositionLifecycleByAsset },
		billingAccountId: "billing-1",
		publicClient: {
			getBlockNumber: vi.fn(async () => HEAD),
			getLogs: vi.fn(async () => []),
			readContract,
		} as never,
		walletClient: {} as never,
		funderAddress: workerFunder,
		account: {} as never,
		redeemPosition: vi.fn(),
		logger,
		finalityBlocks: FINALITY,
		tickIntervalMs: 5_000,
		reaperIntervalMs: 0,
	});
	return {
		worker,
		redeemJobs,
		markPositionLifecycleByAsset,
		readContract,
		logger,
	};
}

describe("RedeemWorker reaper funder scope (bug.5085)", () => {
	it("worker B never decides funder A's submitted job", async () => {
		const jobA = submittedJob(FUNDER_A);
		const h = harness(FUNDER_B, [jobA]);

		await h.worker.tick();

		expect(h.redeemJobs.claimReaperCandidates).toHaveBeenCalledWith(
			FUNDER_B,
			HEAD,
			FINALITY,
		);
		expect(h.redeemJobs.markConfirmed).not.toHaveBeenCalled();
		expect(h.redeemJobs.markAbandoned).not.toHaveBeenCalled();
		expect(h.redeemJobs.setLifecycleState).not.toHaveBeenCalled();
		expect(h.markPositionLifecycleByAsset).not.toHaveBeenCalled();
		expect(h.readContract).not.toHaveBeenCalled();
		// Per-tick signal is emitted even with zero candidates.
		expect(h.logger.info).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "poly.ctf.redeem.reaper_candidates",
				worker_funder: FUNDER_B,
				candidates: 0,
			}),
			expect.any(String),
		);
	});

	it("worker A still reaps its own job and tags decision lines with worker_funder", async () => {
		const jobA = submittedJob(FUNDER_A);
		const h = harness(FUNDER_A, [jobA, submittedJob(FUNDER_B)]);

		await h.worker.tick();

		expect(h.redeemJobs.markConfirmed).toHaveBeenCalledTimes(1);
		expect(h.redeemJobs.markConfirmed).toHaveBeenCalledWith(
			expect.objectContaining({ jobId: jobA.id }),
		);
		expect(h.readContract).toHaveBeenCalledWith(
			expect.objectContaining({ args: [FUNDER_A, BigInt(jobA.positionId)] }),
		);
		expect(h.logger.info).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "poly.ctf.redeem.reaper_candidates",
				worker_funder: FUNDER_A,
				candidates: 1,
			}),
			expect.any(String),
		);
		expect(h.logger.warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "poly.ctf.redeem.balance_zero_no_payout",
				funder: FUNDER_A,
				worker_funder: FUNDER_A,
			}),
			expect.any(String),
		);
	});

	it("bleed_detected carries worker_funder equal to the job funder", async () => {
		const jobA = submittedJob(FUNDER_A);
		const h = harness(FUNDER_A, [jobA], 1n);

		await h.worker.tick();

		expect(h.redeemJobs.markAbandoned).toHaveBeenCalledTimes(1);
		expect(h.logger.error).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "poly.ctf.redeem.bleed_detected",
				funder: FUNDER_A,
				worker_funder: FUNDER_A,
			}),
			expect.any(String),
		);
	});
});
