// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { Database } from "@cogni/db-client";
import { sql } from "drizzle-orm";
import type { TransactionSql } from "postgres";
import {
	MAKER_CONTROL_READ_TIMEOUT_MS,
	type MakerControlKey,
} from "./maker-control-store";
import { executeMakerStatement, writeMakerState } from "./maker-writer";

export type MakerRuntimePhase =
	| "prepared"
	| "active"
	| "spent"
	| "finished"
	| "disarmed";

export interface MakerRuntimeToken {
	readonly tokenId: string;
	readonly outcome: string;
}

export interface MakerRuntimeConditionState {
	readonly billingAccountId: string;
	readonly environment: string;
	readonly algorithmId: string;
	readonly conditionId: string;
	readonly controlRevision: number;
	readonly configHash: string;
	readonly plannerDigest: string;
	readonly phase: MakerRuntimePhase;
	readonly eventId: string | null;
	readonly eventSlug: string | null;
	readonly sportTag: string | null;
	readonly requiresLivePeriod: boolean;
	readonly startMs: number | null;
	readonly endMs: number | null;
	readonly tokens: readonly MakerRuntimeToken[] | null;
	readonly armedAtMs: number | null;
	readonly enteredAtMs: number | null;
	readonly spentUntilMs: number | null;
	readonly rankStrikes: number;
	readonly overChecks: number;
	readonly lastFillAtByToken: Readonly<Record<string, number>> | null;
	readonly expiresAt: Date;
	readonly updatedAt: Date;
}

export interface MakerRuntimeConditionStateWrite {
	readonly billingAccountId: string;
	readonly environment: string;
	readonly algorithmId: string;
	readonly conditionId: string;
	readonly controlRevision: number;
	readonly configHash: string;
	readonly plannerDigest: string;
	readonly phase: MakerRuntimePhase;
	readonly eventId?: string | null;
	readonly eventSlug?: string | null;
	readonly sportTag?: string | null;
	readonly requiresLivePeriod?: boolean;
	readonly startMs?: number | null;
	readonly endMs?: number | null;
	readonly tokens?: readonly MakerRuntimeToken[] | null;
	readonly armedAtMs?: number | null;
	readonly enteredAtMs?: number | null;
	readonly spentUntilMs?: number | null;
	readonly rankStrikes?: number;
	readonly overChecks?: number;
	readonly lastFillAtByToken?: Readonly<Record<string, number>> | null;
	readonly expiresAt: Date;
}

export interface MakerRuntimeStateStore {
	loadState(
		key: MakerControlKey & {
			controlRevision: number;
			configHash: string;
			plannerDigest: string;
		},
	): Promise<MakerRuntimeConditionState[]>;
	listActiveForRecovery(
		key: MakerControlKey & {
			controlRevision: number;
			configHash: string;
			plannerDigest: string;
		},
	): Promise<string[]>;
	beginRelease?(
		key: MakerControlKey & { controlRevision: number },
		conditionId: string,
	): Promise<void>;
	upsertCondition(row: MakerRuntimeConditionStateWrite): Promise<void>;
	clearActiveForAccount(
		key: MakerControlKey & { controlRevision?: number },
		conditionId?: string,
	): Promise<void>;
	pruneExpired(now?: Date): Promise<number>;
}

const RUNTIME_STATE_READ_LIMIT = 200;
const RUNTIME_STATE_PRUNE_BATCH = 500;
const RUNTIME_STATE_STATEMENT_TIMEOUT_MS = 2_500;

type PendingRead<T> = Promise<T> & {
	cancel?: () => unknown;
	state?: { pid?: number | null } | null;
	active?: boolean;
};

function isActiveBackendQuery(pending: PendingRead<unknown>): boolean {
	return Boolean(pending.state && pending.active);
}

function readTimeoutError(): Error & { code: string } {
	return Object.assign(new Error("canceling statement due to user request"), {
		code: "57014",
	});
}

function toNumberOrNull(v: string | number | null | undefined): number | null {
	if (v === null || v === undefined) return null;
	const n = typeof v === "number" ? v : Number(v);
	return Number.isFinite(n) ? n : null;
}

function toDate(v: string | Date): Date {
	return v instanceof Date ? v : new Date(v);
}

function parseTokens(v: unknown): readonly MakerRuntimeToken[] | null {
	if (!Array.isArray(v)) return null;
	const out: MakerRuntimeToken[] = [];
	for (const item of v) {
		if (
			item &&
			typeof item === "object" &&
			typeof (item as Record<string, unknown>).tokenId === "string" &&
			typeof (item as Record<string, unknown>).outcome === "string"
		) {
			out.push({
				tokenId: (item as Record<string, unknown>).tokenId as string,
				outcome: (item as Record<string, unknown>).outcome as string,
			});
		}
	}
	return out.length > 0 ? out : null;
}

function parseFillMap(v: unknown): Readonly<Record<string, number>> | null {
	if (!v || typeof v !== "object" || Array.isArray(v)) return null;
	const out: Record<string, number> = {};
	for (const [k, val] of Object.entries(v)) {
		if (typeof val === "number" && Number.isFinite(val)) out[k] = val;
	}
	return Object.keys(out).length > 0 ? out : null;
}

/**
 * Service-role durable runtime state store (`poly_maker_runtime_state`).
 * Writes use bounded transactions on `serviceDb` guarded by `IS DISTINCT FROM`;
 * reads run against `readDb` with a `2_500ms` timeout and bounded `LIMIT`.
 * Never pass `hotDb` or `appDb`.
 */
export function createMakerRuntimeStateStore(
	db: Database,
	readDb: Database = db,
	// Unbound readers cannot match a writer, even on an unclaimed row.
	writerId: string | null = null,
): MakerRuntimeStateStore {
	type Records = Array<Record<string, unknown>>;
	type Flight = { work: Promise<Records>; query?: PendingRead<Records> };
	// This row is independent of both a blocked control command and a
	// blocked condition. The elected writer owns it until takeover or retire.
	const beginRelease = async (
		key: MakerControlKey & { controlRevision: number },
		conditionId: string,
	) => {
		const rows = await executeMakerStatement(
			db,
			sql`
          with owned as materialized (
            select r.billing_account_id, r.environment, r.algorithm_id, r.pending
            from poly_maker_revocations r
            where r.billing_account_id = ${key.billingAccountId}
              and r.environment = ${key.environment} and r.algorithm_id = ${key.algorithmId}
              and r.writer_id = ${writerId}::uuid
              and exists (select 1 from poly_algorithm_controls c where c.billing_account_id = r.billing_account_id
                and c.environment = r.environment and c.algorithm_id = r.algorithm_id
                and c.revision = ${key.controlRevision} and c.maker_writer_id = r.writer_id)
            for update of r
          ), added as (
            update poly_maker_revocations r set pending = array_append(o.pending, ${conditionId}::text)
            from owned o where r.billing_account_id = o.billing_account_id and r.environment = o.environment
              and r.algorithm_id = o.algorithm_id and not (${conditionId} = any(o.pending))
              and cardinality(o.pending) < ${RUNTIME_STATE_READ_LIMIT}
            returning 1
          ) select 1 from owned where ${conditionId} = any(pending) or exists(select 1 from added)`,
		);
		if (!rows.length) throw new Error("maker_state_write_unconfirmed");
	};
	const reads = new Map<string, Flight>();
	const runBoundedRead = async (
		key: string,
		start: (client: TransactionSql) => PendingRead<Records>,
	): Promise<Records> => {
		let pending = reads.get(key);
		if (!pending) {
			if (reads.size >= 100) throw readTimeoutError();
			const flight: Flight = {
				work: readDb.$client.begin(async (client) => {
					await client`select set_config('statement_timeout','2500ms',true),
						set_config('lock_timeout','1000ms',true)`;
					const query = start(client);
					flight.query = query;
					return await query;
				}),
			};
			pending = flight;
			reads.set(key, flight);
			const release = () => {
				if (reads.get(key) === flight) reads.delete(key);
			};
			void flight.work.then(release, release);
		}
		const flight = pending;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				const query = flight.query;
				if (query && isActiveBackendQuery(query)) {
					void Promise.resolve(query.cancel?.()).catch(() => {});
				}
				reject(readTimeoutError());
			}, MAKER_CONTROL_READ_TIMEOUT_MS);
		});
		try {
			return await Promise.race([flight.work, deadline]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	};

	const loadState: MakerRuntimeStateStore["loadState"] = async (key) => {
		const nowIso = new Date().toISOString();
		const rows = await runBoundedRead(
			JSON.stringify([
				key.billingAccountId,
				key.environment,
				key.algorithmId,
				key.controlRevision,
				key.configHash,
				key.plannerDigest,
			]),
			(client) =>
				client`select billing_account_id, environment, algorithm_id, condition_id, control_revision, config_hash, planner_digest, phase, event_id, event_slug, sport_tag, requires_live_period, start_ms, end_ms, tokens, armed_at_ms, entered_at_ms, spent_until_ms, rank_strikes, over_checks, last_fill_at_by_token, expires_at, updated_at
            from poly_maker_runtime_state
            where billing_account_id = ${key.billingAccountId}
              and environment = ${key.environment}
              and algorithm_id = ${key.algorithmId}
              and control_revision = ${key.controlRevision}
              and config_hash = ${key.configHash}
              and planner_digest = ${key.plannerDigest}
              and expires_at > ${nowIso}::timestamptz
            order by case when phase = 'active' and armed_at_ms is not null and entered_at_ms is not null then 0 else 1 end, updated_at desc, condition_id asc
            limit ${RUNTIME_STATE_READ_LIMIT}` as unknown as PendingRead<
					Array<Record<string, unknown>>
				>,
		);
		return rows.map((r) => ({
			billingAccountId: String(r.billing_account_id),
			environment: String(r.environment),
			algorithmId: String(r.algorithm_id),
			conditionId: String(r.condition_id),
			controlRevision: Number(r.control_revision),
			configHash: String(r.config_hash),
			plannerDigest: String(r.planner_digest),
			phase: r.phase as MakerRuntimePhase,
			eventId: typeof r.event_id === "string" ? r.event_id : null,
			eventSlug: typeof r.event_slug === "string" ? r.event_slug : null,
			sportTag: typeof r.sport_tag === "string" ? r.sport_tag : null,
			requiresLivePeriod: Boolean(r.requires_live_period),
			startMs: toNumberOrNull(r.start_ms as string | number | null),
			endMs: toNumberOrNull(r.end_ms as string | number | null),
			tokens: parseTokens(r.tokens),
			armedAtMs: toNumberOrNull(r.armed_at_ms as string | number | null),
			enteredAtMs: toNumberOrNull(r.entered_at_ms as string | number | null),
			spentUntilMs: toNumberOrNull(r.spent_until_ms as string | number | null),
			rankStrikes: Number(r.rank_strikes ?? 0),
			overChecks: Number(r.over_checks ?? 0),
			lastFillAtByToken: parseFillMap(r.last_fill_at_by_token),
			expiresAt: toDate(r.expires_at as string | Date),
			updatedAt: toDate(r.updated_at as string | Date),
		}));
	};
	return {
		loadState,
		async listActiveForRecovery(key) {
			// Exclusions must be a subset of the very same bounded, ordered state
			// window hydration can see. Excess active rows remain cleanup candidates.
			const rows = await loadState(key);
			return rows
				.filter(
					(row) =>
						row.phase === "active" &&
						row.armedAtMs !== null &&
						row.enteredAtMs !== null &&
						Boolean(row.eventId) &&
						Boolean(row.eventSlug) &&
						row.startMs !== null &&
						row.endMs !== null &&
						row.tokens?.length === 2,
				)
				.map((row) => row.conditionId);
		},

		beginRelease,
		async upsertCondition(row) {
			if (row.phase !== "active" && row.phase !== "prepared")
				await beginRelease(row, row.conditionId);
			const tokensJson = row.tokens ? JSON.stringify(row.tokens) : null;
			const fillsJson = row.lastFillAtByToken
				? JSON.stringify(row.lastFillAtByToken)
				: null;
			const expiresIso = row.expiresAt.toISOString();
			await writeMakerState(
				db,
				writerId,
				row,
				row.controlRevision,
				sql`insert into poly_maker_runtime_state (
          billing_account_id, environment, algorithm_id, condition_id,
          control_revision, config_hash, planner_digest, phase,
          event_id, event_slug, sport_tag, requires_live_period,
          start_ms, end_ms, tokens, armed_at_ms, entered_at_ms,
          spent_until_ms, rank_strikes, over_checks, last_fill_at_by_token,
          expires_at, updated_at
        ) select
          ${row.billingAccountId}, ${row.environment}, ${row.algorithmId}, ${row.conditionId},
          ${row.controlRevision}, ${row.configHash}, ${row.plannerDigest}, ${row.phase},
          ${row.eventId ?? null}, ${row.eventSlug ?? null}, ${row.sportTag ?? null}, ${row.requiresLivePeriod ?? false},
          ${row.startMs ?? null}, ${row.endMs ?? null}, ${tokensJson}::jsonb, ${row.armedAtMs ?? null}, ${row.enteredAtMs ?? null},
          ${row.spentUntilMs ?? null}, ${row.rankStrikes ?? 0}, ${row.overChecks ?? 0}, ${fillsJson}::jsonb,
          ${expiresIso}::timestamptz, now()
        from owner
        on conflict (billing_account_id, environment, algorithm_id, condition_id) do update set
          control_revision = excluded.control_revision,
          config_hash = excluded.config_hash,
          planner_digest = excluded.planner_digest,
          phase = excluded.phase,
          event_id = excluded.event_id,
          event_slug = excluded.event_slug,
          sport_tag = excluded.sport_tag,
          requires_live_period = excluded.requires_live_period,
          start_ms = excluded.start_ms,
          end_ms = excluded.end_ms,
          tokens = excluded.tokens,
          armed_at_ms = excluded.armed_at_ms,
          entered_at_ms = excluded.entered_at_ms,
          spent_until_ms = excluded.spent_until_ms,
          rank_strikes = excluded.rank_strikes,
          over_checks = excluded.over_checks,
          last_fill_at_by_token = excluded.last_fill_at_by_token,
          expires_at = excluded.expires_at,
          updated_at = now()
        where poly_maker_runtime_state.control_revision <= excluded.control_revision and (
          poly_maker_runtime_state.control_revision,
          poly_maker_runtime_state.config_hash,
          poly_maker_runtime_state.planner_digest,
          poly_maker_runtime_state.phase,
          poly_maker_runtime_state.event_id,
          poly_maker_runtime_state.event_slug,
          poly_maker_runtime_state.sport_tag,
          poly_maker_runtime_state.requires_live_period,
          poly_maker_runtime_state.start_ms,
          poly_maker_runtime_state.end_ms,
          poly_maker_runtime_state.tokens,
          poly_maker_runtime_state.armed_at_ms,
          poly_maker_runtime_state.entered_at_ms,
          poly_maker_runtime_state.spent_until_ms,
          poly_maker_runtime_state.rank_strikes,
          poly_maker_runtime_state.over_checks,
          poly_maker_runtime_state.last_fill_at_by_token,
          poly_maker_runtime_state.expires_at
        ) is distinct from (
          excluded.control_revision,
          excluded.config_hash,
          excluded.planner_digest,
          excluded.phase,
          excluded.event_id,
          excluded.event_slug,
          excluded.sport_tag,
          excluded.requires_live_period,
          excluded.start_ms,
          excluded.end_ms,
          excluded.tokens,
          excluded.armed_at_ms,
          excluded.entered_at_ms,
          excluded.spent_until_ms,
          excluded.rank_strikes,
          excluded.over_checks,
          excluded.last_fill_at_by_token,
          excluded.expires_at
        )`,
				"conditional",
				row.phase === "active" || row.phase === "prepared"
					? undefined
					: row.conditionId,
			);
		},

		async clearActiveForAccount(key, conditionId) {
			// Account Off and policy changes are already fenced by the control revision.
			await writeMakerState(
				db,
				writerId,
				key,
				key.controlRevision,
				sql`update poly_maker_runtime_state
        set phase = 'spent',
            entered_at_ms = null,
            spent_until_ms = coalesce(spent_until_ms, end_ms, start_ms),
            updated_at = now()
        where billing_account_id = ${key.billingAccountId}
          and environment = ${key.environment}
          and algorithm_id = ${key.algorithmId}
          and control_revision <= ${key.controlRevision ?? 2_147_483_647}
          ${conditionId === undefined ? sql`` : sql`and condition_id = ${conditionId}`}
          and phase = 'active' and exists(select 1 from owner)`,
			);
		},

		async pruneExpired(now = new Date()) {
			const cutoffIso = now.toISOString();
			return db.transaction(async (tx) => {
				await tx.execute(
					sql.raw(
						`SET LOCAL statement_timeout = ${RUNTIME_STATE_STATEMENT_TIMEOUT_MS}`,
					),
				);
				const deleted = await tx.execute(sql`with stale as (
          select billing_account_id, environment, algorithm_id, condition_id
          from poly_maker_runtime_state
          where expires_at < ${cutoffIso}::timestamptz
          limit ${RUNTIME_STATE_PRUNE_BATCH} for update skip locked
        )
        delete from poly_maker_runtime_state target
        using stale
        where target.billing_account_id = stale.billing_account_id
          and target.environment = stale.environment
          and target.algorithm_id = stale.algorithm_id
          and target.condition_id = stale.condition_id
        returning target.condition_id`);
				return Array.isArray(deleted) ? deleted.length : 0;
			});
		},
	};
}

export const MAKER_RUNTIME_STATE_STATEMENT_TIMEOUT_MS =
	RUNTIME_STATE_STATEMENT_TIMEOUT_MS;
