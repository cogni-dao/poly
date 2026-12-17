// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@bootstrap/container`
 * Purpose: Unit tests for dependency injection container adapter wiring.
 * Scope: Tests LiteLlmAdapter is always wired regardless of APP_ENV; stateless container behavior; strict env validation. Does NOT test adapter implementations.
 * Invariants: Module cache reset between tests; clean env state; container wiring matches expected adapter types.
 * Side-effects: process.env
 * Notes: Uses vi.resetModules() to force fresh imports. LLM always wires LiteLlmAdapter (test stacks use mock-openai-api backend).
 * Links: src/bootstrap/container.ts
 * @public
 */

import {
	BASE_VALID_ENV,
	PRODUCTION_VALID_ENV,
} from "@tests/_fixtures/env/base-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_ENV = process.env;

// Container DI tests use vi.resetModules() + dynamic imports which are slow
// in sandboxed/CI environments. Use generous timeout to prevent flaky failures.
describe("bootstrap container DI wiring", { timeout: 30_000 }, () => {
	beforeEach(() => {
		vi.resetModules(); // ensure fresh module evaluation
		process.env = { ...ORIGINAL_ENV }; // clean env copy
		delete process.env.AUTH_SECRET;
	});

	afterEach(async () => {
		// Reset singleton container after each test
		const { resetContainer } = await import("@/bootstrap/container");
		resetContainer();
		process.env = ORIGINAL_ENV; // restore
	}, 30_000);

	describe("getContainer adapter selection", () => {
		it("wires LiteLlmAdapter when APP_ENV=test", async () => {
			Object.assign(process.env, BASE_VALID_ENV);

			const { getContainer } = await import("@/bootstrap/container");
			const { LiteLlmAdapter } = await import("@/adapters/server");

			const container = getContainer();

			expect(container.llmService).toBeInstanceOf(LiteLlmAdapter);
			expect(container.clock).toBeDefined();
			expect(container.log).toBeDefined();
		}, 30_000);

		it("wires LiteLlmAdapter when APP_ENV=production", async () => {
			Object.assign(process.env, {
				...PRODUCTION_VALID_ENV,
				POSTGRES_DB: "prod_db",
				LITELLM_MASTER_KEY: "prod-key",
			});

			const { getContainer } = await import("@/bootstrap/container");
			const { LiteLlmAdapter } = await import("@/adapters/server");

			const container = getContainer();

			expect(container.llmService).toBeInstanceOf(LiteLlmAdapter);
			expect(container.clock).toBeDefined();
			expect(container.log).toBeDefined();
		}, 30_000);

		it("wires LiteLlmAdapter in development mode with APP_ENV=production", async () => {
			Object.assign(process.env, {
				...PRODUCTION_VALID_ENV,
				POSTGRES_DB: "dev_db",
				LITELLM_MASTER_KEY: "dev-key",
			});

			const { getContainer } = await import("@/bootstrap/container");
			const { LiteLlmAdapter } = await import("@/adapters/server");

			const container = getContainer();

			expect(container.llmService).toBeInstanceOf(LiteLlmAdapter);
			expect(container.log).toBeDefined();
		}, 30_000);
	});

	describe("container behavior", () => {
		beforeEach(() => {
			// Set minimal valid env for these tests
			Object.assign(process.env, BASE_VALID_ENV);
		});

		it("returns same container instance (singleton)", async () => {
			const { getContainer } = await import("@/bootstrap/container");

			const container1 = getContainer();
			const container2 = getContainer();

			// Should be the same singleton instance
			expect(container1).toBe(container2);
			expect(container1.llmService).toBe(container2.llmService);
			expect(container1.clock).toBe(container2.clock);
			expect(container1.log).toBe(container2.log);
		});

		it("resolveAiAdapterDeps uses singleton container", async () => {
			const { getContainer, resolveAiAdapterDeps } = await import(
				"@/bootstrap/container"
			);

			const container = getContainer();
			const aiDeps = resolveAiAdapterDeps();

			// Should reference the same singleton instances
			expect(container.llmService).toBe(aiDeps.llmService);
			expect(container.clock).toBe(aiDeps.clock);
			expect(container.aiTelemetry).toBe(aiDeps.aiTelemetry);
		});

		it("provides all required container dependencies", async () => {
			const { getContainer } = await import("@/bootstrap/container");

			const container = getContainer();

			expect(container).toHaveProperty("log");
			expect(container).toHaveProperty("llmService");
			expect(container).toHaveProperty("clock");
			expect(container.llmService.completionStream).toBeTypeOf("function");
		});
	});
	it("registers one server close promise and waits for the signal drain", async () => {
		const { installJobShutdown, awaitJobsOnServerClose } = await import(
			"@/bootstrap/jobs-shutdown"
		);
		const existing = new Set(process.listeners("SIGTERM"));
		let finish!: () => void;
		const stop = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		);
		installJobShutdown(stop);
		const after = vi.fn((_work: Promise<void>) => {});
		awaitJobsOnServerClose(after);
		awaitJobsOnServerClose(after);
		expect(after).toHaveBeenCalledOnce();
		const onSignal = process
			.listeners("SIGTERM")
			.find((handler) => !existing.has(handler));
		if (!onSignal) throw new Error("shutdown listener missing");
		onSignal("SIGTERM");
		expect(stop).toHaveBeenCalledOnce();
		const closing = after.mock.calls[0]?.[0];
		expect(await Promise.race([closing, Promise.resolve("pending")])).toBe(
			"pending",
		);
		finish();
		await closing;
	});
	it.each(["reject", "timeout"] as const)(
		"propagates %s from maker persistence through the bounded leader drain",
		async (failure) => {
			Object.assign(process.env, BASE_VALID_ENV);
			const { signalWriterStopsAndDrain } = await import(
				"@/bootstrap/container"
			);
			const { startJobLeaderElector } = await import(
				"@/bootstrap/jobs/job-leader-elector"
			);
			const { startMakerControlRuntime } = await import(
				"@/features/algorithms/market-maker/runtime"
			);
			vi.useFakeTimers();
			try {
				const row = {
					billingAccountId: "acct",
					environment: "production",
					algorithmId: "poly.market-maker.two-sided",
					desiredEnabled: true,
					revision: 7,
					config: {},
					riskStart: new Date(0),
					updatedAt: new Date(0),
				};
				const warn = vi.fn();
				const info = vi.fn();
				const error = vi.fn();
				const dispose = vi.fn(async () => {});
				const retire = vi.fn();
				let finish!: () => void;
				const delayed = new Promise<void>((resolve) => {
					finish = resolve;
				});
				const persist = vi.fn(async () => {
					if (failure === "reject")
						throw new Error("maker_halt_persist_unconfirmed");
					await delayed;
				});
				const runtime = startMakerControlRuntime({
					environment: "production",
					leaderEpoch: 1,
					buildSha: "sha",
					current: () => true,
					emit: vi.fn(),
					store: {
						listMakerControls: async () => [row],
						setObservation: vi.fn(),
					},
					ledger: { listMakerRecoveryPage: async () => [] } as never,
					executor: vi.fn(),
				});
				const elector = startJobLeaderElector({
					logger: { warn, info, error },
					instanceId: "old",
					stopDrainTimeoutMs: 7500,
					createSession: async () => ({
						tryAcquire: async () => true,
						dispose,
					}),
					startJobs: () =>
						runtime.setObserver(async () => ({
							enable: vi.fn(async () => {}),
							disable: vi.fn(),
							stop: persist,
						})),
					stopJobs: () =>
						signalWriterStopsAndDrain(
							[
								async (signal) => {
									await runtime.stop("handover");
									signal.throwIfAborted();
									retire();
								},
							],
							() => {},
						),
				});
				await vi.advanceTimersByTimeAsync(1);
				expect(runtime.capture("acct")).not.toBeNull();
				const result = expect(elector.stop()).rejects.toThrow(
					failure === "reject"
						? "maker_halt_persist_unconfirmed"
						: "maker_handover_timeout",
				);
				await vi.advanceTimersByTimeAsync(5001);
				await result;
				expect(persist).toHaveBeenCalledWith("handover");
				expect(dispose).toHaveBeenCalledOnce();
				expect(error).toHaveBeenCalledWith(
					expect.objectContaining({ event: "jobs.leader_stop_jobs_failed" }),
					expect.any(String),
				);
				expect(info).not.toHaveBeenCalledWith(
					expect.objectContaining({ event: "jobs.leader_released" }),
					expect.any(String),
				);
				finish();
				await vi.advanceTimersByTimeAsync(1);
				expect(retire).not.toHaveBeenCalled();
				const observe = vi.fn();
				const boot = vi.fn();
				const successor = startMakerControlRuntime({
					environment: "production",
					leaderEpoch: 1,
					buildSha: "new",
					current: () => true,
					emit: vi.fn(),
					store: {
						listMakerControls: async () => [
							{ ...row, handoverUnconfirmed: true },
						],
						setObservation: observe,
					},
					ledger: { listMakerRecoveryPage: async () => [] } as never,
					executor: vi.fn(),
				});
				successor.setObserver(boot);
				await vi.advanceTimersByTimeAsync(1001);
				expect(successor.capture("acct")).toBeNull();
				expect(boot).not.toHaveBeenCalled();
				expect(observe).toHaveBeenCalledWith(
					expect.anything(),
					expect.objectContaining({ stopStatus: "UNCONFIRMED" }),
				);
				await successor.stop("handover");
			} finally {
				vi.useRealTimers();
			}
		},
	);
	it("signals all writers before waiting for a maker drain", async () => {
		Object.assign(process.env, BASE_VALID_ENV);
		const { signalWriterStopsAndDrain } = await import("@/bootstrap/container");
		const events: string[] = [];
		let finishDrain!: () => void;
		const pending = new Promise<void>((resolve) => {
			finishDrain = resolve;
		});
		const stopped = signalWriterStopsAndDrain(
			[
				() => {
					events.push("maker");
					return pending;
				},
				() => {
					events.push("throws");
					throw new Error("stop failed");
				},
				() => {
					events.push("other maker");
					return Promise.resolve();
				},
			],
			() => {
				events.push("other writers and redeem");
			},
		);
		let drained = false;
		const outcome = stopped.catch((error: Error) => {
			expect(error.message).toBe("stop failed");
			drained = true;
		});
		expect(events).toEqual([
			"maker",
			"throws",
			"other maker",
			"other writers and redeem",
		]);
		await Promise.resolve();
		expect(drained).toBe(false);
		finishDrain();
		await outcome;
		expect(drained).toBe(true);
	});
});
