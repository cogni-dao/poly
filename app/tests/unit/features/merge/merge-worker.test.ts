// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/merge/merge-worker`
 * Purpose: Unit-test `MergeWorker` safety invariants (task.1791071364):
 *   - `dry_run` never broadcasts (even for a live-flagged job).
 *   - `pm_v2` routes through `PositionManager` balance reads + `isApprovedForAll`
 *     + `isMarketResolved` (never CTF `payoutDenominator` or `NegRiskModule.getResult`).
 *   - `ctf-standard` & `ctf-neg-risk` route to their exact contracts.
 *   - `allowPmV2=false`, `routerApproved=false`, and `market_resolved` skip cleanly.
 *   - `REAPER_IS_FUNDER_SCOPED` passes `funderAddress`, asserts match, and logs
 *     `worker_funder` next to `funder`.
 * Scope: Pure mocked unit tests — zero DB, zero RPC.
 * Links: work/items/task.1791071364
 * @internal
 */

import {
	POLYGON_CONDITIONAL_TOKENS,
	POLYGON_NEG_RISK_ADAPTER,
	POLYGON_POLYMARKET_POSITION_MANAGER,
	POLYGON_PUSD,
} from "@cogni/poly-market-provider/adapters/polymarket";
import type {
	Account,
	PublicClient,
	TransactionReceipt,
	WalletClient,
} from "viem";
import { describe, expect, it, vi } from "vitest";

import type { MergeJob } from "@/core";
import { type MergeDispatchInput, MergeWorker } from "@/features/merge";
import type { MergeJobsPort } from "@/ports";

const FUNDER = "0x1111111111111111111111111111111111111111" as const;
const OTHER_FUNDER = "0x2222222222222222222222222222222222222222" as const;
const PM_V2_CID =
	"0x025ba9244217b967ec3a69e091ba1e6719000b00000000000000000000000500" as const;
const CTF_CID =
	"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab" as const;
// Real PositionManager token ids (module byte 2, reserved bits 40..103 zero)
const PM_YES_ID =
	"990557488502141485769217991996841414306032969041889327178037255116433654272";
const PM_NO_ID =
	"990557488502141485769217991996841414306032969041889327178037255116433654273";
// Real CTF token ids
const CTF_YES_ID =
	"42865728742506860386768556888821101266630139112044622335353850919229585308601";
const CTF_NO_ID =
	"8077351031134730167836761678618167504307708651130165095377248922919635337796";

function makeJob(overrides: Partial<MergeJob> = {}): MergeJob {
	return {
		id: "job-1",
		billingAccountId: "acct-1",
		funderAddress: FUNDER,
		conditionId: PM_V2_CID,
		yesPositionId: PM_YES_ID,
		noPositionId: PM_NO_ID,
		protocol: "pm_v2",
		flavor: "pm-v2-router",
		collateralToken: POLYGON_PUSD.toLowerCase() as `0x${string}`,
		mergeAmountAtomic: "25000000",
		expectedUsdcAtomic: "25000000",
		status: "claimed",
		txHashes: [],
		attemptCount: 0,
		errorClass: null,
		lastError: null,
		gasUsdEst: "0",
		receiptBurnObserved: null,
		submittedAtBlock: null,
		dryRun: false,
		enqueuedAt: new Date("2026-12-27T10:00:00Z"),
		submittedAt: null,
		confirmedAt: null,
		abandonedAt: null,
		updatedAt: new Date("2026-12-27T10:00:00Z"),
		...overrides,
	};
}

function makeHarness(options: {
	job?: MergeJob | null;
	reaperCandidates?: MergeJob[];
	mode?: "dry_run" | "live";
	allowPmV2?: boolean;
	routerApproved?: boolean;
	isResolved?: boolean;
	yesBalance?: bigint;
	noBalance?: bigint;
	useDepositWallet?: boolean;
	receipt?: TransactionReceipt | null;
}) {
	const events: Array<Record<string, unknown>> = [];
	const logger = {
		info: vi.fn((obj: object) => events.push({ level: "info", ...obj })),
		warn: vi.fn((obj: object) => events.push({ level: "warn", ...obj })),
		error: vi.fn((obj: object) => events.push({ level: "error", ...obj })),
	};
	const mergeJobs: MergeJobsPort = {
		enqueue: vi.fn(),
		claimNextPending: vi.fn(async () => options.job ?? null),
		claimReaperCandidates: vi.fn(async () => options.reaperCandidates ?? []),
		markSubmitted: vi.fn(async () => {}),
		markConfirmed: vi.fn(async () => {}),
		markSkipped: vi.fn(async () => {}),
		markTransientFailure: vi.fn(async () => {}),
		markAbandoned: vi.fn(async () => {}),
	};
	const readContract = vi.fn(
		async (args: {
			address: string;
			functionName: string;
			args: readonly unknown[];
		}) => {
			if (args.functionName === "isApprovedForAll") {
				return options.routerApproved ?? true;
			}
			if (args.functionName === "payoutDenominator") {
				return options.isResolved ? 1n : 0n;
			}
			if (args.functionName === "balanceOf") {
				const tokenId = String(args.args[1]);
				return tokenId === PM_YES_ID || tokenId === CTF_YES_ID
					? (options.yesBalance ?? 25_200_000n)
					: (options.noBalance ?? 30_000_000n);
			}
			throw new Error(`unexpected readContract ${args.functionName}`);
		},
	);
	const receipt: TransactionReceipt =
		options.receipt ??
		({
			blockNumber: 100n,
			status: "success",
			logs: [],
		} as unknown as TransactionReceipt);
	const publicClient = {
		readContract,
		getBlockNumber: vi.fn(async () => 110n),
		waitForTransactionReceipt: vi.fn(async () => receipt),
		getTransactionReceipt: vi.fn(async () => receipt),
	} as unknown as PublicClient;
	const writeContract = vi.fn(async () => `0x${"ab".repeat(32)}` as const);
	const walletClient = { writeContract } as unknown as WalletClient;
	const mergePosition = vi.fn(
		async (_input: MergeDispatchInput) => `0x${"cd".repeat(32)}` as const,
	);
	const isMarketResolved = vi.fn(async () => options.isResolved ?? false);

	const worker = new MergeWorker({
		mergeJobs,
		billingAccountId: "acct-1",
		publicClient,
		walletClient,
		funderAddress: FUNDER,
		account: { address: FUNDER } as Account,
		mode: options.mode ?? "live",
		allowPmV2: options.allowPmV2 ?? true,
		...(options.useDepositWallet !== false ? { mergePosition } : {}),
		isMarketResolved,
		hasFreshAccountSync: async () => true,
		hasOpenPendingFills: async () => false,
		estimateGasUsd: async () => 0.01,
		logger,
		finalityBlocks: 5n,
		tickIntervalMs: 1_000,
	});

	return {
		worker,
		mergeJobs,
		readContract,
		writeContract,
		mergePosition,
		isMarketResolved,
		events,
	};
}

describe("MergeWorker", () => {
	it("evaluates dry_run without broadcasting and records dry_run summary", async () => {
		const h = makeHarness({ job: makeJob(), mode: "dry_run" });
		await h.worker.tick();
		expect(h.mergePosition).not.toHaveBeenCalled();
		expect(h.writeContract).not.toHaveBeenCalled();
		expect(h.mergeJobs.markSubmitted).not.toHaveBeenCalled();
		expect(h.mergeJobs.markSkipped).toHaveBeenCalledWith({
			jobId: "job-1",
			reason: "dry_run:merge:pm-v2-router:25100000",
		});
	});

	it("never broadcasts a row whose dryRun column is true even in live mode", async () => {
		const h = makeHarness({
			job: makeJob({ dryRun: true }),
			mode: "live",
		});
		await h.worker.tick();
		expect(h.mergePosition).not.toHaveBeenCalled();
		expect(h.mergeJobs.markSkipped).toHaveBeenCalledWith({
			jobId: "job-1",
			reason: "dry_run:merge:pm-v2-router:25100000",
		});
	});

	it("dispatches pm_v2 via PositionManager reads, CLOB resolution check, and mergePosition", async () => {
		const h = makeHarness({
			job: makeJob(),
			allowPmV2: true,
			routerApproved: true,
		});
		await h.worker.tick();

		// Never called CTF payoutDenominator for pm_v2
		expect(
			h.readContract.mock.calls.some(
				(c) => c[0].functionName === "payoutDenominator",
			),
		).toBe(false);
		expect(
			h.readContract.mock.calls
				.filter((c) => c[0].functionName === "balanceOf")
				.every((c) => c[0].address === POLYGON_POLYMARKET_POSITION_MANAGER),
		).toBe(true);
		expect(h.isMarketResolved).toHaveBeenCalledWith(PM_V2_CID, "pm_v2");
		expect(h.mergePosition).toHaveBeenCalledWith({
			protocol: "pm_v2",
			flavor: "pm-v2-router",
			conditionId: PM_V2_CID,
			collateralToken: POLYGON_PUSD.toLowerCase(),
			amountAtomic: 25_100_000n,
			expectedFunderAddress: FUNDER,
		});
		expect(h.mergeJobs.markSubmitted).toHaveBeenCalledTimes(1);
	});

	it("skips pm_v2 when allowPmV2 is false, router approval is missing, or market is resolved", async () => {
		const hOff = makeHarness({ job: makeJob(), allowPmV2: false });
		await hOff.worker.tick();
		expect(hOff.mergeJobs.markSkipped).toHaveBeenCalledWith({
			jobId: "job-1",
			reason: "unsupported_protocol",
		});

		const hUnapproved = makeHarness({
			job: makeJob(),
			allowPmV2: true,
			routerApproved: false,
		});
		await hUnapproved.worker.tick();
		expect(hUnapproved.mergeJobs.markSkipped).toHaveBeenCalledWith({
			jobId: "job-1",
			reason: "router_approval_missing",
		});

		const hResolved = makeHarness({
			job: makeJob(),
			allowPmV2: true,
			isResolved: true,
		});
		await hResolved.worker.tick();
		expect(hResolved.mergeJobs.markSkipped).toHaveBeenCalledWith({
			jobId: "job-1",
			reason: "market_resolved",
		});
	});

	it("dispatches EOA ctf-standard and ctf-neg-risk to their exact contracts", async () => {
		const hStd = makeHarness({
			job: makeJob({
				protocol: "ctf",
				flavor: "ctf-standard",
				conditionId: CTF_CID,
				yesPositionId: CTF_YES_ID,
				noPositionId: CTF_NO_ID,
			}),
			useDepositWallet: false,
		});
		await hStd.worker.tick();
		expect(hStd.writeContract).toHaveBeenCalledWith(
			expect.objectContaining({
				address: POLYGON_CONDITIONAL_TOKENS,
				functionName: "mergePositions",
			}),
		);

		const hNeg = makeHarness({
			job: makeJob({
				protocol: "ctf",
				flavor: "ctf-neg-risk",
				conditionId: CTF_CID,
				yesPositionId: CTF_YES_ID,
				noPositionId: CTF_NO_ID,
			}),
			useDepositWallet: false,
		});
		await hNeg.worker.tick();
		expect(hNeg.writeContract).toHaveBeenCalledWith(
			expect.objectContaining({
				address: POLYGON_NEG_RISK_ADAPTER,
				functionName: "mergePositions",
				args: [CTF_CID, 25_100_000n],
			}),
		);
	});

	it("scopes reaper to worker funder, aborts cross-funder rows, and logs worker_funder", async () => {
		const hMatch = makeHarness({
			job: null,
			reaperCandidates: [
				makeJob({
					status: "submitted",
					submittedAtBlock: 100n,
					txHashes: [`0x${"ef".repeat(32)}`],
				}),
			],
			yesBalance: 0n,
			noBalance: 0n,
		});
		await hMatch.worker.tick();
		expect(hMatch.mergeJobs.claimReaperCandidates).toHaveBeenCalledWith(
			FUNDER,
			110n,
			5n,
		);
		expect(hMatch.mergeJobs.markConfirmed).toHaveBeenCalledWith({
			jobId: "job-1",
			lastError: "matched_zero_post_tx",
		});
		expect(hMatch.events).toContainEqual(
			expect.objectContaining({
				event: "poly.ctf.merge.job_confirmed",
				funder: FUNDER,
				worker_funder: FUNDER,
			}),
		);

		const hCross = makeHarness({
			job: null,
			reaperCandidates: [
				makeJob({
					funderAddress: OTHER_FUNDER,
					status: "submitted",
					submittedAtBlock: 100n,
				}),
			],
		});
		await hCross.worker.tick();
		expect(hCross.mergeJobs.markConfirmed).not.toHaveBeenCalled();
		expect(hCross.events).toContainEqual(
			expect.objectContaining({
				event: "poly.ctf.merge.worker_reap_error",
				worker_funder: FUNDER,
			}),
		);
	});
});
