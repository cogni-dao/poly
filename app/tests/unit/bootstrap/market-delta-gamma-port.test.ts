// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Wire contract of the market-delta Gamma port (story.5031 S2, design section 2 step 3):
 * `GET /markets?condition_ids=<id>&condition_ids=<id>...&closed=true&limit=<batch size>`.
 * `FakeGamma` replaces the port in the writer tests, so a silent drop of `closed=true` or `limit`
 * (half of every 40-id batch lost) is pinned here with a stub fetch.
 */
import { describe, expect, it, vi } from "vitest";
import { createGammaMarketsPort } from "@/bootstrap/jobs/market-delta-refresh.job";

const COND = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const okJson = (body: unknown) =>
	({ ok: true, status: 200, json: async () => body }) as Response;

describe("createGammaMarketsPort", () => {
	it("sends every one of 40 conditions as a repeated condition_ids plus closed=true and limit=40", async () => {
		const fetchImpl = vi.fn().mockResolvedValue(okJson([]));
		const port = createGammaMarketsPort({
			baseUrl: "https://gamma.test",
			fetch: fetchImpl as unknown as typeof fetch,
		});
		const ids = Array.from({ length: 40 }, (_, i) => COND(i + 1));
		await port.listClosedMarkets(ids);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const url = new URL(fetchImpl.mock.calls[0]?.[0] as string);
		expect(url.origin).toBe("https://gamma.test");
		expect(url.pathname).toBe("/markets");
		expect(url.searchParams.getAll("condition_ids")).toEqual(ids);
		expect(url.searchParams.get("closed")).toBe("true");
		expect(url.searchParams.get("limit")).toBe("40");
	});

	it("sets limit to the actual batch size of a short final batch", async () => {
		const fetchImpl = vi.fn().mockResolvedValue(okJson([]));
		const port = createGammaMarketsPort({
			baseUrl: "https://gamma.test",
			fetch: fetchImpl as unknown as typeof fetch,
		});
		await port.listClosedMarkets([COND(1), COND(2), COND(3)]);
		const url = new URL(fetchImpl.mock.calls[0]?.[0] as string);
		expect(url.searchParams.getAll("condition_ids")).toHaveLength(3);
		expect(url.searchParams.get("limit")).toBe("3");
	});

	it("returns the markets and throws on a non-ok status or a non-array body", async () => {
		const market = { conditionId: COND(1) };
		const ok = createGammaMarketsPort({
			fetch: vi.fn().mockResolvedValue(okJson([market])) as never,
		});
		await expect(ok.listClosedMarkets([COND(1)])).resolves.toEqual([market]);
		const down = createGammaMarketsPort({
			fetch: vi
				.fn()
				.mockResolvedValue({
					ok: false,
					status: 429,
					json: async () => ({}),
				}) as never,
		});
		await expect(down.listClosedMarkets([COND(1)])).rejects.toThrow(/429/);
		const odd = createGammaMarketsPort({
			fetch: vi.fn().mockResolvedValue(okJson({ data: [] })) as never,
		});
		await expect(odd.listClosedMarkets([COND(1)])).rejects.toThrow(/non-array/);
	});
});
