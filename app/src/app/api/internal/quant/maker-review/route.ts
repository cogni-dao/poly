// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Trusted worker dispatch for the 1-2h production maker quant & health review
 * (`story.5043` Task B). Validates scheduler bearer, idempotency key, grant, and
 * production environment, finalizing `executionRequestPort` on every exit path.
 */

import { NextResponse } from "next/server";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	handleMakerQuantReviewTick,
	runScheduledMakerQuantReview,
} from "@/bootstrap/jobs/maker-quant-review.job";
import { getNodeId } from "@/shared/config";
import { serverEnv } from "@/shared/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = wrapRouteHandlerWithLogging(
	{ routeId: "quant.maker_review.internal", auth: { mode: "none" } },
	async (ctx, request) => {
		const container = getContainer();
		const env = serverEnv();
		const result = await handleMakerQuantReviewTick(
			{
				environment: env.DEPLOY_ENVIRONMENT,
				nodeId: getNodeId(),
				schedulerToken: env.SCHEDULER_API_TOKEN,
				executionGrantWorkerPort: container.executionGrantWorkerPort,
				executionRequestPort: container.executionRequestPort,
				runReview: runScheduledMakerQuantReview,
			},
			{
				authorizationHeader: request.headers.get("authorization"),
				idempotencyKey: request.headers.get("idempotency-key"),
				readBody: () => request.json(),
				log: ctx.log,
				reqId: ctx.reqId,
				routeId: ctx.routeId,
			},
		);
		return NextResponse.json(result.body, { status: result.status });
	},
);
