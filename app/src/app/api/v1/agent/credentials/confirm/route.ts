// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/agent/credentials/confirm`
 * Purpose: Called WITH the pending successor key to activate it and revoke its predecessor in one transaction.
 * Scope: Auth shell and delegation to `@cogni-dao/agent-grants/credentials`.
 * Invariants: IDEMPOTENT (already-active key returns 200 with `replay: true`). DB clock decides expiry. Never logs a key.
 * Side-effects: IO (service-role db), log `agent.credential.confirmed`
 * Links: https://poly.cognidao.org/work/items/task.1791071437
 * @public
 */

import {
	confirmCredential,
	credentialHttp,
} from "@cogni/agent-grants/credentials";

import {
	credentialBearerRoute,
	credentialResponse,
} from "@/app/_lib/auth/agent-credential-route";
import { getAgentCredentialStore } from "@/bootstrap/agent-credentials";
import { EVENT_NAMES } from "@/shared/observability";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = credentialBearerRoute({
	routeId: "agent.credentials.confirm",
	allow: ["pending", "active"],
	async handle({ ctx, caller }) {
		const result = await confirmCredential(getAgentCredentialStore(), {
			credentialId: caller.credentialId,
		});
		if (result.ok && result.status === "confirmed") {
			ctx.log.info(
				{
					event: EVENT_NAMES.AGENT_CREDENTIAL_CONFIRMED,
					userId: result.userId,
					credentialId: caller.credentialId,
				},
				EVENT_NAMES.AGENT_CREDENTIAL_CONFIRMED,
			);
		}
		return credentialResponse(
			credentialHttp({
				op: "confirm",
				credentialId: caller.credentialId,
				result,
			}),
		);
	},
});
