// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/poly/paper-publication-route`
 * Purpose: Prove POST/DELETE /api/v1/poly/paper-account/publication map every scenario row of
 *   design atom `paper-metric-publication` to its status (task.1791071148).
 * Scope: Real route, real alias regex, lane allowlist and error classifier. Session, logging
 *   wrapper, DB scope and the publish/unpublish writes are stubbed. No DB, no network.
 * Invariants:
 *   - NOT_ON_PRODUCTION: production and an unset lane answer 403 and write nothing.
 *   - Invalid alias or body is 400 with nothing written; no owned account is 404.
 *   - Refusals are 409 by name; unpublish of nothing is 404.
 *   - ONE_EVENT: every outcome logs one event without the owner id.
 * Side-effects: none
 * Links: src/app/api/v1/poly/paper-account/publication/route.ts
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const OWNER = "5a1b2c3d-0000-4000-8000-00000000c0de";
const state = vi.hoisted(() => ({ lane: "preview" as string | undefined }));
const writes = vi.hoisted(() => ({ publish: vi.fn(), unpublish: vi.fn() }));
const logEvent = vi.hoisted(() => vi.fn());

vi.mock("@/app/_lib/auth/session", () => ({ getSessionUser: vi.fn() }));
vi.mock("@/shared/env/server-env", () => ({
	serverEnv: () => ({ DEPLOY_ENVIRONMENT: state.lane }),
}));
vi.mock("@/adapters/server/db/client", () => ({
	getAppDb: () => ({}),
	withTenantScope: (
		_db: unknown,
		_actor: unknown,
		fn: (tx: unknown) => unknown,
	) => fn({}),
}));
vi.mock("@/shared/observability", () => ({
	EVENT_NAMES: {
		POLY_PAPER_PUBLICATION_CHANGED: "poly.paper.publication_changed",
	},
	logEvent,
}));
vi.mock("@/features/paper-accounts", async () => {
	const real = await vi.importActual<
		typeof import("@/features/paper-accounts/server/paper-metric-publication")
	>("@/features/paper-accounts/server/paper-metric-publication");
	return {
		...real,
		publishPaperAccount: writes.publish,
		unpublishPaperAccount: writes.unpublish,
	};
});
vi.mock("@/bootstrap/http", () => ({
	wrapRouteHandlerWithLogging:
		(
			_options: unknown,
			handler: (
				ctx: { log: unknown; reqId: string; routeId: string },
				request: Request,
				user: { id: string },
			) => Promise<Response>,
		) =>
		(request: Request) =>
			handler({ log: {}, reqId: "req-1", routeId: "test" }, request, {
				id: OWNER,
			}),
}));

import {
	DELETE,
	POST,
} from "@/app/api/v1/poly/paper-account/publication/route";

const PUBLICATION = {
	publicationId: "9f0e0000-0000-4000-8000-000000000001",
	alias: "arm-c",
	environment: "preview",
	publishedAt: "2026-12-18T00:00:00.000Z",
	unpublishedAt: null,
};

const post = (body: string) =>
	(POST as unknown as (r: Request) => Promise<Response>)(
		new Request("https://poly.test/api/v1/poly/paper-account/publication", {
			method: "POST",
			body,
		}),
	);
const del = () =>
	(DELETE as unknown as (r: Request) => Promise<Response>)(
		new Request("https://poly.test/api/v1/poly/paper-account/publication", {
			method: "DELETE",
		}),
	);
const answer = async (res: Promise<Response>) => {
	const r = await res;
	const body = (await r.json()) as { error?: string; result?: string };
	return [r.status, body.error ?? body.result];
};

describe("paper publication route (task.1791071148)", () => {
	beforeEach(() => {
		state.lane = "preview";
		writes.publish.mockReset();
		writes.unpublish.mockReset();
		logEvent.mockReset();
	});

	it("refuses production and an unset lane with 403 and writes nothing", async () => {
		for (const lane of ["production", undefined]) {
			state.lane = lane;
			expect(await answer(post('{"alias":"arm-c"}'))).toEqual([
				403,
				"paper_publication_forbidden",
			]);
			expect(await answer(del())).toEqual([403, "paper_publication_forbidden"]);
		}
		expect(writes.publish).not.toHaveBeenCalled();
		expect(writes.unpublish).not.toHaveBeenCalled();
	});

	it("refuses an invalid alias or body with 400 and writes nothing", async () => {
		for (const body of [
			'{"alias":"Arm C"}',
			'{"alias":"-arm"}',
			`{"alias":"${"a".repeat(33)}"}`,
			'{"alias":"arm-c","billing_account_id":"x"}',
			"{}",
			"not json",
		])
			expect(await answer(post(body))).toEqual([400, "invalid_alias"]);
		expect(writes.publish).not.toHaveBeenCalled();
	});

	it("maps each publish outcome to its status", async () => {
		writes.publish.mockResolvedValueOnce({ kind: "no_account" });
		expect(await answer(post('{"alias":"arm-c"}'))).toEqual([404, "not_found"]);
		writes.publish.mockResolvedValueOnce({
			kind: "created",
			publication: PUBLICATION,
		});
		expect(await answer(post('{"alias":"arm-c"}'))).toEqual([201, "published"]);
		writes.publish.mockResolvedValueOnce({
			kind: "unchanged",
			publication: PUBLICATION,
		});
		expect(await answer(post('{"alias":"arm-c"}'))).toEqual([200, "unchanged"]);
		for (const kind of ["already_published", "publication_closed"]) {
			writes.publish.mockResolvedValueOnce({ kind });
			expect(await answer(post('{"alias":"arm-c"}'))).toEqual([409, kind]);
		}
		writes.publish.mockRejectedValueOnce(
			new Error("Failed query", {
				cause: {
					code: "23505",
					constraint_name: "poly_paper_metric_publications_alias_unique",
				},
			}),
		);
		expect(await answer(post('{"alias":"arm-c"}'))).toEqual([
			409,
			"alias_taken",
		]);
		writes.publish.mockRejectedValueOnce(
			new Error("Failed query", {
				cause: { message: "publication_not_paper_only" },
			}),
		);
		expect(await answer(post('{"alias":"arm-c"}'))).toEqual([
			409,
			"publication_not_paper_only",
		]);
		expect(writes.publish).toHaveBeenCalledWith(expect.anything(), {
			ownerUserId: OWNER,
			alias: "arm-c",
			environment: "preview",
		});
	});

	it("unpublishes, or answers 404 when nothing is published", async () => {
		writes.unpublish.mockResolvedValueOnce({ kind: "not_published" });
		expect(await answer(del())).toEqual([404, "not_found"]);
		writes.unpublish.mockResolvedValueOnce({ kind: "no_account" });
		expect(await answer(del())).toEqual([404, "not_found"]);
		writes.unpublish.mockResolvedValueOnce({
			kind: "unpublished",
			publication: {
				...PUBLICATION,
				unpublishedAt: "2026-12-18T01:00:00.000Z",
			},
		});
		expect(await answer(del())).toEqual([200, "unpublished"]);
	});

	it("logs one event per outcome and never the owner id", async () => {
		writes.publish.mockResolvedValueOnce({
			kind: "created",
			publication: PUBLICATION,
		});
		await post('{"alias":"arm-c"}');
		await post("{}");
		expect(logEvent).toHaveBeenCalledTimes(2);
		expect(logEvent.mock.calls.map((call) => call[1])).toEqual([
			"poly.paper.publication_changed",
			"poly.paper.publication_changed",
		]);
		expect(JSON.stringify(logEvent.mock.calls)).not.toContain(OWNER);
	});
});
