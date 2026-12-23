// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/decisions-retention-report`
 * Purpose: Measure `poly_copy_trade_decisions` for the decision-retention dry run (task.1791071201): the last 24 hours by (algorithm, outcome) with
 *   stored bytes, and what a delete of the maker's expired `skipped` rows would remove. It deletes nothing.
 * Scope: One bounded read-only transaction and the pure shaping of its rows. No scheduling (the job owns cadence), no writes.
 * Invariants:
 *   - DRY_RUN_ONLY: every statement is a SELECT. The mode is a constant of code (`decisionsRetentionModeFor`): every environment reads `dry_run` until a
 *     separate, approved change turns a delete on (poly-storage-retention: decision rows are not touched without it).
 *   - BOUNDED_READ: one transaction, `SET LOCAL statement_timeout = '5s'`; the 24-hour composition uses `poly_copy_trade_decisions_decided_at_idx`; the
 *     eligible sample reads at most `ELIGIBLE_SAMPLE_ROWS` rows through the partial index `poly_copy_trade_decisions_maker_skipped_idx`.
 *   - INDEX_OR_SKIP: when that partial index is absent or invalid the eligible sample is not read (`index_ready: false`); the job never scans for it.
 *   - STORED_BYTES: sizes are `pg_column_size` of the stored `intent` and `receipt` values (heap and TOAST, as stored); they exclude the other columns
 *     and the 11 indexes, so they are a lower bound of a row's cost. Total bytes per live row comes from the relation gauges, not from here.
 *   - SAME_PREDICATE_AS_DELETE: the eligible set below is the set a delete would remove: maker algorithm, `skipped`, older than `MAKER_SKIPPED_RETENTION_DAYS`,
 *     minus rows whose input snapshot still exists and the account's newest budget row.
 * Side-effects: `sampleDecisionsRetentionReport` runs one short read-only transaction on the service pool.
 * Links: https://poly.cognidao.org/knowledge/poly-database-expert, https://poly.cognidao.org/knowledge/poly-storage-retention, work/items/task.1791071201
 * @public
 */

import { type SQL, sql } from "drizzle-orm";

/** The maker algorithm whose `skipped` rows expire. Copy-side skips and every placed and error row are kept. */
export const DECISIONS_MAKER_ALGORITHM_ID = "poly.market-maker.two-sided";
/** Age after which a maker `skipped` row is eligible. Equals the tape retention of task.1791071199. */
export const MAKER_SKIPPED_RETENTION_DAYS = 14;
/** Oldest eligible-candidate rows read per report. */
export const ELIGIBLE_SAMPLE_ROWS = 20_000;
/** The partial index the eligible read needs (migration 0133, built by the hydration manifest). */
export const MAKER_SKIPPED_INDEX =
	"poly_copy_trade_decisions_maker_skipped_idx";

export type DecisionsRetentionMode = "dry_run";

/** Every environment is a dry run: turning a delete on is a separate approved change (poly-storage-retention). */
export function decisionsRetentionModeFor(
	_deployEnvironment: string | undefined,
): DecisionsRetentionMode {
	return "dry_run";
}

export interface DecisionsCompositionRow {
	/** `algorithm_id`, or `legacy` for a row with none. */
	readonly algorithm: string;
	readonly outcome: string;
	readonly rows: number;
	readonly intentBytes: number;
	readonly receiptBytes: number;
}

export interface DecisionsEligibleSample {
	/** Candidate rows read (oldest maker skipped older than the retention window), at most `ELIGIBLE_SAMPLE_ROWS`. */
	readonly sampled: number;
	/** Rows a delete would remove. */
	readonly eligible: number;
	readonly eligibleIntentBytes: number;
	/** Candidate rows kept because their input snapshot still exists. */
	readonly keptSnapshotExists: number;
	/** Candidate rows kept because they are the account's newest budget row. */
	readonly keptNewestBudgetRow: number;
	/** True when the sample read the oldest candidates only (more may exist beyond the sample cap). */
	readonly capped: boolean;
}

export interface DecisionsRetentionReport {
	readonly mode: DecisionsRetentionMode;
	readonly retentionDays: number;
	readonly composition24h: readonly DecisionsCompositionRow[];
	readonly indexReady: boolean;
	/** Null when the partial index is not ready. */
	readonly eligible: DecisionsEligibleSample | null;
}

export interface DecisionsReportTx {
	execute(query: SQL): Promise<unknown>;
}

export interface DecisionsReportDb {
	transaction<T>(fn: (tx: DecisionsReportTx) => Promise<T>): Promise<T>;
}

/** `execute()` returns a bare array on postgres-js and `{ rows }` on node-postgres. */
const rowsOf = (result: unknown): Record<string, unknown>[] =>
	Array.isArray(result)
		? (result as Record<string, unknown>[])
		: (((result as { rows?: Record<string, unknown>[] } | null)?.rows ??
				[]) as Record<string, unknown>[]);

function count(value: unknown): number {
	const parsed = typeof value === "number" ? value : Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

/** Pure: shape the composition rows; a row without an outcome is dropped. */
export function shapeComposition(
	rows: readonly Record<string, unknown>[],
): DecisionsCompositionRow[] {
	return rows.flatMap((row) =>
		typeof row.outcome === "string" && row.outcome.length > 0
			? [
					{
						algorithm:
							typeof row.algorithm === "string" && row.algorithm.length > 0
								? row.algorithm
								: "legacy",
						outcome: row.outcome,
						rows: count(row.rows),
						intentBytes: count(row.intent_bytes),
						receiptBytes: count(row.receipt_bytes),
					},
				]
			: [],
	);
}

/** Pure: shape the eligible-sample row; an absent row reads as an empty sample. */
export function shapeEligible(
	row: Record<string, unknown> | undefined,
): DecisionsEligibleSample {
	const sampled = count(row?.sampled);
	return {
		sampled,
		eligible: count(row?.eligible),
		eligibleIntentBytes: count(row?.eligible_intent_bytes),
		keptSnapshotExists: count(row?.kept_snapshot_exists),
		keptNewestBudgetRow: count(row?.kept_newest_budget_row),
		capped: sampled >= ELIGIBLE_SAMPLE_ROWS,
	};
}

export const COMPOSITION_SQL = sql`
  SELECT COALESCE(d.algorithm_id, 'legacy')::text AS algorithm,
         d.outcome::text AS outcome,
         count(*)::text AS rows,
         COALESCE(sum(pg_column_size(d.intent)), 0)::text AS intent_bytes,
         COALESCE(sum(pg_column_size(d.receipt)), 0)::text AS receipt_bytes
    FROM poly_copy_trade_decisions d
   WHERE d.decided_at >= now() - interval '24 hours'
   GROUP BY 1, 2
   ORDER BY count(*) DESC`;

const INDEX_READY_SQL = sql`
  SELECT (EXISTS (
    SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = ${MAKER_SKIPPED_INDEX} AND i.indisvalid AND i.indisready
  )) AS ready`;

// The predicate literals are inlined so the planner can prove the partial index predicate.
export const ELIGIBLE_SQL = sql`
  WITH candidates AS (
    SELECT d.id, d.billing_account_id, d.input_snapshot_id, d.decided_at, pg_column_size(d.intent) AS intent_bytes,
           (d.intent->>'effective_mirror_capital_budget_usdc' IS NOT NULL) AS has_budget_key
      FROM poly_copy_trade_decisions d
     WHERE d.outcome = 'skipped'
       AND d.algorithm_id = 'poly.market-maker.two-sided'
       AND d.decided_at < now() - ${sql.raw(`interval '${MAKER_SKIPPED_RETENTION_DAYS} days'`)}
     ORDER BY d.decided_at
     LIMIT ${sql.raw(String(ELIGIBLE_SAMPLE_ROWS))}
  ), kept AS (
    SELECT c.*,
           EXISTS (SELECT 1 FROM poly_algorithm_input_snapshots s
                    WHERE s.billing_account_id = c.billing_account_id
                      AND s.input_snapshot_id = c.input_snapshot_id) AS snapshot_exists,
           (c.has_budget_key AND NOT EXISTS (
              SELECT 1 FROM poly_copy_trade_decisions n
               WHERE n.billing_account_id = c.billing_account_id
                 AND n.intent->>'effective_mirror_capital_budget_usdc' IS NOT NULL
                 AND n.decided_at > c.decided_at)) AS newest_budget_row
      FROM candidates c
  )
  SELECT count(*)::text AS sampled,
         count(*) FILTER (WHERE NOT snapshot_exists AND NOT newest_budget_row)::text AS eligible,
         COALESCE(sum(intent_bytes) FILTER (WHERE NOT snapshot_exists AND NOT newest_budget_row), 0)::text AS eligible_intent_bytes,
         count(*) FILTER (WHERE snapshot_exists)::text AS kept_snapshot_exists,
         count(*) FILTER (WHERE newest_budget_row)::text AS kept_newest_budget_row
    FROM kept`;

/** One bounded, read-only transaction on the service pool. Deletes nothing. */
export async function sampleDecisionsRetentionReport(
	db: DecisionsReportDb,
	deployEnvironment: string | undefined,
): Promise<DecisionsRetentionReport> {
	return db.transaction(async (tx) => {
		await tx.execute(sql`SET TRANSACTION READ ONLY`);
		await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
		const composition24h = shapeComposition(
			rowsOf(await tx.execute(COMPOSITION_SQL)),
		);
		const ready = rowsOf(await tx.execute(INDEX_READY_SQL))[0]?.ready;
		const indexReady = ready === true || ready === "t" || ready === "true";
		const eligible = indexReady
			? shapeEligible(rowsOf(await tx.execute(ELIGIBLE_SQL))[0])
			: null;
		return {
			mode: decisionsRetentionModeFor(deployEnvironment),
			retentionDays: MAKER_SKIPPED_RETENTION_DAYS,
			composition24h,
			indexReady,
			eligible,
		};
	});
}
