// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5057 — the resting sweep is a process singleton: a second start replaces
 * (stops) the first, a stale stop fn only stops its own sweep, and ticks never
 * overlap.
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startRestingSweep } from "@/bootstrap/jobs/poly-mirror-resting-sweep.job";

function fakeLogger(): LoggerPort {
	const logger = {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		child: () => logger,
	};
	return logger as unknown as LoggerPort;
}

function makeSweep(findStaleOpen: () => Promise<unknown[]>) {
	const find = vi.fn(findStaleOpen);
	const deps = {
		ledger: { findStaleOpen: find, markCanceled: vi.fn() },
		cancelOrderFor: vi.fn(),
		logger: fakeLogger(),
		metrics: { incr: vi.fn(), observeDurationMs: vi.fn() },
		intervalMs: 1_000,
	};
	return {
		find,
		deps: deps as unknown as Parameters<typeof startRestingSweep>[0],
	};
}

describe("startRestingSweep singleton (bug.5057)", () => {
	const stops: Array<() => void> = [];
	afterEach(() => {
		for (const s of stops.splice(0)) s();
		vi.useRealTimers();
	});

	it("a second start stops the first: only one sweep ticks per interval", async () => {
		vi.useFakeTimers();
		const a = makeSweep(async () => []);
		const b = makeSweep(async () => []);
		stops.push(startRestingSweep(a.deps));
		const aAtStart = a.find.mock.calls.length;
		stops.push(startRestingSweep(b.deps));
		await vi.advanceTimersByTimeAsync(3_000);
		expect(a.find.mock.calls.length).toBe(aAtStart); // replaced sweep never ticks again
		expect(b.find.mock.calls.length).toBe(1 + 3); // immediate tick + 3 intervals
	});

	it("a stale stop fn does not stop the replacement sweep", async () => {
		vi.useFakeTimers();
		const a = makeSweep(async () => []);
		const b = makeSweep(async () => []);
		const stopA = startRestingSweep(a.deps);
		stops.push(startRestingSweep(b.deps));
		stopA(); // must be a no-op for B
		await vi.advanceTimersByTimeAsync(2_000);
		expect(b.find.mock.calls.length).toBe(1 + 2);
	});

	it("cancels an orphaned open position-gap order from the stale list by TTL, with no copy-mirror exclusion (task.1791071283)", async () => {
		vi.useFakeTimers();
		const orphan = {
			client_order_id: "pg-v3-orphan",
			order_id: "ord-pg-v3",
			status: "open",
			billing_account_id: "207795de-891c-4791-9f8b-aa0f0bcc4911",
			target_id: "t1",
			market_id: "m1",
			token_id: "tok",
			created_at: new Date(0),
			mode: "live" as const,
			limit_price: 0.5,
		};
		const find = vi.fn().mockResolvedValueOnce([orphan]).mockResolvedValue([]);
		const cancel = vi.fn().mockResolvedValue(undefined);
		const markCanceled = vi.fn().mockResolvedValue(undefined);
		stops.push(
			startRestingSweep({
				ledger: { findStaleOpen: find, markCanceled } as never,
				cancelOrderFor: vi.fn().mockResolvedValue(cancel),
				logger: fakeLogger(),
				metrics: { incr: vi.fn(), observeDurationMs: vi.fn() } as never,
				intervalMs: 1_000,
			}),
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(find).toHaveBeenCalledWith({ max_age_minutes: 2 });
		expect(cancel).toHaveBeenCalledWith("ord-pg-v3");
	});

	it("does not re-enter a tick that is still running", async () => {
		vi.useFakeTimers();
		let release: (() => void) | undefined;
		const slow = makeSweep(
			() =>
				new Promise<unknown[]>((resolve) => {
					release = () => resolve([]);
				}),
		);
		stops.push(startRestingSweep(slow.deps));
		await vi.advanceTimersByTimeAsync(5_000); // 5 intervals while tick #1 hangs
		expect(slow.find.mock.calls.length).toBe(1);
		release?.();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(slow.find.mock.calls.length).toBe(2);
	});

	it("silences walletless no_connection executor errors into one info log per boot and skips null order_id", async () => {
		vi.useFakeTimers();
		const rowNull = {
			client_order_id: "c0",
			order_id: null,
			status: "pending",
			billing_account_id: "207795de-891c-4791-9f8b-aa0f0bcc4911",
			target_id: "t1",
			market_id: "m1",
			token_id: "tok",
			created_at: new Date(0),
			mode: "live" as const,
			limit_price: null,
		};
		const rowWithOrder = {
			...rowNull,
			client_order_id: "c1",
			order_id: "ord-1",
		};
		const find = vi
			.fn()
			.mockResolvedValueOnce([rowNull])
			.mockResolvedValueOnce([rowWithOrder])
			.mockResolvedValueOnce([rowWithOrder]);
		const info = vi.fn();
		const error = vi.fn();
		const cancelOrderFor = vi.fn().mockRejectedValue(
			Object.assign(new Error("no active wallet"), {
				code: "not_authorized",
				reason: "no_connection",
			}),
		);
		stops.push(
			startRestingSweep({
				ledger: { findStaleOpen: find, markCanceled: vi.fn() } as never,
				cancelOrderFor,
				logger: {
					debug: vi.fn(),
					info,
					warn: vi.fn(),
					error,
					child: function () {
						return this;
					},
				} as never,
				metrics: { incr: vi.fn(), observeDurationMs: vi.fn() } as never,
				intervalMs: 1_000,
			}),
		);
		expect(find).toHaveBeenCalledWith({ max_age_minutes: 2 });
		// Tick 1 only had null order_id -> zero executor resolution attempts
		expect(cancelOrderFor).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1_000);
		// Tick 2 hits no_connection -> logs once at info, zero error logs
		expect(cancelOrderFor).toHaveBeenCalledTimes(1);
		expect(error).not.toHaveBeenCalled();
		expect(
			info.mock.calls.filter(
				([fields]) => fields?.event === "poly.mirror.sweep.unavailable",
			),
		).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1_000);
		// Tick 3 skips duplicate info log in same boot
		expect(
			info.mock.calls.filter(
				([fields]) => fields?.event === "poly.mirror.sweep.unavailable",
			),
		).toHaveLength(1);
		expect(error).not.toHaveBeenCalled();
	});
});
