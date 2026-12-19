// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/own-trades-read`
 * Purpose: Saved-facts read behind `poly.account.own-trades.v1` (task.1791071157).
 * Scope: Reads `poly_order_trades` for the authorized account and joins the
 *   ledger only for the page's order ids and one bounded unrecorded-order count.
 *   No venue call (SAVED_FACTS_ONLY).
 * Invariants:
 *   - ACCOUNT_IS_EXPLICIT: every statement filters by the authorized `accountId`, never the wire value.
 *   - BOUNDED_READ: window at most 7 days, `limit` at most 200, keyset cursor on
 *     `(match_time, venue_trade_id, order_id)` over `poly_order_trades_account_time_idx`.
 *   - ORDER_COMPLETE: SUM of stored shares of an order equals the ledger `shares` (scaled to 8 dp).
 *   - ORDER_PROBES_SEEK_PK: the completeness sum and the unrecorded NOT EXISTS
 *     filter `(billing_account_id, order_id)`, the primary-key prefix, so neither
 *     scans the account's trade history.
 *   - UNRECORDED_IS_BOUNDED: orders observed in the window with ledger shares above zero and
 *     no stored trade, counted to `UNRECORDED_COUNT_CAP` through the account's `observed_at` index.
 * Side-effects: IO (database reads inside the caller's transaction)
 * Links: work/items/task.1791071157, hub poly-own-trades-read, data-research skill
 * @internal
 */

import {
	POLY_OWN_TRADES_MAX_WINDOW_DAYS,
	type PolyAccountOwnTradesQuery,
	type PolyAccountOwnTradesResponse,
	type PolyOwnTradeRow,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";
import { normalizeOwnTradeConditionId } from "@/features/trading";

export const OWN_TRADES_UNRECORDED_COUNT_CAP = 1_000;

/** An undecodable `cursor` is a caller problem: the route and tool render it as 400 `invalid_query`. */
export class InvalidOwnTradesCursorError extends Error {
	constructor() {
		super("invalid_cursor");
		this.name = "InvalidOwnTradesCursorError";
	}
}
const STATEMENT_TIMEOUT_MS = 5_000;

interface TradeDbRow {
	venue_trade_id: string;
	order_id: string;
	condition_id: string | null;
	token_id: string;
	side: string;
	price: string;
	shares: string;
	fee_rate_bps: string | null;
	fee_usdc: string | null;
	venue_fill_role: string;
	match_time: Date | string;
	tx_hash: string | null;
	algorithm_id: string | null;
	config_hash: string | null;
	correlation_id: string | null;
}

function rowsOf<T>(result: unknown): T[] {
	return Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);
}

export function encodeOwnTradesCursor(cursor: {
	matchTimeMs: number;
	tradeId: string;
	orderId: string;
}): string {
	return Buffer.from(JSON.stringify([cursor.matchTimeMs, cursor.tradeId, cursor.orderId])).toString("base64url");
}

export function decodeOwnTradesCursor(
	raw: string,
): { matchTimeMs: number; tradeId: string; orderId: string } | null {
	try {
		const parsed: unknown = JSON.parse(
			Buffer.from(raw, "base64url").toString("utf8"),
		);
		if (
			Array.isArray(parsed) &&
			parsed.length === 3 &&
			typeof parsed[0] === "number" &&
			Number.isFinite(parsed[0]) &&
			typeof parsed[1] === "string" &&
			typeof parsed[2] === "string"
		)
			return { matchTimeMs: parsed[0], tradeId: parsed[1], orderId: parsed[2] };
	} catch {
		// fall through
	}
	return null;
}

/** Resolve the window: `until` defaults to now, capped at `since` plus the maximum window. */
export function resolveOwnTradesWindow(
	input: Pick<PolyAccountOwnTradesQuery, "since" | "until">,
	nowMs: number,
): { sinceMs: number; untilMs: number } {
	const sinceMs = Date.parse(input.since);
	const maxUntil = sinceMs + POLY_OWN_TRADES_MAX_WINDOW_DAYS * 86_400_000;
	const untilMs =
		input.until !== undefined
			? Date.parse(input.until)
			: Math.min(Math.max(nowMs, sinceMs + 1), maxUntil);
	return { sinceMs, untilMs };
}

function numberOrNull(value: string | null): number | null {
	if (value === null) return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

export async function getOwnTradesForAccount(
	tx: AgentGrantTransaction,
	accountId: string,
	input: PolyAccountOwnTradesQuery,
	nowMs: number = Date.now(),
): Promise<PolyAccountOwnTradesResponse> {
	const { sinceMs, untilMs } = resolveOwnTradesWindow(input, nowMs);
	const since = new Date(sinceMs);
	const until = new Date(untilMs);
	const cursor =
		input.cursor !== undefined ? decodeOwnTradesCursor(input.cursor) : null;
	if (input.cursor !== undefined && cursor === null)
		throw new InvalidOwnTradesCursorError();

	await tx.execute(
		sql`SET LOCAL statement_timeout = ${sql.raw(`'${STATEMENT_TIMEOUT_MS}ms'`)}`,
	);

	// Stored ids are canonical (CONDITION_ID_IS_CANONICAL); a filter that does
	// not normalize matches no stored row.
	const conditionId =
		input.condition_id !== undefined
			? normalizeOwnTradeConditionId(input.condition_id)
			: undefined;
	const conditionFilter =
		input.condition_id === undefined
			? sql``
			: conditionId === null
				? sql`AND false`
				: sql`AND t.condition_id = ${conditionId}`;
	const cursorFilter = cursor
		? sql`AND (t.match_time, t.venue_trade_id, t.order_id) > (${new Date(cursor.matchTimeMs).toISOString()}::timestamptz, ${cursor.tradeId}, ${cursor.orderId})`
		: sql``;
	const fetched = rowsOf<TradeDbRow>(
		await tx.execute(sql`
			SELECT t.venue_trade_id, t.order_id, t.condition_id, t.token_id, t.side,
			       t.price::text AS price, t.shares::text AS shares,
			       t.fee_rate_bps::text AS fee_rate_bps, t.fee_usdc::text AS fee_usdc,
			       t.venue_fill_role, t.match_time, t.tx_hash,
			       t.algorithm_id, t.config_hash, t.correlation_id
			FROM poly_order_trades t
			WHERE t.billing_account_id = ${accountId}
			  AND t.match_time >= ${since.toISOString()}::timestamptz AND t.match_time < ${until.toISOString()}::timestamptz
			  ${conditionFilter}
			  ${cursorFilter}
			ORDER BY t.match_time, t.venue_trade_id, t.order_id
			LIMIT ${input.limit + 1}
		`),
	);
	const hasMore = fetched.length > input.limit;
	const page = hasMore ? fetched.slice(0, input.limit) : fetched;

	const orderIds = [...new Set(page.map((row) => row.order_id))];
	const completeByOrder = new Map<string, boolean>();
	if (orderIds.length > 0) {
		const orderList = sql.join(
			orderIds.map((id) => sql`${id}`),
			sql`, `,
		);
		const completeness = rowsOf<{ order_id: string; complete: boolean }>(
			await tx.execute(sql`
				SELECT f.order_id,
				       (COALESCE(f.shares, 0)::numeric(20, 8) = s.stored) AS complete
				FROM poly_copy_trade_fills f
				JOIN (
					SELECT order_id, SUM(shares)::numeric(20, 8) AS stored
					FROM poly_order_trades
					WHERE billing_account_id = ${accountId} AND order_id IN (${orderList})
					GROUP BY order_id
				) s ON s.order_id = f.order_id
				WHERE f.billing_account_id = ${accountId} AND f.order_id IN (${orderList})
			`),
		);
		for (const row of completeness)
			completeByOrder.set(row.order_id, row.complete === true);
	}

	const trades: PolyOwnTradeRow[] = page.map((row) => ({
		venue_trade_id: row.venue_trade_id,
		order_id: row.order_id,
		condition_id: row.condition_id,
		token_id: row.token_id,
		side: row.side === "SELL" ? "SELL" : "BUY",
		price: Number(row.price),
		shares: Number(row.shares),
		fee_rate_bps: numberOrNull(row.fee_rate_bps),
		fee_usdc: numberOrNull(row.fee_usdc),
		venue_fill_role: row.venue_fill_role === "taker" ? "taker" : "maker",
		match_time: new Date(row.match_time).toISOString(),
		tx_hash: row.tx_hash,
		algorithm_id: row.algorithm_id,
		config_hash: row.config_hash,
		correlation_id: row.correlation_id,
		order_complete: completeByOrder.get(row.order_id) === true,
	}));

	const unrecorded = rowsOf<{ n: number | string }>(
		await tx.execute(sql`
			SELECT count(*) AS n FROM (
				SELECT 1
				FROM poly_copy_trade_fills f
				WHERE f.billing_account_id = ${accountId}
				  AND f.mode = 'live'
				  AND f.order_id IS NOT NULL
				  AND f.observed_at >= ${since.toISOString()}::timestamptz AND f.observed_at < ${until.toISOString()}::timestamptz
				  AND COALESCE(f.shares, 0) > 0
				  AND NOT EXISTS (
				    SELECT 1 FROM poly_order_trades t
				    WHERE t.billing_account_id = f.billing_account_id AND t.order_id = f.order_id
				  )
				LIMIT ${OWN_TRADES_UNRECORDED_COUNT_CAP + 1}
			) capped
		`),
	);
	const rawCount = Number(unrecorded[0]?.n ?? 0);
	const capped = rawCount > OWN_TRADES_UNRECORDED_COUNT_CAP;
	const unrecordedCount = capped ? OWN_TRADES_UNRECORDED_COUNT_CAP : rawCount;

	const last = page[page.length - 1];
	const nextCursor =
		hasMore && last
			? encodeOwnTradesCursor({
					matchTimeMs: new Date(last.match_time).getTime(),
					tradeId: last.venue_trade_id,
					orderId: last.order_id,
				})
			: null;

	return {
		billing_account_id: accountId,
		since: since.toISOString(),
		until: until.toISOString(),
		trades,
		next_cursor: nextCursor,
		complete:
			!hasMore &&
			unrecordedCount === 0 &&
			trades.every((trade) => trade.order_complete),
		unrecorded_order_count: unrecordedCount,
		unrecorded_order_count_capped: capped,
	};
}
