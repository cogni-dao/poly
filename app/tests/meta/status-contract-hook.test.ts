// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/meta/status-contract-hook`
 * Purpose: Guard the Stop hook that refuses a premature stop (task.1791071041).
 * Scope: Hermetic subprocess runs of scripts/agent/validate-status-contract.sh.
 * Invariants: BLOCK_OPEN_AGENT_ROWS, ALLOW_HUMAN_GATE_OR_GREEN, FORMAT_WARN_ONLY, BOUNDED_BLOCKS.
 * Side-effects: One counter file per test session under a temporary TMPDIR.
 * Links: .claude/settings.json, scripts/agent/validate-status-contract.sh
 * @public
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.resolve(
	TEST_DIR,
	"../../../scripts/agent/validate-status-contract.sh",
);
const TMP = mkdtempSync(path.join(tmpdir(), "cogni-stop-hook-"));
afterAll(() => rmSync(TMP, { force: true, recursive: true }));

function block(rows: string, bottom: string): string {
	return [
		"| 🎯 **Goal** | — |",
		"|---|---|",
		"",
		"| item | links | status | next |",
		"|---|---|---|---|",
		rows,
		"",
		`> ${bottom} **Bottom line —** text.`,
	].join("\n");
}

function stop(message: string, session = "s") {
	const out = execFileSync("bash", [HOOK], {
		input: JSON.stringify({
			session_id: session,
			last_assistant_message: message,
		}),
		env: { ...process.env, TMPDIR: TMP },
	}).toString();
	return out.trim() ? JSON.parse(out) : {};
}

describe("status-contract Stop hook", () => {
	it("blocks a stop while a row still has agent work", () => {
		const out = stop(
			block("| task.1 | PR | 🔵 needs_implement | flight |", "🔵"),
			"a",
		);
		expect(out.decision).toBe("block");
		expect(out.reason).toContain("task.1");
	});

	it("allows a stop when every row waits on 👉 or the Bottom line is 🟢", () => {
		expect(
			stop(block("| task.1 | PR | 👉 | 👉 needs you: merge |", "👉"), "b"),
		).toEqual({});
		expect(stop(block("| task.1 | PR | 🔵 | close |", "🟢"), "c")).toEqual({});
	});

	it("reads 🟢 and 👉 only from their own cells, not anywhere in the line", () => {
		expect(
			stop(block("| task.1 | PR | 🔵 | flight |", "🔵 not 🟢 yet,"), "f")
				.decision,
		).toBe("block");
		expect(
			stop(block("| task.1 | [👉](x) | 🔵 | flight, 🟢 soon |", "🔵"), "g")
				.decision,
		).toBe("block");
	});

	it("only warns on format", () => {
		const out = stop("Should I continue?", "d");
		expect(out.decision).toBeUndefined();
		expect(out.systemMessage).toContain("Goal row");
	});

	it("lets the stop through after three blocks in a row", () => {
		const watching = block("| task.1 | CI | 👀 | ci |", "👀");
		for (let i = 0; i < 3; i++)
			expect(stop(watching, "e").decision).toBe("block");
		const out = stop(watching, "e");
		expect(out.decision).toBeUndefined();
		expect(out.systemMessage).toContain("premature stop");
	});
});
