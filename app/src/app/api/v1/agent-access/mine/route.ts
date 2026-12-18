// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/agent-access/mine`
 * Purpose: The account owner's own AI access table. The owner lists the AIs that may act on THEIR OWN account (GET), turns one On (POST: an outside AI's ask
 *   by its one-time link token, or this node's own AI directly) and turns one Off or dismisses an ask (DELETE). A person clicks on `/profile` with a session;
 *   an agent that registered owns its account and calls the same routes with its own key (SAME_DOOR, node-template bug.0112). This is where the owner
 *   approves the shared `account:read` grant that Poly's quant reads need (migration 0093 retired Poly's own grant routes).
 * Scope: HTTP wiring. Every decision is the package's one gate (`canApprove`), which asks the database whether the caller owns the account. The approver and
 *   the account are never in the body: the approver is the caller, the account is the one the caller owns.
 * Invariants:
 *   - SAME_DOOR: a session and a bearer reach the same core and the same gate. A session write needs Poly's canonical Origin. No caller is 401.
 *   - ONE_GATE / APPROVER_FOLLOWS_RESOURCE: the account owner alone decides an account row; a node-admin adds nothing and takes nothing away.
 *   - NO_SELF_APPROVAL: the caller's own ask is never turned On by the caller (`turnMineOn`).
 *   - PROFILE_NEVER_SHOWS_NODE_ROWS: GET returns this caller's account rows only.
 *   - NON_DISCLOSING: a token that is wrong-kind, used, expired or unknown, and a row on someone else's account, answer `changed: false`, never a reason.
 *   - HUMAN_SURFACE_TOKENLESS: the token travels in the body only (the page read it from the link fragment); the response never carries one.
 * Side-effects: IO (service-role database read and write), logs `agent_role.*`
 * Links: https://node-template.cognidao.org/knowledge/grant-account-outside-ai, https://node-template.cognidao.org/knowledge/grant-account-internal-ai
 * @public
 */

import { mineRoute } from "@/app/_lib/agent-access/routes";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = mineRoute("agent.mine.list", "list", false);
export const POST = mineRoute("agent.mine.on", "on", true);
export const DELETE = mineRoute("agent.mine.off", "off", true);
