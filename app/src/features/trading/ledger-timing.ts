// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/trading/ledger-timing`
 * Purpose: maker-ledger-lane decision 0 (task.1791071087) — the wait and exec
 *   time of every maker ledger operation, split by the pool that ran it, in the
 *   shape `place_timing` uses for authorize, so a before/after reading names
 *   the connection that waited.
 * Scope: Timing and field shaping only. The ledger records each pool's DB time
 *   into the open stage record (`recordLedgerDbTime`, via `timeDbOnPool`); the
 *   caller opens one record per operation (`timedLedgerOp`) and logs its fields.
 *   No logging, no env, no DB access of its own.
 * Invariants:
 *   - WAIT_IS_BEFORE_THE_CONNECTION_WORKS — `<pool>_db_wait_ms` is the time
 *     before the operation's statements ran on a held connection: for a
 *     transaction, call to callback entry (pool acquire, BEGIN and the RLS
 *     `SET LOCAL`); for a single statement, wall minus the server's own
 *     execution time (pool acquire plus one network round trip), as
 *     `authorize_db_wait_ms`.
 *   - EXEC_IS_THE_HELD_CONNECTION — `<pool>_db_exec_ms` is the rest of the
 *     wall time: a transaction's statements, their round trips and COMMIT;
 *     a single statement's server execution (`clock_timestamp() -
 *     statement_timestamp()`, read in-band, no extra round trip).
 *   - ONE_KEY_SET_PER_POOL — keys are `<pool>_db_{wall,wait,exec}_ms` with
 *     pool `app` (RLS app role), `trading` (hot path), `service` or
 *     `service_read` (read-only recovery/exposure queries); a write that falls
 *     back from the trading pool to the service pool reports both.
 *   - NULL_IS_NOT_ZERO — a split the statement could not report is absent;
 *     the wall time is always recorded.
 *   - OUTSIDE_AN_OPERATION_IS_A_NO_OP — recording with no open record does
 *     nothing, so non-maker ledger callers pay only two clock reads.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-6765d263,
 *   src/features/trading/place-timing.ts
 * @public
 */

import { sql } from "drizzle-orm";

import {
	labelPlacementStage,
	type PlacementStageRecord,
	placementStageLabelsOf,
	recordPlacementStage,
	runInPlacementStage,
	setPlacementStage,
} from "@/shared/observability/placement-stage";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";

export type LedgerPool = "app" | "trading" | "service" | "service_read";

/**
 * Server-side execution time of the statement that selects or returns it, in
 * ms (approximate: excludes parse and result transfer). Same expression as the
 * live authorizer's `dbExecMs`.
 */
export const STATEMENT_EXEC_MS_SQL = sql<
	string | number | null
>`extract(epoch from (clock_timestamp() - statement_timestamp())) * 1000`;

/** What a DB unit reports while it runs on its pool. */
export interface DbTimingMarks {
	/** The connection is held and the first statement can run (transaction callback entry). */
	held(): void;
	/** The server's own execution time of a single statement, read in-band. */
	exec(ms: unknown): void;
	/**
	 * bug.5264 — one extra field for the operation's record, set (not added;
	 * the last note of a key wins). Applied when the
	 * unit settles, in the caller's context, so it is safe to call from code
	 * that runs in another context (a gate task pumped by another read).
	 */
	note(key: string, value: string | number): void;
}

/** Record one pool's DB time of the running ledger operation. */
export function recordLedgerDbTime(
	pool: LedgerPool,
	timing: { wallMs: number; waitMs: number | null; execMs: number | null },
): void {
	const wall = Math.max(0, Math.round(timing.wallMs));
	recordPlacementStage(`${pool}_db_wall_ms`, wall);
	if (timing.waitMs !== null && timing.execMs !== null) {
		recordPlacementStage(
			`${pool}_db_wait_ms`,
			Math.max(0, Math.round(timing.waitMs)),
		);
		recordPlacementStage(
			`${pool}_db_exec_ms`,
			Math.max(0, Math.round(timing.execMs)),
		);
	}
}

/**
 * Run one DB unit on `pool` and record its wall, wait and exec time into the
 * open stage record, whether it resolves or throws.
 */
export async function timeDbOnPool<T>(
	pool: LedgerPool,
	run: (marks: DbTimingMarks) => Promise<T>,
	now: () => number = () => performance.now(),
): Promise<T> {
	const startedAt = now();
	let heldAt: number | null = null;
	let serverExecMs: number | null = null;
	const notes: Array<[string, string | number]> = [];
	const marks: DbTimingMarks = {
		held() {
			heldAt ??= now();
		},
		exec(ms) {
			const value = Number(ms);
			if (Number.isFinite(value) && value >= 0) {
				serverExecMs = (serverExecMs ?? 0) + value;
			}
		},
		note(key, value) {
			notes.push([key, value]);
		},
	};
	try {
		return await run(marks);
	} finally {
		const wallMs = Math.max(0, now() - startedAt);
		if (heldAt !== null) {
			const waitMs = Math.min(wallMs, Math.max(0, heldAt - startedAt));
			recordLedgerDbTime(pool, { wallMs, waitMs, execMs: wallMs - waitMs });
		} else if (serverExecMs !== null) {
			const execMs = Math.min(wallMs, serverExecMs);
			recordLedgerDbTime(pool, { wallMs, waitMs: wallMs - execMs, execMs });
		} else {
			recordLedgerDbTime(pool, { wallMs, waitMs: null, execMs: null });
		}
		for (const [key, value] of notes) {
			if (typeof value === "string") labelPlacementStage(key, value);
			else setPlacementStage(key, value);
		}
	}
}

export type LedgerOpOutcome = "ok" | "error";

/** Fields of one `poly.quote_session.ledger_timing` line (without the event name). */
export function ledgerTimingFields(input: {
	op: string;
	record: PlacementStageRecord;
	ledgerMs: number;
	outcome: LedgerOpOutcome;
}): Record<string, unknown> {
	const pools = (["app", "trading", "service", "service_read"] as const).filter(
		(pool) => input.record[`${pool}_db_wall_ms`] !== undefined,
	);
	return {
		op: input.op,
		outcome: input.outcome,
		pools,
		ledger_ms: Math.max(0, Math.round(input.ledgerMs)),
		...input.record,
		...placementStageLabelsOf(input.record),
	};
}

/**
 * Run one ledger operation with its own stage record and hand its timing
 * fields to `emit` once, whether it resolves or throws. An `emit` failure
 * never changes the operation's result.
 */
export async function timedLedgerOp<T>(
	op: string,
	fn: () => Promise<T>,
	emit: (fields: Record<string, unknown>) => void,
	now: () => number = () => performance.now(),
): Promise<T> {
	const record: PlacementStageRecord = {};
	const startedAt = now();
	let outcome: LedgerOpOutcome = "error";
	let failure: unknown;
	try {
		const result = await runInPlacementStage(record, fn);
		outcome = "ok";
		return result;
	} catch (err) {
		failure = err;
		throw err;
	} finally {
		try {
			emit({
				...ledgerTimingFields({
					op,
					record,
					ledgerMs: now() - startedAt,
					outcome,
				}),
				// bug.5266: a failed op names the error class, code and the driver cause's code and message.
				...(outcome === "error" ? safeErrorDimensions(failure) : {}),
			});
		} catch {
			// Timing is observability only.
		}
	}
}
