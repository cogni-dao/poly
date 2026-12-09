// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * The /profile table lists `node-ai` for `account:read` only while one of its graphs offers an account-kind tool.
 * The KPI reader `poly.market-delta@2` acts as `node-ai` on the owner's account, so the owner needs that switch.
 * Same derivation the node authority runs for `listMine` (`scopesByPrincipalOf(..., "account")`).
 */
import { scopesByPrincipalOf } from "@cogni/agent-grants";
import { buildRequiresById } from "@cogni/agent-grants/host";
import { describe, expect, it } from "vitest";

import { authorityToolRecords } from "@/bootstrap/agent-authority";
import { POLY_CORE_TOOL_BUNDLE } from "@/bootstrap/ai/evaluation-baseline";
import { POLY_NODE_LANGGRAPH_CATALOG } from "@/bootstrap/ai/node-catalog";

describe("node-ai account permissions on /profile", () => {
	it("offers node-ai the account:read switch", () => {
		const graphs = Object.values(POLY_NODE_LANGGRAPH_CATALOG);
		const requiresById = buildRequiresById(
			authorityToolRecords(POLY_CORE_TOOL_BUNDLE),
		);
		const account = scopesByPrincipalOf(graphs, requiresById, "account");
		expect(account["node-ai"]).toContain("account:read");
		// The node plane keeps its own table: the offer adds no node scope.
		const node = scopesByPrincipalOf(graphs, requiresById, "node");
		expect(node["node-ai"]).not.toContain("account:read");
	});
});
