// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/late-settle.job`
 * Purpose: Leader-only 5 s loop of the `poly.late-settle` trading runtime
 *   (task.1791071063): lane assignment in code, one tick per interval, and a
 *   bounded stop handle that attempts every known owned bid.
 * Scope: Wiring + cadence only. The tick body is `late-settle/runtime.ts`.
 * Invariants:
 *   - ASSIGNMENT_IN_CODE — a lane runs late-settle only with an entry in
 *     LATE_SETTLE_LANE_ASSIGNMENTS (billing account + config). Feature switches
 *     are not secrets. A lane without one starts nothing, not even a read, and
 *     logs once that it has 0 assignments.
 *   - NO_OVERLAP — an overlapping tick is skipped.
 *   - TICK_IS_SELF_HEALING — escaped errors are logged; the interval continues.
 *   - STOP_OWNS_CLEANUP — `stop()` blocks dispatch and bounds cancellation
 *     independently of the tick; unresolved receipts retain cleanup ownership.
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
	withDeadline,
} from "@/features/copy-trade/late-settle/runtime";
import { EVENT_NAMES } from "@/shared/observability/events";

export const LATE_SETTLE_POLL_MS = 5_000;
/** Wall-clock bound for one tick; in-flight reads are aborted after it. */
export const LATE_SETTLE_TICK_DEADLINE_MS = 20_000;

export interface LateSettleLaneAssignment {
	/** Explicit reviewed successor only; omission preserves the original v0 identity. */
	readonly assignmentId?: string;
	readonly billingAccountId: string;
	readonly config: Partial<LateSettleConfig> &
		Pick<LateSettleConfig, "allocatedCashUsdc" | "tailStopRate">;
}

/**
 * No lane runs without an explicitly approved assignment. Example only:
 *
 * "<approved-lane>": {
 *   assignmentId: "<new-explicit-assignment-id>",
 *   billingAccountId: "<approved-billing-account-id>",
 *   config: {
 *     diagnosticCanary: true,
 *     levels: [0.99],
 *     allocatedCashUsdc: 49.5,
 *     perMarketFraction: 0.1,
 *     tailStopRate: 0.005,
 *   },
 * }
 *
 * The diagnostic canary permits first entry only with complete empty history.
 */
export const LATE_SETTLE_LANE_ASSIGNMENTS: Readonly<
	Record<string, LateSettleLaneAssignment>
> = Object.freeze({});

export type LateSettleLaneResolution =
	| {
			ok: true;
			lane: string;
			assignmentId: string;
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
	const merged = { ...DEFAULT_LATE_SETTLE_CONFIG, ...lane.config };
	// Assignment policy is immutable; absent admission inputs remain unavailable.
	const config: LateSettleConfig = Object.freeze({
		...merged,
		levels: Object.freeze([...merged.levels]),
		settlementCost: merged.settlementCost
			? Object.freeze({ ...merged.settlementCost })
			: null,
		cashReturnForecast: merged.cashReturnForecast
			? Object.freeze({ ...merged.cashReturnForecast })
			: null,
		verifierProfile: merged.verifierProfile
			? Object.freeze({ ...merged.verifierProfile })
			: null,
	});
	return {
		ok: true,
		lane: deployEnvironment,
		assignmentId:
			lane.assignmentId ??
			`late-settle:${deployEnvironment}:${lane.billingAccountId}:v0`,
		billingAccountId: lane.billingAccountId,
		config,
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
	const stopController = new AbortController();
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
				stopSignal: stopController.signal,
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
			stopController.abort();
			clearInterval(handle);
			// STOP_WINS — `stopped` blocks new placements; abort the running reads.
			tickAbort?.abort();
			// Cancellation starts independently of the tick and pending receipts.
			// Their callbacks retain ownership after this bounded stop returns.
			const cancellation = withDeadline(
				cancelAllLateSettleBids({
					...deps,
					memory,
					logger: log,
				}),
				"stop cancellation",
				50_000,
			);
			const settled = await Promise.allSettled([
				cancellation,
				withDeadline(running ?? Promise.resolve(), "stop tick", 1_000),
				withDeadline(
					Promise.allSettled([...memory.pendingPlacements]),
					"stop receipts",
					1_000,
				),
			]);
			const confirmedTerminal =
				settled[0]?.status === "fulfilled" ? settled[0].value : -1;
			const unresolved =
				settled.some((result) => result.status === "rejected") ||
				memory.orphans.size > 0 ||
				memory.pendingPlacements.size > 0 ||
				memory.pendingClaims.size > 0 ||
				memory.pendingLedgerWrites.size > 0;

			log.info(
				{
					event: EVENT_NAMES.POLY_LATE_SETTLE_JOB,
					phase: "job_stop",
					confirmed_terminal: confirmedTerminal,
					unresolved,
					unresolved_phases: settled.flatMap((result, index) =>
						result.status === "rejected"
							? [
									{
										phase: ["cancellation", "tick", "receipts"][index],
										detail: String(result.reason),
									},
								]
							: [],
					),
					pending_receipts: memory.pendingPlacements.size,
					pending_claims: memory.pendingClaims.size,
					pending_ledger_writes: memory.pendingLedgerWrites.size,
					unconfirmed_orders: memory.orphans.size,
				},
				unresolved
					? "late-settle job stopped with unresolved cleanup"
					: "late-settle job stopped",
			);
		})();
		return stopping;
	};
}
