// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/late-settle.job`
 * Purpose: Leader-only 5 s loop of the `poly.late-settle` trading runtime
 *   (task.1791071063): lane assignment in code, one tick per interval, and a
 *   stop handle that cancels every owned bid.
 * Scope: Wiring + cadence only. The tick body is `late-settle/runtime.ts`.
 * Invariants:
 *   - ASSIGNMENT_IN_CODE — a lane runs late-settle only with an entry in
 *     LATE_SETTLE_LANE_ASSIGNMENTS (billing account + config). Feature switches
 *     are not secrets. A lane without one starts nothing, not even a read, and
 *     logs once that it has 0 assignments.
 *   - NO_OVERLAP — an overlapping tick is skipped.
 *   - TICK_IS_SELF_HEALING — escaped errors are logged; the interval continues.
 *   - STOP_CANCELS_EVERYTHING — `stop()` stops the interval, waits for the
 *     running tick, then cancels every owned open bid.
 * Side-effects: one timer; IO through the injected ports.
 * Links: https://poly.cognidao.org/knowledge/late-settle-algorithm, task.1791071063
 * @internal
 */

import {
	DEFAULT_LATE_SETTLE_CONFIG,
	type LateSettleConfig,
} from "@/features/copy-trade/late-settle/plan";
import {
	cancelAllLateSettleBids,
	createLateSettleMemory,
	type LateSettleAssignment,
	type LateSettleTickDeps,
	runLateSettleTick,
} from "@/features/copy-trade/late-settle/runtime";
import { EVENT_NAMES } from "@/shared/observability/events";

export const LATE_SETTLE_POLL_MS = 5_000;
/** Wall-clock bound for one tick; in-flight reads are aborted after it. */
export const LATE_SETTLE_TICK_DEADLINE_MS = 20_000;

export interface LateSettleLaneAssignment {
	readonly billingAccountId: string;
	readonly config: Partial<LateSettleConfig> &
		Pick<LateSettleConfig, "allocatedCashUsdc" | "tailStopRate">;
}

/**
 * Lanes whose leader runs late-settle. v0 (CEO budget 2026-12-11, 100 USD):
 * candidate-a's live flagship, 10% per market, two levels at about 5 USD each.
 * preview and production have no entry, so nothing runs there.
 */
export const LATE_SETTLE_LANE_ASSIGNMENTS: Readonly<
	Record<string, LateSettleLaneAssignment>
> = Object.freeze({
	"candidate-a": {
		billingAccountId: "cbc751e0-e86f-48bb-9655-891e2be67ba5",
		config: {
			allocatedCashUsdc: 100,
			perMarketFraction: 0.1,
			levels: [0.99, 0.995],
			tailStopRate: 0.005,
		},
	},
});

export type LateSettleLaneResolution =
	| {
			ok: true;
			lane: string;
			billingAccountId: string;
			config: LateSettleConfig;
	  }
	| { ok: false; reason: "lane_disabled" };

export function resolveLateSettleLane(
	deployEnvironment: string | undefined,
	lanes: Readonly<
		Record<string, LateSettleLaneAssignment>
	> = LATE_SETTLE_LANE_ASSIGNMENTS,
): LateSettleLaneResolution {
	const lane =
		deployEnvironment === undefined ? undefined : lanes[deployEnvironment];
	if (!lane || deployEnvironment === undefined) {
		return { ok: false, reason: "lane_disabled" };
	}
	return {
		ok: true,
		lane: deployEnvironment,
		billingAccountId: lane.billingAccountId,
		config: { ...DEFAULT_LATE_SETTLE_CONFIG, ...lane.config },
	};
}

export interface LateSettleJobDeps
	extends Omit<LateSettleTickDeps, "memory" | "now" | "signal" | "stopped"> {
	readonly pollMs?: number;
	readonly now?: () => number;
}

export type { LateSettleAssignment };

export function startLateSettleJob(
	deps: LateSettleJobDeps,
): () => Promise<void> {
	const pollMs = deps.pollMs ?? LATE_SETTLE_POLL_MS;
	const now = deps.now ?? Date.now;
	const log = deps.logger.child({
		component: "late-settle-job",
		billing_account_id: deps.assignment.billingAccountId,
		assignment_id: deps.assignment.assignmentId,
	});
	const memory = createLateSettleMemory();
	let running: Promise<void> | null = null;
	let stopped = false;
	let tickAbort: AbortController | null = null;

	log.info(
		{
			event: EVENT_NAMES.POLY_LATE_SETTLE_JOB,
			phase: "job_start",
			assignments: 1,
			interval_ms: pollMs,
			levels: deps.assignment.config.levels,
			allocated_cash_usdc: deps.assignment.config.allocatedCashUsdc,
			per_market_fraction: deps.assignment.config.perMarketFraction,
			tail_stop_rate: deps.assignment.config.tailStopRate,
		},
		"late-settle job starting",
	);

	async function tickBody(): Promise<void> {
		const deadline = new AbortController();
		tickAbort = deadline;
		const timer = setTimeout(
			() => deadline.abort(),
			LATE_SETTLE_TICK_DEADLINE_MS,
		);
		try {
			await runLateSettleTick({
				...deps,
				now,
				memory,
				signal: deadline.signal,
				stopped: () => stopped,
			});
		} catch (err: unknown) {
			log.error(
				{
					event: EVENT_NAMES.POLY_LATE_SETTLE_JOB,
					phase: "tick_error",
					err: err instanceof Error ? err.message : String(err),
				},
				"late-settle tick escaped",
			);
		} finally {
			clearTimeout(timer);
		}
	}

	function tick(): void {
		if (stopped || running) return;
		running = tickBody().finally(() => {
			running = null;
		});
	}

	tick();
	const handle = setInterval(tick, pollMs);
	handle.unref?.();
	let stopping: Promise<void> | null = null;
	return function stop() {
		stopping ??= (async () => {
			stopped = true;
			clearInterval(handle);
			// STOP_WINS — `stopped` blocks new placements; abort the running reads.
			tickAbort?.abort();
			// A timed-out placement may still be accepted by the venue. Do not
			// finish shutdown until its receipt and cleanup have been handled.
			if (running) await running;
			const cancelOwned = () =>
				cancelAllLateSettleBids({
					...deps,
					memory,
					logger: log,
				}).catch((err: unknown) => {
					log.error(
						{
							event: EVENT_NAMES.POLY_LATE_SETTLE_JOB,
							phase: "stop_cancel_failed",
							err: err instanceof Error ? err.message : String(err),
						},
						"late-settle stop could not cancel owned bids",
					);
					return -1;
				});
			const firstCancelled = await cancelOwned();
			await Promise.allSettled([...memory.pendingPlacements]);
			const finalCancelled = await cancelOwned();
			const cancelled =
				firstCancelled < 0 || finalCancelled < 0
					? -1
					: firstCancelled + finalCancelled;
			log.info(
				{
					event: EVENT_NAMES.POLY_LATE_SETTLE_JOB,
					phase: "job_stop",
					cancelled,
				},
				"late-settle job stopped",
			);
		})();
		return stopping;
	};
}
