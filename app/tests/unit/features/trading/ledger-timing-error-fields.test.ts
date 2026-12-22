// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";

import { timedLedgerOp } from "@/features/trading/ledger-timing";

describe("timedLedgerOp failure fields (bug.5266)", () => {
	it("a failed op's timing line carries the driver cause code and message, not only the SQL", async () => {
		const lines: Record<string, unknown>[] = [];
		const failure = Object.assign(
			new Error(
				'Failed query: select "id" from "poly_copy_trade_fills"\nparams: abc',
			),
			{
				cause: Object.assign(
					new Error("canceling statement due to statement timeout"),
					{
						name: "PostgresError",
						code: "57014",
					},
				),
			},
		);

		await expect(
			timedLedgerOp(
				"find_open_for_market",
				async () => {
					throw failure;
				},
				(fields) => lines.push(fields),
			),
		).rejects.toBe(failure);

		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatchObject({
			op: "find_open_for_market",
			outcome: "error",
			cause_code: "57014",
			cause_class: "PostgresError",
			cause_message: "canceling statement due to statement timeout",
		});
		expect(JSON.stringify(lines[0])).not.toContain("params:");
	});

	it("a successful op carries no error fields", async () => {
		const lines: Record<string, unknown>[] = [];
		await timedLedgerOp(
			"ok_op",
			async () => 1,
			(fields) => lines.push(fields),
		);
		expect(lines[0]).toMatchObject({ outcome: "ok" });
		expect(lines[0]).not.toHaveProperty("cause_code");
	});
});
