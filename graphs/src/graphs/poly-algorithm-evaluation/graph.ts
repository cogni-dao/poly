// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import type { CreateReactAgentGraphOptions } from "@cogni/langgraph-graphs/graphs";
import { createCogniProgram } from "@cogni/shared-langgraph-graphs/graphs";

import { POLY_ALGORITHM_EVALUATION_SYSTEM_PROMPT } from "./prompts";

export const POLY_ALGORITHM_EVALUATION_GRAPH_NAME =
	"poly-algorithm-evaluation" as const;

// The public return alias preserves the compiled program type across declaration emit;
// inference otherwise leaks a private bundled declaration (TS2742).
type MakerProgram = ReturnType<typeof createCogniProgram>;

/** Host constructs this program for one run and supplies its trusted bounded packet. */
export function createPolyAlgorithmEvaluationGraph(
	opts: CreateReactAgentGraphOptions,
): MakerProgram {
	let calls = 0;
	return createCogniProgram({
		...opts,
		systemPrompt: POLY_ALGORITHM_EVALUATION_SYSTEM_PROMPT,
		tools: [],
		children: [],
		guardedTools: [],
		disableCheckpointer: true,
		programMiddleware: [
			{
				name: "MakerReviewOneJudgment",
				wrapModelCall: async (request, handler) => {
					calls += 1;
					if (calls > 1) throw new Error("maker_review_model_call_limit");
					const response = await handler({ ...request, tools: [] });
					if (response.tool_calls?.length)
						throw new Error("maker_review_tool_call_forbidden");
					return response;
				},
			},
		],
	});
}
