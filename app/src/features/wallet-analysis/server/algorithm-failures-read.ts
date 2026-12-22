// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/algorithm-failures-read`
 * Purpose: Saved-facts read behind `poly.account.algorithm-failures.v1` (task.1791071228):
 *   one algorithm's decision rows in a window, grouped by mode, outcome and reason, each
 *   classed by the family's reason map, failures ranked first.
 * Scope: One SQL aggregate over `poly_copy_trade_decisions` for the authorized account and
 *   one algorithm, then pure classification and ranking. No venue call, no write.
 * Invariants:
 *   - ACCOUNT_IS_EXPLICIT: the statement filters by the authorized `accountId`, never the wire value.
 *   - BOUNDED_READ: window at most 7 days; a newest-first scan of at most
 *     `POLY_ALGORITHM_FAILURES_SCAN_CAP` rows on `poly_copy_trade_decisions_account_algorithm_tape_idx`
 *     inside a 5 s statement timeout. A capped scan is reported, never extrapolated.
 *   - SCALAR_KEYS_ONLY: only the market id keys of `intent` are read, never the whole jsonb.
 *   - CLASS_FROM_CODE: classes come from `classifyAlgorithmDecision`, the family's own map.
 * Side-effects: IO (one database read inside the caller's transaction)
 * Links: work/items/task.1791071228, https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   data-research skill
 * @internal
 */

import { polyCopyTradeDecisions } from "@cogni/db-schema/copy-trade";
import {
	POLY_ALGORITHM_DECISION_CLASSES,
	POLY_ALGORITHM_FAILURES_MAX_WINDOW_DAYS,
	POLY_ALGORITHM_FAILURES_SCAN_CAP,
	type PolyAccountAlgorithmFailuresQuery,
	type PolyAccountAlgorithmFailuresResponse,
	type PolyAlgorithmDecisionClass,
	type PolyAlgorithmFailureReasonRow,
} from "@cogni/poly-node-contracts";
import { type SQL, sql } from "drizzle-orm";
import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";
import { classifyAlgorithmDecision } from "@/features/algorithms";

const STATEMENT_TIMEOUT_MS = 5_000;
const SAMPLE_MARKETS = 3;

/** One grouped row as Postgres returns it. */
export interface AlgorithmFailureGroupDbRow {
	mode: string;
	outcome: string;
	reason: string | null;
	decisions: number | string;
	markets: number | string;
	seconds_in_state: number | string | null;
	open_markets: number | string;
	first_at: Date | string;
	last_at: Date | string;
	sample_condition_ids: string[] | null;
	scanned_rows: number | string;
	scanned_since: Date | string | null;
}

function rowsOf<T>(result: unknown): T[] {
	return Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);
}

function iso(value: Date | string): string {
	return new Date(value).toISOString();
}

/** Resolve the window: `until` defaults to now, capped at `since` plus the maximum window. */
export function resolveAlgorithmFailuresWindow(
	input: Pick<PolyAccountAlgorithmFailuresQuery, "since" | "until">,
	nowMs: number,
): { sinceMs: number; untilMs: number } {
	const sinceMs = Date.parse(input.since);
	const maxUntil =
		sinceMs + POLY_ALGORITHM_FAILURES_MAX_WINDOW_DAYS * 86_400_000;
	const untilMs =
		input.until !== undefined
			? Date.parse(input.until)
			: Math.min(Math.max(nowMs, sinceMs + 1), maxUntil);
	return { sinceMs, untilMs };
}

/**
 * The one statement behind the read; exported so a component test can EXPLAIN it.
 * `scanned` follows the account/algorithm tape index order exactly (`NULLS FIRST`),
 * so the newest-first LIMIT is an index range scan. Only closed intervals count as
 * time in state: both ends are rows of the same market and quote session. A market's
 * last row in the scan is an open tail, counted in `open_markets`, never as time.
 */
export function algorithmFailuresSelect(args: {
	accountId: string;
	algorithmId: string;
	since: Date;
	until: Date;
	scanCap: number;
}): SQL {
	return sql`
		WITH scanned AS MATERIALIZED (
			SELECT
				d.id,
				d.mode,
				d.outcome,
				d.reason,
				d.decided_at,
				lower(regexp_replace(
					COALESCE(
						NULLIF(d.intent->>'market_id', ''),
						NULLIF(d.intent->>'condition_id', ''),
						''
					),
					'^prediction-market:polymarket:',
					''
				)) AS condition_id,
				COALESCE(d.intent->>'session_id', '') AS session_id
			FROM ${polyCopyTradeDecisions} d
			WHERE d.billing_account_id = ${args.accountId}
				AND d.algorithm_id = ${args.algorithmId}
				AND d.algorithm_id IS NOT NULL
				AND d.decided_at >= ${args.since.toISOString()}::timestamptz
				AND d.decided_at < ${args.until.toISOString()}::timestamptz
			ORDER BY d.decided_at DESC NULLS FIRST, d.id DESC NULLS FIRST
			LIMIT ${args.scanCap}
		),
		timed AS (
			SELECT
				s.*,
				lead(s.decided_at) OVER (
					PARTITION BY s.mode, s.condition_id, s.session_id
					ORDER BY s.decided_at, s.id
				) AS ends_at
			FROM scanned s
		),
		scan AS (
			SELECT count(*) AS scanned_rows, min(decided_at) AS scanned_since FROM scanned
		)
		SELECT
			t.mode,
			t.outcome,
			t.reason,
			count(*) AS decisions,
			count(DISTINCT NULLIF(t.condition_id, '')) AS markets,
			COALESCE(sum(EXTRACT(EPOCH FROM (t.ends_at - t.decided_at)))
				FILTER (WHERE t.ends_at IS NOT NULL), 0) AS seconds_in_state,
			count(DISTINCT NULLIF(t.condition_id, '')) FILTER (WHERE t.ends_at IS NULL)
				AS open_markets,
			min(t.decided_at) AS first_at,
			max(t.decided_at) AS last_at,
			(array_agg(DISTINCT t.condition_id) FILTER (WHERE t.condition_id <> ''))[1:${SAMPLE_MARKETS}]
				AS sample_condition_ids,
			max(scan.scanned_rows) AS scanned_rows,
			max(scan.scanned_since) AS scanned_since
		FROM timed t CROSS JOIN scan
		GROUP BY t.mode, t.outcome, t.reason
	`;
}

const CLASS_RANK: Readonly<Record<PolyAlgorithmDecisionClass, number>> =
	Object.fromEntries(
		POLY_ALGORITHM_DECISION_CLASSES.map((c, i) => [c, i]),
	) as Record<PolyAlgorithmDecisionClass, number>;

/** Pure: class every grouped row; rank failures first, then closed time in state, open markets, markets. */
export function rankAlgorithmFailureRows(
	algorithmId: string,
	groups: readonly AlgorithmFailureGroupDbRow[],
): PolyAlgorithmFailureReasonRow[] {
	const rows = groups.map(
		(g): PolyAlgorithmFailureReasonRow => ({
			class: classifyAlgorithmDecision({
				algorithmId,
				outcome: g.outcome,
				reason: g.reason,
			}),
			mode: g.mode,
			outcome: g.outcome,
			reason: g.reason,
			decisions: Number(g.decisions),
			markets: Number(g.markets),
			open_markets: Number(g.open_markets),
			seconds_in_state: Math.max(
				0,
				Math.round(Number(g.seconds_in_state ?? 0)),
			),
			first_at: iso(g.first_at),
			last_at: iso(g.last_at),
			sample_condition_ids: (g.sample_condition_ids ?? []).slice(
				0,
				SAMPLE_MARKETS,
			),
		}),
	);
	return rows.sort(
		(a, b) =>
			CLASS_RANK[a.class] - CLASS_RANK[b.class] ||
			b.seconds_in_state - a.seconds_in_state ||
			b.open_markets - a.open_markets ||
			b.markets - a.markets ||
			b.decisions - a.decisions ||
			(a.reason ?? "").localeCompare(b.reason ?? "") ||
			a.mode.localeCompare(b.mode) ||
			a.outcome.localeCompare(b.outcome),
	);
}

/** Pure: per-class totals in rank order, only for classes present. */
export function totalAlgorithmFailureClasses(
	rows: readonly PolyAlgorithmFailureReasonRow[],
): PolyAccountAlgorithmFailuresResponse["totals"] {
	return POLY_ALGORITHM_DECISION_CLASSES.flatMap((cls) => {
		const members = rows.filter((r) => r.class === cls);
		if (members.length === 0) return [];
		return [
			{
				class: cls,
				decisions: members.reduce((n, r) => n + r.decisions, 0),
				seconds_in_state: members.reduce((n, r) => n + r.seconds_in_state, 0),
				open_markets: members.reduce((n, r) => n + r.open_markets, 0),
			},
		];
	});
}

export async function getAlgorithmFailuresForAccount(
	tx: AgentGrantTransaction,
	accountId: string,
	input: PolyAccountAlgorithmFailuresQuery,
	nowMs: number = Date.now(),
): Promise<PolyAccountAlgorithmFailuresResponse> {
	const { sinceMs, untilMs } = resolveAlgorithmFailuresWindow(input, nowMs);
	const since = new Date(sinceMs);
	const until = new Date(untilMs);

	await tx.execute(
		sql`SET LOCAL statement_timeout = ${sql.raw(`'${STATEMENT_TIMEOUT_MS}ms'`)}`,
	);
	const groups = rowsOf<AlgorithmFailureGroupDbRow>(
		await tx.execute(
			algorithmFailuresSelect({
				accountId,
				algorithmId: input.algorithm_id,
				since,
				until,
				scanCap: POLY_ALGORITHM_FAILURES_SCAN_CAP,
			}),
		),
	);

	const ranked = rankAlgorithmFailureRows(input.algorithm_id, groups);
	const scannedRows = Number(groups[0]?.scanned_rows ?? 0);
	const scannedSince = groups[0]?.scanned_since ?? null;
	return {
		billing_account_id: accountId,
		algorithm_id: input.algorithm_id,
		since: since.toISOString(),
		until: until.toISOString(),
		complete: scannedRows < POLY_ALGORITHM_FAILURES_SCAN_CAP,
		scanned_rows: scannedRows,
		scan_cap: POLY_ALGORITHM_FAILURES_SCAN_CAP,
		scanned_since: scannedSince === null ? null : iso(scannedSince),
		totals: totalAlgorithmFailureClasses(ranked),
		reasons: ranked.slice(0, input.limit),
		omitted_reasons: Math.max(0, ranked.length - input.limit),
	};
}
