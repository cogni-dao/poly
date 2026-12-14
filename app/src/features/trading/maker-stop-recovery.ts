// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type {
	CancelOrderOutcome,
	GetOrderResult,
} from "@cogni/poly-market-provider";
import type { LedgerMode, OrderLedger } from "./order-ledger.types";

/** Process at most one page per pass; only exact venue identities may be canceled. */
export async function recoverMakerOrders(deps: {
	ledger: OrderLedger;
	scan?: {
		after?: string;
		afterHasOrderId?: boolean;
		proof?: boolean;
		needsProof?: boolean;
		complete: boolean;
	};
	billingAccountId: string;
	mode: LedgerMode;
	cancel: (orderId: string) => Promise<CancelOrderOutcome>;
	read: (orderId: string) => Promise<GetOrderResult>;
	report: (fields: Record<string, unknown>) => void;
}): Promise<boolean> {
	if (!deps.ledger.listMakerRecoveryPage)
		throw new Error("maker_recovery_unavailable");
	const scan = deps.scan ?? { complete: true };
	let after = scan.after;
	let complete = scan.complete;
	{
		const rows = await deps.ledger.listMakerRecoveryPage({
			billingAccountId: deps.billingAccountId,
			mode: deps.mode,
			...(scan.proof ? { proof: true } : {}),
			...(after ? { after, afterHasOrderId: scan.afterHasOrderId } : {}),
		});
		let next = 0;
		await Promise.all(
			Array.from({ length: Math.min(4, rows.length) }, async () => {
				for (;;) {
					const row = rows[next++];
					if (!row) return;
					if (!row.order_id) {
						complete = false;
						deps.report({
							phase: "missing_order_id",
							client_order_id: row.client_order_id,
						});
						continue;
					}
					try {
						const raw = row.attributes?.maker_cancel_ack;
						const ack =
							raw && typeof raw === "object"
								? (raw as Record<string, unknown>)
								: null;
						let cancelProven =
							ack?.source === "venue_cancel_ack" &&
							ack.billing_account_id === deps.billingAccountId &&
							ack.mode === deps.mode &&
							ack.order_id === row.order_id &&
							typeof ack.observed_at === "string";
						if (!cancelProven) {
							const outcome = await deps.cancel(row.order_id).catch(() => {
								deps.report({ phase: "cancel_failed", order_id: row.order_id });
								return null;
							});
							if (outcome?.status === "canceled") {
								if (!deps.ledger.recordMakerCancelAck)
									throw new Error("maker_cancel_ack_store_unavailable");
								await deps.ledger.recordMakerCancelAck({
									billingAccountId: deps.billingAccountId,
									mode: deps.mode,
									clientOrderId: row.client_order_id,
									orderId: row.order_id,
									observedAt: new Date().toISOString(),
								});
								cancelProven = true;
							}
						}
						const result = await deps.read(row.order_id).catch(() => null);
						if (
							result &&
							"found" in result &&
							result.found.order_id !== row.order_id
						) {
							complete = false;
							deps.report({
								phase: "order_identity_mismatch",
								order_id: row.order_id,
							});
							continue;
						}
						if (
							!result ||
							!("found" in result) ||
							(result.found.status !== "filled" &&
								result.found.status !== "canceled")
						) {
							if (!cancelProven || (result && "found" in result))
								complete = false;
							deps.report({
								phase: cancelProven
									? "cancel_ack_verified"
									: "read_unconfirmed",
								order_id: row.order_id,
							});
							continue;
						}
						const receipt = result.found;
						deps.report({
							phase: "terminal_read",
							order_id: row.order_id,
							venue_status: receipt.status,
						});
						await deps.ledger.updateStatus({
							client_order_id: row.client_order_id,
							order_id: row.order_id,
							status: receipt.status,
							filled_size_usdc: receipt.filled_size_usdc,
							...(receipt.fill_price === undefined
								? {}
								: { fill_price: receipt.fill_price }),
							...(receipt.total_shares === undefined
								? {}
								: { total_shares: receipt.total_shares }),
							...(receipt.fees_usdc === undefined
								? {}
								: { fees_usdc: receipt.fees_usdc }),
							reason: "quote_session_stopped",
						});
					} catch {
						complete = false;
						deps.report({ phase: "recovery_failed", order_id: row.order_id });
					}
				}
			}),
		);
		if (rows.length < 100) {
			delete scan.after;
			delete scan.afterHasOrderId;
			if (!scan.proof && scan.needsProof) {
				scan.proof = true;
				delete scan.needsProof;
				scan.complete = true;
				return false;
			}
			delete scan.proof;
			scan.complete = true;
			return complete;
		}
		after = rows[rows.length - 1]?.client_order_id;
		if (!after) throw new Error("maker_recovery_cursor_missing");
		scan.after = after;
		if (!scan.proof) scan.needsProof = true;
		scan.afterHasOrderId = Boolean(rows[rows.length - 1]?.order_id);
		scan.complete = complete;
		return false;
	}
}
