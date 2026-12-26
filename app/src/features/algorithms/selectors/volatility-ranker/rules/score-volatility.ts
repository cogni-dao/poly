// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/volatility-ranker/rules/score-volatility`
 * Purpose: Pure, deterministic impending-volatility scorer and state-in/state-out
 *   ranking reducer (`volatility-ranker/v1`). Ranks live Polymarket binary
 *   markets approaching resolution while still contested, decomposing binary
 *   martingale gamma pressure from 10-minute bipower oscillation and jump share.
 * Scope: Pure. Zero I/O, no clock, no randomness, no external imports.
 *   Never modifies `MARKET_MAKER_PLANNER_DIGEST` (`selectors/market-ranker/`).
 * Invariants:
 *   - DETERMINISTIC — identical input + state yields identical output bytes.
 *   - DIMENSIONALLY_SOUND — `RV = sum(d_i^2)` and `BV = (pi/2) * sum(|d_i||d_{i-1}|)`
 *     are both in `cents^2`; `jumpShare` and `reversalRatio` are dimensionless
 *     `[0, 1]`; `impendingGamma` and `oscillationBv` are both in `cents/sqrt(min)`.
 *   - UNKNOWN_REFUSES — missing/non-finite prices, liquidity, volume, eventSlug,
 *     or clock exclude a candidate with a named reason; warmup / `RV === 0` emits
 *     `null`, never `0` or `NaN`.
 *   - STATE_IN_STATE_OUT — `climax_hold` and hero rotation hysteresis take prior
 *     state as input and return next state; zero hidden mutable state.
 *   - CADENCE_LOCKED — v1 parameters match 30s snapshot polling (`bucketMs=30_000`,
 *     `climaxHoldMs=90_000`, `heroSwapHoldMs=60_000`). Sub-second WS cadence must
 *     ship as `volatility-ranker/v2`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/story.5066, work/items/task.1791071329
 * @public
 */

export const VOLATILITY_RANKER_VERSION = "volatility-ranker/v1";
export const VOLATILITY_RANKER_V2_VERSION = "volatility-ranker/v2";

export type VolatilityDedupeMode = "event" | "event_and_type";

export type VolatilityMarketClass = "sports_esports" | "crypto_short";
export type VolatilityRegime = "chop" | "balanced" | "jump" | "quiet";
export type VolatilityMarketPhase = "live" | "climax_hold";

export type VolatilityExclusionReason =
	| "missing_field"
	| "terminal_or_suspended"
	| "pre_start"
	| "expired_or_out_of_window"
	| "no_book"
	| "wide_spread"
	| "low_liquidity"
	| "low_volume"
	| "out_of_band"
	| "secondary_event_market";

export interface VolatilityPricePoint {
	readonly tsMs: number;
	readonly mid: number;
}

export interface VolatilityCandidateInput {
	readonly conditionId: string;
	readonly eventSlug: string;
	readonly marketSlug: string | null;
	readonly question: string;
	readonly marketClass: VolatilityMarketClass;
	readonly sportOrAsset: string;
	readonly marketType: string;
	readonly outcomes: readonly [string, string];
	readonly tokenIds: readonly [string, string];
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
	readonly volumeUsd: number | null;
	readonly liquidityUsd: number | null;
	readonly closed: boolean | null;
	readonly ended: boolean | null;
	readonly lifecyclePhase?: "pre_start" | "live" | "terminal" | null;
	readonly period: string | null;
	readonly clock?: string | null;
	readonly score: string | null;
	readonly startedAtMs: number | null;
	readonly endDateMs: number | null;
	readonly series: readonly VolatilityPricePoint[];
}

export interface VolatilityRankerConfig {
	/** Trailing window (ms) for realized oscillation / jump calculation. */
	readonly lookbackMs: number;
	/** Bucket size (ms) for resampling midpoint observations (matches 30s PR #1 cadence). */
	readonly bucketMs: number;
	/** Minimum move magnitude (cents) included in oscillation/jump sums. */
	readonly minDeltaCents: number;
	/** Floor on effective minutes remaining `tau_eff` to avoid blow-up at expiry. */
	readonly tauFloorMinutes: number;
	/** Maximum remaining horizon (min) for `crypto_short` markets. */
	readonly cryptoMaxMinutes: number;
	/** Grace window (min) past `endDateMs` before dropping `crypto_short` markets. */
	readonly cryptoExpiredGraceMinutes: number;
	/** Contested probability band for fresh admission. */
	readonly minMid: number;
	readonly maxMid: number;
	/** Duration (ms) a prior Top-N market stays visible in `climax_hold` (3 × 30s ticks). */
	readonly climaxHoldMs: number;
	/** Top-N cutoff whose members qualify for `climax_hold` when breaking out of band. */
	readonly climaxTopN: number;
	/** Maximum top-of-book spread (cents) allowed for admission. */
	readonly maxSpreadCents: number;
	/** Minimum resting liquidity (USD) by market class. */
	readonly minLiquidityByClass: Readonly<Record<VolatilityMarketClass, number>>;
	/** Minimum traded volume (USD) by market class. */
	readonly minVolumeByClass: Readonly<Record<VolatilityMarketClass, number>>;
	/** Calibrated expected game length (min) by lowercase sport/esport key. */
	readonly expectedGameMinutes: Readonly<Record<string, number>>;
	/** Upper clamp (min remaining) by normalized uppercase live period token. */
	readonly periodMaxMinutesRemaining: Readonly<Record<string, number>>;
	/** Liquidity factor floor and scale (`floor + scale * min(1, log10(1 + liq/1000) / log10(1 + ref/1000))`). */
	readonly liqFloorFactor: number;
	readonly liqScaleFactor: number;
	readonly liqReferenceUsd: number;
	/** Oscillation threshold (`cents / sqrt(min)`) below which regime reads `quiet`. */
	readonly quietOscillationThreshold: number;
	/** Jump-share boundaries classifying `jump` vs `chop` vs `balanced`. */
	readonly jumpRegimeThreshold: number;
	readonly chopRegimeThreshold: number;
	/** Maximum admitted markets per normalized dedupe key. */
	readonly maxMarketsPerEvent: number;
	/** Deduplication key: whole event (`v1`) or `(eventSlug, marketType)` (`v2`). */
	readonly dedupeMode: VolatilityDedupeMode;
	/** Use live Gamma `elapsed` clock when available (`false` in `v1`, `true` in `v2`). */
	readonly useLiveClock: boolean;
	/** Minimum fractional lead over current hero required to start swap timer. */
	readonly heroSwapLeadPct: number;
	/** Continuous lead duration (ms) required before auto-swapping hero (2 × 30s ticks). */
	readonly heroSwapHoldMs: number;
	/** Number of top markets eligible to hold hero spotlight. */
	readonly heroEligibleTopN: number;
}

/** Terminal, postponed, suspended, or final Gamma period tokens (matches `gamma-live-game.ts`). */
export const VOLATILITY_TERMINAL_OR_SUSPENDED_PERIODS: ReadonlySet<string> =
	new Set([
		"POST",
		"PPD",
		"CAN",
		"CANC",
		"CANCELLED",
		"DELAYED",
		"ABD",
		"SUSP",
		"SUS",
		"FT",
		"VFT",
		"FINAL",
		"AOT",
		"AET",
		"WO",
		"RET",
	]);

export const VOLATILITY_NOT_STARTED_PERIODS: ReadonlySet<string> = new Set([
	"NS",
	"PRE",
	"PREGAME",
	"SCHEDULED",
	"NOT_STARTED",
]);

/** Frozen v1 configuration (30s snapshot cadence). */
export const VOLATILITY_RANKER_CONFIG: VolatilityRankerConfig = Object.freeze({
	lookbackMs: 600_000,
	bucketMs: 30_000,
	minDeltaCents: 0.25,
	tauFloorMinutes: 2.0,
	cryptoMaxMinutes: 240,
	cryptoExpiredGraceMinutes: 1.5,
	minMid: 0.1,
	maxMid: 0.9,
	climaxHoldMs: 90_000,
	climaxTopN: 5,
	maxSpreadCents: 12,
	minLiquidityByClass: Object.freeze({
		sports_esports: 3_000,
		crypto_short: 2_000,
	}),
	minVolumeByClass: Object.freeze({
		sports_esports: 5_000,
		crypto_short: 1_500,
	}),
	expectedGameMinutes: Object.freeze({
		soccer: 115,
		cbb: 135,
		cwbb: 130,
		nba: 150,
		wnba: 135,
		nhl: 160,
		nfl: 200,
		cfb: 210,
		dota2: 90,
		cs2: 120,
		lol: 90,
		valorant: 110,
		default: 135,
	}),
	periodMaxMinutesRemaining: Object.freeze({
		Q4: 30,
		"4Q": 30,
		OT: 12,
		ET: 12,
		PEN: 10,
		"2H": 55,
		"3P": 35,
	}),
	liqFloorFactor: 0.65,
	liqScaleFactor: 0.35,
	liqReferenceUsd: 100_000,
	quietOscillationThreshold: 0.4,
	jumpRegimeThreshold: 0.65,
	chopRegimeThreshold: 0.35,
	maxMarketsPerEvent: 1,
	dedupeMode: "event",
	useLiveClock: false,
	heroSwapLeadPct: 0.15,
	heroSwapHoldMs: 60_000,
	heroEligibleTopN: 5,
});

/** Frozen v2 configuration: submarket precision, live Gamma clock, and smooth crypto rollover floor. */
export const VOLATILITY_RANKER_V2_CONFIG: VolatilityRankerConfig =
	Object.freeze({
		...VOLATILITY_RANKER_CONFIG,
		minLiquidityByClass: Object.freeze({
			sports_esports: 3_000,
			crypto_short: 1_000,
		}),
		minVolumeByClass: Object.freeze({
			sports_esports: 5_000,
			crypto_short: 500,
		}),
		dedupeMode: "event_and_type",
		useLiveClock: true,
	});

export interface VolatilityMetrics {
	readonly score: number;
	readonly impendingGamma: number;
	readonly oscillationBv: number | null;
	readonly reversalRatio: number | null;
	readonly jumpShare: number | null;
	readonly estimatedMinutesRemaining: number;
	readonly spreadCents: number | null;
	readonly liquidityFactor: number;
	readonly regime: VolatilityRegime;
}

export interface VolatilityRankedMarket {
	readonly conditionId: string;
	readonly rank: number;
	readonly eventSlug: string;
	readonly marketSlug: string | null;
	readonly question: string;
	readonly marketClass: VolatilityMarketClass;
	readonly sportOrAsset: string;
	readonly marketType: string;
	readonly outcomes: readonly [string, string];
	readonly tokenIds: readonly [string, string];
	readonly mid: number;
	readonly bestBid: number;
	readonly bestAsk: number;
	readonly volumeUsd: number;
	readonly liquidityUsd: number;
	readonly phase: VolatilityMarketPhase;
	readonly climaxRemainingSec: number | null;
	readonly period: string | null;
	readonly clock?: string | null;
	readonly score: string | null;
	readonly startedAtMs: number | null;
	readonly endDateMs: number | null;
	readonly metrics: VolatilityMetrics;
}

export interface VolatilityRankState {
	/** Condition IDs that were in the top `climaxTopN` on the previous scan. */
	readonly priorTopIds: readonly string[];
	/** conditionId -> epoch ms when `climax_hold` started. */
	readonly climaxHoldEnteredAtMs: Readonly<Record<string, number>>;
}

export const EMPTY_VOLATILITY_RANK_STATE: VolatilityRankState = Object.freeze({
	priorTopIds: Object.freeze([]),
	climaxHoldEnteredAtMs: Object.freeze({}),
});

export interface VolatilityRankRequest {
	readonly markets: readonly VolatilityCandidateInput[];
	readonly nowMs: number;
	readonly prevState?: VolatilityRankState;
}

export interface VolatilityRankResult {
	readonly version: string;
	readonly ranked: readonly VolatilityRankedMarket[];
	readonly excludedCounts: Readonly<
		Partial<Record<VolatilityExclusionReason, number>>
	>;
	readonly nextState: VolatilityRankState;
}

export interface VolatilityHeroState {
	readonly heroConditionId: string | null;
	readonly challengerConditionId: string | null;
	readonly challengerSinceMs: number | null;
}

export const EMPTY_VOLATILITY_HERO_STATE: VolatilityHeroState = Object.freeze({
	heroConditionId: null,
	challengerConditionId: null,
	challengerSinceMs: null,
});

export interface VolatilityChallengerStatus {
	readonly conditionId: string;
	readonly leadPct: number;
	readonly heldSeconds: number;
	readonly requiredSeconds: number;
}

export interface VolatilityHeroResolution {
	readonly heroConditionId: string | null;
	readonly challenger: VolatilityChallengerStatus | null;
	readonly nextState: VolatilityHeroState;
}

function round(value: number, places: number): number {
	const factor = 10 ** places;
	return Math.round(value * factor) / factor;
}

function clamp(value: number, lo: number, hi: number): number {
	return Math.min(hi, Math.max(lo, value));
}

function compareIds(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Pure: closed-form liquidity weight in `[liqFloorFactor, liqFloorFactor + liqScaleFactor]`. */
export function computeVolatilityLiquidityFactor(
	liquidityUsd: number,
	config: VolatilityRankerConfig = VOLATILITY_RANKER_CONFIG,
): number {
	const safeLiq = Number.isFinite(liquidityUsd) ? Math.max(0, liquidityUsd) : 0;
	const refRatio = Math.max(1, config.liqReferenceUsd / 1_000);
	const denom = Math.log10(1 + refRatio);
	const scaled =
		denom > 0 ? clamp(Math.log10(1 + safeLiq / 1_000) / denom, 0, 1) : 0;
	return round(config.liqFloorFactor + config.liqScaleFactor * scaled, 4);
}

/** Pure: retain latest finite observation per `bucketMs` inside `[nowMs - lookbackMs, nowMs]`. */
function resampleSeries(
	series: readonly VolatilityPricePoint[],
	nowMs: number,
	config: VolatilityRankerConfig,
): VolatilityPricePoint[] {
	const minTs = nowMs - config.lookbackMs;
	const byBucket = new Map<number, VolatilityPricePoint>();
	for (const point of series) {
		if (
			!Number.isFinite(point.tsMs) ||
			!Number.isFinite(point.mid) ||
			point.mid < 0 ||
			point.mid > 1 ||
			point.tsMs < minTs ||
			point.tsMs > nowMs
		) {
			continue;
		}
		const bucket = Math.floor(point.tsMs / config.bucketMs);
		const prev = byBucket.get(bucket);
		if (prev === undefined || point.tsMs >= prev.tsMs) {
			byBucket.set(bucket, point);
		}
	}
	return [...byBucket.values()].sort((a, b) => a.tsMs - b.tsMs);
}

/**
 * Pure: compute dimensionally consistent volatility metrics for one candidate.
 * - `impendingGamma`: `100 * sqrt(p * (1 - p) / tau_eff)` (`cents / sqrt(min)`)
 * - `RV = sum(d_i^2)` and `BV = (pi / 2) * sum(|d_i| * |d_{i-1}|)` (`cents^2`)
 * - `oscillationBv`: `sqrt(BV / W_obs_min)` (`cents / sqrt(min)`) or `null`
 * - `jumpShare`: `clamp((RV - BV) / RV, 0, 1)` or `null` when `RV === 0` / `<2` deltas
 * - `reversalRatio`: `clamp(1 - |p_last - p_first|*100 / sum(|d_i|), 0, 1)` or `null`
 */
export function computeVolatilityMetrics(input: {
	readonly mid: number;
	readonly estimatedMinutesRemaining: number;
	readonly spreadCents: number | null;
	readonly liquidityUsd: number;
	readonly series: readonly VolatilityPricePoint[];
	readonly nowMs: number;
	readonly config?: VolatilityRankerConfig;
}): VolatilityMetrics {
	const config = input.config ?? VOLATILITY_RANKER_CONFIG;
	const p = clamp(Number.isFinite(input.mid) ? input.mid : 0.5, 0, 1);
	const tauEff = Math.max(
		Number.isFinite(input.estimatedMinutesRemaining)
			? input.estimatedMinutesRemaining
			: config.tauFloorMinutes,
		config.tauFloorMinutes,
	);
	const impendingGammaRaw = 100 * Math.sqrt((p * (1 - p)) / tauEff);

	const points = resampleSeries(input.series, input.nowMs, config);
	const deltas: number[] = [];
	for (let i = 1; i < points.length; i++) {
		const prev = points[i - 1] as VolatilityPricePoint;
		const curr = points[i] as VolatilityPricePoint;
		const d = (curr.mid - prev.mid) * 100;
		if (Math.abs(d) >= config.minDeltaCents) {
			deltas.push(d);
		}
	}

	let rv = 0;
	let bv = 0;
	let totalAbsPath = 0;
	for (let i = 0; i < deltas.length; i++) {
		const d = deltas[i] as number;
		rv += d * d;
		totalAbsPath += Math.abs(d);
		if (i > 0) {
			const prev = deltas[i - 1] as number;
			bv += Math.abs(d) * Math.abs(prev);
		}
	}
	bv *= Math.PI / 2;

	const firstPoint = points[0];
	const lastPoint = points[points.length - 1];
	const wObsMin =
		firstPoint !== undefined &&
		lastPoint !== undefined &&
		lastPoint.tsMs > firstPoint.tsMs
			? (lastPoint.tsMs - firstPoint.tsMs) / 60_000
			: 0;

	const oscillationBvRaw =
		deltas.length >= 2 && wObsMin > 0 ? Math.sqrt(bv / wObsMin) : null;
	const jumpShareRaw =
		deltas.length >= 2 && rv > 0 ? clamp((rv - bv) / rv, 0, 1) : null;
	const netMoveCents =
		firstPoint !== undefined && lastPoint !== undefined
			? Math.abs(lastPoint.mid - firstPoint.mid) * 100
			: 0;
	const reversalRatioRaw =
		totalAbsPath > 0 ? clamp(1 - netMoveCents / totalAbsPath, 0, 1) : null;

	const liquidityFactor = computeVolatilityLiquidityFactor(
		input.liquidityUsd,
		config,
	);
	// Normalizing oscillationBv by 1 cent/sqrt(min) yields a dimensionless multiplier.
	const scoreRaw =
		impendingGammaRaw *
		(1 + Math.log(1 + (oscillationBvRaw ?? 0))) *
		liquidityFactor;

	let regime: VolatilityRegime;
	if (
		oscillationBvRaw === null ||
		oscillationBvRaw < config.quietOscillationThreshold
	) {
		regime = "quiet";
	} else if (
		jumpShareRaw !== null &&
		jumpShareRaw >= config.jumpRegimeThreshold
	) {
		regime = "jump";
	} else if (
		jumpShareRaw !== null &&
		jumpShareRaw <= config.chopRegimeThreshold
	) {
		regime = "chop";
	} else {
		regime = "balanced";
	}

	return {
		score: Number.isFinite(scoreRaw) ? round(scoreRaw, 4) : 0,
		impendingGamma: Number.isFinite(impendingGammaRaw)
			? round(impendingGammaRaw, 4)
			: 0,
		oscillationBv:
			oscillationBvRaw !== null && Number.isFinite(oscillationBvRaw)
				? round(oscillationBvRaw, 4)
				: null,
		reversalRatio:
			reversalRatioRaw !== null && Number.isFinite(reversalRatioRaw)
				? round(reversalRatioRaw, 3)
				: null,
		jumpShare:
			jumpShareRaw !== null && Number.isFinite(jumpShareRaw)
				? round(jumpShareRaw, 3)
				: null,
		estimatedMinutesRemaining: round(input.estimatedMinutesRemaining, 1),
		spreadCents:
			input.spreadCents !== null && Number.isFinite(input.spreadCents)
				? round(input.spreadCents, 2)
				: null,
		liquidityFactor,
		regime,
	};
}

interface CountdownSportSpec {
	readonly totalPeriods: number;
	readonly periodLenMin: number;
	readonly pacingFactor: number;
}

const COUNTDOWN_SPORT_SPECS: Readonly<Record<string, CountdownSportSpec>> =
	Object.freeze({
		nba: { totalPeriods: 4, periodLenMin: 12, pacingFactor: 2.1 },
		wnba: { totalPeriods: 4, periodLenMin: 10, pacingFactor: 2.1 },
		nfl: { totalPeriods: 4, periodLenMin: 15, pacingFactor: 2.0 },
		cfb: { totalPeriods: 4, periodLenMin: 15, pacingFactor: 2.0 },
		cbb: { totalPeriods: 2, periodLenMin: 20, pacingFactor: 1.8 },
		cwbb: { totalPeriods: 4, periodLenMin: 10, pacingFactor: 1.8 },
		nhl: { totalPeriods: 3, periodLenMin: 20, pacingFactor: 1.6 },
	});

const BREAK_PERIODS: ReadonlySet<string> = new Set([
	"HT",
	"BT",
	"INT",
	"INTERMISSION",
	"HALFTIME",
]);

function parsePeriodIndex(
	normalizedPeriod: string,
	totalPeriods: number,
): number | null {
	if (normalizedPeriod === "OT") return totalPeriods + 1;
	const qMatch = /^Q([1-4])$/.exec(normalizedPeriod) ?? /^([1-4])Q$/.exec(normalizedPeriod);
	if (qMatch?.[1]) return Number(qMatch[1]);
	const pMatch = /^([1-3])P$/.exec(normalizedPeriod) ?? /^P([1-3])$/.exec(normalizedPeriod);
	if (pMatch?.[1]) return Number(pMatch[1]);
	const hMatch = /^([1-2])H$/.exec(normalizedPeriod) ?? /^H([1-2])$/.exec(normalizedPeriod);
	if (hMatch?.[1]) return Number(hMatch[1]);
	return null;
}

/**
 * Pure: derive remaining wall-clock minutes from Gamma's live `elapsed` clock.
 * Live-verified 2026-12-26: NBA/NFL `elapsed` is **remaining game clock** (`MM:SS`
 * countdown inside the current period). Soccer uses count-up minutes (`NN'` / `NN+M'`).
 * Returns `null` on missing, break, or unrecognized clocks so callers fall back cleanly.
 */
export function estimateRemainingMinutesFromClock(
	sportOrAsset: string,
	period: string | null | undefined,
	clock: string | null | undefined,
	config: VolatilityRankerConfig = VOLATILITY_RANKER_V2_CONFIG,
): number | null {
	const rawClock = clock?.trim() ?? "";
	const normalizedPeriod = period?.trim().toUpperCase() ?? "";
	if (!rawClock || !normalizedPeriod || BREAK_PERIODS.has(normalizedPeriod)) {
		return null;
	}
	const sportKey = sportOrAsset.trim().toLowerCase();
	const expected = Object.hasOwn(config.expectedGameMinutes, sportKey)
		? (config.expectedGameMinutes[sportKey] as number)
		: (config.expectedGameMinutes.default ?? 135);

	if (sportKey === "soccer") {
		if (
			normalizedPeriod !== "1H" &&
			normalizedPeriod !== "2H" &&
			normalizedPeriod !== "ET"
		) {
			return null;
		}
		const soccerMatch = /^(\d{1,3})(?:\+(\d{1,2}))?'?$/.exec(rawClock);
		if (!soccerMatch?.[1]) return null;
		const playedMin = Number.parseInt(soccerMatch[1], 10);
		if (!Number.isFinite(playedMin) || playedMin < 0 || playedMin > 150) {
			return null;
		}
		const targetMin = normalizedPeriod === "ET" ? 120 : 90;
		return clamp(targetMin - playedMin, config.tauFloorMinutes, expected);
	}

	if (!Object.hasOwn(COUNTDOWN_SPORT_SPECS, sportKey)) return null;
	const spec = COUNTDOWN_SPORT_SPECS[sportKey] as CountdownSportSpec;
	const mmssMatch = /^(\d{1,2}):([0-5]\d)$/.exec(rawClock);
	if (!mmssMatch?.[1] || !mmssMatch[2]) return null;
	const mins = Number.parseInt(mmssMatch[1], 10);
	const secs = Number.parseInt(mmssMatch[2], 10);
	if (!Number.isFinite(mins) || !Number.isFinite(secs)) return null;

	const periodIdx = parsePeriodIndex(normalizedPeriod, spec.totalPeriods);
	if (periodIdx === null) return null;
	const gameClockLeftInPeriod = mins + secs / 60;
	if (normalizedPeriod === "OT") {
		return clamp(
			gameClockLeftInPeriod * spec.pacingFactor,
			config.tauFloorMinutes,
			12,
		);
	}
	if (periodIdx < 1 || periodIdx > spec.totalPeriods) return null;
	if (gameClockLeftInPeriod > spec.periodLenMin + 0.01) return null;
	const remainingPeriods = spec.totalPeriods - periodIdx;
	const wallMinutes =
		(remainingPeriods * spec.periodLenMin + gameClockLeftInPeriod) *
		spec.pacingFactor;
	return clamp(wallMinutes, config.tauFloorMinutes, expected);
}

/** Pure: estimate minutes remaining for a market (uses live Gamma clock in `v2`, duration + period clamps otherwise). */
export function estimateVolatilityMinutesRemaining(
	input: Pick<
		VolatilityCandidateInput,
		| "marketClass"
		| "sportOrAsset"
		| "period"
		| "clock"
		| "startedAtMs"
		| "endDateMs"
	>,
	nowMs: number,
	config: VolatilityRankerConfig = VOLATILITY_RANKER_CONFIG,
): number | null {
	if (!Number.isFinite(nowMs)) return null;
	if (input.marketClass === "crypto_short") {
		if (input.endDateMs === null || !Number.isFinite(input.endDateMs)) {
			return null;
		}
		return (input.endDateMs - nowMs) / 60_000;
	}
	if (config.useLiveClock) {
		const fromClock = estimateRemainingMinutesFromClock(
			input.sportOrAsset,
			input.period,
			input.clock,
			config,
		);
		if (fromClock !== null) return fromClock;
	}
	if (input.startedAtMs === null || !Number.isFinite(input.startedAtMs)) {
		return null;
	}
	const sportKey = input.sportOrAsset.trim().toLowerCase();
	const expected = Object.hasOwn(config.expectedGameMinutes, sportKey)
		? (config.expectedGameMinutes[sportKey] as number)
		: (config.expectedGameMinutes.default ?? 135);
	const elapsedMin = (nowMs - input.startedAtMs) / 60_000;
	let remaining = Math.max(0, expected - Math.max(0, elapsedMin));
	const normalizedPeriod = input.period?.trim().toUpperCase() ?? "";
	if (
		normalizedPeriod.length > 0 &&
		Object.hasOwn(config.periodMaxMinutesRemaining, normalizedPeriod)
	) {
		const periodCap = config.periodMaxMinutesRemaining[
			normalizedPeriod
		] as number;
		remaining = Math.min(remaining, periodCap);
	}
	return remaining;
}

/** Pure: deterministic retain key for capping ring-buffer tracking (`<=150` conditions). */
export function computeVolatilityTrackPriority(
	input: Pick<
		VolatilityCandidateInput,
		| "marketClass"
		| "sportOrAsset"
		| "period"
		| "clock"
		| "startedAtMs"
		| "endDateMs"
		| "bestBid"
		| "bestAsk"
		| "liquidityUsd"
		| "volumeUsd"
		| "closed"
		| "ended"
		| "lifecyclePhase"
	>,
	nowMs: number,
	config: VolatilityRankerConfig = VOLATILITY_RANKER_CONFIG,
): number {
	const period = input.period?.trim().toUpperCase() ?? "";
	if (
		input.closed === true ||
		input.ended === true ||
		input.lifecyclePhase === "terminal" ||
		input.lifecyclePhase === "pre_start" ||
		(period.length > 0 && VOLATILITY_TERMINAL_OR_SUSPENDED_PERIODS.has(period))
	) {
		return -1;
	}
	if (
		input.bestBid === null ||
		input.bestAsk === null ||
		!Number.isFinite(input.bestBid) ||
		!Number.isFinite(input.bestAsk) ||
		input.bestAsk <= input.bestBid ||
		input.liquidityUsd === null ||
		!Number.isFinite(input.liquidityUsd) ||
		input.volumeUsd === null ||
		!Number.isFinite(input.volumeUsd)
	) {
		return -1;
	}
	if (input.marketClass === "sports_esports") {
		if (period.length > 0 && VOLATILITY_NOT_STARTED_PERIODS.has(period)) {
			return -1;
		}
		const hasStarted =
			input.lifecyclePhase === "live" ||
			(input.startedAtMs !== null &&
				Number.isFinite(input.startedAtMs) &&
				input.startedAtMs <= nowMs);
		if (!hasStarted) return -1;
	}
	const spreadCents = (input.bestAsk - input.bestBid) * 100;
	if (spreadCents > config.maxSpreadCents) return -1;
	if (input.liquidityUsd < config.minLiquidityByClass[input.marketClass]) {
		return -1;
	}
	if (input.volumeUsd < config.minVolumeByClass[input.marketClass]) {
		return -1;
	}
	const mid = clamp((input.bestBid + input.bestAsk) / 2, 0, 1);
	if (mid < config.minMid || mid > config.maxMid) return -1;
	const tau = estimateVolatilityMinutesRemaining(input, nowMs, config);
	if (tau === null) return -1;
	if (input.marketClass === "crypto_short") {
		if (
			tau < -config.cryptoExpiredGraceMinutes ||
			tau > config.cryptoMaxMinutes
		) {
			return -1;
		}
	}
	const tauEff = Math.max(tau, config.tauFloorMinutes);
	const gamma = 100 * Math.sqrt((mid * (1 - mid)) / tauEff);
	return gamma * computeVolatilityLiquidityFactor(input.liquidityUsd, config);
}

/** Pure: rank live candidates with deterministic 1-per-event dedupe and state-in/out `climax_hold`. */
export function rankVolatilityMarkets(
	request: VolatilityRankRequest,
	config: VolatilityRankerConfig = VOLATILITY_RANKER_CONFIG,
): VolatilityRankResult {
	const excluded: Partial<Record<VolatilityExclusionReason, number>> = {};
	const exclude = (reason: VolatilityExclusionReason) => {
		excluded[reason] = (excluded[reason] ?? 0) + 1;
	};

	const prevState = request.prevState ?? EMPTY_VOLATILITY_RANK_STATE;
	const priorTopSet = new Set(prevState.priorTopIds);
	const nextClimaxEntered: Record<string, number> = {};

	// Canonicalize and dedupe by conditionId so output is independent of input order.
	const canonical = [...request.markets]
		.map((market) => ({ market, key: market.conditionId.toLowerCase() }))
		.sort((a, b) => compareIds(a.key, b.key));
	const unique = new Map<string, VolatilityCandidateInput>();
	for (const { market, key } of canonical) {
		if (!unique.has(key)) {
			unique.set(key, market);
		}
	}

	const scored: Array<Omit<VolatilityRankedMarket, "rank">> = [];
	for (const market of unique.values()) {
		const eventSlug = market.eventSlug.trim().toLowerCase();
		if (
			!market.conditionId ||
			!eventSlug ||
			market.volumeUsd === null ||
			!Number.isFinite(market.volumeUsd) ||
			market.liquidityUsd === null ||
			!Number.isFinite(market.liquidityUsd)
		) {
			exclude("missing_field");
			continue;
		}

		const period = market.period?.trim().toUpperCase() ?? "";
		if (
			market.closed === true ||
			market.ended === true ||
			market.lifecyclePhase === "terminal" ||
			(period.length > 0 &&
				VOLATILITY_TERMINAL_OR_SUSPENDED_PERIODS.has(period))
		) {
			exclude("terminal_or_suspended");
			continue;
		}

		const estimatedMinutes = estimateVolatilityMinutesRemaining(
			market,
			request.nowMs,
			config,
		);
		if (estimatedMinutes === null) {
			exclude("missing_field");
			continue;
		}

		if (market.marketClass === "sports_esports") {
			if (
				market.lifecyclePhase === "pre_start" ||
				(period.length > 0 && VOLATILITY_NOT_STARTED_PERIODS.has(period)) ||
				(market.startedAtMs !== null && market.startedAtMs > request.nowMs)
			) {
				exclude("pre_start");
				continue;
			}
		} else if (
			estimatedMinutes < -config.cryptoExpiredGraceMinutes ||
			estimatedMinutes > config.cryptoMaxMinutes
		) {
			exclude("expired_or_out_of_window");
			continue;
		}

		const { bestBid, bestAsk } = market;
		if (
			bestBid === null ||
			bestAsk === null ||
			!Number.isFinite(bestBid) ||
			!Number.isFinite(bestAsk) ||
			bestBid <= 0 ||
			bestAsk >= 1 ||
			bestAsk <= bestBid
		) {
			exclude("no_book");
			continue;
		}

		const spreadCents = (bestAsk - bestBid) * 100;
		if (spreadCents > config.maxSpreadCents + 1e-9) {
			exclude("wide_spread");
			continue;
		}

		const minLiq = config.minLiquidityByClass[market.marketClass];
		if (market.liquidityUsd < minLiq) {
			exclude("low_liquidity");
			continue;
		}

		const minVol = config.minVolumeByClass[market.marketClass];
		if (market.volumeUsd < minVol) {
			exclude("low_volume");
			continue;
		}

		const mid = clamp((bestBid + bestAsk) / 2, 0, 1);
		const inBand = mid >= config.minMid - 1e-9 && mid <= config.maxMid + 1e-9;

		let phase: VolatilityMarketPhase = "live";
		let climaxRemainingSec: number | null = null;
		if (!inBand) {
			const prevEnteredAt = Object.hasOwn(
				prevState.climaxHoldEnteredAtMs,
				market.conditionId,
			)
				? (prevState.climaxHoldEnteredAtMs[market.conditionId] as number)
				: undefined;
			const enteredAt =
				prevEnteredAt ??
				(priorTopSet.has(market.conditionId) ? request.nowMs : undefined);
			if (enteredAt === undefined) {
				exclude("out_of_band");
				continue;
			}
			const elapsedMs = Math.max(0, request.nowMs - enteredAt);
			if (elapsedMs > config.climaxHoldMs) {
				exclude("out_of_band");
				continue;
			}
			phase = "climax_hold";
			climaxRemainingSec = round((config.climaxHoldMs - elapsedMs) / 1_000, 1);
			nextClimaxEntered[market.conditionId] = enteredAt;
		}

		const metrics = computeVolatilityMetrics({
			mid,
			estimatedMinutesRemaining: estimatedMinutes,
			spreadCents,
			liquidityUsd: market.liquidityUsd,
			series: market.series,
			nowMs: request.nowMs,
			config,
		});

		scored.push({
			conditionId: market.conditionId,
			eventSlug,
			marketSlug: market.marketSlug,
			question: market.question,
			marketClass: market.marketClass,
			sportOrAsset: market.sportOrAsset,
			marketType: market.marketType,
			outcomes: market.outcomes,
			tokenIds: market.tokenIds,
			mid: round(mid, 4),
			bestBid: round(bestBid, 4),
			bestAsk: round(bestAsk, 4),
			volumeUsd: round(market.volumeUsd, 2),
			liquidityUsd: round(market.liquidityUsd, 2),
			phase,
			climaxRemainingSec,
			period: market.period,
			clock: market.clock ?? null,
			score: market.score,
			startedAtMs: market.startedAtMs,
			endDateMs: market.endDateMs,
			metrics,
		});
	}

	scored.sort(
		(a, b) =>
			b.metrics.score - a.metrics.score ||
			compareIds(a.conditionId, b.conditionId),
	);

	// Enforce maxMarketsPerEvent per event (`v1`) or per `(eventSlug, marketType)` (`v2`).
	const eventCounts = new Map<string, number>();
	const deduped: Array<Omit<VolatilityRankedMarket, "rank">> = [];
	for (const entry of scored) {
		const dedupeKey =
			config.dedupeMode === "event_and_type"
				? `${entry.eventSlug}::${entry.marketType}`
				: entry.eventSlug;
		const count = eventCounts.get(dedupeKey) ?? 0;
		if (count >= config.maxMarketsPerEvent) {
			exclude("secondary_event_market");
			delete nextClimaxEntered[entry.conditionId];
			continue;
		}
		eventCounts.set(dedupeKey, count + 1);
		deduped.push(entry);
	}

	const ranked: VolatilityRankedMarket[] = deduped.map((entry, idx) => ({
		...entry,
		rank: idx + 1,
	}));

	const priorTopIds = ranked
		.slice(0, config.climaxTopN)
		.map((entry) => entry.conditionId);

	return {
		version: VOLATILITY_RANKER_VERSION,
		ranked,
		excludedCounts: excluded,
		nextState: {
			priorTopIds,
			climaxHoldEnteredAtMs: nextClimaxEntered,
		},
	};
}

/**
 * Pure: state-in/state-out hero spotlight hysteresis. Keeps the current hero
 * while it remains in the top `heroEligibleTopN` unless a challenger leads by
 * at least `heroSwapLeadPct` continuously for `heroSwapHoldMs`.
 */
export function resolveVolatilityHero(
	ranked: readonly VolatilityRankedMarket[],
	prevState: VolatilityHeroState | undefined,
	nowMs: number,
	config: VolatilityRankerConfig = VOLATILITY_RANKER_CONFIG,
): VolatilityHeroResolution {
	const state = prevState ?? EMPTY_VOLATILITY_HERO_STATE;
	if (ranked.length === 0) {
		return {
			heroConditionId: null,
			challenger: null,
			nextState: EMPTY_VOLATILITY_HERO_STATE,
		};
	}

	const leader = ranked[0] as VolatilityRankedMarket;
	const eligible = ranked.slice(0, config.heroEligibleTopN);
	const currentHero = state.heroConditionId
		? eligible.find((item) => item.conditionId === state.heroConditionId)
		: undefined;

	// Initial pick or previous hero exited Top N -> swap immediately.
	if (!currentHero) {
		return {
			heroConditionId: leader.conditionId,
			challenger: null,
			nextState: {
				heroConditionId: leader.conditionId,
				challengerConditionId: null,
				challengerSinceMs: null,
			},
		};
	}

	// Current hero is still #1 -> clear challenger.
	if (leader.conditionId === currentHero.conditionId) {
		return {
			heroConditionId: currentHero.conditionId,
			challenger: null,
			nextState: {
				heroConditionId: currentHero.conditionId,
				challengerConditionId: null,
				challengerSinceMs: null,
			},
		};
	}

	const heroScore = currentHero.metrics.score;
	const leadPct =
		heroScore > 0 ? (leader.metrics.score - heroScore) / heroScore : 1;

	if (leadPct < config.heroSwapLeadPct) {
		return {
			heroConditionId: currentHero.conditionId,
			challenger: null,
			nextState: {
				heroConditionId: currentHero.conditionId,
				challengerConditionId: null,
				challengerSinceMs: null,
			},
		};
	}

	const sinceMs =
		state.challengerConditionId === leader.conditionId &&
		state.challengerSinceMs !== null &&
		Number.isFinite(state.challengerSinceMs)
			? state.challengerSinceMs
			: nowMs;
	const heldMs = Math.max(0, nowMs - sinceMs);

	if (heldMs >= config.heroSwapHoldMs) {
		return {
			heroConditionId: leader.conditionId,
			challenger: null,
			nextState: {
				heroConditionId: leader.conditionId,
				challengerConditionId: null,
				challengerSinceMs: null,
			},
		};
	}

	return {
		heroConditionId: currentHero.conditionId,
		challenger: {
			conditionId: leader.conditionId,
			leadPct: round(leadPct * 100, 1),
			heldSeconds: round(heldMs / 1_000, 1),
			requiredSeconds: round(config.heroSwapHoldMs / 1_000, 1),
		},
		nextState: {
			heroConditionId: currentHero.conditionId,
			challengerConditionId: leader.conditionId,
			challengerSinceMs: sinceMs,
		},
	};
}
