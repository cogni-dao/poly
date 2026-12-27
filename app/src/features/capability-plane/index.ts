// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/capability-plane`
 * Purpose: Public surface of the account-read capability plane — the executor,
 *   its types, the app-local handler bindings, and the discovery projection.
 *   Sibling tasks adding capabilities code against this barrel.
 * Scope: Re-exports only.
 * Invariants: the executor is the only account-read entry point; nothing here
 *   exposes a service-role handle or an authorization decision cache.
 * Side-effects: none
 * Links: story.5006, task.1791070961
 * @public
 */

export { createActiveMarketTraceRequestBinding } from "./active-market-trace-handler";
export {
	algorithmFailuresAccountReadHandler,
	algorithmFailuresExtra,
} from "./algorithm-failures-handler";
export {
	algorithmNetPnlAccountReadHandler,
	algorithmNetPnlExtra,
} from "./algorithm-net-pnl-handler";
export {
	classifyRecentAttemptsError,
	copyTradeOrdersAccountReadHandler,
	copyTradeOrdersExtra,
	recentAttemptsAccountReadHandler,
	recentAttemptsExtra,
	recentAttemptsOwnerAccountReadHandler,
} from "./copy-operations-handlers";
export {
	type AccountReadDiscoveryAction,
	type AccountWriteDiscoveryAction,
	accountReadDiscoveryActions,
	accountReadDiscoveryEndpoints,
	accountWriteDiscoveryActions,
	accountWriteDiscoveryEndpoints,
} from "./discovery";
export {
	ACCOUNT_READ_ERROR_CODES,
	ACCOUNT_READ_HTTP_STATUS,
	type AccountReadCache,
	type AccountReadHandler,
	type AccountReadOutcome,
	type AccountReadStatus,
	type ExecuteAccountReadArgs,
	executeAccountRead,
} from "./execute-account-read";
export {
	ACCOUNT_WRITE_HTTP_STATUS,
	type AccountWriteContext,
	type AccountWriteHandler,
	type AccountWriteHandlerResult,
	type AccountWriteOutcome,
	type AccountWriteStatus,
	type ExecuteAccountWriteArgs,
	executeAccountWrite,
} from "./execute-account-write";
export {
	ACCOUNT_READ_TERMINAL_EVENTS,
	classifyInvestigationEvidenceError,
	copyTradeInvestigationAccountReadHandler,
	copyTradeInvestigationEvidenceAccountReadHandler,
	copyTradeInvestigationEvidenceExtra,
	copyTradeInvestigationExtra,
	copyTradePnlAccountReadHandler,
	copyTradePnlExtra,
} from "./handlers";
export {
	type MakerFleetStatusDeps,
	runMakerFleetStatus,
} from "./maker-fleet-status";
export {
	makerLedgerSnapshotAccountReadHandler,
	makerLedgerSnapshotExtra,
} from "./maker-ledger-snapshot-handler";
export {
	classifyMakerOrderLifecycleError,
	makerOrderLifecycleAccountReadHandler,
	makerOrderLifecycleExtra,
} from "./maker-order-lifecycle-handler";
export {
	type MakerStatusDeps,
	makerStatusAccountReadHandler,
	makerStatusCache,
	makerStatusExtra,
} from "./maker-status-handler";
export {
	classifyMarketDeltasError,
	marketDeltasAccountReadHandler,
	marketDeltasExtra,
} from "./market-deltas-handler";
export {
	classifyOwnTradesError,
	ownTradesAccountReadHandler,
	ownTradesExtra,
} from "./own-trades-handler";
export {
	PORTFOLIO_SNAPSHOT_TERMINAL_EVENT,
	type PortfolioSnapshotBinding,
	portfolioSnapshotAccountReadHandler,
	portfolioSnapshotExtra,
	portfolioSnapshotServerTiming,
	type WalletDashboardReadDiagnostics,
} from "./portfolio-snapshot";
export {
	createSettlementApplyHandler,
	DEFAULT_SETTLEMENT_ALLOW_PM_V2,
	DEFAULT_SETTLEMENT_MERGE_MODE,
	DEFAULT_SETTLEMENT_MIN_SHARES,
	settlementReadHandler,
} from "./settlement-control-handler";
export {
	classifyTargetPositionsError,
	targetPositionsAccountReadHandler,
	targetPositionsExtra,
} from "./target-positions-handler";
export { ACCOUNT_WRITE_TERMINAL_EVENTS } from "./write-handlers";
