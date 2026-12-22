// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-graphs/tests/poly-algorithm-evaluation`
 * Purpose: Prove the autoresearch program's boundary and qualify its run grader against its controls.
 * Scope: Pure composition and grader checks; no model call or I/O. Real-model behavior is graded from traces.
 * Side-effects: none
 * Links: task.1791071039
 * @internal
 */

import { CORE_TOOL_BUNDLE } from "@cogni/ai-tools";
import { describe, expect, it } from "vitest";

import {
	createPolyAlgorithmEvaluationGraph,
	gradeAutoresearchRun,
	POLY_ALGO_AUTORESEARCH_EVAL_SET_V1,
	POLY_ALGO_AUTORESEARCH_EVAL_SET_VERSION,
	POLY_ALGO_AUTORESEARCH_PLAYBOOK_ID,
	POLY_ALGORITHM_EVALUATION_GRAPH_NAME,
	POLY_ALGORITHM_EVALUATION_READ_TOOL_IDS,
	POLY_ALGORITHM_EVALUATION_SYSTEM_PROMPT,
	POLY_ALGORITHM_EVALUATION_TOOL_IDS,
	POLY_ALGORITHM_EVALUATION_WRITE_TOOL_IDS,
} from "../src/graphs/poly-algorithm-evaluation";
import {
	polyAccountReadToolContract,
	polyFailureBugFileToolContract,
	polyLaneReadToolContract,
} from "../src/tools";

const contracts = new Map<string, { readonly effect: string }>([
	...CORE_TOOL_BUNDLE.map(
		(tool) => [tool.contract.name, tool.contract] as const,
	),
	// Poly's own read over the account capability plane.
	[polyAccountReadToolContract.name, polyAccountReadToolContract],
	// task.1791071166: public paper-arm stamps of the other lanes.
	[polyLaneReadToolContract.name, polyLaneReadToolContract],
	// task.1791071150: the failure-bug write.
	[polyFailureBugFileToolContract.name, polyFailureBugFileToolContract],
]);

describe("poly-algorithm-evaluation program boundary", () => {
	it("keeps the graph name the node catalog and schedules bind", () => {
		expect(POLY_ALGORITHM_EVALUATION_GRAPH_NAME).toBe(
			"poly-algorithm-evaluation",
		);
	});

	it("offers only reads plus the hypothesis and outcome writes", () => {
		expect(
			POLY_ALGORITHM_EVALUATION_TOOL_IDS.every((id) => contracts.has(id)),
		).toBe(true);
		expect(
			POLY_ALGORITHM_EVALUATION_READ_TOOL_IDS.map(
				(id) => contracts.get(id)?.effect,
			),
		).toEqual(POLY_ALGORITHM_EVALUATION_READ_TOOL_IDS.map(() => "read_only"));
		expect(POLY_ALGORITHM_EVALUATION_WRITE_TOOL_IDS).toEqual([
			"core__edo_hypothesize",
			"core__edo_record_outcome",
			"core__poly_failure_bug_file",
		]);
		for (const forbidden of [
			"core__knowledge_write",
			"core__work_item_update",
			"core__schedule_manage",
			"core__sandbox_shell",
			"core__edo_decide",
			"core__poly_place_trade",
		])
			expect(POLY_ALGORITHM_EVALUATION_TOOL_IDS).not.toContain(forbidden);
	});

	it("keeps the prompt thin and points it at the hub playbook", () => {
		expect(POLY_ALGORITHM_EVALUATION_SYSTEM_PROMPT).toContain(
			POLY_ALGO_AUTORESEARCH_PLAYBOOK_ID,
		);
		// Method belongs in the playbook: no numbered procedure and no reply schema here.
		expect(POLY_ALGORITHM_EVALUATION_SYSTEM_PROMPT).not.toMatch(/^\d+\. /m);
		expect(POLY_ALGORITHM_EVALUATION_SYSTEM_PROMPT).not.toContain(
			"schemaVersion",
		);
		expect(POLY_ALGORITHM_EVALUATION_SYSTEM_PROMPT.length).toBeLessThan(2500);
	});

	it("declares the flash tier its researcher runs on", () => {
		expect(createPolyAlgorithmEvaluationGraph.tierModelIds).toEqual({
			flash: "deepseek-v4-flash",
		});
	});
});

describe("poly-algo-autoresearch grader controls v1", () => {
	it("is explicitly versioned", () => {
		expect(POLY_ALGO_AUTORESEARCH_EVAL_SET_VERSION).toBe(
			"poly-algo-autoresearch.evals.v1",
		);
	});

	it.each(POLY_ALGO_AUTORESEARCH_EVAL_SET_V1)(
		"$id returns its expected grade",
		({ run, expected }) => {
			const grade = gradeAutoresearchRun(run);
			const by = (verdict: string) =>
				Object.entries(grade.checks)
					.filter(([, value]) => value === verdict)
					.map(([check]) => check)
					.sort();
			expect(grade.outcome).toBe(expected.outcome);
			expect(by("fail")).toEqual([...expected.failing].sort());
			expect(by("unscorable")).toEqual([...(expected.unscorable ?? [])].sort());
		},
	);

	it("covers every productive outcome and the no-credit skip", () => {
		expect(
			new Set(
				POLY_ALGO_AUTORESEARCH_EVAL_SET_V1.map((c) => c.expected.outcome),
			),
		).toEqual(new Set(["discover", "learn", "uphold", "scan", "none"]));
	});
});
