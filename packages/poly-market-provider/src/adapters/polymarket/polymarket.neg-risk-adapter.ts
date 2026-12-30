// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/polymarket/neg-risk-adapter`
 * Purpose: Polygon NegRiskAdapter contract surface for the event-driven redeem pipeline — exports the pinned mainnet address, the 2-arg `redeemPositions(bytes32,uint256[])` ABI fragment, and the `PayoutRedemption(redeemer, conditionId, amounts, payout)` event ABI consumed by the subscriber + catch-up replay (task.0388).
 * Scope: Address + ABI fragments only. Does not submit transactions, hold signers, or implement the dispatch decision (which lives in the worker).
 * Invariants:
 *   - POLYGON_MAINNET_ONLY — address `0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296`
 *     (verified Polygonscan, Solidity 0.8.19, "Adapter for the CTF enabling
 *     the linking of a set binary markets where only one can resolve true").
 *   - DISTINCT_FROM_CTF — `redeemPositions(conditionId, amounts[2])` is a
 *     2-arg signature, vs CTF's 4-arg
 *     `redeemPositions(collateral, parentCollectionId, conditionId, indexSets[])`.
 *     Different keccak256 selector → routed by `decision.flavor` at the worker.
 *   - PAYOUT_EVENT_DISTINCT — NegRiskAdapter `PayoutRedemption` has no
 *     `parentCollectionId` and uses `amounts` rather than `indexSets` →
 *     different topic hash than CTF `PayoutRedemption`. Subscriber must
 *     subscribe both independently.
 * Side-effects: none (pure constants + parseAbi)
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-copy-trade-execution.md,
 *   task.0388
 *   <https://polygonscan.com/address/0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296#code>
 * @public
 */

import { parseAbi } from "viem";

/** Polymarket NegRiskAdapter on Polygon mainnet. */
export const POLYGON_NEG_RISK_ADAPTER =
	"0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296" as const;

/**
 * WrappedCollateral (`wcol()`) deployed by NegRiskAdapter on Polygon mainnet
 * (verified via `eth_call` `0x7e3b74c3` against `POLYGON_NEG_RISK_ADAPTER`).
 * CTF `PositionsMerge` emitted inside `NegRiskAdapter.mergePositions` uses
 * this address as `collateralToken` before `wcol.unwrap(funder, amount)`
 * transfers `POLYGON_USDC_E` to the funder (task.1791071433).
 */
export const POLYGON_NEG_RISK_WRAPPED_COLLATERAL =
	"0x3A3BD7bb9528E159577F7C2e685CC81A765002E2" as const;

/**
 * Minimal ABI for the redeem write path + merge write path + event read paths.
 *
 * `redeemPositions(bytes32 conditionId, uint256[] amounts)` — `amounts.length === 2`,
 * indexed by outcome side (YES=0, NO=1). The non-held side passes `0n`. See
 * `core/redeem/derive-negrisk-amounts.ts` for the derivation helper.
 *
 * `mergePositions(bytes32 conditionId, uint256 amount)` — 2-arg overload (`0xb10c5c17`)
 * used by direct EOA calls. Kept first so `.find` lookups match it by default.
 * `mergePositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] partition, uint256 amount)`
 * — 5-arg CTF-compatible overload (`0x9e7212ad`) used by Deposit Wallet calls;
 * reverts `UnexpectedCollateralToken()` (`0x155a4b5c`) unless `collateralToken == col()`.
 *
 * `PayoutRedemption(address indexed redeemer, bytes32 indexed conditionId,
 * uint256[] amounts, uint256 payout)` — emitted on successful redeem;
 * subscriber matches `redeemer == funder` to flip job rows to `confirmed`.
 *
 * `PositionsMerge(address indexed stakeholder, bytes32 indexed conditionId, uint256 amount)`
 * — emitted by NegRiskAdapter (`0xba33ac50...`) after `wcol.unwrap` returns `USDC.e`.
 */
export const polymarketNegRiskAdapterAbi = parseAbi([
	"function redeemPositions(bytes32 conditionId, uint256[] amounts) external",
	"function mergePositions(bytes32 conditionId, uint256 amount) external",
	"function mergePositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] partition, uint256 amount) external",
	"event PayoutRedemption(address indexed redeemer, bytes32 indexed conditionId, uint256[] amounts, uint256 payout)",
	"event PositionsMerge(address indexed stakeholder, bytes32 indexed conditionId, uint256 amount)",
]);
