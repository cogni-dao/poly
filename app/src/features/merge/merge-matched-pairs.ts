// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `features/merge/merge-matched-pairs`
 * Purpose: Explicit on-demand helper for gasless Deposit Wallet CTF
 *   `mergePositions` matched-pair recycling (task.1791071119 Phase A).
 *   Runs zero-RPC pre-checks (feature flag, Deposit Wallet funder presence,
 *   CTF vs Protocol V2 ledger layout), reads chain state via multicall(4),
 *   defers decision to `core/merge/merge-policy`, submits via injected
 *   `mergePositions`, and verifies ERC-1155 funder burn proof on receipt logs.
 * Scope: Single-condition on-demand library helper only. No cron/sweep loop.
 * Invariants:
 *   - SWEEP_IS_NOT_AN_ARCHITECTURE — never enumerates Data-API positions or
 *     polls on a background loop; callers invoke explicitly per condition.
 *   - DEPOSIT_WALLET_ONLY — legacy EOA (`funderAddress === null`) skips with
 *     zero RPC calls.
 *   - CTF_BINARY_UNRESOLVED_ONLY — Protocol V2 token IDs (`PositionManager` or
 *     non-CTF) skip with zero RPC calls; `outcomeSlotCount !== 2n` and
 *     `payoutDenominator !== 0n` skip before submitting any transaction.
 *   - BURN_VERIFIED_ON_CTF — receipt proof requires ERC-1155 `TransferSingle`
 *     (`from === funder && value > 0n`) or `TransferBatch` (`from === funder &&
 *     values.some(v => v > 0n)`) on `POLYGON_CONDITIONAL_TOKENS`; never
 *     requires `PositionsMerge.stakeholder === funder` because SDK merges may
 *     route through `NegRiskAdapter` / collateral adapters.
 * Side-effects: IO (Polygon RPC multicall + injected gasless relayer submit + Pino logs).
 * Links: work/items/task.1791071119
 * @public
 */

import {
	ledgerFromPositionId,
	normalizePolygonConditionId,
	POLYGON_CONDITIONAL_TOKENS,
	polymarketCtfMergeEventsAbi,
	polymarketCtfMergeReadAbi,
} from "@cogni/poly-market-provider/adapters/polymarket";
import {
	decodeEventLog,
	type PublicClient,
	type TransactionReceipt,
} from "viem";

import {
	evaluateMatchedPairMerge,
	type MatchedPairMergeSkipReason,
} from "@/core";
import { makeLogger } from "@/shared/observability/server/logger";

/** Minimal logger surface matching `features/redeem` inline Pino conventions. */
export interface MergeLoggerLike {
	info: (obj: object, msg?: string) => void;
	warn: (obj: object, msg?: string) => void;
	error: (obj: object, msg?: string) => void;
}

/** Narrow log entry shape required for receipt burn verification. */
export interface MergeReceiptLog {
	readonly address: `0x${string}`;
	readonly data: `0x${string}`;
	readonly topics: readonly `0x${string}`[];
	readonly removed?: boolean | undefined;
}

/** Receipt shape inspected after a gasless merge settles. */
export interface MergeTransactionReceipt {
	readonly logs: readonly MergeReceiptLog[];
	readonly status?: TransactionReceipt["status"] | undefined;
	readonly blockNumber?: bigint | undefined;
}

/** Arguments passed to the injected Deposit Wallet merge submitter. */
export interface MergePositionsCallInput {
	readonly conditionId: `0x${string}`;
	readonly amount: bigint;
	readonly metadata: string;
}

/** Return value expected from the injected Deposit Wallet merge submitter. */
export interface MergePositionsCallResult {
	readonly txHash: `0x${string}`;
	readonly receipt: MergeTransactionReceipt;
}

export type MergePositionsFn = (
	input: MergePositionsCallInput,
) => Promise<MergePositionsCallResult>;

/** Input for one condition-scoped matched-pair merge check/execution. */
export interface MergeMatchedPairsInput {
	readonly enabled: boolean;
	readonly funderAddress: `0x${string}` | null;
	readonly conditionId: string;
	readonly yesTokenId: string | bigint;
	readonly noTokenId: string | bigint;
	readonly minMergePairsAtomic?: bigint | undefined;
	readonly metadata?: string | undefined;
}

/** Injected RPC + Deposit Wallet merger dependencies. */
export interface MergeMatchedPairsDeps {
	readonly publicClient: Pick<PublicClient, "multicall">;
	readonly mergePositions: MergePositionsFn;
	readonly logger?: MergeLoggerLike | undefined;
}

/** Discriminated outcome returned by `mergeMatchedPairsForCondition`. */
export type MergeMatchedPairsResult =
	| {
			readonly status: "skipped";
			readonly reason: MatchedPairMergeSkipReason;
	  }
	| {
			readonly status: "merged";
			readonly txHash: `0x${string}`;
			readonly mergeAmountAtomic: bigint;
			readonly expectedPusdUsd: number;
	  }
	| {
			readonly status: "failed";
			readonly reason: "burn_not_verified";
			readonly txHash: `0x${string}`;
	  }
	| {
			readonly status: "failed";
			readonly reason: "merge_tx_failed";
			readonly error: string;
	  };

/** Opt-in runtime gate for automatic matched-pair merging (`false` by default). */
export function isAutoMergeEnabled(
	env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
	return env.POLY_AUTO_MERGE_ENABLED === "true";
}

function parseTokenIdBigInt(raw: string | bigint): bigint | null {
	try {
		const value = typeof raw === "bigint" ? raw : BigInt(raw);
		return value >= 0n ? value : null;
	} catch {
		return null;
	}
}

function readBigintResult(
	entry: { readonly status: string; readonly result?: unknown } | undefined,
): bigint | null {
	if (entry?.status !== "success") return null;
	return typeof entry.result === "bigint" ? entry.result : null;
}

function skipWithLog(
	logger: MergeLoggerLike,
	reason: MatchedPairMergeSkipReason,
	fields: {
		readonly conditionId: string;
		readonly funderAddress: `0x${string}` | null;
		readonly yesBalanceAtomic?: bigint | null | undefined;
		readonly noBalanceAtomic?: bigint | null | undefined;
		readonly payoutDenominator?: bigint | null | undefined;
		readonly outcomeSlotCount?: bigint | null | undefined;
	},
): MergeMatchedPairsResult {
	logger.info(
		{
			event: "poly.ctf.merge.skipped",
			condition_id: fields.conditionId,
			funder: fields.funderAddress,
			reason,
			...(fields.yesBalanceAtomic !== undefined
				? { yes_balance_atomic: fields.yesBalanceAtomic?.toString() ?? null }
				: {}),
			...(fields.noBalanceAtomic !== undefined
				? { no_balance_atomic: fields.noBalanceAtomic?.toString() ?? null }
				: {}),
			...(fields.payoutDenominator !== undefined
				? { payout_denominator: fields.payoutDenominator?.toString() ?? null }
				: {}),
			...(fields.outcomeSlotCount !== undefined
				? { outcome_slot_count: fields.outcomeSlotCount?.toString() ?? null }
				: {}),
		},
		"merge-matched-pairs: skipped",
	);
	return { status: "skipped", reason };
}

interface BurnProofSummary {
	readonly verified: boolean;
	readonly positionsMergeObserved: boolean;
	readonly positionsMergeConditionMatched: boolean;
}

/**
 * Verify that `receipt.logs` contains an ERC-1155 burn/transfer from
 * `funderAddress` on `POLYGON_CONDITIONAL_TOKENS` (`TransferSingle` with
 * `value > 0n` or `TransferBatch` with any `value > 0n`). Optionally decodes
 * `PositionsMerge` for observability without requiring `stakeholder === funder`
 * because SDK merges can route through collateral adapters.
 */
function verifyMergeReceiptBurn(
	receipt: MergeTransactionReceipt,
	funderAddress: `0x${string}`,
	conditionId: `0x${string}`,
): BurnProofSummary {
	if (receipt.status === "reverted") {
		return {
			verified: false,
			positionsMergeObserved: false,
			positionsMergeConditionMatched: false,
		};
	}

	const ctfLower = POLYGON_CONDITIONAL_TOKENS.toLowerCase();
	const funderLower = funderAddress.toLowerCase();
	const conditionLower = conditionId.toLowerCase();

	let hasFunderBurn = false;
	let positionsMergeObserved = false;
	let positionsMergeConditionMatched = false;

	for (const log of receipt.logs) {
		if (log.removed === true) continue;
		if (log.address.toLowerCase() !== ctfLower) continue;
		if (log.topics.length === 0) continue;

		try {
			const decoded = decodeEventLog({
				abi: polymarketCtfMergeEventsAbi,
				data: log.data,
				topics: log.topics as [`0x${string}`, ...`0x${string}`[]],
			});

			if (decoded.eventName === "TransferSingle") {
				if (
					decoded.args.from.toLowerCase() === funderLower &&
					decoded.args.value > 0n
				) {
					hasFunderBurn = true;
				}
			} else if (decoded.eventName === "TransferBatch") {
				if (
					decoded.args.from.toLowerCase() === funderLower &&
					decoded.args.values.some((v) => v > 0n)
				) {
					hasFunderBurn = true;
				}
			} else if (decoded.eventName === "PositionsMerge") {
				positionsMergeObserved = true;
				if (decoded.args.conditionId.toLowerCase() === conditionLower) {
					positionsMergeConditionMatched = true;
				}
			}
		} catch {
			// Unrelated CTF log or non-matching topic — ignore.
		}
	}

	return {
		verified: hasFunderBurn,
		positionsMergeObserved,
		positionsMergeConditionMatched,
	};
}

/**
 * Evaluate and (when eligible) execute a gasless Deposit Wallet CTF
 * `mergePositions` call for one binary condition.
 */
export async function mergeMatchedPairsForCondition(
	input: MergeMatchedPairsInput,
	deps: MergeMatchedPairsDeps,
): Promise<MergeMatchedPairsResult> {
	const logger = deps.logger ?? makeLogger({ component: "ctf-merge" });

	const yesTokenId = parseTokenIdBigInt(input.yesTokenId);
	const noTokenId = parseTokenIdBigInt(input.noTokenId);
	const isProtocolV2 =
		yesTokenId === null ||
		noTokenId === null ||
		ledgerFromPositionId(yesTokenId) !== "ctf" ||
		ledgerFromPositionId(noTokenId) !== "ctf";
	const funderAddress =
		input.funderAddress !== null && input.funderAddress.trim().length > 0
			? input.funderAddress
			: null;

	if (!input.enabled || funderAddress === null || isProtocolV2) {
		const preDecision = evaluateMatchedPairMerge({
			enabled: input.enabled,
			hasDepositWalletFunder: funderAddress !== null,
			isProtocolV2,
			yesBalanceAtomic: null,
			noBalanceAtomic: null,
			payoutDenominator: null,
			outcomeSlotCount: null,
			minMergePairsAtomic: input.minMergePairsAtomic,
		});
		if (preDecision.action === "skip") {
			return skipWithLog(logger, preDecision.reason, {
				conditionId: input.conditionId,
				funderAddress: input.funderAddress,
			});
		}
	}

	// TypeScript narrowing guard — unreachable when `isProtocolV2` check passed above.
	if (funderAddress === null || yesTokenId === null || noTokenId === null) {
		return skipWithLog(logger, "protocol_v2_unsupported", {
			conditionId: input.conditionId,
			funderAddress: input.funderAddress,
		});
	}

	const conditionId = normalizePolygonConditionId(input.conditionId);

	let yesBalanceAtomic: bigint | null = null;
	let noBalanceAtomic: bigint | null = null;
	let payoutDenominator: bigint | null = null;
	let outcomeSlotCount: bigint | null = null;

	try {
		const reads = await deps.publicClient.multicall({
			contracts: [
				{
					address: POLYGON_CONDITIONAL_TOKENS,
					abi: polymarketCtfMergeReadAbi,
					functionName: "balanceOf" as const,
					args: [funderAddress, yesTokenId] as const,
				},
				{
					address: POLYGON_CONDITIONAL_TOKENS,
					abi: polymarketCtfMergeReadAbi,
					functionName: "balanceOf" as const,
					args: [funderAddress, noTokenId] as const,
				},
				{
					address: POLYGON_CONDITIONAL_TOKENS,
					abi: polymarketCtfMergeReadAbi,
					functionName: "payoutDenominator" as const,
					args: [conditionId] as const,
				},
				{
					address: POLYGON_CONDITIONAL_TOKENS,
					abi: polymarketCtfMergeReadAbi,
					functionName: "getOutcomeSlotCount" as const,
					args: [conditionId] as const,
				},
			],
			allowFailure: true,
		});
		yesBalanceAtomic = readBigintResult(reads[0]);
		noBalanceAtomic = readBigintResult(reads[1]);
		payoutDenominator = readBigintResult(reads[2]);
		outcomeSlotCount = readBigintResult(reads[3]);
	} catch {
		// Multicall / RPC transport failure stays null -> fail-closed "read_failed".
	}

	const decision = evaluateMatchedPairMerge({
		enabled: input.enabled,
		hasDepositWalletFunder: true,
		isProtocolV2: false,
		yesBalanceAtomic,
		noBalanceAtomic,
		payoutDenominator,
		outcomeSlotCount,
		minMergePairsAtomic: input.minMergePairsAtomic,
	});

	if (decision.action === "skip") {
		return skipWithLog(logger, decision.reason, {
			conditionId,
			funderAddress,
			yesBalanceAtomic,
			noBalanceAtomic,
			payoutDenominator,
			outcomeSlotCount,
		});
	}

	const metadata =
		input.metadata ?? `Merge matched pairs for condition ${conditionId}`;

	logger.info(
		{
			event: "poly.ctf.merge.submitted",
			condition_id: conditionId,
			funder: funderAddress,
			merge_amount_atomic: decision.mergeAmountAtomic.toString(),
			expected_pusd_usd: decision.expectedPusdUsd,
		},
		"merge-matched-pairs: submitting gasless CTF merge",
	);

	let result: MergePositionsCallResult;
	try {
		result = await deps.mergePositions({
			conditionId,
			amount: decision.mergeAmountAtomic,
			metadata,
		});
	} catch (err) {
		const error = err instanceof Error ? err.message : String(err);
		logger.error(
			{
				event: "poly.ctf.merge.failed",
				condition_id: conditionId,
				funder: funderAddress,
				merge_amount_atomic: decision.mergeAmountAtomic.toString(),
				reason: "merge_tx_failed",
				err: error,
			},
			"merge-matched-pairs: gasless merge submission failed",
		);
		return {
			status: "failed",
			reason: "merge_tx_failed",
			error,
		};
	}

	const burnProof = verifyMergeReceiptBurn(
		result.receipt,
		funderAddress,
		conditionId,
	);
	if (!burnProof.verified) {
		logger.error(
			{
				event: "poly.ctf.merge.failed",
				condition_id: conditionId,
				funder: funderAddress,
				tx_hash: result.txHash,
				merge_amount_atomic: decision.mergeAmountAtomic.toString(),
				reason: "burn_not_verified",
				positions_merge_observed: burnProof.positionsMergeObserved,
				positions_merge_condition_matched:
					burnProof.positionsMergeConditionMatched,
			},
			"merge-matched-pairs: merge receipt lacked funder ERC-1155 burn proof",
		);
		return {
			status: "failed",
			reason: "burn_not_verified",
			txHash: result.txHash,
		};
	}

	logger.info(
		{
			event: "poly.ctf.merge.confirmed",
			condition_id: conditionId,
			funder: funderAddress,
			tx_hash: result.txHash,
			merge_amount_atomic: decision.mergeAmountAtomic.toString(),
			expected_pusd_usd: decision.expectedPusdUsd,
			positions_merge_observed: burnProof.positionsMergeObserved,
			positions_merge_condition_matched:
				burnProof.positionsMergeConditionMatched,
		},
		"merge-matched-pairs: matched pairs merged into pUSD",
	);
	return {
		status: "merged",
		txHash: result.txHash,
		mergeAmountAtomic: decision.mergeAmountAtomic,
		expectedPusdUsd: decision.expectedPusdUsd,
	};
}
