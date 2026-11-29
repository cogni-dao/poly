// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/admin-wallet-binding`
 * Purpose: Make sure a signed-in node admin's own wallet is bound to their user, so the one admin check (`agentAuthority.adminCheck`, which reads
 *   `user_bindings`) agrees with the wallet the session already proved.
 * Scope: One idempotent insert of the SAME binding SIWE writes at sign-in (`createBinding`, `ON CONFLICT DO NOTHING`), and only for a
 *   session whose wallet is already a node admin in the repo-spec. It grants nothing: who is an admin is still decided by the repo-spec admin list.
 * Invariants:
 *   - ONE_ADMIN_CHECK: the Admin layout and `requireAdminSession` both run `adminCheck`; this only repairs the binding row it reads. Before it, the
 *     layout passed on the session wallet while the roles route answered 403 on a missing binding (poly-test, /admin/ai-access rendered no section).
 *   - NO_NEW_AUTHORITY: a non-admin wallet is never bound here; a binding another user already holds is never moved (conflict does nothing).
 *   - ONCE_PER_PROCESS: one attempt per user and wallet per process; the outcome is logged once (`admin.wallet_binding`, `created`).
 * Side-effects: IO (service-role insert into user_bindings and identity_events, at most once per user per process)
 * Links: src/app/(admin)/_lib/admin-session.ts, src/app/(admin)/layout.tsx, src/adapters/server/identity/create-binding.ts
 * @internal
 */

import { createBinding } from "@/adapters/server/identity/create-binding";
import { isDaoAdmin } from "@/shared/config";
import { EVENT_NAMES, type Logger } from "@/shared/observability";

import { resolveServiceDb } from "./container";

const attempted = new Set<string>();

export async function ensureAdminWalletBinding(
  user: { readonly id: string; readonly walletAddress: string | null },
  log: Pick<Logger, "info" | "warn">
): Promise<void> {
  const wallet = user.walletAddress;
  if (!wallet || !isDaoAdmin(wallet)) return;
  const key = `${user.id}:${wallet.toLowerCase()}`;
  if (attempted.has(key)) return;
  try {
    const { created } = await createBinding(
      resolveServiceDb(),
      user.id,
      "wallet",
      wallet,
      { method: "session_admin_binding" }
    );
    attempted.add(key);
    log.info(
      { event: EVENT_NAMES.ADMIN_WALLET_BINDING, userId: user.id, created },
      EVENT_NAMES.ADMIN_WALLET_BINDING
    );
  } catch (error) {
    log.warn(
      {
        event: EVENT_NAMES.ADMIN_WALLET_BINDING,
        userId: user.id,
        failed: true,
        errorName: error instanceof Error ? error.name : "unknown",
      },
      EVENT_NAMES.ADMIN_WALLET_BINDING
    );
  }
}
