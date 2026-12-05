// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

import { describe, expect, it } from "vitest";
import { renderBundleMarkdown as renderSharedBundleMarkdown } from "@cogni/knowledge-base/cognition-bundle";
import { renderBundleMarkdown } from "@/features/cognition/bundle";

const SESSION_WATCH_GATE = "<watch-gate>Feature caller input</watch-gate>";
const baseInput = {
	node: "4ff8eac1-4eba-4ed0-931b-b1fe4f64713d",
	name: "operator",
	mission: "Coordinate code, deploys, and validation for Cogni nodes.",
	generatedAt: "2026-06-16T19:31:02.838Z",
	origin: "https://test.cognidao.org",
	buildSha: "f52036b33ffecdf5244662e673a0d6d174c50150",
	watchGate: SESSION_WATCH_GATE,
	toolingInvariants: ["Adopt one production work item."],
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

describe("cognition feature composer", () => {
	it("projects worker guidance while preserving the default bundle", () => {
		const orientation = {
			id: "poly-agent-orientation",
			content: [
				"You are the **Poly CTO-agent**: run the node.",
				"Your north star is syntropy.",
				"1. Assume the guide exists.",
				"2. Enter through the domain.",
				"3. Shape the new before you build it.",
				"4. Leave the knowledge better.",
				"5. Knowledge is a tree of linked atoms.",
				"## The agent-contract — breach means invalid agent",
				'<agent-contract version="1">',
				"Human CEO alignment.",
				"<status-contract>Human status table.</status-contract>",
				"</agent-contract>",
				"## Drive the item to done",
				"Claim, implement, validate.",
			].join("\n"),
		};
		const input = { ...baseInput, orientation };
		const original = renderBundleMarkdown(input);
		const worker = renderBundleMarkdown({ ...input, audience: "worker" });
		expect(original).toContain(orientation.content);
		expect(renderBundleMarkdown({ ...input, audience: undefined })).toBe(original);
		for (const required of [
			"Your north star is syntropy.",
			"1. Assume the guide exists.",
			"2. Enter through the domain.",
			"3. Shape the new before you build it.",
			"4. Leave the knowledge better.",
			"5. Knowledge is a tree of linked atoms.",
			"## Drive the item to done",
			"## Goals",
			"## Tooling invariants",
			SESSION_WATCH_GATE,
			"## Knowledge domains",
		]) {
			expect(worker).toContain(required);
		}
		for (const excluded of [
			"CTO-agent",
			"agent-contract",
			"status-contract",
			"Human CEO alignment.",
			"Human status table.",
		]) {
			expect(worker).not.toContain(excluded);
		}
	});

	it("removes a standalone status contract and supports an empty hub for workers", () => {
		const worker = renderBundleMarkdown({
			...baseInput,
			audience: "worker",
			orientation: {
				id: "poly-agent-orientation",
				content: "<status-contract>human only</status-contract>\nShared axioms.",
			},
		});
		expect(worker).toContain("Shared axioms.");
		expect(worker).not.toContain("human only");
		expect(worker).not.toContain("status-contract");
		expect(renderBundleMarkdown({ ...baseInput, audience: "worker" })).toContain(
			"No `operator-agent-orientation` entry yet"
		);
	});

	it("delegates default rendering byte-for-byte to the shared foundation", () => {
		expect(renderBundleMarkdown(baseInput)).toBe(renderSharedBundleMarkdown(baseInput));
	});
});
