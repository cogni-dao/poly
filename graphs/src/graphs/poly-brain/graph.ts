// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-graphs/graphs/poly-brain/graph`
 * Purpose: Recurring DAO-objective strategy-review graph factory.
 * Scope: Creates a LangGraph ReAct agent with a typed strategy-review output. Does not execute graphs or read env.
 * Invariants: Pure factory, TYPE_TRANSPARENT_RETURN, PACKAGES_NO_ENV.
 * Side-effects: none
 * Links: task.1791070993, story.5017
 * @public
 */

import type { CreateReactAgentGraphOptions } from "@cogni/langgraph-graphs/graphs";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { POLY_BRAIN_SYSTEM_PROMPT } from "./prompts";

export const POLY_BRAIN_GRAPH_NAME = "poly-brain" as const;

/**
 * Create Poly's recurring strategy-review agent.
 *
 * NOTE: Return type intentionally NOT annotated (TYPE_TRANSPARENT_RETURN).
 */
export const POLY_BRAIN_RESPONSE_CONTRACT =
	`Final answer contract: return ONLY one JSON object, no prose and no code fences, with exactly this shape (keep every key; literals in quotes):
{
  "schemaVersion": "poly-brain.strategy-review.v1",
  "objective": "Poly learns which ethical profit strategy to test next",
  "summary": "<two sentences>",
  "evidence": [ { "kind": "knowledge" | "work_item" | "repo" | "web" | "account", "ref": "<knowledge id, work item id, repo citation or url>", "finding": "<what it says>" } ],
  "comparedStrategies": [ { "id": "<kebab-id>", "rank": 1, "title": "...", "thesis": "...", "evidenceRefs": ["<ref from evidence>"], "ethicalFit": "pass" | "question" | "fail", "confidence": "low" | "medium" | "high" } ],
  "nextExperiment": { "strategyId": "<one of comparedStrategies.id>", "title": "...", "hypothesis": "...", "method": "...", "successCriterion": "...", "failureCriterion": "...", "timebox": "...", "workItemIds": ["<existing ids only>"] },
  "persistence": { "status": "committed", "tool": "core__edo_hypothesize", "hypothesisId": "<kebab>", "sourceRef": "story.5017/poly-brain/v1", "evaluateAt": "<ISO datetime>", "evidenceForIds": ["<knowledge id>"], "committed": true } | { "status": "reused", "hypothesisId": "<kebab>", "sourceRef": "story.5017/poly-brain/v1", "evaluateAt": "<ISO datetime>", "evidenceForIds": ["<knowledge id>"], "committed": false } | { "status": "failed", "hypothesisId": "<kebab>" | null, "sourceRef": "story.5017/poly-brain/v1", "committed": false, "error": "<safe reason>" },
  "gaps": ["<one sentence per missing input, e.g. repository_unavailable, account_read_unavailable>"]
}
Rules: three to twenty evidence items; two to four strategies with unique ids and ranks 1..n; every evidenceRefs entry is a ref present in evidence; nextExperiment.strategyId is one of the compared ids. If core__edo_hypothesize is not bound or failed, persistence.status is failed. Never invent a committed receipt.` as const;

export function createPolyBrainGraph(opts: CreateReactAgentGraphOptions) {
	const { llm, tools, responseFormat } = opts;

	// The typed review is the final assistant message, shaped by the contract above and
	// validated by readers with PolyBrainStrategyReviewV1Schema. A caller may still pass
	// its own responseFormat; the default is none, because the node's
	// CogniCompletionAdapter.withStructuredOutput never sends the schema to the model
	// (story.5017 candidate runs 8378f444, 09f68006, e7d46dca failed there).
	return createReactAgent({
		llm,
		tools: [...tools],
		messageModifier: `${POLY_BRAIN_SYSTEM_PROMPT}\n\n${POLY_BRAIN_RESPONSE_CONTRACT}`,
		...(responseFormat ? { responseFormat } : {}),
	});
}
