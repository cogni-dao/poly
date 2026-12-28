// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/cognition-snapshot`
 * Purpose: Unit tests for Poly's pure live foundational snapshot parsers and formatter.
 * Scope: Pure string/data transforms only; route wiring is tested in cognition-route.test.ts.
 * Invariants: SNAPSHOT_BYTE_CAP (<= 4096 B, snapshotTruncated: false on live scale),
 *   UNKNOWN_IS_UNAVAILABLE (incl. explicit Stale: line), no mid-link or unclosed-backtick slicing.
 * Side-effects: none
 * Links: src/app/api/v1/cognition/_snapshot.ts, work/items/task.1791071384
 */

import type { GoalsProgress } from "@cogni-dao/metrics/contracts";
import { describe, expect, it } from "vitest";
import {
	parseActiveResearchStrategyRows,
	parseRoadmapPhases,
	parseTopStrategyRows,
	renderPolyFoundationalSnapshot,
	SNAPSHOT_MAX_BYTES,
	truncateSafeMarkdown,
} from "@/app/api/v1/cognition/_snapshot";

const LIVE_SHAPED_STRATEGY_INDEX = `# Strategy index

## The index

| rank | strategy | edge source | P(exists) | weekly $ at 1k (range) | agent-days to first test | proof level | score | evidence today | research / dev items |
|---|---|---|---:|---|---|---|---:|---|---|
| 1 | **\`MM-A\` — Non-sports slow-tick Liquidity Rewards MM**: rest post-only quotes inside \`rewardsMaxSpread\` on slow non-sports pools. | 1 | 0.65 | $45 | 3, estimate | 1 (1-day prospective tape read + 2026-12-26 live pool scan) | 9.75 | ${"Huge 5KB evidence blob. ".repeat(120)} | [liquidity-rewards-roadmap](https://poly.cognidao.org/knowledge/liquidity-rewards-roadmap) · [story.5067](https://poly.cognidao.org/work/items/story.5067) |
| 2 | **Copy a qualified target as a maker**: RESEARCH, no engine. | 3 | — | — | research first; engine recovery once target qualifies | 0 for swing targets | 0 | Copy evidence | [spike.5008](https://poly.cognidao.org/work/items/spike.5008) (dev items parked until a swing target qualifies, rule 2) |
| 3 | **\`MM-C\` — Arena-feed-shielded live-sports MM (true RN1 model)**: two-sided post-only live-sports MM defended by \`<1 s\` play-by-play feed. | 1 | 0.6 | $25 | 5, estimate | 1 (RN1 empirical + Pass #5 L2/post-score) | 3.00 | Evidence | [market-making-roadmap](https://poly.cognidao.org/knowledge/market-making-roadmap) · [poly-sports-data-feeds](https://poly.cognidao.org/knowledge/poly-sports-data-feeds) |
| 4 | **\`MM-B\` — Cross-venue Kalshi-anchored live-sports MM (\`orderbook_delta\`)**: \`$0\` authenticated Kalshi WS v2 \`orderbook_delta\` stream. | 1, 5 | 0.4 | $20 | 3, estimate | 1 (preliminary 180s live dual-WS capture) | 2.67 | Evidence | [spike.5026](https://poly.cognidao.org/work/items/spike.5026) · [task.1791071324](https://poly.cognidao.org/work/items/task.1791071324) |
| 12 | **Weather markets model edge**: daily temperature markets. | 3 | 0.5 | $10 | 5, estimate: forecast feed missing | 0 | 0 | PARKED (spike.5030 lost OOS) | [spike.5030](https://poly.cognidao.org/work/items/spike.5030) · [task.1791071354](https://poly.cognidao.org/work/items/task.1791071354) |
| 19 | **Cross-venue arbitrage**: same game priced apart on PM and Kalshi. | 2 | 0.7 | $10 | 15, estimate: second-venue adapter missing | 0 | 0 | No measurement | no item yet; measure inside [spike.5007](https://poly.cognidao.org/work/items/spike.5007) scope B or a follow-up spike |
| 20 | **\`NegRisk\` \`SPLIT\` + \`CONVERSION\` longshot harvesting**: sell cheap YES tails. | 4, 2 | 0.25 | $0 | 14, estimate | 1 (192-event PIT study) | 0 | Blind negative | Parked behind Rank 1 \`MM-A\` |
| 21 | **Extreme-odds hunting**: REFUTED — NO-BUILD | 3, 4 | 0.1 | $0 | blocked (refuted) | 0 | 0 | Refuted | [story.5064](https://poly.cognidao.org/work/items/story.5064) |
| 22 | **Slow-copy or polling latency trades in crypto buckets**: REJECTED | 5 | — | — | blocked | 0 | 0 | Rejected | closed (live audit) |
| 23 | **Weekly X/Twitter post-count burst mean-reversion (Polymarket Intl)**: empirical residual-count model fading retail 3h burst extrapolation. | 3 | 0.30 | — | research first (PIT tracker + L2 depth) | 0 | 0 | Unverified prior | [spike.5033](https://poly.cognidao.org/work/items/spike.5033) |
| 24 | **Pre-call corporate earnings mentions (Kalshi \`KXEARNINGSMENTION*\`)**: management-speech transcript base rates + peer-call features. | 3 | 0.35 | — | research first + unbuilt Kalshi execution adapter | 0 | 0 | Prior NoLBERT | [spike.5034](https://poly.cognidao.org/work/items/spike.5034) |
| 25 | **Fixed-strike corporate EPS peer-surprise spillover (Polymarket Intl/US)**: analyst-overlap \`peer_sue\` + \`strike_drift_z\`. | 3 | 0.25 | — | research first (PIT GAAP/Non-GAAP consensus + L2 depth) | 0 | 0 | Prior Zhang | [spike.5035](https://poly.cognidao.org/work/items/spike.5035) |
`;

const SAMPLE_ROADMAP = `# Profitability roadmap

## Phases

### P1 — One selected experiment has trustworthy economics
### P2 — The selected strategy resolves its next execution or capture question
### P3 — Repeated net results justify continuing the strategy
### P4 — Portfolio decisions advance the DAO outcome
`;

describe("cognition snapshot parsers & renderer", () => {
	it("parses top open strategy rows, keeps Row #1 90-char link whole, and drops huge evidence today blobs", () => {
		const rows = parseTopStrategyRows(LIVE_SHAPED_STRATEGY_INDEX, 5);
		expect(rows.map((r) => r.rank)).toEqual(["1", "3", "4"]);
		expect(rows[0]?.proofLevel).toBe("1");
		expect(rows[0]?.items).toContain(
			"[liquidity-rewards-roadmap](https://poly.cognidao.org/knowledge/liquidity-rewards-roadmap)",
		);
		expect(rows[0]?.strategy).not.toContain("Huge 5KB");
		// Zero unbalanced inline backticks in truncated strategy titles.
		for (const row of rows) {
			const ticks = (row.strategy.match(/`/g) ?? []).length;
			expect(ticks % 2).toBe(0);
		}
	});

	it("parses only active score-0 research-first spike rows (Rows 23, 24, 25) and handles Row 24 asterisk", () => {
		const priors = parseActiveResearchStrategyRows(
			LIVE_SHAPED_STRATEGY_INDEX,
			3,
		);
		expect(priors.map((r) => r.rank)).toEqual(["23", "24", "25"]);
		expect(priors[0]?.items).toBe(
			"[spike.5033](https://poly.cognidao.org/work/items/spike.5033)",
		);
		expect(priors[1]?.strategy).toContain("`KXEARNINGSMENTION*`");
		expect(priors[1]?.strategy).not.toContain("**");
		expect(priors[1]?.items).toBe(
			"[spike.5034](https://poly.cognidao.org/work/items/spike.5034)",
		);
		expect(priors[2]?.items).toBe(
			"[spike.5035](https://poly.cognidao.org/work/items/spike.5035)",
		);
		expect(priors.every((r) => r.proofLevel === "0")).toBe(true);
	});

	it("returns empty array when poly-strategy-index lacks a valid table", () => {
		expect(parseTopStrategyRows("No index here")).toEqual([]);
		expect(parseTopStrategyRows("## The index\nnot a table\n")).toEqual([]);
		expect(parseActiveResearchStrategyRows("No index here")).toEqual([]);
	});

	it("extracts static P1-P4 roadmap phase headings capped at 65 chars", () => {
		expect(parseRoadmapPhases(SAMPLE_ROADMAP)).toEqual([
			"P1 — One selected experiment has trustworthy economics",
			"P2 — The selected strategy resolves its next execution or captur…",
			"P3 — Repeated net results justify continuing the strategy",
			"P4 — Portfolio decisions advance the DAO outcome",
		]);
	});

	it("never slices inside a markdown link or leaves an unclosed inline backtick", () => {
		const linkText =
			"Check [story.5036](https://poly.cognidao.org/work/items/story.5036) for details";
		expect(truncateSafeMarkdown(linkText, 25)).toBe("Check…");

		const tickText = "Slow-tick MM quotes inside `rewardsMaxSpread` pools";
		const cut = truncateSafeMarkdown(tickText, 36);
		expect((cut.match(/`/g) ?? []).length % 2).toBe(0);
		expect(cut).toBe("Slow-tick MM quotes inside…");
	});

	it("renders full live-scale payload (3 goals/11 KPIs, stale line, 3 top, 3 priors, 8 queue) without truncation", () => {
		const goalProgress: GoalsProgress = {
			asOf: "2026-12-28T00:00:00.000Z",
			environment: "production",
			stale: { reason: "fresh_read_slow", ageSeconds: 12 },
			goals: [
				{
					id: "goal-algo-iteration-infra",
					title: "Goal: Rapid, accurate algo iteration & test infra",
					evaluateAt: "2026-12-31T07:00:00.000Z",
					configurationError: false,
					kpis: [
						{
							binding: {
								metricId: "ci-run-p95-7d",
								comparator: "lte",
								target: { value: 5, unit: "min" },
							},
							metric: null,
							assessment: {
								status: "behind",
								value: 8.8,
								unit: "min",
								reason: null,
								observationId: null,
								observedAt: null,
								comparator: "lte",
								target: { value: 5, unit: "min" },
								deadline: null,
								pace: { observed: null, needed: null },
							},
							viewState: "ok",
							trend: null,
						},
						{
							binding: {
								metricId: "ci-flake-7d",
								comparator: "lte",
								target: { value: 5, unit: "%" },
							},
							metric: null,
							assessment: {
								status: "on_track",
								value: 2.0325203252,
								unit: "%",
								reason: null,
								observationId: null,
								observedAt: null,
								comparator: "lte",
								target: { value: 5, unit: "%" },
								deadline: null,
								pace: { observed: null, needed: null },
							},
							viewState: "ok",
							trend: null,
						},
						{
							binding: {
								metricId: "poly-work-convergence-7d",
								comparator: "gte",
								target: { value: 1, unit: "ratio" },
							},
							metric: null,
							assessment: {
								status: "failing",
								value: null,
								unit: "ratio",
								reason: "history_unavailable",
								observationId: null,
								observedAt: null,
								comparator: "gte",
								target: { value: 1, unit: "ratio" },
								deadline: null,
								pace: { observed: null, needed: null },
							},
							viewState: "unavailable",
							trend: null,
						},
						{
							binding: {
								metricId: "tiny-drift-rate",
								comparator: "lte",
								target: { value: 0.01, unit: "%" },
							},
							metric: null,
							assessment: {
								status: "on_track",
								value: 0.00234,
								unit: "%",
								reason: null,
								observationId: null,
								observedAt: null,
								comparator: "lte",
								target: { value: 0.01, unit: "%" },
								deadline: null,
								pace: { observed: null, needed: null },
							},
							viewState: "ok",
							trend: null,
						},
					],
					hypotheses: [],
					moreHypotheses: false,
					hypothesesUnavailable: false,
				},
				{
					id: "goal-dao-profit",
					title: "Goal: Increase sustained ethical DAO economic profit",
					evaluateAt: "2026-12-31T07:00:00.000Z",
					configurationError: false,
					kpis: [
						{
							binding: {
								metricId: "poly-rewards-usdc-7d",
								comparator: "gte",
								target: { value: 10, unit: "usdc" },
							},
							metric: null,
							assessment: {
								status: "behind",
								value: 6.0178,
								unit: "usdc",
								reason: null,
								observationId: null,
								observedAt: null,
								comparator: "gte",
								target: { value: 10, unit: "usdc" },
								deadline: null,
								pace: { observed: null, needed: null },
							},
							viewState: "ok",
							trend: null,
						},
						{
							binding: {
								metricId: "maker-net-pnl-7d",
								comparator: "gte",
								target: { value: 0, unit: "usdc" },
							},
							metric: null,
							assessment: {
								status: "behind",
								value: -81.372649,
								unit: "usdc",
								reason: null,
								observationId: null,
								observedAt: null,
								comparator: "gte",
								target: { value: 0, unit: "usdc" },
								deadline: null,
								pace: { observed: null, needed: null },
							},
							viewState: "ok",
							trend: null,
						},
						{
							binding: {
								metricId: "maker-edge-last20",
								comparator: "gte",
								target: { value: 0, unit: "% of cost" },
							},
							metric: null,
							assessment: {
								status: "behind",
								value: -2.5479859,
								unit: "% of cost",
								reason: null,
								observationId: null,
								observedAt: null,
								comparator: "gte",
								target: { value: 0, unit: "% of cost" },
								deadline: null,
								pace: { observed: null, needed: null },
							},
							viewState: "ok",
							trend: null,
						},
					],
					hypotheses: [],
					moreHypotheses: false,
					hypothesesUnavailable: false,
				},
				{
					id: "goal-fast-reliable-backtesting",
					title: "Goal: Fast, reliable, high-throughput backtesting",
					evaluateAt: "2026-12-31T07:00:00.000Z",
					configurationError: false,
					kpis: [
						{
							binding: {
								metricId: "backtest-100m-duration-s",
								comparator: "lte",
								target: { value: 180, unit: "s" },
							},
							metric: null,
							assessment: {
								status: "on_track",
								value: 111.2,
								unit: "s",
								reason: null,
								observationId: null,
								observedAt: null,
								comparator: "lte",
								target: { value: 180, unit: "s" },
								deadline: null,
								pace: { observed: null, needed: null },
							},
							viewState: "ok",
							trend: null,
						},
						{
							binding: {
								metricId: "backtest-runs-1h",
								comparator: "gte",
								target: { value: 1, unit: "runs" },
							},
							metric: null,
							assessment: {
								status: "behind",
								value: 0,
								unit: "runs",
								reason: null,
								observationId: null,
								observedAt: null,
								comparator: "gte",
								target: { value: 1, unit: "runs" },
								deadline: null,
								pace: { observed: null, needed: null },
							},
							viewState: "ok",
							trend: null,
						},
						{
							binding: {
								metricId: "backtest-runs-24h",
								comparator: "gte",
								target: { value: 12, unit: "runs" },
							},
							metric: null,
							assessment: {
								status: "on_track",
								value: 25,
								unit: "runs",
								reason: null,
								observationId: null,
								observedAt: null,
								comparator: "gte",
								target: { value: 12, unit: "runs" },
								deadline: null,
								pace: { observed: null, needed: null },
							},
							viewState: "ok",
							trend: null,
						},
						{
							binding: {
								metricId: "backtest-success-rate-24h",
								comparator: "gte",
								target: { value: 95, unit: "%" },
							},
							metric: null,
							assessment: {
								status: "on_track",
								value: 100,
								unit: "%",
								reason: null,
								observationId: null,
								observedAt: null,
								comparator: "gte",
								target: { value: 95, unit: "%" },
								deadline: null,
								pace: { observed: null, needed: null },
							},
							viewState: "ok",
							trend: null,
						},
					],
					hypotheses: [],
					moreHypotheses: false,
					hypothesesUnavailable: false,
				},
			],
			unbound: [
				"backtest-accuracy-edge-bias",
				"backtest-accuracy-rewards-ratio",
				"poly-geo-misaligned-1d",
				"poly-geo-misaligned-total",
			].map((id) => ({
				metric: { id, title: id, calculatorId: "poly.test@1" },
				assessment: null,
				latest: {
					viewState: "unavailable" as const,
					value: null,
					unit: "ratio",
					observedAt: null,
					reason: "insufficient_history",
				},
			})),
			orphans: [],
		};

		const queue = [
			{
				id: "task.1791071384",
				status: "needs_implement",
				rankScore: 12,
				title:
					"Fix /api/v1/cognition goalProgress timeout and surface active score-0 research priors",
			},
			{
				id: "task.1791071156",
				status: "needs_closeout",
				rankScore: 8.8,
				title:
					"Let a human talk to Algorithm Autoresearch in Poly chat, with their own account reads",
			},
			{
				id: "spike.5026",
				status: "needs_research",
				rankScore: 8.67,
				title:
					"Wave 2 P1b: benchmark live ESPN/arena play-by-play feed latency vs Polymarket books",
			},
			{
				id: "task.1791071258",
				status: "needs_triage",
				rankScore: 8.67,
				title:
					"Build daily RN1-vs-Poly overlapping-game L2 micro-reconstruction CLI script",
			},
			{
				id: "bug.5314",
				status: "needs_research",
				rankScore: 8,
				title:
					"A bet filed the prescribed way has no due time, and no agent is shown due bets",
			},
			{
				id: "bug.5350",
				status: "needs_design",
				rankScore: 8,
				title:
					"algorithm-net-pnl per_condition=true returns HTTP 500 on prod for windows >=48h",
			},
			{
				id: "task.1791071379",
				status: "needs_implementation_review",
				rankScore: 8,
				title:
					"Replace POLY_CTF_MERGE_MODE env flags with per-account poly.account:write policy",
			},
			{
				id: "spike.5025",
				status: "needs_research",
				rankScore: 7.47,
				title:
					"Track B: expose parsed event.score in facts-feed.ts and test Kalshi sharp-odds",
			},
		];

		const rendered = renderPolyFoundationalSnapshot({
			strategy: {
				status: "ok",
				data: parseTopStrategyRows(LIVE_SHAPED_STRATEGY_INDEX),
			},
			researchPriors: {
				status: "ok",
				data: parseActiveResearchStrategyRows(LIVE_SHAPED_STRATEGY_INDEX),
			},
			goalProgress: { status: "ok", data: goalProgress },
			roadmapPhases: {
				status: "ok",
				data: parseRoadmapPhases(SAMPLE_ROADMAP),
			},
			queue: { status: "ok", data: queue },
		});

		expect(rendered.bytes).toBeLessThanOrEqual(SNAPSHOT_MAX_BYTES);
		expect(rendered.truncated).toBe(false);
		expect(rendered.markdown).toContain("## Live Poly context");
		expect(rendered.markdown).not.toMatch(/\n## (?!Live Poly context)/);
		expect(rendered.markdown).toContain(
			"### Active research priors (`poly-strategy-index`, score 0)",
		);
		expect(rendered.markdown).toContain("spike.5033");
		expect(rendered.markdown).toContain("spike.5034");
		expect(rendered.markdown).toContain("spike.5035");
		expect(rendered.markdown).toContain("- Stale: fresh_read_slow (12s old)");
		expect(rendered.markdown).toContain(
			"ci-flake-7d=on_track (2.03 %, target <= 5 %)",
		);
		expect(rendered.markdown).toContain(
			"tiny-drift-rate=on_track (0.0023 %, target <= 0.01 %)",
		);
		expect(rendered.markdown).toContain("`goal-fast-reliable-backtesting`");
		expect(rendered.markdown).toContain("Unbound metrics (4)");
	});

	it("renders explicit unavailable markers on failures and enforces <=4096 B cap", () => {
		const degraded = renderPolyFoundationalSnapshot({
			strategy: { status: "unavailable", reason: "strategy_table_unparseable" },
			researchPriors: {
				status: "unavailable",
				reason: "strategy_table_unparseable",
			},
			goalProgress: { status: "unavailable", reason: "timeout" },
			roadmapPhases: { status: "unavailable", reason: "roadmap_missing" },
			queue: { status: "unavailable", reason: "Error" },
		});

		expect(degraded.markdown).toContain(
			"unavailable (strategy_table_unparseable)",
		);
		expect(degraded.markdown).toContain("unavailable (timeout)");
		expect(degraded.markdown).toContain(
			"Roadmap phases: unavailable (roadmap_missing)",
		);
		expect(degraded.markdown).toContain("Open queue: unavailable (Error)");

		const oversizedQueue = Array.from({ length: 80 }, (_, i) => ({
			id: `task.1791071${String(i).padStart(3, "0")}`,
			status: "needs_design",
			rankScore: 10 - i * 0.1,
			title: `Long queue item description ${i} `.repeat(4),
		}));
		const capped = renderPolyFoundationalSnapshot({
			strategy: {
				status: "ok",
				data: parseTopStrategyRows(LIVE_SHAPED_STRATEGY_INDEX),
			},
			researchPriors: { status: "ok", data: [] },
			goalProgress: { status: "unavailable", reason: "timeout" },
			roadmapPhases: {
				status: "ok",
				data: parseRoadmapPhases(SAMPLE_ROADMAP),
			},
			queue: { status: "ok", data: oversizedQueue },
		});
		expect(capped.truncated).toBe(true);
		expect(capped.bytes).toBeLessThanOrEqual(SNAPSHOT_MAX_BYTES);
		expect(capped.markdown).toContain("_Snapshot capped at 4096 bytes._");
		expect(capped.markdown).toContain("- none");
	});
});
