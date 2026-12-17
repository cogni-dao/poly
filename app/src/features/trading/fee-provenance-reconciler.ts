// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/trading/fee-provenance-reconciler`
 * Purpose: Bounded self-healing fee/maker provenance reconciler for live
 *   `poly_copy_trade_fills` missing `post_only` / `venue_fill_role` (bug.5162).
 * Scope: Pure orchestration over injected `OrderLedger` and tenant CLOB venue
 *   reads. Never synthesizes `$0` for taker/mixed/paper rows, never forges
 *   `attributes.post_only`, and never writes during account `no_connection`.
 * Invariants:
 *   - TRADING_IS_GENERIC: no imports from `features/algorithms/` or `bootstrap/`.
 *   - NO_CONNECTION_SEPARATE_FROM_PERMANENT_BUDGET: unavailable wallets enter
 *     an in-memory 15-minute cooldown with zero DB writes.
 *   - TRANSIENT_SEPARATE_FROM_PERMANENT_BUDGET: network/429/5xx/malformed-page
 *     failures use exponential backoff without incrementing `fee_provenance_attempts`.
 *   - SHARED_GETORDER_CAP: missing-conditionId lookups and page-cap single-order
 *     fallbacks share one `<= 10`/tick `getOrder` budget.
 * Side-effects: Bounded `readDb` scan, Polymarket CLOB reads, and single-row
 *   `serviceDb` provenance/retry writes via `OrderLedger`.
 * Links: https://poly.cognidao.org/work/items/bug.5162,
 *   https://poly.cognidao.org/knowledge/independent-paper-pnl-design
 * @public
 */

import type {
	BatchOrderTradeFillsResult,
	GetOrderResult,
	LoggerPort,
	OrderTradeFills,
	OrderTradeFillsQuery,
} from "@cogni/poly-market-provider";
import { EVENT_NAMES } from "@/shared/observability/events";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";
import { extractVenueFillRole } from "./order-ledger";
import type {
	LiveFillMissingFeeProvenanceRow,
	OrderLedger,
} from "./order-ledger.types";
import { isFillAccountingPendingError } from "./quote-session";

const CONDITION_ID_RE = /^0x[0-9a-fA-F]{64}$/;
const MARKET_ID_PREFIXES = ["prediction-market:polymarket:", "poly:"] as const;

export const FEE_PROVENANCE_DEFAULTS = {
	batchLimit: 100,
	maxAccounts: 10,
	maxMarketsPerTick: 15,
	maxGetOrderFallbacksPerTick: 10,
	maxPermanentAttempts: 8,
	noConnectionCooldownMs: 15 * 60_000,
	retryBaseMs: 2 * 60_000,
	maxRetryBackoffMs: 30 * 60_000,
	afterSlackSec: 300,
} as const;

export interface FeeProvenanceReconcilerDeps {
	ledger: OrderLedger;
	getOrdersTradesForTenant: (
		billingAccountId: string,
		orderIds: readonly string[],
		query: OrderTradeFillsQuery,
	) => Promise<ReadonlyMap<string, BatchOrderTradeFillsResult>>;
	getOrderFillsFromTradesForTenant?: (
		billingAccountId: string,
		orderId: string,
		query: OrderTradeFillsQuery,
	) => Promise<OrderTradeFills>;
	getOrderForTenant: (
		billingAccountId: string,
		orderId: string,
	) => Promise<GetOrderResult>;
	logger: LoggerPort;
	now?: () => Date;
	shouldContinue?: () => boolean;
	batchLimit?: number;
	maxAccounts?: number;
	maxMarketsPerTick?: number;
	maxGetOrderFallbacksPerTick?: number;
	maxPermanentAttempts?: number;
	noConnectionCooldownMs?: number;
	retryBaseMs?: number;
	maxRetryBackoffMs?: number;
}

export interface FeeProvenanceTickSummary {
	aborted: boolean;
	scannedRows: number;
	accountsScanned: number;
	groupsProcessed: number;
	marketTradeCalls: number;
	getOrderFallbacks: number;
	stampedMaker: number;
	stampedNonMaker: number;
	alreadyProven: number;
	skippedMismatch: number;
	skippedIneligible: number;
	permanentRetries: number;
	transientRetries: number;
	exhaustedCount: number;
	noConnectionAccounts: number;
	deferredOverBudget: number;
	durationMs: number;
}

export interface FeeProvenanceReconciler {
	runTick(): Promise<FeeProvenanceTickSummary>;
}

/** Extract Polymarket condition id from row attributes or prefixed market_id. */
export function extractConditionIdFromFill(
	row: Pick<LiveFillMissingFeeProvenanceRow, "market_id" | "attributes">,
): string | null {
	const attrCond = row.attributes?.condition_id;
	if (typeof attrCond === "string" && CONDITION_ID_RE.test(attrCond.trim())) {
		return attrCond.trim();
	}
	const trimmedMarket = row.market_id.trim();
	const prefix = MARKET_ID_PREFIXES.find((p) => trimmedMarket.startsWith(p));
	const candidate = prefix ? trimmedMarket.slice(prefix.length) : trimmedMarket;
	return CONDITION_ID_RE.test(candidate) ? candidate : null;
}

function isAccountUnavailableError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const e = err as { code?: unknown; reason?: unknown; message?: unknown };
	if (e.code === "not_authorized" && e.reason === "no_connection") return true;
	return (
		err instanceof Error &&
		(err.message === "order_trades_unavailable" ||
			err.message.includes("no_connection"))
	);
}

function isPageCapError(err: unknown): boolean {
	return (
		isFillAccountingPendingError(err) &&
		err instanceof Error &&
		err.message.includes("page cap")
	);
}

function rowOriginMs(
	row: Pick<LiveFillMissingFeeProvenanceRow, "created_at" | "observed_at">,
): number {
	const created = row.created_at.getTime();
	const observed = row.observed_at.getTime();
	if (Number.isFinite(created) && Number.isFinite(observed)) {
		return Math.min(created, observed);
	}
	return Number.isFinite(created) ? created : observed;
}

function computeNextRetryAt(
	now: Date,
	priorCount: number,
	baseMs: number,
	maxMs: number,
): Date {
	const exponent = Math.max(0, Math.min(10, Math.floor(priorCount)));
	const delayMs = Math.min(maxMs, baseMs * 2 ** exponent);
	return new Date(now.getTime() + delayMs);
}

export function createFeeProvenanceReconciler(
	deps: FeeProvenanceReconcilerDeps,
): FeeProvenanceReconciler {
	const log = deps.logger.child({ component: "fee-provenance-reconciler" });
	const nowFn = deps.now ?? (() => new Date());
	const shouldContinue = deps.shouldContinue ?? (() => true);
	const batchLimit = deps.batchLimit ?? FEE_PROVENANCE_DEFAULTS.batchLimit;
	const maxAccounts = deps.maxAccounts ?? FEE_PROVENANCE_DEFAULTS.maxAccounts;
	const maxMarketsPerTick =
		deps.maxMarketsPerTick ?? FEE_PROVENANCE_DEFAULTS.maxMarketsPerTick;
	const maxGetOrderFallbacksPerTick =
		deps.maxGetOrderFallbacksPerTick ??
		FEE_PROVENANCE_DEFAULTS.maxGetOrderFallbacksPerTick;
	const maxPermanentAttempts =
		deps.maxPermanentAttempts ?? FEE_PROVENANCE_DEFAULTS.maxPermanentAttempts;
	const noConnectionCooldownMs =
		deps.noConnectionCooldownMs ??
		FEE_PROVENANCE_DEFAULTS.noConnectionCooldownMs;
	const retryBaseMs = deps.retryBaseMs ?? FEE_PROVENANCE_DEFAULTS.retryBaseMs;
	const maxRetryBackoffMs =
		deps.maxRetryBackoffMs ?? FEE_PROVENANCE_DEFAULTS.maxRetryBackoffMs;

	const listMissing = deps.ledger.listLiveFillsMissingFeeProvenance;
	const recordProvenance = deps.ledger.recordLiveFillFeeProvenance;
	const recordRetry = deps.ledger.recordLiveFillFeeProvenanceRetry;
	if (!listMissing || !recordProvenance || !recordRetry) {
		throw new Error(
			"fee-provenance-reconciler requires OrderLedger fee provenance methods",
		);
	}

	const accountCooldownUntil = new Map<string, number>();
	let accountCursor: string | null = null;
	let tickCount = 0;

	async function recordRetryWithBudget(
		row: LiveFillMissingFeeProvenanceRow,
		opts: { permanentBudget: boolean; reason: string; now: Date },
		summary: FeeProvenanceTickSummary,
	): Promise<void> {
		if (!recordRetry || !shouldContinue()) return;
		const priorCount = opts.permanentBudget
			? row.attempts
			: row.transient_failures;
		const nextRetryAt = computeNextRetryAt(
			opts.now,
			priorCount,
			retryBaseMs,
			maxRetryBackoffMs,
		);
		const res = await recordRetry({
			billingAccountId: row.billing_account_id,
			clientOrderId: row.client_order_id,
			orderId: row.order_id,
			permanentBudget: opts.permanentBudget,
			reason: opts.reason,
			nextRetryAt,
			maxPermanentAttempts,
		});
		if (!res.applied) return;
		if (opts.permanentBudget) {
			summary.permanentRetries += 1;
			if (res.exhausted) {
				summary.exhaustedCount += 1;
				log.warn(
					{
						event: EVENT_NAMES.POLY_FEE_PROVENANCE_EXHAUSTED,
						billing_account_id: row.billing_account_id,
						client_order_id: row.client_order_id,
						order_id: row.order_id,
						market_id: row.market_id,
						attempts: res.attempts,
						reason: opts.reason,
					},
					"fee provenance recovery exhausted permanent attempts; row stays unknown_fee_fills",
				);
			}
		} else {
			summary.transientRetries += 1;
		}
	}

	async function applyVerifiedFills(
		row: LiveFillMissingFeeProvenanceRow,
		fills: OrderTradeFills,
		now: Date,
		summary: FeeProvenanceTickSummary,
	): Promise<void> {
		if (!recordProvenance || !shouldContinue()) return;
		if (
			fills.filledShares <= 0 ||
			!fills.executionRole ||
			fills.tradeIds.length === 0
		) {
			await recordRetryWithBudget(
				row,
				{
					permanentBudget: true,
					reason: "zero_attributed_trades",
					now,
				},
				summary,
			);
			return;
		}

		const outcome = await recordProvenance({
			billingAccountId: row.billing_account_id,
			clientOrderId: row.client_order_id,
			orderId: row.order_id,
			realizedShares: fills.filledShares,
			venueFillRole: fills.executionRole,
			tradeIds: fills.tradeIds,
			verifiedAt: now,
		});
		switch (outcome) {
			case "stamped_maker":
				summary.stampedMaker += 1;
				break;
			case "stamped_non_maker":
				summary.stampedNonMaker += 1;
				break;
			case "already_proven":
				summary.alreadyProven += 1;
				break;
			case "skipped_ineligible":
				summary.skippedIneligible += 1;
				break;
			case "skipped_mismatch":
				summary.skippedMismatch += 1;
				await recordRetryWithBudget(
					row,
					{ permanentBudget: true, reason: "shares_mismatch", now },
					summary,
				);
				break;
		}
	}

	function markAccountCooldown(
		accountId: string,
		nowMs: number,
		blockedThisTick: Set<string>,
		summary: FeeProvenanceTickSummary,
	): void {
		accountCooldownUntil.set(accountId, nowMs + noConnectionCooldownMs);
		if (!blockedThisTick.has(accountId)) {
			blockedThisTick.add(accountId);
			summary.noConnectionAccounts += 1;
		}
	}

	async function handleGetOrderFallback(
		row: LiveFillMissingFeeProvenanceRow,
		missingReason: { notFound: string; unavailable: string },
		now: Date,
		blockedThisTick: Set<string>,
		summary: FeeProvenanceTickSummary,
	): Promise<void> {
		if (!shouldContinue()) return;
		if (summary.getOrderFallbacks >= maxGetOrderFallbacksPerTick) {
			summary.deferredOverBudget += 1;
			return;
		}
		summary.getOrderFallbacks += 1;
		let read: GetOrderResult;
		try {
			read = await deps.getOrderForTenant(row.billing_account_id, row.order_id);
		} catch (err: unknown) {
			if (isAccountUnavailableError(err)) {
				markAccountCooldown(
					row.billing_account_id,
					now.getTime(),
					blockedThisTick,
					summary,
				);
				return;
			}
			await recordRetryWithBudget(
				row,
				{
					permanentBudget: false,
					reason: "clob_transient_error",
					now,
				},
				summary,
			);
			return;
		}
		if (!shouldContinue()) return;
		if (!("found" in read)) {
			await recordRetryWithBudget(
				row,
				{ permanentBudget: true, reason: missingReason.notFound, now },
				summary,
			);
			return;
		}
		const receipt = read.found;
		if (receipt.order_id !== row.order_id) {
			await recordRetryWithBudget(
				row,
				{ permanentBudget: true, reason: "order_identity_mismatch", now },
				summary,
			);
			return;
		}
		const role = extractVenueFillRole(receipt.attributes);
		const tradeIdsRaw = receipt.attributes?.realizedTradeIds;
		const tradeIds = Array.isArray(tradeIdsRaw)
			? tradeIdsRaw.filter((id): id is string => typeof id === "string")
			: [];
		if (
			receipt.attributes?.realizedFillSource === "clob_associated_trades" &&
			role &&
			typeof receipt.total_shares === "number" &&
			receipt.total_shares > 0
		) {
			await applyVerifiedFills(
				row,
				{
					orderId: receipt.order_id,
					filledShares: receipt.total_shares,
					filledUsdc: receipt.filled_size_usdc,
					fillPrice: receipt.fill_price ?? null,
					tradeIds,
					executionRole: role,
				},
				now,
				summary,
			);
			return;
		}
		await recordRetryWithBudget(
			row,
			{ permanentBudget: true, reason: missingReason.unavailable, now },
			summary,
		);
	}

	async function readSingleOrderTrades(
		accountId: string,
		orderId: string,
		query: OrderTradeFillsQuery,
	): Promise<BatchOrderTradeFillsResult> {
		if (deps.getOrderFillsFromTradesForTenant) {
			const fills = await deps.getOrderFillsFromTradesForTenant(
				accountId,
				orderId,
				query,
			);
			return { status: "ok", fills };
		}
		const map = await deps.getOrdersTradesForTenant(
			accountId,
			[orderId],
			query,
		);
		return map.get(orderId) ?? { status: "unattributable", orderId };
	}

	return {
		async runTick(): Promise<FeeProvenanceTickSummary> {
			const startMs = Date.now();
			tickCount += 1;
			const now = nowFn();
			const nowMs = now.getTime();
			const summary: FeeProvenanceTickSummary = {
				aborted: false,
				scannedRows: 0,
				accountsScanned: 0,
				groupsProcessed: 0,
				marketTradeCalls: 0,
				getOrderFallbacks: 0,
				stampedMaker: 0,
				stampedNonMaker: 0,
				alreadyProven: 0,
				skippedMismatch: 0,
				skippedIneligible: 0,
				permanentRetries: 0,
				transientRetries: 0,
				exhaustedCount: 0,
				noConnectionAccounts: 0,
				deferredOverBudget: 0,
				durationMs: 0,
			};

			for (const [accountId, untilMs] of accountCooldownUntil.entries()) {
				if (untilMs <= nowMs) accountCooldownUntil.delete(accountId);
			}
			const excludeAccountIds = [...accountCooldownUntil.keys()];
			const blockedThisTick = new Set<string>(excludeAccountIds);

			if (!shouldContinue()) {
				summary.aborted = true;
				summary.durationMs = Date.now() - startMs;
				return summary;
			}

			try {
				const scan = await listMissing({
					limit: batchLimit,
					maxAccounts,
					afterBillingAccountId: accountCursor,
					excludeAccountIds,
					now,
				});
				accountCursor = scan.nextAccountCursor;
				summary.scannedRows = scan.rows.length;
				const distinctAccounts = new Set(
					scan.rows.map((r) => r.billing_account_id),
				);
				summary.accountsScanned = distinctAccounts.size;

				if (!shouldContinue()) {
					summary.aborted = true;
					summary.durationMs = Date.now() - startMs;
					return summary;
				}

				const groups = new Map<
					string,
					{
						billingAccountId: string;
						conditionId: string | null;
						rows: LiveFillMissingFeeProvenanceRow[];
					}
				>();
				for (const row of scan.rows) {
					const cond = extractConditionIdFromFill(row);
					const key = cond
						? `${row.billing_account_id}:${cond.toLowerCase()}`
						: `${row.billing_account_id}:__missing_condition__:${row.client_order_id}`;
					let group = groups.get(key);
					if (!group) {
						group = {
							billingAccountId: row.billing_account_id,
							conditionId: cond,
							rows: [],
						};
						groups.set(key, group);
					}
					group.rows.push(row);
				}

				for (const group of groups.values()) {
					if (!shouldContinue()) {
						summary.aborted = true;
						break;
					}
					if (blockedThisTick.has(group.billingAccountId)) continue;

					if (group.conditionId === null) {
						summary.groupsProcessed += 1;
						for (const row of group.rows) {
							if (!shouldContinue()) {
								summary.aborted = true;
								break;
							}
							if (blockedThisTick.has(row.billing_account_id)) break;
							await handleGetOrderFallback(
								row,
								{
									notFound: "missing_condition_id_order_not_found",
									unavailable: "missing_condition_id_order_unavailable",
								},
								now,
								blockedThisTick,
								summary,
							);
						}
						continue;
					}

					if (summary.marketTradeCalls >= maxMarketsPerTick) {
						summary.deferredOverBudget += group.rows.length;
						continue;
					}

					summary.groupsProcessed += 1;
					summary.marketTradeCalls += 1;
					const minOriginMs = Math.min(...group.rows.map(rowOriginMs));
					const afterSec = Math.max(
						0,
						Math.floor(minOriginMs / 1000) -
							FEE_PROVENANCE_DEFAULTS.afterSlackSec,
					);

					let batchResult: ReadonlyMap<
						string,
						BatchOrderTradeFillsResult
					> | null = null;
					let batchErr: unknown;
					try {
						batchResult = await deps.getOrdersTradesForTenant(
							group.billingAccountId,
							group.rows.map((r) => r.order_id),
							{ market: group.conditionId, afterSec },
						);
					} catch (err: unknown) {
						batchErr = err;
					}

					if (!shouldContinue()) {
						summary.aborted = true;
						break;
					}

					if (batchResult !== null) {
						for (const row of group.rows) {
							if (!shouldContinue()) {
								summary.aborted = true;
								break;
							}
							const entry = batchResult.get(row.order_id);
							if (!entry || entry.status === "unattributable") {
								await recordRetryWithBudget(
									row,
									{
										permanentBudget: true,
										reason: "unattributable_trades",
										now,
									},
									summary,
								);
								continue;
							}
							await applyVerifiedFills(row, entry.fills, now, summary);
						}
						continue;
					}

					if (isAccountUnavailableError(batchErr)) {
						markAccountCooldown(
							group.billingAccountId,
							nowMs,
							blockedThisTick,
							summary,
						);
						continue;
					}

					if (isPageCapError(batchErr)) {
						if (group.rows.length === 1) {
							const singleRow = group.rows[0];
							if (singleRow) {
								await handleGetOrderFallback(
									singleRow,
									{
										notFound: "page_cap_order_not_found",
										unavailable: "order_receipt_missing_provenance",
									},
									now,
									blockedThisTick,
									summary,
								);
							}
							continue;
						}
						// Multi-order batch hit page cap: isolate per order with its tighter afterSec
						// within remaining marketTradeCalls before falling back to bounded getOrder.
						for (const row of group.rows) {
							if (!shouldContinue()) {
								summary.aborted = true;
								break;
							}
							if (blockedThisTick.has(row.billing_account_id)) break;
							if (summary.marketTradeCalls >= maxMarketsPerTick) {
								summary.deferredOverBudget += 1;
								continue;
							}
							summary.marketTradeCalls += 1;
							const rowAfterSec = Math.max(
								0,
								Math.floor(rowOriginMs(row) / 1000) -
									FEE_PROVENANCE_DEFAULTS.afterSlackSec,
							);
							try {
								const single = await readSingleOrderTrades(
									row.billing_account_id,
									row.order_id,
									{ market: group.conditionId, afterSec: rowAfterSec },
								);
								if (single.status === "unattributable") {
									await recordRetryWithBudget(
										row,
										{
											permanentBudget: true,
											reason: "unattributable_trades",
											now,
										},
										summary,
									);
								} else {
									await applyVerifiedFills(row, single.fills, now, summary);
								}
							} catch (singleErr: unknown) {
								if (isAccountUnavailableError(singleErr)) {
									markAccountCooldown(
										row.billing_account_id,
										nowMs,
										blockedThisTick,
										summary,
									);
									break;
								}
								if (isPageCapError(singleErr)) {
									await handleGetOrderFallback(
										row,
										{
											notFound: "page_cap_order_not_found",
											unavailable: "order_receipt_missing_provenance",
										},
										now,
										blockedThisTick,
										summary,
									);
								} else {
									await recordRetryWithBudget(
										row,
										{
											permanentBudget: false,
											reason: "clob_transient_error",
											now,
										},
										summary,
									);
								}
							}
						}
						continue;
					}

					// Malformed page, stalled cursor, 429, 5xx, or network error:
					// transient backoff only (never burns permanent 8-attempt budget).
					for (const row of group.rows) {
						if (!shouldContinue()) {
							summary.aborted = true;
							break;
						}
						await recordRetryWithBudget(
							row,
							{
								permanentBudget: false,
								reason: "clob_transient_error",
								now,
							},
							summary,
						);
					}
				}
			} catch (err: unknown) {
				const { err_class, err_code } = safeErrorDimensions(err);
				log.error(
					{
						event: EVENT_NAMES.POLY_FEE_PROVENANCE_RECONCILE_ERROR,
						errorCode: "fee_provenance_tick_failed",
						err_class,
						err_code,
						duration_ms: Date.now() - startMs,
					},
					"fee provenance reconciler tick failed",
				);
				summary.durationMs = Date.now() - startMs;
				return summary;
			}

			summary.durationMs = Date.now() - startMs;
			const logFields = {
				event: EVENT_NAMES.POLY_FEE_PROVENANCE_RECONCILE_TICK,
				aborted: summary.aborted,
				scanned_rows: summary.scannedRows,
				accounts_scanned: summary.accountsScanned,
				groups_processed: summary.groupsProcessed,
				market_trade_calls: summary.marketTradeCalls,
				get_order_fallbacks: summary.getOrderFallbacks,
				stamped_maker: summary.stampedMaker,
				stamped_non_maker: summary.stampedNonMaker,
				already_proven: summary.alreadyProven,
				skipped_mismatch: summary.skippedMismatch,
				skipped_ineligible: summary.skippedIneligible,
				permanent_retries: summary.permanentRetries,
				transient_retries: summary.transientRetries,
				exhausted_count: summary.exhaustedCount,
				no_connection_accounts: summary.noConnectionAccounts,
				deferred_over_budget: summary.deferredOverBudget,
				duration_ms: summary.durationMs,
			};
			if (summary.scannedRows > 0 || tickCount === 1 || tickCount % 60 === 0) {
				log.info(logFields, "fee provenance reconciler tick complete");
			} else {
				log.debug(logFields, "fee provenance reconciler idle tick");
			}
			return summary;
		},
	};
}
