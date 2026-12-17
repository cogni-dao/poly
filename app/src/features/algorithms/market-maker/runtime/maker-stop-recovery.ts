// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type {
	CancelOrderOutcome,
	GetOrderResult,
	OrderTradeFills,
	OrderTradeFillsQuery,
} from "@cogni/poly-market-provider";
import type {
	FillAccountingPending,
	LedgerMode,
	LedgerRow,
	OrderLedger,
} from "@/features/trading";
import {
	advanceFillAccountingPending,
	canResolveUnknownPendingZero,
	extractVenueFillRole,
	finalCancellationObservation,
	isFillAccountingPendingError,
	isPendingResting,
	PendingCancelLivenessConflictError,
	parseFillAccountingPending,
	preparePendingOrderReceipt,
	receiptFillSource,
	tradeHistoryZeroObservation,
} from "@/features/trading";

import { marketMakerTargetId } from "@/shared/util/poly-target-id";

const CONDITION_ID_RE = /^0x[0-9a-fA-F]{64}$/;
const MARKET_ID_PREFIXES = ["poly:", "prediction-market:polymarket:"] as const;
const TRADE_READ_SLACK_SEC = 60;
const CANCEL_SETTLE_MS = 30_000;

function extractConditionId(row: Pick<LedgerRow, "attributes">): string | null {
	const direct = row.attributes?.condition_id;
	if (typeof direct === "string" && CONDITION_ID_RE.test(direct)) return direct;
	const market = row.attributes?.market_id;
	if (typeof market === "string") {
		const prefix = MARKET_ID_PREFIXES.find((p) => market.startsWith(p));
		const candidate = prefix ? market.slice(prefix.length) : market;
		if (CONDITION_ID_RE.test(candidate)) return candidate;
	}
	return null;
}

/** An incomplete receipt can be retried only after the risk reader sees its reservation. */
export class WarmAccountingUnconfirmedError extends Error {}

/** A rejected warm market uses the same bounded cancellation and fill proofs as Off. */
export async function recoverRejectedMakerMarket(deps: {
	ledger: OrderLedger;
	billingAccountId: string;
	mode: LedgerMode;
	conditionId: string;
	tokens: readonly { tokenId: string }[];
	current: () => boolean;
	beforeCancel: () => Promise<void>;
	executor: {
		cancelOrderWithOutcome(id: string): Promise<CancelOrderOutcome>;
		getOrder(id: string): Promise<GetOrderResult>;
		listOpenOrders?: () => Promise<Array<{ orderId: string }>>;
		getOrderFillsFromTrades?: (
			id: string,
			query: OrderTradeFillsQuery,
		) => Promise<OrderTradeFills>;
	};
	report: (fields: Record<string, unknown>) => void;
}) {
	const check = () => {
		if (!deps.current()) throw new Error("maker_stop_superseded");
	};
	check();
	const listOpen = deps.executor.listOpenOrders?.bind(deps.executor);
	const trades = deps.executor.getOrderFillsFromTrades?.bind(deps.executor);
	let release: Promise<void> | undefined;
	const complete = await recoverMakerOrders({
		ledger: deps.ledger,
		billingAccountId: deps.billingAccountId,
		mode: deps.mode,
		onlyMarket: { conditionId: deps.conditionId, tokens: deps.tokens },
		cancel: async (id) => {
			check();
			release ??= deps.beforeCancel();
			await release;
			check();
			return deps.executor.cancelOrderWithOutcome(id);
		},
		read: async (id) => {
			check();
			return deps.executor.getOrder(id);
		},
		...(deps.mode === "live" && listOpen && trades
			? {
					listOpenOrders: async () => {
						check();
						return listOpen();
					},
					readTrades: async (id, query) => {
						check();
						return trades(id, query);
					},
				}
			: {}),
		report: deps.report,
	}).catch(() => {
		throw new WarmAccountingUnconfirmedError("warm_recovery_unconfirmed");
	});
	if (!deps.current()) return;
	if (!complete) throw new Error("warm_orphan_submission_unconfirmed");
}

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
	excludeConditionIds?: ReadonlySet<string>;
	onlyMarket?: { conditionId: string; tokens: readonly { tokenId: string }[] };
	beforeCancel?: (conditionId: string) => Promise<void>;
	cancel: (orderId: string) => Promise<CancelOrderOutcome>;
	read: (orderId: string) => Promise<GetOrderResult>;
	listOpenOrders?: () => Promise<Array<{ orderId: string }>>;
	readTrades?: (
		orderId: string,
		query: OrderTradeFillsQuery,
	) => Promise<OrderTradeFills>;
	report: (fields: Record<string, unknown>) => void;
	clock?: () => Date;
}): Promise<boolean> {
	if (!deps.ledger.listMakerRecoveryPage)
		throw new Error("maker_recovery_unavailable");
	const clock = deps.clock ?? (() => new Date());
	const scan = deps.scan ?? { complete: true };
	let after = scan.after;
	let complete = scan.complete;
	let openOrderIdsPromise: Promise<Set<string>> | null = null;
	let openOrderReadStartedAtMs = 0;
	const getOpenOrderIds = (): Promise<Set<string>> | null => {
		if (!deps.listOpenOrders) return null;
		const listOpenOrders = deps.listOpenOrders;
		if (!openOrderIdsPromise) {
			openOrderReadStartedAtMs = clock().getTime();
			openOrderIdsPromise = listOpenOrders().then((orders) => {
				if (
					!Array.isArray(orders) ||
					orders.some(
						(order) =>
							!order ||
							typeof order.orderId !== "string" ||
							order.orderId.length === 0 ||
							order.orderId.trim() !== order.orderId,
					)
				)
					throw new Error("open_order_listing_unavailable");
				return new Set(orders.map((order) => order.orderId));
			});
		}
		return openOrderIdsPromise;
	};

	const tryResolveFromTrades = async (opts: {
		row: LedgerRow;
		orderId: string;
		cancelProven: boolean;
		cancelAckObservedAtMs: number;
		pendingFillAccounting: boolean;
		isNotFound: boolean;
		terminalQuantity?: boolean;
		expectedMatchedShares: number | null;
		marker: FillAccountingPending | null;
	}): Promise<"resolved" | "unconfirmed" | "resting"> => {
		if (!deps.readTrades || (!opts.isNotFound && !opts.pendingFillAccounting)) {
			return "unconfirmed";
		}
		const conditionId = extractConditionId(opts.row);
		if (!conditionId) return "unconfirmed";
		// Liveness gates completion, never authenticated positive accounting.
		const observeLiveness = async (): Promise<
			"absent" | "unconfirmed" | "resting"
		> => {
			let openIds: Set<string>;
			try {
				const openPromise = getOpenOrderIds();
				if (!openPromise) return "unconfirmed";
				openIds = await openPromise;
			} catch {
				return "unconfirmed";
			}
			if (openIds.has(opts.orderId)) {
				if (
					opts.cancelProven &&
					openOrderReadStartedAtMs < opts.cancelAckObservedAtMs
				)
					return "unconfirmed";
				if (opts.marker) {
					opts.marker = {
						...opts.marker,
						restingObservedAtMs: Math.max(
							openOrderReadStartedAtMs,
							opts.marker.restingObservedAtMs ?? 0,
						),
					};
					await deps.ledger.updateStatus({
						client_order_id: opts.row.client_order_id,
						order_id: opts.orderId,
						status: opts.marker.matchedShares === null ? "open" : "partial",
						fill_accounting_pending: opts.marker,
						hot: true,
					});
				}
				return "resting";
			}
			if (opts.isNotFound && opts.marker && isPendingResting(opts.marker)) {
				const restingAtMs = opts.marker.restingObservedAtMs ?? 0;
				if (openOrderReadStartedAtMs <= restingAtMs) return "unconfirmed";
				// A fresh authenticated absence plus the exact-order trade read
				// may supersede earlier resting knowledge; a saved cancel cannot.
				opts.marker = {
					...opts.marker,
					nonRestingObservedAtMs: openOrderReadStartedAtMs,
				};
				await deps.ledger.updateStatus({
					client_order_id: opts.row.client_order_id,
					order_id: opts.orderId,
					status: opts.marker.matchedShares === null ? "open" : "partial",
					fill_accounting_pending: opts.marker,
					hot: true,
				});
			}
			return opts.marker && isPendingResting(opts.marker)
				? "resting"
				: "absent";
		};
		try {
			// not_found needs absence before history can prove completion. A tape
			// read while still resting cannot cover fills before a later absence.
			// An unavailable listing still permits marker-owned positive progress.
			const priorLiveness = opts.isNotFound ? await observeLiveness() : null;
			if (!opts.marker && priorLiveness && priorLiveness !== "absent")
				return priorLiveness;
			const createdMs =
				opts.row.created_at instanceof Date
					? opts.row.created_at.getTime()
					: Number.NaN;
			const tradeReadStartedAtMs = clock().getTime();
			// Both positive and zero history require finality before the read starts.
			// A cancellation from this pass must first survive a durable re-read.
			const settledCancel =
				deps.mode === "live" &&
				opts.cancelProven &&
				opts.row.attributes?.maker_cancel_ack != null &&
				tradeReadStartedAtMs - opts.cancelAckObservedAtMs >= CANCEL_SETTLE_MS;
			const fills = await deps.readTrades(opts.orderId, {
				market: conditionId,
				...(Number.isFinite(createdMs)
					? { afterSec: Math.floor(createdMs / 1000) - TRADE_READ_SLACK_SEC }
					: {}),
			});
			const tradeReadReturnedAtMs = clock().getTime();
			if (fills.orderId !== opts.orderId) return "unconfirmed";
			if (
				!Number.isFinite(fills.filledShares) ||
				fills.filledShares < 0 ||
				!Number.isFinite(fills.filledUsdc) ||
				fills.filledUsdc < 0
			)
				return "unconfirmed";
			if (fills.filledShares > 0) {
				if (opts.pendingFillAccounting && !opts.marker) return "unconfirmed";
				if (
					fills.fillPrice === null ||
					!Number.isFinite(fills.fillPrice) ||
					fills.fillPrice <= 0 ||
					fills.fillPrice > 1 ||
					fills.filledUsdc <= 0 ||
					Math.abs(fills.filledUsdc - fills.filledShares * fills.fillPrice) >
						Math.max(1e-6, fills.filledUsdc * 1e-9)
				)
					return "unconfirmed";
				if (!opts.marker && !settledCancel) {
					const tokenId = opts.row.attributes?.token_id;
					if (typeof tokenId !== "string" || !tokenId) return "unconfirmed";
					const limit = opts.row.attributes?.limit_price;
					opts.marker = {
						billingAccountId: deps.billingAccountId,
						mode: deps.mode,
						conditionId,
						tokenId,
						orderId: opts.orderId,
						clientOrderId: opts.row.client_order_id,
						matchedShares: fills.filledShares,
						limitPrice:
							typeof limit === "number" && limit > 0 && limit <= 1
								? limit
								: null,
						firstPositiveAtMs: tradeReadReturnedAtMs,
						latestMatchedIncreaseAtMs: tradeReadReturnedAtMs,
					};
				}
				const floor = Math.max(
					opts.marker?.matchedShares ?? 0,
					opts.expectedMatchedShares ?? 0,
				);
				const tolerance = Math.max(1e-6, floor * 1e-9);
				if (opts.marker && fills.filledShares > floor + tolerance) {
					opts.marker = {
						...advanceFillAccountingPending(
							opts.marker,
							fills.filledShares,
							tradeReadReturnedAtMs,
						),
						quantityConflict: true,
					};
					await deps.ledger.updateStatus({
						client_order_id: opts.row.client_order_id,
						order_id: opts.orderId,
						status: "partial",
						fill_accounting_pending: opts.marker,
						hot: true,
					});
				}
				const priorCost = Number(opts.row.attributes?.filled_size_usdc ?? 0);
				if (Number.isFinite(priorCost) && fills.filledUsdc < priorCost)
					return "unconfirmed";
				const accounting = {
					filled_size_usdc: fills.filledUsdc,
					fill_price: fills.fillPrice,
					total_shares: fills.filledShares,
					realized_fill_source: "clob_associated_trades" as const,
					...(fills.executionRole
						? { venue_fill_role: fills.executionRole }
						: {}),
				};
				// Use a nonterminal write even for a stored terminal row. The ledger
				// retains its slot state and merges any newer competing marker.
				if (opts.marker)
					await deps.ledger.updateStatus({
						client_order_id: opts.row.client_order_id,
						order_id: opts.orderId,
						status: "partial",
						fill_accounting_pending: opts.marker,
						...accounting,
						reason: "quote_session_stopped",
						hot: true,
					});
				const liveness = priorLiveness ?? (await observeLiveness());
				const complete =
					liveness === "absent" &&
					(settledCancel || opts.terminalQuantity === true) &&
					((!opts.pendingFillAccounting && !opts.marker) ||
						(floor > 0 &&
							(opts.expectedMatchedShares !== null
								? Math.abs(opts.expectedMatchedShares - floor) <= tolerance &&
									Math.abs(fills.filledShares - opts.expectedMatchedShares) <=
										Math.max(1e-6, opts.expectedMatchedShares * 1e-9)
								: opts.marker?.quantityConflict !== true) &&
							Math.abs(fills.filledShares - floor) <= tolerance));
				if (!complete && !opts.marker)
					return liveness === "resting" ? "resting" : "unconfirmed";
				if (complete)
					await deps.ledger.updateStatus({
						client_order_id: opts.row.client_order_id,
						order_id: opts.orderId,
						status: "filled",
						...(opts.marker
							? {
									fill_accounting_resolution: {
										matchedShares: fills.filledShares,
										complete: true as const,
										expectedPending: opts.marker,
									},
								}
							: {}),
						...accounting,
						reason: "quote_session_stopped",
						hot: true,
					});
				deps.report({
					phase: complete ? "terminal_trade_history" : "partial_trade_history",
					order_id: opts.orderId,
					venue_status: complete ? "filled" : opts.row.status,
					expected_matched_shares: floor,
					fill_accounting_pending: !complete,
					filled_shares: fills.filledShares,
					filled_usdc: fills.filledUsdc,
				});
				return complete
					? "resolved"
					: liveness === "resting"
						? "resting"
						: "unconfirmed";
			}
			const liveness = priorLiveness ?? (await observeLiveness());
			if (liveness !== "absent") return liveness;
			// Final zero accounting needs a settled exact cancel before the read
			// starts. Row age and a same-pass acknowledgment cannot prove it.
			if (
				!settledCancel ||
				opts.expectedMatchedShares !== null ||
				fills.filledUsdc !== 0 ||
				fills.fillPrice !== null ||
				fills.tradeIds.length !== 0
			)
				return "unconfirmed";
			if (opts.marker) {
				if (
					!canResolveUnknownPendingZero(opts.row, opts.marker) ||
					isPendingResting(opts.marker)
				)
					return "unconfirmed";
				await deps.ledger.updateStatus({
					client_order_id: opts.row.client_order_id,
					order_id: opts.orderId,
					status: "canceled",
					filled_size_usdc: 0,
					total_shares: 0,
					final_order_observation: tradeHistoryZeroObservation(
						opts.orderId,
						new Date(tradeReadStartedAtMs).toISOString(),
					),
					fill_accounting_resolution: {
						matchedShares: 0,
						complete: true,
						expectedPending: opts.marker,
					},
					reason: "quote_session_stopped",
					hot: true,
				});
				return "resolved";
			}
			if (
				opts.pendingFillAccounting ||
				![
					opts.row.executed_shares,
					opts.row.attributes?.total_shares,
					opts.row.attributes?.filled_size_usdc,
				].every(
					(value) =>
						value == null ||
						((typeof value === "number" ||
							(typeof value === "string" &&
								/^[0-9]+(?:\.[0-9]+)?$/.test(value))) &&
							Number(value) === 0),
				)
			)
				return "unconfirmed";
			await deps.ledger.updateStatus({
				client_order_id: opts.row.client_order_id,
				order_id: opts.orderId,
				status: "canceled",
				filled_size_usdc: 0,
				final_order_observation: tradeHistoryZeroObservation(
					opts.orderId,
					new Date(tradeReadStartedAtMs).toISOString(),
				),
				reason: "quote_session_stopped",
				hot: true,
			});
			deps.report({
				phase: "terminal_trade_history",
				order_id: opts.orderId,
				venue_status: "canceled",
			});
			return "resolved";
		} catch {
			return "unconfirmed";
		}
	};

	{
		const rows = await deps.ledger.listMakerRecoveryPage({
			billingAccountId: deps.billingAccountId,
			mode: deps.mode,
			...(deps.onlyMarket
				? {
						market: {
							targetId: marketMakerTargetId(deps.onlyMarket.conditionId),
							marketId: `prediction-market:polymarket:${deps.onlyMarket.conditionId}`,
						},
					}
				: {}),
			...(scan.proof ? { proof: true } : {}),
			...(after ? { after, afterHasOrderId: scan.afterHasOrderId } : {}),
		});
		let next = 0;
		let accountingUnconfirmed = false;
		let reportedMissingId = false;
		await Promise.all(
			Array.from({ length: Math.min(4, rows.length) }, async () => {
				for (;;) {
					const row = rows[next++];
					if (!row) return;
					const conditionId = extractConditionId(row);
					if (deps.onlyMarket) {
						if (
							conditionId !== deps.onlyMarket.conditionId ||
							row.billing_account_id !== deps.billingAccountId ||
							row.mode !== deps.mode ||
							row.target_id !== marketMakerTargetId(conditionId) ||
							!deps.onlyMarket.tokens.some(
								(t) => t.tokenId === row.attributes?.token_id,
							)
						) {
							complete = false;
							accountingUnconfirmed = true;
							deps.report({ phase: "order_identity_mismatch" });
							continue;
						}
						if (row.order_id === null && deps.mode === "paper") {
							await deps.ledger.markError({
								client_order_id: row.client_order_id,
								error: "quote_session_unacked_at_restart",
							});
							continue;
						}
					}
					// A verified warm session owns this market's synchronization.
					// Live submissions keep their reservation and block that session.
					// Unknown account, market, or submission identity still fails closed.
					if (
						row.order_id === null &&
						conditionId &&
						deps.excludeConditionIds?.has(conditionId) &&
						(row.billing_account_id === undefined ||
							row.billing_account_id === deps.billingAccountId) &&
						(row.mode === undefined || row.mode === deps.mode) &&
						(deps.mode === "paper" ||
							((row.status === "pending" ||
								row.status === "error" ||
								row.status === "canceled") &&
								row.mode === "live" &&
								row.billing_account_id === deps.billingAccountId &&
								row.target_id === marketMakerTargetId(conditionId) &&
								typeof row.attributes?.token_id === "string" &&
								row.attributes.token_id.length > 0 &&
								!row.attributes.fill_accounting_pending &&
								Number.isFinite(Number(row.attributes.size_usdc)) &&
								Number(row.attributes.size_usdc) > 0))
					) {
						if (deps.mode === "live")
							deps.report({
								phase: "warm_submission_deferred",
								condition_id: conditionId,
							});
						continue;
					}
					if (!row.order_id) {
						complete = false;
						// One bounded diagnostic per page. Historical refusals can number
						// in the thousands. Never emit a raw adapter error or token.
						if (reportedMissingId) continue;
						reportedMissingId = true;
						deps.report({
							phase: "missing_order_id",
							client_order_id: row.client_order_id,
							status: row.status,
							observed_at_ms: row.observed_at?.getTime(),
							authorization_denied:
								row.attributes?.error === "authorize_denied",
						});
						continue;
					}
					try {
						if (
							(row.billing_account_id !== undefined &&
								row.billing_account_id !== deps.billingAccountId) ||
							(row.mode !== undefined && row.mode !== deps.mode)
						)
							throw new Error("maker_recovery_identity_mismatch");
						const pendingRaw = row.attributes?.fill_accounting_pending;
						let marker = parseFillAccountingPending(pendingRaw);
						if (
							pendingRaw != null &&
							(!marker ||
								marker.billingAccountId !== deps.billingAccountId ||
								marker.mode !== deps.mode ||
								marker.conditionId !== extractConditionId(row) ||
								marker.tokenId !== row.attributes?.token_id ||
								marker.orderId !== row.order_id ||
								marker.clientOrderId !== row.client_order_id)
						)
							throw new Error("fill_accounting_pending_identity_mismatch");
						// A retained terminal status describes accounting. A newer verified
						// resting observation still needs a fresh order read by the warm session.
						if (
							conditionId &&
							deps.excludeConditionIds?.has(conditionId) &&
							(marker
								? isPendingResting(marker)
								: row.status === "open" ||
									row.status === "partial" ||
									row.status === "pending")
						)
							continue;
						const raw = row.attributes?.maker_cancel_ack;
						const ack =
							raw && typeof raw === "object"
								? (raw as Record<string, unknown>)
								: null;
						const savedAckMs =
							typeof ack?.observed_at === "string"
								? Date.parse(ack.observed_at)
								: Number.NaN;
						const savedAckStartedAtMs =
							typeof ack?.observation_started_at_ms === "number"
								? ack.observation_started_at_ms
								: marker?.restingObservedAtMs
									? Number.NaN
									: savedAckMs;
						let cancelProven =
							ack?.source === "venue_cancel_ack" &&
							ack.billing_account_id === deps.billingAccountId &&
							ack.mode === deps.mode &&
							ack.order_id === row.order_id &&
							typeof ack.observed_at === "string" &&
							Number.isFinite(savedAckMs) &&
							Number.isFinite(savedAckStartedAtMs) &&
							savedAckStartedAtMs > 0 &&
							savedAckStartedAtMs <= savedAckMs &&
							savedAckStartedAtMs > (marker?.restingObservedAtMs ?? 0);
						let cancelAckObservedAtMs = savedAckMs;
						if (!cancelProven) {
							if (conditionId && deps.beforeCancel)
								await deps.beforeCancel(conditionId);
							const cancelStartedAtMs = clock().getTime();
							const outcome = await deps.cancel(row.order_id).catch(() => {
								deps.report({ phase: "cancel_failed", order_id: row.order_id });
								return null;
							});
							if (outcome?.status === "canceled") {
								if (!deps.ledger.recordMakerCancelAck)
									throw new Error("maker_cancel_ack_store_unavailable");
								cancelAckObservedAtMs = clock().getTime();
								await deps.ledger.recordMakerCancelAck({
									billingAccountId: deps.billingAccountId,
									mode: deps.mode,
									clientOrderId: row.client_order_id,
									orderId: row.order_id,
									observedAt: new Date(cancelAckObservedAtMs).toISOString(),
									observationStartedAtMs: cancelStartedAtMs,
								});
								cancelProven =
									cancelStartedAtMs > (marker?.restingObservedAtMs ?? 0);
							}
						}
						let expectedMatchedShares: number | null = null;
						let terminalQuantity = false;
						let pendingIdentityMismatch = false;
						let pendingFillAccounting = false;
						let effectiveStatus = row.status ?? "open";
						const orderReadStartedAtMs = clock().getTime();
						const result = await deps.read(row.order_id).catch((err) => {
							pendingFillAccounting = isFillAccountingPendingError(err);
							if (pendingFillAccounting) {
								const hint = err as {
									orderId?: unknown;
									matchedShares?: unknown;
									limitPrice?: unknown;
									venueStatus?: unknown;
								};
								if (hint.orderId !== row.order_id) {
									pendingIdentityMismatch = true;
									return null;
								}
								expectedMatchedShares =
									typeof hint.matchedShares === "number" &&
									Number.isFinite(hint.matchedShares) &&
									hint.matchedShares > 0
										? hint.matchedShares
										: null;
								terminalQuantity =
									expectedMatchedShares !== null &&
									(hint.venueStatus === "filled" ||
										hint.venueStatus === "canceled");
								const conditionId = extractConditionId(row);
								const tokenId = row.attributes?.token_id;
								const rawLimit = [
									hint.limitPrice,
									marker?.limitPrice,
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
										: (marker?.limitPrice ?? null);
								const nowMs = clock().getTime();
								const matchedShares =
									Math.max(
										marker?.matchedShares ?? 0,
										expectedMatchedShares ?? 0,
									) || null;
								if (
									conditionId &&
									typeof tokenId === "string" &&
									tokenId.length > 0
								)
									marker = {
										...marker,
										billingAccountId: deps.billingAccountId,
										mode: deps.mode,
										conditionId,
										tokenId,
										orderId: row.order_id as string,
										clientOrderId: row.client_order_id,
										...(marker?.quantityConflict ||
										(expectedMatchedShares !== null &&
											marker?.matchedShares != null &&
											expectedMatchedShares +
												Math.max(1e-6, marker.matchedShares * 1e-9) <
												marker.matchedShares)
											? { quantityConflict: true }
											: {}),
										matchedShares,
										limitPrice,
										...(["open", "partial", "pending"].includes(
											String(hint.venueStatus),
										)
											? {
													restingObservedAtMs: Math.max(
														orderReadStartedAtMs,
														marker?.restingObservedAtMs ?? 0,
													),
												}
											: (hint.venueStatus === "filled" ||
														hint.venueStatus === "canceled") &&
													expectedMatchedShares !== null &&
													(!marker?.nonRestingObservedAtMs ||
														isPendingResting(marker))
												? {
														nonRestingObservedAtMs: Math.max(
															orderReadStartedAtMs,
															marker?.nonRestingObservedAtMs ?? 0,
														),
													}
												: {}),
										firstPositiveAtMs:
											marker?.firstPositiveAtMs ??
											(matchedShares ? nowMs : null),
										latestMatchedIncreaseAtMs:
											expectedMatchedShares !== null &&
											expectedMatchedShares >
												(marker?.matchedShares ?? 0) +
													Math.max(1e-6, expectedMatchedShares * 1e-9)
												? nowMs
												: (marker?.latestMatchedIncreaseAtMs ??
													(matchedShares ? nowMs : null)),
									};
								if (
									(hint.venueStatus === "filled" ||
										hint.venueStatus === "canceled") &&
									expectedMatchedShares !== null &&
									marker &&
									!isPendingResting(marker) &&
									(effectiveStatus === "open" ||
										effectiveStatus === "partial" ||
										effectiveStatus === "pending")
								)
									effectiveStatus = "canceled";
							}
							return null;
						});
						if (pendingIdentityMismatch || (pendingFillAccounting && !marker)) {
							accountingUnconfirmed = true;
							deps.report({
								phase: "order_identity_mismatch",
								order_id: row.order_id,
							});
							complete = false;
							continue;
						}
						if (pendingFillAccounting && marker) {
							// Only a newly authenticated non-resting transition requests
							// slot release; stored terminal rows request accounting progress.
							const pendingWriteStatus =
								(effectiveStatus === "canceled" ||
									effectiveStatus === "filled") &&
								(effectiveStatus === row.status || isPendingResting(marker))
									? marker.matchedShares === null
										? "open"
										: "partial"
									: effectiveStatus;
							try {
								await deps.ledger.updateStatus({
									client_order_id: row.client_order_id,
									order_id: row.order_id,
									status: pendingWriteStatus,
									fill_accounting_pending: marker,
									hot: true,
								});
							} catch (error) {
								if (!(error instanceof PendingCancelLivenessConflictError))
									throw error;
								// The ledger committed the merged marker while refusing a
								// stale release. Continue positive recovery under its ownership.
								marker = error.marker;
								complete = false;
							}
						}
						if (
							result &&
							"found" in result &&
							result.found.order_id !== row.order_id
						) {
							complete = false;
							accountingUnconfirmed = true;
							deps.report({
								phase: "order_identity_mismatch",
								order_id: row.order_id,
							});
							continue;
						}
						if (result && "found" in result)
							marker = await preparePendingOrderReceipt({
								row,
								receipt: result.found,
								ledger: deps.ledger,
								clock,
								orderReadStartedAtMs,
								conditionId: extractConditionId(row),
								persistPositiveAccounting: true,
							});
						if (
							!result ||
							!("found" in result) ||
							(result.found.status !== "filled" &&
								result.found.status !== "canceled")
						) {
							const isNotFound =
								result !== null &&
								"status" in result &&
								result.status === "not_found";
							const resolved = await tryResolveFromTrades({
								row: { ...row, status: effectiveStatus },
								orderId: row.order_id,
								cancelProven,
								cancelAckObservedAtMs,
								pendingFillAccounting,
								terminalQuantity,
								isNotFound,
								expectedMatchedShares,
								marker,
							});
							if (resolved === "resolved") continue;
							if (
								!marker &&
								(!result ||
									("found" in result && (result.found.total_shares ?? 0) > 0))
							)
								accountingUnconfirmed = true;
							if (
								deps.onlyMarket ||
								resolved === "resting" ||
								pendingFillAccounting ||
								marker ||
								!cancelProven ||
								(result && "found" in result)
							)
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
						if (marker && isPendingResting(marker)) {
							complete = false;
							continue;
						}
						deps.report({
							phase: "terminal_read",
							order_id: row.order_id,
							venue_status: receipt.status,
						});
						const realizedFillSource = receiptFillSource(row.mode, receipt);
						const venueFillRole =
							realizedFillSource === "clob_associated_trades"
								? extractVenueFillRole(receipt.attributes)
								: undefined;
						const finalObservation =
							receipt.status === "canceled"
								? finalCancellationObservation(
										row,
										receipt,
										new Date(orderReadStartedAtMs).toISOString(),
									)
								: undefined;
						if (
							marker &&
							marker.matchedShares === null &&
							receipt.status === "canceled" &&
							receipt.filled_size_usdc === 0
						) {
							if (deps.mode === "live") {
								const resolved = await tryResolveFromTrades({
									row,
									orderId: row.order_id,
									cancelProven,
									cancelAckObservedAtMs,
									pendingFillAccounting: false,
									isNotFound: true,
									expectedMatchedShares: null,
									marker,
								});
								if (resolved !== "resolved") complete = false;
							} else if (finalObservation)
								await deps.ledger.updateStatus({
									client_order_id: row.client_order_id,
									order_id: row.order_id,
									status: "canceled",
									filled_size_usdc: 0,
									total_shares: 0,
									final_order_observation: finalObservation,
									fill_accounting_resolution: {
										matchedShares: 0,
										complete: true,
										expectedPending: marker,
									},
									hot: true,
								});
							else complete = false;
							continue;
						}
						await deps.ledger.updateStatus({
							client_order_id: row.client_order_id,
							order_id: row.order_id,
							status: receipt.status,
							...(marker &&
							receipt.total_shares !== undefined &&
							realizedFillSource !== undefined
								? {
										fill_accounting_resolution: {
											matchedShares: receipt.total_shares,
											complete: true as const,
											expectedPending: marker,
										},
									}
								: {}),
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
							...(realizedFillSource
								? { realized_fill_source: realizedFillSource }
								: {}),
							...(venueFillRole ? { venue_fill_role: venueFillRole } : {}),
							...(finalObservation
								? { final_order_observation: finalObservation }
								: {}),
							reason: "quote_session_stopped",
							hot: true,
						});
					} catch {
						complete = false;
						accountingUnconfirmed = true;
						deps.report({ phase: "recovery_failed", order_id: row.order_id });
					}
				}
			}),
		);
		if (deps.onlyMarket && accountingUnconfirmed)
			throw new WarmAccountingUnconfirmedError("warm_accounting_unconfirmed");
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
