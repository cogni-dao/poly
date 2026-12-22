// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/maker-order-lifecycle-read`
 * Purpose: Saved-facts read behind `poly.account.maker-order-lifecycle.v1` (task.1791071199).
 * Scope: Reads `poly_copy_trade_fills` for the authorized account, live mode, one algorithm:
 *   one row per placed order. No venue call, no join, no write (SAVED_FACTS_ONLY).
 * Invariants:
 *   - ACCOUNT_IS_EXPLICIT: every statement filters by the authorized `accountId`, never the wire value.
 *   - BOUNDED_READ: window at most 7 days, `limit` at most 200, keyset cursor on
 *     `(observed_at, order_id)` through `poly_copy_trade_fills_billing_observed_idx`.
 *   - SCALAR_KEYS_ONLY: only the needed `attributes` keys are selected, never the whole jsonb.
 *   - ORDER_ROWS_ONLY: rows with no order id are a capped count, never listed.
 * Side-effects: IO (database reads inside the caller's transaction)
 * Links: work/items/task.1791071199, hub paper-metric-set (c), data-research skill
 * @internal
 */

import {
	POLY_MAKER_ORDER_LIFECYCLE_MAX_WINDOW_DAYS,
	type PolyAccountMakerOrderLifecycleQuery,
	type PolyAccountMakerOrderLifecycleResponse,
	type PolyMakerOrderLifecycleRow,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";
import { normalizeOwnTradeConditionId } from "@/features/trading";

export const MAKER_ORDER_LIFECYCLE_UNPLACED_COUNT_CAP = 1_000;

/** An undecodable `cursor` is a caller problem: the route and tool render it as 400 `invalid_query`. */
export class InvalidMakerOrderLifecycleCursorError extends Error {
	constructor() {
		super("invalid_cursor");
		this.name = "InvalidMakerOrderLifecycleCursorError";
	}
}

const STATEMENT_TIMEOUT_MS = 5_000;

export interface OrderDbRow {
	order_id: string;
	client_order_id: string;
	market_id: string;
	attr_condition_id: string | null;
	token_id: string | null;
	side: string | null;
	placement: string | null;
	quote_level: string | null;
	size_usdc: string | null;
	limit_price: string | null;
	ledger_shares: string | null;
	status: string;
	observed_at: Date | string;
	updated_at: Date | string;
	algorithm_id: string | null;
	algorithm_version_id: string | null;
	config_hash: string | null;
}

function rowsOf<T>(result: unknown): T[] {
	return Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);
}

export function encodeMakerOrderLifecycleCursor(cursor: {
	observedAtMs: number;
	orderId: string;
}): string {
	return Buffer.from(
		JSON.stringify([cursor.observedAtMs, cursor.orderId]),
	).toString("base64url");
}

export function decodeMakerOrderLifecycleCursor(
	raw: string,
): { observedAtMs: number; orderId: string } | null {
	try {
		const parsed: unknown = JSON.parse(
			Buffer.from(raw, "base64url").toString("utf8"),
		);
		if (
			Array.isArray(parsed) &&
			parsed.length === 2 &&
			typeof parsed[0] === "number" &&
			Number.isFinite(parsed[0]) &&
			typeof parsed[1] === "string"
		)
			return { observedAtMs: parsed[0], orderId: parsed[1] };
	} catch {
		// fall through
	}
	return null;
}

/** Resolve the window: `until` defaults to now, capped at `since` plus the maximum window. */
export function resolveMakerOrderLifecycleWindow(
	input: Pick<PolyAccountMakerOrderLifecycleQuery, "since" | "until">,
	nowMs: number,
): { sinceMs: number; untilMs: number } {
	const sinceMs = Date.parse(input.since);
	const maxUntil =
		sinceMs + POLY_MAKER_ORDER_LIFECYCLE_MAX_WINDOW_DAYS * 86_400_000;
	const untilMs =
		input.until !== undefined
			? Date.parse(input.until)
			: Math.min(Math.max(nowMs, sinceMs + 1), maxUntil);
	return { sinceMs, untilMs };
}

function numberOrNull(value: string | null): number | null {
	if (value === null || value === "") return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

/** `size_usdc / limit_price`, null unless both are stored and the price is positive. */
export function shareSizeOf(
	sizeUsdc: string | null,
	limitPrice: string | null,
): number | null {
	const usdc = numberOrNull(sizeUsdc);
	const price = numberOrNull(limitPrice);
	if (usdc === null || price === null || price <= 0) return null;
	return Math.round((usdc / price) * 1e8) / 1e8;
}

/** Pure: one ledger row shaped to the wire row. */
export function shapeMakerOrderLifecycleRow(
	row: OrderDbRow,
): PolyMakerOrderLifecycleRow {
	const level = numberOrNull(row.quote_level);
	return {
		order_id: row.order_id,
		client_order_id: row.client_order_id,
		condition_id: normalizeOwnTradeConditionId(
			row.attr_condition_id ?? row.market_id,
		),
		market_id: row.market_id,
		token_id: row.token_id,
		side: row.side === "BUY" ? "BUY" : row.side === "SELL" ? "SELL" : null,
		limit_price: numberOrNull(row.limit_price),
		size_shares: shareSizeOf(row.size_usdc, row.limit_price),
		ledger_filled_shares: numberOrNull(row.ledger_shares),
		placement: row.placement,
		quote_level: level !== null && Number.isInteger(level) ? level : null,
		status: row.status,
		observed_at: new Date(row.observed_at).toISOString(),
		updated_at: new Date(row.updated_at).toISOString(),
		algorithm_id: row.algorithm_id,
		algorithm_version_id: row.algorithm_version_id,
		decision_config_hash: row.config_hash,
	};
}

/** The one statement behind a page of orders; exported so a component test can EXPLAIN it. */
export function makerOrderLifecycleSelect(args: {
	accountId: string;
	algorithmId: string;
	since: Date;
	until: Date;
	cursor: { observedAtMs: number; orderId: string } | null;
	limit: number;
}) {
	const cursorFilter = args.cursor
		? sql`AND (f.observed_at, f.order_id) > (${new Date(args.cursor.observedAtMs).toISOString()}::timestamptz, ${args.cursor.orderId})`
		: sql``;
	return sql`
		SELECT f.order_id, f.client_order_id, f.market_id,
		       f.attributes->>'condition_id' AS attr_condition_id,
		       f.attributes->>'token_id' AS token_id,
		       f.attributes->>'side' AS side,
		       f.attributes->>'placement' AS placement,
		       f.attributes->>'quote_level' AS quote_level,
		       f.attributes->>'size_usdc' AS size_usdc,
		       f.attributes->>'limit_price' AS limit_price,
		       f.shares::text AS ledger_shares,
		       f.status, f.observed_at, f.updated_at,
		       f.algorithm_id, f.algorithm_version_id, f.config_hash
		FROM poly_copy_trade_fills f
		WHERE f.billing_account_id = ${args.accountId}
		  AND f.mode = 'live'
		  AND f.order_id IS NOT NULL
		  AND f.algorithm_id = ${args.algorithmId}
		  AND f.observed_at >= ${args.since.toISOString()}::timestamptz
		  AND f.observed_at < ${args.until.toISOString()}::timestamptz
		  ${cursorFilter}
		ORDER BY f.observed_at, f.order_id
		LIMIT ${args.limit}
	`;
}

/** Ledger rows of the window with no order id, counted to the cap. */
export function makerOrderLifecycleUnplacedSelect(args: {
	accountId: string;
	algorithmId: string;
	since: Date;
	until: Date;
}) {
	return sql`
		SELECT count(*) AS n FROM (
			SELECT 1
			FROM poly_copy_trade_fills f
			WHERE f.billing_account_id = ${args.accountId}
			  AND f.mode = 'live'
			  AND f.order_id IS NULL
			  AND f.algorithm_id = ${args.algorithmId}
			  AND f.observed_at >= ${args.since.toISOString()}::timestamptz
			  AND f.observed_at < ${args.until.toISOString()}::timestamptz
			LIMIT ${MAKER_ORDER_LIFECYCLE_UNPLACED_COUNT_CAP + 1}
		) capped
	`;
}

export async function getMakerOrderLifecycleForAccount(
	tx: AgentGrantTransaction,
	accountId: string,
	input: PolyAccountMakerOrderLifecycleQuery,
	nowMs: number = Date.now(),
): Promise<PolyAccountMakerOrderLifecycleResponse> {
	const { sinceMs, untilMs } = resolveMakerOrderLifecycleWindow(input, nowMs);
	const since = new Date(sinceMs);
	const until = new Date(untilMs);
	const cursor =
		input.cursor !== undefined
			? decodeMakerOrderLifecycleCursor(input.cursor)
			: null;
	if (input.cursor !== undefined && cursor === null)
		throw new InvalidMakerOrderLifecycleCursorError();

	await tx.execute(
		sql`SET LOCAL statement_timeout = ${sql.raw(`'${STATEMENT_TIMEOUT_MS}ms'`)}`,
	);

	const fetched = rowsOf<OrderDbRow>(
		await tx.execute(
			makerOrderLifecycleSelect({
				accountId,
				algorithmId: input.algorithm_id,
				since,
				until,
				cursor,
				limit: input.limit + 1,
			}),
		),
	);
	const hasMore = fetched.length > input.limit;
	const page = hasMore ? fetched.slice(0, input.limit) : fetched;
	const orders = page.map(shapeMakerOrderLifecycleRow);

	const unplaced = rowsOf<{ n: number | string }>(
		await tx.execute(
			makerOrderLifecycleUnplacedSelect({
				accountId,
				algorithmId: input.algorithm_id,
				since,
				until,
			}),
		),
	);
	const rawCount = Number(unplaced[0]?.n ?? 0);
	const capped = rawCount > MAKER_ORDER_LIFECYCLE_UNPLACED_COUNT_CAP;

	const last = page[page.length - 1];
	return {
		billing_account_id: accountId,
		algorithm_id: input.algorithm_id,
		since: since.toISOString(),
		until: until.toISOString(),
		orders,
		next_cursor:
			hasMore && last
				? encodeMakerOrderLifecycleCursor({
						observedAtMs: new Date(last.observed_at).getTime(),
						orderId: last.order_id,
					})
				: null,
		complete: !hasMore,
		unplaced_row_count: capped
			? MAKER_ORDER_LIFECYCLE_UNPLACED_COUNT_CAP
			: rawCount,
		unplaced_row_count_capped: capped,
	};
}
