// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	DEFAULT_MIN_MERGE_PAIRS_ATOMIC,
	evaluateMatchedPairMerge,
	type MatchedPairMergeInput,
} from "@/core";

function eligibleInput(
	overrides: Partial<MatchedPairMergeInput> = {},
): MatchedPairMergeInput {
	return {
		enabled: true,
		hasDepositWalletFunder: true,
		isProtocolV2: false,
		yesBalanceAtomic: 2_500_000n,
		noBalanceAtomic: 4_000_000n,
		payoutDenominator: 0n,
		outcomeSlotCount: 2n,
		...overrides,
	};
}

describe("evaluateMatchedPairMerge", () => {
	it("skips fail-closed in deterministic priority order across all 8 skip reasons", () => {
		// 1. disabled wins over every other failure
		expect(
			evaluateMatchedPairMerge(
				eligibleInput({
					enabled: false,
					hasDepositWalletFunder: false,
					isProtocolV2: true,
					yesBalanceAtomic: null,
				}),
			),
		).toEqual({ action: "skip", reason: "disabled" });

		// 2. legacy_eoa_unsupported wins over V2 and reads
		expect(
			evaluateMatchedPairMerge(
				eligibleInput({
					hasDepositWalletFunder: false,
					isProtocolV2: true,
					yesBalanceAtomic: null,
				}),
			),
		).toEqual({ action: "skip", reason: "legacy_eoa_unsupported" });

		// 3. protocol_v2_unsupported wins over reads
		expect(
			evaluateMatchedPairMerge(
				eligibleInput({
					isProtocolV2: true,
					yesBalanceAtomic: null,
				}),
			),
		).toEqual({ action: "skip", reason: "protocol_v2_unsupported" });

		// 4. read_failed
		expect(
			evaluateMatchedPairMerge(eligibleInput({ yesBalanceAtomic: null })),
		).toEqual({ action: "skip", reason: "read_failed" });
		expect(
			evaluateMatchedPairMerge(eligibleInput({ noBalanceAtomic: null })),
		).toEqual({ action: "skip", reason: "read_failed" });
		expect(
			evaluateMatchedPairMerge(eligibleInput({ payoutDenominator: null })),
		).toEqual({ action: "skip", reason: "read_failed" });
		expect(
			evaluateMatchedPairMerge(eligibleInput({ outcomeSlotCount: null })),
		).toEqual({ action: "skip", reason: "read_failed" });
		expect(
			evaluateMatchedPairMerge(eligibleInput({ yesBalanceAtomic: -1n })),
		).toEqual({ action: "skip", reason: "read_failed" });

		// 5. unsupported_outcome_slot_count (Protocol V2 returning 0n on CTF, and multi-outcome > 2n)
		expect(
			evaluateMatchedPairMerge(
				eligibleInput({
					outcomeSlotCount: 0n,
					payoutDenominator: 0n,
				}),
			),
		).toEqual({ action: "skip", reason: "unsupported_outcome_slot_count" });
		expect(
			evaluateMatchedPairMerge(
				eligibleInput({
					outcomeSlotCount: 3n,
					payoutDenominator: 0n,
				}),
			),
		).toEqual({ action: "skip", reason: "unsupported_outcome_slot_count" });

		// 6. already_resolved
		expect(
			evaluateMatchedPairMerge(eligibleInput({ payoutDenominator: 1n })),
		).toEqual({ action: "skip", reason: "already_resolved" });

		// 7. zero_matched_pairs
		expect(
			evaluateMatchedPairMerge(
				eligibleInput({ yesBalanceAtomic: 0n, noBalanceAtomic: 5_000_000n }),
			),
		).toEqual({ action: "skip", reason: "zero_matched_pairs" });
		expect(
			evaluateMatchedPairMerge(
				eligibleInput({ yesBalanceAtomic: 5_000_000n, noBalanceAtomic: 0n }),
			),
		).toEqual({ action: "skip", reason: "zero_matched_pairs" });

		// 8. below_minimum
		expect(
			evaluateMatchedPairMerge(
				eligibleInput({
					yesBalanceAtomic: DEFAULT_MIN_MERGE_PAIRS_ATOMIC - 1n,
					noBalanceAtomic: 5_000_000n,
				}),
			),
		).toEqual({ action: "skip", reason: "below_minimum" });
	});

	it("merges min(yes, no) at and above minMergePairsAtomic and computes expectedPusdUsd", () => {
		expect(DEFAULT_MIN_MERGE_PAIRS_ATOMIC).toBe(1_000_000n);

		expect(
			evaluateMatchedPairMerge(
				eligibleInput({
					yesBalanceAtomic: DEFAULT_MIN_MERGE_PAIRS_ATOMIC,
					noBalanceAtomic: 5_000_000n,
				}),
			),
		).toEqual({
			action: "merge",
			mergeAmountAtomic: 1_000_000n,
			expectedPusdUsd: 1,
		});

		expect(
			evaluateMatchedPairMerge(
				eligibleInput({
					yesBalanceAtomic: 7_250_000n,
					noBalanceAtomic: 2_500_000n,
				}),
			),
		).toEqual({
			action: "merge",
			mergeAmountAtomic: 2_500_000n,
			expectedPusdUsd: 2.5,
		});
	});

	it("honors positive custom thresholds and falls back to default for non-positive thresholds", () => {
		expect(
			evaluateMatchedPairMerge(
				eligibleInput({
					yesBalanceAtomic: 500_000n,
					noBalanceAtomic: 600_000n,
					minMergePairsAtomic: 500_000n,
				}),
			),
		).toEqual({
			action: "merge",
			mergeAmountAtomic: 500_000n,
			expectedPusdUsd: 0.5,
		});

		expect(
			evaluateMatchedPairMerge(
				eligibleInput({
					yesBalanceAtomic: 499_999n,
					noBalanceAtomic: 600_000n,
					minMergePairsAtomic: 500_000n,
				}),
			),
		).toEqual({ action: "skip", reason: "below_minimum" });

		// Non-positive custom thresholds never disable the dust floor
		expect(
			evaluateMatchedPairMerge(
				eligibleInput({
					yesBalanceAtomic: 500_000n,
					noBalanceAtomic: 600_000n,
					minMergePairsAtomic: 0n,
				}),
			),
		).toEqual({ action: "skip", reason: "below_minimum" });

		expect(
			evaluateMatchedPairMerge(
				eligibleInput({
					yesBalanceAtomic: 500_000n,
					noBalanceAtomic: 600_000n,
					minMergePairsAtomic: -10n,
				}),
			),
		).toEqual({ action: "skip", reason: "below_minimum" });
	});
});
