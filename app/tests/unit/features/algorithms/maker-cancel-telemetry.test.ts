// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { Database } from "@cogni/db-client";
import type { LoggerPort } from "@cogni/poly-market-provider";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import { wrapLoggerWithCancelTelemetry } from "@/bootstrap/jobs/market-maker-quote.job";
import {
	createMakerCancelTelemetryAggregator,
	createMakerQuantTelemetryStore,
	DEFAULT_CANCEL_FLUSH_DEBOUNCE_MS,
} from "@/features/algorithms/market-maker/runtime";
import { CANCEL_TIMING_EVENT } from "@/features/trading";
import { asCaller, currentCaller } from "@/shared/observability/pool-caller";

const BUILD_SHA = "a861092b274acfde84ea33c267437fff0746ce8a";
const ACCOUNT_ID = "2aa53f4c-0000-4000-8000-000000000001";

function createFakeLogger(): {
	logger: LoggerPort;
	infos: Array<{ obj: Record<string, unknown>; msg?: string | undefined }>;
} {
	const infos: Array<{
		obj: Record<string, unknown>;
		msg?: string | undefined;
	}> = [];
	const make = (bindings: Record<string, unknown>): LoggerPort => ({
		debug: vi.fn(),
		info: (obj, msg) => {
			infos.push({ obj: { ...bindings, ...obj }, msg });
		},
		warn: vi.fn(),
		error: vi.fn(),
		child: (childBindings) => make({ ...bindings, ...childBindings }),
	});
	return { logger: make({}), infos };
}

describe("wrapLoggerWithCancelTelemetry", () => {
	it("preserves nested child bindings and forwards replace/blocked/eager cancel_timing events", () => {
		const { logger, infos } = createFakeLogger();
		const recorded: Array<Record<string, unknown>> = [];
		const wrapped = wrapLoggerWithCancelTelemetry(
			logger,
			{ record: (r) => recorded.push(r) },
			{
				billing_account_id: ACCOUNT_ID,
				implementation_revision: BUILD_SHA,
			},
		);

		const sessionChild = wrapped
			.child({ algorithm_id: "poly.market-maker.two-sided" })
			.child({ session_id: "sess-1" });

		sessionChild.info(
			{
				event: CANCEL_TIMING_EVENT,
				path: "eager",
				trigger_reason: "book_change",
				still_owned: false,
				frame_to_ack_ms: 145,
			},
			"quote cancel timing",
		);

		expect(infos).toHaveLength(1);
		expect(recorded).toHaveLength(1);
		expect(recorded[0]).toMatchObject({
			event: CANCEL_TIMING_EVENT,
			billing_account_id: ACCOUNT_ID,
			implementation_revision: BUILD_SHA,
			algorithm_id: "poly.market-maker.two-sided",
			session_id: "sess-1",
			path: "eager",
			frame_to_ack_ms: 145,
		});
	});

	it("swallows sink errors without interrupting logger.info", () => {
		const { logger, infos } = createFakeLogger();
		const wrapped = wrapLoggerWithCancelTelemetry(logger, {
			record: () => {
				throw new Error("boom");
			},
		});
		expect(() =>
			wrapped.info({ event: CANCEL_TIMING_EVENT, path: "replace" }, "ok"),
		).not.toThrow();
		expect(infos).toHaveLength(1);
	});
});

describe("createMakerCancelTelemetryAggregator", () => {
	it("aggregates replace/blocked/eager samples, resets on 12:00Z rollover, and cleans up on stop", async () => {
		let nowMs = Date.parse("2026-12-15T11:50:00.000Z");
		const upserts: Array<{
			sampleCount: number;
			censoredCount: number;
			p50Ms: number | null;
			p95Ms: number | null;
			nightStartMs: number;
		}> = [];
		const refreshes: number[] = [];

		const aggregator = createMakerCancelTelemetryAggregator({
			environment: "production",
			buildSha: BUILD_SHA,
			now: () => nowMs,
			refreshIntervalMs: 0,
			store: {
				upsertCancelTelemetry: async (input) => {
					upserts.push({
						sampleCount: input.sampleCount,
						censoredCount: input.censoredCount,
						p50Ms: input.p50Ms,
						p95Ms: input.p95Ms,
						nightStartMs: input.nightStartMs,
					});
				},
				refreshCancelObservedAt: async (input) => {
					refreshes.push(input.nightStartMs);
				},
			},
		});

		for (let i = 0; i < 20; i += 1) {
			aggregator.record({
				event: CANCEL_TIMING_EVENT,
				billing_account_id: ACCOUNT_ID,
				implementation_revision: BUILD_SHA,
				path: i % 3 === 0 ? "eager" : i % 2 === 0 ? "blocked" : "replace",
				trigger_reason: "book_change",
				still_owned: i >= 18,
				frame_to_ack_ms: i >= 18 ? null : 100 + i * 10,
			});
		}
		await aggregator.flush();

		expect(upserts.length).toBeGreaterThanOrEqual(1);
		const last = upserts[upserts.length - 1];
		expect(last?.sampleCount).toBe(20);
		expect(last?.censoredCount).toBe(2);
		expect(last?.p50Ms).toBe(190);
		expect(last?.p95Ms).toBeNull();
		expect(last?.nightStartMs).toBe(Date.parse("2026-12-14T12:00:00.000Z"));

		await aggregator.refreshObservedAt(ACCOUNT_ID);
		expect(refreshes).toEqual([Date.parse("2026-12-14T12:00:00.000Z")]);

		// Advance across 12:00Z rollover: buffer resets to 1 sample.
		nowMs = Date.parse("2026-12-15T12:05:00.000Z");
		aggregator.record({
			event: CANCEL_TIMING_EVENT,
			billing_account_id: ACCOUNT_ID,
			implementation_revision: BUILD_SHA,
			path: "replace",
			trigger_reason: "book_change",
			still_owned: false,
			frame_to_ack_ms: 85,
		});
		await aggregator.flush();

		const postRollover = upserts[upserts.length - 1];
		expect(postRollover?.sampleCount).toBe(1);
		expect(postRollover?.p50Ms).toBeNull();
		expect(postRollover?.p95Ms).toBeNull();
		expect(postRollover?.nightStartMs).toBe(
			Date.parse("2026-12-15T12:00:00.000Z"),
		);

		await aggregator.stop();
	});

	it("debounces burst writes to DEFAULT_CANCEL_FLUSH_DEBOUNCE_MS, re-arms after in-flight, drains flush/stop cleanly, skips empty rollover, and preserves asCaller (bug.5378)", async () => {
		expect(DEFAULT_CANCEL_FLUSH_DEBOUNCE_MS).toBe(20_000);
		vi.useFakeTimers();
		try {
			let nowMs = Date.parse("2026-12-15T11:50:00.000Z");
			const upserts: Array<{ sampleCount: number; caller: string }> = [];
			const errors: unknown[] = [];
			let gate: (() => void) | null = null;
			let holdNext = false;
			let failNext = false;
			const upsertRaw = async (input: { sampleCount: number }) => {
				upserts.push({
					sampleCount: input.sampleCount,
					caller: currentCaller(),
				});
				if (holdNext) {
					holdNext = false;
					await new Promise<void>((resolve) => {
						gate = resolve;
					});
				}
				if (failNext) {
					failNext = false;
					throw new Error("flush_failed");
				}
			};
			const aggregator = asCaller(
				"maker-cancel-telemetry",
				createMakerCancelTelemetryAggregator,
			)({
				environment: "preview",
				buildSha: BUILD_SHA,
				now: () => nowMs,
				refreshIntervalMs: 0,
				onError: (err) => errors.push(err),
				store: {
					upsertCancelTelemetry: asCaller("maker-cancel-telemetry", upsertRaw),
					refreshCancelObservedAt: asCaller(
						"maker-cancel-telemetry",
						async () => {},
					),
				},
			});

			const emitSample = (ms: number) =>
				aggregator.record({
					event: CANCEL_TIMING_EVENT,
					billing_account_id: ACCOUNT_ID,
					implementation_revision: BUILD_SHA,
					path: "eager",
					trigger_reason: "book_change",
					still_owned: false,
					frame_to_ack_ms: ms,
				});

			for (let i = 0; i < 10; i += 1) {
				emitSample(100 + i);
			}
			expect(upserts).toHaveLength(0);

			await vi.advanceTimersByTimeAsync(DEFAULT_CANCEL_FLUSH_DEBOUNCE_MS - 1);
			expect(upserts).toHaveLength(0);

			await vi.advanceTimersByTimeAsync(1);
			expect(upserts).toEqual([
				{ sampleCount: 10, caller: "maker-cancel-telemetry" },
			]);

			// Sample recorded while flush is in flight re-arms debounce instead of looping.
			holdNext = true;
			emitSample(200);
			await vi.advanceTimersByTimeAsync(DEFAULT_CANCEL_FLUSH_DEBOUNCE_MS);
			expect(upserts).toHaveLength(2);
			emitSample(210);
			gate?.();
			await Promise.resolve();
			await Promise.resolve();
			expect(upserts).toHaveLength(2);

			// Explicit flush() drains in-flight and dirty samples immediately (Note 3).
			await aggregator.flush();
			expect(upserts).toHaveLength(3);
			expect(upserts[2]).toEqual({
				sampleCount: 12,
				caller: "maker-cancel-telemetry",
			});

			// Concurrent stop() calls drain dirty buffer exactly once and route errors to onError (Note 4).
			failNext = true;
			emitSample(220);
			await Promise.all([aggregator.stop(), aggregator.stop()]);
			expect(upserts).toHaveLength(4);
			expect(errors).toHaveLength(1);
			emitSample(230);
			await vi.advanceTimersByTimeAsync(DEFAULT_CANCEL_FLUSH_DEBOUNCE_MS * 2);
			expect(upserts).toHaveLength(4);

			// 12:00Z rollover before stop() clears buffer and skips writing a 0-sample row (Note 4).
			const rolloverAgg = createMakerCancelTelemetryAggregator({
				environment: "preview",
				buildSha: BUILD_SHA,
				now: () => nowMs,
				refreshIntervalMs: 0,
				store: {
					upsertCancelTelemetry: upsertRaw,
					refreshCancelObservedAt: async () => {},
				},
			});
			rolloverAgg.record({
				event: CANCEL_TIMING_EVENT,
				billing_account_id: ACCOUNT_ID,
				implementation_revision: BUILD_SHA,
				path: "replace",
				trigger_reason: "book_change",
				still_owned: false,
				frame_to_ack_ms: 90,
			});
			nowMs = Date.parse("2026-12-15T12:05:00.000Z");
			await rolloverAgg.stop();
			expect(upserts).toHaveLength(4);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("createMakerQuantTelemetryStore SQL disjointness & restart guard", () => {
	const dialect = new PgDialect();

	it("cancel upsert touches only cancel_* columns and guards <20 same-build same-night restarts", async () => {
		const queries: Array<{ sql: string; params: unknown[] }> = [];
		const fakeDb = {
			execute: async (q: Parameters<PgDialect["sqlToQuery"]>[0]) => {
				queries.push(dialect.sqlToQuery(q));
				return [];
			},
		} as unknown as Database;

		const store = createMakerQuantTelemetryStore(fakeDb);
		await store.upsertCancelTelemetry({
			billingAccountId: ACCOUNT_ID,
			environment: "production",
			buildSha: BUILD_SHA,
			sampleCount: 4,
			censoredCount: 0,
			p50Ms: null,
			p95Ms: null,
			observedAt: new Date("2026-12-15T14:00:00.000Z"),
			nightStartMs: Date.parse("2026-12-15T12:00:00.000Z"),
		});
		await store.upsertMarkoutBreachTelemetry({
			billingAccountId: ACCOUNT_ID,
			environment: "production",
			nightStartMs: Date.parse("2026-12-15T12:00:00.000Z"),
			buildSha: BUILD_SHA,
			reason: "adverse",
			observedAt: new Date("2026-12-15T14:05:00.000Z"),
		});

		expect(queries).toHaveLength(2);
		const cancelSql = queries[0]?.sql ?? "";
		expect(cancelSql).not.toContain("markout_breach_");
		expect(cancelSql).toContain("EXCLUDED.cancel_sample_count < $");
		expect(cancelSql).toContain("cancel_sample_count = CASE");
		expect(cancelSql).toContain("cancel_p95_ms = CASE");

		const breachSql = queries[1]?.sql ?? "";
		expect(breachSql).not.toContain("cancel_");
		expect(breachSql).toContain("markout_breach_night_start_ms");
	});
});
