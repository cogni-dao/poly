// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5266 — the remaining production hot-path callers log the Postgres cause
 * (SQLSTATE, driver message) of a failed query, never only drizzle's
 * `Failed query: <sql>` text and never the bound parameter values.
 * Callers: decision-batch-writer (decision_flush_failed), mirror-resting-sweep
 * (sweep_tick_error), order-ledger fail-closed reads (bug.5296 too).
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Logger } from "pino";
import { describe, expect, it, vi } from "vitest";
import { startRestingSweep } from "@/bootstrap/jobs/poly-mirror-resting-sweep.job";
import { createDecisionBatchWriter } from "@/features/trading/decision-batch-writer";
import { createOrderLedger } from "@/features/trading/order-ledger";
import type { DecisionBatchRow } from "@/features/trading/order-ledger.types";

/** What drizzle throws: the SQL and values in the message, the driver error as cause. */
function drizzleFailure(): Error {
	const cause = Object.assign(
		new Error("canceling statement due to statement timeout"),
		{ name: "PostgresError", code: "57014" },
	);
	return new Error(
		'Failed query: select "client_order_id" from "poly_copy_trade_fills" where "billing_account_id" = $1\nparams: SECRET-ACCOUNT-VALUE',
		{ cause },
	);
}

function expectCause(fields: Record<string, unknown> | undefined) {
	expect(fields).toMatchObject({
		cause_code: "57014",
		cause_class: "PostgresError",
		cause_message: "canceling statement due to statement timeout",
	});
	expect(JSON.stringify(fields)).not.toContain("SECRET-ACCOUNT-VALUE");
}

function recordingLogger() {
	const calls: Array<{
		level: string;
		fields: Record<string, unknown>;
		msg: string;
	}> = [];
	const logger = {
		debug: () => {},
		info: () => {},
		warn: (fields: Record<string, unknown>, msg: string) =>
			calls.push({ level: "warn", fields, msg }),
		error: (fields: Record<string, unknown>, msg: string) =>
			calls.push({ level: "error", fields, msg }),
		child: () => logger,
	};
	return { logger, calls };
}

describe("failed DB queries log the driver cause (bug.5266)", () => {
	it("decision-batch-writer: decision_flush_failed carries the SQLSTATE and message", async () => {
		const { logger, calls } = recordingLogger();
		let fire: () => void = () => {};
		const writer = createDecisionBatchWriter({
			flush: async () => {
				throw drizzleFailure();
			},
			logger: logger as unknown as Logger,
			setTimeout: ((fn: () => void) => {
				fire = fn;
				return 1;
			}) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		const row = {
			tenant: { billing_account_id: "acct-a", created_by_user_id: "user-a" },
			mode: "live",
			decision: null,
			input_snapshot: null,
		} as unknown as DecisionBatchRow;
		const pending = writer.write(row);
		fire();
		await expect(pending).rejects.toThrow("Failed query");
		const failed = calls.find(
			(c) => c.fields.phase === "decision_flush_failed",
		);
		expectCause(failed?.fields);
	});

	it("mirror-resting-sweep: sweep_tick_error carries the SQLSTATE and message", async () => {
		vi.useFakeTimers();
		const { logger, calls } = recordingLogger();
		const stop = startRestingSweep({
			ledger: {
				findStaleOpen: vi.fn(async () => {
					throw drizzleFailure();
				}),
				markCanceled: vi.fn(),
			},
			cancelOrderFor: vi.fn(),
			logger: logger as unknown as LoggerPort,
			metrics: { incr: vi.fn(), observeDurationMs: vi.fn() },
			intervalMs: 60_000,
		} as unknown as Parameters<typeof startRestingSweep>[0]);
		await vi.advanceTimersByTimeAsync(10);
		stop();
		vi.useRealTimers();
		const tick = calls.find((c) => c.fields.phase === "sweep_tick_error");
		expectCause(tick?.fields);
	});

	it("order-ledger fail-closed reads carry the SQLSTATE and message", async () => {
		const { logger, calls } = recordingLogger();
		const failing = () => {
			throw drizzleFailure();
		};
		const tx = { execute: async () => [], select: failing };
		const appDb = {
			transaction: async (run: (t: unknown) => unknown) => run(tx),
			...tx,
		} as unknown as PostgresJsDatabase<Record<string, unknown>>;
		const unused = {} as PostgresJsDatabase<Record<string, unknown>>;
		const ledger = createOrderLedger({
			db: unused,
			readDb: unused,
			hotDb: unused,
			appDb,
			makerReadConcurrency: 1,
			logger: logger as unknown as Logger,
			resolveExecutionMode: async () => "live",
		} as unknown as Parameters<typeof createOrderLedger>[0]);
		const scoped = ledger.forTenant({
			billing_account_id: "acct-a",
			created_by_user_id: "7e0c3c2e-6a43-4f51-9d3a-0b8f3c1d2e4f",
		});
		const token = "1".repeat(60);
		await scoped.hasOpenForMarket({
			target_id: "t",
			market_id: "m",
			token_id: token,
		});
		await scoped.cumulativeIntentForMarketToken("m", token);
		for (const code of [
			"has_open_for_market_fail_closed",
			"cumulative_intent_fail_closed",
		]) {
			const hit = calls.find((c) => c.fields.errorCode === code);
			expect(hit, code).toBeDefined();
			expectCause(hit?.fields);
		}
	});
});
