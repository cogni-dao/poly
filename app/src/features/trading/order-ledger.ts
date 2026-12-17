// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/trading/order-ledger`
 * Purpose: Drizzle-backed `OrderLedger` adapter. Reads + writes `poly_copy_trade_fills` + `poly_copy_trade_decisions`. Every placement path (agent tool, mirror-coordinator, future WS ingester) reads + writes through this adapter. The canonical per-tenant entry point is `OrderLedger.forTenant(ctx)` (bug.5022) — returns a `TenantOrderLedger` whose every method runs inside `withTenantScope(appDb, ctx.created_by_user_id, ...)` so Postgres RLS on `poly_copy_trade_{fills,decisions}` becomes the runtime backstop. Legacy root methods that still take explicit tenant args (e.g. the deprecated `snapshotState(target_id, billing_account_id)`) carry the same defensive `eq(billingAccountId, ...)` filter inside the query, fixing the pre-bug.5022 cross-tenant leak.
 * Scope: Drizzle queries only. Does not build a DB client (caller injects); does not import from `adapters/server/*` (layer boundary); does not know about copy-trade or wallet-watch (TRADING_IS_GENERIC).
 * Invariants:
 *   - TRADING_IS_GENERIC — no imports from `features/algorithms/` or `features/wallet-watch/`.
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
import { toUserId, userActor } from "@cogni/ids";
import {
	polyAlgorithmInputSnapshots,
	polyCopyTradeDecisions,
	polyCopyTradeFills,
} from "@cogni/poly-db-schema/copy-trade";
import type { OrderIntent } from "@cogni/poly-market-provider";
import {
	and,
	count,
	desc,
	eq,
	gte,
	inArray,
	lt,
	or,
	sql,
	sum,
} from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Logger } from "pino";
import { parseUnits } from "viem";
import { isFixedQualificationReservation } from "@/features/deploy-qualification/service";
import {
	acceptedReservation,
	activeRestingPosition,
	feeProvenanceRetryReadySql,
	finalCancellationCost,
	finalCancellationProven,
	intendedReservation,
	missingLiveFillFeeProvenance,
	nonExecutionProven,
	notPositionTerminal,
	pendingCutoffSql,
	pendingFillAccounting,
	restingOrder,
	unidentifiedLiveOrder,
	unresolvedOrder,
} from "@/shared/db/order-ledger-predicates";
import { EVENT_NAMES } from "@/shared/observability/events";
import {
	diagnosticTokenId,
	summarizeOrderTokens,
} from "@/shared/util/order-token-diagnostics";
import {
	assertCanonicalTokenId,
	isCanonicalTokenId,
} from "@/shared/util/token-identity";
import { algorithmExposureSinceImpl } from "./algorithm-exposure";
import {
	FILL_ACCOUNTING_QUANTITY_TOLERANCE,
	isPendingResting,
	mergeFillAccountingPending,
	parseFillAccountingPending,
	sameFillAccountingPending,
} from "./fill-accounting-pending";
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
	type AlgorithmExposureRow,
	AlreadyRestingError,
	type DecisionBatchRow,
	type FillAccountingPending,
	type InsertPendingInput,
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
	type MakerExposureSnapshot,
	type MarketExposureOrderContribution,
	type MarketExposureRecoveryOptions,
	type MarketExposureRow,
	type MarkPositionClosedByAssetInput,
	type MarkPositionLifecycleByAssetInput,
	type MarkPositionLifecycleByConditionIdInput,
	type NonExecutionProof,
	type OpenOrderRow,
	type OrderLedger,
	type OrderLedgerAlgorithmInputSnapshot,
	PendingCancelLivenessConflictError,
	PositionCapReachedError,
	type PositionIntentAggregate,
	type QuotePendingInput,
	type RecordDecisionInput,
	type RecordLiveFillFeeProvenanceInput,
	type RecordLiveFillFeeProvenanceOutcome,
	type RecordLiveFillFeeProvenanceRetryInput,
	type RecordLiveFillFeeProvenanceRetryResult,
	SELF_MANAGED_QUOTE_ALGORITHM_ID,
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
// A live submission can have reached the venue even if its ID was never saved.
const makerRecoveryRow = sql`(${pendingFillAccounting} OR ${unidentifiedLiveOrder} OR (${pendingCutoffSql} AND ${unresolvedOrder}))`;
const reservedIntentUsdc = sql<string>`CASE
  WHEN ${nonExecutionProven} THEN 0
  WHEN ${unresolvedOrder} THEN GREATEST(${intendedReservation}, ${acceptedReservation})
  WHEN NOT (${notPositionTerminal}) THEN 0
  WHEN ${polyCopyTradeFills.status} = 'canceled' AND ${finalCancellationProven}
    THEN GREATEST(${acceptedReservation}, ${finalCancellationCost})
  WHEN ${polyCopyTradeFills.status} = 'filled' AND ${acceptedReservation} > 0 THEN ${acceptedReservation}
  ELSE GREATEST(${intendedReservation}, ${acceptedReservation})
END`;
const reconcileAttemptAt = sql`GREATEST(${polyCopyTradeFills.updatedAt}, COALESCE(${polyCopyTradeFills.syncedAt}, ${polyCopyTradeFills.createdAt}))`;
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

export function createOrderLedger(deps: OrderLedgerDeps): OrderLedger {
	if (!deps.readDb) {
		throw new Error("order_ledger_read_db_required");
	}
	if (!deps.hotDb) {
		throw new Error("order_ledger_hot_db_required");
	}
	const log = deps.logger.child({ component: "order-ledger" });
	// bug.5129 / story.5041 — per-order placement/cancel writes go directly to
	// `deps.hotDb` (trading pool) and maker reads go directly to `deps.readDb`
	// (service_read pool) with zero fallback to `deps.db`.
	// task.1791071087 (LEDGER_TIMING): each call records its pool's wait and exec
	// time into the caller's open ledger-op record (`ledger-timing.ts`).
	const onHotPool = async <T>(
		write: (db: AnyDb, marks: DbTimingMarks) => Promise<T>,
	): Promise<T> => timeDbOnPool("trading", (marks) => write(deps.hotDb, marks));

	const onReadPool = <T>(
		fn: (
			db: PostgresJsDatabase<Record<string, unknown>>,
			marks: DbTimingMarks,
		) => Promise<T>,
	): Promise<T> =>
		timeDbOnPool("service_read", (marks) => fn(deps.readDb, marks));

	const runMakerReadTx = <T>(
		fn: (tx: PostgresJsDatabase<Record<string, unknown>>) => Promise<T>,
	): Promise<T> =>
		onReadPool((db, marks) =>
			db.transaction(async (tx) => {
				marks.held();
				await tx.execute(sql`SET LOCAL statement_timeout = '2500ms'`);
				return fn(tx);
			}),
		);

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
			marketExposure: (market_id) =>
				scoped(async (tx) =>
					marketExposureImpl(tx, ctx.billing_account_id, market_id),
				),
			marketExposureSnapshot: (market_id, options) =>
				scoped(async (tx) =>
					marketExposureImpl(tx, ctx.billing_account_id, market_id, options),
				).catch(() => ({
					billingAccountId: ctx.billing_account_id,
					mode: options.mode,
					conditionId: market_id.replace(/^prediction-market:polymarket:/, ""),
					status: "unavailable" as const,
					reason: "read_failure" as const,
				})),
			algorithmExposureSince: (args) =>
				scoped(async (tx) =>
					algorithmExposureSinceImpl(tx, ctx.billing_account_id, args),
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
			// FORTENANT_RUNS_UNDER_RLS amendment: the quote family only.
			if (
				row.input_snapshot &&
				row.input_snapshot.algorithm_id !== SELF_MANAGED_QUOTE_ALGORITHM_ID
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
			if (lineage?.algorithm_id !== SELF_MANAGED_QUOTE_ALGORITHM_ID) {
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
					err: err instanceof Error ? err.message : String(err),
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
					err: err instanceof Error ? err.message : String(err),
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
					err: err instanceof Error ? err.message : String(err),
				},
				"order-ledger hasOpenForMarket failed; returning true (skip placement)",
			);
			return true;
		}
	}

	/** A single SQL snapshot supplies aggregates, exact contributions and durable recovery. */
	async function marketExposureImpl(
		db: AnyDb,
		billingAccountId: string,
		marketId: string,
	): Promise<MarketExposureRow[]>;
	async function marketExposureImpl(
		db: AnyDb,
		billingAccountId: string,
		marketId: string,
		options: MarketExposureRecoveryOptions,
	): Promise<MakerExposureSnapshot>;
	async function marketExposureImpl(
		db: AnyDb,
		billingAccountId: string,
		marketId: string,
		options?: MarketExposureRecoveryOptions,
	): Promise<MarketExposureRow[] | MakerExposureSnapshot> {
		const identity = {
			billingAccountId,
			mode: options?.mode ?? ("live" as LedgerMode),
			conditionId: marketId.replace(/^prediction-market:polymarket:/, ""),
		};
		const unavailable = (
			reason: Extract<
				MakerExposureSnapshot,
				{ status: "unavailable" }
			>["reason"],
		): MakerExposureSnapshot => ({
			...identity,
			status: "unavailable",
			reason,
		});
		const requested = [...new Set(options?.orderIds ?? [])];
		if (requested.length > 256) return unavailable("overflow");
		if (
			options &&
			(!billingAccountId ||
				!identity.conditionId ||
				requested.some((id) => !id))
		)
			return unavailable("missing_identity");
		const accountedCost = sql`CASE WHEN ${polyCopyTradeFills.attributes}->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$' THEN (${polyCopyTradeFills.attributes}->>'filled_size_usdc')::numeric ELSE COALESCE(${polyCopyTradeFills.price} * ${polyCopyTradeFills.shares},0) END`;
		const recordedSource = sql`CASE WHEN ${polyCopyTradeFills.attributes}->>'realized_fill_source' IN ('clob_associated_trades','paper_order_receipt') THEN ${polyCopyTradeFills.attributes}->>'realized_fill_source' WHEN ${polyCopyTradeFills.mode} = 'paper' AND ${polyCopyTradeFills.attributes}->'realized_fill_source' IS NULL AND NULLIF(BTRIM(${polyCopyTradeFills.attributes}->>'submitted_at'),'') IS NOT NULL THEN 'paper_order_receipt' END`;
		try {
			const result = await db.execute(sql`
    WITH exposure AS MATERIALIZED (
     SELECT ${polyCopyTradeFills.clientOrderId} AS client_id,
      ${polyCopyTradeFills.orderId} AS order_id,
      FLOOR(EXTRACT(EPOCH FROM ${polyCopyTradeFills.createdAt}) * 1000) AS created_at_ms,
      FLOOR(EXTRACT(EPOCH FROM ${polyCopyTradeFills.updatedAt}) * 1000) AS updated_at_ms,
      CASE WHEN ${pendingFillAccounting} THEN NULL ELSE ${polyCopyTradeFills.attributes}->'fill_accounting_resolved' END AS resolved_pending,
      (${finalCancellationProven} AND ${finalCancellationCost} = 0 AND (${polyCopyTradeFills.mode}='paper' OR (${polyCopyTradeFills.attributes}->'final_order_observation'->>'source'='venue_trade_history' AND ${polyCopyTradeFills.attributes}->'final_order_observation'->>'fill_evidence'='clob_order_trades_zero'))) AS zero_proven,
      ${polyCopyTradeFills.targetId} AS target_id,
      ${polyCopyTradeFills.algorithmId} AS algorithm_id,
      ${polyCopyTradeFills.attributes}->>'token_id' AS token_id,
      ${polyCopyTradeFills.status} AS order_status,
      ${polyCopyTradeFills.positionLifecycle} AS position_lifecycle,
      (${notPositionTerminal}) AS position_included,
      CASE WHEN (${recordedSource}) IS NOT NULL THEN COALESCE(${polyCopyTradeFills.shares},0) WHEN ${finalCancellationProven} AND ${finalCancellationCost} = 0 THEN 0 END AS recorded_shares,
      CASE WHEN (${recordedSource}) IS NOT NULL THEN ${accountedCost} WHEN ${finalCancellationProven} AND ${finalCancellationCost} = 0 THEN 0 END AS recorded_cost,
      (${recordedSource}) AS recorded_source,
      CASE WHEN ${notPositionTerminal} THEN COALESCE(${polyCopyTradeFills.shares},0) ELSE 0 END AS shares,
      CASE WHEN NOT (${notPositionTerminal}) THEN 0
       WHEN ${polyCopyTradeFills.attributes}->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$' THEN (${polyCopyTradeFills.attributes}->>'filled_size_usdc')::numeric
       ELSE COALESCE(${polyCopyTradeFills.price} * ${polyCopyTradeFills.shares},0) END AS cost,
      (${unresolvedOrder}) AS unresolved,
      (${pendingFillAccounting}) AS has_pending,
      ${polyCopyTradeFills.attributes}->'fill_accounting_pending' AS pending
     FROM ${polyCopyTradeFills}
     WHERE ${polyCopyTradeFills.billingAccountId} = ${billingAccountId}
      AND ${polyCopyTradeFills.marketId} = ${marketId}
      ${options ? sql`AND ${polyCopyTradeFills.mode} = ${options.mode}` : sql``}
    ), grouped AS (
     SELECT target_id, algorithm_id, token_id, SUM(shares) AS executed_shares,
      ${options ? sql`MAX(updated_at_ms) FILTER (WHERE shares > 0) AS last_execution_update_ms,` : sql``}
      SUM(cost) AS executed_usdc, COUNT(*) FILTER (WHERE unresolved) AS open_orders
     FROM exposure GROUP BY target_id, algorithm_id, token_id
     HAVING SUM(shares)>0 OR COUNT(*) FILTER (WHERE unresolved)>0
    ), projected AS MATERIALIZED (
     SELECT * FROM exposure WHERE has_pending OR unresolved
      ${
				requested.length
					? sql`OR client_id IN (${sql.join(
							requested.map((id) => sql`${id}`),
							sql`,`,
						)})`
					: sql``
			}
     ORDER BY client_id LIMIT 257
    )
    SELECT
     (SELECT COALESCE(jsonb_agg(to_jsonb(g)), '[]'::jsonb) FROM (SELECT * FROM grouped ${options ? sql`LIMIT 257` : sql``}) g) AS rows,
     (SELECT COALESCE(jsonb_agg(jsonb_build_object('clientOrderId',client_id,'orderId',order_id,'tokenId',token_id,'targetId',target_id,'algorithmId',algorithm_id,'unresolved',unresolved,'createdAtMs',created_at_ms,'resolvedPending',resolved_pending,'zeroProven',zero_proven,'shares',shares,'costUsdc',cost,'status',order_status,'positionLifecycle',position_lifecycle,'positionIncluded',position_included,'recordedShares',recorded_shares,'recordedCostUsdc',recorded_cost,'recordedFillSource',recorded_source)), '[]'::jsonb) FROM projected) AS contributions,
     ${
				options?.entry
					? sql`EXISTS(SELECT 1 FROM exposure
        WHERE target_id = ${options.entry.targetId} AND algorithm_id = ${options.entry.algorithmId}
          AND token_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(options.entry.tokenIds)}::jsonb))
          AND created_at_ms >= ${options.entry.enteredAtMs}
          AND NULLIF(BTRIM(order_id),'') IS NOT NULL AND order_status <> 'error') AS entry_accepted,`
					: sql``
}
     (SELECT COALESCE(jsonb_agg(pending) FILTER (WHERE has_pending), '[]'::jsonb) FROM projected) AS pending
   `);
			const raw = result[0] as unknown as {
				rows: MarketExposureRow[];
				entry_accepted?: boolean;
				contributions: Array<
					MarketExposureOrderContribution & { zeroProven: boolean }
				>;
				pending: unknown[];
			};
			if (
				!raw ||
				!Array.isArray(raw.rows) ||
				!Array.isArray(raw.contributions) ||
				!Array.isArray(raw.pending)
			)
				throw new Error("exposure_snapshot_shape");
			if (
				options &&
				(raw.rows.length > 256 || raw.contributions.length > 256)
			) {
				if (options) return unavailable("overflow");
				throw new Error("exposure_snapshot_overflow");
			}
			const rows = raw.rows.map((row) => ({
				...row,
				executed_shares: Number(row.executed_shares),
				executed_usdc: Number(row.executed_usdc),
				open_orders: Number(row.open_orders),
			}));
			if (!options) return rows;
			const contributions = raw.contributions.map((row) => ({
				...row,
				createdAtMs: Number(row.createdAtMs),
				resolvedPending:
					row.resolvedPending == null
						? null
						: parseFillAccountingPending(row.resolvedPending),
				shares: Number(row.shares),
				costUsdc: Number(row.costUsdc),
				recordedShares:
					row.recordedShares === null ? null : Number(row.recordedShares),
				recordedCostUsdc:
					row.recordedCostUsdc === null ? null : Number(row.recordedCostUsdc),
			}));
			if (
				rows.some((row) =>
					[row.executed_shares, row.executed_usdc, row.open_orders].some(
						(n) => !Number.isFinite(n) || n < 0,
					),
				) ||
				contributions.some((row) =>
					[
						row.shares,
						row.costUsdc,
						...(row.recordedShares === null ? [] : [row.recordedShares]),
						...(row.recordedCostUsdc === null ? [] : [row.recordedCostUsdc]),
					].some((n) => !Number.isFinite(n) || n < 0),
				)
			)
				return unavailable("inconsistent_data");
			for (const [index, contribution] of contributions.entries()) {
				if (
					typeof contribution.unresolved !== "boolean" ||
					!Number.isFinite(contribution.createdAtMs) ||
					contribution.createdAtMs <= 0
				)
					return unavailable("inconsistent_data");
				const resolved = contribution.resolvedPending;
				if (raw.contributions[index]?.resolvedPending != null && !resolved)
					return unavailable("inconsistent_data");
				if (
					resolved &&
					(resolved.billingAccountId !== billingAccountId ||
						resolved.mode !== options.mode ||
						resolved.conditionId !== identity.conditionId ||
						resolved.clientOrderId !== contribution.clientOrderId ||
						resolved.orderId !== contribution.orderId ||
						resolved.tokenId !== contribution.tokenId ||
						isPendingResting(resolved) ||
						contribution.recordedShares === null ||
						contribution.recordedCostUsdc === null ||
						(resolved.matchedShares === null
							? resolved.firstPositiveAtMs !== null ||
								resolved.latestMatchedIncreaseAtMs !== null ||
								!raw.contributions[index]?.zeroProven ||
								contribution.recordedShares !== 0 ||
								contribution.recordedCostUsdc !== 0
							: contribution.recordedShares +
									Math.max(
										FILL_ACCOUNTING_QUANTITY_TOLERANCE,
										resolved.matchedShares * 1e-9,
									) <
									resolved.matchedShares ||
								contribution.recordedCostUsdc <= 0 ||
								contribution.recordedFillSource === null))
				)
					return unavailable("inconsistent_data");
				delete (contribution as Partial<{ zeroProven: boolean }>).zeroProven;
			}
			const includedIds = new Set(
				contributions.map((row) => row.clientOrderId),
			);
			if (requested.some((id) => !includedIds.has(id)))
				return unavailable("missing_identity");
			const pending: FillAccountingPending[] = [];
			for (const value of raw.pending) {
				const marker = parseFillAccountingPending(value);
				if (!marker) return unavailable("inconsistent_data");
				const contribution = contributions.find(
					(row) => row.clientOrderId === marker.clientOrderId,
				);
				if (
					marker.billingAccountId !== billingAccountId ||
					marker.mode !== options.mode ||
					marker.conditionId !== identity.conditionId ||
					!contribution ||
					contribution.orderId !== marker.orderId ||
					contribution.tokenId !== marker.tokenId
				)
					return unavailable("inconsistent_data");
				pending.push(marker);
			}
			return {
				...identity,
				status: "available",
				rows,
				orderContributions: contributions,
				...(options.entry
					? { entryAccepted: raw.entry_accepted === true }
					: {}),
				pending,
				complete: true,
			};
		} catch (error) {
			if (options) return unavailable("read_failure");
			throw error;
		}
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
		},
	): Promise<OpenOrderRow[]> {
		if (args.token_id !== undefined) assertCanonicalTokenId(args.token_id);
		let rows: Array<{
			clientOrderId: string;
			fillId: string;
			orderId: string | null;
			status: string;
			billingAccountId: string;
			targetId: string;
			marketId: string;
			createdAt: Date;
			mode: string;
			limitPrice: string | null;
			tokenId: string | null;
			quoteLevel: string | null;
			sizeUsdc: string | null;
			placementMeta: Record<string, unknown> | null;
			executedShares: string | null;
			executedUsdc: string;
			pendingMarker: unknown;
		}>;
		try {
			const query = db
				.select({
					pendingMarker: sql<unknown>`${polyCopyTradeFills.attributes}->'fill_accounting_pending'`,
					clientOrderId: polyCopyTradeFills.clientOrderId,
					fillId: polyCopyTradeFills.fillId,
					orderId: polyCopyTradeFills.orderId,
					status: polyCopyTradeFills.status,
					billingAccountId: polyCopyTradeFills.billingAccountId,
					targetId: polyCopyTradeFills.targetId,
					marketId: polyCopyTradeFills.marketId,
					createdAt: polyCopyTradeFills.createdAt,
					executedShares: polyCopyTradeFills.shares,
					executedUsdc: sql<string>`CASE
            WHEN ${polyCopyTradeFills.attributes}->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$'
              THEN (${polyCopyTradeFills.attributes}->>'filled_size_usdc')::numeric
            ELSE COALESCE(${polyCopyTradeFills.price} * ${polyCopyTradeFills.shares}, 0)
          END`,
					mode: polyCopyTradeFills.mode,
					tokenId: sql<
						string | null
					>`${polyCopyTradeFills.attributes}->>'token_id'`,
					limitPrice: sql<
						string | null
					>`${polyCopyTradeFills.attributes}->>'limit_price'`,
					quoteLevel: sql<
						string | null
					>`${polyCopyTradeFills.attributes}->>'quote_level'`,
					sizeUsdc: sql<
						string | null
					>`${polyCopyTradeFills.attributes}->>'size_usdc'`,
					placementMeta: sql<Record<string, unknown> | null>`${
						polyCopyTradeFills.attributes
					}->'placement_meta'`,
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
						args.token_id === undefined
							? undefined
							: sql`${polyCopyTradeFills.attributes}->>'token_id' = ${args.token_id}`,
						args.algorithm_id === SELF_MANAGED_QUOTE_ALGORITHM_ID
							? sql`(${restingOrder} OR ${unidentifiedLiveOrder} OR ${pendingFillAccounting})`
							: restingOrder,
					),
				);
			// Unacknowledged live submissions can outnumber resting slots.
			// A partial list must never authorize admission or prove cleanup.
			const maxOpenRows = 256;
			rows = await (args.algorithm_id === SELF_MANAGED_QUOTE_ALGORITHM_ID
				? query.orderBy(polyCopyTradeFills.fillId).limit(maxOpenRows + 1)
				: query);
			if (
				args.algorithm_id === SELF_MANAGED_QUOTE_ALGORITHM_ID &&
				rows.length > maxOpenRows
			)
				throw new Error("open_order_lookup_overflow");
			// Include pending rows in the bounded read before checking liveness.
			// Terminal accounting status can coexist with a newer resting observation.
			if (args.algorithm_id === SELF_MANAGED_QUOTE_ALGORITHM_ID)
				rows = rows.filter((row) => {
					if (row.pendingMarker == null) return true;
					const marker = pendingForRow({
						...row,
						attributes: {
							token_id: row.tokenId,
							fill_accounting_pending: row.pendingMarker,
						},
					});
					if (!marker || marker.clientOrderId !== row.clientOrderId)
						throw new Error("fill_accounting_pending_identity_mismatch");
					return isPendingResting(marker);
				});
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
					err: err instanceof Error ? err.message : String(err),
				},
				"order-ledger findOpenForMarket failed; rethrowing so caller skips this tick",
			);
			throw err;
		}
		log.info(
			{
				event: EVENT_NAMES.POLY_ORDER_TOKEN_SCOPE,
				phase: "ledger_lookup_completed",
				billing_account_id: args.billing_account_id,
				target_id: args.target_id,
				market_id: args.market_id,
				token_scope:
					args.token_id === undefined ? "market_safety_cleanup" : "exact_token",
				requested_token_id: diagnosticTokenId(args.token_id),
				...summarizeOrderTokens(rows, (row) => row.tokenId),
			},
			"order-ledger: active resting identity lookup completed",
		);
		return rows.map(
			(r: {
				clientOrderId: string;
				fillId: string;
				orderId: string | null;
				status: string;
				billingAccountId: string;
				targetId: string;
				marketId: string;
				createdAt: Date;
				mode: string;
				limitPrice: string | null;
				tokenId: string | null;
				quoteLevel: string | null;
				sizeUsdc: string | null;
				placementMeta: Record<string, unknown> | null;
				executedShares: string | null;
				executedUsdc: string;
			}) => ({
				client_order_id: r.clientOrderId,
				fill_id: r.fillId,
				order_id: r.orderId,
				status: r.status as LedgerRow["status"],
				billing_account_id: r.billingAccountId,
				target_id: r.targetId,
				market_id: r.marketId,
				token_id: r.tokenId,
				created_at: r.createdAt,
				executed_shares: Number(r.executedShares ?? 0),
				executed_usdc: Number(r.executedUsdc),
				mode: r.mode as LedgerRow["mode"],
				limit_price: parseLimitPrice(r.limitPrice),
				quote_level: r.quoteLevel,
				size_usdc: parseLimitPrice(r.sizeUsdc),
				placement_meta:
					r.placementMeta &&
					typeof r.placementMeta === "object" &&
					!Array.isArray(r.placementMeta)
						? r.placementMeta
						: null,
			}),
		);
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
				typeof input.intent.attributes?.end_date === "string"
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
			...(input.intent.attributes?.placement_meta &&
			typeof input.intent.attributes.placement_meta === "object" &&
			!Array.isArray(input.intent.attributes.placement_meta)
				? {
						placement_meta: input.intent.attributes.placement_meta as Record<
							string,
							unknown
						>,
					}
				: {}),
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

	function pendingForRow(
		current: {
			billingAccountId: string;
			mode: string;
			marketId: string;
			orderId: string | null;
			attributes: unknown;
		},
		incoming?: FillAccountingPending,
	): FillAccountingPending | null {
		const attributes = current.attributes as Record<string, unknown> | null;
		const raw = attributes?.fill_accounting_pending;
		const prior = raw == null ? null : parseFillAccountingPending(raw);
		if (raw != null && !prior)
			throw new Error("fill_accounting_pending_invalid");
		const marker = incoming ? mergeFillAccountingPending(raw, incoming) : prior;
		if (
			marker &&
			(marker.billingAccountId !== current.billingAccountId ||
				marker.mode !== current.mode ||
				marker.conditionId !==
					current.marketId.replace(/^prediction-market:polymarket:/, "") ||
				marker.orderId !== current.orderId ||
				marker.tokenId !== attributes?.token_id)
		)
			throw new Error("fill_accounting_pending_identity_mismatch");
		return marker;
	}

	function isAuthoritativeZeroProof(
		observation: unknown,
		mode: string,
	): boolean {
		if (!observation || typeof observation !== "object") return false;
		const proof = observation as Record<string, unknown>;
		return (
			(proof.source === "venue_trade_history" &&
				proof.fill_evidence === "clob_order_trades_zero") ||
			(mode === "paper" &&
				proof.fill_evidence === "paper_order_receipt" &&
				(proof.source === "venue_cancel" || proof.source === "venue_get_order"))
		);
	}

	/** Same completed-observation guard as the atomic pending cancellation writer. */
	function completedPendingRetry(
		current: {
			status: string;
			mode: string;
			orderId: string | null;
			shares: string | null;
			attributes: unknown;
		},
		incoming: FillAccountingPending,
	): boolean {
		const attributes = current.attributes as Record<string, unknown> | null;
		if (attributes?.fill_accounting_pending != null) return false;
		const resolved = parseFillAccountingPending(
			attributes?.fill_accounting_resolved,
		);
		if (!resolved) return false;
		for (const key of [
			"billingAccountId",
			"mode",
			"conditionId",
			"tokenId",
			"orderId",
			"clientOrderId",
		] as const)
			if (resolved[key] !== incoming[key]) return false;
		if (resolved.matchedShares === null && incoming.matchedShares === null) {
			return (
				resolved.firstPositiveAtMs === null &&
				resolved.latestMatchedIncreaseAtMs === null &&
				incoming.firstPositiveAtMs === null &&
				incoming.latestMatchedIncreaseAtMs === null &&
				Number(attributes?.total_shares ?? 0) === 0 &&
				current.status === "canceled" &&
				isAuthoritativeZeroProof(
					attributes?.final_order_observation,
					current.mode,
				) &&
				ledgerFinalCancellationUsdc({
					mode: current.mode as LedgerMode,
					order_id: current.orderId,
					status: "canceled",
					attributes,
					executed_shares: Number(current.shares ?? 0),
				}) === 0 &&
				incoming.firstPositiveAtMs === resolved.firstPositiveAtMs &&
				incoming.limitPrice === resolved.limitPrice &&
				(incoming.latestMatchedIncreaseAtMs ?? 0) <=
					(resolved.latestMatchedIncreaseAtMs ?? 0) &&
				(incoming.restingObservedAtMs ?? 0) <=
					(resolved.restingObservedAtMs ?? 0) &&
				(!incoming.quantityConflict || resolved.quantityConflict === true)
			);
		}
		if (!hasAuthoritativeFill(current)) return false;
		const complete =
			current.status === "filled" ||
			ledgerFinalCancellationUsdc({
				mode: current.mode as LedgerMode,
				order_id: current.orderId,
				status: current.status as LedgerStatus,
				attributes,
				executed_shares: Number(current.shares ?? 0),
			}) !== null;
		return (
			complete &&
			incoming.matchedShares !== null &&
			resolved.matchedShares !== null &&
			incoming.matchedShares <= resolved.matchedShares &&
			incoming.firstPositiveAtMs === resolved.firstPositiveAtMs &&
			incoming.latestMatchedIncreaseAtMs !== null &&
			resolved.latestMatchedIncreaseAtMs !== null &&
			incoming.latestMatchedIncreaseAtMs <=
				resolved.latestMatchedIncreaseAtMs &&
			incoming.limitPrice === resolved.limitPrice &&
			(incoming.restingObservedAtMs ?? 0) <=
				(resolved.restingObservedAtMs ?? 0) &&
			(!incoming.quantityConflict || resolved.quantityConflict === true) &&
			Number(current.shares ?? 0) >=
				resolved.matchedShares -
					Math.max(
						FILL_ACCOUNTING_QUANTITY_TOLERANCE,
						resolved.matchedShares * 1e-9,
					) &&
			Number(attributes?.filled_size_usdc) > 0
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

		const isCostCorrection =
			parseFillAccountingPending(attributes.fill_accounting_pending) !== null &&
			incomingVerified &&
			incomingQuantity === currentQuantity &&
			incomingCost > Number(attributes.filled_size_usdc ?? 0);
		if (
			!isHigherAccepted &&
			!isSourceUpgrade &&
			!isProvenanceEnrichment &&
			!isCostCorrection
		)
			return null;

		const updateFillColumns =
			isHigherAccepted || isSourceUpgrade || isCostCorrection;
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
			await tx.execute(
				sql`SELECT 1 FROM ${polyCopyTradeFills} WHERE ${predicate} FOR UPDATE`,
			);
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
				.limit(1);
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
			const nextStatus =
				current.status === "canceled" &&
				(current.attributes as Record<string, unknown> | null)
					?.fill_accounting_pending != null
					? "canceled"
					: monotonicLedgerStatus(current.status, status);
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

	// Canonical UTC receipt times preserve monotonic acknowledgement evidence without a read.
	const makerAckPatch = (ack: Record<string, unknown>, receiptMs: number) => {
		const prior = sql`${polyCopyTradeFills.attributes}->'maker_cancel_ack'`;
		const sameIdentity = sql`(${prior}->>'source'='venue_cancel_ack' AND ${prior}->>'billing_account_id'=${String(ack.billing_account_id)} AND ${prior}->>'mode'=${String(ack.mode)} AND ${prior}->>'order_id'=${String(ack.order_id)})`;
		const priorReceipt = sql`CASE WHEN jsonb_typeof(${prior}->'observed_at_ms')='number' THEN (${prior}->>'observed_at_ms')::numeric END`;
		const canonicalPrior = sql`CASE WHEN ${prior}->>'observed_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$' THEN ${prior}->>'observed_at' WHEN ${prior}->>'observed_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$' THEN left(${prior}->>'observed_at',length(${prior}->>'observed_at')-1)||'.000Z' END`;
		return sql`CASE WHEN NOT COALESCE(${sameIdentity},false) OR (${priorReceipt} IS NOT NULL AND ${priorReceipt} < ${receiptMs}::numeric) OR (${priorReceipt} IS NULL AND ${canonicalPrior} < ${String(ack.observed_at)}) THEN ${JSON.stringify({ maker_cancel_ack: ack })}::jsonb ELSE '{}'::jsonb END`;
	};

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
			// FORTENANT_RUNS_UNDER_RLS amendment: this family only.
			const lineage = readAlgorithmLineage(input.intent.attributes);
			if (lineage?.algorithm_id !== SELF_MANAGED_QUOTE_ALGORITHM_ID) {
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
			observationStartedAtMs?: number;
		}): Promise<void> {
			const receiptMs = Date.parse(opts.observedAt);
			if (
				!Number.isFinite(receiptMs) ||
				receiptMs <= 0 ||
				(opts.observationStartedAtMs !== undefined &&
					(!Number.isFinite(opts.observationStartedAtMs) ||
						opts.observationStartedAtMs <= 0 ||
						opts.observationStartedAtMs > receiptMs))
			)
				throw new Error("maker_cancel_ack_invalid");
			const ack = {
				source: "venue_cancel_ack",
				billing_account_id: opts.billingAccountId,
				mode: opts.mode,
				order_id: opts.orderId,
				observed_at: new Date(receiptMs).toISOString(),
				observed_at_ms: receiptMs,
				...(opts.observationStartedAtMs !== undefined
					? { observation_started_at_ms: opts.observationStartedAtMs }
					: {}),
			};
			const rows = await onHotPool(async (db, marks) => {
				const updated = await db
					.update(polyCopyTradeFills)
					.set({
						attributes: sql`COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) || ${makerAckPatch(ack, receiptMs)}`,
					})
					.where(
						and(
							eq(polyCopyTradeFills.billingAccountId, opts.billingAccountId),
							eq(polyCopyTradeFills.mode, opts.mode),
							eq(
								polyCopyTradeFills.algorithmId,
								SELF_MANAGED_QUOTE_ALGORITHM_ID,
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

		findOpenForMakerMarket(args: {
			billing_account_id: string;
			created_by_user_id: string;
			target_id: string;
			market_id: string;
			token_id: string;
		}): Promise<OpenOrderRow[]> {
			if (!args.billing_account_id || !args.created_by_user_id) {
				throw new Error("tenant_context_required");
			}
			assertCanonicalTokenId(args.token_id);
			return runMakerReadTx((tx) =>
				findOpenForMarketImpl(tx, {
					billing_account_id: args.billing_account_id,
					algorithm_id: SELF_MANAGED_QUOTE_ALGORITHM_ID,
					target_id: args.target_id,
					market_id: args.market_id,
					token_id: args.token_id,
				}),
			);
		},

		readMakerMarketExposure(args: {
			billing_account_id: string;
			created_by_user_id: string;
			market_id: string;
		}): Promise<MarketExposureRow[]> {
			if (!args.billing_account_id || !args.created_by_user_id) {
				throw new Error("tenant_context_required");
			}
			return runMakerReadTx((tx) =>
				marketExposureImpl(tx, args.billing_account_id, args.market_id),
			);
		},

		readMakerMarketExposureSnapshot(
			args: MarketExposureRecoveryOptions & {
				billing_account_id: string;
				created_by_user_id: string;
				market_id: string;
			},
		): Promise<MakerExposureSnapshot> {
			if (!args.billing_account_id || !args.created_by_user_id)
				return Promise.resolve({
					billingAccountId: args.billing_account_id,
					mode: args.mode,
					conditionId: args.market_id.replace(
						/^prediction-market:polymarket:/,
						"",
					),
					status: "unavailable",
					reason: "missing_identity",
				});
			return runMakerReadTx((tx) =>
				marketExposureImpl(tx, args.billing_account_id, args.market_id, {
					...(args.entry ? { entry: args.entry } : {}),
					mode: args.mode,
					...(args.orderIds ? { orderIds: args.orderIds } : {}),
				}),
			).catch(() => ({
				billingAccountId: args.billing_account_id,
				mode: args.mode,
				conditionId: args.market_id.replace(
					/^prediction-market:polymarket:/,
					"",
				),
				status: "unavailable" as const,
				reason: "read_failure" as const,
			}));
		},

		readMakerAlgorithmExposureSince(args: {
			billing_account_id: string;
			created_by_user_id: string;
			algorithm_id: string;
			since: Date;
		}): Promise<AlgorithmExposureRow[]> {
			if (!args.billing_account_id || !args.created_by_user_id) {
				throw new Error("tenant_context_required");
			}
			if (args.algorithm_id !== SELF_MANAGED_QUOTE_ALGORITHM_ID) {
				throw new Error("maker_exposure_family_only");
			}
			return runMakerReadTx((tx) =>
				algorithmExposureSinceImpl(tx, args.billing_account_id, {
					reserveUnidentified: true,
					algorithm_id: args.algorithm_id,
					since: args.since,
				}),
			);
		},

		// Visit exact venue IDs first; cursor carries the identity class across pages.
		async listMakerRecoveryPage(opts: {
			billingAccountId: string;
			mode: LedgerMode;
			market?: { targetId: string; marketId: string };
			after?: string;
			afterHasOrderId?: boolean;
			proof?: boolean;
		}): Promise<LedgerRow[]> {
			// A canceled status stamp is not authenticated final accounting. Reuse the
			// global reconciler's proof predicate, including pre-marker canceled rows.

			const rows = await runMakerReadTx((tx) =>
				tx
					.select()
					.from(polyCopyTradeFills)
					.where(
						and(
							eq(polyCopyTradeFills.billingAccountId, opts.billingAccountId),
							eq(polyCopyTradeFills.mode, opts.mode),
							sql`${polyCopyTradeFills.algorithmId} = ${SELF_MANAGED_QUOTE_ALGORITHM_ID}`,
							opts.market
								? eq(polyCopyTradeFills.targetId, opts.market.targetId)
								: undefined,
							opts.market
								? eq(polyCopyTradeFills.marketId, opts.market.marketId)
								: undefined,
							makerRecoveryRow,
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

		async listUnresolvedMakerAccounts(): Promise<
			Array<{ billingAccountId: string; mode: LedgerMode }>
		> {
			const rows = await runMakerReadTx((tx) =>
				tx
					.selectDistinct({
						billingAccountId: polyCopyTradeFills.billingAccountId,
						mode: polyCopyTradeFills.mode,
					})
					.from(polyCopyTradeFills)
					.where(
						and(
							sql`${polyCopyTradeFills.algorithmId} = ${SELF_MANAGED_QUOTE_ALGORITHM_ID}`,
							makerRecoveryRow,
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
			const olderThanMs = opts?.olderThanMs ?? 30_000;
			const limit = opts?.limit ?? 200;

			const rows = await deps.db
				.select()
				.from(polyCopyTradeFills)
				.where(
					and(
						unresolvedOrder,
						sql`${reconcileAttemptAt} < now() - make_interval(secs => ${olderThanMs} / 1000.0)`,
					),
				)
				.orderBy(
					// bug.5060 — rows with an exact venue order id are the only ones the
					// reconciler can resolve; never let permanently-unidentified rows
					// (no order_id) crowd them out of the bounded batch.
					sql`(${polyCopyTradeFills.orderId} IS NULL)`,
					reconcileAttemptAt,
					polyCopyTradeFills.createdAt,
					polyCopyTradeFills.clientOrderId,
				)
				.limit(limit);

			return rows.map(mapLedgerRow);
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
					await tx.execute(
						sql`SELECT 1 FROM ${polyCopyTradeFills} WHERE ${polyCopyTradeFills.clientOrderId} = ${input.client_order_id} FOR UPDATE`,
					);
					const [current] = await tx
						.select({
							orderId: polyCopyTradeFills.orderId,
							billingAccountId: polyCopyTradeFills.billingAccountId,
							marketId: polyCopyTradeFills.marketId,
							mode: polyCopyTradeFills.mode,
							price: polyCopyTradeFills.price,
							shares: polyCopyTradeFills.shares,
							feesUsdc: polyCopyTradeFills.feesUsdc,
							attributes: polyCopyTradeFills.attributes,
							status: polyCopyTradeFills.status,
						})
						.from(polyCopyTradeFills)
						.where(eq(polyCopyTradeFills.clientOrderId, input.client_order_id))
						.limit(1);
					if (!current) throw new Error("ledger_receipt_not_found");
					if (
						current.orderId &&
						input.order_id !== undefined &&
						input.order_id !== current.orderId
					)
						throw new Error("ledger_receipt_order_identity_mismatch");

					if (input.fill_accounting_resolution) {
						const resolution = input.fill_accounting_resolution;
						const expected = parseFillAccountingPending(
							resolution.expectedPending,
						);
						if (!expected || expected.clientOrderId !== input.client_order_id)
							throw new Error("ledger_final_accounting_unconfirmed");
						// Validate the full tenant/order identity even when another writer already cleared it.
						pendingForRow(
							{
								...current,
								attributes: {
									...(current.attributes as Record<string, unknown>),
									fill_accounting_pending: null,
								},
							},
							expected,
						);
						const rawDurable = (
							current.attributes as Record<string, unknown> | null
						)?.fill_accounting_pending;
						const durable = parseFillAccountingPending(rawDurable);
						if (rawDurable != null && !durable)
							throw new Error("ledger_final_accounting_unconfirmed");
						if (input.fill_accounting_pending) {
							const incoming = pendingForRow(
								{
									...current,
									attributes: {
										...(current.attributes as Record<string, unknown>),
										fill_accounting_pending: null,
									},
								},
								input.fill_accounting_pending,
							);
							if (
								!incoming ||
								incoming.clientOrderId !== input.client_order_id ||
								(incoming.matchedShares ?? 0) >
									resolution.matchedShares +
										Math.max(
											FILL_ACCOUNTING_QUANTITY_TOLERANCE,
											resolution.matchedShares * 1e-9,
										)
							)
								throw new Error("ledger_final_accounting_unconfirmed");
						}
						if (!durable) {
							if (
								resolution.matchedShares === 0 &&
								resolution.complete === true &&
								expected.matchedShares === null &&
								input.status === "canceled" &&
								input.total_shares === 0 &&
								input.filled_size_usdc === 0 &&
								isAuthoritativeZeroProof(
									input.final_order_observation,
									current.mode,
								) &&
								completedPendingRetry(current, expected) &&
								ledgerFinalCancellationUsdc({
									mode: current.mode as LedgerMode,
									order_id: current.orderId,
									status: "canceled",
									attributes: {
										...(current.attributes as Record<string, unknown>),
										final_order_observation: input.final_order_observation,
									},
									executed_shares: Number(current.shares ?? 0),
								}) === 0
							)
								return;
							const quantity = resolution.matchedShares;
							const tolerance = Math.max(
								FILL_ACCOUNTING_QUANTITY_TOLERANCE,
								quantity * 1e-9,
							);
							const complete =
								current.status === "filled" ||
								ledgerFinalCancellationUsdc({
									mode: current.mode as LedgerMode,
									order_id: current.orderId,
									status: current.status as LedgerStatus,
									attributes: current.attributes,
									executed_shares: Number(current.shares ?? 0),
								}) !== null;
							if (
								resolution.complete === true &&
								(input.status === "filled" || input.status === "canceled") &&
								Number.isFinite(quantity) &&
								quantity > 0 &&
								hasAuthoritativeFill(current) &&
								complete &&
								Math.abs(Number(current.shares ?? 0) - quantity) <= tolerance &&
								Math.abs((input.total_shares ?? 0) - quantity) <= tolerance &&
								terminalFillAccountingAccepted(current, input, null, "filled")
							)
								return;
							throw new Error("ledger_final_accounting_unconfirmed");
						}
						if (!sameFillAccountingPending(durable, expected))
							throw new Error("ledger_final_accounting_unconfirmed");
					}
					const marker = pendingForRow(current, input.fill_accounting_pending);
					if (
						marker &&
						input.fill_accounting_pending &&
						!input.fill_accounting_resolution &&
						completedPendingRetry(current, marker) &&
						(input.total_shares === undefined ||
							input.total_shares <= Number(current.shares ?? 0)) &&
						(input.filled_size_usdc === undefined ||
							input.filled_size_usdc <=
								Number(
									(current.attributes as Record<string, unknown>)
										?.filled_size_usdc ?? 0,
								))
					)
						return;
					if (marker && marker.clientOrderId !== input.client_order_id)
						throw new Error("fill_accounting_pending_identity_mismatch");
					const restingConflict =
						(input.status === "canceled" || input.status === "filled") &&
						marker &&
						isPendingResting(marker);
					let nextStatus = monotonicLedgerStatus(current.status, input.status);
					// A delayed terminal writer must retain a newer authenticated resting
					// observation and its slot while still merging the accounting floor.
					if (
						(input.status === "canceled" || input.status === "filled") &&
						marker &&
						isPendingResting(marker) &&
						(current.status === "pending" ||
							current.status === "open" ||
							current.status === "partial")
					)
						nextStatus = current.status;
					const positionLifecycle = lifecycleFromOrderUpdate(
						nextStatus,
						input.filled_size_usdc,
					);
					const fill = acceptedFillAccounting(current, input);
					let resolved = false;
					if (marker && input.fill_accounting_resolution) {
						const resolution = input.fill_accounting_resolution;
						const shares = Number(fill?.columns.shares ?? current.shares ?? 0);
						const tolerance = Math.max(
							FILL_ACCOUNTING_QUANTITY_TOLERANCE,
							(marker.matchedShares ?? 0) * 1e-9,
							resolution.matchedShares * 1e-9,
						);
						resolved =
							!isPendingResting(marker) &&
							resolution.complete === true &&
							(input.status === "filled" || input.status === "canceled") &&
							marker.matchedShares !== null &&
							Number.isFinite(resolution.matchedShares) &&
							resolution.matchedShares > 0 &&
							Math.abs(resolution.matchedShares - marker.matchedShares) <=
								tolerance &&
							Math.abs(shares - resolution.matchedShares) <= tolerance &&
							(input.realized_fill_source === "clob_associated_trades" ||
								input.realized_fill_source === "paper_order_receipt") &&
							terminalFillAccountingAccepted(current, input, fill, "filled");
					}
					if (marker && input.fill_accounting_resolution?.matchedShares === 0) {
						const attributes = current.attributes as Record<
							string,
							unknown
						> | null;
						const previousResolved = parseFillAccountingPending(
							attributes?.fill_accounting_resolved,
						);
						resolved =
							!isPendingResting(marker) &&
							marker.matchedShares === null &&
							marker.firstPositiveAtMs === null &&
							marker.latestMatchedIncreaseAtMs === null &&
							input.fill_accounting_resolution.complete === true &&
							input.status === "canceled" &&
							input.total_shares === 0 &&
							input.filled_size_usdc === 0 &&
							Number(current.shares ?? 0) === 0 &&
							Number(attributes?.filled_size_usdc ?? 0) === 0 &&
							Number(attributes?.total_shares ?? 0) === 0 &&
							(ledgerFinalCancellationUsdc({
								mode: current.mode as LedgerMode,
								order_id: current.orderId,
								status: "canceled",
								attributes,
								executed_shares: Number(current.shares ?? 0),
							}) ?? 0) <= 0 &&
							(attributes?.fill_accounting_resolved == null ||
								previousResolved?.matchedShares === null) &&
							isAuthoritativeZeroProof(
								input.final_order_observation,
								current.mode,
							) &&
							ledgerFinalCancellationUsdc({
								mode: current.mode as LedgerMode,
								order_id: current.orderId,
								status: "canceled",
								attributes: {
									...attributes,
									final_order_observation: input.final_order_observation,
								},
								executed_shares: 0,
							}) === 0;
					}
					if (input.fill_accounting_resolution && !resolved)
						throw new Error("ledger_final_accounting_unconfirmed");
					if (
						marker &&
						current.status === "canceled" &&
						(!resolved || input.status === "partial")
					)
						nextStatus = "canceled";
					if (
						marker &&
						!resolved &&
						input.final_order_observation !== undefined
					)
						throw new Error("ledger_final_accounting_unconfirmed");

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

					const attributesPatch = {
						...patch,
						...(fill?.attributes ?? {}),
						...(marker
							? {
									fill_accounting_pending: resolved ? null : marker,
									...(resolved ? { fill_accounting_resolved: marker } : {}),
								}
							: {}),
					};
					await tx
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
							...(Object.keys(attributesPatch).length > 0
								? {
										attributes: sql`COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) || ${JSON.stringify(attributesPatch)}::jsonb`,
									}
								: {}),
						})
						.where(eq(polyCopyTradeFills.clientOrderId, input.client_order_id));
					return restingConflict ? marker : undefined;
				});
			const conflict = input.hot
				? await onHotPool(runUpdateStatus)
				: await timeDbOnPool("service", (marks) =>
						runUpdateStatus(deps.db, marks),
					);
			if (conflict) {
				const marker = parseFillAccountingPending(conflict);
				if (!marker) throw new Error("fill_accounting_pending_invalid");
				throw new PendingCancelLivenessConflictError(marker);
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
			fill_accounting_pending?: FillAccountingPending;
			reason: LedgerCancelReason;
			confirmed_cancel?: { order_id: string; observed_at: string };
			maker_cancel_ack?: {
				billingAccountId: string;
				mode: LedgerMode;
				orderId: string;
				observedAt: string;
				observationStartedAtMs?: number;
			};
		}): Promise<void> {
			const savedPending = sql`${polyCopyTradeFills.attributes}->'fill_accounting_pending'`;
			const pendingNumber = (value: ReturnType<typeof sql>, key: string) =>
				sql`CASE WHEN jsonb_typeof((${value})->${key}) = 'number' THEN ((${value})->>${key})::numeric END`;
			const pendingResting = (value: ReturnType<typeof sql>) =>
				sql`COALESCE((${pendingNumber(value, "restingObservedAtMs")} > 0 AND ${pendingNumber(value, "restingObservedAtMs")} >= COALESCE(${pendingNumber(value, "nonRestingObservedAtMs")},0)),false)`;
			const rejectResting = (value: unknown) => {
				if (value == null) return;
				const marker = parseFillAccountingPending(value);
				if (!marker || marker.clientOrderId !== params.client_order_id)
					throw new Error("fill_accounting_pending_invalid");
				if (isPendingResting(marker))
					throw new PendingCancelLivenessConflictError(marker);
			};
			if (params.fill_accounting_pending) {
				const marker = parseFillAccountingPending(
					params.fill_accounting_pending,
				);
				if (!marker) throw new Error("fill_accounting_pending_invalid");
				if (
					marker.clientOrderId !== params.client_order_id ||
					(params.confirmed_cancel &&
						marker.orderId !== params.confirmed_cancel.order_id)
				)
					throw new Error("fill_accounting_pending_identity_mismatch");
				const ack = params.maker_cancel_ack;
				const receiptMs = ack ? Date.parse(ack.observedAt) : NaN;
				const confirmedStartMs = params.confirmed_cancel
					? Date.parse(params.confirmed_cancel.observed_at)
					: NaN;
				const causalMs = ack?.observationStartedAtMs ?? confirmedStartMs;
				if (
					params.confirmed_cancel &&
					(!Number.isFinite(confirmedStartMs) || confirmedStartMs <= 0)
				)
					throw new Error("maker_cancel_ack_invalid");
				if (
					ack &&
					(!params.confirmed_cancel ||
						ack.billingAccountId !== marker.billingAccountId ||
						ack.mode !== marker.mode ||
						ack.orderId !== marker.orderId ||
						!Number.isFinite(receiptMs) ||
						receiptMs <= 0 ||
						!Number.isFinite(causalMs) ||
						causalMs <= 0 ||
						causalMs > receiptMs ||
						causalMs !== confirmedStartMs)
				)
					throw new Error("maker_cancel_ack_identity_mismatch");
				const ackPatch = ack
					? makerAckPatch(
							{
								source: "venue_cancel_ack",
								billing_account_id: ack.billingAccountId,
								mode: ack.mode,
								order_id: ack.orderId,
								observed_at: new Date(receiptMs).toISOString(),
								observed_at_ms: receiptMs,
								observation_started_at_ms: causalMs,
							},
							receiptMs,
						)
					: sql`'{}'::jsonb`;
				const stored = sql`${polyCopyTradeFills.attributes}->'fill_accounting_pending'`;
				const resolved = sql`${polyCopyTradeFills.attributes}->'fill_accounting_resolved'`;
				// Cast only JSON numbers; a malformed persisted value must never reach a cast.
				const numeric = (value: ReturnType<typeof sql>, key: string) =>
					sql`CASE WHEN jsonb_typeof((${value})->${key}) = 'number' THEN ((${value})->>${key})::numeric END`;
				const valid = (value: ReturnType<typeof sql>) => {
					const numbers = [
						"matchedShares",
						"limitPrice",
						"firstPositiveAtMs",
						"latestMatchedIncreaseAtMs",
					].map(
						(key) =>
							sql`(jsonb_typeof((${value})->${key}) = 'null' OR (${numeric(value, key)} > 0 AND ${numeric(value, key)} <= ${Number.MAX_VALUE}::numeric))`,
					);
					const liveness = [
						"restingObservedAtMs",
						"nonRestingObservedAtMs",
					].map(
						(key) =>
							sql`((${value})->${key} IS NULL OR (${numeric(value, key)} > 0 AND ${numeric(value, key)} <= ${Number.MAX_VALUE}::numeric))`,
					);
					const identities = (
						[
							"billingAccountId",
							"mode",
							"conditionId",
							"tokenId",
							"orderId",
							"clientOrderId",
						] as const
					).map(
						(key) =>
							sql`(jsonb_typeof((${value})->${key}) = 'string' AND (${value})->>${key} = ${marker[key]})`,
					);
					return sql`(jsonb_typeof(${value}) = 'object' AND ${sql.join([...numbers, ...liveness, ...identities], sql` AND `)}
      AND (${numeric(value, "limitPrice")} IS NULL OR ${numeric(value, "limitPrice")} <= 1)
      AND ((${value})->'quantityConflict' IS NULL OR jsonb_typeof((${value})->'quantityConflict') = 'boolean')
      AND (${numeric(value, "matchedShares")} IS NULL OR (${numeric(value, "firstPositiveAtMs")} IS NOT NULL AND ${numeric(value, "latestMatchedIncreaseAtMs")} IS NOT NULL))
      AND (${numeric(value, "firstPositiveAtMs")} IS NULL OR ${numeric(value, "latestMatchedIncreaseAtMs")} IS NULL OR ${numeric(value, "latestMatchedIncreaseAtMs")} >= ${numeric(value, "firstPositiveAtMs")}))`;
				};
				const priorValid = sql`(NOT (${pendingFillAccounting}) OR COALESCE(${valid(stored)},false))`;
				const priorShares = numeric(stored, "matchedShares");
				const priorLatest = numeric(stored, "latestMatchedIncreaseAtMs");
				const priorConflict = sql`CASE WHEN jsonb_typeof((${stored})->'quantityConflict') = 'boolean' THEN ((${stored})->>'quantityConflict')::boolean ELSE false END`;
				// A prior successful resolution is the durable token for a stale pending retry.
				// A newer quantity, conflict, identity or bound must still acquire recovery ownership.
				const completedPositiveRetry = sql`(NOT (${pendingFillAccounting}) AND COALESCE(${valid(resolved)},false)
     AND ${marker.matchedShares}::numeric > 0
     AND ${marker.matchedShares}::numeric <= ${numeric(resolved, "matchedShares")}
     AND ${marker.firstPositiveAtMs}::numeric = ${numeric(resolved, "firstPositiveAtMs")}
     AND ${marker.latestMatchedIncreaseAtMs}::numeric <= ${numeric(resolved, "latestMatchedIncreaseAtMs")}
     AND ((${marker.limitPrice}::numeric IS NULL AND ${numeric(resolved, "limitPrice")} IS NULL) OR ${marker.limitPrice}::numeric = ${numeric(resolved, "limitPrice")})
     AND ${marker.restingObservedAtMs ?? 0}::numeric <= COALESCE(${numeric(resolved, "restingObservedAtMs")},0)
     AND (NOT ${marker.quantityConflict === true} OR (${resolved})->>'quantityConflict' = 'true')
     AND (${polyCopyTradeFills.status} = 'filled' OR (${polyCopyTradeFills.status} = 'canceled' AND ${finalCancellationProven}))
     AND ${polyCopyTradeFills.attributes}->>'realized_fill_source' IN ('clob_associated_trades','paper_order_receipt')
     AND ${polyCopyTradeFills.shares} >= ${numeric(resolved, "matchedShares")} - GREATEST(${FILL_ACCOUNTING_QUANTITY_TOLERANCE}::numeric, ${numeric(resolved, "matchedShares")} * 1e-9)
     AND ${acceptedReservation} > 0)`;
				const completedZeroRetry = sql`(NOT (${pendingFillAccounting}) AND COALESCE(${valid(resolved)},false)
      AND ${marker.matchedShares === null && marker.firstPositiveAtMs === null && marker.latestMatchedIncreaseAtMs === null}
      AND (${resolved})->'matchedShares' = 'null'::jsonb AND (${resolved})->'firstPositiveAtMs' = 'null'::jsonb AND (${resolved})->'latestMatchedIncreaseAtMs' = 'null'::jsonb
      AND ${polyCopyTradeFills.status} = 'canceled' AND ${finalCancellationProven} AND ${finalCancellationCost}=0
      AND COALESCE(${polyCopyTradeFills.shares},0)=0 AND ${acceptedReservation}=0
      AND CASE WHEN ${polyCopyTradeFills.attributes}->'total_shares' IS NULL THEN true WHEN jsonb_typeof(${polyCopyTradeFills.attributes}->'total_shares')='number' THEN (${polyCopyTradeFills.attributes}->>'total_shares')::numeric=0 ELSE false END
      AND ((${polyCopyTradeFills.attributes}->'final_order_observation'->>'source'='venue_trade_history' AND ${polyCopyTradeFills.attributes}->'final_order_observation'->>'fill_evidence'='clob_order_trades_zero') OR (${polyCopyTradeFills.mode}='paper' AND ${polyCopyTradeFills.attributes}->'final_order_observation'->>'fill_evidence'='paper_order_receipt'))
      AND ${marker.firstPositiveAtMs}::numeric IS NOT DISTINCT FROM ${numeric(resolved, "firstPositiveAtMs")}
      AND ${marker.limitPrice}::numeric IS NOT DISTINCT FROM ${numeric(resolved, "limitPrice")}
      AND ${marker.latestMatchedIncreaseAtMs ?? 0}::numeric <= COALESCE(${numeric(resolved, "latestMatchedIncreaseAtMs")},0)
      AND ${marker.restingObservedAtMs ?? 0}::numeric <= COALESCE(${numeric(resolved, "restingObservedAtMs")},0)
      AND (NOT ${marker.quantityConflict === true} OR (${resolved})->>'quantityConflict'='true'))`;
				const completedRetry = sql`(${completedPositiveRetry} OR ${completedZeroRetry})`;
				const apply = sql`(${priorValid} AND NOT COALESCE(${completedRetry},false))`;
				const mergedRestingAt = sql`GREATEST(COALESCE(${numeric(stored, "restingObservedAtMs")},0),${marker.restingObservedAtMs ?? 0}::numeric)`;
				const mergedNonRestingAt = sql`GREATEST(COALESCE(${numeric(stored, "nonRestingObservedAtMs")},0),${marker.nonRestingObservedAtMs ?? 0}::numeric)`;
				const mergedStillResting = sql`(${mergedRestingAt} > 0 AND ${mergedRestingAt} >= ${mergedNonRestingAt})`;
				const merged = sql`${JSON.stringify(marker)}::jsonb || jsonb_build_object(
     'matchedShares',NULLIF(GREATEST(COALESCE(${priorShares},0),${marker.matchedShares ?? 0}::numeric),0),
     'limitPrice',NULLIF(GREATEST(COALESCE(${numeric(stored, "limitPrice")},0),${marker.limitPrice ?? 0}::numeric),0),
     'firstPositiveAtMs',COALESCE(${numeric(stored, "firstPositiveAtMs")},${marker.firstPositiveAtMs}::numeric),
     'latestMatchedIncreaseAtMs',CASE WHEN ${marker.matchedShares ?? 0}::numeric > COALESCE(${priorShares},0)
      THEN NULLIF(GREATEST(COALESCE(${priorLatest},0),${marker.latestMatchedIncreaseAtMs ?? 0}::numeric),0)
      ELSE COALESCE(${priorLatest},${marker.latestMatchedIncreaseAtMs}::numeric) END
    ) || CASE WHEN GREATEST(COALESCE(${numeric(stored, "restingObservedAtMs")},0),${marker.restingObservedAtMs ?? 0}::numeric)>0
      THEN jsonb_build_object('restingObservedAtMs',GREATEST(COALESCE(${numeric(stored, "restingObservedAtMs")},0),${marker.restingObservedAtMs ?? 0}::numeric)) ELSE '{}'::jsonb END
      || CASE WHEN GREATEST(COALESCE(${numeric(stored, "nonRestingObservedAtMs")},0),${marker.nonRestingObservedAtMs ?? 0}::numeric)>0
      THEN jsonb_build_object('nonRestingObservedAtMs',GREATEST(COALESCE(${numeric(stored, "nonRestingObservedAtMs")},0),${marker.nonRestingObservedAtMs ?? 0}::numeric)) ELSE '{}'::jsonb END
      || CASE WHEN ${priorConflict} OR ${marker.quantityConflict === true} THEN jsonb_build_object('quantityConflict',true) ELSE '{}'::jsonb END`;
				const committed = await onHotPool(async (db, marks) => {
					const [updated] = await db
						.update(polyCopyTradeFills)
						.set({
							status: sql`CASE WHEN ${apply} AND ${polyCopyTradeFills.status} <> 'filled' AND NOT (${mergedStillResting}) THEN 'canceled' ELSE ${polyCopyTradeFills.status} END`,
							updatedAt: sql`CASE WHEN ${apply} AND (${stored} IS DISTINCT FROM ${merged} OR (${polyCopyTradeFills.status} NOT IN ('canceled','filled') AND NOT ${mergedStillResting}) OR ${ackPatch} <> '{}'::jsonb) THEN now() ELSE ${polyCopyTradeFills.updatedAt} END`,
							attributes: sql`CASE WHEN ${apply} THEN COALESCE(${polyCopyTradeFills.attributes},'{}'::jsonb) || jsonb_build_object('reason',${params.reason}::text,'fill_accounting_pending',${merged}) || ${ackPatch} ELSE ${polyCopyTradeFills.attributes} END`,
						})
						.where(
							and(
								eq(polyCopyTradeFills.clientOrderId, params.client_order_id),
								eq(
									polyCopyTradeFills.billingAccountId,
									marker.billingAccountId,
								),
								eq(polyCopyTradeFills.mode, marker.mode),
								eq(polyCopyTradeFills.orderId, marker.orderId),
								sql`(${polyCopyTradeFills.marketId} = ${marker.conditionId} OR ${polyCopyTradeFills.marketId} = ${`prediction-market:polymarket:${marker.conditionId}`})`,
								sql`(jsonb_typeof(${polyCopyTradeFills.attributes}->'token_id') = 'string' AND ${polyCopyTradeFills.attributes}->>'token_id' = ${marker.tokenId})`,
							),
						)
						.returning({
							valid: priorValid,
							pending: savedPending,
							execMs: STATEMENT_EXEC_MS_SQL,
						});
					if (!updated)
						throw new Error("fill_accounting_pending_identity_mismatch");
					marks.exec(updated.execMs);
					if (!updated.valid)
						throw new Error("fill_accounting_pending_invalid");
					return updated.pending;
				});
				rejectResting(committed);
				return;
			}

			const confirmed = params.confirmed_cancel;
			if (!confirmed) {
				const committed = await onHotPool(async (db, marks) => {
					const [row] = await db
						.update(polyCopyTradeFills)
						.set({
							status: sql`CASE WHEN ${polyCopyTradeFills.status} = 'filled' OR ${pendingResting(savedPending)} THEN ${polyCopyTradeFills.status} ELSE 'canceled' END`,
							updatedAt: new Date(),
							attributes: sql`COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) || ${JSON.stringify(
								{ reason: params.reason },
							)}::jsonb`,
						})
						.where(eq(polyCopyTradeFills.clientOrderId, params.client_order_id))
						.returning({
							pending: savedPending,
							execMs: STATEMENT_EXEC_MS_SQL,
						});
					if (!row) throw new Error("ledger_receipt_not_found");
					marks.exec(row.execMs);
					return row.pending;
				});
				rejectResting(committed);
				return;
			}
			const ack = params.maker_cancel_ack;
			const ackReceiptMs = ack ? Date.parse(ack.observedAt) : NaN;
			const ackCausalMs =
				ack?.observationStartedAtMs ?? Date.parse(confirmed.observed_at);
			if (
				ack &&
				(ack.orderId !== confirmed.order_id ||
					!Number.isFinite(ackReceiptMs) ||
					!Number.isFinite(ackCausalMs) ||
					ackCausalMs <= 0 ||
					ackReceiptMs < ackCausalMs)
			)
				throw new Error("maker_cancel_ack_identity_mismatch");
			const ackPatch = ack
				? makerAckPatch(
						{
							source: "venue_cancel_ack",
							billing_account_id: ack.billingAccountId,
							mode: ack.mode,
							order_id: ack.orderId,
							observed_at: new Date(ackReceiptMs).toISOString(),
							observed_at_ms: ackReceiptMs,
							observation_started_at_ms: ackCausalMs,
						},
						ackReceiptMs,
					)
				: sql`'{}'::jsonb`;
			const basePatch: Record<string, unknown> = { reason: params.reason };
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
				? sql`(NOT (${pendingFillAccounting}) AND ${polyCopyTradeFills.mode} = 'paper'
          AND ${polyCopyTradeFills.status} <> 'filled'
          AND ${polyCopyTradeFills.orderId} = ${confirmed.order_id}
          AND (${numericFilledExpr}) IS NOT NULL
          AND (${numericFilledExpr}) >= 0
          AND COALESCE(${polyCopyTradeFills.shares}, 0) >= 0
          AND (((${numericFilledExpr}) > 0) = (COALESCE(${polyCopyTradeFills.shares}, 0) > 0)))`
				: sql`false`;
			const confirmedAtMs = Date.parse(confirmed.observed_at);
			const confirmedPending =
				Number.isFinite(confirmedAtMs) && confirmedAtMs > 0
					? sql`CASE WHEN jsonb_typeof(${savedPending}) = 'object' THEN jsonb_set(${savedPending},'{nonRestingObservedAtMs}',to_jsonb(GREATEST(COALESCE(${pendingNumber(savedPending, "nonRestingObservedAtMs")},0),${confirmedAtMs}::numeric))) ELSE ${savedPending} END`
					: savedPending;
			const confirmedNonRestingAt = sql`GREATEST(COALESCE(${pendingNumber(savedPending, "nonRestingObservedAtMs")},0),${Number.isFinite(confirmedAtMs) && confirmedAtMs > 0 ? confirmedAtMs : 0}::numeric)`;
			const confirmedStillResting = sql`COALESCE((${pendingNumber(savedPending, "restingObservedAtMs")} > 0 AND ${pendingNumber(savedPending, "restingObservedAtMs")} >= ${confirmedNonRestingAt}),false)`;
			const committed = await onHotPool(async (db, marks) => {
				const updatedRows: Array<{
					mode: string;
					status: string;
					shares: string | null;
					rawFilled: unknown;
					finalSet: boolean;
					execMs: unknown;
					pending: unknown;
				}> = await db
					.update(polyCopyTradeFills)
					.set({
						status: sql`CASE WHEN ${polyCopyTradeFills.status} = 'filled' OR ${confirmedStillResting} THEN ${polyCopyTradeFills.status} ELSE 'canceled' END`,
						updatedAt: new Date(),
						attributes: sql`COALESCE(${polyCopyTradeFills.attributes}, '{}'::jsonb) || ${JSON.stringify(basePatch)}::jsonb || ${ackPatch} || CASE WHEN ${pendingFillAccounting} THEN jsonb_build_object('fill_accounting_pending',${confirmedPending}) ELSE '{}'::jsonb END || CASE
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
							...(ack
								? [
										eq(
											polyCopyTradeFills.billingAccountId,
											ack.billingAccountId,
										),
										eq(polyCopyTradeFills.mode, ack.mode),
									]
								: []),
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
						pending: savedPending,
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
					return updated.pending;
				}
				throw new Error("ledger_receipt_order_identity_mismatch");
			});
			rejectResting(committed);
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
			excludeCopyMirror?: boolean;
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
						sql`COALESCE(${polyCopyTradeFills.attributes}->>'position_gap_version', '') <> '3'`,
						// task.1791071063: late-settle bids rest until their market closes;
						// the late-settle runtime owns their cancel, not the 2-minute TTL.
						sql`${polyCopyTradeFills.algorithmId} IS DISTINCT FROM 'poly.late-settle'`,
						...(args.excludeCopyMirror
							? [
									sql`${polyCopyTradeFills.algorithmId} IS NOT NULL AND ${polyCopyTradeFills.algorithmId} NOT LIKE 'poly.copy-mirror.%'`,
								]
							: []),
						unresolvedOrder,
						lt(
							polyCopyTradeFills.createdAt,
							sql`now() - make_interval(mins => ${args.max_age_minutes})`,
						),
						// task.1791071054 — a quote session cancels its own orders; only an
						// open row older than the grace means its session is gone.
						sql`(${polyCopyTradeFills.algorithmId} IS DISTINCT FROM ${SELF_MANAGED_QUOTE_ALGORITHM_ID}
              OR ${polyCopyTradeFills.createdAt} < now() - make_interval(mins => ${SELF_MANAGED_SWEEP_AFTER_MINUTES}))`,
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

			return runMakerReadTx(async (tx) => {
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
