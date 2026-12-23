// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/db-runway-samples-reader`
 * Purpose: The database-bound reader behind `poly.db-runway@2`: one statement over `poly_db_storage_samples` on the SERVICE pool, bounded in time
 *   both while waiting for a connection and while running (bug.5326).
 * Scope: SQL and time bounds only; the calculator owns the maths and the row parsing.
 * Invariants:
 *   - SERVICE_POOL_NOT_SERVICE_READ: the table is service-only (RLS enabled and forced, no policy), so the app role cannot read it. The read uses the
 *     service pool's client, the same handle as `observationsSql: serviceDb.$client` in `container.ts`, and not the service-read pool: that pool is
 *     reserved for dashboard and research reads behind the stall watchdog and its recycled generations (poly-runtime-budgets rule 9), and a two-row
 *     indexed metric read must not queue behind or restart them.
 *   - ONE_STATEMENT: a `UNION ALL` of two `ORDER BY sampled_at DESC LIMIT 1` subqueries on the primary key: the newest sample at or before the
 *     window end (`now`) and at or before the window start (`start`). At most two rows.
 *   - BOUNDED_ACQUIRE_AND_RUN: the server aborts the statement after `statement_timeout` 2 s (SQLSTATE 57014). A wait for a pooled connection has no
 *     server bound (the shared tier's service pool holds one connection), so the call also races a client timer of 2.5 s and the engine's abort
 *     signal. A timer or abort rejects, and a statement that is still queued then never runs. Pool exhaustion (53300) and 57014 reject too.
 *     Every rejection reaches the engine as `source_failed`; none is turned into a number.
 * Side-effects: one short read transaction on the service pool per call.
 * Links: src/bootstrap/capabilities/db-runway-v2-calculator.ts, packages/db-schema/src/db-storage-samples.ts, work/items/bug.5326
 * @internal
 */

import type { Sql } from "postgres";
import type { DbRunwaySamplesReader } from "./db-runway-v2-calculator";

/** Client-side bound on acquire plus run; above the 2 s server `statement_timeout` so a slow statement reports 57014 first. */
export const DB_RUNWAY_READ_TIMEOUT_MS = 2_500;

export const DB_RUNWAY_SAMPLES_SQL = `
(SELECT 'now'::text AS at, sampled_at, database, database_bytes::text AS database_bytes
   FROM poly_db_storage_samples
  WHERE sampled_at <= $1::timestamptz
  ORDER BY sampled_at DESC
  LIMIT 1)
UNION ALL
(SELECT 'start'::text AS at, sampled_at, database, database_bytes::text AS database_bytes
   FROM poly_db_storage_samples
  WHERE sampled_at <= $2::timestamptz
  ORDER BY sampled_at DESC
  LIMIT 1)
`;

function readError(name: string): Error {
	const error = new Error(name);
	error.name = name;
	return error;
}

export function createDbRunwaySamplesReader(deps: {
	/** The service pool's postgres.js client (`serviceDb.$client`). */
	sql: Sql;
	/** Test seam. */
	timeoutMs?: number;
}): DbRunwaySamplesReader {
	const timeoutMs = deps.timeoutMs ?? DB_RUNWAY_READ_TIMEOUT_MS;
	return async ({ nowAt, startAt, signal }) => {
		let abandoned = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onAbort: (() => void) | undefined;
		const work = deps.sql.begin(async (tx) => {
			if (abandoned) throw readError("db_runway_read_abandoned");
			await tx.unsafe("SET LOCAL statement_timeout = '2s'");
			return tx.unsafe(DB_RUNWAY_SAMPLES_SQL, [
				nowAt.toISOString(),
				startAt.toISOString(),
			]);
		});
		const bound = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				abandoned = true;
				reject(readError("db_runway_read_timeout"));
			}, timeoutMs);
			timer.unref?.();
			if (signal) {
				onAbort = () => {
					abandoned = true;
					reject(readError("db_runway_read_aborted"));
				};
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
			}
		});
		// A statement that loses the race must not become an unhandled rejection.
		work.catch(() => undefined);
		try {
			return await Promise.race([work, bound]);
		} finally {
			if (timer) clearTimeout(timer);
			if (signal && onAbort) signal.removeEventListener("abort", onAbort);
		}
	};
}
