// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/paper-arm-metrics-read`
 * Purpose: The bounded read behind `poly.paper-experiment.arm-metrics.v1` (task.1791071148,
 *   design atom `paper-metric-publication` § Read contract): the paper net P&L statement with
 *   its per-condition, version and placed-condition extras, then one decision statement for
 *   planner digests and skip counts.
 * Scope: Two SELECTs on the capability-plane transaction (app role) plus a pure composer.
 *   No authorization, no HTTP, no container, no venue call.
 * Invariants:
 *   - ACCOUNT_IS_EXPLICIT: both statements filter on the account the executor authorized.
 *     RLS is the backstop on fills and decisions: a delegate sees only accounts it holds an
 *     `account:read` grant on. `poly_market_outcomes` has no RLS, so the account filter is the
 *     only clamp there (capability-plane-contract Carve-out 1).
 *   - PAPER_ONLY: the net statement runs with `mode = 'paper'`; the decision statement filters
 *     `mode = 'paper'`.
 *   - FILTER_BEFORE_JSONB: the decision statement filters on columns (account, mode, algorithm,
 *     outcome, decided_at) through `poly_copy_trade_decisions_account_algorithm_tape_idx`
 *     before it reads `intent->>'planner_digest'`.
 *   - BOUNDED: net statement 5 s (the shared one), decision statement 2.5 s; at most 8 digests,
 *     64 skip reasons, 500 conditions and 1000 placed conditions are returned.
 * Side-effects: DB reads only.
 * Links: https://poly.cognidao.org/knowledge/paper-metric-publication,
 *   https://poly.cognidao.org/knowledge/independent-paper-pnl-design
 * @public
 */

import { polyCopyTradeDecisions } from "@cogni/poly-db-schema/copy-trade";
import {
	POLY_PAPER_ARM_MAX_CONDITIONS,
	POLY_PAPER_ARM_MAX_PLACED_CONDITIONS,
	POLY_PAPER_ARM_MAX_SKIP_REASONS,
	POLY_PAPER_ARM_MAX_VERSIONS,
	type PolyPaperArmMetricsQuery,
	type PolyPaperArmMetricsResponse,
} from "@cogni/poly-node-contracts";
import { type SQL, sql } from "drizzle-orm";

import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";

import {
	algorithmNetPnlLookbackStart,
	algorithmNetPnlSelect,
	composeAlgorithmNetPnl,
	type RawAlgorithmNetPnlRow,
} from "./algorithm-net-pnl-read";

const NET_STATEMENT_TIMEOUT_MS = 5_000;
const DECISION_STATEMENT_TIMEOUT_MS = 2_500;

export type RawPaperArmExtras = {
	arm_by_condition: unknown;
	arm_config_hashes: string[] | null;
	arm_config_hash_count: number | string;
	arm_null_config_rows: number | string;
	arm_placed_config_hashes: string[] | null;
	arm_placed_config_hash_count: number | string;
	arm_placed_condition_count: number | string;
	arm_placed_condition_ids: string[] | null;
};

export type RawPaperArmDecisionRow = {
	placed_decisions: number | string;
	placed_without_digest: number | string;
	planner_digests: string[] | null;
	planner_digest_count: number | string;
	skipped_decisions: number | string;
	skip_rows: unknown;
	skip_reason_count: number | string;
};

const rowsOf = <T>(result: unknown): T[] =>
	Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);

const int = (value: string | number | null | undefined): number =>
	value === null || value === undefined ? 0 : Math.trunc(Number(value));

/** Round to a micro-USDC so float sums of SQL numerics read stable. */
const usd = (value: number): number => Math.round(value * 1e6) / 1e6;

const jsonArray = (value: unknown): unknown[] => {
	const parsed = typeof value === "string" ? JSON.parse(value) : value;
	return Array.isArray(parsed) ? parsed : [];
};

/**
 * The decision statement. Placed rows in `[lookback_start, window_end)` plus the newest
 * placed row before `lookback_start` carry the planner digests; skipped rows in the window
 * are counted by reason. Every filter is a column of the tape index; the jsonb read runs on
 * the filtered rows only.
 */
export function paperArmDecisionSelect(args: {
	accountId: string;
	algorithmId: string;
	windowStart: string;
	windowEnd: string;
	lookbackStart: string;
}): SQL {
	const d = polyCopyTradeDecisions;
	const start = sql`${args.windowStart}::timestamptz`;
	const end = sql`${args.windowEnd}::timestamptz`;
	const lookback = sql`${args.lookbackStart}::timestamptz`;
	const scoped = sql`${d.billingAccountId} = ${args.accountId}
		AND ${d.mode} = 'paper'
		AND ${d.algorithmId} = ${args.algorithmId}`;
	return sql`
		WITH placed AS (
			SELECT ${d.intent}->>'planner_digest' AS digest
			FROM ${d}
			WHERE ${scoped} AND ${d.outcome} = 'placed'
				AND ${d.decidedAt} >= ${lookback} AND ${d.decidedAt} < ${end}
			UNION ALL
			SELECT digest FROM (
				SELECT ${d.intent}->>'planner_digest' AS digest
				FROM ${d}
				WHERE ${scoped} AND ${d.outcome} = 'placed' AND ${d.decidedAt} < ${lookback}
				ORDER BY ${d.decidedAt} DESC
				LIMIT 1
			) earlier
		),
		skips AS (
			SELECT COALESCE(${d.reason}, '') AS reason, count(*) AS n
			FROM ${d}
			WHERE ${scoped} AND ${d.outcome} = 'skipped'
				AND ${d.decidedAt} >= ${start} AND ${d.decidedAt} < ${end}
			GROUP BY 1
		)
		SELECT
			(SELECT count(*) FROM placed) AS placed_decisions,
			(SELECT count(*) FROM placed WHERE digest IS NULL OR digest = '') AS placed_without_digest,
			(SELECT (array_agg(DISTINCT digest ORDER BY digest)
				FILTER (WHERE digest IS NOT NULL AND digest <> ''))[1:${sql.raw(String(POLY_PAPER_ARM_MAX_VERSIONS))}]
				FROM placed) AS planner_digests,
			(SELECT count(DISTINCT digest) FILTER (WHERE digest IS NOT NULL AND digest <> '') FROM placed) AS planner_digest_count,
			(SELECT COALESCE(sum(n), 0) FROM skips) AS skipped_decisions,
			(SELECT count(*) FROM skips) AS skip_reason_count,
			(SELECT COALESCE(json_agg(json_build_object('reason', s.reason, 'count', s.n)
				ORDER BY s.n DESC, s.reason), '[]'::json)
				FROM (SELECT reason, n FROM skips ORDER BY n DESC, reason
					LIMIT ${sql.raw(String(POLY_PAPER_ARM_MAX_SKIP_REASONS))}) s) AS skip_rows
	`;
}

/** Pure: reshape both rows into the contract response. */
export function composePaperArmMetrics(args: {
	accountId: string;
	query: Omit<PolyPaperArmMetricsQuery, "billing_account_id">;
	lookbackStart: string;
	net: RawAlgorithmNetPnlRow & RawPaperArmExtras;
	decisions: RawPaperArmDecisionRow;
}): PolyPaperArmMetricsResponse {
	const { net: row, decisions } = args;
	const settledMarkets = int(row.settled_markets);
	const byCondition = jsonArray(row.arm_by_condition).map((entry) => {
		const e = entry as { condition_id: string; net: string; fills: unknown };
		return {
			condition_id: e.condition_id,
			net_pnl_usdc: usd(Number(e.net)),
			fills: int(e.fills as string),
		};
	});
	const placedConditionCount = int(row.arm_placed_condition_count);
	const skipReasonCount = int(decisions.skip_reason_count);
	return {
		net: composeAlgorithmNetPnl({
			accountId: args.accountId,
			query: { ...args.query, mode: "paper" },
			lookbackStart: args.lookbackStart,
			row,
		}),
		version: {
			config_hashes: row.arm_config_hashes ?? [],
			config_hash_count: int(row.arm_config_hash_count),
			null_config_hash_rows: int(row.arm_null_config_rows),
			placed_config_hashes: row.arm_placed_config_hashes ?? [],
			placed_config_hash_count: int(row.arm_placed_config_hash_count),
			planner_digests: decisions.planner_digests ?? [],
			planner_digest_count: int(decisions.planner_digest_count),
			placed_decisions: int(decisions.placed_decisions),
			placed_without_digest: int(decisions.placed_without_digest),
		},
		placed_conditions: {
			count: placedConditionCount,
			condition_ids: row.arm_placed_condition_ids ?? [],
			truncated: placedConditionCount > POLY_PAPER_ARM_MAX_PLACED_CONDITIONS,
		},
		by_condition: byCondition,
		by_condition_truncated: settledMarkets > POLY_PAPER_ARM_MAX_CONDITIONS,
		skip_rows: jsonArray(decisions.skip_rows).map((entry) => {
			const e = entry as { reason: string; count: unknown };
			return { reason: e.reason, count: int(e.count as string) };
		}),
		skip_rows_truncated: skipReasonCount > POLY_PAPER_ARM_MAX_SKIP_REASONS,
		skipped_decisions: int(decisions.skipped_decisions),
	};
}

/** The capability read: two bounded statements on the authorized transaction. */
export async function getPaperArmMetricsForAccount(
	tx: AgentGrantTransaction,
	accountId: string,
	query: Omit<PolyPaperArmMetricsQuery, "billing_account_id">,
): Promise<PolyPaperArmMetricsResponse> {
	const lookbackStart = algorithmNetPnlLookbackStart(query.window_start);
	const windowStart = new Date(query.window_start).toISOString();
	const windowEnd = new Date(query.window_end).toISOString();
	await tx.execute(
		sql.raw(`SET LOCAL statement_timeout = ${NET_STATEMENT_TIMEOUT_MS}`),
	);
	const [net] = rowsOf<RawAlgorithmNetPnlRow & RawPaperArmExtras>(
		await tx.execute(
			algorithmNetPnlSelect({
				accountId,
				algorithmId: query.algorithm_id,
				mode: "paper",
				windowStart,
				windowEnd,
				lookbackStart,
				armMetrics: true,
			}),
		),
	);
	if (!net) throw new Error("paper_arm_metrics_no_net_row");
	await tx.execute(
		sql.raw(`SET LOCAL statement_timeout = ${DECISION_STATEMENT_TIMEOUT_MS}`),
	);
	const [decisions] = rowsOf<RawPaperArmDecisionRow>(
		await tx.execute(
			paperArmDecisionSelect({
				accountId,
				algorithmId: query.algorithm_id,
				windowStart,
				windowEnd,
				lookbackStart,
			}),
		),
	);
	if (!decisions) throw new Error("paper_arm_metrics_no_decision_row");
	return composePaperArmMetrics({
		accountId,
		query,
		lookbackStart,
		net,
		decisions,
	});
}
