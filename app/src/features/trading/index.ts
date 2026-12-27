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
	PAPER_READ_UNAVAILABLE_REASON,
	PAPER_SIMULATOR_LOST_REASON,
	POSITION_LEDGER_STATUSES,
	paperSavedFillTerminal,
	RESTING_LEDGER_STATUSES,
	readLedgerNullableString,
	readLedgerNumber,
	readLedgerPositionLifecycle,
	readLedgerString,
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
	createMakerReadGate,
	type MakerReadAhead,
	type MakerReadClass,
	type MakerReadGate,
	type MakerReadMinuteSummary,
	type MakerReadTag,
} from "./maker-read-gate";
export {
	type ApplyConfirmedMergesResult,
	applyConfirmedMergesFifo,
	type ConfirmedMergeJob,
	HEDGE_LOT_SUM_TOLERANCE,
	MERGE_OVER_SUBTRACTION_WARN_EPS,
	type MergeableLot,
	type RetireMergedLotsResult,
	retireMergedLotsFifo,
	type TimedMergeableLot,
} from "./merge-lot-reduction";
export {
	createOrderLedger,
	extractVenueFillRole,
	mergeVenueFillRole,
	type OrderLedgerDeps,
	ownTradesInput,
	SNAPSHOT_DEDUP_ROW_CAP,
	SNAPSHOT_DEDUP_WINDOW_DAYS,
} from "./order-ledger";
export {
	type AlgorithmExposureRow,
	type AlgorithmExposureWindows,
	AlreadyRestingError,
	type DecisionBatchRow,
	type FinalOrderObservation,
	type InsertPendingInput,
	isSelfManagedQuoteAlgorithmId,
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
	type MakerRecoveryBlock,
	type MarketExposureRow,
	type NonExecutionProof,
	type OpenOrderRow,
	type OrderLedger,
	PositionCapReachedError,
	type PositionIntentAggregate,
	type QuotePendingInput,
	REWARDS_MAKER_QUOTE_ALGORITHM_ID,
	type RecordDecisionInput,
	type RecordLiveFillFeeProvenanceInput,
	type RecordLiveFillFeeProvenanceOutcome,
	type RecordLiveFillFeeProvenanceRetryInput,
	type RecordLiveFillFeeProvenanceRetryResult,
	SELF_MANAGED_QUOTE_ALGORITHM_ID,
	SELF_MANAGED_QUOTE_ALGORITHM_IDS,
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
	normalizeOwnTradeConditionId,
	ownTradesRevisitNeeded,
} from "./own-trades-recording";
export {
	ledgerInsertMsFor,
	ledgerReadAgeMsFor,
	noteLedgerInsertMs,
	noteLedgerReadAgeMs,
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
	QUOTE_SESSION_DEFAULTS,
	type QuoteCancelDirective,
	type QuoteDecision,
	type QuoteDecisionCarry,
	type QuoteDecisionInput,
	type QuoteFrameInput,
	type QuoteOrderIntent,
	type QuoteSessionDeps,
	type QuoteSessionFill,
	type QuoteSessionHandle,
	type QuoteSessionHoldings,
	type QuoteSessionOrder,
	type QuoteSessionState,
	type QuoteTrigger,
	type QuoteVenuePort,
	type RetainedOrders,
	startQuoteSession,
	withSessionFills,
} from "./quote-session";
