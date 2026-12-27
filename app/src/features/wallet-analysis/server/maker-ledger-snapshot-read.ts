// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/maker-ledger-snapshot-read`
 * Purpose: Saved-facts SQL aggregation for `poly.account.maker-ledger-snapshot.v1`
 *   (`story.5043` Task B). Runs inside `executeAccountRead`'s `REPEATABLE READ READ ONLY`
 *   app-role transaction with explicit `billing_account_id = accountId` (`ACCOUNT_IS_EXPLICIT`).
 *   `input.mode` (`live` when omitted, or `paper`) is applied to every fills and decisions read.
 * Scope: SQL reads only. No external HTTP calls, no service-role handles.
 * Invariants:
 *   - ACCOUNT_IS_EXPLICIT: every query filters explicitly by `billing_account_id = accountId` and the requested `mode`.
 *   - BOUNDED_SQL: deterministic sort + `LIMIT 2001` truncation detection on grouped legs and writer-guard queries.
 *   - SHARED_LEDGER_PREDICATES: reuses `restingOrder`, `nonExecutionProven`, and `pendingCutoffSql` from `@/shared/db`.
 *   - CARVE_OUT_1_OUTCOMES: joins `poly_market_outcomes` with `row_number()` + `identity_ambiguous`.
 * Links: story.5043, task.1791071099, task.1791071245
 * @public
 */

import {
	polyCopyTradeDecisions,
	polyCopyTradeFills,
	polyMakerQuantTelemetry,
} from "@cogni/db-schema/copy-trade";
import type {
	PolyAccountMakerLedgerSnapshotQuery,
	PolyAccountMakerLedgerSnapshotResponse,
} from "@cogni/poly-node-contracts";
import { and, eq, sql } from "drizzle-orm";
import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";
import {
	nonExecutionProven,
	pendingCutoffSql,
	restingOrder,
} from "@/shared/db/order-ledger-predicates";
import {
	MAKER_CONDITION_STATS_MAX_CONDITIONS,
	readMakerConditionStats,
} from "./maker-condition-stats-read";

export const MAKER_ALGORITHM_ID = "poly.market-maker.two-sided" as const;
export const MAKER_LEDGER_SNAPSHOT_MAX_ROWS = 2_000;
const STATEMENT_TIMEOUT_MS = 5_000;

function rowsOf<T>(result: unknown): T[] {
	return Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
	if (!value) return null;
	const date = value instanceof Date ? value : new Date(value);
	return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * PR #453 seam (`marketMakerPairLegsSelect`): once PR #453 lands on main,
 * BUY-side leg aggregation can compose its SQL helper alongside the separate
 * SELL contamination / non-maker writer-guard checks below.
 */
export const MAKER_LEDGER_PR453_COMPOSITION_STATUS = "not_deployed" as const;

type LegRow = {
	condition_id: string;
	token_id: string;
	side: string;
	fills_count: number | string;
	shares: string | number;
	notional_usd: string | number;
};

type OutcomeRow = {
	condition_key: string;
	token_id: string;
	outcome: string;
	identity_ambiguous: boolean;
};

export async function getMakerLedgerSnapshotForAccount(
	tx: AgentGrantTransaction,
	accountId: string,
	environment: string,
	input: Omit<PolyAccountMakerLedgerSnapshotQuery, "billing_account_id">,
): Promise<PolyAccountMakerLedgerSnapshotResponse> {
	await tx.execute(
		sql.raw(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`),
	);
	// task.1791071245: `live` unless the caller asks for `paper`; one handler, one SQL path.
	const mode = input.mode ?? "live";
	// A fixed literal from the closed enum, never a bound parameter: the live SQL text stays
	// byte-identical, and the partial indexes whose predicate is mode = 'live' stay usable.
	const modeLiteral = mode === "paper" ? sql`'paper'` : sql`'live'`;
	const sinceIso = input.since;
	const untilIso = input.until ?? null;

	const untilFillsPred = untilIso
		? sql` AND ${polyCopyTradeFills.observedAt} < ${untilIso}::timestamptz`
		: sql``;

	const legRowsRaw = rowsOf<LegRow>(
		await tx.execute(sql`
			SELECT
				regexp_replace(lower(${polyCopyTradeFills.marketId}), '^prediction-market:polymarket:', '') AS condition_id,
				${polyCopyTradeFills.attributes}->>'token_id' AS token_id,
				COALESCE(${polyCopyTradeFills.attributes}->>'side', 'BUY') AS side,
				count(*)::int AS fills_count,
				sum(${polyCopyTradeFills.shares})::text AS shares,
				sum(${polyCopyTradeFills.price} * ${polyCopyTradeFills.shares})::text AS notional_usd
			FROM poly_copy_trade_fills
			WHERE ${polyCopyTradeFills.billingAccountId} = ${accountId}
				AND ${polyCopyTradeFills.mode} = ${modeLiteral}
				AND ${polyCopyTradeFills.algorithmId} = ${MAKER_ALGORITHM_ID}
				AND ${polyCopyTradeFills.shares} > 0
				AND ${polyCopyTradeFills.price} IS NOT NULL
				AND NULLIF(${polyCopyTradeFills.attributes}->>'token_id', '') IS NOT NULL
				AND ${polyCopyTradeFills.observedAt} >= ${sinceIso}::timestamptz
				${untilFillsPred}
			GROUP BY 1, ${polyCopyTradeFills.attributes}->>'token_id', COALESCE(${polyCopyTradeFills.attributes}->>'side', 'BUY')
			ORDER BY 1 ASC, 2 ASC, 3 ASC
			LIMIT ${MAKER_LEDGER_SNAPSHOT_MAX_ROWS + 1}
		`),
	);

	const fillsTruncated = legRowsRaw.length > MAKER_LEDGER_SNAPSHOT_MAX_ROWS;
	const legs = legRowsRaw
		.slice(0, MAKER_LEDGER_SNAPSHOT_MAX_ROWS)
		.map((row) => {
			const shares = Number(row.shares);
			const notionalUsd = Number(row.notional_usd);
			const fillsCount = Number(row.fills_count);
			const vwap = shares > 0 ? notionalUsd / shares : 0;
			return {
				condition_id: row.condition_id,
				token_id: row.token_id,
				side: row.side,
				fills_count: Number.isFinite(fillsCount) ? fillsCount : 0,
				shares: Number.isFinite(shares) ? shares : 0,
				notional_usd: Number.isFinite(notionalUsd) ? notionalUsd : 0,
				vwap: Number.isFinite(vwap) ? vwap : 0,
			};
		})
		.filter((leg) => leg.shares > 0);

	const openRows = rowsOf<{ open_orders: number | string }>(
		await tx.execute(sql`
			SELECT COUNT(*)::int AS open_orders
			FROM poly_copy_trade_fills
			WHERE ${polyCopyTradeFills.billingAccountId} = ${accountId}
				AND ${polyCopyTradeFills.mode} = ${modeLiteral}
				AND ${polyCopyTradeFills.algorithmId} = ${MAKER_ALGORITHM_ID}
				AND ${restingOrder}
				AND (${polyCopyTradeFills.positionLifecycle} IS NULL OR ${polyCopyTradeFills.positionLifecycle} IN ('unresolved', 'open', 'closing'))
				AND ${pendingCutoffSql}
		`),
	);
	const makerOpenOrders = Number(openRows[0]?.open_orders ?? 0);

	const distinctConditions = [...new Set(legs.map((l) => l.condition_id))];
	const conditionStatsMap = await readMakerConditionStats({
		db: tx,
		billingAccountId: accountId,
		mode,
		conditionIds: distinctConditions.slice(
			0,
			MAKER_CONDITION_STATS_MAX_CONDITIONS,
		),
		algorithmIds: [MAKER_ALGORITHM_ID],
	});
	let outcomes: PolyAccountMakerLedgerSnapshotResponse["outcomes"] = [];
	if (distinctConditions.length > 0) {
		const conditionValues = sql.join(
			distinctConditions.map((cid) => sql`(${cid})`),
			sql`, `,
		);
		const outcomeRows = rowsOf<OutcomeRow>(
			await tx.execute(sql`
				WITH relevant_conditions(condition_key) AS (
					VALUES ${conditionValues}
				),
				outcome_ranked AS (
					SELECT
						lower(o.condition_id) AS condition_key,
						o.token_id,
						o.outcome,
						row_number() OVER (
							PARTITION BY lower(o.condition_id), o.token_id
							ORDER BY o.updated_at DESC, o.condition_id
						) AS identity_rank,
						min(o.condition_id) OVER (
							PARTITION BY lower(o.condition_id), o.token_id
						) <> max(o.condition_id) OVER (
							PARTITION BY lower(o.condition_id), o.token_id
						) AS identity_ambiguous
					FROM poly_market_outcomes o
					JOIN relevant_conditions c ON c.condition_key = lower(o.condition_id)
				)
				SELECT condition_key, token_id, outcome, identity_ambiguous
				FROM outcome_ranked
				WHERE identity_rank = 1
				ORDER BY condition_key ASC, token_id ASC
			`),
		);
		outcomes = outcomeRows.map((row) => ({
			condition_id: row.condition_key,
			token_id: row.token_id,
			outcome:
				row.outcome === "winner" || row.outcome === "loser"
					? row.outcome
					: "unknown",
			identity_ambiguous: Boolean(row.identity_ambiguous),
		}));
	}

	const nonMakerFillRows = rowsOf<{ condition_id: string }>(
		await tx.execute(sql`
			SELECT DISTINCT
				regexp_replace(lower(${polyCopyTradeFills.marketId}), '^prediction-market:polymarket:', '') AS condition_id
			FROM poly_copy_trade_fills
			WHERE ${polyCopyTradeFills.billingAccountId} = ${accountId}
				AND ${polyCopyTradeFills.mode} = ${modeLiteral}
				AND ${polyCopyTradeFills.algorithmId} IS DISTINCT FROM ${MAKER_ALGORITHM_ID}
				AND ${polyCopyTradeFills.observedAt} >= ${sinceIso}::timestamptz
				${untilFillsPred}
				AND NOT COALESCE(${nonExecutionProven}, false)
			ORDER BY 1 ASC
			LIMIT ${MAKER_LEDGER_SNAPSHOT_MAX_ROWS + 1}
		`),
	);
	const nonMakerFillsTruncated =
		nonMakerFillRows.length > MAKER_LEDGER_SNAPSHOT_MAX_ROWS;

	const untilDecisionsPred = untilIso
		? sql` AND ${polyCopyTradeDecisions.decidedAt} < ${untilIso}::timestamptz`
		: sql``;

	const nonMakerDecisionRows = rowsOf<{ condition_id: string }>(
		await tx.execute(sql`
			SELECT DISTINCT
				regexp_replace(lower(${polyCopyTradeDecisions.intent}->>'market_id'), '^prediction-market:polymarket:', '') AS condition_id
			FROM poly_copy_trade_decisions
			WHERE ${polyCopyTradeDecisions.billingAccountId} = ${accountId}
				AND ${polyCopyTradeDecisions.mode} = ${modeLiteral}
				AND ${polyCopyTradeDecisions.algorithmId} IS DISTINCT FROM ${MAKER_ALGORITHM_ID}
				AND ${polyCopyTradeDecisions.outcome} = 'placed'
				AND ${polyCopyTradeDecisions.decidedAt} >= ${sinceIso}::timestamptz
				${untilDecisionsPred}
				AND NULLIF(${polyCopyTradeDecisions.intent}->>'market_id', '') IS NOT NULL
			ORDER BY 1 ASC
			LIMIT ${MAKER_LEDGER_SNAPSHOT_MAX_ROWS + 1}
		`),
	);
	const nonMakerDecisionsTruncated =
		nonMakerDecisionRows.length > MAKER_LEDGER_SNAPSHOT_MAX_ROWS;

	const guardReason = fillsTruncated
		? "maker_legs_truncated"
		: nonMakerFillsTruncated
			? "writer_guard_fills_truncated"
			: nonMakerDecisionsTruncated
				? "writer_guard_decisions_truncated"
				: null;

	const telemetryRows = await tx
		.select()
		.from(polyMakerQuantTelemetry)
		.where(
			and(
				eq(polyMakerQuantTelemetry.billingAccountId, accountId),
				eq(polyMakerQuantTelemetry.environment, environment),
				eq(polyMakerQuantTelemetry.algorithmId, MAKER_ALGORITHM_ID),
			),
		)
		.limit(1);
	const tRow = telemetryRows[0];

	return {
		billing_account_id: accountId,
		environment,
		algorithm_id: MAKER_ALGORITHM_ID,
		mode,
		since: sinceIso,
		until: untilIso,
		fills_truncated: fillsTruncated,
		legs,
		outcomes,
		maker_open_orders: Number.isFinite(makerOpenOrders) ? makerOpenOrders : 0,
		writer_guard: {
			status: guardReason ? "unavailable" : "applied",
			reason: guardReason,
			non_maker_fill_conditions: nonMakerFillRows
				.slice(0, MAKER_LEDGER_SNAPSHOT_MAX_ROWS)
				.map((r) => r.condition_id)
				.filter((cid) => cid.length > 0),
			non_maker_decision_conditions: nonMakerDecisionRows
				.slice(0, MAKER_LEDGER_SNAPSHOT_MAX_ROWS)
				.map((r) => r.condition_id)
				.filter((cid) => cid.length > 0),
		},
		telemetry: tRow
			? {
					cancel_build_sha: tRow.cancelBuildSha ?? null,
					cancel_sample_count: tRow.cancelSampleCount ?? null,
					cancel_censored_count: tRow.cancelCensoredCount ?? null,
					cancel_p50_ms: tRow.cancelP50Ms ?? null,
					cancel_p95_ms: tRow.cancelP95Ms ?? null,
					cancel_observed_at: toIsoOrNull(tRow.cancelObservedAt),
					markout_breach_night_start_ms: tRow.markoutBreachNightStartMs ?? null,
					markout_breach_build_sha: tRow.markoutBreachBuildSha ?? null,
					markout_breach_reason: tRow.markoutBreachReason ?? null,
					markout_breach_observed_at: toIsoOrNull(tRow.markoutBreachObservedAt),
				}
			: null,
		pr453_composition: MAKER_LEDGER_PR453_COMPOSITION_STATUS,
		condition_stats: [...conditionStatsMap.values()],
	};
}
