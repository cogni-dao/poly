// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/trading/maker-read-gate`
 * Purpose: The one maker read gate on the service_read pool (bug.5263): a fixed
 *   width, with the assignment guard's risk reads admitted ahead of queued
 *   session reads.
 * Scope: Admission order and slot accounting only. Deadlines live in the caller
 *   (order-ledger.ts). No IO, no timers, no environment reads.
 * Invariants:
 *   - ONE_GATE_EVERY_ENV: the width is the resolved read pool size; no code path
 *     branches on environment or venue (NO_ENV_FORK, poly-algorithm-contract).
 *   - GUARD_FIRST: a queued `guard` task is admitted before any queued `session`
 *     task; FIFO within each class.
 *   - SLOT_FOLLOWS_TASK: a slot frees when its task's promise settles, so tasks in
 *     flight never exceed the width.
 * Side-effects: none
 * Links: work/items/bug.5263, work/items/bug.5200, hub atom poly-runtime-budgets
 * @public
 */

export type MakerReadClass = "guard" | "session";

export interface MakerReadGate {
	readonly width: number;
	/** Admit `task` when a slot is free; resolves or rejects with the task. */
	run<T>(cls: MakerReadClass, task: () => Promise<T>): Promise<T>;
}

export function createMakerReadGate(width: number): MakerReadGate {
	if (!Number.isInteger(width) || width < 1) {
		throw new Error("maker_read_gate_width_invalid");
	}
	const queues: Record<MakerReadClass, Array<() => void>> = {
		guard: [],
		session: [],
	};
	let active = 0;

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
		run<T>(cls: MakerReadClass, task: () => Promise<T>): Promise<T> {
			return new Promise<T>((resolve, reject) => {
				queues[cls].push(() => {
					let result: Promise<T>;
					try {
						result = task();
					} catch (err) {
						result = Promise.reject(err);
					}
					result
						.finally(() => {
							active -= 1;
							pump();
						})
						.then(resolve, reject);
				});
				pump();
			});
		},
	};
}
