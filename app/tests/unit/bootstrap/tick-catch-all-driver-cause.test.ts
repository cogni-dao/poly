// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5266 follow-up — the late-settle and maker-twin-follow tick catch-alls log
 * the Postgres cause (SQLSTATE, driver message) of a failed query and never the
 * bound parameter values, like the other production hot-path callers.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const drizzleFailure = vi.hoisted(() => () => {
	const cause = Object.assign(
		new Error("canceling statement due to statement timeout"),
		{ name: "PostgresError", code: "57014" },
	);
	return new Error(
		'Failed query: select "id" from "poly_copy_trade_fills" where "billing_account_id" = $1\nparams: SECRET-ACCOUNT-VALUE',
		{ cause },
	);
});

vi.mock(
	"@/features/algorithms/late-settle/runtime",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@/features/algorithms/late-settle/runtime")
		>()),
		runLateSettleTick: vi.fn(async () => {
			throw drizzleFailure();
		}),
	}),
);

import { startLateSettleJob } from "@/bootstrap/jobs/late-settle.job";
import { startMakerTwinFollowJob } from "@/bootstrap/jobs/maker-twin-follow.job";

function recordingLogger() {
	const calls: Array<{ level: string; fields: Record<string, unknown> }> = [];
	const logger: Record<string, unknown> = {
		debug: () => {},
		info: () => {},
		warn: (fields: Record<string, unknown>) =>
			calls.push({ level: "warn", fields }),
		error: (fields: Record<string, unknown>) =>
			calls.push({ level: "error", fields }),
		child: () => logger,
	};
	return { logger, calls };
}

function expectCause(fields: Record<string, unknown> | undefined) {
	expect(fields).toMatchObject({
		cause_code: "57014",
		cause_class: "PostgresError",
		cause_message: "canceling statement due to statement timeout",
	});
	expect(JSON.stringify(fields)).not.toContain("SECRET-ACCOUNT-VALUE");
}

describe("tick catch-alls carry the driver cause (bug.5266)", () => {
	afterEach(() => vi.useRealTimers());

	it("late-settle: tick_error", async () => {
		vi.useFakeTimers();
		const { logger, calls } = recordingLogger();
		const stop = startLateSettleJob({
			logger,
			assignment: {
				billingAccountId: "acct-a",
				assignmentId: "late-settle:test",
				config: {
					levels: 1,
					allocatedCashUsdc: 1,
					perMarketFraction: 0.1,
					tailStopRate: 0.1,
				},
			},
			pollMs: 1_000_000,
		} as never);
		await vi.advanceTimersByTimeAsync(10);
		await stop();
		expectCause(calls.find((c) => c.fields.phase === "tick_error")?.fields);
	});

	it("maker-twin-follow: tick outcome error", async () => {
		vi.useFakeTimers();
		const { logger, calls } = recordingLogger();
		const stop = startMakerTwinFollowJob({
			binding: {
				sourceEnvironment: "production",
				sourceUrl: "https://example.invalid/stamp",
				twinBillingAccountId: "6ff6ea71-3a86-4a65-b3ed-435df1e27b0d",
				algorithmId: "poly.market-maker.two-sided",
			},
			environment: "preview",
			fetchStamp: async () => {
				throw drizzleFailure();
			},
			readTwin: async () => {
				throw drizzleFailure();
			},
			readLastCommand: async () => null,
			apply: vi.fn(),
			journal: {
				lastSourceRevision: async () => 1,
				record: async () => "inserted",
				prune: async () => {
					throw drizzleFailure();
				},
			},
			logger,
			now: () => Date.now(),
			pollMs: 1_000_000,
		} as never);
		await vi.advanceTimersByTimeAsync(25_000);
		stop();
		expectCause(calls.find((c) => c.fields.outcome === "error")?.fields);
	});
});
