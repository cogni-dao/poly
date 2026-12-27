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
 *   - RATE_LIMIT_SAFE — caps enrichment to `maxEnrichMarkets` (72) with at most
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
import { parseWeatherLocalDayWindow } from "./metar-weather-feed";

const DEFAULT_GAMMA_URL = "https://gamma-api.polymarket.com";
const DEFAULT_CLOB_URL = "https://clob.polymarket.com";
const DEFAULT_DATA_API_URL = "https://data-api.polymarket.com";
const DEFAULT_TIMEOUT_MS = 6_000;
const DEFAULT_MAX_ENRICH = 72;
const DEFAULT_CONCURRENCY = 4;
const GAMMA_HYDRATE_CHUNK_SIZE = 20;
const PREFILTER_MIN_MID = 0.08;
const PREFILTER_MAX_MID = 0.92;
const PREFILTER_SPREAD_BUFFER_USD = 0.005;
// Intentionally 0.5h looser than rank-rewards.ts minHoursToExpiry (2h);
// update this constant first if a future ranker version lowers below 1.5h.
const PREFILTER_MIN_HOURS_TO_EXPIRY = 1.5;
const NON_WEATHER_RESERVE_SLOTS = 8;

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

const SPORTS_TOKEN_RE =
	/\b(?:nba|nfl|nhl|mlb|mls|wnba|ncaa|ncaab|ncaaf|cfp|epl|ucl|ufc|pga|lpga|atp|wta|fifa|nfc|afc|pro football|premier league|champions league|la liga|bundesliga|serie a|ligue 1|super bowl|world series|stanley cup|nba finals|rookie of the year|mvp|heisman|ballon dor|ballon d or|world cup|formula 1|f1|grand prix|wimbledon|us open|french open|australian open|masters tournament|regular season|playoffs|national championship|counter strike|dota 2|league of legends|valorant)\b/;

const WEATHER_CATEGORY_RE =
	/\b(?:highest temperature|temperature in|rainfall|rain|snowfall|snow|precipitation|weather|fahrenheit|celsius)\b/;

const MACRO_POLITICS_CATEGORY_RE =
	/\b(?:fed|fomc|interest rate|inflation|cpi|gdp|election|president|presidential|senate|congress|cuba|iran|russia|ukraine|tariff|tariffs|supreme court|ceasefire|strike)\b/;

const CRYPTO_CATEGORY_RE =
	/\b(?:bitcoin|ethereum|btc|eth|solana|sol|xrp|dogecoin|satoshi|crypto)\b/;

const CULTURE_TECH_CATEGORY_RE =
	/\b(?:ai|openai|anthropic|gemini|h200|h100|box office|avengers|oscar|oscars|grammy|tweet|tweets)\b/;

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
		resolutionSource: z.string().nullish(),
		outcomes: z.string().nullish(),
		clobTokenIds: z.string().nullish(),
		closed: z.boolean().nullish(),
		acceptingOrders: z.boolean().nullish(),
		endDate: z.string().nullish(),
		bestBid: z.union([z.number(), z.string()]).nullish(),
		bestAsk: z.union([z.number(), z.string()]).nullish(),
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
						resolutionSource: z.string().nullish(),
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
		resolutionSource: z.string().nullish(),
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

export interface RawRewardSeed {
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
	readonly resolutionSource?: string | null;
	readonly groupItemTitle?: string | null;
	readonly gammaBestBid?: number | null;
	readonly gammaBestAsk?: number | null;
	readonly volume24hUsd: number | null;
	readonly liquidityUsd: number | null;
}

function compareSeedsByScore(a: RawRewardSeed, b: RawRewardSeed): number {
	const ra = a.dailyRateUsd / Math.max(a.minSizeShares, 10);
	const rb = b.dailyRateUsd / Math.max(b.minSizeShares, 10);
	if (rb !== ra) return rb - ra;
	return a.conditionId < b.conditionId
		? -1
		: a.conditionId > b.conditionId
			? 1
			: 0;
}

function roundRobinByEvent(seeds: readonly RawRewardSeed[]): RawRewardSeed[] {
	const sorted = seeds.slice().sort(compareSeedsByScore);
	const byEvent = new Map<string, RawRewardSeed[]>();
	for (const seed of sorted) {
		const key = seed.eventSlug.trim().toLowerCase();
		let group = byEvent.get(key);
		if (!group) {
			group = [];
			byEvent.set(key, group);
		}
		group.push(seed);
	}
	const groups = [...byEvent.values()];
	const result: RawRewardSeed[] = [];
	for (let round = 0; ; round += 1) {
		let added = false;
		for (const group of groups) {
			const item = group[round];
			if (item) {
				result.push(item);
				added = true;
			}
		}
		if (!added) break;
	}
	return result;
}

export function selectSeedsToEnrich(
	seeds: readonly RawRewardSeed[],
	options: {
		readonly maxEnrich: number;
		readonly nowMs: number;
		readonly samplingOnlyIds?: ReadonlySet<string>;
	},
): RawRewardSeed[] {
	const cap = Math.max(0, Math.floor(options.maxEnrich));
	if (cap === 0) return [];
	const minExpiryMs = PREFILTER_MIN_HOURS_TO_EXPIRY * 3_600_000;
	const weatherSeeds: RawRewardSeed[] = [];
	const otherSeeds: RawRewardSeed[] = [];

	for (const seed of seeds) {
		if (seed.isSports || seed.minSizeShares > 100 || seed.dailyRateUsd < 5) {
			continue;
		}
		// Unhydrated sampling-only weather seeds carry Gamma's placeholder 12:00Z
		// endDateMs before condition_ids hydration resolves station-local dayEndUtcMs.
		const exemptSamplingWeatherExpiry =
			options.samplingOnlyIds?.has(seed.conditionId) === true &&
			seed.category === "weather_daily";
		if (
			!exemptSamplingWeatherExpiry &&
			seed.endDateMs !== null &&
			Number.isFinite(seed.endDateMs) &&
			seed.endDateMs - options.nowMs < minExpiryMs
		) {
			continue;
		}
		const bb = seed.gammaBestBid;
		const ba = seed.gammaBestAsk;
		if (
			typeof bb === "number" &&
			typeof ba === "number" &&
			Number.isFinite(bb) &&
			Number.isFinite(ba) &&
			bb > 0 &&
			ba < 1 &&
			ba > bb
		) {
			const mid = (bb + ba) / 2;
			const halfSpread = (ba - bb) / 2;
			if (
				mid < PREFILTER_MIN_MID ||
				mid > PREFILTER_MAX_MID ||
				halfSpread >= seed.maxSpreadCents / 100 + PREFILTER_SPREAD_BUFFER_USD
			) {
				continue;
			}
		}
		if (seed.category === "weather_daily") {
			weatherSeeds.push(seed);
		} else {
			otherSeeds.push(seed);
		}
	}

	const weatherRR = roundRobinByEvent(weatherSeeds);
	const otherRR = roundRobinByEvent(otherSeeds);
	const reserveOther = Math.min(
		otherRR.length,
		Math.min(NON_WEATHER_RESERVE_SLOTS, Math.floor(cap / 6)),
	);
	const weatherTake = Math.min(
		weatherRR.length,
		Math.max(0, cap - reserveOther),
	);
	const selectedWeather = weatherRR.slice(0, weatherTake);
	const reservedOther = otherRR.slice(0, reserveOther);
	const remaining = Math.max(
		0,
		cap - selectedWeather.length - reservedOther.length,
	);
	const backfillOther = otherRR.slice(reserveOther, reserveOther + remaining);
	return [...selectedWeather, ...reservedOther, ...backfillOther];
}

function toFiniteNumber(
	val: number | string | null | undefined,
): number | null {
	if (val === null || val === undefined) return null;
	const n = typeof val === "number" ? val : Number(val);
	return Number.isFinite(n) ? n : null;
}

function toNonNegativeNumber(
	val: number | string | null | undefined,
): number | null {
	const n = toFiniteNumber(val);
	return n !== null && n >= 0 ? n : null;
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

function normalizeTokenText(raw: string): string {
	return raw.toLowerCase().replace(/['’]+/g, "").replace(/[-_]+/g, " ");
}

export function isSportsMarket(
	eventSlug: string,
	marketSlug: string | null | undefined,
	question: string,
): boolean {
	const evLow = eventSlug.toLowerCase();
	const mkLow = (marketSlug ?? "").toLowerCase();
	if (
		SPORTS_PREFIXES.some(
			(prefix) => evLow.startsWith(prefix) || mkLow.startsWith(prefix),
		)
	) {
		return true;
	}
	const text = normalizeTokenText(
		`${eventSlug} ${marketSlug ?? ""} ${question}`,
	);
	return SPORTS_TOKEN_RE.test(text);
}

export function classifyCategory(
	eventSlug: string,
	question: string,
): PolyRewardsCandidateCategory {
	const text = normalizeTokenText(`${eventSlug} ${question}`);
	if (WEATHER_CATEGORY_RE.test(text)) {
		return "weather_daily";
	}
	if (MACRO_POLITICS_CATEGORY_RE.test(text)) {
		return "macro_politics";
	}
	if (CRYPTO_CATEGORY_RE.test(text)) {
		return "crypto";
	}
	if (CULTURE_TECH_CATEGORY_RE.test(text)) {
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
	if (items.length === 0) return [];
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
	const workerCount = Math.min(Math.max(1, Math.floor(limit)), items.length);
	const workers = Array.from({ length: workerCount }, () => worker());
	await Promise.all(workers);
	return results;
}

export function resolveEffectiveEndDateMs(
	gammaEndDateMs: number | null,
	resolutionSource?: string | null | undefined,
): number | null {
	return (
		parseWeatherLocalDayWindow(resolutionSource)?.dayEndUtcMs ?? gammaEndDateMs
	);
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
	readonly now?: () => number;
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
	const now = options.now ?? Date.now;

	function parseGammaMarketSeed(
		raw: unknown,
		fallbackEventSlug?: string,
		fallbackEndDate?: string | null,
		fallbackResolutionSource?: string | null,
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
		const parsedEndDateMs = endDateStr ? Date.parse(endDateStr) : Number.NaN;
		const resolutionSource =
			m.resolutionSource?.trim() ||
			m.events?.[0]?.resolutionSource?.trim() ||
			fallbackResolutionSource?.trim() ||
			null;
		const endDateMs = resolveEffectiveEndDateMs(
			Number.isFinite(parsedEndDateMs) ? parsedEndDateMs : null,
			resolutionSource,
		);
		const marketSlug = m.slug?.trim() || null;
		return {
			conditionId: m.conditionId,
			eventSlug,
			marketSlug,
			question,
			category: classifyCategory(eventSlug, question),
			isSports: isSportsMarket(eventSlug, marketSlug, question),
			outcomes,
			tokenIds,
			dailyRateUsd,
			maxSpreadCents,
			minSizeShares,
			feesEnabled: m.feesEnabled ?? null,
			closed: m.closed ?? null,
			endDateMs,
			resolutionSource,
			groupItemTitle: m.groupItemTitle?.trim() || null,
			gammaBestBid: toFiniteNumber(m.bestBid),
			gammaBestAsk: toFiniteNumber(m.bestAsk),
			volume24hUsd: toNonNegativeNumber(m.volume24hr),
			liquidityUsd:
				toNonNegativeNumber(m.liquidityNum) ?? toNonNegativeNumber(m.liquidity),
		};
	}

	return {
		async read(): Promise<RewardsUniverseReadResult> {
			const warnings: string[] = [];
			let succeededSources = 0;

			// Source 1: Active daily weather events (primary uncrowded MM-A supply).
			const weatherPromise = (async (): Promise<Map<string, RawRewardSeed>> => {
				const local = new Map<string, RawRewardSeed>();
				const raw = await fetchJsonWithTimeout(
					fetchFn,
					`${gammaBaseUrl}/events?active=true&closed=false&limit=100&order=volume24hr&ascending=false&tag_slug=weather`,
					timeoutMs,
				);
				if (!Array.isArray(raw)) throw new Error("gamma_weather_not_array");
				for (const item of raw) {
					const evParsed = GammaEventSchema.safeParse(item);
					if (!evParsed.success) continue;
					const ev = evParsed.data;
					for (const m of ev.markets ?? []) {
						const seed = parseGammaMarketSeed(
							m,
							ev.slug,
							ev.endDate ?? null,
							ev.resolutionSource ?? null,
						);
						if (seed) local.set(seed.conditionId, seed);
					}
				}
				return local;
			})();

			// Source 2: Top 200 active Gamma markets across two 100-row pages (Gamma caps limit=100).
			const gammaTopPromise = (async (): Promise<{
				seeds: Map<string, RawRewardSeed>;
				partialFailure: boolean;
			}> => {
				const local = new Map<string, RawRewardSeed>();
				const pageRes = await Promise.allSettled([
					fetchJsonWithTimeout(
						fetchFn,
						`${gammaBaseUrl}/markets?active=true&closed=false&limit=100&offset=0&order=volume24hr&ascending=false`,
						timeoutMs,
					),
					fetchJsonWithTimeout(
						fetchFn,
						`${gammaBaseUrl}/markets?active=true&closed=false&limit=100&offset=100&order=volume24hr&ascending=false`,
						timeoutMs,
					),
				]);
				let okPages = 0;
				for (const res of pageRes) {
					if (res.status !== "fulfilled" || !Array.isArray(res.value)) continue;
					okPages += 1;
					for (const item of res.value) {
						const seed = parseGammaMarketSeed(item);
						if (seed && !local.has(seed.conditionId)) {
							local.set(seed.conditionId, seed);
						}
					}
				}
				if (okPages === 0) throw new Error("gamma_markets_not_array");
				return { seeds: local, partialFailure: okPages < pageRes.length };
			})();

			// Source 3: CLOB /sampling-markets page 1 for lower-volume non-sports gems.
			const samplingPromise = (async (): Promise<
				Map<string, RawRewardSeed>
			> => {
				const local = new Map<string, RawRewardSeed>();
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
					local.set(sm.condition_id, {
						conditionId: sm.condition_id,
						eventSlug: slug,
						marketSlug: slug,
						question,
						category: classifyCategory(slug, question),
						isSports: isSportsMarket(slug, slug, question),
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
				return local;
			})();

			const settled = await Promise.allSettled([
				weatherPromise,
				gammaTopPromise,
				samplingPromise,
			]);
			const names = [
				"gamma_weather",
				"gamma_markets",
				"clob_sampling",
			] as const;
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

			// Deterministic priority merge: weather > gammaTop > sampling.
			const seeds = new Map<string, RawRewardSeed>();
			const samplingOnlyIds = new Set<string>();
			const weatherRes = settled[0];
			const gammaTopRes = settled[1];
			const samplingRes = settled[2];
			if (weatherRes?.status === "fulfilled") {
				for (const [cid, seed] of weatherRes.value) seeds.set(cid, seed);
			}
			if (gammaTopRes?.status === "fulfilled") {
				if (gammaTopRes.value.partialFailure) {
					warnings.push("gamma_markets_page_partial_failure");
				}
				for (const [cid, seed] of gammaTopRes.value.seeds) {
					if (!seeds.has(cid)) seeds.set(cid, seed);
				}
			}
			if (samplingRes?.status === "fulfilled") {
				for (const [cid, seed] of samplingRes.value) {
					if (!seeds.has(cid)) {
						seeds.set(cid, seed);
						samplingOnlyIds.add(cid);
					}
				}
			}

			// Pre-filter blown spreads, tails, and near-expiry pools (fail-open when
			// optional Gamma top-of-book is absent), then round-robin by eventSlug
			// with a bounded non-weather reserve.
			const nowMs = now();
			let toEnrich = selectSeedsToEnrich([...seeds.values()], {
				maxEnrich,
				nowMs,
				samplingOnlyIds,
			});

			// Hydrate parent eventSlug/volume/liquidity for sampling-only markets via Gamma condition_ids.
			const toHydrateIds = toEnrich
				.filter((s) => samplingOnlyIds.has(s.conditionId))
				.map((s) => s.conditionId);
			if (toHydrateIds.length > 0) {
				const chunks: string[][] = [];
				for (
					let i = 0;
					i < toHydrateIds.length;
					i += GAMMA_HYDRATE_CHUNK_SIZE
				) {
					chunks.push(toHydrateIds.slice(i, i + GAMMA_HYDRATE_CHUNK_SIZE));
				}
				const hydrated = new Map<
					string,
					{
						eventSlug: string | null;
						marketSlug: string | null;
						volume24hUsd: number | null;
						liquidityUsd: number | null;
						closed: boolean | null;
						acceptingOrders: boolean | null;
						resolutionSource: string | null;
						groupItemTitle: string | null;
					}
				>();
				let hydrateFailures = 0;
				const chunkResults = await mapWithConcurrency(
					chunks,
					Math.min(concurrency, chunks.length),
					async (chunk) => {
						const q = chunk
							.map((cid) => `condition_ids=${encodeURIComponent(cid)}`)
							.join("&");
						try {
							const raw = await fetchJsonWithTimeout(
								fetchFn,
								`${gammaBaseUrl}/markets?${q}&limit=50`,
								timeoutMs,
							);
							if (!Array.isArray(raw)) return false;
							for (const item of raw) {
								const parsed = GammaMarketSchema.safeParse(item);
								if (!parsed.success) continue;
								const m = parsed.data;
								hydrated.set(m.conditionId, {
									eventSlug: m.events?.[0]?.slug?.trim() || null,
									marketSlug: m.slug?.trim() || null,
									volume24hUsd: toNonNegativeNumber(m.volume24hr),
									liquidityUsd:
										toNonNegativeNumber(m.liquidityNum) ??
										toNonNegativeNumber(m.liquidity),
									closed: m.closed ?? null,
									acceptingOrders: m.acceptingOrders ?? null,
									resolutionSource:
										m.resolutionSource?.trim() ||
										m.events?.[0]?.resolutionSource?.trim() ||
										null,
									groupItemTitle: m.groupItemTitle?.trim() || null,
								});
							}
							return true;
						} catch {
							return false;
						}
					},
				);
				for (const ok of chunkResults) {
					if (!ok) hydrateFailures += 1;
				}
				if (hydrateFailures > 0) {
					warnings.push(
						`gamma_event_hydrate_partial_failures:${hydrateFailures}`,
					);
				}
				toEnrich = toEnrich
					.map((seed) => {
						const meta = hydrated.get(seed.conditionId);
						if (!meta) return seed;
						const nextEventSlug = meta.eventSlug ?? seed.eventSlug;
						const nextMarketSlug = seed.marketSlug ?? meta.marketSlug;
						const nextResolutionSource =
							seed.resolutionSource ?? meta.resolutionSource;
						return {
							...seed,
							eventSlug: nextEventSlug,
							marketSlug: nextMarketSlug,
							category: classifyCategory(nextEventSlug, seed.question),
							isSports: isSportsMarket(
								nextEventSlug,
								nextMarketSlug,
								seed.question,
							),
							closed: meta.closed ?? seed.closed,
							endDateMs: resolveEffectiveEndDateMs(
								seed.endDateMs,
								nextResolutionSource,
							),
							volume24hUsd: meta.volume24hUsd ?? seed.volume24hUsd,
							liquidityUsd: meta.liquidityUsd ?? seed.liquidityUsd,
							resolutionSource: nextResolutionSource,
							groupItemTitle: seed.groupItemTitle ?? meta.groupItemTitle,
						};
					})
					.filter((seed) => {
						const meta = hydrated.get(seed.conditionId);
						return (
							!seed.isSports &&
							seed.closed !== true &&
							meta?.acceptingOrders !== false
						);
					});
			}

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
						resolutionSource: seed.resolutionSource ?? null,
						groupItemTitle: seed.groupItemTitle ?? null,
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
