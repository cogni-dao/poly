// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Runtime composition proof for the scheduled algorithm-evaluation graph. */
import { EDO_HYPOTHESIZE_NAME, EDO_RECORD_OUTCOME_NAME } from "@cogni/ai-tools";
import {
	POLY_ACCOUNT_READ_TOOL_NAME,
	POLY_ALGORITHM_EVALUATION_GRAPH_NAME,
	POLY_FAILURE_BUG_FILE_SCOPE,
	POLY_FAILURE_BUG_FILE_TOOL_NAME,
	POLY_LANE_READ_TOOL_NAME,
} from "@cogni/poly-graphs";
import { describe, expect, it } from "vitest";

import { POLY_CORE_TOOL_BUNDLE } from "@/bootstrap/ai/evaluation-baseline";
import {
	FAILURE_BUG_TOOL_BUNDLE,
	LANE_READ_TOOL_BUNDLE,
	PRINCIPAL_TOOL_BUNDLE,
} from "@/bootstrap/ai/principal-tool-source";
import {
	POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS,
	POLY_NODE_LANGGRAPH_CATALOG,
} from "@/bootstrap/ai/node-catalog";

describe("poly algorithm-evaluation runtime catalog", () => {
	it("is executable through the node-local provider catalog", () => {
		const entry =
			POLY_NODE_LANGGRAPH_CATALOG[POLY_ALGORITHM_EVALUATION_GRAPH_NAME];
		expect(entry?.graphFactory).toBeTypeOf("function");
		expect(entry?.toolIds).toEqual(POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS);
	});

	it("resolves every allowed tool from the node bundle", () => {
		const resolvable = new Set(
			[
				...POLY_CORE_TOOL_BUNDLE,
				...PRINCIPAL_TOOL_BUNDLE,
				...LANE_READ_TOOL_BUNDLE,
				...FAILURE_BUG_TOOL_BUNDLE,
			].map(
				(tool) => tool.contract.name,
			),
		);
		expect(POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS).toContain(
			POLY_ACCOUNT_READ_TOOL_NAME,
		);
		// task.1791071166: the lane read over other lanes' public arm stamps.
		expect(POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS).toContain(
			POLY_LANE_READ_TOOL_NAME,
		);
		// task.1791071150: the failure-bug write, behind the admin lock `work:file`.
		expect(POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS).toContain(
			POLY_FAILURE_BUG_FILE_TOOL_NAME,
		);
		expect(
			POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS.every((toolId) =>
				resolvable.has(toolId),
			),
		).toBe(true);
	});

	it("grounds the program with the hub index and keeps the autoresearch duty", () => {
		const entry =
			POLY_NODE_LANGGRAPH_CATALOG[POLY_ALGORITHM_EVALUATION_GRAPH_NAME];
		expect(entry?.sourceContextRequired).toBe(true);
		expect(entry?.principal).toBe("node-ai");
		// The purpose is the stable key existing schedule rows carry; a rename orphans them.
		expect(entry?.duty?.purpose).toBe("poly-algorithm-evaluation");
		expect(entry?.duty?.serves).toContain("goal-dao-profit");
		expect(new Set(entry?.toolIds).size).toBe(entry?.toolIds.length);
	});

	it("permits only read tools plus the hypothesis and outcome writes", () => {
		const contracts = new Map(
			POLY_CORE_TOOL_BUNDLE.map((tool) => [tool.contract.name, tool.contract]),
		);
		const stateChanges = POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS.filter(
			(toolId) => contracts.get(toolId)?.effect === "state_change",
		);

		// Offered on purpose: the admin lock row for edo:write exists only while a graph offers it.
		expect(stateChanges).toEqual([
			EDO_HYPOTHESIZE_NAME,
			EDO_RECORD_OUTCOME_NAME,
		]);
		expect(POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS).not.toContain(
			"core__work_item_update",
		);
		expect(POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS).not.toContain(
			"core__poly_place_trade",
		);
		expect(POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS).not.toContain(
			"core__knowledge_write",
		);
		expect(POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS).not.toContain(
			"core__poly_account_copy_trade_orders",
		);
		expect(POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS).not.toContain(
			"core__metric_compute",
		);
		expect(POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS).toContain(
			"core__goal_progress",
		);
	});

	it("pins core__poly_failure_bug_file: a state change behind the admin node lock work:file", () => {
		const bound = FAILURE_BUG_TOOL_BUNDLE.find(
			(tool) => tool.contract.name === POLY_FAILURE_BUG_FILE_TOOL_NAME,
		);
		expect(bound?.contract.effect).toBe("state_change");
		expect(bound?.contract.requires).toMatchObject({
			scope: POLY_FAILURE_BUG_FILE_SCOPE,
			kind: "node",
			subject: "admin",
		});
		expect(POLY_FAILURE_BUG_FILE_SCOPE).toBe("work:file");
		// The only state-changing tools the graph offers: the two EDO writes and this one.
		const all = [
			...POLY_CORE_TOOL_BUNDLE,
			...PRINCIPAL_TOOL_BUNDLE,
			...LANE_READ_TOOL_BUNDLE,
			...FAILURE_BUG_TOOL_BUNDLE,
		];
		const writes = POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS.filter(
			(toolId) =>
				all.find((tool) => tool.contract.name === toolId)?.contract.effect ===
				"state_change",
		);
		expect(writes).toEqual([
			EDO_HYPOTHESIZE_NAME,
			EDO_RECORD_OUTCOME_NAME,
			POLY_FAILURE_BUG_FILE_TOOL_NAME,
		]);
	});
});
