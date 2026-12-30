#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/**
 * Module: scripts/quant/analyze-0x831449c4-attribution.ts
 * Purpose: Stage-A/B fill-level attribution for 0x831449c4 (spike.5048).
 *   Reconciles /v2/user-pnl vs deduped CLOSED+REDEEMABLE+OPEN positions (retaining OPEN
 *   locked realized_pnl), deep-walks /v2/trades (multiset maker/taker match), FIFO
 *   round-trip vs residual hold PnL, Gamma timing, live-fd taker-only fees, 5-term
 *   markouts (Trap #1 dt<=900s gate), NegRisk bracket geometry, and 100% Delta_rep closure.
 * Scope: Read-only scripts/quant/ CLI; imports only ./polymarket-research-lib + node:*.
 * Links: https://poly.cognidao.org/work/items/spike.5048
 * @internal
 */
// biome-ignore-all lint/suspicious/noConsole: CLI research tool

import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	cachedFetchJson,
	clusterEventStats,
	computeTakerFee,
	type FeeDescriptor,
	type GammaEventLike,
	getClobMarket,
	getPriceHistory,
	logNon404,
	mean,
	median,
	type PriceHistoryPoint,
	parseCliFlag,
	parseJsonArray,
	quantile,
	saveJson,
	stddev,
} from "./polymarket-research-lib";

export const DEFAULT_TARGET_WALLET =
	"0x831449c4b94607dd3367023c61525aea99a90b88";
const ETHICS_RE =
	/\b(ceasefire|military strike|airstrike|invade|invasion|bomb\b|missile|nuclear weapon|war with|assassinat|coup\b|fda\b|approval.*drug|phase [23] trial|merger|acquire|acquisition|takeover|buyout|ceo (step|resign|fire|leave|out|named)|indict|indictment|arrested|criminal charge|guilty|scotus|supreme court (rule|ruling|decision|overturn)|bachelor|bachelorette|survivor\b|big brother|love island|american idol|masked singer|rupaul|reality tv|grammy winner pre|oscars? leaked|pre-taped|spoiler|iran|israel|ukraine|russia|gaza|hamas|hezbollah|taiwan invasion|north korea)\b/i;

export const PRICE_BAND8_ORDER = [
	"<0.15",
	"0.15_0.35",
	"0.35_0.55",
	"0.55_0.75",
	"0.75_0.90",
	"0.90_0.95",
	"0.95_0.995",
	">0.995",
] as const;
export type PriceBand8 = (typeof PRICE_BAND8_ORDER)[number];
export type OutcomeNorm = "YES" | "NO" | "OTHER";
export type MarkoutRole =
	| "MAKER_BUY"
	| "TAKER_BUY"
	| "MAKER_SELL"
	| "TAKER_SELL";
export type RtLegType =
	| "maker_buy_maker_sell"
	| "taker_buy_maker_sell"
	| "maker_buy_taker_sell"
	| "taker_buy_taker_sell";
const ROLES: readonly MarkoutRole[] = [
	"MAKER_BUY",
	"TAKER_BUY",
	"MAKER_SELL",
	"TAKER_SELL",
];
const LEGS: readonly RtLegType[] = [
	"maker_buy_maker_sell",
	"taker_buy_maker_sell",
	"maker_buy_taker_sell",
	"taker_buy_taker_sell",
];

export interface PositionRowV2 {
	token_id: string;
	condition_id: string;
	current_size?: number | string | null;
	total_size?: number | string | null;
	avg_price?: number | string | null;
	entry_cost_usdc?: number | string | null;
	entry_fees_usdc?: number | string | null;
	total_cost_usdc?: number | string | null;
	current_price?: number | string | null;
	current_value?: number | string | null;
	realized_pnl?: number | string | null;
	unrealized_pnl?: number | string | null;
	total_pnl?: number | string | null;
	status?: string | null;
	redeemable?: boolean | null;
	negative_risk?: boolean | null;
	title?: string | null;
	slug?: string | null;
	event_id?: string | number | null;
	event_slug?: string | null;
	event_title?: string | null;
	outcome?: string | null;
	end_date?: string | null;
	last_event_at?: string | number | null;
	timestamp?: number | null;
}
export interface TradeRowV2 {
	token_id?: string;
	condition_id?: string;
	side?: string;
	size?: number | string;
	price?: number | string;
	timestamp?: number;
	transaction_hash?: string;
}
interface UserPnlPoint {
	timestamp: number;
	position_pnl?: number | null;
	realized_pnl?: number | null;
	unrealized_pnl?: number | null;
	realized_market_pnl?: number | null;
	realized_combo_pnl?: number | null;
	economic_pnl?: number | null;
	trade_pnl?: number | null;
	wallet_income?: number | null;
	reward_income?: number | null;
	maker_rebate?: number | null;
	taker_rebate?: number | null;
	fees_refunded?: number | null;
	volume_usdc?: number | null;
	trade_count?: number | null;
}
interface Paginated<T> {
	data?: T[];
	pagination?: { next_cursor?: string | null };
	next_cursor?: string | null;
}
interface GammaMkt {
	conditionId?: string;
	startDate?: string;
	endDate?: string;
	closedTime?: string;
	closed?: boolean;
	outcomePrices?: string | string[];
	clobTokenIds?: string | string[];
}
export interface LedgerRow {
	tokenId: string;
	conditionId: string;
	eventId: string;
	eventTitle: string;
	title: string;
	status: "CLOSED" | "REDEEMABLE" | "OPEN";
	negativeRisk: boolean;
	outcomeNorm: OutcomeNorm;
	category: string;
	ethicsBlocked: boolean;
	avgPrice: number;
	priceBand: PriceBand8;
	band4: string;
	shares: number;
	notionalUsd: number;
	openCostUsdc: number;
	realizedPnlUsd: number;
	unrealizedPnlUsd: number;
	totalPnlUsd: number;
	recordedEntryFeeUsd: number;
	won: boolean | null;
	eventTsSec: number;
	monthKey: string;
}
export interface TaggedFill {
	txHash: string;
	tokenId: string;
	conditionId: string;
	side: "BUY" | "SELL";
	size: number;
	price: number;
	ts: number;
	isMaker: boolean;
}
export interface TokenFillRecon {
	tokenId: string;
	conditionId: string;
	fillCount: number;
	buyShares: number;
	buyNotional: number;
	avgBuyPrice: number;
	sellShares: number;
	sellNotional: number;
	avgSellPrice: number;
	makerBuyShares: number;
	takerBuyShares: number;
	makerSellShares: number;
	takerSellShares: number;
	makerBuyCount: number;
	takerBuyCount: number;
	makerSellCount: number;
	takerSellCount: number;
	roundTripMatchedShares: number;
	roundTripPnlUsd: number;
	avgRoundTripSpreadCents: number | null;
	fifoRoundTripSpreadCents: number | null;
	rtPnlByLeg: Record<RtLegType, number>;
	rtSharesByLeg: Record<RtLegType, number>;
	residualHeldShares: number;
	preWindowSellOnlyShares: number;
	firstBuyTs: number | null;
	rtHoldHoursAvg: number | null;
	residualHoldHoursAvg: number | null;
	fills: TaggedFill[];
}
interface MAcc {
	n: number;
	sh: number;
	not: number;
	wShSum: number;
	wNotSum: number;
}
const mkAcc = (): MAcc => ({ n: 0, sh: 0, not: 0, wShSum: 0, wNotSum: 0 });
const MKEYS = [
	"preMove1h",
	"preMove24h",
	"halfSpreadProxy",
	"m1h",
	"m6h",
	"m24h",
	"m7d",
	"macroDriftAfter24h",
	"mSettle",
] as const;
type MKey = (typeof MKEYS)[number];
const mkRoleAcc = (): Record<MKey, MAcc> => ({
	preMove1h: mkAcc(),
	preMove24h: mkAcc(),
	halfSpreadProxy: mkAcc(),
	m1h: mkAcc(),
	m6h: mkAcc(),
	m24h: mkAcc(),
	m7d: mkAcc(),
	macroDriftAfter24h: mkAcc(),
	mSettle: mkAcc(),
});
const num = (v: unknown) => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};
const r2 = (v: number) => Math.round(v * 100) / 100;
const r4 = (v: number) => Math.round(v * 10_000) / 10_000;
const toTs = (raw: unknown) => {
	if (typeof raw === "number" && Number.isFinite(raw))
		return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
	if (typeof raw === "string" && raw.length >= 8) {
		const ms = Date.parse(raw);
		if (Number.isFinite(ms)) return Math.floor(ms / 1000);
	}
	return 0;
};

export function parseAttributionArgs(args: string[]) {
	const wallet = (
		parseCliFlag(args, "--wallet") ?? DEFAULT_TARGET_WALLET
	).toLowerCase();
	if (!/^0x[a-f0-9]{40}$/.test(wallet))
		throw new Error(`Invalid --wallet: ${wallet}`);
	const rng = (f: string, d: number, lo: number, hi: number) => {
		const raw = parseCliFlag(args, f);
		if (raw === undefined) return d;
		const n = Number(raw);
		if (!Number.isInteger(n) || n < lo || n > hi)
			throw new Error(`Invalid ${f}: ${raw}`);
		return n;
	};
	const base =
		process.env.POLY_RESEARCH_OUT_DIR ?? resolve(process.cwd(), ".context/tmp");
	const outRaw = parseCliFlag(args, "--out");
	return {
		wallet,
		topConditions: rng("--top-conditions", 120, 10, 300),
		markoutConditions: rng("--markout-conditions", 60, 5, 150),
		softDeadlineS: rng("--soft-deadline-s", 420, 30, 840),
		cacheDir: resolve(
			parseCliFlag(args, "--cache-dir") ?? join(base, "cache-0x831449c4"),
		),
		outPath: outRaw ? resolve(outRaw) : null,
		compact: args.includes("--compact"),
	};
}

export function classifyCategory(text: string) {
	const l = text.toLowerCase();
	const ethicsBlocked = ETHICS_RE.test(text);
	if (
		/\b(iran|israel|ukraine|russia|gaza|hamas|hezbollah|ceasefire|military strike|airstrike|invade|invasion|missile|nuclear|taiwan)\b/.test(
			l,
		)
	)
		return { category: "geopolitics_ethics_blocked", ethicsBlocked: true };
	const rules: Array<[string, RegExp]> = [
		[
			"tech_ai",
			/openai|anthropic|claude|opus|sonnet|haiku|grok|xai|gemini|gpt|llama|deepseek|ai model|chatgpt|nvidia|apple|microsoft|google|meta|tesla|spacex|nscale|default|chip|semiconductor|cursor|midjourney|sora|perplexity/,
		],
		[
			"weather",
			/weather|temperature|highest temp|lowest temp|rain|snow|hurricane|celsius|fahrenheit/,
		],
		[
			"tweets_mentions",
			/tweet|post count|elon musk.*post|mentions|truth social|words.*say/,
		],
		[
			"crypto",
			/bitcoin|btc|ethereum|eth\b|solana|sol\b|xrp|crypto|dogecoin|doge|hyperliquid|airdrop|fdv|tge|token launch/,
		],
		[
			"macro_econ",
			/\bfed\b|fomc|interest rate|bps|cpi|inflation|gdp|unemployment|payroll|recession|tariff|treasury|yield|central bank|ecb|boj|chile|canada|germany|births|economy|macro|oil|gold|sp500|s&p|nasdaq|ipo|earnings/,
		],
		[
			"politics",
			/election|president|senate|house|governor|mayor|trump|biden|democrat|republican|congress|parliament|poll|approval|cabinet|minister|politics|shutdown|nominee|primary|impeach|veto/,
		],
		[
			"sports",
			/\b(nba|nfl|nhl|mlb|ncaa|cfb|cbb|soccer|epl|ucl|tennis|atp|wta|mma|ufc|f1|esports|cs2|mvp|super bowl|stanley cup|world series|offensive player|draft|championship|premier league|champions league)\b/,
		],
		[
			"culture",
			/movie|box office|album|song|billboard|spotify|netflix|oscar|grammy|emmy|youtube|tiktok|streamer|celebrity|pop culture|mrbeast|morgan wallen|taylor swift/,
		],
	];
	for (const [cat, re] of rules)
		if (re.test(l)) return { category: cat, ethicsBlocked };
	return { category: "other", ethicsBlocked };
}

export function classifyPriceBand8(p: number): PriceBand8 {
	if (!Number.isFinite(p) || p < 0.15) return "<0.15";
	if (p < 0.35) return "0.15_0.35";
	if (p < 0.55) return "0.35_0.55";
	if (p < 0.75) return "0.55_0.75";
	if (p < 0.9) return "0.75_0.90";
	if (p < 0.95) return "0.90_0.95";
	return p <= 0.995 ? "0.95_0.995" : ">0.995";
}
const band4 = (p: number) =>
	p < 0.5
		? "lt_0.50"
		: p < 0.85
			? "0.50_0.85"
			: p < 0.95
				? "0.85_0.95"
				: "gt_0.95";
const normOut = (o?: string | null): OutcomeNorm => {
	const u = String(o ?? "")
		.trim()
		.toUpperCase();
	return u === "YES" ? "YES" : u === "NO" ? "NO" : "OTHER";
};
const PRIO: Record<string, number> = { REDEEMABLE: 3, OPEN: 2, CLOSED: 1 };

/** Dedupe /v2/positions by token_id:condition_id keeping REDEEMABLE > OPEN > CLOSED. */
export function dedupePositionsPriority(rawRows: readonly PositionRowV2[]) {
	const map = new Map<string, PositionRowV2>();
	let duplicateCount = 0;
	for (const r of rawRows) {
		if (!r?.token_id || !r?.condition_id) continue;
		const k = `${r.token_id}:${r.condition_id}`;
		const prev = map.get(k);
		if (!prev) {
			map.set(k, r);
			continue;
		}
		duplicateCount += 1;
		if (
			(PRIO[String(r.status ?? "").toUpperCase()] ?? 0) >
			(PRIO[String(prev.status ?? "").toUpperCase()] ?? 0)
		) {
			map.set(k, r);
		}
	}
	return { rows: [...map.values()], duplicateCount };
}

function computeDd(pts: Array<{ val: number }>) {
	let peak = pts[0]?.val ?? 0;
	let maxDd = 0;
	let maxPctPeak = 0;
	let bp = peak;
	let bt = peak;
	for (const { val } of pts) {
		if (val > peak) peak = val;
		const dd = peak - val;
		if (dd > maxDd) {
			maxDd = dd;
			bp = peak;
			bt = val;
		}
		if (peak > 0) maxPctPeak = Math.max(maxPctPeak, (dd / peak) * 100);
	}
	const fin = pts.at(-1)?.val ?? 0;
	return {
		maxDdUsd: r2(maxDd),
		maxDdPctOfPeak: r2(maxPctPeak),
		maxDdPctOfFinal: fin > 0 ? r2((maxDd / fin) * 100) : 0,
		peakVal: r2(bp),
		troughVal: r2(bt),
	};
}

export function computeCurveSummary(points: readonly UserPnlPoint[]) {
	const s = [...points]
		.filter((p) => Number.isFinite(p.timestamp))
		.sort((a, b) => a.timestamp - b.timestamp);
	if (!s.length) throw new Error("Empty /v2/user-pnl");
	const f = s[0] as UserPnlPoint;
	const l = s.at(-1) as UserPnlPoint;
	const pv = s.map((p) => num(p.position_pnl));
	const diffs = pv.slice(1).map((v, i) => v - (pv[i] ?? 0));
	const mid = Math.floor(diffs.length / 2);
	const h1 = diffs.slice(0, mid);
	const h2 = diffs.slice(mid);
	const sh = (xs: number[]) =>
		xs.length >= 3 && stddev(xs) > 0
			? r2((mean(xs) / stddev(xs)) * Math.sqrt(365))
			: 0;
	const pd = (xs: number[]) =>
		xs.length ? r2((xs.filter((d) => d > 0).length / xs.length) * 100) : 0;
	const n = pv.length;
	let sx = 0;
	let sy = 0;
	let sxx = 0;
	let sxy = 0;
	for (let i = 0; i < n; i++) {
		const y = pv[i] ?? 0;
		sx += i;
		sy += y;
		sxx += i * i;
		sxy += i * y;
	}
	const den = n * sxx - sx * sx;
	const sl = den ? (n * sxy - sx * sy) / den : 0;
	const ic = (sy - sl * sx) / n;
	const my = sy / n;
	const tot = pv.reduce((a, y) => a + (y - my) ** 2, 0);
	const res = pv.reduce((a, y, i) => a + (y - (ic + sl * i)) ** 2, 0);
	const pos = num(l.position_pnl);
	const eco = num(l.economic_pnl);
	const wi = num(l.wallet_income);
	const mr = num(l.maker_rebate);
	const tr = num(l.taker_rebate);
	const vol = num(l.volume_usdc);
	return {
		points: n,
		firstDate: new Date(f.timestamp * 1000).toISOString().slice(0, 10),
		lastDate: new Date(l.timestamp * 1000).toISOString().slice(0, 10),
		days: r2(Math.max(1, (l.timestamp - f.timestamp) / 86_400)),
		positionPnl: r2(pos),
		realizedPnl: r2(num(l.realized_pnl)),
		unrealizedPnl: r2(num(l.unrealized_pnl)),
		realizedMarketPnl: r2(num(l.realized_market_pnl)),
		realizedComboPnl: r2(num(l.realized_combo_pnl)),
		economicPnl: r2(eco),
		tradePnl: r2(num(l.trade_pnl)),
		walletIncome: r2(wi),
		rewardIncome: r2(num(l.reward_income)),
		makerRebate: r2(mr),
		takerRebate: r2(tr),
		feesRefunded: r2(num(l.fees_refunded)),
		subsidySharePct: eco ? r2((wi / eco) * 100) : 0,
		rebateSharePct: eco ? r2(((mr + tr) / eco) * 100) : 0,
		volumeUsdc: r2(vol),
		tradeCount: num(l.trade_count),
		roiOnVolumePct: vol > 0 ? r4((pos / vol) * 100) : 0,
		rSquared: tot > 0 ? r4(Math.max(0, 1 - res / tot)) : 0,
		h1Pnl: r2(h1.reduce((a, b) => a + b, 0)),
		h2Pnl: r2(h2.reduce((a, b) => a + b, 0)),
		h1SharpeAnn: sh(h1),
		h2SharpeAnn: sh(h2),
		fullSharpeAnn: sh(diffs),
		h1PosDayPct: pd(h1),
		h2PosDayPct: pd(h2),
		ddPositionPnl: computeDd(pv.map((val) => ({ val }))),
		ddEconomicPnl: computeDd(s.map((p) => ({ val: num(p.economic_pnl) }))),
	};
}

/** Normalize positions keeping OPEN partial-sell realized_pnl (never double-subtract entry fees). */
export function reconcileLedger(
	deduped: readonly PositionRowV2[],
	userPnlPositionPnl: number,
) {
	const rows: LedgerRow[] = [];
	const bySt = {
		CLOSED: {
			count: 0,
			realizedPnl: 0,
			unrealizedPnl: 0,
			totalPnl: 0,
			notional: 0,
		},
		REDEEMABLE: {
			count: 0,
			realizedPnl: 0,
			unrealizedPnl: 0,
			totalPnl: 0,
			notional: 0,
		},
		OPEN: {
			count: 0,
			lockedRealizedPnl: 0,
			unrealizedPnl: 0,
			totalPnl: 0,
			openCostUsdc: 0,
		},
	};
	let sumTot = 0;
	let closedEarlySoldCount = 0;
	for (const r of deduped) {
		const rs = String(r.status ?? "").toUpperCase();
		const status: LedgerRow["status"] =
			rs === "REDEEMABLE" || r.redeemable === true
				? "REDEEMABLE"
				: rs === "OPEN"
					? "OPEN"
					: "CLOSED";
		const rp = num(r.realized_pnl);
		const up = num(r.unrealized_pnl);
		const tp =
			r.total_pnl != null && Number.isFinite(Number(r.total_pnl))
				? num(r.total_pnl)
				: rp + up;
		const avg = num(r.avg_price);
		const tSz = num(r.total_size);
		const cSz = num(r.current_size);
		const tCost = num(r.total_cost_usdc);
		const sh =
			status === "CLOSED" ? (tSz > 0 ? tSz : cSz) : cSz > 0 ? cSz : tSz;
		const not =
			status === "CLOSED"
				? sh > 0 && avg > 0
					? sh * avg
					: num(r.entry_cost_usdc)
				: tCost > 0
					? tCost
					: sh * avg;
		const hasCp =
			r.current_price != null && Number.isFinite(Number(r.current_price));
		const cp = hasCp ? Number(r.current_price) : 0;
		const won =
			status === "CLOSED"
				? hasCp && cp >= 0.99
					? true
					: hasCp && cp <= 0.01
						? false
						: null
				: status === "REDEEMABLE"
					? hasCp
						? cp >= 0.5
						: num(r.current_value) >= tCost * 0.5
					: null;
		if (status === "CLOSED" && won === null) closedEarlySoldCount += 1;
		const title = String(r.title ?? "");
		const eventTitle = String(r.event_title ?? title);
		const { category, ethicsBlocked } = classifyCategory(
			`${title} ${r.slug ?? ""} ${eventTitle} ${r.event_slug ?? ""}`,
		);
		const ts =
			toTs(r.timestamp) || toTs(r.last_event_at) || toTs(r.end_date) || 0;
		sumTot += tp;
		if (status === "OPEN") {
			bySt.OPEN.count += 1;
			bySt.OPEN.lockedRealizedPnl += rp;
			bySt.OPEN.unrealizedPnl += up;
			bySt.OPEN.totalPnl += tp;
			bySt.OPEN.openCostUsdc += tCost;
		} else {
			bySt[status].count += 1;
			bySt[status].realizedPnl += rp;
			bySt[status].unrealizedPnl += up;
			bySt[status].totalPnl += tp;
			bySt[status].notional += not;
		}
		rows.push({
			tokenId: r.token_id,
			conditionId: r.condition_id,
			eventId: String(r.event_id ?? r.event_slug ?? r.condition_id),
			eventTitle,
			title,
			status,
			negativeRisk: Boolean(r.negative_risk),
			outcomeNorm: normOut(r.outcome),
			category,
			ethicsBlocked,
			avgPrice: avg,
			priceBand: classifyPriceBand8(avg),
			band4: band4(avg),
			shares: sh,
			notionalUsd: not,
			openCostUsdc: status === "OPEN" ? tCost : 0,
			realizedPnlUsd: rp,
			unrealizedPnlUsd: up,
			totalPnlUsd: tp,
			recordedEntryFeeUsd: num(r.entry_fees_usdc),
			won,
			eventTsSec: ts,
			monthKey:
				ts > 0 ? new Date(ts * 1000).toISOString().slice(0, 7) : "unknown",
		});
	}
	const drift = sumTot - userPnlPositionPnl;
	return {
		rows,
		summedTotalPnl: r2(sumTot),
		sumAbsTotalPnl: r2(rows.reduce((s, x) => s + Math.abs(x.totalPnlUsd), 0)),
		userPnlPositionPnl: r2(userPnlPositionPnl),
		driftUsd: r2(drift),
		closedEarlySoldCount,
		driftPct:
			Math.abs(userPnlPositionPnl) > 1
				? r2((drift / Math.abs(userPnlPositionPnl)) * 100)
				: null,
		byStatus: {
			CLOSED: {
				count: bySt.CLOSED.count,
				realizedPnl: r2(bySt.CLOSED.realizedPnl),
				unrealizedPnl: r2(bySt.CLOSED.unrealizedPnl),
				totalPnl: r2(bySt.CLOSED.totalPnl),
				notional: r2(bySt.CLOSED.notional),
			},
			REDEEMABLE: {
				count: bySt.REDEEMABLE.count,
				realizedPnl: r2(bySt.REDEEMABLE.realizedPnl),
				unrealizedPnl: r2(bySt.REDEEMABLE.unrealizedPnl),
				totalPnl: r2(bySt.REDEEMABLE.totalPnl),
				notional: r2(bySt.REDEEMABLE.notional),
			},
			OPEN: {
				count: bySt.OPEN.count,
				lockedRealizedPnl: r2(bySt.OPEN.lockedRealizedPnl),
				unrealizedPnl: r2(bySt.OPEN.unrealizedPnl),
				totalPnl: r2(bySt.OPEN.totalPnl),
				openCostUsdc: r2(bySt.OPEN.openCostUsdc),
			},
		},
	};
}

const tKey = (t: TradeRowV2) =>
	`${t.transaction_hash ?? ""}:${t.token_id ?? ""}:${String(t.side ?? "").toUpperCase()}:${r4(num(t.size))}:${r4(num(t.price))}`;

/** Multiset maker/taker matching + FIFO round-trip vs residual hold per token. */
export function reconstructTokenFills(
	conditionId: string,
	allTrades: readonly TradeRowV2[],
	takerTrades: readonly TradeRowV2[],
	endRefTsSec: number,
): Map<string, TokenFillRecon> {
	const tc = new Map<string, number>();
	for (const t of takerTrades) {
		const k = tKey(t);
		tc.set(k, (tc.get(k) ?? 0) + 1);
	}
	const byTok = new Map<string, TaggedFill[]>();
	for (const t of allTrades) {
		const tok = String(t.token_id ?? "");
		const side = String(t.side ?? "").toUpperCase();
		const size = num(t.size);
		const price = num(t.price);
		if (!tok || (side !== "BUY" && side !== "SELL") || size <= 0 || price <= 0)
			continue;
		const k = tKey(t);
		const rem = tc.get(k) ?? 0;
		if (rem > 0) tc.set(k, rem - 1);
		const arr = byTok.get(tok) ?? [];
		arr.push({
			txHash: String(t.transaction_hash ?? ""),
			tokenId: tok,
			conditionId,
			side,
			size,
			price,
			ts: toTs(t.timestamp),
			isMaker: rem <= 0,
		});
		byTok.set(tok, arr);
	}
	const out = new Map<string, TokenFillRecon>();
	for (const [tokenId, fills] of byTok.entries()) {
		fills.sort(
			(a, b) =>
				a.ts - b.ts || (a.side === b.side ? 0 : a.side === "BUY" ? -1 : 1),
		);
		let buySh = 0;
		let buyNot = 0;
		let sellSh = 0;
		let sellNot = 0;
		let mbSh = 0;
		let tbSh = 0;
		let msSh = 0;
		let tsSh = 0;
		let mbCnt = 0;
		let tbCnt = 0;
		let msCnt = 0;
		let tsCnt = 0;
		let firstBuyTs: number | null = null;
		const q: Array<{
			rem: number;
			price: number;
			ts: number;
			isMaker: boolean;
		}> = [];
		let rtSh = 0;
		let rtPnl = 0;
		let rtHoldW = 0;
		let preWinSh = 0;
		const rtPnlByLeg: Record<RtLegType, number> = {
			maker_buy_maker_sell: 0,
			taker_buy_maker_sell: 0,
			maker_buy_taker_sell: 0,
			taker_buy_taker_sell: 0,
		};
		const rtSharesByLeg: Record<RtLegType, number> = {
			maker_buy_maker_sell: 0,
			taker_buy_maker_sell: 0,
			maker_buy_taker_sell: 0,
			taker_buy_taker_sell: 0,
		};
		for (const f of fills) {
			if (f.side === "BUY") {
				buySh += f.size;
				buyNot += f.size * f.price;
				if (f.isMaker) {
					mbSh += f.size;
					mbCnt += 1;
				} else {
					tbSh += f.size;
					tbCnt += 1;
				}
				if (firstBuyTs === null) firstBuyTs = f.ts;
				q.push({ rem: f.size, price: f.price, ts: f.ts, isMaker: f.isMaker });
			} else {
				sellSh += f.size;
				sellNot += f.size * f.price;
				if (f.isMaker) {
					msSh += f.size;
					msCnt += 1;
				} else {
					tsSh += f.size;
					tsCnt += 1;
				}
				let rem = f.size;
				while (rem > 1e-9 && q.length) {
					const lot = q[0] as (typeof q)[number];
					const qty = Math.min(lot.rem, rem);
					const pnl = qty * (f.price - lot.price);
					const leg: RtLegType =
						lot.isMaker && f.isMaker
							? "maker_buy_maker_sell"
							: !lot.isMaker && f.isMaker
								? "taker_buy_maker_sell"
								: lot.isMaker && !f.isMaker
									? "maker_buy_taker_sell"
									: "taker_buy_taker_sell";
					rtSh += qty;
					rtPnl += pnl;
					rtHoldW += qty * Math.max(0, f.ts - lot.ts);
					rtPnlByLeg[leg] += pnl;
					rtSharesByLeg[leg] += qty;
					lot.rem -= qty;
					rem -= qty;
					if (lot.rem <= 1e-9) q.shift();
				}
				if (rem > 1e-9) preWinSh += rem;
			}
		}
		let resSh = 0;
		let resHoldW = 0;
		for (const lot of q) {
			resSh += lot.rem;
			resHoldW += lot.rem * Math.max(0, endRefTsSec - lot.ts);
		}
		const avgB = buySh > 0 ? buyNot / buySh : 0;
		const avgS = sellSh > 0 ? sellNot / sellSh : 0;
		out.set(tokenId, {
			tokenId,
			conditionId,
			fillCount: fills.length,
			buyShares: buySh,
			buyNotional: buyNot,
			avgBuyPrice: avgB,
			sellShares: sellSh,
			sellNotional: sellNot,
			avgSellPrice: avgS,
			makerBuyShares: mbSh,
			takerBuyShares: tbSh,
			makerSellShares: msSh,
			takerSellShares: tsSh,
			makerBuyCount: mbCnt,
			takerBuyCount: tbCnt,
			makerSellCount: msCnt,
			takerSellCount: tsCnt,
			roundTripMatchedShares: rtSh,
			roundTripPnlUsd: rtPnl,
			avgRoundTripSpreadCents:
				buySh > 0 && sellSh > 0 ? (avgS - avgB) * 100 : null,
			fifoRoundTripSpreadCents: rtSh > 0 ? (rtPnl / rtSh) * 100 : null,
			rtPnlByLeg,
			rtSharesByLeg,
			residualHeldShares: resSh,
			preWindowSellOnlyShares: preWinSh,
			firstBuyTs,
			rtHoldHoursAvg: rtSh > 0 ? rtHoldW / rtSh / 3600 : null,
			residualHoldHoursAvg: resSh > 0 ? resHoldW / resSh / 3600 : null,
			fills,
		});
	}
	return out;
}

const bSearchPx = (
	pts: readonly PriceHistoryPoint[],
	target: number,
	maxDiff: number,
	before: boolean,
) => {
	let lo = 0;
	let hi = pts.length - 1;
	let ans = -1;
	while (lo <= hi) {
		const m = (lo + hi) >> 1;
		const ts = pts[m]?.timestamp ?? 0;
		if (before ? ts <= target : ts >= target) {
			ans = m;
			if (before) lo = m + 1;
			else hi = m - 1;
		} else {
			if (before) hi = m - 1;
			else lo = m + 1;
		}
	}
	if (ans < 0) return null;
	const pt = pts[ans] as PriceHistoryPoint;
	return (before ? target - pt.timestamp : pt.timestamp - target) <= maxDiff
		? pt.price
		: null;
};

/** 5-term markouts on Trap #1-verified (median dt <= 900s) histories; s=+1 BUY, -1 SELL. */
export function computeFiveTermMarkout(
	fills: readonly TaggedFill[],
	priceHistory: readonly PriceHistoryPoint[],
	settlePrice: number | null,
) {
	const byRole = Object.fromEntries(
		ROLES.map((r) => [r, mkRoleAcc()]),
	) as Record<MarkoutRole, Record<MKey, MAcc>>;
	const pts = [...priceHistory]
		.filter((p) => Number.isFinite(p.timestamp) && Number.isFinite(p.price))
		.sort((a, b) => a.timestamp - b.timestamp);
	if (pts.length < 4)
		return {
			valid: false,
			reason: "insufficient_points",
			medianDtSec: null as number | null,
			byRole,
			paired24hRows: [] as Array<{
				role: MarkoutRole;
				sh: number;
				err: number;
			}>,
		};
	const dts = pts
		.slice(1)
		.map((p, i) => p.timestamp - (pts[i]?.timestamp ?? 0))
		.filter((d) => d > 0);
	const medDt = dts.length ? median(dts) : Number.POSITIVE_INFINITY;
	if (medDt > 900)
		return {
			valid: false,
			reason: `trap1_median_dt_${Math.round(medDt)}s_gt_900s`,
			medianDtSec: r2(medDt),
			byRole,
			paired24hRows: [] as Array<{
				role: MarkoutRole;
				sh: number;
				err: number;
			}>,
		};
	const add = (a: MAcc, v: number, sh: number, not: number) => {
		a.n += 1;
		a.sh += sh;
		a.not += not;
		a.wShSum += v * sh;
		a.wNotSum += v * not;
	};
	const paired24hRows: Array<{ role: MarkoutRole; sh: number; err: number }> =
		[];
	const takerBuySamples: Array<{
		ts: number;
		notionalUsd: number;
		shares: number;
		price: number;
		pre1hCents: number | null;
		m1hCents: number | null;
		m24hCents: number | null;
		m7dCents: number | null;
		settlePrice: number | null;
	}> = [];
	for (const f of fills) {
		const s = f.side === "BUY" ? 1 : -1;
		const role: MarkoutRole =
			f.side === "BUY"
				? f.isMaker
					? "MAKER_BUY"
					: "TAKER_BUY"
				: f.isMaker
					? "MAKER_SELL"
					: "TAKER_SELL";
		const acc = byRole[role];
		const not = f.size * f.price;
		const p1a = bSearchPx(pts, f.ts - 3600, 7200, true);
		const p24a = bSearchPx(pts, f.ts - 86_400, 14_400, true);
		const mp = bSearchPx(pts, f.ts - 60, 1800, true);
		const m1 = bSearchPx(pts, f.ts + 3600, 3600, false);
		const m6 = bSearchPx(pts, f.ts + 21_600, 7200, false);
		const m24 = bSearchPx(pts, f.ts + 86_400, 14_400, false);
		const m7 = bSearchPx(pts, f.ts + 7 * 86_400, 43_200, false);
		if (p1a !== null) add(acc.preMove1h, (f.price - p1a) * 100, f.size, not);
		if (p24a !== null) add(acc.preMove24h, (f.price - p24a) * 100, f.size, not);
		if (mp !== null)
			add(acc.halfSpreadProxy, s * (mp - f.price) * 100, f.size, not);
		if (m1 !== null) add(acc.m1h, s * (m1 - f.price) * 100, f.size, not);
		if (m6 !== null) add(acc.m6h, s * (m6 - f.price) * 100, f.size, not);
		if (m24 !== null) add(acc.m24h, s * (m24 - f.price) * 100, f.size, not);
		if (m7 !== null) add(acc.m7d, s * (m7 - f.price) * 100, f.size, not);
		if (role === "TAKER_BUY") {
			takerBuySamples.push({
				ts: f.ts,
				notionalUsd: r2(not),
				shares: r2(f.size),
				price: r4(f.price),
				pre1hCents: p1a !== null ? r2((f.price - p1a) * 100) : null,
				m1hCents: m1 !== null ? r2((m1 - f.price) * 100) : null,
				m24hCents: m24 !== null ? r2((m24 - f.price) * 100) : null,
				m7dCents: m7 !== null ? r2((m7 - f.price) * 100) : null,
				settlePrice,
			});
		}
		if (settlePrice !== null) {
			const ms = s * (settlePrice - f.price) * 100;
			add(acc.mSettle, ms, f.size, not);
			if (m24 !== null) {
				const mac = s * (settlePrice - m24) * 100;
				const m24v = s * (m24 - f.price) * 100;
				add(acc.macroDriftAfter24h, mac, f.size, not);
				paired24hRows.push({
					role,
					sh: f.size,
					err: Math.abs(m24v + mac - ms),
				});
			}
		}
	}
	return {
		valid: true,
		reason: null,
		medianDtSec: r2(medDt),
		byRole,
		paired24hRows,
		takerBuySamples,
	};
}

const WF_KEYS = [
	"1_ETHICS_BLOCKED",
	"2_SAME_COND_PAIRED_YES_NO",
	"3_DEEP_ACTIVE_ROUNDTRIP_BUY_SELL",
	"4_DEEP_RESIDUAL_HOLD_TO_SETTLE",
	"5_OPEN_LOCKED_PARTIAL_SELL",
	"6_OPEN_UNREALIZED_MTM",
	"7_UNWALKED_CLOSED_REDEEMABLE",
] as const;

/** Mutually exclusive 7-bucket waterfall summing identically to summedTotalPnl. */
export function buildDeltaRepWaterfall(
	rows: readonly LedgerRow[],
	reconByToken: ReadonlyMap<string, TokenFillRecon>,
	pairedConditionIds: ReadonlySet<string>,
	ethicsConditionIds: ReadonlySet<string>,
	userPnlPositionPnl: number,
) {
	const sumTot = rows.reduce((s, x) => s + x.totalPnlUsd, 0);
	const tots: Record<string, { usd: number; rows: number }> = {};
	const subs: Record<
		string,
		Record<string, { usd: number; rows: number }>
	> = {};
	for (const k of WF_KEYS) {
		tots[k] = { usd: 0, rows: 0 };
		subs[k] = {};
	}
	const addSub = (k: string, sk: string, usd: number) => {
		const m = subs[k] as Record<string, { usd: number; rows: number }>;
		const c = m[sk] ?? { usd: 0, rows: 0 };
		c.usd += usd;
		c.rows += 1;
		m[sk] = c;
	};
	const add = (k: (typeof WF_KEYS)[number], usd: number, sk?: string) => {
		const t = tots[k] as { usd: number; rows: number };
		t.usd += usd;
		t.rows += 1;
		if (sk) addSub(k, sk, usd);
	};
	let rawOpenLocked = 0;
	let rawOpenUnreal = 0;
	let openRtMoved = 0;
	for (const p of rows) {
		if (p.status === "OPEN") {
			rawOpenLocked += p.realizedPnlUsd;
			rawOpenUnreal += p.unrealizedPnlUsd;
		}
		if (ethicsConditionIds.has(p.conditionId) || p.ethicsBlocked) {
			add("1_ETHICS_BLOCKED", p.totalPnlUsd, p.category);
		} else if (pairedConditionIds.has(p.conditionId)) {
			add("2_SAME_COND_PAIRED_YES_NO", p.totalPnlUsd, p.status);
		} else {
			const rec = reconByToken.get(p.tokenId);
			if (rec) {
				const rt = rec.roundTripMatchedShares > 0 ? rec.roundTripPnlUsd : 0;
				if (rec.roundTripMatchedShares > 0) {
					add("3_DEEP_ACTIVE_ROUNDTRIP_BUY_SELL", rt);
					for (const leg of LEGS) {
						if (rec.rtSharesByLeg[leg] > 0)
							addSub(
								"3_DEEP_ACTIVE_ROUNDTRIP_BUY_SELL",
								leg,
								rec.rtPnlByLeg[leg],
							);
					}
				}
				if (p.status === "OPEN") {
					openRtMoved += rt;
					add(
						"5_OPEN_LOCKED_PARTIAL_SELL",
						p.totalPnlUsd - p.unrealizedPnlUsd - rt,
						rec.roundTripMatchedShares > 0
							? "deep_residual_after_rt"
							: "deep_no_rt",
					);
					add(
						"6_OPEN_UNREALIZED_MTM",
						p.unrealizedPnlUsd,
						`${p.outcomeNorm}__${p.band4}`,
					);
				} else {
					add(
						"4_DEEP_RESIDUAL_HOLD_TO_SETTLE",
						p.totalPnlUsd - rt,
						`${p.outcomeNorm}__${p.band4}`,
					);
				}
			} else if (p.status === "OPEN") {
				add(
					"5_OPEN_LOCKED_PARTIAL_SELL",
					p.totalPnlUsd - p.unrealizedPnlUsd,
					"unwalked_open_locked",
				);
				add(
					"6_OPEN_UNREALIZED_MTM",
					p.unrealizedPnlUsd,
					`${p.outcomeNorm}__${p.band4}`,
				);
			} else {
				add(
					"7_UNWALKED_CLOSED_REDEEMABLE",
					p.totalPnlUsd,
					`${p.outcomeNorm}__${p.band4}`,
				);
			}
		}
	}
	const buckets = WF_KEYS.map((k) => {
		const t = tots[k] as { usd: number; rows: number };
		const rs = subs[k] as Record<string, { usd: number; rows: number }>;
		const subSplits = Object.fromEntries(
			Object.keys(rs)
				.sort((a, b) => Math.abs(rs[b]?.usd ?? 0) - Math.abs(rs[a]?.usd ?? 0))
				.map((sk) => {
					const s = rs[sk] as { usd: number; rows: number };
					return [
						sk,
						{
							usd: r2(s.usd),
							pctOfBucket:
								Math.abs(t.usd) > 0.01 ? r2((s.usd / t.usd) * 100) : null,
							rows: s.rows,
						},
					];
				}),
		);
		return {
			key: k,
			usd: r2(t.usd),
			pctOfSummedTotal:
				Math.abs(sumTot) > 0.01 ? r2((t.usd / sumTot) * 100) : null,
			pctOfUserPnl:
				Math.abs(userPnlPositionPnl) > 0.01
					? r2((t.usd / userPnlPositionPnl) * 100)
					: null,
			rows: t.rows,
			subSplits,
		};
	});
	const rawSum = WF_KEYS.reduce((s, k) => s + (tots[k]?.usd ?? 0), 0);
	const err = rawSum - sumTot;
	return {
		buckets,
		summedTotalPnlUsd: r2(sumTot),
		waterfallSumUsd: r2(buckets.reduce((s, b) => s + b.usd, 0)),
		waterfallSumErrorUsd: r4(err),
		rawOpenLockedRealizedUsd: r2(rawOpenLocked),
		rawOpenUnrealizedUsd: r2(rawOpenUnreal),
		openRtMovedToBucket3Usd: r2(openRtMoved),
		closurePass: Math.abs(err) < 0.05,
	};
}

function summarizeSlice(slice: readonly LedgerRow[]) {
	let not = 0;
	let pnl = 0;
	let openCost = 0;
	let wins = 0;
	let set = 0;
	let wPx = 0;
	let wDen = 0;
	const cl: Array<{ eventId: string; ret: number; pnlUsd: number }> = [];
	for (const r of slice) {
		not += r.notionalUsd;
		pnl += r.totalPnlUsd;
		openCost += r.openCostUsdc;
		if (r.won !== null) {
			set += 1;
			if (r.won) wins += 1;
			const w = r.notionalUsd > 0 ? r.notionalUsd : 1;
			wPx += r.avgPrice * w;
			wDen += w;
		}
		if (r.notionalUsd > 1e-6)
			cl.push({
				eventId: r.eventId,
				ret: r.totalPnlUsd / r.notionalUsd,
				pnlUsd: r.totalPnlUsd,
			});
	}
	const cs = clusterEventStats(cl);
	const wr = set > 0 ? wins / set : null;
	const ap = wDen > 0 ? wPx / wDen : null;
	return {
		tokens: slice.length,
		nEvents: new Set(slice.map((r) => r.eventId)).size,
		notionalUsd: r2(not),
		openCostUsd: r2(openCost),
		totalPnlUsd: r2(pnl),
		roiPct: not > 0 ? r2((pnl / not) * 100) : null,
		settledCount: set,
		winRatePct: wr !== null ? r2(wr * 100) : null,
		avgEntryPrice: ap !== null ? r4(ap) : null,
		calibrationEdgePct: wr !== null && ap !== null ? r2((wr - ap) * 100) : null,
		eventTStat: r2(cs.tEv),
		exBest3Usd: r2(cs.exBest3),
		exBest5Usd: r2(cs.exBest5),
	};
}

function groupSlice(rows: readonly LedgerRow[], kf: (r: LedgerRow) => string) {
	const g = new Map<string, LedgerRow[]>();
	for (const r of rows) {
		const k = kf(r);
		const a = g.get(k) ?? [];
		a.push(r);
		g.set(k, a);
	}
	return Object.fromEntries(
		[...g.keys()].sort().map((k) => [k, summarizeSlice(g.get(k) ?? [])]),
	);
}

async function walkV2<T>(
	baseUrl: string,
	params: Record<string, string>,
	ns: string,
	maxPages: number,
	cacheDir: string,
) {
	const out: T[] = [];
	let cursor: string | null = null;
	let truncated = false;
	const seen = new Set<string>();
	for (let p = 0; p < maxPages; p++) {
		const qs = new URLSearchParams({ ...params, limit: "1000" });
		if (cursor) qs.set("cursor", cursor);
		const res = await cachedFetchJson<Paginated<T>>(
			`${baseUrl}?${qs.toString()}`,
			{ namespace: ns, ttlMs: 3_600_000, maxRetries: 3, cacheDir },
		);
		const batch = Array.isArray(res?.data) ? res.data : [];
		out.push(...batch);
		const rawC = res?.pagination?.next_cursor ?? res?.next_cursor;
		const next = typeof rawC === "string" && rawC.trim() ? rawC.trim() : null;
		if (!next || !batch.length) break;
		if (seen.has(next)) {
			truncated = true;
			break;
		}
		seen.add(next);
		cursor = next;
		if (p === maxPages - 1) truncated = true;
	}
	return { rows: out, truncated };
}

const dist = (xs: readonly number[]) =>
	xs.length
		? {
				n: xs.length,
				p10: r2(quantile([...xs], 0.1)),
				p25: r2(quantile([...xs], 0.25)),
				median: r2(median([...xs])),
				p75: r2(quantile([...xs], 0.75)),
				p90: r2(quantile([...xs], 0.9)),
			}
		: { n: 0, p10: null, p25: null, median: null, p75: null, p90: null };

function fillWindows(tsList: readonly number[], nowSec: number) {
	const s = tsList.filter((t) => t > 0).sort((a, b) => a - b);
	const ws: Array<{ start: number; end: number }> = [];
	const cap = 14 * 86_400;
	for (const ts of s) {
		const a = Math.max(0, ts - 86_400);
		const b = Math.min(nowSec, ts + 7 * 86_400);
		const prev = ws.at(-1);
		if (prev && a <= prev.end && b - prev.start <= cap)
			prev.end = Math.max(prev.end, b);
		else ws.push({ start: a, end: Math.min(nowSec, a + Math.min(cap, b - a)) });
	}
	if (ws.length <= 4) return ws;
	return ws
		.map((w) => ({
			w,
			c: s.filter((t) => t >= w.start && t <= w.end).length,
		}))
		.sort((a, b) => b.c - a.c || b.w.end - a.w.end)
		.slice(0, 4)
		.map((x) => x.w)
		.sort((a, b) => a.start - b.start);
}

async function main() {
	const t0 = Date.now();
	const nowSec = Math.floor(t0 / 1000);
	const opts = parseAttributionArgs(process.argv.slice(2));
	const el = () => (Date.now() - t0) / 1000;
	const POS_URL = "https://data-api.polymarket.com/v2/positions";
	const TR_URL = "https://data-api.polymarket.com/v2/trades";

	const pnlRes = await cachedFetchJson<{ data?: { points?: UserPnlPoint[] } }>(
		`https://data-api.polymarket.com/v2/user-pnl?user=${opts.wallet}&interval=all&fidelity=1d`,
		{ namespace: "user-pnl", ttlMs: 3_600_000, cacheDir: opts.cacheDir },
	);
	const curve = computeCurveSummary(pnlRes?.data?.points ?? []);

	const cDesc = await walkV2<PositionRowV2>(
		POS_URL,
		{
			user: opts.wallet,
			status: "CLOSED",
			sort_by: "TIMESTAMP",
			sort_direction: "DESC",
		},
		"pos-c-d",
		40,
		opts.cacheDir,
	);
	let closedRows = cDesc.rows;
	let closedOverlapped = !cDesc.truncated;
	let closedTruncated = cDesc.truncated;
	if (cDesc.truncated) {
		const dk = new Set(
			cDesc.rows.map((r) => `${r.token_id}:${r.condition_id}`),
		);
		const cAsc = await walkV2<PositionRowV2>(
			POS_URL,
			{
				user: opts.wallet,
				status: "CLOSED",
				sort_by: "TIMESTAMP",
				sort_direction: "ASC",
			},
			"pos-c-a",
			40,
			opts.cacheDir,
		);
		closedOverlapped = cAsc.rows.some((r) =>
			dk.has(`${r.token_id}:${r.condition_id}`),
		);
		closedRows = [...cDesc.rows, ...cAsc.rows];
		closedTruncated = !closedOverlapped;
	}
	const red = await walkV2<PositionRowV2>(
		POS_URL,
		{
			user: opts.wallet,
			status: "REDEEMABLE",
			sort_by: "TIMESTAMP",
			sort_direction: "DESC",
		},
		"pos-r",
		20,
		opts.cacheDir,
	);
	const opn = await walkV2<PositionRowV2>(
		POS_URL,
		{
			user: opts.wallet,
			status: "OPEN",
			sort_by: "TIMESTAMP",
			sort_direction: "DESC",
		},
		"pos-o",
		20,
		opts.cacheDir,
	);
	const { rows: dedupedRaw, duplicateCount } = dedupePositionsPriority([
		...closedRows,
		...red.rows,
		...opn.rows,
	]);
	const ledger = reconcileLedger(dedupedRaw, curve.positionPnl);
	const rows = ledger.rows;

	const cOut = new Map<string, Set<OutcomeNorm>>();
	const ethicsIds = new Set<string>();
	const evToks = new Map<string, LedgerRow[]>();
	const cRows = new Map<string, LedgerRow[]>();
	for (const r of rows) {
		const s = cOut.get(r.conditionId) ?? new Set<OutcomeNorm>();
		s.add(r.outcomeNorm);
		cOut.set(r.conditionId, s);
		if (r.ethicsBlocked) ethicsIds.add(r.conditionId);
		const ea = evToks.get(r.eventId) ?? [];
		ea.push(r);
		evToks.set(r.eventId, ea);
		const ca = cRows.get(r.conditionId) ?? [];
		ca.push(r);
		cRows.set(r.conditionId, ca);
	}
	const pairedIds = new Set<string>();
	const pairedExamples: Array<Record<string, unknown>> = [];
	for (const [cid, outs] of cOut.entries()) {
		if (!outs.has("YES") || !outs.has("NO")) continue;
		pairedIds.add(cid);
		const cr = cRows.get(cid) ?? [];
		const yr = cr.find((x) => x.outcomeNorm === "YES");
		const nr = cr.find((x) => x.outcomeNorm === "NO");
		pairedExamples.push({
			title: (yr ?? nr)?.title.slice(0, 56),
			avgYes: yr ? r4(yr.avgPrice) : null,
			avgNo: nr ? r4(nr.avgPrice) : null,
			sumAvg: yr && nr ? r4(yr.avgPrice + nr.avgPrice) : null,
			pnlUsd: r2(cr.reduce((s, x) => s + x.totalPnlUsd, 0)),
		});
	}

	const dated = rows
		.filter((r) => r.eventTsSec > 0 && r.notionalUsd > 0)
		.sort((a, b) => a.eventTsSec - b.eventTsSec);
	const halfNot = dated.reduce((s, r) => s + r.notionalUsd, 0) / 2;
	let cum = 0;
	let activeMidTs = 0;
	for (const r of dated) {
		cum += r.notionalUsd;
		if (cum >= halfNot) {
			activeMidTs = r.eventTsSec;
			break;
		}
	}

	const evAgg = [...evToks.entries()].map(([eventId, arr]) => ({
		eventId,
		title: (arr[0]?.eventTitle ?? eventId).slice(0, 60),
		category: arr[0]?.category ?? "other",
		negRisk: arr.some((x) => x.negativeRisk),
		tokens: arr.length,
		yesTokens: arr.filter((x) => x.outcomeNorm === "YES").length,
		noTokens: arr.filter((x) => x.outcomeNorm === "NO").length,
		pnlUsd: r2(arr.reduce((s, x) => s + x.totalPnlUsd, 0)),
		openCostUsd: r2(arr.reduce((s, x) => s + x.openCostUsdc, 0)),
	}));
	const evSorted = [...evAgg].sort((a, b) => b.pnlUsd - a.pnlUsd);
	const evCl = clusterEventStats(
		rows
			.filter((r) => r.notionalUsd > 1e-6)
			.map((r) => ({
				eventId: r.eventId,
				ret: r.totalPnlUsd / r.notionalUsd,
				pnlUsd: r.totalPnlUsd,
			})),
	);

	// Activity check
	const actRows = await walkV2<{
		type?: string;
		side?: string;
		usdc_size?: number | string | null;
	}>(
		"https://data-api.polymarket.com/v2/activity",
		{ user: opts.wallet },
		"activity",
		10,
		opts.cacheDir,
	).catch(() => ({ rows: [], truncated: false }));
	const countsByType: Record<string, number> = {};
	const usdcByType: Record<string, number> = {};
	let actBuy = 0;
	let actSell = 0;
	for (const r of actRows.rows) {
		const t = String(r.type ?? "UNKNOWN").toUpperCase();
		countsByType[t] = (countsByType[t] ?? 0) + 1;
		usdcByType[t] = r2((usdcByType[t] ?? 0) + num(r.usdc_size));
		if (t === "TRADE") {
			if (String(r.side ?? "").toUpperCase() === "BUY") actBuy += 1;
			else if (String(r.side ?? "").toUpperCase() === "SELL") actSell += 1;
		}
	}

	// Stage B: Per-condition deep trade walk
	const condRanked = [...cRows.entries()]
		.map(([cid, arr]) => ({
			cid,
			absPnl: arr.reduce((s, x) => s + Math.abs(x.totalPnlUsd), 0),
			netPnl: arr.reduce((s, x) => s + x.totalPnlUsd, 0),
			category: arr[0]?.category ?? "other",
			negRisk: arr.some((x) => x.negativeRisk),
			rows: arr,
		}))
		.sort((a, b) => b.absPnl - a.absPnl);
	const reconByTok = new Map<string, TokenFillRecon>();
	const walkedIds: string[] = [];
	let tradeTruncConds = 0;
	let softDeadlineHit = false;
	const tradeDeadline = Math.min(
		opts.softDeadlineS * 0.56,
		opts.softDeadlineS - 95,
	);
	let httpErrors = 0;
	for (const item of condRanked.slice(0, opts.topConditions)) {
		if (el() >= tradeDeadline) {
			softDeadlineHit = true;
			break;
		}
		try {
			const [allT, takT] = await Promise.all([
				walkV2<TradeRowV2>(
					TR_URL,
					{ user: opts.wallet, condition: item.cid, taker_only: "false" },
					"tr-a",
					6,
					opts.cacheDir,
				),
				walkV2<TradeRowV2>(
					TR_URL,
					{ user: opts.wallet, condition: item.cid, taker_only: "true" },
					"tr-t",
					6,
					opts.cacheDir,
				),
			]);
			if (allT.truncated || takT.truncated) tradeTruncConds += 1;
			const endRef = Math.min(
				nowSec,
				Math.max(...item.rows.map((r) => r.eventTsSec || nowSec)),
			);
			for (const [tid, rec] of reconstructTokenFills(
				item.cid,
				allT.rows,
				takT.rows,
				endRef,
			))
				reconByTok.set(tid, rec);
			walkedIds.push(item.cid);
		} catch (err) {
			httpErrors += 1;
			if (!opts.compact) logNon404(`trades(${item.cid})`, err);
		}
	}
	const walkedSet = new Set(walkedIds);
	const walkedAbs = condRanked
		.filter((c) => walkedSet.has(c.cid))
		.reduce((s, c) => s + c.absPnl, 0);
	const walkedNet = condRanked
		.filter((c) => walkedSet.has(c.cid))
		.reduce((s, c) => s + c.netPnl, 0);

	// Gamma batch metadata (closed=true then false) + live CLOB fd probes
	const gammaMap = new Map<string, GammaMkt>();
	for (const cf of ["true", "false"] as const) {
		const miss = walkedIds.filter((c) => !gammaMap.has(c));
		for (let i = 0; i < miss.length; i += 20) {
			const qs = miss
				.slice(i, i + 20)
				.map((c) => `condition_ids=${encodeURIComponent(c)}`)
				.join("&");
			try {
				const list = await cachedFetchJson<GammaMkt[]>(
					`https://gamma-api.polymarket.com/markets?${qs}&closed=${cf}&limit=20`,
					{
						namespace: `gm-${cf}`,
						ttlMs: 86_400_000,
						maxRetries: 2,
						cacheDir: opts.cacheDir,
					},
				);
				if (Array.isArray(list))
					for (const m of list)
						if (m?.conditionId) gammaMap.set(m.conditionId, m);
			} catch (err) {
				httpErrors += 1;
				if (!opts.compact) logNon404(`gamma(${cf})`, err);
			}
		}
	}
	const fdMap = new Map<string, FeeDescriptor | null>();
	const probed = new Map<string, number>();
	for (const item of condRanked.filter((c) => walkedSet.has(c.cid))) {
		const bk = `${item.category}__${item.negRisk ? "nr" : "bin"}`;
		if ((probed.get(bk) ?? 0) >= 2) continue;
		probed.set(bk, (probed.get(bk) ?? 0) + 1);
		const info = await getClobMarket(item.cid, 86_400_000, opts.cacheDir);
		if (info?.fd) {
			fdMap.set(bk, info.fd);
			fdMap.set(item.cid, info.fd);
		} else if (!fdMap.has(bk)) fdMap.set(bk, null);
	}

	let mbSh = 0;
	let tbSh = 0;
	let msSh = 0;
	let tsSh = 0;
	let mbCnt = 0;
	let tbCnt = 0;
	let msCnt = 0;
	let tsCnt = 0;
	let mNot = 0;
	let tNot = 0;
	let takerFee = 0;
	let allTakerFee = 0;
	let preWinOnly = 0;
	const rtAvg: number[] = [];
	const rtFifo: number[] = [];
	const rtHold: number[] = [];
	const resHold: number[] = [];
	const ageBuyH: number[] = [];
	const tteBuyH: number[] = [];
	const settleMap = new Map<string, number | null>();
	for (const row of rows) {
		const rec = reconByTok.get(row.tokenId);
		if (!rec) continue;
		mbSh += rec.makerBuyShares;
		tbSh += rec.takerBuyShares;
		msSh += rec.makerSellShares;
		tsSh += rec.takerSellShares;
		mbCnt += rec.makerBuyCount;
		tbCnt += rec.takerBuyCount;
		msCnt += rec.makerSellCount;
		tsCnt += rec.takerSellCount;
		const fd =
			fdMap.get(row.conditionId) ??
			fdMap.get(`${row.category}__${row.negativeRisk ? "nr" : "bin"}`) ??
			null;
		for (const f of rec.fills) {
			if (f.isMaker) mNot += f.size * f.price;
			else {
				tNot += f.size * f.price;
				takerFee += computeTakerFee(f.size, f.price, fd);
			}
			allTakerFee += computeTakerFee(f.size, f.price, fd);
		}
		if (rec.preWindowSellOnlyShares > 0 && rec.buyShares === 0) preWinOnly += 1;
		if (rec.avgRoundTripSpreadCents !== null)
			rtAvg.push(rec.avgRoundTripSpreadCents);
		if (rec.fifoRoundTripSpreadCents !== null)
			rtFifo.push(rec.fifoRoundTripSpreadCents);
		if (rec.rtHoldHoursAvg !== null) rtHold.push(rec.rtHoldHoursAvg);
		if (rec.residualHoldHoursAvg !== null)
			resHold.push(rec.residualHoldHoursAvg);
		const gm = gammaMap.get(row.conditionId);
		if (gm) {
			const st = toTs(gm.startDate);
			const en = toTs(gm.endDate || gm.closedTime);
			if (rec.firstBuyTs !== null) {
				if (st > 0) ageBuyH.push((rec.firstBuyTs - st) / 3600);
				if (en > 0) tteBuyH.push((en - rec.firstBuyTs) / 3600);
			}
			const toks = parseJsonArray<string>(gm.clobTokenIds);
			const ops = parseJsonArray<string>(gm.outcomePrices).map(Number);
			const idx = toks.indexOf(row.tokenId);
			settleMap.set(
				row.tokenId,
				idx >= 0 && gm.closed && (ops[idx] === 0 || ops[idx] === 1)
					? (ops[idx] ?? null)
					: null,
			);
		}
	}

	// Markouts on top --markout-conditions
	const rAgg = Object.fromEntries(ROLES.map((r) => [r, mkRoleAcc()])) as Record<
		MarkoutRole,
		Record<MKey, MAcc>
	>;
	const idErr = Object.fromEntries(
		ROLES.map((r) => [r, { e: 0, s: 0 }]),
	) as Record<MarkoutRole, { e: number; s: number }>;
	let mOk = 0;
	let mTrap1 = 0;
	let mSkip = 0;
	let mConds = 0;
	const mDts: number[] = [];
	const allTakerBuys: Array<Record<string, unknown> & { notionalUsd: number }> =
		[];
	for (const item of condRanked
		.filter((c) => walkedSet.has(c.cid))
		.slice(0, opts.markoutConditions)) {
		if (el() >= opts.softDeadlineS - 25) {
			softDeadlineHit = true;
			break;
		}
		mConds += 1;
		for (const row of item.rows) {
			if (el() >= opts.softDeadlineS - 25) {
				softDeadlineHit = true;
				break;
			}
			const rec = reconByTok.get(row.tokenId);
			if (!rec?.fills.length) continue;
			const pts: PriceHistoryPoint[] = [];
			for (const w of fillWindows(
				rec.fills.map((f) => f.ts),
				nowSec,
			)) {
				if (w.end > w.start)
					pts.push(
						...(await getPriceHistory(
							row.tokenId,
							w.start,
							w.end,
							300,
							86_400_000,
							opts.cacheDir,
						)),
					);
			}
			const dedup = [...new Map(pts.map((p) => [p.timestamp, p])).values()];
			const res = computeFiveTermMarkout(
				rec.fills,
				dedup,
				settleMap.get(row.tokenId) ?? null,
			);
			if (!res.valid) {
				if (res.reason?.startsWith("trap1_")) mTrap1 += 1;
				else mSkip += 1;
				continue;
			}
			mOk += 1;
			if (res.medianDtSec !== null) mDts.push(res.medianDtSec);
			for (const tb of res.takerBuySamples ?? []) {
				allTakerBuys.push({
					title: row.title.slice(0, 48),
					category: row.category,
					outcome: row.outcomeNorm,
					...tb,
				});
			}
			for (const role of ROLES) {
				for (const mk of MKEYS) {
					const d = rAgg[role][mk];
					const s = res.byRole[role][mk];
					d.n += s.n;
					d.sh += s.sh;
					d.not += s.not;
					d.wShSum += s.wShSum;
					d.wNotSum += s.wNotSum;
				}
			}
			for (const pr of res.paired24hRows) {
				idErr[pr.role].e += pr.err * pr.sh;
				idErr[pr.role].s += pr.sh;
			}
		}
	}
	const fin = (a: MAcc) => ({
		shW: a.sh > 0 ? r4(a.wShSum / a.sh) : null,
		notW: a.not > 0 ? r4(a.wNotSum / a.not) : null,
		n: a.n,
	});
	const markout5Term = ROLES.map((role) => ({
		role,
		nFills: Math.max(rAgg[role].halfSpreadProxy.n, rAgg[role].mSettle.n),
		totalShares: r2(
			Math.max(rAgg[role].halfSpreadProxy.sh, rAgg[role].mSettle.sh),
		),
		totalNotional: r2(
			Math.max(rAgg[role].halfSpreadProxy.not, rAgg[role].mSettle.not),
		),
		preMove1hCents: fin(rAgg[role].preMove1h),
		preMove24hCents: fin(rAgg[role].preMove24h),
		halfSpreadProxyCents: fin(rAgg[role].halfSpreadProxy),
		m1hCents: fin(rAgg[role].m1h),
		m6hCents: fin(rAgg[role].m6h),
		m24hCents: fin(rAgg[role].m24h),
		m7dCents: fin(rAgg[role].m7d),
		macroDriftAfter24hCents: fin(rAgg[role].macroDriftAfter24h),
		mSettleCents: fin(rAgg[role].mSettle),
		paired24hIdentityErrCents:
			idErr[role].s > 0 ? r4(idErr[role].e / idErr[role].s) : null,
	}));

	const pairedRows: Array<{
		title: string;
		style: string;
		legGapHours: number | null;
		yesMakerBuySharePct: number;
		noMakerBuySharePct: number;
		sumAvgBuyPrices: number;
		pnlUsd: number;
	}> = [];
	const byStyle: Record<string, { count: number; pnlUsd: number }> = {
		simultaneous_lt_6h: { count: 0, pnlUsd: 0 },
		intraday_6_24h: { count: 0, pnlUsd: 0 },
		swing_lock_gt_24h: { count: 0, pnlUsd: 0 },
		unknown: { count: 0, pnlUsd: 0 },
	};
	for (const cid of pairedIds) {
		const cr = cRows.get(cid) ?? [];
		const yr = cr.find((x) => x.outcomeNorm === "YES");
		const nr = cr.find((x) => x.outcomeNorm === "NO");
		if (!yr || !nr) continue;
		const yRec = reconByTok.get(yr.tokenId);
		const nRec = reconByTok.get(nr.tokenId);
		if (!yRec?.buyShares || !nRec?.buyShares) continue;
		const gap =
			yRec.firstBuyTs !== null && nRec.firstBuyTs !== null
				? Math.abs(nRec.firstBuyTs - yRec.firstBuyTs) / 3600
				: null;
		const style =
			gap === null
				? "unknown"
				: gap < 6
					? "simultaneous_lt_6h"
					: gap <= 24
						? "intraday_6_24h"
						: "swing_lock_gt_24h";
		const pnlUsd = cr.reduce((s, x) => s + x.totalPnlUsd, 0);
		const st = byStyle[style] as { count: number; pnlUsd: number };
		st.count += 1;
		st.pnlUsd = r2(st.pnlUsd + pnlUsd);
		pairedRows.push({
			title: yr.title.slice(0, 48),
			style,
			legGapHours: gap !== null ? r2(gap) : null,
			yesMakerBuySharePct: r2((yRec.makerBuyShares / yRec.buyShares) * 100),
			noMakerBuySharePct: r2((nRec.makerBuyShares / nRec.buyShares) * 100),
			sumAvgBuyPrices: r4(yRec.avgBuyPrice + nRec.avgBuyPrice),
			pnlUsd: r2(pnlUsd),
		});
	}
	const gapVals = pairedRows
		.map((x) => x.legGapHours)
		.filter((v): v is number => v !== null);
	const pairedDissection = {
		walkedPairedCount: pairedRows.length,
		byStyle,
		medianLegGapHours: gapVals.length ? r2(median(gapVals)) : null,
		medianSumAvgBuy: pairedRows.length
			? r4(median(pairedRows.map((x) => x.sumAvgBuyPrices)))
			: null,
		top10Paired: [...pairedRows]
			.sort((a, b) => Math.abs(b.pnlUsd) - Math.abs(a.pnlUsd))
			.slice(0, 10),
	};
	const top15TakerBuys = allTakerBuys
		.sort((a, b) => b.notionalUsd - a.notionalUsd)
		.slice(0, 15);

	// Top 15 NegRisk events bracket geometry
	const negRiskPatterns: Array<Record<string, unknown>> = [];
	for (const e of evAgg
		.filter((x) => x.negRisk && /^\d+$/.test(x.eventId))
		.sort((a, b) => Math.abs(b.pnlUsd) - Math.abs(a.pnlUsd))
		.slice(0, 15)) {
		if (el() >= opts.softDeadlineS - 5) break;
		try {
			const ed = await cachedFetchJson<GammaEventLike>(
				`https://gamma-api.polymarket.com/events/${e.eventId}`,
				{
					namespace: "gamma-ev",
					ttlMs: 86_400_000,
					maxRetries: 2,
					cacheDir: opts.cacheDir,
				},
			);
			const mkts = ed?.markets ?? [];
			const sumYes = mkts.reduce(
				(s, m) =>
					s + (parseJsonArray<string>(m.outcomePrices).map(Number)[0] ?? 0),
				0,
			);
			negRiskPatterns.push({
				eventId: e.eventId,
				title: e.title.slice(0, 52),
				totalBrackets: mkts.length,
				tradedTokens: e.tokens,
				yesTokens: e.yesTokens,
				noTokens: e.noTokens,
				sumCurrentYes: r4(sumYes),
				pnlUsd: e.pnlUsd,
				openCostUsd: e.openCostUsd,
			});
		} catch (err) {
			httpErrors += 1;
			if (!opts.compact) logNon404(`gammaEv(${e.eventId})`, err);
		}
	}

	const waterfall = buildDeltaRepWaterfall(
		rows,
		reconByTok,
		pairedIds,
		ethicsIds,
		curve.positionPnl,
	);
	const fdTable = Object.fromEntries(
		[...fdMap.entries()].filter(([k]) => k.includes("__")),
	);
	const outMeta = {
		generatedAt: new Date().toISOString(),
		wallet: opts.wallet,
		elapsedSec: r2(el()),
		softDeadlineHit,
		httpErrors,
		dedupeDuplicates: duplicateCount,
		closedTruncated,
		closedOverlapped,
		redeemableTruncated: red.truncated,
		openTruncated: opn.truncated,
		tradeTruncatedConditions: tradeTruncConds,
		walkedConditions: walkedIds.length,
		totalConditions: condRanked.length,
		walkedAbsPnlCoveragePct: ledger.sumAbsTotalPnl
			? r2((walkedAbs / ledger.sumAbsTotalPnl) * 100)
			: 0,
		walkedNetPnlCoveragePct: Math.abs(ledger.summedTotalPnl)
			? r2((walkedNet / ledger.summedTotalPnl) * 100)
			: 0,
		markoutCondsVisited: mConds,
		markoutTokensOk: mOk,
		markoutTokensRejectedTrap1: mTrap1,
		markoutTokensSkipped: mSkip,
		markoutMedianDtSec: mDts.length ? r2(median(mDts)) : null,
	};
	const execSummary = {
		makerBuyShares: r2(mbSh),
		takerBuyShares: r2(tbSh),
		buyMakerSharePct: mbSh + tbSh > 0 ? r2((mbSh / (mbSh + tbSh)) * 100) : null,
		buyMakerCountPct:
			mbCnt + tbCnt > 0 ? r2((mbCnt / (mbCnt + tbCnt)) * 100) : null,
		makerSellShares: r2(msSh),
		takerSellShares: r2(tsSh),
		sellMakerSharePct:
			msSh + tsSh > 0 ? r2((msSh / (msSh + tsSh)) * 100) : null,
		sellMakerCountPct:
			msCnt + tsCnt > 0 ? r2((msCnt / (msCnt + tsCnt)) * 100) : null,
		overallMakerCountPct:
			mbCnt + tbCnt + msCnt + tsCnt > 0
				? r2(((mbCnt + msCnt) / (mbCnt + tbCnt + msCnt + tsCnt)) * 100)
				: null,
		avgFillSharesByRole: {
			MAKER_BUY: mbCnt > 0 ? r2(mbSh / mbCnt) : null,
			TAKER_BUY: tbCnt > 0 ? r2(tbSh / tbCnt) : null,
			MAKER_SELL: msCnt > 0 ? r2(msSh / msCnt) : null,
			TAKER_SELL: tsCnt > 0 ? r2(tsSh / tsCnt) : null,
		},
		overallMakerNotionalPct:
			mNot + tNot > 0 ? r2((mNot / (mNot + tNot)) * 100) : null,
		preWinSellOnlyTokens: preWinOnly,
		takerOnlyLiveFdFeeUsd: r2(takerFee),
		diagAllTakerLiveFdFeeUsd: r2(allTakerFee),
		representativeLiveFd: fdTable,
	};
	const outByOutcome = groupSlice(rows, (r) => r.outcomeNorm);
	const outByBand = Object.fromEntries(
		PRICE_BAND8_ORDER.map((b) => [
			b,
			summarizeSlice(rows.filter((r) => r.priceBand === b)),
		]),
	);
	const report = opts.compact
		? {
				meta: outMeta,
				reconciliation: {
					userPnlPositionPnlUsd: ledger.userPnlPositionPnl,
					summedTotalPnlUsd: ledger.summedTotalPnl,
					driftUsd: ledger.driftUsd,
					driftPct: ledger.driftPct,
					closedEarlySoldCount: ledger.closedEarlySoldCount,
					byStatus: ledger.byStatus,
				},
				settledOnlyCalibration: {
					byOutcome: outByOutcome,
					byPriceBand8: outByBand,
				},
				stageB: {
					execution: execSummary,
					pairedDissection,
					markout5Term,
					top15TakerBuys,
				},
				waterfall,
			}
		: {
				meta: outMeta,
				stageA: {
					curve,
					reconciliation: {
						userPnlPositionPnlUsd: ledger.userPnlPositionPnl,
						summedTotalPnlUsd: ledger.summedTotalPnl,
						sumAbsTotalPnlUsd: ledger.sumAbsTotalPnl,
						driftUsd: ledger.driftUsd,
						driftPct: ledger.driftPct,
						closedEarlySoldCount: ledger.closedEarlySoldCount,
						byStatus: ledger.byStatus,
						totalTokens: rows.length,
						totalEvents: evAgg.length,
						pairedConditionCount: pairedIds.size,
						pairedExamples: pairedExamples.slice(0, 10),
						ethicsConditionCount: ethicsIds.size,
						activeMidDate: activeMidTs
							? new Date(activeMidTs * 1000).toISOString().slice(0, 10)
							: null,
					},
					eventStats: {
						nEvents: evCl.nEvents,
						eventTStat: r2(evCl.tEv),
						exBest3Usd: r2(evSorted.slice(3).reduce((a, e) => a + e.pnlUsd, 0)),
						exBest5Usd: r2(evSorted.slice(5).reduce((a, e) => a + e.pnlUsd, 0)),
						exBest10Usd: r2(
							evSorted.slice(10).reduce((a, e) => a + e.pnlUsd, 0),
						),
					},
					byNegRisk: groupSlice(rows, (r) =>
						r.negativeRisk ? "neg_risk" : "binary",
					),
					byOutcome: outByOutcome,
					byCategory: groupSlice(rows, (r) => r.category),
					byPriceBand8: outByBand,
					byActiveHalf: groupSlice(rows, (r) =>
						activeMidTs && r.eventTsSec
							? r.eventTsSec <= activeMidTs
								? "H1_active"
								: "H2_active"
							: "undated",
					),
					byMonth: groupSlice(rows, (r) => r.monthKey),
					byEventDensity: groupSlice(rows, (r) => {
						const n = evToks.get(r.eventId)?.length ?? 1;
						return n === 1 ? "1_tok" : n <= 3 ? "2_3_tok" : "4plus_tok";
					}),
					top10Winners: evSorted.slice(0, 10),
					top10Losers: evSorted.slice(-10).reverse(),
				},
				stageB: {
					activity: {
						rowsScanned: actRows.rows.length,
						truncated: actRows.truncated,
						countsByType,
						usdcByType,
						buyCount: actBuy,
						sellCount: actSell,
					},
					execution: execSummary,
					pairedDissection,
					top15TakerBuys,
					distributions: {
						rtSpreadAvgCents: dist(rtAvg),
						rtSpreadFifoCents: dist(rtFifo),
						rtHoldHours: dist(rtHold),
						residualHoldHours: dist(resHold),
						ageAtFirstBuyHours: dist(ageBuyH),
						hoursToExpiryAtFirstBuy: dist(tteBuyH),
					},
					markout5Term,
					negRiskPatterns,
				},
				waterfall,
			};
	const rawJson = JSON.stringify(report);
	if (process.env.POLY_RESEARCH_RESULT_FILE)
		writeFileSync(process.env.POLY_RESEARCH_RESULT_FILE, rawJson);
	if (opts.outPath) saveJson(opts.outPath, report);
	console.log(
		`[stageA] bytes=${rawJson.length} userPnl=$${ledger.userPnlPositionPnl} sumTotal=$${ledger.summedTotalPnl} drift=$${ledger.driftUsd} (${ledger.driftPct}%) walked=${walkedIds.length}/${condRanked.length} (${outMeta.walkedAbsPnlCoveragePct}% |PnL|) earlySold=${ledger.closedEarlySoldCount}`,
	);
	console.log(
		`[exec] buyMkrSh=${execSummary.buyMakerSharePct}% buyMkrCnt=${execSummary.buyMakerCountPct}% sellMkrSh=${execSummary.sellMakerSharePct}% sellMkrCnt=${execSummary.sellMakerCountPct}% allMkrCnt=${execSummary.overallMakerCountPct}% allMkrNot=${execSummary.overallMakerNotionalPct}%`,
	);
	console.log(
		`[paired] n=${pairedDissection.walkedPairedCount} medGapH=${pairedDissection.medianLegGapHours} medSum=${pairedDissection.medianSumAvgBuy} styles=${JSON.stringify(pairedDissection.byStyle)}`,
	);
	console.log(
		`[waterfall] sum=$${waterfall.waterfallSumUsd} err=$${waterfall.waterfallSumErrorUsd} pass=${waterfall.closurePass}`,
	);
	for (const b of waterfall.buckets)
		console.log(
			`  ${b.key.padEnd(34)} $${String(b.usd).padStart(10)} (${b.pctOfSummedTotal ?? "n/a"}%) rows=${b.rows}`,
		);
}

const entryArg = process.argv[1];
if (entryArg && import.meta.url === pathToFileURL(resolve(entryArg)).href) {
	main().catch((err) => {
		console.error("[analyze-0x831449c4] fatal:", err);
		process.exitCode = 1;
	});
}
