// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for the unresolved-orders read diagnostics (task.1791071195 stage 1): the reconciler's
 * list_open timing and failure lines (phase, tick_id, `sqlstate` under its own key, the constant
 * `errorCode` kept), the shared statement builder, the report's three independent read-only steps
 * (a 57014 in the count cannot abort the others), its pure shaping, and the leader job.
 */

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CANDIDATE_STATUSES,
	type FillsReportDb,
	sampleFillsUnresolvedReport,
	shapeErrorGroups,
	shapeFacts,
	summarizePlan,
} from "@/adapters/server/db/fills-unresolved-report";
import {
	FILLS_REPORT_FIRST_RUN_DELAY_MS,
	FILLS_REPORT_POLL_MS,
	startFillsUnresolvedReportJob,
} from "@/bootstrap/jobs/fills-unresolved-report.job";
import {
	type OrderReconcilerDeps,
	runReconcileOnce,
	startOrderReconciler,
} from "@/bootstrap/jobs/order-reconciler.job";
import {
	buildUnresolvedOrdersQuery,
	RECONCILE_LIMIT_DEFAULT,
	RECONCILE_OLDER_THAN_MS_DEFAULT,
} from "@/shared/db/order-ledger-predicates";
import { EVENT_NAMES } from "@/shared/observability/events";

const dialect = new PgDialect();
const sqlText = (q: SQL): string => dialect.sqlToQuery(q).sql;

const client = postgres("postgres://u:p@127.0.0.1:1/none", { max: 1 });
const builder = drizzle(client);

/** A drizzle query failure: the driver error with its SQLSTATE sits on `cause`. */
const pgFailure = (code: string) =>
	Object.assign(new Error("Failed query: select ... params: 30000,200"), {
		cause: Object.assign(new Error("canceling statement"), { code }),
	});

function makeLogger() {
	const logger = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		child: vi.fn(),
	};
	logger.child.mockReturnValue(logger);
	return logger;
}

const planJson = [
	{
		Plan: {
			"Node Type": "Limit",
			"Plan Rows": 200,
			"Total Cost": 4321.5,
			Plans: [
				{
					"Node Type": "Sort",
					"Plan Rows": 900,
					Plans: [
						{
							"Node Type": "Bitmap Heap Scan",
							"Relation Name": "poly_copy_trade_fills",
							Plans: [
								{
									"Node Type": "Bitmap Index Scan",
									"Index Name": "poly_copy_trade_fills_status_created_idx",
								},
							],
						},
					],
				},
			],
		},
	},
];

describe("shared statement builder", () => {
	it("keeps the reconciler's defaults and its ordering expression", () => {
		expect(RECONCILE_OLDER_THAN_MS_DEFAULT).toBe(30_000);
		expect(RECONCILE_LIMIT_DEFAULT).toBe(200);
		const q = dialect.sqlToQuery(buildUnresolvedOrdersQuery(builder).getSQL());
		expect(q.sql).toMatch(/order by \(.*"order_id" IS NULL\)/is);
		expect(q.sql).toMatch(/limit \$\d+/i);
		expect(q.params).toContain(30_000);
		expect(q.params).toContain(200);
	});
});

describe("reconciler arms read only rows with an order id (task.1791071246)", () => {
	it("both arms start with order_id IS NOT NULL; the baseline arm does not", () => {
		const lead = /"order_id" IS NOT NULL AND NOT COALESCE\(/;
		for (const arm of ["open", "canceled"] as const) {
			const text = dialect.sqlToQuery(
				buildUnresolvedOrdersQuery(builder, { arm }).getSQL(),
			).sql;
			expect(text).toMatch(lead);
		}
		const baseline = dialect.sqlToQuery(
			buildUnresolvedOrdersQuery(builder).getSQL(),
		).sql;
		expect(baseline).not.toMatch(lead);
	});

	it("shapes the error groups, dropping unusable values to safe defaults", () => {
		expect(
			shapeErrorGroups(
				[
					{
						mode: "paper",
						no_order_id: false,
						proven: true,
						error_prefix: "x",
						rows: "3",
						size_usdc: "1.5",
					},
					{ rows: "bad" },
				],
				12,
			),
		).toEqual({
			ok: true,
			durationMs: 12,
			groups: [
				{
					mode: "paper",
					noOrderId: false,
					proven: true,
					errorPrefix: "x",
					rows: 3,
					sizeUsdc: 1.5,
				},
				{
					mode: "unknown",
					noOrderId: false,
					proven: false,
					errorPrefix: "",
					rows: 0,
					sizeUsdc: 0,
				},
			],
		});
	});
});

describe("pure shaping", () => {
	it("counts the candidate statuses and reads the table statistics", () => {
		const facts = shapeFacts(
			[
				{ status: "filled", rows: "9000" },
				{ status: "canceled", rows: "700" },
				{ status: "error", rows: "30" },
				{ status: "open", rows: "4" },
				{ status: "", rows: "99" },
			],
			{
				live_tuples: "9734",
				dead_tuples: "12",
				last_analyze: null,
				last_autoanalyze: new Date("2026-12-21T10:00:00Z"),
			},
			42,
		);
		expect(facts.candidates).toBe(734);
		expect(facts.byStatus).toEqual({
			filled: 9000,
			canceled: 700,
			error: 30,
			open: 4,
		});
		expect(facts.stats).toEqual({
			liveTuples: 9734,
			deadTuples: 12,
			lastAnalyze: null,
			lastAutoanalyze: "2026-12-21T10:00:00.000Z",
		});
		expect(CANDIDATE_STATUSES).toContain("canceled");
	});

	it("summarises a parsed or text plan to node types, relations, indexes, rows and cost", () => {
		const expected = {
			topNode: "Limit",
			relations: ["poly_copy_trade_fills"],
			indexes: ["poly_copy_trade_fills_status_created_idx"],
			nodeTypes: ["Limit", "Sort", "Bitmap Heap Scan", "Bitmap Index Scan"],
			estimatedRows: 200,
			totalCost: 4321.5,
		};
		expect(summarizePlan({ "QUERY PLAN": planJson })).toEqual(expected);
		expect(summarizePlan({ "QUERY PLAN": JSON.stringify(planJson) })).toEqual(
			expected,
		);
		expect(summarizePlan({ "QUERY PLAN": "not json" })).toBeNull();
		expect(summarizePlan(undefined)).toBeNull();
	});
});

function makeReportDb(opts: {
	failCount?: string;
	failPlan?: string;
	failUnidentified?: string;
}): {
	db: FillsReportDb;
	statements: string[][];
} {
	const statements: string[][] = [];
	const db: FillsReportDb = {
		builder,
		async transaction(fn) {
			const tx: string[] = [];
			statements.push(tx);
			return fn({
				async execute(q) {
					const text = sqlText(q);
					tx.push(text);
					if (text.startsWith("SET")) return [];
					if (text.includes("AS unidentified")) {
						if (opts.failUnidentified) throw pgFailure(opts.failUnidentified);
						return [{ unidentified: "31000" }];
					}
					if (text.includes("AS error_prefix"))
						return [
							{
								mode: "live",
								no_order_id: true,
								proven: false,
								error_prefix: "live_order_unacknowledged",
								rows: "30000",
								size_usdc: "120000.5",
							},
						];
					if (text.includes("GROUP BY"))
						return [
							{ status: "canceled", rows: "700" },
							{ status: "filled", rows: "9000" },
						];
					if (text.includes("pg_stat_user_tables"))
						return [{ live_tuples: "9700", dead_tuples: "3" }];
					if (text.startsWith("EXPLAIN")) {
						if (opts.failPlan) throw pgFailure(opts.failPlan);
						return [{ "QUERY PLAN": planJson }];
					}
					if (text.includes("count(*)::text AS unresolved")) {
						if (opts.failCount) throw pgFailure(opts.failCount);
						return [{ unresolved: "12" }];
					}
					return [];
				},
			});
		},
	};
	return { db, statements };
}

describe("sampleFillsUnresolvedReport", () => {
	it("runs five read-only transactions, each READ ONLY first with a 5 s timeout, and explains the shared statement", async () => {
		const { db, statements } = makeReportDb({});
		const report = await sampleFillsUnresolvedReport(db);
		expect(statements).toHaveLength(5);
		for (const tx of statements) {
			expect(tx[0]).toBe("SET TRANSACTION READ ONLY");
			expect(tx[1]).toBe("SET LOCAL statement_timeout = '5s'");
		}
		expect(statements[1]?.[2]).toMatch(/^EXPLAIN \(FORMAT JSON\) \(select /i);
		expect(statements[1]?.[2]).not.toMatch(/analyze/i);
		expect(report.facts).toMatchObject({ ok: true, candidates: 700 });
		expect(report.plan).toMatchObject({
			ok: true,
			plan: { topNode: "Limit" },
		});
		expect(report.count).toMatchObject({ ok: true, unresolved: 12 });
		expect(report.unidentified).toMatchObject({
			ok: true,
			unresolvedNoOrderId: 31000,
		});
		expect(report.errorGroups).toMatchObject({
			ok: true,
			groups: [
				{
					mode: "live",
					noOrderId: true,
					proven: false,
					errorPrefix: "live_order_unacknowledged",
					rows: 30000,
					sizeUsdc: 120000.5,
				},
			],
		});
		for (const tx of statements)
			for (const text of tx)
				expect(text).not.toMatch(/\b(insert|update|delete|truncate)\b/i);
	});

	it("a 57014 in the count is a result (code only) and cannot abort the facts or the plan", async () => {
		const { db } = makeReportDb({ failCount: "57014" });
		const report = await sampleFillsUnresolvedReport(db);
		expect(report.facts.ok).toBe(true);
		expect(report.plan.ok).toBe(true);
		expect(report.count).toMatchObject({ ok: false, sqlstate: "57014" });
		expect(JSON.stringify(report.count)).not.toMatch(/Failed query|canceling/);
	});

	it("a 57014 in the unidentified count is a result and the error groups still report", async () => {
		const { db } = makeReportDb({ failUnidentified: "57014" });
		const report = await sampleFillsUnresolvedReport(db);
		expect(report.unidentified).toMatchObject({ ok: false, sqlstate: "57014" });
		expect(report.errorGroups).toMatchObject({ ok: true });
		expect(report.count).toMatchObject({ ok: true, unresolved: 12 });
	});

	it("a failed plan step reports its code and the count still runs", async () => {
		const { db } = makeReportDb({ failPlan: "42601" });
		const report = await sampleFillsUnresolvedReport(db);
		expect(report.plan).toMatchObject({ ok: false, sqlstate: "42601" });
		expect(report.count).toMatchObject({ ok: true, unresolved: 12 });
	});
});

describe("fills unresolved report job", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("first runs in a proof window, reports hourly, tags the environment, and never overlaps", async () => {
		expect(FILLS_REPORT_FIRST_RUN_DELAY_MS).toBe(75_000);
		expect(FILLS_REPORT_POLL_MS).toBe(3_600_000);
		const logger = makeLogger();
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let calls = 0;
		const base = makeReportDb({}).db;
		const db: FillsReportDb = {
			builder,
			async transaction(fn) {
				calls += 1;
				if (calls === 1) await gate;
				return base.transaction(fn);
			},
		};
		const stop = startFillsUnresolvedReportJob({
			db,
			logger: logger as never,
			deployEnvironment: "preview",
			pollMs: 1_000,
			firstRunDelayMs: 100,
		});
		expect(logger.child).toHaveBeenCalledWith(
			expect.objectContaining({ deploy_environment: "preview" }),
		);
		await vi.advanceTimersByTimeAsync(100);
		await vi.advanceTimersByTimeAsync(2_500); // overlapping intervals are skipped while the first is held
		expect(calls).toBe(1);
		release?.();
		await vi.advanceTimersByTimeAsync(1_000);
		const reports = logger.info.mock.calls.filter(
			([o]) =>
				(o as { event?: string }).event ===
				EVENT_NAMES.POLY_FILLS_UNRESOLVED_REPORT,
		);
		expect(reports.length).toBeGreaterThanOrEqual(1);
		stop();
	});
});

function reconcilerDeps(
	listOpenOrPending: () => Promise<unknown[]>,
	logger: ReturnType<typeof makeLogger>,
) {
	return {
		ledger: {
			listOpenOrPending,
			updateStatus: vi.fn(async () => {}),
			markSynced: vi.fn(async () => {}),
			markReconcileAttempted: vi.fn(async () => {}),
		},
		getOrderForTenant: vi.fn(),
		logger,
		metrics: { incr: vi.fn(), observe: vi.fn() },
		notFoundGraceMs: 1,
	} as unknown as OrderReconcilerDeps;
}

describe("order reconciler list_open diagnostics", () => {
	it("logs duration_ms and rows once per successful list", async () => {
		const logger = makeLogger();
		await runReconcileOnce(
			reconcilerDeps(async () => [], logger),
			"abcd1234",
		);
		const line = logger.info.mock.calls
			.map(([o]) => o as Record<string, unknown>)
			.find((o) => o.event === EVENT_NAMES.POLY_MIRROR_RECONCILE_LIST_OPEN);
		expect(line).toMatchObject({ tick_id: "abcd1234", rows: 0 });
		expect(typeof line?.duration_ms).toBe("number");
	});

	it("a failed list logs phase, tick_id and sqlstate (no message) then rethrows", async () => {
		const logger = makeLogger();
		const failure = pgFailure("57014");
		await expect(
			runReconcileOnce(
				reconcilerDeps(async () => {
					throw failure;
				}, logger),
				"abcd1234",
			),
		).rejects.toBe(failure);
		const line = logger.error.mock.calls
			.map(([o]) => o as Record<string, unknown>)
			.find(
				(o) => o.event === EVENT_NAMES.POLY_MIRROR_RECONCILE_LIST_OPEN_FAILED,
			);
		expect(line).toMatchObject({
			phase: "list_open",
			tick_id: "abcd1234",
			sqlstate: "57014",
		});
		expect(JSON.stringify(line)).not.toMatch(/Failed query|canceling/);
	});

	it("the tick catch keeps errorCode tick_escaped_handler and adds sqlstate, tick_id and duration_ms; the id joins the two lines", async () => {
		const logger = makeLogger();
		const handle = startOrderReconciler(
			reconcilerDeps(async () => {
				throw pgFailure("57014");
			}, logger),
		);
		await vi.waitFor(() => {
			expect(logger.error).toHaveBeenCalledTimes(2);
		});
		handle.stop();
		const lines = logger.error.mock.calls.map(
			([o]) => o as Record<string, unknown>,
		);
		const failed = lines.find(
			(o) => o.event === EVENT_NAMES.POLY_MIRROR_RECONCILE_LIST_OPEN_FAILED,
		);
		const tick = lines.find(
			(o) => o.event === EVENT_NAMES.POLY_MIRROR_RECONCILE_TICK_ERROR,
		);
		expect(tick).toMatchObject({
			errorCode: "tick_escaped_handler",
			sqlstate: "57014",
		});
		expect(typeof tick?.duration_ms).toBe("number");
		expect(tick?.tick_id).toBeTruthy();
		expect(tick?.tick_id).toBe(failed?.tick_id);
	});
});

afterEach(() => {
	vi.useRealTimers();
});
