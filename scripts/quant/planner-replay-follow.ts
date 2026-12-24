// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Capture queue for planner-replay --follow (task.1791071242).
 *
 * The tape converter writes whole captures into a directory and, when it ends, a
 * `.done` file (`planner-replay-tape.py --max-pending-mb`). The replay takes them one at
 * a time and deletes each, so the captures on disk stay near the converter's bound
 * instead of the size of the window. A capture is read only after its final rename
 * (`.jsonl`; a `.jsonl.part` is still being written).
 */

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

export const DONE_FILE = ".done";
export const FOLLOW_IDLE_MAX_MS = 30 * 60_000;

export interface FollowOptions {
	pollMs?: number;
	/** The longest the queue may sit with nothing new and no `.done`. */
	idleMaxMs?: number;
	/** Test seams. */
	list?: (dir: string) => string[];
	exists?: (file: string) => boolean;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}

/**
 * Yields each finished capture in name order, as the converter writes them. The consumer
 * deletes a file after it runs; one still on disk is not yielded twice. Ends when the
 * converter is done and every capture it wrote has been yielded.
 */
export async function* followCaptures(
	dir: string,
	opts: FollowOptions = {},
): AsyncGenerator<string> {
	const list = opts.list ?? ((d: string) => readdirSync(d));
	const exists = opts.exists ?? existsSync;
	const sleep =
		opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const now = opts.now ?? Date.now;
	const pollMs = opts.pollMs ?? 250;
	const idleMaxMs = opts.idleMaxMs ?? FOLLOW_IDLE_MAX_MS;
	const yielded = new Set<string>();
	let lastProgressMs = now();
	for (;;) {
		// Read the sentinel BEFORE the listing: every rename precedes `.done`, so a
		// listing taken after it has seen the last capture.
		const done = exists(path.join(dir, DONE_FILE));
		const next = list(dir)
			.filter((f) => f.endsWith(".jsonl") && !yielded.has(f))
			.sort()[0];
		if (next !== undefined) {
			yielded.add(next);
			lastProgressMs = now();
			yield path.join(dir, next);
			lastProgressMs = now();
			continue;
		}
		if (done) return;
		if (now() - lastProgressMs > idleMaxMs)
			throw new Error(
				`no capture and no ${DONE_FILE} in ${dir} for ${Math.round(idleMaxMs / 1000)} s`,
			);
		await sleep(pollMs);
	}
}
