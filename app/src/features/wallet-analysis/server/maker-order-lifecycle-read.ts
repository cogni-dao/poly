// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/maker-order-lifecycle-read`
 * Purpose: Saved-facts read behind `poly.account.maker-order-lifecycle.v1` (task.1791071199).
 * Scope: Reads `poly_copy_trade_fills` for the authorized account, live mode, one algorithm:
 *   one row per placed order. No venue call, no join, no write (SAVED_FACTS_ONLY).
 * Invariants:
 *   - ACCOUNT_IS_EXPLICIT: every statement filters by the authorized `accountId`, never the wire value.
 *   - BOUNDED_READ: window at most 7 days, `limit` at most 200, keyset cursor on
 *     `(observed_at, order_id)` through `poly_copy_trade_fills_billing_observed_idx`.
 *   - SCALAR_KEYS_ONLY: only the needed `attributes` keys are selected, never the whole jsonb.
 *   - ORDER_ROWS_ONLY: rows with no order id are a capped count, never listed.
 * Side-effects: IO (database reads inside the caller's transaction)
 * Links: work/items/task.1791071199, hub paper-metric-set (c), data-research skill
 * @internal
 */

import {
	POLY_MAKER_ORDER_LIFECYCLE_MAX_WINDOW_DAYS,
	type PolyAccountMakerOrderLifecycleQuery,
	type PolyAccountMakerOrderLifecycleResponse,
	type PolyMakerOrderLifecycleRow,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";
import { normalizeOwnTradeConditionId } from "@/features/trading";

export const MAKER_ORDER_LIFECYCLE_UNPLACED_COUNT_CAP = 1_000;
export const MAKER_ORDER_LIFECYCLE_DECISION_FALLBACK_LIMIT = 500;

const ENTRY_CONFIG_HASH_RE = /^sha256:[a-f0-9]{64}$/;
const MARKET_MAKER_PLANNER_DIGEST_RE = /^[a-f0-9]{40}$/;
const REWARDS_MAKER_PLANNER_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const UNION_PLANNER_DIGEST_RE = /^(?:[a-f0-9]{40}|sha256:[a-f0-9]{64})$/;
const SESSION_CORRELATION_RE = /^(.+):\d+$/;

export function isValidEntryConfigHash(value: unknown): value is string {
	return typeof value === "string" && ENTRY_CONFIG_HASH_RE.test(value);
}

export function isValidPlannerDigest(
	value: unknown,
	algorithmId?: string | null,
): value is string {
	if (typeof value !== "string") return false;
	if (algorithmId === "poly.market-maker.two-sided") {
		return MARKET_MAKER_PLANNER_DIGEST_RE.test(value);
	}
	if (
		algorithmId === "poly.rewards-maker" ||
		algorithmId === "poly.metar-lock" ||
		algorithmId === "poly.weather-parity" ||
		algorithmId === "poly.macro-parity"
	) {
		return REWARDS_MAKER_PLANNER_DIGEST_RE.test(value);
	}
	return UNION_PLANNER_DIGEST_RE.test(value);
}

export function isoTimestampOrNull(
	value: string | null | undefined,
): string | null {
	if (typeof value !== "string" || value.trim().length === 0) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** An undecodable `cursor` is a caller problem: the route and tool render it as 400 `invalid_query`. */
export class InvalidMakerOrderLifecycleCursorError extends Error {
	constructor() {
		super("invalid_cursor");
		this.name = "InvalidMakerOrderLifecycleCursorError";
	}
}

const STATEMENT_TIMEOUT_MS = 5_000;

export interface OrderDbRow {
	order_id: string;
	client_order_id: string;
	market_id: string;
	attr_condition_id: string | null;
	token_id: string | null;
	side: string | null;
	placement: string | null;
	quote_level: string | null;
	size_usdc: string | null;
	limit_price: string | null;
	ledger_shares: string | null;
	status: string;
	observed_at: Date | string;
	updated_at: Date | string;
	algorithm_id: string | null;
	algorithm_version_id: string | null;
	config_hash: string | null;
	correlation_id?: string | null;
	assignment_id?: string | null;
	entry_config_hash?: string | null;
	attr_planner_digest?: string | null;
	cancel_ack_at?: string | null;
}

export interface DecisionPlannerDigestRow {
	correlation_id: string | null;
	mode: string | null;
	algorithm_id: string | null;
	planner_digest: string | null;
}

export interface SessionDecisionPlannerDigestRow {
	decided_at: Date | string | null;
	mode: string | null;
	algorithm_id: string | null;
	algorithm_version_id: string | null;
	assignment_id: string | null;
	correlation_id: string | null;
	session_id: string | null;
	market_id: string | null;
	planner_digest: string | null;
}

function rowsOf<T>(result: unknown): T[] {
	return Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);
}

export function encodeMakerOrderLifecycleCursor(cursor: {
	observedAtMs: number;
	orderId: string;
}): string {
	return Buffer.from(
		JSON.stringify([cursor.observedAtMs, cursor.orderId]),
	).toString("base64url");
}

export function decodeMakerOrderLifecycleCursor(
	raw: string,
): { observedAtMs: number; orderId: string } | null {
	try {
		const parsed: unknown = JSON.parse(
			Buffer.from(raw, "base64url").toString("utf8"),
		);
		if (
			Array.isArray(parsed) &&
			parsed.length === 2 &&
			typeof parsed[0] === "number" &&
			Number.isFinite(parsed[0]) &&
			typeof parsed[1] === "string"
		)
			return { observedAtMs: parsed[0], orderId: parsed[1] };
	} catch {
		// fall through
	}
	return null;
}

/** Resolve the window: `until` defaults to now, capped at `since` plus the maximum window. */
export function resolveMakerOrderLifecycleWindow(
	input: Pick<PolyAccountMakerOrderLifecycleQuery, "since" | "until">,
	nowMs: number,
): { sinceMs: number; untilMs: number } {
	const sinceMs = Date.parse(input.since);
	const maxUntil =
		sinceMs + POLY_MAKER_ORDER_LIFECYCLE_MAX_WINDOW_DAYS * 86_400_000;
	const untilMs =
		input.until !== undefined
			? Date.parse(input.until)
			: Math.min(Math.max(nowMs, sinceMs + 1), maxUntil);
	return { sinceMs, untilMs };
}

function numberOrNull(value: string | null): number | null {
	if (value === null || value === "") return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

/** `size_usdc / limit_price`, null unless both are stored and the price is positive. */
export function shareSizeOf(
	sizeUsdc: string | null,
	limitPrice: string | null,
): number | null {
	const usdc = numberOrNull(sizeUsdc);
	const price = numberOrNull(limitPrice);
	if (usdc === null || price === null || price <= 0) return null;
	return Math.round((usdc / price) * 1e8) / 1e8;
}

/** Pure: resolve per-order `planner_digest` from direct correlation lookup, attribute stamp, and bounded session fallback. */
export function resolvePlannerDigestsForPage(args: {
	readonly rows: readonly OrderDbRow[];
	readonly algorithmId: string;
	readonly primaryRows: readonly DecisionPlannerDigestRow[];
	readonly fallbackRows: readonly SessionDecisionPlannerDigestRow[];
}): Map<string, string | null> {
	const primaryByCorrelation = new Map<string, string | "ambiguous">();
	for (const d of args.primaryRows) {
		if (
			d.mode !== "live" ||
			d.algorithm_id !== args.algorithmId ||
			!d.correlation_id ||
			!isValidPlannerDigest(d.planner_digest, args.algorithmId)
		) {
			continue;
		}
		const existing = primaryByCorrelation.get(d.correlation_id);
		if (existing === undefined) {
			primaryByCorrelation.set(d.correlation_id, d.planner_digest);
		} else if (existing !== d.planner_digest) {
			primaryByCorrelation.set(d.correlation_id, "ambiguous");
		}
	}

	const validFallback = args.fallbackRows.filter(
		(d) =>
			d.mode === "live" &&
			d.algorithm_id === args.algorithmId &&
			d.decided_at !== null &&
			Number.isFinite(new Date(d.decided_at).getTime()) &&
			isValidPlannerDigest(d.planner_digest, args.algorithmId),
	);

	const out = new Map<string, string | null>();
	for (const row of args.rows) {
		const attrDigest = isValidPlannerDigest(
			row.attr_planner_digest,
			args.algorithmId,
		)
			? row.attr_planner_digest
			: null;
		const corrId = row.correlation_id ?? null;
		const primary =
			corrId !== null ? primaryByCorrelation.get(corrId) : undefined;
		if (primary === "ambiguous") {
			out.set(row.order_id, null);
			continue;
		}
		if (primary !== undefined) {
			out.set(
				row.order_id,
				attrDigest !== null && attrDigest !== primary ? null : primary,
			);
			continue;
		}
		if (attrDigest !== null) {
			out.set(row.order_id, attrDigest);
			continue;
		}
		const sessionMatch =
			corrId !== null ? SESSION_CORRELATION_RE.exec(corrId) : null;
		const sessionId = sessionMatch?.[1] ?? null;
		const observedAtMs = new Date(row.observed_at).getTime();
		if (
			sessionId === null ||
			!Number.isFinite(observedAtMs) ||
			row.algorithm_version_id === null
		) {
			out.set(row.order_id, null);
			continue;
		}
		const distinct = new Set<string>();
		const prefix = `${sessionId}:`;
		for (const d of validFallback) {
			const decidedAtMs = new Date(d.decided_at as Date | string).getTime();
			if (decidedAtMs > observedAtMs) continue;
			const sameSession =
				d.session_id === sessionId ||
				(typeof d.correlation_id === "string" &&
					d.correlation_id.startsWith(prefix));
			if (!sameSession) continue;
			if (d.market_id !== row.market_id) continue;
			if (d.algorithm_version_id !== row.algorithm_version_id) continue;
			const rowAssign = row.assignment_id ?? null;
			const dAssign = d.assignment_id ?? null;
			if (rowAssign !== null && dAssign !== null && rowAssign !== dAssign) {
				continue;
			}
			distinct.add(d.planner_digest as string);
			if (distinct.size > 1) break;
		}
		out.set(
			row.order_id,
			distinct.size === 1 ? ([...distinct][0] ?? null) : null,
		);
	}
	return out;
}

/** Pure: one ledger row shaped to the wire row. */
export function shapeMakerOrderLifecycleRow(
	row: OrderDbRow,
	resolvedPlannerDigest?: string | null,
): PolyMakerOrderLifecycleRow {
	const level = numberOrNull(row.quote_level);
	const fallbackAttrDigest = isValidPlannerDigest(
		row.attr_planner_digest,
		row.algorithm_id,
	)
		? row.attr_planner_digest
		: null;
	const plannerDigest =
		resolvedPlannerDigest !== undefined
			? resolvedPlannerDigest
			: fallbackAttrDigest;
	return {
		order_id: row.order_id,
		client_order_id: row.client_order_id,
		condition_id: normalizeOwnTradeConditionId(
			row.attr_condition_id ?? row.market_id,
		),
		market_id: row.market_id,
		token_id: row.token_id,
		side: row.side === "BUY" ? "BUY" : row.side === "SELL" ? "SELL" : null,
		limit_price: numberOrNull(row.limit_price),
		size_shares: shareSizeOf(row.size_usdc, row.limit_price),
		ledger_filled_shares: numberOrNull(row.ledger_shares),
		placement: row.placement,
		quote_level: level !== null && Number.isInteger(level) ? level : null,
		status: row.status,
		observed_at: new Date(row.observed_at).toISOString(),
		updated_at: new Date(row.updated_at).toISOString(),
		algorithm_id: row.algorithm_id,
		algorithm_version_id: row.algorithm_version_id,
		decision_config_hash: row.config_hash,
		entry_config_hash: isValidEntryConfigHash(row.entry_config_hash)
			? row.entry_config_hash
			: null,
		planner_digest: plannerDigest,
		cancel_ack_at: isoTimestampOrNull(row.cancel_ack_at),
	};
}

/** The one statement behind a page of orders; exported so a component test can EXPLAIN it. */
export function makerOrderLifecycleSelect(args: {
	accountId: string;
	algorithmId: string;
	since: Date;
	until: Date;
	cursor: { observedAtMs: number; orderId: string } | null;
	limit: number;
}) {
	const cursorFilter = args.cursor
		? sql`AND (f.observed_at, f.order_id) > (${new Date(args.cursor.observedAtMs).toISOString()}::timestamptz, ${args.cursor.orderId})`
		: sql``;
	return sql`
		SELECT f.order_id, f.client_order_id, f.market_id,
		       f.attributes->>'condition_id' AS attr_condition_id,
		       f.attributes->>'token_id' AS token_id,
		       f.attributes->>'side' AS side,
		       f.attributes->>'placement' AS placement,
		       f.attributes->>'quote_level' AS quote_level,
		       f.attributes->>'size_usdc' AS size_usdc,
		       f.attributes->>'limit_price' AS limit_price,
		       f.shares::text AS ledger_shares,
		       f.status, f.observed_at, f.updated_at,
		       f.algorithm_id, f.algorithm_version_id, f.config_hash,
		       f.correlation_id, f.assignment_id,
		       f.attributes->>'entry_config_hash' AS entry_config_hash,
		       f.attributes->>'planner_digest' AS attr_planner_digest,
		       CASE
		         WHEN f.attributes->'maker_cancel_ack'->>'source' = 'venue_cancel_ack'
		          AND f.attributes->'maker_cancel_ack'->>'order_id' = f.order_id
		          AND f.attributes->'maker_cancel_ack'->>'mode' = f.mode
		          AND f.attributes->'maker_cancel_ack'->>'billing_account_id' = f.billing_account_id::text
		         THEN f.attributes->'maker_cancel_ack'->>'observed_at'
		         ELSE NULL
		       END AS cancel_ack_at
		FROM poly_copy_trade_fills f
		WHERE f.billing_account_id = ${args.accountId}
		  AND f.mode = 'live'
		  AND f.order_id IS NOT NULL
		  AND f.algorithm_id = ${args.algorithmId}
		  AND f.observed_at >= ${args.since.toISOString()}::timestamptz
		  AND f.observed_at < ${args.until.toISOString()}::timestamptz
		  ${cursorFilter}
		ORDER BY f.observed_at, f.order_id
		LIMIT ${args.limit}
	`;
}

/** Primary leakproof `correlation_id` lookup for `planner_digest`; JSON filtered in TS. */
export function makerOrderLifecyclePlannerDigestsSelect(args: {
	accountId: string;
	correlationIds: readonly string[];
}) {
	const list = sql.join(
		args.correlationIds.map((id) => sql`${id}`),
		sql`, `,
	);
	return sql`
		SELECT d.correlation_id, d.mode, d.algorithm_id,
		       d.intent->>'planner_digest' AS planner_digest
		FROM poly_copy_trade_decisions d
		WHERE d.billing_account_id = ${args.accountId}
		  AND d.correlation_id IN (${list})
	`;
}

/** Bounded leakproof fallback via `poly_copy_trade_decisions_account_algorithm_tape_idx` for `changed === false` orders. */
export function makerOrderLifecycleSessionPlannerDigestsSelect(args: {
	accountId: string;
	algorithmId: string;
	maxObservedAt: Date;
	limit?: number;
}) {
	const limit = args.limit ?? MAKER_ORDER_LIFECYCLE_DECISION_FALLBACK_LIMIT;
	return sql`
		WITH recent AS MATERIALIZED (
			SELECT d.id, d.decided_at, d.mode, d.algorithm_id,
			       d.algorithm_version_id, d.assignment_id, d.correlation_id
			FROM poly_copy_trade_decisions d
			WHERE d.billing_account_id = ${args.accountId}
			  AND d.algorithm_id = ${args.algorithmId}
			  AND d.algorithm_id IS NOT NULL
			  AND d.decided_at <= ${args.maxObservedAt.toISOString()}::timestamptz
			ORDER BY d.decided_at DESC NULLS FIRST, d.id DESC NULLS FIRST
			LIMIT ${limit}
		)
		SELECT r.decided_at, r.mode, r.algorithm_id, r.algorithm_version_id,
		       r.assignment_id, r.correlation_id,
		       d.intent->>'session_id' AS session_id,
		       d.intent->>'market_id' AS market_id,
		       d.intent->>'planner_digest' AS planner_digest
		FROM recent r
		INNER JOIN poly_copy_trade_decisions d
			ON d.id = r.id
		   AND d.billing_account_id = ${args.accountId}
	`;
}

/** Ledger rows of the window with no order id, counted to the cap. */
export function makerOrderLifecycleUnplacedSelect(args: {
	accountId: string;
	algorithmId: string;
	since: Date;
	until: Date;
}) {
	return sql`
		SELECT count(*) AS n FROM (
			SELECT 1
			FROM poly_copy_trade_fills f
			WHERE f.billing_account_id = ${args.accountId}
			  AND f.mode = 'live'
			  AND f.order_id IS NULL
			  AND f.algorithm_id = ${args.algorithmId}
			  AND f.observed_at >= ${args.since.toISOString()}::timestamptz
			  AND f.observed_at < ${args.until.toISOString()}::timestamptz
			LIMIT ${MAKER_ORDER_LIFECYCLE_UNPLACED_COUNT_CAP + 1}
		) capped
	`;
}

export async function getMakerOrderLifecycleForAccount(
	tx: AgentGrantTransaction,
	accountId: string,
	input: PolyAccountMakerOrderLifecycleQuery,
	nowMs: number = Date.now(),
): Promise<PolyAccountMakerOrderLifecycleResponse> {
	const { sinceMs, untilMs } = resolveMakerOrderLifecycleWindow(input, nowMs);
	const since = new Date(sinceMs);
	const until = new Date(untilMs);
	const cursor =
		input.cursor !== undefined
			? decodeMakerOrderLifecycleCursor(input.cursor)
			: null;
	if (input.cursor !== undefined && cursor === null)
		throw new InvalidMakerOrderLifecycleCursorError();

	await tx.execute(
		sql`SET LOCAL statement_timeout = ${sql.raw(`'${STATEMENT_TIMEOUT_MS}ms'`)}`,
	);

	const fetched = rowsOf<OrderDbRow>(
		await tx.execute(
			makerOrderLifecycleSelect({
				accountId,
				algorithmId: input.algorithm_id,
				since,
				until,
				cursor,
				limit: input.limit + 1,
			}),
		),
	);
	const hasMore = fetched.length > input.limit;
	const page = hasMore ? fetched.slice(0, input.limit) : fetched;

	const correlationIds = [
		...new Set(
			page
				.map((r) => r.correlation_id)
				.filter((id): id is string => typeof id === "string" && id.length > 0),
		),
	];
	const primaryRows =
		correlationIds.length > 0
			? rowsOf<DecisionPlannerDigestRow>(
					await tx.execute(
						makerOrderLifecyclePlannerDigestsSelect({
							accountId,
							correlationIds,
						}),
					),
				)
			: [];
	const preliminary = resolvePlannerDigestsForPage({
		rows: page,
		algorithmId: input.algorithm_id,
		primaryRows,
		fallbackRows: [],
	});
	const primaryCorrelations = new Set<string>();
	for (const d of primaryRows) {
		if (
			d.mode === "live" &&
			d.algorithm_id === input.algorithm_id &&
			d.correlation_id &&
			isValidPlannerDigest(d.planner_digest, input.algorithm_id)
		) {
			primaryCorrelations.add(d.correlation_id);
		}
	}
	const unresolvedObservedMs: number[] = [];
	for (const row of page) {
		const resolved = preliminary.get(row.order_id) ?? null;
		const corrId = row.correlation_id ?? null;
		if (
			resolved === null &&
			corrId !== null &&
			!primaryCorrelations.has(corrId) &&
			SESSION_CORRELATION_RE.test(corrId)
		) {
			const ms = new Date(row.observed_at).getTime();
			if (Number.isFinite(ms)) unresolvedObservedMs.push(ms);
		}
	}
	const fallbackRows =
		unresolvedObservedMs.length > 0
			? rowsOf<SessionDecisionPlannerDigestRow>(
					await tx.execute(
						makerOrderLifecycleSessionPlannerDigestsSelect({
							accountId,
							algorithmId: input.algorithm_id,
							maxObservedAt: new Date(Math.max(...unresolvedObservedMs)),
						}),
					),
				)
			: [];
	const digestByOrder =
		fallbackRows.length > 0
			? resolvePlannerDigestsForPage({
					rows: page,
					algorithmId: input.algorithm_id,
					primaryRows,
					fallbackRows,
				})
			: preliminary;
	const orders = page.map((row) =>
		shapeMakerOrderLifecycleRow(row, digestByOrder.get(row.order_id) ?? null),
	);

	const unplaced = rowsOf<{ n: number | string }>(
		await tx.execute(
			makerOrderLifecycleUnplacedSelect({
				accountId,
				algorithmId: input.algorithm_id,
				since,
				until,
			}),
		),
	);
	const rawCount = Number(unplaced[0]?.n ?? 0);
	const capped = rawCount > MAKER_ORDER_LIFECYCLE_UNPLACED_COUNT_CAP;

	const last = page[page.length - 1];
	return {
		billing_account_id: accountId,
		algorithm_id: input.algorithm_id,
		since: since.toISOString(),
		until: until.toISOString(),
		orders,
		next_cursor:
			hasMore && last
				? encodeMakerOrderLifecycleCursor({
						observedAtMs: new Date(last.observed_at).getTime(),
						orderId: last.order_id,
					})
				: null,
		complete: !hasMore,
		unplaced_row_count: capped
			? MAKER_ORDER_LIFECYCLE_UNPLACED_COUNT_CAP
			: rawCount,
		unplaced_row_count_capped: capped,
	};
}
