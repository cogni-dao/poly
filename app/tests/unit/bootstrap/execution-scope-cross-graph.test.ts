// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/execution-scope-cross-graph`
 * Purpose: Reproduce the candidate-a failure `core__schedule_list: getExecutionScope()
 *          called outside runInScope — billing context not available` (bug.5066).
 * Scope: Two evaluated copies of the module graph — what Next/Turbopack gives the
 *        instrumentation hook (which builds the process-wide container) and the route
 *        handler (which calls runInScope). The container's schedule capability is built
 *        from copy A; the run is wrapped by copy B.
 * Invariants:
 *   - CONTEXT_CARRIERS_ARE_PROCESS_WIDE: a capability built in one graph reads the scope
 *     that another graph's `runInScope` set. Fails with a module-level
 *     AsyncLocalStorage, passes with the process-wide store.
 * Side-effects: none
 * Links: work/items/bug.5066, src/shared/util/process-singleton.ts
 * @public
 */

import { describe, expect, it, vi } from "vitest";
import type { ExecutionScope } from "@/adapters/server/ai/execution-scope";

const scope = {
	billing: { billingAccountId: "ba-1" },
	actorUserId: "00000000-0000-4000-8000-000000000001",
	llmService: {},
	usageSource: "litellm",
} as unknown as ExecutionScope;

describe("execution scope across bundle graphs", () => {
	it("a capability built in graph A reads the scope graph B's runInScope set", async () => {
		// Graph A: the instrumentation hook builds the process-wide container.
		const executionScopeA = await import("@/adapters/server/ai/execution-scope");
		const { createScheduleCapability } = await import(
			"@/bootstrap/capabilities/schedule"
		);
		const seen: string[] = [];
		const capabilityA = createScheduleCapability({
			scheduleManager: {
				listSchedules: async (userId: string) => {
					seen.push(userId);
					return [];
				},
			} as never,
			getOrCreateBillingAccountId: async () => "ba-1",
		});

		// Graph B: a fresh evaluation of the same modules — the route handler.
		vi.resetModules();
		const executionScopeB = await import("@/adapters/server/ai/execution-scope");
		expect(executionScopeB).not.toBe(executionScopeA); // really two copies

		// The request graph wraps the run; the container's tool reads the scope.
		const result = await executionScopeB.runInScope(scope, async () => {
			await Promise.resolve(); // across an async boundary, like a tool call
			return capabilityA.list();
		});

		expect(result).toEqual([]);
		expect(seen).toEqual([scope.actorUserId]);
	});
});
