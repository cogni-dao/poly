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
import { sql } from "drizzle-orm";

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
    OR (${polyCopyTradeFills.attributes}->'final_order_observation'->>'source' = 'venue_cancel'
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

/** Accounting ownership survives terminal status and position lifecycle. */
export const pendingFillAccounting = sql`(${polyCopyTradeFills.attributes}->'fill_accounting_pending' IS NOT NULL AND ${polyCopyTradeFills.attributes}->'fill_accounting_pending' <> 'null'::jsonb)`;

export const unresolvedOrder = sql`(${pendingFillAccounting} OR (NOT COALESCE(${nonExecutionProven}, false) AND (
  ${polyCopyTradeFills.status} IN ('pending','open','partial','error')
  OR (${polyCopyTradeFills.status} = 'canceled' AND NOT COALESCE(${finalCancellationProven}, false))
)))`;

// The original maker (1ff6ab34e) stored the executor's pre-dispatch
// authorize_denied code without a proof object. Freeze this compatibility
// read at the introduction of structured refusals (36f73a384). Never age
// out unknown orders or infer a refusal from a modern error label.
const legacyMakerRefusal = sql`(
  ${polyCopyTradeFills.algorithmId} = 'poly.market-maker.two-sided'
  AND ${polyCopyTradeFills.status} = 'error'
  AND ${polyCopyTradeFills.createdAt} < timestamptz '2026-12-15 00:23:58+00'
  AND ${polyCopyTradeFills.updatedAt} < timestamptz '2026-12-15 00:23:58+00'
  AND ${polyCopyTradeFills.attributes} @> '{"side":"BUY","placement":"limit","error":"authorize_denied"}'::jsonb
  AND NULLIF(${polyCopyTradeFills.attributes}->>'quote_level','') IS NOT NULL
  AND NULLIF(${polyCopyTradeFills.attributes}->>'token_id','') IS NOT NULL
  AND ${polyCopyTradeFills.marketId} = 'prediction-market:polymarket:' || NULLIF(${polyCopyTradeFills.attributes}->>'condition_id','')
  AND ${polyCopyTradeFills.shares} IS NULL AND ${polyCopyTradeFills.price} IS NULL
  AND ${polyCopyTradeFills.feesUsdc} IS NULL AND ${polyCopyTradeFills.positionLifecycle} IS NULL
  AND NOT (${polyCopyTradeFills.attributes} ?| ARRAY['filled_size_usdc','fill_accounting_pending',
    'final_order_observation','non_execution_proof','transaction_hash'])
)`;

// A transport error or a local cancel cannot prove the venue rejected a submission.
export const unidentifiedLiveOrder = sql`(${polyCopyTradeFills.mode} = 'live' AND ${polyCopyTradeFills.orderId} IS NULL AND ${unresolvedOrder} AND NOT COALESCE(${legacyMakerRefusal},false))`;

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
