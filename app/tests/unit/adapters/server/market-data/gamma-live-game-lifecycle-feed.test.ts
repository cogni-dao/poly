// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5345 — dynamic Gamma `seriesSlug` lifecycle-feed classification
 * (`live | none | unknown`): pure classifier + cached single-flight probe +
 * deduped `readSportsUniverseBands` resolution + throttled error hook.
 */

import { describe, expect, it, vi } from "vitest";

import {
	classifySeriesLifecycleFeedFromEvents,
	GammaLiveGameClient,
} from "@/adapters/server/market-data/gamma-live-game";

const NOW = Date.parse("2026-12-25T08:20:00.000Z");
const HOUR_MS = 3_600_000;
const pastIso = (hoursAgo: number) =>
	new Date(NOW - hoursAgo * HOUR_MS).toISOString();
const futureIso = (hoursAhead: number) =>
	new Date(NOW + hoursAhead * HOUR_MS).toISOString();

function gammaMarketRow(overrides: {
	conditionId: string;
	eventSlug: string;
	seriesSlug?: string | null;
	startTime: string;
	endDate?: string;
	period?: string | null;
	ended?: boolean | null;
	closed?: boolean;
}) {
	return {
		conditionId: overrides.conditionId,
		slug: `${overrides.eventSlug}-ml`,
		question: overrides.eventSlug,
		sportsMarketType: "moneyline",
		outcomes: JSON.stringify(["A", "B"]),
		clobTokenIds: JSON.stringify([
			`tok-a-${overrides.conditionId}`,
			`tok-b-${overrides.conditionId}`,
		]),
		acceptingOrders: true,
		closed: overrides.closed ?? false,
		endDate: overrides.endDate ?? overrides.startTime,
		volumeNum: 50_000,
		orderPriceMinTickSize: 0.01,
		bestBid: 0.49,
		bestAsk: 0.51,
		liquidityNum: 20_000,
		negRisk: false,
		events: [
			{
				id: `evt-${overrides.conditionId}`,
				title: overrides.eventSlug,
				slug: overrides.eventSlug,
				...(overrides.seriesSlug === undefined
					? {}
					: { seriesSlug: overrides.seriesSlug }),
				startTime: overrides.startTime,
				live: null,
				ended: overrides.ended ?? null,
				period: overrides.period ?? "NS",
				score: null,
				finishedTimestamp: null,
			},
		],
	};
}

describe("classifySeriesLifecycleFeedFromEvents (bug.5345)", () => {
	it("classifies nba-2026 with 9 future -old cancelled rows and 16 past VFT rows as live", () => {
		const events = [
			...Array.from({ length: 9 }, (_, i) => ({
				startTime: futureIso(24 + i),
				ended: null,
				period: "NS",
				score: null,
				finishedTimestamp: null,
			})),
			...Array.from({ length: 16 }, (_, i) => ({
				startTime: pastIso(25 + i * 2),
				ended: true,
				period: "VFT",
				score: "110-104",
				finishedTimestamp: pastIso(22 + i * 2),
			})),
		];
		expect(classifySeriesLifecycleFeedFromEvents(events, NOW)).toBe("live");
	});

	it("classifies kbl (23 past closed NS/null rows) as none", () => {
		const events = Array.from({ length: 23 }, (_, i) => ({
			startTime: pastIso(26 + i * 24),
			ended: null,
			period: "NS",
			score: null,
			finishedTimestamp: null,
		}));
		expect(classifySeriesLifecycleFeedFromEvents(events, NOW)).toBe("none");
	});

	it("classifies nfl-2026 mixed shape (5 null player props + 17 VFT rows) as live", () => {
		const events = [
			...Array.from({ length: 5 }, (_, i) => ({
				startTime: pastIso(30 + i),
				ended: null,
				period: null,
				score: null,
				finishedTimestamp: null,
			})),
			...Array.from({ length: 17 }, (_, i) => ({
				startTime: pastIso(30 + i),
				ended: true,
				period: "VFT",
				score: "23-20",
				finishedTimestamp: pastIso(27 + i),
			})),
		];
		expect(classifySeriesLifecycleFeedFromEvents(events, NOW)).toBe("live");
	});

	it("fails safe to unknown on brand-new leagues (<3 past closed events)", () => {
		const events = [
			{ startTime: pastIso(30), ended: null, period: "NS" },
			{ startTime: pastIso(54), ended: null, period: "NS" },
		];
		expect(classifySeriesLifecycleFeedFromEvents(events, NOW)).toBe("unknown");
	});

	it("fails safe to unknown on high-volume >25/day series with pastCount === 0", () => {
		const events = Array.from({ length: 25 }, (_, i) => ({
			startTime: pastIso(1 + i * 0.5),
			ended: null,
			period: "NS",
			score: null,
			finishedTimestamp: null,
		}));
		expect(classifySeriesLifecycleFeedFromEvents(events, NOW)).toBe("unknown");
	});

	it("treats non-NS period or non-empty score on a past closed event as live", () => {
		expect(
			classifySeriesLifecycleFeedFromEvents(
				[{ startTime: pastIso(30), ended: null, period: "FT" }],
				NOW,
			),
		).toBe("live");
		expect(
			classifySeriesLifecycleFeedFromEvents(
				[{ startTime: pastIso(30), ended: null, period: "NS", score: "1-0" }],
				NOW,
			),
		).toBe("live");
	});
});

describe("GammaLiveGameClient lifecycle-feed probe (bug.5345)", () => {
	const kblClosedEvents = () =>
		Array.from({ length: 5 }, (_, i) => ({
			startTime: pastIso(26 + i * 24),
			ended: null,
			period: "NS",
			score: null,
			finishedTimestamp: null,
		}));

	it("coalesces concurrent probes, omits _cb, and caches known results for 6h", async () => {
		let clock = NOW;
		const urls: string[] = [];
		const fetchImpl = vi.fn(async (url: string) => {
			urls.push(url);
			return new Response(JSON.stringify(kblClosedEvents()), { status: 200 });
		}) as unknown as typeof fetch;

		const gamma = new GammaLiveGameClient({ fetchImpl, now: () => clock });
		const [a, b, c] = await Promise.all([
			gamma.resolveSeriesLifecycleFeed("KBL"),
			gamma.resolveSeriesLifecycleFeed("kbl"),
			gamma.resolveSeriesLifecycleFeed("kbl"),
		]);
		expect([a, b, c]).toEqual(["none", "none", "none"]);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const parsed = new URL(urls[0] ?? "");
		expect(parsed.pathname).toBe("/events");
		expect(parsed.searchParams.get("series_slug")).toBe("kbl");
		expect(parsed.searchParams.get("closed")).toBe("true");
		expect(parsed.searchParams.get("limit")).toBe("25");
		expect(parsed.searchParams.has("_cb")).toBe(false);

		// Cache hit inside 6h TTL.
		clock = NOW + 5 * HOUR_MS;
		expect(await gamma.resolveSeriesLifecycleFeed("kbl")).toBe("none");
		expect(fetchImpl).toHaveBeenCalledTimes(1);

		// Cache expires at 6h TTL.
		clock = NOW + 6 * HOUR_MS + 1;
		expect(await gamma.resolveSeriesLifecycleFeed("kbl")).toBe("none");
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it("degrades HTTP 429 to unknown, caches 5m, counts errors, and throttles warn hook to 60s", async () => {
		let clock = NOW;
		const errors: Array<{
			seriesSlug: string;
			reason: string;
			status: number | null;
			errorCount: number;
		}> = [];
		const fetchImpl = vi.fn(
			async () => new Response("rate limited", { status: 429 }),
		) as unknown as typeof fetch;

		const gamma = new GammaLiveGameClient({
			fetchImpl,
			now: () => clock,
			onLifecycleFeedProbeError: (ev) => errors.push(ev),
		});

		expect(await gamma.resolveSeriesLifecycleFeed("kbl")).toBe("unknown");
		expect(gamma.lifecycleFeedProbeErrors).toBe(1);
		expect(errors).toEqual([
			{
				seriesSlug: "kbl",
				reason: "gamma_http_429",
				status: 429,
				errorCount: 1,
			},
		]);

		// Inside 5m negative cache: zero extra fetches.
		clock = NOW + 2 * 60_000;
		expect(await gamma.resolveSeriesLifecycleFeed("kbl")).toBe("unknown");
		expect(fetchImpl).toHaveBeenCalledTimes(1);

		// Past 5m negative cache: retries and logs again (>60s since first error).
		clock = NOW + 5 * 60_000 + 1;
		expect(await gamma.resolveSeriesLifecycleFeed("kbl")).toBe("unknown");
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(gamma.lifecycleFeedProbeErrors).toBe(2);
		expect(errors).toHaveLength(2);
	});

	it("readMarket skips probe before startedAt, probes once stuck pre_start past start, and never rejects on 429", async () => {
		let clock = NOW;
		const probeStatus = { value: 200 };
		const urls: string[] = [];
		const futureCid = `0x${"11".repeat(32)}`;
		const stuckCid = `0x${"22".repeat(32)}`;
		const fetchImpl = vi.fn(async (url: string) => {
			urls.push(url);
			const parsed = new URL(url);
			if (parsed.pathname === "/events") {
				if (probeStatus.value !== 200) {
					return new Response("busy", { status: probeStatus.value });
				}
				return new Response(JSON.stringify(kblClosedEvents()), { status: 200 });
			}
			const cid = parsed.searchParams.get("condition_ids");
			if (cid === futureCid) {
				return new Response(
					JSON.stringify([
						gammaMarketRow({
							conditionId: futureCid,
							eventSlug: "bkkbl-future-2026-12-25",
							seriesSlug: "kbl",
							startTime: futureIso(1),
							period: "NS",
						}),
					]),
					{ status: 200 },
				);
			}
			return new Response(
				JSON.stringify([
					gammaMarketRow({
						conditionId: stuckCid,
						eventSlug: "bkkbl-seo-seo2-2026-12-25",
						seriesSlug: "kbl",
						startTime: pastIso(0.75),
						period: "NS",
					}),
				]),
				{ status: 200 },
			);
		}) as unknown as typeof fetch;

		const gamma = new GammaLiveGameClient({ fetchImpl, now: () => clock });

		const futureGame = await gamma.readMarket(futureCid);
		expect(futureGame?.seriesSlug).toBe("kbl");
		expect(futureGame?.lifecycleFeed).toBeUndefined();
		expect(urls.filter((u) => u.includes("/events?"))).toHaveLength(0);

		const stuckGame = await gamma.readMarket(stuckCid);
		expect(stuckGame?.lifecycleFeed).toBe("none");
		expect(urls.filter((u) => u.includes("/events?"))).toHaveLength(1);

		// Second read reuses cached "none" without re-probing.
		const cachedAgain = await gamma.readMarket(stuckCid);
		expect(cachedAgain?.lifecycleFeed).toBe("none");
		expect(urls.filter((u) => u.includes("/events?"))).toHaveLength(1);

		// Expired cache + HTTP 429 on probe: readMarket still resolves cleanly with "unknown".
		clock = NOW + 6 * HOUR_MS + 1;
		probeStatus.value = 429;
		const degraded = await gamma.readMarket(stuckCid);
		expect(degraded?.lifecycleFeed).toBe("unknown");
		expect(gamma.lifecycleFeedProbeErrors).toBe(1);
	});

	it("readSportsUniverseBands dedupes rows, skips closed/terminal series, caps concurrency at 4, and stamps lifecycleFeed", async () => {
		let activeProbes = 0;
		let maxActiveProbes = 0;
		const probedSlugs: string[] = [];
		const fetchImpl = vi.fn(async (url: string) => {
			const parsed = new URL(url);
			if (parsed.pathname === "/events") {
				const slug = parsed.searchParams.get("series_slug") ?? "";
				probedSlugs.push(slug);
				activeProbes += 1;
				maxActiveProbes = Math.max(maxActiveProbes, activeProbes);
				await new Promise((resolve) => setTimeout(resolve, 10));
				activeProbes -= 1;
				return new Response(
					JSON.stringify(
						slug === "kbl"
							? kblClosedEvents()
							: [
									{
										startTime: pastIso(30),
										ended: true,
										period: "VFT",
										score: "100-90",
										finishedTimestamp: pastIso(27),
									},
								],
					),
					{ status: 200 },
				);
			}
			const type = parsed.searchParams.get("sports_market_types");
			const tag = parsed.searchParams.get("tag_id");
			if (tag !== null || type !== "moneyline") {
				return new Response(
					JSON.stringify({ markets: [], next_cursor: null }),
					{ status: 200 },
				);
			}
			const rows = [
				gammaMarketRow({
					conditionId: "0xkbl-1",
					eventSlug: "bkkbl-a-b-2026-12-25",
					seriesSlug: "kbl",
					startTime: pastIso(0.5),
				}),
				gammaMarketRow({
					conditionId: "0xkbl-1",
					eventSlug: "bkkbl-a-b-2026-12-25",
					seriesSlug: "kbl",
					startTime: pastIso(0.5),
				}),
				gammaMarketRow({
					conditionId: "0xclosed-1",
					eventSlug: "old-closed-2026-12-25",
					seriesSlug: "closed-series",
					startTime: pastIso(0.5),
					closed: true,
				}),
				gammaMarketRow({
					conditionId: "0xterm-1",
					eventSlug: "term-ft-2026-12-25",
					seriesSlug: "terminal-series",
					startTime: pastIso(2),
					period: "FT",
					ended: true,
				}),
				...["s1", "s2", "s3", "s4", "s5"].map((slug, i) =>
					gammaMarketRow({
						conditionId: `0x${slug}`,
						eventSlug: `${slug}-a-b-2026-12-25`,
						seriesSlug: slug,
						startTime: futureIso(1 + i),
					}),
				),
			];
			return new Response(
				JSON.stringify({ markets: rows, next_cursor: null }),
				{ status: 200 },
			);
		}) as unknown as typeof fetch;

		const gamma = new GammaLiveGameClient({ fetchImpl, now: () => NOW });
		const window = {
			endDateMin: new Date(NOW - 4 * HOUR_MS),
			endDateMax: new Date(NOW + 4 * HOUR_MS),
		};
		const read = await gamma.readSportsUniverseBands({
			band1: window,
			band2: window,
		});
		expect(probedSlugs.sort()).toEqual(["kbl", "s1", "s2", "s3", "s4", "s5"]);
		expect(probedSlugs).not.toContain("closed-series");
		expect(probedSlugs).not.toContain("terminal-series");
		expect(maxActiveProbes).toBeLessThanOrEqual(4);
		expect(
			read.markets.find((m) => m.conditionId === "0xkbl-1")?.lifecycleFeed,
		).toBe("none");
		expect(
			read.markets.find((m) => m.conditionId === "0xs1")?.lifecycleFeed,
		).toBe("live");
		expect(
			read.markets.find((m) => m.conditionId === "0xclosed-1")?.lifecycleFeed,
		).toBeUndefined();
	});
});
