// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import { timedMarketMakerRiskExposure } from "@/bootstrap/market-maker-risk-timing";
import { createAssignmentRiskReader } from "@/features/assignment-guards";
import { timeDbOnPool } from "@/features/trading/ledger-timing";

describe("maker risk ledger timing", () => {
	it("records the one two-window risk read with tenant, lane, build and app-pool timing (bug.5281)", async () => {
		const lines: Record<string, unknown>[] = [];
		const calls: Array<[Date, Date]> = [];
		const exposureWindows = timedMarketMakerRiskExposure(
			async (args) =>
				timeDbOnPool("app", async (marks) => {
					calls.push([args.since, args.night_since]);
					marks.held();
					return { night: [], total: [] };
				}),
			{
				lane: "candidate",
				billingAccountId: "account",
				implementationRevision: "build",
				emit: (fields) => lines.push(fields),
			},
		);
		const read = createAssignmentRiskReader({
			limits: {
				nightLossStopUsd: 30,
				lossBudgetUsd: 100,
				maxOpenCostUsd: 100,
				startMs: 1,
			},
			algorithmId: "maker",
			exposureWindows,
			readMarks: async () => [],
			now: () => Date.parse("2026-12-13T20:00:00Z"),
		});
		await read();
		expect(calls).toEqual([
			[new Date(1), new Date(Date.parse("2026-12-13T12:00:00Z"))],
		]);
		expect(lines).toHaveLength(1);
		for (const line of lines)
			expect(line).toMatchObject({
				event: "poly.quote_session.ledger_timing",
				op: "risk_exposure_since",
				outcome: "ok",
				lane: "candidate",
				billing_account_id: "account",
				implementation_revision: "build",
				pools: ["app"],
				app_db_wall_ms: expect.any(Number),
				app_db_wait_ms: expect.any(Number),
				app_db_exec_ms: expect.any(Number),
			});
	});

	it("records failed reads and preserves the failure", async () => {
		const lines: Record<string, unknown>[] = [];
		const read = timedMarketMakerRiskExposure(
			async () =>
				timeDbOnPool("app", async () => {
					throw new Error("unavailable");
				}),
			{
				lane: "candidate",
				billingAccountId: "account",
				implementationRevision: "build",
				emit: (fields) => lines.push(fields),
			},
		);
		await expect(
			read({ algorithm_id: "maker", since: new Date(0), night_since: new Date(0) }),
		).rejects.toThrow("unavailable");
		expect(lines).toEqual([
			expect.objectContaining({
				op: "risk_exposure_since",
				outcome: "error",
				app_db_wall_ms: expect.any(Number),
			}),
		]);
	});
});
