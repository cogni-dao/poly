// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/trading/maker-read-gate`
 * Purpose: The one maker read gate on the service_read pool (bug.5263): a fixed
 *   width, with the assignment guard's risk reads admitted ahead of queued
 *   session reads. It also counts its own admissions per op for one summary per
 *   minute, and names what a guard read waited behind (bug.5264).
 * Scope: Admission order, slot accounting and counting only. Deadlines live in
 *   the caller (order-ledger.ts), and so does the log line: the summary goes to
 *   an injected sink. No IO, no timers, no environment reads.
 * Invariants:
 *   - ONE_GATE_EVERY_ENV: the width is the resolved read pool size; no code path
 *     branches on environment or venue (NO_ENV_FORK, poly-algorithm-contract).
 *   - GUARD_FIRST: a queued `guard` task is admitted before any queued `session`
 *     task; FIFO within each class.
 *   - SLOT_FOLLOWS_TASK: a slot frees when its task's promise settles, so tasks in
 *     flight never exceed the width.
 *   - MINUTE_ON_ADMISSION (bug.5264): the summary of a finished minute is handed
 *     to `onMinute` at the first admission after the boundary, never by a timer.
 *     A minute with no admission produces none; its cumulative counters show it.
 *   - AHEAD_IS_LONGEST_HOLDER (bug.5264): a guard read that waited names the op
 *     that held a slot longest between its enqueue and its admission. Tallies
 *     live only while the guard read waits; no ring, no size constant.
 *   - IDLE_ON_RELEASE (bug.5281): a `whenIdle` callback runs once, at
 *     registration if idle, else from the slot release that leaves the gate
 *     idle, after the queue is pumped; never while a task is admitted or queued.
 *   - JOINED_UNITS_AT_SETTLE (bug.5301): a joined statement closes its batch inside
 *     the task, so `units` may be a function read after settle; `members_total`
 *     then counts joined requests, and `memberEnqueuedAt` feeds the per-member wait.
 *   - KNOWS_NO_DOMAIN: `op` and `scope` are opaque strings from the caller.
 * Side-effects: none
 * Links: work/items/bug.5263, work/items/bug.5264, work/items/bug.5200,
 *   hub atoms poly-runtime-budgets, maker-ledger-lane
 * @public
 */

export type MakerReadClass = "guard" | "session";

/**
 * What the caller says a read is. `units` = requests it serves (default 1); a
 * joined statement (bug.5301) passes a function, read after the task settles,
 * because its batch closes inside the task. `memberEnqueuedAt` lists when each
 * joined request queued, read at the same time, for the per-member wait.
 */
export interface MakerReadTag {
	readonly op: string;
	readonly units?: number | (() => number);
	readonly memberEnqueuedAt?: () => readonly number[];
	/** Opaque distinct-count key, e.g. billing account and market. */
	readonly scope?: string;
	/**
	 * Guard reads only: receives, at enqueue, a function that reads what has
	 * held a slot so far while this read waits, for a caller whose deadline
	 * fires before admission.
	 */
	readonly onWaiting?: (aheadSoFar: () => MakerReadAhead) => void;
}

/** The op that held a slot longest while a guard read waited. */
export interface MakerReadAhead {
	readonly op: string;
	readonly ms: number;
	readonly count: number;
}

export interface MakerReadAdmission {
	/** Set for a guard read; `op: "none"` when it was admitted at enqueue. */
	readonly ahead: MakerReadAhead | null;
	/** The caller ran no statement (an expired guard read): count it as expired. */
	skip(): void;
}

export interface MakerReadOpMinute {
	readonly statements: number;
	readonly members: number;
	readonly expired: number;
	readonly errors: number;
	readonly scopes: number;
	readonly max_batch: number;
	/** Per joined request (a statement's members), not per statement (bug.5301). */
	readonly member_wait_ms_p50: number;
	readonly member_wait_ms_p95: number;
	readonly wait_ms_p95: number;
	readonly wait_ms_max: number;
	readonly exec_ms_p95: number;
	readonly exec_ms_max: number;
	/** Since gate creation, through the end of this window. */
	readonly statements_total: number;
	readonly members_total: number;
}

export interface MakerReadMinuteSummary {
	readonly window_start_ms: number;
	readonly width: number;
	readonly ops: Readonly<Record<string, MakerReadOpMinute>>;
}

export interface MakerReadGateOptions {
	/** Epoch milliseconds. */
	readonly now?: () => number;
	readonly onMinute?: (summary: MakerReadMinuteSummary) => void;
}

export interface MakerReadGate {
	readonly width: number;
	/** Admit `task` when a slot is free; resolves or rejects with the task. */
	run<T>(
		cls: MakerReadClass,
		tag: MakerReadTag,
		task: (admission: MakerReadAdmission) => Promise<T>,
	): Promise<T>;
	/**
	 * bug.5281: call `cb` once, at the first moment no task is admitted and none
	 * is queued: now if the gate is idle, else from the slot release that
	 * leaves it idle, after the queue is pumped. No timer.
	 */
	whenIdle(cb: () => void): void;
}

const MINUTE_MS = 60_000;

interface Running {
	readonly op: string;
	readonly admittedAt: number;
}

interface GuardWait {
	readonly enqueuedAt: number;
	readonly heldMs: Map<string, number>;
	count: number;
}

interface OpWindow {
	statements: number;
	members: number;
	expired: number;
	errors: number;
	scopes: Set<string>;
	waits: number[];
	memberWaits: number[];
	maxBatch: number;
	execs: number[];
}

function maxOf(values: readonly number[]): number {
	return values.reduce((max, value) => (value > max ? value : max), 0);
}

function quantile(values: readonly number[], q: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return (
		sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? 0
	);
}

export function createMakerReadGate(
	width: number,
	options: MakerReadGateOptions = {},
): MakerReadGate {
	if (!Number.isInteger(width) || width < 1) {
		throw new Error("maker_read_gate_width_invalid");
	}
	const now = options.now ?? Date.now;
	const onMinute = options.onMinute;
	const queues: Record<MakerReadClass, Array<() => void>> = {
		guard: [],
		session: [],
	};
	let active = 0;
	const running = new Set<Running>();
	const waitingGuards = new Set<GuardWait>();
	let idleCallbacks: Array<() => void> = [];
	const isIdle = (): boolean =>
		active === 0 && queues.guard.length === 0 && queues.session.length === 0;
	const fireIdle = (): void => {
		if (idleCallbacks.length === 0 || !isIdle()) return;
		const due = idleCallbacks;
		idleCallbacks = [];
		for (const cb of due) {
			try {
				cb();
			} catch {
				// An idle callback is the caller's; it never breaks a slot release.
			}
		}
	};

	// Per-minute counting (bug.5264).
	let windowStart: number | null = null;
	let window = new Map<string, OpWindow>();
	const totals = new Map<string, { statements: number; members: number }>();
	const opWindow = (op: string): OpWindow => {
		let w = window.get(op);
		if (!w) {
			w = {
				statements: 0,
				members: 0,
				expired: 0,
				errors: 0,
				scopes: new Set(),
				waits: [],
				memberWaits: [],
				maxBatch: 0,
				execs: [],
			};
			window.set(op, w);
		}
		return w;
	};
	const rollWindow = (at: number): void => {
		const start = Math.floor(at / MINUTE_MS) * MINUTE_MS;
		if (windowStart === start) return;
		// Counting is observability only: nothing here may throw into admission.
		try {
			if (windowStart !== null && window.size > 0 && onMinute) {
				const ops: Record<string, MakerReadOpMinute> = {};
				for (const [op, w] of window) {
					const total = totals.get(op) ?? { statements: 0, members: 0 };
					ops[op] = {
						statements: w.statements,
						members: w.members,
						expired: w.expired,
						errors: w.errors,
						scopes: w.scopes.size,
						max_batch: w.maxBatch,
						member_wait_ms_p50: Math.round(quantile(w.memberWaits, 0.5)),
						member_wait_ms_p95: Math.round(quantile(w.memberWaits, 0.95)),
						wait_ms_p95: Math.round(quantile(w.waits, 0.95)),
						wait_ms_max: Math.round(maxOf(w.waits)),
						exec_ms_p95: Math.round(quantile(w.execs, 0.95)),
						exec_ms_max: Math.round(maxOf(w.execs)),
						statements_total: total.statements,
						members_total: total.members,
					};
				}
				onMinute({ window_start_ms: windowStart, width, ops });
			}
		} catch {
			// A failed summary drops one line, never a slot.
		}
		windowStart = start;
		window = new Map();
	};

	const settle = (task: Running, at: number): void => {
		running.delete(task);
		for (const guard of waitingGuards) {
			const from = Math.max(task.admittedAt, guard.enqueuedAt);
			guard.heldMs.set(
				task.op,
				(guard.heldMs.get(task.op) ?? 0) + Math.max(0, at - from),
			);
			guard.count += 1;
		}
	};

	const aheadOf = (guard: GuardWait, at: number): MakerReadAhead => {
		// Tasks still holding a slot at `at` held it during the wait too.
		const heldMs = new Map(guard.heldMs);
		let count = guard.count;
		for (const task of running) {
			const from = Math.max(task.admittedAt, guard.enqueuedAt);
			heldMs.set(task.op, (heldMs.get(task.op) ?? 0) + Math.max(0, at - from));
			count += 1;
		}
		let op = "none";
		let ms = 0;
		for (const [candidate, held] of heldMs) {
			if (op === "none" || held > ms) {
				op = candidate;
				ms = held;
			}
		}
		return { op, ms: Math.round(ms), count };
	};

	const pump = (): void => {
		while (active < width) {
			const next = queues.guard.shift() ?? queues.session.shift();
			if (!next) return;
			active += 1;
			next();
		}
	};

	return {
		width,
		run<T>(
			cls: MakerReadClass,
			tag: MakerReadTag,
			task: (admission: MakerReadAdmission) => Promise<T>,
		): Promise<T> {
			const enqueuedAt = now();
			const guard: GuardWait | null =
				cls === "guard" ? { enqueuedAt, heldMs: new Map(), count: 0 } : null;
			if (guard) {
				waitingGuards.add(guard);
				tag.onWaiting?.(() => aheadOf(guard, now()));
			}
			let enqueuing = true;
			const promise = new Promise<T>((resolve, reject) => {
				queues[cls].push(() => {
					const admittedAt = now();
					rollWindow(admittedAt);
					let ahead: MakerReadAhead | null = null;
					if (guard) {
						waitingGuards.delete(guard);
						try {
							ahead = enqueuing
								? { op: "none", ms: 0, count: 0 }
								: aheadOf(guard, admittedAt);
						} catch {
							ahead = null;
						}
					}
					const self: Running = { op: tag.op, admittedAt };
					running.add(self);
					let skipped = false;
					// bug.5301: a joined statement closes its batch inside the task, so
					// its member count is read once the task has settled.
					const unitsOf = (): number => {
						const raw =
							typeof tag.units === "function" ? tag.units() : tag.units;
						return raw !== undefined && Number.isFinite(raw)
							? Math.max(0, raw)
							: 1;
					};
					let result: Promise<T>;
					try {
						result = task({
							ahead,
							skip() {
								skipped = true;
							},
						});
					} catch (err) {
						result = Promise.reject(err);
					}
					const finish = (failed: boolean): void => {
						// SLOT_FOLLOWS_TASK: counting can fail, the slot release cannot.
						try {
							const settledAt = now();
							settle(self, settledAt);
							const units = unitsOf();
							const w = opWindow(tag.op);
							if (skipped) {
								w.expired += 1;
							} else {
								w.statements += 1;
								w.members += units;
								if (tag.scope !== undefined) w.scopes.add(tag.scope);
								w.waits.push(Math.max(0, admittedAt - enqueuedAt));
								for (const at of tag.memberEnqueuedAt?.() ?? [enqueuedAt]) {
									w.memberWaits.push(Math.max(0, admittedAt - at));
								}
								w.maxBatch = Math.max(
									w.maxBatch,
									typeof tag.units === "function" ? units : 1,
								);
								w.execs.push(Math.max(0, settledAt - admittedAt));
								const total = totals.get(tag.op) ?? {
									statements: 0,
									members: 0,
								};
								total.statements += 1;
								total.members += units;
								totals.set(tag.op, total);
							}
							if (failed) w.errors += 1;
						} catch {
							running.delete(self);
						}
						active -= 1;
						pump();
						fireIdle();
					};
					result.then(
						(value) => {
							finish(false);
							resolve(value);
						},
						(err: unknown) => {
							finish(true);
							reject(err);
						},
					);
				});
				pump();
			});
			enqueuing = false;
			return promise;
		},
		whenIdle(cb: () => void): void {
			idleCallbacks.push(cb);
			fireIdle();
		},
	};
}
