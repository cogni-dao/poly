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
	parseResearchListQuery,
	parseResearchPathSegments,
	parseResearchReadQuery,
	projectResearchResultPath,
	ResearchLabelSchema,
	ResearchStartInputSchema,
	ResearchVerdictSchema,
	ResearchVerticalSchema,
	ResearchWorkItemIdSchema,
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

	it("validates workItemId, vertical, verdict, and label metadata schemas", () => {
		expect(ResearchWorkItemIdSchema.safeParse("task.1791071447").success).toBe(
			true,
		);
		expect(ResearchWorkItemIdSchema.safeParse("bug.5383").success).toBe(true);
		expect(ResearchWorkItemIdSchema.safeParse("bad.123").success).toBe(false);
		expect(
			ResearchWorkItemIdSchema.safeParse(`task.${"a".repeat(65)}`).success,
		).toBe(false);
		expect(ResearchVerticalSchema.safeParse("sports_mm").success).toBe(true);
		expect(ResearchVerticalSchema.safeParse("bad\nctrl").success).toBe(false);
		expect(ResearchVerdictSchema.safeParse("PASS").success).toBe(true);
		expect(ResearchVerdictSchema.safeParse("x".repeat(65)).success).toBe(false);
		expect(ResearchLabelSchema.safeParse("cand-0147-proof").success).toBe(true);
		expect(ResearchLabelSchema.safeParse("bad\x7f").success).toBe(false);

		expect(
			ResearchStartInputSchema.safeParse({
				inlineScript: "console.log(1);",
				workItemId: "task.1791071447",
				vertical: "infra_smoke",
				verdict: "PASS",
				label: "smoke",
			}).success,
		).toBe(true);
		expect(
			ResearchStartInputSchema.safeParse({
				inlineScript: "console.log(1);",
				workItemId: "invalid-id",
			}).success,
		).toBe(false);
	});

	it("parses list query filters (limit 1..100, rejects duplicates and invalid values)", () => {
		expect(parseResearchListQuery(new URLSearchParams())).toEqual({
			ok: true,
			query: { limit: 20 },
		});
		expect(
			parseResearchListQuery(
				new URLSearchParams(
					"limit=100&label=smoke&workItemId=task.1791071447&verdict=PASS&vertical=infra",
				),
			),
		).toEqual({
			ok: true,
			query: {
				limit: 100,
				label: "smoke",
				workItemId: "task.1791071447",
				verdict: "PASS",
				vertical: "infra",
			},
		});
		expect(parseResearchListQuery(new URLSearchParams("limit=0")).ok).toBe(
			false,
		);
		expect(parseResearchListQuery(new URLSearchParams("limit=101")).ok).toBe(
			false,
		);
		expect(parseResearchListQuery(new URLSearchParams("limit=abc")).ok).toBe(
			false,
		);
		expect(
			parseResearchListQuery(new URLSearchParams("limit=10&limit=20")).ok,
		).toBe(false);
		expect(
			parseResearchListQuery(new URLSearchParams("label=a&label=b")).ok,
		).toBe(false);
		expect(
			parseResearchListQuery(new URLSearchParams("workItemId=nope")).ok,
		).toBe(false);
	});

	it("validates read query projections, canonical path segments, and mutual exclusions", () => {
		expect(parseResearchReadQuery(new URLSearchParams("fields=meta"))).toEqual({
			ok: true,
			query: {
				includeOutput: false,
				fields: "meta",
				path: null,
				pathSegments: null,
			},
		});
		expect(
			parseResearchReadQuery(new URLSearchParams("path=nested.items.1")),
		).toEqual({
			ok: true,
			query: {
				includeOutput: false,
				fields: null,
				path: "nested.items.1",
				pathSegments: ["nested", "items", "1"],
			},
		});

		const rejected = [
			"fields=full",
			"fields=",
			"fields=meta&fields=meta",
			"fields=meta&path=a",
			"fields=meta&include=output",
			"path=a&include=output",
			"path=a&path=b",
			"path=",
			`path=${"a".repeat(257)}`,
			`path=${Array.from({ length: 17 }, () => "a").join(".")}`,
			"path=items.-1",
			"path=items.01",
			"path=__proto__.polluted",
			"path=constructor",
			"path=prototype",
			"path=toString",
			"path=valueOf",
			"path=hasOwnProperty",
		];
		for (const qs of rejected) {
			expect(
				parseResearchReadQuery(new URLSearchParams(qs)).ok,
				`expected reject: ${qs}`,
			).toBe(false);
		}
		expect(parseResearchPathSegments("items.0").ok).toBe(true);
	});

	it("projects nested objects, canonical array indexes, null leaves, and missing/unsafe keys", () => {
		const root = {
			nested: { items: ["alpha", "beta"], empty: null, numStr: "42" },
		};
		expect(projectResearchResultPath(root, ["nested", "items", "1"])).toEqual({
			found: true,
			value: "beta",
		});
		expect(projectResearchResultPath(root, ["nested", "empty"])).toEqual({
			found: true,
			value: null,
		});
		expect(projectResearchResultPath(root, ["nested", "numStr"])).toEqual({
			found: true,
			value: "42",
		});
		expect(projectResearchResultPath(root, ["nested", "missing"])).toEqual({
			found: false,
			value: null,
		});
		expect(projectResearchResultPath(root, ["nested", "items", "5"])).toEqual({
			found: false,
			value: null,
		});
		expect(projectResearchResultPath(root, ["nested", "items", "01"])).toEqual({
			found: false,
			value: null,
		});
		expect(projectResearchResultPath(root, ["toString"])).toEqual({
			found: false,
			value: null,
		});
		expect(projectResearchResultPath(root, ["__proto__"])).toEqual({
			found: false,
			value: null,
		});
	});
});
