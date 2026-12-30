#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/go1000-vrp-l2-shadow.ts
 * Purpose: Research Seat 1 shadow & OOS harness for spike.5050 upgrading
 *   go1000 (#1 ranked poly-strategy-index strategy) with merged PR #1004
 *   (b05144a14a) F(T) dated futures forward + funding-carry drift + VRP-shrunk
 *   RV+SVI p*(S_t) and PR #1000 (3642fb241) drifted SV-t3/BGK one-touch barrier
 *   models, replacing the rejected naive HV baseline.
 *   Tests BOTH $0-fee passive maker (maker_only, PRIMARY) AND diagnostic taker
 *   (fd={r:0.01, e:1}, explicitly tagged "TAKER — PAYS FEE, BLOCKED ON PROD").
 * Scope: Sterile scripts/quant/ CLI only; ZERO runtime edits; Node 22 --permission
 *   safe (node:fs, node:path, node:url + pure ../../app/src/features/fair-value).
 * Invariants:
 *   - MAKER_ONLY ($0 fee) is PRIMARY; taker is diagnostic-only and BLOCKED ON PROD.
 *   - Lockbox preview/cd7425ab858c is NEVER referenced or touched.
 *   - Strictly causal Binance klines (closeMs <= asOfMs), Deribit closeMs=openMs+1h
 *     exact index match, DEV-only sviVrpRatioDev, event-grouped zero-overlap splits.
 *   - Pessimistic passive fills require strict post-latency trade-through (< pLimit).
 *   - Exact 5-term markout algebraic identity |sum(T1..T5) - net| < 1e-12.
 *   - result.json capped <= 13,500 B (single-frame inline_gzip safe).
 *   - Live capital stays BLOCK RELEASE / UNPROVEN.
 * Links: https://poly.cognidao.org/work/items/spike.5050,
 *   https://poly.cognidao.org/knowledge/trader-go1000,
 *   https://poly.cognidao.org/knowledge/fair-value-models,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist,
 *   https://poly.cognidao.org/knowledge/polymarket-edge-canon
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI research tool

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	aggregateKlinesToHourlyRv,
	assignChronologicalEventSplits,
	bonferroniTThreshold,
	buildCausalDiurnalVarianceProfile,
	type CalibrationObservation,
	type CryptoFittedSviExpirySlice,
	clampProb,
	computeAnnualizedForwardCarry,
	computeCarryAnchoredForward,
	computeDiurnalVarianceFraction,
	computeDiurnalVarianceMultiplier,
	computePolymarketPerShareFee,
	computeRealizedVolFromHourlyRv,
	cryptoDistributionFairValueModel,
	DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
	type DiurnalVarianceProfile,
	digitalAboveProb,
	evaluateCryptoDistributionFairValue,
	evaluateCryptoRvSviTotalVarEnsemble,
	evaluateFairValueCalibration,
	fitRawSviSlice,
	type HourlyRealizedVarianceBar,
	type HourlyVarianceSample,
	oneTouchReflectionProb,
	type SviFitPoint,
	type SviSliceParams,
	type VenueFeeDescriptor,
} from "../../app/src/features/fair-value";

export const MAKER_PRIMARY_LABEL = "MAKER_ONLY ($0 FEE, PRIMARY)" as const;
export const TAKER_DIAGNOSTIC_FLAG =
	"🚩 TAKER — PAYS FEE, BLOCKED ON PROD" as const;
export const LIVE_CRYPTO_FD: VenueFeeDescriptor = Object.freeze({
	rate: 0.01,
	exponent: 1,
	takerOnly: true,
});
export const MAX_RESULT_BYTES = 13_500;
export const FROZEN_DEV_VRP_RATIO = 0.666;
export const DEFAULT_NOTIONAL_USD = 100;
export const MIN_SHARES_DUST_FILTER = 50;

const GAMMA_API = "https://gamma-api.polymarket.com";
const CLOB_API = "https://clob.polymarket.com";
const DATA_API = "https://data-api.polymarket.com";
const BINANCE_API = "https://data-api.binance.vision";
const BINANCE_FAPI = "https://fapi.binance.com";
const DERIBIT_API = "https://www.deribit.com/api/v2/public";
const DERIBIT_HISTORY_API = "https://history.deribit.com/api/v2/public";

const BTC_DAILY_SERIES_ID = 45;
const ETH_DAILY_SERIES_ID = 42;
const BTC_BARRIER_DAILY_SERIES_ID = 10200;
const ETH_BARRIER_DAILY_SERIES_ID = 11297;
const BTC_BARRIER_WEEKLY_SERIES_ID = 10151;
const ETH_BARRIER_WEEKLY_SERIES_ID = 10152;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MS_PER_YEAR = 365 * DAY_MS;
const ONE_MIN_YEARS = 1 / (365 * 24 * 60);
const TARGET_NOTIONALS = [25, 50, 100, 250, 500] as const;

export const E0_COUNTERPARTY_ECOLOGY = Object.freeze({
	who: "Retail directional sellers/hedgers exiting near-expiry [0.95, 0.995] favorites early or buying cheap rounded-strike lottery barriers [0.01, 0.25], plus spot/HV-only Polymarket makers ignoring dated futures carry F(T), funding drift, and VRP-shrunk Deribit SVI.",
	whyNegativeEv:
		"Early liquidity/impatience before 17:00 UTC settlement (recycling capital rather than waiting for 1-3c), leverage/entertainment utility on low-priced barriers, and simpler spot-only quoting models.",
	whyFasterDesksLeaveIt:
		"Small per-market deployable L2 depth ($100-$2,000 event-capped, below institutional desk minimums), fragmented retail strike grids, and $0-fee post-only patience required to avoid fd={r:0.01, e:1} taker fees (empirically tested here against toxic flow / adverse selection).",
});

// ---------------------------------------------------------------------------
// Utility math & rounding
// ---------------------------------------------------------------------------

const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};
const r1 = (v: number): number => Math.round(v * 10) / 10;
const r2 = (v: number): number => Math.round(v * 100) / 100;
const r4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const sleep = (ms: number): Promise<void> =>
	new Promise((res) => setTimeout(res, ms));

function clampAbs(v: number, lim: number): number {
	if (!Number.isFinite(v)) return 0;
	return Math.max(-lim, Math.min(lim, v));
}

function meanOfNonNull(vals: readonly (number | null)[]): number | null {
	let sum = 0;
	let cnt = 0;
	for (const v of vals) {
		if (v !== null && Number.isFinite(v)) {
			sum += v;
			cnt += 1;
		}
	}
	return cnt > 0 ? sum / cnt : null;
}

function quantile(sorted: readonly number[], q: number): number | null {
	if (sorted.length === 0) return null;
	const pos = (sorted.length - 1) * q;
	const lo = Math.floor(pos);
	const hi = Math.ceil(pos);
	const a = sorted[lo] ?? sorted[0] ?? 0;
	const b = sorted[hi] ?? a;
	return a + (b - a) * (pos - lo);
}

function median(vals: readonly number[]): number | null {
	const finite = vals.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
	return quantile(finite, 0.5);
}

export function tickSizeForPrice(price: number): number {
	return price >= 0.95 || price <= 0.05 ? 0.001 : 0.01;
}

export function floorToTick(price: number, tickSize: number): number {
	if (!Number.isFinite(price) || !Number.isFinite(tickSize) || tickSize <= 0) {
		return 0.01;
	}
	const steps = Math.floor((price + 1e-12) / tickSize);
	return Math.round(steps * tickSize * 10_000) / 10_000;
}

export function ceilToTick(price: number, tickSize: number): number {
	if (!Number.isFinite(price) || !Number.isFinite(tickSize) || tickSize <= 0) {
		return 0.99;
	}
	const steps = Math.ceil((price - 1e-12) / tickSize);
	return Math.round(steps * tickSize * 10_000) / 10_000;
}

function calcTStat(values: readonly number[]): number | null {
	const n = values.length;
	if (n < 2) return null;
	const mean = values.reduce((s, x) => s + x, 0) / n;
	const varSum = values.reduce((s, x) => s + (x - mean) * (x - mean), 0);
	const sd = Math.sqrt(varSum / (n - 1));
	if (!Number.isFinite(sd) || sd <= 1e-12) return null;
	return mean / (sd / Math.sqrt(n));
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CliMode = "fixture" | "live-l2" | "historical-oos";
export type OosFamily = "daily" | "barrier";
export type ProtoFamily =
	| "crypto_barrier"
	| "crypto_daily_above"
	| "crypto_hourly_above"
	| "crypto_intraday_updown"
	| "crypto_bucket"
	| "other";

export type DigitalVariantName =
	| "naive_hv_baseline"
	| "pr1004_fwd_vrp_rn"
	| "pr1004_fwd_funding_vrp";

export type BarrierVariantName =
	| "naive_hv_barrier_baseline"
	| "pr1000_drifted_bgk_vrp_carry"
	| "pr1000_drifted_bgk_rv_mom";

export interface FeeDescriptorLike {
	readonly r: number;
	readonly e: number;
	readonly to?: boolean;
}

export interface ParsedCryptoSpec {
	readonly family: ProtoFamily;
	readonly symbol: string | null;
	readonly kind: "barrier" | "above_below" | "updown" | "bucket" | "unknown";
	readonly barrier?: number;
	readonly touchDir?: "up" | "down";
	readonly strike?: number;
	readonly dir?: "above" | "below";
	readonly intervalSec?: number;
	readonly skipReason?: string;
	readonly windowStartSec?: number | null;
}

export interface Kline {
	readonly openMs: number;
	readonly open: number;
	readonly high: number;
	readonly low: number;
	readonly close: number;
	readonly closeMs: number;
}

export interface TradePrint {
	readonly tsMs: number;
	/** Normalized price in [0, 1] for the traded outcome token (YES by default). */
	readonly price: number;
	readonly size: number;
}

export interface BookLevel {
	readonly price: number;
	readonly size: number;
}

export interface NormalizedBook {
	readonly tokenId: string;
	readonly conditionId: string;
	readonly tsMs: number;
	readonly tickSize: number;
	readonly minOrderSize: number;
	readonly bids: readonly BookLevel[];
	readonly asks: readonly BookLevel[];
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
	readonly mid: number | null;
	readonly spread: number | null;
	readonly bestAskShares: number;
	readonly bestAskUsd: number;
	readonly bidQueueTopSh: number;
	readonly totalAskUsdCap995: number;
}

export interface WalkFillResult {
	readonly fillable: boolean;
	readonly vwap: number | null;
	readonly shares: number;
	readonly usdFilled: number;
	readonly maxPrice: number | null;
	readonly levelsUsed: number;
	readonly meetsDustFilter: boolean;
}

export interface CarryFeatures {
	readonly datedCarryAnn: number | null;
	readonly deribitFundingAnn: number | null;
	readonly binanceFundingAnn: number | null;
	readonly deribitPerpBasis: number | null;
	readonly binancePerpBasis: number | null;
	readonly fundingBlendAnn: number | null;
	readonly rnCarryAnn: number;
	readonly perpBasis: number;
	readonly forwardRn: number;
	readonly usdtUsdBasisBps: number | null;
}

export interface FiveTermMarkout {
	readonly side: 1 | -1;
	readonly t1HalfSpread: number;
	readonly t2Incentives: number;
	readonly t3InstantToxicity: number;
	readonly t4MacroDrift: number | null;
	readonly t5FeesSlip: number;
	readonly m60: number;
	readonly netPerShare: number | null;
	readonly identityError: number | null;
}

export interface SimulatedTrade {
	readonly eventId: string;
	readonly marketId: string;
	readonly eventEndMs: number;
	readonly symbol: string;
	readonly outcomeSide: "YES" | "NO";
	readonly executionMode: "maker_only" | "taker_diagnostic";
	readonly signalTsMs: number;
	readonly fillTsMs: number;
	readonly midAtDecision: number;
	readonly fillPrice: number;
	readonly midAt60s: number;
	readonly hasRealM60: boolean;
	readonly settlementOutcome: 0 | 1;
	readonly modelProb: number;
	readonly feePerShare: number;
	readonly notionalUsd: number;
	readonly shares: number;
	readonly feeUsd: number;
	readonly netPnlUsd: number;
	readonly markout: FiveTermMarkout;
}

export interface ExTop3Stats {
	readonly nEvents: number;
	readonly netPnlUsd: number;
	readonly roiPct: number;
	readonly tStat: number | null;
}

export interface EventClusteredTradeStats {
	readonly executionMode: "maker_only" | "taker_diagnostic";
	readonly flag: string;
	readonly nQuoted: number;
	readonly nFilled: number;
	readonly fillRatePct: number;
	readonly nEvents: number;
	readonly netPnlUsd: number;
	readonly rawNetPnlUsd: number;
	readonly roiPct: number;
	readonly winRatePct: number | null;
	readonly avgFillPrice: number | null;
	readonly avgModelProb: number | null;
	readonly tStat: number | null;
	readonly trialCount: number;
	readonly tBonf: number;
	readonly passesTBonf: boolean;
	readonly exTop3: ExTop3Stats | null;
	readonly h1NetPnlUsd: number;
	readonly h2NetPnlUsd: number;
	readonly maxDrawdownUsd: number;
	readonly n95: number | null;
	readonly nStarZ2: number | null;
	readonly nStarZ3: number | null;
	readonly avgMarkout: {
		readonly t1: number | null;
		readonly t2: number | null;
		readonly t3: number | null;
		readonly t4: number | null;
		readonly t5: number | null;
		readonly m60: number | null;
		readonly net: number | null;
		readonly maxIdentityErr: number;
		readonly hasRealM60Pct: number | null;
	};
}

export interface PairedEventDelta {
	readonly nEventsUnion: number;
	readonly deltaNetPnlUsd: number;
	readonly deltaMeanPerEvent: number;
	readonly pairedTStat: number | null;
}

export interface ScopedVerdict {
	readonly verdict: "PAPER_SHADOW_CANDIDATE" | "BASELINE_REJECTED" | "UNPROVEN";
	readonly capitalGate: "BLOCK RELEASE";
	readonly primaryExecution: string;
	readonly takerFlag: string;
	readonly testedScope: string;
	readonly notTested: string;
	readonly reopenCondition: string;
	readonly reasons: readonly string[];
}

export interface CliArgs {
	readonly mode: CliMode;
	readonly family: OosFamily;
	readonly cycles: number;
	readonly intervalSec: number;
	readonly maxMarkets: number;
	readonly maxEvents: number;
	readonly softDeadlineSec: number;
}

// ---------------------------------------------------------------------------
// CLI arg parser
// ---------------------------------------------------------------------------

export function parseCliArgs(argv: readonly string[]): CliArgs {
	const getStr = (name: string, def: string): string => {
		const idx = argv.indexOf(name);
		if (idx === -1) return def;
		const v = argv[idx + 1];
		if (!v || v.startsWith("--")) throw new Error(`missing value for ${name}`);
		return v;
	};
	const getInt = (name: string, def: number, min: number): number => {
		const idx = argv.indexOf(name);
		if (idx === -1) return def;
		const raw = Number(argv[idx + 1]);
		if (!Number.isFinite(raw) || raw < min) {
			throw new Error(`invalid ${name}: ${argv[idx + 1]}`);
		}
		return Math.floor(raw);
	};
	const rawMode = getStr("--mode", "fixture");
	if (
		rawMode !== "fixture" &&
		rawMode !== "live-l2" &&
		rawMode !== "historical-oos"
	) {
		throw new Error(`invalid --mode: ${rawMode}`);
	}
	const rawFam = getStr("--family", "daily");
	if (rawFam !== "daily" && rawFam !== "barrier") {
		throw new Error(`invalid --family: ${rawFam}`);
	}
	return {
		mode: rawMode,
		family: rawFam,
		cycles: getInt("--cycles", 4, 1),
		intervalSec: getInt("--interval-sec", 65, 0),
		maxMarkets: getInt("--max-markets", 220, 30),
		maxEvents: getInt("--max-events", 420, 20),
		softDeadlineSec: getInt("--soft-deadline-s", 520, 60),
	};
}

// ---------------------------------------------------------------------------
// Fee, parsing, touch guards & orderbook math
// ---------------------------------------------------------------------------

export function toVenueFeeDescriptor(
	fd: FeeDescriptorLike | null | undefined,
): VenueFeeDescriptor {
	if (!fd || !Number.isFinite(fd.r) || fd.r < 0) return LIVE_CRYPTO_FD;
	return {
		rate: fd.r,
		exponent: Number.isFinite(fd.e) && fd.e >= 0 ? fd.e : 1,
		takerOnly: fd.to !== false,
	};
}

export function calcPerShareFee(
	price: number,
	mode: "maker" | "taker",
	fd: VenueFeeDescriptor = LIVE_CRYPTO_FD,
): number {
	return computePolymarketPerShareFee(price, fd, mode);
}

const MONTHS = [
	"january",
	"february",
	"march",
	"april",
	"may",
	"june",
	"july",
	"august",
	"september",
	"october",
	"november",
	"december",
] as const;
const MONTHS_SHORT: Readonly<Record<string, number>> = {
	JAN: 0,
	FEB: 1,
	MAR: 2,
	APR: 3,
	MAY: 4,
	JUN: 5,
	JUL: 6,
	AUG: 7,
	SEP: 8,
	OCT: 9,
	NOV: 10,
	DEC: 11,
};
const MONTH_MAP: Readonly<Record<string, number>> = {
	...Object.fromEntries(MONTHS.map((m, i) => [m, i])),
	...Object.fromEntries(MONTHS.map((m, i) => [m.slice(0, 3), i])),
	sept: 8,
};
const MO_ALT = Object.keys(MONTH_MAP).join("|");
const RANGE_RE = new RegExp(
	`\\b(${MO_ALT})\\s+(\\d{1,2})\\s*[–-]\\s*(?:[a-z]+\\s+)?\\d{1,2}`,
	"i",
);
const IN_MO_RE = new RegExp(
	`\\bin\\s+(${MONTHS.join("|")})(?:\\s+(\\d{4}))?\\b`,
	"i",
);
const ON_DAY_RE = new RegExp(`\\bon\\s+(${MO_ALT})\\s+(\\d{1,2})\\b`, "i");

function parseSymbol(text: string): string | null {
	const t = text.toLowerCase();
	if (/\b(bitcoin|btc)\b/.test(t)) return "BTCUSDT";
	if (/\b(ethereum|eth)\b/.test(t)) return "ETHUSDT";
	if (/\b(solana|sol)\b/.test(t)) return "SOLUSDT";
	if (/\b(xrp|ripple)\b/.test(t)) return "XRPUSDT";
	return null;
}

function parseUsd(raw: string): number | null {
	const m = raw
		.trim()
		.replace(/[$,]/g, "")
		.match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/);
	if (!m) return null;
	const v = Number(m[1]);
	if (!Number.isFinite(v) || v <= 0) return null;
	const u = (m[2] ?? "").toLowerCase();
	return u === "k" ? v * 1000 : u === "m" ? v * 1e6 : v;
}

function parseTitleStartSec(title: string, endSec: number): number | null {
	const ed =
		endSec > 0 ? new Date(endSec * 1000) : new Date("2026-12-30T00:00:00Z");
	const ry = ed.getUTCFullYear();
	const yrFor = (mo: number) => (mo > ed.getUTCMonth() + 1 ? ry - 1 : ry);
	const mR = title.match(RANGE_RE);
	if (mR) {
		const mo = MONTH_MAP[(mR[1] ?? "").toLowerCase()];
		const day = Number(mR[2]);
		if (mo !== undefined && day >= 1 && day <= 31) {
			return Math.floor(Date.UTC(yrFor(mo), mo, day) / 1000);
		}
	}
	const mM = title.match(IN_MO_RE);
	if (mM) {
		const mo = MONTH_MAP[(mM[1] ?? "").toLowerCase()];
		if (mo !== undefined) {
			return Math.floor(
				Date.UTC(mM[2] ? Number(mM[2]) : yrFor(mo), mo, 1) / 1000,
			);
		}
	}
	const mO = title.match(ON_DAY_RE);
	if (mO) {
		const mo = MONTH_MAP[(mO[1] ?? "").toLowerCase()];
		const day = Number(mO[2]);
		if (mo !== undefined && day >= 1 && day <= 31) {
			return Math.floor(Date.UTC(yrFor(mo), mo, day) / 1000);
		}
	}
	return null;
}

/** Parse BTC/ETH/SOL/XRP title/slug into typed spec; strictly excludes 5m/15m updown. */
export function parseCryptoMarketSpec(
	title: string,
	slug: string,
	eventSlug: string,
	endSec: number,
	startSec: number | null = null,
	groupItemTitle = "",
): ParsedCryptoSpec {
	const text = `${title} ${groupItemTitle} ${slug} ${eventSlug}`.toLowerCase();
	const symbol = parseSymbol(text);
	if (!symbol) {
		return {
			family: "other",
			symbol: null,
			kind: "unknown",
			skipReason: "unsupported_symbol",
		};
	}
	if (
		/\b(up or down|updown)\b/.test(text) ||
		/\b(5m|15m|1h|4h|5-minute|15-minute|5 min|15 min|1 hour|4 hour)\b/.test(
			text,
		)
	) {
		if (/\b(5m|15m|5-minute|15-minute|5 min|15 min)\b/.test(text)) {
			return {
				family: "crypto_intraday_updown",
				symbol,
				kind: "unknown",
				skipReason: "excluded_5m_15m",
			};
		}
		const intervalSec = /\b4h\b|4 hour/.test(text)
			? 14_400
			: /\b1d\b|up-or-down-on-/.test(text)
				? 86_400
				: 3600;
		return {
			family: "crypto_intraday_updown",
			symbol,
			kind: "updown",
			intervalSec,
		};
	}
	const combinedTitle = `${title} ${groupItemTitle}`.trim();
	if (
		/\b(reach|hit|dip to|dip below|touch|drop to|fall to|pump to|above .* by |below .* by |all[\s-]time high|ath)\b/.test(
			combinedTitle.toLowerCase(),
		) ||
		/\b(what price will .* hit|hit-on-|dip-to-|reach-)\b/.test(text) ||
		/[↑↓]\s*\$?[\d,]+/.test(combinedTitle)
	) {
		const m = title.match(
			/\b(reach|hit|dip to|dip below|drop to|fall to|pump to|touch|above|below)\s+\$?([\d,]+(?:\.\d+)?[kKmM]?)/i,
		);
		const mA = !m
			? `${groupItemTitle} ${title}`.match(
					/([↑↓])\s*\$?([\d,]+(?:\.\d+)?[kKmM]?)/,
				)
			: null;
		const verb = (m?.[1] ?? mA?.[1] ?? "").toLowerCase();
		const barrier = m?.[2] ? parseUsd(m[2]) : mA?.[2] ? parseUsd(mA[2]) : null;
		const touchDir: "up" | "down" | undefined =
			verb === "↓" ||
			verb.startsWith("dip") ||
			verb.startsWith("drop") ||
			verb.startsWith("fall") ||
			verb === "below"
				? "down"
				: verb
					? "up"
					: undefined;
		const tw = parseTitleStartSec(title, endSec);
		const ws =
			tw && tw > 0
				? tw
				: startSec && startSec > 0
					? startSec
					: endSec > 0
						? endSec - 30 * 86_400
						: null;
		if (barrier && touchDir) {
			return {
				family: "crypto_barrier",
				symbol,
				kind: "barrier",
				barrier,
				touchDir,
				windowStartSec: ws,
			};
		}
		return {
			family: "crypto_barrier",
			symbol,
			kind: "unknown",
			skipReason: "unparsed_barrier",
			windowStartSec: ws,
		};
	}
	if (
		/\b(between|range)\b/.test(title.toLowerCase()) ||
		/\$[\d,]+(?:\.\d+)?\s*[–-]\s*\$?[\d,]+/.test(combinedTitle)
	) {
		return {
			family: "crypto_bucket",
			symbol,
			kind: "bucket",
			skipReason: "bucket_out_of_scope",
		};
	}
	if (/\b(above|below|greater than|less than|over|under)\b/.test(text)) {
		const hasHour =
			/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*(?:et|est|edt|utc|pt|pst|pdt)?\b/i.test(
				title,
			) || /-\d{1,2}(?:am|pm)-et\b/i.test(`${slug} ${eventSlug}`);
		const family: ProtoFamily = hasHour
			? "crypto_hourly_above"
			: "crypto_daily_above";
		const m = combinedTitle.match(
			/\b(above|below|greater than|less than|over|under)\s+\$?([\d,]+(?:\.\d+)?[kKmM]?)/i,
		);
		if (m) {
			const v = (m[1] ?? "").toLowerCase();
			const strike = parseUsd(m[2] ?? "");
			if (strike) {
				return {
					family,
					symbol,
					kind: "above_below",
					strike,
					dir:
						v === "above" || v === "over" || v.startsWith("greater")
							? "above"
							: "below",
				};
			}
		}
		return { family, symbol, kind: "unknown", skipReason: "unparsed_strike" };
	}
	return {
		family: "other",
		symbol,
		kind: "unknown",
		skipReason: "unsupported_family",
	};
}

const EXCLUDED_NON_DIGITAL_ABOVE_RE =
	/\b(?:eth\s*\/\s*btc|btc\s*\/\s*eth|outperform|vs\.?|reach|hit|dip|touch|up or down|updown|5m|15m|between|dominance|market\s+cap|fdv|etf)\b/i;
const DAILY_DIGITAL_EXPIRY_RE =
	/\b(bitcoin|btc|ethereum|eth)\b.*?\b(above|below)\s+\$?(\d+(?:\.\d+)?)\s*(k)?\s+on\s+[a-z]+\s+\d{1,2}/i;
const DAILY_SHORT_DIGITAL_EXPIRY_RE =
	/\b(bitcoin|btc|ethereum|eth)\b.*?\b(above|below)\s+\$?(\d+(?:\.\d+)?)\s*(k)?\??$/i;
const HOURLY_DIGITAL_EXPIRY_RE =
	/\b(bitcoin|btc|ethereum|eth)\b.*?\b(above|below)\s+\$?(\d+(?:\.\d+)?)\s*(k)?\s+on\s+[a-z]+\s+\d{1,2}.*?\d{1,2}(?::\d{2})?\s*(?:am|pm)/i;

function parseBtcEthDailyAboveTitle(title: string): {
	readonly symbol: "BTCUSDT" | "ETHUSDT";
	readonly strike: number;
	readonly direction: "above" | "below";
} | null {
	if (EXCLUDED_NON_DIGITAL_ABOVE_RE.test(title) || /%/.test(title)) return null;
	if (HOURLY_DIGITAL_EXPIRY_RE.test(title.replace(/,/g, ""))) return null;
	const clean = title.replace(/,/g, "");
	const m =
		DAILY_DIGITAL_EXPIRY_RE.exec(clean) ??
		DAILY_SHORT_DIGITAL_EXPIRY_RE.exec(clean);
	if (!m) return null;
	const asset = (m[1] ?? "").toLowerCase();
	const verb = (m[2] ?? "").toLowerCase();
	const rawVal = Number(m[3]);
	if (!Number.isFinite(rawVal) || rawVal <= 0) return null;
	return {
		symbol: asset.startsWith("eth") ? "ETHUSDT" : "BTCUSDT",
		strike: m[4] ? rawVal * 1000 : rawVal,
		direction: verb === "below" ? "below" : "above",
	};
}

const EXCLUDED_NON_BARRIER_RE =
	/\b(?:eth\s*\/\s*btc|btc\s*\/\s*eth|outperform|vs\.?|up or down|updown|5m|15m|5-minute|15-minute|between|dominance|market\s+cap|fdv|etf|gas\s+fees?|green\s+days?|red\s+days?)\b|%/i;
const BARRIER_TITLE_RE =
	/\b(reach|hit|touch|pump\s+to|climb\s+to|rally\s+to|dip\s+to|dip\s+below|drop\s+to|drop\s+below|fall\s+to|fall\s+below|crash\s+to|plunge\s+to)\s+\$?(\d+(?:\.\d+)?)\s*([km])?\b/i;
const BARRIER_GROUP_RE = /([↑↓])\s*\$?(\d+(?:\.\d+)?)\s*([km])?/i;
const BARRIER_CONTEXT_RE =
	/\b(?:what\s+price\s+will|hit|reach|dip|touch|drop|fall|crash|plunge)\b/i;

function parseBtcEthBarrierTitle(
	title: string,
	groupItemTitle = "",
): {
	readonly symbol: "BTCUSDT" | "ETHUSDT";
	readonly barrier: number;
	readonly touchDir: "up" | "down";
} | null {
	const combined = `${title} ${groupItemTitle}`;
	if (EXCLUDED_NON_BARRIER_RE.test(combined)) return null;
	const cleanTitle = title.replace(/,/g, "");
	const cleanGroup = groupItemTitle.replace(/,/g, "");
	const hasBtc = /\b(?:bitcoin|btc)\b/i.test(cleanTitle);
	const hasEth = /\b(?:ethereum|eth)\b/i.test(cleanTitle);
	if (hasBtc === hasEth) return null;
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
	return {
		symbol: hasEth ? "ETHUSDT" : "BTCUSDT",
		barrier,
		touchDir,
	};
}

export function isBarrierAlreadyTouched(
	spec: Pick<
		ParsedCryptoSpec,
		"kind" | "barrier" | "touchDir" | "windowStartSec"
	>,
	liveSpot: number,
	bars: readonly Kline[],
	recent1mBars: readonly Kline[] = [],
	mktYesPrice: number | null = null,
	preTouchProb: number | null = null,
	asOfMs: number | null = null,
): {
	readonly touched: boolean;
	readonly suspectAlreadyTouched: boolean;
	readonly reason: string | null;
} {
	if (spec.kind !== "barrier" || !spec.barrier || !spec.touchDir) {
		return { touched: false, suspectAlreadyTouched: false, reason: null };
	}
	const b = spec.barrier;
	const isUp = spec.touchDir === "up";
	if (liveSpot > 0 && (isUp ? liveSpot >= b : liveSpot <= b)) {
		return {
			touched: true,
			suspectAlreadyTouched: false,
			reason: "live_spot_crossed",
		};
	}
	const wsMs = (spec.windowStartSec ?? 0) * 1000;
	for (const k of bars) {
		if (wsMs > 0 && k.closeMs < wsMs) continue;
		if (asOfMs !== null && k.closeMs > asOfMs) continue;
		if (isUp ? k.high >= b : k.low <= b) {
			return {
				touched: true,
				suspectAlreadyTouched: false,
				reason: "kline_crossed",
			};
		}
	}
	for (const k of recent1mBars) {
		if (wsMs > 0 && k.closeMs < wsMs) continue;
		if (asOfMs !== null && k.closeMs > asOfMs) continue;
		if (isUp ? k.high >= b : k.low <= b) {
			return {
				touched: true,
				suspectAlreadyTouched: false,
				reason: "kline_1m_crossed",
			};
		}
	}
	const suspect =
		mktYesPrice !== null &&
		preTouchProb !== null &&
		mktYesPrice >= 0.98 &&
		preTouchProb < 0.5;
	return {
		touched: false,
		suspectAlreadyTouched: suspect,
		reason: suspect ? "price_ge_98_vs_low_prob" : null,
	};
}

function parseDeribitExpiryMs(code: string): number | null {
	const m = /^(\d{1,2})([A-Z]{3})(\d{2})$/.exec(code.toUpperCase());
	if (!m) return null;
	const day = Number(m[1]);
	const mon = MONTHS_SHORT[m[2] ?? ""];
	const year = 2000 + Number(m[3]);
	if (!Number.isFinite(day) || mon === undefined || !Number.isFinite(year)) {
		return null;
	}
	return Date.UTC(year, mon, day, 8, 0, 0);
}

export function listDeribitQuarterlyFutures(
	currency: "BTC" | "ETH",
	startMs: number,
	endMs: number,
): Array<{ readonly instrumentName: string; readonly expiryMs: number }> {
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
		return [];
	}
	const months = [
		{ monthIdx: 2, code: "MAR" },
		{ monthIdx: 5, code: "JUN" },
		{ monthIdx: 8, code: "SEP" },
		{ monthIdx: 11, code: "DEC" },
	] as const;
	const startYear = new Date(startMs).getUTCFullYear() - 1;
	const endYear = new Date(endMs).getUTCFullYear() + 1;
	const out: Array<{
		readonly instrumentName: string;
		readonly expiryMs: number;
	}> = [];
	for (let year = startYear; year <= endYear; year += 1) {
		for (const m of months) {
			const lastDay = new Date(Date.UTC(year, m.monthIdx + 1, 0)).getUTCDate();
			const lastDow = new Date(Date.UTC(year, m.monthIdx, lastDay)).getUTCDay();
			const fridayOffset = (lastDow - 5 + 7) % 7;
			const fridayDay = lastDay - fridayOffset;
			const expiryMs = Date.UTC(year, m.monthIdx, fridayDay, 8, 0, 0);
			if (
				expiryMs >= startMs + 7 * DAY_MS &&
				expiryMs <= endMs + 200 * DAY_MS
			) {
				out.push({
					instrumentName: `${currency}-${fridayDay}${m.code}${String(year).slice(-2)}`,
					expiryMs,
				});
			}
		}
	}
	return out.sort((a, b) => a.expiryMs - b.expiryMs);
}

interface RawBook {
	market?: string;
	asset_id?: string;
	timestamp?: string | number;
	tick_size?: string | number;
	min_order_size?: string | number;
	bids?: Array<{ price?: string | number; size?: string | number }>;
	asks?: Array<{ price?: string | number; size?: string | number }>;
}

export function normalizeBook(raw: RawBook): NormalizedBook {
	const parseLevels = (ls: RawBook["bids"], dir: "asc" | "desc"): BookLevel[] =>
		(ls ?? [])
			.map((l) => ({ price: Number(l.price), size: Number(l.size) }))
			.filter(
				(l) =>
					Number.isFinite(l.price) &&
					Number.isFinite(l.size) &&
					l.price > 0 &&
					l.price < 1 &&
					l.size > 0,
			)
			.sort((a, b) => (dir === "asc" ? a.price - b.price : b.price - a.price));
	const bids = parseLevels(raw.bids, "desc");
	const asks = parseLevels(raw.asks, "asc");
	const bestBid = bids[0]?.price ?? null;
	const bestAsk = asks[0]?.price ?? null;
	const mid =
		bestBid !== null && bestAsk !== null
			? (bestBid + bestAsk) / 2
			: (bestBid ?? bestAsk);
	const spread =
		bestBid !== null && bestAsk !== null ? r4(bestAsk - bestBid) : null;
	const bestAskShares = asks[0]?.size ?? 0;
	const bestAskUsd = bestAsk !== null ? bestAsk * bestAskShares : 0;
	const totalAskUsdCap995 = asks
		.filter((l) => l.price <= 0.995)
		.reduce((s, l) => s + l.price * l.size, 0);
	const tickRaw = Number(raw.tick_size);
	const minOrdRaw = Number(raw.min_order_size);
	return {
		tokenId: String(raw.asset_id ?? ""),
		conditionId: String(raw.market ?? ""),
		tsMs: Number(raw.timestamp) || Date.now(),
		tickSize: Number.isFinite(tickRaw) && tickRaw > 0 ? tickRaw : 0.001,
		minOrderSize: Number.isFinite(minOrdRaw) && minOrdRaw > 0 ? minOrdRaw : 5,
		bids,
		asks,
		bestBid,
		bestAsk,
		mid,
		spread,
		bestAskShares: r2(bestAskShares),
		bestAskUsd: r2(bestAskUsd),
		bidQueueTopSh: r2(bids[0]?.size ?? 0),
		totalAskUsdCap995: r2(totalAskUsdCap995),
	};
}

export function walkAskNotional(
	asks: readonly BookLevel[],
	targetUsd: number,
): WalkFillResult {
	if (!Number.isFinite(targetUsd) || targetUsd <= 0 || asks.length === 0) {
		return {
			fillable: false,
			vwap: null,
			shares: 0,
			usdFilled: 0,
			maxPrice: null,
			levelsUsed: 0,
			meetsDustFilter: false,
		};
	}
	let remUsd = targetUsd;
	let shares = 0;
	let usdFilled = 0;
	let maxPrice: number | null = null;
	let levelsUsed = 0;
	for (const l of asks) {
		if (l.price <= 0 || l.size <= 0) continue;
		const takeUsd = Math.min(remUsd, l.price * l.size);
		shares += takeUsd / l.price;
		usdFilled += takeUsd;
		remUsd -= takeUsd;
		maxPrice = l.price;
		levelsUsed += 1;
		if (remUsd <= 1e-6) {
			return {
				fillable: true,
				vwap: r4(usdFilled / shares),
				shares: r2(shares),
				usdFilled: r2(usdFilled),
				maxPrice,
				levelsUsed,
				meetsDustFilter: shares >= MIN_SHARES_DUST_FILTER,
			};
		}
	}
	return {
		fillable: false,
		vwap: shares > 0 ? r4(usdFilled / shares) : null,
		shares: r2(shares),
		usdFilled: r2(usdFilled),
		maxPrice,
		levelsUsed,
		meetsDustFilter: shares >= MIN_SHARES_DUST_FILTER,
	};
}

export function computeMaxDeployableCarryUsd(
	asks: readonly BookLevel[],
	modelProb: number,
	fd: VenueFeeDescriptor = LIVE_CRYPTO_FD,
	minCarryEdge = 0.005,
	maxPrice = 0.995,
	minShares = MIN_SHARES_DUST_FILTER,
): number {
	if (!Number.isFinite(modelProb) || asks.length === 0) return 0;
	let cumUsd = 0;
	let cumSh = 0;
	for (const l of asks) {
		if (l.price <= 0 || l.size <= 0 || l.price > maxPrice) break;
		const margFee = calcPerShareFee(l.price, "taker", fd);
		if (modelProb - l.price - margFee < minCarryEdge) break;
		const nextUsd = cumUsd + l.price * l.size;
		const nextSh = cumSh + l.size;
		const vwap = nextUsd / nextSh;
		if (modelProb - vwap - calcPerShareFee(vwap, "taker", fd) < minCarryEdge) {
			break;
		}
		cumUsd = nextUsd;
		cumSh = nextSh;
	}
	return cumSh >= minShares ? r2(cumUsd) : 0;
}

// ---------------------------------------------------------------------------
// Realized volatility & upgraded PR #1004 / PR #1000 fair-value pricers
// ---------------------------------------------------------------------------

export function computeCloseToCloseHourlyVol(
	hourly: readonly Kline[],
	asOfMs: number,
	hoursBack: number,
	minBars: number,
): number | null {
	const fromMs = asOfMs - hoursBack * HOUR_MS;
	const bars = hourly.filter(
		(k) => k.closeMs <= asOfMs && k.openMs >= fromMs && k.close > 0,
	);
	if (bars.length < minBars) return null;
	const rets: number[] = [];
	for (let i = 1; i < bars.length; i += 1) {
		const a = bars[i - 1]?.close ?? 0;
		const b = bars[i]?.close ?? 0;
		if (a > 0 && b > 0) rets.push(Math.log(b / a));
	}
	if (rets.length < minBars - 1) return null;
	const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
	const variance =
		rets.reduce((s, x) => s + (x - mean) * (x - mean), 0) / (rets.length - 1);
	const ann = Math.sqrt(Math.max(0, variance) * 8760);
	return Number.isFinite(ann) && ann > 0 ? ann : null;
}

export function hourlyCloseVolFromRvBars(
	hourlyRv: readonly HourlyRealizedVarianceBar[],
	endIdx: number,
): number | null {
	const start = Math.max(1, endIdx - 167);
	let sumSq = 0;
	let cnt = 0;
	for (let i = start; i <= endIdx; i += 1) {
		const prev = hourlyRv[i - 1];
		const cur = hourlyRv[i];
		if (!prev || !cur || prev.close <= 0 || cur.close <= 0) continue;
		const dtMs = cur.closeMs - prev.closeMs;
		if (dtMs <= 0 || dtMs > 2 * HOUR_MS) continue;
		const lr = Math.log(cur.close / prev.close);
		if (!Number.isFinite(lr)) continue;
		sumSq += lr * lr;
		cnt += 1;
	}
	if (cnt < 10) return null;
	const ann = Math.sqrt((sumSq / cnt) * 365 * 24);
	return Number.isFinite(ann) && ann > 0 ? ann : null;
}

export interface DigitalPriceResult {
	readonly probYes: number;
	readonly totalVariance: number | null;
	readonly sviW: number | null;
	readonly sviSlopeWp: number | null;
	readonly sviPath:
		| "bracketed_interp"
		| "single_diurnal_scaled"
		| "rv_fallback";
	readonly forwardAnchor: number;
	readonly driftAnn: number;
}

/** Rejected naive HV baseline from PR #972/PR #979 (min of BS/t3 over 7d/24h 1h RV). */
export function priceNaiveHvDigital(inp: {
	readonly spot: number;
	readonly strike: number;
	readonly direction: "above" | "below";
	readonly tRemYears: number;
	readonly sigma1h7d: number;
	readonly sigma1h24h: number;
}): DigitalPriceResult {
	const pBs7 = digitalAboveProb(
		inp.spot,
		inp.strike,
		inp.sigma1h7d,
		inp.tRemYears,
		inp.direction,
		false,
	);
	const pBs24 = digitalAboveProb(
		inp.spot,
		inp.strike,
		inp.sigma1h24h,
		inp.tRemYears,
		inp.direction,
		false,
	);
	const pT3_7 = digitalAboveProb(
		inp.spot,
		inp.strike,
		inp.sigma1h7d,
		inp.tRemYears,
		inp.direction,
		true,
	);
	const pT3_24 = digitalAboveProb(
		inp.spot,
		inp.strike,
		inp.sigma1h24h,
		inp.tRemYears,
		inp.direction,
		true,
	);
	// For side-neutral calibration, take the conservative min for the YES side if >=0.5,
	// or exact matching formula when evaluated per outcome side (`forOutcome`).
	const pMin = Math.min(pBs7, pBs24, pT3_7, pT3_24);
	return {
		probYes: clampProb(pMin),
		totalVariance: inp.sigma1h7d * inp.sigma1h7d * inp.tRemYears,
		sviW: null,
		sviSlopeWp: null,
		sviPath: "rv_fallback",
		forwardAnchor: inp.spot,
		driftAnn: 0,
	};
}

export function priceNaiveHvForOutcome(inp: {
	readonly spot: number;
	readonly strike: number;
	readonly direction: "above" | "below";
	readonly isNo: boolean;
	readonly tRemYears: number;
	readonly sigma1h7d: number;
	readonly sigma1h24h: number;
}): number {
	const wrap = (pYes: number) => (inp.isNo ? 1 - pYes : pYes);
	const pBs7 = wrap(
		digitalAboveProb(
			inp.spot,
			inp.strike,
			inp.sigma1h7d,
			inp.tRemYears,
			inp.direction,
			false,
		),
	);
	const pBs24 = wrap(
		digitalAboveProb(
			inp.spot,
			inp.strike,
			inp.sigma1h24h,
			inp.tRemYears,
			inp.direction,
			false,
		),
	);
	const pT3_7 = wrap(
		digitalAboveProb(
			inp.spot,
			inp.strike,
			inp.sigma1h7d,
			inp.tRemYears,
			inp.direction,
			true,
		),
	);
	const pT3_24 = wrap(
		digitalAboveProb(
			inp.spot,
			inp.strike,
			inp.sigma1h24h,
			inp.tRemYears,
			inp.direction,
			true,
		),
	);
	return clampProb(Math.min(pBs7, pBs24, pT3_7, pT3_24));
}

export function priceNaiveHvBarrierForOutcome(inp: {
	readonly spot: number;
	readonly barrier: number;
	readonly isNo: boolean;
	readonly tRemYears: number;
	readonly sigma1h7d: number;
	readonly sigma1h24h: number;
}): number {
	const wrap = (pYes: number) => (inp.isNo ? 1 - pYes : pYes);
	const p1 = wrap(
		oneTouchReflectionProb(
			inp.spot,
			inp.barrier,
			inp.sigma1h7d,
			inp.tRemYears,
			false,
		),
	);
	const p2 = wrap(
		oneTouchReflectionProb(
			inp.spot,
			inp.barrier,
			inp.sigma1h24h,
			inp.tRemYears,
			false,
		),
	);
	const p3 = wrap(
		oneTouchReflectionProb(
			inp.spot,
			inp.barrier,
			inp.sigma1h7d,
			inp.tRemYears,
			true,
		),
	);
	const p4 = wrap(
		oneTouchReflectionProb(
			inp.spot,
			inp.barrier,
			inp.sigma1h24h,
			inp.tRemYears,
			true,
		),
	);
	return clampProb(Math.min(p1, p2, p3, p4));
}

/**
 * Upgraded PR #1004 digital-above pricer invoking `evaluateCryptoRvSviTotalVarEnsemble`
 * directly with F(T) dated futures carry, VRP-shrunk SVI variance, and optional
 * V8 funding/perp-basis + skew-VRP drift.
 */
export function pricePr1004Digital(inp: {
	readonly variant: "pr1004_fwd_vrp_rn" | "pr1004_fwd_funding_vrp";
	readonly direction: "above" | "below";
	readonly strike: number;
	readonly spot: number;
	readonly spotObservedAtMs: number;
	readonly hourlyRv: readonly HourlyRealizedVarianceBar[];
	readonly rvObservedAtMs: number;
	readonly sviSlices: readonly CryptoFittedSviExpirySlice[];
	readonly expiryAtMs: number;
	readonly asOfMs: number;
	readonly diurnalProfile?: DiurnalVarianceProfile | null;
	readonly carry: CarryFeatures;
	readonly sviVrpScale: number;
	readonly maxSpotAgeMs?: number;
	readonly maxSigmaAgeMs?: number;
	readonly maxSviAgeMs?: number;
}): DigitalPriceResult | null {
	const rawTYears = (inp.expiryAtMs - inp.asOfMs) / MS_PER_YEAR;
	if (!Number.isFinite(rawTYears) || rawTYears <= 0) return null;

	const paramsBase = {
		...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
		maxSpotAgeMs: inp.maxSpotAgeMs ?? 4 * HOUR_MS,
		maxSigmaAgeMs: inp.maxSigmaAgeMs ?? 4 * HOUR_MS,
		maxSviAgeMs: inp.maxSviAgeMs ?? 6 * HOUR_MS,
		rvWeight: 0.1,
		sviVrpScale: inp.sviVrpScale,
		totalVarScale: 1.15,
		blendWeightT3: 0.4,
		skewWeight: 0,
		requireSvi: false,
	};

	const rnRes = evaluateCryptoRvSviTotalVarEnsemble(
		{
			direction: inp.direction,
			strike: inp.strike,
			spot: inp.spot,
			spotObservedAtMs: inp.spotObservedAtMs,
			forward: inp.carry.forwardRn,
			hourlyRv: inp.hourlyRv,
			rvObservedAtMs: inp.rvObservedAtMs,
			sviSlices: inp.sviSlices,
			expiryAtMs: inp.expiryAtMs,
			asOfMs: inp.asOfMs,
			...(inp.diurnalProfile ? { diurnalProfile: inp.diurnalProfile } : {}),
		},
		paramsBase,
	);
	if (!rnRes.ok) return null;

	const d = rnRes.diagnostics;
	const rvW =
		typeof d.rvW === "number" && Number.isFinite(d.rvW) ? d.rvW : null;
	const sviW =
		typeof d.sviW === "number" && Number.isFinite(d.sviW) ? d.sviW : null;
	const sviSlopeWp =
		typeof d.sviSlopeWp === "number" && Number.isFinite(d.sviSlopeWp)
			? d.sviSlopeWp
			: null;
	const wBlend =
		typeof d.wBlend === "number" && Number.isFinite(d.wBlend) ? d.wBlend : null;
	const sviPath =
		d.sviPath === "bracketed_interp" || d.sviPath === "single_diurnal_scaled"
			? d.sviPath
			: "rv_fallback";

	if (inp.variant === "pr1004_fwd_vrp_rn") {
		return {
			probYes: clampProb(rnRes.pStar),
			totalVariance: wBlend,
			sviW,
			sviSlopeWp,
			sviPath,
			forwardAnchor: inp.carry.forwardRn,
			driftAnn: inp.carry.rnCarryAnn,
		};
	}

	// PR #1004 V8: fixed V7 variance/tail + perp_basis (b=2.0) + skew-VRP drift (sv=-0.5).
	const perpBasisAnn = clampAbs(inp.carry.perpBasis / rawTYears, 1.5);
	const skewVrpDriftAnn =
		sviSlopeWp !== null && sviW !== null && rvW !== null
			? clampAbs(
					(-sviSlopeWp *
						Math.max(
							0,
							Math.sqrt(sviW / rawTYears) - Math.sqrt(rvW / rawTYears),
						)) /
						rawTYears,
					1.5,
				)
			: 0;
	const totalDriftAnn = clampAbs(
		2.0 * perpBasisAnn - 0.5 * skewVrpDriftAnn,
		2.0,
	);
	const fwdV8 =
		computeCarryAnchoredForward(inp.spot, totalDriftAnn, rawTYears) ?? inp.spot;

	const v8Res = evaluateCryptoRvSviTotalVarEnsemble(
		{
			direction: inp.direction,
			strike: inp.strike,
			spot: inp.spot,
			spotObservedAtMs: inp.spotObservedAtMs,
			forward: fwdV8,
			hourlyRv: inp.hourlyRv,
			rvObservedAtMs: inp.rvObservedAtMs,
			sviSlices: inp.sviSlices,
			expiryAtMs: inp.expiryAtMs,
			asOfMs: inp.asOfMs,
			...(inp.diurnalProfile ? { diurnalProfile: inp.diurnalProfile } : {}),
		},
		paramsBase,
	);
	if (!v8Res.ok) return null;

	return {
		probYes: clampProb(v8Res.pStar),
		totalVariance: wBlend,
		sviW,
		sviSlopeWp,
		sviPath,
		forwardAnchor: fwdV8,
		driftAnn: totalDriftAnn,
	};
}

/**
 * Upgraded PR #1000 one-touch barrier pricer invoking `evaluateCryptoDistributionFairValue`
 * with `barrierPricingMode: "drifted_sv_t3_bgk"` and 1m BGK monitoring shift.
 */
export function pricePr1000Barrier(inp: {
	readonly variant:
		| "pr1000_drifted_bgk_vrp_carry"
		| "pr1000_drifted_bgk_rv_mom";
	readonly barrier: number;
	readonly touchDir: "up" | "down";
	readonly spot: number;
	readonly spotObservedAtMs: number;
	readonly sigmaShortAnn: number;
	readonly sigmaLongAnn: number;
	readonly sigmaObservedAtMs: number;
	readonly expiryAtMs: number;
	readonly asOfMs: number;
	readonly diurnalMult: number;
	readonly rnCarryAnn: number;
	readonly trailingDrift7dAnn: number;
	readonly sviIvAnn: number | null;
	readonly maxSpotAgeMs?: number;
	readonly maxSigmaAgeMs?: number;
}): {
	readonly probYes: number;
	readonly sigmaEff: number;
	readonly driftAnn: number;
} | null {
	const rawTYears = (inp.expiryAtMs - inp.asOfMs) / MS_PER_YEAR;
	if (!Number.isFinite(rawTYears) || rawTYears <= 0) return null;
	const rvAnn = Math.sqrt(
		0.5 * inp.sigmaShortAnn * inp.sigmaShortAnn +
			0.5 * inp.sigmaLongAnn * inp.sigmaLongAnn,
	);
	const isCarry = inp.variant === "pr1000_drifted_bgk_vrp_carry";
	const wRv = isCarry ? 0.75 : 1.0;
	const volScale = isCarry ? 0.95 : 1.05;
	const blendT3 = isCarry ? 0.25 : 0.5;
	const driftAnn = isCarry ? inp.rnCarryAnn : 0.15 * inp.trailingDrift7dAnn;

	const ivAnn =
		inp.sviIvAnn !== null && Number.isFinite(inp.sviIvAnn) && inp.sviIvAnn > 0
			? inp.sviIvAnn
			: null;
	const sigmaEff =
		ivAnn !== null && wRv < 1
			? Math.sqrt(wRv * rvAnn * rvAnn + (1 - wRv) * ivAnn * ivAnn)
			: rvAnn;

	const res = evaluateCryptoDistributionFairValue(
		{
			contractKind: "one_touch_barrier",
			barrier: inp.barrier,
			touchDir: inp.touchDir,
			spot: inp.spot,
			spotObservedAtMs: inp.spotObservedAtMs,
			sigmaShortAnn: sigmaEff,
			sigmaLongAnn: sigmaEff,
			sigmaObservedAtMs: inp.sigmaObservedAtMs,
			expiryAtMs: inp.expiryAtMs,
			asOfMs: inp.asOfMs,
			diurnalVarianceMultiplier: inp.diurnalMult,
			driftAnn,
			monitoringStepYears: ONE_MIN_YEARS,
			barrierPricingMode: "drifted_sv_t3_bgk",
		},
		{
			...cryptoDistributionFairValueModel.defaultParams,
			maxSpotAgeMs: inp.maxSpotAgeMs ?? 4 * HOUR_MS,
			maxSigmaAgeMs: inp.maxSigmaAgeMs ?? 4 * HOUR_MS,
			blendWeightT3: blendT3,
			barrierVolScale: volScale,
		},
	);
	if (!res.ok) return null;
	return {
		probYes: clampProb(res.pStar),
		sigmaEff: sigmaEff * volScale,
		driftAnn,
	};
}

// ---------------------------------------------------------------------------
// 5-term markout (T1..T5), passive maker & diagnostic taker fill simulators
// ---------------------------------------------------------------------------

export function computeFiveTermMarkout(inp: {
	readonly side: 1 | -1;
	readonly midAtDecision: number;
	readonly fillPrice: number;
	readonly midAt60s: number;
	readonly settlementOutcome: 0 | 1 | null;
	readonly feePerShare: number;
	readonly incentivesPerShare?: number;
}): FiveTermMarkout {
	const s = inp.side;
	const t1HalfSpread = s * (inp.midAtDecision - inp.fillPrice);
	const t2Incentives = inp.incentivesPerShare ?? 0;
	const t3InstantToxicity = -s * (inp.midAtDecision - inp.midAt60s);
	const t4MacroDrift =
		inp.settlementOutcome !== null
			? -s * (inp.midAt60s - inp.settlementOutcome)
			: null;
	const t5FeesSlip = -inp.feePerShare;
	const m60 = t1HalfSpread + t3InstantToxicity;
	const netPerShare =
		t4MacroDrift !== null
			? t1HalfSpread +
				t2Incentives +
				t3InstantToxicity +
				t4MacroDrift +
				t5FeesSlip
			: null;
	const identityError =
		netPerShare !== null && inp.settlementOutcome !== null
			? Math.abs(
					netPerShare -
						(s * (inp.settlementOutcome - inp.fillPrice) -
							inp.feePerShare -
							0 +
							t2Incentives),
				)
			: null;
	return {
		side: s,
		t1HalfSpread,
		t2Incentives,
		t3InstantToxicity,
		t4MacroDrift,
		t5FeesSlip,
		m60,
		netPerShare,
		identityError,
	};
}

function findMidAt60s(
	prints: readonly TradePrint[],
	fillTsMs: number,
	fallbackMid: number,
): { readonly midAt60s: number; readonly hasRealM60: boolean } {
	const target = fillTsMs + 60_000;
	let latestBefore: TradePrint | null = null;
	let firstAfter: TradePrint | null = null;
	for (const p of prints) {
		if (p.tsMs <= fillTsMs) continue;
		if (p.tsMs <= target) {
			latestBefore = p;
		} else if (p.tsMs <= fillTsMs + 300_000) {
			firstAfter = p;
			break;
		} else {
			break;
		}
	}
	if (latestBefore) return { midAt60s: latestBefore.price, hasRealM60: true };
	if (firstAfter) return { midAt60s: firstAfter.price, hasRealM60: true };
	return { midAt60s: fallbackMid, hasRealM60: false };
}

/**
 * Primary $0-fee passive post-only maker BUY simulator (`maker_only`).
 * Strict pessimistic fill rule (`quant-proof-checklist` #6): requires a post-latency
 * trade print strictly `< pLimit` (when `strictThrough=true`). Continues scanning
 * post-touch so resting bids faithfully absorb adverse fills when barriers cross.
 */
export function simulatePassiveMakerFill(inp: {
	readonly eventId: string;
	readonly marketId: string;
	readonly eventEndMs: number;
	readonly symbol: string;
	readonly outcomeSide: "YES" | "NO";
	readonly asOfMs: number;
	readonly midAtDecision: number;
	readonly modelProb: number;
	readonly settlementOutcome: 0 | 1;
	readonly prints: readonly TradePrint[];
	readonly makerOffset: number;
	readonly minEdge: number;
	readonly maxPrice?: number;
	readonly minPrice?: number;
	readonly latencyMs?: number;
	readonly notionalUsd?: number;
	readonly strictThrough?: boolean;
	readonly maxWaitMs?: number;
}): { readonly quoted: boolean; readonly trade: SimulatedTrade | null } {
	const maxPrice = inp.maxPrice ?? 0.995;
	const minPrice = inp.minPrice ?? 0.01;
	const latencyMs = inp.latencyMs ?? 60_000;
	const notionalUsd = inp.notionalUsd ?? DEFAULT_NOTIONAL_USD;
	const strictThrough = inp.strictThrough ?? true;
	const tick = tickSizeForPrice(inp.midAtDecision);
	const pLimit = Math.min(
		maxPrice,
		floorToTick(inp.midAtDecision - inp.makerOffset, tick),
	);
	if (pLimit < minPrice || pLimit >= inp.midAtDecision || pLimit > maxPrice) {
		return { quoted: false, trade: null };
	}
	if (inp.modelProb - pLimit < inp.minEdge) {
		return { quoted: false, trade: null };
	}
	const minFillTs = inp.asOfMs + latencyMs;
	const maxFillTs =
		inp.maxWaitMs !== undefined ? inp.asOfMs + inp.maxWaitMs : inp.eventEndMs;
	let fillPrint: TradePrint | null = null;
	for (const p of inp.prints) {
		if (p.tsMs < minFillTs) continue;
		if (p.tsMs > maxFillTs) break;
		const hit = strictThrough ? p.price < pLimit : p.price <= pLimit;
		if (hit) {
			fillPrint = p;
			break;
		}
	}
	if (!fillPrint) return { quoted: true, trade: null };
	const { midAt60s, hasRealM60 } = findMidAt60s(
		inp.prints,
		fillPrint.tsMs,
		inp.midAtDecision,
	);
	const markout = computeFiveTermMarkout({
		side: 1,
		midAtDecision: inp.midAtDecision,
		fillPrice: pLimit,
		midAt60s,
		settlementOutcome: inp.settlementOutcome,
		feePerShare: 0,
	});
	const shares = notionalUsd / pLimit;
	const netPnlUsd = shares * (markout.netPerShare ?? 0);
	return {
		quoted: true,
		trade: {
			eventId: inp.eventId,
			marketId: inp.marketId,
			eventEndMs: inp.eventEndMs,
			symbol: inp.symbol,
			outcomeSide: inp.outcomeSide,
			executionMode: "maker_only",
			signalTsMs: inp.asOfMs,
			fillTsMs: fillPrint.tsMs,
			midAtDecision: inp.midAtDecision,
			fillPrice: pLimit,
			midAt60s,
			hasRealM60,
			settlementOutcome: inp.settlementOutcome,
			modelProb: inp.modelProb,
			feePerShare: 0,
			notionalUsd,
			shares,
			feeUsd: 0,
			netPnlUsd,
			markout,
		},
	};
}

/**
 * Diagnostic taker BUY simulator (TAKER — PAYS FEE, BLOCKED ON PROD).
 * Charges exact 5dp Polymarket live fd={r:0.01, e:1} taker fee, +60s delay,
 * and half-spread ask penalty.
 */
export function simulateDiagnosticTakerFill(inp: {
	readonly eventId: string;
	readonly marketId: string;
	readonly eventEndMs: number;
	readonly symbol: string;
	readonly outcomeSide: "YES" | "NO";
	readonly asOfMs: number;
	readonly midAtDecision: number;
	readonly modelProb: number;
	readonly settlementOutcome: 0 | 1;
	readonly prints: readonly TradePrint[];
	readonly halfSpreadPenalty: number;
	readonly minEdge: number;
	readonly fd?: VenueFeeDescriptor;
	readonly maxPrice?: number;
	readonly minPrice?: number;
	readonly latencyMs?: number;
	readonly maxDelayWindowMs?: number;
	readonly notionalUsd?: number;
	readonly touchTsMs?: number | null;
}): { readonly quoted: boolean; readonly trade: SimulatedTrade | null } {
	const fd = inp.fd ?? LIVE_CRYPTO_FD;
	const maxPrice = inp.maxPrice ?? 0.995;
	const minPrice = inp.minPrice ?? 0.01;
	const latencyMs = inp.latencyMs ?? 60_000;
	const maxDelayWindowMs = inp.maxDelayWindowMs ?? 30 * 60_000;
	const notionalUsd = inp.notionalUsd ?? DEFAULT_NOTIONAL_USD;

	const estAsk = Math.min(0.999, inp.midAtDecision + inp.halfSpreadPenalty);
	if (estAsk < minPrice || estAsk > maxPrice) {
		return { quoted: false, trade: null };
	}
	const estFee = calcPerShareFee(estAsk, "taker", fd);
	if (inp.modelProb - estAsk - estFee < inp.minEdge) {
		return { quoted: false, trade: null };
	}

	const minExecTs = inp.asOfMs + latencyMs;
	const maxExecTs = Math.min(inp.eventEndMs, minExecTs + maxDelayWindowMs);
	if (
		inp.touchTsMs !== undefined &&
		inp.touchTsMs !== null &&
		inp.asOfMs >= inp.touchTsMs - 120_000
	) {
		return { quoted: false, trade: null };
	}
	let execPrint: TradePrint | null = null;
	for (const p of inp.prints) {
		if (p.tsMs < minExecTs) continue;
		if (p.tsMs > maxExecTs) break;
		execPrint = p;
		break;
	}
	if (!execPrint) return { quoted: true, trade: null };
	const pFill = Math.min(0.999, execPrint.price + inp.halfSpreadPenalty);
	if (pFill < minPrice || pFill > maxPrice)
		return { quoted: true, trade: null };
	const feePerShare = calcPerShareFee(pFill, "taker", fd);
	if (inp.modelProb - pFill - feePerShare < 0)
		return { quoted: true, trade: null };

	const { midAt60s, hasRealM60 } = findMidAt60s(
		inp.prints,
		execPrint.tsMs,
		execPrint.price,
	);
	const markout = computeFiveTermMarkout({
		side: 1,
		midAtDecision: inp.midAtDecision,
		fillPrice: pFill,
		midAt60s,
		settlementOutcome: inp.settlementOutcome,
		feePerShare,
	});
	const shares = notionalUsd / pFill;
	const feeUsd = Math.round(shares * feePerShare * 1e5) / 1e5;
	const netPnlUsd = shares * (markout.netPerShare ?? 0);
	return {
		quoted: true,
		trade: {
			eventId: inp.eventId,
			marketId: inp.marketId,
			eventEndMs: inp.eventEndMs,
			symbol: inp.symbol,
			outcomeSide: inp.outcomeSide,
			executionMode: "taker_diagnostic",
			signalTsMs: inp.asOfMs,
			fillTsMs: execPrint.tsMs,
			midAtDecision: inp.midAtDecision,
			fillPrice: pFill,
			midAt60s,
			hasRealM60,
			settlementOutcome: inp.settlementOutcome,
			modelProb: inp.modelProb,
			feePerShare,
			notionalUsd,
			shares,
			feeUsd,
			netPnlUsd,
			markout,
		},
	};
}

// ---------------------------------------------------------------------------
// Event-clustered stats, exTop3, N_95%, paired delta & scoped verdict
// ---------------------------------------------------------------------------

export function computeEventClusteredTradeStats(
	trades: readonly SimulatedTrade[],
	opts: {
		readonly executionMode: "maker_only" | "taker_diagnostic";
		readonly nQuoted: number;
		readonly trialCount: number;
		readonly zFloor?: number;
		readonly rMin?: number;
		readonly eventCapUsd?: number;
	},
): EventClusteredTradeStats {
	const flag =
		opts.executionMode === "maker_only"
			? MAKER_PRIMARY_LABEL
			: TAKER_DIAGNOSTIC_FLAG;
	const tBonf = bonferroniTThreshold(opts.trialCount, opts.zFloor ?? 2);
	const capUsd = opts.eventCapUsd ?? DEFAULT_NOTIONAL_USD;

	if (trades.length === 0) {
		return {
			executionMode: opts.executionMode,
			flag,
			nQuoted: opts.nQuoted,
			nFilled: 0,
			fillRatePct: 0,
			nEvents: 0,
			netPnlUsd: 0,
			rawNetPnlUsd: 0,
			roiPct: 0,
			winRatePct: null,
			avgFillPrice: null,
			avgModelProb: null,
			tStat: null,
			trialCount: opts.trialCount,
			tBonf: r4(tBonf),
			passesTBonf: false,
			exTop3: null,
			h1NetPnlUsd: 0,
			h2NetPnlUsd: 0,
			maxDrawdownUsd: 0,
			n95: null,
			nStarZ2: null,
			nStarZ3: null,
			avgMarkout: {
				t1: null,
				t2: null,
				t3: null,
				t4: null,
				t5: null,
				m60: null,
				net: null,
				maxIdentityErr: 0,
				hasRealM60Pct: null,
			},
		};
	}

	const byEvent = new Map<
		string,
		{ eventEndMs: number; sumPnl: number; sumNotional: number }
	>();
	let rawNetPnl = 0;
	let wins = 0;
	let sumFill = 0;
	let sumMp = 0;
	let sumT1 = 0;
	let sumT2 = 0;
	let sumT3 = 0;
	let sumT4 = 0;
	let sumT5 = 0;
	let sumM60 = 0;
	let sumNetSh = 0;
	let maxIdErr = 0;
	let realM60 = 0;

	for (const tr of trades) {
		rawNetPnl += tr.netPnlUsd;
		if (tr.settlementOutcome === 1) wins += 1;
		sumFill += tr.fillPrice;
		sumMp += tr.modelProb;
		sumT1 += tr.markout.t1HalfSpread;
		sumT2 += tr.markout.t2Incentives;
		sumT3 += tr.markout.t3InstantToxicity;
		sumT4 += tr.markout.t4MacroDrift ?? 0;
		sumT5 += tr.markout.t5FeesSlip;
		sumM60 += tr.markout.m60;
		sumNetSh += tr.markout.netPerShare ?? 0;
		if (
			tr.markout.identityError !== null &&
			tr.markout.identityError > maxIdErr
		) {
			maxIdErr = tr.markout.identityError;
		}
		if (tr.hasRealM60) realM60 += 1;

		const prev = byEvent.get(tr.eventId) ?? {
			eventEndMs: tr.eventEndMs,
			sumPnl: 0,
			sumNotional: 0,
		};
		prev.eventEndMs = Math.max(prev.eventEndMs, tr.eventEndMs);
		prev.sumPnl += tr.netPnlUsd;
		prev.sumNotional += tr.notionalUsd;
		byEvent.set(tr.eventId, prev);
	}

	const events = [...byEvent.entries()]
		.map(([eventId, e]) => {
			const ret = e.sumNotional > 0 ? e.sumPnl / e.sumNotional : 0;
			return { eventId, eventEndMs: e.eventEndMs, ret, pnl: capUsd * ret };
		})
		.sort(
			(a, b) => a.eventEndMs - b.eventEndMs || (a.eventId < b.eventId ? -1 : 1),
		);

	const evPnls = events.map((e) => e.pnl);
	const evRets = events.map((e) => e.ret);
	const netPnlUsd = evPnls.reduce((s, x) => s + x, 0);
	const roiPct =
		events.length > 0 ? (netPnlUsd / (events.length * capUsd)) * 100 : 0;
	const tStat = calcTStat(evPnls);

	const mid = Math.floor(events.length / 2);
	const h1NetPnlUsd = evPnls.slice(0, mid).reduce((s, x) => s + x, 0);
	const h2NetPnlUsd = evPnls.slice(mid).reduce((s, x) => s + x, 0);

	let equity = 0;
	let peak = 0;
	let maxDd = 0;
	for (const p of evPnls) {
		equity += p;
		if (equity > peak) peak = equity;
		if (peak - equity > maxDd) maxDd = peak - equity;
	}

	let exTop3: ExTop3Stats | null = null;
	if (events.length > 3) {
		const sortedDesc = [...evPnls].sort((a, b) => b - a);
		const trimmed = sortedDesc.slice(3);
		const trimNet = trimmed.reduce((s, x) => s + x, 0);
		exTop3 = {
			nEvents: trimmed.length,
			netPnlUsd: r2(trimNet),
			roiPct: r2((trimNet / (trimmed.length * capUsd)) * 100),
			tStat:
				calcTStat(trimmed) !== null ? r2(calcTStat(trimmed) as number) : null,
		};
	}

	const meanRet = evRets.reduce((s, x) => s + x, 0) / evRets.length;
	const sdRet =
		evRets.length >= 2
			? Math.sqrt(
					evRets.reduce((s, x) => s + (x - meanRet) * (x - meanRet), 0) /
						(evRets.length - 1),
				)
			: 0;
	const n95 =
		meanRet > 0 && sdRet > 0
			? Math.ceil(((1.645 * sdRet) / meanRet) ** 2)
			: null;
	const rMin = opts.rMin ?? 0.005;
	const nStarZ2 =
		sdRet > 0 && rMin > 0
			? Math.ceil((((2 + 0.84) * sdRet) / rMin) ** 2)
			: null;
	const nStarZ3 =
		sdRet > 0 && rMin > 0
			? Math.ceil((((3 + 0.84) * sdRet) / rMin) ** 2)
			: null;

	const nTr = trades.length;
	return {
		executionMode: opts.executionMode,
		flag,
		nQuoted: opts.nQuoted,
		nFilled: nTr,
		fillRatePct: opts.nQuoted > 0 ? r2((nTr / opts.nQuoted) * 100) : 0,
		nEvents: events.length,
		netPnlUsd: r2(netPnlUsd),
		rawNetPnlUsd: r2(rawNetPnl),
		roiPct: r2(roiPct),
		winRatePct: r2((wins / nTr) * 100),
		avgFillPrice: r4(sumFill / nTr),
		avgModelProb: r4(sumMp / nTr),
		tStat: tStat !== null ? r2(tStat) : null,
		trialCount: opts.trialCount,
		tBonf: r4(tBonf),
		passesTBonf:
			events.length >= 30 && netPnlUsd > 0 && tStat !== null && tStat >= tBonf,
		exTop3,
		h1NetPnlUsd: r2(h1NetPnlUsd),
		h2NetPnlUsd: r2(h2NetPnlUsd),
		maxDrawdownUsd: r2(maxDd),
		n95,
		nStarZ2,
		nStarZ3,
		avgMarkout: {
			t1: r4(sumT1 / nTr),
			t2: r4(sumT2 / nTr),
			t3: r4(sumT3 / nTr),
			t4: r4(sumT4 / nTr),
			t5: r4(sumT5 / nTr),
			m60: r4(sumM60 / nTr),
			net: r4(sumNetSh / nTr),
			maxIdentityErr: Number(maxIdErr.toExponential(2)),
			hasRealM60Pct: r1((realM60 / nTr) * 100),
		},
	};
}

export function computePairedEventDelta(
	upgraded: readonly SimulatedTrade[],
	baseline: readonly SimulatedTrade[],
	eventCapUsd = DEFAULT_NOTIONAL_USD,
): PairedEventDelta {
	const mapByEv = (arr: readonly SimulatedTrade[]) => {
		const m = new Map<string, { pnl: number; not: number }>();
		for (const tr of arr) {
			const prev = m.get(tr.eventId) ?? { pnl: 0, not: 0 };
			prev.pnl += tr.netPnlUsd;
			prev.not += tr.notionalUsd;
			m.set(tr.eventId, prev);
		}
		const out = new Map<string, number>();
		for (const [k, v] of m.entries()) {
			out.set(k, v.not > 0 ? eventCapUsd * (v.pnl / v.not) : 0);
		}
		return out;
	};
	const uMap = mapByEv(upgraded);
	const bMap = mapByEv(baseline);
	const union = [...new Set([...uMap.keys(), ...bMap.keys()])];
	if (union.length === 0) {
		return {
			nEventsUnion: 0,
			deltaNetPnlUsd: 0,
			deltaMeanPerEvent: 0,
			pairedTStat: null,
		};
	}
	const diffs = union.map((id) => (uMap.get(id) ?? 0) - (bMap.get(id) ?? 0));
	const total = diffs.reduce((s, x) => s + x, 0);
	const t = calcTStat(diffs);
	return {
		nEventsUnion: union.length,
		deltaNetPnlUsd: r2(total),
		deltaMeanPerEvent: r4(total / union.length),
		pairedTStat: t !== null ? r2(t) : null,
	};
}

export function classifyGo1000VrpVerdict(inp: {
	readonly makerStats: EventClusteredTradeStats | null;
	readonly liveMarketsScanned?: number;
	readonly liveMakerTriggers?: number;
	readonly testedScope: string;
	readonly notTested: string;
	readonly reopenCondition: string;
}): ScopedVerdict {
	const maker = inp.makerStats;
	if (!maker) {
		const nMkt = inp.liveMarketsScanned ?? 0;
		const nTrg = inp.liveMakerTriggers ?? 0;
		return {
			verdict: nMkt >= 30 && nTrg >= 5 ? "PAPER_SHADOW_CANDIDATE" : "UNPROVEN",
			capitalGate: "BLOCK RELEASE",
			primaryExecution: MAKER_PRIMARY_LABEL,
			takerFlag: TAKER_DIAGNOSTIC_FLAG,
			testedScope: inp.testedScope,
			notTested: inp.notTested,
			reopenCondition: inp.reopenCondition,
			reasons: [
				`Live L2 snapshot: markets=${nMkt}, makerVrpTriggers=${nTrg}. Live capital stays BLOCK RELEASE pending settled paper OOS.`,
			],
		};
	}
	if (maker.nEvents < 20) {
		return {
			verdict: "UNPROVEN",
			capitalGate: "BLOCK RELEASE",
			primaryExecution: MAKER_PRIMARY_LABEL,
			takerFlag: TAKER_DIAGNOSTIC_FLAG,
			testedScope: inp.testedScope,
			notTested: inp.notTested,
			reopenCondition: inp.reopenCondition,
			reasons: [
				`Insufficient settled events (nEvents=${maker.nEvents} < 20) for primary maker_only verdict.`,
			],
		};
	}
	const exTop3Ok = (maker.exTop3?.netPnlUsd ?? 0) > 0;
	const bothHalvesOk = maker.h1NetPnlUsd > 0 && maker.h2NetPnlUsd > 0;
	if (maker.passesTBonf && exTop3Ok && bothHalvesOk) {
		return {
			verdict: "PAPER_SHADOW_CANDIDATE",
			capitalGate: "BLOCK RELEASE",
			primaryExecution: MAKER_PRIMARY_LABEL,
			takerFlag: TAKER_DIAGNOSTIC_FLAG,
			testedScope: inp.testedScope,
			notTested: inp.notTested,
			reopenCondition: inp.reopenCondition,
			reasons: [
				`Primary maker_only cleared tBonf=${maker.tBonf} (t=${maker.tStat}, nEv=${maker.nEvents}, net=$${maker.netPnlUsd}, exTop3=$${maker.exTop3?.netPnlUsd ?? 0}, H1/H2=$${maker.h1NetPnlUsd}/$${maker.h2NetPnlUsd}). Promote to paper shadow only; live capital stays BLOCK RELEASE.`,
			],
		};
	}
	return {
		verdict: "BASELINE_REJECTED",
		capitalGate: "BLOCK RELEASE",
		primaryExecution: MAKER_PRIMARY_LABEL,
		takerFlag: TAKER_DIAGNOSTIC_FLAG,
		testedScope: inp.testedScope,
		notTested: inp.notTested,
		reopenCondition: inp.reopenCondition,
		reasons: [
			`Primary maker_only did not clear Bonferroni/robustness gate (nEv=${maker.nEvents}, net=$${maker.netPnlUsd}, t=${maker.tStat ?? "n/a"} vs tBonf=${maker.tBonf}, exTop3=$${maker.exTop3?.netPnlUsd ?? "n/a"}, H1/H2=$${maker.h1NetPnlUsd}/$${maker.h2NetPnlUsd}). Scoped strictly to tested variant; never kills go1000 category.`,
		],
	};
}

// ---------------------------------------------------------------------------
// Deterministic offline fixture mode (<1s, zero network)
// ---------------------------------------------------------------------------

export function runFixtureMode(): Record<string, unknown> {
	const baseEndMs = Date.UTC(2026, 11, 1, 17, 0, 0);
	const makerTrades: SimulatedTrade[] = [];
	const takerTrades: SimulatedTrade[] = [];
	const calObs: CalibrationObservation[] = [];

	for (let i = 0; i < 40; i += 1) {
		const eventId = `fx-ev-${String(i).padStart(2, "0")}`;
		const eventEndMs = baseEndMs + i * DAY_MS;
		const asOfMs = eventEndMs - 12 * HOUR_MS;
		const won: 0 | 1 = i % 15 === 0 ? 0 : 1;
		const mid = 0.965;
		const mp = 0.99;
		calObs.push({
			eventId,
			marketId: `fx-m-${i}`,
			eventEndMs,
			modelProb: mp,
			marketProb: mid,
			outcome: won,
			feeDescriptor: LIVE_CRYPTO_FD,
		});
		const prints: TradePrint[] = [
			{ tsMs: asOfMs + 90_000, price: 0.958, size: 120 },
			{ tsMs: asOfMs + 140_000, price: won === 1 ? 0.975 : 0.91, size: 100 },
		];
		const mRes = simulatePassiveMakerFill({
			eventId,
			marketId: `fx-m-${i}`,
			eventEndMs,
			symbol: "BTCUSDT",
			outcomeSide: "YES",
			asOfMs,
			midAtDecision: mid,
			modelProb: mp,
			settlementOutcome: won,
			prints,
			makerOffset: 0.005,
			minEdge: 0.005,
			strictThrough: true,
		});
		if (mRes.trade) makerTrades.push(mRes.trade);
		const tRes = simulateDiagnosticTakerFill({
			eventId,
			marketId: `fx-m-${i}`,
			eventEndMs,
			symbol: "BTCUSDT",
			outcomeSide: "YES",
			asOfMs,
			midAtDecision: mid,
			modelProb: mp,
			settlementOutcome: won,
			prints,
			halfSpreadPenalty: 0.005,
			minEdge: 0.005,
		});
		if (tRes.trade) takerTrades.push(tRes.trade);
	}

	const splits = assignChronologicalEventSplits(calObs);
	const makerStats = computeEventClusteredTradeStats(makerTrades, {
		executionMode: "maker_only",
		nQuoted: 40,
		trialCount: 6,
	});
	const takerStats = computeEventClusteredTradeStats(takerTrades, {
		executionMode: "taker_diagnostic",
		nQuoted: 40,
		trialCount: 6,
	});
	const carrySpot = 100_000;
	const fwd = computeCarryAnchoredForward(carrySpot, 0.08, 0.02) ?? carrySpot;
	return {
		mode: "fixture",
		primaryExecution: MAKER_PRIMARY_LABEL,
		takerFlag: TAKER_DIAGNOSTIC_FLAG,
		e0: E0_COUNTERPARTY_ECOLOGY,
		overlapCount: splits.overlapCount,
		sampleCarryForward: r2(fwd),
		makerPrimary: makerStats,
		takerDiagnostic: takerStats,
		verdict: classifyGo1000VrpVerdict({
			makerStats,
			testedScope: "Deterministic offline fixture (40 synthetic events)",
			notTested: "Live L2 books, real R2 tapes, Deribit SVI, Binance klines",
			reopenCondition:
				"Run --mode live-l2 and --mode historical-oos on EU poly-sandbox",
		}),
	};
}

// ---------------------------------------------------------------------------
// Resilient read-only HTTP client (EU poly-sandbox safe)
// ---------------------------------------------------------------------------

const hostState = new Map<string, { nextMs: number; inFlight: number }>();
const httpStats = { ok: 0, err: 0, retries: 0, notFound: 0 };
let softDeadlineMs = Date.now() + 520_000;
const timeLeft = (): number => softDeadlineMs - Date.now();

async function fetchJsonWithStatus(
	url: string,
	onErr: () => void,
	opts: {
		readonly maxRetries?: number;
		readonly minGapMs?: number;
		readonly maxConc?: number;
		readonly timeoutMs?: number;
	} = {},
): Promise<{ readonly status: number; readonly body: unknown }> {
	if (timeLeft() < 12_000) return { status: 0, body: null };
	const maxRetries = opts.maxRetries ?? 2;
	const minGapMs = opts.minGapMs ?? 90;
	const maxConc = opts.maxConc ?? 4;
	const timeoutMs = opts.timeoutMs ?? 18_000;
	const host = new URL(url).host;
	let st = hostState.get(host);
	if (!st) {
		st = { nextMs: 0, inFlight: 0 };
		hostState.set(host, st);
	}
	while (st.inFlight >= maxConc) await sleep(20);
	st.inFlight += 1;
	try {
		for (let att = 0; att <= maxRetries; att += 1) {
			const now = Date.now();
			const wait = Math.max(0, st.nextMs - now);
			st.nextMs = Math.max(now, st.nextMs) + minGapMs;
			if (wait > 0) await sleep(wait);
			try {
				const res = await fetch(url, {
					headers: { "user-agent": "poly-go1000-vrp-l2-shadow/1.0" },
					signal: AbortSignal.timeout(timeoutMs),
				});
				if (res.ok) {
					httpStats.ok += 1;
					return { status: res.status, body: await res.json() };
				}
				if (res.status === 404) {
					httpStats.notFound += 1;
					return { status: 404, body: null };
				}
				if (res.status === 451 || res.status === 403) {
					return { status: res.status, body: null };
				}
				if ((res.status === 429 || res.status >= 500) && att < maxRetries) {
					httpStats.retries += 1;
					await sleep(450 * 2 ** att + Math.floor(Math.random() * 150));
					continue;
				}
				httpStats.err += 1;
				onErr();
				return { status: res.status, body: null };
			} catch {
				if (att < maxRetries) {
					httpStats.retries += 1;
					await sleep(400 * 2 ** att);
					continue;
				}
				httpStats.err += 1;
				onErr();
				return { status: 0, body: null };
			}
		}
		return { status: 0, body: null };
	} finally {
		st.inFlight -= 1;
	}
}

async function fetchJson<T>(
	url: string,
	onErr: () => void,
	opts: {
		readonly maxRetries?: number;
		readonly minGapMs?: number;
		readonly maxConc?: number;
		readonly timeoutMs?: number;
	} = {},
): Promise<T | null> {
	const r = await fetchJsonWithStatus(url, onErr, opts);
	return r.body as T | null;
}

async function mapPool<T, R>(
	items: readonly T[],
	conc: number,
	fn: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
	const out = new Array<R>(items.length);
	let i = 0;
	await Promise.all(
		Array.from(
			{ length: Math.min(conc, Math.max(1, items.length)) },
			async () => {
				while (true) {
					const idx = i++;
					if (idx >= items.length || timeLeft() < 15_000) break;
					out[idx] = await fn(items[idx] as T, idx);
				}
			},
		),
	);
	return out;
}

function parseStrList(raw: unknown): string[] {
	if (Array.isArray(raw)) return raw.map(String);
	if (typeof raw === "string") {
		try {
			const parsed: unknown = JSON.parse(raw);
			return Array.isArray(parsed) ? parsed.map(String) : [];
		} catch {
			return [];
		}
	}
	return [];
}

function normTsMs(v: unknown): number {
	const n = Number(v);
	if (Number.isFinite(n) && n > 0) {
		return n > 1e12 ? Math.floor(n) : Math.floor(n * 1000);
	}
	if (typeof v === "string") {
		const ms = Date.parse(v);
		if (Number.isFinite(ms) && ms > 0) return ms;
	}
	return 0;
}

function parseFeeDescriptor(raw: unknown): VenueFeeDescriptor {
	if (raw && typeof raw === "object") {
		const rec = raw as Record<string, unknown>;
		if (
			typeof rec.rate === "number" &&
			Number.isFinite(rec.rate) &&
			rec.rate >= 0 &&
			typeof rec.exponent === "number" &&
			Number.isFinite(rec.exponent) &&
			rec.exponent >= 0
		) {
			return {
				rate: rec.rate,
				exponent: rec.exponent,
				takerOnly: rec.takerOnly !== false,
			};
		}
	}
	return LIVE_CRYPTO_FD;
}

function causalLastIdx<T>(
	arr: readonly T[],
	asOfMs: number,
	tsOf: (x: T) => number,
): number {
	let lo = 0;
	let hi = arr.length - 1;
	let ans = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (tsOf(arr[mid] as T) <= asOfMs) {
			ans = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return ans;
}

function findFirstBarAtOrAfter(arr: readonly Kline[], startMs: number): number {
	let lo = 0;
	let hi = arr.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if ((arr[mid] as Kline).closeMs < startMs) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

// ---------------------------------------------------------------------------
// External market-data loaders (Binance spot/5m/1m/fapi, Deribit SVI/futures/funding, Polymarket trades)
// ---------------------------------------------------------------------------

interface BinanceFundingRow {
	readonly tsMs: number;
	readonly rateAnn: number;
}
interface BinancePremiumBar {
	readonly closeMs: number;
	readonly close: number;
}
interface DeribitFundingRow {
	readonly tsMs: number;
	readonly indexPrice: number;
	readonly interest8h: number;
}
interface DeribitHourlyBar {
	readonly closeMs: number;
	readonly close: number;
}
interface DeribitQuarterlySeries {
	readonly instrumentName: string;
	readonly expiryMs: number;
	readonly bars: readonly DeribitHourlyBar[];
}
interface PitSviExpiry extends CryptoFittedSviExpirySlice {
	readonly forwardCarry: number;
	readonly sviForward: SviSliceParams | null;
}

async function fetchBinanceKlinesRange(
	symbol: string,
	interval: "1m" | "5m" | "1h",
	startMs: number,
	endMs: number,
	onErr: () => void,
	maxWindows = 120,
): Promise<Kline[]> {
	const unitMs =
		interval === "1m" ? 60_000 : interval === "5m" ? 300_000 : HOUR_MS;
	const stepMs = 1000 * unitMs;
	const s0 = Math.floor(startMs);
	const e0 = Math.floor(endMs);
	const windows: Array<{ s: number; e: number }> = [];
	for (let cur = s0; cur < e0 && windows.length < maxWindows; cur += stepMs) {
		windows.push({ s: cur, e: Math.min(e0, cur + stepMs - 1) });
	}
	const byClose = new Map<number, Kline>();
	await mapPool(windows, 5, async (w) => {
		const url =
			`${BINANCE_API}/api/v3/klines?symbol=${symbol}&interval=${interval}` +
			`&startTime=${w.s}&endTime=${w.e}&limit=1000`;
		const raw = await fetchJson<unknown[]>(url, onErr, {
			minGapMs: 80,
			maxConc: 5,
		});
		if (!Array.isArray(raw)) return;
		for (const k of raw) {
			if (!Array.isArray(k) || k.length < 7) continue;
			const closeMs = num(k[6]);
			const close = num(k[4]);
			if (closeMs <= 0 || closeMs > e0 || close <= 0) continue;
			byClose.set(closeMs, {
				openMs: num(k[0]) || closeMs - unitMs,
				open: num(k[1]) || close,
				high: num(k[2]) || close,
				low: num(k[3]) || close,
				close,
				closeMs,
			});
		}
	});
	return [...byClose.values()].sort((a, b) => a.closeMs - b.closeMs);
}

async function fetchBinanceFundingRange(
	symbol: string,
	startMs: number,
	endMs: number,
	onErr: () => void,
): Promise<{ readonly rows: BinanceFundingRow[]; readonly status: string }> {
	let cur = Math.floor(startMs);
	const end = Math.floor(endMs);
	const byTs = new Map<number, number>();
	let sawErr = false;
	for (let page = 0; page < 8 && cur < end; page += 1) {
		const url =
			`${BINANCE_FAPI}/fapi/v1/fundingRate?symbol=${symbol}` +
			`&startTime=${cur}&endTime=${end}&limit=1000`;
		const res = await fetchJsonWithStatus(url, () => {
			sawErr = true;
			onErr();
		});
		if (res.status === 451 || res.status === 403) {
			return { rows: [], status: "geo_blocked" };
		}
		const arr = Array.isArray(res.body) ? res.body : [];
		if (arr.length === 0) break;
		let maxTs = cur;
		for (const item of arr) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			const tsMs = Number(rec.fundingTime);
			const rate = Number(rec.fundingRate);
			if (
				!Number.isFinite(tsMs) ||
				!Number.isFinite(rate) ||
				tsMs > end ||
				tsMs < Math.floor(startMs)
			) {
				continue;
			}
			byTs.set(tsMs, rate);
			if (tsMs > maxTs) maxTs = tsMs;
		}
		if (arr.length < 1000 || maxTs <= cur) break;
		cur = maxTs + 1;
	}
	const sorted = [...byTs.entries()].sort((a, b) => a[0] - b[0]);
	const rows: BinanceFundingRow[] = [];
	for (let i = 0; i < sorted.length; i += 1) {
		const [tsMs, rate] = sorted[i] as [number, number];
		const prevTs =
			i > 0 ? (sorted[i - 1]?.[0] ?? tsMs - 8 * HOUR_MS) : tsMs - 8 * HOUR_MS;
		const dtHours = Math.max(1, Math.min(24, (tsMs - prevTs) / HOUR_MS));
		rows.push({ tsMs, rateAnn: clampAbs(rate * (24 / dtHours) * 365, 2.0) });
	}
	return { rows, status: rows.length > 0 ? "ok" : sawErr ? "error" : "empty" };
}

async function fetchBinancePremiumRange(
	symbol: string,
	startMs: number,
	endMs: number,
	onErr: () => void,
): Promise<{ readonly bars: BinancePremiumBar[]; readonly status: string }> {
	const stepMs = 1500 * HOUR_MS;
	const start = Math.floor(startMs);
	const end = Math.floor(endMs);
	const byClose = new Map<number, BinancePremiumBar>();
	let sawErr = false;
	for (let cur = start; cur < end; cur += stepMs) {
		const winEnd = Math.min(end, cur + stepMs - 1);
		const url =
			`${BINANCE_FAPI}/fapi/v1/premiumIndexKlines?symbol=${symbol}` +
			`&interval=1h&startTime=${cur}&endTime=${winEnd}&limit=1500`;
		const res = await fetchJsonWithStatus(url, () => {
			sawErr = true;
			onErr();
		});
		if (res.status === 451 || res.status === 403) {
			return { bars: [], status: "geo_blocked" };
		}
		const rows = Array.isArray(res.body) ? res.body : [];
		for (const item of rows) {
			if (!Array.isArray(item)) continue;
			const close = Number(item[4]);
			const closeMs = Number(item[6]);
			if (
				!Number.isFinite(closeMs) ||
				!Number.isFinite(close) ||
				closeMs > end ||
				closeMs < start
			) {
				continue;
			}
			byClose.set(closeMs, { closeMs, close });
		}
	}
	const bars = [...byClose.values()].sort((a, b) => a.closeMs - b.closeMs);
	return { bars, status: bars.length > 0 ? "ok" : sawErr ? "error" : "empty" };
}

async function fetchDeribitFundingRange(
	currency: "BTC" | "ETH",
	startMs: number,
	endMs: number,
	onErr: () => void,
): Promise<DeribitFundingRow[]> {
	const chunkMs = 25 * DAY_MS;
	const byTs = new Map<number, DeribitFundingRow>();
	const chunks: Array<{ s: number; e: number }> = [];
	for (
		let cur = Math.floor(startMs);
		cur < Math.floor(endMs) && chunks.length < 24;
		cur += chunkMs
	) {
		chunks.push({ s: cur, e: Math.min(Math.floor(endMs), cur + chunkMs) });
	}
	await mapPool(chunks, 2, async (ch, idx) => {
		if (idx > 0) await sleep(60);
		const url =
			`${DERIBIT_API}/get_funding_rate_history?instrument_name=${currency}-PERPETUAL` +
			`&start_timestamp=${ch.s}&end_timestamp=${ch.e}`;
		const raw = (
			await fetchJson<{ result?: unknown[] }>(url, onErr, {
				minGapMs: 120,
				maxConc: 2,
			})
		)?.result;
		if (!Array.isArray(raw)) return;
		for (const item of raw) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			const tsMs = Number(rec.timestamp);
			const indexPrice = Number(rec.index_price);
			const interest8h = Number(rec.interest_8h);
			if (
				!Number.isFinite(tsMs) ||
				!Number.isFinite(indexPrice) ||
				indexPrice <= 0 ||
				!Number.isFinite(interest8h) ||
				tsMs > endMs
			) {
				continue;
			}
			byTs.set(tsMs, { tsMs, indexPrice, interest8h });
		}
	});
	return [...byTs.values()].sort((a, b) => a.tsMs - b.tsMs);
}

async function fetchDeribitTvHourlyRange(
	instrumentName: string,
	startMs: number,
	endMs: number,
	onErr: () => void,
): Promise<DeribitHourlyBar[]> {
	const chunkMs = 110 * DAY_MS;
	const byClose = new Map<number, DeribitHourlyBar>();
	const chunks: Array<{ s: number; e: number }> = [];
	for (
		let cur = Math.floor(startMs);
		cur < Math.floor(endMs) && chunks.length < 8;
		cur += chunkMs
	) {
		chunks.push({ s: cur, e: Math.min(Math.floor(endMs), cur + chunkMs) });
	}
	await mapPool(chunks, 2, async (ch, idx) => {
		if (idx > 0) await sleep(60);
		const url =
			`${DERIBIT_API}/get_tradingview_chart_data?instrument_name=${instrumentName}` +
			`&start_timestamp=${ch.s}&end_timestamp=${ch.e}&resolution=60`;
		const res = (
			await fetchJson<{
				result?: { status?: string; ticks?: unknown[]; close?: unknown[] };
			}>(url, onErr, { minGapMs: 120, maxConc: 2 })
		)?.result;
		if (!res || res.status === "no_data") return;
		const ticks = Array.isArray(res.ticks) ? res.ticks : [];
		const closes = Array.isArray(res.close) ? res.close : [];
		const n = Math.min(ticks.length, closes.length);
		for (let i = 0; i < n; i += 1) {
			const openMs = Number(ticks[i]);
			const close = Number(closes[i]);
			if (!Number.isFinite(openMs) || !Number.isFinite(close) || close <= 0)
				continue;
			// Deribit TradingView ticks mark OPEN time; closeMs = openMs + 1h prevents look-ahead.
			const closeMs = openMs + HOUR_MS;
			if (closeMs > endMs || closeMs < startMs) continue;
			byClose.set(closeMs, { closeMs, close });
		}
	});
	return [...byClose.values()].sort((a, b) => a.closeMs - b.closeMs);
}

function buildCarryFeaturesAt(inp: {
	readonly spot: number;
	readonly asOfMs: number;
	readonly expiryAtMs: number;
	readonly dbIndexMap: ReadonlyMap<number, number>;
	readonly dbQuarterlies: readonly DeribitQuarterlySeries[];
	readonly dbPerpBars: readonly DeribitHourlyBar[];
	readonly dbFunding: readonly DeribitFundingRow[];
	readonly bnFunding: readonly BinanceFundingRow[];
	readonly bnPremium: readonly BinancePremiumBar[];
	readonly spotObsMs: number;
}): CarryFeatures {
	let datedCarryAnn: number | null = null;
	for (const q of inp.dbQuarterlies) {
		if (q.expiryMs - inp.asOfMs < 7 * DAY_MS) continue;
		const idx = causalLastIdx(q.bars, inp.asOfMs, (b) => b.closeMs);
		if (idx < 0) continue;
		const bar = q.bars[idx] as DeribitHourlyBar;
		if (inp.asOfMs - bar.closeMs > 4 * HOUR_MS) continue;
		const idxPrice = inp.dbIndexMap.get(bar.closeMs);
		if (idxPrice === undefined || idxPrice <= 0) continue;
		const carry = computeAnnualizedForwardCarry(
			idxPrice,
			bar.close,
			(q.expiryMs - bar.closeMs) / MS_PER_YEAR,
			1.5,
		);
		if (carry !== null) {
			datedCarryAnn = carry;
			break;
		}
	}

	let deribitFundingAnn: number | null = null;
	const dfIdx = causalLastIdx(inp.dbFunding, inp.asOfMs, (f) => f.tsMs);
	if (dfIdx >= 0) {
		let sum8h = 0;
		let cnt8h = 0;
		for (let j = dfIdx; j >= 0; j -= 1) {
			const row = inp.dbFunding[j] as DeribitFundingRow;
			if (row.tsMs <= inp.asOfMs - 24 * HOUR_MS) break;
			sum8h += row.interest8h;
			cnt8h += 1;
		}
		if (cnt8h > 0) deribitFundingAnn = clampAbs((sum8h / cnt8h) * 3 * 365, 2.0);
		else if (
			inp.asOfMs - (inp.dbFunding[dfIdx] as DeribitFundingRow).tsMs <=
			6 * HOUR_MS
		) {
			deribitFundingAnn = clampAbs(
				(inp.dbFunding[dfIdx] as DeribitFundingRow).interest8h * 3 * 365,
				2.0,
			);
		}
	}

	let deribitPerpBasis: number | null = null;
	const dpIdx = causalLastIdx(inp.dbPerpBars, inp.asOfMs, (b) => b.closeMs);
	if (dpIdx >= 0) {
		const bar = inp.dbPerpBars[dpIdx] as DeribitHourlyBar;
		if (inp.asOfMs - bar.closeMs <= 4 * HOUR_MS) {
			const idxPrice = inp.dbIndexMap.get(bar.closeMs);
			if (idxPrice !== undefined && idxPrice > 0) {
				deribitPerpBasis = clampAbs(Math.log(bar.close / idxPrice), 0.05);
			}
		}
	}

	let binanceFundingAnn: number | null = null;
	const bfIdx = causalLastIdx(inp.bnFunding, inp.asOfMs, (f) => f.tsMs);
	if (bfIdx >= 0) {
		let sumAnn = 0;
		let cntAnn = 0;
		for (let j = bfIdx; j >= 0; j -= 1) {
			const row = inp.bnFunding[j] as BinanceFundingRow;
			if (row.tsMs <= inp.asOfMs - 24 * HOUR_MS) break;
			sumAnn += row.rateAnn;
			cntAnn += 1;
		}
		if (cntAnn > 0) binanceFundingAnn = clampAbs(sumAnn / cntAnn, 2.0);
		else if (
			inp.asOfMs - (inp.bnFunding[bfIdx] as BinanceFundingRow).tsMs <=
			16 * HOUR_MS
		) {
			binanceFundingAnn = clampAbs(
				(inp.bnFunding[bfIdx] as BinanceFundingRow).rateAnn,
				2.0,
			);
		}
	}

	let binancePerpBasis: number | null = null;
	const bpIdx = causalLastIdx(inp.bnPremium, inp.asOfMs, (b) => b.closeMs);
	if (bpIdx >= 0) {
		const bar = inp.bnPremium[bpIdx] as BinancePremiumBar;
		if (inp.asOfMs - bar.closeMs <= 4 * HOUR_MS) {
			binancePerpBasis = clampAbs(bar.close, 0.05);
		}
	}

	const fundingBlendAnn = meanOfNonNull([binanceFundingAnn, deribitFundingAnn]);
	const rnCarryAnn = meanOfNonNull([datedCarryAnn, fundingBlendAnn]) ?? 0;
	const perpBasis = meanOfNonNull([binancePerpBasis, deribitPerpBasis]) ?? 0;
	const tYr = Math.max(
		ONE_MIN_YEARS,
		(inp.expiryAtMs - inp.asOfMs) / MS_PER_YEAR,
	);
	const forwardRn =
		computeCarryAnchoredForward(inp.spot, rnCarryAnn, tYr) ?? inp.spot;

	let usdtUsdBasisBps: number | null = null;
	if (dfIdx >= 0) {
		const latestIdx = inp.dbFunding[dfIdx] as DeribitFundingRow;
		if (
			Math.abs(inp.spotObsMs - latestIdx.tsMs) <= HOUR_MS &&
			latestIdx.indexPrice > 0
		) {
			usdtUsdBasisBps = Math.log(inp.spot / latestIdx.indexPrice) * 10_000;
		}
	}
	return {
		datedCarryAnn,
		deribitFundingAnn,
		binanceFundingAnn,
		deribitPerpBasis,
		binancePerpBasis,
		fundingBlendAnn,
		rnCarryAnn,
		perpBasis,
		forwardRn,
		usdtUsdBasisBps,
	};
}

async function fetchDeribitPitSviSnapshot(
	currency: "BTC" | "ETH",
	asOfMs: number,
	targetEndMs: number,
	datedCarryAnn: number | null,
	onErr: () => void,
	upperWindowMs = 48 * HOUR_MS,
): Promise<PitSviExpiry[]> {
	const minTsMs = asOfMs - 6 * HOUR_MS;
	const byExpStrike = new Map<
		number,
		Map<
			number,
			{ tsMs: number; strike: number; k: number; w: number; indexPrice: number }
		>
	>();
	let curEndMs = Math.floor(asOfMs);
	for (let page = 0; page < 2; page += 1) {
		const url =
			`${DERIBIT_HISTORY_API}/get_last_trades_by_currency_and_time?currency=${currency}` +
			`&kind=option&start_timestamp=${Math.floor(minTsMs)}&end_timestamp=${curEndMs}` +
			`&count=1000&sorting=desc`;
		const res = (
			await fetchJson<{ result?: { has_more?: boolean; trades?: unknown[] } }>(
				url,
				onErr,
				{ minGapMs: 110, maxConc: 3 },
			)
		)?.result;
		const trades = Array.isArray(res?.trades) ? res.trades : [];
		if (trades.length === 0) break;
		let minSeenTs = Number.POSITIVE_INFINITY;
		for (const raw of trades) {
			if (!raw || typeof raw !== "object") continue;
			const row = raw as Record<string, unknown>;
			const tsMs = Number(row.timestamp);
			if (!Number.isFinite(tsMs) || tsMs > asOfMs || tsMs < minTsMs) continue;
			if (tsMs < minSeenTs) minSeenTs = tsMs;
			const parts = String(row.instrument_name ?? "").split("-");
			if (parts.length !== 4 || (parts[3] !== "C" && parts[3] !== "P"))
				continue;
			const expiryMs = parseDeribitExpiryMs(parts[1] ?? "");
			if (!expiryMs || expiryMs <= asOfMs + 30 * 60_000) continue;
			const strike = Number(parts[2]);
			const ivPct = Number(row.iv);
			const indexPrice = Number(row.index_price);
			if (
				!Number.isFinite(strike) ||
				strike <= 0 ||
				!Number.isFinite(ivPct) ||
				!Number.isFinite(indexPrice) ||
				indexPrice <= 0
			) {
				continue;
			}
			const iv = ivPct / 100;
			if (iv <= 0.05 || iv >= 3.5) continue;
			const k = Math.log(strike / indexPrice);
			if (Math.abs(k) > 0.6) continue;
			const tYr = (expiryMs - asOfMs) / MS_PER_YEAR;
			if (!Number.isFinite(tYr) || tYr <= 0) continue;
			const sMap = byExpStrike.get(expiryMs) ?? new Map();
			const prev = sMap.get(strike);
			if (!prev || tsMs > prev.tsMs) {
				sMap.set(strike, { tsMs, strike, k, w: iv * iv * tYr, indexPrice });
			}
			byExpStrike.set(expiryMs, sMap);
		}
		let hasLo = false;
		let hasHi = false;
		for (const [expMs, sMap] of byExpStrike.entries()) {
			if (sMap.size < 5) continue;
			if (expMs <= targetEndMs) hasLo = true;
			if (expMs >= targetEndMs && expMs <= targetEndMs + upperWindowMs)
				hasHi = true;
		}
		if (
			res?.has_more !== true ||
			!Number.isFinite(minSeenTs) ||
			minSeenTs <= minTsMs ||
			(hasLo && hasHi)
		) {
			break;
		}
		curEndMs = Math.floor(minSeenTs) - 1;
	}

	const fitted: PitSviExpiry[] = [];
	for (const [expiryMs, strikeMap] of byExpStrike.entries()) {
		if (strikeMap.size < 5) continue;
		const tYears = (expiryMs - asOfMs) / MS_PER_YEAR;
		const pts: SviFitPoint[] = [];
		const ptsFwd: SviFitPoint[] = [];
		let minObsMs = Number.POSITIVE_INFINITY;
		let forwardSum = 0;
		for (const e of strikeMap.values()) {
			pts.push({ k: e.k, w: e.w });
			if (datedCarryAnn !== null && Number.isFinite(datedCarryAnn)) {
				const fwdT = computeCarryAnchoredForward(
					e.indexPrice,
					datedCarryAnn,
					tYears,
				);
				if (fwdT !== null && fwdT > 0) {
					const kFwd = Math.log(e.strike / fwdT);
					if (Number.isFinite(kFwd) && Math.abs(kFwd) <= 0.6) {
						ptsFwd.push({ k: kFwd, w: e.w });
					}
				}
			}
			if (e.tsMs < minObsMs) minObsMs = e.tsMs;
			forwardSum += e.indexPrice;
		}
		const fit = fitRawSviSlice(pts, tYears);
		if (!fit || !Number.isFinite(minObsMs)) continue;
		const fitFwd = ptsFwd.length >= 5 ? fitRawSviSlice(ptsFwd, tYears) : null;
		fitted.push({
			expiryMs,
			tYears,
			forward: forwardSum / pts.length,
			forwardCarry: datedCarryAnn ?? 0,
			observedAtMs: minObsMs,
			svi: fit.params,
			sviForward: fitFwd ? fitFwd.params : null,
		});
	}
	return fitted.sort((a, b) => a.expiryMs - b.expiryMs);
}

function black76CoinPrice(
	strike: number,
	forward: number,
	iv: number,
	tYears: number,
	isCall: boolean,
): number {
	const vt = iv * Math.sqrt(tYears);
	// Abramowitz-Stegun normal CDF via digitalAboveProb (mean-0 forward check)
	const pAbove = (d: number) => {
		const t = 1 / (1 + 0.2316419 * Math.abs(d));
		const pdf = 0.3989422804014327 * Math.exp(-0.5 * d * d);
		const tail =
			pdf *
			t *
			(0.31938153 +
				t *
					(-0.356563782 +
						t * (1.781477937 + t * (-1.821255978 + 1.330274429 * t))));
		return d >= 0 ? 1 - tail : tail;
	};
	const d1 = (Math.log(forward / strike) + 0.5 * vt * vt) / vt;
	const d2 = d1 - vt;
	const kf = strike / forward;
	return isCall ? pAbove(d1) - kf * pAbove(d2) : kf * pAbove(-d2) - pAbove(-d1);
}

function invertCoinBlack76Iv(
	coinMid: number,
	strike: number,
	forward: number,
	tYears: number,
	isCall: boolean,
): number | null {
	if (coinMid <= 0 || strike <= 0 || forward <= 0 || tYears <= 0) return null;
	const intrinsic = isCall
		? Math.max(0, 1 - strike / forward)
		: Math.max(0, strike / forward - 1);
	if (coinMid <= intrinsic + 1e-6) return null;
	let lo = 0.01;
	let hi = 5.0;
	if (black76CoinPrice(strike, forward, lo, tYears, isCall) > coinMid)
		return null;
	if (black76CoinPrice(strike, forward, hi, tYears, isCall) < coinMid)
		return null;
	for (let i = 0; i < 48; i += 1) {
		const mid = 0.5 * (lo + hi);
		const px = black76CoinPrice(strike, forward, mid, tYears, isCall);
		if (Math.abs(px - coinMid) <= 1e-8) return mid;
		if (px < coinMid) lo = mid;
		else hi = mid;
	}
	return 0.5 * (lo + hi);
}

async function fetchLiveDeribitSviSlices(
	currency: "BTC" | "ETH",
	nowMs: number,
	onErr: () => void,
): Promise<PitSviExpiry[]> {
	const raw = await fetchJson<{ result?: Array<Record<string, unknown>> }>(
		`${DERIBIT_API}/get_book_summary_by_currency?currency=${currency}&kind=option`,
		onErr,
		{ minGapMs: 100, maxConc: 2 },
	);
	const rows = Array.isArray(raw?.result) ? raw.result : [];
	const byExp = new Map<
		number,
		{
			forward: number;
			minObsMs: number;
			pts: SviFitPoint[];
			ptsFwd: SviFitPoint[];
		}
	>();
	for (const row of rows) {
		const parts = String(row.instrument_name ?? "").split("-");
		if (parts.length !== 4 || (parts[3] !== "C" && parts[3] !== "P")) continue;
		const expiryMs = parseDeribitExpiryMs(parts[1] ?? "");
		if (!expiryMs || expiryMs <= nowMs + 60 * 60_000) continue;
		const strike = Number(row.strike ?? parts[2]);
		const bid = Number(row.bid_price);
		const ask = Number(row.ask_price);
		const forward = Number(row.underlying_price);
		const rawCreation = Number(row.creation_timestamp);
		const obsMs =
			Number.isFinite(rawCreation) && rawCreation > 0
				? Math.min(nowMs, rawCreation)
				: nowMs;
		if (
			!Number.isFinite(strike) ||
			strike <= 0 ||
			!Number.isFinite(bid) ||
			bid <= 0 ||
			!Number.isFinite(ask) ||
			ask <= bid ||
			!Number.isFinite(forward) ||
			forward <= 0
		) {
			continue;
		}
		const mid = 0.5 * (bid + ask);
		if ((ask - bid) / mid > 0.5) continue;
		const k = Math.log(strike / forward);
		if (Math.abs(k) > 0.6) continue;
		const tYr = (expiryMs - nowMs) / MS_PER_YEAR;
		const iv = invertCoinBlack76Iv(mid, strike, forward, tYr, parts[3] === "C");
		if (!iv || iv <= 0.05 || iv >= 3.5) continue;
		const b = byExp.get(expiryMs) ?? {
			forward,
			minObsMs: obsMs,
			pts: [],
			ptsFwd: [],
		};
		if (obsMs < b.minObsMs) b.minObsMs = obsMs;
		b.pts.push({ k, w: iv * iv * tYr });
		b.ptsFwd.push({ k, w: iv * iv * tYr });
		byExp.set(expiryMs, b);
	}
	const out: PitSviExpiry[] = [];
	for (const [expiryMs, d] of byExp.entries()) {
		if (d.pts.length < 5) continue;
		const tYears = (expiryMs - nowMs) / MS_PER_YEAR;
		const fit = fitRawSviSlice(d.pts, tYears);
		if (!fit) continue;
		out.push({
			expiryMs,
			tYears,
			forward: d.forward,
			// Deribit book_summary.underlying_price is already the futures forward F(T);
			// keep forwardCarry=0 so toForwardSlices never double-applies datedCarryAnn.
			forwardCarry: 0,
			observedAtMs: d.minObsMs,
			svi: fit.params,
			sviForward: fit.params,
		});
	}
	return out.sort((a, b) => a.expiryMs - b.expiryMs);
}

function toForwardSlices(
	slices: readonly PitSviExpiry[],
): CryptoFittedSviExpirySlice[] {
	return slices.map((s) => ({
		expiryMs: s.expiryMs,
		forward: s.sviForward
			? (computeCarryAnchoredForward(s.forward, s.forwardCarry, s.tYears) ??
				s.forward)
			: s.forward,
		observedAtMs: s.observedAtMs,
		tYears: s.tYears,
		svi: s.sviForward ?? s.svi,
	}));
}

function extractBarrierSviIv(
	slices: readonly PitSviExpiry[],
	spot: number,
	barrier: number,
	asOfMs: number,
	endMs: number,
	diurnalProfile: DiurnalVarianceProfile,
	sviVrpRatioDev: number,
): number | null {
	const rawT = (endMs - asOfMs) / MS_PER_YEAR;
	if (rawT <= 0 || slices.length === 0) return null;
	const fwdSlices = toForwardSlices(slices).filter((s) => s.expiryMs > asOfMs);
	const lowers = fwdSlices.filter((s) => s.expiryMs <= endMs);
	const uppers = fwdSlices.filter((s) => s.expiryMs >= endMs);
	const lo = lowers[lowers.length - 1] ?? null;
	const hi = uppers[0] ?? null;
	const evalW = (s: CryptoFittedSviExpirySlice) => {
		const k = Math.log(barrier / s.forward);
		const dk = k - s.svi.m;
		return (
			s.svi.a +
			s.svi.b *
				(s.svi.rho * dk + Math.sqrt(dk * dk + s.svi.sigma * s.svi.sigma))
		);
	};
	let wSvi: number | null = null;
	if (!Number.isFinite(spot) || spot <= 0) return null;
	if (lo && hi && lo.expiryMs < hi.expiryMs) {
		const alpha = computeDiurnalVarianceFraction(
			asOfMs,
			lo.expiryMs,
			endMs,
			hi.expiryMs,
			diurnalProfile,
		);
		const w1 = evalW(lo);
		const w2 = evalW(hi);
		if (
			Number.isFinite(w1) &&
			Number.isFinite(w2) &&
			w1 > 0 &&
			w2 >= w1 - 1e-9
		) {
			wSvi = (1 - alpha) * w1 + alpha * w2;
		}
	}
	if (wSvi === null && hi && hi.tYears / rawT <= 4.0) {
		const rel =
			computeDiurnalVarianceMultiplier(asOfMs, endMs, diurnalProfile) /
			Math.max(
				1e-6,
				computeDiurnalVarianceMultiplier(asOfMs, hi.expiryMs, diurnalProfile),
			);
		const wHi = evalW(hi);
		if (Number.isFinite(wHi) && wHi > 0) wSvi = wHi * (rawT / hi.tYears) * rel;
	}
	if (wSvi === null || !Number.isFinite(wSvi) || wSvi <= 0) return null;
	const iv = Math.sqrt((wSvi * sviVrpRatioDev) / rawT);
	return Number.isFinite(iv) && iv > 0.05 && iv < 3.5 ? iv : null;
}

async function fetchConditionTradesAsc(
	conditionId: string,
	yesTokenId: string,
	limit: number,
	onErr: () => void,
): Promise<{ readonly prints: TradePrint[]; readonly truncated: boolean }> {
	const raw = await fetchJson<{ data?: Array<Record<string, unknown>> }>(
		`${DATA_API}/v2/trades?condition=${conditionId}&taker_only=false&limit=${limit}`,
		onErr,
		{ maxRetries: 2, minGapMs: 85, maxConc: 4 },
	);
	const rows = Array.isArray(raw?.data) ? raw.data : [];
	const truncated = rows.length >= limit;
	const yesLower = yesTokenId.toLowerCase();
	const out: TradePrint[] = [];
	for (const r of rows) {
		const tsMs = normTsMs(r.timestamp);
		const px = num(r.price);
		const sz = num(r.size);
		if (tsMs <= 0 || px <= 0 || px >= 1 || sz <= 0) continue;
		const tok = String(r.token_id ?? r.asset ?? "").toLowerCase();
		const outcomeStr = String(r.outcome ?? "").toLowerCase();
		let yesPx: number | null = null;
		if (tok) {
			yesPx = tok === yesLower ? px : 1 - px;
		} else if (outcomeStr === "yes") {
			yesPx = px;
		} else if (outcomeStr === "no") {
			yesPx = 1 - px;
		}
		if (yesPx !== null && yesPx > 0 && yesPx < 1) {
			out.push({ tsMs, price: yesPx, size: sz });
		}
	}
	out.sort((a, b) => a.tsMs - b.tsMs);
	return { prints: out, truncated };
}

async function fetchCausalPriceHistoryFallback(
	tokenId: string,
	asOfMs: number,
	onErr: () => void,
): Promise<number | null> {
	const endSec = Math.floor(asOfMs / 1000);
	const startSec = endSec - 14_400;
	const raw = await fetchJson<{
		data?: Array<{ timestamp?: number; price?: number }>;
	}>(
		`${DATA_API}/v2/prices-history?token_id=${tokenId}&start=${startSec}&end=${endSec}&bucket_seconds=300`,
		onErr,
		{ maxRetries: 1, minGapMs: 80, maxConc: 4 },
	);
	const data = Array.isArray(raw?.data) ? raw.data : [];
	let bestTs = 0;
	let bestPx: number | null = null;
	for (const pt of data) {
		const ts = normTsMs(pt.timestamp);
		const px = num(pt.price);
		if (ts > 0 && ts <= asOfMs && px > 0 && px < 1 && ts >= bestTs) {
			bestTs = ts;
			bestPx = px;
		}
	}
	return bestPx;
}

function flipPrintsToNo(prints: readonly TradePrint[]): TradePrint[] {
	return prints.map((p) => ({
		tsMs: p.tsMs,
		price: r4(1 - p.price),
		size: p.size,
	}));
}

function pickCausalMid(
	prints: readonly TradePrint[],
	asOfMs: number,
	maxLookbackMs: number,
): number | null {
	let last: TradePrint | null = null;
	for (const p of prints) {
		if (p.tsMs > asOfMs) break;
		if (p.tsMs >= asOfMs - maxLookbackMs) last = p;
	}
	return last ? last.price : null;
}

// ---------------------------------------------------------------------------
// Mode: live-l2 (BTC/ETH primary PR #1004/PR #1000 + SOL/XRP RV fallback)
// ---------------------------------------------------------------------------

interface LiveCandidate {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly title: string;
	readonly endSec: number;
	readonly endDate: string;
	readonly favIdx: 0 | 1;
	readonly favOutcome: string;
	readonly favTokenId: string;
	readonly yesTokenId: string;
	readonly gammaYesPrice: number;
	readonly gammaFavPrice: number;
	readonly volumeUsd: number;
	readonly spec: ParsedCryptoSpec;
}

function buildDailySlugs(nowMs: number): string[] {
	const out: string[] = [];
	for (let d = 0; d <= 3; d += 1) {
		const dt = new Date(nowMs + d * DAY_MS);
		const mo = MONTHS[dt.getUTCMonth()] ?? "december";
		const day = dt.getUTCDate();
		const yr = dt.getUTCFullYear();
		for (const a of ["bitcoin", "ethereum", "solana", "xrp"]) {
			out.push(`${a}-above-on-${mo}-${day}-${yr}`);
			out.push(`${a}-above-on-${mo}-${day}`);
		}
	}
	return out;
}

export async function runLiveL2Mode(
	opts: CliArgs,
): Promise<Record<string, unknown>> {
	const startedMs = Date.now();
	softDeadlineMs = startedMs + opts.softDeadlineSec * 1000;
	const errs: Record<string, number> = {
		gamma: 0,
		clob: 0,
		dataApi: 0,
		binance: 0,
		binanceFapi: 0,
		deribit: 0,
	};
	const recErr = (k: keyof typeof errs) => () => {
		errs[k] = (errs[k] ?? 0) + 1;
	};

	const nowMs = Date.now();
	const nowSec = Math.floor(nowMs / 1000);
	const seen = new Set<string>();
	const allCands: LiveCandidate[] = [];
	const rawByFamily: Record<string, number> = {};

	const ingest = (evs: unknown[]) => {
		for (const rawEv of evs) {
			const ev = rawEv as Record<string, unknown>;
			if (ev.closed) continue;
			const evSlug = String(ev.slug ?? "");
			const evId = String(ev.id ?? evSlug);
			const mkts = Array.isArray(ev.markets) ? ev.markets : [];
			for (const rawM of mkts) {
				const m = rawM as Record<string, unknown>;
				if (m.closed || m.active === false || m.enableOrderBook === false)
					continue;
				const cid = String(m.conditionId ?? "").toLowerCase();
				if (!cid || seen.has(cid)) continue;
				const endMs = normTsMs(m.endDate ?? ev.endDate);
				const endSec = Math.floor(endMs / 1000);
				if (endSec <= nowSec + 120) continue;
				const outcomes = parseStrList(m.outcomes);
				const prices = parseStrList(m.outcomePrices).map(Number);
				const tokens = parseStrList(m.clobTokenIds);
				if (outcomes.length !== 2 || prices.length !== 2 || tokens.length !== 2)
					continue;
				const p0 = prices[0] ?? 0;
				const p1 = prices[1] ?? 0;
				if (!Number.isFinite(p0) || !Number.isFinite(p1)) continue;
				const title = String(m.question ?? ev.title ?? "");
				const startSec =
					Math.floor(
						normTsMs(m.startDate ?? ev.startDate ?? m.createdAt) / 1000,
					) || null;
				const spec = parseCryptoMarketSpec(
					title,
					String(m.slug ?? ""),
					evSlug,
					endSec,
					startSec,
					String(m.groupItemTitle ?? ""),
				);
				if (!spec.symbol || spec.kind === "unknown") continue;
				if (
					spec.family !== "crypto_daily_above" &&
					spec.family !== "crypto_barrier" &&
					spec.family !== "crypto_hourly_above"
				) {
					continue;
				}
				seen.add(cid);
				rawByFamily[spec.family] = (rawByFamily[spec.family] ?? 0) + 1;
				const favIdx: 0 | 1 = p0 >= p1 ? 0 : 1;
				const yesIdx = outcomes[0]?.trim().toLowerCase() === "yes" ? 0 : 1;
				allCands.push({
					conditionId: cid,
					eventId: evId,
					eventSlug: evSlug,
					title,
					endSec,
					endDate: new Date(endSec * 1000).toISOString().slice(0, 10),
					favIdx,
					favOutcome: outcomes[favIdx] ?? "Yes",
					favTokenId: tokens[favIdx] ?? "",
					yesTokenId: tokens[yesIdx] ?? "",
					gammaYesPrice: yesIdx === 0 ? p0 : p1,
					gammaFavPrice: favIdx === 0 ? p0 : p1,
					volumeUsd: num(m.volumeNum ?? m.volume),
					spec,
				});
			}
		}
	};

	for (const tag of ["crypto-prices", "hit-price"] as const) {
		for (const off of [0, 100, 200]) {
			const url = `${GAMMA_API}/events?active=true&closed=false&tag_slug=${tag}&limit=100&offset=${off}&order=volume&ascending=false`;
			const evs = await fetchJson<unknown[]>(url, recErr("gamma"));
			if (!Array.isArray(evs) || evs.length === 0) break;
			ingest(evs);
			if (evs.length < 100) break;
		}
	}
	await mapPool(buildDailySlugs(nowMs), 3, async (slug) => {
		const evs = await fetchJson<unknown[]>(
			`${GAMMA_API}/events?slug=${slug}`,
			recErr("gamma"),
		);
		if (Array.isArray(evs) && evs.length > 0) ingest(evs);
	});

	// Stratify BTC/ETH primary + SOL/XRP fallback, keeping near-expiry carry focus.
	const carryPool = allCands
		.filter(
			(c) =>
				c.endSec - nowSec <= 7 * 86_400 &&
				c.gammaFavPrice >= 0.88 &&
				c.gammaFavPrice <= 0.999,
		)
		.sort((a, b) => b.volumeUsd - a.volumeUsd);
	const otherPool = allCands
		.filter(
			(c) =>
				!(
					c.endSec - nowSec <= 7 * 86_400 &&
					c.gammaFavPrice >= 0.88 &&
					c.gammaFavPrice <= 0.999
				),
		)
		.sort((a, b) => b.volumeUsd - a.volumeUsd);
	const pickBucket = (
		arr: LiveCandidate[],
		fn: (c: LiveCandidate) => boolean,
		cap: number,
	) => arr.filter(fn).slice(0, cap);
	const chosenSet = new Set<string>();
	const watch: LiveCandidate[] = [];
	const push = (arr: LiveCandidate[]) => {
		for (const c of arr) {
			if (watch.length >= opts.maxMarkets || chosenSet.has(c.conditionId))
				continue;
			chosenSet.add(c.conditionId);
			watch.push(c);
		}
	};
	push(
		pickBucket(
			carryPool,
			(c) =>
				(c.spec.symbol === "BTCUSDT" || c.spec.symbol === "ETHUSDT") &&
				c.spec.family === "crypto_daily_above",
			65,
		),
	);
	push(
		pickBucket(
			carryPool,
			(c) =>
				(c.spec.symbol === "BTCUSDT" || c.spec.symbol === "ETHUSDT") &&
				c.spec.family === "crypto_barrier",
			55,
		),
	);
	push(
		pickBucket(
			carryPool,
			(c) => c.spec.symbol === "BTCUSDT" || c.spec.symbol === "ETHUSDT",
			35,
		),
	);
	push(pickBucket(carryPool, () => true, 40));
	push(
		pickBucket(
			otherPool,
			(c) =>
				(c.spec.symbol === "BTCUSDT" || c.spec.symbol === "ETHUSDT") &&
				c.spec.family !== "crypto_hourly_above",
			40,
		),
	);
	push(otherPool);

	const syms = [
		...new Set(
			watch.map((c) => c.spec.symbol).filter((s): s is string => Boolean(s)),
		),
	];
	const k5mBySym = new Map<string, Kline[]>();
	const k1hBySym = new Map<string, Kline[]>();
	const rvBySym = new Map<string, HourlyRealizedVarianceBar[]>();
	const profileBySym = new Map<string, DiurnalVarianceProfile>();
	const spotBySym = new Map<string, { spot: number; obsMs: number }>();
	const s1hBySym = new Map<
		string,
		{ s7: number; s24: number; trail7d: number }
	>();
	const bnFundBySym = new Map<string, BinanceFundingRow[]>();
	const bnPremBySym = new Map<string, BinancePremiumBar[]>();
	const dbFundBySym = new Map<string, DeribitFundingRow[]>();
	const dbPerpBySym = new Map<string, DeribitHourlyBar[]>();
	const dbQuartersBySym = new Map<string, DeribitQuarterlySeries[]>();
	const dbIndexMapBySym = new Map<string, Map<number, number>>();
	const sviByCcy = new Map<"BTC" | "ETH", PitSviExpiry[]>();
	const fapiStatuses: string[] = [];

	await mapPool(syms, 4, async (sym) => {
		const isMajor = sym === "BTCUSDT" || sym === "ETHUSDT";
		const [k5, k1, tk, bnF, bnP] = await Promise.all([
			fetchBinanceKlinesRange(
				sym,
				"5m",
				nowMs - 8 * DAY_MS,
				nowMs,
				recErr("binance"),
				5,
			),
			fetchBinanceKlinesRange(
				sym,
				"1h",
				nowMs - 32 * DAY_MS,
				nowMs,
				recErr("binance"),
				2,
			),
			fetchJson<{ price?: string }>(
				`${BINANCE_API}/api/v3/ticker/price?symbol=${sym}`,
				recErr("binance"),
			),
			fetchBinanceFundingRange(
				sym,
				nowMs - 3 * DAY_MS,
				nowMs,
				recErr("binanceFapi"),
			),
			fetchBinancePremiumRange(
				sym,
				nowMs - 2 * DAY_MS,
				nowMs,
				recErr("binanceFapi"),
			),
		]);
		k5mBySym.set(sym, k5);
		k1hBySym.set(sym, k1);
		bnFundBySym.set(sym, bnF.rows);
		bnPremBySym.set(sym, bnP.bars);
		fapiStatuses.push(`${sym}:${bnF.status}/${bnP.status}`);

		const rv = aggregateKlinesToHourlyRv(k5).filter(
			(h) => h.hourStartMs + HOUR_MS <= nowMs,
		);
		rvBySym.set(sym, rv);
		const samples: HourlyVarianceSample[] = rv.map((h) => ({
			hourStartMs: h.hourStartMs,
			variance: h.rvSumSq,
		}));
		profileBySym.set(sym, buildCausalDiurnalVarianceProfile(samples, nowMs));

		const px = Number(tk?.price);
		const lastBar = k5.at(-1) ?? k1.at(-1);
		const spot = Number.isFinite(px) && px > 0 ? px : (lastBar?.close ?? 0);
		spotBySym.set(sym, { spot, obsMs: nowMs });
		const s7 = computeCloseToCloseHourlyVol(k1, nowMs, 168, 20) ?? 0.6;
		const s24 = computeCloseToCloseHourlyVol(k1, nowMs, 24, 12) ?? s7;
		const lagBar = k1.find((b) => b.closeMs >= nowMs - 7 * DAY_MS);
		const trail7d =
			lagBar && lagBar.close > 0 && spot > 0
				? clampAbs(
						Math.log(spot / lagBar.close) /
							(Math.max(DAY_MS, nowMs - lagBar.closeMs) / MS_PER_YEAR),
						1.5,
					)
				: 0;
		s1hBySym.set(sym, { s7, s24, trail7d });

		if (isMajor) {
			const ccy: "BTC" | "ETH" = sym === "BTCUSDT" ? "BTC" : "ETH";
			const qSpecs = listDeribitQuarterlyFutures(
				ccy,
				nowMs,
				nowMs + 10 * DAY_MS,
			).slice(0, 2);
			const [dbF, dbPerp, ...qBars] = await Promise.all([
				fetchDeribitFundingRange(
					ccy,
					nowMs - 3 * DAY_MS,
					nowMs,
					recErr("deribit"),
				),
				fetchDeribitTvHourlyRange(
					`${ccy}-PERPETUAL`,
					nowMs - 2 * DAY_MS,
					nowMs,
					recErr("deribit"),
				),
				...qSpecs.map((q) =>
					fetchDeribitTvHourlyRange(
						q.instrumentName,
						nowMs - 2 * DAY_MS,
						nowMs,
						recErr("deribit"),
					),
				),
			]);
			dbFundBySym.set(sym, dbF);
			dbPerpBySym.set(sym, dbPerp);
			dbIndexMapBySym.set(sym, new Map(dbF.map((r) => [r.tsMs, r.indexPrice])));
			dbQuartersBySym.set(
				sym,
				qSpecs.map((q, idx) => ({
					instrumentName: q.instrumentName,
					expiryMs: q.expiryMs,
					bars: qBars[idx] ?? [],
				})),
			);
			sviByCcy.set(
				ccy,
				await fetchLiveDeribitSviSlices(ccy, nowMs, recErr("deribit")),
			);
		}
	});

	interface LiveRow {
		readonly c: LiveCandidate;
		readonly isMajor: boolean;
		readonly fd: VenueFeeDescriptor;
		readonly book1: NormalizedBook;
		readonly lastPrint: number | null;
		readonly printAgeSec: number | null;
		readonly naiveProb: number;
		readonly upgRnProb: number;
		readonly upgFullProb: number;
		readonly sviPath: string;
		readonly touched: boolean;
		readonly makerLimitPx: number | null;
		readonly makerEdgeNaive: number | null;
		readonly makerEdgeUpgRn: number | null;
		readonly makerEdgeUpgFull: number | null;
		readonly v100: WalkFillResult;
		readonly takerEdgeNaive: number | null;
		readonly takerEdgeUpgRn: number | null;
		readonly takerEdgeUpgFull: number | null;
		readonly maxDepUpgRn: number;
		latestBook: NormalizedBook | null;
		latestFilledStrict: boolean;
		latestFilledTouch: boolean;
		latestBestAskCrossed: boolean;
		latestStillExec: boolean;
		latestStillEdgeUpgRn: boolean;
		askDrift60sC: number | null;
		vwap100Drift60sC: number | null;
		midMarkout60sC: number | null;
	}

	const feeDist: Record<string, number> = {};
	const rows: LiveRow[] = [];
	let confirmedTouched = 0;
	let suspectPostTouch = 0;

	const evalCandidate = (
		c: LiveCandidate,
		spot: number,
		tMs: number,
	): {
		naive: number;
		upgRn: number;
		upgFull: number;
		sviPath: string;
		carry: CarryFeatures;
	} | null => {
		const sym = c.spec.symbol;
		if (!sym || spot <= 0) return null;
		const endMs = c.endSec * 1000;
		const tYr = Math.max(ONE_MIN_YEARS, (endMs - tMs) / MS_PER_YEAR);
		const isNo = c.favOutcome.toLowerCase() === "no";
		const s1 = s1hBySym.get(sym);
		const rv = rvBySym.get(sym);
		const prof = profileBySym.get(sym);
		if (!s1 || !rv || !prof) return null;
		const isMajor = sym === "BTCUSDT" || sym === "ETHUSDT";
		const carry = buildCarryFeaturesAt({
			spot,
			asOfMs: tMs,
			expiryAtMs: endMs,
			dbIndexMap: dbIndexMapBySym.get(sym) ?? new Map(),
			dbQuarterlies: dbQuartersBySym.get(sym) ?? [],
			dbPerpBars: dbPerpBySym.get(sym) ?? [],
			dbFunding: dbFundBySym.get(sym) ?? [],
			bnFunding: bnFundBySym.get(sym) ?? [],
			bnPremium: bnPremBySym.get(sym) ?? [],
			spotObsMs: tMs,
		});
		const ccySlices = isMajor
			? (sviByCcy.get(sym === "BTCUSDT" ? "BTC" : "ETH") ?? [])
			: [];
		const wrap = (pYes: number) => clampProb(isNo ? 1 - pYes : pYes);

		if (c.spec.kind === "barrier" && c.spec.barrier && c.spec.touchDir) {
			const naive = priceNaiveHvBarrierForOutcome({
				spot,
				barrier: c.spec.barrier,
				isNo,
				tRemYears: tYr,
				sigma1h7d: s1.s7,
				sigma1h24h: s1.s24,
			});
			const rv7 = computeRealizedVolFromHourlyRv(rv.slice(-168)) ?? s1.s7;
			const rv24 = computeRealizedVolFromHourlyRv(rv.slice(-24)) ?? s1.s24;
			const dMult = computeDiurnalVarianceMultiplier(tMs, endMs, prof);
			const sviIv = isMajor
				? extractBarrierSviIv(
						ccySlices,
						spot,
						c.spec.barrier,
						tMs,
						endMs,
						prof,
						FROZEN_DEV_VRP_RATIO,
					)
				: null;
			const p1 = pricePr1000Barrier({
				variant: "pr1000_drifted_bgk_vrp_carry",
				barrier: c.spec.barrier,
				touchDir: c.spec.touchDir,
				spot,
				spotObservedAtMs: tMs,
				sigmaShortAnn: rv24,
				sigmaLongAnn: rv7,
				sigmaObservedAtMs: tMs,
				expiryAtMs: endMs,
				asOfMs: tMs,
				diurnalMult: dMult,
				rnCarryAnn: carry.rnCarryAnn,
				trailingDrift7dAnn: s1.trail7d,
				sviIvAnn: sviIv,
			});
			const p2 = pricePr1000Barrier({
				variant: "pr1000_drifted_bgk_rv_mom",
				barrier: c.spec.barrier,
				touchDir: c.spec.touchDir,
				spot,
				spotObservedAtMs: tMs,
				sigmaShortAnn: rv24,
				sigmaLongAnn: rv7,
				sigmaObservedAtMs: tMs,
				expiryAtMs: endMs,
				asOfMs: tMs,
				diurnalMult: dMult,
				rnCarryAnn: carry.rnCarryAnn,
				trailingDrift7dAnn: s1.trail7d,
				sviIvAnn: null,
			});
			return {
				naive,
				upgRn: p1 ? wrap(p1.probYes) : naive,
				upgFull: p2 ? wrap(p2.probYes) : naive,
				sviPath:
					sviIv !== null ? "drifted_bgk_svi_vrp" : "drifted_bgk_rv_fallback",
				carry,
			};
		}

		if (c.spec.kind === "above_below" && c.spec.strike && c.spec.dir) {
			const naive = priceNaiveHvForOutcome({
				spot,
				strike: c.spec.strike,
				direction: c.spec.dir,
				isNo,
				tRemYears: tYr,
				sigma1h7d: s1.s7,
				sigma1h24h: s1.s24,
			});
			const fwdSlices = isMajor ? toForwardSlices(ccySlices) : [];
			const pV7 = pricePr1004Digital({
				variant: "pr1004_fwd_vrp_rn",
				direction: c.spec.dir,
				strike: c.spec.strike,
				spot,
				spotObservedAtMs: tMs,
				hourlyRv: rv,
				rvObservedAtMs: tMs,
				sviSlices: fwdSlices,
				expiryAtMs: endMs,
				asOfMs: tMs,
				diurnalProfile: prof,
				carry,
				sviVrpScale: FROZEN_DEV_VRP_RATIO,
			});
			const pV8 = pricePr1004Digital({
				variant: "pr1004_fwd_funding_vrp",
				direction: c.spec.dir,
				strike: c.spec.strike,
				spot,
				spotObservedAtMs: tMs,
				hourlyRv: rv,
				rvObservedAtMs: tMs,
				sviSlices: fwdSlices,
				expiryAtMs: endMs,
				asOfMs: tMs,
				diurnalProfile: prof,
				carry,
				sviVrpScale: FROZEN_DEV_VRP_RATIO,
			});
			return {
				naive,
				upgRn: pV7 ? wrap(pV7.probYes) : naive,
				upgFull: pV8 ? wrap(pV8.probYes) : naive,
				sviPath: pV7?.sviPath ?? "rv_fallback",
				carry,
			};
		}
		return null;
	};

	const t0Ms = Date.now();
	await mapPool(watch, 4, async (c) => {
		const sym = c.spec.symbol;
		if (!sym) return;
		const spInfo = spotBySym.get(sym);
		if (!spInfo || spInfo.spot <= 0) return;
		const [rawBk, cm, trRes] = await Promise.all([
			fetchJson<RawBook>(
				`${CLOB_API}/book?token_id=${c.favTokenId}`,
				recErr("clob"),
			),
			fetchJson<{ fd?: FeeDescriptorLike | null }>(
				`${CLOB_API}/clob-markets/${c.conditionId}`,
				recErr("clob"),
			),
			fetchConditionTradesAsc(
				c.conditionId,
				c.yesTokenId,
				20,
				recErr("dataApi"),
			),
		]);
		if (!rawBk) return;
		const book1 = normalizeBook(rawBk);
		const fd = toVenueFeeDescriptor(cm?.fd);
		const fdKey = cm?.fd ? `${cm.fd.r}/${cm.fd.e}` : cm ? "null" : "missing";
		feeDist[fdKey] = (feeDist[fdKey] ?? 0) + 1;

		const ev = evalCandidate(c, spInfo.spot, t0Ms);
		if (!ev) return;
		const preTouchYes =
			c.spec.kind === "barrier" && c.spec.barrier
				? oneTouchReflectionProb(
						spInfo.spot,
						c.spec.barrier,
						Math.max(
							s1hBySym.get(sym)?.s7 ?? 0.6,
							s1hBySym.get(sym)?.s24 ?? 0.6,
						),
						Math.max(ONE_MIN_YEARS, (c.endSec * 1000 - t0Ms) / MS_PER_YEAR),
						false,
					)
				: null;
		const touch = isBarrierAlreadyTouched(
			c.spec,
			spInfo.spot,
			k5mBySym.get(sym) ?? [],
			[],
			c.gammaYesPrice,
			preTouchYes,
			t0Ms,
		);
		if (touch.touched) confirmedTouched += 1;
		if (touch.suspectAlreadyTouched) suspectPostTouch += 1;

		const isNoFav = c.favOutcome.toLowerCase() === "no";
		const lastTr = trRes.prints.at(-1) ?? null;
		const lastPrint = lastTr
			? isNoFav
				? r4(1 - lastTr.price)
				: lastTr.price
			: null;
		const printAgeSec = lastTr
			? Math.max(0, Math.round((t0Ms - lastTr.tsMs) / 1000))
			: null;

		const safe = !touch.touched && !touch.suspectAlreadyTouched;
		const v100 = walkAskNotional(book1.asks, 100);
		const vwPx = v100.fillable ? v100.vwap : null;
		const fee100 = vwPx !== null ? calcPerShareFee(vwPx, "taker", fd) : 0;

		const makerLimitPx =
			book1.bestBid !== null && book1.bestBid <= 0.995
				? Math.min(
						0.995,
						book1.bestAsk !== null &&
							book1.bestBid + book1.tickSize < book1.bestAsk
							? r4(book1.bestBid + book1.tickSize)
							: book1.bestBid,
					)
				: null;

		rows.push({
			c,
			isMajor: sym === "BTCUSDT" || sym === "ETHUSDT",
			fd,
			book1,
			lastPrint,
			printAgeSec,
			naiveProb: r4(ev.naive),
			upgRnProb: r4(ev.upgRn),
			upgFullProb: r4(ev.upgFull),
			sviPath: ev.sviPath,
			touched: !safe,
			makerLimitPx,
			makerEdgeNaive:
				safe && makerLimitPx !== null ? r4(ev.naive - makerLimitPx) : null,
			makerEdgeUpgRn:
				safe && makerLimitPx !== null ? r4(ev.upgRn - makerLimitPx) : null,
			makerEdgeUpgFull:
				safe && makerLimitPx !== null ? r4(ev.upgFull - makerLimitPx) : null,
			v100,
			takerEdgeNaive:
				safe && vwPx !== null ? r4(ev.naive - vwPx - fee100) : null,
			takerEdgeUpgRn:
				safe && vwPx !== null ? r4(ev.upgRn - vwPx - fee100) : null,
			takerEdgeUpgFull:
				safe && vwPx !== null ? r4(ev.upgFull - vwPx - fee100) : null,
			maxDepUpgRn: safe
				? computeMaxDeployableCarryUsd(book1.asks, ev.upgRn, fd, 0.005, 0.995)
				: 0,
			latestBook: null,
			latestFilledStrict: false,
			latestFilledTouch: false,
			latestBestAskCrossed: false,
			latestStillExec: false,
			latestStillEdgeUpgRn: false,
			askDrift60sC: null,
			vwap100Drift60sC: null,
			midMarkout60sC: null,
		});
	});

	// Multi-cycle persistence & live trade-through fillability check (cycles 2..N).
	const followRows = rows.filter(
		(r) =>
			!r.touched &&
			r.book1.bestAsk !== null &&
			r.book1.bestAsk >= 0.9 &&
			r.book1.bestAsk <= 0.995,
	);
	let cyclesCompleted = 1;
	for (let cyc = 2; cyc <= opts.cycles; cyc += 1) {
		const waitMs = opts.intervalSec * 1000;
		if (timeLeft() < waitMs + 30_000) break;
		await sleep(waitMs);
		const cycMs = Date.now();
		await mapPool(syms, 4, async (sym) => {
			const tk = await fetchJson<{ price?: string }>(
				`${BINANCE_API}/api/v3/ticker/price?symbol=${sym}`,
				recErr("binance"),
			);
			const px = Number(tk?.price);
			if (Number.isFinite(px) && px > 0)
				spotBySym.set(sym, { spot: px, obsMs: cycMs });
		});
		await mapPool(followRows, 4, async (r) => {
			const [rawBk, trRes] = await Promise.all([
				fetchJson<RawBook>(
					`${CLOB_API}/book?token_id=${r.c.favTokenId}`,
					recErr("clob"),
				),
				fetchConditionTradesAsc(
					r.c.conditionId,
					r.c.yesTokenId,
					20,
					recErr("dataApi"),
				),
			]);
			if (!rawBk) return;
			const bk = normalizeBook(rawBk);
			r.latestBook = bk;
			const isNoFav = r.c.favOutcome.toLowerCase() === "no";
			if (r.makerLimitPx !== null) {
				for (const p of trRes.prints) {
					if (p.tsMs <= t0Ms) continue;
					const favPx = isNoFav ? 1 - p.price : p.price;
					if (favPx < r.makerLimitPx) r.latestFilledStrict = true;
					if (favPx <= r.makerLimitPx) r.latestFilledTouch = true;
				}
				if (bk.bestAsk !== null && bk.bestAsk <= r.makerLimitPx) {
					r.latestBestAskCrossed = true;
				}
			}
			const vw = walkAskNotional(bk.asks, 100);
			const execOk =
				vw.fillable &&
				vw.meetsDustFilter &&
				vw.vwap !== null &&
				vw.vwap >= 0.95 &&
				vw.vwap <= 0.995;
			r.latestStillExec = execOk;
			const sp = spotBySym.get(r.c.spec.symbol ?? "")?.spot ?? 0;
			const evNow = execOk ? evalCandidate(r.c, sp, cycMs) : null;
			if (execOk && vw.vwap !== null && evNow) {
				const fee = calcPerShareFee(vw.vwap, "taker", r.fd);
				r.latestStillEdgeUpgRn = evNow.upgRn - vw.vwap - fee >= 0.005;
			}
			if (cyc === 2 || r.askDrift60sC === null) {
				if (bk.bestAsk !== null && r.book1.bestAsk !== null)
					r.askDrift60sC = r2((bk.bestAsk - r.book1.bestAsk) * 100);
				if (vw.vwap !== null && r.v100.vwap !== null)
					r.vwap100Drift60sC = r2((vw.vwap - r.v100.vwap) * 100);
				if (bk.mid !== null && r.book1.mid !== null)
					r.midMarkout60sC = r2((bk.mid - r.book1.mid) * 100);
			}
		});
		cyclesCompleted += 1;
	}

	const summarizeCohort = (sub: readonly LiveRow[]) => {
		const in95 = sub.filter(
			(r) =>
				!r.touched &&
				(r.book1.bestAsk ?? 0) >= 0.95 &&
				(r.book1.bestAsk ?? 0) <= 0.995,
		);
		const mkTrigNaive = in95.filter((r) => (r.makerEdgeNaive ?? -1) >= 0.005);
		const mkTrigRn = in95.filter((r) => (r.makerEdgeUpgRn ?? -1) >= 0.005);
		const mkTrigFull = in95.filter((r) => (r.makerEdgeUpgFull ?? -1) >= 0.005);
		const tkTrigNaive = in95.filter(
			(r) =>
				(r.takerEdgeNaive ?? -1) >= 0.005 &&
				r.v100.fillable &&
				r.v100.meetsDustFilter,
		);
		const tkTrigRn = in95.filter(
			(r) =>
				(r.takerEdgeUpgRn ?? -1) >= 0.005 &&
				r.v100.fillable &&
				r.v100.meetsDustFilter,
		);
		const tkTrigFull = in95.filter(
			(r) =>
				(r.takerEdgeUpgFull ?? -1) >= 0.005 &&
				r.v100.fillable &&
				r.v100.meetsDustFilter,
		);
		const folRn = tkTrigRn.filter((r) => r.latestBook !== null);
		const folMkRn = mkTrigRn.filter((r) => r.latestBook !== null);
		const vals = (arr: readonly (number | null)[]) =>
			arr.filter((x): x is number => x !== null);
		const depSum = tkTrigRn.reduce((s, r) => s + r.maxDepUpgRn, 0);
		const byEvCap = new Map<string, number>();
		for (const r of tkTrigRn) {
			byEvCap.set(
				r.c.eventId,
				Math.max(byEvCap.get(r.c.eventId) ?? 0, Math.min(100, r.maxDepUpgRn)),
			);
		}
		const nPrintOnlyMirage = sub.filter(
			(r) =>
				!r.touched &&
				r.lastPrint !== null &&
				r.lastPrint >= 0.95 &&
				r.lastPrint <= 0.995 &&
				r.upgRnProb -
					r.lastPrint -
					calcPerShareFee(r.lastPrint, "taker", r.fd) >=
					0.005 &&
				!((r.takerEdgeUpgRn ?? -1) >= 0.005 && r.v100.fillable),
		).length;
		const depthPct = (amt: number) =>
			in95.length > 0
				? r2(
						(in95.filter((r) => walkAskNotional(r.book1.asks, amt).fillable)
							.length /
							in95.length) *
							100,
					)
				: 0;
		return {
			nScanned: sub.length,
			nInBand95: in95.length,
			makerPrimary: {
				nTrigNaive: mkTrigNaive.length,
				nTrigUpgRn: mkTrigRn.length,
				nTrigUpgFull: mkTrigFull.length,
				medEdgeNaiveC:
					median(
						vals(
							in95.map((r) =>
								r.makerEdgeNaive !== null ? r.makerEdgeNaive * 100 : null,
							),
						),
					) !== null
						? r2(
								median(
									vals(
										in95.map((r) =>
											r.makerEdgeNaive !== null ? r.makerEdgeNaive * 100 : null,
										),
									),
								) as number,
							)
						: null,
				medEdgeUpgRnC:
					median(
						vals(
							in95.map((r) =>
								r.makerEdgeUpgRn !== null ? r.makerEdgeUpgRn * 100 : null,
							),
						),
					) !== null
						? r2(
								median(
									vals(
										in95.map((r) =>
											r.makerEdgeUpgRn !== null ? r.makerEdgeUpgRn * 100 : null,
										),
									),
								) as number,
							)
						: null,
				medEdgeUpgFullC:
					median(
						vals(
							in95.map((r) =>
								r.makerEdgeUpgFull !== null ? r.makerEdgeUpgFull * 100 : null,
							),
						),
					) !== null
						? r2(
								median(
									vals(
										in95.map((r) =>
											r.makerEdgeUpgFull !== null
												? r.makerEdgeUpgFull * 100
												: null,
										),
									),
								) as number,
							)
						: null,
				medQueueTopSh:
					median(mkTrigRn.map((r) => r.book1.bidQueueTopSh)) !== null
						? r1(median(mkTrigRn.map((r) => r.book1.bidQueueTopSh)) as number)
						: null,
				liveFollowed: folMkRn.length,
				strictThroughFills: folMkRn.filter((r) => r.latestFilledStrict).length,
				touchFills: folMkRn.filter((r) => r.latestFilledTouch).length,
				bestAskCrossed: folMkRn.filter((r) => r.latestBestAskCrossed).length,
				medMidM60C:
					median(vals(folMkRn.map((r) => r.midMarkout60sC))) !== null
						? r2(median(vals(folMkRn.map((r) => r.midMarkout60sC))) as number)
						: null,
			},
			takerDiag: {
				flag: TAKER_DIAGNOSTIC_FLAG,
				nTrigNaive: tkTrigNaive.length,
				nTrigUpgRn: tkTrigRn.length,
				nTrigUpgFull: tkTrigFull.length,
				nPrintOnlyMirage,
				medEdgeNaiveC:
					median(
						vals(
							in95.map((r) =>
								r.takerEdgeNaive !== null ? r.takerEdgeNaive * 100 : null,
							),
						),
					) !== null
						? r2(
								median(
									vals(
										in95.map((r) =>
											r.takerEdgeNaive !== null ? r.takerEdgeNaive * 100 : null,
										),
									),
								) as number,
							)
						: null,
				medEdgeUpgRnC:
					median(
						vals(
							in95.map((r) =>
								r.takerEdgeUpgRn !== null ? r.takerEdgeUpgRn * 100 : null,
							),
						),
					) !== null
						? r2(
								median(
									vals(
										in95.map((r) =>
											r.takerEdgeUpgRn !== null ? r.takerEdgeUpgRn * 100 : null,
										),
									),
								) as number,
							)
						: null,
				depthFillPct: Object.fromEntries(
					TARGET_NOTIONALS.map((a) => [`$${a}`, depthPct(a)]),
				),
				deployUsd: r2(depSum),
				evCapUsd: r2([...byEvCap.values()].reduce((s, x) => s + x, 0)),
				stillExecPct:
					folRn.length > 0
						? r2(
								(folRn.filter((r) => r.latestStillExec).length / folRn.length) *
									100,
							)
						: null,
				stillEdgePct:
					folRn.length > 0
						? r2(
								(folRn.filter((r) => r.latestStillEdgeUpgRn).length /
									folRn.length) *
									100,
							)
						: null,
				medAskDriftC:
					median(vals(folRn.map((r) => r.askDrift60sC))) !== null
						? r2(median(vals(folRn.map((r) => r.askDrift60sC))) as number)
						: null,
				medVwDriftC:
					median(vals(folRn.map((r) => r.vwap100Drift60sC))) !== null
						? r2(median(vals(folRn.map((r) => r.vwap100Drift60sC))) as number)
						: null,
			},
			sviPaths: sub.reduce<Record<string, number>>((acc, r) => {
				acc[r.sviPath] = (acc[r.sviPath] ?? 0) + 1;
				return acc;
			}, {}),
		};
	};

	const btcEth = summarizeCohort(rows.filter((r) => r.isMajor));
	const solXrp = summarizeCohort(rows.filter((r) => !r.isMajor));

	return {
		mode: "live-l2",
		primaryExecution: MAKER_PRIMARY_LABEL,
		takerFlag: TAKER_DIAGNOSTIC_FLAG,
		e0: E0_COUNTERPARTY_ECOLOGY,
		meta: {
			elapsedSec: r2((Date.now() - startedMs) / 1000),
			cyclesCompleted,
			frozenDevVrpRatio: FROZEN_DEV_VRP_RATIO,
			fapiStatuses,
			httpStats,
			errorsBySource: errs,
			feeDist,
			sviExpiries: {
				BTC: sviByCcy.get("BTC")?.length ?? 0,
				ETH: sviByCcy.get("ETH")?.length ?? 0,
			},
		},
		universe: {
			rawByFamily,
			liveScanned: rows.length,
			confirmedTouched,
			suspectPostTouch,
		},
		btcEthPrimarySvi: btcEth,
		solXrpRvFallback: solXrp,
		verdict: classifyGo1000VrpVerdict({
			makerStats: null,
			liveMarketsScanned: rows.length,
			liveMakerTriggers: btcEth.makerPrimary.nTrigUpgRn,
			testedScope: `Live CLOB L2 (${rows.length} markets, ${cyclesCompleted} cycles, BTC/ETH PR #1004+#1000 primary + SOL/XRP RV fallback)`,
			notTested:
				"Settled live/paper fills, volatile London/NY session spreads, Chainlink TWAP-60s basis",
			reopenCondition:
				"Run >=50 settled events in forward paper shadow with event max-loss caps before any capital decision",
		}),
	};
}

// ---------------------------------------------------------------------------
// Mode: historical-oos --family daily | barrier
// ---------------------------------------------------------------------------

interface HistoricalDailyMarket {
	readonly eventId: string;
	readonly marketId: string;
	readonly symbol: "BTCUSDT" | "ETHUSDT";
	readonly strike: number;
	readonly direction: "above" | "below";
	readonly endMs: number;
	readonly asOf12hMs: number;
	readonly asOf2hMs: number;
	readonly yesTokenId: string;
	readonly outcome: 0 | 1;
	readonly fd: VenueFeeDescriptor;
}

function summarizeVariantPair(inp: {
	readonly makerStrict: readonly SimulatedTrade[];
	readonly makerTouch: readonly SimulatedTrade[];
	readonly taker: readonly SimulatedTrade[];
	readonly nQuotedMaker: number;
	readonly nQuotedTaker: number;
	readonly trialCount: number;
	readonly calObs?: readonly CalibrationObservation[];
	readonly baselineMaker?: readonly SimulatedTrade[];
	readonly baselineTaker?: readonly SimulatedTrade[];
}) {
	const mk = computeEventClusteredTradeStats(inp.makerStrict, {
		executionMode: "maker_only",
		nQuoted: inp.nQuotedMaker,
		trialCount: inp.trialCount,
	});
	const mkT = computeEventClusteredTradeStats(inp.makerTouch, {
		executionMode: "maker_only",
		nQuoted: inp.nQuotedMaker,
		trialCount: inp.trialCount,
	});
	const tk = computeEventClusteredTradeStats(inp.taker, {
		executionMode: "taker_diagnostic",
		nQuoted: inp.nQuotedTaker,
		trialCount: inp.trialCount,
	});
	let cal: Record<string, unknown> | undefined;
	if (inp.calObs && inp.calObs.length >= 10) {
		const rep = evaluateFairValueCalibration(inp.calObs, {
			modelId: "crypto-distribution",
			modelSemver: "1.0.0",
			testedScope: "go1000-vrp-l2-shadow",
			notTested: "live L2 queue",
			trialCount: inp.trialCount,
		});
		const h = rep.splits.HOLDOUT;
		cal = {
			nEv: h.nEvents,
			mBr: h.modelBrier !== null ? r4(h.modelBrier) : null,
			mkBr: h.marketBrier !== null ? r4(h.marketBrier) : null,
			brT: h.brierEventTStat !== null ? r2(h.brierEventTStat) : null,
			mLL: h.modelLogLoss !== null ? r4(h.modelLogLoss) : null,
			mkLL: h.marketLogLoss !== null ? r4(h.marketLogLoss) : null,
			llT: h.logLossEventTStat !== null ? r2(h.logLossEventTStat) : null,
			ece: h.eceModel !== null ? r4(h.eceModel) : null,
			ovlp: rep.overlapCount,
		};
	}
	return {
		...(cal ? { cal } : {}),
		mk: mk,
		mkTouch: {
			nF: mkT.nFilled,
			nEv: mkT.nEvents,
			net: mkT.netPnlUsd,
			roi: mkT.roiPct,
			t: mkT.tStat,
		},
		tk: tk,
		...(inp.baselineMaker
			? { mkDelta: computePairedEventDelta(inp.makerStrict, inp.baselineMaker) }
			: {}),
		...(inp.baselineTaker
			? { tkDelta: computePairedEventDelta(inp.taker, inp.baselineTaker) }
			: {}),
	};
}

function compactStatsForResult(s: EventClusteredTradeStats) {
	return {
		nQ: s.nQuoted,
		nF: s.nFilled,
		fPct: s.fillRatePct,
		nEv: s.nEvents,
		net: s.netPnlUsd,
		rawNet: s.rawNetPnlUsd,
		roi: s.roiPct,
		wr: s.winRatePct,
		avgP: s.avgFillPrice,
		avgMp: s.avgModelProb,
		t: s.tStat,
		tB: s.tBonf,
		pass: s.passesTBonf,
		ex3: s.exTop3
			? { net: s.exTop3.netPnlUsd, roi: s.exTop3.roiPct, t: s.exTop3.tStat }
			: null,
		h1: s.h1NetPnlUsd,
		h2: s.h2NetPnlUsd,
		dd: s.maxDrawdownUsd,
		n95: s.n95,
		nZ2: s.nStarZ2,
		t1: s.avgMarkout.t1,
		t2: s.avgMarkout.t2,
		t3: s.avgMarkout.t3,
		t4: s.avgMarkout.t4,
		t5: s.avgMarkout.t5,
		m60: s.avgMarkout.m60,
		mNet: s.avgMarkout.net,
		idErr: s.avgMarkout.maxIdentityErr,
		m60Pct: s.avgMarkout.hasRealM60Pct,
	};
}

async function runHistoricalDailyOos(
	opts: CliArgs,
): Promise<Record<string, unknown>> {
	const startedMs = Date.now();
	softDeadlineMs = startedMs + opts.softDeadlineSec * 1000;
	const nowMs = Date.now();
	const errs: Record<string, number> = {
		gamma: 0,
		binance: 0,
		binanceFapi: 0,
		deribitFutures: 0,
		deribitHist: 0,
		dataApi: 0,
	};
	const recErr = (k: keyof typeof errs) => () => {
		errs[k] = (errs[k] ?? 0) + 1;
	};

	const targetPerSeries = Math.ceil(opts.maxEvents / 2);
	const rawBySeries = new Map<number, unknown[]>();
	for (const sid of [BTC_DAILY_SERIES_ID, ETH_DAILY_SERIES_ID]) {
		const collected: unknown[] = [];
		let off = 0;
		while (collected.length < targetPerSeries && off < targetPerSeries * 3) {
			const lim = Math.min(
				100,
				Math.max(10, targetPerSeries - collected.length),
			);
			const page = await fetchJson<unknown[]>(
				`${GAMMA_API}/events?closed=true&series_id=${sid}&limit=${lim}&offset=${off}&order=endDate&ascending=false`,
				recErr("gamma"),
			);
			if (!Array.isArray(page) || page.length === 0) break;
			collected.push(...page);
			if (page.length < lim) break;
			off += page.length;
		}
		rawBySeries.set(sid, collected);
	}
	const btcArr = rawBySeries.get(BTC_DAILY_SERIES_ID) ?? [];
	const ethArr = rawBySeries.get(ETH_DAILY_SERIES_ID) ?? [];
	const events: unknown[] = [];
	for (
		let i = 0;
		i < Math.max(btcArr.length, ethArr.length) &&
		events.length < opts.maxEvents;
		i += 1
	) {
		if (i < btcArr.length) events.push(btcArr[i]);
		if (events.length < opts.maxEvents && i < ethArr.length)
			events.push(ethArr[i]);
	}

	const rawMarkets: HistoricalDailyMarket[] = [];
	const seenM = new Set<string>();
	let minEndMs = Number.POSITIVE_INFINITY;
	let maxEndMs = Number.NEGATIVE_INFINITY;
	for (const rawEv of events) {
		const ev = rawEv as Record<string, unknown>;
		const eventId = String(ev.id ?? "");
		const mkts = Array.isArray(ev.markets) ? ev.markets : [];
		if (!eventId || mkts.length === 0) continue;
		for (const rawM of mkts) {
			const m = rawM as Record<string, unknown>;
			const spec = parseBtcEthDailyAboveTitle(
				String(m.question ?? m.title ?? ""),
			);
			if (!spec) continue;
			const endMs = Date.parse(String(m.endDate ?? ev.endDate ?? ""));
			if (!Number.isFinite(endMs) || endMs > nowMs - HOUR_MS) continue;
			const outcomes = parseStrList(m.outcomes);
			if (outcomes.length < 2 || outcomes[0]?.trim().toLowerCase() !== "yes")
				continue;
			const tokens = parseStrList(m.clobTokenIds);
			const prices = parseStrList(m.outcomePrices).map(Number);
			if (tokens.length < 2 || prices.length < 2) continue;
			const p0 = prices[0] ?? 0.5;
			const p1 = prices[1] ?? 0.5;
			if (!(p0 >= 0.99 && p1 <= 0.01) && !(p1 >= 0.99 && p0 <= 0.01)) continue;
			const mid = String(m.conditionId ?? m.id ?? "");
			if (!mid || !tokens[0] || seenM.has(mid)) continue;
			seenM.add(mid);
			if (endMs < minEndMs) minEndMs = endMs;
			if (endMs > maxEndMs) maxEndMs = endMs;
			rawMarkets.push({
				eventId,
				marketId: mid,
				symbol: spec.symbol,
				strike: spec.strike,
				direction: spec.direction,
				endMs,
				asOf12hMs: endMs - 12 * HOUR_MS,
				asOf2hMs: endMs - 2 * HOUR_MS,
				yesTokenId: tokens[0],
				outcome: p0 >= 0.99 ? 1 : 0,
				fd: parseFeeDescriptor(m.feeSchedule),
			});
		}
	}

	const k5BySym = new Map<"BTCUSDT" | "ETHUSDT", Kline[]>();
	const rvBySym = new Map<"BTCUSDT" | "ETHUSDT", HourlyRealizedVarianceBar[]>();
	const bnFundBySym = new Map<"BTCUSDT" | "ETHUSDT", BinanceFundingRow[]>();
	const bnPremBySym = new Map<"BTCUSDT" | "ETHUSDT", BinancePremiumBar[]>();
	const dbFundBySym = new Map<"BTCUSDT" | "ETHUSDT", DeribitFundingRow[]>();
	const dbPerpBySym = new Map<"BTCUSDT" | "ETHUSDT", DeribitHourlyBar[]>();
	const dbIndexBySym = new Map<"BTCUSDT" | "ETHUSDT", Map<number, number>>();
	const dbQuartersBySym = new Map<
		"BTCUSDT" | "ETHUSDT",
		DeribitQuarterlySeries[]
	>();
	let bnFapiStatus = "empty";

	if (rawMarkets.length > 0 && Number.isFinite(minEndMs)) {
		const syms = [...new Set(rawMarkets.map((r) => r.symbol))];
		const rStart = minEndMs - 31 * DAY_MS;
		const cStart = minEndMs - 3 * DAY_MS;
		const fStatuses: string[] = [];
		await Promise.all(
			syms.map(async (sym) => {
				const ccy: "BTC" | "ETH" = sym === "BTCUSDT" ? "BTC" : "ETH";
				const qSpecs = listDeribitQuarterlyFutures(ccy, cStart, maxEndMs);
				const [k5, bnF, bnP, dbF, dbPerp, ...qBars] = await Promise.all([
					fetchBinanceKlinesRange(
						sym,
						"5m",
						rStart,
						maxEndMs,
						recErr("binance"),
						220,
					),
					fetchBinanceFundingRange(
						sym,
						cStart,
						maxEndMs,
						recErr("binanceFapi"),
					),
					fetchBinancePremiumRange(
						sym,
						cStart,
						maxEndMs,
						recErr("binanceFapi"),
					),
					fetchDeribitFundingRange(
						ccy,
						cStart,
						maxEndMs,
						recErr("deribitFutures"),
					),
					fetchDeribitTvHourlyRange(
						`${ccy}-PERPETUAL`,
						cStart,
						maxEndMs,
						recErr("deribitFutures"),
					),
					...qSpecs.map((q) =>
						fetchDeribitTvHourlyRange(
							q.instrumentName,
							cStart,
							maxEndMs,
							recErr("deribitFutures"),
						),
					),
				]);
				k5BySym.set(sym, k5);
				rvBySym.set(sym, aggregateKlinesToHourlyRv(k5));
				bnFundBySym.set(sym, bnF.rows);
				bnPremBySym.set(sym, bnP.bars);
				fStatuses.push(`${ccy}:${bnF.status}/${bnP.status}`);
				dbFundBySym.set(sym, dbF);
				dbPerpBySym.set(sym, dbPerp);
				dbIndexBySym.set(sym, new Map(dbF.map((r) => [r.tsMs, r.indexPrice])));
				dbQuartersBySym.set(
					sym,
					qSpecs.map((q, idx) => ({
						instrumentName: q.instrumentName,
						expiryMs: q.expiryMs,
						bars: qBars[idx] ?? [],
					})),
				);
			}),
		);
		bnFapiStatus = fStatuses.join(",");
	}

	// Build causal state at both T-12h and T-2h per market.
	interface DailyCand {
		readonly m: HistoricalDailyMarket;
		readonly absLogM: number;
		readonly spot12: number;
		readonly spot12Ms: number;
		readonly s1h7_12: number;
		readonly s1h24_12: number;
		readonly rvSlice12: readonly HourlyRealizedVarianceBar[];
		readonly prof12: DiurnalVarianceProfile;
		readonly carry12: CarryFeatures;
		readonly spot2: number;
		readonly spot2Ms: number;
		readonly s1h7_2: number;
		readonly s1h24_2: number;
		readonly rvSlice2: readonly HourlyRealizedVarianceBar[];
		readonly prof2: DiurnalVarianceProfile;
		readonly carry2: CarryFeatures;
		readonly naiveCarryScore12: number;
	}
	const profileCache = new Map<string, DiurnalVarianceProfile>();
	const getProfile = (
		sym: "BTCUSDT" | "ETHUSDT",
		asOfMs: number,
		rv: readonly HourlyRealizedVarianceBar[],
	) => {
		const dayKey = `${sym}:${Math.floor(asOfMs / DAY_MS)}`;
		const cached = profileCache.get(dayKey);
		if (cached) return cached;
		const winStart = asOfMs - 30 * DAY_MS;
		const hIdx = causalLastIdx(rv, asOfMs, (h) => h.hourStartMs + HOUR_MS);
		const samples: HourlyVarianceSample[] = [];
		for (let j = Math.max(0, hIdx - 720); j <= hIdx; j += 1) {
			const h = rv[j];
			if (!h || h.hourStartMs < winStart) continue;
			samples.push({ hourStartMs: h.hourStartMs, variance: h.rvSumSq });
		}
		const p = buildCausalDiurnalVarianceProfile(samples, asOfMs);
		profileCache.set(dayKey, p);
		return p;
	};

	const byEvent = new Map<string, DailyCand[]>();
	for (const m of rawMarkets) {
		const k5 = k5BySym.get(m.symbol) ?? [];
		const rvAll = rvBySym.get(m.symbol) ?? [];
		const i12 = causalLastIdx(k5, m.asOf12hMs, (b) => b.closeMs);
		const i2 = causalLastIdx(k5, m.asOf2hMs, (b) => b.closeMs);
		if (i12 < 0 || i2 < 0) continue;
		const b12 = k5[i12] as Kline;
		const b2 = k5[i2] as Kline;
		if (
			m.asOf12hMs - b12.closeMs > 4 * HOUR_MS ||
			m.asOf2hMs - b2.closeMs > 4 * HOUR_MS
		)
			continue;
		const h12 = causalLastIdx(
			rvAll,
			m.asOf12hMs,
			(h) => h.hourStartMs + HOUR_MS,
		);
		const h2 = causalLastIdx(rvAll, m.asOf2hMs, (h) => h.hourStartMs + HOUR_MS);
		if (h12 < 12 || h2 < 12) continue;
		const rvSlice12 = rvAll.slice(Math.max(0, h12 - 167), h12 + 1);
		const rvSlice2 = rvAll.slice(Math.max(0, h2 - 167), h2 + 1);
		const s1h7_12 = hourlyCloseVolFromRvBars(rvAll, h12) ?? 0.6;
		const s1h24_12 =
			hourlyCloseVolFromRvBars(
				rvAll.slice(Math.max(0, h12 - 25), h12 + 1),
				Math.min(25, h12),
			) ?? s1h7_12;
		const s1h7_2 = hourlyCloseVolFromRvBars(rvAll, h2) ?? s1h7_12;
		const s1h24_2 =
			hourlyCloseVolFromRvBars(
				rvAll.slice(Math.max(0, h2 - 25), h2 + 1),
				Math.min(25, h2),
			) ?? s1h7_2;

		const carry12 = buildCarryFeaturesAt({
			spot: b12.close,
			asOfMs: m.asOf12hMs,
			expiryAtMs: m.endMs,
			dbIndexMap: dbIndexBySym.get(m.symbol) ?? new Map(),
			dbQuarterlies: dbQuartersBySym.get(m.symbol) ?? [],
			dbPerpBars: dbPerpBySym.get(m.symbol) ?? [],
			dbFunding: dbFundBySym.get(m.symbol) ?? [],
			bnFunding: bnFundBySym.get(m.symbol) ?? [],
			bnPremium: bnPremBySym.get(m.symbol) ?? [],
			spotObsMs: b12.closeMs,
		});
		const carry2 = buildCarryFeaturesAt({
			spot: b2.close,
			asOfMs: m.asOf2hMs,
			expiryAtMs: m.endMs,
			dbIndexMap: dbIndexBySym.get(m.symbol) ?? new Map(),
			dbQuarterlies: dbQuartersBySym.get(m.symbol) ?? [],
			dbPerpBars: dbPerpBySym.get(m.symbol) ?? [],
			dbFunding: dbFundBySym.get(m.symbol) ?? [],
			bnFunding: bnFundBySym.get(m.symbol) ?? [],
			bnPremium: bnPremBySym.get(m.symbol) ?? [],
			spotObsMs: b2.closeMs,
		});
		const pYes12 = digitalAboveProb(
			b12.close,
			m.strike,
			s1h7_12,
			(12 * HOUR_MS) / MS_PER_YEAR,
			m.direction,
			false,
		);
		const arr = byEvent.get(m.eventId) ?? [];
		arr.push({
			m,
			absLogM: Math.abs(Math.log(m.strike / b12.close)),
			spot12: b12.close,
			spot12Ms: b12.closeMs,
			s1h7_12,
			s1h24_12,
			rvSlice12,
			prof12: getProfile(m.symbol, m.asOf12hMs, rvAll),
			carry12,
			spot2: b2.close,
			spot2Ms: b2.closeMs,
			s1h7_2,
			s1h24_2,
			rvSlice2,
			prof2: getProfile(m.symbol, m.asOf2hMs, rvAll),
			carry2,
			naiveCarryScore12: Math.max(pYes12, 1 - pYes12),
		});
		byEvent.set(m.eventId, arr);
	}

	// Strictly causal market selection (zero outcome look-ahead!): 2 near-ATM + 3 carry (>=0.88).
	const selected: DailyCand[] = [];
	for (const list of byEvent.values()) {
		const picked = new Set<string>();
		const atm = [...list].sort((a, b) => a.absLogM - b.absLogM).slice(0, 2);
		for (const c of atm) {
			picked.add(c.m.marketId);
			selected.push(c);
		}
		const carryC = list
			.filter((c) => !picked.has(c.m.marketId) && c.naiveCarryScore12 >= 0.88)
			.sort((a, b) => a.absLogM - b.absLogM)
			.slice(0, 3);
		for (const c of carryC) selected.push(c);
	}

	// Assign chronological event-grouped DEV/VAL/HOLDOUT splits BEFORE any fitting!
	const splitInput: CalibrationObservation[] = selected.map((c) => ({
		eventId: c.m.eventId,
		marketId: c.m.marketId,
		eventEndMs: c.m.endMs,
		modelProb: 0.5,
		marketProb: 0.5,
		outcome: c.m.outcome,
	}));
	const { assigned, overlapCount } = assignChronologicalEventSplits(splitInput);
	const splitByEvent = new Map<string, "DEV" | "VAL" | "HOLDOUT">();
	for (const a of assigned) splitByEvent.set(a.eventId, a.split);

	// Deduplicate PIT Deribit option-trade snapshots for T-12h and T-2h.
	const snapMap = new Map<
		string,
		{
			ccy: "BTC" | "ETH";
			asOfMs: number;
			maxEndMs: number;
			datedCarry: number | null;
		}
	>();
	for (const c of selected) {
		const ccy: "BTC" | "ETH" = c.m.symbol === "BTCUSDT" ? "BTC" : "ETH";
		for (const [asOfMs, dc] of [
			[c.m.asOf12hMs, c.carry12.datedCarryAnn],
			[c.m.asOf2hMs, c.carry2.datedCarryAnn],
		] as const) {
			const k = `${ccy}:${asOfMs}`;
			const prev = snapMap.get(k);
			if (!prev)
				snapMap.set(k, { ccy, asOfMs, maxEndMs: c.m.endMs, datedCarry: dc });
			else {
				if (c.m.endMs > prev.maxEndMs) prev.maxEndMs = c.m.endMs;
				if (prev.datedCarry === null && dc !== null) prev.datedCarry = dc;
			}
		}
	}
	const pitSnaps = new Map<string, PitSviExpiry[]>();
	await mapPool([...snapMap.entries()], 4, async ([k, s]) => {
		pitSnaps.set(
			k,
			await fetchDeribitPitSviSnapshot(
				s.ccy,
				s.asOfMs,
				s.maxEndMs,
				s.datedCarry,
				recErr("deribitHist"),
			),
		);
	});

	// Compute DEV-only sviVrpRatioDev (strictly zero VAL/HOLDOUT leakage).
	const devRatios: number[] = [];
	const devEvSet = new Set<string>();
	for (const c of selected) {
		if (splitByEvent.get(c.m.eventId) !== "DEV") continue;
		const ccy: "BTC" | "ETH" = c.m.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const slices = toForwardSlices(
			pitSnaps.get(`${ccy}:${c.m.asOf12hMs}`) ?? [],
		);
		const est = evaluateCryptoRvSviTotalVarEnsemble(
			{
				direction: c.m.direction,
				strike: c.m.strike,
				spot: c.spot12,
				spotObservedAtMs: c.spot12Ms,
				forward: c.carry12.forwardRn,
				hourlyRv: c.rvSlice12,
				rvObservedAtMs: c.spot12Ms,
				sviSlices: slices,
				expiryAtMs: c.m.endMs,
				asOfMs: c.m.asOf12hMs,
				diurnalProfile: c.prof12,
			},
			{
				...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
				maxSpotAgeMs: 4 * HOUR_MS,
				maxSigmaAgeMs: 4 * HOUR_MS,
				maxSviAgeMs: 6 * HOUR_MS,
				requireSvi: false,
			},
		);
		if (!est.ok) continue;
		const rvW = est.diagnostics.rvW;
		const sviW = est.diagnostics.sviW;
		if (
			typeof rvW === "number" &&
			rvW > 0 &&
			typeof sviW === "number" &&
			sviW > 0
		) {
			devRatios.push(rvW / sviW);
			devEvSet.add(c.m.eventId);
		}
	}
	const rawVrpMed = devEvSet.size >= 20 ? median(devRatios) : null;
	const sviVrpRatioDev =
		rawVrpMed !== null
			? Math.max(0.35, Math.min(1.25, rawVrpMed))
			: FROZEN_DEV_VRP_RATIO;

	// Fetch /v2/trades once per selected market (+ causal prices-history fallback for mid).
	let truncatedCount = 0;
	let tapeCovers12h = 0;
	let tapeCovers2h = 0;
	const tradeMap = new Map<
		string,
		{ prints: TradePrint[]; mid12Fb: number | null; mid2Fb: number | null }
	>();
	await mapPool(selected, 5, async (c) => {
		const tr = await fetchConditionTradesAsc(
			c.m.marketId,
			c.m.yesTokenId,
			500,
			recErr("dataApi"),
		);
		if (tr.truncated) truncatedCount += 1;
		const firstTs = tr.prints[0]?.tsMs ?? Number.POSITIVE_INFINITY;
		if (firstTs <= c.m.asOf12hMs + 5 * 60_000) tapeCovers12h += 1;
		if (firstTs <= c.m.asOf2hMs + 5 * 60_000) tapeCovers2h += 1;
		const mid12 = pickCausalMid(tr.prints, c.m.asOf12hMs, 4 * HOUR_MS);
		const mid2 = pickCausalMid(tr.prints, c.m.asOf2hMs, 4 * HOUR_MS);
		const [mid12Fb, mid2Fb] = await Promise.all([
			mid12 === null
				? fetchCausalPriceHistoryFallback(
						c.m.yesTokenId,
						c.m.asOf12hMs,
						recErr("dataApi"),
					)
				: Promise.resolve(mid12),
			mid2 === null
				? fetchCausalPriceHistoryFallback(
						c.m.yesTokenId,
						c.m.asOf2hMs,
						recErr("dataApi"),
					)
				: Promise.resolve(mid2),
		]);
		tradeMap.set(c.m.marketId, { prints: tr.prints, mid12Fb, mid2Fb });
	});

	type Bucket = {
		mkS: SimulatedTrade[];
		mkT: SimulatedTrade[];
		tk: SimulatedTrade[];
		nQM: number;
		nQT: number;
		cal: CalibrationObservation[];
	};
	const mkBucket = (): Bucket => ({
		mkS: [],
		mkT: [],
		tk: [],
		nQM: 0,
		nQT: 0,
		cal: [],
	});
	const variants: readonly DigitalVariantName[] = [
		"naive_hv_baseline",
		"pr1004_fwd_vrp_rn",
		"pr1004_fwd_funding_vrp",
	];
	const carry12B = Object.fromEntries(
		variants.map((v) => [v, mkBucket()]),
	) as Record<DigitalVariantName, Bucket>;
	const mid12B = Object.fromEntries(
		variants.map((v) => [v, mkBucket()]),
	) as Record<DigitalVariantName, Bucket>;
	const carry2B = Object.fromEntries(
		variants.map((v) => [v, mkBucket()]),
	) as Record<DigitalVariantName, Bucket>;
	const sviPathCounts: Record<string, number> = {};

	const runWindow = (
		c: DailyCand,
		asOfMs: number,
		midYes: number,
		printsYes: readonly TradePrint[],
		spot: number,
		spotMs: number,
		s1h7: number,
		s1h24: number,
		rvSlice: readonly HourlyRealizedVarianceBar[],
		prof: DiurnalVarianceProfile,
		carry: CarryFeatures,
		is2h: boolean,
	) => {
		const ccy: "BTC" | "ETH" = c.m.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const fwdSlices = toForwardSlices(pitSnaps.get(`${ccy}:${asOfMs}`) ?? []);
		const tYr = (c.m.endMs - asOfMs) / MS_PER_YEAR;
		const isNoFav = midYes < 0.5;
		const midFav = isNoFav ? 1 - midYes : midYes;
		const printsFav = isNoFav ? flipPrintsToNo(printsYes) : printsYes;
		const outcomeFav: 0 | 1 = isNoFav
			? c.m.outcome === 0
				? 1
				: 0
			: c.m.outcome;
		const outcomeSide: "YES" | "NO" = isNoFav ? "NO" : "YES";
		const isHoldout = splitByEvent.get(c.m.eventId) === "HOLDOUT";
		const inCarry = midFav >= 0.94 && midFav <= 0.995;
		const inMid = midFav >= 0.05 && midFav < 0.94;

		const pNaiveYes = digitalAboveProb(
			spot,
			c.m.strike,
			s1h7,
			tYr,
			c.m.direction,
			false,
		);
		const pNaiveFav = priceNaiveHvForOutcome({
			spot,
			strike: c.m.strike,
			direction: c.m.direction,
			isNo: isNoFav,
			tRemYears: tYr,
			sigma1h7d: s1h7,
			sigma1h24h: s1h24,
		});
		const pV7 = pricePr1004Digital({
			variant: "pr1004_fwd_vrp_rn",
			direction: c.m.direction,
			strike: c.m.strike,
			spot,
			spotObservedAtMs: spotMs,
			hourlyRv: rvSlice,
			rvObservedAtMs: spotMs,
			sviSlices: fwdSlices,
			expiryAtMs: c.m.endMs,
			asOfMs,
			diurnalProfile: prof,
			carry,
			sviVrpScale: sviVrpRatioDev,
		});
		const pV8 = pricePr1004Digital({
			variant: "pr1004_fwd_funding_vrp",
			direction: c.m.direction,
			strike: c.m.strike,
			spot,
			spotObservedAtMs: spotMs,
			hourlyRv: rvSlice,
			rvObservedAtMs: spotMs,
			sviSlices: fwdSlices,
			expiryAtMs: c.m.endMs,
			asOfMs,
			diurnalProfile: prof,
			carry,
			sviVrpScale: sviVrpRatioDev,
		});
		if (pV7) {
			const pk = `${is2h ? "2h" : "12h"}:${pV7.sviPath}`;
			sviPathCounts[pk] = (sviPathCounts[pk] ?? 0) + 1;
		}
		const wrap = (pY: number) => clampProb(isNoFav ? 1 - pY : pY);
		const probsFav: Record<DigitalVariantName, number | null> = {
			naive_hv_baseline: pNaiveFav,
			pr1004_fwd_vrp_rn: pV7 ? wrap(pV7.probYes) : null,
			pr1004_fwd_funding_vrp: pV8 ? wrap(pV8.probYes) : null,
		};
		const probsYes: Record<DigitalVariantName, number | null> = {
			naive_hv_baseline: pNaiveYes,
			pr1004_fwd_vrp_rn: pV7 ? pV7.probYes : null,
			pr1004_fwd_funding_vrp: pV8 ? pV8.probYes : null,
		};

		for (const v of variants) {
			const mpFav = probsFav[v];
			const mpYes = probsYes[v];
			if (mpFav === null || mpYes === null) continue;
			if (!is2h) {
				carry12B[v].cal.push({
					eventId: c.m.eventId,
					marketId: c.m.marketId,
					eventEndMs: c.m.endMs,
					modelProb: mpYes,
					marketProb: midYes,
					outcome: c.m.outcome,
					feeDescriptor: c.m.fd,
				});
			}
			// Trade evaluation strictly on HOLDOUT (0 overlap with DEV VRP fit!).
			if (!isHoldout) continue;
			const target = is2h
				? inCarry
					? carry2B[v]
					: null
				: inCarry
					? carry12B[v]
					: inMid
						? mid12B[v]
						: null;
			if (!target) continue;
			const isCarryBand = inCarry;
			const mkOffset = isCarryBand ? 0.005 : 0.01;
			const minEdge = isCarryBand ? 0.005 : 0.03;
			const maxPx = isCarryBand ? 0.995 : 0.95;
			const minPx = isCarryBand ? 0.95 : 0.05;
			const msRes = simulatePassiveMakerFill({
				eventId: c.m.eventId,
				marketId: c.m.marketId,
				eventEndMs: c.m.endMs,
				symbol: c.m.symbol,
				outcomeSide,
				asOfMs,
				midAtDecision: midFav,
				modelProb: mpFav,
				settlementOutcome: outcomeFav,
				prints: printsFav,
				makerOffset: mkOffset,
				minEdge,
				minPrice: minPx,
				maxPrice: maxPx,
				strictThrough: true,
			});
			const mtRes = simulatePassiveMakerFill({
				eventId: c.m.eventId,
				marketId: c.m.marketId,
				eventEndMs: c.m.endMs,
				symbol: c.m.symbol,
				outcomeSide,
				asOfMs,
				midAtDecision: midFav,
				modelProb: mpFav,
				settlementOutcome: outcomeFav,
				prints: printsFav,
				makerOffset: mkOffset,
				minEdge,
				minPrice: minPx,
				maxPrice: maxPx,
				strictThrough: false,
			});
			const tkRes = simulateDiagnosticTakerFill({
				eventId: c.m.eventId,
				marketId: c.m.marketId,
				eventEndMs: c.m.endMs,
				symbol: c.m.symbol,
				outcomeSide,
				asOfMs,
				midAtDecision: midFav,
				modelProb: mpFav,
				settlementOutcome: outcomeFav,
				prints: printsFav,
				halfSpreadPenalty: mkOffset,
				minEdge,
				fd: c.m.fd,
				minPrice: minPx,
				maxPrice: maxPx,
			});
			if (msRes.quoted) target.nQM += 1;
			if (msRes.trade) target.mkS.push(msRes.trade);
			if (mtRes.trade) target.mkT.push(mtRes.trade);
			if (tkRes.quoted) target.nQT += 1;
			if (tkRes.trade) target.tk.push(tkRes.trade);
		}
	};

	for (const c of selected) {
		const tm = tradeMap.get(c.m.marketId);
		if (!tm) continue;
		if (tm.mid12Fb !== null) {
			runWindow(
				c,
				c.m.asOf12hMs,
				tm.mid12Fb,
				tm.prints,
				c.spot12,
				c.spot12Ms,
				c.s1h7_12,
				c.s1h24_12,
				c.rvSlice12,
				c.prof12,
				c.carry12,
				false,
			);
		}
		if (tm.mid2Fb !== null) {
			runWindow(
				c,
				c.m.asOf2hMs,
				tm.mid2Fb,
				tm.prints,
				c.spot2,
				c.spot2Ms,
				c.s1h7_2,
				c.s1h24_2,
				c.rvSlice2,
				c.prof2,
				c.carry2,
				true,
			);
		}
	}

	// Cumulative trial count: 11 prior story.5074 trials + 12 prior spike.5050 trials + 6 new variants = 29 (in-run=6).
	const trialCountCum = 29;
	const packBucket = (
		bMap: Record<DigitalVariantName, Bucket>,
		withCal: boolean,
	) => {
		const out: Record<string, unknown> = {};
		const baseM = bMap.naive_hv_baseline.mkS;
		const baseT = bMap.naive_hv_baseline.tk;
		for (const v of variants) {
			const b = bMap[v];
			const full = summarizeVariantPair({
				makerStrict: b.mkS,
				makerTouch: b.mkT,
				taker: b.tk,
				nQuotedMaker: b.nQM,
				nQuotedTaker: b.nQT,
				trialCount: trialCountCum,
				...(withCal ? { calObs: b.cal } : {}),
				...(v !== "naive_hv_baseline"
					? { baselineMaker: baseM, baselineTaker: baseT }
					: {}),
			});
			out[v] = {
				...(full.cal ? { cal: full.cal } : {}),
				mk: compactStatsForResult(full.mk),
				mkT: full.mkTouch,
				tk: compactStatsForResult(full.tk),
				...(full.mkDelta ? { mkD: full.mkDelta } : {}),
				...(full.tkDelta ? { tkD: full.tkDelta } : {}),
			};
		}
		return out;
	};

	const primaryStats = computeEventClusteredTradeStats(
		carry12B.pr1004_fwd_vrp_rn.mkS,
		{
			executionMode: "maker_only",
			nQuoted: carry12B.pr1004_fwd_vrp_rn.nQM,
			trialCount: trialCountCum,
		},
	);
	const splitCounts = { DEV: 0, VAL: 0, HOLDOUT: 0 };
	for (const s of splitByEvent.values()) splitCounts[s] += 1;

	return {
		mode: "historical-oos",
		family: "daily",
		primaryExecution: MAKER_PRIMARY_LABEL,
		takerFlag: TAKER_DIAGNOSTIC_FLAG,
		e0: E0_COUNTERPARTY_ECOLOGY,
		meta: {
			elapsedSec: r2((Date.now() - startedMs) / 1000),
			eventsScanned: events.length,
			selectedMarkets: selected.length,
			splitEvents: splitCounts,
			overlapCount,
			sviVrpRatioDev: r4(sviVrpRatioDev),
			bnFapiStatus,
			truncatedCount,
			tapeCovers12h,
			tapeCovers2h,
			sviPathCounts,
			trialAccounting: {
				inRun: 6,
				cumulative: trialCountCum,
				tBonfCum: r4(bonferroniTThreshold(trialCountCum, 2)),
			},
			errorsBySource: errs,
			httpStats,
		},
		t12hCarry95_995: packBucket(carry12B, true),
		t12hMid05_94: packBucket(mid12B, false),
		t2hCarry95_995: packBucket(carry2B, false),
		verdict: classifyGo1000VrpVerdict({
			makerStats: primaryStats,
			testedScope: `BTC/ETH daily-above HOLDOUT (${splitCounts.HOLDOUT} events, 0 overlap, DEV-only sviVrpRatioDev=${r4(sviVrpRatioDev)}, /v2/trades pessimistic prints, fd=0.01 taker)`,
			notTested:
				"Live L2 queue priority, >500-print truncated trades, Chainlink TWAP-60s basis, SOL/XRP SVI",
			reopenCondition:
				"Run forward paper shadow (>=50 settled events) with live CLOB L2 resting bids before capital consideration",
		}),
	};
}

async function runHistoricalBarrierOos(
	opts: CliArgs,
): Promise<Record<string, unknown>> {
	const startedMs = Date.now();
	softDeadlineMs = startedMs + opts.softDeadlineSec * 1000;
	const nowMs = Date.now();
	const errs: Record<string, number> = {
		gamma: 0,
		binance: 0,
		binance1m: 0,
		binanceFapi: 0,
		deribitFutures: 0,
		deribitHist: 0,
		dataApi: 0,
	};
	const recErr = (k: keyof typeof errs) => () => {
		errs[k] = (errs[k] ?? 0) + 1;
	};

	const seriesList = [
		{ sid: BTC_BARRIER_DAILY_SERIES_ID, isWeekly: false },
		{ sid: ETH_BARRIER_DAILY_SERIES_ID, isWeekly: false },
		{ sid: BTC_BARRIER_WEEKLY_SERIES_ID, isWeekly: true },
		{ sid: ETH_BARRIER_WEEKLY_SERIES_ID, isWeekly: true },
	];
	const targetPer = Math.ceil(opts.maxEvents / 4);
	const rawByS = new Map<number, Array<{ ev: unknown; isWeekly: boolean }>>();
	for (const { sid, isWeekly } of seriesList) {
		const collected: Array<{ ev: unknown; isWeekly: boolean }> = [];
		let off = 0;
		while (collected.length < targetPer && off < targetPer * 3) {
			const lim = Math.min(100, Math.max(10, targetPer - collected.length));
			const page = await fetchJson<unknown[]>(
				`${GAMMA_API}/events?closed=true&series_id=${sid}&limit=${lim}&offset=${off}&order=endDate&ascending=false`,
				recErr("gamma"),
			);
			if (!Array.isArray(page) || page.length === 0) break;
			for (const ev of page) collected.push({ ev, isWeekly });
			if (page.length < lim) break;
			off += page.length;
		}
		rawByS.set(sid, collected);
	}
	const arrs = seriesList.map((s) => rawByS.get(s.sid) ?? []);
	const maxLen = arrs.reduce((m, a) => Math.max(m, a.length), 0);
	const events: Array<{ ev: unknown; isWeekly: boolean }> = [];
	for (let i = 0; i < maxLen && events.length < opts.maxEvents; i += 1) {
		for (const a of arrs) {
			if (events.length >= opts.maxEvents) break;
			const it = a[i];
			if (it) events.push(it);
		}
	}

	interface RawBarrierMkt {
		readonly eventId: string;
		readonly marketId: string;
		readonly symbol: "BTCUSDT" | "ETHUSDT";
		readonly barrier: number;
		readonly touchDir: "up" | "down";
		readonly isWeekly: boolean;
		readonly windowStartMs: number;
		readonly endMs: number;
		readonly asOfMs: number;
		readonly yesTokenId: string;
		readonly outcome: 0 | 1;
		readonly fd: VenueFeeDescriptor;
	}
	const rawMkts: RawBarrierMkt[] = [];
	const seenM = new Set<string>();
	let minEndMs = Number.POSITIVE_INFINITY;
	let maxEndMs = Number.NEGATIVE_INFINITY;
	for (const { ev: rawEv, isWeekly } of events) {
		const ev = rawEv as Record<string, unknown>;
		const eventId = String(ev.id ?? "");
		const mkts = Array.isArray(ev.markets) ? ev.markets : [];
		if (!eventId || mkts.length === 0) continue;
		for (const rawM of mkts) {
			const m = rawM as Record<string, unknown>;
			const spec = parseBtcEthBarrierTitle(
				String(m.question ?? m.title ?? ""),
				String(m.groupItemTitle ?? ""),
			);
			if (!spec) continue;
			const endMs = Date.parse(String(m.endDate ?? ev.endDate ?? ""));
			if (!Number.isFinite(endMs) || endMs > nowMs - HOUR_MS) continue;
			const defWin = isWeekly ? endMs - 7 * DAY_MS : endMs - DAY_MS;
			const parsedStart = Date.parse(
				String(m.startDate ?? ev.startDate ?? m.createdAt ?? ""),
			);
			const minPlaus = isWeekly ? endMs - 14 * DAY_MS : endMs - 3 * DAY_MS;
			const windowStartMs =
				Number.isFinite(parsedStart) &&
				parsedStart >= minPlaus &&
				parsedStart <= endMs - 2 * HOUR_MS
					? Math.min(parsedStart, defWin)
					: defWin;
			const asOfMs = isWeekly ? endMs - 72 * HOUR_MS : endMs - 12 * HOUR_MS;
			if (asOfMs < defWin + 2 * HOUR_MS) continue;
			const outcomes = parseStrList(m.outcomes);
			if (outcomes.length < 2 || outcomes[0]?.trim().toLowerCase() !== "yes")
				continue;
			const tokens = parseStrList(m.clobTokenIds);
			const prices = parseStrList(m.outcomePrices).map(Number);
			if (tokens.length < 2 || prices.length < 2) continue;
			const p0 = prices[0] ?? 0.5;
			const p1 = prices[1] ?? 0.5;
			if (!(p0 >= 0.99 && p1 <= 0.01) && !(p1 >= 0.99 && p0 <= 0.01)) continue;
			const mid = String(m.conditionId ?? m.id ?? "");
			if (!mid || !tokens[0] || seenM.has(mid)) continue;
			seenM.add(mid);
			if (endMs < minEndMs) minEndMs = endMs;
			if (endMs > maxEndMs) maxEndMs = endMs;
			rawMkts.push({
				eventId,
				marketId: mid,
				symbol: spec.symbol,
				barrier: spec.barrier,
				touchDir: spec.touchDir,
				isWeekly,
				windowStartMs,
				endMs,
				asOfMs,
				yesTokenId: tokens[0],
				outcome: p0 >= 0.99 ? 1 : 0,
				fd: parseFeeDescriptor(m.feeSchedule),
			});
		}
	}

	const k5BySym = new Map<"BTCUSDT" | "ETHUSDT", Kline[]>();
	const rvBySym = new Map<"BTCUSDT" | "ETHUSDT", HourlyRealizedVarianceBar[]>();
	const bnFundBySym = new Map<"BTCUSDT" | "ETHUSDT", BinanceFundingRow[]>();
	const bnPremBySym = new Map<"BTCUSDT" | "ETHUSDT", BinancePremiumBar[]>();
	const dbFundBySym = new Map<"BTCUSDT" | "ETHUSDT", DeribitFundingRow[]>();
	const dbPerpBySym = new Map<"BTCUSDT" | "ETHUSDT", DeribitHourlyBar[]>();
	const dbIndexBySym = new Map<"BTCUSDT" | "ETHUSDT", Map<number, number>>();
	const dbQuartersBySym = new Map<
		"BTCUSDT" | "ETHUSDT",
		DeribitQuarterlySeries[]
	>();
	if (rawMkts.length > 0 && Number.isFinite(minEndMs)) {
		const syms = [...new Set(rawMkts.map((r) => r.symbol))];
		const rStart = minEndMs - 31 * DAY_MS;
		const cStart = minEndMs - 10 * DAY_MS;
		await Promise.all(
			syms.map(async (sym) => {
				const ccy: "BTC" | "ETH" = sym === "BTCUSDT" ? "BTC" : "ETH";
				const qSpecs = listDeribitQuarterlyFutures(ccy, cStart, maxEndMs);
				const [k5, bnF, bnP, dbF, dbPerp, ...qBars] = await Promise.all([
					fetchBinanceKlinesRange(
						sym,
						"5m",
						rStart,
						maxEndMs,
						recErr("binance"),
						220,
					),
					fetchBinanceFundingRange(
						sym,
						cStart,
						maxEndMs,
						recErr("binanceFapi"),
					),
					fetchBinancePremiumRange(
						sym,
						cStart,
						maxEndMs,
						recErr("binanceFapi"),
					),
					fetchDeribitFundingRange(
						ccy,
						cStart,
						maxEndMs,
						recErr("deribitFutures"),
					),
					fetchDeribitTvHourlyRange(
						`${ccy}-PERPETUAL`,
						cStart,
						maxEndMs,
						recErr("deribitFutures"),
					),
					...qSpecs.map((q) =>
						fetchDeribitTvHourlyRange(
							q.instrumentName,
							cStart,
							maxEndMs,
							recErr("deribitFutures"),
						),
					),
				]);
				k5BySym.set(sym, k5);
				rvBySym.set(sym, aggregateKlinesToHourlyRv(k5));
				bnFundBySym.set(sym, bnF.rows);
				bnPremBySym.set(sym, bnP.bars);
				dbFundBySym.set(sym, dbF);
				dbPerpBySym.set(sym, dbPerp);
				dbIndexBySym.set(sym, new Map(dbF.map((r) => [r.tsMs, r.indexPrice])));
				dbQuartersBySym.set(
					sym,
					qSpecs.map((q, idx) => ({
						instrumentName: q.instrumentName,
						expiryMs: q.expiryMs,
						bars: qBars[idx] ?? [],
					})),
				);
			}),
		);
	}

	let excludedTouched = 0;
	let excludedSub5m = 0;
	interface BarrierCand {
		readonly m: RawBarrierMkt;
		readonly absLogM: number;
		spot: number;
		spotMs: number;
		readonly s1h7: number;
		readonly s1h24: number;
		readonly rv7: number;
		readonly rv24: number;
		readonly trail7d: number;
		readonly prof: DiurnalVarianceProfile;
		readonly dMult: number;
		readonly carry: CarryFeatures;
		readonly touchTsMs: number | null;
	}
	const profileCache = new Map<string, DiurnalVarianceProfile>();
	const getProfile = (
		sym: "BTCUSDT" | "ETHUSDT",
		asOfMs: number,
		rv: readonly HourlyRealizedVarianceBar[],
	) => {
		const k = `${sym}:${Math.floor(asOfMs / DAY_MS)}`;
		const cached = profileCache.get(k);
		if (cached) return cached;
		const samples: HourlyVarianceSample[] = [];
		const hIdx = causalLastIdx(rv, asOfMs, (h) => h.hourStartMs + HOUR_MS);
		for (let j = Math.max(0, hIdx - 720); j <= hIdx; j += 1) {
			const h = rv[j];
			if (!h || h.hourStartMs < asOfMs - 30 * DAY_MS) continue;
			samples.push({ hourStartMs: h.hourStartMs, variance: h.rvSumSq });
		}
		const p = buildCausalDiurnalVarianceProfile(samples, asOfMs);
		profileCache.set(k, p);
		return p;
	};

	const byEvent = new Map<string, BarrierCand[]>();
	for (const m of rawMkts) {
		const k5 = k5BySym.get(m.symbol) ?? [];
		const rvAll = rvBySym.get(m.symbol) ?? [];
		const spotIdx = causalLastIdx(k5, m.asOfMs, (b) => b.closeMs);
		if (spotIdx < 0) continue;
		const spBar = k5[spotIdx] as Kline;
		if (m.asOfMs - spBar.closeMs > 4 * HOUR_MS) continue;
		const pre = isBarrierAlreadyTouched(
			{
				kind: "barrier",
				barrier: m.barrier,
				touchDir: m.touchDir,
				windowStartSec: Math.floor(m.windowStartMs / 1000),
			},
			spBar.close,
			k5,
			[],
			null,
			null,
			m.asOfMs,
		);
		if (pre.touched) {
			excludedTouched += 1;
			continue;
		}
		// Find future causal touch timestamp ONLY for taker diagnostic t_signal >= t_touch - 120s check.
		let touchTsMs: number | null = null;
		const fStart = findFirstBarAtOrAfter(k5, m.asOfMs + 1);
		for (let j = fStart; j < k5.length; j += 1) {
			const b = k5[j] as Kline;
			if (b.closeMs > m.endMs) break;
			if (m.touchDir === "up" ? b.high >= m.barrier : b.low <= m.barrier) {
				touchTsMs = b.openMs;
				break;
			}
		}
		const hIdx = causalLastIdx(rvAll, m.asOfMs, (h) => h.hourStartMs + HOUR_MS);
		if (hIdx < 12) continue;
		const slice7 = rvAll.slice(Math.max(0, hIdx - 167), hIdx + 1);
		const slice24 = slice7.slice(-24);
		const rv7 = computeRealizedVolFromHourlyRv(slice7);
		const rv24 = computeRealizedVolFromHourlyRv(slice24);
		if (!rv7 || !rv24) continue;
		const s1h7 = hourlyCloseVolFromRvBars(rvAll, hIdx) ?? rv7;
		const s1h24 =
			hourlyCloseVolFromRvBars(
				rvAll.slice(Math.max(0, hIdx - 25), hIdx + 1),
				Math.min(25, hIdx),
			) ?? s1h7;
		const lagBar = causalLastIdx(
			rvAll,
			m.asOfMs - 7 * DAY_MS,
			(h) => h.hourStartMs + HOUR_MS,
		);
		const lB = lagBar >= 0 ? rvAll[lagBar] : undefined;
		const trail7d =
			lB && lB.close > 0 && m.asOfMs - lB.closeMs > DAY_MS
				? clampAbs(
						Math.log(spBar.close / lB.close) /
							((m.asOfMs - lB.closeMs) / MS_PER_YEAR),
						1.5,
					)
				: 0;
		const prof = getProfile(m.symbol, m.asOfMs, rvAll);
		const dMult = computeDiurnalVarianceMultiplier(m.asOfMs, m.endMs, prof);
		const carry = buildCarryFeaturesAt({
			spot: spBar.close,
			asOfMs: m.asOfMs,
			expiryAtMs: m.endMs,
			dbIndexMap: dbIndexBySym.get(m.symbol) ?? new Map(),
			dbQuarterlies: dbQuartersBySym.get(m.symbol) ?? [],
			dbPerpBars: dbPerpBySym.get(m.symbol) ?? [],
			dbFunding: dbFundBySym.get(m.symbol) ?? [],
			bnFunding: bnFundBySym.get(m.symbol) ?? [],
			bnPremium: bnPremBySym.get(m.symbol) ?? [],
			spotObsMs: spBar.closeMs,
		});
		const arr = byEvent.get(m.eventId) ?? [];
		arr.push({
			m,
			absLogM: Math.abs(Math.log(m.barrier / spBar.close)),
			spot: spBar.close,
			spotMs: spBar.closeMs,
			s1h7,
			s1h24,
			rv7,
			rv24,
			trail7d,
			prof,
			dMult,
			carry,
			touchTsMs,
		});
		byEvent.set(m.eventId, arr);
	}

	// Causally select up to 4 pre-touch barriers/event (closest up/down + next 2).
	const selectedRaw: BarrierCand[] = [];
	for (const list of byEvent.values()) {
		list.sort((a, b) => a.absLogM - b.absLogM);
		const picked: BarrierCand[] = [];
		const used = new Set<string>();
		for (const dir of ["up", "down"] as const) {
			const hit = list.find(
				(c) => c.m.touchDir === dir && !used.has(c.m.marketId),
			);
			if (hit) {
				picked.push(hit);
				used.add(hit.m.marketId);
			}
		}
		for (const c of list) {
			if (picked.length >= 4) break;
			if (!used.has(c.m.marketId)) {
				picked.push(c);
				used.add(c.m.marketId);
			}
		}
		selectedRaw.push(...picked);
	}

	// Sub-5m causal Binance 1m touch scan in [asOfMs - 10m, asOfMs].
	const keys1m = new Map<
		string,
		{ sym: "BTCUSDT" | "ETHUSDT"; asOfMs: number }
	>();
	for (const c of selectedRaw) {
		const k = `${c.m.symbol}:${c.m.asOfMs}`;
		if (!keys1m.has(k)) keys1m.set(k, { sym: c.m.symbol, asOfMs: c.m.asOfMs });
	}
	const bars1m = new Map<string, Kline[]>();
	await mapPool([...keys1m.entries()], 5, async ([k, v]) => {
		bars1m.set(
			k,
			await fetchBinanceKlinesRange(
				v.sym,
				"1m",
				v.asOfMs - 10 * 60_000,
				v.asOfMs,
				recErr("binance1m"),
				1,
			),
		);
	});
	const selected: BarrierCand[] = [];
	for (const c of selectedRaw) {
		const b1 = bars1m.get(`${c.m.symbol}:${c.m.asOfMs}`) ?? [];
		const last1 = b1.at(-1);
		if (last1) {
			c.spot = last1.close;
			c.spotMs = last1.closeMs;
		}
		const check = isBarrierAlreadyTouched(
			{
				kind: "barrier",
				barrier: c.m.barrier,
				touchDir: c.m.touchDir,
				windowStartSec: Math.floor(c.m.windowStartMs / 1000),
			},
			c.spot,
			[],
			b1,
			null,
			null,
			c.m.asOfMs,
		);
		if (check.touched) {
			excludedSub5m += 1;
			continue;
		}
		selected.push(c);
	}

	const splitIn: CalibrationObservation[] = selected.map((c) => ({
		eventId: c.m.eventId,
		marketId: c.m.marketId,
		eventEndMs: c.m.endMs,
		modelProb: 0.5,
		marketProb: 0.5,
		outcome: c.m.outcome,
	}));
	const { assigned, overlapCount } = assignChronologicalEventSplits(splitIn);
	const splitByEvent = new Map<string, "DEV" | "VAL" | "HOLDOUT">();
	for (const a of assigned) splitByEvent.set(a.eventId, a.split);

	const snapMap = new Map<
		string,
		{ ccy: "BTC" | "ETH"; asOfMs: number; maxEndMs: number; dc: number | null }
	>();
	for (const c of selected) {
		const ccy: "BTC" | "ETH" = c.m.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const k = `${ccy}:${c.m.asOfMs}`;
		const prev = snapMap.get(k);
		if (!prev)
			snapMap.set(k, {
				ccy,
				asOfMs: c.m.asOfMs,
				maxEndMs: c.m.endMs,
				dc: c.carry.datedCarryAnn,
			});
		else if (c.m.endMs > prev.maxEndMs) prev.maxEndMs = c.m.endMs;
	}
	const pitSnaps = new Map<string, PitSviExpiry[]>();
	await mapPool([...snapMap.entries()], 4, async ([k, s]) => {
		pitSnaps.set(
			k,
			await fetchDeribitPitSviSnapshot(
				s.ccy,
				s.asOfMs,
				s.maxEndMs,
				s.dc,
				recErr("deribitHist"),
			),
		);
	});

	let truncatedCount = 0;
	const tradeMap = new Map<
		string,
		{ prints: TradePrint[]; midFb: number | null }
	>();
	await mapPool(selected, 5, async (c) => {
		const tr = await fetchConditionTradesAsc(
			c.m.marketId,
			c.m.yesTokenId,
			500,
			recErr("dataApi"),
		);
		if (tr.truncated) truncatedCount += 1;
		const mid = pickCausalMid(tr.prints, c.m.asOfMs, 4 * HOUR_MS);
		const midFb =
			mid === null
				? await fetchCausalPriceHistoryFallback(
						c.m.yesTokenId,
						c.m.asOfMs,
						recErr("dataApi"),
					)
				: mid;
		tradeMap.set(c.m.marketId, { prints: tr.prints, midFb });
	});

	const variants: readonly BarrierVariantName[] = [
		"naive_hv_barrier_baseline",
		"pr1000_drifted_bgk_vrp_carry",
		"pr1000_drifted_bgk_rv_mom",
	];
	type Bucket = {
		mkS: SimulatedTrade[];
		mkT: SimulatedTrade[];
		tk: SimulatedTrade[];
		nQM: number;
		nQT: number;
		cal: CalibrationObservation[];
	};
	const mkBucket = (): Bucket => ({
		mkS: [],
		mkT: [],
		tk: [],
		nQM: 0,
		nQT: 0,
		cal: [],
	});
	const leg2B = Object.fromEntries(
		variants.map((v) => [v, mkBucket()]),
	) as Record<BarrierVariantName, Bucket>;
	const leg1B = Object.fromEntries(
		variants.map((v) => [v, mkBucket()]),
	) as Record<BarrierVariantName, Bucket>;

	// Strictly DEV-only barrier VRP ratio (zero VAL/HOLDOUT leakage).
	const devBarrierVrpRatios: number[] = [];
	const devBarrierEvSet = new Set<string>();
	for (const c of selected) {
		if (splitByEvent.get(c.m.eventId) !== "DEV") continue;
		const ccy: "BTC" | "ETH" = c.m.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const slices = pitSnaps.get(`${ccy}:${c.m.asOfMs}`) ?? [];
		const rawIv = extractBarrierSviIv(
			slices,
			c.spot,
			c.m.barrier,
			c.m.asOfMs,
			c.m.endMs,
			c.prof,
			1.0,
		);
		const rvAnn = Math.sqrt(0.5 * c.rv24 * c.rv24 + 0.5 * c.rv7 * c.rv7);
		if (rawIv !== null && rawIv > 0 && Number.isFinite(rvAnn) && rvAnn > 0) {
			devBarrierVrpRatios.push((rvAnn * rvAnn) / (rawIv * rawIv));
			devBarrierEvSet.add(c.m.eventId);
		}
	}
	const rawBarrierVrpMed =
		devBarrierEvSet.size >= 20 ? median(devBarrierVrpRatios) : null;
	const barrierVrpRatioDev =
		rawBarrierVrpMed !== null
			? Math.max(0.35, Math.min(1.25, rawBarrierVrpMed))
			: FROZEN_DEV_VRP_RATIO;

	for (const c of selected) {
		const tm = tradeMap.get(c.m.marketId);
		if (!tm || tm.midFb === null) continue;
		const midYes = tm.midFb;
		const ccy: "BTC" | "ETH" = c.m.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const slices = pitSnaps.get(`${ccy}:${c.m.asOfMs}`) ?? [];
		const sviIv = extractBarrierSviIv(
			slices,
			c.spot,
			c.m.barrier,
			c.m.asOfMs,
			c.m.endMs,
			c.prof,
			barrierVrpRatioDev,
		);
		const tYr = (c.m.endMs - c.m.asOfMs) / MS_PER_YEAR;
		const pCarry = pricePr1000Barrier({
			variant: "pr1000_drifted_bgk_vrp_carry",
			barrier: c.m.barrier,
			touchDir: c.m.touchDir,
			spot: c.spot,
			spotObservedAtMs: c.spotMs,
			sigmaShortAnn: c.rv24,
			sigmaLongAnn: c.rv7,
			sigmaObservedAtMs: c.spotMs,
			expiryAtMs: c.m.endMs,
			asOfMs: c.m.asOfMs,
			diurnalMult: c.dMult,
			rnCarryAnn: c.carry.rnCarryAnn,
			trailingDrift7dAnn: c.trail7d,
			sviIvAnn: sviIv,
		});
		const pMom = pricePr1000Barrier({
			variant: "pr1000_drifted_bgk_rv_mom",
			barrier: c.m.barrier,
			touchDir: c.m.touchDir,
			spot: c.spot,
			spotObservedAtMs: c.spotMs,
			sigmaShortAnn: c.rv24,
			sigmaLongAnn: c.rv7,
			sigmaObservedAtMs: c.spotMs,
			expiryAtMs: c.m.endMs,
			asOfMs: c.m.asOfMs,
			diurnalMult: c.dMult,
			rnCarryAnn: c.carry.rnCarryAnn,
			trailingDrift7dAnn: c.trail7d,
			sviIvAnn: null,
		});
		const isHoldout = splitByEvent.get(c.m.eventId) === "HOLDOUT";
		const pYesNaive = oneTouchReflectionProb(
			c.spot,
			c.m.barrier,
			c.s1h7,
			tYr,
			false,
		);
		const yesMap: Record<BarrierVariantName, number | null> = {
			naive_hv_barrier_baseline: pYesNaive,
			pr1000_drifted_bgk_vrp_carry: pCarry?.probYes ?? null,
			pr1000_drifted_bgk_rv_mom: pMom?.probYes ?? null,
		};

		// Evaluate Leg 2 favorite side [0.95, 0.995] and Leg 1 underdog tail side [0.01, 0.25].
		const sides = [
			{ isNo: midYes < 0.5, leg: "leg2" as const },
			{ isNo: midYes >= 0.5, leg: "leg1" as const },
		];
		for (const v of variants) {
			const pY = yesMap[v];
			if (pY === null) continue;
			leg2B[v].cal.push({
				eventId: c.m.eventId,
				marketId: c.m.marketId,
				eventEndMs: c.m.endMs,
				modelProb: pY,
				marketProb: midYes,
				outcome: c.m.outcome,
				feeDescriptor: c.m.fd,
			});
			if (!isHoldout) continue;
			for (const sd of sides) {
				const midSide = sd.isNo ? 1 - midYes : midYes;
				const printsSide = sd.isNo ? flipPrintsToNo(tm.prints) : tm.prints;
				const outcomeSideVal: 0 | 1 = sd.isNo
					? c.m.outcome === 0
						? 1
						: 0
					: c.m.outcome;
				const mpSide =
					v === "naive_hv_barrier_baseline"
						? priceNaiveHvBarrierForOutcome({
								spot: c.spot,
								barrier: c.m.barrier,
								isNo: sd.isNo,
								tRemYears: tYr,
								sigma1h7d: c.s1h7,
								sigma1h24h: c.s1h24,
							})
						: clampProb(sd.isNo ? 1 - pY : pY);
				const isL2 = sd.leg === "leg2";
				const minPx = isL2 ? 0.94 : 0.01;
				const maxPx = isL2 ? 0.995 : 0.25;
				if (midSide < minPx || midSide > maxPx) continue;
				const target = isL2 ? leg2B[v] : leg1B[v];
				const mkOff = isL2 ? 0.005 : 0.01;
				const minE = isL2 ? 0.005 : 0.03;

				const msRes = simulatePassiveMakerFill({
					eventId: c.m.eventId,
					marketId: c.m.marketId,
					eventEndMs: c.m.endMs,
					symbol: c.m.symbol,
					outcomeSide: sd.isNo ? "NO" : "YES",
					asOfMs: c.m.asOfMs,
					midAtDecision: midSide,
					modelProb: mpSide,
					settlementOutcome: outcomeSideVal,
					prints: printsSide,
					makerOffset: mkOff,
					minEdge: minE,
					minPrice: isL2 ? 0.95 : 0.01,
					maxPrice: maxPx,
					strictThrough: true,
				});
				const mtRes = simulatePassiveMakerFill({
					eventId: c.m.eventId,
					marketId: c.m.marketId,
					eventEndMs: c.m.endMs,
					symbol: c.m.symbol,
					outcomeSide: sd.isNo ? "NO" : "YES",
					asOfMs: c.m.asOfMs,
					midAtDecision: midSide,
					modelProb: mpSide,
					settlementOutcome: outcomeSideVal,
					prints: printsSide,
					makerOffset: mkOff,
					minEdge: minE,
					minPrice: isL2 ? 0.95 : 0.01,
					maxPrice: maxPx,
					strictThrough: false,
				});
				const tkRes = simulateDiagnosticTakerFill({
					eventId: c.m.eventId,
					marketId: c.m.marketId,
					eventEndMs: c.m.endMs,
					symbol: c.m.symbol,
					outcomeSide: sd.isNo ? "NO" : "YES",
					asOfMs: c.m.asOfMs,
					midAtDecision: midSide,
					modelProb: mpSide,
					settlementOutcome: outcomeSideVal,
					prints: printsSide,
					halfSpreadPenalty: mkOff,
					minEdge: minE,
					fd: c.m.fd,
					minPrice: isL2 ? 0.95 : 0.01,
					maxPrice: maxPx,
					touchTsMs: c.touchTsMs,
				});
				if (msRes.quoted) target.nQM += 1;
				if (msRes.trade) target.mkS.push(msRes.trade);
				if (mtRes.trade) target.mkT.push(mtRes.trade);
				if (tkRes.quoted) target.nQT += 1;
				if (tkRes.trade) target.tk.push(tkRes.trade);
			}
		}
	}

	const trialCountCum = 29;
	const packBarrier = (
		bMap: Record<BarrierVariantName, Bucket>,
		withCal: boolean,
	) => {
		const out: Record<string, unknown> = {};
		const baseM = bMap.naive_hv_barrier_baseline.mkS;
		const baseT = bMap.naive_hv_barrier_baseline.tk;
		for (const v of variants) {
			const b = bMap[v];
			const full = summarizeVariantPair({
				makerStrict: b.mkS,
				makerTouch: b.mkT,
				taker: b.tk,
				nQuotedMaker: b.nQM,
				nQuotedTaker: b.nQT,
				trialCount: trialCountCum,
				...(withCal ? { calObs: b.cal } : {}),
				...(v !== "naive_hv_barrier_baseline"
					? { baselineMaker: baseM, baselineTaker: baseT }
					: {}),
			});
			out[v] = {
				...(full.cal ? { cal: full.cal } : {}),
				mk: compactStatsForResult(full.mk),
				mkT: full.mkTouch,
				tk: compactStatsForResult(full.tk),
				...(full.mkDelta ? { mkD: full.mkDelta } : {}),
				...(full.tkDelta ? { tkD: full.tkDelta } : {}),
			};
		}
		return out;
	};

	const splitCounts = { DEV: 0, VAL: 0, HOLDOUT: 0 };
	for (const s of splitByEvent.values()) splitCounts[s] += 1;
	const primaryStats = computeEventClusteredTradeStats(
		leg2B.pr1000_drifted_bgk_vrp_carry.mkS,
		{
			executionMode: "maker_only",
			nQuoted: leg2B.pr1000_drifted_bgk_vrp_carry.nQM,
			trialCount: trialCountCum,
		},
	);

	return {
		mode: "historical-oos",
		family: "barrier",
		primaryExecution: MAKER_PRIMARY_LABEL,
		takerFlag: TAKER_DIAGNOSTIC_FLAG,
		e0: E0_COUNTERPARTY_ECOLOGY,
		meta: {
			elapsedSec: r2((Date.now() - startedMs) / 1000),
			eventsScanned: events.length,
			excludedTouched,
			excludedSub5m,
			selectedMarkets: selected.length,
			splitEvents: splitCounts,
			overlapCount,
			barrierVrpRatioDev: r4(barrierVrpRatioDev),
			truncatedCount,
			trialAccounting: {
				inRun: 6,
				cumulative: trialCountCum,
				tBonfCum: r4(bonferroniTThreshold(trialCountCum, 2)),
			},
			errorsBySource: errs,
			httpStats,
		},
		leg2Carry95_995: packBarrier(leg2B, true),
		leg1Tail01_25: packBarrier(leg1B, false),
		verdict: classifyGo1000VrpVerdict({
			makerStats: primaryStats,
			testedScope: `BTC/ETH pre-touch one-touch barrier HOLDOUT (${splitCounts.HOLDOUT} events, 0 overlap, DEV-only barrierVrpRatioDev=${r4(barrierVrpRatioDev)}, 5m+1m pre-touch exclusion, /v2/trades pessimistic prints, fd=0.01 taker)`,
			notTested:
				"Live L2 queue priority, >500-print truncated trades, MERGE recycling, Chainlink TWAP-60s basis",
			reopenCondition:
				"Run forward paper shadow (>=50 settled events) with live CLOB L2 resting bids before capital consideration",
		}),
	};
}

// ---------------------------------------------------------------------------
// Bounded output writer & entrypoint
// ---------------------------------------------------------------------------

export function serializeBoundedResult(
	payload: Record<string, unknown>,
	maxBytes = MAX_RESULT_BYTES,
): string {
	let json = JSON.stringify(payload);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	// Drop verbose optional fields progressively if ever oversized.
	const clone = { ...payload };
	delete clone.sanity;
	json = JSON.stringify(clone);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	return JSON.stringify({
		mode: payload.mode ?? "unknown",
		family: payload.family ?? null,
		truncated: true,
		originalBytes: Buffer.byteLength(json, "utf8"),
		verdict: payload.verdict ?? null,
	});
}

async function main(): Promise<void> {
	const opts = parseCliArgs(process.argv.slice(2));
	let out: Record<string, unknown>;
	if (opts.mode === "fixture") {
		out = runFixtureMode();
	} else if (opts.mode === "live-l2") {
		out = await runLiveL2Mode(opts);
	} else if (opts.family === "barrier") {
		out = await runHistoricalBarrierOos(opts);
	} else {
		out = await runHistoricalDailyOos(opts);
	}
	const json = serializeBoundedResult(out);
	const outFile = process.env.POLY_RESEARCH_RESULT_FILE;
	if (outFile) {
		writeFileSync(outFile, json, "utf8");
		console.log(`[go1000-vrp] wrote ${Buffer.byteLength(json, "utf8")} bytes`);
	} else {
		console.log(json);
	}
	const v = out.verdict as ScopedVerdict | undefined;
	console.log(
		`[go1000-vrp] done mode=${opts.mode} family=${opts.family} verdict=${v?.verdict ?? "UNKNOWN"} gate=${v?.capitalGate ?? "BLOCK RELEASE"}`,
	);
}

const isMain =
	typeof process.argv[1] === "string" &&
	process.argv[1].length > 0 &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (process.env.POLY_RESEARCH_RESULT_FILE || isMain) {
	main().catch((err) => {
		console.error(
			"[go1000-vrp] fatal:",
			err instanceof Error ? (err.stack ?? err.message) : String(err),
		);
		process.exit(1);
	});
}
