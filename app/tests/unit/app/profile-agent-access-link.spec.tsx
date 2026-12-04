// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/profile-agent-access-link`
 * Purpose: Prove an AI's approval link on /profile shows the waiting ask with a switch, for any signed-in person.
 * Scope: ProfileAgentAccess over the real shared section with stubbed fetch. Does not use a live network.
 * Invariants: APPROVAL_LINK_SHOWS_THE_ASK — pins the profile mount against a shared-package bump (bug.5084: a missing
 *   `mode="account"` rendered an empty section, so no owner could approve).
 * Side-effects: global (stubbed fetch, location hash)
 * Links: bug.5084
 * @vitest-environment jsdom
 * @internal
 */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PROFILE_AGENT_ACCESS_ENDPOINTS,
  ProfileAgentAccess,
} from "@/app/(app)/profile/_components/AgentAccess.client";

const ASK = {
  section: "pending",
  principalUserId: "e32d3d44-71ff-4588-9176-4e8cc7b79dc7",
  who: "poly-candidate-validator",
  outside: true,
  hint: null,
  scope: "account:read",
  label: "Read your account data",
  description: "See everything this account owns: credits, usage and history.",
  on: false,
  until: null,
  resource: "account",
  rowId: null,
  viaLink: true,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("profile AI access approval link", () => {
  it("shows the waiting ask with an Approve switch for a non-admin owner", async () => {
    window.history.replaceState(null, "", "/profile#agent-request=one-time-token");
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === PROFILE_AGENT_ACCESS_ENDPOINTS.preview && init?.method === "POST") {
        return Response.json({ permission: ASK });
      }
      // The person's own table: no rows yet, and no admin `canManage` flag.
      return Response.json({ permissions: [], more: 0 });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<ProfileAgentAccess />);

    expect(await screen.findByText(/poly-candidate-validator/)).toBeTruthy();
    expect(screen.getByText("Read your account data")).toBeTruthy();
    expect(screen.getByRole("switch", { name: /poly-candidate-validator/ })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      PROFILE_AGENT_ACCESS_ENDPOINTS.preview,
      expect.objectContaining({ method: "POST" })
    );
  });
});
