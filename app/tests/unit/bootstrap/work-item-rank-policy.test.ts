// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/work-item-rank-policy`
 * Purpose: Verify Poly's declarative `poly-goal-aligned` workItemRankPolicy IR, budget bounds, multipliers,
 *   event-registry parity, capability DTO wiring, and fail-closed boot validation (task.1791071445).
 * Scope: Pure policy checks + mocked `@/node-extensions` container boot check; no DB or network.
 * Invariants:
 *   - POLICY_BUDGET_BOUNDED: nodeCount <= 64, depth <= 16, compiled SQL length <= 16384.
 *   - MULTIPLIERS_EXACT: 1.35x Tier 1 maker KPIs, 1.20x Tier 2 velocity/research KPIs, 1.10x other moves, 1.15x P0.
 *   - INVALID_POLICY_FAILS_CLOSED_AT_BOOT: invalid policy throws `WorkItemRankPolicyError` in `getContainer()`.
 * Side-effects: restores `process.env` and container singleton in `afterEach`.
 */

import {
	compileWorkItemRankPolicy,
	DEFAULT_COMPILED_RANK_POLICY,
	DEFAULT_REQUIRED_AXES,
	RANK_POLICY_LIMITS,
	type RankPolicyExpr,
	type RankPolicyPredicate,
	toWorkItemId,
	WORK_RANK_POLICY_EVENTS,
	type WorkItem,
	WorkItemRankPolicyError,
} from "@cogni/work-items";
import { BASE_VALID_ENV } from "@tests/_fixtures/env/base-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkItemCapability } from "@/bootstrap/capabilities/work-item";
import { nodeExtensions, POLY_WORK_ITEM_RANK_POLICY } from "@/node-extensions";
import { EVENT_NAMES } from "@/shared/observability";

const ORIGINAL_ENV = process.env;

function measurePredicate(
	predicate: RankPolicyPredicate,
	depth: number,
): { nodeCount: number; maxDepth: number } {
	switch (predicate.kind) {
		case "and":
		case "or": {
			let nodeCount = 1;
			let maxDepth = depth;
			for (const child of predicate.predicates) {
				const sub = measurePredicate(child, depth + 1);
				nodeCount += sub.nodeCount;
				if (sub.maxDepth > maxDepth) maxDepth = sub.maxDepth;
			}
			return { nodeCount, maxDepth };
		}
		case "not": {
			const sub = measurePredicate(predicate.predicate, depth + 1);
			return { nodeCount: 1 + sub.nodeCount, maxDepth: sub.maxDepth };
		}
		default:
			return { nodeCount: 1, maxDepth: depth };
	}
}

function measureExpr(
	expr: RankPolicyExpr,
	depth = 1,
): { nodeCount: number; maxDepth: number } {
	switch (expr.kind) {
		case "axis":
		case "const":
			return { nodeCount: 1, maxDepth: depth };
		case "lookup": {
			const sub = measureExpr(expr.input, depth + 1);
			return { nodeCount: 1 + sub.nodeCount, maxDepth: sub.maxDepth };
		}
		case "op":
		case "minmax": {
			const left = measureExpr(expr.left, depth + 1);
			const right = measureExpr(expr.right, depth + 1);
			return {
				nodeCount: 1 + left.nodeCount + right.nodeCount,
				maxDepth: Math.max(left.maxDepth, right.maxDepth),
			};
		}
		case "when": {
			const cond = measurePredicate(expr.condition, depth + 1);
			const thenBranch = measureExpr(expr.then, depth + 1);
			const elseBranch = measureExpr(expr.else, depth + 1);
			return {
				nodeCount:
					1 + cond.nodeCount + thenBranch.nodeCount + elseBranch.nodeCount,
				maxDepth: Math.max(
					cond.maxDepth,
					thenBranch.maxDepth,
					elseBranch.maxDepth,
				),
			};
		}
	}
}

const SAMPLE_ITEM: WorkItem = {
	id: toWorkItemId("task.5999"),
	type: "task",
	title: "Rank policy sample",
	status: "needs_implement",
	priority: 2,
	labels: ["goal:goal-algo-iteration-infra"],
	specRefs: [],
	assignees: [],
	externalRefs: [],
	revision: 1,
	deployVerified: false,
	actor: "either",
	node: "poly",
	createdAt: "2026-12-30T00:00:00.000Z",
	updatedAt: "2026-12-30T00:00:00.000Z",
	scores: {
		goal: { v: 4 },
		time: { v: 3 },
		unblocks: { v: 2 },
		ease: { v: 4 },
		confidence: { v: 4 },
		agent: { v: 5 },
	},
};

describe("POLY_WORK_ITEM_RANK_POLICY", () => {
	it("compiles cleanly within IR node, depth, and SQL length budgets", () => {
		expect(nodeExtensions.workItemRankPolicy).toBe(POLY_WORK_ITEM_RANK_POLICY);
		const compiled = compileWorkItemRankPolicy(POLY_WORK_ITEM_RANK_POLICY);
		const { nodeCount, maxDepth } = measureExpr(compiled.policy.expr);
		const sql = compiled.toSql();

		expect(compiled.policy.id).toBe("poly-goal-aligned");
		expect(compiled.policy.version).toBe(1);
		expect(compiled.hash).not.toBe(DEFAULT_COMPILED_RANK_POLICY.hash);
		expect(compiled.requiredAxes).toEqual([...DEFAULT_REQUIRED_AXES]);
		expect(JSON.parse(JSON.stringify(compiled.policy))).toEqual(
			compiled.policy,
		);
		expect(nodeCount).toBeLessThanOrEqual(RANK_POLICY_LIMITS.maxNodes);
		expect(maxDepth).toBeLessThanOrEqual(RANK_POLICY_LIMITS.maxDepth);
		expect(sql.length).toBeLessThanOrEqual(RANK_POLICY_LIMITS.maxSqlChars);
		expect(sql.length).toBeGreaterThan(0);
	});

	it("applies exact bounded multipliers over the default 6-axis WSJF base", () => {
		const compiled = compileWorkItemRankPolicy(POLY_WORK_ITEM_RANK_POLICY);
		const base = DEFAULT_COMPILED_RANK_POLICY.evaluate(SAMPLE_ITEM);
		expect(base).toBeDefined();
		if (base === undefined) throw new Error("expected defined WSJF base");

		// No moves, priority 2 => 1.0x
		expect(compiled.evaluate(SAMPLE_ITEM)).toBeCloseTo(base, 10);

		// Tier 1 (North Star / failing maker KPIs) => 1.35x
		for (const metricId of [
			"maker-net-pnl-7d",
			"maker-cancel-pending-1h",
			"maker-market-net-1h",
		]) {
			expect(
				compiled.evaluate({
					...SAMPLE_ITEM,
					moves: [{ metricId, direction: "up" }],
				}),
			).toBeCloseTo(base * 1.35, 10);
		}

		// Tier 1 takes precedence over Tier 2
		expect(
			compiled.evaluate({
				...SAMPLE_ITEM,
				moves: [
					{ metricId: "ci-run-p95-7d", direction: "down" },
					{ metricId: "maker-net-pnl-7d", direction: "up" },
				],
			}),
		).toBeCloseTo(base * 1.35, 10);

		// Tier 2 (velocity / research KPIs) => 1.20x
		for (const metricId of [
			"backtest-100m-duration-s",
			"backtest-success-rate-24h",
			"ci-run-p95-7d",
			"poly-work-convergence-7d",
		]) {
			expect(
				compiled.evaluate({
					...SAMPLE_ITEM,
					moves: [{ metricId, direction: "up" }],
				}),
			).toBeCloseTo(base * 1.2, 10);
		}

		// Tier 3 (any other declared move) => 1.10x
		expect(
			compiled.evaluate({
				...SAMPLE_ITEM,
				moves: [{ metricId: "other-metric", direction: null }],
			}),
		).toBeCloseTo(base * 1.1, 10);

		// P0 boost (priority <= 0) => 1.15x; priority 1 => 1.0x
		expect(compiled.evaluate({ ...SAMPLE_ITEM, priority: 0 })).toBeCloseTo(
			base * 1.15,
			10,
		);
		expect(compiled.evaluate({ ...SAMPLE_ITEM, priority: 1 })).toBeCloseTo(
			base,
			10,
		);

		// Combined max multiplier: Tier 1 + P0 => 1.35 * 1.15 = 1.5525x
		expect(
			compiled.evaluate({
				...SAMPLE_ITEM,
				priority: 0,
				moves: [{ metricId: "maker-net-pnl-7d", direction: "up" }],
			}),
		).toBeCloseTo(base * 1.5525, 10);
	});

	it("registers WORK_RANK_POLICY_GET_SUCCESS matching @cogni/work-items", () => {
		expect(EVENT_NAMES.WORK_RANK_POLICY_GET_SUCCESS).toBe(
			WORK_RANK_POLICY_EVENTS.getSuccess,
		);
		expect(EVENT_NAMES.WORK_RANK_POLICY_GET_SUCCESS).toBe(
			"work.rank_policy.get_success",
		);
	});

	it("binds rankPolicy in createWorkItemCapability DTO mapping", async () => {
		const compiled = compileWorkItemRankPolicy(POLY_WORK_ITEM_RANK_POLICY);
		const boostedItem: WorkItem = {
			...SAMPLE_ITEM,
			priority: 0,
			moves: [{ metricId: "maker-net-pnl-7d", direction: "up" }],
		};
		const base = DEFAULT_COMPILED_RANK_POLICY.evaluate(boostedItem);
		if (base === undefined) throw new Error("expected defined WSJF base");

		const capability = createWorkItemCapability({
			workItemQuery: {
				get: vi.fn(async () => boostedItem),
				list: vi.fn(async () => ({ items: [boostedItem] })),
			} as never,
			workItemCommand: {} as never,
			rankPolicy: compiled,
		});

		const queried = await capability.query({ ids: [boostedItem.id] });
		expect(queried[0]?.rankScore).toBeCloseTo(base * 1.5525, 10);

		const read = await capability.read(boostedItem.id);
		expect(read?.rankScore).toBeCloseTo(base * 1.5525, 10);
	});
});

describe("workItemRankPolicy composition-root boot validation", {
	timeout: 30_000,
}, () => {
	beforeEach(() => {
		vi.resetModules();
		process.env = { ...ORIGINAL_ENV, ...BASE_VALID_ENV };
	});

	afterEach(async () => {
		vi.doUnmock("@/node-extensions");
		try {
			const { resetContainer } = await import("@/bootstrap/container");
			resetContainer();
		} catch {
			// Ignore if container failed to boot during invalid-policy test.
		}
		process.env = ORIGINAL_ENV;
	}, 30_000);

	it("fails closed at boot when nodeExtensions declares an invalid workItemRankPolicy", async () => {
		vi.doMock("@/node-extensions", () => ({
			nodeExtensions: {
				workItemRankPolicy: {
					id: "INVALID POLICY ID",
					version: 0,
					expr: { kind: "const", value: Number.NaN },
				},
			},
		}));

		const { getContainer } = await import("@/bootstrap/container");
		expect(() => getContainer()).toThrow(WorkItemRankPolicyError);
	});
});
