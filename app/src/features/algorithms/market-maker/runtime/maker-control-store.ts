// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/runtime/maker-control-store`
 * Purpose: Maker control rows: the leader's 1 s control read and the
 *   observation writes.
 * Scope: Statements and their bounds. No control logic.
 * Invariants: the rules live in the hub atom below (Maker control read
 *   isolation); this file never cancels on the leader session.
 * Side-effects: IO (database reads and writes)
 * Links: knowledge/poly-service-pool-design, work/items/bug.5293,
 *   work/items/bug.5200
 * @internal
 */

import type { Database } from "@cogni/db-client";
import { sql } from "drizzle-orm";
import {
	noteServiceReadTimeout,
	serviceReadStalledError,
} from "@/shared/db/service-read-stall";
import { EVENT_NAMES } from "@/shared/observability/events";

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
	/** bug.5306: revision of the last enable (trigger-written); null while Off. */
	enabledRevision?: number | null;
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

/** The leader session's tagged-template call (bug.5293); structural, no bootstrap import. */
export type MakerControlSql = (
	strings: TemplateStringsArray,
	...values: unknown[]
) => Promise<unknown[]>;

/** The job-leader lock session as the control poll sees it (bug.5293 REACH). */
export type MakerControlLeaderReader = {
	readMakerControls<T>(query: (sql: MakerControlSql) => T): T;
};

export type MakerControlConnection = "leader" | "read";

/** Thrown with code `leader_read_stalled` when a leader-session read never reached its backend. */
export const LEADER_READ_STALLED = "leader_read_stalled" as const;
const LEADER_SESSION_BROKEN = "leader_session_broken";

/** After this many consecutive failed leader polls the poll reads on `readDb` (bug.5293 FALLBACK). */
export const MAKER_CONTROL_LEADER_FAILURES_BEFORE_FALLBACK = 2;
/** While fallen back after failures, the poll retries the session this often (one heartbeat). */
export const MAKER_CONTROL_LEADER_RETRY_MS = 10_000;
/** The `poly.maker_control.connection` summary window. */
export const MAKER_CONTROL_CONNECTION_WINDOW_MS = 60_000;

type FallbackReason = "no_session" | "failures" | "broken";

function leaderReadStalledError(): Error & { code: string } {
	return Object.assign(new Error(LEADER_READ_STALLED), {
		code: LEADER_READ_STALLED,
	});
}

function tagConnection(error: unknown, connection: MakerControlConnection) {
	if (typeof error === "object" && error !== null) {
		try {
			(error as { connection?: MakerControlConnection }).connection =
				connection;
		} catch {
			// Frozen error object: the line simply lacks the field.
		}
	}
	return error;
}

type InFlightRead = {
	pending: PendingRead<unknown>;
	/** A caller's deadline expired while the read had not started on a backend. */
	missedUnstarted: boolean;
	/** Callers that joined after that miss; at most one (bug.5200). */
	lateJoins: number;
};

export type MakerControlStoreOptions = {
	/**
	 * bug.5293 (poly-service-pool-design, REACH): the job-leader lock session
	 * while this pod leads with a fresh heartbeat, else `null`. Resolved on
	 * every poll. Absent = every poll reads on `readDb` (pre-bug.5293).
	 */
	leaderSession?: () => MakerControlLeaderReader | null;
	/** Sink for the per-minute `poly.maker_control.connection` line. */
	emit?: (fields: Record<string, unknown>, message: string) => void;
	/** Wall clock for the fallback retry and the summary window; default `Date.now`. */
	nowMs?: () => number;
};

/** Service-role runtime port. Account API writes use the authorized tenant transaction. */
export function createMakerControlStore(
	db: Database,
	readDb: Database = db,
	options: MakerControlStoreOptions = {},
) {
	const inFlight = new Map<string, InFlightRead>();
	const nowMs = options.nowMs ?? Date.now;

	// bug.5293 FALLBACK state. A new session object (handover, re-created
	// session) starts a new generation: its pending-read key differs, so a stuck
	// read of an old session can never fail-fast the new one, and the failure
	// count starts over.
	let leaderSeen: MakerControlLeaderReader | null = null;
	let leaderGeneration = 0;
	let leaderFailures = 0;
	let lastLeaderAttemptAtMs = Number.NEGATIVE_INFINITY;
	let current: MakerControlConnection | null = null;
	let windowStartMs = nowMs();
	const windowCounts = {
		leader_polls: 0,
		read_polls: 0,
		leader_failed: 0,
		fallback_no_session: 0,
		fallback_failures: 0,
		fallback_broken: 0,
	};
	const flushWindow = (atMs: number) => {
		if (atMs - windowStartMs < MAKER_CONTROL_CONNECTION_WINDOW_MS) return;
		if (options.emit && current !== null) {
			options.emit(
				{
					event: EVENT_NAMES.POLY_MAKER_CONTROL_CONNECTION,
					connection: current,
					window_ms: Math.round(atMs - windowStartMs),
					...windowCounts,
				},
				"maker control read connection",
			);
		}
		windowStartMs = atMs;
		for (const k of Object.keys(windowCounts) as Array<
			keyof typeof windowCounts
		>)
			windowCounts[k] = 0;
	};

	// bug.5200: a read that never reached a backend is joined at most once after a
	// caller's deadline missed it; later callers fail fast with service_read_stalled
	// instead of queueing behind it. The read-pool watchdog then recycles the client,
	// which settles (and evicts) the stuck read.
	// bug.5293 NO_CLIENT_CANCEL: on the leader session the deadline only rejects the
	// caller. It never cancels (a cancel could kill the heartbeat's lock probe) and
	// never feeds the read-pool watchdog; the session's 2 s statement_timeout ends
	// the statement server-side.
	const runBoundedRead = async <T>(
		key: string,
		start: () => PendingRead<T>,
		connection: MakerControlConnection = "read",
	): Promise<T> => {
		const onRead = connection === "read";
		let entry = inFlight.get(key);
		if (entry?.missedUnstarted && !isActiveBackendQuery(entry.pending)) {
			if (entry.lateJoins >= 1) {
				if (!onRead) throw leaderReadStalledError();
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
				if (onRead && isActiveBackendQuery(pending)) {
					if (inFlight.get(key) === owned) inFlight.delete(key);
					void Promise.resolve(pending.cancel?.()).catch(() => {});
				} else if (!isActiveBackendQuery(pending)) {
					owned.missedUnstarted = true;
				}
				if (onRead) noteServiceReadTimeout(readDb);
				reject(readTimeoutError());
			}, MAKER_CONTROL_READ_TIMEOUT_MS);
		});
		try {
			return await Promise.race([pending, deadline]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	};

	const listControlsQuery = (client: MakerControlSql, environment: string) =>
		client`select c.billing_account_id, c.environment, c.algorithm_id, c.desired_enabled, c.revision, c.enabled_revision, c.config, c.risk_start, c.updated_at,
 (o.observed_revision=c.revision and o.stop_status='ENABLED') prior_enabled
 from poly_algorithm_controls c left join poly_algorithm_observations o using (billing_account_id,environment,algorithm_id)
 where c.algorithm_id = 'poly.market-maker.two-sided' and c.environment = ${environment} order by c.updated_at desc limit 101` as unknown as PendingRead<
			unknown[]
		>;

	const readOn = async (
		connection: MakerControlConnection,
		key: string,
		start: () => PendingRead<unknown[]>,
	): Promise<unknown[]> => {
		current = connection;
		windowCounts[connection === "leader" ? "leader_polls" : "read_polls"] += 1;
		try {
			return await runBoundedRead(key, start, connection);
		} catch (error) {
			throw tagConnection(error, connection);
		}
	};

	const readOnReadDb = (environment: string, reason: FallbackReason) => {
		windowCounts[`fallback_${reason}`] += 1;
		return readOn("read", `listMakerControls:${environment}:read`, () =>
			listControlsQuery(
				readDb.$client as unknown as MakerControlSql,
				environment,
			),
		);
	};

	/** bug.5293 REACH + FALLBACK: the leader session when usable, else `readDb`. */
	const readControls = async (environment: string): Promise<unknown[]> => {
		const atMs = nowMs();
		flushWindow(atMs);
		if (!options.leaderSession) {
			return readOn("read", `listMakerControls:${environment}:read`, () =>
				listControlsQuery(
					readDb.$client as unknown as MakerControlSql,
					environment,
				),
			);
		}
		let leader: MakerControlLeaderReader | null = null;
		try {
			leader = options.leaderSession();
		} catch {
			leader = null;
		}
		if (!leader) return readOnReadDb(environment, "no_session");
		if (leader !== leaderSeen) {
			leaderSeen = leader;
			leaderGeneration += 1;
			leaderFailures = 0;
		}
		if (
			leaderFailures >= MAKER_CONTROL_LEADER_FAILURES_BEFORE_FALLBACK &&
			atMs - lastLeaderAttemptAtMs < MAKER_CONTROL_LEADER_RETRY_MS
		)
			return readOnReadDb(environment, "failures");
		lastLeaderAttemptAtMs = atMs;
		const session = leader;
		const key = `listMakerControls:${environment}:leader:${leaderGeneration}`;
		let started: PendingRead<unknown[]> | undefined;
		try {
			started = inFlight.has(key)
				? undefined
				: session.readMakerControls((client) =>
						listControlsQuery(client, environment),
					);
		} catch (error) {
			if (
				typeof error === "object" &&
				error !== null &&
				(error as { code?: unknown }).code === LEADER_SESSION_BROKEN
			)
				return readOnReadDb(environment, "broken");
			current = "leader";
			windowCounts.leader_polls += 1;
			windowCounts.leader_failed += 1;
			leaderFailures += 1;
			throw tagConnection(error, "leader");
		}
		try {
			const rows = await readOn("leader", key, () => {
				if (started) return started;
				return session.readMakerControls((client) =>
					listControlsQuery(client, environment),
				);
			});
			leaderFailures = 0;
			return rows;
		} catch (error) {
			windowCounts.leader_failed += 1;
			leaderFailures += 1;
			throw error;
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
			const rows = await readControls(environment);
			return (
				rows as unknown as Array<{
					billing_account_id: string;
					environment: string;
					algorithm_id: string;
					prior_enabled: boolean | null;
					desired_enabled: number;
					revision: number;
					enabled_revision: number | null;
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
					enabledRevision: row.enabled_revision ?? null,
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
