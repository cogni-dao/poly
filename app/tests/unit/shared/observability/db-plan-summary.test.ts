// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/shared/observability/db-plan-summary`
 * Purpose: The plan summary keeps labels and estimates only; condition columns are opt-in (bug.5281).
 * Side-effects: none
 * Links: src/shared/observability/db-plan-summary.ts, work/items/bug.5281
 * @internal
 */

import { describe, expect, it } from "vitest";
import { summarizeDbPlan } from "@/shared/observability/db-plan-summary";

const detail = {
	Plan: {
		"Node Type": "Index Scan",
		"Relation Name": "poly_copy_trade_fills",
		"Index Name": "poly_copy_trade_fills_pnl_completeness_idx",
		"Total Cost": 42,
		"Plan Rows": 7,
		"Plan Width": 32,
		"Index Cond":
			"((billing_account_id = 'created_at'::text) AND (algorithm_id = $2))",
		Filter: "(created_at >= $3::timestamp with time zone)",
	},
};

describe("summarizeDbPlan (bug.5281)", () => {
	it("adds no condition keys unless the caller passes columns", () => {
		const node = summarizeDbPlan(detail).nodes[0] ?? {};
		expect(Object.keys(node)).toEqual([
			"node",
			"relation",
			"index",
			"cte",
			"startupCost",
			"totalCost",
			"estimatedRows",
			"estimatedWidth",
		]);
		expect(JSON.stringify(summarizeDbPlan(detail))).not.toMatch(
			/created_at|Index Cond|Filter/,
		);
	});

	it("names allowed columns per condition, never a quoted literal", () => {
		const node = summarizeDbPlan(detail, {
			conditionColumns: new Set([
				"billing_account_id",
				"algorithm_id",
				"created_at",
			]),
		}).nodes[0];
		expect(node).toMatchObject({
			node: "Index Scan",
			index: "poly_copy_trade_fills_pnl_completeness_idx",
			// 'created_at' inside the literal is dropped.
			indexCondColumns: ["algorithm_id", "billing_account_id"],
			recheckCondColumns: [],
			filterColumns: ["created_at"],
		});
	});

	it("labels a CTE only from the caller's list", () => {
		const cte = {
			Plan: { "Node Type": "CTE Scan", "CTE Name": "ranked", "Total Cost": 1 },
		};
		expect(summarizeDbPlan(cte).nodes[0]?.cte).toBeNull();
		expect(
			summarizeDbPlan(cte, { cteNames: new Set(["ranked"]) }).nodes[0]?.cte,
		).toBe("ranked");
	});
});
