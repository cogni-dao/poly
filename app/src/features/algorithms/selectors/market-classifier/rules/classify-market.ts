// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/market-classifier/rules/classify-market`
 * Purpose: Pure, zero-I/O 3-axis `MarketProfile` classifier (`market-classifier/v1`).
 *   Maps point-in-time market metadata and scalar state facts into a flat,
 *   deterministically serializable taxonomy (`vertical`, `structure`, `state`)
 *   for offline backtest slicing (`spike.5036`) and future opt-in selector or
 *   planner consumption.
 * Scope: Zero imports, zero I/O, zero clock, zero randomness, zero env reads,
 *   zero admission/ranking/pricing/sizing/guard logic. Never alters
 *   `MARKET_MAKER_PLANNER_DIGEST`, `MARKET_MAKER_REWARDS_PLANNER_DIGEST`, or
 *   `REWARDS_MAKER_PLANNER_DIGEST`.
 * Invariants:
 *   - DETERMINISTIC — identical input and config yield byte-identical output;
 *     tags are trimmed, deduplicated, and sorted before matching.
 *   - PURE_ZERO_IO — caller passes strictly point-in-time facts observed `< t_decision`.
 *   - ABSENT_IS_OLD — missing optional facts return safe residual/unknown defaults
 *     (`vertical: "other"`, `rewardsEligible: null`, `payoffKind`/`feeTier`/`priceBand`/`anchor`/`regime`: `"unknown"`).
 *   - UNKNOWN_REFUSES — missing, out-of-range, crossed/partial, or malformed facts
 *     refuse to `null` or `"unknown"`; `feeRateBps` is omitted by design to eliminate
 *     Polymarket CLOB's legacy `feeRateBps = 1000` ON/OFF sentinel trap.
 *   - EMPIRICAL_REGIME_ONLY — `state.regime` aligns 1:1 with `VolatilityRegime`
 *     (`quiet | chop | balanced | jump`) plus `"unknown"` as an uncalibrated
 *     descriptive label for offline slicing only; never live-gated until OOS
 *     markout separation validates it.
 *   - TAKER_ROLE_FEE_TIER — `structure.feeTier` classifies live venue taker-fee
 *     coefficient `r` (`0` maker fee on Polymarket Intl/US and default Kalshi);
 *     never implies nonzero maker fees and never infers fees from `vertical`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-principles-expert,
 *   https://poly.cognidao.org/knowledge/polymarket-edge-canon,
 *   https://poly.cognidao.org/work/items/task.1791071395
 * @public
 */

export const MARKET_CLASSIFIER_VERSION = "market-classifier/v1";
export const MARKET_CLASSIFIER_CUSTOM_VERSION = "market-classifier/custom";

export const MARKET_VERTICALS = [
	"weather",
	"sports",
	"macro_politics",
	"crypto_short",
	"other",
] as const;
export type MarketVertical = (typeof MARKET_VERTICALS)[number];

export const MARKET_PAYOFF_KINDS = [
	"binary",
	"neg_risk_bracket",
	"unknown",
] as const;
export type MarketPayoffKind = (typeof MARKET_PAYOFF_KINDS)[number];

/** Live venue taker-fee tier only (`0` maker fee on Polymarket Intl/US and default Kalshi). */
export const MARKET_FEE_TIERS = ["zero", "low", "high", "unknown"] as const;
export type MarketFeeTier = (typeof MARKET_FEE_TIERS)[number];

export const MARKET_PRICE_BANDS = [
	"core",
	"shoulder",
	"extreme",
	"unknown",
] as const;
export type MarketPriceBand = (typeof MARKET_PRICE_BANDS)[number];

export const MARKET_ANCHOR_KINDS = [
	"none",
	"kalshi_book",
	"arena_feed",
	"metar_nwp",
	"spot_exchange",
	"unknown",
] as const;
export type MarketAnchorKind = (typeof MARKET_ANCHOR_KINDS)[number];

/** Uncalibrated descriptive regime aligned 1:1 with `VolatilityRegime` plus `"unknown"`. */
export const MARKET_REGIMES = [
	"quiet",
	"chop",
	"balanced",
	"jump",
	"unknown",
] as const;
export type MarketRegime = (typeof MARKET_REGIMES)[number];

export interface MarketStructureProfile {
	readonly payoffKind: MarketPayoffKind;
	readonly rewardsEligible: boolean | null;
	readonly feeTier: MarketFeeTier;
}

export interface MarketStateProfile {
	readonly priceBand: MarketPriceBand;
	readonly anchor: MarketAnchorKind;
	readonly regime: MarketRegime;
}

export interface MarketProfile {
	readonly version: string;
	readonly vertical: MarketVertical;
	readonly structure: MarketStructureProfile;
	readonly state: MarketStateProfile;
}

/**
 * Strictly point-in-time (`< t_decision`) scalar facts for market classification.
 * `feeRateBps` is intentionally excluded to prevent colliding with Polymarket CLOB's
 * legacy `feeRateBps = 1000` ON/OFF sentinel flag; pass `takerFeeRate` (`fd.r` /
 * `feeSchedule.rate`, dimensionless coefficient in `[0, 1]`) instead.
 */
export interface MarketClassifierInput {
	readonly eventSlug?: string | null | undefined;
	readonly marketSlug?: string | null | undefined;
	readonly question?: string | null | undefined;
	readonly category?: string | null | undefined;
	readonly sport?: string | null | undefined;
	readonly sportsMarketType?: string | null | undefined;
	readonly isSports?: boolean | null | undefined;
	readonly tags?: readonly string[] | null | undefined;
	readonly minutesToExpiry?: number | null | undefined;
	readonly negRisk?: boolean | null | undefined;
	readonly outcomeCount?: number | null | undefined;
	readonly rewardsEligible?: boolean | null | undefined;
	readonly rewardsDailyRateUsd?: number | null | undefined;
	readonly rewardsMaxSpreadCents?: number | null | undefined;
	readonly feesEnabled?: boolean | null | undefined;
	readonly takerFeeRate?: number | null | undefined;
	readonly bestBid?: number | null | undefined;
	readonly bestAsk?: number | null | undefined;
	readonly mid?: number | null | undefined;
	readonly anchor?: string | null | undefined;
	readonly anchors?: readonly string[] | null | undefined;
	readonly anchorFresh?: boolean | null | undefined;
	readonly max1mJumpCents?: number | null | undefined;
	readonly oscillationBv?: number | null | undefined;
	readonly jumpShare?: number | null | undefined;
}

export interface MarketClassifierConfig {
	/** Maximum horizon (minutes, `> 0`) for crypto markets without explicit short-horizon token (`VOLATILITY_RANKER_CONFIG.cryptoMaxMinutes`). */
	readonly cryptoShortMaxMinutes: number;
	/** Upper bound on low taker-fee coefficient `r` (dimensionless, `(0, 1]`; separates `0.01` from `0.04`/`0.05`/`0.0695`/`0.07`). */
	readonly lowFeeRateMax: number;
	/** Inclusive core probability band bounds (`[0, 1]`; `MARKET_RANKER_CONFIG.minMidPrice`/`maxMidPrice`). */
	readonly coreBandMinMid: number;
	readonly coreBandMaxMid: number;
	/** Inclusive outer shoulder probability band bounds (`[0, 1]`; `REWARDS_RANKER_CONFIG.boostBandMinMid`/`boostBandMaxMid`). */
	readonly extremeBandMinMid: number;
	readonly extremeBandMaxMid: number;
	/** 1-minute absolute price jump cutoff (`cents`, `(0, 100]`; `rewards-ranker` `jumps3cPerDay` and `spike.5036` weather loss split). */
	readonly jump1mCentsThreshold: number;
	/** Oscillation cutoff (`cents/sqrt(min)`, `> 0`; `VOLATILITY_RANKER_CONFIG.quietOscillationThreshold`). */
	readonly quietOscillationMax: number;
	/** Jump-share cutoff (dimensionless `[0, 1]`; `VOLATILITY_RANKER_CONFIG.jumpRegimeThreshold`). */
	readonly jumpShareThreshold: number;
	/** Chop-share upper cutoff (dimensionless `[0, 1]`; `VOLATILITY_RANKER_CONFIG.chopRegimeThreshold`). */
	readonly chopShareMax: number;
}

export const MARKET_CLASSIFIER_CONFIG: MarketClassifierConfig = Object.freeze({
	cryptoShortMaxMinutes: 240,
	lowFeeRateMax: 0.02,
	coreBandMinMid: 0.2,
	coreBandMaxMid: 0.8,
	extremeBandMinMid: 0.1,
	extremeBandMaxMid: 0.9,
	jump1mCentsThreshold: 3,
	quietOscillationMax: 0.4,
	jumpShareThreshold: 0.65,
	chopShareMax: 0.35,
});

const FLOAT_EPS = 1e-9;

const CATEGORY_TO_VERTICAL: Readonly<Record<string, MarketVertical>> =
	Object.freeze({
		weather: "weather",
		weather_daily: "weather",
		sports: "sports",
		sports_esports: "sports",
		esports: "sports",
		macro_politics: "macro_politics",
		macro: "macro_politics",
		politics: "macro_politics",
		crypto_short: "crypto_short",
	});

const WEATHER_PREFIXES = [
	"kxhigh",
	"kxlow",
	"kxrain",
	"kxsnow",
	"kxtemp",
] as const;

const SPORTS_PREFIXES = [
	"nba-",
	"nfl-",
	"nhl-",
	"mlb-",
	"cbb-",
	"cwbb-",
	"cfb-",
	"wnba-",
	"mls-",
	"epl-",
	"ucl-",
	"lal-",
	"bun-",
	"sea-",
	"fl1-",
	"atp-",
	"wta-",
	"itf-",
	"ufc-",
	"cs2-",
	"lol-",
	"dota",
	"val-",
	"kxnba",
	"kxnfl",
	"kxnhl",
	"kxmlb",
] as const;

const MACRO_POLITICS_PREFIXES = [
	"kxcpi",
	"kxfed",
	"kxrate",
	"kxgdp",
	"kxpayrolls",
] as const;

const WEATHER_RE =
	/\b(?:highest temperature|lowest temperature|temperature in|rainfall|rain|snowfall|snow|precipitation|weather|fahrenheit|celsius|metar)\b/;

/** Aligned standalone with `rewards-universe-source.ts` (zero adapter import). */
const SPORTS_TOKEN_RE =
	/\b(?:nba|nfl|nhl|mlb|mls|wnba|ncaa|ncaab|ncaaf|cfp|epl|ucl|ufc|pga|lpga|atp|wta|fifa|nfc|afc|pro football|premier league|champions league|la liga|bundesliga|serie a|ligue 1|super bowl|world series|stanley cup|nba finals|rookie of the year|mvp|heisman|ballon dor|ballon d or|world cup|formula 1|f1|grand prix|wimbledon|us open|french open|australian open|masters tournament|regular season|playoffs|national championship|counter strike|dota 2|league of legends|valorant)\b/;

const CRYPTO_ASSET_RE =
	/\b(?:bitcoin|ethereum|btc|eth|solana|sol|xrp|dogecoin|doge)\b/;

const CRYPTO_SHORT_HORIZON_RE =
	/\b(?:5m|15m|1h|4h|5 min|15 min|1 hour|4 hour|hourly|up or down|updown)\b/;

const MACRO_POLITICS_RE =
	/\b(?:fed|fomc|interest rate|inflation|cpi|pce|gdp|payroll|unemployment|election|president|presidential|senate|congress|tariff|tariffs|supreme court|ceasefire|geopolitics|iran|russia|ukraine)\b/;

type LiveAnchorKind = Exclude<MarketAnchorKind, "none" | "unknown">;

/** Deterministic precedence when multiple live anchors are simultaneously supplied. */
export const ANCHOR_PRECEDENCE: readonly LiveAnchorKind[] = Object.freeze([
	"arena_feed",
	"kalshi_book",
	"metar_nwp",
	"spot_exchange",
]);

const LIVE_ANCHORS: ReadonlySet<string> = new Set(ANCHOR_PRECEDENCE);

function normalizeTokenText(raw: string): string {
	return raw.toLowerCase().replace(/['’]+/g, "").replace(/[-_]+/g, " ");
}

function normalizeTrimmedLower(raw: string | null | undefined): string {
	return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

function hasPrefix(slug: string, prefixes: readonly string[]): boolean {
	return slug.length > 0 && prefixes.some((prefix) => slug.startsWith(prefix));
}

function finiteInRange(
	value: number | null | undefined,
	min: number,
	max: number,
): number | null {
	return typeof value === "number" &&
		Number.isFinite(value) &&
		value >= min &&
		value <= max
		? value
		: null;
}

function finiteNonNeg(value: number | null | undefined): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: null;
}

function isValidPriceBandConfig(config: MarketClassifierConfig): boolean {
	const {
		extremeBandMinMid,
		coreBandMinMid,
		coreBandMaxMid,
		extremeBandMaxMid,
	} = config;
	return (
		Number.isFinite(extremeBandMinMid) &&
		Number.isFinite(coreBandMinMid) &&
		Number.isFinite(coreBandMaxMid) &&
		Number.isFinite(extremeBandMaxMid) &&
		extremeBandMinMid >= 0 &&
		extremeBandMinMid <= coreBandMinMid &&
		coreBandMinMid <= coreBandMaxMid &&
		coreBandMaxMid <= extremeBandMaxMid &&
		extremeBandMaxMid <= 1
	);
}

function isValidRegimeConfig(config: MarketClassifierConfig): boolean {
	const {
		jump1mCentsThreshold,
		quietOscillationMax,
		chopShareMax,
		jumpShareThreshold,
	} = config;
	return (
		Number.isFinite(jump1mCentsThreshold) &&
		jump1mCentsThreshold > 0 &&
		jump1mCentsThreshold <= 100 &&
		Number.isFinite(quietOscillationMax) &&
		quietOscillationMax > 0 &&
		Number.isFinite(chopShareMax) &&
		Number.isFinite(jumpShareThreshold) &&
		chopShareMax >= 0 &&
		chopShareMax < jumpShareThreshold &&
		jumpShareThreshold <= 1
	);
}

function classifyVertical(
	input: MarketClassifierInput,
	config: MarketClassifierConfig,
): MarketVertical {
	// Step 1: explicit sports flags/fields take top precedence.
	if (
		input.isSports === true ||
		normalizeTrimmedLower(input.sport).length > 0 ||
		normalizeTrimmedLower(input.sportsMarketType).length > 0
	) {
		return "sports";
	}

	// Step 2: explicit category mapping (`Object.hasOwn` guards prototype keys).
	const category = normalizeTrimmedLower(input.category);
	if (category.length > 0 && Object.hasOwn(CATEGORY_TO_VERTICAL, category)) {
		const mapped = CATEGORY_TO_VERTICAL[category] as MarketVertical;
		if (!(mapped === "sports" && input.isSports === false)) {
			return mapped;
		}
	}

	// Step 3: canonicalized text & slug prefix matching in fixed order.
	const eventSlug = normalizeTrimmedLower(input.eventSlug);
	const marketSlug = normalizeTrimmedLower(input.marketSlug);
	const sortedTags = Array.isArray(input.tags)
		? [
				...new Set(
					input.tags
						.filter((tag): tag is string => typeof tag === "string")
						.map((tag) => tag.trim())
						.filter((tag) => tag.length > 0),
				),
			].sort()
		: [];
	const parts = [
		input.eventSlug ?? "",
		input.marketSlug ?? "",
		input.question ?? "",
		...sortedTags,
	].filter(
		(part): part is string => typeof part === "string" && part.length > 0,
	);
	const text = normalizeTokenText(parts.join(" "));

	// 3a: weather
	if (
		hasPrefix(eventSlug, WEATHER_PREFIXES) ||
		hasPrefix(marketSlug, WEATHER_PREFIXES) ||
		WEATHER_RE.test(text)
	) {
		return "weather";
	}

	// 3b: sports/esports (skipped when caller explicitly sets isSports === false)
	if (
		input.isSports !== false &&
		(hasPrefix(eventSlug, SPORTS_PREFIXES) ||
			hasPrefix(marketSlug, SPORTS_PREFIXES) ||
			SPORTS_TOKEN_RE.test(text))
	) {
		return "sports";
	}

	// 3c: short-horizon crypto
	const isCryptoAsset = category === "crypto" || CRYPTO_ASSET_RE.test(text);
	const minutesToExpiry = finiteNonNeg(input.minutesToExpiry);
	const hasShortExpiry =
		minutesToExpiry !== null &&
		Number.isFinite(config.cryptoShortMaxMinutes) &&
		config.cryptoShortMaxMinutes > 0 &&
		minutesToExpiry <= config.cryptoShortMaxMinutes;
	if (isCryptoAsset && (CRYPTO_SHORT_HORIZON_RE.test(text) || hasShortExpiry)) {
		return "crypto_short";
	}

	// 3d: macro/politics
	if (
		hasPrefix(eventSlug, MACRO_POLITICS_PREFIXES) ||
		hasPrefix(marketSlug, MACRO_POLITICS_PREFIXES) ||
		MACRO_POLITICS_RE.test(text)
	) {
		return "macro_politics";
	}

	// Step 4: contract-defined residual bucket.
	return "other";
}

function classifyPayoffKind(input: MarketClassifierInput): MarketPayoffKind {
	if (input.negRisk === true) return "neg_risk_bracket";
	if (input.negRisk === false) return "binary";
	if (
		typeof input.outcomeCount === "number" &&
		Number.isInteger(input.outcomeCount) &&
		input.outcomeCount === 2
	) {
		return "binary";
	}
	return "unknown";
}

function classifyRewardsEligible(input: MarketClassifierInput): boolean | null {
	if (typeof input.rewardsEligible === "boolean") {
		return input.rewardsEligible;
	}
	const dailyRate = input.rewardsDailyRateUsd;
	if (typeof dailyRate === "number" && Number.isFinite(dailyRate)) {
		if (dailyRate <= 0) return false;
		const maxSpread = input.rewardsMaxSpreadCents;
		if (maxSpread === null || maxSpread === undefined) return true;
		if (
			typeof maxSpread !== "number" ||
			!Number.isFinite(maxSpread) ||
			maxSpread < 0
		) {
			return null;
		}
		return maxSpread > 0;
	}
	return null;
}

function classifyFeeTier(
	input: MarketClassifierInput,
	config: MarketClassifierConfig,
): MarketFeeTier {
	const rawRate = input.takerFeeRate;
	if (rawRate !== null && rawRate !== undefined) {
		const rate = finiteInRange(rawRate, 0, 1);
		if (rate === null) return "unknown";
		if (rate === 0) return "zero";
		if (
			!Number.isFinite(config.lowFeeRateMax) ||
			config.lowFeeRateMax <= 0 ||
			config.lowFeeRateMax > 1
		) {
			return "unknown";
		}
		return rate <= config.lowFeeRateMax + FLOAT_EPS ? "low" : "high";
	}
	if (input.feesEnabled === false) return "zero";
	return "unknown";
}

function classifyPriceBand(
	input: MarketClassifierInput,
	config: MarketClassifierConfig,
): MarketPriceBand {
	if (!isValidPriceBandConfig(config)) return "unknown";

	let mid: number | null = null;
	const hasBookField =
		(input.bestBid !== null && input.bestBid !== undefined) ||
		(input.bestAsk !== null && input.bestAsk !== undefined);
	if (hasBookField) {
		const bid = finiteInRange(input.bestBid, 0, 1);
		const ask = finiteInRange(input.bestAsk, 0, 1);
		if (bid === null || ask === null || ask < bid) {
			return "unknown";
		}
		mid = (bid + ask) / 2;
	} else {
		mid = finiteInRange(input.mid, 0, 1);
	}

	if (mid === null) return "unknown";
	if (
		mid >= config.coreBandMinMid - FLOAT_EPS &&
		mid <= config.coreBandMaxMid + FLOAT_EPS
	) {
		return "core";
	}
	if (
		mid >= config.extremeBandMinMid - FLOAT_EPS &&
		mid <= config.extremeBandMaxMid + FLOAT_EPS
	) {
		return "shoulder";
	}
	return "extreme";
}

function classifyAnchor(input: MarketClassifierInput): MarketAnchorKind {
	if (input.anchorFresh === false) return "none";

	if (Array.isArray(input.anchors)) {
		if (input.anchors.length === 0) return "none";
		const present = new Set<string>();
		let allNone = true;
		for (const item of input.anchors) {
			const norm = normalizeTrimmedLower(item);
			if (norm !== "none") {
				allNone = false;
			}
			if (LIVE_ANCHORS.has(norm)) {
				present.add(norm);
			}
		}
		for (const preferred of ANCHOR_PRECEDENCE) {
			if (present.has(preferred)) return preferred;
		}
		return allNone ? "none" : "unknown";
	}

	if (typeof input.anchor === "string") {
		const norm = normalizeTrimmedLower(input.anchor);
		if (norm === "none") return "none";
		if (LIVE_ANCHORS.has(norm)) return norm as LiveAnchorKind;
		return "unknown";
	}

	return "unknown";
}

function classifyRegime(
	input: MarketClassifierInput,
	config: MarketClassifierConfig,
): MarketRegime {
	if (!isValidRegimeConfig(config)) return "unknown";

	const hasJump1m =
		input.max1mJumpCents !== null && input.max1mJumpCents !== undefined;
	const hasOsc =
		input.oscillationBv !== null && input.oscillationBv !== undefined;
	const hasJShare = input.jumpShare !== null && input.jumpShare !== undefined;

	const jump1m = hasJump1m ? finiteNonNeg(input.max1mJumpCents) : null;
	const osc = hasOsc ? finiteNonNeg(input.oscillationBv) : null;
	const jShare = hasJShare ? finiteInRange(input.jumpShare, 0, 1) : null;

	// Refuse corrupted numeric inputs instead of masking them behind defaults.
	if (
		(hasJump1m && jump1m === null) ||
		(hasOsc && osc === null) ||
		(hasJShare && jShare === null)
	) {
		return "unknown";
	}

	if (jump1m !== null && jump1m >= config.jump1mCentsThreshold - FLOAT_EPS) {
		return "jump";
	}
	if (osc !== null) {
		if (osc < config.quietOscillationMax - FLOAT_EPS) return "quiet";
		if (jShare === null) return "unknown";
		if (jShare >= config.jumpShareThreshold - FLOAT_EPS) return "jump";
		if (jShare <= config.chopShareMax + FLOAT_EPS) return "chop";
		return "balanced";
	}
	if (jump1m !== null) return "quiet";
	return "unknown";
}

/**
 * Pure: classify one market snapshot into a flat, frozen, deterministically
 * serializable 3-axis `MarketProfile`. Stamps `"market-classifier/v1"` only
 * for the frozen `MARKET_CLASSIFIER_CONFIG`; custom configs stamp
 * `"market-classifier/custom"`. Use `classifyMarketAtVersion` for versioned replay.
 */
export function classifyMarket(
	input: MarketClassifierInput,
	config: MarketClassifierConfig = MARKET_CLASSIFIER_CONFIG,
): MarketProfile {
	const structure: MarketStructureProfile = Object.freeze({
		payoffKind: classifyPayoffKind(input),
		rewardsEligible: classifyRewardsEligible(input),
		feeTier: classifyFeeTier(input, config),
	});
	const state: MarketStateProfile = Object.freeze({
		priceBand: classifyPriceBand(input, config),
		anchor: classifyAnchor(input),
		regime: classifyRegime(input, config),
	});
	return Object.freeze({
		version:
			config === MARKET_CLASSIFIER_CONFIG
				? MARKET_CLASSIFIER_VERSION
				: MARKET_CLASSIFIER_CUSTOM_VERSION,
		vertical: classifyVertical(input, config),
		structure,
		state,
	});
}
