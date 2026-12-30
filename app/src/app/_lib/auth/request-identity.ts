// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/_lib/auth/request-identity`
 * Purpose: Unified request identity resolver — returns a SessionUser for
 *   either a valid HMAC-signed machine bearer token (`cogni_ag_sk_v1_...`),
 *   a revocable hashed key (`cogni_ag_sk_v2_...`, one store lookup cached per request),
 *   a service assertion JWT, or a browser session cookie. One entry point for all auth surfaces.
 * Scope: Bearer parser + HMAC signer/verifier (issueAgentApiKey exported to
 *   the register route only), revocable-key helpers (`verifyRevocableKey`,
 *   `currentBearerToken`), and resolveRequestIdentity / resolveRequestActorKind /
 *   resolveRequestAgentExpiry. Never emits logs directly (HTTP boundaries log once).
 * Invariants:
 *   - V1_PATH_UNCHANGED: `parseAgentToken` HMAC/expiry checks stay intact; revocable keys route before v1 and JWT checks.
 *   - V1_SUPERSEDED: once a verified v1 user holds a confirmed revocable credential, `assertV1NotSuperseded` throws `V1SupersededError` (401 `v1_superseded`).
 *   - REVOCABLE_ACTIVE_ONLY: ordinary routes admit only `active` v2 keys; credential routes opt in via `verifyRevocableKey`.
 *   - SINGLE_LOOKUP_PER_REQUEST: active v2 lookup (admit + onInvalid + expiresAt) is memoized per headers object via `WeakMap`.
 *   - STORE_OUTAGE_IS_NOT_401: store failure throws `CredentialStoreUnavailableError` (503), never null (401).
 *   - NO_AUTH_CYCLE: imports getServerSessionUser DIRECTLY from @/lib/auth/server.
 *     Must NOT import getSessionUser from @/app/_lib/auth/session.
 *   - BEARER_CLAIMS_EXCLUSIVE: when a bearer token is present but invalid,
 *     returns null (does not fall back to session cookies).
 *   - NO_REDOS: extractBearerToken uses startsWith/slice (O(n)), not regex backtracking.
 * Side-effects: IO (next/headers read, NextAuth session fetch via server.ts, lazy credential store lookup).
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/security-auth.md, https://poly.cognidao.org/work/items/task.1791071437
 * @public
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import {
	assertV1NotSuperseded,
	CredentialRateLimitedError,
	type CredentialState,
	CredentialStoreUnavailableError,
	hashAgentKey,
	isRevocableKey,
	isWellFormedRevocableKey,
	type VerifyResult,
	verifyBearer,
} from "@cogni/agent-grants/credentials";
import type { SessionUser } from "@cogni/node-shared";
import { headers } from "next/headers";
import { ServiceAuthUnavailableError } from "@/bootstrap/service-auth-error";
import { getServerSessionUser } from "@/lib/auth/server";
import { serverEnv } from "@/shared/env/server";

type AgentTokenPayload = {
	sub: string;
	displayName: string | null;
	iat: number;
	exp: number;
};

const TOKEN_PREFIX = "cogni_ag_sk_v1_";
const AGENT_KEY_TTL_SECONDS = 60 * 60 * 24 * 30;

function base64UrlEncode(value: string): string {
	return Buffer.from(value, "utf8").toString("base64url");
}

function safeCompare(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	if (left.length !== right.length) return false;
	return timingSafeEqual(left, right);
}

function extractBearerToken(authHeader: string | null): string | null {
	if (!authHeader) return null;
	// Avoid regex backtracking: use startsWith + slice (O(n), no ReDoS risk).
	// Flagged by SonarQube on /^Bearer\s+(.+)$/i — the (.+) group allowed
	// super-linear backtracking on crafted Authorization headers.
	if (!authHeader.toLowerCase().startsWith("bearer ")) return null;
	const token = authHeader.slice(7).trimStart();
	return token || null;
}

function signPayload(payloadB64: string): string {
	return createHmac("sha256", serverEnv().AUTH_SECRET)
		.update(payloadB64)
		.digest("base64url");
}

function parseAgentToken(token: string): AgentTokenPayload | null {
	if (!token.startsWith(TOKEN_PREFIX)) return null;
	const encoded = token.slice(TOKEN_PREFIX.length);
	const [payloadB64, signature] = encoded.split(".");
	if (!payloadB64 || !signature) return null;
	const expected = signPayload(payloadB64);
	if (!safeCompare(signature, expected)) return null;

	try {
		const parsed = JSON.parse(
			Buffer.from(payloadB64, "base64url").toString("utf8"),
		) as AgentTokenPayload;
		if (!parsed.sub) return null;
		if (parsed.exp < Math.floor(Date.now() / 1000)) return null;
		return parsed;
	} catch {
		return null;
	}
}

export function issueAgentApiKey(input: {
	userId: string;
	displayName: string | null;
}): string {
	const payload: AgentTokenPayload = {
		sub: input.userId,
		displayName: input.displayName,
		iat: Math.floor(Date.now() / 1000),
		exp: Math.floor(Date.now() / 1000) + AGENT_KEY_TTL_SECONDS,
	};
	const payloadB64 = base64UrlEncode(JSON.stringify(payload));
	return `${TOKEN_PREFIX}${payloadB64}.${signPayload(payloadB64)}`;
}

function isSameOrigin(origin: string | null, host: string | null): boolean {
	if (!origin || !host) return true;
	try {
		return new URL(origin).host === host;
	} catch {
		return false;
	}
}

/** A compact JWT: three base64url segments. A signed agent key (`cogni_ag_sk_v1_`) has two and its own prefix. */
const COMPACT_JWT =
	/^[A-Za-z0-9_-]{4,2048}\.[A-Za-z0-9_-]{4,2048}\.[A-Za-z0-9_-]{4,512}$/;

type VerifiedServiceIdentity = {
	readonly user: SessionUser;
	readonly expMs: number | null;
};

/** One verdict per request: a service assertion's `jti` is single-use, so asking twice in one request must not replay itself. */
const serviceIdentityByRequest = new WeakMap<
	object,
	Promise<VerifiedServiceIdentity | null>
>();

function readJwtExpMs(token: string): number | null {
	const parts = token.split(".");
	if (!parts[1]) return null;
	try {
		const payload = JSON.parse(
			Buffer.from(parts[1], "base64url").toString("utf8"),
		) as { exp?: unknown };
		return typeof payload.exp === "number" && Number.isFinite(payload.exp)
			? payload.exp * 1000
			: null;
	} catch {
		return null;
	}
}

async function resolveServiceIdentity(
	token: string,
): Promise<VerifiedServiceIdentity | null> {
	const { getContainer } = await import("@/bootstrap/container");
	const container = getContainer();
	const result = await container.serviceAuth.verify(token);
	if (!result.ok) {
		if (result.code === "jwks_unavailable") {
			throw new ServiceAuthUnavailableError();
		}
		return null;
	}
	const userId = await container.agentAuthority.servicePrincipalOf(result);
	if (!userId) return null;
	return {
		user: {
			id: userId,
			walletAddress: null,
			displayName: `${result.service}@${new URL(result.issuer).host}`,
			avatarColor: null,
		},
		expMs: readJwtExpMs(token),
	};
}

function getServiceIdentity(
	h: object,
	token: string,
): Promise<VerifiedServiceIdentity | null> {
	let verdict = serviceIdentityByRequest.get(h);
	if (!verdict) {
		verdict = resolveServiceIdentity(token);
		serviceIdentityByRequest.set(h, verdict);
	}
	return verdict;
}

type CachedRevocableLookup =
	| {
			readonly ok: true;
			readonly credentialId: string;
			readonly userId: string;
			readonly name: string | null;
			readonly state: CredentialState;
			readonly expiresAt: string;
	  }
	| {
			readonly ok: false;
			readonly reason: "invalid" | "unavailable" | "rate_limited";
			readonly cause?: unknown;
	  };

/** One verdict per request: active v2 lookups (admit + lookup + onInvalid + expiresAt) run at most once per request. */
const activeRevocableIdentityByRequest = new WeakMap<
	object,
	Promise<CachedRevocableLookup>
>();

/**
 * Verify a revocable key against the credential store, accepting the listed states.
 * Used by credential routes (rotate, confirm, revoke) that accept pending or renew_only keys.
 */
export async function verifyRevocableKey(
	token: string,
	allow: readonly CredentialState[],
): Promise<VerifyResult> {
	const {
		getAgentCredentialStore,
		admitCredentialLookup,
		recordCredentialMiss,
	} = await import("@/bootstrap/agent-credentials");
	const h = await headers();
	return verifyBearer(getAgentCredentialStore(), token, allow, {
		admit: () => admitCredentialLookup(h),
		onInvalid: () => recordCredentialMiss(h),
	});
}

async function resolveActiveRevocableLookup(
	h: { get(name: string): string | null },
	token: string,
): Promise<CachedRevocableLookup> {
	if (!isWellFormedRevocableKey(token)) {
		return { ok: false, reason: "invalid" };
	}
	const {
		getAgentCredentialStore,
		admitCredentialLookup,
		recordCredentialMiss,
	} = await import("@/bootstrap/agent-credentials");
	if (!admitCredentialLookup(h)) {
		return { ok: false, reason: "rate_limited" };
	}
	try {
		const row = await getAgentCredentialStore().lookup(
			await hashAgentKey(token),
		);
		if (row?.state !== "active") {
			recordCredentialMiss(h);
			return { ok: false, reason: "invalid" };
		}
		return {
			ok: true,
			credentialId: row.credentialId,
			userId: row.userId,
			name: row.name,
			state: row.state,
			expiresAt: row.expiresAt,
		};
	} catch (cause) {
		return { ok: false, reason: "unavailable", cause };
	}
}

function getActiveRevocableLookup(
	h: { get(name: string): string | null },
	token: string,
): Promise<CachedRevocableLookup> {
	let verdict = activeRevocableIdentityByRequest.get(h);
	if (!verdict) {
		verdict = resolveActiveRevocableLookup(h, token);
		activeRevocableIdentityByRequest.set(h, verdict);
	}
	return verdict;
}

/** The bearer token of the current request, if any. */
export async function currentBearerToken(): Promise<string | null> {
	try {
		return extractBearerToken((await headers()).get("authorization"));
	} catch {
		return null;
	}
}

export async function resolveRequestIdentity(): Promise<SessionUser | null> {
	let h: Awaited<ReturnType<typeof headers>>;
	try {
		h = await headers();
	} catch {
		return getServerSessionUser();
	}
	const bearer = extractBearerToken(h.get("authorization"));
	if (bearer) {
		if (isRevocableKey(bearer)) {
			const verified = await getActiveRevocableLookup(h, bearer);
			if (verified.ok) {
				return {
					id: verified.userId,
					walletAddress: null,
					displayName: verified.name,
					avatarColor: null,
				};
			}
			if (verified.reason === "unavailable") {
				throw new CredentialStoreUnavailableError(verified.cause);
			}
			if (verified.reason === "rate_limited") {
				throw new CredentialRateLimitedError();
			}
			return null;
		}
		if (!bearer.startsWith(TOKEN_PREFIX) && COMPACT_JWT.test(bearer)) {
			const verified = await getServiceIdentity(h, bearer);
			return verified ? verified.user : null;
		}
		const payload = parseAgentToken(bearer);
		if (!payload) return null;
		const { getAgentCredentialStore } = await import(
			"@/bootstrap/agent-credentials"
		);
		await assertV1NotSuperseded(getAgentCredentialStore(), payload.sub);
		return {
			id: payload.sub,
			walletAddress: null,
			displayName: payload.displayName,
			avatarColor: null,
		};
	}

	if (!isSameOrigin(h.get("origin"), h.get("host"))) {
		return null;
	}

	return getServerSessionUser();
}

/** Validated request provenance, only after resolveRequestIdentity succeeded. */
export async function resolveRequestActorKind(
	userId: string,
): Promise<"agent" | "user"> {
	const h = await headers();
	const token = extractBearerToken(h.get("authorization"));
	if (!token) return "user";
	if (isRevocableKey(token)) {
		const verified = await getActiveRevocableLookup(h, token);
		if (!verified.ok) {
			if (verified.reason === "unavailable") {
				throw new CredentialStoreUnavailableError(verified.cause);
			}
			if (verified.reason === "rate_limited") {
				throw new CredentialRateLimitedError();
			}
			throw new Error("invalid_principal_provenance");
		}
		if (verified.userId !== userId) {
			throw new Error("invalid_principal_provenance");
		}
		return "agent";
	}
	if (!token.startsWith(TOKEN_PREFIX) && COMPACT_JWT.test(token)) {
		const verified = await getServiceIdentity(h, token);
		if (!verified || verified.user.id !== userId) {
			throw new Error("invalid_principal_provenance");
		}
		return "agent";
	}
	const payload = parseAgentToken(token);
	if (!payload || payload.sub !== userId)
		throw new Error("invalid_principal_provenance");
	return "agent";
}

/** Verified bearer expiry in milliseconds, bound to the authenticated principal. */
export async function resolveRequestAgentExpiry(
	userId: string,
): Promise<number | null> {
	const h = await headers();
	const token = extractBearerToken(h.get("authorization"));
	if (!token) return null;
	if (isRevocableKey(token)) {
		const verified = await getActiveRevocableLookup(h, token);
		if (!verified.ok) {
			if (verified.reason === "unavailable") {
				throw new CredentialStoreUnavailableError(verified.cause);
			}
			if (verified.reason === "rate_limited") {
				throw new CredentialRateLimitedError();
			}
			throw new Error("invalid_principal_provenance");
		}
		if (verified.userId !== userId) {
			throw new Error("invalid_principal_provenance");
		}
		const expMs = Date.parse(verified.expiresAt);
		return Number.isFinite(expMs) ? expMs : null;
	}
	if (!token.startsWith(TOKEN_PREFIX) && COMPACT_JWT.test(token)) {
		const verified = await getServiceIdentity(h, token);
		if (!verified || verified.user.id !== userId) {
			throw new Error("invalid_principal_provenance");
		}
		return verified.expMs;
	}
	const payload = parseAgentToken(token);
	if (!payload || payload.sub !== userId)
		throw new Error("invalid_principal_provenance");
	return payload.exp * 1000;
}
