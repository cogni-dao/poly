// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/copy-trade/position-gap-lineage-retention`
 * Purpose: Prove the orchestration of the Position-gap lineage retention service and its job
 *   against a fake store: mode by environment, index gate, round-robin batches, per-tick caps,
 *   deadline, failure containment, dry-run accounting, events, and timer lifecycle.
 * Scope: No real Postgres (the component test owns the SQL semantics). Fake timers.
 * Invariants:
 *   - MODE_IS_CODE: only candidate-a and preview delete; production and unknown dry-run.
 *   - INDEXES_OR_NO_PROBE: a missing index logs `poly.db_retention.skipped` and touches nothing.
 *   - RUNS_BEFORE_SNAPSHOTS: every run batch precedes the first snapshot batch.
 *   - TICK_CAPS: a tick deletes at most 2,000 runs and 200 snapshots; a statement at most 500/50.
 *   - DEADLINE_STOPS_TICK: a tick past its deadline stops and reports `hit_deadline`.
 *   - UNIT_FAILURE_IS_CONTAINED: a failed target does not stop other targets; 23503 is a skip.
 *   - DRY_RUN_DELETES_NOTHING: dry_run never calls a prune method and logs the numbers.
 * Side-effects: none
 * Links: src/features/copy-trade/position-gap-lineage-retention.ts,
 *   src/bootstrap/jobs/position-gap-lineage-retention.job.ts, task.1791071028
 * @public
 */

import type { Database } from "@cogni/db-client";
import type { LoggerPort } from "@cogni/poly-market-provider";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	LINEAGE_RETENTION_FIRST_RUN_DELAY_MS,
	LINEAGE_RETENTION_POLL_MS,
	startPositionGapLineageRetentionJob,
} from "@/bootstrap/jobs/position-gap-lineage-retention.job";
import {
	type DryRunRuns,
	type DryRunSnapshots,
	countEligibleRuns,
	DRY_RUN_TICK_DEADLINE_MS,
	DRY_RUN_WINDOW_ROWS,
	countEligibleSnapshots,
	createLineageRetentionStore,
	dryRunRunsStatement,
	dryRunSnapshotsStatement,
	LINEAGE_RETENTION_HOURS,
	type LineageRetentionStore,
	pruneRunsStatement,
	pruneSnapshotsStatement,
	pruneUnreferencedPositionGapLineage,
	RETENTION_STATEMENT_TIMEOUT_MS,
	RETENTION_TICK_DEADLINE_MS,
	RUN_BATCH_LIMIT,
	RUNS_PER_TICK,
	REQUIRED_RETENTION_INDEXES,
	retentionErrorCode,
	retentionModeFor,
	runPositionGapLineageRetentionTick,
	SNAPSHOT_BATCH_LIMIT,
	SNAPSHOTS_PER_TICK,
} from "@/features/copy-trade/position-gap-lineage-retention";
import { EVENT_NAMES } from "@/shared/observability/events";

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
	meanBytes?: number;
}

function fakeStore(options: FakeStoreOptions = {}) {
	const calls: string[] = [];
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
		async pruneSnapshots(account, limit) {
			calls.push(`pruneSnapshots:${account}:${limit}`);
			const rows = take(snapshotBacklog, account, limit);
			return { rows, bytes: rows * 1_000_000 };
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
		async dryRunSnapshots(_account, after, upTo) {
			calls.push(`dryRunSnapshots:${after}:${upTo}`);
			return (
				options.dryRunSnapshots ?? {
					eligible: 0,
					keptFill: 0,
					keptDecision: 0,
					keptRun: 0,
				}
			);
		},
		async sampleSnapshotMeanBytes() {
			calls.push("sampleSnapshotMeanBytes");
			return options.meanBytes ?? 0;
		},
		async maxWalSize() {
			calls.push("maxWalSize");
			return "1GB";
		},
	};
	return { store, calls };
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
	it("deletes only on candidate-a and preview; production and anything else dry-runs", () => {
		expect(retentionModeFor("candidate-a")).toBe("delete");
		expect(retentionModeFor("preview")).toBe("delete");
		expect(retentionModeFor("production")).toBe("dry_run");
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
		expect(DRY_RUN_TICK_DEADLINE_MS).toBe(60_000);
		expect(DRY_RUN_WINDOW_ROWS).toBe(3_000);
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

	it("snapshots: one account, re-checks run, fill and non-skipped decision probes in the outer DELETE", () => {
		const { sql: text, params } = render(pruneSnapshotsStatement("acct", 9));
		expect(params).toContain("acct");
		expect(params).toContain(9);
		expect(text).toContain("DELETE FROM poly_algorithm_input_snapshots d");
		for (const table of [
			"poly_position_gap_runs k",
			"poly_copy_trade_fills f",
			"poly_copy_trade_decisions dc",
		])
			expect(text.split(`FROM ${table}`).length - 1).toBe(2);
		expect(text).toContain("dc.outcome <> 'skipped'");
		expect(text).toContain("ORDER BY s.created_at");
	});

	it("dry run reuses the same predicates and samples at most 100 rows", () => {
		const runs = render(dryRunRunsStatement("acct", "tgt")).sql;
		expect(runs).toContain("poly_position_gap_actions a WHERE a.run_id =");
		expect(runs).toContain("newer.started_at > ");
		expect(runs).toContain("kept_status");
		const snaps = render(dryRunSnapshotsStatement("acct")).sql;
		expect(snaps).toContain("poly_copy_trade_fills f");
		expect(snaps).toContain("dc.outcome <> 'skipped'");
		expect(snaps).toContain("kept_fill");
		expect(REQUIRED_RETENTION_INDEXES).toHaveLength(4);
	});
});

describe("windowed dry-run counts", () => {
	it("walks aged snapshots window by window and estimates bytes from the sample mean", async () => {
		const { store, calls } = fakeStore({
			snapshotWindows: { "-infinity": "t1", t1: "t2" },
			dryRunSnapshots: { eligible: 10, keptFill: 1, keptDecision: 2, keptRun: 3 },
			meanBytes: 1_500_000,
		});
		const out = await countEligibleSnapshots(store, "acct-a", () => false, 3);
		expect(out.complete).toBe(true);
		expect(out.counts).toEqual({
			eligible: 30,
			keptFill: 3,
			keptDecision: 6,
			keptRun: 9,
		});
		expect(out.estimatedBytes).toBe(45_000_000);
		expect(calls.filter((c) => c.startsWith("dryRunSnapshots"))).toEqual([
			"dryRunSnapshots:-infinity:t1",
			"dryRunSnapshots:t1:t2",
			"dryRunSnapshots:t2:infinity",
		]);
		expect(calls.filter((c) => c === "sampleSnapshotMeanBytes")).toHaveLength(1);
	});

	it("walks aged runs window by window", async () => {
		const { store, calls } = fakeStore({
			runWindows: { "-infinity": "t1" },
			dryRuns: { eligible: 4, keptStatus: 1, keptReferenced: 1, keptNewest: 1 },
		});
		const out = await countEligibleRuns(store, T1, () => false, 3);
		expect(out).toMatchObject({
			complete: true,
			counts: { eligible: 8, keptStatus: 2, keptReferenced: 2, keptNewest: 2 },
		});
		expect(calls.filter((c) => c.startsWith("dryRunRuns"))).toEqual([
			"dryRunRuns:-infinity:t1",
			"dryRunRuns:t1:infinity",
		]);
	});

	it("reports partial totals as incomplete when the deadline stops the walk", async () => {
		const { store } = fakeStore({
			snapshotWindows: { "-infinity": "t1", t1: "t2" },
			dryRunSnapshots: { eligible: 5, keptFill: 0, keptDecision: 0, keptRun: 0 },
		});
		let windows = 0;
		const out = await countEligibleSnapshots(store, "acct-a", () => windows++ >= 1);
		expect(out.complete).toBe(false);
		expect(out.counts.eligible).toBe(5);
	});

	it("a dry-run tick marks complete=false when a unit fails", async () => {
		const { store } = fakeStore();
		store.dryRunSnapshots = async () => {
			throw Object.assign(new Error("t"), { code: "57014" });
		};
		const { logger, records } = fakeLogger();
		await runPositionGapLineageRetentionTick({ store, mode: "dry_run", logger });
		const dry = records.find((r) => r.obj.event === "poly.db_retention.dry_run");
		expect(dry?.obj).toMatchObject({ complete: false });
	});
});

describe("dry-run completeness", () => {
	it("a deadline crossed between units marks the dry run incomplete", async () => {
		const { store } = fakeStore({
			targets: [T1, T2],
			accounts: ["acct-a", "acct-b"],
		});
		let clock = 0;
		const { logger, records } = fakeLogger();
		await runPositionGapLineageRetentionTick({
			store,
			mode: "dry_run",
			logger,
			now: () => clock++,
			deadlineMs: 1,
		});
		const dry = records.find((r) => r.obj.event === "poly.db_retention.dry_run");
		expect(dry?.obj).toMatchObject({ complete: false, hit_deadline: true });
	});

	it("an uninterrupted dry run is complete", async () => {
		const { store } = fakeStore();
		const { logger, records } = fakeLogger();
		await runPositionGapLineageRetentionTick({ store, mode: "dry_run", logger });
		const dry = records.find((r) => r.obj.event === "poly.db_retention.dry_run");
		expect(dry?.obj).toMatchObject({ complete: true, hit_deadline: false });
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
		await store.pruneSnapshots("acct-a", 10);
		expect(transactions).toBe(2);
		expect(executed[0]).toBe("SET LOCAL statement_timeout = 5000");
		expect(executed[2]).toBe("SET LOCAL statement_timeout = 5000");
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

	it("drains runs before snapshots, in batches no larger than the statement limits", async () => {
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
			"pruneRuns:t1:500",
			"pruneRuns:t1:500",
			"pruneRuns:t1:500",
			"pruneSnapshots:acct-a:50",
			"pruneSnapshots:acct-a:50",
			"pruneSnapshots:acct-a:50",
		]);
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
		const order = calls.filter((c) => c.startsWith("pruneRuns")).map((c) => c.split(":")[1]);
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
		expect(calls.some((c) => c.startsWith("pruneSnapshots"))).toBe(false);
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

	it("dry run deletes nothing and totals eligible rows, estimated bytes and kept reasons", async () => {
		const { store, calls } = fakeStore({
			targets: [T1, T2],
			accounts: ["acct-a", "acct-b"],
			dryRuns: { eligible: 100, keptStatus: 2, keptReferenced: 3, keptNewest: 1 },
			dryRunSnapshots: {
				eligible: 40,
				keptFill: 5,
				keptDecision: 6,
				keptRun: 7,
			},
			meanBytes: 2_000_000,
		});
		const result = await pruneUnreferencedPositionGapLineage({
			store,
			mode: "dry_run",
		});
		expect(result).toMatchObject({
			eligibleRuns: 200,
			eligibleSnapshots: 80,
			eligibleSnapshotBytes: 160_000_000,
			keptRunsStatus: 4,
			keptRunsReferenced: 6,
			keptRunsNewest: 2,
			keptSnapshotsFill: 10,
			keptSnapshotsDecision: 12,
			keptSnapshotsRun: 14,
			maxWalSize: "1GB",
			runsDeleted: 0,
			snapshotsDeleted: 0,
		});
		expect(result.perAccount).toEqual([
			{ billingAccountId: "acct-a", eligibleSnapshots: 40, estimatedBytes: 80_000_000 },
			{ billingAccountId: "acct-b", eligibleSnapshots: 40, estimatedBytes: 80_000_000 },
		]);
		expect(calls.some((c) => c.startsWith("prune"))).toBe(false);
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

	it("dry run logs poly.db_retention.dry_run with rows, bytes, kept reasons and max_wal_size", async () => {
		const { store } = fakeStore({
			dryRuns: { eligible: 9, keptStatus: 1, keptReferenced: 2, keptNewest: 3 },
			dryRunSnapshots: {
				eligible: 4,
				keptFill: 1,
				keptDecision: 2,
				keptRun: 3,
			},
			meanBytes: 2_000_000,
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
			eligible_runs: 9,
			eligible_snapshots: 4,
			eligible_snapshot_bytes_estimate: 8_000_000,
			kept_runs_status: 1,
			kept_runs_referenced_by_action_or_cohort: 2,
			kept_runs_newest: 3,
			kept_snapshots_fill: 1,
			kept_snapshots_placed_or_error_decision: 2,
			kept_snapshots_kept_run: 3,
			max_wal_size: "1GB",
		});
	});

	it("a missing index logs poly.db_retention.skipped at warn", async () => {
		const { store } = fakeStore({ missing: ["poly_position_gap_runs_input_snapshot_idx"] });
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
				cb: (tx: { execute: (s: unknown) => Promise<unknown> }) => Promise<unknown>,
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
});
