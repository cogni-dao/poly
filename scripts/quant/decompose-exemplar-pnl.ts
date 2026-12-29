#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/decompose-exemplar-pnl.ts
 * Purpose: Stage A + Stage B exemplar P&L attribution CLI for Polymarket public wallets.
 *   Reconciles CLOSED + REDEEMABLE + OPEN Data API v2 positions against /v2/user-pnl,
 *   checks activity/trades execution mode, joins representative CLOB live `fd` fee schedules,
 *   and outputs the full dollar waterfall by market family, price band, family x band,
 *   month, H1/H2 chronology, faithfulness overlap vs a tested slice, and event-clustered stats.
 * Scope: Read-only CLI under scripts/quant/ only; never imported by production runtime or writes orders.
 * Invariants:
 *   - Anchors wallet totals on /v2/user-pnl (Trap #12 guard against SPLIT/CONVERSION inflation).
 *   - Never omits REDEEMABLE rows (unredeemed $0 losers) and filters status === "OPEN" strictly.
 *   - Never double-subtracts entry_fees_usdc on CLOSED rows (realized_pnl already includes fees).
 *   - Uses pagination.next_cursor (fallback next_cursor) with meet-in-the-middle ASC+DESC when truncated.
 *   - Default HTTP concurrency <= 2 via polymarket-research-lib HostLimiter; caches under .context/tmp/.
 * Side-effects: Rate-limited GET requests to data-api, gamma-api, and clob.polymarket.com; writes cache and --out JSON.
 * Links: https://poly.cognidao.org/knowledge/quant-proof-checklist,
 *   https://poly.cognidao.org/knowledge/polymarket-data-api-v2,
 *   https://poly.cognidao.org/knowledge/trader-go1000,
 *   https://poly.cognidao.org/work/items/spike.5046
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI research tool

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type ClobMarketInfo,
	cachedFetchJson,
	clusterEventStats,
	computeTakerFee,
	DEFAULT_CACHE_ROOT,
	type FeeDescriptor,
	getClobMarket,
	logNon404,
	mean,
	parseCliFlag,
	saveJson,
	stddev,
} from "./polymarket-research-lib";

export const DEFAULT_GO1000_WALLET =
	"0x20f35464cb70c0a0b1c4baa512c119875b1737f8";

export type MarketFamily =
	| "crypto_daily_above"
	| "crypto_hourly_above"
	| "crypto_intraday_updown"
	| "crypto_bucket"
	| "crypto_barrier"
	| "crypto_other"
	| "sports"
	| "weather"
	| "politics_macro"
	| "other";

export type PriceBand =
	| "lt_0.50"
	| "0.50_to_0.85"
	| "0.85_to_0.95"
	| "0.95_to_0.995"
	| "gt_0.995";

export const PRICE_BAND_ORDER: readonly PriceBand[] = [
	"lt_0.50",
	"0.50_to_0.85",
	"0.85_to_0.95",
	"0.95_to_0.995",
	"gt_0.995",
];

export interface UserPnlPoint {
	timestamp: number;
	realized_pnl?: number;
	realized_market_pnl?: number;
	realized_lp_pnl?: number;
	realized_combo_pnl?: number;
	unrealized_pnl?: number;
	fees_refunded?: number;
	maker_rebate?: number;
	taker_rebate?: number;
	reward_income?: number;
	yield_income?: number;
	referral_income?: number;
	wallet_income?: number;
	position_pnl?: number;
}

export interface UserPnlResponse {
	data?: {
		proxy_wallet?: string;
		points?: UserPnlPoint[];
	};
}

export interface PositionRowV2 {
	proxy_wallet?: string;
	token_id: string;
	condition_id: string;
	current_size?: number;
	total_size?: number;
	avg_price?: number;
	entry_cost_usdc?: number;
	entry_fees_usdc?: number;
	total_cost_usdc?: number;
	current_price?: number;
	current_value?: number;
	realized_pnl?: number;
	unrealized_pnl?: number;
	total_pnl?: number;
	status: string;
	redeemable?: boolean;
	mergeable?: boolean;
	negative_risk?: boolean;
	title?: string;
	slug?: string;
	event_id?: string;
	event_slug?: string;
	event_title?: string;
	outcome?: string;
	outcome_index?: number;
	end_date?: string;
	last_event_at?: string | number;
	timestamp?: number;
}

export interface ActivityRowV2 {
	proxy_wallet?: string;
	timestamp?: number;
	condition_id?: string;
	type?: string;
	side?: string;
	size?: number;
	usdc_size?: number;
	price?: number;
	token_id?: string;
	transaction_hash?: string;
}

export interface TradeRowV2 {
	proxy_wallet?: string;
	side?: string;
	token_id?: string;
	condition_id?: string;
	size?: number;
	price?: number;
	timestamp?: number;
	transaction_hash?: string;
	role?: string;
	maker?: string;
	taker?: string;
}

interface PaginatedV2Response<T> {
	data?: T[];
	pagination?: {
		next_cursor?: string | null;
		has_more?: boolean;
		total?: number;
	};
	next_cursor?: string | null;
}

export interface ClassifiedPosition {
	tokenId: string;
	conditionId: string;
	eventId: string;
	status: "CLOSED" | "REDEEMABLE" | "OPEN";
	family: MarketFamily;
	priceBand: PriceBand;
	title: string;
	slug: string;
	endDate: string;
	monthKey: string;
	eventTsSec: number;
	avgPrice: number;
	shares: number;
	notionalUsd: number;
	recordedEntryFeeUsd: number;
	economicPnlUsd: number;
	returnPct: number;
	won: boolean | null;
	negativeRisk: boolean;
}

export interface BucketStats {
	count: number;
	nEvents: number;
	closedCount: number;
	redeemableCount: number;
	openCount: number;
	upsetCount: number;
	winRatePct: number | null;
	notionalUsd: number;
	recordedEntryFeeUsd: number;
	economicPnlUsd: number;
	meanRetPct: number;
	roiPct: number;
	liveFdRepricedFeeUsd: number;
	liveFdDeltaVsRecordedUsd: number;
	liveFdRepricedPnlUsd: number;
	feeDivergenceWarning: string | null;
	eventTStat: number;
	exBest3Usd: number;
	exBest5Usd: number;
	h1PnlUsd: number;
	h2PnlUsd: number;
	liveFdUsed: FeeDescriptor | null;
}

export interface FaithfulnessSlice {
	sliceLabel: string;
	positionCount: number;
	positionSharePct: number;
	notionalUsd: number;
	notionalSharePct: number;
	economicPnlUsd: number;
	pnlSharePctOfNet: number | null;
	pnlSharePctOfGrossPos: number | null;
	executionModeNote: string;
}

export interface CurveMetrics {
	firstTs: number | null;
	lastTs: number | null;
	midpointTs: number | null;
	days: number;
	finalPositionPnlUsd: number;
	finalRealizedPnlUsd: number;
	finalUnrealizedPnlUsd: number;
	finalWalletIncomeUsd: number;
	finalMakerRebateUsd: number;
	finalTakerRebateUsd: number;
	finalRewardIncomeUsd: number;
	finalFeesRefundedUsd: number;
	maxDrawdownUsd: number;
	h1PnlUsd: number;
	h2PnlUsd: number;
	h1SharpeAnn: number;
	h2SharpeAnn: number;
	fullSharpeAnn: number;
}

export interface ExemplarAttributionReport {
	generatedAt: string;
	wallet: string;
	cacheDir: string;
	reconciliation: {
		userPnlPositionPnlUsd: number;
		summedClosedPnlUsd: number;
		summedRedeemablePnlUsd: number;
		summedOpenPnlUsd: number;
		summedTotalPnlUsd: number;
		driftUsd: number;
		driftPct: number | null;
		trap12Suspected: boolean;
		closedRowCount: number;
		redeemableRowCount: number;
		openRowCount: number;
		closedTruncated: boolean;
		closedOverlapped: boolean;
		redeemableTruncated: boolean;
		openTruncated: boolean;
	};
	curve: CurveMetrics;
	activityAudit: {
		rowsScanned: number;
		truncated: boolean;
		countsByType: Record<string, number>;
		usdcByType: Record<string, number>;
		buyCount: number;
		sellCount: number;
	};
	makerTakerAudit: {
		sampleAllCount: number;
		sampleTakerOnlyCount: number;
		sampleAllTruncated: boolean;
		sampleTakerTruncated: boolean;
		estimatedMakerSharePct: number | null;
		priceBandTradeCounts: Record<PriceBand, number>;
		above995SharePct: number | null;
		note: string;
	};
	representativeLiveFd: Record<
		string,
		{ conditionId: string; fd: FeeDescriptor | null; feeBasis: string }
	>;
	feeDivergenceWarning: string | null;
	activeMidpointTsSec: number | null;
	byFamily: Record<string, BucketStats>;
	byPriceBand: Record<string, BucketStats>;
	byFamilyAndBand: Record<string, BucketStats>;
	byMonth: Record<string, BucketStats>;
	faithfulnessVsSpike5046: FaithfulnessSlice;
	faithfulnessVsAllCryptoAbove95_995: FaithfulnessSlice;
	verdict: {
		code:
			| "EXEMPLAR_EXPLAINED_NON_TRANSFERABLE"
			| "TRANSFERABLE_MECHANISM_UNCOVERED"
			| "MULTI_PERIOD_UNPROVEN"
			| "INCOMPLETE_DATA";
		reasons: string[];
		survivingBuckets: Array<{
			key: string;
			count: number;
			nEvents: number;
			economicPnlUsd: number;
			liveFdRepricedPnlUsd: number;
			h1PnlUsd: number;
			h2PnlUsd: number;
			eventTStat: number;
		}>;
		nonTransferableAttributedUsd: number;
		transferableUntestedUsd: number;
	};
}

export interface DecomposeArgs {
	wallet: string;
	outPath: string;
	cacheDir: string;
	maxClosedPages: number;
	maxActivityPages: number;
	maxTradePages: number;
	maxFdProbesPerFamily: number;
}

export function parseDecomposeArgs(args: string[]): DecomposeArgs {
	const wallet = (
		parseCliFlag(args, "--wallet") ?? DEFAULT_GO1000_WALLET
	).toLowerCase();
	if (!/^0x[a-f0-9]{40}$/.test(wallet)) {
		throw new Error(`Invalid --wallet address: ${wallet}`);
	}
	const cacheDir = resolve(
		parseCliFlag(args, "--cache-dir") ??
			`${DEFAULT_CACHE_ROOT}/../exemplar-attribution-cache`,
	);
	const outPath = resolve(
		parseCliFlag(args, "--out") ?? `${cacheDir}/${wallet.slice(0, 10)}.json`,
	);
	const parsePosInt = (flag: string, fallback: number): number => {
		const raw = parseCliFlag(args, flag);
		if (raw === undefined) return fallback;
		const n = Number(raw);
		if (!Number.isInteger(n) || n < 1 || n > 2000) {
			throw new Error(`Invalid ${flag}: ${raw}`);
		}
		return n;
	};
	return {
		wallet,
		outPath,
		cacheDir,
		maxClosedPages: parsePosInt("--max-closed-pages", 120),
		maxActivityPages: parsePosInt("--max-activity-pages", 40),
		maxTradePages: parsePosInt("--max-trade-pages", 10),
		maxFdProbesPerFamily: parsePosInt("--max-fd-probes", 2),
	};
}

export function num(v: unknown): number {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
}

export function round2(v: number): number {
	return Math.round(v * 100) / 100;
}

export function round4(v: number): number {
	return Math.round(v * 10_000) / 10_000;
}

/** Extract cursor across Polymarket Data API v2 pagination shapes. */
export function extractNextCursor<T>(
	res: PaginatedV2Response<T>,
): string | null {
	const c = res?.pagination?.next_cursor ?? res?.next_cursor;
	if (typeof c === "string" && c.trim().length > 0) return c.trim();
	return null;
}

/** Classify a Polymarket position row into structural market families. */
export function classifyMarketFamily(row: {
	title?: string;
	slug?: string;
	event_slug?: string;
	event_title?: string;
}): MarketFamily {
	const title = String(row.title ?? "");
	const slug = String(row.slug ?? "");
	const evSlug = String(row.event_slug ?? "");
	const evTitle = String(row.event_title ?? "");
	const text = `${title} ${slug} ${evSlug} ${evTitle}`.toLowerCase();

	const isCrypto =
		/\b(bitcoin|btc|ethereum|eth|solana|sol|xrp|dogecoin|doge|bnb|crypto|cardano|ada|sui|avax|hyperliquid|hype|chainlink|link|litecoin|ltc|zcash|zec|ethena|ena|uniswap|uni|pump\.fun)\b/.test(
			text,
		);

	if (isCrypto) {
		if (
			/\b(up or down|updown)\b/.test(text) ||
			/\b(5m|15m|1h|4h|5-minute|15-minute|5 min|15 min|1 hour|4 hour)\b/.test(
				text,
			)
		) {
			return "crypto_intraday_updown";
		}
		if (
			/\b(reach|hit|dip to|dip below|touch|drop to|fall to|pump to|above .* by |below .* by |all[\s-]time high|ath)\b/.test(
				title.toLowerCase(),
			) ||
			/\b(what price will .* hit|hit-on-|dip-to-|reach-)\b/.test(text)
		) {
			return "crypto_barrier";
		}
		if (
			/\b(between|range)\b/.test(title.toLowerCase()) ||
			/\$[\d,]+(?:\.\d+)?\s*[–-]\s*\$?[\d,]+/.test(title) ||
			/\b\d+k?\s*-\s*\d+k?\b/.test(title.toLowerCase())
		) {
			return "crypto_bucket";
		}
		if (/\b(above|below|greater than|less than|over|under)\b/.test(text)) {
			const hasHour =
				/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*(?:et|est|edt|utc|pt|pst|pdt)?\b/i.test(
					`${title} ${evTitle}`,
				) || /-\d{1,2}(?:am|pm)-et\b/i.test(`${slug} ${evSlug}`);
			return hasHour ? "crypto_hourly_above" : "crypto_daily_above";
		}
		return "crypto_other";
	}

	if (
		/\b(temperature|weather|highest temp|lowest temp|rain|snow|hurricane|celsius|fahrenheit)\b/.test(
			text,
		)
	) {
		return "weather";
	}
	if (
		/\b(nba|nfl|nhl|mlb|cfb|cbb|soccer|football|epl|ucl|tennis|atp|wta|ufc|mma|boxing|golf|pga|f1|esports|cs2|dota|lol|valorant)\b/.test(
			text,
		) ||
		/\bvs\.?\s/i.test(title)
	) {
		return "sports";
	}
	if (
		/\b(election|president|senate|house|governor|trump|biden|fed|fomc|interest rate|cpi|inflation|gdp|tariff|recession|payroll|unemployment|treasury|sp500|s&p|nasdaq|oil|gold|earnings)\b/.test(
			text,
		)
	) {
		return "politics_macro";
	}
	return "other";
}

export function classifyPriceBand(price: number): PriceBand {
	if (!Number.isFinite(price) || price < 0.5) return "lt_0.50";
	if (price < 0.85) return "0.50_to_0.85";
	if (price < 0.95) return "0.85_to_0.95";
	if (price <= 0.995) return "0.95_to_0.995";
	return "gt_0.995";
}

export function parseTimestampSec(row: PositionRowV2): number {
	if (typeof row.timestamp === "number" && Number.isFinite(row.timestamp)) {
		return row.timestamp > 1e12
			? Math.floor(row.timestamp / 1000)
			: row.timestamp;
	}
	if (
		typeof row.last_event_at === "number" &&
		Number.isFinite(row.last_event_at)
	) {
		return row.last_event_at > 1e12
			? Math.floor(row.last_event_at / 1000)
			: row.last_event_at;
	}
	if (typeof row.last_event_at === "string") {
		const ms = Date.parse(row.last_event_at);
		if (Number.isFinite(ms)) return Math.floor(ms / 1000);
	}
	if (typeof row.end_date === "string" && row.end_date.length >= 10) {
		const ms = Date.parse(row.end_date);
		if (Number.isFinite(ms)) return Math.floor(ms / 1000);
	}
	return 0;
}

export function monthKeyFromTs(tsSec: number, endDate?: string): string {
	if (tsSec > 0) {
		return new Date(tsSec * 1000).toISOString().slice(0, 7);
	}
	if (typeof endDate === "string" && /^\d{4}-\d{2}/.test(endDate)) {
		return endDate.slice(0, 7);
	}
	return "unknown";
}

/** Subtype key for live CLOB fd probing (separates 5m/15m/1h/4h/1d updown fee regimes). */
export function feeSubtypeKey(row: {
	family: MarketFamily;
	slug?: string;
	title?: string;
}): string {
	if (row.family !== "crypto_intraday_updown") return row.family;
	const text = `${row.slug ?? ""} ${row.title ?? ""}`.toLowerCase();
	if (/\b5m\b|5-minute|5 min/.test(text)) return "crypto_intraday_updown:5m";
	if (/\b15m\b|15-minute|15 min/.test(text))
		return "crypto_intraday_updown:15m";
	if (/\b4h\b|4 hour/.test(text)) return "crypto_intraday_updown:4h";
	if (/\b1d\b|up-or-down-on-/.test(text)) return "crypto_intraday_updown:1d";
	if (/\b1h\b|am-et|pm-et|\b1 hour/.test(text))
		return "crypto_intraday_updown:1h";
	return "crypto_intraday_updown:other";
}

/** Find the timestamp where cumulative position notional crosses 50% (avoids ramp-period degeneracy). */
export function computeActiveMidpointTsSec(
	rows: readonly ClassifiedPosition[],
): number | null {
	const dated = rows
		.filter((r) => r.eventTsSec > 0 && r.notionalUsd > 0)
		.sort((a, b) => a.eventTsSec - b.eventTsSec);
	if (dated.length === 0) return null;
	const totalNotional = dated.reduce((s, r) => s + r.notionalUsd, 0);
	const half = totalNotional / 2;
	let cum = 0;
	for (const r of dated) {
		cum += r.notionalUsd;
		if (cum >= half) return r.eventTsSec;
	}
	return dated.at(-1)?.eventTsSec ?? null;
}

export function isMultiPeriodDegenerate(
	rows: readonly ClassifiedPosition[],
	midpointTsSec: number | null,
): boolean {
	if (midpointTsSec === null) return true;
	let h1Notional = 0;
	let h2Notional = 0;
	let h1Count = 0;
	let h2Count = 0;
	for (const r of rows) {
		if (r.eventTsSec <= 0) continue;
		if (r.eventTsSec <= midpointTsSec) {
			h1Notional += r.notionalUsd;
			h1Count++;
		} else {
			h2Notional += r.notionalUsd;
			h2Count++;
		}
	}
	const total = h1Notional + h2Notional;
	if (total <= 0 || h1Count < 10 || h2Count < 10) return true;
	return h1Notional / total < 0.05 || h2Notional / total < 0.05;
}

/**
 * Compute economic P&L for one /v2/positions row following polymarket-data-api-v2 rules:
 * - CLOSED: realized_pnl (vendor cost already includes entry fees; never double-subtract).
 * - REDEEMABLE: current_size * current_price - total_cost_usdc (unredeemed $0 losers included).
 * - OPEN: current_size * current_price - total_cost_usdc (never sum realized_pnl here).
 */
export function classifyPositionRow(
	row: PositionRowV2,
): ClassifiedPosition | null {
	if (!row.token_id || !row.condition_id) return null;
	const rawStatus = String(row.status ?? "").toUpperCase();
	const status: "CLOSED" | "REDEEMABLE" | "OPEN" =
		rawStatus === "CLOSED"
			? "CLOSED"
			: rawStatus === "REDEEMABLE" || row.redeemable === true
				? "REDEEMABLE"
				: "OPEN";

	const avgPrice = num(row.avg_price);
	const totalSize = num(row.total_size);
	const currentSize = num(row.current_size);
	const hasCurrentPrice =
		row.current_price !== null &&
		row.current_price !== undefined &&
		Number.isFinite(Number(row.current_price));
	const currentPrice = hasCurrentPrice ? Number(row.current_price) : 0;
	const entryCost = num(row.entry_cost_usdc);
	const totalCost = num(row.total_cost_usdc);
	const entryFees = num(row.entry_fees_usdc);

	let shares = 0;
	let notionalUsd = 0;
	let economicPnlUsd = 0;
	let won: boolean | null = null;

	if (status === "CLOSED") {
		shares = totalSize > 0 ? totalSize : currentSize;
		// On CLOSED rows entry_cost_usdc is often 0 and total_cost_usdc holds only entry fees.
		notionalUsd =
			shares > 0 && avgPrice > 0
				? shares * avgPrice
				: entryCost > 0
					? entryCost
					: 0;
		economicPnlUsd = num(row.realized_pnl);
		if (hasCurrentPrice && currentPrice >= 0.99) won = true;
		else if (hasCurrentPrice && currentPrice <= 0.01) won = false;
		else won = economicPnlUsd > 0;
	} else {
		shares = currentSize > 0 ? currentSize : totalSize;
		const costBasis = totalCost > 0 ? totalCost : entryCost + entryFees;
		notionalUsd = costBasis > 0 ? costBasis : shares * avgPrice;
		const mktValue =
			currentSize >= 0 && hasCurrentPrice
				? currentSize * currentPrice
				: num(row.current_value);
		economicPnlUsd = mktValue - costBasis;
		if (status === "REDEEMABLE") {
			won = hasCurrentPrice
				? currentPrice >= 0.5
				: num(row.current_value) >= costBasis * 0.5;
		} else {
			won = null;
		}
	}

	const returnPct =
		notionalUsd > 1e-6 ? (economicPnlUsd / notionalUsd) * 100 : 0;
	const eventTsSec = parseTimestampSec(row);

	return {
		tokenId: row.token_id,
		conditionId: row.condition_id,
		eventId: String(row.event_id ?? row.event_slug ?? row.condition_id),
		status,
		family: classifyMarketFamily(row),
		priceBand: classifyPriceBand(avgPrice),
		title: String(row.title ?? ""),
		slug: String(row.slug ?? ""),
		endDate: String(row.end_date ?? ""),
		monthKey: monthKeyFromTs(eventTsSec, row.end_date),
		eventTsSec,
		avgPrice,
		shares,
		notionalUsd,
		recordedEntryFeeUsd: entryFees,
		economicPnlUsd,
		returnPct,
		won,
		negativeRisk: Boolean(row.negative_risk),
	};
}

/** Deduplicate position rows by token_id:condition_id (last-wins). */
export function dedupePositions(
	rows: readonly PositionRowV2[],
): PositionRowV2[] {
	const map = new Map<string, PositionRowV2>();
	for (const r of rows) {
		if (!r?.token_id || !r?.condition_id) continue;
		map.set(`${r.token_id}:${r.condition_id}`, r);
	}
	return [...map.values()];
}

export function computeCurveMetrics(
	points: readonly UserPnlPoint[],
): CurveMetrics {
	const sorted = [...points]
		.filter((p) => Number.isFinite(p.timestamp))
		.sort((a, b) => a.timestamp - b.timestamp);
	if (sorted.length === 0) {
		return {
			firstTs: null,
			lastTs: null,
			midpointTs: null,
			days: 0,
			finalPositionPnlUsd: 0,
			finalRealizedPnlUsd: 0,
			finalUnrealizedPnlUsd: 0,
			finalWalletIncomeUsd: 0,
			finalMakerRebateUsd: 0,
			finalTakerRebateUsd: 0,
			finalRewardIncomeUsd: 0,
			finalFeesRefundedUsd: 0,
			maxDrawdownUsd: 0,
			h1PnlUsd: 0,
			h2PnlUsd: 0,
			h1SharpeAnn: 0,
			h2SharpeAnn: 0,
			fullSharpeAnn: 0,
		};
	}

	const first = sorted[0] as UserPnlPoint;
	const last = sorted.at(-1) as UserPnlPoint;
	const midIdx = Math.floor(sorted.length / 2);
	const midPt = sorted[midIdx] as UserPnlPoint;
	const midVal = num(midPt.position_pnl);
	const firstVal = num(first.position_pnl);
	const lastVal = num(last.position_pnl);

	let peak = firstVal;
	let maxDd = 0;
	const dailyAll: number[] = [];
	const dailyH1: number[] = [];
	const dailyH2: number[] = [];
	for (let i = 0; i < sorted.length; i++) {
		const v = num(sorted[i]?.position_pnl);
		if (v > peak) peak = v;
		const dd = peak - v;
		if (dd > maxDd) maxDd = dd;
		if (i > 0) {
			const prev = num(sorted[i - 1]?.position_pnl);
			const diff = v - prev;
			dailyAll.push(diff);
			if (i <= midIdx) dailyH1.push(diff);
			else dailyH2.push(diff);
		}
	}

	const sharpe = (xs: number[]): number => {
		const sd = stddev(xs);
		if (xs.length < 3 || sd <= 0) return 0;
		return round2((mean(xs) / sd) * Math.sqrt(365));
	};

	const days = Math.max(1, (last.timestamp - first.timestamp) / 86_400);
	return {
		firstTs: first.timestamp,
		lastTs: last.timestamp,
		midpointTs: midPt.timestamp,
		days: round2(days),
		finalPositionPnlUsd: round2(lastVal),
		finalRealizedPnlUsd: round2(num(last.realized_pnl)),
		finalUnrealizedPnlUsd: round2(num(last.unrealized_pnl)),
		finalWalletIncomeUsd: round2(num(last.wallet_income)),
		finalMakerRebateUsd: round2(num(last.maker_rebate)),
		finalTakerRebateUsd: round2(num(last.taker_rebate)),
		finalRewardIncomeUsd: round2(num(last.reward_income)),
		finalFeesRefundedUsd: round2(num(last.fees_refunded)),
		maxDrawdownUsd: round2(maxDd),
		h1PnlUsd: round2(midVal - firstVal),
		h2PnlUsd: round2(lastVal - midVal),
		h1SharpeAnn: sharpe(dailyH1),
		h2SharpeAnn: sharpe(dailyH2),
		fullSharpeAnn: sharpe(dailyAll),
	};
}

/** Reprice a position bucket using live CLOB `fd` taker fee schedule keyed by subtype. */
export function aggregateBucket(
	rows: readonly ClassifiedPosition[],
	midpointTsSec: number | null,
	liveFdMap: Readonly<Record<string, FeeDescriptor | null>>,
): BucketStats {
	let closedCount = 0;
	let redeemableCount = 0;
	let openCount = 0;
	let winCount = 0;
	let settledCount = 0;
	let upsetCount = 0;
	let notionalUsd = 0;
	let recordedEntryFeeUsd = 0;
	let economicPnlUsd = 0;
	let liveFdRepricedFeeUsd = 0;
	let h1PnlUsd = 0;
	let h2PnlUsd = 0;
	const usedKeys = new Set<string>();

	const clusterRows: Array<{ eventId: string; ret: number; pnlUsd: number }> =
		[];

	for (const r of rows) {
		if (r.status === "CLOSED") closedCount++;
		else if (r.status === "REDEEMABLE") redeemableCount++;
		else openCount++;

		notionalUsd += r.notionalUsd;
		recordedEntryFeeUsd += r.recordedEntryFeeUsd;
		economicPnlUsd += r.economicPnlUsd;

		if (r.won !== null) {
			settledCount++;
			if (r.won) winCount++;
			else upsetCount++;
		}

		const subKey = feeSubtypeKey(r);
		const fd = liveFdMap[subKey] ?? liveFdMap[r.family] ?? null;
		usedKeys.add(subKey);
		// Position rows reflect buy-side taker fills; reprice taker fee at avgPrice under live fd.
		const repricedFee = computeTakerFee(r.shares, r.avgPrice, fd);
		liveFdRepricedFeeUsd += repricedFee;
		const deltaFee = repricedFee - r.recordedEntryFeeUsd;
		const repricedPnl = r.economicPnlUsd - deltaFee;

		if (midpointTsSec !== null && r.eventTsSec > 0) {
			if (r.eventTsSec <= midpointTsSec) h1PnlUsd += repricedPnl;
			else h2PnlUsd += repricedPnl;
		}

		if (r.notionalUsd > 1e-6) {
			clusterRows.push({
				eventId: r.eventId,
				ret: repricedPnl / r.notionalUsd,
				pnlUsd: repricedPnl,
			});
		}
	}

	const stats = clusterEventStats(clusterRows);
	const liveFdDeltaVsRecordedUsd = liveFdRepricedFeeUsd - recordedEntryFeeUsd;
	const liveFdRepricedPnlUsd = economicPnlUsd - liveFdDeltaVsRecordedUsd;
	const singleKey = usedKeys.size === 1 ? [...usedKeys][0] : undefined;
	const feeDivergenceWarning =
		recordedEntryFeeUsd > 1 &&
		Math.abs(liveFdDeltaVsRecordedUsd) / recordedEntryFeeUsd > 0.25
			? `Repriced fee ($${round2(liveFdRepricedFeeUsd)}) diverges >25% from recorded ($${round2(recordedEntryFeeUsd)}).`
			: null;

	return {
		count: rows.length,
		nEvents: stats.nEvents,
		closedCount,
		redeemableCount,
		openCount,
		upsetCount,
		winRatePct:
			settledCount > 0 ? round2((winCount / settledCount) * 100) : null,
		notionalUsd: round2(notionalUsd),
		recordedEntryFeeUsd: round2(recordedEntryFeeUsd),
		economicPnlUsd: round2(economicPnlUsd),
		meanRetPct: round4(stats.meanEvRet * 100),
		roiPct:
			notionalUsd > 1e-6
				? round4((liveFdRepricedPnlUsd / notionalUsd) * 100)
				: 0,
		liveFdRepricedFeeUsd: round2(liveFdRepricedFeeUsd),
		liveFdDeltaVsRecordedUsd: round2(liveFdDeltaVsRecordedUsd),
		liveFdRepricedPnlUsd: round2(liveFdRepricedPnlUsd),
		feeDivergenceWarning,
		eventTStat: round2(stats.tEv),
		exBest3Usd: round2(stats.exBest3),
		exBest5Usd: round2(stats.exBest5),
		h1PnlUsd: round2(h1PnlUsd),
		h2PnlUsd: round2(h2PnlUsd),
		liveFdUsed: singleKey ? (liveFdMap[singleKey] ?? null) : null,
	};
}

export function groupAndAggregate(
	rows: readonly ClassifiedPosition[],
	keyFn: (r: ClassifiedPosition) => string,
	midpointTsSec: number | null,
	liveFdMap: Readonly<Record<string, FeeDescriptor | null>>,
): Record<string, BucketStats> {
	const groups = new Map<string, ClassifiedPosition[]>();
	for (const r of rows) {
		const k = keyFn(r);
		const arr = groups.get(k) ?? [];
		arr.push(r);
		groups.set(k, arr);
	}
	const out: Record<string, BucketStats> = {};
	const sortedKeys = [...groups.keys()].sort((a, b) => {
		const pnlA = (groups.get(a) ?? []).reduce(
			(s, r) => s + r.economicPnlUsd,
			0,
		);
		const pnlB = (groups.get(b) ?? []).reduce(
			(s, r) => s + r.economicPnlUsd,
			0,
		);
		return Math.abs(pnlB) - Math.abs(pnlA);
	});
	for (const k of sortedKeys) {
		out[k] = aggregateBucket(groups.get(k) ?? [], midpointTsSec, liveFdMap);
	}
	return out;
}

export function computeFaithfulnessSlice(
	all: readonly ClassifiedPosition[],
	sliceLabel: string,
	predicate: (r: ClassifiedPosition) => boolean,
	executionModeNote: string,
): FaithfulnessSlice {
	const matched = all.filter(predicate);
	const totalNotional = all.reduce((s, r) => s + r.notionalUsd, 0);
	const totalNetPnl = all.reduce((s, r) => s + r.economicPnlUsd, 0);
	const grossPosPnl = all.reduce(
		(s, r) => s + Math.max(0, r.economicPnlUsd),
		0,
	);
	const sliceNotional = matched.reduce((s, r) => s + r.notionalUsd, 0);
	const slicePnl = matched.reduce((s, r) => s + r.economicPnlUsd, 0);

	return {
		sliceLabel,
		positionCount: matched.length,
		positionSharePct:
			all.length > 0 ? round2((matched.length / all.length) * 100) : 0,
		notionalUsd: round2(sliceNotional),
		notionalSharePct:
			totalNotional > 0 ? round2((sliceNotional / totalNotional) * 100) : 0,
		economicPnlUsd: round2(slicePnl),
		pnlSharePctOfNet:
			Math.abs(totalNetPnl) > 1 ? round2((slicePnl / totalNetPnl) * 100) : null,
		pnlSharePctOfGrossPos:
			grossPosPnl > 1 ? round2((slicePnl / grossPosPnl) * 100) : null,
		executionModeNote,
	};
}

/**
 * Evaluate attribution verdict against the quant-proof-checklist Type-II residual closure rule.
 * Uses a unified 10% drift gate, guards all 3 pagination flags, and emits MULTI_PERIOD_UNPROVEN
 * when active-volume halves are degenerate instead of mislabeling profitable buckets non-transferable.
 */
export function evaluateAttributionVerdict(
	byFamilyAndBand: Readonly<Record<string, BucketStats>>,
	driftPct: number | null,
	closedTruncated: boolean,
	closedOverlapped: boolean,
	totalPositiveTargetUsd: number,
	opts?: {
		redeemableTruncated?: boolean;
		openTruncated?: boolean;
		multiPeriodDegenerate?: boolean;
	},
): ExemplarAttributionReport["verdict"] {
	const reasons: string[] = [];
	if (driftPct === null || Math.abs(driftPct) > 10) {
		reasons.push(
			`Position ledger drift ${driftPct ?? "unknown"}% exceeds 10% reconciliation threshold.`,
		);
		return {
			code: "INCOMPLETE_DATA",
			reasons,
			survivingBuckets: [],
			nonTransferableAttributedUsd: 0,
			transferableUntestedUsd: round2(Math.max(0, totalPositiveTargetUsd)),
		};
	}
	if (
		(closedTruncated && !closedOverlapped) ||
		opts?.redeemableTruncated ||
		opts?.openTruncated
	) {
		reasons.push(
			"Positions pagination truncated (CLOSED without overlap, REDEEMABLE, or OPEN).",
		);
		return {
			code: "INCOMPLETE_DATA",
			reasons,
			survivingBuckets: [],
			nonTransferableAttributedUsd: 0,
			transferableUntestedUsd: round2(Math.max(0, totalPositiveTargetUsd)),
		};
	}

	if (opts?.multiPeriodDegenerate) {
		reasons.push(
			"Active-volume H1/H2 halves are degenerate (<5% notional or <10 trades in one half).",
		);
		return {
			code: "MULTI_PERIOD_UNPROVEN",
			reasons,
			survivingBuckets: [],
			nonTransferableAttributedUsd: 0,
			transferableUntestedUsd: round2(Math.max(0, totalPositiveTargetUsd)),
		};
	}

	const survivingBuckets = Object.entries(byFamilyAndBand)
		.filter(
			([, s]) =>
				s.count >= 20 &&
				s.nEvents >= 10 &&
				s.liveFdRepricedPnlUsd > 0 &&
				s.h1PnlUsd > 0 &&
				s.h2PnlUsd > 0,
		)
		.sort((a, b) => b[1].liveFdRepricedPnlUsd - a[1].liveFdRepricedPnlUsd)
		.map(([key, s]) => ({
			key,
			count: s.count,
			nEvents: s.nEvents,
			economicPnlUsd: s.economicPnlUsd,
			liveFdRepricedPnlUsd: s.liveFdRepricedPnlUsd,
			h1PnlUsd: s.h1PnlUsd,
			h2PnlUsd: s.h2PnlUsd,
			eventTStat: s.eventTStat,
		}));

	const transferableUntestedUsd = survivingBuckets.reduce(
		(s, b) => s + b.liveFdRepricedPnlUsd,
		0,
	);
	const nonTransferableAttributedUsd = Math.max(
		0,
		totalPositiveTargetUsd - transferableUntestedUsd,
	);

	if (survivingBuckets.length > 0) {
		reasons.push(
			`${survivingBuckets.length} bucket(s) stay positive after live-fd repricing in BOTH active-volume H1 and H2 (e.g. ${survivingBuckets[0]?.key}: $${survivingBuckets[0]?.liveFdRepricedPnlUsd}).`,
		);
		return {
			code: "TRANSFERABLE_MECHANISM_UNCOVERED",
			reasons,
			survivingBuckets,
			nonTransferableAttributedUsd: round2(nonTransferableAttributedUsd),
			transferableUntestedUsd: round2(transferableUntestedUsd),
		};
	}

	reasons.push(
		"Zero family x price-band buckets (count>=20, nEvents>=10) remained positive in both active-volume H1 and H2 after live-fd repricing.",
	);
	return {
		code: "EXEMPLAR_EXPLAINED_NON_TRANSFERABLE",
		reasons,
		survivingBuckets: [],
		nonTransferableAttributedUsd: round2(nonTransferableAttributedUsd),
		transferableUntestedUsd: 0,
	};
}

async function fetchPositionsPageWalk(
	wallet: string,
	status: "CLOSED" | "REDEEMABLE" | "OPEN",
	sortDir: "DESC" | "ASC",
	maxPages: number,
	cacheDir: string,
): Promise<{ rows: PositionRowV2[]; truncated: boolean }> {
	const out: PositionRowV2[] = [];
	let cursor: string | null = null;
	let truncated = false;
	const seenCursors = new Set<string>();

	for (let page = 0; page < maxPages; page++) {
		const params = new URLSearchParams({
			user: wallet,
			status,
			sort_by: "TIMESTAMP",
			sort_direction: sortDir,
			limit: "1000",
		});
		if (cursor) params.set("cursor", cursor);
		const url = `https://data-api.polymarket.com/v2/positions?${params.toString()}`;
		const res = await cachedFetchJson<PaginatedV2Response<PositionRowV2>>(url, {
			namespace: `positions-${status.toLowerCase()}-${sortDir.toLowerCase()}`,
			ttlMs: 3_600_000,
			maxRetries: 4,
			cacheDir,
		});
		const batch = Array.isArray(res?.data) ? res.data : [];
		out.push(...batch);
		const next = extractNextCursor(res);
		if (!next || batch.length === 0) {
			truncated = false;
			break;
		}
		if (seenCursors.has(next)) {
			truncated = true;
			break;
		}
		seenCursors.add(next);
		cursor = next;
		if (page === maxPages - 1) {
			truncated = true;
		}
	}
	return { rows: out, truncated };
}

async function fetchActivityWalk(
	wallet: string,
	maxPages: number,
	cacheDir: string,
): Promise<{ rows: ActivityRowV2[]; truncated: boolean }> {
	const out: ActivityRowV2[] = [];
	let cursor: string | null = null;
	let truncated = false;
	const seenCursors = new Set<string>();

	for (let page = 0; page < maxPages; page++) {
		const params = new URLSearchParams({ user: wallet, limit: "1000" });
		if (cursor) params.set("cursor", cursor);
		const url = `https://data-api.polymarket.com/v2/activity?${params.toString()}`;
		const res = await cachedFetchJson<PaginatedV2Response<ActivityRowV2>>(url, {
			namespace: "activity",
			ttlMs: 3_600_000,
			maxRetries: 3,
			cacheDir,
		});
		const batch = Array.isArray(res?.data) ? res.data : [];
		out.push(...batch);
		const next = extractNextCursor(res);
		if (!next || batch.length === 0) break;
		if (seenCursors.has(next)) {
			truncated = true;
			break;
		}
		seenCursors.add(next);
		cursor = next;
		if (page === maxPages - 1) truncated = true;
	}
	return { rows: out, truncated };
}

async function fetchTradesSample(
	wallet: string,
	takerOnly: boolean,
	maxPages: number,
	cacheDir: string,
): Promise<{ rows: TradeRowV2[]; truncated: boolean }> {
	const out: TradeRowV2[] = [];
	let cursor: string | null = null;
	let truncated = false;
	const seenCursors = new Set<string>();

	for (let page = 0; page < maxPages; page++) {
		const params = new URLSearchParams({
			user: wallet,
			taker_only: String(takerOnly),
			limit: "1000",
		});
		if (cursor) params.set("cursor", cursor);
		const url = `https://data-api.polymarket.com/v2/trades?${params.toString()}`;
		const res = await cachedFetchJson<PaginatedV2Response<TradeRowV2>>(url, {
			namespace: takerOnly ? "trades-taker" : "trades-all",
			ttlMs: 3_600_000,
			maxRetries: 3,
			cacheDir,
		});
		const batch = Array.isArray(res?.data) ? res.data : [];
		out.push(...batch);
		const next = extractNextCursor(res);
		if (!next || batch.length === 0) break;
		if (seenCursors.has(next)) {
			truncated = true;
			break;
		}
		seenCursors.add(next);
		cursor = next;
		if (page === maxPages - 1) truncated = true;
	}
	return { rows: out, truncated };
}

async function probeLiveFdByFamily(
	positions: readonly ClassifiedPosition[],
	maxProbesPerKey: number,
	cacheDir: string,
): Promise<{
	liveFdMap: Record<string, FeeDescriptor | null>;
	details: ExemplarAttributionReport["representativeLiveFd"];
}> {
	const byKey = new Map<string, ClassifiedPosition[]>();
	for (const p of positions) {
		const k = feeSubtypeKey(p);
		const arr = byKey.get(k) ?? [];
		arr.push(p);
		byKey.set(k, arr);
	}
	const liveFdMap: Record<string, FeeDescriptor | null> = {};
	const details: ExemplarAttributionReport["representativeLiveFd"] = {};

	for (const [subKey, candidates] of byKey.entries()) {
		// Prefer OPEN or newest positions because resolved older markets may lack live fd.
		const sorted = [...candidates].sort((a, b) => {
			const openBoostA = a.status === "OPEN" ? 1 : 0;
			const openBoostB = b.status === "OPEN" ? 1 : 0;
			if (openBoostA !== openBoostB) return openBoostB - openBoostA;
			return b.eventTsSec - a.eventTsSec;
		});

		const tried = new Set<string>();
		let found: ClobMarketInfo | null = null;
		let chosenCid = "";
		for (const c of sorted) {
			if (tried.size >= maxProbesPerKey) break;
			if (tried.has(c.conditionId)) continue;
			tried.add(c.conditionId);
			const info = await getClobMarket(c.conditionId, 86_400_000, cacheDir);
			const fd = info?.fd;
			if (
				fd &&
				Number.isFinite(fd.r) &&
				Number.isFinite(fd.e ?? 1) &&
				typeof fd.to === "boolean"
			) {
				found = info;
				chosenCid = c.conditionId;
				break;
			}
			if (!chosenCid) chosenCid = c.conditionId;
		}
		liveFdMap[subKey] = found?.fd ?? null;
		details[subKey] = {
			conditionId: chosenCid,
			fd: found?.fd ?? null,
			feeBasis: found?.fd ? "live_clob_fd" : "no_fd_returned_treated_as_0",
		};
	}
	return { liveFdMap, details };
}

function summarizeActivity(rows: readonly ActivityRowV2[]): {
	countsByType: Record<string, number>;
	usdcByType: Record<string, number>;
	buyCount: number;
	sellCount: number;
} {
	const countsByType: Record<string, number> = {};
	const usdcByType: Record<string, number> = {};
	let buyCount = 0;
	let sellCount = 0;
	for (const r of rows) {
		const t = String(r.type ?? "UNKNOWN").toUpperCase();
		countsByType[t] = (countsByType[t] ?? 0) + 1;
		usdcByType[t] = round2((usdcByType[t] ?? 0) + num(r.usdc_size));
		if (t === "TRADE") {
			const s = String(r.side ?? "").toUpperCase();
			if (s === "BUY") buyCount++;
			else if (s === "SELL") sellCount++;
		}
	}
	return { countsByType, usdcByType, buyCount, sellCount };
}

function summarizeTradesSample(
	allRows: readonly TradeRowV2[],
	takerRows: readonly TradeRowV2[],
	allTruncated: boolean,
	takerTruncated: boolean,
): ExemplarAttributionReport["makerTakerAudit"] {
	const bandCounts: Record<PriceBand, number> = {
		"lt_0.50": 0,
		"0.50_to_0.85": 0,
		"0.85_to_0.95": 0,
		"0.95_to_0.995": 0,
		"gt_0.995": 0,
	};
	for (const r of allRows) {
		bandCounts[classifyPriceBand(num(r.price))]++;
	}
	const above995SharePct =
		allRows.length > 0
			? round2((bandCounts["gt_0.995"] / allRows.length) * 100)
			: null;

	// If both samples hit the same page cap, compare timestamps overlap or mark null if incomparable.
	let estimatedMakerSharePct: number | null = null;
	let note = "";
	if (allRows.length > 0 && !allTruncated && !takerTruncated) {
		estimatedMakerSharePct = round2(
			(Math.max(0, allRows.length - takerRows.length) / allRows.length) * 100,
		);
		note = "Full untruncated trades comparison (taker_only=false vs true).";
	} else if (allRows.length > 0 && takerRows.length > 0) {
		const takerTx = new Set(
			takerRows
				.map(
					(r) =>
						`${r.transaction_hash ?? ""}:${r.token_id ?? ""}:${r.size ?? ""}`,
				)
				.filter((k) => !k.startsWith(":")),
		);
		let matched = 0;
		let comparable = 0;
		let minTakerTs = Number.POSITIVE_INFINITY;
		for (const r of takerRows) {
			const ts = num(r.timestamp);
			if (ts < minTakerTs) minTakerTs = ts;
		}
		for (const r of allRows) {
			if (num(r.timestamp) >= minTakerTs) {
				comparable++;
				const k = `${r.transaction_hash ?? ""}:${r.token_id ?? ""}:${r.size ?? ""}`;
				if (takerTx.has(k)) matched++;
			}
		}
		if (comparable > 0) {
			estimatedMakerSharePct = round2(
				((comparable - matched) / comparable) * 100,
			);
			note = `Matched on overlapping window (n=${comparable} prints since ts=${minTakerTs}); truncated=${allTruncated}/${takerTruncated}.`;
		} else {
			note = `No timestamp overlap between samples (truncated=${allTruncated}/${takerTruncated}).`;
		}
	}
	return {
		sampleAllCount: allRows.length,
		sampleTakerOnlyCount: takerRows.length,
		sampleAllTruncated: allTruncated,
		sampleTakerTruncated: takerTruncated,
		estimatedMakerSharePct,
		priceBandTradeCounts: bandCounts,
		above995SharePct,
		note,
	};
}

function printWaterfall(report: ExemplarAttributionReport): void {
	const r = report.reconciliation;
	console.log(`\n=== EXEMPLAR ATTRIBUTION WATERFALL: ${report.wallet} ===`);
	console.log(
		`Reconciliation: /v2/user-pnl=$${r.userPnlPositionPnlUsd} | Sum(C+R+O)=$${r.summedTotalPnlUsd} (CLOSED=$${r.summedClosedPnlUsd}, REDEEMABLE=$${r.summedRedeemablePnlUsd}, OPEN=$${r.summedOpenPnlUsd}) | Drift=$${r.driftUsd} (${r.driftPct}%) | Trap12=${r.trap12Suspected}`,
	);
	console.log(
		`Rows: CLOSED=${r.closedRowCount} (trunc=${r.closedTruncated}, overlap=${r.closedOverlapped}) | REDEEMABLE=${r.redeemableRowCount} (trunc=${r.redeemableTruncated}) | OPEN=${r.openRowCount} (trunc=${r.openTruncated})`,
	);
	const c = report.curve;
	const midIso = report.activeMidpointTsSec
		? new Date(report.activeMidpointTsSec * 1000).toISOString().slice(0, 10)
		: "none";
	console.log(
		`Curve (${c.days}d): calH1=$${c.h1PnlUsd} (Sh=${c.h1SharpeAnn}) | calH2=$${c.h2PnlUsd} (Sh=${c.h2SharpeAnn}) | activeMid=${midIso} | MaxDD=$${c.maxDrawdownUsd} | rebates(m/t)=$${c.finalMakerRebateUsd}/$${c.finalTakerRebateUsd} | rewards=$${c.finalRewardIncomeUsd}`,
	);
	if (report.feeDivergenceWarning) {
		console.log(`FEE WARNING: ${report.feeDivergenceWarning}`);
	}
	console.log(
		`Activity (${report.activityAudit.rowsScanned} rows, trunc=${report.activityAudit.truncated}): BUY=${report.activityAudit.buyCount}, SELL=${report.activityAudit.sellCount}, types=${JSON.stringify(report.activityAudit.countsByType)}`,
	);
	console.log(
		`Trades sample: all=${report.makerTakerAudit.sampleAllCount}, taker=${report.makerTakerAudit.sampleTakerOnlyCount}, estMaker%=${report.makerTakerAudit.estimatedMakerSharePct}%, >99.5c%=${report.makerTakerAudit.above995SharePct}%`,
	);
	console.log("\n--- By Market Family ---");
	for (const [k, s] of Object.entries(report.byFamily)) {
		console.log(
			`  ${k.padEnd(24)} n=${String(s.count).padStart(5)} ev=${String(s.nEvents).padStart(4)} pnl=$${String(s.economicPnlUsd).padStart(10)} liveFdPnl=$${String(s.liveFdRepricedPnlUsd).padStart(10)} H1=$${String(s.h1PnlUsd).padStart(9)} H2=$${String(s.h2PnlUsd).padStart(9)} t=${s.eventTStat} ups=${s.upsetCount} fd=${s.liveFdUsed?.r ?? "none"}`,
		);
	}
	console.log("\n--- By Entry Price Band ---");
	for (const b of PRICE_BAND_ORDER) {
		const s = report.byPriceBand[b];
		if (!s) continue;
		console.log(
			`  ${b.padEnd(16)} n=${String(s.count).padStart(5)} ev=${String(s.nEvents).padStart(4)} pnl=$${String(s.economicPnlUsd).padStart(10)} liveFdPnl=$${String(s.liveFdRepricedPnlUsd).padStart(10)} H1=$${String(s.h1PnlUsd).padStart(9)} H2=$${String(s.h2PnlUsd).padStart(9)} t=${s.eventTStat} ups=${s.upsetCount} win=${s.winRatePct}%`,
		);
	}
	console.log("\n--- Top Family x Price Band (by |PnL|) ---");
	for (const [k, s] of Object.entries(report.byFamilyAndBand).slice(0, 15)) {
		console.log(
			`  ${k.padEnd(38)} n=${String(s.count).padStart(5)} pnl=$${String(s.economicPnlUsd).padStart(10)} liveFdPnl=$${String(s.liveFdRepricedPnlUsd).padStart(10)} H1=$${String(s.h1PnlUsd).padStart(9)} H2=$${String(s.h2PnlUsd).padStart(9)} t=${s.eventTStat}`,
		);
	}
	console.log("\n--- Faithfulness vs spike.5046 ---");
	console.log(
		`  daily_above x [0.95,0.995]: n=${report.faithfulnessVsSpike5046.positionCount} (${report.faithfulnessVsSpike5046.positionSharePct}%), notional=${report.faithfulnessVsSpike5046.notionalSharePct}%, pnl=$${report.faithfulnessVsSpike5046.economicPnlUsd} (${report.faithfulnessVsSpike5046.pnlSharePctOfNet}% of net)`,
	);
	console.log(
		`  daily+hourly above x [0.95,0.995]: n=${report.faithfulnessVsAllCryptoAbove95_995.positionCount} (${report.faithfulnessVsAllCryptoAbove95_995.positionSharePct}%), notional=${report.faithfulnessVsAllCryptoAbove95_995.notionalSharePct}%, pnl=$${report.faithfulnessVsAllCryptoAbove95_995.economicPnlUsd} (${report.faithfulnessVsAllCryptoAbove95_995.pnlSharePctOfNet}% of net)`,
	);
	console.log(`\nVERDICT: ${report.verdict.code}`);
	for (const reason of report.verdict.reasons) {
		console.log(`  - ${reason}`);
	}
}

async function main(): Promise<void> {
	const args = parseDecomposeArgs(process.argv.slice(2));
	console.log(
		`[decompose-exemplar-pnl] wallet=${args.wallet} cacheDir=${args.cacheDir}`,
	);

	// 1. Canonical /v2/user-pnl curve
	const pnlRes = await cachedFetchJson<UserPnlResponse>(
		`https://data-api.polymarket.com/v2/user-pnl?user=${args.wallet}&interval=all&fidelity=1d`,
		{ namespace: "user-pnl", ttlMs: 3_600_000, cacheDir: args.cacheDir },
	);
	const curve = computeCurveMetrics(pnlRes?.data?.points ?? []);

	// 2. Positions: CLOSED DESC (+ ASC meet-in-the-middle if truncated), REDEEMABLE, OPEN
	const closedDesc = await fetchPositionsPageWalk(
		args.wallet,
		"CLOSED",
		"DESC",
		args.maxClosedPages,
		args.cacheDir,
	);
	let closedRows = dedupePositions(closedDesc.rows);
	let closedOverlapped = !closedDesc.truncated;
	let closedTruncated = closedDesc.truncated;
	if (closedDesc.truncated) {
		const descKeys = new Set(
			closedDesc.rows.map((r) => `${r.token_id}:${r.condition_id}`),
		);
		const closedAsc = await fetchPositionsPageWalk(
			args.wallet,
			"CLOSED",
			"ASC",
			args.maxClosedPages,
			args.cacheDir,
		);
		const overlapped = closedAsc.rows.some((r) =>
			descKeys.has(`${r.token_id}:${r.condition_id}`),
		);
		closedRows = dedupePositions([...closedDesc.rows, ...closedAsc.rows]);
		closedOverlapped = overlapped;
		closedTruncated =
			!overlapped && (closedDesc.truncated || closedAsc.truncated);
	}

	const redeemable = await fetchPositionsPageWalk(
		args.wallet,
		"REDEEMABLE",
		"DESC",
		40,
		args.cacheDir,
	);
	const openRaw = await fetchPositionsPageWalk(
		args.wallet,
		"OPEN",
		"DESC",
		40,
		args.cacheDir,
	);
	// Per polymarket-data-api-v2: status=OPEN also returns REDEEMABLE rows.
	const openOnlyRows = dedupePositions(
		openRaw.rows.filter((r) => String(r.status ?? "").toUpperCase() === "OPEN"),
	);
	const redeemableRows = dedupePositions(redeemable.rows);

	const allRaw = dedupePositions([
		...closedRows,
		...redeemableRows,
		...openOnlyRows,
	]);
	const classified = allRaw
		.map(classifyPositionRow)
		.filter((x): x is ClassifiedPosition => x !== null);

	const summedClosedPnlUsd = round2(
		classified
			.filter((r) => r.status === "CLOSED")
			.reduce((s, r) => s + r.economicPnlUsd, 0),
	);
	const summedRedeemablePnlUsd = round2(
		classified
			.filter((r) => r.status === "REDEEMABLE")
			.reduce((s, r) => s + r.economicPnlUsd, 0),
	);
	const summedOpenPnlUsd = round2(
		classified
			.filter((r) => r.status === "OPEN")
			.reduce((s, r) => s + r.economicPnlUsd, 0),
	);
	const summedTotalPnlUsd = round2(
		summedClosedPnlUsd + summedRedeemablePnlUsd + summedOpenPnlUsd,
	);
	const driftUsd = round2(summedTotalPnlUsd - curve.finalPositionPnlUsd);
	const driftPct =
		Math.abs(curve.finalPositionPnlUsd) > 1
			? round2((driftUsd / curve.finalPositionPnlUsd) * 100)
			: null;

	// 3. Representative live CLOB `fd` fee probes per family (<= maxFdProbesPerFamily each)
	const { liveFdMap, details: representativeLiveFd } =
		await probeLiveFdByFamily(
			classified,
			args.maxFdProbesPerFamily,
			args.cacheDir,
		);

	// 4. Activity & Trades execution-mode checks
	let activityAudit: ExemplarAttributionReport["activityAudit"] = {
		rowsScanned: 0,
		truncated: false,
		countsByType: {},
		usdcByType: {},
		buyCount: 0,
		sellCount: 0,
	};
	try {
		const act = await fetchActivityWalk(
			args.wallet,
			args.maxActivityPages,
			args.cacheDir,
		);
		activityAudit = {
			rowsScanned: act.rows.length,
			truncated: act.truncated,
			...summarizeActivity(act.rows),
		};
	} catch (err) {
		logNon404("fetchActivityWalk", err);
	}

	let makerTakerAudit: ExemplarAttributionReport["makerTakerAudit"] = {
		sampleAllCount: 0,
		sampleTakerOnlyCount: 0,
		sampleAllTruncated: false,
		sampleTakerTruncated: false,
		estimatedMakerSharePct: null,
		priceBandTradeCounts: {
			"lt_0.50": 0,
			"0.50_to_0.85": 0,
			"0.85_to_0.95": 0,
			"0.95_to_0.995": 0,
			"gt_0.995": 0,
		},
		above995SharePct: null,
		note: "trades fetch skipped or failed",
	};
	try {
		const allTrades = await fetchTradesSample(
			args.wallet,
			false,
			args.maxTradePages,
			args.cacheDir,
		);
		const takerTrades = await fetchTradesSample(
			args.wallet,
			true,
			args.maxTradePages,
			args.cacheDir,
		);
		makerTakerAudit = summarizeTradesSample(
			allTrades.rows,
			takerTrades.rows,
			allTrades.truncated,
			takerTrades.truncated,
		);
	} catch (err) {
		logNon404("fetchTradesSample", err);
	}

	// 5. Full Stage B aggregations split on active-volume midpoint (avoids ramp-period degeneracy)
	const activeMidpointTsSec = computeActiveMidpointTsSec(classified);
	const multiPeriodDegenerate = isMultiPeriodDegenerate(
		classified,
		activeMidpointTsSec,
	);
	const byFamily = groupAndAggregate(
		classified,
		(r) => r.family,
		activeMidpointTsSec,
		liveFdMap,
	);
	const byPriceBand = groupAndAggregate(
		classified,
		(r) => r.priceBand,
		activeMidpointTsSec,
		liveFdMap,
	);
	const byFamilyAndBand = groupAndAggregate(
		classified,
		(r) => `${r.family}__${r.priceBand}`,
		activeMidpointTsSec,
		liveFdMap,
	);
	const byMonth = groupAndAggregate(
		classified,
		(r) => r.monthKey,
		activeMidpointTsSec,
		liveFdMap,
	);

	const totalRecFee = Object.values(byFamily).reduce(
		(s, b) => s + b.recordedEntryFeeUsd,
		0,
	);
	const totalRepFee = Object.values(byFamily).reduce(
		(s, b) => s + b.liveFdRepricedFeeUsd,
		0,
	);
	const feeDivergenceWarning =
		totalRecFee > 1 && Math.abs(totalRepFee - totalRecFee) / totalRecFee > 0.25
			? `Total live-fd repriced fee ($${round2(totalRepFee)}) diverges >25% from recorded ($${round2(totalRecFee)}).`
			: null;

	const faithfulnessVsSpike5046 = computeFaithfulnessSlice(
		classified,
		"crypto_daily_above x [0.95,0.995]",
		(r) => r.family === "crypto_daily_above" && r.priceBand === "0.95_to_0.995",
		"spike.5046 tested 100% maker-only on 1m bars; wallet executes primarily BUY taker.",
	);
	const faithfulnessVsAllCryptoAbove95_995 = computeFaithfulnessSlice(
		classified,
		"(crypto_daily_above|crypto_hourly_above) x [0.95,0.995]",
		(r) =>
			(r.family === "crypto_daily_above" ||
				r.family === "crypto_hourly_above") &&
			r.priceBand === "0.95_to_0.995",
		"Includes hourly above strikes omitted by spike.5046 daily-only filter.",
	);

	const verdict = evaluateAttributionVerdict(
		byFamilyAndBand,
		driftPct,
		closedTruncated,
		closedOverlapped,
		curve.finalPositionPnlUsd,
		{
			redeemableTruncated: redeemable.truncated,
			openTruncated: openRaw.truncated,
			multiPeriodDegenerate,
		},
	);

	const report: ExemplarAttributionReport = {
		generatedAt: new Date().toISOString(),
		wallet: args.wallet,
		cacheDir: args.cacheDir,
		reconciliation: {
			userPnlPositionPnlUsd: curve.finalPositionPnlUsd,
			summedClosedPnlUsd,
			summedRedeemablePnlUsd,
			summedOpenPnlUsd,
			summedTotalPnlUsd,
			driftUsd,
			driftPct,
			trap12Suspected: driftPct !== null && Math.abs(driftPct) > 10,
			closedRowCount: classified.filter((r) => r.status === "CLOSED").length,
			redeemableRowCount: classified.filter((r) => r.status === "REDEEMABLE")
				.length,
			openRowCount: classified.filter((r) => r.status === "OPEN").length,
			closedTruncated,
			closedOverlapped,
			redeemableTruncated: redeemable.truncated,
			openTruncated: openRaw.truncated,
		},
		curve,
		activityAudit,
		makerTakerAudit,
		representativeLiveFd,
		feeDivergenceWarning,
		activeMidpointTsSec,
		byFamily,
		byPriceBand,
		byFamilyAndBand,
		byMonth,
		faithfulnessVsSpike5046,
		faithfulnessVsAllCryptoAbove95_995,
		verdict,
	};

	saveJson(args.outPath, report);
	printWaterfall(report);
	console.log(`\nSaved JSON report: ${args.outPath}`);
}

const entryArg = process.argv[1];
if (entryArg && import.meta.url === pathToFileURL(resolve(entryArg)).href) {
	main().catch((err) => {
		console.error("[decompose-exemplar-pnl] fatal:", err);
		process.exitCode = 1;
	});
}
