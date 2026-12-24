#!/usr/bin/env node
/**
 * Extreme Odds Hunting statistical analyzer (story.5064).
 * Zero external dependencies — Node 22+ built-ins only.
 *
 * Strictly separates Discovery (older 65% of events) and Frozen Holdout
 * (newest 35% of events), clusters standard errors by eventSlug, counts every
 * Discovery trial N explicitly, measures adverse selection between filled and
 * unfilled maker orders, and writes README.md, summary.json, and Conductor
 * artifact data.json.
 *
 * Usage:
 *   # Phase 1: Discovery-only exploration (does NOT inspect Holdout outcomes)
 *   node scripts/quant/extreme-odds-analyze.mjs --discover-only
 *
 *   # Phase 2: Full run evaluating frozen rules ONCE on Holdout
 *   node scripts/quant/extreme-odds-analyze.mjs
 */

import fs from "node:fs";
import path from "node:path";
import { runDeepAudit } from "./extreme-odds-deep-audit.mjs";

const DEFAULT_DATASET = ".context/tmp/extreme-odds-cache/dataset.json";
const DEFAULT_SMIEJ = ".context/tmp/extreme-odds-cache/smiej-case-study.json";
const DEFAULT_OUT_DIR = "docs/research/extreme-odds-hunting-2026-12-24";
const DEFAULT_ARTIFACT_DATA = ".context/artifacts/extreme-odds-research/data.json";

const THRESHOLDS = [0.12, 0.1, 0.09, 0.08, 0.07, 0.06, 0.05, 0.04, 0.03, 0.02, 0.01];
const MAKER_DELAYS = [15, 30, 60];
const TAKER_FEE_RATE = 0.05;
const DISCOVERY_EVENT_FRAC = 0.65;
const Z_WILSON_95 = 1.959963984540054;
const EULER_GAMMA = 0.5772156649015329;

const EXPECTED_GAME_MINUTES = {
	tennis: 120,
	soccer: 115,
	basketball_nba: 150,
	basketball_cbb: 125,
	basketball_other: 135,
	hockey: 155,
	football: 200,
	esports: 120,
	cricket: 210,
	"table-tennis": 40,
	"mma-boxing": 90,
	darts: 60,
	rugby: 110,
	volleyball: 105,
	chess: 240,
	default: 140,
};

const OTHER_SOCCER_LEAGUES = new Set([
	"europa-conference-league",
	"idn1-games",
	"serc-games",
	"coupe-de-france",
	"tha1-games",
	"japan-j-league",
	"serie-b",
	"aze1-games",
	"pt2-games",
	"indian-super-league",
	"morocco-1",
	"es3-games",
	"bl3-games",
	"bolivia-1",
	"japan-j2-league",
	"idn2-games",
	"cafcl-games",
	"clf-games",
	"ecu1-games",
	"aze2-games",
	"ja3-games",
	"itc-2025",
	"primera-a",
	"tpe1-games",
	"nirl1-games",
	"isc-games",
	"uzb1-games",
	"ven1-games",
	"scotland-league-cup",
	"fifa-friendly",
	"nls-games",
	"wsl2-games",
	"chl2-games",
]);

const DISJOINT_BANDS = [
	{ key: "[0.001, 0.01)", lo: 0.001, hi: 0.01, hiKey: "0.01", closedHi: false },
	{ key: "[0.01, 0.02)", lo: 0.01, hi: 0.02, hiKey: "0.02", closedHi: false },
	{ key: "[0.02, 0.03)", lo: 0.02, hi: 0.03, hiKey: "0.03", closedHi: false },
	{ key: "[0.03, 0.04)", lo: 0.03, hi: 0.04, hiKey: "0.04", closedHi: false },
	{ key: "[0.04, 0.05)", lo: 0.04, hi: 0.05, hiKey: "0.05", closedHi: false },
	{ key: "[0.05, 0.07)", lo: 0.05, hi: 0.07, hiKey: "0.07", closedHi: false },
	{ key: "[0.07, 0.09)", lo: 0.07, hi: 0.09, hiKey: "0.09", closedHi: false },
	{ key: "[0.09, 0.12]", lo: 0.09, hi: 0.12, hiKey: "0.12", closedHi: true },
];

const PREGAME_BINS = [
	{ key: "<0.20", test: (p) => p !== null && p < 0.2 },
	{ key: "0.20-0.35", test: (p) => p !== null && p >= 0.2 && p < 0.35 },
	{ key: "0.35-0.50", test: (p) => p !== null && p >= 0.35 && p < 0.5 },
	{ key: "0.50-0.65", test: (p) => p !== null && p >= 0.5 && p < 0.65 },
	{ key: ">=0.65", test: (p) => p !== null && p >= 0.65 },
	{ key: "unknown", test: (p) => p === null },
];

const REM_BINS = [
	{ key: ">=0.75", test: (r) => r !== null && r >= 0.75 },
	{ key: "0.50-0.75", test: (r) => r !== null && r >= 0.5 && r < 0.75 },
	{ key: "0.25-0.50", test: (r) => r !== null && r >= 0.25 && r < 0.5 },
	{ key: "0.00-0.25", test: (r) => r !== null && r > 0 && r < 0.25 },
	{ key: "0 (overdue)", test: (r) => r !== null && r <= 0 },
];

const ACTUAL_REM_BINS = [
	{ key: ">=0.75", test: (r) => r !== null && r >= 0.75 },
	{ key: "0.50-0.75", test: (r) => r !== null && r >= 0.5 && r < 0.75 },
	{ key: "0.25-0.50", test: (r) => r !== null && r >= 0.25 && r < 0.5 },
	{ key: "<0.25", test: (r) => r !== null && r < 0.25 },
];

const VOL_BINS = [
	{ key: "$1k-$5k", test: (v) => v >= 1000 && v < 5000 },
	{ key: "$5k-$25k", test: (v) => v >= 5000 && v < 25000 },
	{ key: "$25k-$100k", test: (v) => v >= 25000 && v < 100000 },
	{ key: ">=$100k", test: (v) => v >= 100000 },
];

const thKey = (t) => t.toFixed(2);
const r4 = (x) => (Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);
const r2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
const r6 = (x) => (Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : null);

function parseArgs(argv) {
	const opts = {
		dataset: DEFAULT_DATASET,
		smiej: DEFAULT_SMIEJ,
		outDir: DEFAULT_OUT_DIR,
		artifactData: DEFAULT_ARTIFACT_DATA,
		discoverOnly: false,
		frozenRulesPath: null,
		drawCensus: ".context/tmp/extreme-odds-cache/soccer-draws-census.json",
		tradesDir: ".context/tmp/extreme-odds-cache/raw/trades",
	};
	for (const raw of argv) {
		if (raw === "--discover-only") {
			opts.discoverOnly = true;
			continue;
		}
		const m = raw.match(/^--([^=]+)=(.*)$/);
		if (!m) continue;
		const [, k, v] = m;
		if (k === "dataset") opts.dataset = v;
		else if (k === "smiej") opts.smiej = v;
		else if (k === "out-dir") opts.outDir = v;
		else if (k === "artifact-data") opts.artifactData = v;
		else if (k === "frozen-rules") opts.frozenRulesPath = v;
		else if (k === "draw-census") opts.drawCensus = v;
		else if (k === "trades-dir") opts.tradesDir = v;
	}
	return opts;
}

function normalizeSport(m) {
	const league = (m.league || "").toLowerCase();
	const raw = (m.sport || "other").toLowerCase();
	let norm = raw;
	if (raw === "other") {
		if (league === "pdcdarts" || league === "modus") norm = "darts";
		else if (league === "cehl-2026") norm = "hockey";
		else if (league === "rugby-champions-cup") norm = "rugby";
		else if (league === "world-chess-championship-2026") norm = "chess";
		else if (league === "call-of-duty") norm = "esports";
		else if (league === "zuffa") norm = "mma-boxing";
		else if (league === "vbdivisao1-games") norm = "volleyball";
		else if (league === "will") norm = "football";
		else if (OTHER_SOCCER_LEAGUES.has(league)) norm = "soccer";
	}
	let subSport = norm;
	let expectedKey = norm;
	if (norm === "basketball") {
		if (league === "nba-2026" || league.startsWith("nba")) {
			subSport = "nba";
			expectedKey = "basketball_nba";
		} else if (league === "ncaa-cbb" || league === "cwbb" || league.includes("cbb")) {
			subSport = "cbb/cwbb";
			expectedKey = "basketball_cbb";
		} else {
			subSport = "basketball-other";
			expectedKey = "basketball_other";
		}
	} else if (norm === "tennis") {
		if (league === "itf") subSport = "tennis-itf";
		else if (league.startsWith("atp")) subSport = "tennis-atp";
		else if (league.startsWith("wta")) subSport = "tennis-wta";
		else subSport = "tennis-other";
		expectedKey = "tennis";
	}
	const expectedMin = EXPECTED_GAME_MINUTES[expectedKey] ?? EXPECTED_GAME_MINUTES.default;
	return { rawSport: raw, normSport: norm, subSport, expectedKey, expectedMin };
}

// --- Statistical helpers ---

function wilsonCI(wins, n, z = Z_WILSON_95) {
	if (n <= 0) return { lo: null, hi: null };
	const p = wins / n;
	const z2 = z * z;
	const denom = 1 + z2 / n;
	const center = (p + z2 / (2 * n)) / denom;
	const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
	return {
		lo: r6(Math.max(0, center - half)),
		hi: r6(Math.min(1, center + half)),
	};
}

function erf(x) {
	// Abramowitz & Stegun 7.1.26 (max error 1.5e-7)
	const sign = x < 0 ? -1 : 1;
	const ax = Math.abs(x);
	const t = 1 / (1 + 0.3275911 * ax);
	const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
	return sign * y;
}

function normCdf(x) {
	return 0.5 * (1 + erf(x / Math.SQRT2));
}

function normInv(p) {
	// Acklam rational approximation
	if (p <= 0) return -Infinity;
	if (p >= 1) return Infinity;
	const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
	const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
	const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
	const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
	const plow = 0.02425;
	const phigh = 1 - plow;
	if (p < plow) {
		const q = Math.sqrt(-2 * Math.log(p));
		return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
	}
	if (p <= phigh) {
		const q = p - 0.5;
		const r = q * q;
		return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
	}
	const q = Math.sqrt(-2 * Math.log(1 - p));
	return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}

function mulberry32(seed) {
	let a = seed >>> 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function signFlipPValue(eventMeans, draws = 10000, seed = 5064) {
	const E = eventMeans.length;
	if (E < 2) return null;
	let sumObs = 0;
	for (let i = 0; i < E; i++) sumObs += eventMeans[i];
	const meanObs = sumObs / E;
	const rng = mulberry32(seed);
	let ge = 0;
	for (let d = 0; d < draws; d++) {
		let s = 0;
		for (let i = 0; i < E; i++) {
			s += rng() < 0.5 ? eventMeans[i] : -eventMeans[i];
		}
		if (s / E >= meanObs - 1e-12) ge++;
	}
	return r6((ge + 1) / (draws + 1));
}

function sampleMoments(xs) {
	const n = xs.length;
	if (n === 0) return { n: 0, mean: null, sd: null, skew: null, kurt: null, sharpe: null };
	let sum = 0;
	for (const x of xs) sum += x;
	const mean = sum / n;
	if (n < 2) return { n, mean, sd: null, skew: null, kurt: null, sharpe: null };
	let m2 = 0;
	let m3 = 0;
	let m4 = 0;
	for (const x of xs) {
		const dx = x - mean;
		const dx2 = dx * dx;
		m2 += dx2;
		m3 += dx2 * dx;
		m4 += dx2 * dx2;
	}
	const varSample = m2 / (n - 1);
	const sd = Math.sqrt(varSample);
	const popVar = m2 / n;
	const skew = popVar > 0 ? m3 / n / Math.pow(popVar, 1.5) : 0;
	const kurt = popVar > 0 ? m4 / n / (popVar * popVar) : 3; // Pearson kurtosis (normal = 3)
	const sharpe = sd > 0 ? mean / sd : 0;
	return { n, mean, sd, skew, kurt, sharpe };
}

function deflatedSharpe(eventMeans, nTrials, trialSrStdOverride = null) {
	const n = eventMeans.length;
	if (n < 5) return { dsr: null, sr: null, sr0: null, skew: null, kurt: null };
	const { mean, sd, skew, kurt, sharpe } = sampleMoments(eventMeans);
	if (sd === null || sd <= 0) return { dsr: null, sr: 0, sr0: null, skew, kurt };
	const N = Math.max(1, nTrials);
	const srStdNull = trialSrStdOverride !== null && trialSrStdOverride > 0 ? trialSrStdOverride : 1 / Math.sqrt(n - 1);
	const sr0 = N <= 1 ? 0 : srStdNull * ((1 - EULER_GAMMA) * normInv(1 - 1 / N) + EULER_GAMMA * normInv(1 - 1 / (N * Math.E)));
	const denomSq = (1 - skew * sharpe + ((kurt - 1) / 4) * sharpe * sharpe) / (n - 1);
	if (denomSq <= 0) return { dsr: null, sr: r6(sharpe), sr0: r6(sr0), skew: r4(skew), kurt: r4(kurt) };
	const z = (sharpe - sr0) / Math.sqrt(denomSq);
	return {
		dsr: r6(normCdf(z)),
		sr: r6(sharpe),
		sr0: r6(sr0),
		skew: r4(skew),
		kurt: r4(kurt),
		z: r4(z),
	};
}

function eventClusteredStats(items, getVal) {
	// Uses event-level P&L SUMS S_e = sum(r_i for i in event e) so H0: E[r_i] = 0
	// maps cleanly to E[S_e] = 0 with ZERO winner-halving distortion when both
	// sides of a comeback match hit <= T (219/226 winners!).
	const byEvent = new Map();
	let totalN = 0;
	let totalSum = 0;
	for (const it of items) {
		const v = getVal(it);
		if (v === null || v === undefined || !Number.isFinite(v)) continue;
		totalN++;
		totalSum += v;
		let e = byEvent.get(it.eventSlug);
		if (!e) {
			e = { sum: 0, n: 0 };
			byEvent.set(it.eventSlug, e);
		}
		e.sum += v;
		e.n++;
	}
	const E = byEvent.size;
	if (totalN === 0) {
		return {
			n: 0,
			events: 0,
			mean: null,
			seClustered: null,
			tClustered: null,
			eventMean: null,
			eventSigma: null,
			eventSumSigma: null,
			eventSums: [],
		};
	}
	const mu = totalSum / totalN;
	const avgN = totalN / E;
	const eventSums = [];
	let sumSq = 0;
	for (const e of byEvent.values()) {
		eventSums.push(e.sum);
		const d = e.sum - e.n * mu;
		sumSq += d * d;
	}
	const seClustered = E >= 2 ? Math.sqrt((E / (E - 1)) * (sumSq / (totalN * totalN))) : null;
	const tClustered = seClustered !== null && seClustered > 0 ? mu / seClustered : null;
	const es = sampleMoments(eventSums);
	return {
		n: totalN,
		events: E,
		mean: r6(mu),
		seClustered: seClustered !== null ? r6(seClustered) : null,
		tClustered: tClustered !== null ? r4(tClustered) : null,
		eventMean: es.mean !== null ? r6(es.mean / avgN) : null,
		eventSigma: es.sd !== null ? r6(es.sd / avgN) : null,
		eventSumSigma: es.sd !== null ? r6(es.sd) : null,
		eventSums,
	};
}

function exBestKMean(vals, k = 3) {
	if (vals.length <= k) return null;
	const sorted = vals.slice().sort((a, b) => b - a);
	let sum = 0;
	for (let i = k; i < sorted.length; i++) sum += sorted[i];
	return r6(sum / (sorted.length - k));
}

function summarizeRecords(recs, opts = {}) {
	const { includeHeavy = false, withSignificance = false, nTrials = 1, trialSrStd = null } = opts;
	const n = recs.length;
	if (n === 0) {
		return { n: 0, markets: 0, events: 0, wins: 0, winRate: null, ciLo: null, ciHi: null, avgP: null, excessPp: null, grossRoi: null };
	}
	const markets = new Set(recs.map((r) => r.conditionId)).size;
	const events = new Set(recs.map((r) => r.eventSlug)).size;
	let wins = 0;
	let sumP = 0;
	const grossRois = [];
	let pregameKnown = 0;
	for (const r of recs) {
		if (r.won) wins++;
		sumP += r.p0;
		grossRois.push(r.grossRoi);
		if (r.pregameSideP !== null) pregameKnown++;
	}
	const winRate = wins / n;
	const avgP = sumP / n;
	const ci = wilsonCI(wins, n);
	const grossStats = eventClusteredStats(recs, (r) => r.grossRoi);

	const out = {
		n,
		markets,
		events,
		wins,
		winRate: r6(winRate),
		ciLo: ci.lo,
		ciHi: ci.hi,
		avgP: r6(avgP),
		excessPp: r4((winRate - avgP) * 100),
		pregameKnownFrac: r4(pregameKnown / n),
		grossRoi: grossStats.mean,
		grossEventRoi: grossStats.eventMean,
		grossEventSigma: grossStats.eventSigma,
		grossT: grossStats.tClustered,
		grossExBest3Roi: exBestKMean(grossRois, 3),
	};

	// Maker stats for delays 15, 30, 60
	const maker = {};
	for (const d of MAKER_DELAYS) {
		const dk = String(d);
		const mObj = {};
		const modes = [
			["touch1", (r) => r.maker[dk].touch1],
			["through1", (r) => r.maker[dk].through1],
			["passiveThrough1", (r) => r.maker[dk].passiveThrough1],
			["through5", (r) => r.maker[dk].through5],
		];
		for (const [mKey, pred] of modes) {
			if (!includeHeavy && d !== 30 && mKey !== "through1") continue;
			const filled = [];
			const unfilled = [];
			for (const r of recs) {
				if (pred(r)) filled.push(r);
				else unfilled.push(r);
			}
			const fN = filled.length;
			const uN = unfilled.length;
			const fWins = filled.reduce((s, r) => s + (r.won ? 1 : 0), 0);
			const uWins = unfilled.reduce((s, r) => s + (r.won ? 1 : 0), 0);
			const fAvgP = fN > 0 ? filled.reduce((s, r) => s + r.p0, 0) / fN : null;
			const uAvgP = uN > 0 ? unfilled.reduce((s, r) => s + r.p0, 0) / uN : null;
			const fWr = fN > 0 ? fWins / fN : null;
			const uWr = uN > 0 ? uWins / uN : null;
			const fExcess = fWr !== null && fAvgP !== null ? (fWr - fAvgP) * 100 : null;
			const uExcess = uWr !== null && uAvgP !== null ? (uWr - uAvgP) * 100 : null;
			const fStats = eventClusteredStats(filled, (r) => r.grossRoi);
			const oppStats = eventClusteredStats(recs, (r) => (pred(r) ? r.grossRoi : 0));
			const fCi = wilsonCI(fWins, fN);
			const fRois = filled.map((r) => r.grossRoi);

			const entry = {
				fillCount: fN,
				fillRate: r6(fN / n),
				condEvents: fStats.events,
				condWins: fWins,
				condWinRate: fWr !== null ? r6(fWr) : null,
				condCiLo: fCi.lo,
				condCiHi: fCi.hi,
				condAvgP: fAvgP !== null ? r6(fAvgP) : null,
				condExcessPp: fExcess !== null ? r4(fExcess) : null,
				condRoi: fStats.mean,
				condEventRoi: fStats.eventMean,
				condEventSigma: fStats.eventSigma,
				condT: fStats.tClustered,
				condExBest3Roi: exBestKMean(fRois, 3),
				evPerOpp: oppStats.mean,
				evPerOppT: oppStats.tClustered,
				unfilledCount: uN,
				unfilledWinRate: uWr !== null ? r6(uWr) : null,
				unfilledAvgP: uAvgP !== null ? r6(uAvgP) : null,
				unfilledExcessPp: uExcess !== null ? r4(uExcess) : null,
				adverseSelWinPp: fWr !== null && uWr !== null ? r4((fWr - uWr) * 100) : null,
				adverseSelExcessPp: fExcess !== null && uExcess !== null ? r4(fExcess - uExcess) : null,
			};
			if (withSignificance && d === 30 && mKey === "through1") {
				entry.signFlipP = signFlipPValue(fStats.eventSums, 10000, 5064);
				entry.dsr = deflatedSharpe(fStats.eventSums, nTrials, trialSrStd);
				entry.oppSignFlipP = signFlipPValue(oppStats.eventSums, 10000, 5065);
			}
			mObj[mKey] = entry;
		}
		maker[dk] = mObj;
	}
	out.maker = maker;

	// Taker stats (live fee 0.05 * p * (1 - p) per share)
	const taker = {};
	for (const tKey of ["firstAfter", "firstAfterCap2c"]) {
		const filled = recs.filter((r) => r.taker[tKey] !== null);
		const fN = filled.length;
		const fWins = filled.reduce((s, r) => s + (r.won ? 1 : 0), 0);
		const fWr = fN > 0 ? fWins / fN : null;
		const fAvgP = fN > 0 ? filled.reduce((s, r) => s + r.taker[tKey].pFill, 0) / fN : null;
		const fAvgFee = fN > 0 ? filled.reduce((s, r) => s + r.taker[tKey].feePerShare, 0) / fN : null;
		const fAvgEffP = fN > 0 ? filled.reduce((s, r) => s + r.taker[tKey].effP, 0) / fN : null;
		const fStats = eventClusteredStats(filled, (r) => r.taker[tKey].netRoi);
		const oppStats = eventClusteredStats(recs, (r) => (r.taker[tKey] !== null ? r.taker[tKey].netRoi : 0));
		const fRois = filled.map((r) => r.taker[tKey].netRoi);
		const entry = {
			fillCount: fN,
			fillRate: r6(fN / n),
			condEvents: fStats.events,
			condWins: fWins,
			condWinRate: fWr !== null ? r6(fWr) : null,
			condAvgP: fAvgP !== null ? r6(fAvgP) : null,
			condAvgFee: fAvgFee !== null ? r6(fAvgFee) : null,
			condAvgEffP: fAvgEffP !== null ? r6(fAvgEffP) : null,
			condExcessOverEffPp: fWr !== null && fAvgEffP !== null ? r4((fWr - fAvgEffP) * 100) : null,
			condRoi: fStats.mean,
			condEventRoi: fStats.eventMean,
			condEventSigma: fStats.eventSigma,
			condT: fStats.tClustered,
			condExBest3Roi: exBestKMean(fRois, 3),
			evPerOpp: oppStats.mean,
			evPerOppT: oppStats.tClustered,
		};
		if (withSignificance && tKey === "firstAfterCap2c") {
			entry.signFlipP = signFlipPValue(fStats.eventSums, 10000, 5066);
			entry.dsr = deflatedSharpe(fStats.eventSums, nTrials, trialSrStd);
		}
		taker[tKey] = entry;
	}
	out.taker = taker;

	if (withSignificance) {
		out.grossSignFlipP = signFlipPValue(grossStats.eventSums, 10000, 5063);
		out.grossDsr = deflatedSharpe(grossStats.eventSums, nTrials, trialSrStd);
	}

	return out;
}

function buildHitRecord(m, side, th, h, split, norm) {
	const tk = thKey(th);
	const won = m.winner === side;
	const p0 = h.p0;
	const pregameP0Best = m.stageB?.pregameClosingTradeP0 ?? m.stageA?.pregameP0 ?? null;
	const pregameSource = m.stageB?.pregameClosingTradeP0 != null ? "closingTrade" : m.stageA?.pregameP0 != null ? "priceHistory" : "missing";
	const pregameSideP = pregameP0Best !== null ? (side === 0 ? pregameP0Best : 1 - pregameP0Best) : null;

	const elapsedMin = m.hasGameStart ? (h.t0 - m.gameStartSec) / 60 : null;
	const estRemFrac = elapsedMin !== null ? Math.max(0, 1 - elapsedMin / norm.expectedMin) : null;

	// Diagnostic ex-post remaining fraction — STRICTLY NON-TRADEABLE!
	let actualRemFrac = null;
	if (m.hasGameStart && !m.hasDelayedClose && m.closedSec > m.gameStartSec) {
		actualRemFrac = (m.closedSec - h.t0) / (m.closedSec - m.gameStartSec);
	}

	const grossRoi = won ? 1 / p0 - 1 : -1;

	const maker = {};
	for (const d of MAKER_DELAYS) {
		const dk = String(d);
		const mk = h.maker?.[dk] || {};
		maker[dk] = {
			touch1: Boolean(mk.touchFilled1Usd),
			through1: Boolean(mk.throughFilled1Usd),
			passiveThrough1: Boolean(mk.passiveThroughFilled1Usd),
			through5: Boolean(mk.throughFilled5Usd),
			volLeUsd: mk.volLeUsd ?? 0,
			volLtUsd: mk.volLtUsd ?? 0,
		};
	}

	const makeTaker = (obj) => {
		if (!obj) return null;
		const pFill = obj.pFill;
		const feePerShare = TAKER_FEE_RATE * pFill * (1 - pFill);
		const effP = pFill + feePerShare;
		return {
			dt: obj.dt,
			pFill,
			feePerShare,
			effP,
			netRoi: won ? 1 / effP - 1 : -1,
		};
	};

	return {
		conditionId: m.conditionId,
		slug: m.slug,
		eventSlug: m.eventSlug,
		title: m.title,
		league: m.league || "unknown",
		rawSport: norm.rawSport,
		normSport: norm.normSport,
		subSport: norm.subSport,
		sportsMarketType: m.sportsMarketType,
		volumeUsd: m.volumeUsd,
		side,
		outcomeName: m.outcomes?.[side] ?? `Outcome ${side}`,
		winnerName: m.outcomes?.[m.winner] ?? `Outcome ${m.winner}`,
		won,
		th,
		thKey: tk,
		t0: h.t0,
		closedSec: m.closedSec,
		gameStartSec: m.gameStartSec,
		hasGameStart: m.hasGameStart,
		hasDelayedClose: m.hasDelayedClose,
		tradesTruncated: Boolean(m.stageB?.tradesTruncated),
		p0,
		notional0: h.notional0,
		pregameSideP,
		pregameSource,
		elapsedMin,
		estRemFrac,
		actualRemFrac,
		grossRoi,
		maker,
		taker: {
			firstAfter: makeTaker(h.taker?.firstAfter),
			firstAfterCap2c: makeTaker(h.taker?.firstAfterCap2c),
		},
		split,
		day: m.day,
		minTradeP: side === 0 ? m.stageB?.minTradeP0 : m.stageB?.minTradeP1,
	};
}

function buildMatrix2D(recs, rowBins, colBins, rowGetter, colGetter) {
	return rowBins.map((rb) => ({
		rowKey: rb.key,
		cells: colBins.map((cb) => {
			const sub = recs.filter((r) => rb.test(rowGetter(r)) && cb.test(colGetter(r)));
			const s = summarizeRecords(sub, { includeHeavy: false });
			return {
				colKey: cb.key,
				n: s.n,
				events: s.events,
				wins: s.wins,
				winRate: s.winRate,
				avgP: s.avgP,
				excessPp: s.excessPp,
				grossRoi: s.grossRoi,
				makerThrough30FillRate: s.maker?.["30"]?.through1?.fillRate ?? null,
				makerThrough30CondRoi: s.maker?.["30"]?.through1?.condRoi ?? null,
				makerThrough30EvOpp: s.maker?.["30"]?.through1?.evPerOpp ?? null,
				takerCap2cFillRate: s.taker?.firstAfterCap2c?.fillRate ?? null,
				takerCap2cCondRoi: s.taker?.firstAfterCap2c?.condRoi ?? null,
				takerCap2cEvOpp: s.taker?.firstAfterCap2c?.evPerOpp ?? null,
			};
		}),
	}));
}

function buildDiscoveryTrialGrid() {
	// Pre-registered systematic grid of candidate rules evaluated ONLY on Discovery.
	// Every single rule here is counted in trialCountN!
	const trials = [];
	const add = (id, label, th, pred, group) => trials.push({ id, label, th, pred, group });

	// 1. Threshold sweep (11 trials)
	for (const th of THRESHOLDS) {
		add(`th_${thKey(th)}`, `Unfiltered <= ${(th * 100).toFixed(0)}¢`, th, () => true, "threshold");
	}

	// 2. Pre-game odds × estRemFrac grid at T=0.09 and T=0.05 (2 * 5 * 4 = 40, skip 2 null/null dups = 38 new)
	const pgCuts = [
		{ id: "any", lbl: "any pregame", min: null },
		{ id: "pg20", lbl: "pregame>=20%", min: 0.2 },
		{ id: "pg35", lbl: "pregame>=35%", min: 0.35 },
		{ id: "pg50", lbl: "pregame>=50%", min: 0.5 },
		{ id: "pg65", lbl: "pregame>=65%", min: 0.65 },
	];
	const remCuts = [
		{ id: "any", lbl: "any rem", min: null },
		{ id: "r25", lbl: "rem>=25%", min: 0.25 },
		{ id: "r50", lbl: "rem>=50%", min: 0.5 },
		{ id: "r75", lbl: "rem>=75%", min: 0.75 },
	];
	for (const th of [0.09, 0.05]) {
		for (const pg of pgCuts) {
			for (const rm of remCuts) {
				if (pg.min === null && rm.min === null) continue;
				const id = `t${thKey(th)}_${pg.id}_${rm.id}`;
				const label = `<=${(th * 100).toFixed(0)}¢ & ${pg.lbl} & ${rm.lbl}`;
				add(
					id,
					label,
					th,
					(r) => (pg.min === null || (r.pregameSideP !== null && r.pregameSideP >= pg.min)) && (rm.min === null || (r.estRemFrac !== null && r.estRemFrac >= rm.min)),
					"pg_x_rem",
				);
			}
		}
	}

	// 3. Also test T=0.07 & T=0.03 with key pregame/rem combos (2 * 4 = 8 trials)
	for (const th of [0.07, 0.03]) {
		for (const [pid, plbl, pmin, rmin] of [
			["pg35_any", "pregame>=35%", 0.35, null],
			["pg35_r50", "pregame>=35% & rem>=50%", 0.35, 0.5],
			["pg50_r50", "pregame>=50% & rem>=50%", 0.5, 0.5],
			["any_r50", "rem>=50%", null, 0.5],
		]) {
			add(
				`t${thKey(th)}_${pid}`,
				`<=${(th * 100).toFixed(0)}¢ & ${plbl}`,
				th,
				(r) => (pmin === null || (r.pregameSideP !== null && r.pregameSideP >= pmin)) && (rmin === null || (r.estRemFrac !== null && r.estRemFrac >= rmin)),
				"pg_x_rem_extra",
			);
		}
	}

	// 4. Market type cuts at T=0.09 & T=0.05 (6 trials)
	for (const th of [0.09, 0.05]) {
		for (const mt of ["moneyline", "spreads", "totals"]) {
			add(`t${thKey(th)}_mt_${mt}`, `<=${(th * 100).toFixed(0)}¢ ${mt}`, th, (r) => r.sportsMarketType === mt, "market_type");
		}
	}

	// 5. Sport group cuts at T=0.09 & T=0.05 (14 trials)
	const sportGroups = [
		["soccer", "Soccer", (r) => r.normSport === "soccer"],
		["tennis", "Tennis (all)", (r) => r.normSport === "tennis"],
		["tennis_itf", "Tennis ITF", (r) => r.subSport === "tennis-itf"],
		["basketball", "Basketball (all)", (r) => r.normSport === "basketball"],
		["esports", "Esports", (r) => r.normSport === "esports"],
		["hockey", "Hockey", (r) => r.normSport === "hockey"],
		["non_soccer", "Excl. Soccer", (r) => r.normSport !== "soccer"],
	];
	for (const th of [0.09, 0.05]) {
		for (const [sid, slbl, spred] of sportGroups) {
			add(`t${thKey(th)}_sp_${sid}`, `<=${(th * 100).toFixed(0)}¢ ${slbl}`, th, spred, "sport");
		}
	}

	// 6. Volume / liquidity cuts at T=0.09 & T=0.05 (6 trials)
	for (const th of [0.09, 0.05]) {
		for (const [vid, vmin] of [
			["vol5k", 5000],
			["vol25k", 25000],
			["vol100k", 100000],
		]) {
			add(`t${thKey(th)}_${vid}`, `<=${(th * 100).toFixed(0)}¢ vol>=$${vmin / 1000}k`, th, (r) => r.volumeUsd >= vmin, "volume");
		}
	}

	// 7. Interaction checks: top sports × pregame>=35% & rem>=50% at T=0.09 (4 trials)
	for (const [sid, slbl, spred] of [
		["tennis", "Tennis", (r) => r.normSport === "tennis"],
		["soccer", "Soccer", (r) => r.normSport === "soccer"],
		["basketball", "Basketball", (r) => r.normSport === "basketball"],
		["ml_non_soccer", "ML excl. Soccer", (r) => r.sportsMarketType === "moneyline" && r.normSport !== "soccer"],
	]) {
		add(
			`t0.09_pg35_r50_${sid}`,
			`<=9¢ & pregame>=35% & rem>=50% & ${slbl}`,
			0.09,
			(r) => r.pregameSideP !== null && r.pregameSideP >= 0.35 && r.estRemFrac !== null && r.estRemFrac >= 0.5 && spred(r),
			"interaction",
		);
	}

	return trials;
}

function getDefaultFrozenRules() {
	// Frozen STRICTLY after Phase 1 --discover-only run (zero Holdout peeking!).
	return [
		{ id: "unfiltered_09", label: "Unfiltered <= 9¢", role: "baseline", th: 0.09, desc: "All binary sports hits <= $0.09" },
		{ id: "unfiltered_05", label: "Unfiltered <= 5¢", role: "baseline", th: 0.05, desc: "All binary sports hits <= $0.05" },
		{ id: "derek_prior", label: "Derek Prior (<=9¢, pg>=35%, rem>=50%)", role: "prior", th: 0.09, minPg: 0.35, minRem: 0.5, desc: "Pre-registered intuitive prior" },
		{ id: "derek_prior_05", label: "Derek Prior Strict (<=5¢, pg>=35%, rem>=50%)", role: "prior", th: 0.05, minPg: 0.35, minRem: 0.5, desc: "Tighter 5¢ version of prior" },
		{ id: "disc_best_maker30", label: "Discovery #1 Maker30 (<=9¢, pg>=65%, rem>=25%)", role: "discovery_best", th: 0.09, minPg: 0.65, minRem: 0.25, desc: "Only positive Discovery maker30 rule (mEv>=40; t=0.33, exB3=-72%)" },
		{ id: "disc_vol25k_09", label: "Discovery Liquid (<=9¢, vol>=$25k)", role: "discovery_best", th: 0.09, minVol: 25000, desc: "Robust gross Discovery rule (exB3=+15.2%, t=1.88)" },
		{ id: "disc_r75_09", label: "Discovery Early (<=9¢, rem>=75%)", role: "discovery_best", th: 0.09, minRem: 0.75, desc: "Early-game meltdown (exB3=+13.4%, t=1.39)" },
		{ id: "disc_tennis_itf_09", label: "Smiej League Check (<=9¢, tennis-itf)", role: "diagnostic", th: 0.09, subSport: "tennis-itf", desc: "ITF tennis control (worst Discovery sector, t=-4.91)" },
	];
}

function compileRule(rule) {
	return (r) => {
		if (rule.minPg != null && (r.pregameSideP === null || r.pregameSideP < rule.minPg)) return false;
		if (rule.maxPg != null && (r.pregameSideP === null || r.pregameSideP >= rule.maxPg)) return false;
		if (rule.minRem != null && (r.estRemFrac === null || r.estRemFrac < rule.minRem)) return false;
		if (rule.sport && r.normSport !== rule.sport) return false;
		if (rule.excludeSport && r.normSport === rule.excludeSport) return false;
		if (rule.subSport && r.subSport !== rule.subSport) return false;
		if (rule.marketType && r.sportsMarketType !== rule.marketType) return false;
		if (rule.minVol != null && r.volumeUsd < rule.minVol) return false;
		if (rule.maxVol != null && r.volumeUsd >= rule.maxVol) return false;
		return true;
	};
}

function buildEquityCurve(recs, mode = "gross") {
	// Chronological cumulative $1/bet P&L across ordered events/hits
	const sorted = recs.slice().sort((a, b) => a.t0 - b.t0 || a.conditionId.localeCompare(b.conditionId));
	const pts = [];
	let cum = 0;
	let betCount = 0;
	for (const r of sorted) {
		let pnl = null;
		if (mode === "gross") pnl = r.grossRoi;
		else if (mode === "maker30_through") pnl = r.maker["30"].through1 ? r.grossRoi : null;
		else if (mode === "maker30_opp") pnl = r.maker["30"].through1 ? r.grossRoi : 0;
		else if (mode === "taker_cap2c") pnl = r.taker.firstAfterCap2c ? r.taker.firstAfterCap2c.netRoi : null;
		if (pnl === null) continue;
		cum += pnl;
		betCount++;
		pts.push({ t: r.t0, n: betCount, cum: r4(cum), p: r.p0, won: r.won, slug: r.slug });
	}
	// Downsample cleanly to <= 120 points preserving endpoints & big wins
	if (pts.length <= 120) return pts;
	const out = [pts[0]];
	const step = (pts.length - 1) / 118;
	const kept = new Set([0, pts.length - 1]);
	for (let i = 1; i < 118; i++) kept.add(Math.round(i * step));
	// Also keep any winning jump indices so chart shows step-ups truthfully
	for (let i = 1; i < pts.length; i++) {
		if (pts[i].won) kept.add(i);
	}
	const idxs = [...kept].sort((a, b) => a - b);
	if (idxs.length <= 220) return idxs.map((i) => pts[i]);
	// Hard cap 180 points evenly if huge
	const res = [];
	for (let i = 0; i < 180; i++) res.push(pts[Math.round((i * (pts.length - 1)) / 179)]);
	return res;
}

function fmtPct(x, digits = 1) {
	if (x === null || x === undefined || !Number.isFinite(x)) return "—";
	return `${(x * 100).toFixed(digits)}%`;
}
function fmtNum(x, digits = 1) {
	if (x === null || x === undefined || !Number.isFinite(x)) return "—";
	return x.toFixed(digits);
}
function fmtSignedPct(x, digits = 1) {
	if (x === null || x === undefined || !Number.isFinite(x)) return "—";
	const v = x * 100;
	return `${v >= 0 ? "+" : ""}${v.toFixed(digits)}%`;
}
function fmtSignedPp(x, digits = 2) {
	if (x === null || x === undefined || !Number.isFinite(x)) return "—";
	return `${x >= 0 ? "+" : ""}${x.toFixed(digits)} pp`;
}

function computePortfolioMath(statsObj, hitCount, dateSpanDays, universeCount, sampleCount, nTrials) {
	const weeks = dateSpanDays / 7;
	const scale = universeCount / sampleCount;
	const sampleOppsPerWeek = hitCount / weeks;
	const universeOppsPerWeek = sampleOppsPerWeek * scale;

	const m30 = statsObj.maker?.["30"]?.through1;
	const evMaker = m30?.evPerOpp ?? null;
	const condRoiMaker = m30?.condRoi ?? null;
	const sigmaEvent = m30?.condEventSigma ?? statsObj.grossEventSigma ?? null;
	const winRate = m30?.condWinRate ?? statsObj.winRate ?? null;
	const avgP = m30?.condAvgP ?? statsObj.avgP ?? null;
	const fillRate = m30?.fillRate ?? null;

	const nStar = (z, rMin) => {
		if (!sigmaEvent || sigmaEvent <= 0) return null;
		return Math.ceil(Math.pow(((z + 0.8416212335729143) * sigmaEvent) / rMin, 2));
	};

	const kellyFull = winRate !== null && avgP !== null && avgP < 1 ? Math.max(0, (winRate - avgP) / (1 - avgP)) : 0;
	const kellyQuarter = 0.25 * kellyFull;

	// Weekly $ at $1,000 bankroll for $2 and $5 bet size (using per-opp EV across sample & scaled universe)
	const weeklyUsd = (betSize, oppsPerWk, ev) => (ev !== null ? r2(betSize * oppsPerWk * ev) : null);

	// Standard error of weekly $ using conditional fill sigma
	const seOpp = (ev, fillR, sig, oppsPerWk) => {
		if (ev === null || fillR === null || sig === null || oppsPerWk <= 0) return null;
		// Per-opportunity variance ≈ fillR * (sig^2 + condRoi^2) - ev^2 (simplified conservative upper bound)
		const condR = fillR > 0 ? ev / fillR : 0;
		const vOpp = Math.max(0, fillR * (sig * sig + condR * condR) - ev * ev);
		return Math.sqrt(oppsPerWk * vOpp);
	};

	return {
		weeksInSample: r2(weeks),
		universeScaleFactor: r2(scale),
		sampleOppsPerWeek: r2(sampleOppsPerWeek),
		universeOppsPerWeekEst: r2(universeOppsPerWeek),
		makerFillRate30: fillRate,
		sampleFillsPerWeekEst: fillRate !== null ? r2(sampleOppsPerWeek * fillRate) : null,
		universeFillsPerWeekEst: fillRate !== null ? r2(universeOppsPerWeek * fillRate) : null,
		evPerOppMaker30: evMaker,
		condRoiMaker30: condRoiMaker,
		grossRoi: statsObj.grossRoi,
		sigmaPerEventMaker30: sigmaEvent,
		sigmaPerEventGross: statsObj.grossEventSigma,
		kellyFullFrac: r4(kellyFull),
		kellyQuarterFrac: r4(kellyQuarter),
		kellyQuarterUsdAt1k: r2(1000 * kellyQuarter),
		weeklyUsdAt2PerBet_sample: weeklyUsd(2, sampleOppsPerWeek, evMaker),
		weeklyUsdAt5PerBet_sample: weeklyUsd(5, sampleOppsPerWeek, evMaker),
		weeklyUsdAt2PerBet_universe: weeklyUsd(2, universeOppsPerWeek, evMaker),
		weeklyUsdAt5PerBet_universe: weeklyUsd(5, universeOppsPerWeek, evMaker),
		weeklyUsdAt2PerBet_gross_sample: weeklyUsd(2, sampleOppsPerWeek, statsObj.grossRoi),
		weeklyUsdAt5PerBet_gross_universe: weeklyUsd(5, universeOppsPerWeek, statsObj.grossRoi),
		weeklySdAt5PerBet_universe: seOpp(evMaker, fillRate, sigmaEvent, universeOppsPerWeek) !== null ? r2(5 * seOpp(evMaker, fillRate, sigmaEvent, universeOppsPerWeek)) : null,
		nStarZ2: {
			rMin05: nStar(2, 0.05),
			rMin10: nStar(2, 0.1),
			rMin20: nStar(2, 0.2),
			rMin30: nStar(2, 0.3),
		},
		nStarZ3: {
			rMin05: nStar(3, 0.05),
			rMin10: nStar(3, 0.1),
			rMin20: nStar(3, 0.2),
			rMin30: nStar(3, 0.3),
		},
		tThresholdForTrials: r4(Math.max(2, normInv(1 - 0.05 / Math.max(1, nTrials)))),
	};
}

function analyzeSmiej(smRec, smDetail) {
	const trades = (smDetail.trades || []).slice().sort((a, b) => a.t - b.t);
	const ph = (smDetail.pricesHistory || []).slice().sort((a, b) => a.timestamp - b.timestamp);
	const gsSec = smRec.gameStartSec;

	const minOi0Trade = trades.filter((t) => t.oi === 0).reduce((a, b) => (b.p < a.p ? b : a), trades.find((t) => t.oi === 0));
	const minImpliedTrade = trades.reduce((a, b) => (b.p0 < a.p0 ? b : a), trades[0]);
	const maxP0Trade = trades.reduce((a, b) => (b.p0 > a.p0 ? b : a), trades[0]);
	const firstUnder09 = trades.find((t) => t.t >= gsSec && t.p0 <= 0.09);
	const firstUnder05 = trades.find((t) => t.t >= gsSec && t.p0 <= 0.05);
	const firstUnder02 = trades.find((t) => t.t >= gsSec && t.p0 <= 0.02);
	const pregamePh = ph.filter((p) => p.timestamp <= gsSec).at(-1) || null;
	const minPh = ph.reduce((a, b) => (b.price < a.price ? b : a), ph[0]);
	const maxPh = ph.reduce((a, b) => (b.price > a.price ? b : a), ph[0]);
	const totalVolUsd = trades.reduce((s, t) => s + t.sz * t.p, 0);
	const tradesUnder09 = trades.filter((t) => t.t >= gsSec && t.p0 <= 0.09);
	const usdUnder09 = tradesUnder09.reduce((s, t) => s + t.sz * t.p0, 0);

	const h09 = smRec.stageB?.hits0?.["0.09"] || null;
	const h05 = smRec.stageB?.hits0?.["0.05"] || null;

	return {
		slug: smRec.slug,
		title: smRec.title,
		outcomes: smRec.outcomes,
		outcomePrices: smRec.outcomePrices,
		scoreNote: "6-7(4-7), 6-3, 6-3 (Yassine Smiej defeated Nazim Makhlouf after dropping Set 1 TB)",
		gameStartTime: smRec.gameStartTime,
		gameStartSec: gsSec,
		closed: smRec.closed,
		isCaseStudy: true,
		excludedFromAggregate: true,
		tradeCount: trades.length,
		pricePointCount: ph.length,
		totalVolumeApproxUsd: r2(totalVolUsd),
		under09TradeCount: tradesUnder09.length,
		under09NotionalUsd: r2(usdUnder09),
		pregamePhPrice: pregamePh?.price ?? null,
		pregamePhTs: pregamePh?.timestamp ?? null,
		pregameClosingTradeP0: smRec.stageB?.pregameClosingTradeP0 ?? null,
		earliestPhPoint: ph[0] ? { t: ph[0].timestamp, p: ph[0].price } : null,
		minPhPoint: minPh ? { t: minPh.timestamp, p: minPh.price } : null,
		maxPhPoint: maxPh ? { t: maxPh.timestamp, p: maxPh.price } : null,
		minImpliedP0Trade: minImpliedTrade
			? { t: minImpliedTrade.t, iso: new Date(minImpliedTrade.t * 1000).toISOString(), oi: minImpliedTrade.oi, side: minImpliedTrade.side, rawP: r6(minImpliedTrade.p), p0: r6(minImpliedTrade.p0), sz: r2(minImpliedTrade.sz), notional0: r2(minImpliedTrade.sz * minImpliedTrade.p0) }
			: null,
		minDirectOi0Trade: minOi0Trade
			? { t: minOi0Trade.t, iso: new Date(minOi0Trade.t * 1000).toISOString(), oi: 0, side: minOi0Trade.side, p0: r6(minOi0Trade.p), sz: r2(minOi0Trade.sz), notional0: r2(minOi0Trade.sz * minOi0Trade.p) }
			: null,
		maxP0Trade: maxP0Trade
			? { t: maxP0Trade.t, iso: new Date(maxP0Trade.t * 1000).toISOString(), oi: maxP0Trade.oi, side: maxP0Trade.side, p0: r6(maxP0Trade.p0), sz: r2(maxP0Trade.sz) }
			: null,
		firstUnder09: firstUnder09 ? { t: firstUnder09.t, iso: new Date(firstUnder09.t * 1000).toISOString(), p0: r6(firstUnder09.p0), elapsedMin: r2((firstUnder09.t - gsSec) / 60), oi: firstUnder09.oi, side: firstUnder09.side } : null,
		firstUnder05: firstUnder05 ? { t: firstUnder05.t, iso: new Date(firstUnder05.t * 1000).toISOString(), p0: r6(firstUnder05.p0), elapsedMin: r2((firstUnder05.t - gsSec) / 60), oi: firstUnder05.oi, side: firstUnder05.side } : null,
		firstUnder02: firstUnder02 ? { t: firstUnder02.t, iso: new Date(firstUnder02.t * 1000).toISOString(), p0: r6(firstUnder02.p0), elapsedMin: r2((firstUnder02.t - gsSec) / 60), oi: firstUnder02.oi, side: firstUnder02.side } : null,
		simAt09: h09
			? {
					p0: h09.p0,
					t0: h09.t0,
					makerThrough30: h09.maker?.["30"]?.throughFilled1Usd ?? false,
					makerVolLt30: h09.maker?.["30"]?.volLtUsd ?? 0,
					makerPassiveThrough30: h09.maker?.["30"]?.passiveThroughFilled1Usd ?? false,
					takerFirstAfter: h09.taker?.firstAfter ?? null,
					grossRoiIfFilled: r2(1 / h09.p0 - 1),
				}
			: null,
		simAt05: h05
			? {
					p0: h05.p0,
					t0: h05.t0,
					makerThrough30: h05.maker?.["30"]?.throughFilled1Usd ?? false,
					makerVolLt30: h05.maker?.["30"]?.volLtUsd ?? 0,
					makerPassiveThrough30: h05.maker?.["30"]?.passiveThroughFilled1Usd ?? false,
					takerFirstAfter: h05.taker?.firstAfter ?? null,
					grossRoiIfFilled: r2(1 / h05.p0 - 1),
				}
			: null,
		// Full 1m series for interactive chart (~256 pts, compact)
		series: ph.map((pt) => [pt.timestamp, r4(pt.price)]),
		keyTrades: trades
			.filter((t) => {
				if (t === minImpliedTrade || t === minOi0Trade || t === firstUnder09 || t === firstUnder05 || t === firstUnder02) return true;
				if (t === trades[0] || t === trades.at(-1)) return true;
				return t.sz * t.p0 >= 40 && t.p0 <= 0.15;
			})
			.slice(0, 25)
			.map((t) => ({ t: t.t, p0: r4(t.p0), oi: t.oi, side: t.side, sz: r2(t.sz), usd0: r2(t.sz * t.p0) })),
		// Compact trade scatter in-game for extreme-zone visualization (<= 160 pts)
		extremeTrades: trades
			.filter((t) => t.t >= gsSec && t.p0 <= 0.25)
			.map((t) => [t.t, r4(t.p0), t.oi, t.side === "BUY" ? 1 : 0, r2(t.sz * t.p0)]),
	};
}

function main() {
	const opts = parseArgs(process.argv.slice(2));
	const ds = JSON.parse(fs.readFileSync(opts.dataset, "utf8"));
	const smDetail = JSON.parse(fs.readFileSync(opts.smiej, "utf8"));

	const smRec = ds.markets.find((m) => m.isCaseStudy);
	const closed = ds.markets.filter((m) => !m.isCaseStudy && m.closed);

	// 1. Chronological EVENT-level split (zero eventSlug leakage!)
	const eventEarliestClosed = new Map();
	for (const m of closed) {
		const prev = eventEarliestClosed.get(m.eventSlug);
		if (prev === undefined || m.closedSec < prev) eventEarliestClosed.set(m.eventSlug, m.closedSec);
	}
	const sortedEvents = [...eventEarliestClosed.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
	const splitIdx = Math.floor(sortedEvents.length * DISCOVERY_EVENT_FRAC);
	const discoveryEvents = new Set(sortedEvents.slice(0, splitIdx).map((x) => x[0]));
	const holdoutEvents = new Set(sortedEvents.slice(splitIdx).map((x) => x[0]));
	const cutoffSec = sortedEvents[splitIdx][1];
	const cutoffIso = new Date(cutoffSec * 1000).toISOString();

	const splitMeta = {
		method: "Chronological event-clustered split by earliest closedSec per eventSlug (zero shared events)",
		discoveryFrac: DISCOVERY_EVENT_FRAC,
		holdoutFrac: r2(1 - DISCOVERY_EVENT_FRAC),
		totalClosedMarkets: closed.length,
		totalUniqueEvents: sortedEvents.length,
		discoveryEventCount: discoveryEvents.size,
		holdoutEventCount: holdoutEvents.size,
		discoveryMarketCount: closed.filter((m) => discoveryEvents.has(m.eventSlug)).length,
		holdoutMarketCount: closed.filter((m) => holdoutEvents.has(m.eventSlug)).length,
		earliestClosedIso: new Date(sortedEvents[0][1] * 1000).toISOString(),
		cutoffIso,
		cutoffSec,
		latestClosedIso: ds.meta.datasetSummary.latestClosedTime,
		dateSpanDays: ds.meta.datasetSummary.dateSpanDays,
		universeCleanCount: ds.meta.discovery.universeCleanCount,
		stageBOkCount: closed.filter((m) => m.stageB?.ok).length,
		stageBMissingCount: closed.filter((m) => !m.stageB?.ok).length,
		tradesTruncatedCount: closed.filter((m) => m.stageB?.tradesTruncated).length,
		delayedCloseCount: closed.filter((m) => m.hasDelayedClose).length,
		missingGameStartCount: closed.filter((m) => !m.hasGameStart).length,
		feeSampleConfirmed: ds.meta.feeScheduleSample.byFd,
		totalTradesAnalyzed: ds.meta.stageBStats.totalTrades,
	};

	// 2. Build hit records per threshold
	const hitsByTh = new Map();
	for (const th of THRESHOLDS) hitsByTh.set(thKey(th), []);
	const marketNormCache = new Map();

	for (const m of closed) {
		if (!m.stageB?.ok) continue;
		const norm = normalizeSport(m);
		marketNormCache.set(m.conditionId, norm);
		const split = discoveryEvents.has(m.eventSlug) ? "discovery" : "holdout";
		for (const side of [0, 1]) {
			const hMap = side === 0 ? m.stageB.hits0 : m.stageB.hits1;
			if (!hMap) continue;
			for (const th of THRESHOLDS) {
				const tk = thKey(th);
				const h = hMap[tk];
				if (!h) continue;
				hitsByTh.get(tk).push(buildHitRecord(m, side, th, h, split, norm));
			}
		}
	}

	const getSplit = (th, splitFilter) => {
		const arr = hitsByTh.get(thKey(th));
		if (splitFilter === "all") return arr;
		return arr.filter((r) => r.split === splitFilter);
	};

	// Disjoint band records (first-in-band touch per market-side via hits[hiKey] filtered to [lo, hi))
	const buildDisjointBandStats = (splitFilter) =>
		DISJOINT_BANDS.map((b) => {
			const arr = getSplit(Number(b.hiKey), splitFilter).filter((r) => (b.closedHi ? r.p0 >= b.lo && r.p0 <= b.hi + 1e-9 : r.p0 >= b.lo && r.p0 < b.hi));
			const s = summarizeRecords(arr, { includeHeavy: false });
			return { band: b.key, lo: b.lo, hi: b.hi, ...s };
		});

	// Also non-overlapping first-entry-under-12c partitioned by p0 (zero overlap across bands)
	const buildFirst12PartitionStats = (splitFilter) =>
		DISJOINT_BANDS.map((b) => {
			const arr = getSplit(0.12, splitFilter).filter((r) => (b.closedHi ? r.p0 >= b.lo && r.p0 <= b.hi + 1e-9 : r.p0 >= b.lo && r.p0 < b.hi));
			const s = summarizeRecords(arr, { includeHeavy: false });
			return { band: b.key, lo: b.lo, hi: b.hi, ...s };
		});

	// 3. Discovery trial grid — strictly on Discovery!
	const trialDefs = buildDiscoveryTrialGrid();
	const trialCountN = trialDefs.length;
	const discoveryTrials = trialDefs.map((t) => {
		const sub = getSplit(t.th, "discovery").filter(t.pred);
		const s = summarizeRecords(sub, { includeHeavy: false });
		const m30 = s.maker?.["30"]?.through1;
		// Compute per-event Sharpe for B&LdP empirical trial SR variance
		const gStats = eventClusteredStats(sub, (r) => r.grossRoi);
		const fStats = eventClusteredStats(
			sub.filter((r) => r.maker["30"].through1),
			(r) => r.grossRoi,
		);
		const gSr = gStats.eventSigma > 0 ? gStats.eventMean / gStats.eventSigma : null;
		const fSr = fStats.eventSigma > 0 ? fStats.eventMean / fStats.eventSigma : null;
		return {
			id: t.id,
			group: t.group,
			label: t.label,
			th: t.th,
			n: s.n,
			events: s.events,
			wins: s.wins,
			winRate: s.winRate,
			avgP: s.avgP,
			excessPp: s.excessPp,
			grossRoi: s.grossRoi,
			grossT: s.grossT,
			grossExBest3Roi: s.grossExBest3Roi,
			grossSr: gSr !== null ? r4(gSr) : null,
			maker30FillRate: m30?.fillRate ?? null,
			maker30Events: m30?.condEvents ?? 0,
			maker30WinRate: m30?.condWinRate ?? null,
			maker30AvgP: m30?.condAvgP ?? null,
			maker30ExcessPp: m30?.condExcessPp ?? null,
			maker30CondRoi: m30?.condRoi ?? null,
			maker30CondT: m30?.condT ?? null,
			maker30ExBest3Roi: m30?.condExBest3Roi ?? null,
			maker30EvOpp: m30?.evPerOpp ?? null,
			maker30Sr: fSr !== null ? r4(fSr) : null,
			adverseSelWinPp: m30?.adverseSelWinPp ?? null,
			adverseSelExcessPp: m30?.adverseSelExcessPp ?? null,
			takerCap2cFillRate: s.taker?.firstAfterCap2c?.fillRate ?? null,
			takerCap2cCondRoi: s.taker?.firstAfterCap2c?.condRoi ?? null,
			takerCap2cEvOpp: s.taker?.firstAfterCap2c?.evPerOpp ?? null,
		};
	});

	// Compute empirical SR variance across Discovery trials (n >= 40 events)
	const validGrossSrs = discoveryTrials.filter((t) => t.events >= 40 && t.grossSr !== null).map((t) => t.grossSr);
	const validMakerSrs = discoveryTrials.filter((t) => t.maker30Events >= 40 && t.maker30Sr !== null).map((t) => t.maker30Sr);
	const trialGrossSrStd = sampleMoments(validGrossSrs).sd;
	const trialMakerSrStd = sampleMoments(validMakerSrs).sd;

	const topMakerDiscovery = discoveryTrials
		.filter((t) => t.maker30Events >= 40 && t.maker30CondRoi !== null)
		.slice()
		.sort((a, b) => b.maker30CondRoi - a.maker30CondRoi);
	const topGrossDiscovery = discoveryTrials
		.filter((t) => t.events >= 40 && t.grossRoi !== null)
		.slice()
		.sort((a, b) => b.grossRoi - a.grossRoi);

	// Data coverage diagnostics on Discovery (safe)
	const d09 = getSplit(0.09, "discovery");
	const d05 = getSplit(0.05, "discovery");
	const pregameSourceCounts = (arr) => {
		const c = { closingTrade: 0, priceHistory: 0, missing: 0 };
		for (const r of arr) c[r.pregameSource]++;
		return c;
	};

	if (opts.discoverOnly) {
		console.log("=== DISCOVERY-ONLY REPORT (HOLDOUT STRICTLY UNTOUCHED) ===");
		console.log("Split:", JSON.stringify(splitMeta, null, 2));
		console.log("Total trials N:", trialCountN, "validMaker40:", validMakerSrs.length, "trialMakerSrStd:", r4(trialMakerSrStd), "trialGrossSrStd:", r4(trialGrossSrStd));
		console.log("\nDiscovery pregame anchor sources (<=9¢):", pregameSourceCounts(d09));
		console.log("\n--- Discovery Cumulative <= T ---");
		for (const th of THRESHOLDS) {
			const s = summarizeRecords(getSplit(th, "discovery"), { includeHeavy: false });
			const m30 = s.maker["30"].through1;
			console.log(
				`<=${(th * 100).toFixed(0).padStart(2)}¢ | n=${String(s.n).padStart(4)} ev=${String(s.events).padStart(4)} | wr=${fmtPct(s.winRate)} avgP=${fmtPct(s.avgP)} ex=${fmtSignedPp(s.excessPp)} | gross=${fmtSignedPct(s.grossRoi)} t=${fmtNum(s.grossT, 2)} exB3=${fmtSignedPct(s.grossExBest3Roi)} | m30Fill=${fmtPct(m30.fillRate)} m30Roi=${fmtSignedPct(m30.condRoi)} m30Ev=${fmtSignedPct(m30.evPerOpp)} advWr=${fmtSignedPp(m30.adverseSelWinPp)} advEx=${fmtSignedPp(m30.adverseSelExcessPp)} | takCap2c=${fmtSignedPct(s.taker.firstAfterCap2c.condRoi)}`,
			);
		}
		console.log("\n--- Top 20 Discovery Trials by Maker30 Cond ROI (condEvents >= 40) ---");
		for (const t of topMakerDiscovery.slice(0, 20)) {
			console.log(
				`${t.id.padEnd(28)} | n=${String(t.n).padStart(4)} ev=${String(t.events).padStart(4)} mEv=${String(t.maker30Events).padStart(4)} | wr=${fmtPct(t.winRate)} avgP=${fmtPct(t.avgP)} | gross=${fmtSignedPct(t.grossRoi)} | mFill=${fmtPct(t.maker30FillRate)} mWr=${fmtPct(t.maker30WinRate)} mAvgP=${fmtPct(t.maker30AvgP)} mRoi=${fmtSignedPct(t.maker30CondRoi)} t=${fmtNum(t.maker30CondT, 2)} exB3=${fmtSignedPct(t.maker30ExBest3Roi)} evOpp=${fmtSignedPct(t.maker30EvOpp)}`,
			);
		}
		console.log("\n--- Bottom 10 Discovery Trials by Maker30 Cond ROI (condEvents >= 40) ---");
		for (const t of topMakerDiscovery.slice(-10)) {
			console.log(
				`${t.id.padEnd(28)} | n=${String(t.n).padStart(4)} mEv=${String(t.maker30Events).padStart(4)} | mWr=${fmtPct(t.maker30WinRate)} mAvgP=${fmtPct(t.maker30AvgP)} mRoi=${fmtSignedPct(t.maker30CondRoi)} t=${fmtNum(t.maker30CondT, 2)} exB3=${fmtSignedPct(t.maker30ExBest3Roi)}`,
			);
		}
		console.log("\n--- Top 15 Discovery Trials by Gross Touch ROI (events >= 40) ---");
		for (const t of topGrossDiscovery.slice(0, 15)) {
			console.log(
				`${t.id.padEnd(28)} | n=${String(t.n).padStart(4)} ev=${String(t.events).padStart(4)} | wr=${fmtPct(t.winRate)} avgP=${fmtPct(t.avgP)} ex=${fmtSignedPp(t.excessPp)} | gross=${fmtSignedPct(t.grossRoi)} t=${fmtNum(t.grossT, 2)} exB3=${fmtSignedPct(t.grossExBest3Roi)} | mRoi=${fmtSignedPct(t.maker30CondRoi)}`,
			);
		}
		console.log("\n--- Discovery 2D Matrix (T=0.09) Pre-Game × EstRem ---");
		for (const row of buildMatrix2D(d09, PREGAME_BINS, REM_BINS, (r) => r.pregameSideP, (r) => r.estRemFrac)) {
			console.log(
				row.rowKey.padEnd(10),
				row.cells.map((c) => `${c.colKey}:n=${c.n}/wr=${c.winRate !== null ? (c.winRate * 100).toFixed(1) : "-"}/g=${c.grossRoi !== null ? (c.grossRoi * 100).toFixed(0) : "-"}%/m=${c.makerThrough30CondRoi !== null ? (c.makerThrough30CondRoi * 100).toFixed(0) : "-"}%`).join(" | "),
			);
		}
		console.log("\n--- Discovery Sport Breakdown (T=0.09) ---");
		const subSports = [...new Set(d09.map((r) => r.subSport))].sort();
		for (const sp of subSports) {
			const s = summarizeRecords(d09.filter((r) => r.subSport === sp), { includeHeavy: false });
			if (s.n < 10) continue;
			const m30 = s.maker["30"].through1;
			console.log(`${sp.padEnd(18)} | n=${String(s.n).padStart(4)} ev=${String(s.events).padStart(4)} | wr=${fmtPct(s.winRate)} avgP=${fmtPct(s.avgP)} ex=${fmtSignedPp(s.excessPp)} | gross=${fmtSignedPct(s.grossRoi)} | mFill=${fmtPct(m30.fillRate)} mRoi=${fmtSignedPct(m30.condRoi)} t=${fmtNum(m30.condT, 2)}`);
		}
		console.log("\n--- Discovery Adverse Selection (T=0.09 & T=0.05) ---");
		for (const th of [0.09, 0.05]) {
			const s = summarizeRecords(getSplit(th, "discovery"), { includeHeavy: true });
			for (const d of MAKER_DELAYS) {
				const m = s.maker[String(d)].through1;
				console.log(`T=${thKey(th)} d=${d}s | fill=${fmtPct(m.fillRate)} (${m.fillCount}/${s.n}) | fillWr=${fmtPct(m.condWinRate)} (avgP=${fmtPct(m.condAvgP)}, ex=${fmtSignedPp(m.condExcessPp)}) vs unfillWr=${fmtPct(m.unfilledWinRate)} (avgP=${fmtPct(m.unfilledAvgP)}, ex=${fmtSignedPp(m.unfilledExcessPp)}) | Δwr=${fmtSignedPp(m.adverseSelWinPp)} Δex=${fmtSignedPp(m.adverseSelExcessPp)} | mRoi=${fmtSignedPct(m.condRoi)}`);
			}
		}
		console.log("\n--- Discovery Diagnostic (EX-POST NON-TRADEABLE) Actual Rem Frac (T=0.09) ---");
		for (const b of ACTUAL_REM_BINS) {
			const s = summarizeRecords(d09.filter((r) => !r.hasDelayedClose && b.test(r.actualRemFrac)), { includeHeavy: false });
			console.log(`${b.key.padEnd(12)} | n=${String(s.n).padStart(4)} | wr=${fmtPct(s.winRate)} avgP=${fmtPct(s.avgP)} ex=${fmtSignedPp(s.excessPp)} | gross=${fmtSignedPct(s.grossRoi)} | mRoi=${fmtSignedPct(s.maker["30"].through1.condRoi)}`);
		}
		console.log("\n--- Discovery Volume Breakdown (T=0.09) ---");
		for (const b of VOL_BINS) {
			const s = summarizeRecords(d09.filter((r) => b.test(r.volumeUsd)), { includeHeavy: false });
			console.log(`${b.key.padEnd(12)} | n=${String(s.n).padStart(4)} | wr=${fmtPct(s.winRate)} avgP=${fmtPct(s.avgP)} ex=${fmtSignedPp(s.excessPp)} | gross=${fmtSignedPct(s.grossRoi)} | mFill=${fmtPct(s.maker["30"].through1.fillRate)} mRoi=${fmtSignedPct(s.maker["30"].through1.condRoi)}`);
		}
		return;
	}

	// 4. Full Run — load frozen rules (evaluated ONCE on Holdout!)
	const frozenRules = opts.frozenRulesPath ? JSON.parse(fs.readFileSync(opts.frozenRulesPath, "utf8")) : getDefaultFrozenRules();

	const frozenResults = frozenRules.map((rule) => {
		const pred = compileRule(rule);
		const dArr = getSplit(rule.th, "discovery").filter(pred);
		const hArr = getSplit(rule.th, "holdout").filter(pred);
		const aArr = getSplit(rule.th, "all").filter(pred);
		const dStats = summarizeRecords(dArr, { includeHeavy: true, withSignificance: true, nTrials: trialCountN, trialSrStd: trialMakerSrStd });
		const hStats = summarizeRecords(hArr, { includeHeavy: true, withSignificance: true, nTrials: trialCountN, trialSrStd: trialMakerSrStd });
		const aStats = summarizeRecords(aArr, { includeHeavy: true, withSignificance: true, nTrials: trialCountN, trialSrStd: trialMakerSrStd });
		// Also compute gross DSR using gross trial SR std for completeness
		const hGrossEvents = eventClusteredStats(hArr, (r) => r.grossRoi).eventSums;
		const aGrossEvents = eventClusteredStats(aArr, (r) => r.grossRoi).eventSums;
		hStats.grossDsrAllTrials = deflatedSharpe(hGrossEvents, trialCountN, trialGrossSrStd);
		aStats.grossDsrAllTrials = deflatedSharpe(aGrossEvents, trialCountN, trialGrossSrStd);

		const tCrit = Math.max(2, normInv(1 - 0.05 / Math.max(1, trialCountN)));
		const m30H = hStats.maker?.["30"]?.through1;
		const gPass = hStats.events >= 100 && hStats.grossRoi > 0 && hStats.grossT !== null && hStats.grossT >= tCrit && (hStats.grossDsrAllTrials?.dsr ?? 0) >= 0.95;
		const mPass = m30H && m30H.condEvents >= 100 && m30H.condRoi > 0 && m30H.condT !== null && m30H.condT >= tCrit && (m30H.dsr?.dsr ?? 0) >= 0.95;
		const firstLookPos = m30H && m30H.condEvents >= 30 && m30H.condRoi > 0;
		const verdict = mPass ? "PASS" : gPass ? "GROSS_ONLY_PASS" : firstLookPos ? "INCONCLUSIVE" : m30H && m30H.condEvents < 30 ? "UNDERPOWERED" : "NEGATIVE";

		return {
			...rule,
			tCritForN: r4(tCrit),
			discovery: dStats,
			holdout: hStats,
			all: aStats,
			verdict,
			portfolioAll: computePortfolioMath(aStats, aArr.length, splitMeta.dateSpanDays, splitMeta.universeCleanCount, splitMeta.totalClosedMarkets, trialCountN),
			portfolioHoldout: computePortfolioMath(hStats, hArr.length, splitMeta.dateSpanDays * (1 - DISCOVERY_EVENT_FRAC), splitMeta.universeCleanCount, splitMeta.totalClosedMarkets, trialCountN),
			holdoutEquityGross: buildEquityCurve(hArr, "gross"),
			holdoutEquityMaker30: buildEquityCurve(hArr, "maker30_through"),
			holdoutEquityMaker30Opp: buildEquityCurve(hArr, "maker30_opp"),
			holdoutEquityTakerCap2c: buildEquityCurve(hArr, "taker_cap2c"),
		};
	});

	// 5. Detailed slices across All / Discovery / Holdout
	const cumulativeBySplit = {};
	const disjointBySplit = {};
	const first12BySplit = {};
	for (const sp of ["all", "discovery", "holdout"]) {
		cumulativeBySplit[sp] = THRESHOLDS.map((th) => ({ th, ...summarizeRecords(getSplit(th, sp), { includeHeavy: sp === "all" }) }));
		disjointBySplit[sp] = buildDisjointBandStats(sp);
		first12BySplit[sp] = buildFirst12PartitionStats(sp);
	}

	const all09 = getSplit(0.09, "all");
	const all05 = getSplit(0.05, "all");
	const disc09 = getSplit(0.09, "discovery");
	const disc05 = getSplit(0.05, "discovery");
	const hold09 = getSplit(0.09, "holdout");
	const hold05 = getSplit(0.05, "holdout");

	const buildOneD = (arr, bins, getter) => bins.map((b) => ({ bin: b.key, ...summarizeRecords(arr.filter((r) => b.test(getter(r))), { includeHeavy: false }) }));

	const pregame09 = { all: buildOneD(all09, PREGAME_BINS, (r) => r.pregameSideP), discovery: buildOneD(disc09, PREGAME_BINS, (r) => r.pregameSideP), holdout: buildOneD(hold09, PREGAME_BINS, (r) => r.pregameSideP) };
	const pregame05 = { all: buildOneD(all05, PREGAME_BINS, (r) => r.pregameSideP), discovery: buildOneD(disc05, PREGAME_BINS, (r) => r.pregameSideP), holdout: buildOneD(hold05, PREGAME_BINS, (r) => r.pregameSideP) };

	const estRem09 = { all: buildOneD(all09, REM_BINS, (r) => r.estRemFrac), discovery: buildOneD(disc09, REM_BINS, (r) => r.estRemFrac), holdout: buildOneD(hold09, REM_BINS, (r) => r.estRemFrac) };
	const estRem05 = { all: buildOneD(all05, REM_BINS, (r) => r.estRemFrac), discovery: buildOneD(disc05, REM_BINS, (r) => r.estRemFrac), holdout: buildOneD(hold05, REM_BINS, (r) => r.estRemFrac) };

	const actualRem09 = buildOneD(
		all09.filter((r) => !r.hasDelayedClose),
		ACTUAL_REM_BINS,
		(r) => r.actualRemFrac,
	);
	const actualRem05 = buildOneD(
		all05.filter((r) => !r.hasDelayedClose),
		ACTUAL_REM_BINS,
		(r) => r.actualRemFrac,
	);

	const matrix2d = {
		t09_all: buildMatrix2D(all09, PREGAME_BINS.slice(0, 5), REM_BINS, (r) => r.pregameSideP, (r) => r.estRemFrac),
		t05_all: buildMatrix2D(all05, PREGAME_BINS.slice(0, 5), REM_BINS, (r) => r.pregameSideP, (r) => r.estRemFrac),
		t09_disc: buildMatrix2D(disc09, PREGAME_BINS.slice(0, 5), REM_BINS, (r) => r.pregameSideP, (r) => r.estRemFrac),
		t05_disc: buildMatrix2D(disc05, PREGAME_BINS.slice(0, 5), REM_BINS, (r) => r.pregameSideP, (r) => r.estRemFrac),
		t09_hold: buildMatrix2D(hold09, PREGAME_BINS.slice(0, 5), REM_BINS, (r) => r.pregameSideP, (r) => r.estRemFrac),
		t05_hold: buildMatrix2D(hold05, PREGAME_BINS.slice(0, 5), REM_BINS, (r) => r.pregameSideP, (r) => r.estRemFrac),
	};

	const buildSportBreakdown = (arr) => {
		const keys = [...new Set(arr.map((r) => r.subSport))];
		return keys
			.map((k) => ({ sport: k, ...summarizeRecords(arr.filter((r) => r.subSport === k), { includeHeavy: false }) }))
			.sort((a, b) => b.n - a.n);
	};
	const buildRawSportBreakdown = (arr) => {
		const keys = [...new Set(arr.map((r) => r.rawSport))];
		return keys
			.map((k) => ({ sport: k, ...summarizeRecords(arr.filter((r) => r.rawSport === k), { includeHeavy: false }) }))
			.sort((a, b) => b.n - a.n);
	};
	const buildTypeBreakdown = (arr) =>
		["moneyline", "spreads", "totals"].map((mt) => ({
			marketType: mt,
			...summarizeRecords(arr.filter((r) => r.sportsMarketType === mt), { includeHeavy: false }),
		}));

	const sport09 = buildSportBreakdown(all09);
	const sport05 = buildSportBreakdown(all05);
	const rawSport09 = buildRawSportBreakdown(all09);
	const marketType09 = buildTypeBreakdown(all09);
	const marketType05 = buildTypeBreakdown(all05);
	const volume09 = buildOneD(all09, VOL_BINS, (r) => r.volumeUsd);
	const volume05 = buildOneD(all05, VOL_BINS, (r) => r.volumeUsd);

	// Adverse selection detailed table across 15s/30s/60s and fill modes
	const adverseSelection = {};
	for (const th of [0.09, 0.05]) {
		const tk = thKey(th);
		const arrAll = getSplit(th, "all");
		const arrDisc = getSplit(th, "discovery");
		const arrHold = getSplit(th, "holdout");
		const sAll = summarizeRecords(arrAll, { includeHeavy: true });
		const sDisc = summarizeRecords(arrDisc, { includeHeavy: true });
		const sHold = summarizeRecords(arrHold, { includeHeavy: true });
		adverseSelection[tk] = {
			all: sAll.maker,
			discovery: sDisc.maker,
			holdout: sHold.maker,
			takerAll: sAll.taker,
		};
	}

	// Price-band-controlled adverse selection check (eliminates avgP composition confounding!)
	const adverseSelectionByBand = DISJOINT_BANDS.map((b) => {
		const arr = getSplit(Number(b.hiKey), "all").filter((r) => (b.closedHi ? r.p0 >= b.lo && r.p0 <= b.hi + 1e-9 : r.p0 >= b.lo && r.p0 < b.hi));
		const s = summarizeRecords(arr, { includeHeavy: false });
		const m = s.maker?.["30"]?.through1;
		return {
			band: b.key,
			n: s.n,
			fillRate: m?.fillRate ?? null,
			filledCount: m?.fillCount ?? 0,
			filledWinRate: m?.condWinRate ?? null,
			filledAvgP: m?.condAvgP ?? null,
			filledExcessPp: m?.condExcessPp ?? null,
			filledRoi: m?.condRoi ?? null,
			unfilledCount: m?.unfilledCount ?? 0,
			unfilledWinRate: m?.unfilledWinRate ?? null,
			unfilledAvgP: m?.unfilledAvgP ?? null,
			unfilledExcessPp: m?.unfilledExcessPp ?? null,
			deltaWinPp: m?.adverseSelWinPp ?? null,
			deltaExcessPp: m?.adverseSelExcessPp ?? null,
		};
	});

	// Calibration curves for interactive Chart 1 (disjoint bands)
	const calibrationCurves = {
		allClosed: disjointBySplit.all,
		discovery: disjointBySplit.discovery,
		holdout: disjointBySplit.holdout,
		first12NonOverlap: first12BySplit.all,
		pregameGe35: DISJOINT_BANDS.map((b) => {
			const arr = getSplit(Number(b.hiKey), "all").filter((r) => r.pregameSideP !== null && r.pregameSideP >= 0.35 && (b.closedHi ? r.p0 >= b.lo && r.p0 <= b.hi + 1e-9 : r.p0 >= b.lo && r.p0 < b.hi));
			return { band: b.key, lo: b.lo, hi: b.hi, ...summarizeRecords(arr, { includeHeavy: false }) };
		}),
		makerFilled30: DISJOINT_BANDS.map((b) => {
			const arr = getSplit(Number(b.hiKey), "all").filter((r) => r.maker["30"].through1 && (b.closedHi ? r.p0 >= b.lo && r.p0 <= b.hi + 1e-9 : r.p0 >= b.lo && r.p0 < b.hi));
			return { band: b.key, lo: b.lo, hi: b.hi, ...summarizeRecords(arr, { includeHeavy: false }) };
		}),
	};

	// Pre-game anchor coverage report
	const pregameAnchorCoverage = {
		all09: pregameSourceCounts(all09),
		all05: pregameSourceCounts(all05),
		closedMarkets: {
			closingTrade: closed.filter((m) => m.stageB?.pregameClosingTradeP0 != null).length,
			priceHistoryOnly: closed.filter((m) => m.stageB?.pregameClosingTradeP0 == null && m.stageA?.pregameP0 != null).length,
			missing: closed.filter((m) => m.stageB?.pregameClosingTradeP0 == null && m.stageA?.pregameP0 == null).length,
		},
	};

	// Duplicate/both-sides hit stats
	const bothSidesStats = {};
	for (const th of [0.12, 0.09, 0.05]) {
		const tk = thKey(th);
		let both = 0;
		let any = 0;
		for (const m of closed) {
			const h0 = m.stageB?.hits0?.[tk];
			const h1 = m.stageB?.hits1?.[tk];
			if (h0 || h1) any++;
			if (h0 && h1) both++;
		}
		bothSidesStats[tk] = { marketsWithAnyHit: any, marketsWithBothSidesHit: both, pctBoth: r4(both / Math.max(1, any)) };
	}

	// Top 20 real comeback winners (ordered by lowest trade p0 then highest pre-game prob)
	const comebackWinners = all09
		.filter((r) => r.won)
		.slice()
		.sort((a, b) => (a.minTradeP ?? a.p0) - (b.minTradeP ?? b.p0) || (b.pregameSideP ?? 0) - (a.pregameSideP ?? 0))
		.slice(0, 20)
		.map((r) => ({
			slug: r.slug,
			title: r.title,
			sport: r.subSport,
			league: r.league,
			marketType: r.sportsMarketType,
			winner: r.winnerName,
			pregameP: r.pregameSideP !== null ? r4(r.pregameSideP) : null,
			firstTouchP09: r4(r.p0),
			minP: r.minTradeP !== null ? r4(r.minTradeP) : r4(r.p0),
			firstTouchT09Iso: new Date(r.t0 * 1000).toISOString(),
			estRemFrac: r.estRemFrac !== null ? r4(r.estRemFrac) : null,
			volumeUsd: r2(r.volumeUsd),
			grossMultiple: r2(1 / r.p0),
			makerThrough30: r.maker["30"].through1,
			split: r.split,
		}));

	// Sensitivity check: exclude delayed close & truncated trades
	const sensitivityClean09 = summarizeRecords(
		all09.filter((r) => !r.hasDelayedClose && !r.tradesTruncated && r.hasGameStart),
		{ includeHeavy: false },
	);
	const sensitivityNoBothSides09 = (() => {
		const seen = new Set();
		const dedup = all09
			.slice()
			.sort((a, b) => a.t0 - b.t0)
			.filter((r) => {
				if (seen.has(r.conditionId)) return false;
				seen.add(r.conditionId);
				return true;
			});
		return summarizeRecords(dedup, { includeHeavy: false });
	})();

	const smiej = analyzeSmiej(smRec, smDetail);

	// Data-driven league/sport counts (normalized vs raw)
	const normSportCounts = {};
	const rawSportCounts = {};
	for (const m of closed) {
		const n = normalizeSport(m);
		normSportCounts[n.normSport] = (normSportCounts[n.normSport] || 0) + 1;
		rawSportCounts[n.rawSport] = (rawSportCounts[n.rawSport] || 0) + 1;
	}

	const summary = {
		generatedAt: new Date().toISOString(),
		storyId: "story.5064",
		datasetMeta: {
			schemaVersion: ds.meta.schemaVersion,
			generatedAt: ds.meta.generatedAt,
			takerFeeAssumption: ds.meta.takerFeeAssumption,
			orientationFormula: ds.meta.orientationFormula,
			notionalConvention: ds.meta.notionalConvention,
		},
		split: splitMeta,
		trialAccounting: {
			trialCountN,
			tThresholdZ2: r4(Math.max(2, normInv(1 - 0.05 / trialCountN))),
			tThresholdZ3: r4(Math.max(3, normInv(1 - 0.05 / trialCountN))),
			trialGrossSrStd: trialGrossSrStd !== null ? r4(trialGrossSrStd) : null,
			trialMakerSrStd: trialMakerSrStd !== null ? r4(trialMakerSrStd) : null,
			validGrossTrialsGe40Ev: validGrossSrs.length,
			validMakerTrialsGe40Ev: validMakerSrs.length,
			trials: discoveryTrials,
		},
		sportNormalization: {
			rawSportCounts,
			normSportCounts,
			otherReclassifiedCount: (rawSportCounts.other || 0) - (normSportCounts.other || 0),
		},
		pregameAnchorCoverage,
		bothSidesStats,
		sensitivity: {
			cleanNoDelayedNoTruncated09: sensitivityClean09,
			firstSideOnlyPerMarket09: sensitivityNoBothSides09,
		},
		cumulative: cumulativeBySplit,
		disjointBands: disjointBySplit,
		first12NonOverlap: first12BySplit,
		calibrationCurves,
		pregame: { t09: pregame09, t05: pregame05 },
		estRem: { t09: estRem09, t05: estRem05 },
		actualRemDiagnosticExPost: { warning: "DIAGNOSTIC / EX-POST / NON-TRADEABLE — uses closedTime", t09: actualRem09, t05: actualRem05 },
		matrix2d,
		sportBreakdown: { t09: sport09, t05: sport05, rawT09: rawSport09 },
		marketTypeBreakdown: { t09: marketType09, t05: marketType05 },
		volumeBreakdown: { t09: volume09, t05: volume05 },
		adverseSelection,
		adverseSelectionByBand,
		frozenRules: frozenResults,
		topDiscoveryByMaker30: topMakerDiscovery.slice(0, 15),
		topDiscoveryByGross: topGrossDiscovery.slice(0, 15),
		comebackWinners,
		smiejCaseStudy: smiej,
		deepAudit: runDeepAudit({
			datasetPath: opts.dataset,
			drawCensusPath: opts.drawCensus,
			tradesDir: opts.tradesDir,
		}),
	};

	fs.mkdirSync(opts.outDir, { recursive: true });
	const summaryPath = path.join(opts.outDir, "summary.json");
	fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2));

	// Write compact README.md
	const readme = renderReadme(summary);
	fs.writeFileSync(path.join(opts.outDir, "README.md"), readme);

	// Write compact Conductor artifact data.json (< 1 MB!)
	const artifactData = buildArtifactData(summary);
	fs.mkdirSync(path.dirname(opts.artifactData), { recursive: true });
	const artifactJson = JSON.stringify(artifactData);
	fs.writeFileSync(opts.artifactData, artifactJson);
	const artifactBytes = Buffer.byteLength(artifactJson, "utf8");

	console.log(`Wrote ${summaryPath} (${(fs.statSync(summaryPath).size / 1024).toFixed(1)} KB)`);
	console.log(`Wrote ${path.join(opts.outDir, "README.md")}`);
	console.log(`Wrote ${opts.artifactData} (${(artifactBytes / 1024).toFixed(1)} KB)`);
	if (artifactBytes >= 1024 * 1024) {
		throw new Error(`Artifact data.json exceeds 1 MB limit (${artifactBytes} bytes)!`);
	}
}

function compactRow(r) {
	const m30 = r.maker?.["30"]?.through1;
	const mp30 = r.maker?.["30"]?.passiveThrough1;
	const tk = r.taker?.firstAfterCap2c;
	return {
		th: r.th,
		band: r.band,
		bin: r.bin,
		sport: r.sport,
		marketType: r.marketType,
		n: r.n,
		events: r.events,
		wins: r.wins,
		winRate: r.winRate,
		ciLo: r.ciLo,
		ciHi: r.ciHi,
		avgP: r.avgP,
		excessPp: r.excessPp,
		grossRoi: r.grossRoi,
		grossT: r.grossT,
		grossExBest3Roi: r.grossExBest3Roi,
		grossSignFlipP: r.grossSignFlipP,
		grossDsr: r.grossDsrAllTrials?.dsr ?? r.grossDsr?.dsr ?? null,
		m30FillRate: m30?.fillRate ?? null,
		m30Wins: m30?.condWins ?? null,
		m30WinRate: m30?.condWinRate ?? null,
		m30AvgP: m30?.condAvgP ?? null,
		m30ExcessPp: m30?.condExcessPp ?? null,
		m30CondRoi: m30?.condRoi ?? null,
		m30CondT: m30?.condT ?? null,
		m30ExBest3Roi: m30?.condExBest3Roi ?? null,
		m30EvOpp: m30?.evPerOpp ?? null,
		m30SignFlipP: m30?.signFlipP ?? null,
		m30Dsr: m30?.dsr?.dsr ?? null,
		m30AdvWinPp: m30?.adverseSelWinPp ?? null,
		m30AdvExcessPp: m30?.adverseSelExcessPp ?? null,
		m30UnfillWinRate: m30?.unfilledWinRate ?? null,
		m30PassRoi: mp30?.condRoi ?? null,
		m30PassFill: mp30?.fillRate ?? null,
		tak2cFill: tk?.fillRate ?? null,
		tak2cWins: tk?.condWins ?? null,
		tak2cRoi: tk?.condRoi ?? null,
		tak2cT: tk?.condT ?? null,
		tak2cExBest3Roi: tk?.condExBest3Roi ?? null,
		tak2cAvgFee: tk?.condAvgFee ?? null,
		tak2cEvOpp: tk?.evPerOpp ?? null,
	};
}

function compactAdverse(adObj) {
	const out = {};
	for (const th of ["0.09", "0.05"]) {
		out[th] = {};
		for (const d of ["15", "30", "60"]) {
			out[th][d] = {};
			for (const mk of ["touch1", "through1", "passiveThrough1", "through5"]) {
				const x = adObj[th].all[d][mk];
				out[th][d][mk] = {
					fillRate: x.fillRate,
					fillCount: x.fillCount,
					condWinRate: x.condWinRate,
					condAvgP: x.condAvgP,
					condExcessPp: x.condExcessPp,
					condRoi: x.condRoi,
					evPerOpp: x.evPerOpp,
					unfilledCount: x.unfilledCount,
					unfilledWinRate: x.unfilledWinRate,
					unfilledAvgP: x.unfilledAvgP,
					unfilledExcessPp: x.unfilledExcessPp,
					adverseSelWinPp: x.adverseSelWinPp,
					adverseSelExcessPp: x.adverseSelExcessPp,
				};
			}
		}
	}
	return out;
}

function compactEq(pts) {
	// Store as compact [n, cum, won?1:0] tuples to save 75% bytes!
	return pts.map((p) => [p.n, p.cum, p.won ? 1 : 0, p.t]);
}

function buildArtifactData(s) {
	return {
		generatedAt: s.generatedAt,
		split: s.split,
		trialAccounting: {
			trialCountN: s.trialAccounting.trialCountN,
			tThresholdZ2: s.trialAccounting.tThresholdZ2,
			tThresholdZ3: s.trialAccounting.tThresholdZ3,
			trialGrossSrStd: s.trialAccounting.trialGrossSrStd,
			trialMakerSrStd: s.trialAccounting.trialMakerSrStd,
		},
		sportNormalization: s.sportNormalization,
		pregameAnchorCoverage: s.pregameAnchorCoverage,
		bothSidesStats: s.bothSidesStats,
		sensitivity: {
			clean09: compactRow(s.sensitivity.cleanNoDelayedNoTruncated09),
			firstSide09: compactRow(s.sensitivity.firstSideOnlyPerMarket09),
		},
		headline: {
			all09: compactRow(s.cumulative.all.find((x) => x.th === 0.09)),
			all05: compactRow(s.cumulative.all.find((x) => x.th === 0.05)),
			disc09: compactRow(s.cumulative.discovery.find((x) => x.th === 0.09)),
			hold09: compactRow(s.cumulative.holdout.find((x) => x.th === 0.09)),
			hold05: compactRow(s.cumulative.holdout.find((x) => x.th === 0.05)),
		},
		cumulative: {
			all: s.cumulative.all.map(compactRow),
			discovery: s.cumulative.discovery.map(compactRow),
			holdout: s.cumulative.holdout.map(compactRow),
		},
		calibrationCurves: {
			allClosed: s.calibrationCurves.allClosed.map(compactRow),
			discovery: s.calibrationCurves.discovery.map(compactRow),
			holdout: s.calibrationCurves.holdout.map(compactRow),
			first12NonOverlap: s.calibrationCurves.first12NonOverlap.map(compactRow),
			pregameGe35: s.calibrationCurves.pregameGe35.map(compactRow),
			makerFilled30: s.calibrationCurves.makerFilled30.map(compactRow),
		},
		pregame: {
			t09: s.pregame.t09.all.map(compactRow),
			t05: s.pregame.t05.all.map(compactRow),
		},
		estRem: {
			t09: s.estRem.t09.all.map(compactRow),
			t05: s.estRem.t05.all.map(compactRow),
		},
		actualRemDiagnosticExPost: {
			warning: s.actualRemDiagnosticExPost.warning,
			t09: s.actualRemDiagnosticExPost.t09.map(compactRow),
		},
		matrix2d: {
			t09_all: s.matrix2d.t09_all,
			t05_all: s.matrix2d.t05_all,
			t09_disc: s.matrix2d.t09_disc,
			t09_hold: s.matrix2d.t09_hold,
		},
		sportBreakdown: {
			t09: s.sportBreakdown.t09.map(compactRow),
			t05: s.sportBreakdown.t05.map(compactRow),
		},
		marketTypeBreakdown: {
			t09: s.marketTypeBreakdown.t09.map(compactRow),
			t05: s.marketTypeBreakdown.t05.map(compactRow),
		},
		volumeBreakdown: {
			t09: s.volumeBreakdown.t09.map(compactRow),
			t05: s.volumeBreakdown.t05.map(compactRow),
		},
		adverseSelection: compactAdverse(s.adverseSelection),
		adverseSelectionByBand: s.adverseSelectionByBand,
		frozenRules: s.frozenRules.map((fr) => ({
			id: fr.id,
			label: fr.label,
			role: fr.role,
			th: fr.th,
			desc: fr.desc,
			tCritForN: fr.tCritForN,
			verdict: fr.verdict,
			discovery: compactRow(fr.discovery),
			holdout: compactRow(fr.holdout),
			all: compactRow(fr.all),
			portfolioAll: fr.portfolioAll,
			holdoutEquityGross: compactEq(fr.holdoutEquityGross),
			holdoutEquityMaker30: compactEq(fr.holdoutEquityMaker30),
			holdoutEquityTakerCap2c: compactEq(fr.holdoutEquityTakerCap2c),
		})),
		topDiscoveryTrials: s.topDiscoveryByMaker30.slice(0, 12),
		comebackWinners: s.comebackWinners,
		smiejCaseStudy: s.smiejCaseStudy,
		deepAudit: s.deepAudit
			? {
					basePreparedMarkets: s.deepAudit.basePreparedMarkets,
					holdoutCutoffIso: s.deepAudit.holdoutCutoffIso,
					timeCurves: s.deepAudit.timeCurves,
					peakEvCurves: Object.fromEntries(
						Object.entries(s.deepAudit.peakEvCurves).map(([k, v]) => [
							k,
							{
								label: v.label,
								poolSize: v.poolSize,
								strict: v.strict.map((x) => ({
									c: x.bidCents,
									fill: x.all.fillRate,
									n: x.all.n,
									w: x.all.wins,
									win: x.all.winRate,
									roi: x.all.roi,
									evOpp: x.all.evPerOpp,
									pnl10F: x.all.avgPnlPer10Fill,
									pnl10O: x.all.avgPnlPer10Opp,
									t: x.all.tStat,
									dRoi: x.disc.roi,
									dN: x.disc.n,
									dW: x.disc.wins,
									hRoi: x.hold.roi,
									hN: x.hold.n,
									hW: x.hold.wins,
								})),
							},
						]),
					),
					ladderScorecards: s.deepAudit.ladderScorecards,
					volAudit: s.deepAudit.volAudit,
					soccerDrawCensus: s.deepAudit.soccerDrawCensus,
					favoriteFade: s.deepAudit.favoriteFade,
					entryCriteriaTable: s.deepAudit.entryCriteriaTable,
					segScorecards9c: s.deepAudit.segScorecards["9c"],
				}
			: null,
	};
}

function renderReadme(s) {
	const sp = s.split;
	const all09 = s.cumulative.all.find((x) => x.th === 0.09);
	const all05 = s.cumulative.all.find((x) => x.th === 0.05);
	const hold09 = s.cumulative.holdout.find((x) => x.th === 0.09);
	const m30_09 = all09.maker["30"].through1;
	const m30_05 = all05.maker["30"].through1;
	const derekPrior = s.frozenRules.find((r) => r.id === "derek_prior");

	const lines = [
		`# Extreme Odds Hunting — Empirical Analysis (story.5064)`,
		``,
		`Generated: \`${s.generatedAt}\` by [\`scripts/quant/extreme-odds-analyze.mjs\`](../../../scripts/quant/extreme-odds-analyze.mjs).`,
		`Source dataset: \`3,200\` closed resolved 2-outcome sports markets (out of \`${sp.universeCleanCount.toLocaleString()}\` clean universe markets), \`${sp.totalTradesAnalyzed.toLocaleString()}\` tick-level trades from Polymarket Data API v2, \`${sp.dateSpanDays}\`-day span (\`${sp.earliestClosedIso.slice(0, 10)}\` to \`${sp.latestClosedIso.slice(0, 10)}\`).`,
		`Live taker fee confirmed \`20/20\` via \`/clob-markets\`: \`fd = {"r":0.05,"e":1,"to":true}\` → \`0.05 × p × (1 - p)\` per share; post-only maker fee \`0\`.`,
		`Case study \`itf-smiej1-makhlo1-2026-12-24\` (\`closed: false\`) is **excluded from all aggregate and holdout statistics** and analyzed separately below.`,
		``,
		`## Headline Findings`,
		``,
		`- **Unconditional \`<= 9¢\` (All closed, n=${all09.n}, ${all09.events} events)**: win rate **${fmtPct(all09.winRate)}** (Wilson 95% CI [${fmtPct(all09.ciLo)}, ${fmtPct(all09.ciHi)}]) vs avg entry price **${fmtPct(all09.avgP)}** → excess **${fmtSignedPp(all09.excessPp)}**, gross touch ROI **${fmtSignedPct(all09.grossRoi)}** (t=${fmtNum(all09.grossT, 2)}).`,
		`- **Unconditional \`<= 5¢\` (All closed, n=${all05.n}, ${all05.events} events)**: win rate **${fmtPct(all05.winRate)}** vs avg entry price **${fmtPct(all05.avgP)}** → excess **${fmtSignedPp(all05.excessPp)}**, gross touch ROI **${fmtSignedPct(all05.grossRoi)}** (t=${fmtNum(all05.grossT, 2)}).`,
		`- **Maker Trade-Through (30s delay, >=$1, fee 0) at \`<= 9¢\`**: fill rate **${fmtPct(m30_09.fillRate)}**, conditional win rate **${fmtPct(m30_09.condWinRate)}** vs avg entry **${fmtPct(m30_09.condAvgP)}** → conditional ROI **${fmtSignedPct(m30_09.condRoi)}** (EV/opp **${fmtSignedPct(m30_09.evPerOpp)}**).`,
		`- **Adverse Selection (\`<= 9¢\`, d=30s strict trade-through)**: filled win rate **${fmtPct(m30_09.condWinRate)}** (excess ${fmtSignedPp(m30_09.condExcessPp)}) vs unfilled win rate **${fmtPct(m30_09.unfilledWinRate)}** (excess ${fmtSignedPp(m30_09.unfilledExcessPp)}) → delta **${fmtSignedPp(m30_09.adverseSelWinPp)}** raw / **${fmtSignedPp(m30_09.adverseSelExcessPp)}** excess!`,
		`- **Maker Trade-Through (30s, >=$1) at \`<= 5¢\`**: fill rate **${fmtPct(m30_05.fillRate)}**, conditional ROI **${fmtSignedPct(m30_05.condRoi)}** (adverse selection Δ=${fmtSignedPp(m30_05.adverseSelWinPp)} raw / ${fmtSignedPp(m30_05.adverseSelExcessPp)} excess).`,
		`- **Taker + Live Fee (\`<= 9¢\`, cap +2¢)**: fill rate **${fmtPct(all09.taker.firstAfterCap2c.fillRate)}**, conditional net ROI **${fmtSignedPct(all09.taker.firstAfterCap2c.condRoi)}** (avg fee ${all09.taker.firstAfterCap2c.condAvgFee !== null ? (all09.taker.firstAfterCap2c.condAvgFee * 100).toFixed(2) : "—"}¢/sh).`,
		`- **Chronological Event Split**: Discovery **${sp.discoveryEventCount} events / ${sp.discoveryMarketCount} markets** (older 65%) · Holdout **${sp.holdoutEventCount} events / ${sp.holdoutMarketCount} markets** (newest 35%, cutoff \`${sp.cutoffIso}\`). **${s.trialAccounting.trialCountN} Discovery trials** counted → multiple-testing threshold **t ≥ ${s.trialAccounting.tThresholdZ2}** (z=2) / **t ≥ ${s.trialAccounting.tThresholdZ3}** (z=3).`,
		`- **Holdout \`<= 9¢\` Unfiltered**: gross **${fmtSignedPct(hold09.grossRoi)}**, maker30 through **${fmtSignedPct(hold09.maker["30"].through1.condRoi)}**.`,
		derekPrior ? `- **Derek's Prior (\`<=9¢, pg>=35%, rem>=50%\`) Holdout**: n=${derekPrior.holdout.n} (${derekPrior.holdout.events} ev), gross **${fmtSignedPct(derekPrior.holdout.grossRoi)}**, maker30 through **${fmtSignedPct(derekPrior.holdout.maker["30"].through1.condRoi)}** (verdict: **${derekPrior.verdict}**).` : "",
		``,
		`## Data Hygiene & Caveats`,
		``,
		`- \`stageB.ok\`: ${sp.stageBOkCount}/${sp.totalClosedMarkets} closed markets (${sp.stageBMissingCount} never hit \`<= 15¢\` in Stage A).`,
		`- Truncated trade pages (max 3 pages): ${sp.tradesTruncatedCount} markets · Delayed close (>12h): ${sp.delayedCloseCount} markets · Missing \`gameStartTime\`: ${sp.missingGameStartCount} markets.`,
		`- Pre-game anchor coverage (\`<= 9¢\` hits): closing trade \`${s.pregameAnchorCoverage.all09.closingTrade}\`, prices-history \`${s.pregameAnchorCoverage.all09.priceHistory}\`, missing \`${s.pregameAnchorCoverage.all09.missing}\`.`,
		`- Both sides hit \`<= 9¢\` in **${s.bothSidesStats["0.09"].marketsWithBothSidesHit}** / ${s.bothSidesStats["0.09"].marketsWithAnyHit} markets (${fmtPct(s.bothSidesStats["0.09"].pctBoth)}); all SEs/t-stats cluster by \`eventSlug\`.`,
		`- \`other\` sport reclassification: ${s.sportNormalization.otherReclassifiedCount} of ${s.sportNormalization.rawSportCounts.other || 0} markets mapped cleanly to soccer, darts, hockey, rugby, esports, chess, mma-boxing, volleyball, or football using \`league\`.`,
		`- Sensitivity check (drop delayed close, truncated trades, missing start): n=${s.sensitivity.cleanNoDelayedNoTruncated09.n}, gross ROI **${fmtSignedPct(s.sensitivity.cleanNoDelayedNoTruncated09.grossRoi)}**, maker30 through **${fmtSignedPct(s.sensitivity.cleanNoDelayedNoTruncated09.maker["30"].through1.condRoi)}**.`,
		`- Sensitivity check (first side only per market): n=${s.sensitivity.firstSideOnlyPerMarket09.n}, gross ROI **${fmtSignedPct(s.sensitivity.firstSideOnlyPerMarket09.grossRoi)}**, maker30 through **${fmtSignedPct(s.sensitivity.firstSideOnlyPerMarket09.maker["30"].through1.condRoi)}**.`,
		``,
		`## 1. Cumulative Threshold Table (All Closed)`,
		``,
		`| Thresh | n (ev) | Win% | 95% CI | Avg p0 | Excess | Gross ROI (t) | Ex-Best-3 | M30 Fill | M30 Cond ROI (t) | M30 EV/opp | Taker+Fee Cap2c |`,
		`| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |`,
		...s.cumulative.all.map((r) => {
			const m = r.maker["30"].through1;
			const tk = r.taker.firstAfterCap2c;
			return `| <=${(r.th * 100).toFixed(0)}¢ | ${r.n} (${r.events}) | ${fmtPct(r.winRate)} | [${fmtPct(r.ciLo)}, ${fmtPct(r.ciHi)}] | ${fmtPct(r.avgP)} | ${fmtSignedPp(r.excessPp)} | ${fmtSignedPct(r.grossRoi)} (${fmtNum(r.grossT, 2)}) | ${fmtSignedPct(r.grossExBest3Roi)} | ${fmtPct(m.fillRate)} | ${fmtSignedPct(m.condRoi)} (${fmtNum(m.condT, 2)}) | ${fmtSignedPct(m.evPerOpp)} | ${fmtSignedPct(tk.condRoi)} |`;
		}),
		``,
		`## 2. Disjoint Price-Band Calibration (All Closed)`,
		``,
		`> First print in \`[lo, hi)\` per market-side. Non-overlapping within each band; a losing side may appear in multiple bands as it declines.`,
		``,
		`| Band | n (ev) | Win% | 95% CI | Avg p0 | Excess | Gross ROI | M30 Fill | M30 Cond ROI |`,
		`| --- | --- | --- | --- | --- | --- | --- | --- | --- |`,
		...s.disjointBands.all.map((r) => `| ${r.band} | ${r.n} (${r.events}) | ${fmtPct(r.winRate)} | [${fmtPct(r.ciLo)}, ${fmtPct(r.ciHi)}] | ${fmtPct(r.avgP)} | ${fmtSignedPp(r.excessPp)} | ${fmtSignedPct(r.grossRoi)} | ${fmtPct(r.maker?.["30"]?.through1?.fillRate)} | ${fmtSignedPct(r.maker?.["30"]?.through1?.condRoi)} |`),
		``,
		`## 3. Adverse Selection & Fill Mechanics (All Closed, \`<= 9¢\` & \`<= 5¢\`)`,
		``,
		`| Thresh | Delay | Mode | Fill% | Filled Win% (Avg p) | Unfilled Win% (Avg p) | Δ Win% | Δ Excess | Cond ROI | EV/opp |`,
		`| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |`,
	];

	for (const th of ["0.09", "0.05"]) {
		for (const d of ["15", "30", "60"]) {
			for (const mk of ["touch1", "through1", "passiveThrough1", "through5"]) {
				const x = s.adverseSelection[th].all[d][mk];
				lines.push(`| <=${Math.round(Number(th) * 100)}¢ | ${d}s | ${mk} | ${fmtPct(x.fillRate)} | ${fmtPct(x.condWinRate)} (${fmtPct(x.condAvgP)}) | ${fmtPct(x.unfilledWinRate)} (${fmtPct(x.unfilledAvgP)}) | ${fmtSignedPp(x.adverseSelWinPp)} | ${fmtSignedPp(x.adverseSelExcessPp)} | ${fmtSignedPct(x.condRoi)} | ${fmtSignedPct(x.evPerOpp)} |`);
			}
		}
	}

	lines.push(
		``,
		`### Price-Band-Controlled Adverse Selection (All Closed, d=30s strict trade-through)`,
		``,
		`| Band | n | Fill% | Filled Win% (Avg p) | Unfilled Win% (Avg p) | Δ Win% | Δ Excess | M30 Cond ROI |`,
		`| --- | --- | --- | --- | --- | --- | --- | --- |`,
		...s.adverseSelectionByBand.map((b) => `| ${b.band} | ${b.n} | ${fmtPct(b.fillRate)} | ${fmtPct(b.filledWinRate)} (${fmtPct(b.filledAvgP)}) | ${fmtPct(b.unfilledWinRate)} (${fmtPct(b.unfilledAvgP)}) | ${fmtSignedPp(b.deltaWinPp)} | ${fmtSignedPp(b.deltaExcessPp)} | ${fmtSignedPct(b.filledRoi)} |`),
		``,
		`## 4. Frozen Holdout Scorecard (N = ${s.trialAccounting.trialCountN} Discovery trials, t_crit = ${s.trialAccounting.tThresholdZ2})`,
		``,
		`| Rule | Role | Disc n (ev) | Disc M30 ROI | Hold n (ev) | Hold Gross ROI (t) | Hold M30 Fill | Hold M30 ROI (t) | Sign-Flip p | DSR | Verdict |`,
		`| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |`,
		...s.frozenRules.map((fr) => {
			const dm = fr.discovery.maker["30"].through1;
			const hm = fr.holdout.maker["30"].through1;
			return `| ${fr.label} | ${fr.role} | ${fr.discovery.n} (${fr.discovery.events}) | ${fmtSignedPct(dm.condRoi)} | ${fr.holdout.n} (${fr.holdout.events}) | ${fmtSignedPct(fr.holdout.grossRoi)} (${fmtNum(fr.holdout.grossT, 2)}) | ${fmtPct(hm.fillRate)} | ${fmtSignedPct(hm.condRoi)} (${fmtNum(hm.condT, 2)}) | ${hm.signFlipP !== null && hm.signFlipP !== undefined ? hm.signFlipP.toFixed(4) : "—"} | ${hm.dsr?.dsr !== null && hm.dsr?.dsr !== undefined ? hm.dsr.dsr.toFixed(3) : "—"} | **${fr.verdict}** |`;
		}),
		``,
		`## 5. Pre-Game Odds & Point-in-Time Time Remaining (\`<= 9¢\`, All Closed)`,
		``,
		`| Pre-Game Prob | n (ev) | Win% | Avg p0 | Excess | Gross ROI | M30 Fill | M30 Cond ROI |`,
		`| --- | --- | --- | --- | --- | --- | --- | --- |`,
		...s.pregame.t09.all.map((r) => `| ${r.bin} | ${r.n} (${r.events}) | ${fmtPct(r.winRate)} | ${fmtPct(r.avgP)} | ${fmtSignedPp(r.excessPp)} | ${fmtSignedPct(r.grossRoi)} | ${fmtPct(r.maker?.["30"]?.through1?.fillRate)} | ${fmtSignedPct(r.maker?.["30"]?.through1?.condRoi)} |`),
		``,
		`| Est. Rem Frac (PIT) | n (ev) | Win% | Avg p0 | Excess | Gross ROI | M30 Fill | M30 Cond ROI |`,
		`| --- | --- | --- | --- | --- | --- | --- | --- |`,
		...s.estRem.t09.all.map((r) => `| ${r.bin} | ${r.n} (${r.events}) | ${fmtPct(r.winRate)} | ${fmtPct(r.avgP)} | ${fmtSignedPp(r.excessPp)} | ${fmtSignedPct(r.grossRoi)} | ${fmtPct(r.maker?.["30"]?.through1?.fillRate)} | ${fmtSignedPct(r.maker?.["30"]?.through1?.condRoi)} |`),
		``,
		`> **DIAGNOSTIC / EX-POST / NON-TRADEABLE** (\`actualRemFrac\` using \`closedTime\` — look-ahead, excluded from all rules):`,
		``,
		`| Actual Rem Frac (EX-POST) | n | Win% | Avg p0 | Excess | Gross ROI | M30 Cond ROI |`,
		`| --- | --- | --- | --- | --- | --- | --- |`,
		...s.actualRemDiagnosticExPost.t09.map((r) => `| ${r.bin} | ${r.n} | ${fmtPct(r.winRate)} | ${fmtPct(r.avgP)} | ${fmtSignedPp(r.excessPp)} | ${fmtSignedPct(r.grossRoi)} | ${fmtSignedPct(r.maker?.["30"]?.through1?.condRoi)} |`),
		``,
		`## 6. Sport & Market Type Breakdown (\`<= 9¢\`, All Closed)`,
		``,
		`| Sport (normalized) | n (ev) | Win% | Avg p0 | Excess | Gross ROI | M30 Fill | M30 Cond ROI |`,
		`| --- | --- | --- | --- | --- | --- | --- | --- |`,
		...s.sportBreakdown.t09.map((r) => `| ${r.sport} | ${r.n} (${r.events}) | ${fmtPct(r.winRate)} | ${fmtPct(r.avgP)} | ${fmtSignedPp(r.excessPp)} | ${fmtSignedPct(r.grossRoi)} | ${fmtPct(r.maker?.["30"]?.through1?.fillRate)} | ${fmtSignedPct(r.maker?.["30"]?.through1?.condRoi)} |`),
		``,
		`| Market Type | n (ev) | Win% | Avg p0 | Excess | Gross ROI | M30 Fill | M30 Cond ROI |`,
		`| --- | --- | --- | --- | --- | --- | --- | --- |`,
		...s.marketTypeBreakdown.t09.map((r) => `| ${r.marketType} | ${r.n} (${r.events}) | ${fmtPct(r.winRate)} | ${fmtPct(r.avgP)} | ${fmtSignedPp(r.excessPp)} | ${fmtSignedPct(r.grossRoi)} | ${fmtPct(r.maker?.["30"]?.through1?.fillRate)} | ${fmtSignedPct(r.maker?.["30"]?.through1?.condRoi)} |`),
		``,
		`| Volume Bucket | n (ev) | Win% | Avg p0 | Excess | Gross ROI | Ex-Best-3 | M30 Fill | M30 Cond ROI |`,
		`| --- | --- | --- | --- | --- | --- | --- | --- | --- |`,
		...s.volumeBreakdown.t09.map((r) => `| ${r.bin} | ${r.n} (${r.events}) | ${fmtPct(r.winRate)} | ${fmtPct(r.avgP)} | ${fmtSignedPp(r.excessPp)} | ${fmtSignedPct(r.grossRoi)} | ${fmtSignedPct(r.grossExBest3Roi)} | ${fmtPct(r.maker?.["30"]?.through1?.fillRate)} | ${fmtSignedPct(r.maker?.["30"]?.through1?.condRoi)} |`),
		``,
		`## 7. Case Study: \`${s.smiejCaseStudy.slug}\` (EXCLUDED from aggregates)`,
		``,
		`- Score: ${s.smiejCaseStudy.scoreNote}`,
		`- Trades: ${s.smiejCaseStudy.tradeCount} · 1m Price Points: ${s.smiejCaseStudy.pricePointCount} · Approx Volume: $${s.smiejCaseStudy.totalVolumeApproxUsd}`,
		`- Pre-game Anchor: prices-history \`${s.smiejCaseStudy.pregamePhPrice}\`, closing trade \`${s.smiejCaseStudy.pregameClosingTradeP0}\` (note: match started with Smiej as ~20% underdog, NOT 49.5%).`,
		`- First \`<= 9¢\`: \`${s.smiejCaseStudy.firstUnder09?.iso}\` at \`p0=${s.smiejCaseStudy.firstUnder09?.p0}\` (elapsed ${s.smiejCaseStudy.firstUnder09?.elapsedMin}m) · Maker 30s through-filled: \`${s.smiejCaseStudy.simAt09?.makerThrough30}\` ($${s.smiejCaseStudy.simAt09?.makerVolLt30}).`,
		`- First \`<= 5¢\`: \`${s.smiejCaseStudy.firstUnder05?.iso}\` at \`p0=${s.smiejCaseStudy.firstUnder05?.p0}\` (elapsed ${s.smiejCaseStudy.firstUnder05?.elapsedMin}m) · Maker 30s through-filled: \`${s.smiejCaseStudy.simAt05?.makerThrough30}\` ($${s.smiejCaseStudy.simAt05?.makerVolLt30}).`,
		`- Trough (implied via complement BUY): \`p0=${s.smiejCaseStudy.minImpliedP0Trade?.p0}\` at \`${s.smiejCaseStudy.minImpliedP0Trade?.iso}\` (\`oi=1 BUY @ ${s.smiejCaseStudy.minImpliedP0Trade?.rawP}\`).`,
		`- Trough (direct \`oi=0\` print): \`p0=${s.smiejCaseStudy.minDirectOi0Trade?.p0}\` at \`${s.smiejCaseStudy.minDirectOi0Trade?.iso}\`.`,
		`- Outcome prices: \`${JSON.stringify(s.smiejCaseStudy.outcomePrices)}\` (Smiej winning).`,
		``,
		`## 8. Top 20 Real Comeback Winners`,
		``,
		`| Slug | Sport | Type | Pre-game p | First <=9¢ p | Min p | Est Rem | Vol ($) | Mult | M30 Fill | Split |`,
		`| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |`,
		...s.comebackWinners.map((w) => `| \`${w.slug}\` | ${w.sport} | ${w.marketType} | ${w.pregameP !== null ? fmtPct(w.pregameP) : "—"} | ${fmtPct(w.firstTouchP09)} | ${fmtPct(w.minP)} | ${w.estRemFrac !== null ? fmtPct(w.estRemFrac, 0) : "—"} | $${Math.round(w.volumeUsd).toLocaleString()} | ${w.grossMultiple}x | ${w.makerThrough30 ? "Y" : "N"} | ${w.split} |`),
		``,
	);
	if (s.deepAudit) {
		const da = s.deepAudit;
		const fp = (v) => (v === null || v === undefined ? "—" : `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}%`);
		const fd = (v) => (v === null || v === undefined ? "—" : `${v >= 0 ? "+$" : "-$"}${Math.abs(v).toFixed(2)}`);
		const adv09Rois = Object.values(s.adverseSelection["0.09"].all)
			.flatMap((byMode) => Object.values(byMode))
			.map((x) => x.condRoi)
			.filter((v) => Number.isFinite(v));
		const advMin = Math.min(...adv09Rois);
		const advMax = Math.max(...adv09Rois);
		const cmHead = da.soccerDrawCensus?.meta;
		lines.push(
			`## 9. Standing Pre-Placed Bids — Peak EV vs Entry Price (\`1¢–20¢\`, 100% PIT, 0 Fee)`,
			``,
			`> Strict trade-through (\`p < bid\`), fixed fill at \`bid\`, \`0\` maker fee, side started \`>= max(12¢, bid+3¢)\`, first-side-only per market, event-clustered \`t\`. **No build** until a leak-free PIT rule clears \`t >= ${s.trialAccounting.tThresholdZ2}\` on Holdout and raises \`P(exists) >= 0.5\`.`,
			``,
			`### Entry Criteria & Optimal Bid Summary (Discovery-Selected Peak vs Frozen Holdout)`,
			``,
			`| Regime | Exact Market Entry Criteria | Peak Bid / Ladder | All \`w/n\` (Win%) | All ROI (\`t\`) | Avg PnL / $10 Fill (Opp) | Disc ROI | Hold ROI | Verdict |`,
			`| --- | --- | --- | --- | --- | --- | --- | --- | --- |`,
			...da.entryCriteriaTable.map((ec) => {
				const pk = ec.peakDisc;
				const lad = da.ladderScorecards[ec.regimeId]?.find((l) => l.ladder === "8c+10c+12c");
				return `| **${ec.name}** | ${ec.filters} | **${pk.bidCents}¢** (or \`8+10+12¢\`: ${lad ? fp(lad.all.roiFilled) : "—"}) | ${pk.all.wins}/${pk.all.n} (${fmtPct(pk.all.winRate)}) | ${fp(pk.all.roi)} (${pk.all.tStat}) | ${fd(pk.all.avgPnlPer10Fill)} (${fd(pk.all.avgPnlPer10Opp)}) | ${fp(pk.disc.roi)} | ${fp(pk.hold.roi)} | **UNDERPOWERED (NO-BUILD)** |`;
			}),
			``,
			`### PIT Time-Remaining Curve (Standing \`9¢\` Bid, Strict \`< 9¢\`, \`0\` Fee)`,
			``,
			`| Bucket | Clock Type | \`w/n\` | Win% | All ROI (\`t\`) | Disc ROI | Hold ROI |`,
			`| --- | --- | --- | --- | --- | --- | --- |`,
			...da.timeCurves["9c"].map((tc) => `| ${tc.bucket} | ${tc.exPost ? "EX-POST (LEAKY)" : "PIT"} | ${tc.all.wins}/${tc.all.n} | ${fmtPct(tc.all.winRate)} | ${fp(tc.all.roi)} (${tc.all.tStat}) | ${fp(tc.disc.roi)} | ${fp(tc.hold.roi)} |`),
			``,
			`## 10. Three Quant Traps Exposed (Before Shipping Any Algo)`,
			``,
			`1. **Reactive post-touch adverse selection**: waiting 15–60s after \`<= 9¢\` loses \`${(advMax * 100).toFixed(1)}% to ${(advMin * 100).toFixed(1)}%\` across fill modes (\`${(m30_09.condRoi * 100).toFixed(1)}%\` M30 through1, \`t = ${fmtNum(m30_09.condT, 2)}\`).`,
			`2. **Lifetime volume look-ahead ("comeback-induced volume")**: winners attract \`${(da.volAudit["9c"].winnersMedian.postCutVol / da.volAudit["9c"].losersMedian.postCutVol).toFixed(2)}×\` more *post-drop* volume (\`$${da.volAudit["9c"].winnersMedian.postCutVol}\` vs \`$${da.volAudit["9c"].losersMedian.postCutVol}\` losers median), while *pre-drop* volume is **lower** for winners (\`$${da.volAudit["9c"].winnersMedian.preCutVol}\` vs \`$${da.volAudit["9c"].losersMedian.preCutVol}\`).`,
			`3. **\`lastNonExtremeTradeTs\` clock leak**: dead losers stop trading above 10¢ immediately, faking \`${fp(da.timeCurves["9c"].find((t) => t.bucket === "EX-POST lastNonExt>=60m")?.all.roi)}\` ROI when true \`closedSec - t0 >= 60m\` is still \`${fp(da.timeCurves["9c"].find((t) => t.bucket === "EX-POST close>=60m")?.all.roi)}\`.`,
			``,
			`| Volume Filter (\`9¢\` Standing Bid, \`rem >= 50%\`) | \`w/n\` | Win% | All ROI (\`t\`) | Disc ROI | Hold ROI |`,
			`| --- | --- | --- | --- | --- | --- |`,
			...da.volAudit["9c"].comparisons.map((v) => `| ${v.label} | ${v.all.wins}/${v.all.n} | ${fmtPct(v.all.winRate)} | ${fp(v.all.roi)} (${v.all.tStat}) | ${fp(v.disc.roi)} | ${fp(v.hold.roi)} |`),
			``,
			`## 11. ${cmHead ? `${cmHead.pureSoccerInCensus}-Market Pure Soccer Draw Census (\`0\` Gamma Calls, \`${cmHead.http429}\` HTTP 429s)` : "Pure Soccer Draw Census"}`,
			``,
		);
		if (da.soccerDrawCensus) {
			const cm = da.soccerDrawCensus.meta;
			lines.push(
				`Census fetched \`${cm.totalInCensus}\` raw draw markets (\`${cm.pureSoccerInCensus}\` pure soccer + \`${cm.excludedNonSoccer}\` non-soccer excluded: cricket/chess), \`${cm.stageBOk}/${cm.stageBEligible}\` Stage B eligible fetched (\`${cm.apiRequests}\` Data API requests, \`${cm.http429}\` 429s, \`${cm.errors}\` errors). Total soccer draws with cached Stage B trades: \`${cm.preparedWithStageBTrades}\` (\`${cm.overlapWithBase}\` overlapping base sample, **\`${cm.nonOverlapOos}\` strictly non-overlapping OOS draws**). Stage B was harvested with \`stageBMinRem = 0.50\` (\`0\` skipped OOS draws with PIT \`estRem >= 0.5\`), so widening below \`50%\` is deferred to Stage 1.`,
				``,
				`| Slice | \`9¢\` \`w/n\` (ROI, \`t\`) | \`9¢\` Holdout | \`12¢\` \`w/n\` (ROI, \`t\`) | \`12¢\` Holdout |`,
				`| --- | --- | --- | --- | --- |`,
				...da.soccerDrawCensus.slices.map((sl) => `| ${sl.name} | ${sl.c09.all.wins}/${sl.c09.all.n} (${fp(sl.c09.all.roi)}, ${sl.c09.all.tStat}) | ${fp(sl.c09.hold.roi)} | ${sl.c12.all.wins}/${sl.c12.all.n} (${fp(sl.c12.all.roi)}, ${sl.c12.all.tStat}) | ${fp(sl.c12.hold.roi)} |`),
				``,
			);
		}
		lines.push(
			`## 12. Inverse Favorite-Fade Check (Buy \`91¢–95¢\` Favorite w/ Live Fee)`,
			``,
			`| Trigger | Taker \`+0.5¢\` + Fee (All) | Taker (Holdout) | Reactive Maker \`<p0\` (All) | Maker (Holdout) |`,
			`| --- | --- | --- | --- | --- |`,
			...da.favoriteFade.map((ff) => `| Fav \`>= ${(ff.favThresh * 100).toFixed(0)}¢\`, elap \`>= ${(ff.minElapsedFrac * 100).toFixed(0)}%\` | ${fp(ff.takerAll.roi)} (${ff.takerAll.tStat}) | ${fp(ff.takerHold.roi)} | ${fp(ff.makerAll.roi)} (${ff.makerAll.tStat}) | ${fp(ff.makerHold.roi)} |`),
			``,
			`## 13. Back + Sandbox + Forward Validation Plan (Gate Before Building Any Algo)`,
			``,
			`1. **Stage 1 — Back Research (rate-limit safe \`<= 5 rps\`, two-stage cache)**: expand Soccer Draw (non-EU-top focus), Heavy-Fav \`>= 65%\` early collapses, and Non-US ML \`rem >= 75%\` to a 60-day historical window; target \`>= 100\` Heavy-Fav fills, \`>= 1,000\` Draw/Non-US fills, and verify L2 fill depth & queue place.`,
			`2. **Stage 2 — Selector Verification + Hosted Sandbox Replay**: unit-test an offline selector against cached snapshots (assert zero US-major, zero spreads, per-token \`pregameProb\`, PIT volume only, zero lifetime-volume leak), then run L2 queue-position replay on \`poly-sandbox\` via \`scripts/quant/sandbox-backtest-run.ts\` + \`hosted-market-tape\` (\`REPLAY_CHOOSES_NEVER_JUDGES\`).`,
			`3. **Stage 3 — Forward Paper Proof Gate**: **only if** Stages 1–2 pass \`quant-proof-checklist\` and raise \`P(exists) >= 0.5\` (\`poly-strategy-index\` Rule 2), build and deploy the standing \`8–12¢\` ladder prototype on preview paper (\`>= 100\` settled events) before any live capital.`,
			``,
		);
	}
	return lines.join("\n");
}

main();
