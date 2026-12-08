// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/market-deltas-read`
 * Purpose: Read one account's saved market-delta rows (story.5031 S3): a keyset page of
 *   finished markets with their legs, plus SQL aggregates over EVERY row of the interval and
 *   the freshness of the wallet walks behind them.
 * Scope: Bounded SQL on the capability-plane transaction (app role, app pool). No upstream
 *   client, no formula: the rows hold every return, gap and fee the calculator saved.
 * Invariants:
 *   - ACCOUNT_IS_EXPLICIT: every rows query filters `billing_account_id = accountId`; RLS is
 *     only the backstop. Legs and runs carry no tenant, so they are read only for the wallets
 *     of rows that query already returned or counted.
 *   - SAVED_ROWS_ONLY: no Data API call, no recomputation of a return, gap or fee share.
 *   - AGGREGATE_IN_SQL (poly-wallet-reads-sql): `width_bucket` histogram, `percentile_cont`
 *     median, `FILTER` counts over every row of the window in one scan; a page never feeds a
 *     statistic (bug.5073).
 *   - ABS_GAP_IS_THE_MEASURE: the `abs_gap` sort and the aggregates use `abs_gap_pct` only; the
 *     signed gap is returned for diagnosis and never ordered, filtered or bucketed.
 *   - UNKNOWN_IS_NULL: median and mean below MIN_COMPARABLE comparable markets, shares with no
 *     eligible market, and a market we did not enter are null, never 0.
 *   - BOUNDED_KEYSET_PAGE: at most `limit` rows plus one probe; legs for that page only.
 * Side-effects: DB reads only.
 * Links: https://poly.cognidao.org/knowledge/market-delta-contract, work/items/task.1791071020
 * @public
 */

import {
	POLY_MARKET_DELTAS_CALCULATOR_VERSION,
	POLY_MARKET_DELTAS_HISTOGRAM_EDGES_PCT,
	POLY_MARKET_DELTAS_MAX_LIMIT,
	POLY_MARKET_DELTAS_MAX_RUN_AGE_SECONDS,
	POLY_MARKET_DELTAS_MIN_COMPARABLE,
	POLY_MARKET_DELTAS_THRESHOLD_PCT,
	type PolyAccountMarketDeltasQuery,
	type PolyAccountMarketDeltasResponse,
	type PolyMarketDeltaRow,
	type PolyMarketDeltasAggregate,
	type PolyMarketDeltasSort,
} from "@cogni/poly-node-contracts";
import { type SQL, sql } from "drizzle-orm";

import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";

const STATEMENT_TIMEOUT_MS = 5_000;
const DAY_MS = 86_400_000;

type MarketDeltasReadQuery = Omit<
	PolyAccountMarketDeltasQuery,
	"billing_account_id"
>;

export class InvalidMarketDeltaCursorError extends Error {
	constructor() {
		super("invalid_cursor");
		this.name = "InvalidMarketDeltaCursorError";
	}
}

type MarketDeltaCursor = {
	sort: PolyMarketDeltasSort;
	/** `abs_gap`: the |gap| as text (null for a market we did not enter). `finished_at`: microsecond ISO text. */
	value: string | null;
	targetWallet: string;
	market: string;
	ourWallet: string;
};

export function encodeMarketDeltaCursor(cursor: MarketDeltaCursor): string {
	return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeMarketDeltaCursor(
	value: string,
	expectedSort: PolyMarketDeltasSort,
): MarketDeltaCursor {
	try {
		const parsed: unknown = JSON.parse(
			Buffer.from(value, "base64url").toString("utf8"),
		);
		if (!parsed || typeof parsed !== "object") throw new Error("invalid");
		const row = parsed as Record<string, unknown>;
		const valueOk =
			expectedSort === "abs_gap"
				? row.value === null ||
					(typeof row.value === "string" && /^\d+(\.\d+)?$/.test(row.value))
				: typeof row.value === "string" &&
					/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(row.value);
		if (
			row.sort !== expectedSort ||
			!valueOk ||
			typeof row.targetWallet !== "string" ||
			!/^0x[0-9a-f]{40}$/.test(row.targetWallet) ||
			typeof row.ourWallet !== "string" ||
			!/^0x[0-9a-f]{40}$/.test(row.ourWallet) ||
			typeof row.market !== "string" ||
			row.market.length === 0
		) {
			throw new Error("invalid");
		}
		return {
			sort: expectedSort,
			value: row.value as string | null,
			targetWallet: row.targetWallet,
			ourWallet: row.ourWallet,
			market: row.market,
		};
	} catch {
		throw new InvalidMarketDeltaCursorError();
	}
}

/** `[start, end)` of the finished-at window. `start` is null for ALL (the backfill horizon). */
export function marketDeltaWindow(
	query: Pick<
		MarketDeltasReadQuery,
		"interval" | "window_start" | "window_end"
	>,
	now: Date,
): { start: Date | null; end: Date } {
	if (query.window_start !== undefined || query.window_end !== undefined) {
		return {
			start: query.window_start ? new Date(query.window_start) : null,
			end: query.window_end ? new Date(query.window_end) : now,
		};
	}
	switch (query.interval) {
		case "1D":
			return { start: new Date(now.getTime() - DAY_MS), end: now };
		case "1W":
			return { start: new Date(now.getTime() - 7 * DAY_MS), end: now };
		case "1M":
			return { start: new Date(now.getTime() - 30 * DAY_MS), end: now };
		case "1Y":
			return { start: new Date(now.getTime() - 365 * DAY_MS), end: now };
		case "YTD":
			return {
				start: new Date(Date.UTC(now.getUTCFullYear(), 0, 1)),
				end: now,
			};
		case "ALL":
			return { start: null, end: now };
	}
}

const rowsOf = <T>(result: unknown): T[] =>
	Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);

const num = (value: string | number | null | undefined): number | null => {
	if (value === null || value === undefined) return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
};
const numOr0 = (value: string | number | null | undefined): number =>
	num(value) ?? 0;
/** The calculator rounds every percent to 6 decimals; so does every aggregate. */
const round6 = (value: number): number => Math.round(value * 1e6) / 1e6;

const toIso = (value: Date | string): string =>
	(value instanceof Date ? value : new Date(value)).toISOString();

type RawAggregateRow = {
	eligible: string | number;
	comparable: string | number;
	within: string | number;
	median: string | number | null;
	mean: string | number | null;
	fees: string | number;
	cost: string | number;
	bins: Array<string | number> | string;
};

const BIN_LABELS = [
	"<1%",
	"1–5%",
	"5–10%",
	"10–25%",
	"25–50%",
	"50–100%",
	"100%+",
];

/** Pure: reshape the one aggregate row into the contract's aggregate. Never sees a market row. */
export function composeMarketDeltasAggregate(
	raw: RawAggregateRow,
	thresholdPct: number = POLY_MARKET_DELTAS_THRESHOLD_PCT,
): PolyMarketDeltasAggregate {
	const eligible = numOr0(raw.eligible);
	const comparable = numOr0(raw.comparable);
	const within = numOr0(raw.within);
	const binCounts = (
		typeof raw.bins === "string"
			? raw.bins.replace(/[{}]/g, "").split(",")
			: raw.bins
	).map((value) => numOr0(value));
	const edges = POLY_MARKET_DELTAS_HISTOGRAM_EDGES_PCT;
	const valid = comparable >= POLY_MARKET_DELTAS_MIN_COMPARABLE;
	const median = num(raw.median);
	const mean = num(raw.mean);
	const fees = numOr0(raw.fees);
	const cost = numOr0(raw.cost);
	return {
		eligible_markets: eligible,
		comparable_markets: comparable,
		follow_rate_pct:
			eligible > 0 ? round6((100 * comparable) / eligible) : null,
		threshold_pct: thresholdPct,
		within_threshold_share_pct:
			eligible > 0 ? round6((100 * within) / eligible) : null,
		within_threshold_share_of_comparable_pct:
			comparable > 0 ? round6((100 * within) / comparable) : null,
		median_abs_gap_pct: valid && median !== null ? round6(median) : null,
		mean_abs_gap_pct: valid && mean !== null ? round6(mean) : null,
		min_comparable: POLY_MARKET_DELTAS_MIN_COMPARABLE,
		histogram: BIN_LABELS.map((label, index) => ({
			label,
			lo_pct: index === 0 ? 0 : (edges[index - 1] ?? 0),
			hi_pct: edges[index] ?? null,
			count: binCounts[index] ?? 0,
		})),
		our_fees_usdc: round6(fees),
		our_cost_usdc: round6(cost),
		fee_share_pct: cost > 0 ? round6((100 * fees) / cost) : null,
	};
}

type RawRunRow = {
	wallet_address: string;
	role: "ours" | "target";
	run_id: string | null;
	ended_at: Date | string | null;
	/** The newest run of the wallet in any state; absent in older callers. */
	attempt_id?: string | null;
	attempt_started_at?: Date | string | null;
	attempt_ended_at?: Date | string | null;
	attempt_complete?: boolean | null;
	attempt_reason?: string | null;
};

/** Pure: the freshness of the wallet walks behind the rows. The OLDEST newest-complete run decides. */
export function composeMarketDeltasFreshness(
	runs: readonly RawRunRow[],
	now: Date,
): PolyAccountMarketDeltasResponse["freshness"] {
	const complete = runs.flatMap((run) =>
		run.run_id !== null && run.ended_at !== null
			? [
					{
						wallet_address: run.wallet_address,
						role: run.role,
						run_id: run.run_id,
						ended_at: toIso(run.ended_at),
					},
				]
			: [],
	);
	const neverRun = runs.length === 0 || complete.length < runs.length;
	const oldestMs = complete.reduce<number | null>(
		(oldest, run) =>
			oldest === null
				? Date.parse(run.ended_at)
				: Math.min(oldest, Date.parse(run.ended_at)),
		null,
	);
	const ageSeconds =
		oldestMs === null
			? null
			: Math.max(0, Math.round((now.getTime() - oldestMs) / 1000));
	const attempts = runs.flatMap((run) =>
		run.attempt_id != null && run.attempt_started_at != null
			? [
					{
						wallet_address: run.wallet_address,
						role: run.role,
						run_id: run.attempt_id,
						started_at: toIso(run.attempt_started_at),
						ended_at:
							run.attempt_ended_at == null ? null : toIso(run.attempt_ended_at),
						complete: run.attempt_complete === true,
						reason: run.attempt_reason ?? null,
					},
				]
			: [],
	);
	// A wallet whose one-time backfill is pending has whole hourly windows but not its full history.
	const backfilling = attempts.some((a) =>
		a.reason?.startsWith("backfill_pending:"),
	);
	return {
		calculator_version: POLY_MARKET_DELTAS_CALCULATOR_VERSION,
		status: neverRun
			? "never_run"
			: ageSeconds !== null &&
					ageSeconds > POLY_MARKET_DELTAS_MAX_RUN_AGE_SECONDS
				? "stale"
				: backfilling
					? "provisional"
					: "fresh",
		max_age_seconds: POLY_MARKET_DELTAS_MAX_RUN_AGE_SECONDS,
		age_seconds: ageSeconds,
		runs: complete,
		attempts,
	};
}

/** The rows of one account over the finished-at window. Every statement starts from this. */
function baseWhere(
	accountId: string,
	window: { start: Date | null; end: Date },
	targetWallet: string | undefined,
): SQL {
	const parts: SQL[] = [
		sql`billing_account_id = ${accountId}`,
		sql`calculator_version = ${POLY_MARKET_DELTAS_CALCULATOR_VERSION}`,
		sql`finished_at < ${window.end.toISOString()}::timestamptz`,
	];
	if (window.start) {
		parts.push(sql`finished_at >= ${window.start.toISOString()}::timestamptz`);
	}
	if (targetWallet) parts.push(sql`target_wallet = ${targetWallet}`);
	return sql.join(parts, sql` AND `);
}

/** The aggregate statement: one scan, every figure over every row of the window. */
export function marketDeltasAggregateSelect(
	accountId: string,
	window: { start: Date | null; end: Date },
	targetWallet: string | undefined,
	thresholdPct: number = POLY_MARKET_DELTAS_THRESHOLD_PCT,
): SQL {
	const edges = sql.raw(
		`ARRAY[${POLY_MARKET_DELTAS_HISTOGRAM_EDGES_PCT.join(",")}]::numeric[]`,
	);
	const bins = BIN_LABELS.map(
		(_, index) =>
			sql`count(*) FILTER (WHERE entered AND width_bucket(abs_gap_pct, ${edges}) = ${index})::int`,
	);
	return sql`
		SELECT
			count(*)::int AS eligible,
			(count(*) FILTER (WHERE entered))::int AS comparable,
			(count(*) FILTER (WHERE entered AND abs_gap_pct <= ${thresholdPct}::numeric))::int AS within,
			(percentile_cont(0.5) WITHIN GROUP (ORDER BY abs_gap_pct::double precision) FILTER (WHERE entered)) AS median,
			(avg(abs_gap_pct) FILTER (WHERE entered))::text AS mean,
			coalesce(sum(our_fees_usdc), 0)::text AS fees,
			coalesce(sum(our_cost_usdc), 0)::text AS cost,
			ARRAY[${sql.join(bins, sql`, `)}] AS bins
		FROM poly_market_delta_rows
		WHERE ${baseWhere(accountId, window, targetWallet)}
	`;
}

type RawMarketRow = {
	market: string;
	our_wallet: string;
	target_wallet: string;
	finished_at: Date | string;
	finished_at_cursor: string;
	entered: boolean;
	abs_gap_pct: string | null;
	signed_gap_pct: string | null;
	our_legs: number;
	our_cost_usdc: string;
	our_pnl_usdc: string;
	our_return_pct: string | null;
	our_fees_usdc: string;
	target_legs: number;
	target_cost_usdc: string;
	target_pnl_usdc: string;
	target_return_pct: string | null;
	target_fees_usdc: string;
};

/** The page statement: a keyset over the sort key, then wallet and market as the tiebreak. */
export function marketDeltaRowsSelect(args: {
	accountId: string;
	window: { start: Date | null; end: Date };
	targetWallet: string | undefined;
	sort: PolyMarketDeltasSort;
	cursor: MarketDeltaCursor | null;
	limit: number;
}): SQL {
	const { cursor } = args;
	const tie = cursor
		? sql`(target_wallet, market, our_wallet) > (${cursor.targetWallet}, ${cursor.market}, ${cursor.ourWallet})`
		: null;
	let after: SQL | null = null;
	if (cursor && tie) {
		if (args.sort === "finished_at") {
			const at = sql`${cursor.value}::timestamptz`;
			after = sql`(finished_at < ${at} OR (finished_at = ${at} AND ${tie}))`;
		} else if (cursor.value === null) {
			after = sql`(abs_gap_pct IS NULL AND ${tie})`;
		} else {
			const gap = sql`${cursor.value}::numeric`;
			after = sql`(abs_gap_pct < ${gap} OR abs_gap_pct IS NULL OR (abs_gap_pct = ${gap} AND ${tie}))`;
		}
	}
	const order =
		args.sort === "finished_at"
			? sql`finished_at DESC, target_wallet ASC, market ASC, our_wallet ASC`
			: sql`poly_market_delta_rows.abs_gap_pct DESC NULLS LAST, target_wallet ASC, market ASC, our_wallet ASC`;
	return sql`
		SELECT
			market, our_wallet, target_wallet, finished_at,
			to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS finished_at_cursor,
			entered, abs_gap_pct::text AS abs_gap_pct, signed_gap_pct::text AS signed_gap_pct,
			our_legs, our_cost_usdc::text AS our_cost_usdc, our_pnl_usdc::text AS our_pnl_usdc,
			our_return_pct::text AS our_return_pct, our_fees_usdc::text AS our_fees_usdc,
			target_legs, target_cost_usdc::text AS target_cost_usdc, target_pnl_usdc::text AS target_pnl_usdc,
			target_return_pct::text AS target_return_pct, target_fees_usdc::text AS target_fees_usdc
		FROM poly_market_delta_rows
		WHERE ${baseWhere(args.accountId, args.window, args.targetWallet)}
			${after ? sql`AND ${after}` : sql``}
		ORDER BY ${order}
		LIMIT ${args.limit + 1}
	`;
}

type RawLegRow = {
	wallet_address: string;
	condition_id: string;
	token_id: string;
	status: "CLOSED" | "REDEEMABLE";
	event_slug: string | null;
	title: string | null;
	outcome: string | null;
	cost: string | number | null;
	settle_price: string | null;
};

/** Legs of the page's markets, for the wallets of the page's rows only. */
function legsSelect(
	wallets: readonly string[],
	markets: readonly string[],
): SQL {
	const walletList = sql.join(
		wallets.map((wallet) => sql`${wallet}`),
		sql`, `,
	);
	const marketList = sql.join(
		markets.map((market) => sql`${market}`),
		sql`, `,
	);
	// Title, outcome and settle price come from the ONE per-condition resolution truth
	// (`poly_market_resolutions`, aligned arrays); the leg holds only its own typed inputs.
	return sql`
		SELECT l.wallet_address, l.condition_id, l.token_id, l.status, l.event_slug,
			r.title AS title,
			r.outcomes[array_position(r.token_ids, l.token_id)] AS outcome,
			l.total_cost_usdc::text AS cost,
			r.payouts[array_position(r.token_ids, l.token_id)]::text AS settle_price
		FROM poly_public_position_legs l
		LEFT JOIN poly_market_resolutions r ON r.condition_id = l.condition_id
		WHERE l.wallet_address IN (${walletList})
			AND (l.event_slug IN (${marketList})
				OR (coalesce(l.event_slug, '') = '' AND l.condition_id IN (${marketList})))
	`;
}

/**
 * The newest complete run of every wallet behind the rows of the SAME window the rows and the
 * aggregate cover (`baseWhere`). A wallet that only appears outside the window (a paused target,
 * a replaced funder) must not make the reading permanently unavailable.
 */
export function marketDeltaRunsSelect(
	accountId: string,
	window: { start: Date | null; end: Date },
	targetWallet: string | undefined,
): SQL {
	const where = baseWhere(accountId, window, targetWallet);
	// With no saved row for the account at all, the wallets are the account's own active pair
	// (live funder and enabled targets), so a writer that never completed a walk still shows why.
	// Under RLS a delegated reader sees no such wallet, and the list stays as before.
	return sql`
		WITH wallets AS (
			SELECT DISTINCT our_wallet AS wallet_address, 'ours'::text AS role
			FROM poly_market_delta_rows
			WHERE ${where}
			UNION
			SELECT DISTINCT target_wallet, 'target'::text
			FROM poly_market_delta_rows
			WHERE ${where}
			UNION
			SELECT lower(c.funder_address), 'ours'::text
			FROM poly_wallet_connections c
			WHERE c.billing_account_id = ${accountId}
				AND c.kind = 'privy_live'
				AND c.revoked_at IS NULL
				AND c.funder_address IS NOT NULL
				AND NOT EXISTS (
					SELECT 1 FROM poly_market_delta_rows x WHERE x.billing_account_id = ${accountId})
			UNION
			SELECT lower(t.target_wallet), 'target'::text
			FROM poly_copy_trade_targets t
			WHERE t.billing_account_id = ${accountId}
				AND t.disabled_at IS NULL
				AND NOT EXISTS (
					SELECT 1 FROM poly_market_delta_rows x WHERE x.billing_account_id = ${accountId})
		)
		SELECT w.wallet_address, w.role, r.id AS run_id, r.ended_at,
			a.id AS attempt_id, a.started_at AS attempt_started_at,
			a.ended_at AS attempt_ended_at, a.complete AS attempt_complete,
			a.reason AS attempt_reason
		FROM wallets w
		LEFT JOIN LATERAL (
			SELECT id, ended_at FROM poly_market_delta_runs
			WHERE wallet_address = w.wallet_address
				AND complete
				AND calculator_version = ${POLY_MARKET_DELTAS_CALCULATOR_VERSION}
				AND ended_at IS NOT NULL
			ORDER BY started_at DESC
			LIMIT 1
		) r ON true
		LEFT JOIN LATERAL (
			SELECT id, started_at, ended_at, complete, reason FROM poly_market_delta_runs
			WHERE wallet_address = w.wallet_address
				AND calculator_version = ${POLY_MARKET_DELTAS_CALCULATOR_VERSION}
			ORDER BY started_at DESC
			LIMIT 1
		) a ON true
		ORDER BY w.role, w.wallet_address
	`;
}

/** The hourly CLOSED window of the writer: a market that finished before it needs the backfill. */
export const POLY_MARKET_DELTAS_CLOSED_WINDOW_MS = 9 * 24 * 60 * 60 * 1000;

/** Pure: while a backfill is pending, a market that finished before the 9-day CLOSED window is not final. */
export function markProvisional(
	rows: PolyMarketDeltaRow[],
	backfilling: boolean,
	now: Date,
): PolyMarketDeltaRow[] {
	if (!backfilling) return rows;
	const cutoff = now.getTime() - POLY_MARKET_DELTAS_CLOSED_WINDOW_MS;
	return rows.map((row) =>
		Date.parse(row.finished_at) < cutoff ? { ...row, provisional: true } : row,
	);
}

/** Pure: pair the page's rows with their legs, and pick a title. */
export function composeMarketDeltaRows(
	rows: readonly RawMarketRow[],
	legs: readonly RawLegRow[],
): PolyMarketDeltaRow[] {
	return rows.map((row) => {
		const own = legs.filter(
			(leg) =>
				(leg.wallet_address === row.our_wallet ||
					leg.wallet_address === row.target_wallet) &&
				((leg.event_slug ?? "") === row.market ||
					((leg.event_slug ?? "") === "" && leg.condition_id === row.market)),
		);
		const titled = own
			.filter((leg) => leg.title !== null && leg.title.length > 0)
			.sort((left, right) => numOr0(right.cost) - numOr0(left.cost))[0];
		return {
			market: row.market,
			title: titled?.title ?? null,
			our_wallet: row.our_wallet,
			target_wallet: row.target_wallet,
			finished_at: toIso(row.finished_at),
			entered: row.entered,
			abs_gap_pct: num(row.abs_gap_pct),
			signed_gap_pct: num(row.signed_gap_pct),
			ours: {
				legs: row.our_legs,
				cost_usdc: numOr0(row.our_cost_usdc),
				pnl_usdc: numOr0(row.our_pnl_usdc),
				return_pct: num(row.our_return_pct),
				fees_usdc: numOr0(row.our_fees_usdc),
			},
			target: {
				legs: row.target_legs,
				cost_usdc: numOr0(row.target_cost_usdc),
				pnl_usdc: numOr0(row.target_pnl_usdc),
				return_pct: num(row.target_return_pct),
				fees_usdc: numOr0(row.target_fees_usdc),
			},
			legs: own.map((leg) => ({
				side:
					leg.wallet_address === row.our_wallet
						? ("ours" as const)
						: ("target" as const),
				condition_id: leg.condition_id,
				token_id: leg.token_id,
				status: leg.status,
				outcome: leg.outcome,
				settle_price: num(leg.settle_price),
			})),
		};
	});
}

/** One account-scoped, saved-rows-only market-delta read. */
export async function getMarketDeltasForAccount(
	tx: AgentGrantTransaction,
	accountId: string,
	query: MarketDeltasReadQuery,
	now: Date = new Date(),
): Promise<PolyAccountMarketDeltasResponse> {
	await tx.execute(
		sql.raw(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`),
	);
	const window = marketDeltaWindow(query, now);
	const limit = Math.min(query.limit, POLY_MARKET_DELTAS_MAX_LIMIT);
	const cursor = query.cursor
		? decodeMarketDeltaCursor(query.cursor, query.sort)
		: null;

	const rawRows =
		limit === 0
			? []
			: rowsOf<RawMarketRow>(
					await tx.execute(
						marketDeltaRowsSelect({
							accountId,
							window,
							targetWallet: query.target_wallet,
							sort: query.sort,
							cursor,
							limit,
						}),
					),
				);
	const truncated = rawRows.length > limit;
	const pageRows = rawRows.slice(0, limit);

	const legs =
		pageRows.length === 0
			? []
			: rowsOf<RawLegRow>(
					await tx.execute(
						legsSelect(
							[
								...new Set(
									pageRows.flatMap((row) => [
										row.our_wallet,
										row.target_wallet,
									]),
								),
							],
							[...new Set(pageRows.map((row) => row.market))],
						),
					),
				);

	const aggregate = query.include_aggregate
		? composeMarketDeltasAggregate(
				rowsOf<RawAggregateRow>(
					await tx.execute(
						marketDeltasAggregateSelect(
							accountId,
							window,
							query.target_wallet,
							query.threshold_pct,
						),
					),
				)[0] ?? {
					eligible: 0,
					comparable: 0,
					within: 0,
					median: null,
					mean: null,
					fees: 0,
					cost: 0,
					bins: [],
				},
				query.threshold_pct,
			)
		: null;

	const runs = rowsOf<RawRunRow>(
		await tx.execute(
			marketDeltaRunsSelect(accountId, window, query.target_wallet),
		),
	);

	const last = pageRows.at(-1);
	const nextCursor =
		truncated && last
			? encodeMarketDeltaCursor({
					sort: query.sort,
					value:
						query.sort === "finished_at"
							? last.finished_at_cursor
							: last.abs_gap_pct,
					targetWallet: last.target_wallet,
					market: last.market,
					ourWallet: last.our_wallet,
				})
			: null;

	return {
		billing_account_id: accountId,
		captured_at: now.toISOString(),
		window: {
			start: window.start?.toISOString() ?? null,
			end: window.end.toISOString(),
		},
		target_wallet: query.target_wallet ?? null,
		sort: query.sort,
		limit,
		markets: markProvisional(
			composeMarketDeltaRows(pageRows, legs),
			composeMarketDeltasFreshness(runs, now).status === "provisional",
			now,
		),
		next_cursor: nextCursor,
		aggregate,
		freshness: composeMarketDeltasFreshness(runs, now),
		sources: {
			rows: "poly_market_delta_rows",
			legs: "poly_public_position_legs",
			runs: "poly_market_delta_runs",
		},
	};
}
