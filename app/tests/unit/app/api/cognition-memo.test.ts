// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/cognition-memo`
 * Purpose: Unit tests for the cognition bundle stale-while-revalidate memo.
 * Scope: Pure policy over an injected clock and compute. No IO.
 * Invariants: FRESH_THEN_STALE, SINGLE_FLIGHT, LAST_GOOD_ON_FAILURE, BOUNDED_KEYS.
 * Side-effects: none
 * Links: src/app/api/v1/cognition/_memo.ts, work/items/task.1791071187, work/items/task.1791071384
 */

import { describe, expect, it, vi } from "vitest";
import { createBundleMemo } from "@/app/api/v1/cognition/_memo";

function setup(extra?: {
	degradedFreshMs?: number;
	isDegraded?: (value: string) => boolean;
	foregroundJoinWaitMs?: number;
}) {
	let t = 0;
	const memo = createBundleMemo<string>({
		freshMs: 30_000,
		staleMs: 300_000,
		maxKeys: 2,
		now: () => t,
		...extra,
	});
	return {
		memo,
		advance: (ms: number) => {
			t += ms;
		},
	};
}

describe("createBundleMemo", () => {
	it("computes on a miss, then serves fresh without recomputing", async () => {
		const { memo, advance } = setup();
		const compute = vi.fn().mockResolvedValue("v1");
		expect(await memo.get("o", compute)).toMatchObject({
			value: "v1",
			served: "miss",
		});
		expect(compute).toHaveBeenCalledWith({ isBackgroundRefresh: false });
		advance(29_000);
		expect(await memo.get("o", compute)).toMatchObject({
			value: "v1",
			served: "fresh",
		});
		expect(compute).toHaveBeenCalledTimes(1);
	});

	it("serves stale immediately and refreshes once in the background", async () => {
		const { memo, advance } = setup();
		const compute = vi
			.fn()
			.mockResolvedValueOnce("v1")
			.mockResolvedValueOnce("v2");
		await memo.get("o", compute);
		advance(31_000);
		const [a, b] = await Promise.all([
			memo.get("o", compute),
			memo.get("o", compute),
		]);
		expect(a).toMatchObject({ value: "v1", served: "stale" });
		expect(b).toMatchObject({ value: "v1", served: "stale" });
		expect(compute).toHaveBeenCalledTimes(2);
		expect(compute).toHaveBeenNthCalledWith(2, { isBackgroundRefresh: true });
		await vi.waitFor(async () =>
			expect(await memo.get("o", compute)).toMatchObject({
				value: "v2",
				served: "fresh",
			}),
		);
		expect(compute).toHaveBeenCalledTimes(2);
	});

	it("shares one compute between concurrent misses", async () => {
		const { memo } = setup();
		let resolve: (v: string) => void = () => undefined;
		const compute = vi.fn(
			() =>
				new Promise<string>((r) => {
					resolve = r;
				}),
		);
		const pending = Promise.all([
			memo.get("o", compute),
			memo.get("o", compute),
		]);
		resolve("v1");
		const results = await pending;
		expect(compute).toHaveBeenCalledTimes(1);
		expect(results.map((r) => r.value)).toEqual(["v1", "v1"]);
	});

	it("waits for a compute once the entry is older than the stale window", async () => {
		const { memo, advance } = setup();
		const compute = vi
			.fn()
			.mockResolvedValueOnce("v1")
			.mockResolvedValueOnce("v2");
		await memo.get("o", compute);
		advance(301_000);
		expect(await memo.get("o", compute)).toMatchObject({
			value: "v2",
			served: "miss",
		});
	});

	it("serves the last good entry when a compute fails, and rejects with none", async () => {
		const { memo, advance } = setup();
		await expect(
			memo.get("o", () => Promise.reject(new Error("hub down"))),
		).rejects.toThrow("hub down");
		await memo.get("o", () => Promise.resolve("v1"));
		advance(301_000);
		expect(
			await memo.get("o", () => Promise.reject(new Error("hub down"))),
		).toMatchObject({ value: "v1", served: "last_good" });
	});

	it("reports a failed background refresh and keeps serving the entry", async () => {
		const { memo, advance } = setup();
		await memo.get("o", () => Promise.resolve("v1"));
		advance(31_000);
		const onRefreshError = vi.fn();
		const result = await memo.get(
			"o",
			() => Promise.reject(new Error("slow hub")),
			onRefreshError,
		);
		expect(result).toMatchObject({ value: "v1", served: "stale" });
		await vi.waitFor(() => expect(onRefreshError).toHaveBeenCalledTimes(1));
	});

	it("uses degradedFreshMs for degraded entries and respects retry cooldown during outages", async () => {
		const { memo, advance } = setup({
			degradedFreshMs: 5_000,
			isDegraded: (v) => v === "degraded",
		});
		const onRefreshError = vi.fn();
		const compute = vi
			.fn()
			.mockResolvedValueOnce("degraded")
			.mockRejectedValueOnce(new Error("still down"))
			.mockResolvedValueOnce("ok");

		expect(await memo.get("o", compute, onRefreshError)).toMatchObject({
			value: "degraded",
			served: "miss",
		});
		advance(4_000);
		expect(await memo.get("o", compute, onRefreshError)).toMatchObject({
			value: "degraded",
			served: "fresh",
		});
		expect(compute).toHaveBeenCalledTimes(1);

		advance(2_000);
		expect(await memo.get("o", compute, onRefreshError)).toMatchObject({
			value: "degraded",
			served: "stale",
		});
		await vi.waitFor(() => expect(onRefreshError).toHaveBeenCalledTimes(1));
		expect(compute).toHaveBeenCalledTimes(2);

		// Within 5s cooldown after the failed retry: do not spawn another refresh.
		advance(2_000);
		expect(await memo.get("o", compute, onRefreshError)).toMatchObject({
			value: "degraded",
			served: "stale",
		});
		expect(compute).toHaveBeenCalledTimes(2);

		// Past cooldown: retry succeeds and upgrades entry to fresh 30s window.
		advance(4_000);
		expect(await memo.get("o", compute, onRefreshError)).toMatchObject({
			value: "degraded",
			served: "stale",
		});
		await vi.waitFor(async () =>
			expect(await memo.get("o", compute, onRefreshError)).toMatchObject({
				value: "ok",
				served: "fresh",
			}),
		);
		expect(compute).toHaveBeenCalledTimes(3);
	});

	it("bounds expired foreground joins against a slow background refresh and returns last_good", async () => {
		vi.useFakeTimers();
		try {
			const { memo, advance } = setup({ foregroundJoinWaitMs: 2_400 });
			let finishBg: (v: string) => void = () => undefined;
			const compute = vi
				.fn()
				.mockResolvedValueOnce("v1")
				.mockImplementationOnce(
					() =>
						new Promise<string>((r) => {
							finishBg = r;
						}),
				);
			await memo.get("o", compute);
			advance(299_000);
			// Triggers slow background refresh.
			expect(await memo.get("o", compute)).toMatchObject({
				value: "v1",
				served: "stale",
			});
			// Past stale window while background refresh is still running.
			advance(2_000);
			const expiredJoin = memo.get("o", compute);
			await vi.advanceTimersByTimeAsync(2_400);
			expect(await expiredJoin).toMatchObject({
				value: "v1",
				served: "last_good",
			});
			expect(compute).toHaveBeenCalledTimes(2);
			finishBg("v2");
			await vi.waitFor(async () =>
				expect(await memo.get("o", compute)).toMatchObject({
					value: "v2",
					served: "fresh",
				}),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("awaits the in-flight background flight directly when maxKeys evicted the cached entry", async () => {
		const { memo, advance } = setup({ foregroundJoinWaitMs: 10 });
		let finishA: (v: string) => void = () => undefined;
		const computeA = vi
			.fn()
			.mockResolvedValueOnce("A1")
			.mockImplementationOnce(
				() =>
					new Promise<string>((r) => {
						finishA = r;
					}),
			);
		await memo.get("a", computeA);
		advance(31_000);
		await memo.get("a", computeA); // starts bg refresh for "a"
		// Evict "a" from entries (maxKeys = 2).
		await memo.get("b", () => Promise.resolve("B1"));
		await memo.get("c", () => Promise.resolve("C1"));

		const pendingA = memo.get("a", computeA);
		finishA("A2");
		expect(await pendingA).toMatchObject({ value: "A2", served: "miss" });
		expect(computeA).toHaveBeenCalledTimes(2);
	});

	it("keys entries by origin", async () => {
		const { memo } = setup();
		await memo.get("a", () => Promise.resolve("A"));
		expect(await memo.get("b", () => Promise.resolve("B"))).toMatchObject({
			value: "B",
			served: "miss",
		});
	});

	it("holds at most maxKeys origins, evicting the oldest", async () => {
		const { memo } = setup();
		await memo.get("a", () => Promise.resolve("A"));
		await memo.get("b", () => Promise.resolve("B"));
		await memo.get("c", () => Promise.resolve("C"));
		const recomputeA = vi.fn().mockResolvedValue("A2");
		expect(await memo.get("a", recomputeA)).toMatchObject({
			value: "A2",
			served: "miss",
		});
		expect(await memo.get("c", vi.fn())).toMatchObject({
			value: "C",
			served: "fresh",
		});
	});
});
