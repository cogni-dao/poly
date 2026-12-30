// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/assignment-guards/guard`
 * Purpose: The assignment guard (story.5046): one algorithm assignment's loss
 *   and open-cost stops, decided above the algorithm. The runtime that runs the
 *   assignment asks it once per interval whether new markets may be admitted,
 *   and obeys its halt; the algorithm itself never computes risk.
 * Scope: The halt state machine over one injected risk read. The caller owns
 *   its execution epoch: it awaits `read()` itself and drops a stale result
 *   before handing it to `readingArrived` / `readFailed`, so a stale read
 *   changes no guard state.
 * Invariants:
 *   - FAIL_CLOSED — a failed read admits nothing; `GUARD_UNREADABLE_HALT_AFTER`
 *     failed reads in a row halt. Before the risk start nothing is admitted.
 *   - HALT_IS_RECOMPUTED — the halt lives in memory; after a restart the first
 *     reading recomputes it from the ledger (durable fills) and Gamma marks.
 *   - HALT_DURATION — the loss budget halts for good; the night stop holds
 *     until the next night (12:00Z); the open-cost cap and an unreadable risk
 *     lift once a reading holds every limit again.
 *   - ONE_HALT_OWNER — only this guard decides a halt; the runtime stops its
 *     sessions when told and records the halt here (`recordHalt`).
 * Side-effects: log lines through the caller's logger; IO only inside `read`.
 * Links: https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate,
 *   https://poly.cognidao.org/work/items/story.5046
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import { EVENT_NAMES } from "@/shared/observability/events";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";
import {
	type AssignmentGuardLimits,
	type AssignmentRiskReading,
	type AssignmentRiskStopReason,
	type AssignmentScopedCapacity,
	type AssignmentScopedCapacityTarget,
	assignmentRiskStop,
	scopedExposureCapacityUsd,
	slotCapacityUsd,
} from "./limits";

/**
 * Consecutive failed risk readings that halt the assignment. Failures before
 * it are retries: nothing new is admitted and running sessions keep quoting
 * (bug.5263). The count is the recorded give-up point, same on every environment.
 */
export const GUARD_UNREADABLE_HALT_AFTER = 10;
/** Risk polling and reading logs are bounded to 60 s so concurrent slots cannot drift. */
export const GUARD_POLL_EVERY_MS = 60_000;
const READING_LOG_EVERY_MS = GUARD_POLL_EVERY_MS;

/** Why an assignment halted: a reached limit, or risk it could not read. */
export type AssignmentHaltReason = AssignmentRiskStopReason | "risk_unreadable";

/** What the caller's runtime knows at the moment it hands the guard a result. */
export interface AssignmentGuardContext {
	readonly log: LoggerPort;
	readonly nowMs: number;
	/** False once the caller stopped or lost its leader epoch. */
	readonly live: boolean;
	/** Markets the caller is running now (log field only). */
	readonly activeMarkets: number;
}

/**
 * One guard decision. `stopReason`, when present, is the caller's new refusal
 * reason; absent leaves the caller's previous reason unchanged.
 */
export type AssignmentGuardVerdict =
	| { readonly kind: "admit"; readonly stopReason: null }
	| { readonly kind: "refuse"; readonly stopReason?: string }
	| {
			readonly kind: "halt";
			readonly reason: AssignmentHaltReason;
			readonly reading: AssignmentRiskReading | null;
			readonly stopReason: string;
			/** Consecutive failed reads behind an unreadable-risk halt. */
			readonly consecutiveFailures?: number;
	  };

export interface AssignmentRiskGuard {
	readonly limits: AssignmentGuardLimits;
	readonly pollEveryMs: number;
	/** A refusal that needs no read (a spent budget, or before the risk start); null = read. */
	refuseBeforeRead(
		ctx: AssignmentGuardContext,
	): Extract<AssignmentGuardVerdict, { kind: "refuse" }> | null;
	/** The risk read itself; the caller awaits it under its own epoch. */
	read(): Promise<AssignmentRiskReading>;
	readFailed(
		error: unknown,
		ctx: AssignmentGuardContext,
	): AssignmentGuardVerdict;
	readingArrived(
		reading: AssignmentRiskReading,
		ctx: AssignmentGuardContext,
	): AssignmentGuardVerdict;
	/** Record a halt the caller is enforcing; true when it begins or its reason changed. */
	recordHalt(
		reason: AssignmentHaltReason,
		reading: AssignmentRiskReading | null,
	): boolean;
	/** Forget the latest reading (execution changed). */
	invalidate(): void;
	/** Forget consecutive read failures (execution turned off). */
	resetFailures(): void;
	haltReason(): AssignmentHaltReason | null;
	/** The limits as the `risk_stop` log line names them. */
	limitLogFields(): {
		readonly night_loss_stop_usd: number;
		readonly loss_budget_usd: number;
		readonly max_open_cost_usd: number;
		readonly max_market_cost_usd?: number;
		readonly max_event_cost_usd?: number;
		readonly e_process_alpha?: number;
		readonly e_process_r_min?: number;
		readonly e_process_min_settled?: number;
	};
	/** A new slot's per-market cost cap: its share of open-cost headroom; 0 without a reading. */
	slotCapUsd(configuredUsd: number, targetLiveSlots: number): number;
	/** Optional scoped admission headroom across assignment, per-market, and correlated event caps. */
	scopedCapacityUsd?(
		target: AssignmentScopedCapacityTarget,
	): AssignmentScopedCapacity;
}

export interface AssignmentGuardDeps {
	readonly limits: AssignmentGuardLimits;
	/** One risk reading; unset makes every read fail (fail closed). */
	readonly read?: () => Promise<AssignmentRiskReading>;
}

function errorName(error: unknown): string {
	return error instanceof Error ? error.name : "unknown";
}

export function createAssignmentRiskGuard(
	deps: AssignmentGuardDeps,
): AssignmentRiskGuard {
	const { limits } = deps;
	/** The current halt, if any, and the night it began in. */
	let halt: {
		reason: AssignmentHaltReason;
		nightStartMs: number | null;
	} | null = null;
	let latestReading: AssignmentRiskReading | null = null;
	/** Consecutive failed risk readings. */
	let failures = 0;
	/** When the risk reading and the pre-start refusal last got their lines. */
	const loggedAtMs = new Map<string, number>();

	function throttled(
		lastAtMs: Map<string, number>,
		key: string,
		everyMs: number,
		nowMs: number,
	): boolean {
		const last = lastAtMs.get(key);
		if (last !== undefined && nowMs - last < everyMs) return true;
		lastAtMs.set(key, nowMs);
		return false;
	}

	return {
		limits,
		pollEveryMs: GUARD_POLL_EVERY_MS,
		refuseBeforeRead(ctx) {
			if (
				halt?.reason === "loss_budget_spent" ||
				halt?.reason === "e_process_kill"
			) {
				latestReading = null;
				return { kind: "refuse", stopReason: halt.reason };
			}
			// The budget counts fills from the risk start: before it, no limit
			// could read a loss, so nothing is admitted.
			if (ctx.nowMs < limits.startMs) {
				latestReading = null;
				if (
					!throttled(
						loggedAtMs,
						"before_start",
						READING_LOG_EVERY_MS,
						ctx.nowMs,
					)
				) {
					ctx.log.info(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "market_pending",
							reason: "canary_not_started",
							canary_start_ms: limits.startMs,
							active_markets: ctx.activeMarkets,
						},
						"market-maker canary not started; admitting no market",
					);
				}
				return { kind: "refuse", stopReason: "canary_not_started" };
			}
			return null;
		},
		read() {
			if (!deps.read) return Promise.reject(new Error("risk_reader_missing"));
			return deps.read();
		},
		readFailed(error, ctx) {
			latestReading = null;
			failures += 1;
			if (!ctx.live) return { kind: "refuse" };
			if (failures >= GUARD_UNREADABLE_HALT_AFTER) {
				return {
					kind: "halt",
					reason: "risk_unreadable",
					reading: null,
					stopReason: "risk_unreadable",
					consecutiveFailures: failures,
				};
			}
			// One line per failure, so the give-up count is countable (bug.5263).
			ctx.log.warn(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "risk_read_failed",
					reason: errorName(error),
					// bug.5280: the driver cause, scrubbed and bounded (as bug.5266).
					...safeErrorDimensions(error),
					consecutive_failures: failures,
					halt_after: GUARD_UNREADABLE_HALT_AFTER,
					active_markets: ctx.activeMarkets,
				},
				"market-maker risk reading failed; admitting no market this interval",
			);
			return { kind: "refuse", stopReason: "risk_read_failed" };
		},
		readingArrived(reading, ctx) {
			latestReading = reading;
			failures = 0;
			if (!ctx.live) return { kind: "refuse" };
			if (!throttled(loggedAtMs, "reading", READING_LOG_EVERY_MS, ctx.nowMs)) {
				ctx.log.info(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "risk_reading",
						night_start_ms: reading.nightStartMs,
						night_loss_usd: reading.nightLossUsd,
						total_loss_usd: reading.totalLossUsd,
						open_cost_usd: reading.openCostUsd,
						unmarked_shares: reading.unmarkedShares,
						...(reading.eProcess !== undefined
							? {
									e_process_value: reading.eProcess.eValue,
									e_process_threshold: reading.eProcess.threshold,
									e_process_settled_markets: reading.eProcess.settledMarkets,
								}
							: {}),
						halt_reason: halt?.reason ?? null,
						active_markets: ctx.activeMarkets,
					},
					"market-maker canary risk reading",
				);
			}
			const reason = assignmentRiskStop(reading, limits);
			if (
				halt?.reason === "night_loss_stop" &&
				halt.nightStartMs === reading.nightStartMs
			) {
				if (reason === "loss_budget_spent" || reason === "e_process_kill") {
					return { kind: "halt", reason, reading, stopReason: reason };
				}
				return { kind: "refuse", stopReason: halt.reason };
			}
			if (reason !== null) {
				return { kind: "halt", reason, reading, stopReason: reason };
			}
			if (halt !== null) {
				ctx.log.info(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "risk_resumed",
						previous_reason: halt.reason,
						night_loss_usd: reading.nightLossUsd,
						total_loss_usd: reading.totalLossUsd,
						open_cost_usd: reading.openCostUsd,
					},
					"market-maker lane limits hold again; admitting markets",
				);
				halt = null;
			}
			return { kind: "admit", stopReason: null };
		},
		recordHalt(reason, reading) {
			const changed = halt?.reason !== reason;
			halt = { reason, nightStartMs: reading?.nightStartMs ?? null };
			return changed;
		},
		invalidate() {
			latestReading = null;
		},
		resetFailures() {
			failures = 0;
		},
		haltReason() {
			return halt?.reason ?? null;
		},
		limitLogFields() {
			return {
				night_loss_stop_usd: limits.nightLossStopUsd,
				loss_budget_usd: limits.lossBudgetUsd,
				max_open_cost_usd: limits.maxOpenCostUsd,
				...(limits.maxMarketCostUsd !== undefined
					? { max_market_cost_usd: limits.maxMarketCostUsd }
					: {}),
				...(limits.maxEventCostUsd !== undefined
					? { max_event_cost_usd: limits.maxEventCostUsd }
					: {}),
				...(limits.eProcess !== undefined
					? {
							e_process_alpha: limits.eProcess.alpha,
							e_process_r_min: limits.eProcess.rMin,
							...(limits.eProcess.minSettledMarkets !== undefined
								? { e_process_min_settled: limits.eProcess.minSettledMarkets }
								: {}),
						}
					: {}),
			};
		},
		slotCapUsd(configuredUsd, targetLiveSlots) {
			if (latestReading === null) return 0;
			const effectiveConfiguredCap =
				limits.maxMarketCostUsd !== undefined
					? Math.min(configuredUsd, limits.maxMarketCostUsd)
					: configuredUsd;
			return slotCapacityUsd({
				configuredMarketCapUsd: effectiveConfiguredCap,
				maxOpenCostUsd: limits.maxOpenCostUsd,
				openCostUsd: latestReading.openCostUsd,
				targetLiveSlots,
			});
		},
		scopedCapacityUsd(target) {
			return scopedExposureCapacityUsd({
				reading: latestReading,
				limits,
				...target,
			});
		},
	};
}
