// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { POLY_CLOB_ERROR_CODES } from "@cogni/poly-market-provider/adapters/polymarket";

import type { NonExecutionProof, OrderLedger } from "@/features/trading";
import type { PositionGapRuntimeStore } from "./position-gap-runtime-store";

const CLOB_ERROR_CODES = new Set<string>(Object.values(POLY_CLOB_ERROR_CODES));

export type RecoverableHardClobRejectionCode =
	| "below_min_order_size"
	| "insufficient_allowance"
	| "insufficient_balance";

const CANONICAL_BELOW_MIN_ORDER_SIZE =
	/^invalid amount for a marketable BUY order \(\$\d+(?:\.\d+)?\), min size: \$\d+(?:\.\d+)? \(https:\/\/clob\.polymarket\.com\/order\)$/;

/**
 * Production bundles may load two copies of the provider package, so
 * `instanceof ClobRejectionError` is not a stable boundary. The error name and
 * complete structured details are the cross-bundle contract. The one generic
 * client error accepted here must carry both the adapter's below-min code and
 * the CLOB's canonical pre-acceptance rejection; transport errors fail closed.
 */
export function isStructuredClobRejection(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const candidate = error as {
		name?: unknown;
		message?: unknown;
		details?: {
			error_code?: unknown;
			reason?: unknown;
			response_keys?: unknown;
		};
	};
	const hasStructuredDetails =
		candidate.details !== null &&
		typeof candidate.details === "object" &&
		typeof candidate.details.error_code === "string" &&
		CLOB_ERROR_CODES.has(candidate.details.error_code) &&
		Array.isArray(candidate.details.response_keys) &&
		candidate.details.response_keys.every((key) => typeof key === "string");
	if (!hasStructuredDetails) return false;
	if (candidate.name === "ClobRejectionError") return true;
	return (
		candidate.details?.error_code ===
			POLY_CLOB_ERROR_CODES.belowMinOrderSize &&
		candidate.details?.reason === POLY_CLOB_ERROR_CODES.belowMinOrderSize &&
		typeof candidate.message === "string" &&
		CANONICAL_BELOW_MIN_ORDER_SIZE.test(candidate.message)
	);
}

/**
 * Only the adapter's stable explicit-rejection message or the CLOB's canonical
 * below-min response is durable proof that an old ambiguous submission created
 * no order. Free-form text and transport errors remain ambiguous and fail closed.
 */
export function recoverableHardClobRejectionCode(
	detail: string | null | undefined,
	submittedAt?: Date | null,
): RecoverableHardClobRejectionCode | null {
	if (!detail) return null;
	const match =
		/^PolymarketClobAdapter\.placeOrder: CLOB rejected order \(error_code=(insufficient_allowance|insufficient_balance), response_keys=\[[^\]]*\], reason="\1", clob_error="/.exec(
			detail,
		);
	if (match?.[1]) return match[1] as RecoverableHardClobRejectionCode;
	const belowMinMatch =
		/^PolymarketClobAdapter\.placeOrder: CLOB rejected order \(error_code=below_min_order_size, response_keys=\[[^\]]*\], reason="below_min_order_size", clob_error="([^"]+)"\)$/.exec(
			detail,
		);
	if (
		belowMinMatch?.[1] &&
		CANONICAL_BELOW_MIN_ORDER_SIZE.test(belowMinMatch[1])
	) {
		return "below_min_order_size";
	}
	if (CANONICAL_BELOW_MIN_ORDER_SIZE.test(detail)) {
		return "below_min_order_size";
	}

	// Before the structured adapter boundary shipped, clob-client's ApiError
	// message was persisted verbatim while its typed `insufficient_allowance`
	// evidence existed only in the sibling CLOB log. This exact vendor response
	// is still a hard pre-acceptance rejection, but the compatibility decoder is
	// deliberately time-bounded so a future free-form error cannot unlock an
	// ambiguous action. The last legacy production bundle was replaced on
	// 2026-10-08; all newer failures persist the structured prefix above.
	const legacyCutoverMs = Date.parse("2026-10-08T18:30:00.000Z");
	if (
		submittedAt &&
		submittedAt.getTime() < legacyCutoverMs &&
		/^not enough balance \/ allowance: the allowance is not enough -> spender: 0xd91e80cf2e7be2e162c6513ced06f1dd0da35296, allowance: \d+, sum of matched orders: \d+, order amount \(inc\. fees\): \d+ \(https:\/\/clob\.polymarket\.com\/order\)$/i.test(
			detail,
		)
	) {
		return "insufficient_allowance";
	}
	return null;
}

/**
 * Proof that a failed `placeBuy` never executed, or null when its outcome is
 * not proven. Same rule as quote-session's placement catch:
 * - the injected trade executor throws `not_authorized` only before venue
 *   submission (authorize, preflight and dispatch-fence refusals; the paper and
 *   CLOB fences sit immediately before their single order POST), so
 *   `dispatch_fence` is a pre-dispatch retirement and every other reason an
 *   executor authorize denial;
 * - a structured CLOB `fok_no_match` or `taker_refused` is the venue's (or the
 *   adapter's pre-dispatch) explicit no-fill.
 * Every other rejection stays unproven: a `success:false` body can carry an
 * order id, and transport errors are ambiguous.
 */
export function placementFailureNonExecutionProof(
	error: unknown,
	observedAt: string,
): NonExecutionProof | null {
	if (error instanceof Error && error.name === "PolyTradeExecutorError") {
		const refusal = error as Error & { code?: unknown; reason?: unknown };
		if (
			refusal.code !== "not_authorized" ||
			typeof refusal.reason !== "string" ||
			refusal.reason.length === 0
		)
			return null;
		return {
			source:
				refusal.reason === "dispatch_fence"
					? "pre_dispatch_retirement"
					: "executor_authorize_denied",
			reason: refusal.reason,
			observed_at: observedAt,
		};
	}
	if (!isStructuredClobRejection(error)) return null;
	const code = (error as { details: { error_code: string } }).details
		.error_code;
	return code === POLY_CLOB_ERROR_CODES.fokNoMatch ||
		code === POLY_CLOB_ERROR_CODES.takerRefused
		? {
				source: "venue_explicit_rejection",
				reason: code,
				observed_at: observedAt,
			}
		: null;
}

/**
 * Release a BUY action as known-rejected, then mark its ledger row errored.
 * The row carries `proof` only when this call moved the action. A proof that
 * rests on the action never having been submitted (`requireUnsubmitted`) also
 * needs it to have moved from `reserved` or `ledgered`: an action another
 * process already moved to `submitting` may be on the venue (bug.5322). A
 * proof read off this call's own placement error does not depend on row state.
 */
export async function retireBuyAction(
	deps: {
		store: Pick<PositionGapRuntimeStore, "markKnownRejectedFrom">;
		ledger: Pick<OrderLedger, "markError">;
	},
	action: { id: string; clientOrderId: string },
	detail: string,
	proof: NonExecutionProof | null,
	requireUnsubmitted: boolean,
): Promise<void> {
	const from = await deps.store.markKnownRejectedFrom(action.id, detail);
	const proven =
		proof !== null &&
		from !== null &&
		(!requireUnsubmitted || from === "reserved" || from === "ledgered");
	await deps.ledger.markError({
		client_order_id: action.clientOrderId,
		error: detail,
		...(proven ? { non_execution_proof: proof } : {}),
	});
}
