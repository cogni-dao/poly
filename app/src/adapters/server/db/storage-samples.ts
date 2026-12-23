// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/storage-samples`
 * Purpose: Persist each successful storage sample as one row of `poly_db_storage_samples`, so the runway metric (`poly.db-runway@2`) reads Poly's own
 *   Postgres and survives an operator allowlist that drops the `poly_db_*` gauges (bug.5326).
 * Scope: The one insert and the retention delete, in one short transaction of their own. `storage-telemetry.ts` stays catalog-only and read-only;
 *   this module is the only writer of the table. No scheduling and no logging (the leader job owns both).
 * Invariants:
 *   - SEPARATE_TRANSACTION: runs after the catalog sample has finished, never inside its read-only transaction.
 *   - BOUNDED_WRITE: `SET LOCAL statement_timeout = '2s'`; one insert and one delete, both on the primary-key index.
 *   - SAME_INSTANT_AS_THE_GAUGES: `sampled_at` is the caller's `sampledAtMs`, the same `Date.now()` that `poly_db_storage_sampled_seconds` carries.
 *   - BLUE_GREEN_DOUBLE_LEAD: during an overlap two pods may both lead. Their `Date.now()` values differ, so `ON CONFLICT (sampled_at) DO NOTHING` does
 *     not collapse them (it only guards a retried identical instant). That is fine: both rows are true samples of the same database, and the reader
 *     takes the newest row at or before each instant.
 *   - RETENTION_IN_THE_WRITE: rows older than 14 days (longer than the 168 h window) are deleted by the same transaction as each insert.
 *   - FAILURE_IS_THE_CALLERS: a missing table (a new pod running before its migration, or a rolled-back database) rejects; the job logs
 *     `poly.db_storage.sample_persist_failed` with the error code only and never crashes.
 * Side-effects: one short write transaction on the service pool per call.
 * Links: packages/db-schema/src/db-storage-samples.ts, src/adapters/server/db/storage-telemetry.ts, https://poly.cognidao.org/knowledge/poly-db-storage-telemetry,
 *   work/items/bug.5326
 * @public
 */

import { sql } from "drizzle-orm";
import type { StorageDb, StorageSample } from "./storage-telemetry";

/** Longer than the longest runway window (168 h), so the start endpoint of the weekly window is always present. */
export const DB_STORAGE_SAMPLE_RETENTION_DAYS = 14;

/**
 * Insert this sample and delete rows past retention, in one short transaction.
 * `sampledAtMs` must be the same `Date.now()` passed to `publishStorageGauges`.
 */
export async function persistStorageSample(
	db: StorageDb,
	sample: Pick<StorageSample, "database" | "databaseBytes">,
	sampledAtMs: number,
): Promise<void> {
	const sampledAt = new Date(sampledAtMs).toISOString();
	await db.transaction(async (tx) => {
		await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
		await tx.execute(sql`
      INSERT INTO poly_db_storage_samples (sampled_at, database, database_bytes)
      VALUES (${sampledAt}::timestamptz, ${sample.database}, ${String(sample.databaseBytes)}::bigint)
      ON CONFLICT (sampled_at) DO NOTHING
    `);
		await tx.execute(sql`
      DELETE FROM poly_db_storage_samples
       WHERE sampled_at < ${sampledAt}::timestamptz - ${sql.raw(`interval '${DB_STORAGE_SAMPLE_RETENTION_DAYS} days'`)}
    `);
	});
}
