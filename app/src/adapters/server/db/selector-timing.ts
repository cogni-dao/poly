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
	SelectorFailurePhase,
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
			failure_phase: null,
			dependency_reason: null,
		};
		const started = now();
		let phase: SelectorFailurePhase = "acquire";
		try {
			const reserved = await pool.reserve();
			timing.pool_wait_ms = now() - started;
			phase = "validation";
			const result = await (async () => {
				// postgres-js reservations omit the parent options Drizzle requires.
				// Share its codecs while executing exclusively on this reserved lease.
				const db = drizzle(Object.assign(reserved, { options: pool.options }));
				const result = await run({
					async execute(query) {
						const queryStarted = now();
						timing.query_started = true;
						phase = "query";
						try {
							const rows = await db.execute(query);
							timing.query_ok = true;
							phase = "validation";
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
			phase = "release";
			await reserved.release();
			return result;
		} catch (error) {
			timing.failure_phase = phase;
			timing.dependency_reason = classifyDependency(error);
			throw error;
		} finally {
			try {
				observe(timing);
			} catch {
				/* Telemetry must not mask a selector error. */
			}
		}
	};
}

/** Bounded safe labels only. Neither SQL text nor arbitrary driver messages escape. */
function classifyDependency(
	error: unknown,
): SelectorTiming["dependency_reason"] {
	let current = error;
	for (
		let depth = 0;
		depth < 4 && current && typeof current === "object";
		depth++
	) {
		const value = current as { code?: unknown; cause?: unknown };
		if (value.code === "57014" || value.code === "CONNECT_TIMEOUT")
			return "timeout";
		if (["53300", "53000", "53400"].includes(String(value.code)))
			return "capacity";
		if (
			[
				"CONNECTION_CLOSED",
				"CONNECTION_ENDED",
				"ECONNRESET",
				"ECONNREFUSED",
			].includes(String(value.code))
		)
			return "connection";
		current = value.cause;
	}
	return "other";
}
