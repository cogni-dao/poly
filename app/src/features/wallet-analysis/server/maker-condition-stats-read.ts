// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/maker-condition-stats-read`
 * Purpose: Bounded, set-based SQL aggregation of per-condition market-maker
 *   stats (`poly.market-maker.two-sided`) for both `poly.wallet.dashboard.v1`
 *   and `poly.account.maker-ledger-snapshot.v1`.
 * Scope: Pure SQL reads inside the caller's `REPEATABLE READ READ ONLY`
 *   transaction (or savepoint). No HTTP calls, no service-role handles.
 * Invariants:
 *   - ACCOUNT_AND_MODE_EXPLICIT: every query filters explicitly by
 *     `billing_account_id`, `mode`, and `algorithm_id = 'poly.market-maker.two-sided'`.
 *   - BOUNDED_SQL: input `conditionIds` are normalized, deduped, and capped at
 *     224; `readMakerSlateConditionIds` caps slate extraction at 24.
 *     `readMakerConditionStats` executes exactly 2 set-based queries (fills +
 *     resting open orders + `terminal_latest` CTE, windowed to 7 days; bounded
 *     index-backed recent-tape CTE over
 *     `poly_copy_trade_decisions_account_algorithm_tape_idx`). The dashboard
 *     stats input adds 2 more reads before it: the slate row
 *     (`readMakerSlateConditionIds`) and the resting-condition list
 *     (`readMakerRestingConditionIds`), so 4 per dashboard read. Zero N+1, zero
 *     `CROSS JOIN LATERAL` over arbitrary copy-trade conditions, and zero
 *     wholesale `intent` TOAST reads.
 *   - SHARED_LEDGER_PREDICATES: reuses `restingOrder`,
 *     `activeRestingPositionLifecycle`, and `pendingCutoffSql` from
 *     `@/shared/db/order-ledger-predicates`.
 *   - NO_FABRICATED_ZERO: query errors propagate so callers (via `optionalRead`)
 *     withhold stats instead of fabricating zeroes.
 *   - RESTING_FIRST_INPUT (bug.5209): `selectMakerStatsConditionIds` puts every
 *     resting-order condition (`readMakerRestingConditionIds`, account-wide,
 *     same resting predicates as ledger `maker_open_orders`) before slate and
 *     held ids, so the 224 cap never drops a condition with an open order.
 * Links: story.5040, task.1791071104, task.1791071106, bug.5209
 * @public
 */

import { createHash } from "node:crypto";
import {
	polyAlgorithmObservations,
	polyCopyTradeDecisions,
	polyCopyTradeFills,
} from "@cogni/db-schema/copy-trade";
import {
	REWARDS_MAKER_ALGORITHM_ID,
	type WalletExecutionMakerConditionStats,
	type WalletExecutionMakerQuoteLeg,
} from "@cogni/poly-node-contracts";
import { type SQL, sql } from "drizzle-orm";
import {
	activeRestingPositionLifecycle,
	pendingCutoffSql,
	restingOrder,
} from "@/shared/db/order-ledger-predicates";

export const MAKER_ALGORITHM_ID = "poly.market-maker.two-sided" as const;
export const DEFAULT_MAKER_ALGORITHM_IDS = [
	MAKER_ALGORITHM_ID,
	REWARDS_MAKER_ALGORITHM_ID,
] as const;
export const MAKER_CONDITION_STATS_MAX_CONDITIONS = 224 as const;
export const MAKER_SLATE_MAX_CONDITIONS = 24 as const;
export const MAKER_DECISIONS_TAPE_SCAN_LIMIT = 5000 as const;

function normalizeAlgorithmIds(algorithmIds?: readonly string[]): string[] {
	const raw = algorithmIds ?? DEFAULT_MAKER_ALGORITHM_IDS;
	const seen = new Set<string>();
	const out: string[] = [];
	for (const id of raw) {
		const trimmed = id.trim();
		if (trimmed.length === 0 || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

function textArraySql(values: readonly string[]): SQL {
	return sql`ARRAY[${sql.join(
		values.map((v) => sql`${v}`),
		sql`, `,
	)}]::text[]`;
}

type ExecuteDb = {
	execute(query: SQL): Promise<unknown>;
};

type FillsAndRestingRow = {
	condition_id: string;
	buy_fills_count: number | string;
	sell_fills_count: number | string;
	open_orders_count: number | string;
	resting_quotes: unknown;
	/** Stored `attributes.event_slug` / `title` of the condition's resting orders. */
	event_slug?: string | null;
	market_title?: string | null;
	/** False when the row exists only because of `terminal_latest`. */
	has_base?: boolean | null;
	terminal_reason?: string | null;
	terminal_observed_at?: Date | string | null;
};

type LatestDecisionRow = {
	condition_id: string;
	outcome: string | null;
	reason: string | null;
	decided_at: Date | string | null;
	plan_status: string | null;
	plan_detail: string | null;
	plan_quotes: unknown;
};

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

function nonEmptyTrimmed(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: null;
}

function nonnegativeInt(value: unknown): number {
	const parsed = typeof value === "number" ? value : Number(value ?? 0);
	return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
}

/** Normalize condition IDs to deduped lowercase values, capped at `limit`. */
export function normalizeMakerConditionIds(
	conditionIds: readonly string[],
	limit: number = MAKER_CONDITION_STATS_MAX_CONDITIONS,
): string[] {
	if (limit <= 0 || conditionIds.length === 0) return [];
	const seen = new Set<string>();
	for (const raw of conditionIds) {
		if (typeof raw !== "string") continue;
		const normalized = raw
			.trim()
			.toLowerCase()
			.replace(/^prediction-market:polymarket:/, "");
		if (normalized.length === 0) continue;
		seen.add(normalized);
		if (seen.size >= limit) break;
	}
	return [...seen];
}

function parseQuoteLegs(
	raw: unknown,
	defaultOpenOrdersCount: number,
): WalletExecutionMakerQuoteLeg[] {
	const parsed =
		typeof raw === "string"
			? (() => {
					try {
						return JSON.parse(raw) as unknown;
					} catch {
						return [];
					}
				})()
			: raw;
	if (!Array.isArray(parsed)) return [];
	const legs: WalletExecutionMakerQuoteLeg[] = [];
	for (const entry of parsed) {
		if (!entry || typeof entry !== "object") continue;
		const record = entry as Record<string, unknown>;
		const rawTokenId = record.tokenId ?? record.token_id;
		const tokenId = typeof rawTokenId === "string" ? rawTokenId.trim() : "";
		const rawLimitPrice = record.limitPrice ?? record.limit_price;
		if (
			rawLimitPrice === null ||
			rawLimitPrice === undefined ||
			(typeof rawLimitPrice === "string" && rawLimitPrice.trim() === "")
		) {
			continue;
		}
		const limitPrice = Number(rawLimitPrice);
		if (
			tokenId.length === 0 ||
			!Number.isFinite(limitPrice) ||
			limitPrice < 0 ||
			limitPrice > 1
		) {
			continue;
		}
		const outcome =
			typeof record.outcome === "string" && record.outcome.trim().length > 0
				? record.outcome.trim()
				: null;
		const side =
			typeof record.side === "string" && record.side.trim().length > 0
				? record.side.trim().toUpperCase()
				: "BUY";
		const rawShares = record.shares;
		const sharesNumber =
			rawShares === null || rawShares === undefined || rawShares === ""
				? null
				: Number(rawShares);
		const shares =
			sharesNumber !== null &&
			Number.isFinite(sharesNumber) &&
			sharesNumber >= 0
				? sharesNumber
				: null;
		const rawOpenOrdersCount =
			record.openOrdersCount ?? record.open_orders_count;
		const openOrdersCount =
			rawOpenOrdersCount !== undefined && rawOpenOrdersCount !== null
				? nonnegativeInt(rawOpenOrdersCount)
				: defaultOpenOrdersCount;
		legs.push({
			tokenId,
			outcome,
			side,
			limitPrice,
			shares,
			openOrdersCount,
		});
	}
	return legs;
}

/**
 * Read up to `24 * uniqueAlgorithmIds.length` (capped at 224) conditionIds from
 * the latest `poly_algorithm_observations.slate` rows for `(billingAccountId, environment, algorithmIds)`.
 */
export async function readMakerSlateConditionIds(
	db: ExecuteDb,
	billingAccountId: string,
	environment = "local",
	algorithmIds: readonly string[] = DEFAULT_MAKER_ALGORITHM_IDS,
): Promise<string[]> {
	const algos = normalizeAlgorithmIds(algorithmIds);
	if (algos.length === 0) return [];
	const rows = rowsOf<{ slate: unknown }>(
		await db.execute(sql`
			SELECT ${polyAlgorithmObservations.slate} AS slate
			FROM ${polyAlgorithmObservations}
			WHERE ${polyAlgorithmObservations.billingAccountId} = ${billingAccountId}
				AND ${polyAlgorithmObservations.environment} = ${environment}
				AND ${polyAlgorithmObservations.algorithmId} = ANY(${textArraySql(algos)})
			ORDER BY ${polyAlgorithmObservations.algorithmId} ASC
			LIMIT ${algos.length}
		`),
	);
	const conditionIds: string[] = [];
	for (const row of rows) {
		const rawSlate = row.slate;
		if (!rawSlate || typeof rawSlate !== "object" || !("items" in rawSlate)) {
			continue;
		}
		const items = (rawSlate as { items?: unknown }).items;
		if (!Array.isArray(items)) continue;
		const rowIds: string[] = [];
		for (const item of items) {
			if (
				item &&
				typeof item === "object" &&
				"conditionId" in item &&
				typeof (item as { conditionId?: unknown }).conditionId === "string"
			) {
				rowIds.push((item as { conditionId: string }).conditionId);
			}
		}
		conditionIds.push(
			...normalizeMakerConditionIds(rowIds, MAKER_SLATE_MAX_CONDITIONS),
		);
	}
	return normalizeMakerConditionIds(
		conditionIds,
		Math.min(
			MAKER_SLATE_MAX_CONDITIONS * algos.length,
			MAKER_CONDITION_STATS_MAX_CONDITIONS,
		),
	);
}

/**
 * bug.5209: every condition with a resting maker order for the account, mode,
 * and `algorithmIds`. Same three predicates as ledger `maker_open_orders`; no LIMIT,
 * because any dropped condition would hide its open orders from the card.
 */
export async function readMakerRestingConditionIds(
	db: ExecuteDb,
	billingAccountId: string,
	mode: "live" | "paper",
	algorithmIds: readonly string[] = DEFAULT_MAKER_ALGORITHM_IDS,
): Promise<string[]> {
	const algos = normalizeAlgorithmIds(algorithmIds);
	if (algos.length === 0) return [];
	const rows = rowsOf<{ condition_id: string | null }>(
		await db.execute(sql`
			SELECT DISTINCT lower(COALESCE(
				NULLIF(${polyCopyTradeFills.attributes}->>'condition_id', ''),
				regexp_replace(${polyCopyTradeFills.marketId}, '^prediction-market:polymarket:', '')
			)) AS condition_id
			FROM ${polyCopyTradeFills}
			WHERE ${polyCopyTradeFills.billingAccountId} = ${billingAccountId}
				AND ${polyCopyTradeFills.mode} = ${mode}
				AND ${polyCopyTradeFills.algorithmId} = ANY(${textArraySql(algos)})
				AND ${restingOrder}
				AND ${activeRestingPositionLifecycle}
				AND ${pendingCutoffSql}
		`),
	);
	const ids = rows
		.map((row) => row.condition_id)
		.filter((cid): cid is string => typeof cid === "string");
	return normalizeMakerConditionIds(ids, Math.max(1, ids.length));
}

/**
 * bug.5209 stats input: resting-order conditions first (never dropped by the
 * cap unless they alone exceed it), then slate, then held/closed group ids.
 */
export function selectMakerStatsConditionIds(input: {
	restingConditionIds: readonly string[];
	slateConditionIds: readonly string[];
	marketGroupConditionIds: readonly string[];
	limit?: number;
}): string[] {
	return normalizeMakerConditionIds(
		[
			...input.restingConditionIds,
			...input.slateConditionIds,
			...input.marketGroupConditionIds,
		],
		input.limit ?? MAKER_CONDITION_STATS_MAX_CONDITIONS,
	);
}

/** Build Query A (fills counts + resting open orders over `poly_copy_trade_fills`). */
export function buildMakerFillsAndRestingOrdersQuery(input: {
	billingAccountId: string;
	mode: "live" | "paper";
	conditionIds: readonly string[];
	algorithmIds?: readonly string[];
}): SQL {
	const algos = normalizeAlgorithmIds(input.algorithmIds);
	const algoArraySql = textArraySql(algos);
	const md5Cids = input.conditionIds.map((cid) =>
		createHash("md5").update(cid).digest("hex"),
	);
	const cidsArraySql = sql`ARRAY[${sql.join(
		input.conditionIds.map((cid) => sql`${cid}`),
		sql`, `,
	)}]::text[]`;
	const md5ArraySql = sql`ARRAY[${sql.join(
		md5Cids.map((digest) => sql`${digest}`),
		sql`, `,
	)}]::text[]`;
	const normalizedConditionExpr = sql`lower(COALESCE(
		NULLIF(${polyCopyTradeFills.attributes}->>'condition_id', ''),
		regexp_replace(${polyCopyTradeFills.marketId}, '^prediction-market:polymarket:', '')
	))`;

	return sql`
		WITH fill_counts AS (
			SELECT
				${normalizedConditionExpr} AS condition_id,
				COUNT(*) FILTER (
					WHERE UPPER(COALESCE(${polyCopyTradeFills.attributes}->>'side', 'BUY')) = 'BUY'
				)::int AS buy_fills_count,
				COUNT(*) FILTER (
					WHERE UPPER(COALESCE(${polyCopyTradeFills.attributes}->>'side', 'BUY')) = 'SELL'
				)::int AS sell_fills_count
			FROM ${polyCopyTradeFills}
			WHERE ${polyCopyTradeFills.billingAccountId} = ${input.billingAccountId}
				AND ${polyCopyTradeFills.mode} = ${input.mode}
				AND ${polyCopyTradeFills.algorithmId} = ANY(${algoArraySql})
				AND ${polyCopyTradeFills.pnlConditionDigest} = ANY(${md5ArraySql})
				AND ${normalizedConditionExpr} = ANY(${cidsArraySql})
				AND ${polyCopyTradeFills.shares} > 0
				AND ${polyCopyTradeFills.price} IS NOT NULL
				AND NULLIF(${polyCopyTradeFills.attributes}->>'token_id', '') IS NOT NULL
			GROUP BY 1
		),
		resting_raw AS (
			SELECT
				${normalizedConditionExpr} AS condition_id,
				NULLIF(${polyCopyTradeFills.attributes}->>'token_id', '') AS token_id,
				UPPER(COALESCE(NULLIF(${polyCopyTradeFills.attributes}->>'side', ''), 'BUY')) AS side,
				NULLIF(${polyCopyTradeFills.attributes}->>'outcome', '') AS outcome,
				NULLIF(${polyCopyTradeFills.attributes}->>'event_slug', '') AS event_slug,
				NULLIF(${polyCopyTradeFills.attributes}->>'title', '') AS market_title,
				CASE
					WHEN (${polyCopyTradeFills.attributes}->>'limit_price') ~ '^[0-9]+(\\.[0-9]+)?$'
						AND (${polyCopyTradeFills.attributes}->>'limit_price')::numeric >= 0
						AND (${polyCopyTradeFills.attributes}->>'limit_price')::numeric <= 1
					THEN (${polyCopyTradeFills.attributes}->>'limit_price')::numeric
					ELSE NULL
				END AS limit_price,
				CASE
					WHEN (${polyCopyTradeFills.attributes}->>'size_usdc') ~ '^[0-9]+(\\.[0-9]+)?$'
						AND (${polyCopyTradeFills.attributes}->>'limit_price') ~ '^[0-9]+(\\.[0-9]+)?$'
						AND (${polyCopyTradeFills.attributes}->>'limit_price')::numeric > 0
					THEN (${polyCopyTradeFills.attributes}->>'size_usdc')::numeric
						/ (${polyCopyTradeFills.attributes}->>'limit_price')::numeric
					ELSE NULL
				END AS desired_shares
			FROM ${polyCopyTradeFills}
			WHERE ${polyCopyTradeFills.billingAccountId} = ${input.billingAccountId}
				AND ${polyCopyTradeFills.mode} = ${input.mode}
				AND ${polyCopyTradeFills.algorithmId} = ANY(${algoArraySql})
				AND ${restingOrder}
				AND ${activeRestingPositionLifecycle}
				AND ${pendingCutoffSql}
		),
		resting_filtered AS (
			SELECT *
			FROM resting_raw
			WHERE condition_id = ANY(${cidsArraySql})
		),
		resting_counts AS (
			SELECT
				condition_id,
				COUNT(*)::int AS open_orders_count,
				MAX(event_slug) AS event_slug,
				MAX(market_title) AS market_title
			FROM resting_filtered
			GROUP BY condition_id
		),
		resting_quote_groups AS (
			SELECT
				condition_id,
				token_id,
				side,
				limit_price,
				MAX(outcome) AS outcome,
				SUM(desired_shares) AS shares,
				COUNT(*)::int AS open_orders_count
			FROM resting_filtered
			WHERE token_id IS NOT NULL
				AND limit_price IS NOT NULL
			GROUP BY condition_id, token_id, side, limit_price
		),
		terminal_latest AS (
			SELECT DISTINCT ON (condition_id)
				${normalizedConditionExpr} AS condition_id,
				CASE
					WHEN ${polyCopyTradeFills.status} = 'canceled'
						THEN NULLIF(${polyCopyTradeFills.attributes}->>'reason', '')
					WHEN ${polyCopyTradeFills.status} = 'filled' THEN 'filled'
					ELSE NULL
				END AS terminal_reason,
				${polyCopyTradeFills.observedAt} AS terminal_observed_at
			FROM ${polyCopyTradeFills}
			WHERE ${polyCopyTradeFills.billingAccountId} = ${input.billingAccountId}
				AND ${polyCopyTradeFills.mode} = ${input.mode}
				AND ${polyCopyTradeFills.algorithmId} = ANY(${algoArraySql})
				AND ${polyCopyTradeFills.status} IN ('canceled', 'filled', 'error')
				AND ${polyCopyTradeFills.observedAt} >= now() - interval '7 days'
				AND ${normalizedConditionExpr} = ANY(${cidsArraySql})
			ORDER BY condition_id, ${polyCopyTradeFills.updatedAt} DESC, ${polyCopyTradeFills.observedAt} DESC, ${polyCopyTradeFills.clientOrderId} DESC
		),
		resting_quotes_by_cond AS (
			SELECT
				condition_id,
				jsonb_agg(
					jsonb_build_object(
						'tokenId', token_id,
						'outcome', outcome,
						'side', side,
						'limitPrice', limit_price,
						'shares', shares,
						'openOrdersCount', open_orders_count
					)
					ORDER BY token_id ASC, side ASC, limit_price DESC
				) AS resting_quotes
			FROM resting_quote_groups
			GROUP BY condition_id
		)
		SELECT
			COALESCE(base.condition_id, tl.condition_id) AS condition_id,
			(base.condition_id IS NOT NULL) AS has_base,
			COALESCE(base.buy_fills_count, 0)::int AS buy_fills_count,
			COALESCE(base.sell_fills_count, 0)::int AS sell_fills_count,
			COALESCE(base.open_orders_count, 0)::int AS open_orders_count,
			COALESCE(base.resting_quotes, '[]'::jsonb) AS resting_quotes,
			base.event_slug,
			base.market_title,
			tl.terminal_reason,
			tl.terminal_observed_at
		FROM (
			SELECT
				COALESCE(fc.condition_id, rc.condition_id) AS condition_id,
				fc.buy_fills_count,
				fc.sell_fills_count,
				rc.open_orders_count,
				rc.event_slug,
				rc.market_title,
				rq.resting_quotes
			FROM fill_counts fc
			FULL OUTER JOIN resting_counts rc
				ON rc.condition_id = fc.condition_id
			LEFT JOIN resting_quotes_by_cond rq
				ON rq.condition_id = COALESCE(fc.condition_id, rc.condition_id)
		) base
		FULL OUTER JOIN terminal_latest tl
			ON tl.condition_id = base.condition_id
	`;
}

/**
 * Build Query B (bounded latest scalar decision per condition over
 * `poly_copy_trade_decisions_account_algorithm_tape_idx`, one `UNION ALL` branch
 * per algorithmId to preserve exact index ordering).
 */
export function buildMakerLatestDecisionsQuery(input: {
	billingAccountId: string;
	mode: "live" | "paper";
	conditionIds: readonly string[];
	algorithmIds?: readonly string[];
}): SQL {
	const algos = normalizeAlgorithmIds(input.algorithmIds);
	const cidsArraySql = textArraySql(input.conditionIds);

	// One bounded index-ordered scan per `(billing_account_id, algorithm_id)` via
	// `poly_copy_trade_decisions_account_algorithm_tape_idx` preserves `NULLS FIRST`
	// order (unlike `algorithm_id = ANY(...)`) and handles both `market-maker`
	// (`intent.plan.*`) and top-level `rewards-maker` (`intent.status`/`intent.orders`).
	const branchFor = (algorithmId: string) => sql`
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
			COALESCE(d.intent->'plan'->>'status', d.intent->>'status') AS plan_status,
			left(COALESCE(d.intent->'plan'->>'detail', d.intent->>'detail', d.reason), 240) AS plan_detail,
			COALESCE(d.intent->'plan'->'quotes', d.intent->'orders') AS plan_quotes
		FROM ${polyCopyTradeDecisions} d
		WHERE d.billing_account_id = ${input.billingAccountId}
			AND d.algorithm_id = ${algorithmId}
			AND d.algorithm_id IS NOT NULL
		ORDER BY d.decided_at DESC NULLS FIRST, d.id DESC NULLS FIRST
		LIMIT ${MAKER_DECISIONS_TAPE_SCAN_LIMIT}
	`;
	const cteBody =
		algos.length === 1
			? branchFor(algos[0] as string)
			: sql.join(
					algos.map((algorithmId) => sql`(${branchFor(algorithmId)})`),
					sql` UNION ALL `,
				);
	return sql`
		WITH recent_maker_decisions AS MATERIALIZED (
			${cteBody}
		)
		SELECT DISTINCT ON (condition_id)
			condition_id,
			outcome,
			reason,
			decided_at,
			plan_status,
			plan_detail,
			plan_quotes
		FROM recent_maker_decisions
		WHERE mode = ${input.mode}
			AND condition_id = ANY(${cidsArraySql})
		ORDER BY condition_id ASC, decided_at DESC NULLS FIRST, id DESC NULLS FIRST
	`;
}

/**
 * bug.5199: a placed decision's `quoted` is not a reason to wait. With 0 open
 * orders and a latest placed decision, show the newest terminal order reason
 * (only if it is not older than that decision), else null (the UI renders unknown). Skipped/error
 * decisions keep their own reason; open orders keep the decision reason.
 */
export function resolveWaitingReason(input: {
	decisionReason: string | null;
	decisionOutcome: "placed" | "skipped" | "error" | null;
	decidedAt: Date | string | null | undefined;
	openOrdersCount: number;
	terminalReason: string | null | undefined;
	terminalObservedAt: Date | string | null | undefined;
}): string | null {
	if (input.decisionOutcome !== "placed" || input.openOrdersCount > 0) {
		return input.decisionReason;
	}
	const terminal =
		typeof input.terminalReason === "string" &&
		input.terminalReason.trim().length > 0
			? input.terminalReason.trim()
			: null;
	const decidedMs = new Date(input.decidedAt ?? Number.NaN).getTime();
	const observedMs = new Date(input.terminalObservedAt ?? Number.NaN).getTime();
	if (
		terminal !== null &&
		Number.isFinite(decidedMs) &&
		Number.isFinite(observedMs) &&
		observedMs >= decidedMs
	) {
		return terminal;
	}
	return null;
}

/**
 * Read bounded per-condition market-maker fills, resting open orders, and
 * latest decision/plan stats for up to 224 conditions using <= 2 SQL queries.
 */
export async function readMakerConditionStats(input: {
	db: ExecuteDb;
	billingAccountId: string;
	mode: "live" | "paper";
	conditionIds: readonly string[];
	algorithmIds?: readonly string[];
}): Promise<Map<string, WalletExecutionMakerConditionStats>> {
	const algos = normalizeAlgorithmIds(input.algorithmIds);
	if (algos.length === 0) return new Map();
	const boundedCids = normalizeMakerConditionIds(
		input.conditionIds,
		MAKER_CONDITION_STATS_MAX_CONDITIONS,
	);
	if (boundedCids.length === 0) return new Map();

	const fillsResult = await input.db.execute(
		buildMakerFillsAndRestingOrdersQuery({
			billingAccountId: input.billingAccountId,
			mode: input.mode,
			conditionIds: boundedCids,
			algorithmIds: algos,
		}),
	);
	const decisionsResult = await input.db.execute(
		buildMakerLatestDecisionsQuery({
			billingAccountId: input.billingAccountId,
			mode: input.mode,
			conditionIds: boundedCids,
			algorithmIds: algos,
		}),
	);

	const fillsByCond = new Map<string, FillsAndRestingRow>();
	for (const row of rowsOf<FillsAndRestingRow>(fillsResult)) {
		const cid = normalizeMakerConditionIds([row.condition_id], 1)[0];
		if (cid) fillsByCond.set(cid, row);
	}

	const decisionsByCond = new Map<string, LatestDecisionRow>();
	for (const row of rowsOf<LatestDecisionRow>(decisionsResult)) {
		const cid = normalizeMakerConditionIds([row.condition_id], 1)[0];
		if (cid) decisionsByCond.set(cid, row);
	}

	const out = new Map<string, WalletExecutionMakerConditionStats>();
	for (const cid of boundedCids) {
		const fillsRow = fillsByCond.get(cid);
		const decisionRow = decisionsByCond.get(cid);
		if ((!fillsRow || fillsRow.has_base === false) && !decisionRow) continue;

		const buyFillsCount = nonnegativeInt(fillsRow?.buy_fills_count);
		const sellFillsCount = nonnegativeInt(fillsRow?.sell_fills_count);
		const openOrdersCount = nonnegativeInt(fillsRow?.open_orders_count);
		const restingQuotes = parseQuoteLegs(fillsRow?.resting_quotes, 0);
		const plannedQuotes = parseQuoteLegs(decisionRow?.plan_quotes, 0);

		const latestDecisionOutcome =
			decisionRow?.outcome === "placed" ||
			decisionRow?.outcome === "skipped" ||
			decisionRow?.outcome === "error"
				? decisionRow.outcome
				: null;
		const latestPlanStatus =
			decisionRow?.plan_status === "ready" ||
			decisionRow?.plan_status === "no_action" ||
			decisionRow?.plan_status === "blocked"
				? decisionRow.plan_status
				: null;
		const decisionReason =
			typeof decisionRow?.reason === "string" &&
			decisionRow.reason.trim().length > 0
				? decisionRow.reason.trim()
				: null;
		const waitingReason = resolveWaitingReason({
			decisionReason,
			decisionOutcome: latestDecisionOutcome,
			decidedAt: decisionRow?.decided_at,
			openOrdersCount,
			terminalReason: fillsRow?.terminal_reason,
			terminalObservedAt: fillsRow?.terminal_observed_at,
		});
		const waitingDetail =
			waitingReason === decisionReason &&
			typeof decisionRow?.plan_detail === "string" &&
			decisionRow.plan_detail.trim().length > 0
				? decisionRow.plan_detail.trim()
				: null;

		const eventSlug = nonEmptyTrimmed(fillsRow?.event_slug);
		const marketTitle = nonEmptyTrimmed(fillsRow?.market_title);
		out.set(cid, {
			conditionId: cid,
			...(eventSlug ? { eventSlug } : {}),
			...(marketTitle ? { marketTitle } : {}),
			fillsCount: buyFillsCount + sellFillsCount,
			buyFillsCount,
			sellFillsCount,
			openOrdersCount,
			restingQuotes,
			plannedQuotes,
			latestDecisionAt: toIsoOrNull(decisionRow?.decided_at),
			latestDecisionOutcome,
			latestPlanStatus,
			waitingReason,
			waitingDetail,
		});
	}

	return out;
}
