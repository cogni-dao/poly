// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/capability-plane/copy-operations-handlers`
 * Purpose: App-local runtime binding for the two copy-operations account
 *   reads of task.1791070959 that outlive the copy-trade runtime (task.1791071283) —
 *   the recent-attempt tape and the inverted mirror-orders list. Joins each pure descriptor to its feature
 *   query, its error classifier, and the counts its terminal event carries.
 * Scope: Wiring only. No query, no authorization, no HTTP. Kept in its own
 *   module rather than appended to `handlers.ts` so this task's bindings and
 *   the seam task's bindings do not share a file.
 * Invariants:
 *   - NO_AUTHORIZATION_HERE — `executeAccountRead` owns the single decision.
 *   - ACCOUNT_IS_EXPLICIT — every binding forwards the executor's third
 *     argument, the account it already resolved and authorized. No handler
 *     re-derives a tenant. For the two `accountFrom: "input"` capabilities this
 *     is the same value the wire carried, so it is a tightening rather than a
 *     change; for `accountFrom: "principal"` it is the only correct source.
 *   - EXTRA_IS_COUNTS_ONLY — the `extra` builders emit cardinality and
 *     completeness flags, never account ids, wallet addresses, or cap values.
 *     A terminal event is not a data channel.
 *   - CLASSIFIERS_ARE_CALLER_ERRORS_ONLY — only an unparseable cursor or a
 *     future `captured_at` becomes a 400. Everything else stays a 500 so a
 *     genuine outage is never reported as the caller's fault.
 * Side-effects: none at module load; handlers do IO when invoked.
 * Links: task.1791070959, story.5004
 * @public
 */

import type {
  PolyAccountRecentAttemptsOwnerQuery,
  PolyAccountRecentAttemptsQuery,
  PolyAccountRecentAttemptsResponse,
  PolyCopyTradeOrdersInput,
  PolyCopyTradeOrdersOutput,
} from "@cogni/poly-node-contracts";

import {
  getRecentAttemptsForAccount,
  InvalidAttemptCapturedAtError,
  InvalidAttemptCursorError,
} from "@/features/wallet-analysis/server/copy-trade-attempts-read";
import { listCopyTradeOrdersForAccount } from "@/features/wallet-analysis/server/copy-trade-orders-read";

import type {
  AccountReadHandler,
  AccountReadStatus,
} from "./execute-account-read";

// ---------------------------------------------------------------------------
// Recent attempts
// ---------------------------------------------------------------------------

export const recentAttemptsAccountReadHandler: AccountReadHandler<
  PolyAccountRecentAttemptsQuery,
  PolyAccountRecentAttemptsResponse
> = (tx, input, accountId) => getRecentAttemptsForAccount(tx, input, accountId);

/** Owner transport supplies the authorized account instead of accepting it on wire. */
export const recentAttemptsOwnerAccountReadHandler: AccountReadHandler<
  PolyAccountRecentAttemptsOwnerQuery,
  PolyAccountRecentAttemptsResponse
> = (tx, input, accountId) =>
  getRecentAttemptsForAccount(
    tx,
    { ...input, billing_account_id: accountId },
    accountId,
  );

/**
 * An unparseable cursor or a future `captured_at` is a caller problem. The
 * executor renders both as the 400 a hand-written route would have raised.
 */
export function classifyRecentAttemptsError(
  error: unknown,
): "invalid_input" | undefined {
  return error instanceof InvalidAttemptCursorError ||
    error instanceof InvalidAttemptCapturedAtError
    ? "invalid_input"
    : undefined;
}

/** Tape counts, including the skip-rate signal this capability exists to expose. */
export function recentAttemptsExtra(context: {
  status: AccountReadStatus;
  input:
    | PolyAccountRecentAttemptsQuery
    | PolyAccountRecentAttemptsOwnerQuery
    | null;
  data: PolyAccountRecentAttemptsResponse | null;
}): Record<string, unknown> {
  const data = context.data;
  const base = context.input
    ? { modeFilter: context.input.mode, outcomeFilter: context.input.outcome }
    : {};
  if (context.status !== "ok" || !data) return base;
  const skipped = data.attempts.filter(
    (attempt) => attempt.decision.outcome === "skipped",
  ).length;
  return {
    ...base,
    attemptCount: data.attempts.length,
    skippedCount: skipped,
    placedCount: data.attempts.filter(
      (attempt) => attempt.decision.outcome === "placed",
    ).length,
    errorCount: data.attempts.filter(
      (attempt) => attempt.decision.outcome === "error",
    ).length,
    truncated: data.truncated,
    hasNextPage: data.next_cursor !== null,
    freshness: data.freshness.status,
    attemptsMissingLedgerRow: data.completeness.attempts_missing_ledger_row,
    complete: data.completeness.complete,
  };
}

// ---------------------------------------------------------------------------
// The inverted mirror-orders list
// ---------------------------------------------------------------------------

export const copyTradeOrdersAccountReadHandler: AccountReadHandler<
  PolyCopyTradeOrdersInput,
  PolyCopyTradeOrdersOutput
> = (tx, input, accountId) =>
  listCopyTradeOrdersForAccount(tx, input, accountId);

export function copyTradeOrdersExtra(context: {
  status: AccountReadStatus;
  input: PolyCopyTradeOrdersInput | null;
  data: PolyCopyTradeOrdersOutput | null;
}): Record<string, unknown> {
  return {
    ...(context.input?.status !== undefined
      ? { statusFilter: context.input.status }
      : {}),
    ordersCount:
      context.status === "ok" && context.data ? context.data.orders.length : 0,
  };
}
