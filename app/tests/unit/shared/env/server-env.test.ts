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
	resolveResearchPrewarmState,
	serverSchema,
} from "@/shared/env/server-env";

const ORIGINAL_ENV = process.env;

describe("resolveResearchPrewarmEnabled (task.1791071276)", () => {
	it.each([
		[undefined, "production", true, null],
		[undefined, "preview", false, "non_prod_default"],
		[undefined, "candidate-a", false, "non_prod_default"],
		[undefined, undefined, false, "non_prod_default"],
		["true", "production", true, null],
		["true", "preview", true, null],
		["true", "candidate-a", true, null],
		["true", undefined, true, null],
		["false", "production", false, "env_disabled"],
		["false", "preview", false, "env_disabled"],
		["false", "candidate-a", false, "env_disabled"],
		["false", undefined, false, "env_disabled"],
	] as const)(
		"rawFlag=%s deployEnvironment=%s -> %s (%s)",
		(rawFlag, deployEnvironment, expected, expectedReason) => {
			expect(resolveResearchPrewarmEnabled(rawFlag, deployEnvironment)).toBe(
				expected,
			);
			expect(resolveResearchPrewarmState(rawFlag, deployEnvironment)).toEqual({
				enabled: expected,
				reason: expectedReason,
			});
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
		["production", undefined, true, null],
		["production", "", true, null],
		["preview", undefined, false, "non_prod_default"],
		["preview", "", false, "non_prod_default"],
		["candidate-a", undefined, false, "non_prod_default"],
		[undefined, undefined, false, "non_prod_default"],
		["preview", "true", true, null],
		["candidate-a", "true", true, null],
		["production", "false", false, "env_disabled"],
	] as const)(
		"DEPLOY_ENVIRONMENT=%s POLY_RESEARCH_PREWARM_ENABLED=%s -> %s (%s)",
		async (deployEnv, rawFlag, expected, expectedReason) => {
			if (deployEnv !== undefined) {
				process.env.DEPLOY_ENVIRONMENT = deployEnv;
			}
			if (rawFlag !== undefined) {
				process.env.POLY_RESEARCH_PREWARM_ENABLED = rawFlag;
			}
			const { serverEnv } = await import("@/shared/env/server-env");
			const env = serverEnv();
			expect(env.POLY_RESEARCH_PREWARM_ENABLED).toBe(expected);
			expect(env.POLY_RESEARCH_PREWARM_DISABLED_REASON).toBe(expectedReason);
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
