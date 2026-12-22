// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** App-local binding for `poly.account.algorithm-failures.v1` (task.1791071228). */

import type {
	PolyAccountAlgorithmFailuresQuery,
	PolyAccountAlgorithmFailuresResponse,
} from "@cogni/poly-node-contracts";
import { getAlgorithmFailuresForAccount } from "@/features/wallet-analysis/server/algorithm-failures-read";
import type {
	AccountReadHandler,
	AccountReadStatus,
} from "./execute-account-read";

/** Filters by the account the executor authorized (ACCOUNT_IS_EXPLICIT), never the wire value. */
export const algorithmFailuresAccountReadHandler: AccountReadHandler<
	PolyAccountAlgorithmFailuresQuery,
	PolyAccountAlgorithmFailuresResponse
> = (tx, input, accountId) =>
	getAlgorithmFailuresForAccount(tx, accountId, input);

/** Counts and flags only; no account data. */
export function algorithmFailuresExtra(context: {
	status: AccountReadStatus;
	data: PolyAccountAlgorithmFailuresResponse | null;
}): Record<string, unknown> {
	const data = context.data;
	if (context.status !== "ok" || !data) return {};
	const failure = data.totals.find((t) => t.class === "failure");
	return {
		complete: data.complete,
		scannedRows: data.scanned_rows,
		reasonsCount: data.reasons.length,
		failureDecisions: failure?.decisions ?? 0,
		topReason: data.reasons[0]?.reason ?? null,
		topClass: data.reasons[0]?.class ?? null,
	};
}
