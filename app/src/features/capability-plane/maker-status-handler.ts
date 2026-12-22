// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/capability-plane/maker-status-handler`
 * Purpose: App-local binding for `poly.account.maker-status.v1` (task.1791071233): one maker
 *   account's status in one fixed schema, from four sources in one tenant transaction.
 * Scope: Orchestration of four reads. The inventory handler and the net P&L read are injected;
 *   no authorization, no HTTP, no container.
 * Invariants:
 *   - ACCOUNT_IS_EXPLICIT: every query filters on the account the executor authorized.
 *   - SAVEPOINT_PER_SOURCE: each source runs in its own savepoint and sets its own
 *     `SET LOCAL statement_timeout` first, because that setting outlives a savepoint release.
 *     A failed or timed-out source rolls back to its savepoint; its block is null and
 *     `errors[]` names it. The other blocks stay (NO_FABRICATED_VALUES).
 *   - QUOTING_IS_ORDERS: `quoting_now` is true only when `orders.placed` in the window is > 0.
 *   - COPY_ROWS_IGNORED: only the maker row (`market-maker:*`, the maker algorithm id) of the
 *     inventory is read; copy-target rows are dropped.
 *   - WINDOW_FROM_DB_TIME: `read_at` is the transaction's database time; window `to` is that
 *     time rounded down to the minute.
 * Side-effects: DB reads only.
 * Links: work/items/task.1791071233
 * @public
 */

import {
	MARKET_MAKER_ALGORITHM_ID,
	POLY_MAKER_STATUS_TOP_SKIP_REASONS,
	type PolyAccountAlgorithmNetPnlResponse,
	type PolyMakerStatus,
	type PolyMakerStatusError,
	type PolyMakerStatusQuery,
	type polyAccountReadAlgorithmsOperation,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import type { z } from "zod";

import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";
import { getAlgorithmNetPnlForAccount } from "@/features/wallet-analysis/server/algorithm-net-pnl-read";

import type {
	AccountReadHandler,
	AccountReadStatus,
} from "./execute-account-read";

type InventoryOutput = z.infer<
	typeof polyAccountReadAlgorithmsOperation.output
>;
type NetPnlRead = (
	tx: AgentGrantTransaction,
	accountId: string,
	query: {
		algorithm_id: string;
		mode: "live" | "paper";
		window_start: string;
		window_end: string;
	},
) => Promise<PolyAccountAlgorithmNetPnlResponse>;

export type MakerStatusDeps = {
	/** Deploy environment the inventory reads controls for. */
	environment: string;
	/** `algorithmInventoryHandler(binding, environment)`, built by the transport. */
	inventory: AccountReadHandler<unknown, InventoryOutput>;
	/** Defaults to `getAlgorithmNetPnlForAccount`; injected by tests. */
	readNetPnl?: NetPnlRead;
};

const SOURCE_TIMEOUT_MS = 1_000;
const NET_PNL_TIMEOUT_MS = 5_000;
const MINUTE_MS = 60_000;

type Sourced<T> = { ok: true; value: T } | { ok: false };

/** One source in its own savepoint with its own timeout; a failure never escapes. */
async function inSavepoint<T>(
	tx: AgentGrantTransaction,
	timeoutMs: number,
	fn: (sp: AgentGrantTransaction) => Promise<T>,
): Promise<Sourced<T>> {
	try {
		const value = await tx.transaction(async (sp) => {
			await sp.execute(sql.raw(`SET LOCAL statement_timeout = ${timeoutMs}`));
			return fn(sp);
		});
		return { ok: true, value };
	} catch {
		return { ok: false };
	}
}

const rowsOf = <T>(result: unknown): T[] => result as unknown as T[];
const iso = (value: string | Date): string => new Date(value).toISOString();

export function makerStatusAccountReadHandler(
	deps: MakerStatusDeps,
): AccountReadHandler<PolyMakerStatusQuery, PolyMakerStatus> {
	const readNetPnl: NetPnlRead =
		deps.readNetPnl ?? getAlgorithmNetPnlForAccount;
	return async (tx, input, accountId) => {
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
			fills: null,
			open: null,
			settled: null,
			slate: null,
			decisions: null,
			errors,
		};

		// account: owner or delegated, from the tenant context the executor already set.
		const owned = await inSavepoint(tx, SOURCE_TIMEOUT_MS, async (sp) =>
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

		// algorithm + slate: the inventory, filtered to the maker row, plus the control's updated_at.
		const inventory = await inSavepoint(tx, SOURCE_TIMEOUT_MS, async (sp) => {
			const out = await deps.inventory(sp, {}, accountId);
			if (!out) throw new Error("inventory_null");
			const [control] = rowsOf<{ updated_at: string | Date }>(
				await sp.execute(
					sql`select updated_at from poly_algorithm_controls where billing_account_id = ${accountId} and environment = ${deps.environment} and algorithm_id = ${MARKET_MAKER_ALGORITHM_ID}`,
				),
			);
			return { out, updatedAt: control?.updated_at ?? null };
		});
		let controlAbsent = false;
		let configHashBasis: "lineage" | "no_order_in_window" | "unavailable" =
			"unavailable";
		if (inventory.ok) {
			const row = inventory.value.out.algorithms.find(
				(a) =>
					a.algorithmId === MARKET_MAKER_ALGORITHM_ID &&
					a.assignmentId.startsWith("market-maker:"),
			);
			if (!row) {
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
				const obs = row.observation;
				status.algorithm = {
					id: row.algorithmId,
					config_hash: null,
					config_hash_basis: "unavailable",
					control_state:
						row.desiredEnabled === true
							? "enabled"
							: row.desiredEnabled === false
								? "disabled"
								: "unknown",
					control_revision: row.revision,
					control_updated_at: inventory.value.updatedAt
						? iso(inventory.value.updatedAt)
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
		const connections = await inSavepoint(tx, SOURCE_TIMEOUT_MS, async (sp) =>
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
		} else fail("mode", "mode_unavailable");

		// orders, fills, open, settled, config_hash: the net P&L read, which needs the mode.
		if (mode) {
			const net = await inSavepoint(tx, NET_PNL_TIMEOUT_MS, (sp) =>
				readNetPnl(sp, accountId, {
					algorithm_id: MARKET_MAKER_ALGORITHM_ID,
					mode,
					window_start: window.from,
					window_end: window.to,
				}),
			);
			if (net.ok) {
				const r = net.value;
				const placed = r.orders.placed;
				// NO_FABRICATED_VALUES: no activity block means the filled count is unknown, not 0.
				if (!r.activity) fail("net_pnl", "activity_unavailable");
				status.orders = {
					placed,
					filled: r.activity ? r.activity.filled_orders : null,
					taker: r.orders.taker,
					unproven: r.orders.unproven,
					...asOf,
				};
				status.quoting_now = {
					value: placed > 0,
					basis: "orders_placed_in_window",
					...asOf,
				};
				status.fills = {
					count: r.settled.fills,
					cost_usdc: r.settled.buy_cost_usdc,
					basis: "settled_markets",
					...asOf,
				};
				status.open = {
					markets: r.open.markets,
					cost_usdc: r.open.cost_usdc,
					...asOf,
				};
				status.settled = {
					markets: r.settled.markets,
					net_pnl_usdc: r.settled.net_pnl_usdc,
					cost_usdc: r.settled.buy_cost_usdc,
					lookback_complete: r.settled.lookback_complete,
					...asOf,
				};
				const hash = r.lineage?.config_hash ?? null;
				configHashBasis =
					hash !== null
						? "lineage"
						: placed === 0
							? "no_order_in_window"
							: "unavailable";
				if (status.algorithm) {
					status.algorithm.config_hash = hash;
					status.algorithm.config_hash_basis = configHashBasis;
				}
			} else fail("net_pnl", "source_failed");
		} else {
			fail("net_pnl", "no_mode");
		}

		// decisions: one GROUP BY on the account/algorithm tape index.
		const decisions = await inSavepoint(tx, SOURCE_TIMEOUT_MS, async (sp) =>
			rowsOf<{ outcome: string; reason: string | null; n: number | string }>(
				await sp.execute(
					sql`select outcome, reason, count(*)::int as n from poly_copy_trade_decisions where billing_account_id = ${accountId} and algorithm_id = ${MARKET_MAKER_ALGORITHM_ID} and decided_at >= ${window.from}::timestamptz and decided_at < ${window.to}::timestamptz group by outcome, reason`,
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
				else if (row.outcome === "skipped") {
					skip += n;
					skips.push({ reason: row.reason, n });
				}
			}
			skips.sort(
				(a, b) =>
					b.n - a.n ||
					String(a.reason ?? "").localeCompare(String(b.reason ?? "")),
			);
			status.decisions = {
				place_decided: place,
				skip_decided: skip,
				top_skip_reasons: skips.slice(0, POLY_MAKER_STATUS_TOP_SKIP_REASONS),
				...asOf,
			};
		} else fail("decisions", "source_failed");

		return status;
	};
}

/** Counts and flags only; no account data. */
export function makerStatusExtra(context: {
	status: AccountReadStatus;
	data: PolyMakerStatus | null;
}): Record<string, unknown> {
	const data = context.data;
	if (context.status !== "ok" || !data) return {};
	return {
		quotingNow: data.quoting_now?.value ?? null,
		errorsCount: data.errors.length,
		controlState: data.algorithm?.control_state ?? null,
		mode: data.mode?.value ?? null,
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
