// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@shared/observability/server/log-line-counter`
 * Purpose: How many log lines and bytes this process wrote to stdout, so a gap in Loki
 *   can be told from a gap in the app (bug.5261: candidate-a and preview lose stretches of
 *   lines after the app wrote them; the shipper, Alloy and Loki sit outside this repo).
 * Scope: A process-wide pair of cumulative counters, fed by the stdout write, and a
 *   once-a-minute heartbeat that reports them. Nothing parses a line, changes a line or
 *   waits on a line. bug.5283: the same heartbeat reports how long the stdout writes took
 *   in the window (total and slowest), because the write is synchronous and a blocked
 *   pipe would block the event loop for that long.
 * Invariants:
 *   - CUMULATIVE_SURVIVES_LOSS: `lines_total` and `bytes_total` only grow, so a lost
 *     heartbeat costs nothing: the next one still carries the full count, and `seq`
 *     shows how many were lost.
 *   - NEVER_BLOCKS_A_WRITE: counting is two additions; any error is swallowed and the
 *     line is written as before.
 *   - ONE_HEARTBEAT_PER_PROCESS: the first logger that asks starts one unref'd timer;
 *     later loggers share it. Test tooling never starts it.
 * Side-effects: one setInterval (unref'd) once per process.
 * Links: work/items/bug.5261
 * @public
 */

export interface LogLineSnapshot {
	/** Heartbeat number since process start; a gap in the Loki series is a lost line. */
	seq: number;
	lines_total: number;
	bytes_total: number;
	lines_since_last: number;
	bytes_since_last: number;
	/** Milliseconds since the previous heartbeat. */
	window_ms: number;
	/** bug.5283: milliseconds spent inside stdout writes in this window (sum). */
	stdout_write_ms_total: number;
	/** bug.5283: the slowest single stdout write in this window, in milliseconds. */
	stdout_write_ms_max: number;
}

export interface LogLineCounter {
	/** Count one stdout write. */
	note(line: string | Uint8Array): void;
	/** bug.5283: record how long one stdout write took, in milliseconds. */
	noteWrite?(ms: number): void;
	/** Read the counters and advance the heartbeat window. */
	snapshot(nowMs: number): LogLineSnapshot;
}

export function createLogLineCounter(startedAtMs: number): LogLineCounter {
	let lines = 0;
	let bytes = 0;
	let seq = 0;
	let lastLines = 0;
	let lastBytes = 0;
	let lastAtMs = startedAtMs;
	let writeMsTotal = 0;
	let writeMsMax = 0;
	return {
		note(line) {
			try {
				lines += 1;
				bytes +=
					typeof line === "string" ? Buffer.byteLength(line) : line.length;
			} catch {
				// counting never reaches the write
			}
		},
		noteWrite(ms) {
			if (!(ms >= 0)) return;
			writeMsTotal += ms;
			if (ms > writeMsMax) writeMsMax = ms;
		},
		snapshot(nowMs) {
			seq += 1;
			const out: LogLineSnapshot = {
				seq,
				lines_total: lines,
				bytes_total: bytes,
				lines_since_last: lines - lastLines,
				bytes_since_last: bytes - lastBytes,
				window_ms: Math.max(0, nowMs - lastAtMs),
				stdout_write_ms_total: Math.round(writeMsTotal * 10) / 10,
				stdout_write_ms_max: Math.round(writeMsMax * 10) / 10,
			};
			writeMsTotal = 0;
			writeMsMax = 0;
			lastLines = lines;
			lastBytes = bytes;
			lastAtMs = nowMs;
			return out;
		},
	};
}

const COUNTER_KEY = Symbol.for("poly.observability.log-line-counter");
const HEARTBEAT_KEY = Symbol.for("poly.observability.log-line-heartbeat");

type Holder = Record<symbol, unknown>;

/** The one counter of this process (globalThis-backed, like the metrics registry). */
export function processLogLineCounter(): LogLineCounter {
	const holder = globalThis as unknown as Holder;
	let counter = holder[COUNTER_KEY] as LogLineCounter | undefined;
	if (!counter) {
		counter = createLogLineCounter(Date.now());
		holder[COUNTER_KEY] = counter;
	}
	return counter;
}

/** Wrap a stdout stream's `write` so every line is counted before it is written. */
export function countStdoutWrites<
	S extends { write: (chunk: never) => unknown },
>(
	stream: S,
	counter: LogLineCounter,
	clockMs: () => number = () => performance.now(),
): S {
	const original = stream.write.bind(stream) as (chunk: never) => unknown;
	stream.write = ((chunk: string | Uint8Array) => {
		// Counts attempts: a line is counted before it is written, and the heartbeat's own
		// line lands in the next window.
		try {
			counter.note(chunk);
		} catch {
			// counting never reaches the write
		}
		let startMs: number | null = null;
		try {
			startMs = clockMs();
		} catch {
			// timing never reaches the write
		}
		try {
			return original(chunk as never);
		} finally {
			// The time is taken whether the write returns or throws.
			if (startMs !== null) {
				try {
					counter.noteWrite?.(clockMs() - startMs);
				} catch {
					// timing never reaches the write
				}
			}
		}
	}) as unknown as S["write"];
	return stream;
}

export const LOG_LINE_HEARTBEAT_MS = 60_000;

/** Start the once-a-minute report; true when this call started it. */
export function startLogLineHeartbeat(
	report: (snapshot: LogLineSnapshot) => void,
	counter: LogLineCounter = processLogLineCounter(),
	options: { everyMs?: number; now?: () => number } = {},
): boolean {
	const holder = globalThis as unknown as Holder;
	if (holder[HEARTBEAT_KEY]) return false;
	const now = options.now ?? Date.now;
	const timer = setInterval(() => {
		try {
			report(counter.snapshot(now()));
		} catch {
			// observability only
		}
	}, options.everyMs ?? LOG_LINE_HEARTBEAT_MS);
	(timer as { unref?: () => void }).unref?.();
	holder[HEARTBEAT_KEY] = timer;
	return true;
}
