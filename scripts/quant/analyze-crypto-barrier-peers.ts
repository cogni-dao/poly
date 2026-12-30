#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/analyze-crypto-barrier-peers.ts
 * Purpose: Read-only EU `poly-sandbox` reverse-engineering CLI for crypto one-touch
 *   barrier operators (e.g. `0x6916cc00` maker, `0xf705fa04` taker, `0xDB5` peer)
 *   joining untruncated per-condition `/v2/trades` (`taker_only=false` vs `true`),
 *   `/v2/activity` (`MERGE`/`SPLIT`/`CONVERSION`/`REDEEM`), Gamma resolution metadata,
 *   and Binance 1m klines around every fill.
 * Scope: Read-only CLI under scripts/quant/ only; Node 22 `--permission` safe
 *   (`node:fs`, `node:path`, `node:url`, `./polymarket-research-lib`, global `fetch`).
 *   Never places orders, never writes DB/config, never imported by runtime.
 * Invariants:
 *   - Anchors wallet PnL strictly on `/v2/user-pnl` and checks full-book drift.
 *   - Excludes truncated condition trade pages from maker/taker attribution.
 *   - Reports both `topStratum` (top |PnL|) and `randomStratum` (deterministic hash)
 *     plus full-book position attribution to eliminate cherry-picking bias.
 *   - Caps `POLY_RESEARCH_RESULT_FILE` strictly `<= 12,500 B` (bug.5369 frame budget).
 * Links: https://poly.cognidao.org/work/items/spike.5050,
 *   https://poly.cognidao.org/work/items/story.5074,
 *   https://poly.cognidao.org/knowledge/trader-0x6916cc00,
 *   https://poly.cognidao.org/knowledge/trader-0xf705fa04,
 *   https://poly.cognidao.org/knowledge/trader-0xdb5
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI research tool

import { realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	cachedFetchJson,
	DEFAULT_CACHE_ROOT,
	logNon404,
	mean,
	median,
	parseCliFlag,
	quantile,
	saveJson,
} from "./polymarket-research-lib";

export const MAX_RESULT_BYTES = 12_500;
const DATA_API = "https://data-api.polymarket.com";
const GAMMA_API = "https://gamma-api.polymarket.com";
const BINANCE_API = "https://data-api.binance.vision";
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export type SupportedBinanceSymbol =
	| "BTCUSDT"
	| "ETHUSDT"
	| "SOLUSDT"
	| "XRPUSDT"
	| "DOGEUSDT"
	| "BNBUSDT";

export interface BarrierMarketSpec {
	readonly symbol: SupportedBinanceSymbol;
	readonly barrier: number;
	readonly touchDir: "up" | "down";
}

export interface Kline1m {
	readonly openMs: number;
	readonly closeMs: number;
	readonly open: number;
	readonly high: number;
	readonly low: number;
	readonly close: number;
}

export interface RawTradeV2 {
	readonly proxy_wallet?: string;
	readonly condition_id?: string;
	readonly token_id?: string;
	readonly outcome?: string;
	readonly outcome_index?: number;
	readonly side?: string;
	readonly size?: number | string;
	readonly price?: number | string;
	readonly timestamp?: number;
	readonly transaction_hash?: string;
}

export interface TaggedTradeRow {
	readonly txHash: string;
	readonly tokenId: string;
	readonly outcome: string;
	readonly outcomeIndex: number | null;
	readonly side: "BUY" | "SELL";
	readonly size: number;
	readonly price: number;
	readonly fillMs: number;
	readonly isTaker: boolean;
}

export interface ActivityRowV2 {
	readonly timestamp?: number;
	readonly condition_id?: string | null;
	readonly type?: string | null;
	readonly side?: string | null;
	readonly size?: number | string | null;
	readonly usdc_size?: number | string | null;
	readonly price?: number | string | null;
	readonly token_id?: string | null;
}

export interface SlimPositionRow {
	readonly tid: string;
	readonly cid: string;
	readonly eid: string;
	readonly title: string;
	readonly evTitle: string;
	readonly status: "OPEN" | "REDEEMABLE" | "CLOSED";
	readonly outcomeIdx: number;
	readonly avgPx: number;
	readonly curPx: number;
	readonly totCost: number;
	readonly rp: number;
	readonly tp: number;
}

export interface ConditionMeta {
	readonly cid: string;
	readonly spec: BarrierMarketSpec;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly yesWon: 0 | 1;
	readonly windowStartMs: number;
	readonly endMs: number;
	readonly firstTouchMs: number | null;
}

export interface FillMechanicsRow {
	readonly cid: string;
	readonly stratum: "top" | "random";
	readonly isTaker: boolean;
	readonly side: "BUY" | "SELL";
	readonly isYesToken: boolean;
	readonly size: number;
	readonly notionalUsd: number;
	readonly rawPrice: number;
	readonly effPrice: number;
	readonly effWon: 0 | 1;
	readonly spotAtFill: number;
	readonly absDistPct: number;
	readonly signedDistPct: number;
	readonly isPostTouch: boolean;
	readonly tteHours: number;
	readonly pre5mStrictBps: number | null;
	readonly sameMinBps: number | null;
	readonly pre5mInclBps: number | null;
	readonly post5mBps: number | null;
	readonly pre1mStrictBps: number | null;
	readonly post1mBps: number | null;
}

export interface SampledConditionResult {
	readonly cid: string;
	readonly stratum: "top" | "random";
	readonly spec: BarrierMarketSpec | null;
	readonly tradesTruncated: boolean;
	readonly hasMeta: boolean;
	readonly taggedTrades: readonly TaggedTradeRow[];
	readonly fillRows: readonly FillMechanicsRow[];
	readonly activityCounts: Readonly<Record<string, number>>;
	readonly yesBuyShares: number;
	readonly yesBuyCost: number;
	readonly noBuyShares: number;
	readonly noBuyCost: number;
	readonly firstYesBuyMs: number | null;
	readonly firstNoBuyMs: number | null;
	readonly hasSplit: boolean;
	readonly hasMerge: boolean;
	readonly hasSell: boolean;
	readonly hasBuy: boolean;
}

export interface CurveSummary {
	readonly positionPnl: number;
	readonly economicPnl: number;
	readonly volumeUsdc: number;
	readonly tradeCount: number;
	readonly feesPaid: number;
	readonly maxDdPctOfFinal: number;
	readonly activeMonths: number;
}

const EXCLUDED_NON_BARRIER_RE =
	/\b(?:eth\s*\/\s*btc|btc\s*\/\s*eth|sol\s*\/\s*btc|sol\s*\/\s*eth|xrp\s*\/\s*btc|outperform|vs\.?|up or down|updown|5m|15m|5-minute|15-minute|between|dominance|market\s+cap|fdv|etf|gas\s+fees?|green\s+days?|red\s+days?)\b|%/i;

const BARRIER_TITLE_RE =
	/\b(reach|hit|touch|pump\s+to|climb\s+to|rally\s+to|dip\s+to|dip\s+below|drop\s+to|drop\s+below|fall\s+to|fall\s+below|crash\s+to|plunge\s+to)\s+\$?(\d+(?:\.\d+)?)\s*([km])?\b/i;

const BARRIER_GROUP_RE = /([↑↓])\s*\$?(\d+(?:\.\d+)?)\s*([km])?/i;

const BARRIER_CONTEXT_RE =
	/\b(?:what\s+price\s+will|hit|reach|dip|touch|drop|fall|crash|plunge)\b/i;

const CRYPTO_BARRIER_LOOSE_RE =
	/\b(bitcoin|btc|ethereum|eth|solana|sol|xrp|ripple|dogecoin|doge|bnb|binance\s+coin)\b.*\b(reach|hit|dip|touch|drop|fall|crash|plunge|ath|all[\s-]time high|what price will)\b/i;

const ASSET_PATTERNS: ReadonlyArray<{
	readonly symbol: SupportedBinanceSymbol;
	readonly re: RegExp;
}> = [
	{ symbol: "BTCUSDT", re: /\b(?:bitcoin|btc)\b/i },
	{ symbol: "ETHUSDT", re: /\b(?:ethereum|eth)\b/i },
	{ symbol: "SOLUSDT", re: /\b(?:solana|sol)\b/i },
	{ symbol: "XRPUSDT", re: /\b(?:xrp|ripple)\b/i },
	{ symbol: "DOGEUSDT", re: /\b(?:dogecoin|doge)\b/i },
	{ symbol: "BNBUSDT", re: /\b(?:bnb|binance\s+coin)\b/i },
];

const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};
const r2 = (v: number): number => Math.round(v * 100) / 100;
const r3 = (v: number): number => Math.round(v * 1000) / 1000;
const r4 = (v: number): number => Math.round(v * 10_000) / 10_000;

export function normTsMs(raw: unknown): number {
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0) return 0;
	return n > 1e12 ? Math.floor(n) : Math.floor(n * 1000);
}

/** Deterministic FNV-1a 32-bit hash for reproducible stratified sampling. */
export function fnv1a32(input: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < input.length; i += 1) {
		h ^= input.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return h >>> 0;
}

/**
 * Parse multi-asset crypto one-touch barrier contracts (BTC/ETH/SOL/XRP/DOGE/BNB).
 * Rejects cross-pairs, 5m/15m speed markets, ranges, percentages, and multi-asset titles.
 */
export function parseMultiAssetBarrierSpec(
	title: string,
	groupItemTitle = "",
): BarrierMarketSpec | null {
	const combined = `${title} ${groupItemTitle}`;
	if (EXCLUDED_NON_BARRIER_RE.test(combined)) return null;
	const cleanTitle = title.replace(/,/g, "");
	const cleanGroup = groupItemTitle.replace(/,/g, "");
	const matched: SupportedBinanceSymbol[] = [];
	for (const entry of ASSET_PATTERNS) {
		if (entry.re.test(cleanTitle)) matched.push(entry.symbol);
	}
	if (matched.length !== 1) return null;
	const symbol = matched[0] as SupportedBinanceSymbol;

	const tMatch = BARRIER_TITLE_RE.exec(cleanTitle);
	const gMatch =
		!tMatch && BARRIER_CONTEXT_RE.test(cleanTitle)
			? BARRIER_GROUP_RE.exec(cleanGroup)
			: null;
	const m = tMatch ?? gMatch;
	if (!m) return null;
	const verb = (m[1] ?? "").toLowerCase();
	const rawVal = Number(m[2]);
	if (!Number.isFinite(rawVal) || rawVal <= 0) return null;
	const unit = (m[3] ?? "").toLowerCase();
	const barrier =
		unit === "k" ? rawVal * 1_000 : unit === "m" ? rawVal * 1_000_000 : rawVal;
	const touchDir: "up" | "down" =
		verb === "↓" ||
		verb.startsWith("dip") ||
		verb.startsWith("drop") ||
		verb.startsWith("fall") ||
		verb.startsWith("crash") ||
		verb.startsWith("plunge")
			? "down"
			: "up";
	return { symbol, barrier, touchDir };
}

function tradeMultisetKey(r: RawTradeV2): string {
	return `${String(r.transaction_hash ?? "").toLowerCase()}:${String(r.token_id ?? "")}:${String(r.side ?? "").toUpperCase()}:${num(r.size).toFixed(4)}:${num(r.price).toFixed(4)}`;
}

/**
 * Exact multiset tagging of per-condition `/v2/trades` (`taker_only=false` vs `true`).
 * Fails closed (`skippedTruncated: true`, empty `tagged`) when either fetch truncated.
 */
export function tagConditionMakerTaker(
	allRows: readonly RawTradeV2[],
	takerRows: readonly RawTradeV2[],
	allTruncated: boolean,
	takerTruncated: boolean,
): {
	readonly tagged: readonly TaggedTradeRow[];
	readonly skippedTruncated: boolean;
	readonly makerCountPct: number | null;
	readonly makerSharePct: number | null;
	readonly makerNotionalPct: number | null;
} {
	if (allTruncated || takerTruncated) {
		return {
			tagged: [],
			skippedTruncated: true,
			makerCountPct: null,
			makerSharePct: null,
			makerNotionalPct: null,
		};
	}
	const takerCounts = new Map<string, number>();
	for (const r of takerRows) {
		const k = tradeMultisetKey(r);
		takerCounts.set(k, (takerCounts.get(k) ?? 0) + 1);
	}
	const tagged: TaggedTradeRow[] = [];
	let totalSh = 0;
	let takerSh = 0;
	let totalNot = 0;
	let takerNot = 0;
	let takerCnt = 0;

	for (const r of allRows) {
		const sideRaw = String(r.side ?? "").toUpperCase();
		if (sideRaw !== "BUY" && sideRaw !== "SELL") continue;
		const size = num(r.size);
		const price = num(r.price);
		const fillMs = normTsMs(r.timestamp);
		if (size <= 0 || price <= 0 || price >= 1 || fillMs <= 0) continue;
		const k = tradeMultisetKey(r);
		const rem = takerCounts.get(k) ?? 0;
		const isTaker = rem > 0;
		if (isTaker) {
			takerCounts.set(k, rem - 1);
			takerCnt += 1;
			takerSh += size;
			takerNot += size * price;
		}
		totalSh += size;
		totalNot += size * price;
		tagged.push({
			txHash: String(r.transaction_hash ?? "").toLowerCase(),
			tokenId: String(r.token_id ?? ""),
			outcome: String(r.outcome ?? ""),
			outcomeIndex:
				typeof r.outcome_index === "number" && Number.isFinite(r.outcome_index)
					? r.outcome_index
					: null,
			side: sideRaw,
			size,
			price,
			fillMs,
			isTaker,
		});
	}
	const n = tagged.length;
	return {
		tagged,
		skippedTruncated: false,
		makerCountPct: n > 0 ? r2(Math.max(0, (1 - takerCnt / n) * 100)) : null,
		makerSharePct:
			totalSh > 0 ? r2(Math.max(0, (1 - takerSh / totalSh) * 100)) : null,
		makerNotionalPct:
			totalNot > 0 ? r2(Math.max(0, (1 - takerNot / totalNot) * 100)) : null,
	};
}

function resolveSpotAtMinute(
	m0: number,
	fillMs: number,
	klinesByMinOpen: ReadonlyMap<number, Kline1m>,
): number | null {
	const bar0 = klinesByMinOpen.get(m0);
	if (bar0 && bar0.open > 0) return bar0.open;
	for (let step = 1; step <= 10; step += 1) {
		const prev = klinesByMinOpen.get(m0 - step * MINUTE_MS);
		if (prev && prev.closeMs <= fillMs && prev.close > 0) return prev.close;
	}
	return null;
}

/**
 * Join one tagged fill against Binance 1m candles with strictly documented sign
 * conventions (`spotSign = +1` when the fill profits from higher spot, `-1` lower).
 */
export function computeFillMechanics(
	fill: TaggedTradeRow,
	meta: ConditionMeta,
	stratum: "top" | "random",
	klinesByMinOpen: ReadonlyMap<number, Kline1m>,
): FillMechanicsRow | null {
	const isYesToken = fill.tokenId
		? fill.tokenId === meta.yesTokenId
		: fill.outcome.trim().toLowerCase() === "yes"
			? true
			: fill.outcome.trim().toLowerCase() === "no"
				? false
				: fill.outcomeIndex === 0;

	const bullishToken =
		(isYesToken && fill.side === "BUY") ||
		(!isYesToken && fill.side === "SELL");
	const spotSign =
		meta.spec.touchDir === "up"
			? bullishToken
				? 1
				: -1
			: bullishToken
				? -1
				: 1;

	const m0 = Math.floor(fill.fillMs / MINUTE_MS) * MINUTE_MS;
	const spotAtFill = resolveSpotAtMinute(m0, fill.fillMs, klinesByMinOpen);
	if (spotAtFill === null || spotAtFill <= 0) return null;

	const bar0 = klinesByMinOpen.get(m0);
	const barPre5 = klinesByMinOpen.get(m0 - 5 * MINUTE_MS);
	const barPre1 = klinesByMinOpen.get(m0 - MINUTE_MS);
	const barPost1 = klinesByMinOpen.get(m0 + MINUTE_MS);
	const barPost5 = klinesByMinOpen.get(m0 + 5 * MINUTE_MS);

	const bps = (
		fromPx: number | undefined,
		toPx: number | undefined,
	): number | null => {
		if (!fromPx || !toPx || fromPx <= 0 || toPx <= 0) return null;
		return spotSign * ((toPx - fromPx) / fromPx) * 10_000;
	};

	const barrier = meta.spec.barrier;
	const absDistPct = (Math.abs(spotAtFill - barrier) / spotAtFill) * 100;
	const signedDistPct =
		((meta.spec.touchDir === "up"
			? barrier - spotAtFill
			: spotAtFill - barrier) /
			spotAtFill) *
		100;
	const isPostTouch =
		signedDistPct <= 0 ||
		(meta.firstTouchMs !== null && fill.fillMs >= meta.firstTouchMs);

	const effPrice = fill.side === "BUY" ? fill.price : 1 - fill.price;
	const tokenWon: 0 | 1 = isYesToken ? meta.yesWon : meta.yesWon === 1 ? 0 : 1;
	const effWon: 0 | 1 = fill.side === "BUY" ? tokenWon : tokenWon === 1 ? 0 : 1;

	return {
		cid: meta.cid,
		stratum,
		isTaker: fill.isTaker,
		side: fill.side,
		isYesToken,
		size: fill.size,
		notionalUsd: fill.size * fill.price,
		rawPrice: fill.price,
		effPrice,
		effWon,
		spotAtFill,
		absDistPct,
		signedDistPct,
		isPostTouch,
		tteHours: (meta.endMs - fill.fillMs) / HOUR_MS,
		pre5mStrictBps: bps(barPre5?.open, bar0?.open),
		sameMinBps: bps(bar0?.open, bar0?.close),
		pre5mInclBps: bps(barPre5?.open, bar0?.close),
		post5mBps: bps(bar0?.close, barPost5?.close),
		pre1mStrictBps: bps(barPre1?.open, bar0?.open),
		post1mBps: bps(bar0?.close, barPost1?.close),
	};
}

function summarizeMove(vals: readonly (number | null)[]): {
	readonly n: number;
	readonly med: number | null;
	readonly mean: number | null;
} {
	const clean = vals.filter(
		(v): v is number => v !== null && Number.isFinite(v),
	);
	if (clean.length === 0) return { n: 0, med: null, mean: null };
	return { n: clean.length, med: r2(median(clean)), mean: r2(mean(clean)) };
}

function summarizeQuantiles(vals: readonly number[]): {
	readonly n: number;
	readonly p10: number | null;
	readonly p25: number | null;
	readonly p50: number | null;
	readonly p75: number | null;
	readonly p90: number | null;
} {
	if (vals.length === 0) {
		return { n: 0, p10: null, p25: null, p50: null, p75: null, p90: null };
	}
	const copy = [...vals];
	return {
		n: copy.length,
		p10: r2(quantile(copy, 0.1)),
		p25: r2(quantile(copy, 0.25)),
		p50: r2(quantile(copy, 0.5)),
		p75: r2(quantile(copy, 0.75)),
		p90: r2(quantile(copy, 0.9)),
	};
}

function buildPriceBuckets(
	rows: readonly FillMechanicsRow[],
	edges: ReadonlyArray<{
		readonly label: string;
		readonly lo: number;
		readonly hi: number;
	}>,
) {
	const totalNot = rows.reduce((s, r) => s + r.notionalUsd, 0);
	return edges.map(({ label, lo, hi }) => {
		const bucket = rows.filter(
			(r) => r.effPrice >= lo && (hi >= 1 ? r.effPrice <= hi : r.effPrice < hi),
		);
		const notUsd = bucket.reduce((s, r) => s + r.notionalUsd, 0);
		const mkrNot = bucket
			.filter((r) => !r.isTaker)
			.reduce((s, r) => s + r.notionalUsd, 0);
		const avgP =
			notUsd > 0
				? bucket.reduce((s, r) => s + r.effPrice * r.notionalUsd, 0) / notUsd
				: null;
		const wr =
			notUsd > 0
				? bucket.reduce((s, r) => s + r.effWon * r.notionalUsd, 0) / notUsd
				: null;
		return {
			b: label,
			n: bucket.length,
			notUsd: r2(notUsd),
			notPct: totalNot > 0 ? r2((notUsd / totalNot) * 100) : 0,
			mkrPct: notUsd > 0 ? r2((mkrNot / notUsd) * 100) : null,
			avgP: avgP !== null ? r4(avgP) : null,
			wr: wr !== null ? r4(wr) : null,
			wrMinusP_c: avgP !== null && wr !== null ? r2((wr - avgP) * 100) : null,
		};
	});
}

const BUCKETS_3 = [
	{ label: "<0.10", lo: 0, hi: 0.1 },
	{ label: "0.10..0.90", lo: 0.1, hi: 0.9 },
	{ label: ">0.90", lo: 0.9, hi: 1.0 },
] as const;

const BUCKETS_6 = [
	{ label: "<0.05", lo: 0, hi: 0.05 },
	{ label: "0.05..0.10", lo: 0.05, hi: 0.1 },
	{ label: "0.10..0.50", lo: 0.1, hi: 0.5 },
	{ label: "0.50..0.90", lo: 0.5, hi: 0.9 },
	{ label: "0.90..0.95", lo: 0.9, hi: 0.95 },
	{ label: ">0.95", lo: 0.95, hi: 1.0 },
] as const;

function summarizeFillSlice(rows: readonly FillMechanicsRow[]) {
	const notUsd = rows.reduce((s, r) => s + r.notionalUsd, 0);
	const buyCnt = rows.filter((r) => r.side === "BUY").length;
	const postTouchCnt = rows.filter((r) => r.isPostTouch).length;
	const postTouchNot = rows
		.filter((r) => r.isPostTouch)
		.reduce((s, r) => s + r.notionalUsd, 0);
	const tteVals = rows.map((r) => r.tteHours);
	const tteBuckets = {
		le0h: tteVals.filter((t) => t <= 0).length,
		lt6h: tteVals.filter((t) => t > 0 && t < 6).length,
		h6to24: tteVals.filter((t) => t >= 6 && t < 24).length,
		d1to7: tteVals.filter((t) => t >= 24 && t < 168).length,
		gt7d: tteVals.filter((t) => t >= 168).length,
	};
	return {
		n: rows.length,
		notUsd: r2(notUsd),
		buyPct: rows.length > 0 ? r2((buyCnt / rows.length) * 100) : null,
		postTouchPct:
			rows.length > 0 ? r2((postTouchCnt / rows.length) * 100) : null,
		postTouchNotPct: notUsd > 0 ? r2((postTouchNot / notUsd) * 100) : null,
		pre5mStrict: summarizeMove(rows.map((r) => r.pre5mStrictBps)),
		sameMin: summarizeMove(rows.map((r) => r.sameMinBps)),
		pre5mIncl: summarizeMove(rows.map((r) => r.pre5mInclBps)),
		post5m: summarizeMove(rows.map((r) => r.post5mBps)),
		pre1mStrict: summarizeMove(rows.map((r) => r.pre1mStrictBps)),
		post1m: summarizeMove(rows.map((r) => r.post1mBps)),
		distPct: summarizeQuantiles(rows.map((r) => r.absDistPct)),
		tteH: summarizeQuantiles(tteVals),
		tteBuckets,
		px3: buildPriceBuckets(rows, BUCKETS_3),
		px6: buildPriceBuckets(rows, BUCKETS_6),
	};
}

/**
 * Pure aggregator producing full-book `crypto_barrier` attribution, maker/taker &
 * top/random fill mechanics, price bucket calibration, and pairing/MERGE/SPLIT stats.
 */
export function aggregateWalletMechanics(
	fullBookPositions: readonly SlimPositionRow[],
	sampledCondResults: readonly SampledConditionResult[],
	globalActCounts: Readonly<Record<string, number>>,
	curve: CurveSummary,
) {
	const barrierPos: Array<{
		row: SlimPositionRow;
		spec: BarrierMarketSpec | null;
	}> = [];
	const seenEvents = new Set<string>();
	let fullBookSumTp = 0;

	for (const row of fullBookPositions) {
		fullBookSumTp += row.tp;
		const spec = parseMultiAssetBarrierSpec(row.title, "");
		if (spec || CRYPTO_BARRIER_LOOSE_RE.test(`${row.evTitle} ${row.title}`)) {
			barrierPos.push({ row, spec });
			seenEvents.add(row.eid);
		}
	}

	const byAsset: Record<string, { n: number; cost: number; pnl: number }> = {};
	const byDir: Record<string, { n: number; cost: number; pnl: number }> = {};
	const posBuckets = [
		{ label: "<0.10", lo: 0, hi: 0.1 },
		{ label: "0.10..0.90", lo: 0.1, hi: 0.9 },
		{ label: ">0.90", lo: 0.9, hi: 1.0 },
	].map(({ label, lo, hi }) => {
		const sub = barrierPos.filter(
			({ row }) =>
				row.avgPx > 0 &&
				row.avgPx >= lo &&
				(hi >= 1 ? row.avgPx <= hi : row.avgPx < hi),
		);
		const cost = sub.reduce((s, x) => s + x.row.totCost, 0);
		const pnl = sub.reduce((s, x) => s + x.row.tp, 0);
		const settled = sub.filter(
			({ row }) => row.curPx >= 0.99 || row.curPx <= 0.01,
		);
		const wins = settled.filter(({ row }) => row.curPx >= 0.99).length;
		const wAvgPx =
			cost > 0
				? sub.reduce((s, x) => s + x.row.avgPx * x.row.totCost, 0) / cost
				: null;
		return {
			b: label,
			n: sub.length,
			costUsd: r2(cost),
			pnlUsd: r2(pnl),
			avgPx: wAvgPx !== null ? r4(wAvgPx) : null,
			wrSettled: settled.length > 0 ? r4(wins / settled.length) : null,
		};
	});

	let barrierPnl = 0;
	for (const { row, spec } of barrierPos) {
		barrierPnl += row.tp;
		const asset = spec ? spec.symbol.replace("USDT", "") : "OTHER";
		const aAgg = byAsset[asset] ?? { n: 0, cost: 0, pnl: 0 };
		aAgg.n += 1;
		aAgg.cost += row.totCost;
		aAgg.pnl += row.tp;
		byAsset[asset] = aAgg;

		const dir = spec ? spec.touchDir : "unknown";
		const dAgg = byDir[dir] ?? { n: 0, cost: 0, pnl: 0 };
		dAgg.n += 1;
		dAgg.cost += row.totCost;
		dAgg.pnl += row.tp;
		byDir[dir] = dAgg;
	}

	const allFillRows = sampledCondResults.flatMap((c) => c.fillRows);
	const makerRows = allFillRows.filter((r) => !r.isTaker);
	const takerRows = allFillRows.filter((r) => r.isTaker);
	const topRows = allFillRows.filter((r) => r.stratum === "top");
	const randRows = allFillRows.filter((r) => r.stratum === "random");
	const buyRows = allFillRows.filter((r) => r.side === "BUY");
	const sellRows = allFillRows.filter((r) => r.side === "SELL");

	const untrunc = sampledCondResults.filter((c) => !c.tradesTruncated);
	const withTrades = untrunc.filter((c) => c.taggedTrades.length > 0);
	const bothBuy = withTrades.filter(
		(c) => c.yesBuyShares > 0 && c.noBuyShares > 0,
	);
	const gapsH: number[] = [];
	const combCosts: number[] = [];
	for (const c of bothBuy) {
		if (c.firstYesBuyMs !== null && c.firstNoBuyMs !== null) {
			gapsH.push(Math.abs(c.firstYesBuyMs - c.firstNoBuyMs) / HOUR_MS);
		}
		if (c.yesBuyShares > 0 && c.noBuyShares > 0) {
			combCosts.push(
				c.yesBuyCost / c.yesBuyShares + c.noBuyCost / c.noBuyShares,
			);
		}
	}
	const condActCounts: Record<string, number> = {};
	for (const c of sampledCondResults) {
		for (const [k, v] of Object.entries(c.activityCounts)) {
			condActCounts[k] = (condActCounts[k] ?? 0) + v;
		}
	}

	const driftUsd = r2(fullBookSumTp - curve.positionPnl);
	const driftPct =
		Math.abs(curve.positionPnl) > 1
			? r2((driftUsd / Math.abs(curve.positionPnl)) * 100)
			: 0;

	return {
		reconciliation: {
			curvePosPnl: r2(curve.positionPnl),
			curveEconPnl: r2(curve.economicPnl),
			fullBookSumTp: r2(fullBookSumTp),
			driftUsd,
			driftPct,
			volUsdc: r2(curve.volumeUsdc),
			trades: curve.tradeCount,
			feesPaid: r2(curve.feesPaid),
			maxDdPctFinal: r2(curve.maxDdPctOfFinal),
			mo: r2(curve.activeMonths),
		},
		fullBookBarrier: {
			tokens: barrierPos.length,
			events: seenEvents.size,
			pnlUsd: r2(barrierPnl),
			byAsset: Object.fromEntries(
				Object.entries(byAsset).map(([k, v]) => [
					k,
					{ n: v.n, costUsd: r2(v.cost), pnlUsd: r2(v.pnl) },
				]),
			),
			byDir: Object.fromEntries(
				Object.entries(byDir).map(([k, v]) => [
					k,
					{ n: v.n, costUsd: r2(v.cost), pnlUsd: r2(v.pnl) },
				]),
			),
			posBuckets,
		},
		sampling: {
			condsSampled: sampledCondResults.length,
			condsUntruncated: untrunc.length,
			condsTruncated: sampledCondResults.length - untrunc.length,
			condsWithMeta: sampledCondResults.filter((c) => c.hasMeta).length,
			condsWithTrades: withTrades.length,
			totalTaggedFills: untrunc.reduce((s, c) => s + c.taggedTrades.length, 0),
			totalJoinedFills: allFillRows.length,
		},
		byMode: {
			maker: summarizeFillSlice(makerRows),
			taker: summarizeFillSlice(takerRows),
		},
		bySide: {
			buy: {
				n: buyRows.length,
				pre5mStrict: summarizeMove(buyRows.map((r) => r.pre5mStrictBps)),
				sameMin: summarizeMove(buyRows.map((r) => r.sameMinBps)),
				post5m: summarizeMove(buyRows.map((r) => r.post5mBps)),
			},
			sell: {
				n: sellRows.length,
				pre5mStrict: summarizeMove(sellRows.map((r) => r.pre5mStrictBps)),
				sameMin: summarizeMove(sellRows.map((r) => r.sameMinBps)),
				post5m: summarizeMove(sellRows.map((r) => r.post5mBps)),
			},
		},
		byStratum: {
			top: {
				n: topRows.length,
				mkrPct:
					topRows.length > 0
						? r2(
								(topRows.filter((r) => !r.isTaker).length / topRows.length) *
									100,
							)
						: null,
				pre5mStrict: summarizeMove(topRows.map((r) => r.pre5mStrictBps)),
				post5m: summarizeMove(topRows.map((r) => r.post5mBps)),
				px3: buildPriceBuckets(topRows, BUCKETS_3),
			},
			random: {
				n: randRows.length,
				mkrPct:
					randRows.length > 0
						? r2(
								(randRows.filter((r) => !r.isTaker).length / randRows.length) *
									100,
							)
						: null,
				pre5mStrict: summarizeMove(randRows.map((r) => r.pre5mStrictBps)),
				post5m: summarizeMove(randRows.map((r) => r.post5mBps)),
				px3: buildPriceBuckets(randRows, BUCKETS_3),
			},
		},
		inventory: {
			bothYesNoBuyConds: bothBuy.length,
			pairedFrac:
				withTrades.length > 0 ? r3(bothBuy.length / withTrades.length) : null,
			medPairedGapH: gapsH.length > 0 ? r2(median(gapsH)) : null,
			medCombinedVwapCost: combCosts.length > 0 ? r4(median(combCosts)) : null,
			splitThenSellConds: sampledCondResults.filter(
				(c) => c.hasSplit && c.hasSell,
			).length,
			buyBothMergeConds: sampledCondResults.filter(
				(c) => c.yesBuyShares > 0 && c.noBuyShares > 0 && c.hasMerge,
			).length,
			buySellRoundTripConds: sampledCondResults.filter(
				(c) => c.hasBuy && c.hasSell,
			).length,
			condActCounts,
			globalActCounts,
		},
	};
}

// ---------------------------------------------------------------------------
// Live HTTP fetchers (rate-limited, retry-safe, zero secret access)
// ---------------------------------------------------------------------------

async function mapLimit<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIdx = 0;
	const workers = Math.max(1, Math.min(concurrency, items.length || 1));
	await Promise.all(
		Array.from({ length: workers }, async () => {
			while (true) {
				const idx = nextIdx;
				nextIdx += 1;
				if (idx >= items.length) return;
				results[idx] = await fn(items[idx] as T, idx);
			}
		}),
	);
	return results;
}

interface PaginatedV2<T> {
	data?: T[];
	pagination?: { next_cursor?: string | null };
	next_cursor?: string | null;
}

function extractCursor<T>(
	res: PaginatedV2<T> | null | undefined,
): string | null {
	const c = res?.pagination?.next_cursor ?? res?.next_cursor;
	return typeof c === "string" && c.trim().length > 0 ? c.trim() : null;
}

const STATUS_PRIORITY: Record<string, number> = {
	REDEEMABLE: 3,
	OPEN: 2,
	CLOSED: 1,
};

function toSlimPosition(r: Record<string, unknown>): SlimPositionRow | null {
	const tid = String(r.token_id ?? "");
	const cid = String(r.condition_id ?? "");
	if (!tid || !cid) return null;
	const rawSt = String(r.status ?? "").toUpperCase();
	const status: SlimPositionRow["status"] =
		rawSt === "REDEEMABLE" || r.redeemable === true
			? "REDEEMABLE"
			: rawSt === "OPEN"
				? "OPEN"
				: "CLOSED";
	const rp = num(r.realized_pnl);
	const up = num(r.unrealized_pnl);
	const tp =
		r.total_pnl !== null && r.total_pnl !== undefined
			? num(r.total_pnl)
			: rp + up;
	return {
		tid,
		cid,
		eid: String(r.event_id ?? r.event_slug ?? cid),
		title: String(r.title ?? ""),
		evTitle: String(r.event_title ?? r.title ?? ""),
		status,
		outcomeIdx: num(r.outcome_index),
		avgPx: num(r.avg_price),
		curPx: num(r.current_price),
		totCost: num(r.total_cost_usdc ?? r.entry_cost_usdc),
		rp,
		tp,
	};
}

function parseStrList(raw: unknown): string[] {
	if (Array.isArray(raw)) return raw.map((v) => String(v));
	if (typeof raw === "string") {
		try {
			const parsed: unknown = JSON.parse(raw);
			return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
		} catch {
			return [];
		}
	}
	return [];
}

function computeCurveSummary(
	pts: ReadonlyArray<{
		timestamp?: number;
		position_pnl?: number | null;
		economic_pnl?: number | null;
		volume_usdc?: number | null;
		trade_count?: number | null;
		fees_paid?: number | null;
	}>,
): CurveSummary {
	if (pts.length === 0) {
		return {
			positionPnl: 0,
			economicPnl: 0,
			volumeUsdc: 0,
			tradeCount: 0,
			feesPaid: 0,
			maxDdPctOfFinal: 0,
			activeMonths: 0,
		};
	}
	const sorted = [...pts].sort((a, b) => num(a.timestamp) - num(b.timestamp));
	const first = sorted[0];
	const last = sorted[sorted.length - 1];
	let peak = Number.NEGATIVE_INFINITY;
	let maxDd = 0;
	for (const p of sorted) {
		const eq = num(p.position_pnl);
		if (eq > peak) peak = eq;
		const dd = peak - eq;
		if (dd > maxDd) maxDd = dd;
	}
	const finalPos = num(last?.position_pnl);
	const spanSec = Math.max(0, num(last?.timestamp) - num(first?.timestamp));
	return {
		positionPnl: finalPos,
		economicPnl: num(last?.economic_pnl),
		volumeUsdc: num(last?.volume_usdc),
		tradeCount: num(last?.trade_count),
		feesPaid: num(last?.fees_paid),
		maxDdPctOfFinal:
			Math.abs(finalPos) > 1 ? (maxDd / Math.abs(finalPos)) * 100 : 0,
		activeMonths: spanSec / (30.4375 * 86_400),
	};
}

function coalesceTimeWindows(
	timestampsMs: readonly number[],
	padBeforeMs: number,
	padAfterMs: number,
	maxWindowSpanMs = 960 * MINUTE_MS,
): Array<{ readonly startMs: number; readonly endMs: number }> {
	if (timestampsMs.length === 0) return [];
	const sorted = [...timestampsMs].sort((a, b) => a - b);
	const windows: Array<{ startMs: number; endMs: number }> = [];
	for (const ts of sorted) {
		const s = Math.floor((ts - padBeforeMs) / MINUTE_MS) * MINUTE_MS;
		const e = Math.ceil((ts + padAfterMs) / MINUTE_MS) * MINUTE_MS;
		const last = windows[windows.length - 1];
		if (
			last &&
			s <= last.endMs + 2 * MINUTE_MS &&
			e - last.startMs <= maxWindowSpanMs
		) {
			if (e > last.endMs) last.endMs = e;
		} else {
			windows.push({ startMs: s, endMs: Math.min(s + maxWindowSpanMs, e) });
		}
	}
	return windows;
}

async function fetchJsonSimpleRetry(
	url: string,
	onError: () => void,
	timeoutMs = 15_000,
	maxAttempts = 3,
): Promise<unknown> {
	const backoffs = [400, 1_200, 2_500];
	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		try {
			const res = await fetch(url, {
				headers: { "User-Agent": "CogniPoly-BarrierPeers/1.0" },
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (res.ok) return await res.json();
			if (
				(res.status === 429 || res.status >= 500) &&
				attempt < maxAttempts - 1
			) {
				await new Promise((r) => setTimeout(r, backoffs[attempt] ?? 1_200));
				continue;
			}
			onError();
			return null;
		} catch {
			if (attempt < maxAttempts - 1) {
				await new Promise((r) => setTimeout(r, backoffs[attempt] ?? 1_200));
				continue;
			}
			onError();
			return null;
		}
	}
	onError();
	return null;
}

function serializeCompact(payload: unknown): string {
	const raw = JSON.stringify(payload);
	if (Buffer.byteLength(raw, "utf8") <= MAX_RESULT_BYTES) return raw;
	return JSON.stringify({
		truncated: true,
		originalBytes: Buffer.byteLength(raw, "utf8"),
	});
}

function writeResultFile(payload: unknown): string {
	const serialized = serializeCompact(payload);
	const target = process.env.POLY_RESEARCH_RESULT_FILE;
	if (target) {
		writeFileSync(resolve(target), serialized, "utf8");
	}
	return serialized;
}

async function fetchPositionsWalk(
	wallet: string,
	status: "OPEN" | "REDEEMABLE" | "CLOSED",
	sortDir: "DESC" | "ASC",
	maxPages: number,
	cacheDir: string,
	onErr: () => void,
): Promise<{ rows: SlimPositionRow[]; truncated: boolean; lastRp: number }> {
	const rows: SlimPositionRow[] = [];
	let cursor: string | null = null;
	let pages = 0;
	let truncated = false;
	const seen = new Set<string>();
	let lastRp =
		sortDir === "DESC" ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
	while (pages < maxPages) {
		const params = new URLSearchParams({ user: wallet, status, limit: "1000" });
		if (status === "CLOSED") {
			params.set("sort_by", "REALIZED_PNL");
			params.set("sort_direction", sortDir);
		}
		if (cursor) params.set("cursor", cursor);
		const url = `${DATA_API}/v2/positions?${params.toString()}`;
		let res: PaginatedV2<Record<string, unknown>> | null = null;
		try {
			res = await cachedFetchJson<PaginatedV2<Record<string, unknown>>>(url, {
				namespace: `bp_pos_${wallet.slice(0, 10)}_${status}_${sortDir}`,
				ttlMs: 3_600_000,
				maxRetries: 3,
				cacheDir,
			});
		} catch (err) {
			onErr();
			logNon404(`pos ${status}`, err);
			truncated = true;
			break;
		}
		const batch = Array.isArray(res?.data) ? res.data : [];
		for (const item of batch) {
			const s = toSlimPosition(item);
			if (s) {
				rows.push(s);
				lastRp = s.rp;
			}
		}
		pages += 1;
		const nxt = extractCursor(res);
		if (!nxt || batch.length === 0) break;
		if (seen.has(nxt)) {
			truncated = true;
			break;
		}
		seen.add(nxt);
		cursor = nxt;
		if (pages === maxPages) truncated = true;
	}
	return { rows, truncated, lastRp };
}

async function fetchFullBook(
	wallet: string,
	maxClosedPages: number,
	cacheDir: string,
	onErr: () => void,
): Promise<{ deduped: SlimPositionRow[]; truncated: boolean }> {
	const open = await fetchPositionsWalk(
		wallet,
		"OPEN",
		"DESC",
		Math.min(60, Math.max(15, Math.floor(maxClosedPages / 2))),
		cacheDir,
		onErr,
	);
	const closedDesc = await fetchPositionsWalk(
		wallet,
		"CLOSED",
		"DESC",
		maxClosedPages,
		cacheDir,
		onErr,
	);
	let closedAscRows: SlimPositionRow[] = [];
	let closedTrunc = closedDesc.truncated;
	if (closedDesc.truncated) {
		const descIds = new Set(closedDesc.rows.map((r) => r.tid));
		const asc = await fetchPositionsWalk(
			wallet,
			"CLOSED",
			"ASC",
			maxClosedPages,
			cacheDir,
			onErr,
		);
		closedAscRows = asc.rows;
		const overlap =
			asc.rows.some((r) => descIds.has(r.tid)) ||
			closedDesc.lastRp <= asc.lastRp;
		closedTrunc = !overlap && (closedDesc.truncated || asc.truncated);
	}
	const redInOpen = open.rows.filter((r) => r.status === "REDEEMABLE").length;
	const red =
		!open.truncated && redInOpen > 0
			? { rows: [] as SlimPositionRow[], truncated: false }
			: await fetchPositionsWalk(
					wallet,
					"REDEEMABLE",
					"DESC",
					40,
					cacheDir,
					onErr,
				);

	const byTid = new Map<string, SlimPositionRow>();
	for (const r of [
		...open.rows,
		...closedDesc.rows,
		...closedAscRows,
		...red.rows,
	]) {
		const prev = byTid.get(r.tid);
		if (
			!prev ||
			(STATUS_PRIORITY[r.status] ?? 0) > (STATUS_PRIORITY[prev.status] ?? 0)
		) {
			byTid.set(r.tid, r);
		}
	}
	return {
		deduped: [...byTid.values()],
		truncated: open.truncated || closedTrunc || red.truncated,
	};
}

async function fetchConditionTrades(
	wallet: string,
	cid: string,
	takerOnly: boolean,
	maxPages: number,
	cacheDir: string,
	onErr: () => void,
): Promise<{ rows: RawTradeV2[]; truncated: boolean }> {
	const rows: RawTradeV2[] = [];
	let cursor: string | null = null;
	let pages = 0;
	let truncated = false;
	while (pages < maxPages) {
		const params = new URLSearchParams({
			user: wallet,
			condition: cid,
			taker_only: String(takerOnly),
			limit: "500",
		});
		if (cursor) params.set("cursor", cursor);
		const url = `${DATA_API}/v2/trades?${params.toString()}`;
		let res: PaginatedV2<RawTradeV2> | null = null;
		try {
			res = await cachedFetchJson<PaginatedV2<RawTradeV2>>(url, {
				namespace: `bp_tr_${wallet.slice(0, 10)}_${takerOnly ? "t" : "a"}`,
				ttlMs: 3_600_000,
				maxRetries: 3,
				cacheDir,
			});
		} catch (err) {
			onErr();
			logNon404(`trades ${cid}`, err);
			truncated = true;
			break;
		}
		const batch = Array.isArray(res?.data) ? res.data : [];
		rows.push(...batch);
		pages += 1;
		cursor = extractCursor(res);
		if (!cursor || batch.length === 0) break;
		if (pages === maxPages) truncated = true;
	}
	return { rows, truncated };
}

async function fetchActivity(
	wallet: string,
	maxPages: number,
	cacheDir: string,
	onErr: () => void,
	opts: { readonly cid?: string; readonly activityType?: string },
): Promise<{ rows: ActivityRowV2[]; truncated: boolean }> {
	const rows: ActivityRowV2[] = [];
	let cursor: string | null = null;
	let pages = 0;
	let truncated = false;
	while (pages < maxPages) {
		const params = new URLSearchParams({ user: wallet, limit: "500" });
		if (opts.cid) params.set("condition", opts.cid);
		if (opts.activityType) params.set("type", opts.activityType);
		if (cursor) params.set("cursor", cursor);
		const url = `${DATA_API}/v2/activity?${params.toString()}`;
		let res: PaginatedV2<ActivityRowV2> | null = null;
		try {
			res = await cachedFetchJson<PaginatedV2<ActivityRowV2>>(url, {
				namespace: `bp_act_${wallet.slice(0, 10)}`,
				ttlMs: 3_600_000,
				maxRetries: 3,
				cacheDir,
			});
		} catch (err) {
			onErr();
			logNon404(`activity ${opts.cid ?? opts.activityType ?? "global"}`, err);
			truncated = true;
			break;
		}
		const batch = Array.isArray(res?.data) ? res.data : [];
		rows.push(...batch);
		pages += 1;
		cursor = extractCursor(res);
		if (!cursor || batch.length === 0) break;
		if (pages === maxPages) truncated = true;
	}
	return { rows, truncated };
}

async function fetchGammaMarketMeta(
	cid: string,
	onErr: () => void,
): Promise<{
	readonly spec: BarrierMarketSpec;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly yesWon: 0 | 1;
	readonly windowStartMs: number;
	readonly endMs: number;
} | null> {
	let raw = await fetchJsonSimpleRetry(
		`${GAMMA_API}/markets?condition_ids=${encodeURIComponent(cid)}&closed=true`,
		onErr,
	);
	let arr = Array.isArray(raw) ? raw : [];
	if (arr.length === 0) {
		raw = await fetchJsonSimpleRetry(
			`${GAMMA_API}/markets?condition_ids=${encodeURIComponent(cid)}`,
			onErr,
		);
		arr = Array.isArray(raw) ? raw : [];
	}
	if (arr.length === 0) {
		raw = await fetchJsonSimpleRetry(
			`${GAMMA_API}/markets?condition_id=${encodeURIComponent(cid)}&closed=true`,
			onErr,
		);
		arr = Array.isArray(raw) ? raw : [];
	}
	const rec = arr.find(
		(item) =>
			item &&
			typeof item === "object" &&
			String(
				(item as Record<string, unknown>).conditionId ?? "",
			).toLowerCase() === cid.toLowerCase(),
	) as Record<string, unknown> | undefined;
	if (!rec) return null;
	const spec = parseMultiAssetBarrierSpec(
		String(rec.question ?? rec.title ?? ""),
		String(rec.groupItemTitle ?? ""),
	);
	if (!spec) return null;
	const outcomes = parseStrList(rec.outcomes);
	const tokens = parseStrList(rec.clobTokenIds);
	const prices = parseStrList(rec.outcomePrices).map(Number);
	if (outcomes.length < 2 || tokens.length < 2 || prices.length < 2)
		return null;
	const yesIdx = outcomes.findIndex((o) => o.trim().toLowerCase() === "yes");
	if (yesIdx < 0) return null;
	const noIdx = yesIdx === 0 ? 1 : 0;
	const pYes = prices[yesIdx] ?? 0.5;
	const pNo = prices[noIdx] ?? 0.5;
	if (!(pYes >= 0.99 && pNo <= 0.01) && !(pNo >= 0.99 && pYes <= 0.01)) {
		return null;
	}
	const endMs = Date.parse(String(rec.endDate ?? ""));
	if (!Number.isFinite(endMs) || endMs <= 0) return null;
	const rawStartMs = Date.parse(String(rec.startDate ?? rec.createdAt ?? ""));
	const windowStartMs =
		Number.isFinite(rawStartMs) &&
		rawStartMs > 0 &&
		rawStartMs < endMs - HOUR_MS
			? rawStartMs
			: endMs - 7 * DAY_MS;
	const yesTokenId = tokens[yesIdx] ?? "";
	const noTokenId = tokens[noIdx] ?? "";
	if (!yesTokenId || !noTokenId) return null;
	return {
		spec,
		yesTokenId,
		noTokenId,
		yesWon: pYes >= 0.99 ? 1 : 0,
		windowStartMs,
		endMs,
	};
}

async function fetchBinance1mWindow(
	symbol: SupportedBinanceSymbol,
	startMs: number,
	endMs: number,
	onErr: () => void,
): Promise<Kline1m[]> {
	const url = `${BINANCE_API}/api/v3/klines?symbol=${symbol}&interval=1m&startTime=${Math.floor(startMs)}&endTime=${Math.floor(endMs)}&limit=1000`;
	const raw = await fetchJsonSimpleRetry(url, onErr);
	const rows = Array.isArray(raw) ? raw : [];
	const out: Kline1m[] = [];
	for (const item of rows) {
		if (!Array.isArray(item) || item.length < 7) continue;
		const openMs = Number(item[0]);
		const open = Number(item[1]);
		const high = Number(item[2]);
		const low = Number(item[3]);
		const close = Number(item[4]);
		const closeMs = Number(item[6]);
		if (
			Number.isFinite(openMs) &&
			Number.isFinite(closeMs) &&
			Number.isFinite(open) &&
			open > 0 &&
			Number.isFinite(close) &&
			close > 0
		) {
			out.push({
				openMs: Math.floor(openMs / MINUTE_MS) * MINUTE_MS,
				closeMs,
				open,
				high: Number.isFinite(high) && high > 0 ? high : Math.max(open, close),
				low: Number.isFinite(low) && low > 0 ? low : Math.min(open, close),
				close,
			});
		}
	}
	return out;
}

async function findFirstTouch1mMs(
	meta: Omit<ConditionMeta, "firstTouchMs">,
	onErr1h: () => void,
	onErr1m: () => void,
): Promise<number | null> {
	const hit = (high: number, low: number): boolean =>
		meta.spec.touchDir === "up"
			? high >= meta.spec.barrier
			: low <= meta.spec.barrier;
	const endScanMs = meta.endMs + HOUR_MS;
	let cur = Math.floor(meta.windowStartMs / HOUR_MS) * HOUR_MS;
	let firstHourOpen: number | null = null;
	let guard = 0;
	while (cur < endScanMs && guard < 10) {
		guard += 1;
		const segEnd = Math.min(endScanMs, cur + 1000 * HOUR_MS - 1);
		const url = `${BINANCE_API}/api/v3/klines?symbol=${meta.spec.symbol}&interval=1h&startTime=${cur}&endTime=${segEnd}&limit=1000`;
		const raw = await fetchJsonSimpleRetry(url, onErr1h);
		const rows = Array.isArray(raw) ? raw : [];
		for (const item of rows) {
			if (!Array.isArray(item) || item.length < 7) continue;
			const openMs = Number(item[0]);
			const high = Number(item[2]);
			const low = Number(item[3]);
			const closeMs = Number(item[6]);
			if (closeMs < meta.windowStartMs || openMs > endScanMs) continue;
			if (Number.isFinite(high) && Number.isFinite(low) && hit(high, low)) {
				firstHourOpen = Math.floor(openMs / HOUR_MS) * HOUR_MS;
				break;
			}
		}
		if (firstHourOpen !== null) break;
		cur = segEnd + 1;
	}
	if (firstHourOpen === null) return null;
	const bars = await fetchBinance1mWindow(
		meta.spec.symbol,
		firstHourOpen,
		firstHourOpen + HOUR_MS - 1,
		onErr1m,
	);
	const first = bars.find(
		(b) =>
			b.closeMs >= meta.windowStartMs &&
			b.openMs <= endScanMs &&
			hit(b.high, b.low),
	);
	return first ? first.openMs : firstHourOpen;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const walletRaw = parseCliFlag(args, "--wallet") ?? "";
	if (!/^0x[a-f0-9]{40}$/i.test(walletRaw)) {
		throw new Error("--wallet 0x<40-hex> is required");
	}
	const wallet = walletRaw.toLowerCase();
	const maxConds = Math.max(
		4,
		Math.min(80, Number(parseCliFlag(args, "--max-conds") ?? "36")),
	);
	const maxClosedPages = Math.max(
		10,
		Math.min(200, Number(parseCliFlag(args, "--max-closed-pages") ?? "120")),
	);
	const maxTradePages = Math.max(
		1,
		Math.min(12, Number(parseCliFlag(args, "--max-trade-pages") ?? "6")),
	);
	const cacheDir = resolve(
		parseCliFlag(args, "--cache-dir") ?? DEFAULT_CACHE_ROOT,
	);
	const outPath = parseCliFlag(args, "--out");

	let httpErrors = 0;
	const errorsBySource: Record<string, number> = {
		dataApi: 0,
		gamma: 0,
		binance1m: 0,
		binance1h: 0,
	};
	const incErr = (src: keyof typeof errorsBySource) => () => {
		httpErrors += 1;
		errorsBySource[src] = (errorsBySource[src] ?? 0) + 1;
	};

	const pnlRes = await cachedFetchJson<{
		data?: {
			points?: Array<{
				timestamp?: number;
				position_pnl?: number | null;
				economic_pnl?: number | null;
				volume_usdc?: number | null;
				trade_count?: number | null;
				fees_paid?: number | null;
			}>;
		};
	}>(`${DATA_API}/v2/user-pnl?user=${wallet}&interval=all&fidelity=1d`, {
		namespace: "bp_pnl",
		ttlMs: 3_600_000,
		maxRetries: 3,
		cacheDir,
	});
	const curve = computeCurveSummary(pnlRes?.data?.points ?? []);

	const book = await fetchFullBook(
		wallet,
		maxClosedPages,
		cacheDir,
		incErr("dataApi"),
	);

	// Global activity type counts (exact probes bounded at 4 pages = 2,000 rows each).
	const globalActCounts: Record<string, string> = {};
	await Promise.all(
		(["MERGE", "SPLIT", "CONVERSION", "REDEEM"] as const).map(async (t) => {
			const res = await fetchActivity(wallet, 4, cacheDir, incErr("dataApi"), {
				activityType: t,
			});
			globalActCounts[t] = res.truncated
				? `${res.rows.length}+`
				: String(res.rows.length);
		}),
	);

	// Aggregate settled crypto_barrier conditions for stratified sampling.
	const condAgg = new Map<
		string,
		{ absPnl: number; spec: BarrierMarketSpec }
	>();
	for (const row of book.deduped) {
		if (row.status === "OPEN") continue;
		const spec = parseMultiAssetBarrierSpec(row.title, "");
		if (!spec) continue;
		const prev = condAgg.get(row.cid);
		if (!prev) {
			condAgg.set(row.cid, { absPnl: Math.abs(row.tp), spec });
		} else {
			prev.absPnl += Math.abs(row.tp);
		}
	}
	const sortedTop = [...condAgg.entries()].sort(
		(a, b) => b[1].absPnl - a[1].absPnl,
	);
	const topQuota = Math.min(Math.ceil(maxConds * 0.45), sortedTop.length);
	const pickedTop = sortedTop.slice(0, topQuota).map(([cid]) => ({
		cid,
		stratum: "top" as const,
	}));
	const topSet = new Set(pickedTop.map((x) => x.cid));
	const remaining = [...condAgg.keys()]
		.filter((cid) => !topSet.has(cid))
		.sort((a, b) => fnv1a32(a) - fnv1a32(b));
	const randQuota = Math.min(maxConds - pickedTop.length, remaining.length);
	const pickedRand = remaining.slice(0, randQuota).map((cid) => ({
		cid,
		stratum: "random" as const,
	}));
	const sampleList = [...pickedTop, ...pickedRand];

	// Fetch Gamma meta + per-condition trades + activity.
	interface CondRawBundle {
		readonly cid: string;
		readonly stratum: "top" | "random";
		readonly metaBase: Omit<ConditionMeta, "firstTouchMs"> | null;
		readonly tagged: readonly TaggedTradeRow[];
		readonly tradesTruncated: boolean;
		readonly actCounts: Readonly<Record<string, number>>;
	}

	const rawBundles = await mapLimit(sampleList, 4, async ({ cid, stratum }) => {
		const [metaBase, trAll, trTkr, act] = await Promise.all([
			fetchGammaMarketMeta(cid, incErr("gamma")),
			fetchConditionTrades(
				wallet,
				cid,
				false,
				maxTradePages,
				cacheDir,
				incErr("dataApi"),
			),
			fetchConditionTrades(
				wallet,
				cid,
				true,
				maxTradePages,
				cacheDir,
				incErr("dataApi"),
			),
			fetchActivity(wallet, 3, cacheDir, incErr("dataApi"), { cid }),
		]);
		const tagRes = tagConditionMakerTaker(
			trAll.rows,
			trTkr.rows,
			trAll.truncated,
			trTkr.truncated,
		);
		const actCounts: Record<string, number> = {};
		for (const a of act.rows) {
			const ty = String(a.type ?? "UNKNOWN").toUpperCase();
			actCounts[ty] = (actCounts[ty] ?? 0) + 1;
		}
		return {
			cid,
			stratum,
			metaBase,
			tagged: tagRes.tagged,
			tradesTruncated: tagRes.skippedTruncated,
			actCounts,
		} satisfies CondRawBundle;
	});

	// Locate first touch 1m timestamp for resolved YES barrier conditions (where fills could be post-touch).
	const touchMsByCid = new Map<string, number | null>();
	await mapLimit(
		rawBundles.filter(
			(b) => b.metaBase !== null && !b.tradesTruncated && b.tagged.length > 0,
		),
		4,
		async (b) => {
			const mb = b.metaBase as Omit<ConditionMeta, "firstTouchMs">;
			if (mb.yesWon === 0) {
				touchMsByCid.set(b.cid, null);
				return;
			}
			const tMs = await findFirstTouch1mMs(
				mb,
				incErr("binance1h"),
				incErr("binance1m"),
			);
			touchMsByCid.set(b.cid, tMs);
		},
	);

	// Coalesce Binance 1m windows per symbol covering [fillMs - 6m, fillMs + 6m].
	const tsBySym = new Map<SupportedBinanceSymbol, number[]>();
	for (const b of rawBundles) {
		if (!b.metaBase || b.tradesTruncated) continue;
		const list = tsBySym.get(b.metaBase.spec.symbol) ?? [];
		for (const t of b.tagged) list.push(t.fillMs);
		tsBySym.set(b.metaBase.spec.symbol, list);
	}
	const klinesBySym = new Map<SupportedBinanceSymbol, Map<number, Kline1m>>();
	for (const [sym, tsList] of tsBySym.entries()) {
		const wins = coalesceTimeWindows(tsList, 6 * MINUTE_MS, 6 * MINUTE_MS);
		const map = new Map<number, Kline1m>();
		await mapLimit(wins, 4, async (w) => {
			const bars = await fetchBinance1mWindow(
				sym,
				w.startMs,
				w.endMs,
				incErr("binance1m"),
			);
			for (const bar of bars) map.set(bar.openMs, bar);
		});
		klinesBySym.set(sym, map);
	}

	// Build final condition results.
	const sampledCondResults: SampledConditionResult[] = rawBundles.map((b) => {
		const mb = b.metaBase;
		const meta: ConditionMeta | null = mb
			? { ...mb, firstTouchMs: touchMsByCid.get(b.cid) ?? null }
			: null;
		const kMap = meta
			? (klinesBySym.get(meta.spec.symbol) ?? new Map())
			: new Map();
		const fillRows: FillMechanicsRow[] = [];
		let yesBuyShares = 0;
		let yesBuyCost = 0;
		let noBuyShares = 0;
		let noBuyCost = 0;
		let firstYesBuyMs: number | null = null;
		let firstNoBuyMs: number | null = null;
		let hasBuy = false;
		let hasSell = false;

		if (meta && !b.tradesTruncated) {
			for (const f of b.tagged) {
				if (f.side === "BUY") {
					hasBuy = true;
					const isYes = f.tokenId === meta.yesTokenId;
					if (isYes) {
						yesBuyShares += f.size;
						yesBuyCost += f.size * f.price;
						if (firstYesBuyMs === null || f.fillMs < firstYesBuyMs) {
							firstYesBuyMs = f.fillMs;
						}
					} else {
						noBuyShares += f.size;
						noBuyCost += f.size * f.price;
						if (firstNoBuyMs === null || f.fillMs < firstNoBuyMs) {
							firstNoBuyMs = f.fillMs;
						}
					}
				} else {
					hasSell = true;
				}
				const fm = computeFillMechanics(f, meta, b.stratum, kMap);
				if (fm) fillRows.push(fm);
			}
		}

		return {
			cid: b.cid,
			stratum: b.stratum,
			spec: meta?.spec ?? null,
			tradesTruncated: b.tradesTruncated,
			hasMeta: meta !== null,
			taggedTrades: b.tagged,
			fillRows,
			activityCounts: b.actCounts,
			yesBuyShares,
			yesBuyCost,
			noBuyShares,
			noBuyCost,
			firstYesBuyMs,
			firstNoBuyMs,
			hasSplit: (b.actCounts.SPLIT ?? 0) > 0,
			hasMerge: (b.actCounts.MERGE ?? 0) > 0,
			hasSell: hasSell || (b.actCounts.SELL ?? 0) > 0,
			hasBuy,
		};
	});

	const globalActNumeric: Record<string, number> = {};
	for (const [k, v] of Object.entries(globalActCounts)) {
		globalActNumeric[k] = Number.parseInt(v, 10) || 0;
	}
	const summary = aggregateWalletMechanics(
		book.deduped,
		sampledCondResults,
		globalActNumeric,
		curve,
	);
	const report = {
		wallet,
		fullBookTruncated: book.truncated,
		globalActProbeRaw: globalActCounts,
		httpErrors,
		errorsBySource,
		...summary,
	};
	if (outPath) {
		saveJson(resolve(outPath), report);
	}
	const serialized = writeResultFile(report);
	process.stdout.write(`${serialized}\n`);
}

function isMainModule(): boolean {
	if (typeof process.argv[1] !== "string") return false;
	try {
		return (
			import.meta.url ===
			pathToFileURL(realpathSync(resolve(process.argv[1]))).href
		);
	} catch {
		return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
	}
}

if (isMainModule()) {
	main().catch((err) => {
		console.error(
			JSON.stringify({
				error: err instanceof Error ? err.message : String(err),
			}),
		);
		process.exit(1);
	});
}
