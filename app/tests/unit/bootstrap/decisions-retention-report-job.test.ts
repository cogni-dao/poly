// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for the decision-retention dry run (task.1791071201): the pure shaping, the
 * every-environment-is-dry-run mode map, the statements (SELECT only, literals inlined for the
 * partial index) and the leader job (hourly, index-or-skip, failure never crashes).
 */

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DECISIONS_MAKER_ALGORITHM_ID,
	type DecisionsReportDb,
	decisionsRetentionModeFor,
	ELIGIBLE_SAMPLE_ROWS,
	MAKER_SKIPPED_RETENTION_DAYS,
	sampleDecisionsRetentionReport,
	shapeComposition,
	shapeEligible,
} from "@/adapters/server/db/decisions-retention-report";
import {
	DECISIONS_REPORT_FIRST_RUN_DELAY_MS,
	DECISIONS_REPORT_POLL_MS,
	startDecisionsRetentionReportJob,
} from "@/bootstrap/jobs/decisions-retention-report.job";
import { EVENT_NAMES } from "@/shared/observability/events";

const dialect = new PgDialect();
const sqlText = (q: SQL): string => dialect.sqlToQuery(q).sql;

type Rows = Record<string, unknown>[];

function makeDb(opts: {
	composition?: Rows;
	indexReady?: boolean;
	eligible?: Rows;
	fail?: Error;
}): { db: DecisionsReportDb; statements: string[] } {
	const statements: string[] = [];
	const db: DecisionsReportDb = {
		async transaction(fn) {
			if (opts.fail) throw opts.fail;
			return fn({
				async execute(q) {
					const text = sqlText(q);
					statements.push(text);
					if (text.includes("GROUP BY")) return opts.composition ?? [];
					if (text.includes("pg_index"))
						return { rows: [{ ready: opts.indexReady ?? true }] };
					if (text.includes("WITH candidates")) return opts.eligible ?? [];
					return [];
				},
			});
		},
	};
	return { db, statements };
}

function makeLogger() {
	const logger = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		child: vi.fn(),
	};
	logger.child.mockReturnValue(logger);
	return logger;
}

describe("shapeComposition / shapeEligible (pure)", () => {
	it("coerces text counts, names a missing algorithm legacy, drops an outcome-less row", () => {
		expect(
			shapeComposition([
				{
					algorithm: "poly.market-maker.two-sided",
					outcome: "skipped",
					rows: "670",
					intent_bytes: "4690000",
					receipt_bytes: "0",
				},
				{ algorithm: null, outcome: "placed", rows: "3" },
				{ algorithm: "x", outcome: "", rows: "9" },
			]),
		).toEqual([
			{
				algorithm: "poly.market-maker.two-sided",
				outcome: "skipped",
				rows: 670,
				intentBytes: 4690000,
				receiptBytes: 0,
			},
			{
				algorithm: "legacy",
				outcome: "placed",
				rows: 3,
				intentBytes: 0,
				receiptBytes: 0,
			},
		]);
	});

	it("reads an absent eligible row as an empty, uncapped sample and flags a capped one", () => {
		expect(shapeEligible(undefined)).toEqual({
			sampled: 0,
			eligible: 0,
			eligibleIntentBytes: 0,
			keptSnapshotExists: 0,
			keptNewestBudgetRow: 0,
			capped: false,
		});
		expect(
			shapeEligible({
				sampled: String(ELIGIBLE_SAMPLE_ROWS),
				eligible: "19990",
				eligible_intent_bytes: "123",
				kept_snapshot_exists: "9",
				kept_newest_budget_row: "1",
			}),
		).toMatchObject({ capped: true, eligible: 19990, keptSnapshotExists: 9 });
	});
});

describe("decisionsRetentionModeFor", () => {
	it("is a dry run in every environment, including production and unknown", () => {
		for (const env of [
			"candidate-a",
			"preview",
			"production",
			"",
			undefined,
			"anything",
		]) {
			expect(decisionsRetentionModeFor(env)).toBe("dry_run");
		}
	});
});

describe("sampleDecisionsRetentionReport", () => {
	it("runs SELECT statements only, under a 5 s timeout, with the partial-index predicate literals inlined", async () => {
		const { db, statements } = makeDb({});
		const report = await sampleDecisionsRetentionReport(db, "production");
		expect(report.mode).toBe("dry_run");
		expect(report.retentionDays).toBe(MAKER_SKIPPED_RETENTION_DAYS);
		expect(statements[0]).toContain("READ ONLY");
		expect(statements[1]).toContain("statement_timeout = '5s'");
		for (const text of statements.slice(2)) {
			expect(text.trimStart().toUpperCase()).toMatch(/^(SELECT|WITH)/);
			expect(text).not.toMatch(/\b(DELETE|UPDATE|INSERT)\b/i);
		}
		const eligible = statements.find((t) => t.includes("WITH candidates"));
		expect(eligible).toContain("d.outcome = 'skipped'");
		expect(eligible).toContain(
			`d.algorithm_id = '${DECISIONS_MAKER_ALGORITHM_ID}'`,
		);
		expect(eligible).toContain(
			`interval '${MAKER_SKIPPED_RETENTION_DAYS} days'`,
		);
		expect(eligible).toContain(`LIMIT ${ELIGIBLE_SAMPLE_ROWS}`);
	});

	it("does not read the eligible sample when the partial index is not ready", async () => {
		const { db, statements } = makeDb({ indexReady: false });
		const report = await sampleDecisionsRetentionReport(db, "preview");
		expect(report.indexReady).toBe(false);
		expect(report.eligible).toBeNull();
		expect(statements.some((t) => t.includes("WITH candidates"))).toBe(false);
	});
});

describe("startDecisionsRetentionReportJob", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("logs the dry-run report after the first delay, then hourly, and stops", async () => {
		const { db } = makeDb({
			composition: [
				{ algorithm: "a", outcome: "placed", rows: "2", intent_bytes: "10" },
			],
			eligible: [{ sampled: "5", eligible: "4" }],
		});
		const logger = makeLogger();
		const stop = startDecisionsRetentionReportJob({
			db,
			logger: logger as never,
			deployEnvironment: "production",
		});
		expect(logger.info).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(DECISIONS_REPORT_FIRST_RUN_DELAY_MS);
		const reports = () =>
			logger.info.mock.calls.filter(
				(c) => c[0]?.event === EVENT_NAMES.POLY_DB_RETENTION_DECISIONS_REPORT,
			);
		expect(reports()).toHaveLength(1);
		expect(reports()[0]?.[0]).toMatchObject({
			mode: "dry_run",
			index_ready: true,
			eligible: { sampled: 5, eligible: 4 },
		});
		await vi.advanceTimersByTimeAsync(DECISIONS_REPORT_POLL_MS);
		expect(reports()).toHaveLength(2);
		stop();
		await vi.advanceTimersByTimeAsync(DECISIONS_REPORT_POLL_MS * 2);
		expect(reports()).toHaveLength(2);
	});

	it("never overlaps: a report still running when the next interval fires is skipped", async () => {
		let calls = 0;
		const db: DecisionsReportDb = {
			transaction() {
				calls += 1;
				return new Promise(() => {});
			},
		};
		const logger = makeLogger();
		const stop = startDecisionsRetentionReportJob({
			db,
			logger: logger as never,
			deployEnvironment: "production",
		});
		await vi.advanceTimersByTimeAsync(DECISIONS_REPORT_FIRST_RUN_DELAY_MS);
		await vi.advanceTimersByTimeAsync(DECISIONS_REPORT_POLL_MS * 3);
		expect(calls).toBe(1);
		stop();
	});

	it("warns poly.db_retention.skipped and reads no eligible rows when the index is missing", async () => {
		const { db } = makeDb({ indexReady: false });
		const logger = makeLogger();
		const stop = startDecisionsRetentionReportJob({
			db,
			logger: logger as never,
			deployEnvironment: "preview",
		});
		await vi.advanceTimersByTimeAsync(DECISIONS_REPORT_FIRST_RUN_DELAY_MS);
		expect(
			logger.warn.mock.calls.some(
				(c) => c[0]?.event === EVENT_NAMES.POLY_DB_RETENTION_SKIPPED,
			),
		).toBe(true);
		stop();
	});

	it("logs poly.db_retention.failed with an error code and keeps ticking when the read fails", async () => {
		const error = Object.assign(new Error("canceling statement"), {
			code: "57014",
		});
		const { db } = makeDb({ fail: error });
		const logger = makeLogger();
		const stop = startDecisionsRetentionReportJob({
			db,
			logger: logger as never,
			deployEnvironment: "production",
		});
		await vi.advanceTimersByTimeAsync(DECISIONS_REPORT_FIRST_RUN_DELAY_MS);
		await vi.advanceTimersByTimeAsync(DECISIONS_REPORT_POLL_MS);
		const failed = logger.warn.mock.calls.filter(
			(c) => c[0]?.event === EVENT_NAMES.POLY_DB_RETENTION_FAILED,
		);
		expect(failed).toHaveLength(2);
		expect(JSON.stringify(failed[0]?.[0])).not.toContain("canceling statement");
		stop();
	});
});
