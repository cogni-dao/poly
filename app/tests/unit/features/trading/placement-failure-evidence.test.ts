// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `tests/unit/features/trading/placement-failure-evidence`
 * Purpose: bug.5173 — the stored `error` string is the paper code plus an
 *   optional status and token, and nothing else.
 */

import { describe, expect, it } from "vitest";

import { placementFailureEvidence } from "@/features/trading/placement-failure-evidence";

const paper = (details: Record<string, unknown>) => ({
	details: { error_class: "PaperAdapterError", ...details },
});

describe("placementFailureEvidence", () => {
	it("joins code, status and token", () => {
		expect(
			placementFailureEvidence(
				paper({
					error_code: "paper_sidecar_http_error",
					http_status: 422,
					reason_code: "paper_maker_admission_refused",
				}),
			),
		).toBe("paper_sidecar_http_error:422:paper_maker_admission_refused");
	});

	it("omits what is missing, so unknown stays the bare code", () => {
		expect(
			placementFailureEvidence(paper({ error_code: "paper_sidecar_unavailable" })),
		).toBe("paper_sidecar_unavailable");
		expect(
			placementFailureEvidence(
				paper({ error_code: "paper_intent_invalid", reason_code: "post_only_required" }),
			),
		).toBe("paper_intent_invalid:post_only_required");
	});

	it.each([
		["a status of 99", { http_status: 99 }],
		["a status of 600", { http_status: 600 }],
		["a fractional status", { http_status: 500.5 }],
		["a string status", { http_status: "500" }],
	])("drops %s", (_n, extra) => {
		expect(
			placementFailureEvidence(
				paper({ error_code: "paper_sidecar_http_error", ...extra }),
			),
		).toBe("paper_sidecar_http_error");
	});

	it.each([
		"Not Found",
		"clob_404",
		"deadbeef0123",
		"api key abc",
		"a".repeat(60),
		"",
		"trailing_",
		"seven_words_is_too_many_words_here",
	])("drops the token %j", (token) => {
		expect(
			placementFailureEvidence(
				paper({ error_code: "paper_sidecar_http_error", reason_code: token }),
			),
		).toBe("paper_sidecar_http_error");
	});

	it("returns null for codes and errors it does not extend", () => {
		expect(placementFailureEvidence(paper({ error_code: "fok_no_match", reason_code: "x" }))).toBeNull();
		expect(
			placementFailureEvidence(paper({ error_code: "paper_simulator_lost" })),
		).toBeNull();
		expect(
			placementFailureEvidence({
				details: { error_class: "PolyClobError", error_code: "paper_sidecar_http_error" },
			}),
		).toBeNull();
		expect(placementFailureEvidence(new Error("authorize_denied"))).toBeNull();
		expect(placementFailureEvidence(null)).toBeNull();
		expect(placementFailureEvidence("paper_sidecar_http_error")).toBeNull();
	});
});
