// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * App-local binding for `poly.account.maker-ledger-snapshot.v1` (`story.5043` Task B).
 */

import type {
	PolyAccountMakerLedgerSnapshotQuery,
	PolyAccountMakerLedgerSnapshotResponse,
} from "@cogni/poly-node-contracts";
import { getMakerLedgerSnapshotForAccount } from "@/features/wallet-analysis/server/maker-ledger-snapshot-read";
import type {
	AccountReadHandler,
	AccountReadStatus,
} from "./execute-account-read";

export function makerLedgerSnapshotAccountReadHandler(
	environment: string,
): AccountReadHandler<
	PolyAccountMakerLedgerSnapshotQuery,
	PolyAccountMakerLedgerSnapshotResponse
> {
	return (tx, input, accountId) =>
		getMakerLedgerSnapshotForAccount(tx, accountId, environment, {
			since: input.since,
			...(input.until !== undefined ? { until: input.until } : {}),
			...(input.mode !== undefined ? { mode: input.mode } : {}),
		});
}

export function makerLedgerSnapshotExtra(context: {
	status: AccountReadStatus;
	data: PolyAccountMakerLedgerSnapshotResponse | null;
}): Record<string, unknown> {
	const data = context.data;
	return {
		legsCount: data?.legs.length ?? 0,
		...(context.status === "ok" && data
			? {
					fillsTruncated: data.fills_truncated,
					makerOpenOrders: data.maker_open_orders,
					writerGuardStatus: data.writer_guard.status,
				}
			: {}),
	};
}
