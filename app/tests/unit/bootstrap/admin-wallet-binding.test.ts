// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/admin-wallet-binding`
 * Purpose: A signed-in node admin's own wallet is bound before the one admin check reads it, and nothing else is ever bound (poly-test: /admin/ai-access rendered no section because the layout passed on the session wallet while the roles route denied on a missing binding).
 * Scope: The real helper; the binding insert, the service pool and the admin list are fakes.
 * Invariants: NO_NEW_AUTHORITY (a non-admin wallet is never bound), ONCE_PER_PROCESS, FAIL_SOFT (an insert failure never blocks the page; the check then decides)
 * Side-effects: none
 * Links: src/bootstrap/admin-wallet-binding.ts
 * @internal
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  createBinding: vi.fn(),
  isDaoAdmin: vi.fn(),
}));

vi.mock("@/adapters/server/identity/create-binding", () => ({
  createBinding: io.createBinding,
}));
vi.mock("@/bootstrap/container", () => ({ resolveServiceDb: () => ({}) }));
vi.mock("@/shared/config", () => ({ isDaoAdmin: io.isDaoAdmin }));

import { ensureAdminWalletBinding } from "@/bootstrap/admin-wallet-binding";

const log = { info: vi.fn(), warn: vi.fn() };
let n = 0;
const user = () => ({ id: `user-${++n}`, walletAddress: "0xAbC0000000000000000000000000000000000001" });

beforeEach(() => {
  vi.clearAllMocks();
  io.isDaoAdmin.mockReturnValue(true);
  io.createBinding.mockResolvedValue({ created: true, eventId: "e" });
});

describe("ensureAdminWalletBinding", () => {
  it("binds the admin's own session wallet as a wallet binding, and logs that it was missing", async () => {
    const u = user();
    await ensureAdminWalletBinding(u, log);
    expect(io.createBinding).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      u.id,
      "wallet",
      u.walletAddress,
      expect.objectContaining({ method: "session_admin_binding" })
    );
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: "admin.wallet_binding", userId: u.id, created: true }),
      "admin.wallet_binding"
    );
  });

  it("never binds a wallet that is not a node admin, or a session with no wallet", async () => {
    io.isDaoAdmin.mockReturnValue(false);
    await ensureAdminWalletBinding(user(), log);
    io.isDaoAdmin.mockReturnValue(true);
    await ensureAdminWalletBinding({ id: "agent", walletAddress: null }, log);
    expect(io.createBinding).not.toHaveBeenCalled();
  });

  it("tries once per user per process, and reports an existing binding as not created", async () => {
    io.createBinding.mockResolvedValue({ created: false, eventId: null });
    const u = user();
    await ensureAdminWalletBinding(u, log);
    await ensureAdminWalletBinding(u, log);
    expect(io.createBinding).toHaveBeenCalledOnce();
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ created: false }),
      "admin.wallet_binding"
    );
  });

  it("does not throw when the insert fails, and tries again next time", async () => {
    io.createBinding.mockRejectedValueOnce(new Error("db down"));
    const u = user();
    await expect(ensureAdminWalletBinding(u, log)).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ failed: true, userId: u.id }),
      "admin.wallet_binding"
    );
    await ensureAdminWalletBinding(u, log);
    expect(io.createBinding).toHaveBeenCalledTimes(2);
  });
});
