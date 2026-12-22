// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5316 — one Gamma game read in flight per condition per process. Lanes that poll
 * one game while a read is in flight join it; a failed read rejects every joiner and
 * caches nothing; a settled read is never reused (no TTL). Pure; fetch is a fake.
 */

import { describe, expect, it, vi } from "vitest";

import { GammaLiveGameClient } from "@/adapters/server/market-data/gamma-live-game";

const A = `0x${"a1".repeat(32)}`;
const B = `0x${"b2".repeat(32)}`;

function client() {
	const calls: { url: string; settle: (r: "ok" | number) => void }[] = [];
	const fetchImpl = vi.fn(
		(url: string) =>
			new Promise<Response>((resolve) => {
				calls.push({
					url,
					settle: (r) =>
						resolve(
							r === "ok"
								? new Response("[]", { status: 200 })
								: new Response("busy", { status: r }),
						),
				});
			}),
	) as unknown as typeof fetch;
	return { gamma: new GammaLiveGameClient({ fetchImpl }), calls, fetchImpl };
}

describe("GammaLiveGameClient.readMarket single flight (bug.5316)", () => {
	it("six lanes polling one game send one request; five report a join", async () => {
		const { gamma, calls, fetchImpl } = client();
		const joined = vi.fn();
		const reads = [
			gamma.readMarket(A),
			...Array.from({ length: 5 }, () => gamma.readMarket(A, joined)),
		];
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(joined).toHaveBeenCalledTimes(5);
		calls[0]?.settle("ok");
		const results = await Promise.all(reads);
		expect(new Set(results).size).toBe(1);
	});

	it("different conditions read separately", async () => {
		const { gamma, calls, fetchImpl } = client();
		const joined = vi.fn();
		const a = gamma.readMarket(A, joined);
		const b = gamma.readMarket(B, joined);
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(joined).not.toHaveBeenCalled();
		for (const c of calls) c.settle("ok");
		await Promise.all([a, b]);
	});

	it("keeps nothing after a read settles: the next poll sends its own request", async () => {
		const { gamma, calls, fetchImpl } = client();
		const first = gamma.readMarket(A);
		calls[0]?.settle("ok");
		await first;
		const joined = vi.fn();
		const second = gamma.readMarket(A, joined);
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(joined).not.toHaveBeenCalled();
		calls[1]?.settle("ok");
		await second;
	});

	it("a rate-limited read rejects every joiner and caches nothing", async () => {
		const { gamma, calls, fetchImpl } = client();
		const reads = [
			gamma.readMarket(A),
			gamma.readMarket(A),
			gamma.readMarket(A),
		];
		const settled = Promise.allSettled(reads);
		calls[0]?.settle(429);
		const results = await settled;
		expect(results.map((r) => r.status)).toEqual([
			"rejected",
			"rejected",
			"rejected",
		]);
		expect(String((results[1] as PromiseRejectedResult).reason)).toContain(
			"gamma_http_429",
		);
		const next = gamma.readMarket(A);
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		calls[1]?.settle("ok");
		await next;
	});
});
