// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Ledger timing (task.1791071087, maker-ledger-lane decision 0): each pool's
 * wall, wait and exec time lands on the operation's one line; a transaction
 * splits at callback entry, a single statement at its in-band server time.
 */

import { describe, expect, it } from "vitest";

import { timeDbOnPool, timedLedgerOp } from "@/features/trading/ledger-timing";

function fakeClock(start = 0) {
	let now = start;
	return {
		now: () => now,
		advance(ms: number) {
			now += ms;
		},
	};
}

describe("ledger timing", () => {
	it("splits a transaction at callback entry: wait before, exec after, per pool", async () => {
		const clock = fakeClock();
		const lines: Record<string, unknown>[] = [];
		await timedLedgerOp(
			"insert_pending",
			async () => {
				await timeDbOnPool(
					"app",
					async (marks) => {
						clock.advance(120); // pool acquire + BEGIN + SET LOCAL
						marks.held();
						clock.advance(8); // INSERT, INSERT, COMMIT
					},
					clock.now,
				);
			},
			(fields) => lines.push(fields),
			clock.now,
		);
		expect(lines).toEqual([
			expect.objectContaining({
				op: "insert_pending",
				outcome: "ok",
				pools: ["app"],
				ledger_ms: 128,
				app_db_wall_ms: 128,
				app_db_wait_ms: 120,
				app_db_exec_ms: 8,
			}),
		]);
	});

	it("splits a single statement at its server time, and reports a trading-to-service fallback on both pools", async () => {
		const clock = fakeClock();
		const lines: Record<string, unknown>[] = [];
		await expect(
			timedLedgerOp(
				"mark_canceled",
				async () => {
					await timeDbOnPool(
						"trading",
						async () => {
							clock.advance(5_000);
							throw new Error("statement timeout");
						},
						clock.now,
					).catch(() => {});
					await timeDbOnPool(
						"service",
						async (marks) => {
							clock.advance(40);
							marks.exec("1.6");
						},
						clock.now,
					);
					throw new Error("later failure");
				},
				(fields) => lines.push(fields),
				clock.now,
			),
		).rejects.toThrow("later failure");
		const [line] = lines;
		expect(line).toMatchObject({
			op: "mark_canceled",
			outcome: "error",
			pools: ["trading", "service"],
			trading_db_wall_ms: 5_000,
			service_db_wall_ms: 40,
			service_db_exec_ms: 2,
			service_db_wait_ms: 38,
		});
		// The failed attempt reported neither split: unknown, never zero.
		expect(line).not.toHaveProperty("trading_db_wait_ms");
		expect(line).not.toHaveProperty("trading_db_exec_ms");
	});

	it("records nothing outside an operation and records service_read pool timings", async () => {
		await expect(timeDbOnPool("app", async () => "row")).resolves.toBe("row");
		const clock = fakeClock();
		const lines: Record<string, unknown>[] = [];
		await timedLedgerOp(
			"find_open_rows",
			async () =>
				timeDbOnPool(
					"service_read",
					async (marks) => {
						clock.advance(5);
						marks.exec("2.1");
						return 3;
					},
					clock.now,
				),
			(fields) => lines.push(fields),
			clock.now,
		);
		expect(lines[0]).toMatchObject({
			op: "find_open_rows",
			outcome: "ok",
			pools: ["service_read"],
			service_read_db_wall_ms: 5,
			service_read_db_exec_ms: 2,
			service_read_db_wait_ms: 3,
		});
		await expect(
			timedLedgerOp(
				"find_open_rows",
				async () => 3,
				() => {
					throw new Error("logger down");
				},
			),
		).resolves.toBe(3);
	});
});
