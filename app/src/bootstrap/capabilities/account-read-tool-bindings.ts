// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/account-read-tool-bindings`
 * Purpose: The agent transport's handler registry: one binding per account-read
 *   operation in the published catalog, wired with the same handlers and the
 *   same terminal events the REST routes use.
 * Scope: Wiring only. No query, no authorization, no envelope rendering — the
 *   runner in `@features/agent-tools/account-read-tool` owns the transport and
 *   `executeAccountRead` owns dispatch.
 * Invariants:
 *   - CAPABILITY_REACHES_THE_AGENT — the registry is keyed by the catalog's id
 *     union, so adding a descriptor without a binding is a compile error. A new
 *     read is callable by an agent the moment it is published.
 *   - BINDING_PER_CALL — every entry is a factory. Environment values and
 *     request-local diagnostics are read per call, never at module load.
 *   - HANDLER_FITS_ITS_DESCRIPTOR — the registry type maps each id to its own
 *     descriptor, so a handler bound under the wrong id fails to compile.
 *   - SAME_HANDLERS_AS_REST — each entry mirrors its route's wiring argument
 *     for argument; it adds no behaviour of its own.
 * Side-effects: none at module load; handlers do IO when invoked.
 * Links: task.1791071039, story.5006, capability-plane-contract
 * @internal
 */

import {
	polyAccountReadAlgorithmFailuresOperation,
	polyAccountReadAlgorithmNetPnlOperation,
	polyAccountReadAlgorithmsOperation,
	polyAccountReadCopySetupOperation,
	polyAccountReadCopyTradeInvestigationEvidenceOperation,
	polyAccountReadCopyTradeInvestigationOperation,
	polyAccountReadCopyTradeOrdersOperation,
	polyAccountReadCopyTradePnlOperation,
	polyAccountReadMakerLedgerSnapshotOperation,
	polyAccountReadMakerOrderLifecycleOperation,
	polyAccountReadMakerStatusOperation,
	polyAccountReadMarketDeltasOperation,
	polyAccountReadOwnTradesOperation,
	polyAccountReadPortfolioSnapshotOperation,
	polyAccountReadRecentAttemptsOperation,
	polyAccountReadTargetPositionsOperation,
	polyAccountReadVenueOpenOrdersOperation,
} from "@cogni/poly-node-contracts";
import { makerStatusDeps } from "@/bootstrap/capabilities/maker-status-binding";
import { sizingPolicyKindForTargetWallet } from "@/bootstrap/jobs/copy-trade-mirror.job";
import { isPolyTraderWalletConfigured } from "@/bootstrap/poly-trader-wallet";
import { readVenueOpenOrders } from "@/bootstrap/poly-venue-open-orders";
import type { AccountReadToolBindings } from "@/features/agent-tools";
import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	algorithmFailuresAccountReadHandler,
	algorithmFailuresExtra,
	algorithmImplementationRevision,
	algorithmNetPnlAccountReadHandler,
	algorithmNetPnlExtra,
	classifyInvestigationEvidenceError,
	classifyMakerOrderLifecycleError,
	classifyMarketDeltasError,
	classifyOwnTradesError,
	classifyRecentAttemptsError,
	classifyTargetPositionsError,
	copySetupAccountReadHandler,
	copySetupExtra,
	copyTradeInvestigationAccountReadHandler,
	copyTradeInvestigationEvidenceAccountReadHandler,
	copyTradeInvestigationEvidenceExtra,
	copyTradeInvestigationExtra,
	copyTradeOrdersAccountReadHandler,
	copyTradeOrdersExtra,
	copyTradePnlAccountReadHandler,
	copyTradePnlExtra,
	makerLedgerSnapshotAccountReadHandler,
	makerLedgerSnapshotExtra,
	makerOrderLifecycleAccountReadHandler,
	makerOrderLifecycleExtra,
	makerStatusAccountReadHandler,
	makerStatusCache,
	makerStatusExtra,
	marketDeltasAccountReadHandler,
	marketDeltasExtra,
	ownTradesAccountReadHandler,
	ownTradesExtra,
	PORTFOLIO_SNAPSHOT_TERMINAL_EVENT,
	portfolioSnapshotAccountReadHandler,
	portfolioSnapshotExtra,
	recentAttemptsAccountReadHandler,
	recentAttemptsExtra,
	targetPositionsAccountReadHandler,
	targetPositionsExtra,
	type WalletDashboardReadDiagnostics,
} from "@/features/capability-plane";
import { algorithmInventoryHandler } from "@/features/capability-plane/algorithm-control-handler";
import { venueOpenOrdersExtra } from "@/features/capability-plane/venue-open-orders";
import { serverEnv } from "@/shared/env/server-env";

const requireEnvironment = (): string => {
	const environment = serverEnv().DEPLOY_ENVIRONMENT;
	if (!environment) throw new Error("deploy_environment_missing");
	return environment;
};

/** Every published account read, bound for the internal-agent transport. */
export const ACCOUNT_READ_TOOL_BINDINGS: AccountReadToolBindings = {
	"poly.research-copy-trade-pnl.v1": () => ({
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadCopyTradePnlOperation.id],
		handler: copyTradePnlAccountReadHandler,
		extra: copyTradePnlExtra,
	}),
	"poly.research-copy-trade-investigation.v1": () => ({
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[
				polyAccountReadCopyTradeInvestigationOperation.id
			],
		handler: copyTradeInvestigationAccountReadHandler,
		extra: copyTradeInvestigationExtra,
	}),
	"poly.research-copy-trade-investigation-evidence.v1": () => ({
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[
				polyAccountReadCopyTradeInvestigationEvidenceOperation.id
			],
		handler: copyTradeInvestigationEvidenceAccountReadHandler,
		classifyError: classifyInvestigationEvidenceError,
		extra: copyTradeInvestigationEvidenceExtra,
	}),
	"poly.account.copy-setup.v1": () => ({
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadCopySetupOperation.id],
		handler: copySetupAccountReadHandler({
			resolveEffectiveKind: sizingPolicyKindForTargetWallet,
			implementationRevision: algorithmImplementationRevision(
				serverEnv().APP_BUILD_SHA,
			),
		}),
		extra: copySetupExtra,
	}),
	"poly.account.recent-attempts.v1": () => ({
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadRecentAttemptsOperation.id],
		handler: recentAttemptsAccountReadHandler,
		classifyError: classifyRecentAttemptsError,
		extra: recentAttemptsExtra,
	}),
	"poly.copy-trade.orders.v1": () => ({
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadCopyTradeOrdersOperation.id],
		handler: copyTradeOrdersAccountReadHandler,
		extra: copyTradeOrdersExtra,
	}),
	"poly.account.portfolio-snapshot.v1": () => {
		const diagnostics: WalletDashboardReadDiagnostics = {
			comparisonPath: "cache_hit",
		};
		return {
			eventName: PORTFOLIO_SNAPSHOT_TERMINAL_EVENT,
			handler: portfolioSnapshotAccountReadHandler({
				adapterConfigured: isPolyTraderWalletConfigured(),
				environment: serverEnv().DEPLOY_ENVIRONMENT,
				diagnostics,
			}),
			extra: (context) =>
				portfolioSnapshotExtra(
					context,
					serverEnv().APP_BUILD_SHA ?? "unknown",
					diagnostics,
				),
		};
	},
	"poly.account.target-positions.v1": () => ({
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadTargetPositionsOperation.id],
		handler: targetPositionsAccountReadHandler({
			resolveEffectiveKind: sizingPolicyKindForTargetWallet,
		}),
		extra: targetPositionsExtra,
		classifyError: classifyTargetPositionsError,
	}),
	"poly.account.market-deltas.v1": () => ({
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadMarketDeltasOperation.id],
		handler: marketDeltasAccountReadHandler,
		extra: marketDeltasExtra,
		classifyError: classifyMarketDeltasError,
	}),
	"poly.account.algorithms.v1": () => ({
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadAlgorithmsOperation.id],
		handler: algorithmInventoryHandler(
			{
				resolveEffectiveKind: sizingPolicyKindForTargetWallet,
				implementationRevision: algorithmImplementationRevision(
					serverEnv().APP_BUILD_SHA ?? serverEnv().COGNI_REPO_SHA,
				),
			},
			requireEnvironment(),
		),
	}),
	"poly.account.maker-ledger-snapshot.v1": () => ({
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[
				polyAccountReadMakerLedgerSnapshotOperation.id
			],
		handler: makerLedgerSnapshotAccountReadHandler(
			serverEnv().DEPLOY_ENVIRONMENT ?? "local",
		),
		extra: makerLedgerSnapshotExtra,
	}),
	"poly.account.maker-order-lifecycle.v1": () => ({
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[
				polyAccountReadMakerOrderLifecycleOperation.id
			],
		handler: makerOrderLifecycleAccountReadHandler,
		classifyError: classifyMakerOrderLifecycleError,
		extra: makerOrderLifecycleExtra,
	}),
	"poly.account.algorithm-failures.v1": () => ({
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[
				polyAccountReadAlgorithmFailuresOperation.id
			],
		handler: algorithmFailuresAccountReadHandler,
		extra: algorithmFailuresExtra,
	}),
	"poly.account.maker-status.v1": () => ({
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadMakerStatusOperation.id],
		handler: makerStatusAccountReadHandler(makerStatusDeps()),
		cache: makerStatusCache(),
		extra: makerStatusExtra,
	}),
	"poly.account.own-trades.v1": () => ({
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadOwnTradesOperation.id],
		handler: ownTradesAccountReadHandler,
		classifyError: classifyOwnTradesError,
		extra: ownTradesExtra,
	}),
	"poly.account.algorithm-net-pnl.v1": () => ({
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadAlgorithmNetPnlOperation.id],
		handler: algorithmNetPnlAccountReadHandler,
		extra: algorithmNetPnlExtra,
	}),
	"poly.account.venue-open-orders.v1": () => ({
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadVenueOpenOrdersOperation.id],
		// The venue is read after authorization and outside the transaction;
		// the saved-fact handler is never the source for this operation.
		handler: async () => ({ status: "unavailable" as const }),
		extra: venueOpenOrdersExtra,
		readExternal: async (_input, accountId) => {
			try {
				return await readVenueOpenOrders(accountId);
			} catch {
				return { status: "unavailable" as const };
			}
		},
	}),
};
