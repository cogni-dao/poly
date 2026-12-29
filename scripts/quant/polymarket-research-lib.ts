// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/polymarket-research-lib.ts
 * Purpose: Reusable read-only Polymarket HTTP cache, L2 book math, fee formula, ethics/category filters, causal Binance volatility helper, and event-clustered stats for quant research and shadow CLIs.
 * Scope: Offline and read-only public API scripts under scripts/quant/ only; never imported by production runtime.
 * Invariants: Makers pay $0 fee; taker fees follow r * (p * (1 - p))^e rounded to 5 dp; cached Binance 1h candles filter strictly closed bars (closeTime <= endMs); default cache writes only under .context/tmp/.
 * Side-effects: Creates cache/output parent directories on write and performs rate-limited GET requests to public APIs when called.
 * Links: https://poly.cognidao.org/work/items/spike.5045, https://poly.cognidao.org/work/items/spike.5046, https://poly.cognidao.org/work/items/spike.5047
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI research helper

import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export const DEFAULT_CACHE_ROOT = resolve(
	process.cwd(),
	".context/tmp/quant-research-cache",
);

export interface FeeDescriptor {
	r: number;
	e: number;
	to: boolean;
}

export interface RewardDescriptor {
	mi?: number;
	ma?: number;
	e?: number;
	moas?: number;
}

export interface ClobMarketInfo {
	c: string;
	v?: string;
	sd?: number;
	mos?: number;
	mts?: number;
	ao?: boolean;
	ibce?: boolean;
	fd?: FeeDescriptor | null;
	r?: RewardDescriptor | null;
	t?: Array<{ t: string; o: string }>;
	gst?: string;
	[k: string]: unknown;
}

export interface BookLevel {
	price: string;
	size: string;
}

export interface OrderBook {
	market: string;
	asset_id: string;
	timestamp: string;
	bids: BookLevel[];
	asks: BookLevel[];
	min_order_size?: string;
	tick_size?: string;
	neg_risk?: boolean;
}

export interface ParsedLevel {
	price: number;
	size: number;
}

export interface NormalizedBook {
	tokenId: string;
	conditionId: string;
	tsMs: number;
	bids: ParsedLevel[];
	asks: ParsedLevel[];
	bestBid: number | null;
	bestAsk: number | null;
	mid: number | null;
	spread: number | null;
	bidDepth25: number;
	askDepth25: number;
	bidDepth50: number;
	askDepth50: number;
	totalBidSharesTop5: number;
	totalAskSharesTop5: number;
}

export interface PriceHistoryPoint {
	timestamp: number;
	price: number;
	resolution_seconds?: number;
}

export interface MarketTradeV2 {
	proxy_wallet: string;
	side: "BUY" | "SELL";
	token_id: string;
	condition_id: string;
	size: number;
	price: number;
	timestamp: number;
	outcome?: string;
	outcome_index?: number;
	transaction_hash?: string;
}

export interface GammaTagLike {
	slug?: string;
	label?: string;
}

export interface GammaMarketLike {
	id?: string | number;
	conditionId?: string;
	slug?: string;
	question?: string;
	endDate?: string;
	closedTime?: string;
	active?: boolean;
	closed?: boolean;
	enableOrderBook?: boolean;
	volume?: string | number;
	volumeNum?: number;
	volume24hr?: number;
	outcomePrices?: string | string[];
	clobTokenIds?: string | string[];
}

export interface GammaEventLike {
	id?: string | number;
	slug?: string;
	title?: string;
	description?: string;
	endDate?: string;
	closedTime?: string;
	closed?: boolean;
	negRisk?: boolean;
	tags?: GammaTagLike[];
	markets?: GammaMarketLike[];
}

export interface CachedFetchOptions {
	namespace?: string;
	cacheDir?: string;
	ttlMs?: number;
	bypassCache?: boolean;
	timeoutMs?: number;
	maxRetries?: number;
	headers?: Record<string, string>;
}

export interface ClusterEventStats {
	nEvents: number;
	nTrades: number;
	meanEvRet: number;
	sdEvRet: number;
	tEv: number;
	totalPnl: number;
	exBest3: number;
	exBest5: number;
	n95: number | null;
}

interface RetryableError extends Error {
	retryable?: boolean;
	waitMs?: number;
	status?: number;
}

const ETHICS_BLOCK_RE =
	/\b(ceasefire|military strike|airstrike|invade|invasion|bomb\b|missile|nuclear weapon|war with|assassinat|coup\b|fda\b|approval.*drug|phase [23] trial|merger|acquire|acquisition|takeover|buyout|ceo (step|resign|fire|leave|out|named)|indict|indictment|arrested|criminal charge|guilty|scotus|supreme court (rule|ruling|decision|overturn)|bachelor|bachelorette|survivor\b|big brother|love island|american idol|masked singer|rupaul|reality tv|grammy winner pre|oscars? leaked|pre-taped|spoiler)\b/i;

const SPORTS_TAG_SET = new Set([
	"sports",
	"nba",
	"nfl",
	"nhl",
	"mlb",
	"ncaa",
	"cfb",
	"cbb",
	"soccer",
	"football",
	"epl",
	"ucl",
	"laliga",
	"serie-a",
	"bundesliga",
	"mls",
	"tennis",
	"atp",
	"wta",
	"itf",
	"mma",
	"ufc",
	"boxing",
	"golf",
	"pga",
	"cricket",
	"f1",
	"formula-1",
	"esports",
	"cs2",
	"csgo",
	"dota-2",
	"lol",
	"valorant",
	"league-of-legends",
	"basketball",
	"hockey",
	"baseball",
]);

export function isEthicsBlocked(text: string): boolean {
	return ETHICS_BLOCK_RE.test(text);
}

/** Exact Polymarket live taker fee in USDC, rounded to 5 dp. Makers pay $0. */
export function computeTakerFee(
	shares: number,
	price: number,
	fd?: FeeDescriptor | null,
): number {
	if (
		!Number.isFinite(shares) ||
		!Number.isFinite(price) ||
		!fd?.r ||
		!Number.isFinite(fd.r) ||
		fd.r <= 0
	) {
		return 0;
	}
	if (price <= 0 || price >= 1 || shares <= 0) return 0;
	const exp = fd.e ?? 1;
	if (!Number.isFinite(exp)) return 0;
	const raw = shares * fd.r * (price * (1 - price)) ** exp;
	return Math.round(raw * 100_000) / 100_000;
}

export function computeTakerFeePerShare(
	price: number,
	fd?: FeeDescriptor | null,
): number {
	return computeTakerFee(1, price, fd);
}

export function logNon404(label: string, err: unknown): void {
	const status = (err as RetryableError | undefined)?.status;
	if (status === 404) return;
	const msg = err instanceof Error ? err.message : String(err);
	console.error(`[quant-research] ${label}: ${msg}`);
}

export class HostLimiter {
	private active = 0;
	private lastStart = 0;
	private queue: Array<() => void> = [];

	constructor(
		private readonly maxConcurrent = 2,
		private readonly minSpacingMs = 160,
	) {}

	async run<T>(fn: () => Promise<T>): Promise<T> {
		await this.acquire();
		try {
			const now = Date.now();
			const scheduled = Math.max(now, this.lastStart + this.minSpacingMs);
			this.lastStart = scheduled;
			const wait = scheduled - now;
			if (wait > 0) await sleep(wait);
			return await fn();
		} finally {
			this.release();
		}
	}

	private acquire(): Promise<void> {
		if (this.active < this.maxConcurrent) {
			this.active += 1;
			return Promise.resolve();
		}
		return new Promise((resolveFn) => this.queue.push(resolveFn));
	}

	private release(): void {
		const next = this.queue.shift();
		if (next) {
			next();
		} else {
			this.active -= 1;
		}
	}
}

const hostLimiters = new Map<string, HostLimiter>();

function getLimiter(urlStr: string): HostLimiter {
	const host = new URL(urlStr).host;
	let lim = hostLimiters.get(host);
	if (!lim) {
		const spacing = host.includes("data-api.polymarket.com")
			? 200
			: host.includes("clob.polymarket.com")
				? 140
				: host.includes("gamma-api.polymarket.com")
					? 150
					: host.includes("binance.vision") || host.includes("binance.com")
						? 150
						: host.includes("deribit.com")
							? 120
							: 200;
		lim = new HostLimiter(2, spacing);
		hostLimiters.set(host, lim);
	}
	return lim;
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolveFn) => setTimeout(resolveFn, ms));
}

function cachePath(cacheDir: string, namespace: string, key: string): string {
	const hash = createHash("sha256").update(key).digest("hex").slice(0, 24);
	const safe = key.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 60);
	return join(cacheDir, namespace, `${safe}_${hash}.json`);
}

export async function cachedFetchJson<T = unknown>(
	url: string,
	opts?: CachedFetchOptions,
): Promise<T> {
	const ns = opts?.namespace ?? "http";
	const cacheDir = opts?.cacheDir ?? DEFAULT_CACHE_ROOT;
	const file = cachePath(cacheDir, ns, url);

	if (!opts?.bypassCache && existsSync(file)) {
		try {
			const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
			if (
				raw &&
				typeof raw === "object" &&
				"data" in raw &&
				"fetchedAt" in raw &&
				typeof (raw as { fetchedAt: unknown }).fetchedAt === "number"
			) {
				const wrapped = raw as {
					fetchedAt: number;
					url?: string;
					data: T;
				};
				if (!opts?.ttlMs || Date.now() - wrapped.fetchedAt < opts.ttlMs) {
					return wrapped.data;
				}
			}
		} catch {
			// Re-fetch corrupt cache entries.
		}
	}

	const limiter = getLimiter(url);
	const maxRetries = Math.max(0, Math.floor(opts?.maxRetries ?? 4));
	const timeoutMs = opts?.timeoutMs ?? 12_000;

	let lastErr: unknown;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		try {
			const data = await limiter.run(async () => {
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), timeoutMs);
				try {
					const res = await fetch(url, {
						signal: controller.signal,
						headers: {
							Accept: "application/json",
							"User-Agent": "poly-quant-research/1.0",
							...(opts?.headers ?? {}),
						},
					});
					if (res.status === 429 || res.status >= 500) {
						await res.body?.cancel().catch(() => {});
						const ra = res.headers.get("retry-after");
						const raMs = ra ? Math.max(0, Number(ra) * 1000) : 0;
						const waitMs = ra
							? Math.min(30_000, raMs || 2000)
							: Math.min(20_000, 1200 * 2 ** attempt);
						const err: RetryableError = new Error(`HTTP ${res.status} ${url}`);
						err.retryable = true;
						err.waitMs = waitMs;
						err.status = res.status;
						throw err;
					}
					if (!res.ok) {
						const body = await res.text().catch(() => "");
						const err: RetryableError = new Error(
							`HTTP ${res.status} ${url}: ${body.slice(0, 200)}`,
						);
						err.retryable = false;
						err.status = res.status;
						throw err;
					}
					return (await res.json()) as T;
				} finally {
					clearTimeout(timer);
				}
			});

			if (!opts?.bypassCache) {
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(
					file,
					JSON.stringify({ fetchedAt: Date.now(), url, data }),
				);
			}
			return data;
		} catch (err) {
			lastErr = err;
			const retryErr = err as RetryableError;
			if (retryErr?.retryable === false || attempt === maxRetries) break;
			const waitMs = retryErr?.waitMs ?? Math.min(15_000, 1000 * 2 ** attempt);
			await sleep(waitMs);
		}
	}
	throw lastErr;
}

export function normalizeBook(book: OrderBook): NormalizedBook {
	const bids = (book.bids ?? [])
		.map((l) => ({ price: Number(l.price), size: Number(l.size) }))
		.filter(
			(l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > 0,
		)
		.sort((a, b) => b.price - a.price);
	const asks = (book.asks ?? [])
		.map((l) => ({ price: Number(l.price), size: Number(l.size) }))
		.filter(
			(l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > 0,
		)
		.sort((a, b) => a.price - b.price);

	const bestBid = bids[0]?.price ?? null;
	const bestAsk = asks[0]?.price ?? null;
	const mid =
		bestBid !== null && bestAsk !== null
			? (bestBid + bestAsk) / 2
			: (bestBid ?? bestAsk);
	const spread =
		bestBid !== null && bestAsk !== null ? bestAsk - bestBid : null;

	const execPrice = (
		levels: ParsedLevel[],
		minShares: number,
	): number | null => {
		let cum = 0;
		for (const level of levels) {
			cum += level.size;
			if (cum >= minShares) return level.price;
		}
		return null;
	};

	return {
		tokenId: book.asset_id,
		conditionId: book.market,
		tsMs: Number(book.timestamp) || Date.now(),
		bids,
		asks,
		bestBid,
		bestAsk,
		mid,
		spread,
		bidDepth25: execPrice(bids, 25) ?? Number.NaN,
		askDepth25: execPrice(asks, 25) ?? Number.NaN,
		bidDepth50: execPrice(bids, 50) ?? Number.NaN,
		askDepth50: execPrice(asks, 50) ?? Number.NaN,
		totalBidSharesTop5: bids.slice(0, 5).reduce((s, l) => s + l.size, 0),
		totalAskSharesTop5: asks.slice(0, 5).reduce((s, l) => s + l.size, 0),
	};
}

/** VWAP fill price to execute `targetShares` against book levels; null if insufficient depth. */
export function walkBookVwap(
	levels: ParsedLevel[],
	targetShares: number,
): number | null {
	if (targetShares <= 0) return null;
	let rem = targetShares;
	let cost = 0;
	for (const level of levels) {
		const take = Math.min(rem, level.size);
		cost += take * level.price;
		rem -= take;
		if (rem <= 1e-9) return cost / targetShares;
	}
	return null;
}

export async function getClobMarket(
	conditionId: string,
	ttlMs = 3_600_000,
	cacheDir = DEFAULT_CACHE_ROOT,
): Promise<ClobMarketInfo | null> {
	try {
		return await cachedFetchJson<ClobMarketInfo>(
			`https://clob.polymarket.com/clob-markets/${conditionId}`,
			{ namespace: "clob-markets", ttlMs, maxRetries: 2, cacheDir },
		);
	} catch (err) {
		logNon404(`getClobMarket(${conditionId})`, err);
		return null;
	}
}

export async function getBook(
	tokenId: string,
	ttlMs = 120_000,
	bypassCache = false,
	cacheDir = DEFAULT_CACHE_ROOT,
): Promise<NormalizedBook | null> {
	try {
		const raw = await cachedFetchJson<OrderBook>(
			`https://clob.polymarket.com/book?token_id=${tokenId}`,
			{ namespace: "books", ttlMs, bypassCache, maxRetries: 2, cacheDir },
		);
		return normalizeBook(raw);
	} catch (err) {
		logNon404(`getBook(${tokenId})`, err);
		return null;
	}
}

/** Fetch Data API v2 prices-history in <=14d chunks to stay safely below the 15d API cap. */
export async function getPriceHistory(
	tokenId: string,
	startSec: number,
	endSec: number,
	bucketSeconds?: number,
	ttlMs = 0,
	cacheDir = DEFAULT_CACHE_ROOT,
): Promise<PriceHistoryPoint[]> {
	if (
		!Number.isFinite(startSec) ||
		!Number.isFinite(endSec) ||
		startSec >= endSec
	) {
		return [];
	}
	const maxSpan = 14 * 86_400;
	const out: PriceHistoryPoint[] = [];
	let s = Math.floor(startSec);
	const e = Math.floor(endSec);
	while (s < e) {
		const segEnd = Math.min(e, s + maxSpan);
		const params = new URLSearchParams({
			token_id: tokenId,
			start: String(s),
			end: String(segEnd),
		});
		if (bucketSeconds) params.set("bucket_seconds", String(bucketSeconds));
		const url = `https://data-api.polymarket.com/v2/prices-history?${params.toString()}`;
		try {
			const res = await cachedFetchJson<{ data?: PriceHistoryPoint[] }>(url, {
				namespace: "prices-history",
				ttlMs,
				maxRetries: 3,
				cacheDir,
			});
			if (Array.isArray(res?.data)) out.push(...res.data);
		} catch (err) {
			logNon404(`getPriceHistory(${tokenId}, ${s}..${segEnd})`, err);
		}
		s = segEnd;
	}
	const dedup = new Map<number, PriceHistoryPoint>();
	for (const pt of out) {
		if (Number.isFinite(pt.timestamp) && Number.isFinite(pt.price)) {
			dedup.set(pt.timestamp, pt);
		}
	}
	return [...dedup.values()].sort((a, b) => a.timestamp - b.timestamp);
}

export async function getMarketTradesV2(
	conditionId: string,
	limit = 500,
	takerOnly = false,
	ttlMs = 600_000,
	cacheDir = DEFAULT_CACHE_ROOT,
): Promise<MarketTradeV2[]> {
	const url = `https://data-api.polymarket.com/v2/trades?condition=${conditionId}&taker_only=${takerOnly}&limit=${Math.min(1000, limit)}`;
	try {
		const res = await cachedFetchJson<{ data?: MarketTradeV2[] }>(url, {
			namespace: "market-trades",
			ttlMs,
			maxRetries: 3,
			cacheDir,
		});
		return Array.isArray(res?.data) ? res.data : [];
	} catch (err) {
		logNon404(`getMarketTradesV2(${conditionId})`, err);
		return [];
	}
}

export async function getActiveEvents(
	maxEvents = 400,
	ttlMs = 600_000,
	cacheDir = DEFAULT_CACHE_ROOT,
): Promise<GammaEventLike[]> {
	const out: GammaEventLike[] = [];
	let offset = 0;
	const pageSize = 100;
	while (out.length < maxEvents) {
		const url = `https://gamma-api.polymarket.com/events?active=true&closed=false&limit=${pageSize}&offset=${offset}&order=volume&ascending=false`;
		const batch = await cachedFetchJson<GammaEventLike[]>(url, {
			namespace: "gamma-events",
			ttlMs,
			maxRetries: 3,
			cacheDir,
		});
		if (!Array.isArray(batch) || batch.length === 0) break;
		out.push(...batch);
		if (batch.length < pageSize) break;
		offset += pageSize;
	}
	return out;
}

const BINANCE_MARKET_DATA_BASE = "https://data-api.binance.vision";

/** Causal Binance spot & trailing 7d hourly realized volatility using strictly closed bars (closeTime <= endMs). */
export async function getBinanceSpotAndVol7d(
	symbol: "BTCUSDT" | "ETHUSDT",
	endMs: number,
	opts?: {
		cacheDir?: string;
		ttlMs?: number;
		bypassCache?: boolean;
		liveTicker?: boolean;
	},
): Promise<{ spot: number; annVol7d: number } | null> {
	const startMs = endMs - 7 * 86_400_000;
	const klineUrl = `${BINANCE_MARKET_DATA_BASE}/api/v3/klines?symbol=${symbol}&interval=1h&startTime=${startMs}&endTime=${endMs}&limit=200`;
	const cacheDir = opts?.cacheDir ?? DEFAULT_CACHE_ROOT;
	try {
		const ks = await cachedFetchJson<unknown[]>(klineUrl, {
			namespace: opts?.bypassCache ? "shadow-binance" : "binance-1h",
			ttlMs: opts?.ttlMs ?? 86_400_000,
			bypassCache: opts?.bypassCache,
			cacheDir,
			maxRetries: 3,
		});
		const closed = (Array.isArray(ks) ? ks : []).filter(
			(k): k is (string | number)[] => {
				if (!Array.isArray(k) || k.length < 7) return false;
				const closeMs = Number(k[6]);
				return Number.isFinite(closeMs) && closeMs > 0 && closeMs <= endMs;
			},
		);
		if (closed.length < 40) return null;
		const closes = closed.map((k) => Number(k[4]));
		const rets: number[] = [];
		for (let i = 1; i < closes.length; i++) {
			const prev = closes[i - 1];
			const curr = closes[i];
			if (
				prev !== undefined &&
				curr !== undefined &&
				Number.isFinite(prev) &&
				Number.isFinite(curr) &&
				prev > 0 &&
				curr > 0
			) {
				rets.push(Math.log(curr / prev));
			}
		}
		if (rets.length < 30) return null;
		let spot = closes.at(-1) ?? Number.NaN;
		if (opts?.liveTicker) {
			const ticker = await cachedFetchJson<{ price?: string }>(
				`${BINANCE_MARKET_DATA_BASE}/api/v3/ticker/price?symbol=${symbol}`,
				{
					namespace: "shadow-binance",
					bypassCache: true,
					ttlMs: 1,
					cacheDir,
					maxRetries: 2,
				},
			);
			const livePx = Number(ticker?.price);
			if (Number.isFinite(livePx) && livePx > 0) spot = livePx;
		}
		if (!Number.isFinite(spot) || spot <= 0) return null;
		return { spot, annVol7d: stddev(rets) * Math.sqrt(8760) };
	} catch (err) {
		logNon404(`getBinanceSpotAndVol7d(${symbol})`, err);
		return null;
	}
}

export function parseStrikeFromQuestion(q: string): number | null {
	const m =
		q.match(/\$([\d,]+(?:\.\d+)?)\s*(k|K)?/) ??
		q.match(/above\s+([\d,]+(?:\.\d+)?)/i);
	if (!m?.[1]) return null;
	let k = Number(m[1].replace(/,/g, ""));
	if (m[2]) k *= 1000;
	return Number.isFinite(k) && k > 0 ? k : null;
}

export function parseJsonArray<T = string>(v: unknown): T[] {
	if (Array.isArray(v)) return v as T[];
	if (typeof v === "string") {
		try {
			const parsed: unknown = JSON.parse(v);
			return Array.isArray(parsed) ? (parsed as T[]) : [];
		} catch {
			return [];
		}
	}
	return [];
}

/** Check whether an event is sports or esports so non-sports scans exclude them cleanly. */
export function isSportsEvent(ev: GammaEventLike): boolean {
	const slug = String(ev?.slug ?? "").toLowerCase();
	const title = String(ev?.title ?? "").toLowerCase();
	const tags = (ev?.tags ?? []).map((t) =>
		String(t?.slug ?? t?.label ?? "").toLowerCase(),
	);
	if (tags.some((t) => SPORTS_TAG_SET.has(t))) return true;
	if (
		/^(nba|nfl|nhl|mlb|cfb|cbb|epl|ucl|atp|wta|itf|cs2|dota|lol|val|ufc|mma|f1|efl|lal|ser|bun)-/.test(
			slug,
		)
	) {
		return true;
	}
	if (
		/\bvs\.?\s/i.test(title) &&
		/\b(spread|o\/u|moneyline|points|rebounds|assists|goals|set \d|map \d)\b/i.test(
			title,
		)
	) {
		return true;
	}
	if (
		/\b(super bowl|stanley cup|world series|nba finals|premier league|champions league|la liga|serie a|bundesliga)\b/i.test(
			title,
		)
	) {
		return true;
	}
	return false;
}

export function classifyNonSportsCategory(ev: GammaEventLike): string {
	const tags = (ev?.tags ?? []).map((t) =>
		String(t?.slug ?? t?.label ?? "").toLowerCase(),
	);
	const text =
		`${ev?.slug ?? ""} ${ev?.title ?? ""} ${tags.join(" ")}`.toLowerCase();
	if (
		/weather|temperature|highest temp|lowest temp|rain|snow|hurricane|celsius|fahrenheit/.test(
			text,
		)
	) {
		return "weather";
	}
	if (
		/tweet|post count|elon musk.*post|mentions|truth social|words.*say/.test(
			text,
		)
	) {
		return "mentions";
	}
	if (
		/bitcoin|btc|ethereum|eth|solana|sol|xrp|crypto|dogecoin|doge|hyperliquid|airdrop|token/.test(
			text,
		)
	) {
		return "crypto";
	}
	if (
		/fed |fomc|interest rate|cpi|inflation|gdp|unemployment|payroll|recession|tariff|treasury|yield|economy|macro|oil|gold|sp500|s&p|nasdaq|ipo|earnings/.test(
			text,
		)
	) {
		return "econ_finance";
	}
	if (
		/election|president|senate|house|governor|mayor|trump|biden|democrat|republican|congress|parliament|poll|approval|cabinet|minister|politics/.test(
			text,
		)
	) {
		return "politics";
	}
	if (
		/openai|anthropic|gemini|gpt|claude|ai |nvidia|apple|google|microsoft|meta|tesla|spacex|launch|model|tech|chip|semiconductor/.test(
			text,
		)
	) {
		return "tech";
	}
	if (
		/movie|box office|album|song|spotify|netflix|oscar|grammy|emmy|youtube|tiktok|streamer|celebrity|pop culture|culture|mrbeast/.test(
			text,
		)
	) {
		return "culture";
	}
	return "other";
}

export function logit(p: number): number {
	const clipped = Math.min(0.999, Math.max(0.001, p));
	return Math.log(clipped / (1 - clipped));
}

export function sigmoid(x: number): number {
	return 1 / (1 + Math.exp(-x));
}

export function mean(xs: number[]): number {
	if (xs.length === 0) return 0;
	return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function stddev(xs: number[]): number {
	if (xs.length < 2) return 0;
	const m = mean(xs);
	const v = xs.reduce((s, x) => s + (x - m) * (x - m), 0) / (xs.length - 1);
	return Math.sqrt(v);
}

export function median(xs: number[]): number {
	if (xs.length === 0) return 0;
	const s = [...xs].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 === 1
		? (s[mid] ?? 0)
		: ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

export function quantile(xs: number[], q: number): number {
	if (xs.length === 0) return 0;
	const s = [...xs].sort((a, b) => a - b);
	const idx = Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)));
	return s[idx] ?? 0;
}

export function tStat(xs: number[]): number {
	if (xs.length < 2) return 0;
	const sd = stddev(xs);
	if (sd === 0) return 0;
	return mean(xs) / (sd / Math.sqrt(xs.length));
}

export function n95Required(sigma: number, r: number): number | null {
	if (r <= 0 || sigma <= 0 || !Number.isFinite(sigma) || !Number.isFinite(r)) {
		return null;
	}
	return Math.ceil(((1.645 * sigma) / r) ** 2);
}

export function brierScore(preds: number[], outs: number[]): number {
	if (preds.length !== outs.length) {
		throw new Error(
			`Length mismatch: preds(${preds.length}) !== outs(${outs.length})`,
		);
	}
	if (preds.length === 0) return 0;
	let s = 0;
	for (let i = 0; i < preds.length; i++) {
		const d = (preds[i] ?? 0) - (outs[i] ?? 0);
		s += d * d;
	}
	return s / preds.length;
}

export function logLoss(preds: number[], outs: number[]): number {
	if (preds.length !== outs.length) {
		throw new Error(
			`Length mismatch: preds(${preds.length}) !== outs(${outs.length})`,
		);
	}
	if (preds.length === 0) return 0;
	let s = 0;
	for (let i = 0; i < preds.length; i++) {
		const p = Math.min(1 - 1e-6, Math.max(1e-6, preds[i] ?? 0));
		const y = outs[i] ?? 0;
		s -= y * Math.log(p) + (1 - y) * Math.log(1 - p);
	}
	return s / preds.length;
}

/** Cluster returns by eventId into event-mean returns, then compute t-stat and ex-best-3/5. */
export function clusterEventStats(
	rows: Array<{ eventId: string; ret: number; pnlUsd: number }>,
): ClusterEventStats {
	const byEv = new Map<string, { rets: number[]; pnl: number }>();
	for (const r of rows) {
		const g = byEv.get(r.eventId) ?? { rets: [], pnl: 0 };
		g.rets.push(r.ret);
		g.pnl += r.pnlUsd;
		byEv.set(r.eventId, g);
	}
	const evRets = [...byEv.values()].map((g) => mean(g.rets));
	const evPnls = [...byEv.values()].map((g) => g.pnl).sort((a, b) => b - a);
	const totalPnl = evPnls.reduce((a, b) => a + b, 0);
	const exBest3 = evPnls.slice(3).reduce((a, b) => a + b, 0);
	const exBest5 = evPnls.slice(5).reduce((a, b) => a + b, 0);
	const sdEvRet = stddev(evRets);
	const meanEvRet = mean(evRets);
	return {
		nEvents: byEv.size,
		nTrades: rows.length,
		meanEvRet,
		sdEvRet,
		tEv: tStat(evRets),
		totalPnl,
		exBest3,
		exBest5,
		n95: n95Required(sdEvRet, meanEvRet),
	};
}

/** Normal CDF approximation (Abramowitz & Stegun 7.1.26, error < 1.5e-7). */
export function normCdf(x: number): number {
	const sign = x < 0 ? -1 : 1;
	const z = Math.abs(x) / Math.SQRT2;
	const t = 1 / (1 + 0.3275911 * z);
	const y =
		1 -
		((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) *
			t +
			0.254829592) *
			t *
			Math.exp(-z * z);
	return 0.5 * (1 + sign * y);
}

/** Standard normal PDF. */
export function normPdf(x: number): number {
	return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

export function saveJson(filePath: string, data: unknown): void {
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, JSON.stringify(data, null, 2));
}

export function appendJsonl(filePath: string, row: unknown): void {
	mkdirSync(dirname(filePath), { recursive: true });
	appendFileSync(filePath, `${JSON.stringify(row)}\n`);
}

export function parseCliFlag(args: string[], flag: string): string | undefined {
	const idx = args.indexOf(flag);
	if (idx < 0 || idx + 1 >= args.length) return undefined;
	return args[idx + 1];
}
