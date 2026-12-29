// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/negrisk-ecosystem-audit.ts
 * Purpose: Full-book Data API v2 audit for non-RN1 NegRisk / cross-event specialists (`balthazar`, `0x66E7ce01`, `0x831449c4`), cross-event Binary<->NegRisk attribution, per-condition execution geometry, and independent peer discovery.
 * Scope: Standalone read-only research CLI under scripts/quant/; never imported by production runtime and never places orders.
 * Invariants:
 *   - Dedupes `/v2/positions` across `OPEN`, `REDEEMABLE`, and `CLOSED` by `token_id` (priority `REDEEMABLE` > `OPEN` > `CLOSED`, never double-counting overlapping `OPEN`+`REDEEMABLE` or `OPEN`+`CLOSED` rows and never double-counting `entry_fees_usdc`).
 *   - Uses `taker_only=false` vs `taker_only=true` on `/v2/trades?user=&condition=` to compute true maker share, bypassing global 4,000-row `/v2/activity` caps.
 *   - Reports max drawdown on all three curve definitions (`position_pnl`, `economic_pnl`, `trade_pnl`) plus normalized-to-peak-and-range definitions to reconcile DD discrepancies.
 *   - Default disk cache and report outputs stay under `.context/tmp/`.
 * Side-effects: Polite rate-limited GET requests to public Polymarket Data/Gamma APIs; cache/JSON writes under `.context/tmp/`.
 * Links: https://poly.cognidao.org/work/items/spike.5044, https://poly.cognidao.org/knowledge/trader-balthazar, https://poly.cognidao.org/knowledge/trader-0x66e7ce01, https://poly.cognidao.org/knowledge/trader-0x831449c4
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI research audit script

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_AUDIT_CACHE_DIR = resolve(
	process.cwd(),
	".context/tmp/negrisk-audit-cache",
);
export const DEFAULT_AUDIT_OUTPUT = resolve(
	process.cwd(),
	".context/tmp/negrisk-audit-report.json",
);

export const TARGET_WALLETS = [
	{
		name: "balthazar",
		address: "0x5a218c7ad04135830a45c41aaed7294df7809318",
	},
	{
		name: "0x66E7ce01",
		address: "0x66e7ce01c6831b8a2503d09edd6167152ee68bcd",
	},
	{
		name: "0x831449c4",
		address: "0x831449c4b94607dd3367023c61525aea99a90b88",
	},
] as const;

const ETHICS_BLOCK_RE =
	/\b(ceasefire|military strike|airstrike|invade|invasion|bomb\b|missile|nuclear weapon|war with|assassinat|coup\b|fda\b|approval.*drug|phase [23] trial|merger|acquire|acquisition|takeover|buyout|ceo (step|resign|fire|leave|out|named)|indict|indictment|arrested|criminal charge|guilty|scotus|supreme court (rule|ruling|decision|overturn)|bachelor|bachelorette|survivor\b|big brother|love island|american idol|masked singer|rupaul|reality tv|grammy winner pre|oscars? leaked|pre-taped|spoiler|iran|israel|ukraine|russia|gaza|hamas|hezbollah|taiwan invasion|north korea)\b/i;

const STOPWORDS = new Set([
	"will",
	"the",
	"be",
	"by",
	"in",
	"on",
	"at",
	"of",
	"to",
	"a",
	"an",
	"or",
	"and",
	"for",
	"there",
	"no",
	"not",
	"next",
	"new",
	"released",
	"release",
	"what",
	"when",
	"before",
	"after",
	"above",
	"below",
	"hit",
	"reach",
	"win",
	"end",
	"than",
	"more",
	"less",
	"january",
	"february",
	"march",
	"april",
	"may",
	"june",
	"july",
	"august",
	"september",
	"october",
	"november",
	"december",
	"jan",
	"feb",
	"mar",
	"apr",
	"jun",
	"jul",
	"aug",
	"sep",
	"sept",
	"oct",
	"nov",
	"dec",
	"2024",
	"2025",
	"2026",
	"2027",
	"2028",
	"model",
	"company",
	"price",
]);

export interface UserPnlPoint {
	timestamp: number;
	source_block?: number;
	realized_market_pnl?: number | null;
	realized_lp_pnl?: number | null;
	realized_combo_pnl?: number | null;
	realized_pnl?: number | null;
	unrealized_pnl?: number | null;
	fees_refunded?: number | null;
	maker_rebate?: number | null;
	taker_rebate?: number | null;
	reward_income?: number | null;
	yield_income?: number | null;
	referral_income?: number | null;
	wallet_income?: number | null;
	position_pnl?: number | null;
	settled_pnl?: number | null;
	economic_pnl?: number | null;
	trade_pnl?: number | null;
	sponsored_income?: number | null;
	fees?: number | null;
	fees_paid?: number | null;
	volume?: number | null;
	volume_usdc?: number | null;
	trade_count?: number | null;
}

export interface PositionRowV2 {
	proxy_wallet: string;
	token_id: string;
	condition_id: string;
	current_size?: number | string | null;
	avg_price?: number | string | null;
	entry_cost_usdc?: number | string | null;
	entry_fees_usdc?: number | string | null;
	total_cost_usdc?: number | string | null;
	current_price?: number | string | null;
	current_value?: number | string | null;
	total_size?: number | string | null;
	realized_pnl?: number | string | null;
	unrealized_pnl?: number | string | null;
	total_pnl?: number | string | null;
	status?: string | null;
	redeemable?: boolean | null;
	mergeable?: boolean | null;
	negative_risk?: boolean | null;
	title?: string | null;
	slug?: string | null;
	event_id?: string | number | null;
	event_slug?: string | null;
	event_title?: string | null;
	group_item_title?: string | null;
	outcome?: string | null;
	outcome_index?: number | null;
	end_date?: string | null;
	last_event_at?: string | null;
	first_entry_at?: string | null;
}

export interface ActivityRowV2 {
	proxy_wallet: string;
	timestamp: number;
	condition_id?: string | null;
	type: string;
	size?: number | string | null;
	usdc_size?: number | string | null;
	transaction_hash?: string | null;
	price?: number | string | null;
	token_id?: string | null;
	side?: string | null;
	outcome_index?: number | null;
	title?: string | null;
	event_slug?: string | null;
	outcome?: string | null;
}

export interface TradeRowV2 {
	proxy_wallet: string;
	side: string;
	token_id: string;
	condition_id: string;
	size: number | string;
	price: number | string;
	timestamp: number;
	outcome?: string;
	outcome_index?: number;
	transaction_hash?: string;
}

export interface DrawdownMetrics {
	maxDdUsd: number;
	maxDdPctOfPeak: number;
	maxDdPctOfFinal: number;
	peakValue: number;
	troughValue: number;
	peakTs: number;
	troughTs: number;
}

export interface CurveSummary {
	points: number;
	firstTs: number;
	lastTs: number;
	activeMonths: number;
	positionPnl: number;
	realizedMarketPnl: number;
	realizedComboPnl: number;
	realizedPnl: number;
	unrealizedPnl: number;
	tradePnl: number;
	economicPnl: number;
	walletIncome: number;
	rewardIncome: number;
	makerRebate: number;
	takerRebate: number;
	yieldIncome: number;
	feesRefunded: number;
	fees: number;
	feesPaid: number;
	subsidySharePct: number;
	rebateSharePct: number;
	volumeUsdc: number;
	tradeCount: number;
	roiOnVolumeUsdcPct: number;
	h1Pnl: number;
	h2Pnl: number;
	h1SharpeAnn: number;
	h2SharpeAnn: number;
	h1PosDayPct: number;
	h2PosDayPct: number;
	rSquared: number;
	ddPositionPnl: DrawdownMetrics;
	ddEconomicPnl: DrawdownMetrics;
	ddTradePnl: DrawdownMetrics;
	ddRealizedPnl: DrawdownMetrics;
}

export interface EventAggregate {
	eventKey: string;
	eventId: string;
	eventSlug: string;
	eventTitle: string;
	category: string;
	ethicsBlocked: boolean;
	isNegRisk: boolean;
	mixedNegRisk: boolean;
	tokenCount: number;
	conditionIds: string[];
	openCount: number;
	redeemableCount: number;
	closedCount: number;
	openCostUsdc: number;
	openCurrentValue: number;
	realizedPnl: number;
	unrealizedPnl: number;
	totalPnl: number;
	entryFeesUsdc: number;
	totalShares: number;
	endDate: string | null;
}

export interface CrossEventMatch {
	binaryEventKey: string;
	binaryEventTitle: string;
	binaryEventSlug: string;
	binaryPnl: number;
	negRiskEventKey: string;
	negRiskEventTitle: string;
	negRiskEventSlug: string;
	negRiskPnl: number;
	combinedPnl: number;
	matchedTokens: string[];
	jaccard: number;
	confidence: "HIGH" | "MEDIUM";
}

export interface EntryPriceSummary {
	count: number;
	weightedMedian: number;
	unweightedMedian: number;
	p25: number;
	p75: number;
	bins: Record<string, { count: number; costUsdc: number; pnlUsd: number }>;
}

export interface ConditionExecutionStats {
	eventKey: string;
	eventTitle: string;
	isNegRisk: boolean;
	conditionsQueried: number;
	activityRows: number;
	activityTruncated: boolean;
	activityCounts: Record<string, number>;
	tradesAll: number;
	tradesTakerOnly: number;
	tradesAllTruncated: boolean;
	makerShareCountPct: number | null;
	makerShareNotionalPct: number | null;
	buyCount: number;
	sellCount: number;
	buyNotional: number;
	sellNotional: number;
	pairedConditionCount: number;
	medianPairedCost: number | null;
	sellRoundTrips: number;
	medianSellSpreadCents: number | null;
	iqrSellSpreadCents: [number, number] | null;
}

interface RetryableError extends Error {
	retryable?: boolean;
	waitMs?: number;
	status?: number;
}

function num(v: unknown): number {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

class HostLimiter {
	private active = 0;
	private lastStart = 0;
	private queue: Array<() => void> = [];
	constructor(
		private readonly maxConcurrent = 2,
		private readonly minSpacingMs = 180,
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
		return new Promise((res) => this.queue.push(res));
	}
	private release(): void {
		const nxt = this.queue.shift();
		if (nxt) nxt();
		else this.active -= 1;
	}
}

const limiters = new Map<string, HostLimiter>();
function getLimiter(url: string): HostLimiter {
	const host = new URL(url).host;
	let lim = limiters.get(host);
	if (!lim) {
		const spacing = host.includes("data-api")
			? 200
			: host.includes("clob")
				? 150
				: 160;
		lim = new HostLimiter(2, spacing);
		limiters.set(host, lim);
	}
	return lim;
}

function cacheFilePath(cacheDir: string, ns: string, url: string): string {
	const hash = createHash("sha256").update(url).digest("hex").slice(0, 24);
	const safe = url.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 60);
	return join(cacheDir, ns, `${safe}_${hash}.json`);
}

async function fetchJsonCached<T>(
	url: string,
	ns: string,
	cacheDir = DEFAULT_AUDIT_CACHE_DIR,
	ttlMs = 3_600_000,
	maxRetries = 5,
): Promise<T> {
	const file = cacheFilePath(cacheDir, ns, url);
	if (existsSync(file)) {
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as {
				fetchedAt: number;
				data: T;
			};
			if (
				parsed &&
				typeof parsed.fetchedAt === "number" &&
				(ttlMs <= 0 || Date.now() - parsed.fetchedAt < ttlMs)
			) {
				return parsed.data;
			}
		} catch {
			// Ignore corrupt cache entry and re-fetch.
		}
	}
	const lim = getLimiter(url);
	let lastErr: unknown;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		try {
			const data = await lim.run(async () => {
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), 20_000);
				try {
					const res = await fetch(url, {
						signal: controller.signal,
						headers: {
							Accept: "application/json",
							"User-Agent": "poly-negrisk-audit/1.0",
						},
					});
					if (res.status === 429 || res.status >= 500) {
						await res.body?.cancel().catch(() => {});
						const ra = res.headers.get("retry-after");
						const raMs = ra ? Math.max(0, Number(ra) * 1000) : 0;
						const err: RetryableError = new Error(`HTTP ${res.status} ${url}`);
						err.retryable = true;
						err.status = res.status;
						err.waitMs = ra
							? Math.min(30_000, raMs || 2500)
							: Math.min(25_000, 1200 * 2 ** attempt);
						throw err;
					}
					if (!res.ok) {
						const body = await res.text().catch(() => "");
						const err: RetryableError = new Error(
							`HTTP ${res.status} ${url}: ${body.slice(0, 180)}`,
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
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, JSON.stringify({ fetchedAt: Date.now(), url, data }));
			return data;
		} catch (err) {
			lastErr = err;
			const r = err as RetryableError;
			if (r.retryable === false || attempt === maxRetries) break;
			await sleep(r.waitMs ?? Math.min(20_000, 1000 * 2 ** attempt));
		}
	}
	throw lastErr;
}

export function mean(xs: number[]): number {
	return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function stddev(xs: number[]): number {
	if (xs.length < 2) return 0;
	const m = mean(xs);
	const v = xs.reduce((s, x) => s + (x - m) * (x - m), 0) / (xs.length - 1);
	return Math.sqrt(v);
}

export function quantile(xs: number[], q: number): number {
	if (xs.length === 0) return 0;
	const s = [...xs].sort((a, b) => a - b);
	const idx = Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)));
	return s[idx] ?? 0;
}

export function median(xs: number[]): number {
	if (xs.length === 0) return 0;
	const s = [...xs].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 === 1
		? (s[mid] ?? 0)
		: ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

export function computeDrawdown(
	series: Array<{ ts: number; val: number }>,
): DrawdownMetrics {
	if (series.length === 0) {
		return {
			maxDdUsd: 0,
			maxDdPctOfPeak: 0,
			maxDdPctOfFinal: 0,
			peakValue: 0,
			troughValue: 0,
			peakTs: 0,
			troughTs: 0,
		};
	}
	let runningPeak = series[0]?.val ?? 0;
	let runningPeakTs = series[0]?.ts ?? 0;
	let maxDdUsd = 0;
	let maxDdPctOfPeak = 0;
	let bestPeak = runningPeak;
	let bestTrough = runningPeak;
	let bestPeakTs = runningPeakTs;
	let bestTroughTs = runningPeakTs;

	for (const pt of series) {
		if (pt.val > runningPeak) {
			runningPeak = pt.val;
			runningPeakTs = pt.ts;
		}
		const dd = runningPeak - pt.val;
		if (dd > maxDdUsd) {
			maxDdUsd = dd;
			bestPeak = runningPeak;
			bestTrough = pt.val;
			bestPeakTs = runningPeakTs;
			bestTroughTs = pt.ts;
		}
		if (runningPeak > 0) {
			const pct = (dd / runningPeak) * 100;
			if (pct > maxDdPctOfPeak) maxDdPctOfPeak = pct;
		}
	}
	const finalVal = series.at(-1)?.val ?? 0;
	const maxDdPctOfFinal = finalVal > 0 ? (maxDdUsd / finalVal) * 100 : 0;
	return {
		maxDdUsd,
		maxDdPctOfPeak,
		maxDdPctOfFinal,
		peakValue: bestPeak,
		troughValue: bestTrough,
		peakTs: bestPeakTs,
		troughTs: bestTroughTs,
	};
}

export function computeLinearRSquared(vals: number[]): number {
	const n = vals.length;
	if (n < 3) return 0;
	let sumX = 0;
	let sumY = 0;
	let sumXX = 0;
	let sumXY = 0;
	for (let i = 0; i < n; i++) {
		const y = vals[i] ?? 0;
		sumX += i;
		sumY += y;
		sumXX += i * i;
		sumXY += i * y;
	}
	const denom = n * sumXX - sumX * sumX;
	if (denom === 0) return 0;
	const slope = (n * sumXY - sumX * sumY) / denom;
	const intercept = (sumY - slope * sumX) / n;
	const meanY = sumY / n;
	let ssTot = 0;
	let ssRes = 0;
	for (let i = 0; i < n; i++) {
		const y = vals[i] ?? 0;
		const pred = intercept + slope * i;
		ssTot += (y - meanY) * (y - meanY);
		ssRes += (y - pred) * (y - pred);
	}
	return ssTot === 0 ? 0 : Math.max(0, 1 - ssRes / ssTot);
}

export function computeCurveSummary(points: UserPnlPoint[]): CurveSummary {
	const sorted = [...points].sort((a, b) => a.timestamp - b.timestamp);
	const first = sorted[0];
	const last = sorted.at(-1);
	if (!first || !last) {
		throw new Error("Empty user-pnl curve");
	}
	const activeMonths = Math.max(
		0,
		(last.timestamp - first.timestamp) / (30.4375 * 86_400),
	);
	const posVals = sorted.map((p) => num(p.position_pnl));
	const diffs: number[] = [];
	for (let i = 1; i < posVals.length; i++) {
		diffs.push((posVals[i] ?? 0) - (posVals[i - 1] ?? 0));
	}
	const split = Math.floor(diffs.length / 2);
	const h1 = diffs.slice(0, split);
	const h2 = diffs.slice(split);
	const annSharpe = (xs: number[]): number => {
		const sd = stddev(xs);
		return sd > 0 ? (mean(xs) / sd) * Math.sqrt(365) : 0;
	};
	const posDayPct = (xs: number[]): number =>
		xs.length === 0 ? 0 : (xs.filter((d) => d > 0).length / xs.length) * 100;

	const positionPnl = num(last.position_pnl);
	const walletIncome = num(last.wallet_income);
	const makerRebate = num(last.maker_rebate);
	const takerRebate = num(last.taker_rebate);
	const econ = num(last.economic_pnl);
	const volumeUsdc = num(last.volume_usdc);

	return {
		points: sorted.length,
		firstTs: first.timestamp,
		lastTs: last.timestamp,
		activeMonths,
		positionPnl,
		realizedMarketPnl: num(last.realized_market_pnl),
		realizedComboPnl: num(last.realized_combo_pnl),
		realizedPnl: num(last.realized_pnl),
		unrealizedPnl: num(last.unrealized_pnl),
		tradePnl: num(last.trade_pnl),
		economicPnl: econ,
		walletIncome,
		rewardIncome: num(last.reward_income),
		makerRebate,
		takerRebate,
		yieldIncome: num(last.yield_income),
		feesRefunded: num(last.fees_refunded),
		fees: num(last.fees),
		feesPaid: num(last.fees_paid),
		subsidySharePct: econ !== 0 ? (walletIncome / econ) * 100 : 0,
		rebateSharePct: econ !== 0 ? ((makerRebate + takerRebate) / econ) * 100 : 0,
		volumeUsdc,
		tradeCount: num(last.trade_count),
		roiOnVolumeUsdcPct: volumeUsdc > 0 ? (positionPnl / volumeUsdc) * 100 : 0,
		h1Pnl: h1.reduce((a, b) => a + b, 0),
		h2Pnl: h2.reduce((a, b) => a + b, 0),
		h1SharpeAnn: annSharpe(h1),
		h2SharpeAnn: annSharpe(h2),
		h1PosDayPct: posDayPct(h1),
		h2PosDayPct: posDayPct(h2),
		rSquared: computeLinearRSquared(posVals),
		ddPositionPnl: computeDrawdown(
			sorted.map((p) => ({ ts: p.timestamp, val: num(p.position_pnl) })),
		),
		ddEconomicPnl: computeDrawdown(
			sorted.map((p) => ({ ts: p.timestamp, val: num(p.economic_pnl) })),
		),
		ddTradePnl: computeDrawdown(
			sorted.map((p) => ({ ts: p.timestamp, val: num(p.trade_pnl) })),
		),
		ddRealizedPnl: computeDrawdown(
			sorted.map((p) => ({ ts: p.timestamp, val: num(p.realized_pnl) })),
		),
	};
}

export function classifyCategory(text: string): {
	category: string;
	ethicsBlocked: boolean;
} {
	const lower = text.toLowerCase();
	const ethicsBlocked = ETHICS_BLOCK_RE.test(text);
	if (
		/\b(iran|israel|ukraine|russia|gaza|hamas|hezbollah|ceasefire|military strike|airstrike|invade|invasion|missile|nuclear|taiwan)\b/.test(
			lower,
		)
	) {
		return { category: "geopolitics_ethics_blocked", ethicsBlocked: true };
	}
	if (
		/openai|anthropic|claude|opus|sonnet|haiku|grok|xai|gemini|gpt|llama|deepseek|ai model|chatgpt|nvidia|apple|microsoft|google|meta|tesla|spacex|nscale|default|chip|semiconductor|cursor|midjourney|sora|perplexity/.test(
			lower,
		)
	) {
		return { category: "tech_ai", ethicsBlocked };
	}
	if (
		/weather|temperature|highest temp|lowest temp|rain|snow|hurricane|celsius|fahrenheit/.test(
			lower,
		)
	) {
		return { category: "weather", ethicsBlocked };
	}
	if (
		/tweet|post count|elon musk.*post|mentions|truth social|words.*say/.test(
			lower,
		)
	) {
		return { category: "tweets_mentions", ethicsBlocked };
	}
	if (
		/bitcoin|btc|ethereum|eth\b|solana|sol\b|xrp|crypto|dogecoin|doge|hyperliquid|airdrop|fdv|tge|token launch/.test(
			lower,
		)
	) {
		return { category: "crypto", ethicsBlocked };
	}
	if (
		/\bfed\b|fomc|interest rate|bps|cpi|inflation|gdp|unemployment|payroll|recession|tariff|treasury|yield|central bank|ecb|boj|chile|canada|germany|births|economy|macro|oil|gold|sp500|s&p|nasdaq|ipo|earnings/.test(
			lower,
		)
	) {
		return { category: "macro_econ", ethicsBlocked };
	}
	if (
		/election|president|senate|house|governor|mayor|trump|biden|democrat|republican|congress|parliament|poll|approval|cabinet|minister|politics|shutdown|nominee|primary|impeach|veto/.test(
			lower,
		)
	) {
		return { category: "politics", ethicsBlocked };
	}
	if (
		/\b(nba|nfl|nhl|mlb|ncaa|cfb|cbb|soccer|epl|ucl|tennis|atp|wta|mma|ufc|f1|esports|cs2|mvp|super bowl|stanley cup|world series|offensive player|draft|championship|premier league|champions league)\b/.test(
			lower,
		)
	) {
		return { category: "sports", ethicsBlocked };
	}
	if (
		/movie|box office|album|song|billboard|spotify|netflix|oscar|grammy|emmy|youtube|tiktok|streamer|celebrity|pop culture|mrbeast|morgan wallen|taylor swift/.test(
			lower,
		)
	) {
		return { category: "culture", ethicsBlocked };
	}
	return { category: "other", ethicsBlocked };
}

const STATUS_PRIORITY: Record<string, number> = {
	REDEEMABLE: 3,
	OPEN: 2,
	CLOSED: 1,
};

/**
 * Dedupe position rows across `OPEN`, `REDEEMABLE`, and `CLOSED` fetches by `token_id`.
 * Keeps the highest-priority row status (`REDEEMABLE` > `OPEN` > `CLOSED`), preventing
 * double-counting of `OPEN` responses that also include `REDEEMABLE` or overlapping `CLOSED` rows.
 */
export function dedupePositions(rawRows: PositionRowV2[]): {
	rows: PositionRowV2[];
	duplicateCount: number;
} {
	const byToken = new Map<string, PositionRowV2>();
	let duplicateCount = 0;
	for (const r of rawRows) {
		const tid = String(r.token_id ?? "");
		if (!tid) continue;
		const existing = byToken.get(tid);
		if (!existing) {
			byToken.set(tid, r);
			continue;
		}
		duplicateCount += 1;
		const curP = STATUS_PRIORITY[String(r.status ?? "")] ?? 0;
		const exP = STATUS_PRIORITY[String(existing.status ?? "")] ?? 0;
		if (curP > exP) {
			byToken.set(tid, r);
		}
	}
	return { rows: [...byToken.values()], duplicateCount };
}

export function reconcilePositions(
	deduped: PositionRowV2[],
	curve: CurveSummary,
) {
	let sumRealized = 0;
	let sumUnrealized = 0;
	let sumTotalPnl = 0;
	let sumEntryFees = 0;
	let openRealized = 0;
	let openUnrealizedField = 0;
	let openUnrealizedNetFees = 0;
	let openCostUsdc = 0;
	let openCurrentValue = 0;
	let redeemableRealized = 0;
	let redeemableUnrealized = 0;
	let redeemableTotalPnl = 0;
	let closedRealized = 0;
	let negRiskCount = 0;
	let negRiskPnl = 0;
	let negRiskCost = 0;
	let nonNegRiskCount = 0;
	let nonNegRiskPnl = 0;
	let nonNegRiskCost = 0;

	for (const r of deduped) {
		const st = String(r.status ?? "");
		const rp = num(r.realized_pnl);
		const up = num(r.unrealized_pnl);
		const tp = num(r.total_pnl ?? rp + up);
		const fees = num(r.entry_fees_usdc);
		const totCost = num(r.total_cost_usdc);
		const curSize = num(r.current_size);
		const curPrice = num(r.current_price);
		const curVal =
			r.current_value !== null && r.current_value !== undefined
				? num(r.current_value)
				: curSize * curPrice;

		sumRealized += rp;
		sumUnrealized += up;
		sumTotalPnl += tp;
		sumEntryFees += fees;

		if (st === "OPEN") {
			openRealized += rp;
			openUnrealizedField += up;
			openUnrealizedNetFees += curVal - totCost;
			openCostUsdc += totCost;
			openCurrentValue += curVal;
		} else if (st === "REDEEMABLE") {
			redeemableRealized += rp;
			redeemableUnrealized += up;
			redeemableTotalPnl += tp;
		} else {
			closedRealized += rp;
		}

		if (r.negative_risk) {
			negRiskCount += 1;
			negRiskPnl += tp;
			negRiskCost += st === "OPEN" ? totCost : 0;
		} else {
			nonNegRiskCount += 1;
			nonNegRiskPnl += tp;
			nonNegRiskCost += st === "OPEN" ? totCost : 0;
		}
	}

	const diffVsPositionPnl = sumTotalPnl - curve.positionPnl;
	const diffPctVsPositionPnl =
		curve.positionPnl !== 0
			? (diffVsPositionPnl / Math.abs(curve.positionPnl)) * 100
			: 0;
	const diffExCombo =
		sumTotalPnl - (curve.positionPnl - curve.realizedComboPnl);
	const diffOpenUnrealVsCurve = openUnrealizedNetFees - curve.unrealizedPnl;
	// Measurement Trap #12: /v2/positions.realized_pnl inflates under SPLIT/CONVERSION when minted legs record avg_price near 0.
	const splitConversionCostBasisDistorted = Math.abs(diffPctVsPositionPnl) > 5;

	return {
		dedupedTokens: deduped.length,
		sumRealized,
		sumUnrealized,
		sumTotalPnl,
		sumEntryFees,
		openRealized,
		openUnrealizedField,
		openUnrealizedNetFees,
		openCostUsdc,
		openCurrentValue,
		redeemableRealized,
		redeemableUnrealized,
		redeemableTotalPnl,
		closedRealized,
		curvePositionPnl: curve.positionPnl,
		curveRealizedComboPnl: curve.realizedComboPnl,
		curveUnrealizedPnl: curve.unrealizedPnl,
		diffVsPositionPnl,
		diffPctVsPositionPnl,
		splitConversionCostBasisDistorted,
		diffExCombo,
		diffOpenUnrealVsCurve,
		negRiskCount,
		negRiskPnl,
		negRiskOpenCost: negRiskCost,
		negRiskShareOfPnlPct:
			sumTotalPnl !== 0 ? (negRiskPnl / sumTotalPnl) * 100 : 0,
		nonNegRiskCount,
		nonNegRiskPnl,
		nonNegRiskOpenCost: nonNegRiskCost,
		nonNegRiskShareOfPnlPct:
			sumTotalPnl !== 0 ? (nonNegRiskPnl / sumTotalPnl) * 100 : 0,
	};
}

export function computeEntryPriceBins(
	rows: PositionRowV2[],
): EntryPriceSummary {
	const bins: Record<
		string,
		{ count: number; costUsdc: number; pnlUsd: number }
	> = {
		"0.00-0.05": { count: 0, costUsdc: 0, pnlUsd: 0 },
		"0.05-0.15": { count: 0, costUsdc: 0, pnlUsd: 0 },
		"0.15-0.50": { count: 0, costUsdc: 0, pnlUsd: 0 },
		"0.50-0.85": { count: 0, costUsdc: 0, pnlUsd: 0 },
		"0.85-0.95": { count: 0, costUsdc: 0, pnlUsd: 0 },
		"0.95-1.00": { count: 0, costUsdc: 0, pnlUsd: 0 },
	};
	const prices: number[] = [];
	const weighted: Array<{ p: number; w: number }> = [];
	for (const r of rows) {
		const p = num(r.avg_price);
		if (p <= 0 || p > 1) continue;
		const sz = Math.max(0, num(r.total_size ?? r.current_size));
		const cost = Math.max(0, num(r.total_cost_usdc ?? r.entry_cost_usdc));
		const w = cost > 0 ? cost : sz * p;
		const tp = num(r.total_pnl ?? num(r.realized_pnl) + num(r.unrealized_pnl));
		prices.push(p);
		if (w > 0) weighted.push({ p, w });
		const key =
			p < 0.05
				? "0.00-0.05"
				: p < 0.15
					? "0.05-0.15"
					: p < 0.5
						? "0.15-0.50"
						: p < 0.85
							? "0.50-0.85"
							: p < 0.95
								? "0.85-0.95"
								: "0.95-1.00";
		const b = bins[key];
		if (b) {
			b.count += 1;
			b.costUsdc += w;
			b.pnlUsd += tp;
		}
	}
	weighted.sort((a, b) => a.p - b.p);
	const totalW = weighted.reduce((s, x) => s + x.w, 0);
	let cum = 0;
	let wMed = 0;
	for (const item of weighted) {
		cum += item.w;
		if (cum >= totalW / 2) {
			wMed = item.p;
			break;
		}
	}
	return {
		count: prices.length,
		weightedMedian: wMed,
		unweightedMedian: median(prices),
		p25: quantile(prices, 0.25),
		p75: quantile(prices, 0.75),
		bins,
	};
}

export function normalizeTopicTokens(text: string): Set<string> {
	const cleaned = text
		.toLowerCase()
		.replace(/\b(\d+(?:\.\d+)?)\+/g, "$1")
		.replace(/[^a-z0-9.\s]+/g, " ");
	const out = new Set<string>();
	for (const tok of cleaned.split(/\s+/)) {
		if (tok.length < 2) continue;
		if (STOPWORDS.has(tok)) continue;
		if (/^\d{1,2}$/.test(tok)) continue;
		out.add(tok);
	}
	return out;
}

export function matchCrossEventPositions(events: EventAggregate[]): {
	matches: CrossEventMatch[];
	buckets: {
		crossEventBinNr: { events: number; pnl: number };
		standaloneNegRisk: { events: number; pnl: number };
		standaloneBinary: { events: number; pnl: number };
	};
} {
	const binaries = events.filter(
		(e) => !e.isNegRisk && e.conditionIds.length <= 2,
	);
	const negRisks = events.filter((e) => e.isNegRisk);
	const binTokens = binaries.map((e) => ({
		ev: e,
		toks: normalizeTopicTokens(
			`${e.eventTitle} ${e.eventSlug.replace(/-/g, " ")}`,
		),
	}));
	const nrTokens = negRisks.map((e) => ({
		ev: e,
		toks: normalizeTopicTokens(
			`${e.eventTitle} ${e.eventSlug.replace(/-/g, " ")}`,
		),
	}));

	const matches: CrossEventMatch[] = [];
	const matchedKeys = new Set<string>();
	const ENTITY_KEYS = new Set([
		"grok",
		"claude",
		"opus",
		"sonnet",
		"haiku",
		"gpt",
		"openai",
		"anthropic",
		"gemini",
		"deepseek",
		"llama",
		"qwen",
		"mistral",
		"xai",
		"sora",
		"fed",
		"fomc",
		"bitcoin",
		"btc",
		"ethereum",
		"eth",
		"solana",
	]);

	for (const b of binTokens) {
		if (b.toks.size === 0) continue;
		let best: CrossEventMatch | null = null;
		for (const nr of nrTokens) {
			if (nr.ev.eventKey === b.ev.eventKey || nr.toks.size === 0) continue;
			const shared: string[] = [];
			for (const t of b.toks) {
				if (nr.toks.has(t)) shared.push(t);
			}
			if (shared.length < 2) continue;
			const unionSize = b.toks.size + nr.toks.size - shared.length;
			const jaccard = unionSize > 0 ? shared.length / unionSize : 0;
			const hasEntity = shared.some((t) => ENTITY_KEYS.has(t));
			const hasVersion = shared.some((t) => /\d+\.\d+/.test(t));
			if (
				jaccard >= 0.45 ||
				(hasEntity && hasVersion && shared.length >= 2) ||
				(hasEntity && shared.length >= 3 && jaccard >= 0.3)
			) {
				const confidence: "HIGH" | "MEDIUM" =
					jaccard >= 0.5 || (hasEntity && hasVersion) ? "HIGH" : "MEDIUM";
				if (!best || jaccard > best.jaccard) {
					best = {
						binaryEventKey: b.ev.eventKey,
						binaryEventTitle: b.ev.eventTitle,
						binaryEventSlug: b.ev.eventSlug,
						binaryPnl: b.ev.totalPnl,
						negRiskEventKey: nr.ev.eventKey,
						negRiskEventTitle: nr.ev.eventTitle,
						negRiskEventSlug: nr.ev.eventSlug,
						negRiskPnl: nr.ev.totalPnl,
						combinedPnl: b.ev.totalPnl + nr.ev.totalPnl,
						matchedTokens: shared.sort(),
						jaccard,
						confidence,
					};
				}
			}
		}
		if (best) {
			matches.push(best);
			matchedKeys.add(best.binaryEventKey);
			matchedKeys.add(best.negRiskEventKey);
		}
	}

	let crossPnl = 0;
	let crossCnt = 0;
	let standaloneNrPnl = 0;
	let standaloneNrCnt = 0;
	let standaloneBinPnl = 0;
	let standaloneBinCnt = 0;

	for (const e of events) {
		if (matchedKeys.has(e.eventKey)) {
			crossCnt += 1;
			crossPnl += e.totalPnl;
		} else if (e.isNegRisk) {
			standaloneNrCnt += 1;
			standaloneNrPnl += e.totalPnl;
		} else {
			standaloneBinCnt += 1;
			standaloneBinPnl += e.totalPnl;
		}
	}

	matches.sort((a, b) => Math.abs(b.combinedPnl) - Math.abs(a.combinedPnl));
	return {
		matches,
		buckets: {
			crossEventBinNr: { events: crossCnt, pnl: crossPnl },
			standaloneNegRisk: { events: standaloneNrCnt, pnl: standaloneNrPnl },
			standaloneBinary: { events: standaloneBinCnt, pnl: standaloneBinPnl },
		},
	};
}

export function aggregateEvents(deduped: PositionRowV2[]): EventAggregate[] {
	const map = new Map<
		string,
		EventAggregate & { cids: Set<string>; hasNr: boolean; hasNonNr: boolean }
	>();
	for (const r of deduped) {
		const evId = String(
			r.event_id ?? r.event_slug ?? r.condition_id ?? "unknown",
		);
		const evSlug = String(r.event_slug ?? r.slug ?? evId);
		const evTitle = String(r.event_title ?? r.title ?? evSlug);
		const key = evId;
		let agg = map.get(key);
		if (!agg) {
			const cls = classifyCategory(
				`${evTitle} ${evSlug.replace(/-/g, " ")} ${r.title ?? ""}`,
			);
			agg = {
				eventKey: key,
				eventId: evId,
				eventSlug: evSlug,
				eventTitle: evTitle,
				category: cls.category,
				ethicsBlocked: cls.ethicsBlocked,
				isNegRisk: false,
				mixedNegRisk: false,
				tokenCount: 0,
				conditionIds: [],
				openCount: 0,
				redeemableCount: 0,
				closedCount: 0,
				openCostUsdc: 0,
				openCurrentValue: 0,
				realizedPnl: 0,
				unrealizedPnl: 0,
				totalPnl: 0,
				entryFeesUsdc: 0,
				totalShares: 0,
				endDate: r.end_date ?? null,
				cids: new Set(),
				hasNr: false,
				hasNonNr: false,
			};
			map.set(key, agg);
		}
		if (r.condition_id) agg.cids.add(String(r.condition_id));
		if (r.negative_risk) agg.hasNr = true;
		else agg.hasNonNr = true;
		agg.tokenCount += 1;
		const st = String(r.status ?? "");
		if (st === "OPEN") {
			agg.openCount += 1;
			agg.openCostUsdc += num(r.total_cost_usdc);
			agg.openCurrentValue +=
				r.current_value !== null && r.current_value !== undefined
					? num(r.current_value)
					: num(r.current_size) * num(r.current_price);
		} else if (st === "REDEEMABLE") {
			agg.redeemableCount += 1;
		} else {
			agg.closedCount += 1;
		}
		const rp = num(r.realized_pnl);
		const up = num(r.unrealized_pnl);
		agg.realizedPnl += rp;
		agg.unrealizedPnl += up;
		agg.totalPnl += num(r.total_pnl ?? rp + up);
		agg.entryFeesUsdc += num(r.entry_fees_usdc);
		agg.totalShares += num(r.total_size ?? r.current_size);
		if (!agg.endDate && r.end_date) agg.endDate = r.end_date;
	}
	return [...map.values()].map((a) => ({
		eventKey: a.eventKey,
		eventId: a.eventId,
		eventSlug: a.eventSlug,
		eventTitle: a.eventTitle,
		category: a.category,
		ethicsBlocked: a.ethicsBlocked,
		isNegRisk: a.hasNr,
		mixedNegRisk: a.hasNr && a.hasNonNr,
		tokenCount: a.tokenCount,
		conditionIds: [...a.cids],
		openCount: a.openCount,
		redeemableCount: a.redeemableCount,
		closedCount: a.closedCount,
		openCostUsdc: a.openCostUsdc,
		openCurrentValue: a.openCurrentValue,
		realizedPnl: a.realizedPnl,
		unrealizedPnl: a.unrealizedPnl,
		totalPnl: a.totalPnl,
		entryFeesUsdc: a.entryFeesUsdc,
		totalShares: a.totalShares,
		endDate: a.endDate,
	}));
}

async function fetchOpenOrRedeemablePositions(
	user: string,
	status: "OPEN" | "REDEEMABLE",
	maxPages = 300,
	cacheDir = DEFAULT_AUDIT_CACHE_DIR,
): Promise<{ rows: PositionRowV2[]; pages: number; truncated: boolean }> {
	const rows: PositionRowV2[] = [];
	let cursor: string | null = null;
	let pages = 0;
	let truncated = false;
	while (true) {
		const params = new URLSearchParams({
			user,
			status,
			limit: "500",
		});
		if (cursor) params.set("cursor", cursor);
		const url = `https://data-api.polymarket.com/v2/positions?${params.toString()}`;
		const res = await fetchJsonCached<{
			data?: PositionRowV2[];
			pagination?: { next_cursor?: string | null };
		}>(url, `positions_${user.slice(0, 10)}`, cacheDir, 3_600_000, 5);
		const batch = Array.isArray(res?.data) ? res.data : [];
		rows.push(...batch);
		pages += 1;
		if (pages % 5 === 0) {
			console.log(
				`[audit] ${user.slice(0, 10)} positions/${status}: page=${pages} rows=${rows.length}`,
			);
		}
		cursor = res?.pagination?.next_cursor ?? null;
		if (!cursor) break;
		if (pages >= maxPages) {
			truncated = true;
			break;
		}
	}
	return { rows, pages, truncated };
}

/** Returns true once DESC and ASC REALIZED_PNL walks meet or cross with zero omitted rows. */
export function hasClosedOverlap(
	descLastRp: number,
	ascLastRp: number,
): boolean {
	return (
		Number.isFinite(descLastRp) &&
		Number.isFinite(ascLastRp) &&
		descLastRp <= ascLastRp
	);
}

async function fetchClosedPositionsMeetInMiddle(
	user: string,
	maxPagesPerSide = 300,
	cacheDir = DEFAULT_AUDIT_CACHE_DIR,
): Promise<{
	rows: PositionRowV2[];
	descPages: number;
	ascPages: number;
	descLastRp: number;
	ascLastRp: number;
	overlapped: boolean;
	truncated: boolean;
}> {
	const descRows: PositionRowV2[] = [];
	const ascRows: PositionRowV2[] = [];
	let descPages = 0;
	let ascPages = 0;
	let descLastRp = Number.POSITIVE_INFINITY;
	let ascLastRp = Number.NEGATIVE_INFINITY;
	let descDone = false;
	let ascDone = false;
	let descHitCap = false;
	let ascHitCap = false;

	const walkDesc = async () => {
		let cursor: string | null = null;
		while (!hasClosedOverlap(descLastRp, ascLastRp)) {
			// Preserve exact URL shape (limit=500, no extra params) to reuse cached DESC pages on disk.
			const params = new URLSearchParams({
				user,
				status: "CLOSED",
				limit: "500",
			});
			if (cursor) params.set("cursor", cursor);
			const url = `https://data-api.polymarket.com/v2/positions?${params.toString()}`;
			const res = await fetchJsonCached<{
				data?: PositionRowV2[];
				pagination?: { next_cursor?: string | null };
			}>(url, `positions_${user.slice(0, 10)}`, cacheDir, 3_600_000, 5);
			const batch = Array.isArray(res?.data) ? res.data : [];
			descRows.push(...batch);
			descPages += 1;
			if (batch.length > 0) {
				descLastRp = num(batch.at(-1)?.realized_pnl);
			}
			if (descPages % 10 === 0) {
				console.log(
					`[audit] ${user.slice(0, 10)} positions/CLOSED-DESC: page=${descPages} rows=${descRows.length} lastRp=${descLastRp.toFixed(2)}`,
				);
			}
			cursor = res?.pagination?.next_cursor ?? null;
			if (!cursor) {
				descDone = true;
				break;
			}
			if (descPages >= maxPagesPerSide) {
				descHitCap = true;
				break;
			}
		}
	};

	const walkAsc = async () => {
		let cursor: string | null = null;
		while (!hasClosedOverlap(descLastRp, ascLastRp)) {
			const params = new URLSearchParams({
				user,
				status: "CLOSED",
				limit: "1000",
				sort_by: "REALIZED_PNL",
				sort_direction: "ASC",
			});
			if (cursor) params.set("cursor", cursor);
			const url = `https://data-api.polymarket.com/v2/positions?${params.toString()}`;
			const res = await fetchJsonCached<{
				data?: PositionRowV2[];
				pagination?: { next_cursor?: string | null };
			}>(url, `positions_${user.slice(0, 10)}`, cacheDir, 3_600_000, 5);
			const batch = Array.isArray(res?.data) ? res.data : [];
			ascRows.push(...batch);
			ascPages += 1;
			if (batch.length > 0) {
				ascLastRp = num(batch.at(-1)?.realized_pnl);
			}
			if (ascPages % 10 === 0) {
				console.log(
					`[audit] ${user.slice(0, 10)} positions/CLOSED-ASC: page=${ascPages} rows=${ascRows.length} lastRp=${ascLastRp.toFixed(2)}`,
				);
			}
			cursor = res?.pagination?.next_cursor ?? null;
			if (!cursor) {
				ascDone = true;
				break;
			}
			if (ascPages >= maxPagesPerSide) {
				ascHitCap = true;
				break;
			}
		}
	};

	await Promise.all([walkDesc(), walkAsc()]);
	const overlapped = hasClosedOverlap(descLastRp, ascLastRp);
	const truncated =
		!overlapped && (descHitCap || ascHitCap) && !(descDone || ascDone);
	return {
		rows: [...descRows, ...ascRows],
		descPages,
		ascPages,
		descLastRp: Number.isFinite(descLastRp) ? descLastRp : 0,
		ascLastRp: Number.isFinite(ascLastRp) ? ascLastRp : 0,
		overlapped,
		truncated,
	};
}

async function fetchUserConditionTrades(
	user: string,
	conditionId: string,
	takerOnly: boolean,
	maxPages = 4,
	cacheDir = DEFAULT_AUDIT_CACHE_DIR,
): Promise<{ rows: TradeRowV2[]; truncated: boolean }> {
	const rows: TradeRowV2[] = [];
	let cursor: string | null = null;
	let pages = 0;
	let truncated = false;
	while (true) {
		const params = new URLSearchParams({
			user,
			condition: conditionId,
			taker_only: String(takerOnly),
			limit: "500",
		});
		if (cursor) params.set("cursor", cursor);
		const url = `https://data-api.polymarket.com/v2/trades?${params.toString()}`;
		const res = await fetchJsonCached<{
			data?: TradeRowV2[];
			pagination?: { next_cursor?: string | null };
		}>(url, `trades_${user.slice(0, 10)}`, cacheDir, 3_600_000, 4);
		const batch = Array.isArray(res?.data) ? res.data : [];
		rows.push(...batch);
		pages += 1;
		cursor = res?.pagination?.next_cursor ?? null;
		if (!cursor) break;
		if (pages >= maxPages) {
			truncated = true;
			break;
		}
	}
	return { rows, truncated };
}

async function fetchUserConditionActivity(
	user: string,
	conditionId: string,
	maxPages = 4,
	cacheDir = DEFAULT_AUDIT_CACHE_DIR,
): Promise<{ rows: ActivityRowV2[]; truncated: boolean }> {
	const rows: ActivityRowV2[] = [];
	let cursor: string | null = null;
	let pages = 0;
	let truncated = false;
	while (true) {
		const params = new URLSearchParams({
			user,
			condition: conditionId,
			limit: "500",
		});
		if (cursor) params.set("cursor", cursor);
		const url = `https://data-api.polymarket.com/v2/activity?${params.toString()}`;
		const res = await fetchJsonCached<{
			data?: ActivityRowV2[];
			pagination?: { next_cursor?: string | null };
		}>(url, `activity_${user.slice(0, 10)}`, cacheDir, 3_600_000, 4);
		const batch = Array.isArray(res?.data) ? res.data : [];
		rows.push(...batch);
		pages += 1;
		cursor = res?.pagination?.next_cursor ?? null;
		if (!cursor) break;
		if (pages >= maxPages) {
			truncated = true;
			break;
		}
	}
	return { rows, truncated };
}

async function auditEventExecution(
	user: string,
	ev: EventAggregate,
	maxConditions = 8,
	cacheDir = DEFAULT_AUDIT_CACHE_DIR,
): Promise<ConditionExecutionStats> {
	const cids = ev.conditionIds.slice(0, maxConditions);
	const activityCounts: Record<string, number> = {};
	let actRows = 0;
	let actTrunc = false;
	let tradesAll = 0;
	let tradesTaker = 0;
	let tradesTrunc = false;
	let allNotional = 0;
	let takerNotional = 0;
	let buyCount = 0;
	let sellCount = 0;
	let buyNotional = 0;
	let sellNotional = 0;
	let pairedConditionCount = 0;
	const pairedCosts: number[] = [];
	const sellSpreadsCents: number[] = [];

	for (const cid of cids) {
		const act = await fetchUserConditionActivity(user, cid, 2, cacheDir);
		actRows += act.rows.length;
		if (act.truncated) actTrunc = true;
		for (const r of act.rows) {
			const t = String(r.type ?? "UNKNOWN");
			activityCounts[t] = (activityCounts[t] ?? 0) + 1;
		}

		const tAll = await fetchUserConditionTrades(user, cid, false, 3, cacheDir);
		const tTkr = await fetchUserConditionTrades(user, cid, true, 3, cacheDir);
		tradesAll += tAll.rows.length;
		tradesTaker += tTkr.rows.length;
		if (tAll.truncated) tradesTrunc = true;

		const byOutcomeBuy = new Map<string, { sh: number; cost: number }>();
		const byOutcomeSell = new Map<string, { sh: number; rev: number }>();
		for (const t of tAll.rows) {
			const sz = num(t.size);
			const px = num(t.price);
			const not = sz * px;
			allNotional += not;
			const oid = String(t.token_id ?? t.outcome_index ?? "?");
			if (t.side === "BUY") {
				buyCount += 1;
				buyNotional += not;
				const g = byOutcomeBuy.get(oid) ?? { sh: 0, cost: 0 };
				g.sh += sz;
				g.cost += not;
				byOutcomeBuy.set(oid, g);
			} else if (t.side === "SELL") {
				sellCount += 1;
				sellNotional += not;
				const g = byOutcomeSell.get(oid) ?? { sh: 0, rev: 0 };
				g.sh += sz;
				g.rev += not;
				byOutcomeSell.set(oid, g);
			}
		}
		for (const t of tTkr.rows) {
			takerNotional += num(t.size) * num(t.price);
		}
		if (byOutcomeBuy.size >= 2) {
			pairedConditionCount += 1;
			const avgPrices = [...byOutcomeBuy.values()]
				.filter((g) => g.sh > 0)
				.map((g) => g.cost / g.sh);
			if (avgPrices.length >= 2) {
				pairedCosts.push(avgPrices[0] + avgPrices[1]);
			}
		}
		for (const [oid, s] of byOutcomeSell) {
			const b = byOutcomeBuy.get(oid);
			if (b && b.sh > 0 && s.sh > 0) {
				const avgB = b.cost / b.sh;
				const avgS = s.rev / s.sh;
				sellSpreadsCents.push((avgS - avgB) * 100);
			}
		}
	}

	const sortedSpreads = [...sellSpreadsCents].sort((a, b) => a - b);
	return {
		eventKey: ev.eventKey,
		eventTitle: ev.eventTitle,
		isNegRisk: ev.isNegRisk,
		conditionsQueried: cids.length,
		activityRows: actRows,
		activityTruncated: actTrunc,
		activityCounts,
		tradesAll,
		tradesTakerOnly: tradesTaker,
		tradesAllTruncated: tradesTrunc,
		makerShareCountPct:
			tradesAll > 0 ? Math.max(0, (1 - tradesTaker / tradesAll) * 100) : null,
		makerShareNotionalPct:
			allNotional > 0
				? Math.max(0, (1 - takerNotional / allNotional) * 100)
				: null,
		buyCount,
		sellCount,
		buyNotional,
		sellNotional,
		pairedConditionCount,
		medianPairedCost: pairedCosts.length > 0 ? median(pairedCosts) : null,
		sellRoundTrips: sortedSpreads.length,
		medianSellSpreadCents:
			sortedSpreads.length > 0 ? median(sortedSpreads) : null,
		iqrSellSpreadCents:
			sortedSpreads.length >= 4
				? [quantile(sortedSpreads, 0.25), quantile(sortedSpreads, 0.75)]
				: null,
	};
}

async function discoverCrossEventPeers(
	pairs: CrossEventMatch[],
	eventsByKey: Map<string, EventAggregate>,
	excludeAddress: string,
	cacheDir = DEFAULT_AUDIT_CACHE_DIR,
) {
	const pairLegCounts = new Map<
		string,
		{ pairsSeen: Set<string>; trades: number }
	>();
	const sampledPairs = pairs.slice(0, 6);
	for (const p of sampledPairs) {
		const binEv = eventsByKey.get(p.binaryEventKey);
		const nrEv = eventsByKey.get(p.negRiskEventKey);
		if (!binEv || !nrEv) continue;
		const binCid = binEv.conditionIds[0];
		const nrCids = nrEv.conditionIds.slice(0, 3);
		if (!binCid || nrCids.length === 0) continue;

		const binWallets = new Map<string, number>();
		const nrWallets = new Map<string, number>();

		const fetchLegWallets = async (
			cid: string,
			target: Map<string, number>,
		) => {
			let cursor: string | null = null;
			for (let page = 0; page < 3; page++) {
				const params = new URLSearchParams({
					condition: cid,
					taker_only: "false",
					limit: "500",
				});
				if (cursor) params.set("cursor", cursor);
				const url = `https://data-api.polymarket.com/v2/trades?${params.toString()}`;
				try {
					const res = await fetchJsonCached<{
						data?: TradeRowV2[];
						pagination?: { next_cursor?: string | null };
					}>(url, "peer_trades", cacheDir, 3_600_000, 3);
					for (const t of res?.data ?? []) {
						const w = String(t.proxy_wallet ?? "").toLowerCase();
						if (!w || w === excludeAddress.toLowerCase()) continue;
						target.set(w, (target.get(w) ?? 0) + 1);
					}
					cursor = res?.pagination?.next_cursor ?? null;
					if (!cursor) break;
				} catch {
					break;
				}
			}
		};

		await fetchLegWallets(binCid, binWallets);
		for (const cid of nrCids) {
			await fetchLegWallets(cid, nrWallets);
		}
		for (const [w, bCnt] of binWallets) {
			const nCnt = nrWallets.get(w);
			if (!nCnt) continue;
			const g = pairLegCounts.get(w) ?? { pairsSeen: new Set(), trades: 0 };
			g.pairsSeen.add(`${p.binaryEventSlug}<->${p.negRiskEventSlug}`);
			g.trades += bCnt + nCnt;
			pairLegCounts.set(w, g);
		}
	}

	const ranked = [...pairLegCounts.entries()]
		.sort(
			(a, b) =>
				b[1].pairsSeen.size - a[1].pairsSeen.size || b[1].trades - a[1].trades,
		)
		.slice(0, 15);

	const screened: Array<{
		wallet: string;
		pairsShared: number;
		coTrades: number;
		activeMonths: number;
		positionPnl: number;
		h1Pnl: number;
		h2Pnl: number;
		h2SharpeAnn: number;
		maxDdPctOfPeak: number;
		rSquared: number;
		subsidySharePct: number;
		rebateSharePct: number;
		passesScreen: boolean;
	}> = [];

	for (const [w, meta] of ranked) {
		try {
			const pnl = await fetchJsonCached<{ data?: { points?: UserPnlPoint[] } }>(
				`https://data-api.polymarket.com/v2/user-pnl?user=${w}&interval=all&fidelity=1d`,
				"peer_pnl",
				cacheDir,
				3_600_000,
				3,
			);
			const pts = pnl?.data?.points ?? [];
			if (pts.length < 30) continue;
			const s = computeCurveSummary(pts);
			const passesScreen =
				s.activeMonths >= 2 &&
				s.positionPnl > 1000 &&
				s.h1Pnl > 0 &&
				s.h2Pnl > 0 &&
				s.ddPositionPnl.maxDdPctOfPeak < 35 &&
				s.subsidySharePct < 30;
			screened.push({
				wallet: w,
				pairsShared: meta.pairsSeen.size,
				coTrades: meta.trades,
				activeMonths: s.activeMonths,
				positionPnl: s.positionPnl,
				h1Pnl: s.h1Pnl,
				h2Pnl: s.h2Pnl,
				h2SharpeAnn: s.h2SharpeAnn,
				maxDdPctOfPeak: s.ddPositionPnl.maxDdPctOfPeak,
				rSquared: s.rSquared,
				subsidySharePct: s.subsidySharePct,
				rebateSharePct: s.rebateSharePct,
				passesScreen,
			});
		} catch {
			// Skip unreadable peer curve.
		}
	}

	screened.sort(
		(a, b) =>
			Number(b.passesScreen) - Number(a.passesScreen) ||
			b.positionPnl - a.positionPnl,
	);
	return {
		sampledPairs: sampledPairs.map(
			(p) => `${p.binaryEventTitle} <-> ${p.negRiskEventTitle}`,
		),
		coActiveWalletsTotal: pairLegCounts.size,
		screened,
	};
}

async function auditWallet(
	name: string,
	address: string,
	cacheDir: string,
	maxPagesPerStatus: number,
) {
	console.log(`\n=== AUDITING ${name} (${address}) ===`);
	const pnlRes = await fetchJsonCached<{ data?: { points?: UserPnlPoint[] } }>(
		`https://data-api.polymarket.com/v2/user-pnl?user=${address}&interval=all&fidelity=1d`,
		"user_pnl",
		cacheDir,
		3_600_000,
		5,
	);
	const curve = computeCurveSummary(pnlRes?.data?.points ?? []);

	const open = await fetchOpenOrRedeemablePositions(
		address,
		"OPEN",
		maxPagesPerStatus,
		cacheDir,
	);
	const closed = await fetchClosedPositionsMeetInMiddle(
		address,
		maxPagesPerStatus,
		cacheDir,
	);
	const redeemableCountInOpen = open.rows.filter(
		(r) => String(r.status ?? "") === "REDEEMABLE",
	).length;
	// Data API v2 returns all REDEEMABLE rows inside status=OPEN; skip redundant walk unless OPEN was truncated or returned 0 REDEEMABLE rows.
	const redeemable =
		!open.truncated && redeemableCountInOpen > 0
			? {
					rows: [] as PositionRowV2[],
					pages: 0,
					truncated: false,
					skippedCoveredByOpen: true,
				}
			: {
					...(await fetchOpenOrRedeemablePositions(
						address,
						"REDEEMABLE",
						maxPagesPerStatus,
						cacheDir,
					)),
					skippedCoveredByOpen: false,
				};
	const rawAll = [...open.rows, ...closed.rows, ...redeemable.rows];
	const { rows: deduped, duplicateCount } = dedupePositions(rawAll);
	const recon = reconcilePositions(deduped, curve);
	const events = aggregateEvents(deduped);
	const entryPrices = computeEntryPriceBins(deduped);

	// Category breakdown
	const byCat = new Map<
		string,
		{
			events: number;
			tokens: number;
			pnl: number;
			realized: number;
			unrealized: number;
			openCost: number;
		}
	>();
	for (const e of events) {
		const g = byCat.get(e.category) ?? {
			events: 0,
			tokens: 0,
			pnl: 0,
			realized: 0,
			unrealized: 0,
			openCost: 0,
		};
		g.events += 1;
		g.tokens += e.tokenCount;
		g.pnl += e.totalPnl;
		g.realized += e.realizedPnl;
		g.unrealized += e.unrealizedPnl;
		g.openCost += e.openCostUsdc;
		byCat.set(e.category, g);
	}

	const sortedByPnl = [...events].sort((a, b) => b.totalPnl - a.totalPnl);
	const sortedByLoss = [...events].sort((a, b) => a.totalPnl - b.totalPnl);
	const sortedByOpenUnrealLoss = [...events]
		.filter((e) => e.openCount > 0)
		.sort((a, b) => a.unrealizedPnl - b.unrealizedPnl);

	const totalEvPnl = events.reduce((s, e) => s + e.totalPnl, 0);
	const top1 = sortedByPnl[0]?.totalPnl ?? 0;
	const top3 = sortedByPnl.slice(0, 3).reduce((s, e) => s + e.totalPnl, 0);
	const top5 = sortedByPnl.slice(0, 5).reduce((s, e) => s + e.totalPnl, 0);
	const top10 = sortedByPnl.slice(0, 10).reduce((s, e) => s + e.totalPnl, 0);

	const ethicsBlockedEvents = events.filter((e) => e.ethicsBlocked);
	const ethicsBlockedPnl = ethicsBlockedEvents.reduce(
		(s, e) => s + e.totalPnl,
		0,
	);

	// Cross-event matching (primary focus on balthazar, informative on all 3)
	const crossEvent = matchCrossEventPositions(events);

	// Deep per-condition activity/trades audit on top events + worst bag
	const eventsToProbe: EventAggregate[] = [];
	const seenKey = new Set<string>();
	const pushUnique = (e: EventAggregate | undefined) => {
		if (e && !seenKey.has(e.eventKey)) {
			seenKey.add(e.eventKey);
			eventsToProbe.push(e);
		}
	};
	const topLimit = name === "balthazar" ? 12 : name === "0x66E7ce01" ? 8 : 5;
	for (const e of sortedByPnl.slice(0, topLimit)) pushUnique(e);
	if (name === "balthazar") {
		for (const e of sortedByOpenUnrealLoss.slice(0, 3)) pushUnique(e);
		const eventsByKey = new Map(events.map((e) => [e.eventKey, e]));
		for (const m of crossEvent.matches.slice(0, 3)) {
			pushUnique(eventsByKey.get(m.binaryEventKey));
			pushUnique(eventsByKey.get(m.negRiskEventKey));
		}
	}

	const deepExecution: ConditionExecutionStats[] = [];
	for (const ev of eventsToProbe.slice(0, name === "balthazar" ? 15 : 10)) {
		try {
			const ex = await auditEventExecution(address, ev, 6, cacheDir);
			deepExecution.push(ex);
		} catch (err) {
			console.error(
				`[audit] deepExecution failed for ${name}/${ev.eventSlug}:`,
				err instanceof Error ? err.message : String(err),
			);
		}
	}

	const eventsByKey = new Map(events.map((e) => [e.eventKey, e]));
	const peerDiscovery =
		name === "balthazar" && crossEvent.matches.length > 0
			? await discoverCrossEventPeers(
					crossEvent.matches,
					eventsByKey,
					address,
					cacheDir,
				)
			: null;

	return {
		name,
		address,
		fetchMeta: {
			open: {
				rows: open.rows.length,
				pages: open.pages,
				truncated: open.truncated,
			},
			closed: {
				rows: closed.rows.length,
				descPages: closed.descPages,
				ascPages: closed.ascPages,
				descLastRp: closed.descLastRp,
				ascLastRp: closed.ascLastRp,
				overlapped: closed.overlapped,
				truncated: closed.truncated,
			},
			redeemable: {
				rows: redeemable.rows.length,
				pages: redeemable.pages,
				truncated: redeemable.truncated,
				skippedCoveredByOpen: redeemable.skippedCoveredByOpen,
			},
			duplicateCount,
			eventCount: events.length,
		},
		curve,
		reconciliation: recon,
		categories: Object.fromEntries(
			[...byCat.entries()].sort(
				(a, b) => Math.abs(b[1].pnl) - Math.abs(a[1].pnl),
			),
		),
		ethicsExposure: {
			events: ethicsBlockedEvents.length,
			totalPnl: ethicsBlockedPnl,
			topBlocked: ethicsBlockedEvents
				.sort((a, b) => Math.abs(b.totalPnl) - Math.abs(a.totalPnl))
				.slice(0, 8)
				.map((e) => ({
					title: e.eventTitle,
					pnl: e.totalPnl,
					category: e.category,
				})),
		},
		concentration: {
			totalEvPnl,
			top1,
			top3,
			top5,
			top10,
			exTop3: totalEvPnl - top3,
			exTop5: totalEvPnl - top5,
			top10Events: sortedByPnl.slice(0, 10).map((e) => ({
				eventTitle: e.eventTitle,
				eventSlug: e.eventSlug,
				category: e.category,
				isNegRisk: e.isNegRisk,
				tokenCount: e.tokenCount,
				totalPnl: e.totalPnl,
				realizedPnl: e.realizedPnl,
				unrealizedPnl: e.unrealizedPnl,
				openCostUsdc: e.openCostUsdc,
			})),
			worst5Events: sortedByLoss.slice(0, 5).map((e) => ({
				eventTitle: e.eventTitle,
				category: e.category,
				isNegRisk: e.isNegRisk,
				totalPnl: e.totalPnl,
				realizedPnl: e.realizedPnl,
				unrealizedPnl: e.unrealizedPnl,
				openCostUsdc: e.openCostUsdc,
			})),
			worst5OpenBags: sortedByOpenUnrealLoss.slice(0, 5).map((e) => ({
				eventTitle: e.eventTitle,
				category: e.category,
				isNegRisk: e.isNegRisk,
				unrealizedPnl: e.unrealizedPnl,
				realizedPnl: e.realizedPnl,
				totalPnl: e.totalPnl,
				openCostUsdc: e.openCostUsdc,
				openCurrentValue: e.openCurrentValue,
				endDate: e.endDate,
			})),
		},
		entryPrices,
		crossEvent: {
			buckets: crossEvent.buckets,
			matchCount: crossEvent.matches.length,
			topMatches: crossEvent.matches.slice(0, 20),
		},
		deepExecution,
		peerDiscovery,
	};
}

function fmtUsd(v: number): string {
	return `$${v.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
}

function parseFlag(args: string[], flag: string): string | undefined {
	const idx = args.indexOf(flag);
	return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

async function main() {
	const args = process.argv.slice(2);
	const outPath = resolve(parseFlag(args, "--out") ?? DEFAULT_AUDIT_OUTPUT);
	const cacheDir = resolve(
		parseFlag(args, "--cache-dir") ?? DEFAULT_AUDIT_CACHE_DIR,
	);
	const maxPages = Number(parseFlag(args, "--max-pages") ?? "300");
	const only = parseFlag(args, "--only")?.toLowerCase();

	const targets = only
		? TARGET_WALLETS.filter((w) => w.name.toLowerCase() === only)
		: [...TARGET_WALLETS];

	const results = [];
	for (const t of targets) {
		const r = await auditWallet(t.name, t.address, cacheDir, maxPages);
		results.push(r);
		const c = r.curve;
		const rec = r.reconciliation;
		console.log(
			`  Curve: pos_pnl=${fmtUsd(c.positionPnl)} combo=${fmtUsd(c.realizedComboPnl)} unreal=${fmtUsd(c.unrealizedPnl)} sub=${c.subsidySharePct.toFixed(1)}% reb=${c.rebateSharePct.toFixed(1)}% R2=${c.rSquared.toFixed(3)}`,
		);
		console.log(
			`  H1=${fmtUsd(c.h1Pnl)} (Sh=${c.h1SharpeAnn.toFixed(2)}) | H2=${fmtUsd(c.h2Pnl)} (Sh=${c.h2SharpeAnn.toFixed(2)}, Pos=${c.h2PosDayPct.toFixed(1)}%)`,
		);
		console.log(
			`  DD pos_pnl: ${fmtUsd(c.ddPositionPnl.maxDdUsd)} (${c.ddPositionPnl.maxDdPctOfPeak.toFixed(1)}% peak / ${c.ddPositionPnl.maxDdPctOfFinal.toFixed(1)}% final) | DD econ: ${c.ddEconomicPnl.maxDdPctOfPeak.toFixed(1)}% | DD trade: ${c.ddTradePnl.maxDdPctOfPeak.toFixed(1)}% | DD real: ${c.ddRealizedPnl.maxDdPctOfPeak.toFixed(1)}%`,
		);
		console.log(
			`  Recon: dedup=${rec.dedupedTokens} (dups=${r.fetchMeta.duplicateCount}, trunc=${r.fetchMeta.open.truncated || r.fetchMeta.closed.truncated || r.fetchMeta.redeemable.truncated}) sumTotal=${fmtUsd(rec.sumTotalPnl)} vs pos_pnl=${fmtUsd(rec.curvePositionPnl)} diff=${fmtUsd(rec.diffVsPositionPnl)} (${rec.diffPctVsPositionPnl.toFixed(2)}%) exCombo=${fmtUsd(rec.diffExCombo)}`,
		);
		console.log(
			`  NegRisk: ${rec.negRiskCount}/${rec.dedupedTokens} tokens pnl=${fmtUsd(rec.negRiskPnl)} (${rec.negRiskShareOfPnlPct.toFixed(1)}%) | NonNR pnl=${fmtUsd(rec.nonNegRiskPnl)} (${rec.nonNegRiskShareOfPnlPct.toFixed(1)}%) | OpenCost=${fmtUsd(rec.openCostUsdc)}`,
		);
		console.log(
			`  CrossEvent: matched=${r.crossEvent.matchCount} pairs (${r.crossEvent.buckets.crossEventBinNr.events} ev, ${fmtUsd(r.crossEvent.buckets.crossEventBinNr.pnl)}) | standaloneNR=${r.crossEvent.buckets.standaloneNegRisk.events} ev (${fmtUsd(r.crossEvent.buckets.standaloneNegRisk.pnl)}) | standaloneBin=${r.crossEvent.buckets.standaloneBinary.events} ev (${fmtUsd(r.crossEvent.buckets.standaloneBinary.pnl)})`,
		);
	}

	const report = {
		generatedAt: new Date().toISOString(),
		wallets: results,
	};
	mkdirSync(dirname(outPath), { recursive: true });
	writeFileSync(outPath, JSON.stringify(report, null, 2));
	console.log(`\nSaved full-book audit report -> ${outPath}`);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
