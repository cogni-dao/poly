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
 *   - PUBLIC_LEGS_NO_RLS: legs and runs are public/internal tables on the service role;
 *     `poly_market_delta_rows` is FORCE RLS and the service role bypasses it.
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
	polyPublicPositionLegs,
} from "@cogni/db-schema/market-delta";
import { and, eq, isNull, sql } from "drizzle-orm";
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

/** What the walk compares a freshly read leg against. */
export interface StoredLegState extends StoredLegKey {
	payloadHash: string;
	settlePrice: number | null;
	closedTimeMs: number | null;
	/** Gamma `events[0].closed` of the condition's event, as last read; null until read. */
	eventClosed: boolean | null;
	/** Gamma event `closedTime`; null until closed or unparsable. */
	eventClosedTimeMs: number | null;
}

/** A stored leg read back with its payload, for markets the calculator recomputes. */
export interface StoredLegWithPayload extends StoredLegState {
	eventSlug: string | null;
	lastEventAtMs: number | null;
	payload: Record<string, unknown>;
}

export interface ExistingRowState {
	targetWallet: string;
	market: string;
	rowHash: string;
	finishedAtMs: number;
}

export interface LegUpsert extends StoredLegKey {
	eventSlug: string | null;
	lastEventAtMs: number | null;
	payload: Record<string, unknown>;
	payloadHash: string;
	settlePrice: number | null;
	closedTimeMs: number | null;
	eventClosed: boolean | null;
	eventClosedTimeMs: number | null;
}

export interface LegSettleUpdate extends StoredLegKey {
	settlePrice: number | null;
	closedTimeMs: number | null;
	eventClosed: boolean | null;
	eventClosedTimeMs: number | null;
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
	endedAtMs: number;
	complete: boolean;
	reason: string | null;
	pages: number;
	requests: number;
	changedLegs: number;
	changedRows: number;
	stuckEvents: number;
}

/** Everything one wallet's transaction writes. Prepared entirely before `BEGIN`. */
export interface WalletWrite {
	run: RunRecord;
	walletAddress: string;
	legUpserts: readonly LegUpsert[];
	legSettleUpdates: readonly LegSettleUpdate[];
	/** Legs a complete walk no longer returns, or that a walked leg of another status replaced. */
	legDeletes: readonly StoredLegKey[];
	rows: readonly RowUpsert[];
	runId: string;
}

/** The store port of the writer. */
export interface MarketDeltaStore {
	listPairs(): Promise<readonly MarketDeltaPair[]>;
	/** Start time of the newest run of any wallet; null when there is none. */
	newestRunStartedAtMs(): Promise<number | null>;
	/**
	 * The resume state of one wallet's one-time CLOSED backfill: the reason text of the newest
	 * run that is either a pending-backfill run or a complete run (a complete run means the
	 * backfill finished). Incomplete runs of any other reason are ignored.
	 */
	latestBackfillMarker(
		walletAddress: string,
	): Promise<{ complete: boolean; reason: string | null } | null>;
	/** Stored legs of one status whose `last_event_at` is inside [startSec, endSec]. */
	loadStoredLegStates(
		walletAddress: string,
		status: "CLOSED" | "REDEEMABLE",
		startSec: number,
		endSec: number,
	): Promise<readonly StoredLegState[]>;
	/**
	 * Markets (event slug, else condition id) of the wallet's stored legs that are not finished
	 * by what the store knows: no settle price, or an event not known closed. A market whose
	 * legs all left the walk windows still finishes later, so the writer keeps asking about it.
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
	): Promise<readonly StoredLegWithPayload[]>;
	loadExistingRows(
		ourWallet: string,
		calculatorVersion: number,
		sinceMs: number,
	): Promise<readonly ExistingRowState[]>;
	/** One transaction (or a few for a bulk first run) that only writes. */
	writeWallet(write: WalletWrite): Promise<void>;
	/** Run row only (an incomplete walk writes no leg and no row). */
	writeRunOnly(run: RunRecord): Promise<void>;
	/**
	 * Delete legs 35 days after their condition closed (an unresolved leg: 35 days after its
	 * last trade) unless a fresh row still needs them.
	 */
	deleteExpiredLegs(
		walletAddress: string,
		olderThanMs: number,
	): Promise<number>;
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

export function createDrizzleMarketDeltaStore(deps: {
	db: Db;
	statementTimeoutMs?: number;
}): MarketDeltaStore {
	const timeoutMs = deps.statementTimeoutMs ?? WRITER_STATEMENT_TIMEOUT_MS;
	const base = deps.db as unknown as {
		transaction: <R>(cb: (tx: Db) => Promise<R>) => Promise<R>;
	};

	/** One short transaction with a Postgres-enforced statement ceiling (SET LOCAL does not leak through the pool). */
	const inTx = <R>(fn: (tx: Db) => Promise<R>): Promise<R> =>
		base.transaction(async (tx) => {
			await tx.execute(
				sql.raw(`SET LOCAL statement_timeout = ${Math.trunc(timeoutMs)}`),
			);
			return fn(tx);
		});

	const runValues = (run: RunRecord) => ({
		id: run.id,
		walletAddress: run.walletAddress,
		calculatorVersion: run.calculatorVersion,
		windowStart: new Date(run.windowStartMs),
		windowEnd: new Date(run.windowEndMs),
		startedAt: new Date(run.startedAtMs),
		endedAt: new Date(run.endedAtMs),
		complete: run.complete,
		reason: run.reason,
		pages: run.pages,
		requests: run.requests,
		changedLegs: run.changedLegs,
		changedRows: run.changedRows,
		stuckEvents: run.stuckEvents,
	});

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
						payload: leg.payload,
						payloadHash: leg.payloadHash,
						settlePrice: num(leg.settlePrice),
						closedTime:
							leg.closedTimeMs === null ? null : new Date(leg.closedTimeMs),
						eventClosed: leg.eventClosed,
						eventClosedTime:
							leg.eventClosedTimeMs === null
								? null
								: new Date(leg.eventClosedTimeMs),
						runId,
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
						payload: sql`excluded.payload`,
						payloadHash: sql`excluded.payload_hash`,
						settlePrice: sql`excluded.settle_price`,
						closedTime: sql`excluded.closed_time`,
						eventClosed: sql`excluded.event_closed`,
						eventClosedTime: sql`excluded.event_closed_time`,
						runId: sql`excluded.run_id`,
						updatedAt: sql`now()`,
					},
				});
		}
	}

	async function updateSettles(
		tx: Db,
		walletAddress: string,
		updates: readonly LegSettleUpdate[],
	): Promise<void> {
		for (const part of chunks(updates, STATEMENT_ROWS)) {
			const values = sql.join(
				part.map(
					(u) =>
						sql`(${u.conditionId}, ${u.tokenId}, ${u.status}, ${num(u.settlePrice)}::numeric, ${
							u.closedTimeMs === null ? null : iso(u.closedTimeMs)
						}::timestamptz, ${u.eventClosed}::boolean, ${
							u.eventClosedTimeMs === null ? null : iso(u.eventClosedTimeMs)
						}::timestamptz)`,
				),
				sql`, `,
			);
			await tx.execute(sql`
        UPDATE poly_public_position_legs AS l
           SET settle_price = v.settle_price,
               closed_time = v.closed_time,
               event_closed = v.event_closed,
               event_closed_time = v.event_closed_time,
               updated_at = now()
          FROM (VALUES ${values}) AS v(condition_id, token_id, status, settle_price, closed_time, event_closed, event_closed_time)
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
			const value = rows[0]?.started_at;
			return value ? new Date(value).getTime() : null;
		},

		async latestBackfillMarker(walletAddress) {
			const rows = rowsOf<{ complete: boolean; reason: string | null }>(
				await inTx((tx) =>
					tx.execute(sql`
            SELECT complete, reason
              FROM poly_market_delta_runs
             WHERE wallet_address = ${walletAddress}
               AND (complete OR reason LIKE 'backfill_pending:%')
             ORDER BY started_at DESC
             LIMIT 1
          `),
				),
			);
			const row = rows[0];
			return row ? { complete: row.complete, reason: row.reason } : null;
		},

		async loadStoredLegStates(walletAddress, status, startSec, endSec) {
			const rows = rowsOf<{
				condition_id: string;
				token_id: string;
				payload_hash: string;
				settle_price: string | null;
				closed_time: Date | string | null;
				event_closed: boolean | null;
				event_closed_time: Date | string | null;
			}>(
				await inTx((tx) =>
					tx.execute(sql`
            SELECT condition_id, token_id, payload_hash, settle_price, closed_time,
                   event_closed, event_closed_time
              FROM poly_public_position_legs
             WHERE wallet_address = ${walletAddress}
               AND status = ${status}
               AND last_event_at >= to_timestamp(${startSec})
               AND last_event_at <= to_timestamp(${endSec})
          `),
				),
			);
			return rows.map((r) => ({
				conditionId: r.condition_id,
				tokenId: r.token_id,
				status,
				payloadHash: r.payload_hash,
				settlePrice: toNumberOrNull(r.settle_price),
				closedTimeMs: r.closed_time ? new Date(r.closed_time).getTime() : null,
				eventClosed: r.event_closed,
				eventClosedTimeMs: r.event_closed_time
					? new Date(r.event_closed_time).getTime()
					: null,
			}));
		},

		async loadPendingMarkets(walletAddress, sinceMs, limit) {
			const rows = rowsOf<{ market: string }>(
				await inTx((tx) =>
					tx.execute(sql`
            SELECT DISTINCT coalesce(event_slug, condition_id) AS market
              FROM poly_public_position_legs
             WHERE wallet_address = ${walletAddress}
               AND last_event_at >= ${iso(sinceMs)}::timestamptz
               AND (settle_price IS NULL
                    OR closed_time IS NULL
                    OR (event_slug IS NOT NULL AND event_closed IS NOT TRUE))
             LIMIT ${limit}
          `),
				),
			);
			return rows.map((r) => r.market);
		},

		async loadStoredLegsForMarkets(walletAddress, markets) {
			const out: StoredLegWithPayload[] = [];
			for (const part of chunks([...new Set(markets)], MARKET_CHUNK)) {
				const rows = rowsOf<{
					condition_id: string;
					token_id: string;
					status: "CLOSED" | "REDEEMABLE";
					event_slug: string | null;
					last_event_at: Date | string | null;
					payload: Record<string, unknown>;
					payload_hash: string;
					settle_price: string | null;
					closed_time: Date | string | null;
					event_closed: boolean | null;
					event_closed_time: Date | string | null;
				}>(
					await inTx((tx) =>
						tx.execute(sql`
              SELECT condition_id, token_id, status, event_slug, last_event_at,
                     payload, payload_hash, settle_price, closed_time,
                     event_closed, event_closed_time
                FROM poly_public_position_legs
               WHERE wallet_address = ${walletAddress}
                 AND (event_slug IN (${sql.join(
										part.map((m) => sql`${m}`),
										sql`, `,
									)})
                   OR (event_slug IS NULL AND condition_id IN (${sql.join(
											part.map((m) => sql`${m}`),
											sql`, `,
										)})))
            `),
					),
				);
				for (const r of rows) {
					out.push({
						conditionId: r.condition_id,
						tokenId: r.token_id,
						status: r.status,
						eventSlug: r.event_slug,
						lastEventAtMs: r.last_event_at
							? new Date(r.last_event_at).getTime()
							: null,
						payload: r.payload,
						payloadHash: r.payload_hash,
						settlePrice: toNumberOrNull(r.settle_price),
						closedTimeMs: r.closed_time
							? new Date(r.closed_time).getTime()
							: null,
						eventClosed: r.event_closed,
						eventClosedTimeMs: r.event_closed_time
							? new Date(r.event_closed_time).getTime()
							: null,
					});
				}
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

		async writeWallet(write) {
			// Bulk legs first, in bounded transactions (an idempotent upsert; a crash here leaves no
			// run row and no new row, and the next hour redoes it). The last transaction carries the
			// remaining legs, the settle updates, the stale-leg removals, the rows and the run row.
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
				await updateSettles(tx, write.walletAddress, write.legSettleUpdates);
				await deleteLegs(tx, write.walletAddress, write.legDeletes);
				await upsertRows(tx, write.runId, write.rows);
				await tx.insert(polyMarketDeltaRuns).values(runValues(write.run));
			});
		},

		async writeRunOnly(run) {
			await inTx((tx) =>
				tx
					.insert(polyMarketDeltaRuns)
					.values(runValues(run))
					.then(() => undefined),
			);
		},

		async deleteExpiredLegs(walletAddress, olderThanMs) {
			const result = await inTx((tx) =>
				tx.execute(sql`
          DELETE FROM poly_public_position_legs AS l
           WHERE l.wallet_address = ${walletAddress}
             AND ((l.closed_time IS NOT NULL AND l.closed_time < ${iso(olderThanMs)}::timestamptz)
               OR (l.closed_time IS NULL AND l.last_event_at < ${iso(olderThanMs)}::timestamptz))
             AND NOT EXISTS (
               SELECT 1 FROM poly_market_delta_rows r
                WHERE (r.our_wallet = l.wallet_address OR r.target_wallet = l.wallet_address)
                  AND r.market = coalesce(l.event_slug, l.condition_id)
                  AND r.finished_at >= ${iso(olderThanMs)}::timestamptz
             )
        `),
			);
			const count =
				(result as { count?: number; rowCount?: number }).count ??
				(result as { rowCount?: number }).rowCount;
			return typeof count === "number" ? count : 0;
		},
	};
}

export type { Db as MarketDeltaDb };
