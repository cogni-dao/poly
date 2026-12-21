// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { Database } from "@cogni/db-client";
import { sql } from "drizzle-orm";

import {
	noteServiceReadTimeout,
	serviceReadStalledError,
} from "@/shared/db/service-read-stall";

export type MakerControlKey = {
	billingAccountId: string;
	environment: string;
	algorithmId: string;
};

export type MakerControlObservation = {
	observedRevision: number;
	leaderEpoch: number;
	buildSha: string;
	/** task.1791071152: the planner digest of the code this leader runs. */
	plannerDigest: string;
	stopStatus: "STOPPING" | "STOPPED" | "UNCONFIRMED" | "ENABLED";
	observedAt: Date;
};

export type MakerControlSlateWrite = {
	observedRevision: number;
	slateDigest: string;
	slate: Record<string, unknown>;
};

export type MakerControlRecord = {
	billingAccountId: string;
	environment: string;
	algorithmId: string;
	priorEnabled?: boolean;
	desiredEnabled: boolean;
	revision: number;
	config: unknown;
	riskStart: Date;
	updatedAt: Date;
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

type InFlightRead = {
	pending: PendingRead<unknown>;
	/** A caller's deadline expired while the read had not started on a backend. */
	missedUnstarted: boolean;
	/** Callers that joined after that miss; at most one (bug.5200). */
	lateJoins: number;
};

/** Service-role runtime port. Account API writes use the authorized tenant transaction. */
export function createMakerControlStore(db: Database, readDb: Database = db) {
	const inFlight = new Map<string, InFlightRead>();

	// bug.5200: a read that never reached a backend is joined at most once after a
	// caller's deadline missed it; later callers fail fast with service_read_stalled
	// instead of queueing behind it. The read-pool watchdog then recycles the client,
	// which settles (and evicts) the stuck read.
	const runBoundedRead = async <T>(
		key: string,
		start: () => PendingRead<T>,
	): Promise<T> => {
		let entry = inFlight.get(key);
		if (entry?.missedUnstarted && !isActiveBackendQuery(entry.pending)) {
			if (entry.lateJoins >= 1) {
				noteServiceReadTimeout(readDb);
				throw serviceReadStalledError();
			}
			entry.lateJoins += 1;
		}
		if (!entry) {
			const created: InFlightRead = {
				pending: start(),
				missedUnstarted: false,
				lateJoins: 0,
			};
			entry = created;
			inFlight.set(key, created);
			// Attach both handlers once so post-timeout driver errors never emit
			// UnhandledPromiseRejection, and only evict if this instance still owns key.
			const evict = () => {
				if (inFlight.get(key) === created) inFlight.delete(key);
			};
			void created.pending.then(evict, evict);
		}
		const owned = entry;
		const pending = owned.pending as PendingRead<T>;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				if (isActiveBackendQuery(pending)) {
					if (inFlight.get(key) === owned) inFlight.delete(key);
					void Promise.resolve(pending.cancel?.()).catch(() => {});
				} else {
					owned.missedUnstarted = true;
				}
				noteServiceReadTimeout(readDb);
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
					readDb.$client`select c.billing_account_id, c.environment, c.algorithm_id, c.desired_enabled, c.revision, c.config, c.risk_start, c.updated_at,
 (o.observed_revision=c.revision and o.stop_status='ENABLED') prior_enabled
 from poly_algorithm_controls c left join poly_algorithm_observations o using (billing_account_id,environment,algorithm_id)
 where c.algorithm_id = 'poly.market-maker.two-sided' and c.environment = ${environment} order by c.updated_at desc limit 101` as unknown as PendingRead<
						unknown[]
					>,
			);
			return (
				rows as unknown as Array<{
					billing_account_id: string;
					environment: string;
					algorithm_id: string;
					prior_enabled: boolean | null;
					desired_enabled: number;
					revision: number;
					config: unknown;
					risk_start: string | Date;
					updated_at: string | Date;
				}>
			)
				.slice(0, 100)
				.map((row) => ({
					billingAccountId: row.billing_account_id,
					environment: row.environment,
					algorithmId: row.algorithm_id,
					priorEnabled: row.prior_enabled === true,
					desiredEnabled: row.desired_enabled === 1,
					revision: row.revision,
					config: row.config,
					riskStart: controlTimestamp(row.risk_start),
					updatedAt: controlTimestamp(row.updated_at),
				}));
		},
		async setObservation(
			key: MakerControlKey,
			observation: MakerControlObservation,
		) {
			const observedAtIso = observation.observedAt.toISOString();
			await db.execute(sql`insert into poly_algorithm_observations (billing_account_id, environment, algorithm_id, observed_revision, leader_epoch, build_sha, planner_digest, stop_status, observed_at)
        select billing_account_id, environment, algorithm_id, revision, ${observation.leaderEpoch}, ${observation.buildSha}, ${observation.plannerDigest}, ${observation.stopStatus}, ${observedAtIso}::timestamptz
        from poly_algorithm_controls where billing_account_id = ${key.billingAccountId} and environment = ${key.environment} and algorithm_id = ${key.algorithmId} and revision = ${observation.observedRevision}
        on conflict (billing_account_id, environment, algorithm_id) do update set observed_revision = excluded.observed_revision, leader_epoch = excluded.leader_epoch, build_sha = excluded.build_sha, planner_digest = excluded.planner_digest, stop_status = excluded.stop_status, observed_at = excluded.observed_at
        where poly_algorithm_observations.observed_revision <= excluded.observed_revision and poly_algorithm_observations.observed_at <= excluded.observed_at`);
		},
		/**
		 * task.1791071193 (poly-service-pool-statements, Heartbeat): every due ENABLED lane's
		 * observation in ONE statement. INSERT first so the pool tracker names the maker
		 * table. One row per account (callers dedupe; a repeat key in one statement cannot
		 * update twice). Each row keeps the single-row guards: its control revision must
		 * still match, and an older revision or timestamp never overwrites a newer row.
		 */
		async setObservations(
			items: readonly {
				key: MakerControlKey;
				observation: MakerControlObservation;
			}[],
		) {
			if (items.length === 0) return;
			const rows = JSON.stringify(
				items.map(({ key, observation }) => ({
					billing_account_id: key.billingAccountId,
					environment: key.environment,
					algorithm_id: key.algorithmId,
					observed_revision: observation.observedRevision,
					leader_epoch: observation.leaderEpoch,
					build_sha: observation.buildSha,
					planner_digest: observation.plannerDigest,
					stop_status: observation.stopStatus,
					observed_at: observation.observedAt.toISOString(),
				})),
			);
			await db.execute(sql`insert into poly_algorithm_observations (billing_account_id, environment, algorithm_id, observed_revision, leader_epoch, build_sha, planner_digest, stop_status, observed_at)
        select c.billing_account_id, c.environment, c.algorithm_id, c.revision, v.leader_epoch, v.build_sha, v.planner_digest, v.stop_status, v.observed_at
        from jsonb_to_recordset(${rows}::jsonb) as v(billing_account_id text, environment text, algorithm_id text, observed_revision integer, leader_epoch integer, build_sha text, planner_digest text, stop_status text, observed_at timestamptz)
        join poly_algorithm_controls c on c.billing_account_id = v.billing_account_id and c.environment = v.environment and c.algorithm_id = v.algorithm_id and c.revision = v.observed_revision
        on conflict (billing_account_id, environment, algorithm_id) do update set observed_revision = excluded.observed_revision, leader_epoch = excluded.leader_epoch, build_sha = excluded.build_sha, planner_digest = excluded.planner_digest, stop_status = excluded.stop_status, observed_at = excluded.observed_at
        where poly_algorithm_observations.observed_revision <= excluded.observed_revision and poly_algorithm_observations.observed_at <= excluded.observed_at`);
		},
		async setObservationSlate(
			key: MakerControlKey,
			write: MakerControlSlateWrite,
		): Promise<boolean> {
			const updated = await db.execute(sql`update poly_algorithm_observations
        set slate = ${JSON.stringify(write.slate)}::jsonb, slate_digest = ${write.slateDigest}
        where billing_account_id = ${key.billingAccountId}
          and environment = ${key.environment}
          and algorithm_id = ${key.algorithmId}
          and observed_revision = ${write.observedRevision}
          and slate_digest is distinct from ${write.slateDigest}
        returning 1 as updated`);
			return Array.isArray(updated) && updated.length > 0;
		},
	};
}
