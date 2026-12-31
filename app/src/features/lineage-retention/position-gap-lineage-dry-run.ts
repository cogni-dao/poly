// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/lineage-retention/position-gap-lineage-dry-run`
 * Purpose: The production `dry_run` of the lineage retention job as a resumable walk, so the
 *   numbers a human approves are complete and exact (bug.5103). One 60-second pass could not
 *   cover a 166 GB table, and its byte figure was a biased 100-row sample.
 * Scope: Pure orchestration over a small store interface; no SQL here (the retention module
 *   owns it). Does not delete, schedule or log.
 * Invariants:
 *   - WINDOWED: every statement covers about `rows` aged rows, so none scans the backlog.
 *   - NO_STATEMENT_PAST_DEADLINE: `shouldStop` is checked before every statement, including
 *     between a window's boundary query and its count. A window cut there changes no position,
 *     total or completion, so the next tick redoes it from the same `after` (task.1791071055).
 *   - HALVE_AND_RETRY: a window that fails (statement timeout) halves its size and retries;
 *     after three failures in a row its unit stops for this tick and counts as failed. The
 *     next tick retries it from its position, and the walk is `complete` only when no unit
 *     failed and every unit finished.
 *   - FROZEN_CUTOFF: the walk reads the age cutoff once at its start, so every window of one
 *     walk compares the same age, whatever the window size or tick.
 *   - WHOLE_HOURS: snapshot windows end on a clock-hour edge, so distinct hour buckets add
 *     exactly across windows and any window size gives the same sample.
 *   - RESUMABLE: position and totals live in the `DryRunWalk` object, which the job keeps
 *     across 5-minute ticks. A finished `dry_run` walk is reused for an hour, then restarts; the
 *     delete-mode window check restarts at most once every 24 hours (the retention module).
 *   - OVER_7D: each snapshot window also counts eligible, non-sample rows older than 7 days at
 *     the walk's start; the summary sums them as `eligibleOver7d` (task.1791071055).
 *   - EXACT_BYTES: bytes are the sum of stored `pg_column_size` over the rows counted.
 * Side-effects: store reads only.
 * Links: bug.5103, task.1791071028, task.1791071055, https://poly.cognidao.org/knowledge/poly-storage-retention
 * @internal
 */

export const DRY_RUN_WINDOW_ROWS = 1_000;
export const DRY_RUN_MIN_WINDOW_ROWS = 100;
export const DRY_RUN_UNIT_FAILURES = 3;
/** Two window failures in a row end the tick: the database is struggling. */
export const DRY_RUN_TICK_FAILURES = 2;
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
	/** Replay-sample rows: the oldest eligible row of each clock hour, under 90 days old. */
	sampleRows: number;
	/** Exact stored bytes of those sample rows. */
	sampleBytes: number;
}

export interface DryRunSnapshots {
	groups: DryRunGroup[];
	/** Aged snapshots kept because a fill references them. */
	keptFill: number;
	/** Aged snapshots kept because a non-skipped decision references them. */
	keptDecision: number;
	/** Aged snapshots kept because a kept run references them. */
	keptRun: number;
	/** Eligible, non-sample snapshots older than 7 days at the walk's start (task.1791071055). */
	eligibleOver7d: number;
}

/** What the walk needs from the retention store. Window edges are timestamptz text. */
export interface DryRunStore {
	/** The 48-hour age cutoff as timestamptz text; a walk reads it once at its start. */
	walkCutoff(): Promise<string>;
	runWindowBoundary(
		target: RunTarget,
		after: string,
		rows: number,
		cutoffAt: string,
	): Promise<string | null>;
	dryRunRuns(
		target: RunTarget,
		after: string,
		upTo: string,
		cutoffAt: string,
	): Promise<DryRunRuns>;
	snapshotWindowBoundary(
		billingAccountId: string,
		after: string,
		rows: number,
		cutoffAt: string,
	): Promise<string | null>;
	dryRunSnapshots(
		billingAccountId: string,
		after: string,
		upTo: string,
		cutoffAt: string,
	): Promise<DryRunSnapshots>;
}

interface UnitState {
	after: string;
	rows: number;
	/** Consecutive window failures; three stop the unit for this tick. */
	failures: number;
	/** Every window of the unit is counted. */
	done: boolean;
	/** The unit stopped this tick after repeated failures; the next tick retries it. */
	failed: boolean;
}

export type WalkUnit =
	| ({ kind: "runs"; target: RunTarget } & UnitState)
	| ({ kind: "snapshots"; billingAccountId: string } & UnitState);

export interface DryRunWalk {
	/** Null until the walk starts; discovery fills it. */
	units: WalkUnit[] | null;
	/** The age cutoff frozen at the walk's start. */
	cutoff: string | null;
	startedAtMs: number | null;
	completedAtMs: number | null;
	failedCode: string | null;
	windows: number;
	/** The last tick finished no window, so the next tick takes the short deadline. */
	stalled: boolean;
	eligibleRuns: number;
	keptRunsStatus: number;
	keptRunsReferenced: number;
	keptRunsNewest: number;
	keptSnapshotsFill: number;
	keptSnapshotsDecision: number;
	keptSnapshotsRun: number;
	eligibleOver7d: number;
	groups: Map<string, DryRunGroup>;
	perAccount: Map<string, { eligibleRows: number; eligibleBytes: number }>;
}

export function newDryRunWalk(): DryRunWalk {
	return {
		units: null,
		cutoff: null,
		startedAtMs: null,
		completedAtMs: null,
		failedCode: null,
		windows: 0,
		stalled: false,
		eligibleRuns: 0,
		keptRunsStatus: 0,
		keptRunsReferenced: 0,
		keptRunsNewest: 0,
		keptSnapshotsFill: 0,
		keptSnapshotsDecision: 0,
		keptSnapshotsRun: 0,
		eligibleOver7d: 0,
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
	cutoff: string,
	windowRows: number = DRY_RUN_WINDOW_ROWS,
): void {
	walk.startedAtMs = nowMs;
	walk.cutoff = cutoff;
	walk.units = [
		...targets.map(
			(target): WalkUnit => ({
				kind: "runs",
				target,
				after: WALK_BEGINNING,
				rows: windowRows,
				failures: 0,
				done: false,
				failed: false,
			}),
		),
		...accounts.map(
			(billingAccountId): WalkUnit => ({
				kind: "snapshots",
				billingAccountId,
				after: WALK_BEGINNING,
				rows: windowRows,
				failures: 0,
				done: false,
				failed: false,
			}),
		),
	];
}

export function isWalkDone(walk: DryRunWalk): boolean {
	return walk.units !== null && walk.units.every((u) => u.done);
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
			have.sampleRows += g.sampleRows;
			have.sampleBytes += g.sampleBytes;
		} else {
			walk.groups.set(key, { ...g });
		}
		acct.eligibleRows += g.eligibleRows;
		acct.eligibleBytes += g.eligibleBytes;
	}
	walk.perAccount.set(account, acct);
}

export interface AdvanceDryRunWalkOptions {
	/** Maximum number of windows to complete during this call (unlimited when omitted). */
	maxWindows?: number;
	/** Delay inserted between consecutive DB statements during this call (default 0). */
	interStatementPauseMs?: number;
	/** Injectable timer seam for tests. */
	sleep?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

/**
 * Take windows until every unit is done or `shouldStop` says the tick is out of time; it is
 * checked before every statement, so no statement starts past the deadline. A
 * failed window halves and retries; a unit that fails three times in a row stops for this
 * tick, and the next tick retries it from its position.
 */
export async function advanceDryRunWalk(
	store: DryRunStore,
	walk: DryRunWalk,
	shouldStop: () => boolean,
	options?: AdvanceDryRunWalkOptions,
): Promise<void> {
	if (walk.units === null || walk.cutoff === null) return;
	const cutoffAt = walk.cutoff;
	const maxWindows = options?.maxWindows;
	const pauseMs = options?.interStatementPauseMs ?? 0;
	const sleep = options?.sleep ?? defaultSleep;
	// A new tick retries every unit that failed in the last one.
	for (const u of walk.units) u.failed = false;
	walk.failedCode = null;
	let failuresInRow = 0;
	let windowsThisCall = 0;
	let ranStatement = false;
	const pauseBeforeStatement = async (): Promise<boolean> => {
		if (ranStatement && pauseMs > 0) {
			await sleep(pauseMs);
			if (shouldStop()) return false;
		}
		ranStatement = true;
		return true;
	};
	for (;;) {
		if (shouldStop()) return;
		if (maxWindows !== undefined && windowsThisCall >= maxWindows) return;
		const unit = walk.units.find((u) => !u.done && !u.failed);
		if (!unit) return;
		try {
			if (unit.kind === "runs") {
				if (!(await pauseBeforeStatement())) return;
				const boundary = await store.runWindowBoundary(
					unit.target,
					unit.after,
					unit.rows,
					cutoffAt,
				);
				// The boundary query may have crossed the deadline: never start the count after it.
				if (shouldStop()) return;
				if (!(await pauseBeforeStatement())) return;
				const w = await store.dryRunRuns(
					unit.target,
					unit.after,
					boundary ?? WALK_END,
					cutoffAt,
				);
				walk.eligibleRuns += w.eligible;
				walk.keptRunsStatus += w.keptStatus;
				walk.keptRunsReferenced += w.keptReferenced;
				walk.keptRunsNewest += w.keptNewest;
				walk.windows += 1;
				windowsThisCall += 1;
				failuresInRow = 0;
				unit.failures = 0;
				if (boundary === null) unit.done = true;
				else unit.after = boundary;
			} else {
				if (!(await pauseBeforeStatement())) return;
				const boundary = await store.snapshotWindowBoundary(
					unit.billingAccountId,
					unit.after,
					unit.rows,
					cutoffAt,
				);
				if (shouldStop()) return;
				if (!(await pauseBeforeStatement())) return;
				const w = await store.dryRunSnapshots(
					unit.billingAccountId,
					unit.after,
					boundary ?? WALK_END,
					cutoffAt,
				);
				addGroups(walk, unit.billingAccountId, w.groups);
				walk.keptSnapshotsFill += w.keptFill;
				walk.keptSnapshotsDecision += w.keptDecision;
				walk.keptSnapshotsRun += w.keptRun;
				walk.eligibleOver7d += w.eligibleOver7d;
				walk.windows += 1;
				windowsThisCall += 1;
				failuresInRow = 0;
				unit.failures = 0;
				if (boundary === null) unit.done = true;
				else unit.after = boundary;
			}
		} catch (err: unknown) {
			failuresInRow += 1;
			unit.failures += 1;
			unit.rows = Math.max(DRY_RUN_MIN_WINDOW_ROWS, Math.floor(unit.rows / 2));
			if (unit.failures >= DRY_RUN_UNIT_FAILURES) {
				// At the floor a whole clock hour is still too big for one statement.
				const atFloor = unit.rows <= DRY_RUN_MIN_WINDOW_ROWS;
				unit.failed = true;
				unit.failures = 0;
				walk.failedCode ??= atFloor
					? `window_at_floor:${errorCode(err)}`
					: errorCode(err);
			}
			// Two timeouts in a row mean the database is struggling: end the tick, retry next tick.
			if (failuresInRow >= DRY_RUN_TICK_FAILURES) return;
		}
	}
}

export interface DryRunSummary {
	/** True only when every unit finished; a failed unit keeps the walk incomplete. */
	complete: boolean;
	unitsDone: number;
	unitsTotal: number;
	windows: number;
	/** Units that failed this tick and retry on the next. */
	failedUnits: number;
	failedCode: string | null;
	/** The age cutoff frozen at the walk's start. */
	cutoff: string | null;
	eligibleRuns: number;
	keptRunsStatus: number;
	keptRunsReferenced: number;
	keptRunsNewest: number;
	keptSnapshotsFill: number;
	keptSnapshotsDecision: number;
	keptSnapshotsRun: number;
	/**
	 * Eligible, non-sample snapshots older than 7 days at the walk's start: the retention
	 * backlog behind its window. Final only when `complete`.
	 */
	eligibleOver7d: number;
	/** Rows delete frees: eligible rows minus the replay-sample rows. */
	eligibleSnapshots: number;
	/** Bytes delete frees: eligible bytes minus the replay-sample bytes. */
	eligibleSnapshotBytes: number;
	eligibleSnapshotsBeforeSample: number;
	eligibleSnapshotBytesBeforeSample: number;
	totalSnapshots: number;
	totalSnapshotBytes: number;
	/**
	 * Replay-sample rows and their exact bytes: the oldest eligible row of each (algorithm,
	 * contract version, UTC clock hour) younger than 90 days. The per-target key arrives with
	 * the decisions index.
	 */
	sampleRows: number;
	sampleBytes: number;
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
	const sampleBytes = sum((g) => g.sampleBytes);
	return {
		complete: isWalkDone(walk),
		unitsDone: walk.units?.filter((u) => u.done).length ?? 0,
		unitsTotal: walk.units?.length ?? 0,
		windows: walk.windows,
		failedUnits: walk.units?.filter((u) => u.failed).length ?? 0,
		failedCode: walk.failedCode,
		cutoff: walk.cutoff,
		eligibleRuns: walk.eligibleRuns,
		keptRunsStatus: walk.keptRunsStatus,
		keptRunsReferenced: walk.keptRunsReferenced,
		keptRunsNewest: walk.keptRunsNewest,
		keptSnapshotsFill: walk.keptSnapshotsFill,
		keptSnapshotsDecision: walk.keptSnapshotsDecision,
		keptSnapshotsRun: walk.keptSnapshotsRun,
		eligibleOver7d: walk.eligibleOver7d,
		eligibleSnapshots: sum((g) => g.eligibleRows) - sum((g) => g.sampleRows),
		eligibleSnapshotBytes: sum((g) => g.eligibleBytes) - sampleBytes,
		eligibleSnapshotsBeforeSample: sum((g) => g.eligibleRows),
		eligibleSnapshotBytesBeforeSample: sum((g) => g.eligibleBytes),
		totalSnapshots: sum((g) => g.totalRows),
		totalSnapshotBytes: sum((g) => g.totalBytes),
		sampleRows: sum((g) => g.sampleRows),
		sampleBytes,
		groups,
		perAccount: [...walk.perAccount.entries()].map(([billingAccountId, v]) => ({
			billingAccountId,
			eligibleSnapshots: v.eligibleRows,
			eligibleBytes: v.eligibleBytes,
		})),
	};
}
