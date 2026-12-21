// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/trading/placement-failure-evidence`
 * Purpose: Name a failed paper placement as one bounded string for the ledger
 *   row's `error` and the `place_failed` / `take_failed` logs (bug.5173).
 * Scope: Pure. Reads `error.details` only; writes nothing, retries nothing.
 * Invariants:
 *   - EVIDENCE_ONLY — the quote session's return values, `non_execution_proof`
 *     and `venueNoFill` keep matching the raw `errorCode`; this string is read
 *     by people and by the owner `error` read, never by control flow.
 *   - PAPER_GENERIC_CODES_ONLY — only a `PaperAdapterError` whose code is
 *     `paper_sidecar_http_error`, `paper_sidecar_unavailable` or
 *     `paper_intent_invalid` is extended. Every other error, `fok_no_match`
 *     and `paper_simulator_lost` included, returns `null` so the caller keeps
 *     today's string; live CLOB strings never move.
 *   - NO_BODY_TEXT — the status is an integer 100-599 and the reason a token
 *     (lowercase words and underscores, no digit, at most 48 characters). The
 *     adapter already proved the token; it is checked again here so a wrong
 *     `details` shape can never put free text into the ledger.
 *   - UNKNOWN_STAYS_UNKNOWN — no status and no token means the bare code.
 * Side-effects: none
 * Links: bug.5173, https://poly.cognidao.org/knowledge/paper-venue-parity
 * @public
 */

const EXTENDED_PAPER_CODES = new Set([
	"paper_sidecar_http_error",
	"paper_sidecar_unavailable",
	"paper_intent_invalid",
]);

/** The grammar of the adapter's `reason_code` (paper.adapter.ts). */
const REASON_TOKEN = /^[a-z]+(?:_[a-z]+){0,5}$/;

export function placementFailureEvidence(error: unknown): string | null {
	if (!error || typeof error !== "object") return null;
	const details = (error as { details?: unknown }).details;
	if (!details || typeof details !== "object") return null;
	const d = details as {
		error_class?: unknown;
		error_code?: unknown;
		http_status?: unknown;
		reason_code?: unknown;
	};
	if (d.error_class !== "PaperAdapterError") return null;
	if (typeof d.error_code !== "string" || !EXTENDED_PAPER_CODES.has(d.error_code))
		return null;
	const status =
		typeof d.http_status === "number" &&
		Number.isInteger(d.http_status) &&
		d.http_status >= 100 &&
		d.http_status <= 599
			? String(d.http_status)
			: null;
	const token =
		typeof d.reason_code === "string" &&
		d.reason_code.length <= 48 &&
		REASON_TOKEN.test(d.reason_code)
			? d.reason_code
			: null;
	return [d.error_code, status, token].filter((x) => x !== null).join(":");
}
