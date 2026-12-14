// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/ai/node-catalog`
 * Purpose: THIS node's ONE LangGraph catalog: the published catalog (`@cogni-dao/langgraph-graphs`) composed with
 *   `createNodeCatalog` for Poly's own graphs (`poly-brain`, `poly-research`), node-specific tool narrowings and
 *   one omission (`work-closeout`).
 * Scope: Catalog composition only. Declares no graph, holds no tool implementation, and performs no IO. It lives in `bootstrap`,
 *   the composition root, and feeds every consumer: the in-process provider, agent discovery, the dev providers, the access table
 *   (`agent-authority`) and the dev routing. A second catalog is a defect.
 * Invariants:
 *   - ONE_COMPOSED_CATALOG (https://node-template.cognidao.org/knowledge/inproc-provider-package-design) - `add`, `narrow` and
 *     `omit` are the only ways Poly changes the published catalog. No spread decides which entry wins, and `createNodeCatalog`
 *     rebuilds `cogni` so its prompt and workflow guidance list exactly the graphs below.
 *   - TOOL_ALLOWLIST_IS_APP_POLICY - `toolIds` of Poly's own graphs is declared HERE, not reused from `POLY_BRAIN_TOOL_IDS` /
 *     `POLY_RESEARCH_TOOL_IDS` in `@cogni/poly-graphs`. Those name tools that live in `POLY_TOOL_BUNDLE` (`@cogni/poly-ai-tools`),
 *     which this node does not bind. A catalog entry naming a tool the source cannot resolve hands the model a tool it cannot
 *     use. Which tools a node has BOUND is app runtime policy; which tools a graph could use in principle is the package's business.
 *   - EVERY_OFFERED_TOOL_IS_READ_ONLY - neither Poly graph offers a tool that is not `read_only`, so neither needs a principal or a
 *     `requires` scope. A graph with a non-`read_only` tool needs a seeded principal and a declared scope first.
 *   - GRAPHS_POLY_DOES_NOT_RUN - the template carried `brain`, `poet`, `ponderer`, `research`, `browser`, `frontend-tester`, `autoresearch-*`,
 *     `pr-review`, `operating-review` and `git-reviewer`. `cc263599` (story.0090) dropped them and the PR-review dispatch
 *     (`features/review`, `dispatchPrReview` in the webhook route) with no replacement. They are NOT renamed: `poly-brain` and `poly-research`
 *     are Poly's own graphs, and the template's `brain` (repo-aware agent) and `research` (plan, search, rank) are different graphs. The
 *     dispatch only ran when `GH_REVIEW_APP_ID` and `GH_REVIEW_APP_PRIVATE_KEY_BASE64` were set, and neither is declared in Poly's
 *     `.cogni` secrets or workloads, so no review ever ran. A stored schedule that names a dropped graph (`langgraph:brain` on candidate-a:
 *     five disabled rows, never run) answers `not_found` at its tick. No migration re-points them; before a production promote, list enabled
 *     `schedules` rows whose `graph_id` is none of the four graphs below and let their owners decide.
 *   - NO_LANGCHAIN_IN_SRC - graph FACTORIES are imported as opaque values from the graph packages. Nothing here imports `@langchain/*`.
 * Side-effects: none
 * Links: story.0090, task.1791070967, story.5006, https://node-template.cognidao.org/knowledge/inproc-provider-package-design,
 *   https://node-template.cognidao.org/knowledge/node-plugin-architecture, https://poly.cognidao.org/knowledge/poly-graph-catalog-binding,
 *   https://node-template.cognidao.org/knowledge/graph-execution-invariants
 * @internal
 */

import {
  GET_CURRENT_TIME_NAME,
  KNOWLEDGE_READ_NAME,
  KNOWLEDGE_SEARCH_NAME,
  WEB_SEARCH_NAME,
  WORK_ITEM_QUERY_NAME,
} from "@cogni/ai-tools";
import {
  type CatalogEntry,
  type CreateGraphFn,
  createNodeCatalog,
  type LangGraphCatalog,
  SHARED_LANGGRAPH_CATALOG,
} from "@cogni/langgraph-graphs";
import {
  createPolyAlgorithmEvaluationGraph,
  createPolyBrainGraph,
  createPolyResearchGraph,
  POLY_ACCOUNT_COPY_TRADE_ORDERS_TOOL_NAME,
  POLY_ALGORITHM_EVALUATION_GRAPH_NAME,
  POLY_ALGORITHM_EVALUATION_TOOL_IDS,
  POLY_BRAIN_GRAPH_NAME,
  POLY_RESEARCH_GRAPH_NAME,
} from "@cogni/poly-graphs";

/**
 * poly-brain (strategy review) on this node: evidence reads, the node-scoped KPI read and
 * the one EDO learning write. core__edo_hypothesize stays offered so its edo:write lock
 * row appears in /admin AI access (see POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS);
 * core__repo_* fail inside the pod.
 */
export const POLY_BRAIN_NODE_TOOL_IDS: readonly string[] = [
  GET_CURRENT_TIME_NAME,
  KNOWLEDGE_SEARCH_NAME,
  KNOWLEDGE_READ_NAME,
  WORK_ITEM_QUERY_NAME,
  WEB_SEARCH_NAME,
  "core__goal_progress",
  "core__edo_hypothesize",
];

/**
 * Tool allowlist for `poly-research` on this node.
 */
export const POLY_RESEARCH_NODE_TOOL_IDS: readonly string[] = [WEB_SEARCH_NAME];

/**
 * Node-scoped goal KPI reads (published `@cogni-dao/ai-tools` METRIC_TOOL_BUNDLE, bound
 * in the container). They resolve from the node, not from a principal's account, so a
 * scheduled delegate reads them without the billing-account ambiguity that keeps
 * `core__poly_account_copy_trade_orders` out of this graph. `core__metric_compute` is a
 * state change and stays unbound: the scheduler owns refreshes.
 */
export const POLY_GOAL_KPI_READ_TOOL_IDS: readonly string[] = [
  "core__goal_progress",
  "core__metric_read",
  "core__metric_history",
  "core__work_item_query",
];

/**
 * Algorithm evaluation uses only tools already bound by this node: the graph's own
 * knowledge/repo/time/EDO set plus the node-scoped goal KPI reads. Its only state
 * change is the typed EDO learning write; it has no operational mutation.
 */
export const POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS: readonly string[] = [
  // core__edo_hypothesize requires the node lock `edo:write`. It stays OFFERED: the
  // /admin AI-access page lists a lock row only for scopes a principal's graphs offer, so
  // removing the tool hides the switch. Until the admin turns the row On, each run ends
  // cleanly as agent_run.denied (designed; langgraph-graphs 0.14.0).
  // core__repo_* fail inside the pod (`git -C /app ls-files`: not a git repository), so
  // the graph reports a repository_unavailable gap instead.
  ...POLY_ALGORITHM_EVALUATION_TOOL_IDS.filter((id) => !id.startsWith("core__repo_")),
  ...POLY_GOAL_KPI_READ_TOOL_IDS,
];

/** Stable recurring-job purpose; schedules carry it in `input._meta.purpose`. */
export const POLY_ALGORITHM_EVALUATION_DUTY_PURPOSE = "poly-algorithm-evaluation";
/** The task each recurring run receives (the program owns it, not the coordinator). */
export const POLY_ALGORITHM_EVALUATION_DUTY_INSTRUCTION =
  "Scheduled algorithm-evaluation run for the copy-trading goal. Follow your required sequence: quote the live KPIs from core__goal_progress, adopt open work-item evidence, rank the fidelity gap causes, and persist or reuse exactly one next experiment. No human will read this run live; finish with the typed report.";

/** Poly's own graphs. Factories are cast for the same reason as before: their emitted declaration is a deep inferred `CompiledStateGraph`. */
const POLY_GRAPHS: Readonly<Record<string, CatalogEntry>> = {
  [POLY_ALGORITHM_EVALUATION_GRAPH_NAME]: {
    displayName: "Poly Algorithm Evaluation",
    description:
      "Scheduled fidelity and algorithm review: reads the goal KPIs and durable knowledge, ranks the gap causes, persists one learning and proposes one bounded next experiment; never trades or assigns policy",
    // The seeded internal principal (migration 0092): without one every scoped or
    // non-read_only tool is denied, so the EDO learning write would never land.
    principal: "node-ai",
    // The duty the Cogni coordinator may keep as a recurring job; `purpose` is the
    // stable schedule.input._meta.purpose it matches on.
    duty: {
      purpose: POLY_ALGORITHM_EVALUATION_DUTY_PURPOSE,
      serves:
        "goal-algorithm-improvement: faithful, profitable copy trading measured by flagship-delta-within10-7d beside flagship-pnl-7d",
      neededWhen:
        "goal-algorithm-improvement is active and any of its bound fidelity or P&L KPIs reads behind",
      instruction: POLY_ALGORITHM_EVALUATION_DUTY_INSTRUCTION,
    },
    toolIds: POLY_ALGORITHM_EVALUATION_NODE_TOOL_IDS,
    graphFactory: createPolyAlgorithmEvaluationGraph as CreateGraphFn,
  },
  [POLY_BRAIN_GRAPH_NAME]: {
    displayName: "Poly Brain",
    description:
      "Recurring DAO-objective reviewer that compares evidence-backed ethical-profit directions, persists one hypothesis, and proposes one next experiment",
    // Seeded internal principal: the EDO write is not read_only (migration 0092).
    principal: "node-ai",
    duty: {
      purpose: "poly-strategy-review",
      serves:
        "goal-dao-profit: Poly learns which ethical profit strategy to test next",
      neededWhen:
        "a goal KPI reads behind or new strategy evidence (knowledge, work items, outcomes) has landed since the last review",
      instruction:
        "Scheduled strategy review for the Poly DAO objective. Follow your lean review: anchor time, quote the goal KPIs, recall mission and strategy knowledge, read the backlog, compare two to four directions, select one falsifiable experiment, persist or reuse one hypothesis. No human will read this run live; finish with the typed review.",
    },
    toolIds: POLY_BRAIN_NODE_TOOL_IDS,
    graphFactory: createPolyBrainGraph as CreateGraphFn,
  },
  [POLY_RESEARCH_GRAPH_NAME]: {
    displayName: "Poly Research",
    description:
      "Patient wallet-research analyst that profiles proxy-wallets and returns a structured research report; on this node it researches the web",
    toolIds: POLY_RESEARCH_NODE_TOOL_IDS,
    graphFactory: createPolyResearchGraph as CreateGraphFn,
  },
};

/** Poly's work-prioritizer reads and reports; it writes nothing (no update, no artifact record). */
const READ_ONLY_NOTE =
  "READ-ONLY ON THIS NODE: triage writes are off, so core__work_item_update and core__work_item_artifact_record are not available. Do not try to change any item. Read as above, then report in your final answer the routes, scores and cancels you would make, one line per item, with the reason for each. Reporting them satisfies the run; ignore the instruction to write.";

/**
 * This node's catalog.
 *
 * - `cogni`: the published entry; `createNodeCatalog` rebuilds its prompt and guidance over the composed set.
 * - `work-prioritizer`: the published entry (principal `prioritizer`, seeded by migration 0092), narrowed to read-only.
 * - `work-closeout`: omitted. It holds `core__work_item_update`, a writer Poly does not run.
 * - `poly-brain`, `poly-research`: Poly's own graphs.
 */
export const POLY_NODE_LANGGRAPH_CATALOG: LangGraphCatalog = createNodeCatalog(
  SHARED_LANGGRAPH_CATALOG,
  {
    add: POLY_GRAPHS,
    narrow: {
      // The released coordinator offers this tool, but Poly has no binding.
      // Never advertise an unbound tool or let it break graph construction.
      cogni: {
        removeToolIds: ["core__account_credits_read"],
        appendPrompt: "Account credit reads are unavailable on this node; do not call core__account_credits_read.",
      },
      "work-prioritizer": {
        removeToolIds: [
          "core__work_item_update",
          "core__work_item_artifact_record",
        ],
        appendPrompt: READ_ONLY_NOTE,
      },
    },
    omit: ["work-closeout"],
  }
);
