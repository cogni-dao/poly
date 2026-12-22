// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/capability-plane/maker-status-handler`
 * Purpose: App-local binding for `poly.account.maker-status.v1` (task.1791071233, Amendment 2):
 *   one maker account's status in one fixed schema, read by ONE SQL statement in the
 *   executor's tenant transaction.
 * Scope: One `SET LOCAL statement_timeout`, one statement, a pure JS mapping of its one row.
 *   No authorization, no HTTP, no container.
 * Invariants:
 *   - ACCOUNT_IS_EXPLICIT: every part of the statement filters on the account the executor
 *     authorized.
 *   - ONE_STATEMENT: on that pod a statement round trip costs ~100 ms, so the read pays for two
 *     statements (SET LOCAL, then the read), never a savepoint per source.
 *   - FAIL_AS_A_WHOLE: if the statement fails or times out, the handler throws; the executor
 *     fails the read and the fleet lists the account as `skipped: failed`. Nothing is fabricated.
 *   - DATA_ERRORS_ONLY: `errors[]` holds `no_maker_control`, `mode_unavailable` and `no_mode`.
 *   - ABSENT_CONTROL_PAYS_NO_SCAN: the orders and decisions parts are gated on the control row.
 *   - QUOTING_IS_ORDERS: `quoting_now` is true only when `orders.placed` in the window is > 0.
 *   - NULL_MODE_IS_NOT_ZERO: with no active connection, orders and config_hash are null, never a
 *     placed = 0 read from `mode = NULL`.
 *   - ORDERS_PREDICATES_ARE_THE_NET_READ_ONES: account, algorithm, mode, `observed_at` in the
 *     window, `order_id IS NOT NULL`; `taker` and `unproven` as in `algorithm-net-pnl-read.ts`.
 *   - NULL_HASH_IS_NEVER_SKIPPED: `config_hash` is set only when every order row has the same
 *     non-null hash.
 *   - NO_NET_NUMBERS: settled net, fills and open cost are named by `net_pnl_read`, not computed.
 *   - TIMINGS_OFF_THE_BODY: `readMs`, `statementMs` and `serverMs` go to the terminal event
 *     through a side channel keyed by the validated input object, on failed reads too.
 *   - WINDOW_FROM_DB_TIME: `read_at` is the statement's database time; window `to` is that time
 *     truncated to the minute.
 * Side-effects: DB reads only.
 * Links: work/items/task.1791071233
 * @public
 */

import {
	MARKET_MAKER_ALGORITHM_ID,
	POLY_MAKER_STATUS_TOP_SKIP_REASONS,
	type PolyMakerStatus,
	type PolyMakerStatusError,
	type PolyMakerStatusQuery,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";

import {
	mapMakerControlRow,
	type RawMakerControlRow,
} from "./algorithm-control-handler";
import type {
	AccountReadHandler,
	AccountReadStatus,
} from "./execute-account-read";

export type MakerStatusDeps = {
	/** Deploy environment the control row is read for. */
	environment: string;
};

export const MAKER_STATUS_STATEMENT_TIMEOUT_MS = 1_000;
export const MAKER_STATUS_DECISIONS_SCAN_CAP = 20_000;

export type MakerStatusTimings = {
	/** Handler wall time, start to return or throw. */
	readMs: number;
	/** Wall time of the one read statement. */
	statementMs: number;
	/** The statement's own elapsed time, as the database reports it; absent when it failed. */
	serverMs?: number;
};

/** Timings for the terminal event's `extra`, keyed by the validated input object. */
const timingsByInput = new WeakMap<object, MakerStatusTimings>();

const rowsOf = <T>(result: unknown): T[] => result as unknown as T[];

type ConfigHashBasis = NonNullable<
	NonNullable<PolyMakerStatus["algorithm"]>["config_hash_basis"]
>;

type StatusRow = {
	read_at: string | Date;
	win_from: string | Date;
	win_to: string | Date;
	is_owner: boolean;
	control: (RawMakerControlRow & { updated_at: string | Date }) | null;
	mode: string | null;
	placed: number | string;
	taker: number | string;
	unproven: number | string;
	hashed: number | string;
	distinct_hashes: number | string;
	config_hash: string | null;
	decisions: Array<{
		outcome: string;
		reason: string | null;
		n: number | string;
	}>;
	decisions_scanned: number | string;
	decisions_oldest: string | Date | null;
	server_ms: number | string;
};

/**
 * The one read statement. Parts: `t` (database time and window), `acct` (owner check), `ctl`
 * (maker control + observation), `conn` (mode), `ord` (orders aggregate), `scan`/`ranked`/`dec`
 * (capped decisions). `ord` and `scan` are gated on `ctl` and `ord` on a known mode.
 */
function makerStatusStatement(args: {
	accountId: string;
	environment: string;
	windowMinutes: number;
}) {
	const { accountId, environment, windowMinutes } = args;
	const algorithmId = MARKET_MAKER_ALGORITHM_ID;
	const cap = MAKER_STATUS_DECISIONS_SCAN_CAP;
	// Window bounds are inline stable expressions (now() is fixed per transaction), not a join to
	// `t`, so the planner can walk the tape index newest-first and stop at the LIMIT.
	return sql`with t as (
			select now() as read_at,
				date_trunc('minute', now()) as win_to,
				date_trunc('minute', now()) - make_interval(mins => ${windowMinutes}::int) as win_from
		), acct as (
			select exists (
				select 1 from billing_accounts
				where id = ${accountId} and owner_user_id = current_setting('app.current_user_id', true)
			) as is_owner
		), ctl as (
			select c.*, o.observed_revision, o.leader_epoch, o.build_sha, o.planner_digest,
				o.stop_status, o.observed_at, o.slate
			from poly_algorithm_controls c
			left join poly_algorithm_observations o
				on o.billing_account_id = c.billing_account_id
				and o.environment = c.environment and o.algorithm_id = c.algorithm_id
			where c.billing_account_id = ${accountId} and c.environment = ${environment}
				and c.algorithm_id = ${algorithmId}
			limit 1
		), conn as (
			select case when bool_or(kind <> 'paper') then 'live'
				when count(*) > 0 then 'paper' end as mode
			from poly_wallet_connections
			where billing_account_id = ${accountId} and revoked_at is null
		), ord as (
			select count(*)::int as placed,
				count(*) filter (where f.attributes->>'post_only' = 'false')::int as taker,
				count(*) filter (where f.attributes->>'post_only' is null
					or f.attributes->>'post_only' not in ('true', 'false'))::int as unproven,
				count(f.config_hash)::int as hashed,
				count(distinct f.config_hash)::int as distinct_hashes,
				min(f.config_hash) as config_hash
			from poly_copy_trade_fills f, conn
			where exists (select 1 from ctl) and conn.mode is not null
				and f.billing_account_id = ${accountId} and f.algorithm_id = ${algorithmId}
				and f.mode = conn.mode
				and f.observed_at >= date_trunc('minute', now()) - make_interval(mins => ${windowMinutes}::int)
				and f.observed_at < date_trunc('minute', now())
				and f.order_id is not null
		), scan as (
			select d.id, d.outcome, d.reason, d.decided_at
			from poly_copy_trade_decisions d
			where exists (select 1 from ctl)
				and d.billing_account_id = ${accountId} and d.algorithm_id = ${algorithmId}
				and d.decided_at >= date_trunc('minute', now()) - make_interval(mins => ${windowMinutes}::int)
				and d.decided_at < date_trunc('minute', now())
			order by d.decided_at desc, d.id desc
			limit ${cap + 1}
		), ranked as (
			select outcome, reason, decided_at,
				row_number() over (order by decided_at desc, id desc) as rn
			from scan
		), dec as (
			select outcome, reason, (count(*) filter (where rn <= ${cap}::bigint))::int as n
			from ranked group by outcome, reason
		)
		select t.read_at, t.win_from, t.win_to, acct.is_owner,
			(select to_jsonb(ctl) from ctl) as control,
			conn.mode,
			ord.placed, ord.taker, ord.unproven, ord.hashed, ord.distinct_hashes, ord.config_hash,
			coalesce((select json_agg(json_build_object('outcome', outcome, 'reason', reason, 'n', n)) from dec), '[]'::json) as decisions,
			(select count(*) from scan)::int as decisions_scanned,
			(select min(decided_at) from ranked where rn <= ${cap}::bigint) as decisions_oldest,
			round(extract(epoch from clock_timestamp() - statement_timestamp()) * 1000)::int as server_ms
		from t, acct, conn, ord`;
}

export function makerStatusAccountReadHandler(
	deps: MakerStatusDeps,
): AccountReadHandler<PolyMakerStatusQuery, PolyMakerStatus> {
	return async (tx, input, accountId) => {
		const startedAt = performance.now();
		const timings: MakerStatusTimings = { readMs: 0, statementMs: 0 };
		timingsByInput.set(input, timings);
		try {
			await tx.execute(
				sql.raw(
					`SET LOCAL statement_timeout = ${MAKER_STATUS_STATEMENT_TIMEOUT_MS}`,
				),
			);
			const statementStartedAt = performance.now();
			let rows: StatusRow[];
			try {
				rows = rowsOf<StatusRow>(
					await tx.execute(
						makerStatusStatement({
							accountId,
							environment: deps.environment,
							windowMinutes: input.window_minutes,
						}),
					),
				);
			} finally {
				timings.statementMs = Math.round(
					performance.now() - statementStartedAt,
				);
			}
			const row = rows[0];
			if (!row) throw new Error("maker_status_no_row");
			timings.serverMs = Number(row.server_ms);
			return mapStatusRow(row, accountId);
		} finally {
			timings.readMs = Math.round(performance.now() - startedAt);
		}
	};
}

/** Pure mapping of the statement's one row to the response body. */
function mapStatusRow(row: StatusRow, accountId: string): PolyMakerStatus {
	const readAtMs = new Date(row.read_at).getTime();
	if (!Number.isFinite(readAtMs)) throw new Error("database_time_unavailable");
	const readAt = new Date(readAtMs).toISOString();
	const window = {
		from: new Date(row.win_from).toISOString(),
		to: new Date(row.win_to).toISOString(),
	};
	const asOf = { as_of: readAt };
	const errors: PolyMakerStatusError[] = [];
	const fail = (source: PolyMakerStatusError["source"], code: string) =>
		errors.push({ source, code });

	const status: PolyMakerStatus = {
		schema: "poly.maker-status.v1",
		window,
		read_at: readAt,
		account: {
			billing_account_id: accountId,
			access: row.is_owner ? "owner" : "delegated",
			...asOf,
		},
		mode: null,
		algorithm: null,
		quoting_now: null,
		orders: null,
		net_pnl_read: null,
		slate: null,
		decisions: null,
		errors,
	};

	const raw = row.control;
	if (!raw) {
		status.algorithm = {
			id: MARKET_MAKER_ALGORITHM_ID,
			config_hash: null,
			config_hash_basis: null,
			control_state: "absent",
			control_revision: null,
			control_updated_at: null,
			observed_revision: null,
			build_sha: null,
			stop_status: null,
			observed_at: null,
			...asOf,
		};
		// Nothing else was scanned for an account with no maker control; the other blocks stay null.
		fail("algorithm", "no_maker_control");
		return status;
	}

	const mapped = mapMakerControlRow(raw, Date.now());
	const obs = mapped.observation;
	status.algorithm = {
		id: mapped.algorithmId,
		config_hash: null,
		config_hash_basis: null,
		control_state:
			mapped.desiredEnabled === true
				? "enabled"
				: mapped.desiredEnabled === false
					? "disabled"
					: "unknown",
		control_revision: mapped.revision,
		control_updated_at: raw.updated_at
			? new Date(raw.updated_at).toISOString()
			: null,
		observed_revision: obs?.observedRevision ?? null,
		build_sha: obs?.buildSha ?? null,
		stop_status: obs?.status ?? null,
		observed_at: obs?.observedAt ?? null,
		...asOf,
	};
	status.slate = {
		value: obs?.slate ?? null,
		observed_at: obs?.observedAt ?? null,
		...asOf,
	};

	const mode = row.mode === "live" || row.mode === "paper" ? row.mode : null;
	if (mode) {
		status.mode = {
			value: mode,
			source: "poly_wallet_connections.kind",
			...asOf,
		};
		status.net_pnl_read = {
			path: "/api/v1/poly/account/algorithm-net-pnl",
			billing_account_id: accountId,
			mode,
			window_start: window.from,
			window_end: window.to,
		};
		const placed = Number(row.placed);
		status.orders = {
			placed,
			taker: Number(row.taker),
			unproven: Number(row.unproven),
			...asOf,
		};
		status.quoting_now = {
			value: placed > 0,
			basis: "orders_placed_in_window",
			...asOf,
		};
		const basis: ConfigHashBasis =
			placed === 0
				? "no_order_in_window"
				: Number(row.hashed) < placed
					? "unstamped_rows"
					: Number(row.distinct_hashes) > 1
						? "several_configs"
						: "orders_in_window";
		status.algorithm.config_hash =
			basis === "orders_in_window" ? row.config_hash : null;
		status.algorithm.config_hash_basis = basis;
	} else {
		// NULL_MODE_IS_NOT_ZERO: the statement read no orders without a mode.
		fail("mode", "mode_unavailable");
		fail("orders", "no_mode");
	}

	const cap = MAKER_STATUS_DECISIONS_SCAN_CAP;
	let place = 0;
	let skip = 0;
	const skips: { reason: string | null; n: number }[] = [];
	for (const d of row.decisions ?? []) {
		const n = Number(d.n);
		if (d.outcome === "placed") place += n;
		else if (d.outcome === "skipped" && n > 0) {
			skip += n;
			skips.push({ reason: d.reason, n });
		}
	}
	skips.sort(
		(a, b) =>
			b.n - a.n || String(a.reason ?? "").localeCompare(String(b.reason ?? "")),
	);
	const complete = Number(row.decisions_scanned) <= cap;
	status.decisions = {
		place_decided: place,
		skip_decided: skip,
		top_skip_reasons: skips.slice(0, POLY_MAKER_STATUS_TOP_SKIP_REASONS),
		complete,
		scanned_since:
			!complete && row.decisions_oldest
				? new Date(row.decisions_oldest).toISOString()
				: null,
		...asOf,
	};
	return status;
}

/**
 * Counts, flags and timings only; no account data. The timings are emitted on failed reads too,
 * and are absent on a cache hit (no statement ran).
 */
export function makerStatusExtra(context: {
	status: AccountReadStatus;
	input?: PolyMakerStatusQuery | null;
	data: PolyMakerStatus | null;
}): Record<string, unknown> {
	const timings = context.input ? timingsByInput.get(context.input) : undefined;
	const timingFields = timings
		? {
				readMs: timings.readMs,
				statementMs: timings.statementMs,
				...(timings.serverMs !== undefined
					? { serverMs: timings.serverMs }
					: {}),
			}
		: {};
	const data = context.data;
	if (context.status !== "ok" || !data) return timingFields;
	return {
		quotingNow: data.quoting_now?.value ?? null,
		errorsCount: data.errors.length,
		controlState: data.algorithm?.control_state ?? null,
		mode: data.mode?.value ?? null,
		...timingFields,
	};
}

const MINUTE_MS = 60_000;
const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 256;
const cacheEntries = new Map<string, { at: number; data: PolyMakerStatus }>();

/**
 * 60 s cache per (account, minute, window length), consulted by the executor only after
 * `authorize()` allowed (AUTHORIZE_BEFORE_CACHE: both hooks take an access). The stored value
 * is the account's status; `account.access` is re-derived for the reader, never copied
 * from another principal.
 */
export function makerStatusCache(now: () => number = Date.now) {
	const keyOf = (input: PolyMakerStatusQuery) =>
		`${input.billing_account_id}|${Math.floor(now() / MINUTE_MS)}|${input.window_minutes}`;
	return {
		lookup: async (
			input: PolyMakerStatusQuery,
			access: { accessKind: "owner" | "delegated" },
		): Promise<PolyMakerStatus | null> => {
			const hit = cacheEntries.get(keyOf(input));
			if (!hit || now() - hit.at >= CACHE_TTL_MS) return null;
			return hit.data.account
				? {
						...hit.data,
						account: { ...hit.data.account, access: access.accessKind },
					}
				: hit.data;
		},
		store: async (
			input: PolyMakerStatusQuery,
			_access: { accessKind: "owner" | "delegated" },
			data: PolyMakerStatus,
		): Promise<void> => {
			// A read with a failed source is not cached, so a one-off timeout is not served for a minute.
			if (data.errors.length > 0) return;
			if (cacheEntries.size >= CACHE_MAX_ENTRIES) {
				const oldest = cacheEntries.keys().next().value;
				if (oldest !== undefined) cacheEntries.delete(oldest);
			}
			cacheEntries.set(keyOf(input), { at: now(), data });
		},
	};
}
