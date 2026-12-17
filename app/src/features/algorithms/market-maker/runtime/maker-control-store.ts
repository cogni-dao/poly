// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { Database } from "@cogni/db-client";
import { sql } from "drizzle-orm";
import { executeMakerStatement, writeMakerState } from "./maker-writer";

export type MakerControlKey = {
	billingAccountId: string;
	environment: string;
	algorithmId: string;
};

export type MakerControlStopStatus =
	| "STOPPING"
	| "STOPPED"
	| "UNCONFIRMED"
	| "ENABLED";

export type MakerControlObservation = {
	observedRevision: number;
	leaderEpoch: number;
	buildSha: string;
	stopStatus: MakerControlStopStatus;
	observedAt: Date;
	haltReason?: string | null;
	haltNightStartMs?: number | null;
	haltRevision?: number | null;
	haltRiskStartMs?: number | null;
	haltLossBudgetUsd?: number | null;
	haltNightLossStopUsd?: number | null;
};

export type MakerHaltStateWrite = {
	reason: string | null;
	nightStartMs: number | null;
	revision: number;
	riskStartMs: number | null;
	lossBudgetUsd: number | null;
	nightLossStopUsd?: number | null;
};

export type MakerControlSlateWrite = {
	observedRevision: number;
	slateDigest: string;
	slate: Record<string, unknown>;
};

export type MakerControlRecord = {
	writerId?: string | null;
	handoverUnconfirmed?: boolean;
	billingAccountId: string;
	environment: string;
	algorithmId: string;
	desiredEnabled: boolean;
	revision: number;
	config: unknown;
	riskStart: Date;
	updatedAt: Date;
	priorObservedRevision?: number | null;
	priorStopStatus?: MakerControlStopStatus | null;
	haltReason?: string | null;
	haltNightStartMs?: number | null;
	haltRevision?: number | null;
	haltRiskStartMs?: number | null;
	haltLossBudgetUsd?: number | null;
	haltNightLossStopUsd?: number | null;
};

function controlTimestamp(value: string | Date): Date {
	const date = value instanceof Date ? value : new Date(value);
	if (!Number.isFinite(date.getTime()))
		throw new Error("Invalid maker control timestamp");
	return date;
}

export const MAKER_CONTROL_READ_TIMEOUT_MS = 2_500;

type PendingRead<T> = Promise<T> & {
	cancel?: () => unknown;
	state?: { pid?: number | null } | null;
	active?: boolean;
};

function isActiveBackendQuery(pending: PendingRead<unknown>): boolean {
	// postgres@3.4.9 sets q.state and q.active = true only inside execute() for the active
	// backend query. Cancelling while connecting (state unset) strands sockets in
	// queues.connecting until max_lifetime; cancelling pipelined sent queries (active false)
	// hits the connection.js sent-shift overwrite bug.
	return Boolean(pending.state && pending.active);
}

function readTimeoutError(): Error & { code: string } {
	return Object.assign(new Error("canceling statement due to user request"), {
		code: "57014",
	});
}

/** Service-role runtime port. Account API writes use the authorized tenant transaction. */
export function createMakerControlStore(
	db: Database,
	readDb: Database = db,
	// Unbound readers cannot match a writer, even on an unclaimed row.
	writerId: string | null = null,
) {
	const inFlight = new Map<string, PendingRead<unknown>>();

	const runBoundedRead = async <T>(
		key: string,
		start: () => PendingRead<T>,
	): Promise<T> => {
		let pending = inFlight.get(key) as PendingRead<T> | undefined;
		if (!pending) {
			pending = start();
			inFlight.set(key, pending);
			// Attach both handlers once so post-timeout driver errors never emit
			// UnhandledPromiseRejection, and only evict if this instance still owns key.
			void pending.then(
				() => {
					if (inFlight.get(key) === pending) inFlight.delete(key);
				},
				() => {
					if (inFlight.get(key) === pending) inFlight.delete(key);
				},
			);
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				if (isActiveBackendQuery(pending)) {
					if (inFlight.get(key) === pending) inFlight.delete(key);
					void Promise.resolve(pending.cancel?.()).catch(() => {});
				}
				reject(readTimeoutError());
			}, MAKER_CONTROL_READ_TIMEOUT_MS);
		});
		try {
			return await Promise.race([pending, deadline]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	};

	return {
		// Arm before reading marks. A missing result might have been a sticky
		// breach, even if the next mark recovers. No lock spans the remote read.
		async beginRiskCheck(
			key: MakerControlKey,
			revision: number,
			token: string,
			budget: number,
		) {
			const rows = await executeMakerStatement(
				db,
				sql`update poly_algorithm_controls
        set maker_risk_check = jsonb_build_object('token', ${token}::uuid,
          'revision', revision, 'budget', ${budget}::double precision,
          'started', clock_timestamp())
        where billing_account_id = ${key.billingAccountId} and environment = ${key.environment}
          and algorithm_id = ${key.algorithmId} and revision = ${revision}
          and maker_writer_id = ${writerId}::uuid and not maker_handover_unconfirmed
          and maker_risk_check is null returning 1`,
			);
			if (!rows.length) throw new Error("maker_risk_check_unconfirmed");
		},
		async finishRiskCheck(key: MakerControlKey, token: string) {
			// A lost acknowledgement can be retried. A prior check may never
			// acknowledge a different check, even in the same writer generation.
			const rows = await executeMakerStatement(
				db,
				sql`update poly_algorithm_controls
        set maker_risk_check = null
        where billing_account_id = ${key.billingAccountId} and environment = ${key.environment}
          and algorithm_id = ${key.algorithmId} and maker_writer_id = ${writerId}::uuid
          and not maker_handover_unconfirmed
          and (maker_risk_check is null or maker_risk_check->>'token' = ${token})
        returning 1`,
			);
			if (!rows.length) throw new Error("maker_risk_check_unconfirmed");
		},
		async repairHandover(key: MakerControlKey, revision: number) {
			// Both possible stops must have expired. Risk start is immutable.
			// Neither a new revision nor an improved mark proves a missed stop safe.
			const rows = await executeMakerStatement(
				db,
				sql`update poly_algorithm_controls
        set maker_risk_check = null, maker_handover_unconfirmed = false
        where billing_account_id = ${key.billingAccountId} and environment = ${key.environment}
          and algorithm_id = ${key.algorithmId} and revision = ${revision}
          and maker_writer_id = ${writerId}::uuid and maker_handover_unconfirmed
          and jsonb_typeof(config #> '{risk,lossBudgetUsd}') = 'number'
          and (config #>> '{risk,lossBudgetUsd}')::numeric > 0
          and (maker_risk_check->>'budget')::numeric <> (config #>> '{risk,lossBudgetUsd}')::numeric
          and (maker_risk_check->>'inherited')::timestamptz <
            (date_trunc('day', (now() at time zone 'UTC') - interval '12 hours')
              + interval '12 hours') at time zone 'UTC'
        returning 1`,
			);
			return rows.length === 1;
		},
		async getControl(
			billingAccountId: string,
			environment: string,
			algorithmId: string,
		) {
			const rows = await runBoundedRead(
				`getControl:${JSON.stringify([billingAccountId, environment, algorithmId])}`,
				() =>
					readDb.$client`select desired_enabled, revision from poly_algorithm_controls where billing_account_id = ${billingAccountId} and environment = ${environment} and algorithm_id = ${algorithmId}` as unknown as PendingRead<
						Array<{ desired_enabled: number; revision: number }>
					>,
			);
			const row = rows[0] as
				| { desired_enabled: number; revision: number }
				| undefined;
			return row
				? { desiredEnabled: row.desired_enabled === 1, revision: row.revision }
				: null;
		},
		async listMakerControls(
			environment: string,
		): Promise<MakerControlRecord[]> {
			const rows = await runBoundedRead(
				`listMakerControls:${environment}`,
				() =>
					readDb.$client`select c.billing_account_id, c.environment, c.algorithm_id, c.desired_enabled, c.revision, c.config, c.risk_start, c.updated_at, c.maker_writer_id, c.maker_handover_unconfirmed, o.observed_revision as prior_observed_revision, o.stop_status as prior_stop_status, o.halt_reason, o.halt_night_start_ms, o.halt_revision, o.halt_risk_start_ms, o.halt_loss_budget_usd, o.halt_night_loss_stop_usd
            from poly_algorithm_controls c
            left join poly_algorithm_observations o
              on o.billing_account_id = c.billing_account_id
             and o.environment = c.environment
             and o.algorithm_id = c.algorithm_id
            where c.algorithm_id = 'poly.market-maker.two-sided' and c.environment = ${environment}
            order by c.updated_at desc
            limit 101` as unknown as PendingRead<unknown[]>,
			);
			const toNum = (v: unknown): number | null => {
				if (v === null || v === undefined) return null;
				const n = typeof v === "number" ? v : Number(v);
				return Number.isFinite(n) ? n : null;
			};
			return (
				rows as unknown as Array<{
					billing_account_id: string;
					environment: string;
					algorithm_id: string;
					desired_enabled: number;
					revision: number;
					config: unknown;
					risk_start: string | Date;
					updated_at: string | Date;
					maker_writer_id: string | null;
					maker_handover_unconfirmed: boolean;
					prior_observed_revision?: number | null;
					prior_stop_status?: MakerControlStopStatus | null;
					halt_reason?: string | null;
					halt_night_start_ms?: string | number | null;
					halt_revision?: number | null;
					halt_risk_start_ms?: string | number | null;
					halt_loss_budget_usd?: string | number | null;
					halt_night_loss_stop_usd?: string | number | null;
				}>
			)
				.slice(0, 100)
				.map((row) => ({
					billingAccountId: row.billing_account_id,
					environment: row.environment,
					algorithmId: row.algorithm_id,
					desiredEnabled: row.desired_enabled === 1,
					revision: row.revision,
					config: row.config,
					riskStart: controlTimestamp(row.risk_start),
					updatedAt: controlTimestamp(row.updated_at),
					writerId: row.maker_writer_id,
					handoverUnconfirmed: row.maker_handover_unconfirmed,
					...(row.prior_observed_revision !== undefined
						? { priorObservedRevision: row.prior_observed_revision }
						: {}),
					...(row.prior_stop_status !== undefined
						? { priorStopStatus: row.prior_stop_status }
						: {}),
					...(row.halt_reason !== undefined
						? { haltReason: row.halt_reason }
						: {}),
					...(row.halt_night_start_ms !== undefined
						? { haltNightStartMs: toNum(row.halt_night_start_ms) }
						: {}),
					...(row.halt_revision !== undefined
						? { haltRevision: row.halt_revision }
						: {}),
					...(row.halt_risk_start_ms !== undefined
						? { haltRiskStartMs: toNum(row.halt_risk_start_ms) }
						: {}),
					...(row.halt_loss_budget_usd !== undefined
						? { haltLossBudgetUsd: toNum(row.halt_loss_budget_usd) }
						: {}),
					...(row.halt_night_loss_stop_usd !== undefined
						? { haltNightLossStopUsd: toNum(row.halt_night_loss_stop_usd) }
						: {}),
				}));
		},
		async getObservation(
			key: MakerControlKey,
		): Promise<MakerControlObservation | null> {
			const rows = await runBoundedRead(
				`getObservation:${JSON.stringify([key.billingAccountId, key.environment, key.algorithmId])}`,
				() =>
					readDb.$client`select observed_revision, leader_epoch, build_sha, stop_status, observed_at, halt_reason, halt_night_start_ms, halt_revision, halt_risk_start_ms, halt_loss_budget_usd, halt_night_loss_stop_usd
            from poly_algorithm_observations
            where billing_account_id = ${key.billingAccountId}
              and environment = ${key.environment}
              and algorithm_id = ${key.algorithmId}` as unknown as PendingRead<
						Array<Record<string, unknown>>
					>,
			);
			const row = rows[0];
			if (!row) return null;
			const toNum = (v: unknown): number | null => {
				if (v === null || v === undefined) return null;
				const n = typeof v === "number" ? v : Number(v);
				return Number.isFinite(n) ? n : null;
			};
			return {
				observedRevision: Number(row.observed_revision),
				leaderEpoch: Number(row.leader_epoch),
				buildSha: String(row.build_sha),
				stopStatus: row.stop_status as MakerControlStopStatus,
				observedAt: controlTimestamp(row.observed_at as string | Date),
				haltReason:
					typeof row.halt_reason === "string" ? row.halt_reason : null,
				haltNightStartMs: toNum(row.halt_night_start_ms),
				haltRevision: toNum(row.halt_revision),
				haltRiskStartMs: toNum(row.halt_risk_start_ms),
				haltLossBudgetUsd: toNum(row.halt_loss_budget_usd),
				haltNightLossStopUsd: toNum(row.halt_night_loss_stop_usd),
			};
		},
		async setHaltState(
			key: MakerControlKey,
			halt: MakerHaltStateWrite & {
				leaderEpoch?: number;
				buildSha?: string;
			},
		) {
			const nowIso = new Date().toISOString();
			const epoch = halt.leaderEpoch ?? 0;
			const sha = halt.buildSha ?? "";
			await writeMakerState(
				db,
				writerId,
				key,
				halt.revision,
				sql`insert into poly_algorithm_observations (
          billing_account_id, environment, algorithm_id,
          observed_revision, leader_epoch, build_sha, stop_status, observed_at,
          halt_reason, halt_night_start_ms, halt_revision, halt_risk_start_ms, halt_loss_budget_usd, halt_night_loss_stop_usd
        )
        select billing_account_id, environment, algorithm_id,
          revision, ${epoch}, ${sha}, 'ENABLED', ${nowIso}::timestamptz,
          ${halt.reason}, ${halt.nightStartMs}, ${halt.revision}, ${halt.riskStartMs}, ${halt.lossBudgetUsd}, ${halt.nightLossStopUsd ?? null}
        from owner
        on conflict (billing_account_id, environment, algorithm_id) do update set
          halt_reason = excluded.halt_reason,
          halt_night_start_ms = excluded.halt_night_start_ms,
          halt_revision = excluded.halt_revision,
          halt_risk_start_ms = excluded.halt_risk_start_ms,
          halt_loss_budget_usd = excluded.halt_loss_budget_usd,
          halt_night_loss_stop_usd = excluded.halt_night_loss_stop_usd
        where poly_algorithm_observations.observed_revision <= excluded.halt_revision`,
				"requireChange",
			);
		},
		async setObservation(
			key: MakerControlKey,
			observation: MakerControlObservation,
		) {
			const observedAtIso = observation.observedAt.toISOString();
			await writeMakerState(
				db,
				writerId,
				key,
				observation.observedRevision,
				sql`insert into poly_algorithm_observations (billing_account_id, environment, algorithm_id, observed_revision, leader_epoch, build_sha, stop_status, observed_at)
        select billing_account_id, environment, algorithm_id, revision, ${observation.leaderEpoch}, ${observation.buildSha}, ${observation.stopStatus}, ${observedAtIso}::timestamptz
        from owner
        on conflict (billing_account_id, environment, algorithm_id) do update set observed_revision = excluded.observed_revision, leader_epoch = excluded.leader_epoch, build_sha = excluded.build_sha, stop_status = excluded.stop_status, observed_at = excluded.observed_at
        where poly_algorithm_observations.observed_revision <= excluded.observed_revision and poly_algorithm_observations.observed_at <= excluded.observed_at`,
				"observation",
			);
		},
		async setObservationSlate(
			key: MakerControlKey,
			write: MakerControlSlateWrite,
		): Promise<boolean> {
			return writeMakerState(
				db,
				writerId,
				key,
				write.observedRevision,
				sql`update poly_algorithm_observations
        set slate = ${JSON.stringify(write.slate)}::jsonb, slate_digest = ${write.slateDigest}
        where billing_account_id = ${key.billingAccountId}
          and environment = ${key.environment}
          and algorithm_id = ${key.algorithmId}
          and observed_revision = ${write.observedRevision}
          and slate_digest is distinct from ${write.slateDigest} and exists(select 1 from owner)`,
				"observation",
			);
		},
	};
}
