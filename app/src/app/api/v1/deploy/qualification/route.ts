// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** One bounded service-authenticated proof capability; no human-session or account wire input. */
import { type NextRequest, NextResponse } from "next/server";
import {
	authenticateQualification,
	qualifyDeployment,
} from "@/app/_facades/deploy-qualification.server";
import {
	assertQualificationLifetime,
	readQualificationBody,
	withinQualificationLifetime,
} from "@/app/_lib/qualification-body";
import {
	leadershipIatFromQualification,
	markQualifiedForLeadership,
} from "@/bootstrap/jobs/leader-qualification";
import { getCurrentTraceId, withRootSpan } from "@/bootstrap/otel";
import { qualificationOperation } from "@/contracts/deploy.qualification.v1.contract";
import { QualificationError } from "@/features/deploy-qualification/challenge";
import {
	classifyQualificationFailure,
	QUALIFICATION_FAILED,
} from "@/features/deploy-qualification/failure-code";
import {
	createRequestContext,
	httpRequestDurationMs,
	httpRequestsTotal,
	logRequestEnd,
	logRequestStart,
	makeLogger,
	statusBucket,
} from "@/shared/observability";

// Only fixed labels and allowlisted SQLSTATEs may leave the failure boundary.
function failureDiagnostics(error: unknown): {
	code: string;
	status: number;
	errorClass: string;
	dbCode?: string;
} {
	try {
		const known = error instanceof QualificationError;
		let code = QUALIFICATION_FAILED;
		let status = 503;
		if (known) {
			const codeDescriptor = Object.getOwnPropertyDescriptor(error, "code");
			const statusDescriptor = Object.getOwnPropertyDescriptor(error, "status");
			if (
				!codeDescriptor ||
				!("value" in codeDescriptor) ||
				typeof codeDescriptor.value !== "string" ||
				!/^[a-z][a-z0-9_]{0,80}$/.test(codeDescriptor.value) ||
				!statusDescriptor ||
				!("value" in statusDescriptor) ||
				!Number.isInteger(statusDescriptor.value) ||
				statusDescriptor.value < 400 ||
				statusDescriptor.value > 599
			)
				throw new Error("invalid qualification error");
			code = codeDescriptor.value;
			status = statusDescriptor.value;
		}
		// bug.5298: an unclassified failure names its dependency class, not one generic code.
		if (!known) code = classifyQualificationFailure(error);
		const capacity = code === "qualification_db_budget_exhausted";
		let errorClass = "unknown";
		if (known) errorClass = "qualification_error";
		else if (capacity) errorClass = "db_capacity_error";
		else if (error instanceof TypeError) errorClass = "type_error";
		else if (error instanceof RangeError) errorClass = "range_error";
		else if (error instanceof SyntaxError) errorClass = "syntax_error";
		else if (error instanceof Error) errorClass = "error";
		else errorClass = "non_error";

		// Inspect only own data descriptors, never getters or arbitrary error text.
		let current: unknown = error;
		let dbCode: string | undefined;
		for (
			let depth = 0;
			capacity && current && typeof current === "object" && depth < 6;
			depth++
		) {
			for (const key of ["code", "sqlState", "sqlstate"]) {
				const descriptor = Object.getOwnPropertyDescriptor(current, key);
				if (
					descriptor &&
					"value" in descriptor &&
					["53300", "53000", "53400"].includes(descriptor.value)
				) {
					dbCode = descriptor.value;
					break;
				}
			}
			if (dbCode) break;
			const cause = Object.getOwnPropertyDescriptor(current, "cause");
			current = cause && "value" in cause ? cause.value : undefined;
		}
		return { code, status, errorClass, ...(dbCode ? { dbCode } : {}) };
	} catch {
		return { code: QUALIFICATION_FAILED, status: 503, errorClass: "unknown" };
	}
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(request: NextRequest) {
	// The exported boundary owns the original budget, including logging/admission
	// prelude. Logging must not initialize the trading container before auth.
	const deadlineAt = Date.now() + 19000;
	const start = performance.now();
	const routeId = "deploy.qualification";
	const ctx = createRequestContext(
		{
			baseLog: makeLogger({ component: "deploy.qualification" }),
			clock: { now: () => new Date().toISOString() },
		},
		request,
		{ routeId, traceId: getCurrentTraceId() },
	);
	logRequestStart(ctx.log);
	let responseStatus = 503;
	let verifiedChallenge: { mode?: string; iat: number } | null = null;
	try {
		const result = await withinQualificationLifetime(
			request.signal,
			deadlineAt,
			(signal) =>
				withRootSpan(
					`${request.method} ${routeId}`,
					{ route_id: routeId },
					async ({ traceId, span }) => {
						assertQualificationLifetime(signal, deadlineAt);
						ctx.traceId = traceId;
						ctx.log = ctx.log.child({ traceId });
						span.setAttribute("request_id", ctx.reqId);
						const challenge = await authenticateQualification(
							request.headers.get("authorization"),
						);
						assertQualificationLifetime(signal, deadlineAt);
						const body = await readQualificationBody(request, signal);
						if (body.mode !== challenge.mode)
							throw new QualificationError("qualification_auth_invalid", 401);
						assertQualificationLifetime(signal, deadlineAt);
						verifiedChallenge = challenge;
						return qualifyDeployment(challenge, signal, deadlineAt);
					},
				),
		);
		const response = NextResponse.json(
			qualificationOperation.output.parse(result),
			{
				headers: { "cache-control": "no-store" },
			},
		);
		// Serialization and required disposal have completed. No await separates
		// this final fence from publishing the success event and response.
		assertQualificationLifetime(request.signal, deadlineAt);
		// QUALIFIED_BUILD_LEADS (task.1791071116): only after the output parsed and
		// the final lifetime fence passed does a verified readback of THIS build
		// let its job elector take writer leadership from an older build.
		const leadershipIat = verifiedChallenge
			? leadershipIatFromQualification(verifiedChallenge, result.status)
			: null;
		if (leadershipIat !== null) markQualifiedForLeadership(leadershipIat);
		ctx.log.info(
			{
				client_order_id: result.evidenceId,
				buildSha: result.sourceSha,
				bootId: result.helper?.bootId,
				env: result.env,
				releaseId: result.releaseId,
				attemptId: result.attemptId,
				allocation: result.allocation,
				evidenceId: result.evidenceId,
				helper: result.helper,
				sourceSha: result.sourceSha,
				status: result.status,
			},
			"deploy.qualification.observed",
		);
		responseStatus = response.status;
		return response;
	} catch (error) {
		if (!request.body?.locked) void request.body?.cancel().catch(() => {});
		const { code, status, errorClass, dbCode } = failureDiagnostics(error);
		ctx.log.warn(
			{ error: code, errorClass, ...(dbCode ? { dbCode } : {}) },
			"deploy.qualification.failed",
		);
		responseStatus = status;
		return NextResponse.json({ error: code }, { status: responseStatus });
	} finally {
		// One envelope covers early auth failure, initialization timeout and output.
		const durationMs = performance.now() - start;
		logRequestEnd(ctx.log, { status: responseStatus, durationMs });
		httpRequestsTotal.inc({
			route: routeId,
			method: request.method,
			status: statusBucket(responseStatus),
		});
		httpRequestDurationMs.observe(
			{ route: routeId, method: request.method },
			durationMs,
		);
	}
}
