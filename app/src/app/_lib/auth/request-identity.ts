// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/_lib/auth/request-identity`
 * Purpose: Unified request identity resolver — returns a SessionUser for
 *   either a valid HMAC-signed machine bearer token (`cogni_ag_sk_v1_...`)
 *   or a browser session cookie. One entry point for both auth surfaces.
 * Scope: Bearer parser + HMAC signer/verifier (issueAgentApiKey exported to
 *   the register route only), and resolveRequestIdentity which
 *   wrapRouteHandlerWithLogging consumes via `auth.getSessionUser`. Does NOT
 *   read from the database — all session IO happens via getServerSessionUser.
 * Invariants:
 *   - NO_AUTH_CYCLE: imports getServerSessionUser DIRECTLY from @/lib/auth/server.
 *     Must NOT import getSessionUser from @/app/_lib/auth/session (that module
 *     re-exports this resolver and would create unbounded async recursion on
 *     every non-bearer request — candidate-a OOM class of bug).
 *   - BEARER_CLAIMS_EXCLUSIVE: when a bearer token is present but invalid,
 *     returns null (does not fall back to session cookies). Prevents a stolen
 *     cookie from winning when the client claimed machine identity.
 *   - NO_REDOS: extractBearerToken uses startsWith/slice (O(n)), not regex
 *     backtracking. Flagged by SonarQube on the original /^Bearer\s+(.+)$/i.
 * Side-effects: IO (next/headers read, NextAuth session fetch via server.ts).
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/security-auth.md, https://cognidao.org/knowledge/node-template-identity-model
 * @public
 */

import { createHmac, timingSafeEqual } from "node:crypto";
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

export async function resolveRequestIdentity(): Promise<SessionUser | null> {
	let h: Awaited<ReturnType<typeof headers>>;
	try {
		h = await headers();
	} catch {
		return getServerSessionUser();
	}
	const bearer = extractBearerToken(h.get("authorization"));
	if (bearer) {
		if (!bearer.startsWith(TOKEN_PREFIX) && COMPACT_JWT.test(bearer)) {
			const verified = await getServiceIdentity(h, bearer);
			return verified ? verified.user : null;
		}
		const payload = parseAgentToken(bearer);
		if (!payload) return null;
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
