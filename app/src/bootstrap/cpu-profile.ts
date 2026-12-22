// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/cpu-profile`
 * Purpose: bug.5283 — say where the CPU goes in a stalled minute: one bounded sampled
 *   CPU capture per boot and one after a minute whose event-loop max is over a second,
 *   each reported as ONE log line of the top self-time frames.
 * Scope: Process-local, observation only. Uses the in-process inspector; changes no
 *   read, write or timer. Same behaviour on every environment, no env switch, no
 *   always-on sampling.
 * Invariants:
 *   - BOUNDED: a capture runs for a fixed window and never overlaps another one.
 *   - ONE_BOOT_CAPTURE: the boot capture runs once per process.
 *   - STALL_RATE_LIMIT: a stall capture starts at most once per ten minutes.
 *   - NEVER_THROWS: any inspector error is swallowed with one warn line; the process is unaffected.
 *   - AFTER_THE_FACT: a stall capture starts when the stalled minute is reported, so it samples what
 *     follows that minute, not the minute itself; the boot capture covers the start-up stall.
 * Side-effects: IO (inspector session, one info log per capture)
 * Links: bug.5283, src/bootstrap/publishers.ts
 * @internal
 */

import { Session } from "node:inspector";
import type { Logger } from "pino";

import { EVENT_NAMES } from "@/shared/observability/events";

export const BOOT_CAPTURE_MS = 45_000;
export const STALL_CAPTURE_MS = 20_000;
export const STALL_THRESHOLD_MS = 1_000;
/** The manager's bound (bug.5283, 09:36Z): it limits the diagnostic's own overhead and gates no trading decision. */
export const STALL_MIN_GAP_MS = 10 * 60_000;
/** Sampling interval in microseconds (V8's default is 1000). */
export const SAMPLING_INTERVAL_US = 5_000;
export const TOP_FRAMES = 8;

export type CpuProfileTrigger = "boot" | "stall";

/** The slice of a V8 CPU profile this module reads. */
export interface V8CpuProfile {
	readonly nodes: readonly {
		readonly id: number;
		readonly callFrame: {
			readonly functionName: string;
			readonly url: string;
			readonly lineNumber: number;
			/** 0-based, like lineNumber; V8 always sets it. */
			readonly columnNumber?: number;
		};
	}[];
	readonly samples?: readonly number[];
	readonly timeDeltas?: readonly number[];
}

export interface CpuProfileFrame {
	readonly frame: string;
	readonly self_ms: number;
	readonly pct: number;
}

export interface CpuProfileSummary {
	readonly samples: number;
	readonly total_ms: number;
	readonly top: readonly CpuProfileFrame[];
}

function shortUrl(url: string): string {
	if (url === "") return "";
	const parts = url
		.replace(/^file:\/\//, "")
		.split("/")
		.filter(Boolean);
	return parts.slice(-3).join("/");
}

function frameKey(node: V8CpuProfile["nodes"][number]): string {
	const name = node.callFrame.functionName || "(anonymous)";
	const where = shortUrl(node.callFrame.url);
	// Engine pseudo-frames, (program) (idle) (garbage collector) (root), carry no url.
	if (where === "") return name;
	// The column matters in a minified bundle: every function is on line 1 (bug.5283).
	const column =
		node.callFrame.columnNumber === undefined
			? ""
			: `:${node.callFrame.columnNumber + 1}`;
	return `${name} ${where}:${node.callFrame.lineNumber + 1}${column}`;
}

/**
 * Pure: top self-time frames of a V8 CPU profile. A sample's time is the delta to the
 * NEXT sample (the last sample gets the sampling interval). Samples of the same function
 * at the same line, reached by different call paths, add up.
 */
export function summariseCpuProfile(
	profile: V8CpuProfile,
	topFrames: number = TOP_FRAMES,
	intervalUs: number = SAMPLING_INTERVAL_US,
): CpuProfileSummary {
	const samples = profile.samples ?? [];
	const deltas = profile.timeDeltas ?? [];
	const byId = new Map(profile.nodes.map((node) => [node.id, node]));
	const selfUs = new Map<string, number>();
	let totalUs = 0;
	for (let i = 0; i < samples.length; i += 1) {
		const node = byId.get(samples[i] as number);
		if (!node) continue;
		const us = Math.max(0, deltas[i + 1] ?? intervalUs);
		const key = frameKey(node);
		selfUs.set(key, (selfUs.get(key) ?? 0) + us);
		totalUs += us;
	}
	const top = [...selfUs.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, topFrames)
		.map(([frame, us]) => ({
			frame,
			self_ms: Math.round(us / 1e3),
			pct: totalUs === 0 ? 0 : Math.round((us / totalUs) * 1000) / 10,
		}));
	return { samples: samples.length, total_ms: Math.round(totalUs / 1e3), top };
}

/** The inspector session surface used here (node:inspector's Session satisfies it). */
export interface ProfilerSession {
	connect(): void;
	disconnect(): void;
	post(
		method: string,
		params: object | undefined,
		callback: (err: Error | null, result?: unknown) => void,
	): void;
}

export interface CpuProfilerDeps {
	readonly logger: Logger;
	/** Test seam. */
	readonly createSession?: () => ProfilerSession;
	readonly setTimeout?: (fn: () => void, ms: number) => unknown;
	readonly clearTimeout?: (handle: unknown) => void;
	readonly now?: () => number;
}

/** The newest finished capture, kept so the health read can carry it when the log line is dropped (bug.5261). */
export interface LastCpuProfile {
	readonly trigger: CpuProfileTrigger;
	readonly at: string;
	readonly window_ms: number;
	readonly samples: number;
	readonly total_ms: number;
	readonly top: readonly CpuProfileFrame[];
}

export interface CpuProfiler {
	/** Summary of the newest finished capture, or null before the first one. */
	last(): LastCpuProfile | null;
	/** Start the one boot capture; a second call does nothing. */
	captureAtBoot(): void;
	/** Report a minute's event-loop max; over the threshold, starts a stall capture if allowed. */
	onEventLoopMax(maxMs: number): void;
	/** Stop a running capture without logging it. */
	dispose(): void;
}

function send(
	session: ProfilerSession,
	method: string,
	params?: object,
): Promise<unknown> {
	return new Promise((resolve, reject) => {
		session.post(method, params, (err, result) =>
			err ? reject(err) : resolve(result),
		);
	});
}

export function createCpuProfiler(deps: CpuProfilerDeps): CpuProfiler {
	const createSession =
		deps.createSession ?? (() => new Session() as unknown as ProfilerSession);
	const schedule =
		deps.setTimeout ??
		((fn: () => void, ms: number) => {
			const handle = setTimeout(fn, ms);
			handle.unref?.();
			return handle;
		});
	const cancel =
		deps.clearTimeout ??
		((handle: unknown) => clearTimeout(handle as NodeJS.Timeout));
	const now = deps.now ?? Date.now;

	let active = false;
	let bootStarted = false;
	let lastStallStartMs: number | null = null;
	let disposed = false;
	let lastSummary: LastCpuProfile | null = null;
	let current: { timer: unknown; release: () => void } | null = null;

	const capture = async (trigger: CpuProfileTrigger, windowMs: number) => {
		active = true;
		let session: ProfilerSession | null = null;
		try {
			session = createSession();
			session.connect();
			await send(session, "Profiler.enable");
			await send(session, "Profiler.setSamplingInterval", {
				interval: SAMPLING_INTERVAL_US,
			});
			await send(session, "Profiler.start");
			if (disposed) return;
			await new Promise<void>((resolve) => {
				current = { timer: schedule(resolve, windowMs), release: resolve };
			});
			if (disposed) return;
			const stopped = (await send(session, "Profiler.stop")) as {
				profile?: V8CpuProfile;
			};
			if (disposed) return;
			if (!stopped?.profile) throw new Error("no_profile");
			const summary = summariseCpuProfile(stopped.profile);
			lastSummary = {
				trigger,
				at: new Date(now()).toISOString(),
				window_ms: windowMs,
				samples: summary.samples,
				total_ms: summary.total_ms,
				top: summary.top,
			};
			deps.logger.info(
				{
					event: EVENT_NAMES.PROCESS_CPU_PROFILE,
					trigger,
					window_ms: windowMs,
					interval_us: SAMPLING_INTERVAL_US,
					samples: summary.samples,
					total_ms: summary.total_ms,
					top: summary.top,
				},
				"cpu profile",
			);
		} catch (err) {
			if (disposed) return;
			deps.logger.warn(
				{
					event: EVENT_NAMES.PROCESS_CPU_PROFILE,
					trigger,
					unavailable: true,
					err: err instanceof Error ? err.message : String(err),
				},
				"cpu profile unavailable",
			);
		} finally {
			current = null;
			try {
				if (session) {
					await send(session, "Profiler.disable").catch(() => undefined);
					session.disconnect();
				}
			} catch {
				// Already disconnected: nothing left to release.
			}
			active = false;
		}
	};

	return {
		last: () => lastSummary,
		captureAtBoot() {
			if (bootStarted || active || disposed) return;
			bootStarted = true;
			void capture("boot", BOOT_CAPTURE_MS).catch(() => undefined);
		},
		onEventLoopMax(maxMs) {
			if (disposed || active || !(maxMs > STALL_THRESHOLD_MS)) return;
			const nowMs = now();
			if (
				lastStallStartMs !== null &&
				nowMs - lastStallStartMs < STALL_MIN_GAP_MS
			) {
				return;
			}
			lastStallStartMs = nowMs;
			void capture("stall", STALL_CAPTURE_MS).catch(() => undefined);
		},
		dispose() {
			disposed = true;
			// Release the waiting capture: it skips the stop and the log, then its
			// finally disables the profiler and disconnects the session.
			if (current) {
				cancel(current.timer);
				current.release();
			}
		},
	};
}
