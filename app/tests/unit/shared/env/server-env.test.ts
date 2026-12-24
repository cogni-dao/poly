// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/shared/env/server-env`
 * Purpose: Verify per-environment default and explicit overrides for
 *   `POLY_RESEARCH_PREWARM_ENABLED` (task.1791071276) while keeping
 *   `serverSchema` a `ZodObject` with working `.shape` / `.pick`.
 * Scope: Unit — pure helper plus `serverEnv()` parsing with isolated `process.env`.
 * Invariants: Unset/empty defaults to `DEPLOY_ENVIRONMENT === "production"`;
 *   explicit `"true"` / `"false"` wins on every lane; invalid values fail fast.
 * Side-effects: Mutates cloned `process.env` per test and restores after each.
 * Links: src/shared/env/server-env.ts, work/items/task.1791071276
 * @internal
 */

import { BASE_VALID_ENV } from "@tests/_fixtures/env/base-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	resolveResearchPrewarmEnabled,
	serverSchema,
} from "@/shared/env/server-env";

const ORIGINAL_ENV = process.env;

describe("resolveResearchPrewarmEnabled (task.1791071276)", () => {
	it.each([
		[undefined, "production", true],
		[undefined, "preview", false],
		[undefined, "candidate-a", false],
		[undefined, undefined, false],
		["true", "production", true],
		["true", "preview", true],
		["true", "candidate-a", true],
		["true", undefined, true],
		["false", "production", false],
		["false", "preview", false],
		["false", "candidate-a", false],
		["false", undefined, false],
	] as const)(
		"rawFlag=%s deployEnvironment=%s -> %s",
		(rawFlag, deployEnvironment, expected) => {
			expect(resolveResearchPrewarmEnabled(rawFlag, deployEnvironment)).toBe(
				expected,
			);
		},
	);
});

describe("serverEnv POLY_RESEARCH_PREWARM_ENABLED resolution (task.1791071276)", () => {
	beforeEach(() => {
		vi.resetModules();
		process.env = { ...ORIGINAL_ENV, ...BASE_VALID_ENV };
		delete process.env.DEPLOY_ENVIRONMENT;
		delete process.env.POLY_RESEARCH_PREWARM_ENABLED;
	});

	afterEach(() => {
		process.env = ORIGINAL_ENV;
	});

	it.each([
		["production", undefined, true],
		["production", "", true],
		["preview", undefined, false],
		["preview", "", false],
		["candidate-a", undefined, false],
		[undefined, undefined, false],
		["preview", "true", true],
		["candidate-a", "true", true],
		["production", "false", false],
	] as const)(
		"DEPLOY_ENVIRONMENT=%s POLY_RESEARCH_PREWARM_ENABLED=%s -> %s",
		async (deployEnv, rawFlag, expected) => {
			if (deployEnv !== undefined) {
				process.env.DEPLOY_ENVIRONMENT = deployEnv;
			}
			if (rawFlag !== undefined) {
				process.env.POLY_RESEARCH_PREWARM_ENABLED = rawFlag;
			}
			const { serverEnv } = await import("@/shared/env/server-env");
			expect(serverEnv().POLY_RESEARCH_PREWARM_ENABLED).toBe(expected);
		},
	);

	it("keeps serverSchema as a ZodObject supporting .shape and .pick and rejects invalid flag values", async () => {
		expect(
			serverSchema.shape.POLY_RESEARCH_PREWARM_ENABLED.parse(""),
		).toBeUndefined();
		expect(
			serverSchema.pick({ POLY_RESEARCH_PREWARM_ENABLED: true }).parse({
				POLY_RESEARCH_PREWARM_ENABLED: "false",
			}),
		).toEqual({ POLY_RESEARCH_PREWARM_ENABLED: "false" });

		process.env.POLY_RESEARCH_PREWARM_ENABLED = "yes";
		const { EnvValidationError, serverEnv } = await import(
			"@/shared/env/server-env"
		);
		try {
			serverEnv();
			expect.fail("Expected serverEnv() to throw EnvValidationError");
		} catch (error) {
			expect(error).toBeInstanceOf(EnvValidationError);
			const envError = error as InstanceType<typeof EnvValidationError>;
			expect(envError.meta.invalid).toContain("POLY_RESEARCH_PREWARM_ENABLED");
		}
	});
});
