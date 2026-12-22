// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/capability-plane/maker-status-handler`
 * Purpose: App-local binding for `poly.account.maker-status.v1` (task.1791071233, Amendment 1):
 *   one maker account's status in one fixed schema, from five cheap sources in one tenant
 *   transaction, each inside its server-side time budget.
 * Scope: Orchestration of five reads. No authorization, no HTTP, no container.
 * Invariants:
 *   - ACCOUNT_IS_EXPLICIT: every query filters on the account the executor authorized.
 *   - SAVEPOINT_PER_SOURCE: each source runs in its own savepoint and sets its own
 *     `SET LOCAL statement_timeout` first, because that setting outlives a savepoint release.
 *     A failed or timed-out source rolls back to its savepoint; its block is null and
 *     `errors[]` names it. The other blocks stay (NO_FABRICATED_VALUES).
 *   - BUDGETS: account 50 ms, algorithm 100, mode 50, orders 300, decisions 700.
 *   - QUOTING_IS_ORDERS: `quoting_now` is true only when `orders.placed` in the window is > 0.
 *   - ORDERS_PREDICATES_ARE_THE_NET_READ_ONES: account, algorithm, mode, `observed_at` in the
 *     window, `order_id IS NOT NULL`; `taker` and `unproven` as in `algorithm-net-pnl-read.ts`.
 *   - NULL_HASH_IS_NEVER_SKIPPED: `config_hash` is set only when every order row has the same
 *     non-null hash.
 *   - NO_NET_NUMBERS: settled net, fills and open cost are named by `net_pnl_read`, not computed.
 *   - SOURCE_MS_OFF_THE_BODY: per-source timings go to the terminal event through a side channel
 *     keyed by the validated input object; the response body never carries them.
 *   - WINDOW_FROM_DB_TIME: `read_at` is the transaction's database time; window `to` is that
 *     time rounded down to the minute.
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

import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";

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

export const MAKER_STATUS_SOURCE_BUDGET_MS = {
	account: 50,
	algorithm: 100,
	mode: 50,
	orders: 300,
	decisions: 700,
} as const;
export const MAKER_STATUS_DECISIONS_SCAN_CAP = 20_000;

type SourceName = keyof typeof MAKER_STATUS_SOURCE_BUDGET_MS;
export type MakerStatusSourceMs = Record<SourceName, number>;

const MINUTE_MS = 60_000;

/** Per-source timings, read by the terminal event's `extra` through the validated input object. */
const sourceMsByInput = new WeakMap<object, MakerStatusSourceMs>();

type Sourced<T> = { ok: true; value: T } | { ok: false };

/** One source in its own savepoint with its own timeout; a failure never escapes. */
async function inSavepoint<T>(
	tx: AgentGrantTransaction,
	timings: MakerStatusSourceMs,
	name: SourceName,
	fn: (sp: AgentGrantTransaction) => Promise<T>,
): Promise<Sourced<T>> {
	const startedAt = performance.now();
	try {
		const value = await tx.transaction(async (sp) => {
			await sp.execute(
				sql.raw(
					`SET LOCAL statement_timeout = ${MAKER_STATUS_SOURCE_BUDGET_MS[name]}`,
				),
			);
			return fn(sp);
		});
		return { ok: true, value };
	} catch {
		return { ok: false };
	} finally {
		timings[name] = Math.round(performance.now() - startedAt);
	}
}

const rowsOf = <T>(result: unknown): T[] => result as unknown as T[];

type ConfigHashBasis = NonNullable<
	NonNullable<PolyMakerStatus["algorithm"]>["config_hash_basis"]
>;

export function makerStatusAccountReadHandler(
	deps: MakerStatusDeps,
): AccountReadHandler<PolyMakerStatusQuery, PolyMakerStatus> {
	return async (tx, input, accountId) => {
		const timings: MakerStatusSourceMs = {
			account: 0,
			algorithm: 0,
			mode: 0,
			orders: 0,
			decisions: 0,
		};
		sourceMsByInput.set(input, timings);
		// The transaction's database time (fixed for the transaction), so `read_at` is not a pod clock.
		const [clock] = rowsOf<{ t: string | Date }>(
			await tx.execute(sql`select now() as t`),
		);
		const readAtMs = new Date(clock?.t ?? Number.NaN).getTime();
		if (!Number.isFinite(readAtMs))
			throw new Error("database_time_unavailable");
		const readAt = new Date(readAtMs).toISOString();
		const toMs = Math.floor(readAtMs / MINUTE_MS) * MINUTE_MS;
		const window = {
			from: new Date(toMs - input.window_minutes * MINUTE_MS).toISOString(),
			to: new Date(toMs).toISOString(),
		};
		const asOf = { as_of: readAt };
		const errors: PolyMakerStatusError[] = [];
		const fail = (source: PolyMakerStatusError["source"], code: string) =>
			errors.push({ source, code });

		const status: PolyMakerStatus = {
			schema: "poly.maker-status.v1",
			window,
			read_at: readAt,
			account: null,
			mode: null,
			algorithm: null,
			quoting_now: null,
			orders: null,
			net_pnl_read: null,
			slate: null,
			decisions: null,
			errors,
		};

		// account: owner or delegated, from the tenant context the executor already set.
		const owned = await inSavepoint(tx, timings, "account", async (sp) =>
			rowsOf<{ one: number }>(
				await sp.execute(
					sql`select 1 as one from billing_accounts where id = ${accountId} and owner_user_id = current_setting('app.current_user_id', true) limit 1`,
				),
			),
		);
		if (owned.ok) {
			status.account = {
				billing_account_id: accountId,
				access: owned.value.length > 0 ? "owner" : "delegated",
				...asOf,
			};
		} else fail("account", "source_failed");

		// algorithm + slate: the maker control row and its observation, mapped by the inventory's own function.
		const control = await inSavepoint(tx, timings, "algorithm", async (sp) =>
			rowsOf<RawMakerControlRow & { control_updated_at: string | Date }>(
				await sp.execute(
					sql`select c.*, c.updated_at as control_updated_at, o.observed_revision, o.leader_epoch, o.build_sha, o.planner_digest, o.stop_status, o.observed_at, o.slate from poly_algorithm_controls c left join poly_algorithm_observations o on o.billing_account_id = c.billing_account_id and o.environment = c.environment and o.algorithm_id = c.algorithm_id where c.billing_account_id = ${accountId} and c.environment = ${deps.environment} and c.algorithm_id = ${MARKET_MAKER_ALGORITHM_ID} limit 1`,
				),
			),
		);
		let controlAbsent = false;
		if (control.ok) {
			const raw = control.value[0];
			if (!raw) {
				controlAbsent = true;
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
				fail("algorithm", "no_maker_control");
			} else {
				const row = mapMakerControlRow(raw, Date.now());
				const obs = row.observation;
				status.algorithm = {
					id: row.algorithmId,
					config_hash: null,
					config_hash_basis: null,
					control_state:
						row.desiredEnabled === true
							? "enabled"
							: row.desiredEnabled === false
								? "disabled"
								: "unknown",
					control_revision: row.revision,
					control_updated_at: raw.control_updated_at
						? new Date(raw.control_updated_at).toISOString()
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
			}
		} else {
			fail("algorithm", "source_failed");
		}

		if (controlAbsent) {
			// Nothing else is read for an account with no maker control; the blocks stay null with the entry above.
			return status;
		}

		// mode: the active connection; live wins when both are active.
		const connections = await inSavepoint(tx, timings, "mode", async (sp) =>
			rowsOf<{ kind: string }>(
				await sp.execute(
					sql`select kind from poly_wallet_connections where billing_account_id = ${accountId} and revoked_at is null`,
				),
			),
		);
		let mode: "paper" | "live" | null = null;
		if (connections.ok) {
			const kinds = connections.value.map((r) => r.kind);
			if (kinds.some((k) => k !== "paper")) mode = "live";
			else if (kinds.length > 0) mode = "paper";
		}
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
		} else fail("mode", "mode_unavailable");

		// orders + config_hash: one aggregate with the net read's own `orders` predicates.
		if (mode) {
			const agg = await inSavepoint(tx, timings, "orders", async (sp) =>
				rowsOf<{
					placed: number | string;
					taker: number | string;
					unproven: number | string;
					hashed: number | string;
					distinct_hashes: number | string;
					config_hash: string | null;
				}>(
					await sp.execute(
						sql`select count(*)::int as placed,
							count(*) filter (where attributes->>'post_only' = 'false')::int as taker,
							count(*) filter (where attributes->>'post_only' is null or attributes->>'post_only' not in ('true', 'false'))::int as unproven,
							count(config_hash)::int as hashed,
							count(distinct config_hash)::int as distinct_hashes,
							min(config_hash) as config_hash
						from poly_copy_trade_fills
						where billing_account_id = ${accountId}
							and algorithm_id = ${MARKET_MAKER_ALGORITHM_ID}
							and mode = ${mode}
							and observed_at >= ${window.from}::timestamptz and observed_at < ${window.to}::timestamptz
							and order_id is not null`,
					),
				),
			);
			const r = agg.ok ? agg.value[0] : undefined;
			if (r) {
				const placed = Number(r.placed);
				status.orders = {
					placed,
					taker: Number(r.taker),
					unproven: Number(r.unproven),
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
						: Number(r.hashed) < placed
							? "unstamped_rows"
							: Number(r.distinct_hashes) > 1
								? "several_configs"
								: "orders_in_window";
				if (status.algorithm) {
					status.algorithm.config_hash =
						basis === "orders_in_window" ? r.config_hash : null;
					status.algorithm.config_hash_basis = basis;
				}
			} else fail("orders", "source_failed");
		} else {
			fail("orders", "no_mode");
		}

		// decisions: newest-first capped scan on the tape index, then GROUP BY.
		const cap = MAKER_STATUS_DECISIONS_SCAN_CAP;
		const decisions = await inSavepoint(tx, timings, "decisions", async (sp) =>
			rowsOf<{
				outcome: string;
				reason: string | null;
				n: number | string;
				scanned: number | string;
				oldest: string | Date | null;
			}>(
				await sp.execute(
					sql`with scan as (
							select id, outcome, reason, decided_at from poly_copy_trade_decisions
							where billing_account_id = ${accountId} and algorithm_id = ${MARKET_MAKER_ALGORITHM_ID}
								and decided_at >= ${window.from}::timestamptz and decided_at < ${window.to}::timestamptz
							order by decided_at desc, id desc
							limit ${cap + 1}
						), ranked as (
							select outcome, reason, decided_at, row_number() over (order by decided_at desc, id desc) as rn from scan
						)
						select outcome, reason,
							count(*) filter (where rn <= ${cap})::int as n,
							(select count(*) from scan)::int as scanned,
							(select min(decided_at) from ranked where rn <= ${cap}) as oldest
						from ranked group by outcome, reason`,
				),
			),
		);
		if (decisions.ok) {
			let place = 0;
			let skip = 0;
			const skips: { reason: string | null; n: number }[] = [];
			for (const row of decisions.value) {
				const n = Number(row.n);
				if (row.outcome === "placed") place += n;
				else if (row.outcome === "skipped" && n > 0) {
					skip += n;
					skips.push({ reason: row.reason, n });
				}
			}
			skips.sort(
				(a, b) =>
					b.n - a.n ||
					String(a.reason ?? "").localeCompare(String(b.reason ?? "")),
			);
			const first = decisions.value[0];
			const complete = !first || Number(first.scanned) <= cap;
			status.decisions = {
				place_decided: place,
				skip_decided: skip,
				top_skip_reasons: skips.slice(0, POLY_MAKER_STATUS_TOP_SKIP_REASONS),
				complete,
				scanned_since:
					!complete && first?.oldest
						? new Date(first.oldest).toISOString()
						: null,
				...asOf,
			};
		} else fail("decisions", "source_failed");

		return status;
	};
}

/** Counts, flags and per-source milliseconds only; no account data. */
export function makerStatusExtra(context: {
	status: AccountReadStatus;
	input?: PolyMakerStatusQuery | null;
	data: PolyMakerStatus | null;
}): Record<string, unknown> {
	const data = context.data;
	if (context.status !== "ok" || !data) return {};
	const sourceMs = context.input
		? sourceMsByInput.get(context.input)
		: undefined;
	return {
		quotingNow: data.quoting_now?.value ?? null,
		errorsCount: data.errors.length,
		controlState: data.algorithm?.control_state ?? null,
		mode: data.mode?.value ?? null,
		// Absent on a cache hit: no source ran.
		...(sourceMs ? { sourceMs: { ...sourceMs } } : {}),
	};
}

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
