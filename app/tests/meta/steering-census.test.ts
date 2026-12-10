// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/meta/steering-census`
 * Purpose: Guard the steering census checkpoint cohort (task.1791071041).
 * Scope: Hermetic subprocess runs of scripts/agent/steering-census.py on fixture transcripts.
 * Invariants: FULL_INSTANT_WINDOW, INITIAL_BUNDLE_ONLY, LEDGER_REPRODUCES, BASELINE_FROZEN.
 * Side-effects: Temporary files under the OS temp directory only.
 * Links: scripts/agent/steering-census.py, hub atom poly-cognition-expert
 * @public
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const REPO = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const CENSUS = path.join(REPO, "scripts/agent/steering-census.py");
const BASELINE = path.join(
	REPO,
	"docs/research/steering-census-2026-12-09/baseline.jsonl",
);
const DIR = mkdtempSync(path.join(tmpdir(), "steering-census-"));
afterAll(() => rmSync(DIR, { force: true, recursive: true }));

const NEW = "Drive to a KPI result";
const MERGE = "2026-12-10T02:20:05";
const hook = (text: string) => ({
	type: "attachment",
	attachment: {
		type: "hook_additional_context",
		hookEvent: "SessionStart",
		content: [`COGNI COGNITION part 1. ${text}`],
	},
});
const user = (at: string, content: string) => ({
	type: "user",
	timestamp: `2026-12-10T${at}.000Z`,
	message: { content },
});
function transcript(name: string, events: object[]) {
	writeFileSync(
		path.join(DIR, `${name}.jsonl`),
		events.map((e) => JSON.stringify(e)).join("\n"),
	);
}
function census(...args: string[]) {
	const out = execFileSync("python3", ["-I", CENSUS, ...args])
		.toString()
		.trim()
		.split("\n");
	return JSON.parse(out[out.length - 1] ?? "{}");
}

// Included: the initial bundle has the new sentence; the 02:20:03 message precedes the merge.
transcript("aaaa1111-new", [
	hook(NEW),
	user("02:20:03", "status?"),
	user("02:20:10", "status?"),
	user("02:21:00", "approved"),
]);
// Excluded: old initial bundle, even though a later resume hook carries the new sentence.
transcript("bbbb2222-old", [
	hook("Drive to a result"),
	user("02:20:30", "keep going"),
	hook(NEW),
	user("02:22:00", "keep going"),
]);
// Excluded: no initial bundle; a resume hook after the first prompt cannot admit it.
transcript("cccc3333-none", [
	user("02:20:40", "keep going"),
	hook(NEW),
	user("02:23:00", "keep going"),
]);

describe("steering census checkpoint cohort", () => {
	const ledger = path.join(DIR, "cohort.jsonl");
	const args = [
		"--projects",
		path.join(DIR, "*.jsonl"),
		"--since",
		MERGE,
		"--exposed",
		NEW,
		"--first",
		"20",
	];

	it("keeps only initial-bundle sessions and same-minute messages after the merge", () => {
		const out = census(...args, "--ledger", ledger);
		expect(out.sessions).toBe(1);
		expect(out.human_messages).toBe(2);
		expect(out.drive_failures).toBe(1);
	});

	it("reproduces the same cohort from the frozen ledger", () => {
		const out = census("--from-ledger", ledger, "--since", MERGE);
		expect([out.human_messages, out.drive_failures]).toEqual([2, 1]);
	});

	it("keeps the frozen baseline at 130 of 331", () => {
		const out = census("--from-ledger", BASELINE);
		expect([out.drive_failures, out.human_messages]).toEqual([130, 331]);
	});
});
