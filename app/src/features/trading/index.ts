// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/trading`
 * Purpose: Barrel for the generic Polymarket placement + order-ledger layer.
 * Scope: Re-exports only. Does not add logic.
 * Invariants: TRADING_IS_GENERIC — see AGENTS.md.
 * Side-effects: none
 * Links: ./AGENTS.md
 * @public
 */

export { readMakerConditionExposure } from "./algorithm-exposure";
export {
	CANCEL_LATENCY_MIN_SAMPLES,
	CANCEL_LATENCY_WINDOW,
	CANCEL_TIMING_EVENT,
	type CancelLatencySelection,
	type CancelLatencySummary,
	CENSORED_CANCEL_MS,
	nearestRankPercentile,
	selectCancelLatencySamples,
	summarizeCancelLatency,
} from "./cancel-latency";
export {
	CLOB_EXECUTOR_METRICS,
	type ClobExecutor,
	type ClobExecutorDeps,
	COPY_TRADE_EXECUTOR_METRICS,
	type CopyTradeExecutor,
	type CopyTradeExecutorDeps,
	createClobExecutor,
} from "./clob-executor";
export {
	BUY_COLLATERAL_RESERVE_BPS,
	requiredBuyCollateralAtomic,
	USDC_ATOMIC_SCALE,
} from "./collateral";
export {
	createDecisionBatchWriter,
	DECISION_BATCH_DEFAULTS,
	type DecisionBatchWriter,
	type DecisionBatchWriterDeps,
	type DecisionRowWriter,
} from "./decision-batch-writer";
export {
	createFeeProvenanceReconciler,
	extractConditionIdFromFill,
	FEE_PROVENANCE_DEFAULTS,
	type FeeProvenanceReconciler,
	type FeeProvenanceReconcilerDeps,
	type FeeProvenanceTickSummary,
} from "./fee-provenance-reconciler";
export {
	advanceFillAccountingPending,
	isPendingResting,
	parseFillAccountingPending,
} from "./fill-accounting-pending";
export {
	finalCancellationObservation,
	isLedgerPositionClosed,
	isLedgerPositionStatus,
	isLedgerRestingOrder,
	ledgerCountedIntentUsdc,
	ledgerCurrentValue,
	ledgerExecutedUsdc,
	ledgerFinalCancellationUsdc,
	ledgerHasPositionExposure,
	ledgerRemainingUsdc,
	POSITION_LEDGER_STATUSES,
	RESTING_LEDGER_STATUSES,
	readLedgerNullableString,
	readLedgerNumber,
	readLedgerPositionLifecycle,
	readLedgerString,
	receiptFillSource,
	shouldCountLedgerMarketIntent,
	shouldCountLedgerTrade,
	TERMINAL_LEDGER_POSITION_LIFECYCLES,
	tradeHistoryZeroObservation,
} from "./ledger-lifecycle";
export {
	type DbTimingMarks,
	type LedgerPool,
	recordLedgerDbTime,
	timeDbOnPool,
	timedLedgerOp,
} from "./ledger-timing";
export {
	createOrderLedger,
	extractVenueFillRole,
	mergeVenueFillRole,
	type OrderLedgerDeps,
	SNAPSHOT_DEDUP_ROW_CAP,
	SNAPSHOT_DEDUP_WINDOW_DAYS,
} from "./order-ledger";
export {
	type AlgorithmExposureRow,
	AlreadyRestingError,
	type DecisionBatchRow,
	type FillAccountingPending,
	type FinalOrderObservation,
	type InsertPendingInput,
	type LedgerCancelReason,
	type LedgerMode,
	type LedgerPositionLifecycle,
	type LedgerRow,
	type LedgerStatus,
	type ListLiveFillsMissingFeeProvenanceInput,
	type ListLiveFillsMissingFeeProvenanceResult,
	type ListOpenOrPendingOptions,
	type ListRecentOptions,
	type LiveFillMissingFeeProvenanceRow,
	type MakerExposureSnapshot,
	type MarketExposureOrderContribution,
	type MarketExposureRecoveryOptions,
	type MarketExposureRow,
	type NonExecutionProof,
	type OpenOrderRow,
	type OrderLedger,
	PendingCancelLivenessConflictError,
	PositionCapReachedError,
	type PositionIntentAggregate,
	type QuotePendingInput,
	type RecordDecisionInput,
	type RecordLiveFillFeeProvenanceInput,
	type RecordLiveFillFeeProvenanceOutcome,
	type RecordLiveFillFeeProvenanceRetryInput,
	type RecordLiveFillFeeProvenanceRetryResult,
	SELF_MANAGED_QUOTE_ALGORITHM_ID,
	SELF_MANAGED_SWEEP_AFTER_MINUTES,
	type StateSnapshot,
	type SyncHealthSummary,
	type TenantScopedInsertPendingInput,
	type TenantScopedRecordDecisionInput,
	type UpdateStatusInput,
	type VenueCancelFinalObservation,
	type VenueFillRole,
	type VenueTradeHistoryFinalObservation,
} from "./order-ledger.types";
export {
	canResolveUnknownPendingZero,
	preparePendingOrderReceipt,
	recoverPendingOrderAccounting,
} from "./pending-order-recovery";
export {
	ledgerInsertMsFor,
	noteLedgerInsertMs,
	type PlaceStageTimings,
	type PlaceTimingOutcome,
	placeTimingFields,
	startEventLoopLagProbe,
} from "./place-timing";
export {
	type ClassifyPositionActionabilityParams,
	classifyPositionActionability,
	type PositionActionability,
	type PositionActionabilityDataApiPosition,
} from "./position-actionability";
export {
	isFillAccountingPendingError,
	pendingAccountingFill,
	QUOTE_SESSION_DEFAULTS,
	type QuoteCancelDirective,
	type QuoteDecision,
	type QuoteDecisionInput,
	type QuoteFrameInput,
	type QuoteOrderIntent,
	type QuoteSessionDeps,
	type QuoteSessionFill,
	type QuoteSessionHandle,
	type QuoteSessionOrder,
	type QuoteSessionState,
	type QuoteSessionStopMode,
	type QuoteTrigger,
	type QuoteVenuePort,
	startQuoteSession,
	withSessionFillSnapshot,
	withSessionFills,
} from "./quote-session";
