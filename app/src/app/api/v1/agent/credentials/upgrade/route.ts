// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/agent/credentials/upgrade`
 * Purpose: A valid v1 agent key mints a PENDING revocable v2 key for the same `users.id`.
 *   The caller stores the revocable key, then calls `confirm` with it.
 * Scope: v1-bearer gate and delegation. The key, principal check, refusal rules, and HTTP mapping live in
 *   `@cogni-dao/agent-grants/credentials`.
 * Invariants:
 *   - V1_ONLY: caller must authenticate with a signed `cogni_ag_sk_v1_` key (session or revocable key -> 403 `signed_key_required`).
 *   - v1 keeps working while v2 is pending; once confirmed, v1 returns 401 `v1_superseded`.
 *   - Never logs or stores a key. Store failure at any step is 503 `authz_unavailable`.
 * Side-effects: IO (service-role db), log `agent.credential.upgraded` / `agent.credential.refused`
 * Links: https://poly.cognidao.org/work/items/task.1791071437
 * @public
 */

import {
	type CredentialHttpInput,
	credentialHttp,
	upgradeSignedKey,
} from "@cogni/agent-grants/credentials";

import {
	answerStoreOutage,
	credentialResponse,
} from "@/app/_lib/auth/agent-credential-route";
import {
	currentBearerToken,
	resolveRequestActorKind,
} from "@/app/_lib/auth/request-identity";
import { getSessionUser } from "@/app/_lib/auth/session";
import { getAgentCredentialStore } from "@/bootstrap/agent-credentials";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { EVENT_NAMES } from "@/shared/observability";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = wrapRouteHandlerWithLogging(
	{
		routeId: "agent.credentials.upgrade",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, _request, sessionUser) => {
		const answer = (input: CredentialHttpInput) => {
			const res = credentialHttp(input);
			if (res.refusal) {
				ctx.log.warn(
					{
						event: EVENT_NAMES.AGENT_CREDENTIAL_REFUSED,
						routeId: "agent.credentials.upgrade",
						userId: sessionUser.id,
						reason: res.refusal,
					},
					EVENT_NAMES.AGENT_CREDENTIAL_REFUSED,
				);
			}
			return credentialResponse(res);
		};

		return answerStoreOutage(ctx, "agent.credentials.upgrade", async () => {
			const bearer = await currentBearerToken();
			const actorKind = await resolveRequestActorKind(sessionUser.id);
			if (actorKind !== "agent" || !bearer?.startsWith("cogni_ag_sk_v1_")) {
				return answer({ op: "signed_key_required" });
			}

			const minted = await upgradeSignedKey(getAgentCredentialStore(), {
				userId: sessionUser.id,
			});
			if (!minted.ok) return answer({ op: "upgrade", result: minted });
			ctx.log.info(
				{
					event: EVENT_NAMES.AGENT_CREDENTIAL_UPGRADED,
					userId: minted.userId,
					credentialId: minted.credentialId,
				},
				EVENT_NAMES.AGENT_CREDENTIAL_UPGRADED,
			);
			return answer({ op: "upgrade", result: minted });
		});
	},
);
