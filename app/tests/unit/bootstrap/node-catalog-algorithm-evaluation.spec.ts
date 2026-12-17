// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import { POLY_ALGORITHM_EVALUATION_GRAPH_NAME } from "@cogni/poly-graphs";
import { describe, expect, it } from "vitest";
import {
	POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS,
	POLY_NODE_LANGGRAPH_CATALOG,
} from "@/bootstrap/ai/node-catalog";

describe("maker review runtime catalog", () => {
	it("binds a no-tool duty to the explicit v2 purpose", () => {
		const entry =
			POLY_NODE_LANGGRAPH_CATALOG[POLY_ALGORITHM_EVALUATION_GRAPH_NAME];
		expect(entry?.graphFactory).toBeTypeOf("function");
		expect(entry?.principal).toBe("node-ai");
		expect(entry?.toolIds).toEqual([]);
		expect(POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS).toEqual([]);
		expect(entry?.duty?.purpose).toBe("poly-maker-review-v2");
		expect(entry?.duty?.serves).toContain("goal-dao-profit");
		expect(entry?.duty?.neededWhen).toContain("explicitly enables");
	});
});
