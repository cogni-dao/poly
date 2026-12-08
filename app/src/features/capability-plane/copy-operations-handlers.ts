// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/capability-plane/copy-operations-handlers`
 * Purpose: App-local runtime binding for the three copy-operations account
 *   reads of task.1791070959 — copy setup, the recent-attempt tape, and the
 *   inverted mirror-orders list. Joins each pure descriptor to its feature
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
  PolyAccountCopySetupResponse,
  PolyAccountRecentAttemptsQuery,
  PolyAccountRecentAttemptsOwnerQuery,
  PolyAccountRecentAttemptsResponse,
  PolyAlgorithmImplementationRevision,
  PolyCopyTradeOrdersInput,
  PolyCopyTradeOrdersOutput,
} from "@cogni/poly-node-contracts";

import {
  type CopySetupReadBinding,
  getCopySetupForAccount,
} from "@/features/wallet-analysis/server/copy-setup-read";
import {
  getRecentAttemptsForAccount,
  InvalidAttemptCapturedAtError,
  InvalidAttemptCursorError,
} from "@/features/wallet-analysis/server/copy-trade-attempts-read";
import type { PositionMetadataReadDiagnostics } from "@/features/wallet-analysis/server/position-metadata-read";
import { listCopyTradeOrdersForAccount } from "@/features/wallet-analysis/server/copy-trade-orders-read";

import type {
  AccountReadHandler,
  AccountReadStatus,
} from "./execute-account-read";

// ---------------------------------------------------------------------------
// Capability 1 — copy setup
// ---------------------------------------------------------------------------

export function algorithmImplementationRevision(
  buildSha: string | undefined,
): PolyAlgorithmImplementationRevision {
  return buildSha
    ? { status: "available", build_sha: buildSha }
    : { status: "unavailable", reason: "app_build_sha_not_set" };
}

/** One factory serves the owner and delegated transports with identical facts. */
export function copySetupAccountReadHandler<TInput>(
  binding: CopySetupReadBinding,
): AccountReadHandler<TInput, PolyAccountCopySetupResponse> {
  return (tx, _input, accountId) =>
    getCopySetupForAccount(tx, accountId, binding);
}

/**
 * Setup counts. `capsStatus` is the discriminant only — never the cap values,
 * which are account data and have no business in a log line.
 */
export function copySetupExtra(context: {
  status: AccountReadStatus;
  data: PolyAccountCopySetupResponse | null;
}): Record<string, unknown> {
  const data = context.data;
  if (context.status !== "ok" || !data) return {};
  return {
    targetCount: data.targets.length,
    activeTargetCount: data.active_target_count,
    targetsTruncated: data.targets_truncated,
    capsStatus: data.wallet_safety.status,
    // High-signal: counts the targets that are configured but silently not
    // enumerated because the wallet grant lapsed (bug.5288).
    blockedTargetCount: data.targets.filter(
      (target) => target.activation.status === "blocked_no_active_wallet_grant",
    ).length,
    positionGapTargetCount:
      data.budget_allocation.position_gap_target_count,
    automaticBudgetTargetCount:
      data.budget_allocation.automatic_target_count,
    unbudgetedTargetCount:
      data.budget_allocation.unbudgeted_active_target_count,
    budgetObservationStatus: data.budget_allocation.observation_status,
    sharedWalletRisk: data.budget_allocation.shared_wallet_risk,
    complete: data.completeness.complete,
  };
}

// ---------------------------------------------------------------------------
// Capability 2 — recent attempts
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
    accountId
  );

/** Per-request label-read timing; fields join the terminal event as-is. */
function labelReadExtra(
  diagnostics: PositionMetadataReadDiagnostics
): Record<string, unknown> {
  return {
    labelProbeMs: Math.round(diagnostics.labelProbeMs),
    labelKeys: diagnostics.labelKeys,
    labelEvidenceRows: diagnostics.labelEvidenceRows,
  };
}

/**
 * Request-local bindings for the attempts tape: the handler records label-read
 * timing into a closure-owned object and `extra` adds it to the terminal event.
 * The owner variant takes the account from the authorized principal rather
 * than the wire.
 */
function recentAttemptsBinding<
  TInput extends
    | PolyAccountRecentAttemptsQuery
    | PolyAccountRecentAttemptsOwnerQuery,
>(
  toQuery: (input: TInput, accountId: string) => PolyAccountRecentAttemptsQuery
): {
  handler: AccountReadHandler<TInput, PolyAccountRecentAttemptsResponse>;
  extra: (context: {
    status: AccountReadStatus;
    input: TInput | null;
    data: PolyAccountRecentAttemptsResponse | null;
  }) => Record<string, unknown>;
} {
  const diagnostics: PositionMetadataReadDiagnostics = {
    labelProbeMs: 0,
    labelKeys: 0,
    labelEvidenceRows: 0,
  };
  return {
    handler: (tx, input, accountId) =>
      getRecentAttemptsForAccount(
        tx,
        toQuery(input, accountId),
        accountId,
        diagnostics
      ),
    extra: (context) => ({
      ...recentAttemptsExtra(context),
      ...labelReadExtra(diagnostics),
    }),
  };
}

export const createRecentAttemptsBinding = () =>
  recentAttemptsBinding<PolyAccountRecentAttemptsQuery>((input) => input);

export const createRecentAttemptsOwnerBinding = () =>
  recentAttemptsBinding<PolyAccountRecentAttemptsOwnerQuery>(
    (input, accountId) => ({ ...input, billing_account_id: accountId })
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
