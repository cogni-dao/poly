// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/kalshi-earnings/kalshi-client.ts
 * Purpose: Strictly read-only Kalshi REST API, Kalshi WS v2 (orderbook_delta + trade), and SEC EDGAR submissions client with disk caching and rate limiting.
 * Scope: I/O layer under scripts/quant/kalshi-earnings/ only; never called by pure planner/selector/guard modules.
 * Invariants:
 *   - READ_ONLY_GET — NEVER sends POST/PUT/DELETE/PATCH to Kalshi or SEC EDGAR.
 *   - ZERO_SECRET_LOGS — never prints API keys, PEM secrets, signatures, or auth headers.
 *   - BOUNDED_IO — rate-limited concurrency, HTTP 429 exponential backoff honoring Retry-After, and 1 MiB WS frame cap.
 * Side-effects: Performs outbound HTTPS/WSS GET requests and writes cached JSON files under cacheDir.
 * Links: https://poly.cognidao.org/work/items/spike.5037, https://poly.cognidao.org/knowledge/kalshi-market-data-grant
 * @internal
 */

import { constants, createHash, createSign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { EdgarFilingStamp } from "./calendar";

export const DEFAULT_KALSHI_REST_URL =
	"https://api.elections.kalshi.com/trade-api/v2";
export const DEFAULT_KALSHI_WS_URL =
	"wss://api.elections.kalshi.com/trade-api/ws/v2";
export const DEFAULT_EARNINGS_CACHE_DIR = resolve(
	process.cwd(),
	".context/tmp/kalshi-earnings-cache",
);
const SEC_USER_AGENT = "CogniPolyResearch research@cognidao.org";
const MAX_WS_FRAME_BYTES = 1_048_576;

export interface KalshiReadCredentials {
	readonly apiKey: string;
	readonly apiSecretPem: string;
}

export interface KalshiSeriesRow {
	readonly ticker: string;
	readonly title?: string;
	readonly category?: string;
	readonly fee_type?: string;
	readonly fee_multiplier?: number;
}

export interface KalshiMarketRow {
	readonly ticker: string;
	readonly event_ticker: string;
	readonly series_ticker?: string;
	readonly title?: string;
	readonly status?: string;
	readonly market_type?: string;
	readonly result?: string;
	readonly open_time?: string;
	readonly close_time?: string;
	readonly expected_expiration_time?: string;
	readonly occurrence_datetime?: string;
	readonly settlement_ts?: string;
	readonly yes_sub_title?: string;
	readonly no_sub_title?: string;
	readonly custom_strike?: Readonly<Record<string, unknown>>;
	readonly rules_primary?: string;
	readonly yes_bid_dollars?: string;
	readonly yes_ask_dollars?: string;
	readonly no_bid_dollars?: string;
	readonly no_ask_dollars?: string;
	readonly volume_fp?: string;
	readonly open_interest_fp?: string;
}

export interface KalshiEventRow {
	readonly event_ticker: string;
	readonly series_ticker?: string;
	readonly title?: string;
	readonly sub_title?: string;
	readonly markets?: readonly KalshiMarketRow[];
}

export interface KalshiTradeRow {
	readonly trade_id: string;
	readonly ticker: string;
	readonly created_time: string;
	readonly count_fp?: string;
	readonly count?: number;
	readonly yes_price_dollars?: string;
	readonly no_price_dollars?: string;
	readonly taker_side?: string;
	readonly is_block_trade?: boolean;
}

export interface KalshiCandleRow {
	readonly end_period_ts: number;
	readonly volume?: string | number;
	readonly volume_fp?: string | number;
	readonly yes_bid?: {
		readonly close?: string | number | null;
		readonly close_dollars?: string | number | null;
	};
	readonly yes_ask?: {
		readonly close?: string | number | null;
		readonly close_dollars?: string | number | null;
	};
	readonly price?: {
		readonly close?: string | number | null;
		readonly close_dollars?: string | number | null;
	};
}

export interface KalshiOrderbookFp {
	readonly yes_dollars?: readonly (readonly [string, string])[];
	readonly no_dollars?: readonly (readonly [string, string])[];
	readonly yes_dollars_fp?: readonly (readonly [string, string])[];
	readonly no_dollars_fp?: readonly (readonly [string, string])[];
}

function normalizePem(raw: string): string {
	let cleaned = raw.trim();
	if (
		(cleaned.startsWith('"') && cleaned.endsWith('"')) ||
		(cleaned.startsWith("'") && cleaned.endsWith("'"))
	) {
		cleaned = cleaned.slice(1, -1).trim();
	}
	return cleaned
		.replace(/\\r\\n/g, "\n")
		.replace(/\\n/g, "\n")
		.replace(/\r\n/g, "\n");
}

function parseEnvFileCredentials(
	envPath: string,
): KalshiReadCredentials | null {
	if (!existsSync(envPath)) return null;
	const text = readFileSync(envPath, "utf8");
	const keyMatch = text.match(/^KALSHI_API_KEY=(.*)$/m);
	const apiKey = keyMatch?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "";
	const secIdx = text.indexOf("KALSHI_API_SECRET=");
	if (!apiKey || secIdx < 0) return null;
	const rest = text.slice(secIdx + "KALSHI_API_SECRET=".length);
	let apiSecret = "";
	if (rest.startsWith('"')) {
		const end = rest.indexOf('"', 1);
		apiSecret = end > 1 ? rest.slice(1, end) : "";
	} else if (rest.startsWith("'")) {
		const end = rest.indexOf("'", 1);
		apiSecret = end > 1 ? rest.slice(1, end) : "";
	} else {
		apiSecret = rest.split("\n")[0]?.trim() ?? "";
	}
	const pem = normalizePem(apiSecret);
	if (!pem.startsWith("-----BEGIN")) return null;
	return { apiKey, apiSecretPem: pem };
}

export function loadOptionalKalshiReadCredentials(): KalshiReadCredentials | null {
	const envKey = process.env.KALSHI_API_KEY?.trim();
	const envSecret = process.env.KALSHI_API_SECRET?.trim();
	if (envKey && envSecret) {
		const pem = normalizePem(envSecret);
		if (pem.startsWith("-----BEGIN")) {
			return { apiKey: envKey, apiSecretPem: pem };
		}
	}
	try {
		return parseEnvFileCredentials(resolve(process.cwd(), ".env.local"));
	} catch {
		// Node --permission sandboxes forbid reading .env.local; fall back to unauthenticated public GET.
		return null;
	}
}

export function loadKalshiReadCredentials(): KalshiReadCredentials {
	const creds = loadOptionalKalshiReadCredentials();
	if (creds) return creds;
	throw new Error("kalshi_read_credentials_missing");
}

export function signKalshiGet(
	creds: KalshiReadCredentials,
	timestampMs: string,
	pathname: string,
): Record<string, string> {
	const signer = createSign("RSA-SHA256");
	signer.update(`${timestampMs}GET${pathname}`);
	const signature = signer.sign(
		{
			key: creds.apiSecretPem,
			padding: constants.RSA_PKCS1_PSS_PADDING,
			saltLength: 32,
		},
		"base64",
	);
	return {
		"KALSHI-ACCESS-KEY": creds.apiKey,
		"KALSHI-ACCESS-TIMESTAMP": timestampMs,
		"KALSHI-ACCESS-SIGNATURE": signature,
		Accept: "application/json",
	};
}

function cacheFilePath(
	cacheDir: string,
	namespace: string,
	key: string,
): string {
	const hash = createHash("sha256").update(key).digest("hex").slice(0, 24);
	return join(cacheDir, namespace, `${hash}.json`);
}

function readJsonCache<T>(path: string, ttlMs: number): T | null {
	if (!existsSync(path)) return null;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as {
			savedAtMs: number;
			data: T;
		};
		if (
			raw &&
			typeof raw.savedAtMs === "number" &&
			Date.now() - raw.savedAtMs <= ttlMs
		) {
			return raw.data;
		}
	} catch {
		return null;
	}
	return null;
}

function writeJsonCache(path: string, data: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify({ savedAtMs: Date.now(), data }), "utf8");
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

class SimpleRateLimiter {
	private nextAllowedMs = 0;
	private currentIntervalMs: number;
	private readonly floorIntervalMs: number;
	private readonly maxIntervalMs: number;
	private readonly stepUpMs: number;
	private readonly stepDownMs: number;
	private readonly recoverEveryOk: number;
	private readonly debounceMs: number;
	private lastThrottleMs = 0;
	private rateLimitHits = 0;
	private consecutiveOk = 0;

	constructor(
		floorIntervalMs: number,
		options?: {
			readonly maxIntervalMs?: number;
			readonly stepUpMs?: number;
			readonly stepDownMs?: number;
			readonly recoverEveryOk?: number;
			readonly debounceMs?: number;
		},
	) {
		this.floorIntervalMs = Math.max(0, floorIntervalMs);
		this.currentIntervalMs = this.floorIntervalMs;
		this.maxIntervalMs = options?.maxIntervalMs ?? 600;
		this.stepUpMs = options?.stepUpMs ?? 40;
		this.stepDownMs = options?.stepDownMs ?? 15;
		this.recoverEveryOk = options?.recoverEveryOk ?? 25;
		this.debounceMs = options?.debounceMs ?? 2_000;
	}

	async acquire(): Promise<void> {
		const now = Date.now();
		const waitMs = Math.max(0, this.nextAllowedMs - now);
		this.nextAllowedMs =
			Math.max(now, this.nextAllowedMs) + this.currentIntervalMs;
		if (waitMs > 0) await sleep(waitMs);
	}

	pauseFor(waitMs: number): void {
		if (!Number.isFinite(waitMs) || waitMs <= 0) return;
		this.nextAllowedMs = Math.max(this.nextAllowedMs, Date.now() + waitMs);
	}

	recordStatus(status: number): void {
		if (status === 429) {
			const now = Date.now();
			this.rateLimitHits += 1;
			this.consecutiveOk = 0;
			// Debounce interval bumps so concurrent workers in one 429 wave cannot multiply backoff.
			if (now - this.lastThrottleMs >= this.debounceMs) {
				this.currentIntervalMs = Math.min(
					this.maxIntervalMs,
					this.currentIntervalMs + this.stepUpMs,
				);
				this.lastThrottleMs = now;
			}
		} else if (status >= 200 && status < 300) {
			this.consecutiveOk += 1;
			if (this.consecutiveOk >= this.recoverEveryOk) {
				this.consecutiveOk = 0;
				this.currentIntervalMs = Math.max(
					this.floorIntervalMs,
					this.currentIntervalMs - this.stepDownMs,
				);
			}
		}
	}

	getStats(): {
		readonly currentIntervalMs: number;
		readonly rateLimitHits: number;
	} {
		return {
			currentIntervalMs: this.currentIntervalMs,
			rateLimitHits: this.rateLimitHits,
		};
	}
}

export class KalshiReadOnlyClient {
	private readonly metaLimiter: SimpleRateLimiter;
	private readonly histTradesLimiter: SimpleRateLimiter;
	private readonly edgarLimiter = new SimpleRateLimiter(210);
	private readonly baseUrl: string;
	private readonly cacheDir: string;
	private readonly disableCache: boolean;

	constructor(
		private readonly creds: KalshiReadCredentials | null,
		options?: {
			readonly baseUrl?: string;
			readonly cacheDir?: string;
			readonly minIntervalMs?: number;
			readonly disableCache?: boolean;
		},
	) {
		this.baseUrl = options?.baseUrl ?? DEFAULT_KALSHI_REST_URL;
		this.cacheDir = options?.cacheDir ?? DEFAULT_EARNINGS_CACHE_DIR;
		this.disableCache = options?.disableCache ?? false;
		// Empirical EU unauth Kalshi buckets:
		//   /historical/trades -> fast bucket (~20-30 req/s sustained)
		//   /markets/trades, /markets, /historical/markets, /markets/candlesticks, /events -> tight bucket (~3 req/s)
		this.metaLimiter = this.creds
			? new SimpleRateLimiter(options?.minIntervalMs ?? 15, {
					maxIntervalMs: 200,
					stepUpMs: 20,
					stepDownMs: 5,
					recoverEveryOk: 25,
					debounceMs: 2_000,
				})
			: new SimpleRateLimiter(420, {
					maxIntervalMs: 550,
					stepUpMs: 30,
					stepDownMs: 15,
					recoverEveryOk: 20,
					debounceMs: 2_000,
				});
		this.histTradesLimiter = this.creds
			? new SimpleRateLimiter(options?.minIntervalMs ?? 12, {
					maxIntervalMs: 120,
					stepUpMs: 15,
					stepDownMs: 5,
					recoverEveryOk: 40,
					debounceMs: 2_000,
				})
			: new SimpleRateLimiter(58, {
					maxIntervalMs: 140,
					stepUpMs: 15,
					stepDownMs: 5,
					recoverEveryOk: 40,
					debounceMs: 2_000,
				});
	}

	getLimiterStats(): {
		readonly meta: {
			readonly currentIntervalMs: number;
			readonly rateLimitHits: number;
		};
		readonly histTrades: {
			readonly currentIntervalMs: number;
			readonly rateLimitHits: number;
		};
	} {
		return {
			meta: this.metaLimiter.getStats(),
			histTrades: this.histTradesLimiter.getStats(),
		};
	}

	async getJson<T>(
		pathWithQuery: string,
		options?: {
			readonly namespace?: string;
			readonly ttlMs?: number;
			readonly bypassCache?: boolean;
			readonly allow404Null?: boolean;
		},
	): Promise<T | null> {
		const ns = options?.namespace ?? "kalshi";
		const ttlMs = options?.ttlMs ?? 7 * 86_400_000;
		const useCache = !this.disableCache && !options?.bypassCache;
		const cpath = cacheFilePath(this.cacheDir, ns, pathWithQuery);
		if (useCache) {
			const cached = readJsonCache<T>(cpath, ttlMs);
			if (cached !== null) return cached;
		}
		// Route ONLY /historical/trades to the fast bucket; /markets/trades shares metaLimiter.
		const bucketLimiter = pathWithQuery.startsWith("/historical/trades")
			? this.histTradesLimiter
			: this.metaLimiter;
		const url = new URL(`${this.baseUrl}${pathWithQuery}`);
		let backoffMs = 500;
		let lastStatus = 0;
		for (let attempt = 0; attempt < 10; attempt++) {
			await bucketLimiter.acquire();
			const headers: Record<string, string> = this.creds
				? signKalshiGet(this.creds, Date.now().toString(), url.pathname)
				: { Accept: "application/json" };
			let res: Response;
			try {
				res = await fetch(url, {
					method: "GET",
					headers,
					signal: AbortSignal.timeout(20_000),
				});
			} catch (err) {
				if (attempt === 9) throw err;
				bucketLimiter.pauseFor(Math.min(30_000, backoffMs));
				await sleep(Math.min(30_000, backoffMs));
				backoffMs = Math.min(30_000, backoffMs * 2);
				continue;
			}
			lastStatus = res.status;
			bucketLimiter.recordStatus(res.status);
			if (res.status === 404 && options?.allow404Null) {
				return null;
			}
			if (res.status === 429 || res.status >= 500) {
				const retryRaw = res.headers.get("retry-after");
				const retrySec = retryRaw ? Number(retryRaw) : Number.NaN;
				const waitMs = Number.isFinite(retrySec)
					? Math.min(30_000, Math.max(500, retrySec * 1_000))
					: Math.min(30_000, backoffMs);
				backoffMs = Math.min(30_000, backoffMs * 2);
				// Cap global bucket pause so one deep retry never stalls all concurrent workers for 8-30s.
				const globalPauseCapMs =
					bucketLimiter === this.histTradesLimiter ? 1_000 : 1_500;
				bucketLimiter.pauseFor(Math.min(globalPauseCapMs, waitMs));
				await res.body?.cancel().catch(() => {});
				await sleep(waitMs);
				continue;
			}
			if (!res.ok) {
				await res.body?.cancel().catch(() => {});
				throw new Error(`kalshi_get_failed:${res.status}:${url.pathname}`);
			}
			const json = (await res.json()) as T;
			if (useCache) {
				writeJsonCache(cpath, json);
			}
			return json;
		}
		throw new Error(`kalshi_get_exhausted:${lastStatus}:${url.pathname}`);
	}

	async getHistoricalCutoffMs(): Promise<number> {
		const fallback = Date.parse("2026-11-23T00:00:00Z");
		try {
			const res = await this.getJson<{
				market_settled_ts?: string;
				trades_created_ts?: string;
			}>("/historical/cutoff", {
				namespace: "cutoff",
				ttlMs: 3_600_000,
				allow404Null: true,
			});
			const raw = res?.trades_created_ts ?? res?.market_settled_ts;
			if (typeof raw === "string") {
				const parsed = Date.parse(raw);
				if (Number.isFinite(parsed)) return parsed;
			}
		} catch {
			// Fall back to known historical cutoff.
		}
		return fallback;
	}

	async listEarningsMentionSeries(): Promise<KalshiSeriesRow[]> {
		const out: KalshiSeriesRow[] = [];
		let cursor = "";
		for (let page = 0; page < 10; page++) {
			const q = `/series?category=Mentions&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
			const res = await this.getJson<{
				series?: KalshiSeriesRow[];
				cursor?: string;
			}>(q, { namespace: "series", ttlMs: 86_400_000 });
			for (const s of res?.series ?? []) {
				if (s.ticker?.startsWith("KXEARNINGSMENTION")) out.push(s);
			}
			cursor = res?.cursor ?? "";
			if (!cursor) break;
		}
		return out.sort((a, b) => a.ticker.localeCompare(b.ticker));
	}

	async listOpenEventsForSeries(
		seriesTicker: string,
	): Promise<KalshiEventRow[]> {
		const res = await this.getJson<{ events?: KalshiEventRow[] }>(
			`/events?series_ticker=${encodeURIComponent(seriesTicker)}&status=open&with_nested_markets=true&limit=50`,
			{ namespace: "open-events", ttlMs: 300_000 },
		);
		return res?.events ?? [];
	}

	async listAllSettledMarketsForSeries(
		seriesTicker: string,
	): Promise<KalshiMarketRow[]> {
		const byTicker = new Map<string, KalshiMarketRow>();
		// Live endpoint covers markets settled after historical cutoff.
		let cursor = "";
		for (let page = 0; page < 10; page++) {
			const q = `/markets?series_ticker=${encodeURIComponent(seriesTicker)}&status=settled&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
			const res = await this.getJson<{
				markets?: KalshiMarketRow[];
				cursor?: string;
			}>(q, { namespace: "settled-markets", ttlMs: 7 * 86_400_000 });
			for (const m of res?.markets ?? []) {
				if (m.ticker) byTicker.set(m.ticker, m);
			}
			cursor = res?.cursor ?? "";
			if (!cursor) break;
		}
		// Historical endpoint covers finalized markets archived before cutoff.
		cursor = "";
		for (let page = 0; page < 10; page++) {
			const q = `/historical/markets?series_ticker=${encodeURIComponent(seriesTicker)}&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
			const res = await this.getJson<{
				markets?: KalshiMarketRow[];
				cursor?: string;
			}>(q, {
				namespace: "historical-markets",
				ttlMs: 30 * 86_400_000,
				allow404Null: true,
			});
			for (const m of res?.markets ?? []) {
				if (m.ticker && !byTicker.has(m.ticker)) byTicker.set(m.ticker, m);
			}
			cursor = res?.cursor ?? "";
			if (!cursor) break;
		}
		return [...byTicker.values()];
	}

	async listTradesForMarket(
		ticker: string,
		isHistorical: boolean,
		maxPages = 5,
		allowOppositeFallback = true,
	): Promise<KalshiTradeRow[]> {
		const endpoint = isHistorical ? "/historical/trades" : "/markets/trades";
		const out: KalshiTradeRow[] = [];
		const seen = new Set<string>();
		let cursor = "";
		for (let page = 0; page < maxPages; page++) {
			const q = `${endpoint}?ticker=${encodeURIComponent(ticker)}&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
			const res = await this.getJson<{
				trades?: KalshiTradeRow[];
				cursor?: string;
			}>(q, {
				namespace: isHistorical ? "hist-trades" : "live-trades",
				ttlMs: 30 * 86_400_000,
				allow404Null: true,
			});
			for (const t of res?.trades ?? []) {
				if (t.trade_id && !seen.has(t.trade_id)) {
					seen.add(t.trade_id);
					out.push(t);
				}
			}
			cursor = res?.cursor ?? "";
			if (!cursor) break;
		}
		// Fallback to opposite endpoint only when requested (markets near cutoff date).
		if (allowOppositeFallback && out.length === 0) {
			const altEndpoint = isHistorical
				? "/markets/trades"
				: "/historical/trades";
			const res = await this.getJson<{ trades?: KalshiTradeRow[] }>(
				`${altEndpoint}?ticker=${encodeURIComponent(ticker)}&limit=1000`,
				{
					namespace: isHistorical ? "live-trades" : "hist-trades",
					ttlMs: 30 * 86_400_000,
					allow404Null: true,
				},
			);
			for (const t of res?.trades ?? []) {
				if (t.trade_id && !seen.has(t.trade_id)) {
					seen.add(t.trade_id);
					out.push(t);
				}
			}
		}
		return out;
	}

	async getBatchCandlesticks(
		tickers: readonly string[],
		startTsSec: number,
		endTsSec: number,
	): Promise<Map<string, KalshiCandleRow[]>> {
		const out = new Map<string, KalshiCandleRow[]>();
		const chunkSize = 35;
		const sTs = Math.floor(startTsSec);
		const eTs = Math.floor(endTsSec);
		for (let i = 0; i < tickers.length; i += chunkSize) {
			const chunk = tickers.slice(i, i + chunkSize);
			if (chunk.length === 0) continue;
			const encoded = chunk.map((t) => encodeURIComponent(t)).join(",");
			const path = `/markets/candlesticks?market_tickers=${encoded}&start_ts=${sTs}&end_ts=${eTs}&period_interval=60`;
			const res = await this.getJson<{
				markets?: Array<{
					market_ticker?: string;
					candlesticks?: KalshiCandleRow[];
				}>;
			}>(path, {
				namespace: "batch-candles",
				ttlMs: 30 * 86_400_000,
				allow404Null: true,
			});
			for (const row of res?.markets ?? []) {
				if (row.market_ticker && Array.isArray(row.candlesticks)) {
					out.set(row.market_ticker, row.candlesticks);
				}
			}
		}
		return out;
	}

	async getCandlesticks(
		seriesTicker: string,
		ticker: string,
		startTsSec: number,
		endTsSec: number,
		isHistorical: boolean,
	): Promise<KalshiCandleRow[]> {
		const path = isHistorical
			? `/historical/markets/${encodeURIComponent(ticker)}/candlesticks?start_ts=${Math.floor(startTsSec)}&end_ts=${Math.floor(endTsSec)}&period_interval=60`
			: `/series/${encodeURIComponent(seriesTicker)}/markets/${encodeURIComponent(ticker)}/candlesticks?start_ts=${Math.floor(startTsSec)}&end_ts=${Math.floor(endTsSec)}&period_interval=60`;
		const res = await this.getJson<{ candlesticks?: KalshiCandleRow[] }>(path, {
			namespace: isHistorical ? "hist-candles" : "live-candles",
			ttlMs: 30 * 86_400_000,
			allow404Null: true,
		});
		return res?.candlesticks ?? [];
	}

	async getOrderbook(ticker: string): Promise<KalshiOrderbookFp | null> {
		const res = await this.getJson<{
			orderbook_fp?: KalshiOrderbookFp;
			orderbook?: KalshiOrderbookFp;
		}>(`/markets/${encodeURIComponent(ticker)}/orderbook`, {
			namespace: "orderbooks",
			bypassCache: true,
			allow404Null: true,
		});
		return res?.orderbook_fp ?? res?.orderbook ?? null;
	}

	async loadSecTickerToCikMap(): Promise<Map<string, string>> {
		const cpath = cacheFilePath(this.cacheDir, "edgar", "company_tickers.json");
		let raw = this.disableCache
			? null
			: readJsonCache<Record<string, { cik_str: number; ticker: string }>>(
					cpath,
					7 * 86_400_000,
				);
		if (!raw) {
			await this.edgarLimiter.acquire();
			const res = await fetch(
				"https://www.sec.gov/files/company_tickers.json",
				{
					method: "GET",
					headers: { "User-Agent": SEC_USER_AGENT, Accept: "application/json" },
					signal: AbortSignal.timeout(20_000),
				},
			);
			if (!res.ok) {
				throw new Error(`sec_company_tickers_failed:${res.status}`);
			}
			raw = (await res.json()) as Record<
				string,
				{ cik_str: number; ticker: string }
			>;
			if (!this.disableCache) writeJsonCache(cpath, raw);
		}
		const map = new Map<string, string>();
		for (const row of Object.values(raw)) {
			if (row?.ticker && Number.isInteger(row.cik_str)) {
				map.set(
					row.ticker.toUpperCase(),
					String(row.cik_str).padStart(10, "0"),
				);
			}
		}
		return map;
	}

	async getEdgarEarningsFilings(
		cik10: string,
		ttlMs = 3 * 86_400_000,
	): Promise<EdgarFilingStamp[]> {
		const key = `submissions/CIK${cik10}.json`;
		const cpath = cacheFilePath(this.cacheDir, "edgar", key);
		let cached = this.disableCache
			? null
			: readJsonCache<EdgarFilingStamp[]>(cpath, ttlMs);
		if (cached) return cached;
		await this.edgarLimiter.acquire();
		const res = await fetch(`https://data.sec.gov/${key}`, {
			method: "GET",
			headers: { "User-Agent": SEC_USER_AGENT, Accept: "application/json" },
			signal: AbortSignal.timeout(20_000),
		});
		if (!res.ok) {
			await res.body?.cancel().catch(() => {});
			return [];
		}
		const json = (await res.json()) as {
			filings?: {
				recent?: {
					form?: string[];
					acceptanceDateTime?: string[];
					items?: Array<string[] | string>;
					accessionNumber?: string[];
				};
			};
		};
		const recent = json.filings?.recent;
		const forms = recent?.form ?? [];
		const accepts = recent?.acceptanceDateTime ?? [];
		const itemsArr = recent?.items ?? [];
		const accessions = recent?.accessionNumber ?? [];
		const out: EdgarFilingStamp[] = [];
		for (let i = 0; i < forms.length; i++) {
			const form = forms[i] ?? "";
			const upper = form.toUpperCase();
			if (
				upper !== "8-K" &&
				upper !== "8-K/A" &&
				upper !== "6-K" &&
				upper !== "6-K/A"
			) {
				continue;
			}
			const accMs = Date.parse(accepts[i] ?? "");
			if (!Number.isFinite(accMs)) continue;
			const rawItems = itemsArr[i];
			const items = Array.isArray(rawItems)
				? rawItems.map(String)
				: typeof rawItems === "string" && rawItems.length > 0
					? rawItems.split(",").map((s) => s.trim())
					: [];
			out.push({
				form: upper,
				acceptanceMs: accMs,
				items,
				accessionNumber: accessions[i],
			});
		}
		cached = out;
		if (!this.disableCache) writeJsonCache(cpath, cached);
		return cached;
	}
}

const OB_PRICE_SCALE = 10_000;
const OB_SIZE_EPS = 1e-9;

function parseObTick(raw: unknown, isCents: boolean): number | null {
	const v =
		typeof raw === "number"
			? raw
			: typeof raw === "string" && raw.trim()
				? Number(raw.trim())
				: Number.NaN;
	if (!Number.isFinite(v)) return null;
	const dollars = isCents ? v / 100 : v;
	if (!(dollars > 0 && dollars < 1)) return null;
	const tick = Math.round(dollars * OB_PRICE_SCALE);
	return tick >= 1 && tick <= 9_999 ? tick : null;
}

function parseObQty(raw: unknown): number | null {
	const v =
		typeof raw === "number"
			? raw
			: typeof raw === "string" && raw.trim()
				? Number(raw.trim())
				: Number.NaN;
	return Number.isFinite(v) && v >= 0 ? v : null;
}

/**
 * Self-contained bounded integer-tick Kalshi WS v2 orderbook (`PRICE_SCALE = 10_000`)
 * avoiding cross-package imports so `sandbox_bundle_research.mjs` can bundle the shadow CLI.
 */
export class LiveKalshiOrderbook {
	private yesBids = new Map<number, number>();
	private noBids = new Map<number, number>();
	private snapshotReceived = false;

	constructor(private readonly maxLevels = 100) {}

	private applyLevel(
		levels: Map<number, number>,
		tick: number,
		qty: number,
	): void {
		if (qty <= OB_SIZE_EPS) {
			levels.delete(tick);
			return;
		}
		if (levels.has(tick) || levels.size < this.maxLevels) {
			levels.set(tick, qty);
			return;
		}
		let floorTick = Number.POSITIVE_INFINITY;
		for (const k of levels.keys()) {
			if (k < floorTick) floorTick = k;
		}
		if (tick <= floorTick) return;
		levels.delete(floorTick);
		levels.set(tick, qty);
	}

	private extractSide(
		msg: Readonly<Record<string, unknown>>,
		side: "yes" | "no",
	): Array<readonly [number, number]> {
		const keys: Array<readonly [string, boolean]> = [
			[`${side}_dollars_fp`, false],
			[`${side}_dollars`, false],
			[side, true],
		];
		for (const [key, isCents] of keys) {
			const raw = msg[key];
			if (!Array.isArray(raw)) continue;
			const out: Array<readonly [number, number]> = [];
			for (const entry of raw) {
				if (!Array.isArray(entry) || entry.length !== 2) continue;
				const tick = parseObTick(entry[0], isCents);
				const qty = parseObQty(entry[1]);
				if (tick !== null && qty !== null && qty > OB_SIZE_EPS) {
					out.push([tick, qty]);
				}
			}
			return out;
		}
		return [];
	}

	applySnapshot(msg: Readonly<Record<string, unknown>>): void {
		const nextYes = new Map<number, number>();
		const nextNo = new Map<number, number>();
		for (const [tick, qty] of this.extractSide(msg, "yes")) {
			this.applyLevel(nextYes, tick, qty);
		}
		for (const [tick, qty] of this.extractSide(msg, "no")) {
			this.applyLevel(nextNo, tick, qty);
		}
		this.yesBids = nextYes;
		this.noBids = nextNo;
		this.snapshotReceived = true;
	}

	applyDelta(msg: Readonly<Record<string, unknown>>): boolean {
		if (!this.snapshotReceived) return false;
		const side = msg.side;
		if (side !== "yes" && side !== "no") return true;
		const tick =
			msg.price_dollars !== null && msg.price_dollars !== undefined
				? parseObTick(msg.price_dollars, false)
				: parseObTick(msg.price, true);
		const deltaRaw =
			msg.delta_fp !== null && msg.delta_fp !== undefined
				? msg.delta_fp
				: msg.delta;
		const delta =
			typeof deltaRaw === "number"
				? deltaRaw
				: typeof deltaRaw === "string" && deltaRaw.trim()
					? Number(deltaRaw.trim())
					: Number.NaN;
		if (tick === null || !Number.isFinite(delta)) return true;
		const levels = side === "yes" ? this.yesBids : this.noBids;
		this.applyLevel(levels, tick, (levels.get(tick) ?? 0) + delta);
		return true;
	}

	topOfBook(): {
		readonly bestBid: number;
		readonly bestAsk: number;
		readonly spreadCents: number;
	} | null {
		if (
			!this.snapshotReceived ||
			this.yesBids.size === 0 ||
			this.noBids.size === 0
		) {
			return null;
		}
		let bestYes = Number.NEGATIVE_INFINITY;
		for (const k of this.yesBids.keys()) if (k > bestYes) bestYes = k;
		let bestNo = Number.NEGATIVE_INFINITY;
		for (const k of this.noBids.keys()) if (k > bestNo) bestNo = k;
		const yesBid = bestYes / OB_PRICE_SCALE;
		const yesAsk = (OB_PRICE_SCALE - bestNo) / OB_PRICE_SCALE;
		if (!(yesBid > 0 && yesBid < yesAsk && yesAsk < 1)) return null;
		return {
			bestBid: Math.round(yesBid * 10_000) / 10_000,
			bestAsk: Math.round(yesAsk * 10_000) / 10_000,
			spreadCents: Math.round((yesAsk - yesBid) * 100 * 10_000) / 10_000,
		};
	}
}

export interface KalshiWsStreamMessage {
	readonly type: string;
	readonly sid: number | null;
	readonly seq: number | null;
	readonly receiptTimeMs: number;
	readonly msg: Readonly<Record<string, unknown>>;
}

export function openReadOnlyKalshiWs(args: {
	readonly creds: KalshiReadCredentials;
	readonly marketTickers: readonly string[];
	readonly onMessage: (frame: KalshiWsStreamMessage) => void;
	readonly onError?: (errCode: string) => void;
	readonly wsUrl?: string;
}): { close: () => void } {
	const wsUrl = args.wsUrl ?? DEFAULT_KALSHI_WS_URL;
	const headers = signKalshiGet(
		args.creds,
		Date.now().toString(),
		"/trade-api/ws/v2",
	);
	const WsCtor = globalThis.WebSocket as unknown as new (
		url: string,
		init: { headers: Record<string, string> },
	) => WebSocket;
	const ws = new WsCtor(wsUrl, { headers });
	const decoder = new TextDecoder();

	ws.addEventListener("open", () => {
		const chunkSize = 100;
		for (let i = 0; i < args.marketTickers.length; i += chunkSize) {
			const batch = args.marketTickers.slice(i, i + chunkSize);
			ws.send(
				JSON.stringify({
					id: Math.floor(i / chunkSize) + 1,
					cmd: "subscribe",
					params: {
						channels: ["orderbook_delta", "trade"],
						market_tickers: batch,
					},
				}),
			);
		}
	});
	ws.addEventListener("message", (event: MessageEvent) => {
		const receiptTimeMs = Date.now();
		let text = "";
		if (typeof event.data === "string") {
			if (event.data.length > MAX_WS_FRAME_BYTES) return;
			text = event.data;
		} else if (event.data instanceof ArrayBuffer) {
			if (event.data.byteLength > MAX_WS_FRAME_BYTES) return;
			text = decoder.decode(event.data);
		} else {
			return;
		}
		try {
			const parsed = JSON.parse(text) as {
				type?: unknown;
				sid?: unknown;
				seq?: unknown;
				msg?: Readonly<Record<string, unknown>>;
			};
			if (typeof parsed.type !== "string") return;
			args.onMessage({
				type: parsed.type,
				sid: typeof parsed.sid === "number" ? parsed.sid : null,
				seq: typeof parsed.seq === "number" ? parsed.seq : null,
				receiptTimeMs,
				msg: parsed.msg && typeof parsed.msg === "object" ? parsed.msg : {},
			});
		} catch {
			args.onError?.("ws_json_parse_error");
		}
	});
	ws.addEventListener("error", () => {
		args.onError?.("ws_socket_error");
	});
	return {
		close: () => {
			try {
				ws.close();
			} catch {
				// ignore close race
			}
		},
	};
}
