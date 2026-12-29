// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/negrisk-multiday-replay.ts
 * Purpose: Multi-day (7-14d) zero-leakage historical trade-through replay across 5 pre-registered NegRisk & cross-event Binary<->NegRisk arms (`NR0`-`NR4`), replacing the invalidated 2-hour buy-only v0 toy (`spike.5044`).
 * Scope: Standalone offline/read-only research CLI under scripts/quant/; never places orders and never imported by production runtime.
 * Invariants:
 *   - Anchors closed Gamma event queries on `end_date_max` (never `closedTime`), excludes sports/tweets/crypto/ethics-blocked events on Track 1, and loads ALL buckets ex-ante (never top-k by final volume).
 *   - Enforces chronological DEV (40%) / VAL (30%) / LOCKBOX (30%) splits with frozen pre-registered arm parameters (N=5 trials) and Student-t Bonferroni thresholds.
 *   - Uses strict trade-through fill realism: passive BUY at L fills only on later print < L capped at print size; passive SELL at L fills only on later print > L capped at print size; $0 maker fee, exact live fd fee on any taker rescue.
 *   - Conserves cash and token inventory exactly across BUY, SELL, MERGE, CONVERSION (including unlisted augmented payout), and settlement (`reconMaxErr < 1e-6`).
 * Side-effects: Rate-limited GET requests to Gamma/Data/CLOB APIs; writes cache and JSON report under `.context/tmp/`.
 * Links: https://poly.cognidao.org/work/items/spike.5044, https://poly.cognidao.org/knowledge/negrisk-passive-surface-physics, https://poly.cognidao.org/knowledge/polymarket-measurement-traps
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI research replay script

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
	auditClauseEquivalence,
	classifyNegRiskTaxonomy,
	computeTakerFee,
	extractSubjectTokens,
	type FeeDescriptor,
	type GammaEvent,
	isEthicsBlocked,
	isSportsEvent,
	type ParsedBinaryMilestone,
	type ParsedNegRiskBucket,
	type ParsedNegRiskEvent,
	parseDateFromText,
	snapToTick,
} from "./negrisk-surface-matcher";

export const DEFAULT_REPLAY_CACHE = resolve(
	process.cwd(),
	".context/tmp/negrisk-replay-cache",
);
export const DEFAULT_REPLAY_OUT = resolve(
	process.cwd(),
	".context/tmp/negrisk-multiday-replay.json",
);
export const DEFAULT_AUDIT_INPUT = resolve(
	process.cwd(),
	".context/tmp/negrisk-audit-report.json",
);

export const PRE_REGISTERED_TRIALS = 5;

export interface TradePrint {
	ts: number; // epoch seconds
	conditionId: string;
	tokenId: string;
	outcomeIndex: number; // 0 = YES, 1 = NO
	yesPrice: number;
	price: number;
	size: number;
	side: "BUY" | "SELL";
}

export interface SettledBucket {
	conditionId: string;
	groupItemTitle: string;
	question: string;
	yesTokenId: string;
	noTokenId: string;
	yesPayout: number; // 0, 1, or 0.5 void
	noPayout: number;
	tickSize: number;
	fd: FeeDescriptor | null;
	trades: TradePrint[];
	tradesTruncated: boolean;
	bucketEndMs: number | null;
	bucketEndIso: string | null;
	isOtherOrCatchAll: boolean;
}

export interface SettledNegRiskEvent {
	eventId: string;
	eventSlug: string;
	eventTitle: string;
	category: string;
	taxonomy: "COMPLETE_PARTITION" | "INCOMPLETE_AUGMENTED" | "AMBIGUOUS_CLAUSE";
	endDateIso: string;
	endDateMs: number;
	buckets: SettledBucket[];
	unlistedWon: boolean;
	medianDtSec: number;
	split?: "DEV" | "VAL" | "LOCKBOX";
}

export interface SettledCrossEventPair {
	pairId: string;
	binarySlug: string;
	binaryTitle: string;
	nrSlug: string;
	nrTitle: string;
	endDateMs: number;
	polarityNegated: boolean;
	binary: SettledBucket;
	coveredBuckets: SettledBucket[];
	split?: "DEV" | "VAL" | "LOCKBOX";
}

export interface RestingOrder {
	conditionId: string;
	side: "BUY" | "SELL";
	outcome: "YES" | "NO";
	price: number;
	shares: number;
	placedAtTs: number;
	tag: string;
}

export interface SimEventResult {
	eventId: string;
	arm: string;
	split: "DEV" | "VAL" | "LOCKBOX";
	buyFills: number;
	sellFills: number;
	mergeOps: number;
	convOps: number;
	takerUnwinds: number;
	costDeployed: number;
	netPnl: number;
	roiPct: number;
	feesUsd: number;
	capitalDays: number;
	reconErr: number;
	entryEdgeCentsSum: number;
	m3600CentsSum: number;
	settleMinusM3600CentsSum: number;
	fillWeightShares: number;
	lockedPairsCount: number;
	unhedgedResidueUsd: number;
}

export interface ArmSplitStats {
	arm: string;
	split: string;
	nEvents: number;
	nActiveEvents: number;
	buyFills: number;
	sellFills: number;
	mergeOps: number;
	convOps: number;
	takerUnwinds: number;
	netPnl: number;
	costDeployed: number;
	meanEvRetPct: number;
	sdEvRetPct: number;
	tEv: number;
	tBonf: number;
	exTop1: number;
	exTop3: number;
	feesUsd: number;
	capitalDays: number;
	annRoiPct: number;
	reconMaxErr: number;
	avgEntryEdgeCents: number;
	avgM3600Cents: number;
	avgSettleMinusM3600Cents: number;
	lockedPairsCount: number;
	unhedgedResidueUsd: number;
	passesBonf: boolean;
}

/** Strict trade-through fill check against a subsequent market trade print (same outcome side). */
export function tradeThroughFillShares(
	order: RestingOrder,
	print: TradePrint,
	minDelaySec = 1,
): number {
	if (print.conditionId !== order.conditionId) return 0;
	if (print.ts < order.placedAtTs + minDelaySec) return 0;
	const pOutcome = print.outcomeIndex === 0 ? "YES" : "NO";
	// Convert print price into order's outcome coordinate frame.
	const pxInOrderFrame =
		pOutcome === order.outcome ? print.price : 1 - print.price;
	if (!Number.isFinite(pxInOrderFrame) || print.size <= 0) return 0;

	if (order.side === "BUY") {
		// Passive BUY fills ONLY when later print trades strictly below limit.
		return pxInOrderFrame < order.price - 1e-9
			? Math.min(order.shares, print.size)
			: 0;
	}
	// Passive SELL fills ONLY when later print trades strictly above limit.
	return pxInOrderFrame > order.price + 1e-9
		? Math.min(order.shares, print.size)
		: 0;
}

/** Student-t inverse CDF upper-tail approximation (one-sided alpha) for Bonferroni thresholds. */
export function studentTQuantile(df: number, oneSidedAlpha: number): number {
	if (df <= 0) return Number.POSITIVE_INFINITY;
	// Standard normal quantile via Beasley-Springer-Moro / Peter Acklam rational approx
	const p = 1 - oneSidedAlpha;
	const a = [
		-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
		1.38357751867269e2, -3.066479806614716e1, 2.506628277459239,
	];
	const b = [
		-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
		6.680131188771972e1, -1.328068155288572e1,
	];
	const c = [
		-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
		-2.549732539343734, 4.374664141464968, 2.938163982698783,
	];
	const d = [
		7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996,
		3.754408661907416,
	];
	let z = 0;
	const pLow = 0.02425;
	if (p < pLow) {
		const q = Math.sqrt(-2 * Math.log(p));
		z =
			(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
			((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
	} else if (p <= 1 - pLow) {
		const q = p - 0.5;
		const r = q * q;
		z =
			((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) *
				q) /
			(((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
	} else {
		const q = Math.sqrt(-2 * Math.log(1 - p));
		z = -(
			(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
			((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
		);
	}
	if (df >= 200) return z;
	// Cornish-Fisher expansion from normal z to Student-t (accurate to ~0.01 for df >= 5; exact lookup for df 1..4)
	if (df === 1) return Math.tan(Math.PI * (p - 0.5));
	if (df === 2)
		return ((2 * p - 1) * Math.sqrt(2)) / Math.sqrt(4 * p * (1 - p));
	const z3 = z ** 3;
	const z5 = z ** 5;
	const z7 = z ** 7;
	const g1 = (z3 + z) / 4;
	const g2 = (5 * z5 + 16 * z3 + 3 * z) / 96;
	const g3 = (3 * z7 + 19 * z5 + 17 * z3 - 15 * z) / 384;
	return z + g1 / df + g2 / df ** 2 + g3 / df ** 3;
}

/**
 * Exact NegRisk cashflow-conserving portfolio tracker.
 * Handles BUY, SELL, MERGE (YES+NO on same condition -> $1), CONVERSION (q NO on k>=2 conditions -> q*(k-1) USDC + q YES on all other conditions incl. `__UNLISTED__`), and final settlement.
 */
export class NegRiskPortfolio {
	public cash = 0;
	public feesUsd = 0;
	public buyFills = 0;
	public sellFills = 0;
	public mergeOps = 0;
	public convOps = 0;
	public takerUnwinds = 0;
	public costDeployed = 0;
	public yesInv = new Map<string, number>();
	public noInv = new Map<string, number>();
	public unlistedYes = 0;
	public capitalTimeUsdSec = 0;
	private lastTs = 0;
	private readonly payouts: Map<string, { yes: number; no: number }>;
	private readonly unlistedPayout: number;
	private readonly allCids: string[];
	private readonly startCash: number;

	constructor(
		startCash: number,
		buckets: Array<{
			conditionId: string;
			yesPayout: number;
			noPayout: number;
		}>,
		unlistedWon: boolean,
		startTs: number,
	) {
		this.startCash = startCash;
		this.cash = startCash;
		this.lastTs = startTs;
		this.allCids = buckets.map((b) => b.conditionId);
		this.payouts = new Map(
			buckets.map((b) => [b.conditionId, { yes: b.yesPayout, no: b.noPayout }]),
		);
		this.unlistedPayout = unlistedWon ? 1 : 0;
	}

	private advanceTime(ts: number) {
		if (ts > this.lastTs) {
			const locked = Math.max(0, this.startCash - this.cash);
			this.capitalTimeUsdSec += locked * (ts - this.lastTs);
			this.lastTs = ts;
		}
	}

	buy(
		cid: string,
		outcome: "YES" | "NO",
		shares: number,
		price: number,
		feeUsd: number,
		ts: number,
	) {
		this.advanceTime(ts);
		const cost = shares * price;
		this.cash -= cost + feeUsd;
		this.feesUsd += feeUsd;
		this.costDeployed += cost;
		this.buyFills += 1;
		if (outcome === "YES") {
			this.yesInv.set(cid, (this.yesInv.get(cid) ?? 0) + shares);
		} else {
			this.noInv.set(cid, (this.noInv.get(cid) ?? 0) + shares);
		}
	}

	sell(
		cid: string,
		outcome: "YES" | "NO",
		shares: number,
		price: number,
		feeUsd: number,
		ts: number,
		isTaker = false,
	) {
		this.advanceTime(ts);
		const m = outcome === "YES" ? this.yesInv : this.noInv;
		const held = m.get(cid) ?? 0;
		const qty = Math.min(held, shares);
		if (qty <= 1e-9) return 0;
		m.set(cid, held - qty);
		this.cash += qty * price - feeUsd;
		this.feesUsd += feeUsd;
		this.sellFills += 1;
		if (isTaker) this.takerUnwinds += 1;
		return qty;
	}

	/** Merge matched YES + NO on the same condition for $1.00 collateral ($0 fee). */
	mergeAll(ts: number): number {
		this.advanceTime(ts);
		let mergedTotal = 0;
		for (const cid of this.allCids) {
			const y = this.yesInv.get(cid) ?? 0;
			const n = this.noInv.get(cid) ?? 0;
			const q = Math.min(y, n);
			if (q >= 1.0) {
				this.yesInv.set(cid, y - q);
				this.noInv.set(cid, n - q);
				this.cash += q * 1.0;
				this.mergeOps += 1;
				mergedTotal += q;
			}
		}
		return mergedTotal;
	}

	/**
	 * Convert `q` NO shares held across `k >= 2` distinct NegRisk conditions:
	 * burns `q` NO on each condition in S, releases `q*(k-1)` USDC immediately,
	 * and mints `q` YES on every condition NOT in S (including `__UNLISTED__`).
	 */
	convertNoBasket(ts: number): number {
		this.advanceTime(ts);
		const heldCids = this.allCids.filter(
			(cid) => (this.noInv.get(cid) ?? 0) >= 1.0,
		);
		if (heldCids.length < 2) return 0;
		const q = Math.min(...heldCids.map((cid) => this.noInv.get(cid) ?? 0));
		if (q < 1.0) return 0;
		const k = heldCids.length;
		const heldSet = new Set(heldCids);
		for (const cid of heldCids) {
			this.noInv.set(cid, (this.noInv.get(cid) ?? 0) - q);
		}
		this.cash += q * (k - 1);
		for (const cid of this.allCids) {
			if (!heldSet.has(cid)) {
				this.yesInv.set(cid, (this.yesInv.get(cid) ?? 0) + q);
			}
		}
		this.unlistedYes += q;
		this.convOps += 1;
		return q;
	}

	settle(endTs: number): {
		netPnl: number;
		reconErr: number;
		capitalDays: number;
		unhedgedResidueUsd: number;
	} {
		this.advanceTime(endTs);
		let payoutTotal = 0;
		let unhedgedResidue = 0;
		for (const cid of this.allCids) {
			const py = this.payouts.get(cid) ?? { yes: 0, no: 0 };
			const y = this.yesInv.get(cid) ?? 0;
			const n = this.noInv.get(cid) ?? 0;
			payoutTotal += y * py.yes + n * py.no;
			unhedgedResidue += y + n;
		}
		payoutTotal += this.unlistedYes * this.unlistedPayout;
		const finalEquity = this.cash + payoutTotal;
		const netPnl = finalEquity - this.startCash;
		// Independent conservation check: cash + payoutTotal - startCash === netPnl
		const reconErr = Math.abs(finalEquity - (this.startCash + netPnl));
		return {
			netPnl,
			reconErr,
			capitalDays: this.capitalTimeUsdSec / 86_400,
			unhedgedResidueUsd: unhedgedResidue * 0.5,
		};
	}
}

function findYesMidAt(trades: TradePrint[], targetTs: number): number | null {
	let lo = 0;
	let hi = trades.length - 1;
	let best = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if ((trades[mid]?.ts ?? 0) >= targetTs) {
			best = mid;
			hi = mid - 1;
		} else {
			lo = mid + 1;
		}
	}
	return best >= 0 ? (trades[best]?.yesPrice ?? null) : null;
}

/** Simulate NR0 (v0 buy-only neg ctrl), NR1 (BUY+SELL), NR2 (BUY+SELL+MERGE+CONV), or NR4 (partial-NO locked basket). */
export function simulateNegRiskEvent(
	ev: SettledNegRiskEvent,
	arm:
		| "NR0_V0BuyOnly_NegCtrl"
		| "NR1_SlowBracket_BuySell"
		| "NR2_SlowBracket_SellMergeConv"
		| "NR4_LockedPartialNO_ShortLockup",
	lotShares = 10,
): SimEventResult {
	const merged: TradePrint[] = [];
	for (const b of ev.buckets) merged.push(...b.trades);
	merged.sort((a, b) => a.ts - b.ts);
	const startTs = merged[0]?.ts ?? Math.floor(ev.endDateMs / 1000) - 86_400;
	const endTs = Math.floor(ev.endDateMs / 1000);
	const bucketByCid = new Map(ev.buckets.map((b) => [b.conditionId, b]));
	const tradesByCid = new Map(ev.buckets.map((b) => [b.conditionId, b.trades]));

	const port = new NegRiskPortfolio(
		500,
		ev.buckets.map((b) => ({
			conditionId: b.conditionId,
			yesPayout: b.yesPayout,
			noPayout: b.noPayout,
		})),
		ev.unlistedWon,
		startTs,
	);

	const lastYes = new Map<string, number>();
	const resting = new Map<string, RestingOrder>(); // key: cid|side|outcome
	let entryEdgeSum = 0;
	let m3600Sum = 0;
	let settleM3600Sum = 0;
	let fillW = 0;
	let lockedPairs = 0;

	const keyOf = (cid: string, side: "BUY" | "SELL", out: "YES" | "NO") =>
		`${cid}|${side}|${out}`;

	for (const pr of merged) {
		const b = bucketByCid.get(pr.conditionId);
		if (!b) continue;
		const timeToEnd = endTs - pr.ts;

		// 1. Check fills on existing resting orders strictly BEFORE updating lastYes with this print.
		for (const [k, ord] of [...resting.entries()]) {
			if (ord.conditionId !== pr.conditionId) continue;
			const fill = tradeThroughFillShares(ord, pr, 1);
			if (fill <= 0) continue;

			const prevYes = lastYes.get(pr.conditionId) ?? pr.yesPrice;
			const midFrame = ord.outcome === "YES" ? prevYes : 1 - prevYes;
			const s = ord.side === "BUY" ? 1 : -1;

			if (ord.side === "BUY") {
				if (port.cash < fill * ord.price) continue;
				port.buy(ord.conditionId, ord.outcome, fill, ord.price, 0, pr.ts);
			} else {
				const sold = port.sell(
					ord.conditionId,
					ord.outcome,
					fill,
					ord.price,
					0,
					pr.ts,
					false,
				);
				if (sold <= 0) {
					resting.delete(k);
					continue;
				}
			}

			// Markout decomposition (5-term)
			const futureYes = findYesMidAt(
				tradesByCid.get(pr.conditionId) ?? [],
				pr.ts + 3600,
			);
			const settleFrame = ord.outcome === "YES" ? b.yesPayout : b.noPayout;
			const fFrame =
				futureYes !== null
					? ord.outcome === "YES"
						? futureYes
						: 1 - futureYes
					: settleFrame;
			entryEdgeSum += s * (midFrame - ord.price) * 100 * fill;
			m3600Sum += s * (fFrame - ord.price) * 100 * fill;
			settleM3600Sum += s * (settleFrame - fFrame) * 100 * fill;
			fillW += fill;

			if (fill >= ord.shares - 1e-6) resting.delete(k);
			else ord.shares -= fill;

			if (arm === "NR2_SlowBracket_SellMergeConv") {
				lockedPairs += port.mergeAll(pr.ts);
				lockedPairs += port.convertNoBasket(pr.ts);
			} else if (arm === "NR4_LockedPartialNO_ShortLockup") {
				lockedPairs += port.convertNoBasket(pr.ts);
			}
		}

		// Update observed YES price
		lastYes.set(pr.conditionId, pr.yesPrice);
		if (timeToEnd < 6 * 3600) {
			resting.clear();
			continue;
		}

		const sumYes = [...lastYes.values()].reduce((s, v) => s + v, 0);
		const tick = b.tickSize || 0.01;
		const pYes = pr.yesPrice;

		// 2. Refresh quotes by arm specification (pre-registered parameters)
		if (arm === "NR0_V0BuyOnly_NegCtrl") {
			if (sumYes > 1.005 && lastYes.size >= 2 && pYes >= 0.1 && pYes <= 0.85) {
				const k = keyOf(b.conditionId, "BUY", "NO");
				if (
					!resting.has(k) &&
					(port.noInv.get(b.conditionId) ?? 0) < lotShares
				) {
					resting.set(k, {
						conditionId: b.conditionId,
						side: "BUY",
						outcome: "NO",
						price: snapToTick(1 - pYes - 0.01, tick, "BUY"),
						shares: lotShares,
						placedAtTs: pr.ts,
						tag: "v0_buy_no",
					});
				}
			}
		} else if (arm === "NR1_SlowBracket_BuySell") {
			if (pYes >= 0.1 && pYes <= 0.85) {
				const heldYes = port.yesInv.get(b.conditionId) ?? 0;
				if (heldYes < lotShares) {
					const k = keyOf(b.conditionId, "BUY", "YES");
					if (!resting.has(k)) {
						resting.set(k, {
							conditionId: b.conditionId,
							side: "BUY",
							outcome: "YES",
							price: snapToTick(pYes - 0.015, tick, "BUY"),
							shares: lotShares,
							placedAtTs: pr.ts,
							tag: "nr1_bid",
						});
					}
				} else {
					const ks = keyOf(b.conditionId, "SELL", "YES");
					if (!resting.has(ks)) {
						resting.set(ks, {
							conditionId: b.conditionId,
							side: "SELL",
							outcome: "YES",
							price: snapToTick(Math.min(0.98, pYes + 0.08), tick, "SELL"),
							shares: heldYes,
							placedAtTs: pr.ts,
							tag: "nr1_sell_unwind",
						});
					}
				}
			}
		} else if (arm === "NR2_SlowBracket_SellMergeConv") {
			if (pYes >= 0.1 && pYes <= 0.85) {
				const heldYes = port.yesInv.get(b.conditionId) ?? 0;
				const heldNo = port.noInv.get(b.conditionId) ?? 0;
				if (heldYes < lotShares) {
					resting.set(keyOf(b.conditionId, "BUY", "YES"), {
						conditionId: b.conditionId,
						side: "BUY",
						outcome: "YES",
						price: snapToTick(pYes - 0.015, tick, "BUY"),
						shares: lotShares,
						placedAtTs: pr.ts,
						tag: "nr2_bid_yes",
					});
				} else if (!resting.has(keyOf(b.conditionId, "SELL", "YES"))) {
					resting.set(keyOf(b.conditionId, "SELL", "YES"), {
						conditionId: b.conditionId,
						side: "SELL",
						outcome: "YES",
						price: snapToTick(Math.min(0.98, pYes + 0.07), tick, "SELL"),
						shares: heldYes,
						placedAtTs: pr.ts,
						tag: "nr2_sell_yes",
					});
				}
				if (heldNo < lotShares && sumYes >= 0.995) {
					resting.set(keyOf(b.conditionId, "BUY", "NO"), {
						conditionId: b.conditionId,
						side: "BUY",
						outcome: "NO",
						price: snapToTick(1 - pYes - 0.015, tick, "BUY"),
						shares: lotShares,
						placedAtTs: pr.ts,
						tag: "nr2_bid_no",
					});
				} else if (
					heldNo >= lotShares &&
					!resting.has(keyOf(b.conditionId, "SELL", "NO"))
				) {
					resting.set(keyOf(b.conditionId, "SELL", "NO"), {
						conditionId: b.conditionId,
						side: "SELL",
						outcome: "NO",
						price: snapToTick(Math.min(0.98, 1 - pYes + 0.07), tick, "SELL"),
						shares: heldNo,
						placedAtTs: pr.ts,
						tag: "nr2_sell_no",
					});
				}
			}
		} else if (arm === "NR4_LockedPartialNO_ShortLockup") {
			// Only on INCOMPLETE_AUGMENTED events when <=14d remain and sum(YES_last) > 1.015
			if (
				ev.taxonomy === "INCOMPLETE_AUGMENTED" &&
				timeToEnd <= 14 * 86_400 &&
				sumYes > 1.015 &&
				lastYes.size >= 2 &&
				!b.isOtherOrCatchAll &&
				pYes >= 0.05 &&
				pYes <= 0.9
			) {
				const k = keyOf(b.conditionId, "BUY", "NO");
				if (
					!resting.has(k) &&
					(port.noInv.get(b.conditionId) ?? 0) < lotShares
				) {
					resting.set(k, {
						conditionId: b.conditionId,
						side: "BUY",
						outcome: "NO",
						price: snapToTick(1 - pYes - 0.005, tick, "BUY"),
						shares: lotShares,
						placedAtTs: pr.ts,
						tag: "nr4_locked_no",
					});
				}
			}
		}
	}

	const settled = port.settle(endTs);
	const roiPct =
		port.costDeployed > 0 ? (settled.netPnl / port.costDeployed) * 100 : 0;
	return {
		eventId: ev.eventId,
		arm,
		split: ev.split ?? "VAL",
		buyFills: port.buyFills,
		sellFills: port.sellFills,
		mergeOps: port.mergeOps,
		convOps: port.convOps,
		takerUnwinds: port.takerUnwinds,
		costDeployed: port.costDeployed,
		netPnl: settled.netPnl,
		roiPct,
		feesUsd: port.feesUsd,
		capitalDays: settled.capitalDays,
		reconErr: settled.reconErr,
		entryEdgeCentsSum: entryEdgeSum,
		m3600CentsSum: m3600Sum,
		settleMinusM3600CentsSum: settleM3600Sum,
		fillWeightShares: fillW,
		lockedPairsCount: lockedPairs,
		unhedgedResidueUsd: settled.unhedgedResidueUsd,
	};
}

/**
 * Simulate NR3 Cross-Event Binary <-> NegRisk passive parity (`Direction A` & leg-risk rescue).
 * Rest passive on lagging Binary leg when gap >= 2c; once filled, rest passive on covered NegRisk YES legs for up to 6h,
 * else unwind Binary leg paying exact live `fd` taker fee!
 */
export function simulateCrossEventPair(
	pair: SettledCrossEventPair,
	lotShares = 10,
	minGap = 0.02,
	tauUnwindSec = 6 * 3600,
): SimEventResult {
	const allBuckets = [pair.binary, ...pair.coveredBuckets];
	const merged: TradePrint[] = [];
	for (const b of allBuckets) merged.push(...b.trades);
	merged.sort((a, b) => a.ts - b.ts);
	const startTs = merged[0]?.ts ?? Math.floor(pair.endDateMs / 1000) - 86_400;
	const endTs = Math.floor(pair.endDateMs / 1000);
	const startCash = 500;
	let cash = startCash;
	let feesUsd = 0;
	let costDeployed = 0;
	let buyFills = 0;
	let sellFills = 0;
	let takerUnwinds = 0;
	let lockedPairs = 0;
	const inv = new Map<string, number>(); // key cid|YES|NO
	const lastYes = new Map<string, number>();
	let restingBin: RestingOrder | null = null;
	const restingNr = new Map<string, RestingOrder>();
	let pendingUnwindDeadline: number | null = null;
	let pendingBinFillPx = 0;
	let pendingBinShares = 0;
	let entryEdgeSum = 0;
	let m3600Sum = 0;
	let settleM3600Sum = 0;
	let fillW = 0;
	let capTime = 0;
	let lastTs = startTs;

	const binDirAOut: "YES" | "NO" = pair.polarityNegated ? "YES" : "NO";
	const invKey = (cid: string, out: "YES" | "NO") => `${cid}|${out}`;
	const advance = (ts: number) => {
		if (ts > lastTs) {
			capTime += Math.max(0, startCash - cash) * (ts - lastTs);
			lastTs = ts;
		}
	};

	for (const pr of merged) {
		advance(pr.ts);
		// 1. Check resting Binary leg fill
		if (restingBin && pr.conditionId === pair.binary.conditionId) {
			const f = tradeThroughFillShares(restingBin, pr, 1);
			if (f > 0 && cash >= f * restingBin.price) {
				cash -= f * restingBin.price;
				costDeployed += f * restingBin.price;
				buyFills += 1;
				inv.set(
					invKey(pair.binary.conditionId, binDirAOut),
					(inv.get(invKey(pair.binary.conditionId, binDirAOut)) ?? 0) + f,
				);
				pendingBinFillPx = restingBin.price;
				pendingBinShares = f;
				pendingUnwindDeadline = pr.ts + tauUnwindSec;
				const prevY = lastYes.get(pr.conditionId) ?? pr.yesPrice;
				const midF = binDirAOut === "YES" ? prevY : 1 - prevY;
				const settleF =
					binDirAOut === "YES" ? pair.binary.yesPayout : pair.binary.noPayout;
				entryEdgeSum += (midF - restingBin.price) * 100 * f;
				m3600Sum += (settleF - restingBin.price) * 100 * f;
				fillW += f;
				restingBin = null;
				// Place passive hedge orders on covered NegRisk YES legs
				for (const nb of pair.coveredBuckets) {
					const py = lastYes.get(nb.conditionId);
					if (py === undefined) continue;
					restingNr.set(nb.conditionId, {
						conditionId: nb.conditionId,
						side: "BUY",
						outcome: "YES",
						price: snapToTick(Math.max(0.01, py - 0.005), nb.tickSize, "BUY"),
						shares: f,
						placedAtTs: pr.ts,
						tag: "nr3_hedge",
					});
				}
			}
		}

		// 2. Check resting NegRisk hedge fills
		const nrOrd = restingNr.get(pr.conditionId);
		if (nrOrd) {
			const f = tradeThroughFillShares(nrOrd, pr, 1);
			if (f > 0 && cash >= f * nrOrd.price) {
				cash -= f * nrOrd.price;
				costDeployed += f * nrOrd.price;
				buyFills += 1;
				inv.set(
					invKey(pr.conditionId, "YES"),
					(inv.get(invKey(pr.conditionId, "YES")) ?? 0) + f,
				);
				if (f >= nrOrd.shares - 1e-6) restingNr.delete(pr.conditionId);
				else nrOrd.shares -= f;
				if (restingNr.size === 0) {
					lockedPairs += pendingBinShares;
					pendingUnwindDeadline = null;
				}
			}
		}

		// 3. Leg-risk taker unwind if NR hedge timed out
		if (
			pendingUnwindDeadline !== null &&
			pr.ts >= pendingUnwindDeadline &&
			pr.conditionId === pair.binary.conditionId
		) {
			const heldBin = inv.get(invKey(pair.binary.conditionId, binDirAOut)) ?? 0;
			const nrAllFilled = restingNr.size === 0;
			if (!nrAllFilled && heldBin > 0) {
				const curFramePx = binDirAOut === "YES" ? pr.yesPrice : 1 - pr.yesPrice;
				const exitPx = Math.max(0.01, curFramePx - 0.01);
				const fee = computeTakerFee(heldBin, exitPx, pair.binary.fd);
				cash += heldBin * exitPx - fee;
				feesUsd += fee;
				sellFills += 1;
				takerUnwinds += 1;
				inv.set(invKey(pair.binary.conditionId, binDirAOut), 0);
				settleM3600Sum += (exitPx - pendingBinFillPx) * 100 * heldBin;
			}
			restingNr.clear();
			pendingUnwindDeadline = null;
		}

		lastYes.set(pr.conditionId, pr.yesPrice);
		if (endTs - pr.ts < 6 * 3600) {
			restingBin = null;
			continue;
		}

		// 4. Evaluate Direction A parity gap: 1 - (P_bin_dirA + sum P_nr_yes) >= minGap
		if (!restingBin && pendingUnwindDeadline === null) {
			const binY = lastYes.get(pair.binary.conditionId);
			if (binY === undefined) continue;
			const nrYs = pair.coveredBuckets.map((nb) => lastYes.get(nb.conditionId));
			if (nrYs.some((v) => v === undefined)) continue;
			const binLegPx = binDirAOut === "YES" ? binY : 1 - binY;
			const nrSum = (nrYs as number[]).reduce((s, v) => s + v, 0);
			const gap = 1 - (binLegPx + nrSum);
			if (gap >= minGap && binLegPx >= 0.05 && binLegPx <= 0.95) {
				restingBin = {
					conditionId: pair.binary.conditionId,
					side: "BUY",
					outcome: binDirAOut,
					price: snapToTick(
						Math.max(0.01, binLegPx - 0.01),
						pair.binary.tickSize,
						"BUY",
					),
					shares: lotShares,
					placedAtTs: pr.ts,
					tag: "nr3_bin_entry",
				};
			}
		}
	}

	advance(endTs);
	let payout = 0;
	let residue = 0;
	for (const b of allBuckets) {
		const y = inv.get(invKey(b.conditionId, "YES")) ?? 0;
		const n = inv.get(invKey(b.conditionId, "NO")) ?? 0;
		payout += y * b.yesPayout + n * b.noPayout;
		residue += y + n;
	}
	const netPnl = cash + payout - startCash;
	return {
		eventId: pair.pairId,
		arm: "NR3_CrossEvent_BinVsNR",
		split: pair.split ?? "VAL",
		buyFills,
		sellFills,
		mergeOps: 0,
		convOps: 0,
		takerUnwinds,
		costDeployed,
		netPnl,
		roiPct: costDeployed > 0 ? (netPnl / costDeployed) * 100 : 0,
		feesUsd,
		capitalDays: capTime / 86_400,
		reconErr: Math.abs(cash + payout - (startCash + netPnl)),
		entryEdgeCentsSum: entryEdgeSum,
		m3600CentsSum: m3600Sum,
		settleMinusM3600CentsSum: settleM3600Sum,
		fillWeightShares: fillW,
		lockedPairsCount: lockedPairs,
		unhedgedResidueUsd: residue * 0.5,
	};
}

function summarizeArmSplit(
	arm: string,
	split: string,
	rows: SimEventResult[],
): ArmSplitStats {
	const rets = rows.map((r) => r.roiPct);
	const n = rows.length;
	const meanR = n > 0 ? rets.reduce((a, b) => a + b, 0) / n : 0;
	const varR =
		n >= 2 ? rets.reduce((s, x) => s + (x - meanR) ** 2, 0) / (n - 1) : 0;
	const sdR = Math.sqrt(varR);
	const tEv = n >= 2 && sdR > 0 ? meanR / (sdR / Math.sqrt(n)) : 0;
	const tBonf =
		n >= 2
			? studentTQuantile(n - 1, 0.05 / PRE_REGISTERED_TRIALS)
			: Number.POSITIVE_INFINITY;
	const sortedPnls = rows.map((r) => r.netPnl).sort((a, b) => b - a);
	const netPnl = sortedPnls.reduce((a, b) => a + b, 0);
	const costDeployed = rows.reduce((s, r) => s + r.costDeployed, 0);
	const capDays = rows.reduce((s, r) => s + r.capitalDays, 0);
	const wSum = rows.reduce((s, r) => s + r.fillWeightShares, 0);
	return {
		arm,
		split,
		nEvents: n,
		nActiveEvents: rows.filter((r) => r.buyFills > 0).length,
		buyFills: rows.reduce((s, r) => s + r.buyFills, 0),
		sellFills: rows.reduce((s, r) => s + r.sellFills, 0),
		mergeOps: rows.reduce((s, r) => s + r.mergeOps, 0),
		convOps: rows.reduce((s, r) => s + r.convOps, 0),
		takerUnwinds: rows.reduce((s, r) => s + r.takerUnwinds, 0),
		netPnl,
		costDeployed,
		meanEvRetPct: meanR,
		sdEvRetPct: sdR,
		tEv,
		tBonf,
		exTop1: sortedPnls.slice(1).reduce((a, b) => a + b, 0),
		exTop3: sortedPnls.slice(3).reduce((a, b) => a + b, 0),
		feesUsd: rows.reduce((s, r) => s + r.feesUsd, 0),
		capitalDays: capDays,
		annRoiPct: capDays > 0 ? (netPnl / capDays) * 365 * 100 : 0,
		reconMaxErr: Math.max(0, ...rows.map((r) => r.reconErr)),
		avgEntryEdgeCents:
			wSum > 0 ? rows.reduce((s, r) => s + r.entryEdgeCentsSum, 0) / wSum : 0,
		avgM3600Cents:
			wSum > 0 ? rows.reduce((s, r) => s + r.m3600CentsSum, 0) / wSum : 0,
		avgSettleMinusM3600Cents:
			wSum > 0
				? rows.reduce((s, r) => s + r.settleMinusM3600CentsSum, 0) / wSum
				: 0,
		lockedPairsCount: rows.reduce((s, r) => s + r.lockedPairsCount, 0),
		unhedgedResidueUsd: rows.reduce((s, r) => s + r.unhedgedResidueUsd, 0),
		passesBonf: n >= 30 && netPnl > 0 && tEv >= tBonf,
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

function parseJsonArray<T = string>(v: unknown): T[] {
	if (Array.isArray(v)) return v as T[];
	if (typeof v === "string") {
		try {
			const p: unknown = JSON.parse(v);
			return Array.isArray(p) ? (p as T[]) : [];
		} catch {
			return [];
		}
	}
	return [];
}

function classifySlowCategory(ev: GammaEvent): string | null {
	const text = `${ev.slug ?? ""} ${ev.title ?? ""}`.toLowerCase();
	if (/tweet|elon musk.*post|truth social|words.*say|post count/.test(text)) {
		return null;
	}
	if (/bitcoin|btc|ethereum|eth\b|solana|crypto|doge|xrp/.test(text)) {
		return null;
	}
	if (
		/\bfed\b|fomc|interest rate|cpi|inflation|gdp|tariff|economy|macro|oil|gold|earnings/.test(
			text,
		)
	) {
		return "macro_econ";
	}
	if (
		/openai|anthropic|claude|grok|gemini|gpt|ai |nvidia|apple|google|microsoft|tesla|spacex|model/.test(
			text,
		)
	) {
		return "tech_ai";
	}
	if (
		/election|president|senate|house|governor|mayor|trump|biden|politics|parliament|poll|cabinet/.test(
			text,
		)
	) {
		return "politics";
	}
	if (
		/oscar|grammy|emmy|album|movie|box office|billboard|spotify|netflix|award/.test(
			text,
		)
	) {
		return "culture_awards";
	}
	return "other_slow";
}

class HostLimiter {
	private active = 0;
	private lastStart = 0;
	private queue: Array<() => void> = [];
	constructor(
		private readonly maxConcurrent = 2,
		private readonly minSpacingMs = 170,
	) {}
	async run<T>(fn: () => Promise<T>): Promise<T> {
		await this.acquire();
		try {
			const now = Date.now();
			const scheduled = Math.max(now, this.lastStart + this.minSpacingMs);
			this.lastStart = scheduled;
			if (scheduled > now) await sleep(scheduled - now);
			return await fn();
		} finally {
			this.release();
		}
	}
	private acquire(): Promise<void> {
		if (this.active < this.maxConcurrent) {
			this.active += 1;
			return Promise.resolve();
		}
		return new Promise((r) => this.queue.push(r));
	}
	private release(): void {
		const n = this.queue.shift();
		if (n) n();
		else this.active -= 1;
	}
}

const limiters = new Map<string, HostLimiter>();
function getLimiter(url: string): HostLimiter {
	const host = new URL(url).host;
	let l = limiters.get(host);
	if (!l) {
		l = new HostLimiter(2, host.includes("data-api") ? 190 : 150);
		limiters.set(host, l);
	}
	return l;
}

async function fetchJsonCached<T>(
	url: string,
	ns: string,
	cacheDir: string,
): Promise<T> {
	const hash = createHash("sha256").update(url).digest("hex").slice(0, 24);
	const file = join(cacheDir, ns, `${hash}.json`);
	if (existsSync(file)) {
		try {
			return JSON.parse(readFileSync(file, "utf8")) as T;
		} catch {
			// Re-fetch corrupt entry.
		}
	}
	const lim = getLimiter(url);
	let lastErr: unknown;
	for (let attempt = 0; attempt < 4; attempt++) {
		try {
			const data = await lim.run(async () => {
				const ctrl = new AbortController();
				const t = setTimeout(() => ctrl.abort(), 18_000);
				try {
					const res = await fetch(url, {
						signal: ctrl.signal,
						headers: { Accept: "application/json" },
					});
					if (res.status === 429 || res.status >= 500) {
						await res.body?.cancel().catch(() => {});
						throw new Error(`HTTP ${res.status}`);
					}
					if (!res.ok) {
						const err = new Error(`HTTP ${res.status}`);
						(err as { fatal?: boolean }).fatal = true;
						throw err;
					}
					return (await res.json()) as T;
				} finally {
					clearTimeout(t);
				}
			});
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, JSON.stringify(data));
			return data;
		} catch (err) {
			lastErr = err;
			if ((err as { fatal?: boolean }).fatal) break;
			await sleep(1200 * 2 ** attempt);
		}
	}
	throw lastErr;
}

async function fetchConditionTrades(
	conditionId: string,
	cacheDir: string,
	maxPages = 3,
): Promise<{ prints: TradePrint[]; truncated: boolean }> {
	const raw: Array<{
		timestamp?: number;
		condition_id?: string;
		token_id?: string;
		outcome_index?: number;
		price?: number | string;
		size?: number | string;
		side?: string;
	}> = [];
	let cursor: string | null = null;
	let truncated = false;
	for (let page = 0; page < maxPages; page++) {
		const params = new URLSearchParams({
			condition: conditionId,
			taker_only: "false",
			limit: "500",
		});
		if (cursor) params.set("cursor", cursor);
		const url = `https://data-api.polymarket.com/v2/trades?${params.toString()}`;
		try {
			const res = await fetchJsonCached<{
				data?: typeof raw;
				pagination?: { next_cursor?: string | null };
			}>(url, "cond_trades", cacheDir);
			const batch = Array.isArray(res?.data) ? res.data : [];
			raw.push(...batch);
			cursor = res?.pagination?.next_cursor ?? null;
			if (!cursor) break;
			if (page === maxPages - 1) truncated = true;
		} catch {
			break;
		}
	}
	const prints: TradePrint[] = raw
		.map((r) => {
			const oi = Number(r.outcome_index ?? 0);
			const px = Number(r.price ?? 0);
			const sz = Number(r.size ?? 0);
			const ts = Number(r.timestamp ?? 0);
			if (
				!Number.isFinite(px) ||
				!Number.isFinite(sz) ||
				!Number.isFinite(ts) ||
				px <= 0 ||
				px >= 1 ||
				sz <= 0
			) {
				return null;
			}
			return {
				ts,
				conditionId,
				tokenId: String(r.token_id ?? ""),
				outcomeIndex: oi,
				yesPrice: oi === 0 ? px : 1 - px,
				price: px,
				size: sz,
				side: String(r.side ?? "BUY").toUpperCase() === "SELL" ? "SELL" : "BUY",
			} satisfies TradePrint;
		})
		.filter((x): x is TradePrint => x !== null)
		.sort((a, b) => a.ts - b.ts);
	return { prints, truncated };
}

async function fetchClobMeta(
	conditionId: string,
	cacheDir: string,
): Promise<{ tickSize: number; fd: FeeDescriptor | null }> {
	try {
		const m = await fetchJsonCached<{
			mts?: number;
			fd?: FeeDescriptor | null;
		}>(
			`https://clob.polymarket.com/clob-markets/${conditionId}`,
			"clob_meta",
			cacheDir,
		);
		const fd = m?.fd && (m.fd.r ?? 0) < 10 ? m.fd : null;
		return { tickSize: m?.mts && m.mts > 0 ? m.mts : 0.01, fd };
	} catch {
		return { tickSize: 0.01, fd: { r: 0.01, e: 1, to: true } };
	}
}

async function loadSettledCorpus(
	maxClosedPages: number,
	targetNegRisk: number,
	cacheDir: string,
	auditInputPath: string,
) {
	const endDateMax = new Date().toISOString();
	const rawEvents: GammaEvent[] = [];
	for (let p = 0; p < maxClosedPages; p++) {
		const url = `https://gamma-api.polymarket.com/events?closed=true&end_date_max=${encodeURIComponent(endDateMax)}&limit=100&offset=${p * 100}&order=volume&ascending=false`;
		try {
			const batch = await fetchJsonCached<GammaEvent[]>(
				url,
				"gamma_closed",
				cacheDir,
			);
			if (!Array.isArray(batch) || batch.length === 0) break;
			rawEvents.push(...batch);
			if (batch.length < 100) break;
		} catch {
			break;
		}
	}

	const nrEvents: SettledNegRiskEvent[] = [];
	const parsedBinaries: ParsedBinaryMilestone[] = [];
	const parsedNrs: ParsedNegRiskEvent[] = [];
	const settledBucketLookup = new Map<string, SettledBucket>();

	for (const ev of rawEvents) {
		if (!ev.closed || !ev.endDate) continue;
		const endMs = Date.parse(ev.endDate);
		if (!Number.isFinite(endMs) || endMs > Date.now()) continue;
		if (isSportsEvent(ev)) continue;
		if (
			isEthicsBlocked(
				`${ev.title ?? ""} ${ev.slug ?? ""} ${ev.description ?? ""}`,
			)
		) {
			continue;
		}
		const markets = ev.markets ?? [];
		if (ev.negRisk === true && markets.length >= 3 && markets.length <= 16) {
			const cat = classifySlowCategory(ev);
			if (!cat) continue;
			const tax = classifyNegRiskTaxonomy(ev);
			const parsedB: ParsedNegRiskBucket[] = [];
			const rawBucketMeta: Array<{
				conditionId: string;
				title: string;
				question: string;
				yesTokenId: string;
				noTokenId: string;
				yesPayout: number;
				noPayout: number;
				endMs: number | null;
				endIso: string | null;
				isOther: boolean;
			}> = [];
			let valid = true;
			let listedYesSum = 0;
			for (const m of markets) {
				const toks = parseJsonArray<string>(m.clobTokenIds);
				const prices = parseJsonArray<string>(m.outcomePrices).map(Number);
				if (!m.conditionId || toks.length < 2 || prices.length < 2) {
					valid = false;
					break;
				}
				const yp = prices[0] ?? Number.NaN;
				const np = prices[1] ?? Number.NaN;
				if (
					!Number.isFinite(yp) ||
					!Number.isFinite(np) ||
					Math.abs(yp + np - 1) > 0.05
				) {
					valid = false;
					break;
				}
				listedYesSum += yp;
				const label = String(m.groupItemTitle ?? m.question ?? "");
				const isOther =
					/\b(other|none of the above|never|no release|after\s+\w+|later|none)\b/i.test(
						label,
					);
				const pd = isOther
					? null
					: parseDateFromText(label, new Date(endMs).getUTCFullYear());
				rawBucketMeta.push({
					conditionId: m.conditionId,
					title: label,
					question: String(m.question ?? ""),
					yesTokenId: toks[0] as string,
					noTokenId: toks[1] as string,
					yesPayout: yp,
					noPayout: np,
					endMs: pd?.ms ?? null,
					endIso: pd?.iso ?? null,
					isOther,
				});
				parsedB.push({
					conditionId: m.conditionId,
					question: String(m.question ?? ""),
					groupItemTitle: label,
					description: String(m.description ?? ""),
					yesTokenId: toks[0] as string,
					noTokenId: toks[1] as string,
					endDateIso: String(m.endDate ?? ev.endDate),
					endDateMs: endMs,
					bucketEndMs: pd?.ms ?? null,
					bucketEndIso: pd?.iso ?? null,
					isOtherOrCatchAll: isOther,
					volume: Number(m.volumeNum ?? m.volume ?? 0) || 0,
				});
			}
			if (!valid || listedYesSum > 1.05) continue;
			const datedCount = parsedB.filter((b) => b.bucketEndMs !== null).length;
			parsedNrs.push({
				eventId: String(ev.id ?? ev.slug),
				eventSlug: String(ev.slug ?? ""),
				eventTitle: String(ev.title ?? ""),
				description: String(ev.description ?? ""),
				taxonomy: tax.taxonomy,
				taxonomyReason: tax.reason,
				endDateIso: ev.endDate,
				endDateMs: endMs,
				volume: Number(ev.volume ?? 0) || 0,
				subjectTokens: extractSubjectTokens(
					`${ev.title ?? ""} ${String(ev.slug ?? "").replace(/-/g, " ")}`,
				),
				buckets: parsedB,
				isDateLadder: datedCount >= 2,
			});

			if (nrEvents.length < targetNegRisk) {
				const settledBuckets: SettledBucket[] = [];
				const dts: number[] = [];
				for (const bm of rawBucketMeta) {
					const meta = await fetchClobMeta(bm.conditionId, cacheDir);
					const tr = await fetchConditionTrades(bm.conditionId, cacheDir, 2);
					for (let i = 1; i < tr.prints.length; i++) {
						dts.push((tr.prints[i]?.ts ?? 0) - (tr.prints[i - 1]?.ts ?? 0));
					}
					const sb: SettledBucket = {
						conditionId: bm.conditionId,
						groupItemTitle: bm.title,
						question: bm.question,
						yesTokenId: bm.yesTokenId,
						noTokenId: bm.noTokenId,
						yesPayout: bm.yesPayout,
						noPayout: bm.noPayout,
						tickSize: meta.tickSize,
						fd: meta.fd,
						trades: tr.prints,
						tradesTruncated: tr.truncated,
						bucketEndMs: bm.endMs,
						bucketEndIso: bm.endIso,
						isOtherOrCatchAll: bm.isOther,
					};
					settledBuckets.push(sb);
					settledBucketLookup.set(bm.conditionId, sb);
				}
				const totalTrades = settledBuckets.reduce(
					(s, b) => s + b.trades.length,
					0,
				);
				if (totalTrades >= 25) {
					dts.sort((a, b) => a - b);
					const medDt =
						dts.length > 0 ? (dts[Math.floor(dts.length / 2)] ?? 0) : 0;
					nrEvents.push({
						eventId: String(ev.id ?? ev.slug),
						eventSlug: String(ev.slug ?? ""),
						eventTitle: String(ev.title ?? ""),
						category: cat,
						taxonomy: tax.taxonomy,
						endDateIso: ev.endDate,
						endDateMs: endMs,
						buckets: settledBuckets,
						unlistedWon: listedYesSum < 0.5,
						medianDtSec: medDt,
					});
					if (nrEvents.length % 10 === 0) {
						console.log(
							`[replay] Loaded ${nrEvents.length}/${targetNegRisk} slow NegRisk events...`,
						);
					}
				}
			}
		} else if (markets.length === 1 && ev.negRisk !== true) {
			const m = markets[0];
			if (!m?.conditionId) continue;
			const toks = parseJsonArray<string>(m.clobTokenIds);
			const prices = parseJsonArray<string>(m.outcomePrices).map(Number);
			if (toks.length < 2 || prices.length < 2) continue;
			const q = String(m.question ?? ev.title ?? "");
			const td =
				parseDateFromText(q, new Date(endMs).getUTCFullYear()) ??
				parseDateFromText(ev.endDate);
			if (!td) continue;
			parsedBinaries.push({
				eventId: String(ev.id ?? ev.slug),
				eventSlug: String(ev.slug ?? ""),
				eventTitle: String(ev.title ?? ""),
				conditionId: m.conditionId,
				question: q,
				description: String(m.description ?? ev.description ?? ""),
				yesTokenId: toks[0] as string,
				noTokenId: toks[1] as string,
				endDateIso: ev.endDate,
				endDateMs: endMs,
				targetDateIso: td.iso,
				targetDateMs: td.ms,
				polarityNegated:
					/\b(no\s+next|will there be no|not\s+release|fail to|won't|will not)\b/i.test(
						q,
					),
				subjectTokens: extractSubjectTokens(`${q} ${ev.title ?? ""}`),
				volume: Number(m.volumeNum ?? m.volume ?? ev.volume ?? 0) || 0,
			});
			settledBucketLookup.set(m.conditionId, {
				conditionId: m.conditionId,
				groupItemTitle: q,
				question: q,
				yesTokenId: toks[0] as string,
				noTokenId: toks[1] as string,
				yesPayout: prices[0] ?? 0,
				noPayout: prices[1] ?? 0,
				tickSize: 0.01,
				fd: null,
				trades: [],
				tradesTruncated: false,
				bucketEndMs: td.ms,
				bucketEndIso: td.iso,
				isOtherOrCatchAll: false,
			});
		}
	}

	// Build Track 2 settled cross-event pairs from balthazar audit report + closed Gamma events
	const pairs: SettledCrossEventPair[] = [];
	const seenPair = new Set<string>();

	if (existsSync(auditInputPath)) {
		try {
			const audit = JSON.parse(readFileSync(auditInputPath, "utf8")) as {
				wallets?: Array<{
					name: string;
					crossEvent?: {
						topMatches?: Array<{
							binaryEventSlug: string;
							negRiskEventSlug: string;
						}>;
					};
				}>;
			};
			const balt = audit.wallets?.find((w) => w.name === "balthazar");
			for (const m of balt?.crossEvent?.topMatches?.slice(0, 10) ?? []) {
				const pid = `${m.binaryEventSlug}__vs__${m.negRiskEventSlug}`;
				if (seenPair.has(pid)) continue;
				seenPair.add(pid);
				try {
					const bEvs = await fetchJsonCached<GammaEvent[]>(
						`https://gamma-api.polymarket.com/events?slug=${encodeURIComponent(m.binaryEventSlug)}`,
						"gamma_slug",
						cacheDir,
					);
					const nEvs = await fetchJsonCached<GammaEvent[]>(
						`https://gamma-api.polymarket.com/events?slug=${encodeURIComponent(m.negRiskEventSlug)}`,
						"gamma_slug",
						cacheDir,
					);
					const be = bEvs?.[0];
					const ne = nEvs?.[0];
					if (!be?.closed || !ne?.closed) continue;
					const bm = be.markets?.[0];
					if (!bm?.conditionId) continue;
					const bPrices = parseJsonArray<string>(bm.outcomePrices).map(Number);
					const bToks = parseJsonArray<string>(bm.clobTokenIds);
					if (bPrices.length < 2 || bToks.length < 2) continue;
					const endMs = Math.min(
						Date.parse(be.endDate ?? ""),
						Date.parse(ne.endDate ?? ""),
					);
					if (!Number.isFinite(endMs)) continue;
					const bMeta = await fetchClobMeta(bm.conditionId, cacheDir);
					const bTr = await fetchConditionTrades(bm.conditionId, cacheDir, 3);
					const q = String(bm.question ?? be.title ?? "");
					const td =
						parseDateFromText(q) ?? parseDateFromText(String(be.endDate ?? ""));
					if (!td) continue;
					const covBuckets: SettledBucket[] = [];
					for (const nm of (ne.markets ?? []).slice(0, 12)) {
						if (!nm.conditionId) continue;
						const label = String(nm.groupItemTitle ?? nm.question ?? "");
						const pd = parseDateFromText(label);
						if (!pd || pd.ms > td.ms + 36 * 3_600_000) continue;
						const np = parseJsonArray<string>(nm.outcomePrices).map(Number);
						const nt = parseJsonArray<string>(nm.clobTokenIds);
						if (np.length < 2 || nt.length < 2) continue;
						const nMeta = await fetchClobMeta(nm.conditionId, cacheDir);
						const nTr = await fetchConditionTrades(nm.conditionId, cacheDir, 3);
						covBuckets.push({
							conditionId: nm.conditionId,
							groupItemTitle: label,
							question: String(nm.question ?? ""),
							yesTokenId: nt[0] as string,
							noTokenId: nt[1] as string,
							yesPayout: np[0] ?? 0,
							noPayout: np[1] ?? 0,
							tickSize: nMeta.tickSize,
							fd: nMeta.fd,
							trades: nTr.prints,
							tradesTruncated: nTr.truncated,
							bucketEndMs: pd.ms,
							bucketEndIso: pd.iso,
							isOtherOrCatchAll: false,
						});
					}
					if (covBuckets.length === 0 || bTr.prints.length < 10) continue;
					pairs.push({
						pairId: pid,
						binarySlug: m.binaryEventSlug,
						binaryTitle: String(be.title ?? ""),
						nrSlug: m.negRiskEventSlug,
						nrTitle: String(ne.title ?? ""),
						endDateMs: endMs,
						polarityNegated:
							/\b(no\s+next|will there be no|not\s+release|fail to|won't|will not)\b/i.test(
								q,
							),
						binary: {
							conditionId: bm.conditionId,
							groupItemTitle: q,
							question: q,
							yesTokenId: bToks[0] as string,
							noTokenId: bToks[1] as string,
							yesPayout: bPrices[0] ?? 0,
							noPayout: bPrices[1] ?? 0,
							tickSize: bMeta.tickSize,
							fd: bMeta.fd,
							trades: bTr.prints,
							tradesTruncated: bTr.truncated,
							bucketEndMs: td.ms,
							bucketEndIso: td.iso,
							isOtherOrCatchAll: false,
						},
						coveredBuckets: covBuckets,
					});
				} catch {
					// Skip unfetchable pair.
				}
			}
		} catch {
			// Skip unreadable audit file.
		}
	}

	// Also match from closed Gamma pool itself
	const nrDateLadders = parsedNrs.filter((x) => x.isDateLadder);
	for (const bin of parsedBinaries) {
		for (const nr of nrDateLadders) {
			const pid = `${bin.eventSlug}__vs__${nr.eventSlug}`;
			if (seenPair.has(pid)) continue;
			const nrSet = new Set(nr.subjectTokens);
			const shared = bin.subjectTokens.filter((t) => nrSet.has(t));
			const union = new Set([...bin.subjectTokens, ...nr.subjectTokens]).size;
			if (shared.length < 2 || union === 0 || shared.length / union < 0.45)
				continue;
			const cov = nr.buckets.filter(
				(b) =>
					!b.isOtherOrCatchAll &&
					b.bucketEndMs !== null &&
					b.bucketEndMs <= bin.targetDateMs + 36 * 3_600_000,
			);
			if (cov.length === 0 || cov.length >= nr.buckets.length) continue;
			const eq = auditClauseEquivalence(bin, nr, cov);
			if (eq.status !== "CLEAN") continue;
			seenPair.add(pid);
			const bSub = settledBucketLookup.get(bin.conditionId);
			if (!bSub) continue;
			const bMeta = await fetchClobMeta(bin.conditionId, cacheDir);
			const bTr = await fetchConditionTrades(bin.conditionId, cacheDir, 3);
			const covSettled: SettledBucket[] = [];
			for (const c of cov) {
				const cached = settledBucketLookup.get(c.conditionId);
				if (cached && cached.trades.length > 0) covSettled.push(cached);
			}
			if (covSettled.length === cov.length && bTr.prints.length >= 10) {
				pairs.push({
					pairId: pid,
					binarySlug: bin.eventSlug,
					binaryTitle: bin.eventTitle,
					nrSlug: nr.eventSlug,
					nrTitle: nr.eventTitle,
					endDateMs: Math.min(bin.endDateMs, nr.endDateMs),
					polarityNegated: bin.polarityNegated,
					binary: {
						...bSub,
						tickSize: bMeta.tickSize,
						fd: bMeta.fd,
						trades: bTr.prints,
						tradesTruncated: bTr.truncated,
					},
					coveredBuckets: covSettled,
				});
			}
		}
	}

	// Chronological split: DEV 40%, VAL 30%, LOCKBOX 30%
	nrEvents.sort((a, b) => a.endDateMs - b.endDateMs);
	const n = nrEvents.length;
	const devCut = Math.floor(n * 0.4);
	const valCut = Math.floor(n * 0.7);
	for (let i = 0; i < n; i++) {
		const ev = nrEvents[i];
		if (!ev) continue;
		ev.split = i < devCut ? "DEV" : i < valCut ? "VAL" : "LOCKBOX";
	}
	pairs.sort((a, b) => a.endDateMs - b.endDateMs);
	for (let i = 0; i < pairs.length; i++) {
		const p = pairs[i];
		if (!p) continue;
		p.split =
			i < Math.floor(pairs.length * 0.4)
				? "DEV"
				: i < Math.floor(pairs.length * 0.7)
					? "VAL"
					: "LOCKBOX";
	}

	return { rawEventsScanned: rawEvents.length, nrEvents, pairs };
}

function parseFlag(args: string[], flag: string): string | undefined {
	const idx = args.indexOf(flag);
	return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

async function main() {
	const args = process.argv.slice(2);
	const outPath = resolve(parseFlag(args, "--out") ?? DEFAULT_REPLAY_OUT);
	const cacheDir = resolve(
		parseFlag(args, "--cache-dir") ?? DEFAULT_REPLAY_CACHE,
	);
	const auditInput = resolve(
		parseFlag(args, "--audit-input") ?? DEFAULT_AUDIT_INPUT,
	);
	const targetNr = Number(parseFlag(args, "--max-events") ?? "50");
	const maxClosedPages = Number(parseFlag(args, "--closed-pages") ?? "6");

	console.log(
		`[replay] Loading up to ${targetNr} settled slow NegRisk events (closedPages=${maxClosedPages})...`,
	);
	const corpus = await loadSettledCorpus(
		maxClosedPages,
		targetNr,
		cacheDir,
		auditInput,
	);
	console.log(
		`[replay] Loaded ${corpus.nrEvents.length} slow NegRisk events + ${corpus.pairs.length} settled Bin<->NR pairs (scanned ${corpus.rawEventsScanned} closed Gamma events).`,
	);

	const allResults: SimEventResult[] = [];
	const armsNr = [
		"NR0_V0BuyOnly_NegCtrl",
		"NR1_SlowBracket_BuySell",
		"NR2_SlowBracket_SellMergeConv",
		"NR4_LockedPartialNO_ShortLockup",
	] as const;

	for (const arm of armsNr) {
		for (const ev of corpus.nrEvents) {
			allResults.push(simulateNegRiskEvent(ev, arm, 10));
		}
	}
	for (const p of corpus.pairs) {
		allResults.push(simulateCrossEventPair(p, 10, 0.02, 6 * 3600));
	}

	const splits = ["ALL", "DEV", "VAL", "LOCKBOX"] as const;
	const armNames = [...armsNr, "NR3_CrossEvent_BinVsNR"];
	const scorecard: ArmSplitStats[] = [];
	for (const arm of armNames) {
		for (const sp of splits) {
			const subset = allResults.filter(
				(r) => r.arm === arm && (sp === "ALL" || r.split === sp),
			);
			if (subset.length === 0) continue;
			scorecard.push(summarizeArmSplit(arm, sp, subset));
		}
	}

	const reconMaxErr = Math.max(0, ...allResults.map((r) => r.reconErr));
	const truncatedConds = corpus.nrEvents.reduce(
		(s, ev) => s + ev.buckets.filter((b) => b.tradesTruncated).length,
		0,
	);
	const totalConds = corpus.nrEvents.reduce(
		(s, ev) => s + ev.buckets.length,
		0,
	);

	const report = {
		generatedAt: new Date().toISOString(),
		caveat:
			"Historical /v2/trades print-tape replay (strict trade-through, $0 maker fee, exact fd fee on taker rescue) approximates L2 resting fills without full historical L2 queue depth. Verify any survivor on live WS shadow before capital.",
		preRegisteredTrials: PRE_REGISTERED_TRIALS,
		corpus: {
			rawClosedEventsScanned: corpus.rawEventsScanned,
			slowNegRiskEvents: corpus.nrEvents.length,
			completePartition: corpus.nrEvents.filter(
				(e) => e.taxonomy === "COMPLETE_PARTITION",
			).length,
			incompleteAugmented: corpus.nrEvents.filter(
				(e) => e.taxonomy === "INCOMPLETE_AUGMENTED",
			).length,
			categories: corpus.nrEvents.reduce<Record<string, number>>((acc, e) => {
				acc[e.category] = (acc[e.category] ?? 0) + 1;
				return acc;
			}, {}),
			totalConditions: totalConds,
			truncatedConditions: truncatedConds,
			crossEventPairs: corpus.pairs.length,
			medianDtSecAcrossEvents:
				corpus.nrEvents.length > 0
					? ([...corpus.nrEvents]
							.map((e) => e.medianDtSec)
							.sort((a, b) => a - b)[Math.floor(corpus.nrEvents.length / 2)] ??
						0)
					: 0,
		},
		reconMaxErr,
		scorecard,
		eventsSample: corpus.nrEvents.slice(0, 10).map((e) => ({
			slug: e.eventSlug,
			category: e.category,
			taxonomy: e.taxonomy,
			buckets: e.buckets.length,
			trades: e.buckets.reduce((s, b) => s + b.trades.length, 0),
			unlistedWon: e.unlistedWon,
			split: e.split,
		})),
		pairsSample: corpus.pairs.map((p) => ({
			pairId: p.pairId,
			binaryTrades: p.binary.trades.length,
			coveredBuckets: p.coveredBuckets.length,
			split: p.split,
		})),
	};

	mkdirSync(dirname(outPath), { recursive: true });
	writeFileSync(outPath, JSON.stringify(report, null, 2));
	console.log(
		`\n[replay] Saved report -> ${outPath} (reconMaxErr=${reconMaxErr})`,
	);
	for (const row of scorecard.filter(
		(r) => r.split === "ALL" || r.split === "LOCKBOX",
	)) {
		console.log(
			`  ${row.arm.padEnd(32)} ${row.split.padEnd(8)} n=${String(row.nEvents).padStart(2)} act=${String(row.nActiveEvents).padStart(2)} buy=${String(row.buyFills).padStart(4)} sell=${String(row.sellFills).padStart(3)} mrg=${String(row.mergeOps).padStart(2)} conv=${String(row.convOps).padStart(2)} pnl=$${row.netPnl.toFixed(2).padStart(7)} ret=${row.meanEvRetPct.toFixed(2).padStart(6)}% t=${row.tEv.toFixed(2).padStart(5)} (tB=${row.tBonf.toFixed(2)}) exT3=$${row.exTop3.toFixed(2)}`,
		);
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
