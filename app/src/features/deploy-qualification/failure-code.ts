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

/** A connect failure at a non-database call, named by the caller; other errors pass through. */
export function classifyReachFailure(error: unknown, code: string): unknown {
	return isConnectFailure(error) ? new QualificationError(code) : error;
}

/** Code for a thrown value that is not a QualificationError. */
export function classifyQualificationFailure(error: unknown): string {
	if (isDbCapacityError(error)) return "qualification_db_budget_exhausted";
	if (error instanceof EnvValidationError) return "qualification_env_invalid";
	if (error instanceof RuntimeSecretError)
		return "qualification_secret_missing";
	if (error instanceof InfraConnectivityError)
		return "qualification_infra_unreachable";
	return QUALIFICATION_FAILED;
}
