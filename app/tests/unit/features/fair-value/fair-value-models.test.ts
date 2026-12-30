// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for pure causal `FairValueModel` contract, closed-form math,
 * Priority 1 domain models (`crypto-distribution`, `weather-metar-distribution`,
 * `negrisk-structural-parity`), static purity/naming checks, and every refusal path.
 * Links: work/items/story.5074, https://poly.cognidao.org/knowledge/fair-value-models
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	cryptoDistributionFairValueModel,
	digitalAboveProb,
	digitalBucketProb,
	evaluateCryptoDistributionFairValue,
	evaluateNegRiskParityFairValue,
	evaluateWeatherMetarDistributionFairValue,
	FAIR_VALUE_MODEL_REGISTRY,
	logit,
	negriskParityFairValueModel,
	normCdf,
	normInv,
	oneTouchGbmProb,
	oneTouchReflectionProb,
	sigmoid,
	solvePowerDevigExponent,
	studentT3Cdf,
	sviBlack76CallNormalized,
	sviBreedenLitzenbergerAboveProb,
	sviDurrlemanG,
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
		expect(files.length).toBeGreaterThanOrEqual(7);

		const bannedNameRe =
			/(?:^|[-_])(?:v1|v2|v3|v6)(?:[-_.]|$)|\b(?:intelligent|smart|super|advanced|better|rn1|mm-[a-e])\b/i;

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
				/export\s+.*(?:v1|v2|v3|rn1|intelligent|smart)/i,
			);
		}
	});

	it("freezes the three Priority 1 models with mechanism ids and semver", () => {
		expect(Object.isFrozen(FAIR_VALUE_MODEL_REGISTRY)).toBe(true);
		expect(Object.keys(FAIR_VALUE_MODEL_REGISTRY).sort()).toEqual([
			"crypto-distribution",
			"negrisk-structural-parity",
			"weather-metar-distribution",
		]);
		expect(cryptoDistributionFairValueModel.modelSemver).toBe("1.0.0");
		expect(weatherMetarDistributionFairValueModel.modelSemver).toBe("1.0.0");
		expect(negriskParityFairValueModel.modelSemver).toBe("1.0.0");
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

describe("Closed-form probability, SVI Breeden-Litzenberger, and devigging math", () => {
	it("verifies normal, Student-t3, logit/sigmoid, digital, and barrier identities", () => {
		for (const p of [0.01, 0.05, 0.25, 0.5, 0.75, 0.95, 0.99]) {
			expect(normCdf(normInv(p))).toBeCloseTo(p, 6);
			expect(sigmoid(logit(p))).toBeCloseTo(p, 6);
		}
		expect(studentT3Cdf(0)).toBeCloseTo(0.5, 12);
		for (const z of [0.5, 1.5, 3]) {
			expect(studentT3Cdf(z) + studentT3Cdf(-z)).toBeCloseTo(1, 12);
			// Finite-difference PDF matches exact variance-1 t3 density 2 / (pi * (1 + z^2)^2).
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
		expect(oneTouchReflectionProb(100, 100, 0.5, 0.1, false)).toBe(1);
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

		// -dC/dK = -e^{-k} * d(C/F)/dk
		const h = 1e-5;
		const cPlus = sviBlack76CallNormalized(k + h, validSlice) as number;
		const cMinus = sviBlack76CallNormalized(k - h, validSlice) as number;
		const dCdk = (cPlus - cMinus) / (2 * h);
		const fdProb = -Math.exp(-k) * dCdk;
		expect(bl.prob).toBeCloseTo(fdProb, 5);
		expect(sviDurrlemanG(k, validSlice)).toBeGreaterThan(0);

		// Negative vertex variance (a < 0) refused.
		expect(
			sviBreedenLitzenbergerAboveProb(0, { ...validSlice, a: -1 }),
		).toEqual({ ok: false, detail: "svi_vertex_non_positive_variance" });

		// Lee (2004) / GJ Cor. 4.1 wing moment violation b*(1+|rho|) > 2 refused.
		expect(
			sviBreedenLitzenbergerAboveProb(0, { ...validSlice, b: 1.8, rho: 0.5 }),
		).toEqual({ ok: false, detail: "svi_lee_wing_bound_exceeded" });

		// Non-butterfly-free slice (steep negative Durrleman g) refused.
		const butterflyBad = { a: 0.005, b: 1.0, rho: -0.9, m: 0.0, sigma: 0.02 };
		expect(
			sviBreedenLitzenbergerAboveProb(0.01, butterflyBad, 0),
		).toMatchObject({ ok: false });
	});

	it("solves unique power-law devig exponent for both overround and underround books", () => {
		for (const book of [
			[0.55, 0.35, 0.2],
			[0.4, 0.3, 0.2],
		]) {
			const k = solvePowerDevigExponent(book);
			expect(k).not.toBeNull();
			const sum = book.reduce((acc, p) => acc + p ** (k as number), 0);
			expect(sum).toBeCloseTo(1, 10);
		}
		expect(solvePowerDevigExponent([0.5])).toBeNull();
		expect(solvePowerDevigExponent([0, 0.5, 0.5])).toBeNull();
		expect(solvePowerDevigExponent([1, 0.5])).toBeNull();
	});
});

describe("Priority 1 domain models", () => {
	it("evaluates crypto digitals, buckets, barriers, SVI path, and all refusals", () => {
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
			expect(digital.uncertaintyProb).toBeGreaterThan(0);
			const ext = toExternalFairFact(digital, { includeSigmaModel: true });
			expect(ext?.sigmaModel).toBe(digital.sigmaLogit);
		}

		const bucket = evaluateCryptoDistributionFairValue({
			...base,
			contractKind: "digital_bucket",
			lowStrike: 92_000,
			highStrike: 98_000,
		});
		expect(bucket.ok).toBe(true);

		const barrier = evaluateCryptoDistributionFairValue({
			...base,
			contractKind: "one_touch_barrier",
			touchDir: "up",
			barrier: 105_000,
		});
		expect(barrier.ok).toBe(true);
		if (barrier.ok) expect(barrier.regime).toBe("gbm_reflection_t3_blend");

		// Post-touch lock STILL enforces timestamp causality first.
		expect(
			evaluateCryptoDistributionFairValue({
				...base,
				contractKind: "one_touch_barrier",
				touchDir: "up",
				barrier: 94_000,
				spotObservedAtMs: AS_OF_MS + 500,
			}),
		).toMatchObject({ ok: false, reason: "future_observation_leak" });

		// Valid SVI path.
		const sviOk = evaluateCryptoDistributionFairValue({
			...base,
			contractKind: "digital_above",
			strike: 97_000,
			diurnalVarianceMultiplier: 1.1,
			sviSlice: {
				a: 0.04,
				b: 0.25,
				rho: -0.25,
				m: 0.01,
				sigma: 0.2,
				forward: 95_200,
				tYears: 7 / 365,
				observedAtMs: AS_OF_MS - 1_000,
			},
		});
		expect(sviOk.ok).toBe(true);
		if (sviOk.ok) expect(sviOk.regime).toBe("svi_breeden_litzenberger");

		// Post-diurnal-scaling Lee bound violation refused.
		expect(
			evaluateCryptoDistributionFairValue({
				...base,
				contractKind: "digital_above",
				strike: 97_000,
				diurnalVarianceMultiplier: 2,
				sviSlice: {
					a: 0.04,
					b: 1.1,
					rho: 0.2,
					m: 0,
					sigma: 0.2,
					forward: 95_200,
					tYears: 7 / 365,
					observedAtMs: AS_OF_MS - 1_000,
				},
			}),
		).toMatchObject({ ok: false, reason: "arbitrage_surface_violation" });

		// Inverted bucket strikes, expiry, horizon, and invalid params refused.
		expect(
			evaluateCryptoDistributionFairValue({
				...base,
				contractKind: "digital_bucket",
				lowStrike: 98_000,
				highStrike: 92_000,
			}),
		).toMatchObject({ ok: false, reason: "invalid_state" });
		expect(
			evaluateCryptoDistributionFairValue({
				...base,
				contractKind: "digital_above",
				strike: 95_000,
				expiryAtMs: AS_OF_MS,
			}),
		).toMatchObject({ ok: false, reason: "unsupported_contract" });
		expect(
			evaluateCryptoDistributionFairValue({
				...base,
				contractKind: "digital_above",
				strike: 95_000,
				expiryAtMs: AS_OF_MS + 1_000,
			}),
		).toMatchObject({ ok: false, reason: "unsupported_contract" });
		expect(
			evaluateCryptoDistributionFairValue(
				{ ...base, contractKind: "digital_above", strike: 95_000 },
				{
					...cryptoDistributionFairValueModel.defaultParams,
					blendWeightT3: 1.5,
				},
			),
		).toMatchObject({ ok: false, reason: "invalid_params" });
	});

	it("keeps weather bracket partitions summing to 1, zeros eliminated brackets, and retains honest rewarm tail", () => {
		const metarObs = [
			{ obsAtMs: AS_OF_MS - 4 * HOUR_MS, tempC: 19, isSpeci: false },
			{ obsAtMs: AS_OF_MS - 3 * HOUR_MS, tempC: 21, isSpeci: false },
			// Single-report +6C glitch must be ignored.
			{ obsAtMs: AS_OF_MS - 2 * HOUR_MS, tempC: 27, isSpeci: false },
			{ obsAtMs: AS_OF_MS - HOUR_MS, tempC: 19.2, isSpeci: false },
			// SPECI spike must be ignored.
			{ obsAtMs: AS_OF_MS - 1_800_000, tempC: 25, isSpeci: true },
		];
		const common = {
			unit: "C" as const,
			stationUtcOffsetMin: 0,
			metarObs,
			metarReceiptAtMs: AS_OF_MS - 60_000,
			forecast: {
				forecastHigh: 21,
				forecastSigma: 1.2,
				issuedAtMs: AS_OF_MS - HOUR_MS,
			},
			asOfMs: AS_OF_MS,
		};

		const brackets: Array<[number | null, number | null]> = [
			[null, 19],
			[20, 20],
			[21, 21],
			[22, 22],
			[23, null],
		];
		const probs = brackets.map(([lo, hi]) => {
			const res = evaluateWeatherMetarDistributionFairValue({
				...common,
				bracketMinInclusive: lo,
				bracketMaxInclusive: hi,
			});
			expect(res.ok).toBe(true);
			return res.ok ? res.pStar : -1;
		});
		expect(probs.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
		expect(probs[0]).toBe(0);
		expect(probs[1]).toBe(0);
		// Honest rewarm tail keeps post-peak lock strictly below 1.0.
		expect(probs[2] ?? 1).toBeLessThan(1);
		expect((probs[3] ?? 0) + (probs[4] ?? 0)).toBeGreaterThan(0);

		// SPECI-only -> insufficient_history; future obs -> future_observation_leak.
		expect(
			evaluateWeatherMetarDistributionFairValue({
				...common,
				bracketMinInclusive: 21,
				bracketMaxInclusive: 21,
				metarObs: [{ obsAtMs: AS_OF_MS - 60_000, tempC: 20, isSpeci: true }],
			}),
		).toMatchObject({ ok: false, reason: "insufficient_history" });
		expect(
			evaluateWeatherMetarDistributionFairValue({
				...common,
				bracketMinInclusive: 21,
				bracketMaxInclusive: 21,
				metarObs: [
					...metarObs,
					{ obsAtMs: AS_OF_MS + 1_000, tempC: 22, isSpeci: false },
				],
			}),
		).toMatchObject({ ok: false, reason: "future_observation_leak" });
		expect(
			evaluateWeatherMetarDistributionFairValue({
				...common,
				bracketMinInclusive: 21,
				bracketMaxInclusive: 21,
				metarReceiptAtMs: AS_OF_MS - 5 * HOUR_MS,
			}),
		).toMatchObject({ ok: false, reason: "stale_observation" });
	});

	it("evaluates NegRisk complete simplex sum-to-1 and cross-event date ladder with strict guards", () => {
		const legs = [
			{
				legId: "a",
				bestBid: 0.52,
				bestAsk: 0.56,
				bidSize: 60,
				askSize: 40,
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
		const simplexProbs = legs.map((leg) => {
			const res = evaluateNegRiskParityFairValue({
				structure: "complete_partition_simplex",
				completePartition: true,
				targetLegId: leg.legId,
				legs,
				asOfMs: AS_OF_MS,
			});
			expect(res.ok).toBe(true);
			return res.ok ? res.pStar : -1;
		});
		expect(simplexProbs.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);

		// Incomplete partition, thin depth, and timestamp skew refused.
		expect(
			evaluateNegRiskParityFairValue({
				structure: "complete_partition_simplex",
				completePartition: false,
				targetLegId: "a",
				legs,
				asOfMs: AS_OF_MS,
			}),
		).toMatchObject({ ok: false, reason: "incomplete_partition" });
		expect(
			evaluateNegRiskParityFairValue({
				structure: "complete_partition_simplex",
				completePartition: true,
				targetLegId: "a",
				legs: [{ ...legs[0], bidSize: 10 }, legs[1], legs[2]],
				asOfMs: AS_OF_MS,
			}),
		).toMatchObject({ ok: false, reason: "invalid_state" });
		expect(
			evaluateNegRiskParityFairValue({
				structure: "complete_partition_simplex",
				completePartition: true,
				targetLegId: "a",
				legs: [
					legs[0],
					{ ...legs[1], observedAtMs: AS_OF_MS - 25_000 },
					legs[2],
				],
				asOfMs: AS_OF_MS,
			}),
		).toMatchObject({ ok: false, reason: "stale_observation" });

		// Cross-event date ladder parity and clause guard.
		const ladderOk = evaluateNegRiskParityFairValue({
			structure: "cross_event_date_ladder",
			clauseVerified: true,
			binaryLeg: {
				legId: "bin",
				bestBid: 0.44,
				bestAsk: 0.46,
				bidSize: 50,
				askSize: 50,
				observedAtMs: AS_OF_MS - 1_000,
			},
			coveredBuckets: [
				{
					legId: "nr-1",
					bestBid: 0.2,
					bestAsk: 0.22,
					bidSize: 50,
					askSize: 50,
					observedAtMs: AS_OF_MS - 1_000,
				},
				{
					legId: "nr-2",
					bestBid: 0.29,
					bestAsk: 0.31,
					bidSize: 50,
					askSize: 50,
					observedAtMs: AS_OF_MS - 1_000,
				},
			],
			asOfMs: AS_OF_MS,
		});
		expect(ladderOk.ok).toBe(true);
		if (ladderOk.ok) {
			expect(ladderOk.diagnostics.sumBucketMids).toBeCloseTo(0.51, 5);
			expect(ladderOk.diagnostics.parityGap).toBeCloseTo(0.06, 5);
		}
		expect(
			evaluateNegRiskParityFairValue({
				structure: "cross_event_date_ladder",
				clauseVerified: false,
				binaryLeg: legs[0],
				coveredBuckets: [legs[1]],
				asOfMs: AS_OF_MS,
			}),
		).toMatchObject({ ok: false, reason: "unsupported_contract" });
	});
});
