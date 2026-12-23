// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/fills-unresolved-report`
 * Purpose: Name why the order reconciler's cross-tenant read of unresolved orders is slow or fails on preview (task.1791071195 stage 1): the table's status mix and
 *   statistics, the plan of the exact reconciler statement, and how long the exact unresolved predicate takes to count. It changes nothing.
 * Scope: Five independent bounded read-only transactions and the pure shaping of their rows. No scheduling (the job owns cadence), no writes.
 * Invariants:
 *   - READ_ONLY: every statement is a SELECT or an EXPLAIN without ANALYZE; each transaction is `SET TRANSACTION READ ONLY`.
 *   - STEPS_ARE_INDEPENDENT: facts, plan, count, unidentified (task.1791071246) and error groups each run in their own transaction with their own `statement_timeout = '5s'`, so a timeout (57014) in one cannot abort
 *     another and the one-connection service pool is released between steps. The 5 s bounds only this diagnostic; it is not a limit on any product statement.
 *   - BASELINE_STATEMENT: the plan is of `buildUnresolvedOrdersQuery` with arm "all" (shared/db), the single statement the ledger executed before stage 2; the ledger now executes its open and paged canceled arms (same predicate text, split by status). EXPLAIN plans with the bound values (a custom
 *     plan); the executed prepared statement may switch to a generic plan after five runs. Estimates only: the jsonb predicate's selectivity is a default guess, and scan
 *     time and sort time are not separable from them.
 *   - EXPECTED_COUNT_TIMEOUT: the count runs the expensive predicate under 5 s on an environment where the statement takes 6-7 s, so a 57014 is the expected outcome and
 *     reads only as "over 5 s"; the candidate-status counts of the facts step are the cost signal (rows put through the jsonb proofs). A 22P02 would instead name a bad
 *     `filled_size_usdc` reaching the unguarded `::numeric` cast of `acceptedReservation`.
 *   - CODE_ONLY: a failed step reports `sqlstate` and `errorName` from `failureFields`, never a message (NEVER_THE_MESSAGE_OR_DETAIL).
 * Side-effects: five short read-only transactions on the service pool.
 * Links: https://poly.cognidao.org/knowledge/poly-runtime-budgets, https://poly.cognidao.org/knowledge/poly-service-pool-statements, work/items/task.1791071195
 * @public
 */

import { polyCopyTradeFills } from "@cogni/db-schema/copy-trade";
import { type SQL, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import {
	buildUnresolvedOrdersQuery,
	unresolvedOrder,
} from "@/shared/db/order-ledger-predicates";
import { failureFields } from "@/shared/observability/db-error-fields";

/** The statuses the unresolved predicate can match; rows in these statuses are the reconciler's candidates. */
export const CANDIDATE_STATUSES = [
	"pending",
	"open",
	"partial",
	"error",
	"canceled",
] as const;

export interface FillsReportTx {
	execute(query: SQL): Promise<unknown>;
}

export interface FillsReportDb {
	/** Builds the reconciler statement; nothing runs on the connection until a transaction executes it. */
	readonly builder: PostgresJsDatabase<Record<string, unknown>>;
	transaction<T>(fn: (tx: FillsReportTx) => Promise<T>): Promise<T>;
}

export interface StepFailure {
	readonly ok: false;
	readonly durationMs: number;
	readonly sqlstate: string;
	readonly errorName: string;
}

export interface FactsStep {
	readonly ok: true;
	readonly durationMs: number;
	readonly byStatus: Readonly<Record<string, number>>;
	readonly candidates: number;
	readonly stats: {
		readonly liveTuples: number;
		readonly deadTuples: number;
		readonly lastAnalyze: string | null;
		readonly lastAutoanalyze: string | null;
	} | null;
}

export interface PlanSummary {
	readonly topNode: string;
	readonly relations: readonly string[];
	readonly indexes: readonly string[];
	readonly nodeTypes: readonly string[];
	readonly estimatedRows: number;
	readonly totalCost: number;
}

export interface PlanStep {
	readonly ok: true;
	readonly durationMs: number;
	readonly plan: PlanSummary | null;
}

export interface CountStep {
	readonly ok: true;
	readonly durationMs: number;
	readonly unresolved: number;
}

/** One group of `status = 'error'` rows (task.1791071246). `sizeUsdc` is the sum of the rows' `attributes.size_usdc` that parse as a number. */
export interface ErrorGroup {
	readonly mode: string;
	readonly noOrderId: boolean;
	/** The row carries a `non_execution_proof` source (it is retired from the unresolved set when the rest of the proof holds). */
	readonly proven: boolean;
	readonly errorPrefix: string;
	readonly rows: number;
	readonly sizeUsdc: number;
}

/** Unresolved rows the reconciler no longer reads (no `order_id`). */
export interface UnidentifiedStep {
	readonly ok: true;
	readonly durationMs: number;
	readonly unresolvedNoOrderId: number;
}

/** The 20 largest groups of `status = 'error'` rows. */
export interface ErrorGroupsStep {
	readonly ok: true;
	readonly durationMs: number;
	readonly groups: readonly ErrorGroup[];
}

export interface FillsUnresolvedReport {
	readonly facts: FactsStep | StepFailure;
	readonly plan: PlanStep | StepFailure;
	readonly count: CountStep | StepFailure;
	/** task.1791071246: rows the reconciler cannot act on, counted here instead of on every tick. */
	readonly unidentified: UnidentifiedStep | StepFailure;
	/** task.1791071246: what the error rows are (own step: the unresolved count above can time out without losing it). */
	readonly errorGroups: ErrorGroupsStep | StepFailure;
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

const iso = (value: unknown): string | null =>
	value instanceof Date
		? value.toISOString()
		: typeof value === "string" && value.length > 0
			? value
			: null;

const FACTS_STATUS_SQL = sql`
  SELECT status::text AS status, count(*)::text AS rows
    FROM poly_copy_trade_fills
   GROUP BY status`;

const FACTS_STATS_SQL = sql`
  SELECT n_live_tup::text AS live_tuples, n_dead_tup::text AS dead_tuples,
         last_analyze, last_autoanalyze
    FROM pg_stat_user_tables
   WHERE relname = 'poly_copy_trade_fills'`;

const COUNT_SQL = sql`
  SELECT count(*)::text AS unresolved
    FROM poly_copy_trade_fills
   WHERE ${unresolvedOrder}`;

/** Unresolved rows with no `order_id`: the rows the reconciler skips (task.1791071246). */
const UNIDENTIFIED_COUNT_SQL = sql`
  SELECT count(*)::text AS unidentified
    FROM poly_copy_trade_fills
   WHERE (${unresolvedOrder}) AND ${polyCopyTradeFills.orderId} IS NULL`;

/** Error rows by mode, order id presence, proof presence and the first 40 chars of the error; the 20 largest groups. */
const ERROR_GROUPS_SQL = sql`
  SELECT ${polyCopyTradeFills.mode}::text AS mode,
         (${polyCopyTradeFills.orderId} IS NULL) AS no_order_id,
         (${polyCopyTradeFills.attributes}->'non_execution_proof'->>'source' IS NOT NULL) AS proven,
         left(COALESCE(${polyCopyTradeFills.attributes}->>'error', ''), 40) AS error_prefix,
         count(*)::text AS rows,
         COALESCE(sum(CASE WHEN ${polyCopyTradeFills.attributes}->>'size_usdc' ~ '^[0-9]+([.][0-9]+)?$'
           THEN (${polyCopyTradeFills.attributes}->>'size_usdc')::numeric ELSE 0 END), 0)::text AS size_usdc
    FROM poly_copy_trade_fills
   WHERE ${polyCopyTradeFills.status} = 'error'
   GROUP BY 1, 2, 3, 4
   ORDER BY count(*) DESC, 1, 2, 3, 4
   LIMIT 20`;

/** Pure: the error groups. A value of the wrong type falls back to a safe default. */
export function shapeErrorGroups(
	groupRows: readonly Record<string, unknown>[],
	durationMs: number,
): ErrorGroupsStep {
	return {
		ok: true,
		durationMs,
		groups: groupRows.map((row) => ({
			mode: typeof row.mode === "string" ? row.mode : "unknown",
			noOrderId: row.no_order_id === true,
			proven: row.proven === true,
			errorPrefix: typeof row.error_prefix === "string" ? row.error_prefix : "",
			rows: count(row.rows),
			sizeUsdc: count(row.size_usdc),
		})),
	};
}

/** Pure: the facts rows. A row without a status is dropped. */
export function shapeFacts(
	statusRows: readonly Record<string, unknown>[],
	statsRow: Record<string, unknown> | undefined,
	durationMs: number,
): FactsStep {
	const byStatus: Record<string, number> = {};
	for (const row of statusRows) {
		if (typeof row.status === "string" && row.status.length > 0) {
			byStatus[row.status] = count(row.rows);
		}
	}
	const candidates = CANDIDATE_STATUSES.reduce(
		(sum, status) => sum + (byStatus[status] ?? 0),
		0,
	);
	return {
		ok: true,
		durationMs,
		byStatus,
		candidates,
		stats: statsRow
			? {
					liveTuples: count(statsRow.live_tuples),
					deadTuples: count(statsRow.dead_tuples),
					lastAnalyze: iso(statsRow.last_analyze),
					lastAutoanalyze: iso(statsRow.last_autoanalyze),
				}
			: null,
	};
}

interface PlanNode {
	"Node Type"?: unknown;
	"Relation Name"?: unknown;
	"Index Name"?: unknown;
	"Plan Rows"?: unknown;
	"Total Cost"?: unknown;
	Plans?: unknown;
}

/** Pure: summarise one `EXPLAIN (FORMAT JSON)` result row (`QUERY PLAN` is a parsed array or its JSON text). */
export function summarizePlan(
	row: Record<string, unknown> | undefined,
): PlanSummary | null {
	let raw: unknown = row?.["QUERY PLAN"];
	if (typeof raw === "string") {
		try {
			raw = JSON.parse(raw);
		} catch {
			return null;
		}
	}
	const root = (Array.isArray(raw) ? raw[0] : raw) as
		| { Plan?: PlanNode }
		| undefined;
	const top = root?.Plan;
	if (!top || typeof top !== "object") return null;
	const relations = new Set<string>();
	const indexes = new Set<string>();
	const nodeTypes = new Set<string>();
	const walk = (node: PlanNode): void => {
		if (typeof node["Node Type"] === "string") nodeTypes.add(node["Node Type"]);
		if (typeof node["Relation Name"] === "string")
			relations.add(node["Relation Name"]);
		if (typeof node["Index Name"] === "string") indexes.add(node["Index Name"]);
		if (Array.isArray(node.Plans)) {
			for (const child of node.Plans) walk(child as PlanNode);
		}
	};
	walk(top);
	return {
		topNode:
			typeof top["Node Type"] === "string" ? top["Node Type"] : "unknown",
		relations: [...relations],
		indexes: [...indexes],
		nodeTypes: [...nodeTypes],
		estimatedRows: count(top["Plan Rows"]),
		totalCost: count(top["Total Cost"]),
	};
}

function failed(err: unknown, startedAt: number): StepFailure {
	const fields = failureFields(err);
	return {
		ok: false,
		durationMs: Date.now() - startedAt,
		sqlstate: fields.causeCode ?? fields.errorCode ?? "unknown",
		errorName: fields.errorName,
	};
}

async function readOnlyTx<T>(
	db: FillsReportDb,
	fn: (tx: FillsReportTx) => Promise<T>,
): Promise<T> {
	return db.transaction(async (tx) => {
		await tx.execute(sql`SET TRANSACTION READ ONLY`);
		await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
		return fn(tx);
	});
}

/** Four independent bounded read-only steps; a step that fails reports its code and the others still run. */
export async function sampleFillsUnresolvedReport(
	db: FillsReportDb,
): Promise<FillsUnresolvedReport> {
	const factsStartedAt = Date.now();
	const facts = await readOnlyTx(db, async (tx) => {
		const statusRows = rowsOf(await tx.execute(FACTS_STATUS_SQL));
		const statsRow = rowsOf(await tx.execute(FACTS_STATS_SQL))[0];
		return shapeFacts(statusRows, statsRow, Date.now() - factsStartedAt);
	}).catch((err: unknown) => failed(err, factsStartedAt));

	const planStartedAt = Date.now();
	const plan = await readOnlyTx(db, async (tx) => {
		const query = buildUnresolvedOrdersQuery(db.builder);
		const rows = rowsOf(await tx.execute(sql`EXPLAIN (FORMAT JSON) ${query}`));
		return {
			ok: true as const,
			durationMs: Date.now() - planStartedAt,
			plan: summarizePlan(rows[0]),
		};
	}).catch((err: unknown) => failed(err, planStartedAt));

	// Last: the expensive predicate; a timeout here is the expected outcome on preview.
	const countStartedAt = Date.now();
	const counted = await readOnlyTx(db, async (tx) => {
		const row = rowsOf(await tx.execute(COUNT_SQL))[0];
		return {
			ok: true as const,
			durationMs: Date.now() - countStartedAt,
			unresolved: count(row?.unresolved),
		};
	}).catch((err: unknown) => failed(err, countStartedAt));

	// task.1791071246: the unresolved rows the reconciler skips (no order_id), own transaction.
	const unidentifiedStartedAt = Date.now();
	const unidentified = await readOnlyTx(db, async (tx) => {
		const row = rowsOf(await tx.execute(UNIDENTIFIED_COUNT_SQL))[0];
		return {
			ok: true as const,
			durationMs: Date.now() - unidentifiedStartedAt,
			unresolvedNoOrderId: count(row?.unidentified),
		};
	}).catch((err: unknown) => failed(err, unidentifiedStartedAt));

	// task.1791071246: what the error rows are; its own transaction so a timeout above cannot lose it.
	const groupsStartedAt = Date.now();
	const errorGroups = await readOnlyTx(db, async (tx) =>
		shapeErrorGroups(
			rowsOf(await tx.execute(ERROR_GROUPS_SQL)),
			Date.now() - groupsStartedAt,
		),
	).catch((err: unknown) => failed(err, groupsStartedAt));

	return { facts, plan, count: counted, unidentified, errorGroups };
}
