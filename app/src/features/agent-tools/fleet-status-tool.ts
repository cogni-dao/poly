// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/agent-tools/fleet-status-tool`
 * Purpose: Runner for `core__poly_fleet_status` (task.1791071233): run the fleet read for the
 *   run's principal and return its value unchanged.
 * Scope: Transport only. The fleet function is injected as a closure that already holds the
 *   principal, the app-role database and the request context.
 * Invariants:
 *   - SAME_BYTES: on success the output is exactly what `GET /api/v1/poly/fleet/maker-status`
 *     returns for the same principal, window and environment.
 *   - NO_FABRICATED_VALUES: a failed read is `{status: "unavailable", message}`, no numbers.
 *   - NEVER_THROWS: every fault becomes the typed unavailable output.
 * Side-effects: IO only through the injected `run`.
 * Links: work/items/task.1791071233
 * @public
 */

import type {
	PolyFleetStatusToolInput,
	PolyFleetStatusToolOutput,
} from "@cogni/poly-graphs";
import {
	POLY_FLEET_STATUS_DEFAULT_WINDOW_MINUTES,
	type PolyFleetStatus,
	type PolyFleetStatusQuery,
} from "@cogni/poly-node-contracts";

export type PolyFleetStatusToolDeps = {
	readonly run: (query: PolyFleetStatusQuery) => Promise<PolyFleetStatus>;
};

export async function runPolyFleetStatusTool(
	deps: PolyFleetStatusToolDeps,
	input: PolyFleetStatusToolInput,
): Promise<PolyFleetStatusToolOutput> {
	try {
		return await deps.run({
			window_minutes:
				input.window_minutes ?? POLY_FLEET_STATUS_DEFAULT_WINDOW_MINUTES,
		});
	} catch {
		return {
			status: "unavailable",
			message:
				"The fleet status read failed inside Poly. This says nothing about the accounts. Report a gap and no numbers.",
		};
	}
}
