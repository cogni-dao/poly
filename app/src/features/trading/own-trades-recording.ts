// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/trading/own-trades-recording`
 * Purpose: Pure decision for storing one order's per-trade fills (task.1791071157).
 * Scope: No IO. `OrderLedger.updateStatus` calls `planOwnTrades` inside its
 *   transaction and performs the insert and attribute patch the plan returns.
 * Invariants:
 *   - ALL_OR_NONE: an order's trades are stored only when none is unusable and
 *     their shares sum (scaled bigint, as the ledger persists them) to the
 *     cumulative ledger shares the same update writes. Otherwise none are stored
 *     and the order reads as unavailable, never as a partial list.
 *   - INDEPENDENT_OF_FILL_ACCEPTANCE: the target is the shares the row will
 *     hold after the update, so a row whose fill was already authoritative is
 *     still recorded.
 *   - BOUNDED_RETRY: `own_trades_attempts` caps at `OWN_TRADES_MAX_ATTEMPTS`;
 *     past it the row is no longer revisited.
 *   - UNKNOWN_FEE_IS_NULL: `fee_usdc` is 0 only for a proven post-only maker
 *     order whose ledger fee is 0; otherwise null.
 *   - CONDITION_ID_IS_CANONICAL: stored `condition_id` is `0x` plus 64 lowercase
 *     hex digits or null (`normalizeOwnTradeConditionId`).
 * Side-effects: none
 * Links: work/items/task.1791071157, hub poly-own-trades-read
 * @internal
 */

import type { OwnOrderTrade } from "@cogni/poly-market-provider";

export const OWN_TRADES_MAX_ATTEMPTS = 5;

const CONDITION_ID_PREFIXES = ["prediction-market:polymarket:", "poly:"] as const;
const CONDITION_ID_PATTERN = /^0x[0-9a-f]{64}$/;

/**
 * Canonical Polymarket condition id stored in `poly_order_trades.condition_id`
 * and matched by the read's `condition_id` filter: strips the ledger
 * `prediction-market:polymarket:` and the `poly:` prefixes, lowercases, and
 * returns null unless the result is `0x` plus 64 hex digits. Unknown is null,
 * never a value no reader can match.
 */
export function normalizeOwnTradeConditionId(
	raw: string | null | undefined,
): string | null {
	if (typeof raw !== "string") return null;
	let value = raw.trim();
	for (const prefix of CONDITION_ID_PREFIXES) {
		if (value.toLowerCase().startsWith(prefix)) {
			value = value.slice(prefix.length);
			break;
		}
	}
	value = value.toLowerCase();
	return CONDITION_ID_PATTERN.test(value) ? value : null;
}

export interface OwnTradeRow {
	venueTradeId: string;
	tokenId: string;
	side: "BUY" | "SELL";
	price: string;
	shares: string;
	feeRateBps: string | null;
	feeUsdc: string | null;
	venueFillRole: "maker" | "taker";
	matchTime: Date;
	txHash: string | null;
}

export type OwnTradesPlan =
	| { action: "skip" }
	| {
			action: "record";
			rows: OwnTradeRow[];
			attributes: { own_trades_recorded_shares: string; own_trades_attempts: 0 };
	  }
	| { action: "mismatch"; attributes: { own_trades_attempts: number } };

function formatScaled(value: bigint): string {
	const negative = value < 0n;
	const abs = negative ? -value : value;
	const whole = abs / 100000000n;
	const fraction = (abs % 100000000n).toString().padStart(8, "0");
	return `${negative ? "-" : ""}${whole}.${fraction}`;
}

/** True when the saved marker already covers `target` (scaled 8 dp). */
export function ownTradesMarkerMatches(
	attributes: unknown,
	target: bigint,
	toScaled: (value: number | string) => bigint,
): boolean {
	const marker =
		attributes && typeof attributes === "object"
			? (attributes as Record<string, unknown>).own_trades_recorded_shares
			: undefined;
	if (typeof marker !== "string" && typeof marker !== "number") return false;
	try {
		return toScaled(marker) === target;
	} catch {
		return false;
	}
}

/**
 * Reconciler unchanged-row test: true while a live row's saved marker differs
 * from the shares the ledger row holds and the attempt cap is not reached.
 */
export function ownTradesRevisitNeeded(
	attributes: unknown,
	ledgerShares: number,
): boolean {
	const attrs =
		attributes && typeof attributes === "object"
			? (attributes as Record<string, unknown>)
			: {};
	const attempts = Number(attrs.own_trades_attempts ?? 0);
	if (Number.isFinite(attempts) && attempts >= OWN_TRADES_MAX_ATTEMPTS)
		return false;
	const marker = Number(attrs.own_trades_recorded_shares);
	if (!Number.isFinite(marker)) return true;
	return Math.abs(marker - ledgerShares) > 1e-8;
}

export function planOwnTrades(args: {
	mode: string;
	trades: readonly OwnOrderTrade[] | undefined;
	/** Shares the row holds after this update: `fill?.columns.shares ?? current.shares`. */
	targetShares: number | string | null;
	attributes: unknown;
	postOnly: boolean;
	/** Ledger `fees_usdc` after this update. */
	ledgerFeesUsdc: number | string | null;
	toScaled: (value: number | string) => bigint;
}): OwnTradesPlan {
	if (args.mode !== "live" || args.trades === undefined) return { action: "skip" };
	if (args.targetShares === null) return { action: "skip" };
	const target = args.toScaled(args.targetShares);
	if (target <= 0n) return { action: "skip" };
	if (ownTradesMarkerMatches(args.attributes, target, args.toScaled))
		return { action: "skip" };
	const attrs =
		args.attributes && typeof args.attributes === "object"
			? (args.attributes as Record<string, unknown>)
			: {};
	const attemptsRaw = Number(attrs.own_trades_attempts ?? 0);
	const attempts = Number.isFinite(attemptsRaw) ? attemptsRaw : 0;
	if (attempts >= OWN_TRADES_MAX_ATTEMPTS) return { action: "skip" };
	const mismatch: OwnTradesPlan = {
		action: "mismatch",
		attributes: { own_trades_attempts: attempts + 1 },
	};

	if (args.trades.length === 0) return mismatch;
	let sum = 0n;
	const seen = new Set<string>();
	const usable: Array<{ trade: OwnOrderTrade; matchTime: Date; shares: bigint }> =
		[];
	for (const trade of args.trades) {
		if (
			!trade.tradeId ||
			!trade.tokenId ||
			seen.has(trade.tradeId) ||
			!Number.isFinite(trade.price) ||
			trade.price <= 0 ||
			!Number.isFinite(trade.shares) ||
			trade.shares <= 0 ||
			trade.matchTime === null
		)
			return mismatch;
		const matchTime = new Date(trade.matchTime);
		if (Number.isNaN(matchTime.getTime())) return mismatch;
		seen.add(trade.tradeId);
		const shares = args.toScaled(trade.shares);
		sum += shares;
		usable.push({ trade, matchTime, shares });
	}
	if (sum !== target) return mismatch;

	const ledgerFee =
		args.ledgerFeesUsdc === null ? Number.NaN : Number(args.ledgerFeesUsdc);
	const provenZeroFee =
		args.postOnly &&
		ledgerFee === 0 &&
		args.trades.every((trade) => trade.role === "maker");

	return {
		action: "record",
		rows: usable.map(({ trade, matchTime, shares }) => ({
			venueTradeId: trade.tradeId,
			tokenId: trade.tokenId,
			side: trade.side,
			price: trade.price.toFixed(8),
			shares: formatScaled(shares),
			feeRateBps:
				trade.feeRateBps !== null && Number.isFinite(trade.feeRateBps)
					? String(trade.feeRateBps)
					: null,
			feeUsdc: provenZeroFee ? "0" : null,
			venueFillRole: trade.role,
			matchTime,
			txHash: trade.txHash,
		})),
		attributes: {
			own_trades_recorded_shares: formatScaled(target),
			own_trades_attempts: 0,
		},
	};
}
