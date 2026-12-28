// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/trading/light-leg-take-intent`
 * Purpose: Build the one fill-or-kill taker BUY a quote session sends for a
 *   planned light-leg take (task.1791071183, maker-light-leg-take). This is the
 *   only autonomous site that sets the taker opt-in (maker-only-placement
 *   rule 4); `maker-only-guard.test.ts` allowlists exactly this file.
 * Scope: Pure; no IO.
 * Invariants:
 *   - ONE_OPT_IN_SITE — the opt-in is set here and nowhere else in the quote path.
 *   - TAKE_NEVER_RESTS — `market_fok` + `FOK`: the venue fills it whole or kills it.
 *   - CENT_FLOOR — the USDC amount is floored to the cent, so the planned
 *     shares at the limit are never exceeded at the limit price.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/maker-light-leg-take
 * @public
 */

import type { OrderIntent } from "@cogni/poly-market-provider";

/** One planned take, as the quote session receives it from a decision. */
export interface QuoteTakeIntent {
	readonly tokenId: string;
	readonly outcome: string;
	/** Max price: the light leg's best ask when planned. */
	readonly limitPrice: number;
	readonly shares: number;
	readonly sizeUsdc: number;
}

/** USDC amount floored to the cent (CENT_FLOOR). */
export function takeAmountUsdc(take: QuoteTakeIntent): number {
	return Math.floor(take.shares * take.limitPrice * 100 + 1e-9) / 100;
}

export function lightLegTakeIntent(args: {
	readonly marketId: string;
	readonly conditionId: string;
	readonly clientOrderId: string;
	readonly take: QuoteTakeIntent;
	readonly lineage: object;
	/** Resolved entry config hash, stamped beside the lineage (task.1791071163). */
	readonly entryConfigHash?: string;
	/** Planner digest, stamped beside the lineage (bug.5351). */
	readonly plannerDigest?: string;
}): OrderIntent {
	return {
		provider: "polymarket",
		market_id: args.marketId,
		outcome: args.take.outcome,
		side: "BUY",
		size_usdc: takeAmountUsdc(args.take),
		limit_price: args.take.limitPrice,
		client_order_id: args.clientOrderId,
		attributes: {
			token_id: args.take.tokenId,
			condition_id: args.conditionId,
			placement: "market_fok",
			orderType: "FOK",
			allow_taker: true,
			light_leg_take: true,
			...args.lineage,
			...(args.entryConfigHash
				? { entry_config_hash: args.entryConfigHash }
				: {}),
			...(args.plannerDigest ? { planner_digest: args.plannerDigest } : {}),
		},
	};
}
