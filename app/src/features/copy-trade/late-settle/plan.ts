// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/late-settle/plan`
 * Purpose: Pure `poly.late-settle` planner. Ranks unresolved sports markets whose
 *   official final is already known and sizes one maker BUY per market.
 * Scope: Pure. No DB, network, clock, env, logging, wallet, ledger or venue calls.
 *   The runtime supplies `nowMs` and every fact.
 * Invariants:
 *   - OFFICIAL_FINAL_REQUIRED — every allocated (and would-allocate) row carries a
 *     fresh official-final result fact whose winner is the row's token. Book
 *     prices never qualify a market on their own.
 *   - UNKNOWN_IS_UNAVAILABLE — an unknown review state, fee, tick, min size, book or forecast
 *     refuses the row (`invalid_facts`); it is never read as zero.
 *   - MAKER_ONLY — the limit is best ask minus one tick, strictly below the ask,
 *     so the bid never crosses. No taker path exists here.
 *   - TAIL_STOP_FAIL_CLOSED — without an approved tail-stop rate (spike.5009)
 *     every candidate row is `tail_stop`; `wouldAllocate` records the ranking.
 *   - STABLE_ORDER — rank by USDC per locked hour desc, ties by conditionId asc.
 *   - SHARED_CASH — cash is debited after each allocated row in rank order.
 * Side-effects: none.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-murmur-3a0837b4
 *   (late-settle-algorithm), task.1791071059, story.5038
 * @public
 */

export const LATE_SETTLE_REASONS = [
	"invalid_facts",
	"not_eligible",
	"edge_too_small",
	"no_capacity",
	"tail_stop",
	"allocated",
] as const;

export type LateSettleReason = (typeof LATE_SETTLE_REASONS)[number];

/** Official-final game result, translated by the market provider. */
export interface LateSettleResultFact {
	readonly sourceId: string;
	readonly sourceUri: string;
	readonly eventId: string;
	readonly gameId: string;
	readonly winnerTokenId: string;
	readonly status: "final";
	/** Review/protest pending at the source; null = unknowable. Only false allows. */
	readonly pendingReview: boolean | null;
	/** When the source announced the final (ms epoch). */
	readonly publishedAtMs: number;
	/** When the runtime last observed the final at the source (ms epoch). */
	readonly observedAtMs: number;
}

export interface LateSettleCandidate {
	readonly conditionId: string;
	readonly slug: string;
	/** Token the planner would buy (the source winner when a fact exists). */
	readonly winningTokenId: string;
	readonly losingTokenId: string;
	/** Best ask for the winning token; null = empty ask side. */
	readonly bestAsk: number | null;
	/** Visible best-ask depth: an opportunity bound, never a fill guarantee. */
	readonly opportunityDepthShares: number | null;
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	/** Maker fee in USDC per share. null = fee policy unknown → refused. */
	readonly makerFeePerShare: number | null;
	readonly bookObservedAtMs: number | null;
	readonly resultFact: LateSettleResultFact | null;
}

export interface LateSettleConfig {
	readonly askMin: number;
	readonly askMax: number;
	/** Minimum 1 − limit − fee per share, USDC. */
	readonly marginPerShare: number;
	readonly perMarketFraction: number;
	readonly allocatedCashUsdc: number;
	readonly resultMaxAgeSec: number;
	readonly bookMaxAgeSec: number;
	/** spike.5009 approved resolution-to-zero rate; null = not approved. */
	readonly tailStopRate: number | null;
	/** Forecast hours from final to resolution (model input, with provenance). */
	readonly forecastResolutionHours: number;
	readonly forecastProvenance: string;
}

export const DEFAULT_LATE_SETTLE_CONFIG: Omit<
	LateSettleConfig,
	"allocatedCashUsdc"
> = Object.freeze({
	askMin: 0.95,
	askMax: 0.995,
	marginPerShare: 0.005,
	perMarketFraction: 0.1,
	resultMaxAgeSec: 60,
	bookMaxAgeSec: 5,
	tailStopRate: null,
	forecastResolutionHours: 2,
	forecastProvenance: "uncalibrated-default-2h",
});

export interface LateSettleScore {
	readonly netPerShare: number;
	/** null when no approved tail rate prices the zero-payout loss. */
	readonly lossAdjustedPerShare: number | null;
	readonly plannedShares: number;
	readonly forecastResolutionHours: number;
	readonly usdcPerLockedHour: number;
}

export interface LateSettleSizing {
	readonly shares: number;
	readonly notionalUsdc: number;
}

export interface LateSettleRow {
	readonly conditionId: string;
	readonly slug: string;
	readonly tokenId: string;
	readonly reason: LateSettleReason;
	/** Sub-reason for logs: which guard refused. */
	readonly detail: string;
	readonly ask: number | null;
	readonly limit: number | null;
	readonly score: LateSettleScore | null;
	/** Set only when reason=allocated. */
	readonly allocation: LateSettleSizing | null;
	/** What allocation would size with the tail stop lifted (dry-run evidence). */
	readonly wouldAllocate: LateSettleSizing | null;
	readonly resultFact: LateSettleResultFact | null;
	readonly resultAgeSec: number | null;
}

export interface LateSettlePlan {
	readonly rows: readonly LateSettleRow[];
	readonly allocatedUsdc: number;
	readonly wouldAllocateUsdc: number;
	readonly remainingCashUsdc: number;
	readonly reasonCounts: Readonly<Record<LateSettleReason, number>>;
}

const EPS = 1e-9;

function finitePositive(value: number | null): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function roundToTick(price: number, tick: number): number {
	const decimals = Math.max(0, Math.ceil(-Math.log10(tick)) + 1);
	return Number((Math.round(price / tick) * tick).toFixed(decimals));
}

type Screened =
	| { kind: "refused"; row: LateSettleRow }
	| {
			kind: "candidate";
			candidate: LateSettleCandidate;
			ask: number;
			limit: number;
			fee: number;
			score: LateSettleScore;
			resultAgeSec: number;
	  };

function refused(
	c: LateSettleCandidate,
	reason: LateSettleReason,
	detail: string,
	extra: Partial<LateSettleRow> = {},
): Screened {
	return {
		kind: "refused",
		row: {
			conditionId: c.conditionId,
			slug: c.slug,
			tokenId: c.winningTokenId,
			reason,
			detail,
			ask: c.bestAsk,
			limit: null,
			score: null,
			allocation: null,
			wouldAllocate: null,
			resultFact: c.resultFact,
			resultAgeSec: null,
			...extra,
		},
	};
}

function screen(
	c: LateSettleCandidate,
	config: LateSettleConfig,
	nowMs: number,
	perMarketCapUsdc: number,
): Screened {
	// OFFICIAL_FINAL_REQUIRED — checked first, before token or book facts, so a
	// book-only market is always refused, whatever its price.
	const fact = c.resultFact;
	if (fact === null) return refused(c, "not_eligible", "no_official_final");
	if (
		!c.conditionId ||
		!c.winningTokenId ||
		!c.losingTokenId ||
		c.winningTokenId === c.losingTokenId
	) {
		return refused(c, "invalid_facts", "token_mapping_invalid");
	}
	if (fact.status !== "final" || fact.pendingReview !== false) {
		return refused(
			c,
			"not_eligible",
			fact.pendingReview === null ? "review_unknown" : "final_not_cleared",
		);
	}
	if (fact.winnerTokenId !== c.winningTokenId) {
		return refused(c, "invalid_facts", "winner_token_mismatch");
	}
	const resultAgeSec = (nowMs - fact.observedAtMs) / 1000;
	if (
		!Number.isFinite(resultAgeSec) ||
		resultAgeSec < 0 ||
		resultAgeSec > config.resultMaxAgeSec ||
		fact.publishedAtMs > fact.observedAtMs
	) {
		return refused(c, "invalid_facts", "result_stale", { resultAgeSec });
	}
	if (
		c.bookObservedAtMs === null ||
		(nowMs - c.bookObservedAtMs) / 1000 > config.bookMaxAgeSec ||
		nowMs < c.bookObservedAtMs
	) {
		return refused(c, "invalid_facts", "book_stale", { resultAgeSec });
	}
	if (!finitePositive(c.tickSize) || !finitePositive(c.minOrderShares)) {
		return refused(c, "invalid_facts", "market_constraints_unknown", {
			resultAgeSec,
		});
	}
	// UNKNOWN_IS_UNAVAILABLE — never read an unknown fee as zero.
	if (
		c.makerFeePerShare === null ||
		!Number.isFinite(c.makerFeePerShare) ||
		c.makerFeePerShare < 0
	) {
		return refused(c, "invalid_facts", "fee_unknown", { resultAgeSec });
	}
	if (
		!Number.isFinite(config.forecastResolutionHours) ||
		config.forecastResolutionHours <= 0
	) {
		return refused(c, "invalid_facts", "forecast_unavailable", {
			resultAgeSec,
		});
	}
	const ask = c.bestAsk;
	if (ask === null || !Number.isFinite(ask)) {
		return refused(c, "not_eligible", "no_ask", { resultAgeSec });
	}
	if (ask < config.askMin - EPS || ask > config.askMax + EPS) {
		return refused(c, "not_eligible", "ask_out_of_band", { resultAgeSec });
	}
	// MAKER_ONLY — one tick below the ask never crosses it.
	const limit = roundToTick(ask - c.tickSize, c.tickSize);
	if (!(limit > 0 && limit < ask)) {
		return refused(c, "invalid_facts", "limit_unrepresentable", {
			resultAgeSec,
		});
	}
	const fee = c.makerFeePerShare;
	const netPerShare = 1 - limit - fee;
	if (netPerShare < config.marginPerShare - EPS) {
		return refused(c, "edge_too_small", "below_margin", {
			resultAgeSec,
			limit,
		});
	}
	const tail = config.tailStopRate;
	const lossAdjustedPerShare =
		tail === null ? null : (1 - tail) * netPerShare - tail * (limit + fee);
	if (lossAdjustedPerShare !== null && lossAdjustedPerShare <= 0) {
		return refused(c, "edge_too_small", "loss_adjusted_nonpositive", {
			resultAgeSec,
			limit,
		});
	}
	const depth = finitePositive(c.opportunityDepthShares) ? c.opportunityDepthShares : 0;
	const plannedShares = Math.floor(
		Math.min(depth, perMarketCapUsdc / (limit + fee)) + EPS,
	);
	const perShare = lossAdjustedPerShare ?? netPerShare;
	return {
		kind: "candidate",
		candidate: c,
		ask,
		limit,
		fee,
		resultAgeSec,
		score: {
			netPerShare,
			lossAdjustedPerShare,
			plannedShares,
			forecastResolutionHours: config.forecastResolutionHours,
			usdcPerLockedHour:
				(perShare * plannedShares) / config.forecastResolutionHours,
		},
	};
}

/** Pure late-settle plan. `nowMs` is supplied by the runtime. */
export function planLateSettle(input: {
	readonly nowMs: number;
	readonly candidates: readonly LateSettleCandidate[];
	readonly config: LateSettleConfig;
}): LateSettlePlan {
	const { config, nowMs } = input;
	const cash = Math.max(0, config.allocatedCashUsdc);
	const perMarketCapUsdc = cash * config.perMarketFraction;
	const refusedRows: LateSettleRow[] = [];
	const ranked: Extract<Screened, { kind: "candidate" }>[] = [];
	for (const c of input.candidates) {
		const s = screen(c, config, nowMs, perMarketCapUsdc);
		if (s.kind === "refused") refusedRows.push(s.row);
		else ranked.push(s);
	}
	ranked.sort((a, b) => {
		const d = b.score.usdcPerLockedHour - a.score.usdcPerLockedHour;
		if (Math.abs(d) > EPS) return d;
		return a.candidate.conditionId < b.candidate.conditionId
			? -1
			: a.candidate.conditionId > b.candidate.conditionId
				? 1
				: 0;
	});

	const tailStopped = config.tailStopRate === null;
	let remaining = cash;
	let allocatedUsdc = 0;
	let wouldAllocateUsdc = 0;
	const rows: LateSettleRow[] = [];
	for (const r of ranked) {
		const c = r.candidate;
		const unit = r.limit + r.fee;
		const shares = Math.floor(
			Math.min(r.score.plannedShares, remaining / unit) + EPS,
		);
		const base = {
			conditionId: c.conditionId,
			slug: c.slug,
			tokenId: c.winningTokenId,
			ask: r.ask,
			limit: r.limit,
			score: r.score,
			resultFact: c.resultFact,
			resultAgeSec: r.resultAgeSec,
		};
		if (shares < (c.minOrderShares ?? Number.POSITIVE_INFINITY)) {
			rows.push({
				...base,
				reason: "no_capacity",
				detail: r.score.plannedShares <= 0 ? "no_depth" : "below_min_size",
				allocation: null,
				wouldAllocate: null,
			});
			continue;
		}
		const sizing: LateSettleSizing = {
			shares,
			notionalUsdc: Number((shares * unit).toFixed(6)),
		};
		remaining -= sizing.notionalUsdc;
		if (tailStopped) {
			wouldAllocateUsdc += sizing.notionalUsdc;
			rows.push({
				...base,
				reason: "tail_stop",
				detail: "tail_stop_rate_unapproved",
				allocation: null,
				wouldAllocate: sizing,
			});
		} else {
			allocatedUsdc += sizing.notionalUsdc;
			rows.push({
				...base,
				reason: "allocated",
				detail: "allocated",
				allocation: sizing,
				wouldAllocate: sizing,
			});
		}
	}
	refusedRows.sort((a, b) =>
		a.conditionId < b.conditionId ? -1 : a.conditionId > b.conditionId ? 1 : 0,
	);
	const all = [...rows, ...refusedRows];
	const reasonCounts = Object.fromEntries(
		LATE_SETTLE_REASONS.map((r) => [r, 0]),
	) as Record<LateSettleReason, number>;
	for (const row of all) reasonCounts[row.reason] += 1;
	return {
		rows: all,
		allocatedUsdc: Number(allocatedUsdc.toFixed(6)),
		wouldAllocateUsdc: Number(wouldAllocateUsdc.toFixed(6)),
		remainingCashUsdc: Number(Math.max(0, remaining).toFixed(6)),
		reasonCounts,
	};
}
