// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/crypto-digital-market-parser`
 * Purpose: Pure, zero-import Polymarket BTC/ETH digital expiry market parser,
 *   Deribit option expiry/IV interpolation helpers, and closed-form BS + t3
 *   digital pricing shared between the live `binance-deribit-fair-value-feed.ts`
 *   adapter and hosted catalog backtests (`scripts/quant/external-signals.ts`,
 *   `scripts/quant/catalog-replay-lib.ts`).
 * Scope: Pure TypeScript only. Zero imports, zero I/O, zero clocks.
 * Links: work/items/story.5069, work/items/story.5074
 * @public
 */

export const BINANCE_DERIBIT_SOURCE_ID = "binance_deribit:bs_iv";
export const BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID =
	"binance_deribit:rv_svi_total_var_ensemble";
export const CRYPTO_FAIR_FORWARD_VRP_SOURCE_ID =
	"crypto_fair:rv_svi_forward_vrp_ensemble";
export const CRYPTO_FAIR_FORWARD_FUNDING_VRP_SOURCE_ID =
	"crypto_fair:rv_svi_forward_funding_vrp_ensemble";
export const CRYPTO_FAIR_BARRIER_DRIFTED_BGK_SOURCE_ID =
	"crypto_fair:barrier_drifted_sv_t3_bgk";

export type BinanceDeribitPricingMode = "bs_iv" | "rv_svi_total_var_ensemble";
export type CryptoFairValuePricingMode =
	| "bs_iv"
	| "rv_svi_total_var_ensemble"
	| "rv_svi_forward_vrp_ensemble"
	| "rv_svi_forward_funding_vrp_ensemble";

export type CryptoSpotSymbol = "BTCUSDT" | "ETHUSDT";
export type CryptoDeribitCurrency = "BTC" | "ETH";

export interface CryptoDigitalMarketInfoLike {
	readonly conditionId: string;
	readonly marketTitle?: string | null | undefined;
	readonly eventTitle?: string | null | undefined;
	readonly marketSlug?: string | null | undefined;
	readonly eventSlug?: string | null | undefined;
	readonly groupItemTitle?: string | null | undefined;
	readonly sportsMarketType: string | null;
	readonly endDate?: string | null | undefined;
	readonly outcomes: readonly [string, string];
}

export interface CryptoDigitalMarketSpec {
	readonly conditionId: string;
	readonly symbol: CryptoSpotSymbol;
	readonly currency: CryptoDeribitCurrency;
	readonly strike: number;
	readonly direction: "above" | "below";
	readonly inverted: boolean;
	readonly expiryAtMs: number;
}

export interface CryptoOneTouchBarrierMarketSpec {
	readonly contractKind: "one_touch_barrier";
	readonly conditionId: string;
	readonly symbol: CryptoSpotSymbol;
	readonly currency: CryptoDeribitCurrency;
	readonly barrier: number;
	readonly touchDir: "up" | "down";
	readonly inverted: boolean;
	readonly expiryAtMs: number;
}

export type CryptoParsedMarketSpec =
	| ({ readonly contractKind: "digital_above" } & CryptoDigitalMarketSpec)
	| CryptoOneTouchBarrierMarketSpec;

export interface DeribitFuturesCarryData {
	readonly currency: CryptoDeribitCurrency;
	readonly receiptAtMs: number;
	readonly observedAtMs: number;
	readonly indexPrice: number | null;
	readonly datedCarryAnn: number | null;
	readonly datedExpiryMs: number | null;
	readonly deribitFundingAnn: number | null;
	readonly deribitPerpBasis: number | null;
}

export interface BinancePremiumIndexData {
	readonly symbol: CryptoSpotSymbol;
	readonly receiptAtMs: number;
	readonly observedAtMs: number;
	readonly markPrice: number | null;
	readonly indexPrice: number | null;
	readonly binanceFundingAnn: number | null;
	readonly binancePerpBasis: number | null;
}

export interface DeribitStrikePoint {
	readonly strike: number;
	readonly iv: number;
}

export interface DeribitExpirySlice {
	readonly expiry: string;
	readonly expiryMs: number;
	readonly forward: number;
	readonly points: readonly DeribitStrikePoint[];
}

export interface DeribitOptionSurface {
	readonly currency: CryptoDeribitCurrency;
	readonly receiptAtMs: number;
	readonly slices: readonly DeribitExpirySlice[];
}

const DEFAULT_BLEND_WEIGHT_T3 = 0.25;
const DEFAULT_CLAMP_EPS = 1e-4;
const DAY_MS = 86_400_000;
const MS_PER_YEAR = 365 * DAY_MS;
const MIN_SIGMA_ANN = 0.05;
const MAX_SIGMA_ANN = 5.0;
const INV_SQRT_2PI = 0.3989422804014327;

const EXCLUDED_NON_DIGITAL_RE =
	/\b(?:dip|hit|reach|touch|stay|drop|fall|crash|plunge|break|climb|rally|pump|ever|before|by|between|range|up[\s-]+or[\s-]+down|updown|outperform|gas\s+fees?|dominance|green\s+days?|red\s+days?|market\s+cap|fdv|etf|inflows?|outflows?|tvl|tps|transactions?|block|difficulty|halving|hashrate|volume|supply|holders?|addresses?|all[\s-]+time\s+high|ath)\b|\band\s+(?:below|under)\b|[%↑↓]/i;

const DAILY_DIGITAL_EXPIRY_RE =
	/^\s*will\s+(?:the\s+price\s+of\s+)?(bitcoin|btc|ethereum|eth)\s+(?:be|close|end)\s+(above|below|over|under)\s+\$(\d+(?:\.\d+)?)\s*(k)?(?:\s+on\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,?\s+\d{4})?(?:,?\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*(?:et|est|edt|utc))?)?\??\s*$/i;

const HOURLY_DIGITAL_EXPIRY_RE =
	/^\s*(bitcoin|btc|ethereum|eth)\s+(above|below|over|under)\s+\$(\d+(?:\.\d+)?)\s*(k)?\s+on\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,?\s+\d{4})?(?:,?\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*(?:et|est|edt|utc))?\??\s*$/i;

const DERIBIT_EXPIRY_RE = /^(\d{1,2})([A-Z]{3})(\d{2})$/;
const DERIBIT_MONTHS: Readonly<Record<string, number>> = Object.freeze({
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
});

const EXCLUDED_NON_BARRIER_RE =
	/\b(?:eth\s*\/\s*btc|btc\s*\/\s*eth|outperform|vs\.?|up\s+or\s+down|updown|5m|15m|5-minute|15-minute|between|dominance|market\s+cap|fdv|etf|gas\s+fees?|green\s+days?|red\s+days?)\b|%/i;

const BARRIER_TITLE_RE =
	/\b(reach|hit|touch|pump\s+to|climb\s+to|rally\s+to|dip\s+to|dip\s+below|drop\s+to|drop\s+below|fall\s+to|fall\s+below|crash\s+to|plunge\s+to)\s+\$?(\d+(?:\.\d+)?)\s*([km])?\b/i;

const BARRIER_GROUP_RE = /([↑↓])\s*\$?(\d+(?:\.\d+)?)\s*([km])?/i;

const BARRIER_CONTEXT_RE =
	/\b(?:what\s+price\s+will|hit|reach|dip|touch|drop|fall|crash|plunge)\b/i;

const MAX_ABS_DATED_CARRY_ANN = 1.5;
const MAX_ABS_FUNDING_ANN = 2.0;
const MAX_ABS_PERP_BASIS = 0.05;
const MIN_DATED_FUTURE_HORIZON_MS = 7 * DAY_MS;

function parseFiniteNumLocal(raw: unknown): number | null {
	if (typeof raw === "number") {
		return Number.isFinite(raw) ? raw : null;
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (trimmed.length === 0) return null;
		const parsed = Number(trimmed);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function clampSym(value: number, maxAbs: number): number {
	return Math.max(-maxAbs, Math.min(maxAbs, value));
}

function normCdf(x: number): number {
	if (Number.isNaN(x)) return Number.NaN;
	if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
	const t = 1 / (1 + 0.2316419 * Math.abs(x));
	const d = INV_SQRT_2PI * Math.exp(-0.5 * x * x);
	const p =
		d *
		t *
		(0.31938153 +
			t *
				(-0.356563782 +
					t * (1.781477937 + t * (-1.821255978 + 1.330274429 * t))));
	return x >= 0 ? 1 - p : p;
}

function studentT3Cdf(z: number): number {
	if (Number.isNaN(z)) return Number.NaN;
	if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
	return 0.5 + (1 / Math.PI) * (z / (1 + z * z) + Math.atan(z));
}

function symbolToCurrency(symbol: CryptoSpotSymbol): CryptoDeribitCurrency {
	return symbol === "ETHUSDT" ? "ETH" : "BTC";
}

/** Pure: parse a Polymarket BTC/ETH digital expiry market into its canonical spec, or `null`. */
export function parseCryptoDigitalMarket(
	market: CryptoDigitalMarketInfoLike,
): CryptoDigitalMarketSpec | null {
	if (
		market.sportsMarketType !== null &&
		market.sportsMarketType.trim().length > 0
	) {
		return null;
	}
	const expiryAtMs =
		typeof market.endDate === "string" && market.endDate.trim().length > 0
			? Date.parse(market.endDate)
			: Number.NaN;
	if (!Number.isFinite(expiryAtMs)) return null;

	const o0 = market.outcomes[0].trim().toLowerCase();
	const o1 = market.outcomes[1].trim().toLowerCase();
	let inverted: boolean;
	if (o0 === "yes" && o1 === "no") inverted = false;
	else if (o0 === "no" && o1 === "yes") inverted = true;
	else return null;

	const title = market.marketTitle?.trim() || market.eventTitle?.trim() || "";
	if (title.length === 0) return null;

	const haystack = `${market.marketTitle ?? ""} ${market.eventTitle ?? ""} ${market.marketSlug ?? ""} ${market.eventSlug ?? ""}`;
	if (EXCLUDED_NON_DIGITAL_RE.test(haystack)) return null;

	const cleanTitle = title.replace(/,/g, "");
	const match =
		DAILY_DIGITAL_EXPIRY_RE.exec(cleanTitle) ??
		HOURLY_DIGITAL_EXPIRY_RE.exec(cleanTitle);
	if (!match) return null;

	const assetToken = (match[1] ?? "").toLowerCase();
	const dirToken = (match[2] ?? "").toLowerCase();
	const rawVal = Number(match[3]);
	if (!Number.isFinite(rawVal) || rawVal <= 0) return null;

	const strike = match[4] ? rawVal * 1_000 : rawVal;
	if (!Number.isFinite(strike) || strike <= 0) return null;

	const symbol: CryptoSpotSymbol = assetToken.startsWith("eth")
		? "ETHUSDT"
		: "BTCUSDT";
	const direction: "above" | "below" =
		dirToken === "below" || dirToken === "under" ? "below" : "above";

	return {
		conditionId: market.conditionId.trim().toLowerCase(),
		symbol,
		currency: symbolToCurrency(symbol),
		strike,
		direction,
		inverted,
		expiryAtMs,
	};
}

/** Pure: parse Deribit expiry token (`DDMMMYY`) to `08:00:00Z` UTC ms with calendar check. */
export function parseDeribitExpiryMs(expStr: string): number | null {
	const match = DERIBIT_EXPIRY_RE.exec(expStr.trim().toUpperCase());
	if (!match) return null;
	const day = Number(match[1]);
	const monthIdx = DERIBIT_MONTHS[match[2] ?? ""];
	const year = 2000 + Number(match[3]);
	if (monthIdx === undefined || !Number.isInteger(day) || day < 1 || day > 31) {
		return null;
	}
	const dt = new Date(Date.UTC(year, monthIdx, day, 8, 0, 0, 0));
	if (
		dt.getUTCFullYear() !== year ||
		dt.getUTCMonth() !== monthIdx ||
		dt.getUTCDate() !== day
	) {
		return null;
	}
	return dt.getTime();
}

function sliceTotalVarianceAtStrike(
	slice: DeribitExpirySlice,
	strike: number,
	asOfMs: number,
): { readonly tYears: number; readonly w: number; readonly iv: number } | null {
	const tYears = (slice.expiryMs - asOfMs) / MS_PER_YEAR;
	if (!Number.isFinite(tYears) || tYears <= 0 || slice.points.length === 0) {
		return null;
	}
	const kTarget = Math.log(strike / slice.forward);
	const first = slice.points[0];
	const last = slice.points[slice.points.length - 1];
	if (!first || !last) return null;

	const kFirst = Math.log(first.strike / slice.forward);
	const kLast = Math.log(last.strike / slice.forward);
	let iv: number;
	if (kTarget <= kFirst) {
		iv = first.iv;
	} else if (kTarget >= kLast) {
		iv = last.iv;
	} else {
		let lo = first;
		let hi = last;
		for (let i = 1; i < slice.points.length; i++) {
			const cur = slice.points[i];
			const prev = slice.points[i - 1];
			if (!cur || !prev) continue;
			const kCur = Math.log(cur.strike / slice.forward);
			if (kTarget <= kCur) {
				lo = prev;
				hi = cur;
				break;
			}
		}
		const kLo = Math.log(lo.strike / slice.forward);
		const kHi = Math.log(hi.strike / slice.forward);
		const wLo = lo.iv * lo.iv * tYears;
		const wHi = hi.iv * hi.iv * tYears;
		const frac = kHi === kLo ? 0 : (kTarget - kLo) / (kHi - kLo);
		const wInterp = wLo + (wHi - wLo) * frac;
		if (!Number.isFinite(wInterp) || wInterp <= 0) return null;
		iv = Math.sqrt(wInterp / tYears);
	}
	if (!Number.isFinite(iv) || iv < MIN_SIGMA_ANN || iv > MAX_SIGMA_ANN) {
		return null;
	}
	return { tYears, w: iv * iv * tYears, iv };
}

/** Pure: interpolate annualized Deribit IV in `(log-moneyness, total-variance)` space. */
export function interpolateDeribitSurfaceIv(
	surface: DeribitOptionSurface,
	strike: number,
	expiryAtMs: number,
	asOfMs: number,
): number | null {
	if (
		!Number.isFinite(strike) ||
		strike <= 0 ||
		!Number.isFinite(expiryAtMs) ||
		!Number.isFinite(asOfMs) ||
		expiryAtMs <= asOfMs
	) {
		return null;
	}
	const futureSlices = surface.slices.filter((s) => s.expiryMs > asOfMs);
	if (futureSlices.length === 0) return null;

	const first = futureSlices[0];
	const last = futureSlices[futureSlices.length - 1];
	if (!first || !last) return null;

	let sigmaAnn: number | null = null;
	if (expiryAtMs <= first.expiryMs) {
		sigmaAnn = sliceTotalVarianceAtStrike(first, strike, asOfMs)?.iv ?? null;
	} else if (expiryAtMs >= last.expiryMs) {
		sigmaAnn = sliceTotalVarianceAtStrike(last, strike, asOfMs)?.iv ?? null;
	} else {
		let s1 = first;
		let s2 = last;
		for (let i = 1; i < futureSlices.length; i++) {
			const cur = futureSlices[i];
			const prev = futureSlices[i - 1];
			if (!cur || !prev) continue;
			if (expiryAtMs <= cur.expiryMs) {
				s1 = prev;
				s2 = cur;
				break;
			}
		}
		const v1 = sliceTotalVarianceAtStrike(s1, strike, asOfMs);
		const v2 = sliceTotalVarianceAtStrike(s2, strike, asOfMs);
		if (!v1 || !v2) return null;
		const tTarget = (expiryAtMs - asOfMs) / MS_PER_YEAR;
		if (v2.tYears === v1.tYears) {
			sigmaAnn = v1.iv;
		} else if (v2.w >= v1.w) {
			const frac = (tTarget - v1.tYears) / (v2.tYears - v1.tYears);
			const wTarget = v1.w + (v2.w - v1.w) * frac;
			sigmaAnn = wTarget > 0 ? Math.sqrt(wTarget / tTarget) : null;
		} else {
			// Calendar variance inversion: fall back to nearest expiry flat IV.
			sigmaAnn =
				Math.abs(expiryAtMs - s1.expiryMs) <= Math.abs(s2.expiryMs - expiryAtMs)
					? v1.iv
					: v2.iv;
		}
	}

	if (
		sigmaAnn === null ||
		!Number.isFinite(sigmaAnn) ||
		sigmaAnn < MIN_SIGMA_ANN ||
		sigmaAnn > MAX_SIGMA_ANN
	) {
		return null;
	}
	return sigmaAnn;
}

/** Pure: closed-form Black-Scholes + unit-variance Student-t3 digital probability. */
export function computeCryptoDigitalProb(args: {
	readonly spot: number;
	readonly strike: number;
	readonly sigmaAnn: number;
	readonly tYears: number;
	readonly direction: "above" | "below";
	readonly inverted: boolean;
	readonly blendWeightT3?: number;
	readonly clampEps?: number;
}): number | null {
	const wT3 = args.blendWeightT3 ?? DEFAULT_BLEND_WEIGHT_T3;
	const clampEps = args.clampEps ?? DEFAULT_CLAMP_EPS;
	if (
		!Number.isFinite(args.spot) ||
		args.spot <= 0 ||
		!Number.isFinite(args.strike) ||
		args.strike <= 0 ||
		!Number.isFinite(args.sigmaAnn) ||
		args.sigmaAnn <= 0 ||
		!Number.isFinite(args.tYears) ||
		args.tYears <= 0 ||
		!Number.isFinite(wT3) ||
		wT3 < 0 ||
		wT3 > 1 ||
		!Number.isFinite(clampEps) ||
		clampEps <= 0 ||
		clampEps >= 0.5
	) {
		return null;
	}
	const vt = args.sigmaAnn * Math.sqrt(args.tYears);
	if (!Number.isFinite(vt) || vt <= 0) return null;
	const d2 =
		(Math.log(args.spot / args.strike) -
			0.5 * args.sigmaAnn * args.sigmaAnn * args.tYears) /
		vt;
	if (!Number.isFinite(d2)) return null;
	const pAbove = (1 - wT3) * normCdf(d2) + wT3 * studentT3Cdf(d2);
	if (!Number.isFinite(pAbove)) return null;
	const pEvent = args.direction === "below" ? 1 - pAbove : pAbove;
	const oriented = args.inverted ? 1 - pEvent : pEvent;
	if (!Number.isFinite(oriented)) return null;
	return Math.min(1 - clampEps, Math.max(clampEps, oriented));
}

/** Pure: parse a Polymarket BTC/ETH one-touch barrier market into its canonical spec, or `null`. */
export function parseCryptoBarrierMarket(
	market: CryptoDigitalMarketInfoLike,
): CryptoOneTouchBarrierMarketSpec | null {
	if (
		market.sportsMarketType !== null &&
		market.sportsMarketType.trim().length > 0
	) {
		return null;
	}
	const expiryAtMs =
		typeof market.endDate === "string" && market.endDate.trim().length > 0
			? Date.parse(market.endDate)
			: Number.NaN;
	if (!Number.isFinite(expiryAtMs)) return null;

	const o0 = market.outcomes[0].trim().toLowerCase();
	const o1 = market.outcomes[1].trim().toLowerCase();
	let inverted: boolean;
	if (o0 === "yes" && o1 === "no") inverted = false;
	else if (o0 === "no" && o1 === "yes") inverted = true;
	else return null;

	const title = market.marketTitle?.trim() || market.eventTitle?.trim() || "";
	if (title.length === 0) return null;
	const groupItemTitle = market.groupItemTitle?.trim() ?? "";

	const combined = `${market.marketTitle ?? ""} ${market.eventTitle ?? ""} ${groupItemTitle} ${market.marketSlug ?? ""} ${market.eventSlug ?? ""}`;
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
	const match = tMatch ?? gMatch;
	if (!match) return null;

	const verb = (match[1] ?? "").toLowerCase();
	const rawVal = Number(match[2]);
	if (!Number.isFinite(rawVal) || rawVal <= 0) return null;
	const unit = (match[3] ?? "").toLowerCase();
	const barrier =
		unit === "k" ? rawVal * 1_000 : unit === "m" ? rawVal * 1_000_000 : rawVal;
	if (!Number.isFinite(barrier) || barrier <= 0) return null;

	const symbol: CryptoSpotSymbol = hasEth ? "ETHUSDT" : "BTCUSDT";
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
		contractKind: "one_touch_barrier",
		conditionId: market.conditionId.trim().toLowerCase(),
		symbol,
		currency: symbolToCurrency(symbol),
		barrier,
		touchDir,
		inverted,
		expiryAtMs,
	};
}

/** Pure: parse digital-above (default) or opt-in one-touch barrier crypto markets. */
export function parseCryptoFairMarket(
	market: CryptoDigitalMarketInfoLike,
	opts: { readonly allowBarriers?: boolean | undefined } = {},
): CryptoParsedMarketSpec | null {
	const digital = parseCryptoDigitalMarket(market);
	if (digital !== null) {
		return { contractKind: "digital_above", ...digital };
	}
	if (opts.allowBarriers === true) {
		return parseCryptoBarrierMarket(market);
	}
	return null;
}

/**
 * Pure: parse Deribit `get_book_summary_by_currency?currency=<BTC|ETH>&kind=future`
 * into nearest >=7d dated-futures carry, perpetual funding rate, and perpetual basis.
 */
export function parseDeribitFuturesBookSummary(
	raw: unknown,
	currency: CryptoDeribitCurrency,
	receiptAtMs: number,
): DeribitFuturesCarryData | null {
	if (
		raw === null ||
		typeof raw !== "object" ||
		!Number.isFinite(receiptAtMs)
	) {
		return null;
	}
	const rows = (raw as Record<string, unknown>).result;
	if (!Array.isArray(rows)) return null;

	const perpName = `${currency}-PERPETUAL`;
	let deribitFundingAnn: number | null = null;
	let deribitPerpBasis: number | null = null;
	let indexPrice: number | null = null;
	let bestDatedExpiryMs: number | null = null;
	let bestDatedCarryAnn: number | null = null;
	let obsMinMs = Number.POSITIVE_INFINITY;

	const recordObs = (rawTs: unknown): void => {
		const ts = parseFiniteNumLocal(rawTs);
		if (ts !== null && ts > 0) {
			const causalTs = Math.min(receiptAtMs, ts);
			if (causalTs < obsMinMs) obsMinMs = causalTs;
		}
	};

	for (const item of rows) {
		if (item === null || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		if (typeof rec.instrument_name !== "string") continue;
		const instName = rec.instrument_name.trim().toUpperCase();
		const price =
			parseFiniteNumLocal(rec.mark_price) ??
			parseFiniteNumLocal(rec.mid_price) ??
			parseFiniteNumLocal(rec.last);
		const underlying =
			parseFiniteNumLocal(rec.underlying_price) ??
			parseFiniteNumLocal(rec.estimated_delivery_price);

		if (instName === perpName) {
			if (underlying !== null && underlying > 0) {
				indexPrice = underlying;
			}
			const funding8h = parseFiniteNumLocal(rec.funding_8h);
			if (funding8h !== null) {
				deribitFundingAnn = clampSym(funding8h * 3 * 365, MAX_ABS_FUNDING_ANN);
				recordObs(rec.creation_timestamp);
			}
			if (
				price !== null &&
				price > 0 &&
				underlying !== null &&
				underlying > 0
			) {
				const basis = Math.log(price / underlying);
				if (Number.isFinite(basis)) {
					deribitPerpBasis = clampSym(basis, MAX_ABS_PERP_BASIS);
					recordObs(rec.creation_timestamp);
				}
			}
			continue;
		}

		const parts = instName.split("-");
		if (parts.length !== 2 || parts[0] !== currency) continue;
		const expiryMs = parseDeribitExpiryMs(parts[1] ?? "");
		if (
			expiryMs === null ||
			expiryMs - receiptAtMs < MIN_DATED_FUTURE_HORIZON_MS
		) {
			continue;
		}
		if (
			price === null ||
			price <= 0 ||
			underlying === null ||
			underlying <= 0
		) {
			continue;
		}
		const tFutYears = (expiryMs - receiptAtMs) / MS_PER_YEAR;
		if (!Number.isFinite(tFutYears) || tFutYears <= 0) continue;
		const rawCarry = Math.log(price / underlying) / tFutYears;
		if (!Number.isFinite(rawCarry)) continue;
		if (bestDatedExpiryMs === null || expiryMs < bestDatedExpiryMs) {
			bestDatedExpiryMs = expiryMs;
			bestDatedCarryAnn = clampSym(rawCarry, MAX_ABS_DATED_CARRY_ANN);
			if (indexPrice === null) indexPrice = underlying;
			recordObs(rec.creation_timestamp);
		}
	}

	if (
		bestDatedCarryAnn === null &&
		deribitFundingAnn === null &&
		deribitPerpBasis === null
	) {
		return null;
	}
	return {
		currency,
		receiptAtMs,
		observedAtMs: Number.isFinite(obsMinMs) ? obsMinMs : receiptAtMs,
		indexPrice,
		datedCarryAnn: bestDatedCarryAnn,
		datedExpiryMs: bestDatedExpiryMs,
		deribitFundingAnn,
		deribitPerpBasis,
	};
}

/**
 * Pure: parse Binance USD-M `/fapi/v1/premiumIndex?symbol=<BTCUSDT|ETHUSDT>`
 * into causal annualized funding rate and mark-vs-index perpetual basis.
 */
export function parseBinancePremiumIndexSnapshot(
	raw: unknown,
	symbol: CryptoSpotSymbol,
	receiptAtMs: number,
): BinancePremiumIndexData | null {
	if (
		raw === null ||
		typeof raw !== "object" ||
		!Number.isFinite(receiptAtMs)
	) {
		return null;
	}
	const rec = raw as Record<string, unknown>;
	if (typeof rec.symbol === "string") {
		const rawSym = rec.symbol.trim().toUpperCase();
		if (rawSym.length > 0 && rawSym !== symbol) return null;
	}
	const markPrice = parseFiniteNumLocal(rec.markPrice);
	const indexPrice = parseFiniteNumLocal(rec.indexPrice);
	const lastFundingRate = parseFiniteNumLocal(rec.lastFundingRate);
	const timeRaw = parseFiniteNumLocal(rec.time);

	const binanceFundingAnn =
		lastFundingRate !== null
			? clampSym(lastFundingRate * 3 * 365, MAX_ABS_FUNDING_ANN)
			: null;
	let binancePerpBasis: number | null = null;
	if (
		markPrice !== null &&
		markPrice > 0 &&
		indexPrice !== null &&
		indexPrice > 0
	) {
		const basis = Math.log(markPrice / indexPrice);
		if (Number.isFinite(basis)) {
			binancePerpBasis = clampSym(basis, MAX_ABS_PERP_BASIS);
		}
	}
	if (binanceFundingAnn === null && binancePerpBasis === null) {
		return null;
	}
	const observedAtMs =
		timeRaw !== null && timeRaw > 0
			? Math.min(receiptAtMs, timeRaw)
			: receiptAtMs;

	return {
		symbol,
		receiptAtMs,
		observedAtMs,
		markPrice: markPrice !== null && markPrice > 0 ? markPrice : null,
		indexPrice: indexPrice !== null && indexPrice > 0 ? indexPrice : null,
		binanceFundingAnn,
		binancePerpBasis,
	};
}
