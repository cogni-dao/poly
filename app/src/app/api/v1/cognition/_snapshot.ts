// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/cognition/_snapshot`
 * Purpose: Pure parsers and formatter for Poly's live session-start context
 *   (top strategy rows, active score-0 research priors, live goal KPI statuses,
 *   and roadmap + top open queue).
 * Scope: Pure string/data transforms only. No I/O, no env, no rule prose.
 * Invariants:
 *   - NO_COGNITION_IN_CODE: formats live hub/store facts only; never embeds
 *     behavioral rules, directives, or hardcoded spike IDs.
 *   - UNKNOWN_IS_UNAVAILABLE: missing, timed-out, or unparseable slices render
 *     explicitly as `unavailable (<reason>)`, never `0` or silent omission;
 *     cached `progress.stale` responses render an explicit `Stale:` line.
 *   - SNAPSHOT_BYTE_CAP: output stays <= SNAPSHOT_MAX_BYTES so the full bundle
 *     fits comfortably inside Claude's SessionStart part budget without truncation.
 * Side-effects: none
 * Links: poly-cognition-expert, app/src/app/api/v1/cognition/route.ts, work/items/task.1791071384
 * @internal
 */

import type { GoalsProgress } from "@cogni-dao/metrics/contracts";

export const SNAPSHOT_MAX_BYTES = 4096;
export const SNAPSHOT_READ_BUDGET_MS = 1800;
export const GOAL_PROGRESS_FOREGROUND_BUDGET_MS = 2200;
export const GOAL_PROGRESS_BACKGROUND_BUDGET_MS = 6000;

export const OPEN_WORK_ITEM_STATUSES = [
	"needs_triage",
	"needs_research",
	"needs_design",
	"needs_design_review",
	"needs_implement",
	"needs_implementation_review",
	"needs_validation",
	"needs_merge",
	"needs_closeout",
] as const;

export interface StrategyRowSummary {
	readonly rank: string;
	readonly strategy: string;
	readonly score: string;
	readonly proofLevel: string;
	readonly items: string;
}

export interface QueueItemSummary {
	readonly id: string;
	readonly status: string;
	readonly rankScore?: number | null;
	readonly title: string;
}

export type SnapshotSlice<T> =
	| { readonly status: "ok"; readonly data: T }
	| { readonly status: "unavailable"; readonly reason: string };

export interface PolyFoundationalSnapshotInput {
	readonly strategy: SnapshotSlice<readonly StrategyRowSummary[]>;
	readonly researchPriors?: SnapshotSlice<readonly StrategyRowSummary[]>;
	readonly goalProgress: SnapshotSlice<GoalsProgress>;
	readonly roadmapPhases: SnapshotSlice<readonly string[]>;
	readonly queue: SnapshotSlice<readonly QueueItemSummary[]>;
}

export interface RenderedPolySnapshot {
	readonly markdown: string;
	readonly bytes: number;
	readonly truncated: boolean;
}

/**
 * Truncate markdown text without slicing inside a `[label](url)` link, leaving
 * an unclosed inline backtick span, or breaking multi-byte characters.
 */
export function truncateSafeMarkdown(text: string, maxChars: number): string {
	const normalized = text.replace(/\s+/g, " ").trim();
	if (normalized.length <= maxChars) return normalized;
	const target = Math.max(0, maxChars - 1);
	let cut = target;
	// If cut lands inside `[label](url)`, step back before the `[` so links never tear.
	const linkPattern = /\[[^\]]*\]\([^)]*\)/g;
	for (const match of normalized.matchAll(linkPattern)) {
		const start = match.index ?? 0;
		const end = start + match[0].length;
		if (start < cut && cut < end) {
			cut = start;
			break;
		}
	}
	// If cut leaves an odd number of inline backticks, step back before the opening backtick.
	const prefix = normalized.slice(0, cut);
	const backtickCount = (prefix.match(/`/g) ?? []).length;
	if (backtickCount % 2 === 1) {
		const lastBacktick = prefix.lastIndexOf("`");
		if (lastBacktick > 0) {
			cut = lastBacktick;
		}
	}
	const sliced = normalized.slice(0, cut).trimEnd();
	return sliced ? `${sliced}…` : "…";
}

function splitMarkdownTableRow(line: string): string[] | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith("|")) return null;
	const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
	const cells: string[] = [];
	let current = "";
	let escaped = false;
	for (const ch of inner) {
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			continue;
		}
		if (ch === "|") {
			cells.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	cells.push(current.trim());
	return cells;
}

function isSeparatorRow(cells: readonly string[]): boolean {
	return cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function extractStrategyTitle(cell: string, maxChars: number): string {
	// Lazy `.+?` allows literal `*` inside bold titles (e.g. `KXEARNINGSMENTION*`).
	const boldMatch = /\*\*(.+?)\*\*/.exec(cell);
	const raw = boldMatch?.[1]
		? cell.slice(boldMatch.index).replace(/\*\*/g, "")
		: cell;
	const firstSentence = raw.split(/\.\s+/)[0] ?? raw;
	return truncateSafeMarkdown(firstSentence, maxChars);
}

function extractProofLevel(cell: string): string {
	const trimmed = cell.trim();
	const leading = /^(\d+)/.exec(trimmed);
	if (leading?.[1]) return leading[1];
	return truncateSafeMarkdown(trimmed, 16) || "unknown";
}

interface ParsedStrategyTableRow {
	readonly rank: string;
	readonly strategyCell: string;
	readonly proofCell: string;
	readonly scoreStr: string;
	readonly agentDaysCell: string;
	readonly itemsCell: string;
	readonly numericScore: number;
}

function parseStrategyIndexTable(markdown: string): ParsedStrategyTableRow[] {
	const lines = markdown.split(/\r?\n/);
	const indexHeading = lines.findIndex((l) => /^##\s+The index\b/i.test(l));
	if (indexHeading < 0) return [];

	let header: string[] | null = null;
	let sawSeparator = false;
	const rows: ParsedStrategyTableRow[] = [];

	for (let i = indexHeading + 1; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		if (/^##\s+/.test(line)) break;
		const cells = splitMarkdownTableRow(line);
		if (!cells) {
			if (header && sawSeparator && rows.length > 0) break;
			continue;
		}
		if (!header) {
			header = cells.map((c) => c.toLowerCase());
			continue;
		}
		if (!sawSeparator) {
			if (isSeparatorRow(cells)) {
				sawSeparator = true;
				continue;
			}
			return [];
		}

		const col = (name: string) => {
			const idx = header?.findIndex((h) => h.includes(name)) ?? -1;
			return idx >= 0 ? (cells[idx] ?? "") : "";
		};
		const rank = col("rank");
		const strategyCell = col("strategy");
		const scoreStr = col("score");
		const numericScore = Number.parseFloat(scoreStr);

		if (!rank || !strategyCell || !Number.isFinite(numericScore)) {
			continue;
		}

		rows.push({
			rank,
			strategyCell,
			proofCell: col("proof"),
			scoreStr,
			agentDaysCell: col("agent-days"),
			itemsCell: col("research"),
			numericScore,
		});
	}

	return rows;
}

const INACTIVE_RESEARCH_PATTERN =
	/\b(REJECTED|REFUTED|HALTED|PARKED|blocked|closed|no item yet)\b/i;

/**
 * Parse top open ranked strategy rows (`score > 0`) from `poly-strategy-index`.
 * Excludes `REJECTED` rows, score-`0` rows, and the huge `evidence today` column.
 */
export function parseTopStrategyRows(
	markdown: string,
	limit = 3,
): StrategyRowSummary[] {
	const rows: StrategyRowSummary[] = [];
	for (const row of parseStrategyIndexTable(markdown)) {
		if (/\bREJECTED\b/i.test(row.strategyCell) || row.numericScore <= 0) {
			continue;
		}
		rows.push({
			rank: row.rank,
			strategy: extractStrategyTitle(row.strategyCell, 85),
			score: row.scoreStr,
			proofLevel: extractProofLevel(row.proofCell),
			items: row.itemsCell ? truncateSafeMarkdown(row.itemsCell, 96) : "none",
		});
		if (rows.length >= limit) break;
	}
	return rows;
}

/**
 * Parse active unverified `score === 0` research-first spike rows from
 * `poly-strategy-index` purely from table columns (zero hardcoded spike IDs).
 */
export function parseActiveResearchStrategyRows(
	markdown: string,
	limit = 3,
): StrategyRowSummary[] {
	const rows: StrategyRowSummary[] = [];
	for (const row of parseStrategyIndexTable(markdown)) {
		if (row.numericScore !== 0) continue;
		if (!/^research first\b/i.test(row.agentDaysCell)) continue;
		if (!/\[spike\.\d+\]\(/i.test(row.itemsCell)) continue;
		if (
			INACTIVE_RESEARCH_PATTERN.test(row.strategyCell) ||
			INACTIVE_RESEARCH_PATTERN.test(row.agentDaysCell) ||
			INACTIVE_RESEARCH_PATTERN.test(row.itemsCell)
		) {
			continue;
		}
		rows.push({
			rank: row.rank,
			strategy: extractStrategyTitle(row.strategyCell, 80),
			score: row.scoreStr,
			proofLevel: extractProofLevel(row.proofCell),
			items: truncateSafeMarkdown(row.itemsCell, 75),
		});
		if (rows.length >= limit) break;
	}
	return rows;
}

/**
 * Extract static phase headings (`### P1 ...`–`### P4 ...`) from
 * `poly-profitability-roadmap` (which intentionally stores no status log).
 */
export function parseRoadmapPhases(markdown: string, limit = 4): string[] {
	const phases: string[] = [];
	for (const line of markdown.split(/\r?\n/)) {
		const match = /^###\s+(P\d+\b.*)$/.exec(line.trim());
		if (match?.[1]) {
			phases.push(truncateSafeMarkdown(match[1], 65));
			if (phases.length >= limit) break;
		}
	}
	return phases;
}

function formatCompactMetricValue(value: number): string {
	if (Number.isInteger(value)) return String(value);
	if (value !== 0 && Math.abs(value) < 0.01) {
		return String(Number(value.toPrecision(2)));
	}
	return String(Number(value.toFixed(2)));
}

function formatComparator(comparator: string): string {
	switch (comparator) {
		case "lte":
			return "<=";
		case "gte":
			return ">=";
		case "lt":
			return "<";
		case "gt":
			return ">";
		default:
			return comparator;
	}
}

function formatGoalStatusLines(progress: GoalsProgress): string[] {
	const lines: string[] = [];
	if (progress.stale) {
		lines.push(
			`- Stale: ${progress.stale.reason} (${progress.stale.ageSeconds}s old)`,
		);
	}
	if (progress.goals.length === 0) {
		lines.push("- Active goals: none returned by `goalProgress`");
	} else {
		for (const goal of progress.goals) {
			const due = goal.evaluateAt ? goal.evaluateAt.slice(0, 10) : "none";
			if (goal.configurationError) {
				lines.push(`- \`${goal.id}\` (by ${due}): configuration error`);
				continue;
			}
			if (goal.kpis.length === 0) {
				lines.push(`- \`${goal.id}\` (by ${due}): \`kpis: []\` (no bound KPI)`);
				continue;
			}
			const kpiParts = goal.kpis.map((k) => {
				const val =
					k.assessment.value !== null
						? `${formatCompactMetricValue(k.assessment.value)} ${k.assessment.unit}`
						: "no_value";
				return `${k.binding.metricId}=${k.assessment.status} (${val}, target ${formatComparator(k.binding.comparator)} ${formatCompactMetricValue(k.binding.target.value)} ${k.binding.target.unit})`;
			});
			lines.push(`- \`${goal.id}\` (by ${due}): ${kpiParts.join("; ")}`);
		}
	}

	const unbound = progress.unbound ?? [];
	if (unbound.length > 0) {
		const preview = unbound.slice(0, 4).map((u) => {
			const val =
				u.latest.value !== null
					? `${formatCompactMetricValue(u.latest.value)} ${u.latest.unit}`
					: "null";
			return `\`${u.metric.id}\`=${u.latest.viewState}(${val})`;
		});
		const extra = unbound.length > 4 ? ` (+${unbound.length - 4} more)` : "";
		lines.push(
			`- Unbound metrics (${unbound.length}): ${preview.join(", ")}${extra}`,
		);
	}

	const orphans = progress.orphans ?? [];
	if (orphans.length > 0) {
		lines.push(
			`- Orphan metrics (${orphans.length}): ${orphans
				.slice(0, 3)
				.map((o) => `\`${o.metricId}\` (${o.reason})`)
				.join(", ")}`,
		);
	}

	return lines;
}

/**
 * Render Poly's live foundational context (`## Live Poly context — ...`) within
 * `SNAPSHOT_MAX_BYTES`. Keeps subheadings at `###` so `claude_part_of` keeps
 * the whole snapshot in one section.
 */
export function renderPolyFoundationalSnapshot(
	input: PolyFoundationalSnapshotInput,
): RenderedPolySnapshot {
	const lines: string[] = [
		"## Live Poly context — strategy · goal statuses · roadmap queue",
		"",
		"### Top strategy (`poly-strategy-index`)",
	];

	if (input.strategy.status === "unavailable") {
		lines.push(`- unavailable (${input.strategy.reason})`);
	} else if (input.strategy.data.length === 0) {
		lines.push("- unavailable (no_open_ranked_rows)");
	} else {
		for (const row of input.strategy.data) {
			lines.push(
				`- #${row.rank} (score ${row.score}, level ${row.proofLevel}): ${row.strategy} · items: ${row.items}`,
			);
		}
	}

	if (input.researchPriors) {
		lines.push(
			"",
			"### Active research priors (`poly-strategy-index`, score 0)",
		);
		if (input.researchPriors.status === "unavailable") {
			lines.push(`- unavailable (${input.researchPriors.reason})`);
		} else if (input.researchPriors.data.length === 0) {
			lines.push("- none");
		} else {
			for (const row of input.researchPriors.data) {
				lines.push(
					`- #${row.rank} (score 0, level ${row.proofLevel}): ${row.strategy} · items: ${row.items}`,
				);
			}
		}
	}

	lines.push(
		"",
		"### Goal statuses (`goalProgress` vs static `## Goals` above)",
	);
	if (input.goalProgress.status === "unavailable") {
		lines.push(`- unavailable (${input.goalProgress.reason})`);
	} else {
		lines.push(...formatGoalStatusLines(input.goalProgress.data));
	}

	lines.push("", "### Roadmap & top open queue (`poly-profitability-roadmap`)");
	if (input.roadmapPhases.status === "unavailable") {
		lines.push(`- Roadmap phases: unavailable (${input.roadmapPhases.reason})`);
	} else if (input.roadmapPhases.data.length === 0) {
		lines.push("- Roadmap phases: unavailable (no_phase_headings)");
	} else {
		lines.push(`- Phases: ${input.roadmapPhases.data.join(" | ")}`);
	}

	if (input.queue.status === "unavailable") {
		lines.push(`- Open queue: unavailable (${input.queue.reason})`);
	} else if (input.queue.data.length === 0) {
		lines.push("- Open queue: empty");
	} else {
		for (const item of input.queue.data) {
			const score =
				typeof item.rankScore === "number"
					? `, rank ${Number(item.rankScore.toFixed(2))}`
					: "";
			lines.push(
				`- \`${item.id}\` [${item.status}${score}]: ${truncateSafeMarkdown(item.title, 78)}`,
			);
		}
	}

	const encoder = new TextEncoder();
	const capNote = "\n_Snapshot capped at 4096 bytes._";
	let markdown = lines.join("\n");
	let bytes = encoder.encode(markdown).byteLength;
	let truncated = false;

	if (bytes > SNAPSHOT_MAX_BYTES) {
		truncated = true;
		const kept = [...lines];
		while (kept.length > 1) {
			kept.pop();
			const candidate = `${kept.join("\n")}${capNote}`;
			if (encoder.encode(candidate).byteLength <= SNAPSHOT_MAX_BYTES) {
				markdown = candidate;
				bytes = encoder.encode(markdown).byteLength;
				break;
			}
		}
		if (bytes > SNAPSHOT_MAX_BYTES) {
			markdown = `${lines[0]}${capNote}`;
			bytes = encoder.encode(markdown).byteLength;
		}
	}

	return { markdown, bytes, truncated };
}
