#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/go1000-barrier-corpus-expand.ts
 * Purpose: Uncapped historical crypto one-touch barrier corpus census and OOS
 *   expansion harness for spike.5050 (`pr1000_drifted_bgk_vrp_carry` L2 maker
 *   `[0.95, 0.995]`, $0 maker fee PRIMARY vs `fd={r:0.01, e:1}` taker diag).
 * Scope: Sterile standalone scripts/quant/ CLI (zero imports of side-effectful
 *   scripts/quant/go1000-vrp-l2-shadow.ts; pure @features/fair-value only).
 *   Node 22 --permission safe (`node:fs`, `node:path`, `node:url` + fetch).
 * Invariants:
 *   - Trap #2: `/v2/trades` paginated via `pagination.next_cursor`.
 *   - Trap #3: Gamma uses `order=endDate&ascending=false`, never `closedTime`.
 *   - Trap #4: Barrier start strictly from per-market `m.startDate`/title range.
 *   - Trap #5: Dedup strictly by full `conditionId`.
 *   - Trap #7: Persist Gamma `orderPriceMinTickSize`; test `0.001` vs `0.01`.
 *   - Trap #11: Finite-df Student-t Bonferroni, DSR, CSCV PBO, exact losses.
 *   - Lockbox `preview/cd7425ab858c` NEVER touched; live capital BLOCK RELEASE.
 * Links: https://poly.cognidao.org/work/items/spike.5050,
 *   https://poly.cognidao.org/knowledge/go1000-vrp-l2-shadow,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist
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
	type DiurnalVarianceProfile,
	evaluateCryptoDistributionFairValue,
	evaluateFairValueCalibration,
	fitRawSviSlice,
	type HourlyRealizedVarianceBar,
	type HourlyVarianceSample,
	normCdf,
	normInv,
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
export const MAX_RESULT_BYTES = 22_000;
export const FROZEN_DEV_VRP_RATIO = 0.666;
export const PRIOR_CUMULATIVE_TRIALS = 35;
export const IN_RUN_TRIALS = 20;
export const CUMULATIVE_TRIALS = PRIOR_CUMULATIVE_TRIALS + IN_RUN_TRIALS;
export const DEFAULT_NOTIONAL_USD = 100;

const GAMMA_API = "https://gamma-api.polymarket.com";
const DATA_API = "https://data-api.polymarket.com";
const BINANCE_API = "https://data-api.binance.vision";
const BINANCE_FAPI = "https://fapi.binance.com";
const DERIBIT_API = "https://www.deribit.com/api/v2/public";
const DERIBIT_HIST_API = "https://history.deribit.com/api/v2/public";
const SEED_BARRIER_SERIES = [10200, 11297, 10151, 10152] as const;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MS_PER_YEAR = 365 * DAY_MS;
const ONE_MIN_YEARS = 1 / (365 * 24 * 60);
const CORPUS_START_MS = Date.UTC(2024, 0, 1, 0, 0, 0);

const r1 = (v: number): number => Math.round(v * 10) / 10;
const r2 = (v: number): number => Math.round(v * 100) / 100;
const r4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};
const sleep = (ms: number): Promise<void> =>
	new Promise((res) => setTimeout(res, ms));
const clampAbs = (v: number, lim: number): number =>
	Number.isFinite(v) ? Math.max(-lim, Math.min(lim, v)) : 0;
const meanNonNull = (xs: readonly (number | null)[]): number | null => {
	let s = 0;
	let c = 0;
	for (const x of xs) {
		if (x !== null && Number.isFinite(x)) {
			s += x;
			c += 1;
		}
	}
	return c > 0 ? s / c : null;
};
const median = (xs: readonly number[]): number | null => {
	const f = xs.filter(Number.isFinite).sort((a, b) => a - b);
	if (f.length === 0) return null;
	const m = f.length >> 1;
	return f.length % 2 === 1 ? (f[m] ?? 0) : ((f[m - 1] ?? 0) + (f[m] ?? 0)) / 2;
};

export type CliMode = "fixture" | "census" | "historical-expand";
export type AssetScope = "all" | "btc_eth" | "core4";
export type BarrierCadence = "daily" | "weekly" | "monthly" | "quarterly_plus";
export type TickMode = "market" | "fine_001" | "coarse_010";
export type BarrierVariant =
	| "naive_hv_barrier_baseline"
	| "pr1000_bgk_vrp_carry"
	| "pr1000_bgk_rv_mom";

export interface CliArgs {
	readonly mode: CliMode;
	readonly assets: AssetScope;
	readonly maxEvents: number;
	readonly softDeadlineSec: number;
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
	readonly price: number;
	readonly size: number;
}
export interface ParsedBarrier {
	readonly symbol: string;
	readonly barrier: number;
	readonly touchDir: "up" | "down";
}
export interface RawBarrierMarket {
	readonly eventId: string;
	readonly marketId: string;
	readonly eventSlug: string;
	readonly symbol: string;
	readonly barrier: number;
	readonly touchDir: "up" | "down";
	readonly cadence: BarrierCadence;
	readonly windowStartMs: number;
	readonly endMs: number;
	readonly asOfMs: number;
	readonly yesTokenId: string;
	readonly outcome: 0 | 1;
	readonly tickSize: number | null;
	readonly fd: VenueFeeDescriptor;
}
export interface FiveTermMarkout {
	readonly side: 1 | -1;
	readonly t1HalfSpread: number;
	readonly t2Incentives: number;
	readonly t3InstantToxicity: number;
	readonly t4MacroDrift: number;
	readonly t5FeesSlip: number;
	readonly m60: number;
	readonly netPerShare: number;
	readonly identityError: number;
}
export interface SimulatedTrade {
	readonly eventId: string;
	readonly marketId: string;
	readonly eventEndMs: number;
	readonly symbol: string;
	readonly cadence: BarrierCadence;
	readonly barrier: number;
	readonly touchDir: "up" | "down";
	readonly outcomeSide: "YES" | "NO";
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
export interface WorstEventEntry {
	readonly eventId: string;
	readonly date: string;
	readonly symbol: string;
	readonly cadence: BarrierCadence;
	readonly barrier: number;
	readonly touchDir: "up" | "down";
	readonly fillPrice: number;
	readonly modelProb: number;
	readonly pnlUsd: number;
	readonly nFills: number;
}
export interface TrimStats {
	readonly nEvents: number;
	readonly netPnlUsd: number;
	readonly roiPct: number;
	readonly tStat: number | null;
}
export interface ExpandedStats {
	readonly executionMode: "maker_only" | "taker_diagnostic";
	readonly nQuoted: number;
	readonly nFills: number;
	readonly fillRatePct: number;
	readonly nEvents: number;
	readonly netPnlUsd: number;
	readonly rawNetPnlUsd: number;
	readonly roiPct: number;
	readonly winRatePct: number | null;
	readonly avgFillPrice: number | null;
	readonly avgModelProb: number | null;
	readonly nLossFills: number;
	readonly nLossEvents: number;
	readonly totalLossUsd: number;
	readonly maxSingleEventLossUsd: number;
	readonly maxDrawdownUsd: number;
	readonly ruleOf3LossUpperBoundPct: number | null;
	readonly tailCensored: boolean;
	readonly tStat: number | null;
	readonly tBonfNorm: number;
	readonly tBonfStudent: number;
	readonly passesTBonf: boolean;
	readonly dsr: number | null;
	readonly srEvent: number | null;
	readonly sr0: number | null;
	readonly skew: number | null;
	readonly kurt: number | null;
	readonly exBest3: TrimStats | null;
	readonly exBest5: TrimStats | null;
	readonly h1NetPnlUsd: number;
	readonly h2NetPnlUsd: number;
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
	readonly worstEvents: readonly WorstEventEntry[];
}
export interface PboResult {
	readonly pbo: number | null;
	readonly nBlocks: number;
	readonly nCombos: number;
	readonly nStrategies: number;
	readonly medianOosLogit: number | null;
}
export interface ExpandedVerdict {
	readonly verdict:
		| "CONDITIONAL_GO_PREVIEW_PAPER"
		| "BASELINE_REJECTED"
		| "UNPROVEN";
	readonly capitalGate: "BLOCK RELEASE";
	readonly primaryExecution: string;
	readonly takerFlag: string;
	readonly reasons: readonly string[];
	readonly testedScope: string;
	readonly notTested: string;
	readonly reopenCondition: string;
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
	const get = (flag: string, def: string): string => {
		const i = argv.indexOf(flag);
		if (i === -1) return def;
		const v = argv[i + 1];
		if (!v || v.startsWith("--")) throw new Error(`missing value for ${flag}`);
		return v;
	};
	const mode = get("--mode", "fixture") as CliMode;
	if (mode !== "fixture" && mode !== "census" && mode !== "historical-expand") {
		throw new Error(`invalid --mode: ${mode}`);
	}
	const assets = get("--assets", "all") as AssetScope;
	if (assets !== "all" && assets !== "btc_eth" && assets !== "core4") {
		throw new Error(`invalid --assets: ${assets}`);
	}
	const maxEvents = Math.floor(Number(get("--max-events", "0")));
	if (!Number.isFinite(maxEvents) || maxEvents < 0) {
		throw new Error("invalid --max-events");
	}
	const defDead = mode === "census" ? "240" : "780";
	const softDeadlineSec = Math.floor(Number(get("--soft-deadline-s", defDead)));
	if (!Number.isFinite(softDeadlineSec) || softDeadlineSec < 30) {
		throw new Error("invalid --soft-deadline-s");
	}
	return { mode, assets, maxEvents, softDeadlineSec };
}

// ---------------------------------------------------------------------------
// Multi-asset barrier parser, cadence & Trap #4/#7 helpers
// ---------------------------------------------------------------------------

const SYMBOL_PATTERNS: readonly (readonly [RegExp, string])[] = [
	[/\b(?:bitcoin|btc)\b/i, "BTCUSDT"],
	[/\b(?:ethereum|eth)\b/i, "ETHUSDT"],
	[/\b(?:solana|sol)\b/i, "SOLUSDT"],
	[/\b(?:xrp|ripple)\b/i, "XRPUSDT"],
	[/\b(?:dogecoin|doge)\b/i, "DOGEUSDT"],
	[/\b(?:bnb|binance coin)\b/i, "BNBUSDT"],
	[/\b(?:sui)\b/i, "SUIUSDT"],
	[/\b(?:avalanche|avax)\b/i, "AVAXUSDT"],
	[/\b(?:chainlink|link)\b/i, "LINKUSDT"],
	[/\b(?:cardano|ada)\b/i, "ADAUSDT"],
	[/\b(?:litecoin|ltc)\b/i, "LTCUSDT"],
	[/\b(?:toncoin|ton)\b/i, "TONUSDT"],
	[/\b(?:aave)\b/i, "AAVEUSDT"],
	[/\b(?:tron|trx)\b/i, "TRXUSDT"],
	[/\b(?:near)\b/i, "NEARUSDT"],
	[/\b(?:aptos|apt)\b/i, "APTUSDT"],
	[/\b(?:optimism|op)\b/i, "OPUSDT"],
	[/\b(?:arbitrum|arb)\b/i, "ARBUSDT"],
	[/\b(?:uniswap|uni)\b/i, "UNIUSDT"],
	[/\b(?:pepe)\b/i, "PEPEUSDT"],
	[/\b(?:shiba|shib)\b/i, "SHIBUSDT"],
	[/\b(?:hyperliquid|hype)\b/i, "HYPEUSDT"],
	[/\b(?:stellar|xlm)\b/i, "XLMUSDT"],
	[/\b(?:hedera|hbar)\b/i, "HBARUSDT"],
	[/\b(?:bitcoin cash|bch)\b/i, "BCHUSDT"],
	[/\b(?:polkadot|dot)\b/i, "DOTUSDT"],
	[/\b(?:polygon|matic|pol)\b/i, "POLUSDT"],
];
const CORE4 = new Set(["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT"]);
const EXCLUDED_RE =
	/\b(?:eth\s*\/\s*btc|btc\s*\/\s*eth|sol\s*\/\s*eth|sol\s*\/\s*btc|outperform|vs\.?|up or down|updown|5m|15m|5-minute|15-minute|between|dominance|market\s+cap|fdv|etf|gas\s+fees?|green\s+days?|red\s+days?|tvl|holders|transactions?|flip|ath\s+before)\b|%/i;
const BARRIER_TITLE_RE =
	/\b(reach|hit|touch|pump\s+to|climb\s+to|rally\s+to|dip\s+to|dip\s+below|drop\s+to|drop\s+below|fall\s+to|fall\s+below|crash\s+to|plunge\s+to)\s+\$?(\d+(?:\.\d+)?)\s*([km])?\b/i;
const BARRIER_GROUP_RE = /([↑↓])\s*\$?(\d+(?:\.\d+)?)\s*([km])?/i;
const BARRIER_CTX_RE =
	/\b(?:what\s+price\s+will|hit|reach|dip|touch|drop|fall|crash|plunge|pump|climb|rally)\b/i;
const MONTHS_MAP: Readonly<Record<string, number>> = {
	jan: 0,
	january: 0,
	feb: 1,
	february: 1,
	mar: 2,
	march: 2,
	apr: 3,
	april: 3,
	may: 4,
	jun: 5,
	june: 5,
	jul: 6,
	july: 6,
	aug: 7,
	august: 7,
	sep: 8,
	sept: 8,
	september: 8,
	oct: 9,
	october: 9,
	nov: 10,
	november: 10,
	dec: 11,
	december: 11,
};
const MO_ALT = Object.keys(MONTHS_MAP).join("|");
const RANGE_RE = new RegExp(
	`\\b(${MO_ALT})\\s+(\\d{1,2})\\s*[–-]\\s*(?:[a-z]+\\s+)?\\d{1,2}`,
	"i",
);
const IN_MO_RE = new RegExp(`\\bin\\s+(${MO_ALT})(?:\\s+(\\d{4}))?\\b`, "i");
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

export function detectCryptoSymbol(text: string): string | null {
	const hits: string[] = [];
	for (const [re, sym] of SYMBOL_PATTERNS) {
		if (re.test(text)) hits.push(sym);
	}
	if (hits.includes("BCHUSDT") && hits.includes("BTCUSDT")) {
		const filtered = hits.filter((s) => s !== "BTCUSDT");
		return filtered.length === 1 ? (filtered[0] ?? null) : null;
	}
	return hits.length === 1 ? (hits[0] ?? null) : null;
}

export function parseExpandedCryptoBarrier(
	title: string,
	groupItemTitle = "",
): ParsedBarrier | null {
	const combined = `${title} ${groupItemTitle}`;
	if (EXCLUDED_RE.test(combined)) return null;
	const cleanTitle = title.replace(/,/g, "");
	const symbol = detectCryptoSymbol(cleanTitle);
	if (!symbol) return null;
	const cleanGroup = groupItemTitle.replace(/,/g, "");
	const m =
		BARRIER_TITLE_RE.exec(cleanTitle) ??
		(BARRIER_CTX_RE.test(cleanTitle)
			? BARRIER_GROUP_RE.exec(cleanGroup)
			: null);
	if (!m) return null;
	const verb = (m[1] ?? "").toLowerCase();
	const raw = Number(m[2]);
	if (!Number.isFinite(raw) || raw <= 0) return null;
	const unit = (m[3] ?? "").toLowerCase();
	const barrier = unit === "k" ? raw * 1_000 : unit === "m" ? raw * 1e6 : raw;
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

export function parseMarketCadenceAndStartMs(
	title: string,
	marketStartRaw: unknown,
	eventStartRaw: unknown,
	endMs: number,
): { readonly cadence: BarrierCadence; readonly windowStartMs: number } {
	const mStart = Date.parse(String(marketStartRaw ?? ""));
	const eStart = Date.parse(String(eventStartRaw ?? ""));
	const ed = new Date(endMs);
	const yrFor = (mo: number) =>
		mo > ed.getUTCMonth() + 1 ? ed.getUTCFullYear() - 1 : ed.getUTCFullYear();
	let titleStartMs = Number.NaN;
	const mR = RANGE_RE.exec(title);
	if (mR) {
		const mo = MONTHS_MAP[(mR[1] ?? "").toLowerCase()];
		const day = Number(mR[2]);
		if (mo !== undefined && day >= 1 && day <= 31) {
			titleStartMs = Date.UTC(yrFor(mo), mo, day);
		}
	} else {
		const mM = IN_MO_RE.exec(title);
		if (mM) {
			const mo = MONTHS_MAP[(mM[1] ?? "").toLowerCase()];
			if (mo !== undefined) {
				titleStartMs = Date.UTC(mM[2] ? Number(mM[2]) : yrFor(mo), mo, 1);
			}
		}
	}
	// Trap #4: prefer per-market startDate, tighter title start only if valid.
	const rawStart = Number.isFinite(mStart)
		? mStart
		: Number.isFinite(titleStartMs)
			? titleStartMs
			: Number.isFinite(eStart)
				? eStart
				: endMs - 7 * DAY_MS;
	const windowStartMs =
		rawStart < endMs - 2 * HOUR_MS
			? Number.isFinite(titleStartMs) &&
				titleStartMs < endMs - 2 * HOUR_MS &&
				titleStartMs >= rawStart - DAY_MS
				? Math.min(rawStart, titleStartMs)
				: rawStart
			: endMs - DAY_MS;
	const durDays = (endMs - windowStartMs) / DAY_MS;
	const cadence: BarrierCadence =
		durDays <= 2.5
			? "daily"
			: durDays <= 10
				? "weekly"
				: durDays <= 45
					? "monthly"
					: "quarterly_plus";
	return { cadence, windowStartMs };
}

export function tickSizeForPrice(price: number): number {
	return price >= 0.95 || price <= 0.05 ? 0.001 : 0.01;
}

export function floorToTick(price: number, tickSize: number): number {
	if (!Number.isFinite(price) || !Number.isFinite(tickSize) || tickSize <= 0) {
		return 0.01;
	}
	return (
		Math.round(Math.floor((price + 1e-12) / tickSize) * tickSize * 1e4) / 1e4
	);
}

export function resolveTickSize(
	mid: number,
	marketTick: number | null,
	tickMode: TickMode,
): number {
	if (tickMode === "fine_001") return 0.001;
	if (tickMode === "coarse_010") return 0.01;
	if (marketTick !== null && Number.isFinite(marketTick) && marketTick > 0) {
		return marketTick;
	}
	return tickSizeForPrice(mid);
}

function parseGammaTick(raw: unknown): number | null {
	const v = Number(raw);
	return Number.isFinite(v) && v > 0 && v <= 0.1 ? v : null;
}

function parseStrList(raw: unknown): string[] {
	if (Array.isArray(raw)) return raw.map(String);
	if (typeof raw === "string") {
		try {
			const p: unknown = JSON.parse(raw);
			return Array.isArray(p) ? p.map(String) : [];
		} catch {
			return [];
		}
	}
	return [];
}

function parseFeeDescriptor(raw: unknown): VenueFeeDescriptor {
	if (raw && typeof raw === "object") {
		const o = raw as Record<string, unknown>;
		if (
			typeof o.rate === "number" &&
			Number.isFinite(o.rate) &&
			o.rate >= 0 &&
			typeof o.exponent === "number" &&
			Number.isFinite(o.exponent) &&
			o.exponent >= 0
		) {
			return {
				rate: o.rate,
				exponent: o.exponent,
				takerOnly: o.takerOnly !== false,
			};
		}
	}
	return LIVE_CRYPTO_FD;
}

export function assetAllowed(symbol: string, scope: AssetScope): boolean {
	if (scope === "btc_eth") return symbol === "BTCUSDT" || symbol === "ETHUSDT";
	if (scope === "core4") return CORE4.has(symbol);
	return true;
}

// ---------------------------------------------------------------------------
// Pricing, touch checks, 5-term markout & fill simulators
// ---------------------------------------------------------------------------

export function isBarrierTouchedCausal(
	barrier: number,
	touchDir: "up" | "down",
	windowStartMs: number,
	asOfMs: number,
	spot: number,
	k1h: readonly Kline[],
	k5m: readonly Kline[],
	k1m: readonly Kline[],
): boolean {
	const isUp = touchDir === "up";
	if (spot > 0 && (isUp ? spot >= barrier : spot <= barrier)) return true;
	const scan = (bars: readonly Kline[]) => {
		for (const b of bars) {
			if (b.closeMs < windowStartMs) continue;
			if (b.closeMs > asOfMs) break;
			if (isUp ? b.high >= barrier : b.low <= barrier) return true;
		}
		return false;
	};
	return scan(k1h) || scan(k5m) || scan(k1m);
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
		const dt = cur.closeMs - prev.closeMs;
		if (dt <= 0 || dt > 2 * HOUR_MS) continue;
		const lr = Math.log(cur.close / prev.close);
		if (!Number.isFinite(lr)) continue;
		sumSq += lr * lr;
		cnt += 1;
	}
	if (cnt < 10) return null;
	const ann = Math.sqrt((sumSq / cnt) * 365 * 24);
	return Number.isFinite(ann) && ann > 0 ? ann : null;
}

export function priceNaiveHvBarrierForOutcome(inp: {
	readonly spot: number;
	readonly barrier: number;
	readonly isNo: boolean;
	readonly tRemYears: number;
	readonly s1h7: number;
	readonly s1h24: number;
}): number {
	const wrap = (p: number) => (inp.isNo ? 1 - p : p);
	return clampProb(
		Math.min(
			wrap(
				oneTouchReflectionProb(
					inp.spot,
					inp.barrier,
					inp.s1h7,
					inp.tRemYears,
					false,
				),
			),
			wrap(
				oneTouchReflectionProb(
					inp.spot,
					inp.barrier,
					inp.s1h24,
					inp.tRemYears,
					false,
				),
			),
			wrap(
				oneTouchReflectionProb(
					inp.spot,
					inp.barrier,
					inp.s1h7,
					inp.tRemYears,
					true,
				),
			),
			wrap(
				oneTouchReflectionProb(
					inp.spot,
					inp.barrier,
					inp.s1h24,
					inp.tRemYears,
					true,
				),
			),
		),
	);
}

export function dayFloorMs(ms: number): number {
	return Math.floor(ms / DAY_MS) * DAY_MS;
}

export function buildDayFlooredDiurnalProfile(
	rv: readonly HourlyRealizedVarianceBar[],
	asOfMs: number,
): DiurnalVarianceProfile {
	const profAsOfMs = dayFloorMs(asOfMs);
	const hi = causalLastIdx(rv, profAsOfMs, (h) => h.hourStartMs + HOUR_MS);
	const samples: HourlyVarianceSample[] = [];
	for (let j = Math.max(0, hi - 720); j <= hi; j += 1) {
		const h = rv[j];
		if (h && h.hourStartMs >= profAsOfMs - 30 * DAY_MS) {
			samples.push({ hourStartMs: h.hourStartMs, variance: h.rvSumSq });
		}
	}
	return buildCausalDiurnalVarianceProfile(samples, profAsOfMs);
}

export function pricePr1000Barrier(inp: {
	readonly variant: "pr1000_bgk_vrp_carry" | "pr1000_bgk_rv_mom";
	readonly barrier: number;
	readonly touchDir: "up" | "down";
	readonly spot: number;
	readonly spotMs: number;
	readonly rv24: number;
	readonly rv7: number;
	readonly endMs: number;
	readonly asOfMs: number;
	readonly diurnalMult: number;
	readonly rnCarryAnn: number;
	readonly trail7dAnn: number;
	readonly sviIvAnn: number | null;
}): number | null {
	const rawT = (inp.endMs - inp.asOfMs) / MS_PER_YEAR;
	if (!Number.isFinite(rawT) || rawT <= 0) return null;
	const rvAnn = Math.sqrt(0.5 * inp.rv24 * inp.rv24 + 0.5 * inp.rv7 * inp.rv7);
	const isCarry = inp.variant === "pr1000_bgk_vrp_carry";
	const wRv = isCarry ? 0.75 : 1.0;
	const iv =
		inp.sviIvAnn !== null && Number.isFinite(inp.sviIvAnn) && inp.sviIvAnn > 0
			? inp.sviIvAnn
			: null;
	const dMult =
		Number.isFinite(inp.diurnalMult) && inp.diurnalMult > 0
			? inp.diurnalMult
			: 1;
	const rvVarDiurnal = rvAnn * rvAnn * dMult;
	const sigmaEff =
		iv !== null && wRv < 1
			? Math.sqrt(wRv * rvVarDiurnal + (1 - wRv) * iv * iv)
			: Math.sqrt(rvVarDiurnal);
	const res = evaluateCryptoDistributionFairValue(
		{
			contractKind: "one_touch_barrier",
			barrier: inp.barrier,
			touchDir: inp.touchDir,
			spot: inp.spot,
			spotObservedAtMs: inp.spotMs,
			sigmaShortAnn: sigmaEff,
			sigmaLongAnn: sigmaEff,
			sigmaObservedAtMs: inp.spotMs,
			expiryAtMs: inp.endMs,
			asOfMs: inp.asOfMs,
			diurnalVarianceMultiplier: 1,
			driftAnn: isCarry ? inp.rnCarryAnn : 0.15 * inp.trail7dAnn,
			monitoringStepYears: ONE_MIN_YEARS,
			barrierPricingMode: "drifted_sv_t3_bgk",
		},
		{
			...cryptoDistributionFairValueModel.defaultParams,
			maxSpotAgeMs: 4 * HOUR_MS,
			maxSigmaAgeMs: 4 * HOUR_MS,
			blendWeightT3: isCarry ? 0.25 : 0.5,
			barrierVolScale: isCarry ? 0.95 : 1.05,
		},
	);
	return res.ok ? clampProb(res.pStar) : null;
}

export function computeFiveTermMarkout(inp: {
	readonly side: 1 | -1;
	readonly midAtDecision: number;
	readonly fillPrice: number;
	readonly midAt60s: number;
	readonly settlementOutcome: 0 | 1;
	readonly feePerShare: number;
}): FiveTermMarkout {
	const s = inp.side;
	const t1 = s * (inp.midAtDecision - inp.fillPrice);
	const t2 = 0;
	const t3 = -s * (inp.midAtDecision - inp.midAt60s);
	const t4 = -s * (inp.midAt60s - inp.settlementOutcome);
	const t5 = -inp.feePerShare;
	const net = t1 + t2 + t3 + t4 + t5;
	const identityError = Math.abs(
		net - (s * (inp.settlementOutcome - inp.fillPrice) - inp.feePerShare),
	);
	return {
		side: s,
		t1HalfSpread: t1,
		t2Incentives: t2,
		t3InstantToxicity: t3,
		t4MacroDrift: t4,
		t5FeesSlip: t5,
		m60: t1 + t3,
		netPerShare: net,
		identityError,
	};
}

function findMidAt60s(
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

export interface MakerSimOpts {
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

export function simulateExpandedMakerFill(
	m: Pick<
		RawBarrierMarket,
		| "eventId"
		| "marketId"
		| "endMs"
		| "symbol"
		| "cadence"
		| "barrier"
		| "touchDir"
		| "tickSize"
		| "asOfMs"
	>,
	outcomeSide: "YES" | "NO",
	midAtDecision: number,
	modelProb: number,
	settlementOutcome: 0 | 1,
	prints: readonly TradePrint[],
	opts: MakerSimOpts,
): { readonly quoted: boolean; readonly trade: SimulatedTrade | null } {
	const minPrice = opts.minPrice ?? 0.95;
	const maxPrice = opts.maxPrice ?? 0.995;
	const latencyMs = opts.latencyMs ?? 60_000;
	const strictThrough = opts.strictThrough ?? true;
	const minFillShares = opts.minFillShares ?? 0;
	const minDistinctPrints = opts.minDistinctPrints ?? 1;
	const notionalUsd = opts.notionalUsd ?? DEFAULT_NOTIONAL_USD;
	const tick = resolveTickSize(
		midAtDecision,
		m.tickSize,
		opts.tickMode ?? "market",
	);
	const pLimit = Math.min(
		maxPrice,
		floorToTick(midAtDecision - opts.makerOffset, tick),
	);
	if (pLimit < minPrice || pLimit >= midAtDecision || pLimit > maxPrice) {
		return { quoted: false, trade: null };
	}
	if (modelProb - pLimit < opts.minEdge) {
		return { quoted: false, trade: null };
	}
	const minFillTs = m.asOfMs + latencyMs;
	let cumShares = 0;
	let hitPrints = 0;
	let fillPrint: TradePrint | null = null;
	// Never skip post-touch prints: resting bids must absorb adverse tail fills.
	for (const p of prints) {
		if (p.tsMs < minFillTs) continue;
		if (p.tsMs > m.endMs) break;
		const hit = strictThrough ? p.price < pLimit : p.price <= pLimit;
		if (!hit) continue;
		cumShares += p.size;
		hitPrints += 1;
		if (cumShares >= minFillShares && hitPrints >= minDistinctPrints) {
			fillPrint = p;
			break;
		}
	}
	if (!fillPrint) return { quoted: true, trade: null };
	const { midAt60s, hasRealM60 } = findMidAt60s(
		prints,
		fillPrint.tsMs,
		midAtDecision,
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
		trade: {
			eventId: m.eventId,
			marketId: m.marketId,
			eventEndMs: m.endMs,
			symbol: m.symbol,
			cadence: m.cadence,
			barrier: m.barrier,
			touchDir: m.touchDir,
			outcomeSide,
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

export function simulateTakerDiagnostic(
	m: RawBarrierMarket,
	outcomeSide: "YES" | "NO",
	midAtDecision: number,
	modelProb: number,
	settlementOutcome: 0 | 1,
	prints: readonly TradePrint[],
): { readonly quoted: boolean; readonly trade: SimulatedTrade | null } {
	const hs = 0.005;
	const estAsk = Math.min(0.999, midAtDecision + hs);
	if (estAsk < 0.95 || estAsk > 0.995) return { quoted: false, trade: null };
	const estFee = computePolymarketPerShareFee(estAsk, m.fd, "taker");
	if (modelProb - estAsk - estFee < 0.005)
		return { quoted: false, trade: null };
	const minTs = m.asOfMs + 60_000;
	const maxTs = Math.min(m.endMs, minTs + 30 * 60_000);
	const exec = prints.find((p) => p.tsMs >= minTs && p.tsMs <= maxTs) ?? null;
	if (!exec) return { quoted: true, trade: null };
	const pFill = Math.min(0.999, exec.price + hs);
	if (pFill < 0.95 || pFill > 0.995) return { quoted: true, trade: null };
	const fee = computePolymarketPerShareFee(pFill, m.fd, "taker");
	if (modelProb - pFill - fee < 0) return { quoted: true, trade: null };
	const { midAt60s, hasRealM60 } = findMidAt60s(prints, exec.tsMs, exec.price);
	const markout = computeFiveTermMarkout({
		side: 1,
		midAtDecision,
		fillPrice: pFill,
		midAt60s,
		settlementOutcome,
		feePerShare: fee,
	});
	const shares = DEFAULT_NOTIONAL_USD / pFill;
	return {
		quoted: true,
		trade: {
			eventId: m.eventId,
			marketId: m.marketId,
			eventEndMs: m.endMs,
			symbol: m.symbol,
			cadence: m.cadence,
			barrier: m.barrier,
			touchDir: m.touchDir,
			outcomeSide,
			executionMode: "taker_diagnostic",
			signalTsMs: m.asOfMs,
			fillTsMs: exec.tsMs,
			midAtDecision,
			fillPrice: pFill,
			modelProb,
			settlementOutcome,
			notionalUsd: DEFAULT_NOTIONAL_USD,
			feePerShare: fee,
			netPnlUsd: shares * markout.netPerShare,
			hasRealM60,
			markout,
		},
	};
}

// ---------------------------------------------------------------------------
// Exact Student-t Bonferroni, DSR, CSCV PBO & expanded event stats
// ---------------------------------------------------------------------------

function lnGamma(z: number): number {
	const p = [
		676.5203681218851, -1259.1392167224028, 771.3234287776531,
		-176.6150291621406, 12.507343278686905, -0.13857109526572012,
		9.984369578019572e-6, 1.5056327351493116e-7,
	];
	if (z < 0.5) {
		return Math.log(Math.PI / Math.sin(Math.PI * z)) - lnGamma(1 - z);
	}
	let x = 0.9999999999998099;
	const zm = z - 1;
	for (let i = 0; i < p.length; i += 1) x += (p[i] ?? 0) / (zm + i + 1);
	const t = zm + p.length - 0.5;
	return (
		0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x)
	);
}

function betaCf(a: number, b: number, x: number): number {
	const qab = a + b;
	const qap = a + 1;
	const qam = a - 1;
	let c = 1;
	let d = 1 - (qab * x) / qap;
	if (Math.abs(d) < 1e-30) d = 1e-30;
	d = 1 / d;
	let h = d;
	for (let m = 1; m <= 200; m += 1) {
		const m2 = 2 * m;
		let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
		d = 1 + aa * d;
		if (Math.abs(d) < 1e-30) d = 1e-30;
		c = 1 + aa / c;
		if (Math.abs(c) < 1e-30) c = 1e-30;
		d = 1 / d;
		h *= d * c;
		aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
		d = 1 + aa * d;
		if (Math.abs(d) < 1e-30) d = 1e-30;
		c = 1 + aa / c;
		if (Math.abs(c) < 1e-30) c = 1e-30;
		d = 1 / d;
		const del = d * c;
		h *= del;
		if (Math.abs(del - 1) < 1e-10) break;
	}
	return h;
}

function regBetaInc(a: number, b: number, x: number): number {
	if (x <= 0) return 0;
	if (x >= 1) return 1;
	const bt = Math.exp(
		lnGamma(a + b) -
			lnGamma(a) -
			lnGamma(b) +
			a * Math.log(x) +
			b * Math.log(1 - x),
	);
	return x < (a + 1) / (a + b + 2)
		? (bt * betaCf(a, b, x)) / a
		: 1 - (bt * betaCf(b, a, 1 - x)) / b;
}

export function studentTCdf(t: number, df: number): number {
	if (!Number.isFinite(t)) return t > 0 ? 1 : 0;
	const v = Math.max(1, df);
	const x = v / (v + t * t);
	const p = 0.5 * regBetaInc(v / 2, 0.5, x);
	return t >= 0 ? 1 - p : p;
}

/** Exact one-sided Student-t Bonferroni critical value max(zFloor, t_{df, 1-0.05/N}). */
export function studentTBonfThreshold(
	df: number,
	trialCount: number,
	zFloor = 2,
): number {
	const v = Math.max(1, Math.floor(df));
	const target = 1 - 0.05 / Math.max(1, Math.floor(trialCount));
	let lo = 0;
	let hi = 20;
	while (studentTCdf(hi, v) < target && hi < 500) hi *= 2;
	for (let i = 0; i < 64; i += 1) {
		const mid = 0.5 * (lo + hi);
		if (studentTCdf(mid, v) < target) lo = mid;
		else hi = mid;
	}
	return Math.max(zFloor, 0.5 * (lo + hi));
}

function calcT(xs: readonly number[]): number | null {
	if (xs.length < 2) return null;
	const m = xs.reduce((s, x) => s + x, 0) / xs.length;
	const v = xs.reduce((s, x) => s + (x - m) * (x - m), 0) / (xs.length - 1);
	const sd = Math.sqrt(v);
	return Number.isFinite(sd) && sd > 1e-12
		? m / (sd / Math.sqrt(xs.length))
		: null;
}

/** Bailey & López de Prado (2014) Deflated Sharpe Ratio on event returns. */
export function deflatedSharpeRatio(
	returns: readonly number[],
	trials: number,
): {
	readonly dsr: number | null;
	readonly sr: number | null;
	readonly sr0: number | null;
	readonly skew: number | null;
	readonly kurt: number | null;
} {
	const n = returns.length;
	if (n < 5) return { dsr: null, sr: null, sr0: null, skew: null, kurt: null };
	const m = returns.reduce((s, x) => s + x, 0) / n;
	const sd = Math.sqrt(
		returns.reduce((s, x) => s + (x - m) * (x - m), 0) / (n - 1),
	);
	if (!Number.isFinite(sd) || sd <= 1e-12) {
		return { dsr: m > 0 ? 1 : 0, sr: null, sr0: null, skew: 0, kurt: 3 };
	}
	let s3 = 0;
	let s4 = 0;
	for (const x of returns) {
		const z = (x - m) / sd;
		s3 += z * z * z;
		s4 += z * z * z * z;
	}
	const skew = s3 / n;
	const kurt = s4 / n;
	const sr = m / sd;
	const gamma = 0.5772156649015329;
	const nEff = Math.max(1, trials);
	const sr0 =
		nEff <= 1
			? 0
			: Math.sqrt(1 / n) *
				((1 - gamma) * normInv(1 - 1 / nEff) +
					gamma * normInv(1 - 1 / (nEff * Math.E)));
	const denomSq = Math.max(1e-9, 1 - skew * sr + ((kurt - 1) / 4) * sr * sr);
	const z = ((sr - sr0) * Math.sqrt(n - 1)) / Math.sqrt(denomSq);
	return {
		dsr: r4(normCdf(z)),
		sr: r4(sr),
		sr0: r4(sr0),
		skew: r2(skew),
		kurt: r2(kurt),
	};
}

/**
 * Bailey et al. (2014) CSCV Probability of Backtest Overfitting over S=8
 * chronological event blocks (C(8,4)=70 balanced splits).
 * Input: `eventReturnsByStrat[k][e]` aligned to chronologically sorted events.
 */
export function computeCscvPbo(
	eventReturnsByStrat: readonly (readonly number[])[],
	nBlocks = 8,
): PboResult {
	const k = eventReturnsByStrat.length;
	const nEv = eventReturnsByStrat[0]?.length ?? 0;
	const s = nBlocks % 2 === 0 && nBlocks >= 4 ? nBlocks : 8;
	if (k < 2 || nEv < s) {
		return {
			pbo: null,
			nBlocks: s,
			nCombos: 0,
			nStrategies: k,
			medianOosLogit: null,
		};
	}
	// Aggregate per-block mean returns (O(k * nEv) once).
	const blkMean: number[][] = Array.from({ length: k }, () =>
		new Array<number>(s).fill(0),
	);
	for (let b = 0; b < s; b += 1) {
		const lo = Math.floor((b * nEv) / s);
		const hi = Math.floor(((b + 1) * nEv) / s);
		const cnt = Math.max(1, hi - lo);
		for (let i = 0; i < k; i += 1) {
			let sum = 0;
			const row = eventReturnsByStrat[i] as readonly number[];
			for (let e = lo; e < hi; e += 1) sum += row[e] ?? 0;
			(blkMean[i] as number[])[b] = sum / cnt;
		}
	}
	const half = s / 2;
	const logits: number[] = [];
	const choose = (start: number, picked: number[]) => {
		if (picked.length === half) {
			const inIs = new Set(picked);
			const isScores = new Array<number>(k).fill(0);
			const oosScores = new Array<number>(k).fill(0);
			let bestK = 0;
			let bestIs = Number.NEGATIVE_INFINITY;
			for (let i = 0; i < k; i += 1) {
				const row = blkMean[i] as number[];
				let sIs = 0;
				let sOos = 0;
				for (let b = 0; b < s; b += 1) {
					if (inIs.has(b)) sIs += row[b] ?? 0;
					else sOos += row[b] ?? 0;
				}
				isScores[i] = sIs / half;
				oosScores[i] = sOos / half;
				if ((isScores[i] ?? 0) > bestIs) {
					bestIs = isScores[i] ?? 0;
					bestK = i;
				}
			}
			const chosenOos = oosScores[bestK] ?? 0;
			let less = 0;
			let eq = 0;
			for (let i = 0; i < k; i += 1) {
				const v = oosScores[i] ?? 0;
				if (v < chosenOos - 1e-12) less += 1;
				else if (Math.abs(v - chosenOos) <= 1e-12) eq += 1;
			}
			const rank = less + (eq + 1) / 2;
			const w = Math.max(1e-4, Math.min(1 - 1e-4, rank / (k + 1)));
			logits.push(Math.log(w / (1 - w)));
			return;
		}
		for (let b = start; b <= s - (half - picked.length); b += 1) {
			picked.push(b);
			choose(b + 1, picked);
			picked.pop();
		}
	};
	choose(0, []);
	const under = logits.filter((l) => l <= 0).length;
	const medL = median(logits);
	return {
		pbo: logits.length > 0 ? r4(under / logits.length) : null,
		nBlocks: s,
		nCombos: logits.length,
		nStrategies: k,
		medianOosLogit: medL !== null ? r4(medL) : null,
	};
}

export function eventReturnMap(
	trades: readonly SimulatedTrade[],
): Map<string, number> {
	const agg = new Map<string, { pnl: number; not: number }>();
	for (const tr of trades) {
		const p = agg.get(tr.eventId) ?? { pnl: 0, not: 0 };
		p.pnl += tr.netPnlUsd;
		p.not += tr.notionalUsd;
		agg.set(tr.eventId, p);
	}
	const out = new Map<string, number>();
	for (const [k, v] of agg.entries()) {
		out.set(k, v.not > 0 ? v.pnl / v.not : 0);
	}
	return out;
}

export function computeExpandedStats(
	trades: readonly SimulatedTrade[],
	opts: {
		readonly executionMode: "maker_only" | "taker_diagnostic";
		readonly nQuoted: number;
		readonly trialCount: number;
		readonly maxWorst?: number;
		readonly rMin?: number;
	},
): ExpandedStats {
	const cap = DEFAULT_NOTIONAL_USD;
	const tBonfNorm = bonferroniTThreshold(opts.trialCount, 2);
	if (trades.length === 0) {
		return {
			executionMode: opts.executionMode,
			nQuoted: opts.nQuoted,
			nFills: 0,
			fillRatePct: 0,
			nEvents: 0,
			netPnlUsd: 0,
			rawNetPnlUsd: 0,
			roiPct: 0,
			winRatePct: null,
			avgFillPrice: null,
			avgModelProb: null,
			nLossFills: 0,
			nLossEvents: 0,
			totalLossUsd: 0,
			maxSingleEventLossUsd: 0,
			maxDrawdownUsd: 0,
			ruleOf3LossUpperBoundPct: null,
			tailCensored: true,
			tStat: null,
			tBonfNorm: r4(tBonfNorm),
			tBonfStudent: r4(studentTBonfThreshold(1, opts.trialCount, 2)),
			passesTBonf: false,
			dsr: null,
			srEvent: null,
			sr0: null,
			skew: null,
			kurt: null,
			exBest3: null,
			exBest5: null,
			h1NetPnlUsd: 0,
			h2NetPnlUsd: 0,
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
			worstEvents: [],
		};
	}

	const byEv = new Map<
		string,
		{
			endMs: number;
			pnl: number;
			not: number;
			nFills: number;
			worstFill: SimulatedTrade;
		}
	>();
	let rawNet = 0;
	let wins = 0;
	let lossFills = 0;
	let sumFill = 0;
	let sumMp = 0;
	let sT1 = 0;
	let sT2 = 0;
	let sT3 = 0;
	let sT4 = 0;
	let sT5 = 0;
	let sM60 = 0;
	let sNet = 0;
	let maxIdErr = 0;
	let realM60 = 0;

	for (const tr of trades) {
		rawNet += tr.netPnlUsd;
		if (tr.settlementOutcome === 1) wins += 1;
		else lossFills += 1;
		sumFill += tr.fillPrice;
		sumMp += tr.modelProb;
		sT1 += tr.markout.t1HalfSpread;
		sT2 += tr.markout.t2Incentives;
		sT3 += tr.markout.t3InstantToxicity;
		sT4 += tr.markout.t4MacroDrift;
		sT5 += tr.markout.t5FeesSlip;
		sM60 += tr.markout.m60;
		sNet += tr.markout.netPerShare;
		if (tr.markout.identityError > maxIdErr)
			maxIdErr = tr.markout.identityError;
		if (tr.hasRealM60) realM60 += 1;
		const prev = byEv.get(tr.eventId);
		if (!prev) {
			byEv.set(tr.eventId, {
				endMs: tr.eventEndMs,
				pnl: tr.netPnlUsd,
				not: tr.notionalUsd,
				nFills: 1,
				worstFill: tr,
			});
		} else {
			prev.endMs = Math.max(prev.endMs, tr.eventEndMs);
			prev.pnl += tr.netPnlUsd;
			prev.not += tr.notionalUsd;
			prev.nFills += 1;
			if (tr.netPnlUsd < prev.worstFill.netPnlUsd) prev.worstFill = tr;
		}
	}

	const events = [...byEv.entries()]
		.map(([eventId, e]) => {
			const ret = e.not > 0 ? e.pnl / e.not : 0;
			return {
				eventId,
				endMs: e.endMs,
				ret,
				pnl: cap * ret,
				nFills: e.nFills,
				wf: e.worstFill,
			};
		})
		.sort((a, b) => a.endMs - b.endMs || (a.eventId < b.eventId ? -1 : 1));
	const evPnls = events.map((e) => e.pnl);
	const evRets = events.map((e) => e.ret);
	const netPnl = evPnls.reduce((s, x) => s + x, 0);
	const nEv = events.length;
	const nLossEvents = evPnls.filter((p) => p < 0).length;
	const totalLoss = evPnls.filter((p) => p < 0).reduce((s, x) => s + x, 0);
	const maxSingleLoss = evPnls.reduce((mn, x) => (x < mn ? x : mn), 0);

	let eq = 0;
	let peak = 0;
	let maxDd = 0;
	for (const p of evPnls) {
		eq += p;
		if (eq > peak) peak = eq;
		if (peak - eq > maxDd) maxDd = peak - eq;
	}
	const mid = Math.floor(nEv / 2);
	const h1 = evPnls.slice(0, mid).reduce((s, x) => s + x, 0);
	const h2 = evPnls.slice(mid).reduce((s, x) => s + x, 0);
	const makeTrim = (k: number): TrimStats | null => {
		if (nEv <= k) return null;
		const rem = [...evPnls].sort((a, b) => b - a).slice(k);
		const sum = rem.reduce((s, x) => s + x, 0);
		const t = calcT(rem);
		return {
			nEvents: rem.length,
			netPnlUsd: r2(sum),
			roiPct: r2((sum / (rem.length * cap)) * 100),
			tStat: t !== null ? r2(t) : null,
		};
	};
	const tStat = calcT(evPnls);
	const tBonfStudent = studentTBonfThreshold(
		Math.max(1, nEv - 1),
		opts.trialCount,
		2,
	);
	const dsrRes = deflatedSharpeRatio(evRets, opts.trialCount);
	const meanRet = evRets.reduce((s, x) => s + x, 0) / nEv;
	const sdRet =
		nEv >= 2
			? Math.sqrt(
					evRets.reduce((s, x) => s + (x - meanRet) * (x - meanRet), 0) /
						(nEv - 1),
				)
			: 0;
	const rMin = opts.rMin ?? 0.005;
	const worst = [...events]
		.filter((e) => e.pnl < 0)
		.sort((a, b) => a.pnl - b.pnl)
		.slice(0, opts.maxWorst ?? 10)
		.map((e) => ({
			eventId: e.eventId,
			date: new Date(e.endMs).toISOString().slice(0, 10),
			symbol: e.wf.symbol,
			cadence: e.wf.cadence,
			barrier: e.wf.barrier,
			touchDir: e.wf.touchDir,
			fillPrice: r4(e.wf.fillPrice),
			modelProb: r4(e.wf.modelProb),
			pnlUsd: r2(e.pnl),
			nFills: e.nFills,
		}));
	const nTr = trades.length;
	return {
		executionMode: opts.executionMode,
		nQuoted: opts.nQuoted,
		nFills: nTr,
		fillRatePct: opts.nQuoted > 0 ? r2((nTr / opts.nQuoted) * 100) : 0,
		nEvents: nEv,
		netPnlUsd: r2(netPnl),
		rawNetPnlUsd: r2(rawNet),
		roiPct: r2((netPnl / (nEv * cap)) * 100),
		winRatePct: r2((wins / nTr) * 100),
		avgFillPrice: r4(sumFill / nTr),
		avgModelProb: r4(sumMp / nTr),
		nLossFills: lossFills,
		nLossEvents,
		totalLossUsd: r2(totalLoss),
		maxSingleEventLossUsd: r2(maxSingleLoss),
		maxDrawdownUsd: r2(maxDd),
		ruleOf3LossUpperBoundPct: nLossEvents === 0 ? r2((3 / nEv) * 100) : null,
		tailCensored: nLossEvents === 0 && nEv < 150,
		tStat: tStat !== null ? r2(tStat) : null,
		tBonfNorm: r4(tBonfNorm),
		tBonfStudent: r4(tBonfStudent),
		passesTBonf:
			nEv >= 30 && netPnl > 0 && tStat !== null && tStat >= tBonfStudent,
		dsr: dsrRes.dsr,
		srEvent: dsrRes.sr,
		sr0: dsrRes.sr0,
		skew: dsrRes.skew,
		kurt: dsrRes.kurt,
		exBest3: makeTrim(3),
		exBest5: makeTrim(5),
		h1NetPnlUsd: r2(h1),
		h2NetPnlUsd: r2(h2),
		n95:
			meanRet > 0 && sdRet > 0
				? Math.ceil(((1.645 * sdRet) / meanRet) ** 2)
				: null,
		nStarZ2: sdRet > 0 ? Math.ceil((((2 + 0.84) * sdRet) / rMin) ** 2) : null,
		nStarZ3: sdRet > 0 ? Math.ceil((((3 + 0.84) * sdRet) / rMin) ** 2) : null,
		avgMarkout: {
			t1: r4(sT1 / nTr),
			t2: r4(sT2 / nTr),
			t3: r4(sT3 / nTr),
			t4: r4(sT4 / nTr),
			t5: r4(sT5 / nTr),
			m60: r4(sM60 / nTr),
			net: r4(sNet / nTr),
			maxIdentityErr: Number(maxIdErr.toExponential(2)),
			hasRealM60Pct: r1((realM60 / nTr) * 100),
		},
		worstEvents: worst,
	};
}

export function classifyExpandedBarrierVerdict(inp: {
	readonly primary: ExpandedStats;
	readonly size50: ExpandedStats;
	readonly tick010: ExpandedStats;
	readonly pbo: PboResult;
	readonly testedScope: string;
	readonly notTested: string;
	readonly reopenCondition: string;
}): ExpandedVerdict {
	const p = inp.primary;
	if (p.nEvents < 30 || p.tailCensored) {
		return {
			verdict: "UNPROVEN",
			capitalGate: "BLOCK RELEASE",
			primaryExecution: MAKER_PRIMARY_LABEL,
			takerFlag: TAKER_DIAGNOSTIC_FLAG,
			reasons: [
				`Insufficient/tail-censored OOS events (nEv=${p.nEvents}, nLossEv=${p.nLossEvents}, ruleOf3UB=${p.ruleOf3LossUpperBoundPct ?? "n/a"}%).`,
			],
			testedScope: inp.testedScope,
			notTested: inp.notTested,
			reopenCondition: inp.reopenCondition,
		};
	}
	const checks = {
		nEv100: p.nEvents >= 100,
		netPos: p.netPnlUsd > 0,
		ex3Pos: (p.exBest3?.netPnlUsd ?? 0) > 0,
		ex5Pos: (p.exBest5?.netPnlUsd ?? 0) > 0,
		halvesPos: p.h1NetPnlUsd > 0 && p.h2NetPnlUsd > 0,
		tBonfOk: p.passesTBonf,
		dsrOk: p.dsr !== null && p.dsr >= 0.95,
		pboOk: inp.pbo.pbo !== null && inp.pbo.pbo < 0.5,
		size50Ok: inp.size50.netPnlUsd > 0,
		tick010Ok: inp.tick010.netPnlUsd > 0,
	};
	const failed = Object.entries(checks)
		.filter(([, ok]) => !ok)
		.map(([k]) => k);
	if (failed.length === 0) {
		return {
			verdict: "CONDITIONAL_GO_PREVIEW_PAPER",
			capitalGate: "BLOCK RELEASE",
			primaryExecution: MAKER_PRIMARY_LABEL,
			takerFlag: TAKER_DIAGNOSTIC_FLAG,
			reasons: [
				`Cleared OOS gates (nEv=${p.nEvents}, net=$${p.netPnlUsd}, ROI=${p.roiPct}%, nLossEv=${p.nLossEvents}, t=${p.tStat}>=${p.tBonfStudent}, DSR=${p.dsr}, PBO=${inp.pbo.pbo}, exB3=$${p.exBest3?.netPnlUsd}, exB5=$${p.exBest5?.netPnlUsd}). Preview paper only; live capital BLOCK RELEASE.`,
			],
			testedScope: inp.testedScope,
			notTested: inp.notTested,
			reopenCondition: inp.reopenCondition,
		};
	}
	return {
		verdict: "BASELINE_REJECTED",
		capitalGate: "BLOCK RELEASE",
		primaryExecution: MAKER_PRIMARY_LABEL,
		takerFlag: TAKER_DIAGNOSTIC_FLAG,
		reasons: [
			`Failed OOS gate(s): ${failed.join(", ")} (nEv=${p.nEvents}, net=$${p.netPnlUsd}, ROI=${p.roiPct}%, nLossEv=${p.nLossEvents}, t=${p.tStat ?? "n/a"}/${p.tBonfStudent}, DSR=${p.dsr ?? "n/a"}, PBO=${inp.pbo.pbo ?? "n/a"}, size50=$${inp.size50.netPnlUsd}, tick010=$${inp.tick010.netPnlUsd}). Scoped strictly to tested proxy; never kills go1000 category.`,
		],
		testedScope: inp.testedScope,
		notTested: inp.notTested,
		reopenCondition: inp.reopenCondition,
	};
}

// ---------------------------------------------------------------------------
// Offline deterministic fixture mode (<1s, zero network)
// ---------------------------------------------------------------------------

export function runFixtureMode(): Record<string, unknown> {
	const baseEnd = Date.UTC(2026, 11, 20, 17, 0, 0);
	const baseAsOf = baseEnd - 12 * HOUR_MS;
	const synthTrades: SimulatedTrade[] = [];
	const stratRows: number[][] = Array.from({ length: 5 }, () => []);
	for (let i = 0; i < 40; i += 1) {
		const isLoss = i === 18;
		const outcome: 0 | 1 = isLoss ? 0 : 1;
		const fill = 0.96;
		const m = computeFiveTermMarkout({
			side: 1,
			midAtDecision: 0.965,
			fillPrice: fill,
			midAt60s: isLoss ? 0.94 : 0.968,
			settlementOutcome: outcome,
			feePerShare: 0,
		});
		const pnl = (DEFAULT_NOTIONAL_USD / fill) * m.netPerShare;
		synthTrades.push({
			eventId: `ev_${i}`,
			marketId: `mkt_${i}`,
			eventEndMs: baseEnd + i * HOUR_MS,
			symbol: i % 2 === 0 ? "BTCUSDT" : "ETHUSDT",
			cadence: "daily",
			barrier: 100_000,
			touchDir: "up",
			outcomeSide: "NO",
			executionMode: "maker_only",
			signalTsMs: baseAsOf + i * HOUR_MS,
			fillTsMs: baseAsOf + i * HOUR_MS + 90_000,
			midAtDecision: 0.965,
			fillPrice: fill,
			modelProb: 0.985,
			settlementOutcome: outcome,
			notionalUsd: DEFAULT_NOTIONAL_USD,
			feePerShare: 0,
			netPnlUsd: pnl,
			hasRealM60: true,
			markout: m,
		});
		for (let k = 0; k < 5; k += 1) {
			(stratRows[k] as number[]).push(
				pnl / DEFAULT_NOTIONAL_USD +
					(k === 0 ? 0.01 : ((i + k) % 3) * 0.002 - 0.002),
			);
		}
	}
	const stats = computeExpandedStats(synthTrades, {
		executionMode: "maker_only",
		nQuoted: 60,
		trialCount: CUMULATIVE_TRIALS,
	});
	const pbo = computeCscvPbo(stratRows, 8);
	return {
		mode: "fixture",
		primaryExecution: MAKER_PRIMARY_LABEL,
		takerFlag: TAKER_DIAGNOSTIC_FLAG,
		stats,
		pbo,
		verdict: classifyExpandedBarrierVerdict({
			primary: stats,
			size50: stats,
			tick010: stats,
			pbo,
			testedScope:
				"Deterministic offline fixture (40 synthetic events, 1 loss)",
			notTested: "Real Gamma/Binance/Deribit/CLOB data",
			reopenCondition: "Run census and historical-expand on EU poly-sandbox",
		}),
	};
}

// ---------------------------------------------------------------------------
// Polite HTTP client & external data loaders (hosted EU poly-sandbox only)
// ---------------------------------------------------------------------------

const hostState = new Map<string, { nextMs: number; inFlight: number }>();
const httpStats = { ok: 0, err: 0, retries: 0, notFound: 0 };
let softDeadlineMs = Date.now() + 780_000;
const timeLeft = (): number => softDeadlineMs - Date.now();

export interface HttpRequestOpts {
	readonly maxRetries?: number;
	readonly minGapMs?: number;
	readonly maxConc?: number;
	readonly timeoutMs?: number;
	readonly ignoreHttp400?: boolean;
	readonly fetchImpl?: typeof fetch;
	readonly sleepFn?: (ms: number) => Promise<void>;
	readonly nowFn?: () => number;
	readonly deadlineMs?: number;
}

export function resetHttpStateForTests(): void {
	hostState.clear();
	httpStats.ok = 0;
	httpStats.err = 0;
	httpStats.retries = 0;
	httpStats.notFound = 0;
}

export function getHttpStatsSnapshot() {
	return { ...httpStats };
}

export async function fetchJson<T>(
	url: string,
	onErr: () => void,
	opts: HttpRequestOpts = {},
): Promise<T | null> {
	const fetchImpl = opts.fetchImpl ?? fetch;
	const sleepFn = opts.sleepFn ?? sleep;
	const nowFn = opts.nowFn ?? Date.now;
	const deadline = opts.deadlineMs ?? softDeadlineMs;
	if (deadline - nowFn() < 12_000) return null;
	const maxRetries = opts.maxRetries ?? 2;
	const minGapMs = opts.minGapMs ?? 80;
	const maxConc = opts.maxConc ?? 5;
	const host = new URL(url).host;
	let st = hostState.get(host);
	if (!st) {
		st = { nextMs: 0, inFlight: 0 };
		hostState.set(host, st);
	}
	while (st.inFlight >= maxConc) await sleepFn(15);
	st.inFlight += 1;
	try {
		for (let att = 0; att <= maxRetries; att += 1) {
			const now = nowFn();
			const wait = Math.max(0, st.nextMs - now);
			st.nextMs = Math.max(now, st.nextMs) + minGapMs;
			if (wait > 0) await sleepFn(wait);
			if (deadline - nowFn() < 12_000) return null;
			try {
				const res = await fetchImpl(url, {
					headers: { "user-agent": "poly-go1000-barrier-expand/1.0" },
					signal: AbortSignal.timeout(opts.timeoutMs ?? 18_000),
				});
				if (res.ok) {
					httpStats.ok += 1;
					return (await res.json()) as T;
				}
				if (res.status === 404) {
					httpStats.notFound += 1;
					return null;
				}
				if (opts.ignoreHttp400 && res.status === 400) {
					httpStats.notFound += 1;
					return null;
				}
				if (res.status === 451 || res.status === 403) return null;
				if ((res.status === 429 || res.status >= 500) && att < maxRetries) {
					httpStats.retries += 1;
					await sleepFn(450 * 2 ** att + Math.floor(Math.random() * 150));
					continue;
				}
				httpStats.err += 1;
				onErr();
				return null;
			} catch {
				if (att < maxRetries) {
					httpStats.retries += 1;
					await sleepFn(400 * 2 ** att);
					continue;
				}
				httpStats.err += 1;
				onErr();
				return null;
			}
		}
		return null;
	} finally {
		st.inFlight -= 1;
	}
}

async function mapPool<T>(
	items: readonly T[],
	conc: number,
	fn: (item: T, idx: number) => Promise<void>,
	minRemainMs = 15_000,
): Promise<void> {
	let i = 0;
	await Promise.all(
		Array.from(
			{ length: Math.min(conc, Math.max(1, items.length)) },
			async () => {
				while (true) {
					const idx = i++;
					if (idx >= items.length || timeLeft() < minRemainMs) break;
					await fn(items[idx] as T, idx);
				}
			},
		),
	);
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
		} else hi = mid - 1;
	}
	return ans;
}

interface DiscoveredCorpus {
	readonly markets: RawBarrierMarket[];
	readonly eventCount: number;
	readonly discoveredSeriesIds: number[];
	readonly pagesScanned: { passA: number; passB: number; passC: number };
	readonly rawEventsSeen: number;
	readonly unmatchedBarrierCount: number;
	readonly unmatchedSample: string[];
	readonly bySymbol: Record<string, number>;
	readonly byCadence: Record<string, number>;
	readonly byQuarter: Record<string, number>;
	readonly byTickSize: Record<string, number>;
	readonly minEndDate: string | null;
	readonly maxEndDate: string | null;
}

async function discoverFullBarrierCorpus(
	scope: AssetScope,
	onErr: () => void,
): Promise<DiscoveredCorpus> {
	const nowMs = Date.now();
	const seenM = new Set<string>();
	const markets: RawBarrierMarket[] = [];
	const seriesIds = new Set<number>(SEED_BARRIER_SERIES);
	const unmatchedSample: string[] = [];
	let unmatchedBarrierCount = 0;
	let rawEventsSeen = 0;
	const pagesScanned = { passA: 0, passB: 0, passC: 0 };

	const ingestEvents = (evs: unknown[], collectSeries: boolean) => {
		for (const rawEv of evs) {
			rawEventsSeen += 1;
			const ev = rawEv as Record<string, unknown>;
			const eventId = String(ev.id ?? "");
			const evSlug = String(ev.slug ?? "");
			const mkts = Array.isArray(ev.markets) ? ev.markets : [];
			if (!eventId || mkts.length === 0) continue;
			let matchedInEv = false;
			for (const rawM of mkts) {
				const m = rawM as Record<string, unknown>;
				const q = String(m.question ?? m.title ?? "");
				const gt = String(m.groupItemTitle ?? "");
				const parsed = parseExpandedCryptoBarrier(q, gt);
				if (!parsed) {
					if (BARRIER_CTX_RE.test(q) && detectCryptoSymbol(q)) {
						unmatchedBarrierCount += 1;
						if (unmatchedSample.length < 12) {
							const s = `${q} [${gt}]`.slice(0, 90);
							if (!unmatchedSample.includes(s)) unmatchedSample.push(s);
						}
					}
					continue;
				}
				matchedInEv = true;
				if (!assetAllowed(parsed.symbol, scope)) continue;
				const endMs = Date.parse(String(m.endDate ?? ev.endDate ?? ""));
				if (!Number.isFinite(endMs) || endMs > nowMs - HOUR_MS) continue;
				const outcomes = parseStrList(m.outcomes);
				if (
					outcomes.length < 2 ||
					outcomes[0]?.trim().toLowerCase() !== "yes"
				) {
					continue;
				}
				const tokens = parseStrList(m.clobTokenIds);
				const prices = parseStrList(m.outcomePrices).map(Number);
				if (tokens.length < 2 || prices.length < 2) continue;
				const p0 = prices[0] ?? 0.5;
				const p1 = prices[1] ?? 0.5;
				if (!(p0 >= 0.99 && p1 <= 0.01) && !(p1 >= 0.99 && p0 <= 0.01))
					continue;
				const mid =
					typeof m.conditionId === "string" ? m.conditionId.trim() : "";
				if (!mid || !tokens[0] || seenM.has(mid)) continue;
				const { cadence, windowStartMs } = parseMarketCadenceAndStartMs(
					q,
					m.startDate ?? m.createdAt,
					ev.startDate,
					endMs,
				);
				const asOfMs =
					cadence === "daily" ? endMs - 12 * HOUR_MS : endMs - 72 * HOUR_MS;
				if (asOfMs < windowStartMs + 2 * HOUR_MS || asOfMs >= endMs - HOUR_MS) {
					continue;
				}
				seenM.add(mid);
				markets.push({
					eventId,
					marketId: mid,
					eventSlug: evSlug,
					symbol: parsed.symbol,
					barrier: parsed.barrier,
					touchDir: parsed.touchDir,
					cadence,
					windowStartMs,
					endMs,
					asOfMs,
					yesTokenId: tokens[0],
					outcome: p0 >= 0.99 ? 1 : 0,
					tickSize: parseGammaTick(
						m.orderPriceMinTickSize ?? m.minimum_tick_size ?? m.tickSize,
					),
					fd: parseFeeDescriptor(m.feeSchedule),
				});
			}
			if (collectSeries && matchedInEv) {
				const topSid = Number(ev.series_id ?? ev.seriesId);
				if (Number.isInteger(topSid) && topSid > 0) seriesIds.add(topSid);
				if (Array.isArray(ev.series)) {
					for (const s of ev.series) {
						const sid = Number((s as Record<string, unknown>)?.id);
						if (Number.isInteger(sid) && sid > 0) seriesIds.add(sid);
					}
				}
			}
		}
	};

	// Pass A: paginate tag_slug=hit-price to exhaustion (Trap #3: order=endDate).
	for (let pg = 0; pg < 80 && timeLeft() > 140_000; pg += 1) {
		const url = `${GAMMA_API}/events?closed=true&tag_slug=hit-price&limit=100&offset=${pg * 100}&order=endDate&ascending=false`;
		const page = await fetchJson<unknown[]>(url, onErr, {
			minGapMs: 70,
			maxConc: 3,
		});
		if (!Array.isArray(page) || page.length === 0) break;
		pagesScanned.passA += 1;
		ingestEvents(page, true);
		if (page.length < 100) break;
	}

	// Pass B: paginate every discovered barrier series_id to exhaustion.
	const allSids = [...seriesIds].sort((a, b) => a - b);
	await mapPool(
		allSids,
		3,
		async (sid) => {
			for (let pg = 0; pg < 40 && timeLeft() > 100_000; pg += 1) {
				const url = `${GAMMA_API}/events?closed=true&series_id=${sid}&limit=100&offset=${pg * 100}&order=endDate&ascending=false`;
				const page = await fetchJson<unknown[]>(url, onErr, {
					minGapMs: 75,
					maxConc: 3,
				});
				if (!Array.isArray(page) || page.length === 0) break;
				pagesScanned.passB += 1;
				ingestEvents(page, false);
				if (page.length < 100) break;
			}
		},
		100_000,
	);

	// Pass C: 30-day crypto-prices chronological slices from 2024-01-01 to catch untagged barriers.
	const slices: Array<{ s: string; e: string }> = [];
	for (let t = CORPUS_START_MS; t < nowMs - HOUR_MS; t += 30 * DAY_MS) {
		slices.push({
			s: new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z"),
			e: new Date(Math.min(nowMs - HOUR_MS, t + 30 * DAY_MS))
				.toISOString()
				.replace(/\.\d{3}Z$/, "Z"),
		});
	}
	await mapPool(
		slices,
		3,
		async (sl) => {
			for (let pg = 0; pg < 3 && timeLeft() > 60_000; pg += 1) {
				const qs = new URLSearchParams({
					closed: "true",
					tag_slug: "crypto-prices",
					end_date_min: sl.s,
					end_date_max: sl.e,
					limit: "100",
					offset: String(pg * 100),
					order: "endDate",
					ascending: "false",
				});
				const page = await fetchJson<unknown[]>(
					`${GAMMA_API}/events?${qs}`,
					onErr,
					{
						minGapMs: 80,
						maxConc: 3,
					},
				);
				if (!Array.isArray(page) || page.length === 0) break;
				pagesScanned.passC += 1;
				ingestEvents(page, false);
				if (page.length < 100) break;
			}
		},
		60_000,
	);

	const evBySym = new Map<string, Set<string>>();
	const evByCad = new Map<string, Set<string>>();
	const evByQ = new Map<string, Set<string>>();
	const byTickSize: Record<string, number> = {};
	const allEv = new Set<string>();
	let minEnd = Number.POSITIVE_INFINITY;
	let maxEnd = Number.NEGATIVE_INFINITY;
	for (const m of markets) {
		allEv.add(m.eventId);
		const d = new Date(m.endMs);
		const qk = `${d.getUTCFullYear()}Q${Math.floor(d.getUTCMonth() / 3) + 1}`;
		for (const [mp, k] of [
			[evBySym, m.symbol],
			[evByCad, m.cadence],
			[evByQ, qk],
		] as const) {
			const s = mp.get(k) ?? new Set<string>();
			s.add(m.eventId);
			mp.set(k, s);
		}
		const tk = m.tickSize === null ? "unknown" : String(m.tickSize);
		byTickSize[tk] = (byTickSize[tk] ?? 0) + 1;
		if (m.endMs < minEnd) minEnd = m.endMs;
		if (m.endMs > maxEnd) maxEnd = m.endMs;
	}
	const toRec = (mp: Map<string, Set<string>>): Record<string, number> =>
		Object.fromEntries(
			[...mp.entries()]
				.sort((a, b) => b[1].size - a[1].size)
				.map(([k, v]) => [k, v.size]),
		);
	return {
		markets,
		eventCount: allEv.size,
		discoveredSeriesIds: allSids,
		pagesScanned,
		rawEventsSeen,
		unmatchedBarrierCount,
		unmatchedSample,
		bySymbol: toRec(evBySym),
		byCadence: toRec(evByCad),
		byQuarter: Object.fromEntries(
			[...evByQ.entries()]
				.sort((a, b) => (a[0] < b[0] ? -1 : 1))
				.map(([k, v]) => [k, v.size]),
		),
		byTickSize,
		minEndDate: Number.isFinite(minEnd)
			? new Date(minEnd).toISOString().slice(0, 10)
			: null,
		maxEndDate: Number.isFinite(maxEnd)
			? new Date(maxEnd).toISOString().slice(0, 10)
			: null,
	};
}

interface BinanceFunding {
	readonly tsMs: number;
	readonly rateAnn: number;
}
interface DeribitFunding {
	readonly tsMs: number;
	readonly indexPrice: number;
	readonly interest8h: number;
}
interface HourlyBar {
	readonly closeMs: number;
	readonly close: number;
}
interface DeribitQSeries {
	readonly expiryMs: number;
	readonly bars: readonly HourlyBar[];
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
	maxWin: number,
): Promise<Kline[]> {
	const unit =
		interval === "1m" ? 60_000 : interval === "5m" ? 300_000 : HOUR_MS;
	const step = 1000 * unit;
	const wins: Array<{ s: number; e: number }> = [];
	const e0 = Math.floor(endMs);
	for (
		let c = Math.max(CORPUS_START_MS - 30 * DAY_MS, Math.floor(startMs));
		c < e0 && wins.length < maxWin;
		c += step
	) {
		wins.push({ s: c, e: Math.min(e0, c + step - 1) });
	}
	const byClose = new Map<number, Kline>();
	await mapPool(
		wins,
		6,
		async (w) => {
			const url = `${BINANCE_API}/api/v3/klines?symbol=${symbol}&interval=${interval}&startTime=${w.s}&endTime=${w.e}&limit=1000`;
			const raw = await fetchJson<unknown[]>(url, onErr, {
				minGapMs: 55,
				maxConc: 6,
				ignoreHttp400: true,
			});
			if (!Array.isArray(raw)) return;
			for (const k of raw) {
				if (!Array.isArray(k) || k.length < 7) continue;
				const closeMs = num(k[6]);
				const close = num(k[4]);
				if (closeMs <= 0 || closeMs > e0 || close <= 0) continue;
				byClose.set(closeMs, {
					openMs: num(k[0]) || closeMs - unit,
					open: num(k[1]) || close,
					high: num(k[2]) || close,
					low: num(k[3]) || close,
					close,
					closeMs,
				});
			}
		},
		120_000,
	);
	return [...byClose.values()].sort((a, b) => a.closeMs - b.closeMs);
}

async function fetchBinanceFunding(
	symbol: string,
	startMs: number,
	endMs: number,
	onErr: () => void,
): Promise<BinanceFunding[]> {
	let cur = Math.floor(startMs);
	const end = Math.floor(endMs);
	const byTs = new Map<number, number>();
	for (let pg = 0; pg < 10 && cur < end; pg += 1) {
		const url = `${BINANCE_FAPI}/fapi/v1/fundingRate?symbol=${symbol}&startTime=${cur}&endTime=${end}&limit=1000`;
		const arr = await fetchJson<unknown[]>(url, onErr, {
			minGapMs: 90,
			maxConc: 3,
			ignoreHttp400: true,
		});
		if (!Array.isArray(arr) || arr.length === 0) break;
		let maxTs = cur;
		for (const raw of arr) {
			const o = raw as Record<string, unknown>;
			const ts = Number(o.fundingTime);
			const rate = Number(o.fundingRate);
			if (!Number.isFinite(ts) || !Number.isFinite(rate) || ts > end) continue;
			byTs.set(ts, rate);
			if (ts > maxTs) maxTs = ts;
		}
		if (arr.length < 1000 || maxTs <= cur) break;
		cur = maxTs + 1;
	}
	const sorted = [...byTs.entries()].sort((a, b) => a[0] - b[0]);
	return sorted.map(([tsMs, rate], i) => {
		const prev =
			i > 0 ? (sorted[i - 1]?.[0] ?? tsMs - 8 * HOUR_MS) : tsMs - 8 * HOUR_MS;
		const dtH = Math.max(1, Math.min(24, (tsMs - prev) / HOUR_MS));
		return { tsMs, rateAnn: clampAbs(rate * (24 / dtH) * 365, 2.0) };
	});
}

function listQuarterlies(ccy: "BTC" | "ETH", startMs: number, endMs: number) {
	const ms = [
		[2, "MAR"],
		[5, "JUN"],
		[8, "SEP"],
		[11, "DEC"],
	] as const;
	const out: Array<{ name: string; expiryMs: number }> = [];
	const sy = new Date(startMs).getUTCFullYear();
	const ey = new Date(endMs).getUTCFullYear() + 1;
	for (let y = sy; y <= ey; y += 1) {
		for (const [mi, code] of ms) {
			const ld = new Date(Date.UTC(y, mi + 1, 0)).getUTCDate();
			const dow = new Date(Date.UTC(y, mi, ld)).getUTCDay();
			const fd = ld - ((dow - 5 + 7) % 7);
			const exp = Date.UTC(y, mi, fd, 8, 0, 0);
			if (exp >= startMs + 7 * DAY_MS && exp <= endMs + 180 * DAY_MS) {
				out.push({
					name: `${ccy}-${fd}${code}${String(y).slice(-2)}`,
					expiryMs: exp,
				});
			}
		}
	}
	return out.sort((a, b) => a.expiryMs - b.expiryMs);
}

function parseDeribitExpMs(code: string): number | null {
	const m = /^(\d{1,2})([A-Z]{3})(\d{2})$/.exec(code.toUpperCase());
	if (!m) return null;
	const mon = MONTHS_SHORT[m[2] ?? ""];
	return mon === undefined
		? null
		: Date.UTC(2000 + Number(m[3]), mon, Number(m[1]), 8, 0, 0);
}

async function fetchDeribitFunding(
	ccy: "BTC" | "ETH",
	startMs: number,
	endMs: number,
	onErr: () => void,
): Promise<DeribitFunding[]> {
	const chunks: Array<{ s: number; e: number }> = [];
	for (
		let c = Math.floor(startMs);
		c < endMs && chunks.length < 32;
		c += 25 * DAY_MS
	) {
		chunks.push({ s: c, e: Math.min(Math.floor(endMs), c + 25 * DAY_MS) });
	}
	const byTs = new Map<number, DeribitFunding>();
	await mapPool(
		chunks,
		2,
		async (ch) => {
			const url = `${DERIBIT_API}/get_funding_rate_history?instrument_name=${ccy}-PERPETUAL&start_timestamp=${ch.s}&end_timestamp=${ch.e}`;
			const raw = (
				await fetchJson<{ result?: unknown[] }>(url, onErr, {
					minGapMs: 110,
					maxConc: 2,
				})
			)?.result;
			if (!Array.isArray(raw)) return;
			for (const it of raw) {
				const o = it as Record<string, unknown>;
				const tsMs = Number(o.timestamp);
				const idx = Number(o.index_price);
				const i8 = Number(o.interest_8h);
				if (
					Number.isFinite(tsMs) &&
					Number.isFinite(idx) &&
					idx > 0 &&
					Number.isFinite(i8) &&
					tsMs <= endMs
				) {
					byTs.set(tsMs, { tsMs, indexPrice: idx, interest8h: i8 });
				}
			}
		},
		120_000,
	);
	return [...byTs.values()].sort((a, b) => a.tsMs - b.tsMs);
}

async function fetchDeribitTv(
	inst: string,
	startMs: number,
	endMs: number,
	onErr: () => void,
): Promise<HourlyBar[]> {
	const byClose = new Map<number, HourlyBar>();
	const chunks: Array<{ s: number; e: number }> = [];
	for (
		let c = Math.floor(startMs);
		c < endMs && chunks.length < 10;
		c += 110 * DAY_MS
	) {
		chunks.push({ s: c, e: Math.min(Math.floor(endMs), c + 110 * DAY_MS) });
	}
	await mapPool(
		chunks,
		2,
		async (ch) => {
			const url = `${DERIBIT_API}/get_tradingview_chart_data?instrument_name=${inst}&start_timestamp=${ch.s}&end_timestamp=${ch.e}&resolution=60`;
			const res = (
				await fetchJson<{
					result?: { status?: string; ticks?: unknown[]; close?: unknown[] };
				}>(url, onErr, { minGapMs: 110, maxConc: 2 })
			)?.result;
			if (!res || res.status === "no_data") return;
			const ts = Array.isArray(res.ticks) ? res.ticks : [];
			const cs = Array.isArray(res.close) ? res.close : [];
			for (let i = 0; i < Math.min(ts.length, cs.length); i += 1) {
				const openMs = Number(ts[i]);
				const close = Number(cs[i]);
				const closeMs = openMs + HOUR_MS;
				if (
					Number.isFinite(openMs) &&
					close > 0 &&
					closeMs >= startMs &&
					closeMs <= endMs
				) {
					byClose.set(closeMs, { closeMs, close });
				}
			}
		},
		120_000,
	);
	return [...byClose.values()].sort((a, b) => a.closeMs - b.closeMs);
}

async function fetchDeribitPitSvi(
	ccy: "BTC" | "ETH",
	asOfMs: number,
	targetEndMs: number,
	datedCarry: number | null,
	onErr: () => void,
): Promise<PitSviExpiry[]> {
	const minTs = asOfMs - 6 * HOUR_MS;
	const byExp = new Map<
		number,
		Map<
			number,
			{ ts: number; strike: number; k: number; w: number; idx: number }
		>
	>();
	let curEnd = Math.floor(asOfMs);
	for (let pg = 0; pg < 2; pg += 1) {
		const url = `${DERIBIT_HIST_API}/get_last_trades_by_currency_and_time?currency=${ccy}&kind=option&start_timestamp=${Math.floor(minTs)}&end_timestamp=${curEnd}&count=1000&sorting=desc`;
		const res = (
			await fetchJson<{ result?: { has_more?: boolean; trades?: unknown[] } }>(
				url,
				onErr,
				{ minGapMs: 105, maxConc: 4 },
			)
		)?.result;
		const trades = Array.isArray(res?.trades) ? res.trades : [];
		if (trades.length === 0) break;
		let minSeen = Number.POSITIVE_INFINITY;
		for (const raw of trades) {
			const r = raw as Record<string, unknown>;
			const ts = Number(r.timestamp);
			if (!Number.isFinite(ts) || ts > asOfMs || ts < minTs) continue;
			if (ts < minSeen) minSeen = ts;
			const parts = String(r.instrument_name ?? "").split("-");
			if (parts.length !== 4 || (parts[3] !== "C" && parts[3] !== "P"))
				continue;
			const expMs = parseDeribitExpMs(parts[1] ?? "");
			if (!expMs || expMs <= asOfMs + 30 * 60_000) continue;
			const strike = Number(parts[2]);
			const iv = Number(r.iv) / 100;
			const idx = Number(r.index_price);
			if (
				!Number.isFinite(strike) ||
				strike <= 0 ||
				!Number.isFinite(idx) ||
				idx <= 0 ||
				iv <= 0.05 ||
				iv >= 3.5
			)
				continue;
			const k = Math.log(strike / idx);
			if (Math.abs(k) > 0.6) continue;
			const tYr = (expMs - asOfMs) / MS_PER_YEAR;
			const m = byExp.get(expMs) ?? new Map();
			const prev = m.get(strike);
			if (!prev || ts > prev.ts)
				m.set(strike, { ts, strike, k, w: iv * iv * tYr, idx });
			byExp.set(expMs, m);
		}
		let hasLo = false;
		let hasHi = false;
		for (const [expMs, sMap] of byExp.entries()) {
			if (sMap.size < 5) continue;
			if (expMs <= targetEndMs) hasLo = true;
			if (expMs >= targetEndMs && expMs <= targetEndMs + 48 * HOUR_MS) {
				hasHi = true;
			}
		}
		if (
			res?.has_more !== true ||
			!Number.isFinite(minSeen) ||
			minSeen <= minTs ||
			(hasLo && hasHi)
		) {
			break;
		}
		curEnd = Math.floor(minSeen) - 1;
	}
	const out: PitSviExpiry[] = [];
	for (const [expiryMs, mp] of byExp.entries()) {
		if (mp.size < 5) continue;
		const tYears = (expiryMs - asOfMs) / MS_PER_YEAR;
		const pts: SviFitPoint[] = [];
		const ptsF: SviFitPoint[] = [];
		let minObs = Number.POSITIVE_INFINITY;
		let fSum = 0;
		for (const e of mp.values()) {
			pts.push({ k: e.k, w: e.w });
			if (datedCarry !== null && Number.isFinite(datedCarry)) {
				const fwd = computeCarryAnchoredForward(e.idx, datedCarry, tYears);
				if (fwd && fwd > 0) {
					const kf = Math.log(e.strike / fwd);
					if (Number.isFinite(kf) && Math.abs(kf) <= 0.6)
						ptsF.push({ k: kf, w: e.w });
				}
			}
			if (e.ts < minObs) minObs = e.ts;
			fSum += e.idx;
		}
		const fit = fitRawSviSlice(pts, tYears);
		if (!fit || !Number.isFinite(minObs)) continue;
		const fitF = ptsF.length >= 5 ? fitRawSviSlice(ptsF, tYears) : null;
		out.push({
			expiryMs,
			tYears,
			forward: fSum / pts.length,
			forwardCarry: datedCarry ?? 0,
			observedAtMs: minObs,
			svi: fit.params,
			sviForward: fitF ? fitF.params : null,
		});
	}
	return out.sort((a, b) => a.expiryMs - b.expiryMs);
}

function extractBarrierSviIv(
	slices: readonly PitSviExpiry[],
	barrier: number,
	asOfMs: number,
	endMs: number,
	prof: DiurnalVarianceProfile,
	vrpRatio: number,
): number | null {
	const rawT = (endMs - asOfMs) / MS_PER_YEAR;
	if (rawT <= 0 || slices.length === 0) return null;
	const fwdSlices: CryptoFittedSviExpirySlice[] = slices
		.filter((s) => s.expiryMs > asOfMs)
		.map((s) => ({
			expiryMs: s.expiryMs,
			forward: s.sviForward
				? (computeCarryAnchoredForward(s.forward, s.forwardCarry, s.tYears) ??
					s.forward)
				: s.forward,
			observedAtMs: s.observedAtMs,
			tYears: s.tYears,
			svi: s.sviForward ?? s.svi,
		}));
	const lo = fwdSlices.filter((s) => s.expiryMs <= endMs).at(-1) ?? null;
	const hi = fwdSlices.find((s) => s.expiryMs >= endMs) ?? null;
	const evalW = (s: CryptoFittedSviExpirySlice) => {
		const dk = Math.log(barrier / s.forward) - s.svi.m;
		return (
			s.svi.a +
			s.svi.b *
				(s.svi.rho * dk + Math.sqrt(dk * dk + s.svi.sigma * s.svi.sigma))
		);
	};
	let wSvi: number | null = null;
	if (lo && hi && lo.expiryMs < hi.expiryMs) {
		const a = computeDiurnalVarianceFraction(
			asOfMs,
			lo.expiryMs,
			endMs,
			hi.expiryMs,
			prof,
		);
		const w1 = evalW(lo);
		const w2 = evalW(hi);
		if (w1 > 0 && w2 >= w1 - 1e-9) wSvi = (1 - a) * w1 + a * w2;
	}
	if (wSvi === null && hi && hi.tYears / rawT <= 4.0) {
		const rel =
			computeDiurnalVarianceMultiplier(asOfMs, endMs, prof) /
			Math.max(
				1e-6,
				computeDiurnalVarianceMultiplier(asOfMs, hi.expiryMs, prof),
			);
		const wHi = evalW(hi);
		if (wHi > 0) wSvi = wHi * (rawT / hi.tYears) * rel;
	}
	if (wSvi === null || wSvi <= 0) return null;
	const iv = Math.sqrt((wSvi * vrpRatio) / rawT);
	return Number.isFinite(iv) && iv > 0.05 && iv < 3.5 ? iv : null;
}

/** Trap #2 fix: paginate /v2/trades with cursor until asOfMs - 4h or exhausted. */
export async function fetchPaginatedTrades(
	conditionId: string,
	yesTokenId: string,
	asOfMs: number,
	onErr: () => void,
	opts: HttpRequestOpts & { readonly maxPages?: number } = {},
): Promise<{
	readonly prints: TradePrint[];
	readonly truncatedBeforeAsOf: boolean;
	readonly coversAsOf: boolean;
}> {
	const yesLower = yesTokenId.toLowerCase();
	const out: TradePrint[] = [];
	const cutoffMs = asOfMs - 4 * HOUR_MS;
	const maxPages = opts.maxPages ?? 8;
	let cursor: string | null = null;
	let truncated = false;
	for (let pg = 0; pg < maxPages; pg += 1) {
		const qs = new URLSearchParams({
			condition: conditionId,
			taker_only: "false",
			limit: "1000",
		});
		if (cursor) qs.set("cursor", cursor);
		const res = await fetchJson<{
			data?: Array<Record<string, unknown>>;
			pagination?: { next_cursor?: string | null };
			next_cursor?: string | null;
		}>(`${DATA_API}/v2/trades?${qs}`, onErr, {
			minGapMs: 65,
			maxConc: 6,
			...opts,
		});
		if (res === null) {
			truncated = true;
			break;
		}
		const rows = Array.isArray(res.data) ? res.data : [];
		let minTs = Number.POSITIVE_INFINITY;
		for (const r of rows) {
			const rawTs = Number(r.timestamp);
			const tsMs =
				Number.isFinite(rawTs) && rawTs > 0
					? rawTs > 1e12
						? Math.floor(rawTs)
						: Math.floor(rawTs * 1000)
					: 0;
			const px = num(r.price);
			const sz = num(r.size);
			if (tsMs <= 0 || px <= 0 || px >= 1 || sz <= 0) continue;
			if (tsMs < minTs) minTs = tsMs;
			const tok = String(r.token_id ?? r.asset ?? "").toLowerCase();
			const os = String(r.outcome ?? "").toLowerCase();
			const ypx = tok
				? tok === yesLower
					? px
					: 1 - px
				: os === "yes"
					? px
					: os === "no"
						? 1 - px
						: null;
			if (ypx !== null && ypx > 0 && ypx < 1)
				out.push({ tsMs, price: ypx, size: sz });
		}
		cursor = res.pagination?.next_cursor ?? res.next_cursor ?? null;
		if (!cursor || rows.length === 0) break;
		if (minTs <= cutoffMs) break;
		if (pg === maxPages - 1) truncated = true;
	}
	out.sort((a, b) => a.tsMs - b.tsMs);
	const firstTs = out[0]?.tsMs ?? Number.POSITIVE_INFINITY;
	return {
		prints: out,
		truncatedBeforeAsOf: truncated,
		coversAsOf: firstTs <= asOfMs,
	};
}

async function fetchMidFallback(
	tokenId: string,
	asOfMs: number,
	onErr: () => void,
): Promise<number | null> {
	const endS = Math.floor(asOfMs / 1000);
	const raw = await fetchJson<{
		data?: Array<{ timestamp?: number; price?: number }>;
	}>(
		`${DATA_API}/v2/prices-history?token_id=${tokenId}&start=${endS - 14_400}&end=${endS}&bucket_seconds=300`,
		onErr,
		{ maxRetries: 1, minGapMs: 70, maxConc: 5 },
	);
	let bestTs = 0;
	let bestPx: number | null = null;
	for (const pt of raw?.data ?? []) {
		const rawT = Number(pt.timestamp);
		const ts =
			Number.isFinite(rawT) && rawT > 0
				? rawT > 1e12
					? rawT
					: rawT * 1000
				: 0;
		const px = num(pt.price);
		if (ts > 0 && ts <= asOfMs && px > 0 && px < 1 && ts >= bestTs) {
			bestTs = ts;
			bestPx = px;
		}
	}
	return bestPx;
}

function pickCausalMid(
	prints: readonly TradePrint[],
	asOfMs: number,
): number | null {
	let last: TradePrint | null = null;
	for (const p of prints) {
		if (p.tsMs > asOfMs) break;
		if (p.tsMs >= asOfMs - 4 * HOUR_MS) last = p;
	}
	return last ? last.price : null;
}

// ---------------------------------------------------------------------------
// Runners: census & full historical-expand OOS harness
// ---------------------------------------------------------------------------

async function runCensusMode(opts: CliArgs): Promise<Record<string, unknown>> {
	const started = Date.now();
	softDeadlineMs = started + opts.softDeadlineSec * 1000;
	const errs = { gamma: 0 };
	const disc = await discoverFullBarrierCorpus(opts.assets, () => {
		errs.gamma += 1;
	});
	return {
		mode: "census",
		assets: opts.assets,
		elapsedSec: r2((Date.now() - started) / 1000),
		eventCount: disc.eventCount,
		marketCount: disc.markets.length,
		minEndDate: disc.minEndDate,
		maxEndDate: disc.maxEndDate,
		bySymbol: disc.bySymbol,
		byCadence: disc.byCadence,
		byQuarter: disc.byQuarter,
		byTickSize: disc.byTickSize,
		discoveredSeriesIds: disc.discoveredSeriesIds,
		pagesScanned: disc.pagesScanned,
		rawEventsSeen: disc.rawEventsSeen,
		unmatchedBarrierCount: disc.unmatchedBarrierCount,
		unmatchedSample: disc.unmatchedSample,
		errorsBySource: errs,
		httpStats,
	};
}

function compactStats(s: ExpandedStats) {
	return {
		nQ: s.nQuoted,
		nF: s.nFills,
		fPct: s.fillRatePct,
		nEv: s.nEvents,
		net: s.netPnlUsd,
		raw: s.rawNetPnlUsd,
		roi: s.roiPct,
		wr: s.winRatePct,
		p: s.avgFillPrice,
		mp: s.avgModelProb,
		lF: s.nLossFills,
		lEv: s.nLossEvents,
		lUsd: s.totalLossUsd,
		mxL: s.maxSingleEventLossUsd,
		dd: s.maxDrawdownUsd,
		r3: s.ruleOf3LossUpperBoundPct,
		t: s.tStat,
		tBN: s.tBonfNorm,
		tBS: s.tBonfStudent,
		okT: s.passesTBonf,
		dsr: s.dsr,
		ex3: s.exBest3,
		ex5: s.exBest5,
		h1: s.h1NetPnlUsd,
		h2: s.h2NetPnlUsd,
		n95: s.n95,
		nZ2: s.nStarZ2,
		m: s.avgMarkout,
	};
}

export function serializeBounded(
	payload: Record<string, unknown>,
	maxBytes = MAX_RESULT_BYTES,
): string {
	let json = JSON.stringify(payload);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	const c = { ...payload } as Record<string, unknown>;
	delete c.unmatchedSample;
	delete c.stratBreakdown;
	json = JSON.stringify(c);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	delete c.plateau;
	delete c.worstEvents;
	json = JSON.stringify(c);
	if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
	return JSON.stringify({
		mode: payload.mode,
		truncated: true,
		originalBytes: Buffer.byteLength(json, "utf8"),
		verdict: payload.verdict ?? null,
	});
}

async function runHistoricalExpand(
	opts: CliArgs,
): Promise<Record<string, unknown>> {
	const started = Date.now();
	softDeadlineMs = started + opts.softDeadlineSec * 1000;
	const errs: Record<string, number> = {
		gamma: 0,
		binance1h: 0,
		binance5m: 0,
		binance1m: 0,
		binanceFapi: 0,
		deribitFut: 0,
		deribitHist: 0,
		dataApi: 0,
	};
	const rec = (k: keyof typeof errs) => () => {
		errs[k] = (errs[k] ?? 0) + 1;
	};

	const disc = await discoverFullBarrierCorpus(opts.assets, rec("gamma"));
	let allMkts = disc.markets;
	if (opts.maxEvents > 0) {
		const evEnds = new Map<string, number>();
		for (const m of allMkts)
			evEnds.set(m.eventId, Math.max(evEnds.get(m.eventId) ?? 0, m.endMs));
		const keep = new Set(
			[...evEnds.entries()]
				.sort((a, b) => b[1] - a[1])
				.slice(0, opts.maxEvents)
				.map((x) => x[0]),
		);
		allMkts = allMkts.filter((m) => keep.has(m.eventId));
	}

	const syms = [...new Set(allMkts.map((m) => m.symbol))];
	const minWinMs = allMkts.reduce(
		(mn, m) => Math.min(mn, m.windowStartMs),
		Number.POSITIVE_INFINITY,
	);
	const minEndMs = allMkts.reduce(
		(mn, m) => Math.min(mn, m.endMs),
		Number.POSITIVE_INFINITY,
	);
	const maxEndMs = allMkts.reduce((mx, m) => Math.max(mx, m.endMs), 0);

	const k1hBySym = new Map<string, Kline[]>();
	const k5mBySym = new Map<string, Kline[]>();
	const rvBySym = new Map<string, HourlyRealizedVarianceBar[]>();
	const bnFundBySym = new Map<string, BinanceFunding[]>();
	const dbFundBySym = new Map<string, DeribitFunding[]>();
	const dbIdxBySym = new Map<string, Map<number, number>>();
	const dbQBySym = new Map<string, DeribitQSeries[]>();
	const symWithNoBinance = new Set<string>();

	await mapPool(
		syms,
		4,
		async (sym) => {
			const mList = allMkts.filter((m) => m.symbol === sym);
			const sMinW = Math.min(...mList.map((m) => m.windowStartMs)) - 8 * DAY_MS;
			const sMinE = Math.min(...mList.map((m) => m.endMs));
			const sMaxE = Math.max(...mList.map((m) => m.endMs));
			const [k1h, bnF] = await Promise.all([
				fetchBinanceKlinesRange(sym, "1h", sMinW, sMaxE, rec("binance1h"), 45),
				fetchBinanceFunding(
					sym,
					sMinE - 10 * DAY_MS,
					sMaxE,
					rec("binanceFapi"),
				),
			]);
			if (k1h.length < 20) {
				symWithNoBinance.add(sym);
				return;
			}
			k1hBySym.set(sym, k1h);
			bnFundBySym.set(sym, bnF);
			const k5Win = CORE4.has(sym) ? 240 : 90;
			const k5 = await fetchBinanceKlinesRange(
				sym,
				"5m",
				Math.max(sMinE - 31 * DAY_MS, sMaxE - k5Win * 1000 * 300_000),
				sMaxE,
				rec("binance5m"),
				k5Win,
			);
			k5mBySym.set(sym, k5);
			rvBySym.set(sym, aggregateKlinesToHourlyRv(k5.length > 200 ? k5 : k1h));
			if (sym === "BTCUSDT" || sym === "ETHUSDT") {
				const ccy: "BTC" | "ETH" = sym === "BTCUSDT" ? "BTC" : "ETH";
				const qSpecs = listQuarterlies(ccy, sMinE - 10 * DAY_MS, sMaxE);
				const [dbF, ...qBars] = await Promise.all([
					fetchDeribitFunding(
						ccy,
						sMinE - 10 * DAY_MS,
						sMaxE,
						rec("deribitFut"),
					),
					...qSpecs.map((q) =>
						fetchDeribitTv(
							q.name,
							sMinE - 10 * DAY_MS,
							sMaxE,
							rec("deribitFut"),
						),
					),
				]);
				dbFundBySym.set(sym, dbF);
				dbIdxBySym.set(sym, new Map(dbF.map((r) => [r.tsMs, r.indexPrice])));
				dbQBySym.set(
					sym,
					qSpecs.map((q, i) => ({
						expiryMs: q.expiryMs,
						bars: qBars[i] ?? [],
					})),
				);
			}
		},
		180_000,
	);

	interface Cand {
		readonly m: RawBarrierMarket;
		spot: number;
		spotMs: number;
		readonly rv7: number;
		readonly rv24: number;
		readonly s1h7: number;
		readonly s1h24: number;
		readonly trail7d: number;
		readonly prof: DiurnalVarianceProfile;
		readonly dMult: number;
		readonly datedCarry: number | null;
		readonly rnCarry: number;
		readonly carryRank: number;
		readonly absLogM: number;
	}
	const profCache = new Map<string, DiurnalVarianceProfile>();
	const getProf = (
		sym: string,
		asOfMs: number,
		rv: readonly HourlyRealizedVarianceBar[],
	) => {
		const profAsOfMs = dayFloorMs(asOfMs);
		const k = `${sym}:${profAsOfMs}`;
		const cached = profCache.get(k);
		if (cached) return cached;
		const p = buildDayFlooredDiurnalProfile(rv, asOfMs);
		profCache.set(k, p);
		return p;
	};

	let excludedTouched = 0;
	let excludedNoBinance = 0;
	const byEvent = new Map<string, Cand[]>();
	for (const m of allMkts) {
		if (symWithNoBinance.has(m.symbol)) {
			excludedNoBinance += 1;
			continue;
		}
		const k1h = k1hBySym.get(m.symbol) ?? [];
		const k5m = k5mBySym.get(m.symbol) ?? [];
		const rvAll = rvBySym.get(m.symbol) ?? [];
		const i5 = causalLastIdx(k5m, m.asOfMs, (b) => b.closeMs);
		const i1 = causalLastIdx(k1h, m.asOfMs, (b) => b.closeMs);
		const spBar =
			i5 >= 0 && m.asOfMs - (k5m[i5]?.closeMs ?? 0) <= 4 * HOUR_MS
				? (k5m[i5] as Kline)
				: i1 >= 0 && m.asOfMs - (k1h[i1]?.closeMs ?? 0) <= 4 * HOUR_MS
					? (k1h[i1] as Kline)
					: null;
		if (!spBar) continue;
		if (
			isBarrierTouchedCausal(
				m.barrier,
				m.touchDir,
				m.windowStartMs,
				m.asOfMs,
				spBar.close,
				k1h,
				k5m,
				[],
			)
		) {
			excludedTouched += 1;
			continue;
		}
		const hi = causalLastIdx(rvAll, m.asOfMs, (h) => h.hourStartMs + HOUR_MS);
		if (hi < 12) continue;
		const sl7 = rvAll.slice(Math.max(0, hi - 167), hi + 1);
		const rv7 = computeRealizedVolFromHourlyRv(sl7);
		const rv24 = computeRealizedVolFromHourlyRv(sl7.slice(-24));
		if (!rv7 || !rv24) continue;
		const s1h7 = hourlyCloseVolFromRvBars(rvAll, hi) ?? rv7;
		const s1h24 =
			hourlyCloseVolFromRvBars(
				rvAll.slice(Math.max(0, hi - 25), hi + 1),
				Math.min(25, hi),
			) ?? s1h7;
		const lagIdx = causalLastIdx(
			rvAll,
			m.asOfMs - 7 * DAY_MS,
			(h) => h.hourStartMs + HOUR_MS,
		);
		const lB = lagIdx >= 0 ? rvAll[lagIdx] : undefined;
		const trail7d =
			lB && lB.close > 0 && m.asOfMs - lB.closeMs > DAY_MS
				? clampAbs(
						Math.log(spBar.close / lB.close) /
							((m.asOfMs - lB.closeMs) / MS_PER_YEAR),
						1.5,
					)
				: 0;
		const prof = getProf(m.symbol, m.asOfMs, rvAll);
		const dMult = computeDiurnalVarianceMultiplier(m.asOfMs, m.endMs, prof);

		let datedCarry: number | null = null;
		let dbFundAnn: number | null = null;
		const dbQ = dbQBySym.get(m.symbol) ?? [];
		const dbIdx = dbIdxBySym.get(m.symbol) ?? new Map<number, number>();
		for (const q of dbQ) {
			if (q.expiryMs - m.asOfMs < 7 * DAY_MS) continue;
			const bi = causalLastIdx(q.bars, m.asOfMs, (b) => b.closeMs);
			if (bi < 0) continue;
			const bar = q.bars[bi] as HourlyBar;
			const ip = dbIdx.get(bar.closeMs);
			if (m.asOfMs - bar.closeMs <= 4 * HOUR_MS && ip && ip > 0) {
				datedCarry = computeAnnualizedForwardCarry(
					ip,
					bar.close,
					(q.expiryMs - bar.closeMs) / MS_PER_YEAR,
					1.5,
				);
				if (datedCarry !== null) break;
			}
		}
		const dfArr = dbFundBySym.get(m.symbol) ?? [];
		const dfi = causalLastIdx(dfArr, m.asOfMs, (r) => r.tsMs);
		if (dfi >= 0) {
			let sum = 0;
			let cnt = 0;
			for (
				let j = dfi;
				j >= 0 && (dfArr[j]?.tsMs ?? 0) > m.asOfMs - DAY_MS;
				j -= 1
			) {
				sum += dfArr[j]?.interest8h ?? 0;
				cnt += 1;
			}
			if (cnt > 0) dbFundAnn = clampAbs((sum / cnt) * 3 * 365, 2.0);
		}
		const bnArr = bnFundBySym.get(m.symbol) ?? [];
		const bni = causalLastIdx(bnArr, m.asOfMs, (r) => r.tsMs);
		let bnFundAnn: number | null = null;
		if (bni >= 0) {
			let sum = 0;
			let cnt = 0;
			for (
				let j = bni;
				j >= 0 && (bnArr[j]?.tsMs ?? 0) > m.asOfMs - DAY_MS;
				j -= 1
			) {
				sum += bnArr[j]?.rateAnn ?? 0;
				cnt += 1;
			}
			if (cnt > 0) bnFundAnn = clampAbs(sum / cnt, 2.0);
		}
		const rnCarry =
			meanNonNull([datedCarry, meanNonNull([bnFundAnn, dbFundAnn])]) ?? 0;
		const tYr = (m.endMs - m.asOfMs) / MS_PER_YEAR;
		const pApprox = oneTouchReflectionProb(
			spBar.close,
			m.barrier,
			rv7,
			tYr,
			false,
		);
		const pFav = Math.max(pApprox, 1 - pApprox);
		const list = byEvent.get(m.eventId) ?? [];
		list.push({
			m,
			spot: spBar.close,
			spotMs: spBar.closeMs,
			rv7,
			rv24,
			s1h7,
			s1h24,
			trail7d,
			prof,
			dMult,
			datedCarry,
			rnCarry,
			carryRank:
				Math.abs(pFav - 0.975) + (pFav >= 0.8 && pFav <= 0.999 ? 0 : 0.25),
			absLogM: Math.abs(Math.log(m.barrier / spBar.close)),
		});
		byEvent.set(m.eventId, list);
	}

	// Prioritize event coverage via round-robin tiers (carry-band strikes first).
	const tiers: Cand[][] = [[], [], [], []];
	for (const list of byEvent.values()) {
		const byCarry = [...list].sort((a, b) => a.carryRank - b.carryRank);
		const picked: Cand[] = [];
		const used = new Set<string>();
		for (const c of byCarry) {
			if (picked.length >= 3) break;
			picked.push(c);
			used.add(c.m.marketId);
		}
		const close = [...list]
			.sort((a, b) => a.absLogM - b.absLogM)
			.find((c) => !used.has(c.m.marketId));
		if (close) picked.push(close);
		for (let t = 0; t < picked.length; t += 1)
			(tiers[t] as Cand[]).push(picked[t] as Cand);
	}
	const selectedRaw = tiers.flat().slice(0, 2400);

	// Sub-5m causal 1m touch scan deduped by (symbol, asOfMs).
	const keys1m = new Map<string, { sym: string; asOfMs: number }>();
	for (const c of selectedRaw) {
		const k = `${c.m.symbol}:${c.m.asOfMs}`;
		if (!keys1m.has(k)) keys1m.set(k, { sym: c.m.symbol, asOfMs: c.m.asOfMs });
	}
	const bars1m = new Map<string, Kline[]>();
	await mapPool(
		[...keys1m.entries()],
		6,
		async ([k, v]) => {
			bars1m.set(
				k,
				await fetchBinanceKlinesRange(
					v.sym,
					"1m",
					v.asOfMs - 10 * 60_000,
					v.asOfMs,
					rec("binance1m"),
					1,
				),
			);
		},
		180_000,
	);
	let excludedSub5m = 0;
	const selected: Cand[] = [];
	for (const c of selectedRaw) {
		const b1 = bars1m.get(`${c.m.symbol}:${c.m.asOfMs}`) ?? [];
		const last1 = b1.at(-1);
		if (last1) {
			c.spot = last1.close;
			c.spotMs = last1.closeMs;
		}
		if (
			isBarrierTouchedCausal(
				c.m.barrier,
				c.m.touchDir,
				c.m.windowStartMs,
				c.m.asOfMs,
				c.spot,
				[],
				[],
				b1,
			)
		) {
			excludedSub5m += 1;
			continue;
		}
		selected.push(c);
	}

	// Chronological event-grouped split: DEV 30% / VAL 35% / HOLDOUT 35%.
	const { assigned, overlapCount } = assignChronologicalEventSplits(
		selected.map((c) => ({
			eventId: c.m.eventId,
			marketId: c.m.marketId,
			eventEndMs: c.m.endMs,
			modelProb: 0.5,
			marketProb: 0.5,
			outcome: c.m.outcome,
		})),
		{ dev: 0.3, val: 0.35, holdout: 0.35 },
	);
	const splitByEv = new Map<string, "DEV" | "VAL" | "HOLDOUT">();
	for (const a of assigned) splitByEv.set(a.eventId, a.split);
	const { assigned: a25 } = assignChronologicalEventSplits(
		selected.map((c) => ({
			eventId: c.m.eventId,
			marketId: c.m.marketId,
			eventEndMs: c.m.endMs,
			modelProb: 0.5,
			marketProb: 0.5,
			outcome: c.m.outcome,
		})),
		{ dev: 0.5, val: 0.25, holdout: 0.25 },
	);
	const h25Ev = new Set(
		a25.filter((x) => x.split === "HOLDOUT").map((x) => x.eventId),
	);

	// Deribit PIT SVI snapshots for BTC/ETH keyed by exact (ccy, asOfMs) — zero same-hour leak.
	const snapMap = new Map<
		string,
		{ ccy: "BTC" | "ETH"; asOfMs: number; maxEnd: number; dc: number | null }
	>();
	for (const c of selected) {
		if (c.m.symbol !== "BTCUSDT" && c.m.symbol !== "ETHUSDT") continue;
		const ccy: "BTC" | "ETH" = c.m.symbol === "BTCUSDT" ? "BTC" : "ETH";
		const k = `${ccy}:${c.m.asOfMs}`;
		const p = snapMap.get(k);
		if (!p)
			snapMap.set(k, {
				ccy,
				asOfMs: c.m.asOfMs,
				maxEnd: c.m.endMs,
				dc: c.datedCarry,
			});
		else if (c.m.endMs > p.maxEnd) p.maxEnd = c.m.endMs;
	}
	const pitSnaps = new Map<string, PitSviExpiry[]>();
	await mapPool(
		[...snapMap.entries()],
		4,
		async ([k, s]) => {
			pitSnaps.set(
				k,
				await fetchDeribitPitSvi(
					s.ccy,
					s.asOfMs,
					s.maxEnd,
					s.dc,
					rec("deribitHist"),
				),
			);
		},
		240_000,
	);

	// Paginated /v2/trades for all selected markets (tier-0 event coverage first).
	let truncBeforeAsOf = 0;
	let coversAsOf = 0;
	let excludedTruncatedOrUncovered = 0;
	let midFallbackUsed = 0;
	const tradeMap = new Map<
		string,
		{
			prints: TradePrint[];
			mid: number | null;
			truncatedBeforeAsOf: boolean;
			coversAsOf: boolean;
		}
	>();
	await mapPool(
		selected,
		6,
		async (c) => {
			const tr = await fetchPaginatedTrades(
				c.m.marketId,
				c.m.yesTokenId,
				c.m.asOfMs,
				rec("dataApi"),
			);
			if (tr.truncatedBeforeAsOf) truncBeforeAsOf += 1;
			if (tr.coversAsOf) coversAsOf += 1;
			const usable = !tr.truncatedBeforeAsOf && tr.coversAsOf;
			let mid = usable ? pickCausalMid(tr.prints, c.m.asOfMs) : null;
			if (usable && mid === null && timeLeft() > 35_000) {
				mid = await fetchMidFallback(
					c.m.yesTokenId,
					c.m.asOfMs,
					rec("dataApi"),
				);
				if (mid !== null) midFallbackUsed += 1;
			}
			tradeMap.set(c.m.marketId, {
				prints: tr.prints,
				mid,
				truncatedBeforeAsOf: tr.truncatedBeforeAsOf,
				coversAsOf: tr.coversAsOf,
			});
		},
		20_000,
	);

	// DEV-only VRP shrinkage ratio (zero VAL/HOLDOUT leakage, diurnal-matched basis).
	const devRatios: number[] = [];
	const devEvs = new Set<string>();
	let sviHits = 0;
	let btcEthWithMid = 0;
	for (const c of selected) {
		const tm = tradeMap.get(c.m.marketId);
		if (!tm || tm.truncatedBeforeAsOf || !tm.coversAsOf || tm.mid === null)
			continue;
		if (c.m.symbol === "BTCUSDT" || c.m.symbol === "ETHUSDT") {
			btcEthWithMid += 1;
			const ccy: "BTC" | "ETH" = c.m.symbol === "BTCUSDT" ? "BTC" : "ETH";
			const slices = pitSnaps.get(`${ccy}:${c.m.asOfMs}`) ?? [];
			const rawIv = extractBarrierSviIv(
				slices,
				c.m.barrier,
				c.m.asOfMs,
				c.m.endMs,
				c.prof,
				1.0,
			);
			if (rawIv !== null) {
				sviHits += 1;
				if (splitByEv.get(c.m.eventId) === "DEV") {
					const rvA = Math.sqrt(0.5 * c.rv24 * c.rv24 + 0.5 * c.rv7 * c.rv7);
					if (rvA > 0) {
						devRatios.push((rvA * rvA * c.dMult) / (rawIv * rawIv));
						devEvs.add(c.m.eventId);
					}
				}
			}
		}
	}
	const rawDevMed = devEvs.size >= 20 ? median(devRatios) : null;
	const vrpDev =
		rawDevMed !== null
			? Math.max(0.35, Math.min(1.25, rawDevMed))
			: FROZEN_DEV_VRP_RATIO;

	// Evaluate primary, sensitivities, plateau grid (9 cells), models, and splits.
	const sensDefs: readonly { key: string; opts: MakerSimOpts }[] = [
		{
			key: "maker_strict",
			opts: {
				makerOffset: 0.005,
				minEdge: 0.005,
				strictThrough: true,
				tickMode: "market",
				minFillShares: 0,
				latencyMs: 60_000,
			},
		},
		{
			key: "maker_size50",
			opts: {
				makerOffset: 0.005,
				minEdge: 0.005,
				strictThrough: true,
				tickMode: "market",
				minFillShares: 50,
				latencyMs: 60_000,
			},
		},
		{
			key: "maker_queue200",
			opts: {
				makerOffset: 0.005,
				minEdge: 0.005,
				strictThrough: true,
				tickMode: "market",
				minFillShares: 200,
				minDistinctPrints: 2,
				latencyMs: 60_000,
			},
		},
		{
			key: "maker_lat300s",
			opts: {
				makerOffset: 0.005,
				minEdge: 0.005,
				strictThrough: true,
				tickMode: "market",
				minFillShares: 0,
				latencyMs: 300_000,
			},
		},
		{
			key: "maker_tick010",
			opts: {
				makerOffset: 0.005,
				minEdge: 0.005,
				strictThrough: true,
				tickMode: "coarse_010",
				minFillShares: 0,
				latencyMs: 60_000,
			},
		},
		{
			key: "maker_tick001",
			opts: {
				makerOffset: 0.005,
				minEdge: 0.005,
				strictThrough: true,
				tickMode: "fine_001",
				minFillShares: 0,
				latencyMs: 60_000,
			},
		},
		{
			key: "maker_touch",
			opts: {
				makerOffset: 0.005,
				minEdge: 0.005,
				strictThrough: false,
				tickMode: "market",
				minFillShares: 0,
				latencyMs: 60_000,
			},
		},
	];
	const offsets = [0.003, 0.005, 0.01] as const;
	const edges = [0.003, 0.005, 0.01] as const;
	const mkArr = () => ({ q: 0, tr: [] as SimulatedTrade[] });
	const sensOos = Object.fromEntries(sensDefs.map((d) => [d.key, mkArr()]));
	const takerOos = mkArr();
	const naiveOos = mkArr();
	const momOos = mkArr();
	const gridOos: Record<string, { q: number; tr: SimulatedTrade[] }> = {};
	for (const o of offsets)
		for (const e of edges) gridOos[`${o}_${e}`] = mkArr();
	const splitB = {
		DEV: mkArr(),
		VAL: mkArr(),
		HOLDOUT: mkArr(),
		H25: mkArr(),
		ALL_0666: mkArr(),
	};
	const calOos: CalibrationObservation[] = [];

	for (const c of selected) {
		const tm = tradeMap.get(c.m.marketId);
		if (!tm) continue;
		if (tm.truncatedBeforeAsOf || !tm.coversAsOf) {
			excludedTruncatedOrUncovered += 1;
			continue;
		}
		if (tm.mid === null) continue;
		const midYes = tm.mid;
		const isNo = midYes < 0.5;
		const midSide = isNo ? 1 - midYes : midYes;
		const printsSide = isNo
			? tm.prints.map((p) => ({
					tsMs: p.tsMs,
					price: r4(1 - p.price),
					size: p.size,
				}))
			: tm.prints;
		const outcomeSideVal: 0 | 1 = isNo
			? c.m.outcome === 0
				? 1
				: 0
			: c.m.outcome;
		const outcomeSide = isNo ? "NO" : "YES";
		const sp = splitByEv.get(c.m.eventId) ?? "HOLDOUT";
		const isOos = sp === "VAL" || sp === "HOLDOUT";
		const tYr = (c.m.endMs - c.m.asOfMs) / MS_PER_YEAR;
		const ccy =
			c.m.symbol === "BTCUSDT"
				? "BTC"
				: c.m.symbol === "ETHUSDT"
					? "ETH"
					: null;
		const slices = ccy ? (pitSnaps.get(`${ccy}:${c.m.asOfMs}`) ?? []) : [];
		const sviDev = ccy
			? extractBarrierSviIv(
					slices,
					c.m.barrier,
					c.m.asOfMs,
					c.m.endMs,
					c.prof,
					vrpDev,
				)
			: null;
		const sviFrz = ccy
			? extractBarrierSviIv(
					slices,
					c.m.barrier,
					c.m.asOfMs,
					c.m.endMs,
					c.prof,
					FROZEN_DEV_VRP_RATIO,
				)
			: null;
		const pYesCarry = pricePr1000Barrier({
			variant: "pr1000_bgk_vrp_carry",
			barrier: c.m.barrier,
			touchDir: c.m.touchDir,
			spot: c.spot,
			spotMs: c.spotMs,
			rv24: c.rv24,
			rv7: c.rv7,
			endMs: c.m.endMs,
			asOfMs: c.m.asOfMs,
			diurnalMult: c.dMult,
			rnCarryAnn: c.rnCarry,
			trail7dAnn: c.trail7d,
			sviIvAnn: sviDev,
		});
		const pYesFrz = pricePr1000Barrier({
			variant: "pr1000_bgk_vrp_carry",
			barrier: c.m.barrier,
			touchDir: c.m.touchDir,
			spot: c.spot,
			spotMs: c.spotMs,
			rv24: c.rv24,
			rv7: c.rv7,
			endMs: c.m.endMs,
			asOfMs: c.m.asOfMs,
			diurnalMult: c.dMult,
			rnCarryAnn: c.rnCarry,
			trail7dAnn: c.trail7d,
			sviIvAnn: sviFrz,
		});
		const pYesMom = pricePr1000Barrier({
			variant: "pr1000_bgk_rv_mom",
			barrier: c.m.barrier,
			touchDir: c.m.touchDir,
			spot: c.spot,
			spotMs: c.spotMs,
			rv24: c.rv24,
			rv7: c.rv7,
			endMs: c.m.endMs,
			asOfMs: c.m.asOfMs,
			diurnalMult: c.dMult,
			rnCarryAnn: c.rnCarry,
			trail7dAnn: c.trail7d,
			sviIvAnn: null,
		});
		if (pYesCarry !== null && isOos) {
			calOos.push({
				eventId: c.m.eventId,
				marketId: c.m.marketId,
				eventEndMs: c.m.endMs,
				modelProb: pYesCarry,
				marketProb: midYes,
				outcome: c.m.outcome,
			});
		}
		if (midSide < 0.94 || midSide > 0.995) continue;

		if (pYesFrz !== null) {
			const res = simulateExpandedMakerFill(
				c.m,
				outcomeSide,
				midSide,
				clampProb(isNo ? 1 - pYesFrz : pYesFrz),
				outcomeSideVal,
				printsSide,
				sensDefs[0]?.opts as MakerSimOpts,
			);
			if (res.quoted) splitB.ALL_0666.q += 1;
			if (res.trade) splitB.ALL_0666.tr.push(res.trade);
		}
		if (pYesCarry !== null) {
			const mp = clampProb(isNo ? 1 - pYesCarry : pYesCarry);
			const base = simulateExpandedMakerFill(
				c.m,
				outcomeSide,
				midSide,
				mp,
				outcomeSideVal,
				printsSide,
				sensDefs[0]?.opts as MakerSimOpts,
			);
			if (base.quoted) splitB[sp].q += 1;
			if (base.trade) splitB[sp].tr.push(base.trade);
			if (h25Ev.has(c.m.eventId)) {
				if (base.quoted) splitB.H25.q += 1;
				if (base.trade) splitB.H25.tr.push(base.trade);
			}
			if (isOos) {
				for (const d of sensDefs) {
					const r =
						d.key === "maker_strict"
							? base
							: simulateExpandedMakerFill(
									c.m,
									outcomeSide,
									midSide,
									mp,
									outcomeSideVal,
									printsSide,
									d.opts,
								);
					if (r.quoted)
						(sensOos[d.key] as { q: number; tr: SimulatedTrade[] }).q += 1;
					if (r.trade)
						(sensOos[d.key] as { q: number; tr: SimulatedTrade[] }).tr.push(
							r.trade,
						);
				}
				const tk = simulateTakerDiagnostic(
					c.m,
					outcomeSide,
					midSide,
					mp,
					outcomeSideVal,
					printsSide,
				);
				if (tk.quoted) takerOos.q += 1;
				if (tk.trade) takerOos.tr.push(tk.trade);
				for (const o of offsets) {
					for (const e of edges) {
						const cell = gridOos[`${o}_${e}`] as {
							q: number;
							tr: SimulatedTrade[];
						};
						const r =
							o === 0.005 && e === 0.005
								? base
								: simulateExpandedMakerFill(
										c.m,
										outcomeSide,
										midSide,
										mp,
										outcomeSideVal,
										printsSide,
										{ makerOffset: o, minEdge: e },
									);
						if (r.quoted) cell.q += 1;
						if (r.trade) cell.tr.push(r.trade);
					}
				}
			}
		}
		if (isOos) {
			const mpN = priceNaiveHvBarrierForOutcome({
				spot: c.spot,
				barrier: c.m.barrier,
				isNo,
				tRemYears: tYr,
				s1h7: c.s1h7,
				s1h24: c.s1h24,
			});
			const rN = simulateExpandedMakerFill(
				c.m,
				outcomeSide,
				midSide,
				mpN,
				outcomeSideVal,
				printsSide,
				sensDefs[0]?.opts as MakerSimOpts,
			);
			if (rN.quoted) naiveOos.q += 1;
			if (rN.trade) naiveOos.tr.push(rN.trade);
			if (pYesMom !== null) {
				const rM = simulateExpandedMakerFill(
					c.m,
					outcomeSide,
					midSide,
					clampProb(isNo ? 1 - pYesMom : pYesMom),
					outcomeSideVal,
					printsSide,
					sensDefs[0]?.opts as MakerSimOpts,
				);
				if (rM.quoted) momOos.q += 1;
				if (rM.trade) momOos.tr.push(rM.trade);
			}
		}
	}

	const mkStats = (
		b: { q: number; tr: SimulatedTrade[] },
		mode: "maker_only" | "taker_diagnostic" = "maker_only",
	) =>
		computeExpandedStats(b.tr, {
			executionMode: mode,
			nQuoted: b.q,
			trialCount: CUMULATIVE_TRIALS,
		});
	const primaryTr = (
		sensOos.maker_strict as { q: number; tr: SimulatedTrade[] }
	).tr;
	const primaryStats = mkStats(
		sensOos.maker_strict as { q: number; tr: SimulatedTrade[] },
	);
	const size50Stats = mkStats(
		sensOos.maker_size50 as { q: number; tr: SimulatedTrade[] },
	);
	const tick010Stats = mkStats(
		sensOos.maker_tick010 as { q: number; tr: SimulatedTrade[] },
	);

	// CSCV PBO across 11 strategies (9 plateau cells + naive_hv + rv_mom) on union of OOS events.
	const stratMaps = [
		...Object.values(gridOos).map((g) => eventReturnMap(g.tr)),
		eventReturnMap(naiveOos.tr),
		eventReturnMap(momOos.tr),
	];
	const evEnd = new Map<string, number>();
	for (const tr of [
		...Object.values(gridOos).flatMap((g) => g.tr),
		...naiveOos.tr,
		...momOos.tr,
	])
		evEnd.set(tr.eventId, Math.max(evEnd.get(tr.eventId) ?? 0, tr.eventEndMs));
	const orderedEvIds = [...evEnd.entries()]
		.sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
		.map((x) => x[0]);
	const pbo = computeCscvPbo(
		stratMaps.map((mp) => orderedEvIds.map((id) => mp.get(id) ?? 0)),
		8,
	);

	// Stratified breakdowns of primary OOS.
	const filterStats = (fn: (t: SimulatedTrade) => boolean) => {
		const sub = primaryTr.filter(fn);
		return compactStats(
			computeExpandedStats(sub, {
				executionMode: "maker_only",
				nQuoted: sub.length,
				trialCount: CUMULATIVE_TRIALS,
			}),
		);
	};
	const stratBreakdown = {
		btcEth: filterStats(
			(t) => t.symbol === "BTCUSDT" || t.symbol === "ETHUSDT",
		),
		solXrpOther: filterStats(
			(t) => t.symbol !== "BTCUSDT" && t.symbol !== "ETHUSDT",
		),
		daily: filterStats((t) => t.cadence === "daily"),
		weekly: filterStats((t) => t.cadence === "weekly"),
		monthlyPlus: filterStats(
			(t) => t.cadence === "monthly" || t.cadence === "quarterly_plus",
		),
		bySymbol: Object.fromEntries(
			[...new Set(primaryTr.map((t) => t.symbol))].map((s) => {
				const st = filterStats((t) => t.symbol === s);
				return [
					s,
					{ nEv: st.nEv, nF: st.nF, net: st.net, roi: st.roi, lEv: st.lEv },
				];
			}),
		),
	};
	const calRep = evaluateFairValueCalibration(calOos, {
		modelId: "pr1000_bgk_vrp_carry",
		modelSemver: "1.0.0",
		testedScope: "OOS pre-touch barrier corpus",
		notTested: "live queue priority",
		trialCount: CUMULATIVE_TRIALS,
		minEvents: 30,
	});
	const splitCounts = { DEV: 0, VAL: 0, HOLDOUT: 0 };
	for (const s of splitByEv.values()) splitCounts[s] += 1;

	return {
		mode: "historical-expand",
		assets: opts.assets,
		primaryExecution: MAKER_PRIMARY_LABEL,
		takerFlag: TAKER_DIAGNOSTIC_FLAG,
		meta: {
			elapsedSec: r2((Date.now() - started) / 1000),
			corpusEvents: disc.eventCount,
			corpusMarkets: disc.markets.length,
			minEndDate: disc.minEndDate,
			maxEndDate: disc.maxEndDate,
			minEndMs: Number.isFinite(minEndMs)
				? new Date(minEndMs).toISOString().slice(0, 10)
				: null,
			maxEndMs:
				maxEndMs > 0 ? new Date(maxEndMs).toISOString().slice(0, 10) : null,
			minWinMs: Number.isFinite(minWinMs)
				? new Date(minWinMs).toISOString().slice(0, 10)
				: null,
			discoveredSeriesIds: disc.discoveredSeriesIds,
			byTickSize: disc.byTickSize,
			unsupportedBinanceSymbols: [...symWithNoBinance].sort(),
			excludedNoBinance,
			excludedTouched,
			excludedSub5m,
			selectedMarkets: selected.length,
			tapesFetched: tradeMap.size,
			truncBeforeAsOf,
			coversAsOf,
			excludedTruncatedOrUncovered,
			midFallbackUsed,
			splitEvents: splitCounts,
			overlapCount,
			vrpDev: r4(vrpDev),
			devSviEvents: devEvs.size,
			sviCoveragePct:
				btcEthWithMid > 0 ? r1((sviHits / btcEthWithMid) * 100) : 0,
			trials: {
				prior: PRIOR_CUMULATIVE_TRIALS,
				inRun: IN_RUN_TRIALS,
				cumulative: CUMULATIVE_TRIALS,
			},
			errorsBySource: errs,
			httpStats,
		},
		calibrationOos: {
			nEv: calRep.overall.nEvents,
			nObs: calRep.overall.nObservations,
			mBrier:
				calRep.overall.modelBrier !== null
					? r4(calRep.overall.modelBrier)
					: null,
			kBrier:
				calRep.overall.marketBrier !== null
					? r4(calRep.overall.marketBrier)
					: null,
			brT:
				calRep.overall.brierEventTStat !== null
					? r2(calRep.overall.brierEventTStat)
					: null,
			mLL:
				calRep.overall.modelLogLoss !== null
					? r4(calRep.overall.modelLogLoss)
					: null,
			kLL:
				calRep.overall.marketLogLoss !== null
					? r4(calRep.overall.marketLogLoss)
					: null,
			ece:
				calRep.overall.eceModel !== null ? r4(calRep.overall.eceModel) : null,
		},
		oosSensitivity: {
			...Object.fromEntries(
				sensDefs.map((d) => [
					d.key,
					compactStats(
						mkStats(sensOos[d.key] as { q: number; tr: SimulatedTrade[] }),
					),
				]),
			),
			taker_diag: compactStats(mkStats(takerOos, "taker_diagnostic")),
			naive_hv: compactStats(mkStats(naiveOos)),
			rv_mom: compactStats(mkStats(momOos)),
		},
		splits: Object.fromEntries(
			Object.entries(splitB).map(([k, v]) => [k, compactStats(mkStats(v))]),
		),
		plateau: Object.fromEntries(
			Object.entries(gridOos).map(([k, v]) => {
				const st = mkStats(v);
				return [
					k,
					{
						nEv: st.nEvents,
						nF: st.nFills,
						net: st.netPnlUsd,
						roi: st.roiPct,
						lEv: st.nLossEvents,
						t: st.tStat,
					},
				];
			}),
		),
		pbo,
		stratBreakdown,
		worstEvents: primaryStats.worstEvents,
		verdict: classifyExpandedBarrierVerdict({
			primary: primaryStats,
			size50: size50Stats,
			tick010: tick010Stats,
			pbo,
			testedScope: `Uncapped ${opts.assets} resolved barrier corpus (OOS=VAL+HOLDOUT ${splitCounts.VAL + splitCounts.HOLDOUT} ev, 0 overlap, DEV VRP=${r4(vrpDev)}, paginated /v2/trades, Gamma tick_size, fd=0.01 taker diag)`,
			notTested:
				"Live L2 queue priority, partial fills, MERGE recycling, Chainlink TWAP-60s basis, Deribit SVI for non-BTC/ETH alts",
			reopenCondition:
				"If CONDITIONAL_GO_PREVIEW_PAPER, run $0-risk maker_only poly.crypto-barrier paper lane (>=100 settled events) with persisted live tick_size & queue depth before any live capital review",
		}),
	};
}

async function main(): Promise<void> {
	const opts = parseCliArgs(process.argv.slice(2));
	const out =
		opts.mode === "fixture"
			? runFixtureMode()
			: opts.mode === "census"
				? await runCensusMode(opts)
				: await runHistoricalExpand(opts);
	const json = serializeBounded(out);
	const outFile = process.env.POLY_RESEARCH_RESULT_FILE;
	if (outFile) {
		writeFileSync(outFile, json, "utf8");
		console.log(
			`[go1000-expand] wrote ${Buffer.byteLength(json, "utf8")} bytes`,
		);
	} else {
		console.log(json);
	}
	const v = out.verdict as ExpandedVerdict | undefined;
	console.log(
		`[go1000-expand] done mode=${opts.mode} verdict=${v?.verdict ?? "CENSUS"} gate=${v?.capitalGate ?? "BLOCK RELEASE"}`,
	);
}

const isMain =
	typeof process.argv[1] === "string" &&
	process.argv[1].length > 0 &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (process.env.POLY_RESEARCH_RESULT_FILE || isMain) {
	main().catch((err) => {
		console.error(
			"[go1000-expand] fatal:",
			err instanceof Error ? (err.stack ?? err.message) : String(err),
		);
		process.exit(1);
	});
}
