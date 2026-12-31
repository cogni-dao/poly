// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/copy-trade/position-gap-lineage-dry-run`
 * Purpose: Prove the production dry-run walk: windows tile, a timed-out window halves and
 *   retries, a unit that keeps failing is dropped and makes the walk incomplete, totals are
 *   exact sums, and the walk resumes where a tick stopped.
 * Scope: Fake store; no database (the component test owns the SQL).
 * Invariants:
 *   - HALVE_AND_RETRY: three failures in a row drop a unit; fewer retry smaller.
 *   - RESUMABLE: stopping mid-walk and advancing again yields the same totals as one pass.
 *   - EXACT_SUMS: group rows and bytes add across windows; hour buckets add exactly.
 * Side-effects: none
 * Links: src/features/copy-trade/position-gap-lineage-dry-run.ts, bug.5103
 * @public
 */

import { describe, expect, it } from "vitest";

import {
	advanceDryRunWalk,
	DRY_RUN_MIN_WINDOW_ROWS,
	type DryRunSnapshots,
	type DryRunStore,
	isWalkDone,
	newDryRunWalk,
	startDryRunWalk,
	summarizeDryRunWalk,
} from "@/features/lineage-retention";

const CUTOFF = "2026-12-06 00:00:00+00";

const GROUP = (rows: number, bytes: number, hours: number) => ({
	algorithmId: "poly.copy-mirror.position-gap",
	contractVersion: "v2",
	totalRows: rows,
	totalBytes: bytes,
	eligibleRows: rows - 1,
	eligibleBytes: bytes - 10,
	sampleRows: hours,
	sampleBytes: hours * 100,
});

function store(options: {
	/** Boundaries by `after`; the last window has no entry. */
	edges?: Record<string, string>;
	snapshotFailures?: Error[];
}): { store: DryRunStore; sizes: number[] } {
	const sizes: number[] = [];
	const failures = [...(options.snapshotFailures ?? [])];
	return {
		sizes,
		store: {
			async walkCutoff() {
				return CUTOFF;
			},
			async runWindowBoundary() {
				return null;
			},
			async dryRunRuns() {
				return {
					eligible: 2,
					keptStatus: 1,
					keptReferenced: 1,
					keptNewest: 1,
				};
			},
			async snapshotWindowBoundary(_account, after, rows) {
				sizes.push(rows);
				const failure = failures.shift();
				if (failure) throw failure;
				return options.edges?.[after] ?? null;
			},
			async dryRunSnapshots(): Promise<DryRunSnapshots> {
				return {
					groups: [GROUP(10, 1_000, 2)],
					keptFill: 1,
					keptDecision: 2,
					keptRun: 3,
					eligibleOver7d: 1,
				};
			},
		},
	};
}

const timeout = () =>
	Object.assign(new Error("canceling statement"), { code: "57014" });

describe("dry-run walk", () => {
	it("adds exact rows, bytes and hour buckets across windows and finishes complete", async () => {
		const { store: s } = store({ edges: { "-infinity": "a", a: "b" } });
		const walk = newDryRunWalk();
		startDryRunWalk(walk, [], ["acct"], 0, CUTOFF, 1_000);
		await advanceDryRunWalk(s, walk, () => false);
		const summary = summarizeDryRunWalk(walk);
		expect(summary).toMatchObject({
			complete: true,
			windows: 3,
			eligibleSnapshots: 21,
			eligibleSnapshotBytes: 2_370,
			eligibleSnapshotsBeforeSample: 27,
			eligibleSnapshotBytesBeforeSample: 2_970,
			totalSnapshots: 30,
			totalSnapshotBytes: 3_000,
			sampleRows: 6,
			sampleBytes: 600,
			keptSnapshotsFill: 3,
			keptSnapshotsDecision: 6,
			keptSnapshotsRun: 9,
			// One eligible row over 7 days per window, summed across the three windows.
			eligibleOver7d: 3,
		});
		expect(summary.perAccount).toEqual([
			{ billingAccountId: "acct", eligibleSnapshots: 27, eligibleBytes: 2_970 },
		]);
		expect(summary.groups).toHaveLength(1);
	});

	it("resumes where a tick stopped and ends with the same totals as one pass", async () => {
		const edges = { "-infinity": "a", a: "b" };
		const oneShot = newDryRunWalk();
		startDryRunWalk(
			oneShot,
			[{ billingAccountId: "acct", targetId: "t" }],
			["acct"],
			0,
			CUTOFF,
		);
		await advanceDryRunWalk(store({ edges }).store, oneShot, () => false);

		const stepped = newDryRunWalk();
		startDryRunWalk(
			stepped,
			[{ billingAccountId: "acct", targetId: "t" }],
			["acct"],
			0,
			CUTOFF,
		);
		const s = store({ edges }).store;
		let budget = 2;
		let ticks = 0;
		while (!isWalkDone(stepped) && ticks < 20) {
			budget = 2; // one window per tick: a boundary and a count, each checked
			await advanceDryRunWalk(s, stepped, () => budget-- <= 0);
			ticks += 1;
		}
		expect(ticks).toBeGreaterThan(1);
		const { windows: _a, ...stepSummary } = summarizeDryRunWalk(stepped);
		const { windows: _b, ...oneSummary } = summarizeDryRunWalk(oneShot);
		expect(stepSummary).toEqual(oneSummary);
	});

	it("halves a window that times out and retries it, down to a floor", async () => {
		const { store: s, sizes } = store({
			snapshotFailures: [timeout()],
		});
		const walk = newDryRunWalk();
		startDryRunWalk(walk, [], ["acct"], 0, CUTOFF, 1_000);
		await advanceDryRunWalk(s, walk, () => false);
		expect(sizes).toEqual([1_000, 500]);
		expect(summarizeDryRunWalk(walk).complete).toBe(true);
		expect(DRY_RUN_MIN_WINDOW_ROWS).toBe(100);
	});

	it("stops a unit after three failures, finishes the others, and retries it next tick", async () => {
		const { store: s } = store({
			snapshotFailures: [timeout(), timeout(), timeout()],
		});
		const walk = newDryRunWalk();
		startDryRunWalk(
			walk,
			[{ billingAccountId: "acct", targetId: "t" }],
			["acct", "acct-2"],
			0,
			CUTOFF,
		);
		// Tick 1 ends after two failures in a row; tick 2's first window is the third failure.
		await advanceDryRunWalk(s, walk, () => false);
		await advanceDryRunWalk(s, walk, () => false);
		const first = summarizeDryRunWalk(walk);
		expect(first).toMatchObject({
			complete: false,
			failedUnits: 1,
			failedCode: "57014",
			unitsDone: 2,
			unitsTotal: 3,
			cutoff: CUTOFF,
		});
		// The other account and the run unit still counted.
		expect(first.eligibleSnapshotsBeforeSample).toBe(9);
		expect(first.eligibleRuns).toBe(2);
		// The next tick retries the failed unit from its position and completes the walk.
		await advanceDryRunWalk(s, walk, () => false);
		const second = summarizeDryRunWalk(walk);
		expect(second).toMatchObject({
			complete: true,
			failedUnits: 0,
			unitsDone: 3,
		});
		expect(second.eligibleSnapshotsBeforeSample).toBe(18);
	});

	it("ends the tick after two window failures in a row", async () => {
		const { store: s, sizes } = store({
			snapshotFailures: [timeout(), timeout()],
		});
		const walk = newDryRunWalk();
		startDryRunWalk(walk, [], ["acct"], 0, CUTOFF);
		await advanceDryRunWalk(s, walk, () => false);
		// Two attempts, then the tick stops; the unit has not failed and the walk is incomplete.
		expect(sizes).toEqual([1_000, 500]);
		expect(summarizeDryRunWalk(walk)).toMatchObject({
			complete: false,
			failedUnits: 0,
		});
		// The next tick resumes at the halved size and finishes.
		await advanceDryRunWalk(s, walk, () => false);
		expect(sizes.slice(2)).toEqual([250]);
		expect(summarizeDryRunWalk(walk).complete).toBe(true);
	});

	it("passes the walk's frozen cutoff to every window", async () => {
		const seen: string[] = [];
		const base = store({ edges: { "-infinity": "a" } }).store;
		const spy: DryRunStore = {
			...base,
			async snapshotWindowBoundary(a, b, c, cutoffAt) {
				seen.push(cutoffAt);
				return base.snapshotWindowBoundary(a, b, c, cutoffAt);
			},
			async dryRunSnapshots(a, b, c, cutoffAt) {
				seen.push(cutoffAt);
				return base.dryRunSnapshots(a, b, c, cutoffAt);
			},
		};
		const walk = newDryRunWalk();
		startDryRunWalk(walk, [], ["acct"], 0, CUTOFF);
		await advanceDryRunWalk(spy, walk, () => false);
		expect(seen.length).toBeGreaterThan(2);
		expect(new Set(seen)).toEqual(new Set([CUTOFF]));
	});

	it("is not complete before it starts or while units remain", () => {
		const walk = newDryRunWalk();
		expect(summarizeDryRunWalk(walk).complete).toBe(false);
		startDryRunWalk(walk, [], ["acct"], 0, CUTOFF);
		expect(summarizeDryRunWalk(walk)).toMatchObject({
			complete: false,
			unitsDone: 0,
			unitsTotal: 1,
		});
	});

	it("caps windows per call via maxWindows and resumes cleanly (bug.5382)", async () => {
		const edges = { "-infinity": "a", a: "b", b: "c", c: "d" };
		const { store: s } = store({ edges });
		const walk = newDryRunWalk();
		startDryRunWalk(walk, [], ["acct"], 0, CUTOFF);

		await advanceDryRunWalk(s, walk, () => false, { maxWindows: 2 });
		expect(summarizeDryRunWalk(walk)).toMatchObject({
			complete: false,
			windows: 2,
		});

		await advanceDryRunWalk(s, walk, () => false, { maxWindows: 2 });
		expect(summarizeDryRunWalk(walk)).toMatchObject({
			complete: false,
			windows: 4,
		});

		await advanceDryRunWalk(s, walk, () => false, { maxWindows: 2 });
		expect(summarizeDryRunWalk(walk)).toMatchObject({
			complete: true,
			windows: 5,
		});
	});

	it("pauses between statements and re-checks shouldStop after sleeping (bug.5382)", async () => {
		const events: string[] = [];
		const base = store({ edges: { "-infinity": "a" } }).store;
		const spy: DryRunStore = {
			...base,
			async snapshotWindowBoundary(a, b, c, d) {
				events.push("boundary");
				return base.snapshotWindowBoundary(a, b, c, d);
			},
			async dryRunSnapshots(a, b, c, d) {
				events.push("count");
				return base.dryRunSnapshots(a, b, c, d);
			},
		};
		const walk = newDryRunWalk();
		startDryRunWalk(walk, [], ["acct"], 0, CUTOFF);
		await advanceDryRunWalk(spy, walk, () => false, {
			interStatementPauseMs: 300,
			sleep: async (ms) => {
				events.push(`sleep:${ms}`);
			},
		});
		expect(events).toEqual([
			"boundary",
			"sleep:300",
			"count",
			"sleep:300",
			"boundary",
			"sleep:300",
			"count",
		]);

		let stopped = false;
		const stopEvents: string[] = [];
		const stopSpy: DryRunStore = {
			...base,
			async snapshotWindowBoundary(a, b, c, d) {
				stopEvents.push("boundary");
				return base.snapshotWindowBoundary(a, b, c, d);
			},
			async dryRunSnapshots(a, b, c, d) {
				stopEvents.push("count");
				return base.dryRunSnapshots(a, b, c, d);
			},
		};
		const walk2 = newDryRunWalk();
		startDryRunWalk(walk2, [], ["acct"], 0, CUTOFF);
		await advanceDryRunWalk(stopSpy, walk2, () => stopped, {
			interStatementPauseMs: 300,
			sleep: async () => {
				stopEvents.push("sleep");
				stopped = true;
			},
		});
		expect(stopEvents).toEqual(["boundary", "sleep"]);
		expect(summarizeDryRunWalk(walk2).windows).toBe(0);
	});
});
