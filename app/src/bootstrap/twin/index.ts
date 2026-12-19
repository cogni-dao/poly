// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/twin`
 * Purpose: The process-wide public twin-source stamp service (task.1791071152, hub atom
 *   `production-twin`), bound to this environment's named source.
 * Scope: Composition only. The route calls `getTwinSourceService()`.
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
import { twinSourceAccountFor } from "./bindings";
import { createNodeAiMakerReads } from "./node-ai-maker-reads";
import {
	createTwinSourceService,
	type TwinSourceService,
} from "./twin-source-service";

let service: TwinSourceService | null = null;

export function getTwinSourceService(): TwinSourceService {
	if (service) return service;
	const env = serverEnv();
	const sourceAccountId = twinSourceAccountFor(env.DEPLOY_ENVIRONMENT);
	const log = makeLogger({ component: "maker-twin-source" });
	const reads = sourceAccountId
		? createNodeAiMakerReads({
				db: resolveAppDb,
				log,
				environment: env.DEPLOY_ENVIRONMENT ?? "unknown",
				buildSha: env.APP_BUILD_SHA ?? env.COGNI_REPO_SHA,
				resolveVenue: (id) => getExecutionVenueResolver()(id),
			})
		: null;
	service = createTwinSourceService({
		sourceAccountId,
		readSide: reads
			? reads.readSide
			: async () => ({ status: "failed", reason: "not_configured" }),
		readNetPnl: createNodeAiAlgorithmNetPnlReader({ db: resolveAppDb, log }),
	});
	return service;
}
