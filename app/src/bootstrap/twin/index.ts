// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/twin`
 * Purpose: The process-wide public twin-source stamp service (task.1791071152, hub atom
 *   `production-twin`), bound to this environment's named source.
 * Scope: Composition only. The route calls `getTwinSourceService()`, or `getArmStampService(alias)`
 *   for one named paper arm (task.1791071166).
 * Invariants:
 *   - NAMED_SOURCE_ONLY: an environment with no named source gets a service that reads nothing.
 *   - NODE_AI_ON_APP_ROLE: every read is a capability read as `node-ai` on the app role.
 * Side-effects: none at import
 * Links: https://poly.cognidao.org/knowledge/production-twin
 * @internal
 */

import { createNodeAiAlgorithmNetPnlReader } from "@/bootstrap/algorithm-net-pnl-node-ai-reader";
import { resolveAppDb } from "@/bootstrap/container";
import { getExecutionVenueResolver } from "@/bootstrap/poly-execution-venue";
import { serverEnv } from "@/shared/env/server-env";
import { makeLogger } from "@/shared/observability";
import { armAccountFor, twinSourceAccountFor } from "./bindings";
import { createNodeAiMakerReads } from "./node-ai-maker-reads";
import {
	createTwinSourceService,
	type TwinSourceService,
} from "./twin-source-service";

let service: TwinSourceService | null = null;
const armServices = new Map<string, TwinSourceService>();

function readsFor(accountId: string | null) {
	const env = serverEnv();
	const log = makeLogger({ component: "maker-twin-source" });
	const reads = accountId
		? createNodeAiMakerReads({
				db: resolveAppDb,
				log,
				environment: env.DEPLOY_ENVIRONMENT ?? "unknown",
				buildSha: env.APP_BUILD_SHA ?? env.COGNI_REPO_SHA,
				resolveVenue: (id) => getExecutionVenueResolver()(id),
			})
		: null;
	return {
		readSide: reads
			? reads.readSide
			: async () => ({ status: "failed", reason: "not_configured" }) as const,
		readNetPnl: createNodeAiAlgorithmNetPnlReader({ db: resolveAppDb, log }),
	};
}

export function getTwinSourceService(): TwinSourceService {
	if (service) return service;
	const sourceAccountId = twinSourceAccountFor(serverEnv().DEPLOY_ENVIRONMENT);
	service = createTwinSourceService({
		sourceAccountId,
		...readsFor(sourceAccountId),
	});
	return service;
}

/**
 * task.1791071166: the stamp service of one paper arm this environment names, or null for an
 * alias it does not name (the route then 404s with no database read). One service per alias, so
 * each arm keeps its own #570 cache and single read in flight.
 */
export function getArmStampService(alias: string): TwinSourceService | null {
	const accountId = armAccountFor(serverEnv().DEPLOY_ENVIRONMENT, alias);
	if (!accountId) return null;
	const cached = armServices.get(alias);
	if (cached) return cached;
	const created = createTwinSourceService({
		sourceAccountId: accountId,
		armAlias: alias,
		...readsFor(accountId),
	});
	armServices.set(alias, created);
	return created;
}
