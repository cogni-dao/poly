// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/late-settle/plan`
 * Purpose: Pure `poly.late-settle` planner. On an official final, rests one
 *   post-only maker BUY on the winning token at each configured ladder level
 *   (default 0.990 / 0.995), sized from the assignment's allocated cash.
 * Scope: Pure. No DB, network, clock, env, logging, wallet, ledger or venue calls.
 *   The runtime supplies `nowMs` and every fact.
 * Invariants:
 *   - OFFICIAL_FINAL_REQUIRED — every allocated row carries a fresh official-final
 *     result fact whose winner is the row's token. Book prices never qualify a
 *     market on their own; a book-only market is refused before any book matters.
 *   - UNKNOWN_IS_UNAVAILABLE — an unknown fee, tick, min size, book or tail
 *     history refuses the row (`invalid_facts`); it is never read as zero.
 *   - REVIEW_TRUE_REFUSES — `pendingReview` true (Gamma review/dispute) refuses;
 *     null (no UMA proposal yet) is allowed for entry (late-settle-algorithm,
 *     inbox 7f522843, decision B2).
 *   - MAKER_ONLY — a level at or above a visible best ask is skipped
 *     (`would_cross`). No ask is required. Levels are < 0.999 by schema.
 *   - ONE_PLACEMENT_PER_LEVEL — a level already placed on a condition (any
 *     status) is never planned again (`already_placed`).
 *   - FRESH_FINAL_ONLY — a final older than `maxFinalAgeSec` is refused
 *     (`final_too_old`): the edge lives in the first minutes after the final.
 *   - TAIL_STOP_LATCH — when the tenant's resolved late-settle conditions that
 *     paid zero exceed `tailStopRate` of those entered, every row is `tail_stop`.
 *   - STABLE_ORDER — markets rank by assumed net USDC per capital-hour desc, ties by conditionId.
 *   - SHARED_CASH — cash = allocation − committed; debited per allocated level.
 * Side-effects: none.
 * Links: https://poly.cognidao.org/knowledge/late-settle-algorithm, story.5038,
 *   task.1791071063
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

/** Pinned implemented verifier and deliberately bounded score-decides cohort. */
export const SUPPORTED_LATE_SETTLE_PROFILE = Object.freeze({
	id: "gamma-sports-moneyline",
	ruleRevision: "score-final-v1",
	sourceId: "polymarket-gamma-sports-events",
	sports: Object.freeze(["nba", "wnba", "cbb", "cwbb", "nhl"]),
	protocols: Object.freeze(["v1", "v2"]),
} as const);

export interface SettlementCostEstimate {
	readonly fixedUsdc: number;
	readonly perShareUsdc: number;
	readonly provenance: string;
}
export interface CashReturnForecast {
	readonly hours: number;
	readonly basis: "reservation_to_confirmed_cash_return";
	readonly provenance: string;
}
export interface AdmissionEconomics {
	readonly settlementCostUsdc: number;
	readonly committedUsdc: number;
	readonly assumedNetUsdc: number;
	readonly payoutShortfallPerShare: number;
	readonly payoutShortfallProvenance: string;
	readonly lockHours: number;
	readonly lockProvenance: string;
	readonly settlementCostProvenance: string;
	readonly netUsdcPerCapitalHour: number;
	readonly fillProbability: null;
}

export interface LateSettleResultFact {
	readonly verifierProfileId?: string;
	readonly ruleRevision?: string;
	readonly sport?: string;
	readonly protocolVersion?: string | null;
	readonly sourceId: string;
	readonly sourceUri: string;
	readonly eventId: string;
	readonly gameId: string;
	readonly winnerTokenId: string;
	readonly status: "final";
	/** Review/dispute at the source: true refuses; false and null (no UMA proposal yet) allow (B2). */
	readonly pendingReview: boolean | null;
	/** When the source finished the game (Gamma finishedTimestamp, ms epoch). */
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
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	/** Maker fee in USDC per share. null = fee policy unknown → refused. */
	readonly makerFeePerShare: number | null;
	readonly bookObservedAtMs: number | null;
	readonly resultFact: LateSettleResultFact | null;
	/** Ladder levels already placed on this condition (any status). */
	readonly placedLevels: readonly number[];
	/** Late-settle cash still committed on this condition (reserved + held). */
	readonly heldCostUsdc: number;
}

/** Resolved late-settle conditions of this tenant; null = unreadable → blocks. */
export interface LateSettleTailHistory {
	readonly entered: number;
	readonly toZero: number;
}

export interface LateSettleConfig {
	/** Bid ladder, walked in this order. Each level is < 0.999. */
	readonly levels: readonly number[];
	/** Minimum 1 − level − fee per share, USDC. */
	readonly marginPerShare: number;
	readonly perMarketFraction: number;
	readonly allocatedCashUsdc: number;
	readonly resultMaxAgeSec: number;
	readonly bookMaxAgeSec: number;
	/** A final older than this (now − finishedTimestamp) is refused. */
	readonly maxFinalAgeSec: number;
	/** Latch: entry stops when toZero / entered exceeds this. */
	readonly tailStopRate: number;
	/** Explicit diagnostic canary only; permits complete empty history, never unavailable history. */
	readonly diagnosticCanary?: boolean;
	/** Pricing loss rate: a level needs (1−r)·net − r·cost > 0 (design review B3). */
	readonly pricingLossRate: number;
	/** Required admission assumptions. Omission/null permits observation and reconciliation only. */
	readonly pricingLossProvenance?: string | null;
	readonly settlementCost?: SettlementCostEstimate | null;
	readonly cashReturnForecast?: CashReturnForecast | null;
	readonly verifierProfile?: {
		readonly id: "gamma-sports-moneyline";
		readonly ruleRevision: "score-final-v1";
	} | null;
	/** Legacy finish-to-resolution observation. Never used as cash-return time. */
	readonly forecastResolutionHours: number;
	readonly forecastProvenance: string;
}

export const DEFAULT_LATE_SETTLE_CONFIG: Omit<
	LateSettleConfig,
	"allocatedCashUsdc" | "tailStopRate"
> = Object.freeze({
	levels: [0.99, 0.995],
	marginPerShare: 0.002,
	perMarketFraction: 0.1,
	resultMaxAgeSec: 60,
	bookMaxAgeSec: 5,
	maxFinalAgeSec: 300,
	// story.5038 design review B3 (wia-ee193695): pricing loss rate 0.001.
	pricingLossRate: 0.001,
	pricingLossProvenance: null,
	settlementCost: null,
	cashReturnForecast: null,
	verifierProfile: null,
	// Legacy observation only; admission never substitutes it for cash return.
	forecastResolutionHours: 2,
	forecastProvenance: "spike.5009-finish-to-close-median-2h",
});

export interface LateSettlePlanInput {
	readonly nowMs: number;
	readonly candidates: readonly LateSettleCandidate[];
	/** Cash committed by every open or held late-settle position of the tenant. */
	readonly committedCashUsdc: number;
	readonly tailHistory: LateSettleTailHistory | null;
	/** Durable assignment fact; null means the required read was unavailable. */
	readonly assignmentStopped?: boolean | null;
}

export interface LateSettleRow {
	readonly conditionId: string;
	readonly slug: string;
	readonly tokenId: string;
	/** Ladder level; null on a market-level refusal. */
	readonly level: number | null;
	readonly reason: LateSettleReason;
	/** Sub-reason for logs: which guard refused. */
	readonly detail: string;
	readonly ask: number | null;
	readonly shares: number | null;
	readonly notionalUsdc: number | null;
	readonly netPerShare: number | null;
	readonly finalAgeSec: number | null;
	readonly resultFact: LateSettleResultFact | null;
	readonly economics: AdmissionEconomics | null;
	/** Candidate score used for ordering, before the final shared-capacity resize. */
	readonly rankingScore: number | null;
}

export interface LateSettlePlan {
	readonly rows: readonly LateSettleRow[];
	readonly allocatedUsdc: number;
	readonly remainingCashUsdc: number;
	readonly reasonCounts: Readonly<Record<LateSettleReason, number>>;
}

const EPS = 1e-9;

function finitePositive(value: number | null): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function onTick(price: number, tick: number): boolean {
	const steps = price / tick;
	return Math.abs(steps - Math.round(steps)) < 1e-6;
}

export function levelKey(level: number): string {
	return level.toFixed(4);
}

function hasLevel(levels: readonly number[], level: number): boolean {
	return levels.some((l) => levelKey(l) === levelKey(level));
}

interface LevelPlan {
	readonly level: number;
	readonly shares: number;
	readonly unit: number;
	readonly netPerShare: number;
	readonly economics: AdmissionEconomics;
}

type Screened =
	| { kind: "refused"; rows: LateSettleRow[] }
	| {
			kind: "candidate";
			candidate: LateSettleCandidate;
			levels: LevelPlan[];
			skipped: LateSettleRow[];
			score: number;
			finalAgeSec: number;
	  };

function row(
	c: LateSettleCandidate,
	reason: LateSettleReason,
	detail: string,
	extra: Partial<LateSettleRow> = {},
): LateSettleRow {
	return {
		conditionId: c.conditionId,
		slug: c.slug,
		tokenId: c.winningTokenId,
		level: null,
		reason,
		detail,
		ask: c.bestAsk,
		shares: null,
		notionalUsdc: null,
		netPerShare: null,
		finalAgeSec: null,
		resultFact: c.resultFact,
		economics: null,
		rankingScore: null,
		...extra,
	};
}

/** No empirical authority is implied by these explicitly named estimates. */
export function lateSettleAdmissionConfigIssue(
	config: LateSettleConfig,
): string | null {
	const profile = config.verifierProfile;
	if (
		!profile ||
		profile.id !== SUPPORTED_LATE_SETTLE_PROFILE.id ||
		profile.ruleRevision !== SUPPORTED_LATE_SETTLE_PROFILE.ruleRevision
	)
		return "verifier_profile_unsupported";
	const cost = config.settlementCost;
	if (
		!cost ||
		!Number.isFinite(cost.fixedUsdc) ||
		cost.fixedUsdc < 0 ||
		!Number.isFinite(cost.perShareUsdc) ||
		cost.perShareUsdc < 0 ||
		!cost.provenance.trim()
	)
		return "settlement_cost_unknown";
	const lock = config.cashReturnForecast;
	if (
		!lock ||
		!finitePositive(lock.hours) ||
		lock.basis !== "reservation_to_confirmed_cash_return" ||
		!lock.provenance.trim()
	)
		return "cash_return_forecast_unknown";
	if (
		!Number.isFinite(config.pricingLossRate) ||
		config.pricingLossRate < 0 ||
		config.pricingLossRate >= 1 ||
		!config.pricingLossProvenance?.trim()
	)
		return "payout_shortfall_unknown";
	return null;
}

function economicsAtSize(
	config: LateSettleConfig,
	shares: number,
	unit: number,
): AdmissionEconomics {
	const cost = config.settlementCost!;
	const lock = config.cashReturnForecast!;
	const settlementCostUsdc = cost.fixedUsdc + shares * cost.perShareUsdc;
	// Entry reservations commit acquisition and maker fees. Settlement is an
	// estimated economic charge, not a fabricated venue cash reservation.
	const committedUsdc = shares * unit;
	const assumedNetUsdc =
		shares * (1 - config.pricingLossRate - unit) - settlementCostUsdc;
	return {
		settlementCostUsdc,
		committedUsdc,
		assumedNetUsdc,
		payoutShortfallPerShare: config.pricingLossRate,
		payoutShortfallProvenance: config.pricingLossProvenance!,
		lockHours: lock.hours,
		lockProvenance: lock.provenance,
		settlementCostProvenance: cost.provenance,
		netUsdcPerCapitalHour: assumedNetUsdc / (committedUsdc * lock.hours),
		fillProbability: null,
	};
}
function sharesWithin(capacity: number, unit: number): number {
	return Math.max(0, Math.floor(capacity / unit + EPS));
}
function edgeIssue(
	config: LateSettleConfig,
	shares: number,
	unit: number,
	economics: AdmissionEconomics,
): string | null {
	if (
		1 - unit - economics.settlementCostUsdc / shares <
		config.marginPerShare - EPS
	)
		return "below_margin";
	return economics.assumedNetUsdc <= EPS ? "loss_adjusted_nonpositive" : null;
}

function screen(
	c: LateSettleCandidate,
	config: LateSettleConfig,
	nowMs: number,
): Screened {
	const refuse = (
		reason: LateSettleReason,
		detail: string,
		extra: Partial<LateSettleRow> = {},
	): Screened => ({ kind: "refused", rows: [row(c, reason, detail, extra)] });
	// OFFICIAL_FINAL_REQUIRED — first, so a book-only market is always refused.
	const fact = c.resultFact;
	if (fact === null) return refuse("not_eligible", "no_official_final");
	if (
		!c.conditionId ||
		!c.winningTokenId ||
		!c.losingTokenId ||
		c.winningTokenId === c.losingTokenId
	) {
		return refuse("invalid_facts", "token_mapping_invalid");
	}
	if (fact.status !== "final" || fact.pendingReview === true) {
		return refuse("not_eligible", "final_not_cleared");
	}
	if (fact.winnerTokenId !== c.winningTokenId) {
		return refuse("invalid_facts", "winner_token_mismatch");
	}
	const configIssue = lateSettleAdmissionConfigIssue(config);
	if (configIssue) return refuse("invalid_facts", configIssue);
	const profile = SUPPORTED_LATE_SETTLE_PROFILE;
	if (
		fact.verifierProfileId !== profile.id ||
		fact.ruleRevision !== profile.ruleRevision ||
		fact.sourceId !== profile.sourceId ||
		!profile.sports.some((s) => s === fact.sport)
	)
		return refuse("invalid_facts", "result_profile_mismatch");
	if (!profile.protocols.some((p) => p === fact.protocolVersion))
		return refuse("invalid_facts", "protocol_unsupported");
	const finalAgeSec = (nowMs - fact.publishedAtMs) / 1000;
	const resultAgeSec = (nowMs - fact.observedAtMs) / 1000;
	if (
		!Number.isFinite(resultAgeSec) ||
		resultAgeSec < 0 ||
		resultAgeSec > config.resultMaxAgeSec ||
		!Number.isFinite(finalAgeSec) ||
		fact.publishedAtMs > fact.observedAtMs
	) {
		return refuse("invalid_facts", "result_stale", { finalAgeSec });
	}
	if (finalAgeSec > config.maxFinalAgeSec) {
		return refuse("not_eligible", "final_too_old", { finalAgeSec });
	}
	if (
		c.bookObservedAtMs === null ||
		(nowMs - c.bookObservedAtMs) / 1000 > config.bookMaxAgeSec ||
		nowMs < c.bookObservedAtMs
	) {
		return refuse("invalid_facts", "book_stale", { finalAgeSec });
	}
	if (!finitePositive(c.tickSize) || !finitePositive(c.minOrderShares)) {
		return refuse("invalid_facts", "market_constraints_unknown", {
			finalAgeSec,
		});
	}
	if (
		c.makerFeePerShare === null ||
		!Number.isFinite(c.makerFeePerShare) ||
		c.makerFeePerShare < 0
	) {
		return refuse("invalid_facts", "fee_unknown", { finalAgeSec });
	}
	const fee = c.makerFeePerShare;
	const tick = c.tickSize;
	const minShares = c.minOrderShares;
	const marketCap = Math.max(
		0,
		Math.min(
			10,
			config.allocatedCashUsdc * 0.1,
			config.allocatedCashUsdc * config.perMarketFraction,
		) - c.heldCostUsdc,
	);
	const levelCap = Math.min(
		5,
		(config.allocatedCashUsdc * config.perMarketFraction) /
			Math.max(1, config.levels.length),
	);
	let marketLeft = marketCap;
	const levels: LevelPlan[] = [];
	const skipped: LateSettleRow[] = [];
	for (const level of config.levels) {
		const skip = (reason: LateSettleReason, detail: string) =>
			skipped.push(row(c, reason, detail, { level, finalAgeSec }));
		if (hasLevel(c.placedLevels, level)) {
			skip("not_eligible", "already_placed");
			continue;
		}
		if (!(level > 0 && level < 0.999) || !onTick(level, tick)) {
			skip("invalid_facts", "level_unrepresentable");
			continue;
		}
		// MAKER_ONLY — never at or through a visible ask.
		if (c.bestAsk !== null && level >= c.bestAsk - EPS) {
			skip("not_eligible", "would_cross");
			continue;
		}
		const unit = level + fee;
		const shares = sharesWithin(Math.min(levelCap, marketLeft), unit);
		if (shares < minShares) {
			skip("no_capacity", "below_min_size");
			continue;
		}
		const economics = economicsAtSize(config, shares, unit);
		const issue = edgeIssue(config, shares, unit, economics);
		if (issue) {
			skipped.push(
				row(c, "edge_too_small", issue, { level, finalAgeSec, economics }),
			);
			continue;
		}
		const netPerShare = 1 - unit - economics.settlementCostUsdc / shares;
		marketLeft -= economics.committedUsdc;
		levels.push({ level, shares, unit, netPerShare, economics });
	}
	const score =
		levels.length === 0
			? 0
			: levels.reduce((s, l) => s + l.economics.assumedNetUsdc, 0) /
				(levels.reduce((s, l) => s + l.economics.committedUsdc, 0) *
					config.cashReturnForecast!.hours);
	return {
		kind: "candidate",
		candidate: c,
		levels,
		skipped,
		score,
		finalAgeSec,
	};
}

/** Pure late-settle plan. `nowMs` is supplied by the runtime. */
export function planLateSettle(input: {
	readonly input: LateSettlePlanInput;
	readonly config: LateSettleConfig;
}): LateSettlePlan {
	const { config } = input;
	const { nowMs, candidates, committedCashUsdc, tailHistory } = input.input;
	const refusedRows: LateSettleRow[] = [];
	const ranked: Extract<Screened, { kind: "candidate" }>[] = [];
	for (const c of candidates) {
		const s =
			config.allocatedCashUsdc * config.perMarketFraction > 10 + EPS
				? {
						kind: "refused" as const,
						rows: [row(c, "invalid_facts", "market_cap_exceeds_10")],
					}
				: screen(c, config, nowMs);
		if (s.kind === "refused") refusedRows.push(...s.rows);
		else {
			ranked.push(s);
			refusedRows.push(...s.skipped);
		}
	}
	ranked.sort((a, b) => {
		const d = b.score - a.score;
		if (Math.abs(d) > EPS) return d;
		return a.candidate.conditionId < b.candidate.conditionId
			? -1
			: a.candidate.conditionId > b.candidate.conditionId
				? 1
				: 0;
	});
	// UNKNOWN_IS_UNAVAILABLE + TAIL_STOP_LATCH.
	const tailDetail =
		input.input.assignmentStopped === true
			? "assignment_tail_stop"
			: input.input.assignmentStopped === null
				? "assignment_stop_unavailable"
				: tailHistory === null
					? "tail_history_unavailable"
					: tailHistory.entered === 0 && config.diagnosticCanary !== true
						? "empty_tail_history_requires_canary"
						: tailHistory.entered > 0 &&
								tailHistory.toZero / tailHistory.entered > config.tailStopRate
							? "tail_stop_latched"
							: null;
	let remaining = Math.max(0, config.allocatedCashUsdc - committedCashUsdc);
	let allocatedUsdc = 0;
	const eventAllocated = new Map<string, number>();
	const eventHeld = new Map<string, number>();
	for (const c of candidates) {
		const eventId = c.resultFact?.eventId ?? c.conditionId;
		eventHeld.set(
			eventId,
			Math.max(eventHeld.get(eventId) ?? 0, c.heldCostUsdc),
		);
	}
	const eventCap = Math.min(
		10,
		config.allocatedCashUsdc * 0.1,
		config.allocatedCashUsdc * config.perMarketFraction,
	);
	const rows: LateSettleRow[] = [];
	for (const r of ranked) {
		const c = r.candidate;
		for (const l of r.levels) {
			const base = {
				level: l.level,
				netPerShare: l.netPerShare,
				rankingScore: r.score,
				finalAgeSec: r.finalAgeSec,
			};
			if (tailDetail !== null) {
				rows.push(
					row(
						c,
						input.input.assignmentStopped !== true &&
							(tailHistory === null ||
								input.input.assignmentStopped === null ||
								(tailHistory.entered === 0 && config.diagnosticCanary !== true))
							? "invalid_facts"
							: "tail_stop",
						tailDetail,
						base,
					),
				);
				continue;
			}
			const eventId = c.resultFact?.eventId ?? c.conditionId;
			const eventRemaining = Math.max(
				0,
				eventCap -
					(eventHeld.get(eventId) ?? 0) -
					(eventAllocated.get(eventId) ?? 0),
			);
			const shares = Math.floor(
				Math.min(
					l.shares,
					sharesWithin(Math.min(remaining, eventRemaining), l.unit),
				) + EPS,
			);
			if (shares < (c.minOrderShares ?? Number.POSITIVE_INFINITY)) {
				rows.push(row(c, "no_capacity", "cash_exhausted", base));
				continue;
			}
			const economics = economicsAtSize(config, shares, l.unit);
			const issue = edgeIssue(config, shares, l.unit, economics);
			if (issue) {
				rows.push(row(c, "edge_too_small", issue, { ...base, economics }));
				continue;
			}
			const notionalUsdc = Number((shares * l.level).toFixed(6));
			remaining -= economics.committedUsdc;
			allocatedUsdc += notionalUsdc;
			eventAllocated.set(
				eventId,
				(eventAllocated.get(eventId) ?? 0) + economics.committedUsdc,
			);
			rows.push(
				row(c, "allocated", "allocated", {
					...base,
					shares,
					notionalUsdc,
					netPerShare: 1 - l.unit - economics.settlementCostUsdc / shares,
					economics,
				}),
			);
		}
	}
	refusedRows.sort((a, b) =>
		a.conditionId < b.conditionId ? -1 : a.conditionId > b.conditionId ? 1 : 0,
	);
	const all = [...rows, ...refusedRows];
	const reasonCounts = Object.fromEntries(
		LATE_SETTLE_REASONS.map((r) => [r, 0]),
	) as Record<LateSettleReason, number>;
	for (const r of all) reasonCounts[r.reason] += 1;
	return {
		rows: all,
		allocatedUsdc: Number(allocatedUsdc.toFixed(6)),
		remainingCashUsdc: Number(Math.max(0, remaining).toFixed(6)),
		reasonCounts,
	};
}
