// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/**
 * Name the dependency class behind a qualification failure (bug.5298).
 * The operator timeline carries only this snake_case code, and a lease whose logs never arrive
 * (task.5384: shared services admit Akash providers by egress IP) has no other trace.
 * Fixed labels only: no message text, address or secret leaves the failure boundary.
 * A connect failure is named at the call that made it, never from its errno alone: the same
 * ECONNREFUSED comes from the database, the paper companion and venue discovery.
 */
import {
	InfraConnectivityError,
	RuntimeSecretError,
} from "@/shared/env/invariants";
import { EnvValidationError } from "@/shared/env/server-env";
import { isDbCapacityError } from "@/shared/observability/db-capacity-error";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";
import { QualificationError } from "./challenge";

/** Network-level connect failures: Node errno values, undici socket codes and the Postgres driver's own codes. */
const CONNECT_CODES: ReadonlySet<string> = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ETIMEDOUT",
	"ENOTFOUND",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EAI_AGAIN",
	"EPIPE",
	"CONNECT_TIMEOUT",
	"CONNECTION_CLOSED",
	"CONNECTION_DESTROYED",
	"CONNECTION_ENDED",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_SOCKET",
]);

/** Undici read timeouts after the socket connected: the dependency accepted, then went silent. */
const READ_TIMEOUT_CODES: ReadonlySet<string> = new Set([
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
]);

/** A non-database dependency a qualification attempt reaches over HTTP. */
export type ReachDependency = "discovery" | "companion";

/** Fallback when no dependency class is known. */
export const QUALIFICATION_FAILED = "qualification_failed";

// Same precedence as isDbCapacityError: the wrapped cause carries the useful code.
function errorCode(error: unknown): string | undefined {
	const dims = safeErrorDimensions(error);
	return dims.cause_code ?? dims.err_code;
}

/** True when the error is a network-level connect failure (errno or driver code). */
export function isConnectFailure(error: unknown): boolean {
	const code = errorCode(error);
	return code !== undefined && CONNECT_CODES.has(code);
}

/**
 * True when a read ran out of its own time budget: an AbortSignal.timeout() reason
 * (TimeoutError, thrown or wrapped) or an undici headers/body timeout.
 * A plain AbortError is the caller hanging up, not a slow dependency, so it is not a timeout.
 */
export function isReadTimeout(error: unknown): boolean {
	const dims = safeErrorDimensions(error);
	if (dims.err_class === "TimeoutError" || dims.cause_class === "TimeoutError")
		return true;
	const code = errorCode(error);
	return code !== undefined && READ_TIMEOUT_CODES.has(code);
}

/**
 * A database failure before the transaction body ran, named by class. Capacity (53300) and
 * anything unrecognised pass through unchanged for the route to classify.
 */
export function classifyDbConnectFailure(error: unknown): unknown {
	if (isDbCapacityError(error)) return error;
	const code = errorCode(error);
	if (code !== undefined && /^28[0-9A-Z]{3}$/.test(code))
		return new QualificationError("qualification_db_auth_refused");
	if (
		isConnectFailure(error) ||
		(code !== undefined && /^08[0-9A-Z]{3}$/.test(code))
	)
		return new QualificationError("qualification_db_unreachable");
	return error;
}

/**
 * A transport failure at a non-database call, named by the caller's dependency:
 * connect failure -> qualification_<dependency>_unreachable, read timeout ->
 * qualification_<dependency>_timeout. Other errors, including a QualificationError
 * abort reason and a plain AbortError, pass through.
 */
export function classifyReachFailure(
	error: unknown,
	dependency: ReachDependency,
): unknown {
	if (isConnectFailure(error))
		return new QualificationError(`qualification_${dependency}_unreachable`);
	if (isReadTimeout(error))
		return new QualificationError(`qualification_${dependency}_timeout`);
	return error;
}

/**
 * A non-2xx answer from a dependency whose caller has no status policy of its own, named by
 * status class: qualification_<dependency>_http_429, _http_5xx or _http_4xx (any other non-2xx).
 * An ok response passes through unchanged.
 */
export function classifyReachResponse(
	response: Response,
	dependency: ReachDependency,
): Response {
	if (response.ok) return response;
	void response.body?.cancel().catch(() => {});
	const status = response.status;
	const bucket = status === 429 ? "429" : status >= 500 ? "5xx" : "4xx";
	throw new QualificationError(`qualification_${dependency}_http_${bucket}`);
}

/** Code for a thrown value that is not a QualificationError. */
export function classifyQualificationFailure(error: unknown): string {
	if (isDbCapacityError(error)) return "qualification_db_budget_exhausted";
	if (error instanceof EnvValidationError) return "qualification_env_invalid";
	if (error instanceof RuntimeSecretError)
		return "qualification_secret_missing";
	if (error instanceof InfraConnectivityError)
		return "qualification_infra_unreachable";
	// A timeout at a call that did not name its dependency: the class is known, the dependency is not.
	if (isReadTimeout(error)) return "qualification_dependency_timeout";
	// The request signal aborted without the deadline's QualificationError: the caller hung up.
	if (safeErrorDimensions(error).err_class === "AbortError")
		return "qualification_request_aborted";
	return QUALIFICATION_FAILED;
}
