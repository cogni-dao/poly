// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import {
	POLYGON_PUSD,
	POLYGON_USDC_E,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { describe, expect, it, vi } from "vitest";
import {
	enqueueMatchedPairsForAccount,
	MERGE_SKIP_COOLDOWN_MS,
} from "@/features/merge";

const FUNDER = "0x1111111111111111111111111111111111111111" as const;
const PM_V2_CID =
	"0x025ba9244217b967ec3a69e091ba1e6719000b00000000000000000000000500" as const;
const PM_V2_OTHER_CID =
	"0x025ba9244217b967ec3a69e091ba1e6719000b00000000000000000000000600" as const;
const PM_YES_ID = String(BigInt(PM_V2_CID) | 0n);
const PM_NO_ID = String(BigInt(PM_V2_CID) | 1n);
const PM_WRONG_NO_ID = String(BigInt(PM_V2_OTHER_CID) | 1n);
const CTF_CID =
	"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab" as const;
const CTF_YES_ID =
	"42865728742506860386768556888821101266630139112044622335353850919229585308601";
const CTF_NO_ID =
	"8077351031134730167836761678618167504307708651130165095377248922919635337796";

describe("enqueueMatchedPairsForAccount review fixes (PR #926)", () => {
	const logger = { info: vi.fn(), warn: vi.fn() };

	it("suppresses recently skipped conditions within 15m cooldown and resets on policy update", async () => {
		const now = 2_000_000;
		const policyUpdatedAt = now - 5 * 60_000;
		const skipRowUpdatedAt = now - 2 * 60_000;
		const skippedRows = [
			{ conditionId: CTF_CID, dryRun: true, updatedAtMs: skipRowUpdatedAt },
		];
		const readRecentlySkippedConditions = vi.fn(
			async (params: {
				readonly conditionIds: readonly string[];
				readonly isDryRun: boolean;
				readonly sinceMs: number;
			}) =>
				new Set(
					skippedRows
						.filter(
							(r) =>
								params.conditionIds.includes(r.conditionId) &&
								r.dryRun === params.isDryRun &&
								r.updatedAtMs >= params.sinceMs,
						)
						.map((r) => r.conditionId),
				),
		);
		const getConditionMetadata = vi.fn(async () => ({
			ok: true as const,
			value: {
				conditionId: CTF_CID,
				tickSize: 0.01,
				minOrderSize: 5,
				negRisk: false,
				acceptingOrders: true,
				closed: false,
				feeSchedule: null,
				tokens: [
					{ tokenId: CTF_YES_ID, outcome: "Yes" },
					{ tokenId: CTF_NO_ID, outcome: "No" },
				],
			},
		}));
		const enqueue = vi.fn(async () => ({
			jobId: "j-1",
			alreadyActive: false,
		}));
		const fills = [
			{
				conditionId: CTF_CID,
				tokenId: CTF_YES_ID,
				clientOrderId: "c1",
				shares: "8",
				lotUsdc: "4",
				lotAt: 1000,
				createdAt: new Date(1000),
			},
			{
				conditionId: CTF_CID,
				tokenId: CTF_NO_ID,
				clientOrderId: "c2",
				shares: "8",
				lotUsdc: "4",
				lotAt: 2000,
				createdAt: new Date(2000),
			},
		];

		// 1. Inside 15m cooldown in dry_run: suppressed with zero metadata calls and zero enqueues.
		const suppressed = await enqueueMatchedPairsForAccount({
			billingAccountId: "acct-1",
			funderAddress: FUNDER,
			getAccountPolicy: async () => ({
				mergeMode: "dry_run",
				allowPmV2: true,
				minMergeShares: 5,
				updatedAtMs: policyUpdatedAt,
			}),
			readOpenLiveFills: async () => fills,
			readConfirmedMerges: async () => new Map(),
			readRecentlySkippedConditions,
			getConditionMetadata,
			mergeJobs: { enqueue },
			nowMs: () => now,
			logger,
		});
		expect(suppressed.enqueued).toBe(0);
		expect(suppressed.skipped).toBe(1);
		expect(readRecentlySkippedConditions).toHaveBeenLastCalledWith({
			conditionIds: [CTF_CID],
			isDryRun: true,
			sinceMs: policyUpdatedAt,
		});
		expect(getConditionMetadata).not.toHaveBeenCalled();
		expect(enqueue).not.toHaveBeenCalled();

		// 2. Flipping dry_run -> live immediately unblocks (dry_run skip never suppresses live).
		const liveUnblocked = await enqueueMatchedPairsForAccount({
			billingAccountId: "acct-1",
			funderAddress: FUNDER,
			getAccountPolicy: async () => ({
				mergeMode: "live",
				allowPmV2: true,
				minMergeShares: 5,
				updatedAtMs: policyUpdatedAt,
			}),
			readOpenLiveFills: async () => fills,
			readConfirmedMerges: async () => new Map(),
			readRecentlySkippedConditions,
			getConditionMetadata,
			mergeJobs: { enqueue },
			nowMs: () => now,
			logger,
		});
		expect(liveUnblocked.enqueued).toBe(1);
		expect(enqueue).toHaveBeenCalledWith(
			expect.objectContaining({
				conditionId: CTF_CID,
				collateralToken: POLYGON_USDC_E.toLowerCase(),
				dryRun: false,
			}),
		);

		// 3. Policy update newer than skip row resets dry_run cooldown immediately.
		const afterPolicyEdit = await enqueueMatchedPairsForAccount({
			billingAccountId: "acct-1",
			funderAddress: FUNDER,
			getAccountPolicy: async () => ({
				mergeMode: "dry_run",
				allowPmV2: true,
				minMergeShares: 5,
				updatedAtMs: skipRowUpdatedAt + 1_000,
			}),
			readOpenLiveFills: async () => fills,
			readConfirmedMerges: async () => new Map(),
			readRecentlySkippedConditions,
			getConditionMetadata,
			mergeJobs: { enqueue },
			nowMs: () => now,
			logger,
		});
		expect(afterPolicyEdit.enqueued).toBe(1);

		// 4. After 15m elapses without policy edit, cooldown expires naturally.
		const afterExpiry = await enqueueMatchedPairsForAccount({
			billingAccountId: "acct-1",
			funderAddress: FUNDER,
			getAccountPolicy: async () => ({
				mergeMode: "dry_run",
				allowPmV2: true,
				minMergeShares: 5,
				updatedAtMs: policyUpdatedAt,
			}),
			readOpenLiveFills: async () => fills,
			readConfirmedMerges: async () => new Map(),
			readRecentlySkippedConditions,
			getConditionMetadata,
			mergeJobs: { enqueue },
			nowMs: () => skipRowUpdatedAt + MERGE_SKIP_COOLDOWN_MS + 1,
			logger,
		});
		expect(afterExpiry.enqueued).toBe(1);
	});

	it("aligns minimum check with decideMerge 0.10-share safety buffer", async () => {
		const enqueue = vi.fn(async () => ({
			jobId: "j-buf",
			alreadyActive: false,
		}));
		const runWithMatched = (shares: string) =>
			enqueueMatchedPairsForAccount({
				billingAccountId: "acct-1",
				funderAddress: FUNDER,
				getAccountPolicy: async () => ({
					mergeMode: "dry_run",
					allowPmV2: true,
					minMergeShares: 5,
				}),
				readOpenLiveFills: async () => [
					{
						conditionId: PM_V2_CID,
						tokenId: PM_YES_ID,
						clientOrderId: "c1",
						shares,
						lotUsdc: "2.5",
						lotAt: 1000,
						createdAt: new Date(1000),
					},
					{
						conditionId: PM_V2_CID,
						tokenId: PM_NO_ID,
						clientOrderId: "c2",
						shares,
						lotUsdc: "2.5",
						lotAt: 2000,
						createdAt: new Date(2000),
					},
				],
				readConfirmedMerges: async () => new Map(),
				getConditionMetadata: vi.fn(),
				mergeJobs: { enqueue },
				logger,
			});

		// 5.09 - 0.10 = 4.99 < 5.00 -> skipped before enqueue (no churn!).
		const below = await runWithMatched("5.09");
		expect(below.enqueued).toBe(0);
		expect(below.skipped).toBe(1);
		expect(enqueue).not.toHaveBeenCalled();

		// 5.10 - 0.10 = 5.00 >= 5.00 -> enqueued cleanly.
		const atThreshold = await runWithMatched("5.10");
		expect(atThreshold.enqueued).toBe(1);
		expect(enqueue).toHaveBeenCalledWith(
			expect.objectContaining({
				collateralToken: POLYGON_PUSD.toLowerCase(),
				mergeAmountAtomic: "5100000",
			}),
		);
	});

	it("ignores confirmed merges older than minOpenLotCreatedAtMs on a reopened condition", async () => {
		const enqueue = vi.fn(async () => ({
			jobId: "j-reopen",
			alreadyActive: false,
		}));
		const result = await enqueueMatchedPairsForAccount({
			billingAccountId: "acct-1",
			funderAddress: FUNDER,
			getAccountPolicy: async () => ({
				mergeMode: "live",
				allowPmV2: true,
				minMergeShares: 5,
			}),
			readOpenLiveFills: async () => [
				{
					conditionId: PM_V2_CID,
					tokenId: PM_YES_ID,
					clientOrderId: "reopen-y",
					shares: "7",
					lotUsdc: "3.5",
					lotAt: 10_000,
					createdAt: new Date(10_000),
				},
				{
					conditionId: PM_V2_CID,
					tokenId: PM_NO_ID,
					clientOrderId: "reopen-n",
					shares: "7",
					lotUsdc: "3.5",
					lotAt: 11_000,
					createdAt: new Date(11_000),
				},
			],
			readConfirmedMerges: async () =>
				new Map([
					[
						PM_V2_CID,
						[
							{
								id: "old-lifecycle-merge",
								yesPositionId: PM_YES_ID,
								noPositionId: PM_NO_ID,
								mergeAmountAtomic: "6000000",
								expectedUsdcAtomic: "6000000",
								confirmedAtMs: 5_000,
							},
						],
					],
				]),
			getConditionMetadata: vi.fn(),
			mergeJobs: { enqueue },
			logger,
		});
		expect(result.enqueued).toBe(1);
		expect(enqueue).toHaveBeenCalledWith(
			expect.objectContaining({
				mergeAmountAtomic: "7000000",
				expectedUsdcAtomic: "7000000",
				dryRun: false,
			}),
		);
	});

	it("skips pm_v2 token ids whose condition prefix disagrees with conditionId", async () => {
		const enqueue = vi.fn();
		const result = await enqueueMatchedPairsForAccount({
			billingAccountId: "acct-1",
			funderAddress: FUNDER,
			getAccountPolicy: async () => ({
				mergeMode: "live",
				allowPmV2: true,
				minMergeShares: 5,
			}),
			readOpenLiveFills: async () => [
				{
					conditionId: PM_V2_CID,
					tokenId: PM_YES_ID,
					clientOrderId: "c1",
					shares: "10",
					lotUsdc: "5",
					lotAt: 1000,
					createdAt: new Date(1000),
				},
				{
					conditionId: PM_V2_CID,
					tokenId: PM_WRONG_NO_ID,
					clientOrderId: "c2",
					shares: "10",
					lotUsdc: "5",
					lotAt: 2000,
					createdAt: new Date(2000),
				},
			],
			readConfirmedMerges: async () => new Map(),
			getConditionMetadata: vi.fn(),
			mergeJobs: { enqueue },
			logger,
		});
		expect(result.enqueued).toBe(0);
		expect(result.skipped).toBe(1);
		expect(enqueue).not.toHaveBeenCalled();
	});
});
