// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/market-delta-writer-store`
 * Purpose: The Postgres side of the hourly market-delta writer (story.5031 S2): pair
 *   selection, the stored-leg reads the walk compares against, and the write-only
 *   per-wallet transaction. The writer (`market-delta-writer.ts`) sees only the
 *   `MarketDeltaStore` port, so its unit tests need no database.
 * Scope: Drizzle over the SERVICE pool. No HTTP, no business rules.
 * Invariants:
 *   - SHORT_TRANSACTIONS: every call is one short transaction with `SET LOCAL
 *     statement_timeout`. No call is made while an HTTP request is in flight, so the
 *     service connection (max 1 on candidate-a) is never held across Data API or Gamma IO.
 *   - WRITE_ONLY_TRANSACTION: `writeWallet` computes nothing. Legs, stale-leg removals,
 *     rows and the run row are all prepared by the caller before `BEGIN`. Bulk legs go in
 *     chunks of `LEG_CHUNK_PER_TX` per transaction, so a first-run write does not pin the
 *     single connection; the rows and the run row land in the final transaction, after
 *     every leg (UNKNOWN_IS_UNAVAILABLE: no row before its legs).
 *   - PUBLIC_LEGS_NO_RLS: legs, resolutions and runs are public/internal tables on the service
 *     role; `poly_market_delta_rows` is FORCE RLS and the service role bypasses it.
 *   - RUN_ROW_FIRST: `openRun` writes the run row (complete=false, reason `running`) before the
 *     walk, and `writeWallet` / `writeRunOnly` UPSERT the same row at the end. A tick that dies
 *     leaves a visible `running` row, which retention closes as `abandoned`.
 *   - RETENTION_BY_REFERENCE: every delete here is a bounded batch that reads an indexed band,
 *     so the hourly cost does not grow with history. A leg goes after 3 consecutive complete
 *     absences (24 hours too when a delta row names it), when no delta row names its (wallet,
 *     market) and its event closed 7 to 21 days ago, or when it has no resolution row and its
 *     last trade is 180 to 210 days old. A resolution goes when no leg names its condition.
 * Side-effects: DB reads and writes.
 * Links: https://poly.cognidao.org/knowledge/market-delta-contract, work/items/task.1791071009
 * @internal
 */

import {
	polyCopyTradeTargets,
	polyWalletBalanceSnapshots,
	polyWalletConnections,
	polyWalletGrants,
} from "@cogni/db-schema";
import {
	polyMarketDeltaRows,
	polyMarketDeltaRuns,
	polyMarketResolutions,
	polyPublicPositionLegs,
} from "@cogni/db-schema/market-delta";
import { and, eq, isNull, type SQL, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

type Db =
	| NodePgDatabase<Record<string, unknown>>
	| PostgresJsDatabase<Record<string, unknown>>;

/** One (our wallet, target wallet) pair of an active live copy target. */
export interface MarketDeltaPair {
	billingAccountId: string;
	/** Lowercased funder address of the tenant's live trading wallet. */
	ourWallet: string;
	/** Lowercased target wallet. */
	targetWallet: string;
}

/** Identity of a leg row. `status` is part of the key: CLOSED and REDEEMABLE are distinct legs. */
export interface StoredLegKey {
	conditionId: string;
	tokenId: string;
	status: "CLOSED" | "REDEEMABLE";
}

export const legKey = (k: StoredLegKey): string =>
	`${k.conditionId}|${k.tokenId}|${k.status}`;

/** The typed calculator inputs of one leg, as stored (no vendor payload). */
export interface StoredLeg extends StoredLegKey {
	eventSlug: string | null;
	lastEventAtMs: number | null;
	avgPrice: number;
	totalSize: number;
	currentSize: number;
	totalCostUsdc: number;
	entryFeesUsdc: number | null;
	realizedPnl: number;
	percentRealizedPnl: number | null;
	/** Hash of the canonical typed inputs; an unchanged hash skips the write. */
	payloadHash: string;
	/** Set by the first complete walk that did not return the leg; null while it is returned. */
	absentSinceMs: number | null;
	/** Consecutive complete walks that did not return it. */
	absentRuns: number;
}

/** Gamma's resolution of one closed condition, as stored: the ONE per-condition truth. */
export interface StoredResolution {
	conditionId: string;
	eventSlug: string | null;
	eventId: string | null;
	title: string | null;
	tokenIds: readonly string[];
	outcomes: readonly string[] | null;
	/** Payout per share, aligned with `tokenIds`. */
	payouts: readonly number[];
	closedTimeMs: number;
	eventClosed: boolean | null;
	eventClosedTimeMs: number | null;
}

export interface ExistingRowState {
	targetWallet: string;
	market: string;
	rowHash: string;
	finishedAtMs: number;
}

/** A leg to insert, or to rewrite because its inputs changed or its absence ended. */
export interface LegUpsert extends StoredLegKey {
	eventSlug: string | null;
	lastEventAtMs: number | null;
	avgPrice: number;
	totalSize: number;
	currentSize: number;
	totalCostUsdc: number;
	entryFeesUsdc: number | null;
	realizedPnl: number;
	percentRealizedPnl: number | null;
	payloadHash: string;
}

/** A stored leg that a complete walk did not return: it keeps counting until the drop rule is met. */
export interface LegTombstone extends StoredLegKey {
	/** The new consecutive count of complete walks that did not return it (capped). */
	absentRuns: number;
	absentSinceMs: number;
}

export interface RowUpsert {
	ourWallet: string;
	targetWallet: string;
	market: string;
	calculatorVersion: number;
	billingAccountId: string;
	finishedAtMs: number;
	ourLegs: number;
	ourCostUsdc: number;
	ourPnlUsdc: number;
	ourReturnPct: number | null;
	ourFeesUsdc: number;
	targetLegs: number;
	targetCostUsdc: number;
	targetPnlUsdc: number;
	targetReturnPct: number | null;
	targetFeesUsdc: number;
	entered: boolean;
	signedGapPct: number | null;
	absGapPct: number | null;
	rowHash: string;
}

export interface RunRecord {
	id: string;
	walletAddress: string;
	calculatorVersion: number;
	windowStartMs: number;
	windowEndMs: number;
	startedAtMs: number;
	complete: boolean;
	reason: string | null;
	pages: number;
	requests: number;
	changedLegs: number;
	changedRows: number;
	stuckEvents: number;
	/** Legs this run newly marked absent. */
	tombstonedLegs: number;
	/** Legs that are absent after this run (counting, not yet dropped). */
	absentLegs: number;
	/** Legs dropped after 3 consecutive complete absences. */
	droppedLegs: number;
	/** Gamma payouts of this wallet's conditions that `poly_market_outcomes` disagrees with. */
	resolutionDisagreements: number;
	/** Null while the run is open (`openRun`). */
	endedAtMs: number | null;
}

/** Everything one wallet's transaction writes. Prepared entirely before `BEGIN`. */
export interface WalletWrite {
	run: RunRecord;
	walletAddress: string;
	legUpserts: readonly LegUpsert[];
	/** Legs a complete walk did not return this run. */
	legTombstones: readonly LegTombstone[];
	/**
	 * Legs to drop: the third consecutive complete absence, or a leg that a walked leg of
	 * another status (same condition and token) replaced.
	 */
	legDeletes: readonly StoredLegKey[];
	rows: readonly RowUpsert[];
	runId: string;
}

/** What one bounded retention pass deleted. Logged per run. */
export interface RetentionCounts {
	abandonedRuns: number;
	supersededRows: number;
	unreferencedLegs: number;
	orphanResolutions: number;
	/** Legs with no resolution row whose last trade is older than the unresolved horizon. */
	unresolvedLegs: number;
	expiredRuns: number;
}

/** One Gamma payout that `poly_market_outcomes` disagrees with. Logged, never reconciled by a write. */
export interface OutcomePayout {
	conditionId: string;
	tokenId: string;
	/** `payout` when present, else winner 1 and loser 0; null while unknown. */
	payout: number | null;
}

/** The store port of the writer. */
export interface MarketDeltaStore {
	listPairs(): Promise<readonly MarketDeltaPair[]>;
	/** Start time of the newest run of any wallet; null when there is none. */
	newestRunStartedAtMs(): Promise<number | null>;
	/**
	 * The newest `perWallet` runs of each of these wallets (any state), newest first within a wallet:
	 * what decides the catch-up cadence and when it stops.
	 */
	latestRuns(
		wallets: readonly string[],
		perWallet: number,
	): Promise<
		readonly {
			walletAddress: string;
			complete: boolean;
			reason: string | null;
		}[]
	>;
	/** Data API requests the writer made in runs that started at or after this time (the hourly budget). */
	requestsSince(sinceMs: number): Promise<number>;
	/**
	 * The resume state of one wallet's one-time CLOSED backfill: the reason text of the newest
	 * run that is complete or carries a `backfill_` reason (`backfill_pending:<cursor>` while it
	 * runs, `backfill_done:<why not complete>` once it finished). Other runs are ignored.
	 */
	latestBackfillMarker(
		walletAddress: string,
	): Promise<{ complete: boolean; reason: string | null } | null>;
	/** Write the run row before the walk: complete=false, reason `running`, no end time. */
	openRun(run: RunRecord): Promise<void>;
	/** Stored legs of one status whose `last_event_at` is inside [startSec, endSec]. */
	loadLegs(
		walletAddress: string,
		status: "CLOSED" | "REDEEMABLE",
		startSec: number,
		endSec: number,
	): Promise<readonly StoredLeg[]>;
	/**
	 * Markets (event slug, else condition id) of the wallet's stored legs that are not finished
	 * by what the store knows: no stored resolution, or an event not known closed. A market
	 * whose legs all left the walk windows still finishes later, so the writer keeps asking.
	 */
	loadPendingMarkets(
		walletAddress: string,
		sinceMs: number,
		limit: number,
	): Promise<readonly string[]>;
	/** Every stored leg of the wallet in the given markets (event slug, else condition id). */
	loadStoredLegsForMarkets(
		walletAddress: string,
		markets: readonly string[],
	): Promise<readonly StoredLeg[]>;
	/** The stored resolutions of these conditions (lowercased). */
	loadResolutions(
		conditionIds: readonly string[],
	): Promise<readonly StoredResolution[]>;
	/** Insert or rewrite resolutions that changed. Public facts, one short transaction per chunk. */
	upsertResolutions(rows: readonly StoredResolution[]): Promise<void>;
	/**
	 * What `poly_market_outcomes` (the held-position lifecycle store) says about these
	 * conditions, read only to log a disagreement with Gamma. Never written here.
	 */
	loadOutcomePayouts(
		conditionIds: readonly string[],
	): Promise<readonly OutcomePayout[]>;
	/** Markets (of those given) that any delta row of any version names for this wallet. */
	loadReferencedMarkets(
		walletAddress: string,
		markets: readonly string[],
	): Promise<ReadonlySet<string>>;
	loadExistingRows(
		ourWallet: string,
		calculatorVersion: number,
		sinceMs: number,
	): Promise<readonly ExistingRowState[]>;
	/**
	 * Markets of this wallet that hold a row of an older calculator version and none of the
	 * current one: the next rebuild batch.
	 */
	loadRebuildMarkets(
		ourWallet: string,
		calculatorVersion: number,
		limit: number,
	): Promise<readonly string[]>;
	/** One transaction (or a few for a bulk first run) that only writes. */
	writeWallet(write: WalletWrite): Promise<void>;
	/**
	 * Close runs still `running` that started before this time as `abandoned` (a dead process
	 * left them). Runs at the start of every tick, so even an early-ending tick does it.
	 */
	abandonStaleRuns(startedBeforeMs: number): Promise<number>;
	/** Close a run row without legs or rows (an incomplete walk writes no leg and no row). */
	writeRunOnly(run: RunRecord): Promise<void>;
	/** One bounded retention pass. Each delete is one batch; the caller loops until a batch is short. */
	retain(params: RetentionParams): Promise<RetentionCounts>;
}

export interface RetentionParams {
	nowMs: number;
	calculatorVersion: number;
	/** Wallets with a complete walk this tick; only their legs are probed. */
	wallets: readonly string[];
	batch: number;
	/**
	 * The bounded band of events that closed between these two times (7 to 21 days ago). Both
	 * the unreferenced-leg pass and the orphan-resolution pass read only this band, through the
	 * `event_closed_time` index, so the hourly cost does not grow with history.
	 */
	eventClosedBeforeMs: number;
	eventClosedAfterMs: number;
	/** A leg with no resolution row whose `last_event_at` is in this band is released. */
	unresolvedLegBeforeMs: number;
	unresolvedLegAfterMs: number;
	/** An old-version row expires when its updated_at is before this and the current version holds the row. */
	supersededRowsBeforeMs: number;
	/** Runs started before this expire, except the newest complete and newest backfill run of a wallet. */
	runsBeforeMs: number;
}

/** Statement ceiling of every writer statement. */
export const WRITER_STATEMENT_TIMEOUT_MS = 20_000;
/** Legs per transaction when a bulk first run has to write many. */
export const LEG_CHUNK_PER_TX = 1_000;
const STATEMENT_ROWS = 200;
const MARKET_CHUNK = 500;

function rowsOf<T>(value: unknown): T[] {
	return Array.isArray(value)
		? (value as T[])
		: (((value as { rows?: T[] } | null)?.rows ?? []) as T[]);
}

const iso = (ms: number): string => new Date(ms).toISOString();
const num = (value: number | null): string | null =>
	value === null ? null : String(value);
const fixed = (value: number | null, digits = 8): string | null =>
	value === null ? null : value.toFixed(digits);

function chunks<T>(items: readonly T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size)
		out.push(items.slice(i, i + size));
	return out;
}

function toNumberOrNull(value: unknown): number | null {
	if (value === null || value === undefined) return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

const toMs = (value: Date | string | null | undefined): number | null =>
	value ? new Date(value).getTime() : null;

/** `string[]` of a Postgres text[] (node-postgres parses it; a literal string is parsed here). */
function textArray(value: unknown): string[] | null {
	if (value === null || value === undefined) return null;
	if (Array.isArray(value)) return value.map(String);
	const text = String(value).trim();
	if (!text.startsWith("{") || !text.endsWith("}")) return null;
	const inner = text.slice(1, -1);
	if (inner === "") return [];
	return inner.split(",").map((part) => part.replace(/^"|"$/g, ""));
}

function numberArray(value: unknown): number[] {
	return (textArray(value) ?? []).map(Number);
}

/** Row count of a `db.execute` result (node-postgres `rowCount`, postgres-js `count`). */
function countOf(result: unknown): number {
	const r = result as { count?: number; rowCount?: number | null };
	const n = r.count ?? r.rowCount;
	return typeof n === "number" ? n : 0;
}

/**
 * Errors that mean the connection died, not that the statement was wrong. Every store call is one
 * short idempotent transaction (upserts keyed by identity, deletes, reads), so a call that hit one
 * of these can run again on a fresh connection. A role-level `idle_in_transaction_session_timeout`
 * or an operator terminate on the shared service connection (pool max 1) surfaces to a queued
 * call as `CONNECTION_CLOSED` (postgres.js `connection.js:453`).
 */
const CONNECTION_ERROR_CODES: ReadonlySet<string> = new Set([
	"CONNECTION_CLOSED",
	"CONNECTION_ENDED",
	"CONNECTION_DESTROYED",
	"CONNECT_TIMEOUT",
	"ECONNRESET",
	"EPIPE",
	"25P03", // idle_in_transaction_session_timeout
	"57P01", // admin_shutdown
	"57P02", // crash_shutdown
	"57P03", // cannot_connect_now
	"08000",
	"08003",
	"08006",
]);

export function isConnectionError(err: unknown): boolean {
	const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
	const code = e?.code ?? e?.cause?.code;
	return typeof code === "string" && CONNECTION_ERROR_CODES.has(code);
}

/** Extra tries of a store call after a connection error (the first try is not counted). */
export const STORE_CONNECTION_RETRIES = 2;

/**
 * The first statement of EVERY store transaction. It lifts the role's short defaults
 * (shared-default-v1: statement_timeout 2 s, lock_timeout 2 s, idle_in_transaction 30 s) to the
 * writer's own ceilings for this transaction only (`set_config(.., true)` is `SET LOCAL`).
 */
export function transactionGuardSql(timeoutMs: number): SQL {
	const statement = Math.trunc(timeoutMs);
	return sql.raw(
		`SELECT set_config('statement_timeout', '${statement}', true), set_config('lock_timeout', '${Math.min(statement, 5_000)}', true), set_config('idle_in_transaction_session_timeout', '${statement * 3}', true)`,
	);
}

export function createDrizzleMarketDeltaStore(deps: {
	db: Db;
	statementTimeoutMs?: number;
	/** Pause before a retry after a connection error. Injected so tests do not wait. */
	retryDelayMs?: number;
	sleep?: (ms: number) => Promise<void>;
}): MarketDeltaStore {
	const timeoutMs = deps.statementTimeoutMs ?? WRITER_STATEMENT_TIMEOUT_MS;
	const retryDelayMs = deps.retryDelayMs ?? 500;
	const pause =
		deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const base = deps.db as unknown as {
		transaction: <R>(cb: (tx: Db) => Promise<R>) => Promise<R>;
	};

	/**
	 * One short transaction. Its first statement sets the writer's own timeouts (see
	 * `transactionGuardSql`); no HTTP, no compute and no other store call runs inside it. A
	 * connection error runs the whole transaction again on a fresh connection, up to
	 * `STORE_CONNECTION_RETRIES` times.
	 */
	const inTx = async <R>(fn: (tx: Db) => Promise<R>): Promise<R> => {
		for (let attempt = 0; ; attempt += 1) {
			try {
				return await base.transaction(async (tx) => {
					await tx.execute(transactionGuardSql(timeoutMs));
					return fn(tx);
				});
			} catch (err) {
				if (attempt >= STORE_CONNECTION_RETRIES || !isConnectionError(err)) {
					throw err;
				}
				await pause(retryDelayMs * (attempt + 1));
			}
		}
	};

	const runValues = (run: RunRecord) => ({
		id: run.id,
		walletAddress: run.walletAddress,
		calculatorVersion: run.calculatorVersion,
		windowStart: new Date(run.windowStartMs),
		windowEnd: new Date(run.windowEndMs),
		startedAt: new Date(run.startedAtMs),
		endedAt: run.endedAtMs === null ? null : new Date(run.endedAtMs),
		complete: run.complete,
		reason: run.reason,
		pages: run.pages,
		requests: run.requests,
		changedLegs: run.changedLegs,
		changedRows: run.changedRows,
		stuckEvents: run.stuckEvents,
		tombstonedLegs: run.tombstonedLegs,
		absentLegs: run.absentLegs,
		droppedLegs: run.droppedLegs,
		resolutionDisagreements: run.resolutionDisagreements,
	});

	/** Insert the run row, or close the row `openRun` wrote. */
	async function upsertRun(tx: Db, run: RunRecord): Promise<void> {
		await tx
			.insert(polyMarketDeltaRuns)
			.values(runValues(run))
			.onConflictDoUpdate({
				target: polyMarketDeltaRuns.id,
				set: {
					windowStart: sql`excluded.window_start`,
					windowEnd: sql`excluded.window_end`,
					endedAt: sql`excluded.ended_at`,
					complete: sql`excluded.complete`,
					reason: sql`excluded.reason`,
					pages: sql`excluded.pages`,
					requests: sql`excluded.requests`,
					changedLegs: sql`excluded.changed_legs`,
					changedRows: sql`excluded.changed_rows`,
					stuckEvents: sql`excluded.stuck_events`,
					tombstonedLegs: sql`excluded.tombstoned_legs`,
					absentLegs: sql`excluded.absent_legs`,
					droppedLegs: sql`excluded.dropped_legs`,
					resolutionDisagreements: sql`excluded.resolution_disagreements`,
				},
			});
	}

	async function upsertLegs(
		tx: Db,
		walletAddress: string,
		runId: string,
		legs: readonly LegUpsert[],
	): Promise<void> {
		for (const part of chunks(legs, STATEMENT_ROWS)) {
			await tx
				.insert(polyPublicPositionLegs)
				.values(
					part.map((leg) => ({
						walletAddress,
						conditionId: leg.conditionId,
						tokenId: leg.tokenId,
						status: leg.status,
						eventSlug: leg.eventSlug,
						lastEventAt:
							leg.lastEventAtMs === null ? null : new Date(leg.lastEventAtMs),
						avgPrice: leg.avgPrice,
						totalSize: leg.totalSize,
						currentSize: leg.currentSize,
						totalCostUsdc: leg.totalCostUsdc,
						entryFeesUsdc: leg.entryFeesUsdc,
						realizedPnl: leg.realizedPnl,
						percentRealizedPnl: leg.percentRealizedPnl,
						payloadHash: leg.payloadHash,
						lastSeenRunId: runId,
					})),
				)
				.onConflictDoUpdate({
					target: [
						polyPublicPositionLegs.walletAddress,
						polyPublicPositionLegs.conditionId,
						polyPublicPositionLegs.tokenId,
						polyPublicPositionLegs.status,
					],
					set: {
						eventSlug: sql`excluded.event_slug`,
						lastEventAt: sql`excluded.last_event_at`,
						avgPrice: sql`excluded.avg_price`,
						totalSize: sql`excluded.total_size`,
						currentSize: sql`excluded.current_size`,
						totalCostUsdc: sql`excluded.total_cost_usdc`,
						entryFeesUsdc: sql`excluded.entry_fees_usdc`,
						realizedPnl: sql`excluded.realized_pnl`,
						percentRealizedPnl: sql`excluded.percent_realized_pnl`,
						payloadHash: sql`excluded.payload_hash`,
						lastSeenRunId: sql`excluded.last_seen_run_id`,
						absentSince: sql`NULL`,
						absentRuns: sql`0`,
						updatedAt: sql`now()`,
					},
				});
		}
	}

	async function tombstoneLegs(
		tx: Db,
		walletAddress: string,
		runId: string,
		tombstones: readonly LegTombstone[],
	): Promise<void> {
		for (const part of chunks(tombstones, STATEMENT_ROWS)) {
			const values = sql.join(
				part.map(
					(t) =>
						sql`(${t.conditionId}, ${t.tokenId}, ${t.status}, ${t.absentRuns}::smallint, ${iso(t.absentSinceMs)}::timestamptz)`,
				),
				sql`, `,
			);
			await tx.execute(sql`
        UPDATE poly_public_position_legs AS l
           SET absent_runs = v.absent_runs,
               absent_since = v.absent_since,
               last_seen_run_id = ${runId}::uuid,
               updated_at = now()
          FROM (VALUES ${values}) AS v(condition_id, token_id, status, absent_runs, absent_since)
         WHERE l.wallet_address = ${walletAddress}
           AND l.condition_id = v.condition_id
           AND l.token_id = v.token_id
           AND l.status = v.status
      `);
		}
	}

	async function deleteLegs(
		tx: Db,
		walletAddress: string,
		keys: readonly StoredLegKey[],
	): Promise<void> {
		for (const part of chunks(keys, STATEMENT_ROWS)) {
			const tuples = sql.join(
				part.map((k) => sql`(${k.conditionId}, ${k.tokenId}, ${k.status})`),
				sql`, `,
			);
			await tx.execute(sql`
        DELETE FROM poly_public_position_legs
         WHERE wallet_address = ${walletAddress}
           AND (condition_id, token_id, status) IN (${tuples})
      `);
		}
	}

	async function upsertRows(
		tx: Db,
		runId: string,
		rows: readonly RowUpsert[],
	): Promise<void> {
		for (const part of chunks(rows, STATEMENT_ROWS)) {
			await tx
				.insert(polyMarketDeltaRows)
				.values(
					part.map((r) => ({
						ourWallet: r.ourWallet,
						targetWallet: r.targetWallet,
						market: r.market,
						calculatorVersion: r.calculatorVersion,
						billingAccountId: r.billingAccountId,
						finishedAt: new Date(r.finishedAtMs),
						ourLegs: r.ourLegs,
						ourCostUsdc: fixed(r.ourCostUsdc) as string,
						ourPnlUsdc: fixed(r.ourPnlUsdc) as string,
						ourReturnPct: fixed(r.ourReturnPct),
						ourFeesUsdc: fixed(r.ourFeesUsdc) as string,
						targetLegs: r.targetLegs,
						targetCostUsdc: fixed(r.targetCostUsdc) as string,
						targetPnlUsdc: fixed(r.targetPnlUsdc) as string,
						targetReturnPct: fixed(r.targetReturnPct),
						targetFeesUsdc: fixed(r.targetFeesUsdc) as string,
						entered: r.entered,
						signedGapPct: fixed(r.signedGapPct),
						absGapPct: fixed(r.absGapPct),
						rowHash: r.rowHash,
						runId,
					})),
				)
				.onConflictDoUpdate({
					target: [
						polyMarketDeltaRows.ourWallet,
						polyMarketDeltaRows.targetWallet,
						polyMarketDeltaRows.market,
						polyMarketDeltaRows.calculatorVersion,
					],
					set: {
						billingAccountId: sql`excluded.billing_account_id`,
						finishedAt: sql`excluded.finished_at`,
						ourLegs: sql`excluded.our_legs`,
						ourCostUsdc: sql`excluded.our_cost_usdc`,
						ourPnlUsdc: sql`excluded.our_pnl_usdc`,
						ourReturnPct: sql`excluded.our_return_pct`,
						ourFeesUsdc: sql`excluded.our_fees_usdc`,
						targetLegs: sql`excluded.target_legs`,
						targetCostUsdc: sql`excluded.target_cost_usdc`,
						targetPnlUsdc: sql`excluded.target_pnl_usdc`,
						targetReturnPct: sql`excluded.target_return_pct`,
						targetFeesUsdc: sql`excluded.target_fees_usdc`,
						entered: sql`excluded.entered`,
						signedGapPct: sql`excluded.signed_gap_pct`,
						absGapPct: sql`excluded.abs_gap_pct`,
						rowHash: sql`excluded.row_hash`,
						runId: sql`excluded.run_id`,
						updatedAt: sql`now()`,
					},
				});
		}
	}

	type LegRow = {
		condition_id: string;
		token_id: string;
		status: "CLOSED" | "REDEEMABLE";
		event_slug: string | null;
		last_event_at: Date | string | null;
		avg_price: number | string;
		total_size: number | string;
		current_size: number | string;
		total_cost_usdc: number | string;
		entry_fees_usdc: number | string | null;
		realized_pnl: number | string;
		percent_realized_pnl: number | string | null;
		payload_hash: string;
		absent_since: Date | string | null;
		absent_runs: number;
	};
	const LEG_COLUMNS = sql`condition_id, token_id, status, event_slug, last_event_at,
        avg_price, total_size, current_size, total_cost_usdc, entry_fees_usdc,
        realized_pnl, percent_realized_pnl, payload_hash, absent_since, absent_runs`;
	const toStoredLeg = (r: LegRow): StoredLeg => ({
		conditionId: r.condition_id,
		tokenId: r.token_id,
		status: r.status,
		eventSlug: r.event_slug,
		lastEventAtMs: toMs(r.last_event_at),
		avgPrice: Number(r.avg_price),
		totalSize: Number(r.total_size),
		currentSize: Number(r.current_size),
		totalCostUsdc: Number(r.total_cost_usdc),
		entryFeesUsdc: toNumberOrNull(r.entry_fees_usdc),
		realizedPnl: Number(r.realized_pnl),
		percentRealizedPnl: toNumberOrNull(r.percent_realized_pnl),
		payloadHash: r.payload_hash,
		absentSinceMs: toMs(r.absent_since),
		absentRuns: Number(r.absent_runs),
	});

	/** One bounded delete; returns the deleted row count. */
	async function batchDelete(statement: SQL): Promise<number> {
		return countOf(await inTx((tx) => tx.execute(statement)));
	}

	return {
		async listPairs() {
			// Active live copy targets with a funded tenant wallet. The activation predicate is the
			// mirror's own (`dbTargetSource.listAllActive`): target not disabled, an unrevoked
			// connection with an unrevoked, unexpired grant. Live = `privy_live` with a funder
			// address (the address the Data API book belongs to). Funded = the latest balance
			// snapshot does not show zero collateral; no snapshot counts as funded, because the
			// observation writer that makes snapshots is off on candidate-a and preview.
			const rows = await inTx((tx) =>
				tx
					.select({
						billingAccountId: polyCopyTradeTargets.billingAccountId,
						targetWallet: polyCopyTradeTargets.targetWallet,
						funder: polyWalletConnections.funderAddress,
					})
					.from(polyCopyTradeTargets)
					.innerJoin(
						polyWalletConnections,
						and(
							eq(
								polyWalletConnections.billingAccountId,
								polyCopyTradeTargets.billingAccountId,
							),
							eq(polyWalletConnections.kind, "privy_live"),
							isNull(polyWalletConnections.revokedAt),
						),
					)
					.where(
						and(
							isNull(polyCopyTradeTargets.disabledAt),
							sql`${polyWalletConnections.funderAddress} IS NOT NULL`,
							sql`EXISTS (
                SELECT 1 FROM ${polyWalletGrants} g
                 WHERE g.wallet_connection_id = ${polyWalletConnections.id}
                   AND g.revoked_at IS NULL
                   AND (g.expires_at IS NULL OR g.expires_at > now())
              )`,
							sql`NOT EXISTS (
                SELECT 1 FROM ${polyWalletBalanceSnapshots} s
                 WHERE s.billing_account_id = ${polyWalletConnections.billingAccountId}
                   AND lower(s.address) = lower(${polyWalletConnections.funderAddress})
                   AND s.status = 'ok'
                   AND coalesce(s.usdc_e, 0) + coalesce(s.pusd, 0) = 0
              )`,
						),
					),
			);
			const seen = new Set<string>();
			const pairs: MarketDeltaPair[] = [];
			for (const row of rows) {
				const ourWallet = (row.funder ?? "").toLowerCase();
				const targetWallet = row.targetWallet.toLowerCase();
				const shaped = /^0x[0-9a-f]{40}$/;
				if (!shaped.test(ourWallet) || !shaped.test(targetWallet)) continue;
				const key = `${ourWallet}|${targetWallet}`;
				if (seen.has(key)) continue;
				seen.add(key);
				pairs.push({
					billingAccountId: row.billingAccountId,
					ourWallet,
					targetWallet,
				});
			}
			return pairs;
		},

		async newestRunStartedAtMs() {
			const rows = rowsOf<{ started_at: Date | string | null }>(
				await inTx((tx) =>
					tx.execute(
						sql`SELECT max(started_at) AS started_at FROM poly_market_delta_runs`,
					),
				),
			);
			return toMs(rows[0]?.started_at);
		},

		async latestRuns(wallets, perWallet) {
			if (wallets.length === 0) return [];
			const rows = rowsOf<{
				wallet_address: string;
				complete: boolean;
				reason: string | null;
			}>(
				await inTx((tx) =>
					tx.execute(sql`
            SELECT wallet_address, complete, reason
              FROM (
                SELECT wallet_address, complete, reason, started_at,
                       row_number() OVER (PARTITION BY wallet_address ORDER BY started_at DESC) AS rn
                  FROM poly_market_delta_runs
                 WHERE wallet_address IN (${sql.join(
										wallets.map((w) => sql`${w}`),
										sql`, `,
									)})) x
             WHERE rn <= ${perWallet}
             ORDER BY wallet_address, started_at DESC
          `),
				),
			);
			return rows.map((r) => ({
				walletAddress: r.wallet_address,
				complete: r.complete,
				reason: r.reason,
			}));
		},

		async requestsSince(sinceMs) {
			const rows = rowsOf<{ n: string | number | null }>(
				await inTx((tx) =>
					tx.execute(sql`
            SELECT coalesce(sum(requests), 0) AS n
              FROM poly_market_delta_runs
             WHERE started_at >= ${iso(sinceMs)}::timestamptz
          `),
				),
			);
			return Number(rows[0]?.n ?? 0);
		},

		async latestBackfillMarker(walletAddress) {
			const rows = rowsOf<{ complete: boolean; reason: string | null }>(
				await inTx((tx) =>
					tx.execute(sql`
            SELECT complete, reason
              FROM poly_market_delta_runs
             WHERE wallet_address = ${walletAddress}
               AND (complete OR reason LIKE 'backfill_%')
             ORDER BY started_at DESC
             LIMIT 1
          `),
				),
			);
			const row = rows[0];
			return row ? { complete: row.complete, reason: row.reason } : null;
		},

		async openRun(run) {
			await inTx((tx) => upsertRun(tx, run));
		},

		async loadLegs(walletAddress, status, startSec, endSec) {
			const rows = rowsOf<LegRow>(
				await inTx((tx) =>
					tx.execute(sql`
            SELECT ${LEG_COLUMNS}
              FROM poly_public_position_legs
             WHERE wallet_address = ${walletAddress}
               AND status = ${status}
               AND last_event_at >= to_timestamp(${startSec})
               AND last_event_at <= to_timestamp(${endSec})
          `),
				),
			);
			return rows.map(toStoredLeg);
		},

		async loadPendingMarkets(walletAddress, sinceMs, limit) {
			const rows = rowsOf<{ market: string }>(
				await inTx((tx) =>
					tx.execute(sql`
            SELECT coalesce(l.event_slug, l.condition_id) AS market
              FROM poly_public_position_legs l
              LEFT JOIN poly_market_resolutions r ON r.condition_id = l.condition_id
             WHERE l.wallet_address = ${walletAddress}
               AND l.last_event_at >= ${iso(sinceMs)}::timestamptz
               AND (r.condition_id IS NULL
                    OR (l.event_slug IS NOT NULL AND r.event_closed IS NOT TRUE))
             GROUP BY 1
             ORDER BY max(l.last_event_at) DESC, 1
             LIMIT ${limit}
          `),
				),
			);
			return rows.map((r) => r.market);
		},

		async loadStoredLegsForMarkets(walletAddress, markets) {
			const out: StoredLeg[] = [];
			for (const part of chunks([...new Set(markets)], MARKET_CHUNK)) {
				const list = sql.join(
					part.map((m) => sql`${m}`),
					sql`, `,
				);
				const rows = rowsOf<LegRow>(
					await inTx((tx) =>
						tx.execute(sql`
              SELECT ${LEG_COLUMNS}
                FROM poly_public_position_legs
               WHERE wallet_address = ${walletAddress}
                 AND (event_slug IN (${list})
                   OR (event_slug IS NULL AND condition_id IN (${list})))
            `),
					),
				);
				for (const r of rows) out.push(toStoredLeg(r));
			}
			return out;
		},

		async loadResolutions(conditionIds) {
			const out: StoredResolution[] = [];
			for (const part of chunks([...new Set(conditionIds)], MARKET_CHUNK)) {
				const rows = rowsOf<{
					condition_id: string;
					event_slug: string | null;
					event_id: string | null;
					title: string | null;
					token_ids: unknown;
					outcomes: unknown;
					payouts: unknown;
					closed_time: Date | string;
					event_closed: boolean | null;
					event_closed_time: Date | string | null;
				}>(
					await inTx((tx) =>
						tx.execute(sql`
              SELECT condition_id, event_slug, event_id, title, token_ids, outcomes,
                     payouts, closed_time, event_closed, event_closed_time
                FROM poly_market_resolutions
               WHERE condition_id IN (${sql.join(
									part.map((c) => sql`${c}`),
									sql`, `,
								)})
            `),
					),
				);
				for (const r of rows) {
					out.push({
						conditionId: r.condition_id,
						eventSlug: r.event_slug,
						eventId: r.event_id,
						title: r.title,
						tokenIds: textArray(r.token_ids) ?? [],
						outcomes: textArray(r.outcomes),
						payouts: numberArray(r.payouts),
						closedTimeMs: new Date(r.closed_time).getTime(),
						eventClosed: r.event_closed,
						eventClosedTimeMs: toMs(r.event_closed_time),
					});
				}
			}
			return out;
		},

		async upsertResolutions(rows) {
			for (const part of chunks(rows, STATEMENT_ROWS)) {
				await inTx((tx) =>
					tx
						.insert(polyMarketResolutions)
						.values(
							part.map((r) => ({
								conditionId: r.conditionId,
								eventSlug: r.eventSlug,
								eventId: r.eventId,
								title: r.title,
								tokenIds: [...r.tokenIds],
								outcomes: r.outcomes === null ? null : [...r.outcomes],
								payouts: [...r.payouts],
								closedTime: new Date(r.closedTimeMs),
								eventClosed: r.eventClosed,
								eventClosedTime:
									r.eventClosedTimeMs === null
										? null
										: new Date(r.eventClosedTimeMs),
							})),
						)
						.onConflictDoUpdate({
							target: polyMarketResolutions.conditionId,
							set: {
								eventSlug: sql`excluded.event_slug`,
								eventId: sql`excluded.event_id`,
								title: sql`excluded.title`,
								tokenIds: sql`excluded.token_ids`,
								outcomes: sql`excluded.outcomes`,
								payouts: sql`excluded.payouts`,
								closedTime: sql`excluded.closed_time`,
								eventClosed: sql`excluded.event_closed`,
								eventClosedTime: sql`excluded.event_closed_time`,
								updatedAt: sql`now()`,
							},
						})
						.then(() => undefined),
				);
			}
		},

		async loadOutcomePayouts(conditionIds) {
			const out: OutcomePayout[] = [];
			for (const part of chunks([...new Set(conditionIds)], MARKET_CHUNK)) {
				const rows = rowsOf<{
					condition_id: string;
					token_id: string;
					outcome: string;
					payout: number | string | null;
				}>(
					await inTx((tx) =>
						tx.execute(sql`
              SELECT lower(condition_id) AS condition_id, token_id, outcome, payout
                FROM poly_market_outcomes
               WHERE lower(condition_id) IN (${sql.join(
									part.map((c) => sql`${c}`),
									sql`, `,
								)})
            `),
					),
				);
				for (const r of rows) {
					const explicit = toNumberOrNull(r.payout);
					out.push({
						conditionId: r.condition_id,
						tokenId: r.token_id,
						payout:
							explicit ??
							(r.outcome === "winner" ? 1 : r.outcome === "loser" ? 0 : null),
					});
				}
			}
			return out;
		},

		async loadReferencedMarkets(walletAddress, markets) {
			const out = new Set<string>();
			for (const part of chunks([...new Set(markets)], MARKET_CHUNK)) {
				const rows = rowsOf<{ market: string }>(
					await inTx((tx) =>
						tx.execute(sql`
              SELECT DISTINCT market
                FROM poly_market_delta_rows
               WHERE market IN (${sql.join(
									part.map((m) => sql`${m}`),
									sql`, `,
								)})
                 AND (our_wallet = ${walletAddress} OR target_wallet = ${walletAddress})
            `),
					),
				);
				for (const r of rows) out.add(r.market);
			}
			return out;
		},

		async loadExistingRows(ourWallet, calculatorVersion, sinceMs) {
			const rows = rowsOf<{
				target_wallet: string;
				market: string;
				row_hash: string;
				finished_at: Date | string;
			}>(
				await inTx((tx) =>
					tx.execute(sql`
            SELECT target_wallet, market, row_hash, finished_at
              FROM poly_market_delta_rows
             WHERE our_wallet = ${ourWallet}
               AND calculator_version = ${calculatorVersion}
               AND finished_at >= ${iso(sinceMs)}::timestamptz
          `),
				),
			);
			return rows.map((r) => ({
				targetWallet: r.target_wallet,
				market: r.market,
				rowHash: r.row_hash,
				finishedAtMs: new Date(r.finished_at).getTime(),
			}));
		},

		async loadRebuildMarkets(ourWallet, calculatorVersion, limit) {
			const rows = rowsOf<{ market: string }>(
				await inTx((tx) =>
					tx.execute(sql`
            SELECT DISTINCT o.market
              FROM poly_market_delta_rows o
             WHERE o.our_wallet = ${ourWallet}
               AND o.calculator_version < ${calculatorVersion}
               AND NOT EXISTS (
                 SELECT 1 FROM poly_market_delta_rows n
                  WHERE n.our_wallet = o.our_wallet
                    AND n.target_wallet = o.target_wallet
                    AND n.market = o.market
                    AND n.calculator_version = ${calculatorVersion})
             ORDER BY o.market
             LIMIT ${limit}
          `),
				),
			);
			return rows.map((r) => r.market);
		},

		async writeWallet(write) {
			// Bulk legs first, in bounded transactions (an idempotent upsert; a crash here leaves the
			// run row `running` and no new row, and the next hour redoes it). The last transaction
			// carries the remaining legs, the tombstones, the drops, the rows and the run row.
			const head = write.legUpserts.slice(
				0,
				Math.max(0, write.legUpserts.length - LEG_CHUNK_PER_TX),
			);
			const tail = write.legUpserts.slice(head.length);
			for (const part of chunks(head, LEG_CHUNK_PER_TX)) {
				await inTx((tx) =>
					upsertLegs(tx, write.walletAddress, write.runId, part),
				);
			}
			await inTx(async (tx) => {
				await upsertLegs(tx, write.walletAddress, write.runId, tail);
				await tombstoneLegs(
					tx,
					write.walletAddress,
					write.runId,
					write.legTombstones,
				);
				await deleteLegs(tx, write.walletAddress, write.legDeletes);
				await upsertRows(tx, write.runId, write.rows);
				await upsertRun(tx, write.run);
			});
		},

		async writeRunOnly(run) {
			await inTx((tx) => upsertRun(tx, run));
		},

		async abandonStaleRuns(startedBeforeMs) {
			// A run row still `running` after its tick could have ended was left by a dead process.
			return countOf(
				await inTx((tx) =>
					tx.execute(sql`
            UPDATE poly_market_delta_runs
               SET reason = 'abandoned', ended_at = now()
             WHERE ended_at IS NULL
               AND started_at < ${iso(startedBeforeMs)}::timestamptz
          `),
				),
			);
		},

		async retain(p) {
			const counts: RetentionCounts = {
				abandonedRuns: 0, // set by the caller from `abandonStaleRuns`
				supersededRows: 0,
				unreferencedLegs: 0,
				orphanResolutions: 0,
				unresolvedLegs: 0,
				expiredRuns: 0,
			};
			// An older calculator version expires only once the current version holds the same row.
			counts.supersededRows = await batchDelete(sql`
        DELETE FROM poly_market_delta_rows d
         USING (
           SELECT o.our_wallet, o.target_wallet, o.market, o.calculator_version
             FROM poly_market_delta_rows o
            WHERE o.calculator_version < ${p.calculatorVersion}
              AND o.updated_at < ${iso(p.supersededRowsBeforeMs)}::timestamptz
              AND EXISTS (
                SELECT 1 FROM poly_market_delta_rows n
                 WHERE n.our_wallet = o.our_wallet
                   AND n.target_wallet = o.target_wallet
                   AND n.market = o.market
                   AND n.calculator_version = ${p.calculatorVersion})
            LIMIT ${p.batch}) AS doomed
         WHERE d.our_wallet = doomed.our_wallet
           AND d.target_wallet = doomed.target_wallet
           AND d.market = doomed.market
           AND d.calculator_version = doomed.calculator_version
      `);
			// Every pass reads a bounded band through an index, so the hourly cost does not grow
			// with history. A leg that a row names is never deleted, whatever its age.
			// Pass 1: legs of events that closed 7 to 21 days ago and that no delta row names.
			// The band comes from the `event_closed_time` index; the legs come from the condition index.
			for (const wallet of p.wallets) {
				counts.unreferencedLegs += await batchDelete(sql`
          DELETE FROM poly_public_position_legs l
           USING (
             SELECT x.wallet_address, x.condition_id, x.token_id, x.status
               FROM poly_market_resolutions r
               JOIN poly_public_position_legs x ON x.condition_id = r.condition_id
              WHERE r.event_closed IS TRUE
                AND r.event_closed_time >= ${iso(p.eventClosedAfterMs)}::timestamptz
                AND r.event_closed_time < ${iso(p.eventClosedBeforeMs)}::timestamptz
                AND x.wallet_address = ${wallet}
                AND NOT EXISTS (
                  SELECT 1 FROM poly_market_delta_rows d
                   WHERE d.market = coalesce(x.event_slug, x.condition_id)
                     AND (d.our_wallet = x.wallet_address OR d.target_wallet = x.wallet_address))
              LIMIT ${p.batch}) AS doomed
           WHERE l.wallet_address = doomed.wallet_address
             AND l.condition_id = doomed.condition_id
             AND l.token_id = doomed.token_id
             AND l.status = doomed.status
        `);
				// Pass 2: the age fallback. A leg with no resolution row (a market that never
				// resolved) is released once its last trade is 180 to 210 days old. The band comes
				// from the (wallet, status, last_event_at) index.
				counts.unresolvedLegs += await batchDelete(sql`
          DELETE FROM poly_public_position_legs l
           USING (
             SELECT x.wallet_address, x.condition_id, x.token_id, x.status
               FROM poly_public_position_legs x
              WHERE x.wallet_address = ${wallet}
                AND x.status IN ('CLOSED', 'REDEEMABLE')
                AND x.last_event_at >= ${iso(p.unresolvedLegAfterMs)}::timestamptz
                AND x.last_event_at < ${iso(p.unresolvedLegBeforeMs)}::timestamptz
                AND NOT EXISTS (
                  SELECT 1 FROM poly_market_resolutions r WHERE r.condition_id = x.condition_id)
                AND NOT EXISTS (
                  SELECT 1 FROM poly_market_delta_rows d
                   WHERE d.market = coalesce(x.event_slug, x.condition_id)
                     AND (d.our_wallet = x.wallet_address OR d.target_wallet = x.wallet_address))
              LIMIT ${p.batch}) AS doomed
           WHERE l.wallet_address = doomed.wallet_address
             AND l.condition_id = doomed.condition_id
             AND l.token_id = doomed.token_id
             AND l.status = doomed.status
        `);
			}
			// A resolution of a closed event that no leg names has no reader (same band).
			counts.orphanResolutions = await batchDelete(sql`
        DELETE FROM poly_market_resolutions r
         USING (
           SELECT x.condition_id
             FROM poly_market_resolutions x
            WHERE x.event_closed IS TRUE
              AND x.event_closed_time >= ${iso(p.eventClosedAfterMs)}::timestamptz
              AND x.event_closed_time < ${iso(p.eventClosedBeforeMs)}::timestamptz
              AND NOT EXISTS (
                SELECT 1 FROM poly_public_position_legs l WHERE l.condition_id = x.condition_id)
            LIMIT ${p.batch}) AS doomed
         WHERE r.condition_id = doomed.condition_id
      `);
			// Run lineage: 14 days, except what the readers and the backfill resume still need.
			counts.expiredRuns = await batchDelete(sql`
        DELETE FROM poly_market_delta_runs d
         USING (
           SELECT r.id
             FROM poly_market_delta_runs r
            WHERE r.started_at < ${iso(p.runsBeforeMs)}::timestamptz
              AND r.ended_at IS NOT NULL
              AND NOT (r.complete AND NOT EXISTS (
                SELECT 1 FROM poly_market_delta_runs n
                 WHERE n.wallet_address = r.wallet_address AND n.complete
                   AND n.started_at > r.started_at))
              AND NOT (coalesce(r.reason LIKE 'backfill_%', false) AND NOT EXISTS (
                SELECT 1 FROM poly_market_delta_runs n
                 WHERE n.wallet_address = r.wallet_address
                   AND (n.complete OR n.reason LIKE 'backfill_%')
                   AND n.started_at > r.started_at))
            LIMIT ${p.batch}) AS doomed
         WHERE d.id = doomed.id
      `);
			return counts;
		},
	};
}

export type { Db as MarketDeltaDb };
