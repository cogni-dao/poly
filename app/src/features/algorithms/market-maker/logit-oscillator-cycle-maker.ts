// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Pure resting post-only logit oscillator cycle planner (`cycleMode: "logit_oscillator"`).
 * Zero I/O, zero clocks, zero randomness. Enforces NEVER_CROSS, NEVER_SHORT,
 * ZERO_SELL_OVER_RESERVATION, NO_PING_PONG, and calm rewards-band alignment.
 * Links:
 *   https://poly.cognidao.org/knowledge/oscillator-cycle-maker-mechanics
 *   https://poly.cognidao.org/knowledge/oscillator-cycle-maker-visual
 *   https://poly.cognidao.org/knowledge/poly-algorithm-contract
 *   https://poly.cognidao.org/knowledge/trader-0x831449c4
 */

import type { AlgorithmReasonClass } from "../contract";
import {
	ageIsFresh,
	isDepthCollapsePauseActive,
	isMarketMakerEarlyLive,
	MARKET_MAKER_BOOK_WINDOW_MS,
	MARKET_MAKER_NOT_STARTED_PERIODS,
	MARKET_MAKER_STALE_AFTER_MS,
	MARKET_MAKER_VENUE_MIN_ORDER_USDC,
	type MarketMakerBookFrame,
	type MarketMakerBookTop,
	type MarketMakerQuote,
	type MarketMakerTokenFacts,
	type MarketMakerTokenMetadata,
	type PairHeldSide,
	tickScale,
	toTicks,
	unmatchedHeavyBasis,
} from "./planner/plan";
import {
	computeNetExposureCapBasis,
	flooredSellSizeUsdc,
	type MarketMakerExternalFairFact,
	type MarketMakerV3Cancel,
	type MarketMakerV3Config,
	type MarketMakerV3Diagnostics,
	type MarketMakerV3Input,
	type MarketMakerV3OwnOrder,
	type MarketMakerV3SellQuote,
	type V3IntelligentPlan,
} from "./v3-intelligent";

const EPS = 1e-9;
const TICK_EPS = 1e-6;
const CAP_DUST = 0.05;
const P_LO = 0.01;
const P_HI = 0.99;
const SIGMA_LO = 0.04;
const SIGMA_HI = 0.6;
const NOMINAL_MS = 9_000_000;
const BNS = Math.PI / 2;

export const LOGIT_OSCILLATOR_CYCLE_REASONS = [
	"osc_cycle_quoted",
	"osc_toxicity_freeze",
	"osc_late_reduce_unwind",
	"osc_rewards_quoted",
	"osc_no_eligible_leg",
] as const;

export type LogitOscillatorCycleReason =
	(typeof LOGIT_OSCILLATOR_CYCLE_REASONS)[number];

export const LOGIT_OSCILLATOR_CYCLE_REASON_CLASSES = Object.freeze({
	osc_cycle_quoted: "acting",
	osc_toxicity_freeze: "expected_hold",
	osc_late_reduce_unwind: "acting",
	osc_rewards_quoted: "acting",
	osc_no_eligible_leg: "expected_hold",
} as const satisfies Record<LogitOscillatorCycleReason, AlgorithmReasonClass>);

export type LogitOscillatorAnchorMode = "external_only" | "micro_hybrid";
export type LogitOscillatorSellCycleMode =
	| "mark_as"
	| "tp_anchored"
	| "hybrid_unmatched";

export interface LogitOscillatorFeatureSnapshot {
	readonly microPrice?: number | null;
	readonly obiL1?: number | null;
	readonly jumpRatio?: number | null;
	readonly efficiencyRatio?: number | null;
	readonly rv?: number | null;
	readonly logitReturn5s?: number | null;
	readonly pinGamma?: number | null;
}

export interface LogitOscillatorCycleConfig {
	readonly cycleMode?: "logit_oscillator" | undefined;
	readonly anchorMode?: LogitOscillatorAnchorMode | undefined;
	readonly sellCycleMode?: LogitOscillatorSellCycleMode | undefined;
	readonly baseHalfSpreadCents?: number | undefined;
	readonly sellSpreadMult?: number | undefined;
	readonly takeProfitCents?: number | undefined;
	readonly minCycleSpreadTicks?: number | undefined;
	readonly buyLadderLevels?: number | undefined;
	readonly sellLadderLevels?: number | undefined;
	readonly ladderStepTicks?: number | undefined;
	readonly ladderSizeMult?: number | undefined;
	readonly obiSkewLogit?: number | undefined;
	readonly oscillatorWeight?: number | undefined;
	readonly driftFreezeLogit?: number | undefined;
	readonly jumpFreezeThreshold?: number | undefined;
	readonly depthCollapseRatio?: number | undefined;
	readonly requoteHysteresisTicks?: number | undefined;
	readonly biasMaxFrac?: number | undefined;
	readonly biasTimeExponent?: number | undefined;
	readonly biasMinProbEdge?: number | undefined;
	readonly lateReduceRho?: number | undefined;
	readonly rewardsBandCents?: number | undefined;
	readonly rewardsMinClipShares?: number | undefined;
	readonly minObiBuy?: number | undefined;
	readonly postFillCooldownMs?: number | undefined;
	readonly sellStopLossCents?: number | undefined;
	readonly minL1DepthShares?: number | undefined;
	readonly invSkewLogit?: number | undefined;
	readonly sellReleaseClips?: number | undefined;
	readonly biasHoldCore?: boolean | undefined;
	readonly minOpenPrice?: number | undefined;
	readonly maxOpenPrice?: number | undefined;
	readonly preserveLockedPairs?: boolean | undefined;
	readonly staleUnwindAfterMs?: number | undefined;
	readonly staleUnwindLossCents?: number | undefined;
}

export type LogitOscillatorCycleInput = MarketMakerV3Input & {
	readonly features?:
		| Readonly<Record<string, LogitOscillatorFeatureSnapshot>>
		| undefined;
};

type Cfg = MarketMakerV3Config & LogitOscillatorCycleConfig;
type Top = { bid: number; ask: number };

const EMPTY_DIAG: MarketMakerV3Diagnostics = Object.freeze({
	pStarA: null,
	pStarB: null,
	sigmaB: null,
	sigmaSource: null,
	tau: null,
	qNorm: null,
	skewRaw: null,
	skewClipped: null,
	deltaLogit: null,
	xResA: null,
	xResB: null,
	queueCapTicksA: null,
	queueCapTicksB: null,
	queueFloorAskTicks: null,
	bidA: null,
	bidB: null,
	sellAsk: null,
	sellTokenId: null,
	unmatchedShares: [],
	sizeShares: null,
	heldCostUsdc: null,
	plannedCostUsdc: null,
	spreadTicks: [],
	withheldTokenIds: [],
	adverseFrozenTokenId: null,
	sourceId: null,
	externalFairAgeMs: null,
});

const cl = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const fp = (v: unknown): v is number =>
	typeof v === "number" && Number.isFinite(v) && v > 0;
const fn0 = (v: unknown): v is number =>
	typeof v === "number" && Number.isFinite(v) && v >= 0;
const lgt = (p: number) => {
	const c = cl(p, P_LO, P_HI);
	return Math.log(c / (1 - c));
};
const sig = (x: number) =>
	x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x));
const r6 = (v: number) => Number(v.toFixed(6));
const px = (t: number, s: number) =>
	Number((t / s).toFixed(Math.max(0, Math.ceil(Math.log10(s)))));
const cmpO = (a: { orderId: string }, b: { orderId: string }) =>
	a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0;
const cmpT = (a: { tokenId: string }, b: { tokenId: string }) =>
	a.tokenId < b.tokenId ? -1 : a.tokenId > b.tokenId ? 1 : 0;

function cancelAll(
	orders: readonly MarketMakerV3OwnOrder[],
	reason: MarketMakerV3Cancel["reason"],
): MarketMakerV3Cancel[] {
	return orders
		.filter(
			(o) =>
				typeof o?.orderId === "string" &&
				typeof o?.tokenId === "string" &&
				Number.isFinite(o?.level),
		)
		.sort(cmpO)
		.map((o) => ({
			orderId: o.orderId,
			tokenId: o.tokenId,
			level: o.level,
			reason,
		}));
}

function halt(
	status: "blocked" | "refused",
	orders: readonly MarketMakerV3OwnOrder[],
	reason: V3IntelligentPlan["reason"],
	detail: string,
	diagnostics: MarketMakerV3Diagnostics = EMPTY_DIAG,
): V3IntelligentPlan {
	return {
		status,
		reason,
		detail,
		quotes: [],
		intents: [],
		sellIntents: [],
		takes: [],
		cancels: cancelAll(orders, reason),
		diagnostics,
	};
}

function sumHeld(input: MarketMakerV3Input, tokenId: string): PairHeldSide {
	const rows = (input.account?.holdings ?? []).filter(
		(h) => h.tokenId === tokenId && fn0(h.shares) && fn0(h.costUsdc),
	);
	const withLots = rows.length > 0 && rows.every((h) => h.lots !== undefined);
	return {
		shares: rows.reduce((s, h) => s + h.shares, 0),
		costUsdc: rows.reduce((s, h) => s + h.costUsdc, 0),
		...(withLots ? { lots: rows.flatMap((h) => h.lots ?? []) } : {}),
	};
}

function validExt(f: MarketMakerExternalFairFact | null | undefined) {
	if (
		!f ||
		typeof f.sourceId !== "string" ||
		!f.sourceId.trim() ||
		!fp(f.pStar) ||
		f.pStar >= 1
	) {
		return null;
	}
	return f;
}

function histDyn(
	hist: readonly MarketMakerBookFrame[] | undefined,
	nowMs: number,
	mid: number,
	scale: number,
) {
	const cut = nowMs - MARKET_MAKER_BOOK_WINDOW_MS;
	const fs = (hist ?? [])
		.filter(
			(f) =>
				Number.isFinite(f.observedAtMs) &&
				f.observedAtMs <= nowMs &&
				f.observedAtMs >= cut &&
				Number.isFinite(f.bestBid) &&
				Number.isFinite(f.bestAsk) &&
				f.bestBid > 0 &&
				f.bestBid < f.bestAsk &&
				f.bestAsk < 1,
		)
		.sort((a, b) => a.observedAtMs - b.observedAtMs);
	let maxD = 0;
	for (const f of fs)
		if (fn0(f.bidDepthWithin2c) && f.bidDepthWithin2c > maxD)
			maxD = f.bidDepthWithin2c;
	const lastD = fs[fs.length - 1]?.bidDepthWithin2c;
	const lastDepth = fn0(lastD) ? lastD : null;
	const dRatio =
		maxD > 0 && lastDepth !== null ? cl(lastDepth / maxD, 0, 1) : 1;
	let vel = 0;
	let rv = 0;
	let jump = 0;
	let eff = 0;
	let stoch = 0;
	if (fs.length >= 2) {
		let minM = mid;
		let maxM = mid;
		let sumAbs = 0;
		let bp = 0;
		let prev = 0;
		const mids = fs.map((f) => (f.bestBid + f.bestAsk) / 2);
		for (let i = 0; i < mids.length; i++) {
			const mi = mids[i] as number;
			if (mi < minM) minM = mi;
			if (mi > maxM) maxM = mi;
			if (i >= 1) {
				const r = lgt(mi) - lgt(mids[i - 1] as number);
				rv += r * r;
				const a = Math.abs(r);
				sumAbs += a;
				if (i >= 2) bp += a * prev;
				prev = a;
			}
		}
		vel = lgt(mids[mids.length - 1] as number) - lgt(mids[0] as number);
		const M = mids.length - 1;
		jump =
			M >= 2 && rv > 1e-12 ? cl(1 - ((M / (M - 1)) * BNS * bp) / rv, 0, 1) : 0;
		eff = sumAbs > 1e-12 ? cl(Math.abs(vel) / sumAbs, 0, 1) : 0;
		if (maxM - minM >= 1 / scale)
			stoch = cl((2 * (mid - minM)) / (maxM - minM) - 1, -1, 1);
	}
	return { vel, rv, jump, eff, stoch, dRatio, lastDepth };
}

function toxicity(
	vel: number,
	jump: number,
	eff: number,
	obi: number,
	drift: number,
	jTh: number,
) {
	const isJump =
		(jump >= jTh && Math.abs(vel) >= drift * 0.6) ||
		Math.abs(vel) >= drift * 1.5;
	const isUp = (vel >= drift && eff >= 0.65) || (obi >= 0.7 && vel > 0);
	const isDn = (vel <= -drift && eff >= 0.65) || (obi <= -0.7 && vel < 0);
	return { isJump, isUp, isDn };
}

export function staleOwnedLogitOscillatorOrders(
	input: Pick<
		LogitOscillatorCycleInput,
		"nowMs" | "tokens" | "ownOrders" | "externalFair"
	>,
	cfg: Cfg,
): MarketMakerV3Cancel[] {
	if (
		!input.ownOrders.length ||
		input.tokens.length !== 2 ||
		!Number.isFinite(input.nowMs)
	)
		return [];
	const [tokA, tokB] = input.tokens;
	if (!tokA || !tokB || !tokA.metadata) return [];
	const scale = tickScale(tokA.metadata.tickSize);
	if (!scale || (tokB.metadata && tickScale(tokB.metadata.tickSize) !== scale))
		return [];
	const tops: Top[] = [];
	for (const tok of [tokA, tokB]) {
		const b = tok.book;
		if (
			!b ||
			b.bestBid === null ||
			b.bestAsk === null ||
			!ageIsFresh(b.observedAtMs, input.nowMs, MARKET_MAKER_STALE_AFTER_MS.book)
		)
			return [];
		const bid = toTicks(b.bestBid, scale);
		const ask = toTicks(b.bestAsk, scale);
		if (
			bid === null ||
			ask === null ||
			bid < 1 ||
			ask > scale - 1 ||
			bid >= ask
		)
			return [];
		tops.push({ bid, ask });
	}
	const [topA, topB] = tops as [Top, Top];
	const d = histDyn(
		tokA.bookHistory,
		input.nowMs,
		(topA.bid + topA.ask) / (2 * scale),
		scale,
	);
	const tox = toxicity(
		d.vel,
		d.jump,
		d.eff,
		0,
		cfg.driftFreezeLogit ?? 0.12,
		cfg.jumpFreezeThreshold ?? 0.85,
	);
	const out: MarketMakerV3Cancel[] = [];
	for (const o of input.ownOrders) {
		const isA = o.tokenId === tokA.tokenId;
		if (!isA && o.tokenId !== tokB.tokenId) continue;
		const top = isA ? topA : topB;
		const side = o.side ?? "BUY";
		const ticks = toTicks(o.limitPrice, scale);
		if (
			ticks === null ||
			(side === "BUY" ? top.ask <= ticks : top.bid >= ticks)
		) {
			out.push({
				orderId: o.orderId,
				tokenId: o.tokenId,
				level: o.level,
				reason: "stale_bid",
			});
		} else if (
			side === "BUY" &&
			(tox.isJump || (tox.isUp && !isA) || (tox.isDn && isA))
		) {
			out.push({
				orderId: o.orderId,
				tokenId: o.tokenId,
				level: o.level,
				reason: "osc_toxicity_freeze",
			});
		}
	}
	return out.sort(cmpO);
}

export function planLogitOscillatorCycle(
	input: LogitOscillatorCycleInput,
	cfg: Cfg,
): V3IntelligentPlan {
	const own = Array.isArray(input.ownOrders) ? input.ownOrders : [];
	if (
		!fp(cfg.pairSum) ||
		cfg.pairSum >= 2 ||
		!fp(cfg.sizeShares) ||
		!fp(cfg.maxSpreadCents) ||
		!fp(cfg.inventoryCapShares) ||
		!fp(cfg.marketCapUsd) ||
		(cfg.minFairPrice !== undefined &&
			cfg.maxFairPrice !== undefined &&
			cfg.minFairPrice >= cfg.maxFairPrice) ||
		(cfg.minOpenPrice !== undefined &&
			cfg.maxOpenPrice !== undefined &&
			cfg.minOpenPrice >= cfg.maxOpenPrice) ||
		(cfg.minOpenPrice !== undefined &&
			(!Number.isFinite(cfg.minOpenPrice) || cfg.minOpenPrice >= 1)) ||
		(cfg.maxOpenPrice !== undefined &&
			(!Number.isFinite(cfg.maxOpenPrice) || cfg.maxOpenPrice <= 0))
	) {
		return halt("blocked", own, "invalid_input", "config");
	}
	const ordersOk = own.every(
		(o) =>
			o &&
			typeof o === "object" &&
			typeof o.orderId === "string" &&
			o.orderId.length > 0 &&
			typeof o.tokenId === "string" &&
			o.tokenId.length > 0 &&
			Number.isInteger(o.level) &&
			o.level >= 0 &&
			fp(o.limitPrice) &&
			o.limitPrice < 1 &&
			fp(o.shares) &&
			(o.side === undefined || o.side === "BUY" || o.side === "SELL"),
	);
	if (
		!Number.isFinite(input.nowMs) ||
		!input.conditionId ||
		!Array.isArray(input.tokens) ||
		input.tokens.length !== 2 ||
		!Array.isArray(input.ownOrders) ||
		!ordersOk
	) {
		return halt("blocked", own, "invalid_input", "shape");
	}
	const [tokA, tokB] = input.tokens as [
		MarketMakerTokenFacts,
		MarketMakerTokenFacts,
	];
	if (!tokA.tokenId || !tokB.tokenId || tokA.tokenId === tokB.tokenId)
		return halt("blocked", own, "invalid_input", "token_identity");
	const now = input.nowMs;
	for (const t of [tokA, tokB]) {
		if (!t.metadata) return halt("blocked", own, "missing_facts", "metadata");
		if (
			!ageIsFresh(
				t.metadata.observedAtMs,
				now,
				MARKET_MAKER_STALE_AFTER_MS.metadata,
			)
		)
			return halt("blocked", own, "stale_facts", "metadata");
	}
	const metaA = tokA.metadata as MarketMakerTokenMetadata;
	const metaB = tokB.metadata as MarketMakerTokenMetadata;
	const scale = tickScale(metaA.tickSize);
	if (!scale || tickScale(metaB.tickSize) !== scale)
		return halt("blocked", own, "invalid_input", "tick_size");
	if (!fp(metaA.minOrderShares) || !fp(metaB.minOrderShares))
		return halt("blocked", own, "invalid_input", "min_order_shares");
	if (!input.account) return halt("blocked", own, "missing_facts", "account");
	if (
		!ageIsFresh(
			input.account.observedAtMs,
			now,
			MARKET_MAKER_STALE_AFTER_MS.account,
		)
	)
		return halt("blocked", own, "stale_facts", "account");
	if (!input.account.holdings.every((h) => fn0(h.shares) && fn0(h.costUsdc)))
		return halt("blocked", own, "invalid_input", "holdings");
	if (input.account.foreignExposure.length > 0)
		return halt("refused", own, "other_algorithm_position", "foreign_exposure");
	if (metaA.acceptingOrders === false || metaB.acceptingOrders === false)
		return halt("refused", own, "game_over", "not_accepting_orders");
	const gFresh =
		input.game !== null &&
		ageIsFresh(input.game.observedAtMs, now, MARKET_MAKER_STALE_AFTER_MS.game);
	if (
		gFresh &&
		(input.game?.ended === true || input.game?.lifecyclePhase === "terminal")
	)
		return halt("refused", own, "game_over", "game_ended");
	if (cfg.entryPhase !== "always_open_until_expiry") {
		if (!input.game) return halt("blocked", own, "missing_facts", "game_state");
		if (!gFresh) return halt("blocked", own, "stale_facts", "game_state");
		if (
			input.game.startedAtMs === null ||
			!Number.isFinite(input.game.startedAtMs)
		)
			return halt("refused", own, "pre_game", "start_unknown");
		const per = input.game.period?.trim().toUpperCase() ?? null;
		if (per && MARKET_MAKER_NOT_STARTED_PERIODS.has(per))
			return halt("refused", own, "pre_game", "period_not_started");
		if (
			input.game.startedAtMs > now &&
			!isMarketMakerEarlyLive(
				per,
				input.game.endedConfirmed === true,
				input.game.lifecyclePhase,
			)
		) {
			return halt("refused", own, "pre_game", "not_started");
		}
	}

	const tops: Top[] = [];
	for (const t of [tokA, tokB]) {
		const b = t.book;
		if (!b) return halt("blocked", own, "missing_facts", "book");
		if (!ageIsFresh(b.observedAtMs, now, MARKET_MAKER_STALE_AFTER_MS.book))
			return halt("blocked", own, "stale_facts", "book");
		if (b.bestBid === null || b.bestAsk === null)
			return halt("blocked", own, "one_sided_book", t.tokenId);
		const bid = toTicks(b.bestBid, scale);
		const ask = toTicks(b.bestAsk, scale);
		if (bid === null || ask === null || bid < 1 || ask > scale - 1)
			return halt("blocked", own, "invalid_input", "book_price");
		if (bid >= ask) return halt("blocked", own, "crossed_book", t.tokenId);
		tops.push({ bid, ask });
	}
	const [topA, topB] = tops as [Top, Top];
	const spreadTicks: readonly [number, number] = [
		topA.ask - topA.bid,
		topB.ask - topB.bid,
	];
	if (isDepthCollapsePauseActive(tokA, tokB, now, cfg.depthCollapsePauseMs)) {
		return halt(
			"refused",
			own,
			"depth_collapse_pause",
			"dual_bid_depth_collapse",
			{ ...EMPTY_DIAG, spreadTicks },
		);
	}

	const bA = tokA.book as MarketMakerBookTop;
	const bB = tokB.book as MarketMakerBookTop;
	const mA = (topA.bid + topA.ask) / (2 * scale);
	const mB = (topB.bid + topB.ask) / (2 * scale);
	const midA = (mA + (1 - mB)) / 2;
	const bsA = fp(bA.bestBidShares) ? bA.bestBidShares : 0;
	const asA = fp(bA.bestAskShares) ? bA.bestAskShares : 0;
	const bsB = fp(bB.bestBidShares) ? bB.bestBidShares : 0;
	const asB = fp(bB.bestAskShares) ? bB.bestAskShares : 0;
	const totA = bsA + asA;
	const totB = bsB + asB;
	const obiA = totA > 0 ? (bsA - asA) / totA : 0;
	const obiB = totB > 0 ? (bsB - asB) / totB : 0;
	const obiNet = cl((obiA - obiB) / 2, -1, 1);
	const microA =
		totA > 0
			? ((topA.bid / scale) * asA + (topA.ask / scale) * bsA) / totA
			: mA;
	const microB =
		totB > 0
			? ((topB.bid / scale) * asB + (topB.ask / scale) * bsB) / totB
			: mB;
	const pMicroA = cl(0.5 * (microA + (1 - microB)), P_LO, P_HI);

	const anchorMode = cfg.anchorMode ?? "micro_hybrid";
	const extValid = validExt(input.externalFair);
	const extFresh =
		extValid &&
		ageIsFresh(extValid.observedAtMs, now, cfg.maxFeedAgeMs ?? 1_000)
			? extValid
			: null;
	if (anchorMode === "external_only" && !extFresh) {
		return halt(
			"blocked",
			own,
			extValid ? "external_fair_stale" : "external_fair_missing",
			"external_fair",
			{
				...EMPTY_DIAG,
				spreadTicks,
				externalFairAgeMs: extValid
					? Math.round(now - extValid.observedAtMs)
					: null,
			},
		);
	}
	const pFairA = extFresh
		? anchorMode === "external_only"
			? extFresh.pStar
			: cl(0.65 * extFresh.pStar + 0.35 * pMicroA, P_LO, P_HI)
		: pMicroA;
	const extBasisCents = extFresh ? (extFresh.pStar - midA) * 100 : null;

	const held: readonly [PairHeldSide, PairHeldSide] = [
		sumHeld(input, tokA.tokenId),
		sumHeld(input, tokB.tokenId),
	];
	const dA = histDyn(tokA.bookHistory, now, midA, scale);
	const dB = histDyn(tokB.bookHistory, now, 1 - midA, scale);
	const ef = input.features?.[tokA.tokenId];
	const vel =
		ef &&
		typeof ef.logitReturn5s === "number" &&
		Number.isFinite(ef.logitReturn5s)
			? ef.logitReturn5s
			: dA.vel;
	const rv = ef && fn0(ef.rv) ? ef.rv : dA.rv;
	const jump =
		ef && typeof ef.jumpRatio === "number" && Number.isFinite(ef.jumpRatio)
			? cl(ef.jumpRatio, 0, 1)
			: dA.jump;
	const eff =
		ef &&
		typeof ef.efficiencyRatio === "number" &&
		Number.isFinite(ef.efficiencyRatio)
			? cl(ef.efficiencyRatio, 0, 1)
			: dA.eff;
	const sigmaLogit =
		extFresh?.sigmaModel && extFresh.sigmaModel > 0
			? cl(extFresh.sigmaModel, SIGMA_LO, SIGMA_HI)
			: cl(Math.sqrt(rv), SIGMA_LO, SIGMA_HI);

	const zMicro = cl(
		(pMicroA - midA) / Math.max((topA.ask - topA.bid) / (2 * scale), 1 / scale),
		-1,
		1,
	);
	let pRefA: number | null = null;
	if (held[0].shares > CAP_DUST)
		pRefA =
			unmatchedHeavyBasis(held[0], held[0].shares) ??
			held[0].costUsdc / held[0].shares;
	else if (held[1].shares > CAP_DUST)
		pRefA =
			1 -
			(unmatchedHeavyBasis(held[1], held[1].shares) ??
				held[1].costUsdc / held[1].shares);
	else if (extFresh) pRefA = extFresh.pStar;
	else {
		let oldMs = Number.POSITIVE_INFINITY;
		for (const o of own) {
			if (
				typeof o.fairAtPlacement === "number" &&
				o.fairAtPlacement > 0 &&
				o.fairAtPlacement < 1 &&
				typeof o.placedAtMs === "number" &&
				Number.isFinite(o.placedAtMs) &&
				o.placedAtMs < oldMs
			) {
				oldMs = o.placedAtMs;
				pRefA =
					o.tokenId === tokA.tokenId
						? o.fairAtPlacement
						: 1 - o.fairAtPlacement;
			}
		}
	}
	const zAnchor =
		pRefA !== null && pRefA > 0 && pRefA < 1
			? cl((lgt(midA) - lgt(pRefA)) / 0.15, -1, 1)
			: 0;
	const oscA = cl(0.45 * dA.stoch + 0.35 * zAnchor - 0.2 * zMicro, -1, 1);

	let rhoTime: number | null = null;
	if (
		typeof input.endDateMs === "number" &&
		Number.isFinite(input.endDateMs) &&
		typeof cfg.lookaheadMs === "number" &&
		cfg.lookaheadMs > 0
	) {
		rhoTime = cl(1 - (input.endDateMs - now) / cfg.lookaheadMs, 0, 1);
	} else if (
		input.game &&
		typeof input.game.startedAtMs === "number" &&
		Number.isFinite(input.game.startedAtMs)
	) {
		rhoTime = cl((now - input.game.startedAtMs) / NOMINAL_MS, 0, 1);
	}
	const rhoProb = cl((Math.abs(pFairA - 0.5) - 0.1) / 0.35, 0, 1);
	const rho =
		rhoTime !== null ? cl(0.65 * rhoTime + 0.35 * rhoProb, 0, 1) : rhoProb;

	const tox = toxicity(
		vel,
		jump,
		eff,
		obiNet,
		cfg.driftFreezeLogit ?? 0.12,
		cfg.jumpFreezeThreshold ?? 0.85,
	);
	const gamma = cfg.gamma ?? 0.5;
	const skewMax = cfg.skewMaxLogit ?? 0.5;
	const minCycle = cfg.minCycleSpreadTicks ?? 1;
	const buyLvls = Math.max(1, Math.trunc(cfg.buyLadderLevels ?? 2));
	const sellLvls = Math.max(1, Math.trunc(cfg.sellLadderLevels ?? 2));
	const stepT = Math.max(1, Math.trunc(cfg.ladderStepTicks ?? 1));
	const sizeMult = cfg.ladderSizeMult ?? 1;
	const dRatioMin = cfg.depthCollapseRatio ?? 0.35;
	const hyst = Math.max(0, Math.trunc(cfg.requoteHysteresisTicks ?? 1));
	const rewBand = cfg.rewardsBandCents ?? 3;
	const rewClip = cfg.rewardsMinClipShares ?? 5;
	const sellMode = cfg.sellCycleMode ?? "hybrid_unmatched";
	const sellOn = cfg.sellUnwindEnabled ?? true;
	const minObiBuy = cfg.minObiBuy ?? -1;
	const postFillCooldownMs = Math.max(
		0,
		Math.trunc(cfg.postFillCooldownMs ?? 0),
	);
	const sellStopLossCents = cfg.sellStopLossCents ?? 0;
	const takeProfitCents = cfg.takeProfitCents ?? 1;
	const minL1DepthShares = cfg.minL1DepthShares ?? 0;
	const thinBook =
		minL1DepthShares > 0 &&
		(Math.max(totA, dA.lastDepth ?? 0) < minL1DepthShares ||
			Math.max(totB, dB.lastDepth ?? 0) < minL1DepthShares);

	let convA = 0;
	if (Math.abs(pFairA - 0.5) >= (cfg.biasMinProbEdge ?? 0.08)) {
		convA = Math.tanh(2.5 * lgt(pFairA));
		if (convA * obiNet < -0.35) convA *= 0.5;
		if (extBasisCents !== null && Math.sign(convA) * extBasisCents < -2)
			convA = 0;
	}
	const qTarget =
		(cfg.biasMaxFrac ?? 0.35) *
		cfg.inventoryCapShares *
		rho ** (cfg.biasTimeExponent ?? 1.5) *
		convA;
	const qNorm = cl(
		(held[0].shares - held[1].shares - qTarget) /
			Math.max(1, cfg.inventoryCapShares),
		-2,
		2,
	);
	const isLate = rho >= (cfg.lateReduceRho ?? 0.72) && Math.abs(convA) >= 0.25;
	const favIdx: -1 | 0 | 1 = Math.abs(convA) >= 0.25 ? (convA > 0 ? 0 : 1) : -1;
	const unfavIdx: -1 | 0 | 1 = favIdx === -1 ? -1 : favIdx === 0 ? 1 : 0;

	const calm = !tox.isJump && !tox.isUp && !tox.isDn;
	const invSkew = cfg.invSkewLogit ?? 0.25;
	const skewRaw =
		qNorm * (invSkew + gamma * sigmaLogit * sigmaLogit) * (1 + 0.5 * rho) -
		(cfg.obiSkewLogit ?? 0.15) * obiNet +
		(calm ? (cfg.oscillatorWeight ?? 0.35) * 0.08 * oscA : 0);
	const skewClip = cl(skewRaw, -skewMax, skewMax);
	const xResA = lgt(pFairA) - skewClip;
	const xResB = -xResA;
	const dBuy =
		4 * Math.max(0.002, (cfg.baseHalfSpreadCents ?? 0.5) / 100) +
		0.5 * gamma * sigmaLogit * sigmaLogit;
	const dSell = dBuy * (cfg.sellSpreadMult ?? 0.85);

	const toks = [tokA, tokB] as const;
	const metas = [metaA, metaB] as const;
	const xRes = [xResA, xResB] as const;
	const pFairs = [pFairA, 1 - pFairA] as const;
	const mids = [midA, 1 - midA] as const;
	const dRatios = [dA.dRatio, dB.dRatio] as const;
	const unmatched: readonly [number, number] = [
		Math.max(0, held[0].shares - held[1].shares),
		Math.max(0, held[1].shares - held[0].shares),
	];
	const heavyIdx: -1 | 0 | 1 =
		unmatched[0] > CAP_DUST ? 0 : unmatched[1] > CAP_DUST ? 1 : -1;
	const lightIdx: -1 | 0 | 1 = heavyIdx === -1 ? -1 : heavyIdx === 0 ? 1 : 0;
	const heldCost = r6(held[0].costUsdc + held[1].costUsdc);
	const netCap =
		(cfg.netExposureCap ?? true)
			? computeNetExposureCapBasis(held[0], held[1])
			: null;
	const capBasis = netCap ? netCap.capBasisCostUsdc : heldCost;

	const openSell: [number, number] = [0, 0];
	for (const o of own)
		if (o.side === "SELL")
			openSell[
				o.tokenId === tokA.tokenId ? 0 : o.tokenId === tokB.tokenId ? 1 : 0
			] +=
				o.tokenId === tokA.tokenId || o.tokenId === tokB.tokenId ? o.shares : 0;

	const desiredSell: MarketMakerV3SellQuote[] = [];
	const lowSellTicks: [number | null, number | null] = [null, null];
	const sellAskT: [number | null, number | null] = [null, null];
	const urgentSell: [boolean, boolean] = [false, false];
	const coreTarget: readonly [number, number] = cfg.biasHoldCore
		? [Math.max(0, qTarget), Math.max(0, -qTarget)]
		: [0, 0];
	const releaseClips = cfg.sellReleaseClips ?? 2;
	const staleAfterMs = Math.max(0, Math.trunc(cfg.staleUnwindAfterMs ?? 0));
	const staleLossCents = cfg.staleUnwindLossCents ?? 3;
	const sellableCap: [number, number] = [0, 0];
	if (sellOn) {
		for (const i of [0, 1] as const) {
			if (held[i].shares <= EPS) continue;
			const excessSh = Math.max(0, held[i].shares - coreTarget[i]);
			const otherHeld = held[i === 0 ? 1 : 0].shares;
			const maxSellByUnm = Math.min(
				held[i].shares,
				Math.max(0, cfg.inventoryCapShares + held[i].shares - otherHeld),
			);
			const rawAvg = held[i].costUsdc / held[i].shares;
			const basis =
				unmatchedHeavyBasis(
					held[i],
					unmatched[i] > CAP_DUST ? unmatched[i] : held[i].shares,
				) ?? (Number.isFinite(rawAvg) ? rawAvg : pFairs[i]);
			const convexFloorOk = pFairs[i] >= 0.18 - EPS;
			const lfSell = input.account?.lastFillAtByToken?.[toks[i].tokenId];
			const staleUnwind =
				staleAfterMs > 0 &&
				unmatched[i] > CAP_DUST &&
				convexFloorOk &&
				typeof lfSell === "number" &&
				Number.isFinite(lfSell) &&
				now - lfSell >= staleAfterMs &&
				pFairs[i] <= basis - staleLossCents / 100 + EPS;
			const rawSellable =
				cfg.biasHoldCore && coreTarget[i] > CAP_DUST && !staleUnwind
					? excessSh
					: held[i].shares;
			const pairCap = cfg.preserveLockedPairs ? unmatched[i] : held[i].shares;
			const sellable = Math.min(rawSellable, maxSellByUnm, pairCap);
			sellableCap[i] = sellable;
			if (sellable < metas[i].minOrderShares - EPS) continue;
			const top = tops[i] as Top;
			const lateUnfav = isLate && i === unfavIdx && convexFloorOk;
			const advDrift = (tox.isUp && i === 1) || (tox.isDn && i === 0);
			const favDrift = (tox.isUp && i === 0) || (tox.isDn && i === 1);
			const stopTriggered =
				sellStopLossCents > 0 &&
				convexFloorOk &&
				pFairs[i] <= basis - sellStopLossCents / 100 + EPS;
			const heavyRelease =
				releaseClips > 0 && excessSh > releaseClips * cfg.sizeShares + EPS;
			const relaxToTop =
				lateUnfav ||
				stopTriggered ||
				staleUnwind ||
				(sellMode === "mark_as" && advDrift);
			urgentSell[i] = relaxToTop;
			const asAsk =
				Math.max(top.ask, Math.ceil(sig(xRes[i] + dSell) * scale - TICK_EPS)) +
				(favDrift ? 1 : 0);
			const tpAsk = Math.max(
				top.ask,
				Math.ceil((basis + takeProfitCents / 100) * scale - TICK_EPS),
			);
			const halfTpFloor = Math.max(
				top.ask,
				Math.ceil((basis + (takeProfitCents * 0.5) / 100) * scale - TICK_EPS),
			);
			const ask0 = cl(
				relaxToTop
					? top.ask
					: sellMode === "mark_as"
						? asAsk
						: sellMode === "tp_anchored"
							? tpAsk
							: heavyRelease
								? Math.min(tpAsk, asAsk)
								: unmatched[i] > CAP_DUST
									? Math.max(
											halfTpFloor,
											Math.min(asAsk, Math.max(top.ask, tpAsk - 1)),
										)
									: Math.max(top.ask, tpAsk),
				top.ask,
				scale - 1,
			);
			sellAskT[i] = px(ask0, scale);
			const effLvls = relaxToTop ? 1 : sellLvls;
			const minClip = Math.max(
				cfg.sizeShares,
				metas[i].minOrderShares,
				Math.ceil(
					Math.max(
						MARKET_MAKER_VENUE_MIN_ORDER_USDC,
						metas[i].minOrderUsdc ?? 0,
					) /
						px(ask0, scale) -
						EPS,
				),
			);
			const perLvl = Math.max(
				minClip,
				Math.floor(sellable / Math.max(1, effLvls)),
			);
			let planned = 0;
			let prevT = -1;
			for (let lvl = 0; lvl < effLvls; lvl++) {
				const at = lvl === 0 ? ask0 : ask0 + lvl * stepT;
				if (at > scale - 1 || at <= prevT) break;
				const rem = sellable - planned;
				if (rem < metas[i].minOrderShares - EPS) break;
				const raw =
					lvl === effLvls - 1 || lateUnfav
						? rem
						: Math.min(rem, Math.round(perLvl * sizeMult ** lvl));
				const sh = Math.min(rem, Math.max(metas[i].minOrderShares, raw));
				const limitPrice = px(at, scale);
				const sizeUsdc = flooredSellSizeUsdc(sh, limitPrice, rem);
				if (sizeUsdc <= 0 || sh < metas[i].minOrderShares - EPS) break;
				if (lowSellTicks[i] === null || at < (lowSellTicks[i] as number))
					lowSellTicks[i] = at;
				desiredSell.push({
					tokenId: toks[i].tokenId,
					outcome: toks[i].outcome,
					level: lvl,
					limitPrice,
					shares: Math.floor((sh + 1e-12) * 1e6) / 1e6,
					sizeUsdc,
					side: "SELL",
					positionBranch: "oscillator_cycle_sell",
				});
				planned += sh;
				prevT = at;
			}
		}
	}

	const hasL1 = totA > 0 || totB > 0;
	const cooldownHit = (i: 0 | 1) => {
		if (postFillCooldownMs <= 0) return false;
		const lf = input.account?.lastFillAtByToken?.[toks[i].tokenId];
		return (
			typeof lf === "number" &&
			Number.isFinite(lf) &&
			now - lf >= 0 &&
			now - lf < postFillCooldownMs
		);
	};
	const freezeBuy: [boolean, boolean] = [
		tox.isJump ||
			tox.isDn ||
			dRatios[0] < dRatioMin ||
			(hasL1 && obiNet < minObiBuy) ||
			cooldownHit(0),
		tox.isJump ||
			tox.isUp ||
			dRatios[1] < dRatioMin ||
			(hasL1 && -obiNet < minObiBuy) ||
			cooldownHit(1),
	];
	const withhold: [
		V3IntelligentPlan["reason"] | null,
		V3IntelligentPlan["reason"] | null,
	] = [
		freezeBuy[0] ? "osc_toxicity_freeze" : null,
		freezeBuy[1] ? "osc_toxicity_freeze" : null,
	];
	if (isLate && unfavIdx !== -1 && !withhold[unfavIdx])
		withhold[unfavIdx] = "osc_late_reduce_unwind";
	const isOpen = (i: 0 | 1) => heavyIdx === -1 || i === heavyIdx;
	const minOpen = cfg.minOpenPrice ?? 0;
	const maxOpen = cfg.maxOpenPrice;
	const extreme =
		(cfg.minFairPrice !== undefined && pFairA < cfg.minFairPrice - EPS) ||
		(cfg.maxFairPrice !== undefined && pFairA > cfg.maxFairPrice + EPS);
	for (const i of [0, 1] as const) {
		if (withhold[i]) continue;
		if (
			isOpen(i) &&
			(thinBook || (spreadTicks[i] * 100) / scale > cfg.maxSpreadCents + EPS)
		)
			withhold[i] = "spread_too_wide";
		else if (
			isOpen(i) &&
			(extreme ||
				(minOpen > 0 && pFairs[i] < minOpen - EPS) ||
				(maxOpen !== undefined && pFairs[i] > maxOpen + EPS))
		)
			withhold[i] = "extreme_odds";
	}

	const bid0: [number, number] = [0, 0];
	let rewardsAligned = false;
	for (const i of [0, 1] as const) {
		const top = tops[i] as Top;
		let b0 = Math.min(
			Math.floor(sig(xRes[i] - dBuy) * scale + TICK_EPS),
			top.bid,
		);
		const notHeavy = i === 0 ? qNorm <= 0.15 : qNorm >= -0.15;
		if (
			calm &&
			notHeavy &&
			rewBand > 0 &&
			mids[i] >= 0.1 - EPS &&
			mids[i] <= 0.9 + EPS &&
			dRatios[i] >= dRatioMin
		) {
			const floor = Math.ceil((mids[i] - rewBand / 100) * scale - TICK_EPS);
			if (floor > b0) {
				b0 = Math.min(floor, top.bid);
				rewardsAligned = true;
			}
		}
		bid0[i] = Math.min(
			b0,
			top.ask - 1,
			lowSellTicks[i] !== null
				? (lowSellTicks[i] as number) - minCycle
				: top.ask - 1,
		);
	}
	const maxPair = Math.floor(cfg.pairSum * scale + TICK_EPS);
	if (
		!withhold[0] &&
		!withhold[1] &&
		bid0[0] >= 1 &&
		bid0[1] >= 1 &&
		bid0[0] + bid0[1] > maxPair
	) {
		const ex = bid0[0] + bid0[1] - maxPair;
		const f: 0 | 1 = qNorm < 0 ? 1 : 0;
		bid0[f] -= Math.ceil(ex / 2);
		bid0[f === 0 ? 1 : 0] -= Math.floor(ex / 2);
	}
	let hedgeCapBound = false;
	let hedgeLotsUnknown = false;
	if (
		heavyIdx !== -1 &&
		lightIdx !== -1 &&
		cfg.maxHedgePairSum !== undefined &&
		cfg.hedgeCapBasis === "unmatched"
	) {
		const basis = unmatchedHeavyBasis(held[heavyIdx], unmatched[heavyIdx]);
		if (basis === null) {
			hedgeLotsUnknown = true;
			if (!withhold[lightIdx]) withhold[lightIdx] = "pair_too_dear";
		} else {
			const capT = Math.floor((cfg.maxHedgePairSum - basis) * scale + TICK_EPS);
			if (capT < bid0[lightIdx]) {
				bid0[lightIdx] = capT;
				hedgeCapBound = true;
			}
		}
	}

	const desiredBuy: MarketMakerQuote[] = [];
	let plannedCost = 0;
	let plannedOpen = 0;
	const heldOpenUsd =
		heavyIdx !== -1 && held[heavyIdx].shares > EPS
			? r6(
					unmatched[heavyIdx] *
						((cfg.hedgeCapBasis === "unmatched"
							? unmatchedHeavyBasis(held[heavyIdx], unmatched[heavyIdx])
							: null) ?? held[heavyIdx].costUsdc / held[heavyIdx].shares),
				)
			: 0;
	for (const i of [0, 1] as const) {
		if (withhold[i]) continue;
		if (bid0[i] < 1) {
			withhold[i] =
				hedgeCapBound && i === lightIdx ? "pair_too_dear" : "below_floor";
			continue;
		}
		const capUsd = isOpen(i) ? cfg.marketCapUsd : 2 * cfg.marketCapUsd;
		const effLvls = calm ? buyLvls : 1;
		const oscFav = i === 0 ? cl(-oscA, 0, 1) : cl(oscA, 0, 1);
		let legSh = 0;
		let prevB = scale;
		for (let lvl = 0; lvl < effLvls; lvl++) {
			const bt = lvl === 0 ? bid0[i] : bid0[i] - lvl * stepT;
			if (bt < 1 || bt >= prevB) break;
			const limitPrice = px(bt, scale);
			const minClip = Math.max(
				metas[i].minOrderShares,
				lvl === 0 ? rewClip : 0,
				Math.ceil(
					Math.max(
						MARKET_MAKER_VENUE_MIN_ORDER_USDC,
						metas[i].minOrderUsdc ?? 0,
					) /
						limitPrice -
						EPS,
				),
			);
			const rawShares = Math.max(
				minClip,
				Math.round(
					Math.max(cfg.sizeShares, minClip) *
						(1 + 0.25 * oscFav) *
						sizeMult ** lvl,
				),
			);
			const maxGross = Math.max(cfg.inventoryCapShares * 6, 120);
			const grossRoom = maxGross + CAP_DUST - held[i].shares - legSh;
			const unmRoom =
				heavyIdx !== -1 && i === lightIdx
					? unmatched[heavyIdx] + CAP_DUST - legSh
					: cfg.inventoryCapShares + CAP_DUST - unmatched[i] - legSh;
			const invRoom = Math.min(grossRoom, unmRoom);
			const shares =
				rawShares > invRoom && minClip <= invRoom
					? Math.max(minClip, Math.floor(invRoom))
					: rawShares;
			if (shares > invRoom) {
				if (lvl === 0) withhold[i] = "inventory_cap";
				break;
			}
			const sizeUsdc = r6(shares * limitPrice);
			if (
				isOpen(i) &&
				cfg.maxUnhedgedCostUsd !== undefined &&
				heldOpenUsd + plannedOpen + sizeUsdc > cfg.maxUnhedgedCostUsd + EPS
			) {
				if (lvl === 0) withhold[i] = "inventory_cap";
				break;
			}
			if (capBasis + plannedCost + sizeUsdc > capUsd + EPS) {
				if (lvl === 0) withhold[i] = "market_cap";
				break;
			}
			desiredBuy.push({
				tokenId: toks[i].tokenId,
				outcome: toks[i].outcome,
				level: lvl,
				limitPrice,
				shares,
				sizeUsdc,
			});
			legSh += shares;
			plannedCost = r6(plannedCost + sizeUsdc);
			if (isOpen(i)) plannedOpen = r6(plannedOpen + sizeUsdc);
			prevB = bt;
		}
	}
	desiredBuy.sort((a, b) => cmpT(a, b) || a.level - b.level);
	desiredSell.sort((a, b) => cmpT(a, b) || a.level - b.level);

	const want = new Map<
		string,
		{ limitPrice: number; shares: number; side: "BUY" | "SELL" }
	>();
	for (const q of desiredBuy)
		want.set(`${q.tokenId}:BUY:${q.level}`, {
			limitPrice: q.limitPrice,
			shares: q.shares,
			side: "BUY",
		});
	for (const s of desiredSell)
		want.set(`${s.tokenId}:SELL:${s.level}`, {
			limitPrice: s.limitPrice,
			shares: s.shares,
			side: "SELL",
		});
	const kept = new Set<string>();
	const cancels: MarketMakerV3Cancel[] = [];
	const sellRem: [number, number] = [
		Math.max(0, sellableCap[0] - openSell[0]),
		Math.max(0, sellableCap[1] - openSell[1]),
	];
	for (const o of own.slice().sort(cmpO)) {
		const side = o.side ?? "BUY";
		const i =
			o.tokenId === tokA.tokenId ? 0 : o.tokenId === tokB.tokenId ? 1 : -1;
		if (i === -1) {
			cancels.push({
				orderId: o.orderId,
				tokenId: o.tokenId,
				level: o.level,
				reason: "replaced",
			});
			continue;
		}
		const top = tops[i] as Top;
		const ot = toTicks(o.limitPrice, scale);
		if (ot === null || (side === "BUY" ? top.ask <= ot : top.bid >= ot)) {
			cancels.push({
				orderId: o.orderId,
				tokenId: o.tokenId,
				level: o.level,
				reason: "stale_bid",
			});
			continue;
		}
		const key = `${o.tokenId}:${side}:${o.level}`;
		const w = want.get(key);
		if (!w) {
			cancels.push({
				orderId: o.orderId,
				tokenId: o.tokenId,
				level: o.level,
				reason: side === "BUY" ? (withhold[i] ?? "replaced") : "replaced",
			});
			continue;
		}
		const wt = toTicks(w.limitPrice, scale);
		const urgent = side === "SELL" && urgentSell[i];
		const sTol =
			side === "SELL"
				? Math.max(0.05, 0.25 * w.shares)
				: Math.max(EPS, 0.2 * w.shares);
		const pxOk =
			wt !== null &&
			(side === "BUY"
				? ot <= wt && wt - ot <= hyst
				: ot >= wt && ot - wt <= (urgent ? 0 : hyst));
		if (pxOk && Math.abs(o.shares - w.shares) <= sTol) {
			kept.add(key);
			continue;
		}
		cancels.push({
			orderId: o.orderId,
			tokenId: o.tokenId,
			level: o.level,
			reason: "replaced",
		});
	}
	const intents = desiredBuy.filter(
		(q) => !kept.has(`${q.tokenId}:BUY:${q.level}`),
	);
	const sellIntents: MarketMakerV3SellQuote[] = [];
	for (const s of desiredSell) {
		if (kept.has(`${s.tokenId}:SELL:${s.level}`)) continue;
		const i = s.tokenId === tokA.tokenId ? 0 : 1;
		if (sellRem[i] >= s.shares - EPS) {
			sellIntents.push(s);
			sellRem[i] = Math.max(0, sellRem[i] - s.shares);
		}
	}
	const diagnostics: MarketMakerV3Diagnostics = {
		pStarA: pFairA,
		pStarB: 1 - pFairA,
		sigmaB: sigmaLogit,
		sigmaSource: extFresh?.sigmaModel ? "external_model" : "book_history",
		tau: 1 + rho,
		qNorm,
		skewRaw,
		skewClipped: skewClip,
		deltaLogit: dBuy,
		xResA,
		xResB,
		queueCapTicksA: bid0[0],
		queueCapTicksB: bid0[1],
		queueFloorAskTicks: lowSellTicks[0] ?? lowSellTicks[1],
		bidA: bid0[0] >= 1 ? px(bid0[0], scale) : null,
		bidB: bid0[1] >= 1 ? px(bid0[1], scale) : null,
		sellAsk: sellAskT[0] ?? sellAskT[1],
		sellTokenId:
			sellAskT[0] !== null
				? tokA.tokenId
				: sellAskT[1] !== null
					? tokB.tokenId
					: null,
		unmatchedShares: unmatched,
		sizeShares: desiredBuy[0]?.shares ?? null,
		heldCostUsdc: heldCost,
		plannedCostUsdc: plannedCost,
		spreadTicks,
		withheldTokenIds: ([0, 1] as const)
			.filter((i) => withhold[i] !== null)
			.map((i) => toks[i].tokenId),
		adverseFrozenTokenId: freezeBuy[0]
			? tokA.tokenId
			: freezeBuy[1]
				? tokB.tokenId
				: null,
		...(hedgeLotsUnknown ? { hedgeLotsUnknown: true as const } : {}),
		...(hedgeCapBound ? { hedgeCapBound: true as const } : {}),
		...(netCap
			? {
					matchedPairsShares: netCap.matchedPairsShares,
					capBasisCostUsdc: netCap.capBasisCostUsdc,
					matchedPairLockedLossUsd: netCap.matchedPairLockedLossUsd,
					...(netCap.lotsUnknown
						? { netExposureLotsUnknown: true as const }
						: {}),
				}
			: {}),
		sourceId: extFresh?.sourceId ?? "micro_hybrid",
		externalFairAgeMs: extFresh
			? Math.round(now - extFresh.observedAtMs)
			: null,
	};
	if (!desiredBuy.length && !desiredSell.length) {
		const reason: V3IntelligentPlan["reason"] =
			freezeBuy[0] || freezeBuy[1]
				? "osc_toxicity_freeze"
				: (withhold[0] ?? withhold[1] ?? "osc_no_eligible_leg");
		return {
			status: "refused",
			reason,
			detail: reason,
			quotes: [],
			intents: [],
			sellIntents: [],
			takes: [],
			cancels,
			diagnostics,
		};
	}
	const reason: V3IntelligentPlan["reason"] =
		isLate &&
		desiredSell.length > 0 &&
		unfavIdx !== -1 &&
		held[unfavIdx].shares > EPS
			? "osc_late_reduce_unwind"
			: rewardsAligned && desiredBuy.length > 0
				? "osc_rewards_quoted"
				: "osc_cycle_quoted";
	return {
		status: "quoted",
		reason,
		detail: null,
		quotes: desiredBuy,
		intents,
		sellIntents,
		takes: [],
		cancels,
		diagnostics,
	};
}
