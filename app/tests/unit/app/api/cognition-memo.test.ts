// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/cognition-memo`
 * Purpose: Unit tests for the cognition bundle stale-while-revalidate memo.
 * Scope: Pure policy over an injected clock and compute. No IO.
 * Invariants: FRESH_THEN_STALE, SINGLE_FLIGHT, LAST_GOOD_ON_FAILURE.
 * Side-effects: none
 * Links: src/app/api/v1/cognition/_memo.ts, work/items/task.1791071187
 */

import { describe, expect, it, vi } from "vitest";
import { createBundleMemo } from "@/app/api/v1/cognition/_memo";

function setup() {
	let t = 0;
	const memo = createBundleMemo<string>({
		freshMs: 30_000,
		staleMs: 300_000,
		maxKeys: 2,
		now: () => t,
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
		expect(await memo.get("o", compute)).toMatchObject({ value: "v1", served: "miss" });
		advance(29_000);
		expect(await memo.get("o", compute)).toMatchObject({ value: "v1", served: "fresh" });
		expect(compute).toHaveBeenCalledTimes(1);
	});

	it("serves stale immediately and refreshes once in the background", async () => {
		const { memo, advance } = setup();
		const compute = vi.fn().mockResolvedValueOnce("v1").mockResolvedValueOnce("v2");
		await memo.get("o", compute);
		advance(31_000);
		const [a, b] = await Promise.all([memo.get("o", compute), memo.get("o", compute)]);
		expect(a).toMatchObject({ value: "v1", served: "stale" });
		expect(b).toMatchObject({ value: "v1", served: "stale" });
		expect(compute).toHaveBeenCalledTimes(2);
		await vi.waitFor(async () =>
			expect(await memo.get("o", compute)).toMatchObject({ value: "v2", served: "fresh" }),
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
		const pending = Promise.all([memo.get("o", compute), memo.get("o", compute)]);
		resolve("v1");
		const results = await pending;
		expect(compute).toHaveBeenCalledTimes(1);
		expect(results.map((r) => r.value)).toEqual(["v1", "v1"]);
	});

	it("waits for a compute once the entry is older than the stale window", async () => {
		const { memo, advance } = setup();
		const compute = vi.fn().mockResolvedValueOnce("v1").mockResolvedValueOnce("v2");
		await memo.get("o", compute);
		advance(301_000);
		expect(await memo.get("o", compute)).toMatchObject({ value: "v2", served: "miss" });
	});

	it("serves the last good entry when a compute fails, and rejects with none", async () => {
		const { memo, advance } = setup();
		await expect(memo.get("o", () => Promise.reject(new Error("hub down")))).rejects.toThrow(
			"hub down",
		);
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
		const result = await memo.get("o", () => Promise.reject(new Error("slow hub")), onRefreshError);
		expect(result).toMatchObject({ value: "v1", served: "stale" });
		await vi.waitFor(() => expect(onRefreshError).toHaveBeenCalledTimes(1));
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
		expect(await memo.get("a", recomputeA)).toMatchObject({ value: "A2", served: "miss" });
		expect(await memo.get("c", vi.fn())).toMatchObject({ value: "C", served: "fresh" });
	});
});
