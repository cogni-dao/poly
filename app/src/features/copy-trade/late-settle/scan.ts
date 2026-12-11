// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/late-settle/scan`
 * Purpose: One late-settle dry-run scan tick (task.1791071059, task.1791071067):
 *   bounded official-final read, book reads for facted markets only, registry
 *   evaluation, one bounded closed-moneyline read for the UMA wait, and the
 *   `poly.late_settle.scan` / `.decision` / `.resolution` log lines.
 * Scope: Feature logic behind injected ports (result/book client, logger,
 *   clock). Places NO orders: no wallet, ledger, DB or CLOB writes.
 * Invariants:
 *   - DRY_RUN_ONLY — decision orders are logged, never dispatched.
 *   - REGISTRY_IS_THE_ONLY_PLANNER_SEAM — evaluation goes through
 *     `evaluateAlgorithm(ALGORITHM_DEFINITIONS["poly.late-settle"])`.
 *   - BOOKS_ONLY_FOR_FACTS — a market without an official-final fact is refused
 *     before any book matters, so it spends no book read. ≤MAX_BOOK_READS per
 *     tick, BOOK_CONCURRENCY at a time.
 *   - LINEAGE_ON_LOGS — tick and decision lines log through
 *     `logger.child(evaluation.lineage)`.
 *   - SATURATION_VISIBLE — `events_returned`, `page_saturated`, `book_targets`
 *     and `book_cap_hit` on every tick.
 *   - DECISIONS_ONLY_FOR_FINALS — decision lines are logged only for rows with
 *     an official-final fact; refusals without one live in the reasons histogram
 *     and the `refusals` histogram keyed by provider refusal.
 *   - BOOK_UNREAD_IS_NULL — a final whose book was not read logs bid, ask and
 *     their sizes as null with book_read=false, never 0.
 *   - RESOLUTION_ONCE_PER_PROCESS — a closed condition gets one `.resolution`
 *     line when its closedTime is newer than the caller's in-memory high-water
 *     mark; the tick returns the advanced mark. A restart may repeat lines;
 *     readers dedupe by condition_id.
 *   - UNREADABLE_NEVER_MINUTES — a missing stamp or negative interval is counted
 *     on the tick line (`resolution_unreadable`), never logged as minutes.
 *   - RESOLUTION_READ_IS_ISOLATED — a failed closed-market read is reported on
 *     the tick line; it never blocks the decision lines.
 * Side-effects: IO through the injected client; logs.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-murmur-3a0837b4,
 *   https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-da8c3143
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import type {
	ClobBookTop,
	ClosedMoneyline,
	ClosedMoneylinesRead,
	SportsFinalsRead,
	SportsMoneylineCandidate,
} from "@cogni/poly-market-provider/adapters/polymarket";
import pLimit from "p-limit";
import { EVENT_NAMES } from "@/shared/observability/events";
import { ALGORITHM_DEFINITIONS, evaluateAlgorithm } from "../algorithm-registry";
import {
	DEFAULT_LATE_SETTLE_CONFIG,
	type LateSettleCandidate,
	type LateSettleConfig,
	type LateSettlePlan,
} from "./plan";

export const LATE_SETTLE_LOOKBACK_MS = 12 * 60 * 60 * 1000;
export const MAX_BOOK_READS = 30;
export const BOOK_CONCURRENCY = 6;
/** Wall-clock bound for one tick; in-flight reads are aborted after it. */
export const TICK_DEADLINE_MS = 30_000;
/** Dry-run sizing denominator only; no cash is read or reserved. */
export const DRY_RUN_ALLOCATED_CASH_USDC = 1000;

/** Port: the provider's result + book reads. */
export interface LateSettleScanClient {
	listOfficialFinalMoneylines(params: {
		endDateMin: Date;
		endDateMax: Date;
		observedAtMs: () => number;
		signal?: AbortSignal;
	}): Promise<SportsFinalsRead>;
	getBookTop(
		tokenId: string,
		observedAtMs: () => number,
		signal?: AbortSignal,
	): Promise<ClobBookTop>;
	listRecentlyClosedMoneylines(params: {
		signal?: AbortSignal;
	}): Promise<ClosedMoneylinesRead>;
}

export interface LateSettleScanDeps {
	readonly client: LateSettleScanClient;
	readonly logger: LoggerPort;
	readonly implementationRevision: string;
	readonly now: () => number;
	readonly config?: LateSettleConfig;
	/** closedTime high-water mark from the previous tick; null on the first. */
	readonly resolutionHighWaterMs?: number | null;
}

export interface LateSettleScanResult {
	readonly plan: LateSettlePlan | null;
	readonly bookReads: number;
	readonly read: SportsFinalsRead;
	/** Conditions logged as `.resolution` lines this tick. */
	readonly resolutions: readonly ClosedMoneyline[];
	/** Advanced closedTime high-water mark for the next tick. */
	readonly resolutionHighWaterMs: number | null;
}

export interface ResolutionSelection {
	readonly logged: readonly ClosedMoneyline[];
	/** Unreadable rows newer than the mark, plus rows with no closedTime. */
	readonly unreadable: Readonly<Record<string, number>>;
	readonly highWaterMs: number | null;
	/** A saturated page entirely newer than the mark may have skipped closes. */
	readonly gapPossible: boolean;
}

/**
 * Pure: the closed rows newer than the closedTime high-water mark. Readable
 * rows are logged; unreadable ones are counted by reason. A row without a
 * closedTime cannot be ordered against the mark, so it is counted every read.
 */
export function selectNewResolutions(
	read: ClosedMoneylinesRead,
	highWaterMs: number | null,
): ResolutionSelection {
	const logged: ClosedMoneyline[] = [];
	const unreadable: Record<string, number> = {};
	let next = highWaterMs;
	let older = 0;
	for (const m of read.markets) {
		const isNew =
			m.closedAtMs === null || highWaterMs === null || m.closedAtMs > highWaterMs;
		if (m.closedAtMs !== null && (next === null || m.closedAtMs > next)) {
			next = m.closedAtMs;
		}
		if (!isNew) {
			older += 1;
			continue;
		}
		if (m.unreadable !== null || m.waitMinutes === null) {
			const key = m.unreadable ?? "missing_closed_time";
			unreadable[key] = (unreadable[key] ?? 0) + 1;
			continue;
		}
		logged.push(m);
	}
	logged.sort((a, b) =>
		a.conditionId < b.conditionId ? -1 : a.conditionId > b.conditionId ? 1 : 0,
	);
	return {
		logged,
		unreadable,
		highWaterMs: next,
		gapPossible: highWaterMs !== null && read.pageSaturated && older === 0,
	};
}

/** Pure: tick histogram keyed by the provider refusal of every non-final row. */
export function refusalHistogram(
	candidates: readonly SportsMoneylineCandidate[],
): Record<string, number> {
	const out: Record<string, number> = {};
	for (const c of candidates) {
		if (c.fact !== null) continue;
		const key = c.refusal ?? "no_official_final";
		out[key] = (out[key] ?? 0) + 1;
	}
	return out;
}


function toPlannerCandidate(
	c: SportsMoneylineCandidate,
	book: ClobBookTop | undefined,
): LateSettleCandidate {
	return {
		conditionId: c.conditionId,
		slug: c.eventSlug,
		winningTokenId: c.winningTokenId ?? "",
		losingTokenId: c.losingTokenId ?? "",
		bestAsk: book?.bestAsk ?? null,
		opportunityDepthShares: book?.bestAskShares ?? null,
		tickSize: book?.tickSize ?? c.tickSize,
		minOrderShares: book?.minOrderShares ?? c.minOrderShares,
		makerFeePerShare: c.makerFeePerShare,
		bookObservedAtMs: book?.observedAtMs ?? null,
		resultFact: c.fact
			? {
					sourceId: c.fact.sourceId,
					sourceUri: c.fact.sourceUri,
					eventId: c.fact.eventId,
					gameId: c.fact.gameId,
					winnerTokenId: c.fact.winnerTokenId,
					status: c.fact.status,
					pendingReview: c.fact.pendingReview,
					publishedAtMs: c.fact.publishedAtMs,
					observedAtMs: c.fact.observedAtMs,
				}
			: null,
	};
}

/**
 * One dry-run scan tick. Throws on an unreadable source reply or when the
 * TICK_DEADLINE_MS wall-clock bound aborts the result read.
 */
export async function runLateSettleScanTick(
	deps: LateSettleScanDeps,
): Promise<LateSettleScanResult> {
	const deadline = new AbortController();
	const timer = setTimeout(() => deadline.abort(), TICK_DEADLINE_MS);
	try {
		return await scanTick(deps, deadline.signal);
	} finally {
		clearTimeout(timer);
	}
}

async function scanTick(
	deps: LateSettleScanDeps,
	signal: AbortSignal,
): Promise<LateSettleScanResult> {
	const { now } = deps;
	const started = now();
	// RESOLUTION_READ_IS_ISOLATED — runs alongside the finals read; a failure
	// becomes a tick field, never a thrown tick.
	const closedRead: Promise<ClosedMoneylinesRead | Error> = deps.client
		.listRecentlyClosedMoneylines({ signal })
		.catch((err: unknown) =>
			err instanceof Error ? err : new Error(String(err)),
		);
	const read = await deps.client.listOfficialFinalMoneylines({
		endDateMin: new Date(started - LATE_SETTLE_LOOKBACK_MS),
		endDateMax: new Date(started),
		observedAtMs: now,
		signal,
	});
	const candidates = [...read.candidates].sort((a, b) =>
		a.conditionId < b.conditionId ? -1 : a.conditionId > b.conditionId ? 1 : 0,
	);

	// Books are keyed by token id: two markets never share one book entry.
	const factedTokens = [
		...new Set(
			candidates.flatMap((c) =>
				c.fact !== null && c.winningTokenId ? [c.winningTokenId] : [],
			),
		),
	];
	const bookTargets = factedTokens.slice(0, MAX_BOOK_READS);
	const limit = pLimit(BOOK_CONCURRENCY);
	const books = new Map<string, ClobBookTop>();
	let bookErrors = 0;
	await Promise.all(
		bookTargets.map((tokenId) =>
			limit(async () => {
				if (signal.aborted) {
					bookErrors += 1;
					return;
				}
				try {
					books.set(
						tokenId,
						await deps.client.getBookTop(tokenId, now, signal),
					);
				} catch {
					bookErrors += 1;
				}
			}),
		),
	);

	const config: LateSettleConfig = deps.config ?? {
		...DEFAULT_LATE_SETTLE_CONFIG,
		allocatedCashUsdc: DRY_RUN_ALLOCATED_CASH_USDC,
	};
	// Taken after every book read so the planner's 5 s book-age check is honest.
	const nowMs = now();
	const evaluation = evaluateAlgorithm({
		definition: ALGORITHM_DEFINITIONS["poly.late-settle"],
		input: {
			nowMs,
			candidates: candidates.map((c) =>
				toPlannerCandidate(
					c,
					c.winningTokenId ? books.get(c.winningTokenId) : undefined,
				),
			),
		},
		config,
		implementationRevision: deps.implementationRevision,
		assignmentId: "late-settle-dry-run",
		correlationId: `late-settle-scan:${nowMs}`,
	});
	const log = deps.logger.child({
		component: "late-settle-scan",
		...evaluation.lineage,
	});
	const priorHighWater = deps.resolutionHighWaterMs ?? null;
	const closed = await closedRead;
	const selection =
		closed instanceof Error ? null : selectNewResolutions(closed, priorHighWater);
	for (const m of selection?.logged ?? []) {
		log.info(
			{
				event: EVENT_NAMES.POLY_LATE_SETTLE_RESOLUTION,
				dry_run: true,
				condition_id: m.conditionId,
				event_slug: m.eventSlug,
				series_slug: m.seriesSlug,
				question: m.question,
				finished_at: iso(m.finishedAtMs),
				closed_at: iso(m.closedAtMs),
				wait_minutes: m.waitMinutes,
				uma_end_date: iso(m.umaEndDateMs),
				uma_resolution_status: m.umaResolutionStatus,
			},
			"late-settle resolution observed (dry run)",
		);
	}
	const resolutionHighWaterMs = selection?.highWaterMs ?? priorHighWater;
	const resolutionSummary =
		closed instanceof Error || selection === null
			? {
					resolution_read: "error",
					resolution_error:
						closed instanceof Error ? closed.message : "unknown",
				}
			: {
					resolution_read: "ok",
					resolution_returned: closed.marketsReturned,
					resolution_page_saturated: closed.pageSaturated,
					resolution_logged: selection.logged.length,
					resolution_unreadable: Object.values(selection.unreadable).reduce(
						(a, b) => a + b,
						0,
					),
					resolution_unreadable_reasons: selection.unreadable,
					resolution_gap_possible: selection.gapPossible,
					resolution_high_water: iso(resolutionHighWaterMs),
				};
	const tickBase = {
		event: EVENT_NAMES.POLY_LATE_SETTLE_SCAN,
		dry_run: true,
		events_returned: read.marketsReturned,
		page_saturated: read.pageSaturated,
		finished_events: read.finishedEvents,
		events_read: read.eventsRead,
		book_targets: factedTokens.length,
		book_cap_hit: factedTokens.length > MAX_BOOK_READS,
		book_reads: books.size,
		book_errors: bookErrors,
		deadline_hit: signal.aborted,
		refusals: refusalHistogram(candidates),
		...resolutionSummary,
	};
	const plan = (evaluation.decision.diagnostics.source_plan ??
		null) as LateSettlePlan | null;
	if (!plan) {
		log.warn(
			{
				...tickBase,
				phase: "blocked",
				reason: evaluation.decision.reason,
				evaluated: candidates.length,
				duration_ms: now() - started,
			},
			"late-settle scan blocked before planning",
		);
		return {
			plan: null,
			bookReads: books.size,
			read,
			resolutions: selection?.logged ?? [],
			resolutionHighWaterMs,
		};
	}

	const byCondition = new Map(candidates.map((c) => [c.conditionId, c]));
	// Decision lines only for rows with an official final; the rest are counted
	// in the tick's reasons histogram.
	for (const row of plan.rows) {
		const source = byCondition.get(row.conditionId);
		const fact = source?.fact ?? null;
		if (fact === null) continue;
		const book = row.tokenId ? books.get(row.tokenId) : undefined;
		log.info(
			{
				event: EVENT_NAMES.POLY_LATE_SETTLE_DECISION,
				dry_run: true,
				condition_id: row.conditionId,
				slug: row.slug,
				question: source?.question ?? null,
				token_id: row.tokenId,
				reason: row.reason,
				detail: row.detail,
				result_sport: fact.sport,
				// Seconds since the source published the final.
				result_age_sec: round1((nowMs - fact.publishedAtMs) / 1000),
				uma_resolution_status: source?.umaResolutionStatus ?? null,
				// BOOK_UNREAD_IS_NULL — null, never 0, when no book was read.
				book_read: book !== undefined,
				bid: book?.bestBid ?? null,
				bid_shares: book?.bestBidShares ?? null,
				ask: book?.bestAsk ?? null,
				ask_shares: book?.bestAskShares ?? null,
				limit: row.limit,
				size_shares:
					row.allocation?.shares ?? row.wouldAllocate?.shares ?? null,
				would_allocate_usdc: row.wouldAllocate?.notionalUsdc ?? null,
				allocated_usdc: row.allocation?.notionalUsdc ?? null,
				score_usdc_per_hour: row.score?.usdcPerLockedHour ?? null,
				net_per_share: row.score?.netPerShare ?? null,
				planned_shares: row.score?.plannedShares ?? null,
				maker_fee_per_share: source?.makerFeePerShare ?? null,
				result_source: fact.sourceId,
				result_source_uri: fact.sourceUri,
				result_game_id: fact.gameId,
				result_winner: fact.winnerName,
				result_score: fact.score,
				result_period: fact.period,
				result_pending_review: fact.pendingReview,
				result_published_at: new Date(fact.publishedAtMs).toISOString(),
				// Planner freshness: seconds since the final was last observed.
				result_observed_age_sec: row.resultAgeSec,
			},
			"late-settle decision (dry run)",
		);
	}
	log.info(
		{
			...tickBase,
			phase: "tick",
			evaluated: plan.rows.length,
			official_final: candidates.filter((c) => c.fact !== null).length,
			eligible: plan.reasonCounts.tail_stop + plan.reasonCounts.allocated,
			would_allocate_count: plan.rows.filter((r) => r.wouldAllocate !== null)
				.length,
			would_allocate_usdc: plan.wouldAllocateUsdc,
			allocated_usdc: plan.allocatedUsdc,
			reasons: plan.reasonCounts,
			decision_status: evaluation.decision.status,
			decision_reason: evaluation.decision.reason,
			duration_ms: now() - started,
		},
		"late-settle scan tick (dry run)",
	);
	return {
		plan,
		bookReads: books.size,
		read,
		resolutions: selection?.logged ?? [],
		resolutionHighWaterMs,
	};
}

function iso(ms: number | null): string | null {
	return ms === null ? null : new Date(ms).toISOString();
}

function round1(n: number): number {
	return Math.round(n * 10) / 10;
}
