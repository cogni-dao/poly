// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/redeem/redeem-worker.idle-backoff`
 * Purpose: task.1791071188 — an idle redeem worker stops claiming every tick; an enqueue wakes it.
 * Scope: RedeemWorker claim cadence only; no chain or database.
 * Links: app/src/features/redeem/redeem-worker.ts, https://poly.cognidao.org/knowledge/poly-runtime-budgets
 * @internal
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedeemWorker } from "@/features/redeem";

const FUNDER = "0x1111111111111111111111111111111111111111" as `0x${string}`;

function idleWorker(claimNextPending: ReturnType<typeof vi.fn>) {
	return new RedeemWorker({
		redeemJobs: { claimNextPending } as never,
		orderLedger: { markPositionLifecycleByAsset: vi.fn(async () => 1) },
		billingAccountId: "billing-1",
		publicClient: {} as never,
		walletClient: {} as never,
		funderAddress: FUNDER,
		account: {} as never,
		logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
		finalityBlocks: 5n,
		tickIntervalMs: 5_000,
		reaperIntervalMs: Number.MAX_SAFE_INTEGER,
		idleClaimBackoffMs: 60_000,
	});
}

describe("RedeemWorker idle claim backoff (task.1791071188)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-20T06:00:00Z"));
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("claims once, then skips ticks until the idle wait ends", async () => {
		const claim = vi.fn(async () => null);
		const worker = idleWorker(claim);

		await worker.tick();
		expect(claim).toHaveBeenCalledTimes(1);

		for (let i = 0; i < 11; i++) {
			vi.advanceTimersByTime(5_000);
			await worker.tick();
		}
		expect(claim).toHaveBeenCalledTimes(1); // 55 s idle: no claim

		vi.advanceTimersByTime(5_000);
		await worker.tick();
		expect(claim).toHaveBeenCalledTimes(2); // 60 s: claims again
	});

	it("wake() makes the next tick claim at once", async () => {
		const claim = vi.fn(async () => null);
		const worker = idleWorker(claim);

		await worker.tick();
		vi.advanceTimersByTime(5_000);
		worker.wake();
		await worker.tick();
		expect(claim).toHaveBeenCalledTimes(2);
	});

	it("a wake during an empty claim keeps the next tick claiming", async () => {
		let worker: RedeemWorker;
		const claim = vi.fn(async () => {
			worker.wake(); // a job is enqueued while this claim runs
			return null;
		});
		worker = idleWorker(claim);

		await worker.tick();
		vi.advanceTimersByTime(5_000);
		await worker.tick();
		expect(claim).toHaveBeenCalledTimes(2);
	});
});
