// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/lib/polymarket-data`
 * Purpose: Canonical read-only Polymarket HTTP cache, L2 book math, live `fd` fee
 *   formula, Trap #2 paginated trades, Trap #7 tick-size snapping, Trap #12
 *   `/v2/user-pnl` reconciler, ethics/category filters, and causal Binance vol helper.
 * Scope: Offline and read-only public API scripts/inline probes under `scripts/quant/`
 *   only; never imported by production runtime. Relative imports only.
 * Invariants:
 *   - Makers pay `$0` fee; takers pay `r * (p * (1 - p))^e` rounded to 5 dp.
 *   - Paginated `/v2/trades` flags `truncated: true` on `next_cursor` cap or fetch failure (Trap #2).
 *   - Cached Binance 1h candles filter strictly closed bars (`closeTime <= endMs`).
 *   - Default cache writes only under `.context/tmp/`.
 * Links: https://poly.cognidao.org/knowledge/polymarket-measurement-traps,
 *   https://poly.cognidao.org/knowledge/hosted-research-runner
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
import { stddev } from "./stats";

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

export interface PaginatedTradesResult {
	readonly trades: MarketTradeV2[];
	readonly pages: number;
	readonly truncated: boolean;
}

export interface UserPnlPoint {
	timestamp: number;
	position_pnl?: number | string;
	realized_pnl?: number | string;
	unrealized_pnl?: number | string;
	wallet_income?: number | string;
	maker_rebate?: number | string;
	taker_rebate?: number | string;
	reward_income?: number | string;
	fees_refunded?: number | string;
}

export interface UserPnlSummary {
	days: number;
	firstDate: string | null;
	lastDate: string | null;
	finalPositionPnlUsd: number;
	finalRealizedPnlUsd: number;
	finalUnrealizedPnlUsd: number;
	finalWalletIncomeUsd: number;
	finalMakerRebateUsd: number;
	finalTakerRebateUsd: number;
	finalRewardIncomeUsd: number;
	finalFeesRefundedUsd: number;
	identityResidualUsd: number;
	maxDrawdownUsd: number;
	h1PnlUsd: number;
	h2PnlUsd: number;
}

export type TickMode = "market" | "fine_001" | "coarse_010";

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

const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};
const r2 = (v: number): number => Math.round(v * 100) / 100;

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
	if (!Number.isFinite(exp) || exp < 0) return 0;
	const raw = shares * fd.r * (price * (1 - price)) ** exp;
	return Math.round(raw * 100_000) / 100_000;
}

export function computeTakerFeePerShare(
	price: number,
	fd?: FeeDescriptor | null,
): number {
	return computeTakerFee(1, price, fd);
}

/** Trap #7: Polymarket uses `0.001` tick at extremes (`>=0.95` or `<=0.05`) and `0.01` inside. */
export function tickSizeForPrice(price: number): number {
	return price >= 0.95 || price <= 0.05 ? 0.001 : 0.01;
}

export function floorToTick(price: number, tickSize: number): number {
	if (!Number.isFinite(price) || !Number.isFinite(tickSize) || tickSize <= 0) {
		return Number.NaN;
	}
	const clamped = Math.max(0, price);
	return (
		Math.round(Math.floor((clamped + 1e-12) / tickSize) * tickSize * 1e4) / 1e4
	);
}

export function resolveTickSize(
	mid: number,
	marketTick: number | null,
	tickMode: TickMode,
): number {
	if (tickMode === "fine_001") return 0.001;
	if (tickMode === "coarse_010") return 0.01;
	if (marketTick !== null && Number.isFinite(marketTick) && marketTick > 0) {
		return marketTick;
	}
	return tickSizeForPrice(mid);
}

/** Trap #2: Deduplicate paginated `/v2/trades` pages while preserving duplicate fill prints within a page. */
export function dedupeTradePages(
	pages: readonly (readonly MarketTradeV2[])[],
): MarketTradeV2[] {
	const out: MarketTradeV2[] = [];
	const seen = new Map<string, number>();
	for (const page of pages) {
		const pageCounts = new Map<string, number>();
		for (const row of page) {
			const baseKey = [
				row.condition_id ?? "",
				row.token_id ?? "",
				row.outcome_index ?? "",
				row.transaction_hash ?? "",
				row.timestamp,
				row.side,
				row.price,
				row.size,
				row.proxy_wallet ?? "",
			].join("|");
			const occ = (pageCounts.get(baseKey) ?? 0) + 1;
			pageCounts.set(baseKey, occ);
			const prevMax = seen.get(baseKey) ?? 0;
			if (occ > prevMax) {
				seen.set(baseKey, occ);
				out.push(row);
			}
		}
	}
	return out.sort((a, b) => a.timestamp - b.timestamp);
}

/** Trap #12: Summarize `/v2/user-pnl` series and verify `position_pnl == realized + unrealized`. */
export function computeUserPnlSummary(
	points: readonly UserPnlPoint[],
): UserPnlSummary {
	const sorted = [...points]
		.filter((p) => Number.isFinite(p.timestamp))
		.sort((a, b) => a.timestamp - b.timestamp);
	if (sorted.length === 0) {
		return {
			days: 0,
			firstDate: null,
			lastDate: null,
			finalPositionPnlUsd: 0,
			finalRealizedPnlUsd: 0,
			finalUnrealizedPnlUsd: 0,
			finalWalletIncomeUsd: 0,
			finalMakerRebateUsd: 0,
			finalTakerRebateUsd: 0,
			finalRewardIncomeUsd: 0,
			finalFeesRefundedUsd: 0,
			identityResidualUsd: 0,
			maxDrawdownUsd: 0,
			h1PnlUsd: 0,
			h2PnlUsd: 0,
		};
	}
	const first = sorted[0] as UserPnlPoint;
	const last = sorted.at(-1) as UserPnlPoint;
	const mid = sorted[Math.floor(sorted.length / 2)] as UserPnlPoint;
	let peak = num(first.position_pnl);
	let maxDd = 0;
	for (const p of sorted) {
		const v = num(p.position_pnl);
		if (v > peak) peak = v;
		if (peak - v > maxDd) maxDd = peak - v;
	}
	const posPnl = num(last.position_pnl);
	const realPnl = num(last.realized_pnl);
	const unrealPnl = num(last.unrealized_pnl);
	return {
		days: r2(Math.max(1, (last.timestamp - first.timestamp) / 86_400)),
		firstDate: new Date(first.timestamp * 1000).toISOString().slice(0, 10),
		lastDate: new Date(last.timestamp * 1000).toISOString().slice(0, 10),
		finalPositionPnlUsd: r2(posPnl),
		finalRealizedPnlUsd: r2(realPnl),
		finalUnrealizedPnlUsd: r2(unrealPnl),
		finalWalletIncomeUsd: r2(num(last.wallet_income)),
		finalMakerRebateUsd: r2(num(last.maker_rebate)),
		finalTakerRebateUsd: r2(num(last.taker_rebate)),
		finalRewardIncomeUsd: r2(num(last.reward_income)),
		finalFeesRefundedUsd: r2(num(last.fees_refunded)),
		identityResidualUsd: r2(posPnl - (realPnl + unrealPnl)),
		maxDrawdownUsd: r2(maxDd),
		h1PnlUsd: r2(num(mid.position_pnl) - num(first.position_pnl)),
		h2PnlUsd: r2(posPnl - num(mid.position_pnl)),
	};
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
	for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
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
	levels: readonly ParsedLevel[],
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

/** Trap #2: Cursor-paginated `/v2/trades` fetcher that explicitly surfaces truncation. */
export async function fetchPaginatedMarketTradesV2(
	conditionId: string,
	opts?: {
		takerOnly?: boolean;
		pageSize?: number;
		maxPages?: number;
		ttlMs?: number;
		cacheDir?: string;
	},
): Promise<PaginatedTradesResult> {
	const takerOnly = opts?.takerOnly ?? true;
	const pageSize = Math.min(1000, Math.max(1, opts?.pageSize ?? 500));
	const maxPages = Math.max(1, opts?.maxPages ?? 20);
	const cacheDir = opts?.cacheDir ?? DEFAULT_CACHE_ROOT;
	const pages: MarketTradeV2[][] = [];
	const seenCursors = new Set<string>();
	let cursor: string | null = null;
	let truncated = false;
	for (let p = 0; p < maxPages; p += 1) {
		const params = new URLSearchParams({
			condition: conditionId,
			taker_only: String(takerOnly),
			limit: String(pageSize),
		});
		if (cursor) params.set("cursor", cursor);
		const url = `https://data-api.polymarket.com/v2/trades?${params.toString()}`;
		try {
			const res = await cachedFetchJson<{
				data?: MarketTradeV2[];
				pagination?: { next_cursor?: string | null };
			}>(url, {
				namespace: "market-trades-paged",
				ttlMs: opts?.ttlMs ?? 600_000,
				maxRetries: 3,
				cacheDir,
			});
			const rows = Array.isArray(res?.data) ? res.data : [];
			pages.push(rows);
			const nextCursor = res?.pagination?.next_cursor ?? null;
			if (!nextCursor || rows.length === 0) {
				cursor = null;
				break;
			}
			if (seenCursors.has(nextCursor)) {
				truncated = true;
				break;
			}
			seenCursors.add(nextCursor);
			cursor = nextCursor;
			if (p === maxPages - 1) truncated = true;
		} catch (err) {
			logNon404(`fetchPaginatedMarketTradesV2(${conditionId}, page=${p})`, err);
			truncated = true;
			break;
		}
	}
	return {
		trades: dedupeTradePages(pages),
		pages: pages.length,
		truncated,
	};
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

/** Causal Binance spot & trailing 7d hourly realized volatility using strictly closed bars (`closeTime <= endMs`). */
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
		for (let i = 1; i < closes.length; i += 1) {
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
		q.match(/above\s+([\d,]+(?:\.\d+)?)\s*(k|K)?/i);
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
