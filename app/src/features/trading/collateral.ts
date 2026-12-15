// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/trading/collateral`
 * Purpose: Pure collateral rounding/reserve helper for BUY order preflight and
 *   reservations. Lives in `features/trading` so algorithm runtimes do not
 *   import `bootstrap/`.
 * Scope: Pure arithmetic only. No I/O, no env reads.
 * Invariants:
 *   - TRADING_IS_GENERIC — no imports from `features/algorithms/` or `features/wallet-watch/`.
 *   - RESERVE_NEVER_RESIZES_INTENT — estimates required atomic collateral only.
 * Side-effects: none
 * @public
 */

export const BUY_COLLATERAL_RESERVE_BPS = 1_000;
export const USDC_ATOMIC_SCALE = 1_000_000;

/** Conservative CLOB fee/rounding reserve; never resizes the algorithm intent. */
export function requiredBuyCollateralAtomic(usdcAmount: number): bigint {
	if (!Number.isFinite(usdcAmount) || usdcAmount <= 0) return 0n;
	return BigInt(
		Math.ceil(
			usdcAmount *
				USDC_ATOMIC_SCALE *
				(1 + BUY_COLLATERAL_RESERVE_BPS / 10_000),
		),
	);
}
