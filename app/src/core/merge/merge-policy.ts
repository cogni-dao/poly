// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@core/merge/merge-policy`
 * Purpose: Pure, fail-closed decision policy for matched-pair CTF
 *   `mergePositions` recycling (task.1791071119 Phase A). Decides whether
 *   complementary YES/NO balances on an unresolved binary CTF condition held
 *   by a V2 Deposit Wallet should be merged back into pUSD.
 * Scope: Pure function + domain types only. Zero I/O, zero chain/env imports.
 * Invariants:
 *   - DEPOSIT_WALLET_ONLY — legacy direct-EOA rows (`!hasDepositWalletFunder`)
 *     are rejected fail-closed.
 *   - CTF_BINARY_UNRESOLVED_ONLY — Protocol V2 (`isProtocolV2`), non-binary
 *     (`outcomeSlotCount !== 2n`), and already-resolved (`payoutDenominator !== 0n`)
 *     conditions are skipped fail-closed.
 *   - NON_POSITIVE_MIN_THRESHOLD_FALLBACK — custom `minMergePairsAtomic <= 0n`
 *     falls back to `DEFAULT_MIN_MERGE_PAIRS_ATOMIC` so a misconfigured
 *     threshold cannot disable the dust floor.
 * Side-effects: none
 * Links: work/items/task.1791071119
 * @public
 */

/** Minimum matched-pair merge threshold: $1.00 = 1,000,000 atomic 6-dp share units. */
export const DEFAULT_MIN_MERGE_PAIRS_ATOMIC = 1_000_000n;

/** Fail-closed reasons a matched-pair merge check skips without submitting a tx. */
export type MatchedPairMergeSkipReason =
	| "disabled"
	| "legacy_eoa_unsupported"
	| "protocol_v2_unsupported"
	| "read_failed"
	| "unsupported_outcome_slot_count"
	| "already_resolved"
	| "zero_matched_pairs"
	| "below_minimum";

/** Inputs required to evaluate whether a condition has mergeable matched pairs. */
export interface MatchedPairMergeInput {
	readonly enabled: boolean;
	readonly hasDepositWalletFunder: boolean;
	readonly isProtocolV2: boolean;
	readonly yesBalanceAtomic: bigint | null;
	readonly noBalanceAtomic: bigint | null;
	readonly payoutDenominator: bigint | null;
	readonly outcomeSlotCount: bigint | null;
	/** Minimum matched pairs (6-dp atomic units); values <= 0n fall back to DEFAULT_MIN_MERGE_PAIRS_ATOMIC. */
	readonly minMergePairsAtomic?: bigint | undefined;
}

/** Discriminated decision returned by `evaluateMatchedPairMerge`. */
export type MatchedPairMergeDecision =
	| {
			readonly action: "merge";
			readonly mergeAmountAtomic: bigint;
			readonly expectedPusdUsd: number;
	  }
	| {
			readonly action: "skip";
			readonly reason: MatchedPairMergeSkipReason;
	  };

function skip(reason: MatchedPairMergeSkipReason): MatchedPairMergeDecision {
	return { action: "skip", reason };
}

/**
 * Evaluate whether a binary CTF condition held by a Deposit Wallet should be
 * merged back into pUSD. Pure and fail-closed.
 */
export function evaluateMatchedPairMerge(
	input: MatchedPairMergeInput,
): MatchedPairMergeDecision {
	if (!input.enabled) return skip("disabled");
	if (!input.hasDepositWalletFunder) return skip("legacy_eoa_unsupported");
	if (input.isProtocolV2) return skip("protocol_v2_unsupported");

	const {
		yesBalanceAtomic,
		noBalanceAtomic,
		payoutDenominator,
		outcomeSlotCount,
	} = input;
	if (
		yesBalanceAtomic === null ||
		noBalanceAtomic === null ||
		payoutDenominator === null ||
		outcomeSlotCount === null ||
		yesBalanceAtomic < 0n ||
		noBalanceAtomic < 0n ||
		payoutDenominator < 0n ||
		outcomeSlotCount < 0n
	) {
		return skip("read_failed");
	}

	if (outcomeSlotCount !== 2n) return skip("unsupported_outcome_slot_count");
	if (payoutDenominator !== 0n) return skip("already_resolved");

	const matched =
		yesBalanceAtomic < noBalanceAtomic ? yesBalanceAtomic : noBalanceAtomic;
	if (matched <= 0n) return skip("zero_matched_pairs");

	const minPairs =
		input.minMergePairsAtomic !== undefined && input.minMergePairsAtomic > 0n
			? input.minMergePairsAtomic
			: DEFAULT_MIN_MERGE_PAIRS_ATOMIC;
	if (matched < minPairs) return skip("below_minimum");

	return {
		action: "merge",
		mergeAmountAtomic: matched,
		expectedPusdUsd: Number(matched) / 1_000_000,
	};
}
