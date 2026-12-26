// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/rewards-universe-source`
 * Purpose: Read-only, CDN-cached, rate-limit-safe reader for non-sports
 *   Polymarket Liquidity Rewards pools (daily weather events + Gamma active
 *   reward markets + CLOB `/sampling-markets`), enriched with live CLOB L2
 *   `/book` depth and Data-API v2 `prices-history?interval=1d`.
 * Scope: Public HTTP GET reads + Zod validation. Zero DB, zero auth, zero
 *   `_cb` nonce. Bounded concurrency (`<= 6`) and per-request timeouts.
 * Invariants:
 *   - RATE_LIMIT_SAFE — caps enrichment to `maxEnrichMarkets` (48) with at most
 *     6 concurrent fetches; never bursts Polymarket APIs.
 *   - FAIL_CLOSED_PARTIAL — malformed rows are dropped individually; partial
 *     upstream failures append explicit `warnings[]` instead of fabricating 0s.
 * Side-effects: HTTPS GET to gamma-api, clob, and data-api.polymarket.com.
 * Links: https://poly.cognidao.org/knowledge/liquidity-rewards-roadmap,
 *   https://poly.cognidao.org/knowledge/polymarket-liquidity-rewards-mm,
 *   work/items/task.1791071197
 * @public
 */

import type { PolyRewardsCandidateCategory } from "@cogni/poly-node-contracts";
import { z } from "zod";
import type {
	RewardsBookLevelPort,
	RewardsCandidatePort,
	RewardsPricePointPort,
	RewardsUniverseReadResult,
} from "@/features/rewards-scanner/server/rewards-scanner-service";

const DEFAULT_GAMMA_URL = "https://gamma-api.polymarket.com";
const DEFAULT_CLOB_URL = "https://clob.polymarket.com";
const DEFAULT_DATA_API_URL = "https://data-api.polymarket.com";
const DEFAULT_TIMEOUT_MS = 6_000;
const DEFAULT_MAX_ENRICH = 48;
const DEFAULT_CONCURRENCY = 6;

const SPORTS_PREFIXES = [
	"nba-",
	"nfl-",
	"nhl-",
	"mlb-",
	"cbb-",
	"cwbb-",
	"cfb-",
	"wnba-",
	"mls-",
	"epl-",
	"ucl-",
	"lal-",
	"bun-",
	"sea-",
	"fl1-",
	"atp-",
	"wta-",
	"itf-",
	"ufc-",
	"cs2-",
	"lol-",
	"dota",
	"val-",
] as const;

const GammaRewardSchema = z
	.object({
		rewardsDailyRate: z.union([z.number(), z.string()]).nullish(),
	})
	.passthrough();

const GammaMarketSchema = z
	.object({
		conditionId: z.string().min(1),
		slug: z.string().nullish(),
		question: z.string().nullish(),
		groupItemTitle: z.string().nullish(),
		outcomes: z.string().nullish(),
		clobTokenIds: z.string().nullish(),
		closed: z.boolean().nullish(),
		acceptingOrders: z.boolean().nullish(),
		endDate: z.string().nullish(),
		volume24hr: z.union([z.number(), z.string()]).nullish(),
		liquidityNum: z.union([z.number(), z.string()]).nullish(),
		liquidity: z.union([z.number(), z.string()]).nullish(),
		feesEnabled: z.boolean().nullish(),
		rewardsMaxSpread: z.union([z.number(), z.string()]).nullish(),
		rewardsMinSize: z.union([z.number(), z.string()]).nullish(),
		clobRewards: z.array(GammaRewardSchema).nullish(),
		events: z
			.array(
				z
					.object({
						slug: z.string().nullish(),
						title: z.string().nullish(),
					})
					.passthrough(),
			)
			.nullish(),
	})
	.passthrough();

const GammaEventSchema = z
	.object({
		slug: z.string().min(1),
		title: z.string().nullish(),
		endDate: z.string().nullish(),
		markets: z.array(GammaMarketSchema).nullish(),
	})
	.passthrough();

const SamplingMarketSchema = z
	.object({
		condition_id: z.string().min(1),
		market_slug: z.string().nullish(),
		question: z.string().nullish(),
		closed: z.boolean().nullish(),
		accepting_orders: z.boolean().nullish(),
		end_date_iso: z.string().nullish(),
		fees_enabled: z.boolean().nullish(),
		tokens: z
			.array(
				z
					.object({
						token_id: z.string().min(1),
						outcome: z.string().nullish(),
					})
					.passthrough(),
			)
			.nullish(),
		rewards: z
			.object({
				min_size: z.union([z.number(), z.string()]).nullish(),
				max_spread: z.union([z.number(), z.string()]).nullish(),
				rates: z
					.array(
						z
							.object({
								rewards_daily_rate: z.union([z.number(), z.string()]).nullish(),
							})
							.passthrough(),
					)
					.nullish(),
			})
			.nullish(),
	})
	.passthrough();

const ClobBookLevelSchema = z.object({
	price: z.union([z.number(), z.string()]),
	size: z.union([z.number(), z.string()]),
});

const ClobBookSchema = z.object({
	bids: z.array(ClobBookLevelSchema).optional(),
	asks: z.array(ClobBookLevelSchema).optional(),
});

const DataApiPriceHistorySchema = z.object({
	data: z
		.array(
			z.object({
				timestamp: z.number().finite(),
				price: z.number().finite(),
			}),
		)
		.optional(),
});

interface RawRewardSeed {
	readonly conditionId: string;
	readonly eventSlug: string;
	readonly marketSlug: string | null;
	readonly question: string;
	readonly category: PolyRewardsCandidateCategory;
	readonly isSports: boolean;
	readonly outcomes: readonly [string, string];
	readonly tokenIds: readonly [string, string];
	readonly dailyRateUsd: number;
	readonly maxSpreadCents: number;
	readonly minSizeShares: number;
	readonly feesEnabled: boolean | null;
	readonly closed: boolean | null;
	readonly endDateMs: number | null;
	readonly volume24hUsd: number | null;
	readonly liquidityUsd: number | null;
}

function toFiniteNumber(val: number | string | null | undefined): number | null {
	if (val === null || val === undefined) return null;
	const n = typeof val === "number" ? val : Number(val);
	return Number.isFinite(n) ? n : null;
}

function parseJsonStringTuple(
	raw: string | null | undefined,
): readonly [string, string] | null {
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			Array.isArray(parsed) &&
			parsed.length === 2 &&
			typeof parsed[0] === "string" &&
			typeof parsed[1] === "string" &&
			parsed[0].length > 0 &&
			parsed[1].length > 0
		) {
			return [parsed[0], parsed[1]];
		}
	} catch {
		return null;
	}
	return null;
}

function isSportsSlug(slug: string): boolean {
	const low = slug.toLowerCase();
	return SPORTS_PREFIXES.some((prefix) => low.startsWith(prefix));
}

function classifyCategory(
	eventSlug: string,
	question: string,
): PolyRewardsCandidateCategory {
	const text = `${eventSlug} ${question}`.toLowerCase();
	if (
		text.includes("highest-temperature") ||
		text.includes("temperature in ") ||
		text.includes("rain") ||
		text.includes("snow") ||
		text.includes("weather")
	) {
		return "weather_daily";
	}
	if (
		text.includes("fed") ||
		text.includes("rate") ||
		text.includes("election") ||
		text.includes("president") ||
		text.includes("cuba") ||
		text.includes("iran") ||
		text.includes("russia") ||
		text.includes("ukraine") ||
		text.includes("tariff") ||
		text.includes("law")
	) {
		return "macro_politics";
	}
	if (
		text.includes("bitcoin") ||
		text.includes("ethereum") ||
		text.includes("btc") ||
		text.includes("eth") ||
		text.includes("solana") ||
		text.includes("satoshi")
	) {
		return "crypto";
	}
	if (
		text.includes("ai ") ||
		text.includes("openai") ||
		text.includes("anthropic") ||
		text.includes("h200") ||
		text.includes("h100") ||
		text.includes("box office") ||
		text.includes("avengers") ||
		text.includes("tweet")
	) {
		return "culture_tech";
	}
	return "other";
}

async function fetchJsonWithTimeout(
	fetchFn: typeof fetch,
	url: string,
	timeoutMs: number,
): Promise<unknown> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetchFn(url, {
			headers: { Accept: "application/json" },
			signal: controller.signal,
		});
		if (!res.ok) {
			throw new Error(`http_${res.status}`);
		}
		return await res.json();
	} finally {
		clearTimeout(timer);
	}
}

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let cursor = 0;
	async function worker(): Promise<void> {
		while (true) {
			const idx = cursor;
			cursor += 1;
			if (idx >= items.length) return;
			results[idx] = await fn(items[idx] as T);
		}
	}
	const workers = Array.from(
		{ length: Math.min(limit, Math.max(1, items.length)) },
		() => worker(),
	);
	await Promise.all(workers);
	return results;
}

export interface RewardsUniverseSource {
	read(): Promise<RewardsUniverseReadResult>;
}

export interface RewardsUniverseSourceOptions {
	readonly fetchFn?: typeof fetch;
	readonly gammaBaseUrl?: string;
	readonly clobBaseUrl?: string;
	readonly dataApiBaseUrl?: string;
	readonly timeoutMs?: number;
	readonly maxEnrichMarkets?: number;
	readonly concurrency?: number;
}

export function createRewardsUniverseSource(
	options: RewardsUniverseSourceOptions = {},
): RewardsUniverseSource {
	const fetchFn = options.fetchFn ?? fetch;
	const gammaBaseUrl = options.gammaBaseUrl ?? DEFAULT_GAMMA_URL;
	const clobBaseUrl = options.clobBaseUrl ?? DEFAULT_CLOB_URL;
	const dataApiBaseUrl = options.dataApiBaseUrl ?? DEFAULT_DATA_API_URL;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxEnrich = options.maxEnrichMarkets ?? DEFAULT_MAX_ENRICH;
	const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;

	function parseGammaMarketSeed(
		raw: unknown,
		fallbackEventSlug?: string,
		fallbackEndDate?: string | null,
	): RawRewardSeed | null {
		const parsed = GammaMarketSchema.safeParse(raw);
		if (!parsed.success) return null;
		const m = parsed.data;
		if (m.closed === true || m.acceptingOrders === false) return null;
		const dailyRateUsd = (m.clobRewards ?? []).reduce(
			(sum, r) => sum + (toFiniteNumber(r.rewardsDailyRate) ?? 0),
			0,
		);
		const maxSpreadCents = toFiniteNumber(m.rewardsMaxSpread);
		const minSizeShares = toFiniteNumber(m.rewardsMinSize);
		if (
			dailyRateUsd <= 0 ||
			maxSpreadCents === null ||
			maxSpreadCents <= 0 ||
			minSizeShares === null ||
			minSizeShares <= 0
		) {
			return null;
		}
		const tokenIds = parseJsonStringTuple(m.clobTokenIds);
		const outcomes = parseJsonStringTuple(m.outcomes) ?? ["Yes", "No"];
		if (!tokenIds) return null;
		const eventSlug =
			m.events?.[0]?.slug?.trim() ||
			fallbackEventSlug?.trim() ||
			m.slug?.trim() ||
			"";
		if (!eventSlug) return null;
		const question =
			m.question?.trim() || m.groupItemTitle?.trim() || eventSlug;
		const endDateStr = m.endDate ?? fallbackEndDate ?? null;
		const endDateMs = endDateStr ? Date.parse(endDateStr) : Number.NaN;
		return {
			conditionId: m.conditionId,
			eventSlug,
			marketSlug: m.slug?.trim() || null,
			question,
			category: classifyCategory(eventSlug, question),
			isSports: isSportsSlug(eventSlug) || isSportsSlug(m.slug ?? ""),
			outcomes,
			tokenIds,
			dailyRateUsd,
			maxSpreadCents,
			minSizeShares,
			feesEnabled: m.feesEnabled ?? null,
			closed: m.closed ?? null,
			endDateMs: Number.isFinite(endDateMs) ? endDateMs : null,
			volume24hUsd: toFiniteNumber(m.volume24hr),
			liquidityUsd:
				toFiniteNumber(m.liquidityNum) ?? toFiniteNumber(m.liquidity),
		};
	}

	return {
		async read(): Promise<RewardsUniverseReadResult> {
			const warnings: string[] = [];
			const seeds = new Map<string, RawRewardSeed>();
			let succeededSources = 0;

			// Source 1: Active daily weather events (primary uncrowded MM-A supply).
			const weatherPromise = (async () => {
				const raw = await fetchJsonWithTimeout(
					fetchFn,
					`${gammaBaseUrl}/events?active=true&closed=false&limit=50&order=volume24hr&ascending=false&tag_slug=weather`,
					timeoutMs,
				);
				if (!Array.isArray(raw)) throw new Error("gamma_weather_not_array");
				for (const item of raw) {
					const evParsed = GammaEventSchema.safeParse(item);
					if (!evParsed.success) continue;
					const ev = evParsed.data;
					for (const m of ev.markets ?? []) {
						const seed = parseGammaMarketSeed(m, ev.slug, ev.endDate ?? null);
						if (seed) seeds.set(seed.conditionId, seed);
					}
				}
			})();

			// Source 2: Active top Gamma markets carrying clobRewards.
			const gammaTopPromise = (async () => {
				const raw = await fetchJsonWithTimeout(
					fetchFn,
					`${gammaBaseUrl}/markets?active=true&closed=false&limit=200&order=volume24hr&ascending=false`,
					timeoutMs,
				);
				if (!Array.isArray(raw)) throw new Error("gamma_markets_not_array");
				for (const item of raw) {
					const seed = parseGammaMarketSeed(item);
					if (seed && !seeds.has(seed.conditionId)) {
						seeds.set(seed.conditionId, seed);
					}
				}
			})();

			// Source 3: CLOB /sampling-markets page 1 for lower-volume non-sports gems.
			const samplingPromise = (async () => {
				const raw = await fetchJsonWithTimeout(
					fetchFn,
					`${clobBaseUrl}/sampling-markets`,
					timeoutMs,
				);
				const data =
					typeof raw === "object" &&
					raw !== null &&
					Array.isArray((raw as { data?: unknown }).data)
						? (raw as { data: unknown[] }).data
						: null;
				if (!data) throw new Error("sampling_markets_bad_shape");
				for (const item of data) {
					const parsed = SamplingMarketSchema.safeParse(item);
					if (!parsed.success) continue;
					const sm = parsed.data;
					if (seeds.has(sm.condition_id)) continue;
					if (sm.closed === true || sm.accepting_orders === false) continue;
					const dailyRateUsd = (sm.rewards?.rates ?? []).reduce(
						(sum, r) => sum + (toFiniteNumber(r.rewards_daily_rate) ?? 0),
						0,
					);
					const maxSpreadCents = toFiniteNumber(sm.rewards?.max_spread);
					const minSizeShares = toFiniteNumber(sm.rewards?.min_size);
					if (
						dailyRateUsd < 15 ||
						maxSpreadCents === null ||
						maxSpreadCents <= 0 ||
						minSizeShares === null ||
						minSizeShares <= 0 ||
						minSizeShares > 100
					) {
						continue;
					}
					const toks = sm.tokens ?? [];
					if (toks.length !== 2) continue;
					const t0 = toks[0];
					const t1 = toks[1];
					if (!t0 || !t1) continue;
					const slug = sm.market_slug?.trim() ?? "";
					if (!slug) continue;
					const question = sm.question?.trim() || slug;
					const endDateMs = sm.end_date_iso
						? Date.parse(sm.end_date_iso)
						: Number.NaN;
					seeds.set(sm.condition_id, {
						conditionId: sm.condition_id,
						eventSlug: slug,
						marketSlug: slug,
						question,
						category: classifyCategory(slug, question),
						isSports: isSportsSlug(slug),
						outcomes: [t0.outcome?.trim() || "Yes", t1.outcome?.trim() || "No"],
						tokenIds: [t0.token_id, t1.token_id],
						dailyRateUsd,
						maxSpreadCents,
						minSizeShares,
						feesEnabled: sm.fees_enabled ?? null,
						closed: sm.closed ?? null,
						endDateMs: Number.isFinite(endDateMs) ? endDateMs : null,
						volume24hUsd: null,
						liquidityUsd: null,
					});
				}
			})();

			const settled = await Promise.allSettled([
				weatherPromise,
				gammaTopPromise,
				samplingPromise,
			]);
			const names = ["gamma_weather", "gamma_markets", "clob_sampling"] as const;
			for (let i = 0; i < settled.length; i += 1) {
				const res = settled[i];
				if (res?.status === "fulfilled") {
					succeededSources += 1;
				} else {
					warnings.push(`${names[i]}_failed`);
				}
			}
			if (succeededSources === 0) {
				throw new Error("all_rewards_sources_failed");
			}

			// Prioritize weather daily pools + high daily-rate-per-minSize non-sports pools.
			const allSeeds = [...seeds.values()]
				.filter((s) => !s.isSports && s.minSizeShares <= 100 && s.dailyRateUsd >= 5)
				.sort((a, b) => {
					const wa = a.category === "weather_daily" ? 1 : 0;
					const wb = b.category === "weather_daily" ? 1 : 0;
					if (wa !== wb) return wb - wa;
					const ra = a.dailyRateUsd / Math.max(a.minSizeShares, 10);
					const rb = b.dailyRateUsd / Math.max(b.minSizeShares, 10);
					return rb - ra;
				});

			const toEnrich = allSeeds.slice(0, maxEnrich);
			let bookFailures = 0;
			let historyFailures = 0;
			let scoredWithBookCount = 0;

			const candidates = await mapWithConcurrency(
				toEnrich,
				concurrency,
				async (seed): Promise<RewardsCandidatePort> => {
					const yesToken = seed.tokenIds[0];
					let bids: RewardsBookLevelPort[] = [];
					let asks: RewardsBookLevelPort[] = [];
					let priceHistory: RewardsPricePointPort[] = [];

					const [bookRes, histRes] = await Promise.allSettled([
						fetchJsonWithTimeout(
							fetchFn,
							`${clobBaseUrl}/book?token_id=${encodeURIComponent(yesToken)}`,
							timeoutMs,
						),
						fetchJsonWithTimeout(
							fetchFn,
							`${dataApiBaseUrl}/v2/prices-history?tokenId=${encodeURIComponent(yesToken)}&interval=1d`,
							timeoutMs,
						),
					]);

					if (bookRes.status === "fulfilled") {
						const parsed = ClobBookSchema.safeParse(bookRes.value);
						if (parsed.success) {
							bids = (parsed.data.bids ?? [])
								.map((lvl) => ({
									price: toFiniteNumber(lvl.price) ?? Number.NaN,
									size: toFiniteNumber(lvl.size) ?? Number.NaN,
								}))
								.filter(
									(lvl) =>
										Number.isFinite(lvl.price) &&
										Number.isFinite(lvl.size) &&
										lvl.size > 0,
								);
							asks = (parsed.data.asks ?? [])
								.map((lvl) => ({
									price: toFiniteNumber(lvl.price) ?? Number.NaN,
									size: toFiniteNumber(lvl.size) ?? Number.NaN,
								}))
								.filter(
									(lvl) =>
										Number.isFinite(lvl.price) &&
										Number.isFinite(lvl.size) &&
										lvl.size > 0,
								);
							if (bids.length > 0 && asks.length > 0) {
								scoredWithBookCount += 1;
							}
						} else {
							bookFailures += 1;
						}
					} else {
						bookFailures += 1;
					}

					if (histRes.status === "fulfilled") {
						const parsed = DataApiPriceHistorySchema.safeParse(histRes.value);
						if (parsed.success) {
							priceHistory = (parsed.data.data ?? []).map((pt) => ({
								tsMs: pt.timestamp * 1_000,
								price: pt.price,
							}));
						} else {
							historyFailures += 1;
						}
					} else {
						historyFailures += 1;
					}

					return {
						conditionId: seed.conditionId,
						eventSlug: seed.eventSlug,
						marketSlug: seed.marketSlug,
						question: seed.question,
						category: seed.category,
						isSports: seed.isSports,
						outcomes: seed.outcomes,
						tokenIds: seed.tokenIds,
						dailyRateUsd: seed.dailyRateUsd,
						maxSpreadCents: seed.maxSpreadCents,
						minSizeShares: seed.minSizeShares,
						feesEnabled: seed.feesEnabled,
						closed: seed.closed,
						endDateMs: seed.endDateMs,
						volume24hUsd: seed.volume24hUsd,
						liquidityUsd: seed.liquidityUsd,
						bids,
						asks,
						priceHistory,
					};
				},
			);

			if (bookFailures > 0) {
				warnings.push(`clob_book_partial_failures:${bookFailures}`);
			}
			if (historyFailures > 0) {
				warnings.push(`price_history_partial_failures:${historyFailures}`);
			}

			return {
				candidates,
				scannedCount: seeds.size,
				scoredWithBookCount,
				warnings,
			};
		},
	};
}
