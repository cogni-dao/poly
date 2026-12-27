// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/policy`
 * Purpose: Subpath barrel for pure decision policies — currently exports the redeem policy; future close/exit policies land alongside.
 * Scope: Re-exports only. Does not implement logic or hold state.
 * Invariants: PURE_POLICY_NO_IO — see individual modules. STABLE_BARREL — renames or removals must update consumers in the same commit.
 * Side-effects: none
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-copy-trade-execution.md, work/items/task.0387
 * @public
 */

export {
  decideMerge,
  MERGE_CENT_STEP_ATOMIC,
  MERGE_DEFAULT_GAS_GUARD_USD,
  MERGE_DEFAULT_MIN_SHARES_ATOMIC,
  MERGE_DEFAULT_SAFETY_BUFFER_ATOMIC,
  MERGE_PARTITION_BINARY,
  type MergeDecision,
  type MergeFlavor,
  type MergeMalformedReason,
  type MergePolicyInput,
  type MergeSkipReason,
} from "./merge.js";
export {
  decideRedeem,
  REDEEM_PARENT_COLLECTION_ID_ZERO,
  type RedeemDecision,
  type RedeemFlavor,
  type RedeemMalformedReason,
  type RedeemPolicyInput,
  type RedeemSkipReason,
} from "./redeem.js";
