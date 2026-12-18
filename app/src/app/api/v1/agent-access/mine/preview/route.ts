// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/agent-access/mine/preview`
 * Purpose: An account owner who holds an AI's one-time link sends its token and gets back the waiting account ask as a table row: a person on `/profile`
 *   (the page read it from the URL fragment) or an agent that owns its account, with its own key (SAME_DOOR, node-template bug.0112).
 * Scope: HTTP wiring. Looks the ask up; decides nothing and writes nothing.
 * Invariants:
 *   - SAME_DOOR: a session and a bearer get the same answer. No caller is 401. A session POST needs Poly's canonical Origin.
 *   - NON_DISCLOSING: a wrong-kind (a node token), used, expired or unknown token is ONE answer: 404 `not_found`.
 *   - TOKEN_IN_BODY_ONLY: the token is POSTed; the response carries no token.
 * Side-effects: IO (service-role database read)
 * Links: packages/agent-grants (previewAsk)
 * @public
 */

import { mineRoute } from "@/app/_lib/agent-access/routes";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = mineRoute("agent.mine.preview", "preview", true);
