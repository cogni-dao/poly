// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";

import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";

describe("safeErrorDimensions", () => {
	it("finds a nested plain-object SQLSTATE and scrubs message secrets", () => {
		const cause = {
			name: "Postgres Error!",
			message:
				"connect postgresql://alice:hunter2@db/app where id='tenant-secret' token=api-secret",
			cause: { sqlState: "23505" },
		};
		const error = Object.assign(
			new Error("request failed Bearer abc.def.ghi"),
			{
				cause,
			},
		);

		const dimensions = safeErrorDimensions(error);

		expect(dimensions.err).toBe("request failed Bearer <redacted>");
		expect(dimensions.cause_message).not.toContain("hunter2");
		expect(dimensions.cause_message).not.toContain("tenant-secret");
		expect(dimensions.cause_message).not.toContain("api-secret");
		expect(dimensions.cause_code).toBe("23505");
		expect(dimensions.cause_class).toBe("Postgres_Error_");
	});

	it("bounds labels and terminates a cyclic cause chain", () => {
		const cyclic: Record<string, unknown> = {
			name: "x".repeat(200),
			code: `bad code ${"y".repeat(200)}`,
			message: "wrapped failure",
		};
		cyclic.cause = cyclic;

		const dimensions = safeErrorDimensions({
			name: "Wrapper",
			message: "top",
			cause: cyclic,
		});

		expect(dimensions.cause_class).toHaveLength(80);
		expect(dimensions.cause_code).toHaveLength(80);
		expect(dimensions.cause_code).not.toContain(" ");
	});
	it("keeps a drizzle wrapper's SQL, drops its bound params, and names the driver cause (bug.5266)", () => {
		const wrapper = Object.assign(
			new Error(
				'Failed query: select "id" from "poly_copy_trade_fills" where "billing_account_id" = $1\nparams: 6ff6ea71-3a86-4a65-b3ed-435df1e27b0d,0x01287d53',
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

		const dimensions = safeErrorDimensions(wrapper);

		expect(dimensions.err).toContain('from "poly_copy_trade_fills"');
		expect(dimensions.err).not.toContain("6ff6ea71");
		expect(dimensions.err).not.toContain("params:");
		expect(dimensions.cause_code).toBe("57014");
		expect(dimensions.cause_class).toBe("PostgresError");
		expect(dimensions.cause_message).toBe(
			"canceling statement due to statement timeout",
		);
	});

	it("redacts a class 22 value and a connection peer address from the cause message", () => {
		const invalid = safeErrorDimensions({
			message: "Failed query: select 1",
			cause: {
				name: "PostgresError",
				code: "22P02",
				message: 'invalid input syntax for type uuid: "tenant-secret-value"',
			},
		});
		expect(invalid.cause_code).toBe("22P02");
		expect(invalid.cause_message).not.toContain("tenant-secret-value");

		const refused = safeErrorDimensions({
			message: "Failed query: select 1",
			cause: {
				code: "CONNECT_TIMEOUT",
				message: "write CONNECT_TIMEOUT 10.0.3.7:5432",
			},
		});
		expect(refused.cause_code).toBe("CONNECT_TIMEOUT");
		expect(refused.cause_message).toBe("write CONNECT_TIMEOUT <addr>");
	});
	it("keeps constraint and relation names, redacts values, scrubs dotless and IPv6 peers, and bounds huge input", () => {
		const unique = safeErrorDimensions({
			message: "Failed query: select 1",
			cause: {
				code: "23505",
				message:
					'duplicate key value violates unique constraint "uniq_open_order"',
			},
		});
		expect(unique.cause_message).toContain('"uniq_open_order"');

		const value = safeErrorDimensions({
			message: "Failed query: select 1",
			cause: {
				code: "22003",
				message: 'value "99999999999" is out of range for type integer',
			},
		});
		expect(value.cause_message).not.toContain("99999999999");

		const peers = safeErrorDimensions({
			message: "Failed query: select 1",
			cause: {
				code: "ECONNREFUSED",
				message: "connect ECONNREFUSED postgres:5432 [::1]:5432",
			},
		});
		expect(peers.cause_message).toBe("connect ECONNREFUSED <addr> <addr>");

		const started = Date.now();
		safeErrorDimensions({ message: "a.".repeat(100_000) });
		expect(Date.now() - started).toBeLessThan(500);
	});
});
