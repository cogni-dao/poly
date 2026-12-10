// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/late-settle/scan`
 * Purpose: One late-settle dry-run scan tick (task.1791071059): bounded
 *   official-final read, book reads for facted markets only, registry
 *   evaluation, and the `poly.late_settle.scan` / `.decision` log lines.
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
 *     an official-final fact; refusals without one live in the reasons histogram.
 * Side-effects: IO through the injected client; logs.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-murmur-3a0837b4
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import type {
	ClobBookTop,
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
}

export interface LateSettleScanDeps {
	readonly client: LateSettleScanClient;
	readonly logger: LoggerPort;
	readonly implementationRevision: string;
	readonly now: () => number;
	readonly config?: LateSettleConfig;
}

export interface LateSettleScanResult {
	readonly plan: LateSettlePlan | null;
	readonly bookReads: number;
	readonly read: SportsFinalsRead;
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
		return { plan: null, bookReads: books.size, read };
	}

	const byCondition = new Map(candidates.map((c) => [c.conditionId, c]));
	// Decision lines only for rows with an official final; the rest are counted
	// in the tick's reasons histogram.
	for (const row of plan.rows) {
		const source = byCondition.get(row.conditionId);
		const fact = source?.fact ?? null;
		if (fact === null) continue;
		log.info(
			{
				event: EVENT_NAMES.POLY_LATE_SETTLE_DECISION,
				dry_run: true,
				condition_id: row.conditionId,
				slug: row.slug,
				question: source?.question ?? null,
				token_id: row.tokenId,
				reason: row.reason,
				detail:
					row.detail === "no_official_final" && source?.refusal
						? `no_official_final:${source.refusal}`
						: row.detail,
				ask: row.ask,
				book_read: row.tokenId !== "" && books.has(row.tokenId),
				bid: row.tokenId ? (books.get(row.tokenId)?.bestBid ?? null) : null,
				limit: row.limit,
				size_shares:
					row.allocation?.shares ?? row.wouldAllocate?.shares ?? null,
				would_allocate_usdc: row.wouldAllocate?.notionalUsdc ?? null,
				allocated_usdc: row.allocation?.notionalUsdc ?? null,
				score_usdc_per_hour: row.score?.usdcPerLockedHour ?? null,
				net_per_share: row.score?.netPerShare ?? null,
				planned_shares: row.score?.plannedShares ?? null,
				maker_fee_per_share: source?.makerFeePerShare ?? null,
				uma_resolution_status: source?.umaResolutionStatus ?? null,
				result_source: fact?.sourceId ?? null,
				result_source_uri: fact?.sourceUri ?? null,
				result_sport: fact?.sport ?? null,
				result_game_id: fact?.gameId ?? null,
				result_winner: fact?.winnerName ?? null,
				result_score: fact?.score ?? null,
				result_period: fact?.period ?? null,
				result_pending_review: fact?.pendingReview ?? null,
				result_published_at: fact
					? new Date(fact.publishedAtMs).toISOString()
					: null,
				result_age_sec: row.resultAgeSec,
				final_age_sec: fact ? (nowMs - fact.publishedAtMs) / 1000 : null,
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
	return { plan, bookReads: books.size, read };
}
