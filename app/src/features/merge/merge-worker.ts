// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `features/merge/merge-worker`
 * Purpose: Live-only worker for draining `poly_merge_jobs` and reaping
 *   submitted merges at N=5 finality across CTF (`ConditionalTokens` /
 *   `NegRiskAdapter`) and Protocol V2 (`Router.merge`) (task.1791071364).
 * Scope: Zero fake `SELL` rows and zero writes to `poly_copy_trade_fills`.
 *   PR 2 subtracts `confirmed` (`dry_run = false`) rows in `order-ledger.ts`.
 * Invariants:
 *   - DEFAULT_OFF_SAFE: `mode === "dry_run"` never broadcasts; `dryRun: true`
 *     job rows never broadcast even if the worker runs in `live` mode.
 *   - REAPER_IS_FUNDER_SCOPED: `claimReaperCandidates` passes `funderAddress`,
 *     every submit/reap step hard-asserts `job.funderAddress === workerFunder`,
 *     and every reaper log emits `worker_funder` next to `funder` (avoids bug.5085).
 *   - LEDGER_FROM_PROTOCOL_REGISTRY: balance reads always target
 *     `POLYMARKET_PROTOCOLS[job.protocol].ledger` and cross-check
 *     `ledgerFromPositionId` on both YES and NO token ids.
 *   - V2_OUTCOME_FROM_CLOB: `pm_v2` resolution comes from injected
 *     `isMarketResolved` (CLOB `closed` / Gamma `resolutionStatus === 'resolved'`
 *     / `poly_market_outcomes`); never calls `NegRiskModule.getResult` or CTF
 *     `payoutDenominator` on `pm_v2`.
 *   - NOTE (pre-live gate): verify `PositionManager` burn events and whether
 *     `NegRiskAdapter.mergePositions` emits CTF `PositionsMerge` (`0x6f13ca62`)
 *     with `stakeholder = NegRiskAdapter` before flipping `live`.
 * Side-effects: IO (Polygon RPC reads/writes, Postgres job updates).
 * Links: work/items/task.1791071364, https://poly.cognidao.org/knowledge/poly-protocol-v2-adoption
 * @public
 */

import {
	ledgerFromPositionId,
	POLYGON_CONDITIONAL_TOKENS,
	POLYGON_NEG_RISK_ADAPTER,
	POLYGON_POLYMARKET_POSITION_MANAGER,
	POLYGON_POLYMARKET_ROUTER,
	POLYMARKET_PROTOCOLS,
	type PolymarketProtocol,
	polymarketCtfEventsAbi,
	polymarketCtfMergeAbi,
	polymarketNegRiskAdapterAbi,
	polymarketRouterMergeAbi,
} from "@cogni/poly-market-provider/adapters/polymarket";
import {
	decideMerge,
	type MergeDecision,
	type MergeFlavor,
} from "@cogni/poly-market-provider/policy";
import {
	type Account,
	decodeEventLog,
	keccak256,
	type PublicClient,
	parseAbi,
	type TransactionReceipt,
	toBytes,
	type WalletClient,
	zeroAddress,
} from "viem";
import { polygon } from "viem/chains";

import {
	MERGE_MAX_TRANSIENT_ATTEMPTS,
	type MergeJob,
	mergeTransition,
} from "@/core";
import type { MergeJobsPort } from "@/ports";

const RECEIPT_POLL_INTERVAL_MS = 4_000;
const DEFAULT_IDLE_BACKOFF_MS = 60_000;
const DEFAULT_REAPER_BURST_MS = 60_000;
const STALE_NULL_RECEIPT_TIMEOUT_MS = 30 * 60_000;

const erc1155TransferEventsAbi = parseAbi([
	"event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)",
	"event TransferBatch(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] values)",
]);

// keccak256(PositionsMerge(address,address,bytes32,bytes32,uint256[],uint256))
const POSITIONS_MERGE_TOPIC = keccak256(
	toBytes("PositionsMerge(address,address,bytes32,bytes32,uint256[],uint256)"),
);
// keccak256(TransferSingle(address,address,address,uint256,uint256))
const TRANSFER_SINGLE_TOPIC = keccak256(
	toBytes("TransferSingle(address,address,address,uint256,uint256)"),
);
// keccak256(TransferBatch(address,address,address,uint256[],uint256[]))
const TRANSFER_BATCH_TOPIC = keccak256(
	toBytes("TransferBatch(address,address,address,uint256[],uint256[])"),
);

interface LoggerLike {
	info: (obj: object, msg?: string) => void;
	warn: (obj: object, msg?: string) => void;
	error: (obj: object, msg?: string) => void;
}

export interface MergeDispatchInput {
	readonly protocol: PolymarketProtocol;
	readonly flavor: MergeFlavor;
	readonly conditionId: `0x${string}`;
	readonly collateralToken: `0x${string}`;
	readonly amountAtomic: bigint;
	readonly expectedFunderAddress: `0x${string}`;
}

export interface MergeWorkerDeps {
	readonly mergeJobs: MergeJobsPort;
	readonly billingAccountId: string;
	readonly publicClient: PublicClient;
	readonly walletClient: WalletClient;
	readonly funderAddress: `0x${string}`;
	readonly account: Account;
	readonly mode: "dry_run" | "live";
	readonly allowPmV2: boolean;
	/** Official gasless Deposit Wallet merge executor; omitted for legacy EOA. */
	readonly mergePosition?: (
		input: MergeDispatchInput,
	) => Promise<`0x${string}`>;
	/** CLOB / Gamma / `poly_market_outcomes` resolution check for `pm_v2` (never `NegRiskModule.getResult`). */
	readonly isMarketResolved: (
		conditionId: `0x${string}`,
		protocol: PolymarketProtocol,
	) => Promise<boolean | null>;
	/** Freshness guard — defaults to failing closed when omitted. */
	readonly hasFreshAccountSync?: (
		conditionId: `0x${string}`,
	) => Promise<boolean>;
	/** Pending-fill race guard — defaults to failing closed when omitted. */
	readonly hasOpenPendingFills?: (
		conditionId: `0x${string}`,
	) => Promise<boolean>;
	/** Optional EOA gas cost estimator in USD; Deposit Wallet passes `0`. */
	readonly estimateGasUsd?: (job: MergeJob) => Promise<number | null>;
	readonly logger: LoggerLike;
	readonly finalityBlocks: bigint;
	readonly tickIntervalMs: number;
	readonly reaperIntervalMs?: number;
	readonly reaperBurstMs?: number;
	readonly idleClaimBackoffMs?: number;
}

function assertJobMatchesWorkerFunder(
	job: MergeJob,
	workerFunder: `0x${string}`,
): void {
	if (job.funderAddress.toLowerCase() !== workerFunder.toLowerCase()) {
		throw new Error(
			`merge-worker funder mismatch: job.funderAddress=${job.funderAddress} workerFunder=${workerFunder}`,
		);
	}
}

function hasErc1155OutgoingMatch(
	logs: TransactionReceipt["logs"],
	contractAddress: `0x${string}`,
	funderLower: string,
	allowedToLower: readonly string[],
	yesId: bigint,
	noId: bigint,
): boolean {
	const expectedContract = contractAddress.toLowerCase();
	let sawYes = false;
	let sawNo = false;
	for (const log of logs) {
		if (log.address.toLowerCase() !== expectedContract) continue;
		const topic0 = log.topics[0]?.toLowerCase();
		if (topic0 !== TRANSFER_SINGLE_TOPIC && topic0 !== TRANSFER_BATCH_TOPIC) {
			continue;
		}
		try {
			const decoded = decodeEventLog({
				abi: erc1155TransferEventsAbi,
				data: log.data,
				topics: log.topics,
			});
			if (decoded.args.from.toLowerCase() !== funderLower) continue;
			if (!allowedToLower.includes(decoded.args.to.toLowerCase())) continue;
			if (decoded.eventName === "TransferSingle") {
				if (decoded.args.value > 0n) {
					if (decoded.args.id === yesId) sawYes = true;
					if (decoded.args.id === noId) sawNo = true;
				}
			} else {
				const { ids, values } = decoded.args;
				for (let i = 0; i < Math.min(ids.length, values.length); i++) {
					if ((values[i] ?? 0n) <= 0n) continue;
					if (ids[i] === yesId) sawYes = true;
					if (ids[i] === noId) sawNo = true;
				}
			}
		} catch {
			// Skip unrelated or malformed log shapes.
		}
	}
	return sawYes && sawNo;
}

/**
 * Strictly verify that a receipt actually burned THIS `(funder, conditionId)`
 * merge pair on the expected ledger contract (wia-e5c76103 blocker #2).
 */
export function observeReceiptBurn(
	receipt: TransactionReceipt,
	job: Pick<
		MergeJob,
		| "protocol"
		| "flavor"
		| "funderAddress"
		| "conditionId"
		| "yesPositionId"
		| "noPositionId"
	>,
): boolean {
	const funderLower = job.funderAddress.toLowerCase();
	const conditionLower = job.conditionId.toLowerCase();
	let yesId: bigint;
	let noId: bigint;
	try {
		yesId = BigInt(job.yesPositionId);
		noId = BigInt(job.noPositionId);
	} catch {
		return false;
	}

	if (job.protocol === "pm_v2") {
		return hasErc1155OutgoingMatch(
			receipt.logs,
			POLYGON_POLYMARKET_POSITION_MANAGER,
			funderLower,
			[zeroAddress.toLowerCase()],
			yesId,
			noId,
		);
	}

	const ctfLower = POLYGON_CONDITIONAL_TOKENS.toLowerCase();
	const negRiskLower = POLYGON_NEG_RISK_ADAPTER.toLowerCase();
	let matchedPositionsMerge = false;
	let matchedAdapterStakeholder = false;
	for (const log of receipt.logs) {
		if (log.address.toLowerCase() !== ctfLower) continue;
		if (log.topics[0]?.toLowerCase() !== POSITIONS_MERGE_TOPIC) continue;
		if (log.topics[3]?.toLowerCase() !== conditionLower) continue;
		try {
			const decoded = decodeEventLog({
				abi: polymarketCtfEventsAbi,
				eventName: "PositionsMerge",
				data: log.data,
				topics: log.topics,
			});
			if (decoded.args.conditionId.toLowerCase() !== conditionLower) continue;
			if (decoded.args.amount <= 0n) continue;
			const stakeholder = decoded.args.stakeholder.toLowerCase();
			if (stakeholder === funderLower) {
				matchedPositionsMerge = true;
			} else if (
				job.flavor === "ctf-neg-risk" &&
				stakeholder === negRiskLower
			) {
				matchedAdapterStakeholder = true;
			}
		} catch {
			// Skip malformed log shapes.
		}
	}

	if (matchedPositionsMerge) return true;
	if (matchedAdapterStakeholder) {
		return hasErc1155OutgoingMatch(
			receipt.logs,
			POLYGON_CONDITIONAL_TOKENS,
			funderLower,
			[zeroAddress.toLowerCase(), negRiskLower],
			yesId,
			noId,
		);
	}
	return false;
}

export class MergeWorker {
	private timer: ReturnType<typeof setInterval> | null = null;
	private running = false;
	private ticking = false;
	private lastReaperAtMs = 0;
	private reaperBurstUntilMs = 0;
	private idleUntilMs = 0;
	private wakes = 0;

	constructor(private readonly deps: MergeWorkerDeps) {}

	start(): void {
		if (this.running) return;
		this.running = true;
		this.timer = setInterval(() => {
			void this.tick();
		}, this.deps.tickIntervalMs);
		this.timer.unref?.();
	}

	stop(): void {
		this.running = false;
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	wake(): void {
		this.wakes += 1;
		this.idleUntilMs = 0;
	}

	async tick(): Promise<void> {
		if (this.ticking) return;
		this.ticking = true;
		try {
			await this.runTick();
		} finally {
			this.ticking = false;
		}
	}

	private async runTick(): Promise<void> {
		if (Date.now() >= this.idleUntilMs) {
			try {
				const submitted = await this.drainOnePending();
				if (submitted) this.startReaperBurst();
			} catch (err) {
				this.deps.logger.error(
					{
						event: "poly.ctf.merge.worker_drain_error",
						worker_funder: this.deps.funderAddress.toLowerCase(),
						err: err instanceof Error ? err.message : String(err),
					},
					"merge-worker drain loop error",
				);
			}
		}
		if (this.shouldRunReaper()) {
			try {
				await this.reapStale();
			} catch (err) {
				this.deps.logger.error(
					{
						event: "poly.ctf.merge.worker_reap_error",
						worker_funder: this.deps.funderAddress.toLowerCase(),
						err: err instanceof Error ? err.message : String(err),
					},
					"merge-worker reaper loop error",
				);
			}
		}
	}

	private startReaperBurst(): void {
		this.reaperBurstUntilMs =
			Date.now() + (this.deps.reaperBurstMs ?? DEFAULT_REAPER_BURST_MS);
	}

	private shouldRunReaper(): boolean {
		const now = Date.now();
		if (now < this.reaperBurstUntilMs) {
			this.lastReaperAtMs = now;
			return true;
		}
		const interval = this.deps.reaperIntervalMs ?? this.deps.tickIntervalMs;
		if (now - this.lastReaperAtMs < interval) return false;
		this.lastReaperAtMs = now;
		return true;
	}

	private async readLedgerBalances(
		protocol: PolymarketProtocol,
		yesPositionId: string,
		noPositionId: string,
	): Promise<{ yes: bigint | null; no: bigint | null }> {
		const ledger = POLYMARKET_PROTOCOLS[protocol].ledger;
		try {
			const [yes, no] = await Promise.all([
				this.deps.publicClient.readContract({
					address: ledger,
					abi: polymarketCtfMergeAbi,
					functionName: "balanceOf",
					args: [this.deps.funderAddress, BigInt(yesPositionId)],
				}) as Promise<bigint>,
				this.deps.publicClient.readContract({
					address: ledger,
					abi: polymarketCtfMergeAbi,
					functionName: "balanceOf",
					args: [this.deps.funderAddress, BigInt(noPositionId)],
				}) as Promise<bigint>,
			]);
			return { yes, no };
		} catch {
			return { yes: null, no: null };
		}
	}

	private async readIsResolved(job: MergeJob): Promise<boolean | null> {
		if (job.protocol === "pm_v2") {
			// V2_OUTCOME_FROM_CLOB: never call CTF payoutDenominator or NegRiskModule.getResult.
			try {
				return await this.deps.isMarketResolved(job.conditionId, "pm_v2");
			} catch {
				return null;
			}
		}
		try {
			const denominator = (await this.deps.publicClient.readContract({
				address: POLYGON_CONDITIONAL_TOKENS,
				abi: polymarketCtfMergeAbi,
				functionName: "payoutDenominator",
				args: [job.conditionId],
			})) as bigint;
			return denominator > 0n;
		} catch {
			return null;
		}
	}

	private async readRouterApproved(
		protocol: PolymarketProtocol,
	): Promise<boolean | null> {
		if (protocol !== "pm_v2") return null;
		try {
			return (await this.deps.publicClient.readContract({
				address: POLYGON_POLYMARKET_POSITION_MANAGER,
				abi: polymarketCtfMergeAbi,
				functionName: "isApprovedForAll",
				args: [this.deps.funderAddress, POLYGON_POLYMARKET_ROUTER],
			})) as boolean;
		} catch {
			return null;
		}
	}

	private async evaluateJob(job: MergeJob): Promise<MergeDecision> {
		const [
			balances,
			isResolved,
			routerApproved,
			hasFreshSync,
			hasPending,
			gas,
		] = await Promise.all([
			this.readLedgerBalances(
				job.protocol,
				job.yesPositionId,
				job.noPositionId,
			),
			this.readIsResolved(job),
			this.readRouterApproved(job.protocol),
			this.deps.hasFreshAccountSync
				? this.deps.hasFreshAccountSync(job.conditionId)
				: Promise.resolve(false),
			this.deps.hasOpenPendingFills
				? this.deps.hasOpenPendingFills(job.conditionId)
				: Promise.resolve(true),
			this.deps.mergePosition
				? Promise.resolve(0)
				: this.deps.estimateGasUsd
					? this.deps.estimateGasUsd(job)
					: Promise.resolve(null),
		]);

		return decideMerge({
			protocol: job.protocol,
			negativeRisk: job.flavor === "ctf-neg-risk",
			conditionId: job.conditionId,
			yesBalance: balances.yes,
			noBalance: balances.no,
			isResolved,
			routerApproved,
			allowPmV2: this.deps.allowPmV2,
			estimatedGasUsd: gas,
			hasFreshAccountSync: hasFreshSync,
			openPendingFillsOnCondition: hasPending,
		});
	}

	private async drainOnePending(): Promise<boolean> {
		const wakesBefore = this.wakes;
		const workerFunder = this.deps.funderAddress.toLowerCase() as `0x${string}`;
		const job = await this.deps.mergeJobs.claimNextPending(workerFunder);
		if (job === null) {
			if (this.wakes === wakesBefore) {
				this.idleUntilMs =
					Date.now() +
					(this.deps.idleClaimBackoffMs ?? DEFAULT_IDLE_BACKOFF_MS);
			}
			return false;
		}

		assertJobMatchesWorkerFunder(job, workerFunder);

		const yesLedger = ledgerFromPositionId(job.yesPositionId);
		const noLedger = ledgerFromPositionId(job.noPositionId);
		if (yesLedger !== job.protocol || noLedger !== job.protocol) {
			await this.deps.mergeJobs.markAbandoned({
				jobId: job.id,
				errorClass: "malformed",
				error: `position_ledger_mismatch: protocol=${job.protocol} yes=${yesLedger} no=${noLedger}`,
			});
			this.deps.logger.error(
				{
					event: "poly.ctf.merge.abandoned_malformed",
					job_id: job.id,
					condition_id: job.conditionId,
					funder: job.funderAddress,
					worker_funder: workerFunder,
					protocol: job.protocol,
					yes_ledger: yesLedger,
					no_ledger: noLedger,
				},
				"merge-worker: position id layout disagrees with job protocol",
			);
			return false;
		}

		const decision = await this.evaluateJob(job);
		const isDryRun = this.deps.mode === "dry_run" || job.dryRun;

		if (isDryRun) {
			const summary =
				decision.kind === "merge"
					? `dry_run:merge:${decision.flavor}:${decision.amountAtomic.toString()}`
					: `dry_run:${decision.kind}:${decision.reason}`;
			await this.deps.mergeJobs.markSkipped({
				jobId: job.id,
				reason: summary,
			});
			this.deps.logger.info(
				{
					event: "poly.ctf.merge.dry_run_evaluated",
					job_id: job.id,
					condition_id: job.conditionId,
					funder: job.funderAddress,
					worker_funder: workerFunder,
					protocol: job.protocol,
					decision_kind: decision.kind,
					decision_detail:
						decision.kind === "merge" ? decision.flavor : decision.reason,
					amount_atomic:
						decision.kind === "merge" ? decision.amountAtomic.toString() : null,
				},
				"merge-worker: dry-run evaluation recorded (no tx sent)",
			);
			return false;
		}

		if (decision.kind === "malformed") {
			await this.deps.mergeJobs.markAbandoned({
				jobId: job.id,
				errorClass: "malformed",
				error: decision.reason,
			});
			this.deps.logger.error(
				{
					event: "poly.ctf.merge.abandoned_malformed",
					job_id: job.id,
					condition_id: job.conditionId,
					funder: job.funderAddress,
					worker_funder: workerFunder,
					reason: decision.reason,
				},
				"merge-worker: malformed merge decision; abandoned",
			);
			return false;
		}

		if (decision.kind === "skip") {
			await this.deps.mergeJobs.markSkipped({
				jobId: job.id,
				reason: decision.reason,
			});
			this.deps.logger.info(
				{
					event: "poly.ctf.merge.skipped",
					job_id: job.id,
					condition_id: job.conditionId,
					funder: job.funderAddress,
					worker_funder: workerFunder,
					protocol: job.protocol,
					reason: decision.reason,
				},
				"merge-worker: skipped merge",
			);
			return false;
		}

		let txHash: `0x${string}`;
		try {
			if (this.deps.mergePosition) {
				txHash = await this.deps.mergePosition({
					protocol: decision.protocol,
					flavor: decision.flavor,
					conditionId: job.conditionId,
					collateralToken: job.collateralToken,
					amountAtomic: decision.amountAtomic,
					expectedFunderAddress: this.deps.funderAddress,
				});
			} else if (decision.flavor === "pm-v2-router") {
				const bytes31Cid = job.conditionId.slice(0, 64) as `0x${string}`;
				txHash = await this.deps.walletClient.writeContract({
					address: POLYGON_POLYMARKET_ROUTER,
					abi: polymarketRouterMergeAbi,
					functionName: "merge",
					args: [bytes31Cid, decision.amountAtomic],
					chain: polygon,
					account: this.deps.account,
				});
			} else if (decision.flavor === "ctf-neg-risk") {
				txHash = await this.deps.walletClient.writeContract({
					address: POLYGON_NEG_RISK_ADAPTER,
					abi: polymarketNegRiskAdapterAbi,
					functionName: "mergePositions",
					args: [job.conditionId, decision.amountAtomic],
					chain: polygon,
					account: this.deps.account,
				});
			} else {
				txHash = await this.deps.walletClient.writeContract({
					address: POLYGON_CONDITIONAL_TOKENS,
					abi: polymarketCtfMergeAbi,
					functionName: "mergePositions",
					args: [
						job.collateralToken,
						decision.parentCollectionId,
						job.conditionId,
						[...decision.partition],
						decision.amountAtomic,
					],
					chain: polygon,
					account: this.deps.account,
				});
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			const next = mergeTransition(job, {
				kind: "transient_failure",
				error: msg,
			});
			if (next.ok && next.transition.nextStatus === "abandoned") {
				await this.deps.mergeJobs.markAbandoned({
					jobId: job.id,
					errorClass: "transient_exhausted",
					error: msg,
					incrementAttemptCount: true,
				});
			} else {
				await this.deps.mergeJobs.markTransientFailure({
					jobId: job.id,
					error: msg,
				});
			}
			this.deps.logger.warn(
				{
					event: "poly.ctf.merge.tx_failed_transient",
					job_id: job.id,
					condition_id: job.conditionId,
					funder: job.funderAddress,
					worker_funder: workerFunder,
					flavor: decision.flavor,
					attempt: job.attemptCount + 1,
					max_attempts: MERGE_MAX_TRANSIENT_ATTEMPTS,
					err: msg,
				},
				"merge-worker: tx submission failed",
			);
			return false;
		}

		const receipt = await this.waitForSubmittedReceipt(txHash);
		const burnObserved =
			receipt !== null
				? observeReceiptBurn(receipt, {
						protocol: decision.protocol,
						flavor: decision.flavor,
						funderAddress: job.funderAddress,
						conditionId: job.conditionId,
						yesPositionId: job.yesPositionId,
						noPositionId: job.noPositionId,
					})
				: false;
		await this.deps.mergeJobs.markSubmitted({
			jobId: job.id,
			txHash,
			submittedAtBlock: receipt?.blockNumber ?? null,
			receiptBurnObserved: burnObserved,
			mergeAmountAtomic: decision.amountAtomic.toString(),
			expectedUsdcAtomic: decision.expectedUsdcAtomic.toString(),
		});
		this.deps.logger.info(
			{
				event: "poly.ctf.merge.tx_submitted",
				job_id: job.id,
				condition_id: job.conditionId,
				funder: job.funderAddress,
				worker_funder: workerFunder,
				protocol: decision.protocol,
				flavor: decision.flavor,
				amount_atomic: decision.amountAtomic.toString(),
				tx_hash: txHash,
				block: receipt?.blockNumber.toString() ?? null,
				burn_observed: burnObserved,
			},
			"merge-worker: tx submitted",
		);
		return true;
	}

	private async waitForSubmittedReceipt(
		txHash: `0x${string}`,
	): Promise<TransactionReceipt | null> {
		try {
			return await this.deps.publicClient.waitForTransactionReceipt({
				hash: txHash,
				pollingInterval: RECEIPT_POLL_INTERVAL_MS,
			});
		} catch {
			try {
				return await this.deps.publicClient.getTransactionReceipt({
					hash: txHash,
				});
			} catch {
				return null;
			}
		}
	}

	private async reapStale(): Promise<void> {
		const workerFunder = this.deps.funderAddress.toLowerCase() as `0x${string}`;
		const headBlock = await this.deps.publicClient.getBlockNumber();
		const candidates = await this.deps.mergeJobs.claimReaperCandidates(
			workerFunder,
			headBlock,
			this.deps.finalityBlocks,
		);
		if (candidates.length === 0) return;

		for (const job of candidates) {
			// REAPER_IS_FUNDER_SCOPED: hard-assert before touching chain or DB.
			assertJobMatchesWorkerFunder(job, workerFunder);
			const txHash = job.txHashes.at(-1);
			let receipt: TransactionReceipt | null = null;
			if (txHash) {
				try {
					receipt = await this.deps.publicClient.getTransactionReceipt({
						hash: txHash,
					});
				} catch {
					receipt = null;
				}
			}

			// Recover `submittedAtBlock: null` rows without wedging or confirming pre-finality (wia-e5c76103 blocker #1).
			if (job.submittedAtBlock === null) {
				if (receipt === null) {
					const submittedAtMs = job.submittedAt?.getTime() ?? null;
					const ageMs = submittedAtMs === null ? 0 : Date.now() - submittedAtMs;
					if (ageMs >= STALE_NULL_RECEIPT_TIMEOUT_MS) {
						await this.deps.mergeJobs.markAbandoned({
							jobId: job.id,
							errorClass: "transient_exhausted",
							error: "merge receipt unavailable past 30m finality timeout",
						});
						this.deps.logger.error(
							{
								event: "poly.ctf.merge.reaper_abandoned",
								job_id: job.id,
								condition_id: job.conditionId,
								funder: job.funderAddress,
								worker_funder: workerFunder,
								protocol: job.protocol,
								flavor: job.flavor,
								tx_hash: txHash ?? null,
								reason: "receipt_unavailable_timeout",
							},
							"merge-worker: abandoned submitted job after null receipt timeout",
						);
					} else {
						this.deps.logger.warn(
							{
								event: "poly.ctf.merge.reaper_receipt_pending",
								job_id: job.id,
								condition_id: job.conditionId,
								funder: job.funderAddress,
								worker_funder: workerFunder,
								tx_hash: txHash ?? null,
							},
							"merge-worker: receipt unavailable for submittedAtBlock=null job; deferring",
						);
					}
					continue;
				}

				const backfilledBurn = observeReceiptBurn(receipt, job);
				await this.deps.mergeJobs.backfillSubmittedAtBlock({
					jobId: job.id,
					submittedAtBlock: receipt.blockNumber,
					receiptBurnObserved: backfilledBurn,
				});
				if (headBlock - receipt.blockNumber < this.deps.finalityBlocks) {
					this.deps.logger.info(
						{
							event: "poly.ctf.merge.reaper_backfilled_deferred",
							job_id: job.id,
							condition_id: job.conditionId,
							funder: job.funderAddress,
							worker_funder: workerFunder,
							tx_hash: txHash ?? null,
							submitted_at_block: receipt.blockNumber.toString(),
						},
						"merge-worker: backfilled submittedAtBlock; waiting for finality depth",
					);
					continue;
				}
			}

			const confirmedObserved =
				receipt !== null &&
				receipt.status === "success" &&
				observeReceiptBurn(receipt, job);
			const txSucceeded =
				receipt === null ? null : receipt.status === "success";

			let remainingMatched = 0n;
			if (!confirmedObserved && txSucceeded !== false) {
				const balances = await this.readLedgerBalances(
					job.protocol,
					job.yesPositionId,
					job.noPositionId,
				);
				if (balances.yes === null || balances.no === null) {
					this.deps.logger.warn(
						{
							event: "poly.ctf.merge.reaper_balance_read_failed",
							job_id: job.id,
							condition_id: job.conditionId,
							funder: job.funderAddress,
							worker_funder: workerFunder,
						},
						"merge-worker: ledger balance read failed; deferring reaper",
					);
					continue;
				}
				remainingMatched =
					balances.yes < balances.no ? balances.yes : balances.no;
			}

			const result = mergeTransition(job, {
				kind: "reaper_chain_evidence",
				confirmedObserved,
				txSucceeded,
				remainingMatched,
			});
			if (!result.ok) continue;

			if (result.transition.nextStatus === "confirmed") {
				await this.deps.mergeJobs.markConfirmed({
					jobId: job.id,
					lastError: result.transition.lastError ?? null,
				});
				this.deps.logger.info(
					{
						event: "poly.ctf.merge.job_confirmed",
						job_id: job.id,
						condition_id: job.conditionId,
						funder: job.funderAddress,
						worker_funder: workerFunder,
						protocol: job.protocol,
						flavor: job.flavor,
						tx_hash: txHash ?? null,
						amount_atomic: job.mergeAmountAtomic,
					},
					"merge-worker: job confirmed at finality",
				);
			} else if (result.transition.nextStatus === "abandoned") {
				await this.deps.mergeJobs.markAbandoned({
					jobId: job.id,
					errorClass: result.transition.errorClass ?? "malformed",
					error: result.transition.lastError ?? "merge finality failed",
				});
				this.deps.logger.error(
					{
						event: "poly.ctf.merge.reaper_abandoned",
						job_id: job.id,
						condition_id: job.conditionId,
						funder: job.funderAddress,
						worker_funder: workerFunder,
						protocol: job.protocol,
						flavor: job.flavor,
						tx_hash: txHash ?? null,
						remaining_matched: remainingMatched.toString(),
						reason: result.transition.lastError ?? null,
					},
					"merge-worker: reaper abandoned merge at finality",
				);
			}
		}
	}
}
