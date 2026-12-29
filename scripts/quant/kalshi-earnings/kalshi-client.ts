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
	readonly yes_bid?: { readonly close?: string | number | null };
	readonly yes_ask?: { readonly close?: string | number | null };
	readonly price?: { readonly close?: string | number | null };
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

export function loadKalshiReadCredentials(): KalshiReadCredentials {
	const envKey = process.env.KALSHI_API_KEY?.trim();
	const envSecret = process.env.KALSHI_API_SECRET?.trim();
	if (envKey && envSecret) {
		const pem = normalizePem(envSecret);
		if (pem.startsWith("-----BEGIN")) {
			return { apiKey: envKey, apiSecretPem: pem };
		}
	}
	const local = parseEnvFileCredentials(resolve(process.cwd(), ".env.local"));
	if (local) return local;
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
	constructor(private readonly minIntervalMs: number) {}
	async acquire(): Promise<void> {
		const now = Date.now();
		const waitMs = Math.max(0, this.nextAllowedMs - now);
		this.nextAllowedMs = Math.max(now, this.nextAllowedMs) + this.minIntervalMs;
		if (waitMs > 0) await sleep(waitMs);
	}
}

export class KalshiReadOnlyClient {
	private readonly limiter: SimpleRateLimiter;
	private readonly edgarLimiter = new SimpleRateLimiter(210);
	private readonly baseUrl: string;
	private readonly cacheDir: string;

	constructor(
		private readonly creds: KalshiReadCredentials,
		options?: {
			readonly baseUrl?: string;
			readonly cacheDir?: string;
			readonly minIntervalMs?: number;
		},
	) {
		this.baseUrl = options?.baseUrl ?? DEFAULT_KALSHI_REST_URL;
		this.cacheDir = options?.cacheDir ?? DEFAULT_EARNINGS_CACHE_DIR;
		this.limiter = new SimpleRateLimiter(options?.minIntervalMs ?? 20);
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
		const cpath = cacheFilePath(this.cacheDir, ns, pathWithQuery);
		if (!options?.bypassCache) {
			const cached = readJsonCache<T>(cpath, ttlMs);
			if (cached !== null) return cached;
		}
		const url = new URL(`${this.baseUrl}${pathWithQuery}`);
		let backoffMs = 500;
		for (let attempt = 0; attempt < 5; attempt++) {
			await this.limiter.acquire();
			const headers = signKalshiGet(
				this.creds,
				Date.now().toString(),
				url.pathname,
			);
			const res = await fetch(url, { method: "GET", headers });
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
				await res.body?.cancel().catch(() => {});
				await sleep(waitMs);
				continue;
			}
			if (!res.ok) {
				await res.body?.cancel().catch(() => {});
				throw new Error(`kalshi_get_failed:${res.status}:${url.pathname}`);
			}
			const json = (await res.json()) as T;
			if (!options?.bypassCache) {
				writeJsonCache(cpath, json);
			}
			return json;
		}
		throw new Error(`kalshi_get_exhausted:${url.pathname}`);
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
		// Live endpoint covers markets settled after historical cutoff (~2026-11-23).
		let cursor = "";
		for (let page = 0; page < 10; page++) {
			const q = `/markets?series_ticker=${encodeURIComponent(seriesTicker)}&status=settled&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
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
			const q = `/historical/markets?series_ticker=${encodeURIComponent(seriesTicker)}&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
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
		// Fallback to opposite endpoint if empty (markets right around cutoff date).
		if (out.length === 0) {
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
		let raw = readJsonCache<
			Record<string, { cik_str: number; ticker: string }>
		>(cpath, 7 * 86_400_000);
		if (!raw) {
			await this.edgarLimiter.acquire();
			const res = await fetch(
				"https://www.sec.gov/files/company_tickers.json",
				{
					method: "GET",
					headers: { "User-Agent": SEC_USER_AGENT, Accept: "application/json" },
				},
			);
			if (!res.ok) {
				throw new Error(`sec_company_tickers_failed:${res.status}`);
			}
			raw = (await res.json()) as Record<
				string,
				{ cik_str: number; ticker: string }
			>;
			writeJsonCache(cpath, raw);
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
		let cached = readJsonCache<EdgarFilingStamp[]>(cpath, ttlMs);
		if (cached) return cached;
		await this.edgarLimiter.acquire();
		const res = await fetch(`https://data.sec.gov/${key}`, {
			method: "GET",
			headers: { "User-Agent": SEC_USER_AGENT, Accept: "application/json" },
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
		writeJsonCache(cpath, cached);
		return cached;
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
