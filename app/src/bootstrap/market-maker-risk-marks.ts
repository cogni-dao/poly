// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/market-maker-risk-marks`
 * Purpose: The assignment guard's market marks from facts the process already
 *   holds (bug.5289). Every lane's per-game poll leaves its latest Gamma row
 *   here; a closed, settled row is kept for good; Gamma is read only for the
 *   rest. A refused Gamma call the guard did not need can no longer refuse
 *   admission on every lane at once.
 * Scope: Runtime wiring: one process map and its counters. What a final mark
 *   is belongs to the guard (`isFinalMark`); freshness is the feed's own gap
 *   limit (`marketMakerGameGapLimitMs`).
 * Invariants:
 *   - FED_OR_FINAL — a mark is a fed row younger than the gap limit, a final
 *     row, or a row Gamma returned in this read; never an older open row.
 *   - FAIL_CLOSED — a failed read of the rest rejects the whole marks read.
 *   - NO_RETRY — no retry, backoff or timer; a read either finds a mark in
 *     memory or asks Gamma once per batch.
 *   - KEYS_ARE_LOWERCASE — condition ids are keyed lowercase, as the guard
 *     matches them (`measureAssignmentRisk`).
 *   - FED_AGE_FROM_REQUEST — a fed row is stamped when its poll was sent, not
 *     when it answered, so a slow poll cannot stretch the gap limit.
 *   - BOUNDED_BY_USE — each read drops fed rows past the gap limit (no timer).
 *     Final rows stay for the process's life: one per market a guarded
 *     account traded, cleared on restart.
 * Side-effects: one log line per read; the rest read through `readRest`.
 * Links: https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate,
 *   https://poly.cognidao.org/work/items/bug.5289
 * @public
 */

import type { AssignmentMarketMark } from "@/features/assignment-guards";
import { EVENT_NAMES } from "@/shared/observability/events";

/** The Gamma row fields a mark needs. */
export interface RiskMarkRow {
	readonly conditionId: string;
	readonly closed: boolean | null;
	readonly tokens: readonly { tokenId: string }[] | null;
	readonly outcomePrices: readonly number[] | null;
	readonly eventId?: string | null | undefined;
	readonly eventSlug?: string | null | undefined;
}

export interface MakerRiskMarksDeps {
	/** The feed's gap limit with no held polls. */
	readonly freshForMs: number;
	readonly isFinal: (mark: AssignmentMarketMark) => boolean;
	readonly now?: () => number;
}

export interface MakerRiskMarksReadContext {
	/** Gamma rows of these ids, open and closed; counts each request it sends. */
	readonly readRest: (
		conditionIds: readonly string[],
		requests: { count: number },
	) => Promise<readonly RiskMarkRow[]>;
	readonly emit: (fields: Record<string, unknown>) => void;
}

export interface MakerRiskMarks {
	/**
	 * One lane's per-game poll result, stamped at `requestedAtMs` (when the
	 * poll was sent); a null row drops the fed mark.
	 */
	recordFed(
		conditionId: string,
		row: RiskMarkRow | null,
		requestedAtMs: number,
	): void;
	read(
		conditionIds: readonly string[],
		context: MakerRiskMarksReadContext,
	): Promise<readonly AssignmentMarketMark[]>;
}

/** Process key for the one marks store. */
export const MAKER_RISK_MARKS_KEY = "poly.maker_risk_marks";

/** Gamma requests the pre-bug.5289 read sent: two per batch of 50 ids. */
const GAMMA_BATCH = 50;

function markOf(row: RiskMarkRow): AssignmentMarketMark {
	return {
		conditionId: row.conditionId,
		closed: row.closed,
		tokens: row.tokens?.map((token) => ({ tokenId: token.tokenId })) ?? null,
		outcomePrices: row.outcomePrices ? [...row.outcomePrices] : null,
		...(row.eventId !== undefined ? { eventId: row.eventId } : {}),
		...(row.eventSlug !== undefined ? { eventSlug: row.eventSlug } : {}),
	};
}

export function createMakerRiskMarks(deps: MakerRiskMarksDeps): MakerRiskMarks {
	const now = deps.now ?? Date.now;
	const fed = new Map<string, { mark: AssignmentMarketMark; atMs: number }>();
	const final = new Map<string, AssignmentMarketMark>();
	const totals = { reads: 0, venueCalls: 0, baselineCalls: 0 };

	return {
		recordFed(conditionId, row, requestedAtMs) {
			const key = conditionId.toLowerCase();
			if (row === null) {
				fed.delete(key);
				return;
			}
			const mark = markOf(row);
			if (deps.isFinal(mark)) final.set(key, mark);
			fed.set(key, { mark, atMs: requestedAtMs });
		},

		async read(conditionIds, context) {
			const byKey = new Map<string, string>();
			for (const id of conditionIds) {
				const key = id.toLowerCase();
				if (!byKey.has(key)) byKey.set(key, id);
			}
			const marks: AssignmentMarketMark[] = [];
			const rest: string[] = [];
			let marksFed = 0;
			let marksFinal = 0;
			const nowMs = now();
			for (const [key, entry] of fed) {
				if (nowMs - entry.atMs > deps.freshForMs) fed.delete(key);
			}
			for (const [key, id] of byKey) {
				const kept = final.get(key);
				if (kept) {
					marks.push(kept);
					marksFinal += 1;
					continue;
				}
				const entry = fed.get(key);
				if (entry) {
					marks.push(entry.mark);
					marksFed += 1;
					continue;
				}
				rest.push(id);
			}
			const requests = { count: 0 };
			totals.reads += 1;
			totals.baselineCalls += 2 * Math.ceil(byKey.size / GAMMA_BATCH);
			let restClosed = 0;
			let marksRead = 0;
			const emit = (failed: boolean) =>
				context.emit({
					event: EVENT_NAMES.POLY_MAKER_RISK_MARKS_READ,
					failed,
					window_conditions: byKey.size,
					marks_fed: marksFed,
					marks_final: marksFinal,
					marks_read: marksRead,
					rest_conditions: rest.length,
					rest_closed: restClosed,
					venue_calls: requests.count,
					reads_total: totals.reads,
					venue_calls_total: totals.venueCalls,
					baseline_calls_total: totals.baselineCalls,
				});
			try {
				if (rest.length > 0) {
					const rows = await context.readRest(rest, requests);
					for (const row of rows) {
						const mark = markOf(row);
						if (mark.closed === true) restClosed += 1;
						if (deps.isFinal(mark)) {
							final.set(row.conditionId.toLowerCase(), mark);
						}
						marks.push(mark);
						marksRead += 1;
					}
				}
			} catch (error) {
				// FAIL_CLOSED: count and log the refused read, then reject it.
				totals.venueCalls += requests.count;
				emit(true);
				throw error;
			}
			totals.venueCalls += requests.count;
			emit(false);
			return marks;
		},
	};
}
