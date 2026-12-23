// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/storage-telemetry`
 * Purpose: Read Poly's own database storage from the Postgres catalog and publish it as prom-client gauges, so the first storage alert is a metric and not `ENOSPC`
 *   (bug.5540: 105 GB on a 100 GiB volume, 85% in one table). The operator cannot read node databases, so the node measures itself.
 * Scope: The catalog SQL, the pure shaping of its rows, and the gauge publication. No scheduling (the leader job owns cadence), no user-table reads, no writes.
 *   The sample row (`poly_db_storage_samples`) is written by `./storage-samples.ts` in its own transaction; this module stays catalog-only and read-only (bug.5326).
 * Invariants:
 *   - CATALOG_ONLY: reads `pg_database_size`, `pg_total_relation_size`, `pg_class`, `pg_namespace` and `pg_stat_all_tables` (the table and its TOAST relation). Never a user table, never a row value.
 *   - BOUNDED_READ: one transaction with `SET LOCAL statement_timeout = '5s'`; at most `STORAGE_TOP_RELATIONS` relations come back.
 *   - NO_ZERO_FROM_NON_SAMPLERS: every gauge carries a `database` label, so a pod that never sampled exports no series, not a 0.
 *   - SAMPLED_AT_PROVES_FRESHNESS: `poly_db_storage_sampled_seconds` is set only on a successful publication, so its age shows a stalled sampler whose
 *     last bytes are still exported (task.1791071052).
 *   - NO_STALE_RELATIONS: relation gauges are reset before each publication, so a dropped or demoted relation does not linger.
 *   - LOW_CARDINALITY: the `relation` label is a table name in schema `public`, at most 25 values.
 * Side-effects: `sampleDatabaseStorage` runs one short read-only transaction; `publishStorageGauges` sets process-local gauges.
 * Links: https://poly.cognidao.org/knowledge/poly-storage-retention, https://poly.cognidao.org/knowledge/poly-database-expert,
 *   work/items/task.1791071027
 * @public
 */

import { type SQL, sql } from "drizzle-orm";
import {
	polyDbDatabaseBytes,
	polyDbRelationBytes,
	polyDbRelationDeadTuples,
	polyDbRelationDeletedTuples,
	polyDbRelationInsertedTuples,
	polyDbRelationLastVacuumSeconds,
	polyDbRelationLiveTuples,
	polyDbRelationToastDeadTuples,
	polyDbRelationVacuums,
	polyDbStorageSampledSeconds,
} from "@/shared/observability/server/metrics";

/** Largest relations kept per sample. */
export const STORAGE_TOP_RELATIONS = 25;
/** Relations carried in the `poly.db_storage.sampled` log line. */
export const STORAGE_LOG_TOP_RELATIONS = 5;

/** Vacuum evidence of one relation (heap or TOAST). */
export interface StorageVacuum {
	readonly deadTuples: number;
	/** `vacuum_count + autovacuum_count`. */
	readonly vacuums: number;
	/** Unix seconds of the later of `last_vacuum` and `last_autovacuum`; null when never vacuumed (never 0). */
	readonly lastVacuumSeconds: number | null;
}

export interface StorageRelation {
	readonly relation: string;
	readonly bytes: number;
	/** Heap `n_dead_tup`. */
	readonly deadTuples: number;
	readonly vacuums: number;
	readonly lastVacuumSeconds: number | null;
	/** `n_tup_ins`: rows inserted since the stats were last reset (task.1791071201). */
	readonly insertedTuples: number;
	/** `n_tup_del`: rows deleted since the stats were last reset. */
	readonly deletedTuples: number;
	/** `n_live_tup`: estimated live rows. */
	readonly liveTuples: number;
	/** Null when the table has no TOAST relation. */
	readonly toast: StorageVacuum | null;
}

export interface StorageSample {
	/** `current_database()`: the `database` label on every gauge. */
	readonly database: string;
	readonly databaseBytes: number;
	/** Largest first. */
	readonly relations: readonly StorageRelation[];
}

/** The slice of a Drizzle transaction the sampler needs; node-postgres and postgres-js both satisfy it. */
export interface StorageTx {
	execute(query: SQL): Promise<unknown>;
}

export interface StorageDb {
	transaction<T>(fn: (tx: StorageTx) => Promise<T>): Promise<T>;
}

/** `execute()` returns a bare array on postgres-js and `{ rows }` on node-postgres. */
const rowsOf = (result: unknown): Record<string, unknown>[] =>
	Array.isArray(result)
		? (result as Record<string, unknown>[])
		: (((result as { rows?: Record<string, unknown>[] } | null)?.rows ??
				[]) as Record<string, unknown>[]);

function nonNegativeNumber(value: unknown): number {
	const parsed = typeof value === "number" ? value : Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

/** Unix seconds, or null when absent or not a positive number (a never-vacuumed relation must not export 0). */
function optionalEpochSeconds(value: unknown): number | null {
	if (value === null || value === undefined) return null;
	const parsed = typeof value === "number" ? value : Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function truthy(value: unknown): boolean {
	return value === true || value === "t" || value === "true";
}

/**
 * Pure: shape the two catalog results into a sample. A missing database row is a
 * malformed read (throws); a relation row without a name is dropped; counters
 * that are absent or negative read as 0 (`pg_stat_user_tables` can lag a new table).
 */
export function shapeStorageSample(
	databaseRows: readonly Record<string, unknown>[],
	relationRows: readonly Record<string, unknown>[],
): StorageSample {
	const database = databaseRows[0]?.database;
	if (typeof database !== "string" || database.length === 0) {
		throw new Error("storage_sample_malformed: database missing");
	}
	const databaseBytes = Number(databaseRows[0]?.database_bytes);
	if (!Number.isFinite(databaseBytes) || databaseBytes < 0) {
		throw new Error("storage_sample_malformed: database_bytes missing");
	}
	const relations = relationRows
		.flatMap((row) =>
			typeof row.relation === "string" && row.relation.length > 0
				? [
						{
							relation: row.relation,
							bytes: nonNegativeNumber(row.bytes),
							deadTuples: nonNegativeNumber(row.dead_tuples),
							vacuums: nonNegativeNumber(row.vacuums),
							lastVacuumSeconds: optionalEpochSeconds(row.last_vacuum_seconds),
							insertedTuples: nonNegativeNumber(row.inserted_tuples),
							deletedTuples: nonNegativeNumber(row.deleted_tuples),
							liveTuples: nonNegativeNumber(row.live_tuples),
							toast: truthy(row.has_toast)
								? {
										deadTuples: nonNegativeNumber(row.toast_dead_tuples),
										vacuums: nonNegativeNumber(row.toast_vacuums),
										lastVacuumSeconds: optionalEpochSeconds(
											row.toast_last_vacuum_seconds,
										),
									}
								: null,
						},
					]
				: [],
		)
		.sort((a, b) => b.bytes - a.bytes)
		.slice(0, STORAGE_TOP_RELATIONS);
	return { database, databaseBytes, relations };
}

/** The relations carried in the sampled log line: name and bytes only. */
export function topRelationsForLog(
	sample: StorageSample,
	limit = STORAGE_LOG_TOP_RELATIONS,
): { relation: string; bytes: number }[] {
	return sample.relations
		.slice(0, limit)
		.map(({ relation, bytes }) => ({ relation, bytes }));
}

/** One bounded, read-only catalog transaction on the service pool. */
export async function sampleDatabaseStorage(
	db: StorageDb,
): Promise<StorageSample> {
	return db.transaction(async (tx) => {
		await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
		const databaseRows = rowsOf(
			await tx.execute(
				sql`SELECT current_database()::text AS database, pg_database_size(current_database())::text AS database_bytes`,
			),
		);
		const relationRows = rowsOf(
			await tx.execute(sql`
        SELECT c.relname::text AS relation,
               pg_total_relation_size(c.oid)::text AS bytes,
               COALESCE(s.n_dead_tup, 0)::text AS dead_tuples,
               COALESCE(s.n_tup_ins, 0)::text AS inserted_tuples,
               COALESCE(s.n_tup_del, 0)::text AS deleted_tuples,
               COALESCE(s.n_live_tup, 0)::text AS live_tuples,
               (COALESCE(s.vacuum_count, 0) + COALESCE(s.autovacuum_count, 0))::text AS vacuums,
               extract(epoch FROM greatest(s.last_vacuum, s.last_autovacuum))::text AS last_vacuum_seconds,
               (c.reltoastrelid <> 0) AS has_toast,
               COALESCE(ts.n_dead_tup, 0)::text AS toast_dead_tuples,
               (COALESCE(ts.vacuum_count, 0) + COALESCE(ts.autovacuum_count, 0))::text AS toast_vacuums,
               extract(epoch FROM greatest(ts.last_vacuum, ts.last_autovacuum))::text AS toast_last_vacuum_seconds
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          LEFT JOIN pg_stat_all_tables s ON s.relid = c.oid
          LEFT JOIN pg_stat_all_tables ts ON ts.relid = c.reltoastrelid AND c.reltoastrelid <> 0
         WHERE n.nspname = 'public' AND c.relkind = 'r'
         ORDER BY pg_total_relation_size(c.oid) DESC
         LIMIT ${sql.raw(String(STORAGE_TOP_RELATIONS))}
      `),
		);
		return shapeStorageSample(databaseRows, relationRows);
	});
}

/**
 * Replace the storage gauges with this sample. Every gauge carries a `database`
 * label, so a pod that never sampled exports NO series (an unlabeled prom-client
 * gauge exports 0). Gauges are reset first so nothing lingers.
 * `sampledAtMs` is when this successful sample was taken; it becomes
 * `poly_db_storage_sampled_seconds`, the freshness proof `poly.db-runway@1` checks.
 */
export function publishStorageGauges(
	sample: StorageSample,
	sampledAtMs: number,
): void {
	const { database } = sample;
	polyDbStorageSampledSeconds.reset();
	polyDbDatabaseBytes.reset();
	polyDbRelationBytes.reset();
	polyDbRelationDeadTuples.reset();
	polyDbRelationInsertedTuples.reset();
	polyDbRelationDeletedTuples.reset();
	polyDbRelationLiveTuples.reset();
	polyDbRelationToastDeadTuples.reset();
	polyDbRelationVacuums.reset();
	polyDbRelationLastVacuumSeconds.reset();
	polyDbDatabaseBytes.labels({ database }).set(sample.databaseBytes);
	polyDbStorageSampledSeconds.labels({ database }).set(sampledAtMs / 1000);
	for (const r of sample.relations) {
		polyDbRelationBytes.labels({ database, relation: r.relation }).set(r.bytes);
		polyDbRelationDeadTuples
			.labels({ database, relation: r.relation })
			.set(r.deadTuples);
		const rel = { database, relation: r.relation };
		polyDbRelationInsertedTuples.labels(rel).set(r.insertedTuples);
		polyDbRelationDeletedTuples.labels(rel).set(r.deletedTuples);
		polyDbRelationLiveTuples.labels(rel).set(r.liveTuples);
		const heap = { database, relation: r.relation, part: "heap" };
		polyDbRelationVacuums.labels(heap).set(r.vacuums);
		if (r.lastVacuumSeconds !== null) {
			polyDbRelationLastVacuumSeconds.labels(heap).set(r.lastVacuumSeconds);
		}
		if (r.toast) {
			const toast = { database, relation: r.relation, part: "toast" };
			polyDbRelationToastDeadTuples
				.labels({ database, relation: r.relation })
				.set(r.toast.deadTuples);
			polyDbRelationVacuums.labels(toast).set(r.toast.vacuums);
			if (r.toast.lastVacuumSeconds !== null) {
				polyDbRelationLastVacuumSeconds
					.labels(toast)
					.set(r.toast.lastVacuumSeconds);
			}
		}
	}
}
