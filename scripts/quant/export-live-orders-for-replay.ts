#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * CLI + pure library: `scripts/quant/export-live-orders-for-replay.ts`
 * Purpose: Read-only live-order JSONL builder for `sidecars/paper-trader/replay_tape.py
 *   --live-orders-jsonl` (bug.5351 Step 1, `paper-venue-parity`).
 * Joins saved facts from:
 *   - `poly.account.maker-order-lifecycle.v1` (placed orders)
 *   - `poly.account.own-trades.v1` (per-trade executions & completeness)
 *   - historical per-order / time-windowed entry-journal records (`planner_digest` +
 *     resolved `entry_config_hash`, matching `algorithm-net-pnl-read.ts:203,374`)
 *   - optional book-delta `-size` cancel anchors and tape window coverage
 * Invariants:
 *   - NEVER_DECISION_CONFIG_HASH: never substitutes `decision_config_hash` for resolved
 *     entry `config_hash` (`bug.5187`).
 *   - NEVER_CURRENT_OBSERVATION_DIGEST: refuses `scope: "observation"` or unbounded
 *     entry-journal rows so historical orders are never stamped with the current
 *     observation's `planner_digest` (`poly_algorithm_observations`).
 *   - COVERAGE_DENOMINATOR_PRESERVED: every lifecycle order appears in output (excluded
 *     rows carry explicit `exclusion_reason` and NULL unknown values, never zero).
 */

// biome-ignore-all lint/suspicious/noConsole: CLI script
// biome-ignore-all lint/style/noProcessEnv: CLI entrypoint

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export type LiveReplayExclusionReason =
	| "no_tape"
	| "tape_gap"
	| "no_receipt_times"
	| "cancel_unanchored"
	| "open_at_end"
	| "fill_incomplete"
	| "version_unjournaled";

export interface LifecycleOrderInput {
	readonly order_id: string;
	readonly client_order_id?: string | null;
	readonly condition_id: string | null;
	readonly token_id: string | null;
	readonly side: "BUY" | "SELL" | null;
	readonly limit_price: number | null;
	readonly size_shares: number | null;
	readonly ledger_filled_shares: number | null;
	readonly placement: string | null;
	readonly status: string;
	readonly observed_at: string;
	readonly updated_at?: string | null;
	readonly algorithm_id: string | null;
	/** Explicitly forbidden as a substitute for resolved entry `config_hash` (bug.5187). */
	readonly decision_config_hash?: string | null;
	/** Optional resolved entry config hash from `poly_copy_trade_fills.attributes->>'entry_config_hash'`. */
	readonly entry_config_hash?: string | null;
	/** Optional planner digest from `poly.account.maker-order-lifecycle.v1` (bug.5351). */
	readonly planner_digest?: string | null;
	/** Optional identity-verified venue cancel acknowledgement ISO timestamp. */
	readonly cancel_ack_at?: string | null;
}

export interface OwnTradeInput {
	readonly order_id: string;
	readonly price: number;
	readonly shares: number;
	readonly fee_usdc: number | null;
	readonly order_complete: boolean;
	readonly match_time?: string | null;
}

export interface ExportLiveFillRecord {
	readonly ts_ms: number | null;
	readonly qty: number;
	readonly price: number;
	readonly fee_usdc: number | null;
}

/**
 * Historical lineage record anchored either to one `order_id` or to a bounded
 * `(condition_id, entry_config_hash)` interval `[valid_from_ms, valid_to_ms]`.
 * Rows marked `scope: "observation"` or lacking temporal bounds are refused.
 */
export interface EntryJournalLineageInput {
	readonly order_id?: string | null;
	readonly condition_id?: string | null;
	readonly algorithm_id: string;
	readonly planner_digest: string;
	readonly entry_config_hash: string;
	readonly valid_from_ms?: number | null;
	readonly valid_to_ms?: number | null;
	readonly scope?: "order" | "window" | "observation";
}

export interface CancelAnchorInput {
	readonly order_id: string;
	readonly cancel_ms: number;
}

export interface TapeWindowInput {
	readonly start_ms: number;
	readonly end_ms: number;
	readonly gap_windows?: ReadonlyArray<readonly [number, number]>;
}

export interface ExportLiveOrderRecord {
	readonly order_id: string;
	readonly client_order_id: string | null;
	readonly observed_at: string;
	readonly condition_id: string | null;
	readonly token_id: string | null;
	readonly side: "BUY" | "SELL" | null;
	readonly limit_price: number | null;
	readonly size_shares: number | null;
	readonly placed_ms: number | null;
	readonly cancel_ms: number | null;
	readonly cancel_source: "book_delta" | "venue_cancel_ack" | null;
	readonly algorithm_id: string | null;
	readonly planner_digest: string | null;
	readonly config_hash: string | null;
	readonly tape_id: string | null;
	readonly tape_gap_free: boolean;
	readonly live_filled_shares: number | null;
	readonly live_fill_count: number | null;
	readonly live_fee_usdc: number | null;
	readonly live_avg_price: number | null;
	readonly live_fills: readonly ExportLiveFillRecord[] | null;
	readonly live_markout_30s: number | null;
	readonly order_class: "take" | "rest";
	readonly exclusion_reason: LiveReplayExclusionReason | null;
}

export interface ExportSummary {
	readonly total: number;
	readonly replayable: number;
	readonly breakdown: Readonly<Record<string, number>>;
}

const SHARE_TOL = 1e-6;

function nonEmpty(value: string | null | undefined): string | null {
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: null;
}

function isFinitePositive(value: number | null | undefined): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isFiniteInt(value: number | null | undefined): value is number {
	return (
		typeof value === "number" &&
		Number.isFinite(value) &&
		Number.isInteger(value)
	);
}

function resolveLineage(
	order: LifecycleOrderInput,
	placedMs: number | null,
	explicitOrderHashes: ReadonlyMap<string, string>,
	entryJournal: readonly EntryJournalLineageInput[],
): {
	readonly algorithm_id: string | null;
	readonly planner_digest: string | null;
	readonly config_hash: string | null;
} {
	const alg = nonEmpty(order.algorithm_id);
	// Never read `order.decision_config_hash` (bug.5187).
	const orderHash = nonEmpty(order.entry_config_hash);
	const explicitHash = nonEmpty(explicitOrderHashes.get(order.order_id));
	if (
		orderHash !== null &&
		explicitHash !== null &&
		orderHash !== explicitHash
	) {
		return {
			algorithm_id: null,
			planner_digest: null,
			config_hash: null,
		};
	}
	const directEntryHash = orderHash ?? explicitHash;
	const directPlannerDigest = nonEmpty(order.planner_digest);

	const matched = entryJournal.filter((rec) => {
		if (rec.scope === "observation") return false;
		if (!nonEmpty(rec.planner_digest) || !nonEmpty(rec.entry_config_hash)) {
			return false;
		}
		if (alg !== null && nonEmpty(rec.algorithm_id) !== alg) return false;
		if (nonEmpty(rec.order_id) === order.order_id) {
			return true;
		}
		const cond = nonEmpty(order.condition_id)?.toLowerCase() ?? null;
		const recCond = nonEmpty(rec.condition_id)?.toLowerCase() ?? null;
		if (
			cond === null ||
			recCond === null ||
			cond !== recCond ||
			placedMs === null ||
			!isFiniteInt(rec.valid_from_ms) ||
			!isFiniteInt(rec.valid_to_ms) ||
			rec.valid_from_ms > rec.valid_to_ms
		) {
			return false;
		}
		return placedMs >= rec.valid_from_ms && placedMs <= rec.valid_to_ms;
	});

	if (matched.length === 0) {
		if (
			alg !== null &&
			directPlannerDigest !== null &&
			directEntryHash !== null
		) {
			return {
				algorithm_id: alg,
				planner_digest: directPlannerDigest,
				config_hash: directEntryHash,
			};
		}
		return {
			algorithm_id: null,
			planner_digest: null,
			config_hash: null,
		};
	}

	const uniqueTriples = new Set(
		matched.map(
			(m) =>
				`${m.algorithm_id}|${m.planner_digest.trim()}|${m.entry_config_hash.trim()}`,
		),
	);
	if (uniqueTriples.size !== 1) {
		// Ambiguous historical lineage across digests/hashes — never guess.
		return {
			algorithm_id: null,
			planner_digest: null,
			config_hash: null,
		};
	}
	const winner = matched[0];
	if (!winner) {
		return {
			algorithm_id: null,
			planner_digest: null,
			config_hash: null,
		};
	}
	const winnerHash = nonEmpty(winner.entry_config_hash);
	const winnerDigest = nonEmpty(winner.planner_digest);
	if (directEntryHash !== null && winnerHash !== directEntryHash) {
		// Conflicting entry_config_hash between order and journal — fail closed.
		return {
			algorithm_id: null,
			planner_digest: null,
			config_hash: null,
		};
	}
	if (directPlannerDigest !== null && winnerDigest !== directPlannerDigest) {
		// Conflicting planner_digest between order and journal — fail closed.
		return {
			algorithm_id: null,
			planner_digest: null,
			config_hash: null,
		};
	}
	return {
		algorithm_id: nonEmpty(winner.algorithm_id),
		planner_digest: winnerDigest,
		config_hash: winnerHash,
	};
}

const ZERO_FILL_ALLOWED_NULL_LEDGER_STATUSES = new Set([
	"canceled",
	"open",
	"pending",
]);

function summarizeOwnTrades(
	order: LifecycleOrderInput,
	trades: readonly OwnTradeInput[],
): {
	readonly incomplete: boolean;
	readonly filledShares: number | null;
	readonly fillCount: number | null;
	readonly feeUsdc: number | null;
	readonly avgPrice: number | null;
	readonly fills: readonly ExportLiveFillRecord[] | null;
} {
	const emptyUnknown = {
		incomplete: true,
		filledShares: null,
		fillCount: null,
		feeUsdc: null,
		avgPrice: null,
		fills: null,
	};
	const ledger = order.ledger_filled_shares;
	if (ledger === null) {
		if (
			trades.length === 0 &&
			ZERO_FILL_ALLOWED_NULL_LEDGER_STATUSES.has(order.status)
		) {
			return {
				incomplete: false,
				filledShares: 0,
				fillCount: 0,
				feeUsdc: 0,
				avgPrice: null,
				fills: [],
			};
		}
		return emptyUnknown;
	}
	if (!Number.isFinite(ledger) || ledger < 0) {
		return emptyUnknown;
	}
	if (ledger === 0) {
		if (trades.some((t) => t.shares > 0)) {
			return emptyUnknown;
		}
		return {
			incomplete: false,
			filledShares: 0,
			fillCount: 0,
			feeUsdc: 0,
			avgPrice: null,
			fills: [],
		};
	}
	if (trades.length === 0 || trades.some((t) => !t.order_complete)) {
		return emptyUnknown;
	}
	let sumShares = 0;
	let sumNotional = 0;
	let sumFees = 0;
	let feeUnknown = false;
	const fills: ExportLiveFillRecord[] = [];
	for (const t of trades) {
		if (
			!Number.isFinite(t.shares) ||
			t.shares < 0 ||
			!Number.isFinite(t.price) ||
			t.price <= 0
		) {
			return emptyUnknown;
		}
		sumShares += t.shares;
		sumNotional += t.shares * t.price;
		const parsedFee =
			t.fee_usdc !== null && Number.isFinite(t.fee_usdc) ? t.fee_usdc : null;
		if (parsedFee === null) {
			feeUnknown = true;
		} else {
			sumFees += parsedFee;
		}
		const matchMsRaw =
			typeof t.match_time === "string" ? Date.parse(t.match_time) : Number.NaN;
		fills.push({
			ts_ms: Number.isFinite(matchMsRaw) ? Math.floor(matchMsRaw) : null,
			qty: t.shares,
			price: t.price,
			fee_usdc: parsedFee,
		});
	}
	if (Math.abs(sumShares - ledger) > SHARE_TOL) {
		return emptyUnknown;
	}
	return {
		incomplete: false,
		filledShares: Math.round(sumShares * 1e8) / 1e8,
		fillCount: trades.length,
		feeUsdc: feeUnknown ? null : Math.round(sumFees * 1e6) / 1e6,
		avgPrice:
			sumShares > 0 ? Math.round((sumNotional / sumShares) * 1e8) / 1e8 : null,
		fills,
	};
}

function checkTapeWindow(
	tokenId: string | null,
	placedMs: number | null,
	cancelMs: number | null,
	tapeWindows: Readonly<Record<string, TapeWindowInput>> | undefined,
): {
	readonly reason: "no_tape" | "tape_gap" | null;
	readonly gapFree: boolean;
} {
	if (!tapeWindows) return { reason: null, gapFree: true };
	if (tokenId === null || placedMs === null) {
		return { reason: "no_tape", gapFree: false };
	}
	const win = tapeWindows[tokenId];
	if (!win) return { reason: "no_tape", gapFree: false };
	if (
		placedMs < win.start_ms ||
		placedMs > win.end_ms ||
		(cancelMs !== null && cancelMs > win.end_ms)
	) {
		return { reason: "no_tape", gapFree: false };
	}
	const endMs = cancelMs ?? win.end_ms;
	for (const [gapStart, gapEnd] of win.gap_windows ?? []) {
		if (placedMs <= gapEnd && endMs >= gapStart) {
			return { reason: "tape_gap", gapFree: false };
		}
	}
	return { reason: null, gapFree: true };
}

export function exportLiveOrdersForReplay(args: {
	readonly lifecycleOrders: readonly LifecycleOrderInput[];
	readonly ownTrades: readonly OwnTradeInput[];
	readonly entryJournal?: readonly EntryJournalLineageInput[];
	readonly orderEntryHashes?: Readonly<Record<string, string>>;
	readonly cancelAnchors?: readonly CancelAnchorInput[];
	readonly tapeWindows?: Readonly<Record<string, TapeWindowInput>>;
}): {
	readonly records: ExportLiveOrderRecord[];
	readonly summary: ExportSummary;
} {
	const seenIds = new Set<string>();
	const tradesByOrder = new Map<string, OwnTradeInput[]>();
	for (const t of args.ownTrades) {
		const list = tradesByOrder.get(t.order_id);
		if (list) list.push(t);
		else tradesByOrder.set(t.order_id, [t]);
	}
	const cancelByOrder = new Map<string, number>();
	for (const c of args.cancelAnchors ?? []) {
		if (isFiniteInt(c.cancel_ms)) cancelByOrder.set(c.order_id, c.cancel_ms);
	}
	const explicitHashes = new Map<string, string>(
		Object.entries(args.orderEntryHashes ?? {}),
	);
	const journal = args.entryJournal ?? [];
	const records: ExportLiveOrderRecord[] = [];
	const breakdown: Record<string, number> = {};

	for (const order of args.lifecycleOrders) {
		const oid = nonEmpty(order.order_id);
		if (!oid) throw new Error("lifecycle order missing order_id");
		if (seenIds.has(oid)) throw new Error(`duplicate order_id: ${oid}`);
		seenIds.add(oid);

		const cond = nonEmpty(order.condition_id);
		const tok = nonEmpty(order.token_id);
		const side =
			order.side === "BUY" || order.side === "SELL" ? order.side : null;
		const limitPrice = isFinitePositive(order.limit_price)
			? order.limit_price
			: null;
		const sizeShares = isFinitePositive(order.size_shares)
			? order.size_shares
			: null;
		const parsedPlaced = Date.parse(order.observed_at);
		const placedMs = Number.isFinite(parsedPlaced)
			? Math.floor(parsedPlaced)
			: null;
		const rawBookCancel = cancelByOrder.get(oid) ?? null;
		const rawAckStr = nonEmpty(order.cancel_ack_at);
		const parsedAck = rawAckStr !== null ? Date.parse(rawAckStr) : Number.NaN;
		const rawAckCancel = Number.isFinite(parsedAck)
			? Math.floor(parsedAck)
			: null;
		let cancelMs: number | null = null;
		let cancelSource: "book_delta" | "venue_cancel_ack" | null = null;
		if (
			rawBookCancel !== null &&
			placedMs !== null &&
			rawBookCancel >= placedMs
		) {
			cancelMs = rawBookCancel;
			cancelSource = "book_delta";
		} else if (
			rawAckCancel !== null &&
			placedMs !== null &&
			rawAckCancel >= placedMs
		) {
			cancelMs = rawAckCancel;
			cancelSource = "venue_cancel_ack";
		}

		const lineage = resolveLineage(order, placedMs, explicitHashes, journal);
		const trades = summarizeOwnTrades(order, tradesByOrder.get(oid) ?? []);
		const tape = checkTapeWindow(tok, placedMs, cancelMs, args.tapeWindows);

		let exclusionReason: LiveReplayExclusionReason | null = null;
		if (
			lineage.algorithm_id === null ||
			lineage.planner_digest === null ||
			lineage.config_hash === null
		) {
			exclusionReason = "version_unjournaled";
		} else if (!cond || !tok || side === null) {
			exclusionReason = "no_tape";
		} else if (
			placedMs === null ||
			limitPrice === null ||
			sizeShares === null
		) {
			exclusionReason = "no_receipt_times";
		} else if (
			order.status === "open" ||
			order.status === "partial" ||
			order.status === "pending"
		) {
			exclusionReason = "open_at_end";
		} else if (order.status === "error") {
			exclusionReason = "fill_incomplete";
		} else if (order.status === "canceled" && cancelMs === null) {
			exclusionReason = "cancel_unanchored";
		} else if (trades.incomplete) {
			exclusionReason = "fill_incomplete";
		} else if (tape.reason !== null) {
			exclusionReason = tape.reason;
		}

		const key = exclusionReason ?? "replayed";
		breakdown[key] = (breakdown[key] ?? 0) + 1;

		records.push({
			order_id: oid,
			client_order_id: nonEmpty(order.client_order_id),
			observed_at: order.observed_at,
			condition_id: cond,
			token_id: tok,
			side,
			limit_price: limitPrice,
			size_shares: sizeShares,
			placed_ms: placedMs,
			cancel_ms: cancelMs,
			cancel_source: cancelSource,
			algorithm_id: lineage.algorithm_id,
			planner_digest: lineage.planner_digest,
			config_hash: lineage.config_hash,
			tape_id: null,
			tape_gap_free: tape.gapFree,
			live_filled_shares: trades.filledShares,
			live_fill_count: trades.fillCount,
			live_fee_usdc: trades.feeUsdc,
			live_avg_price: trades.avgPrice,
			live_fills: trades.fills,
			live_markout_30s: null,
			order_class: order.placement === "market_fok" ? "take" : "rest",
			exclusion_reason: exclusionReason,
		});
	}

	return {
		records,
		summary: {
			total: records.length,
			replayable: breakdown.replayed ?? 0,
			breakdown,
		},
	};
}

function readJsonl<T>(filePath: string): T[] {
	return fs
		.readFileSync(path.resolve(filePath), "utf8")
		.split(/\r?\n/)
		.filter((line) => line.trim().length > 0)
		.map((line, idx) => {
			try {
				return JSON.parse(line) as T;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				throw new Error(`${filePath}:${idx + 1}: invalid JSON (${msg})`);
			}
		});
}

function parseCli(argv: readonly string[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i] ?? "";
		if (!flag.startsWith("--")) throw new Error(`unexpected arg: ${flag}`);
		const value = argv[++i];
		if (!value || value.startsWith("--")) {
			throw new Error(`missing value for ${flag}`);
		}
		out[flag] = value;
	}
	return out;
}

const FETCH_WINDOW_MAX_MS = 7 * 86_400_000;
const FETCH_USER_AGENT = "curl/8.7.1";

function splitWindows(
	sinceMs: number,
	untilMs: number,
): Array<{ readonly since: string; readonly until: string }> {
	const windows: Array<{ readonly since: string; readonly until: string }> = [];
	let cur = sinceMs;
	while (cur < untilMs) {
		const next = Math.min(cur + FETCH_WINDOW_MAX_MS, untilMs);
		windows.push({
			since: new Date(cur).toISOString(),
			until: new Date(next).toISOString(),
		});
		cur = next;
	}
	return windows;
}

async function fetchPagedEndpoint<T>(args: {
	readonly origin: string;
	readonly pathname: string;
	readonly params: Readonly<Record<string, string>>;
	readonly apiKey: string;
	readonly itemsKey: string;
}): Promise<T[]> {
	const base = args.origin.replace(/\/+$/, "");
	const rows: T[] = [];
	let cursor: string | null = null;
	for (;;) {
		const url = new URL(`${base}${args.pathname}`);
		for (const [k, v] of Object.entries(args.params)) {
			url.searchParams.set(k, v);
		}
		url.searchParams.set("limit", "200");
		if (cursor !== null) url.searchParams.set("cursor", cursor);
		const res = await fetch(url, {
			headers: {
				Authorization: `Bearer ${args.apiKey}`,
				"User-Agent": FETCH_USER_AGENT,
			},
			signal: AbortSignal.timeout(30_000),
		});
		if (!res.ok) {
			throw new Error(`${args.pathname} returned HTTP ${res.status}`);
		}
		const body = (await res.json()) as Record<string, unknown>;
		const batch = Array.isArray(body[args.itemsKey])
			? (body[args.itemsKey] as T[])
			: [];
		rows.push(...batch);
		const nextCursor =
			typeof body.next_cursor === "string" && body.next_cursor.length > 0
				? body.next_cursor
				: null;
		if (nextCursor === null) break;
		cursor = nextCursor;
	}
	return rows;
}

async function fetchInputsFromOrigin(args: {
	readonly origin: string;
	readonly billingAccountId: string;
	readonly algorithmId: string;
	readonly since: string;
	readonly until: string;
	readonly apiKey: string;
}): Promise<{
	readonly lifecycleOrders: LifecycleOrderInput[];
	readonly ownTrades: OwnTradeInput[];
}> {
	const sinceMs = Date.parse(args.since);
	const untilMs = Date.parse(args.until);
	if (
		!Number.isFinite(sinceMs) ||
		!Number.isFinite(untilMs) ||
		sinceMs >= untilMs
	) {
		throw new Error("--since must be a valid ISO timestamp before --until");
	}
	const windows = splitWindows(sinceMs, untilMs);
	const orderById = new Map<string, LifecycleOrderInput>();
	const tradeByKey = new Map<string, OwnTradeInput>();
	for (const w of windows) {
		const orders = await fetchPagedEndpoint<LifecycleOrderInput>({
			origin: args.origin,
			pathname: "/api/v1/poly/account/maker-order-lifecycle",
			params: {
				billing_account_id: args.billingAccountId,
				algorithm_id: args.algorithmId,
				since: w.since,
				until: w.until,
			},
			apiKey: args.apiKey,
			itemsKey: "orders",
		});
		for (const o of orders) {
			orderById.set(o.order_id, o);
		}
		const trades = await fetchPagedEndpoint<
			OwnTradeInput & { readonly venue_trade_id?: string }
		>({
			origin: args.origin,
			pathname: "/api/v1/poly/account/own-trades",
			params: {
				billing_account_id: args.billingAccountId,
				since: w.since,
				until: w.until,
			},
			apiKey: args.apiKey,
			itemsKey: "trades",
		});
		for (const t of trades) {
			const key = `${t.order_id}|${t.venue_trade_id ?? `${t.match_time ?? ""}|${t.price}|${t.shares}`}`;
			tradeByKey.set(key, t);
		}
	}
	return {
		lifecycleOrders: [...orderById.values()],
		ownTrades: [...tradeByKey.values()],
	};
}

export function validateExportCliArgs(args: Readonly<Record<string, string>>): {
	readonly mode: "files" | "fetch";
} {
	const hasFetch = args["--fetch-origin"] !== undefined;
	const hasFiles =
		args["--lifecycle-jsonl"] !== undefined ||
		args["--own-trades-jsonl"] !== undefined;
	if (hasFetch && hasFiles) {
		throw new Error(
			"--fetch-origin cannot be combined with --lifecycle-jsonl or --own-trades-jsonl",
		);
	}
	if (hasFetch) {
		if (
			!args["--billing-account-id"] ||
			!args["--algorithm-id"] ||
			!args["--since"] ||
			!args["--out"]
		) {
			throw new Error(
				"--fetch-origin requires --billing-account-id, --algorithm-id, --since, and --out",
			);
		}
		return { mode: "fetch" };
	}
	if (
		!args["--lifecycle-jsonl"] ||
		!args["--own-trades-jsonl"] ||
		!args["--out"]
	) {
		throw new Error(
			"required flags: --lifecycle-jsonl, --own-trades-jsonl, --out (or --fetch-origin mode)",
		);
	}
	return { mode: "files" };
}

async function main(): Promise<void> {
	const args = parseCli(process.argv.slice(2));
	const { mode } = validateExportCliArgs(args);
	const outPath = args["--out"] as string;
	const entryJournal = args["--entry-journal-jsonl"]
		? readJsonl<EntryJournalLineageInput>(args["--entry-journal-jsonl"])
		: [];
	const cancelAnchors = args["--cancel-anchors-jsonl"]
		? readJsonl<CancelAnchorInput>(args["--cancel-anchors-jsonl"])
		: [];
	const orderEntryHashes: Record<string, string> = {};
	if (args["--order-entry-hashes-jsonl"]) {
		for (const row of readJsonl<{
			order_id: string;
			entry_config_hash: string;
		}>(args["--order-entry-hashes-jsonl"])) {
			if (nonEmpty(row.order_id) && nonEmpty(row.entry_config_hash)) {
				orderEntryHashes[row.order_id] = row.entry_config_hash;
			}
		}
	}
	const tapeWindows = args["--tape-windows-json"]
		? (JSON.parse(
				fs.readFileSync(path.resolve(args["--tape-windows-json"]), "utf8"),
			) as Record<string, TapeWindowInput>)
		: undefined;

	let lifecycleOrders: LifecycleOrderInput[];
	let ownTrades: OwnTradeInput[];
	if (mode === "fetch") {
		const apiKey = process.env.COGNI_NODE_API_KEY?.trim();
		if (!apiKey) {
			throw new Error("COGNI_NODE_API_KEY is required for --fetch-origin");
		}
		const fetched = await fetchInputsFromOrigin({
			origin: args["--fetch-origin"] as string,
			billingAccountId: args["--billing-account-id"] as string,
			algorithmId: args["--algorithm-id"] as string,
			since: args["--since"] as string,
			until: args["--until"] ?? new Date().toISOString(),
			apiKey,
		});
		lifecycleOrders = fetched.lifecycleOrders;
		ownTrades = fetched.ownTrades;
	} else {
		lifecycleOrders = readJsonl<LifecycleOrderInput>(
			args["--lifecycle-jsonl"] as string,
		);
		ownTrades = readJsonl<OwnTradeInput>(args["--own-trades-jsonl"] as string);
	}
	const result = exportLiveOrdersForReplay({
		lifecycleOrders,
		ownTrades,
		entryJournal,
		orderEntryHashes,
		cancelAnchors,
		tapeWindows,
	});
	const resolvedOut = path.resolve(outPath);
	fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
	fs.writeFileSync(
		resolvedOut,
		result.records.map((r) => JSON.stringify(r)).join("\n") +
			(result.records.length > 0 ? "\n" : ""),
	);
	console.log(JSON.stringify(result.summary));
}

const isMain =
	process.argv[1] !== undefined &&
	pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
	main().catch((err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exitCode = 1;
	});
}
