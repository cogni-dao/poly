// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/fill-fee-provenance-reconciler.job`
 * Purpose: Leader-only 60s background job driving self-healing fee provenance
 *   reconciliation over `poly_copy_trade_fills` (bug.5162).
 * Scope: Timer lifecycle, single in-flight guard, and `unref()` cleanup only;
 *   delegates domain reconciliation to `fee-provenance-reconciler.ts`.
 * Invariants:
 *   - LEADER_ONLY_SEAM: started inside `container.ts::startBackgroundJobs`,
 *     aborts mid-tick on `_jobsEpoch` change (`shouldContinue`).
 *   - NO_OVERLAPPING_TICKS: at most one `runTick()` in flight at a time.
 *   - TIMERS_UNREF: timers unref so tests and scripts exit cleanly.
 * Side-effects: Interval timer; delegates DB/venue IO to `FeeProvenanceReconciler`.
 * Links: src/features/trading/fee-provenance-reconciler.ts,
 *   https://poly.cognidao.org/work/items/bug.5162
 * @internal
 */

import {
	createFeeProvenanceReconciler,
	type FeeProvenanceReconcilerDeps,
} from "@/features/trading/fee-provenance-reconciler";

export const FEE_PROVENANCE_RECONCILE_INTERVAL_MS = 60_000;
export const FEE_PROVENANCE_RECONCILE_START_DELAY_MS = 15_000;

export type FeeProvenanceReconcilerStopFn = () => void;

export interface FillFeeProvenanceReconcilerJobDeps
	extends FeeProvenanceReconcilerDeps {
	intervalMs?: number;
	startDelayMs?: number;
}

export function startFillFeeProvenanceReconciler(
	deps: FillFeeProvenanceReconcilerJobDeps,
): FeeProvenanceReconcilerStopFn {
	const intervalMs = deps.intervalMs ?? FEE_PROVENANCE_RECONCILE_INTERVAL_MS;
	const startDelayMs =
		deps.startDelayMs ?? FEE_PROVENANCE_RECONCILE_START_DELAY_MS;
	let stopped = false;
	let inFlight = false;
	const shouldContinue = () => !stopped && (deps.shouldContinue?.() ?? true);

	const reconciler = createFeeProvenanceReconciler({
		...deps,
		shouldContinue,
	});

	const runGuardedTick = async (): Promise<void> => {
		if (!shouldContinue() || inFlight) return;
		inFlight = true;
		try {
			await reconciler.runTick();
		} finally {
			inFlight = false;
		}
	};

	const startTimer = setTimeout(() => {
		if (!shouldContinue()) return;
		void runGuardedTick();
	}, startDelayMs);
	startTimer.unref?.();

	const intervalTimer = setInterval(() => {
		void runGuardedTick();
	}, intervalMs);
	intervalTimer.unref?.();

	return () => {
		if (stopped) return;
		stopped = true;
		clearTimeout(startTimer);
		clearInterval(intervalTimer);
	};
}
