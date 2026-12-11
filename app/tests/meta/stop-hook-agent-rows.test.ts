// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/meta/stop-hook-agent-rows`
 * Purpose: Guard the Stop hook that refuses a turn ending on agent work (task.1791071071).
 * Scope: Hermetic subprocess runs of scripts/agent/validate-status-contract.sh with fixture Stop inputs.
 * Invariants: AGENT_ROW_BLOCKS, HUMAN_GATE_PASSES, NEXT_CELL_IGNORED, BOUNDED_PUSHES, NO_BLOCK_WITHOUT_TABLE.
 * Side-effects: Temporary files under the OS temp directory only.
 * Links: scripts/agent/validate-status-contract.sh, hub atom poly-cognition-expert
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
const HOOK = path.join(REPO, "scripts/agent/validate-status-contract.sh");
const DIR = mkdtempSync(path.join(tmpdir(), "stop-hook-"));
afterAll(() => rmSync(DIR, { force: true, recursive: true }));

function block(...rows: string[]) {
	return [
		"| 🎯 **Goal** | g |",
		"|---|---|",
		"| **Status · Not proven** | 🔴 needs_closeout · — |",
		"",
		"| item | links | status | next |",
		"|---|---|---|---|",
		...rows,
		"",
		"> 👉 **Bottom line —** done.",
	].join("\n");
}
function stop(
	message: string,
	session = "s1",
	env: Record<string, string> = {},
	active = false,
) {
	const out = execFileSync("bash", [HOOK], {
		input: JSON.stringify({
			last_assistant_message: message,
			session_id: session,
			stop_hook_active: active,
		}),
		env: { ...process.env, TMPDIR: DIR, ...env },
	}).toString();
	return out.trim() ? JSON.parse(out) : {};
}

describe("Stop hook: a turn cannot end on agent work", () => {
	it("blocks a row whose status is 🔵, 👀 or 🔴 and names it", () => {
		for (const s of [
			"🔵 needs_triage",
			"👀 needs_validation",
			"🔴 needs_design",
		]) {
			const out = stop(
				block(`| [task.1 — x](u) | — | ${s} | file it |`),
				`a-${s}`,
			);
			expect(out.decision).toBe("block");
			expect(out.reason).toContain("[task.1 — x](u)");
		}
	});

	it("passes a block whose rows are only 👉, ⏳ or 🟢", () => {
		const out = stop(
			block(
				"| [task.1 — x](u) | — | 👉 needs_merge | 👉 needs you: merge |",
				"| [task.2 — y](u) | — | ⏳ needs_closeout | reading due 2026-12-18 |",
				"| [task.3 — z](u) | — | 🟢 done | — |",
			),
			"b",
		);
		expect(out.decision).toBeUndefined();
	});

	it("reads only the status column, so emoji in next never block", () => {
		const out = stop(
			block("| [task.1 — x](u) | — | 👉 needs_merge | 👀 [gate](u) · 🔵 later |"),
			"c",
		);
		expect(out.decision).toBeUndefined();
	});

	it("lets the stop through after the push budget, then a new turn resets it", () => {
		const msg = block(
			"| [task.1 — x](u) | — | 🔵 needs_implement | code |",
		);
		const env = { COGNI_STOP_MAX_BLOCKS: "2" };
		expect(stop(msg, "d", env, false).decision).toBe("block");
		expect(stop(msg, "d", env, true).decision).toBe("block");
		const third = stop(msg, "d", env, true);
		expect(third.decision).toBeUndefined();
		expect(third.systemMessage).toContain("after 2 pushes");
		expect(stop(msg, "d", env, false).decision).toBe("block");
	});

	it("treats a counter that is not a number as zero", () => {
		writeFileSync(path.join(DIR, "cogni-stop-blocks-g"), "a[$(exit 3)]=1");
		const msg = block(
			"| [task.1 — x](u) | — | 🔵 needs_implement | code |",
		);
		expect(stop(msg, "g", {}, true).decision).toBe("block");
	});

	it("never blocks a status table that is not the status block", () => {
		const out = stop(
			"| check | status |\n|---|---|\n| build | 🔴 fail |",
			"h",
		);
		expect(out.decision).toBeUndefined();
	});

	it("never blocks a message without an items table", () => {
		const out = stop("Plain answer with 🔵 and 🔴 in prose.", "e");
		expect(out.decision).toBeUndefined();
		expect(out.systemMessage).toContain("non-blocking");
	});
});
