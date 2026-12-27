// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/rest-book-top`
 * Purpose: Shared Polymarket CLOB REST `/book` top-of-book helper reused by
 *   both `rewards-maker-quote.job.ts` and converged `market-maker` rewards
 *   lanes (`task.1791071367`). Returns prices AND aggregated top-level share
 *   sizes so REST-fallback frames satisfy `MarketMakerBookTop` and
 *   `factsReadinessFailure()`.
 * Scope: Bootstrap I/O helper. Zero DB writes, zero env/mode forks (`NO_ENV_FORK`).
 * Side-effects: Bounded GET fetch to `https://clob.polymarket.com/book`.
 * Links: https://poly.cognidao.org/knowledge/rewards-maker-design,
 *   work/items/task.1791071367
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";

const CLOB_BASE_URL = "https://clob.polymarket.com";
export const REST_BOOK_REFRESH_MS = 15_000;
export const REST_BOOK_TIMEOUT_MS = 5_000;

export interface RestBookTop {
	readonly bestBid: number;
	readonly bestBidShares: number;
	readonly bestAsk: number;
	readonly bestAskShares: number;
}

/**
 * Parse the highest valid bid and lowest valid ask along with their summed
 * positive share sizes from a CLOB `/book` JSON payload. Returns `null` when
 * either side is missing, non-finite, crossed, outside `(0, 1)`, or lacks
 * positive top-of-book size.
 */
export function parseTopFromRestBook(payload: unknown): RestBookTop | null {
	if (!payload || typeof payload !== "object") return null;
	const record = payload as {
		bids?: Array<{ price?: unknown; size?: unknown }>;
		asks?: Array<{ price?: unknown; size?: unknown }>;
	};
	const bids = Array.isArray(record.bids) ? record.bids : [];
	const asks = Array.isArray(record.asks) ? record.asks : [];
	let bestBid = Number.NEGATIVE_INFINITY;
	let bestBidShares = 0;
	for (const level of bids) {
		const price = Number(level.price);
		const size = Number(level.size);
		if (!Number.isFinite(price) || !Number.isFinite(size) || size <= 0)
			continue;
		if (price > bestBid) {
			bestBid = price;
			bestBidShares = size;
		} else if (price === bestBid) {
			bestBidShares += size;
		}
	}
	let bestAsk = Number.POSITIVE_INFINITY;
	let bestAskShares = 0;
	for (const level of asks) {
		const price = Number(level.price);
		const size = Number(level.size);
		if (!Number.isFinite(price) || !Number.isFinite(size) || size <= 0)
			continue;
		if (price < bestAsk) {
			bestAsk = price;
			bestAskShares = size;
		} else if (price === bestAsk) {
			bestAskShares += size;
		}
	}
	if (
		!Number.isFinite(bestBid) ||
		!Number.isFinite(bestAsk) ||
		!Number.isFinite(bestBidShares) ||
		!Number.isFinite(bestAskShares) ||
		bestBidShares <= 0 ||
		bestAskShares <= 0 ||
		bestBid <= 0 ||
		bestAsk >= 1 ||
		bestAsk <= bestBid
	) {
		return null;
	}
	return { bestBid, bestBidShares, bestAsk, bestAskShares };
}

export async function fetchRestBookTop(
	tokenId: string,
	logger: LoggerPort,
	options?: {
		readonly fetchFn?: typeof fetch;
		readonly timeoutMs?: number;
		readonly baseUrl?: string;
	},
): Promise<RestBookTop | null> {
	const fetchFn = options?.fetchFn ?? fetch;
	const timeoutMs = options?.timeoutMs ?? REST_BOOK_TIMEOUT_MS;
	const baseUrl = options?.baseUrl ?? CLOB_BASE_URL;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const url = `${baseUrl}/book?token_id=${encodeURIComponent(tokenId)}`;
		const res = await fetchFn(url, {
			method: "GET",
			signal: controller.signal,
			headers: { accept: "application/json" },
		});
		if (!res.ok) {
			logger.warn(
				{ token_id: tokenId, http_status: res.status },
				"REST /book returned non-2xx",
			);
			return null;
		}
		const json = await res.json();
		return parseTopFromRestBook(json);
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}
