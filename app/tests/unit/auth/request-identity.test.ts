// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/unit/auth/request-identity`
 * Purpose: Regression tests for resolveRequestIdentity — guards against the circular re-export
 *   that caused unbounded async recursion and candidate-a OOM in an earlier revision of the
 *   agent-first auth lane.
 * Scope: Exercises the real resolver chain (request-identity.ts → session.ts → server.ts). Does
 *   not mock @/app/_lib/auth/request-identity or @/app/_lib/auth/session — only the leaf
 *   getServerSessionUser and next/headers. This placement is intentional: any re-introduction of
 *   the cycle would blow this test's call budget immediately.
 * Invariants:
 *   - NO_RECURSION: a non-bearer request calls the leaf session getter exactly once.
 *   - BEARER_PARSED: a bearer request never reaches the session getter.
 *   - BOUNDED_WORK: 1000 sequential resolver calls complete under 1 second with ≤ 1000 leaf calls.
 * Side-effects: none (mocked next/headers and @/lib/auth/server).
 * Links: src/app/_lib/auth/request-identity.ts, src/app/_lib/auth/session.ts
 * @public
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mockGetServerSessionUser = vi.fn();
const mockHeaders = vi.fn();
const mockEverConfirmed = vi.fn();
const mockLookup = vi.fn();
const mockAdmit = vi.fn();
const mockRecordMiss = vi.fn();

vi.mock("@/lib/auth/server", () => ({
	getServerSessionUser: (...args: unknown[]) =>
		mockGetServerSessionUser(...args),
}));

vi.mock("next/headers", () => ({
	headers: (...args: unknown[]) => mockHeaders(...args),
}));

vi.mock("@/bootstrap/agent-credentials", () => ({
	getAgentCredentialStore: () => ({
		everConfirmed: (...args: unknown[]) => mockEverConfirmed(...args),
		lookup: (...args: unknown[]) => mockLookup(...args),
	}),
	admitCredentialLookup: (...args: unknown[]) => mockAdmit(...args),
	recordCredentialMiss: (...args: unknown[]) => mockRecordMiss(...args),
}));

vi.mock("@/shared/env/server", () => ({
	serverEnv: () => ({ AUTH_SECRET: "test-secret-for-unit-tests-only" }),
}));

import { formatRevocableKey } from "@cogni/agent-grants/credentials";
import {
	issueAgentApiKey,
	resolveRequestActorKind,
	resolveRequestAgentExpiry,
	resolveRequestIdentity,
} from "@/app/_lib/auth/request-identity";

function headersFromRecord(record: Record<string, string>) {
	const normalized = new Map(
		Object.entries(record).map(([k, v]) => [k.toLowerCase(), v]),
	);
	return {
		get: (name: string) => normalized.get(name.toLowerCase()) ?? null,
	};
}

const FAKE_SESSION_USER = {
	id: "user-42",
	walletAddress: null,
	displayName: "Tester",
	avatarColor: null,
};

describe("resolveRequestIdentity — circular-recursion regression", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockEverConfirmed.mockResolvedValue(false);
		mockAdmit.mockReturnValue(true);
		mockLookup.mockResolvedValue(null);
	});

	it("calls getServerSessionUser exactly once for a cookie-only request", async () => {
		mockHeaders.mockResolvedValue(headersFromRecord({}));
		mockGetServerSessionUser.mockResolvedValue(FAKE_SESSION_USER);

		const user = await resolveRequestIdentity();

		expect(user).toEqual(FAKE_SESSION_USER);
		expect(mockGetServerSessionUser).toHaveBeenCalledTimes(1);
	});

	it("returns null without touching the session getter on an invalid bearer", async () => {
		mockHeaders.mockResolvedValue(
			headersFromRecord({
				authorization: "Bearer cogni_ag_sk_v1_not-a-real-token",
			}),
		);

		const user = await resolveRequestIdentity();

		expect(user).toBeNull();
		expect(mockGetServerSessionUser).not.toHaveBeenCalled();
	});

	it("bounds work at O(1) per call across 1000 non-bearer requests", async () => {
		mockHeaders.mockResolvedValue(headersFromRecord({}));
		mockGetServerSessionUser.mockResolvedValue(null);

		const ITERATIONS = 1000;
		const start = performance.now();
		for (let i = 0; i < ITERATIONS; i++) {
			await resolveRequestIdentity();
		}
		const elapsedMs = performance.now() - start;

		// If request-identity.ts ever recurses into itself via session.ts, this count
		// explodes (each outer call triggers N inner calls) or the loop never terminates.
		expect(mockGetServerSessionUser).toHaveBeenCalledTimes(ITERATIONS);
		// Loose upper bound — a healthy resolver finishes 1000 mocked calls in well under 1s.
		expect(elapsedMs).toBeLessThan(1000);
	});
});

describe("resolveRequestIdentity — v1_superseded and revocable v2 keys", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockEverConfirmed.mockResolvedValue(false);
		mockAdmit.mockReturnValue(true);
		mockLookup.mockResolvedValue(null);
	});

	it("rejects a superseded v1 key with v1_superseded and maps store failure to authz_unavailable", async () => {
		const apiKey = issueAgentApiKey({ userId: "agent-1", displayName: "A" });
		mockEverConfirmed.mockResolvedValueOnce(true);
		mockHeaders.mockResolvedValue(
			headersFromRecord({ authorization: `Bearer ${apiKey}` }),
		);
		await expect(resolveRequestIdentity()).rejects.toMatchObject({
			code: "v1_superseded",
		});

		mockEverConfirmed.mockRejectedValueOnce(new Error("db down"));
		mockHeaders.mockResolvedValue(
			headersFromRecord({ authorization: `Bearer ${apiKey}` }),
		);
		await expect(resolveRequestIdentity()).rejects.toMatchObject({
			code: "authz_unavailable",
		});
	});

	it("does not read the store for a forged v1 key", async () => {
		mockHeaders.mockResolvedValue(
			headersFromRecord({ authorization: "Bearer cogni_ag_sk_v1_forged.sig" }),
		);
		expect(await resolveRequestIdentity()).toBeNull();
		expect(mockEverConfirmed).not.toHaveBeenCalled();
	});

	it("caches active v2 lookup across identity, actor kind, and expiry in one DB call", async () => {
		const v2 = formatRevocableKey("a".repeat(43));
		const expIso = new Date(Date.now() + 86_400_000).toISOString();
		const reqHeaders = headersFromRecord({ authorization: `Bearer ${v2}` });
		mockHeaders.mockResolvedValue(reqHeaders);
		mockLookup.mockResolvedValue({
			credentialId: "cred-1",
			userId: "agent-v2",
			name: "Agent V2",
			state: "active",
			expiresAt: expIso,
			renewUntil: new Date(Date.now() + 2 * 86_400_000).toISOString(),
		});

		expect(await resolveRequestIdentity()).toEqual({
			id: "agent-v2",
			walletAddress: null,
			displayName: "Agent V2",
			avatarColor: null,
		});
		expect(await resolveRequestActorKind("agent-v2")).toBe("agent");
		expect(await resolveRequestAgentExpiry("agent-v2")).toBe(
			Date.parse(expIso),
		);
		expect(mockLookup).toHaveBeenCalledTimes(1);
		expect(mockRecordMiss).not.toHaveBeenCalled();
		expect(mockGetServerSessionUser).not.toHaveBeenCalled();
	});
});
