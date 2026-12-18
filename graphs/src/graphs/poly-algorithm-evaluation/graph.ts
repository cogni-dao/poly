// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-graphs/graphs/poly-algorithm-evaluation/graph`
 * Purpose: Algorithm autoresearch program: a reasoning parent with one fast researcher child on the shared Cogni harness.
 * Scope: Pure factory. Does not read env, pick the run model or bind tools; the node catalog and host do.
 * Invariants:
 *   - PROGRAM_ON_SHARED_HARNESS: built with createCogniProgram, never a bespoke loop.
 *   - PARENT_JUDGES_CHILD_READS: the parent runs on the model the run selected; the child runs on the flash tier with read-only tools.
 *   - NO_HOST_SCRIPT: no step sequence, call cap or output schema is enforced here; the harness bounds delegation.
 * Side-effects: none
 * Links: task.1791071039, https://node-template.cognidao.org/knowledge/agent-development,
 *   https://node-template.cognidao.org/knowledge/cogni-harness-design
 * @public
 */

import {
	type CreateReactAgentGraphOptions,
	cogniProfile,
	createCogniProgram,
} from "@cogni/shared-langgraph-graphs/graphs";

import {
	POLY_ALGO_AUTORESEARCH_RESEARCHER_DESCRIPTION,
	POLY_ALGO_AUTORESEARCH_RESEARCHER_ID,
	POLY_ALGO_AUTORESEARCH_RESEARCHER_PROMPT,
	POLY_ALGO_AUTORESEARCH_SKILL_DOMAINS,
	POLY_ALGORITHM_EVALUATION_SYSTEM_PROMPT,
} from "./prompts";
import { POLY_ALGORITHM_EVALUATION_WRITE_TOOL_IDS } from "./tools";

export const POLY_ALGORITHM_EVALUATION_GRAPH_NAME =
	"poly-algorithm-evaluation" as const;

// The public alias keeps the compiled program type across declaration emit; plain
// inference leaks a private bundled declaration (TS2742).
type AutoresearchProgram = ReturnType<typeof createCogniProgram>;

/** Guides the program may load on demand: the algorithm, strategy and account-use shelves. */
function skillIds(opts: CreateReactAgentGraphOptions): string[] {
	const shelves: readonly string[] = POLY_ALGO_AUTORESEARCH_SKILL_DOMAINS;
	return (opts.sourceContext?.governingIndex ?? [])
		.filter((entry) => shelves.includes(entry.domain))
		.map((entry) => entry.id);
}

export function createPolyAlgorithmEvaluationGraph(
	opts: CreateReactAgentGraphOptions,
): AutoresearchProgram {
	const offered = opts.tools.map((tool) => tool.name);
	const writes: readonly string[] = POLY_ALGORITHM_EVALUATION_WRITE_TOOL_IDS;
	const skills = skillIds(opts);
	const profile = cogniProfile({
		id: "algo-autoresearch",
		instructions: POLY_ALGORITHM_EVALUATION_SYSTEM_PROMPT,
		modelTier: "main",
		toolIds: offered,
		skillIds: skills,
		allowedChildProfiles: [POLY_ALGO_AUTORESEARCH_RESEARCHER_ID],
	});
	return createCogniProgram({
		...opts,
		profile,
		children: [
			{
				description: POLY_ALGO_AUTORESEARCH_RESEARCHER_DESCRIPTION,
				// Writes are dropped here; the harness also narrows a child to the host's read-only tools.
				profile: cogniProfile({
					id: POLY_ALGO_AUTORESEARCH_RESEARCHER_ID,
					instructions: POLY_ALGO_AUTORESEARCH_RESEARCHER_PROMPT,
					modelTier: "flash",
					toolIds: offered.filter((id) => !writes.includes(id)),
					skillIds: skills,
					allowedChildProfiles: [],
				}),
			},
		],
	});
}

/** The host builds one model per tier; the parent tier `main` is the model the run selected. */
createPolyAlgorithmEvaluationGraph.tierModelIds = {
	flash: "deepseek-v4-flash",
} as const;
