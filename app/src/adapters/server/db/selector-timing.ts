// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/selector-timing`
 * Purpose: Separate existing-pool acquisition from a selector's SQL round trip.
 * Scope: A reservation on the injected postgres-js pool, not a new pool or transaction.
 * Invariants: Always release; preserve original failures; observer failures cannot affect work.
 * Side-effects: Reserves a connection and executes the caller's unchanged SQL.
 * @internal
 */
import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Sql } from "postgres";
import type {
	SelectorTiming,
	WithSelectorConnection,
} from "@/ports/selector-timing.port";

export function createSelectorConnectionScope(
	pool: Sql,
	now: () => number = () => performance.now(),
): WithSelectorConnection<SQL> {
	return async (run, observe) => {
		const timing: SelectorTiming = {
			pool_wait_ms: null,
			query_ms: null,
			query_started: false,
			query_ok: false,
		};
		const started = now();
		try {
			const reserved = await pool.reserve();
			timing.pool_wait_ms = now() - started;
			const result = await (async () => {
				const db = drizzle(reserved);
				const result = await run({
					async execute(query) {
						const queryStarted = now();
						timing.query_started = true;
						try {
							const rows = await db.execute(query);
							timing.query_ok = true;
							return rows;
						} finally {
							timing.query_ms = now() - queryStarted;
						}
					},
				});
				return result;
			})().catch(async (error: unknown) => {
				try {
					await reserved.release();
				} catch {
					/* Keep the original selector error. */
				}
				throw error;
			});
			await reserved.release();
			return result;
		} finally {
			try {
				observe(timing);
			} catch {
				/* Telemetry must not mask a selector error. */
			}
		}
	};
}
