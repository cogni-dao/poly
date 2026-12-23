// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/fills-unresolved-report.int.test`
 * Purpose: Prove the task.1791071195 stage 1 report against a real Postgres: `EXPLAIN (FORMAT JSON)` of the shared reconciler statement runs with its bound parameters
 *   (a parameterised EXPLAIN through the driver), the plan names the fills relation, and the facts and count steps run read-only.
 * Scope: DB-backed test of `sampleFillsUnresolvedReport`. Does not test the job timer or the reconciler log lines (unit).
 * Invariants:
 *   - EXPLAIN_RUNS_WITH_PARAMS: the plan step is ok and its summary names `poly_copy_trade_fills`.
 *   - ALL_STEPS_RUN: facts, plan and count each return ok on an environment with no timeouts.
 *   - READ_ONLY: the report changes no row count.
 * Side-effects: IO (database operations via testcontainers)
 * Links: work/items/task.1791071195, src/adapters/server/db/fills-unresolved-report.ts
 * @public
 */

import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import {
	type FillsReportDb,
	sampleFillsUnresolvedReport,
} from "@/adapters/server/db/fills-unresolved-report";

describe("fills unresolved report (task.1791071195)", () => {
	const db = getSeedDb();
	const reportDb = {
		builder: db,
		transaction: (fn: (tx: unknown) => Promise<unknown>) =>
			db.transaction((tx) => fn(tx)),
	} as unknown as FillsReportDb;

	const countFills = async () => {
		const rows = (await db.execute(
			sql`SELECT count(*)::text AS n FROM poly_copy_trade_fills`,
		)) as unknown as Array<{ n: string }>;
		return Number(rows[0]?.n ?? 0);
	};

	it("runs all three steps, explains the shared statement with its bound parameters, and changes nothing", async () => {
		const before = await countFills();
		const report = await sampleFillsUnresolvedReport(reportDb);
		expect(report.facts.ok).toBe(true);
		expect(report.plan.ok).toBe(true);
		expect(report.count.ok).toBe(true);
		expect(report.unidentified.ok).toBe(true);
		if (report.plan.ok) {
			expect(report.plan.plan?.relations).toContain("poly_copy_trade_fills");
			expect(report.plan.plan?.topNode.length).toBeGreaterThan(0);
		}
		if (report.facts.ok) {
			expect(report.facts.stats).not.toBeNull();
		}
		expect(await countFills()).toBe(before);
	});
});
