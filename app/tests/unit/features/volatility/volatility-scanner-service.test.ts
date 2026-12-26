// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `volatility-scanner-service` (`story.5066`, `task.1791071329`):
 *   - partial failure & truncation -> `degraded` with explicit warnings
 *   - total upstream failure -> `upstream_unavailable`
 *   - unknown / prototype selector version -> `unknown_selector_version`
 *   - deterministic ring-buffer retention cap (`maxRingBufferConditions`)
 *   - static boundary check verifying `features/volatility/` imports zero
 *     `@/adapters`, `@/bootstrap`, or sibling `@/features/*` modules.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	computeVolatilityTrackPriority,
	rankVolatilityAtVersion,
	resolveVolatilityHero,
	resolveVolatilityRankerVersion,
	VOLATILITY_RANKER_LATEST_VERSION,
	type VolatilityRankerConfig,
	type VolatilityRankerVersion,
} from "@/features/algorithms/selectors";
import {
	createVolatilityScannerService,
	type VolatilityCandidatePort,
} from "@/features/volatility/server/volatility-scanner-service";

const BASE_NOW = 1_800_000_000_000;

function makeDeps(
	overrides: Partial<Parameters<typeof createVolatilityScannerService>[0]> = {},
) {
	let clockMs = BASE_NOW;
	const logger = { info: vi.fn(), warn: vi.fn() };
	const deps: Parameters<typeof createVolatilityScannerService>[0] = {
		readSportsUniverse: vi.fn(async () => ({
			markets: [
				{
					conditionId: "0xsports1",
					marketTitle: "Thunder vs. Timberwolves",
					marketSlug: "nba-okc-min",
					sportsMarketType: "moneyline",
					acceptingOrders: true,
					closed: false,
					endDate: new Date(clockMs + 3_600_000).toISOString(),
					eventSlug: "nba-okc-min-2026-12-25",
					tokens: [
						{ tokenId: "t1", outcome: "Thunder" },
						{ tokenId: "t2", outcome: "Timberwolves" },
					],
					state: {
						period: "Q4",
						ended: false,
						score: "101-99",
						startedAt: new Date(clockMs - 125 * 60_000).toISOString(),
						sport: "nba",
					},
					elapsed: "01:37",
					volumeUsd: 120_000,
					sportTag: "nba",
					lifecyclePhase: "live" as const,
					bestBid: 0.51,
					bestAsk: 0.53,
					liquidityUsd: 80_000,
				},
			],
			truncatedByType: {},
		})),
		readCryptoUniverse: vi.fn(async () => ({
			markets: [
				{
					conditionId: "0xcrypto1",
					eventSlug: "btc-updown-5m-1",
					marketSlug: "btc-updown-5m-1",
					question: "Bitcoin Up or Down 5m",
					sportOrAsset: "btc",
					marketType: "updown_5m",
					outcomes: ["Up", "Down"] as const,
					tokenIds: ["c1", "c2"] as const,
					closed: false,
					endDateMs: clockMs + 3 * 60_000,
					volumeUsd: 25_000,
					liquidityUsd: 14_000,
					bestBid: 0.48,
					bestAsk: 0.5,
				},
			],
			truncated: false,
		})),
		resolveVersion: (v) => resolveVolatilityRankerVersion(v),
		defaultVersionId: VOLATILITY_RANKER_LATEST_VERSION,
		rankMarkets: (v, req) =>
			rankVolatilityAtVersion(v as VolatilityRankerVersion, {
				markets: req.markets as unknown as Parameters<
					typeof rankVolatilityAtVersion
				>[1]["markets"],
				nowMs: req.nowMs,
				prevState: req.prevState,
			}),
		resolveHero: (ranked, prev, nowMs, v) =>
			resolveVolatilityHero(
				ranked as unknown as Parameters<typeof resolveVolatilityHero>[0],
				prev,
				nowMs,
				(v as VolatilityRankerVersion).config as VolatilityRankerConfig,
			),
		computeTrackPriority: (candidate, nowMs, v) =>
			computeVolatilityTrackPriority(
				candidate as unknown as VolatilityCandidatePort &
					Parameters<typeof computeVolatilityTrackPriority>[0],
				nowMs,
				(v as VolatilityRankerVersion).config as VolatilityRankerConfig,
			),
		logger,
		scanEventName: "poly.volatility.scan",
		now: () => clockMs,
		...overrides,
	};
	return {
		deps,
		logger,
		advance: (ms: number) => {
			clockMs += ms;
		},
	};
}

function walkFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = path.join(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) out.push(...walkFiles(full));
		else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) out.push(full);
	}
	return out;
}

describe("volatility-scanner-service", () => {
	it("returns ok snapshot combining Class 1 + Class 2 and caches within TTL", async () => {
		const { deps, logger, advance } = makeDeps();
		const svc = createVolatilityScannerService(deps);

		const first = await svc.getSnapshot();
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		expect(first.snapshot.status).toBe("ok");
		expect(first.snapshot.selectorVersion).toBe("volatility-ranker/v2");
		expect(first.snapshot.markets).toHaveLength(2);
		expect(first.snapshot.heroConditionId).toBeTruthy();
		expect(first.snapshot.admissionThresholds).toEqual({
			minLiquidityByClass: { sports_esports: 3_000, crypto_short: 1_000 },
			minVolumeByClass: { sports_esports: 5_000, crypto_short: 500 },
			maxSpreadCents: 12,
			minMid: 0.1,
			maxMid: 0.9,
			climaxHoldSec: 90,
			dedupeMode: "event_and_type",
		});
		const sports = first.snapshot.markets.find(
			(m) => m.conditionId === "0xsports1",
		);
		expect(sports?.polymarketUrl).toBe(
			"https://polymarket.com/event/nba-okc-min-2026-12-25/nba-okc-min",
		);
		expect(sports?.clock).toBe("01:37");
		expect(logger.info).toHaveBeenCalledTimes(1);

		// Within 30s TTL: cache hit, no extra upstream reads.
		advance(10_000);
		const second = await svc.getSnapshot();
		expect(second.ok).toBe(true);
		expect(deps.readSportsUniverse).toHaveBeenCalledTimes(1);
		expect(deps.readCryptoUniverse).toHaveBeenCalledTimes(1);
	});

	it("falls back to event URL when marketSlug is null and isolates per-version state over shared upstream cache", async () => {
		const { deps, advance } = makeDeps({
			readSportsUniverse: vi.fn(async () => ({
				markets: [
					{
						conditionId: "0xml",
						marketTitle: "Thunder ML",
						marketSlug: null,
						sportsMarketType: "moneyline",
						acceptingOrders: true,
						closed: false,
						endDate: new Date(BASE_NOW + 3_600_000).toISOString(),
						eventSlug: "nba-okc-min-2026-12-25",
						tokens: [
							{ tokenId: "t1", outcome: "Thunder" },
							{ tokenId: "t2", outcome: "Timberwolves" },
						],
						state: {
							period: "Q4",
							ended: false,
							score: "101-99",
							startedAt: new Date(BASE_NOW - 125 * 60_000).toISOString(),
							sport: "nba",
						},
						elapsed: "02:00",
						volumeUsd: 120_000,
						sportTag: "nba",
						lifecyclePhase: "live" as const,
						bestBid: 0.49,
						bestAsk: 0.51,
						liquidityUsd: 80_000,
					},
					{
						conditionId: "0xspread",
						marketTitle: "Spread -3.5",
						marketSlug: "nba-okc-min-2026-12-25-spread-home-3pt5",
						sportsMarketType: "spreads",
						acceptingOrders: true,
						closed: false,
						endDate: new Date(BASE_NOW + 3_600_000).toISOString(),
						eventSlug: "nba-okc-min-2026-12-25",
						tokens: [
							{ tokenId: "s1", outcome: "Thunder" },
							{ tokenId: "s2", outcome: "Timberwolves" },
						],
						state: {
							period: "Q4",
							ended: false,
							score: "101-99",
							startedAt: new Date(BASE_NOW - 125 * 60_000).toISOString(),
							sport: "nba",
						},
						elapsed: "02:00",
						volumeUsd: 60_000,
						sportTag: "nba",
						lifecyclePhase: "live" as const,
						bestBid: 0.47,
						bestAsk: 0.51,
						liquidityUsd: 40_000,
					},
				],
				truncatedByType: {},
			})),
			readCryptoUniverse: vi.fn(async () => ({
				markets: [],
				truncated: false,
			})),
		});
		const svc = createVolatilityScannerService(deps);

		const v2 = await svc.getSnapshot();
		expect(v2.ok).toBe(true);
		if (!v2.ok) return;
		expect(v2.snapshot.selectorVersion).toBe("volatility-ranker/v2");
		expect(v2.snapshot.markets).toHaveLength(2);
		expect(v2.snapshot.admissionThresholds?.dedupeMode).toBe("event_and_type");
		expect(
			v2.snapshot.markets.find((m) => m.conditionId === "0xml")?.polymarketUrl,
		).toBe("https://polymarket.com/event/nba-okc-min-2026-12-25");
		expect(
			v2.snapshot.markets.find((m) => m.conditionId === "0xspread")
				?.polymarketUrl,
		).toBe(
			"https://polymarket.com/event/nba-okc-min-2026-12-25/nba-okc-min-2026-12-25-spread-home-3pt5",
		);

		// Calling v1 inside TTL reuses upstream cache (zero extra upstream reads) yet computes isolated v1 snapshot.
		advance(5_000);
		const v1 = await svc.getSnapshot("volatility-ranker/v1");
		expect(v1.ok).toBe(true);
		if (!v1.ok) return;
		expect(deps.readSportsUniverse).toHaveBeenCalledTimes(1);
		expect(deps.readCryptoUniverse).toHaveBeenCalledTimes(1);
		expect(v1.snapshot.selectorVersion).toBe("volatility-ranker/v1");
		expect(v1.snapshot.markets).toHaveLength(1);
		expect(v1.snapshot.admissionThresholds?.dedupeMode).toBe("event");
		// After advance(5_000): v1 wall-clock remaining = 25 - 5/60 = 24.9 min.
		expect(
			v1.snapshot.markets[0]?.metrics.estimatedMinutesRemaining,
		).toBeCloseTo(24.9, 1);
		expect(
			v2.snapshot.markets[0]?.metrics.estimatedMinutesRemaining,
		).toBeCloseTo(4.2, 1);
	});

	it("fails closed on unknown/prototype version and returns 503-class error when both classes fail", async () => {
		const { deps } = makeDeps({
			readSportsUniverse: vi.fn(async () => {
				throw new Error("sports_down");
			}),
			readCryptoUniverse: vi.fn(async () => {
				throw new Error("crypto_down");
			}),
		});
		const svc = createVolatilityScannerService(deps);

		expect(await svc.getSnapshot("bogus")).toEqual({
			ok: false,
			error: "unknown_selector_version",
		});
		expect(await svc.getSnapshot("__proto__")).toEqual({
			ok: false,
			error: "unknown_selector_version",
		});

		const totalFail = await svc.getSnapshot();
		expect(totalFail.ok).toBe(false);
		if (totalFail.ok) return;
		expect(totalFail.error).toBe("upstream_unavailable");
		expect(totalFail.warnings).toHaveLength(2);

		// Dual failure is never cached: a subsequent call retries upstream.
		const totalFailRetry = await svc.getSnapshot();
		expect(totalFailRetry.ok).toBe(false);
		expect(deps.readSportsUniverse).toHaveBeenCalledTimes(2);
		expect(deps.readCryptoUniverse).toHaveBeenCalledTimes(2);
	});

	it("returns degraded status with explicit warnings on partial failure or truncation", async () => {
		const { deps } = makeDeps({
			readSportsUniverse: vi.fn(async () => ({
				markets: [],
				truncatedByType: { "all:totals": 6000 },
			})),
			readCryptoUniverse: vi.fn(async () => {
				throw new Error("timeout");
			}),
		});
		const svc = createVolatilityScannerService(deps);
		const out = await svc.getSnapshot();
		expect(out.ok).toBe(true);
		if (!out.ok) return;
		expect(out.snapshot.status).toBe("degraded");
		expect(out.snapshot.universeCounts.sportsEsports).toBe(0);
		expect(out.snapshot.universeCounts.cryptoShort).toBeNull();
		expect(out.snapshot.warnings).toContain(
			"sports_universe_truncated:all:totals",
		);
		expect(out.snapshot.warnings).toContain("crypto_universe_error:timeout");
	});

	it("preserves prior Top-5 ring buffer history when entering climax_hold", async () => {
		let bid = 0.49;
		let ask = 0.51;
		const { deps, advance } = makeDeps({
			readSportsUniverse: vi.fn(async () => ({
				markets: [],
				truncatedByType: {},
			})),
			readCryptoUniverse: vi.fn(async () => ({
				markets: [
					{
						conditionId: "0xclimax",
						eventSlug: "btc-updown-5m-climax",
						marketSlug: "btc-updown-5m-climax",
						question: "BTC Climax",
						sportOrAsset: "btc",
						marketType: "updown_5m",
						outcomes: ["Up", "Down"] as const,
						tokenIds: ["tc1", "tc2"] as const,
						closed: false,
						endDateMs: BASE_NOW + 5 * 60_000,
						volumeUsd: 10_000,
						liquidityUsd: 10_000,
						bestBid: bid,
						bestAsk: ask,
					},
				],
				truncated: false,
			})),
		});
		const svc = createVolatilityScannerService(deps);

		const t1 = await svc.getSnapshot();
		expect(t1.ok).toBe(true);
		bid = 0.55;
		ask = 0.57;
		advance(31_000);
		const t2 = await svc.getSnapshot();
		expect(t2.ok).toBe(true);
		if (!t2.ok) return;
		expect(t2.snapshot.markets[0]?.series).toHaveLength(2);

		// Breakout past 0.90 on T+62s: priorTopIds must retain ring-buffer history.
		bid = 0.94;
		ask = 0.96;
		advance(31_000);
		const t3 = await svc.getSnapshot();
		expect(t3.ok).toBe(true);
		if (!t3.ok) return;
		const held = t3.snapshot.markets[0];
		expect(held?.phase).toBe("climax_hold");
		expect(held?.series.length).toBeGreaterThanOrEqual(3);
		expect(held?.metrics.oscillationBv).not.toBeNull();
	});

	it("caps ring buffers deterministically and returns warming on SSR timeout", async () => {
		let resolveSlow!: (v: {
			markets: [];
			truncatedByType: Record<string, number>;
		}) => void;
		const slow = makeDeps({
			readSportsUniverse: vi.fn(
				() =>
					new Promise((resolve) => {
						resolveSlow = resolve;
					}),
			),
			readCryptoUniverse: vi.fn(() => new Promise(() => undefined)),
		});
		const svcSlow = createVolatilityScannerService(slow.deps);
		const warm = await svcSlow.peekOrWarmSnapshot(20);
		expect(warm.status).toBe("warming");
		expect(warm.markets).toEqual([]);
		expect(warm.universeCounts).toEqual({
			sportsEsports: null,
			cryptoShort: null,
			eligible: null,
		});
		resolveSlow({ markets: [], truncatedByType: {} });

		// Cap check: 5 candidates with maxRingBufferConditions=2 retains top 2 by priority.
		const manyCrypto = Array.from({ length: 5 }, (_, idx) => ({
			conditionId: `0xc${idx}`,
			eventSlug: `btc-updown-5m-${idx}`,
			marketSlug: `btc-updown-5m-${idx}`,
			question: `BTC ${idx}`,
			sportOrAsset: "btc",
			marketType: "updown_5m",
			outcomes: ["Up", "Down"] as const,
			tokenIds: [`t${idx}a`, `t${idx}b`] as const,
			closed: false,
			endDateMs: BASE_NOW + (idx + 2) * 60_000,
			volumeUsd: 10_000,
			liquidityUsd: 10_000,
			bestBid: 0.49,
			bestAsk: 0.51,
		}));
		const capped = makeDeps({
			readSportsUniverse: vi.fn(async () => ({
				markets: [],
				truncatedByType: {},
			})),
			readCryptoUniverse: vi.fn(async () => ({
				markets: manyCrypto,
				truncated: false,
			})),
			maxRingBufferConditions: 2,
		});
		const svcCap = createVolatilityScannerService(capped.deps);
		const res = await svcCap.getSnapshot();
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const withSeries = res.snapshot.markets.filter((m) => m.series.length > 0);
		expect(withSeries.map((m) => m.conditionId)).toEqual(["0xc0", "0xc1"]);
	});

	it("returns Redis-cached snapshot on cold peekOrWarmSnapshot timeout instead of warming", async () => {
		const seed = makeDeps();
		const seedSvc = createVolatilityScannerService(seed.deps);
		const seeded = await seedSvc.getSnapshot();
		expect(seeded.ok).toBe(true);
		if (!seeded.ok) return;

		let rejectSports!: (e: Error) => void;
		let rejectCrypto!: (e: Error) => void;
		let sportsCalls = 0;
		const cold = makeDeps({
			now: () => 0,
			readSportsUniverse: vi.fn(() => {
				sportsCalls += 1;
				if (sportsCalls === 1) {
					return new Promise((_resolve, reject) => {
						rejectSports = reject;
					});
				}
				return Promise.resolve({ markets: [], truncatedByType: {} });
			}),
			readCryptoUniverse: vi.fn(() => {
				if (sportsCalls === 1) {
					return new Promise((_resolve, reject) => {
						rejectCrypto = reject;
					});
				}
				return Promise.resolve({ markets: [], truncated: false });
			}),
			readCachedSnapshot: vi.fn(async () => seeded.snapshot),
		});
		const coldSvc = createVolatilityScannerService(cold.deps);
		const result = await coldSvc.peekOrWarmSnapshot(20);
		expect(result.status).toBe("ok");
		expect(result.markets.length).toBeGreaterThan(0);

		// First flight fails and clears state.inFlight without touching cachedAtMs.
		// Because Redis hydration keeps cachedAtMs at -Infinity, getSnapshot() at clock=0
		// must NOT serve the stale Redis snapshot as fresh — it must run a live scan.
		rejectSports(new Error("sports_down"));
		rejectCrypto(new Error("crypto_down"));
		await new Promise((r) => setTimeout(r, 10));
		const liveRes = await coldSvc.getSnapshot();
		expect(liveRes.ok).toBe(true);
		expect(sportsCalls).toBe(2);
		if (!liveRes.ok) return;
		expect(liveRes.snapshot.markets).toEqual([]);
	});

	it("does not stall fast live scans on slow readCachedSnapshot, respects timeout, ignores warming cache, and skips empty writes", async () => {
		const writeSpy = vi.fn(async () => {});
		const fast = makeDeps({
			readCachedSnapshot: vi.fn(() => new Promise(() => undefined)),
			writeCachedSnapshot: writeSpy,
		});
		const fastSvc = createVolatilityScannerService(fast.deps);
		const t0 = Date.now();
		const fastOut = await fastSvc.peekOrWarmSnapshot(2_500);
		expect(Date.now() - t0).toBeLessThan(350);
		expect(fastOut.status).toBe("ok");
		expect(writeSpy).toHaveBeenCalledTimes(1);

		// Hanging readCachedSnapshot on slow upstream must respect short timeoutMs.
		let resolveSlow!: (v: {
			markets: [];
			truncatedByType: Record<string, number>;
		}) => void;
		const hang = makeDeps({
			readSportsUniverse: vi.fn(
				() =>
					new Promise((resolve) => {
						resolveSlow = resolve;
					}),
			),
			readCryptoUniverse: vi.fn(() => new Promise(() => undefined)),
			readCachedSnapshot: vi.fn(() => new Promise(() => undefined)),
		});
		const hangSvc = createVolatilityScannerService(hang.deps);
		const t1 = Date.now();
		const hangOut = await hangSvc.peekOrWarmSnapshot(30);
		expect(Date.now() - t1).toBeLessThan(300);
		expect(hangOut.status).toBe("warming");
		resolveSlow({ markets: [], truncatedByType: {} });

		// Rejecting readCachedSnapshot and warming-status cache both fall back cleanly.
		let resolveRejectSlow!: (v: {
			markets: [];
			truncatedByType: Record<string, number>;
		}) => void;
		const rejectCache = makeDeps({
			readSportsUniverse: vi.fn(
				() =>
					new Promise((resolve) => {
						resolveRejectSlow = resolve;
					}),
			),
			readCryptoUniverse: vi.fn(() => new Promise(() => undefined)),
			readCachedSnapshot: vi.fn(async () => {
				throw new Error("redis_boom");
			}),
		});
		const rejSvc = createVolatilityScannerService(rejectCache.deps);
		expect((await rejSvc.peekOrWarmSnapshot(20)).status).toBe("warming");
		resolveRejectSlow({ markets: [], truncatedByType: {} });

		let resolveWarmSlow!: (v: {
			markets: [];
			truncatedByType: Record<string, number>;
		}) => void;
		const warmingCache = makeDeps({
			readSportsUniverse: vi.fn(
				() =>
					new Promise((resolve) => {
						resolveWarmSlow = resolve;
					}),
			),
			readCryptoUniverse: vi.fn(() => new Promise(() => undefined)),
			readCachedSnapshot: vi.fn(async () => ({
				...fastOut,
				status: "warming" as const,
			})),
		});
		const warmCacheSvc = createVolatilityScannerService(warmingCache.deps);
		expect((await warmCacheSvc.peekOrWarmSnapshot(20)).status).toBe("warming");
		resolveWarmSlow({ markets: [], truncatedByType: {} });

		// Empty snapshot must not invoke writeCachedSnapshot.
		const emptyWrite = vi.fn(async () => {});
		const emptySvc = createVolatilityScannerService(
			makeDeps({
				readSportsUniverse: vi.fn(async () => ({
					markets: [],
					truncatedByType: {},
				})),
				readCryptoUniverse: vi.fn(async () => ({
					markets: [],
					truncated: false,
				})),
				writeCachedSnapshot: emptyWrite,
			}).deps,
		);
		const emptyRes = await emptySvc.getSnapshot();
		expect(emptyRes.ok).toBe(true);
		expect(emptyWrite).not.toHaveBeenCalled();
	});

	it("enforces hexagonal isolation for src/features/volatility/", () => {
		const featureDir = path.resolve(process.cwd(), "src/features/volatility");
		const files = walkFiles(featureDir);
		expect(files.length).toBeGreaterThan(0);
		const forbidden =
			/(?:from|import\s*\()\s*["'](@\/adapters|@\/bootstrap|@\/app|@\/features\/(?!volatility\b))/;
		// Self-test detector against synthetic accept/reject samples.
		expect(forbidden.test('import x from "@/adapters/foo";')).toBe(true);
		expect(forbidden.test('const m = await import("@/bootstrap/x");')).toBe(
			true,
		);
		expect(forbidden.test('import x from "@/features/algorithms";')).toBe(true);
		expect(forbidden.test('import x from "@/features/volatility/x";')).toBe(
			false,
		);
		expect(forbidden.test('import x from "@/shared/util/cn";')).toBe(false);
		for (const file of files) {
			const src = readFileSync(file, "utf8");
			expect(forbidden.test(src), `Forbidden import in ${file}`).toBe(false);
		}
	});
});
