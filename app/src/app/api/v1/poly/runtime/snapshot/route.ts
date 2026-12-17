// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Bounded service-authenticated read-only maker replay. No placement surface. */
import { randomUUID } from "node:crypto";
import {
	authenticateRuntimeRead,
	readRuntimeSnapshot,
} from "@/app/_facades/trading-runtime.server";
import { RuntimeReadError } from "@/features/trading-runtime";
import { EVENT_NAMES, logEvent, makeLogger } from "@/shared/observability";
import { RUNTIME_SNAPSHOT_ERROR_CODES } from "@/shared/observability/events";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(request: Request) {
	const started = performance.now(),
		reqId = randomUUID();
	const deadlineAt = Date.now() + 3000;
	const deadline = new AbortController();
	const signal = AbortSignal.any([request.signal, deadline.signal]);
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	const cancelBody = () => {
		void reader?.cancel().catch(() => {});
	};
	signal.addEventListener("abort", cancelBody, { once: true });
	let status = 503,
		errorCode = "runtime_internal_error",
		stage = "authentication";
	let abortOperation: () => void = () => {};
	let sourceDecisionId: string | undefined,
		sourceCorrelationId: string | undefined;
	const timer = setTimeout(
		() => deadline.abort(),
		Math.max(0, deadlineAt - Date.now()),
	);
	try {
		authenticateRuntimeRead(request.headers.get("authorization"));
		stage = "body";
		reader = request.body?.getReader();
		if (!reader) throw new RuntimeReadError("runtime_request_invalid", 400);
		const chunks: Uint8Array[] = [];
		let bytes = 0;
		while (true) {
			signal.throwIfAborted();
			const part = await reader.read();
			signal.throwIfAborted();
			if (part.done) break;
			bytes += part.value.length;
			if (bytes > 4096)
				throw new RuntimeReadError("runtime_request_too_large", 413);
			chunks.push(part.value);
		}
		let body: unknown;
		try {
			body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		} catch {
			throw new RuntimeReadError("runtime_request_invalid", 400);
		}
		stage = "snapshot";
		// The operation race bounds pool waits; cancellation also releases an unfinished body.
		const result = await Promise.race([
			readRuntimeSnapshot(body, signal, deadlineAt),
			new Promise<never>((_, reject) => {
				if (signal.aborted)
					reject(new RuntimeReadError("runtime_deadline_exceeded"));
				else {
					abortOperation = () =>
						reject(new RuntimeReadError("runtime_deadline_exceeded"));
					signal.addEventListener("abort", abortOperation, { once: true });
				}
			}),
		]);
		signal.throwIfAborted();
		if (Date.now() >= deadlineAt)
			throw new RuntimeReadError("runtime_deadline_exceeded");
		sourceDecisionId = result.sourceRun.decisionId;
		sourceCorrelationId = result.sourceRun.correlationId;
		stage = "serialization";
		const payload = JSON.stringify(result);
		if (Buffer.byteLength(payload) > 262144)
			throw new RuntimeReadError("runtime_snapshot_too_large");
		status = 200;
		errorCode = "none";
		return new Response(payload, {
			headers: {
				"cache-control": "no-store",
				"content-type": "application/json",
				"x-request-id": reqId,
			},
		});
	} catch (error) {
		const code =
			error && typeof error === "object" && "code" in error
				? String(error.code)
				: "";
		errorCode = signal.aborted
			? "runtime_deadline_exceeded"
			: error instanceof RuntimeReadError
				? error.code
				: code === "57014"
					? "runtime_db_timeout"
					: ["53300", "53000", "53400"].includes(code)
						? "runtime_db_capacity"
						: code === "ERR_PACKAGE_PATH_NOT_EXPORTED"
							? "runtime_module_unavailable"
							: error instanceof Error && error.name === "EnvValidationError"
								? "runtime_environment_unavailable"
								: "runtime_internal_error";
		if (
			!(RUNTIME_SNAPSHOT_ERROR_CODES as readonly string[]).includes(errorCode)
		)
			errorCode = "runtime_internal_error";
		status = error instanceof RuntimeReadError ? error.status : 503;
		return Response.json(
			{ error: errorCode },
			{
				status,
				headers: { "cache-control": "no-store", "x-request-id": reqId },
			},
		);
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", cancelBody);
		signal.removeEventListener("abort", abortOperation);
		void reader?.cancel().catch(() => {});
		reader?.releaseLock();
		logEvent(
			makeLogger({ component: "runtime-snapshot" }),
			EVENT_NAMES.RUNTIME_SNAPSHOT_COMPLETE,
			{
				reqId,
				routeId: "poly.runtime.snapshot",
				status,
				durationMs: Math.round(performance.now() - started),
				outcome: status === 200 ? "success" : "error",
				errorCode,
				stage,
				...(sourceDecisionId ? { sourceDecisionId, sourceCorrelationId } : {}),
			},
		);
	}
}
