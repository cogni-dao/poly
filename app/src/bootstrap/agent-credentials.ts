// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/agent-credentials`
 * Purpose: Poly's wiring of the `@cogni-dao/agent-grants/credentials` store over the service-role postgres.js client.
 * Scope: Composition only. `agent_credentials` is deny-all for the app role (FORCE RLS, no policy), so the store gets the
 *   BYPASSRLS service connection (`resolveServiceDb().$client`). No decision lives here.
 * Invariants:
 *   - FAIL_CLOSED_ON_WRONG_ROLE: enforced by `createPostgresCredentialStore` (`rolbypassrls OR rolsuper`).
 *   - TRUST_GATE / SPEND_ON_MISS: `admitCredentialLookup` checks without spending; `recordCredentialMiss` spends on invalid lookups only.
 *   - NO_SERVICE_DB_ADAPTER_IMPORT: obtains the client via `resolveServiceDb()` from `@/bootstrap/container`, matching `agentAuthority`.
 * Side-effects: none at import; the per-client lookup limiter is in-memory.
 * Links: https://poly.cognidao.org/work/items/task.1791071437
 * @internal
 */

import {
	agentRolesHasRoles,
	type CredentialSql,
	type CredentialStore,
	CredentialStoreUnavailableError,
	createPostgresCredentialStore,
} from "@cogni/agent-grants/credentials";
import { resolveServiceDb } from "@/bootstrap/container";
import {
	credentialLookupLimiter,
	extractEdgeClientIp,
} from "@/bootstrap/http/rateLimiter";

let store: CredentialStore | undefined;

/** A missing or broken service connection is an outage (503), never a 500 or a 401. */
export function getAgentCredentialStore(): CredentialStore {
	try {
		const client = resolveServiceDb().$client as unknown as CredentialSql;
		store ??= createPostgresCredentialStore(client, {
			hasRoles: agentRolesHasRoles(client),
		});
	} catch (cause) {
		throw new CredentialStoreUnavailableError(cause);
	}
	return store;
}

/**
 * Per-client admission for credential lookups (ADMIT_BEFORE_STORE, SPEND_ON_MISS).
 * `admitCredentialLookup` only checks the bucket without spending tokens.
 * `recordCredentialMiss` spends one token only when lookup finds no usable key.
 */
export function admitCredentialLookup(headers: {
	get(name: string): string | null;
}): boolean {
	return credentialLookupLimiter.hasTokens(extractEdgeClientIp({ headers }));
}

export function recordCredentialMiss(headers: {
	get(name: string): string | null;
}): void {
	credentialLookupLimiter.consume(extractEdgeClientIp({ headers }));
}
