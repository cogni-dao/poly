// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/trading/decision-batch-writer`
 * Purpose: maker-ledger-lane decision 3 (task.1791071088) — ONE writer per
 *   process collects the decision rows (evaluation and frame) and input
 *   snapshots of every quote session and flushes them on the trading pool,
 *   so a quote no longer pays its own decision transaction on the shared app
 *   connection.
 * Scope: Queueing, flush cadence, per-account grouping and failure isolation.
 *   The statement is the injected `flush` (`OrderLedger.writeDecisionBatch`);
 *   this module does no DB access of its own.
 * Invariants:
 *   - FLUSH_CADENCE — a flush runs `flushMs` (15 ms) after the first waiting
 *     row, or at once when `maxRows` (50) rows wait; it runs only when rows
 *     wait. Flushes run one at a time, and rows arriving while a flush is in
 *     flight coalesce into the next wave with no extra timer.
 *   - ONE_STATEMENT_PER_ACCOUNT — a flush groups its rows by billing account
 *     and hands each group to `flush` once.
 *   - AWAIT_YOUR_FLUSH — `write` resolves when the flush holding the row
 *     committed and rejects when it failed. A placement awaits its row's
 *     promise before its venue call (record-before-place).
 *   - FAILURE_IS_ISOLATED — a failed account statement rejects only the rows
 *     it held; the other accounts' rows and later flushes are unaffected.
 *   - BOUNDED_BACKLOG — queued plus in-flight rows cannot exceed
 *     `maxPendingRows` (500); beyond that, `write` rejects with
 *     `decision_batch_backpressure` without extending the flush loop. `stop()`
 *     rejects subsequent writes with `decision_batch_stopped`, clears the
 *     timer, flushes queued rows, and awaits all in-flight flushes.
 *   - ONE_PER_PROCESS — bootstrap builds it through `processSingleton`.
 * Side-effects: one timer while rows wait; logs one `ledger_timing` line per
 *   account statement (op `decision_flush`).
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-6765d263
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";

import { EVENT_NAMES } from "@/shared/observability/events";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";

import { timedLedgerOp } from "./ledger-timing";
import type { DecisionBatchRow } from "./order-ledger.types";

/** The session-side port: queue one entry and await the flush that holds it. */
export interface DecisionRowWriter {
	write(row: DecisionBatchRow): Promise<void>;
}

export interface DecisionBatchWriter extends DecisionRowWriter {
	/** Flush what waits now (and any rows coalesced while draining); resolves when the active drain loop ends. */
	flushNow(): Promise<void>;
	/** Stop accepting writes, cancel any timer, flush queued rows, and await in-flight flushes. */
	stop(): Promise<void>;
	/** Queued plus in-flight rows waiting to settle. */
	waiting(): number;
}

export interface DecisionBatchWriterDeps {
	/** One statement for one billing account's rows (`OrderLedger.writeDecisionBatch`). */
	flush(rows: readonly DecisionBatchRow[]): Promise<void>;
	readonly logger: LoggerPort;
	readonly flushMs?: number;
	readonly maxRows?: number;
	readonly maxPendingRows?: number;
	readonly setTimeout?: typeof globalThis.setTimeout;
	readonly clearTimeout?: typeof globalThis.clearTimeout;
}

export const DECISION_BATCH_DEFAULTS = Object.freeze({
	flushMs: 15,
	maxRows: 50,
	maxPendingRows: 500,
});

interface Waiting {
	readonly row: DecisionBatchRow;
	readonly resolve: () => void;
	readonly reject: (error: unknown) => void;
}

function errorCode(error: unknown): string {
	if (error && typeof error === "object") {
		const code = (error as { code?: unknown }).code;
		if (typeof code === "string" && code.length > 0) return code;
		const message = (error as { message?: unknown }).message;
		if (typeof message === "string" && /^[a-z_]+$/.test(message)) {
			return message;
		}
		const name = (error as { name?: unknown }).name;
		if (typeof name === "string" && name.length > 0) return name;
	}
	return "unknown";
}

export function createDecisionBatchWriter(
	deps: DecisionBatchWriterDeps,
): DecisionBatchWriter {
	const flushMs = deps.flushMs ?? DECISION_BATCH_DEFAULTS.flushMs;
	const maxRows = deps.maxRows ?? DECISION_BATCH_DEFAULTS.maxRows;
	const maxPendingRows =
		deps.maxPendingRows ?? DECISION_BATCH_DEFAULTS.maxPendingRows;
	const schedule = deps.setTimeout ?? globalThis.setTimeout;
	const unschedule = deps.clearTimeout ?? globalThis.clearTimeout;
	const log = deps.logger.child({ component: "decision-batch-writer" });
	const queue: Waiting[] = [];
	let inflightRows = 0;
	let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
	let draining = false;
	let activeFlush: Promise<void> | null = null;
	let stopped = false;
	let stopPromise: Promise<void> | null = null;

	async function runFlush(batch: readonly Waiting[]): Promise<void> {
		let remaining = batch.length;
		try {
			// One statement per tenant (billing account and its owner user).
			const byAccount = new Map<string, Waiting[]>();
			for (const entry of batch) {
				const key = `${entry.row.tenant.billing_account_id}\u0000${entry.row.tenant.created_by_user_id}`;
				const group = byAccount.get(key);
				if (group) group.push(entry);
				else byAccount.set(key, [entry]);
			}
			await Promise.all(
				[...byAccount.values()].map(async (group) => {
					const rows = group.map((entry) => entry.row);
					const billingAccountId = rows[0]?.tenant.billing_account_id ?? null;
					try {
						await timedLedgerOp(
							"decision_flush",
							() => deps.flush(rows),
							(fields) =>
								log.info(
									{
										event: EVENT_NAMES.POLY_QUOTE_SESSION_LEDGER_TIMING,
										...fields,
										billing_account_id: billingAccountId,
										rows: rows.length,
										decision_rows: rows.filter((row) => row.decision !== null)
											.length,
									},
									"decision batch flush timing",
								),
						);
					} catch (error) {
						remaining -= group.length;
						inflightRows -= group.length;
						// Reject first: a logger failure must never leave rows waiting.
						for (const entry of group) entry.reject(error);
						try {
							log.error(
								{
									event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
									phase: "decision_flush_failed",
									billing_account_id: billingAccountId,
									rows: rows.length,
									errorCode: errorCode(error),
									...safeErrorDimensions(error),
								},
								"decision batch flush failed; the sessions with rows in it fail safe",
							);
						} catch {
							// Observability only.
						}
						return;
					}
					remaining -= group.length;
					inflightRows -= group.length;
					for (const entry of group) entry.resolve();
				}),
			);
		} finally {
			if (remaining > 0) inflightRows -= remaining;
		}
	}

	async function drainLoop(): Promise<void> {
		try {
			while (queue.length > 0) {
				const batch = queue.splice(0, maxRows);
				inflightRows += batch.length;
				// One flush at a time; an unexpected failure never rejects activeFlush or breaks later waves.
				try {
					await runFlush(batch);
				} catch {
					// Per-group rejections and inflightRows cleanup ran in runFlush; unexpected errors stay isolated.
				}
			}
		} finally {
			draining = false;
			activeFlush = null;
			if (queue.length > 0 && timer === null) {
				void flushNow();
			}
		}
	}

	function flushNow(): Promise<void> {
		if (timer !== null) {
			unschedule(timer);
			timer = null;
		}
		if (activeFlush !== null) return activeFlush;
		if (draining || queue.length === 0) return Promise.resolve();
		draining = true;
		activeFlush = drainLoop();
		return activeFlush;
	}

	return {
		write(row) {
			if (stopped) {
				return Promise.reject(new Error("decision_batch_stopped"));
			}
			if (queue.length + inflightRows >= maxPendingRows) {
				return Promise.reject(new Error("decision_batch_backpressure"));
			}
			return new Promise<void>((resolve, reject) => {
				queue.push({ row, resolve, reject });
				if (draining) {
					// Coalesce into the next iteration of the active drain loop.
					return;
				}
				if (queue.length >= maxRows) {
					void flushNow();
					return;
				}
				if (timer === null) {
					timer = schedule(() => {
						timer = null;
						void flushNow();
					}, flushMs);
					(timer as { unref?: () => void }).unref?.();
				}
			});
		},
		flushNow,
		stop() {
			if (stopPromise) return stopPromise;
			stopped = true;
			stopPromise = flushNow();
			return stopPromise;
		},
		waiting: () => queue.length + inflightRows,
	};
}
