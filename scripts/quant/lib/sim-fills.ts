// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/lib/sim-fills`
 * Purpose: Reusable conservative passive trade-through fill simulator (`strict`,
 *   `size50`, `queue200`, `tick010`), live-`fd` diagnostic taker simulator, and
 *   `E0` counterparty ecology validator for hosted inline research probes.
 * Scope: Pure deterministic simulation over timestamped prints; zero I/O, relative
 *   imports only (safe under `sandbox_bundle_research.mjs`).
 * Invariants:
 *   - NEVER_SKIP_ADVERSE_PRINTS: resting bids absorb post-decision adverse fills up to `endMs`.
 *   - MAKER_ZERO_TAKER_LIVE_FD: maker pays `$0` fee; diagnostic taker pays exact live `fd` fee.
 *   - EXACT_FIVE_TERM_MARKOUT: every simulated fill embeds its telescoping 5-term decomposition.
 * Links: https://poly.cognidao.org/knowledge/polymarket-edge-canon,
 *   https://poly.cognidao.org/knowledge/hosted-research-runner
 * @internal
 */

import {
	computeTakerFeePerShare,
	type FeeDescriptor,
	floorToTick,
	resolveTickSize,
	type TickMode,
} from "./polymarket-data";
import { computeFiveTermMarkout, type FiveTermMarkout } from "./stats";

export interface TradePrint {
	readonly tsMs: number;
	readonly price: number;
	readonly size: number;
}

export interface SimMarketSpec {
	readonly eventId: string;
	readonly marketId: string;
	readonly asOfMs: number;
	readonly endMs: number;
	readonly tickSize: number | null;
	readonly fd?: FeeDescriptor | null;
}

export interface SimulatedFill {
	readonly eventId: string;
	readonly marketId: string;
	readonly executionMode: "maker_only" | "taker_diagnostic";
	readonly signalTsMs: number;
	readonly fillTsMs: number;
	readonly midAtDecision: number;
	readonly fillPrice: number;
	readonly modelProb: number;
	readonly settlementOutcome: 0 | 1;
	readonly notionalUsd: number;
	readonly feePerShare: number;
	readonly netPnlUsd: number;
	readonly hasRealM60: boolean;
	readonly markout: FiveTermMarkout;
}

export interface PassiveMakerOpts {
	readonly makerOffset: number;
	readonly minEdge: number;
	readonly minPrice?: number;
	readonly maxPrice?: number;
	readonly latencyMs?: number;
	readonly strictThrough?: boolean;
	readonly minFillShares?: number;
	readonly minDistinctPrints?: number;
	readonly tickMode?: TickMode;
	readonly notionalUsd?: number;
}

export interface TakerDiagnosticOpts {
	readonly halfSpread: number;
	readonly minNetEdge: number;
	readonly minPrice?: number;
	readonly maxPrice?: number;
	readonly latencyMs?: number;
	readonly maxWindowMs?: number;
	readonly notionalUsd?: number;
	/** Drop post-latency fills whose net EV drops below zero (default `true`, modeling break-even marketable limit/IOC). */
	readonly enforceBreakEvenLimit?: boolean;
}

export interface CounterpartyEcology {
	readonly whoIsOnOtherSide: string;
	readonly whyNegativeEvAccepted: string;
	readonly whyFasterDesksLeaveIt: string;
}

export function hasCompleteCounterpartyEcology(
	e0: Partial<CounterpartyEcology> | null | undefined,
): e0 is CounterpartyEcology {
	if (!e0) return false;
	return (
		typeof e0.whoIsOnOtherSide === "string" &&
		e0.whoIsOnOtherSide.trim().length > 0 &&
		typeof e0.whyNegativeEvAccepted === "string" &&
		e0.whyNegativeEvAccepted.trim().length > 0 &&
		typeof e0.whyFasterDesksLeaveIt === "string" &&
		e0.whyFasterDesksLeaveIt.trim().length > 0
	);
}

/**
 * Find market mid ~60s after fill.
 * Precondition: `prints` is sorted ascending by `tsMs`.
 * Returns the last print in `(fillTsMs, fillTsMs + 60_000]`, else the first
 * print in `(fillTsMs + 60_000, fillTsMs + 300_000]`, else `fallback`.
 */
export function findMidAt60s(
	prints: readonly TradePrint[],
	fillTsMs: number,
	fallback: number,
): { readonly midAt60s: number; readonly hasRealM60: boolean } {
	let before: TradePrint | null = null;
	for (const p of prints) {
		if (p.tsMs <= fillTsMs) continue;
		if (p.tsMs <= fillTsMs + 60_000) before = p;
		else if (p.tsMs <= fillTsMs + 300_000) {
			return before
				? { midAt60s: before.price, hasRealM60: true }
				: { midAt60s: p.price, hasRealM60: true };
		} else break;
	}
	return before
		? { midAt60s: before.price, hasRealM60: true }
		: { midAt60s: fallback, hasRealM60: false };
}

/** Conservative passive `$0`-fee BUY limit fill simulator (absorbs all adverse prints to `endMs`). */
export function simulatePassiveMakerFill(
	m: SimMarketSpec,
	midAtDecision: number,
	modelProb: number,
	settlementOutcome: 0 | 1,
	prints: readonly TradePrint[],
	opts: PassiveMakerOpts,
): { readonly quoted: boolean; readonly fill: SimulatedFill | null } {
	const minPrice = opts.minPrice ?? 0.01;
	const maxPrice = opts.maxPrice ?? 0.995;
	const latencyMs = opts.latencyMs ?? 60_000;
	const strictThrough = opts.strictThrough ?? true;
	const minFillShares = opts.minFillShares ?? 0;
	const minDistinctPrints = opts.minDistinctPrints ?? 1;
	const notionalUsd = opts.notionalUsd ?? 100;
	if (
		!Number.isFinite(midAtDecision) ||
		!Number.isFinite(modelProb) ||
		!Number.isFinite(opts.makerOffset) ||
		!Number.isFinite(opts.minEdge) ||
		!Number.isFinite(notionalUsd) ||
		opts.makerOffset < 0 ||
		notionalUsd <= 0
	) {
		return { quoted: false, fill: null };
	}
	const tick = resolveTickSize(
		midAtDecision,
		m.tickSize,
		opts.tickMode ?? "market",
	);
	const pLimit = Math.min(
		maxPrice,
		floorToTick(midAtDecision - opts.makerOffset, tick),
	);
	if (
		!Number.isFinite(pLimit) ||
		pLimit < minPrice ||
		pLimit >= midAtDecision ||
		pLimit > maxPrice
	) {
		return { quoted: false, fill: null };
	}
	if (modelProb - pLimit < opts.minEdge) {
		return { quoted: false, fill: null };
	}
	const minFillTs = m.asOfMs + latencyMs;
	let cumShares = 0;
	const seenPrints = new Set<string>();
	let fillPrint: TradePrint | null = null;
	for (const p of prints) {
		if (p.tsMs < minFillTs) continue;
		if (p.tsMs > m.endMs) break;
		if (!Number.isFinite(p.price) || !Number.isFinite(p.size) || p.size <= 0) {
			continue;
		}
		const hit = strictThrough ? p.price < pLimit : p.price <= pLimit;
		if (!hit) continue;
		cumShares += p.size;
		seenPrints.add(`${p.tsMs}|${p.price}|${p.size}`);
		if (cumShares >= minFillShares && seenPrints.size >= minDistinctPrints) {
			fillPrint = p;
			break;
		}
	}
	if (!fillPrint) return { quoted: true, fill: null };
	const { midAt60s, hasRealM60 } = findMidAt60s(
		prints,
		fillPrint.tsMs,
		fillPrint.price,
	);
	const markout = computeFiveTermMarkout({
		side: 1,
		midAtDecision,
		fillPrice: pLimit,
		midAt60s,
		settlementOutcome,
		feePerShare: 0,
	});
	const shares = notionalUsd / pLimit;
	return {
		quoted: true,
		fill: {
			eventId: m.eventId,
			marketId: m.marketId,
			executionMode: "maker_only",
			signalTsMs: m.asOfMs,
			fillTsMs: fillPrint.tsMs,
			midAtDecision,
			fillPrice: pLimit,
			modelProb,
			settlementOutcome,
			notionalUsd,
			feePerShare: 0,
			netPnlUsd: shares * markout.netPerShare,
			hasRealM60,
			markout,
		},
	};
}

/**
 * Diagnostic taker BUY fill simulator paying exact live `fd` fees.
 * By default (`enforceBreakEvenLimit = true`), models a break-even marketable
 * limit/IOC order that skips post-latency fills whose net EV drops below zero.
 * Set `enforceBreakEvenLimit: false` to model an unconditional market taker.
 */
export function simulateTakerDiagnostic(
	m: SimMarketSpec,
	midAtDecision: number,
	modelProb: number,
	settlementOutcome: 0 | 1,
	prints: readonly TradePrint[],
	opts: TakerDiagnosticOpts,
): { readonly quoted: boolean; readonly fill: SimulatedFill | null } {
	const minPrice = opts.minPrice ?? 0.01;
	const maxPrice = opts.maxPrice ?? 0.995;
	const latencyMs = opts.latencyMs ?? 60_000;
	const maxWindowMs = opts.maxWindowMs ?? 30 * 60_000;
	const notionalUsd = opts.notionalUsd ?? 100;
	const enforceBreakEvenLimit = opts.enforceBreakEvenLimit ?? true;
	if (
		!Number.isFinite(midAtDecision) ||
		!Number.isFinite(modelProb) ||
		!Number.isFinite(opts.halfSpread) ||
		!Number.isFinite(opts.minNetEdge) ||
		!Number.isFinite(notionalUsd) ||
		opts.halfSpread < 0 ||
		notionalUsd <= 0
	) {
		return { quoted: false, fill: null };
	}
	const estAsk = Math.min(0.999, midAtDecision + opts.halfSpread);
	if (estAsk < minPrice || estAsk > maxPrice) {
		return { quoted: false, fill: null };
	}
	const estFee = computeTakerFeePerShare(estAsk, m.fd);
	if (modelProb - estAsk - estFee < opts.minNetEdge) {
		return { quoted: false, fill: null };
	}
	const minTs = m.asOfMs + latencyMs;
	const maxTs = Math.min(m.endMs, minTs + maxWindowMs);
	const exec =
		prints.find(
			(p) =>
				p.tsMs >= minTs &&
				p.tsMs <= maxTs &&
				Number.isFinite(p.price) &&
				Number.isFinite(p.size) &&
				p.size > 0,
		) ?? null;
	if (!exec) return { quoted: true, fill: null };
	const pFill = Math.min(0.999, exec.price + opts.halfSpread);
	if (pFill < minPrice || pFill > maxPrice) {
		return { quoted: true, fill: null };
	}
	const fee = computeTakerFeePerShare(pFill, m.fd);
	if (enforceBreakEvenLimit && modelProb - pFill - fee < 0) {
		return { quoted: true, fill: null };
	}
	const { midAt60s, hasRealM60 } = findMidAt60s(prints, exec.tsMs, exec.price);
	const markout = computeFiveTermMarkout({
		side: 1,
		midAtDecision,
		fillPrice: pFill,
		midAt60s,
		settlementOutcome,
		feePerShare: fee,
	});
	const shares = notionalUsd / pFill;
	return {
		quoted: true,
		fill: {
			eventId: m.eventId,
			marketId: m.marketId,
			executionMode: "taker_diagnostic",
			signalTsMs: m.asOfMs,
			fillTsMs: exec.tsMs,
			midAtDecision,
			fillPrice: pFill,
			modelProb,
			settlementOutcome,
			notionalUsd,
			feePerShare: fee,
			netPnlUsd: shares * markout.netPerShare,
			hasRealM60,
			markout,
		},
	};
}
