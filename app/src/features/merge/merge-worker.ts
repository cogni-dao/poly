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
 *   - PM_V2_TWO_HOP_BURN: `observeReceiptBurn` verifies `Router.merge`
 *     two-hop burns (`funder -> module -> 0x0` on `PositionManager` with
 *     `operator` checks), module `PositionsMerged` (`0xf233f7be`), router
 *     `RouterPositionsMerged` (`0x8eb905ea`), and `pUSD` mint `Transfer` at
 *     exact `expectedAmount` (bug.5359).
 *   - NEG_RISK_ADAPTER_TWO_HOP_BURN: verified against `NegRiskAdapter.sol` and
 *     Polygon mainnet block 99930716 (`0xb6e85dfde86795ae8d459e2981eddce409842d423b34f4ebc353ca7b22eaf3bb`,
 *     task.1791071433): `NegRiskAdapter.mergePositions` requires
 *     `ConditionalTokens.isApprovedForAll(funder, NegRiskAdapter)` and emits
 *     (1) CTF `funder -> NegRiskAdapter`, (2) CTF `NegRiskAdapter -> 0x0`,
 *     (3) CTF `PositionsMerge` (`0x6f13ca62`) with `stakeholder = NegRiskAdapter`
 *     and `collateralToken = wcol` (`0x3A3BD7bb...02E2`), (4) adapter
 *     `PositionsMerge` (`0xba33ac50`) with `stakeholder = funder`, and
 *     (5) `USDC.e` `Transfer` (`wcol -> funder`) at exact `expectedAmount`.
 *   - MERGE_COLLATERAL_FAIL_CLOSED: `ctf` requires `USDC.e`, `pm_v2` requires
 *     `pUSD` on both Deposit Wallet and EOA dispatch paths before signing.
 * Side-effects: IO (Polygon RPC reads/writes, Postgres job updates).
 * Links: work/items/task.1791071364, https://poly.cognidao.org/knowledge/poly-protocol-v2-adoption
 * @public
 */

import {
	ledgerFromPositionId,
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

const pmV2MergeEventsAbi = parseAbi([
	"event RouterPositionsMerged(address indexed initiator, bytes31 indexed conditionId, uint256 amount)",
	"event PositionsMerged(address indexed initiator, bytes31 indexed conditionId, address indexed recipient, uint256 amount)",
	"event Transfer(address indexed from, address indexed to, uint256 value)",
]);

const CONDITION_ID_HEX = /^0x[0-9a-f]{64}$/;
const BYTES31_RIGHT_PADDED_HEX = /^0x[0-9a-f]{62}00$/;

const PM_V2_MODULES_BY_ID: ReadonlyMap<bigint, `0x${string}`> = new Map([
	[1n, POLYGON_POLYMARKET_BINARY_MODULE.toLowerCase() as `0x${string}`],
	[2n, POLYGON_POLYMARKET_NEG_RISK_MODULE.toLowerCase() as `0x${string}`],
	[3n, POLYGON_POLYMARKET_COMBINATORIAL_MODULE.toLowerCase() as `0x${string}`],
]);

// keccak256(PositionsMerge(address,address,bytes32,bytes32,uint256[],uint256))
const POSITIONS_MERGE_TOPIC = keccak256(
	toBytes("PositionsMerge(address,address,bytes32,bytes32,uint256[],uint256)"),
);
// keccak256(PositionsMerge(address,bytes32,uint256)) -> 0xba33ac50...
const NEG_RISK_POSITIONS_MERGE_TOPIC = keccak256(
	toBytes("PositionsMerge(address,bytes32,uint256)"),
);
// keccak256(TransferSingle(address,address,address,uint256,uint256))
const TRANSFER_SINGLE_TOPIC = keccak256(
	toBytes("TransferSingle(address,address,address,uint256,uint256)"),
);
// keccak256(TransferBatch(address,address,address,uint256[],uint256[]))
const TRANSFER_BATCH_TOPIC = keccak256(
	toBytes("TransferBatch(address,address,address,uint256[],uint256[])"),
);
// keccak256(RouterPositionsMerged(address,bytes31,uint256)) -> 0x8eb905ea...
const ROUTER_POSITIONS_MERGED_TOPIC = keccak256(
	toBytes("RouterPositionsMerged(address,bytes31,uint256)"),
);
// keccak256(PositionsMerged(address,bytes31,address,uint256)) -> 0xf233f7be...
const POSITIONS_MERGED_TOPIC = keccak256(
	toBytes("PositionsMerged(address,bytes31,address,uint256)"),
);
// keccak256(Transfer(address,address,uint256)) -> 0xddf252ad...
const ERC20_TRANSFER_TOPIC = keccak256(
	toBytes("Transfer(address,address,uint256)"),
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

export type MergePipelineMode = "off" | "dry_run" | "live";

export interface AccountMergePolicy {
	readonly mergeMode: MergePipelineMode;
	readonly allowPmV2: boolean;
	readonly minMergeShares: number;
	/** Optional policy row `updated_at` epoch ms; resets skip cooldown immediately on policy edit. */
	readonly updatedAtMs?: number;
}

export interface MergeWorkerDeps {
	readonly mergeJobs: MergeJobsPort;
	readonly billingAccountId: string;
	readonly publicClient: PublicClient;
	readonly walletClient: WalletClient;
	readonly funderAddress: `0x${string}`;
	readonly account: Account;
	/** Static fallback mode used when `getAccountPolicy` is omitted. */
	readonly mode?: "dry_run" | "live";
	/** Static fallback pm_v2 gate used when `getAccountPolicy` is omitted. */
	readonly allowPmV2?: boolean;
	/** Dynamic per-account settlement policy read before claiming any job. */
	readonly getAccountPolicy?: () => Promise<AccountMergePolicy>;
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
	matchOptions?: {
		readonly operatorLower?: string;
		readonly exactAmount?: bigint;
	},
): boolean {
	const expectedContract = contractAddress.toLowerCase();
	const expectedOperator = matchOptions?.operatorLower;
	const exactAmount = matchOptions?.exactAmount;
	let sawYes = false;
	let sawNo = false;
	for (const log of logs) {
		if (log.removed) continue;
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
			if (
				expectedOperator !== undefined &&
				decoded.args.operator.toLowerCase() !== expectedOperator
			) {
				continue;
			}
			if (decoded.args.from.toLowerCase() !== funderLower) continue;
			if (!allowedToLower.includes(decoded.args.to.toLowerCase())) continue;
			if (decoded.eventName === "TransferSingle") {
				const matchesValue =
					exactAmount !== undefined
						? decoded.args.value === exactAmount
						: decoded.args.value > 0n;
				if (matchesValue) {
					if (decoded.args.id === yesId) sawYes = true;
					if (decoded.args.id === noId) sawNo = true;
				}
			} else {
				const { ids, values } = decoded.args;
				if (ids.length !== values.length) continue;
				for (let i = 0; i < ids.length; i++) {
					const val = values[i] ?? 0n;
					const matchesValue =
						exactAmount !== undefined ? val === exactAmount : val > 0n;
					if (!matchesValue) continue;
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
 * Verify all 5 on-chain proofs of a `pm_v2` `Router.merge(bytes31,uint256)`
 * receipt (bug.5359; `Polymarket/polymarket-v2-external` `Router.sol`,
 * `BaseModule.sol`, `CombinatorialModule.sol`, `PositionManager.sol`,
 * `Ids.sol:computePositionId`).
 */
function observePmV2MergeBurn(
	logs: TransactionReceipt["logs"],
	params: {
		readonly funderLower: string;
		readonly conditionLower: string;
		readonly yesId: bigint;
		readonly noId: bigint;
		readonly expectedAmount: bigint;
	},
): boolean {
	const { funderLower, conditionLower, yesId, noId, expectedAmount } = params;
	if (expectedAmount <= 0n) return false;
	if (!BYTES31_RIGHT_PADDED_HEX.test(conditionLower)) return false;
	if (yesId === noId) return false;

	const cidBigInt = BigInt(conditionLower);
	const moduleLower = PM_V2_MODULES_BY_ID.get(cidBigInt >> 248n);
	if (moduleLower === undefined) return false;
	const cidPrefix = cidBigInt >> 8n;
	if (yesId >> 8n !== cidPrefix || noId >> 8n !== cidPrefix) return false;

	const routerLower = POLYGON_POLYMARKET_ROUTER.toLowerCase();
	const zeroLower = zeroAddress.toLowerCase();
	const pusdLower = POLYGON_PUSD.toLowerCase();
	const expectedCid31 = conditionLower.slice(0, 64);

	// 1. Hop 1: PositionManager funder -> module (operator = Router).
	if (
		!hasErc1155OutgoingMatch(
			logs,
			POLYGON_POLYMARKET_POSITION_MANAGER,
			funderLower,
			[moduleLower],
			yesId,
			noId,
			{ operatorLower: routerLower, exactAmount: expectedAmount },
		)
	) {
		return false;
	}

	// 2. Hop 2: PositionManager module -> 0x0 (operator = module).
	if (
		!hasErc1155OutgoingMatch(
			logs,
			POLYGON_POLYMARKET_POSITION_MANAGER,
			moduleLower,
			[zeroLower],
			yesId,
			noId,
			{ operatorLower: moduleLower, exactAmount: expectedAmount },
		)
	) {
		return false;
	}

	// 3-5. Module PositionsMerged, Router RouterPositionsMerged, and pUSD mint.
	let sawModuleMerge = false;
	let sawRouterMerge = false;
	let sawPusdMint = false;
	for (const log of logs) {
		if (log.removed) continue;
		const addr = log.address.toLowerCase();
		const topic0 = log.topics[0]?.toLowerCase();
		if (addr === moduleLower && topic0 === POSITIONS_MERGED_TOPIC) {
			try {
				const decoded = decodeEventLog({
					abi: pmV2MergeEventsAbi,
					eventName: "PositionsMerged",
					data: log.data,
					topics: log.topics,
				});
				if (
					decoded.args.initiator.toLowerCase() === routerLower &&
					decoded.args.conditionId.toLowerCase() === expectedCid31 &&
					decoded.args.recipient.toLowerCase() === funderLower &&
					decoded.args.amount === expectedAmount
				) {
					sawModuleMerge = true;
				}
			} catch {
				// Skip malformed log shapes.
			}
		} else if (
			addr === routerLower &&
			topic0 === ROUTER_POSITIONS_MERGED_TOPIC
		) {
			try {
				const decoded = decodeEventLog({
					abi: pmV2MergeEventsAbi,
					eventName: "RouterPositionsMerged",
					data: log.data,
					topics: log.topics,
				});
				if (
					decoded.args.initiator.toLowerCase() === funderLower &&
					decoded.args.conditionId.toLowerCase() === expectedCid31 &&
					decoded.args.amount === expectedAmount
				) {
					sawRouterMerge = true;
				}
			} catch {
				// Skip malformed log shapes.
			}
		} else if (addr === pusdLower && topic0 === ERC20_TRANSFER_TOPIC) {
			try {
				const decoded = decodeEventLog({
					abi: pmV2MergeEventsAbi,
					eventName: "Transfer",
					data: log.data,
					topics: log.topics,
				});
				if (
					decoded.args.from.toLowerCase() === zeroLower &&
					decoded.args.to.toLowerCase() === funderLower &&
					decoded.args.value === expectedAmount
				) {
					sawPusdMint = true;
				}
			} catch {
				// Skip malformed log shapes.
			}
		}
	}

	return sawModuleMerge && sawRouterMerge && sawPusdMint;
}

function isBinaryPartition(partition: readonly bigint[]): boolean {
	return partition.length === 2 && partition[0] === 1n && partition[1] === 2n;
}

/**
 * Verify all 5 on-chain proofs of a `ctf-neg-risk`
 * `NegRiskAdapter.mergePositions` receipt (task.1791071433; `NegRiskAdapter.sol`,
 * Polygon mainnet block 99930716).
 */
function observeCtfNegRiskMergeBurn(
	logs: TransactionReceipt["logs"],
	params: {
		readonly funderLower: string;
		readonly conditionLower: string;
		readonly yesId: bigint;
		readonly noId: bigint;
		readonly expectedAmount: bigint;
	},
): boolean {
	const { funderLower, conditionLower, yesId, noId, expectedAmount } = params;
	if (expectedAmount <= 0n) return false;
	if (!CONDITION_ID_HEX.test(conditionLower)) return false;
	if (yesId === noId) return false;

	const ctfLower = POLYGON_CONDITIONAL_TOKENS.toLowerCase();
	const negRiskLower = POLYGON_NEG_RISK_ADAPTER.toLowerCase();
	const wcolLower = POLYGON_NEG_RISK_WRAPPED_COLLATERAL.toLowerCase();
	const usdcLower = POLYGON_USDC_E.toLowerCase();
	const zeroLower = zeroAddress.toLowerCase();
	const zeroParent = PARENT_COLLECTION_ID_ZERO.toLowerCase();

	// 1. Hop 1: ConditionalTokens funder -> NegRiskAdapter (operator = NegRiskAdapter).
	if (
		!hasErc1155OutgoingMatch(
			logs,
			POLYGON_CONDITIONAL_TOKENS,
			funderLower,
			[negRiskLower],
			yesId,
			noId,
			{ operatorLower: negRiskLower, exactAmount: expectedAmount },
		)
	) {
		return false;
	}

	// 2. Hop 2: ConditionalTokens NegRiskAdapter -> 0x0 (operator = NegRiskAdapter).
	if (
		!hasErc1155OutgoingMatch(
			logs,
			POLYGON_CONDITIONAL_TOKENS,
			negRiskLower,
			[zeroLower],
			yesId,
			noId,
			{ operatorLower: negRiskLower, exactAmount: expectedAmount },
		)
	) {
		return false;
	}

	// 3-5. CTF PositionsMerge (stakeholder=NegRiskAdapter, collateral=wcol),
	//      NegRiskAdapter.PositionsMerge (stakeholder=funder), and USDC.e unwrap Transfer.
	let sawCtfMerge = false;
	let sawAdapterMerge = false;
	let sawUsdcUnwrap = false;
	for (const log of logs) {
		if (log.removed) continue;
		const addr = log.address.toLowerCase();
		const topic0 = log.topics[0]?.toLowerCase();
		if (addr === ctfLower && topic0 === POSITIONS_MERGE_TOPIC) {
			if (log.topics[3]?.toLowerCase() !== conditionLower) continue;
			try {
				const decoded = decodeEventLog({
					abi: polymarketCtfEventsAbi,
					eventName: "PositionsMerge",
					data: log.data,
					topics: log.topics,
				});
				if (
					decoded.args.stakeholder.toLowerCase() === negRiskLower &&
					decoded.args.collateralToken.toLowerCase() === wcolLower &&
					decoded.args.parentCollectionId.toLowerCase() === zeroParent &&
					decoded.args.conditionId.toLowerCase() === conditionLower &&
					isBinaryPartition(decoded.args.partition) &&
					decoded.args.amount === expectedAmount
				) {
					sawCtfMerge = true;
				}
			} catch {
				// Skip malformed log shapes.
			}
		} else if (
			addr === negRiskLower &&
			topic0 === NEG_RISK_POSITIONS_MERGE_TOPIC
		) {
			try {
				const decoded = decodeEventLog({
					abi: polymarketNegRiskAdapterAbi,
					eventName: "PositionsMerge",
					data: log.data,
					topics: log.topics,
				});
				if (
					decoded.args.stakeholder.toLowerCase() === funderLower &&
					decoded.args.conditionId.toLowerCase() === conditionLower &&
					decoded.args.amount === expectedAmount
				) {
					sawAdapterMerge = true;
				}
			} catch {
				// Skip malformed log shapes.
			}
		} else if (addr === usdcLower && topic0 === ERC20_TRANSFER_TOPIC) {
			try {
				const decoded = decodeEventLog({
					abi: pmV2MergeEventsAbi,
					eventName: "Transfer",
					data: log.data,
					topics: log.topics,
				});
				if (
					decoded.args.from.toLowerCase() === wcolLower &&
					decoded.args.to.toLowerCase() === funderLower &&
					decoded.args.value === expectedAmount
				) {
					sawUsdcUnwrap = true;
				}
			} catch {
				// Skip malformed log shapes.
			}
		}
	}

	return sawCtfMerge && sawAdapterMerge && sawUsdcUnwrap;
}

/**
 * Verify both proofs of a `ctf-standard` `ConditionalTokens.mergePositions`
 * receipt: exact CTF `PositionsMerge` event and exact ERC-1155 burn to `0x0`.
 */
function observeCtfStandardMergeBurn(
	logs: TransactionReceipt["logs"],
	params: {
		readonly funderLower: string;
		readonly conditionLower: string;
		readonly collateralLower: string;
		readonly yesId: bigint;
		readonly noId: bigint;
		readonly expectedAmount: bigint;
	},
): boolean {
	const {
		funderLower,
		conditionLower,
		collateralLower,
		yesId,
		noId,
		expectedAmount,
	} = params;
	if (expectedAmount <= 0n) return false;
	if (!CONDITION_ID_HEX.test(conditionLower)) return false;
	if (yesId === noId) return false;

	const ctfLower = POLYGON_CONDITIONAL_TOKENS.toLowerCase();
	const zeroLower = zeroAddress.toLowerCase();
	const zeroParent = PARENT_COLLECTION_ID_ZERO.toLowerCase();

	let sawCtfMerge = false;
	for (const log of logs) {
		if (log.removed) continue;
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
			if (
				decoded.args.stakeholder.toLowerCase() === funderLower &&
				decoded.args.collateralToken.toLowerCase() === collateralLower &&
				decoded.args.parentCollectionId.toLowerCase() === zeroParent &&
				decoded.args.conditionId.toLowerCase() === conditionLower &&
				isBinaryPartition(decoded.args.partition) &&
				decoded.args.amount === expectedAmount
			) {
				sawCtfMerge = true;
			}
		} catch {
			// Skip malformed log shapes.
		}
	}

	if (!sawCtfMerge) return false;
	return hasErc1155OutgoingMatch(
		logs,
		POLYGON_CONDITIONAL_TOKENS,
		funderLower,
		[zeroLower],
		yesId,
		noId,
		{ exactAmount: expectedAmount },
	);
}

/**
 * Strictly verify that a receipt actually burned THIS `(funder, conditionId)`
 * merge pair on the expected ledger contract (wia-e5c76103 blocker #2,
 * bug.5359, task.1791071433).
 */
export function observeReceiptBurn(
	receipt: TransactionReceipt,
	job: Pick<
		MergeJob,
		| "protocol"
		| "flavor"
		| "funderAddress"
		| "conditionId"
		| "collateralToken"
		| "yesPositionId"
		| "noPositionId"
		| "mergeAmountAtomic"
	>,
): boolean {
	const funderLower = job.funderAddress.toLowerCase();
	const conditionLower = job.conditionId.toLowerCase();
	const collateralLower = job.collateralToken.toLowerCase();
	let yesId: bigint;
	let noId: bigint;
	let expectedAmount: bigint;
	try {
		yesId = BigInt(job.yesPositionId);
		noId = BigInt(job.noPositionId);
		expectedAmount = BigInt(job.mergeAmountAtomic);
	} catch {
		return false;
	}

	if (job.protocol === "pm_v2") {
		return observePmV2MergeBurn(receipt.logs, {
			funderLower,
			conditionLower,
			yesId,
			noId,
			expectedAmount,
		});
	}
	if (job.flavor === "ctf-neg-risk") {
		return observeCtfNegRiskMergeBurn(receipt.logs, {
			funderLower,
			conditionLower,
			yesId,
			noId,
			expectedAmount,
		});
	}
	if (job.flavor === "ctf-standard") {
		return observeCtfStandardMergeBurn(receipt.logs, {
			funderLower,
			conditionLower,
			collateralLower,
			yesId,
			noId,
			expectedAmount,
		});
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

	private async readNegRiskAdapterApproved(
		job: MergeJob,
	): Promise<boolean | null> {
		if (job.protocol !== "ctf" || job.flavor !== "ctf-neg-risk") return null;
		try {
			return (await this.deps.publicClient.readContract({
				address: POLYGON_CONDITIONAL_TOKENS,
				abi: polymarketCtfMergeAbi,
				functionName: "isApprovedForAll",
				args: [this.deps.funderAddress, POLYGON_NEG_RISK_ADAPTER],
			})) as boolean;
		} catch {
			return null;
		}
	}

	private async resolvePolicy(): Promise<{
		mergeMode: MergePipelineMode;
		allowPmV2: boolean;
		minMergeSharesAtomic: bigint | undefined;
	}> {
		if (this.deps.getAccountPolicy) {
			try {
				const policy = await this.deps.getAccountPolicy();
				const shares =
					Number.isFinite(policy.minMergeShares) && policy.minMergeShares >= 1
						? Math.floor(policy.minMergeShares)
						: 5;
				return {
					mergeMode: policy.mergeMode,
					allowPmV2: Boolean(policy.allowPmV2),
					minMergeSharesAtomic: BigInt(shares) * 1_000_000n,
				};
			} catch (err) {
				this.deps.logger.warn(
					{
						event: "poly.ctf.merge.policy_read_failed",
						worker_funder: this.deps.funderAddress.toLowerCase(),
						err: err instanceof Error ? err.message : String(err),
					},
					"merge-worker: failed to read account settlement policy; failing closed to off",
				);
				return {
					mergeMode: "off",
					allowPmV2: false,
					minMergeSharesAtomic: undefined,
				};
			}
		}
		return {
			mergeMode: this.deps.mode ?? "off",
			allowPmV2: this.deps.allowPmV2 ?? false,
			minMergeSharesAtomic: undefined,
		};
	}

	private async evaluateJob(
		job: MergeJob,
		policy: {
			allowPmV2: boolean;
			minMergeSharesAtomic: bigint | undefined;
		},
	): Promise<MergeDecision> {
		const [
			balances,
			isResolved,
			routerApproved,
			negRiskAdapterApproved,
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
			this.readNegRiskAdapterApproved(job),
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
			negRiskAdapterApproved,
			allowPmV2: policy.allowPmV2,
			estimatedGasUsd: gas,
			hasFreshAccountSync: hasFreshSync,
			openPendingFillsOnCondition: hasPending,
			...(policy.minMergeSharesAtomic !== undefined
				? { minMergeShares: policy.minMergeSharesAtomic }
				: {}),
		});
	}

	private async drainOnePending(): Promise<boolean> {
		// Check dynamic settlement policy BEFORE claiming any job or touching RPC.
		const policy = await this.resolvePolicy();
		if (policy.mergeMode === "off") {
			return false;
		}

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

		const decision = await this.evaluateJob(job, policy);
		const isDryRun = policy.mergeMode === "dry_run" || job.dryRun;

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

		// MERGE_COLLATERAL_FAIL_CLOSED: validate collateral on BOTH Deposit Wallet and EOA paths before broadcast.
		const expectedCollateral =
			decision.protocol === "pm_v2" ? POLYGON_PUSD : POLYGON_USDC_E;
		if (
			job.collateralToken.toLowerCase() !== expectedCollateral.toLowerCase()
		) {
			const reason = `collateral_mismatch: protocol=${decision.protocol} expected=${expectedCollateral} got=${job.collateralToken}`;
			await this.deps.mergeJobs.markAbandoned({
				jobId: job.id,
				errorClass: "malformed",
				error: reason,
			});
			this.deps.logger.error(
				{
					event: "poly.ctf.merge.abandoned_malformed",
					job_id: job.id,
					condition_id: job.conditionId,
					funder: job.funderAddress,
					worker_funder: workerFunder,
					protocol: decision.protocol,
					expected_collateral: expectedCollateral.toLowerCase(),
					got_collateral: job.collateralToken.toLowerCase(),
					reason,
				},
				"merge-worker: job collateral disagrees with protocol; abandoned before broadcast",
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
						collateralToken: job.collateralToken,
						yesPositionId: job.yesPositionId,
						noPositionId: job.noPositionId,
						mergeAmountAtomic: decision.amountAtomic.toString(),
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
		// Zero RPC calls when this funder has no submitted rows in DB.
		if (!(await this.deps.mergeJobs.hasSubmitted(workerFunder))) return;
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
