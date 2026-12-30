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
	PARENT_COLLECTION_ID_ZERO,
	POLYGON_CONDITIONAL_TOKENS,
	POLYGON_NEG_RISK_ADAPTER,
	POLYGON_NEG_RISK_WRAPPED_COLLATERAL,
	POLYGON_POLYMARKET_BINARY_MODULE,
	POLYGON_POLYMARKET_COMBINATORIAL_MODULE,
	POLYGON_POLYMARKET_NEG_RISK_MODULE,
	POLYGON_POLYMARKET_POSITION_MANAGER,
	POLYGON_POLYMARKET_ROUTER,
	POLYGON_PUSD,
	POLYGON_USDC_E,
	polymarketCtfEventsAbi,
	polymarketCtfMergeAbi,
	polymarketNegRiskAdapterAbi,
	polymarketRouterMergeAbi,
} from "@cogni/poly-market-provider/adapters/polymarket";
import {
	type Account,
	decodeFunctionData,
	encodeAbiParameters,
	encodeEventTopics,
	type Log,
	type PublicClient,
	parseAbi,
	parseAbiParameters,
	type TransactionReceipt,
	type WalletClient,
	zeroAddress,
} from "viem";
import { describe, expect, it, vi } from "vitest";

import { buildDepositWalletMergeCall } from "@/bootstrap/poly-trader-wallet";
import type { MergeJob } from "@/core";
import {
	type AccountMergePolicy,
	enqueueMatchedPairsForAccount,
	type MergeDispatchInput,
	MergeWorker,
	observeReceiptBurn,
} from "@/features/merge";
import type { MergeJobsPort } from "@/ports";

const FUNDER = "0x1111111111111111111111111111111111111111" as const;
const OTHER_FUNDER = "0x2222222222222222222222222222222222222222" as const;
const PM_V2_CID =
	"0x025ba9244217b967ec3a69e091ba1e6719000b00000000000000000000000500" as const;
const PM_V2_BINARY_CID =
	"0x015ba9244217b967ec3a69e091ba1e6719000000000000000000000000000000" as const;
const PM_V2_COMBO_CID =
	"0x035ba9244217b967ec3a69e091ba1e6719000b00000000000000000000000500" as const;
const PM_V2_OTHER_CID =
	"0x025ba9244217b967ec3a69e091ba1e6719000b00000000000000000000000600" as const;
const CTF_CID =
	"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab" as const;
// PositionManager token ids derived from conditionId per Ids.sol:computePositionId
// (`(conditionId31 << 8) | outcomeIndex`, reserved bits 40..103 all zero).
const PM_YES_ID = String(BigInt(PM_V2_CID) | 0n);
const PM_NO_ID = String(BigInt(PM_V2_CID) | 1n);
const PM_BINARY_YES_ID = String(BigInt(PM_V2_BINARY_CID) | 0n);
const PM_BINARY_NO_ID = String(BigInt(PM_V2_BINARY_CID) | 1n);
const PM_COMBO_YES_ID = String(BigInt(PM_V2_COMBO_CID) | 0n);
const PM_COMBO_NO_ID = String(BigInt(PM_V2_COMBO_CID) | 1n);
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
	hasSubmitted?: boolean;
	mode?: "dry_run" | "live";
	allowPmV2?: boolean;
	getAccountPolicy?: () => Promise<AccountMergePolicy>;
	routerApproved?: boolean;
	negRiskAdapterApproved?: boolean | Error;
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
		hasSubmitted: vi.fn(
			async () =>
				options.hasSubmitted ?? (options.reaperCandidates ?? []).length > 0,
		),
		claimReaperCandidates: vi.fn(async () => options.reaperCandidates ?? []),
		markSubmitted: vi.fn(async () => {}),
		backfillSubmittedAtBlock: vi.fn(async () => {}),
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
				if (
					args.address.toLowerCase() ===
					POLYGON_CONDITIONAL_TOKENS.toLowerCase()
				) {
					if (options.negRiskAdapterApproved instanceof Error) {
						throw options.negRiskAdapterApproved;
					}
					return options.negRiskAdapterApproved ?? true;
				}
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
		...(options.getAccountPolicy
			? { getAccountPolicy: options.getAccountPolicy }
			: {
					mode: options.mode ?? "live",
					allowPmV2: options.allowPmV2 ?? true,
				}),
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
		publicClient,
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
				collateralToken: POLYGON_USDC_E.toLowerCase() as `0x${string}`,
				conditionId: CTF_CID,
				yesPositionId: CTF_YES_ID,
				noPositionId: CTF_NO_ID,
			}),
			useDepositWallet: false,
		});
		await hStd.worker.tick();
		expect(
			hStd.readContract.mock.calls.some(
				(c) => c[0].functionName === "isApprovedForAll",
			),
		).toBe(false);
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
				collateralToken: POLYGON_USDC_E.toLowerCase() as `0x${string}`,
				conditionId: CTF_CID,
				yesPositionId: CTF_YES_ID,
				noPositionId: CTF_NO_ID,
			}),
			negRiskAdapterApproved: true,
			useDepositWallet: false,
		});
		await hNeg.worker.tick();
		expect(
			hNeg.readContract.mock.calls.some(
				(c) =>
					c[0].functionName === "isApprovedForAll" &&
					c[0].address === POLYGON_CONDITIONAL_TOKENS &&
					c[0].args[1] === POLYGON_NEG_RISK_ADAPTER,
			),
		).toBe(true);
		expect(hNeg.writeContract).toHaveBeenCalledWith(
			expect.objectContaining({
				address: POLYGON_NEG_RISK_ADAPTER,
				functionName: "mergePositions",
				args: [CTF_CID, 25_100_000n],
			}),
		);
	});

	it("skips ctf-neg-risk when NegRiskAdapter approval is missing or read throws", async () => {
		const hUnapproved = makeHarness({
			job: makeJob({
				protocol: "ctf",
				flavor: "ctf-neg-risk",
				collateralToken: POLYGON_USDC_E.toLowerCase() as `0x${string}`,
				conditionId: CTF_CID,
				yesPositionId: CTF_YES_ID,
				noPositionId: CTF_NO_ID,
			}),
			negRiskAdapterApproved: false,
			useDepositWallet: false,
		});
		await hUnapproved.worker.tick();
		expect(hUnapproved.writeContract).not.toHaveBeenCalled();
		expect(hUnapproved.mergeJobs.markSkipped).toHaveBeenCalledWith({
			jobId: "job-1",
			reason: "adapter_approval_missing",
		});

		const hReadErr = makeHarness({
			job: makeJob({
				protocol: "ctf",
				flavor: "ctf-neg-risk",
				collateralToken: POLYGON_USDC_E.toLowerCase() as `0x${string}`,
				conditionId: CTF_CID,
				yesPositionId: CTF_YES_ID,
				noPositionId: CTF_NO_ID,
			}),
			negRiskAdapterApproved: new Error("rpc timeout"),
			useDepositWallet: false,
		});
		await hReadErr.worker.tick();
		expect(hReadErr.writeContract).not.toHaveBeenCalled();
		expect(hReadErr.mergeJobs.markSkipped).toHaveBeenCalledWith({
			jobId: "job-1",
			reason: "adapter_approval_missing",
		});
	});

	it("abandons malformed collateral before broadcast on both Deposit Wallet and EOA paths", async () => {
		const hEoaBad = makeHarness({
			job: makeJob({
				protocol: "ctf",
				flavor: "ctf-neg-risk",
				collateralToken: POLYGON_PUSD.toLowerCase() as `0x${string}`,
				conditionId: CTF_CID,
				yesPositionId: CTF_YES_ID,
				noPositionId: CTF_NO_ID,
			}),
			negRiskAdapterApproved: true,
			useDepositWallet: false,
		});
		await hEoaBad.worker.tick();
		expect(hEoaBad.writeContract).not.toHaveBeenCalled();
		expect(hEoaBad.mergeJobs.markAbandoned).toHaveBeenCalledWith(
			expect.objectContaining({
				jobId: "job-1",
				errorClass: "malformed",
			}),
		);

		const hDepositBad = makeHarness({
			job: makeJob({
				protocol: "ctf",
				flavor: "ctf-neg-risk",
				collateralToken: POLYGON_PUSD.toLowerCase() as `0x${string}`,
				conditionId: CTF_CID,
				yesPositionId: CTF_YES_ID,
				noPositionId: CTF_NO_ID,
			}),
			negRiskAdapterApproved: true,
			useDepositWallet: true,
		});
		await hDepositBad.worker.tick();
		expect(hDepositBad.mergePosition).not.toHaveBeenCalled();
		expect(hDepositBad.mergeJobs.markAbandoned).toHaveBeenCalledWith(
			expect.objectContaining({
				jobId: "job-1",
				errorClass: "malformed",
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

	it("handles submittedAtBlock=null deferral, finalized backfill, and null-receipt timeout", async () => {
		const nullBlockLogs = makePmV2MergeLogs({
			conditionId: PM_V2_CID,
			moduleAddress: POLYGON_POLYMARKET_NEG_RISK_MODULE,
			yesId: BigInt(PM_YES_ID),
			noId: BigInt(PM_NO_ID),
			funder: FUNDER,
			amount: 25_000_000n,
		});
		const nullBlockJob = makeJob({
			status: "submitted",
			submittedAtBlock: null,
			submittedAt: new Date(),
			txHashes: [`0x${"ef".repeat(32)}`],
		});

		// Shallow receipt (110 - 108 = 2 < finality 5) -> backfill & defer
		const hShallow = makeHarness({
			job: null,
			reaperCandidates: [nullBlockJob],
			receipt: {
				blockNumber: 108n,
				status: "success",
				logs: nullBlockLogs,
			} as unknown as TransactionReceipt,
		});
		await hShallow.worker.tick();
		expect(hShallow.mergeJobs.backfillSubmittedAtBlock).toHaveBeenCalledWith({
			jobId: "job-1",
			submittedAtBlock: 108n,
			receiptBurnObserved: true,
		});
		expect(hShallow.mergeJobs.markConfirmed).not.toHaveBeenCalled();
		expect(hShallow.mergeJobs.markAbandoned).not.toHaveBeenCalled();

		// Finalized receipt (110 - 100 = 10 >= 5) -> backfill & confirm
		const hFinal = makeHarness({
			job: null,
			reaperCandidates: [nullBlockJob],
			receipt: {
				blockNumber: 100n,
				status: "success",
				logs: nullBlockLogs,
			} as unknown as TransactionReceipt,
		});
		await hFinal.worker.tick();
		expect(hFinal.mergeJobs.backfillSubmittedAtBlock).toHaveBeenCalledWith({
			jobId: "job-1",
			submittedAtBlock: 100n,
			receiptBurnObserved: true,
		});
		expect(hFinal.mergeJobs.markConfirmed).toHaveBeenCalledTimes(1);

		// Missing receipt < 30m -> defer; > 30m -> abandon
		const hNullFresh = makeHarness({
			job: null,
			reaperCandidates: [nullBlockJob],
		});
		(
			hNullFresh as unknown as {
				worker: {
					deps: {
						publicClient: { getTransactionReceipt: () => Promise<null> };
					};
				};
			}
		).worker.deps.publicClient.getTransactionReceipt = vi.fn(async () => null);
		await hNullFresh.worker.tick();
		expect(hNullFresh.mergeJobs.markAbandoned).not.toHaveBeenCalled();

		const hNullOld = makeHarness({
			job: null,
			reaperCandidates: [
				makeJob({
					status: "submitted",
					submittedAtBlock: null,
					submittedAt: new Date(Date.now() - 31 * 60_000),
					txHashes: [`0x${"ef".repeat(32)}`],
				}),
			],
		});
		(
			hNullOld as unknown as {
				worker: {
					deps: {
						publicClient: { getTransactionReceipt: () => Promise<null> };
					};
				};
			}
		).worker.deps.publicClient.getTransactionReceipt = vi.fn(async () => null);
		await hNullOld.worker.tick();
		expect(hNullOld.mergeJobs.markAbandoned).toHaveBeenCalledWith(
			expect.objectContaining({
				jobId: "job-1",
				errorClass: "transient_exhausted",
			}),
		);
	});

	it("abandons reverted tx, remainingMatched>0 without burn, transient exhaustion, and ledger mismatch", async () => {
		// Reverted tx at finality
		const hReverted = makeHarness({
			job: null,
			reaperCandidates: [
				makeJob({
					status: "submitted",
					submittedAtBlock: 100n,
					txHashes: [`0x${"ef".repeat(32)}`],
				}),
			],
			receipt: {
				blockNumber: 100n,
				status: "reverted",
				logs: [],
			} as unknown as TransactionReceipt,
		});
		await hReverted.worker.tick();
		expect(hReverted.mergeJobs.markAbandoned).toHaveBeenCalledWith({
			jobId: "job-1",
			errorClass: "malformed",
			error: "merge tx reverted before finality",
		});

		// No valid burn + remainingMatched > 0
		const hUnburned = makeHarness({
			job: null,
			reaperCandidates: [
				makeJob({
					status: "submitted",
					submittedAtBlock: 100n,
					txHashes: [`0x${"ef".repeat(32)}`],
				}),
			],
			yesBalance: 10_000_000n,
			noBalance: 10_000_000n,
		});
		await hUnburned.worker.tick();
		expect(hUnburned.mergeJobs.markAbandoned).toHaveBeenCalledWith({
			jobId: "job-1",
			errorClass: "malformed",
			error: "merge finality check saw no burn confirmation",
		});

		// Transient failure retry vs 3rd-attempt exhaustion (with incrementAttemptCount: true)
		const hRetry = makeHarness({ job: makeJob({ attemptCount: 0 }) });
		hRetry.mergePosition.mockRejectedValueOnce(new Error("rpc blip"));
		await hRetry.worker.tick();
		expect(hRetry.mergeJobs.markTransientFailure).toHaveBeenCalledWith({
			jobId: "job-1",
			error: "rpc blip",
		});

		const hExhausted = makeHarness({ job: makeJob({ attemptCount: 2 }) });
		hExhausted.mergePosition.mockRejectedValueOnce(new Error("rpc blip 3"));
		await hExhausted.worker.tick();
		expect(hExhausted.mergeJobs.markAbandoned).toHaveBeenCalledWith({
			jobId: "job-1",
			errorClass: "transient_exhausted",
			error: "rpc blip 3",
			incrementAttemptCount: true,
		});

		// Position-ID layout mismatch -> abandoned before any balance read or broadcast
		const hMismatch = makeHarness({
			job: makeJob({
				protocol: "pm_v2",
				yesPositionId: CTF_YES_ID,
				noPositionId: CTF_NO_ID,
			}),
		});
		await hMismatch.worker.tick();
		expect(hMismatch.readContract).not.toHaveBeenCalled();
		expect(hMismatch.mergePosition).not.toHaveBeenCalled();
		expect(hMismatch.mergeJobs.markAbandoned).toHaveBeenCalledWith(
			expect.objectContaining({
				jobId: "job-1",
				errorClass: "malformed",
			}),
		);
	});
	it("passes decision.amountAtomic to observeReceiptBurn in drainOnePending and confirms reaper at N=5 with 0.10-sh buffer", async () => {
		// Job enqueued with 25_000_000, chain balances yield decision.amountAtomic = 25_100_000.
		const hExact = makeHarness({
			job: makeJob({ mergeAmountAtomic: "25000000" }),
			yesBalance: 25_200_000n,
			noBalance: 30_000_000n,
			receipt: {
				blockNumber: 100n,
				status: "success",
				logs: makePmV2MergeLogs({
					conditionId: PM_V2_CID,
					moduleAddress: POLYGON_POLYMARKET_NEG_RISK_MODULE,
					yesId: BigInt(PM_YES_ID),
					noId: BigInt(PM_NO_ID),
					funder: FUNDER,
					amount: 25_100_000n,
				}),
			} as unknown as TransactionReceipt,
		});
		await hExact.worker.tick();
		expect(hExact.mergeJobs.markSubmitted).toHaveBeenCalledWith(
			expect.objectContaining({
				receiptBurnObserved: true,
				mergeAmountAtomic: "25100000",
			}),
		);

		const hStaleAmt = makeHarness({
			job: makeJob({ mergeAmountAtomic: "25000000" }),
			yesBalance: 25_200_000n,
			noBalance: 30_000_000n,
			receipt: {
				blockNumber: 100n,
				status: "success",
				logs: makePmV2MergeLogs({
					conditionId: PM_V2_CID,
					moduleAddress: POLYGON_POLYMARKET_NEG_RISK_MODULE,
					yesId: BigInt(PM_YES_ID),
					noId: BigInt(PM_NO_ID),
					funder: FUNDER,
					amount: 25_000_000n,
				}),
			} as unknown as TransactionReceipt,
		});
		await hStaleAmt.worker.tick();
		expect(hStaleAmt.mergeJobs.markSubmitted).toHaveBeenCalledWith(
			expect.objectContaining({
				receiptBurnObserved: false,
				mergeAmountAtomic: "25100000",
			}),
		);

		// Reaper at N=5 confirms when 0.10-sh safety buffer (100_000n) remains.
		const hReapBuffered = makeHarness({
			job: null,
			reaperCandidates: [
				makeJob({
					status: "submitted",
					submittedAtBlock: 100n,
					mergeAmountAtomic: "25100000",
					txHashes: [`0x${"ef".repeat(32)}`],
				}),
			],
			yesBalance: 100_000n,
			noBalance: 4_900_000n,
			receipt: {
				blockNumber: 100n,
				status: "success",
				logs: makePmV2MergeLogs({
					conditionId: PM_V2_CID,
					moduleAddress: POLYGON_POLYMARKET_NEG_RISK_MODULE,
					yesId: BigInt(PM_YES_ID),
					noId: BigInt(PM_NO_ID),
					funder: FUNDER,
					amount: 25_100_000n,
				}),
			} as unknown as TransactionReceipt,
		});
		await hReapBuffered.worker.tick();
		expect(hReapBuffered.mergeJobs.markConfirmed).toHaveBeenCalledWith({
			jobId: "job-1",
			lastError: null,
		});
		expect(hReapBuffered.mergeJobs.markAbandoned).not.toHaveBeenCalled();
	});
});

const erc1155Abi = parseAbi([
	"event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)",
	"event TransferBatch(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] values)",
]);

const pmV2EventsAbi = parseAbi([
	"event RouterPositionsMerged(address indexed initiator, bytes31 indexed conditionId, uint256 amount)",
	"event PositionsMerged(address indexed initiator, bytes31 indexed conditionId, address indexed recipient, uint256 amount)",
	"event Transfer(address indexed from, address indexed to, uint256 value)",
]);

function makeTransferSingleLog(args: {
	address: `0x${string}`;
	operator?: `0x${string}`;
	from: `0x${string}`;
	to: `0x${string}`;
	id: bigint;
	value: bigint;
	removed?: boolean;
}): Log {
	return {
		address: args.address,
		topics: encodeEventTopics({
			abi: erc1155Abi,
			eventName: "TransferSingle",
			args: {
				operator: args.operator ?? args.from,
				from: args.from,
				to: args.to,
			},
		}),
		data: encodeAbiParameters(parseAbiParameters("uint256, uint256"), [
			args.id,
			args.value,
		]),
		removed: args.removed ?? false,
	} as Log;
}

function makeTransferBatchLog(args: {
	address: `0x${string}`;
	operator?: `0x${string}`;
	from: `0x${string}`;
	to: `0x${string}`;
	ids: bigint[];
	values: bigint[];
	removed?: boolean;
}): Log {
	return {
		address: args.address,
		topics: encodeEventTopics({
			abi: erc1155Abi,
			eventName: "TransferBatch",
			args: {
				operator: args.operator ?? args.from,
				from: args.from,
				to: args.to,
			},
		}),
		data: encodeAbiParameters(parseAbiParameters("uint256[], uint256[]"), [
			args.ids,
			args.values,
		]),
		removed: args.removed ?? false,
	} as Log;
}

function makePositionsMergedV2Log(args: {
	address: `0x${string}`;
	initiator: `0x${string}`;
	conditionId: `0x${string}`;
	recipient: `0x${string}`;
	amount: bigint;
	removed?: boolean;
}): Log {
	return {
		address: args.address,
		topics: encodeEventTopics({
			abi: pmV2EventsAbi,
			eventName: "PositionsMerged",
			args: {
				initiator: args.initiator,
				conditionId: args.conditionId.slice(0, 64) as `0x${string}`,
				recipient: args.recipient,
			},
		}),
		data: encodeAbiParameters(parseAbiParameters("uint256"), [args.amount]),
		removed: args.removed ?? false,
	} as Log;
}

function makeRouterPositionsMergedLog(args: {
	address?: `0x${string}`;
	initiator: `0x${string}`;
	conditionId: `0x${string}`;
	amount: bigint;
	removed?: boolean;
}): Log {
	return {
		address: args.address ?? POLYGON_POLYMARKET_ROUTER,
		topics: encodeEventTopics({
			abi: pmV2EventsAbi,
			eventName: "RouterPositionsMerged",
			args: {
				initiator: args.initiator,
				conditionId: args.conditionId.slice(0, 64) as `0x${string}`,
			},
		}),
		data: encodeAbiParameters(parseAbiParameters("uint256"), [args.amount]),
		removed: args.removed ?? false,
	} as Log;
}

function makeErc20TransferLog(args: {
	address?: `0x${string}`;
	from: `0x${string}`;
	to: `0x${string}`;
	value: bigint;
	removed?: boolean;
}): Log {
	return {
		address: args.address ?? POLYGON_PUSD,
		topics: encodeEventTopics({
			abi: pmV2EventsAbi,
			eventName: "Transfer",
			args: { from: args.from, to: args.to },
		}),
		data: encodeAbiParameters(parseAbiParameters("uint256"), [args.value]),
		removed: args.removed ?? false,
	} as Log;
}

/**
 * Emit the exact `Polymarket/polymarket-v2-external` `Router.merge` log
 * sequence: hop-1 `unsafeTransferFrom` (x2), `pUSD` mint, hop-2 `burn` (x2)
 * or `batchBurn` (CombinatorialModule), module `PositionsMerged`, and router
 * `RouterPositionsMerged`.
 */
function makePmV2MergeLogs(args: {
	conditionId: `0x${string}`;
	moduleAddress: `0x${string}`;
	yesId: bigint;
	noId: bigint;
	funder: `0x${string}`;
	amount: bigint;
	hop2Batch?: boolean;
}): Log[] {
	const hop1 = [
		makeTransferSingleLog({
			address: POLYGON_POLYMARKET_POSITION_MANAGER,
			operator: POLYGON_POLYMARKET_ROUTER,
			from: args.funder,
			to: args.moduleAddress,
			id: args.yesId,
			value: args.amount,
		}),
		makeTransferSingleLog({
			address: POLYGON_POLYMARKET_POSITION_MANAGER,
			operator: POLYGON_POLYMARKET_ROUTER,
			from: args.funder,
			to: args.moduleAddress,
			id: args.noId,
			value: args.amount,
		}),
	];
	const mint = makeErc20TransferLog({
		address: POLYGON_PUSD,
		from: zeroAddress,
		to: args.funder,
		value: args.amount,
	});
	const hop2 = args.hop2Batch
		? [
				makeTransferBatchLog({
					address: POLYGON_POLYMARKET_POSITION_MANAGER,
					operator: args.moduleAddress,
					from: args.moduleAddress,
					to: zeroAddress,
					ids: [args.yesId, args.noId],
					values: [args.amount, args.amount],
				}),
			]
		: [
				makeTransferSingleLog({
					address: POLYGON_POLYMARKET_POSITION_MANAGER,
					operator: args.moduleAddress,
					from: args.moduleAddress,
					to: zeroAddress,
					id: args.yesId,
					value: args.amount,
				}),
				makeTransferSingleLog({
					address: POLYGON_POLYMARKET_POSITION_MANAGER,
					operator: args.moduleAddress,
					from: args.moduleAddress,
					to: zeroAddress,
					id: args.noId,
					value: args.amount,
				}),
			];
	return [
		...hop1,
		mint,
		...hop2,
		makePositionsMergedV2Log({
			address: args.moduleAddress,
			initiator: POLYGON_POLYMARKET_ROUTER,
			conditionId: args.conditionId,
			recipient: args.funder,
			amount: args.amount,
		}),
		makeRouterPositionsMergedLog({
			initiator: args.funder,
			conditionId: args.conditionId,
			amount: args.amount,
		}),
	];
}

function makePositionsMergeLog(args: {
	address: `0x${string}`;
	stakeholder: `0x${string}`;
	collateralToken?: `0x${string}`;
	parentCollectionId?: `0x${string}`;
	conditionId: `0x${string}`;
	partition?: readonly bigint[];
	amount: bigint;
	removed?: boolean;
}): Log {
	return {
		address: args.address,
		topics: encodeEventTopics({
			abi: polymarketCtfEventsAbi,
			eventName: "PositionsMerge",
			args: {
				stakeholder: args.stakeholder,
				parentCollectionId:
					args.parentCollectionId ?? PARENT_COLLECTION_ID_ZERO,
				conditionId: args.conditionId,
			},
		}),
		data: encodeAbiParameters(
			parseAbiParameters("address, uint256[], uint256"),
			[
				args.collateralToken ?? POLYGON_USDC_E,
				args.partition ? [...args.partition] : [1n, 2n],
				args.amount,
			],
		),
		removed: args.removed ?? false,
	} as Log;
}

function makeNegRiskPositionsMergeLog(args: {
	address?: `0x${string}`;
	stakeholder: `0x${string}`;
	conditionId: `0x${string}`;
	amount: bigint;
	removed?: boolean;
}): Log {
	return {
		address: args.address ?? POLYGON_NEG_RISK_ADAPTER,
		topics: encodeEventTopics({
			abi: polymarketNegRiskAdapterAbi,
			eventName: "PositionsMerge",
			args: {
				stakeholder: args.stakeholder,
				conditionId: args.conditionId,
			},
		}),
		data: encodeAbiParameters(parseAbiParameters("uint256"), [args.amount]),
		removed: args.removed ?? false,
	} as Log;
}

/** Exact 5-proof `NegRiskAdapter.mergePositions` log sequence (Polygon block 99930716). */
function makeCtfNegRiskMergeLogs(args: {
	conditionId: `0x${string}`;
	yesId: bigint;
	noId: bigint;
	funder: `0x${string}`;
	amount: bigint;
	useSingle?: boolean;
}): Log[] {
	const hop1 = args.useSingle
		? [
				makeTransferSingleLog({
					address: POLYGON_CONDITIONAL_TOKENS,
					operator: POLYGON_NEG_RISK_ADAPTER,
					from: args.funder,
					to: POLYGON_NEG_RISK_ADAPTER,
					id: args.yesId,
					value: args.amount,
				}),
				makeTransferSingleLog({
					address: POLYGON_CONDITIONAL_TOKENS,
					operator: POLYGON_NEG_RISK_ADAPTER,
					from: args.funder,
					to: POLYGON_NEG_RISK_ADAPTER,
					id: args.noId,
					value: args.amount,
				}),
			]
		: [
				makeTransferBatchLog({
					address: POLYGON_CONDITIONAL_TOKENS,
					operator: POLYGON_NEG_RISK_ADAPTER,
					from: args.funder,
					to: POLYGON_NEG_RISK_ADAPTER,
					ids: [args.yesId, args.noId],
					values: [args.amount, args.amount],
				}),
			];
	const hop2 = args.useSingle
		? [
				makeTransferSingleLog({
					address: POLYGON_CONDITIONAL_TOKENS,
					operator: POLYGON_NEG_RISK_ADAPTER,
					from: POLYGON_NEG_RISK_ADAPTER,
					to: zeroAddress,
					id: args.yesId,
					value: args.amount,
				}),
				makeTransferSingleLog({
					address: POLYGON_CONDITIONAL_TOKENS,
					operator: POLYGON_NEG_RISK_ADAPTER,
					from: POLYGON_NEG_RISK_ADAPTER,
					to: zeroAddress,
					id: args.noId,
					value: args.amount,
				}),
			]
		: [
				makeTransferBatchLog({
					address: POLYGON_CONDITIONAL_TOKENS,
					operator: POLYGON_NEG_RISK_ADAPTER,
					from: POLYGON_NEG_RISK_ADAPTER,
					to: zeroAddress,
					ids: [args.yesId, args.noId],
					values: [args.amount, args.amount],
				}),
			];
	return [
		...hop1,
		...hop2,
		makePositionsMergeLog({
			address: POLYGON_CONDITIONAL_TOKENS,
			stakeholder: POLYGON_NEG_RISK_ADAPTER,
			collateralToken: POLYGON_NEG_RISK_WRAPPED_COLLATERAL,
			parentCollectionId: PARENT_COLLECTION_ID_ZERO,
			conditionId: args.conditionId,
			partition: [1n, 2n],
			amount: args.amount,
		}),
		makeErc20TransferLog({
			address: POLYGON_USDC_E,
			from: POLYGON_NEG_RISK_WRAPPED_COLLATERAL,
			to: args.funder,
			value: args.amount,
		}),
		makeNegRiskPositionsMergeLog({
			stakeholder: args.funder,
			conditionId: args.conditionId,
			amount: args.amount,
		}),
	];
}

function makeCtfStandardMergeLogs(args: {
	conditionId: `0x${string}`;
	collateralToken?: `0x${string}`;
	yesId: bigint;
	noId: bigint;
	funder: `0x${string}`;
	amount: bigint;
}): Log[] {
	return [
		makeTransferBatchLog({
			address: POLYGON_CONDITIONAL_TOKENS,
			operator: args.funder,
			from: args.funder,
			to: zeroAddress,
			ids: [args.yesId, args.noId],
			values: [args.amount, args.amount],
		}),
		makePositionsMergeLog({
			address: POLYGON_CONDITIONAL_TOKENS,
			stakeholder: args.funder,
			collateralToken: args.collateralToken ?? POLYGON_USDC_E,
			parentCollectionId: PARENT_COLLECTION_ID_ZERO,
			conditionId: args.conditionId,
			partition: [1n, 2n],
			amount: args.amount,
		}),
	];
}

describe("observeReceiptBurn", () => {
	const ctfStdJob = makeJob({
		protocol: "ctf",
		flavor: "ctf-standard",
		collateralToken: POLYGON_USDC_E.toLowerCase() as `0x${string}`,
		conditionId: CTF_CID,
		yesPositionId: CTF_YES_ID,
		noPositionId: CTF_NO_ID,
		mergeAmountAtomic: "20000000",
	});
	const ctfNegJob = makeJob({
		...ctfStdJob,
		flavor: "ctf-neg-risk",
	});
	const asReceipt = (logs: Log[]): TransactionReceipt =>
		({ logs }) as unknown as TransactionReceipt;

	it("accepts valid pm_v2 two-hop burns for BinaryModule, NegRiskModule, and CombinatorialModule (TransferBatch)", () => {
		const binaryJob = makeJob({
			conditionId: PM_V2_BINARY_CID,
			yesPositionId: PM_BINARY_YES_ID,
			noPositionId: PM_BINARY_NO_ID,
			mergeAmountAtomic: "20000000",
		});
		const negRiskJob = makeJob({ mergeAmountAtomic: "20000000" });
		const comboJob = makeJob({
			conditionId: PM_V2_COMBO_CID,
			yesPositionId: PM_COMBO_YES_ID,
			noPositionId: PM_COMBO_NO_ID,
			mergeAmountAtomic: "20000000",
		});

		expect(
			observeReceiptBurn(
				asReceipt(
					makePmV2MergeLogs({
						conditionId: PM_V2_BINARY_CID,
						moduleAddress: POLYGON_POLYMARKET_BINARY_MODULE,
						yesId: BigInt(PM_BINARY_YES_ID),
						noId: BigInt(PM_BINARY_NO_ID),
						funder: FUNDER,
						amount: 20_000_000n,
					}),
				),
				binaryJob,
			),
		).toBe(true);

		expect(
			observeReceiptBurn(
				asReceipt(
					makePmV2MergeLogs({
						conditionId: PM_V2_CID,
						moduleAddress: POLYGON_POLYMARKET_NEG_RISK_MODULE,
						yesId: BigInt(PM_YES_ID),
						noId: BigInt(PM_NO_ID),
						funder: FUNDER,
						amount: 20_000_000n,
					}),
				),
				negRiskJob,
			),
		).toBe(true);

		expect(
			observeReceiptBurn(
				asReceipt(
					makePmV2MergeLogs({
						conditionId: PM_V2_COMBO_CID,
						moduleAddress: POLYGON_POLYMARKET_COMBINATORIAL_MODULE,
						yesId: BigInt(PM_COMBO_YES_ID),
						noId: BigInt(PM_COMBO_NO_ID),
						funder: FUNDER,
						amount: 20_000_000n,
						hop2Batch: true,
					}),
				),
				comboJob,
			),
		).toBe(true);
	});

	it("rejects pm_v2 single-hop spoofs, wrong module/condition/tokens/operator, missing proofs, mismatched amounts/parties, bad batch length, and removed logs", () => {
		const amount = 20_000_000n;
		const negRiskJob = makeJob({ mergeAmountAtomic: amount.toString() });
		const validLogs = makePmV2MergeLogs({
			conditionId: PM_V2_CID,
			moduleAddress: POLYGON_POLYMARKET_NEG_RISK_MODULE,
			yesId: BigInt(PM_YES_ID),
			noId: BigInt(PM_NO_ID),
			funder: FUNDER,
			amount,
		});
		// Indices: 0=hop1Yes, 1=hop1No, 2=pUsdMint, 3=hop2Yes, 4=hop2No, 5=PositionsMerged, 6=RouterPositionsMerged
		const replaceAt = (index: number, replacement: Log): Log[] =>
			validLogs.map((log, i) => (i === index ? replacement : log));
		const removeAt = (index: number): Log[] =>
			validLogs.filter((_, i) => i !== index);
		const markRemoved = (index: number): Log[] =>
			validLogs.map((log, i) =>
				i === index ? ({ ...log, removed: true } as Log) : log,
			);

		// Single-hop funder -> 0x0 spoof (without module hop, and even with events/mint)
		expect(
			observeReceiptBurn(
				asReceipt([
					makeTransferBatchLog({
						address: POLYGON_POLYMARKET_POSITION_MANAGER,
						operator: POLYGON_POLYMARKET_ROUTER,
						from: FUNDER,
						to: zeroAddress,
						ids: [BigInt(PM_YES_ID), BigInt(PM_NO_ID)],
						values: [amount, amount],
					}),
					validLogs[2] as Log,
					validLogs[5] as Log,
					validLogs[6] as Log,
				]),
				negRiskJob,
			),
		).toBe(false);

		// Wrong module (BinaryModule logs on a NegRisk module=2 conditionId)
		expect(
			observeReceiptBurn(
				asReceipt(
					makePmV2MergeLogs({
						conditionId: PM_V2_CID,
						moduleAddress: POLYGON_POLYMARKET_BINARY_MODULE,
						yesId: BigInt(PM_YES_ID),
						noId: BigInt(PM_NO_ID),
						funder: FUNDER,
						amount,
					}),
				),
				negRiskJob,
			),
		).toBe(false);

		// Non-bytes31 conditionId (non-zero trailing byte) and unknown module byte (0x04)
		expect(
			observeReceiptBurn(
				asReceipt(validLogs),
				makeJob({
					...negRiskJob,
					conditionId: `0x${PM_V2_CID.slice(2, 64)}01` as `0x${string}`,
				}),
			),
		).toBe(false);
		const unknownModCid = `0x04${PM_V2_CID.slice(4)}` as `0x${string}`;
		expect(
			observeReceiptBurn(
				asReceipt(validLogs),
				makeJob({
					...negRiskJob,
					conditionId: unknownModCid,
					yesPositionId: String(BigInt(unknownModCid) | 0n),
					noPositionId: String(BigInt(unknownModCid) | 1n),
				}),
			),
		).toBe(false);

		// Wrong conditionId / mismatched token IDs / unparseable or zero mergeAmountAtomic
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						5,
						makePositionsMergedV2Log({
							address: POLYGON_POLYMARKET_NEG_RISK_MODULE,
							initiator: POLYGON_POLYMARKET_ROUTER,
							conditionId: PM_V2_OTHER_CID,
							recipient: FUNDER,
							amount,
						}),
					),
				),
				negRiskJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						6,
						makeRouterPositionsMergedLog({
							initiator: FUNDER,
							conditionId: PM_V2_OTHER_CID,
							amount,
						}),
					),
				),
				negRiskJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(validLogs),
				makeJob({
					...negRiskJob,
					yesPositionId: String(BigInt(PM_V2_OTHER_CID) | 0n),
					noPositionId: String(BigInt(PM_V2_OTHER_CID) | 1n),
				}),
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(validLogs),
				makeJob({ ...negRiskJob, mergeAmountAtomic: "not-a-bigint" }),
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(validLogs),
				makeJob({ ...negRiskJob, mergeAmountAtomic: "0" }),
			),
		).toBe(false);

		// Wrong operator on hop 1 (!== Router) and hop 2 (!== module)
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						0,
						makeTransferSingleLog({
							address: POLYGON_POLYMARKET_POSITION_MANAGER,
							operator: OTHER_FUNDER,
							from: FUNDER,
							to: POLYGON_POLYMARKET_NEG_RISK_MODULE,
							id: BigInt(PM_YES_ID),
							value: amount,
						}),
					),
				),
				negRiskJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						3,
						makeTransferSingleLog({
							address: POLYGON_POLYMARKET_POSITION_MANAGER,
							operator: POLYGON_POLYMARKET_ROUTER,
							from: POLYGON_POLYMARKET_NEG_RISK_MODULE,
							to: zeroAddress,
							id: BigInt(PM_YES_ID),
							value: amount,
						}),
					),
				),
				negRiskJob,
			),
		).toBe(false);

		// Missing each of the 5 proofs individually (including single-leg hop 1 / hop 2)
		for (const idx of [0, 1, 2, 3, 4, 5, 6]) {
			expect(observeReceiptBurn(asReceipt(removeAt(idx)), negRiskJob)).toBe(
				false,
			);
		}

		// USDC.e mint instead of pUSD mint
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						2,
						makeErc20TransferLog({
							address: POLYGON_USDC_E,
							from: zeroAddress,
							to: FUNDER,
							value: amount,
						}),
					),
				),
				negRiskJob,
			),
		).toBe(false);

		// Mismatched amount on hop 1, hop 2, PositionsMerged, RouterPositionsMerged, and pUSD mint
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						0,
						makeTransferSingleLog({
							address: POLYGON_POLYMARKET_POSITION_MANAGER,
							operator: POLYGON_POLYMARKET_ROUTER,
							from: FUNDER,
							to: POLYGON_POLYMARKET_NEG_RISK_MODULE,
							id: BigInt(PM_YES_ID),
							value: amount - 1n,
						}),
					),
				),
				negRiskJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						4,
						makeTransferSingleLog({
							address: POLYGON_POLYMARKET_POSITION_MANAGER,
							operator: POLYGON_POLYMARKET_NEG_RISK_MODULE,
							from: POLYGON_POLYMARKET_NEG_RISK_MODULE,
							to: zeroAddress,
							id: BigInt(PM_NO_ID),
							value: amount - 1n,
						}),
					),
				),
				negRiskJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						5,
						makePositionsMergedV2Log({
							address: POLYGON_POLYMARKET_NEG_RISK_MODULE,
							initiator: POLYGON_POLYMARKET_ROUTER,
							conditionId: PM_V2_CID,
							recipient: FUNDER,
							amount: amount - 1n,
						}),
					),
				),
				negRiskJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						6,
						makeRouterPositionsMergedLog({
							initiator: FUNDER,
							conditionId: PM_V2_CID,
							amount: amount - 1n,
						}),
					),
				),
				negRiskJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						2,
						makeErc20TransferLog({
							from: zeroAddress,
							to: FUNDER,
							value: amount - 1n,
						}),
					),
				),
				negRiskJob,
			),
		).toBe(false);

		// Mismatched recipient / initiator
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						5,
						makePositionsMergedV2Log({
							address: POLYGON_POLYMARKET_NEG_RISK_MODULE,
							initiator: OTHER_FUNDER,
							conditionId: PM_V2_CID,
							recipient: FUNDER,
							amount,
						}),
					),
				),
				negRiskJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						5,
						makePositionsMergedV2Log({
							address: POLYGON_POLYMARKET_NEG_RISK_MODULE,
							initiator: POLYGON_POLYMARKET_ROUTER,
							conditionId: PM_V2_CID,
							recipient: OTHER_FUNDER,
							amount,
						}),
					),
				),
				negRiskJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						6,
						makeRouterPositionsMergedLog({
							initiator: OTHER_FUNDER,
							conditionId: PM_V2_CID,
							amount,
						}),
					),
				),
				negRiskJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						2,
						makeErc20TransferLog({
							from: zeroAddress,
							to: OTHER_FUNDER,
							value: amount,
						}),
					),
				),
				negRiskJob,
			),
		).toBe(false);

		// TransferBatch length mismatch (ids.length !== values.length)
		const comboJob = makeJob({
			conditionId: PM_V2_COMBO_CID,
			yesPositionId: PM_COMBO_YES_ID,
			noPositionId: PM_COMBO_NO_ID,
			mergeAmountAtomic: amount.toString(),
		});
		const comboLogs = makePmV2MergeLogs({
			conditionId: PM_V2_COMBO_CID,
			moduleAddress: POLYGON_POLYMARKET_COMBINATORIAL_MODULE,
			yesId: BigInt(PM_COMBO_YES_ID),
			noId: BigInt(PM_COMBO_NO_ID),
			funder: FUNDER,
			amount,
			hop2Batch: true,
		});
		expect(
			observeReceiptBurn(
				asReceipt(
					comboLogs.map((log, i) =>
						i === 3
							? makeTransferBatchLog({
									address: POLYGON_POLYMARKET_POSITION_MANAGER,
									operator: POLYGON_POLYMARKET_COMBINATORIAL_MODULE,
									from: POLYGON_POLYMARKET_COMBINATORIAL_MODULE,
									to: zeroAddress,
									ids: [BigInt(PM_COMBO_YES_ID), BigInt(PM_COMBO_NO_ID)],
									values: [amount],
								})
							: log,
					),
				),
				comboJob,
			),
		).toBe(false);

		// log.removed = true rejected across every proof
		for (const idx of [0, 2, 3, 5, 6]) {
			expect(observeReceiptBurn(asReceipt(markRemoved(idx)), negRiskJob)).toBe(
				false,
			);
		}
	});

	it("validates hardened ctf-standard PositionsMerge and burn proofs", () => {
		const amount = 20_000_000n;
		const validStdLogs = makeCtfStandardMergeLogs({
			conditionId: CTF_CID,
			yesId: BigInt(CTF_YES_ID),
			noId: BigInt(CTF_NO_ID),
			funder: FUNDER,
			amount,
		});
		expect(observeReceiptBurn(asReceipt(validStdLogs), ctfStdJob)).toBe(true);

		// Missing burn log
		expect(
			observeReceiptBurn(asReceipt([validStdLogs[1] as Log]), ctfStdJob),
		).toBe(false);
		// Wrong contract
		expect(
			observeReceiptBurn(
				asReceipt([
					validStdLogs[0] as Log,
					makePositionsMergeLog({
						address: POLYGON_NEG_RISK_ADAPTER,
						stakeholder: FUNDER,
						conditionId: CTF_CID,
						amount,
					}),
				]),
				ctfStdJob,
			),
		).toBe(false);
		// Wrong conditionId / stakeholder / collateral / parentCollectionId / partition / amount / removed
		expect(
			observeReceiptBurn(
				asReceipt([
					validStdLogs[0] as Log,
					makePositionsMergeLog({
						address: POLYGON_CONDITIONAL_TOKENS,
						stakeholder: FUNDER,
						conditionId: PM_V2_CID,
						amount,
					}),
				]),
				ctfStdJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt([
					validStdLogs[0] as Log,
					makePositionsMergeLog({
						address: POLYGON_CONDITIONAL_TOKENS,
						stakeholder: OTHER_FUNDER,
						conditionId: CTF_CID,
						amount,
					}),
				]),
				ctfStdJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt([
					validStdLogs[0] as Log,
					makePositionsMergeLog({
						address: POLYGON_CONDITIONAL_TOKENS,
						stakeholder: FUNDER,
						collateralToken: POLYGON_PUSD,
						conditionId: CTF_CID,
						amount,
					}),
				]),
				ctfStdJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt([
					validStdLogs[0] as Log,
					makePositionsMergeLog({
						address: POLYGON_CONDITIONAL_TOKENS,
						stakeholder: FUNDER,
						parentCollectionId: `0x${"01".repeat(32)}`,
						conditionId: CTF_CID,
						amount,
					}),
				]),
				ctfStdJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt([
					validStdLogs[0] as Log,
					makePositionsMergeLog({
						address: POLYGON_CONDITIONAL_TOKENS,
						stakeholder: FUNDER,
						conditionId: CTF_CID,
						partition: [1n, 3n],
						amount,
					}),
				]),
				ctfStdJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt([
					validStdLogs[0] as Log,
					makePositionsMergeLog({
						address: POLYGON_CONDITIONAL_TOKENS,
						stakeholder: FUNDER,
						conditionId: CTF_CID,
						amount: amount - 1n,
					}),
				]),
				ctfStdJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt([
					validStdLogs[0] as Log,
					makePositionsMergeLog({
						address: POLYGON_CONDITIONAL_TOKENS,
						stakeholder: FUNDER,
						conditionId: CTF_CID,
						amount,
						removed: true,
					}),
				]),
				ctfStdJob,
			),
		).toBe(false);
	});

	it("accepts full 5-proof ctf-neg-risk receipts (TransferBatch & TransferSingle) and rejects all spoofs/omissions", () => {
		const amount = 20_000_000n;
		const validBatch = makeCtfNegRiskMergeLogs({
			conditionId: CTF_CID,
			yesId: BigInt(CTF_YES_ID),
			noId: BigInt(CTF_NO_ID),
			funder: FUNDER,
			amount,
		});
		const validSingle = makeCtfNegRiskMergeLogs({
			conditionId: CTF_CID,
			yesId: BigInt(CTF_YES_ID),
			noId: BigInt(CTF_NO_ID),
			funder: FUNDER,
			amount,
			useSingle: true,
		});
		expect(observeReceiptBurn(asReceipt(validBatch), ctfNegJob)).toBe(true);
		expect(observeReceiptBurn(asReceipt(validSingle), ctfNegJob)).toBe(true);

		// Indices in validBatch: 0=hop1, 1=hop2, 2=ctfPositionsMerge(wcol), 3=usdcUnwrap, 4=adapterPositionsMerge
		const replaceAt = (index: number, replacement: Log): Log[] =>
			validBatch.map((log, i) => (i === index ? replacement : log));
		const removeAt = (index: number): Log[] =>
			validBatch.filter((_, i) => i !== index);
		const markRemoved = (index: number): Log[] =>
			validBatch.map((log, i) =>
				i === index ? ({ ...log, removed: true } as Log) : log,
			);

		// Missing each of the 5 proofs individually
		for (const idx of [0, 1, 2, 3, 4]) {
			expect(observeReceiptBurn(asReceipt(removeAt(idx)), ctfNegJob)).toBe(
				false,
			);
		}
		// Any proof with removed=true
		for (const idx of [0, 1, 2, 3, 4]) {
			expect(observeReceiptBurn(asReceipt(markRemoved(idx)), ctfNegJob)).toBe(
				false,
			);
		}
		// Direct CTF funder-stakeholder spoof (no adapter unwrap)
		expect(
			observeReceiptBurn(
				asReceipt(
					makeCtfStandardMergeLogs({
						conditionId: CTF_CID,
						yesId: BigInt(CTF_YES_ID),
						noId: BigInt(CTF_NO_ID),
						funder: FUNDER,
						amount,
					}),
				),
				ctfNegJob,
			),
		).toBe(false);
		// Wrong collateralToken in CTF PositionsMerge (USDC.e instead of wcol)
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						2,
						makePositionsMergeLog({
							address: POLYGON_CONDITIONAL_TOKENS,
							stakeholder: POLYGON_NEG_RISK_ADAPTER,
							collateralToken: POLYGON_USDC_E,
							conditionId: CTF_CID,
							amount,
						}),
					),
				),
				ctfNegJob,
			),
		).toBe(false);
		// Non-zero parentCollectionId or non-binary partition
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						2,
						makePositionsMergeLog({
							address: POLYGON_CONDITIONAL_TOKENS,
							stakeholder: POLYGON_NEG_RISK_ADAPTER,
							collateralToken: POLYGON_NEG_RISK_WRAPPED_COLLATERAL,
							parentCollectionId: `0x${"02".repeat(32)}`,
							conditionId: CTF_CID,
							amount,
						}),
					),
				),
				ctfNegJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						2,
						makePositionsMergeLog({
							address: POLYGON_CONDITIONAL_TOKENS,
							stakeholder: POLYGON_NEG_RISK_ADAPTER,
							collateralToken: POLYGON_NEG_RISK_WRAPPED_COLLATERAL,
							conditionId: CTF_CID,
							partition: [2n, 1n],
							amount,
						}),
					),
				),
				ctfNegJob,
			),
		).toBe(false);
		// Wrong operator on hop 1 / hop 2
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						0,
						makeTransferBatchLog({
							address: POLYGON_CONDITIONAL_TOKENS,
							operator: OTHER_FUNDER,
							from: FUNDER,
							to: POLYGON_NEG_RISK_ADAPTER,
							ids: [BigInt(CTF_YES_ID), BigInt(CTF_NO_ID)],
							values: [amount, amount],
						}),
					),
				),
				ctfNegJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						1,
						makeTransferBatchLog({
							address: POLYGON_CONDITIONAL_TOKENS,
							operator: OTHER_FUNDER,
							from: POLYGON_NEG_RISK_ADAPTER,
							to: zeroAddress,
							ids: [BigInt(CTF_YES_ID), BigInt(CTF_NO_ID)],
							values: [amount, amount],
						}),
					),
				),
				ctfNegJob,
			),
		).toBe(false);
		// Wrong ERC-20 unwrap token (pUSD instead of USDC.e), wrong from/to, mismatched amount
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						3,
						makeErc20TransferLog({
							address: POLYGON_PUSD,
							from: POLYGON_NEG_RISK_WRAPPED_COLLATERAL,
							to: FUNDER,
							value: amount,
						}),
					),
				),
				ctfNegJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						3,
						makeErc20TransferLog({
							address: POLYGON_USDC_E,
							from: OTHER_FUNDER,
							to: FUNDER,
							value: amount,
						}),
					),
				),
				ctfNegJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						3,
						makeErc20TransferLog({
							address: POLYGON_USDC_E,
							from: POLYGON_NEG_RISK_WRAPPED_COLLATERAL,
							to: OTHER_FUNDER,
							value: amount,
						}),
					),
				),
				ctfNegJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						3,
						makeErc20TransferLog({
							address: POLYGON_USDC_E,
							from: POLYGON_NEG_RISK_WRAPPED_COLLATERAL,
							to: FUNDER,
							value: amount - 1n,
						}),
					),
				),
				ctfNegJob,
			),
		).toBe(false);
		// Wrong NegRiskAdapter.PositionsMerge stakeholder / amount
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						4,
						makeNegRiskPositionsMergeLog({
							stakeholder: OTHER_FUNDER,
							conditionId: CTF_CID,
							amount,
						}),
					),
				),
				ctfNegJob,
			),
		).toBe(false);
		expect(
			observeReceiptBurn(
				asReceipt(
					replaceAt(
						4,
						makeNegRiskPositionsMergeLog({
							stakeholder: FUNDER,
							conditionId: CTF_CID,
							amount: amount - 1n,
						}),
					),
				),
				ctfNegJob,
			),
		).toBe(false);
	});
});

describe("buildDepositWalletMergeCall (task.1791071433)", () => {
	const baseCtf: MergeDispatchInput = {
		protocol: "ctf",
		flavor: "ctf-neg-risk",
		conditionId: CTF_CID,
		collateralToken: POLYGON_USDC_E,
		amountAtomic: 25_100_000n,
		expectedFunderAddress: FUNDER,
	};

	it("encodes 5-arg mergePositions (0x9e7212ad) with USDC.e, zero parent, [1,2] partition", () => {
		const negCall = buildDepositWalletMergeCall(baseCtf);
		expect(negCall.to.toLowerCase()).toBe(
			POLYGON_NEG_RISK_ADAPTER.toLowerCase(),
		);
		expect(negCall.data.slice(0, 10)).toBe("0x9e7212ad");
		expect(
			decodeFunctionData({
				abi: polymarketCtfMergeAbi,
				data: negCall.data,
			}),
		).toEqual({
			functionName: "mergePositions",
			args: [
				POLYGON_USDC_E,
				PARENT_COLLECTION_ID_ZERO,
				CTF_CID,
				[1n, 2n],
				25_100_000n,
			],
		});

		const stdCall = buildDepositWalletMergeCall({
			...baseCtf,
			flavor: "ctf-standard",
		});
		expect(stdCall.to.toLowerCase()).toBe(
			POLYGON_CONDITIONAL_TOKENS.toLowerCase(),
		);
		expect(stdCall.data.slice(0, 10)).toBe("0x9e7212ad");
	});

	it("encodes pm_v2 Router.merge (0x5b63685e) and rejects mismatched collateral/amount/condition", () => {
		const v2Call = buildDepositWalletMergeCall({
			protocol: "pm_v2",
			flavor: "pm-v2-router",
			conditionId: PM_V2_CID,
			collateralToken: POLYGON_PUSD,
			amountAtomic: 20_000_000n,
			expectedFunderAddress: FUNDER,
		});
		expect(v2Call.to.toLowerCase()).toBe(
			POLYGON_POLYMARKET_ROUTER.toLowerCase(),
		);
		expect(v2Call.data.slice(0, 10)).toBe("0x5b63685e");
		expect(
			decodeFunctionData({
				abi: polymarketRouterMergeAbi,
				data: v2Call.data,
			}),
		).toEqual({
			functionName: "merge",
			args: [PM_V2_CID.slice(0, 64), 20_000_000n],
		});

		// Reject pUSD on CTF (prevents UnexpectedCollateralToken revert)
		expect(() =>
			buildDepositWalletMergeCall({
				...baseCtf,
				collateralToken: POLYGON_PUSD,
			}),
		).toThrow(/collateralToken/i);
		// Reject USDC.e on pm_v2
		expect(() =>
			buildDepositWalletMergeCall({
				protocol: "pm_v2",
				flavor: "pm-v2-router",
				conditionId: PM_V2_CID,
				collateralToken: POLYGON_USDC_E,
				amountAtomic: 20_000_000n,
				expectedFunderAddress: FUNDER,
			}),
		).toThrow(/collateralToken/i);
		// Reject zero/negative amount and malformed conditionId
		expect(() =>
			buildDepositWalletMergeCall({ ...baseCtf, amountAtomic: 0n }),
		).toThrow(/amountAtomic/i);
		expect(() =>
			buildDepositWalletMergeCall({
				...baseCtf,
				conditionId: "0x1234" as `0x${string}`,
			}),
		).toThrow(/conditionId/i);
		// Reject non-bytes31 pm_v2 conditionId
		expect(() =>
			buildDepositWalletMergeCall({
				protocol: "pm_v2",
				flavor: "pm-v2-router",
				conditionId: CTF_CID,
				collateralToken: POLYGON_PUSD,
				amountAtomic: 20_000_000n,
				expectedFunderAddress: FUNDER,
			}),
		).toThrow(/bytes31/i);
	});
});

describe("MergeWorker ctf-neg-risk off -> dry_run -> live -> off lifecycle (task.1791071433)", () => {
	it("transitions safely with zero RPC in off, zero broadcast in dry_run, 5-proof confirm in live, and reaper drain after rollback", async () => {
		let policy: AccountMergePolicy = {
			mergeMode: "off",
			allowPmV2: true,
			minMergeShares: 5,
		};
		const job = makeJob({
			protocol: "ctf",
			flavor: "ctf-neg-risk",
			collateralToken: POLYGON_USDC_E.toLowerCase() as `0x${string}`,
			conditionId: CTF_CID,
			yesPositionId: CTF_YES_ID,
			noPositionId: CTF_NO_ID,
			mergeAmountAtomic: "20000000",
			expectedUsdcAtomic: "20000000",
		});
		const negLogs = makeCtfNegRiskMergeLogs({
			conditionId: CTF_CID,
			yesId: BigInt(CTF_YES_ID),
			noId: BigInt(CTF_NO_ID),
			funder: FUNDER,
			amount: 20_000_000n,
		});
		const h = makeHarness({
			job,
			yesBalance: 20_100_000n,
			noBalance: 25_000_000n,
			negRiskAdapterApproved: true,
			hasSubmitted: false,
			getAccountPolicy: async () => policy,
			receipt: {
				blockNumber: 100n,
				status: "success",
				logs: negLogs,
			} as unknown as TransactionReceipt,
		});

		// 1. off: zero claim, zero RPC, zero broadcast
		await h.worker.tick();
		expect(h.mergeJobs.claimNextPending).not.toHaveBeenCalled();
		expect(h.readContract).not.toHaveBeenCalled();
		expect(h.mergePosition).not.toHaveBeenCalled();

		// 2. dry_run: evaluates ctf-neg-risk, zero broadcast
		policy = { mergeMode: "dry_run", allowPmV2: true, minMergeShares: 5 };
		await h.worker.tick();
		expect(h.mergePosition).not.toHaveBeenCalled();
		expect(h.mergeJobs.markSkipped).toHaveBeenCalledWith({
			jobId: "job-1",
			reason: "dry_run:merge:ctf-neg-risk:20000000",
		});

		// 3. live: broadcasts and records burnObserved=true on 5-proof receipt
		policy = { mergeMode: "live", allowPmV2: true, minMergeShares: 5 };
		await h.worker.tick();
		expect(h.mergePosition).toHaveBeenCalledWith({
			protocol: "ctf",
			flavor: "ctf-neg-risk",
			conditionId: CTF_CID,
			collateralToken: POLYGON_USDC_E.toLowerCase(),
			amountAtomic: 20_000_000n,
			expectedFunderAddress: FUNDER,
		});
		expect(h.mergeJobs.markSubmitted).toHaveBeenCalledWith(
			expect.objectContaining({
				receiptBurnObserved: true,
				mergeAmountAtomic: "20000000",
			}),
		);

		// 4. Rollback to off still drains already-submitted job at finality N=5
		policy = { mergeMode: "off", allowPmV2: true, minMergeShares: 5 };
		const hReap = makeHarness({
			job: null,
			reaperCandidates: [
				makeJob({
					...job,
					status: "submitted",
					submittedAtBlock: 100n,
					txHashes: [`0x${"ef".repeat(32)}`],
				}),
			],
			getAccountPolicy: async () => policy,
			receipt: {
				blockNumber: 100n,
				status: "success",
				logs: negLogs,
			} as unknown as TransactionReceipt,
		});
		await hReap.worker.tick();
		expect(hReap.mergeJobs.claimNextPending).not.toHaveBeenCalled();
		expect(hReap.mergeJobs.markConfirmed).toHaveBeenCalledWith({
			jobId: "job-1",
			lastError: null,
		});
	});
});

describe("MergeWorker dynamic per-account policy (task.1791071379)", () => {
	it("transitions off -> dry_run -> live -> off with zero claims/RPC when off", async () => {
		let policy: AccountMergePolicy = {
			mergeMode: "off",
			allowPmV2: true,
			minMergeShares: 5,
		};
		const h = makeHarness({
			job: makeJob({
				mergeAmountAtomic: "6000000",
				expectedUsdcAtomic: "6000000",
			}),
			yesBalance: 6_200_000n,
			noBalance: 6_500_000n,
			hasSubmitted: false,
			getAccountPolicy: async () => policy,
		});

		// 1. off: zero claims, zero RPC calls (even reaper skips getBlockNumber).
		await h.worker.tick();
		expect(h.mergeJobs.claimNextPending).not.toHaveBeenCalled();
		expect(h.readContract).not.toHaveBeenCalled();
		expect(h.publicClient.getBlockNumber).not.toHaveBeenCalled();
		expect(h.mergePosition).not.toHaveBeenCalled();

		// 2. dry_run with minMergeShares=5 overrides decideMerge's 20-share default.
		policy = { mergeMode: "dry_run", allowPmV2: true, minMergeShares: 5 };
		await h.worker.tick();
		expect(h.mergeJobs.claimNextPending).toHaveBeenCalledTimes(1);
		expect(h.mergePosition).not.toHaveBeenCalled();
		expect(h.mergeJobs.markSkipped).toHaveBeenLastCalledWith({
			jobId: "job-1",
			reason: "dry_run:merge:pm-v2-router:6100000",
		});

		// 3. live broadcasts when allowPmV2=true and minMergeShares=5.
		policy = { mergeMode: "live", allowPmV2: true, minMergeShares: 5 };
		await h.worker.tick();
		expect(h.mergeJobs.claimNextPending).toHaveBeenCalledTimes(2);
		expect(h.mergePosition).toHaveBeenCalledTimes(1);
		expect(h.mergePosition).toHaveBeenCalledWith(
			expect.objectContaining({
				protocol: "pm_v2",
				flavor: "pm-v2-router",
				amountAtomic: 6_100_000n,
			}),
		);

		// 4. off again stops claiming immediately.
		policy = { mergeMode: "off", allowPmV2: true, minMergeShares: 5 };
		await h.worker.tick();
		expect(h.mergeJobs.claimNextPending).toHaveBeenCalledTimes(2);
	});

	it("enforces dynamic allowPmV2=false and minMergeShares floor", async () => {
		const hBlocked = makeHarness({
			job: makeJob(),
			yesBalance: 25_200_000n,
			noBalance: 25_200_000n,
			getAccountPolicy: async () => ({
				mergeMode: "live",
				allowPmV2: false,
				minMergeShares: 5,
			}),
		});
		await hBlocked.worker.tick();
		expect(hBlocked.mergePosition).not.toHaveBeenCalled();
		expect(hBlocked.mergeJobs.markSkipped).toHaveBeenCalledWith({
			jobId: "job-1",
			reason: "unsupported_protocol",
		});

		const hSmall = makeHarness({
			job: makeJob(),
			yesBalance: 4_500_000n,
			noBalance: 4_500_000n,
			getAccountPolicy: async () => ({
				mergeMode: "live",
				allowPmV2: true,
				minMergeShares: 5,
			}),
		});
		await hSmall.worker.tick();
		expect(hSmall.mergePosition).not.toHaveBeenCalled();
		expect(hSmall.mergeJobs.markSkipped).toHaveBeenCalledWith({
			jobId: "job-1",
			reason: "below_min_merge_shares",
		});
	});

	it("still reaps submitted jobs when mergeMode is off so unique index never wedges", async () => {
		const h = makeHarness({
			job: makeJob(),
			reaperCandidates: [
				makeJob({
					status: "submitted",
					submittedAtBlock: 100n,
					txHashes: [`0x${"ef".repeat(32)}`],
				}),
			],
			yesBalance: 0n,
			noBalance: 0n,
			getAccountPolicy: async () => ({
				mergeMode: "off",
				allowPmV2: true,
				minMergeShares: 5,
			}),
		});
		await h.worker.tick();
		expect(h.mergeJobs.claimNextPending).not.toHaveBeenCalled();
		expect(h.mergeJobs.hasSubmitted).toHaveBeenCalledWith(FUNDER);
		expect(h.mergeJobs.claimReaperCandidates).toHaveBeenCalledWith(
			FUNDER,
			110n,
			5n,
		);
		expect(h.mergeJobs.markConfirmed).toHaveBeenCalledWith({
			jobId: "job-1",
			lastError: "matched_zero_post_tx",
		});
	});

	it("fails closed to off when getAccountPolicy throws", async () => {
		const h = makeHarness({
			job: makeJob(),
			hasSubmitted: false,
			getAccountPolicy: async () => {
				throw new Error("db_down");
			},
		});
		await h.worker.tick();
		expect(h.mergeJobs.claimNextPending).not.toHaveBeenCalled();
		expect(h.readContract).not.toHaveBeenCalled();
		expect(h.events).toContainEqual(
			expect.objectContaining({
				event: "poly.ctf.merge.policy_read_failed",
			}),
		);
	});
});

describe("enqueueMatchedPairsForAccount", () => {
	const logger = { info: vi.fn(), warn: vi.fn() };

	it("performs zero fill queries and zero metadata calls when mergeMode is off", async () => {
		const readOpenLiveFills = vi.fn(async () => []);
		const getConditionMetadata = vi.fn();
		const enqueue = vi.fn();
		const result = await enqueueMatchedPairsForAccount({
			billingAccountId: "acct-1",
			funderAddress: FUNDER,
			getAccountPolicy: async () => ({
				mergeMode: "off",
				allowPmV2: true,
				minMergeShares: 5,
			}),
			readOpenLiveFills,
			readConfirmedMerges: vi.fn(async () => new Map()),
			getConditionMetadata,
			mergeJobs: { enqueue },
			logger,
		});
		expect(result.mode).toBe("off");
		expect(readOpenLiveFills).not.toHaveBeenCalled();
		expect(getConditionMetadata).not.toHaveBeenCalled();
		expect(enqueue).not.toHaveBeenCalled();
	});

	it("subtracts confirmed non-dry-run merges and enqueues pm_v2 with dryRun matching mode", async () => {
		const enqueue = vi.fn(async () => ({
			jobId: "new-job-1",
			alreadyActive: false,
		}));
		const onEnqueued = vi.fn();
		const getConditionMetadata = vi.fn();
		const result = await enqueueMatchedPairsForAccount({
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
					tokenId: PM_NO_ID,
					clientOrderId: "c1",
					shares: "12",
					lotUsdc: "6",
					lotAt: 1000,
					createdAt: new Date(1000),
				},
				{
					conditionId: PM_V2_CID,
					tokenId: PM_YES_ID,
					clientOrderId: "c2",
					shares: "11",
					lotUsdc: "5.5",
					lotAt: 2000,
					createdAt: new Date(2000),
				},
			],
			readConfirmedMerges: async () =>
				new Map([
					[
						PM_V2_CID,
						[
							{
								id: "m1",
								yesPositionId: PM_YES_ID,
								noPositionId: PM_NO_ID,
								mergeAmountAtomic: "5000000",
								expectedUsdcAtomic: "5000000",
								confirmedAtMs: 3000,
							},
						],
					],
				]),
			getConditionMetadata,
			mergeJobs: { enqueue },
			onEnqueued,
			logger,
		});
		expect(result).toEqual({
			mode: "dry_run",
			scannedConditions: 1,
			enqueued: 1,
			alreadyActive: 0,
			skipped: 0,
		});
		expect(getConditionMetadata).not.toHaveBeenCalled();
		expect(enqueue).toHaveBeenCalledWith({
			billingAccountId: "acct-1",
			funderAddress: FUNDER,
			conditionId: PM_V2_CID,
			yesPositionId: PM_YES_ID,
			noPositionId: PM_NO_ID,
			protocol: "pm_v2",
			flavor: "pm-v2-router",
			collateralToken: POLYGON_PUSD.toLowerCase(),
			mergeAmountAtomic: "6000000",
			expectedUsdcAtomic: "6000000",
			dryRun: true,
		});
		expect(onEnqueued).toHaveBeenCalledTimes(1);
	});

	it("derives ctf-neg-risk from getConditionMetadata and skips when metadata fails", async () => {
		const enqueue = vi.fn(async () => ({
			jobId: "ctf-job-1",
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
					shares: "7.5",
					lotUsdc: "3.75",
					lotAt: 2000,
					createdAt: new Date(2000),
				},
			],
			readConfirmedMerges: async () => new Map(),
			getConditionMetadata: async () => ({
				ok: true,
				value: {
					conditionId: CTF_CID,
					tickSize: 0.01,
					minOrderSize: 5,
					negRisk: true,
					acceptingOrders: true,
					closed: false,
					feeSchedule: null,
					tokens: [
						{ tokenId: CTF_YES_ID, outcome: "Yes" },
						{ tokenId: CTF_NO_ID, outcome: "No" },
					],
				},
			}),
			mergeJobs: { enqueue },
			logger,
		});
		expect(result.enqueued).toBe(1);
		expect(enqueue).toHaveBeenCalledWith(
			expect.objectContaining({
				protocol: "ctf",
				flavor: "ctf-neg-risk",
				collateralToken: POLYGON_USDC_E.toLowerCase(),
				mergeAmountAtomic: "7500000",
				dryRun: false,
			}),
		);

		const enqueueFail = vi.fn();
		const resFail = await enqueueMatchedPairsForAccount({
			billingAccountId: "acct-1",
			funderAddress: FUNDER,
			getAccountPolicy: async () => ({
				mergeMode: "live",
				allowPmV2: true,
				minMergeShares: 5,
			}),
			readOpenLiveFills: async () => [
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
			],
			readConfirmedMerges: async () => new Map(),
			getConditionMetadata: async () => ({
				ok: false,
				reason: "http_error",
			}),
			mergeJobs: { enqueue: enqueueFail },
			logger,
		});
		expect(resFail.enqueued).toBe(0);
		expect(resFail.skipped).toBe(1);
		expect(enqueueFail).not.toHaveBeenCalled();
	});
});
