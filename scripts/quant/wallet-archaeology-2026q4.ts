// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/wallet-archaeology-2026q4.ts
 * Purpose: Hosted EU poly-sandbox CLI for (1) 2026 Q4 non-RN1 Polymarket wallet discovery
 *   across weather, crypto one-touch barriers, and clean non-tweet NegRisk cohorts,
 *   (2) Trap #12 full-book accounting & event-level cashflow residual diagnostics for
 *   `balthazar` and `0x66e7ce01`, and (3) deep single-wallet `$0.00`-drift audits.
 * Scope: Standalone read-only research CLI under scripts/quant/; never places orders and
 *   never imported by production runtime.
 * Invariants:
 *   - Anchors dollar P&L strictly on `/v2/user-pnl`; flags `|driftPct| > 5%` as Trap #12.
 *   - Checks all 4 `/v2/user-pnl` accounting identities (`realized`, `position`, `economic`, `trade`).
 *   - Uses strict word-boundary category classification (`sports` before `weather` so
 *     `NCAA Football` never mis-buckets as `weather`) and excludes `politics`/`macro`/`conflict`.
 *   - Uses `taker_only=false` vs `taker_only=true` for both fill-count and share/notional maker%.
 *   - Deduplicates positions across `OPEN`/`REDEEMABLE`/`CLOSED` (`REDEEMABLE > OPEN > CLOSED`).
 *   - Keeps compact projected rows in memory so `277K+` position walks stay well under 1 GiB RSS.
 * Side-effects: Rate-limited GETs to public Polymarket Gamma/Data/CLOB APIs; cache/JSON under cwd.
 * Links: https://poly.cognidao.org/work/items/spike.5051,
 *   https://poly.cognidao.org/knowledge/poly-trader-ecosystem-researcher,
 *   https://poly.cognidao.org/knowledge/polymarket-measurement-traps,
 *   https://poly.cognidao.org/knowledge/bet-exemplar-residual-closure
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI research tool

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	cachedFetchJson,
	DEFAULT_CACHE_ROOT,
	type FeeDescriptor,
	type GammaEventLike,
	getClobMarket,
	isEthicsBlocked,
	logNon404,
	mean,
	parseCliFlag,
	saveJson,
	stddev,
} from "./polymarket-research-lib";

export const KNOWN_WALLET_PREFIXES: readonly string[] = [
	// 11 existing non-RN1 dossiers
	"0x331bf91c", // BeefSlayer
	"0x831449c4", // 0x831449c4
	"0x20f35464", // go1000
	"0xdb5ad26b", // 0xDB5
	"0x5a218c7a", // balthazar
	"0x66e7ce01", // 0x66E7ce01
	"0x0ffcad49", // perfectnostalgia
	"0xb5e83a63", // waitingroom
	"0x777fae71", // Albert 1953
	"0x90ed5bff", // failstober
	"0xc7d02944", // 0xc7D02944
	// Flagship sports
	"0x2005d16a", // RN1
	"0x204f72f3", // Swisstony
	// 20 weather-ev-trader-forensics peers
	"0x0205406c",
	"0x0d3d0555",
	"0x1f1cb514",
	"0x279c5de3",
	"0x29a50829",
	"0x29eda18d",
	"0x4676402c",
	"0x51dbdd2b",
	"0x65f7226a",
	"0x6838464d",
	"0x68915897",
	"0x6a8d1709",
	"0x8383a695",
	"0x88171302",
	"0x9350b292",
	"0x9b7b804c",
	"0xae6d1b51",
	"0xb40e8967",
	"0xce0b1054",
	"0xeb1b3ef2",
];

const KNOWN_PREFIX_SET = new Set(KNOWN_WALLET_PREFIXES);

export function isKnownWallet(address: string): boolean {
	const norm = address.trim().toLowerCase();
	if (!norm.startsWith("0x") || norm.length < 10) return false;
	return KNOWN_PREFIX_SET.has(norm.slice(0, 10));
}

export type StrictCategory =
	| "geopolitics_conflict"
	| "politics"
	| "macro_econ"
	| "sports"
	| "tweets_mentions"
	| "weather"
	| "crypto_speed_5m15m"
	| "crypto_barrier"
	| "crypto_other"
	| "tech_ai"
	| "culture"
	| "other";

export interface StrictClassification {
	category: StrictCategory;
	ethicsBlocked: boolean;
	scopeExcluded: boolean;
	speedExcluded: boolean;
}

const GEOPOLITICS_CONFLICT_RE =
	/\b(iran|israel|ukraine|russia|russian|gaza|hamas|hezbollah|taiwan|north korea|cuba|venezuela|ceasefire|airstrike|military strike|invade|invasion|missile|nuclear|war with|nato strike|coup|hormuz)\b/i;

const POLITICS_RE =
	/\b(election|electoral|president|presidential|senate|senator|house of representatives|governor|mayor|mayoral|parliament|parliamentary|prime minister|chancellor|trump|biden|nominee|primary|congress|cabinet|minister|approval rating|government shutdown|impeach|veto|democrat|democratic|republican|party win|referendum|ballot|coalition)\b/i;

const MACRO_ECON_RE =
	/\b(fed|fomc|federal reserve|interest rate|rate cut|rate hike|bps|cpi|inflation|gdp|unemployment|nonfarm|payroll|recession|tariff|treasury|yield curve|ecb|boj|bank of england|central bank|crude oil|wti|brent|oil|gold|silver|s&p 500|sp500|nasdaq|dow jones|earnings|ipo)\b/i;

const SPORTS_RE =
	/\b(nba|nfl|nhl|mlb|ncaa|cfb|cbb|soccer|football|epl|ucl|tennis|atp|wta|itf|mma|ufc|boxing|golf|pga|cricket|f1|formula 1|esports|cs2|csgo|dota|lol|valorant|super bowl|world cup|stanley cup|world series|premier league|champions league|la liga|serie a|bundesliga|mvp|ballon d'or|heisman|cy young|playoffs|championship)\b/i;

const TWEETS_RE =
	/\b(tweet|tweets|post count|elon musk.*post|mentions|truth social|say.*times|word.*said)\b/i;

const WEATHER_RE =
	/\b(highest temperature|lowest temperature|daily high|daily low|high temperature|low temperature|weather|rainfall|snow(?:ed|ing|fall)?|hurricane|tornado|celsius|fahrenheit|°[cf]|precipitation)\b/i;

const CRYPTO_ASSET_RE =
	/\b(bitcoin|btc|ethereum|eth|solana|sol|xrp|dogecoin|doge|bnb|crypto|cardano|ada|sui|avax|hyperliquid|hype|chainlink|link|litecoin|ltc|zcash|zec|airdrop|fdv|tge)\b/i;

const CRYPTO_SPEED_RE =
	/\b(up or down|updown|5m|15m|5-minute|15-minute|5 min|15 min|1m|1-minute)\b/i;

const CRYPTO_BARRIER_RE =
	/\b(reach|hit|dip to|dip below|touch|drop to|fall to|pump to|all[\s-]time high|ath|what price will)\b/i;

const TECH_AI_RE =
	/\b(openai|anthropic|claude|opus|sonnet|haiku|grok|xai|gemini|gpt|llama|deepseek|ai model|chatgpt|nvidia|apple|microsoft|google|meta|spacex|cursor|sora|perplexity|mistral|qwen)\b/i;

const CULTURE_RE =
	/\b(movie|box office|grossing|album|song|billboard|spotify|netflix|oscar|oscars|grammy|emmy|youtube|tiktok|streamer|celebrity|mrbeast|taylor swift|rotten tomatoes|rt score)\b/i;

/** Word-boundary market classifier fixing substring collisions (e.g. NCAA Football -> sports, not weather). */
export function classifyMarketStrict(text: string): StrictClassification {
	const raw = text ?? "";
	const ethicsBlocked =
		isEthicsBlocked(raw) || GEOPOLITICS_CONFLICT_RE.test(raw);
	if (ethicsBlocked) {
		return {
			category: "geopolitics_conflict",
			ethicsBlocked: true,
			scopeExcluded: true,
			speedExcluded: false,
		};
	}
	if (SPORTS_RE.test(raw)) {
		return {
			category: "sports",
			ethicsBlocked: false,
			scopeExcluded: true,
			speedExcluded: false,
		};
	}
	if (TWEETS_RE.test(raw)) {
		return {
			category: "tweets_mentions",
			ethicsBlocked: false,
			scopeExcluded: true,
			speedExcluded: false,
		};
	}
	if (WEATHER_RE.test(raw)) {
		return {
			category: "weather",
			ethicsBlocked: false,
			scopeExcluded: false,
			speedExcluded: false,
		};
	}
	if (CRYPTO_ASSET_RE.test(raw)) {
		if (CRYPTO_SPEED_RE.test(raw)) {
			return {
				category: "crypto_speed_5m15m",
				ethicsBlocked: false,
				scopeExcluded: true,
				speedExcluded: true,
			};
		}
		if (CRYPTO_BARRIER_RE.test(raw)) {
			return {
				category: "crypto_barrier",
				ethicsBlocked: false,
				scopeExcluded: false,
				speedExcluded: false,
			};
		}
		return {
			category: "crypto_other",
			ethicsBlocked: false,
			scopeExcluded: false,
			speedExcluded: false,
		};
	}
	if (POLITICS_RE.test(raw)) {
		return {
			category: "politics",
			ethicsBlocked: false,
			scopeExcluded: true,
			speedExcluded: false,
		};
	}
	if (MACRO_ECON_RE.test(raw)) {
		return {
			category: "macro_econ",
			ethicsBlocked: false,
			scopeExcluded: true,
			speedExcluded: false,
		};
	}
	if (TECH_AI_RE.test(raw)) {
		return {
			category: "tech_ai",
			ethicsBlocked: false,
			scopeExcluded: false,
			speedExcluded: false,
		};
	}
	if (CULTURE_RE.test(raw)) {
		return {
			category: "culture",
			ethicsBlocked: false,
			scopeExcluded: false,
			speedExcluded: false,
		};
	}
	if (/\bvs\.?\s/i.test(raw)) {
		return {
			category: "sports",
			ethicsBlocked: false,
			scopeExcluded: true,
			speedExcluded: false,
		};
	}
	return {
		category: "other",
		ethicsBlocked: false,
		scopeExcluded: false,
		speedExcluded: false,
	};
}

export interface UserPnlPoint {
	timestamp: number;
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
	economic_pnl?: number | null;
	trade_pnl?: number | null;
	fees_paid?: number | null;
	volume_usdc?: number | null;
	trade_count?: number | null;
}

export interface CurveIdentities {
	realizedSplitErr: number;
	positionSumErr: number;
	economicSumErr: number;
	tradeSumErr: number;
	feesPaidRaw: number;
	feesPaidSign: "negative" | "zero" | "positive";
	allZeroWithinCent: boolean;
}

export interface CurveAnalysis {
	points: number;
	firstTs: number;
	lastTs: number;
	activeMonths: number;
	positionPnl: number;
	realizedPnl: number;
	realizedMarketPnl: number;
	realizedLpPnl: number;
	realizedComboPnl: number;
	unrealizedPnl: number;
	walletIncome: number;
	rewardIncome: number;
	makerRebate: number;
	takerRebate: number;
	feesRefunded: number;
	yieldIncome: number;
	referralIncome: number;
	feesPaid: number;
	tradePnl: number;
	economicPnl: number;
	volumeUsdc: number;
	tradeCount: number;
	roiOnVolumePct: number;
	h1Pnl: number;
	h2Pnl: number;
	h1SharpeAnn: number;
	h2SharpeAnn: number;
	posDayPct: number;
	rSquared: number;
	maxDdUsd: number;
	maxDdPctOfPeak: number;
	maxDdPctOfFinal: number;
	subsidySharePct: number;
	rewardSharePct: number;
	rebateSharePct: number;
	identities: CurveIdentities;
}

export interface SlimPosition {
	tid: string;
	cid: string;
	eid: string;
	slug: string;
	title: string;
	evTitle: string;
	status: "OPEN" | "REDEEMABLE" | "CLOSED";
	nr: boolean;
	outcomeIdx: number;
	avgPx: number;
	sh: number;
	curSz: number;
	curPx: number;
	curVal: number;
	totCost: number;
	rp: number;
	up: number;
	tp: number;
	fees: number;
}

export interface ActivityRowV2 {
	timestamp?: number;
	condition_id?: string | null;
	type?: string | null;
	side?: string | null;
	size?: number | string | null;
	usdc_size?: number | string | null;
	price?: number | string | null;
	token_id?: string | null;
	transaction_hash?: string | null;
}

export interface TradeRowV2 {
	proxy_wallet?: string;
	condition_id?: string;
	token_id?: string;
	side?: string;
	size?: number | string;
	price?: number | string;
	timestamp?: number;
	transaction_hash?: string;
}

interface PaginatedV2<T> {
	data?: T[];
	pagination?: { next_cursor?: string | null };
	next_cursor?: string | null;
}

const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};
const r2 = (v: number): number => Math.round(v * 100) / 100;
const r4 = (v: number): number => Math.round(v * 10_000) / 10_000;

function extractCursor<T>(
	res: PaginatedV2<T> | null | undefined,
): string | null {
	const c = res?.pagination?.next_cursor ?? res?.next_cursor;
	return typeof c === "string" && c.trim().length > 0 ? c.trim() : null;
}

function linearR2(vals: number[]): number {
	const n = vals.length;
	if (n < 3) return 0;
	let sx = 0;
	let sy = 0;
	let sxx = 0;
	let sxy = 0;
	for (let i = 0; i < n; i++) {
		const y = vals[i] ?? 0;
		sx += i;
		sy += y;
		sxx += i * i;
		sxy += i * y;
	}
	const den = n * sxx - sx * sx;
	if (den === 0) return 0;
	const slope = (n * sxy - sx * sy) / den;
	const intercept = (sy - slope * sx) / n;
	const my = sy / n;
	let sst = 0;
	let ssr = 0;
	for (let i = 0; i < n; i++) {
		const y = vals[i] ?? 0;
		sst += (y - my) ** 2;
		ssr += (y - (intercept + slope * i)) ** 2;
	}
	return sst === 0 ? 0 : Math.max(0, 1 - ssr / sst);
}

/** Compute curve metrics, 50/50 OOS Sharpe/DD, subsidy ratios, and 4 accounting identity checks. */
export function analyzeUserPnlCurve(
	points: readonly UserPnlPoint[],
): CurveAnalysis {
	const sorted = [...points]
		.filter((p) => Number.isFinite(p.timestamp))
		.sort((a, b) => a.timestamp - b.timestamp);
	if (sorted.length === 0) {
		throw new Error("Empty /v2/user-pnl curve");
	}
	const first = sorted[0] as UserPnlPoint;
	const last = sorted.at(-1) as UserPnlPoint;
	const activeMonths = Math.max(
		0,
		(last.timestamp - first.timestamp) / (30.4375 * 86_400),
	);
	const vals = sorted.map((p) => num(p.position_pnl));
	const diffs: number[] = [];
	let peak = vals[0] ?? 0;
	let maxDdUsd = 0;
	let maxDdPctOfPeak = 0;
	for (let i = 0; i < vals.length; i++) {
		const v = vals[i] ?? 0;
		if (v > peak) peak = v;
		const dd = peak - v;
		if (dd > maxDdUsd) maxDdUsd = dd;
		if (peak > 0) {
			const pct = (dd / peak) * 100;
			if (pct > maxDdPctOfPeak) maxDdPctOfPeak = pct;
		}
		if (i > 0) diffs.push(v - (vals[i - 1] ?? 0));
	}
	const split = Math.floor(diffs.length / 2);
	const h1 = diffs.slice(0, split);
	const h2 = diffs.slice(split);
	const sharpe = (xs: number[]): number => {
		const sd = stddev(xs);
		const m = mean(xs);
		if (xs.length < 3 || sd <= 0) return 0;
		if (m !== 0 && sd <= 1e-12 * Math.abs(m)) return 0;
		return r2((m / sd) * Math.sqrt(365));
	};

	const positionPnl = num(last.position_pnl);
	const realizedPnl = num(last.realized_pnl);
	const realizedMarketPnl = num(last.realized_market_pnl);
	const realizedLpPnl = num(last.realized_lp_pnl);
	const realizedComboPnl = num(last.realized_combo_pnl);
	const unrealizedPnl = num(last.unrealized_pnl);
	const walletIncome = num(last.wallet_income);
	const rewardIncome = num(last.reward_income);
	const makerRebate = num(last.maker_rebate);
	const takerRebate = num(last.taker_rebate);
	const feesRefunded = num(last.fees_refunded);
	const yieldIncome = num(last.yield_income);
	const referralIncome = num(last.referral_income);
	const feesPaid = num(last.fees_paid);
	const tradePnl = num(last.trade_pnl);
	const economicPnl = num(last.economic_pnl);
	const volumeUsdc = num(last.volume_usdc);
	const tradeCount = num(last.trade_count);

	const realizedSplitErr =
		realizedMarketPnl + realizedLpPnl + realizedComboPnl - realizedPnl;
	const positionSumErr = realizedPnl + unrealizedPnl - positionPnl;
	const economicSumErr = positionPnl + walletIncome - economicPnl;
	const tradeSumErr = positionPnl - feesPaid - tradePnl;
	const allZeroWithinCent =
		Math.abs(realizedSplitErr) <= 0.01 &&
		Math.abs(positionSumErr) <= 0.01 &&
		Math.abs(economicSumErr) <= 0.01 &&
		Math.abs(tradeSumErr) <= 0.01;

	const denomEcon =
		economicPnl > 0
			? economicPnl
			: Math.abs(positionPnl) + Math.max(0, walletIncome);
	const pct = (x: number) => (denomEcon > 0 ? r2((x / denomEcon) * 100) : 0);
	const maxDdPctOfFinal =
		positionPnl > 0 ? r2((maxDdUsd / positionPnl) * 100) : 999;

	return {
		points: sorted.length,
		firstTs: first.timestamp,
		lastTs: last.timestamp,
		activeMonths: r2(activeMonths),
		positionPnl: r2(positionPnl),
		realizedPnl: r2(realizedPnl),
		realizedMarketPnl: r2(realizedMarketPnl),
		realizedLpPnl: r2(realizedLpPnl),
		realizedComboPnl: r2(realizedComboPnl),
		unrealizedPnl: r2(unrealizedPnl),
		walletIncome: r2(walletIncome),
		rewardIncome: r2(rewardIncome),
		makerRebate: r2(makerRebate),
		takerRebate: r2(takerRebate),
		feesRefunded: r2(feesRefunded),
		yieldIncome: r2(yieldIncome),
		referralIncome: r2(referralIncome),
		feesPaid: r2(feesPaid),
		tradePnl: r2(tradePnl),
		economicPnl: r2(economicPnl),
		volumeUsdc: r2(volumeUsdc),
		tradeCount,
		roiOnVolumePct: volumeUsdc > 0 ? r2((positionPnl / volumeUsdc) * 100) : 0,
		h1Pnl: r2(h1.reduce((a, b) => a + b, 0)),
		h2Pnl: r2(h2.reduce((a, b) => a + b, 0)),
		h1SharpeAnn: sharpe(h1),
		h2SharpeAnn: sharpe(h2),
		posDayPct:
			diffs.length > 0
				? r2((diffs.filter((d) => d > 0).length / diffs.length) * 100)
				: 0,
		rSquared: r4(linearR2(vals)),
		maxDdUsd: r2(maxDdUsd),
		maxDdPctOfPeak: r2(maxDdPctOfPeak),
		maxDdPctOfFinal,
		subsidySharePct: pct(walletIncome),
		rewardSharePct: pct(rewardIncome),
		rebateSharePct: pct(makerRebate + takerRebate),
		identities: {
			realizedSplitErr: r4(realizedSplitErr),
			positionSumErr: r4(positionSumErr),
			economicSumErr: r4(economicSumErr),
			tradeSumErr: r4(tradeSumErr),
			feesPaidRaw: r2(feesPaid),
			feesPaidSign:
				feesPaid < 0 ? "negative" : feesPaid > 0 ? "positive" : "zero",
			allZeroWithinCent,
		},
	};
}

/** Stage-1 curve screen filtering luck, short tenure, reward/subsidy illusions, and unrealized-only gains. */
export function screenCurveCandidate(c: CurveAnalysis): {
	passed: boolean;
	failReasons: string[];
	tier: string;
} {
	const failReasons: string[] = [];
	if (c.activeMonths < 2.0) failReasons.push("short_tenure_luck");
	if (c.positionPnl < 5000) failReasons.push("below_5k_net");
	if (c.h1Pnl <= 0 || c.h2Pnl <= 0) failReasons.push("failed_50_50_oos");
	if (c.h2SharpeAnn < 1.0 || c.rSquared < 0.65) {
		failReasons.push("inconsistent_luck");
	}
	if (c.maxDdPctOfFinal > 35) failReasons.push("excessive_drawdown");
	if (c.subsidySharePct >= 30 || c.rewardSharePct >= 20) {
		failReasons.push("reward_subsidy_illusion");
	}
	if (c.realizedPnl <= 0 && c.unrealizedPnl > 0) {
		failReasons.push("unrealized_only_illusion");
	}
	if (c.tradeCount < 100) failReasons.push("low_sample_luck");

	const tier =
		c.positionPnl >= 500_000
			? "$500K+"
			: c.positionPnl >= 100_000
				? "$100K-$500K"
				: c.positionPnl >= 10_000
					? "$10K-$100K"
					: c.positionPnl >= 5000
						? "$5K-$10K"
						: "<$5K";
	return { passed: failReasons.length === 0, failReasons, tier };
}

export interface EventCashflowAudit {
	eventKey: string;
	eventTitle: string;
	category: StrictCategory;
	ethicsBlocked: boolean;
	isNegRisk: boolean;
	conditionsQueried: number;
	totalConditionsInEvent: number;
	activityTruncated: boolean;
	activityCounts: Record<string, number>;
	tradeBuyUsdc: number;
	tradeSellUsdc: number;
	splitUsdc: number;
	splitZeroUsdcCount: number;
	mergeUsdc: number;
	mergeZeroUsdcCount: number;
	convTxCount: number;
	convDistinctCondsMax: number;
	convReportedUsdc: number;
	convTheoreticalUsdc: number;
	redeemUsdc: number;
	openMtmUsd: number;
	recordedFeesUsd: number;
	subsidyUsd: number;
	cashflowExSubsidyPnl: number;
	cashflowNetRecordedFeesPnl: number;
	cashflowWithReportedConvPnl: number;
	rawPositionsTotalPnl: number;
	phantomGapUsd: number;
	makerCountPct: number | null;
	makerNotionalPct: number | null;
	tradesAll: number;
	tradesTakerOnly: number;
	tradesTruncated?: boolean;
}

/**
 * Reconstruct event-level ex-subsidy PnL from `/v2/activity` cashflows + OPEN mark-to-market.
 * Guards `usdc_size === 0` on SPLIT/MERGE (using `size`) and reports both reported vs theoretical
 * `(k-1)*q` CONVERSION collateral release grouped by `transaction_hash`.
 */
export function reconstructEventCashflow(args: {
	eventKey: string;
	eventTitle: string;
	category: StrictCategory;
	ethicsBlocked: boolean;
	isNegRisk: boolean;
	conditionsQueried: number;
	totalConditionsInEvent: number;
	activityRows: readonly ActivityRowV2[];
	activityTruncated: boolean;
	openPositions: readonly SlimPosition[];
	rawPositionsTotalPnl: number;
	tradesAll?: number;
	tradesTakerOnly?: number;
	allNotional?: number;
	takerNotional?: number;
	tradesTruncated?: boolean;
}): EventCashflowAudit {
	const counts: Record<string, number> = {};
	let tradeBuyUsdc = 0;
	let tradeSellUsdc = 0;
	let splitUsdc = 0;
	let splitZeroUsdcCount = 0;
	let mergeUsdc = 0;
	let mergeZeroUsdcCount = 0;
	let convReportedUsdc = 0;
	let redeemUsdc = 0;
	let subsidyUsd = 0;
	const convByTx = new Map<string, { conds: Set<string>; sizes: number[] }>();

	for (const r of args.activityRows) {
		const t = String(r.type ?? "UNKNOWN").toUpperCase();
		counts[t] = (counts[t] ?? 0) + 1;
		const sz = num(r.size);
		const usdcRaw = num(r.usdc_size);
		const px = num(r.price);
		if (t === "TRADE") {
			const side = String(r.side ?? "").toUpperCase();
			const amt = usdcRaw > 0 ? usdcRaw : sz * px;
			if (side === "BUY") tradeBuyUsdc += amt;
			else if (side === "SELL") tradeSellUsdc += amt;
		} else if (t === "SPLIT") {
			if (usdcRaw <= 0) splitZeroUsdcCount += 1;
			splitUsdc += sz > 0 ? sz : usdcRaw;
		} else if (t === "MERGE") {
			if (usdcRaw <= 0) mergeZeroUsdcCount += 1;
			mergeUsdc += sz > 0 ? sz : usdcRaw;
		} else if (t === "CONVERSION") {
			convReportedUsdc += usdcRaw;
			const tx =
				String(r.transaction_hash ?? "").trim() || `nohash:${convByTx.size}`;
			const g = convByTx.get(tx) ?? { conds: new Set<string>(), sizes: [] };
			if (r.condition_id) g.conds.add(r.condition_id);
			if (sz > 0) g.sizes.push(sz);
			convByTx.set(tx, g);
		} else if (t === "REDEEM") {
			redeemUsdc += usdcRaw > 0 ? usdcRaw : sz;
		} else if (
			t === "REWARD" ||
			t === "MAKER_REBATE" ||
			t === "TAKER_REBATE" ||
			t === "YIELD" ||
			t === "REFERRAL"
		) {
			subsidyUsd += usdcRaw;
		}
	}

	let convTheoreticalUsdc = 0;
	let convDistinctCondsMax = 0;
	for (const g of convByTx.values()) {
		const k = g.conds.size;
		if (k > convDistinctCondsMax) convDistinctCondsMax = k;
		if (k >= 2 && g.sizes.length > 0) {
			const sortedSz = [...g.sizes].sort((a, b) => a - b);
			const q = sortedSz[Math.floor(sortedSz.length / 2)] ?? 0;
			convTheoreticalUsdc += (k - 1) * q;
		}
	}

	let openMtmUsd = 0;
	let recordedFeesUsd = 0;
	for (const p of args.openPositions) {
		recordedFeesUsd += p.fees;
		if (p.status !== "OPEN" && p.status !== "REDEEMABLE") continue;
		const val = p.curSz >= 0 && p.curPx > 0 ? p.curSz * p.curPx : p.curVal;
		openMtmUsd += val;
	}

	const baseCash =
		tradeSellUsdc -
		tradeBuyUsdc -
		splitUsdc +
		mergeUsdc +
		redeemUsdc +
		openMtmUsd;
	const cashflowWithReportedConvPnl = baseCash + convReportedUsdc;
	const convUsed =
		convReportedUsdc > 0 ? convReportedUsdc : convTheoreticalUsdc;
	const cashflowExSubsidyPnl = baseCash + convUsed;
	const cashflowNetRecordedFeesPnl = cashflowExSubsidyPnl - recordedFeesUsd;
	const phantomGapUsd = args.rawPositionsTotalPnl - cashflowExSubsidyPnl;

	const tradesAll = args.tradesAll ?? 0;
	const tradesTakerOnly = args.tradesTakerOnly ?? 0;
	const allNot = args.allNotional ?? 0;
	const tkrNot = args.takerNotional ?? 0;

	return {
		eventKey: args.eventKey,
		eventTitle: args.eventTitle.slice(0, 90),
		category: args.category,
		ethicsBlocked: args.ethicsBlocked,
		isNegRisk: args.isNegRisk,
		conditionsQueried: args.conditionsQueried,
		totalConditionsInEvent: args.totalConditionsInEvent,
		activityTruncated: args.activityTruncated,
		activityCounts: counts,
		tradeBuyUsdc: r2(tradeBuyUsdc),
		tradeSellUsdc: r2(tradeSellUsdc),
		splitUsdc: r2(splitUsdc),
		splitZeroUsdcCount,
		mergeUsdc: r2(mergeUsdc),
		mergeZeroUsdcCount,
		convTxCount: convByTx.size,
		convDistinctCondsMax,
		convReportedUsdc: r2(convReportedUsdc),
		convTheoreticalUsdc: r2(convTheoreticalUsdc),
		redeemUsdc: r2(redeemUsdc),
		openMtmUsd: r2(openMtmUsd),
		recordedFeesUsd: r2(recordedFeesUsd),
		subsidyUsd: r2(subsidyUsd),
		cashflowExSubsidyPnl: r2(cashflowExSubsidyPnl),
		cashflowNetRecordedFeesPnl: r2(cashflowNetRecordedFeesPnl),
		cashflowWithReportedConvPnl: r2(cashflowWithReportedConvPnl),
		rawPositionsTotalPnl: r2(args.rawPositionsTotalPnl),
		phantomGapUsd: r2(phantomGapUsd),
		makerCountPct:
			tradesAll > 0
				? r2(Math.max(0, (1 - tradesTakerOnly / tradesAll) * 100))
				: null,
		makerNotionalPct:
			allNot > 0 ? r2(Math.max(0, (1 - tkrNot / allNot) * 100)) : null,
		tradesAll,
		tradesTakerOnly,
		tradesTruncated: Boolean(args.tradesTruncated),
	};
}

export interface Trap12Anatomy {
	totalConditions: number;
	pairedMintConditions: number;
	pairedMintRawPnlUsd: number;
	lowBasisSingleConditions: number;
	lowBasisSingleRawPnlUsd: number;
	suspectedPhantomConditions: number;
	suspectedPhantomRawPnlUsd: number;
	cleanConditions: number;
	cleanConditionsRawPnlUsd: number;
	topAnomalySamples: Array<{
		cid: string;
		title: string;
		reason: "paired_sum_avg_lt_0.90" | "low_basis_single_leg";
		avgSum: number;
		rawPnlUsd: number;
	}>;
	categoryBreakdown: Record<
		string,
		{
			events: number;
			tokens: number;
			rawPnlUsd: number;
			openCostUsd: number;
		}
	>;
	ethicsBlockedEvents: number;
	ethicsBlockedRawPnlUsd: number;
	politicsMacroRawPnlUsd: number;
	blockedAbsEventPnlUsd: number;
	totalAbsEventPnlUsd: number;
}

/** Detect Trap #12 paired-mint (`avgYes+avgNo<0.90`) and low-basis single-leg artifacts with strict category classification. */
export function analyzeTrap12Signatures(
	positions: readonly SlimPosition[],
): Trap12Anatomy {
	const byCid = new Map<string, SlimPosition[]>();
	const byEv = new Map<
		string,
		{
			cat: StrictCategory;
			ethics: boolean;
			tokens: number;
			pnl: number;
			openCost: number;
		}
	>();
	for (const p of positions) {
		const arr = byCid.get(p.cid) ?? [];
		arr.push(p);
		byCid.set(p.cid, arr);
		const cls = classifyMarketStrict(`${p.evTitle} ${p.title} ${p.slug}`);
		const g = byEv.get(p.eid) ?? {
			cat: cls.category,
			ethics: cls.ethicsBlocked,
			tokens: 0,
			pnl: 0,
			openCost: 0,
		};
		g.tokens += 1;
		g.pnl += p.tp;
		if (p.status === "OPEN") g.openCost += p.totCost;
		if (cls.ethicsBlocked) g.ethics = true;
		byEv.set(p.eid, g);
	}

	let pairedMintConditions = 0;
	let pairedMintRawPnlUsd = 0;
	let lowBasisSingleConditions = 0;
	let lowBasisSingleRawPnlUsd = 0;
	let cleanConditions = 0;
	let cleanConditionsRawPnlUsd = 0;
	const anomalies: Trap12Anatomy["topAnomalySamples"] = [];

	for (const [cid, rows] of byCid) {
		const rawPnl = rows.reduce((s, r) => s + r.tp, 0);
		const priced = rows.filter((r) => r.avgPx > 0);
		let isPairedMint = false;
		let avgSum = 0;
		if (priced.length >= 2) {
			const p0 = priced[0];
			const p1 = priced[1];
			if (p0 && p1) {
				avgSum = p0.avgPx + p1.avgPx;
				if (avgSum < 0.9) isPairedMint = true;
			}
		}
		if (isPairedMint) {
			pairedMintConditions += 1;
			pairedMintRawPnlUsd += rawPnl;
			anomalies.push({
				cid,
				title: (rows[0]?.title ?? "").slice(0, 80),
				reason: "paired_sum_avg_lt_0.90",
				avgSum: r4(avgSum),
				rawPnlUsd: r2(rawPnl),
			});
			continue;
		}
		const hasLowBasisSingle = rows.some(
			(r) => r.avgPx > 0 && r.avgPx < 0.05 && r.rp > 0.5 * r.sh && r.sh > 10,
		);
		if (hasLowBasisSingle) {
			lowBasisSingleConditions += 1;
			lowBasisSingleRawPnlUsd += rawPnl;
			const lead = rows.find(
				(r) => r.avgPx > 0 && r.avgPx < 0.05 && r.rp > 0.5 * r.sh,
			);
			anomalies.push({
				cid,
				title: (lead?.title ?? "").slice(0, 80),
				reason: "low_basis_single_leg",
				avgSum: r4(lead?.avgPx ?? 0),
				rawPnlUsd: r2(rawPnl),
			});
		} else {
			cleanConditions += 1;
			cleanConditionsRawPnlUsd += rawPnl;
		}
	}
	anomalies.sort((a, b) => Math.abs(b.rawPnlUsd) - Math.abs(a.rawPnlUsd));

	const catAgg: Trap12Anatomy["categoryBreakdown"] = {};
	let ethicsBlockedEvents = 0;
	let ethicsBlockedRawPnlUsd = 0;
	let politicsMacroRawPnlUsd = 0;
	let blockedAbsEventPnlUsd = 0;
	let totalAbsEventPnlUsd = 0;
	const EXCLUDED_CATS = new Set<StrictCategory>([
		"geopolitics_conflict",
		"politics",
		"macro_econ",
		"sports",
		"tweets_mentions",
		"crypto_speed_5m15m",
	]);
	for (const g of byEv.values()) {
		const entry = catAgg[g.cat] ?? {
			events: 0,
			tokens: 0,
			rawPnlUsd: 0,
			openCostUsd: 0,
		};
		entry.events += 1;
		entry.tokens += g.tokens;
		entry.rawPnlUsd = r2(entry.rawPnlUsd + g.pnl);
		entry.openCostUsd = r2(entry.openCostUsd + g.openCost);
		catAgg[g.cat] = entry;
		totalAbsEventPnlUsd += Math.abs(g.pnl);
		if (g.ethics) {
			ethicsBlockedEvents += 1;
			ethicsBlockedRawPnlUsd += g.pnl;
		}
		if (g.cat === "politics" || g.cat === "macro_econ") {
			politicsMacroRawPnlUsd += g.pnl;
		}
		// Count each blocked/excluded event exactly once (no double-counting ethics + politics/macro).
		if (g.ethics || EXCLUDED_CATS.has(g.cat)) {
			blockedAbsEventPnlUsd += Math.abs(g.pnl);
		}
	}

	return {
		totalConditions: byCid.size,
		pairedMintConditions,
		pairedMintRawPnlUsd: r2(pairedMintRawPnlUsd),
		lowBasisSingleConditions,
		lowBasisSingleRawPnlUsd: r2(lowBasisSingleRawPnlUsd),
		suspectedPhantomConditions: pairedMintConditions + lowBasisSingleConditions,
		suspectedPhantomRawPnlUsd: r2(
			pairedMintRawPnlUsd + lowBasisSingleRawPnlUsd,
		),
		cleanConditions,
		cleanConditionsRawPnlUsd: r2(cleanConditionsRawPnlUsd),
		topAnomalySamples: anomalies.slice(0, 12),
		categoryBreakdown: catAgg,
		ethicsBlockedEvents,
		ethicsBlockedRawPnlUsd: r2(ethicsBlockedRawPnlUsd),
		politicsMacroRawPnlUsd: r2(politicsMacroRawPnlUsd),
		blockedAbsEventPnlUsd: r2(blockedAbsEventPnlUsd),
		totalAbsEventPnlUsd: r2(totalAbsEventPnlUsd),
	};
}

/** Match global `/v2/trades` `taker_only=false` vs `true` using a multiset key without dropping recent pure-maker fills. */
export function computeGlobalMakerStats(
	allRows: readonly TradeRowV2[],
	takerRows: readonly TradeRowV2[],
	allTruncated: boolean,
	takerTruncated: boolean,
): { makerCountPct: number | null; makerNotionalPct: number | null } {
	if (allRows.length === 0) {
		return { makerCountPct: null, makerNotionalPct: null };
	}
	if (!allTruncated && !takerTruncated) {
		const allNot = allRows.reduce((s, r) => s + num(r.size) * num(r.price), 0);
		const tkrNot = takerRows.reduce(
			(s, r) => s + num(r.size) * num(r.price),
			0,
		);
		return {
			makerCountPct: r2(
				Math.max(0, (1 - takerRows.length / allRows.length) * 100),
			),
			makerNotionalPct:
				allNot > 0 ? r2(Math.max(0, (1 - tkrNot / allNot) * 100)) : null,
		};
	}
	if (takerRows.length === 0) {
		return { makerCountPct: null, makerNotionalPct: null };
	}
	const keyOf = (r: TradeRowV2) =>
		`${String(r.transaction_hash ?? "").toLowerCase()}:${r.token_id ?? ""}:${String(r.side ?? "").toUpperCase()}:${num(r.size).toFixed(4)}:${num(r.price).toFixed(4)}`;
	const minTkrTs = Math.min(...takerRows.map((r) => num(r.timestamp)));
	const tkrCounts = new Map<string, number>();
	for (const r of takerRows) {
		const k = keyOf(r);
		tkrCounts.set(k, (tkrCounts.get(k) ?? 0) + 1);
	}
	let compCnt = 0;
	let mkrCnt = 0;
	let compNot = 0;
	let mkrNot = 0;
	for (const r of allRows) {
		// Only exclude rows older than truncated taker page; DESC from now always covers latest taker fills.
		if (takerTruncated && num(r.timestamp) < minTkrTs) continue;
		compCnt += 1;
		const not = num(r.size) * num(r.price);
		compNot += not;
		const k = keyOf(r);
		const rem = tkrCounts.get(k) ?? 0;
		if (rem > 0) {
			tkrCounts.set(k, rem - 1);
		} else {
			mkrCnt += 1;
			mkrNot += not;
		}
	}
	if (compCnt < 20) return { makerCountPct: null, makerNotionalPct: null };
	return {
		makerCountPct: r2((mkrCnt / compCnt) * 100),
		makerNotionalPct: compNot > 0 ? r2((mkrNot / compNot) * 100) : null,
	};
}

const STATUS_PRIORITY: Record<string, number> = {
	REDEEMABLE: 3,
	OPEN: 2,
	CLOSED: 1,
};

function toSlimPosition(r: Record<string, unknown>): SlimPosition | null {
	const tid = String(r.token_id ?? "");
	const cid = String(r.condition_id ?? "");
	if (!tid || !cid) return null;
	const rawSt = String(r.status ?? "").toUpperCase();
	const status: SlimPosition["status"] =
		rawSt === "REDEEMABLE" || r.redeemable === true
			? "REDEEMABLE"
			: rawSt === "OPEN"
				? "OPEN"
				: "CLOSED";
	const curSz = num(r.current_size);
	const curPx = num(r.current_price);
	const curVal =
		r.current_value !== null && r.current_value !== undefined
			? num(r.current_value)
			: curSz * curPx;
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
		slug: String(r.event_slug ?? r.slug ?? ""),
		title: String(r.title ?? ""),
		evTitle: String(r.event_title ?? r.title ?? ""),
		status,
		nr: Boolean(r.negative_risk),
		outcomeIdx: num(r.outcome_index),
		avgPx: num(r.avg_price),
		sh: Math.max(0, num(r.total_size ?? r.current_size)),
		curSz,
		curPx,
		curVal,
		totCost: num(r.total_cost_usdc ?? r.entry_cost_usdc),
		rp,
		up,
		tp,
		fees: num(r.entry_fees_usdc),
	};
}

async function fetchPositionsWalk(
	wallet: string,
	status: "OPEN" | "REDEEMABLE" | "CLOSED",
	sortBy: "REALIZED_PNL" | "TIMESTAMP",
	sortDir: "DESC" | "ASC",
	maxPages: number,
	cacheDir: string,
): Promise<{
	rows: SlimPosition[];
	pages: number;
	truncated: boolean;
	lastRp: number;
}> {
	const rows: SlimPosition[] = [];
	let cursor: string | null = null;
	let pages = 0;
	let truncated = false;
	const seen = new Set<string>();
	let lastRp =
		sortDir === "DESC" ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
	while (pages < maxPages) {
		const params = new URLSearchParams({
			user: wallet,
			status,
			limit: "1000",
		});
		if (status === "CLOSED") {
			params.set("sort_by", sortBy);
			params.set("sort_direction", sortDir);
		}
		if (cursor) params.set("cursor", cursor);
		const url = `https://data-api.polymarket.com/v2/positions?${params.toString()}`;
		const res = await cachedFetchJson<PaginatedV2<Record<string, unknown>>>(
			url,
			{
				namespace: `pos_${wallet.slice(0, 10)}_${status}_${sortDir}`,
				ttlMs: 3_600_000,
				maxRetries: 4,
				cacheDir,
			},
		);
		const batch = Array.isArray(res?.data) ? res.data : [];
		for (const raw of batch) {
			const s = toSlimPosition(raw);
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
	return { rows, pages, truncated, lastRp };
}

async function fetchFullBook(
	wallet: string,
	maxClosedPages: number,
	cacheDir: string,
) {
	const open = await fetchPositionsWalk(
		wallet,
		"OPEN",
		"TIMESTAMP",
		"DESC",
		Math.min(100, Math.max(15, Math.floor(maxClosedPages / 2))),
		cacheDir,
	);
	const closedDesc = await fetchPositionsWalk(
		wallet,
		"CLOSED",
		"REALIZED_PNL",
		"DESC",
		maxClosedPages,
		cacheDir,
	);
	let closedAscRows: SlimPosition[] = [];
	let closedAscPages = 0;
	let closedOverlapped = !closedDesc.truncated;
	let closedTruncated = closedDesc.truncated;
	if (closedDesc.truncated) {
		const descKeys = new Set(closedDesc.rows.map((r) => r.tid));
		const asc = await fetchPositionsWalk(
			wallet,
			"CLOSED",
			"REALIZED_PNL",
			"ASC",
			maxClosedPages,
			cacheDir,
		);
		closedAscRows = asc.rows;
		closedAscPages = asc.pages;
		const keyOverlap = asc.rows.some((r) => descKeys.has(r.tid));
		const rpOverlap = closedDesc.lastRp <= asc.lastRp;
		closedOverlapped = keyOverlap || rpOverlap;
		closedTruncated =
			!closedOverlapped && (closedDesc.truncated || asc.truncated);
	}
	const redInOpen = open.rows.filter((r) => r.status === "REDEEMABLE").length;
	const redeemable =
		!open.truncated && redInOpen > 0
			? {
					rows: [] as SlimPosition[],
					pages: 0,
					truncated: false,
					skipped: true,
				}
			: {
					...(await fetchPositionsWalk(
						wallet,
						"REDEEMABLE",
						"TIMESTAMP",
						"DESC",
						40,
						cacheDir,
					)),
					skipped: false,
				};

	const byTid = new Map<string, SlimPosition>();
	let dups = 0;
	for (const r of [
		...open.rows,
		...closedDesc.rows,
		...closedAscRows,
		...redeemable.rows,
	]) {
		const ex = byTid.get(r.tid);
		if (!ex) {
			byTid.set(r.tid, r);
			continue;
		}
		dups += 1;
		if ((STATUS_PRIORITY[r.status] ?? 0) > (STATUS_PRIORITY[ex.status] ?? 0)) {
			byTid.set(r.tid, r);
		}
	}
	const deduped = [...byTid.values()];
	let sumTotalPnl = 0;
	let openUnrealNetFees = 0;
	let openCostUsdc = 0;
	let negRiskCount = 0;
	for (const r of deduped) {
		sumTotalPnl += r.tp;
		if (r.nr) negRiskCount += 1;
		if (r.status === "OPEN") {
			openCostUsdc += r.totCost;
			openUnrealNetFees += r.curVal - r.totCost;
		}
	}
	return {
		deduped,
		dups,
		openPages: open.pages,
		openTruncated: open.truncated,
		closedDescPages: closedDesc.pages,
		closedAscPages,
		closedOverlapped,
		closedTruncated,
		redeemableTruncated: redeemable.truncated,
		sumTotalPnl: r2(sumTotalPnl),
		openUnrealNetFees: r2(openUnrealNetFees),
		openCostUsdc: r2(openCostUsdc),
		negRiskCount,
	};
}

async function fetchActivityForCond(
	wallet: string,
	cid: string,
	maxPages: number,
	cacheDir: string,
): Promise<{ rows: ActivityRowV2[]; truncated: boolean }> {
	const rows: ActivityRowV2[] = [];
	let cursor: string | null = null;
	let pages = 0;
	let truncated = false;
	while (pages < maxPages) {
		const params = new URLSearchParams({
			user: wallet,
			condition: cid,
			limit: "500",
		});
		if (cursor) params.set("cursor", cursor);
		const url = `https://data-api.polymarket.com/v2/activity?${params.toString()}`;
		const res = await cachedFetchJson<PaginatedV2<ActivityRowV2>>(url, {
			namespace: `act_${wallet.slice(0, 10)}`,
			ttlMs: 3_600_000,
			maxRetries: 3,
			cacheDir,
		});
		const batch = Array.isArray(res?.data) ? res.data : [];
		rows.push(...batch);
		pages += 1;
		cursor = extractCursor(res);
		if (!cursor || batch.length === 0) break;
		if (pages === maxPages) truncated = true;
	}
	return { rows, truncated };
}

async function fetchTradesForWallet(
	wallet: string,
	takerOnly: boolean,
	maxPages: number,
	cacheDir: string,
	cid?: string,
): Promise<{ rows: TradeRowV2[]; truncated: boolean }> {
	const rows: TradeRowV2[] = [];
	let cursor: string | null = null;
	let pages = 0;
	let truncated = false;
	while (pages < maxPages) {
		const params = new URLSearchParams({
			user: wallet,
			taker_only: String(takerOnly),
			limit: "500",
		});
		if (cid) params.set("condition", cid);
		if (cursor) params.set("cursor", cursor);
		const url = `https://data-api.polymarket.com/v2/trades?${params.toString()}`;
		const res = await cachedFetchJson<PaginatedV2<TradeRowV2>>(url, {
			namespace: `tr_${wallet.slice(0, 10)}_${takerOnly ? "t" : "a"}`,
			ttlMs: 3_600_000,
			maxRetries: 3,
			cacheDir,
		});
		const batch = Array.isArray(res?.data) ? res.data : [];
		rows.push(...batch);
		pages += 1;
		cursor = extractCursor(res);
		if (!cursor || batch.length === 0) break;
		if (pages === maxPages) truncated = true;
	}
	return { rows, truncated };
}

async function fetchActivityGlobal(
	wallet: string,
	maxPages: number,
	cacheDir: string,
	activityType?: string,
): Promise<{ rows: ActivityRowV2[]; truncated: boolean }> {
	const rows: ActivityRowV2[] = [];
	let cursor: string | null = null;
	let pages = 0;
	let truncated = false;
	while (pages < maxPages) {
		const params = new URLSearchParams({ user: wallet, limit: "500" });
		if (activityType) params.set("type", activityType);
		if (cursor) params.set("cursor", cursor);
		const url = `https://data-api.polymarket.com/v2/activity?${params.toString()}`;
		const res = await cachedFetchJson<PaginatedV2<ActivityRowV2>>(url, {
			namespace: `actg_${wallet.slice(0, 10)}${activityType ? `_${activityType}` : ""}`,
			ttlMs: 3_600_000,
			maxRetries: 3,
			cacheDir,
		});
		const batch = Array.isArray(res?.data) ? res.data : [];
		rows.push(...batch);
		pages += 1;
		cursor = extractCursor(res);
		if (!cursor || batch.length === 0) break;
		if (pages === maxPages) truncated = true;
	}
	return { rows, truncated };
}

async function probeGlobalActivityType(
	wallet: string,
	activityType: "CONVERSION" | "SPLIT",
	cacheDir: string,
) {
	try {
		const res = await fetchActivityGlobal(wallet, 4, cacheDir, activityType);
		let zeroUsdc = 0;
		let nonZeroUsdc = 0;
		let nullCondId = 0;
		let sumUsdc = 0;
		let sumSize = 0;
		for (const r of res.rows) {
			const u = num(r.usdc_size);
			if (u === 0) zeroUsdc += 1;
			else nonZeroUsdc += 1;
			if (!r.condition_id) nullCondId += 1;
			sumUsdc += u;
			sumSize += num(r.size);
		}
		return {
			count: res.rows.length,
			truncated: res.truncated,
			zeroUsdc,
			nonZeroUsdc,
			nullCondId,
			sumUsdc: r2(sumUsdc),
			sumSize: r2(sumSize),
		};
	} catch (err) {
		logNon404(`probe ${activityType}`, err);
		return {
			count: 0,
			truncated: false,
			zeroUsdc: 0,
			nonZeroUsdc: 0,
			nullCondId: 0,
			sumUsdc: 0,
			sumSize: 0,
		};
	}
}

function writeResultFile(data: unknown): void {
	const dest = process.env.POLY_RESEARCH_RESULT_FILE;
	if (!dest) return;
	const raw = JSON.stringify(data);
	if (Buffer.byteLength(raw, "utf8") <= 240_000) {
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, raw);
	}
}

async function runTrap12Residual(
	walletRaw: string,
	maxClosedPages: number,
	maxConds: number,
	outPath: string,
	cacheDir: string,
) {
	const wallet = walletRaw.toLowerCase();
	console.log(
		`[trap12-residual] wallet=${wallet} maxClosedPages=${maxClosedPages} maxConds=${maxConds}`,
	);
	const pnlRes = await cachedFetchJson<{ data?: { points?: UserPnlPoint[] } }>(
		`https://data-api.polymarket.com/v2/user-pnl?user=${wallet}&interval=all&fidelity=1d`,
		{ namespace: "user_pnl", ttlMs: 3_600_000, maxRetries: 4, cacheDir },
	);
	const curve = analyzeUserPnlCurve(pnlRes?.data?.points ?? []);
	const book = await fetchFullBook(wallet, maxClosedPages, cacheDir);
	const anatomy = analyzeTrap12Signatures(book.deduped);
	const driftUsd = r2(book.sumTotalPnl - curve.positionPnl);
	const driftPct =
		Math.abs(curve.positionPnl) > 1
			? r2((driftUsd / Math.abs(curve.positionPnl)) * 100)
			: 0;

	// Group positions by event to pick top 10 by |rawPnl| + 3 clean single-condition controls
	const evMap = new Map<
		string,
		{
			eid: string;
			evTitle: string;
			slug: string;
			isNr: boolean;
			cids: Set<string>;
			rawPnl: number;
			rows: SlimPosition[];
		}
	>();
	for (const r of book.deduped) {
		const g = evMap.get(r.eid) ?? {
			eid: r.eid,
			evTitle: r.evTitle,
			slug: r.slug,
			isNr: r.nr,
			cids: new Set<string>(),
			rawPnl: 0,
			rows: [],
		};
		g.cids.add(r.cid);
		g.rawPnl += r.tp;
		g.rows.push(r);
		evMap.set(r.eid, g);
	}
	const anomalyCids = new Set(anatomy.topAnomalySamples.map((a) => a.cid));
	const allEvs = [...evMap.values()].sort(
		(a, b) => Math.abs(b.rawPnl) - Math.abs(a.rawPnl),
	);
	const topEvs = allEvs.slice(0, 10);
	const controlEvs = allEvs
		.filter(
			(e) =>
				!topEvs.includes(e) &&
				e.cids.size === 1 &&
				![...e.cids].some((c) => anomalyCids.has(c)),
		)
		.slice(0, 3);
	const selected = [...topEvs, ...controlEvs];

	const eventCashflowAudits: EventCashflowAudit[] = [];
	let condsUsed = 0;
	for (const ev of selected) {
		if (condsUsed >= maxConds) break;
		const rem = maxConds - condsUsed;
		const cids = [...ev.cids].slice(0, Math.min(4, rem));
		if (cids.length === 0) continue;
		const actRows: ActivityRowV2[] = [];
		let actTrunc = false;
		let tradesAll = 0;
		let tradesTaker = 0;
		let allNot = 0;
		let tkrNot = 0;
		let tradesTrunc = false;
		for (const cid of cids) {
			condsUsed += 1;
			try {
				const a = await fetchActivityForCond(wallet, cid, 3, cacheDir);
				actRows.push(...a.rows);
				if (a.truncated) actTrunc = true;
				const ta = await fetchTradesForWallet(wallet, false, 2, cacheDir, cid);
				const tt = await fetchTradesForWallet(wallet, true, 2, cacheDir, cid);
				if (ta.truncated || tt.truncated) {
					tradesTrunc = true;
					continue;
				}
				tradesAll += ta.rows.length;
				tradesTaker += tt.rows.length;
				for (const t of ta.rows) allNot += num(t.size) * num(t.price);
				for (const t of tt.rows) tkrNot += num(t.size) * num(t.price);
			} catch (err) {
				logNon404(`trap12 cond ${cid}`, err);
			}
		}
		const cls = classifyMarketStrict(`${ev.evTitle} ${ev.slug}`);
		const queriedSet = new Set(cids);
		const queriedRows = ev.rows.filter((r) => queriedSet.has(r.cid));
		const rawSubsetPnl = queriedRows.reduce((s, r) => s + r.tp, 0);
		eventCashflowAudits.push(
			reconstructEventCashflow({
				eventKey: ev.eid,
				eventTitle: ev.evTitle,
				category: cls.category,
				ethicsBlocked: cls.ethicsBlocked,
				isNegRisk: ev.isNr,
				conditionsQueried: cids.length,
				totalConditionsInEvent: ev.cids.size,
				activityRows: actRows,
				activityTruncated: actTrunc,
				openPositions: queriedRows,
				rawPositionsTotalPnl: rawSubsetPnl,
				tradesAll,
				tradesTakerOnly: tradesTaker,
				allNotional: allNot,
				takerNotional: tkrNot,
				tradesTruncated: tradesTrunc,
			}),
		);
	}

	const [convProbe, splitProbe] = await Promise.all([
		probeGlobalActivityType(wallet, "CONVERSION", cacheDir),
		probeGlobalActivityType(wallet, "SPLIT", cacheDir),
	]);
	const convSamples = eventCashflowAudits.filter((e) => e.convTxCount > 0);
	const cleanControls = eventCashflowAudits.filter(
		(e) =>
			e.totalConditionsInEvent === 1 &&
			e.convTxCount === 0 &&
			e.splitUsdc === 0,
	);
	const controlMaxGap =
		cleanControls.length > 0
			? Math.max(...cleanControls.map((e) => Math.abs(e.phantomGapUsd)))
			: null;
	const incomplete =
		book.openTruncated || book.closedTruncated || book.redeemableTruncated;
	const trap12Confirmed = Math.abs(driftPct) > 5;
	const typeIIVerdict = incomplete
		? "INCOMPLETE_DATA"
		: trap12Confirmed
			? "INCOMPLETE_DATA_TRAP12_UNCLOSED"
			: "UNPROVEN_RESIDUAL";

	const report = {
		generatedAt: new Date().toISOString(),
		mode: "trap12-residual",
		wallet,
		curve,
		fullBookReconciliation: {
			dedupedTokens: book.deduped.length,
			dups: book.dups,
			openPages: book.openPages,
			openTruncated: book.openTruncated,
			closedDescPages: book.closedDescPages,
			closedAscPages: book.closedAscPages,
			closedOverlapped: book.closedOverlapped,
			closedTruncated: book.closedTruncated,
			redeemableTruncated: book.redeemableTruncated,
			sumTotalPnlRawPositions: book.sumTotalPnl,
			curvePositionPnl: curve.positionPnl,
			driftUsd,
			driftPct,
			trap12Confirmed,
			openCostUsdc: book.openCostUsdc,
			openUnrealNetFees: book.openUnrealNetFees,
			negRiskCount: book.negRiskCount,
		},
		trap12Anatomy: anatomy,
		conversionEncodingSummary: {
			eventsWithConversion: convSamples.length,
			anyReportedUsdcNonZero: convSamples.some((e) => e.convReportedUsdc > 0),
			totalReportedConvUsdc: r2(
				convSamples.reduce((s, e) => s + e.convReportedUsdc, 0),
			),
			totalTheoreticalConvUsdc: r2(
				convSamples.reduce((s, e) => s + e.convTheoreticalUsdc, 0),
			),
			cleanControlCount: cleanControls.length,
			cleanControlMaxAbsGapUsd:
				controlMaxGap !== null ? r2(controlMaxGap) : null,
			globalProbes: { CONVERSION: convProbe, SPLIT: splitProbe },
		},
		eventCashflowAudits,
		typeIIResidualClosureVerdict: {
			code: typeIIVerdict,
			reason: incomplete
				? "Position pagination truncated without full overlap."
				: trap12Confirmed
					? `Raw /v2/positions sum drifts ${driftPct}% ($${driftUsd}) vs /v2/user-pnl; curve identities zero=${curve.identities.allZeroWithinCent}. On-chain full-history SPLIT/CONVERSION replay required to close residual attribution per quant-proof-checklist.`
					: `Position ledger drift ${driftPct}% within 5% tolerance; curve identities zero=${curve.identities.allZeroWithinCent}.`,
		},
	};
	saveJson(outPath, report);
	writeResultFile(report);
	console.log(
		`[trap12-residual] DONE wallet=${wallet} dedup=${book.deduped.length} drift=${driftPct}% trap12=${trap12Confirmed} verdict=${typeIIVerdict}`,
	);
	return report;
}

async function deepAuditCandidate(
	wallet: string,
	cohort: string,
	eventsSeen: number,
	curve: CurveAnalysis,
	maxClosedPages: number,
	maxActPages: number,
	cacheDir: string,
) {
	const book = await fetchFullBook(wallet, maxClosedPages, cacheDir);
	const anatomy = analyzeTrap12Signatures(book.deduped);
	const driftUsd = r2(book.sumTotalPnl - curve.positionPnl);
	const driftPct =
		Math.abs(curve.positionPnl) > 1
			? r2((driftUsd / Math.abs(curve.positionPnl)) * 100)
			: 0;
	const act = await fetchActivityGlobal(wallet, maxActPages, cacheDir);
	const actCounts: Record<string, number> = {};
	for (const r of act.rows) {
		const t = String(r.type ?? "UNKNOWN").toUpperCase();
		actCounts[t] = (actCounts[t] ?? 0) + 1;
	}
	const trAll = await fetchTradesForWallet(wallet, false, 4, cacheDir);
	const trTkr = await fetchTradesForWallet(wallet, true, 4, cacheDir);
	const { makerCountPct, makerNotionalPct } = computeGlobalMakerStats(
		trAll.rows,
		trTkr.rows,
		trAll.truncated,
		trTkr.truncated,
	);

	// Exact per-condition execution mode (bypasses global 2,000-row cap) + global CONVERSION/SPLIT probes.
	const topByPnlCids = [
		...new Set(
			[...book.deduped]
				.sort((a, b) => Math.abs(b.tp) - Math.abs(a.tp))
				.map((r) => r.cid),
		),
	].slice(0, 5);
	let pcAll = 0;
	let pcTkr = 0;
	let pcAllNot = 0;
	let pcTkrNot = 0;
	let pcAllSh = 0;
	let pcTkrSh = 0;
	let pcBuyAll = 0;
	let pcSellAll = 0;
	let pcCondsAgg = 0;
	for (const cid of topByPnlCids) {
		try {
			const ca = await fetchTradesForWallet(wallet, false, 3, cacheDir, cid);
			const ct = await fetchTradesForWallet(wallet, true, 3, cacheDir, cid);
			if (ca.truncated || ct.truncated) continue;
			pcCondsAgg += 1;
			pcAll += ca.rows.length;
			pcTkr += ct.rows.length;
			for (const r of ca.rows) {
				const sh = num(r.size);
				pcAllSh += sh;
				pcAllNot += sh * num(r.price);
				const sd = String(r.side ?? "").toUpperCase();
				if (sd === "BUY") pcBuyAll += 1;
				else if (sd === "SELL") pcSellAll += 1;
			}
			for (const r of ct.rows) {
				const sh = num(r.size);
				pcTkrSh += sh;
				pcTkrNot += sh * num(r.price);
			}
		} catch {
			// Skip unreadable condition.
		}
	}
	const [convProbe, splitProbe] = await Promise.all([
		probeGlobalActivityType(wallet, "CONVERSION", cacheDir),
		probeGlobalActivityType(wallet, "SPLIT", cacheDir),
	]);
	const perCondExec = {
		conditionsSampled: pcCondsAgg,
		tradesAll: pcAll,
		tradesTakerOnly: pcTkr,
		buyCount: pcBuyAll,
		sellCount: pcSellAll,
		makerCountPct:
			pcAll > 0 ? r2(Math.max(0, (1 - pcTkr / pcAll) * 100)) : null,
		makerSharePct:
			pcAllSh > 0 ? r2(Math.max(0, (1 - pcTkrSh / pcAllSh) * 100)) : null,
		makerNotionalPct:
			pcAllNot > 0 ? r2(Math.max(0, (1 - pcTkrNot / pcAllNot) * 100)) : null,
	};

	// Probe live CLOB fd on up to 3 most-active clean conditions
	const topConds = book.deduped
		.filter((r) => r.status === "OPEN" || r.status === "REDEEMABLE")
		.slice(0, 3);
	const fdSamples: Array<{ cid: string; fd: FeeDescriptor | null }> = [];
	for (const r of topConds) {
		const info = await getClobMarket(r.cid, 86_400_000, cacheDir);
		fdSamples.push({ cid: r.cid, fd: info?.fd ?? null });
	}

	const blockedSharePct =
		anatomy.totalAbsEventPnlUsd > 0
			? r2((anatomy.blockedAbsEventPnlUsd / anatomy.totalAbsEventPnlUsd) * 100)
			: 0;
	const cleanTargetSharePct = r2(Math.max(0, 100 - blockedSharePct));

	const ethicsClean = anatomy.ethicsBlockedEvents === 0 && blockedSharePct < 25;
	const rebateIndep = curve.subsidySharePct < 30 && curve.rewardSharePct < 20;
	const trap12Suspected = Math.abs(driftPct) > 5;
	const primitiveDelta: string[] = [];
	if ((actCounts.MERGE ?? 0) > 0) primitiveDelta.push("MERGE(off)");
	if ((actCounts.CONVERSION ?? 0) > 0 || convProbe.count > 0)
		primitiveDelta.push("CONVERSION(unbuilt)");
	if (splitProbe.count > 0) primitiveDelta.push("SPLIT(unbuilt)");
	const overallVerdict =
		ethicsClean &&
		rebateIndep &&
		cleanTargetSharePct >= 50 &&
		!book.openTruncated &&
		!book.closedTruncated &&
		!book.redeemableTruncated
			? "CANDIDATE_UNPROVEN"
			: "FILTERED_OUT";

	const topEvents = [...book.deduped]
		.sort((a, b) => Math.abs(b.tp) - Math.abs(a.tp))
		.slice(0, 5)
		.map((r) => ({
			title: r.evTitle.slice(0, 70),
			cat: classifyMarketStrict(`${r.evTitle} ${r.title}`).category,
			nr: r.nr,
			rawPnlUsd: r2(r.tp),
		}));

	return {
		wallet,
		cohort,
		eventsSeenInHarvest: eventsSeen,
		curve,
		reconciliation: {
			dedupedTokens: book.deduped.length,
			openTruncated: book.openTruncated,
			closedTruncated: book.closedTruncated,
			closedOverlapped: book.closedOverlapped,
			sumTotalPnl: book.sumTotalPnl,
			curvePositionPnl: curve.positionPnl,
			driftUsd,
			driftPct,
			trap12Suspected,
			negRiskPct:
				book.deduped.length > 0
					? r2((book.negRiskCount / book.deduped.length) * 100)
					: 0,
			openCostUsdc: book.openCostUsdc,
		},
		activity: {
			rows: act.rows.length,
			truncated: act.truncated,
			counts: actCounts,
		},
		execution: {
			tradesAll: trAll.rows.length,
			tradesTakerOnly: trTkr.rows.length,
			globalTruncated: trAll.truncated || trTkr.truncated,
			makerCountPct,
			makerNotionalPct,
			perCondExec,
			globalProbes: { CONVERSION: convProbe, SPLIT: splitProbe },
			fdSamples,
		},
		categories: anatomy.categoryBreakdown,
		ethicsBlockedEvents: anatomy.ethicsBlockedEvents,
		blockedSharePct,
		cleanTargetSharePct,
		topEvents,
		fiveGate: {
			rebateIndep,
			latencyFit:
				(anatomy.categoryBreakdown.crypto_speed_5m15m?.tokens ?? 0) < 20,
			scaleFit: curve.maxDdPctOfFinal <= 35,
			primitiveDelta,
			ethicsClean,
			overallVerdict,
		},
	};
}

async function fetchCohortEvents(cacheDir: string): Promise<{
	weather: GammaEventLike[];
	crypto_barrier: GammaEventLike[];
	negrisk_clean: GammaEventLike[];
}> {
	const urls = [
		"https://gamma-api.polymarket.com/events?closed=true&end_date_min=2026-10-01T00:00:00Z&order=volume&ascending=false&limit=100",
		"https://gamma-api.polymarket.com/events?closed=true&end_date_min=2026-10-01T00:00:00Z&order=volume&ascending=false&limit=100&offset=100",
		"https://gamma-api.polymarket.com/events?active=true&closed=false&order=volume&ascending=false&limit=100",
		"https://gamma-api.polymarket.com/events?active=true&closed=false&order=volume&ascending=false&limit=100&offset=100",
		"https://gamma-api.polymarket.com/events?tag_slug=hit-price&closed=true&end_date_min=2026-10-01T00:00:00Z&order=volume&ascending=false&limit=60",
		"https://gamma-api.polymarket.com/events?tag_slug=hit-price&active=true&closed=false&order=volume&ascending=false&limit=40",
		"https://gamma-api.polymarket.com/events?tag_slug=weather&closed=true&end_date_min=2026-10-01T00:00:00Z&order=volume&ascending=false&limit=60",
		"https://gamma-api.polymarket.com/events?tag_slug=weather&active=true&closed=false&order=volume&ascending=false&limit=40",
	];
	const seen = new Set<string>();
	const weather: GammaEventLike[] = [];
	const crypto_barrier: GammaEventLike[] = [];
	const negrisk_clean: GammaEventLike[] = [];
	for (const url of urls) {
		try {
			const batch = await cachedFetchJson<GammaEventLike[]>(url, {
				namespace: "gamma_q4",
				ttlMs: 1_800_000,
				maxRetries: 3,
				cacheDir,
			});
			for (const ev of Array.isArray(batch) ? batch : []) {
				const id = String(ev.id ?? ev.slug ?? "");
				if (!id || seen.has(id)) continue;
				seen.add(id);
				const cls = classifyMarketStrict(
					`${ev.title ?? ""} ${ev.slug ?? ""} ${ev.description ?? ""}`,
				);
				if (cls.ethicsBlocked || cls.scopeExcluded || cls.speedExcluded)
					continue;
				const mkts = ev.markets ?? [];
				if (mkts.length === 0) continue;
				if (cls.category === "weather") weather.push(ev);
				else if (cls.category === "crypto_barrier") crypto_barrier.push(ev);
				else if (ev.negRisk === true && mkts.length >= 3)
					negrisk_clean.push(ev);
			}
		} catch (err) {
			logNon404(`gamma cohort ${url}`, err);
		}
	}
	return { weather, crypto_barrier, negrisk_clean };
}

async function runDiscover(
	maxEvPerVert: number,
	maxScreenPerVert: number,
	maxDeepAudit: number,
	outPath: string,
	cacheDir: string,
) {
	const cohorts = await fetchCohortEvents(cacheDir);
	const cohortEntries: Array<
		["weather" | "crypto_barrier" | "negrisk_clean", GammaEventLike[]]
	> = [
		["weather", cohorts.weather.slice(0, maxEvPerVert)],
		["crypto_barrier", cohorts.crypto_barrier.slice(0, maxEvPerVert)],
		["negrisk_clean", cohorts.negrisk_clean.slice(0, maxEvPerVert)],
	];

	const funnel = {
		cohortEvents: {
			weather: cohortEntries[0]?.[1].length ?? 0,
			crypto_barrier: cohortEntries[1]?.[1].length ?? 0,
			negrisk_clean: cohortEntries[2]?.[1].length ?? 0,
		},
		harvestedUnique: 0,
		excludedKnown: 0,
		screened: 0,
		failCounts: {} as Record<string, number>,
		passedCurve: 0,
	};

	const survivorsByCohort = new Map<
		string,
		Array<{
			wallet: string;
			cohort: string;
			eventsSeen: number;
			curve: CurveAnalysis;
		}>
	>();

	for (const [cohort, evs] of cohortEntries) {
		const walletEvents = new Map<string, Set<string>>();
		for (const ev of evs) {
			const cids = (ev.markets ?? [])
				.map((m) => m.conditionId)
				.filter((c): c is string => Boolean(c))
				.slice(0, cohort === "weather" ? 2 : 2);
			for (const cid of cids) {
				try {
					const res = await cachedFetchJson<PaginatedV2<TradeRowV2>>(
						`https://data-api.polymarket.com/v2/trades?condition=${cid}&taker_only=false&limit=500`,
						{
							namespace: "harvest_tr",
							ttlMs: 1_800_000,
							maxRetries: 2,
							cacheDir,
						},
					);
					for (const t of res?.data ?? []) {
						const w = String(t.proxy_wallet ?? "").toLowerCase();
						if (!/^0x[a-f0-9]{40}$/.test(w)) continue;
						const set = walletEvents.get(w) ?? new Set<string>();
						set.add(String(ev.id ?? ev.slug ?? cid));
						walletEvents.set(w, set);
					}
				} catch (err) {
					logNon404(`harvest ${cid}`, err);
				}
			}
		}
		funnel.harvestedUnique += walletEvents.size;
		const filtered = [...walletEvents.entries()]
			.filter(([w]) => {
				if (isKnownWallet(w)) {
					funnel.excludedKnown += 1;
					return false;
				}
				return true;
			})
			.sort((a, b) => b[1].size - a[1].size)
			.slice(0, maxScreenPerVert);

		const survivors: Array<{
			wallet: string;
			cohort: string;
			eventsSeen: number;
			curve: CurveAnalysis;
		}> = [];
		for (const [w, evSet] of filtered) {
			if (evSet.size < 1) continue;
			try {
				const pnl = await cachedFetchJson<{
					data?: { points?: UserPnlPoint[] };
				}>(
					`https://data-api.polymarket.com/v2/user-pnl?user=${w}&interval=all&fidelity=1d`,
					{
						namespace: "screen_pnl",
						ttlMs: 3_600_000,
						maxRetries: 2,
						cacheDir,
					},
				);
				const pts = pnl?.data?.points ?? [];
				if (pts.length < 30) {
					funnel.failCounts.short_history =
						(funnel.failCounts.short_history ?? 0) + 1;
					continue;
				}
				const curve = analyzeUserPnlCurve(pts);
				funnel.screened += 1;
				const screen = screenCurveCandidate(curve);
				if (screen.passed) {
					funnel.passedCurve += 1;
					survivors.push({ wallet: w, cohort, eventsSeen: evSet.size, curve });
				} else {
					for (const r of screen.failReasons) {
						funnel.failCounts[r] = (funnel.failCounts[r] ?? 0) + 1;
					}
				}
			} catch {
				funnel.failCounts.pnl_error = (funnel.failCounts.pnl_error ?? 0) + 1;
			}
		}
		survivors.sort(
			(a, b) =>
				b.eventsSeen - a.eventsSeen ||
				b.curve.h2SharpeAnn - a.curve.h2SharpeAnn ||
				b.curve.positionPnl - a.curve.positionPnl,
		);
		survivorsByCohort.set(cohort, survivors);
	}

	// Pick balanced top candidates across the 3 cohorts for deep full-book audit
	const picks: Array<{
		wallet: string;
		cohort: string;
		eventsSeen: number;
		curve: CurveAnalysis;
	}> = [];
	const pickedSet = new Set<string>();
	for (let rank = 0; rank < maxDeepAudit; rank++) {
		for (const cohort of ["weather", "crypto_barrier", "negrisk_clean"]) {
			if (picks.length >= maxDeepAudit) break;
			const cand = (survivorsByCohort.get(cohort) ?? [])[rank];
			if (cand && !pickedSet.has(cand.wallet)) {
				pickedSet.add(cand.wallet);
				picks.push(cand);
			}
		}
	}

	const deepAudits = [];
	for (const p of picks) {
		try {
			const audit = await deepAuditCandidate(
				p.wallet,
				p.cohort,
				p.eventsSeen,
				p.curve,
				60,
				10,
				cacheDir,
			);
			deepAudits.push(audit);
		} catch (err) {
			logNon404(`deepAudit ${p.wallet}`, err);
		}
	}

	const report = {
		generatedAt: new Date().toISOString(),
		mode: "discover",
		funnel,
		survivorsSummary: Object.fromEntries(
			[...survivorsByCohort.entries()].map(([k, list]) => [
				k,
				list.slice(0, 8).map((s) => ({
					wallet: s.wallet,
					eventsSeen: s.eventsSeen,
					posPnl: s.curve.positionPnl,
					h1: s.curve.h1Pnl,
					h2: s.curve.h2Pnl,
					h2Sh: s.curve.h2SharpeAnn,
					r2: s.curve.rSquared,
					ddPct: s.curve.maxDdPctOfFinal,
					subPct: s.curve.subsidySharePct,
					rewPct: s.curve.rewardSharePct,
					mo: s.curve.activeMonths,
				})),
			]),
		),
		deepAudits,
	};
	saveJson(outPath, report);
	writeResultFile(report);
	console.log(
		`[discover] DONE screened=${funnel.screened} passed=${funnel.passedCurve} deepAudited=${deepAudits.length}`,
	);
	return report;
}

async function main() {
	const args = process.argv.slice(2);
	const mode = parseCliFlag(args, "--mode") ?? "discover";
	const wallet = parseCliFlag(args, "--wallet") ?? "";
	const maxClosedPages = Number(
		parseCliFlag(args, "--max-closed-pages") ?? "120",
	);
	const maxConds = Number(parseCliFlag(args, "--max-conds") ?? "36");
	const maxEvPerVert = Number(
		parseCliFlag(args, "--max-events-per-vertical") ?? "15",
	);
	const maxScreenPerVert = Number(
		parseCliFlag(args, "--max-screen-per-vertical") ?? "40",
	);
	const maxDeepAudit = Number(parseCliFlag(args, "--max-deep-audit") ?? "6");
	const cacheDir = resolve(
		parseCliFlag(args, "--cache-dir") ??
			`${DEFAULT_CACHE_ROOT}/../wallet-q4-cache`,
	);
	const outPath = resolve(
		parseCliFlag(args, "--out") ?? `${cacheDir}/${mode}-report.json`,
	);

	if (mode === "discover") {
		await runDiscover(
			maxEvPerVert,
			maxScreenPerVert,
			maxDeepAudit,
			outPath,
			cacheDir,
		);
	} else if (mode === "trap12-residual") {
		if (!/^0x[a-f0-9]{40}$/i.test(wallet)) {
			throw new Error("--wallet 0x<40-hex> is required for trap12-residual");
		}
		await runTrap12Residual(
			wallet,
			maxClosedPages,
			maxConds,
			outPath,
			cacheDir,
		);
	} else if (mode === "audit-wallet") {
		if (!/^0x[a-f0-9]{40}$/i.test(wallet)) {
			throw new Error("--wallet 0x<40-hex> is required for audit-wallet");
		}
		const addr = wallet.toLowerCase();
		const pnl = await cachedFetchJson<{ data?: { points?: UserPnlPoint[] } }>(
			`https://data-api.polymarket.com/v2/user-pnl?user=${addr}&interval=all&fidelity=1d`,
			{ namespace: "user_pnl", ttlMs: 3_600_000, maxRetries: 4, cacheDir },
		);
		const curve = analyzeUserPnlCurve(pnl?.data?.points ?? []);
		const audit = await deepAuditCandidate(
			addr,
			"direct",
			0,
			curve,
			maxClosedPages,
			20,
			cacheDir,
		);
		saveJson(outPath, audit);
		writeResultFile(audit);
		console.log(
			`[audit-wallet] DONE wallet=${addr} verdict=${audit.fiveGate.overallVerdict} drift=${audit.reconciliation.driftPct}%`,
		);
	} else {
		throw new Error(
			`Unknown --mode ${mode}; expected discover|trap12-residual|audit-wallet`,
		);
	}
}

const entryArg = process.argv[1];
if (entryArg && import.meta.url === pathToFileURL(resolve(entryArg)).href) {
	main().catch((err) => {
		console.error("[wallet-archaeology-2026q4] fatal:", err);
		process.exitCode = 1;
	});
}
