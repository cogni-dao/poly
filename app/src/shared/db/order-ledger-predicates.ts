// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@shared/db/order-ledger-predicates`
 * Purpose: Canonical SQL order-reservation and resting-order predicates over
 *   `poly_copy_trade_fills`, shared by `@features/trading/order-ledger` and
 *   `@features/wallet-analysis/server/maker-ledger-snapshot-read` without
 *   cross-feature imports.
 * Scope: Pure Drizzle SQL expression fragments over `@cogni/db-schema/copy-trade`.
 *   No DB queries, no IO.
 * @public
 */

import { polyCopyTradeFills } from "@cogni/db-schema/copy-trade";
import { and, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

export const nonTerminalPositionLifecycle = sql`(${polyCopyTradeFills.positionLifecycle} IS NULL OR ${polyCopyTradeFills.positionLifecycle} NOT IN ('closed','redeemed','loser','dust','abandoned'))`;
export const activeRestingPositionLifecycle = sql`(${polyCopyTradeFills.positionLifecycle} IS NULL OR ${polyCopyTradeFills.positionLifecycle} IN ('unresolved','open','closing'))`;
export const notPositionTerminal = nonTerminalPositionLifecycle;
export const activeRestingPosition = sql`${activeRestingPositionLifecycle} AND ${polyCopyTradeFills.attributes}->>'closed_at' IS NULL`;

export const intendedReservation = sql`CASE
  WHEN COALESCE(${polyCopyTradeFills.attributes}->>'size_usdc', 'missing_intent')::numeric > 0
    THEN COALESCE(${polyCopyTradeFills.attributes}->>'size_usdc', 'missing_intent')::numeric
  ELSE ('invalid_intent_' || ${polyCopyTradeFills.clientOrderId})::numeric END`;

export const acceptedReservation = sql`CASE
  WHEN COALESCE(${polyCopyTradeFills.attributes}->>'filled_size_usdc', '0')::numeric >= 0
    THEN COALESCE(${polyCopyTradeFills.attributes}->>'filled_size_usdc', '0')::numeric
  ELSE ('invalid_fill_' || ${polyCopyTradeFills.clientOrderId})::numeric END`;

export const nonExecutionProven = sql`(
  ${polyCopyTradeFills.orderId} IS NULL AND ${acceptedReservation} = 0
  AND COALESCE(${polyCopyTradeFills.shares}, 0) <= 0
  AND ${polyCopyTradeFills.status} IN ('pending','error','canceled')
  AND ${polyCopyTradeFills.attributes}->'non_execution_proof'->>'source'
    IN ('executor_authorize_denied','pre_dispatch_retirement','venue_explicit_rejection')
  AND NULLIF(${polyCopyTradeFills.attributes}->'non_execution_proof'->>'observed_at', '') IS NOT NULL
  AND NULLIF(${polyCopyTradeFills.attributes}->'non_execution_proof'->>'reason', '') IS NOT NULL
)`;

export const finalCancellationCost = sql`CASE
  WHEN ${polyCopyTradeFills.attributes}->'final_order_observation'->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$'
    THEN (${polyCopyTradeFills.attributes}->'final_order_observation'->>'filled_size_usdc')::numeric
  ELSE NULL END`;

export const finalCancellationProven = sql`(
  ${polyCopyTradeFills.orderId} IS NOT NULL
  AND ((${polyCopyTradeFills.attributes}->'final_order_observation'->>'source' = 'venue_get_order'
      AND ${polyCopyTradeFills.attributes}->'final_order_observation'->>'fill_evidence'
        IN ('explicit_zero_size_matched','clob_associated_trades','paper_order_receipt'))
    OR (${polyCopyTradeFills.attributes}->'final_order_observation'->>'source' = 'venue_trade_history'
      AND ${polyCopyTradeFills.attributes}->'final_order_observation'->>'fill_evidence' = 'clob_order_trades_zero')
    OR (${polyCopyTradeFills.attributes}->'final_order_observation'->>'source' IN ('venue_cancel','paper_simulator_lost','read_unavailable')
      AND ${polyCopyTradeFills.attributes}->'final_order_observation'->>'fill_evidence' = 'paper_order_receipt'))
  AND ${polyCopyTradeFills.attributes}->'final_order_observation'->>'order_id' = ${polyCopyTradeFills.orderId}
  AND ${polyCopyTradeFills.attributes}->'final_order_observation'->>'status' = 'canceled'
  AND (
    (${polyCopyTradeFills.attributes}->'final_order_observation'->>'fill_evidence' = 'explicit_zero_size_matched'
      AND ${finalCancellationCost} = 0)
    OR (${polyCopyTradeFills.attributes}->'final_order_observation'->>'fill_evidence' = 'clob_order_trades_zero'
      AND ${finalCancellationCost} = 0)
    OR (${polyCopyTradeFills.attributes}->'final_order_observation'->>'fill_evidence' = 'clob_associated_trades'
      AND ${finalCancellationCost} > 0)
    OR (${polyCopyTradeFills.attributes}->'final_order_observation'->>'fill_evidence' = 'paper_order_receipt'
      AND ${polyCopyTradeFills.mode} = 'paper')
  )
  AND NULLIF(${polyCopyTradeFills.attributes}->'final_order_observation'->>'observed_at', '') IS NOT NULL
  AND ${finalCancellationCost} >= ${acceptedReservation}
  AND (COALESCE(${polyCopyTradeFills.shares}, 0) <= 0 OR (${acceptedReservation} > 0
    AND ${finalCancellationCost} > 0))
)`;

export const unresolvedOrder = sql`NOT COALESCE(${nonExecutionProven}, false) AND (
  ${polyCopyTradeFills.status} IN ('pending','open','partial','error')
  OR (${polyCopyTradeFills.status} = 'canceled' AND NOT COALESCE(${finalCancellationProven}, false))
)`;

export const restingOrder = sql`${polyCopyTradeFills.status} IN ('pending','open','partial') AND ${unresolvedOrder}`;

export const pendingCutoffSql = sql`(${polyCopyTradeFills.orderId} IS NOT NULL OR (${polyCopyTradeFills.status} = 'pending' AND ${polyCopyTradeFills.createdAt} >= now() - interval '5 minutes'))`;

/**
 * bug.5162 — Canonical NULL-safe predicate for live fills missing fee provenance.
 * Must stay textually identical to `poly_copy_trade_fills_fee_provenance_missing_idx`
 * in `packages/db-schema/src/copy-trade.ts` so Postgres uses the partial index.
 */
export const missingLiveFillFeeProvenance = sql`${polyCopyTradeFills.mode} = 'live'
  AND ${polyCopyTradeFills.orderId} IS NOT NULL
  AND ${polyCopyTradeFills.shares} > 0
  AND COALESCE(${polyCopyTradeFills.feesUsdc}, 0) <= 0
  AND COALESCE(${polyCopyTradeFills.attributes}->>'post_only', '') <> 'true'
  AND COALESCE(${polyCopyTradeFills.attributes}->>'fee_provenance_exhausted', '') <> 'true'
  AND (COALESCE(${polyCopyTradeFills.attributes}->>'fee_provenance_source', '') <> 'clob_associated_trades'
    OR COALESCE(${polyCopyTradeFills.attributes}->>'venue_fill_role', '') NOT IN ('maker', 'taker', 'mixed'))`;

const ISO_8601_UTC_REGEX =
	"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$";

/**
 * bug.5162 — Guarded retry-readiness predicate over `attributes.fee_provenance_next_retry_at`.
 * Invalid or non-UTC strings are treated as ready so a corrupted stamp never wedges recovery.
 */
export function feeProvenanceRetryReadySql(nowIso: string) {
	return sql`CASE
    WHEN NULLIF(${polyCopyTradeFills.attributes}->>'fee_provenance_next_retry_at', '') ~ ${ISO_8601_UTC_REGEX}
    THEN (${polyCopyTradeFills.attributes}->>'fee_provenance_next_retry_at')::timestamptz <= ${nowIso}::timestamptz
    ELSE true
  END`;
}

/** The last time the reconciler (or a write) touched a ledger row; the reconciler reads the stalest first. */
export const reconcileAttemptAt = sql`GREATEST(${polyCopyTradeFills.updatedAt}, COALESCE(${polyCopyTradeFills.syncedAt}, ${polyCopyTradeFills.createdAt}))`;

/** A row is read by the reconciler only once it has been untouched this long. */
export const RECONCILE_OLDER_THAN_MS_DEFAULT = 30_000;
/** One reconciler pass reads at most this many rows. */
export const RECONCILE_LIMIT_DEFAULT = 200;

/**
 * task.1791071195 stage 1 - the ONE statement of the order reconciler's cross-tenant read of
 * unresolved orders. The ledger executes it and the `fills-unresolved-report` job runs
 * `EXPLAIN (FORMAT JSON)` over the same builder, so the explained plan cannot drift from the
 * executed statement. Not a gate: it only names what is read.
 */
export function buildUnresolvedOrdersQuery(
	db: PostgresJsDatabase<Record<string, unknown>>,
	opts?: { olderThanMs?: number | undefined; limit?: number | undefined },
) {
	const olderThanMs = opts?.olderThanMs ?? RECONCILE_OLDER_THAN_MS_DEFAULT;
	const limit = opts?.limit ?? RECONCILE_LIMIT_DEFAULT;
	return db
		.select()
		.from(polyCopyTradeFills)
		.where(
			and(
				unresolvedOrder,
				sql`${reconcileAttemptAt} < now() - make_interval(secs => ${olderThanMs} / 1000.0)`,
			),
		)
		.orderBy(
			// bug.5060 - rows with an exact venue order id are the only ones the
			// reconciler can resolve; never let permanently-unidentified rows
			// (no order_id) crowd them out of the bounded batch.
			sql`(${polyCopyTradeFills.orderId} IS NULL)`,
			reconcileAttemptAt,
			polyCopyTradeFills.createdAt,
			polyCopyTradeFills.clientOrderId,
		)
		.limit(limit);
}
