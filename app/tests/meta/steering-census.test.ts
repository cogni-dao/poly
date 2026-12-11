// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/meta/steering-census`
 * Purpose: Guard the steering census checkpoint cohort (task.1791071041).
 * Scope: Hermetic subprocess runs of scripts/agent/steering-census.py on fixture transcripts.
 * Invariants: FULL_INSTANT_WINDOW, UTC_INSTANT_ORDER, INITIAL_BUNDLE_ONLY, LEDGER_REPRODUCES, BASELINE_FROZEN.
 * Side-effects: Temporary files under the OS temp directory only.
 * Links: scripts/agent/steering-census.py, hub atom poly-cognition-expert
 * @public
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
	timestamp: at.endsWith("Z") ? `2026-12-10T${at}` : `2026-12-10T${at}.000Z`,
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

describe("steering census instants", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "steering-census-instants-"));
	afterAll(() => rmSync(dir, { force: true, recursive: true }));
	const write = (name: string, events: object[]) =>
		writeFileSync(
			path.join(dir, `${name}.jsonl`),
			events.map((e) => JSON.stringify(e)).join("\n"),
		);
	// Before, exactly at and half a second after a Z-suffixed bound; .1Z and .100Z are one instant.
	write("aaaa0000-a", [
		hook(NEW),
		user("02:20:04.900Z", "a1"),
		user("02:20:05Z", "a2"),
		user("02:20:06.1Z", "a3"),
	]);
	write("zzzz0000-z", [
		hook(NEW),
		user("02:20:05.500Z", "z1"),
		user("02:20:06.100Z", "z2"),
	]);
	const ledger = path.join(dir, "instants.jsonl");
	const order = (file: string) =>
		readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l))
			.map((r) => `${r.session_id}@${r.instant}`);

	it("orders by parsed UTC instant, then session, and keeps the exact bound", () => {
		const out = census(
			"--projects",
			path.join(dir, "*.jsonl"),
			"--since",
			"2026-12-10T02:20:05Z",
			"--exposed",
			NEW,
			"--first",
			"20",
			"--ledger",
			ledger,
		);
		expect(out.human_messages).toBe(4);
		expect(order(ledger)).toEqual([
			"aaaa0000-a@2026-12-10T02:20:05.000000+00:00",
			"zzzz0000-z@2026-12-10T02:20:05.500000+00:00",
			"aaaa0000-a@2026-12-10T02:20:06.100000+00:00",
			"zzzz0000-z@2026-12-10T02:20:06.100000+00:00",
		]);
	});

	it("replays the same rows from the ledger and refuses an invalid bound", () => {
		const out = census(
			"--from-ledger",
			ledger,
			"--since",
			"2026-12-10T02:20:05Z",
		);
		expect(out.human_messages).toBe(4);
		expect(() =>
			census("--from-ledger", ledger, "--since", "not-a-time"),
		).toThrow();
	});
});

describe("steering census stop rows", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "steering-census-stops-"));
	afterAll(() => rmSync(dir, { force: true, recursive: true }));
	const said = (at: string, text: string) => ({
		type: "assistant",
		timestamp: `2026-12-11T${at}.000Z`,
		message: { content: [{ type: "text", text }] },
	});
	const asked = (at: string, content: string) => ({
		type: "user",
		timestamp: `2026-12-11T${at}.000Z`,
		message: { content },
	});
	const status = (row: string) =>
		`| item | links | status | next |\n|---|---|---|---|\n${row}\n\n> 👉 **Bottom line —** b.`;
	writeFileSync(
		path.join(dir, "ssss0000-s.jsonl"),
		[
			asked("09:00:00", "go"),
			said("09:01:00", status("| [t](u) | — | 🔵 needs_implement | code |")),
			asked("09:02:00", "keep going"),
			said("09:03:00", "thinking, no block"),
			asked("09:04:00", "status?"),
			said("09:05:00", status("| [t](u) | — | 👉 needs_merge | 👉 merge |")),
		]
			.map((e) => JSON.stringify(e))
			.join("\n"),
	);
	writeFileSync(
		path.join(dir, "tttt0000-t.jsonl"),
		[
			asked("10:00:00", "go"),
			said("10:01:00", status("| [t](u) | — | 👉 needs_implement | code |")),
		]
			.map((e) => JSON.stringify(e))
			.join("\n"),
	);
	const STOPS = path.join(
		REPO,
		"docs/research/steering-census-2026-12-09/stops-baseline.jsonl",
	);

	it("counts each turn-ending status block once, with the hook's rule", () => {
		const out = census(
			"--stops",
			"--projects",
			path.join(dir, "ssss0000-s.jsonl"),
		);
		expect([out.stops, out.agent_row_stops]).toEqual([2, 1]);
	});

	it("drops sessions that started before --started-after", () => {
		const out = census(
			"--stops",
			"--projects",
			path.join(dir, "*.jsonl"),
			"--started-after",
			"2026-12-11T09:30:00Z",
		);
		expect(out.stops).toBe(1);
	});

	it("keeps the frozen stop baseline and its guards", () => {
		const out = census("--stops", "--from-ledger", STOPS);
		expect([out.agent_row_stops, out.stops]).toEqual([113, 150]);
		expect([out.no_block_ends, out.turn_ends]).toEqual([14, 164]);
		expect(out.evaded_row_stops).toBe(31);
	});

	it("counts a relabelled agent-stage row and a bare turn end as guards", () => {
		const out = census("--stops", "--projects", path.join(dir, "*.jsonl"));
		expect([out.turn_ends, out.no_block_ends]).toEqual([4, 1]);
		expect([out.stops, out.evaded_row_stops]).toEqual([3, 1]);
	});
});
