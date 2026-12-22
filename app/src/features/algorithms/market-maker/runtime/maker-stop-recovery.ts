// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type {
	CancelOrderOutcome,
	GetOrderResult,
	OrderTradeFills,
	OrderTradeFillsQuery,
} from "@cogni/poly-market-provider";
import type { LedgerMode, LedgerRow, OrderLedger } from "@/features/trading";
import {
	extractVenueFillRole,
	finalCancellationObservation,
	isFillAccountingPendingError,
	ownTradesInput,
	PAPER_READ_UNAVAILABLE_REASON,
	PAPER_SIMULATOR_LOST_REASON,
	paperSavedFillTerminal,
	tradeHistoryZeroObservation,
} from "@/features/trading";

const CONDITION_ID_RE = /^0x[0-9a-fA-F]{64}$/;
const MARKET_ID_PREFIXES = ["poly:", "prediction-market:polymarket:"] as const;
const TRADE_READ_SLACK_SEC = 60;
const ZERO_FILL_SETTLE_MS = 30_000;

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

/** Stable codes only; raw venue and error text never reaches logs. */
function readErrorCode(message: string | undefined): string {
	if (!message) return "none";
	if (/http_status=429/.test(message)) return "http_429";
	if (/http_status=4\d\d/.test(message)) return "http_4xx";
	if (/http_status=5\d\d/.test(message)) return "http_5xx";
	if (/timeout|timed out|abort/i.test(message)) return "timeout";
	if (message.includes("maker_stop_superseded")) return "superseded";
	return "other";
}

function cancelReasonCode(reason: string): string {
	// The venue's not-found text is itself ambiguous between gone and matched.
	if (/not found|can't be found|cannot be found/i.test(reason))
		return "not_found_or_matched";
	if (/matched/i.test(reason)) return "matched";
	if (/already/i.test(reason)) return "already_terminal";
	return "other";
}

/** Stable code for a thrown recovery error; internal maker_* and ledger_* codes pass through. */
export function recoveryErrorCode(err: unknown): string {
	const message = err instanceof Error ? err.message : String(err);
	return /^(?:maker|ledger)_[a-z_]+$/.test(message)
		? message
		: readErrorCode(message);
}

/**
 * bug.5262: consecutive passes a refused cancel plus a non-4xx read error may
 * leave one order unresolved before recovery treats the refusal as definitive.
 * A retry bound inside recovery, the same on every environment; it adds no gate.
 * Past it, the existing evidence (strict open-order list plus trade history)
 * settles an order the venue no longer holds; an open or unknowable order stays
 * a recorded block, never a silent one.
 */
export const RECOVERY_UNREADABLE_PASSES = 10;
const unreadablePasses = new Map<
	string,
	{ passes: number; firstAt: string; kind: string }
>();

const UNRESOLVED_PHASES = new Set([
	"missing_order_id",
	"order_identity_mismatch",
	"read_unconfirmed",
	"recovery_failed",
]);

/** Process at most one page per pass; only exact venue identities may be canceled. */
export async function recoverMakerOrders(deps: {
	ledger: OrderLedger;
	retain?: (row: LedgerRow) => boolean;
	/** Matched rows from this same page when promotion fails. */
	withdraw?: readonly LedgerRow[];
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
	listOpenOrders?: () => Promise<Array<{ orderId: string }>>;
	/** listOpenOrders is the complete all-signer venue read and throws when unavailable. */
	strictOpenOrders?: boolean;
	readTrades?: (
		orderId: string,
		query: OrderTradeFillsQuery,
	) => Promise<OrderTradeFills>;
	report: (fields: Record<string, unknown>) => void;
}): Promise<boolean> {
	let unresolved = 0;
	let rowCount = 0;
	const report = (fields: Record<string, unknown>) => {
		if (UNRESOLVED_PHASES.has(String(fields.phase))) unresolved++;
		deps.report(fields);
	};
	try {
		return await recoverPage(
			deps,
			report,
			() => unresolved,
			(rows) => {
				rowCount = rows;
			},
		);
	} catch (err) {
		// A thrown pass still ends in exactly one terminal event.
		report({
			phase: "recovery_pass",
			outcome: "error",
			rows: rowCount,
			unresolved,
			error_code: recoveryErrorCode(err),
		});
		throw err;
	}
}

async function recoverPage(
	deps: Parameters<typeof recoverMakerOrders>[0],
	report: (fields: Record<string, unknown>) => void,
	unresolved: () => number,
	onRows: (rows: number) => void,
): Promise<boolean> {
	if (!deps.ledger.listMakerRecoveryPage)
		throw new Error("maker_recovery_unavailable");
	const scan = deps.scan ?? { complete: true };
	const passKeyOf = (orderId: string) =>
		`${deps.billingAccountId}:${deps.mode}:${orderId}`;
	let after = scan.after;
	let complete = scan.complete;
	let openOrderIdsPromise: Promise<Set<string>> | null = null;
	const getOpenOrderIds = (): Promise<Set<string>> | null => {
		if (!deps.listOpenOrders) return null;
		const listOpenOrders = deps.listOpenOrders;
		openOrderIdsPromise ??= listOpenOrders().then(
			(orders) => new Set(orders.map((order) => order.orderId)),
		);
		return openOrderIdsPromise;
	};

	const tryResolveFromTrades = async (opts: {
		row: LedgerRow;
		orderId: string;
		cancelProven: boolean;
		pendingFillAccounting: boolean;
		isNotFound: boolean;
		/** The venue refused the cancel and the order read failed outright. */
		refusedUnreadable?: boolean;
		/**
		 * bug.5233: the venue refused the cancel as gone and its own read shows
		 * nothing matched, under a status the adapter does not recognize.
		 */
		refusedZeroMatched?: boolean;
	}): Promise<"resolved" | "unconfirmed"> => {
		if (
			!deps.readTrades ||
			(!opts.isNotFound &&
				!opts.pendingFillAccounting &&
				!opts.refusedUnreadable &&
				!opts.refusedZeroMatched)
		) {
			return "unconfirmed";
		}
		const conditionId = extractConditionId(opts.row);
		const openPromise = getOpenOrderIds();
		if (!conditionId || !openPromise) return "unconfirmed";
		try {
			const openIds = await openPromise;
			if (openIds.has(opts.orderId)) return "unconfirmed";
			const createdMs =
				opts.row.created_at instanceof Date
					? opts.row.created_at.getTime()
					: Number.NaN;
			const fills = await deps.readTrades(opts.orderId, {
				market: conditionId,
				...(Number.isFinite(createdMs)
					? { afterSec: Math.floor(createdMs / 1000) - TRADE_READ_SLACK_SEC }
					: {}),
			});
			if (fills.orderId !== opts.orderId) return "unconfirmed";
			if (fills.filledShares > 0) {
				await deps.ledger.updateStatus({
					client_order_id: opts.row.client_order_id,
					order_id: opts.orderId,
					status: "filled",
					filled_size_usdc: fills.filledUsdc,
					...(fills.fillPrice !== null ? { fill_price: fills.fillPrice } : {}),
					total_shares: fills.filledShares,
					realized_fill_source: "clob_associated_trades",
					...(fills.executionRole
						? { venue_fill_role: fills.executionRole }
						: {}),
					...(fills.trades ? { trades: fills.trades } : {}),
					reason: "quote_session_stopped",
					hot: true,
				});
				report({
					phase: "terminal_trade_history",
					order_id: opts.orderId,
					venue_status: "filled",
					filled_shares: fills.filledShares,
					filled_usdc: fills.filledUsdc,
				});
				return "resolved";
			}
			// A matched order awaiting trade indexing must never settle as zero-fill canceled.
			if (opts.pendingFillAccounting) return "unconfirmed";
			const updatedMs =
				opts.row.updated_at instanceof Date
					? opts.row.updated_at.getTime()
					: Number.NaN;
			const settledQuiet =
				Number.isFinite(updatedMs) &&
				Date.now() - updatedMs >= ZERO_FILL_SETTLE_MS;
			// The venue's own zero matched count is final; trade indexing cannot lag it.
			if (!opts.cancelProven && !opts.refusedZeroMatched && !settledQuiet)
				return "unconfirmed";
			await deps.ledger.updateStatus({
				client_order_id: opts.row.client_order_id,
				order_id: opts.orderId,
				status: "canceled",
				filled_size_usdc: 0,
				final_order_observation: tradeHistoryZeroObservation(
					opts.orderId,
					new Date().toISOString(),
				),
				reason: "quote_session_stopped",
				hot: true,
			});
			report({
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
		const rows =
			deps.withdraw ??
			(await deps.ledger.listMakerRecoveryPage({
				billingAccountId: deps.billingAccountId,
				mode: deps.mode,
				...(scan.proof ? { proof: true } : {}),
				...(after ? { after, afterHasOrderId: scan.afterHasOrderId } : {}),
			}));
		onRows(rows.length);
		let next = 0;
		await Promise.all(
			Array.from({ length: Math.min(4, rows.length) }, async () => {
				for (;;) {
					const row = rows[next++];
					if (!row) return;
					if (!row.order_id) {
						complete = false;
						report({
							phase: "missing_order_id",
							client_order_id: row.client_order_id,
						});
						continue;
					}
					try {
						if (deps.retain?.(row)) continue;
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
						let outcome: CancelOrderOutcome | null = null;
						if (!cancelProven) {
							outcome = await deps.cancel(row.order_id).catch((err) => {
								report({
									phase: "cancel_failed",
									order_id: row.order_id,
									error_code: recoveryErrorCode(err),
								});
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
						let pendingFillAccounting = false;
						let readError: string | undefined;
						const result = await deps.read(row.order_id).catch((err) => {
							pendingFillAccounting = isFillAccountingPendingError(err);
							readError = (
								err instanceof Error ? err.message : String(err)
							).slice(0, 160);
							return null;
						});
						if (
							result &&
							"found" in result &&
							result.found.order_id !== row.order_id
						) {
							complete = false;
							report({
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
							const isNotFound =
								result !== null &&
								"status" in result &&
								result.status === "not_found";
							// bug.5201: a prior sidecar boot issued this paper order and its
							// simulator is gone, so only the saved paper fill can be final.
							const simulatorLost =
								isNotFound && deps.mode === "paper"
									? result.simulatorLost
									: undefined;
							const lostTerminal = simulatorLost
								? paperSavedFillTerminal(
										row,
										row.order_id,
										new Date().toISOString(),
										PAPER_SIMULATOR_LOST_REASON,
										simulatorLost,
									)
								: null;
							if (simulatorLost && lostTerminal) {
								await deps.ledger.updateStatus({ ...lostTerminal, hot: true });
								report({
									phase: "terminal_simulator_lost",
									order_id: row.order_id,
									filled_usdc: lostTerminal.filled_size_usdc ?? 0,
									issued_boot: simulatorLost.issuedBoot,
									current_boot: simulatorLost.currentBoot,
								});
								continue;
							}
							// bug.5262: the paper sidecar's read keeps failing. Settles only
							// when its cancel says the order is gone; a refusal as matched stays
							// a recorded block.
							const paperUnreadable =
								deps.mode === "paper" &&
								result === null &&
								!pendingFillAccounting &&
								(outcome?.status === "not_found" ||
									outcome?.status === "not_canceled");
							// A refused cancel plus an unreadable order cannot be resting
							// unless the open-order list shows it; trades settle its fills.
							// Only a definitive client refusal counts; outages and 429 never do.
							const refusedAndUnreadable =
								deps.strictOpenOrders === true &&
								result === null &&
								!pendingFillAccounting &&
								(outcome?.status === "not_canceled" ||
									outcome?.status === "not_found");
							const definitiveClientRefusal =
								/http_status=4\d\d/.test(readError ?? "") &&
								!/http_status=429/.test(readError ?? "");
							// bug.5262: count consecutive passes of a refused cancel with an
							// unreadable order; any other outcome starts the count over.
							const passKey = passKeyOf(row.order_id);
							const counted =
								paperUnreadable ||
								(refusedAndUnreadable && !definitiveClientRefusal);
							// A run counts one kind of refusal; a different answer restarts it.
							const kind =
								deps.mode === "paper" ? (outcome?.status ?? "none") : "live";
							const previous = unreadablePasses.get(passKey);
							const seen = previous?.kind === kind ? previous : undefined;
							const passes = counted ? (seen?.passes ?? 0) + 1 : 0;
							const firstUnresolvedAt =
								seen?.firstAt ?? new Date().toISOString();
							if (counted)
								unreadablePasses.set(passKey, {
									passes,
									firstAt: firstUnresolvedAt,
									kind,
								});
							else unreadablePasses.delete(passKey);
							const exhausted = passes >= RECOVERY_UNREADABLE_PASSES;
							if (
								paperUnreadable &&
								outcome?.status === "not_found" &&
								exhausted
							) {
								const unreadableTerminal = paperSavedFillTerminal(
									row,
									row.order_id,
									new Date().toISOString(),
									PAPER_READ_UNAVAILABLE_REASON,
									undefined,
									passes,
								);
								if (unreadableTerminal) {
									await deps.ledger.updateStatus({
										...unreadableTerminal,
										hot: true,
									});
									unreadablePasses.delete(passKey);
									report({
										phase: "terminal_read_unavailable",
										order_id: row.order_id,
										filled_usdc: unreadableTerminal.filled_size_usdc ?? 0,
										unreadable_passes: passes,
									});
									continue;
								}
							}
							const refusedUnreadable =
								refusedAndUnreadable && (definitiveClientRefusal || exhausted);
							// bug.5233: a venue-cleared order (sports clear-book-on-start)
							// refuses its cancel as gone yet still reads, under a status
							// the adapter maps to pending. The strict open-order list and
							// trade history settle it; matched shares keep it unconfirmed.
							const refusedUnrecognized =
								deps.strictOpenOrders === true &&
								result !== null &&
								"found" in result &&
								result.found.status === "pending" &&
								(outcome?.status === "not_canceled" ||
									outcome?.status === "not_found");
							const refusedZeroMatched =
								refusedUnrecognized &&
								result !== null &&
								"found" in result &&
								result.found.filled_size_usdc === 0 &&
								result.found.total_shares === undefined;
							const resolved = await tryResolveFromTrades({
								row,
								orderId: row.order_id,
								cancelProven,
								pendingFillAccounting:
									pendingFillAccounting ||
									(refusedUnrecognized && !refusedZeroMatched),
								isNotFound,
								refusedUnreadable,
								refusedZeroMatched,
							});
							if (resolved === "resolved") {
								unreadablePasses.delete(passKey);
								continue;
							}
							if (exhausted && passes % RECOVERY_UNREADABLE_PASSES === 0) {
								report({
									phase: "maker_recovery_blocked",
									order_id: row.order_id,
									state: "blocked_open_or_unreadable",
									unreadable_passes: passes,
									read_error_code: readErrorCode(readError),
								});
								// The row carries the block too, so an account read sees it.
								// A failed write never changes what this pass decides.
								await Promise.resolve(
									deps.ledger.recordMakerRecovery?.({
										billingAccountId: deps.billingAccountId,
										mode: deps.mode,
										clientOrderId: row.client_order_id,
										orderId: row.order_id,
										recovery: {
											state: "blocked_open_or_unreadable",
											attempts: passes,
											first_unresolved_at: firstUnresolvedAt,
											last_error_code: readErrorCode(readError),
											observed_at: new Date().toISOString(),
										},
									}),
								).catch(() => undefined);
							}
							if (!cancelProven || (result && "found" in result))
								complete = false;
							report({
								phase: cancelProven
									? "cancel_ack_verified"
									: "read_unconfirmed",
								order_id: row.order_id,
								cancel_status: outcome?.status ?? null,
								...(outcome?.status === "not_canceled"
									? { cancel_reason_code: cancelReasonCode(outcome.reason) }
									: {}),
								read_kind:
									result === null
										? pendingFillAccounting
											? "fill_accounting_pending"
											: "error"
										: "found" in result
											? `found:${result.found.status}`
											: "not_found",
								read_error_code: readErrorCode(readError),
							});
							continue;
						}
						const receipt = result.found;
						unreadablePasses.delete(passKeyOf(row.order_id));
						report({
							phase: "terminal_read",
							order_id: row.order_id,
							venue_status: receipt.status,
						});
						const fillSource = receipt.attributes?.realizedFillSource;
						const realizedFillSource =
							fillSource === "clob_associated_trades" ||
							fillSource === "paper_order_receipt"
								? fillSource
								: row.mode === "paper" && fillSource === undefined
									? ("paper_order_receipt" as const)
									: undefined;
						const venueFillRole =
							realizedFillSource === "clob_associated_trades"
								? extractVenueFillRole(receipt.attributes)
								: undefined;
						const finalObservation =
							receipt.status === "canceled"
								? finalCancellationObservation(
										row,
										receipt,
										new Date().toISOString(),
									)
								: undefined;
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
							...(realizedFillSource
								? { realized_fill_source: realizedFillSource }
								: {}),
							...(venueFillRole ? { venue_fill_role: venueFillRole } : {}),
							...ownTradesInput(receipt.attributes),
							...(finalObservation
								? { final_order_observation: finalObservation }
								: {}),
							reason: "quote_session_stopped",
							hot: true,
						});
					} catch (err) {
						complete = false;
						report({
							phase: "recovery_failed",
							order_id: row.order_id,
							error_code: recoveryErrorCode(err),
						});
					}
				}
			}),
		);
		// One terminal outcome per pass, so a stuck account is visible as such.
		const finish = (done: boolean): boolean => {
			report({
				phase: "recovery_pass",
				outcome: done ? "complete" : "incomplete",
				rows: rows.length,
				unresolved: unresolved(),
			});
			return done;
		};
		if (rows.length < 100) {
			delete scan.after;
			delete scan.afterHasOrderId;
			if (!scan.proof && scan.needsProof) {
				scan.proof = true;
				delete scan.needsProof;
				scan.complete = true;
				return finish(false);
			}
			delete scan.proof;
			scan.complete = true;
			return finish(complete);
		}
		after = rows[rows.length - 1]?.client_order_id;
		if (!after) throw new Error("maker_recovery_cursor_missing");
		scan.after = after;
		if (!scan.proof) scan.needsProof = true;
		scan.afterHasOrderId = Boolean(rows[rows.length - 1]?.order_id);
		scan.complete = complete;
		return finish(false);
	}
}
