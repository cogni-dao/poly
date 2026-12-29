// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/market-features/streaming-feature-engine`
 * Purpose: Pure, zero-I/O, zero-clock, bounded-memory O(1) streaming feature
 *   engine shared identically by live `facts-feed.ts` and replay
 *   `scripts/quant/catalog-replay-lib.ts` (story.5071 / task.1791071413).
 * Scope: Computes 4 tiers of causal prediction-market microstructure features
 *   without touching frozen `algorithms/market-maker/planner/`.
 * Invariants:
 *   - PURE_AND_CAUSAL — zero I/O, zero `Date.now()`, zero `Math.random()`.
 *     Every snapshot depends strictly on observations with `t <= nowMs`.
 *   - FAIL_CLOSED_NULL — absent L2 levels (`topBids`/`topAsks`), `askDepthWithin2c`,
 *     trades, external fair anchors, or missing/expired `endDateMs` yield `null`,
 *     never synthetic defaults (`obiL5` never falls back to `obiL1`).
 *   - RESET_ON_STEPBACK_OR_INVALID — invalid/null books or backward book clock
 *     jumps reset engine state (`warmedUp: false`).
 *   - BOUNDED_MEMORY — fixed-capacity ring buffers keep memory flat under
 *     20,000+ frames.
 * Links: https://poly.cognidao.org/knowledge/prediction-market-patterns-indicators,
 *   https://poly.cognidao.org/work/items/story.5071,
 *   https://poly.cognidao.org/work/items/task.1791071413
 * @public
 */

export interface StreamingBookLevel {
	readonly price: number;
	readonly size: number;
}

export interface StreamingBookObservation {
	readonly observedAtMs: number;
	readonly bestBid: number;
	readonly bestBidShares: number;
	readonly bestAsk: number;
	readonly bestAskShares: number;
	readonly bidDepthWithin2c?: number | null;
	readonly askDepthWithin2c?: number | null;
	readonly topBids?: readonly StreamingBookLevel[] | null;
	readonly topAsks?: readonly StreamingBookLevel[] | null;
}

export interface StreamingTradeObservation {
	readonly observedAtMs: number;
	readonly price: number;
	readonly size: number;
	readonly side: "BUY" | "SELL";
}

export interface StreamingExternalFairObservation {
	readonly observedAtMs: number;
	readonly pStar: number;
}

export interface StreamingFeatureEngineConfig {
	readonly endDateMs?: number | null;
	readonly ewmaAlpha?: number;
	readonly hawkesBaseline?: number;
	readonly hawkesAlpha?: number;
	readonly hawkesDecayMs?: number;
	readonly cusumSlack?: number;
	readonly warmupMinSamples?: number;
}

export interface StreamingFeatureSnapshot {
	// Tier 1: L1/L2/Trade microstructure
	readonly observedAtMs: number | null;
	readonly mid: number | null;
	readonly spreadCents: number | null;
	readonly microPrice: number | null;
	readonly obiL1: number | null;
	/** Aggregated over `min(5, available)` levels per side; strictly `null` when `topBids` or `topAsks` is absent/empty. */
	readonly obiL5: number | null;
	/** Actual level count consumed on the shallower side of `obiL5` (`null` when `obiL5` is `null`). */
	readonly obiL5Levels: number | null;
	readonly ofi1s: number | null;
	readonly ofi5s: number | null;
	readonly ofi30s: number | null;
	readonly bidDepthWithin2c: number | null;
	readonly askDepthWithin2c: number | null;
	readonly depthImbalance2c: number | null;
	readonly lastTradePrice: number | null;
	readonly lastTradeSide: "BUY" | "SELL" | null;
	readonly lastTradeSize: number | null;
	readonly lastTradeAgeMs: number | null;
	// Tier 2: Multi-horizon logit dynamics & volatility structure
	readonly logitReturn1s: number | null;
	readonly logitReturn5s: number | null;
	readonly logitReturn30s: number | null;
	readonly logitReturn2m: number | null;
	readonly logitReturn10m: number | null;
	readonly logitReturn60m: number | null;
	readonly rv: number | null;
	readonly bv: number | null;
	readonly jumpRatio: number | null;
	readonly efficiencyRatio: number | null;
	readonly varianceRatio5: number | null;
	readonly zDislocation: number | null;
	readonly hawkesLambda: number | null;
	readonly pinGamma: number | null;
	// Tier 3: Change-point & warmup state
	readonly cusumUp: number;
	readonly cusumDown: number;
	readonly sampleCount: number;
	readonly spanMs: number;
	readonly warmedUp: boolean;
	// Tier 4: External fair anchor basis
	readonly externalFairBasisCents: number | null;
	readonly externalFairAgeMs: number | null;
}

export interface StreamingFeatureEngine {
	observeBook(
		obs: StreamingBookObservation | null,
		nowMs?: number,
	): StreamingFeatureSnapshot;
	observeTrade(obs: StreamingTradeObservation): void;
	observeExternalFair(obs: StreamingExternalFairObservation | null): void;
	setEndDateMs(endDateMs: number | null): void;
	snapshot(nowMs: number): StreamingFeatureSnapshot;
	reset(): void;
}

const PROB_MIN = 0.001;
const PROB_MAX = 0.999;
const TAU_FLOOR_MINUTES = 2.0;
const BNS_BIPOWER_CONST = Math.PI / 2;

const RETURN_CAPACITY = 64;

const FAST_BUCKET_MS = 100;
const FAST_RING_LEN = 64; // covers 6.4s at 100ms resolution (1s + 5s lookbacks)
const SLOW_BUCKET_MS = 1_000;
const SLOW_RING_LEN = 3_660; // covers 61m at 1s resolution (30s..60m lookbacks)
const OFI_SLOW_RING_LEN = 64; // covers 64s at 1s resolution (30s OFI lookback)

const HORIZON_1S = 1_000;
const HORIZON_5S = 5_000;
const HORIZON_30S = 30_000;
const HORIZON_2M = 120_000;
const HORIZON_10M = 600_000;
const HORIZON_60M = 3_600_000;

const DEFAULT_EWMA_ALPHA = 0.05;
const DEFAULT_HAWKES_BASELINE = 0.05;
const DEFAULT_HAWKES_ALPHA = 0.25;
const DEFAULT_HAWKES_DECAY_MS = 5_000;
const DEFAULT_CUSUM_SLACK = 0.5;
const DEFAULT_WARMUP_MIN_SAMPLES = 5;

function clamp(value: number, lo: number, hi: number): number {
	return Math.min(hi, Math.max(lo, value));
}

function probToLogit(prob: number): number {
	const p = clamp(prob, PROB_MIN, PROB_MAX);
	return Math.log(p / (1 - p));
}

function isFiniteNonNeg(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isValidBook(
	obs: StreamingBookObservation | null,
): obs is StreamingBookObservation {
	return (
		obs !== null &&
		Number.isFinite(obs.observedAtMs) &&
		obs.observedAtMs >= 0 &&
		Number.isFinite(obs.bestBid) &&
		Number.isFinite(obs.bestAsk) &&
		obs.bestBid > 0 &&
		obs.bestAsk < 1 &&
		obs.bestBid < obs.bestAsk &&
		isFiniteNonNeg(obs.bestBidShares) &&
		isFiniteNonNeg(obs.bestAskShares)
	);
}

function sumTopLevels(
	levels: readonly StreamingBookLevel[] | null | undefined,
): { readonly sum: number; readonly count: number } | null {
	if (!Array.isArray(levels) || levels.length === 0) return null;
	const limit = Math.min(5, levels.length);
	let sum = 0;
	let count = 0;
	for (let i = 0; i < limit; i++) {
		const level = levels[i];
		if (
			!level ||
			!Number.isFinite(level.price) ||
			level.price <= 0 ||
			level.price >= 1 ||
			!isFiniteNonNeg(level.size)
		) {
			return null;
		}
		sum += level.size;
		if (level.size > 0) count += 1;
	}
	return count > 0 ? { sum, count } : null;
}

interface AdditiveRing {
	readonly bucketMs: number;
	readonly length: number;
	readonly buckets: Float64Array;
	readonly sums: Float64Array;
	readonly counts: Uint32Array;
	initialized: boolean;
	lastBucket: number;
}

function createAdditiveRing(bucketMs: number, length: number): AdditiveRing {
	const buckets = new Float64Array(length);
	buckets.fill(Number.NaN);
	return {
		bucketMs,
		length,
		buckets,
		sums: new Float64Array(length),
		counts: new Uint32Array(length),
		initialized: false,
		lastBucket: 0,
	};
}

function resetAdditiveRing(ring: AdditiveRing): void {
	ring.buckets.fill(Number.NaN);
	ring.sums.fill(0);
	ring.counts.fill(0);
	ring.initialized = false;
	ring.lastBucket = 0;
}

function addToAdditiveRing(
	ring: AdditiveRing,
	tMs: number,
	value: number,
): void {
	const bucket = Math.floor(tMs / ring.bucketMs);
	if (!ring.initialized) {
		const idx = ((bucket % ring.length) + ring.length) % ring.length;
		ring.buckets[idx] = bucket;
		ring.sums[idx] = value;
		ring.counts[idx] = 1;
		ring.initialized = true;
		ring.lastBucket = bucket;
		return;
	}
	if (bucket > ring.lastBucket) {
		const gap = bucket - ring.lastBucket;
		const start =
			gap >= ring.length ? bucket - ring.length + 1 : ring.lastBucket + 1;
		for (let b = start; b <= bucket; b++) {
			const idx = ((b % ring.length) + ring.length) % ring.length;
			ring.buckets[idx] = b;
			ring.sums[idx] = 0;
			ring.counts[idx] = 0;
		}
		ring.lastBucket = bucket;
	}
	const idx = ((bucket % ring.length) + ring.length) % ring.length;
	if (ring.buckets[idx] !== bucket) {
		ring.buckets[idx] = bucket;
		ring.sums[idx] = value;
		ring.counts[idx] = 1;
	} else {
		ring.sums[idx] = (ring.sums[idx] as number) + value;
		ring.counts[idx] = (ring.counts[idx] as number) + 1;
	}
}

function sumAdditiveRing(
	ring: AdditiveRing,
	nowMs: number,
	horizonMs: number,
): number | null {
	if (!ring.initialized || !Number.isFinite(nowMs)) return null;
	const endBucket = Math.min(
		ring.lastBucket,
		Math.floor(nowMs / ring.bucketMs),
	);
	const startBucket = Math.max(
		ring.lastBucket - ring.length + 1,
		Math.floor((nowMs - horizonMs) / ring.bucketMs),
	);
	if (startBucket > endBucket) return null;
	let total = 0;
	let matched = 0;
	for (let b = startBucket; b <= endBucket; b++) {
		const idx = ((b % ring.length) + ring.length) % ring.length;
		if (ring.buckets[idx] === b && (ring.counts[idx] as number) > 0) {
			total += ring.sums[idx] as number;
			matched += ring.counts[idx] as number;
		}
	}
	return matched > 0 ? total : null;
}

interface LogitRing {
	readonly bucketMs: number;
	readonly length: number;
	readonly buckets: Float64Array;
	readonly logits: Float64Array;
	initialized: boolean;
	firstBucket: number;
	lastBucket: number;
	lastLogit: number;
}

function createLogitRing(bucketMs: number, length: number): LogitRing {
	const buckets = new Float64Array(length);
	buckets.fill(Number.NaN);
	return {
		bucketMs,
		length,
		buckets,
		logits: new Float64Array(length),
		initialized: false,
		firstBucket: 0,
		lastBucket: 0,
		lastLogit: 0,
	};
}

function resetLogitRing(ring: LogitRing): void {
	ring.buckets.fill(Number.NaN);
	ring.logits.fill(0);
	ring.initialized = false;
	ring.firstBucket = 0;
	ring.lastBucket = 0;
	ring.lastLogit = 0;
}

function writeLogitRing(ring: LogitRing, tMs: number, logit: number): void {
	const bucket = Math.floor(tMs / ring.bucketMs);
	if (!ring.initialized) {
		const idx = ((bucket % ring.length) + ring.length) % ring.length;
		ring.buckets[idx] = bucket;
		ring.logits[idx] = logit;
		ring.initialized = true;
		ring.firstBucket = bucket;
		ring.lastBucket = bucket;
		ring.lastLogit = logit;
		return;
	}
	if (bucket > ring.lastBucket) {
		const gap = bucket - ring.lastBucket;
		if (gap >= ring.length) {
			const start = bucket - ring.length + 1;
			for (let b = start; b < bucket; b++) {
				const idx = ((b % ring.length) + ring.length) % ring.length;
				ring.buckets[idx] = b;
				ring.logits[idx] = ring.lastLogit;
			}
		} else {
			for (let b = ring.lastBucket + 1; b < bucket; b++) {
				const idx = ((b % ring.length) + ring.length) % ring.length;
				ring.buckets[idx] = b;
				ring.logits[idx] = ring.lastLogit;
			}
		}
		ring.lastBucket = bucket;
	}
	const idx = ((bucket % ring.length) + ring.length) % ring.length;
	ring.buckets[idx] = bucket;
	ring.logits[idx] = logit;
	ring.lastLogit = logit;
}

function readLogitReturn(
	ring: LogitRing,
	nowMs: number,
	horizonMs: number,
	currentLogit: number,
): number | null {
	if (!ring.initialized) return null;
	const targetBucket = Math.floor((nowMs - horizonMs) / ring.bucketMs);
	if (targetBucket < ring.firstBucket) return null;
	if (targetBucket > ring.lastBucket) {
		return currentLogit - ring.lastLogit;
	}
	const oldestRetained = ring.lastBucket - ring.length + 1;
	if (targetBucket < oldestRetained) return null;
	const idx = ((targetBucket % ring.length) + ring.length) % ring.length;
	if (ring.buckets[idx] !== targetBucket) return null;
	return currentLogit - (ring.logits[idx] as number);
}

function populationVariance(
	values: Float64Array,
	start: number,
	count: number,
	capacity: number,
): number {
	if (count < 2) return 0;
	let sum = 0;
	for (let i = 0; i < count; i++) {
		sum += values[(start + i) % capacity] as number;
	}
	const mean = sum / count;
	let sq = 0;
	for (let i = 0; i < count; i++) {
		const diff = (values[(start + i) % capacity] as number) - mean;
		sq += diff * diff;
	}
	return sq / count;
}

export function createStreamingFeatureEngine(
	config: StreamingFeatureEngineConfig = {},
): StreamingFeatureEngine {
	let endDateMs: number | null =
		typeof config.endDateMs === "number" && Number.isFinite(config.endDateMs)
			? config.endDateMs
			: null;
	const ewmaAlpha =
		typeof config.ewmaAlpha === "number" &&
		Number.isFinite(config.ewmaAlpha) &&
		config.ewmaAlpha > 0 &&
		config.ewmaAlpha <= 1
			? config.ewmaAlpha
			: DEFAULT_EWMA_ALPHA;
	const hawkesBaseline = isFiniteNonNeg(config.hawkesBaseline)
		? config.hawkesBaseline
		: DEFAULT_HAWKES_BASELINE;
	const hawkesAlpha = isFiniteNonNeg(config.hawkesAlpha)
		? config.hawkesAlpha
		: DEFAULT_HAWKES_ALPHA;
	const hawkesDecayMs =
		typeof config.hawkesDecayMs === "number" &&
		Number.isFinite(config.hawkesDecayMs) &&
		config.hawkesDecayMs > 0
			? config.hawkesDecayMs
			: DEFAULT_HAWKES_DECAY_MS;
	const cusumSlack = isFiniteNonNeg(config.cusumSlack)
		? config.cusumSlack
		: DEFAULT_CUSUM_SLACK;
	const warmupMinSamples =
		typeof config.warmupMinSamples === "number" &&
		Number.isInteger(config.warmupMinSamples) &&
		config.warmupMinSamples >= 1
			? config.warmupMinSamples
			: DEFAULT_WARMUP_MIN_SAMPLES;

	// Book & L1/L2 state
	let hasBook = false;
	let firstBookMs: number | null = null;
	let lastBookMs: number | null = null;
	let lastBid = 0;
	let lastBidShares = 0;
	let lastAsk = 0;
	let lastAskShares = 0;
	let lastMid: number | null = null;
	let lastLogit: number | null = null;
	let lastBidDepth2c: number | null = null;
	let lastAskDepth2c: number | null = null;
	let lastObiL5: number | null = null;
	let lastObiL5Levels: number | null = null;
	let sampleCount = 0;

	// Bounded additive OFI time-bucket rings (zero silent truncation at any update rate)
	const ofiFastRing = createAdditiveRing(FAST_BUCKET_MS, FAST_RING_LEN);
	const ofiSlowRing = createAdditiveRing(SLOW_BUCKET_MS, OFI_SLOW_RING_LEN);

	// Multi-horizon logit rings (O(1) write/read, bounded memory)
	const fastRing = createLogitRing(FAST_BUCKET_MS, FAST_RING_LEN);
	const slowRing = createLogitRing(SLOW_BUCKET_MS, SLOW_RING_LEN);

	// Bounded consecutive logit return ring (64 entries)
	const retBuf = new Float64Array(RETURN_CAPACITY);
	let retHead = 0;
	let retCount = 0;
	const vr5Buf = new Float64Array(RETURN_CAPACITY);

	// EWMA & CUSUM state
	let ewmaMean = 0;
	let ewmaVar = 0;
	let lastZDislocation: number | null = null;
	let cusumUp = 0;
	let cusumDown = 0;

	// Hawkes intensity state
	let hawkesLambda = hawkesBaseline;
	let hawkesLastMs: number | null = null;

	// Trade state (preserved across book snapshots unless reset())
	let lastTradePrice: number | null = null;
	let lastTradeSide: "BUY" | "SELL" | null = null;
	let lastTradeSize: number | null = null;
	let lastTradeObservedAtMs: number | null = null;

	// External fair anchor state
	let extFairPStar: number | null = null;
	let extFairObservedAtMs: number | null = null;

	function resetBookState(): void {
		hasBook = false;
		firstBookMs = null;
		lastBookMs = null;
		lastBid = 0;
		lastBidShares = 0;
		lastAsk = 0;
		lastAskShares = 0;
		lastMid = null;
		lastLogit = null;
		lastBidDepth2c = null;
		lastAskDepth2c = null;
		lastObiL5 = null;
		lastObiL5Levels = null;
		sampleCount = 0;
		resetAdditiveRing(ofiFastRing);
		resetAdditiveRing(ofiSlowRing);
		resetLogitRing(fastRing);
		resetLogitRing(slowRing);
		retHead = 0;
		retCount = 0;
		ewmaMean = 0;
		ewmaVar = 0;
		lastZDislocation = null;
		cusumUp = 0;
		cusumDown = 0;
		hawkesLambda = hawkesBaseline;
		hawkesLastMs = null;
	}

	function reset(): void {
		resetBookState();
		lastTradePrice = null;
		lastTradeSide = null;
		lastTradeSize = null;
		lastTradeObservedAtMs = null;
		extFairPStar = null;
		extFairObservedAtMs = null;
	}

	function exciteHawkes(eventMs: number): void {
		if (hawkesLastMs === null) {
			hawkesLambda = hawkesBaseline + hawkesAlpha;
			hawkesLastMs = eventMs;
			return;
		}
		const dtMs = Math.max(0, eventMs - hawkesLastMs);
		hawkesLambda =
			hawkesBaseline +
			(hawkesLambda - hawkesBaseline) * Math.exp(-dtMs / hawkesDecayMs) +
			hawkesAlpha;
		if (eventMs > hawkesLastMs) {
			hawkesLastMs = eventMs;
		}
	}

	function decayedHawkesAt(nowMs: number): number | null {
		if (hawkesLastMs === null || !Number.isFinite(nowMs)) return null;
		const dtMs = Math.max(0, nowMs - hawkesLastMs);
		return (
			hawkesBaseline +
			(hawkesLambda - hawkesBaseline) * Math.exp(-dtMs / hawkesDecayMs)
		);
	}

	function pushOfi(tMs: number, ofi: number): void {
		addToAdditiveRing(ofiFastRing, tMs, ofi);
		addToAdditiveRing(ofiSlowRing, tMs, ofi);
	}

	function pushReturn(r: number): void {
		if (retCount < RETURN_CAPACITY) {
			const idx = (retHead + retCount) % RETURN_CAPACITY;
			retBuf[idx] = r;
			retCount += 1;
		} else {
			retBuf[retHead] = r;
			retHead = (retHead + 1) % RETURN_CAPACITY;
		}
	}

	function snapshot(nowMs: number): StreamingFeatureSnapshot {
		const validNow = Number.isFinite(nowMs) ? nowMs : (lastBookMs ?? 0);
		const mid = hasBook ? lastMid : null;
		const spreadCents = hasBook ? (lastAsk - lastBid) * 100 : null;
		const l1Total = lastBidShares + lastAskShares;
		const microPrice =
			hasBook && l1Total > 0
				? (lastBid * lastAskShares + lastAsk * lastBidShares) / l1Total
				: null;
		const obiL1 =
			hasBook && l1Total > 0 ? (lastBidShares - lastAskShares) / l1Total : null;

		const depthImbalance2c =
			hasBook &&
			lastBidDepth2c !== null &&
			lastAskDepth2c !== null &&
			lastBidDepth2c + lastAskDepth2c > 0
				? (lastBidDepth2c - lastAskDepth2c) / (lastBidDepth2c + lastAskDepth2c)
				: null;

		// Return-based volatility & structure indicators
		let rv: number | null = null;
		let bv: number | null = null;
		let jumpRatio: number | null = null;
		let efficiencyRatio: number | null = null;
		let varianceRatio5: number | null = null;
		if (hasBook && retCount >= 1) {
			let sumSq = 0;
			let sumAbs = 0;
			let netMove = 0;
			let bipowerSum = 0;
			let prevAbs = 0;
			for (let i = 0; i < retCount; i++) {
				const r = retBuf[(retHead + i) % RETURN_CAPACITY] as number;
				const absR = Math.abs(r);
				sumSq += r * r;
				sumAbs += absR;
				netMove += r;
				if (i >= 1) {
					bipowerSum += absR * prevAbs;
				}
				prevAbs = absR;
			}
			rv = sumSq;
			if (retCount >= 2) {
				bv = BNS_BIPOWER_CONST * bipowerSum;
				if (rv > 0) {
					jumpRatio = clamp(1 - bv / rv, 0, 1);
				}
				if (sumAbs > 0) {
					efficiencyRatio = clamp(Math.abs(netMove) / sumAbs, 0, 1);
				}
			}
			if (retCount >= 10) {
				const var1 = populationVariance(
					retBuf,
					retHead,
					retCount,
					RETURN_CAPACITY,
				);
				const fiveCount = retCount - 4;
				for (let j = 0; j < fiveCount; j++) {
					let acc = 0;
					for (let k = 0; k < 5; k++) {
						acc += retBuf[(retHead + j + k) % RETURN_CAPACITY] as number;
					}
					vr5Buf[j] = acc;
				}
				const var5 = populationVariance(vr5Buf, 0, fiveCount, RETURN_CAPACITY);
				if (var1 > 1e-18) {
					varianceRatio5 = var5 / (5 * var1);
				}
			}
		}

		let pinGamma: number | null = null;
		if (
			hasBook &&
			mid !== null &&
			endDateMs !== null &&
			Number.isFinite(endDateMs) &&
			endDateMs > validNow
		) {
			const p = clamp(mid, PROB_MIN, PROB_MAX);
			const tauMinutes = Math.max(
				TAU_FLOOR_MINUTES,
				(endDateMs - validNow) / 60_000,
			);
			pinGamma = (p * (1 - p)) / Math.sqrt(tauMinutes);
		}

		const spanMs =
			hasBook && firstBookMs !== null && lastBookMs !== null
				? Math.max(0, lastBookMs - firstBookMs)
				: 0;

		const tradeVisible =
			lastTradeObservedAtMs !== null && lastTradeObservedAtMs <= validNow;
		const lastTradeAgeMs = tradeVisible
			? Math.max(0, validNow - (lastTradeObservedAtMs as number))
			: null;

		const extFairVisible =
			extFairObservedAtMs !== null && extFairObservedAtMs <= validNow;
		const externalFairBasisCents =
			hasBook && mid !== null && extFairPStar !== null && extFairVisible
				? (extFairPStar - mid) * 100
				: null;
		const externalFairAgeMs = extFairVisible
			? Math.max(0, validNow - (extFairObservedAtMs as number))
			: null;

		return {
			observedAtMs: hasBook ? lastBookMs : null,
			mid,
			spreadCents,
			microPrice,
			obiL1,
			obiL5: hasBook ? lastObiL5 : null,
			obiL5Levels: hasBook ? lastObiL5Levels : null,
			ofi1s: hasBook
				? sumAdditiveRing(ofiFastRing, validNow, HORIZON_1S)
				: null,
			ofi5s: hasBook
				? sumAdditiveRing(ofiFastRing, validNow, HORIZON_5S)
				: null,
			ofi30s: hasBook
				? sumAdditiveRing(ofiSlowRing, validNow, HORIZON_30S)
				: null,
			bidDepthWithin2c: hasBook ? lastBidDepth2c : null,
			askDepthWithin2c: hasBook ? lastAskDepth2c : null,
			depthImbalance2c,
			lastTradePrice: tradeVisible ? lastTradePrice : null,
			lastTradeSide: tradeVisible ? lastTradeSide : null,
			lastTradeSize: tradeVisible ? lastTradeSize : null,
			lastTradeAgeMs,
			logitReturn1s:
				hasBook && lastLogit !== null
					? readLogitReturn(fastRing, validNow, HORIZON_1S, lastLogit)
					: null,
			logitReturn5s:
				hasBook && lastLogit !== null
					? readLogitReturn(fastRing, validNow, HORIZON_5S, lastLogit)
					: null,
			logitReturn30s:
				hasBook && lastLogit !== null
					? readLogitReturn(slowRing, validNow, HORIZON_30S, lastLogit)
					: null,
			logitReturn2m:
				hasBook && lastLogit !== null
					? readLogitReturn(slowRing, validNow, HORIZON_2M, lastLogit)
					: null,
			logitReturn10m:
				hasBook && lastLogit !== null
					? readLogitReturn(slowRing, validNow, HORIZON_10M, lastLogit)
					: null,
			logitReturn60m:
				hasBook && lastLogit !== null
					? readLogitReturn(slowRing, validNow, HORIZON_60M, lastLogit)
					: null,
			rv,
			bv,
			jumpRatio,
			efficiencyRatio,
			varianceRatio5,
			zDislocation: hasBook ? lastZDislocation : null,
			hawkesLambda: hasBook ? decayedHawkesAt(validNow) : null,
			pinGamma,
			cusumUp,
			cusumDown,
			sampleCount,
			spanMs,
			warmedUp: hasBook && mid !== null && sampleCount >= warmupMinSamples,
			externalFairBasisCents,
			externalFairAgeMs,
		};
	}

	function observeBook(
		obs: StreamingBookObservation | null,
		nowMs?: number,
	): StreamingFeatureSnapshot {
		if (!isValidBook(obs)) {
			resetBookState();
			return snapshot(nowMs ?? 0);
		}
		if (lastBookMs !== null && obs.observedAtMs < lastBookMs) {
			resetBookState();
			if (
				lastTradeObservedAtMs !== null &&
				lastTradeObservedAtMs > obs.observedAtMs
			) {
				lastTradePrice = null;
				lastTradeSide = null;
				lastTradeSize = null;
				lastTradeObservedAtMs = null;
			}
			if (
				extFairObservedAtMs !== null &&
				extFairObservedAtMs > obs.observedAtMs
			) {
				extFairPStar = null;
				extFairObservedAtMs = null;
			}
		}

		const mid = (obs.bestBid + obs.bestAsk) / 2;
		const x = probToLogit(mid);

		if (hasBook) {
			// Cont-Kukanov-Stoikov L1 OFI
			const eBid =
				obs.bestBid > lastBid
					? obs.bestBidShares
					: obs.bestBid === lastBid
						? obs.bestBidShares - lastBidShares
						: -lastBidShares;
			const eAsk =
				obs.bestAsk < lastAsk
					? obs.bestAskShares
					: obs.bestAsk === lastAsk
						? obs.bestAskShares - lastAskShares
						: -lastAskShares;
			pushOfi(obs.observedAtMs, eBid - eAsk);

			if (lastLogit !== null) {
				pushReturn(x - lastLogit);
			}

			// Standardized pre-update innovation for zDislocation + two-sided Page CUSUM
			const std = Math.sqrt(Math.max(0, ewmaVar));
			if (sampleCount >= 2 && ewmaVar > 1e-12) {
				const z = (x - ewmaMean) / std;
				lastZDislocation = z;
				cusumUp = Math.max(0, cusumUp + z - cusumSlack);
				cusumDown = Math.max(0, cusumDown - z - cusumSlack);
			} else {
				lastZDislocation = null;
			}
			const delta = x - ewmaMean;
			ewmaMean += ewmaAlpha * delta;
			ewmaVar = Math.max(
				0,
				(1 - ewmaAlpha) * (ewmaVar + ewmaAlpha * delta * delta),
			);
		} else {
			firstBookMs = obs.observedAtMs;
			ewmaMean = x;
			ewmaVar = 0;
			lastZDislocation = null;
		}

		const bidDepth2c = isFiniteNonNeg(obs.bidDepthWithin2c)
			? obs.bidDepthWithin2c
			: null;
		const askDepth2c = isFiniteNonNeg(obs.askDepthWithin2c)
			? obs.askDepthWithin2c
			: null;

		const bids5 = sumTopLevels(obs.topBids);
		const asks5 = sumTopLevels(obs.topAsks);
		if (bids5 !== null && asks5 !== null && bids5.sum + asks5.sum > 0) {
			lastObiL5 = (bids5.sum - asks5.sum) / (bids5.sum + asks5.sum);
			lastObiL5Levels = Math.min(bids5.count, asks5.count);
		} else {
			lastObiL5 = null;
			lastObiL5Levels = null;
		}

		writeLogitRing(fastRing, obs.observedAtMs, x);
		writeLogitRing(slowRing, obs.observedAtMs, x);
		exciteHawkes(obs.observedAtMs);

		hasBook = true;
		lastBookMs = obs.observedAtMs;
		lastBid = obs.bestBid;
		lastBidShares = obs.bestBidShares;
		lastAsk = obs.bestAsk;
		lastAskShares = obs.bestAskShares;
		lastMid = mid;
		lastLogit = x;
		lastBidDepth2c = bidDepth2c;
		lastAskDepth2c = askDepth2c;
		sampleCount += 1;

		return snapshot(nowMs ?? obs.observedAtMs);
	}

	function observeTrade(obs: StreamingTradeObservation): void {
		if (
			!obs ||
			(obs.side !== "BUY" && obs.side !== "SELL") ||
			!Number.isFinite(obs.price) ||
			obs.price <= 0 ||
			obs.price >= 1 ||
			!Number.isFinite(obs.size) ||
			obs.size <= 0 ||
			!Number.isFinite(obs.observedAtMs) ||
			obs.observedAtMs <= 0
		) {
			return;
		}
		if (
			lastTradeObservedAtMs !== null &&
			obs.observedAtMs < lastTradeObservedAtMs
		) {
			return;
		}
		lastTradePrice = obs.price;
		lastTradeSide = obs.side;
		lastTradeSize = obs.size;
		lastTradeObservedAtMs = obs.observedAtMs;
		exciteHawkes(obs.observedAtMs);
	}

	function observeExternalFair(
		obs: StreamingExternalFairObservation | null,
	): void {
		if (
			obs === null ||
			!Number.isFinite(obs.pStar) ||
			obs.pStar <= 0 ||
			obs.pStar >= 1 ||
			!Number.isFinite(obs.observedAtMs) ||
			obs.observedAtMs <= 0
		) {
			extFairPStar = null;
			extFairObservedAtMs = null;
			return;
		}
		extFairPStar = obs.pStar;
		extFairObservedAtMs = obs.observedAtMs;
	}

	function setEndDateMs(nextEndDateMs: number | null): void {
		endDateMs =
			typeof nextEndDateMs === "number" && Number.isFinite(nextEndDateMs)
				? nextEndDateMs
				: null;
	}

	return {
		observeBook,
		observeTrade,
		observeExternalFair,
		setEndDateMs,
		snapshot,
		reset,
	};
}
