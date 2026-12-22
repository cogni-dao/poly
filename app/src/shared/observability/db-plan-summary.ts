// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@shared/observability/db-plan-summary`
 * Purpose: Reduce one `EXPLAIN (FORMAT JSON)` plan to estimates and static
 *   schema labels for a log line or diagnostic (moved from wallet-analysis
 *   economic-projection-plan for bug.5281).
 * Scope: Pure function. No IO.
 * Invariants:
 *   - LABELS_ONLY: only estimates and static schema labels survive; SQL,
 *     predicates, literals and parameter values never do.
 *   - COLUMNS_OPT_IN: condition columns appear only when the caller passes the
 *     table's own column names; each is a whole identifier from that list.
 *     Without the option the summary is byte-identical to before the move.
 * Side-effects: none
 * Links: work/items/bug.5281, hub atom maker-ledger-lane
 * @public
 */

type Plan = Record<string, unknown> & { Plans?: Plan[] };

export interface DbPlanSummaryOptions {
	/** CTE or subplan names that may appear as labels. */
	readonly cteNames?: ReadonlySet<string>;
	/** Column names whose presence in a node's conditions may be reported. */
	readonly conditionColumns?: ReadonlySet<string>;
}

const MAX_NODES = 24;

const metric = (value: unknown): number | null => {
	if (value === null || value === undefined) return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
};

const label = (value: unknown): string | null =>
	typeof value === "string" && /^[A-Za-z][A-Za-z0-9_ .-]{0,119}$/.test(value)
		? value
		: null;

/** Allowed column names named in a condition; quoted literals are dropped first. */
function conditionColumnsOf(
	condition: unknown,
	allowed: ReadonlySet<string>,
): string[] {
	if (typeof condition !== "string") return [];
	const bare = condition.replace(/'(?:[^']|'')*'/g, " ");
	const found = new Set<string>();
	for (const word of bare.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
		if (allowed.has(word)) found.add(word);
	}
	return [...found].sort();
}

export function summarizeDbPlan(
	detail: Record<string, unknown>,
	options: DbPlanSummaryOptions = {},
) {
	if (!detail.Plan || typeof detail.Plan !== "object")
		throw new Error("Missing projection plan");
	const plan = detail.Plan as Plan;
	const nodes: Plan[] = [];
	const visit = (node: Plan): void => {
		nodes.push(node);
		for (const child of node.Plans ?? []) visit(child);
	};
	visit(plan);
	const selected = [...nodes].sort(
		(a, b) => (metric(b["Total Cost"]) ?? 0) - (metric(a["Total Cost"]) ?? 0),
	);
	const jit = detail.JIT as
		| { Functions?: unknown; Options?: Record<string, unknown> }
		| undefined;
	const option = (name: string): boolean | null =>
		typeof jit?.Options?.[name] === "boolean"
			? (jit.Options[name] as boolean)
			: null;
	const columns = options.conditionColumns;
	return {
		estimatedCost: metric(plan["Total Cost"]),
		estimatedRows: metric(plan["Plan Rows"]),
		estimatedWidth: metric(plan["Plan Width"]),
		maxNodeCost: Math.max(
			0,
			...nodes.map((node) => metric(node["Total Cost"]) ?? 0),
		),
		maxEstimatedRows: Math.max(
			0,
			...nodes.map((node) => metric(node["Plan Rows"]) ?? 0),
		),
		estimatedJit: jit
			? {
					functions: metric(jit.Functions),
					inlining: option("Inlining"),
					optimization: option("Optimization"),
					expressions: option("Expressions"),
					deforming: option("Deforming"),
				}
			: null,
		totalNodeCount: nodes.length,
		selectedNodeCount: nodes.length,
		emittedNodeCount: Math.min(nodes.length, MAX_NODES),
		truncated: nodes.length > MAX_NODES,
		nodes: selected.slice(0, MAX_NODES).map((node) => {
			const cte =
				label(node["CTE Name"]) ??
				label(node["Subplan Name"])?.replace(/^CTE /, "");
			return {
				node: label(node["Node Type"]),
				relation: label(node["Relation Name"]),
				index: label(node["Index Name"]),
				cte: cte && options.cteNames?.has(cte) ? cte : null,
				startupCost: metric(node["Startup Cost"]),
				totalCost: metric(node["Total Cost"]),
				estimatedRows: metric(node["Plan Rows"]),
				estimatedWidth: metric(node["Plan Width"]),
				...(columns
					? {
							indexCondColumns: conditionColumnsOf(node["Index Cond"], columns),
							recheckCondColumns: conditionColumnsOf(
								node["Recheck Cond"],
								columns,
							),
							filterColumns: conditionColumnsOf(node.Filter, columns),
						}
					: {}),
			};
		}),
	};
}

export type DbPlanSummary = ReturnType<typeof summarizeDbPlan>;
