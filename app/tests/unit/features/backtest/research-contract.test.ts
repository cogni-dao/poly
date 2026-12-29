// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/backtest/research-contract`
 * Purpose: Pure unit tests for hosted zero-CI research runner schemas,
 *   path/inline validation, and secret scrubbing parity (`task.1791071425`).
 * Scope: Zero I/O.
 * Invariants: STRICT_INPUTS, NODE_PERMISSION_ONLY, NO_SECRETS_IN_OUTPUT.
 * Links: app/src/features/backtest/research-contract.ts, app/src/features/backtest/contract.ts
 * @internal
 */

import { describe, expect, it } from "vitest";
import {
	DISALLOWED_RESEARCH_SCRIPT_PATHS,
	MAX_INLINE_RESEARCH_SCRIPT_BYTES,
	ResearchStartInputSchema,
	scrubBacktestOutput,
	scrubJsonSecrets,
	validateInlineResearchScript,
	validateResearchScriptPath,
} from "@/features/backtest/research-contract";

describe("research-contract validation", () => {
	it("accepts valid committed scriptPath under scripts/quant/ and rejects unsafe or internal paths", () => {
		expect(
			validateResearchScriptPath("scripts/quant/shadow-non-sports-flb.ts"),
		).toEqual({
			ok: true,
			normalizedPath: "scripts/quant/shadow-non-sports-flb.ts",
		});
		expect(validateResearchScriptPath("scripts/quant/foo/bar.mjs").ok).toBe(
			true,
		);

		const badPaths = [
			"",
			"/scripts/quant/foo.ts",
			"scripts/quant/../db/wipe.ts",
			"scripts/quant//foo.ts",
			"scripts/quant/foo.py",
			"scripts/quant/foo.sh",
			"app/src/index.ts",
			"scripts/quant/__inline_research__.ts",
			"scripts/quant/foo\nbar.ts",
			"scripts/quant/~foo.ts",
			"scripts/quant\\foo.ts",
			...DISALLOWED_RESEARCH_SCRIPT_PATHS,
		];
		for (const p of badPaths) {
			expect(validateResearchScriptPath(p).ok, `expected reject: ${p}`).toBe(
				false,
			);
		}
	});

	it("validates inlineScript UTF-8 bounds and NUL byte rejection", () => {
		const ok = validateInlineResearchScript("console.log('hi');");
		expect(ok.ok).toBe(true);
		if (ok.ok) {
			expect(ok.sha256).toMatch(/^[0-9a-f]{64}$/);
			expect(ok.bytes).toBe(18);
		}

		expect(validateInlineResearchScript("   ").ok).toBe(false);
		expect(validateInlineResearchScript("const a = '\0';").ok).toBe(false);
		expect(
			validateInlineResearchScript(
				"a".repeat(MAX_INLINE_RESEARCH_SCRIPT_BYTES + 1),
			).ok,
		).toBe(false);
		expect(
			validateInlineResearchScript("a".repeat(MAX_INLINE_RESEARCH_SCRIPT_BYTES))
				.ok,
		).toBe(true);
	});

	it("enforces XOR between scriptPath and inlineScript, commitSha hex, and arg control-char rules", () => {
		expect(ResearchStartInputSchema.safeParse({}).success).toBe(false);
		expect(
			ResearchStartInputSchema.safeParse({
				scriptPath: "scripts/quant/shadow-non-sports-flb.ts",
				inlineScript: "console.log(1);",
			}).success,
		).toBe(false);

		const okRepo = ResearchStartInputSchema.safeParse({
			scriptPath: "scripts/quant/shadow-non-sports-flb.ts",
			args: ["--cycles", "1"],
		});
		expect(okRepo.success).toBe(true);

		expect(
			ResearchStartInputSchema.safeParse({
				inlineScript: "console.log(1);",
				commitSha: "-flag-injection",
			}).success,
		).toBe(false);
		expect(
			ResearchStartInputSchema.safeParse({
				inlineScript: "console.log(1);",
				commitSha: "a".repeat(40),
			}).success,
		).toBe(true);
		expect(
			ResearchStartInputSchema.safeParse({
				inlineScript: "console.log(1);",
				args: ["bad\narg"],
			}).success,
		).toBe(false);
		expect(
			ResearchStartInputSchema.safeParse({
				inlineScript: "console.log(1);",
				timeoutSeconds: 901,
			}).success,
		).toBe(false);
		expect(
			ResearchStartInputSchema.safeParse({
				inlineScript: "console.log(1);",
				heapMb: 4096,
			}).success,
		).toBe(false);
		expect(
			ResearchStartInputSchema.safeParse({
				inlineScript: "console.log(1);",
				extraField: true,
			}).success,
		).toBe(false);
	});

	it("scrubs all 7 newly added secret env names in logs and preserves valid JSON structure", () => {
		const secretNames = [
			"EXECD_ACCESS_TOKEN",
			"NODE_AI_OPERATOR_KEY",
			"GH_TOKEN",
			"GITHUB_TOKEN",
			"COGNI_NODE_API_KEY",
			"DATABASE_URL",
			"AWS_SESSION_TOKEN",
		];
		for (const name of secretNames) {
			const scrubbed = scrubBacktestOutput(`${name}=supersecretvalue123`);
			expect(scrubbed, name).not.toContain("supersecretvalue123");
			expect(scrubbed, name).toContain("[REDACTED]");
		}

		const jsonInput = {
			ok: true,
			count: 42,
			nested: {
				leak: "COGNI_NODE_API_KEY=cogni_ag_sk_v1_secretvalue999",
				list: ["GH_TOKEN=ghp_123456789012345678901234567890123456"],
			},
		};
		const scrubbedJson = scrubJsonSecrets(jsonInput) as typeof jsonInput;
		expect(scrubbedJson.ok).toBe(true);
		expect(scrubbedJson.count).toBe(42);
		expect(scrubbedJson.nested.leak).toBe("[REDACTED]");
		expect(scrubbedJson.nested.list[0]).toBe("[REDACTED]");
		expect(JSON.parse(JSON.stringify(scrubbedJson))).toEqual(scrubbedJson);
	});
});
