// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/job-leader-elector`
 * Purpose: Single-writer leader election for ALL in-process background jobs
 *   (task.5016). One session-level Postgres advisory lock —
 *   `pg_try_advisory_lock(hashtext('poly:job-runner'))` — is the whole
 *   leadership domain: the pod holding it runs every job container.ts
 *   starts (mirror polls, order/targets reconcilers, resting sweep,
 *   auto-wrap, trader-observation, market-outcome, price-history,
 *   top-wallet-stats, redeem pipelines); every other pod stands by.
 * Scope: Pure state machine over an injected `LeaderLockSession` port.
 *   Owns cadence (standby retry + leader heartbeat on one timer), state
 *   transitions, and leader logs. Does NOT open connections (the
 *   `@/adapters/server/db/job-leader-lock.client` adapter does), does NOT
 *   know which jobs exist (container.ts injects start/stop closures).
 * Invariants:
 *   - ONE_LEADERSHIP_DOMAIN: a single lock key gates ALL jobs. No per-job
 *     locks — partial leadership (pod A runs the mirror, pod B runs the
 *     sweep) is a strictly harder failure surface than one writer pod.
 *   - HEARTBEAT_IS_REACQUIRE: the leader's liveness probe re-runs
 *     `tryAcquire()` on the SAME session. Session-level advisory locks are
 *     re-entrant, so the holder gets `true` (hold-count bump — released
 *     wholesale by session end, never one-by-one); a session that silently
 *     died/reconnected either reacquires the free lock (still sole leader,
 *     keep going) or sees `false`/an error (another pod won → demote). This
 *     makes the probe a lock ASSERTION, not just a `SELECT 1`.
 *   - LOSS_STOPS_JOBS: any heartbeat failure → `stopJobs()` BEFORE the
 *     session is disposed, then standby. Split-brain exposure is bounded by
 *     one heartbeat interval (default 10s) — same class of window as k8s
 *     lease-based election; double-placement is additionally backstopped by
 *     the `one_open_per_market` partial unique index.
 *   - IDEMPOTENT_TRANSITIONS: `startJobs` fires only on a standby→leader
 *     edge, `stopJobs` only on a leader→standby edge; container.ts job
 *     starts/stops are epoch-guarded so a stop that races a mid-boot start
 *     wins (see `_jobsEpoch` in container.ts).
 *   - TIMERS_UNREF: the retry/heartbeat timer never holds the process open
 *     (tests, `next build` workers).
 *   - CACHES_STAY_PER_REPLICA: this elects WRITERS only. The in-process
 *     coalesce/TTL read caches (`@features/wallet-analysis/server/coalesce`,
 *     `dashboard-route-cache.ts`) remain per-replica by design — a second
 *     replica only degrades cache hit rate, never correctness.
 * Side-effects: timers, logs; IO only through the injected session port.
 *   - FENCE_BEFORE_TAKEOVER (bug.5066): every lock probe is bounded
 *     (`probeTimeoutMs`); a probe that times out is a failed probe, so a holder
 *     cut off from the database demotes (jobs stopped FIRST) before the server's
 *     idle timeout frees the lock for a standby. See DEFAULT_LEADER_PROBE_TIMEOUT_MS.
 * Links: work/items/task.5016,
 *   knowledge/poly-service-pool-design (leaderSession for the maker control poll),
 *   src/adapters/server/db/job-leader-lock.client.ts (session adapter),
 *   src/features/trading/order-ledger.ts (advisory keyspace note),
 *   src/bootstrap/jobs/syncGovernanceSchedules.job.ts (sibling
 *   `hashtext('governance_sync')` session lock)
 * @public
 */

/**
 * The documented advisory-lock key string. `hashtext(...)` of this literal is
 * the int4 lock id. Shared keyspace with the repo's other advisory locks
 * (`governance_sync`, order-ledger / wallet-provision xact locks) — collision
 * analysis lives next to the xact-lock usage in order-ledger.ts and is
 * asserted (vs `governance_sync`) in the component test.
 */
export const JOB_LEADER_LOCK_KEY_TEXT = "poly:job-runner";

/** Standby cadence — how often a non-leader retries acquisition. */
export const DEFAULT_LEADER_RETRY_INTERVAL_MS = 20_000;
/** Leader cadence — how often the holder re-asserts the lock (loss bound). */
export const DEFAULT_LEADER_HEARTBEAT_INTERVAL_MS = 10_000;

/**
 * Fence: a lock probe that has not answered within this long is treated as a
 * failed probe (bug.5066). A partitioned holder's query is never ACKed, so without
 * a bound `tryAcquire()` hangs until the kernel gives up on the socket (~15 min,
 * tcp_retries2) while the holder keeps `leader=true` and its jobs running, long
 * after the server (see LEADER_SESSION_IDLE_TIMEOUT_MS) freed the lock and a
 * standby took over: two leaders.
 *
 * FENCE_BEFORE_TAKEOVER: the holder demotes no later than one heartbeat plus this
 * timeout after its last answered probe; the server frees the lock no earlier than
 * LEADER_SESSION_IDLE_TIMEOUT_MS after that same moment. So
 *   heartbeat + probe timeout  <  idle timeout
 * (10s + 20s = 30s < 60s) and the old holder has stopped its jobs before any
 * standby can acquire. Asserted in tests/unit/bootstrap/job-leader-elector.test.ts.
 */
export const DEFAULT_LEADER_PROBE_TIMEOUT_MS =
	2 * DEFAULT_LEADER_HEARTBEAT_INTERVAL_MS;

/**
 * How long the SERVER lets a leader-lock session sit idle before it ends it
 * (`idle_session_timeout`, bug.5066). Every live session talks at least once per
 * retry interval (standby) or heartbeat interval (leader), so three retry intervals
 * of silence means the holder is dead or frozen: the server ends the session and
 * Postgres releases its advisory lock. Without it, a holder whose TCP session dies
 * silently (an Akash lease closed, a pod killed behind NAT) keeps the lock until
 * Postgres' kernel-default keepalive notices — tcp_keepalives_idle 7200s + 9 x 75s
 * = ~2h11m — and no pod runs the background jobs meanwhile.
 */
export const LEADER_SESSION_IDLE_TIMEOUT_MS =
	3 * DEFAULT_LEADER_RETRY_INTERVAL_MS;

/**
 * One pinned Postgres session holding (or trying for) the advisory lock.
 * Implementations MUST pin a single backend session — the lock is
 * session-scoped, so a pooled client that transparently swaps connections
 * would hold the lock on a session nobody probes.
 */
export interface LeaderLockSession {
	/**
	 * `SELECT pg_try_advisory_lock(hashtext(<key>))` on the pinned session.
	 * Non-blocking. Throws when the session/connection is unusable.
	 */
	tryAcquire(): Promise<boolean>;
	/**
	 * Best-effort teardown: advisory-unlock-all + close the connection.
	 * MUST swallow its own errors (a dead connection is the common case).
	 */
	dispose(): Promise<void>;
	/**
	 * Backend counts as the DATABASE reports them (pg_stat_activity), read on
	 * this session's own connection (bug.5066). Never throws; `undefined` when
	 * unavailable. Optional so unit-test fakes stay flat.
	 */
	backendStats?(): Promise<LeaderBackendStats | undefined>;
	/**
	 * QUALIFIED_BUILD_LEADS (task.1791071116): another live leader-lock session of
	 * a DIFFERENT build, in this database, whose operator qualification is LATER
	 * than this session's (an unqualified session counts as 0), or `null`.
	 * Bounded and never throws; `null` when unknown, so a failed read keeps
	 * today's behavior. Optional so unit-test fakes stay flat.
	 */
	newerContender?(): Promise<LeaderContender | null>;
	/**
	 * Advertise this pod's verified qualification (operator `iat`) on the
	 * session so other pods can see it. Never throws. Optional for fakes.
	 */
	advertiseQualified?(iat: number): Promise<void>;
	/**
	 * bug.5293 (poly-service-pool-design, REACH): run one maker control read on
	 * this session's pinned connection, beside the heartbeat. Throws
	 * `leader_session_broken` synchronously once the connection has closed and
	 * never re-dials (DEAD_SESSION_IS_NEVER_QUERIED). The caller never cancels
	 * the returned query: a cancel could land on the heartbeat. Optional so
	 * unit-test fakes stay flat.
	 */
	readMakerControls?<T>(query: (sql: PinnedSql) => T): T;
}

/** The pinned connection's tagged-template call, as the control read uses it. */
export type PinnedSql = (
	strings: TemplateStringsArray,
	...values: unknown[]
) => Promise<unknown[]>;

/** What `leaderSession()` hands the maker control store (bug.5293). */
export interface LeaderControlReader {
	readMakerControls<T>(query: (sql: PinnedSql) => T): T;
}

export const LEADER_SESSION_BROKEN = "leader_session_broken" as const;

/** A qualified newer build's leader-lock session seen in pg_stat_activity. */
export interface LeaderContender {
	build: string;
	/** Operator challenge `iat` of that pod's qualification readback; 0 = unqualified. */
	qualifiedIat: number;
}

/** Standby retry while this pod is qualified, so handover lands in seconds. */
export const QUALIFIED_STANDBY_RETRY_INTERVAL_MS = 2_000;

/**
 * Real Postgres backends, from pg_stat_activity. Compare `pod` with the
 * pod's budget (service pool + read pool + this leader connection): a
 * number above it is a leak, whatever the client-side bookkeeping says.
 */
export interface LeaderBackendStats {
	/** Client backends of this session's role, all pods. Compare with the role CONNECTION LIMIT. */
	role: number;
	/** Of those, backends from this session's client address (this pod, or the NAT address it shares). */
	pod: number;
	/** Of those, backends carrying the leader-lock application_name — expected 1 per pod. */
	leader: number;
}

/** Minimal structural logger (pino-compatible) so unit tests fake it flat. */
export interface ElectorLogger {
	info(obj: Record<string, unknown>, msg?: string): void;
	warn(obj: Record<string, unknown>, msg?: string): void;
	error(obj: Record<string, unknown>, msg?: string): void;
}

export interface JobLeaderElectorDeps {
	/** Opens a fresh pinned session. Called lazily + after every session loss. */
	createSession: () => Promise<LeaderLockSession>;
	/** Start ALL background jobs (the existing container.ts start paths). */
	startJobs: () => void;
	/** Stop ALL background jobs. Must be safe to call when none are running. */
	stopJobs: () => void;
	logger: ElectorLogger;
	/** Pod-identifying string for the leader logs (hostname#pid, pod name…). */
	instanceId: string;
	retryIntervalMs?: number;
	heartbeatIntervalMs?: number;
	/** Bound on one lock probe (FENCE_BEFORE_TAKEOVER). Default `DEFAULT_LEADER_PROBE_TIMEOUT_MS`. */
	probeTimeoutMs?: number;
	/**
	 * QUALIFIED_BUILD_LEADS: this process's verified qualification `iat`, or 0.
	 * Absent = never qualified (today's behavior).
	 */
	qualifiedIat?: () => number;
	/** Clock for `leaderSession()` freshness; default `Date.now`. */
	now?: () => number;
	/** Wake-up registration for the moment this process is qualified. */
	onQualified?: (listener: () => void) => void;
	/**
	 * FENCE_BEFORE_UNLOCK: settles when the stops fired by `stopJobs` have
	 * finished their in-flight sends. A yield awaits it (bounded by
	 * `YIELD_DRAIN_TIMEOUT_MS`) before releasing the lock.
	 */
	drainJobs?: () => Promise<void>;
}

/** Longest a yielding leader waits for in-flight sends before unlocking. */
export const YIELD_DRAIN_TIMEOUT_MS = 15_000;

export interface JobLeaderElectorHandle {
	/** True while this instance holds the lock and its jobs are started. */
	isLeader(): boolean;
	/**
	 * bug.5293 (REACH): the lock session while this pod leads and its last lock
	 * probe answered within heartbeat + probe timeout, else `null`. The acquire
	 * probe stamps that time, so the first poll after a handover already sees
	 * the session. `null` also when the session cannot run a control read.
	 */
	leaderSession(): LeaderControlReader | null;
	/** Stop electing: stop jobs if leader, release the lock, clear timers. */
	stop(): Promise<void>;
}

/** A lock probe that did not answer within `probeTimeoutMs`. */
class ProbeTimeoutError extends Error {
	constructor(ms: number) {
		super(`leader-lock probe timed out after ${ms}ms — fencing`);
		this.name = "ProbeTimeoutError";
	}
}

/**
 * Start the elector. Fires an immediate first acquisition attempt, then
 * self-schedules: `retryIntervalMs` while standby, `heartbeatIntervalMs`
 * while leader. Never throws out of its timer loop.
 */
export function startJobLeaderElector(
	deps: JobLeaderElectorDeps,
): JobLeaderElectorHandle {
	const retryMs = deps.retryIntervalMs ?? DEFAULT_LEADER_RETRY_INTERVAL_MS;
	const heartbeatMs =
		deps.heartbeatIntervalMs ?? DEFAULT_LEADER_HEARTBEAT_INTERVAL_MS;
	const probeTimeoutMs = deps.probeTimeoutMs ?? DEFAULT_LEADER_PROBE_TIMEOUT_MS;
	const baseLog = {
		lock_key: JOB_LEADER_LOCK_KEY_TEXT,
		instance_id: deps.instanceId,
	};

	let stopped = false;
	let leader = false;
	let session: LeaderLockSession | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let ticking = false;
	let standbyLogged = false;
	/** Wall time of the last lock probe that answered (bug.5293 REACH). */
	let lastProbeOkAtMs: number | null = null;
	const now = deps.now ?? Date.now;

	/** Real-backend snapshot (bug.5066) for log lines; never throws. */
	async function stats(): Promise<Record<string, unknown>> {
		try {
			const backends = await session?.backendStats?.();
			return backends ? { backends } : {};
		} catch {
			return {};
		}
	}

	/**
	 * One lock probe, bounded (FENCE_BEFORE_TAKEOVER). The abandoned query may
	 * still reject later (socket finally dies) — swallow it so it is never an
	 * unhandled rejection.
	 */
	async function probe(s: LeaderLockSession): Promise<boolean> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const pending = s.tryAcquire();
		pending.catch(() => {});
		try {
			return await Promise.race([
				pending,
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new ProbeTimeoutError(probeTimeoutMs)),
						probeTimeoutMs,
					);
					timer.unref?.();
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	let advertisedIat = 0;
	const qualifiedIat = (): number => {
		try {
			return deps.qualifiedIat?.() ?? 0;
		} catch {
			return 0;
		}
	};
	/** Standby cadence: fast once qualified, so a handover lands in seconds. */
	const standbyRetryMs = (): number =>
		qualifiedIat() > 0
			? Math.min(retryMs, QUALIFIED_STANDBY_RETRY_INTERVAL_MS)
			: retryMs;

	/** Newer-build contender on the current session; never throws. */
	async function newerContender(): Promise<LeaderContender | null> {
		try {
			const iat = qualifiedIat();
			if (iat > 0 && iat !== advertisedIat && session?.advertiseQualified) {
				await session.advertiseQualified(iat);
				advertisedIat = iat;
			}
			return (await session?.newerContender?.()) ?? null;
		} catch {
			return null;
		}
	}

	function schedule(ms: number): void {
		if (stopped) return;
		timer = setTimeout(() => {
			void tick();
		}, ms);
		// Never hold the process open for election (vitest, build workers).
		timer.unref?.();
	}

	async function drain() {
		let drainTimer: ReturnType<typeof setTimeout> | undefined;
		return Promise.race([
			(deps.drainJobs?.() ?? Promise.resolve()).then(
				() => false,
				() => false,
			),
			new Promise<boolean>((resolve) => {
				drainTimer = setTimeout(() => resolve(true), YIELD_DRAIN_TIMEOUT_MS);
				drainTimer.unref?.();
			}),
		]).finally(() => clearTimeout(drainTimer));
	}
	async function disposeSession(): Promise<void> {
		const s = session;
		session = null;
		lastProbeOkAtMs = null;
		if (s) {
			try {
				await s.dispose();
			} catch {
				// dispose() is contractually best-effort; belt and braces.
			}
		}
	}

	/** leader → standby edge: stop jobs FIRST, then log. */
	function demote(reason: string, err?: unknown): void {
		leader = false;
		standbyLogged = false;
		deps.logger.warn(
			{
				event: "jobs.leader_lost",
				...baseLog,
				reason,
				err: err instanceof Error ? err.message : err ? String(err) : undefined,
			},
			"job-runner leadership lost — stopping all background jobs",
		);
		try {
			deps.stopJobs();
		} catch (stopErr) {
			deps.logger.error(
				{
					event: "jobs.leader_stop_jobs_failed",
					...baseLog,
					err: stopErr instanceof Error ? stopErr.message : String(stopErr),
				},
				"stopJobs threw during demotion — continuing to standby",
			);
		}
	}

	async function tick(): Promise<void> {
		if (stopped || ticking) return;
		ticking = true;
		try {
			if (!session) {
				try {
					session = await deps.createSession();
					advertisedIat = 0;
				} catch (err) {
					const sqlstate = (err as { code?: unknown } | null)?.code;
					if (sqlstate === "42704") {
						// unrecognized configuration parameter: the server does not know
						// `idle_session_timeout` (PostgreSQL < 14). The session cannot be
						// bounded, so election refuses to run — no pod runs jobs. Not a
						// transient connect error.
						deps.logger.error(
							{
								event: "jobs.leader_lock_unsupported_server",
								...baseLog,
								sqlstate,
								err: err instanceof Error ? err.message : String(err),
							},
							"leader-lock server rejected idle_session_timeout (needs PostgreSQL >= 14) — election cannot run, no pod will run background jobs",
						);
					} else {
						deps.logger.warn(
							{
								event: "jobs.leader_lock_connect_failed",
								...baseLog,
								sqlstate,
								err: err instanceof Error ? err.message : String(err),
							},
							"leader-lock connection failed — retrying",
						);
					}
					schedule(retryMs);
					return;
				}
				if (stopped) {
					await disposeSession();
					return;
				}
			}

			// QUALIFIED_BUILD_LEADS: a standby never takes (or takes back) the
			// lock while a newer qualified build is waiting for it.
			if (!leader) {
				const contender = await newerContender();
				if (stopped) return;
				if (contender) {
					if (!standbyLogged) {
						standbyLogged = true;
						deps.logger.info(
							{
								event: "jobs.leader_standby",
								...baseLog,
								reason: "newer_build_waiting",
								to_build: contender.build,
								to_qualified_iat: contender.qualifiedIat,
								retry_interval_ms: retryMs,
							},
							"a newer build is waiting for the job-runner lock — standing by",
						);
					}
					schedule(standbyRetryMs());
					return;
				}
			}

			let acquired: boolean;
			try {
				acquired = await probe(session);
				lastProbeOkAtMs = now();
			} catch (err) {
				// Connection died — or went silent (ProbeTimeoutError). If leader:
				// the lock is auto-released server-side once the session ends (now,
				// or after the idle timeout) — stop jobs FIRST and race to reacquire.
				if (leader)
					demote(
						err instanceof ProbeTimeoutError
							? "probe_timeout"
							: "session_error",
						err,
					);
				else
					deps.logger.warn(
						{
							event: "jobs.leader_lock_probe_failed",
							...baseLog,
							err: err instanceof Error ? err.message : String(err),
						},
						"standby lock probe failed — recreating session",
					);
				await disposeSession();
				schedule(retryMs);
				return;
			}

			// Real-backend gauge for the two edge logs below. Read BEFORE the state
			// flips (and before the `stopped` re-check) so the await cannot race a
			// stop() into starting jobs on a stopped elector.
			const backendStats =
				!leader && (acquired || !standbyLogged) ? await stats() : {};

			if (stopped) {
				// stop() raced our probe; stop() handles job/session teardown.
				return;
			}

			if (acquired) {
				if (!leader) {
					leader = true;
					standbyLogged = false;
					deps.logger.info(
						{ event: "jobs.leader_acquired", ...baseLog, ...backendStats },
						"job-runner leadership acquired — starting all background jobs",
					);
					try {
						deps.startJobs();
					} catch (err) {
						deps.logger.error(
							{
								event: "jobs.leader_start_jobs_failed",
								...baseLog,
								err: err instanceof Error ? err.message : String(err),
							},
							"startJobs threw — still leader; jobs may be partially started",
						);
					}
				} else {
					// QUALIFIED_BUILD_LEADS: hand the lock to a newer build as soon as the
					// operator has qualified it, instead of holding it until this pod
					// is retired.
					const contender = await newerContender();
					if (stopped) return;
					if (contender) {
						deps.logger.info(
							{
								event: "jobs.leader_yield",
								...baseLog,
								to_build: contender.build,
								to_qualified_iat: contender.qualifiedIat,
							},
							"newer build waiting — yielding job-runner leadership",
						);
						demote("yield_to_newer_build");
						// FENCE_BEFORE_UNLOCK: the newer build cannot acquire until this
						// pod's in-flight sends have finished (or the bound passes).
						const drainStart = Date.now();
						const timedOut = await drain();
						deps.logger.info(
							{
								event: "jobs.leader_yield_drained",
								...baseLog,
								drain_ms: Date.now() - drainStart,
								timed_out: timedOut,
							},
							"yield drain finished — releasing job-runner lock",
						);
						await disposeSession();
						schedule(retryMs);
						return;
					}
				}
				schedule(heartbeatMs);
			} else {
				if (leader) {
					// Re-entrant acquire on our own session can only return false if
					// the session was swapped under us AND another pod won the race.
					demote("lock_held_elsewhere");
					await disposeSession();
				} else if (!standbyLogged) {
					standbyLogged = true;
					deps.logger.info(
						{
							event: "jobs.leader_standby",
							...baseLog,
							...backendStats,
							retry_interval_ms: retryMs,
						},
						"another pod holds the job-runner lock — standing by",
					);
				}
				schedule(standbyRetryMs());
			}
		} finally {
			ticking = false;
		}
	}

	// QUALIFIED_BUILD_LEADS: tick at once when this process is qualified, so a
	// handover does not wait out a 20 s standby retry.
	deps.onQualified?.(() => {
		if (stopped || leader) return;
		if (timer) clearTimeout(timer);
		void tick();
	});

	// First attempt on the microtask queue — callers get the handle back
	// synchronously; jobs start as soon as the lock answers.
	void tick();

	return {
		isLeader: () => leader,
		leaderSession: () => {
			const s = session;
			if (!leader || stopped || !s?.readMakerControls) return null;
			if (
				lastProbeOkAtMs === null ||
				now() - lastProbeOkAtMs > heartbeatMs + probeTimeoutMs
			)
				return null;
			return s as LeaderControlReader;
		},
		stop: async () => {
			if (stopped) return;
			stopped = true;
			if (timer) clearTimeout(timer);
			if (leader) {
				leader = false;
				deps.logger.info(
					{ event: "jobs.leader_released", ...baseLog },
					"elector stopped — stopping background jobs and releasing lock",
				);
				try {
					deps.stopJobs();
				} catch {
					// Best-effort on shutdown.
				}
				if (deps.drainJobs) await drain();
			}
			await disposeSession();
		},
	};
}
