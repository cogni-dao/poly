// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/wallet-rewards-activity`
 * Purpose: Shared cursor-only Polymarket Data API v2 `GET /v2/activity?type=REWARD`
 *   fetcher, canonical `payout_key` builder, and 6-dp atomic USDC.e converter
 *   reused by `poly.wallet-rewards@1` and `wallet-rewards-sync.job` (task.1791071340).
 * Scope: Public Data API v2 read + pure key/unit helpers. No DB, no secrets.
 * Invariants:
 *   - CURSOR_ONLY_PAGINATION: Data API v2 rejects `offset`; pages advance solely
 *     by `pagination.next_cursor` with cursor-cycle detection and cross-page
 *     overlap rejection (preserving distinct same-page records).
 *   - LOWERCASE_WALLET: every wallet address validates `^0x[0-9a-f]{40}$`.
 *   - PAYOUT_KEY_PRIORITY: `log_index` (preserving `0`) -> trimmed non-blank `id`
 *     -> composite fallback. Same-fetch fallback key collisions fail completeness
 *     rather than dropping a payout.
 *   - BOUNDED: `boundedFetch` enforces `redirect: "error"`, `cache: "no-store"`,
 *     and response byte ceiling.
 * Side-effects: IO (bounded HTTPS GET calls via caller-supplied fetch/runner).
 * Links: https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate,
 *   https://poly.cognidao.org/work/items/task.1791071340
 * @public
 */

import {
	type PolymarketActivityV2,
	PolymarketActivityV2ResponseSchema,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { boundedFetch } from "./wallet-pnl-calculator";

export const DATA_API_V2_ACTIVITY_URL =
	"https://data-api.polymarket.com/v2/activity";
export const WALLET_REWARDS_PAGE_LIMIT = 500;
export const LOWERCASE_WALLET_PATTERN = /^0x[0-9a-f]{40}$/;

/** Hard bounds (published contract of `poly.wallet-rewards@1`). */
export const WALLET_REWARDS_BUDGET = {
	timeoutMs: 8_000,
	maxSourceCalls: 4,
	maxRows: 2_000,
	maxResponseBytes: 4 * 1024 * 1024,
} as const;

export type RewardPayoutKeyResult = {
	readonly payoutKey: string;
	readonly isFallbackKey: boolean;
	readonly logIndex: number | null;
	readonly externalId: string | null;
};

export type FetchRewardActivityResult =
	| {
			readonly complete: true;
			readonly rows: readonly PolymarketActivityV2[];
			readonly scanned: number;
			readonly pages: number;
	  }
	| {
			readonly complete: false;
			readonly reason: "max_rows" | "max_pages" | "fallback_key_collision";
			readonly scanned: number;
			readonly pages: number;
			readonly lastCursor: string | null;
	  };

export function assertLowercaseWallet(wallet: string): string {
	if (!LOWERCASE_WALLET_PATTERN.test(wallet)) {
		throw new Error("polymarket_activity_v2_invalid_wallet");
	}
	return wallet;
}

export function toUsdcAtomic(usdcSize: number): bigint {
	if (!Number.isFinite(usdcSize) || usdcSize < 0) {
		throw new Error("polymarket_activity_v2_invalid_usdc_size");
	}
	const atomic = Math.round(usdcSize * 1e6);
	if (!Number.isSafeInteger(atomic) || atomic < 0) {
		throw new Error("polymarket_activity_v2_invalid_usdc_size");
	}
	return BigInt(atomic);
}

/**
 * Deterministic dedup key for a validated `type=REWARD` activity row:
 * 1. `log_index !== undefined` (preserves `0`) -> `v1:li:...`
 * 2. non-blank trimmed `id` -> `v1:id:...`
 * 3. composite fallback -> `v1:fb:...`
 */
export function buildRewardPayoutKey(
	row: PolymarketActivityV2,
): RewardPayoutKeyResult {
	const wallet = assertLowercaseWallet(row.proxy_wallet.toLowerCase());
	const txHash = row.transaction_hash.toLowerCase();
	if (row.log_index !== undefined) {
		return {
			payoutKey: `v1:li:${wallet}:${txHash}:${row.log_index}`,
			isFallbackKey: false,
			logIndex: row.log_index,
			externalId:
				row.id !== undefined && String(row.id).trim().length > 0
					? String(row.id).trim()
					: null,
		};
	}
	const trimmedId = row.id !== undefined ? String(row.id).trim() : "";
	if (trimmedId.length > 0) {
		return {
			payoutKey: `v1:id:${wallet}:${txHash}:${trimmedId}`,
			isFallbackKey: false,
			logIndex: null,
			externalId: trimmedId,
		};
	}
	const conditionId = row.condition_id.toLowerCase();
	const usdcAtomic = toUsdcAtomic(row.usdc_size);
	return {
		payoutKey: `v1:fb:${wallet}:${txHash}:${conditionId}:${row.timestamp}:${usdcAtomic.toString()}`,
		isFallbackKey: true,
		logIndex: null,
		externalId: null,
	};
}

export interface FetchRewardActivityParams {
	readonly wallet: string;
	readonly queryStartSec: number;
	readonly queryEndSec: number;
	readonly maxSourceCalls: number;
	readonly maxRows: number;
	readonly perCallTimeoutMs: number;
	readonly maxResponseBytes?: number;
	readonly pageLimit?: number;
	readonly fetch?: typeof fetch;
	readonly runRead?: <T>(fn: (signal: AbortSignal) => Promise<T>) => Promise<T>;
	/** When true (sync job), fail completeness if two rows share a fallback key. */
	readonly failOnFallbackCollision?: boolean;
}

export async function fetchRewardActivityPages(
	params: FetchRewardActivityParams,
): Promise<FetchRewardActivityResult> {
	const wallet = assertLowercaseWallet(params.wallet);
	const pageLimit = params.pageLimit ?? WALLET_REWARDS_PAGE_LIMIT;
	const maxResponseBytes =
		params.maxResponseBytes ?? WALLET_REWARDS_BUDGET.maxResponseBytes;
	const safeFetch = boundedFetch(
		params.fetch ?? globalThis.fetch,
		maxResponseBytes,
	);
	const runRead =
		params.runRead ??
		(<T>(fn: (signal: AbortSignal) => Promise<T>) =>
			fn(new AbortController().signal));

	const priorPages = new Set<string>();
	const cursors = new Set<string>();
	const fallbackKeys = new Set<string>();
	const collected: PolymarketActivityV2[] = [];
	let cursor: string | null = null;
	let totalScanned = 0;

	for (let pageIdx = 0; pageIdx < params.maxSourceCalls; pageIdx += 1) {
		const url = new URL(DATA_API_V2_ACTIVITY_URL);
		url.searchParams.set("user", wallet);
		url.searchParams.set("type", "REWARD");
		url.searchParams.set("start", String(params.queryStartSec));
		url.searchParams.set("end", String(params.queryEndSec));
		url.searchParams.set("limit", String(pageLimit));
		if (cursor !== null) {
			url.searchParams.set("cursor", cursor);
		}

		const rawBody = await runRead(async (signal) => {
			const callSignal = AbortSignal.any([
				signal,
				AbortSignal.timeout(params.perCallTimeoutMs),
			]);
			const res = await safeFetch(url.toString(), { signal: callSignal });
			if (!res.ok) {
				throw new Error(`polymarket_activity_v2_http_${res.status}`);
			}
			return (await res.json()) as unknown;
		});

		const page = PolymarketActivityV2ResponseSchema.parse(rawBody);

		// Validate identity/type and reject overlapping pages while preserving
		// distinct records that share fields inside one page.
		const serializedRows: string[] = [];
		for (const row of page.data) {
			if (row.proxy_wallet.toLowerCase() !== wallet) {
				throw new Error("polymarket_activity_v2_wallet_mismatch");
			}
			if (row.type !== "REWARD") {
				throw new Error("polymarket_activity_v2_unexpected_type");
			}
			const serialized = JSON.stringify(row);
			if (priorPages.has(serialized)) {
				throw new Error("polymarket_activity_v2_overlapping_pages");
			}
			serializedRows.push(serialized);
		}
		for (const s of serializedRows) {
			priorPages.add(s);
		}

		totalScanned += page.data.length;
		if (totalScanned > params.maxRows) {
			return {
				complete: false,
				reason: "max_rows",
				scanned: totalScanned,
				pages: pageIdx + 1,
				lastCursor: cursor,
			};
		}

		for (const row of page.data) {
			if (params.failOnFallbackCollision) {
				const key = buildRewardPayoutKey(row);
				if (key.isFallbackKey) {
					if (fallbackKeys.has(key.payoutKey)) {
						return {
							complete: false,
							reason: "fallback_key_collision",
							scanned: totalScanned,
							pages: pageIdx + 1,
							lastCursor: cursor,
						};
					}
					fallbackKeys.add(key.payoutKey);
				}
			}
			collected.push(row);
		}

		const { has_more: hasMore, next_cursor: nextCursor } = page.pagination;
		if (!hasMore && nextCursor === null) {
			return {
				complete: true,
				rows: collected,
				scanned: totalScanned,
				pages: pageIdx + 1,
			};
		}

		if (nextCursor === null) {
			throw new Error("polymarket_activity_v2_invalid_pagination");
		}
		if (cursors.has(nextCursor)) {
			throw new Error("polymarket_activity_v2_cursor_cycle");
		}
		if (pageIdx + 1 >= params.maxSourceCalls) {
			return {
				complete: false,
				reason: "max_pages",
				scanned: totalScanned,
				pages: pageIdx + 1,
				lastCursor: nextCursor,
			};
		}
		cursors.add(nextCursor);
		cursor = nextCursor;
	}

	return {
		complete: false,
		reason: "max_pages",
		scanned: totalScanned,
		pages: params.maxSourceCalls,
		lastCursor: cursor,
	};
}
