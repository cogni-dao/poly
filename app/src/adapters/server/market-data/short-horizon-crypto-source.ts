// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/short-horizon-crypto-source`
 * Purpose: Lightweight, CDN-cached, single-flight reader for short-horizon
 *   Polymarket crypto markets (`tag_id=21`, 5m/15m/1h/4h/daily).
 * Scope: Public Gamma `/markets/keyset` HTTP reads + Zod validation. Zero DB,
 *   zero `_cb` nonce (preserves CloudFront CDN caching). Build ONE per process
 *   via `processSingleton(POLY_SHORT_HORIZON_CRYPTO_SOURCE_KEY, ...)`.
 * Invariants:
 *   - CDN_CACHED_NO_CB — never appends `_cb`, keeping edge caching active.
 *   - BOUNDED_PAGES — sequential max 2 pages (`limit=100`, `order=volumeNum`,
 *     `ascending=false`, `end_date_min = now - 2m`, `end_date_max = now + 4h`).
 *     Reports `truncated: true` when page 2 still carries `next_cursor`.
 *   - FAIL_CLOSED — malformed rows are dropped individually; HTTP/network
 *     failures reject all joiners and cache nothing.
 * Side-effects: HTTPS GET to gamma-api.polymarket.com.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/task.1791071329
 * @public
 */

import { z } from "zod";

const DEFAULT_GAMMA_BASE_URL = "https://gamma-api.polymarket.com";
const DEFAULT_TIMEOUT_MS = 5_000;
export const SHORT_HORIZON_CRYPTO_TAG_ID = "21";
export const SHORT_HORIZON_CRYPTO_TTL_MS = 30_000;
const SHORT_HORIZON_CRYPTO_LOOKBACK_MS = 2 * 60_000;
const SHORT_HORIZON_CRYPTO_LOOKAHEAD_MS = 4 * 3_600_000;
const PAGE_LIMIT = 100;
const MAX_PAGES = 2;

const GammaKeysetPageSchema = z.object({
	markets: z.array(z.unknown()),
	next_cursor: z.string().nullish(),
});

const GammaCryptoMarketRowSchema = z
	.object({
		conditionId: z.string().min(1),
		question: z.string().nullish(),
		slug: z.string().nullish(),
		outcomes: z.string().nullish(),
		clobTokenIds: z.string().nullish(),
		closed: z.boolean().nullish(),
		acceptingOrders: z.boolean().nullish(),
		endDate: z.string().nullish(),
		volumeNum: z.number().finite().nullish(),
		liquidityNum: z.number().finite().nullish(),
		bestBid: z.number().finite().nullish(),
		bestAsk: z.number().finite().nullish(),
		events: z
			.array(
				z
					.object({
						slug: z.string().nullish(),
						seriesSlug: z.string().nullish(),
					})
					.passthrough(),
			)
			.nullish(),
	})
	.passthrough();

export interface ShortHorizonCryptoMarket {
	readonly conditionId: string;
	readonly eventSlug: string;
	readonly marketSlug: string | null;
	readonly question: string;
	readonly sportOrAsset: string;
	readonly marketType: string;
	readonly outcomes: readonly [string, string];
	readonly tokenIds: readonly [string, string];
	readonly closed: boolean | null;
	readonly endDateMs: number | null;
	readonly volumeUsd: number | null;
	readonly liquidityUsd: number | null;
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
}

export interface ShortHorizonCryptoRead {
	readonly markets: readonly ShortHorizonCryptoMarket[];
	readonly truncated: boolean;
	readonly pages: number;
	readonly readStartedAtMs: number;
}

export interface ShortHorizonCryptoSource {
	read(): Promise<ShortHorizonCryptoRead>;
}

export interface ShortHorizonCryptoSourceDeps {
	readonly baseUrl?: string;
	readonly timeoutMs?: number;
	readonly ttlMs?: number;
	readonly fetchImpl?: typeof fetch;
	readonly now?: () => number;
}

function parseStringPair(
	raw: string | null | undefined,
): [string, string] | null {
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
		return null;
	} catch {
		return null;
	}
}

function classifyAsset(
	slug: string,
	seriesSlug: string,
	question: string,
): string {
	const haystack = `${seriesSlug} ${slug} ${question}`.toLowerCase();
	if (/\b(btc|bitcoin)\b/.test(haystack)) return "btc";
	if (/\b(eth|ethereum)\b/.test(haystack)) return "eth";
	if (/\b(sol|solana)\b/.test(haystack)) return "sol";
	if (/\bxrp\b/.test(haystack)) return "xrp";
	if (/\b(doge|dogecoin)\b/.test(haystack)) return "doge";
	return "crypto";
}

function classifyMarketType(slug: string, seriesSlug: string): string {
	const haystack = `${seriesSlug} ${slug}`.toLowerCase();
	if (haystack.includes("updown-5m") || haystack.includes("up-or-down-5m")) {
		return "updown_5m";
	}
	if (haystack.includes("updown-15m") || haystack.includes("up-or-down-15m")) {
		return "updown_15m";
	}
	if (
		haystack.includes("updown-1h") ||
		haystack.includes("up-or-down-hourly")
	) {
		return "updown_1h";
	}
	if (haystack.includes("updown-4h") || haystack.includes("up-or-down-4h")) {
		return "updown_4h";
	}
	return "crypto_strike";
}

/** Pure: parse one Gamma crypto market row; returns `null` when required identity or pair fields fail. */
export function parseShortHorizonCryptoMarket(
	raw: unknown,
): ShortHorizonCryptoMarket | null {
	const parsed = GammaCryptoMarketRowSchema.safeParse(raw);
	if (!parsed.success) return null;
	const row = parsed.data;
	if (row.closed === true || row.acceptingOrders === false) return null;
	const outcomes = parseStringPair(row.outcomes);
	const tokenIds = parseStringPair(row.clobTokenIds);
	if (!outcomes || !tokenIds) return null;
	const event = row.events?.[0];
	const eventSlug = event?.slug?.trim() || row.slug?.trim() || "";
	if (!eventSlug) return null;
	const marketSlug = row.slug?.trim() || null;
	const question = row.question?.trim() || eventSlug;
	const seriesSlug = event?.seriesSlug?.trim() || "";
	const parsedEnd = row.endDate ? Date.parse(row.endDate) : Number.NaN;
	return {
		conditionId: row.conditionId,
		eventSlug,
		marketSlug,
		question,
		sportOrAsset: classifyAsset(eventSlug, seriesSlug, question),
		marketType: classifyMarketType(eventSlug, seriesSlug),
		outcomes,
		tokenIds,
		closed: row.closed ?? null,
		endDateMs: Number.isFinite(parsedEnd) ? parsedEnd : null,
		volumeUsd: row.volumeNum ?? null,
		liquidityUsd: row.liquidityNum ?? null,
		bestBid: row.bestBid ?? null,
		bestAsk: row.bestAsk ?? null,
	};
}

export function createShortHorizonCryptoSource(
	deps: ShortHorizonCryptoSourceDeps = {},
): ShortHorizonCryptoSource {
	const baseUrl = deps.baseUrl ?? DEFAULT_GAMMA_BASE_URL;
	const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const ttlMs = Math.max(0, deps.ttlMs ?? SHORT_HORIZON_CRYPTO_TTL_MS);
	const fetchImpl = deps.fetchImpl ?? fetch;
	const now = deps.now ?? Date.now;

	let cached: ShortHorizonCryptoRead | null = null;
	let inFlight: Promise<ShortHorizonCryptoRead> | null = null;

	async function fetchPage(
		endDateMin: Date,
		endDateMax: Date,
		cursor: string | null,
	): Promise<{ rows: unknown[]; nextCursor: string | null }> {
		const url = new URL("/markets/keyset", baseUrl);
		url.searchParams.set("tag_id", SHORT_HORIZON_CRYPTO_TAG_ID);
		url.searchParams.set("closed", "false");
		url.searchParams.set("end_date_min", endDateMin.toISOString());
		url.searchParams.set("end_date_max", endDateMax.toISOString());
		url.searchParams.set("order", "volumeNum");
		url.searchParams.set("ascending", "false");
		url.searchParams.set("volume_num_min", "500");
		url.searchParams.set("limit", String(PAGE_LIMIT));
		if (cursor !== null) url.searchParams.set("after_cursor", cursor);

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const response = await fetchImpl(url.toString(), {
				signal: controller.signal,
				headers: { accept: "application/json" },
			});
			if (!response.ok) {
				throw new Error(`gamma_crypto_http_${response.status}`);
			}
			const body = GammaKeysetPageSchema.parse(await response.json());
			const nextCursor =
				typeof body.next_cursor === "string" && body.next_cursor.length > 0
					? body.next_cursor
					: null;
			return { rows: body.markets, nextCursor };
		} finally {
			clearTimeout(timer);
		}
	}

	async function runRead(startedAtMs: number): Promise<ShortHorizonCryptoRead> {
		const endDateMin = new Date(startedAtMs - SHORT_HORIZON_CRYPTO_LOOKBACK_MS);
		const endDateMax = new Date(
			startedAtMs + SHORT_HORIZON_CRYPTO_LOOKAHEAD_MS,
		);
		const seen = new Set<string>();
		const markets: ShortHorizonCryptoMarket[] = [];
		let cursor: string | null = null;
		let truncated = false;
		let pages = 0;

		for (let page = 0; page < MAX_PAGES; page++) {
			const { rows, nextCursor } = await fetchPage(
				endDateMin,
				endDateMax,
				cursor,
			);
			pages += 1;
			for (const raw of rows) {
				const market = parseShortHorizonCryptoMarket(raw);
				if (!market) continue;
				const key = market.conditionId.toLowerCase();
				if (seen.has(key)) continue;
				seen.add(key);
				markets.push(market);
			}
			if (nextCursor === null || rows.length === 0) break;
			if (page === MAX_PAGES - 1) truncated = true;
			cursor = nextCursor;
		}

		const result: ShortHorizonCryptoRead = {
			markets,
			truncated,
			pages,
			readStartedAtMs: startedAtMs,
		};
		cached = result;
		return result;
	}

	return {
		read(): Promise<ShortHorizonCryptoRead> {
			const nowMs = now();
			if (cached !== null && nowMs - cached.readStartedAtMs <= ttlMs) {
				return Promise.resolve(cached);
			}
			if (inFlight !== null) {
				return inFlight;
			}
			const flight = runRead(nowMs).finally(() => {
				if (inFlight === flight) inFlight = null;
			});
			inFlight = flight;
			return flight;
		},
	};
}
