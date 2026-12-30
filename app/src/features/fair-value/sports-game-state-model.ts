// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/fair-value/sports-game-state-model`
 * Purpose: Pure causal pregame and halftime/period-break sports win-probability
 *   model combining Shin/power devigged sharp consensus priors, causal lineup or
 *   injury log-odds shocks, and discrete break game-state pricing (Stern 1994
 *   Brownian score-differential for NBA/NFL with possession & field-position EP;
 *   exact Skellam remaining-goals distribution for NHL/Soccer 2-way and 3-way).
 * Scope: Zero I/O, zero `node:*`, zero clocks, relative `./` imports only.
 * Invariants:
 *   - ZERO_FREE_INPLAY_FEED — `live_play` explicitly refuses until a sub-second
 *     arena feed is attached (spike.5026 proved free PBP lags +12.5..+44s).
 *   - STRICT_CAUSALITY — every book quote, lineup shock, and score-clock record
 *     must satisfy `0 <= observedAtMs <= asOfMs` within its freshness window.
 *   - SIMPLEX_COHERENCE — NHL/Soccer 3-way `(home, draw, away)` sum to `1`.
 * Side-effects: none.
 * Links: work/items/story.5074, work/items/spike.5026,
 *   https://poly.cognidao.org/knowledge/fair-value-models
 * @public
 */

import {
	buildFairValueEstimate,
	buildFairValueRefusal,
	type FairValueModel,
	type FairValueResult,
	validateCausalTimestamp,
} from "./contract";
import {
	clampProb,
	logit,
	normCdf,
	normInv,
	sigmoid,
	skellamOutcomeProbs,
	solvePowerDevigExponent,
	solveShinDevig,
} from "./math";

export const SPORTS_GAME_STATE_MODEL_ID =
	"sports-pregame-halftime-state" as const;
export const SPORTS_GAME_STATE_MODEL_SEMVER = "1.0.0" as const;
export const SPORTS_GAME_STATE_SCHEMA = "sports-game-state" as const;

export type SportCode = "nba" | "nhl" | "nfl" | "soccer";

export type SportsCheckpoint =
	| "pregame"
	| "period_break"
	| "halftime"
	| "live_play";

export type SportsMarketKind =
	| "moneyline_home"
	| "regulation_three_way_home"
	| "regulation_three_way_draw"
	| "regulation_three_way_away";

export interface SharpSportsBookQuote {
	readonly bookId: string;
	readonly homeImpliedProb: number;
	readonly awayImpliedProb: number;
	readonly drawImpliedProb?: number | null;
	readonly weight?: number;
	readonly observedAtMs: number;
}

/**
 * Incremental causal lineup/injury shock in log-odds units.
 * Caller obligation: supply only shocks NOT already reflected in `sharpQuotes`
 * (avoid double-counting news that predates `quote.observedAtMs`).
 */
export interface SportsLineupShock {
	readonly shockId: string;
	readonly deltaLogOdds: number;
	readonly sigmaLogOdds?: number;
	readonly observedAtMs: number;
}

export interface SportsScoreClockState {
	readonly homeScore: number;
	readonly awayScore: number;
	readonly remainingRegulationMin: number;
	readonly possession?: "home" | "away" | "neutral";
	readonly yardsToGoal?: number | null;
	readonly observedAtMs: number;
}

export interface SportsGameState {
	readonly sport: SportCode;
	readonly checkpoint: SportsCheckpoint;
	readonly marketKind: SportsMarketKind;
	readonly sharpQuotes: readonly SharpSportsBookQuote[];
	readonly shocks?: readonly SportsLineupShock[];
	readonly scoreClock?: SportsScoreClockState | null;
	readonly expectedTotalGoals?: number | null;
	/**
	 * Optional empirically calibrated probability that the home team wins an
	 * overtime/shootout tiebreaker for 2-way hockey/soccer markets `(0, 1)`.
	 */
	readonly otHomeWinProbOverride?: number | null;
	readonly asOfMs: number;
}

export interface SportsGameStateParams {
	readonly maxPriorAgeMs: number;
	readonly maxShockAgeMs: number;
	readonly maxGameStateAgeMs: number;
	readonly devigMethod: "shin_devig" | "power_devig";
	readonly maxSingleShockLogOdds: number;
	readonly nbaFullGameSigmaPts: number;
	readonly nbaPossessionValuePts: number;
	readonly nflFullGameSigmaPts: number;
	readonly nflPossessionBasePts: number;
	readonly nflFieldPositionPtsPerYard: number;
	readonly nhlExpectedTotalGoals: number;
	readonly soccerExpectedTotalGoals: number;
	/**
	 * Base home OT/shootout win probability `(0, 1)` used when no state override is set.
	 * Default `(otHomeBaseProb=0.5, otPriorShrinkageWeight=0.5)` is a neutral uncalibrated
	 * prior that must be empirically fitted on NHL/Soccer OT outcomes before live quoting.
	 */
	readonly otHomeBaseProb: number;
	/** Shrinkage weight `[0, 1]` toward `pPriorAdj` in `pOtHome = (1-w)*base + w*pPriorAdj`. */
	readonly otPriorShrinkageWeight: number;
}

export const DEFAULT_SPORTS_GAME_STATE_PARAMS: SportsGameStateParams =
	Object.freeze({
		maxPriorAgeMs: 3_600_000,
		maxShockAgeMs: 21_600_000,
		maxGameStateAgeMs: 120_000,
		devigMethod: "shin_devig",
		maxSingleShockLogOdds: 2.5,
		nbaFullGameSigmaPts: 12,
		nbaPossessionValuePts: 0.55,
		nflFullGameSigmaPts: 13.5,
		nflPossessionBasePts: 2.0,
		nflFieldPositionPtsPerYard: 0.05,
		nhlExpectedTotalGoals: 6.0,
		soccerExpectedTotalGoals: 2.65,
		otHomeBaseProb: 0.5,
		otPriorShrinkageWeight: 0.5,
	});

const REGULATION_MINUTES: Readonly<Record<SportCode, number>> = {
	nba: 48,
	nhl: 60,
	nfl: 60,
	soccer: 90,
};

function isThreeWayMarket(kind: SportsMarketKind): boolean {
	return (
		kind === "regulation_three_way_home" ||
		kind === "regulation_three_way_draw" ||
		kind === "regulation_three_way_away"
	);
}

function areParamsValid(p: SportsGameStateParams): boolean {
	return (
		Number.isFinite(p.maxPriorAgeMs) &&
		p.maxPriorAgeMs >= 0 &&
		Number.isFinite(p.maxShockAgeMs) &&
		p.maxShockAgeMs >= 0 &&
		Number.isFinite(p.maxGameStateAgeMs) &&
		p.maxGameStateAgeMs >= 0 &&
		(p.devigMethod === "shin_devig" || p.devigMethod === "power_devig") &&
		Number.isFinite(p.maxSingleShockLogOdds) &&
		p.maxSingleShockLogOdds > 0 &&
		Number.isFinite(p.nbaFullGameSigmaPts) &&
		p.nbaFullGameSigmaPts > 0 &&
		Number.isFinite(p.nbaPossessionValuePts) &&
		p.nbaPossessionValuePts >= 0 &&
		Number.isFinite(p.nflFullGameSigmaPts) &&
		p.nflFullGameSigmaPts > 0 &&
		Number.isFinite(p.nflPossessionBasePts) &&
		p.nflPossessionBasePts >= 0 &&
		Number.isFinite(p.nflFieldPositionPtsPerYard) &&
		p.nflFieldPositionPtsPerYard >= 0 &&
		Number.isFinite(p.nhlExpectedTotalGoals) &&
		p.nhlExpectedTotalGoals > 0 &&
		p.nhlExpectedTotalGoals <= 30 &&
		Number.isFinite(p.soccerExpectedTotalGoals) &&
		p.soccerExpectedTotalGoals > 0 &&
		p.soccerExpectedTotalGoals <= 20 &&
		Number.isFinite(p.otHomeBaseProb) &&
		p.otHomeBaseProb > 0 &&
		p.otHomeBaseProb < 1 &&
		Number.isFinite(p.otPriorShrinkageWeight) &&
		p.otPriorShrinkageWeight >= 0 &&
		p.otPriorShrinkageWeight <= 1
	);
}

function fail(
	reason: Parameters<typeof buildFairValueRefusal>[0]["reason"],
	detail: string,
	asOfMs: number,
): FairValueResult {
	return buildFairValueRefusal({
		modelId: SPORTS_GAME_STATE_MODEL_ID,
		modelSemver: SPORTS_GAME_STATE_MODEL_SEMVER,
		vertical: "sports_pregame_halftime",
		reason,
		detail,
		asOfMs,
	});
}

function devigQuote(
	probs: readonly number[],
	method: SportsGameStateParams["devigMethod"],
): readonly number[] | null {
	if (method === "shin_devig") return solveShinDevig(probs);
	const exp = solvePowerDevigExponent(probs);
	if (exp === null) return null;
	const weights = probs.map((p) => p ** exp);
	let sum = 0;
	for (const w of weights) sum += w;
	if (!Number.isFinite(sum) || sum <= 0) return null;
	return weights.map((w) => w / sum);
}

function solveHomeShareForTwoWay(
	muTotal: number,
	targetProb: number,
	pOtHome: number,
): number {
	const evalGap = (share: number): number => {
		const sk = skellamOutcomeProbs(muTotal * share, muTotal * (1 - share), 0);
		if (!sk) return Number.NaN;
		return sk.pHomeWin + pOtHome * sk.pDraw - targetProb;
	};
	let lo = 0.005;
	let hi = 0.995;
	for (let i = 0; i < 64; i += 1) {
		const mid = 0.5 * (lo + hi);
		const gap = evalGap(mid);
		if (!Number.isFinite(gap) || Math.abs(gap) <= 1e-10 || hi - lo <= 1e-10) {
			return mid;
		}
		if (gap < 0) lo = mid;
		else hi = mid;
	}
	return 0.5 * (lo + hi);
}

function solveHomeShareForThreeWayDiff(
	muTotal: number,
	targetHomeMinusAway: number,
): { readonly share: number; readonly drawProb: number } {
	let lo = 0.005;
	let hi = 0.995;
	let lastDraw = 0.2;
	for (let i = 0; i < 48; i += 1) {
		const mid = 0.5 * (lo + hi);
		const sk = skellamOutcomeProbs(muTotal * mid, muTotal * (1 - mid), 0);
		if (!sk) break;
		lastDraw = sk.pDraw;
		const diff = sk.pHomeWin - sk.pAwayWin;
		if (Math.abs(diff - targetHomeMinusAway) <= 1e-9 || hi - lo <= 1e-9) {
			return { share: mid, drawProb: sk.pDraw };
		}
		if (diff < targetHomeMinusAway) lo = mid;
		else hi = mid;
	}
	return { share: 0.5 * (lo + hi), drawProb: lastDraw };
}

function calibrateThreeWayLambdas(
	targetHome: number,
	targetDraw: number,
	targetAway: number,
	fixedTotalGoals: number | null,
): { readonly lambdaHome: number; readonly lambdaAway: number } {
	const targetDiff = targetHome - targetAway;
	if (fixedTotalGoals !== null) {
		const { share } = solveHomeShareForThreeWayDiff(
			fixedTotalGoals,
			targetDiff,
		);
		return {
			lambdaHome: fixedTotalGoals * share,
			lambdaAway: fixedTotalGoals * (1 - share),
		};
	}
	// Draw probability decreases monotonically with total goals at fixed win-margin target.
	let loMu = 0.1;
	let hiMu = 16;
	let bestMu = 2.65;
	let bestShare = 0.5;
	for (let i = 0; i < 40; i += 1) {
		const midMu = 0.5 * (loMu + hiMu);
		const solved = solveHomeShareForThreeWayDiff(midMu, targetDiff);
		bestMu = midMu;
		bestShare = solved.share;
		if (Math.abs(solved.drawProb - targetDraw) <= 1e-6 || hiMu - loMu <= 1e-6) {
			break;
		}
		if (solved.drawProb > targetDraw) loMu = midMu;
		else hiMu = midMu;
	}
	return {
		lambdaHome: bestMu * bestShare,
		lambdaAway: bestMu * (1 - bestShare),
	};
}

function pickMarketProb(
	kind: SportsMarketKind,
	probs: {
		readonly pHomeWin: number;
		readonly pDraw: number;
		readonly pAwayWin: number;
	},
): number {
	if (kind === "regulation_three_way_home") return probs.pHomeWin;
	if (kind === "regulation_three_way_draw") return probs.pDraw;
	return probs.pAwayWin;
}

/** Evaluate pure causal pregame or period-break/halftime sports win probability. */
export function evaluateSportsGameStateFairValue(
	state: SportsGameState,
	params: SportsGameStateParams = DEFAULT_SPORTS_GAME_STATE_PARAMS,
): FairValueResult {
	const asOfMs = state.asOfMs;
	if (!areParamsValid(params)) {
		return fail("invalid_params", "invalid_sports_params", asOfMs);
	}
	if (!Number.isFinite(asOfMs)) {
		return fail("invalid_state", "non_finite_as_of", asOfMs);
	}
	if (state.checkpoint === "live_play") {
		return fail(
			"unsupported_contract",
			"live_inplay_requires_subsecond_feed",
			asOfMs,
		);
	}
	if (
		state.sport !== "nba" &&
		state.sport !== "nhl" &&
		state.sport !== "nfl" &&
		state.sport !== "soccer"
	) {
		return fail("unsupported_contract", "unknown_sport", asOfMs);
	}
	if (
		state.checkpoint !== "pregame" &&
		state.checkpoint !== "period_break" &&
		state.checkpoint !== "halftime"
	) {
		return fail("unsupported_contract", "unknown_checkpoint", asOfMs);
	}
	const threeWay = isThreeWayMarket(state.marketKind);
	if (state.marketKind !== "moneyline_home" && !threeWay) {
		return fail("unsupported_contract", "unknown_sports_market_kind", asOfMs);
	}
	if (threeWay && (state.sport === "nba" || state.sport === "nfl")) {
		return fail(
			"unsupported_contract",
			"three_way_unsupported_for_sport",
			asOfMs,
		);
	}
	if (!Array.isArray(state.sharpQuotes) || state.sharpQuotes.length === 0) {
		return fail("insufficient_history", "empty_sharp_quotes", asOfMs);
	}
	if (
		state.expectedTotalGoals !== undefined &&
		state.expectedTotalGoals !== null &&
		(!Number.isFinite(state.expectedTotalGoals) ||
			state.expectedTotalGoals <= 0 ||
			state.expectedTotalGoals > 30)
	) {
		return fail("invalid_state", "invalid_expected_total_goals", asOfMs);
	}
	if (
		state.otHomeWinProbOverride !== undefined &&
		state.otHomeWinProbOverride !== null &&
		(!Number.isFinite(state.otHomeWinProbOverride) ||
			state.otHomeWinProbOverride <= 0 ||
			state.otHomeWinProbOverride >= 1)
	) {
		return fail("invalid_state", "invalid_ot_home_win_prob", asOfMs);
	}

	const seenBooks = new Set<string>();
	let weightSum = 0;
	let weightedLogitHome = 0;
	let weightedLogH = 0;
	let weightedLogD = 0;
	let weightedLogA = 0;
	let minQuoteObsMs = Number.POSITIVE_INFINITY;
	let maxQuoteObsMs = Number.NEGATIVE_INFINITY;
	let minBookDisp = Number.POSITIVE_INFINITY;
	let maxBookDisp = Number.NEGATIVE_INFINITY;

	for (const quote of state.sharpQuotes) {
		if (typeof quote.bookId !== "string" || quote.bookId.trim().length === 0) {
			return fail("invalid_state", "empty_book_id", asOfMs);
		}
		const normBook = quote.bookId.trim();
		if (seenBooks.has(normBook)) {
			return fail("invalid_state", "duplicate_book_id", asOfMs);
		}
		seenBooks.add(normBook);
		const qCheck = validateCausalTimestamp(
			quote.observedAtMs,
			asOfMs,
			params.maxPriorAgeMs,
			`book_${normBook}`,
		);
		if (!qCheck.ok) return fail(qCheck.reason, qCheck.detail, asOfMs);

		const weight = quote.weight ?? 1;
		if (!Number.isFinite(weight) || weight <= 0) {
			return fail("invalid_state", "invalid_book_weight", asOfMs);
		}
		if (
			!Number.isFinite(quote.homeImpliedProb) ||
			!Number.isFinite(quote.awayImpliedProb) ||
			quote.homeImpliedProb <= 0 ||
			quote.homeImpliedProb >= 1 ||
			quote.awayImpliedProb <= 0 ||
			quote.awayImpliedProb >= 1
		) {
			return fail("invalid_state", "invalid_book_implied_prob", asOfMs);
		}

		if (threeWay) {
			if (
				typeof quote.drawImpliedProb !== "number" ||
				!Number.isFinite(quote.drawImpliedProb) ||
				quote.drawImpliedProb <= 0 ||
				quote.drawImpliedProb >= 1
			) {
				return fail("invalid_state", "missing_draw_implied_prob", asOfMs);
			}
			const dev = devigQuote(
				[quote.homeImpliedProb, quote.drawImpliedProb, quote.awayImpliedProb],
				params.devigMethod,
			);
			if (!dev) return fail("invalid_state", "devig_failed", asOfMs);
			const [qh, qd, qa] = dev as readonly [number, number, number];
			weightedLogH += weight * Math.log(Math.max(1e-9, qh));
			weightedLogD += weight * Math.log(Math.max(1e-9, qd));
			weightedLogA += weight * Math.log(Math.max(1e-9, qa));
			const targetQ =
				state.marketKind === "regulation_three_way_home"
					? qh
					: state.marketKind === "regulation_three_way_draw"
						? qd
						: qa;
			if (targetQ < minBookDisp) minBookDisp = targetQ;
			if (targetQ > maxBookDisp) maxBookDisp = targetQ;
		} else {
			const dev = devigQuote(
				[quote.homeImpliedProb, quote.awayImpliedProb],
				params.devigMethod,
			);
			if (!dev) return fail("invalid_state", "devig_failed", asOfMs);
			const qh = dev[0] as number;
			weightedLogitHome += weight * logit(qh, 1e-6);
			if (qh < minBookDisp) minBookDisp = qh;
			if (qh > maxBookDisp) maxBookDisp = qh;
		}
		weightSum += weight;
		if (quote.observedAtMs < minQuoteObsMs) minQuoteObsMs = quote.observedAtMs;
		if (quote.observedAtMs > maxQuoteObsMs) maxQuoteObsMs = quote.observedAtMs;
	}

	let totalShockLogOdds = 0;
	let shockVarLogOdds = 0;
	let shockPredatesQuoteCount = 0;
	let minObservedAtMs = minQuoteObsMs;
	const seenShocks = new Set<string>();
	for (const shock of state.shocks ?? []) {
		if (
			typeof shock.shockId !== "string" ||
			shock.shockId.trim().length === 0
		) {
			return fail("invalid_state", "empty_shock_id", asOfMs);
		}
		const normShock = shock.shockId.trim();
		if (seenShocks.has(normShock)) {
			return fail("invalid_state", "duplicate_shock_id", asOfMs);
		}
		seenShocks.add(normShock);
		const sCheck = validateCausalTimestamp(
			shock.observedAtMs,
			asOfMs,
			params.maxShockAgeMs,
			`shock_${normShock}`,
		);
		if (!sCheck.ok) return fail(sCheck.reason, sCheck.detail, asOfMs);
		if (
			!Number.isFinite(shock.deltaLogOdds) ||
			Math.abs(shock.deltaLogOdds) > params.maxSingleShockLogOdds
		) {
			return fail("invalid_state", "invalid_shock_delta", asOfMs);
		}
		if (shock.sigmaLogOdds !== undefined) {
			if (!Number.isFinite(shock.sigmaLogOdds) || shock.sigmaLogOdds < 0) {
				return fail("invalid_state", "invalid_shock_sigma", asOfMs);
			}
			shockVarLogOdds += shock.sigmaLogOdds * shock.sigmaLogOdds;
		}
		if (shock.observedAtMs < minQuoteObsMs) {
			shockPredatesQuoteCount += 1;
		}
		totalShockLogOdds += shock.deltaLogOdds;
		if (shock.observedAtMs < minObservedAtMs) {
			minObservedAtMs = shock.observedAtMs;
		}
	}

	const regMin = REGULATION_MINUTES[state.sport];
	const sc = state.scoreClock ?? null;
	if (state.checkpoint === "pregame") {
		if (sc !== null) {
			const scCheck = validateCausalTimestamp(
				sc.observedAtMs,
				asOfMs,
				params.maxGameStateAgeMs,
				"score_clock",
			);
			if (!scCheck.ok) return fail(scCheck.reason, scCheck.detail, asOfMs);
			if (
				sc.homeScore !== 0 ||
				sc.awayScore !== 0 ||
				sc.remainingRegulationMin !== regMin
			) {
				return fail("invalid_state", "pregame_clock_not_initial", asOfMs);
			}
			if (sc.observedAtMs < minObservedAtMs) minObservedAtMs = sc.observedAtMs;
		}
	} else {
		if (sc === null) {
			return fail("insufficient_history", "missing_score_clock", asOfMs);
		}
		const scCheck = validateCausalTimestamp(
			sc.observedAtMs,
			asOfMs,
			params.maxGameStateAgeMs,
			"score_clock",
		);
		if (!scCheck.ok) return fail(scCheck.reason, scCheck.detail, asOfMs);
		if (
			!Number.isInteger(sc.homeScore) ||
			!Number.isInteger(sc.awayScore) ||
			sc.homeScore < 0 ||
			sc.awayScore < 0
		) {
			return fail("invalid_state", "invalid_scores", asOfMs);
		}
		if (!Number.isFinite(sc.remainingRegulationMin)) {
			return fail("invalid_state", "invalid_remaining_minutes", asOfMs);
		}
		if (sc.remainingRegulationMin <= 0) {
			return fail("unsupported_contract", "at_or_past_regulation_end", asOfMs);
		}
		if (sc.remainingRegulationMin >= regMin) {
			return fail("invalid_state", "remaining_minutes_exceeds_reg", asOfMs);
		}
		if (sc.yardsToGoal !== undefined && sc.yardsToGoal !== null) {
			if (
				!Number.isFinite(sc.yardsToGoal) ||
				sc.yardsToGoal < 1 ||
				sc.yardsToGoal > 99
			) {
				return fail("invalid_state", "invalid_yards_to_goal", asOfMs);
			}
		}
		if (sc.observedAtMs < minObservedAtMs) minObservedAtMs = sc.observedAtMs;
	}

	const bookHalfDisp = Math.max(0, 0.5 * (maxBookDisp - minBookDisp));
	const shockSigma = Math.sqrt(shockVarLogOdds);
	const remainingMin =
		state.checkpoint === "pregame"
			? regMin
			: (sc as SportsScoreClockState).remainingRegulationMin;
	const fracRemaining = remainingMin / regMin;
	const scoreDiff =
		state.checkpoint === "pregame"
			? 0
			: (sc as SportsScoreClockState).homeScore -
				(sc as SportsScoreClockState).awayScore;

	let pStar = 0.5;
	let sigmaLogit: number | null = null;
	let regime = `${state.sport}_${state.checkpoint}`;
	const diagnostics: Record<string, unknown> = {
		sport: state.sport,
		checkpoint: state.checkpoint,
		marketKind: state.marketKind,
		devigMethod: params.devigMethod,
		bookCount: state.sharpQuotes.length,
		totalShockLogOdds: Number(totalShockLogOdds.toFixed(6)),
		shockPredatesQuoteCount,
		fracRemaining: Number(fracRemaining.toFixed(4)),
		scoreDiff,
		issuedAtMs: asOfMs,
		earliestQuoteObservedAtMs: minQuoteObsMs,
		latestQuoteObservedAtMs: maxQuoteObsMs,
		scoreClockObservedAtMs: sc ? sc.observedAtMs : null,
	};

	if (state.sport === "nba" || state.sport === "nfl") {
		const pPriorBase = sigmoid(weightedLogitHome / weightSum);
		const pPriorAdj = clampProb(
			sigmoid(logit(pPriorBase, 1e-6) + totalShockLogOdds),
			1e-6,
			1 - 1e-6,
		);
		const sigmaFull =
			state.sport === "nba"
				? params.nbaFullGameSigmaPts
				: params.nflFullGameSigmaPts;
		const muFull = sigmaFull * normInv(pPriorAdj);
		let possPts = 0;
		if (state.checkpoint !== "pregame" && sc !== null) {
			const poss = sc.possession ?? "neutral";
			if (poss === "home" || poss === "away") {
				const sign = poss === "home" ? 1 : -1;
				if (state.sport === "nba") {
					possPts = sign * params.nbaPossessionValuePts;
				} else {
					const ydBoost =
						sc.yardsToGoal !== undefined && sc.yardsToGoal !== null
							? (100 - sc.yardsToGoal - 25) * params.nflFieldPositionPtsPerYard
							: 0;
					possPts = sign * (params.nflPossessionBasePts + ydBoost);
				}
			}
		}
		const remSigma = sigmaFull * Math.sqrt(fracRemaining);
		pStar = clampProb(
			normCdf((scoreDiff + fracRemaining * muFull + possPts) / remSigma),
			1e-6,
			1 - 1e-6,
		);
		sigmaLogit = shockSigma > 0 ? shockSigma : null;
		regime =
			state.checkpoint === "pregame"
				? "pregame_sharp_prior"
				: "stern_brownian_break";
		diagnostics.pPriorAdj = Number(pPriorAdj.toFixed(6));
		diagnostics.possPts = Number(possPts.toFixed(4));
		diagnostics.remSigmaPts = Number(remSigma.toFixed(4));
	} else if (threeWay) {
		const logH = weightedLogH / weightSum + totalShockLogOdds;
		const logD = weightedLogD / weightSum;
		const logA = weightedLogA / weightSum;
		const maxLog = Math.max(logH, logD, logA);
		const rawH = Math.exp(logH - maxLog);
		const rawD = Math.exp(logD - maxLog);
		const rawA = Math.exp(logA - maxLog);
		const rawSum = rawH + rawD + rawA;
		const pH0 = rawH / rawSum;
		const pD0 = rawD / rawSum;
		const pA0 = rawA / rawSum;
		const fixedMu =
			state.expectedTotalGoals !== undefined &&
			state.expectedTotalGoals !== null
				? state.expectedTotalGoals
				: null;
		const { lambdaHome, lambdaAway } = calibrateThreeWayLambdas(
			pH0,
			pD0,
			pA0,
			fixedMu,
		);
		const sk = skellamOutcomeProbs(
			fracRemaining * lambdaHome,
			fracRemaining * lambdaAway,
			scoreDiff,
		);
		if (!sk) return fail("invalid_state", "skellam_eval_failed", asOfMs);
		pStar = clampProb(pickMarketProb(state.marketKind, sk), 1e-6, 1 - 1e-6);
		sigmaLogit = shockSigma > 0 ? shockSigma : null;
		regime =
			state.checkpoint === "pregame"
				? "pregame_sharp_prior_three_way"
				: "skellam_break_three_way";
		diagnostics.lambdaHomeRem = Number((fracRemaining * lambdaHome).toFixed(4));
		diagnostics.lambdaAwayRem = Number((fracRemaining * lambdaAway).toFixed(4));
		diagnostics.pHomeWin = Number(sk.pHomeWin.toFixed(6));
		diagnostics.pDraw = Number(sk.pDraw.toFixed(6));
		diagnostics.pAwayWin = Number(sk.pAwayWin.toFixed(6));
	} else {
		const pPriorBase = sigmoid(weightedLogitHome / weightSum);
		const pPriorAdj = clampProb(
			sigmoid(logit(pPriorBase, 1e-6) + totalShockLogOdds),
			1e-6,
			1 - 1e-6,
		);
		const defaultTotal =
			state.sport === "nhl"
				? params.nhlExpectedTotalGoals
				: params.soccerExpectedTotalGoals;
		const muTotal = state.expectedTotalGoals ?? defaultTotal;
		const hasOtOverride =
			state.otHomeWinProbOverride !== undefined &&
			state.otHomeWinProbOverride !== null;
		const pOtHome = hasOtOverride
			? (state.otHomeWinProbOverride as number)
			: (1 - params.otPriorShrinkageWeight) * params.otHomeBaseProb +
				params.otPriorShrinkageWeight * pPriorAdj;
		const homeShare = solveHomeShareForTwoWay(muTotal, pPriorAdj, pOtHome);
		const lambdaHome = muTotal * homeShare;
		const lambdaAway = muTotal * (1 - homeShare);
		const sk = skellamOutcomeProbs(
			fracRemaining * lambdaHome,
			fracRemaining * lambdaAway,
			scoreDiff,
		);
		if (!sk) return fail("invalid_state", "skellam_eval_failed", asOfMs);
		pStar = clampProb(sk.pHomeWin + pOtHome * sk.pDraw, 1e-6, 1 - 1e-6);
		sigmaLogit = shockSigma > 0 ? shockSigma : null;
		regime =
			state.checkpoint === "pregame"
				? "pregame_sharp_prior"
				: "skellam_break_two_way";
		diagnostics.pPriorAdj = Number(pPriorAdj.toFixed(6));
		diagnostics.lambdaHomeRem = Number((fracRemaining * lambdaHome).toFixed(4));
		diagnostics.lambdaAwayRem = Number((fracRemaining * lambdaAway).toFixed(4));
		diagnostics.pOtHome = Number(pOtHome.toFixed(4));
		diagnostics.pOtHomeSource = hasOtOverride
			? "state_override"
			: "param_shrinkage";
	}

	const shockProbUnc = pStar * (1 - pStar) * shockSigma;
	const uncertaintyProb = Math.min(
		0.5,
		Math.max(0.005, bookHalfDisp + shockProbUnc),
	);

	return buildFairValueEstimate({
		modelId: SPORTS_GAME_STATE_MODEL_ID,
		modelSemver: SPORTS_GAME_STATE_MODEL_SEMVER,
		vertical: "sports_pregame_halftime",
		pStar,
		uncertaintyProb,
		sigmaLogit,
		observedAtMs: minObservedAtMs,
		asOfMs,
		sourceId:
			state.checkpoint === "pregame"
				? "fair_value:sports_pregame_prior"
				: "fair_value:sports_break_state",
		regime,
		diagnostics,
	});
}

export const sportsGameStateFairValueModel: FairValueModel<
	SportsGameState,
	SportsGameStateParams
> = Object.freeze({
	modelId: SPORTS_GAME_STATE_MODEL_ID,
	modelSemver: SPORTS_GAME_STATE_MODEL_SEMVER,
	vertical: "sports_pregame_halftime",
	stateSchemaVersion: SPORTS_GAME_STATE_SCHEMA,
	defaultParams: DEFAULT_SPORTS_GAME_STATE_PARAMS,
	evaluate: evaluateSportsGameStateFairValue,
});
