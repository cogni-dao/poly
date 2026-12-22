// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/job-leader-elector`
 * Purpose: Prove the task.5016 leader-election state machine with a faked
 *          lock session and fake timers: acquire → start jobs, standby →
 *          retry on cadence, session death → stop jobs + re-elect, stop()
 *          → clean teardown. No DB, no HTTP.
 * Scope: `startJobLeaderElector` only. The real Postgres session adapter +
 *        two-instance promotion is covered by
 *        tests/component/jobs/job-leader-election.int.test.ts.
 * Invariants:
 *   - EDGE_TRIGGERED: startJobs fires exactly once per standby→leader edge;
 *     stopJobs exactly once per leader→standby edge (heartbeats don't
 *     re-start).
 *   - STANDBY_RETRIES: a non-leader retries acquisition every
 *     retryIntervalMs and promotes when the lock frees up.
 *   - LOSS_STOPS_JOBS: a heartbeat error (or false — lock held elsewhere)
 *     stops jobs, disposes the session, and re-enters standby with a fresh
 *     session.
 *   - CONNECT_FAILURE_IS_RETRIED: createSession rejection never throws out
 *     of the timer loop; the elector keeps retrying.
 *   - FENCE_BEFORE_TAKEOVER: a probe that never answers (partitioned holder)
 *     demotes the leader within heartbeat + probe timeout, before the server's
 *     idle timeout can free the lock for a standby (bug.5066).
 *   - STOP_IS_TERMINAL: stop() stops jobs (iff leader), disposes the
 *     session, and no further probes fire.
 * Side-effects: none (fake timers)
 * Links: work/items/task.5016, src/bootstrap/jobs/job-leader-elector.ts
 * @public
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_LEADER_HEARTBEAT_INTERVAL_MS,
	DEFAULT_LEADER_PROBE_TIMEOUT_MS,
	DEFAULT_LEADER_RETRY_INTERVAL_MS,
	type ElectorLogger,
	type JobLeaderElectorHandle,
	LEADER_SESSION_IDLE_TIMEOUT_MS,
	type LeaderLockSession,
	startJobLeaderElector,
	YIELD_DRAIN_TIMEOUT_MS,
} from "@/bootstrap/jobs/job-leader-elector";

const RETRY_MS = 20_000;
const HEARTBEAT_MS = 10_000;

interface FakeSession extends LeaderLockSession {
	acquireResults: Array<boolean | Error>;
	acquireCalls: number;
	disposed: boolean;
}

/** Session whose tryAcquire() shifts scripted results (last one repeats). */
function makeSession(script: Array<boolean | Error>): FakeSession {
	const session: FakeSession = {
		acquireResults: [...script],
		acquireCalls: 0,
		disposed: false,
		tryAcquire: async () => {
			session.acquireCalls += 1;
			const next =
				session.acquireResults.length > 1
					? (session.acquireResults.shift() as boolean | Error)
					: session.acquireResults[0];
			if (next instanceof Error) throw next;
			return next === true;
		},
		dispose: async () => {
			session.disposed = true;
		},
	};
	return session;
}

function makeLogger(): ElectorLogger & {
	events: Array<{ level: string; event: unknown }>;
} {
	const events: Array<{ level: string; event: unknown }> = [];
	const push =
		(level: string) => (obj: Record<string, unknown>, _msg?: string) => {
			events.push({ level, event: obj.event });
		};
	return {
		events,
		info: push("info"),
		warn: push("warn"),
		error: push("error"),
	};
}

async function flushMicrotasks(): Promise<void> {
	// Drain the promise chain the timer tick kicked off (several awaits deep).
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
	await flushMicrotasks();
}

describe("job-leader-elector state machine", () => {
	let handle: JobLeaderElectorHandle | null = null;

	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(async () => {
		vi.useRealTimers();
		if (handle) {
			await handle.stop();
			handle = null;
		}
	});

	function start(opts: {
		sessions: FakeSession[];
		startJobs: () => void;
		stopJobs: () => void;
		logger?: ElectorLogger;
	}): { handle: JobLeaderElectorHandle; createCalls: () => number } {
		let createCalls = 0;
		handle = startJobLeaderElector({
			createSession: async () => {
				const s = opts.sessions[createCalls];
				createCalls += 1;
				if (!s) throw new Error("no more scripted sessions");
				return s;
			},
			startJobs: opts.startJobs,
			stopJobs: opts.stopJobs,
			logger: opts.logger ?? makeLogger(),
			instanceId: "test#1",
			retryIntervalMs: RETRY_MS,
			heartbeatIntervalMs: HEARTBEAT_MS,
		});
		return { handle, createCalls: () => createCalls };
	}

	it("acquires on first probe, starts jobs once, heartbeats without restarting", async () => {
		const startJobs = vi.fn();
		const stopJobs = vi.fn();
		const session = makeSession([true]);
		const logger = makeLogger();
		const { handle: h } = start({
			sessions: [session],
			startJobs,
			stopJobs,
			logger,
		});

		await flushMicrotasks();
		expect(h.isLeader()).toBe(true);
		expect(startJobs).toHaveBeenCalledTimes(1);
		expect(logger.events).toContainEqual({
			level: "info",
			event: "jobs.leader_acquired",
		});

		// Three heartbeats: still leader, no re-start, no stop.
		await advance(HEARTBEAT_MS * 3);
		expect(session.acquireCalls).toBe(4);
		expect(startJobs).toHaveBeenCalledTimes(1);
		expect(stopJobs).not.toHaveBeenCalled();
		expect(h.isLeader()).toBe(true);
	});

	it("stands by when the lock is held, retries on cadence, promotes when freed", async () => {
		const startJobs = vi.fn();
		const stopJobs = vi.fn();
		// Held elsewhere for two probes, then free.
		const session = makeSession([false, false, true]);
		const logger = makeLogger();
		const { handle: h } = start({
			sessions: [session],
			startJobs,
			stopJobs,
			logger,
		});

		await flushMicrotasks();
		expect(h.isLeader()).toBe(false);
		expect(startJobs).not.toHaveBeenCalled();
		expect(logger.events).toContainEqual({
			level: "info",
			event: "jobs.leader_standby",
		});

		await advance(RETRY_MS); // second probe: still false
		expect(h.isLeader()).toBe(false);

		await advance(RETRY_MS); // third probe: acquires
		expect(h.isLeader()).toBe(true);
		expect(startJobs).toHaveBeenCalledTimes(1);
		// standby log emitted once, not once per retry
		expect(
			logger.events.filter((e) => e.event === "jobs.leader_standby"),
		).toHaveLength(1);
	});

	it("stops jobs and re-elects on heartbeat session error (leader death path)", async () => {
		const startJobs = vi.fn();
		const stopJobs = vi.fn();
		const dyingSession = makeSession([
			true,
			new Error("57P01 terminating connection"),
		]);
		const freshSession = makeSession([true]);
		const logger = makeLogger();
		const { handle: h, createCalls } = start({
			sessions: [dyingSession, freshSession],
			startJobs,
			stopJobs,
			logger,
		});

		await flushMicrotasks();
		expect(h.isLeader()).toBe(true);

		// Heartbeat hits the dead connection → demote + dispose.
		await advance(HEARTBEAT_MS);
		expect(stopJobs).toHaveBeenCalledTimes(1);
		expect(dyingSession.disposed).toBe(true);
		expect(h.isLeader()).toBe(false);
		expect(logger.events).toContainEqual({
			level: "warn",
			event: "jobs.leader_lost",
		});

		// Next retry opens a fresh session and re-acquires → jobs restart.
		await advance(RETRY_MS);
		expect(createCalls()).toBe(2);
		expect(h.isLeader()).toBe(true);
		expect(startJobs).toHaveBeenCalledTimes(2);
	});

	it("treats heartbeat=false as leadership lost to another pod", async () => {
		const startJobs = vi.fn();
		const stopJobs = vi.fn();
		// Acquired, then the (silently swapped) session reports the lock is
		// held elsewhere.
		const session = makeSession([true, false]);
		const { handle: h } = start({
			sessions: [session, makeSession([false])],
			startJobs,
			stopJobs,
		});

		await flushMicrotasks();
		expect(h.isLeader()).toBe(true);

		await advance(HEARTBEAT_MS);
		expect(stopJobs).toHaveBeenCalledTimes(1);
		expect(h.isLeader()).toBe(false);
		expect(session.disposed).toBe(true);
	});

	it("yields to a newer qualified build at the next heartbeat and does not take the lock back while it waits (task.1791071116)", async () => {
		const startJobs = vi.fn();
		const stopJobs = vi.fn();
		const logger = makeLogger();
		let contender: { build: string; qualifiedIat: number } | null = null;
		const withContender = (sess: FakeSession): FakeSession => {
			sess.newerContender = async () => contender;
			return sess;
		};
		const first = withContender(makeSession([true]));
		const second = withContender(makeSession([true]));
		const { handle: h } = start({
			sessions: [first, second],
			startJobs,
			stopJobs,
			logger,
		});

		await flushMicrotasks();
		expect(h.isLeader()).toBe(true);

		// The operator qualifies a newer build: the leader yields at the next heartbeat.
		contender = { build: "newbuild0001", qualifiedIat: 2_000_000_000 };
		await advance(HEARTBEAT_MS);
		expect(stopJobs).toHaveBeenCalledTimes(1);
		expect(h.isLeader()).toBe(false);
		expect(first.disposed).toBe(true);
		expect(logger.events).toContainEqual({
			level: "info",
			event: "jobs.leader_yield",
		});

		// While the newer build waits, the old pod never probes the lock again.
		await advance(RETRY_MS * 3);
		expect(second.acquireCalls).toBe(0);
		expect(startJobs).toHaveBeenCalledTimes(1);

		// Rollback: the newer build dies and the old pod takes the lock back.
		contender = null;
		await advance(RETRY_MS);
		expect(h.isLeader()).toBe(true);
		expect(startJobs).toHaveBeenCalledTimes(2);
	});

	it("advertises its qualification once and retries fast while qualified on standby", async () => {
		const startJobs = vi.fn();
		const stopJobs = vi.fn();
		const session = makeSession([false]);
		const advertised: number[] = [];
		session.advertiseQualified = async (iat) => {
			advertised.push(iat);
		};
		session.newerContender = async () => null;
		let iat = 0;
		handle = startJobLeaderElector({
			createSession: async () => session,
			startJobs,
			stopJobs,
			logger: makeLogger(),
			instanceId: "test#q",
			retryIntervalMs: RETRY_MS,
			heartbeatIntervalMs: HEARTBEAT_MS,
			qualifiedIat: () => iat,
		});
		await flushMicrotasks();
		expect(session.acquireCalls).toBe(1);
		expect(advertised).toEqual([]);

		// Qualified by the operator readback: advertised once, standby polls fast.
		iat = 1_797_000_000;
		await advance(RETRY_MS);
		expect(advertised).toEqual([1_797_000_000]);
		const before = session.acquireCalls;
		await advance(2_000 * 3);
		expect(session.acquireCalls - before).toBeGreaterThanOrEqual(3);
		expect(advertised).toEqual([1_797_000_000]);
	});

	it("fences the unlock: a yielding leader keeps the lock until in-flight sends drain", async () => {
		const startJobs = vi.fn();
		const stopJobs = vi.fn();
		const logger = makeLogger();
		let contender: { build: string; qualifiedIat: number } | null = null;
		const session = makeSession([true]);
		session.newerContender = async () => contender;
		let releaseDrain: () => void = () => {};
		handle = startJobLeaderElector({
			createSession: async () => session,
			startJobs,
			stopJobs,
			logger,
			instanceId: "test#drain",
			retryIntervalMs: RETRY_MS,
			heartbeatIntervalMs: HEARTBEAT_MS,
			drainJobs: () =>
				new Promise<void>((resolve) => {
					releaseDrain = resolve;
				}),
		});
		await flushMicrotasks();
		expect(handle.isLeader()).toBe(true);

		contender = { build: "newbuild0001", qualifiedIat: 2_000_000_000 };
		await advance(HEARTBEAT_MS);
		expect(stopJobs).toHaveBeenCalledTimes(1);
		// Jobs stopped, but the lock is still held while sends drain.
		await advance(5_000);
		expect(session.disposed).toBe(false);

		releaseDrain();
		await flushMicrotasks();
		expect(session.disposed).toBe(true);
		expect(logger.events).toContainEqual({
			level: "info",
			event: "jobs.leader_yield_drained",
		});
	});

	it("bounds the drain: unlocks after the drain timeout even if sends hang", async () => {
		const session = makeSession([true]);
		let contender: { build: string; qualifiedIat: number } | null = null;
		session.newerContender = async () => contender;
		handle = startJobLeaderElector({
			createSession: async () => session,
			startJobs: vi.fn(),
			stopJobs: vi.fn(),
			logger: makeLogger(),
			instanceId: "test#drain-timeout",
			retryIntervalMs: RETRY_MS,
			heartbeatIntervalMs: HEARTBEAT_MS,
			drainJobs: () => new Promise<void>(() => {}),
		});
		await flushMicrotasks();
		contender = { build: "newbuild0001", qualifiedIat: 2_000_000_000 };
		await advance(HEARTBEAT_MS);
		expect(session.disposed).toBe(false);
		await advance(YIELD_DRAIN_TIMEOUT_MS);
		expect(session.disposed).toBe(true);
	});

	it("wakes at once when qualified instead of waiting out the standby retry", async () => {
		const session = makeSession([false]);
		session.newerContender = async () => null;
		let wake: () => void = () => {};
		let iat = 0;
		handle = startJobLeaderElector({
			createSession: async () => session,
			startJobs: vi.fn(),
			stopJobs: vi.fn(),
			logger: makeLogger(),
			instanceId: "test#wake",
			retryIntervalMs: RETRY_MS,
			heartbeatIntervalMs: HEARTBEAT_MS,
			qualifiedIat: () => iat,
			onQualified: (listener) => {
				wake = listener;
			},
		});
		await flushMicrotasks();
		expect(session.acquireCalls).toBe(1);

		iat = 1_797_000_000;
		wake();
		await flushMicrotasks();
		// Probed immediately, well before the 20 s standby retry.
		expect(session.acquireCalls).toBe(2);
	});

	it("keeps leadership when the contender read fails or finds no newer build", async () => {
		const startJobs = vi.fn();
		const stopJobs = vi.fn();
		const session = makeSession([true]);
		let calls = 0;
		session.newerContender = async () => {
			calls += 1;
			if (calls % 2 === 0) throw new Error("pg_stat_activity unavailable");
			return null;
		};
		const { handle: h } = start({ sessions: [session], startJobs, stopJobs });

		await flushMicrotasks();
		await advance(HEARTBEAT_MS * 4);
		expect(calls).toBeGreaterThanOrEqual(4);
		expect(h.isLeader()).toBe(true);
		expect(stopJobs).not.toHaveBeenCalled();
	});

	it("retries when createSession rejects (DB down) without throwing", async () => {
		const startJobs = vi.fn();
		const stopJobs = vi.fn();
		let attempt = 0;
		const good = makeSession([true]);
		const logger = makeLogger();
		handle = startJobLeaderElector({
			createSession: async () => {
				attempt += 1;
				if (attempt < 3) throw new Error("ECONNREFUSED");
				return good;
			},
			startJobs,
			stopJobs,
			logger,
			instanceId: "test#1",
			retryIntervalMs: RETRY_MS,
			heartbeatIntervalMs: HEARTBEAT_MS,
		});

		await flushMicrotasks();
		expect(handle.isLeader()).toBe(false);
		await advance(RETRY_MS); // attempt 2 fails
		expect(handle.isLeader()).toBe(false);
		await advance(RETRY_MS); // attempt 3 connects + acquires
		expect(handle.isLeader()).toBe(true);
		expect(startJobs).toHaveBeenCalledTimes(1);
		expect(
			logger.events.filter(
				(e) => e.event === "jobs.leader_lock_connect_failed",
			),
		).toHaveLength(2);
	});

	it("stop() while leader stops jobs, disposes the session, and halts probing", async () => {
		const startJobs = vi.fn();
		const stopJobs = vi.fn();
		const session = makeSession([true]);
		const { handle: h } = start({ sessions: [session], startJobs, stopJobs });

		await flushMicrotasks();
		expect(h.isLeader()).toBe(true);

		await h.stop();
		expect(stopJobs).toHaveBeenCalledTimes(1);
		expect(session.disposed).toBe(true);
		expect(h.isLeader()).toBe(false);

		const probesAtStop = session.acquireCalls;
		await advance(HEARTBEAT_MS * 5);
		expect(session.acquireCalls).toBe(probesAtStop);
		// Idempotent double-stop.
		await h.stop();
		expect(stopJobs).toHaveBeenCalledTimes(1);
		handle = null;
	});

	it("stop() while standby never calls stopJobs", async () => {
		const startJobs = vi.fn();
		const stopJobs = vi.fn();
		const session = makeSession([false]);
		const { handle: h } = start({ sessions: [session], startJobs, stopJobs });

		await flushMicrotasks();
		expect(h.isLeader()).toBe(false);

		await h.stop();
		expect(stopJobs).not.toHaveBeenCalled();
		expect(startJobs).not.toHaveBeenCalled();
		expect(session.disposed).toBe(true);
		handle = null;
	});

	it("startJobs throwing does not forfeit leadership", async () => {
		const startJobs = vi.fn(() => {
			throw new Error("partial boot");
		});
		const stopJobs = vi.fn();
		const session = makeSession([true]);
		const logger = makeLogger();
		const { handle: h } = start({
			sessions: [session],
			startJobs,
			stopJobs,
			logger,
		});

		await flushMicrotasks();
		expect(h.isLeader()).toBe(true);
		expect(logger.events).toContainEqual({
			level: "error",
			event: "jobs.leader_start_jobs_failed",
		});
		// Heartbeat continues; no demotion.
		await advance(HEARTBEAT_MS);
		expect(h.isLeader()).toBe(true);
		expect(stopJobs).not.toHaveBeenCalled();
	});
	it("fences a partitioned leader: a probe that never answers stops jobs before the server idle timeout", async () => {
		const events: string[] = [];
		const startJobs = vi.fn(() => events.push("start"));
		const stopJobs = vi.fn(() => events.push("stop"));
		// Answers once (acquire), then the network is cut: every later probe hangs.
		const session: FakeSession = {
			...makeSession([true]),
			tryAcquire: vi
				.fn<() => Promise<boolean>>()
				.mockResolvedValueOnce(true)
				.mockImplementation(() => new Promise<boolean>(() => {})),
			dispose: async () => {
				events.push("dispose");
			},
		};
		const logger = makeLogger();
		const { handle: h } = start({
			sessions: [session],
			startJobs,
			stopJobs,
			logger,
		});
		await flushMicrotasks();
		expect(h.isLeader()).toBe(true);

		// The next heartbeat fires at HEARTBEAT_MS and hangs; the fence trips
		// PROBE_TIMEOUT later — strictly inside the server's idle timeout.
		await advance(HEARTBEAT_MS + DEFAULT_LEADER_PROBE_TIMEOUT_MS - 1);
		expect(h.isLeader()).toBe(true);
		await advance(1);
		expect(h.isLeader()).toBe(false);
		expect(stopJobs).toHaveBeenCalledTimes(1);
		// Jobs stop BEFORE the session is torn down (LOSS_STOPS_JOBS).
		expect(events).toEqual(["start", "stop", "dispose"]);
		expect(logger.events).toContainEqual({
			level: "warn",
			event: "jobs.leader_lost",
		});
	});

	it("keeps the fence strictly inside the server idle timeout", () => {
		// FENCE_BEFORE_TAKEOVER: holder demote bound < earliest server takeover.
		expect(
			DEFAULT_LEADER_HEARTBEAT_INTERVAL_MS + DEFAULT_LEADER_PROBE_TIMEOUT_MS,
		).toBeLessThan(LEADER_SESSION_IDLE_TIMEOUT_MS);
		// A healthy session talks at least every retry / heartbeat interval; the
		// idle timeout must exceed both or the server ends live sessions.
		expect(LEADER_SESSION_IDLE_TIMEOUT_MS).toBeGreaterThan(
			DEFAULT_LEADER_RETRY_INTERVAL_MS,
		);
		expect(LEADER_SESSION_IDLE_TIMEOUT_MS).toBeGreaterThanOrEqual(
			3 * DEFAULT_LEADER_RETRY_INTERVAL_MS,
		);
	});

	it("logs an error-level event when the server rejects idle_session_timeout (42704)", async () => {
		const logger = makeLogger();
		handle = startJobLeaderElector({
			createSession: async () => {
				throw Object.assign(
					new Error(
						'unrecognized configuration parameter "idle_session_timeout"',
					),
					{ code: "42704" },
				);
			},
			startJobs: vi.fn(),
			stopJobs: vi.fn(),
			logger,
			instanceId: "test#1",
			retryIntervalMs: RETRY_MS,
			heartbeatIntervalMs: HEARTBEAT_MS,
		});
		await flushMicrotasks();
		expect(logger.events).toContainEqual({
			level: "error",
			event: "jobs.leader_lock_unsupported_server",
		});
		expect(
			logger.events.filter(
				(e) => e.event === "jobs.leader_lock_connect_failed",
			),
		).toHaveLength(0);
	});

	describe("leaderSession() for the maker control poll (bug.5293 REACH)", () => {
		const withReader = (session: FakeSession): FakeSession =>
			Object.assign(session, {
				readMakerControls: <T>(query: (sql: never) => T): T =>
					query((() => Promise.resolve([])) as never),
			});

		it("is the session while leading and null on standby", async () => {
			const held = withReader(makeSession([false]));
			const { handle: h } = start({
				sessions: [held],
				startJobs: vi.fn(),
				stopJobs: vi.fn(),
			});
			await flushMicrotasks();
			expect(h.isLeader()).toBe(false);
			expect(h.leaderSession()).toBeNull();
		});

		it("is set by the acquire probe and kept fresh by each heartbeat", async () => {
			const session = withReader(makeSession([true]));
			const { handle: h } = start({
				sessions: [session],
				startJobs: vi.fn(),
				stopJobs: vi.fn(),
			});
			await flushMicrotasks();
			expect(h.leaderSession()).toBe(session);
			await advance(HEARTBEAT_MS * 5);
			expect(h.leaderSession()).toBe(session);
		});

		it("stays usable until heartbeat + probe timeout after the last answered probe, then goes null with the fence", async () => {
			const session = withReader({
				...makeSession([true]),
				tryAcquire: vi
					.fn<() => Promise<boolean>>()
					.mockResolvedValueOnce(true)
					.mockImplementation(() => new Promise<boolean>(() => {})),
			});
			const { handle: h } = start({
				sessions: [session],
				startJobs: vi.fn(),
				stopJobs: vi.fn(),
			});
			await flushMicrotasks();
			expect(h.leaderSession()).toBe(session);
			// The heartbeat at HEARTBEAT_MS hangs. The session stays usable until
			// heartbeat + probe timeout after the acquire, then the fence demotes.
			await advance(HEARTBEAT_MS + DEFAULT_LEADER_PROBE_TIMEOUT_MS - 1);
			expect(h.isLeader()).toBe(true);
			expect(h.leaderSession()).toBe(session);
			await advance(1);
			expect(h.isLeader()).toBe(false);
			expect(h.leaderSession()).toBeNull();
		});

		it("goes null at once on a heartbeat session error and after stop()", async () => {
			const session = withReader(makeSession([true, new Error("closed")]));
			const next = withReader(makeSession([true]));
			const { handle: h } = start({
				sessions: [session, next],
				startJobs: vi.fn(),
				stopJobs: vi.fn(),
			});
			await flushMicrotasks();
			expect(h.leaderSession()).toBe(session);
			await advance(HEARTBEAT_MS);
			expect(h.isLeader()).toBe(false);
			expect(h.leaderSession()).toBeNull();
			await advance(RETRY_MS);
			expect(h.leaderSession()).toBe(next);
			await h.stop();
			expect(h.leaderSession()).toBeNull();
		});

		it("is null for a session that cannot run a control read", async () => {
			const { handle: h } = start({
				sessions: [makeSession([true])],
				startJobs: vi.fn(),
				stopJobs: vi.fn(),
			});
			await flushMicrotasks();
			expect(h.isLeader()).toBe(true);
			expect(h.leaderSession()).toBeNull();
		});
	});
});
