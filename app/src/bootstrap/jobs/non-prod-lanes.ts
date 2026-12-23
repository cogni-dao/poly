// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/non-prod-lanes`
 * Purpose: Which deploy lanes are non-production, for background writers that only duplicate
 *   production's data (task.1791071253).
 * Scope: One const and one predicate. No imports, so the container and tests load it cheaply.
 * Invariants: LANE_IN_CODE: plain config, not a secret and not an env var. NAMED_LANES_ONLY: only
 *   the two names below are non-prod; `production`, `local`, unset and any other value are not,
 *   so a missing or odd `DEPLOY_ENVIRONMENT` can never switch a production writer off.
 * Side-effects: none
 * Links: .cogni/secrets-catalog.yaml (POLY_TRADER_OBSERVATION_WRITER_ENABLED: by custody the
 *   preview and candidate-a databases live on the production VM, bug.5206)
 * @internal
 */

/** Lanes whose databases share the production Postgres VM (bug.5206). */
export const NON_PROD_LANES: ReadonlySet<string> = new Set([
	"preview",
	"candidate-a",
]);

/** True only for the named non-prod lanes; `undefined` and unknown values are never non-prod. */
export function isNonProdLane(deployEnvironment: string | undefined): boolean {
	return (
		deployEnvironment !== undefined && NON_PROD_LANES.has(deployEnvironment)
	);
}
