// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for pure causal `FairValueModel` contract, closed-form math,
 * Priority 1 domain models (`crypto-distribution`, `weather-metar-distribution`,
 * `negrisk-structural-parity`), Priority 2 pregame/halftime sports model
 * (`sports-pregame-halftime-state`), static purity/naming checks, and every refusal path.
 * Links: work/items/story.5074, https://poly.cognidao.org/knowledge/fair-value-models
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	aggregateKlinesToHourlyRv,
	applyBreedenLitzenbergerSkewAdjustment,
	BROADIE_GLASSERMAN_KOU_BETA,
	blendLogOddsProbs,
	blendTotalVariance,
	broadieGlassermanKouBarrierDistance,
	buildCausalDiurnalVarianceProfile,
	CRYPTO_FORWARD_FUNDING_VRP_ENSEMBLE_PARAMS,
	CRYPTO_FORWARD_VRP_ENSEMBLE_PARAMS,
	computeAnnualizedForwardCarry,
	computeCarryAnchoredForward,
	computeDiurnalVarianceFraction,
	computeDiurnalVarianceMultiplier,
	computeRealizedVolFromHourlyRv,
	createCryptoRvSviEnsembleEvaluator,
	cryptoDistributionFairValueModel,
	DEFAULT_CRYPTO_BARRIER_ENSEMBLE_PARAMS,
	DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
	DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_WEIGHT,
	digitalAboveProb,
	digitalBucketProb,
	evaluateCryptoBarrierRvSviEnsemble,
	evaluateCryptoDistributionFairValue,
	evaluateCryptoRvSviTotalVarEnsemble,
	evaluateNegRiskParityFairValue,
	evaluateSportsGameStateFairValue,
	evaluateWeatherMetarDistributionFairValue,
	FAIR_VALUE_MODEL_REGISTRY,
	fitRawSviSlice,
	integrateDiurnalVarianceHours,
	logit,
	negriskParityFairValueModel,
	normCdf,
	normInv,
	normPdf,
	oneTouchDriftedGbmProb,
	oneTouchGbmProb,
	oneTouchReflectionProb,
	oneTouchStudentT3ScaleMixtureProb,
	poissonPmfTable,
	resolveCryptoCarryForwardAndDrift,
	sigmoid,
	skellamOutcomeProbs,
	solvePowerDevigExponent,
	solveShinDevig,
	sportsGameStateFairValueModel,
	studentT3Cdf,
	sviBlack76CallNormalized,
	sviBreedenLitzenbergerAboveProb,
	sviDurrlemanG,
	sviInterpolatedBlack76CallNormalized,
	sviInterpolatedBreedenLitzenbergerAboveProb,
	toExternalFairFact,
	validateCausalTimestamp,
	weatherMetarDistributionFairValueModel,
} from "@/features/fair-value";

const FAIR_VALUE_DIR = path.resolve(process.cwd(), "src/features/fair-value");
const AS_OF_MS = 1_765_000_000_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function stripComments(source: string): string {
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

describe("FairValueModel purity, naming, and registry", () => {
	it("contains zero I/O, node:*, clocks, randomness, @/ aliases, or banned naming tokens", () => {
		const files = readdirSync(FAIR_VALUE_DIR)
			.filter((name) => name.endsWith(".ts"))
			.sort();
		expect(files.length).toBeGreaterThanOrEqual(8);

		const bannedNameRe =
			/(?:^|[-_])(?:v1|v2|v3|v6)(?:[-_.]|$)|\b(?:intelligent|smart|super|advanced|better|final|new|next|pro|rn1|mm-[a-e])\b/i;

		for (const file of files) {
			expect(bannedNameRe.test(file), `banned filename: ${file}`).toBe(false);
			const raw = readFileSync(path.join(FAIR_VALUE_DIR, file), "utf8");
			const code = stripComments(raw);
			expect(code, file).not.toMatch(/\bDate\.now\s*\(/);
			expect(code, file).not.toMatch(/\bperformance\.now\s*\(/);
			expect(code, file).not.toMatch(/\bMath\.random\s*\(/);
			expect(code, file).not.toMatch(/\bfetch\s*\(/);
			expect(code, file).not.toMatch(/\bprocess\.env\b/);
			expect(code, file).not.toMatch(/\bconsole\./);
			expect(code, file).not.toMatch(/from\s+["']node:/);
			expect(code, file).not.toMatch(/from\s+["']@\//);
			expect(code, file).not.toMatch(/from\s+["']\.\.\//);
			expect(code, file).not.toMatch(
				/export\s+.*(?:v1|v2|v3|rn1|intelligent|smart|final|new|next|pro)\b/i,
			);
		}
	});

	it("freezes the four Priority 1 & 2 models with mechanism ids and semver", () => {
		expect(Object.isFrozen(FAIR_VALUE_MODEL_REGISTRY)).toBe(true);
		expect(Object.keys(FAIR_VALUE_MODEL_REGISTRY).sort()).toEqual([
			"crypto-distribution",
			"negrisk-structural-parity",
			"sports-pregame-halftime-state",
			"weather-metar-distribution",
		]);
		expect(cryptoDistributionFairValueModel.modelSemver).toBe("1.0.0");
		expect(weatherMetarDistributionFairValueModel.modelSemver).toBe("1.0.0");
		expect(negriskParityFairValueModel.modelSemver).toBe("1.0.0");
		expect(sportsGameStateFairValueModel.modelSemver).toBe("1.0.0");
	});
});

describe("Causal contract and toExternalFairFact bridge", () => {
	it("validates strict causal timestamps and clamps bridge payloads inside (0, 1)", () => {
		expect(
			validateCausalTimestamp(AS_OF_MS - 1_000, AS_OF_MS, 5_000, "spot").ok,
		).toBe(true);
		expect(
			validateCausalTimestamp(AS_OF_MS + 1, AS_OF_MS, 5_000, "spot"),
		).toMatchObject({ ok: false, reason: "future_observation_leak" });
		expect(
			validateCausalTimestamp(AS_OF_MS - 6_000, AS_OF_MS, 5_000, "spot"),
		).toMatchObject({ ok: false, reason: "stale_observation" });
		expect(
			validateCausalTimestamp(Number.NaN, AS_OF_MS, 5_000, "spot"),
		).toMatchObject({ ok: false, reason: "invalid_state" });

		const est = evaluateCryptoDistributionFairValue({
			contractKind: "one_touch_barrier",
			touchDir: "up",
			barrier: 100_000,
			spot: 100_500,
			spotObservedAtMs: AS_OF_MS - 1_000,
			sigmaShortAnn: 0.5,
			sigmaObservedAtMs: AS_OF_MS - 1_000,
			expiryAtMs: AS_OF_MS + 7 * DAY_MS,
			asOfMs: AS_OF_MS,
		});
		expect(est.ok).toBe(true);
		const bridged = toExternalFairFact(est);
		expect(bridged).toEqual({
			pStar: 0.9999,
			sigmaModel: null,
			observedAtMs: AS_OF_MS - 1_000,
			sourceId: "fair_value:crypto_barrier_lock",
		});
		expect(toExternalFairFact(est, { clampEps: 0 })).toBeNull();
		expect(toExternalFairFact(est, { clampEps: 0.5 })).toBeNull();

		const refused = evaluateCryptoDistributionFairValue({
			contractKind: "digital_above",
			strike: 100_000,
			spot: 95_000,
			spotObservedAtMs: AS_OF_MS + 100,
			sigmaShortAnn: 0.5,
			sigmaObservedAtMs: AS_OF_MS - 1_000,
			expiryAtMs: AS_OF_MS + DAY_MS,
			asOfMs: AS_OF_MS,
		});
		expect(toExternalFairFact(refused)).toBeNull();
	});
});

describe("Closed-form probability, NaN hygiene, SVI BL, Shin devig, and Skellam math", () => {
	it("propagates NaN instead of silently returning 0 and preserves Infinity limits", () => {
		expect(Number.isNaN(sigmoid(Number.NaN))).toBe(true);
		expect(Number.isNaN(normPdf(Number.NaN))).toBe(true);
		expect(Number.isNaN(normCdf(Number.NaN))).toBe(true);
		expect(Number.isNaN(studentT3Cdf(Number.NaN))).toBe(true);
		expect(Number.isNaN(normInv(Number.NaN))).toBe(true);
		expect(sigmoid(Number.POSITIVE_INFINITY)).toBe(1);
		expect(sigmoid(Number.NEGATIVE_INFINITY)).toBe(0);
		expect(normCdf(Number.POSITIVE_INFINITY)).toBe(1);
		expect(normCdf(Number.NEGATIVE_INFINITY)).toBe(0);
		expect(normPdf(Number.POSITIVE_INFINITY)).toBe(0);
		expect(studentT3Cdf(Number.NEGATIVE_INFINITY)).toBe(0);
		expect(normInv(0)).toBe(Number.NEGATIVE_INFINITY);
		expect(normInv(1)).toBe(Number.POSITIVE_INFINITY);
	});

	it("verifies normal, Student-t3, logit/sigmoid, digital, and barrier identities", () => {
		for (const p of [0.01, 0.05, 0.25, 0.5, 0.75, 0.95, 0.99]) {
			expect(normCdf(normInv(p))).toBeCloseTo(p, 6);
			expect(sigmoid(logit(p))).toBeCloseTo(p, 6);
		}
		expect(studentT3Cdf(0)).toBeCloseTo(0.5, 12);
		for (const z of [0.5, 1.5, 3]) {
			expect(studentT3Cdf(z) + studentT3Cdf(-z)).toBeCloseTo(1, 12);
			const h = 1e-5;
			const fdPdf = (studentT3Cdf(z + h) - studentT3Cdf(z - h)) / (2 * h);
			const exactPdf = 2 / (Math.PI * (1 + z * z) ** 2);
			expect(fdPdf).toBeCloseTo(exactPdf, 6);
		}
		expect(studentT3Cdf(-3)).toBeGreaterThan(normCdf(-3));

		const b1 = digitalBucketProb(100, 90, 100, 0.5, 0.1, false);
		const b2 = digitalBucketProb(100, 100, 115, 0.5, 0.1, false);
		const bAll = digitalBucketProb(100, 90, 115, 0.5, 0.1, false);
		expect(b1 + b2).toBeCloseTo(bAll, 10);

		const pAbove = digitalAboveProb(100, 105, 0.5, 0.1, "above", false);
		const pBelow = digitalAboveProb(100, 105, 0.5, 0.1, "below", false);
		expect(pAbove + pBelow).toBeCloseTo(1, 12);

		expect(oneTouchGbmProb(100, 100, 0.5, 0.1, "up")).toBe(1);
		expect(oneTouchGbmProb(100, 100, 0.5, 0.1, "down")).toBe(1);
		expect(oneTouchReflectionProb(100, 100, 0.5, 0.1, false)).toBe(1);
		// Exact GBM up-barrier is strictly below reflection on long variance due to -0.5*sigma^2 drift.
		const pGbmUp = oneTouchGbmProb(100, 120, 0.8, 0.5, "up");
		const pGbmDown = oneTouchGbmProb(100, 80, 0.8, 0.5, "down");
		expect(pGbmUp).toBeGreaterThan(
			digitalAboveProb(100, 120, 0.8, 0.5, "above"),
		);
		expect(pGbmDown).toBeGreaterThan(
			digitalAboveProb(100, 80, 0.8, 0.5, "below"),
		);
		expect(oneTouchReflectionProb(100, 110, 0.5, 0.1, false)).toBeGreaterThan(
			digitalAboveProb(100, 110, 0.5, 0.1, "above", false),
		);
	});

	it("matches SVI Breeden-Litzenberger to finite differences and rejects arbitrage slices", () => {
		const validSlice = { a: 0.04, b: 0.25, rho: -0.3, m: 0.02, sigma: 0.2 };
		const k = 0.05;
		const bl = sviBreedenLitzenbergerAboveProb(k, validSlice, 0);
		expect(bl.ok).toBe(true);
		if (!bl.ok) return;

		const h = 1e-5;
		const cPlus = sviBlack76CallNormalized(k + h, validSlice) as number;
		const cMinus = sviBlack76CallNormalized(k - h, validSlice) as number;
		const dCdk = (cPlus - cMinus) / (2 * h);
		const fdProb = -Math.exp(-k) * dCdk;
		expect(bl.prob).toBeCloseTo(fdProb, 5);
		expect(sviDurrlemanG(k, validSlice)).toBeGreaterThan(0);

		expect(
			sviBreedenLitzenbergerAboveProb(0, { ...validSlice, a: -1 }),
		).toEqual({ ok: false, detail: "svi_vertex_non_positive_variance" });
		expect(
			sviBreedenLitzenbergerAboveProb(0, { ...validSlice, b: 1.8, rho: 0.5 }),
		).toEqual({ ok: false, detail: "svi_lee_wing_bound_exceeded" });
		const butterflyBad = { a: 0.005, b: 1.0, rho: -0.9, m: 0.0, sigma: 0.02 };
		expect(
			sviBreedenLitzenbergerAboveProb(0.01, butterflyBad, 0),
		).toMatchObject({ ok: false });

		// Linear total-variance interpolation across bracketing SVI slices.
		const lowerSlice = { a: 0.02, b: 0.2, rho: -0.25, m: 0.01, sigma: 0.2 };
		const upperSlice = { a: 0.06, b: 0.3, rho: -0.2, m: 0.02, sigma: 0.22 };
		const alpha = 0.35;
		const interpBl = sviInterpolatedBreedenLitzenbergerAboveProb(
			k,
			lowerSlice,
			upperSlice,
			alpha,
			0,
		);
		expect(interpBl.ok).toBe(true);
		if (interpBl.ok) {
			const cIPlus = sviInterpolatedBlack76CallNormalized(
				k + h,
				lowerSlice,
				upperSlice,
				alpha,
			) as number;
			const cIMinus = sviInterpolatedBlack76CallNormalized(
				k - h,
				lowerSlice,
				upperSlice,
				alpha,
			) as number;
			const fdInterp = -Math.exp(-k) * ((cIPlus - cIMinus) / (2 * h));
			expect(interpBl.prob).toBeCloseTo(fdInterp, 5);
		}
		// Endpoint identities at alpha=0 and alpha=1.
		const blLow = sviBreedenLitzenbergerAboveProb(k, lowerSlice, 0);
		const blAlpha0 = sviInterpolatedBreedenLitzenbergerAboveProb(
			k,
			lowerSlice,
			upperSlice,
			0,
			0,
		);
		const blHigh = sviBreedenLitzenbergerAboveProb(k, upperSlice, 0);
		const blAlpha1 = sviInterpolatedBreedenLitzenbergerAboveProb(
			k,
			lowerSlice,
			upperSlice,
			1,
			0,
		);
		expect(blLow.ok && blAlpha0.ok && blHigh.ok && blAlpha1.ok).toBe(true);
		if (blLow.ok && blAlpha0.ok && blHigh.ok && blAlpha1.ok) {
			expect(blAlpha0.prob).toBeCloseTo(blLow.prob, 12);
			expect(blAlpha1.prob).toBeCloseTo(blHigh.prob, 12);
		}
		// Calendar arbitrage rejection when upper total variance falls below lower.
		expect(
			sviInterpolatedBreedenLitzenbergerAboveProb(
				k,
				upperSlice,
				lowerSlice,
				0.5,
				0,
			),
		).toEqual({ ok: false, detail: "svi_calendar_arbitrage_violation" });
		expect(
			sviInterpolatedBreedenLitzenbergerAboveProb(
				k,
				lowerSlice,
				upperSlice,
				1.2,
				0,
			),
		).toEqual({ ok: false, detail: "svi_invalid_alpha" });
	});

	it("builds strictly causal diurnal realized-variance profiles with O(1) week integration", () => {
		const startUtc = Date.UTC(2026, 11, 7, 0, 0, 0); // Monday 00:00Z
		const asOfMs = startUtc + 14 * DAY_MS;
		const samples = [];
		for (let h = 0; h < 14 * 24; h += 1) {
			const hourStartMs = startUtc + h * HOUR_MS;
			const utcHour = h % 24;
			const dayIdx = Math.floor(h / 24);
			const isWeekend = dayIdx % 7 === 5 || dayIdx % 7 === 6;
			const baseVar = isWeekend ? 0.5 : 1.0;
			const variance = utcHour >= 13 && utcHour <= 17 ? baseVar * 3.0 : baseVar;
			samples.push({ hourStartMs, variance });
		}
		// Inject huge future spike & incomplete current hour (must be ignored).
		samples.push({ hourStartMs: asOfMs - 30 * 60_000, variance: 999_999 });
		samples.push({ hourStartMs: asOfMs + HOUR_MS, variance: 999_999 });

		const profile = buildCausalDiurnalVarianceProfile(samples, asOfMs);
		const profileClean = buildCausalDiurnalVarianceProfile(
			samples.slice(0, 14 * 24),
			asOfMs,
		);
		expect(profile.weekdayWeights).toEqual(profileClean.weekdayWeights);
		expect(profile.weekendToWeekdayRatio).toBeLessThan(0.8);
		expect(profile.weekdayWeights[15] as number).toBeGreaterThan(
			profile.weekdayWeights[3] as number,
		);

		// Weekly normalization equals 168 variance-hours and additivity holds across week boundary.
		const a = asOfMs;
		const b = asOfMs + 19 * HOUR_MS;
		const c = asOfMs + 17 * DAY_MS + 7 * HOUR_MS;
		expect(
			integrateDiurnalVarianceHours(a, a + 7 * DAY_MS, profile),
		).toBeCloseTo(168, 9);
		expect(
			integrateDiurnalVarianceHours(a, b, profile) +
				integrateDiurnalVarianceHours(b, c, profile),
		).toBeCloseTo(integrateDiurnalVarianceHours(a, c, profile), 9);

		const peakStart = Date.UTC(2026, 11, 21, 13, 0, 0); // Monday US open
		const multPeak = computeDiurnalVarianceMultiplier(
			peakStart,
			peakStart + 4 * HOUR_MS,
			profile,
		);
		const multOffPeak = computeDiurnalVarianceMultiplier(
			Date.UTC(2026, 11, 20, 1, 0, 0), // Sunday overnight
			Date.UTC(2026, 11, 20, 5, 0, 0),
			profile,
		);
		expect(multPeak).toBeGreaterThan(multOffPeak);

		const frac = computeDiurnalVarianceFraction(
			peakStart,
			peakStart + 1 * HOUR_MS,
			peakStart + 4 * HOUR_MS,
			peakStart + 12 * HOUR_MS,
			profile,
		);
		expect(frac).toBeGreaterThan(0);
		expect(frac).toBeLessThan(1);
	});

	it("solves unique power-law, Shin devig, Poisson PMF, and Skellam outcome probabilities", () => {
		for (const book of [
			[0.55, 0.35, 0.2],
			[0.4, 0.3, 0.2],
		]) {
			const k = solvePowerDevigExponent(book);
			expect(k).not.toBeNull();
			const sum = book.reduce((acc, p) => acc + p ** (k as number), 0);
			expect(sum).toBeCloseTo(1, 10);

			const shin = solveShinDevig(book);
			expect(shin).not.toBeNull();
			const shinSum = (shin as readonly number[]).reduce((a, b) => a + b, 0);
			expect(shinSum).toBeCloseTo(1, 12);
		}
		expect(solvePowerDevigExponent([0.5])).toBeNull();
		expect(solveShinDevig([0.5])).toBeNull();
		expect(solveShinDevig([0, 0.6, 0.5])).toBeNull();

		const pmf = poissonPmfTable(2.4);
		expect(pmf).not.toBeNull();
		expect((pmf as readonly number[]).reduce((a, b) => a + b, 0)).toBeCloseTo(
			1,
			12,
		);
		expect(poissonPmfTable(-1)).toBeNull();

		const sym = skellamOutcomeProbs(1.3, 1.3, 0);
		expect(sym).not.toBeNull();
		if (sym) {
			expect(sym.pHomeWin).toBeCloseTo(sym.pAwayWin, 12);
			expect(sym.pHomeWin + sym.pDraw + sym.pAwayWin).toBeCloseTo(1, 12);
		}
		const lead = skellamOutcomeProbs(0.5, 0.5, 2);
		expect(lead).not.toBeNull();
		if (lead) {
			expect(lead.pHomeWin).toBeGreaterThan(0.85);
			expect(lead.pHomeWin + lead.pDraw + lead.pAwayWin).toBeCloseTo(1, 12);
		}
		expect(skellamOutcomeProbs(1, 1, 0.5)).toBeNull();
	});

	it("blends log-odds with NaN/symmetry/temperature invariants and convex total variance", () => {
		expect(Number.isNaN(blendLogOddsProbs(Number.NaN, 0.5, 0.5))).toBe(true);
		expect(Number.isNaN(blendLogOddsProbs(0.5, Number.NaN, 0.5))).toBe(true);
		expect(Number.isNaN(blendLogOddsProbs(0.5, 0.5, Number.NaN))).toBe(true);
		expect(Number.isNaN(blendLogOddsProbs(0.5, 0.5, 0.5, Number.NaN))).toBe(
			true,
		);
		expect(Number.isNaN(blendLogOddsProbs(0.5, 0.5, 0.5, 1, Number.NaN))).toBe(
			true,
		);

		expect(blendLogOddsProbs(0.25, 0.75, 1)).toBeCloseTo(0.25, 6);
		expect(blendLogOddsProbs(0.25, 0.75, 0)).toBeCloseTo(0.75, 6);
		const p = blendLogOddsProbs(0.3, 0.8, 0.4, 1);
		const pComp = blendLogOddsProbs(0.7, 0.2, 0.4, 1);
		expect(p + pComp).toBeCloseTo(1, 10);

		const sharp = blendLogOddsProbs(0.7, 0.8, 0.5, 1.3);
		const mid = blendLogOddsProbs(0.7, 0.8, 0.5, 1.0);
		const flat = blendLogOddsProbs(0.7, 0.8, 0.5, 0.7);
		expect(sharp).toBeGreaterThan(mid);
		expect(mid).toBeGreaterThan(flat);

		expect(blendTotalVariance(0.04, 0.09, 0.3)).toBeCloseTo(0.075, 12);
		expect(blendTotalVariance(0.04, 0.09, 0)).toBeCloseTo(0.09, 12);
		expect(blendTotalVariance(0.04, 0.09, 1)).toBeCloseTo(0.04, 12);
		expect(blendTotalVariance(0, 0.09, 0.5)).toBeNull();
		expect(blendTotalVariance(0.04, -0.01, 0.5)).toBeNull();
		expect(blendTotalVariance(0.04, 0.09, -0.1)).toBeNull();
		expect(blendTotalVariance(0.04, 0.09, 1.1)).toBeNull();
		expect(blendTotalVariance(Number.NaN, 0.09, 0.5)).toBeNull();
	});

	it("computes BGK distance, overflow-free drifted GBM, and unit-variance Student-t3 scale-mixture barrier probabilities", () => {
		// BGK barrier distance: NaN propagation, zero-step identity, strictly increases with step.
		expect(BROADIE_GLASSERMAN_KOU_BETA).toBeCloseTo(0.5825972, 6);
		expect(
			Number.isNaN(
				broadieGlassermanKouBarrierDistance(Number.NaN, 110, 0.6, 1e-4),
			),
		).toBe(true);
		expect(broadieGlassermanKouBarrierDistance(100, 110, 0.6, 0)).toBeCloseTo(
			Math.log(1.1),
			12,
		);
		const step1m = 1 / (365 * 1440);
		const step5m = 5 / (365 * 1440);
		expect(
			broadieGlassermanKouBarrierDistance(100, 110, 0.6, step5m),
		).toBeGreaterThan(
			broadieGlassermanKouBarrierDistance(100, 110, 0.6, step1m),
		);
		expect(
			broadieGlassermanKouBarrierDistance(100, 110, 0.6, step1m),
		).toBeGreaterThan(broadieGlassermanKouBarrierDistance(100, 110, 0.6, 0));

		// Drifted GBM matches oneTouchGbmProb to 12dp at drift=0, step=0.
		for (const dir of ["up", "down"] as const) {
			const barrier = dir === "up" ? 112 : 88;
			expect(
				oneTouchDriftedGbmProb(100, barrier, 0.7, 7 / 365, dir, 0, 0),
			).toBeCloseTo(oneTouchGbmProb(100, barrier, 0.7, 7 / 365, dir), 12);
		}
		// NaN propagation.
		expect(
			Number.isNaN(
				oneTouchDriftedGbmProb(100, 110, 0.6, 0.02, "up", Number.NaN, 0),
			),
		).toBe(true);
		expect(
			Number.isNaN(
				oneTouchStudentT3ScaleMixtureProb(
					100,
					110,
					0.6,
					0.02,
					"up",
					0,
					Number.NaN,
				),
			),
		).toBe(true);

		// Positive drift raises UP touch prob and lowers DOWN touch prob.
		expect(
			oneTouchDriftedGbmProb(100, 110, 0.6, 0.05, "up", 0.5, 0),
		).toBeGreaterThan(oneTouchDriftedGbmProb(100, 110, 0.6, 0.05, "up", 0, 0));
		expect(
			oneTouchDriftedGbmProb(100, 90, 0.6, 0.05, "down", 0.5, 0),
		).toBeLessThan(oneTouchDriftedGbmProb(100, 90, 0.6, 0.05, "down", 0, 0));

		// BGK monitoring step strictly reduces touch probability.
		expect(
			oneTouchDriftedGbmProb(100, 102, 0.8, 1 / 365, "up", 0, step5m),
		).toBeLessThan(
			oneTouchDriftedGbmProb(100, 102, 0.8, 1 / 365, "up", 0, step1m),
		);
		expect(
			oneTouchDriftedGbmProb(100, 102, 0.8, 1 / 365, "up", 0, step1m),
		).toBeLessThan(oneTouchDriftedGbmProb(100, 102, 0.8, 1 / 365, "up", 0, 0));

		// Doob martingale upper bound P_up(drift=0) <= S/B at extreme vol.
		const doobUp = oneTouchDriftedGbmProb(100, 150, 5.0, 2.0, "up", 0, 0);
		expect(doobUp).toBeLessThanOrEqual(100 / 150 + 1e-12);
		const doobSvT3 = oneTouchStudentT3ScaleMixtureProb(
			100,
			150,
			5.0,
			2.0,
			"up",
			0,
			0,
		);
		expect(doobSvT3).toBeLessThanOrEqual(100 / 150 + 1e-12);

		// Extreme drift & distance stay strictly finite in [0, 1] (zero exp overflow).
		const extremeHigh = oneTouchDriftedGbmProb(
			100,
			500,
			0.4,
			0.5,
			"up",
			15.0,
			0,
		);
		const extremeLow = oneTouchDriftedGbmProb(
			100,
			500,
			0.2,
			0.01,
			"up",
			-10.0,
			step5m,
		);
		expect(Number.isFinite(extremeHigh)).toBe(true);
		expect(extremeHigh).toBeGreaterThanOrEqual(0);
		expect(extremeHigh).toBeLessThanOrEqual(1);
		expect(Number.isFinite(extremeLow)).toBe(true);
		expect(extremeLow).toBeGreaterThanOrEqual(0);
		expect(extremeLow).toBeLessThanOrEqual(1);

		// Maxwell-Boltzmann quadrature reproduces unit-variance Student-t3 CDF across [-4, 4].
		const mbN = 32;
		const mbUMax = 6.5;
		const mbNorm = Math.sqrt(2 / Math.PI);
		const nodes: Array<{ u: number; w: number }> = [];
		let wSum = 0;
		for (let i = 0; i < mbN; i += 1) {
			const t = (i + 0.5) / mbN;
			const u = mbUMax * t * t;
			const w =
				(mbNorm * u * u * Math.exp(-0.5 * u * u) * 2 * mbUMax * t) / mbN;
			nodes.push({ u, w });
			wSum += w;
		}
		for (const z of [-4, -2.5, -1, 0, 1, 2.5, 4]) {
			const approx = nodes.reduce(
				(acc, nd) => acc + (nd.w / wSum) * normCdf(z * nd.u),
				0,
			);
			expect(Math.abs(approx - studentT3Cdf(z))).toBeLessThan(1e-3);
		}

		// Scale-mixture Student-t3 stays strictly below naive reflection upper bound at high vol.
		const naiveRefl = oneTouchReflectionProb(100, 120, 2.0, 0.5, true);
		expect(
			oneTouchStudentT3ScaleMixtureProb(100, 120, 2.0, 0.5, "up", 0, 0),
		).toBeLessThan(naiveRefl);

		// Monotonicity in spot, barrier, sigma, T, drift, and step.
		const baseP = oneTouchStudentT3ScaleMixtureProb(
			100,
			110,
			0.6,
			0.02,
			"up",
			0,
			step1m,
		);
		expect(
			oneTouchStudentT3ScaleMixtureProb(102, 110, 0.6, 0.02, "up", 0, step1m),
		).toBeGreaterThan(baseP);
		expect(
			oneTouchStudentT3ScaleMixtureProb(100, 112, 0.6, 0.02, "up", 0, step1m),
		).toBeLessThan(baseP);
		expect(
			oneTouchStudentT3ScaleMixtureProb(100, 110, 0.75, 0.02, "up", 0, step1m),
		).toBeGreaterThan(baseP);
		expect(
			oneTouchStudentT3ScaleMixtureProb(100, 110, 0.6, 0.04, "up", 0, step1m),
		).toBeGreaterThan(baseP);
		expect(
			oneTouchStudentT3ScaleMixtureProb(100, 110, 0.6, 0.02, "up", 0.5, step1m),
		).toBeGreaterThan(baseP);
		expect(
			oneTouchStudentT3ScaleMixtureProb(100, 110, 0.6, 0.02, "up", 0, step5m),
		).toBeLessThan(baseP);
	});
});

describe("Priority 1 domain models", () => {
	it("evaluates crypto digitals, buckets, barriers, SVI horizon check, and all refusals", () => {
		const base = {
			spot: 95_000,
			spotObservedAtMs: AS_OF_MS - 1_000,
			sigmaShortAnn: 0.55,
			sigmaLongAnn: 0.65,
			sigmaObservedAtMs: AS_OF_MS - 5_000,
			expiryAtMs: AS_OF_MS + 7 * DAY_MS,
			asOfMs: AS_OF_MS,
		};

		const digital = evaluateCryptoDistributionFairValue({
			...base,
			contractKind: "digital_above",
			direction: "above",
			strike: 96_000,
		});
		expect(digital.ok).toBe(true);
		if (digital.ok) {
			expect(digital.pStar).toBeGreaterThan(0);
			expect(digital.pStar).toBeLessThan(1);
			const ext = toExternalFairFact(digital, { includeSigmaModel: true });
			expect(ext?.sigmaModel).toBe(digital.sigmaLogit);
		}

		const validSvi = {
			a: 0.04,
			b: 0.25,
			rho: -0.25,
			m: 0.01,
			sigma: 0.2,
			forward: 95_200,
			tYears: 7 / 365,
			observedAtMs: AS_OF_MS - 1_000,
		};
		const sviDigital = evaluateCryptoDistributionFairValue({
			...base,
			contractKind: "digital_above",
			strike: 97_000,
			diurnalVarianceMultiplier: 1.0,
			sviSlice: validSvi,
		});
		expect(sviDigital.ok).toBe(true);
		if (sviDigital.ok) {
			expect(sviDigital.regime).toBe("svi_breeden_litzenberger");
			expect(sviDigital.diagnostics.sviTimeRatio).toBeCloseTo(1, 3);
		}

		// SVI expiry mismatch refused.
		expect(
			evaluateCryptoDistributionFairValue({
				...base,
				contractKind: "digital_above",
				strike: 97_000,
				sviSlice: { ...validSvi, tYears: 30 / 365 },
			}),
		).toMatchObject({
			ok: false,
			reason: "invalid_state",
			detail: "svi_expiry_mismatch",
		});

		// SVI digital_bucket and one_touch_barrier.
		const sviBucket = evaluateCryptoDistributionFairValue({
			...base,
			contractKind: "digital_bucket",
			lowStrike: 90_000,
			highStrike: 100_000,
			sviSlice: validSvi,
		});
		expect(sviBucket.ok).toBe(true);
		if (sviBucket.ok) expect(sviBucket.pStar).toBeGreaterThan(0);

		const sviBarrier = evaluateCryptoDistributionFairValue({
			...base,
			contractKind: "one_touch_barrier",
			touchDir: "up",
			barrier: 105_000,
			sviSlice: validSvi,
		});
		expect(sviBarrier.ok).toBe(true);
		if (sviBarrier.ok) {
			expect(sviBarrier.regime).toBe("svi_zero_drift_reflection");
		}

		// Post-diurnal-scaling Lee bound violation refused.
		expect(
			evaluateCryptoDistributionFairValue({
				...base,
				contractKind: "digital_above",
				strike: 97_000,
				diurnalVarianceMultiplier: 2,
				sviSlice: { ...validSvi, b: 1.1, rho: 0.2 },
			}),
		).toMatchObject({ ok: false, reason: "arbitrage_surface_violation" });

		// Post-touch lock still enforces timestamp causality first.
		expect(
			evaluateCryptoDistributionFairValue({
				...base,
				contractKind: "one_touch_barrier",
				touchDir: "up",
				barrier: 94_000,
				spotObservedAtMs: AS_OF_MS + 500,
			}),
		).toMatchObject({ ok: false, reason: "future_observation_leak" });

		expect(
			evaluateCryptoDistributionFairValue({
				...base,
				contractKind: "digital_bucket",
				lowStrike: 98_000,
				highStrike: 92_000,
			}),
		).toMatchObject({ ok: false, reason: "invalid_state" });
		expect(
			evaluateCryptoDistributionFairValue(
				{ ...base, contractKind: "digital_above", strike: 95_000 },
				{
					...cryptoDistributionFairValueModel.defaultParams,
					maxSviTimeRatio: 0.5,
				},
			),
		).toMatchObject({ ok: false, reason: "invalid_params" });

		// Single-slice time scaling adjusts total variance when svi.tYears != rawTYears.
		const scaledSingle = evaluateCryptoDistributionFairValue({
			...base,
			contractKind: "digital_above",
			strike: 97_000,
			diurnalVarianceMultiplier: 1.0,
			sviSlice: { ...validSvi, tYears: 10 / 365 },
		});
		expect(scaledSingle.ok).toBe(true);
		if (scaledSingle.ok) {
			expect(scaledSingle.diagnostics.timeScale).toBeCloseTo(0.7, 5);
			expect(scaledSingle.diagnostics.totalVarianceScale).toBeCloseTo(0.7, 5);
			expect(scaledSingle.diagnostics.issuedAtMs).toBe(AS_OF_MS);
			expect(scaledSingle.diagnostics.spotObservedAtMs).toBe(
				base.spotObservedAtMs,
			);
			expect(scaledSingle.diagnostics.sviObservedAtMs).toBe(
				validSvi.observedAtMs,
			);
		}

		// Bracketing SVI slices across digital_above, digital_bucket, and one_touch_barrier.
		const bracketSlices = {
			lower: {
				a: 0.02,
				b: 0.2,
				rho: -0.25,
				m: 0.01,
				sigma: 0.2,
				forward: 95_100,
				tYears: 5 / 365,
				observedAtMs: AS_OF_MS - 2_000,
			},
			upper: {
				a: 0.06,
				b: 0.3,
				rho: -0.2,
				m: 0.015,
				sigma: 0.22,
				forward: 95_400,
				tYears: 10 / 365,
				observedAtMs: AS_OF_MS - 1_500,
			},
			varianceFraction: 0.4,
			targetForward: 95_250,
		};
		const bDigital = evaluateCryptoDistributionFairValue({
			...base,
			contractKind: "digital_above",
			strike: 97_000,
			sviBracketingSlices: bracketSlices,
		});
		expect(bDigital.ok).toBe(true);
		if (bDigital.ok) {
			expect(bDigital.regime).toBe("svi_interpolated_breeden_litzenberger");
			expect(bDigital.diagnostics.issuedAtMs).toBe(AS_OF_MS);
			expect(bDigital.diagnostics.sviLowerObservedAtMs).toBe(
				bracketSlices.lower.observedAtMs,
			);
			expect(bDigital.diagnostics.sviUpperObservedAtMs).toBe(
				bracketSlices.upper.observedAtMs,
			);
			expect(bDigital.diagnostics.varianceFraction).toBeCloseTo(0.4, 6);
		}
		const bBucket = evaluateCryptoDistributionFairValue({
			...base,
			contractKind: "digital_bucket",
			lowStrike: 90_000,
			highStrike: 100_000,
			sviBracketingSlices: bracketSlices,
		});
		expect(bBucket.ok).toBe(true);
		const bBarrier = evaluateCryptoDistributionFairValue({
			...base,
			contractKind: "one_touch_barrier",
			touchDir: "up",
			barrier: 105_000,
			sviBracketingSlices: bracketSlices,
		});
		expect(bBarrier.ok).toBe(true);
		if (bBarrier.ok) {
			expect(bBarrier.regime).toBe("svi_interpolated_zero_drift_reflection");
		}
		expect(
			evaluateCryptoDistributionFairValue({
				...base,
				contractKind: "digital_above",
				strike: 97_000,
				sviBracketingSlices: {
					...bracketSlices,
					lower: { ...bracketSlices.lower, tYears: 8 / 365 },
				},
			}),
		).toMatchObject({
			ok: false,
			reason: "invalid_state",
			detail: "svi_bracket_order_invalid",
		});
		expect(
			evaluateCryptoDistributionFairValue({
				...base,
				contractKind: "one_touch_barrier",
				touchDir: "up",
				barrier: 94_000,
				sviBracketingSlices: {
					...bracketSlices,
					upper: { ...bracketSlices.upper, observedAtMs: AS_OF_MS + 100 },
				},
			}),
		).toMatchObject({ ok: false, reason: "future_observation_leak" });

		// Drifted SV-t3 BGK barrier mode on RV, single SVI, and bracketing SVI paths.
		const step1m = 1 / (365 * 1440);
		const rvDrifted = evaluateCryptoDistributionFairValue({
			...base,
			contractKind: "one_touch_barrier",
			touchDir: "up",
			barrier: 105_000,
			driftAnn: 0.1,
			monitoringStepYears: step1m,
			barrierPricingMode: "drifted_sv_t3_bgk",
		});
		expect(rvDrifted.ok).toBe(true);
		if (rvDrifted.ok) {
			expect(rvDrifted.regime).toBe("gbm_sv_t3_bgk_blend");
			expect(rvDrifted.diagnostics.driftAnn).toBe(0.1);
			expect(rvDrifted.diagnostics.monitoringStepYears).toBe(step1m);
		}
		const realisticSvi = {
			a: 0.002,
			b: 0.04,
			rho: -0.35,
			m: 0.0,
			sigma: 0.1,
			forward: 95_000,
			tYears: 7 / 365,
			observedAtMs: AS_OF_MS - 1_000,
		};
		const sviNaiveNearUp = evaluateCryptoDistributionFairValue({
			...base,
			contractKind: "one_touch_barrier",
			touchDir: "up",
			barrier: 98_000,
			sviSlice: realisticSvi,
		});
		const sviDriftedNearUp = evaluateCryptoDistributionFairValue({
			...base,
			contractKind: "one_touch_barrier",
			touchDir: "up",
			barrier: 98_000,
			driftAnn: 0,
			monitoringStepYears: step1m,
			barrierPricingMode: "drifted_sv_t3_bgk",
			sviSlice: realisticSvi,
		});
		expect(sviNaiveNearUp.ok && sviDriftedNearUp.ok).toBe(true);
		if (sviNaiveNearUp.ok && sviDriftedNearUp.ok) {
			expect(sviDriftedNearUp.regime).toBe("svi_barrier_drifted_sv_t3_bgk");
			expect(sviDriftedNearUp.diagnostics.naiveReflectionProb).toBeCloseTo(
				sviNaiveNearUp.pStar,
				5,
			);
			expect(sviDriftedNearUp.pStar).toBeLessThan(sviNaiveNearUp.pStar);
			expect(sviDriftedNearUp.pStar).toBeLessThan(
				oneTouchReflectionProb(
					base.spot,
					98_000,
					sviDriftedNearUp.diagnostics.sigmaIv as number,
					7 / 365,
					false,
				),
			);
		}
		const bSviDrifted = evaluateCryptoDistributionFairValue(
			{
				...base,
				contractKind: "one_touch_barrier",
				touchDir: "down",
				barrier: 85_000,
				driftAnn: 0,
				monitoringStepYears: step1m,
				barrierPricingMode: "drifted_sv_t3_bgk",
				sviBracketingSlices: bracketSlices,
			},
			{
				...cryptoDistributionFairValueModel.defaultParams,
				barrierVolScale: 0.85,
			},
		);
		expect(bSviDrifted.ok).toBe(true);
		if (bSviDrifted.ok) {
			expect(bSviDrifted.regime).toBe("svi_interp_barrier_drifted_sv_t3_bgk");
			expect(bSviDrifted.diagnostics.barrierVolScale).toBe(0.85);
			expect(bSviDrifted.pStar).toBeLessThan(
				oneTouchReflectionProb(
					base.spot,
					85_000,
					bSviDrifted.diagnostics.sigmaIv as number,
					7 / 365,
					false,
				),
			);
		}
		expect(
			evaluateCryptoDistributionFairValue({
				...base,
				contractKind: "one_touch_barrier",
				touchDir: "up",
				barrier: 105_000,
				driftAnn: Number.NaN,
				barrierPricingMode: "drifted_sv_t3_bgk",
			}),
		).toMatchObject({
			ok: false,
			reason: "invalid_state",
			detail: "invalid_drift",
		});
		expect(
			evaluateCryptoDistributionFairValue({
				...base,
				contractKind: "one_touch_barrier",
				touchDir: "up",
				barrier: 105_000,
				monitoringStepYears: -1e-4,
				barrierPricingMode: "drifted_sv_t3_bgk",
			}),
		).toMatchObject({
			ok: false,
			reason: "invalid_state",
			detail: "invalid_monitoring_step",
		});
		expect(
			evaluateCryptoDistributionFairValue(
				{
					...base,
					contractKind: "one_touch_barrier",
					touchDir: "up",
					barrier: 105_000,
					barrierPricingMode: "drifted_sv_t3_bgk",
				},
				{
					...cryptoDistributionFairValueModel.defaultParams,
					barrierVolScale: 0,
				},
			),
		).toMatchObject({
			ok: false,
			reason: "invalid_params",
		});
	});

	it("handles weather F half-up rounding, negative C, glitch confirmation, dedup, and stale post-peak forecast decay", () => {
		// 22.5°C -> 72.5°F half-up = 73°F; -17.5°C -> 0.5°F half-up = 1°F; -0.5°C -> 0°C.
		const fHigh = evaluateWeatherMetarDistributionFairValue({
			unit: "F",
			bracketMinInclusive: 73,
			bracketMaxInclusive: 73,
			stationUtcOffsetMin: 0,
			metarObs: [{ obsAtMs: AS_OF_MS - 600_000, tempC: 22.5, isSpeci: false }],
			metarReceiptAtMs: AS_OF_MS - 60_000,
			asOfMs: AS_OF_MS,
		});
		expect(fHigh.ok).toBe(true);
		if (fHigh.ok) expect(fHigh.diagnostics.observedHighWhole).toBe(73);

		const fNeg = evaluateWeatherMetarDistributionFairValue({
			unit: "F",
			bracketMinInclusive: 1,
			bracketMaxInclusive: 1,
			stationUtcOffsetMin: 0,
			metarObs: [{ obsAtMs: AS_OF_MS - 600_000, tempC: -17.5, isSpeci: false }],
			metarReceiptAtMs: AS_OF_MS - 60_000,
			asOfMs: AS_OF_MS,
		});
		expect(fNeg.ok).toBe(true);
		if (fNeg.ok) expect(fNeg.diagnostics.observedHighWhole).toBe(1);

		const cNeg = evaluateWeatherMetarDistributionFairValue({
			unit: "C",
			bracketMinInclusive: 0,
			bracketMaxInclusive: 0,
			stationUtcOffsetMin: 0,
			metarObs: [{ obsAtMs: AS_OF_MS - 600_000, tempC: -0.5, isSpeci: false }],
			metarReceiptAtMs: AS_OF_MS - 60_000,
			asOfMs: AS_OF_MS,
		});
		expect(cNeg.ok).toBe(true);
		if (cNeg.ok) expect(cNeg.diagnostics.observedHighWhole).toBe(0);

		// 2-report jump confirms real warming; same-timestamp dedup picks conservative lower temp.
		const confirmed = evaluateWeatherMetarDistributionFairValue({
			unit: "C",
			bracketMinInclusive: 27,
			bracketMaxInclusive: 27,
			stationUtcOffsetMin: 0,
			metarObs: [
				{ obsAtMs: AS_OF_MS - 3 * HOUR_MS, tempC: 20, isSpeci: false },
				{ obsAtMs: AS_OF_MS - 2 * HOUR_MS, tempC: 27, isSpeci: false },
				{ obsAtMs: AS_OF_MS - 2 * HOUR_MS, tempC: 26, isSpeci: false },
				{ obsAtMs: AS_OF_MS - HOUR_MS, tempC: 26.2, isSpeci: false },
			],
			metarReceiptAtMs: AS_OF_MS - 60_000,
			asOfMs: AS_OF_MS,
		});
		expect(confirmed.ok).toBe(true);
		if (confirmed.ok) expect(confirmed.diagnostics.observedHighWhole).toBe(26);

		// Post-peak cooling with stale morning forecastHigh = 28°C (observed peak 21°C, now 18.5°C at 18:00 local).
		const lateAsOf = Date.UTC(2026, 11, 10, 18, 0, 0);
		const staleFcObs = [
			{ obsAtMs: lateAsOf - 4 * HOUR_MS, tempC: 21, isSpeci: false },
			{ obsAtMs: lateAsOf - 2 * HOUR_MS, tempC: 19.5, isSpeci: false },
			{ obsAtMs: lateAsOf - 600_000, tempC: 18.5, isSpeci: false },
		];
		const brackets: Array<[number | null, number | null]> = [
			[null, 20],
			[21, 21],
			[22, 22],
			[23, null],
		];
		const probs = brackets.map(([lo, hi]) => {
			const res = evaluateWeatherMetarDistributionFairValue({
				unit: "C",
				bracketMinInclusive: lo,
				bracketMaxInclusive: hi,
				stationUtcOffsetMin: 0,
				metarObs: staleFcObs,
				metarReceiptAtMs: lateAsOf - 60_000,
				forecast: {
					forecastHigh: 28,
					forecastSigma: 1.5,
					issuedAtMs: lateAsOf - 5 * HOUR_MS,
				},
				asOfMs: lateAsOf,
			});
			expect(res.ok).toBe(true);
			if (res.ok && lo === 21) {
				expect(res.regime).toBe("post_peak_cooling_lock");
				expect(res.diagnostics.muRem as number).toBeLessThan(22);
				expect(res.diagnostics.issuedAtMs).toBe(lateAsOf);
				expect(res.diagnostics.forecastIssuedAtMs).toBe(lateAsOf - 5 * HOUR_MS);
				expect(res.diagnostics.metarReceiptAtMs).toBe(lateAsOf - 60_000);
				expect(res.diagnostics.latestRoutineObsAtMs).toBe(lateAsOf - 600_000);
			}
			return res.ok ? res.pStar : -1;
		});
		expect(probs.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
		expect(probs[0]).toBe(0);
		// Observed peak bracket retains high mass instead of collapsing to 0 under stale 28°C forecast.
		expect(probs[1] ?? 0).toBeGreaterThan(0.8);
		expect(probs[1] ?? 1).toBeLessThan(1);
	});

	it("evaluates NegRisk Stoikov skew, proportional mode, raw sumBucketMids > 1, and empty whitespace legId", () => {
		const legs = [
			{
				legId: "a",
				bestBid: 0.5,
				bestAsk: 0.6,
				bidSize: 90,
				askSize: 30,
				observedAtMs: AS_OF_MS - 1_000,
			},
			{
				legId: "b",
				bestBid: 0.3,
				bestAsk: 0.34,
				bidSize: 50,
				askSize: 50,
				observedAtMs: AS_OF_MS - 2_000,
			},
			{
				legId: "c",
				bestBid: 0.18,
				bestAsk: 0.22,
				bidSize: 50,
				askSize: 50,
				observedAtMs: AS_OF_MS - 1_500,
			},
		];
		const pow = evaluateNegRiskParityFairValue({
			structure: "complete_partition_simplex",
			completePartition: true,
			targetLegId: "a",
			legs,
			asOfMs: AS_OF_MS,
		});
		const prop = evaluateNegRiskParityFairValue(
			{
				structure: "complete_partition_simplex",
				completePartition: true,
				targetLegId: "a",
				legs,
				asOfMs: AS_OF_MS,
			},
			{
				...negriskParityFairValueModel.defaultParams,
				simplexMethod: "proportional",
			},
		);
		expect(pow.ok).toBe(true);
		expect(prop.ok).toBe(true);
		if (prop.ok) {
			expect(prop.regime).toBe("simplex_proportional");
			// Heavy bidSize pulls Stoikov micro-mid above simple mid 0.55.
			expect(prop.diagnostics.sumMid as number).toBeGreaterThan(1.09);
		}

		// Two whitespace-only legIds must return empty_leg_id (not duplicate_leg_id).
		expect(
			evaluateNegRiskParityFairValue({
				structure: "complete_partition_simplex",
				completePartition: true,
				targetLegId: "a",
				legs: [
					{ ...legs[0], legId: "   " },
					{ ...legs[1], legId: "  " },
				],
				asOfMs: AS_OF_MS,
			}),
		).toMatchObject({
			ok: false,
			reason: "invalid_state",
			detail: "empty_leg_id",
		});

		// Raw sumBucketMids > 1 stays exposed before clamping pNrSum to 1.
		const overSum = evaluateNegRiskParityFairValue({
			structure: "cross_event_date_ladder",
			clauseVerified: true,
			binaryLeg: {
				legId: "bin",
				bestBid: 0.9,
				bestAsk: 0.92,
				bidSize: 50,
				askSize: 50,
				observedAtMs: AS_OF_MS - 1_000,
			},
			coveredBuckets: [
				{
					legId: "nr-1",
					bestBid: 0.54,
					bestAsk: 0.56,
					bidSize: 50,
					askSize: 50,
					observedAtMs: AS_OF_MS - 1_000,
				},
				{
					legId: "nr-2",
					bestBid: 0.54,
					bestAsk: 0.56,
					bidSize: 50,
					askSize: 50,
					observedAtMs: AS_OF_MS - 1_000,
				},
			],
			asOfMs: AS_OF_MS,
		});
		expect(overSum.ok).toBe(true);
		if (overSum.ok) {
			expect(overSum.diagnostics.sumBucketMids).toBeCloseTo(1.1, 4);
			expect(overSum.diagnostics.pNrSum).toBe(1);
		}
	});
});

describe("Priority 2 sports-pregame-halftime-state model", () => {
	const twoWayQuote = [
		{
			bookId: "book-a",
			homeImpliedProb: 0.62,
			awayImpliedProb: 0.42,
			observedAtMs: AS_OF_MS - 30_000,
		},
	];
	const threeWayQuote = [
		{
			bookId: "book-a",
			homeImpliedProb: 0.48,
			drawImpliedProb: 0.28,
			awayImpliedProb: 0.28,
			observedAtMs: AS_OF_MS - 30_000,
		},
	];

	it("recovers Shin-devigged pregame prior across NBA, NFL, NHL, and Soccer 2-way/3-way", () => {
		const shin2 = solveShinDevig([0.62, 0.42]) as readonly [number, number];
		for (const sport of ["nba", "nfl", "nhl", "soccer"] as const) {
			const res = evaluateSportsGameStateFairValue({
				sport,
				checkpoint: "pregame",
				marketKind: "moneyline_home",
				sharpQuotes: twoWayQuote,
				asOfMs: AS_OF_MS,
			});
			expect(res.ok).toBe(true);
			if (res.ok) {
				expect(res.pStar).toBeCloseTo(shin2[0], 4);
				expect(toExternalFairFact(res)?.pStar).toBeCloseTo(shin2[0], 4);
			}
		}

		// Soccer & NHL 3-way recover prior and sum to 1 at pregame and halftime.
		const shin3 = solveShinDevig([0.48, 0.28, 0.28]) as readonly [
			number,
			number,
			number,
		];
		for (const sport of ["soccer", "nhl"] as const) {
			const regMin = sport === "soccer" ? 90 : 60;
			for (const checkpoint of ["pregame", "halftime"] as const) {
				const probs = (
					[
						"regulation_three_way_home",
						"regulation_three_way_draw",
						"regulation_three_way_away",
					] as const
				).map((marketKind) => {
					const r = evaluateSportsGameStateFairValue({
						sport,
						checkpoint,
						marketKind,
						sharpQuotes: threeWayQuote,
						scoreClock:
							checkpoint === "halftime"
								? {
										homeScore: 1,
										awayScore: 1,
										remainingRegulationMin: regMin / 2,
										observedAtMs: AS_OF_MS - 10_000,
									}
								: null,
						asOfMs: AS_OF_MS,
					});
					expect(r.ok).toBe(true);
					return r.ok ? r.pStar : -1;
				});
				expect(probs.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
				if (checkpoint === "pregame") {
					expect(probs[0]).toBeCloseTo(shin3[0], 4);
					expect(probs[1]).toBeCloseTo(shin3[1], 4);
					expect(probs[2]).toBeCloseTo(shin3[2], 4);
				}
			}
		}
	});

	it("applies causal lineup shocks and enforces score/clock/possession/field-position monotonicity", () => {
		const base = evaluateSportsGameStateFairValue({
			sport: "nba",
			checkpoint: "pregame",
			marketKind: "moneyline_home",
			sharpQuotes: twoWayQuote,
			asOfMs: AS_OF_MS,
		});
		const injured = evaluateSportsGameStateFairValue({
			sport: "nba",
			checkpoint: "pregame",
			marketKind: "moneyline_home",
			sharpQuotes: twoWayQuote,
			shocks: [
				{
					shockId: "star-out",
					deltaLogOdds: -0.6,
					sigmaLogOdds: 0.15,
					observedAtMs: AS_OF_MS - 300_000,
				},
			],
			asOfMs: AS_OF_MS,
		});
		expect(base.ok && injured.ok).toBe(true);
		if (base.ok && injured.ok) {
			expect(injured.pStar).toBeLessThan(base.pStar);
			expect(injured.uncertaintyProb).toBeGreaterThan(base.uncertaintyProb);
			expect(injured.sigmaLogit).toBeCloseTo(0.15, 6);
		}

		// Halftime lead & shorter clock increase win probability.
		const nbaHalfTie = evaluateSportsGameStateFairValue({
			sport: "nba",
			checkpoint: "halftime",
			marketKind: "moneyline_home",
			sharpQuotes: twoWayQuote,
			scoreClock: {
				homeScore: 55,
				awayScore: 55,
				remainingRegulationMin: 24,
				possession: "neutral",
				observedAtMs: AS_OF_MS - 10_000,
			},
			asOfMs: AS_OF_MS,
		});
		const nbaHalfLead = evaluateSportsGameStateFairValue({
			sport: "nba",
			checkpoint: "halftime",
			marketKind: "moneyline_home",
			sharpQuotes: twoWayQuote,
			scoreClock: {
				homeScore: 65,
				awayScore: 55,
				remainingRegulationMin: 24,
				possession: "neutral",
				observedAtMs: AS_OF_MS - 10_000,
			},
			asOfMs: AS_OF_MS,
		});
		const nbaQ3Lead = evaluateSportsGameStateFairValue({
			sport: "nba",
			checkpoint: "period_break",
			marketKind: "moneyline_home",
			sharpQuotes: twoWayQuote,
			scoreClock: {
				homeScore: 65,
				awayScore: 55,
				remainingRegulationMin: 12,
				possession: "home",
				observedAtMs: AS_OF_MS - 10_000,
			},
			asOfMs: AS_OF_MS,
		});
		expect(nbaHalfTie.ok && nbaHalfLead.ok && nbaQ3Lead.ok).toBe(true);
		if (nbaHalfTie.ok && nbaHalfLead.ok && nbaQ3Lead.ok) {
			expect(nbaHalfLead.pStar).toBeGreaterThan(nbaHalfTie.pStar);
			expect(nbaQ3Lead.pStar).toBeGreaterThan(nbaHalfLead.pStar);
		}

		// NFL possession & better yardsToGoal increase win probability.
		const nflOwn = evaluateSportsGameStateFairValue({
			sport: "nfl",
			checkpoint: "halftime",
			marketKind: "moneyline_home",
			sharpQuotes: twoWayQuote,
			scoreClock: {
				homeScore: 14,
				awayScore: 14,
				remainingRegulationMin: 30,
				possession: "home",
				yardsToGoal: 80,
				observedAtMs: AS_OF_MS - 10_000,
			},
			asOfMs: AS_OF_MS,
		});
		const nflRed = evaluateSportsGameStateFairValue({
			sport: "nfl",
			checkpoint: "halftime",
			marketKind: "moneyline_home",
			sharpQuotes: twoWayQuote,
			scoreClock: {
				homeScore: 14,
				awayScore: 14,
				remainingRegulationMin: 30,
				possession: "home",
				yardsToGoal: 15,
				observedAtMs: AS_OF_MS - 10_000,
			},
			asOfMs: AS_OF_MS,
		});
		expect(nflOwn.ok && nflRed.ok).toBe(true);
		if (nflOwn.ok && nflRed.ok) {
			expect(nflRed.pStar).toBeGreaterThan(nflOwn.pStar);
		}
	});

	it("refuses live_play, three-way NBA/NFL, empty books, future shocks, and bad clocks", () => {
		expect(
			evaluateSportsGameStateFairValue({
				sport: "nba",
				checkpoint: "live_play",
				marketKind: "moneyline_home",
				sharpQuotes: twoWayQuote,
				asOfMs: AS_OF_MS,
			}),
		).toMatchObject({
			ok: false,
			reason: "unsupported_contract",
			detail: "live_inplay_requires_subsecond_feed",
		});
		expect(
			evaluateSportsGameStateFairValue({
				sport: "nba",
				checkpoint: "pregame",
				marketKind: "regulation_three_way_draw",
				sharpQuotes: threeWayQuote,
				asOfMs: AS_OF_MS,
			}),
		).toMatchObject({
			ok: false,
			reason: "unsupported_contract",
			detail: "three_way_unsupported_for_sport",
		});
		expect(
			evaluateSportsGameStateFairValue({
				sport: "nfl",
				checkpoint: "pregame",
				marketKind: "moneyline_home",
				sharpQuotes: [],
				asOfMs: AS_OF_MS,
			}),
		).toMatchObject({ ok: false, reason: "insufficient_history" });
		expect(
			evaluateSportsGameStateFairValue({
				sport: "nba",
				checkpoint: "pregame",
				marketKind: "moneyline_home",
				sharpQuotes: twoWayQuote,
				shocks: [
					{
						shockId: "leak",
						deltaLogOdds: -0.2,
						observedAtMs: AS_OF_MS + 1_000,
					},
				],
				asOfMs: AS_OF_MS,
			}),
		).toMatchObject({ ok: false, reason: "future_observation_leak" });
		expect(
			evaluateSportsGameStateFairValue({
				sport: "nba",
				checkpoint: "halftime",
				marketKind: "moneyline_home",
				sharpQuotes: twoWayQuote,
				scoreClock: {
					homeScore: 90,
					awayScore: 88,
					remainingRegulationMin: 0,
					observedAtMs: AS_OF_MS - 1_000,
				},
				asOfMs: AS_OF_MS,
			}),
		).toMatchObject({
			ok: false,
			reason: "unsupported_contract",
			detail: "at_or_past_regulation_end",
		});

		// 3-way softmax numerical stability under 300 stacked +2.5 and -2.5 shocks.
		const posShocks = Array.from({ length: 300 }, (_, i) => ({
			shockId: `pos-${i}`,
			deltaLogOdds: 2.5,
			observedAtMs: AS_OF_MS - 1_000,
		}));
		const negShocks = Array.from({ length: 300 }, (_, i) => ({
			shockId: `neg-${i}`,
			deltaLogOdds: -2.5,
			observedAtMs: AS_OF_MS - 60_000, // predates quote (AS_OF_MS - 30_000)
		}));
		for (const shocks of [posShocks, negShocks]) {
			const probs = (
				[
					"regulation_three_way_home",
					"regulation_three_way_draw",
					"regulation_three_way_away",
				] as const
			).map((marketKind) => {
				const r = evaluateSportsGameStateFairValue({
					sport: "soccer",
					checkpoint: "pregame",
					marketKind,
					sharpQuotes: threeWayQuote,
					shocks,
					asOfMs: AS_OF_MS,
				});
				expect(r.ok).toBe(true);
				if (r.ok) {
					expect(Number.isFinite(r.pStar)).toBe(true);
					expect(r.diagnostics.issuedAtMs).toBe(AS_OF_MS);
					if (shocks === negShocks) {
						expect(r.diagnostics.shockPredatesQuoteCount).toBe(300);
					}
				}
				return r.ok ? r.pStar : Number.NaN;
			});
			expect(probs.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5);
			if (shocks === posShocks) expect(probs[0]).toBeGreaterThan(0.99);
			else expect(probs[0]).toBeLessThan(0.01);
		}

		// Empirical pOtHome parameterization and state override.
		const otDefault = evaluateSportsGameStateFairValue({
			sport: "nhl",
			checkpoint: "pregame",
			marketKind: "moneyline_home",
			sharpQuotes: twoWayQuote,
			asOfMs: AS_OF_MS,
		});
		const otParam = evaluateSportsGameStateFairValue(
			{
				sport: "nhl",
				checkpoint: "pregame",
				marketKind: "moneyline_home",
				sharpQuotes: twoWayQuote,
				asOfMs: AS_OF_MS,
			},
			{
				...sportsGameStateFairValueModel.defaultParams,
				otHomeBaseProb: 0.62,
				otPriorShrinkageWeight: 0,
			},
		);
		const otOverride = evaluateSportsGameStateFairValue({
			sport: "nhl",
			checkpoint: "pregame",
			marketKind: "moneyline_home",
			sharpQuotes: twoWayQuote,
			otHomeWinProbOverride: 0.68,
			asOfMs: AS_OF_MS,
		});
		expect(otDefault.ok && otParam.ok && otOverride.ok).toBe(true);
		if (otDefault.ok && otParam.ok && otOverride.ok) {
			expect(otDefault.diagnostics.pOtHomeSource).toBe("param_shrinkage");
			expect(otParam.diagnostics.pOtHome).toBeCloseTo(0.62, 4);
			expect(otOverride.diagnostics.pOtHome).toBeCloseTo(0.68, 4);
			expect(otOverride.diagnostics.pOtHomeSource).toBe("state_override");
		}
		expect(
			evaluateSportsGameStateFairValue({
				sport: "nhl",
				checkpoint: "pregame",
				marketKind: "moneyline_home",
				sharpQuotes: twoWayQuote,
				otHomeWinProbOverride: 1.0,
				asOfMs: AS_OF_MS,
			}),
		).toMatchObject({
			ok: false,
			reason: "invalid_state",
			detail: "invalid_ot_home_win_prob",
		});

		// Multi-book shockPredatesQuoteCount checks against maxQuoteObsMs (partial double-counting).
		const multiBook = evaluateSportsGameStateFairValue({
			sport: "nba",
			checkpoint: "pregame",
			marketKind: "moneyline_home",
			sharpQuotes: [
				{
					bookId: "older-book",
					homeImpliedProb: 0.6,
					awayImpliedProb: 0.44,
					observedAtMs: AS_OF_MS - 60_000,
				},
				{
					bookId: "newer-book",
					homeImpliedProb: 0.61,
					awayImpliedProb: 0.43,
					observedAtMs: AS_OF_MS - 10_000,
				},
			],
			shocks: [
				{
					shockId: "between-quotes",
					deltaLogOdds: -0.25,
					observedAtMs: AS_OF_MS - 30_000,
				},
			],
			asOfMs: AS_OF_MS,
		});
		expect(multiBook.ok).toBe(true);
		if (multiBook.ok) {
			expect(multiBook.diagnostics.shockPredatesQuoteCount).toBe(1);
		}
	});
});

describe("Shared SVI fitter, hourly RV helpers, and rv_svi_total_var_ensemble", () => {
	it("computes exact bracketing parity, single-upper fallback, symmetry, and fail-closed refusals", () => {
		const barMs = 5 * 60_000;
		const asOfMs = Math.floor(AS_OF_MS / HOUR_MS) * HOUR_MS;
		const expiryAtMs = asOfMs + 36 * HOUR_MS;
		const klines = Array.from({ length: 48 * 12 }, (_, i) => {
			const openMs = asOfMs - (48 * 12 - i) * barMs;
			const closeMs = openMs + barMs - 1;
			const close = 90_000 + (i % 2 === 0 ? 110 : -90) + (i % 12) * 5;
			return { openMs, closeMs, close };
		});
		const hourlyRv = aggregateKlinesToHourlyRv(klines);
		expect(hourlyRv.length).toBeGreaterThanOrEqual(48);
		const sigma24h = computeRealizedVolFromHourlyRv(hourlyRv.slice(-24));
		const sigma7d = computeRealizedVolFromHourlyRv(hourlyRv.slice(-168));
		expect(sigma24h).not.toBeNull();
		expect(sigma7d).not.toBeNull();
		expect(computeRealizedVolFromHourlyRv(hourlyRv.slice(-5))).toBeNull();

		const msPerYear = 365 * DAY_MS;
		const lowerExp = asOfMs + 24 * HOUR_MS;
		const upperExp = asOfMs + 72 * HOUR_MS;
		const makePoints = (tYears: number, baseIv: number) =>
			[82_000, 86_000, 88_000, 90_000, 92_000, 94_000, 98_000].map((k) => {
				const lm = Math.log(k / 90_000);
				const iv = baseIv + Math.abs(lm) * 0.5;
				return { strike: k, iv, k: lm, w: iv * iv * tYears };
			});
		const lowPts = makePoints((lowerExp - asOfMs) / msPerYear, 0.55);
		const upPts = makePoints((upperExp - asOfMs) / msPerYear, 0.6);
		expect(fitRawSviSlice(lowPts.slice(0, 4), 1 / 365)).toBeNull();
		const lowFit = fitRawSviSlice(lowPts, (lowerExp - asOfMs) / msPerYear);
		const upFit = fitRawSviSlice(upPts, (upperExp - asOfMs) / msPerYear);
		expect(lowFit).not.toBeNull();
		expect(upFit).not.toBeNull();
		if (!lowFit || !upFit) return;

		const sviSlices = [
			{
				expiryMs: lowerExp,
				forward: 90_000,
				observedAtMs: asOfMs - 1_000,
				tYears: (lowerExp - asOfMs) / msPerYear,
				svi: lowFit.params,
			},
			{
				expiryMs: upperExp,
				forward: 90_000,
				observedAtMs: asOfMs - 1_000,
				tYears: (upperExp - asOfMs) / msPerYear,
				svi: upFit.params,
			},
		];
		const baseState = {
			direction: "above" as const,
			strike: 91_000,
			spot: 90_500,
			spotObservedAtMs: asOfMs - 1_000,
			hourlyRv,
			rvObservedAtMs: asOfMs - 1_000,
			sviSlices,
			expiryAtMs,
			asOfMs,
		};

		const above = evaluateCryptoRvSviTotalVarEnsemble(baseState);
		const below = evaluateCryptoRvSviTotalVarEnsemble({
			...baseState,
			direction: "below",
		});
		const inverted = evaluateCryptoRvSviTotalVarEnsemble({
			...baseState,
			inverted: true,
		});
		expect(above.ok && below.ok && inverted.ok).toBe(true);
		if (!above.ok || !below.ok || !inverted.ok) return;
		expect(above.sourceId).toBe("fair_value:crypto_rv_svi_total_var_ensemble");
		expect(above.diagnostics.sviPath).toBe("bracketed_interp");
		expect(above.diagnostics.rvWeight).toBe(
			DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_WEIGHT,
		);
		expect(above.pStar + below.pStar).toBeCloseTo(1, 12);
		expect(above.pStar + inverted.pStar).toBeCloseTo(1, 12);

		// Manual formula parity (< 1e-12).
		const prof = buildCausalDiurnalVarianceProfile(
			hourlyRv.map((h) => ({
				hourStartMs: h.hourStartMs,
				variance: h.rvSumSq,
			})),
			asOfMs,
		);
		const rvW = above.diagnostics.rvW as number;
		const sviW = above.diagnostics.sviW as number;
		const wBlend = blendTotalVariance(
			rvW,
			sviW,
			DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_WEIGHT,
		) as number;
		const rawT = (expiryAtMs - asOfMs) / msPerYear;
		const refEst = evaluateCryptoDistributionFairValue(
			{
				contractKind: "digital_above",
				direction: "above",
				strike: 91_000,
				spot: 90_500,
				spotObservedAtMs: asOfMs - 1_000,
				sigmaShortAnn: Math.sqrt(wBlend / rawT),
				sigmaLongAnn: Math.sqrt(wBlend / rawT),
				sigmaObservedAtMs: asOfMs - 1_000,
				expiryAtMs,
				asOfMs,
				diurnalVarianceMultiplier: 1,
			},
			DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
		);
		expect(refEst.ok).toBe(true);
		if (refEst.ok) {
			expect(Math.abs(above.pStar - refEst.pStar)).toBeLessThan(1e-12);
		}
		expect(prof.weekdayWeights).toHaveLength(24);

		// Single-upper diurnal-scaled fallback when lower expiry absent.
		const single = evaluateCryptoRvSviTotalVarEnsemble({
			...baseState,
			sviSlices: [sviSlices[1] as (typeof sviSlices)[number]],
		});
		expect(single.ok).toBe(true);
		if (single.ok) {
			expect(single.diagnostics.sviPath).toBe("single_diurnal_scaled");
		}

		// Evaluator adapter helper parity.
		const evaluator = createCryptoRvSviEnsembleEvaluator();
		const sviCache = evaluator.prepareSurface(
			[
				{
					expiryMs: lowerExp,
					forward: 90_000,
					observedAtMs: asOfMs - 1_000,
					points: lowPts.map((p) => ({ strike: p.strike, iv: p.iv })),
				},
				{
					expiryMs: upperExp,
					forward: 90_000,
					observedAtMs: asOfMs - 1_000,
					points: upPts.map((p) => ({ strike: p.strike, iv: p.iv })),
				},
			],
			asOfMs,
		);
		const rvCache = evaluator.prepareRv(klines, asOfMs);
		expect(sviCache).not.toBeNull();
		expect(rvCache).not.toBeNull();
		if (sviCache && rvCache) {
			const pEval = evaluator.evaluate({
				strike: 91_000,
				direction: "above",
				inverted: false,
				expiryAtMs,
				spot: 90_500,
				spotObservedAtMs: asOfMs - 1_000,
				rvCache,
				rvObservedAtMs: asOfMs - 1_000,
				sviCache,
				asOfMs,
				maxSpotAgeMs: 60_000,
				maxRvAgeMs: 1_800_000,
				maxSviAgeMs: 180_000,
			});
			expect(pEval).not.toBeNull();
			expect(Math.abs((pEval as number) - above.pStar)).toBeLessThan(1e-12);
		}

		// Fail-closed refusals.
		expect(
			evaluateCryptoRvSviTotalVarEnsemble({ ...baseState, sviSlices: [] }),
		).toMatchObject({ ok: false, reason: "insufficient_history" });
		expect(
			evaluateCryptoRvSviTotalVarEnsemble({
				...baseState,
				sviSlices: sviSlices.map((s) => ({
					...s,
					observedAtMs: asOfMs - 300_000,
				})),
			}),
		).toMatchObject({ ok: false, reason: "stale_observation" });
		expect(
			evaluateCryptoRvSviTotalVarEnsemble({
				...baseState,
				sviSlices: sviSlices.map((s) => ({
					...s,
					observedAtMs: asOfMs + 500,
				})),
			}),
		).toMatchObject({ ok: false, reason: "future_observation_leak" });
		expect(
			evaluateCryptoRvSviTotalVarEnsemble({
				...baseState,
				hourlyRv: hourlyRv.slice(-8),
			}),
		).toMatchObject({ ok: false, reason: "insufficient_history" });
		expect(
			evaluateCryptoRvSviTotalVarEnsemble({
				...baseState,
				rvObservedAtMs: asOfMs - 2_000_000,
			}),
		).toMatchObject({ ok: false, reason: "stale_observation" });
		expect(
			evaluateCryptoRvSviTotalVarEnsemble(baseState, {
				...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
				rvWeight: 1.5,
			}),
		).toMatchObject({ ok: false, reason: "invalid_params" });
	});

	it("handles forward carry, calendar-vs-diurnal drift separation, and BL skew adjustments", () => {
		const S = 90_000;
		const K = 91_000;
		const sigma = 0.55;
		const tYears = 12 / (365 * 24);
		const driftAnn = 0.25;

		// Drift monotonicity, complementarity, and exact forward equivalence.
		const pUp = digitalAboveProb(S, K, sigma, tYears, "above", false, driftAnn);
		const pZero = digitalAboveProb(S, K, sigma, tYears, "above", false, 0);
		const pDown = digitalAboveProb(
			S,
			K,
			sigma,
			tYears,
			"above",
			false,
			-driftAnn,
		);
		const pFwdEq = digitalAboveProb(
			S * Math.exp(driftAnn * tYears),
			K,
			sigma,
			tYears,
			"above",
			false,
			0,
		);
		expect(pUp).toBeGreaterThan(pZero);
		expect(pZero).toBeGreaterThan(pDown);
		expect(pUp).toBeCloseTo(pFwdEq, 12);
		expect(
			pUp + digitalAboveProb(S, K, sigma, tYears, "below", false, driftAnn),
		).toBeCloseTo(1, 12);
		expect(
			digitalAboveProb(S, K, sigma, tYears, "above", false, Number.NaN),
		).toBe(0.5);
		expect(
			digitalBucketProb(S, 89_000, 92_000, sigma, tYears, false, driftAnn),
		).toBeCloseTo(
			digitalBucketProb(
				S * Math.exp(driftAnn * tYears),
				89_000,
				92_000,
				sigma,
				tYears,
				false,
				0,
			),
			12,
		);

		// Carry helpers and bounds.
		expect(computeAnnualizedForwardCarry(100, 105, 0.5)).toBeCloseTo(
			Math.log(1.05) / 0.5,
			12,
		);
		expect(computeAnnualizedForwardCarry(100, 1000, 0.01, 2.0)).toBe(2.0);
		expect(computeAnnualizedForwardCarry(0, 105, 0.5)).toBeNull();
		expect(computeAnnualizedForwardCarry(100, -1, 0.5)).toBeNull();
		expect(computeCarryAnchoredForward(100, 0.2, 0.5)).toBeCloseTo(
			100 * Math.exp(0.1),
			12,
		);
		expect(computeCarryAnchoredForward(100, 10, 1, 0.25)).toBeCloseTo(
			100 * Math.exp(0.25),
			12,
		);
		expect(computeCarryAnchoredForward(100, 0.1, -1)).toBeNull();

		// BL skew adjustment sign & zero-weight identity.
		expect(
			applyBreedenLitzenbergerSkewAdjustment(
				0.5,
				0.02,
				0.001,
				-0.0005,
				"above",
				0,
			),
		).toBe(0.5);
		expect(
			applyBreedenLitzenbergerSkewAdjustment(
				0.5,
				0.02,
				0.001,
				-0.0005,
				"above",
				1,
			),
		).toBeGreaterThan(0.5);
		expect(
			applyBreedenLitzenbergerSkewAdjustment(
				0.5,
				0.02,
				0.001,
				-0.0005,
				"below",
				1,
			),
		).toBeLessThan(0.5);

		// Calendar-time carry MUST NOT be scaled by diurnalVarianceMultiplier.
		const expiryAtMs = AS_OF_MS + 12 * HOUR_MS;
		const baseNoFwd = evaluateCryptoDistributionFairValue({
			contractKind: "digital_above",
			direction: "above",
			strike: K,
			spot: S,
			spotObservedAtMs: AS_OF_MS - 1_000,
			sigmaShortAnn: sigma,
			sigmaLongAnn: sigma,
			sigmaObservedAtMs: AS_OF_MS - 1_000,
			expiryAtMs,
			asOfMs: AS_OF_MS,
		});
		const baseExplicitSpot = evaluateCryptoDistributionFairValue({
			contractKind: "digital_above",
			direction: "above",
			strike: K,
			spot: S,
			forward: S,
			driftAnn: 0,
			spotObservedAtMs: AS_OF_MS - 1_000,
			sigmaShortAnn: sigma,
			sigmaLongAnn: sigma,
			sigmaObservedAtMs: AS_OF_MS - 1_000,
			expiryAtMs,
			asOfMs: AS_OF_MS,
		});
		expect(baseNoFwd.ok && baseExplicitSpot.ok).toBe(true);
		if (baseNoFwd.ok && baseExplicitSpot.ok) {
			expect(baseExplicitSpot.pStar).toBe(baseNoFwd.pStar);
		}

		const driftedDiurnal = evaluateCryptoDistributionFairValue({
			contractKind: "digital_above",
			direction: "above",
			strike: K,
			spot: S,
			driftAnn: 0.4,
			diurnalVarianceMultiplier: 2.0,
			spotObservedAtMs: AS_OF_MS - 1_000,
			sigmaShortAnn: sigma,
			sigmaLongAnn: sigma,
			sigmaObservedAtMs: AS_OF_MS - 1_000,
			expiryAtMs,
			asOfMs: AS_OF_MS,
		});
		const calendarFwdDiurnal = evaluateCryptoDistributionFairValue({
			contractKind: "digital_above",
			direction: "above",
			strike: K,
			spot: S,
			forward: S * Math.exp(0.4 * tYears),
			diurnalVarianceMultiplier: 2.0,
			spotObservedAtMs: AS_OF_MS - 1_000,
			sigmaShortAnn: sigma,
			sigmaLongAnn: sigma,
			sigmaObservedAtMs: AS_OF_MS - 1_000,
			expiryAtMs,
			asOfMs: AS_OF_MS,
		});
		expect(driftedDiurnal.ok && calendarFwdDiurnal.ok).toBe(true);
		if (driftedDiurnal.ok && calendarFwdDiurnal.ok) {
			expect(driftedDiurnal.pStar).toBeCloseTo(calendarFwdDiurnal.pStar, 12);
			expect(driftedDiurnal.diagnostics.forwardAnchor).toBeCloseTo(
				S * Math.exp(0.4 * tYears),
				4,
			);
		}

		expect(
			evaluateCryptoDistributionFairValue({
				contractKind: "digital_above",
				direction: "above",
				strike: K,
				spot: S,
				forward: -1,
				spotObservedAtMs: AS_OF_MS - 1_000,
				sigmaShortAnn: sigma,
				sigmaObservedAtMs: AS_OF_MS - 1_000,
				expiryAtMs,
				asOfMs: AS_OF_MS,
			}),
		).toMatchObject({ ok: false, reason: "invalid_state" });

		// Ensemble ABSENT_IS_OLD parity & new optional parameter refusals.
		const klines = Array.from({ length: 40 }, (_, i) => ({
			openMs: AS_OF_MS - (40 - i) * HOUR_MS,
			closeMs: AS_OF_MS - (39 - i) * HOUR_MS,
			close: 90_000 * (i % 2 === 0 ? 1.003 : 0.997),
		}));
		const hourlyRv = aggregateKlinesToHourlyRv(klines);
		const lowerExp = AS_OF_MS + 6 * HOUR_MS;
		const upperExp = AS_OF_MS + 30 * HOUR_MS;
		const makePts = (ivBase: number, tY: number) =>
			[-0.12, -0.06, -0.02, 0, 0.02, 0.06, 0.12].map((k) => ({
				k,
				w: (ivBase + 0.35 * k * k) ** 2 * tY,
			}));
		const lowFit = fitRawSviSlice(
			makePts(0.55, (lowerExp - AS_OF_MS) / (365 * DAY_MS)),
			(lowerExp - AS_OF_MS) / (365 * DAY_MS),
		);
		const upFit = fitRawSviSlice(
			makePts(0.58, (upperExp - AS_OF_MS) / (365 * DAY_MS)),
			(upperExp - AS_OF_MS) / (365 * DAY_MS),
		);
		expect(lowFit && upFit).toBeTruthy();
		if (!lowFit || !upFit) return;
		const ensState = {
			direction: "above" as const,
			strike: K,
			spot: S,
			spotObservedAtMs: AS_OF_MS - 1_000,
			hourlyRv,
			rvObservedAtMs: AS_OF_MS - 1_000,
			sviSlices: [
				{
					expiryMs: lowerExp,
					forward: S,
					observedAtMs: AS_OF_MS - 1_000,
					tYears: (lowerExp - AS_OF_MS) / (365 * DAY_MS),
					svi: lowFit.params,
				},
				{
					expiryMs: upperExp,
					forward: S,
					observedAtMs: AS_OF_MS - 1_000,
					tYears: (upperExp - AS_OF_MS) / (365 * DAY_MS),
					svi: upFit.params,
				},
			],
			expiryAtMs,
			asOfMs: AS_OF_MS,
		};
		const ensDefault = evaluateCryptoRvSviTotalVarEnsemble(ensState);
		const ensIdentity = evaluateCryptoRvSviTotalVarEnsemble(
			{ ...ensState, forward: S, driftAnn: 0 },
			{
				...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
				sviVrpScale: 1,
				totalVarScale: 1,
				skewWeight: 0,
			},
		);
		expect(ensDefault.ok && ensIdentity.ok).toBe(true);
		if (ensDefault.ok && ensIdentity.ok) {
			expect(ensIdentity.pStar).toBe(ensDefault.pStar);
		}
		const ensVrpSkew = evaluateCryptoRvSviTotalVarEnsemble(
			{ ...ensState, forward: S * 1.005, driftAnn: 0.1 },
			{
				...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
				sviVrpScale: 0.8,
				totalVarScale: 0.95,
				skewWeight: 0.5,
			},
		);
		expect(ensVrpSkew.ok).toBe(true);
		if (ensDefault.ok && ensVrpSkew.ok) {
			expect(ensVrpSkew.pStar).toBeGreaterThan(ensDefault.pStar);
		}
		expect(
			evaluateCryptoRvSviTotalVarEnsemble(ensState, {
				...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
				sviVrpScale: 0,
			}),
		).toMatchObject({ ok: false, reason: "invalid_params" });
		expect(
			evaluateCryptoRvSviTotalVarEnsemble(ensState, {
				...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
				totalVarScale: -1,
			}),
		).toMatchObject({ ok: false, reason: "invalid_params" });
		expect(
			evaluateCryptoRvSviTotalVarEnsemble(ensState, {
				...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
				skewWeight: 1.5,
			}),
		).toMatchObject({ ok: false, reason: "invalid_params" });
		expect(
			evaluateCryptoRvSviTotalVarEnsemble({ ...ensState, forward: -5 }),
		).toMatchObject({ ok: false, reason: "invalid_state" });
		expect(
			evaluateCryptoRvSviTotalVarEnsemble({
				...ensState,
				driftAnn: Number.NaN,
			}),
		).toMatchObject({ ok: false, reason: "invalid_state" });
	});

	it("wires carry forward resolver, VRP/funding presets, skew sign tests, reflection diagnostics fix, and drifted BGK barrier ensemble", () => {
		const S = 90_000;
		const K = 91_000;
		const tYears = 12 / (365 * 24);
		const expiryAtMs = AS_OF_MS + 12 * HOUR_MS;

		// 1. resolveCryptoCarryForwardAndDrift modes, clamps, and causal refusals.
		const carry = {
			observedAtMs: AS_OF_MS - 5_000,
			datedCarryAnn: 0.08,
			deribitFundingAnn: 0.04,
			binanceFundingAnn: 0.06,
			deribitPerpBasis: 0.0005,
			binancePerpBasis: 0.0003,
			indexPrice: 89_990,
		};
		const cBlend = resolveCryptoCarryForwardAndDrift({
			spot: S,
			rawTYears: tYears,
			asOfMs: AS_OF_MS,
			carry,
		});
		expect(cBlend.ok).toBe(true);
		if (!cBlend.ok) return;
		expect(cBlend.fundingBlendAnn).toBeCloseTo(0.05, 12);
		expect(cBlend.rnCarryAnn).toBeCloseTo(0.065, 12);
		expect(cBlend.perpBasis).toBeCloseTo(0.0004, 12);
		expect(cBlend.forwardRn).toBeCloseTo(S * Math.exp(0.065 * tYears), 8);

		const cDated = resolveCryptoCarryForwardAndDrift({
			spot: S,
			rawTYears: tYears,
			asOfMs: AS_OF_MS,
			carry,
			config: { signalMode: "rn_dated" },
		});
		const cFund = resolveCryptoCarryForwardAndDrift({
			spot: S,
			rawTYears: tYears,
			asOfMs: AS_OF_MS,
			carry,
			config: { signalMode: "rn_funding" },
		});
		const cBasis = resolveCryptoCarryForwardAndDrift({
			spot: S,
			rawTYears: tYears,
			asOfMs: AS_OF_MS,
			carry,
			config: { signalMode: "perp_basis" },
		});
		const cSpread = resolveCryptoCarryForwardAndDrift({
			spot: S,
			rawTYears: tYears,
			asOfMs: AS_OF_MS,
			carry,
			config: { signalMode: "funding_minus_dated" },
		});
		expect(cDated.ok && cFund.ok && cBasis.ok && cSpread.ok).toBe(true);
		if (cDated.ok && cFund.ok && cBasis.ok && cSpread.ok) {
			expect(cDated.signalAnn).toBeCloseTo(0.08, 12);
			expect(cFund.signalAnn).toBeCloseTo(0.05, 12);
			expect(cBasis.signalAnn).toBeCloseTo(0.0004 / tYears, 8);
			expect(cSpread.signalAnn).toBeCloseTo(-0.03, 12);
		}

		expect(
			resolveCryptoCarryForwardAndDrift({
				spot: S,
				rawTYears: tYears,
				asOfMs: AS_OF_MS,
				carry: { ...carry, observedAtMs: AS_OF_MS + 100 },
			}),
		).toMatchObject({ ok: false, reason: "future_observation_leak" });
		expect(
			resolveCryptoCarryForwardAndDrift({
				spot: S,
				rawTYears: tYears,
				asOfMs: AS_OF_MS,
				carry: { ...carry, observedAtMs: AS_OF_MS - 400_000 },
			}),
		).toMatchObject({ ok: false, reason: "stale_observation" });
		expect(
			resolveCryptoCarryForwardAndDrift({
				spot: S,
				rawTYears: tYears,
				asOfMs: AS_OF_MS,
				carry: { ...carry, datedCarryAnn: Number.NaN },
			}),
		).toMatchObject({ ok: false, reason: "invalid_state" });
		expect(
			resolveCryptoCarryForwardAndDrift({
				spot: S,
				rawTYears: tYears,
				asOfMs: AS_OF_MS,
				carry: { ...carry, indexPrice: -10 },
			}),
		).toMatchObject({ ok: false, reason: "invalid_state" });

		// 2. wia-4cfc6a1f nit: one_touch_barrier reflection omits forwardAnchor/driftAnn diagnostics.
		const reflDiag = evaluateCryptoDistributionFairValue({
			contractKind: "one_touch_barrier",
			touchDir: "up",
			barrier: 95_000,
			spot: S,
			forward: 90_500,
			driftAnn: 0.25,
			spotObservedAtMs: AS_OF_MS - 1_000,
			sigmaShortAnn: 0.55,
			sigmaObservedAtMs: AS_OF_MS - 1_000,
			expiryAtMs,
			asOfMs: AS_OF_MS,
			barrierPricingMode: "reflection",
		});
		expect(reflDiag.ok).toBe(true);
		if (reflDiag.ok) {
			expect("forwardAnchor" in reflDiag.diagnostics).toBe(false);
			expect("driftAnn" in reflDiag.diagnostics).toBe(false);
		}

		// 3. ABSENT_IS_OLD, skewWeight > 0 sign tests, and skewVrpBeta clamping on ensemble.
		const klines = Array.from({ length: 40 }, (_, i) => ({
			openMs: AS_OF_MS - (40 - i) * HOUR_MS,
			closeMs: AS_OF_MS - (39 - i) * HOUR_MS,
			close: 90_000 * (i % 2 === 0 ? 1.003 : 0.997),
		}));
		const hourlyRv = aggregateKlinesToHourlyRv(klines);
		const lowerExp = AS_OF_MS + 6 * HOUR_MS;
		const upperExp = AS_OF_MS + 30 * HOUR_MS;
		const makeSkewPts = (ivBase: number, slope: number, tY: number) =>
			[-0.12, -0.06, -0.02, 0, 0.02, 0.06, 0.12].map((k) => ({
				k,
				w: (ivBase + slope * k + 0.35 * k * k) ** 2 * tY,
			}));
		const negLow = fitRawSviSlice(
			makeSkewPts(0.55, -0.25, (lowerExp - AS_OF_MS) / (365 * DAY_MS)),
			(lowerExp - AS_OF_MS) / (365 * DAY_MS),
		);
		const negUp = fitRawSviSlice(
			makeSkewPts(0.58, -0.25, (upperExp - AS_OF_MS) / (365 * DAY_MS)),
			(upperExp - AS_OF_MS) / (365 * DAY_MS),
		);
		const posLow = fitRawSviSlice(
			makeSkewPts(0.55, 0.25, (lowerExp - AS_OF_MS) / (365 * DAY_MS)),
			(lowerExp - AS_OF_MS) / (365 * DAY_MS),
		);
		const posUp = fitRawSviSlice(
			makeSkewPts(0.58, 0.25, (upperExp - AS_OF_MS) / (365 * DAY_MS)),
			(upperExp - AS_OF_MS) / (365 * DAY_MS),
		);
		expect(negLow && negUp && posLow && posUp).toBeTruthy();
		if (!negLow || !negUp || !posLow || !posUp) return;

		const negSlices = [
			{
				expiryMs: lowerExp,
				forward: S,
				observedAtMs: AS_OF_MS - 1_000,
				tYears: (lowerExp - AS_OF_MS) / (365 * DAY_MS),
				svi: negLow.params,
			},
			{
				expiryMs: upperExp,
				forward: S,
				observedAtMs: AS_OF_MS - 1_000,
				tYears: (upperExp - AS_OF_MS) / (365 * DAY_MS),
				svi: negUp.params,
			},
		];
		const posSlices = [
			{
				expiryMs: lowerExp,
				forward: S,
				observedAtMs: AS_OF_MS - 1_000,
				tYears: (lowerExp - AS_OF_MS) / (365 * DAY_MS),
				svi: posLow.params,
			},
			{
				expiryMs: upperExp,
				forward: S,
				observedAtMs: AS_OF_MS - 1_000,
				tYears: (upperExp - AS_OF_MS) / (365 * DAY_MS),
				svi: posUp.params,
			},
		];
		const ensNegZeroSkew = evaluateCryptoRvSviTotalVarEnsemble({
			direction: "above",
			strike: K,
			spot: S,
			spotObservedAtMs: AS_OF_MS - 1_000,
			hourlyRv,
			rvObservedAtMs: AS_OF_MS - 1_000,
			sviSlices: negSlices,
			expiryAtMs,
			asOfMs: AS_OF_MS,
		});
		const ensNegSkew = evaluateCryptoRvSviTotalVarEnsemble(
			{
				direction: "above",
				strike: K,
				spot: S,
				spotObservedAtMs: AS_OF_MS - 1_000,
				hourlyRv,
				rvObservedAtMs: AS_OF_MS - 1_000,
				sviSlices: negSlices,
				expiryAtMs,
				asOfMs: AS_OF_MS,
			},
			{ ...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS, skewWeight: 1.0 },
		);
		const ensNegSkewBelow = evaluateCryptoRvSviTotalVarEnsemble(
			{
				direction: "below",
				strike: K,
				spot: S,
				spotObservedAtMs: AS_OF_MS - 1_000,
				hourlyRv,
				rvObservedAtMs: AS_OF_MS - 1_000,
				sviSlices: negSlices,
				expiryAtMs,
				asOfMs: AS_OF_MS,
			},
			{ ...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS, skewWeight: 1.0 },
		);
		const ensPosZeroSkew = evaluateCryptoRvSviTotalVarEnsemble({
			direction: "above",
			strike: K,
			spot: S,
			spotObservedAtMs: AS_OF_MS - 1_000,
			hourlyRv,
			rvObservedAtMs: AS_OF_MS - 1_000,
			sviSlices: posSlices,
			expiryAtMs,
			asOfMs: AS_OF_MS,
		});
		const ensPosSkew = evaluateCryptoRvSviTotalVarEnsemble(
			{
				direction: "above",
				strike: K,
				spot: S,
				spotObservedAtMs: AS_OF_MS - 1_000,
				hourlyRv,
				rvObservedAtMs: AS_OF_MS - 1_000,
				sviSlices: posSlices,
				expiryAtMs,
				asOfMs: AS_OF_MS,
			},
			{ ...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS, skewWeight: 1.0 },
		);
		expect(
			ensNegZeroSkew.ok &&
				ensNegSkew.ok &&
				ensNegSkewBelow.ok &&
				ensPosZeroSkew.ok &&
				ensPosSkew.ok,
		).toBe(true);
		if (
			ensNegZeroSkew.ok &&
			ensNegSkew.ok &&
			ensNegSkewBelow.ok &&
			ensPosZeroSkew.ok &&
			ensPosSkew.ok
		) {
			// Negative dw/dk increases P(S_T > K) and decreases P(S_T < K); positive reverses.
			expect(ensNegSkew.pStar).toBeGreaterThan(ensNegZeroSkew.pStar);
			expect(ensNegSkew.pStar + ensNegSkewBelow.pStar).toBeCloseTo(1, 12);
			expect(ensPosSkew.pStar).toBeLessThan(ensPosZeroSkew.pStar);
		}

		const ensZeroBeta = evaluateCryptoRvSviTotalVarEnsemble(
			{
				direction: "above",
				strike: K,
				spot: S,
				spotObservedAtMs: AS_OF_MS - 1_000,
				hourlyRv,
				rvObservedAtMs: AS_OF_MS - 1_000,
				sviSlices: negSlices,
				expiryAtMs,
				asOfMs: AS_OF_MS,
			},
			{ ...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS, skewVrpBeta: 0 },
		);
		const ensWithBeta = evaluateCryptoRvSviTotalVarEnsemble(
			{
				direction: "above",
				strike: K,
				spot: S,
				spotObservedAtMs: AS_OF_MS - 1_000,
				hourlyRv,
				rvObservedAtMs: AS_OF_MS - 1_000,
				sviSlices: negSlices,
				expiryAtMs,
				asOfMs: AS_OF_MS,
			},
			{ ...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS, skewVrpBeta: 0.5 },
		);
		expect(ensZeroBeta.ok && ensWithBeta.ok && ensNegZeroSkew.ok).toBe(true);
		if (ensZeroBeta.ok && ensWithBeta.ok && ensNegZeroSkew.ok) {
			expect(ensZeroBeta.pStar).toBe(ensNegZeroSkew.pStar);
			expect(Number.isFinite(ensWithBeta.pStar)).toBe(true);
		}
		expect(
			evaluateCryptoRvSviTotalVarEnsemble(
				{
					direction: "above",
					strike: K,
					spot: S,
					spotObservedAtMs: AS_OF_MS - 1_000,
					hourlyRv,
					rvObservedAtMs: AS_OF_MS - 1_000,
					sviSlices: negSlices,
					expiryAtMs,
					asOfMs: AS_OF_MS,
				},
				{ ...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS, skewVrpBeta: 3.5 },
			),
		).toMatchObject({ ok: false, reason: "invalid_params" });

		// Frozen forward/VRP presets require carry and match evaluator parity.
		expect(
			evaluateCryptoRvSviTotalVarEnsemble(
				{
					direction: "above",
					strike: K,
					spot: S,
					spotObservedAtMs: AS_OF_MS - 1_000,
					hourlyRv,
					rvObservedAtMs: AS_OF_MS - 1_000,
					sviSlices: negSlices,
					expiryAtMs,
					asOfMs: AS_OF_MS,
				},
				CRYPTO_FORWARD_VRP_ENSEMBLE_PARAMS,
			),
		).toMatchObject({ ok: false, reason: "insufficient_history" });

		const fwdDirect = evaluateCryptoRvSviTotalVarEnsemble(
			{
				direction: "above",
				strike: K,
				spot: S,
				spotObservedAtMs: AS_OF_MS - 1_000,
				carry,
				hourlyRv,
				rvObservedAtMs: AS_OF_MS - 1_000,
				sviSlices: negSlices,
				expiryAtMs,
				asOfMs: AS_OF_MS,
			},
			CRYPTO_FORWARD_VRP_ENSEMBLE_PARAMS,
		);
		const fundDirect = evaluateCryptoRvSviTotalVarEnsemble(
			{
				direction: "above",
				strike: K,
				spot: S,
				spotObservedAtMs: AS_OF_MS - 1_000,
				carry,
				hourlyRv,
				rvObservedAtMs: AS_OF_MS - 1_000,
				sviSlices: negSlices,
				expiryAtMs,
				asOfMs: AS_OF_MS,
			},
			CRYPTO_FORWARD_FUNDING_VRP_ENSEMBLE_PARAMS,
		);
		expect(fwdDirect.ok && fundDirect.ok).toBe(true);
		if (fwdDirect.ok && fundDirect.ok) {
			// datedCarryAnn=0.08 > fundingBlend=0.05 -> rn_blend forward > rn_funding forward.
			expect(fwdDirect.pStar).toBeGreaterThan(fundDirect.pStar);
		}

		// 4. evaluateCryptoBarrierRvSviEnsemble + evaluator.evaluateBarrier parity, Doob, BGK, touch lock.
		const barrierState = {
			touchDir: "up" as const,
			barrier: 94_000,
			spot: S,
			spotObservedAtMs: AS_OF_MS - 1_000,
			hourlyRv,
			rvObservedAtMs: AS_OF_MS - 1_000,
			sviSlices: negSlices,
			expiryAtMs,
			asOfMs: AS_OF_MS,
			carry,
			inverted: false,
		};
		const bRes = evaluateCryptoBarrierRvSviEnsemble(barrierState);
		const bInv = evaluateCryptoBarrierRvSviEnsemble({
			...barrierState,
			inverted: true,
		});
		const bZeroDrift = evaluateCryptoBarrierRvSviEnsemble(
			{ ...barrierState, carry: null, driftAnn: 0 },
			{ ...DEFAULT_CRYPTO_BARRIER_ENSEMBLE_PARAMS, useCarryDrift: false },
		);
		const bCoarseBgk = evaluateCryptoBarrierRvSviEnsemble(
			{ ...barrierState, monitoringStepYears: 5 / (365 * 1440) },
			DEFAULT_CRYPTO_BARRIER_ENSEMBLE_PARAMS,
		);
		const bTouched = evaluateCryptoBarrierRvSviEnsemble({
			...barrierState,
			spot: 94_000,
		});
		const bTouchedInv = evaluateCryptoBarrierRvSviEnsemble({
			...barrierState,
			alreadyTouched: true,
			inverted: true,
		});
		expect(
			bRes.ok &&
				bInv.ok &&
				bZeroDrift.ok &&
				bCoarseBgk.ok &&
				bTouched.ok &&
				bTouchedInv.ok,
		).toBe(true);
		if (
			bRes.ok &&
			bInv.ok &&
			bZeroDrift.ok &&
			bCoarseBgk.ok &&
			bTouched.ok &&
			bTouchedInv.ok
		) {
			expect(bRes.sourceId).toBe("fair_value:crypto_barrier_drifted_sv_t3_bgk");
			expect(bRes.pStar + bInv.pStar).toBeCloseTo(1, 12);
			// Doob martingale upper bound for zero-drift up-barrier: P_up <= S / B.
			expect(bZeroDrift.pStar).toBeLessThanOrEqual(S / 94_000 + 1e-12);
			// Coarser discrete monitoring lowers touch probability (BGK shift).
			expect(bCoarseBgk.pStar).toBeLessThan(bRes.pStar);
			// Positive carry drift raises up-barrier touch probability.
			expect(bRes.pStar).toBeGreaterThan(bZeroDrift.pStar);
			expect(bTouched.pStar).toBe(1);
			expect(bTouchedInv.pStar).toBe(0);
		}
		expect(
			evaluateCryptoBarrierRvSviEnsemble({
				...barrierState,
				carry: { ...carry, observedAtMs: AS_OF_MS + 500 },
			}),
		).toMatchObject({ ok: false, reason: "future_observation_leak" });

		// Evaluator parity check.
		const evaluator = createCryptoRvSviEnsembleEvaluator(
			CRYPTO_FORWARD_VRP_ENSEMBLE_PARAMS,
			DEFAULT_CRYPTO_BARRIER_ENSEMBLE_PARAMS,
		);
		const rvCache = {
			asOfMs: AS_OF_MS,
			hourlyRv,
			diurnalProfile: buildCausalDiurnalVarianceProfile(
				hourlyRv.map((h) => ({
					hourStartMs: h.hourStartMs,
					variance: h.rvSumSq,
				})),
				AS_OF_MS,
			),
		};
		const sviCache = { receiptAtMs: AS_OF_MS - 1_000, slices: negSlices };
		const pBarEval = evaluator.evaluateBarrier({
			barrier: 94_000,
			touchDir: "up",
			inverted: false,
			expiryAtMs,
			spot: S,
			spotObservedAtMs: AS_OF_MS - 1_000,
			rvCache,
			rvObservedAtMs: AS_OF_MS - 1_000,
			sviCache,
			asOfMs: AS_OF_MS,
			maxSpotAgeMs: DEFAULT_CRYPTO_BARRIER_ENSEMBLE_PARAMS.maxSpotAgeMs,
			maxRvAgeMs: DEFAULT_CRYPTO_BARRIER_ENSEMBLE_PARAMS.maxSigmaAgeMs,
			maxSviAgeMs: DEFAULT_CRYPTO_BARRIER_ENSEMBLE_PARAMS.maxSviAgeMs,
			carry,
		});
		expect(pBarEval).not.toBeNull();
		if (bRes.ok) {
			expect(Math.abs((pBarEval as number) - bRes.pStar)).toBeLessThan(1e-12);
		}
	});
});
