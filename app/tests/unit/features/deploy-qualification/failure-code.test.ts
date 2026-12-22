// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** bug.5298: a qualification failure names its dependency class with a fixed code. */
import { describe, expect, it } from "vitest";
import { QualificationError } from "@/features/deploy-qualification/challenge";
import {
	classifyDbConnectFailure,
	classifyQualificationFailure,
	classifyReachFailure,
	QUALIFICATION_FAILED,
} from "@/features/deploy-qualification/failure-code";
import {
	InfraConnectivityError,
	RuntimeSecretError,
} from "@/shared/env/invariants";
import { EnvValidationError } from "@/shared/env/server-env";

const withCause = (code: string, message = "boom") =>
	new Error("Failed query", {
		cause: Object.assign(new Error(message), { code }),
	});
const codeOf = (error: unknown) =>
	error instanceof QualificationError ? error.code : "passed_through";

describe("classifyDbConnectFailure", () => {
	it.each([
		["ECONNREFUSED", "qualification_db_unreachable"],
		["ETIMEDOUT", "qualification_db_unreachable"],
		["CONNECT_TIMEOUT", "qualification_db_unreachable"],
		["CONNECTION_CLOSED", "qualification_db_unreachable"],
		["ENOTFOUND", "qualification_db_unreachable"],
		["08006", "qualification_db_unreachable"],
		["28000", "qualification_db_auth_refused"],
		["28P01", "qualification_db_auth_refused"],
	])("names a database cause code %s", (code, expected) => {
		expect(codeOf(classifyDbConnectFailure(withCause(code)))).toBe(expected);
	});

	it("passes capacity and unknown errors through for the route", () => {
		const capacity = withCause("53300");
		expect(classifyDbConnectFailure(capacity)).toBe(capacity);
		const other = withCause("42P01");
		expect(classifyDbConnectFailure(other)).toBe(other);
		const plain = new TypeError("x");
		expect(classifyDbConnectFailure(plain)).toBe(plain);
	});
});

describe("classifyReachFailure", () => {
	it("names the caller's dependency for a connect failure", () => {
		expect(
			codeOf(
				classifyReachFailure(
					withCause("ECONNREFUSED"),
					"qualification_companion_unreachable",
				),
			),
		).toBe("qualification_companion_unreachable");
		for (const code of ["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"])
			expect(
				codeOf(
					classifyReachFailure(
						withCause(code),
						"qualification_companion_unreachable",
					),
				),
			).toBe("qualification_companion_unreachable");
		expect(
			codeOf(
				classifyReachFailure(
					withCause("ENOTFOUND"),
					"qualification_discovery_unreachable",
				),
			),
		).toBe("qualification_discovery_unreachable");
	});

	it("leaves aborts, timeouts and other errors untouched", () => {
		const abort = new DOMException("aborted", "AbortError");
		expect(classifyReachFailure(abort, "x")).toBe(abort);
		const other = new TypeError("bad url");
		expect(classifyReachFailure(other, "x")).toBe(other);
	});
});

describe("classifyQualificationFailure", () => {
	it("names capacity and the infra classes /readyz already maps", () => {
		expect(classifyQualificationFailure(withCause("53300"))).toBe(
			"qualification_db_budget_exhausted",
		);
		expect(
			classifyQualificationFailure(
				new EnvValidationError({
					code: "INVALID_ENV",
					missing: ["X"],
					invalid: [],
				}),
			),
		).toBe("qualification_env_invalid");
		expect(classifyQualificationFailure(new RuntimeSecretError("x"))).toBe(
			"qualification_secret_missing",
		);
		expect(classifyQualificationFailure(new InfraConnectivityError("x"))).toBe(
			"qualification_infra_unreachable",
		);
	});

	it("keeps the generic code for anything unclassified", () => {
		for (const error of [
			new Error("x"),
			new TypeError("x"),
			new RangeError("x"),
			new SyntaxError("x"),
			withCause("ECONNREFUSED"),
			"not an error",
		])
			expect(classifyQualificationFailure(error)).toBe(QUALIFICATION_FAILED);
	});

	it("returns a snake_case code with no message text, address or secret", () => {
		const code = classifyQualificationFailure(
			withCause("53300", "too many connections 10.1.2.3:5432 password=hunter2"),
		);
		expect(code).toMatch(/^[a-z][a-z0-9_]{0,80}$/);
	});
});
