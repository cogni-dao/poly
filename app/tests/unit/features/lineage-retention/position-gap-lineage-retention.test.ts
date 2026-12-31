// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/copy-trade/position-gap-lineage-retention`
 * Purpose: Prove the orchestration of the Position-gap lineage retention service and its job
 *   against a fake store: mode by environment, index gate, round-robin batches, per-tick caps,
 *   deadline, failure containment, dry-run accounting, events, and timer lifecycle.
 * Scope: No real Postgres (the component test owns the SQL semantics). Fake timers.
 * Invariants:
 *   - MODE_IS_CODE: candidate-a, preview and production delete; unknown environments dry-run.
 *   - BYTES_FIRST: a delete tick runs snapshot hour batches before run-target discovery and the
 *     null-snapshot run pass, and the hour phase stops at 75% of the deadline.
 *   - INDEXES_OR_NO_PROBE: a missing index logs `poly.db_retention.skipped` and touches nothing.
 *   - RUNS_WITH_THEIR_SNAPSHOTS: the hour batch deletes a snapshot's runs with it; null-snapshot runs go last.
 *   - TICK_CAPS: a tick deletes at most 2,000 runs and 200 snapshots; a statement at most 500/50.
 *   - DEADLINE_STOPS_TICK: a tick past its deadline stops and reports `hit_deadline`.
 *   - UNIT_FAILURE_IS_CONTAINED: a failed target does not stop other targets; 23503 is a skip.
 *   - DRY_RUN_DELETES_NOTHING: dry_run never calls a prune method and logs the numbers.
 *   - STORED_HOUR_CURSOR: the hour cursor survives a simulated restart through the store, the
 *     daily reset follows the stored reset time, and a failed read never rewinds it (bug.5125).
 *   - WINDOW_CHECK_IS_A_WALK: a delete tick deletes first, then advances the window-check walk;
 *     only a complete walk sets `poly_db_retention_eligible_over_7d` and
 *     `poly_db_retention_walk_completed_seconds` (task.1791071055, the five proof cases).
 * Side-effects: none
 * Links: src/features/copy-trade/position-gap-lineage-retention.ts,
 *   src/bootstrap/jobs/position-gap-lineage-retention.job.ts, task.1791071028, bug.5125
 * @public
 */

import type { Database } from "@cogni/db-client";
import type { LoggerPort } from "@cogni/poly-market-provider";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	LINEAGE_RETENTION_FIRST_RUN_DELAY_MS,
	LINEAGE_RETENTION_INDEX_CACHE_TTL_MS,
	LINEAGE_RETENTION_POLL_MS,
	publishRetentionWindowCheck,
	startPositionGapLineageRetentionJob,
} from "@/bootstrap/jobs/position-gap-lineage-retention.job";
import {
	createLineageRetentionStore,
	DRY_RUN_REFRESH_MS,
	DRY_RUN_STALLED_TICK_DEADLINE_MS,
	DRY_RUN_TICK_DEADLINE_MS,
	DRY_RUN_WINDOW_ROWS,
	type DryRunRuns,
	type DryRunSnapshots,
	dryRunRunsStatement,
	dryRunSnapshotsStatement,
	HOUR_RUNS_LIMIT,
	LINEAGE_RETENTION_HOURS,
	type LineageRetentionStore,
	newDryRunWalk,
	newSampleCursors,
	pruneRunsStatement,
	pruneUnreferencedPositionGapLineage,
	REQUIRED_RETENTION_INDEXES,
	RETENTION_JOB_INTER_STATEMENT_PAUSE_MS,
	RETENTION_STATEMENT_TIMEOUT_MS,
	RETENTION_TICK_DEADLINE_MS,
	RUN_BATCH_LIMIT,
	RUNS_PER_TICK,
	retentionErrorCode,
	retentionModeFor,
	runPositionGapLineageRetentionTick,
	SAMPLE_CURSOR_RESET_MS,
	type SampleHourStep,
	SNAPSHOT_BATCH_LIMIT,
	SNAPSHOTS_PER_TICK,
	type StoredSampleCursor,
	sampleHourEdgesStatement,
	sampleHourPlanStatement,
	sampleHourRunsStatement,
	sampleHourSnapshotsStatement,
	upsertSampleCursorsStatement,
	WINDOW_WALK_BUDGET_MS,
	WINDOW_WALK_MAX_WINDOWS_PER_TICK,
	WINDOW_WALK_REFRESH_MS,
} from "@/features/lineage-retention";
import { EVENT_NAMES } from "@/shared/observability/events";
import {
	polyDbRetentionEligibleOver7d,
	polyDbRetentionWalkCompletedSeconds,
} from "@/shared/observability/server/metrics";

const dialect = new PgDialect();
const render = (statement: Parameters<PgDialect["sqlToQuery"]>[0]) => {
	const query = dialect.sqlToQuery(statement);
	return { ...query, sql: query.sql.replace(/\s+/g, " ").trim() };
};

const noYield = async () => undefined;
const T1 = { billingAccountId: "acct-a", targetId: "t1" };
const T2 = { billingAccountId: "acct-a", targetId: "t2" };

interface FakeStoreOptions {
	missing?: string[];
	targets?: Array<{ billingAccountId: string; targetId: string }>;
	accounts?: string[];
	/** Rows each target/account still has to delete. */
	runBacklog?: Record<string, number | Error>;
	snapshotBacklog?: Record<string, number | Error>;
	dryRuns?: DryRunRuns;
	dryRunSnapshots?: DryRunSnapshots;
	/** Window edges by `after`: the boundary the store returns (absent = last window). */
	runWindows?: Record<string, string>;
	snapshotWindows?: Record<string, string>;
	/** Eligible rows over 7 days each account's snapshot window reports, or the error it throws. Read live. */
	over7d?: Record<string, number | Error>;
	/** Rows of `poly_retention_hour_cursors`; the store keeps them across simulated restarts. */
	stored?: Map<string, StoredSampleCursor>;
}

function fakeStore(options: FakeStoreOptions = {}) {
	const calls: string[] = [];
	const afters: string[] = [];
	const stored = options.stored ?? new Map<string, StoredSampleCursor>();
	const loads = { count: 0 };
	const runBacklog = { ...(options.runBacklog ?? {}) };
	const snapshotBacklog = { ...(options.snapshotBacklog ?? {}) };
	const take = (
		backlog: Record<string, number | Error>,
		key: string,
		limit: number,
	): number => {
		const have = backlog[key] ?? 0;
		if (have instanceof Error) throw have;
		const n = Math.min(have, limit);
		backlog[key] = have - n;
		return n;
	};
	const store: LineageRetentionStore = {
		async missingIndexes() {
			calls.push("missingIndexes");
			return options.missing ?? [];
		},
		async snapshotAccounts() {
			calls.push("snapshotAccounts");
			return options.accounts ?? ["acct-a"];
		},
		async runTargets() {
			calls.push("runTargets");
			return options.targets ?? [T1];
		},
		async pruneRuns(target, limit) {
			calls.push(`pruneRuns:${target.targetId}:${limit}`);
			return take(runBacklog, target.targetId, limit);
		},
		async loadSampleCursors() {
			loads.count += 1;
			return [...stored.values()].map((c) => ({ ...c }));
		},
		async sampleHourEdges(entries) {
			calls.push(`sampleHourEdges:${entries.length}`);
			const edges = new Map<string, string | null>();
			for (const entry of entries) {
				const have = snapshotBacklog[entry.billingAccountId] ?? 0;
				const empty = !(have instanceof Error) && have === 0;
				edges.set(entry.billingAccountId, empty ? null : `hour-${entry.after}`);
			}
			return edges;
		},
		async upsertSampleCursors(entries) {
			calls.push(`upsertSampleCursors:${entries.length}`);
			for (const entry of entries) {
				stored.set(entry.billingAccountId, {
					billingAccountId: entry.billingAccountId,
					hourCursor: entry.hourCursor ?? "-infinity",
					resetAtMs: Date.parse(entry.resetAt),
				});
			}
		},
		async pruneSampleHour(account, after, limit, skipHour = false, resetAt) {
			calls.push(
				`pruneSampleHour:${account}:${limit}${skipHour ? ":skip" : ""}`,
			);
			afters.push(after);
			// Like the real store: the cursor commits with the batch, and a failed batch stores nothing.
			const persist = (step: SampleHourStep): SampleHourStep => {
				if (resetAt !== undefined) {
					stored.set(account, {
						billingAccountId: account,
						hourCursor: step.nextAfter,
						resetAtMs: Date.parse(resetAt),
					});
				}
				return step;
			};
			if (skipHour) {
				return persist({
					hourStart: `hour-${after}`,
					snapshots: 0,
					snapshotBytes: 0,
					runs: 0,
					samples: 0,
					done: true,
					nextAfter: `skipped-${calls.length}`,
				});
			}
			const rows = take(snapshotBacklog, account, limit);
			const empty = rows === 0;
			return persist({
				hourStart: empty ? null : `hour-${after}`,
				snapshots: rows,
				snapshotBytes: rows * 1_000_000,
				runs: 0,
				samples: 0,
				done: rows < limit,
				nextAfter: empty ? after : `after-${calls.length}`,
			});
		},
		async walkCutoff() {
			calls.push("walkCutoff");
			return "2026-12-06 00:00:00+00";
		},
		async runWindowBoundary(_target, after) {
			calls.push(`runWindowBoundary:${after}`);
			return options.runWindows?.[after] ?? null;
		},
		async dryRunRuns(_target, after, upTo) {
			calls.push(`dryRunRuns:${after}:${upTo}`);
			return (
				options.dryRuns ?? {
					eligible: 0,
					keptStatus: 0,
					keptReferenced: 0,
					keptNewest: 0,
				}
			);
		},
		async snapshotWindowBoundary(_account, after) {
			calls.push(`snapshotWindowBoundary:${after}`);
			return options.snapshotWindows?.[after] ?? null;
		},
		async dryRunSnapshots(account, after, upTo) {
			calls.push(`dryRunSnapshots:${after}:${upTo}`);
			const over = options.over7d?.[account] ?? 0;
			if (over instanceof Error) throw over;
			const base = options.dryRunSnapshots ?? {
				groups: [],
				keptFill: 0,
				keptDecision: 0,
				keptRun: 0,
				eligibleOver7d: 0,
			};
			return options.over7d ? { ...base, eligibleOver7d: over } : base;
		},
		async maxWalSize() {
			calls.push("maxWalSize");
			return "1GB";
		},
		async currentDatabase() {
			calls.push("currentDatabase");
			return "poly";
		},
	};
	return { store, calls, afters, stored, loads };
}

function fakeLogger() {
	const records: Array<{
		level: "info" | "warn";
		obj: Record<string, unknown>;
	}> = [];
	const logger: LoggerPort = {
		debug: () => undefined,
		error: () => undefined,
		info: (obj) => records.push({ level: "info", obj }),
		warn: (obj) => records.push({ level: "warn", obj }),
		child: () => logger,
	};
	return { logger, records };
}

describe("retention mode", () => {
	it("deletes on candidate-a, preview and production; anything else dry-runs", () => {
		expect(retentionModeFor("candidate-a")).toBe("delete");
		expect(retentionModeFor("preview")).toBe("delete");
		expect(retentionModeFor("production")).toBe("delete");
		expect(retentionModeFor("local")).toBe("dry_run");
		expect(retentionModeFor(undefined)).toBe("dry_run");
	});

	it("pins the design constants", () => {
		expect(LINEAGE_RETENTION_HOURS).toBe(48);
		expect(RUNS_PER_TICK).toBe(2_000);
		expect(SNAPSHOTS_PER_TICK).toBe(200);
		expect(RUN_BATCH_LIMIT).toBe(500);
		expect(SNAPSHOT_BATCH_LIMIT).toBe(50);
		expect(RETENTION_STATEMENT_TIMEOUT_MS).toBe(5_000);
		expect(RETENTION_TICK_DEADLINE_MS).toBe(20_000);
		expect(DRY_RUN_TICK_DEADLINE_MS).toBe(150_000);
		expect(DRY_RUN_STALLED_TICK_DEADLINE_MS).toBe(30_000);
		expect(DRY_RUN_WINDOW_ROWS).toBe(1_000);
		expect(LINEAGE_RETENTION_POLL_MS).toBe(5 * 60 * 1000);
	});
});

describe("retention statements", () => {
	it("runs: one (account, target), re-checks every probe in the outer DELETE, never touches running/failed/halted", () => {
		const { sql: text, params } = render(pruneRunsStatement("acct", "tgt", 7));
		expect(params).toContain("acct");
		expect(params).toContain("tgt");
		expect(params).toContain(7);
		expect(params.filter((p) => p === LINEAGE_RETENTION_HOURS)).toHaveLength(2);
		expect(text).toContain("DELETE FROM poly_position_gap_runs d");
		expect(text).toContain("status IN ('completed', 'skipped')");
		expect(text).toContain("poly_position_gap_actions a WHERE a.run_id =");
		expect(text).toContain(
			"poly_position_gap_cohorts c WHERE c.created_run_id =",
		);
		expect(text).toContain("newer.started_at > ");
		// Candidate scan and the outer re-check both carry the predicate.
		expect(text.split("poly_position_gap_actions a").length - 1).toBe(2);
	});

	it("hour batch: ranks one UTC hour by algorithm and target, resolves the key before deleting, never deletes a pinned snapshot", () => {
		const plan = render(
			sampleHourPlanStatement("acct", "2026-12-06 10:00:00+00", 9),
		);
		expect(plan.params).toContain("acct");
		expect(plan.params).toContain(9);
		// Key: lowest decision target, else lowest run target, else none; ranked per algorithm.
		expect(plan.sql).toContain("FROM poly_copy_trade_decisions dc");
		expect(plan.sql).toContain("ORDER BY dc.target_id LIMIT 1");
		expect(plan.sql).toContain("FROM poly_position_gap_runs k");
		expect(plan.sql).toContain(
			"PARTITION BY algorithm_id, target_key ORDER BY created_at, id",
		);
		expect(plan.sql).toContain("interval '1 hour'");
		// Pins: a fill, a placed/error decision, or a run something else keeps.
		expect(plan.sql).toContain("FROM poly_copy_trade_fills f");
		expect(plan.sql).toContain("dc.outcome <> 'skipped'");
		expect(plan.sql).toContain("AND NOT (");
		// Samples stay; deletable rows come oldest first and are limited.
		expect(plan.sql).toContain("'sample' AS kind");
		expect(plan.sql).toContain("'delete' AS kind");
		expect(plan.sql).toContain("ORDER BY created_at, id LIMIT");
	});

	it("hour batch runs and snapshots are deleted by id, each re-checked in its statement", () => {
		const runs = render(sampleHourRunsStatement("acct", ["a"], ["b"], ["c"]));
		expect(runs.params).toContain(HOUR_RUNS_LIMIT);
		expect(runs.sql).toContain("DELETE FROM poly_position_gap_runs d");
		expect(runs.sql).toContain("status IN ('completed', 'skipped')");
		// A sample snapshot keeps only its oldest run.
		expect(runs.sql).toContain("(o.started_at, o.id) < (r.started_at, r.id)");
		const snaps = render(sampleHourSnapshotsStatement("acct", ["a", "b"]));
		expect(snaps.sql).toContain("DELETE FROM poly_algorithm_input_snapshots d");
		for (const table of [
			"poly_position_gap_runs k",
			"poly_copy_trade_fills f",
			"poly_copy_trade_decisions dc",
		])
			expect(snaps.sql).toContain(`FROM ${table}`);
	});

	it("the null-snapshot run pass touches only runs with no snapshot", () => {
		const { sql: text } = render(pruneRunsStatement("acct", "tgt", 7));
		expect(text).toContain("input_snapshot_id IS NULL");
	});

	it("dry run reuses the same predicates and sums exact stored bytes by algorithm", () => {
		const runs = render(dryRunRunsStatement("acct", "tgt")).sql;
		expect(runs).toContain("poly_position_gap_actions a WHERE a.run_id =");
		expect(runs).toContain("newer.started_at > ");
		expect(runs).toContain("kept_status");
		const snaps = render(dryRunSnapshotsStatement("acct")).sql;
		expect(snaps).toContain("poly_copy_trade_fills f");
		expect(snaps).toContain("dc.outcome <> 'skipped'");
		expect(snaps).toContain("kept_fill");
		expect(REQUIRED_RETENTION_INDEXES).toHaveLength(5);
	});
});

describe("sample hour cursors", () => {
	it("keeps each account's cursor across ticks and resets it once a day", async () => {
		const { store, afters } = fakeStore({
			accounts: ["acct-a"],
			targets: [],
			snapshotBacklog: { "acct-a": 600 },
		});
		let clock = 0;
		const cursors = newSampleCursors();
		const tick = () =>
			pruneUnreferencedPositionGapLineage({
				store,
				mode: "delete",
				sampleCursors: cursors,
				now: () => clock,
				yieldToEventLoop: noYield,
			});
		await tick();
		// Within one tick the cursor moves forward after each hour batch.
		expect(afters[0]).toBe("-infinity");
		expect(afters.slice(1).every((a) => a !== "-infinity")).toBe(true);
		const next = cursors.positions.get("acct-a");
		expect(next).toBeDefined();
		afters.length = 0;
		clock += 5 * 60_000;
		await tick();
		expect(afters[0]).toBe(next);
		afters.length = 0;
		clock += SAMPLE_CURSOR_RESET_MS;
		await tick();
		expect(afters[0]).toBe("-infinity");
	});

	it("resumes from the stored cursor after a restart and reads the store once (bug.5125)", async () => {
		const { store, afters, stored, loads } = fakeStore({
			accounts: ["acct-a"],
			targets: [],
			snapshotBacklog: { "acct-a": 200 },
		});
		const clock = 1_000_000;
		const tick = (cursors: ReturnType<typeof newSampleCursors>) =>
			pruneUnreferencedPositionGapLineage({
				store,
				mode: "delete",
				sampleCursors: cursors,
				snapshotsPerTick: 60,
				now: () => clock,
				yieldToEventLoop: noYield,
			});
		const before = newSampleCursors();
		await tick(before);
		await tick(before);
		expect(loads.count).toBe(1);
		const walked = before.positions.get("acct-a");
		expect(walked).toMatch(/^after-/);
		// Every hour batch stored its cursor and the reset time.
		expect(stored.get("acct-a")).toEqual({
			billingAccountId: "acct-a",
			hourCursor: walked,
			resetAtMs: clock,
		});
		// A deploy: a fresh process starts with empty cursors over the same table.
		afters.length = 0;
		const after = newSampleCursors();
		const first = await tick(after);
		expect(loads.count).toBe(2);
		expect(afters[0]).toBe(walked);
		expect(first.snapshotsDeleted).toBeGreaterThan(0);
		expect(after.resetAtMs.get("acct-a")).toBe(clock);
	});

	it("resets a restored cursor once a day, measured from its stored reset time", async () => {
		const day = SAMPLE_CURSOR_RESET_MS;
		const stored = new Map<string, StoredSampleCursor>([
			[
				"acct-a",
				{ billingAccountId: "acct-a", hourCursor: "hour-7", resetAtMs: 0 },
			],
		]);
		const { store, afters } = fakeStore({
			accounts: ["acct-a"],
			targets: [],
			snapshotBacklog: { "acct-a": 10 },
			stored,
		});
		const tickAt = (clock: number) =>
			pruneUnreferencedPositionGapLineage({
				store,
				mode: "delete",
				sampleCursors: newSampleCursors(),
				now: () => clock,
				yieldToEventLoop: noYield,
			});
		// A restart just under a day after the stored reset resumes the stored hour.
		await tickAt(day - 1);
		expect(afters[0]).toBe("hour-7");
		expect(stored.get("acct-a")?.resetAtMs).toBe(0);
		// A restart a day after the stored reset starts again at the oldest hour.
		stored.set("acct-a", {
			billingAccountId: "acct-a",
			hourCursor: "hour-7",
			resetAtMs: 0,
		});
		const restarted = fakeStore({
			accounts: ["acct-a"],
			targets: [],
			snapshotBacklog: { "acct-a": 10 },
			stored,
		});
		await pruneUnreferencedPositionGapLineage({
			store: restarted.store,
			mode: "delete",
			sampleCursors: newSampleCursors(),
			now: () => day,
			yieldToEventLoop: noYield,
		});
		expect(restarted.afters[0]).toBe("-infinity");
		// The reset time is stored with the batch, so the next restart counts from it.
		expect(stored.get("acct-a")?.resetAtMs).toBe(day);
	});

	it("skips the hour batches, without rewinding the stored cursor, when the read fails", async () => {
		const { store, calls, stored } = fakeStore({
			accounts: ["acct-a"],
			targets: [],
			snapshotBacklog: { "acct-a": 10 },
			stored: new Map([
				[
					"acct-a",
					{ billingAccountId: "acct-a", hourCursor: "hour-7", resetAtMs: 0 },
				],
			]),
		});
		store.loadSampleCursors = async () => {
			throw Object.assign(new Error("canceling statement"), { code: "57014" });
		};
		const cursors = newSampleCursors();
		const result = await pruneUnreferencedPositionGapLineage({
			store,
			mode: "delete",
			sampleCursors: cursors,
			now: () => 1_000,
			yieldToEventLoop: noYield,
		});
		expect(result.failures).toBe(1);
		expect(result.failedCode).toBe("57014");
		expect(cursors.loaded).toBe(false);
		expect(calls.some((c) => c.startsWith("pruneSampleHour"))).toBe(false);
		expect(stored.get("acct-a")?.hourCursor).toBe("hour-7");
	});
});

describe("failing hours", () => {
	it("skips an hour that failed three ticks in a row so it cannot starve the account", async () => {
		const boom = Object.assign(new Error("canceling statement"), {
			code: "57014",
		});
		const { store, calls } = fakeStore({
			accounts: ["acct-a"],
			targets: [],
			snapshotBacklog: { "acct-a": boom },
		});
		const cursors = newSampleCursors();
		const tick = () =>
			pruneUnreferencedPositionGapLineage({
				store,
				mode: "delete",
				sampleCursors: cursors,
				now: () => 0,
				yieldToEventLoop: noYield,
			});
		for (let i = 0; i < 3; i += 1) {
			const r = await tick();
			expect(r.failures).toBe(1);
		}
		expect(calls.filter((c) => c.endsWith(":skip"))).toHaveLength(0);
		const fourth = await tick();
		// The fourth tick only moves the cursor past the hour.
		expect(calls.filter((c) => c.endsWith(":skip"))).toHaveLength(1);
		expect(fourth.sampleHoursSkipped).toBe(1);
		// The next hour starts with a clean count and fails once in the same tick.
		expect(cursors.failures.get("acct-a")).toBe(1);
		expect(cursors.positions.get("acct-a")).toMatch(/^skipped-/);
	});
});

describe("store statement timeout", () => {
	it("opens every statement with SET LOCAL statement_timeout = 5000 in its own transaction", async () => {
		const executed: string[] = [];
		let transactions = 0;
		const db = {
			transaction: async (
				cb: (tx: {
					execute: (s: unknown) => Promise<unknown>;
				}) => Promise<unknown>,
			) => {
				transactions += 1;
				return cb({
					execute: async (statement: unknown) => {
						executed.push(
							render(statement as Parameters<typeof render>[0]).sql,
						);
						return [];
					},
				});
			},
		} as unknown as Database;
		const store = createLineageRetentionStore(db);
		await store.pruneRuns(T1, 10);
		await store.pruneSampleHour("acct-a", "-infinity", 10);
		expect(transactions).toBe(2);
		expect(executed[0]).toBe("SET LOCAL statement_timeout = 5000");
		// One transaction holds the whole hour batch, so it opens with one SET LOCAL.
		expect(executed.filter((e) => e.startsWith("SET LOCAL")).length).toBe(2);
		expect(
			executed.some((e) => e.includes("poly_retention_hour_cursors")),
		).toBe(false);
		// With a reset time the cursor upsert runs inside the same hour-batch transaction.
		executed.length = 0;
		await store.pruneSampleHour(
			"acct-a",
			"-infinity",
			10,
			false,
			"2026-12-10T00:00:00.000Z",
		);
		expect(transactions).toBe(3);
		expect(executed[0]).toBe("SET LOCAL statement_timeout = 5000");
		const upsert = executed.find((e) =>
			e.startsWith("INSERT INTO poly_retention_hour_cursors"),
		);
		expect(upsert).toContain("ON CONFLICT (billing_account_id) DO UPDATE");
		expect(upsert).toContain("IS DISTINCT FROM");
	});
});

describe("pruneUnreferencedPositionGapLineage", () => {
	it("skips without probing when a required index is missing", async () => {
		const { store, calls } = fakeStore({
			missing: ["poly_copy_trade_fills_input_snapshot_idx"],
		});
		const result = await pruneUnreferencedPositionGapLineage({
			store,
			mode: "delete",
		});
		expect(result.skippedMissingIndexes).toEqual([
			"poly_copy_trade_fills_input_snapshot_idx",
		]);
		expect(calls).toEqual(["missingIndexes"]);
	});

	it("drains replay-sample hour batches first, then null-snapshot runs, in batches no larger than the statement limits", async () => {
		const { store, calls } = fakeStore({
			runBacklog: { t1: 1_200 },
			snapshotBacklog: { "acct-a": 120 },
		});
		const result = await pruneUnreferencedPositionGapLineage({
			store,
			mode: "delete",
			yieldToEventLoop: noYield,
		});
		expect(result).toMatchObject({
			runsDeleted: 1_200,
			snapshotsDeleted: 120,
			snapshotBytesDeleted: 120_000_000,
			failedCode: null,
			hitDeadline: false,
		});
		const prunes = calls.filter((c) => c.startsWith("prune"));
		expect(prunes).toEqual([
			"pruneSampleHour:acct-a:50",
			"pruneSampleHour:acct-a:50",
			"pruneSampleHour:acct-a:50",
			// The last hour batch ended short, so one more call finds no hour left.
			"pruneSampleHour:acct-a:50",
			"pruneRuns:t1:500",
			"pruneRuns:t1:500",
			"pruneRuns:t1:500",
		]);
		// Accounts first, run targets only after the hour phase.
		expect(calls.indexOf("snapshotAccounts")).toBeLessThan(
			calls.indexOf("pruneSampleHour:acct-a:50"),
		);
		expect(calls.indexOf("runTargets")).toBeGreaterThan(
			calls.lastIndexOf("pruneSampleHour:acct-a:50"),
		);
	});

	it("caps a tick at 2,000 runs and 200 snapshots however large the backlog", async () => {
		const { store } = fakeStore({
			runBacklog: { t1: 50_000 },
			snapshotBacklog: { "acct-a": 50_000 },
		});
		const result = await pruneUnreferencedPositionGapLineage({
			store,
			mode: "delete",
			yieldToEventLoop: noYield,
		});
		expect(result.runsDeleted).toBe(RUNS_PER_TICK);
		expect(result.snapshotsDeleted).toBe(SNAPSHOTS_PER_TICK);
	});

	it("shares the tick budget fairly across targets (round robin)", async () => {
		const { store, calls } = fakeStore({
			targets: [T1, T2],
			runBacklog: { t1: 50_000, t2: 50_000 },
		});
		await pruneUnreferencedPositionGapLineage({
			store,
			mode: "delete",
			yieldToEventLoop: noYield,
		});
		const order = calls
			.filter((c) => c.startsWith("pruneRuns"))
			.map((c) => c.split(":")[1]);
		expect(order).toEqual(["t1", "t2", "t1", "t2"]);
	});

	it("yields to the event loop after every batch that deleted rows", async () => {
		const { store } = fakeStore({
			runBacklog: { t1: 10 },
			snapshotBacklog: { "acct-a": 3 },
		});
		const yieldToEventLoop = vi.fn(noYield);
		await pruneUnreferencedPositionGapLineage({
			store,
			mode: "delete",
			yieldToEventLoop,
		});
		expect(yieldToEventLoop).toHaveBeenCalledTimes(2);
	});

	it("stops at the per-tick deadline and reports it", async () => {
		const { store, calls } = fakeStore({ runBacklog: { t1: 50_000 } });
		let clock = 0;
		const result = await pruneUnreferencedPositionGapLineage({
			store,
			mode: "delete",
			now: () => clock,
			yieldToEventLoop: async () => {
				clock += 8_000;
			},
		});
		// t=0, 8s, 16s batches; t=24s >= 20s deadline.
		expect(result.hitDeadline).toBe(true);
		expect(result.runsDeleted).toBe(1_500);
		// The hour phase probed the account (empty, so pruneSampleHour was skipped); the run pass used the rest of the tick.
		expect(calls.some((c) => c.startsWith("sampleHourEdges"))).toBe(true);
		expect(calls.some((c) => c.startsWith("pruneSampleHour"))).toBe(false);
	});

	it("on a slow database the hour batches still run first and the run pass still gets the tick's last quarter", async () => {
		const { store, calls } = fakeStore({
			runBacklog: { t1: 50_000 },
			snapshotBacklog: { "acct-a": 50_000 },
		});
		let clock = 0;
		const slow =
			<A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
			async (...a: A) => {
				clock += 3_000;
				return fn(...a);
			};
		store.pruneSampleHour = slow(store.pruneSampleHour);
		store.pruneRuns = slow(store.pruneRuns);
		store.runTargets = slow(store.runTargets);
		store.snapshotAccounts = slow(store.snapshotAccounts);
		const result = await pruneUnreferencedPositionGapLineage({
			store,
			mode: "delete",
			now: () => clock,
			yieldToEventLoop: noYield,
		});
		const hour = calls.filter((c) => c.startsWith("pruneSampleHour")).length;
		const runs = calls.filter((c) => c.startsWith("pruneRuns")).length;
		// 3s statements: accounts, hour batches until 75% of 20s = 15s, then targets and one run batch.
		expect(hour).toBeGreaterThanOrEqual(2);
		expect(runs).toBeGreaterThanOrEqual(1);
		expect(calls.indexOf("runTargets")).toBeGreaterThan(
			calls.lastIndexOf("pruneSampleHour:acct-a:50"),
		);
		expect(result.snapshotsDeleted).toBeGreaterThan(0);
	});

	it("drops a failed target but keeps draining the others", async () => {
		const timeout = Object.assign(new Error("canceling statement"), {
			code: "57014",
		});
		const { store } = fakeStore({
			targets: [T1, T2],
			runBacklog: { t1: timeout, t2: 700 },
		});
		const result = await pruneUnreferencedPositionGapLineage({
			store,
			mode: "delete",
			yieldToEventLoop: noYield,
		});
		expect(result).toMatchObject({
			runsDeleted: 700,
			failures: 1,
			failedCode: "57014",
		});
	});

	it("treats a foreign-key violation as a skipped batch, not a failure", async () => {
		const fk = Object.assign(new Error("fk"), { code: "23503" });
		const { store } = fakeStore({ runBacklog: { t1: fk } });
		const result = await pruneUnreferencedPositionGapLineage({
			store,
			mode: "delete",
		});
		expect(result).toMatchObject({ fkSkips: 1, failures: 0, failedCode: null });
	});

	const GROUP: DryRunSnapshots = {
		groups: [
			{
				algorithmId: "poly.copy-mirror.position-gap",
				contractVersion: "v2",
				totalRows: 50,
				totalBytes: 100_000_000,
				eligibleRows: 40,
				eligibleBytes: 80_000_000,
				sampleRows: 4,
				sampleBytes: 8_000_000,
			},
		],
		keptFill: 5,
		keptDecision: 6,
		keptRun: 7,
		eligibleOver7d: 0,
	};

	it("dry run deletes nothing and totals exact rows, bytes, hourly keep and kept reasons", async () => {
		const { store, calls } = fakeStore({
			targets: [T1, T2],
			accounts: ["acct-a", "acct-b"],
			dryRuns: {
				eligible: 100,
				keptStatus: 2,
				keptReferenced: 3,
				keptNewest: 1,
			},
			dryRunSnapshots: GROUP,
		});
		const result = await pruneUnreferencedPositionGapLineage({
			store,
			mode: "dry_run",
		});
		expect(result.dryRun).toMatchObject({
			complete: true,
			eligibleRuns: 200,
			eligibleSnapshots: 72,
			eligibleSnapshotBytes: 144_000_000,
			eligibleSnapshotsBeforeSample: 80,
			eligibleSnapshotBytesBeforeSample: 160_000_000,
			totalSnapshots: 100,
			totalSnapshotBytes: 200_000_000,
			sampleRows: 8,
			sampleBytes: 16_000_000,
			keptRunsStatus: 4,
			keptRunsReferenced: 6,
			keptRunsNewest: 2,
			keptSnapshotsFill: 10,
			keptSnapshotsDecision: 12,
			keptSnapshotsRun: 14,
		});
		expect(result).toMatchObject({
			maxWalSize: "1GB",
			runsDeleted: 0,
			snapshotsDeleted: 0,
		});
		expect(result.dryRun?.perAccount).toEqual([
			{
				billingAccountId: "acct-a",
				eligibleSnapshots: 40,
				eligibleBytes: 80_000_000,
			},
			{
				billingAccountId: "acct-b",
				eligibleSnapshots: 40,
				eligibleBytes: 80_000_000,
			},
		]);
		expect(calls.some((c) => c.startsWith("prune"))).toBe(false);
	});

	it("dry run resumes across ticks: discovery once, windows until the deadline, then complete", async () => {
		const { store, calls } = fakeStore({
			accounts: ["acct-a"],
			targets: [],
			snapshotWindows: { "-infinity": "t1", t1: "t2" },
			dryRunSnapshots: GROUP,
		});
		const walk = newDryRunWalk();
		let clock = 0;
		// Every window statement costs 100ms of fake time; a 150ms deadline allows one window per tick.
		const slow =
			<A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
			async (...a: A) => {
				clock += 100;
				return fn(...a);
			};
		store.snapshotWindowBoundary = slow(store.snapshotWindowBoundary);
		store.dryRunSnapshots = slow(store.dryRunSnapshots);
		const tick = () =>
			pruneUnreferencedPositionGapLineage({
				store,
				mode: "dry_run",
				dryRunWalk: walk,
				now: () => clock,
				deadlineMs: 150,
			});
		const first = await tick();
		expect(first.dryRun?.complete).toBe(false);
		let ticks = 1;
		let last = first;
		while (last.dryRun && !last.dryRun.complete && ticks < 20) {
			last = await tick();
			ticks += 1;
		}
		expect(last.dryRun?.complete).toBe(true);
		expect(ticks).toBeGreaterThan(1);
		expect(last.dryRun?.eligibleSnapshotsBeforeSample).toBe(120);
		// Discovery ran once for the whole walk.
		expect(calls.filter((c) => c === "runTargets")).toHaveLength(1);
		expect(calls.filter((c) => c === "snapshotAccounts")).toHaveLength(1);
		// A finished walk is reused: the next tick does nothing until the refresh interval.
		const fresh = await tick();
		expect(fresh.dryRunFresh).toBe(true);
		expect(calls.filter((c) => c === "runTargets")).toHaveLength(1);
		clock += DRY_RUN_REFRESH_MS;
		const restarted = await tick();
		expect(restarted.dryRunFresh).toBe(false);
		expect(calls.filter((c) => c === "runTargets")).toHaveLength(2);
	});

	it("reports an escaped discovery failure instead of throwing", async () => {
		const { store } = fakeStore();
		store.runTargets = async () => {
			throw Object.assign(new Error("down"), { code: "08006" });
		};
		const result = await pruneUnreferencedPositionGapLineage({
			store,
			mode: "delete",
		});
		expect(result).toMatchObject({ failures: 1, failedCode: "08006" });
	});

	it("reads the Postgres code from a wrapped driver error", () => {
		const wrapped = Object.assign(new Error("Failed query"), {
			cause: { code: "53300" },
		});
		expect(retentionErrorCode(wrapped)).toBe("53300");
		expect(retentionErrorCode(new TypeError("boom"))).toBe("TypeError");
		expect(retentionErrorCode("string")).toBe("unknown_error");
	});
});

describe("runPositionGapLineageRetentionTick events", () => {
	it("delete mode logs poly.db_retention.pruned with the stable fields", async () => {
		const { store } = fakeStore({
			runBacklog: { t1: 3 },
			snapshotBacklog: { "acct-a": 2 },
		});
		const { logger, records } = fakeLogger();
		await runPositionGapLineageRetentionTick({
			store,
			mode: "delete",
			logger,
			yieldToEventLoop: noYield,
		});
		expect(records).toHaveLength(1);
		expect(records[0]?.level).toBe("info");
		expect(records[0]?.obj).toMatchObject({
			event: "poly.db_retention.pruned",
			mode: "delete",
			runs_deleted: 3,
			snapshots_deleted: 2,
			batches: 2,
			hit_deadline: false,
		});
		expect(records[0]?.obj).toHaveProperty("duration_ms");
		expect(EVENT_NAMES.POLY_DB_RETENTION_PRUNED).toBe(
			"poly.db_retention.pruned",
		);
	});

	it("dry run logs poly.db_retention.dry_run with exact bytes, breakdown, kept reasons and max_wal_size", async () => {
		const { store } = fakeStore({
			dryRuns: { eligible: 9, keptStatus: 1, keptReferenced: 2, keptNewest: 3 },
			dryRunSnapshots: {
				groups: [
					{
						algorithmId: "poly.copy-mirror.position-gap",
						contractVersion: "v2",
						totalRows: 10,
						totalBytes: 10_000_000,
						eligibleRows: 4,
						eligibleBytes: 8_000_000,
						sampleRows: 2,
						sampleBytes: 4_000_000,
					},
				],
				keptFill: 1,
				keptDecision: 2,
				keptRun: 3,
				eligibleOver7d: 0,
			},
		});
		const { logger, records } = fakeLogger();
		await runPositionGapLineageRetentionTick({
			store,
			mode: "dry_run",
			logger,
		});
		expect(records).toHaveLength(1);
		expect(records[0]?.obj).toMatchObject({
			event: "poly.db_retention.dry_run",
			mode: "dry_run",
			complete: true,
			eligible_runs: 9,
			eligible_snapshots: 2,
			eligible_snapshot_bytes: 4_000_000,
			eligible_snapshots_before_sample: 4,
			eligible_snapshot_bytes_before_sample: 8_000_000,
			total_snapshots: 10,
			total_snapshot_bytes: 10_000_000,
			sample_rows: 2,
			sample_bytes: 4_000_000,
			kept_runs_status: 1,
			kept_runs_referenced_by_action_or_cohort: 2,
			kept_runs_newest: 3,
			kept_snapshots_fill: 1,
			kept_snapshots_placed_or_error_decision: 2,
			kept_snapshots_kept_run: 3,
			max_wal_size: "1GB",
		});
		expect(records[0]?.obj.by_algorithm).toEqual([
			{
				algorithm_id: "poly.copy-mirror.position-gap",
				input_contract_version: "v2",
				total_rows: 10,
				total_bytes: 10_000_000,
				eligible_rows: 4,
				eligible_bytes: 8_000_000,
				sample_rows: 2,
			},
		]);
	});

	it("a missing index logs poly.db_retention.skipped at warn", async () => {
		const { store } = fakeStore({
			missing: ["poly_position_gap_runs_input_snapshot_idx"],
		});
		const { logger, records } = fakeLogger();
		await runPositionGapLineageRetentionTick({ store, mode: "delete", logger });
		expect(records).toHaveLength(1);
		expect(records[0]?.level).toBe("warn");
		expect(records[0]?.obj).toMatchObject({
			event: "poly.db_retention.skipped",
			reason: "missing_indexes",
			missing_indexes: ["poly_position_gap_runs_input_snapshot_idx"],
		});
	});

	it("a failed unit adds poly.db_retention.failed at warn with the code and never throws", async () => {
		const { store } = fakeStore({
			runBacklog: { t1: Object.assign(new Error("boom"), { code: "57014" }) },
		});
		const { logger, records } = fakeLogger();
		await expect(
			runPositionGapLineageRetentionTick({
				store,
				mode: "delete",
				logger,
				yieldToEventLoop: noYield,
			}),
		).resolves.toMatchObject({ failedCode: "57014" });
		const failed = records.find(
			(r) => r.obj.event === "poly.db_retention.failed",
		);
		expect(failed?.level).toBe("warn");
		expect(failed?.obj).toMatchObject({ code: "57014", failures: 1 });
	});
});

describe("window check (task.1791071055)", () => {
	const T0 = Date.UTC(2026, 11, 10, 12);
	const timeout = () =>
		Object.assign(new Error("canceling statement"), { code: "57014" });

	beforeEach(() => {
		polyDbRetentionEligibleOver7d.reset();
		polyDbRetentionWalkCompletedSeconds.reset();
	});

	async function gauges() {
		const [over] = (await polyDbRetentionEligibleOver7d.get()).values;
		const [done] = (await polyDbRetentionWalkCompletedSeconds.get()).values;
		return { over: over?.value, done: done?.value, labels: over?.labels };
	}

	/** One delete tick at a fixed clock, then the job's gauge step. */
	async function tick(
		store: LineageRetentionStore,
		windowWalk: ReturnType<typeof newDryRunWalk>,
		at: number,
	) {
		const { logger, records } = fakeLogger();
		const result = await runPositionGapLineageRetentionTick({
			store,
			mode: "delete",
			logger,
			windowWalk,
			now: () => at,
			yieldToEventLoop: noYield,
		});
		const published = publishRetentionWindowCheck(result, "poly");
		return { result, records, published };
	}

	it("an old skipped hour while recent deletes succeed: the walk still counts the old row", async () => {
		const { store, calls } = fakeStore({
			snapshotBacklog: { "acct-a": 120 },
			over7d: { "acct-a": 3 },
		});
		const { result, records, published } = await tick(
			store,
			newDryRunWalk(),
			T0,
		);
		expect(result.snapshotsDeleted).toBe(120);
		expect(result.windowWalk).toMatchObject({
			complete: true,
			eligibleOver7d: 3,
		});
		expect(result.windowWalkCompletedAtMs).toBe(T0);
		// Deletes first, then the walk.
		expect(calls.lastIndexOf("pruneSampleHour:acct-a:50")).toBeLessThan(
			calls.findIndex((c) => c.startsWith("snapshotWindowBoundary")),
		);
		expect(published).toBe(true);
		expect(await gauges()).toEqual({
			over: 3,
			done: T0 / 1000,
			labels: { database: "poly" },
		});
		const pruned = records.find(
			(r) => r.obj.event === "poly.db_retention.pruned",
		);
		expect(pruned?.obj.window_walk).toMatchObject({
			complete: true,
			completed_this_tick: true,
			eligible_over_7d: 3,
		});
	});

	it("the same skipped hour behind a failing window: the walk is incomplete and nothing exports 0", async () => {
		const { store } = fakeStore({
			snapshotBacklog: { "acct-a": 120 },
			over7d: { "acct-a": timeout() },
		});
		const { result, records, published } = await tick(
			store,
			newDryRunWalk(),
			T0,
		);
		expect(result.snapshotsDeleted).toBe(120);
		expect(result.windowWalk?.complete).toBe(false);
		expect(result.windowWalkCompletedAtMs).toBeNull();
		expect(published).toBe(false);
		expect(await gauges()).toEqual({
			over: undefined,
			done: undefined,
			labels: undefined,
		});
		const pruned = records.find(
			(r) => r.obj.event === "poly.db_retention.pruned",
		);
		expect(pruned?.obj.window_walk).toMatchObject({
			complete: false,
			eligible_over_7d: null,
		});
	});

	it("old eligible rows in another account are counted", async () => {
		const { store } = fakeStore({
			accounts: ["acct-a", "acct-b"],
			snapshotBacklog: { "acct-a": 30 },
			over7d: { "acct-b": 5 },
		});
		const { result } = await tick(store, newDryRunWalk(), T0);
		expect(result.snapshotsDeleted).toBe(30);
		expect(result.windowWalk).toMatchObject({
			complete: true,
			unitsTotal: 2,
			eligibleOver7d: 5,
		});
		expect((await gauges()).over).toBe(5);
	});

	it("no deletes after a healthy walk: the gauges stay as they were until the next complete walk", async () => {
		const over7d: Record<string, number | Error> = { "acct-a": 0 };
		const { store } = fakeStore({ over7d });
		const walk = newDryRunWalk();
		await tick(store, walk, T0);
		expect(await gauges()).toMatchObject({ over: 0, done: T0 / 1000 });

		// Within 24 hours the walk is not redone; a tick with no deletes changes nothing.
		over7d["acct-a"] = 9;
		const quiet = await tick(store, walk, T0 + LINEAGE_RETENTION_POLL_MS);
		expect(quiet.result.snapshotsDeleted).toBe(0);
		expect(quiet.result.windowWalk).toBeNull();
		expect(quiet.published).toBe(false);
		expect(await gauges()).toMatchObject({ over: 0, done: T0 / 1000 });

		// After 24 hours the walk restarts; an incomplete restart leaves the gauges alone.
		over7d["acct-a"] = timeout();
		const T1 = T0 + WINDOW_WALK_REFRESH_MS;
		const failing = await tick(store, walk, T1);
		expect(failing.result.windowWalk?.complete).toBe(false);
		expect(await gauges()).toMatchObject({ over: 0, done: T0 / 1000 });

		// The next complete walk replaces both.
		over7d["acct-a"] = 9;
		const T2 = T1 + LINEAGE_RETENTION_POLL_MS;
		const done = await tick(store, walk, T2);
		expect(done.result.windowWalkCompletedAtMs).toBe(T2);
		expect(await gauges()).toMatchObject({ over: 9, done: T2 / 1000 });
	});

	it("a complete walk over an empty eligible set sets 0 and the completion time", async () => {
		const { store } = fakeStore();
		const { result, published } = await tick(store, newDryRunWalk(), T0);
		expect(result.snapshotsDeleted).toBe(0);
		expect(result.windowWalk).toMatchObject({
			complete: true,
			eligibleOver7d: 0,
		});
		expect(published).toBe(true);
		expect(await gauges()).toEqual({
			over: 0,
			done: T0 / 1000,
			labels: { database: "poly" },
		});
	});

	it("normal draining control: the tick deletes to its cap and the walk reads no backlog", async () => {
		const { store } = fakeStore({
			snapshotBacklog: { "acct-a": 5_000 },
			runBacklog: { t1: 700 },
		});
		const { result } = await tick(store, newDryRunWalk(), T0);
		expect(result.snapshotsDeleted).toBe(SNAPSHOTS_PER_TICK);
		expect(result.runsDeleted).toBe(700);
		expect(result.hitDeadline).toBe(false);
		expect(result.windowWalk).toMatchObject({
			complete: true,
			eligibleOver7d: 0,
		});
		expect(await gauges()).toMatchObject({ over: 0, done: T0 / 1000 });
	});

	it("a boundary query that crosses the deadline starts no count; the next tick resumes from the same position", async () => {
		const { store, calls } = fakeStore({
			snapshotWindows: { "-infinity": "edge-1" },
			over7d: { "acct-a": 2 },
		});
		let clock = T0;
		// The first boundary query starts at 19s into the tick and ends 4.9s later, past the 20s deadline.
		const boundary = store.snapshotWindowBoundary;
		let slowOnce = true;
		store.snapshotWindowBoundary = async (...args) => {
			if (slowOnce) {
				slowOnce = false;
				clock = T0 + 19_000;
				const edge = await boundary(...args);
				clock += 4_900;
				return edge;
			}
			return boundary(...args);
		};
		const walk = newDryRunWalk();
		const run = async () => {
			const { logger } = fakeLogger();
			const result = await runPositionGapLineageRetentionTick({
				store,
				mode: "delete",
				logger,
				windowWalk: walk,
				now: () => clock,
				yieldToEventLoop: noYield,
			});
			return { result, published: publishRetentionWindowCheck(result, "poly") };
		};

		const first = await run();
		expect(clock - T0).toBeGreaterThan(RETENTION_TICK_DEADLINE_MS);
		expect(calls.filter((c) => c.startsWith("snapshotWindowBoundary"))).toEqual(
			["snapshotWindowBoundary:-infinity"],
		);
		// No count started after the deadline, and nothing moved.
		expect(calls.some((c) => c.startsWith("dryRunSnapshots"))).toBe(false);
		expect(first.result.hitDeadline).toBe(false);
		expect(first.result.windowWalk).toMatchObject({
			complete: false,
			windows: 0,
			eligibleOver7d: 0,
		});
		expect(walk.units?.[0]).toMatchObject({ after: "-infinity", done: false });
		expect(first.published).toBe(false);
		expect(await gauges()).toEqual({
			over: undefined,
			done: undefined,
			labels: undefined,
		});

		// Next tick: the same window again, then the last one; each counted exactly once.
		clock = T0 + LINEAGE_RETENTION_POLL_MS;
		const second = await run();
		expect(calls.filter((c) => c.startsWith("dryRunSnapshots"))).toEqual([
			"dryRunSnapshots:-infinity:edge-1",
			"dryRunSnapshots:edge-1:infinity",
		]);
		expect(second.result.windowWalk).toMatchObject({
			complete: true,
			windows: 2,
			eligibleOver7d: 4,
		});
		expect(second.published).toBe(true);
		expect(await gauges()).toMatchObject({
			over: 4,
			done: (T0 + LINEAGE_RETENTION_POLL_MS) / 1000,
		});
	});

	it("dry_run keeps its behaviour: no window-check walk and no gauges", async () => {
		const { store, calls } = fakeStore({ over7d: { "acct-a": 4 } });
		const walk = newDryRunWalk();
		const { logger } = fakeLogger();
		const result = await runPositionGapLineageRetentionTick({
			store,
			mode: "dry_run",
			logger,
			windowWalk: walk,
		});
		expect(calls.some((c) => c.startsWith("prune"))).toBe(false);
		expect(result.dryRun?.complete).toBe(true);
		expect(result.windowWalk).toBeNull();
		expect(result.windowWalkCompletedAtMs).toBeNull();
		expect(walk.units).toBeNull();
		expect(publishRetentionWindowCheck(result, "poly")).toBe(false);
		expect(await gauges()).toEqual({
			over: undefined,
			done: undefined,
			labels: undefined,
		});
	});
});

describe("startPositionGapLineageRetentionJob", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	/** A db whose transactions record the statements they run and return no rows. */
	function fakeDb() {
		let transactions = 0;
		const db = {
			transaction: async (
				cb: (tx: {
					execute: (s: unknown) => Promise<unknown>;
				}) => Promise<unknown>,
			) => {
				transactions += 1;
				return cb({ execute: async () => [] });
			},
		} as unknown as Database;
		return { db, transactions: () => transactions };
	}

	it("waits for the first-run delay, then ticks every 5 minutes until stopped", async () => {
		const { db, transactions } = fakeDb();
		const { logger } = fakeLogger();
		const stop = startPositionGapLineageRetentionJob({
			db,
			logger,
			mode: "delete",
		});

		await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_FIRST_RUN_DELAY_MS - 1);
		expect(transactions()).toBe(0);

		await vi.advanceTimersByTimeAsync(1);
		const afterFirst = transactions();
		expect(afterFirst).toBeGreaterThan(0);

		await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
		expect(transactions()).toBe(afterFirst * 2);

		stop();
		await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS * 3);
		expect(transactions()).toBe(afterFirst * 2);
	});

	it("stop before the first run cancels it", async () => {
		const { db, transactions } = fakeDb();
		const { logger } = fakeLogger();
		const stop = startPositionGapLineageRetentionJob({
			db,
			logger,
			mode: "dry_run",
		});
		stop();
		await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_FIRST_RUN_DELAY_MS * 2);
		expect(transactions()).toBe(0);
	});

	it("batches empty-account probing and cursor upserts, emitting zero writes when unchanged (bug.5382)", async () => {
		const edgesSql = render(
			sampleHourEdgesStatement([
				{ billingAccountId: "a", after: "-infinity" },
				{ billingAccountId: "b", after: "2026-12-06 00:00:00+00" },
			]),
		);
		expect(edgesSql.sql).toContain("jsonb_to_recordset");
		expect(edgesSql.sql).toContain("LATERAL");
		expect(edgesSql.sql).toContain("min(s.created_at)");
		const upsertSql = render(
			upsertSampleCursorsStatement([
				{
					billingAccountId: "a",
					hourCursor: null,
					resetAt: "2026-12-06T00:00:00.000Z",
				},
			]),
		);
		expect(upsertSql.sql).toContain("jsonb_to_recordset");
		expect(upsertSql.sql).toContain("IS DISTINCT FROM");

		const accounts = ["e1", "e2", "e3", "e4", "e5", "active"];
		const { store, calls, stored } = fakeStore({
			accounts,
			targets: [],
			snapshotBacklog: { active: 10 },
		});
		let clock = Date.UTC(2026, 11, 10, 0, 0, 0);
		const cursors = newSampleCursors();
		const tick = () =>
			pruneUnreferencedPositionGapLineage({
				store,
				mode: "delete",
				sampleCursors: cursors,
				now: () => clock,
				yieldToEventLoop: noYield,
			});

		// Tick 1: one batched edge probe, pruneSampleHour only for "active", one batched upsert for 5 empty accounts.
		await tick();
		expect(calls.filter((c) => c.startsWith("sampleHourEdges"))).toEqual([
			"sampleHourEdges:6",
		]);
		expect(calls.filter((c) => c.startsWith("pruneSampleHour"))).toEqual([
			"pruneSampleHour:active:50",
			"pruneSampleHour:active:50",
		]);
		expect(calls.filter((c) => c.startsWith("upsertSampleCursors"))).toEqual([
			"upsertSampleCursors:5",
		]);
		expect(stored.size).toBe(6);

		// Tick 2 within 24h: zero cursor writes and zero pruneSampleHour calls (all 6 empty).
		calls.length = 0;
		clock += LINEAGE_RETENTION_POLL_MS;
		await tick();
		expect(calls.filter((c) => c.startsWith("sampleHourEdges"))).toEqual([
			"sampleHourEdges:6",
		]);
		expect(calls.filter((c) => c.startsWith("pruneSampleHour"))).toEqual([]);
		expect(calls.filter((c) => c.startsWith("upsertSampleCursors"))).toEqual(
			[],
		);

		// Tick 3 after 24h daily reset: one batched upsert across all 6 changed empty accounts.
		calls.length = 0;
		clock += SAMPLE_CURSOR_RESET_MS;
		await tick();
		expect(calls.filter((c) => c.startsWith("upsertSampleCursors"))).toEqual([
			"upsertSampleCursors:6",
		]);
	});

	it("caps delete-mode windowWalk at 2 windows and 4_000 ms per tick, defaulting core pause to 0 (bug.5382)", async () => {
		expect(WINDOW_WALK_MAX_WINDOWS_PER_TICK).toBe(2);
		expect(WINDOW_WALK_BUDGET_MS).toBe(4_000);
		expect(RETENTION_JOB_INTER_STATEMENT_PAUSE_MS).toBe(300);

		const { store, calls } = fakeStore({
			accounts: ["acct-a"],
			targets: [],
			snapshotWindows: { "-infinity": "w1", w1: "w2", w2: "w3" },
		});
		const walk = newDryRunWalk();
		const sleeps: number[] = [];
		const clock = 1_000_000;
		const first = await pruneUnreferencedPositionGapLineage({
			store,
			mode: "delete",
			windowWalk: walk,
			now: () => clock,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
			yieldToEventLoop: noYield,
		});
		expect(first.windowWalk?.windows).toBe(2);
		expect(first.windowWalk?.complete).toBe(false);
		expect(sleeps).toEqual([]);

		// Budget exhaustion stops the walk even before 2 windows complete.
		let budgetClock = 2_000_000;
		const { store: slowStore } = fakeStore({
			accounts: ["acct-a"],
			targets: [],
			snapshotWindows: { "-infinity": "w1", w1: "w2" },
		});
		const origDry = slowStore.dryRunSnapshots;
		slowStore.dryRunSnapshots = async (...args) => {
			budgetClock += WINDOW_WALK_BUDGET_MS;
			return origDry(...args);
		};
		const budgetWalk = newDryRunWalk();
		const second = await pruneUnreferencedPositionGapLineage({
			store: slowStore,
			mode: "delete",
			windowWalk: budgetWalk,
			now: () => budgetClock,
			yieldToEventLoop: noYield,
		});
		expect(second.windowWalk?.windows).toBe(1);
		expect(second.windowWalk?.complete).toBe(false);
		expect(calls.some((c) => c.startsWith("dryRunSnapshots"))).toBe(true);
	});

	it("keeps ticking after a failed tick", async () => {
		let transactions = 0;
		const db = {
			transaction: async () => {
				transactions += 1;
				throw Object.assign(new Error("down"), { code: "08006" });
			},
		} as unknown as Database;
		const { logger } = fakeLogger();
		const stop = startPositionGapLineageRetentionJob({
			db,
			logger,
			mode: "delete",
		});
		await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_FIRST_RUN_DELAY_MS);
		const before = transactions;
		expect(before).toBeGreaterThan(0);
		await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
		expect(transactions).toBeGreaterThan(before);
		stop();
	});

	it("caches verified empty missingIndexes for 1 h, never caches missing, wires 300 ms pause, and invalidates on failures/throws (bug.5382)", async () => {
		let clock = 10_000;
		let missingResult: string[] = [];
		let missingCalls = 0;
		let failTarget = false;
		let failWindow = false;
		let failCurrentDb = false;
		const sleeps: number[] = [];
		const base = fakeStore({
			accounts: ["acct-a"],
			targets: [],
			snapshotWindows: {},
		});
		const injectableStore: LineageRetentionStore = {
			...base.store,
			async missingIndexes() {
				missingCalls += 1;
				return missingResult;
			},
			async runTargets() {
				if (failTarget) {
					throw Object.assign(new Error("boom"), { code: "57014" });
				}
				return [];
			},
			async dryRunSnapshots(...args) {
				if (failWindow) {
					throw Object.assign(new Error("walk timeout"), { code: "57014" });
				}
				return base.store.dryRunSnapshots(...args);
			},
			async currentDatabase() {
				if (failCurrentDb) throw new Error("db_down");
				return "poly";
			},
		};
		const { logger } = fakeLogger();
		const stop = startPositionGapLineageRetentionJob({
			db: {} as Database,
			logger,
			mode: "delete",
			store: injectableStore,
			now: () => clock,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});

		try {
			// Tick 1: verifies indexes and caches empty result; wires 300 ms inter-statement pause.
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_FIRST_RUN_DELAY_MS);
			expect(missingCalls).toBe(1);
			expect(sleeps.length).toBeGreaterThan(0);
			expect(sleeps.every((ms) => ms === 300)).toBe(true);

			// Tick 2 within 1 h: reuses cache.
			clock += LINEAGE_RETENTION_POLL_MS;
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
			expect(missingCalls).toBe(1);

			// After 1 h TTL: re-queries missingIndexes.
			clock += LINEAGE_RETENTION_INDEX_CACHE_TTL_MS;
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
			expect(missingCalls).toBe(2);

			// result.failures > 0 invalidates cache.
			failTarget = true;
			clock += LINEAGE_RETENTION_POLL_MS;
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
			failTarget = false;
			clock += LINEAGE_RETENTION_POLL_MS;
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
			expect(missingCalls).toBe(3);

			// Non-empty missingIndexes is never cached (expire cache first after tick 5 re-armed it).
			missingResult = ["poly_copy_trade_fills_input_snapshot_idx"];
			clock += LINEAGE_RETENTION_INDEX_CACHE_TTL_MS;
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
			expect(missingCalls).toBe(4);
			clock += LINEAGE_RETENTION_POLL_MS;
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
			expect(missingCalls).toBe(5);
			missingResult = [];
			clock += LINEAGE_RETENTION_POLL_MS;
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
			expect(missingCalls).toBe(6);

			// windowWalk.failedUnits > 0 invalidates cache (isolate from 24h TTL expiry).
			failWindow = true;
			clock += WINDOW_WALK_REFRESH_MS;
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
			// First tick after 24h refreshes index cache (call #7) and records 2 consecutive window failures.
			expect(missingCalls).toBe(7);
			// Second tick (5 min later, inside 1h TTL) hits 3rd consecutive failure -> failedUnits = 1 -> invalidates cache.
			clock += LINEAGE_RETENTION_POLL_MS;
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
			expect(missingCalls).toBe(7);
			failWindow = false;
			clock += LINEAGE_RETENTION_POLL_MS;
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
			expect(missingCalls).toBe(8);
		} finally {
			stop();
		}

		// Thrown error in window_check_gauges catch invalidates cache (inside 1h TTL).
		let gaugeMissingCalls = 0;
		let gaugeClock = 10_000;
		failCurrentDb = true;
		const gaugeStore: LineageRetentionStore = {
			...injectableStore,
			async missingIndexes() {
				gaugeMissingCalls += 1;
				return [];
			},
		};
		const stopGauge = startPositionGapLineageRetentionJob({
			db: {} as Database,
			logger,
			mode: "delete",
			store: gaugeStore,
			now: () => gaugeClock,
			sleep: async () => undefined,
		});
		try {
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_FIRST_RUN_DELAY_MS);
			expect(gaugeMissingCalls).toBe(1);
			failCurrentDb = false;
			gaugeClock += LINEAGE_RETENTION_POLL_MS;
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
			expect(gaugeMissingCalls).toBe(2);
		} finally {
			stopGauge();
		}

		// dryRun.failedUnits > 0 invalidates cache.
		let dryMissingCalls = 0;
		let dryClock = 10_000;
		let failDry = true;
		const dryBase = fakeStore({ accounts: ["acct-a"], targets: [] });
		const dryStore: LineageRetentionStore = {
			...dryBase.store,
			async missingIndexes() {
				dryMissingCalls += 1;
				return [];
			},
			async dryRunSnapshots(...args) {
				if (failDry) {
					throw Object.assign(new Error("dry timeout"), { code: "57014" });
				}
				return dryBase.store.dryRunSnapshots(...args);
			},
		};
		const stopDry = startPositionGapLineageRetentionJob({
			db: {} as Database,
			logger,
			mode: "dry_run",
			store: dryStore,
			now: () => dryClock,
			sleep: async () => undefined,
		});
		try {
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_FIRST_RUN_DELAY_MS);
			expect(dryMissingCalls).toBe(1);
			dryClock += LINEAGE_RETENTION_POLL_MS;
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
			// Second tick hits 3rd consecutive failure -> dryRun.failedUnits === 1 -> invalidates cache.
			expect(dryMissingCalls).toBe(1);
			failDry = false;
			dryClock += LINEAGE_RETENTION_POLL_MS;
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
			expect(dryMissingCalls).toBe(2);
		} finally {
			stopDry();
		}

		// Outer tick catch (e.g., thrown logger error) invalidates cache.
		let outerMissingCalls = 0;
		let outerClock = 10_000;
		let throwLog = false;
		const outerBase = fakeStore({ accounts: [], targets: [] });
		const outerStore: LineageRetentionStore = {
			...outerBase.store,
			async missingIndexes() {
				outerMissingCalls += 1;
				return [];
			},
		};
		const outerLogger: LoggerPort = {
			debug: () => undefined,
			error: () => undefined,
			warn: () => undefined,
			info: (obj) => {
				if (
					throwLog &&
					(obj as { event?: string }).event === "poly.db_retention.pruned"
				) {
					throw new Error("logger_boom");
				}
			},
			child: () => outerLogger,
		};
		const stopOuter = startPositionGapLineageRetentionJob({
			db: {} as Database,
			logger: outerLogger,
			mode: "delete",
			store: outerStore,
			now: () => outerClock,
			sleep: async () => undefined,
		});
		try {
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_FIRST_RUN_DELAY_MS);
			expect(outerMissingCalls).toBe(1);
			throwLog = true;
			outerClock += LINEAGE_RETENTION_POLL_MS;
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
			throwLog = false;
			outerClock += LINEAGE_RETENTION_POLL_MS;
			await vi.advanceTimersByTimeAsync(LINEAGE_RETENTION_POLL_MS);
			expect(outerMissingCalls).toBe(2);
		} finally {
			stopOuter();
		}
	});
});
