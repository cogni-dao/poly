// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

export { isStructuredClobRejection } from "@/features/trading/clob-executor";

export type RecoverableHardClobRejectionCode =
	| "below_min_order_size"
	| "insufficient_allowance"
	| "insufficient_balance";

const CANONICAL_BELOW_MIN_ORDER_SIZE =
	/^invalid amount for a marketable BUY order \(\$\d+(?:\.\d+)?\), min size: \$\d+(?:\.\d+)? \(https:\/\/clob\.polymarket\.com\/order\)$/;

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
