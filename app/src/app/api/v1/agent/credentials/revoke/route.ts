// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/agent/credentials/revoke`
 * Purpose: Revoke one revocable key of the caller's own user (the calling key when body is empty, or a sibling by `credentialId`).
 *   A pending successor of the revoked key dies with it; sibling keys stay valid.
 * Scope: Auth shell, body parse, and delegation to `@cogni-dao/agent-grants/credentials`.
 * Invariants: OWN_KEYS_ONLY (foreign/revoked/unknown ids all return 404 `not_found`). NEVER_CACHED.
 * Side-effects: IO (service-role db), log `agent.credential.revoked`
 * Links: https://poly.cognidao.org/work/items/task.1791071437
 * @public
 */

import {
	credentialHttp,
	revokeAgentCredentialOperation,
	revokeCredential,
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
	routeId: "agent.credentials.revoke",
	allow: ["active", "renew_only"],
	async handle({ ctx, request, caller }) {
		const raw = await request.text();
		let body: unknown = {};
		if (raw.trim() !== "") {
			try {
				body = JSON.parse(raw);
			} catch {
				return credentialResponse(credentialHttp({ op: "invalid_input" }));
			}
		}
		const parsed = revokeAgentCredentialOperation.input
			.strict()
			.safeParse(body);
		if (!parsed.success) {
			return credentialResponse(credentialHttp({ op: "invalid_input" }));
		}
		const credentialId = parsed.data.credentialId ?? caller.credentialId;

		const revoked = await revokeCredential(getAgentCredentialStore(), {
			credentialId,
			userId: caller.userId,
			revokedBy: caller.userId,
		});
		if (revoked) {
			ctx.log.info(
				{
					event: EVENT_NAMES.AGENT_CREDENTIAL_REVOKED,
					userId: caller.userId,
					credentialId,
					viaCredentialId: caller.credentialId,
				},
				EVENT_NAMES.AGENT_CREDENTIAL_REVOKED,
			);
		}
		return credentialResponse(
			credentialHttp({ op: "revoke", credentialId, revoked }),
		);
	},
});
