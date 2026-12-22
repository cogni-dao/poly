// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/maker-status-binding`
 * Purpose: Build the injected deps of `poly.account.maker-status.v1` and of the fleet read
 *   (task.1791071233) the same way for the account route, the fleet route, the account-read
 *   tool and the fleet graph tool: the inventory handler is wired exactly as
 *   `/api/v1/poly/account/algorithms` wires it.
 * Scope: Wiring only. No query, no authorization.
 * Side-effects: none; env is read per call.
 * Links: work/items/task.1791071233
 * @internal
 */

import type { Database } from "@cogni/db-client";

import { sizingPolicyKindForTargetWallet } from "@/bootstrap/jobs/copy-trade-mirror.job";
import {
	algorithmImplementationRevision,
	type MakerFleetStatusDeps,
	type MakerStatusDeps,
} from "@/features/capability-plane";
import { algorithmInventoryHandler } from "@/features/capability-plane/algorithm-control-handler";
import { serverEnv } from "@/shared/env/server-env";
import type { RequestContext } from "@/shared/observability";

function requireEnvironment(): string {
	const environment = serverEnv().DEPLOY_ENVIRONMENT;
	if (!environment) throw new Error("deploy_environment_missing");
	return environment;
}

export function makerStatusDeps(): MakerStatusDeps {
	const environment = requireEnvironment();
	return {
		environment,
		inventory: algorithmInventoryHandler(
			{
				resolveEffectiveKind: sizingPolicyKindForTargetWallet,
				implementationRevision: algorithmImplementationRevision(
					serverEnv().APP_BUILD_SHA ?? serverEnv().COGNI_REPO_SHA,
				),
			},
			environment,
		),
	};
}

export function makerFleetDeps(args: {
	db: Database;
	ctx: RequestContext;
	principalId: string;
}): MakerFleetStatusDeps {
	const status = makerStatusDeps();
	return {
		...args,
		environment: status.environment,
		servedBuild: serverEnv().APP_BUILD_SHA ?? null,
		status,
	};
}
