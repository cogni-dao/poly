#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
// Same-event $0-fee passive surface audit, replay, R2 forensics & WS shadow (spike.5043).
// Read-only public Polymarket APIs; designed for EU poly-sandbox (`POLY_RESEARCH_RESULT_FILE`).

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
	createStreamingFeatureEngine,
	type StreamingFeatureEngine,
} from "../../app/src/features/market-features/streaming-feature-engine";

export type SportKey = "nba" | "cbb" | "nhl";
export type SellUnwindMode = "raw" | "tp_anchored" | "strict_tp_cap_guard";
export type SplitKey = "DEV" | "VAL" | "LOCKBOX";

const r1 = (x: number) => Math.round(x * 10) / 10;
const r2 = (x: number) => Math.round(x * 100) / 100;
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const r4 = (x: number) => Math.round(x * 10000) / 10000;
export const EPS = 1e-9;
export const SIGMA_BY_SPORT: Readonly<Record<SportKey, number>> = {
	nba: 12.0,
	cbb: 11.0,
	nhl: 2.2,
};
export const NHL_TOTAL_LAMBDA = 4.2;
export const PRE_REGISTERED_TRIALS = 5;
/** One-sided Bonferroni z for N=4: normInv(1 - 0.05 / 4). */
export const T_BONF_4_ONE_SIDED = 2.241;
/** Two-sided Bonferroni z for N=4: normInv(1 - 0.025 / 4). */
export const T_BONF_4_TWO_SIDED = 2.498;
export function bonferroniThreshold(nTrials: number, twoSided = false): number {
	return normInv(1 - (twoSided ? 0.025 : 0.05) / Math.max(1, nTrials));
}
export function snapPriceToTick(
	price: number,
	tickSize: number,
	side: "BUY" | "SELL",
): number {
	const t =
		Number.isFinite(tickSize) && tickSize > 0 && tickSize < 0.5
			? tickSize
			: 0.01;
	const raw =
		side === "BUY"
			? Math.floor((price + EPS) / t) * t
			: Math.ceil((price - EPS) / t) * t;
	return Math.round(clamp(raw, t, 1 - t) * 1e6) / 1e6;
}
const GAMMA_BASE = "https://gamma-api.polymarket.com";
const DATA_BASE = "https://data-api.polymarket.com";
const CLOB_BASE = "https://clob.polymarket.com";
const WS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/market";

const BENCHMARK_WALLETS: Readonly<Record<string, string>> = {
	RN1: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
};

function clamp(v: number, lo: number, hi: number): number {
	return Math.min(hi, Math.max(lo, v));
}

function probToLogit(p: number): number {
	const c = clamp(p, 0.002, 0.998);
	return Math.log(c / (1 - c));
}

function sigmoid(x: number): number {
	if (x >= 0) {
		const e = Math.exp(-x);
		return 1 / (1 + e);
	}
	const e = Math.exp(x);
	return e / (1 + e);
}

/** Standard normal CDF (Abramowitz & Stegun 26.2.17, err < 7.5e-8). */
export function normCdf(x: number): number {
	const s = x < 0 ? -1 : 1;
	const z = Math.abs(x) / Math.SQRT2;
	const t = 1 / (1 + 0.3275911 * z);
	const a1 = 0.254829592;
	const a2 = -0.284496736;
	const a3 = 1.421413741;
	const a4 = -1.453152027;
	const a5 = 1.061405429;
	const erf =
		1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-z * z);
	return 0.5 * (1 + s * erf);
}

/** Inverse standard normal CDF (Acklam approximation, err < 1.15e-9). */
function normInv(p: number): number {
	const pc = clamp(p, 1e-6, 1 - 1e-6);
	const a = [
		-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269,
		-30.66479806614716, 2.506628277459239,
	];
	const b = [
		-54.47609879822406, 161.5858368580409, -155.6989798598866,
		66.80131188771972, -13.28068155288572,
	];
	const c = [
		-0.007784894002430293, -0.3223964580411365, -2.400758277161838,
		-2.549732539343734, 4.374664141464968, 2.938163982698783,
	];
	const d = [
		0.007784695709041462, 0.3224671290700398, 2.445134137142996,
		3.754408661907416,
	];
	const plow = 0.02425;
	const phigh = 1 - plow;
	if (pc < plow) {
		const q = Math.sqrt(-2 * Math.log(pc));
		return (
			(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
			((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
		);
	}
	if (pc <= phigh) {
		const q = pc - 0.5;
		const r = q * q;
		return (
			((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) *
				q) /
			(((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
		);
	}
	const q = Math.sqrt(-2 * Math.log(1 - pc));
	return -(
		(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
		((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
	);
}

function poissonPmf(k: number, lam: number): number {
	if (k < 0 || !Number.isFinite(lam) || lam <= 0) return 0;
	let logFact = 0;
	for (let i = 2; i <= k; i += 1) logFact += Math.log(i);
	return Math.exp(k * Math.log(lam) - lam - logFact);
}

export { normInv };
/** Exact truncated Skellam P(X-Y=d) for d in [-10, 10]. */
export function skellamPmf(d: number, lam1: number, lam2: number): number {
	const l1 = Math.max(0.05, lam1);
	const l2 = Math.max(0.05, lam2);
	let sum = 0;
	for (let y = 0; y <= 14; y += 1) {
		const x = y + d;
		if (x < 0 || x > 24) continue;
		sum += poissonPmf(x, l1) * poissonPmf(y, l2);
	}
	return sum;
}

/**
 * Calibrate Skellam goal intensities (l1, l2) with fixed totalLambda to match
 * NHL moneyline win prob (incl. 50/50 OT/SO tie split) and return P(margin > line).
 */
export function skellamSpreadFair(
	pMlTeam: number,
	line: number,
	totalLambda = NHL_TOTAL_LAMBDA,
): number {
	const target = clamp(pMlTeam, 0.02, 0.98);
	const lamSum = Math.max(0.5, totalLambda);
	let lo = -lamSum + 0.3;
	let hi = lamSum - 0.3;
	const mlProb = (delta: number): number => {
		const l1 = 0.5 * (lamSum + delta);
		const l2 = 0.5 * (lamSum - delta);
		let win = 0;
		let tie = 0;
		for (let d = -10; d <= 10; d += 1) {
			const p = skellamPmf(d, l1, l2);
			if (d > 0) win += p;
			else if (d === 0) tie += p;
		}
		return win + 0.5 * tie;
	};
	for (let iter = 0; iter < 22; iter += 1) {
		const mid = 0.5 * (lo + hi);
		if (mlProb(mid) < target) lo = mid;
		else hi = mid;
	}
	const delta = 0.5 * (lo + hi);
	const l1 = 0.5 * (lamSum + delta);
	const l2 = 0.5 * (lamSum - delta);
	let cover = 0;
	for (let d = -10; d <= 12; d += 1) {
		if (d > line + EPS) cover += skellamPmf(d, l1, l2);
	}
	return clamp(cover, 0.005, 0.995);
}

/** Gaussian latent-margin fair P(margin_team > line | P(margin_team > 0) = pMlTeam). */
export function gaussianSpreadFair(
	pMlTeam: number,
	line: number,
	sigma: number,
): number {
	const z = normInv(clamp(pMlTeam, 0.01, 0.99));
	return clamp(normCdf(z - line / Math.max(0.5, sigma)), 0.005, 0.995);
}

export interface EwmaBasisState {
	basis: number;
	count: number;
}

/** Causal EWMA logit basis update: call strictly AFTER predicting with prior `state.basis`. */
export function updateEwmaBasis(
	state: EwmaBasisState,
	spreadMid: number,
	pRaw: number,
	alpha = 0.05,
): EwmaBasisState {
	const resid = clamp(probToLogit(spreadMid) - probToLogit(pRaw), -1.5, 1.5);
	if (state.count === 0) {
		return { basis: resid, count: 1 };
	}
	return {
		basis: state.basis + alpha * (resid - state.basis),
		count: state.count + 1,
	};
}

export function normalizeOutcome(raw: string): string {
	return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Predict polarity-matched spread outcome[0] fair value from coupled ML anchor.
 * Returns null if spread outcome[0] matches neither ML team (fail closed).
 */
export function predictSameEventFair(params: {
	readonly sport: SportKey;
	readonly pMlOutcome0: number;
	readonly mlOutcomes: readonly [string, string];
	readonly spreadOutcome0: string;
	readonly spreadFavSide: "away" | "home";
	readonly line: number;
	readonly basis: number;
	readonly useBasis: boolean;
}): { readonly pRaw: number; readonly pStar: number } | null {
	const {
		sport,
		pMlOutcome0,
		mlOutcomes,
		spreadOutcome0,
		spreadFavSide,
		line,
		basis,
		useBasis,
	} = params;
	const o0 = normalizeOutcome(spreadOutcome0);
	const m0 = normalizeOutcome(mlOutcomes[0]);
	const m1 = normalizeOutcome(mlOutcomes[1]);
	// Polymarket NBA/CBB/NHL ML outcomes[0] is away, outcomes[1] is home.
	const isAway = o0 === m0;
	const isHome = o0 === m1;
	if (!isAway && !isHome) return null;
	// If spreadOutcome0 is the favorite giving `-line`, we want P(margin_o0 > +line).
	// If spreadOutcome0 is the underdog getting `+line`, we want P(margin_o0 > -line).
	const isFav =
		(spreadFavSide === "away" && isAway) ||
		(spreadFavSide === "home" && isHome);
	const effLine = isFav ? Math.abs(line) : -Math.abs(line);
	const pMlO0 = isAway ? pMlOutcome0 : 1 - pMlOutcome0;
	const pRaw =
		sport === "nhl"
			? skellamSpreadFair(pMlO0, effLine)
			: gaussianSpreadFair(pMlO0, effLine, SIGMA_BY_SPORT[sport]);
	const pStar = useBasis
		? clamp(sigmoid(probToLogit(pRaw) + basis), 0.005, 0.995)
		: pRaw;
	return { pRaw, pStar };
}

export interface SellDecisionInput {
	readonly mode: SellUnwindMode;
	readonly heldShares: number;
	readonly entryBasis: number;
	readonly askPrice: number;
	readonly pStar: number;
	readonly adverseFrozen: boolean;
	readonly sellMinTpCents: number;
	readonly nowMs: number;
	readonly lastSellMs: number | null;
	readonly postSellCooldownMs: number;
	readonly lightLegBestBid?: number | null;
	readonly pairSum?: number;
	readonly cumulativeSoldShares?: number;
	readonly marketCycleCapShares?: number;
}

/** Decide whether to emit post-only SELL unwind and whether new BUY openings are allowed. */
export function evaluateV3SellDecision(input: SellDecisionInput): {
	readonly emitSell: boolean;
	readonly allowNewBuy: boolean;
	readonly reason: string;
} {
	const inCooldown =
		input.lastSellMs !== null &&
		input.postSellCooldownMs > 0 &&
		input.nowMs - input.lastSellMs < input.postSellCooldownMs;
	const capPreserved =
		input.mode === "strict_tp_cap_guard" &&
		input.cumulativeSoldShares !== undefined &&
		input.marketCycleCapShares !== undefined &&
		input.cumulativeSoldShares >= input.marketCycleCapShares - EPS;
	if (input.heldShares <= 0.05) {
		return {
			emitSell: false,
			allowNewBuy: !inCooldown && !capPreserved,
			reason: capPreserved
				? "sell_cap_preserved"
				: inCooldown
					? "post_sell_cooldown"
					: "flat_ok",
		};
	}
	if (input.mode === "raw") {
		const emit = input.askPrice >= input.pStar - EPS;
		return {
			emitSell: emit,
			allowNewBuy: !emit,
			reason: emit ? "raw_sell_suppress_buy" : "raw_hold",
		};
	}
	if (input.mode === "strict_tp_cap_guard") {
		if (input.adverseFrozen) {
			return {
				emitSell: false,
				allowNewBuy: false,
				reason: "adverse_freeze_hold_no_dump",
			};
		}
		if (!Number.isFinite(input.entryBasis) || input.entryBasis <= 0) {
			return {
				emitSell: false,
				allowNewBuy: false,
				reason: "basis_unknown",
			};
		}
		if (
			input.lightLegBestBid !== undefined &&
			input.lightLegBestBid !== null &&
			Number.isFinite(input.lightLegBestBid) &&
			input.lightLegBestBid + input.entryBasis <= (input.pairSum ?? 0.99) + EPS
		) {
			return {
				emitSell: false,
				allowNewBuy: !inCooldown && !capPreserved,
				reason: "pair_first_hold",
			};
		}
		const tpTarget = input.entryBasis + input.sellMinTpCents / 100;
		const emit = input.askPrice >= tpTarget - EPS;
		return {
			emitSell: emit,
			allowNewBuy: !emit && !inCooldown && !capPreserved,
			reason: emit
				? "strict_tp_sell"
				: capPreserved
					? "sell_cap_preserved"
					: inCooldown
						? "post_sell_cooldown"
						: "strict_tp_wait",
		};
	}
	const tpTarget = input.entryBasis + input.sellMinTpCents / 100;
	const emit = input.adverseFrozen || input.askPrice >= tpTarget - EPS;
	return {
		emitSell: emit,
		allowNewBuy: !emit && !inCooldown,
		reason: input.adverseFrozen
			? "adverse_freeze_sell"
			: emit
				? "tp_anchored_sell"
				: inCooldown
					? "post_sell_cooldown"
					: "tp_wait",
	};
}

export interface FiveTermFillInput {
	readonly side: "BUY" | "SELL";
	readonly shares: number;
	readonly fillPrice: number;
	readonly midAtFill: number;
	readonly mid60s: number;
	readonly settlePayout: 0 | 1;
	readonly incentivesUsd?: number;
	readonly feeUsd?: number;
}

export interface FiveTermMarkoutSummary {
	readonly fills: number;
	readonly totalShares: number;
	readonly t1HalfSpreadUsd: number;
	readonly t2Toxicity60sUsd: number;
	readonly m60Usd: number;
	readonly t3MacroDriftUsd: number;
	readonly t4IncentivesUsd: number;
	readonly t5FeesUsd: number;
	readonly netPnlUsd: number;
	readonly t1HalfSpreadCents: number;
	readonly t2Toxicity60sCents: number;
	readonly m60Cents: number;
	readonly t3MacroDriftCents: number;
	readonly conservationErrUsd: number;
}

/** Exact 5-term markout decomposition: s*(mid_t-p) + Inc - s*(mid_t-mid_60) - s*(mid_60-Y) - Fee. */
export function decomposeFiveTermMarkout(
	fills: readonly FiveTermFillInput[],
): FiveTermMarkoutSummary {
	let totalShares = 0;
	let t1 = 0;
	let t2 = 0;
	let t3 = 0;
	let t4 = 0;
	let t5 = 0;
	let net = 0;
	for (const f of fills) {
		if (!(f.shares > 0)) continue;
		const s = f.side === "BUY" ? 1 : -1;
		const inc = f.incentivesUsd ?? 0;
		const fee = f.feeUsd ?? 0;
		totalShares += f.shares;
		t1 += f.shares * s * (f.midAtFill - f.fillPrice);
		t2 += -f.shares * s * (f.midAtFill - f.mid60s);
		t3 += -f.shares * s * (f.mid60s - f.settlePayout);
		t4 += inc;
		t5 += fee;
		net += f.shares * s * (f.settlePayout - f.fillPrice) + inc - fee;
	}
	const m60 = t1 + t2;
	const inv = totalShares > EPS ? 100 / totalShares : 0;
	return {
		fills: fills.length,
		totalShares,
		t1HalfSpreadUsd: t1,
		t2Toxicity60sUsd: t2,
		m60Usd: m60,
		t3MacroDriftUsd: t3,
		t4IncentivesUsd: t4,
		t5FeesUsd: t5,
		netPnlUsd: net,
		t1HalfSpreadCents: t1 * inv,
		t2Toxicity60sCents: t2 * inv,
		m60Cents: m60 * inv,
		t3MacroDriftCents: t3 * inv,
		conservationErrUsd: Math.abs(t1 + t2 + t3 + t4 - t5 - net),
	};
}

/** Strict trade-through check for resting passive orders with minimum queue delay. */
export function shouldFillRestingOrder(
	side: "BUY" | "SELL",
	restingPx: number | null,
	restingTs: number,
	tradePx: number,
	tradeTs: number,
	minDelayMs = 1_000,
): boolean {
	if (restingPx === null || tradeTs - restingTs < minDelayMs) return false;
	return side === "BUY" ? tradePx < restingPx - EPS : tradePx > restingPx + EPS;
}

export function round5(x: number): number {
	return Math.round(x * 1e5) / 1e5;
}

export function computeTakerFee(
	shares: number,
	price: number,
	rate: number,
	exp = 1,
): number {
	if (!(shares > 0) || !(rate > 0) || price <= 0 || price >= 1) return 0;
	return round5(shares * rate * (price * (1 - price)) ** exp);
}

interface Lot {
	shares: number;
	cost: number;
}

/**
 * Independent running cashflow ledger with non-tautological conservation check.
 * Tracks cash balance directly AND independently sums FIFO lot realized PnL
 * plus settlement payout to prove zero conservation leak.
 */
export class IndependentCashLedger {
	readonly startCash: number;
	cash: number;
	totalBuyCost = 0;
	totalSellProceeds = 0;
	totalFees = 0;
	totalSettlement = 0;
	realizedLotPnl = 0;
	buyFills = 0;
	sellFills = 0;
	readonly lots = new Map<string, Lot[]>();

	constructor(startCash = 10_000) {
		this.startCash = startCash;
		this.cash = startCash;
	}

	heldShares(tokenId: string): number {
		const arr = this.lots.get(tokenId);
		if (!arr) return 0;
		return arr.reduce((s, l) => s + l.shares, 0);
	}

	avgCost(tokenId: string): number {
		const arr = this.lots.get(tokenId);
		if (!arr || arr.length === 0) return 0;
		const sh = arr.reduce((s, l) => s + l.shares, 0);
		if (!(sh > EPS)) return 0;
		return arr.reduce((s, l) => s + l.cost, 0) / sh;
	}

	buy(tokenId: string, shares: number, price: number, fee = 0): void {
		if (!(shares > EPS)) return;
		const cost = shares * price;
		this.cash -= cost + fee;
		this.totalBuyCost += cost;
		this.totalFees += fee;
		this.buyFills += 1;
		const arr = this.lots.get(tokenId) ?? [];
		arr.push({ shares, cost });
		this.lots.set(tokenId, arr);
	}

	sell(tokenId: string, shares: number, price: number, fee = 0): number {
		const avail = this.heldShares(tokenId);
		const qty = Math.min(shares, avail);
		if (!(qty > EPS)) return 0;
		const arr = this.lots.get(tokenId) ?? [];
		let rem = qty;
		let retiredCost = 0;
		while (rem > EPS && arr.length > 0) {
			const head = arr[0] as Lot;
			const take = Math.min(rem, head.shares);
			const frac = take / head.shares;
			const c = head.cost * frac;
			retiredCost += c;
			head.shares -= take;
			head.cost -= c;
			if (head.shares <= EPS) arr.shift();
			rem -= take;
		}
		this.lots.set(tokenId, arr);
		const proceeds = qty * price;
		this.cash += proceeds - fee;
		this.totalSellProceeds += proceeds;
		this.totalFees += fee;
		this.realizedLotPnl += proceeds - retiredCost;
		this.sellFills += 1;
		return qty;
	}

	settle(tokenId: string, payoutPerShare: 0 | 1): void {
		const arr = this.lots.get(tokenId);
		if (!arr || arr.length === 0) return;
		const sh = arr.reduce((s, l) => s + l.shares, 0);
		const cost = arr.reduce((s, l) => s + l.cost, 0);
		const payout = sh * payoutPerShare;
		this.cash += payout;
		this.totalSettlement += payout;
		this.realizedLotPnl += payout - cost;
		this.lots.delete(tokenId);
	}

	netPnl(): number {
		return this.cash - this.startCash;
	}

	/** Independent check: cash-ledger net vs FIFO-lot realized PnL minus fees. */
	reconError(): number {
		const cashNet = this.cash - this.startCash;
		const lotNet = this.realizedLotPnl - this.totalFees;
		const flowCheck =
			this.startCash +
			this.totalSellProceeds -
			this.totalBuyCost -
			this.totalFees +
			this.totalSettlement;
		return Math.max(
			Math.abs(cashNet - lotNet),
			Math.abs(this.cash - flowCheck),
		);
	}
}

export interface Type2ClosureResult {
	readonly faithfulnessPct: number;
	readonly unexplainedResidualPct: number;
	readonly gate1FaithfulnessPass: boolean;
	readonly gate2ResidualClosurePass: boolean;
	readonly gate3PivotCountPass: boolean;
	readonly gate4NoDemotionPass: boolean;
	readonly mayDemoteOrPark: boolean;
}

/** Binary 4-gate Type-II epistemic symmetry check (`quant-proof-checklist`). */
export function computeType2Closure(input: {
	readonly exemplarNetPnlUsd: number;
	readonly proxyCoveredNetPnlUsd: number;
	readonly attributedNonTransferableUsd: number;
	readonly nPositions: number;
	readonly nEvents: number;
	readonly distinctMechanismPivots: number;
	readonly demotedFromBaselineRejected: boolean;
}): Type2ClosureResult {
	const denom = Math.max(1e-6, Math.abs(input.exemplarNetPnlUsd));
	const faithfulnessPct = (input.proxyCoveredNetPnlUsd / denom) * 100;
	const unexplainedUsd = Math.max(
		0,
		input.exemplarNetPnlUsd -
			input.proxyCoveredNetPnlUsd -
			input.attributedNonTransferableUsd,
	);
	const unexplainedResidualPct = (unexplainedUsd / denom) * 100;
	const gate1FaithfulnessPass = faithfulnessPct >= 50;
	const gate2ResidualClosurePass =
		input.nPositions < 20 || input.nEvents < 10 || unexplainedResidualPct < 20;
	const gate3PivotCountPass = input.distinctMechanismPivots >= 2;
	const gate4NoDemotionPass = !input.demotedFromBaselineRejected;
	return {
		faithfulnessPct,
		unexplainedResidualPct,
		gate1FaithfulnessPass,
		gate2ResidualClosurePass,
		gate3PivotCountPass,
		gate4NoDemotionPass,
		mayDemoteOrPark:
			gate1FaithfulnessPass &&
			gate2ResidualClosurePass &&
			gate3PivotCountPass &&
			gate4NoDemotionPass,
	};
}

export function eventClusteredStats(values: readonly number[]): {
	readonly n: number;
	readonly mean: number;
	readonly sd: number;
	readonly se: number;
	readonly t: number;
	readonly total: number;
	readonly exTop3: number;
} {
	const n = values.length;
	if (n === 0)
		return { n: 0, mean: 0, sd: 0, se: 0, t: 0, total: 0, exTop3: 0 };
	const total = values.reduce((a, b) => a + b, 0);
	const mean = total / n;
	const variance =
		n > 1 ? values.reduce((a, v) => a + (v - mean) ** 2, 0) / (n - 1) : 0;
	const sd = Math.sqrt(variance);
	const se = n > 1 ? sd / Math.sqrt(n) : 0;
	const t = n > 1 && se > EPS ? mean / se : 0;
	const sorted = [...values].sort((a, b) => b - a);
	const exTop3 = sorted.slice(3).reduce((a, b) => a + b, 0);
	return { n, mean, sd, se, t, total, exTop3 };
}

export function parseSpreadSlug(slug: string): {
	readonly ev: string;
	readonly sport: SportKey;
	readonly kind: "ml" | "spread" | "total" | "other";
	readonly side?: "away" | "home";
	readonly line: number;
} | null {
	const s = slug.trim().toLowerCase();
	const mSp = s.match(
		/^((nba|cbb|nhl)-[a-z0-9-]+-\d{4}-\d{2}-\d{2})-spread-(away|home)-(\d+(?:pt\d+)?)$/,
	);
	if (mSp) {
		return {
			ev: mSp[1] as string,
			sport: mSp[2] as SportKey,
			kind: "spread",
			side: mSp[3] as "away" | "home",
			line: Number((mSp[4] as string).replace("pt", ".")),
		};
	}
	const mTot = s.match(/^((nba|cbb|nhl)-[a-z0-9-]+-\d{4}-\d{2}-\d{2})-total-/);
	if (mTot) {
		return {
			ev: mTot[1] as string,
			sport: mTot[2] as SportKey,
			kind: "total",
			line: 0,
		};
	}
	const mMl = s.match(/^((nba|cbb|nhl)-[a-z0-9-]+-\d{4}-\d{2}-\d{2})$/);
	if (mMl) {
		return {
			ev: mMl[1] as string,
			sport: mMl[2] as SportKey,
			kind: "ml",
			line: 0,
		};
	}
	return null;
}

export function brierSkillScore(
	preds: readonly number[],
	mids: readonly number[],
	outcomes: readonly number[],
): number {
	if (preds.length === 0) return 0;
	let bsModel = 0;
	let bsMid = 0;
	for (let i = 0; i < preds.length; i += 1) {
		const y = outcomes[i] as number;
		bsModel += ((preds[i] as number) - y) ** 2;
		bsMid += ((mids[i] as number) - y) ** 2;
	}
	if (bsMid <= EPS) return 0;
	return 1 - bsModel / bsMid;
}

async function fetchJson<T>(
	url: string,
	timeoutMs = 15_000,
): Promise<T | null> {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		const res = await fetch(url, {
			signal: ctrl.signal,
			headers: { "user-agent": "poly-same-event-audit/1.0" },
		});
		if (!res.ok) return null;
		return (await res.json()) as T;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

interface GammaMarketRow {
	conditionId?: string;
	slug?: string;
	question?: string;
	outcomes?: string | string[];
	outcomePrices?: string | string[];
	clobTokenIds?: string | string[];
	closed?: boolean;
	gameStartTime?: string;
	endDate?: string;
	umaResolutionStatus?: string;
	volumeNum?: number;
}

interface GammaEventRow {
	slug?: string;
	title?: string;
	endDate?: string;
	startTime?: string;
	closed?: boolean;
	volume?: number;
	markets?: GammaMarketRow[];
}

interface TradeRow {
	timestamp?: number;
	price?: number | string;
	size?: number | string;
	side?: string;
	outcome?: string;
	outcome_index?: number;
	condition_id?: string;
	proxy_wallet?: string;
}

interface CoupledMarket {
	conditionId: string;
	slug: string;
	kind: "ml" | "spread";
	side?: "away" | "home";
	line: number;
	outcomes: [string, string];
	tokenIds: [string, string];
	winnerIdx: 0 | 1 | null;
	feeRate: number;
}

interface CoupledEvent {
	slug: string;
	sport: SportKey;
	endDateMs: number;
	gameStartMs: number;
	ml: CoupledMarket;
	spreads: CoupledMarket[];
}

function parseJsonArr(raw: unknown): string[] {
	if (Array.isArray(raw)) return raw.map(String);
	if (typeof raw === "string") {
		try {
			const p = JSON.parse(raw);
			return Array.isArray(p) ? p.map(String) : [];
		} catch {
			return [];
		}
	}
	return [];
}

function winnerFromGamma(m: GammaMarketRow): 0 | 1 | null {
	const ps = parseJsonArr(m.outcomePrices).map(Number);
	if (ps.length !== 2) return null;
	if (ps[0] === 1 && ps[1] === 0) return 0;
	if (ps[0] === 0 && ps[1] === 1) return 1;
	if ((ps[0] as number) >= 0.99 && (ps[1] as number) <= 0.01) return 0;
	if ((ps[1] as number) >= 0.99 && (ps[0] as number) <= 0.01) return 1;
	return null;
}

async function fetchMarketMicro(
	cid: string,
): Promise<{ fdRate: number; fdExp: number; tickSize: number }> {
	const d = await fetchJson<{
		fd?: { r?: number; e?: number };
		minimum_tick_size?: number;
	}>(`${CLOB_BASE}/clob-markets/${cid}`, 8_000);
	const r = d?.fd?.r;
	const e = d?.fd?.e;
	const t = d?.minimum_tick_size;
	return {
		fdRate:
			typeof r === "number" && Number.isFinite(r) && r >= 0 && r < 10
				? r
				: 0.01,
		fdExp:
			typeof e === "number" && Number.isFinite(e) && e >= 0 && e <= 4 ? e : 1,
		tickSize:
			typeof t === "number" && Number.isFinite(t) && t > 0 && t < 0.5
				? t
				: 0.01,
	};
}

function countSports(
	events: readonly CoupledEvent[],
): Record<SportKey, number> {
	const counts: Record<SportKey, number> = { nba: 0, nhl: 0, cbb: 0 };
	for (const ev of events) counts[ev.sport] += 1;
	return counts;
}

async function discoverCoupledEvents(opts: {
	closed: boolean;
	targetEvents: number;
	maxPages: number;
}): Promise<CoupledEvent[]> {
	const out: CoupledEvent[] = [];
	const seen = new Set<string>();
	const targets: Array<{ tag: string; isSeries: boolean; sport: SportKey }> = [
		{ tag: "nba-2026", isSeries: true, sport: "nba" },
		{ tag: "nhl-2026", isSeries: true, sport: "nhl" },
		{ tag: "ncaa-cbb", isSeries: true, sport: "cbb" },
	];
	const perSportCap = Math.ceil(opts.targetEvents / targets.length);
	for (const { tag, isSeries, sport } of targets) {
		let sportAdded = 0;
		for (let page = 0; page < opts.maxPages; page += 1) {
			if (sportAdded >= perSportCap || out.length >= opts.targetEvents) break;
			const offset = page * 100;
			const order = opts.closed ? "endDate" : "volume";
			const filter = isSeries ? `series_slug=${tag}` : `tag_slug=${tag}`;
			const url = `${GAMMA_BASE}/events?${filter}&closed=${opts.closed}&active=${!opts.closed}&order=${order}&ascending=false&limit=100&offset=${offset}`;
			const rows = await fetchJson<GammaEventRow[]>(url, 15_000);
			if (!rows || rows.length === 0) break;
			for (const ev of rows) {
				if (sportAdded >= perSportCap || out.length >= opts.targetEvents) break;
				const evSlug = String(ev.slug ?? "").toLowerCase();
				if (seen.has(evSlug) || evSlug.endsWith("-old") || !ev.markets)
					continue;
				const mls: CoupledMarket[] = [];
				const spreads: CoupledMarket[] = [];
				let gameStartMs = Date.parse(ev.startTime ?? "") || 0;
				const endDateMs = Date.parse(ev.endDate ?? "") || 0;
				for (const m of ev.markets) {
					const parsed = parseSpreadSlug(String(m.slug ?? ""));
					if (!parsed || (parsed.kind !== "ml" && parsed.kind !== "spread")) {
						continue;
					}
					const outs = parseJsonArr(m.outcomes);
					const toks = parseJsonArr(m.clobTokenIds);
					const cid = String(m.conditionId ?? "").toLowerCase();
					if (!cid || outs.length !== 2 || toks.length !== 2) continue;
					const w = opts.closed ? winnerFromGamma(m) : null;
					if (opts.closed && w === null) continue;
					if (!gameStartMs && m.gameStartTime) {
						gameStartMs = Date.parse(m.gameStartTime) || 0;
					}
					const cm: CoupledMarket = {
						conditionId: cid,
						slug: String(m.slug ?? ""),
						kind: parsed.kind,
						...(parsed.side ? { side: parsed.side } : {}),
						line: parsed.line,
						outcomes: [outs[0] as string, outs[1] as string],
						tokenIds: [toks[0] as string, toks[1] as string],
						winnerIdx: w,
						feeRate: 0.01,
					};
					if (parsed.kind === "ml") mls.push(cm);
					else spreads.push(cm);
				}
				if (mls.length !== 1 || spreads.length === 0) continue;
				seen.add(evSlug);
				sportAdded += 1;
				out.push({
					slug: evSlug,
					sport,
					endDateMs: endDateMs || gameStartMs + 10_800_000,
					gameStartMs: gameStartMs || endDateMs - 10_800_000,
					ml: mls[0] as CoupledMarket,
					spreads: spreads.slice(0, 6),
				});
			}
			if (rows.length < 100) break;
		}
	}
	return out;
}

async function fetchConditionTrades(
	cid: string,
	maxPages = 3,
): Promise<{ trades: TradeRow[]; truncated: boolean }> {
	const all: TradeRow[] = [];
	let truncated = false;
	let cursor: string | null = null;
	for (let p = 0; p < maxPages; p += 1) {
		const params = new URLSearchParams({
			condition: cid,
			taker_only: "false",
			limit: "500",
		});
		if (cursor) params.set("cursor", cursor);
		const url = `${DATA_BASE}/v2/trades?${params.toString()}`;
		const raw = await fetchJson<{
			data?: TradeRow[];
			pagination?: { next_cursor?: string | null };
		}>(url, 12_000);
		if (!raw) break;
		const rows = Array.isArray(raw.data) ? raw.data : [];
		if (rows.length === 0) break;
		for (const r of rows) all.push(r);
		cursor = raw.pagination?.next_cursor ?? null;
		if (!cursor) break;
		if (p === maxPages - 1) truncated = true;
	}
	return { trades: all, truncated };
}

async function runExemplarMode(maxEvents: number): Promise<unknown> {
	const events = await discoverCoupledEvents({
		closed: true,
		targetEvents: Math.max(6, Math.min(12, maxEvents)),
		maxPages: 2,
	});
	const walletStats = new Map<
		string,
		{
			spreadVol: number;
			mlVol: number;
			preGameVol: number;
			liveVol: number;
			spreadTrades: number;
			events: Set<string>;
		}
	>();
	let truncatedConds = 0;
	let totalConds = 0;
	for (const ev of events) {
		const mkts = [ev.ml, ...ev.spreads.slice(0, 3)];
		for (const m of mkts) {
			totalConds += 1;
			const { trades, truncated } = await fetchConditionTrades(
				m.conditionId,
				2,
			);
			if (truncated) truncatedConds += 1;
			for (const t of trades) {
				const w = String(t.proxy_wallet ?? "").toLowerCase();
				if (!w.startsWith("0x")) continue;
				const px = Number(t.price ?? 0);
				const sz = Number(t.size ?? 0);
				const notl = px * sz;
				if (!Number.isFinite(notl) || notl <= 0) continue;
				const tsMs = Number(t.timestamp ?? 0) * 1000;
				const ws = walletStats.get(w) ?? {
					spreadVol: 0,
					mlVol: 0,
					preGameVol: 0,
					liveVol: 0,
					spreadTrades: 0,
					events: new Set<string>(),
				};
				if (m.kind === "spread") {
					ws.spreadVol += notl;
					ws.spreadTrades += 1;
				} else ws.mlVol += notl;
				if (tsMs > 0 && tsMs < ev.gameStartMs) ws.preGameVol += notl;
				else ws.liveVol += notl;
				ws.events.add(ev.slug);
				walletStats.set(w, ws);
			}
		}
	}
	const ranked = [...walletStats.entries()]
		.filter(([, s]) => s.spreadVol > 0)
		.sort((a, b) => b[1].spreadVol - a[1].spreadVol)
		.slice(0, 8);
	const targets = new Map<string, string>();
	for (const [label, addr] of Object.entries(BENCHMARK_WALLETS)) {
		targets.set(addr.toLowerCase(), label);
	}
	for (const [addr] of ranked) {
		if (!targets.has(addr)) targets.set(addr, `coactive_${addr.slice(0, 10)}`);
	}
	const mlSlugRe = /^(nba|cbb|nhl)-[a-z0-9-]+-\d{4}-\d{2}-\d{2}$/;
	const audited: Array<Record<string, unknown>> = [];
	for (const [addr, label] of targets.entries()) {
		const pnlResp = await fetchJson<{
			data?: {
				points?: Array<{
					timestamp?: number;
					position_pnl?: number;
					economic_pnl?: number;
					wallet_income?: number;
					realized_pnl?: number;
					volume_usdc?: number;
				}>;
			};
		}>(
			`${DATA_BASE}/v2/user-pnl?user=${addr}&interval=all&fidelity=1d`,
			12_000,
		);
		const posResp = await fetchJson<{
			data?: Array<{ realized_pnl?: number; total_pnl?: number }>;
		}>(`${DATA_BASE}/v2/positions?user=${addr}&status=OPEN&limit=500`, 12_000);
		const closedResp = await fetchJson<{
			data?: Array<{
				slug?: string;
				market_slug?: string;
				event_slug?: string;
				realized_pnl?: number;
				total_pnl?: number;
			}>;
		}>(
			`${DATA_BASE}/v2/positions?user=${addr}&status=CLOSED&limit=500`,
			12_000,
		);
		const pts = Array.isArray(pnlResp?.data?.points)
			? [...pnlResp.data.points].sort(
					(a, b) => Number(a.timestamp ?? 0) - Number(b.timestamp ?? 0),
				)
			: [];
		const lastPt = pts.length > 0 ? pts[pts.length - 1] : undefined;
		const posPnl =
			lastPt?.position_pnl !== undefined ? Number(lastPt.position_pnl) : null;
		const income = Number(lastPt?.wallet_income ?? 0);
		const vol = Number(lastPt?.volume_usdc ?? 0);
		const subSharePct =
			posPnl !== null && Math.abs(posPnl + income) > 1
				? (income / (posPnl + income)) * 100
				: null;
		const ws = walletStats.get(addr);
		const posRows = Array.isArray(posResp?.data) ? posResp.data : [];
		const openRealizedSample =
			posRows.length > 0
				? posRows.reduce(
						(s, r) => s + Number(r.total_pnl ?? r.realized_pnl ?? 0),
						0,
					)
				: null;
		const closedRows = Array.isArray(closedResp?.data) ? closedResp.data : [];
		let closedTotalPnl = 0;
		let closedSpreadPnl = 0;
		let closedMlPnl = 0;
		let closedOtherPnl = 0;
		let closedSpreadRowCount = 0;
		for (const r of closedRows) {
			const slug = String(
				r.slug ?? r.market_slug ?? r.event_slug ?? "",
			).toLowerCase();
			const pnl = Number(r.total_pnl ?? r.realized_pnl ?? 0);
			if (!Number.isFinite(pnl)) continue;
			closedTotalPnl += pnl;
			if (slug.includes("-spread-")) {
				closedSpreadPnl += pnl;
				closedSpreadRowCount += 1;
			} else if (mlSlugRe.test(slug)) {
				closedMlPnl += pnl;
			} else {
				closedOtherPnl += pnl;
			}
		}
		audited.push({
			label,
			wallet: addr,
			positionPnl: posPnl !== null ? r2(posPnl) : null,
			walletIncome: r2(income),
			subsidySharePct: subSharePct !== null ? r1(subSharePct) : null,
			volumeUsdc: Math.round(vol),
			openRowsSampled: posRows.length,
			openTotalPnlSample:
				openRealizedSample !== null ? r2(openRealizedSample) : null,
			closedRowsSampled: closedRows.length,
			closedSpreadRowCount,
			closedTotalPnlSample: closedRows.length > 0 ? r2(closedTotalPnl) : null,
			closedSpreadPnlSample: closedRows.length > 0 ? r2(closedSpreadPnl) : null,
			closedMlPnlSample: closedRows.length > 0 ? r2(closedMlPnl) : null,
			closedOtherPnlSample: closedRows.length > 0 ? r2(closedOtherPnl) : null,
			sampleSpreadVol: ws ? Math.round(ws.spreadVol) : 0,
			sampleMlVol: ws ? Math.round(ws.mlVol) : 0,
			samplePreGamePct:
				ws && ws.preGameVol + ws.liveVol > 0
					? r1((ws.preGameVol / (ws.preGameVol + ws.liveVol)) * 100)
					: null,
			sampleEvents: ws ? ws.events.size : 0,
		});
	}
	return {
		mode: "exemplar",
		generatedAt: new Date().toISOString(),
		eventsScanned: events.length,
		sportBreakdown: countSports(events),
		totalConds,
		truncatedConds,
		walletsAudited: audited,
		type2Note:
			"Sample-level spread/ML, pre-game/live split, and closed-position Trap #12 attribution completed; full-book exemplar attribution requires user-pnl reconciliation on any passing peer.",
	};
}

interface SimArmResult {
	arm: string;
	split: SplitKey | "ALL";
	nEvents: number;
	nActiveEvents: number;
	buyFills: number;
	sellFills: number;
	netPnl: number;
	costDeployed: number;
	meanEvPnl: number;
	seEv: number;
	tEv: number;
	tBonf: number;
	exTop3: number;
	t1HalfSpreadCents: number;
	t2Toxicity60sCents: number;
	m60Cents: number;
	t3MacroDriftCents: number;
	t4IncentivesUsd: number;
	t5FeesUsd: number;
	fiveTermReconErrUsd: number;
	bss: number;
	reconMaxErr: number;
}

async function runReplayMode(targetGames: number): Promise<unknown> {
	const rawEvents = await discoverCoupledEvents({
		closed: true,
		targetEvents: Math.max(20, Math.min(120, targetGames)),
		maxPages: 4,
	});
	// Chronological DEV 40% / VAL 30% / LOCKBOX 30%
	rawEvents.sort((a, b) => a.endDateMs - b.endDateMs);
	const splitOf = (idx: number, total: number): SplitKey => {
		const f = idx / Math.max(1, total);
		return f < 0.4 ? "DEV" : f < 0.7 ? "VAL" : "LOCKBOX";
	};

	const armNames = [
		"SE0_RawSkellam_NegCtrl",
		"SE1_Live_S2Ewma_NoSell",
		"SE2_Live_S2Ewma_RawSellBug",
		"SE3_Live_S2Ewma_FixedSell_StrictTP",
		"SE4_PreGame_SlowSurface_S2Ewma",
	] as const;

	const evPnls: Record<
		string,
		Array<{
			split: SplitKey;
			pnl: number;
			cost: number;
			active: boolean;
			fills5: FiveTermFillInput[];
			buyF: number;
			sellF: number;
			recon: number;
		}>
	> = {};
	for (const a of armNames) evPnls[a] = [];
	const predsBss: number[] = [];
	const predsRawBss: number[] = [];
	const midsBss: number[] = [];
	const ysBss: number[] = [];
	let totalConds = 0;
	let truncatedConds = 0;
	const sampleMicro: Record<
		string,
		{ fdRate: number; fdExp: number; tickSize: number }
	> = {};

	// Fetch live subtype fd & tick_size samples once per sport
	for (const sp of ["nba", "nhl", "cbb"] as const) {
		const sampleEv = rawEvents.find((e) => e.sport === sp);
		if (sampleEv?.spreads[0]) {
			sampleMicro[sp] = await fetchMarketMicro(sampleEv.spreads[0].conditionId);
		}
	}

	for (let ei = 0; ei < rawEvents.length; ei += 1) {
		const ev = rawEvents[ei] as CoupledEvent;
		const split = splitOf(ei, rawEvents.length);
		const tick = sampleMicro[ev.sport]?.tickSize ?? 0.01;
		const mlRes = await fetchConditionTrades(ev.ml.conditionId, 3);
		totalConds += 1;
		if (mlRes.truncated) truncatedConds += 1;
		const mlPrints = mlRes.trades
			.map((t) => ({
				tsMs: Number(t.timestamp ?? 0) * 1000,
				p0:
					normalizeOutcome(String(t.outcome ?? "")) ===
						normalizeOutcome(ev.ml.outcomes[0]) || t.outcome_index === 0
						? Number(t.price ?? 0)
						: 1 - Number(t.price ?? 0),
			}))
			.filter((x) => x.tsMs > 0 && x.p0 > 0.01 && x.p0 < 0.99)
			.sort((a, b) => a.tsMs - b.tsMs);
		if (mlPrints.length < 3) continue;

		// Fetch each coupled spread tape once per event so all arms share identical prints.
		const spreadData: Array<{
			sp: CoupledMarket;
			spPrints: Array<{ tsMs: number; p0: number; size: number }>;
		}> = [];
		for (const sp of ev.spreads.slice(0, 3)) {
			const spRes = await fetchConditionTrades(sp.conditionId, 2);
			totalConds += 1;
			if (spRes.truncated) truncatedConds += 1;
			const spPrints = spRes.trades
				.map((t) => ({
					tsMs: Number(t.timestamp ?? 0) * 1000,
					p0:
						normalizeOutcome(String(t.outcome ?? "")) ===
							normalizeOutcome(sp.outcomes[0]) || t.outcome_index === 0
							? Number(t.price ?? 0)
							: 1 - Number(t.price ?? 0),
					size: Math.min(50, Math.max(0, Number(t.size ?? 0))),
				}))
				.filter((x) => x.tsMs > 0 && x.p0 > 0.02 && x.p0 < 0.98 && x.size > 0)
				.sort((a, b) => a.tsMs - b.tsMs);
			if (spPrints.length < 3 || sp.winnerIdx === null) continue;
			spreadData.push({ sp, spPrints });
		}
		if (spreadData.length === 0) continue;

		for (const a of armNames) {
			const led = new IndependentCashLedger(5_000);
			const fills5: FiveTermFillInput[] = [];
			let active = false;
			for (const { sp, spPrints } of spreadData) {
				const spW = sp.winnerIdx as 0 | 1;
				let basisState: EwmaBasisState = { basis: 0, count: 0 };
				let mlIdx = 0;
				let lastMlP: number | null = null;
				const mlHist: Array<{ t: number; p: number }> = [];
				let lastSellMs: number | null = null;
				let cumSoldShares = 0;
				const resting: Array<{ px: number | null; ts: number }> = [
					{ px: null, ts: 0 },
					{ px: null, ts: 0 },
				];
				const restingSell: Array<{ px: number | null; ts: number }> = [
					{ px: null, ts: 0 },
					{ px: null, ts: 0 },
				];

				for (let pi = 0; pi < spPrints.length; pi += 1) {
					const pt = spPrints[pi] as { tsMs: number; p0: number; size: number };
					const prevPt =
						pi > 0 ? (spPrints[pi - 1] as { tsMs: number; p0: number }) : pt;
					while (
						mlIdx < mlPrints.length &&
						(mlPrints[mlIdx]?.tsMs as number) <= pt.tsMs - 1_000
					) {
						const mlPt = mlPrints[mlIdx] as { tsMs: number; p0: number };
						lastMlP = mlPt.p0;
						mlHist.push({ t: mlPt.tsMs, p: mlPt.p0 });
						while (
							mlHist.length > 0 &&
							mlPt.tsMs - (mlHist[0]?.t as number) > 5_000
						) {
							mlHist.shift();
						}
						mlIdx += 1;
					}
					if (lastMlP === null) continue;
					const preGame = pt.tsMs < ev.gameStartMs;
					const inPreWindow =
						preGame &&
						pt.tsMs >= ev.gameStartMs - 6 * 3_600_000 &&
						pt.tsMs <= ev.gameStartMs - 60_000;
					const useBasis = a !== "SE0_RawSkellam_NegCtrl";
					const pred = predictSameEventFair({
						sport: ev.sport,
						pMlOutcome0: lastMlP,
						mlOutcomes: ev.ml.outcomes,
						spreadOutcome0: sp.outcomes[0],
						spreadFavSide: sp.side ?? "away",
						line: sp.line,
						basis: basisState.basis,
						useBasis,
					});
					if (!pred) continue;
					if (
						a === "SE1_Live_S2Ewma_NoSell" &&
						!preGame &&
						basisState.count >= 3 &&
						pt.p0 >= 0.05 &&
						pt.p0 <= 0.95
					) {
						predsBss.push(pred.pStar);
						predsRawBss.push(pred.pRaw);
						midsBss.push(pt.p0);
						ysBss.push(spW === 0 ? 1 : 0);
					}
					const pStar0 = pred.pStar;
					const fwdMid = (sideIdx: 0 | 1, payout: 0 | 1): number => {
						for (let fj = pi + 1; fj < spPrints.length; fj += 1) {
							const fp = spPrints[fj] as { tsMs: number; p0: number };
							if (fp.tsMs >= pt.tsMs + 60_000) {
								return sideIdx === 0 ? fp.p0 : 1 - fp.p0;
							}
						}
						return payout;
					};
					// Strict trade-through check for resting BUY orders from prior step (min 1s delay)
					for (const sideIdx of [0, 1] as const) {
						const ord = resting[sideIdx] as { px: number | null; ts: number };
						const tradePx = sideIdx === 0 ? pt.p0 : 1 - pt.p0;
						if (
							shouldFillRestingOrder("BUY", ord.px, ord.ts, tradePx, pt.tsMs)
						) {
							const fillPx = ord.px as number;
							const q = Math.min(5, pt.size);
							const payout: 0 | 1 = spW === sideIdx ? 1 : 0;
							led.buy(sp.tokenIds[sideIdx], q, fillPx, 0);
							active = true;
							fills5.push({
								side: "BUY",
								shares: q,
								fillPrice: fillPx,
								midAtFill: sideIdx === 0 ? prevPt.p0 : 1 - prevPt.p0,
								mid60s: fwdMid(sideIdx, payout),
								settlePayout: payout,
							});
							ord.px = null;
						}
					}
					// Strict trade-through check for resting SELL unwinds from prior step (min 1s delay)
					for (const sideIdx of [0, 1] as const) {
						const sOrd = restingSell[sideIdx] as {
							px: number | null;
							ts: number;
						};
						const tradePx = sideIdx === 0 ? pt.p0 : 1 - pt.p0;
						const heldS = led.heldShares(sp.tokenIds[sideIdx]);
						if (
							heldS > 0.05 &&
							shouldFillRestingOrder("SELL", sOrd.px, sOrd.ts, tradePx, pt.tsMs)
						) {
							const fillPx = sOrd.px as number;
							const sold = led.sell(
								sp.tokenIds[sideIdx],
								Math.min(5, heldS),
								fillPx,
								0,
							);
							if (sold > EPS) {
								lastSellMs = pt.tsMs;
								cumSoldShares += sold;
								const payout: 0 | 1 = spW === sideIdx ? 1 : 0;
								fills5.push({
									side: "SELL",
									shares: sold,
									fillPrice: fillPx,
									midAtFill: sideIdx === 0 ? prevPt.p0 : 1 - prevPt.p0,
									mid60s: fwdMid(sideIdx, payout),
									settlePayout: payout,
								});
							}
							sOrd.px = null;
						}
					}
					// Update EWMA strictly AFTER fills/decisions on this tick
					basisState = updateEwmaBasis(basisState, pt.p0, pred.pRaw, 0.05);

					// SELL unwind logic: SE2 reproduces raw zero-anchor bug; SE3 uses strict_tp_cap_guard
					let sellBlockedBuy = false;
					for (const sideIdx of [0, 1] as const) {
						const sOrd = restingSell[sideIdx] as {
							px: number | null;
							ts: number;
						};
						const heldS = led.heldShares(sp.tokenIds[sideIdx]);
						const isRawBug = a === "SE2_Live_S2Ewma_RawSellBug";
						const isFixed = a === "SE3_Live_S2Ewma_FixedSell_StrictTP";
						if ((isRawBug || isFixed) && heldS > 0.05) {
							const sidePx = sideIdx === 0 ? pt.p0 : 1 - pt.p0;
							const sidePStar = sideIdx === 0 ? pStar0 : 1 - pStar0;
							const oppPx = 1 - sidePx;
							const avgCost = led.avgCost(sp.tokenIds[sideIdx]);
							const askTarget = snapPriceToTick(
								isRawBug
									? Math.max(sidePx + tick, sidePStar)
									: Math.max(sidePx + tick, avgCost + 0.02),
								tick,
								"SELL",
							);
							const sd = evaluateV3SellDecision({
								mode: isRawBug ? "raw" : "strict_tp_cap_guard",
								heldShares: heldS,
								entryBasis: avgCost,
								askPrice: askTarget,
								pStar: sidePStar,
								adverseFrozen: sidePStar < avgCost - 0.03,
								sellMinTpCents: isRawBug ? 0 : 2.0,
								nowMs: pt.tsMs,
								lastSellMs,
								postSellCooldownMs: isRawBug ? 0 : 120_000,
								...(isFixed
									? {
											lightLegBestBid: Math.max(tick, oppPx - tick),
											pairSum: 0.99,
											cumulativeSoldShares: cumSoldShares,
											marketCycleCapShares: 15,
										}
									: {}),
							});
							if (!sd.allowNewBuy) sellBlockedBuy = true;
							if (sd.emitSell && askTarget < 1 - tick) {
								if (sOrd.px !== askTarget) {
									sOrd.ts = pt.tsMs;
									sOrd.px = askTarget;
								}
							} else {
								sOrd.px = null;
							}
						} else {
							sOrd.px = null;
						}
					}

					const setBuyQuote = (idx: 0 | 1, newPx: number | null) => {
						const ord = resting[idx] as { px: number | null; ts: number };
						if (ord.px !== newPx) {
							ord.px = newPx;
							ord.ts = pt.tsMs;
						}
					};
					const warmed = !useBasis || basisState.count >= 3;
					const capHit =
						a === "SE3_Live_S2Ewma_FixedSell_StrictTP"
							? led.heldShares(sp.tokenIds[0]) +
									led.heldShares(sp.tokenIds[1]) +
									cumSoldShares >=
								15
							: led.heldShares(sp.tokenIds[0]) +
									led.heldShares(sp.tokenIds[1]) >=
								15;
					if (!warmed || capHit || sellBlockedBuy) {
						setBuyQuote(0, null);
						setBuyQuote(1, null);
						continue;
					}
					if (a === "SE4_PreGame_SlowSurface_S2Ewma") {
						if (!inPreWindow) {
							setBuyQuote(0, null);
							setBuyQuote(1, null);
							continue;
						}
						const e0 = pStar0 - pt.p0;
						const e1 = 1 - pStar0 - (1 - pt.p0);
						const px0 =
							e0 >= 0.02 && pStar0 >= 0.35 && pStar0 <= 0.85
								? snapPriceToTick(pt.p0 - tick, tick, "BUY")
								: null;
						const px1 =
							px0 === null &&
							e1 >= 0.02 &&
							1 - pStar0 >= 0.35 &&
							1 - pStar0 <= 0.85
								? snapPriceToTick(1 - pt.p0 - tick, tick, "BUY")
								: null;
						setBuyQuote(0, px0);
						setBuyQuote(1, px1);
					} else {
						if (preGame) {
							setBuyQuote(0, null);
							setBuyQuote(1, null);
							continue;
						}
						const px0 = snapPriceToTick(pStar0 - 0.015, tick, "BUY");
						const px1 = snapPriceToTick(1 - pStar0 - 0.015, tick, "BUY");
						setBuyQuote(0, px0 >= 0.1 && px0 <= 0.9 ? px0 : null);
						setBuyQuote(1, px1 >= 0.1 && px1 <= 0.9 ? px1 : null);
					}
				}
				led.settle(sp.tokenIds[0], spW === 0 ? 1 : 0);
				led.settle(sp.tokenIds[1], spW === 1 ? 1 : 0);
			}
			evPnls[a]?.push({
				split,
				pnl: led.netPnl(),
				cost: led.totalBuyCost,
				active,
				fills5,
				buyF: led.buyFills,
				sellF: led.sellFills,
				recon: led.reconError(),
			});
		}
	}

	const bssAll = brierSkillScore(predsBss, midsBss, ysBss);
	const bssRaw = brierSkillScore(predsRawBss, midsBss, ysBss);
	const tBonf = r3(bonferroniThreshold(PRE_REGISTERED_TRIALS, false));
	const scorecard: SimArmResult[] = [];
	for (const a of armNames) {
		const allRows = evPnls[a] ?? [];
		for (const sp of ["ALL", "DEV", "VAL", "LOCKBOX"] as const) {
			const rows =
				sp === "ALL" ? allRows : allRows.filter((r) => r.split === sp);
			const st = eventClusteredStats(rows.map((r) => r.pnl));
			const ft = decomposeFiveTermMarkout(rows.flatMap((r) => r.fills5));
			const fiveErr = Math.max(
				ft.conservationErrUsd,
				Math.abs(ft.netPnlUsd - st.total),
			);
			scorecard.push({
				arm: a,
				split: sp,
				nEvents: rows.length,
				nActiveEvents: rows.filter((r) => r.active).length,
				buyFills: rows.reduce((s, r) => s + r.buyF, 0),
				sellFills: rows.reduce((s, r) => s + r.sellF, 0),
				netPnl: r2(st.total),
				costDeployed: r2(rows.reduce((s, r) => s + r.cost, 0)),
				meanEvPnl: r3(st.mean),
				seEv: r3(st.se),
				tEv: r2(st.t),
				tBonf,
				exTop3: r2(st.exTop3),
				t1HalfSpreadCents: r2(ft.t1HalfSpreadCents),
				t2Toxicity60sCents: r2(ft.t2Toxicity60sCents),
				m60Cents: r2(ft.m60Cents),
				t3MacroDriftCents: r2(ft.t3MacroDriftCents),
				t4IncentivesUsd: r2(ft.t4IncentivesUsd),
				t5FeesUsd: r2(ft.t5FeesUsd),
				fiveTermReconErrUsd: fiveErr,
				bss: r4(bssAll),
				reconMaxErr: rows.reduce((m, r) => Math.max(m, r.recon), 0),
			});
		}
	}
	return {
		mode: "replay",
		generatedAt: new Date().toISOString(),
		preRegisteredTrials: PRE_REGISTERED_TRIALS,
		eventsDiscovered: rawEvents.length,
		sportBreakdown: countSports(rawEvents),
		totalConds,
		truncatedConds,
		truncatedPct: totalConds > 0 ? r1((truncatedConds / totalConds) * 100) : 0,
		sampleMarketMicro: sampleMicro,
		bssObs: predsBss.length,
		bssS2EwmaVsMid: r4(bssAll),
		bssRawVsMid: r4(bssRaw),
		caveat:
			"Hosted /v2/trades strict resting BUY/SELL trade-through replay (min 1s delay, causal ML lag >=1s, live tick_size snapped, $0 maker fee, 5-term markout conservation, alt totals dropped). Live capital remains BLOCK RELEASE unless full quant-proof-checklist clears.",
		scorecard,
	};
}

export interface R2MarketRow {
	readonly conditionId?: string;
	readonly slug?: string;
	readonly eventSlug?: string;
	readonly marketType?: string;
	readonly fills?: number;
	readonly costUsdc?: number;
	readonly valueUsdc?: number;
	readonly netUsdc?: number;
	readonly feesUsdc?: number;
	readonly makerRebateUsdc?: number;
	readonly settled?: boolean;
}

export interface R2FillRow {
	readonly t: number;
	readonly conditionId?: string;
	readonly tokenId?: string;
	readonly price: number;
	readonly shares: number;
	readonly side?: "BUY" | "SELL";
	readonly markout60sCents?: number | null;
	readonly markout300sCents?: number | null;
}

export interface R2ArmRow {
	readonly spec: string;
	readonly fillsCount: number;
	readonly marketsWithFills?: number;
	readonly settledNetUsdc: number;
	readonly feesUsdc?: number;
	readonly makerRebateUsdc?: number;
	readonly refusedByReason?: Readonly<Record<string, number>>;
	readonly markets?: readonly R2MarketRow[];
	readonly fills?: readonly R2FillRow[];
}

export interface R2BacktestRunInput {
	readonly runId: string;
	readonly bootId: string;
	readonly arms: readonly R2ArmRow[];
}

/** Pure pooled R2 spreads-only purity, 5-term markout & v3 SELL churn forensics analyzer. */
export function analyzeR2SpreadsRuns(
	runs: readonly R2BacktestRunInput[],
	nTrials = 6,
): {
	readonly runsAnalyzed: number;
	readonly boots: readonly string[];
	readonly tBonfOneSided: number;
	readonly arms: readonly Record<string, unknown>[];
} {
	const tBonf = bonferroniThreshold(nTrials, false);
	const nArms = runs[0]?.arms.length ?? 0;
	const baselineFills: number[] = [];
	const baselineInvCap: number[] = [];
	const summaries: Record<string, unknown>[] = [];
	for (let ai = 0; ai < nArms; ai += 1) {
		let fills = 0;
		let nonSpreads = 0;
		let altTotals = 0;
		let activeMkts = 0;
		let netUsd = 0;
		let feesUsd = 0;
		let rebateUsd = 0;
		let costUsd = 0;
		let m60Usd = 0;
		let m60Sh = 0;
		let m300Usd = 0;
		let m300Sh = 0;
		let invCap = 0;
		let mktCap = 0;
		let advFreeze = 0;
		let regimeFreeze = 0;
		let minT = Infinity;
		let maxT = -Infinity;
		const evNet = new Map<string, number>();
		const labelSpec = runs[0]?.arms[ai]?.spec ?? `arm_${ai}`;
		for (const run of runs) {
			const arm = run.arms[ai];
			if (!arm) continue;
			fills += arm.fillsCount;
			netUsd += arm.settledNetUsdc;
			feesUsd += arm.feesUsdc ?? 0;
			rebateUsd += arm.makerRebateUsdc ?? 0;
			const ref = arm.refusedByReason ?? {};
			invCap +=
				(ref.inventory_cap ?? 0) + (ref["inventory_cap:inventory_cap"] ?? 0);
			mktCap += (ref.market_cap ?? 0) + (ref["market_cap:market_cap"] ?? 0);
			advFreeze +=
				(ref.adverse_freeze ?? 0) + (ref["adverse_freeze:adverse_freeze"] ?? 0);
			for (const [k, v] of Object.entries(ref)) {
				if (k.startsWith("regime_freeze")) regimeFreeze += v;
			}
			for (const m of arm.markets ?? []) {
				const mt = String(m.marketType ?? "").toLowerCase();
				const sl = String(m.slug ?? "").toLowerCase();
				if (mt === "spreads" || sl.includes("-spread-")) {
					if ((m.fills ?? 0) > 0) {
						activeMkts += 1;
						costUsd += m.costUsdc ?? 0;
						const ev = String(m.eventSlug ?? run.bootId);
						evNet.set(ev, (evNet.get(ev) ?? 0) + (m.netUsdc ?? 0));
					}
				} else if ((m.fills ?? 0) > 0) {
					nonSpreads += m.fills ?? 0;
					if (mt === "totals" || sl.includes("-total-"))
						altTotals += m.fills ?? 0;
				}
			}
			for (const f of arm.fills ?? []) {
				if (f.t < minT) minT = f.t;
				if (f.t > maxT) maxT = f.t;
				if (
					typeof f.markout60sCents === "number" &&
					Number.isFinite(f.markout60sCents)
				) {
					m60Usd += (f.markout60sCents / 100) * f.shares;
					m60Sh += f.shares;
				}
				if (
					typeof f.markout300sCents === "number" &&
					Number.isFinite(f.markout300sCents)
				) {
					m300Usd += (f.markout300sCents / 100) * f.shares;
					m300Sh += f.shares;
				}
			}
		}
		baselineFills[ai] = fills;
		baselineInvCap[ai] = invCap;
		const bF = baselineFills[0] || 0;
		const bI = baselineInvCap[0] || 0;
		const st = eventClusteredStats([...evNet.values()]);
		const d60To300Usd = m300Usd - m60Usd;
		const d60ToSettleUsd = netUsd - m60Usd + feesUsd;
		const d300ToSettleUsd = netUsd - m300Usd + feesUsd;
		summaries.push({
			armIndex: ai,
			spec: labelSpec,
			spreadsOnlyPure: nonSpreads === 0 && altTotals === 0,
			nonSpreadsFills: nonSpreads,
			altTotalsFills: altTotals,
			activeMarkets: activeMkts,
			nActiveEvents: st.n,
			fills,
			fillMultVsArm0: bF > 0 ? r2(fills / bF) : null,
			costUsd: r2(costUsd),
			netUsd: r2(netUsd),
			edgeBps: costUsd > EPS ? r1((netUsd / costUsd) * 10_000) : null,
			meanEvUsd: r2(st.mean),
			seEvUsd: r2(st.se),
			tEv: r2(st.t),
			exTop3Usd: r2(st.exTop3),
			m60Cents: m60Sh > EPS ? r1((m60Usd / m60Sh) * 100) : null,
			m60Usd: r2(m60Usd),
			d60To300Usd: r2(d60To300Usd),
			m300Cents: m300Sh > EPS ? r1((m300Usd / m300Sh) * 100) : null,
			m300Usd: r2(m300Usd),
			t3Drift60sToSettleUsd: r2(d60ToSettleUsd),
			d300ToSettleUsd: r2(d300ToSettleUsd),
			t4IncentivesUsd: 0,
			t5FeesUsd: r2(feesUsd),
			rebateDiagUsd: r2(rebateUsd),
			inventoryCapCycles: invCap,
			inventoryCapDropPctVsArm0: bI > 0 ? r1(((invCap - bI) / bI) * 100) : null,
			marketCapCycles: mktCap,
			adverseFreezeCycles: advFreeze,
			regimeFreezeCycles: regimeFreeze,
			activeSpanHours:
				Number.isFinite(minT) && Number.isFinite(maxT) && maxT > minT
					? r2((maxT - minT) / 3_600_000)
					: 0,
		});
	}
	return {
		runsAnalyzed: runs.length,
		boots: runs.map((r) => r.bootId),
		tBonfOneSided: r3(tBonf),
		arms: summaries,
	};
}

async function runShadowMode(durationSec: number): Promise<unknown> {
	const events = await discoverCoupledEvents({
		closed: false,
		targetEvents: 8,
		maxPages: 2,
	});
	const tokenToRole = new Map<
		string,
		{
			evSlug: string;
			kind: "ml" | "spread";
			sport: SportKey;
			condId: string;
			isToken0: boolean;
		}
	>();
	const engines = new Map<string, StreamingFeatureEngine>();
	const tokenIds: string[] = [];
	const spreadByEv = new Map<string, CoupledEvent>();
	for (const ev of events) {
		spreadByEv.set(ev.slug, ev);
		const addTok = (
			tid: string,
			kind: "ml" | "spread",
			condId: string,
			isToken0: boolean,
		) => {
			if (tokenIds.includes(tid)) return;
			tokenIds.push(tid);
			tokenToRole.set(tid, {
				evSlug: ev.slug,
				kind,
				sport: ev.sport,
				condId,
				isToken0,
			});
			if (isToken0) {
				engines.set(
					tid,
					createStreamingFeatureEngine({ endDateMs: ev.endDateMs }),
				);
			}
		};
		addTok(ev.ml.tokenIds[0], "ml", ev.ml.conditionId, true);
		for (const sp of ev.spreads.slice(0, 2)) {
			addTok(sp.tokenIds[0], "spread", sp.conditionId, true);
		}
	}
	if (tokenIds.length === 0) {
		return {
			mode: "shadow",
			generatedAt: new Date().toISOString(),
			eventsFound: 0,
			durationSec: 0,
			frames: 0,
			note: "No live/upcoming coupled NBA/NHL/CBB ML+Spread events active right now.",
		};
	}

	const lastMid = new Map<string, number>();
	const triggers: Array<{
		tMs: number;
		evSlug: string;
		dMlCents: number;
		spreadTid: string;
		spMid0: number;
	}> = [];
	const leadLagStats: Record<string, number[]> = {
		"1s": [],
		"5s": [],
		"15s": [],
		"60s": [],
	};
	const resolvedTriggers = new Set<string>();
	let frames = 0;
	let tradeEvents = 0;
	let priceChanges = 0;
	let snapObiL5NonNull = 0;
	let maxHawkes = 0;
	let reconnects = 0;
	const startMs = Date.now();
	const endMs = startMs + durationSec * 1000;

	await new Promise<void>((resolve) => {
		let closed = false;
		const finish = () => {
			if (closed) return;
			closed = true;
			clearTimeout(stopTimer);
			resolve();
		};
		const stopTimer = setTimeout(finish, durationSec * 1000 + 2_000);
		const connect = () => {
			if (closed || Date.now() >= endMs) return finish();
			const ws = new WebSocket(WS_URL);
			ws.addEventListener("open", () => {
				ws.send(JSON.stringify({ assets_ids: tokenIds, type: "market" }));
			});
			ws.addEventListener("message", (evt) => {
				frames += 1;
				const now = Date.now();
				if (now >= endMs) {
					ws.close();
					return finish();
				}
				let payload: unknown;
				try {
					payload = JSON.parse(String(evt.data));
				} catch {
					return;
				}
				const msgs = Array.isArray(payload) ? payload : [payload];
				for (const msg of msgs as Array<Record<string, unknown>>) {
					const et = String(msg.event_type ?? "");
					if (et === "book") {
						const tid = String(msg.asset_id ?? "");
						const role = tokenToRole.get(tid);
						if (!role?.isToken0) continue;
						const bids = Array.isArray(msg.bids) ? msg.bids : [];
						const asks = Array.isArray(msg.asks) ? msg.asks : [];
						const parseLvl = (arr: unknown[]) =>
							arr
								.slice(0, 5)
								.map((x) => {
									const o = x as { price?: string; size?: string };
									return {
										price: Number(o.price ?? 0),
										size: Number(o.size ?? 0),
									};
								})
								.filter((l) => l.price > 0 && l.price < 1 && l.size >= 0);
						const tb = parseLvl(bids).sort((a, b) => b.price - a.price);
						const ta = parseLvl(asks).sort((a, b) => a.price - b.price);
						if (tb[0] && ta[0] && tb[0].price < ta[0].price) {
							const mid = 0.5 * (tb[0].price + ta[0].price);
							const prev = lastMid.get(tid);
							lastMid.set(tid, mid);
							const eng = engines.get(tid);
							if (eng) {
								const s = eng.observeBook({
									observedAtMs: now,
									bestBid: tb[0].price,
									bestBidShares: tb[0].size,
									bestAsk: ta[0].price,
									bestAskShares: ta[0].size,
									topBids: tb,
									topAsks: ta,
								});
								if (s.obiL5 !== null) snapObiL5NonNull += 1;
								if (s.hawkesLambda !== null && s.hawkesLambda > maxHawkes) {
									maxHawkes = s.hawkesLambda;
								}
							}
							if (
								role.kind === "ml" &&
								prev !== undefined &&
								Math.abs(mid - prev) >= 0.02
							) {
								const ev = spreadByEv.get(role.evSlug);
								const spTid = ev?.spreads[0]?.tokenIds[0];
								const spMid = spTid ? lastMid.get(spTid) : undefined;
								if (spTid && spMid !== undefined) {
									triggers.push({
										tMs: now,
										evSlug: role.evSlug,
										dMlCents: (mid - prev) * 100,
										spreadTid: spTid,
										spMid0: spMid,
									});
								}
							}
						}
					} else if (et === "price_change") {
						priceChanges += 1;
					} else if (et === "last_trade_price") {
						tradeEvents += 1;
						const tid = String(msg.asset_id ?? "");
						const eng = engines.get(tid);
						if (eng) {
							eng.observeTrade({
								observedAtMs: now,
								price: Number(msg.price ?? 0),
								size: Number(msg.size ?? 0),
								side:
									String(msg.side ?? "").toUpperCase() === "SELL"
										? "SELL"
										: "BUY",
							});
						}
					}
					// Resolve mature lead-lag observations
					for (const [label, hMs] of [
						["1s", 1_000],
						["5s", 5_000],
						["15s", 15_000],
						["60s", 60_000],
					] as const) {
						for (const tr of triggers) {
							const doneKey = `${tr.tMs}:${label}`;
							if (resolvedTriggers.has(doneKey)) continue;
							if (now >= tr.tMs + hMs) {
								const spNow = lastMid.get(tr.spreadTid);
								if (spNow !== undefined) {
									const dir = Math.sign(tr.dMlCents);
									leadLagStats[label]?.push(dir * (spNow - tr.spMid0) * 100);
								}
								resolvedTriggers.add(doneKey);
							}
						}
					}
				}
			});
			ws.addEventListener("close", () => {
				if (!closed && Date.now() < endMs) {
					reconnects += 1;
					setTimeout(connect, 1_000);
				}
			});
			ws.addEventListener("error", () => {});
		};
		connect();
	});

	const meanOf = (arr: number[]) =>
		arr.length > 0 ? r3(arr.reduce((a, b) => a + b, 0) / arr.length) : null;
	return {
		mode: "shadow",
		generatedAt: new Date().toISOString(),
		durationSec: Math.round((Date.now() - startMs) / 100) / 10,
		eventsFound: events.length,
		sportBreakdown: countSports(events),
		eventSlugs: events.map((e) => e.slug),
		tokensSubscribed: tokenIds.length,
		frames,
		priceChanges,
		tradeEvents,
		reconnects,
		snapObiL5NonNull,
		maxHawkes: Math.round(maxHawkes * 1000) / 1000,
		mlJumpTriggers: triggers.length,
		leadLagMeanFollowCents: {
			"1s": {
				n: leadLagStats["1s"]?.length ?? 0,
				meanCents: meanOf(leadLagStats["1s"] ?? []),
			},
			"5s": {
				n: leadLagStats["5s"]?.length ?? 0,
				meanCents: meanOf(leadLagStats["5s"] ?? []),
			},
			"15s": {
				n: leadLagStats["15s"]?.length ?? 0,
				meanCents: meanOf(leadLagStats["15s"] ?? []),
			},
			"60s": {
				n: leadLagStats["60s"]?.length ?? 0,
				meanCents: meanOf(leadLagStats["60s"] ?? []),
			},
		},
	};
}

function getArg(args: string[], flag: string, fallback: string): string {
	const i = args.indexOf(flag);
	return i >= 0 && args[i + 1] ? (args[i + 1] as string) : fallback;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const mode = getArg(args, "--mode", "replay");
	let result: unknown;
	if (mode === "exemplar") {
		result = await runExemplarMode(Number(getArg(args, "--max-events", "10")));
	} else if (mode === "shadow") {
		result = await runShadowMode(Number(getArg(args, "--duration-sec", "420")));
	} else if (mode === "r2-forensics") {
		const inputPath = getArg(args, "--input", "");
		if (!inputPath) {
			throw new Error("--mode r2-forensics requires --input <json-path>");
		}
		const runs = JSON.parse(
			fs.readFileSync(inputPath, "utf8"),
		) as R2BacktestRunInput[];
		result = {
			mode: "r2-forensics",
			generatedAt: new Date().toISOString(),
			...analyzeR2SpreadsRuns(runs, Number(getArg(args, "--trials", "6"))),
		};
	} else {
		result = await runReplayMode(Number(getArg(args, "--max-events", "100")));
	}
	const json = JSON.stringify(result, null, 2);
	const outPath =
		process.env.POLY_RESEARCH_RESULT_FILE || getArg(args, "--out", "");
	if (outPath) {
		fs.mkdirSync(path.dirname(outPath), { recursive: true });
		fs.writeFileSync(outPath, json);
	}
	process.stdout.write(`${json.slice(0, 12000)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
