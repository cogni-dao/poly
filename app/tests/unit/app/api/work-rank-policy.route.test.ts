// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/work-rank-policy.route`
 * Purpose: Contract tests for GET /api/v1/work/rank-policy through the real `wrapRouteHandlerWithLogging` seam (task.1791071445).
 * Scope: No DB or network I/O; session lookup and container are stubbed.
 * Invariants:
 *   - 401 when unauthenticated.
 *   - 200 with validated `poly-goal-aligned` metadata and non-default SHA-256 hash.
 *   - One terminal `WORK_RANK_POLICY_GET_SUCCESS` event with host-owned `routeId`, `reqId`, and `durationMs`.
 * Side-effects: none
 */

import type { SessionUser } from "@cogni/node-shared";
import {
	compileWorkItemRankPolicy,
	DEFAULT_COMPILED_RANK_POLICY,
	WorkItemRankPolicyMetadataSchema,
} from "@cogni/work-items";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
	sessionUser: null as SessionUser | null,
	container: undefined as unknown,
}));

vi.mock("@/app/_lib/auth/session", () => ({
	getSessionUser: async () => fake.sessionUser,
}));
vi.mock("@/bootstrap/container", () => ({
	getContainer: () => fake.container,
}));

import { GET } from "@/app/api/v1/work/rank-policy/route";
import { POLY_WORK_ITEM_RANK_POLICY } from "@/node-extensions";
import { EVENT_NAMES } from "@/shared/observability";

const log = {
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
	child: vi.fn(),
};

const polyCompiled = compileWorkItemRankPolicy(POLY_WORK_ITEM_RANK_POLICY);

function makeReq(): NextRequest {
	return new NextRequest("https://poly.cognidao.org/api/v1/work/rank-policy");
}

beforeEach(() => {
	vi.clearAllMocks();
	log.child.mockReturnValue(log);
	fake.sessionUser = {
		id: "agent-reader",
		walletAddress: null,
		displayName: null,
		avatarColor: null,
		via: "bearer",
	};
	fake.container = {
		log,
		config: { unhandledErrorPolicy: "respond_500" },
		clock: { now: () => "2026-12-31T06:45:00.000Z" },
		workItemRankPolicy: polyCompiled,
	};
});

describe("GET /api/v1/work/rank-policy", () => {
	it("returns 401 when unauthenticated", async () => {
		fake.sessionUser = null;
		const res = await GET(makeReq());
		expect(res.status).toBe(401);
	});

	it("returns 200 with poly-goal-aligned metadata, non-default hash, and host-owned log fields", async () => {
		const res = await GET(makeReq());
		expect(res.status).toBe(200);
		const body = WorkItemRankPolicyMetadataSchema.parse(await res.json());

		expect(body.id).toBe("poly-goal-aligned");
		expect(body.version).toBe(1);
		expect(body.hash).toBe(polyCompiled.hash);
		expect(body.hash).not.toBe(DEFAULT_COMPILED_RANK_POLICY.hash);
		expect(body.requiredAxes).toEqual(polyCompiled.requiredAxes);

		const matchingLogs = log.info.mock.calls.filter(
			([entry, msg]) =>
				msg === EVENT_NAMES.WORK_RANK_POLICY_GET_SUCCESS &&
				(entry as Record<string, unknown>)?.event ===
					EVENT_NAMES.WORK_RANK_POLICY_GET_SUCCESS,
		);
		expect(matchingLogs).toHaveLength(1);
		const entry = matchingLogs[0]?.[0] as Record<string, unknown>;
		expect(entry.routeId).toBe("work.rank-policy");
		expect(typeof entry.reqId).toBe("string");
		expect(typeof entry.durationMs).toBe("number");
		expect(Number.isFinite(entry.durationMs)).toBe(true);
		expect(entry.policyId).toBe("poly-goal-aligned");
		expect(entry.policyHash).toBe(polyCompiled.hash);
	});
});
