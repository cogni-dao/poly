// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/maker-execution-health-reader`
 * Purpose: App-role RLS-scoped Postgres reader behind `poly.maker-execution-health@1`
 *   (task.1791071281, bug.5337): one bounded aggregate statement over `poly_copy_trade_fills`
 *   as `NODE_AI_PRINCIPAL_ID`.
 * Scope: SQL and time bounds only; `maker-execution-health-calculator.ts` owns parsing,
 *   refusal ordering, and ratio math.
 * Invariants:
 *   - METRIC_READS_NEED_A_GRANT: runs on `getAppDb()` inside `withTenantScope` as
 *     `NODE_AI_PRINCIPAL_ID`, never `serviceDb`. Calls `agent_has_scope($1, 'account:read')`
 *     (migration 0093) — the exact same SECURITY INVOKER predicate used by
 *     `poly_copy_trade_fills_select` RLS — directly in SQL to honor the
 *     `bootstrap/capabilities` boundary (`must_not_import: ["features"]`) while
 *     distinguishing denied accounts (`has_grant = false`) from empty windows.
 *   - ONE_STATEMENT: single CTE aggregate returning exactly 1 row over
 *     `poly_copy_trade_fills_billing_observed_idx`.
 *   - BOUNDED_ACQUIRE_AND_RUN: sets `SET LOCAL statement_timeout = '2s'` inside the
 *     transaction and races a 2.5 s client acquire-and-run timer plus the engine's
 *     `AbortSignal`. Any timeout, abort, pool exhaustion (53300), or 57014 rejects.
 * Side-effects: one short read transaction on the app pool per call.
 * Links: src/bootstrap/capabilities/maker-execution-health-calculator.ts,
 *   src/adapters/server/db/migrations/0093_account_grants_one_plane.sql,
 *   work/items/task.1791071281
 * @internal
 */

import { type Database, withTenantScope } from "@cogni/db-client";
import { toUserId, userActor } from "@cogni/ids";
import { sql } from "drizzle-orm";
import type { MakerExecutionHealthReader } from "./maker-execution-health-calculator";
import { NODE_AI_PRINCIPAL_ID } from "./market-delta-node-ai-reader";

/** Client-side bound on acquire plus run; above the 2 s server `statement_timeout`. */
export const MAKER_EXECUTION_HEALTH_READ_TIMEOUT_MS = 2_500;

function readError(name: string): Error {
	const error = new Error(name);
	error.name = name;
	return error;
}

export function createNodeAiMakerExecutionHealthReader(deps: {
	/** The APP-role handle (`getAppDb`); never the service handle. */
	readonly db: () => Database;
	/** Test seam. */
	readonly timeoutMs?: number;
}): MakerExecutionHealthReader {
	const timeoutMs = deps.timeoutMs ?? MAKER_EXECUTION_HEALTH_READ_TIMEOUT_MS;
	return async ({
		billingAccountId,
		algorithmId,
		mode,
		windowStart,
		windowEnd,
		signal,
	}) => {
		const startIso = windowStart.toISOString();
		const endIso = windowEnd.toISOString();
		let abandoned = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onAbort: (() => void) | undefined;

		const work = withTenantScope(
			deps.db(),
			userActor(toUserId(NODE_AI_PRINCIPAL_ID)),
			async (tx) => {
				if (abandoned) throw readError("maker_execution_health_read_abandoned");
				await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
				if (abandoned) throw readError("maker_execution_health_read_abandoned");
				return tx.execute(sql`
					WITH auth AS (
						SELECT agent_has_scope(${billingAccountId}, 'account:read') AS has_grant
					),
					scoped AS (
						SELECT
							f.status,
							f.shares,
							f.attributes
						FROM poly_copy_trade_fills f
						WHERE (SELECT has_grant FROM auth)
							AND f.billing_account_id = ${billingAccountId}
							AND f.algorithm_id = ${algorithmId}
							AND f.mode = ${mode}
							AND f.observed_at >= ${startIso}::timestamptz
							AND f.observed_at < ${endIso}::timestamptz
							AND f.order_id IS NOT NULL
					),
					parsed AS (
						SELECT
							(COALESCE(shares, 0) > 0 OR status IN ('filled', 'partial')) AS is_filled,
							(attributes->>'placement' = 'limit') AS is_limit_quote,
							(attributes->>'placement' IS NULL OR attributes->>'placement' = '') AS is_missing_placement,
							(attributes->>'placement' IS NOT NULL AND attributes->>'placement' <> '' AND attributes->>'placement' <> 'limit') AS is_non_limit,
							CASE
								WHEN jsonb_typeof(attributes->'limit_price') = 'number'
									THEN (attributes->>'limit_price')::numeric
								WHEN jsonb_typeof(attributes->'limit_price') = 'string'
									AND (attributes->>'limit_price') ~ '^[0-9]+(\\.[0-9]+)?$'
									THEN (attributes->>'limit_price')::numeric
								ELSE NULL
							END AS limit_price_num,
							(attributes->'pending_fill' IS NOT NULL) AS has_pending_fill,
							(COALESCE(attributes->>'cancel_pending_fill_accounting', '') = 'true') AS has_cancel_pending_flag
						FROM scoped
					)
					SELECT
						(SELECT has_grant FROM auth) AS has_grant,
						COUNT(*)::integer AS placed_orders,
						COUNT(*) FILTER (WHERE is_missing_placement)::integer AS missing_placement_orders,
						COUNT(*) FILTER (WHERE is_non_limit)::integer AS non_limit_placed_orders,
						COUNT(*) FILTER (WHERE is_limit_quote)::integer AS placed_quote_orders,
						COUNT(*) FILTER (WHERE is_limit_quote AND limit_price_num IS NULL)::integer AS missing_limit_price_orders,
						COUNT(*) FILTER (
							WHERE is_limit_quote
								AND limit_price_num IS NOT NULL
								AND (limit_price_num <= 0 OR limit_price_num >= 1)
						)::integer AS out_of_range_price_orders,
						COUNT(*) FILTER (
							WHERE is_limit_quote
								AND limit_price_num IS NOT NULL
								AND limit_price_num > 0
								AND limit_price_num < 1
								AND ABS(ROUND(limit_price_num * 100, 0) - (limit_price_num * 100)) > 0.000001
						)::integer AS subcent_quote_orders,
						COUNT(*) FILTER (WHERE is_limit_quote AND is_filled)::integer AS settled_filled_orders,
						COUNT(*) FILTER (WHERE is_limit_quote AND is_filled AND has_pending_fill)::integer AS settled_pending_fill_orders,
						COUNT(*) FILTER (WHERE is_limit_quote AND is_filled AND has_cancel_pending_flag)::integer AS settled_cancel_pending_flag_orders,
						COUNT(*) FILTER (WHERE is_limit_quote AND NOT is_filled AND (has_pending_fill OR has_cancel_pending_flag))::integer AS pending_unsettled_orders,
						COUNT(*) FILTER (WHERE is_limit_quote AND NOT is_filled AND has_cancel_pending_flag AND NOT has_pending_fill)::integer AS flag_only_unsettled_orders,
						COUNT(*) FILTER (WHERE is_limit_quote AND (is_filled OR has_pending_fill OR has_cancel_pending_flag))::integer AS matched_or_filled_orders,
						COUNT(*) FILTER (WHERE is_limit_quote AND (has_pending_fill OR has_cancel_pending_flag))::integer AS cancel_pending_orders
					FROM parsed
				`);
			},
		);
		const bound = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				abandoned = true;
				reject(readError("maker_execution_health_read_timeout"));
			}, timeoutMs);
			timer.unref?.();
			if (signal) {
				onAbort = () => {
					abandoned = true;
					reject(readError("maker_execution_health_read_aborted"));
				};
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
			}
		});
		// A query that loses the race must not become an unhandled rejection.
		work.catch(() => undefined);
		try {
			return await Promise.race([work, bound]);
		} finally {
			if (timer) clearTimeout(timer);
			if (signal && onAbort) signal.removeEventListener("abort", onAbort);
		}
	};
}
