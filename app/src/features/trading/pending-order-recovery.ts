// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type {
	OrderReceipt,
	OrderTradeFills,
	OrderTradeFillsQuery,
} from "@cogni/poly-market-provider";
import {
	advanceFillAccountingPending,
	isPendingResting,
	parseFillAccountingPending,
} from "./fill-accounting-pending";
import { finalCancellationObservation } from "./ledger-lifecycle";
import { extractVenueFillRole } from "./order-ledger";
import type {
	FillAccountingPending,
	LedgerRow,
	LedgerStatus,
	OrderLedger,
} from "./order-ledger.types";

/** Recover authenticated positive execution accounting without zero-execution release. */
export async function recoverPendingOrderAccounting(
	row: LedgerRow,
	error: unknown,
	deps: {
		ledger: Pick<OrderLedger, "updateStatus">;
		clock: () => Date;
		orderReadStartedAtMs: number;
		conditionId: string | null;
		tradeReadSlackSec: number;
		/** Only for not_found after a settled venue cancel or market closure. */
		notFoundFinal?: boolean;
		claimTradeRead: () => boolean;
		readTrades?: (
			billingAccountId: string,
			orderId: string,
			query: OrderTradeFillsQuery,
		) => Promise<OrderTradeFills>;
		onOrderChanged?: (row: LedgerRow, change: { status: LedgerStatus }) => void;
		report: (fields: Record<string, unknown>, message: string) => void;
	},
): Promise<void> {
	if (row.mode !== "live" || !row.order_id) return;
	const priorRaw = row.attributes?.fill_accounting_pending;
	const prior = parseFillAccountingPending(priorRaw);
	const conditionId = deps.conditionId;
	const tokenId = row.attributes?.token_id;
	if (!conditionId || typeof tokenId !== "string" || tokenId.length === 0)
		return;
	if (
		priorRaw != null &&
		(!prior ||
			prior.billingAccountId !== row.billing_account_id ||
			prior.mode !== row.mode ||
			prior.conditionId !== conditionId ||
			prior.tokenId !== tokenId ||
			prior.orderId !== row.order_id ||
			prior.clientOrderId !== row.client_order_id)
	)
		throw new Error("fill_accounting_pending_identity_mismatch");
	const hint =
		error && typeof error === "object"
			? (error as {
					orderId?: unknown;
					matchedShares?: unknown;
					limitPrice?: unknown;
					venueStatus?: unknown;
				})
			: null;
	if (hint && hint.orderId !== row.order_id)
		throw new Error("order_identity_mismatch");
	const observedShares =
		typeof hint?.matchedShares === "number" &&
		Number.isFinite(hint.matchedShares) &&
		hint.matchedShares > 0
			? hint.matchedShares
			: null;
	const rawLimit = [
		hint?.limitPrice,
		prior?.limitPrice,
		row.attributes?.limit_price,
	].find(
		(value) =>
			typeof value === "number" &&
			Number.isFinite(value) &&
			value > 0 &&
			value <= 1,
	);
	const limitPrice =
		typeof rawLimit === "number" &&
		Number.isFinite(rawLimit) &&
		rawLimit > 0 &&
		rawLimit <= 1
			? rawLimit
			: (prior?.limitPrice ?? null);
	const matchedShares =
		Math.max(prior?.matchedShares ?? 0, observedShares ?? 0) || null;
	const nowMs = deps.clock().getTime();
	const resting = ["open", "partial", "pending"].includes(
		String(hint?.venueStatus),
	);
	const nonResting =
		hint?.venueStatus === "filled" || hint?.venueStatus === "canceled";
	const marker: FillAccountingPending = {
		...prior,
		billingAccountId: row.billing_account_id,
		mode: row.mode,
		conditionId,
		tokenId,
		orderId: row.order_id,
		clientOrderId: row.client_order_id,
		...(prior?.quantityConflict ||
		(observedShares !== null &&
			prior?.matchedShares != null &&
			observedShares + Math.max(1e-6, prior.matchedShares * 1e-9) <
				prior.matchedShares)
			? { quantityConflict: true }
			: {}),
		matchedShares,
		limitPrice,
		firstPositiveAtMs:
			prior?.firstPositiveAtMs ?? (matchedShares ? nowMs : null),
		latestMatchedIncreaseAtMs:
			observedShares !== null &&
			observedShares >
				(prior?.matchedShares ?? 0) + Math.max(1e-6, observedShares * 1e-9)
				? nowMs
				: (prior?.latestMatchedIncreaseAtMs ?? (matchedShares ? nowMs : null)),
		...(resting
			? {
					restingObservedAtMs: Math.max(
						deps.orderReadStartedAtMs,
						prior?.restingObservedAtMs ?? 0,
					),
				}
			: nonResting &&
					observedShares !== null &&
					(!prior?.nonRestingObservedAtMs || isPendingResting(prior))
				? {
						nonRestingObservedAtMs: Math.max(
							deps.orderReadStartedAtMs,
							prior?.nonRestingObservedAtMs ?? 0,
						),
					}
				: {}),
	};
	// An authenticated terminal quantity releases only the resting slot. Its
	// matched floor and accounting ownership remain durable until tape agrees.
	const effectiveStatus =
		nonResting &&
		observedShares !== null &&
		!isPendingResting(marker) &&
		(row.status === "open" ||
			row.status === "partial" ||
			row.status === "pending")
			? "canceled"
			: row.status;
	// Resting evidence requests accounting progress, not terminal completion.
	// The ledger retains the stored terminal status when merging a pending marker.
	const pendingWriteStatus =
		(effectiveStatus === "canceled" || effectiveStatus === "filled") &&
		isPendingResting(marker)
			? matchedShares !== null
				? "partial"
				: "open"
			: effectiveStatus;
	await deps.ledger.updateStatus({
		client_order_id: row.client_order_id,
		order_id: row.order_id,
		status: pendingWriteStatus,
		fill_accounting_pending: marker,
	});
	deps.report(
		{
			client_order_id: row.client_order_id,
			order_id: row.order_id,
			from: row.status,
			to: effectiveStatus,
			fill_accounting_pending: true,
			expected_matched_shares: matchedShares,
			pending_age_ms:
				marker.firstPositiveAtMs === null
					? null
					: Math.max(0, nowMs - marker.firstPositiveAtMs),
		},
		"reconciler: matched accounting recovery retained",
	);
	if (!deps.readTrades || !deps.claimTradeRead()) return;
	const fills = await deps.readTrades(row.billing_account_id, row.order_id, {
		market: conditionId,
		afterSec:
			Math.floor(row.created_at.getTime() / 1000) - deps.tradeReadSlackSec,
	});
	const tradeObservedAtMs = deps.clock().getTime();
	if (fills.orderId !== row.order_id)
		throw new Error("order_trades_identity_mismatch");
	if (
		!Number.isFinite(fills.filledShares) ||
		fills.filledShares < 0 ||
		!Number.isFinite(fills.filledUsdc) ||
		fills.filledUsdc < 0
	)
		throw new Error("order_trades_invalid");
	if (fills.filledShares === 0) return;
	if (
		fills.fillPrice === null ||
		!Number.isFinite(fills.fillPrice) ||
		fills.fillPrice <= 0 ||
		fills.fillPrice > 1 ||
		fills.filledUsdc <= 0 ||
		Math.abs(fills.filledUsdc - fills.filledShares * fills.fillPrice) >
			Math.max(1e-6, fills.filledUsdc * 1e-9)
	)
		throw new Error("order_trades_invalid");
	const tolerance = Math.max(1e-6, (matchedShares ?? 0) * 1e-9);
	const largerTape = fills.filledShares > (matchedShares ?? 0) + tolerance;
	const tapeMarker = largerTape
		? {
				...advanceFillAccountingPending(
					marker,
					fills.filledShares,
					tradeObservedAtMs,
				),
				quantityConflict: true,
			}
		: marker;
	if (largerTape)
		await deps.ledger.updateStatus({
			client_order_id: row.client_order_id,
			order_id: row.order_id,
			status: pendingWriteStatus,
			fill_accounting_pending: tapeMarker,
		});
	const priorCost = Number(row.attributes?.filled_size_usdc);
	if (
		Number.isFinite(priorCost) &&
		priorCost > 0 &&
		fills.filledUsdc < priorCost
	)
		throw new Error("verified_cumulative_cost_regression");
	const complete =
		!isPendingResting(marker) &&
		(effectiveStatus === "canceled" || effectiveStatus === "filled") &&
		matchedShares !== null &&
		(observedShares !== null
			? nonResting &&
				Math.abs(observedShares - matchedShares) <= tolerance &&
				Math.abs(fills.filledShares - observedShares) <=
					Math.max(1e-6, observedShares * 1e-9)
			: deps.notFoundFinal === true && marker.quantityConflict !== true) &&
		Math.abs(fills.filledShares - matchedShares) <= tolerance;
	await deps.ledger.updateStatus({
		client_order_id: row.client_order_id,
		order_id: row.order_id,
		status: complete ? "filled" : pendingWriteStatus,
		filled_size_usdc: fills.filledUsdc,
		fill_price: fills.fillPrice,
		total_shares: fills.filledShares,
		realized_fill_source: "clob_associated_trades",
		...(fills.executionRole ? { venue_fill_role: fills.executionRole } : {}),
		...(complete
			? {
					fill_accounting_resolution: {
						matchedShares: fills.filledShares,
						complete: true as const,
						expectedPending: marker,
					},
				}
			: {
					fill_accounting_pending: tapeMarker,
				}),
	});
	deps.onOrderChanged?.(row, { status: complete ? "filled" : effectiveStatus });
	deps.report(
		{
			client_order_id: row.client_order_id,
			order_id: row.order_id,
			from: row.status,
			to: complete ? "filled" : effectiveStatus,
			filled_shares: fills.filledShares,
			expected_matched_shares: matchedShares,
			fill_accounting_pending: !complete,
			trades_n: fills.tradeIds.length,
		},
		"reconciler: matched trade-history accounting progress",
	);
}

/** Persist newly known exposure before attempting any settled-accounting write. */
export async function preparePendingOrderReceipt(deps: {
	row: LedgerRow;
	receipt: OrderReceipt;
	ledger: Pick<OrderLedger, "updateStatus">;
	clock: () => Date;
	orderReadStartedAtMs: number;
	conditionId: string | null;
	persistPositiveAccounting?: boolean;
}): Promise<FillAccountingPending | null> {
	const { row, receipt } = deps;
	const raw = row.attributes?.fill_accounting_pending;
	const positive =
		typeof receipt.total_shares === "number" &&
		Number.isFinite(receipt.total_shares) &&
		receipt.total_shares > 0;
	if (
		raw == null &&
		(!positive || !deps.persistPositiveAccounting || row.mode !== "live")
	)
		return null;
	const tokenId = row.attributes?.token_id;
	const limit = row.attributes?.limit_price;
	const marker =
		raw == null &&
		row.order_id &&
		deps.conditionId &&
		typeof tokenId === "string" &&
		tokenId.length > 0
			? ({
					billingAccountId: row.billing_account_id,
					mode: row.mode,
					conditionId: deps.conditionId,
					tokenId,
					orderId: row.order_id,
					clientOrderId: row.client_order_id,
					matchedShares: null,
					limitPrice:
						typeof limit === "number" &&
						Number.isFinite(limit) &&
						limit > 0 &&
						limit <= 1
							? limit
							: null,
					firstPositiveAtMs: null,
					latestMatchedIncreaseAtMs: null,
				} satisfies FillAccountingPending)
			: parseFillAccountingPending(raw);
	if (
		!marker ||
		marker.billingAccountId !== row.billing_account_id ||
		marker.mode !== row.mode ||
		marker.conditionId !== deps.conditionId ||
		marker.tokenId !== row.attributes?.token_id ||
		marker.orderId !== row.order_id ||
		marker.clientOrderId !== row.client_order_id ||
		receipt.order_id !== marker.orderId
	)
		throw new Error("fill_accounting_pending_identity_mismatch");
	const shares =
		receipt.total_shares ??
		((typeof receipt.attributes?.sizeMatched === "number" ||
			(typeof receipt.attributes?.sizeMatched === "string" &&
				/^[0-9]+(?:\.[0-9]+)?$/.test(receipt.attributes.sizeMatched))) &&
		Number(receipt.attributes.sizeMatched) === 0
			? 0
			: undefined);
	if (typeof shares !== "number" || !Number.isFinite(shares) || shares < 0)
		throw new Error("fill_accounting_matched_floor_unresolved");
	const observedAtMs = deps.orderReadStartedAtMs;
	const matchedObservedAtMs = deps.clock().getTime();
	if (
		shares === 0 &&
		canResolveUnknownPendingZero(row, marker) &&
		finalCancellationObservation(
			row,
			receipt,
			new Date(observedAtMs).toISOString(),
		)?.filled_size_usdc === 0
	) {
		// This establishes non-resting state only. Live callers still require
		// closed-market or settled-cancel exhaustive trade-history proof.
		if (isPendingResting(marker)) {
			if (observedAtMs <= (marker.restingObservedAtMs ?? 0))
				throw new Error("fill_accounting_matched_floor_unresolved");
			const nonResting = { ...marker, nonRestingObservedAtMs: observedAtMs };
			await deps.ledger.updateStatus({
				client_order_id: row.client_order_id,
				order_id: marker.orderId,
				status: row.status,
				fill_accounting_pending: nonResting,
			});
			return nonResting;
		}
		return marker;
	}

	const isResting = ["open", "partial", "pending"].includes(receipt.status);
	const isTerminal =
		receipt.status === "filled" || receipt.status === "canceled";
	const advanced = {
		...(shares === 0
			? { ...marker, quantityConflict: true }
			: advanceFillAccountingPending(marker, shares, matchedObservedAtMs)),
		...(isResting
			? {
					restingObservedAtMs: Math.max(
						observedAtMs,
						marker.restingObservedAtMs ?? 0,
					),
				}
			: isTerminal &&
					(!marker.nonRestingObservedAtMs || isPendingResting(marker))
				? {
						nonRestingObservedAtMs: Math.max(
							observedAtMs,
							marker.nonRestingObservedAtMs ?? 0,
						),
					}
				: {}),
	};
	// Even when the venue returns less than our known floor, persist the
	// verified part of this receipt before rejecting terminal completion.
	const belowFloor =
		advanced.matchedShares !== null &&
		shares + Math.max(1e-6, advanced.matchedShares * 1e-9) <
			advanced.matchedShares;
	const creditPositive =
		shares > 0 && (deps.persistPositiveAccounting || belowFloor);
	if (
		advanced.matchedShares !== marker.matchedShares ||
		advanced.quantityConflict !== marker.quantityConflict ||
		advanced.restingObservedAtMs !== marker.restingObservedAtMs ||
		advanced.nonRestingObservedAtMs !== marker.nonRestingObservedAtMs
	)
		await deps.ledger.updateStatus({
			client_order_id: row.client_order_id,
			order_id: marker.orderId,
			status: creditPositive
				? "partial"
				: isPendingResting(advanced)
					? advanced.matchedShares !== null
						? "partial"
						: "open"
					: row.status,
			fill_accounting_pending: advanced,
		});
	// Positive execution is independent of resting/completion evidence. A
	// nonterminal write keeps an existing canceled slot and unresolved floor.
	if (creditPositive) {
		const source = receipt.attributes?.realizedFillSource;
		const realizedSource =
			row.mode === "live"
				? source === "clob_associated_trades"
					? source
					: undefined
				: source === "paper_order_receipt" || source === undefined
					? ("paper_order_receipt" as const)
					: undefined;
		const price = receipt.fill_price;
		const cost = receipt.filled_size_usdc;
		const priorCost = Number(row.attributes?.filled_size_usdc ?? 0);
		if (
			!realizedSource ||
			typeof price !== "number" ||
			!Number.isFinite(price) ||
			price <= 0 ||
			price > 1 ||
			!Number.isFinite(cost) ||
			cost <= 0 ||
			Math.abs(cost - shares * price) > Math.max(1e-6, cost * 1e-9) ||
			(Number.isFinite(priorCost) && cost < priorCost)
		)
			throw new Error("fill_accounting_receipt_invalid");
		const role =
			realizedSource === "clob_associated_trades"
				? extractVenueFillRole(receipt.attributes)
				: undefined;
		await deps.ledger.updateStatus({
			client_order_id: row.client_order_id,
			order_id: marker.orderId,
			status: "partial",
			fill_accounting_pending: advanced,
			filled_size_usdc: cost,
			total_shares: shares,
			fill_price: price,
			realized_fill_source: realizedSource,
			...(receipt.fees_usdc === undefined
				? {}
				: { fees_usdc: receipt.fees_usdc }),
			...(role ? { venue_fill_role: role } : {}),
		});
	}
	if (shares <= 0 || belowFloor)
		throw new Error("fill_accounting_matched_floor_unresolved");
	return advanced;
}

/** Unknown quantity can resolve as zero only in the absence of every positive fact. */
export function canResolveUnknownPendingZero(
	row: LedgerRow,
	marker: FillAccountingPending,
): boolean {
	const condition =
		row.attributes?.condition_id ??
		(typeof row.attributes?.market_id === "string"
			? row.attributes.market_id.replace(
					/^(?:poly:|prediction-market:polymarket:)/,
					"",
				)
			: null);
	if (
		marker.matchedShares !== null ||
		marker.conditionId !== condition ||
		marker.billingAccountId !== row.billing_account_id ||
		marker.mode !== row.mode ||
		marker.orderId !== row.order_id ||
		marker.clientOrderId !== row.client_order_id ||
		marker.tokenId !== row.attributes?.token_id
	)
		return false;
	const values = [
		row.executed_shares,
		row.attributes?.filled_size_usdc,
		row.attributes?.total_shares,
	];
	return values.every(
		(value) =>
			value === undefined ||
			value === null ||
			((typeof value === "number" ||
				(typeof value === "string" && /^[0-9]+(?:\.[0-9]+)?$/.test(value))) &&
				Number(value) === 0),
	);
}
