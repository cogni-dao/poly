// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/trading/order-ledger`
 * Purpose: Drizzle-backed `OrderLedger` adapter. Reads + writes `poly_copy_trade_fills` + `poly_copy_trade_decisions`. Every placement path (agent tool, quote session, future WS ingester) reads + writes through this adapter. The canonical per-tenant entry point is `OrderLedger.forTenant(ctx)` (bug.5022) — returns a `TenantOrderLedger` whose every method runs inside `withTenantScope(appDb, ctx.created_by_user_id, ...)` so Postgres RLS on `poly_copy_trade_{fills,decisions}` becomes the runtime backstop. Legacy root methods that still take explicit tenant args (e.g. the deprecated `snapshotState(target_id, billing_account_id)`) carry the same defensive `eq(billingAccountId, ...)` filter inside the query, fixing the pre-bug.5022 cross-tenant leak.
 * Scope: Drizzle queries only. Does not build a DB client (caller injects); does not import from `adapters/server/*` (layer boundary); does not know about any algorithm family (TRADING_IS_GENERIC).
 * Invariants:
 *   - TRADING_IS_GENERIC — no imports from `features/algorithms/`.
 *   - FAIL_CLOSED_ON_SNAPSHOT_READ — `snapshotState` returns zeroes/empty arrays on any DB error and logs at `warn`. Never throws. (bug.0438 dropped the kill-switch read; only cap counters + dedup keys remain.)
 *   - INSERT_IS_IDEMPOTENT — `insertPending` uses `ON CONFLICT (target_id, fill_id) DO NOTHING`, so repeat inserts are silent no-ops. Ordering guarantee lives in the caller, not here.
 *   - STATUS_ENUM_PINNED — the `status` CHECK in migration 0027 rejects any writer that tries to store an unknown value; that + `LedgerStatus` keep the runtime + schema in sync.
 *   - CAPS_COUNT_INTENTS — `today_spent_usdc` + `fills_last_hour` count every row whose `observed_at` falls in the window, regardless of terminal status. Matches `decide.ts::INTENT_BASED_CAPS`.
 *   - CAP_IS_PER_TOKEN_ID (bug.5004) — `cumulativeIntentForMarketToken` and the atomic SELECT inside `insertPending` both filter by `attributes->>'token_id'`. YES + NO outcome tokens of the same conditionId have independent budgets. The advisory lock key includes token_id so concurrent placements on different tokens do not serialize unnecessarily.
 *   - TENANT_FILTER_IN_EVERY_SNAPSHOT_QUERY (bug.5022) — all four `snapshotState` reads (spend, rate, COID dedup, position aggregates) filter on both `targetId` AND `billingAccountId`. Pre-bug.5022 the billing_account_id arg was accepted but ignored, causing cross-tenant `position_aggregates` pollution under shared targets.
 *   - DEDUP_WINDOW_IS_BOUNDED (bug.5023) — the COID/fill_id dedup query is bounded to fills `created_at >= now() - SNAPSHOT_DEDUP_WINDOW_DAYS` AND `LIMIT SNAPSHOT_DEDUP_ROW_CAP` rows ordered by `created_at DESC`. Older COIDs/fill_ids that escape the window are caught by the PK `(target_id, fill_id)` ON CONFLICT DO NOTHING backstop in `insertPending` — collisions become silent no-ops, never duplicate placements. Pre-bug.5023 the dedup query was unbounded, returning every fill the tenant had ever placed on this target and gunking the Node event loop on every chain event.
 *   - FORTENANT_RUNS_UNDER_RLS (bug.5022) — every method on the `TenantOrderLedger` returned by `OrderLedger.forTenant(ctx)` — both reads (`snapshotState`, `cumulativeIntentForMarketToken`, `hasOpenForMarket`, `findOpenForMarket`) AND writes (`insertPending`, `recordDecision`) — runs inside `withTenantScope(appDb, ctx.created_by_user_id, ...)`. Postgres RLS on `poly_copy_trade_{fills,decisions}` is the runtime backstop: even if a query forgets the explicit `billingAccountId` filter, the DB strips rows owned by another user. The `insertPending` advisory_xact_lock holds for the lifetime of the outer withTenantScope tx (the inner `db.transaction(...)` becomes a SAVEPOINT) — same atomicity as the legacy root path. AMENDED for ONE family (task.1791071088, maker-ledger-lane decision 2): the self-managed quote family (`SELF_MANAGED_QUOTE_ALGORITHM_ID`) writes its pending rows through root `insertQuotePending` and its decision rows and input snapshots through root `writeDecisionBatch`, on the trading pool (service role) with the explicit tenant of its own quote session; `insertQuotePending` refuses every other family. RLS stays on every request path and every other writer.
 *   - MODE_STAMPED_FROM_ACCOUNT — `poly_copy_trade_{fills,decisions}.mode` is resolved per write from the WRITING ROW'S OWN billing account (`deps.resolveExecutionMode` → `poly_wallet_connections.kind`), never from a process-wide env read at construction. Two accounts writing through one ledger instance get different labels, and an account whose venue cannot be resolved fails the write instead of landing a guessed label. The resolution happens BEFORE any transaction is opened (see the `mode` param on `insertPendingOnDb`) so the venue read never sits inside the RLS critical section. A caller whose executor is bound to one venue for its lifetime (the quote session, task.1791071082) passes that venue as `mode_override` on `insertPending`/`claimPending`/`recordDecision`, so the stamp is the venue the order actually went to and no per-write read runs. Pair invariant: `VENUE_RESOLVED_FROM_ACCOUNT` (poly-trade-executor.ts) consumes the same resolver, so dispatch and audit cannot disagree.
 *   - SYNCED_AT_WRITTEN_ON_EVERY_SYNC — `markSynced` sets `synced_at = now()` for every row for which the reconciler received a typed CLOB response (found OR not_found). Rows never checked show `synced_at IS NULL`. (task.0328 CP3)
 *   - REALIZED_COLUMNS_WRITTEN (bug.5018) — `markOrderId` and `updateStatus` write `price` / `shares` / `fees_usdc` directly into first-class columns (NOT JSONB) when the receipt carries them. Fields are skipped (column left NULL) when the upstream did not surface a realized value — distinct from "wrote 0". JSONB `attributes` carries only adapter-specific metadata (rawStatus, transactionsHashes, sidecar diagnostics) — no double-write.
 *   - LEDGER_TIMING (task.1791071087, maker-ledger-lane decision 0) — every `forTenant` transaction, every hot-pool write, every `service_read` query, and `updateStatus` record `<pool>_db_{wall,wait,exec}_ms` into the caller's open ledger-op record (`./ledger-timing.ts`); outside one it is a no-op. Single statements read their server time in-band (`RETURNING`), never with an extra round trip.
 * Side-effects: IO (Postgres reads + writes).
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-copy-trade-execution.md, https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md
 * @public
 */

import { withTenantScope } from "@cogni/db-client";
import { polyOrderTrades } from "@cogni/db-schema/copy-trade";
import { polyMergeJobs } from "@cogni/db-schema/poly-merge-jobs";
import { toUserId, userActor } from "@cogni/ids";
import {
	polyAlgorithmInputSnapshots,
	polyCopyTradeDecisions,
	polyCopyTradeFills,
} from "@cogni/poly-db-schema/copy-trade";
import type { OrderIntent, OwnOrderTrade } from "@cogni/poly-market-provider";
import {
	and,
	asc,
	count,
	desc,
	eq,
	getTableColumns,
	gte,
	inArray,
	lt,
	or,
	sql,
	sum,
} from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Logger } from "pino";
import { parseUnits } from "viem";
import { isFixedQualificationReservation } from "@/features/deploy-qualification/service";
import {
	acceptedReservation,
	activeRestingPosition,
	buildCanceledPageBoundaryQuery,
	buildUnresolvedOrdersQuery,
	feeProvenanceRetryReadySql,
	finalCancellationCost,
	finalCancellationProven,
	intendedReservation,
	missingLiveFillFeeProvenance,
	nonExecutionProven,
	normalizedMarketConditionSql,
	notPositionTerminal,
	pendingCutoffSql,
	RECONCILE_CANCELED_PAGES_PER_TICK,
	RECONCILE_CANCELED_SWEEP_BUDGET_MS,
	RECONCILE_LIMIT_DEFAULT,
	restingOrder,
	unresolvedOrder,
} from "@/shared/db/order-ledger-predicates";
import { noteServiceReadTimeout } from "@/shared/db/service-read-stall";
import { failureFields } from "@/shared/observability/db-error-fields";
import { summarizeDbPlan } from "@/shared/observability/db-plan-summary";
import { EVENT_NAMES } from "@/shared/observability/events";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";
import {
	diagnosticTokenId,
	summarizeOrderTokens,
} from "@/shared/util/order-token-diagnostics";
import {
	assertCanonicalTokenId,
	isCanonicalTokenId,
} from "@/shared/util/token-identity";
import {
	finalCancellationObservation,
	ledgerFinalCancellationUsdc,
} from "./ledger-lifecycle";
import {
	type DbTimingMarks,
	STATEMENT_EXEC_MS_SQL,
	timeDbOnPool,
} from "./ledger-timing";
import {
	createMakerReadGate,
	type MakerReadAdmission,
	type MakerReadAhead,
	type MakerReadClass,
	type MakerReadTag,
} from "./maker-read-gate";
import {
	applyConfirmedMergesFifo,
	type ConfirmedMergeJob,
	retireMergedLotsFifo,
	type TimedMergeableLot,
} from "./merge-lot-reduction";

import {
	ALLOWED_QUOTE_POSITION_BRANCHES,
	type AlgorithmExposureRow,
	type AlgorithmExposureWindows,
	AlreadyRestingError,
	type DecisionBatchRow,
	type InsertPendingInput,
	ISO_TIMESTAMPTZ_RE,
	ISO_TIMESTAMPTZ_SQL_RE,
	isSelfManagedQuoteAlgorithmId,
	type LedgerCancelReason,
	type LedgerMode,
	type LedgerPositionLifecycle,
	type LedgerRow,
	type LedgerStatus,
	type ListLiveFillsMissingFeeProvenanceInput,
	type ListLiveFillsMissingFeeProvenanceResult,
	type ListOpenOrPendingOptions,
	type ListRecentOptions,
	type ListTenantPositionsOptions,
	type LiveFillMissingFeeProvenanceRow,
	type MakerRecoveryBlock,
	type MarketExposureRow,
	type MarkPositionClosedByAssetInput,
	type MarkPositionLifecycleByAssetInput,
	type MarkPositionLifecycleByConditionIdInput,
	type NonExecutionProof,
	type OpenOrderRow,
	type OrderLedger,
	type OrderLedgerAlgorithmInputSnapshot,
	type PendingFillMarker,
	type PendingFillMarkerWrite,
	PositionCapReachedError,
	type PositionIntentAggregate,
	type QuotePendingInput,
	REWARDS_MAKER_QUOTE_ALGORITHM_ID,
	type RecordDecisionInput,
	type RecordLiveFillFeeProvenanceInput,
	type RecordLiveFillFeeProvenanceOutcome,
	type RecordLiveFillFeeProvenanceRetryInput,
	type RecordLiveFillFeeProvenanceRetryResult,
	SELF_MANAGED_QUOTE_ALGORITHM_ID,
	SELF_MANAGED_REWARDS_SWEEP_AFTER_MINUTES,
	SELF_MANAGED_SWEEP_AFTER_MINUTES,
	type StateSnapshot,
	type SyncHealthSummary,
	type TenantContext,
	type TenantOrderLedger,
	type TenantScopedInsertPendingInput,
	type TenantScopedRecordDecisionInput,
	type UpdateStatusInput,
	type VenueFillRole,
} from "./order-ledger.types";
import {
	normalizeOwnTradeConditionId,
	planOwnTrades,
} from "./own-trades-recording";
import { noteLedgerInsertMs } from "./place-timing";

/**
 * bug.5023 — `snapshotState.cidRows` (the COID/fill_id dedup arrays) is
 * bounded to fills `created_at` within this many days. Anything older is
 * statistically certain to be either (a) outside the mirror-pipeline cursor's
 * replay window (`WARMUP_BACKLOG_SEC = 60s`, ticks every 30s) or (b) caught
 * by the `(target_id, fill_id)` ON CONFLICT DO NOTHING backstop on insert.
 *
 * Pre-bug.5023 this was unbounded → O(N) heap allocation per fill processed,
 * O(N²) cumulative work over a tenant's lifetime, OOM ~10–20h on a Tier-0
 * pod with a single high-placement tenant.
 *
 * Exported so component tests can assert on the bound directly without
 * embedding the magic number.
 */
export const SNAPSHOT_DEDUP_WINDOW_DAYS = 7;

/**
 * bug.5023 — hard ceiling on `snapshotState.cidRows` regardless of window.
 * Belt-and-suspenders: a future regression that lets the window grow can't
 * OOM the pod. `ORDER BY created_at DESC` ensures the kept rows are the
 * most-recent — those are the ones the cursor-bounded fill stream could
 * plausibly replay. The PK collision backstop catches anything older.
 *
 * Exported so component tests can assert on the bound directly without
 * embedding the magic number.
 */
export const SNAPSHOT_DEDUP_ROW_CAP = 5000;

/** Dependencies injected at the `bootstrap/container.ts` boundary. */
export interface OrderLedgerDeps {
	/** Optional common action deadline; the caller owns/cancels the injected DB client. */
	tenantLifetime?: { signal: AbortSignal; deadlineAt: number };
	/**
	 * Drizzle client used by the LEGACY root surface — `serviceDb` (BYPASSRLS).
	 * Every per-tenant op carries an explicit `billing_account_id` filter
	 * inside the query (bug.5022). Used by:
	 *   - the legacy `snapshotState(target_id, billing_account_id)` form
	 *     (back-compat for non-mirror-pipeline callers; task.5012 migrates),
	 *   - the COID-keyed mutations (`markOrderId`, `markError`, `markCanceled`,
	 *     `updateStatus`, `markSynced`) — looked up by client_order_id which
	 *     is tenant-unique by hash; called from cross-tenant contexts
	 *     (the reconciler iterating all rows),
	 *   - the explicitly cross-tenant ops (`findStaleOpen`,
	 *     `listOpenOrPending`, `syncHealthSummary`) — documented as such on
	 *     the root `OrderLedger` interface (`CROSS_TENANT_OPS_NAMED_EXPLICITLY`).
	 * Per-tenant callers MUST use `OrderLedger.forTenant(ctx)` — that path
	 * routes through `appDb` + `withTenantScope` for both reads and writes.
	 *
	 * Driver: `PostgresJsDatabase`. The bootstrap container exposes both
	 * `serviceDb` and `appDb` as postgres-js clients (see
	 * `packages/db-client/src/build-client.ts`); the historical
	 * `NodePgDatabase` cast on this field was a TypeScript fiction, not a
	 * real driver split.
	 */
	db: PostgresJsDatabase<Record<string, unknown>>;
	/**
	 * story.5041 — service-role READ pool (`resolveServiceReadDb()`) for
	 * periodic maker read scans (`findOpenForMakerMarket`, exposure reads,
	 * recovery pages) so they stay off `appDb` and off `serviceDb` (`/readyz`).
	 */
	readDb: PostgresJsDatabase<Record<string, unknown>>;
	/**
	 * bug.5263 — width of the one maker read gate on every environment: the
	 * resolved service_read pool size (`readMax`). No environment switch.
	 */
	makerReadConcurrency: number;
	/**
	 * bug.5129 — the trading hot-path pool (service role, BYPASSRLS) for
	 * per-order writes on the placement and cancel paths: `markOrderId`,
	 * `markError`, `markCanceled`, `insertQuotePending`, `writeDecisionBatch`,
	 * `recordMakerCancelAck`, and hot `updateStatus`.
	 */
	hotDb: PostgresJsDatabase<Record<string, unknown>>;
	/**
	 * Drizzle client wired to the RLS-enforced `app_user` role. Used by every
	 * read on the `TenantOrderLedger` returned by `forTenant(ctx)` — wrapped
	 * in `withTenantScope(appDb, ctx.created_by_user_id, ...)` so the
	 * row-level security policy on `poly_copy_trade_{fills,decisions}`
	 * (keyed on `current_setting('app.current_user_id', true)`) becomes the
	 * runtime DB-layer backstop even if an explicit `eq(billingAccountId, ...)`
	 * filter is forgotten. See bug.5022.
	 *
	 * Optional only to keep unit-test setups that don't exercise the
	 * `forTenant(...)` surface from having to wire it; calling `forTenant(ctx)`
	 * without `appDb` throws at runtime with a clear error.
	 */
	appDb?: PostgresJsDatabase<Record<string, unknown>>;
	/** Pino logger. Bind `component: "order-ledger"` at the caller if desired. */
	logger: Logger;
	/**
	 * MODE_STAMPED_FROM_ACCOUNT — the ledger is the single write authority for
	 * `poly_copy_trade_{fills,decisions}.mode`, and the mode of a row is a
	 * property of the account that produced it. Resolved per write from the
	 * account's `poly_wallet_connections.kind`, NOT from a process-wide env var
	 * read once at construction (the pre-0082 `paperEnforceMode` dep, which made
	 * every row on a pod carry the same label).
	 *
	 * Required, and deliberately so: there is no honest fallback. Defaulting to
	 * `'live'` is how a simulated fill gets filed as real money, and defaulting
	 * to `'paper'` hides a real one. Bootstrap wires the SAME resolver the
	 * executor factory dispatches on (`VENUE_RESOLVED_FROM_ACCOUNT`), so the
	 * stamped mode and the venue that produced the row cannot disagree.
	 *
	 * A resolver failure propagates: the write fails loudly rather than landing a
	 * row whose mode is a guess.
	 */
	resolveExecutionMode: (billingAccountId: string) => Promise<LedgerMode>;
}

/** Postgres unique-violation SQLSTATE — partial unique index rejection. */
const PG_UNIQUE_VIOLATION = "23505";

/** SQLSTATE of a driver error, or of the driver error a query wrapper carries as `cause`. */
function sqlState(err: unknown): unknown {
	if (typeof err !== "object" || err === null) return undefined;
	const own = (err as { code?: unknown }).code;
	if (own !== undefined) return own;
	const cause = (err as { cause?: unknown }).cause;
	return typeof cause === "object" && cause !== null
		? (cause as { code?: unknown }).code
		: undefined;
}

function parseLimitPrice(raw: string | null): number | null {
	if (raw === null) return null;
	const n = Number(raw);
	return Number.isFinite(n) ? n : null;
}

const DEFAULT_LIST_LIMIT = 50;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

type StoredAlgorithmLineage = {
	algorithm_id: string;
	algorithm_version_id: string;
	config_hash: string;
	input_snapshot_id: string;
	assignment_id: string;
	correlation_id: string;
};

/** A `sha256:<64 hex>` identity, as `hashCanonical` writes it. */
const SHA256_TEXT = /^sha256:[a-f0-9]{64}$/;

/** Promote an all-or-nothing provenance envelope; partial lineage is corrupt. */
function readAlgorithmLineage(value: unknown): StoredAlgorithmLineage | null {
	if (!value || typeof value !== "object") return null;
	const record = value as Record<string, unknown>;
	const keys = [
		"algorithm_id",
		"algorithm_version_id",
		"config_hash",
		"input_snapshot_id",
		"assignment_id",
		"correlation_id",
	] as const;
	const present = keys.filter(
		(key) => typeof record[key] === "string" && record[key].length > 0,
	);
	if (present.length === 0) return null;
	if (present.length !== keys.length) {
		throw new Error("algorithm_lineage_incomplete");
	}
	return Object.fromEntries(
		keys.map((key) => [key, record[key] as string]),
	) as StoredAlgorithmLineage;
}

/** Fixed-width UTC day window ending at `capturedAt`, oldest → newest. */
function buildUtcDayWindow(capturedAt: Date, windowDays: number): string[] {
	const todayUtc = Date.UTC(
		capturedAt.getUTCFullYear(),
		capturedAt.getUTCMonth(),
		capturedAt.getUTCDate(),
	);
	const days: string[] = [];
	for (let i = windowDays - 1; i >= 0; i--) {
		days.push(new Date(todayUtc - i * MS_PER_DAY).toISOString().slice(0, 10));
	}
	return days;
}
/** @internal exported for unit tests (bug.5060). */
export function monotonicLedgerStatus(
	current: string,
	observed: LedgerStatus,
): LedgerStatus {
	if (current === "filled") return current;
	// bug.5060 — a local cancel acknowledgement (resting-sweep `markCanceled`)
	// is not venue truth: an order matched before/while the cancel landed.
	// Authenticated fill observations beat the cancel; other statuses cannot
	// resurrect a canceled row.
	if (current === "canceled") {
		return observed === "filled" || observed === "partial" ? observed : current;
	}
	return observed;
}

// Predicates (`nonExecutionProven`, `unresolvedOrder`, `restingOrder`, etc.) live in `@/shared/db/order-ledger-predicates`.
const reservedIntentUsdc = sql<string>`CASE
  WHEN ${nonExecutionProven} THEN 0
  WHEN ${unresolvedOrder} THEN GREATEST(${intendedReservation}, ${acceptedReservation})
  WHEN NOT (${notPositionTerminal}) THEN 0
  WHEN ${polyCopyTradeFills.status} = 'canceled' AND ${finalCancellationProven}
    THEN GREATEST(${acceptedReservation}, ${finalCancellationCost})
  WHEN ${polyCopyTradeFills.status} = 'filled' AND ${acceptedReservation} > 0 THEN ${acceptedReservation}
  ELSE GREATEST(${intendedReservation}, ${acceptedReservation})
END`;
const hasPositionLifecycleOrExecution = sql`(
  ${polyCopyTradeFills.positionLifecycle} IS NOT NULL
  OR ${polyCopyTradeFills.status} IN ('filled','partial')
  OR CASE
    WHEN ${polyCopyTradeFills.attributes}->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$'
      THEN (${polyCopyTradeFills.attributes}->>'filled_size_usdc')::numeric
    ELSE 0
  END > 0
)`;

/**
 * Materialize the SQL GROUP BY result rows (numeric fields arrive as strings
 * from postgres-js) into the typed `PositionIntentAggregate` shape consumed
 * by the trading port. Filters rows whose `token_id` JSON-extract returned
 * null. Pure — testable in isolation.
 */
function materializeIntentAggregates(
	rows: Array<{
		market_id: string;
		token_id: string | null;
		net_shares: string;
		gross_usdc_in: string;
		gross_shares_in: string;
	}>,
): PositionIntentAggregate[] {
	const out: PositionIntentAggregate[] = [];
	for (const row of rows) {
		if (row.token_id === null) continue;
		out.push({
			market_id: row.market_id,
			token_id: row.token_id,
			net_shares: Number(row.net_shares),
			gross_usdc_in: Number(row.gross_usdc_in),
			gross_shares_in: Number(row.gross_shares_in),
		});
	}
	return out;
}

/** Each maker ledger read's whole deadline: queue wait plus execution (bug.5179, bug.5200). */
export const MAKER_READ_DEADLINE_MS = 2_500;

/** bug.5379 — max distinct markets per `account_batch` slot on width-1 `service_read` so queued `guard` reads preempt cleanly. */
export const MAX_ACCOUNT_BATCH_MARKETS = 16;

/** bug.5281 — the fills table's own column names: the only condition labels a plan line may carry. */
const FILL_PLAN_COLUMNS: ReadonlySet<string> = new Set(
	Object.values(getTableColumns(polyCopyTradeFills)).map(
		(column) => column.name,
	),
);

/** The first plan object of an `EXPLAIN (FORMAT JSON)` result. */
function planDetailOf(result: unknown): Record<string, unknown> | null {
	const rows: unknown = Array.isArray(result)
		? result
		: result && typeof result === "object" && "rows" in result
			? (result as { rows: unknown }).rows
			: null;
	if (!Array.isArray(rows)) return null;
	const cell: unknown = (rows[0] as Record<string, unknown> | undefined)?.[
		"QUERY PLAN"
	];
	const first: unknown = Array.isArray(cell) ? cell[0] : null;
	return first && typeof first === "object"
		? (first as Record<string, unknown>)
		: null;
}

function makerReadTimeoutError(): Error & { code: string } {
	return Object.assign(new Error("maker_ledger_read_timeout"), {
		code: "57014",
	});
}

/**
 * The grouped exposure read's expressions, shared by the one-market read and
 * the joined account read (bug.5301), so the two cannot drift.
 */
const isSellSideSql = sql`upper(${polyCopyTradeFills.attributes}->>'side') = 'SELL'`;
const isBuySideSql = sql`COALESCE(upper(${polyCopyTradeFills.attributes}->>'side'), 'BUY') <> 'SELL'`;

function normalizeOrderSide(
	raw: string | null | undefined,
): "BUY" | "SELL" | null {
	if (typeof raw !== "string") return null;
	const upper = raw.toUpperCase();
	return upper === "SELL" ? "SELL" : upper === "BUY" ? "BUY" : null;
}

function isSellSide(raw: string | null | undefined): boolean {
	return normalizeOrderSide(raw) === "SELL";
}

function sumMergeableShares(lots: readonly { shares: number }[]): number {
	let total = 0;
	for (const lot of lots) {
		if (Number.isFinite(lot.shares) && lot.shares > 0) total += lot.shares;
	}
	return total;
}

function exposureExpressions() {
	const executedUsdc = sql<string>`COALESCE(SUM(CASE
      WHEN NOT (${notPositionTerminal}) THEN 0
      WHEN NOT (${isBuySideSql}) THEN 0
      WHEN ${polyCopyTradeFills.attributes}->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$'
        THEN (${polyCopyTradeFills.attributes}->>'filled_size_usdc')::numeric
      ELSE COALESCE(${polyCopyTradeFills.price} * ${polyCopyTradeFills.shares}, 0)
    END), 0)`;
	const executedShares = sql<string>`COALESCE(SUM(CASE WHEN ${notPositionTerminal} AND ${isBuySideSql} THEN COALESCE(${polyCopyTradeFills.shares}, 0) ELSE 0 END), 0)`;
	const sellShares = sql<string>`COALESCE(SUM(CASE WHEN ${notPositionTerminal} AND ${isSellSideSql} THEN COALESCE(${polyCopyTradeFills.shares}, 0) ELSE 0 END), 0)`;
	const openOrders = sql<string>`COUNT(*) FILTER (WHERE ${unresolvedOrder})`;
	// Equal receipts can update updated_at. Only legacy fills need that upper bound.
	const lastIncrease = sql<string | null>`MAX(CASE
 WHEN ${polyCopyTradeFills.attributes}->>'last_fill_increase_ms' ~ '^[0-9]{1,15}$'
 THEN (${polyCopyTradeFills.attributes}->>'last_fill_increase_ms')::bigint
 ELSE ceil(extract(epoch from ${polyCopyTradeFills.updatedAt})*1000)
 END) FILTER (WHERE ${notPositionTerminal} AND ${isBuySideSql} AND ${polyCopyTradeFills.shares}>0)`;
	const tokenId = sql<
		string | null
	>`${polyCopyTradeFills.attributes}->>'token_id'`;
	// bug.5273: one lot per executed order row, same filter and cost expression as
	// the group sums above, so the lots add up to the row. Bounded by the orders
	// of one tenant in one market.
	const lotAt = sql`(CASE
 WHEN ${polyCopyTradeFills.attributes}->>'last_fill_increase_ms' ~ '^[0-9]{1,15}$'
 THEN (${polyCopyTradeFills.attributes}->>'last_fill_increase_ms')::bigint
 ELSE ceil(extract(epoch from ${polyCopyTradeFills.updatedAt})*1000)::bigint
 END)`;
	const lotUsdc = sql`(CASE
      WHEN ${polyCopyTradeFills.attributes}->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$'
        THEN (${polyCopyTradeFills.attributes}->>'filled_size_usdc')::numeric
      ELSE COALESCE(${polyCopyTradeFills.price} * ${polyCopyTradeFills.shares}, 0)
    END)`;
	const lots = sql<Array<{
		s: string;
		u: string;
		a: string;
		c: string;
	}> | null>`jsonb_agg(jsonb_build_object('s', ${polyCopyTradeFills.shares}::text, 'u', ${lotUsdc}::text, 'a', ${lotAt}::text, 'c', ${polyCopyTradeFills.clientOrderId}) ORDER BY ${lotAt}, ${polyCopyTradeFills.clientOrderId}) FILTER (WHERE ${notPositionTerminal} AND ${isBuySideSql} AND ${polyCopyTradeFills.shares} > 0)`;
	const hasLiveExposure = sql<boolean>`COALESCE(BOOL_OR(${polyCopyTradeFills.mode} = 'live' AND ${notPositionTerminal} AND ${isBuySideSql} AND ${polyCopyTradeFills.shares} > 0), false)`;
	return {
		executedUsdc,
		executedShares,
		sellShares,
		openOrders,
		lastIncrease,
		tokenId,
		lots,
		hasLiveExposure,
	};
}

type ExposureGroupRow = {
	targetId: string;
	algorithmId: string | null;
	tokenId: string | null;
	executedShares: string;
	executedUsdc: string;
	sellShares?: string;
	openOrders: string;
	lastIncrease: string | null;
	lots?: Array<{ s: string; u: string; a: string; c: string }> | null;
	hasLiveExposure?: boolean | string | null;
	appliedSellClientOrderIds?: readonly string[] | null;
	retiredSellShares?: string | null;
	retiredSellCostUsdc?: string | null;
	lastSellAtMs?: string | null;
};

function exposureRowOf(row: ExposureGroupRow): MarketExposureRow {
	const retiredSellShares =
		row.retiredSellShares !== undefined && row.retiredSellShares !== null
			? Number(row.retiredSellShares)
			: Number.NaN;
	const retiredSellCostUsdc =
		row.retiredSellCostUsdc !== undefined && row.retiredSellCostUsdc !== null
			? Number(row.retiredSellCostUsdc)
			: Number.NaN;
	const lastSellAtMs =
		row.lastSellAtMs !== undefined && row.lastSellAtMs !== null
			? Number(row.lastSellAtMs)
			: Number.NaN;
	return {
		target_id: row.targetId,
		algorithm_id: row.algorithmId,
		token_id: row.tokenId,
		executed_shares: Number(row.executedShares),
		executed_usdc: Number(row.executedUsdc),
		open_orders: Number(row.openOrders),
		...(row.lastIncrease !== null
			? { last_fill_increase_ms: Number(row.lastIncrease) }
			: {}),
		...(row.lots !== undefined && row.lots !== null && row.lots.length > 0
			? {
					lots: row.lots.map((lot) => ({
						shares: Number(lot.s),
						costUsdc: Number(lot.u),
						atMs: Number(lot.a),
						clientOrderId: lot.c,
					})),
				}
			: {}),
		...(row.appliedSellClientOrderIds &&
		row.appliedSellClientOrderIds.length > 0
			? { applied_sell_client_order_ids: row.appliedSellClientOrderIds }
			: {}),
		...(Number.isFinite(retiredSellShares) && retiredSellShares > 0
			? { retired_sell_shares: retiredSellShares }
			: {}),
		...(Number.isFinite(retiredSellCostUsdc) && retiredSellCostUsdc > 0
			? { retired_sell_cost_usdc: retiredSellCostUsdc }
			: {}),
		...(row.lastSellAtMs !== undefined &&
		row.lastSellAtMs !== null &&
		Number.isFinite(lastSellAtMs)
			? { last_sell_at_ms: lastSellAtMs }
			: {}),
	};
}

type OpenRowRaw = {
	clientOrderId: string;
	fillId: string;
	orderId: string | null;
	status: string;
	billingAccountId: string;
	targetId: string;
	marketId: string;
	createdAt: Date;
	mode: string;
	quoteLevel: string | null;
	sizeUsdc: string | null;
	placementMeta: unknown;
	limitPrice: string | null;
	tokenId: string | null;
	side?: string | null;
};

function openOrderRowOf(r: OpenRowRaw): OpenOrderRow {
	const side = normalizeOrderSide(r.side);
	return {
		...(r.quoteLevel ? { quote_level: Number(r.quoteLevel) } : {}),
		...(r.sizeUsdc ? { size_usdc: Number(r.sizeUsdc) } : {}),
		placement_meta: r.placementMeta,
		client_order_id: r.clientOrderId,
		fill_id: r.fillId,
		order_id: r.orderId,
		status: r.status as LedgerRow["status"],
		billing_account_id: r.billingAccountId,
		target_id: r.targetId,
		market_id: r.marketId,
		token_id: r.tokenId,
		created_at: r.createdAt,
		mode: r.mode as LedgerRow["mode"],
		limit_price: parseLimitPrice(r.limitPrice),
		...(side !== null ? { side } : {}),
	};
}

/**
 * bug.5301 ONE_ACCOUNT_READ — one account's queued maker reads as one
 * statement. Every branch selects the same text columns, so the exposure
 * groups and the open rows of any number of markets share one result set:
 * `k` is 'e' (exposure group) or 'o' (open row), `mk` market, `tg` target,
 * `tk` token; `a1..a11` carry the rest of each shape, NULL where it has none;
 * `lv` is `'1'` if an exposure group has any live non-terminal BUY fill with
 * `shares > 0`, `'0'` if none, and NULL on open rows (bug.5379).
 */
interface AccountReadRow {
	k: string | null;
	mk: string | null;
	tg: string | null;
	tk: string | null;
	a: Array<string | null>;
	lv?: string | null;
}

type AccountReadWant =
	| {
			kind: "exposure";
			marketId: string;
			withLots: boolean;
			withSellRetirements?: boolean;
	  }
	| {
			kind: "open";
			algorithmId: string;
			targetId: string;
			marketId: string;
			tokenIds: readonly string[];
	  };

function takeAccountReadChunk<T extends { readonly want: AccountReadWant }>(
	queued: readonly T[],
	maxMarkets: number,
): { batch: T[]; remainder: T[] } {
	const selectedMarkets = new Set<string>();
	const batch: T[] = [];
	const remainder: T[] = [];
	for (const member of queued) {
		const mk = member.want.marketId;
		if (selectedMarkets.has(mk)) {
			batch.push(member);
		} else if (selectedMarkets.size < maxMarkets) {
			selectedMarkets.add(mk);
			batch.push(member);
		} else {
			remainder.push(member);
		}
	}
	return { batch, remainder };
}

const MERGE_LOT_DUST_EPS = 1e-9;

function normalizeConditionIdFromMarketId(marketId: string): string {
	return marketId
		.trim()
		.toLowerCase()
		.replace(/^prediction-market:polymarket:/, "");
}

function mergeLotAtSql() {
	return sql<string>`(CASE
 WHEN ${polyCopyTradeFills.attributes}->>'last_fill_increase_ms' ~ '^[0-9]{1,15}$'
 THEN (${polyCopyTradeFills.attributes}->>'last_fill_increase_ms')::bigint
 ELSE ceil(extract(epoch from ${polyCopyTradeFills.updatedAt})*1000)::bigint
 END)`;
}

function mergeLotUsdcSql() {
	return sql<string>`(CASE
 WHEN ${polyCopyTradeFills.attributes}->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$'
 THEN (${polyCopyTradeFills.attributes}->>'filled_size_usdc')::numeric
 ELSE COALESCE(${polyCopyTradeFills.price} * ${polyCopyTradeFills.shares}, 0)
 END)`;
}

function compareLotOrder(a: TimedMergeableLot, b: TimedMergeableLot): number {
	return (
		a.atMs - b.atMs ||
		(a.clientOrderId < b.clientOrderId
			? -1
			: a.clientOrderId > b.clientOrderId
				? 1
				: 0)
	);
}

interface SellRetirementFillRow {
	marketId: string;
	targetId: string;
	algorithmId: string | null;
	tokenId: string | null;
	mode: string;
	side: string | null;
	clientOrderId: string;
	shares: string | null;
	lotUsdc: string;
	lotAt: string;
	createdAt: Date;
	inWindow?: boolean;
}

interface SellRetirementLot extends TimedMergeableLot {
	readonly inWindow: boolean;
}

interface RetiredSellEvent {
	readonly tokenId: string;
	readonly sellAtMs: number;
	readonly sellInWindow: boolean;
	readonly retired: SellRetirementLot[];
	readonly retiredShares: number;
	readonly retiredCostUsdc: number;
	readonly sellProceedsUsdc: number;
	readonly validProceeds: boolean;
	readonly anomalousCost: boolean;
}

function lotAtMsOf(row: { lotAt: string; createdAt: Date }): number {
	const parsed = Number(row.lotAt);
	return Number.isFinite(parsed) ? parsed : row.createdAt.getTime();
}

function retireSellFillsChronologically(
	rows: readonly SellRetirementFillRow[],
): {
	remainingByToken: Map<string, SellRetirementLot[]>;
	appliedSellIdsByToken: Map<string, string[]>;
	sellEvents: RetiredSellEvent[];
	retiredSharesByToken: Map<string, number>;
	retiredCostUsdcByToken: Map<string, number>;
	lastSellAtMsByToken: Map<string, number>;
} {
	const ordered = [...rows].sort((a, b) => {
		const aMs = lotAtMsOf(a);
		const bMs = lotAtMsOf(b);
		return (
			aMs - bMs ||
			(a.clientOrderId < b.clientOrderId
				? -1
				: a.clientOrderId > b.clientOrderId
					? 1
					: 0)
		);
	});
	const remainingByToken = new Map<string, SellRetirementLot[]>();
	const appliedSellIdsByToken = new Map<string, string[]>();
	const sellEvents: RetiredSellEvent[] = [];
	const retiredSharesByToken = new Map<string, number>();
	const retiredCostUsdcByToken = new Map<string, number>();
	const lastSellAtMsByToken = new Map<string, number>();
	for (const r of ordered) {
		if (!r.tokenId) continue;
		const s = Number(r.shares ?? 0);
		if (!(s > 0) || !Number.isFinite(s)) continue;
		const u = Number(r.lotUsdc);
		const atMs = lotAtMsOf(r);
		if (isSellSide(r.side)) {
			const ids = appliedSellIdsByToken.get(r.tokenId) ?? [];
			ids.push(r.clientOrderId);
			appliedSellIdsByToken.set(r.tokenId, ids);
			const prevTs = lastSellAtMsByToken.get(r.tokenId);
			if (prevTs === undefined || atMs > prevTs) {
				lastSellAtMsByToken.set(r.tokenId, atMs);
			}
			const lots = remainingByToken.get(r.tokenId) ?? [];
			const sellQty = Math.min(s, sumMergeableShares(lots));
			if (!(sellQty > MERGE_LOT_DUST_EPS)) {
				retiredSharesByToken.set(
					r.tokenId,
					(retiredSharesByToken.get(r.tokenId) ?? 0) + s,
				);
				continue;
			}
			const ret = retireMergedLotsFifo(lots, sellQty);
			remainingByToken.set(r.tokenId, ret.remaining);
			retiredSharesByToken.set(
				r.tokenId,
				(retiredSharesByToken.get(r.tokenId) ?? 0) +
					(ret.retiredShares > MERGE_LOT_DUST_EPS ? ret.retiredShares : s),
			);
			retiredCostUsdcByToken.set(
				r.tokenId,
				(retiredCostUsdcByToken.get(r.tokenId) ?? 0) + ret.retiredCostUsdc,
			);
			const validProceeds = Number.isFinite(u) && u > 0;
			sellEvents.push({
				tokenId: r.tokenId,
				sellAtMs: atMs,
				sellInWindow: r.inWindow === true,
				retired: ret.retired,
				retiredShares: ret.retiredShares,
				retiredCostUsdc: ret.retiredCostUsdc,
				sellProceedsUsdc: validProceeds ? u * (sellQty / s) : 0,
				validProceeds,
				anomalousCost: ret.anomalousCost,
			});
		} else {
			const lots = remainingByToken.get(r.tokenId) ?? [];
			lots.push({
				shares: s,
				costUsdc: u,
				atMs,
				clientOrderId: r.clientOrderId,
				createdAtMs: r.createdAt.getTime(),
				inWindow: r.inWindow === true,
			});
			remainingByToken.set(r.tokenId, lots);
		}
	}
	return {
		remainingByToken,
		appliedSellIdsByToken,
		sellEvents,
		retiredSharesByToken,
		retiredCostUsdcByToken,
		lastSellAtMsByToken,
	};
}

async function readConfirmedMergeJobsByCondition(
	db: PostgresJsDatabase<Record<string, unknown>>,
	billingAccountId: string,
	conditionIds: readonly string[],
	minConfirmedAt?: Date,
): Promise<Map<string, ConfirmedMergeJob[]>> {
	const uniqueConds = [
		...new Set(conditionIds.map((c) => c.trim().toLowerCase()).filter(Boolean)),
	];
	if (uniqueConds.length === 0) return new Map();
	const rows: Array<{
		id: string;
		conditionId: string;
		yesPositionId: string;
		noPositionId: string;
		mergeAmountAtomic: string;
		expectedUsdcAtomic: string;
		confirmedAt: Date | null;
	}> = await db
		.select({
			id: polyMergeJobs.id,
			conditionId: polyMergeJobs.conditionId,
			yesPositionId: polyMergeJobs.yesPositionId,
			noPositionId: polyMergeJobs.noPositionId,
			mergeAmountAtomic: polyMergeJobs.mergeAmountAtomic,
			expectedUsdcAtomic: polyMergeJobs.expectedUsdcAtomic,
			confirmedAt: polyMergeJobs.confirmedAt,
		})
		.from(polyMergeJobs)
		.where(
			and(
				eq(polyMergeJobs.billingAccountId, billingAccountId),
				inArray(polyMergeJobs.conditionId, uniqueConds),
				eq(polyMergeJobs.status, "confirmed"),
				eq(polyMergeJobs.dryRun, false),
				sql`${polyMergeJobs.confirmedAt} IS NOT NULL`,
				...(minConfirmedAt !== undefined
					? [gte(polyMergeJobs.confirmedAt, minConfirmedAt)]
					: []),
			),
		)
		.orderBy(asc(polyMergeJobs.confirmedAt), asc(polyMergeJobs.id));
	const map = new Map<string, ConfirmedMergeJob[]>();
	for (const row of rows) {
		if (!row.confirmedAt) continue;
		const cond = row.conditionId.toLowerCase();
		const list = map.get(cond) ?? [];
		list.push({
			id: row.id,
			yesPositionId: row.yesPositionId,
			noPositionId: row.noPositionId,
			mergeAmountAtomic: row.mergeAmountAtomic,
			expectedUsdcAtomic: row.expectedUsdcAtomic,
			confirmedAtMs: row.confirmedAt.getTime(),
		});
		map.set(cond, list);
	}
	return map;
}

const nullText = sql<string | null>`NULL::text`;

function accountReadStatement(
	db: PostgresJsDatabase<Record<string, unknown>>,
	billingAccountId: string,
	wants: readonly AccountReadWant[],
): Promise<AccountReadRow[]> {
	const f = polyCopyTradeFills;
	const exposureWants = wants.filter((w) => w.kind === "exposure");
	// One statement carries lots when any member asks; the others drop them.
	const withLots = exposureWants.some((w) => w.withLots);
	const openWants = wants.filter((w) => w.kind === "open");
	const tokenId = sql<string | null>`${f.attributes}->>'token_id'`;
	const exposure = () => {
		const e = exposureExpressions();
		return db
			.select({
				k: sql<string | null>`'e'::text`,
				mk: sql<string | null>`${f.marketId}::text`,
				tg: sql<string | null>`${f.targetId}::text`,
				tk: sql<string | null>`${tokenId}::text`,
				a1: sql<string | null>`${f.algorithmId}::text`,
				a2: sql<string | null>`${e.executedShares}::text`,
				a3: sql<string | null>`${e.executedUsdc}::text`,
				a4: sql<string | null>`${e.openOrders}::text`,
				a5: sql<string | null>`${e.lastIncrease}::text`,
				a6: withLots ? sql<string | null>`${e.lots}::text` : nullText,
				a7: sql<string | null>`${e.sellShares}::text`,
				a8: nullText,
				a9: nullText,
				a10: nullText,
				a11: nullText,
				lv: sql<
					string | null
				>`CASE WHEN ${e.hasLiveExposure} THEN '1' ELSE '0' END`,
			})
			.from(f)
			.where(
				and(
					eq(f.billingAccountId, billingAccountId),
					inArray(f.marketId, [
						...new Set(exposureWants.map((w) => w.marketId)),
					]),
					sql`(${notPositionTerminal} OR ${unresolvedOrder})`,
				),
			)
			.groupBy(f.marketId, f.targetId, f.algorithmId, tokenId)
			.having(sql`${e.executedShares} > 0 OR ${e.openOrders} > 0`);
	};
	const open = () =>
		db
			.select({
				k: sql<string | null>`'o'::text`,
				mk: sql<string | null>`${f.marketId}::text`,
				tg: sql<string | null>`${f.targetId}::text`,
				tk: sql<string | null>`${tokenId}::text`,
				a1: sql<string | null>`${f.clientOrderId}::text`,
				a2: sql<string | null>`${f.fillId}::text`,
				a3: sql<string | null>`${f.orderId}::text`,
				a4: sql<string | null>`${f.status}::text`,
				a5: sql<
					string | null
				>`floor(extract(epoch from ${f.createdAt}) * 1000)::bigint::text`,
				a6: sql<string | null>`${f.mode}::text`,
				a7: sql<string | null>`${f.attributes}->>'quote_level'`,
				a8: sql<string | null>`${f.attributes}->>'size_usdc'`,
				a9: sql<string | null>`(${f.attributes}->'placement_meta')::text`,
				a10: sql<string | null>`${f.attributes}->>'limit_price'`,
				a11: sql<string | null>`${f.attributes}->>'side'`,
				lv: nullText,
			})
			.from(f)
			.where(
				and(
					eq(f.billingAccountId, billingAccountId),
					or(
						...openWants.map((w) =>
							and(
								eq(f.algorithmId, w.algorithmId),
								eq(f.targetId, w.targetId),
								eq(f.marketId, w.marketId),
							),
						),
					),
					inArray(tokenId, [
						...new Set(openWants.flatMap((w) => [...w.tokenIds])),
					]),
					restingOrder,
				),
			);
	const query =
		exposureWants.length === 0
			? open()
			: openWants.length === 0
				? exposure()
				: exposure().unionAll(open());
	return query.then((rows) =>
		rows.map((r) => ({
			k: r.k,
			mk: r.mk,
			tg: r.tg,
			tk: r.tk,
			a: [r.a1, r.a2, r.a3, r.a4, r.a5, r.a6, r.a7, r.a8, r.a9, r.a10, r.a11],
			...(r.lv !== undefined ? { lv: r.lv } : {}),
		})),
	);
}

export function createOrderLedger(deps: OrderLedgerDeps): OrderLedger {
	if (!deps.readDb) {
		throw new Error("order_ledger_read_db_required");
	}
	if (!deps.hotDb) {
		throw new Error("order_ledger_hot_db_required");
	}
	const log = deps.logger.child({ component: "order-ledger" });
	// task.1791071195 stage 2 - where the reconciler's canceled sweep resumes: rows older than
	// this. Undefined starts at the newest canceled row. Process memory only: a restart begins
	// again from the newest rows, so a backlog never has to be re-walked from the oldest.
	let canceledSweepCursor: Date | undefined;
	// Ticks the sweep has stayed on one page because it returned every slot asked for (more
	// eligible rows may remain on it); bounded so one dense page can never wedge the sweep.
	let canceledStayTicks = 0;
	// bug.5129 / story.5041 — per-order placement/cancel writes go directly to
	// `deps.hotDb` (trading pool) and maker reads go directly to `deps.readDb`
	// (service_read pool) with zero fallback to `deps.db`.
	// task.1791071087 (LEDGER_TIMING): each call records its pool's wait and exec
	// time into the caller's open ledger-op record (`ledger-timing.ts`).
	const onHotPool = async <T>(
		write: (db: AnyDb, marks: DbTimingMarks) => Promise<T>,
	): Promise<T> => timeDbOnPool("trading", (marks) => write(deps.hotDb, marks));

	// bug.5263 — one maker read gate on every environment, as wide as the read
	// pool, shared across tenants. Queue before acquisition so the guard's risk
	// reads go ahead of queued session reads. Admission and driver wait both
	// count toward service_read wait.
	// bug.5264 — one summary line per minute of the gate's own admissions:
	// statements and members per op, with since-boot totals, so counts survive
	// lost log lines (maker-ledger-lane decision 7).
	const gate = createMakerReadGate(deps.makerReadConcurrency, {
		onMinute: (summary) =>
			log.info(
				{
					event: EVENT_NAMES.POLY_MAKER_READ_GATE_MINUTE,
					window_start: new Date(summary.window_start_ms).toISOString(),
					width: summary.width,
					ops: summary.ops,
				},
				"maker read gate minute",
			),
	});
	type MakerReadDb = PostgresJsDatabase<Record<string, unknown>>;
	// Deadlines (bug.5200, bug.5263). A guard read's 2.5 s deadline counts its
	// queue wait, and an expired guard read never runs. A session read has no
	// caller deadline, as ungated production reads had none before bug.5263: it
	// is bounded server-side by the read connection's statement_timeout
	// (min(10 s, role default), ROLE_BOUNDED_TIMEOUT; 2 s on the service role
	// today) and, on a silent connection, by the read
	// handle's 15 s stall recycle (RECYCLE_RULE). A slot frees when its read
	// settles, so the gate never holds more reads than the pool is wide.
	// bug.5264: a guard read names the op that held a slot longest while it
	// waited (`noteAhead`), at admission or, if its deadline fires first, then.
	const runGuardRead = <T>(
		tag: MakerReadTag,
		run: (admission: MakerReadAdmission) => Promise<T>,
		noteAhead: (ahead: MakerReadAhead) => void,
	): Promise<T> => {
		const deadlineAt = Date.now() + MAKER_READ_DEADLINE_MS;
		let done = false;
		let admitted = false;
		let aheadSoFar: (() => MakerReadAhead) | null = null;
		let timer: ReturnType<typeof setTimeout> | undefined;
		return new Promise<T>((resolve, reject) => {
			const expire = () => {
				if (done) return;
				done = true;
				if (!admitted && aheadSoFar) noteAhead(aheadSoFar());
				noteServiceReadTimeout(deps.readDb);
				reject(makerReadTimeoutError());
			};
			timer = setTimeout(expire, MAKER_READ_DEADLINE_MS);
			void gate.run(
				"guard",
				{
					...tag,
					onWaiting: (peek) => {
						aheadSoFar = peek;
					},
				},
				async (admission) => {
					if (done) {
						admission.skip();
						return;
					}
					admitted = true;
					if (admission.ahead) noteAhead(admission.ahead);
					if (deadlineAt - Date.now() <= 0) {
						admission.skip();
						clearTimeout(timer);
						expire();
						return;
					}
					try {
						const value = await run(admission);
						if (done) return;
						done = true;
						clearTimeout(timer);
						resolve(value);
					} catch (err) {
						if (done) return;
						done = true;
						clearTimeout(timer);
						reject(err);
					}
				},
			);
		});
	};
	// bug.5224 / bug.5263: a single-SELECT maker read is one statement (one round
	// trip), not BEGIN / SET LOCAL / SELECT / COMMIT, on every environment.
	// bug.5264: every read names its op (the ledger_timing op), so the gate's
	// minute line counts statements per op.
	const runMakerRead = <T>(
		tag: MakerReadTag,
		fn: (db: MakerReadDb) => Promise<T>,
		cls: MakerReadClass = "session",
	): Promise<T> =>
		timeDbOnPool("service_read", (marks) => {
			const run = () => {
				marks.held();
				return fn(deps.readDb);
			};
			return cls === "guard"
				? runGuardRead(tag, run, (ahead) => {
						marks.note("ahead_op", ahead.op);
						marks.note("ahead_ms", ahead.ms);
						marks.note("ahead_count", ahead.count);
					})
				: gate.run("session", tag, run);
		});
	// The one multi-statement maker scan keeps its own transaction, each
	// statement bounded by SET LOCAL statement_timeout.
	const runMakerReadTx = <T>(
		tag: MakerReadTag,
		fn: (tx: MakerReadDb) => Promise<T>,
	): Promise<T> =>
		timeDbOnPool("service_read", (marks) =>
			gate.run("session", tag, () =>
				deps.readDb.transaction(async (tx) => {
					marks.held();
					await tx.execute(
						sql`SET LOCAL statement_timeout = '${sql.raw(String(MAKER_READ_DEADLINE_MS))}ms'`,
					);
					return fn(tx);
				}),
			),
		);

	// bug.5301 ONE_ACCOUNT_READ: maker reads of one account that queue behind the
	// gate join one statement, which runs when a slot frees. The batch closes at
	// admission; an idle gate admits a request alone, so statements then equal
	// requests. Each member gets back only its own rows and records its own wait
	// and exec (`marks.held()` at admission).
	interface AccountReadMember {
		readonly want: AccountReadWant;
		readonly enqueuedAt: number;
		readonly marks: DbTimingMarks;
		deliver(rows: readonly AccountReadRow[]): void;
		fail(err: unknown): void;
	}
	const queuedAccountReads = new Map<string, AccountReadMember[]>();
	const scheduleAccountBatch = (billingAccountId: string): void => {
		let batch: AccountReadMember[] = [];
		gate
			.run(
				"session",
				{
					op: "account_batch",
					scope: billingAccountId,
					units: () => batch.length,
					memberEnqueuedAt: () => batch.map((m) => m.enqueuedAt),
				},
				async (admission) => {
					const queued = queuedAccountReads.get(billingAccountId);
					if (!queued || queued.length === 0) {
						queuedAccountReads.delete(billingAccountId);
						admission.skip();
						return;
					}
					const split = takeAccountReadChunk(queued, MAX_ACCOUNT_BATCH_MARKETS);
					batch = split.batch;
					if (split.remainder.length > 0) {
						queuedAccountReads.set(billingAccountId, split.remainder);
						scheduleAccountBatch(billingAccountId);
					} else {
						queuedAccountReads.delete(billingAccountId);
					}
					for (const m of batch) m.marks.held();
					let rows: AccountReadRow[];
					try {
						rows = await accountReadStatement(
							deps.readDb,
							billingAccountId,
							batch.map((m) => m.want),
						);
						if (batch.some((m) => m.want.kind === "exposure")) {
							const withLots = batch.some(
								(m) => m.want.kind === "exposure" && m.want.withLots,
							);
							const withSellRetirements = batch.some(
								(m) =>
									m.want.kind === "exposure" &&
									m.want.withSellRetirements === true,
							);
							rows = await applySellRetirementsToAccountReadRows(
								deps.readDb,
								billingAccountId,
								rows,
								withLots,
								withSellRetirements,
							);
							rows = await applyConfirmedMergesToAccountReadRows(
								deps.readDb,
								billingAccountId,
								rows,
								withLots,
								withSellRetirements,
							);
						}
					} catch (err) {
						// Reject first: a throwing logger must never leave a member waiting.
						for (const m of batch) m.fail(err);
						log.warn(
							{
								event: EVENT_NAMES.ADAPTER_ORDER_LEDGER_SNAPSHOT_ERROR,
								errorCode: "account_read_batch_fail_closed",
								billing_account_id: billingAccountId,
								members: batch.length,
								...safeErrorDimensions(err),
							},
							"order-ledger account read failed; every joined request fails and asks again",
						);
						throw err;
					}
					for (const m of batch) {
						try {
							m.deliver(rows);
						} catch (err) {
							m.fail(err);
						}
					}
				},
			)
			.catch(() => {
				// Every member in `batch` already failed inside the task.
			});
	};
	const joinAccountRead = <T>(
		billingAccountId: string,
		want: AccountReadWant,
		pick: (rows: readonly AccountReadRow[]) => T,
	): Promise<T> =>
		timeDbOnPool(
			"service_read",
			(marks) =>
				new Promise<T>((resolve, reject) => {
					const member: AccountReadMember = {
						want,
						enqueuedAt: Date.now(),
						marks,
						deliver: (rows) => resolve(pick(rows)),
						fail: reject,
					};
					const key = billingAccountId;
					const joined = queuedAccountReads.get(key);
					if (joined) {
						joined.push(member);
						return;
					}
					queuedAccountReads.set(key, [member]);
					scheduleAccountBatch(key);
				}),
		);

	// bug.5281 — the guard statement's plan, once per ledger (the container
	// builds one per process): maker-ledger-lane decision 10. Armed by the first
	// successful windows read; runs when the gate is next idle, as a session-class
	// read, with no ANALYZE and outside timeDbOnPool, so no ledger_timing line
	// carries its time. Its failure is logged and never reaches a guard result.
	let guardPlanArmed = false;
	const armGuardPlanProbe = (
		billingAccountId: string,
		args: { algorithm_id: string; since: Date; night_since: Date },
	): void => {
		if (guardPlanArmed) return;
		guardPlanArmed = true;
		gate.whenIdle(() => {
			void probeGuardPlan(billingAccountId, args);
		});
	};
	const probeGuardPlan = async (
		billingAccountId: string,
		args: { algorithm_id: string; since: Date; night_since: Date },
	): Promise<void> => {
		const startedAt = Date.now();
		const fields = {
			event: EVENT_NAMES.POLY_MAKER_GUARD_READ_PLAN,
			billing_account_id: billingAccountId,
			since_age_ms: Math.max(0, startedAt - args.since.getTime()),
			night_since_age_ms: Math.max(0, startedAt - args.night_since.getTime()),
		};
		try {
			const plan = await gate.run(
				"session",
				{ op: "guard_exposure_plan" },
				async () => {
					// Built without a connection: the probe's only statement is the EXPLAIN.
					const query = algorithmExposureWindowsQuery(
						new QueryBuilder(),
						billingAccountId,
						args,
					).getSQL();
					const result: unknown = await deps.readDb.execute(
						sql`EXPLAIN (FORMAT JSON) ${query}`,
					);
					const detail = planDetailOf(result);
					if (!detail) throw new Error("guard_plan_missing");
					return summarizeDbPlan(detail, {
						conditionColumns: FILL_PLAN_COLUMNS,
					});
				},
			);
			log.info(
				{
					...fields,
					probe: {
						status: "captured",
						durationMs: Date.now() - startedAt,
						plan,
					},
				},
				"maker guard read plan",
			);
		} catch (err) {
			const { err_class, err_code, cause_class, cause_code } =
				safeErrorDimensions(err);
			log.warn(
				{
					...fields,
					probe: {
						status: "failed",
						durationMs: Date.now() - startedAt,
						err_class,
						err_code,
						cause_class,
						cause_code,
					},
				},
				"maker guard read plan",
			);
		}
	};

	// `forTenant(ctx)` opens a `withTenantScope(appDb, ctx.created_by_user_id, ...)`
	// transaction around each tenant-scoped read so Postgres RLS on
	// `poly_copy_trade_{fills,decisions}` (keyed on `current_setting('app.current_user_id',
	// true)`) becomes the runtime backstop — even if a future query forgets the
	// explicit `eq(billingAccountId, ...)` filter, RLS will still strip rows
	// owned by another user. The four read methods (snapshotState,
	// cumulativeIntentForMarketToken, hasOpenForMarket, findOpenForMarket) all
	// go through this path. The two writes (insertPending, recordDecision)
	// continue to use `deps.db` (serviceDb) and stamp `billing_account_id` /
	// `created_by_user_id` explicitly in the row values — they were never the
	// bug.5022 leak surface; task.5012 migrates them onto withTenantScope too.
	// `root` is referenced lazily; the arrow bodies execute after init.
	const buildTenantSurface = (ctx: TenantContext): TenantOrderLedger => {
		const appDb = deps.appDb;
		if (!appDb) {
			throw new Error(
				"OrderLedger.forTenant(ctx) requires deps.appDb to be wired (RLS-enforced app_user role). Pass appDb when constructing the ledger — see nodes/poly/app/src/bootstrap/container.ts.",
			);
		}
		const actor = userActor(toUserId(ctx.created_by_user_id));
		// LEDGER_TIMING: wait = until the RLS transaction runs its first ledger
		// statement (pool acquire, BEGIN, SET LOCAL); exec = the rest.
		const scoped = <T>(
			fn: Parameters<typeof withTenantScope<T, Record<string, unknown>>>[2],
		) =>
			timeDbOnPool("app", (marks) =>
				withTenantScope(
					appDb,
					actor,
					(tx) => {
						marks.held();
						return fn(tx);
					},
					deps.tenantLifetime,
				),
			);
		return {
			snapshotState: (target_id) =>
				scoped(async (tx) =>
					snapshotStateOnDb(tx, target_id, ctx.billing_account_id),
				),
			cumulativeIntentForMarketToken: (market_id, token_id) =>
				cumulativeIntentFailClosed(
					() =>
						scoped(async (tx) =>
							cumulativeIntentImpl(
								tx,
								ctx.billing_account_id,
								market_id,
								token_id,
							),
						),
					ctx.billing_account_id,
					market_id,
					token_id,
				),
			hasOpenForMarket: (args) =>
				scoped(async (tx) =>
					hasOpenForMarketImpl(tx, {
						billing_account_id: ctx.billing_account_id,
						target_id: args.target_id,
						market_id: args.market_id,
						token_id: args.token_id,
					}),
				),
			findOpenForMarket: (args) => {
				assertCanonicalTokenId(args.token_id);
				return scoped(async (tx) =>
					findOpenForMarketImpl(tx, {
						billing_account_id: ctx.billing_account_id,
						target_id: args.target_id,
						market_id: args.market_id,
						token_id: args.token_id,
					}),
				);
			},
			findOpenForMarketSafetyCancellation: (args) =>
				scoped(async (tx) =>
					findOpenForMarketImpl(tx, {
						...args,
						billing_account_id: ctx.billing_account_id,
					}),
				),
			marketExposure: (market_id, options) =>
				scoped(async (tx) =>
					marketExposureImpl(
						tx,
						ctx.billing_account_id,
						market_id,
						options?.with_lots === true,
						options?.with_sell_retirements === true,
					),
				),
			algorithmExposureWindows: (args) =>
				scoped(async (tx) =>
					algorithmExposureWindowsImpl(tx, ctx.billing_account_id, args),
				),
			openAlgorithmConditions: (args) =>
				scoped(async (tx) =>
					openAlgorithmConditionsImpl(
						tx,
						ctx.billing_account_id,
						args.algorithm_id,
					),
				),
			// bug.5022 — writes also run inside `withTenantScope(appDb, ...)` so
			// RLS on `poly_copy_trade_{fills,decisions}` enforces tenant isolation
			// at the DB layer for inserts too, not just reads. The
			// advisory_xact_lock inside `insertPendingOnDb`'s cap path holds for
			// the lifetime of the outer withTenantScope tx (the inner
			// `db.transaction(...)` becomes a SAVEPOINT under the outer tx) —
			// serializing concurrent inserts on the same (billing, market, token)
			// tuple, same semantics as the root path.
			insertPending: async (input: TenantScopedInsertPendingInput) => {
				// bug.5129: the executor's place_timing line reads this as ledger_insert_ms.
				const insertStartedAt = performance.now();
				// Venue read first, OUTSIDE the tenant transaction (see the `mode`
				// param docs on `insertPendingOnDb`), unless the caller's executor
				// already fixed it (task.1791071082).
				const {
					mode_override: modeOverride,
					with_decision: withDecision,
					...pendingInput
				} = input;
				const mode =
					modeOverride ??
					(await deps.resolveExecutionMode(ctx.billing_account_id));
				await scoped(async (tx) => {
					// DECISION_IN_FIRST_INSERT: the decision row first, same transaction.
					if (withDecision) {
						await recordDecisionOnDb(
							tx,
							{
								...withDecision,
								billing_account_id: ctx.billing_account_id,
								created_by_user_id: ctx.created_by_user_id,
							},
							mode,
						);
					}
					return insertPendingOnDb(
						tx,
						{
							...pendingInput,
							billing_account_id: ctx.billing_account_id,
							created_by_user_id: ctx.created_by_user_id,
						},
						mode,
						true,
					);
				});
				noteLedgerInsertMs(
					input.intent,
					Math.round(performance.now() - insertStartedAt),
				);
				return mode;
			},
			readOperation: (target_id, fill_id) =>
				scoped(async (tx) => {
					const [row] = await tx
						.select(LEDGER_ROW_COLUMNS)
						.from(polyCopyTradeFills)
						.where(
							and(
								eq(polyCopyTradeFills.billingAccountId, ctx.billing_account_id),
								eq(polyCopyTradeFills.targetId, target_id),
								eq(polyCopyTradeFills.fillId, fill_id),
							),
						)
						.limit(1);
					return row ? mapLedgerRow(row) : null;
				}),
			markReceipt: (target_id, fill_id, receipt) =>
				scoped((tx) =>
					markReceiptOnDb(
						tx,
						{ client_order_id: receipt.client_order_id, receipt },
						and(
							eq(polyCopyTradeFills.billingAccountId, ctx.billing_account_id),
							eq(polyCopyTradeFills.targetId, target_id),
							eq(polyCopyTradeFills.fillId, fill_id),
							eq(polyCopyTradeFills.clientOrderId, receipt.client_order_id),
						) ?? sql`false`,
						true,
					),
				),
			claimPending: async (input: TenantScopedInsertPendingInput) => {
				const insertStartedAt = performance.now();
				const {
					mode_override: modeOverride,
					with_decision: withDecision,
					...pendingInput
				} = input;
				if (withDecision) {
					throw new Error("claimPending does not carry a decision row");
				}
				const mode =
					modeOverride ??
					(await deps.resolveExecutionMode(ctx.billing_account_id));
				const inserted = await scoped(async (tx) =>
					insertPendingOnDb(
						tx,
						{
							...pendingInput,
							billing_account_id: ctx.billing_account_id,
							created_by_user_id: ctx.created_by_user_id,
						},
						mode,
						true,
					),
				);
				noteLedgerInsertMs(
					input.intent,
					Math.round(performance.now() - insertStartedAt),
				);
				return { inserted, mode };
			},
			recordDecision: async (input: TenantScopedRecordDecisionInput) => {
				const mode =
					input.mode_override ??
					(await deps.resolveExecutionMode(ctx.billing_account_id));
				const { mode_override: _modeOverride, ...decision } = input;
				return scoped(async (tx) =>
					recordDecisionOnDb(
						tx,
						{
							...decision,
							billing_account_id: ctx.billing_account_id,
							created_by_user_id: ctx.created_by_user_id,
						},
						mode,
					),
				);
			},
		};
	};

	/**
	 * Key-order-independent JSONB equality so in-batch snapshot checks match
	 * Postgres `IS DISTINCT FROM` semantics before issuing any DB statement.
	 */
	function jsonValueEquals(a: unknown, b: unknown): boolean {
		if (Object.is(a, b)) return true;
		if (typeof a !== typeof b || a === null || b === null) return false;
		if (Array.isArray(a) || Array.isArray(b)) {
			return (
				Array.isArray(a) &&
				Array.isArray(b) &&
				a.length === b.length &&
				a.every((item, index) => jsonValueEquals(item, b[index]))
			);
		}
		if (typeof a === "object") {
			const recA = a as Record<string, unknown>;
			const recB = b as Record<string, unknown>;
			const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
			const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
			if (keysA.length !== keysB.length) return false;
			return keysA.every(
				(k) =>
					Object.hasOwn(recB, k) &&
					recB[k] !== undefined &&
					jsonValueEquals(recA[k], recB[k]),
			);
		}
		return false;
	}

	/**
	 * maker-ledger-lane decision 3 — one billing account's snapshots and decision
	 * rows in ONE statement on the trading pool (`deps.hotDb`). Snapshots are
	 * content-addressed (ON CONFLICT DO NOTHING); a snapshot id already stored
	 * with different content writes no decision row and throws
	 * `algorithm_input_snapshot_collision`, as the per-row path does.
	 */
	async function writeDecisionBatchOnDb(
		rows: readonly DecisionBatchRow[],
	): Promise<void> {
		const first = rows[0];
		if (!first) return;
		const billingAccountId = first.tenant.billing_account_id;
		const createdByUserId = first.tenant.created_by_user_id;
		const snapshots = new Map<string, OrderLedgerAlgorithmInputSnapshot>();
		const decisions: Array<Record<string, unknown>> = [];
		for (const row of rows) {
			if (
				row.tenant.billing_account_id !== billingAccountId ||
				row.tenant.created_by_user_id !== createdByUserId
			) {
				throw new Error("decision_batch_mixed_tenants");
			}
			// FORTENANT_RUNS_UNDER_RLS amendment: self-managed quote families only.
			if (
				row.input_snapshot &&
				!isSelfManagedQuoteAlgorithmId(row.input_snapshot.algorithm_id)
			) {
				throw new Error("decision_batch_family_only");
			}
			if (row.input_snapshot) {
				const existing = snapshots.get(row.input_snapshot.input_snapshot_id);
				if (existing) {
					if (
						existing.algorithm_id !== row.input_snapshot.algorithm_id ||
						existing.input_contract_version !==
							row.input_snapshot.input_contract_version ||
						!jsonValueEquals(
							existing.canonical_input,
							row.input_snapshot.canonical_input,
						) ||
						!jsonValueEquals(existing.quality, row.input_snapshot.quality)
					) {
						throw new Error("algorithm_input_snapshot_collision");
					}
				} else {
					snapshots.set(
						row.input_snapshot.input_snapshot_id,
						row.input_snapshot,
					);
				}
			}
			if (!row.decision) continue;
			const decision = row.decision;
			const lineage = readAlgorithmLineage(decision.lineage ?? decision.intent);
			if (!isSelfManagedQuoteAlgorithmId(lineage?.algorithm_id)) {
				throw new Error("decision_batch_family_only");
			}
			assertSnapshotIdentity(
				lineage,
				row.input_snapshot ?? undefined,
				decision.intent,
			);
			decisions.push({
				target_id: decision.target_id,
				fill_id: decision.fill_id,
				outcome: decision.outcome,
				reason: decision.reason,
				intent: decision.intent,
				receipt: decision.receipt,
				decided_at: decision.decided_at.toISOString(),
				mode: row.mode,
				algorithm_id: lineage?.algorithm_id ?? null,
				algorithm_version_id: lineage?.algorithm_version_id ?? null,
				config_hash: lineage?.config_hash ?? null,
				input_snapshot_id: lineage?.input_snapshot_id ?? null,
				assignment_id: lineage?.assignment_id ?? null,
				correlation_id: lineage?.correlation_id ?? null,
			});
		}
		const snapshotJson = JSON.stringify(
			[...snapshots.values()].map((snapshot) => ({
				input_snapshot_id: snapshot.input_snapshot_id,
				algorithm_id: snapshot.algorithm_id,
				input_contract_version: snapshot.input_contract_version,
				canonical_input: snapshot.canonical_input,
				quality: snapshot.quality,
			})),
		);
		const decisionJson = JSON.stringify(decisions);
		const result = await timeDbOnPool("trading", async (marks) => {
			const out = await deps.hotDb.execute(sql`
        WITH snap_in AS (
          SELECT * FROM jsonb_to_recordset(${snapshotJson}::jsonb) AS s(
            input_snapshot_id text, algorithm_id text, input_contract_version text,
            canonical_input jsonb, quality jsonb)
        ),
        collide AS (
          SELECT s.input_snapshot_id FROM snap_in s
          JOIN ${polyAlgorithmInputSnapshots} e
            ON e.billing_account_id = ${billingAccountId}
           AND e.input_snapshot_id = s.input_snapshot_id
          WHERE e.algorithm_id IS DISTINCT FROM s.algorithm_id
             OR e.input_contract_version IS DISTINCT FROM s.input_contract_version
             OR e.canonical_input IS DISTINCT FROM s.canonical_input
             OR e.quality IS DISTINCT FROM s.quality
        ),
        snap_ins AS (
          INSERT INTO ${polyAlgorithmInputSnapshots}
            (billing_account_id, created_by_user_id, input_snapshot_id, algorithm_id,
             input_contract_version, canonical_input, quality)
          SELECT ${billingAccountId}, ${createdByUserId}, s.input_snapshot_id, s.algorithm_id,
                 s.input_contract_version, s.canonical_input, s.quality
          FROM snap_in s
          WHERE NOT EXISTS (SELECT 1 FROM collide)
          ON CONFLICT (billing_account_id, input_snapshot_id) DO NOTHING
          RETURNING 1
        ),
        dec_ins AS (
          INSERT INTO ${polyCopyTradeDecisions}
            (billing_account_id, created_by_user_id, target_id, fill_id, outcome, reason,
             intent, receipt, decided_at, mode, algorithm_id, algorithm_version_id,
             config_hash, input_snapshot_id, assignment_id, correlation_id)
          SELECT ${billingAccountId}, ${createdByUserId}, d.target_id::uuid, d.fill_id,
                 d.outcome, d.reason, d.intent, d.receipt, d.decided_at::timestamptz,
                 d.mode, d.algorithm_id, d.algorithm_version_id, d.config_hash,
                 d.input_snapshot_id, d.assignment_id, d.correlation_id
          FROM jsonb_to_recordset(${decisionJson}::jsonb) AS d(
            target_id text, fill_id text, outcome text, reason text, intent jsonb,
            receipt jsonb, decided_at text, mode text, algorithm_id text,
            algorithm_version_id text, config_hash text, input_snapshot_id text,
            assignment_id text, correlation_id text)
          WHERE NOT EXISTS (SELECT 1 FROM collide)
          RETURNING 1
        )
        SELECT
          (SELECT count(*) FROM dec_ins)::int AS written,
          (SELECT count(*) FROM snap_ins)::int AS snapshots_written,
          (SELECT count(*) FROM collide)::int AS collisions,
          ${STATEMENT_EXEC_MS_SQL} AS exec_ms
      `);
			const [row] = out as unknown as Array<{
				written: number;
				collisions: number;
				exec_ms: unknown;
			}>;
			marks.exec(row?.exec_ms);
			return row;
		});
		if (Number(result?.collisions ?? 0) > 0) {
			throw new Error("algorithm_input_snapshot_collision");
		}
		if (Number(result?.written ?? -1) !== decisions.length) {
			throw new Error("decision_batch_incomplete");
		}
	}

	// Loose `db` type for shared impl helpers — accepts both a
	// `PostgresJsDatabase` (the legacy root path, `deps.db`) and the `tx`
	// handed to us by `withTenantScope` (forTenant path), which is a
	// postgres-js `PgTransaction`. Same driver, slightly different generic
	// shapes; carrying the union through every helper signature isn't worth
	// it. Internal — not exposed.
	// biome-ignore lint/suspicious/noExplicitAny: structural widening between PgDatabase + PgTransaction
	type AnyDb = any;

	async function snapshotStateOnDb(
		db: AnyDb,
		target_id: string,
		billing_account_id: string,
	): Promise<StateSnapshot> {
		try {
			const [spendRows, rateRows, cidRows, positionRows] = await Promise.all([
				db
					.select({
						spent: sum(
							sql<string>`COALESCE((${polyCopyTradeFills.attributes}->>'size_usdc')::numeric, 0)`,
						),
					})
					.from(polyCopyTradeFills)
					.where(
						and(
							eq(polyCopyTradeFills.billingAccountId, billing_account_id),
							eq(polyCopyTradeFills.targetId, target_id),
							gte(
								polyCopyTradeFills.createdAt,
								sql`date_trunc('day', now() at time zone 'utc') at time zone 'utc'`,
							),
						),
					),
				db
					.select({ n: count() })
					.from(polyCopyTradeFills)
					.where(
						and(
							eq(polyCopyTradeFills.billingAccountId, billing_account_id),
							eq(polyCopyTradeFills.targetId, target_id),
							gte(polyCopyTradeFills.createdAt, sql`now() - interval '1 hour'`),
						),
					),
				// bug.5023: bound the COID/fill_id dedup window to the last
				// SNAPSHOT_DEDUP_WINDOW_DAYS days + cap at SNAPSHOT_DEDUP_ROW_CAP.
				// Pre-bug.5023 this query was unbounded — it returned every fill row
				// this tenant had ever written for this target, hydrated into JS heap
				// as two parallel string[]s on every fill processed by mirror-pipeline.
				// The DEDUP_WINDOW_IS_BOUNDED invariant + the PK `(target_id, fill_id)`
				// ON CONFLICT DO NOTHING backstop together guarantee correctness: any
				// older COID/fill_id that escapes the window collides on insert and
				// is a silent no-op. ORDER BY ... DESC + LIMIT keeps the most-recent
				// rows, which are the ones the cursor-bounded fill stream could
				// plausibly replay.
				db
					.select({
						cid: polyCopyTradeFills.clientOrderId,
						fill_id: polyCopyTradeFills.fillId,
					})
					.from(polyCopyTradeFills)
					.where(
						and(
							eq(polyCopyTradeFills.billingAccountId, billing_account_id),
							eq(polyCopyTradeFills.targetId, target_id),
							gte(
								polyCopyTradeFills.createdAt,
								sql`now() - interval '${sql.raw(String(SNAPSHOT_DEDUP_WINDOW_DAYS))} days'`,
							),
						),
					)
					.orderBy(desc(polyCopyTradeFills.createdAt))
					.limit(SNAPSHOT_DEDUP_ROW_CAP),
				db
					.select({
						market_id: polyCopyTradeFills.marketId,
						token_id: sql<
							string | null
						>`${polyCopyTradeFills.attributes}->>'token_id'`,
						net_shares: sql<string>`COALESCE(SUM(
                CASE WHEN ${polyCopyTradeFills.attributes}->>'side' = 'BUY'
                       THEN  (${polyCopyTradeFills.attributes}->>'size_usdc')::numeric / NULLIF((${polyCopyTradeFills.attributes}->>'limit_price')::numeric, 0)
                     WHEN ${polyCopyTradeFills.attributes}->>'side' = 'SELL'
                       THEN -((${polyCopyTradeFills.attributes}->>'size_usdc')::numeric / NULLIF((${polyCopyTradeFills.attributes}->>'limit_price')::numeric, 0))
                     ELSE 0 END
              ), 0)`,
						gross_usdc_in: sql<string>`COALESCE(SUM(
                CASE WHEN ${polyCopyTradeFills.attributes}->>'side' = 'BUY'
                       THEN (${polyCopyTradeFills.attributes}->>'size_usdc')::numeric
                     ELSE 0 END
              ), 0)`,
						gross_shares_in: sql<string>`COALESCE(SUM(
                CASE WHEN ${polyCopyTradeFills.attributes}->>'side' = 'BUY'
                       THEN (${polyCopyTradeFills.attributes}->>'size_usdc')::numeric / NULLIF((${polyCopyTradeFills.attributes}->>'limit_price')::numeric, 0)
                     ELSE 0 END
              ), 0)`,
					})
					.from(polyCopyTradeFills)
					.where(
						and(
							eq(polyCopyTradeFills.billingAccountId, billing_account_id),
							eq(polyCopyTradeFills.targetId, target_id),
							inArray(polyCopyTradeFills.status, [
								"pending",
								"open",
								"filled",
								"partial",
							]),
							sql`(${unresolvedOrder} OR ${activeRestingPosition})`,
						),
					)
					.groupBy(
						polyCopyTradeFills.marketId,
						sql`${polyCopyTradeFills.attributes}->>'token_id'`,
					),
			]);

			return {
				today_spent_usdc: Number(spendRows[0]?.spent ?? 0),
				fills_last_hour: Number(rateRows[0]?.n ?? 0),
				already_placed_ids: cidRows.map((r: { cid: string }) => r.cid),
				placed_fill_ids: cidRows.map((r: { fill_id: string }) => r.fill_id),
				position_aggregates: materializeIntentAggregates(positionRows),
			};
		} catch (err: unknown) {
			log.warn(
				{
					event: EVENT_NAMES.ADAPTER_ORDER_LEDGER_SNAPSHOT_ERROR,
					errorCode: "snapshot_fail_closed",
					target_id,
					billing_account_id,
					...safeErrorDimensions(err),
				},
				"order-ledger snapshot failed; returning zeroes",
			);
			return {
				today_spent_usdc: 0,
				fills_last_hour: 0,
				already_placed_ids: [],
				placed_fill_ids: [],
				position_aggregates: [],
			};
		}
	}

	async function cumulativeIntentImpl(
		db: AnyDb,
		billing_account_id: string,
		market_id: string,
		token_id: string,
	): Promise<number> {
		const rows = await db
			.select({
				sum: sum(reservedIntentUsdc),
			})
			.from(polyCopyTradeFills)
			.where(
				and(
					eq(polyCopyTradeFills.billingAccountId, billing_account_id),
					eq(polyCopyTradeFills.marketId, market_id),
					sql`${polyCopyTradeFills.attributes}->>'token_id' = ${token_id}`,
				),
			);
		const total = Number(rows[0]?.sum ?? 0);
		if (!Number.isFinite(total) || total < 0)
			throw new Error("invalid_reservation");
		return total;
	}

	// Catch outside the entire tenant transaction: an SQL error aborts PostgreSQL's
	// transaction even when an inner callback catches it and returns Infinity.
	async function cumulativeIntentFailClosed(
		read: () => Promise<number>,
		billing_account_id: string,
		market_id: string,
		token_id: string,
	): Promise<number> {
		try {
			return await read();
		} catch (err: unknown) {
			log.warn(
				{
					event: EVENT_NAMES.ADAPTER_ORDER_LEDGER_SNAPSHOT_ERROR,
					errorCode: "cumulative_intent_fail_closed",
					billing_account_id,
					market_id,
					token_id,
					...safeErrorDimensions(err),
				},
				"order-ledger cumulativeIntentForMarketToken failed; returning Infinity (skip placement)",
			);
			return Number.POSITIVE_INFINITY;
		}
	}

	async function hasOpenForMarketImpl(
		db: AnyDb,
		args: {
			billing_account_id: string;
			target_id: string;
			market_id: string;
			token_id: string;
		},
	): Promise<boolean> {
		try {
			assertCanonicalTokenId(args.token_id);
			const rows = await db
				.select({ cid: polyCopyTradeFills.clientOrderId })
				.from(polyCopyTradeFills)
				.where(
					and(
						eq(polyCopyTradeFills.billingAccountId, args.billing_account_id),
						eq(polyCopyTradeFills.targetId, args.target_id),
						eq(polyCopyTradeFills.marketId, args.market_id),
						sql`${polyCopyTradeFills.attributes}->>'token_id' = ${args.token_id}`,
						restingOrder,
					),
				)
				.limit(1);
			return rows.length > 0;
		} catch (err: unknown) {
			log.warn(
				{
					event: EVENT_NAMES.ADAPTER_ORDER_LEDGER_SNAPSHOT_ERROR,
					errorCode: "has_open_for_market_fail_closed",
					billing_account_id: args.billing_account_id,
					target_id: args.target_id,
					market_id: args.market_id,
					...safeErrorDimensions(err),
				},
				"order-ledger hasOpenForMarket failed; returning true (skip placement)",
			);
			return true;
		}
	}

	function logMergeReducerWarnings(
		billingAccountId: string,
		conditionId: string,
		res: {
			exceedsOpenLotsCount: number;
			anomalousCostCount: number;
			invalidProceedsCount: number;
		},
	) {
		if (res.exceedsOpenLotsCount > 0) {
			log.warn(
				{
					event: EVENT_NAMES.POLY_LEDGER_MERGE_EXCEEDS_OPEN_LOTS,
					errorCode: "merge_exceeds_open_lots",
					billing_account_id: billingAccountId,
					condition_id: conditionId,
					count: res.exceedsOpenLotsCount,
				},
				"confirmed merge amount exceeds open paired lots; clamping retirement",
			);
		}
		if (res.anomalousCostCount > 0) {
			log.warn(
				{
					event: EVENT_NAMES.POLY_LEDGER_MERGE_RETIRED_COST_ANOMALOUS,
					errorCode: "merge_retired_cost_anomalous",
					billing_account_id: billingAccountId,
					condition_id: conditionId,
					count: res.anomalousCostCount,
				},
				"confirmed merge retired lot with missing/non-positive cost; clamping job loss >= 0",
			);
		}
		if (res.invalidProceedsCount > 0) {
			log.warn(
				{
					event: EVENT_NAMES.POLY_LEDGER_MERGE_RETIRED_COST_ANOMALOUS,
					errorCode: "merge_invalid_proceeds",
					billing_account_id: billingAccountId,
					condition_id: conditionId,
					count: res.invalidProceedsCount,
				},
				"confirmed merge had invalid atomic amount or proceeds; skipping credit",
			);
		}
	}

	async function computeMarketMergeAdjustments(
		db: AnyDb,
		billingAccountId: string,
		conditionIds: readonly string[],
	): Promise<
		Map<
			string,
			{
				holderKey: string;
				retiredSharesByToken: Map<string, number>;
				retiredCostByToken: Map<string, number>;
				liveOrigSharesByToken: Map<string, number>;
				remainingByToken: Map<string, TimedMergeableLot[]>;
			}
		>
	> {
		const jobsByCond = await readConfirmedMergeJobsByCondition(
			db,
			billingAccountId,
			conditionIds,
		);
		const adjustments = new Map<
			string,
			{
				holderKey: string;
				retiredSharesByToken: Map<string, number>;
				retiredCostByToken: Map<string, number>;
				liveOrigSharesByToken: Map<string, number>;
				remainingByToken: Map<string, TimedMergeableLot[]>;
			}
		>();
		if (jobsByCond.size === 0) return adjustments;

		const mergedConds = [...jobsByCond.keys()];
		const lotAt = mergeLotAtSql();
		const lotUsdc = mergeLotUsdcSql();
		const tokenId = sql<
			string | null
		>`${polyCopyTradeFills.attributes}->>'token_id'`;
		const fillRows: SellRetirementFillRow[] = await db
			.select({
				marketId: polyCopyTradeFills.marketId,
				targetId: polyCopyTradeFills.targetId,
				algorithmId: polyCopyTradeFills.algorithmId,
				tokenId,
				mode: polyCopyTradeFills.mode,
				side: sql<string | null>`${polyCopyTradeFills.attributes}->>'side'`,
				clientOrderId: polyCopyTradeFills.clientOrderId,
				shares: polyCopyTradeFills.shares,
				lotUsdc,
				lotAt,
				createdAt: polyCopyTradeFills.createdAt,
			})
			.from(polyCopyTradeFills)
			.where(
				and(
					eq(polyCopyTradeFills.billingAccountId, billingAccountId),
					inArray(normalizedMarketConditionSql(), mergedConds),
					sql`${polyCopyTradeFills.mode} = 'live'`,
					notPositionTerminal,
					sql`${polyCopyTradeFills.shares} > 0`,
				),
			)
			.orderBy(asc(lotAt), asc(polyCopyTradeFills.clientOrderId));

		const rowsByCond = new Map<string, typeof fillRows>();
		for (const r of fillRows) {
			const cond = normalizeConditionIdFromMarketId(r.marketId);
			const list = rowsByCond.get(cond) ?? [];
			list.push(r);
			rowsByCond.set(cond, list);
		}

		for (const cond of mergedConds) {
			const condJobs = jobsByCond.get(cond) ?? [];
			const condRows = rowsByCond.get(cond) ?? [];
			if (condRows.length === 0) continue;

			const holders = new Set<string>();
			let minOpenLotCreatedAtMs = Number.POSITIVE_INFINITY;
			for (const r of condRows) {
				if (isSellSide(r.side)) continue;
				holders.add(`${r.targetId}\0${r.algorithmId ?? ""}`);
				const createdMs = r.createdAt.getTime();
				if (createdMs < minOpenLotCreatedAtMs)
					minOpenLotCreatedAtMs = createdMs;
			}
			if (holders.size === 0) continue;
			if (holders.size !== 1) {
				log.warn(
					{
						event: EVENT_NAMES.POLY_LEDGER_MERGE_ATTRIBUTION_AMBIGUOUS,
						errorCode: "merge_attribution_ambiguous",
						billing_account_id: billingAccountId,
						condition_id: cond,
						holder_count: holders.size,
					},
					"skipping confirmed merge subtraction due to multiple live holders",
				);
				continue;
			}
			const eligibleJobs = condJobs.filter(
				(j) => j.confirmedAtMs >= minOpenLotCreatedAtMs,
			);
			if (eligibleJobs.length === 0) continue;

			const holderKey = [...holders][0] as string;
			// Retire only this holder's live SELL fills chronologically before merge
			// reduction so foreign target/algorithm/mode SELLs cannot retire its BUY lots.
			const holderRows = condRows.filter(
				(r) =>
					r.mode === "live" &&
					`${r.targetId}\0${r.algorithmId ?? ""}` === holderKey,
			);
			const sellRetired = retireSellFillsChronologically(holderRows);
			const lotsByToken = new Map<string, TimedMergeableLot[]>();
			const liveOrigSharesByToken = new Map<string, number>();
			for (const [tk, remLots] of sellRetired.remainingByToken) {
				const orderedLots = remLots.slice().sort(compareLotOrder);
				lotsByToken.set(tk, orderedLots);
				liveOrigSharesByToken.set(tk, sumMergeableShares(orderedLots));
			}

			const res = applyConfirmedMergesFifo({
				lotsByToken,
				jobs: eligibleJobs,
			});
			logMergeReducerWarnings(billingAccountId, cond, res);
			if (res.appliedJobs === 0) continue;
			adjustments.set(cond, {
				holderKey,
				retiredSharesByToken: res.retiredSharesByToken,
				retiredCostByToken: res.retiredCostByToken,
				liveOrigSharesByToken,
				remainingByToken: res.remainingByToken,
			});
		}
		return adjustments;
	}

	/**
	 * Mode-agnostic SELL FIFO retirement pass (`task.1791071408`): runs strictly
	 * before confirmed-merge reduction across both `paper` and `live` rows,
	 * partitioned by `mode` so paper and live fills never cross-retire.
	 */
	async function computeMarketSellAdjustments(
		db: AnyDb,
		billingAccountId: string,
		marketIds: readonly string[],
	): Promise<
		Map<
			string,
			{
				postSellShares: number;
				postSellUsdc: number;
				remainingLots: TimedMergeableLot[];
				appliedSellClientOrderIds: string[];
				retiredSellShares: number;
				retiredSellCostUsdc: number;
				lastSellAtMs: number | null;
			}
		>
	> {
		const uniqueMarkets = [...new Set(marketIds.filter(Boolean))];
		const out = new Map<
			string,
			{
				postSellShares: number;
				postSellUsdc: number;
				remainingLots: TimedMergeableLot[];
				appliedSellClientOrderIds: string[];
				retiredSellShares: number;
				retiredSellCostUsdc: number;
				lastSellAtMs: number | null;
			}
		>();
		if (uniqueMarkets.length === 0) return out;
		const lotAt = mergeLotAtSql();
		const lotUsdc = mergeLotUsdcSql();
		const tokenId = sql<
			string | null
		>`${polyCopyTradeFills.attributes}->>'token_id'`;
		const fillRows: SellRetirementFillRow[] = await db
			.select({
				marketId: polyCopyTradeFills.marketId,
				targetId: polyCopyTradeFills.targetId,
				algorithmId: polyCopyTradeFills.algorithmId,
				tokenId,
				mode: polyCopyTradeFills.mode,
				side: sql<string | null>`${polyCopyTradeFills.attributes}->>'side'`,
				clientOrderId: polyCopyTradeFills.clientOrderId,
				shares: polyCopyTradeFills.shares,
				lotUsdc,
				lotAt,
				createdAt: polyCopyTradeFills.createdAt,
			})
			.from(polyCopyTradeFills)
			.where(
				and(
					eq(polyCopyTradeFills.billingAccountId, billingAccountId),
					inArray(polyCopyTradeFills.marketId, uniqueMarkets),
					notPositionTerminal,
					sql`${polyCopyTradeFills.shares} > 0`,
				),
			)
			.orderBy(asc(lotAt), asc(polyCopyTradeFills.clientOrderId));

		const byGroupMode = new Map<
			string,
			{ groupKey: string; rows: SellRetirementFillRow[] }
		>();
		const sellGroups = new Set<string>();
		for (const r of fillRows) {
			if (!r.tokenId) continue;
			const groupKey = `${r.marketId}\0${r.targetId}\0${r.algorithmId ?? ""}\0${r.tokenId}`;
			if (isSellSide(r.side)) sellGroups.add(groupKey);
			const partKey = `${groupKey}\0${r.mode}`;
			const part = byGroupMode.get(partKey) ?? { groupKey, rows: [] };
			part.rows.push(r);
			byGroupMode.set(partKey, part);
		}
		if (sellGroups.size === 0) return out;

		for (const part of byGroupMode.values()) {
			if (!sellGroups.has(part.groupKey)) continue;
			const res = retireSellFillsChronologically(part.rows);
			const existing = out.get(part.groupKey) ?? {
				postSellShares: 0,
				postSellUsdc: 0,
				remainingLots: [],
				appliedSellClientOrderIds: [],
				retiredSellShares: 0,
				retiredSellCostUsdc: 0,
				lastSellAtMs: null,
			};
			for (const lots of res.remainingByToken.values()) {
				for (const lot of lots) {
					existing.postSellShares += lot.shares;
					existing.postSellUsdc += lot.costUsdc;
					existing.remainingLots.push({
						shares: lot.shares,
						costUsdc: lot.costUsdc,
						atMs: lot.atMs,
						clientOrderId: lot.clientOrderId,
						createdAtMs: lot.createdAtMs,
					});
				}
			}
			for (const ids of res.appliedSellIdsByToken.values()) {
				existing.appliedSellClientOrderIds.push(...ids);
			}
			for (const shares of res.retiredSharesByToken.values()) {
				existing.retiredSellShares += shares;
			}
			for (const cost of res.retiredCostUsdcByToken.values()) {
				existing.retiredSellCostUsdc += cost;
			}
			for (const atMs of res.lastSellAtMsByToken.values()) {
				existing.lastSellAtMs =
					existing.lastSellAtMs === null
						? atMs
						: Math.max(existing.lastSellAtMs, atMs);
			}
			out.set(part.groupKey, existing);
		}

		for (const adj of out.values()) {
			if (adj.postSellShares <= MERGE_LOT_DUST_EPS) {
				adj.postSellShares = 0;
				adj.postSellUsdc = 0;
				adj.remainingLots = [];
			} else {
				adj.postSellUsdc = Math.max(0, adj.postSellUsdc);
				adj.remainingLots.sort(compareLotOrder);
			}
			adj.appliedSellClientOrderIds.sort();
		}
		return out;
	}

	async function applySellRetirementsToAccountReadRows(
		db: AnyDb,
		billingAccountId: string,
		rows: AccountReadRow[],
		withLots: boolean,
		withSellRetirements = false,
	): Promise<AccountReadRow[]> {
		const sellMarketIds = rows
			.filter((r) => r.k === "e" && r.mk !== null && Number(r.a[6] ?? "0") > 0)
			.map((r) => r.mk as string);
		if (sellMarketIds.length === 0) return rows;
		const adjustments = await computeMarketSellAdjustments(
			db,
			billingAccountId,
			sellMarketIds,
		);
		if (adjustments.size === 0) return rows;
		const out: AccountReadRow[] = [];
		for (const row of rows) {
			if (row.k !== "e" || !row.mk || !row.tk) {
				out.push(row);
				continue;
			}
			const key = `${row.mk}\0${row.tg ?? ""}\0${row.a[0] ?? ""}\0${row.tk}`;
			const adj = adjustments.get(key);
			if (!adj) {
				out.push(row);
				continue;
			}
			const openOrders = Number(row.a[3] ?? "0");
			const nextShares = adj.postSellShares;
			const nextUsdc = nextShares === 0 ? 0 : Math.max(0, adj.postSellUsdc);
			const hasSellRetirement =
				adj.retiredSellShares > MERGE_LOT_DUST_EPS || adj.lastSellAtMs !== null;
			if (
				nextShares <= 0 &&
				openOrders <= 0 &&
				!(withSellRetirements && hasSellRetirement)
			)
				continue;
			const nextLots: string | null = withLots
				? adj.remainingLots.length > 0
					? JSON.stringify(
							adj.remainingLots.map((l) => ({
								s: String(l.shares),
								u: String(l.costUsdc),
								a: String(l.atMs),
								c: l.clientOrderId,
							})),
						)
					: null
				: (row.a[5] ?? null);
			const appliedSellJson =
				adj.appliedSellClientOrderIds.length > 0
					? JSON.stringify(adj.appliedSellClientOrderIds)
					: null;
			out.push({
				...row,
				a: [
					row.a[0] ?? null,
					String(nextShares),
					String(nextUsdc),
					row.a[3] ?? null,
					row.a[4] ?? null,
					nextLots,
					row.a[6] ?? null,
					appliedSellJson,
					withSellRetirements && adj.retiredSellShares > MERGE_LOT_DUST_EPS
						? String(adj.retiredSellShares)
						: (row.a[8] ?? null),
					withSellRetirements && adj.retiredSellCostUsdc > MERGE_LOT_DUST_EPS
						? String(adj.retiredSellCostUsdc)
						: (row.a[9] ?? null),
					withSellRetirements && adj.lastSellAtMs !== null
						? String(adj.lastSellAtMs)
						: (row.a[10] ?? null),
				],
			});
		}
		return out;
	}

	async function applyConfirmedMergesToAccountReadRows(
		db: AnyDb,
		billingAccountId: string,
		rows: AccountReadRow[],
		withLots: boolean,
		withSellRetirements = false,
	): Promise<AccountReadRow[]> {
		const conditionIds = rows
			.filter((r) => r.k === "e" && r.mk !== null && r.lv !== "0")
			.map((r) => normalizeConditionIdFromMarketId(r.mk as string));
		if (conditionIds.length === 0) return rows;
		const adjustments = await computeMarketMergeAdjustments(
			db,
			billingAccountId,
			conditionIds,
		);
		if (adjustments.size === 0) return rows;

		const out: AccountReadRow[] = [];
		for (const row of rows) {
			if (row.k !== "e" || !row.mk || !row.tk || row.lv === "0") {
				out.push(row);
				continue;
			}
			const cond = normalizeConditionIdFromMarketId(row.mk);
			const adj = adjustments.get(cond);
			const holderKey = `${row.tg ?? ""}\0${row.a[0] ?? ""}`;
			if (!adj || adj.holderKey !== holderKey) {
				out.push(row);
				continue;
			}
			const retiredShares = adj.retiredSharesByToken.get(row.tk) ?? 0;
			if (!(retiredShares > 0)) {
				out.push(row);
				continue;
			}
			const origShares = Number(row.a[1] ?? "0");
			const origUsdc = Number(row.a[2] ?? "0");
			const openOrders = Number(row.a[3] ?? "0");
			const retiredCost = adj.retiredCostByToken.get(row.tk) ?? 0;
			const rawNextShares = Math.max(0, origShares - retiredShares);
			const nextShares =
				rawNextShares <= MERGE_LOT_DUST_EPS ? 0 : rawNextShares;
			const nextUsdc =
				nextShares === 0 ? 0 : Math.max(0, origUsdc - retiredCost);
			const hasSellRetirement =
				Number(row.a[8] ?? "0") > MERGE_LOT_DUST_EPS || row.a[10] !== null;
			if (
				nextShares <= 0 &&
				openOrders <= 0 &&
				!(withSellRetirements && hasSellRetirement)
			)
				continue;

			const liveOrig = adj.liveOrigSharesByToken.get(row.tk) ?? 0;
			let nextLots: string | null = row.a[5] ?? null;
			if (withLots) {
				if (Math.abs(origShares - liveOrig) <= 1e-6) {
					const rem = adj.remainingByToken.get(row.tk) ?? [];
					nextLots =
						rem.length > 0
							? JSON.stringify(
									rem.map((l) => ({
										s: String(l.shares),
										u: String(l.costUsdc),
										a: String(l.atMs),
										c: l.clientOrderId,
									})),
								)
							: null;
				} else {
					// Mixed paper+live row: never emit un-reconciled lots (fail closed).
					nextLots = null;
				}
			}
			const nextA: AccountReadRow["a"] = [
				row.a[0] ?? null,
				String(nextShares),
				String(nextUsdc),
				row.a[3] ?? null,
				row.a[4] ?? null,
				nextLots,
				row.a[6] ?? null,
				row.a[7] ?? null,
				row.a[8] ?? null,
				row.a[9] ?? null,
				row.a[10] ?? null,
			];
			out.push({ ...row, a: nextA });
		}
		return out;
	}

	/** task.1791071054 — bounded per-(tenant, market) grouped read. */
	async function marketExposureImpl(
		db: AnyDb,
		billingAccountId: string,
		marketId: string,
		withLots = false,
		withSellRetirements = false,
	): Promise<MarketExposureRow[]> {
		const {
			executedUsdc,
			executedShares,
			sellShares,
			openOrders,
			lastIncrease,
			tokenId,
			lots,
			hasLiveExposure,
		} = exposureExpressions();
		const rows: ExposureGroupRow[] = await db
			.select({
				targetId: polyCopyTradeFills.targetId,
				algorithmId: polyCopyTradeFills.algorithmId,
				tokenId,
				executedShares,
				executedUsdc,
				sellShares,
				openOrders,
				lastIncrease,
				hasLiveExposure,
				// bug.5273: the lots aggregate joins the select only when asked for, so
				// the query text and the read count are today's while the key is absent.
				...(withLots ? { lots } : {}),
			})
			.from(polyCopyTradeFills)
			.where(
				and(
					eq(polyCopyTradeFills.billingAccountId, billingAccountId),
					eq(polyCopyTradeFills.marketId, marketId),
					sql`(${notPositionTerminal} OR ${unresolvedOrder})`,
				),
			)
			.groupBy(
				polyCopyTradeFills.targetId,
				polyCopyTradeFills.algorithmId,
				tokenId,
			)
			.having(sql`${executedShares} > 0 OR ${openOrders} > 0`);
		let mapped = rows.map(exposureRowOf);
		if (mapped.length === 0) return mapped;
		// Mode-agnostic SELL FIFO retirement runs strictly before merge reduction.
		if (rows.some((r) => Number(r.sellShares ?? "0") > 0)) {
			const sellAdjustments = await computeMarketSellAdjustments(
				db,
				billingAccountId,
				[marketId],
			);
			if (sellAdjustments.size > 0) {
				const postSell: MarketExposureRow[] = [];
				for (const row of mapped) {
					if (!row.token_id) {
						postSell.push(row);
						continue;
					}
					const key = `${marketId}\0${row.target_id}\0${row.algorithm_id ?? ""}\0${row.token_id}`;
					const adj = sellAdjustments.get(key);
					if (!adj) {
						postSell.push(row);
						continue;
					}
					const hasSellRetirement =
						adj.retiredSellShares > MERGE_LOT_DUST_EPS ||
						adj.lastSellAtMs !== null;
					if (
						adj.postSellShares <= 0 &&
						row.open_orders <= 0 &&
						!(withSellRetirements && hasSellRetirement)
					)
						continue;
					const { lots: _droppedLots, ...rowWithoutLots } = row;
					postSell.push({
						...rowWithoutLots,
						executed_shares: adj.postSellShares,
						executed_usdc: adj.postSellUsdc,
						...(withLots && adj.remainingLots.length > 0
							? {
									lots: adj.remainingLots.map((l) => ({
										shares: l.shares,
										costUsdc: l.costUsdc,
										atMs: l.atMs,
										clientOrderId: l.clientOrderId,
									})),
								}
							: {}),
						...(adj.appliedSellClientOrderIds.length > 0
							? {
									applied_sell_client_order_ids: adj.appliedSellClientOrderIds,
								}
							: {}),
						...(withSellRetirements &&
						adj.retiredSellShares > MERGE_LOT_DUST_EPS
							? { retired_sell_shares: adj.retiredSellShares }
							: {}),
						...(withSellRetirements &&
						adj.retiredSellCostUsdc > MERGE_LOT_DUST_EPS
							? { retired_sell_cost_usdc: adj.retiredSellCostUsdc }
							: {}),
						...(withSellRetirements && adj.lastSellAtMs !== null
							? { last_sell_at_ms: adj.lastSellAtMs }
							: {}),
					});
				}
				mapped = postSell;
				if (mapped.length === 0) return mapped;
			}
		}
		if (
			rows.every(
				(r) => r.hasLiveExposure === false || r.hasLiveExposure === "f",
			)
		) {
			return mapped;
		}
		const adjustments = await computeMarketMergeAdjustments(
			db,
			billingAccountId,
			[normalizeConditionIdFromMarketId(marketId)],
		);
		const adj = adjustments.get(normalizeConditionIdFromMarketId(marketId));
		if (!adj) return mapped;

		const out: MarketExposureRow[] = [];
		for (const row of mapped) {
			const holderKey = `${row.target_id}\0${row.algorithm_id ?? ""}`;
			if (adj.holderKey !== holderKey || !row.token_id) {
				out.push(row);
				continue;
			}
			const retiredShares = adj.retiredSharesByToken.get(row.token_id) ?? 0;
			if (!(retiredShares > 0)) {
				out.push(row);
				continue;
			}
			const retiredCost = adj.retiredCostByToken.get(row.token_id) ?? 0;
			const rawNextShares = Math.max(0, row.executed_shares - retiredShares);
			const nextShares =
				rawNextShares <= MERGE_LOT_DUST_EPS ? 0 : rawNextShares;
			const nextUsdc =
				nextShares === 0 ? 0 : Math.max(0, row.executed_usdc - retiredCost);
			const hasSellRetirement =
				(row.retired_sell_shares ?? 0) > MERGE_LOT_DUST_EPS ||
				row.last_sell_at_ms !== undefined;
			if (
				nextShares <= 0 &&
				row.open_orders <= 0 &&
				!(withSellRetirements && hasSellRetirement)
			)
				continue;

			const liveOrig = adj.liveOrigSharesByToken.get(row.token_id) ?? 0;
			const isPureLive = Math.abs(row.executed_shares - liveOrig) <= 1e-6;
			const { lots: _droppedLots, ...rowWithoutLots } = row;
			out.push({
				...rowWithoutLots,
				executed_shares: nextShares,
				executed_usdc: nextUsdc,
				...(withLots && isPureLive
					? {
							lots: (adj.remainingByToken.get(row.token_id) ?? []).map((l) => ({
								shares: l.shares,
								costUsdc: l.costUsdc,
								atMs: l.atMs,
								clientOrderId: l.clientOrderId,
							})),
						}
					: {}),
			});
		}
		return out;
	}

	/**
	 * bug.5281 — the assignment guard's two windows in one statement
	 * (maker-ledger-lane decision 9): one algorithm's executed fills by (market,
	 * token) since `since`, with the same sums again over rows created at or
	 * after `night_since`. Each array equals the old one-window read.
	 */
	function algorithmExposureWindowsQuery(
		db: AnyDb,
		billingAccountId: string,
		args: {
			algorithm_id: string;
			since: Date;
			night_since: Date;
			include_rewards_maker_open?: boolean;
		},
	) {
		if (!(args.night_since.getTime() >= args.since.getTime())) {
			throw new Error("exposure_window_order");
		}
		const usdc = sql`CASE
      WHEN ${polyCopyTradeFills.attributes}->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$'
        THEN (${polyCopyTradeFills.attributes}->>'filled_size_usdc')::numeric
      ELSE COALESCE(${polyCopyTradeFills.price} * ${polyCopyTradeFills.shares}, 0)
    END`;
		const shares = sql`COALESCE(${polyCopyTradeFills.shares}, 0)`;
		const buyShares = sql`CASE WHEN ${isBuySideSql} THEN ${shares} ELSE 0 END`;
		const buyUsdc = sql`CASE WHEN ${isBuySideSql} THEN ${usdc} ELSE 0 END`;
		const sellSharesExpr = sql`CASE WHEN ${isSellSideSql} THEN ${shares} ELSE 0 END`;
		const inNight = sql`${polyCopyTradeFills.createdAt} >= ${args.night_since.toISOString()}::timestamptz`;
		const inOwnSince = sql`${polyCopyTradeFills.algorithmId} = ${args.algorithm_id} AND ${polyCopyTradeFills.createdAt} >= ${args.since.toISOString()}::timestamptz`;
		const totalShares = sql<string>`COALESCE(SUM(${buyShares}), 0)`;
		const totalUsdc = sql<string>`COALESCE(SUM(${buyUsdc}), 0)`;
		const nightShares = sql<string>`COALESCE(SUM(${buyShares}) FILTER (WHERE ${inNight}), 0)`;
		const nightUsdc = sql<string>`COALESCE(SUM(${buyUsdc}) FILTER (WHERE ${inNight}), 0)`;
		// `own_gross_total` stays strictly BUY-only (never reduced by SELL or MERGE).
		const ownShares = sql<string>`COALESCE(SUM(${buyShares}) FILTER (WHERE ${inOwnSince}), 0)`;
		const ownUsdc = sql<string>`COALESCE(SUM(${buyUsdc}) FILTER (WHERE ${inOwnSince}), 0)`;
		const sellShares = sql<string>`COALESCE(SUM(${sellSharesExpr}), 0)`;
		const tokenId = sql<
			string | null
		>`${polyCopyTradeFills.attributes}->>'token_id'`;
		// task.1791071363 / task.1791071367: retain open/unsettled pre-`risk_start`
		// `poly.rewards-maker` positions (including partial-then-`canceled` fills)
		// for cutover headroom while excluding zero-fill cancels and settled rows.
		// bug.5377: top-level `shares > 0` guarantees every matched canceled row has
		// positive realized shares, eliminating the per-row `filled_size_usdc` regex.
		const openOrPartialCanceled = sql`${polyCopyTradeFills.status} IN ('pending', 'open', 'partial', 'filled', 'canceled')`;
		const windowFilter = args.include_rewards_maker_open
			? sql`(
          (${polyCopyTradeFills.algorithmId} = ${args.algorithm_id} AND ${polyCopyTradeFills.createdAt} >= ${args.since.toISOString()}::timestamptz)
          OR (
            ${polyCopyTradeFills.algorithmId} = ${REWARDS_MAKER_QUOTE_ALGORITHM_ID}
            AND ${openOrPartialCanceled}
            AND ${notPositionTerminal}
          )
        )`
			: and(
					eq(polyCopyTradeFills.algorithmId, args.algorithm_id),
					gte(polyCopyTradeFills.createdAt, args.since),
				);
		// bug.5377: uncorrelated InitPlan evaluates poly_merge_jobs once per query
		// instead of once per grouped row, keeping estimatedCost < 100k (no JIT).
		const hasConfirmedMerge = sql<boolean>`${normalizedMarketConditionSql()} = ANY(ARRAY(
      SELECT DISTINCT pmj.condition_id
      FROM ${polyMergeJobs} AS pmj
      WHERE pmj.billing_account_id = ${billingAccountId}
        AND pmj.status = 'confirmed'
        AND pmj.dry_run = false
        AND pmj.confirmed_at IS NOT NULL
        AND pmj.confirmed_at >= ${args.since.toISOString()}::timestamptz
    ))`;
		return db
			.select({
				marketId: polyCopyTradeFills.marketId,
				tokenId,
				totalShares,
				totalUsdc,
				nightShares,
				nightUsdc,
				ownShares,
				ownUsdc,
				sellShares,
				hasConfirmedMerge,
			})
			.from(polyCopyTradeFills)
			.where(
				and(
					eq(polyCopyTradeFills.billingAccountId, billingAccountId),
					// Literal `0` (not parameterized `gt`) lets Postgres match the partial index predicate.
					sql`${polyCopyTradeFills.shares} > 0`,
					windowFilter,
				),
			)
			.groupBy(polyCopyTradeFills.marketId, tokenId)
			.having(
				sql`${totalShares} > 0 OR ${nightShares} > 0 OR ${sellShares} > 0`,
			);
	}

	async function algorithmExposureWindowsImpl(
		db: AnyDb,
		billingAccountId: string,
		args: {
			algorithm_id: string;
			since: Date;
			night_since: Date;
			include_rewards_maker_open?: boolean;
		},
	): Promise<AlgorithmExposureWindows> {
		const rows: Array<{
			marketId: string;
			tokenId: string | null;
			totalShares: string;
			totalUsdc: string;
			nightShares: string;
			nightUsdc: string;
			ownShares?: string;
			ownUsdc?: string;
			sellShares?: string;
			hasConfirmedMerge?: boolean | string | null;
		}> = await algorithmExposureWindowsQuery(db, billingAccountId, args);
		const night: AlgorithmExposureRow[] = [];
		const total: AlgorithmExposureRow[] = [];
		const ownGrossTotal: AlgorithmExposureRow[] = [];
		const mergeCandidateConds = new Set<string>();
		const sellCandidateConds = new Set<string>();
		for (const row of rows) {
			const cond = normalizeConditionIdFromMarketId(row.marketId);
			const totalShares = Number(row.totalShares);
			if (totalShares > 0) {
				total.push({
					market_id: row.marketId,
					token_id: row.tokenId,
					executed_shares: totalShares,
					executed_usdc: Number(row.totalUsdc),
				});
				if (row.hasConfirmedMerge === true || row.hasConfirmedMerge === "t") {
					mergeCandidateConds.add(cond);
				}
			}
			if (Number(row.sellShares ?? "0") > 0) {
				sellCandidateConds.add(cond);
			}
			const ownGrossShares = Number(row.ownShares ?? "0");
			if (ownGrossShares > 0) {
				ownGrossTotal.push({
					market_id: row.marketId,
					token_id: row.tokenId,
					executed_shares: ownGrossShares,
					executed_usdc: Number(row.ownUsdc ?? "0"),
				});
			}
			const nightShares = Number(row.nightShares);
			if (nightShares > 0) {
				night.push({
					market_id: row.marketId,
					token_id: row.tokenId,
					executed_shares: nightShares,
					executed_usdc: Number(row.nightUsdc),
				});
			}
		}
		if (
			sellCandidateConds.size === 0 &&
			(total.length === 0 || mergeCandidateConds.size === 0)
		) {
			return { night, total, own_gross_total: ownGrossTotal };
		}

		// bug.5377: top-level literal `shares > 0` on sellLotRows/lotRows lets Postgres
		// use the partial exposure-window index and simplifies openOrPartialCanceled.
		const openOrPartialCanceled = sql`${polyCopyTradeFills.status} IN ('pending', 'open', 'partial', 'filled', 'canceled')`;
		const windowFilter = args.include_rewards_maker_open
			? sql`(
          (${polyCopyTradeFills.algorithmId} = ${args.algorithm_id} AND ${polyCopyTradeFills.createdAt} >= ${args.since.toISOString()}::timestamptz)
          OR (
            ${polyCopyTradeFills.algorithmId} = ${REWARDS_MAKER_QUOTE_ALGORITHM_ID}
            AND ${openOrPartialCanceled}
            AND ${notPositionTerminal}
          )
        )`
			: sql`(${polyCopyTradeFills.algorithmId} = ${args.algorithm_id} AND ${polyCopyTradeFills.createdAt} >= ${args.since.toISOString()}::timestamptz)`;
		const lotAt = mergeLotAtSql();
		const lotUsdc = mergeLotUsdcSql();
		const tokenId = sql<
			string | null
		>`${polyCopyTradeFills.attributes}->>'token_id'`;

		const remTotalShares = new Map<string, number>();
		const remTotalCost = new Map<string, number>();
		const remNightShares = new Map<string, number>();
		const remNightCost = new Map<string, number>();
		// Includes both confirmed merges and FIFO-retired SELL exits so
		// `risk.nightLossStopUsd` / `risk.lossBudgetUsd` capture realized SELL
		// loss/profit without modifying assignment-guards.
		let mergedRealizedLossUsd = 0;
		let nightMergedRealizedLossUsd = 0;
		let anyApplied = false;

		const addDelta = (map: Map<string, number>, k: string, v: number) => {
			if (v > 0) map.set(k, (map.get(k) ?? 0) + v);
		};

		const allowedAlgo = (algoId: string | null) => {
			const algoNorm = algoId ?? "";
			return args.include_rewards_maker_open
				? algoNorm === args.algorithm_id ||
						algoNorm === REWARDS_MAKER_QUOTE_ALGORITHM_ID
				: algoNorm === args.algorithm_id;
		};

		// Dedicated mode-agnostic SELL FIFO retirement pass (paper & live),
		// executed strictly BEFORE the live-only confirmed-merge pass.
		if (sellCandidateConds.size > 0) {
			const sellConds = [...sellCandidateConds];
			const sellAlgoFilter = args.include_rewards_maker_open
				? inArray(polyCopyTradeFills.algorithmId, [
						args.algorithm_id,
						REWARDS_MAKER_QUOTE_ALGORITHM_ID,
					])
				: eq(polyCopyTradeFills.algorithmId, args.algorithm_id);
			const sellLotRows: SellRetirementFillRow[] = await db
				.select({
					marketId: polyCopyTradeFills.marketId,
					targetId: polyCopyTradeFills.targetId,
					algorithmId: polyCopyTradeFills.algorithmId,
					tokenId,
					mode: polyCopyTradeFills.mode,
					side: sql<string | null>`${polyCopyTradeFills.attributes}->>'side'`,
					clientOrderId: polyCopyTradeFills.clientOrderId,
					shares: polyCopyTradeFills.shares,
					lotUsdc,
					lotAt,
					createdAt: polyCopyTradeFills.createdAt,
					inWindow: sql<boolean>`(${windowFilter})::boolean`,
				})
				.from(polyCopyTradeFills)
				.where(
					and(
						eq(polyCopyTradeFills.billingAccountId, billingAccountId),
						sql`${polyCopyTradeFills.shares} > 0`,
						inArray(normalizedMarketConditionSql(), sellConds),
						sellAlgoFilter,
						sql`(${windowFilter} OR ${notPositionTerminal})`,
					),
				)
				.orderBy(asc(lotAt), asc(polyCopyTradeFills.clientOrderId));

			// Defense in depth: filter to allowed algorithm(s) and check target
			// uniqueness per condition before retiring or attributing SELL P/L.
			const targetsByCond = new Map<string, Set<string>>();
			const sellParts = new Map<
				string,
				{
					cond: string;
					mode: string;
					targetId: string;
					algorithmId: string;
					rows: SellRetirementFillRow[];
				}
			>();
			for (const r of sellLotRows) {
				if (!allowedAlgo(r.algorithmId)) continue;
				const s = Number(r.shares ?? 0);
				if (!(s > 0) || !Number.isFinite(s)) continue;
				const cond = normalizeConditionIdFromMarketId(r.marketId);
				const condTargets = targetsByCond.get(cond) ?? new Set<string>();
				condTargets.add(r.targetId);
				targetsByCond.set(cond, condTargets);
				const algoNorm = r.algorithmId ?? "";
				const partKey = `${r.mode}\0${r.targetId}\0${algoNorm}\0${cond}`;
				const part = sellParts.get(partKey) ?? {
					cond,
					mode: r.mode,
					targetId: r.targetId,
					algorithmId: algoNorm,
					rows: [],
				};
				part.rows.push(r);
				sellParts.set(partKey, part);
			}

			const ambiguousSellConds = new Set<string>();
			for (const [cond, condTargets] of targetsByCond) {
				if (condTargets.size > 1) {
					ambiguousSellConds.add(cond);
					log.warn(
						{
							event: EVENT_NAMES.POLY_LEDGER_MERGE_ATTRIBUTION_AMBIGUOUS,
							errorCode: "merge_attribution_ambiguous",
							billing_account_id: billingAccountId,
							condition_id: cond,
							target_count: condTargets.size,
						},
						"skipping SELL FIFO retirement in algorithmExposureWindows due to multiple targets",
					);
				}
			}

			const sinceMs = args.since.getTime();
			const nightSinceMs = args.night_since.getTime();
			for (const part of sellParts.values()) {
				if (ambiguousSellConds.has(part.cond)) continue;
				if (!allowedAlgo(part.algorithmId)) continue;
				if (!part.rows.some((r) => isSellSide(r.side))) continue;
				const res = retireSellFillsChronologically(part.rows);
				for (const event of res.sellEvents) {
					// Pre-window SELLs advance remainingByToken above without leaking
					// P/L or subtracting in-window holdings.
					if (!event.sellInWindow || event.sellAtMs < sinceMs) continue;
					anyApplied = true;
					const key = `${part.cond}\0${event.tokenId}`;
					for (const slice of event.retired) {
						if (!slice.inWindow) continue;
						addDelta(remTotalShares, key, slice.shares);
						addDelta(remTotalCost, key, slice.costUsdc);
						if (slice.createdAtMs >= nightSinceMs) {
							addDelta(remNightShares, key, slice.shares);
							addDelta(remNightCost, key, slice.costUsdc);
						}
					}
					const rawSellLoss = event.retiredCostUsdc - event.sellProceedsUsdc;
					const sellLoss =
						event.anomalousCost || !event.validProceeds
							? Math.max(0, rawSellLoss)
							: rawSellLoss;
					if (Number.isFinite(sellLoss)) {
						mergedRealizedLossUsd += sellLoss;
						if (event.sellAtMs >= nightSinceMs)
							nightMergedRealizedLossUsd += sellLoss;
					}
				}
			}
		}

		const jobsByCond =
			total.length > 0 && mergeCandidateConds.size > 0
				? await readConfirmedMergeJobsByCondition(
						db,
						billingAccountId,
						[...mergeCandidateConds],
						args.since,
					)
				: new Map<string, ConfirmedMergeJob[]>();

		if (jobsByCond.size > 0) {
			const mergedConds = [...jobsByCond.keys()];
			const lotRows: SellRetirementFillRow[] = await db
				.select({
					marketId: polyCopyTradeFills.marketId,
					targetId: polyCopyTradeFills.targetId,
					algorithmId: polyCopyTradeFills.algorithmId,
					tokenId,
					mode: polyCopyTradeFills.mode,
					side: sql<string | null>`${polyCopyTradeFills.attributes}->>'side'`,
					clientOrderId: polyCopyTradeFills.clientOrderId,
					shares: polyCopyTradeFills.shares,
					lotUsdc,
					lotAt,
					createdAt: polyCopyTradeFills.createdAt,
					inWindow: sql<boolean>`(${windowFilter})::boolean`,
				})
				.from(polyCopyTradeFills)
				.where(
					and(
						eq(polyCopyTradeFills.billingAccountId, billingAccountId),
						sql`${polyCopyTradeFills.shares} > 0`,
						inArray(normalizedMarketConditionSql(), mergedConds),
						sql`${polyCopyTradeFills.mode} = 'live'`,
						sql`(${windowFilter} OR ${notPositionTerminal})`,
					),
				)
				.orderBy(asc(lotAt), asc(polyCopyTradeFills.clientOrderId));

			const rowsByCond = new Map<string, typeof lotRows>();
			for (const r of lotRows) {
				const cond = normalizeConditionIdFromMarketId(r.marketId);
				const list = rowsByCond.get(cond) ?? [];
				list.push(r);
				rowsByCond.set(cond, list);
			}

			for (const cond of mergedConds) {
				const condRows = rowsByCond.get(cond) ?? [];
				const condJobs = jobsByCond.get(cond) ?? [];
				if (condRows.length === 0 || condJobs.length === 0) continue;

				if (condRows.some((r) => !r.inWindow)) {
					log.warn(
						{
							event: EVENT_NAMES.POLY_LEDGER_MERGE_PRE_WINDOW_AMBIGUOUS,
							errorCode: "merge_pre_window_ambiguous",
							billing_account_id: billingAccountId,
							condition_id: cond,
						},
						"skipping confirmed merge subtraction due to open live lots outside risk window",
					);
					continue;
				}

				const holders = new Set<string>();
				const targets = new Set<string>();
				const algos = new Set<string>();

				for (const r of condRows) {
					if (isSellSide(r.side)) continue;
					const s = Number(r.shares ?? 0);
					if (!(s > 0) || !Number.isFinite(s)) continue;
					const algoNorm = r.algorithmId ?? "";
					holders.add(`${r.targetId}\0${algoNorm}`);
					targets.add(r.targetId);
					algos.add(algoNorm);
				}

				if (holders.size === 0) continue;
				const allowedAttribution = args.include_rewards_maker_open
					? targets.size === 1 &&
						[...algos].every(
							(a) =>
								a === args.algorithm_id ||
								a === REWARDS_MAKER_QUOTE_ALGORITHM_ID,
						)
					: holders.size === 1 && [...algos][0] === args.algorithm_id;
				if (!allowedAttribution) {
					log.warn(
						{
							event: EVENT_NAMES.POLY_LEDGER_MERGE_ATTRIBUTION_AMBIGUOUS,
							errorCode: "merge_attribution_ambiguous",
							billing_account_id: billingAccountId,
							condition_id: cond,
							holder_count: holders.size,
							target_count: targets.size,
						},
						"skipping confirmed merge subtraction in algorithmExposureWindows due to ambiguous attribution",
					);
					continue;
				}

				// Advance each allowed (live, target, algorithm) partition past its own
				// live SELL fills (already accounted above) so foreign target/algorithm/mode
				// SELLs never retire another holder's BUY lots before merge reduction.
				const allowedTarget = [...targets][0] as string;
				const byAlgo = new Map<string, SellRetirementFillRow[]>();
				for (const r of condRows) {
					if (r.mode !== "live" || r.targetId !== allowedTarget) continue;
					if (!allowedAlgo(r.algorithmId)) continue;
					const algoNorm = r.algorithmId ?? "";
					const list = byAlgo.get(algoNorm) ?? [];
					list.push(r);
					byAlgo.set(algoNorm, list);
				}
				const lotsByToken = new Map<string, TimedMergeableLot[]>();
				for (const algoRows of byAlgo.values()) {
					const sellRetired = retireSellFillsChronologically(algoRows);
					for (const [tk, remLots] of sellRetired.remainingByToken) {
						const merged = lotsByToken.get(tk) ?? [];
						merged.push(...remLots);
						lotsByToken.set(tk, merged);
					}
				}
				for (const lots of lotsByToken.values()) lots.sort(compareLotOrder);
				const res = applyConfirmedMergesFifo({
					lotsByToken,
					jobs: condJobs,
					nightSinceMs: args.night_since.getTime(),
				});
				logMergeReducerWarnings(billingAccountId, cond, res);
				if (res.appliedJobs === 0) continue;
				anyApplied = true;
				mergedRealizedLossUsd += res.totalMergedLossUsd;
				nightMergedRealizedLossUsd += res.nightMergedLossUsd;

				for (const [tk, v] of res.retiredSharesByToken)
					addDelta(remTotalShares, `${cond}\0${tk}`, v);
				for (const [tk, v] of res.retiredCostByToken)
					addDelta(remTotalCost, `${cond}\0${tk}`, v);
				for (const [tk, v] of res.retiredNightSharesByToken)
					addDelta(remNightShares, `${cond}\0${tk}`, v);
				for (const [tk, v] of res.retiredNightCostByToken)
					addDelta(remNightCost, `${cond}\0${tk}`, v);
			}
		}

		if (!anyApplied) return { night, total, own_gross_total: ownGrossTotal };

		const subtractRows = (
			inputRows: AlgorithmExposureRow[],
			deltaShares: Map<string, number>,
			deltaCost: Map<string, number>,
		): AlgorithmExposureRow[] => {
			const out: AlgorithmExposureRow[] = [];
			for (const row of inputRows) {
				if (!row.token_id) {
					out.push(row);
					continue;
				}
				const key = `${normalizeConditionIdFromMarketId(row.market_id)}\0${row.token_id}`;
				const takeShares = deltaShares.get(key) ?? 0;
				if (!(takeShares > 0)) {
					out.push(row);
					continue;
				}
				const appliedShares = Math.min(row.executed_shares, takeShares);
				const takeCost = deltaCost.get(key) ?? 0;
				const appliedCost = Math.min(row.executed_usdc, takeCost);
				deltaShares.set(key, Math.max(0, takeShares - appliedShares));
				deltaCost.set(key, Math.max(0, takeCost - appliedCost));
				const rawNextShares = Math.max(0, row.executed_shares - appliedShares);
				const nextShares =
					rawNextShares <= MERGE_LOT_DUST_EPS ? 0 : rawNextShares;
				if (nextShares <= 0) continue;
				out.push({
					...row,
					executed_shares: nextShares,
					executed_usdc: Math.max(0, row.executed_usdc - appliedCost),
				});
			}
			return out;
		};

		return {
			night: subtractRows(night, remNightShares, remNightCost),
			total: subtractRows(total, remTotalShares, remTotalCost),
			own_gross_total: ownGrossTotal,
			merged_realized_loss_usd: mergedRealizedLossUsd,
			night_merged_realized_loss_usd: nightMergedRealizedLossUsd,
		};
	}

	/**
	 * Normalized lowercase `conditionId`s with open/unsettled rows (including
	 * partial-then-`canceled` fills) for one algorithm (`task.1791071367`).
	 */
	async function openAlgorithmConditionsImpl(
		db: AnyDb,
		billingAccountId: string,
		algorithmId: string,
	): Promise<ReadonlySet<string>> {
		const shares = sql`COALESCE(${polyCopyTradeFills.shares}, 0)`;
		const filledSizeUsdc = sql`CASE
      WHEN ${polyCopyTradeFills.attributes}->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$'
        THEN (${polyCopyTradeFills.attributes}->>'filled_size_usdc')::numeric
      ELSE 0
    END`;
		const openOrPartialCanceled = sql`(
      ${polyCopyTradeFills.status} IN ('pending', 'open', 'partial', 'filled')
      OR (
        ${polyCopyTradeFills.status} = 'canceled'
        AND (${shares} > 0 OR ${filledSizeUsdc} > 0)
      )
    )`;
		const normalizedConditionId = sql<string>`lower(regexp_replace(${polyCopyTradeFills.marketId}, '^prediction-market:polymarket:', ''))`;
		const rows: Array<{ conditionId: string }> = await db
			.selectDistinct({ conditionId: normalizedConditionId })
			.from(polyCopyTradeFills)
			.where(
				and(
					eq(polyCopyTradeFills.billingAccountId, billingAccountId),
					eq(polyCopyTradeFills.algorithmId, algorithmId),
					openOrPartialCanceled,
					notPositionTerminal,
				),
			);
		return new Set(
			rows
				.map((row) => row.conditionId.trim())
				.filter((conditionId) => conditionId.length > 0),
		);
	}

	function logOpenLookupCompleted(
		args: {
			billing_account_id: string;
			target_id: string;
			market_id: string;
			token_id?: string;
			token_ids?: readonly string[];
		},
		rows: readonly OpenRowRaw[],
	): void {
		log.info(
			{
				event: EVENT_NAMES.POLY_ORDER_TOKEN_SCOPE,
				phase: "ledger_lookup_completed",
				billing_account_id: args.billing_account_id,
				target_id: args.target_id,
				market_id: args.market_id,
				token_scope:
					args.token_id === undefined && args.token_ids === undefined
						? "market_safety_cleanup"
						: "exact_token",
				...(args.token_ids !== undefined
					? {
							requested_token_ids: args.token_ids.map((tokenId) =>
								diagnosticTokenId(tokenId),
							),
						}
					: { requested_token_id: diagnosticTokenId(args.token_id) }),
				...summarizeOrderTokens(rows, (row) => row.tokenId),
			},
			"order-ledger: active resting identity lookup completed",
		);
	}

	async function findOpenForMarketImpl(
		db: AnyDb,
		args: {
			billing_account_id: string;
			created_by_user_id?: string;
			algorithm_id?: string;
			target_id: string;
			market_id: string;
			token_id?: string;
			/** bug.5264 — exact-token read of several tokens in one statement. */
			token_ids?: readonly string[];
		},
	): Promise<OpenOrderRow[]> {
		if (args.token_id !== undefined && args.token_ids !== undefined) {
			throw new Error("find_open_token_scope_ambiguous");
		}
		if (args.token_id !== undefined) assertCanonicalTokenId(args.token_id);
		if (args.token_ids !== undefined) {
			for (const tokenId of args.token_ids) assertCanonicalTokenId(tokenId);
			// An empty list is no token, not the market-wide read.
			if (args.token_ids.length === 0) return [];
		}
		const tokenIdSql = sql<
			string | null
		>`${polyCopyTradeFills.attributes}->>'token_id'`;
		let rows: OpenRowRaw[];
		try {
			rows = await db
				.select({
					clientOrderId: polyCopyTradeFills.clientOrderId,
					fillId: polyCopyTradeFills.fillId,
					orderId: polyCopyTradeFills.orderId,
					status: polyCopyTradeFills.status,
					billingAccountId: polyCopyTradeFills.billingAccountId,
					targetId: polyCopyTradeFills.targetId,
					marketId: polyCopyTradeFills.marketId,
					createdAt: polyCopyTradeFills.createdAt,
					mode: polyCopyTradeFills.mode,
					tokenId: sql<
						string | null
					>`${polyCopyTradeFills.attributes}->>'token_id'`,
					quoteLevel: sql<
						string | null
					>`${polyCopyTradeFills.attributes}->>'quote_level'`,
					sizeUsdc: sql<
						string | null
					>`${polyCopyTradeFills.attributes}->>'size_usdc'`,
					placementMeta: sql<unknown>`${polyCopyTradeFills.attributes}->'placement_meta'`,
					limitPrice: sql<
						string | null
					>`${polyCopyTradeFills.attributes}->>'limit_price'`,
					side: sql<string | null>`${polyCopyTradeFills.attributes}->>'side'`,
				})
				.from(polyCopyTradeFills)
				.where(
					and(
						eq(polyCopyTradeFills.billingAccountId, args.billing_account_id),
						...(args.algorithm_id
							? [eq(polyCopyTradeFills.algorithmId, args.algorithm_id)]
							: []),
						eq(polyCopyTradeFills.targetId, args.target_id),
						eq(polyCopyTradeFills.marketId, args.market_id),
						args.token_ids !== undefined
							? inArray(tokenIdSql, [...args.token_ids])
							: args.token_id === undefined
								? undefined
								: sql`${polyCopyTradeFills.attributes}->>'token_id' = ${args.token_id}`,
						restingOrder,
					),
				);
		} catch (err: unknown) {
			// Observability sibling to `snapshotStateOnDb` / `hasOpenForMarketImpl`.
			// Re-throw (don't return `[]`) — the caller would otherwise treat the
			// empty result as "no resting order" and proceed to place, racing
			// through the application-level dedup. The DB partial unique index is
			// the structural backstop, but skipping the tick is the safer mode
			// when our read of the truth fails.
			log.warn(
				{
					event: EVENT_NAMES.ADAPTER_ORDER_LEDGER_SNAPSHOT_ERROR,
					errorCode: "find_open_for_market_fail_closed",
					billing_account_id: args.billing_account_id,
					target_id: args.target_id,
					market_id: args.market_id,
					...safeErrorDimensions(err),
				},
				"order-ledger findOpenForMarket failed; rethrowing so caller skips this tick",
			);
			throw err;
		}
		logOpenLookupCompleted(args, rows);
		return rows.map(openOrderRowOf);
	}

	/**
	 * @param mode - MODE_STAMPED_FROM_ACCOUNT, resolved by the caller BEFORE any
	 *   transaction is opened. Passing it in (rather than resolving here) keeps
	 *   the venue read off the critical section: the `forTenant` path already
	 *   holds an `appDb` transaction when it calls this, and awaiting a second
	 *   pool's connection from inside an open transaction is how a saturated pool
	 *   turns a cheap SELECT into a stall.
	 * @param inTenantTransaction - true when `db` is already the `withTenantScope`
	 *   transaction (bug.5129). The capped path then runs lock → cap SUM → INSERT
	 *   directly on that transaction instead of opening a SAVEPOINT (two fewer
	 *   round trips on the app connection). Atomicity is unchanged: the
	 *   `pg_advisory_xact_lock` is held until the outer COMMIT either way, and the
	 *   SUM is a LATER statement than the lock, so under READ COMMITTED its
	 *   snapshot includes every competitor that committed before the lock was
	 *   granted. Any throw still aborts the whole tenant transaction.
	 */
	async function insertPendingOnDb(
		db: AnyDb,
		input: InsertPendingInput,
		mode: LedgerMode,
		inTenantTransaction = false,
		marks?: DbTimingMarks,
	): Promise<boolean> {
		if (
			!isCanonicalTokenId(input.intent.attributes?.token_id) &&
			!(
				input.intent.attributes?.token_id === undefined &&
				isFixedQualificationReservation({
					billing_account_id: input.billing_account_id,
					created_by_user_id: input.created_by_user_id,
					mode,
					reservation: input.intent.attributes?.release_qualification,
				})
			)
		)
			throw new Error("Invalid order token identity");
		// Stash placement-display fields in `attributes` so the read API +
		// dashboard don't need to re-derive from the intent blob.
		const lineage = readAlgorithmLineage(input.intent.attributes);
		assertSnapshotIdentity(lineage, input.input_snapshot, input.intent);
		const attrs = {
			...(input.intent.attributes?.release_qualification !== undefined
				? {
						release_qualification:
							input.intent.attributes.release_qualification,
					}
				: {}),
			size_usdc: input.intent.size_usdc,
			limit_price: input.intent.limit_price,
			market_id: input.intent.market_id,
			outcome: input.intent.outcome,
			side: input.intent.side,
			placement:
				typeof input.intent.attributes?.placement === "string"
					? input.intent.attributes.placement
					: undefined,
			token_id:
				typeof input.intent.attributes?.token_id === "string"
					? input.intent.attributes.token_id
					: undefined,
			condition_id:
				typeof input.intent.attributes?.condition_id === "string"
					? input.intent.attributes.condition_id
					: undefined,
			position_gap_version:
				typeof input.intent.attributes?.position_gap_version === "string"
					? input.intent.attributes.position_gap_version
					: undefined,
			position_gap_cohort_key:
				typeof input.intent.attributes?.position_gap_cohort_key === "string"
					? input.intent.attributes.position_gap_cohort_key
					: undefined,
			// task.1791071054 — quote level; one open order per (target, token, level).
			placement_meta: input.intent.attributes?.placement_meta,
			quote_level:
				typeof input.intent.attributes?.quote_level === "string"
					? input.intent.attributes.quote_level
					: undefined,
			target_wallet:
				typeof input.intent.attributes?.target_wallet === "string"
					? input.intent.attributes.target_wallet
					: undefined,
			source_fill_id:
				typeof input.intent.attributes?.source_fill_id === "string"
					? input.intent.attributes.source_fill_id
					: undefined,
			title:
				typeof input.intent.attributes?.title === "string"
					? input.intent.attributes.title
					: undefined,
			slug:
				typeof input.intent.attributes?.slug === "string"
					? input.intent.attributes.slug
					: undefined,
			event_slug:
				typeof input.intent.attributes?.event_slug === "string"
					? input.intent.attributes.event_slug
					: undefined,
			event_title:
				typeof input.intent.attributes?.event_title === "string"
					? input.intent.attributes.event_title
					: undefined,
			end_date:
				typeof input.intent.attributes?.end_date === "string" &&
				ISO_TIMESTAMPTZ_RE.test(input.intent.attributes.end_date)
					? input.intent.attributes.end_date
					: undefined,
			game_start_time:
				typeof input.intent.attributes?.game_start_time === "string"
					? input.intent.attributes.game_start_time
					: undefined,
			transaction_hash:
				typeof input.intent.attributes?.transaction_hash === "string"
					? input.intent.attributes.transaction_hash
					: undefined,
			// task.1791071163 — resolved entry config hash (sha256 text only).
			entry_config_hash:
				typeof input.intent.attributes?.entry_config_hash === "string" &&
				SHA256_TEXT.test(input.intent.attributes.entry_config_hash)
					? input.intent.attributes.entry_config_hash
					: undefined,
			// bug.5351 — forward-stamp planner digest validated per algorithm_id.
			planner_digest: (() => {
				const raw = input.intent.attributes?.planner_digest;
				if (typeof raw !== "string") return undefined;
				if (lineage?.algorithm_id === "poly.market-maker.two-sided") {
					return /^[a-f0-9]{40}$/.test(raw) ? raw : undefined;
				}
				if (
					lineage?.algorithm_id === "poly.rewards-maker" ||
					lineage?.algorithm_id === "poly.metar-lock" ||
					lineage?.algorithm_id === "poly.weather-parity" ||
					lineage?.algorithm_id === "poly.macro-parity"
				) {
					return SHA256_TEXT.test(raw) ? raw : undefined;
				}
				return /^(?:[a-f0-9]{40}|sha256:[a-f0-9]{64})$/.test(raw)
					? raw
					: undefined;
			})(),
			// task.1791071363 — strict allowlist for quote lineage branch tag.
			position_branch:
				typeof input.intent.attributes?.position_branch === "string" &&
				ALLOWED_QUOTE_POSITION_BRANCHES.has(
					input.intent.attributes.position_branch,
				)
					? input.intent.attributes.position_branch
					: undefined,
			...(lineage ?? {}),
		};

		const values = {
			billingAccountId: input.billing_account_id,
			createdByUserId: input.created_by_user_id,
			targetId: input.target_id,
			fillId: input.fill_id,
			marketId: input.intent.market_id,
			observedAt: input.observed_at,
			clientOrderId: input.intent.client_order_id,
			orderId: null,
			status: "pending" as const,
			positionLifecycle: null,
			attributes: attrs,
			// MODE_STAMPED_FROM_ACCOUNT — resolved per write from this row's own
			// billing account, so two accounts inserting in the same process get
			// their own modes.
			mode,
			algorithmId: lineage?.algorithm_id ?? null,
			algorithmVersionId: lineage?.algorithm_version_id ?? null,
			configHash: lineage?.config_hash ?? null,
			inputSnapshotId: lineage?.input_snapshot_id ?? null,
			assignmentId: lineage?.assignment_id ?? null,
			correlationId: lineage?.correlation_id ?? null,
		};

		const insert = async (insertDb: AnyDb) => {
			if (input.input_snapshot) {
				await persistAlgorithmInputSnapshot(
					insertDb,
					input,
					input.input_snapshot,
				);
			}
			const rows = await insertDb
				.insert(polyCopyTradeFills)
				.values(values)
				.onConflictDoNothing({
					target: [
						polyCopyTradeFills.billingAccountId,
						polyCopyTradeFills.targetId,
						polyCopyTradeFills.fillId,
					],
				})
				.returning({
					fillId: polyCopyTradeFills.fillId,
					execMs: STATEMENT_EXEC_MS_SQL,
				});
			if (rows[0]) marks?.exec(rows[0].execMs);
			return rows.length === 1;
		};

		try {
			// CAP_IS_PER_TOKEN_ID (bug.5004): the atomic check requires a real
			// token_id. `plan-mirror.ts::buildIntent` falls back to `""` when
			// `fill.attributes.asset` is non-string (defensive); treat that as
			// invalid capped BUY rather than scoping to an empty-string token
			// (which would silently match no rows and bypass the cap).
			const rawTokenId =
				typeof input.intent.attributes?.token_id === "string"
					? input.intent.attributes.token_id
					: undefined;
			const intentTokenId =
				rawTokenId !== undefined && rawTokenId.length > 0
					? rawTokenId
					: undefined;
			if (
				input.max_market_intent_usdc !== undefined &&
				input.intent.side === "BUY" &&
				(!intentTokenId ||
					!Number.isFinite(input.max_market_intent_usdc) ||
					input.max_market_intent_usdc < 0 ||
					!Number.isFinite(input.intent.size_usdc) ||
					input.intent.size_usdc <= 0)
			) {
				throw new Error("invalid_cap_intent");
			}
			if (
				input.max_market_intent_usdc !== undefined &&
				input.intent.side === "BUY" &&
				intentTokenId !== undefined
			) {
				const maxMarketIntentUsdc = input.max_market_intent_usdc;
				const lockToken = intentTokenId;
				// `db.transaction()` opens a top-level tx when `db` is `deps.db` and
				// a SAVEPOINT when `db` is already a tx (withTenantScope path). The
				// advisory_xact_lock holds for the lifetime of the enclosing tx,
				// which is correct in both cases — under withTenantScope it holds
				// for the entire RLS-scoped tx, serializing concurrent inserts on
				// the same (billing, market, token) tuple as intended.
				//
				// ADVISORY_KEYSPACE (task.5016): session-level and xact-level
				// advisory locks share ONE keyspace, so these hashtext(int4) keys
				// coexist with the repo's long-lived session locks:
				//   - hashtext('poly:job-runner')  — job-runner leader election,
				//     held for the leader pod's whole lifetime
				//     (bootstrap/jobs/job-leader-elector.ts)
				//   - hashtext('governance_sync')  — transient, per sync run
				//     (bootstrap/jobs/syncGovernanceSchedules.job.ts)
				// If hashtext('poly:job-runner') ever collided with a
				// `billing:market:token` key here, this xact lock would block for
				// the leader's entire session. Accepted: probability is ~2^-32 per
				// distinct tuple (hashtext → int4) and the blast radius is one
				// tuple's cap-check serialization, not correctness. The two fixed
				// string keys are asserted non-colliding in
				// tests/component/jobs/job-leader-election.int.test.ts.
				const cappedInsert = async (tx: AnyDb) => {
					await tx.execute(
						sql`SELECT pg_advisory_xact_lock(hashtext(${`${input.billing_account_id}:${input.intent.market_id}:${lockToken}`}))`,
					);
					const rows = await tx
						.select({
							sum: sum(reservedIntentUsdc),
						})
						.from(polyCopyTradeFills)
						.where(
							and(
								eq(
									polyCopyTradeFills.billingAccountId,
									input.billing_account_id,
								),
								eq(polyCopyTradeFills.marketId, input.intent.market_id),
								sql`${polyCopyTradeFills.attributes}->>'token_id' = ${lockToken}`,
							),
						);
					const currentIntent = Number(rows[0]?.sum ?? 0);
					if (!Number.isFinite(currentIntent) || currentIntent < 0)
						throw new Error("invalid_reservation");
					if (currentIntent + input.intent.size_usdc > maxMarketIntentUsdc) {
						throw new PositionCapReachedError(
							input.billing_account_id,
							input.intent.market_id,
							lockToken,
							currentIntent,
							input.intent.size_usdc,
							maxMarketIntentUsdc,
						);
					}
					return insert(tx);
				};
				return inTenantTransaction
					? await cappedInsert(db)
					: await db.transaction(cappedInsert);
			} else {
				return await insert(db);
			}
		} catch (err: unknown) {
			// Partial unique index rejection → typed AlreadyRestingError. task.5001.
			// drizzle-orm wraps driver errors (`DrizzleQueryError`), so the SQLSTATE
			// sits on `cause`; read both (task.1791071054 component proof).
			if (sqlState(err) === PG_UNIQUE_VIOLATION) {
				throw new AlreadyRestingError(
					input.billing_account_id,
					input.target_id,
					input.intent.market_id,
				);
			}
			throw err;
		}
	}

	/** @param mode - see `insertPendingOnDb`. */
	async function recordDecisionOnDb(
		db: AnyDb,
		input: RecordDecisionInput,
		mode: LedgerMode,
	): Promise<void> {
		const lineage = readAlgorithmLineage(input.lineage ?? input.intent);
		assertSnapshotIdentity(lineage, input.input_snapshot, input.intent);
		if (input.input_snapshot) {
			await persistAlgorithmInputSnapshot(db, input, input.input_snapshot);
		}
		await db.insert(polyCopyTradeDecisions).values({
			billingAccountId: input.billing_account_id,
			createdByUserId: input.created_by_user_id,
			targetId: input.target_id,
			fillId: input.fill_id,
			outcome: input.outcome,
			reason: input.reason,
			intent: input.intent,
			receipt: input.receipt,
			decidedAt: input.decided_at,
			mode,
			algorithmId: lineage?.algorithm_id ?? null,
			algorithmVersionId: lineage?.algorithm_version_id ?? null,
			configHash: lineage?.config_hash ?? null,
			inputSnapshotId: lineage?.input_snapshot_id ?? null,
			assignmentId: lineage?.assignment_id ?? null,
			correlationId: lineage?.correlation_id ?? null,
		});
	}

	async function persistAlgorithmInputSnapshot(
		db: AnyDb,
		tenant: { billing_account_id: string; created_by_user_id: string },
		snapshot: OrderLedgerAlgorithmInputSnapshot,
	): Promise<void> {
		await db
			.insert(polyAlgorithmInputSnapshots)
			.values({
				billingAccountId: tenant.billing_account_id,
				createdByUserId: tenant.created_by_user_id,
				inputSnapshotId: snapshot.input_snapshot_id,
				algorithmId: snapshot.algorithm_id,
				inputContractVersion: snapshot.input_contract_version,
				canonicalInput: snapshot.canonical_input,
				quality: snapshot.quality,
			})
			.onConflictDoNothing({
				target: [
					polyAlgorithmInputSnapshots.billingAccountId,
					polyAlgorithmInputSnapshots.inputSnapshotId,
				],
			});

		const [matching] = await db
			.select({ inputSnapshotId: polyAlgorithmInputSnapshots.inputSnapshotId })
			.from(polyAlgorithmInputSnapshots)
			.where(
				and(
					eq(
						polyAlgorithmInputSnapshots.billingAccountId,
						tenant.billing_account_id,
					),
					eq(
						polyAlgorithmInputSnapshots.inputSnapshotId,
						snapshot.input_snapshot_id,
					),
					eq(polyAlgorithmInputSnapshots.algorithmId, snapshot.algorithm_id),
					eq(
						polyAlgorithmInputSnapshots.inputContractVersion,
						snapshot.input_contract_version,
					),
					sql`${polyAlgorithmInputSnapshots.canonicalInput} = ${JSON.stringify(snapshot.canonical_input)}::jsonb`,
					sql`${polyAlgorithmInputSnapshots.quality} = ${JSON.stringify(snapshot.quality)}::jsonb`,
				),
			)
			.limit(1);
		if (!matching) {
			throw new Error("algorithm_input_snapshot_collision");
		}
	}

	function assertSnapshotIdentity(
		lineage: ReturnType<typeof readAlgorithmLineage>,
		snapshot: OrderLedgerAlgorithmInputSnapshot | undefined,
		intent: Record<string, unknown> | OrderIntent,
	): void {
		if (!snapshot) return;
		if (
			!lineage ||
			lineage.input_snapshot_id !== snapshot.input_snapshot_id ||
			lineage.algorithm_id !== snapshot.algorithm_id
		) {
			throw new Error("lineage_identity_ambiguous");
		}
		const canonical = snapshot.canonical_input as Record<
			string,
			unknown
		> | null;
		const fill = canonical?.fill as Record<string, unknown> | undefined;
		const intentRecord = intent as Record<string, unknown>;
		const attributes: Record<string, unknown> =
			intentRecord.attributes && typeof intentRecord.attributes === "object"
				? (intentRecord.attributes as Record<string, unknown>)
				: intentRecord;
		if (fill) {
			const fillAttributes = (fill.attributes ?? {}) as Record<string, unknown>;
			if (
				String(fill.market_id ?? "").toLowerCase() !==
					String(intent.market_id ?? "").toLowerCase() ||
				String(fillAttributes.asset ?? "") !== String(attributes.token_id ?? "")
			) {
				throw new Error("lineage_identity_ambiguous");
			}
		}
		const book = canonical?.snapshot as
			| {
					conditions?: Array<{
						conditionId?: string;
						tokens?: Array<{ tokenId?: string }>;
					}>;
			  }
			| undefined;
		if (book?.conditions && attributes.condition_id && attributes.token_id) {
			const condition = book.conditions.find(
				(row) =>
					row.conditionId?.toLowerCase() ===
					String(attributes.condition_id).toLowerCase(),
			);
			if (
				!condition?.tokens?.some((row) => row.tokenId === attributes.token_id)
			) {
				throw new Error("lineage_identity_ambiguous");
			}
		}
	}

	type FillAccountingObservation = {
		filled_size_usdc?: number;
		fill_price?: number;
		total_shares?: number;
		fees_usdc?: number;
		realized_fill_source?: "clob_associated_trades" | "paper_order_receipt";
		venue_fill_role?: VenueFillRole;
	};

	// Historical paper receipts predate the explicit source. Only markOrderId
	// stamps submitted_at; paper mode alone also covers unexecuted intent estimates.
	function hasAuthoritativeFill(current: {
		mode?: string;
		attributes: unknown;
	}): boolean {
		const attributes = current.attributes as Record<string, unknown> | null;
		const source = attributes?.realized_fill_source;
		return (
			source === "clob_associated_trades" ||
			source === "paper_order_receipt" ||
			(current.mode === "paper" &&
				source === undefined &&
				typeof attributes?.submitted_at === "string" &&
				attributes.submitted_at.trim() !== "")
		);
	}

	function regressesVerifiedCost(
		row: { mode?: string; attributes: unknown },
		incomingCost: number | undefined,
	): boolean {
		const current =
			row.attributes && typeof row.attributes === "object"
				? (row.attributes as Record<string, unknown>)
				: {};
		const cost = Number(current.filled_size_usdc);
		return (
			hasAuthoritativeFill(row) &&
			Number.isFinite(cost) &&
			cost > 0 &&
			typeof incomingCost === "number" &&
			Number.isFinite(incomingCost) &&
			incomingCost >= 0 &&
			incomingCost < cost
		);
	}

	/** Filled and positive-fill canceled writes must save or match the cumulative fill. */
	function terminalFillAccountingAccepted(
		current: { shares: string | null; attributes: unknown },
		observation: {
			filled_size_usdc?: number | undefined;
			total_shares?: number | undefined;
			fill_price?: number | undefined;
		},
		accepted: ReturnType<typeof acceptedFillAccounting>,
		status: LedgerRow["status"],
	): boolean {
		const cost = observation.filled_size_usdc;
		// Zero/unknown cancellation still needs its separate exact-order proof.
		if (
			status !== "filled" &&
			!(status === "canceled" && typeof cost === "number" && cost > 0)
		)
			return true;
		const shares = observation.total_shares;
		const price = observation.fill_price;
		if (
			typeof cost !== "number" ||
			!Number.isFinite(cost) ||
			cost <= 0 ||
			typeof shares !== "number" ||
			!Number.isFinite(shares) ||
			shares <= 0 ||
			typeof price !== "number" ||
			!Number.isFinite(price) ||
			price <= 0 ||
			Math.abs(shares * price - cost) > Math.max(0.000001, cost * 0.000001)
		)
			return false;
		if (accepted !== null) return true;
		const attributes =
			current.attributes && typeof current.attributes === "object"
				? (current.attributes as Record<string, unknown>)
				: {};
		// The saved cost may differ from a replay in its last bits (trade order changes the
		// float sum): same tolerance as the shares×price check above (story.5039).
		const savedCost = Number(attributes.filled_size_usdc);
		return (
			current.shares !== null &&
			persistedLedgerShares(current.shares) === persistedLedgerShares(shares) &&
			Number.isFinite(savedCost) &&
			Math.abs(savedCost - cost) <= Math.max(0.000001, cost * 0.000001)
		);
	}

	/** Match numeric(..., 8) persistence, including decimal half-up rounding.
	 * Compare the decimal sent to PostgreSQL, never a binary epsilon. Native
	 * receipts may stringify in exponent notation, which parseUnits does not take.
	 * Ported from b5b43c1bb (task.1791071063) for the release (story.5039).
	 */
	function persistedLedgerShares(value: number | string): bigint {
		const text = String(value);
		const [coefficient = "", exponent] = text.split(/[eE]/);
		if (exponent === undefined) return parseUnits(text, 8);
		const negative = coefficient.startsWith("-");
		const [whole = "", fraction = ""] = (
			negative ? coefficient.slice(1) : coefficient
		).split(".");
		const digits = whole + fraction;
		const point = whole.length + Number(exponent);
		const decimal =
			point <= 0
				? `0.${"0".repeat(-point)}${digits}`
				: point >= digits.length
					? digits + "0".repeat(point - digits.length)
					: `${digits.slice(0, point)}.${digits.slice(point)}`;
		return parseUnits((negative ? "-" : "") + decimal, 8);
	}

	function acceptedFillAccounting(
		current: {
			mode?: string;
			price: string | null;
			shares: string | null;
			feesUsdc: string | null;
			attributes: unknown;
		},
		observation: FillAccountingObservation,
	): {
		columns: {
			price?: string;
			shares?: string;
			feesUsdc?: string | null;
		};
		attributes: Record<string, unknown>;
	} | null {
		// Cumulative verified spend cannot fall as shares grow. Retain the whole
		// accepted observation; mixing old cost with new shares would invent a VWAP.
		// Estimated accounting may still be replaced by an authoritative trade set.
		if (regressesVerifiedCost(current, observation.filled_size_usdc))
			return null;
		const incomingShares = observation.total_shares;
		const incomingPrice = observation.fill_price;
		const incomingCost = observation.filled_size_usdc;
		if (
			typeof incomingShares !== "number" ||
			!Number.isFinite(incomingShares) ||
			incomingShares <= 0 ||
			typeof incomingPrice !== "number" ||
			!Number.isFinite(incomingPrice) ||
			incomingPrice <= 0 ||
			typeof incomingCost !== "number" ||
			!Number.isFinite(incomingCost) ||
			incomingCost <= 0
		) {
			return null;
		}

		const attributes =
			current.attributes && typeof current.attributes === "object"
				? (current.attributes as Record<string, unknown>)
				: {};
		const safeCurrentShares = Number.isFinite(Number(current.shares ?? 0))
			? (current.shares ?? 0)
			: 0;
		const currentSource = attributes.realized_fill_source;
		const currentVerified =
			hasAuthoritativeFill(current) ||
			currentSource === "data_api_activity_position";
		const incomingVerified =
			observation.realized_fill_source === "clob_associated_trades" ||
			observation.realized_fill_source === "paper_order_receipt";
		const incomingQuantity = persistedLedgerShares(incomingShares);
		const currentQuantity = persistedLedgerShares(safeCurrentShares);
		const isHigher = incomingQuantity > currentQuantity;
		const isHigherAccepted = isHigher && (incomingVerified || !currentVerified);
		const isSourceUpgrade =
			incomingVerified &&
			!hasAuthoritativeFill(current) &&
			incomingQuantity >= currentQuantity;

		const currentRole = extractVenueFillRole(attributes);
		const incomingProvenanceRole =
			current.mode === "live" &&
			observation.realized_fill_source === "clob_associated_trades"
				? observation.venue_fill_role
				: undefined;
		const nextRole =
			incomingProvenanceRole !== undefined
				? mergeVenueFillRole(
						currentRole,
						attributes.fee_provenance_source,
						incomingProvenanceRole,
					)
				: undefined;

		const savedFeeNum =
			current.feesUsdc !== null && current.feesUsdc !== undefined
				? Number(current.feesUsdc)
				: Number.NaN;
		const hasPositiveRecordedFee =
			Number.isFinite(savedFeeNum) && savedFeeNum > 0;
		const hasNonPositiveRecordedFee =
			current.feesUsdc !== null &&
			current.feesUsdc !== undefined &&
			Number.isFinite(savedFeeNum) &&
			savedFeeNum <= 0;

		const needsProvenanceAttr =
			nextRole !== undefined &&
			(attributes.fee_provenance_source !== "clob_associated_trades" ||
				attributes.venue_fill_role !== nextRole);
		const needsMakerZeroFee =
			nextRole === "maker" &&
			!hasPositiveRecordedFee &&
			(current.feesUsdc === null ||
				(hasNonPositiveRecordedFee && savedFeeNum !== 0));
		const needsNonMakerFeeClear =
			nextRole !== undefined &&
			nextRole !== "maker" &&
			hasNonPositiveRecordedFee;

		const isProvenanceEnrichment =
			nextRole !== undefined &&
			incomingQuantity === currentQuantity &&
			(needsProvenanceAttr || needsMakerZeroFee || needsNonMakerFeeClear);

		if (!isHigherAccepted && !isSourceUpgrade && !isProvenanceEnrichment)
			return null;

		const updateFillColumns = isHigherAccepted || isSourceUpgrade;
		const feeColumns: { feesUsdc?: string | null } = {};
		if (
			typeof observation.fees_usdc === "number" &&
			Number.isFinite(observation.fees_usdc)
		) {
			if (
				current.mode === "live" &&
				observation.fees_usdc <= 0 &&
				hasPositiveRecordedFee
			) {
				// Preserve positive recorded fee on live rows.
			} else if (
				nextRole !== undefined &&
				nextRole !== "maker" &&
				observation.fees_usdc <= 0
			) {
				if (hasNonPositiveRecordedFee) feeColumns.feesUsdc = null;
			} else {
				feeColumns.feesUsdc = observation.fees_usdc.toString();
			}
		} else if (!hasPositiveRecordedFee && nextRole !== undefined) {
			if (nextRole === "maker") {
				feeColumns.feesUsdc = "0";
			} else if (hasNonPositiveRecordedFee) {
				feeColumns.feesUsdc = null;
			}
		}

		return {
			columns: {
				...(updateFillColumns
					? {
							price: incomingPrice.toString(),
							shares: incomingShares.toString(),
						}
					: {}),
				...feeColumns,
			},
			attributes: {
				...(isHigherAccepted ? { last_fill_increase_ms: Date.now() } : {}),
				...(updateFillColumns ? { filled_size_usdc: incomingCost } : {}),
				...(updateFillColumns && incomingVerified
					? { realized_fill_source: observation.realized_fill_source }
					: {}),
				...(nextRole !== undefined
					? {
							venue_fill_role: nextRole,
							fee_provenance_source: "clob_associated_trades",
						}
					: {}),
			},
		};
	}

	// Shared normal receipt accounting. Legacy COID callers retain their behavior;
	// tenant callers supply the complete ledger PK plus the expected client id.
	async function markReceiptOnDb(
		db: AnyDb,
		params: {
			client_order_id: string;
			receipt: import("@cogni/poly-market-provider").OrderReceipt;
			observation?: "venue_get_order";
		},
		predicate: import("drizzle-orm").SQL,
		requireVisible = false,
		marks?: DbTimingMarks,
	): Promise<void> {
		const status: LedgerRow["status"] = mapReceiptStatus(params.receipt.status);
		const realizedFillSource =
			params.receipt.attributes?.realizedFillSource === "clob_associated_trades"
				? "clob_associated_trades"
				: undefined;
		const venueFillRole =
			realizedFillSource === "clob_associated_trades"
				? extractVenueFillRole(params.receipt.attributes)
				: undefined;
		// story.5041 — initial GTC resting acks carry zero realized fill/cost.
		// Collapsing them into ONE atomic UPDATE avoids 5 serial RTTs holding the
		// 1-connection trading pool while keeping fill/getOrder verification intact.
		const isSimpleRestingAck =
			params.observation !== "venue_get_order" &&
			(status === "open" || status === "pending") &&
			(params.receipt.total_shares === undefined ||
				params.receipt.total_shares === 0) &&
			params.receipt.filled_size_usdc === 0;
		if (isSimpleRestingAck) {
			const fastPatch = {
				submitted_at: params.receipt.submitted_at,
				...(typeof params.receipt.attributes?.post_only === "boolean"
					? { post_only: params.receipt.attributes.post_only }
					: {}),
			};
			const fastRows = await db
				.update(polyCopyTradeFills)
				.set({
					orderId: params.receipt.order_id,
					status: sql`CASE
            WHEN ${polyCopyTradeFills.status} IN ('filled', 'partial', 'canceled') THEN ${polyCopyTradeFills.status}
            ELSE ${status}
          END`,
					updatedAt: new Date(),
					attributes: sql`COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) || ${JSON.stringify(fastPatch)}::jsonb`,
				})
				.where(
					and(
						predicate,
						sql`(${polyCopyTradeFills.orderId} IS NULL OR ${polyCopyTradeFills.orderId} = ${params.receipt.order_id})`,
					),
				)
				.returning({ execMs: STATEMENT_EXEC_MS_SQL });
			if (fastRows[0]) {
				marks?.exec(fastRows[0].execMs);
				return;
			}
			const [existing] = await db
				.select({ orderId: polyCopyTradeFills.orderId })
				.from(polyCopyTradeFills)
				.where(predicate)
				.limit(1);
			if (!existing) {
				if (requireVisible) throw new Error("ledger_receipt_not_found");
				return;
			}
			if (existing.orderId && existing.orderId !== params.receipt.order_id) {
				throw new Error("ledger_receipt_order_identity_mismatch");
			}
			return;
		}
		await db.transaction(async (tx: AnyDb) => {
			marks?.held();
			const [current] = await tx
				.select({
					orderId: polyCopyTradeFills.orderId,
					mode: polyCopyTradeFills.mode,
					price: polyCopyTradeFills.price,
					shares: polyCopyTradeFills.shares,
					feesUsdc: polyCopyTradeFills.feesUsdc,
					attributes: polyCopyTradeFills.attributes,
					status: polyCopyTradeFills.status,
				})
				.from(polyCopyTradeFills)
				.where(predicate)
				.limit(1)
				.for("update");
			if (!current) {
				if (requireVisible || params.observation === "venue_get_order")
					throw new Error("ledger_receipt_not_found");
				return;
			}
			if (current.orderId && current.orderId !== params.receipt.order_id) {
				throw new Error("ledger_receipt_order_identity_mismatch");
			}
			const finalObservation =
				params.observation === "venue_get_order"
					? finalCancellationObservation(
							{
								mode: current.mode,
								order_id: current.orderId ?? params.receipt.order_id,
							},
							params.receipt,
							new Date().toISOString(),
						)
					: undefined;
			const finalSharesRegress =
				persistedLedgerShares(params.receipt.total_shares ?? 0) <
				persistedLedgerShares(current.shares ?? 0);
			const acceptFinal =
				finalObservation !== undefined &&
				!finalSharesRegress &&
				!regressesVerifiedCost(current, finalObservation.filled_size_usdc) &&
				!(
					finalObservation.filled_size_usdc === 0 &&
					Number(current.shares ?? 0) > 0
				);
			if (
				params.observation === "venue_get_order" &&
				status === "canceled" &&
				!acceptFinal
			)
				throw new Error("ledger_final_accounting_unconfirmed");
			if (params.observation === "venue_get_order" && status === "filled") {
				const execution = finalCancellationObservation(
					{
						mode: current.mode,
						order_id: current.orderId ?? params.receipt.order_id,
					},
					{ ...params.receipt, status: "canceled" },
					new Date().toISOString(),
				);
				if (
					!execution ||
					execution.filled_size_usdc <= 0 ||
					finalSharesRegress ||
					regressesVerifiedCost(current, execution.filled_size_usdc)
				)
					throw new Error("ledger_final_accounting_unconfirmed");
			}
			const nextStatus = monotonicLedgerStatus(current.status, status);
			const positionLifecycle = lifecycleFromOrderUpdate(
				nextStatus,
				params.receipt.filled_size_usdc,
			);
			const fill = acceptedFillAccounting(current, {
				filled_size_usdc: params.receipt.filled_size_usdc,
				...(params.receipt.fill_price !== undefined
					? { fill_price: params.receipt.fill_price }
					: {}),
				...(params.receipt.total_shares !== undefined
					? { total_shares: params.receipt.total_shares }
					: {}),
				...(params.receipt.fees_usdc !== undefined
					? { fees_usdc: params.receipt.fees_usdc }
					: {}),
				...(realizedFillSource
					? { realized_fill_source: realizedFillSource }
					: current.mode === "paper" &&
							(params.receipt.attributes?.realizedFillSource === undefined ||
								params.receipt.attributes?.realizedFillSource ===
									"paper_order_receipt")
						? { realized_fill_source: "paper_order_receipt" as const }
						: {}),
				...(venueFillRole ? { venue_fill_role: venueFillRole } : {}),
			});
			if (
				!terminalFillAccountingAccepted(current, params.receipt, fill, status)
			)
				throw new Error("ledger_final_accounting_unconfirmed");
			const attributesPatch = {
				submitted_at: params.receipt.submitted_at,
				// task.1791071044 — the venue order's post-only flag, as the adapter sent it.
				// Only a placement receipt carries it; a later status read never overwrites it.
				...(typeof params.receipt.attributes?.post_only === "boolean"
					? { post_only: params.receipt.attributes.post_only }
					: {}),
				...(acceptFinal ? { final_order_observation: finalObservation } : {}),
				...(fill?.attributes ?? {}),
			};
			await tx
				.update(polyCopyTradeFills)
				.set({
					orderId: params.receipt.order_id,
					status: nextStatus,
					...(positionLifecycle !== null
						? {
								positionLifecycle: preserveTerminalLifecycle(positionLifecycle),
							}
						: {}),
					...(fill?.columns ?? {}),
					updatedAt: new Date(),
					attributes: sql`COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) || ${JSON.stringify(attributesPatch)}::jsonb`,
				})
				.where(predicate);
		});
	}

	const root: OrderLedger = {
		forTenant: buildTenantSurface,

		// bug.5022 — legacy root entry point. Delegates to `snapshotStateOnDb`
		// running on `deps.db` (serviceDb / BYPASSRLS). `forTenant(ctx).snapshotState`
		// is the RLS-enforced canonical surface. Marked `@deprecated` in the
		// OrderLedger interface; task.5012 migrates the remaining callers.
		snapshotState(
			target_id: string,
			billing_account_id: string,
		): Promise<StateSnapshot> {
			return snapshotStateOnDb(deps.db, target_id, billing_account_id);
		},

		// bug.5022 — legacy root entry point. Delegates to `cumulativeIntentImpl`
		// running on `deps.db`. `forTenant(ctx).cumulativeIntentForMarketToken`
		// is the RLS-enforced canonical surface.
		cumulativeIntentForMarketToken(
			billing_account_id: string,
			market_id: string,
			token_id: string,
		): Promise<number> {
			return cumulativeIntentFailClosed(
				() =>
					cumulativeIntentImpl(
						deps.db,
						billing_account_id,
						market_id,
						token_id,
					),
				billing_account_id,
				market_id,
				token_id,
			);
		},

		// bug.5022 — legacy root entry point. Delegates to `insertPendingOnDb`
		// running on `deps.db`. `forTenant(ctx).insertPending` is the
		// RLS-enforced canonical surface; both paths share one implementation.
		async insertPending(input: InsertPendingInput): Promise<void> {
			const insertStartedAt = performance.now();
			const mode = await deps.resolveExecutionMode(input.billing_account_id);
			await insertPendingOnDb(deps.db, input, mode);
			noteLedgerInsertMs(
				input.intent,
				Math.round(performance.now() - insertStartedAt),
			);
		},

		async insertQuotePending(input: QuotePendingInput): Promise<void> {
			// FORTENANT_RUNS_UNDER_RLS amendment: self-managed quote families only.
			const lineage = readAlgorithmLineage(input.intent.attributes);
			if (!isSelfManagedQuoteAlgorithmId(lineage?.algorithm_id)) {
				throw new Error("quote_pending_family_only");
			}
			const insertStartedAt = performance.now();
			const { mode, ...pending } = input;
			await timeDbOnPool("trading", (marks) =>
				insertPendingOnDb(deps.hotDb, pending, mode, false, marks),
			);
			noteLedgerInsertMs(
				input.intent,
				Math.round(performance.now() - insertStartedAt),
			);
		},

		async writeDecisionBatch(rows: readonly DecisionBatchRow[]): Promise<void> {
			await writeDecisionBatchOnDb(rows);
		},

		markOrderId: (params) =>
			onHotPool((db, marks) =>
				markReceiptOnDb(
					db,
					params,
					eq(polyCopyTradeFills.clientOrderId, params.client_order_id),
					false,
					marks,
				),
			),

		async markError(params: {
			client_order_id: string;
			error: string;
			non_execution_proof?: NonExecutionProof;
		}): Promise<void> {
			// Cap error string at 512 chars — matches executor log truncation to
			// keep jsonb bounded for grafana / dashboard rendering.
			const truncated =
				params.error.length > 512
					? `${params.error.slice(0, 512)}…`
					: params.error;
			await onHotPool(async (db, marks) => {
				const [row] = await db
					.update(polyCopyTradeFills)
					.set({
						status: sql`CASE WHEN ${polyCopyTradeFills.orderId} IS NOT NULL
            OR ${polyCopyTradeFills.status} IN ('open','partial','filled','canceled')
            THEN ${polyCopyTradeFills.status} ELSE 'error' END`,
						updatedAt: new Date(),
						attributes: sql`COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) || ${JSON.stringify(
							{
								error: truncated,
								...(params.non_execution_proof
									? { non_execution_proof: params.non_execution_proof }
									: {}),
							},
						)}::jsonb`,
					})
					.where(eq(polyCopyTradeFills.clientOrderId, params.client_order_id))
					.returning({ execMs: STATEMENT_EXEC_MS_SQL });
				if (row) marks.exec(row.execMs);
			});
		},

		// bug.5022 — legacy root entry point. Delegates to `recordDecisionOnDb`
		// running on `deps.db`. `forTenant(ctx).recordDecision` is the
		// RLS-enforced canonical surface.
		async recordDecision(input: RecordDecisionInput): Promise<void> {
			const mode = await deps.resolveExecutionMode(input.billing_account_id);
			return recordDecisionOnDb(deps.db, input, mode);
		},

		async listRecent(opts: ListRecentOptions): Promise<LedgerRow[]> {
			const limit = opts.limit ?? DEFAULT_LIST_LIMIT;
			// Tenant clamp is always applied — the adapter runs on the BYPASSRLS
			// service connection, so this WHERE is the only thing keeping the orders
			// route from leaking cross-tenant ledger rows.
			const whereClause = opts.target_id
				? and(
						eq(polyCopyTradeFills.billingAccountId, opts.billing_account_id),
						eq(polyCopyTradeFills.targetId, opts.target_id),
					)
				: eq(polyCopyTradeFills.billingAccountId, opts.billing_account_id);

			// Explicit projection (dashboard floor fix) — see LEDGER_ROW_COLUMNS.
			const rows = await deps.db
				.select(LEDGER_ROW_COLUMNS)
				.from(polyCopyTradeFills)
				.where(whereClause)
				.orderBy(desc(polyCopyTradeFills.observedAt))
				.limit(limit);

			return rows.map(mapLedgerRow);
		},

		async listTenantPositions(
			opts: ListTenantPositionsOptions,
		): Promise<LedgerRow[]> {
			const limit = opts.limit ?? DEFAULT_LIST_LIMIT;
			const statuses = opts.statuses ?? ["open", "filled", "partial"];

			// Explicit projection (dashboard floor fix) — see LEDGER_ROW_COLUMNS.
			const rows = await deps.db
				.select(LEDGER_ROW_COLUMNS)
				.from(polyCopyTradeFills)
				.where(
					and(
						eq(polyCopyTradeFills.billingAccountId, opts.billing_account_id),
						inArray(polyCopyTradeFills.status, statuses),
					),
				)
				.orderBy(desc(polyCopyTradeFills.observedAt))
				.limit(limit);

			return rows.map(mapLedgerRow);
		},

		async dailyTradeCounts(opts: {
			billing_account_id: string;
			capturedAt: Date;
			windowDays: number;
		}): Promise<Array<{ day: string; n: number }>> {
			const rows = (await deps.db.execute(sql`
        SELECT
          to_char(date_trunc('day', ${polyCopyTradeFills.observedAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
          COUNT(*)::int AS n
        FROM ${polyCopyTradeFills}
        WHERE ${polyCopyTradeFills.billingAccountId} = ${opts.billing_account_id}
          AND ${polyCopyTradeFills.observedAt} >= now() - (${opts.windowDays} || ' days')::interval
          AND (
            COALESCE((${polyCopyTradeFills.attributes}->>'filled_size_usdc')::numeric, 0) > 0
            OR (
              ${polyCopyTradeFills.status} IN ('filled','partial')
              AND COALESCE((${polyCopyTradeFills.attributes}->>'size_usdc')::numeric, 0) > 0
            )
          )
        GROUP BY 1
        ORDER BY 1
      `)) as unknown as { rows?: Array<Record<string, unknown>> };
			const list =
				rows.rows ?? (rows as unknown as Array<Record<string, unknown>>);
			const byDay = new Map<string, number>();
			for (const r of list as Array<Record<string, unknown>>) {
				byDay.set(String(r.day ?? ""), Number(r.n ?? 0));
			}
			return buildUtcDayWindow(opts.capturedAt, opts.windowDays).map((day) => ({
				day,
				n: byDay.get(day) ?? 0,
			}));
		},

		async recordMakerCancelAck(opts: {
			billingAccountId: string;
			mode: LedgerMode;
			clientOrderId: string;
			orderId: string;
			observedAt: string;
			algorithmId?: string;
		}): Promise<void> {
			const ack = {
				source: "venue_cancel_ack",
				billing_account_id: opts.billingAccountId,
				mode: opts.mode,
				order_id: opts.orderId,
				observed_at: opts.observedAt,
			};
			const rows = await onHotPool(async (db, marks) => {
				const updated = await db
					.update(polyCopyTradeFills)
					.set({
						attributes: sql`COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) || ${JSON.stringify({ maker_cancel_ack: ack })}::jsonb`,
					})
					.where(
						and(
							eq(polyCopyTradeFills.billingAccountId, opts.billingAccountId),
							eq(polyCopyTradeFills.mode, opts.mode),
							eq(
								polyCopyTradeFills.algorithmId,
								opts.algorithmId ?? SELF_MANAGED_QUOTE_ALGORITHM_ID,
							),
							eq(polyCopyTradeFills.clientOrderId, opts.clientOrderId),
							eq(polyCopyTradeFills.orderId, opts.orderId),
						),
					)
					.returning({
						clientOrderId: polyCopyTradeFills.clientOrderId,
						execMs: STATEMENT_EXEC_MS_SQL,
					});
				if (updated[0]) marks.exec(updated[0].execMs);
				return updated;
			});
			if (rows.length !== 1)
				throw new Error("maker_cancel_ack_identity_mismatch");
		},

		async recordMakerRecovery(opts: {
			billingAccountId: string;
			mode: LedgerMode;
			clientOrderId: string;
			orderId: string;
			recovery: MakerRecoveryBlock;
			algorithmId?: string;
		}): Promise<void> {
			// Attributes only: `updated_at` stays, because the zero-fill quiet wait reads it.
			const rows = await onHotPool(async (db, marks) => {
				const updated = await db
					.update(polyCopyTradeFills)
					.set({
						attributes: sql`COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) || ${JSON.stringify({ maker_recovery: opts.recovery })}::jsonb`,
					})
					.where(
						and(
							eq(polyCopyTradeFills.billingAccountId, opts.billingAccountId),
							eq(polyCopyTradeFills.mode, opts.mode),
							eq(
								polyCopyTradeFills.algorithmId,
								opts.algorithmId ?? SELF_MANAGED_QUOTE_ALGORITHM_ID,
							),
							eq(polyCopyTradeFills.clientOrderId, opts.clientOrderId),
							eq(polyCopyTradeFills.orderId, opts.orderId),
						),
					)
					.returning({
						clientOrderId: polyCopyTradeFills.clientOrderId,
						execMs: STATEMENT_EXEC_MS_SQL,
					});
				if (updated[0]) marks.exec(updated[0].execMs);
				return updated;
			});
			if (rows.length !== 1)
				throw new Error("maker_recovery_identity_mismatch");
		},

		findOpenForMakerMarket(args: {
			billing_account_id: string;
			created_by_user_id: string;
			target_id: string;
			market_id: string;
			token_ids: readonly string[];
			algorithm_id?: string;
		}): Promise<OpenOrderRow[]> {
			if (!args.billing_account_id || !args.created_by_user_id) {
				throw new Error("tenant_context_required");
			}
			for (const tokenId of args.token_ids) assertCanonicalTokenId(tokenId);
			// bug.5264 — no token, no statement (and never the market-wide read).
			if (args.token_ids.length === 0) return Promise.resolve([]);
			const { billing_account_id, target_id, market_id, token_ids } = args;
			const algorithmId = args.algorithm_id ?? SELF_MANAGED_QUOTE_ALGORITHM_ID;
			const tokens = new Set(token_ids);
			return joinAccountRead(
				billing_account_id,
				{
					kind: "open",
					algorithmId,
					targetId: target_id,
					marketId: market_id,
					tokenIds: token_ids,
				},
				(rows) => {
					const own = rows
						.filter(
							(r) =>
								r.k === "o" &&
								r.tg === target_id &&
								r.mk === market_id &&
								r.tk !== null &&
								tokens.has(r.tk),
						)
						.map(
							(r): OpenRowRaw => ({
								clientOrderId: r.a[0] ?? "",
								fillId: r.a[1] ?? "",
								orderId: r.a[2] ?? null,
								status: r.a[3] ?? "",
								billingAccountId: billing_account_id,
								targetId: target_id,
								marketId: market_id,
								createdAt: new Date(Number(r.a[4])),
								mode: r.a[5] ?? "",
								tokenId: r.tk,
								quoteLevel: r.a[6] ?? null,
								sizeUsdc: r.a[7] ?? null,
								placementMeta:
									r.a[8] === null ? null : JSON.parse(r.a[8] ?? "null"),
								limitPrice: r.a[9] ?? null,
								side: r.a[10] ?? null,
							}),
						);
					logOpenLookupCompleted(
						{ billing_account_id, target_id, market_id, token_ids },
						own,
					);
					return own.map(openOrderRowOf);
				},
			);
		},

		async findPendingFillMarkers(args) {
			if (!args.billing_account_id || !args.created_by_user_id) {
				throw new Error("tenant_context_required");
			}
			const f = polyCopyTradeFills;
			const rows = await runMakerRead(
				{ op: "find_pending_fill_markers" },
				(tx) =>
					tx
						.select({
							clientOrderId: f.clientOrderId,
							orderId: f.orderId,
							createdAt: f.createdAt,
							tokenId: sql<string | null>`${f.attributes}->>'token_id'`,
							side: sql<string | null>`${f.attributes}->>'side'`,
							marker: sql<unknown>`${f.attributes}->'pending_fill'`,
						})
						.from(f)
						.where(
							and(
								eq(f.billingAccountId, args.billing_account_id),
								eq(
									f.algorithmId,
									args.algorithm_id ?? SELF_MANAGED_QUOTE_ALGORITHM_ID,
								),
								eq(f.targetId, args.target_id),
								eq(f.marketId, args.market_id),
								eq(f.mode, args.mode),
								eq(f.status, "canceled"),
								sql`${f.orderId} IS NOT NULL`,
								sql`${f.attributes}->'pending_fill' IS NOT NULL`,
								sql`(${f.attributes}->'final_order_observation'->>'status') IS DISTINCT FROM 'canceled'`,
							),
						)
						.limit(50),
			);
			const out: PendingFillMarker[] = [];
			for (const row of rows) {
				const m = row.marker as Record<string, unknown> | null;
				const shares = Number(m?.matched_shares);
				const latest = Number(m?.latest_at_ms);
				const first = Number(m?.first_at_ms ?? m?.latest_at_ms);
				const limit =
					m?.limit_price === null || m?.limit_price === undefined
						? null
						: Number(m.limit_price);
				if (
					!row.orderId ||
					!row.tokenId ||
					!(shares > 0) ||
					!Number.isFinite(latest) ||
					!Number.isFinite(first) ||
					(limit !== null && !Number.isFinite(limit))
				)
					continue;
				out.push({
					client_order_id: row.clientOrderId,
					order_id: row.orderId,
					token_id: row.tokenId,
					matched_shares: shares,
					limit_price: limit,
					latest_at_ms: latest,
					first_at_ms: first,
					created_at_ms: row.createdAt.getTime(),
					side: normalizeOrderSide(row.side),
				});
			}
			return out;
		},

		async isMakerOrderSettled(args) {
			if (
				!args.billing_account_id ||
				!args.created_by_user_id ||
				!args.order_id
			)
				throw new Error("maker_settlement_identity_required");
			const f = polyCopyTradeFills;
			const rows = await runMakerRead({ op: "maker_order_settled" }, (tx) =>
				tx
					.select(LEDGER_ROW_COLUMNS)
					.from(f)
					.where(
						and(
							eq(f.billingAccountId, args.billing_account_id),
							eq(
								f.algorithmId,
								args.algorithm_id ?? SELF_MANAGED_QUOTE_ALGORITHM_ID,
							),
							eq(f.targetId, args.target_id),
							eq(f.marketId, args.market_id),
							eq(f.mode, args.mode),
							eq(f.orderId, args.order_id),
						),
					)
					.limit(2),
			);
			if (rows.length !== 1 || !rows[0]) return false;
			const row = mapLedgerRow(rows[0]);
			return (
				ledgerFinalCancellationUsdc(row) !== null ||
				(row.status === "filled" && (row.executed_shares ?? 0) > 0)
			);
		},

		readMakerMarketExposure(args: {
			billing_account_id: string;
			created_by_user_id: string;
			market_id: string;
			with_lots?: boolean;
			with_sell_retirements?: boolean;
		}): Promise<MarketExposureRow[]> {
			if (!args.billing_account_id || !args.created_by_user_id) {
				throw new Error("tenant_context_required");
			}
			const { billing_account_id, market_id } = args;
			const withSellRetirements = args.with_sell_retirements === true;
			return joinAccountRead(
				billing_account_id,
				{
					kind: "exposure",
					marketId: market_id,
					withLots: args.with_lots === true,
					...(withSellRetirements ? { withSellRetirements: true } : {}),
				},
				(rows) =>
					rows
						.filter(
							(r) =>
								r.k === "e" &&
								r.mk === market_id &&
								(withSellRetirements ||
									Number(r.a[1] ?? "0") > 0 ||
									Number(r.a[3] ?? "0") > 0),
						)
						.map((r) =>
							exposureRowOf({
								targetId: r.tg ?? "",
								algorithmId: r.a[0] ?? null,
								tokenId: r.tk,
								executedShares: r.a[1] ?? "0",
								executedUsdc: r.a[2] ?? "0",
								openOrders: r.a[3] ?? "0",
								lastIncrease: r.a[4] ?? null,
								lots:
									args.with_lots === true && r.a[5] !== null
										? JSON.parse(r.a[5] ?? "null")
										: null,
								appliedSellClientOrderIds:
									r.a[7] !== null && r.a[7] !== undefined
										? (JSON.parse(r.a[7]) as string[])
										: null,
								retiredSellShares: withSellRetirements
									? (r.a[8] ?? null)
									: null,
								retiredSellCostUsdc: withSellRetirements
									? (r.a[9] ?? null)
									: null,
								lastSellAtMs: withSellRetirements ? (r.a[10] ?? null) : null,
							}),
						),
			);
		},

		readMakerAlgorithmExposureWindows(args: {
			billing_account_id: string;
			created_by_user_id: string;
			algorithm_id: string;
			since: Date;
			night_since: Date;
			include_rewards_maker_open?: boolean;
		}): Promise<AlgorithmExposureWindows> {
			if (!args.billing_account_id || !args.created_by_user_id) {
				throw new Error("tenant_context_required");
			}
			if (!isSelfManagedQuoteAlgorithmId(args.algorithm_id)) {
				throw new Error("maker_exposure_family_only");
			}
			const windows = {
				algorithm_id: args.algorithm_id,
				since: args.since,
				night_since: args.night_since,
				...(args.include_rewards_maker_open
					? { include_rewards_maker_open: true }
					: {}),
			};
			// bug.5263 — the assignment guard's risk read is admitted first.
			// bug.5281 — one statement for both windows; the op string stays.
			return runMakerRead(
				{ op: "risk_exposure_since" },
				(tx) =>
					algorithmExposureWindowsImpl(tx, args.billing_account_id, windows),
				"guard",
			).then((read) => {
				armGuardPlanProbe(args.billing_account_id, windows);
				return read;
			});
		},

		readOpenAlgorithmConditions(args: {
			billing_account_id: string;
			created_by_user_id: string;
			algorithm_id: string;
		}): Promise<ReadonlySet<string>> {
			if (!args.billing_account_id || !args.created_by_user_id) {
				throw new Error("tenant_context_required");
			}
			return runMakerRead(
				{ op: "risk_exposure_since" },
				(tx) =>
					openAlgorithmConditionsImpl(
						tx,
						args.billing_account_id,
						args.algorithm_id,
					),
				"guard",
			);
		},

		async readFirstEntryFilledAtMs(args: {
			billing_account_id: string;
			created_by_user_id: string;
			mode: LedgerMode;
			algorithm_id: string;
			market_id: string;
			token_id: string;
		}): Promise<{
			readonly tsMs: number;
			readonly source: "trade_match" | "order_observed";
		} | null> {
			if (!args.billing_account_id || !args.created_by_user_id) {
				throw new Error("tenant_context_required");
			}
			if (!args.market_id || !args.token_id) return null;
			return runMakerRead(
				{ op: "risk_exposure_since" },
				async (tx) => {
					const tradeJoin = sql`EXISTS (
            SELECT 1 FROM ${polyOrderTrades} t
            WHERE t.billing_account_id = ${polyCopyTradeFills.billingAccountId}
              AND t.order_id = ${polyCopyTradeFills.orderId}
              AND t.token_id = ${args.token_id}
              AND lower(t.side) = 'buy'
          )`;
					const earliestTradeMs = sql<string | null>`(
            SELECT floor(extract(epoch from MIN(t.match_time)) * 1000)::bigint::text
            FROM ${polyOrderTrades} t
            INNER JOIN ${polyCopyTradeFills} f
              ON f.billing_account_id = t.billing_account_id
              AND f.order_id = t.order_id
            WHERE f.billing_account_id = ${args.billing_account_id}
              AND f.mode = ${args.mode}
              AND f.algorithm_id = ${args.algorithm_id}
              AND f.market_id = ${args.market_id}
              AND f.attributes->>'token_id' = ${args.token_id}
              AND (f.attributes->>'side' IS NULL OR upper(f.attributes->>'side') = 'BUY')
              AND (f.position_lifecycle IS NULL OR f.position_lifecycle IN ('unresolved','open','closing'))
              AND t.token_id = ${args.token_id}
              AND lower(t.side) = 'buy'
          )`;
					const rows: Array<{
						minObservedMs: string | null;
						minTradeMs: string | null;
					}> = await tx
						.select({
							minObservedMs: sql<
								string | null
							>`floor(extract(epoch from MIN(${polyCopyTradeFills.observedAt})) * 1000)::bigint::text`,
							minTradeMs: earliestTradeMs,
						})
						.from(polyCopyTradeFills)
						.where(
							and(
								eq(
									polyCopyTradeFills.billingAccountId,
									args.billing_account_id,
								),
								eq(polyCopyTradeFills.mode, args.mode),
								eq(polyCopyTradeFills.algorithmId, args.algorithm_id),
								eq(polyCopyTradeFills.marketId, args.market_id),
								sql`${polyCopyTradeFills.attributes}->>'token_id' = ${args.token_id}`,
								isBuySideSql,
								sql`(${polyCopyTradeFills.positionLifecycle} IS NULL OR ${polyCopyTradeFills.positionLifecycle} IN ('unresolved','open','closing'))`,
								sql`(COALESCE(${polyCopyTradeFills.shares}, 0) > 0 OR ${polyCopyTradeFills.status} IN ('filled', 'partial') OR CASE WHEN ${polyCopyTradeFills.attributes}->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$' THEN (${polyCopyTradeFills.attributes}->>'filled_size_usdc')::numeric ELSE 0 END > 0 OR ${tradeJoin})`,
							),
						);
					const first = rows[0];
					if (!first) return null;
					const tradeMs =
						first.minTradeMs !== null ? Number(first.minTradeMs) : Number.NaN;
					if (Number.isFinite(tradeMs) && tradeMs > 0) {
						return { tsMs: tradeMs, source: "trade_match" };
					}
					const obsMs =
						first.minObservedMs !== null
							? Number(first.minObservedMs)
							: Number.NaN;
					return Number.isFinite(obsMs) && obsMs > 0
						? { tsMs: obsMs, source: "order_observed" }
						: null;
				},
				"guard",
			);
		},

		// Visit exact venue IDs first; cursor carries the identity class across pages.
		async listMakerRecoveryPage(opts: {
			billingAccountId: string;
			mode: LedgerMode;
			after?: string;
			afterHasOrderId?: boolean;
			proof?: boolean;
			algorithmId?: string;
		}): Promise<LedgerRow[]> {
			const algorithmId = opts.algorithmId ?? SELF_MANAGED_QUOTE_ALGORITHM_ID;
			const recoverableRow = sql`((${polyCopyTradeFills.orderId} IS NOT NULL AND (${polyCopyTradeFills.status} IN ('pending', 'open', 'partial', 'error') OR (${polyCopyTradeFills.status} = 'canceled' AND (${polyCopyTradeFills.attributes}->'final_order_observation'->>'status') IS DISTINCT FROM 'canceled'))) OR (${polyCopyTradeFills.orderId} IS NULL AND ${polyCopyTradeFills.status} = 'pending' AND ${polyCopyTradeFills.createdAt} >= now() - interval '5 minutes'))`;
			const rows = await runMakerRead({ op: "maker_recovery_page" }, (tx) =>
				tx
					.select()
					.from(polyCopyTradeFills)
					.where(
						and(
							eq(polyCopyTradeFills.billingAccountId, opts.billingAccountId),
							eq(polyCopyTradeFills.mode, opts.mode),
							sql`${polyCopyTradeFills.algorithmId} = ${algorithmId}`,
							recoverableRow,
							unresolvedOrder,
							...(opts.after
								? [
										opts.proof
											? sql`${polyCopyTradeFills.clientOrderId} > ${opts.after}`
											: opts.afterHasOrderId
												? sql`(${polyCopyTradeFills.orderId} IS NULL OR (${polyCopyTradeFills.orderId} IS NOT NULL AND ${polyCopyTradeFills.clientOrderId} > ${opts.after}))`
												: sql`(${polyCopyTradeFills.orderId} IS NULL AND ${polyCopyTradeFills.clientOrderId} > ${opts.after})`,
									]
								: []),
						),
					)
					.orderBy(
						...(opts.proof
							? [polyCopyTradeFills.clientOrderId]
							: [
									sql`(${polyCopyTradeFills.orderId} IS NULL)`,
									polyCopyTradeFills.clientOrderId,
								]),
					)
					.limit(100),
			);
			return rows.map(mapLedgerRow);
		},

		async listUnresolvedMakerAccounts(opts?: {
			algorithmId?: string;
		}): Promise<Array<{ billingAccountId: string; mode: LedgerMode }>> {
			const algorithmId = opts?.algorithmId ?? SELF_MANAGED_QUOTE_ALGORITHM_ID;
			const rows = await runMakerRead(
				{ op: "unresolved_maker_accounts" },
				(tx) =>
					tx
						.selectDistinct({
							billingAccountId: polyCopyTradeFills.billingAccountId,
							mode: polyCopyTradeFills.mode,
						})
						.from(polyCopyTradeFills)
						.where(
							and(
								sql`${polyCopyTradeFills.algorithmId} = ${algorithmId}`,
								inArray(polyCopyTradeFills.status, [
									"pending",
									"open",
									"partial",
								]),
								pendingCutoffSql,
								unresolvedOrder,
							),
						)
						.limit(100),
			);
			return rows.map((row) => ({
				billingAccountId: row.billingAccountId,
				mode: row.mode === "paper" ? "paper" : "live",
			}));
		},

		async listOpenOrPending(
			opts?: ListOpenOrPendingOptions,
		): Promise<LedgerRow[]> {
			// task.1791071195 stage 2: two statements built in shared/db. The open arm
			// (pending/open/partial/error) runs on (status, created_at) and always
			// returns; its failure throws as before. The canceled arm reads one bounded
			// created_at page per step, newest first, resuming where the last tick
			// stopped, so the jsonb cancellation proof never runs over every canceled row
			// and a slow or failed canceled read cannot starve an open order.
			const limit = opts?.limit ?? RECONCILE_LIMIT_DEFAULT;
			const openRows = await buildUnresolvedOrdersQuery(deps.db, {
				olderThanMs: opts?.olderThanMs,
				limit,
				arm: "open",
				excludeAccounts: opts?.excludeAccounts,
			});
			const rows = openRows.map(mapLedgerRow);

			const wanted = Math.max(
				opts?.canceledReserve ?? 0,
				limit - openRows.length,
			);
			if (wanted <= 0) return rows;

			const sweepStartedAt = Date.now();
			let pages = 0;
			let canceledCount = 0;
			let wrapped = false;
			let failedPageBoundary: Date | undefined;
			let boundaryReadOk = false;
			try {
				while (
					pages < RECONCILE_CANCELED_PAGES_PER_TICK &&
					canceledCount < wanted &&
					(pages === 0 ||
						Date.now() - sweepStartedAt < RECONCILE_CANCELED_SWEEP_BUDGET_MS)
				) {
					pages += 1;
					failedPageBoundary = undefined;
					boundaryReadOk = false;
					const [boundary] = await buildCanceledPageBoundaryQuery(deps.db, {
						createdBefore: canceledSweepCursor,
					});
					boundaryReadOk = true;
					failedPageBoundary = boundary?.createdAt;
					const requested = wanted - canceledCount;
					const page = await buildUnresolvedOrdersQuery(deps.db, {
						olderThanMs: opts?.olderThanMs,
						limit: requested,
						arm: "canceled",
						createdBefore: canceledSweepCursor,
						createdFrom: boundary?.createdAt,
						excludeAccounts: opts?.excludeAccounts,
					});
					for (const row of page) rows.push(mapLedgerRow(row));
					canceledCount += page.length;
					// A page that filled every slot may hold more eligible rows: stay on it
					// (rows read now rank last next tick) for at most two more ticks.
					if (page.length >= requested && canceledStayTicks < 2) {
						canceledStayTicks += 1;
						break;
					}
					canceledStayTicks = 0;
					// No boundary: fewer than a page of canceled rows remained, so this page
					// was the tail. Restart from the newest rows on the next step.
					canceledSweepCursor = boundary?.createdAt;
					if (!boundary) {
						wrapped = true;
						break;
					}
					// An empty page ends this tick's sweep: the cursor has moved on, and the
					// next tick resumes there. Empty pages never pile up inside one tick.
					if (page.length === 0) break;
				}
				log.info(
					{
						event: EVENT_NAMES.POLY_MIRROR_RECONCILE_CANCELED_SWEEP,
						pages,
						canceled_rows: canceledCount,
						open_rows: openRows.length,
						wrapped,
						duration_ms: Date.now() - sweepStartedAt,
					},
					"order reconciler: canceled sweep read",
				);
			} catch (err: unknown) {
				// The canceled read is best-effort per tick: open orders still reconcile.
				const fields = failureFields(err);
				log.warn(
					{
						event: EVENT_NAMES.POLY_MIRROR_RECONCILE_LIST_OPEN_FAILED,
						phase: "canceled_sweep",
						pages,
						open_rows: openRows.length,
						duration_ms: Date.now() - sweepStartedAt,
						sqlstate: fields.causeCode ?? fields.errorCode ?? "unknown",
						errorName: fields.errorName,
					},
					"order reconciler: canceled sweep failed; open orders still reconcile",
				);
				// Step past the page that failed (its lower bound) so one slow page cannot
				// wedge the sweep; no bound known (the boundary read failed) keeps the cursor.
				// A boundary read that succeeded with no row means the failed page is the tail:
				// wrap, or a failing tail page would pin the cursor and the sweep never laps.
				canceledSweepCursor = boundaryReadOk
					? failedPageBoundary
					: canceledSweepCursor;
				canceledStayTicks = 0;
			}

			return rows;
		},

		async updateStatus(input: UpdateStatusInput): Promise<void> {
			// Build the attributes patch only for the fields actually provided.
			const patch: Record<string, unknown> = {};
			if (input.final_order_observation !== undefined) {
				patch.final_order_observation = input.final_order_observation;
			}
			if (input.reason !== undefined) {
				patch.reason = input.reason;
			}
			const runUpdateStatus = (db: AnyDb, marks: DbTimingMarks) =>
				db.transaction(async (tx: AnyDb) => {
					marks.held();
					const [current] = await tx
						.select({
							orderId: polyCopyTradeFills.orderId,
							mode: polyCopyTradeFills.mode,
							price: polyCopyTradeFills.price,
							shares: polyCopyTradeFills.shares,
							feesUsdc: polyCopyTradeFills.feesUsdc,
							attributes: polyCopyTradeFills.attributes,
							status: polyCopyTradeFills.status,
							billingAccountId: polyCopyTradeFills.billingAccountId,
							createdByUserId: polyCopyTradeFills.createdByUserId,
							marketId: polyCopyTradeFills.marketId,
							algorithmId: polyCopyTradeFills.algorithmId,
							configHash: polyCopyTradeFills.configHash,
							correlationId: polyCopyTradeFills.correlationId,
						})
						.from(polyCopyTradeFills)
						.where(eq(polyCopyTradeFills.clientOrderId, input.client_order_id))
						.limit(1)
						.for("update");
					if (!current) throw new Error("ledger_receipt_not_found");
					if (
						current.orderId &&
						input.order_id !== undefined &&
						input.order_id !== current.orderId
					)
						throw new Error("ledger_receipt_order_identity_mismatch");
					const nextStatus = monotonicLedgerStatus(
						current.status,
						input.status,
					);
					const positionLifecycle = lifecycleFromOrderUpdate(
						nextStatus,
						input.filled_size_usdc,
					);
					const fill = acceptedFillAccounting(current, input);
					if (
						!terminalFillAccountingAccepted(current, input, fill, input.status)
					)
						throw new Error("ledger_final_accounting_unconfirmed");
					if (input.final_order_observation !== undefined) {
						const observation = input.final_order_observation;
						const finalCost = ledgerFinalCancellationUsdc({
							mode: current.mode as LedgerMode,
							order_id: current.orderId ?? input.order_id ?? null,
							status: nextStatus,
							attributes: {
								...(current.attributes as Record<string, unknown>),
								...(fill?.attributes ?? {}),
								final_order_observation: observation,
							},
							executed_shares: Number(
								fill?.columns.shares ?? current.shares ?? 0,
							),
						});
						if (
							observation.filled_size_usdc > 0 &&
							!terminalFillAccountingAccepted(current, input, fill, "filled")
						)
							throw new Error("ledger_final_accounting_unconfirmed");
						if (
							finalCost === null ||
							regressesVerifiedCost(current, observation.filled_size_usdc) ||
							(observation.filled_size_usdc === 0 &&
								Number(current.shares ?? 0) > 0)
						)
							throw new Error("ledger_final_accounting_unconfirmed");
					}

					// task.1791071157 — one choke point for per-trade fills. Runs
					// independent of fill acceptance (a row whose fill was already
					// authoritative must still be recorded) and throws with the
					// transaction, so trades and the cumulative fill commit together.
					const ownTradeOrderId = input.order_id ?? current.orderId;
					const ownTrades = planOwnTrades({
						mode: current.mode,
						trades: ownTradeOrderId ? input.trades : undefined,
						targetShares: fill?.columns.shares ?? current.shares,
						attributes: current.attributes,
						postOnly:
							(current.attributes as Record<string, unknown> | null)
								?.post_only === true,
						ledgerFeesUsdc:
							fill?.columns.feesUsdc !== undefined
								? fill.columns.feesUsdc
								: current.feesUsdc,
						toScaled: persistedLedgerShares,
					});
					const ownTradesAttributes =
						ownTrades.action === "skip" ? {} : ownTrades.attributes;
					const attributesPatch = {
						...patch,
						...(fill?.attributes ?? {}),
						...ownTradesAttributes,
					};
					const updateQuery = tx
						.update(polyCopyTradeFills)
						.set({
							status: nextStatus,
							...(input.order_id !== undefined
								? { orderId: input.order_id }
								: {}),
							...(positionLifecycle !== null
								? {
										positionLifecycle:
											preserveTerminalLifecycle(positionLifecycle),
									}
								: {}),
							...(fill?.columns ?? {}),
							updatedAt: new Date(),
							// bug.5262: a settled order no longer carries its recovery block.
							...(Object.keys(attributesPatch).length > 0 ||
							nextStatus === "filled" ||
							nextStatus === "canceled"
								? {
										attributes:
											nextStatus === "filled" || nextStatus === "canceled"
												? sql`(COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) - 'maker_recovery') || ${JSON.stringify(attributesPatch)}::jsonb`
												: sql`COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) || ${JSON.stringify(attributesPatch)}::jsonb`,
									}
								: {}),
						})
						.where(eq(polyCopyTradeFills.clientOrderId, input.client_order_id));
					if (
						ownTrades.action === "record" &&
						ownTradeOrderId &&
						ownTrades.rows.length > 0
					) {
						const insertQuery = tx
							.insert(polyOrderTrades)
							.values(
								ownTrades.rows.map((row) => ({
									billingAccountId: current.billingAccountId,
									createdByUserId: current.createdByUserId,
									venueTradeId: row.venueTradeId,
									orderId: ownTradeOrderId,
									conditionId: normalizeOwnTradeConditionId(current.marketId),
									tokenId: row.tokenId,
									side: row.side,
									price: row.price,
									shares: row.shares,
									feeRateBps: row.feeRateBps,
									feeUsdc: row.feeUsdc,
									venueFillRole: row.venueFillRole,
									matchTime: row.matchTime,
									txHash: row.txHash,
									algorithmId: current.algorithmId,
									configHash: current.configHash,
									correlationId: current.correlationId,
								})),
							)
							.onConflictDoNothing({
								target: [
									polyOrderTrades.billingAccountId,
									polyOrderTrades.orderId,
									polyOrderTrades.venueTradeId,
								],
							});
						// Drain both pipelined writes on the single transaction socket
						// before letting db.transaction issue ROLLBACK, and preserve
						// insert-first error priority so 25P02 never masks the root error.
						const [insertResult, updateResult] = await Promise.allSettled([
							insertQuery,
							updateQuery,
						]);
						if (insertResult.status === "rejected") throw insertResult.reason;
						if (updateResult.status === "rejected") throw updateResult.reason;
					} else {
						await updateQuery;
					}
				});
			if (input.hot) {
				await onHotPool(runUpdateStatus);
			} else {
				await timeDbOnPool("service", (marks) =>
					runUpdateStatus(deps.db, marks),
				);
			}
		},

		async markReconcileAttempted(client_order_ids: string[]): Promise<void> {
			if (client_order_ids.length === 0) return;
			await deps.db
				.update(polyCopyTradeFills)
				.set({ updatedAt: sql`now()` })
				.where(inArray(polyCopyTradeFills.clientOrderId, client_order_ids));
		},

		async markSynced(client_order_ids: string[]): Promise<void> {
			// No-op on empty array — avoids a vacuous UPDATE that touches no rows.
			if (client_order_ids.length === 0) return;
			await deps.db
				.update(polyCopyTradeFills)
				.set({ syncedAt: sql`now()` })
				.where(inArray(polyCopyTradeFills.clientOrderId, client_order_ids));
		},

		async markCanceled(params: {
			client_order_id: string;
			reason: LedgerCancelReason;
			confirmed_cancel?: { order_id: string; observed_at: string };
			maker_cancel_ack?: {
				billingAccountId: string;
				mode: LedgerMode;
				orderId: string;
				observedAt: string;
			};
			pending_fill?: PendingFillMarkerWrite;
			cancel_pending_fill_accounting?: boolean;
		}): Promise<void> {
			const confirmed = params.confirmed_cancel;
			if (!confirmed) {
				const marker = params.pending_fill;
				const cancelPendingPatch: Record<string, unknown> = {
					reason: params.reason,
					...(params.cancel_pending_fill_accounting === true
						? { cancel_pending_fill_accounting: true }
						: {}),
				};
				// bug.5167: raise-only, first_at preserved; same statement as the cancel.
				const markerPatch = marker
					? sql` || CASE WHEN COALESCE((${polyCopyTradeFills.attributes}->'pending_fill'->>'matched_shares')::numeric, 0) >= ${marker.matched_shares}::numeric THEN '{}'::jsonb ELSE jsonb_build_object('pending_fill', ${JSON.stringify(
							marker,
						)}::jsonb || jsonb_build_object('first_at_ms', COALESCE((${polyCopyTradeFills.attributes}->'pending_fill'->>'first_at_ms')::bigint, ${marker.latest_at_ms}::bigint))) END`
					: sql``;
				await onHotPool(async (db, marks) => {
					const [row] = await db
						.update(polyCopyTradeFills)
						.set({
							status: sql`CASE WHEN ${polyCopyTradeFills.status} = 'filled' THEN ${polyCopyTradeFills.status} ELSE 'canceled' END`,
							updatedAt: new Date(),
							attributes: sql`COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) || ${JSON.stringify(
								cancelPendingPatch,
							)}::jsonb${markerPatch}`,
						})
						.where(eq(polyCopyTradeFills.clientOrderId, params.client_order_id))
						.returning({ execMs: STATEMENT_EXEC_MS_SQL });
					if (row) marks.exec(row.execMs);
				});
				return;
			}
			const ack = params.maker_cancel_ack;
			const basePatch: Record<string, unknown> = {
				reason: params.reason,
				...(params.cancel_pending_fill_accounting === true
					? { cancel_pending_fill_accounting: true }
					: {}),
				...(ack
					? {
							maker_cancel_ack: {
								source: "venue_cancel_ack",
								billing_account_id: ack.billingAccountId,
								mode: ack.mode,
								order_id: ack.orderId,
								observed_at: ack.observedAt,
							},
						}
					: {}),
			};
			const validObservedAt =
				typeof confirmed.observed_at === "string" &&
				confirmed.observed_at.length > 0;
			const numericFilledExpr = sql`CASE
        WHEN (${polyCopyTradeFills.attributes}->'filled_size_usdc') IS NULL
          OR jsonb_typeof(${polyCopyTradeFills.attributes}->'filled_size_usdc') = 'null'
          THEN 0::numeric
        WHEN jsonb_typeof(${polyCopyTradeFills.attributes}->'filled_size_usdc') = 'number'
          THEN (${polyCopyTradeFills.attributes}->>'filled_size_usdc')::numeric
        WHEN jsonb_typeof(${polyCopyTradeFills.attributes}->'filled_size_usdc') = 'string'
          AND (${polyCopyTradeFills.attributes}->>'filled_size_usdc') ~ '^[0-9]+(\\.[0-9]+)?$'
          THEN (${polyCopyTradeFills.attributes}->>'filled_size_usdc')::numeric
        ELSE NULL
      END`;
			const coherentPaperExpr = validObservedAt
				? sql`(${polyCopyTradeFills.mode} = 'paper'
          AND ${polyCopyTradeFills.status} <> 'filled'
          AND ${polyCopyTradeFills.orderId} = ${confirmed.order_id}
          AND (${numericFilledExpr}) IS NOT NULL
          AND (${numericFilledExpr}) >= 0
          AND COALESCE(${polyCopyTradeFills.shares}, 0) >= 0
          AND (((${numericFilledExpr}) > 0) = (COALESCE(${polyCopyTradeFills.shares}, 0) > 0)))`
				: sql`false`;
			await onHotPool(async (db, marks) => {
				const updatedRows: Array<{
					mode: string;
					status: string;
					shares: string | null;
					rawFilled: unknown;
					finalSet: boolean;
					execMs: unknown;
				}> = await db
					.update(polyCopyTradeFills)
					.set({
						status: sql`CASE WHEN ${polyCopyTradeFills.status} = 'filled' THEN ${polyCopyTradeFills.status} ELSE 'canceled' END`,
						updatedAt: new Date(),
						attributes: sql`COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) || ${JSON.stringify(basePatch)}::jsonb || CASE
                WHEN ${coherentPaperExpr}
                  THEN jsonb_build_object(
                    'final_order_observation',
                    jsonb_build_object(
                      'source', 'venue_cancel',
                      'order_id', ${confirmed.order_id}::text,
                      'status', 'canceled',
                      'filled_size_usdc', (${numericFilledExpr}),
                      'observed_at', ${confirmed.observed_at}::text,
                      'fill_evidence', 'paper_order_receipt'
                    )
                  )
                ELSE '{}'::jsonb
              END`,
					})
					.where(
						and(
							eq(polyCopyTradeFills.clientOrderId, params.client_order_id),
							sql`(${polyCopyTradeFills.orderId} IS NULL OR ${polyCopyTradeFills.orderId} = ${confirmed.order_id})`,
						),
					)
					.returning({
						mode: polyCopyTradeFills.mode,
						status: polyCopyTradeFills.status,
						shares: polyCopyTradeFills.shares,
						rawFilled: sql<unknown>`${polyCopyTradeFills.attributes}->'filled_size_usdc'`,
						finalSet: sql<boolean>`(${polyCopyTradeFills.attributes}->'final_order_observation'->>'source') = 'venue_cancel'`,
						execMs: STATEMENT_EXEC_MS_SQL,
					});
				const updated = updatedRows[0];
				if (updated) {
					marks.exec(updated.execMs);
					if (
						updated.mode === "paper" &&
						updated.status === "canceled" &&
						!updated.finalSet
					) {
						log.warn(
							{
								event: EVENT_NAMES.ADAPTER_ORDER_LEDGER_SNAPSHOT_ERROR,
								client_order_id: params.client_order_id,
								order_id: confirmed.order_id,
								shares: Number(updated.shares ?? 0),
								filled_size_usdc: updated.rawFilled ?? null,
							},
							"markCanceled: paper cancel final observation skipped due to incoherent fill state",
						);
					}
					return;
				}
				const [existing] = await db
					.select({ orderId: polyCopyTradeFills.orderId })
					.from(polyCopyTradeFills)
					.where(eq(polyCopyTradeFills.clientOrderId, params.client_order_id))
					.limit(1);
				if (existing?.orderId && existing.orderId !== confirmed.order_id) {
					throw new Error("ledger_receipt_order_identity_mismatch");
				}
			});
		},

		async markPositionClosedByAsset(
			input: MarkPositionClosedByAssetInput,
		): Promise<number> {
			const rows = await deps.db
				.update(polyCopyTradeFills)
				.set({
					positionLifecycle: "closed",
					updatedAt: input.closed_at,
					attributes: sql`COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) || ${JSON.stringify(
						{
							closed_at: input.closed_at.toISOString(),
							close_order_id: input.close_order_id,
							close_client_order_id: input.close_client_order_id,
							close_reason: input.reason,
						},
					)}::jsonb`,
				})
				.where(
					and(
						eq(polyCopyTradeFills.billingAccountId, input.billing_account_id),
						sql`${polyCopyTradeFills.attributes}->>'token_id' = ${input.token_id}`,
						notPositionTerminal,
						hasPositionLifecycleOrExecution,
					),
				)
				.returning({ clientOrderId: polyCopyTradeFills.clientOrderId });
			return rows.length;
		},

		async markPositionLifecycleByAsset(
			input: MarkPositionLifecycleByAssetInput,
		): Promise<number> {
			const incomingLifecycleIsTerminal = [
				"closed",
				"redeemed",
				"loser",
				"dust",
				"abandoned",
			].includes(input.lifecycle);
			const terminalCorrectionGuard =
				input.terminal_correction === "redeem_reorg" &&
				input.lifecycle === "redeem_pending"
					? sql`(${notPositionTerminal} OR ${polyCopyTradeFills.positionLifecycle} = 'redeemed')`
					: notPositionTerminal;
			const rows = await deps.db
				.update(polyCopyTradeFills)
				.set({
					positionLifecycle: input.lifecycle,
					updatedAt: input.updated_at,
				})
				.where(
					and(
						eq(polyCopyTradeFills.billingAccountId, input.billing_account_id),
						sql`${polyCopyTradeFills.attributes}->>'token_id' = ${input.token_id}`,
						incomingLifecycleIsTerminal ? undefined : terminalCorrectionGuard,
						hasPositionLifecycleOrExecution,
					),
				)
				.returning({ clientOrderId: polyCopyTradeFills.clientOrderId });
			return rows.length;
		},

		async markPositionLifecycleByConditionId(
			input: MarkPositionLifecycleByConditionIdInput,
		): Promise<number> {
			const normalizedMarketId = `prediction-market:polymarket:${input.condition_id}`;
			const incomingLifecycleIsTerminal = [
				"closed",
				"redeemed",
				"loser",
				"dust",
				"abandoned",
			].includes(input.lifecycle);
			const rows = await deps.db
				.update(polyCopyTradeFills)
				.set({
					positionLifecycle: input.lifecycle,
					updatedAt: input.updated_at,
				})
				.where(
					and(
						eq(polyCopyTradeFills.billingAccountId, input.billing_account_id),
						or(
							sql`${polyCopyTradeFills.attributes}->>'condition_id' = ${input.condition_id}`,
							eq(polyCopyTradeFills.marketId, input.condition_id),
							eq(polyCopyTradeFills.marketId, normalizedMarketId),
						),
						incomingLifecycleIsTerminal ? undefined : notPositionTerminal,
						hasPositionLifecycleOrExecution,
					),
				)
				.returning({ clientOrderId: polyCopyTradeFills.clientOrderId });
			return rows.length;
		},

		hasOpenForMarket(args: {
			billing_account_id: string;
			target_id: string;
			market_id: string;
			token_id: string;
		}): Promise<boolean> {
			return hasOpenForMarketImpl(deps.db, args);
		},

		findOpenForMarket(args: {
			billing_account_id: string;
			target_id: string;
			market_id: string;
			token_id: string;
		}): Promise<OpenOrderRow[]> {
			assertCanonicalTokenId(args.token_id);
			return findOpenForMarketImpl(deps.db, args);
		},

		async findStaleOpen(args: {
			max_age_minutes: number;
		}): Promise<OpenOrderRow[]> {
			const rows = await deps.db
				.select({
					clientOrderId: polyCopyTradeFills.clientOrderId,
					orderId: polyCopyTradeFills.orderId,
					status: polyCopyTradeFills.status,
					billingAccountId: polyCopyTradeFills.billingAccountId,
					targetId: polyCopyTradeFills.targetId,
					marketId: polyCopyTradeFills.marketId,
					createdAt: polyCopyTradeFills.createdAt,
					mode: polyCopyTradeFills.mode,
					tokenId: sql<
						string | null
					>`${polyCopyTradeFills.attributes}->>'token_id'`,
					limitPrice: sql<
						string | null
					>`${polyCopyTradeFills.attributes}->>'limit_price'`,
				})
				.from(polyCopyTradeFills)
				.where(
					and(
						inArray(polyCopyTradeFills.status, ["pending", "open", "partial"]),
						// task.1791071063, task.1791071339: late-settle and rewards-maker bids rest across
						// hours; each runtime owns its own cancel and orphan recovery, not the 2-minute TTL.
						// task.1791071063, task.1791071339, story.5073, story.5077, story.5078: late-settle, rewards-maker, metar-lock, weather-parity, and macro-parity manage their own hold/orphan sweeps.
						sql`(${polyCopyTradeFills.algorithmId} IS NULL OR ${polyCopyTradeFills.algorithmId} NOT IN ('poly.late-settle', 'poly.rewards-maker', 'poly.metar-lock', 'poly.weather-parity', 'poly.macro-parity'))`,
						unresolvedOrder,
						lt(
							polyCopyTradeFills.createdAt,
							sql`now() - make_interval(mins => ${args.max_age_minutes})`,
						),
						// task.1791071054 — a quote session cancels its own orders; only an
						// open row older than the grace means its session is gone.
						// task.1791071363 — converged `position_branch = 'rewards_maker'` rows
						// get a bounded 24h ceiling AND regex-guarded ISO `end_date + 1h` expiry grace.
						sql`(${polyCopyTradeFills.algorithmId} IS DISTINCT FROM ${SELF_MANAGED_QUOTE_ALGORITHM_ID}
              OR (
                COALESCE(${polyCopyTradeFills.attributes}->>'position_branch', '') <> 'rewards_maker'
                AND ${polyCopyTradeFills.createdAt} < now() - make_interval(mins => ${SELF_MANAGED_SWEEP_AFTER_MINUTES})
              )
              OR (
                ${polyCopyTradeFills.attributes}->>'position_branch' = 'rewards_maker'
                AND (
                  ${polyCopyTradeFills.createdAt} < now() - make_interval(mins => ${SELF_MANAGED_REWARDS_SWEEP_AFTER_MINUTES})
                  OR CASE
                    WHEN (${polyCopyTradeFills.attributes}->>'end_date') ~ ${ISO_TIMESTAMPTZ_SQL_RE}
                      THEN ((${polyCopyTradeFills.attributes}->>'end_date')::timestamptz + interval '1 hour') < now()
                    ELSE false
                  END
                )
              ))`,
					),
				);
			return rows.map((r) => ({
				client_order_id: r.clientOrderId,
				order_id: r.orderId,
				status: r.status as LedgerRow["status"],
				billing_account_id: r.billingAccountId,
				target_id: r.targetId,
				market_id: r.marketId,
				token_id: r.tokenId,
				created_at: r.createdAt,
				mode: r.mode as LedgerRow["mode"],
				limit_price: parseLimitPrice(r.limitPrice),
			}));
		},

		async syncHealthSummary(): Promise<SyncHealthSummary> {
			// Single round-trip: three filtered aggregates in one SELECT.
			// oldest_ms — age of least-recently-synced row that HAS synced_at.
			//   Only rows with non-null synced_at qualify; never-synced rows are
			//   counted separately in never_synced.
			// stale_60s — rows whose synced_at is older than 60 seconds.
			// never_synced — rows with NULL synced_at.
			const rows = await deps.db.execute(
				sql<{
					oldest_ms: string | null;
					stale_60s: string;
					never_synced: string;
				}>`
          SELECT
            CAST(
              EXTRACT(EPOCH FROM (now() - MIN(${polyCopyTradeFills.syncedAt})))
              * 1000
              AS bigint
            ) AS oldest_ms,
            COUNT(*) FILTER (
              WHERE ${polyCopyTradeFills.syncedAt} IS NOT NULL
                AND ${polyCopyTradeFills.syncedAt} < now() - interval '60 seconds'
            ) AS stale_60s,
            COUNT(*) FILTER (
              WHERE ${polyCopyTradeFills.syncedAt} IS NULL
            ) AS never_synced
          FROM ${polyCopyTradeFills}
        `,
			);

			// postgres-js Drizzle returns the rows as an array-like `RowList`
			// directly (no `.rows` wrapper). The pre-bug.5022 NodePgDatabase
			// cast made TypeScript think this was a node-postgres `QueryResult`
			// with a `.rows` field — but the underlying client was always
			// postgres-js, so `rows.rows[0]` quietly evaluated to `undefined`
			// at runtime and this method's `oldest_synced_row_age_ms` always
			// returned `null`. Now indexing the array directly.
			const row = (
				rows as unknown as Array<{
					oldest_ms: string | null;
					stale_60s: string;
					never_synced: string;
				}>
			)[0];

			return {
				oldest_synced_row_age_ms:
					row?.oldest_ms != null ? Number(row.oldest_ms) : null,
				rows_stale_over_60s: Number(row?.stale_60s ?? 0),
				rows_never_synced: Number(row?.never_synced ?? 0),
			};
		},

		async listLiveFillsMissingFeeProvenance(
			opts: ListLiveFillsMissingFeeProvenanceInput = {},
		): Promise<ListLiveFillsMissingFeeProvenanceResult> {
			const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 100)));
			const maxAccounts = Math.max(
				1,
				Math.min(50, Math.floor(opts.maxAccounts ?? 10)),
			);
			const nowIso = (opts.now ?? new Date()).toISOString();
			const excludeIds = [
				...new Set(
					(opts.excludeAccountIds ?? []).filter((id) => id.trim().length > 0),
				),
			];
			const baseWhere = and(
				missingLiveFillFeeProvenance,
				feeProvenanceRetryReadySql(nowIso),
				...(excludeIds.length > 0
					? [
							sql`${polyCopyTradeFills.billingAccountId} NOT IN (${sql.join(
								excludeIds.map((id) => sql`${id}`),
								sql`, `,
							)})`,
						]
					: []),
			);

			return runMakerReadTx({ op: "fee_provenance_scan" }, async (tx) => {
				const afterCursor = opts.afterBillingAccountId?.trim() || null;
				const seenAccounts: string[] = [];
				if (afterCursor) {
					const tailAccounts = await tx
						.selectDistinct({
							billingAccountId: polyCopyTradeFills.billingAccountId,
						})
						.from(polyCopyTradeFills)
						.where(
							and(
								baseWhere,
								sql`${polyCopyTradeFills.billingAccountId} > ${afterCursor}`,
							),
						)
						.orderBy(polyCopyTradeFills.billingAccountId)
						.limit(maxAccounts);
					for (const accountRow of tailAccounts) {
						seenAccounts.push(accountRow.billingAccountId);
					}
				}
				if (seenAccounts.length < maxAccounts) {
					const wrapAccounts = await tx
						.selectDistinct({
							billingAccountId: polyCopyTradeFills.billingAccountId,
						})
						.from(polyCopyTradeFills)
						.where(
							afterCursor
								? and(
										baseWhere,
										sql`${polyCopyTradeFills.billingAccountId} <= ${afterCursor}`,
									)
								: baseWhere,
						)
						.orderBy(polyCopyTradeFills.billingAccountId)
						.limit(maxAccounts - seenAccounts.length);
					for (const accountRow of wrapAccounts) {
						if (!seenAccounts.includes(accountRow.billingAccountId)) {
							seenAccounts.push(accountRow.billingAccountId);
						}
					}
				}
				if (seenAccounts.length === 0) {
					return { rows: [], nextAccountCursor: null };
				}

				const perAccountCap = Math.max(
					10,
					Math.ceil(limit / seenAccounts.length),
				);
				const rows: LiveFillMissingFeeProvenanceRow[] = [];
				for (const accountId of seenAccounts) {
					if (rows.length >= limit) break;
					const accountLimit = Math.min(perAccountCap, limit - rows.length);
					const accountRows = await tx
						.select({
							billingAccountId: polyCopyTradeFills.billingAccountId,
							targetId: polyCopyTradeFills.targetId,
							fillId: polyCopyTradeFills.fillId,
							clientOrderId: polyCopyTradeFills.clientOrderId,
							orderId: polyCopyTradeFills.orderId,
							marketId: polyCopyTradeFills.marketId,
							shares: polyCopyTradeFills.shares,
							price: polyCopyTradeFills.price,
							feesUsdc: polyCopyTradeFills.feesUsdc,
							observedAt: polyCopyTradeFills.observedAt,
							createdAt: polyCopyTradeFills.createdAt,
							attributes: polyCopyTradeFills.attributes,
						})
						.from(polyCopyTradeFills)
						.where(
							and(
								eq(polyCopyTradeFills.billingAccountId, accountId),
								missingLiveFillFeeProvenance,
								feeProvenanceRetryReadySql(nowIso),
							),
						)
						.orderBy(
							desc(polyCopyTradeFills.observedAt),
							desc(polyCopyTradeFills.clientOrderId),
						)
						.limit(accountLimit);

					for (const r of accountRows) {
						if (!r.orderId || r.shares === null) continue;
						const parsedShares = Number(r.shares);
						if (!Number.isFinite(parsedShares) || parsedShares <= 0) continue;
						const attrs =
							r.attributes && typeof r.attributes === "object"
								? (r.attributes as Record<string, unknown>)
								: null;
						const attempts =
							typeof attrs?.fee_provenance_attempts === "number" &&
							Number.isFinite(attrs.fee_provenance_attempts)
								? Math.max(0, Math.floor(attrs.fee_provenance_attempts))
								: 0;
						const transientFailures =
							typeof attrs?.fee_provenance_transient_failures === "number" &&
							Number.isFinite(attrs.fee_provenance_transient_failures)
								? Math.max(
										0,
										Math.floor(attrs.fee_provenance_transient_failures),
									)
								: 0;
						rows.push({
							billing_account_id: r.billingAccountId,
							target_id: r.targetId,
							fill_id: r.fillId,
							client_order_id: r.clientOrderId,
							order_id: r.orderId,
							market_id: r.marketId,
							shares: parsedShares,
							price: r.price !== null ? Number(r.price) : null,
							fees_usdc: r.feesUsdc !== null ? Number(r.feesUsdc) : null,
							observed_at: r.observedAt,
							created_at: r.createdAt,
							attributes: attrs,
							attempts,
							transient_failures: transientFailures,
						});
					}
				}

				return {
					rows,
					nextAccountCursor: seenAccounts[seenAccounts.length - 1] ?? null,
				};
			});
		},

		async recordLiveFillFeeProvenance(
			input: RecordLiveFillFeeProvenanceInput,
		): Promise<RecordLiveFillFeeProvenanceOutcome> {
			return timeDbOnPool("service", (marks) =>
				deps.db.transaction(async (tx: AnyDb) => {
					marks.held();
					await tx.execute(sql`SET LOCAL lock_timeout = '1000ms'`);
					await tx.execute(sql`SET LOCAL statement_timeout = '2000ms'`);
					const locked = await tx.execute(sql`
						SELECT billing_account_id, client_order_id, order_id, mode, shares, fees_usdc, attributes
						FROM ${polyCopyTradeFills}
						WHERE ${polyCopyTradeFills.billingAccountId} = ${input.billingAccountId}
							AND ${polyCopyTradeFills.clientOrderId} = ${input.clientOrderId}
						FOR UPDATE SKIP LOCKED
					`);
					const row = (
						locked as unknown as Array<{
							billing_account_id: string;
							client_order_id: string;
							order_id: string | null;
							mode: string;
							shares: string | null;
							fees_usdc: string | null;
							attributes: Record<string, unknown> | null;
						}>
					)[0];
					if (!row) return "skipped_ineligible";
					if (row.mode !== "live" || row.order_id !== input.orderId) {
						return "skipped_ineligible";
					}
					const attrs =
						row.attributes && typeof row.attributes === "object"
							? row.attributes
							: {};
					if (String(attrs.fee_provenance_exhausted ?? "") === "true") {
						return "skipped_ineligible";
					}
					const savedFeeNum =
						row.fees_usdc !== null && row.fees_usdc !== undefined
							? Number(row.fees_usdc)
							: Number.NaN;
					if (Number.isFinite(savedFeeNum) && savedFeeNum > 0) {
						return "already_proven";
					}
					if (row.shares === null || row.shares === undefined) {
						return "skipped_ineligible";
					}
					const rowSharesNum = Number(row.shares);
					if (!Number.isFinite(rowSharesNum) || rowSharesNum <= 0) {
						return "skipped_ineligible";
					}
					if (
						!Number.isFinite(input.realizedShares) ||
						input.realizedShares <= 0
					) {
						return "skipped_mismatch";
					}
					let rowQty: bigint;
					let realizedQty: bigint;
					try {
						rowQty = persistedLedgerShares(row.shares);
						realizedQty = persistedLedgerShares(input.realizedShares);
					} catch {
						return "skipped_mismatch";
					}
					if (rowQty <= 0n || rowQty !== realizedQty) {
						return "skipped_mismatch";
					}

					const currentRole = extractVenueFillRole(attrs);
					const nextRole = mergeVenueFillRole(
						currentRole,
						attrs.fee_provenance_source,
						input.venueFillRole,
					);
					if (
						String(attrs.post_only ?? "") === "true" &&
						nextRole === "maker"
					) {
						return "already_proven";
					}
					const alreadySame =
						attrs.fee_provenance_source === "clob_associated_trades" &&
						currentRole === nextRole &&
						(nextRole !== "maker" ||
							(row.fees_usdc !== null && Number(row.fees_usdc) === 0));
					if (alreadySame) {
						return "already_proven";
					}

					const provenancePatch = {
						venue_fill_role: nextRole,
						fee_provenance_source: "clob_associated_trades",
						fee_provenance_verified_at: input.verifiedAt.toISOString(),
						fee_provenance_trade_ids: [...input.tradeIds],
					};
					const feeUpdate: { feesUsdc?: string | null } = {};
					if (nextRole === "maker") {
						feeUpdate.feesUsdc = "0";
					} else if (row.fees_usdc !== null) {
						feeUpdate.feesUsdc = null;
					}

					await tx
						.update(polyCopyTradeFills)
						.set({
							...feeUpdate,
							updatedAt: new Date(),
							attributes: sql`(COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) - 'fee_provenance_next_retry_at' - 'fee_provenance_last_error' - 'fee_provenance_attempts' - 'fee_provenance_transient_failures') || ${JSON.stringify(provenancePatch)}::jsonb`,
						})
						.where(
							and(
								eq(polyCopyTradeFills.billingAccountId, input.billingAccountId),
								eq(polyCopyTradeFills.clientOrderId, input.clientOrderId),
							),
						);

					return nextRole === "maker" ? "stamped_maker" : "stamped_non_maker";
				}),
			);
		},

		async recordLiveFillFeeProvenanceRetry(
			input: RecordLiveFillFeeProvenanceRetryInput,
		): Promise<RecordLiveFillFeeProvenanceRetryResult> {
			return timeDbOnPool("service", (marks) =>
				deps.db.transaction(async (tx: AnyDb) => {
					marks.held();
					await tx.execute(sql`SET LOCAL lock_timeout = '1000ms'`);
					await tx.execute(sql`SET LOCAL statement_timeout = '2000ms'`);
					const locked = await tx.execute(sql`
						SELECT billing_account_id, client_order_id, order_id, mode, shares, fees_usdc, attributes
						FROM ${polyCopyTradeFills}
						WHERE ${polyCopyTradeFills.billingAccountId} = ${input.billingAccountId}
							AND ${polyCopyTradeFills.clientOrderId} = ${input.clientOrderId}
						FOR UPDATE SKIP LOCKED
					`);
					const row = (
						locked as unknown as Array<{
							billing_account_id: string;
							client_order_id: string;
							order_id: string | null;
							mode: string;
							shares: string | null;
							fees_usdc: string | null;
							attributes: Record<string, unknown> | null;
						}>
					)[0];
					if (!row) {
						return {
							applied: false,
							exhausted: false,
							attempts: 0,
							transientFailures: 0,
						};
					}
					const attrs =
						row.attributes && typeof row.attributes === "object"
							? row.attributes
							: {};
					const prevAttempts =
						typeof attrs.fee_provenance_attempts === "number" &&
						Number.isFinite(attrs.fee_provenance_attempts)
							? Math.max(0, Math.floor(attrs.fee_provenance_attempts))
							: 0;
					const prevTransient =
						typeof attrs.fee_provenance_transient_failures === "number" &&
						Number.isFinite(attrs.fee_provenance_transient_failures)
							? Math.max(0, Math.floor(attrs.fee_provenance_transient_failures))
							: 0;
					const rowSharesNum = row.shares !== null ? Number(row.shares) : 0;
					const savedFeeNum =
						row.fees_usdc !== null ? Number(row.fees_usdc) : 0;
					const currentRole = extractVenueFillRole(attrs);
					const alreadyProven =
						String(attrs.post_only ?? "") === "true" ||
						(Number.isFinite(savedFeeNum) && savedFeeNum > 0) ||
						(attrs.fee_provenance_source === "clob_associated_trades" &&
							currentRole !== undefined);
					if (
						row.mode !== "live" ||
						row.order_id !== input.orderId ||
						!Number.isFinite(rowSharesNum) ||
						rowSharesNum <= 0 ||
						String(attrs.fee_provenance_exhausted ?? "") === "true" ||
						alreadyProven
					) {
						return {
							applied: false,
							exhausted: false,
							attempts: prevAttempts,
							transientFailures: prevTransient,
						};
					}

					const reason = input.reason.slice(0, 200);
					let attempts = prevAttempts;
					let transientFailures = prevTransient;
					let exhausted = false;
					let patch: Record<string, unknown>;
					if (input.permanentBudget) {
						attempts = prevAttempts + 1;
						const maxAttempts = Math.max(1, input.maxPermanentAttempts ?? 8);
						exhausted = attempts >= maxAttempts;
						patch = {
							fee_provenance_attempts: attempts,
							fee_provenance_last_error: reason,
							...(exhausted
								? { fee_provenance_exhausted: true }
								: {
										fee_provenance_next_retry_at:
											input.nextRetryAt.toISOString(),
									}),
						};
					} else {
						transientFailures = prevTransient + 1;
						patch = {
							fee_provenance_transient_failures: transientFailures,
							fee_provenance_next_retry_at: input.nextRetryAt.toISOString(),
							fee_provenance_last_error: reason,
						};
					}

					await tx
						.update(polyCopyTradeFills)
						.set({
							updatedAt: new Date(),
							attributes: exhausted
								? sql`(COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) - 'fee_provenance_next_retry_at') || ${JSON.stringify(patch)}::jsonb`
								: sql`COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`,
						})
						.where(
							and(
								eq(polyCopyTradeFills.billingAccountId, input.billingAccountId),
								eq(polyCopyTradeFills.clientOrderId, input.clientOrderId),
							),
						);

					return {
						applied: true,
						exhausted,
						attempts,
						transientFailures,
					};
				}),
			);
		},
	};

	return root;
}

/**
 * Explicit projection for `LedgerRow`-producing reads (dashboard floor
 * fix): exactly the columns `mapLedgerRow` consumes. Excluded on purpose:
 * `createdByUserId`, `marketId`, `price`, `feesUsdc` — no
 * `LedgerRow` consumer reads them (market/condition ids come from
 * `attributes`). `attributes` itself is selected whole: it is a curated,
 * bounded set of scalar display fields (`insertPending` writes ~17 short
 * keys; `markError` caps `error` at 512 chars) that the read mappers
 * (`toWalletExecutionPosition`, `summarizeLedgerOrders`, the orders route)
 * consume nearly in full via the generic `readLedger*` helpers — there is
 * no raw-debug blob inside it to strip, so per-path jsonb fragments would
 * add brittleness for no byte savings.
 */
const LEDGER_ROW_COLUMNS = {
	shares: polyCopyTradeFills.shares,
	targetId: polyCopyTradeFills.targetId,
	fillId: polyCopyTradeFills.fillId,
	observedAt: polyCopyTradeFills.observedAt,
	clientOrderId: polyCopyTradeFills.clientOrderId,
	orderId: polyCopyTradeFills.orderId,
	status: polyCopyTradeFills.status,
	positionLifecycle: polyCopyTradeFills.positionLifecycle,
	attributes: polyCopyTradeFills.attributes,
	syncedAt: polyCopyTradeFills.syncedAt,
	createdAt: polyCopyTradeFills.createdAt,
	updatedAt: polyCopyTradeFills.updatedAt,
	billingAccountId: polyCopyTradeFills.billingAccountId,
	mode: polyCopyTradeFills.mode,
	algorithmId: polyCopyTradeFills.algorithmId,
	algorithmVersionId: polyCopyTradeFills.algorithmVersionId,
	configHash: polyCopyTradeFills.configHash,
	inputSnapshotId: polyCopyTradeFills.inputSnapshotId,
	assignmentId: polyCopyTradeFills.assignmentId,
	correlationId: polyCopyTradeFills.correlationId,
};

/**
 * Narrowed row shape for `mapLedgerRow` — a full `$inferSelect` row is
 * assignable, so callers using `.select()` keep working. Exported for the
 * projection-equivalence unit test only.
 * @internal
 */
export type LedgerSelectedRow = Pick<
	typeof polyCopyTradeFills.$inferSelect,
	keyof typeof LEDGER_ROW_COLUMNS
>;

export function mapLedgerRow(r: LedgerSelectedRow): LedgerRow {
	const persistedAttributes =
		(r.attributes as Record<string, unknown> | null) ?? null;
	const attributes = r.algorithmId
		? {
				...(persistedAttributes ?? {}),
				algorithm_id: r.algorithmId,
				algorithm_version_id: r.algorithmVersionId,
				config_hash: r.configHash,
				input_snapshot_id: r.inputSnapshotId,
				assignment_id: r.assignmentId,
				correlation_id: r.correlationId,
			}
		: persistedAttributes;
	return {
		target_id: r.targetId,
		fill_id: r.fillId,
		observed_at: r.observedAt,
		client_order_id: r.clientOrderId,
		order_id: r.orderId,
		...(r.shares !== null ? { executed_shares: Number(r.shares) } : {}),
		// Schema CHECK enforces the set; cast is safe at the type boundary.
		status: r.status as LedgerRow["status"],
		position_lifecycle:
			(r.positionLifecycle as LedgerPositionLifecycle | null) ?? null,
		attributes,
		synced_at: r.syncedAt,
		created_at: r.createdAt,
		updated_at: r.updatedAt,
		billing_account_id: r.billingAccountId,
		// Schema CHECK enforces ('live','paper'); cast is safe at the type boundary.
		mode: r.mode as LedgerRow["mode"],
	};
}

/**
 * Receipt `status` → ledger `status`. `OrderReceipt.status` is a narrower,
 * polymarket-shaped enum; map to the ledger's canonical set.
 */
function mapReceiptStatus(
	receiptStatus: import("@cogni/poly-market-provider").OrderReceipt["status"],
): LedgerRow["status"] {
	switch (receiptStatus) {
		case "filled":
			return "filled";
		case "partial":
			return "partial";
		case "canceled":
			return "canceled";
		case "open":
			return "open";
		default:
			// `unknown` / future additions fall through to `open` — CLOB accepted
			// it; surface it as live in the ledger until further state arrives.
			return "open";
	}
}

function lifecycleFromOrderUpdate(
	status: LedgerRow["status"],
	filledSizeUsdc: number | undefined,
): LedgerPositionLifecycle | null {
	if (status === "filled" || status === "partial") return "open";
	if (filledSizeUsdc !== undefined && filledSizeUsdc > 0) return "open";
	return null;
}

function preserveTerminalLifecycle(next: LedgerPositionLifecycle) {
	return sql`CASE
    WHEN ${polyCopyTradeFills.positionLifecycle} IN ('closed','redeemed','loser','dust','abandoned')
      THEN ${polyCopyTradeFills.positionLifecycle}
    ELSE ${next}
  END`;
}

/**
 * bug.5162 — Extract validated venue execution role from receipt or ledger attributes.
 */
export function extractVenueFillRole(
	attributes: Record<string, unknown> | null | undefined,
): VenueFillRole | undefined {
	if (!attributes || typeof attributes !== "object") return undefined;
	const raw =
		attributes.venueFillRole !== undefined
			? attributes.venueFillRole
			: attributes.venue_fill_role;
	return raw === "maker" || raw === "taker" || raw === "mixed"
		? raw
		: undefined;
}

/**
 * task.1791071157 — per-trade fills a receipt carries (`attributes.realizedTrades`),
 * shaped as the `trades` field of `UpdateStatusInput`. Empty object when the
 * receipt has none (the ledger then skips the own-trades step).
 */
export function ownTradesInput(
	attributes: Record<string, unknown> | null | undefined,
): { trades: readonly OwnOrderTrade[] } | Record<string, never> {
	const raw = attributes?.realizedTrades;
	return Array.isArray(raw) ? { trades: raw as OwnOrderTrade[] } : {};
}

/**
 * bug.5162 — Monotonic merge of CLOB trade execution roles (`{maker, taker} -> mixed`).
 * Never downgrades `taker` or `mixed` back to `maker`.
 */
export function mergeVenueFillRole(
	currentRole: VenueFillRole | undefined,
	currentSource: unknown,
	incomingRole: VenueFillRole,
): VenueFillRole {
	if (currentSource !== "clob_associated_trades" || !currentRole) {
		return incomingRole;
	}
	if (currentRole === incomingRole) return currentRole;
	return "mixed";
}
