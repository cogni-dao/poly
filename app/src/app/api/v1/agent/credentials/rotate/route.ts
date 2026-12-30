// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/agent/credentials/rotate`
 * Purpose: A revocable key (`active` or `renew_only`) mints its PENDING successor for the same `users.id`.
 *   The old key keeps working until the successor is confirmed.
 * Scope: Auth shell and delegation to `@cogni-dao/agent-grants/credentials`.
 * Invariants: REPLAY_CONVERGES (repeat call supersedes earlier pending successor). Never logs or stores a key.
 * Side-effects: IO (service-role db), log `agent.credential.rotated`
 * Links: https://poly.cognidao.org/work/items/task.1791071437
 * @public
 */

import {
	credentialHttp,
	rotateCredential,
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
	routeId: "agent.credentials.rotate",
	allow: ["active", "renew_only"],
	async handle({ ctx, caller }) {
		const minted = await rotateCredential(getAgentCredentialStore(), {
			credentialId: caller.credentialId,
		});
		if (minted.ok) {
			ctx.log.info(
				{
					event: EVENT_NAMES.AGENT_CREDENTIAL_ROTATED,
					userId: minted.userId,
					credentialId: minted.credentialId,
					predecessorId: caller.credentialId,
				},
				EVENT_NAMES.AGENT_CREDENTIAL_ROTATED,
			);
		}
		return credentialResponse(credentialHttp({ op: "rotate", result: minted }));
	},
});
