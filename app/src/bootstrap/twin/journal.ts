// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/twin/journal`
 * Purpose: Write and read `poly_twin_version_states`, the twin follower's state journal
 *   (task.1791071152, hub atom `production-twin`).
 * Scope: SQL only. The follower decides the state; `foldTwinSkew` folds the rows.
 * Invariants:
 *   - ONE_ROW_PER_STATE_CHANGE: a tick that keeps the same state, reason, keys and policy hashes
 *     refreshes `last_seen_at` (at most every 120 s); anything else, or a refresh gap past the
 *     row's coverage, starts a new row. A dead follower leaves a gap, never an extended row.
 *   - WRITER_IS_THE_LEADER: writes run on the leader's service pool; reads run as `node-ai` under
 *     the table's `account:read` RLS.
 *   - RETENTION: rows older than 37 days are deleted.
 * Side-effects: IO (Postgres).
 * Links: https://poly.cognidao.org/knowledge/production-twin
 * @internal
 */

import { type Database, withTenantScope } from "@cogni/db-client";
import { toUserId, userActor } from "@cogni/ids";
import { sql } from "drizzle-orm";
import { NODE_AI_PRINCIPAL_ID } from "@/bootstrap/capabilities/market-delta-node-ai-reader";
import {
	TWIN_ROW_GRACE_MS,
	TWIN_ROW_REFRESH_MS,
	type TwinState,
	type TwinStateRow,
} from "@/features/algorithms/market-maker/twin";

export const TWIN_JOURNAL_RETENTION_DAYS = 37;

export interface TwinJournalEntry {
	readonly billingAccountId: string;
	readonly environment: string;
	readonly algorithmId: string;
	readonly state: TwinState;
	readonly reason: string | null;
	readonly sourceRevision: number | null;
	readonly sourceKey: string | null;
	readonly sourcePolicyHash: string | null;
	readonly twinRevision: number | null;
	readonly twinKey: string | null;
	readonly twinPolicyHash: string | null;
}

interface LatestRow {
	started_at: Date | string;
	last_seen_at: Date | string;
	state: string;
	reason: string | null;
	source_revision: number | null;
	source_key: string | null;
	source_policy_hash: string | null;
	twin_revision: number | null;
	twin_key: string | null;
	twin_policy_hash: string | null;
}

const rowsOf = <T>(result: unknown): T[] =>
	Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);

const ms = (v: Date | string): number => new Date(v).getTime();

function sameState(row: LatestRow, e: TwinJournalEntry): boolean {
	return (
		row.state === e.state &&
		row.reason === e.reason &&
		row.source_revision === e.sourceRevision &&
		row.source_key === e.sourceKey &&
		row.source_policy_hash === e.sourcePolicyHash &&
		row.twin_revision === e.twinRevision &&
		row.twin_key === e.twinKey &&
		row.twin_policy_hash === e.twinPolicyHash
	);
}

export function createTwinJournalWriter(deps: {
	/** The leader's service handle. */
	readonly db: () => Database;
}) {
	const latest = async (
		e: Pick<
			TwinJournalEntry,
			"billingAccountId" | "environment" | "algorithmId"
		>,
	): Promise<LatestRow | null> => {
		const rows = rowsOf<LatestRow>(
			await deps.db().execute(sql`
				SELECT started_at, last_seen_at, state, reason, source_revision, source_key,
					source_policy_hash, twin_revision, twin_key, twin_policy_hash
				FROM poly_twin_version_states
				WHERE billing_account_id = ${e.billingAccountId}
					AND environment = ${e.environment}
					AND algorithm_id = ${e.algorithmId}
				ORDER BY started_at DESC
				LIMIT 1
			`),
		);
		return rows[0] ?? null;
	};

	return {
		/** The source revision of the newest row: the backwards-revision guard survives restarts. */
		lastSourceRevision: async (
			e: Pick<
				TwinJournalEntry,
				"billingAccountId" | "environment" | "algorithmId"
			>,
		): Promise<number | null> => {
			const rows = rowsOf<{ max: number | null }>(
				await deps.db().execute(sql`
					SELECT max(source_revision) AS max FROM poly_twin_version_states
					WHERE billing_account_id = ${e.billingAccountId}
						AND environment = ${e.environment}
						AND algorithm_id = ${e.algorithmId}
						AND started_at > now() - make_interval(days => ${TWIN_JOURNAL_RETENTION_DAYS})
				`),
			);
			const max = rows[0]?.max;
			return max === null || max === undefined ? null : Number(max);
		},

		/** Record one tick's state; returns what it did. */
		record: async (
			e: TwinJournalEntry,
			nowMs: number,
		): Promise<"inserted" | "refreshed" | "held"> => {
			const row = await latest(e);
			if (
				row &&
				sameState(row, e) &&
				nowMs - ms(row.last_seen_at) < TWIN_ROW_GRACE_MS
			) {
				if (nowMs - ms(row.last_seen_at) < TWIN_ROW_REFRESH_MS) return "held";
				await deps.db().execute(sql`
					UPDATE poly_twin_version_states
					SET last_seen_at = ${new Date(nowMs).toISOString()}::timestamptz
					WHERE billing_account_id = ${e.billingAccountId}
						AND environment = ${e.environment}
						AND algorithm_id = ${e.algorithmId}
						AND started_at = ${new Date(ms(row.started_at)).toISOString()}::timestamptz
				`);
				return "refreshed";
			}
			const at = new Date(nowMs).toISOString();
			await deps.db().execute(sql`
				INSERT INTO poly_twin_version_states (
					billing_account_id, environment, algorithm_id, started_at, last_seen_at, state,
					reason, source_revision, source_key, source_policy_hash, twin_revision, twin_key,
					twin_policy_hash
				) VALUES (
					${e.billingAccountId}, ${e.environment}, ${e.algorithmId}, ${at}::timestamptz,
					${at}::timestamptz, ${e.state}, ${e.reason}, ${e.sourceRevision}, ${e.sourceKey},
					${e.sourcePolicyHash}, ${e.twinRevision}, ${e.twinKey}, ${e.twinPolicyHash}
				)
				ON CONFLICT DO NOTHING
			`);
			return "inserted";
		},

		prune: async (): Promise<void> => {
			await deps.db().execute(sql`
				DELETE FROM poly_twin_version_states
				WHERE last_seen_at < now() - make_interval(days => ${TWIN_JOURNAL_RETENTION_DAYS})
			`);
		},
	};
}

export type TwinJournalWriter = ReturnType<typeof createTwinJournalWriter>;

export interface TwinJournalRead {
	/** Rows that can cover any instant of the window, oldest first. */
	readonly rows: readonly TwinStateRow[];
	/** Start of the oldest retained row; null when the journal is empty. */
	readonly firstStartedAtMs: number | null;
}

export type TwinJournalReader = (input: {
	readonly billingAccountId: string;
	readonly environment: string;
	readonly algorithmId: string;
	readonly startMs: number;
	readonly endMs: number;
}) => Promise<TwinJournalRead>;

/** The journal read as `node-ai`; RLS returns nothing without the owner's `account:read`. */
export function createNodeAiTwinJournalReader(deps: {
	/** The APP-role handle; never the service handle. */
	readonly db: () => Database;
}): TwinJournalReader {
	return async (input) =>
		withTenantScope(
			deps.db(),
			userActor(toUserId(NODE_AI_PRINCIPAL_ID)),
			async (tx) => {
				const start = new Date(input.startMs).toISOString();
				const end = new Date(input.endMs).toISOString();
				const rows = rowsOf<{
					started_at: Date | string;
					last_seen_at: Date | string;
					state: TwinState;
					reason: string | null;
				}>(
					await tx.execute(sql`
						SELECT started_at, last_seen_at, state, reason
						FROM poly_twin_version_states
						WHERE billing_account_id = ${input.billingAccountId}
							AND environment = ${input.environment}
							AND algorithm_id = ${input.algorithmId}
							AND started_at < ${end}::timestamptz
							AND last_seen_at > ${start}::timestamptz - make_interval(secs => ${TWIN_ROW_GRACE_MS / 1000})
						ORDER BY started_at
						LIMIT 20000
					`),
				);
				const first = rowsOf<{ first: Date | string | null }>(
					await tx.execute(sql`
						SELECT min(started_at) AS first FROM poly_twin_version_states
						WHERE billing_account_id = ${input.billingAccountId}
							AND environment = ${input.environment}
							AND algorithm_id = ${input.algorithmId}
					`),
				)[0]?.first;
				return {
					rows: rows.map((r) => ({
						startedAt: ms(r.started_at),
						lastSeenAt: ms(r.last_seen_at),
						state: r.state,
						reason: r.reason,
					})),
					firstStartedAtMs: first ? ms(first) : null,
				};
			},
		);
}
