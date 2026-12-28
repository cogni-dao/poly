// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/cognition-bundle`
 * Purpose: Unit tests for the cognition bundle markdown renderer.
 * Scope: Pure rendering only; route IO and hub reads are validated separately.
 * Invariants: Session-start heading is human node identity first, deploy SHA as metadata,
 *   and NO_COGNITION_IN_CODE (no code-owned invariants, watch gate, or legacy directive tails).
 * Side-effects: none
 * Links: src/app/api/v1/cognition/_bundle.ts, subtask.5020
 * @public
 */

import { describe, expect, it } from "vitest";
import {
	hasAgentContract,
	renderBundleMarkdown,
} from "@/app/api/v1/cognition/_bundle";

const baseInput = {
	node: "4ff8eac1-4eba-4ed0-931b-b1fe4f64713d",
	name: "operator",
	mission: "Coordinate code, deploys, and validation for Cogni nodes.",
	generatedAt: "2026-06-16T19:31:02.838Z",
	origin: "https://test.cognidao.org",
	buildSha: "f52036b33ffecdf5244662e673a0d6d174c50150",
	skillsIndex: [
		{
			id: "node-launch-handoff",
			title: "Node launch handoff",
			entryType: "guide",
			domain: "infrastructure",
		},
	],
	domainPointers: [
		{
			domain: "infrastructure",
			entryCount: 7,
			description: "Runtime and deploy knowledge.",
		},
	],
	orientation: null,
	goals: { status: "ok", goals: [] },
} as const;

describe("renderBundleMarkdown", () => {
	it("renders name, mission, counts, and load time while demoting build SHA", () => {
		const markdown = renderBundleMarkdown(baseInput);

		const [heading, blank, subtitle, spacer, delivered] = markdown.split("\n");

		expect(heading).toBe("# operator — Cogni Session Cognition");
		expect(blank).toBe("");
		expect(subtitle).toBe(
			"> Coordinate code, deploys, and validation for Cogni nodes. · 1 skills · 1 domains · loaded 2026-06-16 19:31",
		);
		expect(spacer).toBe(">");
		expect(delivered).toContain("node `4ff8eac1-4eba-4ed0-931b-b1fe4f64713d`");
		expect(delivered).toContain(
			"build `f52036b33ffecdf5244662e673a0d6d174c50150`",
		);
		expect(heading).not.toContain("f52036b3");
	});

	it("surfaces the derived candidate (flight + validate) URL for the node", () => {
		// operator is the primary test apex...
		expect(renderBundleMarkdown(baseInput)).toContain(
			"https://test.cognidao.org",
		);
		// ...every other node is a slugged test host.
		expect(renderBundleMarkdown({ ...baseInput, name: "poly" })).toContain(
			"https://poly-test.cognidao.org",
		);
	});

	it("always renders the node-relative work-item write seam", () => {
		const markdown = renderBundleMarkdown({
			...baseInput,
			name: "poly",
			origin: "https://poly.cognidao.org",
			orientation: {
				id: "poly-agent-orientation",
				content: "Poly node operating map.",
			},
		});

		expect(markdown).toContain("## Work items — this node's own ledger");
		expect(markdown).toContain(
			"POST https://poly.cognidao.org/api/v1/work/items",
		);
		expect(markdown).toContain(
			"PATCH https://poly.cognidao.org/api/v1/work/items/{id}",
		);
		expect(markdown).toContain(
			'{"reason":"<why, at most 25 words>","cites":[{"id":"<atom>"}],"set":{...}}',
		);
	});

	it("omits code-owned invariants, watch gate, and legacy directive tails (NO_COGNITION_IN_CODE, subtask.5020)", () => {
		const markdown = renderBundleMarkdown({
			...baseInput,
			origin: "https://poly.cognidao.org",
		});

		expect(markdown).not.toContain("## Tooling invariants");
		expect(markdown).not.toContain("## Watch an async gate");
		expect(markdown).not.toContain("<watch-gate");
		expect(markdown).not.toContain("Recall the hub");
		expect(markdown).not.toContain("refine in place > write new");
		expect(markdown).not.toContain("Adopt over create.");
	});

	it("links the lean goals read and drops the flat skills table (task.0223)", () => {
		const markdown = renderBundleMarkdown(baseInput);

		expect(markdown).toContain("/api/v1/metrics/goals?history=none");
		expect(markdown).not.toContain("## Skills index");
		expect(markdown).toContain("## Operator guidance — explicit reads");
	});

	it("renders the current-node orientation entry IN FULL before goals and navigation", () => {
		const fullOrientation = [
			"**USE WHEN:** first read of every operator session.",
			"",
			"## Mission",
			"Operator is the agentic git-manager. Edit nodes/operator/app.",
			"",
			"## Principles",
			"- Recall before write, refine over extend.",
		].join("\n");
		const markdown = renderBundleMarkdown({
			...baseInput,
			orientation: {
				id: "operator-agent-orientation",
				content: fullOrientation,
			},
		});

		expect(markdown).toContain("## Orientation — recall this first");
		// The whole entry body is inlined, not a truncated excerpt — every section
		// survives, including ones past the old 480-char first-paragraph cut.
		expect(markdown).toContain(fullOrientation);
		expect(markdown).toContain("## Mission");
		expect(markdown).toContain("- Recall before write, refine over extend.");
		// No second-recall footer: the bootstrap IS the orientation.
		expect(markdown).not.toContain("for the full context");
		// Map comes before navigation frame.
		expect(markdown.indexOf("## Orientation — recall this first")).toBeLessThan(
			markdown.indexOf("## Operator guidance — explicit reads"),
		);
	});

	it("prompts seeding an orientation entry when none exists", () => {
		const markdown = renderBundleMarkdown(baseInput);

		expect(markdown).toContain("## Orientation — recall this first");
		expect(markdown).toContain("No `operator-agent-orientation` entry yet");
	});
});

describe("hasAgentContract", () => {
	it("returns true for a non-empty paired block with or without attributes", () => {
		expect(
			hasAgentContract("<agent-contract>\nRule 1.\n</agent-contract>"),
		).toBe(true);
		expect(
			hasAgentContract('<agent-contract version="2">Act.</agent-contract>'),
		).toBe(true);
	});

	it("returns false for empty, whitespace-only, prefixed, unclosed, or absent tags", () => {
		expect(hasAgentContract("<agent-contract></agent-contract>")).toBe(false);
		expect(hasAgentContract("<agent-contract>  \n\t </agent-contract>")).toBe(
			false,
		);
		expect(
			hasAgentContract("<agent-contract-extra>Nope</agent-contract>"),
		).toBe(false);
		expect(hasAgentContract("<agent-contract>Unclosed")).toBe(false);
		expect(hasAgentContract("Plain orientation text.")).toBe(false);
	});

	it("keeps scanning past an empty block or false-prefix tag to find a real block", () => {
		expect(
			hasAgentContract(
				"<agent-contract-extra>x</agent-contract><agent-contract> </agent-contract><agent-contract>Real</agent-contract>",
			),
		).toBe(true);
	});
});
