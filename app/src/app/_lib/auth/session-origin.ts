// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_lib/auth/session-origin`
 * Purpose: The one canonical-Origin check for a session write on a route that takes a session or a bearer (SAME_DOOR). A cookie rides on any request the
 *   browser sends, so a session write must prove it came from Poly's own page; a bearer carries its own proof and skips the check.
 * Scope: Pure request check plus the configured origin. Does not read the session.
 * Invariants:
 *   - SESSION_POST_ORIGIN (node-template bug.0112, #481): a write (any method but GET, HEAD, OPTIONS) by a session caller needs an `Origin` header equal to
 *     the configured canonical origin (`resolveAgentApprovalOrigin`). A missing, `null`, foreign or malformed Origin is 403 `invalid_origin`.
 *   - FAIL_CLOSED: a missing or malformed configured origin refuses every session write.
 *   - VIA_FROM_VERIFIED_TOKEN: the caller passes `via` from the verified bearer token (`resolveRequestActorKind`), never from the raw header.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/node-capability-grants-standard (SAME_DOOR for credentials)
 * @public
 */

import { NextResponse } from "next/server";

import { resolveAgentApprovalOrigin } from "@/app/_lib/approval-origin";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Returns the 403 response for a session write whose Origin is not Poly's canonical origin, else null. */
export function sessionWriteOriginRefusal(request: Request, via: "bearer" | "session"): NextResponse | null {
  if (via === "bearer" || SAFE_METHODS.has(request.method.toUpperCase())) return null;
  let canonical: string | undefined;
  try {
    canonical = resolveAgentApprovalOrigin();
  } catch {
    // A missing or malformed configured origin fails closed.
  }
  if (canonical && request.headers.get("origin") === canonical) return null;
  return NextResponse.json({ error: "invalid_origin" }, { status: 403, headers: { "cache-control": "no-store" } });
}
