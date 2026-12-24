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

function client(now?: () => number) {
	const calls: {
		url: string;
		settle: (r: "ok" | number | unknown) => void;
	}[] = [];
	const fetchImpl = vi.fn(
		(url: string) =>
			new Promise<Response>((resolve) => {
				calls.push({
					url,
					settle: (r) =>
						resolve(
							r === "ok"
								? new Response("[]", { status: 200 })
								: typeof r === "number"
									? new Response("busy", { status: r })
									: new Response(JSON.stringify(r), { status: 200 }),
						),
				});
			}),
	) as unknown as typeof fetch;
	return {
		gamma: new GammaLiveGameClient({
			fetchImpl,
			...(now ? { now } : {}),
		}),
		calls,
		fetchImpl,
	};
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

describe("GammaLiveGameClient CloudFront cache-bust (bug.5338)", () => {
	const FROZEN_NOW = 1_700_000_000_000;
	const WINDOW = {
		endDateMin: new Date("2026-12-24T00:00:00.000Z"),
		endDateMax: new Date("2026-12-25T00:00:00.000Z"),
	};

	it("concurrent readMarket joiners share one _cb nonce across a single fetch", async () => {
		const { gamma, calls, fetchImpl } = client(() => FROZEN_NOW);
		const joined = vi.fn();
		const reads = [
			gamma.readMarket(A),
			...Array.from({ length: 5 }, () => gamma.readMarket(A, joined)),
		];
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(joined).toHaveBeenCalledTimes(5);
		expect(new URL(calls[0]?.url ?? "").searchParams.get("_cb")).toBe(
			String(FROZEN_NOW),
		);
		calls[0]?.settle("ok");
		await Promise.all(reads);
	});

	it("emits strictly increasing _cb across consecutive polls and 429 retries even with frozen now", async () => {
		const { gamma, calls, fetchImpl } = client(() => FROZEN_NOW);
		const first = gamma.readMarket(A);
		calls[0]?.settle("ok");
		await first;

		const rateLimited = gamma.readMarket(A);
		calls[1]?.settle(429);
		await expect(rateLimited).rejects.toThrow("gamma_http_429");

		const retry = gamma.readMarket(A);
		calls[2]?.settle("ok");
		await retry;

		expect(fetchImpl).toHaveBeenCalledTimes(3);
		expect(calls.map((c) => new URL(c.url).searchParams.get("_cb"))).toEqual([
			String(FROZEN_NOW),
			String(FROZEN_NOW + 1),
			String(FROZEN_NOW + 2),
		]);
	});

	it("readMarkets emits strictly increasing _cb per batch and closed=true request", async () => {
		const { gamma, calls } = client(() => FROZEN_NOW);
		const ids = Array.from({ length: 51 }, (_, i) => `0x${i}`);
		const read = gamma.readMarkets(ids);

		// Batch 1 (closed=false, 50 ids): return 49 open so 1 id triggers closed=true.
		calls[0]?.settle(ids.slice(0, 49).map((conditionId) => ({ conditionId })));
		await vi.waitFor(() => expect(calls).toHaveLength(2));
		calls[1]?.settle([{ conditionId: ids[49] }]);

		// Batch 2 (closed=false, 1 id): return the remaining id so closed=true is skipped.
		await vi.waitFor(() => expect(calls).toHaveLength(3));
		calls[2]?.settle([{ conditionId: ids[50] }]);

		await read;
		const parsed = calls.map((c) => new URL(c.url));
		expect(parsed.map((u) => u.searchParams.get("closed"))).toEqual([
			"false",
			"true",
			"false",
		]);
		expect(parsed.map((u) => u.searchParams.get("_cb"))).toEqual([
			String(FROZEN_NOW),
			String(FROZEN_NOW + 1),
			String(FROZEN_NOW + 2),
		]);
	});

	it("omits _cb on CDN-cached discovery reads (listMoneylines and listNbaTotals/readKeyset)", async () => {
		const { gamma, calls } = client(() => FROZEN_NOW);
		const moneylines = gamma.listMoneylines(WINDOW);
		calls[0]?.settle("ok");
		await moneylines;

		const totals = gamma.listNbaTotals(WINDOW);
		calls[1]?.settle({ markets: [], next_cursor: null });
		await totals;

		expect(calls).toHaveLength(2);
		const [moneylineUrl, keysetUrl] = calls.map((c) => new URL(c.url));
		expect(moneylineUrl?.pathname).toBe("/markets");
		expect(moneylineUrl?.searchParams.has("_cb")).toBe(false);
		expect(keysetUrl?.pathname).toBe("/markets/keyset");
		expect(keysetUrl?.searchParams.has("_cb")).toBe(false);
	});
});
