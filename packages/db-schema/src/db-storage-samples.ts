// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/db-schema/db-storage-samples`
 * Purpose: Poly's own history of its database size, one row per 10-minute leader sample, so the runway metric `poly-db-runway-days`
 *   (calculator `poly.db-runway@2`) reads Poly's own Postgres and not a metrics backend that may drop the series (bug.5326).
 * Scope: Drizzle table definition only. The leader job's persist module owns the writes; the calculator's injected reader owns the one read.
 * Data class (poly-database-expert): fact series.
 *   | table                    | class       | retention                                                     | size                                          |
 *   | poly_db_storage_samples  | fact series | 14 days (longer than the longest 168 h window), deleted by    | about 60 B/row x 144 rows/day x 14 days =     |
 *   |                          |             | the writer in the same short transaction as each insert       | 2,016 rows, about 121 KB with its index       |
 * Invariants:
 *   - SERVICE_ONLY: RLS is enabled and forced with no policy, so the app role is denied. Only the service role writes and reads it.
 *   - ONE_ROW_PER_INSTANT: `sampled_at` is the primary key. It is the same `Date.now()` the gauges publish. During a blue/green overlap two pods may
 *     both lead; their clocks read different milliseconds, so `ON CONFLICT (sampled_at) DO NOTHING` does not collapse them. That is fine: both rows are
 *     true samples, and the reader takes the newest row at or before each instant.
 *   - NO_USER_DATA: a timestamp, the database name and its size in bytes. Nothing tenant-owned.
 * Side-effects: none (schema only).
 * Links: https://poly.cognidao.org/knowledge/poly-db-storage-telemetry, https://poly.cognidao.org/knowledge/poly-database-expert, work/items/bug.5326
 * @public
 */

import { bigint, pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const polyDbStorageSamples = pgTable("poly_db_storage_samples", {
	sampledAt: timestamp("sampled_at", {
		withTimezone: true,
		mode: "date",
	}).primaryKey(),
	/** `current_database()` at sample time. */
	database: text("database").notNull(),
	/** `pg_database_size(current_database())`. Below 2^53 for any real volume, so a JS number is exact. */
	databaseBytes: bigint("database_bytes", { mode: "number" }).notNull(),
}).enableRLS();
