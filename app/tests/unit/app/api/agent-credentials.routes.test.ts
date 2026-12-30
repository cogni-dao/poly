// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/agent-credentials.routes`
 * Purpose: End-to-end unit tests for the four revocable v2 credential routes, resolver provenance helpers,
 *   request lifecycle logging/metrics, SPEND_ON_MISS limiter behavior, and secret-free warning logs.
 * Scope: Real routes, real `wrapRouteHandlerWithLogging`, real `request-identity.ts`, and real package credential service
 *   over an in-memory `CredentialStore` mirroring the SQL adapter semantics.
 * Links: https://poly.cognidao.org/work/items/task.1791071437
 */

import type {
	ConfirmResult,
	CredentialLookup,
	CredentialPolicy,
	CredentialState,
	CredentialStore,
	IssueResult,
} from "@cogni/agent-grants/credentials";
import {
	formatRevocableKey,
	REVOCABLE_KEY_PREFIX,
} from "@cogni/agent-grants/credentials";
import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

interface Row {
	id: string;
	userId: string;
	tokenHash: string;
	createdFrom: string;
	predecessorId: string | null;
	expiresAt: number;
	renewUntil: number;
	pendingExpiresAt: number;
	confirmedAt: number | null;
	revokedAt: number | null;
	revokedReason: string | null;
}

interface MemoryUser {
	human?: boolean;
	internal?: boolean;
	roles?: boolean;
	github?: boolean;
}

function memoryCredentialStore(init: { users: Record<string, MemoryUser> }) {
	const clock = { now: Date.parse("2026-11-10T12:00:00Z") };
	const rows: Row[] = [];
	const outage = { failing: false, failOn: null as string | null };
	const counts = { lookup: 0 };
	let seq = 0;
	const guard = (method: string) => {
		if (outage.failing || outage.failOn === method) throw new Error("db down");
	};
	const state = (r: Row): CredentialState =>
		r.revokedAt !== null
			? "revoked"
			: r.confirmedAt === null
				? r.pendingExpiresAt > clock.now
					? "pending"
					: "pending_expired"
				: r.expiresAt > clock.now
					? "active"
					: r.renewUntil > clock.now
						? "renew_only"
						: "expired";
	const plus = (sec: number) => clock.now + sec * 1000;
	const iso = (ms: number) => new Date(ms).toISOString();
	const pending = (
		userId: string,
		tokenHash: string,
		createdFrom: string,
		predecessorId: string | null,
		p: CredentialPolicy,
	): Row => {
		const row: Row = {
			id: `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`,
			userId,
			tokenHash,
			createdFrom,
			predecessorId,
			expiresAt: plus(p.ttlSec),
			renewUntil: plus(p.ttlSec + p.renewWindowSec),
			pendingExpiresAt: plus(p.pendingSec),
			confirmedAt: null,
			revokedAt: null,
			revokedReason: null,
		};
		rows.push(row);
		return row;
	};
	const revokeRow = (r: Row, reason: string) => {
		r.revokedAt = clock.now;
		r.revokedReason = reason;
	};

	const store: CredentialStore = {
		async lookup(tokenHash): Promise<CredentialLookup | null> {
			guard("lookup");
			counts.lookup += 1;
			const r = rows.find((x) => x.tokenHash === tokenHash);
			return r
				? {
						credentialId: r.id,
						userId: r.userId,
						name: `name-${r.userId}`,
						state: state(r),
						expiresAt: iso(r.expiresAt),
						renewUntil: iso(r.renewUntil),
					}
				: null;
		},
		async issueUpgrade({ userId, tokenHash, policy }): Promise<IssueResult> {
			guard("issueUpgrade");
			const u = init.users[userId];
			if (!u) return { ok: false, reason: "unknown_user" };
			if (u.human) return { ok: false, reason: "wallet_user" };
			if (u.internal) return { ok: false, reason: "internal_principal" };
			if (
				rows.some(
					(r) =>
						r.userId === userId && ["active", "renew_only"].includes(state(r)),
				)
			) {
				return { ok: false, reason: "already_upgraded" };
			}
			if (u.roles && !u.github)
				return { ok: false, reason: "binding_required" };
			for (const r of rows) {
				if (
					r.userId === userId &&
					r.createdFrom === "key_upgrade" &&
					r.confirmedAt === null &&
					r.revokedAt === null
				) {
					revokeRow(r, "superseded");
				}
			}
			const row = pending(userId, tokenHash, "key_upgrade", null, policy);
			return {
				ok: true,
				credentialId: row.id,
				userId,
				pendingExpiresAt: iso(row.pendingExpiresAt),
			};
		},
		async issueSuccessor({
			predecessorId,
			tokenHash,
			policy,
		}): Promise<IssueResult> {
			guard("issueSuccessor");
			const pred = rows.find((r) => r.id === predecessorId);
			if (!pred || !["active", "renew_only"].includes(state(pred))) {
				return { ok: false, reason: "not_rotatable" };
			}
			for (const r of rows) {
				if (
					r.predecessorId === predecessorId &&
					r.confirmedAt === null &&
					r.revokedAt === null
				) {
					revokeRow(r, "superseded");
				}
			}
			const row = pending(
				pred.userId,
				tokenHash,
				"rotation",
				predecessorId,
				policy,
			);
			return {
				ok: true,
				credentialId: row.id,
				userId: pred.userId,
				pendingExpiresAt: iso(row.pendingExpiresAt),
			};
		},
		async confirm({ credentialId, policy }): Promise<ConfirmResult> {
			guard("confirm");
			const r = rows.find((x) => x.id === credentialId);
			if (!r) return { ok: false, reason: "not_found" };
			const s = state(r);
			const done = (status: "confirmed" | "already_active") => ({
				ok: true as const,
				status,
				userId: r.userId,
				expiresAt: iso(r.expiresAt),
				renewUntil: iso(r.renewUntil),
			});
			if (s === "revoked") return { ok: false, reason: "revoked" };
			if (s === "pending_expired" || s === "expired") {
				return { ok: false, reason: "expired" };
			}
			if (s === "active" || s === "renew_only") return done("already_active");
			const pred = r.predecessorId
				? rows.find((x) => x.id === r.predecessorId)
				: undefined;
			if (pred?.revokedAt !== null && pred) {
				return { ok: false, reason: "predecessor_revoked" };
			}
			const u = init.users[r.userId];
			if (r.createdFrom === "key_upgrade" && u?.roles && !u.github) {
				return { ok: false, reason: "binding_required" };
			}
			r.confirmedAt = clock.now;
			r.expiresAt = plus(policy.ttlSec);
			r.renewUntil = plus(policy.ttlSec + policy.renewWindowSec);
			if (pred) revokeRow(pred, "rotated");
			return done("confirmed");
		},
		async everConfirmed(userId) {
			guard("everConfirmed");
			return rows.some((r) => r.userId === userId && r.confirmedAt !== null);
		},
		async revoke({ credentialId, userId, reason }) {
			guard("revoke");
			const r = rows.find(
				(x) =>
					x.id === credentialId && x.userId === userId && x.revokedAt === null,
			);
			if (!r) return false;
			revokeRow(r, reason);
			for (const s of rows) {
				if (
					s.predecessorId === credentialId &&
					s.confirmedAt === null &&
					s.revokedAt === null
				) {
					revokeRow(s, "predecessor_revoked");
				}
			}
			return true;
		},
	};
	return {
		store,
		outage,
		counts,
		now: () => clock.now,
		advance: (sec: number) => {
			clock.now += sec * 1000;
		},
	};
}

const fake = vi.hoisted(() => ({
	headersObj: { get: (_n: string): string | null => null },
	headers: new Map<string, string>(),
	sessionUser: null as null | {
		id: string;
		walletAddress: null;
		displayName: string;
		avatarColor: null;
	},
	admit: true,
	misses: 0,
	memory: undefined as unknown as ReturnType<typeof memoryCredentialStore>,
}));
const log = {
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
	child: vi.fn(),
};
log.child.mockReturnValue(log);

vi.mock("next/headers", () => ({
	headers: async () => fake.headersObj,
}));
vi.mock("@/lib/auth/server", () => ({
	getServerSessionUser: async () => fake.sessionUser,
}));
vi.mock("@/shared/env/server", () => ({
	serverEnv: () => ({
		AUTH_SECRET: "test-secret-for-unit-tests-only-0123456789",
	}),
}));
vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		log,
		config: { unhandledErrorPolicy: "respond_500" },
		clock: { now: () => "2026-11-10T12:00:00Z" },
	}),
}));
vi.mock("@/bootstrap/agent-credentials", () => ({
	getAgentCredentialStore: () => fake.memory.store,
	admitCredentialLookup: () => fake.admit,
	recordCredentialMiss: () => {
		fake.misses += 1;
	},
}));

import {
	issueAgentApiKey,
	resolveRequestActorKind,
	resolveRequestAgentExpiry,
	resolveRequestIdentity,
} from "@/app/_lib/auth/request-identity";
import { getSessionUser } from "@/app/_lib/auth/session";
import { POST as confirm } from "@/app/api/v1/agent/credentials/confirm/route";
import { POST as revoke } from "@/app/api/v1/agent/credentials/revoke/route";
import { POST as rotate } from "@/app/api/v1/agent/credentials/rotate/route";
import { POST as upgrade } from "@/app/api/v1/agent/credentials/upgrade/route";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	httpRequestDurationMs,
	httpRequestsTotal,
} from "@/shared/observability";

const USER = "agent-user-1";
const OTHER = "agent-user-2";

function setHeaders(auth: string | null) {
	fake.headers = new Map();
	if (auth) fake.headers.set("authorization", auth);
	const map = fake.headers;
	fake.headersObj = { get: (n: string) => map.get(n.toLowerCase()) ?? null };
}

const post = (
	handler: (r: NextRequest, c: never) => Promise<Response>,
	key: string | null,
	body?: unknown,
) => {
	setHeaders(key ? `Bearer ${key}` : null);
	return handler(
		new NextRequest("http://localhost/api/v1/agent/credentials/x", {
			method: "POST",
			...(key ? { headers: { authorization: `Bearer ${key}` } } : {}),
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		}),
		undefined as never,
	);
};

const ordinary = wrapRouteHandlerWithLogging(
	{
		routeId: "test.ordinary",
		auth: { mode: "required", getSessionUser },
	},
	async (_ctx, _req, user) =>
		NextResponse.json({ id: user.id, displayName: user.displayName }),
);
const ping = (key: string | null) => post(ordinary as never, key);
const v1 = (userId = USER) =>
	issueAgentApiKey({ userId, displayName: "Flock" });

async function activeKey(userId = USER) {
	const up = await (await post(upgrade as never, v1(userId))).json();
	await post(confirm as never, up.apiKey);
	return up as { apiKey: string; credentialId: string; userId: string };
}

beforeEach(() => {
	vi.clearAllMocks();
	fake.admit = true;
	fake.misses = 0;
	fake.sessionUser = null;
	log.child.mockReturnValue(log);
	fake.memory = memoryCredentialStore({
		users: { [USER]: {}, [OTHER]: {} },
	});
});

describe("upgrade + confirm + v1_superseded", () => {
	it("upgrades v1 to pending v2 on same userId, refuses pending on ordinary routes, confirms to active", async () => {
		const res = await post(upgrade as never, v1());
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		const body = await res.json();
		expect(body).toMatchObject({ userId: USER, status: "pending" });
		expect(body.apiKey.startsWith(REVOCABLE_KEY_PREFIX)).toBe(true);

		expect((await ping(body.apiKey)).status).toBe(401);
		const confirmed = await post(confirm as never, body.apiKey);
		expect(confirmed.status).toBe(200);
		expect(await confirmed.json()).toMatchObject({
			userId: USER,
			status: "active",
			replay: false,
		});

		const ok = await ping(body.apiKey);
		expect(ok.status).toBe(200);
		expect(await ok.json()).toEqual({ id: USER, displayName: `name-${USER}` });
	});

	it("keeps v1 alive while pending, returns 401 v1_superseded after confirm and after revoke", async () => {
		const key = v1();
		expect((await ping(key)).status).toBe(200);
		const pending = await (await post(upgrade as never, key)).json();
		expect((await ping(key)).status).toBe(200);
		await post(confirm as never, pending.apiKey);

		const superseded = await ping(key);
		expect(superseded.status).toBe(401);
		expect(await superseded.json()).toEqual({ error: "v1_superseded" });
		expect((await ping(pending.apiKey)).status).toBe(200);

		await post(revoke as never, pending.apiKey);
		expect((await ping(pending.apiKey)).status).toBe(401);
		expect((await ping(key)).status).toBe(401);
		expect((await post(upgrade as never, key)).status).toBe(401);
	});

	it("refuses no key, forged v1, v2 key, and human session on upgrade; refuses human v1 with not_agent_key", async () => {
		expect((await post(upgrade as never, null)).status).toBe(401);
		expect(
			(await post(upgrade as never, "cogni_ag_sk_v1_forged.sig")).status,
		).toBe(401);

		fake.sessionUser = {
			id: USER,
			walletAddress: null,
			displayName: "Human",
			avatarColor: null,
		};
		const viaSession = await post(upgrade as never, null);
		expect(viaSession.status).toBe(403);
		expect(await viaSession.json()).toEqual({ error: "signed_key_required" });
		fake.sessionUser = null;

		const rk = await activeKey();
		const viaRevocable = await post(upgrade as never, rk.apiKey);
		expect(viaRevocable.status).toBe(403);
		expect(await viaRevocable.json()).toEqual({ error: "signed_key_required" });

		fake.memory = memoryCredentialStore({ users: { [USER]: { human: true } } });
		const res = await post(upgrade as never, v1());
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "not_agent_key" });
	});
});

describe("rotate + confirm + revoke", () => {
	it("rotates in place, supersedes earlier pending successor, confirms idempotently, and supports renew_only", async () => {
		const old = await activeKey();
		const first = await (await post(rotate as never, old.apiKey)).json();
		const second = await (await post(rotate as never, old.apiKey)).json();
		expect(second.apiKey).not.toBe(first.apiKey);
		expect((await post(confirm as never, first.apiKey)).status).toBe(401);
		expect((await ping(old.apiKey)).status).toBe(200);

		expect((await post(confirm as never, second.apiKey)).status).toBe(200);
		expect((await ping(old.apiKey)).status).toBe(401);
		expect((await ping(second.apiKey)).status).toBe(200);

		const replay = await post(confirm as never, second.apiKey);
		expect(replay.status).toBe(200);
		expect(await replay.json()).toMatchObject({ replay: true });

		fake.memory.advance(31 * 24 * 3600);
		expect((await ping(second.apiKey)).status).toBe(401);
		expect((await post(rotate as never, second.apiKey)).status).toBe(200);
	});

	it("revokes own key and pending successor while leaving sibling user keys valid", async () => {
		const mine = await activeKey(USER);
		const other = await activeKey(OTHER);
		expect(
			(
				await post(revoke as never, mine.apiKey, {
					credentialId: other.credentialId,
				})
			).status,
		).toBe(404);
		expect((await ping(other.apiKey)).status).toBe(200);

		const rawRevoke = (rawBody: string) => {
			setHeaders(`Bearer ${mine.apiKey}`);
			return revoke(
				new NextRequest("http://localhost/api/v1/agent/credentials/revoke", {
					method: "POST",
					headers: { authorization: `Bearer ${mine.apiKey}` },
					body: rawBody,
				}),
				undefined as never,
			);
		};
		for (const bad of [
			'{"credentialId":"',
			"null",
			'{"credential_id":"00000000-0000-4000-8000-000000000001"}',
			'{"credentialId":"not-a-uuid"}',
		]) {
			const badRes = await rawRevoke(bad);
			expect(badRes.status).toBe(400);
			expect((await ping(mine.apiKey)).status).toBe(200);
		}

		const next = await (await post(rotate as never, mine.apiKey)).json();
		const res = await post(revoke as never, mine.apiKey);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			credentialId: mine.credentialId,
			revoked: true,
		});
		expect((await ping(mine.apiKey)).status).toBe(401);
		expect((await post(confirm as never, next.apiKey)).status).toBe(401);
		expect((await ping(other.apiKey)).status).toBe(200);

		const emptyObjRes = await post(revoke as never, other.apiKey, {});
		expect(emptyObjRes.status).toBe(200);
		expect(await emptyObjRes.json()).toEqual({
			credentialId: other.credentialId,
			revoked: true,
		});
		expect((await ping(other.apiKey)).status).toBe(401);
	});
});

describe("single lookup cache, outages, limiter spend, and logging", () => {
	it("memoizes active v2 lookup across resolveRequestIdentity, resolveRequestActorKind, and resolveRequestAgentExpiry", async () => {
		const rk = await activeKey(USER);
		setHeaders(`Bearer ${rk.apiKey}`);
		fake.memory.counts.lookup = 0;

		expect(await resolveRequestIdentity()).toMatchObject({ id: USER });
		expect(await resolveRequestActorKind(USER)).toBe("agent");
		const expMs = await resolveRequestAgentExpiry(USER);
		expect(expMs).toBeGreaterThan(fake.memory.now());
		expect(fake.memory.counts.lookup).toBe(1);
	});

	it("returns 503 authz_unavailable on verify and mid-handler outages and logs request complete once", async () => {
		const rk = await activeKey();
		const counted = vi.spyOn(httpRequestsTotal, "inc");
		const timed = vi.spyOn(httpRequestDurationMs, "observe");
		log.info.mockClear();
		fake.memory.outage.failing = true;

		const ordinaryRes = await ping(rk.apiKey);
		expect(ordinaryRes.status).toBe(503);
		expect(await ordinaryRes.json()).toEqual({ error: "authz_unavailable" });
		expect(counted).toHaveBeenCalledWith({
			route: "test.ordinary",
			method: "POST",
			status: "5xx",
		});
		expect(timed).toHaveBeenCalledTimes(1);
		expect((await post(rotate as never, rk.apiKey)).status).toBe(503);
		expect((await ping(v1())).status).toBe(503);

		fake.memory.outage.failing = false;
		const v1Other = v1(OTHER);
		for (const [method, call] of [
			["issueSuccessor", () => post(rotate as never, rk.apiKey)],
			["confirm", () => post(confirm as never, rk.apiKey)],
			["revoke", () => post(revoke as never, rk.apiKey)],
			["issueUpgrade", () => post(upgrade as never, v1Other)],
		] as const) {
			fake.memory.outage.failOn = method;
			const res = await call();
			expect(res.status, method).toBe(503);
			expect(await res.json(), method).toEqual({ error: "authz_unavailable" });
		}
		fake.memory.outage.failOn = null;
		counted.mockRestore();
		timed.mockRestore();
	});

	it("enforces SPEND_ON_MISS and logs secret-free warning events", async () => {
		const rk = await activeKey();
		const spentBefore = fake.misses;
		for (let i = 0; i < 4; i++)
			expect((await ping(rk.apiKey)).status).toBe(200);
		expect(fake.misses - spentBefore).toBe(0);

		expect((await ping(formatRevocableKey("a".repeat(43)))).status).toBe(401);
		expect(fake.misses - spentBefore).toBe(1);
		const bad = `${rk.apiKey.slice(0, -1)}${rk.apiKey.endsWith("A") ? "B" : "A"}`;
		expect((await ping(bad)).status).toBe(401);
		expect(fake.misses - spentBefore).toBe(1);

		await post(revoke as never, rk.apiKey);
		log.warn.mockClear();
		expect((await ping(rk.apiKey)).status).toBe(401);
		expect(JSON.stringify(log.warn.mock.calls)).not.toContain(rk.apiKey);
		expect(
			log.warn.mock.calls.filter(
				([f]) => f?.event === "agent.credential.invalid_denied",
			),
		).toHaveLength(1);

		fake.memory.outage.failing = true;
		fake.admit = false;
		const limited = await ping(rk.apiKey);
		expect(limited.status).toBe(429);
		expect(limited.headers.get("retry-after")).toBe("60");
	});
});
