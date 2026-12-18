// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/paper-account/publication`
 * Purpose: The owner publishes (POST `{alias}`) or unpublishes (DELETE) its paper-only account
 *   to the node metric engine (task.1791071148, design atom `paper-metric-publication`).
 *   Publishing changes no control, grant or connection.
 * Scope: Wire shape, environment gate and refusal mapping. The write and its guards live in
 *   `@features/paper-accounts` and migration 0128.
 * Invariants:
 *   - OWNED_NEVER_REACHABLE: the caller's OWNED account, resolved by a plain SELECT; never a
 *     granted account, never a created one. No owned account is 404, nothing written.
 *   - NOT_ON_PRODUCTION: only local, candidate-a and preview publish (403 otherwise); the
 *     table CHECK repeats it.
 *   - APP_ROLE_ONLY: `withTenantScope` over the app role; RLS WITH CHECK re-proves ownership.
 *   - ONE_EVENT: every outcome, refusals included, logs `poly.paper.publication_changed`
 *     without the billing or owner id.
 * Side-effects: IO (DB writes), logging.
 * Links: https://poly.cognidao.org/knowledge/paper-metric-publication
 * @public
 */

import { toUserId, userActor } from "@cogni/ids";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getAppDb, withTenantScope } from "@/adapters/server/db/client";
import { getSessionUser } from "@/app/_lib/auth/session";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	classifyPublishError,
	isPaperPublicationEnvironment,
	PAPER_PUBLICATION_ALIAS,
	type PaperPublication,
	publishPaperAccount,
	unpublishPaperAccount,
} from "@/features/paper-accounts";
import { serverEnv } from "@/shared/env/server-env";
import {
	EVENT_NAMES,
	logEvent,
	type RequestContext,
} from "@/shared/observability";

export const dynamic = "force-dynamic";

const PublishBodySchema = z.strictObject({ alias: z.string() });

type Outcome = {
	action: "publish" | "unpublish";
	status: number;
	result: string;
	publication?: PaperPublication;
};

function respond(ctx: RequestContext, outcome: Outcome): NextResponse {
	logEvent(ctx.log, EVENT_NAMES.POLY_PAPER_PUBLICATION_CHANGED, {
		reqId: ctx.reqId,
		routeId: ctx.routeId,
		action: outcome.action,
		status: outcome.status,
		result: outcome.result,
		outcome: outcome.status < 300 ? "success" : "error",
		...(outcome.publication
			? {
					publicationId: outcome.publication.publicationId,
					alias: outcome.publication.alias,
					environment: outcome.publication.environment,
				}
			: {}),
	});
	if (outcome.status >= 300)
		return NextResponse.json(
			{ error: outcome.result },
			{ status: outcome.status },
		);
	const p = outcome.publication as PaperPublication;
	return NextResponse.json(
		{
			publication_id: p.publicationId,
			alias: p.alias,
			environment: p.environment,
			published_at: p.publishedAt,
			unpublished_at: p.unpublishedAt,
			result: outcome.result,
		},
		{ status: outcome.status },
	);
}

export const POST = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.paper_account.publication.publish",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, request, sessionUser) => {
		if (!sessionUser) throw new Error("sessionUser required");
		const action = "publish" as const;
		const environment = serverEnv().DEPLOY_ENVIRONMENT;
		if (!isPaperPublicationEnvironment(environment))
			return respond(ctx, {
				action,
				status: 403,
				result: "paper_publication_forbidden",
			});
		let body: unknown;
		try {
			body = await request.json();
		} catch {
			return respond(ctx, { action, status: 400, result: "invalid_alias" });
		}
		const parsed = PublishBodySchema.safeParse(body);
		if (!parsed.success || !PAPER_PUBLICATION_ALIAS.test(parsed.data.alias))
			return respond(ctx, { action, status: 400, result: "invalid_alias" });
		const alias = parsed.data.alias;
		try {
			const result = await withTenantScope(
				getAppDb(),
				userActor(toUserId(sessionUser.id)),
				(tx) =>
					publishPaperAccount(tx, {
						ownerUserId: sessionUser.id,
						alias,
						environment,
					}),
			);
			if (result.kind === "no_account")
				return respond(ctx, { action, status: 404, result: "not_found" });
			if (result.kind === "created" || result.kind === "unchanged")
				return respond(ctx, {
					action,
					status: result.kind === "created" ? 201 : 200,
					result: result.kind === "created" ? "published" : "unchanged",
					publication: result.publication,
				});
			// already_published | publication_closed: nothing written.
			return respond(ctx, { action, status: 409, result: result.kind });
		} catch (error) {
			const refusal = classifyPublishError(error);
			if (refusal) return respond(ctx, { action, status: 409, result: refusal });
			throw error;
		}
	},
);

export const DELETE = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.paper_account.publication.unpublish",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, _request, sessionUser) => {
		if (!sessionUser) throw new Error("sessionUser required");
		const action = "unpublish" as const;
		if (!isPaperPublicationEnvironment(serverEnv().DEPLOY_ENVIRONMENT))
			return respond(ctx, {
				action,
				status: 403,
				result: "paper_publication_forbidden",
			});
		const result = await withTenantScope(
			getAppDb(),
			userActor(toUserId(sessionUser.id)),
			(tx) => unpublishPaperAccount(tx, { ownerUserId: sessionUser.id }),
		);
		if (result.kind !== "unpublished")
			return respond(ctx, { action, status: 404, result: "not_found" });
		return respond(ctx, {
			action,
			status: 200,
			result: "unpublished",
			publication: result.publication,
		});
	},
);
