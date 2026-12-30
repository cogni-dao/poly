#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/**
 * Module: scripts/quant/negrisk-nontweet-l2-audit.ts
 * Purpose: Forensic reopen audit for spike.5048 (non-tweet complete sumSettle=1 NegRisk):
 *   non-lockbox preview/ R2 coverage audit, live CLOB L2 + WS shadow (>=20 active events),
 *   and strict causal 6-arm OOS replay (PIVOT_1 passive +10c maker vs 0x831449c4-faithful
 *   thin-book TAKER_BUY sweep + resting SELL + opposite-leg lock + MERGE diagnostic).
 * Scope: Sterile read-only scripts/quant/ CLI; zero runtime edits; lockbox cd7425ab858c untouched.
 * Links: https://poly.cognidao.org/work/items/spike.5048
 * @internal
 */
// biome-ignore-all lint/suspicious/noConsole: CLI research tool
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	cachedFetchJson,
	computeTakerFee,
	computeTakerFeePerShare,
	type FeeDescriptor,
	type GammaEventLike,
	type GammaMarketLike,
	getBook,
	getClobMarket,
	getPriceHistory,
	isEthicsBlocked,
	isSportsEvent,
	mean,
	median,
	type NormalizedBook,
	n95Required,
	normCdf,
	type PriceHistoryPoint,
	parseCliFlag,
	parseJsonArray,
	quantile,
	saveJson,
	stddev,
	walkBookVwap,
} from "./polymarket-research-lib";

export const PRE_REGISTERED_TRIALS = 6;
export const CLIP_USD = 100;
export const R_MIN_POWER = 0.02;
export const TAKER_DIAG_TAG = "🚩 TAKER — PAYS FEE, BLOCKED ON PROD";
export const MAKER_ONLY_TAG = "MAKER_ONLY ($0 fee)";
const FALLBACK_FD: FeeDescriptor = { r: 0.01, e: 1, to: true };
const WS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/market";
const TWEET_TAGS = new Set([
	"tweets-markets",
	"tweets",
	"twitter",
	"x-posts",
	"mentions",
	"elon-tweets",
]);
const TWEET_RE =
	/\b(tweet|tweets|twitter|x\s+posts?|elon\s+musk.*(?:post|tweet)|post\s+count|truth\s+social|mentions?|words?\s+.*say|how\s+many\s+times.*say)\b/i;
const GEO_RE =
	/\b(iran|iranian|blockade|war|bomb|sanction|israel|ukraine|russia|gaza|hamas|hezbollah|ceasefire|military strike|airstrike|invade|invasion|missile|nuclear|taiwan|north korea|hormuz|khamenei|venezuela)\b/i;
const WEATHER_RE =
	/\b(highest temp|lowest temp|temperature|weather|rain|snow|celsius|fahrenheit)\b/i;
const CRYPTO_RE =
	/\b(up or down|updown|5m|15m|5-minute|15-minute|1h|4h|bitcoin|btc|ethereum|eth|solana|sol|xrp|doge|dogecoin)\b/i;
const AMBIG_RE =
	/\b(multiple winners?|more than one winner|both resolve|tie-?break|dead heat|50\/50|split payout|split evenly|if two or more)\b/i;

export const PREVIEW_R2_INVENTORY_AUDIT = {
	lockboxTouched: false,
	lockboxBoot: "preview/cd7425ab858c",
	prePr986Boots: [
		"preview/719b0c7712ee",
		"preview/99f98ef55d2f",
		"preview/b7b6ed5b4f4a",
		"preview/cba2c57e97e9",
		"preview/2eff17b03dec",
	],
	prePr986NegRiskPoolEvents: 0,
	postPr986Boot: "preview/f777ba93c757",
	postPr986RunId: "befd0bbd-7068-4df0-b880-b921f531ed34",
	postPr986Markets: 155,
	postPr986Config: "PAPER_RECORD_NEGRISK_SLATE_MAX=12, max_per_event=4",
	postPr986SettledCompleteSimplices: 0,
	recordedSlugs: [
		{ slug: "republican-presidential-nominee-2028", recordedLegs: 4 },
		{
			slug: "next-grok-model-4pt8-released-onptptpt-20261201",
			recordedLegs: 3,
		},
		{ slug: "democratic-presidential-nominee-2028", recordedLegs: 2 },
		{ slug: "fed-decision-in-january-20260729233815502", recordedLegs: 2 },
		{
			slug: "how-many-jensen-huang-affairs-will-be-reported-by-december-31",
			recordedLegs: 2,
		},
		{ slug: "which-company-has-best-ai-model-end-of-2026", recordedLegs: 2 },
	],
} as const;

export type SplitName = "DEV" | "VAL" | "HOLDOUT";
export type OutcomeSide = "YES" | "NO";
export type ArmName =
	| "ARM0_BP2a_NEG_CTRL"
	| "ARM1_PIVOT1_MAKER_SWING_10C"
	| "ARM2_PIVOT1_STRICT_L2_SYNC"
	| "ARM3_PIVOT1_HOLD_ABLATION"
	| "ARM4_TAKER_SWEEP_SELL_MERGE_DIAG"
	| "ARM5_TAKER_SWEEP_MOMENTUM_MERGE_DIAG";

export interface NegRiskMarketLike extends GammaMarketLike {
	description?: string;
	groupItemTitle?: string;
	outcomes?: string | string[];
	negRisk?: boolean;
}
export interface NegRiskEventLike extends GammaEventLike {
	negRiskAugmented?: boolean;
	markets?: NegRiskMarketLike[];
}
export interface RejectionCounts {
	tweetRejected: number;
	augmentedSkipped: number;
	ambiguousSkipped: number;
	nonUnitSettleSkipped: number;
	incompleteSkipped: number;
	voidsSkipped: number;
	otherExcluded: number;
}
export interface TradeTapePrint {
	ts: number;
	conditionId: string;
	tokenId: string;
	outcomeIndex: 0 | 1;
	price: number;
	yesPrice: number;
	size: number;
	side: "BUY" | "SELL";
	txHash: string;
}
export interface ReplayBracket {
	conditionId: string;
	title: string;
	yesTokenId: string;
	noTokenId: string;
	settleYes: 0 | 1;
	tickSize: number;
	fd: FeeDescriptor | null;
	fdLiveVerified: boolean;
	endTs: number;
	prints: TradeTapePrint[];
	tradesTruncated: boolean;
	historyPts: PriceHistoryPoint[];
	historyMedianDtSec: number | null;
}
export interface ReplayEvent {
	eventId: string;
	slug: string;
	title: string;
	category: string;
	endTs: number;
	split: SplitName;
	brackets: ReplayBracket[];
}
export interface JournalFill {
	ts: number;
	conditionId: string;
	side: "BUY" | "SELL";
	outcome: OutcomeSide;
	isMaker: boolean;
	shares: number;
	price: number;
	feeUsd: number;
	midPre: number;
	mid60s: number | null;
	mid1h: number;
	mid24h: number | null;
	settlePx: number;
	t1HalfSpreadC: number;
	t2IncentivesC: number;
	t3Tox60sC: number | null;
	t3Tox1hC: number;
	t4Macro1hC: number;
	t5FeeC: number;
	netSettleC: number;
	identityErrC: number;
}
export interface ActiveBracketState {
	lastYes: number;
	lastTs: number;
	priorPrints: number;
	priorVolShares: number;
}
export interface SimOptions {
	halfSpread: number;
	sweepSlip: number;
	minPrintShares?: number;
}
interface FifoLot {
	rem: number;
	price: number;
}
interface RestOrd {
	cid: string;
	side: "BUY" | "SELL";
	out: OutcomeSide;
	lim: number;
	sh: number;
	placed: number;
	exp: number;
	tp: number;
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
const toTs = (s?: string) => {
	const ms = Date.parse(s ?? "");
	return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
};
const sidePx = (y: number, o: OutcomeSide) => (o === "YES" ? y : 1 - y);
const settlePxFor = (sy: 0 | 1, o: OutcomeSide) => (o === "YES" ? sy : 1 - sy);
const validFd = (fd?: FeeDescriptor | null): FeeDescriptor | null =>
	fd && Number.isFinite(fd.r) && fd.r >= 0 && fd.r < 10
		? { r: fd.r, e: Number.isFinite(fd.e) ? fd.e : 1, to: Boolean(fd.to) }
		: null;
const mkRej = (): RejectionCounts => ({
	tweetRejected: 0,
	augmentedSkipped: 0,
	ambiguousSkipped: 0,
	nonUnitSettleSkipped: 0,
	incompleteSkipped: 0,
	voidsSkipped: 0,
	otherExcluded: 0,
});
const isTakerArmName = (arm: ArmName) =>
	arm === "ARM4_TAKER_SWEEP_SELL_MERGE_DIAG" ||
	arm === "ARM5_TAKER_SWEEP_MOMENTUM_MERGE_DIAG";

export function roundToTick(
	p: number,
	tick = 0.01,
	mode: "floor" | "ceil" | "nearest" = "nearest",
): number {
	const t = Number.isFinite(tick) && tick > 0 && tick < 0.5 ? tick : 0.01;
	const s = p / t;
	const k =
		mode === "floor"
			? Math.floor(s + 1e-9)
			: mode === "ceil"
				? Math.ceil(s - 1e-9)
				: Math.round(s);
	return Math.min(r6(1 - t), Math.max(r6(t), r6(k * t)));
}

export function isTweetOrMentionsEvent(ev: NegRiskEventLike): boolean {
	if (
		(ev.tags ?? []).some((t) =>
			TWEET_TAGS.has(String(t?.slug ?? t?.label ?? "").toLowerCase()),
		)
	)
		return true;
	if (TWEET_RE.test(`${ev.title ?? ""} ${ev.slug ?? ""}`)) return true;
	return (ev.markets ?? []).some((m) =>
		TWEET_RE.test(`${m.question ?? ""} ${m.slug ?? ""}`),
	);
}

export function isExcludedNonTargetEvent(ev: NegRiskEventLike): {
	excluded: boolean;
	reason: "tweet" | "other" | null;
} {
	if (isTweetOrMentionsEvent(ev)) return { excluded: true, reason: "tweet" };
	const txt = `${ev.title ?? ""} ${ev.slug ?? ""} ${ev.description ?? ""}`;
	if (
		isSportsEvent(ev) ||
		isEthicsBlocked(txt) ||
		GEO_RE.test(txt) ||
		WEATHER_RE.test(txt) ||
		CRYPTO_RE.test(txt)
	)
		return { excluded: true, reason: "other" };
	for (const m of ev.markets ?? []) {
		const mt = `${m.question ?? ""} ${m.slug ?? ""}`;
		if (isEthicsBlocked(mt) || GEO_RE.test(mt) || WEATHER_RE.test(mt))
			return { excluded: true, reason: "other" };
	}
	return { excluded: false, reason: null };
}

export function isAmbiguousMultiWinnerEvent(ev: NegRiskEventLike): boolean {
	return AMBIG_RE.test(
		`${ev.description ?? ""} ${(ev.markets ?? []).map((m) => m.description ?? "").join(" ")}`,
	);
}

/** Collapse sibling vote-share, conditional, GPU, 2028 outcome, and recurring bank/outage series to 1 family key. */
export function normalizeEventFamilyKey(ev: NegRiskEventLike): string {
	let k = String(ev.title || ev.slug || ev.id || "")
		.toLowerCase()
		.trim();
	k = k
		.replace(/:.*$/, "")
		.replace(/\s+pending\s+.*$/, "")
		.replace(/\([^)]*\)/g, "");
	if (/2028 election exact outcome/.test(k)) k = "2028 election exact outcome";
	if (
		/\b(decision|decisions|interest rates?|rate change|gdp|outage|go down)\b/.test(
			k,
		)
	)
		k = k
			.replace(
				/\s+(?:in|by|for|on)\s+(?:january|february|march|april|may|june|july|august|september|october|november|december|q[1-4])\b.*$/,
				"",
			)
			.replace(/\s+q[1-4]\s+20\d{2}\b.*$/, "");
	return k
		.replace(/[^a-z0-9\s]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

export function classifyNonTweetCategory(text: string): string {
	const l = text.toLowerCase();
	if (
		/openai|anthropic|claude|grok|gemini|gpt|llama|deepseek|ai model|nvidia|apple|microsoft|google|meta|tesla|spacex|chip/.test(
			l,
		)
	)
		return "tech_ai";
	if (
		/\bfed\b|fomc|interest rate|bps|cpi|inflation|gdp|unemployment|payroll|recession|tariff|treasury|yield|ecb|boj|economy|macro|oil|gold|sp500|s&p|nasdaq/.test(
			l,
		)
	)
		return "macro_econ";
	if (
		/election|president|senate|house|governor|mayor|trump|biden|democrat|republican|congress|parliament|poll|approval|cabinet|minister|politics|nominee|primary/.test(
			l,
		)
	)
		return "politics";
	if (
		/movie|box office|album|song|billboard|spotify|netflix|oscar|grammy|emmy|youtube|tiktok|celebrity|pop culture|award|golden globe/.test(
			l,
		)
	)
		return "culture_awards";
	if (/ipo|earnings|revenue|market cap|company|ceo|stock|valuation/.test(l))
		return "business";
	return "other";
}

export function validateCompleteNegRiskPartition(
	ev: NegRiskEventLike,
	resolvedMode: boolean,
): { ok: boolean; reason: string; brackets: NegRiskMarketLike[] } {
	if (ev.negRisk !== true)
		return { ok: false, reason: "not_negrisk", brackets: [] };
	if (ev.negRiskAugmented === true)
		return { ok: false, reason: "augmented", brackets: [] };
	if (isAmbiguousMultiWinnerEvent(ev))
		return { ok: false, reason: "ambiguous", brackets: [] };
	const mkts = ev.markets ?? [];
	if (mkts.length < 3 || mkts.length > 20)
		return { ok: false, reason: "incomplete", brackets: [] };
	let sum = 0;
	for (const m of mkts) {
		const toks = parseJsonArray<string>(m.clobTokenIds);
		if (
			!m.conditionId ||
			m.enableOrderBook === false ||
			m.negRisk === false ||
			toks.length !== 2 ||
			!toks[0] ||
			!toks[1] ||
			toks[0] === toks[1]
		)
			return { ok: false, reason: "incomplete", brackets: [] };
		if (resolvedMode) {
			const ops = parseJsonArray<string>(m.outcomePrices).map(Number);
			if (!m.closed || ops.length !== 2)
				return { ok: false, reason: "incomplete", brackets: [] };
			const [y, n] = ops;
			if (!((y === 1 && n === 0) || (y === 0 && n === 1)))
				return { ok: false, reason: "void", brackets: [] };
			sum += y;
		} else if (m.closed === true || m.active === false) {
			return { ok: false, reason: "incomplete", brackets: [] };
		}
	}
	if (resolvedMode && sum !== 1)
		return { ok: false, reason: "non_unit_settle", brackets: [] };
	return { ok: true, reason: "ok", brackets: mkts };
}

/** Anti-0.50-mirage guard: requires real prior prints, >=25 sh volume, and fresh lag. */
export function isBracketActiveAt(
	st: ActiveBracketState | undefined,
	nowTs: number,
	maxLagSec: number,
	minPrints = 2,
	minVol = 25,
): boolean {
	return Boolean(
		st &&
			Number.isFinite(st.lastYes) &&
			st.lastYes > 0 &&
			st.lastYes < 1 &&
			st.priorPrints >= minPrints &&
			st.priorVolShares >= minVol &&
			st.lastTs <= nowTs &&
			nowTs - st.lastTs <= maxLagSec,
	);
}

interface FillArgs {
	ts: number;
	cid: string;
	outcome: OutcomeSide;
	isMaker: boolean;
	shares: number;
	price: number;
	feeUsd: number;
	midPre: number;
	mid60s: number | null;
	mid1h: number;
	mid24h: number | null;
}

/** Independent double-entry ledger: balance-sheet PnL vs FIFO journal PnL. */
export class DoubleEntryEventLedger {
	public cash: number;
	public totalFeesUsd = 0;
	public costDeployedUsd = 0;
	public realizedSellPnl = 0;
	public realizedMergePnl = 0;
	public mergeOps = 0;
	public mergedShares = 0;
	public makerCount = 0;
	public takerCount = 0;
	public makerShares = 0;
	public takerShares = 0;
	public makerNotional = 0;
	public takerNotional = 0;
	public buyMakerShares = 0;
	public buyTakerShares = 0;
	public sellMakerShares = 0;
	public sellTakerShares = 0;
	public readonly yesInv = new Map<string, number>();
	public readonly noInv = new Map<string, number>();
	public readonly yesLots = new Map<string, FifoLot[]>();
	public readonly noLots = new Map<string, FifoLot[]>();
	public readonly fills: JournalFill[] = [];
	public capitalTimeUsdSec = 0;
	private lastTs: number;
	private readonly syMap: Map<string, 0 | 1>;
	private readonly startCash: number;

	constructor(
		startCash: number,
		brackets: ReadonlyArray<{ conditionId: string; settleYes: 0 | 1 }>,
		startTs: number,
	) {
		this.startCash = startCash;
		this.cash = startCash;
		this.lastTs = startTs;
		this.syMap = new Map(brackets.map((b) => [b.conditionId, b.settleYes]));
	}

	private tick(ts: number) {
		if (ts > this.lastTs) {
			this.capitalTimeUsdSec +=
				Math.max(0, this.startCash - this.cash) * (ts - this.lastTs);
			this.lastTs = ts;
		}
	}
	private pop(lots: FifoLot[], qty: number): number {
		let rem = qty;
		let cost = 0;
		while (rem > 1e-12 && lots.length) {
			const h = lots[0] as FifoLot;
			const take = Math.min(h.rem, rem);
			cost += take * h.price;
			h.rem -= take;
			rem -= take;
			if (h.rem <= 1e-12) lots.shift();
		}
		return cost;
	}
	private logFill(p: FillArgs, side: "BUY" | "SELL") {
		const not = p.shares * p.price;
		if (p.isMaker) {
			this.makerCount += 1;
			this.makerShares += p.shares;
			this.makerNotional += not;
			if (side === "BUY") this.buyMakerShares += p.shares;
			else this.sellMakerShares += p.shares;
		} else {
			this.takerCount += 1;
			this.takerShares += p.shares;
			this.takerNotional += not;
			if (side === "BUY") this.buyTakerShares += p.shares;
			else this.sellTakerShares += p.shares;
		}
		const s = side === "BUY" ? 1 : -1;
		const settlePx = settlePxFor(this.syMap.get(p.cid) ?? 0, p.outcome);
		const t1 = s * (p.midPre - p.price) * 100;
		const t3 = s * (p.mid1h - p.midPre) * 100;
		const t4 = s * (settlePx - p.mid1h) * 100;
		const t5 = -(p.feeUsd / p.shares) * 100;
		const net = s * (settlePx - p.price) * 100 - (p.feeUsd / p.shares) * 100;
		this.fills.push({
			ts: p.ts,
			conditionId: p.cid,
			side,
			outcome: p.outcome,
			isMaker: p.isMaker,
			shares: p.shares,
			price: p.price,
			feeUsd: p.feeUsd,
			midPre: p.midPre,
			mid60s: p.mid60s,
			mid1h: p.mid1h,
			mid24h: p.mid24h,
			settlePx,
			t1HalfSpreadC: t1,
			t2IncentivesC: 0,
			t3Tox60sC: p.mid60s !== null ? s * (p.mid60s - p.midPre) * 100 : null,
			t3Tox1hC: t3,
			t4Macro1hC: t4,
			t5FeeC: t5,
			netSettleC: net,
			identityErrC: Math.abs(t1 + t3 + t4 + t5 - net),
		});
	}

	buy(p: FillArgs): boolean {
		if (p.shares <= 1e-9 || p.price <= 0 || p.price >= 1) return false;
		this.tick(p.ts);
		const cost = p.shares * p.price + p.feeUsd;
		if (this.cash + 1e-9 < cost) return false;
		this.cash -= cost;
		this.totalFeesUsd += p.feeUsd;
		this.costDeployedUsd += p.shares * p.price;
		const im = p.outcome === "YES" ? this.yesInv : this.noInv;
		const lm = p.outcome === "YES" ? this.yesLots : this.noLots;
		im.set(p.cid, (im.get(p.cid) ?? 0) + p.shares);
		const arr = lm.get(p.cid) ?? [];
		arr.push({ rem: p.shares, price: p.price });
		lm.set(p.cid, arr);
		this.logFill(p, "BUY");
		return true;
	}

	sell(p: FillArgs): number {
		this.tick(p.ts);
		const im = p.outcome === "YES" ? this.yesInv : this.noInv;
		const lm = p.outcome === "YES" ? this.yesLots : this.noLots;
		const held = im.get(p.cid) ?? 0;
		const qty = Math.min(held, p.shares);
		if (qty <= 1e-9) return 0;
		const fee = p.shares > 0 ? p.feeUsd * (qty / p.shares) : 0;
		const basis = this.pop(lm.get(p.cid) ?? [], qty);
		im.set(p.cid, Math.max(0, held - qty));
		this.cash += qty * p.price - fee;
		this.totalFeesUsd += fee;
		this.realizedSellPnl += qty * p.price - basis;
		this.logFill({ ...p, shares: qty, feeUsd: fee }, "SELL");
		return qty;
	}

	mergeCondition(cid: string, ts: number): number {
		this.tick(ts);
		const y = this.yesInv.get(cid) ?? 0;
		const n = this.noInv.get(cid) ?? 0;
		const q = Math.min(y, n);
		if (q <= 1e-9) return 0;
		const cY = this.pop(this.yesLots.get(cid) ?? [], q);
		const cN = this.pop(this.noLots.get(cid) ?? [], q);
		this.yesInv.set(cid, Math.max(0, y - q));
		this.noInv.set(cid, Math.max(0, n - q));
		this.cash += q;
		this.realizedMergePnl += q - (cY + cN);
		this.mergeOps += 1;
		this.mergedShares += q;
		return q;
	}

	avgFifoBasis(cid: string, out: OutcomeSide): number | null {
		const lots =
			(out === "YES" ? this.yesLots.get(cid) : this.noLots.get(cid)) ?? [];
		const sh = lots.reduce((s, l) => s + l.rem, 0);
		return sh > 1e-9
			? lots.reduce((s, l) => s + l.rem * l.price, 0) / sh
			: null;
	}

	settle(endTs: number) {
		this.tick(endTs);
		let payout = 0;
		let resPnl = 0;
		for (const [cid, sy] of this.syMap.entries()) {
			payout +=
				(this.yesInv.get(cid) ?? 0) * sy +
				(this.noInv.get(cid) ?? 0) * (1 - sy);
			for (const l of this.yesLots.get(cid) ?? [])
				resPnl += l.rem * (sy - l.price);
			for (const l of this.noLots.get(cid) ?? [])
				resPnl += l.rem * (1 - sy - l.price);
		}
		const bal = this.cash + payout - this.startCash;
		const jrn =
			this.realizedSellPnl + this.realizedMergePnl + resPnl - this.totalFeesUsd;
		return {
			balanceSheetPnl: bal,
			fifoJournalPnl: jrn,
			reconErr: Math.abs(bal - jrn),
			maxMarkoutIdErr: this.fills.reduce(
				(m, f) => Math.max(m, f.identityErrC),
				0,
			),
			capitalDays: this.capitalTimeUsdSec / 86_400,
			roiPct: this.costDeployedUsd > 0 ? bal / this.costDeployedUsd : 0,
		};
	}
}

export function computeMakerStats(l: {
	makerCount: number;
	takerCount: number;
	makerShares: number;
	takerShares: number;
	makerNotional: number;
	takerNotional: number;
	buyMakerShares: number;
	buyTakerShares: number;
	sellMakerShares: number;
	sellTakerShares: number;
	totalFeesUsd: number;
	mergeOps: number;
	mergedShares: number;
}) {
	const pct = (a: number, b: number) =>
		a + b > 0 ? r2((a / (a + b)) * 100) : null;
	return {
		makerCountPct: pct(l.makerCount, l.takerCount),
		makerSharePct: pct(l.makerShares, l.takerShares),
		makerNotionalPct: pct(l.makerNotional, l.takerNotional),
		buyMakerSharePct: pct(l.buyMakerShares, l.buyTakerShares),
		sellMakerSharePct: pct(l.sellMakerShares, l.sellTakerShares),
		takerFeeUsd: r4(l.totalFeesUsd),
		mergeOps: l.mergeOps,
		mergedShares: r2(l.mergedShares),
	};
}

function logGamma(x: number): number {
	const c = [
		76.18009172947146, -86.50532032941678, 24.01409824083091,
		-1.231739572450155, 0.001208650973866179, -0.000005395239384953,
	];
	let y = x;
	let tmp = x + 5.5;
	tmp -= (x + 0.5) * Math.log(tmp);
	let ser = 1.000000000190015;
	for (const cv of c) ser += cv / ++y;
	return -tmp + Math.log((2.5066282746310007 * ser) / x);
}

/** One-sided Student-t Bonferroni critical value via Simpson tail integration. */
export function tBonfCrit(df: number, nTrials: number): number {
	const d = Math.max(2, Math.floor(df));
	const tgt = 0.05 / Math.max(1, nTrials);
	const pdf = (x: number) =>
		Math.exp(
			logGamma((d + 1) / 2) -
				logGamma(d / 2) -
				0.5 * Math.log(d * Math.PI) -
				((d + 1) / 2) * Math.log(1 + (x * x) / d),
		);
	const tail = (tv: number) => {
		const h = 20 / 400;
		let s = pdf(tv) + pdf(tv + 20);
		for (let i = 1; i < 400; i++) s += (i % 2 === 0 ? 2 : 4) * pdf(tv + i * h);
		return (s * h) / 3;
	};
	let lo = 1;
	let hi = 25;
	for (let i = 0; i < 40; i++) {
		const m = (lo + hi) / 2;
		if (tail(m) > tgt) lo = m;
		else hi = m;
	}
	return r2((lo + hi) / 2);
}

export function computeDeflatedSharpe(
	evRets: readonly number[],
	nTrials: number,
): number | null {
	const n = evRets.length;
	if (n < 5) return null;
	const m = mean([...evRets]);
	const sd = stddev([...evRets]);
	if (sd <= 0) return null;
	const sr = m / sd;
	let m3 = 0;
	let m4 = 0;
	for (const r of evRets) {
		const z = (r - m) / sd;
		m3 += z ** 3;
		m4 += z ** 4;
	}
	const inv = (p: number) => {
		const q = p < 0.5 ? p : 1 - p;
		const t = Math.sqrt(-2 * Math.log(Math.max(1e-12, q)));
		const x =
			t -
			(2.515517 + 0.802853 * t + 0.010328 * t * t) /
				(1 + 1.432788 * t + 0.189269 * t * t + 0.001308 * t * t * t);
		return p < 0.5 ? -x : x;
	};
	const k = Math.max(1, nTrials);
	const g = 0.5772156649;
	const sr0 =
		k <= 1
			? 0
			: Math.sqrt(1 / (n - 1)) *
				((1 - g) * inv(1 - 1 / k) + g * inv(1 - 1 / (k * Math.E)));
	const den = Math.sqrt(
		Math.max(1e-9, 1 - (m3 / n) * sr + ((m4 / n - 1) / 4) * sr * sr),
	);
	return r4(normCdf(((sr - sr0) * Math.sqrt(n - 1)) / den));
}

function bSearchAfter<T>(
	arr: readonly T[],
	tsOf: (x: T) => number,
	pxOf: (x: T) => number,
	target: number,
	maxAhead: number,
): number | null {
	let lo = 0;
	let hi = arr.length - 1;
	let ans = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (tsOf(arr[mid] as T) >= target) {
			ans = mid;
			hi = mid - 1;
		} else lo = mid + 1;
	}
	if (ans < 0) return null;
	const item = arr[ans] as T;
	return tsOf(item) - target <= maxAhead ? pxOf(item) : null;
}

export function simulateEventArm(
	ev: ReplayEvent,
	arm: ArmName,
	opts: SimOptions,
) {
	const merged = ev.brackets
		.flatMap((b) => b.prints)
		.sort((a, b) => a.ts - b.ts || a.conditionId.localeCompare(b.conditionId));
	const ledger = new DoubleEntryEventLedger(
		Math.max(1000, ev.brackets.length * 250),
		ev.brackets,
		merged[0]?.ts ?? ev.endTs - 86_400,
	);
	const bMap = new Map(ev.brackets.map((b) => [b.conditionId, b]));
	const states = new Map<string, ActiveBracketState>();
	const rest = new Map<string, RestOrd>();
	const pendTkr = new Map<
		string,
		{ side: OutcomeSide; sigTs: number; expTs: number; sumYes: number }
	>();
	const pendLock = new Map<
		string,
		{ held: OutcomeSide; opp: OutcomeSide; sigTs: number; expTs: number }
	>();
	const phHist = new Map<string, Array<{ ts: number; y: number }>>();
	const bp2aLast = new Map<string, number>();
	const lastTkr = new Map<string, number>();
	const sySigs: number[] = [];
	let yesTr = 0;
	let noTr = 0;
	let m60Ok = 0;
	let m1hOk = 0;
	const isTkr = isTakerArmName(arm);
	const maxLag = arm === "ARM2_PIVOT1_STRICT_L2_SYNC" ? 600 : 3600;
	const buf =
		arm === "ARM2_PIVOT1_STRICT_L2_SYNC"
			? Math.max(0.02, opts.halfSpread)
			: 0.001;
	const minSh =
		arm === "ARM2_PIVOT1_STRICT_L2_SYNC" ? (opts.minPrintShares ?? 25) : 0;
	const key = (cid: string, side: "BUY" | "SELL", o: OutcomeSide) =>
		`${cid}|${side}|${o}`;
	const mkAt = (b: ReplayBracket, o: OutcomeSide, ts: number, preY: number) => {
		const lk = (dt: number, ah: number) =>
			bSearchAfter(
				b.prints,
				(x) => x.ts,
				(x) => x.yesPrice,
				ts + dt,
				ah,
			) ??
			bSearchAfter(
				b.historyPts,
				(x) => x.timestamp,
				(x) => x.price,
				ts + dt,
				ah,
			);
		const m60 = lk(60, 600);
		const m1h = lk(3600, 3600);
		const m24 = lk(86_400, 14_400);
		if (m60 !== null) m60Ok += 1;
		if (m1h !== null) m1hOk += 1;
		const sp = settlePxFor(b.settleYes, o);
		return {
			midPre: sidePx(preY, o),
			mid60s: m60 !== null ? sidePx(m60, o) : null,
			mid1h: m1h !== null ? sidePx(m1h, o) : sp,
			mid24h: m24 !== null ? sidePx(m24, o) : null,
		};
	};

	for (const pr of merged) {
		const b = bMap.get(pr.conditionId);
		if (!b) continue;
		const preY = states.get(pr.conditionId)?.lastYes ?? pr.yesPrice;
		if (isTkr) {
			const pt = pendTkr.get(pr.conditionId);
			if (pt) {
				if (pr.ts > pt.expTs) pendTkr.delete(pr.conditionId);
				else if (pr.ts >= pt.sigTs + 1) {
					pendTkr.delete(pr.conditionId);
					const ep = roundToTick(
						Math.min(
							1 - b.tickSize,
							sidePx(pr.yesPrice, pt.side) + opts.halfSpread + opts.sweepSlip,
						),
						b.tickSize,
						"ceil",
					);
					const fSh = computeTakerFeePerShare(ep, b.fd);
					const sh = Math.min(CLIP_USD / (ep + fSh), pr.size);
					if (
						sh >= 1 &&
						ep < 1 - b.tickSize &&
						ledger.buy({
							cid: b.conditionId,
							outcome: pt.side,
							shares: sh,
							price: ep,
							feeUsd: computeTakerFee(sh, ep, b.fd),
							isMaker: false,
							ts: pr.ts,
							...mkAt(b, pt.side, pr.ts, pr.yesPrice),
						})
					) {
						lastTkr.set(b.conditionId, pr.ts);
						sySigs.push(pt.sumYes);
						if (pt.side === "YES") yesTr += 1;
						else noTr += 1;
						rest.set(key(b.conditionId, "SELL", pt.side), {
							cid: b.conditionId,
							side: "SELL",
							out: pt.side,
							lim: roundToTick(
								Math.min(1 - b.tickSize, ep + 0.1),
								b.tickSize,
								"ceil",
							),
							sh,
							placed: pr.ts,
							exp: ev.endTs,
							tp: 0.1,
						});
					}
				}
			}
			const pl = pendLock.get(pr.conditionId);
			if (pl) {
				if (pr.ts > pl.expTs) pendLock.delete(pr.conditionId);
				else if (pr.ts >= pl.sigTs + 1) {
					pendLock.delete(pr.conditionId);
					const hq =
						(pl.held === "YES"
							? ledger.yesInv.get(b.conditionId)
							: ledger.noInv.get(b.conditionId)) ?? 0;
					const basis = ledger.avgFifoBasis(b.conditionId, pl.held);
					const oppAsk = roundToTick(
						sidePx(pr.yesPrice, pl.opp) + opts.halfSpread + opts.sweepSlip,
						b.tickSize,
						"ceil",
					);
					const oppFee = computeTakerFeePerShare(oppAsk, b.fd);
					const lockSh = Math.min(hq, pr.size);
					if (
						lockSh >= 1 &&
						basis !== null &&
						oppAsk > b.tickSize &&
						oppAsk < 1 - b.tickSize &&
						basis + oppAsk + oppFee <= 0.985 &&
						ledger.buy({
							cid: b.conditionId,
							outcome: pl.opp,
							shares: lockSh,
							price: oppAsk,
							feeUsd: computeTakerFee(lockSh, oppAsk, b.fd),
							isMaker: false,
							ts: pr.ts,
							...mkAt(b, pl.opp, pr.ts, pr.yesPrice),
						})
					) {
						if (pl.opp === "YES") yesTr += 1;
						else noTr += 1;
						ledger.mergeCondition(b.conditionId, pr.ts);
						const sk = key(b.conditionId, "SELL", pl.held);
						const remHeld =
							(pl.held === "YES"
								? ledger.yesInv.get(b.conditionId)
								: ledger.noInv.get(b.conditionId)) ?? 0;
						const rOrd = rest.get(sk);
						if (remHeld <= 1e-6) rest.delete(sk);
						else if (rOrd) rOrd.sh = remHeld;
					}
				}
			}
		}
		for (const [k, o] of [...rest.entries()]) {
			if (o.cid !== pr.conditionId) continue;
			if (pr.ts > o.exp) {
				rest.delete(k);
				continue;
			}
			if (pr.ts <= o.placed || pr.size < minSh) continue;
			const px = sidePx(pr.yesPrice, o.out);
			if (o.side === "BUY") {
				if (px >= o.lim - buf) continue;
				const sh = Math.min(o.sh, pr.size);
				if (
					!ledger.buy({
						cid: b.conditionId,
						outcome: o.out,
						shares: sh,
						price: o.lim,
						feeUsd: 0,
						isMaker: true,
						ts: pr.ts,
						...mkAt(b, o.out, pr.ts, preY),
					})
				)
					continue;
				if (o.out === "YES") yesTr += 1;
				else noTr += 1;
				if (sh >= o.sh - 1e-6) rest.delete(k);
				else o.sh -= sh;
				if (
					arm === "ARM1_PIVOT1_MAKER_SWING_10C" ||
					arm === "ARM2_PIVOT1_STRICT_L2_SYNC"
				) {
					const sk = key(b.conditionId, "SELL", o.out);
					const held =
						(o.out === "YES"
							? ledger.yesInv.get(b.conditionId)
							: ledger.noInv.get(b.conditionId)) ?? 0;
					if (!rest.has(sk) && held > 1e-6)
						rest.set(sk, {
							cid: b.conditionId,
							side: "SELL",
							out: o.out,
							lim: roundToTick(
								Math.min(1 - b.tickSize, o.lim + o.tp),
								b.tickSize,
								"ceil",
							),
							sh: held,
							placed: pr.ts,
							exp: ev.endTs,
							tp: o.tp,
						});
				}
			} else {
				if (px <= o.lim + buf) continue;
				const sold = ledger.sell({
					cid: b.conditionId,
					outcome: o.out,
					shares: Math.min(o.sh, pr.size),
					price: o.lim,
					feeUsd: 0,
					isMaker: true,
					ts: pr.ts,
					...mkAt(b, o.out, pr.ts, preY),
				});
				if (sold <= 0 || sold >= o.sh - 1e-6) rest.delete(k);
				else o.sh -= sold;
			}
		}

		const st = states.get(pr.conditionId) ?? {
			lastYes: pr.yesPrice,
			lastTs: pr.ts,
			priorPrints: 0,
			priorVolShares: 0,
		};
		st.lastYes = pr.yesPrice;
		st.lastTs = pr.ts;
		st.priorPrints += 1;
		st.priorVolShares += pr.size;
		states.set(pr.conditionId, st);
		if (ev.endTs - pr.ts < 3600) {
			rest.clear();
			pendTkr.clear();
			pendLock.clear();
			continue;
		}

		if (isTkr && !pendLock.has(b.conditionId)) {
			for (const hs of ["YES", "NO"] as const) {
				const hq =
					(hs === "YES"
						? ledger.yesInv.get(b.conditionId)
						: ledger.noInv.get(b.conditionId)) ?? 0;
				const basis = ledger.avgFifoBasis(b.conditionId, hs);
				if (hq >= 1 && basis !== null) {
					const opp: OutcomeSide = hs === "YES" ? "NO" : "YES";
					const estAsk = roundToTick(
						sidePx(pr.yesPrice, opp) + opts.halfSpread + opts.sweepSlip,
						b.tickSize,
						"ceil",
					);
					const estFee = computeTakerFeePerShare(estAsk, b.fd);
					if (
						estAsk > b.tickSize &&
						estAsk < 1 - b.tickSize &&
						basis + estAsk + estFee <= 0.97
					) {
						pendLock.set(b.conditionId, {
							held: hs,
							opp,
							sigTs: pr.ts,
							expTs: Math.min(ev.endTs - 3600, pr.ts + 3600),
						});
						break;
					}
				}
			}
		}

		if (arm === "ARM0_BP2a_NEG_CTRL") {
			const prev = bp2aLast.get(b.conditionId);
			if (
				(prev !== undefined && pr.ts - prev < 7200) ||
				pr.yesPrice < 0.08 ||
				pr.yesPrice > 0.92
			)
				continue;
			bp2aLast.set(b.conditionId, pr.ts);
			const yh = ledger.yesInv.get(b.conditionId) ?? 0;
			const nh = ledger.noInv.get(b.conditionId) ?? 0;
			if (yh - nh < 100 && !rest.has(key(b.conditionId, "BUY", "YES")))
				rest.set(key(b.conditionId, "BUY", "YES"), {
					cid: b.conditionId,
					side: "BUY",
					out: "YES",
					lim: roundToTick(pr.yesPrice - 0.02, b.tickSize, "floor"),
					sh: 25,
					placed: pr.ts,
					exp: pr.ts + 7200,
					tp: 0,
				});
			if (nh - yh < 100 && !rest.has(key(b.conditionId, "BUY", "NO")))
				rest.set(key(b.conditionId, "BUY", "NO"), {
					cid: b.conditionId,
					side: "BUY",
					out: "NO",
					lim: roundToTick(1 - pr.yesPrice - 0.02, b.tickSize, "floor"),
					sh: 25,
					placed: pr.ts,
					exp: pr.ts + 7200,
					tp: 0,
				});
			continue;
		}

		if (
			!ev.brackets.every((br) =>
				isBracketActiveAt(states.get(br.conditionId), pr.ts, maxLag),
			)
		)
			continue;
		const sumYes = ev.brackets.reduce(
			(s, br) => s + (states.get(br.conditionId)?.lastYes ?? 0),
			0,
		);
		if (sumYes <= 0) continue;
		const pY = st.lastYes;
		const pHatY = pY / sumYes;
		const ph = phHist.get(b.conditionId) ?? [];
		ph.push({ ts: pr.ts, y: pHatY });
		while (ph.length && pr.ts - (ph[0]?.ts ?? 0) > 10_800) ph.shift();
		phHist.set(b.conditionId, ph);
		if (sumYes > 0.97 && sumYes < 1.03) continue;
		const side: OutcomeSide = sumYes >= 1.03 ? "NO" : "YES";
		const pS = sidePx(pY, side);
		const pHS = sidePx(pHatY, side);
		const edge = pHS - pS;
		if (pS < 0.15 || pS > 0.85) continue;
		const heldQty =
			(side === "YES"
				? ledger.yesInv.get(b.conditionId)
				: ledger.noInv.get(b.conditionId)) ?? 0;

		if (isTkr) {
			if (edge < 0.04 || heldQty >= 1 || pendTkr.has(b.conditionId)) continue;
			if (arm === "ARM5_TAKER_SWEEP_MOMENTUM_MERGE_DIAG") {
				const old = ph.find((x) => pr.ts - x.ts >= 3600);
				if (!old || pHS - sidePx(old.y, side) < 0.04) continue;
			}
			const prev = lastTkr.get(b.conditionId);
			if (prev !== undefined && pr.ts - prev < 3600) continue;
			pendTkr.set(b.conditionId, {
				side,
				sigTs: pr.ts,
				expTs: Math.min(ev.endTs - 3600, pr.ts + 3600),
				sumYes,
			});
		} else {
			const bk = key(b.conditionId, "BUY", side);
			if (edge < 0.03 || heldQty >= 1 || rest.has(bk)) continue;
			const lim = roundToTick(
				Math.min(pS - b.tickSize, pHS - 0.03),
				b.tickSize,
				"floor",
			);
			if (lim <= b.tickSize || lim >= 1 - b.tickSize) continue;
			sySigs.push(sumYes);
			rest.set(bk, {
				cid: b.conditionId,
				side: "BUY",
				out: side,
				lim,
				sh: CLIP_USD / lim,
				placed: pr.ts,
				exp: pr.ts + 48 * 3600,
				tp: 0.1,
			});
		}
	}

	const res = ledger.settle(ev.endTs);
	return {
		eventId: ev.eventId,
		title: ev.title.slice(0, 56),
		category: ev.category,
		split: ev.split,
		arm,
		active: ledger.fills.length > 0,
		nBrackets: ev.brackets.length,
		nTrades: yesTr + noTr,
		yesTrades: yesTr,
		noTrades: noTr,
		costDeployedUsd: r2(ledger.costDeployedUsd),
		pnlUsd: r6(res.balanceSheetPnl),
		ret: res.roiPct,
		reconErr: res.reconErr,
		maxMarkoutIdErr: res.maxMarkoutIdErr,
		capitalDays: r2(res.capitalDays),
		makerCount: ledger.makerCount,
		takerCount: ledger.takerCount,
		makerShares: ledger.makerShares,
		takerShares: ledger.takerShares,
		makerNotional: ledger.makerNotional,
		takerNotional: ledger.takerNotional,
		buyMakerShares: ledger.buyMakerShares,
		buyTakerShares: ledger.buyTakerShares,
		sellMakerShares: ledger.sellMakerShares,
		sellTakerShares: ledger.sellTakerShares,
		totalFeesUsd: ledger.totalFeesUsd,
		mergeOps: ledger.mergeOps,
		mergedShares: ledger.mergedShares,
		fills: ledger.fills,
		sumYesSignals: sySigs,
		m60sAvailableCount: m60Ok,
		m1hAvailableCount: m1hOk,
	};
}

export type EventSimOutcome = ReturnType<typeof simulateEventArm>;

export function summarizeArmOutcomes(
	arm: ArmName,
	outcomes: readonly EventSimOutcome[],
	nTrials = PRE_REGISTERED_TRIALS,
) {
	const active = outcomes.filter((o) => o.active);
	const rets = active.map((o) => o.ret);
	const pnls = active.map((o) => o.pnlUsd).sort((a, b) => b - a);
	const sd = stddev(rets);
	const mu = mean(rets);
	const tEv =
		rets.length >= 2 && sd > 0 ? mu / (sd / Math.sqrt(rets.length)) : 0;
	const fills = outcomes.flatMap((o) => o.fills);
	const sy = outcomes.flatMap((o) => o.sumYesSignals);
	const shW = (fn: (f: JournalFill) => number | null) => {
		let num = 0;
		let den = 0;
		for (const f of fills) {
			const v = fn(f);
			if (v !== null) {
				num += v * f.shares;
				den += f.shares;
			}
		}
		return den > 0 ? r2(num / den) : null;
	};
	const sumField = (fn: (o: EventSimOutcome) => number) =>
		outcomes.reduce((s, o) => s + fn(o), 0);
	return {
		arm,
		execTag: isTakerArmName(arm) ? TAKER_DIAG_TAG : MAKER_ONLY_TAG,
		nEventsCurated: outcomes.length,
		nActiveEvents: active.length,
		nTrades: sumField((o) => o.nTrades),
		yesTrades: sumField((o) => o.yesTrades),
		noTrades: sumField((o) => o.noTrades),
		medSumYesSignal: sy.length ? r4(median(sy)) : null,
		meanEvRetPct: r2(mu * 100),
		sdEvRetPct: r2(sd * 100),
		tEv: r2(tEv),
		tBonf: rets.length >= 3 ? tBonfCrit(rets.length - 1, nTrials) : null,
		dsr: computeDeflatedSharpe(rets, nTrials),
		n95: mu > 0 && sd > 0 ? n95Required(sd, mu) : null,
		nStar80Power:
			sd > 0 ? Math.ceil(((2 + 0.84) * sd) / R_MIN_POWER) ** 2 : null,
		totalPnlUsd: r2(pnls.reduce((a, b) => a + b, 0)),
		exTop3Usd: r2(pnls.slice(3).reduce((a, b) => a + b, 0)),
		exTop5Usd: r2(pnls.slice(5).reduce((a, b) => a + b, 0)),
		worstEventLossUsd: r2(pnls.at(-1) ?? 0),
		capitalDays: r2(sumField((o) => o.capitalDays)),
		fiveTermMarkout: {
			t1HalfSpreadC: shW((f) => f.t1HalfSpreadC),
			t2IncentivesC: shW((f) => f.t2IncentivesC),
			t3Tox60sC: shW((f) => f.t3Tox60sC),
			t3Tox1hC: shW((f) => f.t3Tox1hC),
			t4Macro1hC: shW((f) => f.t4Macro1hC),
			t5FeeC: shW((f) => f.t5FeeC),
			mSettleNetC: shW((f) => f.netSettleC),
			m60sAvailCount: sumField((o) => o.m60sAvailableCount),
			m1hAvailCount: sumField((o) => o.m1hAvailableCount),
			nFills: fills.length,
			identityMaxErrC: r6(
				outcomes.reduce((m, o) => Math.max(m, o.maxMarkoutIdErr), 0),
			),
		},
		makerStats: computeMakerStats({
			makerCount: sumField((o) => o.makerCount),
			takerCount: sumField((o) => o.takerCount),
			makerShares: sumField((o) => o.makerShares),
			takerShares: sumField((o) => o.takerShares),
			makerNotional: sumField((o) => o.makerNotional),
			takerNotional: sumField((o) => o.takerNotional),
			buyMakerShares: sumField((o) => o.buyMakerShares),
			buyTakerShares: sumField((o) => o.buyTakerShares),
			sellMakerShares: sumField((o) => o.sellMakerShares),
			sellTakerShares: sumField((o) => o.sellTakerShares),
			totalFeesUsd: sumField((o) => o.totalFeesUsd),
			mergeOps: sumField((o) => o.mergeOps),
			mergedShares: sumField((o) => o.mergedShares),
		}),
		reconMaxErrUsd: r6(outcomes.reduce((m, o) => Math.max(m, o.reconErr), 0)),
	};
}

export function evaluateArmVerdict(
	s: ReturnType<typeof summarizeArmOutcomes>,
	bp2aRet: number,
) {
	const beatsBp2a = s.meanEvRetPct > bp2aRet;
	if (s.execTag === TAKER_DIAG_TAG)
		return {
			verdict:
				s.nActiveEvents < 20
					? ("UNPROVEN" as const)
					: ("DIAGNOSTIC_TAKER_BLOCKED_ON_PROD" as const),
			liveCapitalGate: "BLOCK RELEASE" as const,
			beatsBp2a,
			execTag: TAKER_DIAG_TAG,
			reason: "Taker sweep pays live fd fee; blocked on prod.",
		};
	if (s.nActiveEvents < 20 || s.nTrades < 20)
		return {
			verdict: "UNPROVEN" as const,
			liveCapitalGate: "BLOCK RELEASE" as const,
			beatsBp2a,
			execTag: MAKER_ONLY_TAG,
			reason: `Underpowered OOS (nAct=${s.nActiveEvents}, nTr=${s.nTrades}).`,
		};
	const clears =
		s.meanEvRetPct > 0 &&
		s.tBonf !== null &&
		s.tEv >= Math.max(2, s.tBonf) &&
		(s.dsr ?? 0) >= 0.95 &&
		s.exTop3Usd > 0 &&
		beatsBp2a;
	return {
		verdict: clears
			? ("PASS_PAPER_GATE" as const)
			: ("BASELINE_REJECTED" as const),
		liveCapitalGate: "BLOCK RELEASE" as const,
		beatsBp2a,
		execTag: MAKER_ONLY_TAG,
		reason: clears
			? `Cleared Bonf (${s.tEv}>=${s.tBonf}), DSR=${s.dsr}, exT3=$${s.exTop3Usd}.`
			: `Failed gate (ret=${s.meanEvRetPct}%, t=${s.tEv}/${s.tBonf}, DSR=${s.dsr}, exT3=$${s.exTop3Usd}).`,
	};
}

async function fetchConditionTradesV2(
	cid: string,
	maxPages: number,
	cacheDir: string,
): Promise<{ prints: TradeTapePrint[]; truncated: boolean }> {
	type Row = {
		token_id?: string;
		outcome_index?: number;
		price?: number | string;
		size?: number | string;
		side?: string;
		timestamp?: number;
		transaction_hash?: string;
	};
	const raw: Row[] = [];
	let cursor: string | null = null;
	let truncated = false;
	for (let p = 0; p < maxPages; p++) {
		const qs = new URLSearchParams({
			condition: cid,
			taker_only: "true",
			limit: "500",
		});
		if (cursor) qs.set("cursor", cursor);
		try {
			const res = await cachedFetchJson<{
				data?: Row[];
				pagination?: { next_cursor?: string | null };
			}>(`https://data-api.polymarket.com/v2/trades?${qs}`, {
				namespace: "cond-trades-v2",
				ttlMs: 86_400_000,
				maxRetries: 2,
				cacheDir,
			});
			raw.push(...(Array.isArray(res?.data) ? res.data : []));
			cursor = res?.pagination?.next_cursor ?? null;
			if (!cursor) break;
			if (p === maxPages - 1) truncated = true;
		} catch {
			break;
		}
	}
	const dedup = new Map<string, TradeTapePrint>();
	for (const r of raw) {
		const oi = Number(r.outcome_index ?? 0) === 1 ? 1 : 0;
		const px = Number(r.price ?? 0);
		const sz = Number(r.size ?? 0);
		const ts = Number(r.timestamp ?? 0);
		if (
			!Number.isFinite(px) ||
			!Number.isFinite(sz) ||
			!Number.isFinite(ts) ||
			px <= 0 ||
			px >= 1 ||
			sz <= 0 ||
			ts <= 0
		)
			continue;
		const side: "BUY" | "SELL" =
			String(r.side ?? "BUY").toUpperCase() === "SELL" ? "SELL" : "BUY";
		const tx = String(r.transaction_hash ?? "");
		const tok = String(r.token_id ?? "");
		dedup.set(`${tx}|${tok}|${ts}|${px}|${sz}|${side}`, {
			ts: Math.floor(ts),
			conditionId: cid,
			tokenId: tok,
			outcomeIndex: oi,
			price: px,
			yesPrice: oi === 0 ? px : 1 - px,
			size: sz,
			side,
			txHash: tx,
		});
	}
	return { prints: [...dedup.values()].sort((a, b) => a.ts - b.ts), truncated };
}

function medianDtSec(pts: readonly PriceHistoryPoint[]): number | null {
	if (pts.length < 4) return null;
	const dts = pts
		.slice(1)
		.map((p, i) => p.timestamp - (pts[i]?.timestamp ?? 0))
		.filter((d) => d > 0);
	return dts.length ? median(dts) : null;
}

async function runLiveL2WsShadow(
	tokToEv: Map<string, string>,
	evBrCount: Map<string, number>,
	wsSec: number,
) {
	const tokens = [...tokToEv.keys()];
	if (wsSec <= 0 || !tokens.length || typeof WebSocket === "undefined") {
		return {
			enabled: false,
			wsSec: 0,
			tokensSubscribed: 0,
			wsFrames: 0,
			priceChangeCount: 0,
			lastTradePrintCount: 0,
			simplexDislocationCount: 0,
			pivot1PassiveTriggerCount: 0,
			pivot1TradeThroughFillCount: 0,
			maxSumYesObserved: null as number | null,
			minSumYesObserved: null as number | null,
		};
	}
	const bbo = new Map<string, [number, number]>();
	const bids = new Map<string, { side: OutcomeSide; lim: number }>();
	const evToks = new Map<string, string[]>();
	for (const [t, e] of tokToEv) evToks.set(e, [...(evToks.get(e) ?? []), t]);
	let wsFrames = 0;
	let pcCnt = 0;
	let ltCnt = 0;
	let disloc = 0;
	let trig = 0;
	let fills = 0;
	let maxS: number | null = null;
	let minS: number | null = null;
	const endMs = Date.now() + wsSec * 1000;
	await new Promise<void>((done) => {
		const ws = new WebSocket(WS_URL);
		let closed = false;
		const stop = () => {
			if (closed) return;
			closed = true;
			clearInterval(tm);
			try {
				ws.close();
			} catch {}
			done();
		};
		const tm = setInterval(() => {
			if (Date.now() >= endMs) stop();
		}, 1000);
		ws.onopen = () =>
			ws.send(JSON.stringify({ assets_ids: tokens, type: "market" }));
		ws.onerror = stop;
		ws.onclose = stop;
		ws.onmessage = (ev) => {
			try {
				const raw = JSON.parse(String(ev.data)) as unknown;
				for (const item of Array.isArray(raw) ? raw : [raw]) {
					if (!item || typeof item !== "object") continue;
					const m = item as Record<string, unknown>;
					wsFrames += 1;
					const aid = String(m.asset_id ?? "");
					if (m.event_type === "book" && aid) {
						const bs = ((m.bids as Array<{ price?: string }>) ?? []).map((x) =>
							Number(x.price ?? 0),
						);
						const as = ((m.asks as Array<{ price?: string }>) ?? []).map((x) =>
							Number(x.price ?? 1),
						);
						const bb = Math.max(...bs, 0);
						const ba = Math.min(...as, 1);
						if (bb > 0 && ba < 1 && bb < ba) bbo.set(aid, [bb, ba]);
					} else if (m.event_type === "price_change") {
						pcCnt += 1;
						for (const pc of (m.price_changes as Array<
							Record<string, unknown>
						>) ?? []) {
							const id = String(pc.asset_id ?? "");
							const bb = Number(pc.best_bid ?? 0);
							const ba = Number(pc.best_ask ?? 0);
							if (id && bb > 0 && ba > 0 && bb < ba) bbo.set(id, [bb, ba]);
						}
					} else if (m.event_type === "last_trade_price" && aid) {
						ltCnt += 1;
						const px = Number(m.price ?? 0);
						const rb = bids.get(aid);
						if (
							rb &&
							px > 0 &&
							px < 1 &&
							sidePx(px, rb.side) < rb.lim - 0.001
						) {
							fills += 1;
							bids.delete(aid);
						}
					}
					const eid = aid ? tokToEv.get(aid) : undefined;
					const et = eid ? (evToks.get(eid) ?? []) : [];
					if (
						eid &&
						et.length === (evBrCount.get(eid) ?? et.length) &&
						et.every((t) => bbo.has(t))
					) {
						const sy = et.reduce((s, t) => {
							const q = bbo.get(t) as [number, number];
							return s + (q[0] + q[1]) / 2;
						}, 0);
						maxS = maxS === null ? sy : Math.max(maxS, sy);
						minS = minS === null ? sy : Math.min(minS, sy);
						if (sy >= 1.03 || sy <= 0.97) {
							disloc += 1;
							const side: OutcomeSide = sy >= 1.03 ? "NO" : "YES";
							for (const t of et) {
								const q = bbo.get(t) as [number, number];
								const pY = (q[0] + q[1]) / 2;
								const pS = sidePx(pY, side);
								const pHS = sidePx(pY / sy, side);
								if (
									pS >= 0.15 &&
									pS <= 0.85 &&
									pHS - pS >= 0.03 &&
									!bids.has(t)
								) {
									trig += 1;
									bids.set(t, {
										side,
										lim: roundToTick(Math.min(pS - 0.01, pHS - 0.03)),
									});
								}
							}
						}
					}
				}
			} catch {}
		};
	});
	return {
		enabled: true,
		wsSec,
		tokensSubscribed: tokens.length,
		wsFrames,
		priceChangeCount: pcCnt,
		lastTradePrintCount: ltCnt,
		simplexDislocationCount: disloc,
		pivot1PassiveTriggerCount: trig,
		pivot1TradeThroughFillCount: fills,
		maxSumYesObserved: maxS !== null ? r4(maxS) : null,
		minSumYesObserved: minS !== null ? r4(minS) : null,
	};
}

function filterAndDedupe(
	evMap: Map<string, NegRiskEventLike>,
	resolved: boolean,
) {
	const rej = mkRej();
	const raw: Array<{
		ev: NegRiskEventLike;
		brackets: NegRiskMarketLike[];
		endTs: number;
		vol: number;
		fam: string;
	}> = [];
	for (const ev of evMap.values()) {
		const ex = isExcludedNonTargetEvent(ev);
		if (ex.excluded) {
			if (ex.reason === "tweet") rej.tweetRejected += 1;
			else rej.otherExcluded += 1;
			continue;
		}
		const v = validateCompleteNegRiskPartition(ev, resolved);
		if (!v.ok) {
			if (v.reason === "augmented") rej.augmentedSkipped += 1;
			else if (v.reason === "ambiguous") rej.ambiguousSkipped += 1;
			else if (v.reason === "void") rej.voidsSkipped += 1;
			else if (v.reason === "non_unit_settle") rej.nonUnitSettleSkipped += 1;
			else rej.incompleteSkipped += 1;
			continue;
		}
		const endTs = toTs(ev.endDate || ev.closedTime);
		const vol = v.brackets.reduce(
			(s, m) => s + Number(m.volumeNum ?? m.volume ?? 0),
			0,
		);
		if (resolved && (!endTs || vol < 500)) {
			rej.incompleteSkipped += 1;
			continue;
		}
		raw.push({
			ev,
			brackets: v.brackets,
			endTs,
			vol,
			fam: normalizeEventFamilyKey(ev),
		});
	}
	raw.sort(
		(a, b) =>
			a.brackets.length - b.brackets.length ||
			b.vol - a.vol ||
			b.endTs - a.endTs,
	);
	const seen = new Set<string>();
	let familyDupesSkipped = 0;
	const cands = raw.filter((c) => {
		if (seen.has(c.fam)) {
			familyDupesSkipped += 1;
			return false;
		}
		seen.add(c.fam);
		return true;
	});
	return { rej, cands, familyDupesSkipped };
}

async function runLiveL2Pillar(
	liveCap: number,
	wsSec: number,
	cacheDir: string,
	deadlineMs: number,
) {
	const r2CoverageGap: Array<Record<string, unknown>> = [];
	for (const rec of PREVIEW_R2_INVENTORY_AUDIT.recordedSlugs) {
		if (Date.now() > deadlineMs) break;
		const res = await cachedFetchJson<NegRiskEventLike[]>(
			`https://gamma-api.polymarket.com/events?slug=${encodeURIComponent(rec.slug)}`,
			{ namespace: "gamma-r2-slug", ttlMs: 3_600_000, maxRetries: 2, cacheDir },
		).catch(() => [] as NegRiskEventLike[]);
		const ev = Array.isArray(res) ? res[0] : undefined;
		const full = ev?.markets?.length ?? null;
		r2CoverageGap.push({
			slug: rec.slug,
			recordedLegs: rec.recordedLegs,
			fullGammaBrackets: full,
			negRiskAugmented: ev?.negRiskAugmented ?? null,
			closed: ev?.closed ?? null,
			completePartitionInR2: full !== null ? rec.recordedLegs >= full : false,
		});
	}
	const tags = [
		"politics",
		"economy",
		"finance",
		"tech",
		"pop-culture",
		"business",
		"culture",
		"elections",
	];
	const evMap = new Map<string, NegRiskEventLike>();
	const urls = [
		...[0, 100, 200].map(
			(o) =>
				`https://gamma-api.polymarket.com/events?active=true&closed=false&exclude_tag_id=1&limit=100&offset=${o}&order=volume24hr&ascending=false`,
		),
		...tags.map(
			(t) =>
				`https://gamma-api.polymarket.com/events?active=true&closed=false&tag_slug=${encodeURIComponent(t)}&limit=100&order=volume24hr&ascending=false`,
		),
	];
	for (const url of urls) {
		if (Date.now() > deadlineMs - 15_000) break;
		const batch = await cachedFetchJson<NegRiskEventLike[]>(url, {
			namespace: "gamma-active-nr",
			ttlMs: 300_000,
			maxRetries: 2,
			cacheDir,
		}).catch(() => [] as NegRiskEventLike[]);
		if (Array.isArray(batch))
			for (const ev of batch) {
				const id = String(ev.id ?? "");
				if (id && !evMap.has(id)) evMap.set(id, ev);
			}
	}
	const { rej, cands, familyDupesSkipped } = filterAndDedupe(evMap, false);

	const events: Array<Record<string, unknown>> = [];
	const spreadsAll: number[] = [];
	const sw250: number[] = [];
	const sw1000: number[] = [];
	const sw1632: number[] = [];
	const fdsAll: number[] = [];
	const wsTok = new Map<string, string>();
	const wsCnt = new Map<string, number>();
	let wsEv = 0;
	let quotedComplete = 0;
	let quotedPivot1 = 0;
	let unquotedStale = 0;

	for (const c of cands) {
		if (
			events.length >= liveCap ||
			Date.now() > deadlineMs - wsSec * 1000 - 10_000
		)
			break;
		const eid = String(c.ev.id ?? "");
		const title = String(c.ev.title ?? eid);
		let twoSided = 0;
		let unquoted = 0;
		let syB = 0;
		let syA = 0;
		let syM = 0;
		let snB = 0;
		let snA = 0;
		let syB25 = 0;
		let syA25 = 0;
		let snA25 = 0;
		let d25Ok = true;
		const ticks: number[] = [];
		const sps: number[] = [];
		const fdSet = new Set<number>();
		const t5A: number[] = [];
		const t5B: number[] = [];
		const yToks: string[] = [];
		for (const m of c.brackets) {
			const [yTok, nTok] = parseJsonArray<string>(m.clobTokenIds) as [
				string,
				string,
			];
			const [yb, nb, cm] = await Promise.all([
				getBook(yTok, 30_000, true, cacheDir),
				getBook(nTok, 30_000, true, cacheDir),
				getClobMarket(m.conditionId as string, 3_600_000, cacheDir),
			]);
			const fdR = validFd(cm?.fd)?.r ?? 0;
			fdSet.add(fdR);
			fdsAll.push(fdR);
			ticks.push(cm?.mts && cm.mts > 0 ? cm.mts : 0.01);
			yToks.push(yTok);
			if (
				yb &&
				nb &&
				yb.bestBid !== null &&
				yb.bestAsk !== null &&
				nb.bestBid !== null &&
				nb.bestAsk !== null &&
				yb.bestBid > 0 &&
				yb.bestAsk < 1 &&
				yb.bestBid < yb.bestAsk &&
				yb.totalAskSharesTop5 > 0 &&
				yb.totalBidSharesTop5 > 0
			) {
				twoSided += 1;
				const spC = (yb.bestAsk - yb.bestBid) * 100;
				sps.push(spC);
				spreadsAll.push(spC);
				syB += yb.bestBid;
				syA += yb.bestAsk;
				syM += (yb.bestBid + yb.bestAsk) / 2;
				snB += nb.bestBid;
				snA += nb.bestAsk;
				t5A.push(yb.totalAskSharesTop5);
				t5B.push(yb.totalBidSharesTop5);
				const slip = (bk: NormalizedBook, q: number, out: number[]) => {
					const v = walkBookVwap(bk.asks, q);
					if (v !== null && bk.bestAsk !== null)
						out.push((v - bk.bestAsk) * 100);
				};
				slip(yb, 250, sw250);
				slip(yb, 1000, sw1000);
				slip(yb, 1632, sw1632);
				const yb25 = walkBookVwap(yb.bids, 25);
				const ya25 = walkBookVwap(yb.asks, 25);
				const na25 = walkBookVwap(nb.asks, 25);
				if (yb25 !== null && ya25 !== null && na25 !== null) {
					syB25 += yb25;
					syA25 += ya25;
					snA25 += na25;
				} else d25Ok = false;
			} else {
				unquoted += 1;
				d25Ok = false;
			}
		}
		const allQ = twoSided === c.brackets.length;
		if (allQ) {
			quotedComplete += 1;
			if (syM >= 1.03 || syM <= 0.97) quotedPivot1 += 1;
			if (wsEv < 12 && wsTok.size + yToks.length <= 120) {
				for (const t of yToks) wsTok.set(t, eid);
				wsCnt.set(eid, c.brackets.length);
				wsEv += 1;
			}
		} else unquotedStale += 1;
		events.push({
			eventId: eid,
			title: title.slice(0, 48),
			cat: classifyNonTweetCategory(`${title} ${c.ev.slug ?? ""}`),
			nBr: c.brackets.length,
			quoted: twoSided,
			unquoted,
			medTick: ticks.length ? median(ticks) : 0.01,
			fdRates: [...fdSet],
			sumYBid: allQ ? r4(syB) : null,
			sumYAsk: allQ ? r4(syA) : null,
			sumYMid: allQ ? r4(syM) : null,
			sumNBid: allQ ? r4(snB) : null,
			sumNAsk: allQ ? r4(snA) : null,
			sumYBid25: d25Ok ? r4(syB25) : null,
			sumYAsk25: d25Ok ? r4(syA25) : null,
			sumNAsk25: d25Ok ? r4(snA25) : null,
			medSpreadC: sps.length ? r2(median(sps)) : null,
			medTop5AskSh: t5A.length ? r2(median(t5A)) : null,
			medTop5BidSh: t5B.length ? r2(median(t5B)) : null,
			pivot1Trigger: allQ && (syM >= 1.03 || syM <= 0.97),
		});
	}
	const wsShadow = await runLiveL2WsShadow(wsTok, wsCnt, wsSec);
	const medSp = spreadsAll.length ? median(spreadsAll) : 2.0;
	const medSw = sw250.length ? median(sw250) : 1.0;
	return {
		previewR2Inventory: PREVIEW_R2_INVENTORY_AUDIT,
		r2CoverageGap,
		discoveryScanned: evMap.size,
		rejections: rej,
		eventsAudited: events.length,
		uniqueFamilies: new Set(
			events.map((e) =>
				normalizeEventFamilyKey({ title: String(e.title ?? "") }),
			),
		).size,
		familyDupesSkipped,
		quotedCompleteEvents: quotedComplete,
		unquotedOrStaleEvents: unquotedStale,
		pivot1TriggeredOnQuotedComplete: quotedPivot1,
		medianSpreadC: r2(medSp),
		p75SpreadC: spreadsAll.length ? r2(quantile(spreadsAll, 0.75)) : null,
		sweepSlippageC: {
			q250MedC: sw250.length ? r2(median(sw250)) : null,
			q1000MedC: sw1000.length ? r2(median(sw1000)) : null,
			q1632MedC: sw1632.length ? r2(median(sw1632)) : null,
			q250Samples: sw250.length,
			q1632Samples: sw1632.length,
		},
		fdRateDistribution: Object.fromEntries(
			[...new Set(fdsAll)]
				.sort((a, b) => a - b)
				.map((r) => [String(r), fdsAll.filter((x) => x === r).length]),
		),
		calibratedHalfSpreadC: r2(Math.min(5, Math.max(0.5, medSp / 2))),
		calibratedSweepSlipC: r2(Math.min(5, Math.max(0.5, medSw))),
		wsShadow,
		events,
	};
}

async function runReplayPillar(
	maxResolved: number,
	lookbackDays: number,
	hsC: number,
	slipC: number,
	cacheDir: string,
	deadlineMs: number,
) {
	const nowSec = Math.floor(Date.now() / 1000);
	const nowIso = new Date(nowSec * 1000).toISOString();
	const minIso = new Date(
		(nowSec - lookbackDays * 86_400) * 1000,
	).toISOString();
	const tags = [
		"politics",
		"economy",
		"finance",
		"tech",
		"pop-culture",
		"business",
		"culture",
		"world",
		"science",
		"elections",
		"awards",
	];
	const queries: Array<{ tag?: string; order: string; off: number }> = [
		...[0, 100, 200, 300, 400, 500].flatMap((off) => [
			{ order: "endDate", off },
			{ order: "volume", off },
		]),
		...tags.flatMap((tag) =>
			[0, 100, 200].flatMap((off) => [
				{ tag, order: "endDate", off },
				{ tag, order: "volume", off },
			]),
		),
	];
	const evMap = new Map<string, NegRiskEventLike>();
	for (const q of queries) {
		if (Date.now() > deadlineMs - 240_000) break;
		const tqs = q.tag ? `tag_slug=${encodeURIComponent(q.tag)}&` : "";
		const batch = await cachedFetchJson<NegRiskEventLike[]>(
			`https://gamma-api.polymarket.com/events?${tqs}closed=true&end_date_max=${encodeURIComponent(nowIso)}&end_date_min=${encodeURIComponent(minIso)}&order=${q.order}&ascending=false&limit=100&offset=${q.off}`,
			{
				namespace: `gm-closed-${q.tag ?? "all"}-${q.order}`,
				ttlMs: 3_600_000,
				maxRetries: 2,
				cacheDir,
			},
		).catch(() => [] as NegRiskEventLike[]);
		if (Array.isArray(batch))
			for (const ev of batch) {
				const id = String(ev.id ?? "");
				if (id && !evMap.has(id)) evMap.set(id, ev);
			}
	}
	const { rej, cands, familyDupesSkipped } = filterAndDedupe(evMap, true);

	const loaded: ReplayEvent[] = [];
	let fdFallback = 0;
	let fdZeroLive = 0;
	let truncBrs = 0;
	let totBrs = 0;
	let trap1Hist = 0;
	let tweetsLoaded = 0;
	for (const c of cands) {
		if (loaded.length >= maxResolved || Date.now() > deadlineMs - 25_000) break;
		const brackets: ReplayBracket[] = [];
		let ok = true;
		let totP = 0;
		for (const m of c.brackets) {
			if (Date.now() > deadlineMs - 20_000) {
				ok = false;
				break;
			}
			const cid = m.conditionId as string;
			const [yTok, nTok] = parseJsonArray<string>(m.clobTokenIds) as [
				string,
				string,
			];
			const ops = parseJsonArray<string>(m.outcomePrices).map(Number);
			const endTs = toTs(m.endDate || c.ev.endDate || m.closedTime) || c.endTs;
			const [cm, tr, hRaw] = await Promise.all([
				getClobMarket(cid, 86_400_000, cacheDir),
				fetchConditionTradesV2(cid, 3, cacheDir),
				getPriceHistory(
					yTok,
					endTs - 14 * 86_400,
					endTs,
					300,
					86_400_000,
					cacheDir,
				).catch(() => [] as PriceHistoryPoint[]),
			]);
			const dt = medianDtSec(hRaw);
			const hist = dt !== null && dt <= 900 ? hRaw : [];
			if (hRaw.length && !hist.length) trap1Hist += 1;
			let fd: FeeDescriptor | null = null;
			let fdOk = false;
			if (cm) {
				if (cm.fd == null) {
					fdZeroLive += 1;
					fdOk = true;
				} else {
					const pf = validFd(cm.fd);
					if (pf) {
						fd = pf;
						fdOk = true;
					} else {
						fd = FALLBACK_FD;
						fdFallback += 1;
					}
				}
			} else {
				fd = FALLBACK_FD;
				fdFallback += 1;
			}
			if (tr.truncated) truncBrs += 1;
			totP += tr.prints.length;
			brackets.push({
				conditionId: cid,
				title: String(m.question ?? m.slug ?? cid),
				yesTokenId: yTok,
				noTokenId: nTok,
				settleYes: ops[0] === 1 ? 1 : 0,
				tickSize: cm?.mts && cm.mts > 0 ? cm.mts : 0.01,
				fd,
				fdLiveVerified: fdOk,
				endTs,
				prints: tr.prints,
				tradesTruncated: tr.truncated,
				historyPts: hist,
				historyMedianDtSec: dt,
			});
		}
		if (
			!ok ||
			brackets.length !== c.brackets.length ||
			totP < 10 ||
			brackets.reduce((s, b) => s + b.settleYes, 0) !== 1
		)
			continue;
		if (isTweetOrMentionsEvent(c.ev)) tweetsLoaded += 1;
		totBrs += brackets.length;
		const title = String(c.ev.title ?? c.ev.id ?? "");
		loaded.push({
			eventId: String(c.ev.id ?? c.ev.slug ?? ""),
			slug: String(c.ev.slug ?? c.ev.id ?? ""),
			title,
			category: classifyNonTweetCategory(`${title} ${c.ev.slug ?? ""}`),
			endTs: c.endTs,
			split: "DEV",
			brackets,
		});
	}
	loaded.sort((a, b) => a.endTs - b.endTs);
	const nEv = loaded.length;
	const iDev = Math.floor(nEv * 0.5);
	const iVal = Math.floor(nEv * 0.75);
	loaded.forEach((ev, i) => {
		ev.split = i < iDev ? "DEV" : i < iVal ? "VAL" : "HOLDOUT";
	});
	const armsList: ArmName[] = [
		"ARM0_BP2a_NEG_CTRL",
		"ARM1_PIVOT1_MAKER_SWING_10C",
		"ARM2_PIVOT1_STRICT_L2_SYNC",
		"ARM3_PIVOT1_HOLD_ABLATION",
		"ARM4_TAKER_SWEEP_SELL_MERGE_DIAG",
		"ARM5_TAKER_SWEEP_MOMENTUM_MERGE_DIAG",
	];
	const opts: SimOptions = {
		halfSpread: hsC / 100,
		sweepSlip: slipC / 100,
		minPrintShares: 25,
	};
	const armSums: Record<string, Record<string, unknown>> = {};
	const oosMap = {} as Record<ArmName, ReturnType<typeof summarizeArmOutcomes>>;
	for (const arm of armsList) {
		const res = loaded.map((ev) => simulateEventArm(ev, arm, opts));
		const oos = summarizeArmOutcomes(
			arm,
			res.filter((o) => o.split !== "DEV"),
		);
		oosMap[arm] = oos;
		armSums[arm] = {
			DEV: summarizeArmOutcomes(
				arm,
				res.filter((o) => o.split === "DEV"),
			),
			VAL: summarizeArmOutcomes(
				arm,
				res.filter((o) => o.split === "VAL"),
			),
			HOLDOUT: summarizeArmOutcomes(
				arm,
				res.filter((o) => o.split === "HOLDOUT"),
			),
			OOS_POOLED: oos,
			ALL: summarizeArmOutcomes(arm, res),
		};
	}
	const bp2a = oosMap.ARM0_BP2a_NEG_CTRL.meanEvRetPct;
	const verdicts = Object.fromEntries(
		armsList.map((a) => [a, evaluateArmVerdict(oosMap[a], bp2a)]),
	);
	const cats: Record<string, number> = {};
	for (const ev of loaded) cats[ev.category] = (cats[ev.category] ?? 0) + 1;
	const a1 = oosMap.ARM1_PIVOT1_MAKER_SWING_10C.fiveTermMarkout;
	const a4 = oosMap.ARM4_TAKER_SWEEP_SELL_MERGE_DIAG.fiveTermMarkout;
	return {
		discoveryScanned: evMap.size,
		rejections: rej,
		resolvedEventsLoaded: nEv,
		uniqueFamiliesLoaded: new Set(loaded.map((e) => normalizeEventFamilyKey(e)))
			.size,
		oosEventsCurated: nEv - iDev,
		oosUniqueFamilies: new Set(
			loaded.slice(iDev).map((e) => normalizeEventFamilyKey(e)),
		).size,
		familyDupesSkipped,
		tweetEventsLoaded: tweetsLoaded,
		totalBracketsLoaded: totBrs,
		truncatedBrackets: truncBrs,
		trap1RejectedHist: trap1Hist,
		fdZeroLiveCount: fdZeroLive,
		fdFallbackCount: fdFallback,
		categoryCounts: cats,
		splits: { DEV: iDev, VAL: iVal - iDev, HOLDOUT: nEv - iVal },
		calibratedSimParams: {
			l2HalfSpreadC: hsC,
			l2SweepSlipC: slipC,
			minPrintSharesStrict: 25,
		},
		liveCapitalGate: "BLOCK RELEASE",
		arms: armSums,
		verdicts,
		e0CounterpartyEcology: {
			q1WhoIsOnOtherSide:
				"Slow retail trading individual non-tweet NegRisk brackets at stale prices without checking sum(YES)=1 parity.",
			q2WhyNegativeEvAccepted: `Single-bracket framing/impatience; ARM1 T1=${a1.t1HalfSpreadC ?? "n/a"}c vs T3_1h=${a1.t3Tox1hC ?? "n/a"}c and T4=${a1.t4Macro1hC ?? "n/a"}c; ARM4 paid T5=${a4.t5FeeC ?? "n/a"}c live fd fees.`,
			q3WhyFasterDesksLeaveIt:
				"Small bracket capacity ($100-$1K clips) and multi-day capital lockup; complete non-tweet overround triggers are rarer than unquoted 0.50 tweet-count mirages.",
		},
		sampleOosEvents: loaded
			.filter((e) => e.split !== "DEV")
			.slice(0, 28)
			.map((e) => ({
				id: e.eventId,
				split: e.split,
				cat: e.category,
				nBr: e.brackets.length,
				prints: e.brackets.reduce((s, b) => s + b.prints.length, 0),
				trunc: e.brackets.filter((b) => b.tradesTruncated).length,
				title: e.title.slice(0, 44),
			})),
	};
}

async function main() {
	const t0 = Date.now();
	const argv = process.argv.slice(2);
	const mode = parseCliFlag(argv, "--mode") ?? "full";
	const liveCap = Number(parseCliFlag(argv, "--live-events") ?? 25);
	const wsSec = Number(parseCliFlag(argv, "--ws-sec") ?? 90);
	const maxResolved = Number(parseCliFlag(argv, "--max-resolved-events") ?? 56);
	const lookback = Number(parseCliFlag(argv, "--lookback-days") ?? 365);
	const softDeadlineS = Number(parseCliFlag(argv, "--soft-deadline-s") ?? 760);
	const oHs = parseCliFlag(argv, "--l2-half-spread-c");
	const oSlip = parseCliFlag(argv, "--l2-sweep-slip-c");
	const base =
		process.env.POLY_RESEARCH_OUT_DIR ?? resolve(process.cwd(), ".context/tmp");
	const cacheDir = resolve(
		parseCliFlag(argv, "--cache-dir") ?? join(base, "cache-nr-nontweet"),
	);
	const deadlineMs = t0 + softDeadlineS * 1000;
	const liveL2 =
		mode === "live-l2" || mode === "full"
			? await runLiveL2Pillar(
					liveCap,
					wsSec,
					cacheDir,
					mode === "live-l2" ? deadlineMs : t0 + softDeadlineS * 400,
				)
			: null;
	const hsC =
		oHs !== undefined ? Number(oHs) : (liveL2?.calibratedHalfSpreadC ?? 1);
	const slipC =
		oSlip !== undefined ? Number(oSlip) : (liveL2?.calibratedSweepSlipC ?? 1);
	const replay =
		mode === "replay" || mode === "full"
			? await runReplayPillar(
					maxResolved,
					lookback,
					hsC,
					slipC,
					cacheDir,
					deadlineMs,
				)
			: null;
	const report = {
		meta: {
			generatedAt: new Date().toISOString(),
			mode,
			elapsedSec: r2((Date.now() - t0) / 1000),
			preRegisteredTrials: PRE_REGISTERED_TRIALS,
			lockboxTouched: false,
			liveCapitalGate: "BLOCK RELEASE",
		},
		liveL2,
		replay,
	};
	let raw = JSON.stringify(report);
	if (raw.length > 80_000 && report.liveL2) {
		report.liveL2.events = report.liveL2.events.slice(0, 20);
		raw = JSON.stringify(report);
	}
	if (raw.length > 80_000 && report.replay) {
		report.replay.sampleOosEvents = report.replay.sampleOosEvents.slice(0, 20);
		raw = JSON.stringify(report);
	}
	if (process.env.POLY_RESEARCH_RESULT_FILE)
		writeFileSync(process.env.POLY_RESEARCH_RESULT_FILE, raw);
	const outRaw = parseCliFlag(argv, "--out");
	if (outRaw) saveJson(resolve(outRaw), report);
	console.log(
		`[nr-nontweet-audit] mode=${mode} bytes=${raw.length} liveEv=${liveL2?.eventsAudited ?? 0} quoted=${liveL2?.quotedCompleteEvents ?? 0} resolved=${replay?.resolvedEventsLoaded ?? 0} oos=${replay?.oosEventsCurated ?? 0} tweets=${replay?.tweetEventsLoaded ?? 0}`,
	);
	if (replay)
		for (const [k, v] of Object.entries(replay.verdicts)) {
			const s = (
				replay.arms[k] as {
					OOS_POOLED: ReturnType<typeof summarizeArmOutcomes>;
				}
			).OOS_POOLED;
			console.log(
				`  ${k.padEnd(38)} ${v.verdict.padEnd(30)} nAct=${s.nActiveEvents} nTr=${s.nTrades} ret=${s.meanEvRetPct}% t=${s.tEv}/${s.tBonf} dsr=${s.dsr} exT3=$${s.exTop3Usd} mkrSh=${s.makerStats.makerSharePct}%`,
			);
		}
}

const entryArg = process.argv[1];
if (entryArg && import.meta.url === pathToFileURL(resolve(entryArg)).href) {
	main().catch((err) => {
		console.error("[nr-nontweet-audit] fatal:", err);
		process.exitCode = 1;
	});
}
