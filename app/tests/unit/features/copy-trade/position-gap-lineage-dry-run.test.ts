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
} from "@/features/copy-trade/position-gap-lineage-dry-run";

const GROUP = (rows: number, bytes: number, hours: number) => ({
	algorithmId: "poly.copy-mirror.position-gap",
	contractVersion: "v2",
	totalRows: rows,
	totalBytes: bytes,
	eligibleRows: rows - 1,
	eligibleBytes: bytes - 10,
	eligibleHourBuckets: hours,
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
				};
			},
		},
	};
}

const timeout = () => Object.assign(new Error("canceling statement"), { code: "57014" });

describe("dry-run walk", () => {
	it("adds exact rows, bytes and hour buckets across windows and finishes complete", async () => {
		const { store: s } = store({ edges: { "-infinity": "a", a: "b" } });
		const walk = newDryRunWalk();
		startDryRunWalk(walk, [], ["acct"], 0, 1_000);
		await advanceDryRunWalk(s, walk, () => false);
		const summary = summarizeDryRunWalk(walk);
		expect(summary).toMatchObject({
			complete: true,
			windows: 3,
			eligibleSnapshots: 27,
			eligibleSnapshotBytes: 2_970,
			totalSnapshots: 30,
			totalSnapshotBytes: 3_000,
			hourlyKeepRows: 6,
			keptSnapshotsFill: 3,
			keptSnapshotsDecision: 6,
			keptSnapshotsRun: 9,
		});
		expect(summary.perAccount).toEqual([
			{ billingAccountId: "acct", eligibleSnapshots: 27, eligibleBytes: 2_970 },
		]);
		expect(summary.groups).toHaveLength(1);
	});

	it("resumes where a tick stopped and ends with the same totals as one pass", async () => {
		const edges = { "-infinity": "a", a: "b" };
		const oneShot = newDryRunWalk();
		startDryRunWalk(oneShot, [{ billingAccountId: "acct", targetId: "t" }], ["acct"], 0);
		await advanceDryRunWalk(store({ edges }).store, oneShot, () => false);

		const stepped = newDryRunWalk();
		startDryRunWalk(stepped, [{ billingAccountId: "acct", targetId: "t" }], ["acct"], 0);
		const s = store({ edges }).store;
		let budget = 1;
		let ticks = 0;
		while (!isWalkDone(stepped) && ticks < 20) {
			budget = 1; // one window per tick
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
			snapshotFailures: [timeout(), timeout()],
		});
		const walk = newDryRunWalk();
		startDryRunWalk(walk, [], ["acct"], 0, 1_000);
		await advanceDryRunWalk(s, walk, () => false);
		expect(sizes).toEqual([1_000, 500, 250]);
		expect(summarizeDryRunWalk(walk).complete).toBe(true);
		expect(DRY_RUN_MIN_WINDOW_ROWS).toBe(100);
	});

	it("drops a unit after three failures in a row and reports the walk incomplete", async () => {
		const { store: s } = store({
			snapshotFailures: [timeout(), timeout(), timeout()],
		});
		const walk = newDryRunWalk();
		startDryRunWalk(walk, [{ billingAccountId: "acct", targetId: "t" }], ["acct", "acct-2"], 0);
		await advanceDryRunWalk(s, walk, () => false);
		const summary = summarizeDryRunWalk(walk);
		expect(summary).toMatchObject({
			complete: false,
			failures: 1,
			failedCode: "57014",
			unitsDone: 3,
			unitsTotal: 3,
		});
		// The second account still counted.
		expect(summary.eligibleSnapshots).toBe(9);
		expect(summary.eligibleRuns).toBe(2);
	});

	it("is not complete before it starts or while units remain", () => {
		const walk = newDryRunWalk();
		expect(summarizeDryRunWalk(walk).complete).toBe(false);
		startDryRunWalk(walk, [], ["acct"], 0);
		expect(summarizeDryRunWalk(walk)).toMatchObject({ complete: false, unitsDone: 0, unitsTotal: 1 });
	});
});
