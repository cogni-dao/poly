// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/position-gap-lineage-dry-run`
 * Purpose: The production `dry_run` of the lineage retention job as a resumable walk, so the
 *   numbers a human approves are complete and exact (bug.5103). One 60-second pass could not
 *   cover a 166 GB table, and its byte figure was a biased 100-row sample.
 * Scope: Pure orchestration over a small store interface; no SQL here (the retention module
 *   owns it). Does not delete, schedule or log.
 * Invariants:
 *   - WINDOWED: every statement covers about `rows` aged rows, so none scans the backlog.
 *   - HALVE_AND_RETRY: a window that fails (statement timeout) halves its size and retries;
 *     after three failures in a row its unit is dropped and the walk can only report
 *     `complete=false`.
 *   - RESUMABLE: position and totals live in the `DryRunWalk` object, which the job keeps
 *     across 5-minute ticks. A finished walk is reused for an hour, then restarts.
 *   - EXACT_BYTES: bytes are the sum of stored `pg_column_size` over the rows counted.
 * Side-effects: store reads only.
 * Links: bug.5103, task.1791071028, https://poly.cognidao.org/knowledge/poly-storage-retention
 * @internal
 */

export const DRY_RUN_WINDOW_ROWS = 1_000;
export const DRY_RUN_MIN_WINDOW_ROWS = 100;
export const DRY_RUN_UNIT_FAILURES = 3;
/** A completed walk is reused for this long before the next one starts. */
export const DRY_RUN_REFRESH_MS = 60 * 60 * 1000;
/** Edges of the first and last windows. */
export const WALK_BEGINNING = "-infinity";
export const WALK_END = "infinity";

export interface RunTarget {
	billingAccountId: string;
	targetId: string;
}

export interface DryRunRuns {
	/** Aged runs delete mode would remove. */
	eligible: number;
	/** Aged runs kept because status is failed, halted or running. */
	keptStatus: number;
	/** Aged finished runs kept because an action or cohort references them. */
	keptReferenced: number;
	/** Aged finished, unreferenced runs kept as the newest of their target. */
	keptNewest: number;
}

/** Rows and exact stored bytes of one `algorithm_id` x `input_contract_version` group. */
export interface DryRunGroup {
	algorithmId: string;
	contractVersion: string;
	totalRows: number;
	totalBytes: number;
	eligibleRows: number;
	eligibleBytes: number;
	/** Distinct (algorithm, clock hour) buckets among eligible rows: the hourly-keep floor. */
	eligibleHourBuckets: number;
}

export interface DryRunSnapshots {
	groups: DryRunGroup[];
	/** Aged snapshots kept because a fill references them. */
	keptFill: number;
	/** Aged snapshots kept because a non-skipped decision references them. */
	keptDecision: number;
	/** Aged snapshots kept because a kept run references them. */
	keptRun: number;
}

/** What the walk needs from the retention store. Window edges are timestamptz text. */
export interface DryRunStore {
	runWindowBoundary(
		target: RunTarget,
		after: string,
		rows: number,
	): Promise<string | null>;
	dryRunRuns(
		target: RunTarget,
		after: string,
		upTo: string,
	): Promise<DryRunRuns>;
	snapshotWindowBoundary(
		billingAccountId: string,
		after: string,
		rows: number,
	): Promise<string | null>;
	dryRunSnapshots(
		billingAccountId: string,
		after: string,
		upTo: string,
	): Promise<DryRunSnapshots>;
}

interface UnitState {
	after: string;
	rows: number;
	failures: number;
}

export type WalkUnit =
	| ({ kind: "runs"; target: RunTarget } & UnitState)
	| ({ kind: "snapshots"; billingAccountId: string } & UnitState);

export interface DryRunWalk {
	/** Null until the walk starts; discovery fills it. */
	units: WalkUnit[] | null;
	index: number;
	startedAtMs: number | null;
	completedAtMs: number | null;
	failures: number;
	failedCode: string | null;
	windows: number;
	eligibleRuns: number;
	keptRunsStatus: number;
	keptRunsReferenced: number;
	keptRunsNewest: number;
	keptSnapshotsFill: number;
	keptSnapshotsDecision: number;
	keptSnapshotsRun: number;
	groups: Map<string, DryRunGroup>;
	perAccount: Map<string, { eligibleRows: number; eligibleBytes: number }>;
}

export function newDryRunWalk(): DryRunWalk {
	return {
		units: null,
		index: 0,
		startedAtMs: null,
		completedAtMs: null,
		failures: 0,
		failedCode: null,
		windows: 0,
		eligibleRuns: 0,
		keptRunsStatus: 0,
		keptRunsReferenced: 0,
		keptRunsNewest: 0,
		keptSnapshotsFill: 0,
		keptSnapshotsDecision: 0,
		keptSnapshotsRun: 0,
		groups: new Map(),
		perAccount: new Map(),
	};
}

/** Reset in place so a holder of the object keeps the same reference. */
export function resetDryRunWalk(walk: DryRunWalk): void {
	Object.assign(walk, newDryRunWalk());
}

export function startDryRunWalk(
	walk: DryRunWalk,
	targets: RunTarget[],
	accounts: string[],
	nowMs: number,
	windowRows: number = DRY_RUN_WINDOW_ROWS,
): void {
	walk.startedAtMs = nowMs;
	walk.units = [
		...targets.map(
			(target): WalkUnit => ({
				kind: "runs",
				target,
				after: WALK_BEGINNING,
				rows: windowRows,
				failures: 0,
			}),
		),
		...accounts.map(
			(billingAccountId): WalkUnit => ({
				kind: "snapshots",
				billingAccountId,
				after: WALK_BEGINNING,
				rows: windowRows,
				failures: 0,
			}),
		),
	];
	walk.index = 0;
}

export function isWalkDone(walk: DryRunWalk): boolean {
	return walk.units !== null && walk.index >= walk.units.length;
}

function errorCode(err: unknown): string {
	const read = (e: unknown): string | undefined => {
		if (typeof e !== "object" || e === null) return undefined;
		const code = (e as { code?: unknown }).code;
		return typeof code === "string" ? code : undefined;
	};
	const cause =
		typeof err === "object" && err !== null
			? (err as { cause?: unknown }).cause
			: undefined;
	return (
		read(err) ??
		read(cause) ??
		(err instanceof Error ? err.name : "unknown_error")
	);
}

function addGroups(walk: DryRunWalk, account: string, groups: DryRunGroup[]) {
	const acct = walk.perAccount.get(account) ?? {
		eligibleRows: 0,
		eligibleBytes: 0,
	};
	for (const g of groups) {
		const key = `${g.algorithmId}\u0000${g.contractVersion}`;
		const have = walk.groups.get(key);
		if (have) {
			have.totalRows += g.totalRows;
			have.totalBytes += g.totalBytes;
			have.eligibleRows += g.eligibleRows;
			have.eligibleBytes += g.eligibleBytes;
			have.eligibleHourBuckets += g.eligibleHourBuckets;
		} else {
			walk.groups.set(key, { ...g });
		}
		acct.eligibleRows += g.eligibleRows;
		acct.eligibleBytes += g.eligibleBytes;
	}
	walk.perAccount.set(account, acct);
}

/**
 * Take windows until the walk finishes or `shouldStop` says the tick is out of time.
 * A failed window halves and retries; a unit that keeps failing is dropped.
 */
export async function advanceDryRunWalk(
	store: DryRunStore,
	walk: DryRunWalk,
	shouldStop: () => boolean,
): Promise<void> {
	while (walk.units !== null && walk.index < walk.units.length) {
		if (shouldStop()) return;
		const unit = walk.units[walk.index];
		if (!unit) return;
		try {
			if (unit.kind === "runs") {
				const boundary = await store.runWindowBoundary(
					unit.target,
					unit.after,
					unit.rows,
				);
				const w = await store.dryRunRuns(
					unit.target,
					unit.after,
					boundary ?? WALK_END,
				);
				walk.eligibleRuns += w.eligible;
				walk.keptRunsStatus += w.keptStatus;
				walk.keptRunsReferenced += w.keptReferenced;
				walk.keptRunsNewest += w.keptNewest;
				walk.windows += 1;
				unit.failures = 0;
				if (boundary === null) walk.index += 1;
				else unit.after = boundary;
			} else {
				const boundary = await store.snapshotWindowBoundary(
					unit.billingAccountId,
					unit.after,
					unit.rows,
				);
				const w = await store.dryRunSnapshots(
					unit.billingAccountId,
					unit.after,
					boundary ?? WALK_END,
				);
				addGroups(walk, unit.billingAccountId, w.groups);
				walk.keptSnapshotsFill += w.keptFill;
				walk.keptSnapshotsDecision += w.keptDecision;
				walk.keptSnapshotsRun += w.keptRun;
				walk.windows += 1;
				unit.failures = 0;
				if (boundary === null) walk.index += 1;
				else unit.after = boundary;
			}
		} catch (err: unknown) {
			unit.failures += 1;
			unit.rows = Math.max(
				DRY_RUN_MIN_WINDOW_ROWS,
				Math.floor(unit.rows / 2),
			);
			if (unit.failures >= DRY_RUN_UNIT_FAILURES) {
				walk.failures += 1;
				walk.failedCode ??= errorCode(err);
				walk.index += 1;
			}
		}
	}
}

export interface DryRunSummary {
	/** True only when every unit finished and none was dropped. */
	complete: boolean;
	unitsDone: number;
	unitsTotal: number;
	windows: number;
	failures: number;
	failedCode: string | null;
	eligibleRuns: number;
	keptRunsStatus: number;
	keptRunsReferenced: number;
	keptRunsNewest: number;
	keptSnapshotsFill: number;
	keptSnapshotsDecision: number;
	keptSnapshotsRun: number;
	eligibleSnapshots: number;
	eligibleSnapshotBytes: number;
	totalSnapshots: number;
	totalSnapshotBytes: number;
	/** Hourly-keep floor: distinct (algorithm, clock hour) buckets among eligible rows. */
	hourlyKeepRows: number;
	/** Hourly-keep bytes: each group's buckets x its mean eligible row bytes. */
	hourlyKeepBytes: number;
	groups: DryRunGroup[];
	perAccount: Array<{
		billingAccountId: string;
		eligibleSnapshots: number;
		eligibleBytes: number;
	}>;
}

export function summarizeDryRunWalk(walk: DryRunWalk): DryRunSummary {
	const groups = [...walk.groups.values()].sort(
		(a, b) => b.totalBytes - a.totalBytes,
	);
	const sum = (pick: (g: DryRunGroup) => number) =>
		groups.reduce((total, g) => total + pick(g), 0);
	const hourlyKeepBytes = groups.reduce(
		(total, g) =>
			total +
			(g.eligibleRows > 0
				? Math.round((g.eligibleBytes / g.eligibleRows) * g.eligibleHourBuckets)
				: 0),
		0,
	);
	return {
		complete: isWalkDone(walk) && walk.failures === 0,
		unitsDone: Math.min(walk.index, walk.units?.length ?? 0),
		unitsTotal: walk.units?.length ?? 0,
		windows: walk.windows,
		failures: walk.failures,
		failedCode: walk.failedCode,
		eligibleRuns: walk.eligibleRuns,
		keptRunsStatus: walk.keptRunsStatus,
		keptRunsReferenced: walk.keptRunsReferenced,
		keptRunsNewest: walk.keptRunsNewest,
		keptSnapshotsFill: walk.keptSnapshotsFill,
		keptSnapshotsDecision: walk.keptSnapshotsDecision,
		keptSnapshotsRun: walk.keptSnapshotsRun,
		eligibleSnapshots: sum((g) => g.eligibleRows),
		eligibleSnapshotBytes: sum((g) => g.eligibleBytes),
		totalSnapshots: sum((g) => g.totalRows),
		totalSnapshotBytes: sum((g) => g.totalBytes),
		hourlyKeepRows: sum((g) => g.eligibleHourBuckets),
		hourlyKeepBytes,
		groups,
		perAccount: [...walk.perAccount.entries()].map(([billingAccountId, v]) => ({
			billingAccountId,
			eligibleSnapshots: v.eligibleRows,
			eligibleBytes: v.eligibleBytes,
		})),
	};
}
