// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/policy/merge`
 * Purpose: Pure decision policy for CTF (`ConditionalTokens` / `NegRiskAdapter`)
 *   and Protocol V2 (`Router.merge`) matched YES+NO share recycling (task.1791071364).
 * Scope: Pure function, zero I/O, zero env reads, zero SDK imports.
 * Invariants:
 *   - PURE_POLICY_NO_IO — deterministic over chain/CLOB snapshot inputs only.
 *   - UNKNOWN_OR_DISABLED_PROTOCOL_SKIPS — `protocol === null` or `pm_v2` with
 *     `allowPmV2 === false` always skips as `unsupported_protocol`.
 *   - V2_OUTCOME_FROM_CLOB — `isResolved` comes from CLOB `closed`, Gamma
 *     `resolutionStatus === 'resolved'`, or `poly_market_outcomes` (or CTF
 *     `payoutDenominator > 0n` on `ctf`). Never call `NegRiskModule.getResult`.
 *   - UNRESOLVED_ONLY_NO_REDEEM_RACE — resolved markets skip as `market_resolved`
 *     so merges never race `redeem-worker` or emit `bleed_detected@50`.
 *   - BYTES31_RIGHT_PADDED — `pm_v2` condition ids must end in `0x00` (31-byte id).
 * Side-effects: none
 * Links: work/items/task.1791071364, https://poly.cognidao.org/knowledge/poly-protocol-v2-adoption
 * @public
 */

import {
	mergeTargetFor,
	type PolymarketProtocol,
} from "../adapters/polymarket/polymarket.protocol.js";
import { REDEEM_PARENT_COLLECTION_ID_ZERO } from "./redeem.js";

type Address = `0x${string}`;

/** Default minimum mergeable pair size: 20 shares (6-dp atomic). */
export const MERGE_DEFAULT_MIN_SHARES_ATOMIC = 20_000_000n;
/** Default safety buffer left unmerged per side: 0.10 shares (> 0.05-sh CLOB dust). */
export const MERGE_DEFAULT_SAFETY_BUFFER_ATOMIC = 100_000n;
/** Default gas guard for EOA merges (Deposit Wallet gasless calls pass `0`). */
export const MERGE_DEFAULT_GAS_GUARD_USD = 0.05;
/** Round merge sizes down to 0.01-share increments (10,000 atomic units). */
export const MERGE_CENT_STEP_ATOMIC = 10_000n;
/** Standard binary YES/NO partition for CTF `mergePositions`. */
export const MERGE_PARTITION_BINARY = [1n, 2n] as const;

const CONDITION_ID_HEX = /^0x[0-9a-fA-F]{64}$/;
const BYTES31_RIGHT_PADDED_HEX = /^0x[0-9a-fA-F]{62}00$/;

export type MergeFlavor = "ctf-standard" | "ctf-neg-risk" | "pm-v2-router";

export type MergeSkipReason =
	| "unsupported_protocol"
	| "read_failed"
	| "market_resolved"
	| "stale_account_sync"
	| "pending_fill_sync"
	| "router_approval_missing"
	| "adapter_approval_missing"
	| "below_min_merge_shares"
	| "gas_above_guard";

export type MergeMalformedReason =
	| "invalid_condition_id"
	| "invalid_bytes31_condition_id";

export interface MergePolicyInput {
	/** Resolved from `ledgerFromPositionId` + `createPolymarketMarketProtocolResolver`; never guessed. */
	readonly protocol: PolymarketProtocol | null;
	readonly negativeRisk: boolean;
	readonly conditionId: `0x${string}`;
	/** Read from `POLYMARKET_PROTOCOLS[protocol].ledger` (`PositionManager` vs `ConditionalTokens`). */
	readonly yesBalance: bigint | null;
	readonly noBalance: bigint | null;
	/**
	 * True when the market is resolved (`pm_v2`: CLOB `closed` / Gamma
	 * `resolutionStatus === 'resolved'` / `poly_market_outcomes`; `ctf`:
	 * `payoutDenominator > 0n`). `null` means the read failed. Never pass
	 * `NegRiskModule.getResult` here (`V2_OUTCOME_FROM_CLOB`).
	 */
	readonly isResolved: boolean | null;
	/** For `pm_v2`: `PositionManager.isApprovedForAll(funder, Router)`. Ignored on `ctf`. */
	readonly routerApproved: boolean | null;
	/** For `ctf` with `negativeRisk: true`: `ConditionalTokens.isApprovedForAll(funder, NegRiskAdapter)`. */
	readonly negRiskAdapterApproved?: boolean | null;
	/** Feature gate for `pm_v2` `Router.merge` (default `false` until live approval + eth_call pass). */
	readonly allowPmV2: boolean;
	/** Gas cost estimate in USD (`0` for gasless Deposit Wallet calls; `null` fails closed). */
	readonly estimatedGasUsd: number | null;
	readonly hasFreshAccountSync: boolean;
	readonly openPendingFillsOnCondition: boolean;
	readonly minMergeShares?: bigint;
	readonly safetyBufferShares?: bigint;
	readonly mergeGasGuardUsd?: number;
}

export type MergeDecision =
	| {
			readonly kind: "merge";
			readonly protocol: PolymarketProtocol;
			readonly flavor: MergeFlavor;
			readonly target: Address;
			readonly parentCollectionId: `0x${string}`;
			readonly partition: readonly [1n, 2n];
			readonly amountAtomic: bigint;
			readonly expectedUsdcAtomic: bigint;
	  }
	| { readonly kind: "skip"; readonly reason: MergeSkipReason }
	| { readonly kind: "malformed"; readonly reason: MergeMalformedReason };

function floorToCentShare(atomic: bigint): bigint {
	if (atomic <= 0n) return 0n;
	return (atomic / MERGE_CENT_STEP_ATOMIC) * MERGE_CENT_STEP_ATOMIC;
}

/**
 * Pure fail-closed decision for merging matched YES+NO pairs back into
 * collateral before market resolution.
 */
export function decideMerge(input: MergePolicyInput): MergeDecision {
	// 0. Condition ID format check before skip checks so malformed IDs are never masked.
	if (!CONDITION_ID_HEX.test(input.conditionId)) {
		return { kind: "malformed", reason: "invalid_condition_id" };
	}

	// 1. Protocol & feature gate
	if (
		input.protocol === null ||
		(input.protocol === "pm_v2" && !input.allowPmV2)
	) {
		return { kind: "skip", reason: "unsupported_protocol" };
	}

	// 2. Chain / metadata read completeness
	if (
		input.isResolved === null ||
		input.yesBalance === null ||
		input.noBalance === null
	) {
		return { kind: "skip", reason: "read_failed" };
	}

	// 3. Unresolved-only guard (never race redeem-worker / trigger bleed_detected@50)
	if (input.isResolved) {
		return { kind: "skip", reason: "market_resolved" };
	}

	// 4. Sync freshness & pending-fill race guard
	if (!input.hasFreshAccountSync) {
		return { kind: "skip", reason: "stale_account_sync" };
	}
	if (input.openPendingFillsOnCondition) {
		return { kind: "skip", reason: "pending_fill_sync" };
	}

	// 5. Approval guards (pm_v2 Router; ctf-neg-risk NegRiskAdapter)
	if (input.protocol === "pm_v2" && input.routerApproved !== true) {
		return { kind: "skip", reason: "router_approval_missing" };
	}
	if (
		input.protocol === "ctf" &&
		input.negativeRisk &&
		input.negRiskAdapterApproved !== true
	) {
		return { kind: "skip", reason: "adapter_approval_missing" };
	}

	// 6. Compute buffered cent-floored mergeable size
	const minMergeShares =
		input.minMergeShares ?? MERGE_DEFAULT_MIN_SHARES_ATOMIC;
	const safetyBufferShares =
		input.safetyBufferShares ?? MERGE_DEFAULT_SAFETY_BUFFER_ATOMIC;
	const matched =
		input.yesBalance < input.noBalance ? input.yesBalance : input.noBalance;
	const afterBuffer =
		matched > safetyBufferShares ? matched - safetyBufferShares : 0n;
	const mergeable = floorToCentShare(afterBuffer);
	if (mergeable < minMergeShares) {
		return { kind: "skip", reason: "below_min_merge_shares" };
	}

	// 7. pm_v2 requires right-padded bytes31 condition id (trailing 00 byte)
	if (
		input.protocol === "pm_v2" &&
		!BYTES31_RIGHT_PADDED_HEX.test(input.conditionId)
	) {
		return { kind: "malformed", reason: "invalid_bytes31_condition_id" };
	}

	// 8. Gas guard (Deposit Wallet passes 0; EOA fails closed on null/non-finite/over-cap)
	const gasGuardUsd = input.mergeGasGuardUsd ?? MERGE_DEFAULT_GAS_GUARD_USD;
	if (
		input.estimatedGasUsd === null ||
		!Number.isFinite(input.estimatedGasUsd) ||
		input.estimatedGasUsd < 0 ||
		input.estimatedGasUsd > gasGuardUsd
	) {
		return { kind: "skip", reason: "gas_above_guard" };
	}

	const flavor: MergeFlavor =
		input.protocol === "pm_v2"
			? "pm-v2-router"
			: input.negativeRisk
				? "ctf-neg-risk"
				: "ctf-standard";

	return {
		kind: "merge",
		protocol: input.protocol,
		flavor,
		target: mergeTargetFor(input.protocol, input.negativeRisk),
		parentCollectionId: REDEEM_PARENT_COLLECTION_ID_ZERO,
		partition: MERGE_PARTITION_BINARY,
		amountAtomic: mergeable,
		expectedUsdcAtomic: mergeable,
	};
}
