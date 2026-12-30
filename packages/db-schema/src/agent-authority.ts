// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/db-schema/agent-authority`
 * Purpose: Runtime agent authority tables: internal agent principals, node role rows, and revocable agent credentials.
 * Scope: Schema only. Reads and writes live in `@cogni-dao/agent-grants` (raw SQL over an injected service-role client).
 * Data class: State.
 * Retention: `agent_credentials` rows are kept indefinitely while `everConfirmed()` reads historical confirmed rows
 *   (node-agent-key-lifecycle). Size estimate: ~250 B/row, <100 rows/day (<25 KB/day).
 * Invariants:
 *   - An internal principal row points at a seeded `users` row that has no credential.
 *   - CREDENTIALS_ONLY_ON_AGENT_PRINCIPALS: `agent_credentials` rows belong only to a user with an `external` `agent_principals` row
 *     (a trigger in migration 0146 enforces it).
 *   - TOKEN_HASH_ONLY / STATE_IS_DERIVED: `agent_credentials` stores sha256 of the key and timestamps only; state (pending, pending_expired,
 *     active, renew_only, expired, revoked) is derived by SQL function `agent_credential_state` against DB clock `now()`, never stored.
 *   - ROLE_ROWS_ARE_SOFT_REVOKED: a role row is never deleted; `revoked_at` ends it. One live row per (principal, scope, account)
 *     (`agent_roles_live_account_unique`, migration 0128): one principal may hold one scope on several accounts. Migration 0129 dropped
 *     the old (principal, scope) index `agent_roles_live_unique` (task.1791071154).
 *   - SERVICE_ROLE_ONLY_WRITES: `agent_credentials` has ENABLE + FORCE RLS and no policy (deny-all for the app role). `agent_roles` has
 *     ENABLE + FORCE RLS and one narrow select policy (an account row naming the connection's own user as principal); no write policy.
 *     `agent_principals` is readable by every role and writable only by a BYPASSRLS service connection. FORCE is added by hand in the
 *     migration (package SQL tail).
 *   - ONE_GRANT_PLANE: an account grant is one `agent_roles` row (`resource = 'account'`); Poly's own `agent_capability_grants` plane is gone (migration 0093).
 *   - No `payer_bindings`, orgs or service-auth tables here: those join in a later PR.
 * Side-effects: none (schema definitions only)
 * Links: https://cognidao.org/knowledge/node-capability-grants-standard, https://poly.cognidao.org/work/items/task.1791071437
 * @public
 */

import { defineAgentAuthoritySchema } from "@cogni/agent-grants/schema";

import { billingAccounts, users } from "./refs";

/** `agent_principals`, `agent_roles`, and `agent_credentials` come from `@cogni/agent-grants/schema` over this node's own `users` and `billing_accounts`; `db:generate` writes their migration. */
export const { agentPrincipals, agentRoles, agentCredentials } =
	defineAgentAuthoritySchema({
		users,
		billingAccounts,
	});
