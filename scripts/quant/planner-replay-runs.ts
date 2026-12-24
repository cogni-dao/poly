// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Replay results carried between waves (task.1791071242).
 *
 * A runner with little disk and memory converts a batch of captures, replays it with
 * `--delete-captures --save-runs F`, and starts the next wave with `--load-runs F`. The last
 * wave has no `--save-runs`: it loads every earlier result, replays its own captures and
 * prints the one report, exactly as a single pass over every capture would. A saved file
 * holds results only (fills, markets, counts), never a capture.
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { CaptureHeader, ReplayResult } from "./planner-replay-lib";

export interface ArmRun {
	slug: string;
	r: ReplayResult;
	header: CaptureHeader;
}

interface SavedRuns {
	version: 1;
	/** What the results were made with; a wave replayed with anything else must not join them. */
	key: string;
	runs: ArmRun[][];
}

/** Arms and replay options of a run: two waves join only when these are equal. */
export function runsKey(
	specs: readonly string[],
	options: { cycleMs: number; placeLatencyMs: number },
): string {
	return JSON.stringify({
		specs,
		cycleMs: options.cycleMs,
		placeLatencyMs: options.placeLatencyMs,
	});
}

// JSON has no NaN or Infinity; keep them exact instead of letting them become null.
const NON_FINITE = new Set(["NaN", "Infinity", "-Infinity"]);

function replacer(_k: string, v: unknown): unknown {
	return typeof v === "number" && !Number.isFinite(v) ? String(v) : v;
}

function reviver(_k: string, v: unknown): unknown {
	return typeof v === "string" && NON_FINITE.has(v) ? Number(v) : v;
}

export function saveRuns(file: string, key: string, runs: ArmRun[][]): void {
	const saved: SavedRuns = { version: 1, key, runs };
	const tmp = `${file}.tmp`;
	writeFileSync(tmp, JSON.stringify(saved, replacer));
	renameSync(tmp, file); // a wave that dies leaves the previous whole file
}

export function loadRuns(file: string, key: string): ArmRun[][] {
	const saved = JSON.parse(readFileSync(file, "utf8"), reviver) as SavedRuns;
	if (saved.version !== 1) throw new Error(`${file}: unknown runs version`);
	if (saved.key !== key)
		throw new Error(
			`${file}: saved with other arms or options (${saved.key}); this wave has ${key}`,
		);
	return saved.runs;
}
