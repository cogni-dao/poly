// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Real max=1 pool: queue time must not enter query time; errors must return the lease. */
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { createSelectorConnectionScope } from "@/adapters/server/db/selector-timing";
import type { SelectorTiming } from "@/ports/selector-timing.port";

function createPool() {
	const url = process.env.DATABASE_URL;
	if (!url) throw new Error("DATABASE_URL required: run component config");
	return postgres(url, { max: 1, connect_timeout: 5 });
}

describe("selector timing on the existing pool", () => {
	it("reports acquisition rejection without inventing query duration", async () => {
		const databaseUrl = process.env.DATABASE_URL;
		if (!databaseUrl)
			throw new Error("DATABASE_URL required: run component config");
		const url = new URL(databaseUrl);
		url.password = "invalid-component-test-password";
		const pool = postgres(url.toString(), { max: 1, connect_timeout: 1 });
		let timing: SelectorTiming | undefined;
		try {
			await expect(
				createSelectorConnectionScope(pool)(
					(db) => db.execute(sql`SELECT 1`),
					(value) => {
						timing = value;
					},
				),
			).rejects.toMatchObject({ code: "28P01" });
			expect(timing).toMatchObject({
				pool_wait_ms: null,
				query_ms: null,
				query_started: false,
				query_ok: false,
				failure_phase: "acquire",
			});
		} finally {
			await pool.end({ timeout: 1 });
		}
	});

	it("excludes failed grouping from query time and returns the max1 lease", async () => {
		const pool = createPool();
		let clock = 0;
		const scope = createSelectorConnectionScope(pool, () => clock);
		const failure = new Error("private grouping payload");
		let timing: SelectorTiming | undefined;
		try {
			await expect(
				scope(
					async (db) => {
						await db.execute(sql`SELECT 42 AS answer`);
						clock = 1000;
						throw failure;
					},
					(value) => {
						timing = value;
					},
				),
			).rejects.toBe(failure);
			expect(timing).toMatchObject({
				query_ms: 0,
				query_ok: true,
				failure_phase: "validation",
			});
			const rows = await scope(
				(db) => db.execute(sql`SELECT 7 AS answer`),
				() => {},
			);
			expect(Array.from(rows as Array<{ answer: number }>)).toEqual([
				{ answer: 7 },
			]);
		} finally {
			await pool.end({ timeout: 1 });
		}
	});

	it("separates a controlled acquisition wait from the query and returns unchanged rows", async () => {
		const pool = createPool();
		const held = await pool.reserve();
		let released = false;
		// A logical monotonic clock avoids shared-runner speed assertions. The real
		// max=1 pool cannot execute the selector until the held lease is returned.
		let clock = 0;
		let start!: () => void;
		const started = new Promise<void>((resolve) => {
			start = resolve;
		});
		let acquired = false;
		let timing: SelectorTiming | undefined;
		const scope = createSelectorConnectionScope(pool, () => {
			start();
			return clock;
		});
		try {
			const result = scope(
				async (db) => {
					acquired = true;
					const rows = await db.execute(sql`SELECT 42 AS answer`);
					return rows;
				},
				(value) => {
					timing = value;
				},
			);
			await started;
			expect(acquired).toBe(false);
			clock = 250;
			await held.release();
			released = true;
			const rows = await result;
			expect(Array.from(rows as Array<{ answer: number }>)).toEqual([
				{ answer: 42 },
			]);
			expect(timing).toEqual({
				pool_wait_ms: 250,
				query_ms: 0,
				query_started: true,
				query_ok: true,
				failure_phase: null,
				dependency_reason: null,
			});

			// Time spent after acquisition belongs to query_ms, never pool_wait_ms.
			const queryClock = [0, 0, 0, 80];
			const queryScope = createSelectorConnectionScope(
				pool,
				() => queryClock.shift() ?? 80,
			);
			await queryScope(
				(db) => db.execute(sql`SELECT 42 AS answer`),
				(value) => {
					timing = value;
				},
			);
			expect(timing).toEqual({
				pool_wait_ms: 0,
				query_ms: 80,
				query_started: true,
				query_ok: true,
				failure_phase: null,
				dependency_reason: null,
			});

			// Also exercise the native clock and driver. Only lower bounds apply;
			// loaded CI runners may add arbitrary scheduling time to either span.
			const blocker = await pool.reserve();
			const nativeScope = createSelectorConnectionScope(pool);
			let nativeTiming: SelectorTiming | undefined;
			const nativeResult = nativeScope(
				(db) => db.execute(sql`SELECT pg_sleep(0.025), 42 AS answer`),
				(value) => {
					nativeTiming = value;
				},
			);
			try {
				await blocker`SELECT pg_sleep(0.05)`;
			} finally {
				await blocker.release();
			}
			await nativeResult;
			expect(nativeTiming?.pool_wait_ms).toBeGreaterThanOrEqual(40);
			expect(nativeTiming?.query_ms).toBeGreaterThanOrEqual(20);
			console.info("controlled_selector_timing", nativeTiming);
		} finally {
			if (!released) await held.release();
			await pool.end({ timeout: 1 });
		}
	});

	it("preserves SQL errors despite observer failure and releases the only connection", async () => {
		const pool = createPool();
		const scope = createSelectorConnectionScope(pool);
		let failedTiming: SelectorTiming | undefined;
		try {
			await expect(
				scope(
					(db) => db.execute(sql`SELECT 1 / 0`),
					(timing) => {
						failedTiming = timing;
						throw new Error("observer failed");
					},
				),
			).rejects.toMatchObject({ cause: { code: "22012" } });
			expect(failedTiming?.query_started).toBe(true);
			expect(failedTiming?.query_ok).toBe(false);
			expect(failedTiming?.query_ms).toBeGreaterThanOrEqual(0);
			const rows = await scope(
				(db) => db.execute(sql`SELECT 7 AS answer`),
				() => {},
			);
			expect(Array.from(rows as Array<{ answer: number }>)).toEqual([
				{ answer: 7 },
			]);
		} finally {
			await pool.end({ timeout: 1 });
		}
	});
});
