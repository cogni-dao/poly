// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Feature boundary: one safe terminal record and original failures, including fallback executors. */
import type { SQL } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { hydrateCopyTargetPositions } from "@/features/wallet-analysis/server/copy-target-position-hydration-service";
import type {
	SelectorTiming,
	WithSelectorConnection,
} from "@/ports/selector-timing.port";
import { SELECTOR_TIMING_ERROR_CODES } from "@/shared/observability/events";

type Input = Parameters<typeof hydrateCopyTargetPositions>[0];

describe("hydration terminal timing", () => {
	for (const phase of [
		null,
		"acquire",
		"query",
		"validation",
		"release",
	] as const) {
		it(`emits one classified record for ${phase ?? "success"}`, async () => {
			const original = new Error("private SQL or row payload");
			const info = vi.fn();
			const logger: Input["logger"] = {
				info,
				error: vi.fn(),
				warn: vi.fn(),
				debug: vi.fn(),
				child: () => logger,
			};
			let validationError: unknown;
			const scope: WithSelectorConnection<SQL> = async (run, observe) => {
				const timing: SelectorTiming = {
					pool_wait_ms: null,
					query_ms: null,
					query_started: false,
					query_ok: false,
					failure_phase: phase,
					dependency_reason: phase ? "other" : null,
				};
				try {
					if (phase === "acquire") throw original;
					timing.pool_wait_ms = 25;
					const result = await run({
						async execute() {
							timing.query_started = true;
							timing.query_ms = 14;
							if (phase === "query") throw original;
							timing.query_ok = true;
							return phase === "validation"
								? [{ target_wallet: "invalid" }]
								: [];
						},
					});
					if (phase === "release") throw original;
					return result;
				} catch (error) {
					validationError = error;
					throw error;
				} finally {
					observe(timing);
				}
			};
			const promise = hydrateCopyTargetPositions({
				db: {} as Input["db"],
				client: {} as Input["client"],
				logger,
				withSelectorConnection: scope,
				selectionReqId: "selection-test",
			});
			if (phase === "validation") {
				await expect(promise).rejects.toThrow(
					"invalid copy-target position cohort lineage",
				);
				expect(validationError).toBeInstanceOf(Error);
			} else if (phase) await expect(promise).rejects.toBe(original);
			else
				await expect(promise).resolves.toMatchObject({ cohorts: 0, errors: 0 });
			const terminal = info.mock.calls
				.map(([value]) => value)
				.filter((value) => value.phase === "selection_timing");
			expect(terminal).toHaveLength(1);
			expect(terminal[0]).toMatchObject({
				reqId: "selection-test",
				selection_ok: !phase,
				failure_phase: phase,
				errorCode: phase ? SELECTOR_TIMING_ERROR_CODES[phase] : null,
				duration_ms: phase === "acquire" ? null : 14,
			});
			expect(JSON.stringify(terminal)).not.toContain("private SQL");
		});
	}

	it("keeps fallback measurements unavailable on success and SQL failure", async () => {
		for (const failed of [false, true]) {
			const info = vi.fn();
			const original = new Error("private fallback SQL");
			const logger: Input["logger"] = {
				info,
				error: vi.fn(),
				warn: vi.fn(),
				debug: vi.fn(),
				child: () => logger,
			};
			const db = {
				execute: async () => {
					if (failed) throw original;
					return [];
				},
			} as unknown as Input["db"];
			const promise = hydrateCopyTargetPositions({
				db,
				client: {} as Input["client"],
				logger,
			});
			if (failed) await expect(promise).rejects.toBe(original);
			else await promise;
			const terminal = info.mock.calls
				.map(([value]) => value)
				.filter((value) => value.phase === "selection_timing");
			expect(terminal).toHaveLength(1);
			expect(terminal[0]).toMatchObject({
				pool_wait_ms: null,
				query_ms: null,
				duration_ms: null,
				measurement_reason: "unsupported_executor",
				errorCode: failed ? SELECTOR_TIMING_ERROR_CODES.query : null,
			});
		}
	});
});
