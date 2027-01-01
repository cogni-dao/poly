// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Pure, deterministic identity shared by copy placement and saved-position correlation. */
import { v5 as uuidv5 } from "uuid";

const POLY_TARGET_WALLET_NAMESPACE =
	"e2a38b91-7b7d-5f8e-9c0d-4a1e6f8b2c3d" as const;

export function targetIdFromWallet(wallet: `0x${string}`): string {
	return uuidv5(wallet.toLowerCase(), POLY_TARGET_WALLET_NAMESPACE);
}

/**
 * Ledger `target_id` of the market-maker family (task.1791071054). The maker
 * has no target wallet; its rows key on `uuidv5("poly.market-maker:" +
 * conditionId)`, so every tenant's quote rows in one market share one id and
 * never collide with a wallet-derived id.
 */
export function marketMakerTargetId(conditionId: string): string {
	return uuidv5(
		`poly.market-maker:${conditionId.toLowerCase()}`,
		POLY_TARGET_WALLET_NAMESPACE,
	);
}

/**
 * Ledger `target_id` of one late-settle ladder level (task.1791071063). The
 * family has no target wallet. One id per level lets each level hold its own
 * resting row under the one-open-per-(tenant, target, market, token) index,
 * and never collides with a wallet-derived id.
 */
export function lateSettleTargetId(levelKey: string): string {
	return uuidv5(
		`poly.late-settle:level:${levelKey}`,
		POLY_TARGET_WALLET_NAMESPACE,
	);
}

/**
 * Ledger `target_id` of the Liquidity Rewards maker family (task.1791071339).
 * Disjoint from `marketMakerTargetId` so both families can track or recover
 * orders in the same market without colliding under `one_open_per_market_token`.
 */
export function rewardsMakerTargetId(conditionId: string): string {
	return uuidv5(
		`poly.rewards-maker:${conditionId.toLowerCase()}`,
		POLY_TARGET_WALLET_NAMESPACE,
	);
}

/**
 * Ledger `target_id` of the METAR post-observation lock family (story.5073).
 * Disjoint from `marketMakerTargetId` and `rewardsMakerTargetId` so families
 * never collide under `one_open_per_market_token`.
 */
export function metarLockTargetId(conditionId: string): string {
	return uuidv5(
		`poly.metar-lock:${conditionId.toLowerCase()}`,
		POLY_TARGET_WALLET_NAMESPACE,
	);
}

/**
 * Ledger `target_id` of the exact-ICAO shifted-Kalshi weather parity family (story.5077).
 * Disjoint from `marketMakerTargetId`, `rewardsMakerTargetId`, and `metarLockTargetId`
 * so families never collide under `one_open_per_market_token`.
 */
export function weatherParityTargetId(conditionId: string): string {
	return uuidv5(
		`poly.weather-parity:${conditionId.toLowerCase()}`,
		POLY_TARGET_WALLET_NAMESPACE,
	);
}

/**
 * Ledger `target_id` of the US macro Kalshi survival-curve parity family (story.5078).
 * Disjoint from `marketMakerTargetId`, `rewardsMakerTargetId`, `metarLockTargetId`,
 * and `weatherParityTargetId` so families never collide under `one_open_per_market_token`.
 */
export function macroParityTargetId(conditionId: string): string {
	return uuidv5(
		`poly.macro-parity:${conditionId.toLowerCase()}`,
		POLY_TARGET_WALLET_NAMESPACE,
	);
}
