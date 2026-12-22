// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/trading/ledger-lifecycle`
 * Purpose: Pure lifecycle predicates over `poly_copy_trade_fills` rows. These
 *   helpers keep route/UI/order-ledger consumers from inventing different
 *   meanings for `status` plus JSON attributes while task.5006 promotes the
 *   durable lifecycle model into typed DB state.
 * Scope: Pure functions only. No DB, app, bootstrap, CLOB, or copy-trade imports.
 * Invariants:
 *   - POSITION_LIFECYCLE_IS_AUTHORITY: `position_lifecycle`, not JSON
 *     timestamp metadata, decides whether an asset row is terminal.
 *   - ORDER_STATUS_IS_NOT_POSITION_STATE: `status` is CLOB/order state; helper
 *     predicates compose it with typed lifecycle when answering
 *     position/resting questions.
 * Side-effects: none
 * Links: task.5006, bug.5001
 * @public
 */

import type {
  OrderReceipt,
  PaperSimulatorLost,
} from "@cogni/poly-market-provider";

import type {
  LedgerPositionLifecycle,
  LedgerRow,
  LedgerStatus,
  UpdateStatusInput,
  VenueTradeHistoryFinalObservation,
} from "./order-ledger.types";

export const RESTING_LEDGER_STATUSES = [
  "pending",
  "open",
  "partial",
] as const satisfies readonly LedgerStatus[];

export const POSITION_LEDGER_STATUSES = [
  "open",
  "filled",
  "partial",
] as const satisfies readonly LedgerStatus[];

export const TERMINAL_LEDGER_POSITION_LIFECYCLES = [
  "closed",
  "redeemed",
  "loser",
  "dust",
  "abandoned",
] as const satisfies readonly LedgerPositionLifecycle[];

const positionStatuses = new Set<LedgerStatus>(POSITION_LEDGER_STATUSES);
const terminalPositionLifecycles = new Set<LedgerPositionLifecycle>(TERMINAL_LEDGER_POSITION_LIFECYCLES);

export function readLedgerString(row: LedgerRow, key: string): string {
  const value = row.attributes?.[key];
  return typeof value === "string" ? value : "";
}

export function readLedgerNullableString(
  row: LedgerRow,
	key: string,
): string | null {
  const value = readLedgerString(row, key);
  return value.length > 0 ? value : null;
}

export function readLedgerNumber(row: LedgerRow, key: string): number {
  const value = row.attributes?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function isLedgerPositionClosed(row: LedgerRow): boolean {
  return (
    row.position_lifecycle !== null &&
    terminalPositionLifecycles.has(row.position_lifecycle)
  );
}

export function readLedgerPositionLifecycle(
	row: LedgerRow,
): LedgerPositionLifecycle | null {
  return row.position_lifecycle;
}

/** An unresolved request survives every holding lifecycle transition. */
export function isLedgerRestingOrder(row: LedgerRow): boolean {
  if (ledgerNonExecutionProven(row)) return false;
  if (row.status === "filled") return false;
  if (row.status === "canceled") return ledgerFinalCancellationUsdc(row) === null;
  return true;
}

export function isLedgerPositionStatus(row: LedgerRow): boolean {
  return positionStatuses.has(row.status);
}

export function ledgerExecutedUsdc(row: LedgerRow): number {
  const filled = readLedgerNumber(row, "filled_size_usdc");
  if (filled > 0) return filled;
  if (row.status === "filled" || row.status === "partial") {
    return readLedgerNumber(row, "size_usdc");
  }
  return 0;
}

export function ledgerCurrentValue(row: LedgerRow): number {
  if (isLedgerPositionClosed(row)) return 0;
  return ledgerExecutedUsdc(row);
}

export function ledgerRemainingUsdc(row: LedgerRow): number {
  return Math.max(
    0,
    readLedgerNumber(row, "size_usdc") -
			readLedgerNumber(row, "filled_size_usdc"),
  );
}

export function ledgerHasPositionExposure(row: LedgerRow): boolean {
  return ledgerCurrentValue(row) > 0;
}

export function shouldCountLedgerTrade(row: LedgerRow): boolean {
  if (row.status === "pending" || row.status === "open") {
    return ledgerExecutedUsdc(row) > 0;
  }
  return ledgerExecutedUsdc(row) > 0;
}

export function shouldCountLedgerMarketIntent(row: LedgerRow): boolean {
  return isLedgerRestingOrder(row) || !isLedgerPositionClosed(row);
}

function reservationNumber(value: unknown, fallback?: number): number {
  if (value === undefined || value === null) return fallback ?? Number.POSITIVE_INFINITY;
  if ((typeof value !== "number" && typeof value !== "string") ||
      (typeof value === "string" && value.trim() === "")) return Number.POSITIVE_INFINITY;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : Number.POSITIVE_INFINITY;
}

function ledgerNonExecutionProven(row: LedgerRow): boolean {
  const proof = row.attributes?.non_execution_proof as Record<string, unknown> | undefined;
  return !row.order_id && !(row.executed_shares !== undefined &&
      (!Number.isFinite(row.executed_shares) || row.executed_shares > 0)) &&
    reservationNumber(row.attributes?.filled_size_usdc, 0) === 0 &&
    ["pending", "error", "canceled"].includes(row.status) && !!proof &&
    ["executor_authorize_denied", "pre_dispatch_retirement", "venue_explicit_rejection"].includes(String(proof.source)) &&
    typeof proof.observed_at === "string" && proof.observed_at.length > 0 &&
    typeof proof.reason === "string" && proof.reason.length > 0;
}

/** Conservative order envelope until final accounting; a finished order counts
 * only its still-held execution. Mirrors reservedIntentUsdc in order-ledger.ts. */
export function ledgerCountedIntentUsdc(row: LedgerRow): number {
  if (ledgerNonExecutionProven(row)) return 0;
  const filled = reservationNumber(row.attributes?.filled_size_usdc, 0);
  if (isLedgerRestingOrder(row)) {
    const intended = reservationNumber(row.attributes?.size_usdc);
    return intended > 0 ? Math.max(filled, intended) : Number.POSITIVE_INFINITY;
  }
  if (!shouldCountLedgerMarketIntent(row)) return 0;
  const final = ledgerFinalCancellationUsdc(row);
  if (final !== null) return final;
  return filled > 0 ? filled : reservationNumber(row.attributes?.size_usdc);
}

/** Validated terminal cost only; null means the order reservation is unknown. */
export function ledgerFinalCancellationUsdc(row: Pick<LedgerRow, "mode" | "order_id" | "status" | "attributes" | "executed_shares">): number | null {
  const numeric = reservationNumber;
	const filled = numeric(row.attributes?.filled_size_usdc, 0);
	const hasAcceptedShares = row.executed_shares !== undefined &&
		(!Number.isFinite(row.executed_shares) || row.executed_shares > 0);
	const final = row.attributes?.final_order_observation as
		| Record<string, unknown>
		| undefined;
	if (
		row.status === "canceled" &&
    (!hasAcceptedShares || (filled > 0 && numeric(final?.filled_size_usdc) > 0)) &&
		row.order_id &&
		final &&
		((final.source === "venue_get_order" &&
			[
				"explicit_zero_size_matched",
				"clob_associated_trades",
				"paper_order_receipt",
			].includes(String(final.fill_evidence))) ||
			(final.source === "venue_trade_history" &&
				final.fill_evidence === "clob_order_trades_zero") ||
			((final.source === "venue_cancel" ||
				final.source === "paper_simulator_lost" ||
				final.source === "read_unavailable") &&
				final.fill_evidence === "paper_order_receipt" &&
				row.mode === "paper")) &&
		final.order_id === row.order_id &&
		final.status === "canceled" &&
		typeof final.observed_at === "string" &&
		final.observed_at.length > 0 &&
		final.filled_size_usdc !== undefined &&
		final.filled_size_usdc !== null &&
    (typeof final.filled_size_usdc !== "string" || /^[0-9]+(?:\.[0-9]+)?$/.test(final.filled_size_usdc)) &&
    Number.isFinite(numeric(final.filled_size_usdc)) && Number.isFinite(filled) &&
    numeric(final.filled_size_usdc) >= filled &&
    ((final.fill_evidence === "explicit_zero_size_matched" && numeric(final.filled_size_usdc) === 0) ||
      (final.fill_evidence === "clob_order_trades_zero" && numeric(final.filled_size_usdc) === 0) ||
      (final.fill_evidence === "clob_associated_trades" && numeric(final.filled_size_usdc) > 0) ||
      (final.fill_evidence === "paper_order_receipt" && row.mode === "paper"))
	) {
		return Math.max(filled, numeric(final.filled_size_usdc));
  }
	return null;
}

/** A local cancellation acknowledgement is insufficient: use the exact
 * authenticated order's final cumulative observation, with explicit evidence. */
export function finalCancellationObservation(
	row: Pick<LedgerRow, "mode" | "order_id">,
	receipt: OrderReceipt,
	observedAt: string,
): UpdateStatusInput["final_order_observation"] {
	if (receipt.status !== "canceled" || receipt.order_id !== row.order_id)
		return undefined;
	const cost = receipt.filled_size_usdc;
	if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0)
		return undefined;
	const matched = receipt.attributes?.sizeMatched;
	const explicitZero =
		(typeof matched === "number" ||
			(typeof matched === "string" && /^[0-9]+(?:\.[0-9]+)?$/.test(matched))) &&
		Number.isFinite(Number(matched)) &&
		Number(matched) === 0;
	const shares = receipt.total_shares;
  if (cost === 0 && shares !== undefined && shares !== 0) return undefined;
	const price = receipt.fill_price;
	const coherentFill =
		typeof shares === "number" &&
		Number.isFinite(shares) &&
		shares > 0 &&
		typeof price === "number" &&
		Number.isFinite(price) &&
		price > 0 &&
		cost > 0 &&
		Math.abs(shares * price - cost) <= Math.max(0.000001, cost * 0.000001);
	const evidence =
		(row.mode === "paper" && (receipt.attributes?.realizedFillSource === undefined || receipt.attributes?.realizedFillSource === "paper_order_receipt")) && (cost === 0 || coherentFill)
			? ("paper_order_receipt" as const)
			: cost === 0 && explicitZero
				? ("explicit_zero_size_matched" as const)
				: coherentFill &&
						receipt.attributes?.realizedFillSource === "clob_associated_trades"
					? ("clob_associated_trades" as const)
					: undefined;
	if (!evidence) return undefined;
	return {
		source: "venue_get_order",
		order_id: receipt.order_id,
		status: "canceled",
		filled_size_usdc: cost,
		observed_at: observedAt,
		fill_evidence: evidence,
	};
}

/**
 * bug.5135 (poly-order-lifecycle) — final zero-execution observation for an
 * order the venue answered not_found, after a complete authenticated CLOB
 * trade-history read attributed no trade to its exact order id. The caller
 * owns those two preconditions; this only shapes the saved evidence.
 */
export function tradeHistoryZeroObservation(
	orderId: string,
	observedAt: string,
): VenueTradeHistoryFinalObservation {
	return {
		source: "venue_trade_history",
		order_id: orderId,
		status: "canceled",
		filled_size_usdc: 0,
		observed_at: observedAt,
		fill_evidence: "clob_order_trades_zero",
	};
}

/** bug.5201 — `attributes.reason` for a paper row settled because its sidecar boot is gone. */
export const PAPER_SIMULATOR_LOST_REASON = "paper_simulator_lost";

/** bug.5262 — `attributes.reason` for a paper row settled because its read stayed unavailable. */
export const PAPER_READ_UNAVAILABLE_REASON = "paper_read_unavailable";

/**
 * Terminal write for a paper order that can no longer execute: settle the fill
 * already saved from its paper receipts (poly-order-lifecycle rule 4). Callers
 * own the proof: a closed market, or the sidecar's `simulatorLost` answer.
 * Null for a non-paper row or an incoherent saved fill; the row then stays
 * unresolved. Never raises the saved fill.
 */
export function paperSavedFillTerminal(
  row: Pick<LedgerRow, "mode" | "client_order_id" | "attributes" | "executed_shares">,
  orderId: string,
  observedAt: string,
  reason: string,
  simulatorLost?: PaperSimulatorLost,
  /** bug.5262: cancel said not found and the read stayed unavailable for this many passes. */
  readUnavailablePasses?: number,
): UpdateStatusInput | null {
  if (row.mode !== "paper") return null;
  const rawCost = row.attributes?.filled_size_usdc;
  const cost = rawCost === undefined || rawCost === null ? 0 : Number(rawCost);
  const shares = row.executed_shares ?? 0;
  if (
    !Number.isFinite(cost) ||
    cost < 0 ||
    !Number.isFinite(shares) ||
    shares < 0 ||
    cost > 0 !== shares > 0
  )
    return null;
  return {
    client_order_id: row.client_order_id,
    order_id: orderId,
    status: "canceled",
    filled_size_usdc: cost,
    ...(cost > 0
      ? {
          total_shares: shares,
          fill_price: cost / shares,
          realized_fill_source: "paper_order_receipt" as const,
        }
      : {}),
    reason,
    final_order_observation: simulatorLost
      ? {
          source: "paper_simulator_lost",
          order_id: orderId,
          status: "canceled",
          filled_size_usdc: cost,
          observed_at: observedAt,
          fill_evidence: "paper_order_receipt",
          issued_boot: simulatorLost.issuedBoot,
          current_boot: simulatorLost.currentBoot,
        }
      : readUnavailablePasses !== undefined
        ? {
            source: "read_unavailable",
            order_id: orderId,
            status: "canceled",
            filled_size_usdc: cost,
            observed_at: observedAt,
            fill_evidence: "paper_order_receipt",
            unreadable_passes: readUnavailablePasses,
          }
      : {
          source: "venue_get_order",
          order_id: orderId,
          status: "canceled",
          filled_size_usdc: cost,
          observed_at: observedAt,
          fill_evidence: "paper_order_receipt",
        },
  };
}
