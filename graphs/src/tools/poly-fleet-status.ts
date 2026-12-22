// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-graphs/tools/poly-fleet-status`
 * Purpose: ONE read-only agent tool that returns `poly.fleet-status.v1` (task.1791071233):
 *   the maker status of every account the run's principal can read, in one fixed schema.
 * Scope: Pure contract — name, schemas, description. The app binds execution per request in
 *   `@bootstrap/ai/principal-tool-source`, which runs the same function as
 *   `GET /api/v1/poly/fleet/maker-status`.
 * Invariants:
 *   - SAME_BYTES: on success the output is the fleet value unchanged, in the fleet's key
 *     order; `accounts` and `skipped` are passed through as opaque values.
 *   - PRINCIPAL_NEVER_IN_ARGS: the caller is never an argument.
 *   - NO_FABRICATED_VALUES: when the read fails the output holds only `status` and `message`.
 *   - zod v3: this package speaks the version `@cogni/ai-tools` and the LangChain runtime use;
 *     a v4 schema compiles to an empty JSON Schema through `toToolSpec`.
 * Side-effects: none
 * Links: work/items/task.1791071233
 * @public
 */

import type { BoundTool, ToolContract } from "@cogni/local-ai-tools";
import { z } from "zod";

export const POLY_FLEET_STATUS_TOOL_NAME = "core__poly_fleet_status" as const;

export type PolyFleetStatusToolInput = {
	window_minutes?: number | undefined;
};

export const PolyFleetStatusToolInputSchema: z.ZodType<PolyFleetStatusToolInput> =
	z.object({
		window_minutes: z
			.number()
			.int()
			.min(1)
			.max(360)
			.optional()
			.describe(
				"Window length in minutes, 1 to 360. Default 60. The window ends at the last whole minute.",
			),
	});

export const PolyFleetStatusToolOutputSchema = z.object({
	schema: z
		.literal("poly.fleet-status.v1")
		.optional()
		.describe("Present on success."),
	environment: z.string().optional(),
	served_build: z.string().nullable().optional(),
	read_at: z.string().optional(),
	window: z.unknown().optional(),
	accounts: z
		.array(z.unknown())
		.optional()
		.describe(
			"One status per maker account, each block with its own as_of. A null block always has an errors entry. `quoting_now` is true only when orders were placed in the window.",
		),
	skipped: z
		.array(z.unknown())
		.optional()
		.describe(
			"Readable accounts not in `accounts`, each with a reason: no_maker_control, disabled_over_24h, denied, failed, deadline, over_account_cap.",
		),
	status: z
		.literal("unavailable")
		.optional()
		.describe(
			"Present only when the read failed; then no numbers were returned.",
		),
	message: z.string().optional(),
});

export type PolyFleetStatusToolOutput = z.infer<
	typeof PolyFleetStatusToolOutputSchema
>;

export const polyFleetStatusToolContract: ToolContract<
	typeof POLY_FLEET_STATUS_TOOL_NAME,
	PolyFleetStatusToolInput,
	PolyFleetStatusToolOutput,
	PolyFleetStatusToolOutput
> = {
	name: POLY_FLEET_STATUS_TOOL_NAME,
	description:
		"Read the maker status of every account you can read on this environment, in one fixed schema (poly.fleet-status.v1). " +
		"Use it for any status that cites maker accounts; do not rebuild a status from raw account reads. " +
		"`quoting_now` means orders were placed in the window, nothing else: a ready pod or a healthy slate does not set it. " +
		"A null block always comes with an `errors` entry; report it as a gap, never as zero. " +
		"Accounts not shown are in `skipped` with a reason. Quote the `read_at` with every number.",
	effect: "read_only",
	inputSchema: PolyFleetStatusToolInputSchema,
	outputSchema: PolyFleetStatusToolOutputSchema,
	redact: (output) => output,
	allowlist: [
		"schema",
		"environment",
		"served_build",
		"read_at",
		"window",
		"accounts",
		"skipped",
		"status",
		"message",
	] as const,
};

/** Catalog registration stub; the app binds the runtime per request, closing over the principal. */
export const polyFleetStatusBoundTool: BoundTool<
	typeof POLY_FLEET_STATUS_TOOL_NAME,
	PolyFleetStatusToolInput,
	PolyFleetStatusToolOutput,
	PolyFleetStatusToolOutput
> = {
	contract: polyFleetStatusToolContract,
	implementation: {
		execute: () => {
			throw new Error(
				"PRINCIPAL_NEVER_IN_ARGS: core__poly_fleet_status has no principal-free implementation. " +
					"Resolve it from the per-request source built by @bootstrap/ai/principal-tool-source.",
			);
		},
	},
};
