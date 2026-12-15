// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/cognition-snapshot`
 * Purpose: Unit tests for Poly's pure live foundational snapshot parsers and formatter.
 * Scope: Pure string/data transforms only; route wiring is tested in cognition-route.test.ts.
 * Invariants: SNAPSHOT_BYTE_CAP (<= 4096 B), UNKNOWN_IS_UNAVAILABLE, no mid-link slicing.
 * Side-effects: none
 * Links: src/app/api/v1/cognition/_snapshot.ts
 */

import type { GoalsProgress } from "@cogni-dao/metrics/contracts";
import { describe, expect, it } from "vitest";
import {
	parseRoadmapPhases,
	parseTopStrategyRows,
	renderPolyFoundationalSnapshot,
	SNAPSHOT_MAX_BYTES,
	truncateSafeMarkdown,
} from "@/app/api/v1/cognition/_snapshot";

const SAMPLE_STRATEGY_INDEX = `# Strategy index

## The index

| rank | strategy | edge source | P(exists) | weekly $ at 1k (range) | agent-days to first test | proof level | score | evidence today | research / dev items |
|---|---|---|---:|---|---|---|---:|---|---|
| 1 | **Two-sided sports market making**: quote live sports outcomes. Detailed notes here. | 1 | 0.25 | $25 (10-40) | 1 | 1 | 6.25 | ${"Huge 5KB evidence blob. ".repeat(120)} | [story.5036](https://poly.cognidao.org/work/items/story.5036) |
| 2 | **Copy a qualified target as a maker**: rest post-only at target price. | 3 | 0.3 | $10 | 1 | 1 | 3.00 | ${"More evidence. ".repeat(40)} | [spike.5008](https://poly.cognidao.org/work/items/spike.5008) |
| 3 | **Sharp-line fair value**: trade mid against exchange odds. | 3 | 0.5 | $30 | 6 | 0 | 2.50 | None | [story.5032](https://poly.cognidao.org/work/items/story.5032) |
| 4 | **Unmeasured idea**: score 0 prior. | 2 | 0.6 | $15 | 4 | 0 | 0 | Prior only | none |
| 5 | **Slow-copy latency**: REJECTED | 5 | — | — | blocked | 0 | 0 | Rejected | none |
`;

const SAMPLE_ROADMAP = `# Profitability roadmap

## Phases

### P1 — One selected experiment has trustworthy economics
### P2 — The selected strategy resolves its next execution or capture question
### P3 — Repeated net results justify continuing the strategy
### P4 — Portfolio decisions advance the DAO outcome
`;

describe("cognition snapshot parsers & renderer", () => {
	it("parses top open strategy rows and drops huge evidence today blobs", () => {
		const rows = parseTopStrategyRows(SAMPLE_STRATEGY_INDEX, 5);
		expect(rows).toHaveLength(3);
		expect(rows[0]).toEqual({
			rank: "1",
			strategy: "Two-sided sports market making: quote live sports outcomes",
			score: "6.25",
			proofLevel: "1",
			items: "[story.5036](https://poly.cognidao.org/work/items/story.5036)",
		});
		expect(rows.map((r) => r.rank)).toEqual(["1", "2", "3"]);
	});

	it("returns empty array when poly-strategy-index lacks a valid table", () => {
		expect(parseTopStrategyRows("No index here")).toEqual([]);
		expect(parseTopStrategyRows("## The index\nnot a table\n")).toEqual([]);
	});

	it("extracts static P1-P4 roadmap phase headings", () => {
		expect(parseRoadmapPhases(SAMPLE_ROADMAP)).toEqual([
			"P1 — One selected experiment has trustworthy economics",
			"P2 — The selected strategy resolves its next execution or capture question",
			"P3 — Repeated net results justify continuing the strategy",
			"P4 — Portfolio decisions advance the DAO outcome",
		]);
	});

	it("never slices inside a markdown link when truncating", () => {
		const text =
			"Check [story.5036](https://poly.cognidao.org/work/items/story.5036) for details";
		const truncated = truncateSafeMarkdown(text, 25);
		expect(truncated).toBe("Check…");
		expect(truncated).not.toContain("[story");
	});

	it("renders valid strategy, goalProgress kpis:[]/unbound/orphans, and queue", () => {
		const goalProgress: GoalsProgress = {
			asOf: "2026-12-15T00:00:00.000Z",
			environment: "production",
			goals: [
				{
					id: "goal-dao-profit",
					title: "Goal: Increase sustained ethical DAO economic profit",
					evaluateAt: "2026-12-20T07:00:00.000Z",
					configurationError: false,
					kpis: [],
					hypotheses: [],
					moreHypotheses: false,
					hypothesesUnavailable: false,
				},
			],
			unbound: [
				{
					metric: {
						id: "flagship-pnl-7d",
						title: "Flagship 7-day trade P&L",
						calculatorId: "poly.wallet-pnl@1",
					},
					assessment: null,
					latest: {
						viewState: "stale",
						value: -28.95,
						unit: "usdc",
						observedAt: "2026-12-15T02:00:11.000Z",
						reason: null,
					},
				},
			],
			orphans: [
				{
					metricId: "poly-db-growth-24h",
					title: "DB growth",
					kpi: "flagship-pnl-7d",
					reason: "serves_unknown_kpi",
					assessment: null,
					latest: {
						viewState: "ok",
						value: 0.07,
						unit: "GB",
						observedAt: "2026-12-15T02:00:00.000Z",
						reason: null,
					},
				},
			],
		};

		const rendered = renderPolyFoundationalSnapshot({
			strategy: { status: "ok", data: parseTopStrategyRows(SAMPLE_STRATEGY_INDEX) },
			goalProgress: { status: "ok", data: goalProgress },
			roadmapPhases: { status: "ok", data: parseRoadmapPhases(SAMPLE_ROADMAP) },
			queue: {
				status: "ok",
				data: [
					{
						id: "task.1791071070",
						status: "needs_merge",
						rankScore: 12,
						title: "Renew Poly goal By dates",
					},
				],
			},
		});

		expect(rendered.bytes).toBeLessThanOrEqual(SNAPSHOT_MAX_BYTES);
		expect(rendered.truncated).toBe(false);
		expect(rendered.markdown).toContain("## Live Poly context");
		expect(rendered.markdown).not.toMatch(/\n## (?!Live Poly context)/);
		expect(rendered.markdown).toContain("Two-sided sports market making");
		expect(rendered.markdown).toContain("`goal-dao-profit` (by 2026-12-20): `kpis: []` (no bound KPI)");
		expect(rendered.markdown).toContain("`flagship-pnl-7d`=stale(-28.95 usdc)");
		expect(rendered.markdown).toContain("Orphan metrics (1)");
		expect(rendered.markdown).toContain("`task.1791071070` [needs_merge, rank 12]: Renew Poly goal By dates");
	});

	it("renders explicit unavailable markers on failures and enforces <=4096 B cap", () => {
		const degraded = renderPolyFoundationalSnapshot({
			strategy: { status: "unavailable", reason: "strategy_table_unparseable" },
			goalProgress: { status: "unavailable", reason: "timeout" },
			roadmapPhases: { status: "unavailable", reason: "roadmap_missing" },
			queue: { status: "unavailable", reason: "Error" },
		});

		expect(degraded.markdown).toContain("unavailable (strategy_table_unparseable)");
		expect(degraded.markdown).toContain("unavailable (timeout)");
		expect(degraded.markdown).toContain("Roadmap phases: unavailable (roadmap_missing)");
		expect(degraded.markdown).toContain("Open queue: unavailable (Error)");

		const oversizedQueue = Array.from({ length: 80 }, (_, i) => ({
			id: `task.1791071${String(i).padStart(3, "0")}`,
			status: "needs_design",
			rankScore: 10 - i * 0.1,
			title: `Long queue item description ${i} `.repeat(4),
		}));
		const capped = renderPolyFoundationalSnapshot({
			strategy: { status: "ok", data: parseTopStrategyRows(SAMPLE_STRATEGY_INDEX) },
			goalProgress: { status: "unavailable", reason: "timeout" },
			roadmapPhases: { status: "ok", data: parseRoadmapPhases(SAMPLE_ROADMAP) },
			queue: { status: "ok", data: oversizedQueue },
		});
		expect(capped.truncated).toBe(true);
		expect(capped.bytes).toBeLessThanOrEqual(SNAPSHOT_MAX_BYTES);
		expect(capped.markdown).toContain("_Snapshot capped at 4096 bytes._");
	});
});
