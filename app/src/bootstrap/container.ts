// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@bootstrap/container`
 * Purpose: Dependency injection container for application composition root with environment-based adapter selection.
 * Scope: Wire adapters to ports for runtime dependency injection. Provides webhookRegistrations for ingestion route, Temporal WorkflowClient singleton. Does not handle request-scoped lifecycle.
 * Invariants: All ports wired; single container instance per process; config.unhandledErrorPolicy set by env; webhookRegistrations lazy-initialized; Temporal connection singleton with race-safe init.
 * Side-effects: IO (initializes logger and emits startup log on first access)
 * Notes: LLM always uses LiteLlmAdapter; stack tests route to mock-openai-api. ContainerConfig controls wrapper behavior.
 * Links: Used by API routes and other entry points; configure adapters here for DI.
 * @public
 */

import { hostname } from "node:os";
import type { ToolSourcePort } from "@cogni/ai-core";
import type {
	EdoCapability,
	KnowledgeCapability,
	MetricsCapability,
	RepoCapability,
	WebSearchCapability,
} from "@cogni/ai-tools";
import type { AttributionStore } from "@cogni/attribution-ledger";
import {
	createDefaultRegistries,
	type DefaultRegistries,
	type FinalizeEpochInput,
	type FinalizeEpochOutput,
	type FinalizeLogger,
	type RunFinalizeEpochDeps,
	runFinalizeEpoch,
} from "@cogni/attribution-pipeline-plugins";
import {
	DrizzleAttributionAdapter,
	DrizzleClaimantWalletResolver,
} from "@cogni/db-client";
import type { FinancialLedgerPort } from "@cogni/financial-ledger";
import { createTigerBeetleAdapter } from "@cogni/financial-ledger/adapters";
import type { UserId } from "@cogni/ids";
import { toUserId, userActor } from "@cogni/ids";
import {
	bindEdoToolCapability,
	type ContributionService,
	createContributionService,
	createEdoCapability,
	createKnowledgeCapability,
	type EdoCapability as EdoWriteCapability,
	type KnowledgeStorePort,
	V0_CONTRIBUTION_EDIT_GATES,
} from "@cogni/knowledge-store";
import {
	buildDoltgresClient,
	createDoltgresEntryResolver,
	createDoltgresInboxStates,
	createDoltgresPusher,
	DoltBranchSessionRunner,
	DoltgresEdoResolverAdapter,
	DoltgresKnowledgeContributionAdapter,
	DoltgresKnowledgeStoreAdapter,
	wrapPushSafe,
} from "@cogni/knowledge-store/adapters/doltgres";
import { parseMcpConfigFromEnv } from "@cogni/langgraph-graphs";
import { initAnalytics, shutdownAnalytics } from "@cogni/node-shared/analytics";
import { COGNI_SYSTEM_PRINCIPAL_USER_ID } from "@cogni/node-shared/constants";
import {
	type NodeStreamPort,
	RedisNodeStreamAdapter,
} from "@cogni/node-streams";
import { numberToPpm } from "@cogni/operator-wallet";
import { PrivyOperatorWalletAdapter } from "@cogni/operator-wallet/adapters/privy";
import { noopMetrics as noopMetricsForExecutor } from "@cogni/poly-market-provider";
import { polyAccountWriteAlgorithmsOperation } from "@cogni/poly-node-contracts";
import type { ScheduleControlPort } from "@cogni/scheduler-core";
import type { ScheduleRunReader } from "@cogni/scheduling";
import { PostgresScheduleRunReader } from "@cogni/scheduling/adapters/postgres";
import {
	type CompiledWorkItemRankPolicy,
	createWorkItemWriters,
	resolveWorkItemRankPolicy,
	type WorkItemArtifactDeps,
	type WorkItemCommandPort,
	type WorkItemQueryPort,
} from "@cogni/work-items";
import { PostgresWorkItemLeaseAdapter } from "@cogni/work-items/adapters/postgres";
import type { GoalsProgress, MetricService } from "@cogni-dao/metrics";
import { KpiBindingsSchema } from "@cogni-dao/metrics/contracts";
import {
	Client as TemporalClient,
	Connection as TemporalConnection,
	type WorkflowClient,
} from "@temporalio/client";
import type { Logger } from "pino";
import {
	ALCHEMY_ADAPTER_VERSION,
	AlchemyWebhookNormalizer,
	type Database,
	DrizzleAiTelemetryAdapter,
	DrizzleConnectionBrokerAdapter,
	DrizzleExecutionGrantUserAdapter,
	DrizzleExecutionGrantWorkerAdapter,
	DrizzleExecutionRequestAdapter,
	DrizzleGovernanceStatusAdapter,
	DrizzleGraphRunAdapter,
	DrizzleScheduleUserAdapter,
	DrizzleThreadPersistenceAdapter,
	EvmRpcOnChainVerifierAdapter,
	GITHUB_ADAPTER_VERSION,
	GitHubWebhookNormalizer,
	getAppDb,
	LangfuseAdapter,
	LiteLlmAdapter,
	type MimirAdapterConfig,
	MimirMetricsAdapter,
	RedisRunStreamAdapter,
	SystemClock,
	TemporalScheduleControlAdapter,
	UserDrizzleAccountService,
	UserDrizzlePaymentAttemptRepository,
	ViemEvmOnchainClient,
	ViemTreasuryAdapter,
} from "@/adapters/server";
import { ServiceDrizzleAccountService } from "@/adapters/server/accounts/drizzle.adapter";
import {
	AggregatingModelCatalog,
	ProviderResolver,
} from "@/adapters/server/ai/catalog";
import { mcpServersToCodexConfig } from "@/adapters/server/ai/codex/codex-mcp-config";
import { getExecutionScope } from "@/adapters/server/ai/execution-scope";
import {
	CodexModelProvider,
	OpenAiCompatibleModelProvider,
	PlatformModelProvider,
} from "@/adapters/server/ai/providers";
import { createPolyWorkItemStore } from "@/adapters/server/db/doltgres/work-items-adapter";
import {
	getServiceDb,
	resolveServiceRoleBudgetFromEnv,
} from "@/adapters/server/db/drizzle.service-client";
import { getServiceReadDb } from "@/adapters/server/db/drizzle.service-read-client";
import { getTradingDb } from "@/adapters/server/db/drizzle.trading-client";
import { createJobLeaderLockSession } from "@/adapters/server/db/job-leader-lock.client";
import { createSelectorConnectionScope } from "@/adapters/server/db/selector-timing";
import { ServiceDrizzlePaymentAttemptRepository } from "@/adapters/server/payments/drizzle-payment-attempt.adapter";
import { SplitTreasurySettlementAdapter } from "@/adapters/server/treasury/split-treasury-settlement.adapter";
import {
	FakeMetricsAdapter,
	getTestEvmOnchainClient,
	getTestOnChainVerifier,
	getTestOperatorWallet,
} from "@/adapters/test";
import {
	type AgentAuthoritySql,
	type AgentToolAuthority,
	createAgentToolAuthority,
} from "@/bootstrap/agent-authority";
import { createServiceAuth, type ServiceAuth } from "@/bootstrap/service-auth";
import { loadServiceLinksConfig } from "@/bootstrap/service-links-config";
import { POLY_CORE_TOOL_BUNDLE } from "@/bootstrap/ai/evaluation-baseline";
import { createToolBindings } from "@/bootstrap/ai/tool-bindings";
import { createBoundToolSource } from "@/bootstrap/ai/tool-source.factory";
import { createNodeAiAlgorithmNetPnlReader } from "@/bootstrap/algorithm-net-pnl-node-ai-reader";
import { createBacktestAccuracyReader } from "@/bootstrap/capabilities/backtest-accuracy-reader";
import { createBacktestHealthReader } from "@/bootstrap/capabilities/backtest-health-reader";
import { createCitationLinksPort } from "@/bootstrap/capabilities/citation-links";
import { createDbRunwaySamplesReader } from "@/bootstrap/capabilities/db-runway-samples-reader";
import {
	createGoalMetrics,
	createGoalMetricTools,
	createGoalProgressReader,
} from "@/bootstrap/capabilities/goal-metrics";
import { createNodeAiMakerExecutionHealthReader } from "@/bootstrap/capabilities/maker-execution-health-reader";
import {
	createNodeAiMarketDeltaReader,
	NODE_AI_PRINCIPAL_ID,
} from "@/bootstrap/capabilities/market-delta-node-ai-reader";
import {
	createMetricsCapability,
	derivePrometheusQueryUrl,
} from "@/bootstrap/capabilities/metrics";
import { createPolyTradeExecutorFactory } from "@/bootstrap/capabilities/poly-trade-executor";
import { createRepoCapability } from "@/bootstrap/capabilities/repo";
import { createSandboxShellCapability } from "@/bootstrap/capabilities/sandbox-workspace";
import { createScheduleCapability } from "@/bootstrap/capabilities/schedule";
import {
	createTwinHostedDeltaCalculator,
	createTwinHostedDeltaV2Calculator,
	createTwinVersionSkewCalculator,
} from "@/bootstrap/capabilities/twin-calculators";
import { createTwinFidelityCalculator } from "@/bootstrap/capabilities/twin-fidelity-calculator";
import {
	createTwinLiveStateReader,
	createTwinReplayReader,
} from "@/bootstrap/capabilities/twin-fidelity-readers";
import {
	createGithubReadVcsCapability,
	stubVcsCapability,
} from "@/bootstrap/capabilities/vcs";
import { createWebSearchCapability } from "@/bootstrap/capabilities/web-search";
import { createWorkItemCapability } from "@/bootstrap/capabilities/work-item";
import { createMoveMetricPorts } from "@/bootstrap/capabilities/work-item-moves";
import {
	createPrFactsPort,
	resolveWorkItemsPrRepos,
} from "@/bootstrap/capabilities/work-item-pr-facts";
import type { RateLimitBypassConfig } from "@/bootstrap/http/wrapPublicRoute";
import {
	type AutoWrapJobHandle,
	startAutoWrap,
} from "@/bootstrap/jobs/auto-wrap.job";
import {
	type LeaderControlReader,
	startJobLeaderElector,
} from "@/bootstrap/jobs/job-leader-elector";
import {
	onQualifiedForLeadership,
	qualifiedLeadershipIat,
} from "@/bootstrap/jobs/leader-qualification";
import { isMarketDeltaWriterLane } from "@/bootstrap/jobs/market-delta-lanes";
import { isNonProdLane } from "@/bootstrap/jobs/non-prod-lanes";
import {
	type OrderReconcilerHandle,
	startOrderReconciler,
} from "@/bootstrap/jobs/order-reconciler.job";
import { localReadinessPreflight } from "@/bootstrap/local-readiness-preflight";
import {
	createMakerRiskMarks,
	MAKER_RISK_MARKS_KEY,
} from "@/bootstrap/market-maker-risk-marks";
import { timedMarketMakerRiskExposure } from "@/bootstrap/market-maker-risk-timing";
import {
	createAdminCheckNodeAdminAuthority,
	createApproversNodeAdminAuthority,
} from "@/bootstrap/node-admin-gate";
import { createNodeAdminPort } from "@/bootstrap/node-admin-port";
import { getCurrentTraceId } from "@/bootstrap/otel";
import {
	getExecutionVenueResolver,
	getPaperPortfolio,
	getPaperVenue,
} from "@/bootstrap/poly-execution-venue";
import {
	getPolyTraderWalletAdapter,
	WalletAdapterUnconfiguredError,
} from "@/bootstrap/poly-trader-wallet";
import { startProcessHealthPublisher } from "@/bootstrap/publishers";
import type { RedeemPipelineHandles } from "@/bootstrap/redeem-pipeline";
import { runAttribution } from "@/bootstrap/run-attribution";
import {
	startGovernanceSyncOnBoot,
	startMakerQuantReviewSyncOnBoot,
	startMetricsSyncOnBoot,
} from "@/bootstrap/startup-reconcile";
import { createStreamRedisClient } from "@/bootstrap/stream-redis-client";
import { twinFollowBindingFor } from "@/bootstrap/twin/bindings";
import {
	createNodeAiTwinJournalReader,
	createTwinJournalWriter,
} from "@/bootstrap/twin/journal";
import { createNodeAiMakerReads } from "@/bootstrap/twin/node-ai-maker-reads";
import { fetchTwinStamp } from "@/bootstrap/twin/stamp-fetch";
import { resolveMarketRankerVersion } from "@/features/algorithms/selectors";
import { executeAccountWrite } from "@/features/capability-plane";
import { createAlgorithmApplyHandler } from "@/features/capability-plane/algorithm-control-handler";
import {
	createDecisionBatchWriter,
	createOrderLedger,
	type DecisionBatchWriter,
	type OrderLedger,
	SELF_MANAGED_QUOTE_ALGORITHM_ID,
} from "@/features/trading";
import type {
	AccountService,
	AiTelemetryPort,
	Clock,
	ConnectionBrokerPort,
	DataSourceRegistration,
	GovernanceStatusPort,
	LangfusePort,
	LlmService,
	MetricsQueryPort,
	ModelCatalogPort,
	ModelProviderResolverPort,
	NodeAdminPort,
	OnChainVerifier,
	OperatorWalletPort,
	PaymentAttemptServiceRepository,
	PaymentAttemptUserRepository,
	RunStreamPort,
	ServiceAccountService,
	ThreadPersistencePort,
	TreasuryReadPort,
	TreasurySettlementPort,
} from "@/ports";
import type {
	ExecutionGrantUserPort,
	ExecutionGrantWorkerPort,
	ExecutionRequestPort,
	GraphRunRepository,
	ScheduleUserPort,
} from "@/ports/server";
import { nodeExtensions } from "@/node-extensions";
import type { WorkItemsDoltgresPort } from "@/ports/work-items-doltgres.port";
import {
	getDaoTreasuryAddress,
	getEmissionsHolderAddress,
	getLedgerConfig,
	getNodeId,
	getNodeTokenomicsConfig,
	getOperatorWalletConfig,
	getPaymentConfig,
	getScopeId,
	getStewardWalletConfig,
} from "@/shared/config";
import { serverEnv } from "@/shared/env/server-env";
import { makeLogger } from "@/shared/observability";
import { EVENT_NAMES } from "@/shared/observability/events";
import { asCaller, runAsCaller } from "@/shared/observability/pool-caller";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";
import {
	clearProcessSingleton,
	processSingleton,
} from "@/shared/util/process-singleton";
import { USDC_TOKEN_ADDRESS } from "@/shared/web3";
import type { EvmOnchainClient } from "@/shared/web3/onchain/evm-onchain-client.interface";

export type UnhandledErrorPolicy = "rethrow" | "respond_500";

export interface ContainerConfig {
	/** How to handle unhandled errors in route wrappers: rethrow for dev/test, respond_500 for production safety */
	unhandledErrorPolicy: UnhandledErrorPolicy;
	/** Rate limit bypass config for stack tests; only enabled when APP_ENV=test */
	rateLimitBypass: RateLimitBypassConfig;
	/** Deploy environment for metrics/logging (e.g., "local", "preview", "production") */
	DEPLOY_ENVIRONMENT: string;
}

export interface Container {
	log: Logger;
	config: ContainerConfig;
	llmService: LlmService;
	accountsForUser(userId: UserId): AccountService;
	serviceAccountService: ServiceAccountService;
	clock: Clock;
	paymentAttemptsForUser(userId: UserId): PaymentAttemptUserRepository;
	paymentAttemptServiceRepository: PaymentAttemptServiceRepository;
	onChainVerifier: OnChainVerifier;
	evmOnchainClient: EvmOnchainClient;
	/** True when repo-spec has payments_in config (receiving address + chain). False for nodes pending activation. */
	paymentRailsActive: boolean;
	metricsQuery: MetricsQueryPort;
	treasuryReadPort: TreasuryReadPort;
	/** AI telemetry DB writer - always wired */
	aiTelemetry: AiTelemetryPort;
	/** Langfuse tracer - undefined when LANGFUSE_SECRET_KEY not set */
	langfuse: LangfusePort | undefined;
	nodeId: string;
	// Scheduling ports (split by trust boundary)
	scheduleControl: ScheduleControlPort;
	executionGrantPort: ExecutionGrantUserPort;
	executionGrantWorkerPort: ExecutionGrantWorkerPort;
	executionRequestPort: ExecutionRequestPort;
	graphRunRepository: GraphRunRepository;
	scheduleManager: ScheduleUserPort;
	scheduleRunReader: ScheduleRunReader;
	/** Metrics capability for AI tools - requires PROMETHEUS_URL to be configured */
	metricsCapability: MetricsCapability;
	/** Goal metrics engine (@cogni-dao/metrics); undefined without DOLTGRES_URL. */
	goalMetrics: MetricService | undefined;
	/** The node's one goal-progress read; HTTP, SSR and core__goal_progress share it. */
	goalProgress: () => Promise<GoalsProgress>;
	/** Web search capability for AI tools - requires NODE_TAVILY_API_KEY to be configured */
	webSearchCapability: WebSearchCapability;
	/** Repo capability for AI tools - requires COGNI_REPO_PATH */
	repoCapability: RepoCapability;
	/** Tool source with real implementations for AI tool execution */
	toolSource: ToolSourcePort;
	/** External-agent knowledge contribution service — undefined when DOLTGRES_URL is unset */
	knowledgeContributionService: ContributionService | undefined;
	/** Direct knowledge store port — exposed for the cookie-only browse endpoint. Undefined when DOLTGRES_URL is unset. */
	knowledgeStorePort: KnowledgeStorePort | undefined;
	/** EDO hypothesis-loop capability for the langgraph tool bindings AND the bearer-auth REST routes under /api/v1/edo. Always present (stubs throw when DOLTGRES_URL is unset). */
	edoCapability: EdoWriteCapability;
	/** Thread persistence scoped to a user (RLS enforced) */
	threadPersistenceForUser(userId: UserId): ThreadPersistencePort;
	/** Governance status queries (system tenant scope) */
	governanceStatus: GovernanceStatusPort;
	/** Epoch ledger store — shared by app and scheduler-worker */
	attributionStore: AttributionStore;
	/** Work item queries — deployed source of truth is the node's Doltgres hub. */
	workItemQuery: WorkItemQueryPort;
	/** Work item commands — deployed source of truth is the node's Doltgres hub. */
	workItemCommand: WorkItemCommandPort;
	/** Extended CRUD surface used by the authenticated work-item HTTP API. */
	doltgresWorkItems: WorkItemsDoltgresPort;
	/** Review and validation artifacts of work items (task.0028, bug.5077): the item store and the insert-only artifact store. Undefined when DOLTGRES_URL is unset. */
	workItemArtifacts: WorkItemArtifactDeps | undefined;
	/** Compiled active work-item ranking policy (`nodeExtensions.workItemRankPolicy`, defaulting to 6-axis WSJF). */
	readonly workItemRankPolicy: CompiledWorkItemRankPolicy;
	/** Run event streaming — publish/subscribe via Redis Streams */
	runStream: RunStreamPort;
	/** Node-level event streaming — undefined when REDIS_URL not set */
	nodeStream: NodeStreamPort | undefined;
	/** Webhook source registrations — normalizers for webhook ingestion */
	webhookRegistrations: ReadonlyMap<string, DataSourceRegistration>;
	/**
	 * Attribution pipeline registries (selection policies, enrichers, allocators,
	 * profiles) built from repo-spec excludedLogins/sourceRefs. Consumed by the
	 * in-process collect pass (attribution.collect.internal route).
	 */
	registries: DefaultRegistries;
	/**
	 * Source registrations usable by the in-process collect pass. On a node this is
	 * the webhook-only set (no poll adapter) — collect skips polling and runs over
	 * receipts already delivered via the Phase-1 receipt seam.
	 */
	sourceRegistrations: ReadonlyMap<string, DataSourceRegistration>;
	/** Financial ledger — undefined when TIGERBEETLE_ADDRESS not set */
	financialLedger: FinancialLedgerPort | undefined;
	/** Operator wallet — undefined when PRIVY_APP_ID not set */
	operatorWallet: OperatorWalletPort | undefined;
	/** Treasury settlement — undefined when operator wallet not configured */
	treasurySettlement: TreasurySettlementPort | undefined;
	/** Connection broker — undefined when CONNECTIONS_ENCRYPTION_KEY not set */
	connectionBroker: ConnectionBrokerPort | undefined;
	/** Model catalog — aggregates all providers for model listing */
	modelCatalog: ModelCatalogPort;
	/** Provider resolver — resolves providerKey to ModelProviderPort for runtime dispatch */
	providerResolver: ModelProviderResolverPort;
	/** Service-role DB for explicitly cross-tenant/system Poly read models. */
	serviceDb: Database;
	/** The shared schedule capability (the published schedule tools bind to it with the run's model). */
	sharedScheduleCapability: import("@cogni/ai-tools").ScheduleCapability;
	/** AI-access composition only: the permission catalog derived from the tool contracts, role rows and the guard store. */
	agentAuthority: AgentToolAuthority;
	/** Verifier over `.cogni/service-links.yaml` trusted homes (operator `git-review` / `merge-gate`). */
	serviceAuth: ServiceAuth;
	nodeAdminPort: NodeAdminPort;
	/** Poly copy-trade/order ledger. Cross-tenant root surface; tenant calls use forTenant(ctx). */
	orderLedger: OrderLedger;
	getBoundedPaperExecutor: ReturnType<
		typeof createPolyTradeExecutorFactory
	>["getBoundedPaperExecutor"];
	/** Redeem pipeline handles keyed by billing account id; empty when pipelines are not running in this process. */
	redeemPipelineFor(
		billingAccountId: string,
	): RedeemPipelineHandles | undefined;
	/** Best-effort cache invalidation for per-tenant trade executors. */
	invalidatePolyTradeExecutorFor(billingAccountId: string): void;
}

// Feature-specific dependency types
// AI adapter deps: used internally by createGraphExecutor
export type AiAdapterDeps = {
	llmService: LlmService;
	accountService: AccountService;
	clock: Clock;
	aiTelemetry: AiTelemetryPort;
	langfuse: LangfusePort | undefined;
	nodeId: string;
};

/**
 * Activity dashboard dependencies.
 * Per CHARGE_RECEIPTS_IS_LEDGER_TRUTH: charge_receipts is primary data source.
 * LLM detail (model/tokens) fetched via listLlmChargeDetails, merged in facade.
 */
export type ActivityDeps = {
	accountService: AccountService;
};

type RuntimeWorkItemAdapter = WorkItemsDoltgresPort & WorkItemQueryPort;

function createUnavailableWorkItemAdapter(): RuntimeWorkItemAdapter {
	return new Proxy(
		{},
		{
			get: () => async () => {
				const error = new Error(
					"Work-item hub is not configured. Set DOLTGRES_URL.",
				);
				error.name = "DoltgresNotConfiguredError";
				throw error;
			},
		},
	) as RuntimeWorkItemAdapter;
}

function createUnavailableWorkItemCommand(): WorkItemCommandPort {
	return new Proxy(
		{},
		{
			get: () => async () => {
				throw new Error(
					"Authenticated work-item mutations must use the HTTP command plane.",
				);
			},
		},
	) as WorkItemCommandPort;
}

// Process-wide singleton (bug.5066): the instance lives in the `globalThis`
// registry (see shared/util/process-singleton.ts), not in a module variable.
const CONTAINER_KEY = "bootstrap.container";
export const DECISION_BATCH_WRITER_KEY = "poly.trading.decision-batch-writer";
/** bug.5253 — one per-game read recorder and its flush timer per process. */
export const GAME_READ_STATS_KEY = "poly.market-maker.game-read-stats";
const GAME_READ_SUMMARY_MS = 60_000;
/** task.1791071173 — one Gamma client (its condition caches are facts) per process. */
export const GAMMA_LIVE_GAME_CLIENT_KEY =
	"poly.market-data.gamma-live-game-client";
/** task.1791071173 — one shared sports-universe source per process. */
export const SPORTS_UNIVERSE_SOURCE_KEY =
	"poly.market-data.sports-universe-source";
/** task.1791071406 — one shared Kalshi WS v2 orderbook_delta externalFair feed per process (v3 lanes only). */
export const POLY_KALSHI_FAIR_VALUE_FEED_KEY =
	"poly.market-data.kalshi-fair-value-feed";
/** story.5069 — opt-in keyless Binance spot + Deribit IV externalFair feed per process (default off). */
export const POLY_BINANCE_DERIBIT_FAIR_VALUE_FEED_KEY =
	"poly.market-data.binance-deribit-fair-value-feed";
/** task.1791071401, task.1791071402 — one shared active-slot Gamma eventProbSum reader per process. */
export const GAMMA_EVENT_PROB_SUM_READER_KEY =
	"poly.market-data.gamma-event-prob-sum-reader";
let _decisionWriter: DecisionBatchWriter | null = null;
let _temporalConnection: TemporalConnection | null = null;
let _workflowClient: WorkflowClient | null = null;
let _workflowClientPromise: Promise<{
	client: WorkflowClient;
	taskQueue: string;
}> | null = null;
// Reconciler handle — set when the reconciler starts (async boot path).
// Null until Polymarket creds are present and the async initialiser fires.
let _reconcilerHandle: OrderReconcilerHandle | null = null;
// Target-set reconciler handle — separate from the ledger-order reconciler
// above. Starts/stops per-target mirror polls to match the active target set
// every 30s (bug.0338 / POLL_RECONCILES_PER_TICK).
// Auto-wrap job handle (task.0429). Set when Privy + AEAD configured.
let _autoWrapHandle: AutoWrapJobHandle | null = null;
// Resting-sweep job stop fn (task.5001). Set after the mirror reconciler boots.
let _restingSweepStop: (() => void) | null = null;
// Live observed-trader job stop fn (task.5005). Public Data API only.
let _traderObservationStop: (() => void) | null = null;
// Condition-iterating market outcome writer (task.5016). CLOB public client.
let _marketOutcomeStop: (() => void) | null = null;
// Paper-account fact projection stop fn (migration 0083). Local SQL projection
// over our own ledger + one CLOB midpoint per open position.
let _paperProjectionStop: (() => void) | null = null;
// Per-asset price-history mirror job stop fn (task.5018). Public CLOB only.
let _priceHistoryStop: (() => void) | null = null;
// Top-wallets leaderboard mirror job stop fn (bug.5017). Public Data API only.
let _topWalletStatsStop: (() => void) | null = null;
// Hourly market-delta writer stop fn (story.5031). Public Data API + Gamma, service pool.
let _marketDeltaRefreshStop: (() => void) | null = null;

// Late-settle trading stop fn (task.1791071063). Async: cancels every owned bid.
let _lateSettleStop: (() => Promise<void>) | null = null;
// Position-gap lineage retention stop fn (task.1791071028). DB only; every lane.
let _positionGapLineageRetentionStop: (() => void) | null = null;
// Market-maker quote session stop fn (task.1791071054). Async: it cancels every
// owned order before it resolves; the resting sweep is the backstop.
// One stop per lane (task.1791071081: an environment can run several lanes).
let _marketMakerQuoteStops: Array<() => Promise<void>> = [];
// One-shot research prewarm stop fn (fix/research-route-caching). DB only.
let _researchPrewarmStop: (() => void) | null = null;
// One-shot fill-rollup backfill walker (task.research-rollup-read-models). DB only.
let _fillRollupBackfillStop: (() => void) | null = null;
// One-shot pnl_condition_digest backfill walker (task.1791071044). DB only.
let _pnlDigestBackfillStop: (() => void) | null = null;
// Self-healing live fill fee provenance reconciler (bug.5162).
let _feeProvenanceReconcilerStop: (() => void) | null = null;
// Database storage telemetry sampler (task.1791071027). Catalog reads only.
let _dbStorageTelemetryStop: (() => void) | null = null;
// Hosted backtest run reconciler + one-time seed + 90d retention (task.1791071317).
let _backtestReconcilerStop: (() => void) | null = null;
// Daily Liquidity Rewards payout sync (task.1791071340). Public Data API v2, service pool.
let _walletRewardsSyncStop: (() => void) | null = null;
// Unresolved-orders read report (task.1791071195). Read-only, service pool.
let _fillsUnresolvedReportStop: (() => void) | null = null;
let _decisionsRetentionReportStop: (() => void) | null = null;
// Production twin follower (task.1791071152). Preview and candidate-a only.
let _makerTwinFollowStop: (() => void) | null = null;

// task.5016 — job-runner leader election. All background-job starts flow
// through ONE seam (`startBackgroundJobs` inside createContainer), wrapped by
// the advisory-lock elector when JOB_LEADER_ELECTION_ENABLED (default ON).
//
// _jobsEpoch makes start/stop idempotent against the fire-and-forget async
// boot IIFEs below: `stopAllJobHandles()` bumps the epoch, and every IIFE
// re-checks its captured epoch before storing a freshly created handle — a
// leadership loss that lands mid-boot stops the newborn job instead of
// leaking it past the stop sweep.
let _jobsEpoch = 0;
// Closure-bound stop for jobs whose handles live inside createContainer
// (redeem pipelines map). Set by createContainer; used by resetContainer.
let _stopBackgroundJobs: (() => void) | null = null;
// Elector handle stop — resolves after the lock connection is released.
let _jobLeaderElectorStop: (() => Promise<void>) | null = null;
// bug.5293 (poly-service-pool-design, REACH): the elector's lock session while
// this pod leads with a fresh heartbeat. Null when election is disabled or not
// started yet; the maker control store then reads on service_read as before.
let _jobLeaderSession: (() => LeaderControlReader | null) | null = null;
// FENCE_BEFORE_UNLOCK (task.1791071116): settles when the order-placing quote
// stops fired by the last stopAllJobHandles() have finished, so a yielding
// leader can wait for them before it releases the lock.
let _quoteStopDrain: Promise<unknown> = Promise.resolve();

/**
 * Stop + clear every module-scoped background-job handle. Bumps `_jobsEpoch`
 * first so in-flight async job boots self-cancel instead of re-registering.
 * Safe to call repeatedly and when nothing is running (LOSS_STOPS_JOBS /
 * IDEMPOTENT_TRANSITIONS — see jobs/job-leader-elector.ts).
 */
function stopAllJobHandles(): void {
	_jobsEpoch += 1;
	if (_marketMakerQuoteStops.length > 0) {
		const stopQuotes = _marketMakerQuoteStops;
		_marketMakerQuoteStops = [];
		_quoteStopDrain = Promise.allSettled(
			stopQuotes.map((stopQuote) =>
				stopQuote().catch(() => {
					// Best-effort — the resting sweep cancels any survivor after 10 minutes.
				}),
			),
		);
	}
	if (_reconcilerHandle) {
		try {
			_reconcilerHandle.stop();
		} catch {
			// Best-effort — stop errors must not block the sweep.
		}
		_reconcilerHandle = null;
	}
	if (_autoWrapHandle) {
		try {
			_autoWrapHandle.stop();
		} catch {
			// Best-effort.
		}
		_autoWrapHandle = null;
	}
	if (_restingSweepStop) {
		try {
			_restingSweepStop();
		} catch {
			// Best-effort.
		}
		_restingSweepStop = null;
	}
	if (_traderObservationStop) {
		try {
			_traderObservationStop();
		} catch {
			// Best-effort.
		}
		_traderObservationStop = null;
	}
	if (_marketOutcomeStop) {
		try {
			_marketOutcomeStop();
		} catch {
			// Best-effort.
		}
		_marketOutcomeStop = null;
	}
	if (_paperProjectionStop) {
		try {
			_paperProjectionStop();
		} catch {
			// Best-effort.
		}
		_paperProjectionStop = null;
	}
	if (_priceHistoryStop) {
		try {
			_priceHistoryStop();
		} catch {
			// Best-effort.
		}
		_priceHistoryStop = null;
	}
	if (_topWalletStatsStop) {
		try {
			_topWalletStatsStop();
		} catch {
			// Best-effort.
		}
		_topWalletStatsStop = null;
	}
	if (_lateSettleStop) {
		const stopLateSettle = _lateSettleStop;
		_lateSettleStop = null;
		void stopLateSettle().catch(() => {
			// Best-effort: an uncancelled bid rests until its market closes.
		});
	}
	if (_marketDeltaRefreshStop) {
		try {
			_marketDeltaRefreshStop();
		} catch {
			// Best-effort.
		}
		_marketDeltaRefreshStop = null;
	}
	if (_positionGapLineageRetentionStop) {
		try {
			_positionGapLineageRetentionStop();
		} catch {
			// Best-effort.
		}
		_positionGapLineageRetentionStop = null;
	}
	if (_researchPrewarmStop) {
		try {
			_researchPrewarmStop();
		} catch {
			// Best-effort.
		}
		_researchPrewarmStop = null;
	}
	if (_fillRollupBackfillStop) {
		try {
			_fillRollupBackfillStop();
		} catch {
			// Best-effort.
		}
		_fillRollupBackfillStop = null;
	}
	if (_pnlDigestBackfillStop) {
		try {
			_pnlDigestBackfillStop();
		} catch {
			// Best-effort.
		}
		_pnlDigestBackfillStop = null;
	}
	if (_feeProvenanceReconcilerStop) {
		try {
			_feeProvenanceReconcilerStop();
		} catch {
			// Best-effort.
		}
		_feeProvenanceReconcilerStop = null;
	}
	if (_dbStorageTelemetryStop) {
		try {
			_dbStorageTelemetryStop();
		} catch {
			// Best-effort.
		}
		_dbStorageTelemetryStop = null;
	}
	if (_backtestReconcilerStop) {
		try {
			_backtestReconcilerStop();
		} catch {
			// Best-effort.
		}
		_backtestReconcilerStop = null;
	}
	if (_walletRewardsSyncStop) {
		try {
			_walletRewardsSyncStop();
		} catch {
			// Best-effort.
		}
		_walletRewardsSyncStop = null;
	}
	if (_fillsUnresolvedReportStop) {
		try {
			_fillsUnresolvedReportStop();
		} catch {
			// Best-effort.
		}
		_fillsUnresolvedReportStop = null;
	}
	if (_decisionsRetentionReportStop) {
		try {
			_decisionsRetentionReportStop();
		} catch {
			// Best-effort.
		}
		_decisionsRetentionReportStop = null;
	}
	if (_makerTwinFollowStop) {
		try {
			_makerTwinFollowStop();
		} catch {
			// Best-effort.
		}
		_makerTwinFollowStop = null;
	}
}

/**
 * Get the singleton container instance.
 * Lazily initializes on first access.
 */
export function getContainer(): Container {
	// ONE_PER_PROCESS (bug.5066): the container owns the job elector and the DB
	// pools, so it must exist once per process, not once per Next bundle graph.
	return processSingleton(CONTAINER_KEY, () => {
		const container = createContainer();
		startGovernanceSyncOnBoot(container.log);
		if (container.goalMetrics) startMetricsSyncOnBoot(container.log);
		startMakerQuantReviewSyncOnBoot(container.log);
		return container;
	});
}

/** bug.5253 — stop the summary timer and forget the recorder (tests and reset). */
function clearGameReadStats(): void {
	const held = processSingleton<{
		timer: ReturnType<typeof setInterval>;
	} | null>(GAME_READ_STATS_KEY, () => null);
	if (held) clearInterval(held.timer);
	clearProcessSingleton(GAME_READ_STATS_KEY);
}

/** task.1791071406 — close and forget the shared Kalshi externalFair feed (tests and reset). */
function clearKalshiFairValueFeed(): void {
	const held = processSingleton<
		| import("@/adapters/server/market-data/kalshi-fair-value-feed").KalshiFairValueFeed
		| null
	>(POLY_KALSHI_FAIR_VALUE_FEED_KEY, () => null);
	held?.close();
	clearProcessSingleton(POLY_KALSHI_FAIR_VALUE_FEED_KEY);
}

/** story.5069 — close and forget the shared opt-in Binance/Deribit externalFair feed (tests and reset). */
function clearBinanceDeribitFairValueFeed(): void {
	const held = processSingleton<
		| import("@/adapters/server/market-data/binance-deribit-fair-value-feed").BinanceDeribitFairValueFeed
		| null
	>(POLY_BINANCE_DERIBIT_FAIR_VALUE_FEED_KEY, () => null);
	held?.close();
	clearProcessSingleton(POLY_BINANCE_DERIBIT_FAIR_VALUE_FEED_KEY);
}

/**
 * Reset the singleton container.
 * For tests only - allows fresh container between test runs.
 */
export function resetContainer(): void {
	clearProcessSingleton(CONTAINER_KEY);
	clearProcessSingleton(DECISION_BATCH_WRITER_KEY);
	clearProcessSingleton(GAMMA_LIVE_GAME_CLIENT_KEY);
	clearProcessSingleton(SPORTS_UNIVERSE_SOURCE_KEY);
	clearProcessSingleton(GAMMA_EVENT_PROB_SUM_READER_KEY);
	clearProcessSingleton(MAKER_RISK_MARKS_KEY);
	clearProcessSingleton("poly.market-data.short-horizon-crypto-source");
	clearProcessSingleton("poly.volatility.scanner-service");
	clearKalshiFairValueFeed();
	clearBinanceDeribitFairValueFeed();
	clearGameReadStats();
	_webhookRegistrations = null;
	// task.5016 — retire the elector first (releases the advisory lock,
	// fire-and-forget: tests re-create containers; nothing blocks here), then
	// sweep every job. _stopBackgroundJobs also covers the closure-scoped
	// redeem pipelines; the module-level sweep is the fallback when the
	// container was never fully created.
	_jobLeaderSession = null;
	if (_jobLeaderElectorStop) {
		void _jobLeaderElectorStop().catch(() => {});
		_jobLeaderElectorStop = null;
	}
	if (_stopBackgroundJobs) {
		try {
			_stopBackgroundJobs();
		} catch {
			// Best-effort — tests re-create the container; nothing blocks here.
		}
		_stopBackgroundJobs = null;
	} else {
		stopAllJobHandles();
		if (_decisionWriter) {
			const writer = _decisionWriter;
			_decisionWriter = null;
			void writer.stop().catch(() => {});
		}
	}
	if (_temporalConnection) {
		void _temporalConnection.close();
	}
	_temporalConnection = null;
	_workflowClient = null;
	_workflowClientPromise = null;
}

/**
 * Get a process-wide Temporal WorkflowClient singleton + task queue.
 * Avoids per-request Connection.connect() overhead on hot paths.
 * Returns both client and taskQueue so callers never need serverEnv() directly.
 */
export async function getTemporalWorkflowClient(): Promise<{
	client: WorkflowClient;
	taskQueue: string;
}> {
	// Per QUEUE_PER_NODE_ISOLATION (task.0280): submit to a per-node task queue
	// keyed on this node's UUID. The worker runs one Temporal Worker per node,
	// so one node's queue backlog does not starve the others.
	const perNodeTaskQueue = `${serverEnv().TEMPORAL_TASK_QUEUE}-${getNodeId()}`;
	if (_workflowClient) {
		return {
			client: _workflowClient,
			taskQueue: perNodeTaskQueue,
		};
	}
	if (!_workflowClientPromise) {
		_workflowClientPromise = (async () => {
			const env = serverEnv();
			const connection = await TemporalConnection.connect({
				address: env.TEMPORAL_ADDRESS,
			});
			const temporalClient = new TemporalClient({
				connection,
				namespace: env.TEMPORAL_NAMESPACE,
			});
			_temporalConnection = connection;
			_workflowClient = temporalClient.workflow;
			return { client: _workflowClient, taskQueue: perNodeTaskQueue };
		})();
	}
	return _workflowClientPromise;
}

/** Lazy singleton for webhook registrations (avoids import cost at container init). */
let _webhookRegistrations: ReadonlyMap<string, DataSourceRegistration> | null =
	null;

function getWebhookRegistrations(): ReadonlyMap<
	string,
	DataSourceRegistration
> {
	if (!_webhookRegistrations) {
		const registrations = new Map<string, DataSourceRegistration>();
		registrations.set("github", {
			source: "github",
			version: GITHUB_ADAPTER_VERSION,
			webhook: new GitHubWebhookNormalizer(),
		});
		registrations.set("alchemy", {
			source: "alchemy",
			version: ALCHEMY_ADAPTER_VERSION,
			webhook: new AlchemyWebhookNormalizer(),
		});
		_webhookRegistrations = registrations;
	}
	return _webhookRegistrations;
}

/** Lazy singleton for attribution pipeline registries (built from repo-spec). */
let _collectRegistries: DefaultRegistries | null = null;

/**
 * Build the attribution pipeline registries for the in-process collect pass.
 * excludedLogins + sourceRefs are read from repo-spec activity_sources the same
 * way the scheduler-worker does (fail-open: absent ledger config → empty filters).
 */
function getCollectRegistries(): DefaultRegistries {
	if (!_collectRegistries) {
		const ledgerConfig = getLedgerConfig();
		const excludedLogins = ledgerConfig
			? Object.values(ledgerConfig.activitySources).flatMap(
					(s) => s.excludedLogins ?? [],
				)
			: [];
		const sourceRefs = ledgerConfig
			? Object.values(ledgerConfig.activitySources).flatMap(
					(s) => s.sourceRefs ?? [],
				)
			: [];
		_collectRegistries = createDefaultRegistries({
			excludedLogins,
			sourceRefs,
		});
	}
	return _collectRegistries;
}

/**
 * Assemble deps for IN-PROCESS epoch finalization (story.5007 — finalize-in-process).
 * The node runs `runFinalizeEpoch` synchronously in its own finalize route on its OWN
 * service DB + repo-spec, retiring the Temporal FinalizeEpochWorkflow round-trip (no
 * ledger-tasks queue, no cross-scope theft). All adapter/registry wiring lives here —
 * the route boundary forbids adapter imports.
 *
 * - `attributionStore` = service DB (BYPASSRLS) scoped adapter.
 * - `walletResolver` built only when a token is configured; else the R3 fold no-ops.
 * - `distributionConfigClient` = null. A node finalizes only its OWN epochs, so the
 *   baked tokenomics from its OWN repo-spec are already authoritative (no per-node
 *   gateway — that is an operator-only concept). The bug.5020 execute-guard still
 *   fires on the baked emissions-holder / non-production runtime.
 */
function buildFinalizeEpochDeps(logger: FinalizeLogger): RunFinalizeEpochDeps {
	const serviceDb = getServiceDb();
	const tokenomics = getNodeTokenomicsConfig();
	return {
		attributionStore: new DrizzleAttributionAdapter(serviceDb, getScopeId()),
		registries: getCollectRegistries(),
		nodeId: getNodeId(),
		scopeId: getScopeId(),
		chainId: tokenomics.chainId,
		tokenAddress: tokenomics.tokenAddress,
		distributorAddress: tokenomics.distributorAddress,
		emissionsHolderAddress: getEmissionsHolderAddress(),
		walletResolver: tokenomics.tokenAddress
			? new DrizzleClaimantWalletResolver(serviceDb)
			: null,
		distributionConfigClient: null,
		deploymentEnvironment: serverEnv().DEPLOY_ENVIRONMENT,
		logger,
	};
}

/**
 * Run epoch finalization IN-PROCESS (story.5007). Thin composition-root wrapper the
 * finalize route calls instead of dispatching a Temporal FinalizeEpochWorkflow — keeps
 * the route free of adapter/package wiring (route boundary). Idempotent: a re-POST
 * repairs; the fold FREEZE (bug.5022) preserves a published manifest.
 */
export async function finalizeEpochInProcess(
	input: FinalizeEpochInput,
	logger: FinalizeLogger,
): Promise<FinalizeEpochOutput> {
	return runFinalizeEpoch(buildFinalizeEpochDeps(logger), input);
}

function createContainer(): Container {
	const env = localReadinessPreflight();
	const nodeId = getNodeId();
	const db = getAppDb();
	const log = makeLogger({ service: "cogni-template", nodeId });

	// Startup log - confirm config in Loki (no URLs/secrets)
	log.info(
		{
			env: env.APP_ENV,
			logLevel: env.PINO_LOG_LEVEL,
			pretty: env.NODE_ENV === "development",
		},
		"container initialized",
	);

	// Fail closed at boot if the declared ranking policy is invalid.
	const workItemRankPolicy = resolveWorkItemRankPolicy(
		nodeExtensions.workItemRankPolicy,
	);

	// Initialize PostHog product analytics (required — env validated at boot)
	if (env.POSTHOG_API_KEY && env.POSTHOG_HOST) {
		initAnalytics({
			apiKey: env.POSTHOG_API_KEY,
			host: env.POSTHOG_HOST,
			appVersion: env.COGNI_REPO_SHA ?? "unknown",
			environment: env.DEPLOY_ENVIRONMENT ?? "local",
		});
		log.info("PostHog analytics initialized");
	} else {
		log.info("PostHog not configured — analytics disabled");
	}

	// Flush analytics events on graceful shutdown
	const flushOnExit = () => {
		shutdownAnalytics().catch(() => {});
	};
	process.on("SIGTERM", flushOnExit);
	process.on("SIGINT", flushOnExit);

	// LLM adapter: always LiteLlmAdapter (test stacks use mock-openai-api via litellm.test.config.yaml)
	const llmService = new LiteLlmAdapter();

	// EvmOnchainClient: test uses singleton fake (configurable from tests), production uses viem RPC
	const evmOnchainClient = env.isTestMode
		? getTestEvmOnchainClient()
		: new ViemEvmOnchainClient();

	// OnChainVerifier: test uses singleton fake (configurable from tests), production uses EVM RPC verifier
	const onChainVerifier = env.isTestMode
		? getTestOnChainVerifier()
		: new EvmRpcOnChainVerifierAdapter(evmOnchainClient);

	// MetricsQuery: test uses fake adapter, production uses Prometheus HTTP API
	// Not configured: stub that throws on use (deferred error, doesn't block startup)
	const metricsQuery: MetricsQueryPort = env.isTestMode
		? new FakeMetricsAdapter()
		: (() => {
				const queryUrl = derivePrometheusQueryUrl(env);
				if (
					!queryUrl ||
					!env.PROMETHEUS_READ_USERNAME ||
					!env.PROMETHEUS_READ_PASSWORD
				) {
					// Return stub that throws on use - allows app to start without metrics config
					const notConfiguredError = new Error(
						"MetricsQueryPort not configured. Set PROMETHEUS_QUERY_URL (or PROMETHEUS_REMOTE_WRITE_URL " +
							"ending in /api/prom/push) + PROMETHEUS_READ_USERNAME + PROMETHEUS_READ_PASSWORD.",
					);
					return {
						queryRange: async () => {
							throw notConfiguredError;
						},
						queryInstant: async () => {
							throw notConfiguredError;
						},
						queryTemplate: async () => {
							throw notConfiguredError;
						},
					} satisfies MetricsQueryPort;
				}

				const mimirConfig: MimirAdapterConfig = {
					url: queryUrl,
					username: env.PROMETHEUS_READ_USERNAME,
					password: env.PROMETHEUS_READ_PASSWORD,
					timeoutMs: env.ANALYTICS_QUERY_TIMEOUT_MS,
				};
				return new MimirMetricsAdapter(mimirConfig);
			})();

	// FinancialLedger: optional — only when TIGERBEETLE_ADDRESS is configured
	// @cogni/financial-ledger/adapters is in serverExternalPackages (N-API addon, not bundleable)
	const financialLedger: FinancialLedgerPort | undefined = (() => {
		if (!env.TIGERBEETLE_ADDRESS) return undefined;
		try {
			const adapter = createTigerBeetleAdapter(env.TIGERBEETLE_ADDRESS);
			log.info(
				{ address: env.TIGERBEETLE_ADDRESS },
				"TigerBeetle financial ledger connected",
			);
			return adapter;
		} catch (err) {
			log.warn(
				{ err },
				"TigerBeetle client failed to initialize — financial ledger disabled",
			);
			return undefined;
		}
	})();

	// Always use real database adapters
	// Testing strategy: unit tests mock the port, integration tests use real DB
	const serviceAccountService = new ServiceDrizzleAccountService(
		getServiceDb(),
		financialLedger,
	);
	// TreasuryReadPort: always uses ViemTreasuryAdapter (no test fake needed - mocked at port level in tests)
	const treasuryReadPort = new ViemTreasuryAdapter(evmOnchainClient);

	// AI Telemetry: DrizzleAiTelemetryAdapter always wired (per AI_SETUP_SPEC.md)
	const aiTelemetry = new DrizzleAiTelemetryAdapter(db);

	// Langfuse: only wired when LANGFUSE_SECRET_KEY is set (optional)
	// Environment read by SDK from LANGFUSE_TRACING_ENVIRONMENT env var
	const langfuse: Container["langfuse"] =
		env.LANGFUSE_SECRET_KEY && env.LANGFUSE_PUBLIC_KEY
			? new LangfuseAdapter({
					publicKey: env.LANGFUSE_PUBLIC_KEY,
					secretKey: env.LANGFUSE_SECRET_KEY,
					...(env.LANGFUSE_BASE_URL ? { baseUrl: env.LANGFUSE_BASE_URL } : {}),
				})
			: undefined;

	const clock = new SystemClock();

	// Scheduling adapters (from @cogni/db-client)
	// Per architecture rule: composition root injects loggers via child()

	// ScheduleControlPort: Temporal is required infrastructure
	// Per SCHEDULER_SPEC.md: TEMPORAL_ADDRESS + TEMPORAL_NAMESPACE must be configured
	if (!env.TEMPORAL_ADDRESS || !env.TEMPORAL_NAMESPACE) {
		throw new Error(
			"TEMPORAL_ADDRESS and TEMPORAL_NAMESPACE are required. " +
				"Start Temporal with: pnpm dev:infra",
		);
	}
	// Per QUEUE_PER_NODE_ISOLATION: Schedules submit to this node's per-node
	// queue. Existing schedules on the legacy queue keep firing until their
	// next update (drain Worker in scheduler-worker still polls the base name).
	const scheduleControl: ScheduleControlPort =
		new TemporalScheduleControlAdapter({
			address: env.TEMPORAL_ADDRESS,
			namespace: env.TEMPORAL_NAMESPACE,
			taskQueue: `${env.TEMPORAL_TASK_QUEUE}-${getNodeId()}`,
		});

	// Service DB (BYPASSRLS) for worker adapters
	const serviceDb = getServiceDb();
	const paymentAttemptServiceRepository =
		new ServiceDrizzlePaymentAttemptRepository(serviceDb);
	// ONE_VENUE_RESOLVER_PER_PROCESS — the ledger's `mode` stamp and the executor
	// factory's venue dispatch read the same resolver, so a row can never be
	// labeled `live` while its order went to the paper sidecar.
	const executionVenueResolver = getExecutionVenueResolver();
	const orderLedger = createOrderLedger({
		db: serviceDb,
		// bug.5263 — one maker read gate on every environment, as wide as the
		// resolved read pool (NO_ENV_FORK). Maker reads never hold more than the
		// pool, so control and enrollment reads still interleave (bug.5179).
		makerReadConcurrency: resolveServiceRoleBudgetFromEnv().readMax,
		// story.5041 — service_read pool for periodic maker exposure/open-row/recovery reads.
		readDb:
			getServiceReadDb() as unknown as import("drizzle-orm/postgres-js").PostgresJsDatabase<
				Record<string, unknown>
			>,
		// bug.5129 — per-order mark/error/cancel writes on the trading hot-path pool.
		hotDb:
			getTradingDb() as unknown as import("drizzle-orm/postgres-js").PostgresJsDatabase<
				Record<string, unknown>
			>,
		appDb: db,
		logger: log.child({ component: "order-ledger" }),
		// MODE_STAMPED_FROM_ACCOUNT — resolved per write from the row's own
		// account's `poly_wallet_connections.kind`, not from a process-wide env.
		resolveExecutionMode: executionVenueResolver,
	});
	const redeemPipelines = new Map<string, RedeemPipelineHandles>();
	const mergePipelines = new Map<string, { stop: () => void }>();

	// The paper venue's read side — executor position seam + the NAV the mirror's
	// position_gap denominator needs. Shared with the wallet-refresh and
	// manual-close routes through `@/bootstrap/poly-execution-venue`, so all three
	// executor construction sites read paper facts the same way.
	const paperPortfolio = getPaperPortfolio();

	// Per-tenant trade-executor factory. Lazily constructs a
	// `PolyTradeExecutor` for a given `billingAccountId` and dispatches it to the
	// venue that account's `poly_wallet_connections.kind` names
	// (VENUE_RESOLVED_FROM_ACCOUNT). Live accounts use the per-user Privy app
	// (`PRIVY_USER_WALLETS_*`) — distinct from the operator-wallet Privy app used
	// by `OperatorWalletPort`. Sole placement path post Stage 4 purge — the
	// former single-operator `polyTradeBundle` is gone and will not come back.
	//
	// The custody port is OPTIONAL here: a deployment that serves only paper
	// accounts legitimately has no Privy / AEAD credentials, and the paper venue
	// does not route through that adapter at all. When the port is missing, a
	// paper account still builds and a LIVE account fails loudly inside
	// `buildExecutor` with `no_connection` — never a silent downgrade to paper.
	// (Pre-0082 this slot held a Proxy whose every property access threw.)
	const polyTradeExecutorFactory: ReturnType<
		typeof createPolyTradeExecutorFactory
	> = (() => {
		const walletPort = (() => {
			try {
				return getPolyTraderWalletAdapter(log);
			} catch (err) {
				if (err instanceof WalletAdapterUnconfiguredError) {
					log.info(
						{ missing: err.message },
						"poly trader wallet adapter not configured (PRIVY_USER_WALLETS_* or POLY_WALLET_AEAD_* missing) — live accounts cannot place on this deployment; paper accounts still can",
					);
					return undefined;
				}
				throw err;
			}
		})();
		return createPolyTradeExecutorFactory({
			...(walletPort ? { walletPort } : {}),
			logger: log,
			metrics: noopMetricsForExecutor,
			polygonRpcUrl: env.POLYGON_RPC_URL,
			paperSidecarUrl: env.PAPER_SIDECAR_URL,
			resolveExecutionVenue: executionVenueResolver,
			paperVenue: getPaperVenue(),
			// The paper venue's position reads, backed by the migration-0083 fact
			// projection. Absent / incomplete / stale facts raise
			// `PaperFactsUnavailableError` from inside the reader — this wiring adds
			// no fallback, so there is still no path on which a paper position read
			// answers 0 without a complete, fresh projection behind it.
			paperPositions: paperPortfolio,
		});
	})();

	// ─── task.5016: THE background-job start seam ────────────────────────────
	// Every in-process background job starts inside startBackgroundJobs() and
	// stops via stopBackgroundJobs() — one leadership domain. When
	// JOB_LEADER_ELECTION_ENABLED (default ON) the advisory-lock elector below
	// decides when these run; when OFF they start unconditionally at boot,
	// exactly the pre-task.5016 behavior. `epoch` is captured at start so the
	// async boot IIFEs can detect a stop that raced them and retire their
	// freshly created handle instead of leaking it (see stopAllJobHandles).
	const startBackgroundJobs = (): void =>
		// task.1791071195: every timer and worker below inherits this label; a job
		// that needs its own name wraps its start in asCaller.
		runAsCaller("background-jobs", () => {
		const epoch = _jobsEpoch;
			// Process-wide order reconciler, resting-order TTL sweep and auto-wrap
			// consent loop. The copy-trade mirror (target polls, position-gap actors,
			// chain source) was deleted in task.1791071283; nothing here reads a
			// target wallet or starts a copy assignment.
		//
			// The executor factory is always constructed (a paper-only deployment
		// needs no Privy / AEAD credentials, and per-account venue dispatch decides
			// what each tenant can actually do). Daily/hourly USDC caps live in each
			// tenant's `poly_wallet_grants` and are enforced on the hot path inside
			// `PolyTradeExecutor.placeIntent`.
		// bug.0438: copy-trade has no per-tenant kill-switch. The `!== undefined`
		// guard below is vestigial (the factory is now always defined) and kept only
		// to avoid re-indenting the whole job-start block in this change.
		if (polyTradeExecutorFactory !== undefined) {
			const executorFactory = polyTradeExecutorFactory;
			// Lazy-load the poll wiring so its transitive imports (Data-API HTTP
			// client, Drizzle queries) don't run on pods without Polymarket creds.
			void (async () => {
				try {
					const { noopMetrics } = await import("@cogni/poly-market-provider");
					const {
						PolymarketClobPublicClient: ReconcilerClobPublicClient,
						setPolyDataApiRowRejectionSink,
					} = await import("@cogni/poly-market-provider/adapters/polymarket");
					const mirrorLogger =
						log as unknown as import("@cogni/poly-market-provider").LoggerPort;
					// bug.5049: a malformed non-identity Data API row is dropped, not
					// fatal; surface the running count so it is visible in Loki.
					setPolyDataApiRowRejectionSink((rejection) =>
						log.warn(
							{
								event: "poly.data_api.row_rejected",
								endpoint: rejection.endpoint,
								rejected_count: rejection.rejectedCount,
								sample_reason: rejection.sampleReason,
								total_rejected: rejection.totalRejected,
							},
							"Data API rows rejected by per-row validation",
						),
					);

					// Ledger reconciler — syncs open/pending rows from CLOB getOrder,
					// dispatched per tenant independent of Polygon WSS URL.
					const reconcilerClobPublic = new ReconcilerClobPublicClient();
						const reconcilerHandle = asCaller(
							"order-reconciler",
							startOrderReconciler,
						)({
						ledger: orderLedger,
						getOrderForTenant: async (billingAccountId, orderId, mode) => {
							const executor =
								await executorFactory.getPolyTradeExecutorForVenue(
									billingAccountId,
									mode,
								);
							return executor.getOrder(orderId);
						},
						// bug.5135: a not_found order on a closed market is resolved from
						// the CLOB's market state plus the order's authenticated trades.
						readMarketClosed: async (conditionId) => {
							const read =
								await reconcilerClobPublic.getConditionMetadata(conditionId);
							return read.ok
								? read.value.closed || !read.value.acceptingOrders
								: null;
						},
						getOrderTradesForTenant: async (
							billingAccountId,
							orderId,
							query,
						) => {
							const executor =
								await executorFactory.getPolyTradeExecutorForVenue(
									billingAccountId,
									"live",
								);
							if (!executor.getOrderFillsFromTrades)
								throw new Error("order_trades_unavailable");
							return executor.getOrderFillsFromTrades(orderId, query);
						},
						getOrdersTradesForTenant: async (
							billingAccountId,
							orderIds,
							query,
						) => {
							const executor =
								await executorFactory.getPolyTradeExecutorForVenue(
									billingAccountId,
									"live",
								);
							if (!executor.getOrdersFillsFromTrades)
								throw new Error("order_trades_unavailable");
							return executor.getOrdersFillsFromTrades(orderIds, query);
						},
						logger: mirrorLogger,
						metrics: noopMetrics,
						notFoundGraceMs: env.POLY_CLOB_NOT_FOUND_GRACE_MS,
					});
					// task.5016 — leadership was lost while this boot was in flight.
					if (epoch !== _jobsEpoch) {
						reconcilerHandle.stop();
						return;
					}
					_reconcilerHandle = reconcilerHandle;

					// task.5001 — TTL sweep for resting orders (bug.5138 / task.1791071095).
					try {
						const { startRestingSweep } = await import(
							"@/bootstrap/jobs/poly-mirror-resting-sweep.job"
						);
							const restingSweepStop = asCaller(
								"resting-sweep",
								startRestingSweep,
							)({
							ledger: orderLedger,
							cancelOrderFor: async (billing_account_id, mode) => {
									const exec =
										await executorFactory.getPolyTradeExecutorForVenue(
									billing_account_id,
									mode,
								);
								return exec.cancelOrder.bind(exec);
							},
							getOrderFor: async (billing_account_id, mode) => {
									const exec =
										await executorFactory.getPolyTradeExecutorForVenue(
									billing_account_id,
									mode,
								);
								return exec.getOrder.bind(exec);
							},
							logger: mirrorLogger,
							metrics: noopMetrics,
						});
						if (epoch !== _jobsEpoch) {
							restingSweepStop();
							return;
						}
						try {
							_restingSweepStop?.();
						} catch {
							// Best-effort.
						}
						_restingSweepStop = restingSweepStop;
					} catch (err: unknown) {
						log.error(
							{
								event: EVENT_NAMES.POLY_MIRROR_POLL_BOOT_FAILED,
								errorCode: "resting_sweep_boot_failed",
								err: err instanceof Error ? err.message : String(err),
							},
							"mirror resting-sweep boot failed — continuing without TTL cleanup",
						);
					}

					// task.0429 — auto-wrap consent loop (POLYGON_RPC_URL gated).
					if (!env.POLYGON_RPC_URL) {
						log.info(
							{ reason: "polygon_rpc_unconfigured" },
							"auto-wrap job not started (POLYGON_RPC_URL missing)",
						);
					} else {
						try {
							const { polyWalletConnections } = await import(
								"@cogni/poly-db-schema"
							);
							const { and, eq, isNotNull, isNull } = await import(
								"drizzle-orm"
							);
								const autoWrapHandle = asCaller(
									"auto-wrap",
									startAutoWrap,
								)({
								walletPort: getPolyTraderWalletAdapter(log),
								listEligible: async (limit) => {
									const rows = await serviceDb
										.select({
												billingAccountId:
													polyWalletConnections.billingAccountId,
										})
										.from(polyWalletConnections)
										.where(
											and(
												eq(polyWalletConnections.kind, "privy_live"),
												isNull(polyWalletConnections.revokedAt),
												isNull(polyWalletConnections.autoWrapRevokedAt),
												isNotNull(polyWalletConnections.autoWrapConsentAt),
											),
										)
										.limit(limit);
									return rows.map((r) => ({
										billingAccountId: r.billingAccountId,
									}));
								},
								logger: mirrorLogger,
								metrics: noopMetrics,
							});
							if (epoch !== _jobsEpoch) {
								autoWrapHandle.stop();
								return;
							}
							_autoWrapHandle = autoWrapHandle;
						} catch (err: unknown) {
							log.error(
								{
									errorCode: "auto_wrap_boot_failed",
									err: err instanceof Error ? err.message : String(err),
								},
								"auto-wrap job boot failed — continuing without auto-wrap",
							);
						}
					}
				} catch (err: unknown) {
					log.error(
						{
							event: EVENT_NAMES.POLY_MIRROR_POLL_BOOT_FAILED,
							errorCode: "boot_init_failed",
							err: err instanceof Error ? err.message : String(err),
						},
							"order reconciler boot failed — continuing without the reconciler jobs",
					);
				}
			})();
		} else {
			log.info(
				{
					event: EVENT_NAMES.POLY_MIRROR_POLL_SKIPPED,
					has_executor_factory: false,
				},
					"order reconciler not started (PRIVY_USER_WALLETS_* or POLY_WALLET_AEAD_* missing)",
			);
		}

		// task.5005 — live-forward trader observation. Independent of copy-trade
		// execution credentials: it observes public wallet activity for RN1,
		// swisstony, and Cogni wallets so research query windows have stored facts.
		void (async () => {
			try {
				// bug.5297 — non-prod lanes' DBs live on the PROD VM by custody
				// (bug.5206), so their observation writes consume production IO for
				// zero user value. This lever lets the operator stop that per lane
				// without a code change; prod keeps its default of ON.
				// ACCOUNT_FACTS_NEVER_GATED (bug.5083): the switch cuts RESEARCH observation only. With it off, the
				// same job still observes this node's own tenant wallets, so their wallet card renders on every lane.
				const observationScope = env.POLY_TRADER_OBSERVATION_WRITER_ENABLED
					? ("all" as const)
					: ("tenant_only" as const);
				if (observationScope === "tenant_only") {
					log.info(
						{
							event: "poly.trader.observe",
							phase: "tenant_only",
							reason: "POLY_TRADER_OBSERVATION_WRITER_ENABLED=false",
						},
						"trader observation in tenant-only scope: research wallets skipped on this lane",
					);
				}
				const { startTraderObservationJob } = await import(
					"@/bootstrap/jobs/trader-observation.job"
				);
				const { PolymarketDataApiClient, PolymarketUserPnlClient } =
					await import("@cogni/poly-market-provider/adapters/polymarket");
				const { noopMetrics: noopMetricsForObservation } = await import(
					"@cogni/poly-market-provider"
				);
				const observerLogger =
					log as unknown as import("@cogni/poly-market-provider").LoggerPort;
				// OBSERVE_WHAT_THE_EXECUTOR_SIGNS_FROM — the wallet port is the single
				// resolver of a tenant's trading address, so the observer enrolls
				// exactly the wallets the executor signs from.
				const observationWalletPort = getPolyTraderWalletAdapter(log);
				const { persistWalletBalanceFact, refreshWalletBalanceFacts } =
					await import(
						"@/features/wallet-analysis/server/wallet-balance-snapshot-service"
					);
					const traderObservationStop = asCaller(
						"trader-observation-job",
						startTraderObservationJob,
					)({
					withSelectorConnection: createSelectorConnectionScope(
						serviceDb.$client,
					),
					db: serviceDb as unknown as import("drizzle-orm/node-postgres").NodePgDatabase<
						Record<string, unknown>
					>,
					client: new PolymarketDataApiClient(),
					userPnlClient: new PolymarketUserPnlClient(),
					listActiveTradingAddresses: () =>
						observationWalletPort.listActiveTradingAddresses(),
					refreshBalanceFacts: async () => {
						const wallets =
							await observationWalletPort.listActiveTradingWallets();
						await refreshWalletBalanceFacts({
							wallets,
							read: (billingAccountId) =>
								observationWalletPort.getBalances(billingAccountId),
							persist: (fact) => persistWalletBalanceFact(serviceDb, fact),
							concurrency: 3,
						});
					},
					scope: observationScope,
					logger: observerLogger,
					metrics: noopMetricsForObservation,
				});
				// task.5016 — leadership was lost while this boot was in flight.
				if (epoch !== _jobsEpoch) {
					traderObservationStop();
					return;
				}
				_traderObservationStop = traderObservationStop;
			} catch (err: unknown) {
				log.error(
					{
						event: "poly.trader.observe",
						phase: "boot_failed",
						err: err instanceof Error ? err.message : String(err),
					},
					"trader observation job boot failed — continuing without observed trader read model",
				);
			}
		})();

		// migration 0083 — paper-account fact projection. Deliberately NOT inside the
		// trader-observation IIFE above, and deliberately NOT gated on
		// POLY_TRADER_OBSERVATION_WRITER_ENABLED. That lever throttles DATA-API
		// observation (paginated /activity + /positions for every target and tenant
		// wallet, plus per-token snapshot rows, every 30s) on non-prod lanes whose DBs
		// live on the prod VM by custody (bug.5297/bug.5206). This job shares none of
		// that shape: a local SQL projection over this node's OWN
		// poly_copy_trade_fills, scoped to the paper accounts that exist, plus one CLOB
		// midpoint per open position. Its gate is the DATA — no active paper account
		// means one indexed SELECT and an `idle_no_paper_accounts` log. Gating it on
		// the observation flag left a paper tenant's dashboard structurally
		// unrenderable on exactly the lanes paper trading runs on.
		if (!env.POLY_PAPER_PROJECTION_ENABLED) {
			log.info(
				{
					event: "poly.paper.project",
					phase: "writer_disabled",
					reason: "POLY_PAPER_PROJECTION_ENABLED=false",
				},
				"paper projection job disabled (POLY_PAPER_PROJECTION_ENABLED=false)",
			);
		} else {
			void (async () => {
				try {
					const { startPaperProjectionJob } = await import(
						"@/bootstrap/jobs/paper-projection.job"
					);
					const { PolymarketClobPublicClient: PaperClobPublicClient } =
						await import("@cogni/poly-market-provider/adapters/polymarket");
					const paperLogger =
						log as unknown as import("@cogni/poly-market-provider").LoggerPort;
					const paperClobClient = new PaperClobPublicClient();
						const paperProjectionStop = asCaller(
							"paper-projection-job",
							startPaperProjectionJob,
						)({
						db: serviceDb as unknown as import("drizzle-orm/node-postgres").NodePgDatabase<
							Record<string, unknown>
						>,
						// Open positions mark at the live midpoint, then a real last trade if
						// the book is temporarily absent. Settled positions use the CLOB's
						// unique winner fact (1/0). Unknown remains null — the client's
						// documented synthetic no-trades default is rejected.
						readPaperMidPrice: (tokenId, signal, conditionId) =>
							conditionId === undefined
								? paperClobClient.getMidpoint(tokenId, signal)
								: paperClobClient.getMarkPrice(conditionId, tokenId, signal),
						logger: paperLogger,
					});
					// task.5016 — leadership was lost while this boot was in flight.
					if (epoch !== _jobsEpoch) {
						paperProjectionStop();
						return;
					}
					_paperProjectionStop = paperProjectionStop;
				} catch (err: unknown) {
					log.error(
						{
							event: "poly.paper.project",
							phase: "boot_failed",
							err: err instanceof Error ? err.message : String(err),
						},
						"paper projection job boot failed — continuing without paper facts",
					);
				}
			})();
		}

		// task.5016 — sibling condition-iterating writer. Polls Polymarket CLOB
		// `/markets/{conditionId}` for resolution outcomes and upserts into
		// `poly_market_outcomes` so CP4 (snapshot/distributions) and CP6
		// (trader-comparison resolution swap) can read from the DB.
		void (async () => {
			try {
				const { startMarketOutcomeJob } = await import(
					"@/bootstrap/jobs/market-outcome.job"
				);
				const { PolymarketClobPublicClient } = await import(
					"@cogni/poly-market-provider/adapters/polymarket"
				);
				const { noopMetrics: noopMetricsForOutcomes } = await import(
					"@cogni/poly-market-provider"
				);
				const outcomeLogger =
					log as unknown as import("@cogni/poly-market-provider").LoggerPort;
				// bug.5086 — reset 50-50 rows an earlier CLOB writer froze as `loser`:
				// one pass now (awaited, <=60s, before the corrected writer's first
				// tick) and a follow-up ~11 min after takeover, once the old leader's
				// in-flight writer is gone. Never throws; the job always starts.
				const { startMarketOutcomeRepairJob } = await import(
					"@/bootstrap/jobs/market-outcome-repair.job"
				);
					const repairStop = await asCaller(
						"market-outcome-repair-job",
						startMarketOutcomeRepairJob,
					)({
					db: serviceDb as unknown as import("drizzle-orm/node-postgres").NodePgDatabase<
						Record<string, unknown>
					>,
					logger: outcomeLogger,
					isCurrent: () => epoch === _jobsEpoch,
				});
				// task.5016 — leadership was lost during the repair.
				if (epoch !== _jobsEpoch) {
					repairStop();
					return;
				}
					const marketOutcomeStop = asCaller(
						"market-outcome-job",
						startMarketOutcomeJob,
					)({
					db: serviceDb as unknown as import("drizzle-orm/node-postgres").NodePgDatabase<
						Record<string, unknown>
					>,
					clobClient: new PolymarketClobPublicClient(),
					logger: outcomeLogger,
					metrics: noopMetricsForOutcomes,
				});
				// task.5016 — leadership was lost while this boot was in flight.
				if (epoch !== _jobsEpoch) {
					repairStop();
					marketOutcomeStop();
					return;
				}
				_marketOutcomeStop = () => {
					repairStop();
					marketOutcomeStop();
				};
			} catch (err: unknown) {
				log.error(
					{
						event: "poly.market-outcome.boot_failed",
						phase: "boot_failed",
						err: err instanceof Error ? err.message : String(err),
					},
					"market outcome job boot failed — continuing without condition-iterating writer",
				);
			}
		})();

		// task.5018 (CP7) — per-asset price-history mirror. Sibling of the
		// trader-observation tick. Polls CLOB `/prices-history` for every asset that
		// appears in `poly_trader_current_positions WHERE active=true` UNION recent
		// fills, two fidelities per asset, every 5 minutes. Closes the
		// PAGE_LOAD_DB_ONLY_EXCEPT_PRICE_HISTORY carve-out from CP5.
		// bug.5172 — price-history writer is gated OFF by default. It ran ungated on
		// every env and OOM-crashlooped prod + preview (full `interval=max` refetch
		// per asset every 5 min). Only boot it where explicitly enabled.
		if (!env.POLY_PRICE_HISTORY_WRITER_ENABLED) {
			log.info(
				{ event: "poly.market-price-history.disabled" },
				"price-history writer disabled (POLY_PRICE_HISTORY_WRITER_ENABLED!=true) — page-load reads serve existing rows",
			);
		} else
			void (async () => {
				try {
					const { startPriceHistoryJob } = await import(
						"@/bootstrap/jobs/price-history.job"
					);
					const { PolymarketClobPublicClient } = await import(
						"@cogni/poly-market-provider/adapters/polymarket"
					);
					const { noopMetrics: noopMetricsForPriceHistory } = await import(
						"@cogni/poly-market-provider"
					);
					const priceHistoryLogger =
						log as unknown as import("@cogni/poly-market-provider").LoggerPort;
						const priceHistoryStop = asCaller(
							"price-history-job",
							startPriceHistoryJob,
						)({
						db: serviceDb as unknown as import("drizzle-orm/node-postgres").NodePgDatabase<
							Record<string, unknown>
						>,
						clobClient: new PolymarketClobPublicClient(),
						logger: priceHistoryLogger,
						metrics: noopMetricsForPriceHistory,
					});
					// task.5016 — leadership was lost while this boot was in flight.
					if (epoch !== _jobsEpoch) {
						priceHistoryStop();
						return;
					}
					_priceHistoryStop = priceHistoryStop;
				} catch (err: unknown) {
					log.error(
						{
							event: "poly.market-price-history.error",
							phase: "boot_failed",
							err: err instanceof Error ? err.message : String(err),
						},
						"price-history job boot failed — continuing without price-history read model",
					);
				}
			})();

		// bug.5017 — top-wallets leaderboard mirror. The Top Wallets card
		// (`GET /api/v1/poly/top-wallets`) reads only `poly_top_wallet_stats`
		// (PAGE_LOAD_DB_ONLY); this every-15-min tick is the sole Polymarket
		// caller for that data. Default ON; the gate exists as an emergency brake.
		// task.1791071253 — preview and candidate-a skip it: their databases share the production
		// VM (bug.5206) and the tick only re-fetches production's leaderboard (~1,600 upserts and
		// ~2-4k Data API calls an hour per lane). Their card serves the rows already stored.
			if (
				!env.POLY_TOP_WALLET_STATS_WRITER_ENABLED ||
				isNonProdLane(env.DEPLOY_ENVIRONMENT)
			) {
			log.info(
				{
					event: "poly.top-wallet-stats.disabled",
					reason: env.POLY_TOP_WALLET_STATS_WRITER_ENABLED
						? "non_prod_lane"
						: "POLY_TOP_WALLET_STATS_WRITER_ENABLED=false",
					lane: env.DEPLOY_ENVIRONMENT ?? "local",
				},
				"top-wallet-stats writer disabled — page-load reads serve existing rows",
			);
		} else
			void (async () => {
				try {
					const { startTopWalletStatsJob } = await import(
						"@/bootstrap/jobs/top-wallet-stats.job"
					);
					const { PolymarketDataApiClient: TopWalletsDataApiClient } =
						await import("@cogni/poly-market-provider/adapters/polymarket");
					const { noopMetrics: noopMetricsForTopWallets } = await import(
						"@cogni/poly-market-provider"
					);
					const topWalletsLogger =
						log as unknown as import("@cogni/poly-market-provider").LoggerPort;
						const topWalletStatsStop = asCaller(
							"top-wallet-stats-job",
							startTopWalletStatsJob,
						)({
						db: serviceDb as unknown as import("drizzle-orm/node-postgres").NodePgDatabase<
							Record<string, unknown>
						>,
						dataApiClient: new TopWalletsDataApiClient(),
						logger: topWalletsLogger,
						metrics: noopMetricsForTopWallets,
					});
					// task.5016 — leadership was lost while this boot was in flight.
					if (epoch !== _jobsEpoch) {
						topWalletStatsStop();
						return;
					}
					_topWalletStatsStop = topWalletStatsStop;
				} catch (err: unknown) {
					log.error(
						{
							event: "poly.top-wallet-stats.boot_failed",
							phase: "boot_failed",
							err: err instanceof Error ? err.message : String(err),
						},
						"top-wallet-stats job boot failed — continuing without leaderboard read model",
					);
				}
			})();

		// story.5031 (S2) — hourly market-delta writer. Walks both wallets' whole public Data API
		// v2 books of every active live copy pair and saves one row per finished market. Runs only
		// on the lanes in MARKET_DELTA_WRITER_LANES (plain config in code, not a secret);
		// independent of the observation switch. Leader only (this seam), service pool only, no
		// HTTP call under a connection.
		if (!isMarketDeltaWriterLane(env.DEPLOY_ENVIRONMENT)) {
			log.info(
				{
					event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
					phase: "skipped",
					reason: "lane_disabled",
					lane: env.DEPLOY_ENVIRONMENT ?? "local",
				},
				"market-delta writer skipped — lane_disabled",
			);
		} else
			void (async () => {
				try {
					const { startMarketDeltaRefreshJob } = await import(
						"@/bootstrap/jobs/market-delta-refresh.job"
					);
					const { PolymarketDataApiClient: MarketDeltaDataApiClient } =
						await import("@cogni/poly-market-provider/adapters/polymarket");
						const marketDeltaStop = asCaller(
							"market-delta-refresh-job",
							startMarketDeltaRefreshJob,
						)({
						db: serviceDb as unknown as import("drizzle-orm/node-postgres").NodePgDatabase<
							Record<string, unknown>
						>,
						dataApiClient: new MarketDeltaDataApiClient(),
						logger:
							log as unknown as import("@cogni/poly-market-provider").LoggerPort,
						// bug.5137: refresh the pairs the registered market-delta KPIs read, whether
						// or not they copy now. One definitions-only Doltgres read per hourly tick
						// (no metric view, observation or history read); assigned later, read at tick time.
						declaredPairs: async () => {
							const { createMarketDeltaDeclaredPairsReader } = await import(
								"@/bootstrap/capabilities/market-delta-calculator"
							);
							return createMarketDeltaDeclaredPairsReader(metricSpecSql)();
						},
					});
					// task.5016 — leadership was lost while this boot was in flight.
					if (epoch !== _jobsEpoch) {
						marketDeltaStop();
						return;
					}
					_marketDeltaRefreshStop = marketDeltaStop;
				} catch (err: unknown) {
					log.error(
						{
							event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
							phase: "boot_failed",
							err: err instanceof Error ? err.message : String(err),
						},
						"market-delta job boot failed — continuing without refreshed market-delta rows",
					);
				}
			})();

		// task.1791071063 — late-settle trading runtime. Leader only. Runs ONLY on a
		// lane with an in-code assignment (LATE_SETTLE_LANE_ASSIGNMENTS); every other
		// lane logs 0 assignments and reads nothing. Places post-only maker bids
		// through the tenant executor (authorizeIntent → venue), ledger first.
		void (async () => {
			const current = () => epoch === _jobsEpoch;
			const skip = (reason: string) =>
				log.info(
					{
						event: EVENT_NAMES.POLY_LATE_SETTLE_JOB,
						phase: "skipped",
						reason,
						assignments: 0,
						lane: env.DEPLOY_ENVIRONMENT ?? "local",
					},
					`late-settle not started — ${reason}`,
				);
			try {
				const job = await import("@/bootstrap/jobs/late-settle.job");
				if (!current()) return;
				const resolved = job.resolveLateSettleLane(env.DEPLOY_ENVIRONMENT);
				if (!resolved.ok) return skip(resolved.reason);
				const revision = env.APP_BUILD_SHA ?? env.COGNI_REPO_SHA;
				if (!revision) return skip("implementation_revision_missing");
				const { billingAccounts } = await import("@cogni/db-schema");
				const { eq } = await import("drizzle-orm");
				const [owner] = await serviceDb
					.select({ ownerUserId: billingAccounts.ownerUserId })
					.from(billingAccounts)
					.where(eq(billingAccounts.id, resolved.billingAccountId))
					.limit(1);
				if (!current()) return;
				if (!owner?.ownerUserId) return skip("assignment_account_missing");
				const { PolymarketSportsResultsClient, PolymarketDataApiClient } =
					await import("@cogni/poly-market-provider/adapters/polymarket");
				const lateSettleDataApi = new PolymarketDataApiClient();
				const tenant = {
					billing_account_id: resolved.billingAccountId,
					created_by_user_id: owner.ownerUserId,
				};
				const tenantLedger = orderLedger.forTenant(tenant);
					const stopLateSettle = asCaller(
						"late-settle-job",
						job.startLateSettleJob,
					)({
					assignment: {
						assignmentId: `late-settle:${resolved.lane}:${resolved.billingAccountId}:v0`,
						billingAccountId: resolved.billingAccountId,
						createdByUserId: owner.ownerUserId,
						config: resolved.config,
					},
					client: new PolymarketSportsResultsClient(),
					ledger: {
						listRows: (targetId, limit) =>
							orderLedger.listRecent({
								billing_account_id: resolved.billingAccountId,
								target_id: targetId,
								limit,
							}),
						claimPending: (input) => tenantLedger.claimPending(input),
						markOrderId: (params) => orderLedger.markOrderId(params),
						markError: (params) => orderLedger.markError(params),
						markCanceled: ({ client_order_id, reason }) =>
							orderLedger.markCanceled({
								client_order_id,
								reason:
									reason === "venue_closed"
										? "late_settle_venue_closed"
										: "late_settle_ineligible",
							}),
						recordDecision: (input) => tenantLedger.recordDecision(input),
					},
					venueFor: async (mode) => {
						const executor =
							await polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
								resolved.billingAccountId,
								mode,
							);
						return {
							placeBuy: (intent) => executor.placeIntent(intent),
							cancelOrder: (orderId) => executor.cancelOrder(orderId),
							getOrder: (orderId) => executor.getOrder(orderId),
							listOpenOrders: () => executor.listOpenOrders(),
						};
					},
					// bug.5129: pre-warm a live game's token metadata on the account's venue.
					warmMarket: async (tokenId) => {
						const venue = await executionVenueResolver(
							resolved.billingAccountId,
						);
						const executor =
							await polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
								resolved.billingAccountId,
								venue,
							);
						await executor.warmMarket?.(tokenId);
					},
					// Our fills on a token at a price since the post: Data API v2
					// /v2/trades for the account's funder (maker fills included).
					fills: async ({ mode, tokenId, price, sinceMs }) => {
						const executor =
							await polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
								resolved.billingAccountId,
								mode,
							);
						const trades = await lateSettleDataApi.listUserTrades(
							executor.funderAddress,
							{
								takerOnly: false,
								sinceTs: Math.floor(sinceMs / 1000),
								limit: 200,
								maxPages: 3,
							},
						);
						// 3 pages x 200 rows: a full read may have missed older trades.
						const capped = trades.length >= 600;
						let shares = 0;
						let usdc = 0;
						for (const t of trades) {
							if (
								t.asset === tokenId &&
								t.side === "BUY" &&
								Math.abs(t.price - price) < 1e-9
							) {
								shares += t.size;
								usdc += t.size * t.price;
							}
						}
						return { shares, usdc, capped };
					},
					logger:
						log as unknown as import("@cogni/poly-market-provider").LoggerPort,
					implementationRevision: revision,
				});
				// task.5016 — leadership was lost while this boot was in flight.
				if (!current()) {
					await stopLateSettle();
					return;
				}
				_lateSettleStop = stopLateSettle;
				// bug.5129: build the account's executor (Privy resolve, SDK client)
				// at boot so the first post after a final does not pay for it.
				void executionVenueResolver(resolved.billingAccountId)
					.then((venue) =>
						polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
							resolved.billingAccountId,
							venue,
						),
					)
					.catch(() => undefined);
			} catch (err: unknown) {
				log.error(
					{
						event: EVENT_NAMES.POLY_LATE_SETTLE_JOB,
						phase: "boot_failed",
						err: err instanceof Error ? err.message : String(err),
					},
					"late-settle boot failed — continuing without it",
				);
			}
		})();

		// task.1791071028 — expire unreferenced Position-gap lineage after 48 hours
		// (bug.5540: the input-snapshot table was 89.5 GB of a 105 GB database). DB
		// only, service pool. Mode is code, not an env switch: candidate-a/preview
		// delete; production runs dry_run until a human approves the logged numbers.
		void (async () => {
			try {
				const { startPositionGapLineageRetentionJob } = await import(
					"@/bootstrap/jobs/position-gap-lineage-retention.job"
				);
				const { retentionModeFor } = await import(
						"@/features/lineage-retention"
				);
					const lineageRetentionStop = asCaller(
						"position-gap-lineage-retention-job",
						startPositionGapLineageRetentionJob,
					)({
					db: serviceDb,
					logger:
						log as unknown as import("@cogni/poly-market-provider").LoggerPort,
					mode: retentionModeFor(env.DEPLOY_ENVIRONMENT),
				});
				// task.5016 — leadership was lost while this boot was in flight.
				if (epoch !== _jobsEpoch) {
					lineageRetentionStop();
					return;
				}
				_positionGapLineageRetentionStop = lineageRetentionStop;
			} catch (err: unknown) {
				log.error(
					{
						event: EVENT_NAMES.POLY_DB_RETENTION_BOOT_FAILED,
						phase: "boot_failed",
						err: err instanceof Error ? err.message : String(err),
					},
					"position-gap lineage retention boot failed — unreferenced lineage is not expiring",
				);
			}
		})();

		// fix/research-route-caching — one-shot boot prewarm of the SWR-cached
		// research aggregates (snapshot/benchmark for the two primary research
		// wallets, target-overlap, trader-comparison). Serialized pLimit(1); no
		// recurring loop. Runs through this jobs seam so only the task.5016 job
		// leader prewarms (the coalesce cache is per-replica — prod is
		// single-replica today, so leader == the serving pod).
		if (!env.POLY_RESEARCH_PREWARM_ENABLED) {
			const reason =
				env.POLY_RESEARCH_PREWARM_DISABLED_REASON ?? "non_prod_default";
			const msg =
				reason === "env_disabled"
					? "research prewarm disabled (POLY_RESEARCH_PREWARM_ENABLED=false) — first research views pay the cold aggregate"
					: "research prewarm disabled by default outside production (set POLY_RESEARCH_PREWARM_ENABLED=true to enable) — first research views pay the cold aggregate";
			log.info({ event: "poly.research-prewarm.disabled", reason }, msg);
		} else
			void (async () => {
				try {
					const { startResearchPrewarm } = await import(
						"@/bootstrap/jobs/research-prewarm.job"
					);
					const prewarmLogger =
						log as unknown as import("@cogni/poly-market-provider").LoggerPort;
						const researchPrewarmStop = asCaller(
							"research-prewarm",
							startResearchPrewarm,
						)({
						db: serviceDb as unknown as import("drizzle-orm/node-postgres").NodePgDatabase<
							Record<string, unknown>
						>,
						logger: prewarmLogger,
					});
					// task.5016 — leadership was lost while this boot was in flight.
					if (epoch !== _jobsEpoch) {
						researchPrewarmStop();
						return;
					}
					_researchPrewarmStop = researchPrewarmStop;
				} catch (err: unknown) {
					log.error(
						{
							event: "poly.research-prewarm.boot_failed",
							phase: "boot_failed",
							err: err instanceof Error ? err.message : String(err),
						},
						"research prewarm boot failed — first research views pay the cold aggregate",
					);
				}
			})();

		// task.research-rollup-read-models — boot walker draining historical
		// `poly_trader_fills` into `poly_trader_fill_rollups_daily`, with a
		// bounded exponential-backoff retry on a failed run (boot-window failures
		// like bug.5293/bug.5314 no longer forfeit the backfill until next deploy).
		// Resumable at the per-wallet watermark; a caught-up run is one bounded
		// probe per wallet. Steady-state freshness is owned by the observation
		// tick's per-wallet accumulate (ROLLUPS_FOLLOW_FILLS), so this job only
		// matters for the initial drain and after long tick outages. DB-only.
		if (!env.POLY_FILL_ROLLUP_BACKFILL_ENABLED) {
			log.info(
				{ event: "poly.fill_rollup.backfill_disabled" },
				"fill-rollup backfill disabled (POLY_FILL_ROLLUP_BACKFILL_ENABLED=false) — rollup readers serve the live tail for unrolled history",
			);
		} else
			void (async () => {
				try {
					const { startFillRollupBackfill } = await import(
						"@/bootstrap/jobs/fill-rollup-backfill.job"
					);
					const backfillLogger =
						log as unknown as import("@cogni/poly-market-provider").LoggerPort;
						const fillRollupBackfillStop = asCaller(
							"fill-rollup-backfill",
							startFillRollupBackfill,
						)({
						db: serviceDb as unknown as import("drizzle-orm/node-postgres").NodePgDatabase<
							Record<string, unknown>
						>,
						logger: backfillLogger,
						// fix/backfill-retry-backoff — re-checked before every retry
						// attempt: env gate still on AND this pod still holds the
						// task.5016 jobs epoch (the elector may have demoted us during
						// the backoff window; stopJobs() also aborts the loop directly).
						shouldRetry: () =>
							env.POLY_FILL_ROLLUP_BACKFILL_ENABLED && epoch === _jobsEpoch,
					});
					// task.5016 — leadership was lost while this boot was in flight.
					if (epoch !== _jobsEpoch) {
						fillRollupBackfillStop();
						return;
					}
					_fillRollupBackfillStop = fillRollupBackfillStop;
				} catch (err: unknown) {
					log.error(
						{
							event: "poly.fill_rollup.backfill_boot_failed",
							err: err instanceof Error ? err.message : String(err),
						},
						"fill-rollup backfill boot failed — resumable on next boot; readers serve the live tail",
					);
				}
			})();

		// task.1791071044 — Stage A service-role backfill for pnl_condition_digest.
		void (async () => {
			try {
				const { startPnlDigestBackfill } = await import(
					"@/bootstrap/jobs/pnl-condition-digest-backfill.job"
				);
					const pnlDigestStop = asCaller(
						"pnl-digest-backfill",
						startPnlDigestBackfill,
					)({
					db: serviceDb as unknown as import("@/features/wallet-analysis/server/pnl-condition-digest-backfill").PnlDigestBackfillDb,
					logger:
						log as unknown as import("@cogni/poly-market-provider").LoggerPort,
					shouldRetry: () => epoch === _jobsEpoch,
				});
				if (epoch !== _jobsEpoch) {
					pnlDigestStop();
					return;
				}
				_pnlDigestBackfillStop = pnlDigestStop;
			} catch (err: unknown) {
				log.error(
					{
						event: "poly.pnl_digest.backfill_failed",
						err: err instanceof Error ? err.message : String(err),
					},
					"pnl_condition_digest backfill boot failed — resumable on next leader boot",
				);
			}
		})();

		// bug.5162 — leader-only self-healing live fill fee provenance reconciler.
		void (async () => {
			try {
				const { startFillFeeProvenanceReconciler } = await import(
					"@/bootstrap/jobs/fill-fee-provenance-reconciler.job"
				);
					const provenanceStop = asCaller(
						"fill-fee-provenance-reconciler",
						startFillFeeProvenanceReconciler,
					)({
					ledger: orderLedger,
					getOrdersTradesForTenant: async (
						billingAccountId,
						orderIds,
						query,
					) => {
						const executor =
							await polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
								billingAccountId,
								"live",
							);
						if (!executor.getOrdersFillsFromTrades) {
							throw new Error("order_trades_unavailable");
						}
						return executor.getOrdersFillsFromTrades(orderIds, query);
					},
					getOrderFillsFromTradesForTenant: async (
						billingAccountId,
						orderId,
						query,
					) => {
						const executor =
							await polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
								billingAccountId,
								"live",
							);
						if (!executor.getOrderFillsFromTrades) {
							throw new Error("order_trades_unavailable");
						}
						return executor.getOrderFillsFromTrades(orderId, query);
					},
					getOrderForTenant: async (billingAccountId, orderId) => {
						const executor =
							await polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
								billingAccountId,
								"live",
							);
						return executor.getOrder(orderId);
					},
					logger:
						log as unknown as import("@cogni/poly-market-provider").LoggerPort,
					shouldContinue: () => epoch === _jobsEpoch,
				});
				if (epoch !== _jobsEpoch) {
					provenanceStop();
					return;
				}
				_feeProvenanceReconcilerStop = provenanceStop;
			} catch (err: unknown) {
				const { err_class, err_code } = safeErrorDimensions(err);
				log.error(
					{
						event: EVENT_NAMES.POLY_FEE_PROVENANCE_RECONCILE_ERROR,
						errorCode: "fee_provenance_reconciler_boot_failed",
						err_class,
						err_code,
					},
					"fee provenance reconciler boot failed",
				);
			}
		})();

		// task.1791071195 — hourly read-only report of the order reconciler's
		// unresolved-orders read: status mix, plan of the exact statement, predicate
		// count, one code per step. Service pool, three short transactions.
		void (async () => {
			try {
				const { startFillsUnresolvedReportJob } = await import(
					"@/bootstrap/jobs/fills-unresolved-report.job"
				);
					const fillsReportStop = asCaller(
						"fills-unresolved-report-job",
						startFillsUnresolvedReportJob,
					)({
					db: {
						builder: serviceDb,
						transaction: (
							fn: (
								tx: import("@/adapters/server/db/fills-unresolved-report").FillsReportTx,
							) => Promise<unknown>,
						) =>
							serviceDb.transaction((tx) =>
									fn(
										tx as unknown as import("@/adapters/server/db/fills-unresolved-report").FillsReportTx,
									),
							),
					} as unknown as import("@/adapters/server/db/fills-unresolved-report").FillsReportDb,
					logger:
						log as unknown as import("@cogni/poly-market-provider").LoggerPort,
					deployEnvironment: env.DEPLOY_ENVIRONMENT,
				});
				// task.5016 — leadership was lost while this boot was in flight.
				if (epoch !== _jobsEpoch) {
					fillsReportStop();
					return;
				}
				_fillsUnresolvedReportStop = fillsReportStop;
			} catch (err: unknown) {
				log.error(
					{
						event: "poly.fills_unresolved.boot_failed",
						err: err instanceof Error ? err.message : String(err),
					},
					"fills unresolved report boot failed",
				);
			}
		})();

		// task.1791071027 — Poly publishes its own database storage telemetry. The
		// operator cannot read node databases, so the job leader samples the Postgres
		// catalog every 10 minutes (service pool, one brief read-only transaction,
		// statement_timeout 5s) and sets poly_db_* gauges. No env gate: it is cheap,
		// catalog-only, and the first storage alert must not depend on a switch.
		void (async () => {
			try {
				const { startDbStorageTelemetryJob } = await import(
					"@/bootstrap/jobs/db-storage-telemetry.job"
				);
					const dbStorageStop = asCaller(
						"db-storage-telemetry-job",
						startDbStorageTelemetryJob,
					)({
					// Service pool, not the service-read pool: that one is reserved for
					// research reads (poly-db-storage-telemetry).
					db: serviceDb as unknown as import("@/adapters/server/db/storage-telemetry").StorageDb,
					logger:
						log as unknown as import("@cogni/poly-market-provider").LoggerPort,
				});
				// task.5016 — leadership was lost while this boot was in flight.
				if (epoch !== _jobsEpoch) {
					dbStorageStop();
					return;
				}
				_dbStorageTelemetryStop = dbStorageStop;
			} catch (err: unknown) {
				log.error(
					{
						event: "poly.db_storage.boot_failed",
						err: err instanceof Error ? err.message : String(err),
					},
					"db storage telemetry boot failed — continuing without storage gauges",
				);
			}
		})();

		// task.1791071317 — Leader-only backtest run reconciler, one-time seed from
		// listRuns(50), and 90-day bounded retention on poly_backtest_runs.
		void (async () => {
			try {
				const [
					{ startBacktestReconcilerJob },
					{
						getSharedSandboxBacktestCapability,
						getSharedSandboxResearchCapability,
					},
				] = await Promise.all([
					import("@/bootstrap/jobs/backtest-reconciler.job"),
					import("@/bootstrap/backtest-runtime"),
				]);
				const backtestReconcilerStop = asCaller(
					"backtest-reconciler-job",
					startBacktestReconcilerJob,
				)({
					sql: serviceDb.$client,
					environment: env.DEPLOY_ENVIRONMENT ?? "unknown",
					capability: getSharedSandboxBacktestCapability,
					capabilityPersistsStatus: true,
					researchCapability: getSharedSandboxResearchCapability,
					logger:
						log as unknown as import("@cogni/poly-market-provider").LoggerPort,
				});
				if (epoch !== _jobsEpoch) {
					backtestReconcilerStop();
					return;
				}
				_backtestReconcilerStop = backtestReconcilerStop;
			} catch (err: unknown) {
				log.error(
					{
						event: "poly.backtest.reconciler_boot_failed",
						err: err instanceof Error ? err.message : String(err),
					},
					"backtest reconciler boot failed — continuing without backtest reconciliation",
				);
			}
		})();

		// task.1791071340 — Leader-only daily Liquidity Rewards payout sync
		// (`poly_wallet_rewards_payouts` + `poly_wallet_rewards_sync_state`).
		// Public Data API v2 only, `kind = 'privy_live'` wallets + 7d revoked tail.
		void (async () => {
			try {
				const { startWalletRewardsSyncJob } = await import(
					"@/bootstrap/jobs/wallet-rewards-sync.job"
				);
				const rewardsSyncStop = asCaller(
					"wallet-rewards-sync-job",
					startWalletRewardsSyncJob,
				)({
					sql: serviceDb.$client,
					logger:
						log as unknown as import("@cogni/poly-market-provider").LoggerPort,
				});
				if (epoch !== _jobsEpoch) {
					rewardsSyncStop();
					return;
				}
				_walletRewardsSyncStop = rewardsSyncStop;
			} catch (err: unknown) {
				log.error(
					{
						event: "poly.wallet_rewards_sync.boot_failed",
						err: err instanceof Error ? err.message : String(err),
					},
					"wallet rewards sync boot failed — continuing without rewards sync",
				);
			}
		})();

		// task.1791071201 — decision-retention dry run: once an hour the leader logs the
		// last 24 h of poly_copy_trade_decisions by algorithm and outcome (stored bytes) and
		// the maker skipped rows a delete would remove. Read-only, service pool, 5 s timeout;
		// it deletes nothing, in every environment (poly-storage-retention).
		void (async () => {
			try {
				const { startDecisionsRetentionReportJob } = await import(
					"@/bootstrap/jobs/decisions-retention-report.job"
				);
					const decisionsReportStop = asCaller(
						"decisions-retention-report-job",
						startDecisionsRetentionReportJob,
					)({
					db: serviceDb as unknown as import("@/adapters/server/db/decisions-retention-report").DecisionsReportDb,
					logger:
						log as unknown as import("@cogni/poly-market-provider").LoggerPort,
					deployEnvironment: env.DEPLOY_ENVIRONMENT,
				});
				// task.5016 — leadership was lost while this boot was in flight.
				if (epoch !== _jobsEpoch) {
					decisionsReportStop();
					return;
				}
				_decisionsRetentionReportStop = decisionsReportStop;
			} catch (err: unknown) {
				log.error(
					{
						event: EVENT_NAMES.POLY_DB_RETENTION_BOOT_FAILED,
						phase: "decisions_report_boot_failed",
						err: err instanceof Error ? err.message : String(err),
					},
					"decisions retention report boot failed — continuing without the dry-run report",
				);
			}
		})();

		// task.1791071152 — the production twin follower: every 60 s the leader reads the named
		// source's public stamp, keeps the named paper twin on its policy as node-ai, and
		// journals match/skew. Only environments with a named twin start it (never production).
		const twinFollowBinding = twinFollowBindingFor(env.DEPLOY_ENVIRONMENT);
		if (twinFollowBinding && env.DEPLOY_ENVIRONMENT) {
			const twinEnvironment = env.DEPLOY_ENVIRONMENT;
			void (async () => {
				try {
					const { startMakerTwinFollowJob } = await import(
						"@/bootstrap/jobs/maker-twin-follow.job"
					);
					const reads = createNodeAiMakerReads({
						db: getAppDb,
						log,
						environment: twinEnvironment,
						buildSha: env.APP_BUILD_SHA ?? env.COGNI_REPO_SHA,
						resolveVenue: (id) => executionVenueResolver(id),
					});
						const twinApplyHandler =
							createAlgorithmApplyHandler(twinEnvironment);
						const twinFollowStop = asCaller(
							"maker-twin-follow-job",
							startMakerTwinFollowJob,
						)({
						binding: twinFollowBinding,
						environment: twinEnvironment,
						fetchStamp: () => fetchTwinStamp(twinFollowBinding.sourceUrl),
						readTwin: (id) => reads.readSide(id, "poly.maker_twin.follow"),
						readLastCommand: reads.readLastCommand,
						apply: async ({ step, policy }) => {
							const base = {
								billing_account_id: twinFollowBinding.twinBillingAccountId,
								algorithm_id: twinFollowBinding.algorithmId,
								expected_revision: step.expectedRevision,
								idempotency_key: step.idempotencyKey,
							};
							const outcome = await executeAccountWrite({
								db: getAppDb(),
								ctx: {
									log,
									reqId: crypto.randomUUID(),
									traceId: crypto.randomUUID(),
									routeId: "poly.maker_twin.follow",
									clock: { now: () => new Date().toISOString() },
								},
								operation: polyAccountWriteAlgorithmsOperation,
								principalId: NODE_AI_PRINCIPAL_ID,
								rawInput:
									step.action === "configure"
										? { ...base, action: "configure", config: policy }
										: { ...base, action: step.action },
								eventName: EVENT_NAMES.POLY_ACCOUNT_ALGORITHMS_APPLY_COMPLETE,
								handler: twinApplyHandler,
							});
							if (outcome.status === "ok")
								return { status: "ok", revision: outcome.data.revision };
							return {
								status: "refused",
								code:
									outcome.status === "conflict" ||
									outcome.status === "invalid_input"
										? outcome.code
										: outcome.status,
							};
						},
						journal: createTwinJournalWriter({ db: () => serviceDb }),
						logger:
							log as unknown as import("@cogni/poly-market-provider").LoggerPort,
					});
					// task.5016 — leadership was lost while this boot was in flight.
					if (epoch !== _jobsEpoch) {
						twinFollowStop();
						return;
					}
					_makerTwinFollowStop = twinFollowStop;
				} catch (err: unknown) {
					log.error(
						{
							event: "poly.maker_twin.follow_boot_failed",
							err: err instanceof Error ? err.message : String(err),
						},
						"twin follow boot failed — continuing without the twin follower",
					);
				}
			})();
		}

		// task.0388 + task.0412 — event-driven redeem pipeline. Replaces the
		// deleted `runRedeemSweep` polling loop. One pipeline per active
		// `poly_wallet_connections` row at boot (multi-tenant fan-out); skipped
		// when the trader-wallet adapter is unconfigured. Fire-and-forget like
		// the mirror loop above; the per-tenant map is read via a getter on the
		// container so routes pick up entries once boot completes.
		if (env.POLYGON_RPC_URL) {
			const polygonRpcUrl = env.POLYGON_RPC_URL;
			void (async () => {
				try {
					const walletPort = getPolyTraderWalletAdapter(log);
					const { startRedeemPipelines } = await import("./redeem-pipeline");
						const map = await asCaller(
							"redeem-pipelines",
							startRedeemPipelines,
						)({
						serviceDb,
						orderLedger,
						walletPort,
						polygonRpcUrl,
						log,
					});
					// task.5016 — leadership was lost while this boot was in flight.
					if (epoch !== _jobsEpoch) {
						for (const handles of map.values()) {
							try {
								handles.stop();
							} catch {
								// Best-effort.
							}
						}
						return;
					}
					for (const [accountId, handles] of map) {
						redeemPipelines.set(accountId, handles);
					}
				} catch (err) {
					if (err instanceof WalletAdapterUnconfiguredError) {
						log.info(
							{ missing: err.message },
							"redeem pipeline not started (PRIVY_USER_WALLETS_* or POLY_WALLET_AEAD_* missing)",
						);
					} else {
						log.error(
							{ err: err instanceof Error ? err.message : String(err) },
							"redeem pipeline boot failed — continuing without autonomous redeems",
						);
					}
				}
			})();
		}

		// task.1791071379 — CTF + pm_v2 matched-share merge recycling controlled
		// dynamically per account via poly_account_settlement_controls (default off).
		if (env.POLYGON_RPC_URL) {
			const polygonRpcUrl = env.POLYGON_RPC_URL;
			void (async () => {
				try {
					const walletPort = getPolyTraderWalletAdapter(log);
					const { startMergePipelines } = await import("./merge-pipeline");
					const map = await asCaller(
						"merge-pipelines",
						startMergePipelines,
					)({
						serviceDb,
						walletPort,
						polygonRpcUrl,
						environment: env.DEPLOY_ENVIRONMENT,
						log,
					});
					if (epoch !== _jobsEpoch) {
						for (const handles of map.values()) {
							try {
								handles.stop();
							} catch {
								// Best-effort.
							}
						}
						return;
					}
					for (const [accountId, handles] of map) {
						mergePipelines.set(accountId, handles);
					}
				} catch (err) {
					if (err instanceof WalletAdapterUnconfiguredError) {
						log.info(
							{ missing: err.message },
							"merge pipeline not started (PRIVY_USER_WALLETS_* or POLY_WALLET_AEAD_* missing)",
						);
					} else {
						log.error(
							{ err: err instanceof Error ? err.message : String(err) },
							"merge pipeline boot failed — continuing without autonomous merges",
						);
					}
				}
			})();
		}
		// task.1791071054 / task.1791071091 — DB-driven, default-disabled
		// market-maker control runtime. Leader only. Starts unconditionally so
		// disabled accounts and legacy orders can always confirm STOPPED; quoting
		// requires an enabled, schema-valid poly_algorithm_controls row, an active
		// account wallet connection, Polygon WSS, and a build SHA.
		void (async () => {
			const current = () => epoch === _jobsEpoch;
			const skip = (lane: string, reason: string) =>
				log.info(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "skipped",
						reason,
						lane,
					},
					`market-maker quote session not started — ${reason}`,
				);
			try {
				if (!current() || !env.DEPLOY_ENVIRONMENT) return;
				const deployEnvironment = env.DEPLOY_ENVIRONMENT;
				const [
					{ startMakerControlRuntime },
					{ createMakerControlStore },
					{ pruneExpiredMakerState },
					{ makerEntryWriter, readMakerEntries },
					{ MarketMakerControlPolicySchema },
				] = await Promise.all([
					import("@/features/algorithms/market-maker/runtime"),
					import("@/features/algorithms/market-maker/runtime"),
					import("@/adapters/server/maker-runtime-retention"),
					import("@/adapters/server/maker-entry"),
					import("@cogni/poly-node-contracts"),
				]);
				if (!current()) return;
				const controlStore = createMakerControlStore(
					serviceDb,
					getServiceReadDb(),
					{
						// bug.5293: the 1 s control poll runs on the leader session,
						// never queued behind maker session reads on service_read.
						leaderSession: () => _jobLeaderSession?.() ?? null,
						emit: (fields, message) => log.info(fields, message),
					},
				);
				const experimentExecution = getPaperVenue().experiments;
					const controlRuntime = asCaller(
						"maker-control-runtime",
						startMakerControlRuntime,
					)({
					environment: deployEnvironment,
					leaderEpoch: epoch,
					buildSha: env.APP_BUILD_SHA ?? env.COGNI_REPO_SHA,
					current,
					emit: (fields, message) => log.info(fields, message),
					store: controlStore,
					pruneExpired: (active) =>
						pruneExpiredMakerState(serviceDb, deployEnvironment, active),
					...(experimentExecution
						? {
								checkControls: (
									controls: import("@/features/algorithms/market-maker/runtime").MakerRuntimeControl[],
								) => experimentExecution.checkControls(controls),
							}
						: {}),
					ledger: orderLedger,
					readVenue: async (account) =>
						(
							await import("@/bootstrap/poly-venue-open-orders")
						).readVenueOpenOrders(account),
					resolveVenue: (account) =>
						executionVenueResolver(account).catch(() => null),
					executor: (account, venue) =>
						polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
							account,
							venue,
						),
				});
				_marketMakerQuoteStops.push(() => controlRuntime.stop("handover"));
				const polygonWssUrl =
					env.POLYGON_RPC_WSS_URL ??
					env.POLYGON_RPC_URL?.replace(/^http(s?):\/\//, "ws$1://");
				if (!polygonWssUrl) {
					skip(deployEnvironment, "chain_source_disabled");
					return;
				}
				const revision = env.APP_BUILD_SHA ?? env.COGNI_REPO_SHA;
				if (!revision) {
					skip(deployEnvironment, "implementation_revision_missing");
					return;
				}
				const [
					quoteJob,
					digest,
					feedModule,
					laneModule,
					gammaModule,
					universeModule,
					sourcesModule,
					paperModule,
					guardModule,
					cancelTelemetryModule,
					metadataModule,
					rewardsSelectorsModule,
					rewardsScannerModule,
					rewardsUniverseModule,
					restBookTopModule,
					metarFeedModule,
					metarParserModule,
					ledgerTypesModule,
					rewardsIncomeModule,
				] = await Promise.all([
					import("@/bootstrap/jobs/market-maker-quote.job"),
					import("@/features/algorithms/market-maker/runtime"),
					import("@/features/algorithms/market-maker/runtime"),
					import("@/features/algorithms/market-maker/runtime"),
					import("@/adapters/server/market-data/gamma-live-game"),
					import("@/adapters/server/market-data/sports-universe-source"),
					import("@/bootstrap/jobs/market-maker-sources"),
					import("@/features/paper-accounts"),
					import("@/features/assignment-guards"),
					import("@/features/algorithms/market-maker/runtime"),
					import(
						"@/features/wallet-analysis/server/poly-market-metadata-service"
					),
					import("@/features/algorithms/selectors"),
					import("@/bootstrap/rewards-scanner"),
					import("@/adapters/server/market-data/rewards-universe-source"),
					import("@/bootstrap/jobs/rest-book-top"),
					import("@/adapters/server/market-data/metar-weather-feed"),
					import("@/adapters/server/market-data/metar-weather-parser"),
					import("@/features/trading/order-ledger.types"),
					import("@/bootstrap/assignment-rewards-income"),
				]);
				if (!current()) return;
				// task.1791071173 — ONE Gamma client and ONE sports-universe source
				// per process: every lane's universe read shares one covering keyset
				// read per 30 s instead of rereading ~70 pages each per minute.
				const gamma = processSingleton(
					GAMMA_LIVE_GAME_CLIENT_KEY,
					() =>
						new gammaModule.GammaLiveGameClient({
							onLifecycleFeedProbeError: ({
								seriesSlug,
								reason,
								status,
								errorCount,
							}) => {
								log.warn(
									{
										component: "gamma-live-game",
										series_slug: seriesSlug,
										reason,
										status,
										error_count: errorCount,
									},
									"gamma lifecycle feed probe failed",
								);
							},
						}),
				);
				const sportsUniverse = processSingleton(
					SPORTS_UNIVERSE_SOURCE_KEY,
					() =>
						universeModule.createSportsUniverseSource({
							client: gamma,
							logger:
								log as unknown as import("@/adapters/server/market-data/sports-universe-source").SportsUniverseSourceLogger,
						}),
				);
				// bug.5289 — ONE marks store per process: every lane's per-game poll
				// leaves its row here, so the guard asks Gamma only for the rest.
				const riskMarks = processSingleton(MAKER_RISK_MARKS_KEY, () =>
					createMakerRiskMarks({
						freshForMs: laneModule.marketMakerGameGapLimitMs({
							missedPollsHeld: 0,
						}),
						isFinal: guardModule.isFinalMark,
					}),
				);
				const gammaMetadata = metadataModule.createGammaMetadataRecorder({
					db: serviceDb as unknown as Parameters<
						typeof metadataModule.createGammaMetadataRecorder
					>[0]["db"],
					logger: log as unknown as Parameters<
						typeof metadataModule.createGammaMetadataRecorder
					>[0]["logger"],
				});
				const rawCancelTelemetryStore =
					cancelTelemetryModule.createMakerQuantTelemetryStore(serviceDb);
				const cancelAggregator = asCaller(
					"maker-cancel-telemetry",
					cancelTelemetryModule.createMakerCancelTelemetryAggregator,
				)({
					environment: deployEnvironment,
					buildSha: revision,
					store: {
						upsertCancelTelemetry: asCaller(
							"maker-cancel-telemetry",
							rawCancelTelemetryStore.upsertCancelTelemetry,
						),
						refreshCancelObservedAt: asCaller(
							"maker-cancel-telemetry",
							rawCancelTelemetryStore.refreshCancelObservedAt,
						),
					},
					onError: (err) => {
							log.warn(
								{
									err: err instanceof Error ? err.message : String(err),
									event: EVENT_NAMES.POLY_MAKER_QUANT_TELEMETRY_FLUSH_FAILED,
								},
								"maker cancel telemetry flush failed",
							);
						},
					});
				_marketMakerQuoteStops.push(() => cancelAggregator.stop());
				// task.1791071406: register the shared Kalshi externalFair singleton stop
				// strictly once per startBackgroundJobs lifecycle (never in per-lane stopLane
				// or boot catch, so sibling v3 lanes stay alive).
				let kalshiFairFeedRegistered = false;
				let binanceDeribitFairFeedRegistered = false;
				const toExternalFairMarketInfo = (
					market:
						| import("@/features/algorithms/market-maker/runtime").MarketMakerGameMarket
						| null
						| undefined,
				):
					| import("@/features/algorithms/market-maker/runtime").MarketMakerExternalFairMarketInfo
					| null => {
					if (market?.tokens?.length !== 2) {
						return null;
					}
					const t0 = market.tokens[0];
					const t1 = market.tokens[1];
					if (!t0 || !t1) return null;
					const startedAt = market.state?.startedAt;
					const parsedStart = startedAt ? Date.parse(startedAt) : Number.NaN;
					return {
						conditionId: market.conditionId,
						eventSlug: market.eventSlug,
						marketSlug: market.marketSlug ?? null,
						seriesSlug: market.seriesSlug ?? null,
						eventTitle: market.eventTitle ?? null,
						marketTitle: market.marketTitle ?? market.question ?? null,
						sportsMarketType: market.sportsMarketType,
						outcomes: [t0.outcome, t1.outcome],
						gameStartMs: Number.isFinite(parsedStart) ? parsedStart : null,
						endDate: market.endDate ?? null,
					};
				};
				const bootLane = async (
					control: import("@/features/algorithms/market-maker/runtime").MakerRuntimeControl,
				): Promise<
					| import("@/features/algorithms/market-maker/runtime").MakerObserverHandle
					| undefined
				> => {
					const laneLabel = `${deployEnvironment}:r${control.revision}`;
					let sources: { close(): Promise<void> } | null = null;
					let metarFeed: import("@/adapters/server/market-data/metar-weather-feed").MetarWeatherFeed | null =
						null;
					try {
						const parsedPolicy = MarketMakerControlPolicySchema.safeParse(
							control.config,
						);
						if (!parsedPolicy.success) {
							skip(laneLabel, "config_invalid");
							return;
						}
						const policy = parsedPolicy.data;
						// task.1791071176: a version this build does not ship is refused.
						if (
							policy.market.kind === "ranked_universe" &&
							!resolveMarketRankerVersion(policy.market.version)
						) {
							skip(laneLabel, "config_invalid");
							return;
						}
						if (
							policy.market.kind === "rewards_ranked_universe" &&
							!rewardsSelectorsModule.resolveRewardsRankerVersion(
								policy.market.version,
							)
						) {
							skip(laneLabel, "config_invalid");
							return;
						}
						const { billingAccountId } = control;
						const laneVenue = await executionVenueResolver(
							billingAccountId,
						).catch(() => null);
						if (!current()) return;
						if (!laneVenue) {
							skip(laneLabel, "assignment_connection_missing");
							return;
						}
						const entryConfig = quoteJob.resolveMarketMakerEntryConfig(
							policy.config,
							policy.market,
							policy.maxMarkets,
							laneVenue,
						);
						if (!entryConfig) {
							skip(laneLabel, "invalid_entry_config");
							return;
						}
						const resolvedLane: import("@/features/algorithms/market-maker/runtime").ResolvedMarketMakerLane =
							{
								lane: laneLabel,
								billingAccountId,
								venue: laneVenue,
								market: policy.market,
								config: entryConfig,
								maxMarkets: policy.maxMarkets,
							};
						// story.5046 — the assignment's loss and open-cost limits, owned
						// outside the algorithm: the policy's `risk` plus its risk start.
						const guardLimits: import("@/features/assignment-guards").AssignmentGuardLimits =
							{
								...policy.risk,
								startMs: control.riskStart.getTime(),
							};
						const createdByUserId =
							await paperModule.createPaperTenantUserResolver({
								db: serviceDb as unknown as Parameters<
									typeof paperModule.createPaperTenantUserResolver
								>[0]["db"],
								kind:
									laneVenue === "live"
										? paperModule.LIVE_CONNECTION_KIND
										: "paper",
							})(billingAccountId);
						if (!current()) return;
						if (!createdByUserId) {
							skip(resolvedLane.lane, "assignment_connection_missing");
							return;
						}
						const providerLog =
							log as unknown as import("@cogni/poly-market-provider").LoggerPort;
						const marketSources = sourcesModule.createMarketMakerSources(
							providerLog,
							laneVenue,
							resolvedLane.lane,
						);
						if (!marketSources) {
							skip(resolvedLane.lane, "facts_feed_unavailable");
							return;
						}
						sources = marketSources;
						const executor =
							await polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
								billingAccountId,
								laneVenue,
							);
						if (!current()) {
							await marketSources.close();
							return;
						}
						const readGammaMarket = async (
							conditionId: string,
							onJoin?: () => void,
						) => {
							const requestedAtMs = Date.now();
							const market = await gamma.readMarket(conditionId, onJoin);
							riskMarks.recordFed(conditionId, market, requestedAtMs);
							if (market) await gammaMetadata.record([market]);
							return market;
						};
						const policyPlannerDigest = digest.plannerDigestForPolicy(
							(control.config as { config?: unknown } | null)?.config ??
								control.config,
						);
						const scope = laneModule.makerEntryScope(
							control,
							laneVenue,
							policyPlannerDigest,
						);
						// bug.5306: every On boot restores the games admitted since the last
						// enable; a fresh enable has no row at or above its own revision.
						const restoreEntries = control.desiredEnabled
							? await readMakerEntries(
									getServiceReadDb(),
									scope,
									control.revision,
									control.enabledRevision ?? null,
								)
							: [];
						if (!current()) {
							await marketSources.close();
							return;
						}
						const isRewardsUniverse =
							resolvedLane.market.kind === "rewards_ranked_universe";
						const isV3Engine =
							(policy.config as { engineVersion?: unknown }).engineVersion ===
							"v3";
						let kalshiFairFeed:
							| import("@/adapters/server/market-data/kalshi-fair-value-feed").KalshiFairValueFeed
							| null = null;
						let externalFairPort:
							| import("@/features/algorithms/market-maker/runtime").MarketMakerExternalFairPort
							| null = null;
						if (isV3Engine && !isRewardsUniverse) {
							const kalshiFairFeedModule = await import(
								"@/adapters/server/market-data/kalshi-fair-value-feed"
							);
							if (!current()) {
								await marketSources.close();
								return;
							}
							kalshiFairFeed = processSingleton(
								POLY_KALSHI_FAIR_VALUE_FEED_KEY,
								() => {
									const env = serverEnv();
									return kalshiFairFeedModule.createKalshiFairValueFeed({
										apiKey: env.KALSHI_API_KEY,
										apiSecret: env.KALSHI_API_SECRET,
										logger: providerLog,
										stateEventName: EVENT_NAMES.POLY_KALSHI_STREAM_STATE,
										resolveMarket: async (conditionId) =>
											toExternalFairMarketInfo(
												await readGammaMarket(conditionId).catch(() => null),
											),
									});
								},
							);
							if (!kalshiFairFeedRegistered) {
								kalshiFairFeedRegistered = true;
								_marketMakerQuoteStops.push(async () => {
									kalshiFairFeed?.close();
									clearProcessSingleton(POLY_KALSHI_FAIR_VALUE_FEED_KEY);
								});
							}
							externalFairPort = kalshiFairFeed;
							const rawCryptoFair = (
								serverEnv().POLY_BINANCE_DERIBIT_FAIR_FEED_ENABLED ?? ""
							)
								.trim()
								.toLowerCase();
							const cryptoFairEnabled =
								rawCryptoFair === "1" || rawCryptoFair === "true";
							if (cryptoFairEnabled) {
								const rawCryptoFairMode = (
									serverEnv().POLY_BINANCE_DERIBIT_FAIR_FEED_MODE ?? ""
								)
									.trim()
									.toLowerCase();
								const cryptoFairMode:
									| "bs_iv"
									| "rv_svi_total_var_ensemble"
									| null =
									rawCryptoFairMode === "" || rawCryptoFairMode === "bs_iv"
										? "bs_iv"
										: rawCryptoFairMode === "rv_svi_total_var_ensemble"
											? "rv_svi_total_var_ensemble"
											: null;
								if (cryptoFairMode === null) {
									providerLog.warn(
										{
											event: EVENT_NAMES.POLY_CRYPTO_FAIR_FEED_STATE,
											state: "disabled",
											symbol_count: 0,
											reconnect_attempt: 0,
											error_code: "invalid_pricing_mode",
										},
										"unrecognized POLY_BINANCE_DERIBIT_FAIR_FEED_MODE; crypto fair feed disabled",
									);
								} else {
									const cryptoFairFeedModule = await import(
										"@/adapters/server/market-data/binance-deribit-fair-value-feed"
									);
									const ensembleEvaluator =
										cryptoFairMode === "rv_svi_total_var_ensemble"
											? (
													await import("@/features/fair-value")
												).createCryptoRvSviEnsembleEvaluator()
											: undefined;
									if (!current()) {
										await marketSources.close();
										return;
									}
									const binanceDeribitFairFeed = processSingleton(
										POLY_BINANCE_DERIBIT_FAIR_VALUE_FEED_KEY,
										() =>
											cryptoFairFeedModule.createBinanceDeribitFairValueFeed({
												enabled: true,
												pricingMode: cryptoFairMode,
												ensembleEvaluator,
												logger: providerLog,
												stateEventName: EVENT_NAMES.POLY_CRYPTO_FAIR_FEED_STATE,
												resolveMarket: async (conditionId) =>
													toExternalFairMarketInfo(
														await readGammaMarket(conditionId).catch(
															() => null,
														),
													),
											}),
									);
									if (!binanceDeribitFairFeedRegistered) {
										binanceDeribitFairFeedRegistered = true;
										_marketMakerQuoteStops.push(async () => {
											binanceDeribitFairFeed.close();
											clearProcessSingleton(
												POLY_BINANCE_DERIBIT_FAIR_VALUE_FEED_KEY,
											);
										});
									}
									externalFairPort =
										cryptoFairFeedModule.composeExternalFairPorts([
											kalshiFairFeed,
											binanceDeribitFairFeed,
										]);
								}
							}
						}
						metarFeed = isRewardsUniverse
							? metarFeedModule.createMetarWeatherFeed({
									logger: providerLog,
									now: Date.now,
								})
							: null;
						const gammaEventProbSumReader = isRewardsUniverse
							? processSingleton(GAMMA_EVENT_PROB_SUM_READER_KEY, () =>
									rewardsUniverseModule.createGammaEventProbSumReader(),
								)
							: null;
						const mapRewardsCandidate = (
							c: import("@cogni/poly-node-contracts").PolyRewardsCandidatesResponse["candidates"][number],
						): import("@/features/algorithms/market-maker/runtime").MarketMakerGameMarket => ({
							conditionId: c.conditionId,
							eventId: null,
							eventSlug: c.eventSlug,
							marketSlug: c.marketSlug,
							tokens: [
								{ tokenId: c.tokenIds[0], outcome: c.outcomes[0] },
								{ tokenId: c.tokenIds[1], outcome: c.outcomes[1] },
							],
							sportsMarketType: null,
							// Scanner omits closed/acceptingOrders (filtered earlier by ranker);
							// `rewards-facts-feed.ts` verifies live `acceptingOrders` via `readMetadata`.
							acceptingOrders: true,
							closed: false,
							endDate: c.endDateIso,
							state: null,
							volumeUsd: c.volume24hUsd,
							liquidityUsd: c.liquidityUsd,
							bestBid: c.bestBid,
							bestAsk: c.bestAsk,
							// Intentionally omit CDN-cached `c.metrics.eventProbSum` / `asOfMs` here
							// (`task.1791071401`); live `_cb` `readEventSumProb` populates fresh reads.
							rewardsMeta: {
								maxSpreadCents: c.metrics.maxSpreadCents,
								minSizeShares: c.metrics.minSizeShares,
								netExpectedDailyUsd: c.metrics.netExpectedDailyUsd,
							},
							resolutionSource: c.resolutionSource ?? null,
							groupItemTitle: c.groupItemTitle ?? null,
							question: c.question,
						});
						const readRewardsCandidatesUniverse = async () => {
							const market = resolvedLane.market;
							if (market.kind !== "rewards_ranked_universe") {
								return {
									markets: [],
									truncatedByType: {},
									pageCapRows: null,
								};
							}
							const outcome = await rewardsScannerModule
								.getRewardsScannerService()
								.getCandidates({
									version: market.version,
									slotCapUsd:
										market.scoringSlotCapUsd ??
										resolvedLane.config.marketCapUsd,
									limit: 50,
								});
							if (!outcome.ok) {
								providerLog.warn(
									{
										lane: resolvedLane.lane,
										error: outcome.error,
										warnings:
											"warnings" in outcome ? outcome.warnings : undefined,
									},
									"rewards scanner universe unavailable",
								);
								return {
									markets: [],
									truncatedByType: { [outcome.error]: 1 },
									pageCapRows: null,
								};
							}
							const degraded = outcome.snapshot.status === "degraded";
							return {
								markets: outcome.snapshot.candidates.map(mapRewardsCandidate),
								truncatedByType: degraded ? { rewards_degraded: 1 } : {},
								pageCapRows: null,
							};
						};
						const rehydrateRewardsMarket = async (conditionId: string) => {
							const market = resolvedLane.market;
							if (market.kind !== "rewards_ranked_universe") return null;
							const outcome = await rewardsScannerModule
								.getRewardsScannerService()
								.getCandidates({
									version: market.version,
									slotCapUsd:
										market.scoringSlotCapUsd ??
										resolvedLane.config.marketCapUsd,
									limit: 50,
								});
							if (outcome.ok) {
								const match = outcome.snapshot.candidates.find(
									(c) =>
										c.conditionId.toLowerCase() === conditionId.toLowerCase(),
								);
								if (match) return mapRewardsCandidate(match);
							}
							const gammaRow = await readGammaMarket(conditionId).catch(
								() => null,
							);
							if (!gammaRow) return null;
							// Fail closed (`rewardsMeta: null`) when scanner lacks rewards bounds.
							return { ...gammaRow, rewardsMeta: null };
						};
						const readExcludedConditions = isRewardsUniverse
							? () =>
									orderLedger.readOpenAlgorithmConditions
										? orderLedger.readOpenAlgorithmConditions({
												billing_account_id: billingAccountId,
												created_by_user_id: createdByUserId,
												algorithm_id:
													ledgerTypesModule.REWARDS_MAKER_QUOTE_ALGORITHM_ID,
											})
										: orderLedger
												.forTenant({
													billing_account_id: billingAccountId,
													created_by_user_id: createdByUserId,
												})
												.openAlgorithmConditions({
													algorithm_id:
														ledgerTypesModule.REWARDS_MAKER_QUOTE_ALGORITHM_ID,
												})
							: undefined;
						const laneHandle = asCaller(
							"market-maker-lane",
							laneModule.startMarketMakerLane,
						)({
							restoreEntries,
							entryJournal: {
								scope,
								buildSha: revision,
								revision: () => controlRuntime.revision(billingAccountId),
								disabled: (revision) =>
									controlRuntime.isOffAtRevision(billingAccountId, revision),
								write: makerEntryWriter(serviceDb, scope),
							},
							lane: { ...resolvedLane, createdByUserId },
							isCurrent: current,
								captureExecution: () =>
									controlRuntime.capture(billingAccountId),
							controlStale: (revision) =>
								controlRuntime.controlStale(billingAccountId, revision),
							// task.1791071081 — the ranked universe, with truncation reported.
							// task.1791071173 — through the process-wide shared source.
							listUniverse: (window) =>
								resolvedLane.market.kind === "rewards_ranked_universe"
									? readRewardsCandidatesUniverse()
									: resolvedLane.market.kind === "ranked_universe" ||
											resolvedLane.market.kind === "condition"
										? sportsUniverse.read(window)
										: gamma.readSelectedUniverse(
												window,
												resolvedLane.market.kind,
											),
							...(readExcludedConditions ? { readExcludedConditions } : {}),
							...(isRewardsUniverse ? { rehydrateRewardsMarket } : {}),
							listGameMarkets: (window) =>
								resolvedLane.market.kind === "ranked_universe"
									? sportsUniverse.read(window).then((read) => read.markets)
									: resolvedLane.market.kind === "live_soccer_then_nba"
										? gamma.listCanaryMarkets(window)
										: resolvedLane.market.kind ===
												"live_nba_moneyline_and_total"
											? gamma.listMoneylinesAndNbaTotals(window)
											: gamma.listMoneylines(window),
							// story.5046 — the assignment guard: the maker's own fills in the
							// ledger, marked at Gamma prices, against the policy's limits.
							guard: guardModule.createAssignmentRiskGuard({
								limits: guardLimits,
								read: guardModule.createAssignmentRiskReader({
									limits: guardLimits,
									algorithmId: SELF_MANAGED_QUOTE_ALGORITHM_ID,
									...(isRewardsUniverse ? { includeRewardsMakerOpen: true } : {}),
									...(isRewardsUniverse
										? rewardsIncomeModule.createAssignmentRewardsIncomeDeps({
												getSql: () => getServiceReadDb().$client,
												billingAccountId,
												walletAddress: executor.funderAddress,
												logger: providerLog,
											})
										: {}),
									exposureWindows: timedMarketMakerRiskExposure(
										(args) =>
											orderLedger.readMakerAlgorithmExposureWindows
												? orderLedger.readMakerAlgorithmExposureWindows({
														billing_account_id: billingAccountId,
														created_by_user_id: createdByUserId,
														...args,
													})
												: orderLedger
														.forTenant({
															billing_account_id: billingAccountId,
															created_by_user_id: createdByUserId,
														})
														.algorithmExposureWindows(args),
										{
											lane: resolvedLane.lane,
											billingAccountId,
											implementationRevision: revision,
											emit: (fields) =>
													providerLog.info(
														fields,
														"maker risk ledger op timing",
													),
										},
									),
									readMarks: (conditionIds) =>
										riskMarks.read(conditionIds, {
											readRest: async (ids, requests) => {
												const rows = await gamma.readMarkets(ids, requests);
												await gammaMetadata.record(rows);
												return rows;
											},
											emit: (fields) =>
												providerLog.info(
													{
														...fields,
														lane: resolvedLane.lane,
														billing_account_id: billingAccountId,
													},
													"maker risk marks read",
												),
										}),
								}),
							}),
							readConditionTokens: async (conditionId) =>
								(await readGammaMarket(conditionId))?.tokens ?? null,
							createFeed: (assignment, market) =>
								isRewardsUniverse
									? feedModule.createRewardsFactsFeed({
											assignment,
											rewardsMeta: market?.rewardsMeta ?? null,
											endDateMs: market?.endDate
												? Date.parse(market.endDate)
												: null,
											resolutionSource: market?.resolutionSource ?? null,
											groupItemTitle: market?.groupItemTitle ?? null,
											question: market?.question ?? null,
											eventSlug: market?.eventSlug ?? null,
											...(gammaEventProbSumReader && market?.eventSlug?.trim()
												? {
														readEventSumProb: () =>
															gammaEventProbSumReader.read(
																market.eventSlug as string,
															),
													}
												: {}),
											books: marketSources.books,
											readRestBookTop: (tokenId) =>
												restBookTopModule.fetchRestBookTop(
													tokenId,
													providerLog,
												),
											readMetadata: marketSources.readMetadata,
											logger: providerLog,
											lane: resolvedLane.lane,
											mode: laneVenue,
											weatherFloorPort: metarFeed,
											expectsWeatherFloor: (input) =>
												metarParserModule.expectsWeatherFloor({
													resolutionSource: input.resolutionSource ?? null,
													groupItemTitle: input.groupItemTitle ?? null,
													question: input.question ?? null,
												}),
											parseWeatherSpec: (input) =>
												metarParserModule.parseWeatherMarketSpec({
													resolutionSource: input.resolutionSource ?? null,
													groupItemTitle: input.groupItemTitle ?? null,
													question: input.question ?? null,
												}),
										})
									: feedModule.createMarketMakerFactsFeed({
									assignment,
									books: marketSources.books,
									readMetadata: marketSources.readMetadata,
									readGame: (conditionId, onJoin) =>
										readGammaMarket(conditionId, onJoin),
									wallNow: Date.now,
									logger: providerLog,
									lane: resolvedLane.lane,
									mode: laneVenue,
									...(externalFairPort
										? {
												externalFair: {
													port: externalFairPort,
													market: toExternalFairMarketInfo(market),
												},
											}
										: {}),
									// bug.5253: one recorder per process, one summary line per lane per minute.
									gameReadStats: processSingleton(GAME_READ_STATS_KEY, () => {
										const stats = feedModule.createGameReadStats({
												periodMs:
													feedModule.MARKET_MAKER_FEED_DEFAULTS.gameRefreshMs,
											windowStartedAtMs: Date.now(),
										});
										const timer = setInterval(() => {
											for (const summary of stats.flush(Date.now())) {
												log.info(
													{
															event:
																EVENT_NAMES.POLY_MARKET_MAKER_GAME_READ_SUMMARY,
														...summary,
													},
													"market-maker game read summary",
												);
											}
										}, GAME_READ_SUMMARY_MS);
										(timer as { unref?: () => void }).unref?.();
										return { timer, ...stats };
									}),
								}),
							// story.5041 — active quote sessions leave appDb completely untouched.
							startJob: (
								assignment,
								facts,
								initialBatch,
								adoptRestingOrders,
							) => {
								const readTrades = executor.getOrderFillsFromTrades;
								const cancelOrders = executor.cancelOrdersWithOutcome;
									return asCaller(
										"market-maker-quote-job",
										quoteJob.startMarketMakerQuoteJob,
									)({
									assignment,
									facts,
									...(initialBatch ? { initialBatch } : {}),
									...(adoptRestingOrders ? { adoptRestingOrders } : {}),
									ledger: orderLedger,
									// task.1791071088 — ONE batched decision-row writer per
									// process, on the trading pool, shared by every session.
									decisionWriter: (() => {
										const writer = processSingleton(
											DECISION_BATCH_WRITER_KEY,
											() =>
												createDecisionBatchWriter({
														flush: (rows) =>
															orderLedger.writeDecisionBatch(rows),
													logger: providerLog,
												}),
										);
										_decisionWriter = writer;
										return writer;
									})(),
									venue: {
										placeOrder: (intent, dispatchFence) => {
											return controlRuntime.place(
												billingAccountId,
												executor,
												intent,
												dispatchFence,
											);
										},
										cancelOrder: (orderId) =>
											executor.cancelOrderWithOutcome(orderId),
										...(cancelOrders
											? { cancelOrders: (orderIds) => cancelOrders(orderIds) }
											: {}),
										getOrder: (orderId) => executor.getOrder(orderId),
										...(readTrades
											? {
													getOrderFillsFromTrades: (orderId, query) =>
														readTrades(orderId, query),
												}
											: {}),
									},
									// task.1791071082 — the executor above is bound to laneVenue.
									executionMode: laneVenue,
									implementationRevision: revision,
									plannerDigest: policyPlannerDigest,
									logger: providerLog,
									cancelAggregator,
								});
							},
							logger: providerLog,
							plannerDigest: policyPlannerDigest,
							onSlate: (snapshot) =>
								controlRuntime.reportSlate(
									billingAccountId,
									control.algorithmId,
									snapshot,
								),
						});
						const stopLane = async (mode?: "handover") => {
							await laneHandle.stop(mode);
							await marketSources.close();
							metarFeed?.close();
						};
						try {
							await laneHandle.recoveryReady;
						} catch (error) {
							await stopLane();
							throw error;
						}
						if (!current()) {
							await stopLane();
							return;
						}
						return {
							recovery: {
								revision: control.revision,
								venue: laneVenue,
								markets: laneHandle.recoveryMarkets,
							},
							enable: () => laneHandle.setExecution(true),
							disable: () => laneHandle.setExecution(false),
							abortEnable: () => laneHandle.abortEnable(),
							suspend: () => laneHandle.suspend(),
							stop: stopLane,
						};
					} catch (err: unknown) {
						await sources?.close().catch(() => {});
						metarFeed?.close();
						log.error(
							{
								event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
								phase: "boot_failed",
								lane: laneLabel,
								errorCode: err instanceof Error ? err.name : "unknown",
							},
							"market-maker quote session boot failed — continuing without it",
						);
					}
				};
				controlRuntime.setObserver(bootLane);
			} catch (err: unknown) {
				log.error(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "boot_failed",
						errorCode: err instanceof Error ? err.name : "unknown",
					},
					"market-maker quote session boot failed — continuing without it",
				);
			}
		})();
		// poly.rewards-maker v0 control runtime (task.1791071339). Leader only,
		// sibling to market-maker so it never requires POLYGON_RPC_WSS_URL and
		// leaves startMakerControlRuntime untouched.
		void (async () => {
			const current = () => epoch === _jobsEpoch;
			try {
				if (!current() || !env.DEPLOY_ENVIRONMENT) return;
				const deployEnvironment = env.DEPLOY_ENVIRONMENT;
				const revision = env.APP_BUILD_SHA ?? env.COGNI_REPO_SHA;
				if (!revision) return;
				const [
					rewardsRuntimeModule,
					rewardsJobModule,
					rewardsScannerModule,
					selectorsModule,
					guardModule,
					gammaModule,
					paperModule,
					contractsModule,
					rewardsIncomeModule,
				] = await Promise.all([
					import("@/features/algorithms/rewards-maker/runtime"),
					import("@/bootstrap/jobs/rewards-maker-quote.job"),
					import("@/bootstrap/rewards-scanner"),
					import("@/features/algorithms/selectors"),
					import("@/features/assignment-guards"),
					import("@/adapters/server/market-data/gamma-live-game"),
					import("@/features/paper-accounts"),
					import("@cogni/poly-node-contracts"),
					import("@/bootstrap/assignment-rewards-income"),
				]);
				if (!current()) return;
				const scanner = rewardsScannerModule.getRewardsScannerService();
				const gamma = processSingleton(
					GAMMA_LIVE_GAME_CLIENT_KEY,
					() => new gammaModule.GammaLiveGameClient(),
				);
				const providerLog =
					log as unknown as import("@cogni/poly-market-provider").LoggerPort;
				const rewardsControl = asCaller(
					"rewards-maker-control-runtime",
					rewardsRuntimeModule.startRewardsMakerControlRuntime,
				)({
						db: serviceDb,
						readDb: getServiceReadDb(),
						environment: deployEnvironment,
						leaderEpoch: epoch,
						buildSha: revision,
						current,
						leaderSession: () => _jobLeaderSession?.() ?? null,
						ledger: orderLedger,
						resolveVenue: (account) =>
							executionVenueResolver(account).catch(() => null),
						readOpenOrders: async (account) =>
							(
								await (
									await import("@/bootstrap/poly-venue-open-orders")
								).readVenueOpenOrders(account)
							).orders.map((o) => ({ orderId: o.orderId })),
						executor: (account, venue) =>
							polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
								account,
								venue,
							),
						emit: (fields, message) => log.info(fields, message),
						emitWarn: (fields, message) => log.warn(fields, message),
						bootLane: async (control, helpers) => {
							const parsedPolicy =
								contractsModule.RewardsMakerControlPolicySchema.safeParse(
									control.config,
								);
							if (!parsedPolicy.success) return undefined;
							const policy = parsedPolicy.data;
							if (
								policy.market.kind === "rewards_ranked_universe" &&
								!selectorsModule.resolveRewardsRankerVersion(
									policy.market.version,
								)
							) {
								return undefined;
							}
							const { billingAccountId } = control;
							const laneVenue = await executionVenueResolver(
								billingAccountId,
							).catch(() => null);
							if (!current() || !laneVenue) return undefined;
							const createdByUserId =
								await paperModule.createPaperTenantUserResolver({
									db: serviceDb as unknown as Parameters<
										typeof paperModule.createPaperTenantUserResolver
									>[0]["db"],
									kind:
										laneVenue === "live"
											? paperModule.LIVE_CONNECTION_KIND
											: "paper",
								})(billingAccountId);
							if (!current() || !createdByUserId) return undefined;
							const sources = rewardsJobModule.createRewardsMakerSources({
								logger: providerLog,
								executionMode: laneVenue,
							});
							let executor: Awaited<
								ReturnType<
									typeof polyTradeExecutorFactory.getPolyTradeExecutorForVenue
								>
							>;
							try {
								executor =
									await polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
										billingAccountId,
										laneVenue,
									);
							} catch (error) {
								await sources.close().catch(() => {});
								throw error;
							}
							if (!current()) {
								await sources.close().catch(() => {});
								return undefined;
							}
							const decisionWriter = processSingleton(
								DECISION_BATCH_WRITER_KEY,
								() =>
									createDecisionBatchWriter({
										flush: (rows) => orderLedger.writeDecisionBatch(rows),
										logger: providerLog,
									}),
							);
							_decisionWriter = decisionWriter;
							const guardLimits = {
								...policy.risk,
								startMs: control.riskStart.getTime(),
							};
							const guard = guardModule.createAssignmentRiskGuard({
								limits: guardLimits,
								read: guardModule.createAssignmentRiskReader({
									limits: guardLimits,
									algorithmId: contractsModule.REWARDS_MAKER_ALGORITHM_ID,
									...rewardsIncomeModule.createAssignmentRewardsIncomeDeps({
										getSql: () => getServiceReadDb().$client,
										billingAccountId,
										walletAddress: executor.funderAddress,
										logger: providerLog,
									}),
									exposureWindows: (args) =>
										orderLedger.readMakerAlgorithmExposureWindows
											? orderLedger.readMakerAlgorithmExposureWindows({
													billing_account_id: billingAccountId,
													created_by_user_id: createdByUserId,
													...args,
												})
											: orderLedger
													.forTenant({
														billing_account_id: billingAccountId,
														created_by_user_id: createdByUserId,
													})
													.algorithmExposureWindows(args),
									readMarks: (conditionIds) =>
										gamma.readMarkets(conditionIds),
								}),
							});
							const assignmentId = `rewards-maker:${deployEnvironment}`;
							const laneHandle = rewardsRuntimeModule.startRewardsMakerLane({
								billingAccountId,
								assignmentId,
								policy,
								guard,
								isCurrent: () => current() && helpers.isEnabled(),
								logger: providerLog,
								onSlate: helpers.reportSlate,
								getCandidates: async ({ version, slotCapUsd, limit }) => {
									const out = await scanner.getCandidates({
										version,
										slotCapUsd,
										limit,
									});
									if (!out.ok) return null;
									return {
										selectorVersion: out.snapshot.selectorVersion,
										candidates: out.snapshot.candidates,
									};
								},
								startSlot: async ({
									candidate,
									effectiveMarketCapUsd,
									reportSlotReason,
								}) => {
									const endDateMs = candidate.endDateIso
										? Date.parse(candidate.endDateIso)
										: null;
									const facts = sources.createFeed({
										conditionId: candidate.conditionId,
										yesTokenId: candidate.tokenIds[0],
										noTokenId: candidate.tokenIds[1],
										rewardsMaxSpreadCents: candidate.metrics.maxSpreadCents,
										rewardsMinSizeShares: candidate.metrics.minSizeShares,
										endDateMs:
											endDateMs !== null && Number.isFinite(endDateMs)
												? endDateMs
												: null,
										resolutionSource: candidate.resolutionSource ?? null,
										groupItemTitle: candidate.groupItemTitle ?? null,
										question: candidate.question,
									});
									const cancelOrders = executor.cancelOrdersWithOutcome;
									const readTrades = executor.getOrderFillsFromTrades;
									const slotJob = rewardsJobModule.startRewardsMakerQuoteJob({
										assignment: {
											assignmentId,
											billingAccountId,
											createdByUserId,
											conditionId: candidate.conditionId,
											yesTokenId: candidate.tokenIds[0],
											noTokenId: candidate.tokenIds[1],
											config: {
												...policy.config,
												marketCapUsd: effectiveMarketCapUsd,
											},
										},
										facts,
										ledger: orderLedger,
										decisionWriter,
										venue: {
											placeOrder: (intent, dispatchFence) =>
												executor.placeIntent(
													{
														...intent,
														attributes: {
															...intent.attributes,
															control_revision: control.revision,
														},
													},
													() =>
														current() &&
														helpers.isEnabled() &&
														(dispatchFence?.() ?? true),
												),
											cancelOrder: (orderId) =>
												executor.cancelOrderWithOutcome(orderId),
											...(cancelOrders
												? {
														cancelOrders: (orderIds) => cancelOrders(orderIds),
													}
												: {}),
											getOrder: (orderId) => executor.getOrder(orderId),
											...(readTrades
												? {
														getOrderFillsFromTrades: (orderId, query) =>
															readTrades(orderId, query),
													}
												: {}),
										},
										executionMode: laneVenue,
										implementationRevision: revision,
										...(reportSlotReason
											? { onDecisionReason: reportSlotReason }
											: {}),
										logger: providerLog,
									});
									return {
										updateCandidate: (fresh) => {
											const freshEndMs = fresh.endDateIso
												? Date.parse(fresh.endDateIso)
												: null;
											slotJob.updateRewardParams({
												rewardsMaxSpreadCents: fresh.metrics.maxSpreadCents,
												rewardsMinSizeShares: fresh.metrics.minSizeShares,
												endDateMs:
													freshEndMs !== null && Number.isFinite(freshEndMs)
														? freshEndMs
														: null,
											});
										},
										stop: (mode) => slotJob.stop(mode),
									};
								},
							});
							return {
								activeConditionIds: () => laneHandle.activeConditionIds(),
								hasInitialPollCompleted: () =>
									laneHandle.hasInitialPollCompleted(),
								stop: async (mode) => {
									await laneHandle.stop(mode);
									await sources.close();
								},
							};
						},
					});
				_marketMakerQuoteStops.push(() => rewardsControl.stop("handover"));
			} catch (err: unknown) {
				log.error(
					{
						event: EVENT_NAMES.POLY_REWARDS_MAKER_CONTROL,
						phase: "boot_failed",
						error_code: err instanceof Error ? err.name : "unknown",
					},
					"rewards-maker control runtime boot failed — continuing without it",
				);
			}
		})();
		// poly.metar-lock control runtime (story.5073). Leader only, sibling to
		// rewards-maker with isolated paper-only diagnostic_cross enforcement at
		// the composition root (zero NO_ENV_FORK violations inside algorithms/).
		void (async () => {
			const current = () => epoch === _jobsEpoch;
			try {
				if (!current() || !env.DEPLOY_ENVIRONMENT) return;
				const deployEnvironment = env.DEPLOY_ENVIRONMENT;
				const revision = env.APP_BUILD_SHA ?? env.COGNI_REPO_SHA;
				if (!revision) return;
				const [
					metarRuntimeModule,
					metarJobModule,
					metarScannerModule,
					selectorsModule,
					guardModule,
					gammaModule,
					paperModule,
					contractsModule,
					rewardsIncomeModule,
				] = await Promise.all([
					import("@/features/algorithms/metar-lock/runtime"),
					import("@/bootstrap/jobs/metar-lock-quote.job"),
					import("@/bootstrap/metar-weather-scanner"),
					import("@/features/algorithms/selectors"),
					import("@/features/assignment-guards"),
					import("@/adapters/server/market-data/gamma-live-game"),
					import("@/features/paper-accounts"),
					import("@cogni/poly-node-contracts"),
					import("@/bootstrap/assignment-rewards-income"),
				]);
				if (!current()) return;
				const scanner = metarScannerModule.getMetarWeatherScannerService();
				const gamma = processSingleton(
					GAMMA_LIVE_GAME_CLIENT_KEY,
					() => new gammaModule.GammaLiveGameClient(),
				);
				const providerLog =
					log as unknown as import("@cogni/poly-market-provider").LoggerPort;
				const metarControl = asCaller(
					"metar-lock-control-runtime",
					metarRuntimeModule.startMetarLockControlRuntime,
				)({
					db: serviceDb,
					readDb: getServiceReadDb(),
					environment: deployEnvironment,
					leaderEpoch: epoch,
					buildSha: revision,
					current,
					leaderSession: () => _jobLeaderSession?.() ?? null,
					ledger: orderLedger,
					recoveryModes: async (account) => {
						const venue = await executionVenueResolver(account).catch(
							() => null,
						);
						return venue
							? [venue, venue === "live" ? "paper" : "live"]
							: ["live", "paper"];
					},
					readOpenOrdersForMode: (account, mode, exec) => {
						if (mode === "live") {
							return (async () =>
								(
									await (
										await import("@/bootstrap/poly-venue-open-orders")
									).readVenueOpenOrders(account)
								).orders.map((o) => ({ orderId: o.orderId })))();
						}
						return exec.listOpenOrders ? exec.listOpenOrders() : null;
					},
					inferRealizedFillSource: (mode, receipt) => {
						const fillSource = receipt.attributes?.realizedFillSource;
						if (
							fillSource === "clob_associated_trades" ||
							fillSource === "paper_order_receipt"
						) {
							return fillSource;
						}
						return mode === "paper" && fillSource === undefined
							? "paper_order_receipt"
							: undefined;
					},
					supportsTradeLookup: (mode, exec) =>
						mode === "live" &&
						typeof exec.getOrderFillsFromTrades === "function",
					supportsSimulatorLost: (mode) => mode === "paper",
					executor: (account, venue) =>
						polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
							account,
							venue,
						),
					emit: (fields, message) => log.info(fields, message),
					emitWarn: (fields, message) => log.warn(fields, message),
					bootLane: async (control, helpers) => {
						const parsedPolicy =
							contractsModule.MetarLockControlPolicySchema.safeParse(
								control.config,
							);
						if (!parsedPolicy.success) return undefined;
						const policy = parsedPolicy.data;
						const isDailyLow = policy.config.temperatureMode === "daily_low";
						if (policy.market.kind === "metar_weather_ranked_universe") {
							const resolvedSelector =
								selectorsModule.resolveMetarWeatherRankerVersion(
									policy.market.version,
								);
							if (!resolvedSelector) {
								return undefined;
							}
							const selectorIsDailyLow =
								resolvedSelector.id ===
								selectorsModule.METAR_WEATHER_RANKER_DAILY_LOW_VERSION;
							if (isDailyLow !== selectorIsDailyLow) {
								log.warn(
									{
										event: EVENT_NAMES.POLY_METAR_LOCK_CONTROL,
										billing_account_id: control.billingAccountId,
										environment: deployEnvironment,
										revision: control.revision,
										selector_version: resolvedSelector.id,
										temperature_mode: isDailyLow ? "daily_low" : "daily_high",
										phase: "selector_mode_mismatch",
									},
									"metar-lock lane refused mismatched temperatureMode and selector version",
								);
								return undefined;
							}
						}
						const { billingAccountId } = control;
						const laneVenue = await executionVenueResolver(
							billingAccountId,
						).catch(() => null);
						if (!current() || !laneVenue) return undefined;
						if (
							isDailyLow &&
							(deployEnvironment === "production" || laneVenue !== "paper")
						) {
							log.warn(
								{
									event: EVENT_NAMES.POLY_METAR_LOCK_CONTROL,
									billing_account_id: billingAccountId,
									environment: deployEnvironment,
									lane_venue: laneVenue,
									revision: control.revision,
									phase: "daily_low_refused",
								},
								"metar-lock daily_low refused outside non-production paper venue",
							);
							return undefined;
						}
						const isDiagnosticCross =
							policy.config.executionMode === "diagnostic_cross";
						if (
							isDiagnosticCross &&
							(deployEnvironment === "production" || laneVenue !== "paper")
						) {
							log.warn(
								{
									event: EVENT_NAMES.POLY_METAR_LOCK_CONTROL,
									billing_account_id: billingAccountId,
									environment: deployEnvironment,
									lane_venue: laneVenue,
									revision: control.revision,
									phase: "diagnostic_cross_refused",
								},
								"metar-lock diagnostic_cross refused outside non-production paper venue",
							);
							return undefined;
						}
						const allowDiagnosticCross =
							isDiagnosticCross &&
							deployEnvironment !== "production" &&
							laneVenue === "paper";
						const createdByUserId =
							await paperModule.createPaperTenantUserResolver({
								db: serviceDb as unknown as Parameters<
									typeof paperModule.createPaperTenantUserResolver
								>[0]["db"],
								kind:
									laneVenue === "live"
										? paperModule.LIVE_CONNECTION_KIND
										: "paper",
							})(billingAccountId);
						if (!current() || !createdByUserId) return undefined;
						const sources = metarJobModule.createMetarLockSources({
							logger: providerLog,
						});
						let executor: Awaited<
							ReturnType<
								typeof polyTradeExecutorFactory.getPolyTradeExecutorForVenue
							>
						>;
						try {
							executor =
								await polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
									billingAccountId,
									laneVenue,
								);
						} catch (error) {
							await sources.close().catch(() => {});
							throw error;
						}
						if (!current()) {
							await sources.close().catch(() => {});
							return undefined;
						}
						const decisionWriter = processSingleton(
							DECISION_BATCH_WRITER_KEY,
							() =>
								createDecisionBatchWriter({
									flush: (rows) => orderLedger.writeDecisionBatch(rows),
									logger: providerLog,
								}),
						);
						_decisionWriter = decisionWriter;
						const guardLimits = {
							...policy.risk,
							startMs: control.riskStart.getTime(),
						};
						const guard = guardModule.createAssignmentRiskGuard({
							limits: guardLimits,
							read: guardModule.createAssignmentRiskReader({
								limits: guardLimits,
								algorithmId: contractsModule.METAR_LOCK_ALGORITHM_ID,
								...rewardsIncomeModule.createAssignmentRewardsIncomeDeps({
									getSql: () => getServiceReadDb().$client,
									billingAccountId,
									walletAddress: executor.funderAddress,
									logger: providerLog,
								}),
								exposureWindows: (args) =>
									orderLedger.readMakerAlgorithmExposureWindows
										? orderLedger.readMakerAlgorithmExposureWindows({
												billing_account_id: billingAccountId,
												created_by_user_id: createdByUserId,
												...args,
											})
										: orderLedger
												.forTenant({
													billing_account_id: billingAccountId,
													created_by_user_id: createdByUserId,
												})
												.algorithmExposureWindows(args),
								readMarks: (conditionIds) => gamma.readMarkets(conditionIds),
							}),
						});
						const assignmentId = `metar-lock:${deployEnvironment}`;
						const laneHandle = metarRuntimeModule.startMetarLockLane({
							billingAccountId,
							assignmentId,
							policy,
							guard,
							isCurrent: () => current() && helpers.isEnabled(),
							logger: providerLog,
							onSlate: helpers.reportSlate,
							getCandidates: async ({ version, held, liveSlots, limit }) => {
								const out = await scanner.getCandidates({
									version:
										version ??
										(isDailyLow
											? selectorsModule.METAR_WEATHER_RANKER_DAILY_LOW_VERSION
											: undefined),
									held,
									liveSlots,
									limit,
								});
								if (!out.ok) return null;
								return {
									selectorVersion: out.snapshot.selectorVersion,
									scanComplete: out.snapshot.scanComplete,
									warnings: out.snapshot.warnings,
									...(out.snapshot.pagesFetched !== undefined
										? { pagesFetched: out.snapshot.pagesFetched }
										: {}),
									...(out.snapshot.eventsScanned !== undefined
										? { eventsScanned: out.snapshot.eventsScanned }
										: {}),
									candidates: out.snapshot.candidates.map((c) => ({
										conditionId: c.item.conditionId,
										rank: c.rank,
										score: c.score,
										eventId: c.item.eventId,
										eventSlug: c.item.eventSlug,
										stationIcao: c.item.stationIcao,
										stationUtcOffsetMin: c.item.stationUtcOffsetMin,
										bracketLabel: c.item.bracketLabel,
										unit: c.item.unit,
										bracketMinInclusive: c.item.bracketMinInclusive,
										bracketMaxInclusive: c.item.bracketMaxInclusive,
										yesTokenId: c.item.yesTokenId,
										noTokenId: c.item.noTokenId,
										tickSize: c.item.tickSize,
										minOrderShares: c.item.minOrderShares,
										dayStartUtcMs: c.item.dayStartUtcMs,
										dayEndUtcMs: c.item.dayEndUtcMs,
										liquidityUsd: c.item.liquidityUsd,
										spreadCents: c.item.spreadCents,
										question: c.item.question,
										resolutionSource: c.item.resolutionSource,
										pendingReview: c.item.pendingReview,
										...(c.item.contractKind !== undefined
											? { contractKind: c.item.contractKind }
											: {}),
									})),
								};
							},
							startSlot: async ({ candidate }) => {
								const facts = sources.createFeed({
									conditionId: candidate.conditionId,
									eventId: candidate.eventId,
									eventSlug: candidate.eventSlug,
									bracketLabel: candidate.bracketLabel,
									unit: candidate.unit,
									bracketMinInclusive: candidate.bracketMinInclusive,
									bracketMaxInclusive: candidate.bracketMaxInclusive,
									yesTokenId: candidate.yesTokenId,
									noTokenId: candidate.noTokenId,
									stationIcao: candidate.stationIcao,
									stationUtcOffsetMin: candidate.stationUtcOffsetMin,
									dayStartUtcMs: candidate.dayStartUtcMs,
									dayEndUtcMs: candidate.dayEndUtcMs,
									pendingReview: candidate.pendingReview,
									initialTickSize: candidate.tickSize,
									initialMinOrderShares: candidate.minOrderShares,
									...(candidate.contractKind !== undefined
										? { contractKind: candidate.contractKind }
										: {}),
								});
								const cancelOrders = executor.cancelOrdersWithOutcome;
								const readTrades = executor.getOrderFillsFromTrades;
								const slotJob = metarJobModule.startMetarLockQuoteJob({
									assignment: {
										assignmentId,
										billingAccountId,
										createdByUserId,
										conditionId: candidate.conditionId,
										yesTokenId: candidate.yesTokenId,
										noTokenId: candidate.noTokenId,
										config: policy.config,
									},
									facts,
									ledger: orderLedger,
									decisionWriter,
									allowDiagnosticCross,
									plannerDigest: isDailyLow
										? metarRuntimeModule.METAR_LOCK_POST_TROUGH_PLANNER_DIGEST
										: metarRuntimeModule.METAR_LOCK_PLANNER_DIGEST,
									venue: {
										placeOrder: (intent, dispatchFence) => {
											if (
												!allowDiagnosticCross &&
												(intent.attributes?.light_leg_take === true ||
													intent.attributes?.placement === "market_fok")
											) {
												return Promise.reject(
													new Error("metar_lock_diagnostic_cross_disallowed"),
												);
											}
											return executor.placeIntent(
												{
													...intent,
													attributes: {
														...intent.attributes,
														control_revision: control.revision,
													},
												},
												() =>
													current() &&
													helpers.isEnabled() &&
													(dispatchFence?.() ?? true),
											);
										},
										cancelOrder: (orderId) =>
											executor.cancelOrderWithOutcome(orderId),
										...(cancelOrders
											? {
													cancelOrders: (orderIds) => cancelOrders(orderIds),
												}
											: {}),
										getOrder: (orderId) => executor.getOrder(orderId),
										...(readTrades
											? {
													getOrderFillsFromTrades: (orderId, query) =>
														readTrades(orderId, query),
												}
											: {}),
									},
									executionMode: laneVenue,
									implementationRevision: revision,
									logger: providerLog,
								});
								return {
									stop: (mode) => slotJob.stop(mode),
								};
							},
						});
						return {
							activeConditionIds: () => laneHandle.activeConditionIds(),
							hasInitialPollCompleted: () =>
								laneHandle.hasInitialPollCompleted(),
							stop: async (mode) => {
								await laneHandle.stop(mode);
								await sources.close();
							},
						};
					},
				});
				_marketMakerQuoteStops.push(() => metarControl.stop("handover"));
			} catch (err: unknown) {
				log.error(
					{
						event: EVENT_NAMES.POLY_METAR_LOCK_CONTROL,
						phase: "boot_failed",
						error_code: err instanceof Error ? err.name : "unknown",
					},
					"metar-lock control runtime boot failed — continuing without it",
				);
			}
		})();
		// poly.weather-parity control runtime (story.5077, subtask.5023). Leader
		// only, sibling to metar-lock; shares POLY_METAR_WEATHER_UNIVERSE_SOURCE_KEY
		// and its 60s cached reader. Zero NO_ENV_FORK checks in algorithms/runtime.
		void (async () => {
			const current = () => epoch === _jobsEpoch;
			try {
				if (!current() || !env.DEPLOY_ENVIRONMENT) return;
				const deployEnvironment = env.DEPLOY_ENVIRONMENT;
				const revision = env.APP_BUILD_SHA ?? env.COGNI_REPO_SHA;
				if (!revision) return;
				const [
					weatherParityRuntimeModule,
					weatherParityJobModule,
					weatherParityScannerModule,
					metarParserModule,
					selectorsModule,
					guardModule,
					gammaModule,
					paperModule,
					contractsModule,
					rewardsIncomeModule,
				] = await Promise.all([
					import("@/features/algorithms/weather-parity/runtime"),
					import("@/bootstrap/jobs/weather-parity-quote.job"),
					import("@/bootstrap/weather-parity-scanner"),
					import("@/adapters/server/market-data/metar-weather-parser"),
					import("@/features/algorithms/selectors"),
					import("@/features/assignment-guards"),
					import("@/adapters/server/market-data/gamma-live-game"),
					import("@/features/paper-accounts"),
					import("@cogni/poly-node-contracts"),
					import("@/bootstrap/assignment-rewards-income"),
				]);
				if (!current()) return;
				const scanner =
					weatherParityScannerModule.getWeatherParityScannerService();
				const gamma = processSingleton(
					GAMMA_LIVE_GAME_CLIENT_KEY,
					() => new gammaModule.GammaLiveGameClient(),
				);
				const providerLog =
					log as unknown as import("@cogni/poly-market-provider").LoggerPort;
				const weatherParityControl = asCaller(
					"weather-parity-control-runtime",
					weatherParityRuntimeModule.startWeatherParityControlRuntime,
				)({
					db: serviceDb,
					readDb: getServiceReadDb(),
					environment: deployEnvironment,
					leaderEpoch: epoch,
					buildSha: revision,
					current,
					leaderSession: () => _jobLeaderSession?.() ?? null,
					ledger: orderLedger,
					recoveryModes: async (account) => {
						const venue = await executionVenueResolver(account).catch(
							() => null,
						);
						return venue
							? [venue, venue === "live" ? "paper" : "live"]
							: ["live", "paper"];
					},
					readOpenOrdersForMode: (account, mode, exec) => {
						if (mode === "live") {
							return (async () =>
								(
									await (
										await import("@/bootstrap/poly-venue-open-orders")
									).readVenueOpenOrders(account)
								).orders.map((o) => ({ orderId: o.orderId })))();
						}
						return exec.listOpenOrders ? exec.listOpenOrders() : null;
					},
					inferRealizedFillSource: (mode, receipt) => {
						const fillSource = receipt.attributes?.realizedFillSource;
						if (
							fillSource === "clob_associated_trades" ||
							fillSource === "paper_order_receipt"
						) {
							return fillSource;
						}
						return mode === "paper" && fillSource === undefined
							? "paper_order_receipt"
							: undefined;
					},
					supportsTradeLookup: (mode, exec) =>
						mode === "live" &&
						typeof exec.getOrderFillsFromTrades === "function",
					supportsSimulatorLost: (mode) => mode === "paper",
					executor: (account, venue) =>
						polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
							account,
							venue,
						),
					emit: (fields, message) => log.info(fields, message),
					emitWarn: (fields, message) => log.warn(fields, message),
					bootLane: async (control, helpers) => {
						const parsedPolicy =
							contractsModule.WeatherParityControlPolicySchema.safeParse(
								control.config,
							);
						if (!parsedPolicy.success) return undefined;
						const policy = parsedPolicy.data;
						if (policy.market.kind === "weather_parity_ranked_universe") {
							const resolvedSelector =
								selectorsModule.resolveWeatherParityRankerVersion(
									policy.market.version,
								);
							if (!resolvedSelector) {
								return undefined;
							}
						}
						const { billingAccountId } = control;
						const laneVenue = await executionVenueResolver(
							billingAccountId,
						).catch(() => null);
						if (!current() || !laneVenue) return undefined;
						const createdByUserId =
							await paperModule.createPaperTenantUserResolver({
								db: serviceDb as unknown as Parameters<
									typeof paperModule.createPaperTenantUserResolver
								>[0]["db"],
								kind:
									laneVenue === "live"
										? paperModule.LIVE_CONNECTION_KIND
										: "paper",
							})(billingAccountId);
						if (!current() || !createdByUserId) return undefined;
						const sources = weatherParityJobModule.createWeatherParitySources({
							logger: providerLog,
						});
						let executor: Awaited<
							ReturnType<
								typeof polyTradeExecutorFactory.getPolyTradeExecutorForVenue
							>
						>;
						try {
							executor =
								await polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
									billingAccountId,
									laneVenue,
								);
						} catch (error) {
							await sources.close().catch(() => {});
							throw error;
						}
						if (!current()) {
							await sources.close().catch(() => {});
							return undefined;
						}
						const decisionWriter = processSingleton(
							DECISION_BATCH_WRITER_KEY,
							() =>
								createDecisionBatchWriter({
									flush: (rows) => orderLedger.writeDecisionBatch(rows),
									logger: providerLog,
								}),
						);
						_decisionWriter = decisionWriter;
						const guardLimits = {
							...policy.risk,
							startMs: control.riskStart.getTime(),
						};
						const guard = guardModule.createAssignmentRiskGuard({
							limits: guardLimits,
							read: guardModule.createAssignmentRiskReader({
								limits: guardLimits,
								algorithmId: contractsModule.WEATHER_PARITY_ALGORITHM_ID,
								...rewardsIncomeModule.createAssignmentRewardsIncomeDeps({
									getSql: () => getServiceReadDb().$client,
									billingAccountId,
									walletAddress: executor.funderAddress,
									logger: providerLog,
								}),
								exposureWindows: (args) =>
									orderLedger.readMakerAlgorithmExposureWindows
										? orderLedger.readMakerAlgorithmExposureWindows({
												billing_account_id: billingAccountId,
												created_by_user_id: createdByUserId,
												...args,
											})
										: orderLedger
												.forTenant({
													billing_account_id: billingAccountId,
													created_by_user_id: createdByUserId,
												})
												.algorithmExposureWindows(args),
								readMarks: (conditionIds) => gamma.readMarkets(conditionIds),
							}),
						});
						const assignmentId = `weather-parity:${deployEnvironment}`;
						const laneHandle =
							weatherParityRuntimeModule.startWeatherParityLane({
								billingAccountId,
								assignmentId,
								policy,
								guard,
								isCurrent: () => current() && helpers.isEnabled(),
								logger: providerLog,
								onSlate: helpers.reportSlate,
								getCandidates: async ({ version, held, liveSlots, limit }) => {
									const out = await scanner.getCandidates({
										version,
										held,
										liveSlots,
										limit,
									});
									if (!out.ok) return null;
									const candidates: import("@/features/algorithms/weather-parity/runtime").WeatherParitySlotCandidate[] =
										[];
									for (const c of out.snapshot.candidates) {
										if (c.item.unit !== "F") continue;
										if (
											c.item.contractKind !== "daily_high" &&
											c.item.contractKind !== "daily_low"
										) {
											continue;
										}
										const stationTimezone =
											metarParserModule.getVerifiedIcaoTimezone(
												c.item.stationIcao,
											);
										if (!stationTimezone) continue;
										candidates.push({
											conditionId: c.item.conditionId,
											rank: c.rank,
											eventId: c.item.eventId,
											eventSlug: c.item.eventSlug,
											stationIcao: c.item.stationIcao,
											stationTimezone,
											temperatureMode: c.item.contractKind,
											bracketLabel: c.item.bracketLabel,
											unit: "F",
											bracketMinInclusive: c.item.bracketMinInclusive,
											bracketMaxInclusive: c.item.bracketMaxInclusive,
											yesTokenId: c.item.yesTokenId,
											noTokenId: c.item.noTokenId,
											tickSize: c.item.tickSize,
											minOrderShares: c.item.minOrderShares,
											dayStartUtcMs: c.item.dayStartUtcMs,
											dayEndUtcMs: c.item.dayEndUtcMs,
											liquidityUsd: c.item.liquidityUsd,
											spreadCents: c.item.spreadCents,
											question: c.item.question,
											umaDisputed: c.item.umaDisputed,
											pendingReview: c.item.pendingReview,
										});
									}
									return {
										selectorVersion: out.snapshot.selectorVersion,
										scanComplete: out.snapshot.scanComplete,
										warnings: out.snapshot.warnings,
										...(out.snapshot.pagesFetched !== undefined
											? { pagesFetched: out.snapshot.pagesFetched }
											: {}),
										...(out.snapshot.eventsScanned !== undefined
											? { eventsScanned: out.snapshot.eventsScanned }
											: {}),
										candidates,
									};
								},
								startSlot: async ({ candidate, getSlotCapacityUsd }) => {
									const facts = sources.createFeed({
										conditionId: candidate.conditionId,
										eventId: candidate.eventId,
										eventSlug: candidate.eventSlug,
										bracketLabel: candidate.bracketLabel,
										stationIcao: candidate.stationIcao,
										stationTimezone: candidate.stationTimezone,
										temperatureMode: candidate.temperatureMode,
										unit: candidate.unit,
										bracketMinInclusive: candidate.bracketMinInclusive,
										bracketMaxInclusive: candidate.bracketMaxInclusive,
										yesTokenId: candidate.yesTokenId,
										noTokenId: candidate.noTokenId,
										dayStartUtcMs: candidate.dayStartUtcMs,
										dayEndUtcMs: candidate.dayEndUtcMs,
										umaDisputed: candidate.umaDisputed,
										pendingReview: candidate.pendingReview,
										initialTickSize: candidate.tickSize,
										initialMinOrderShares: candidate.minOrderShares,
									});
									const cancelOrders = executor.cancelOrdersWithOutcome;
									const readTrades = executor.getOrderFillsFromTrades;
									const slotJob =
										weatherParityJobModule.startWeatherParityQuoteJob({
											assignment: {
												assignmentId,
												billingAccountId,
												createdByUserId,
												conditionId: candidate.conditionId,
												yesTokenId: candidate.yesTokenId,
												noTokenId: candidate.noTokenId,
												config: policy.config,
											},
											facts,
											ledger: orderLedger,
											decisionWriter,
											slotCapacityUsd: getSlotCapacityUsd,
											plannerDigest:
												weatherParityRuntimeModule.WEATHER_PARITY_PLANNER_DIGEST,
											venue: {
												placeOrder: (intent, dispatchFence) =>
													executor.placeIntent(
														{
															...intent,
															attributes: {
																...intent.attributes,
																control_revision: control.revision,
															},
														},
														() =>
															current() &&
															helpers.isEnabled() &&
															(dispatchFence?.() ?? true),
													),
												cancelOrder: (orderId) =>
													executor.cancelOrderWithOutcome(orderId),
												...(cancelOrders
													? {
															cancelOrders: (orderIds) =>
																cancelOrders(orderIds),
														}
													: {}),
												getOrder: (orderId) => executor.getOrder(orderId),
												...(readTrades
													? {
															getOrderFillsFromTrades: (orderId, query) =>
																readTrades(orderId, query),
														}
													: {}),
											},
											executionMode: laneVenue,
											implementationRevision: revision,
											logger: providerLog,
										});
									return {
										stop: (mode) => slotJob.stop(mode),
									};
								},
							});
						return {
							activeConditionIds: () => laneHandle.activeConditionIds(),
							hasInitialPollCompleted: () =>
								laneHandle.hasInitialPollCompleted(),
							stop: async (mode) => {
								await laneHandle.stop(mode);
								await sources.close();
							},
						};
					},
				});
				_marketMakerQuoteStops.push(() => weatherParityControl.stop("handover"));
			} catch (err: unknown) {
				log.error(
					{
						event: EVENT_NAMES.POLY_WEATHER_PARITY_CONTROL,
						phase: "boot_failed",
						error_code: err instanceof Error ? err.name : "unknown",
					},
					"weather-parity control runtime boot failed — continuing without it",
				);
			}
		})();
		// poly.macro-parity control runtime (story.5078, subtask.5026). Leader
		// only, sibling to weather-parity and metar-lock; shares the unauth
		// Kalshi 6-series macro feed across scanner and slots with isolated
		// paper-only diagnostic_cross hard-block at boot and placeOrder fence.
		void (async () => {
			const current = () => epoch === _jobsEpoch;
			try {
				if (!current() || !env.DEPLOY_ENVIRONMENT) return;
				const deployEnvironment = env.DEPLOY_ENVIRONMENT;
				const revision = env.APP_BUILD_SHA ?? env.COGNI_REPO_SHA;
				if (!revision) return;
				const [
					macroParityRuntimeModule,
					macroParityJobModule,
					macroParityScannerModule,
					polymarketAdapterModule,
					selectorsModule,
					guardModule,
					gammaModule,
					paperModule,
					contractsModule,
					rewardsIncomeModule,
				] = await Promise.all([
					import("@/features/algorithms/macro-parity/runtime"),
					import("@/bootstrap/jobs/macro-parity-quote.job"),
					import("@/bootstrap/macro-parity-scanner"),
					import("@cogni/poly-market-provider/adapters/polymarket"),
					import("@/features/algorithms/selectors"),
					import("@/features/assignment-guards"),
					import("@/adapters/server/market-data/gamma-live-game"),
					import("@/features/paper-accounts"),
					import("@cogni/poly-node-contracts"),
					import("@/bootstrap/assignment-rewards-income"),
				]);
				if (!current()) return;
				const providerLog =
					log as unknown as import("@cogni/poly-market-provider").LoggerPort;
				const kalshiFeed =
					macroParityScannerModule.getSharedKalshiMacroFeed(providerLog);
				const scanner =
					macroParityScannerModule.getMacroParityScannerService(providerLog);
				const gamma = processSingleton(
					GAMMA_LIVE_GAME_CLIENT_KEY,
					() => new gammaModule.GammaLiveGameClient(),
				);
				const macroParityControl = asCaller(
					"macro-parity-control-runtime",
					macroParityRuntimeModule.startMacroParityControlRuntime,
				)({
					db: serviceDb,
					readDb: getServiceReadDb(),
					environment: deployEnvironment,
					leaderEpoch: epoch,
					buildSha: revision,
					current,
					leaderSession: () => _jobLeaderSession?.() ?? null,
					ledger: orderLedger,
					recoveryModes: async (account) => {
						const venue = await executionVenueResolver(account).catch(
							() => null,
						);
						return venue
							? [venue, venue === "live" ? "paper" : "live"]
							: ["live", "paper"];
					},
					readOpenOrdersForMode: (account, mode, exec) => {
						if (mode === "live") {
							return (async () =>
								(
									await (
										await import("@/bootstrap/poly-venue-open-orders")
									).readVenueOpenOrders(account)
								).orders.map((o) => ({ orderId: o.orderId })))();
						}
						return exec.listOpenOrders ? exec.listOpenOrders() : null;
					},
					inferRealizedFillSource: (mode, receipt) => {
						const fillSource = receipt.attributes?.realizedFillSource;
						if (
							fillSource === "clob_associated_trades" ||
							fillSource === "paper_order_receipt"
						) {
							return fillSource;
						}
						return mode === "paper" && fillSource === undefined
							? "paper_order_receipt"
							: undefined;
					},
					supportsTradeLookup: (mode, exec) =>
						mode === "live" &&
						typeof exec.getOrderFillsFromTrades === "function",
					supportsSimulatorLost: (mode) => mode === "paper",
					executor: (account, venue) =>
						polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
							account,
							venue,
						),
					emit: (fields, message) => log.info(fields, message),
					emitWarn: (fields, message) => log.warn(fields, message),
					bootLane: async (control, helpers) => {
						const parsedPolicy =
							contractsModule.MacroParityControlPolicySchema.safeParse(
								control.config,
							);
						if (!parsedPolicy.success) return undefined;
						const policy = parsedPolicy.data;
						if (policy.market.kind === "macro_parity_ranked_universe") {
							const resolvedSelector =
								selectorsModule.resolveMacroParityRankerVersion(
									policy.market.version,
								);
							if (!resolvedSelector) {
								return undefined;
							}
						}
						const { billingAccountId } = control;
						const laneVenue = await executionVenueResolver(
							billingAccountId,
						).catch(() => null);
						if (!current() || !laneVenue) return undefined;
						const isDiagnosticCross =
							policy.config.executionMode === "diagnostic_cross";
						if (
							isDiagnosticCross &&
							(deployEnvironment === "production" || laneVenue !== "paper")
						) {
							log.warn(
								{
									event: EVENT_NAMES.POLY_MACRO_PARITY_CONTROL,
									billing_account_id: billingAccountId,
									environment: deployEnvironment,
									lane_venue: laneVenue,
									revision: control.revision,
									phase: "diagnostic_cross_refused",
								},
								"macro-parity diagnostic_cross refused outside non-production paper venue",
							);
							return undefined;
						}
						const allowDiagnosticCross =
							isDiagnosticCross &&
							deployEnvironment !== "production" &&
							laneVenue === "paper";
						const createdByUserId =
							await paperModule.createPaperTenantUserResolver({
								db: serviceDb as unknown as Parameters<
									typeof paperModule.createPaperTenantUserResolver
								>[0]["db"],
								kind:
									laneVenue === "live"
										? paperModule.LIVE_CONNECTION_KIND
										: "paper",
							})(billingAccountId);
						if (!current() || !createdByUserId) return undefined;
						const sources = macroParityJobModule.createMacroParitySources({
							logger: providerLog,
							kalshiFeed,
						});
						let executor: Awaited<
							ReturnType<
								typeof polyTradeExecutorFactory.getPolyTradeExecutorForVenue
							>
						>;
						try {
							executor =
								await polyTradeExecutorFactory.getPolyTradeExecutorForVenue(
									billingAccountId,
									laneVenue,
								);
						} catch (error) {
							await sources.close().catch(() => {});
							throw error;
						}
						if (!current()) {
							await sources.close().catch(() => {});
							return undefined;
						}
						const decisionWriter = processSingleton(
							DECISION_BATCH_WRITER_KEY,
							() =>
								createDecisionBatchWriter({
									flush: (rows) => orderLedger.writeDecisionBatch(rows),
									logger: providerLog,
								}),
						);
						_decisionWriter = decisionWriter;
						const guardLimits = {
							...policy.risk,
							startMs: control.riskStart.getTime(),
						};
						const guard = guardModule.createAssignmentRiskGuard({
							limits: guardLimits,
							read: guardModule.createAssignmentRiskReader({
								limits: guardLimits,
								algorithmId: contractsModule.MACRO_PARITY_ALGORITHM_ID,
								...rewardsIncomeModule.createAssignmentRewardsIncomeDeps({
									getSql: () => getServiceReadDb().$client,
									billingAccountId,
									walletAddress: executor.funderAddress,
									logger: providerLog,
								}),
								exposureWindows: (args) =>
									orderLedger.readMakerAlgorithmExposureWindows
										? orderLedger.readMakerAlgorithmExposureWindows({
												billing_account_id: billingAccountId,
												created_by_user_id: createdByUserId,
												...args,
											})
										: orderLedger
												.forTenant({
													billing_account_id: billingAccountId,
													created_by_user_id: createdByUserId,
												})
												.algorithmExposureWindows(args),
								readMarks: (conditionIds) => gamma.readMarkets(conditionIds),
							}),
						});
						const assignmentId = `macro-parity:${deployEnvironment}`;
						const laneHandle = macroParityRuntimeModule.startMacroParityLane({
							billingAccountId,
							assignmentId,
							policy,
							guard,
							isCurrent: () => current() && helpers.isEnabled(),
							logger: providerLog,
							onSlate: helpers.reportSlate,
							getCandidates: async ({ version, held, liveSlots, limit }) => {
								const out = await scanner.getCandidates({
									version,
									held,
									liveSlots,
									limit,
								});
								if (!out.ok) return null;
								return {
									selectorVersion: out.snapshot.selectorVersion,
									scanComplete: out.snapshot.scanComplete,
									warnings: out.snapshot.warnings,
									pagesFetched: out.snapshot.pagesFetched,
									eventsScanned: out.snapshot.eventsScanned,
									candidates: out.snapshot.candidates.map((c) => ({
										conditionId: c.item.conditionId,
										rank: c.rank,
										eventId: c.item.eventId,
										eventSlug: c.item.eventSlug,
										seriesTicker: c.seriesTicker,
										kalshiEventTicker: c.kalshiEventTicker,
										bracketLabel: c.item.bracketLabel,
										bracket: {
											op: c.parsedBracket.op,
											lo10: c.parsedBracket.lo10,
											hi10: c.parsedBracket.hi10,
											...(c.parsedBracket.unit !== undefined
												? { unit: c.parsedBracket.unit }
												: {}),
										},
										yesTokenId: c.item.yesTokenId,
										noTokenId: c.item.noTokenId,
										tickSize: c.item.tickSize,
										minOrderShares: c.item.minOrderShares,
										feeDescriptor: c.feeDescriptor,
										polyCloseUtcMs: c.item.polyCloseUtcMs,
										kalshiCloseUtcMs: c.kalshiCloseUtcMs,
										liquidityUsd: c.item.liquidityUsd,
										spreadCents: c.item.spreadCents,
										question: c.item.question,
										umaDisputed: c.item.umaDisputed,
										pendingReview: c.item.pendingReview,
									})),
								};
							},
							startSlot: async ({ candidate, getSlotCapacityUsd }) => {
								const facts = sources.createFeed({
									conditionId: candidate.conditionId,
									eventId: candidate.eventId,
									eventSlug: candidate.eventSlug,
									bracketLabel: candidate.bracketLabel,
									seriesTicker: candidate.seriesTicker,
									kalshiEventTicker: candidate.kalshiEventTicker,
									bracket: candidate.bracket,
									yesTokenId: candidate.yesTokenId,
									noTokenId: candidate.noTokenId,
									polyCloseUtcMs: candidate.polyCloseUtcMs,
									kalshiCloseUtcMs: candidate.kalshiCloseUtcMs,
									umaDisputed: candidate.umaDisputed,
									pendingReview: candidate.pendingReview,
									initialTickSize: candidate.tickSize,
									initialMinOrderShares: candidate.minOrderShares,
									initialFeeDescriptor: candidate.feeDescriptor,
								});
								const cancelOrders = executor.cancelOrdersWithOutcome;
								const readTrades = executor.getOrderFillsFromTrades;
								const slotJob = macroParityJobModule.startMacroParityQuoteJob({
									assignment: {
										assignmentId,
										billingAccountId,
										createdByUserId,
										conditionId: candidate.conditionId,
										yesTokenId: candidate.yesTokenId,
										noTokenId: candidate.noTokenId,
										config: policy.config,
									},
									facts,
									ledger: orderLedger,
									decisionWriter,
									slotCapacityUsd: getSlotCapacityUsd,
									allowDiagnosticCross,
									plannerDigest:
										macroParityRuntimeModule.MACRO_PARITY_PLANNER_DIGEST,
									venue: {
										placeOrder: (intent, dispatchFence) => {
											if (
												!allowDiagnosticCross &&
												(intent.attributes?.light_leg_take === true ||
													intent.attributes?.placement === "market_fok" ||
													polymarketAdapterModule.isTakerOptIn(intent))
											) {
												return Promise.reject(
													new Error("macro_parity_diagnostic_cross_disallowed"),
												);
											}
											return executor.placeIntent(
												{
													...intent,
													attributes: {
														...intent.attributes,
														control_revision: control.revision,
													},
												},
												() =>
													current() &&
													helpers.isEnabled() &&
													(dispatchFence?.() ?? true),
											);
										},
										cancelOrder: (orderId) =>
											executor.cancelOrderWithOutcome(orderId),
										...(cancelOrders
											? {
													cancelOrders: (orderIds) => cancelOrders(orderIds),
												}
											: {}),
										getOrder: (orderId) => executor.getOrder(orderId),
										...(readTrades
											? {
													getOrderFillsFromTrades: (orderId, query) =>
														readTrades(orderId, query),
												}
											: {}),
									},
									executionMode: laneVenue,
									implementationRevision: revision,
									logger: providerLog,
								});
								return {
									stop: (mode) => slotJob.stop(mode),
								};
							},
						});
						return {
							activeConditionIds: () => laneHandle.activeConditionIds(),
							hasInitialPollCompleted: () =>
								laneHandle.hasInitialPollCompleted(),
							stop: async (mode) => {
								await laneHandle.stop(mode);
								await sources.close();
							},
						};
					},
				});
				_marketMakerQuoteStops.push(() => macroParityControl.stop("handover"));
			} catch (err: unknown) {
				log.error(
					{
						event: EVENT_NAMES.POLY_MACRO_PARITY_CONTROL,
						phase: "boot_failed",
						error_code: err instanceof Error ? err.name : "unknown",
					},
					"macro-parity control runtime boot failed — continuing without it",
				);
			}
		})();
		}); // ─── end startBackgroundJobs ─────────────────────────────────────────

	// Stop everything startBackgroundJobs started, including the per-tenant
	// redeem pipelines whose handles live in this closure. stopAllJobHandles()
	// bumps _jobsEpoch first, so any job boot still in flight self-cancels.
	const stopBackgroundJobs = (): void => {
		stopAllJobHandles();
		if (_decisionWriter) {
			const writer = _decisionWriter;
			_decisionWriter = null;
			clearProcessSingleton(DECISION_BATCH_WRITER_KEY);
			_quoteStopDrain = _quoteStopDrain
				.then(() => writer.stop())
				.catch(() => {});
		}
		for (const handles of redeemPipelines.values()) {
			try {
				handles.stop();
			} catch {
				// Best-effort.
			}
		}
		redeemPipelines.clear();
		for (const handles of mergePipelines.values()) {
			try {
				handles.stop();
			} catch {
				// Best-effort.
			}
		}
		mergePipelines.clear();
	};
	_stopBackgroundJobs = stopBackgroundJobs;

	// task.5016 — single-writer gate for the seam above. Default ON: only the
	// pod holding pg_try_advisory_lock(hashtext('poly:job-runner')) — taken on
	// a DEDICATED max:1 connection, never the shared pools — runs background
	// jobs; other pods stand by and retry, promoting automatically when the
	// leader dies (session death releases the lock server-side). OFF is the
	// single-pod kill-switch: jobs start unconditionally, pre-task.5016
	// behavior. NOTE: this elects WRITERS only — the in-process dashboard
	// coalesce caches stay per-replica (perf-only degradation; see
	// dashboard-route-cache.ts).
	if (!env.JOB_LEADER_ELECTION_ENABLED) {
		log.info(
			{ event: "jobs.leader_election.disabled" },
			"JOB_LEADER_ELECTION_ENABLED=false — starting background jobs unconditionally (single-pod mode)",
		);
		startBackgroundJobs();
	} else {
		const elector = startJobLeaderElector({
			createSession: () =>
				createJobLeaderLockSession({
					connectionString: env.DATABASE_SERVICE_URL,
					// QUALIFIED_BUILD_LEADS (task.1791071116): a newer build takes the
					// job-runner lock once the operator qualifies it, instead of after
					// the old pod retires (~10–12 min, bluegreen-job-leader-lag).
					...(env.APP_BUILD_SHA ? { build: env.APP_BUILD_SHA } : {}),
				}),
			startJobs: startBackgroundJobs,
			stopJobs: stopBackgroundJobs,
			logger: log.child({ component: "job-leader-elector" }),
			instanceId: `${hostname()}#${process.pid}`,
			qualifiedIat: qualifiedLeadershipIat,
			onQualified: onQualifiedForLeadership,
			drainJobs: async () => {
				await _quoteStopDrain;
			},
		});
		_jobLeaderElectorStop = elector.stop;
		_jobLeaderSession = elector.leaderSession;
		// Release the advisory lock promptly on graceful shutdown so a standby
		// pod promotes immediately instead of waiting for TCP keepalive to
		// notice the dead session.
		const stopElectorOnExit = () => {
			void elector.stop();
		};
		process.on("SIGTERM", stopElectorOnExit);
		process.on("SIGINT", stopElectorOnExit);
	}

	// User-facing scheduling (appDb, RLS enforced)
	const executionGrantPort = new DrizzleExecutionGrantUserAdapter(
		db,
		log.child({ component: "DrizzleExecutionGrantUserAdapter" }),
	);
	const scheduleManager = new DrizzleScheduleUserAdapter(
		db,
		scheduleControl,
		executionGrantPort,
		log.child({ component: "DrizzleScheduleUserAdapter" }),
	);

	const scheduleRunReader = new PostgresScheduleRunReader(db.$client);

	// Worker scheduling (serviceDb, BYPASSRLS)
	const executionGrantWorkerPort = new DrizzleExecutionGrantWorkerAdapter(
		serviceDb,
		log.child({ component: "DrizzleExecutionGrantWorkerAdapter" }),
	);
	const graphRunRepository = new DrizzleGraphRunAdapter(
		serviceDb,
		log.child({ component: "DrizzleGraphRunAdapter" }),
	);

	// Execution request port (not user-scoped — exempt from RLS)
	const executionRequestPort = new DrizzleExecutionRequestAdapter(
		db,
		log.child({ component: "DrizzleExecutionRequestAdapter" }),
	);

	// MetricsCapability for AI tools (requires PROMETHEUS_URL)
	const metricsCapability = createMetricsCapability(env);

	// WebSearchCapability for AI tools (requires NODE_TAVILY_API_KEY)
	const webSearchCapability = createWebSearchCapability(env);

	// RepoCapability for AI tools (requires COGNI_REPO_PATH)
	const repoCapability = createRepoCapability(env);

	// Deployed work items are Dolt-backed. When the hub is unavailable, fail
	// closed instead of silently writing ephemeral markdown inside the pod.
	let workItemAdapter: RuntimeWorkItemAdapter =
		createUnavailableWorkItemAdapter();
	const workItemCommand = createUnavailableWorkItemCommand();

	// ScheduleCapability for AI tools (reads actorUserId from ALS at invocation time)
	const scheduleCapability = createScheduleCapability({
		scheduleManager,
		getOrCreateBillingAccountId: async (userId) => {
			const accountService = new UserDrizzleAccountService(
				db,
				userId,
				financialLedger,
			);
			const account = await accountService.getOrCreateBillingAccountForUser({
				userId: userId as string,
			});
			return account.id;
		},
	});

	// KnowledgeCapability + EdoCapability for AI tools (require DOLTGRES_URL)
	let goalMetrics: MetricService | undefined;
	/** bug.5137: the knowledge Doltgres client, for the market-delta writer's spec read. */
	let metricSpecSql: import("postgres").Sql | undefined;
	let knowledgeCapability: KnowledgeCapability;
	let edoCapability: EdoWriteCapability;
	let knowledgeContributionService: ContributionService | undefined;
	let knowledgeStorePort: KnowledgeStorePort | undefined;
	let workItemArtifacts: WorkItemArtifactDeps | undefined;
	// story.0033: the work-items `moves` ports over this node's metrics service.
	// `goalMetrics` and `knowledgeStorePort` are assigned below and read only at call time.
	const moveMetrics = createMoveMetricPorts(
		() => goalMetrics,
		() => knowledgeStorePort,
	);
	if (env.DOLTGRES_URL) {
		const doltgresUrl = env.DOLTGRES_URL;
		const doltClient = buildDoltgresClient({
			connectionString: doltgresUrl,
			applicationName: `cogni_knowledge_${env.SERVICE_NAME ?? "app"}`,
		});
		const buildWorkItemClient = () =>
			buildDoltgresClient({
				connectionString: doltgresUrl,
				applicationName: `cogni_work_items_${env.SERVICE_NAME ?? "app"}`,
				max: 1,
			});
		// bug.5078: optional pin of the repository whose PRs are code deliverables. Unset (runtime env is operator
		// custody and not provisioned everywhere) the gate accepts a PR on any github.com repo; say so once, never silently.
		const prRepos = resolveWorkItemsPrRepos(env.WORK_ITEMS_PR_REPO);
		if (!prRepos.repos.length) {
			log.warn(
				{
					event: EVENT_NAMES.ADAPTER_WORK_ITEMS_PR_REPO_UNPINNED,
					reason: prRepos.reason,
				},
				"work items accept a pull request of any github.com repository as a code deliverable; set WORK_ITEMS_PR_REPO=owner/repo to pin one",
			);
		}
		// A malformed entry is never pinned, even beside valid ones: say which, so a typo does not silently narrow the pin.
		if (prRepos.ignored.length) {
			log.warn(
				{
					event: EVENT_NAMES.ADAPTER_WORK_ITEMS_PR_REPO_IGNORED,
					ignored: prRepos.ignored,
					pinned: prRepos.repos,
				},
				"WORK_ITEMS_PR_REPO entries that are not owner/repo were ignored",
			);
		}
		const workItemClient = buildWorkItemClient();
		// task.1791071023: claims live in Postgres `work_item_leases` on the service-role pool (RLS denies the app
		// role), composed over Doltgres content exactly as node-template does.
		workItemAdapter = createPolyWorkItemStore(
			workItemClient,
			new PostgresWorkItemLeaseAdapter(serviceDb.$client, {
				logger: log.child({ component: "postgres-work-item-leases" }),
			}),
			log.child({ component: "doltgres-work-items" }),
			{
				recreateClient: buildWorkItemClient,
				// task.0086: pins a patch's cites to commits with lock-free reads on the
				// knowledge pool, never on the writer connection that holds the lock.
				entryResolver: createDoltgresEntryResolver(doltClient),
				// story.0033: a `moves` entry pins the metric's latest good observation as its baseline.
				metricBaseline: moveMetrics.baselines,
				// bug.5078: the status gates read a PR's head and merge state (before the writer lock) through the
				// node's unauthenticated GitHub read, and an inbox's head and merge state locally on the knowledge pool.
				prFacts: createPrFactsPort(createGithubReadVcsCapability()),
				inboxes: createDoltgresInboxStates(doltClient),
				rankPolicy: workItemRankPolicy,
				...(prRepos.repos.length ? { prRepos: prRepos.repos } : {}),
				// bug.5077: the story needs_validation gate accepts a build artifact only from this hub's own origin.
				...(env.APP_BASE_URL
					? { hubOrigin: new URL(env.APP_BASE_URL).origin }
					: {}),
			},
		);
		// bug.5077: the artifacts route and the status-move gate share the content adapter's insert-only store.
		workItemArtifacts = workItemAdapter.artifacts
			? {
					items: workItemAdapter,
					artifacts: workItemAdapter.artifacts,
					// A build subject names its origin; only this hub's own is accepted.
					ownOrigin: env.APP_BASE_URL,
				}
			: undefined;
		const createKnowledgeBranchClient = () =>
			buildDoltgresClient({
				connectionString: doltgresUrl,
				applicationName: `cogni_knowledge_branch_${env.SERVICE_NAME ?? "app"}`,
				max: 1,
			});
		const knowledgeWriter = new DoltBranchSessionRunner(
			createKnowledgeBranchClient(),
			{
				writerProtocol: "database",
				logger: log,
				recreateClient: createKnowledgeBranchClient,
			},
		);
		const knowledgePort = new DoltgresKnowledgeStoreAdapter({
			sql: doltClient,
			writerSession: knowledgeWriter,
		});
		knowledgeStorePort = knowledgePort;
		metricSpecSql = doltClient;
		// task.1791071152: one net P&L reader serves poly.algorithm-net-pnl@1 and the hosted twin delta.
		const algorithmNetPnlReader = createNodeAiAlgorithmNetPnlReader({
			db: getAppDb,
			log,
		});
		const twinBinding = twinFollowBindingFor(env.DEPLOY_ENVIRONMENT);
		const twinJournalReader = createNodeAiTwinJournalReader({ db: getAppDb });
		const twinCalculators = twinBinding
			? [
					createTwinVersionSkewCalculator({
						environment: env.DEPLOY_ENVIRONMENT ?? "unknown",
						readJournal: twinJournalReader,
					}),
					createTwinHostedDeltaCalculator({
						environment: env.DEPLOY_ENVIRONMENT ?? "unknown",
						sourceEnvironment: twinBinding.sourceEnvironment,
						fetchStamp: () =>
							fetchTwinStamp(`${twinBinding.sourceUrl}?settled=1`),
						readTwin: algorithmNetPnlReader,
						readJournal: twinJournalReader,
					}),
					createTwinHostedDeltaV2Calculator({
						environment: env.DEPLOY_ENVIRONMENT ?? "unknown",
						sourceEnvironment: twinBinding.sourceEnvironment,
						fetchStamp: (window) =>
							fetchTwinStamp(
								`${twinBinding.sourceUrl}?settled=1&window=${window}`,
							),
						readTwin: algorithmNetPnlReader,
						readJournal: twinJournalReader,
					}),
				]
			: [];
		// task.1791071142 part A + task.1791071199 part B: the production maker's replay fidelity
		// rows read `poly_twin_replay_orders` (service-only) plus `poly_order_trades` /
		// `poly_algorithm_controls` on the service pool. Empty replay windows report `source_absent`
		// truthfully, never 0.
		const twinFidelityCalculator = createTwinFidelityCalculator({
			readReplay: createTwinReplayReader({ sql: serviceDb.$client }),
			readLiveState: createTwinLiveStateReader({
				sql: serviceDb.$client,
				environment: env.DEPLOY_ENVIRONMENT ?? "unknown",
			}),
		});
		goalMetrics = createGoalMetrics({
			knowledgeSql: doltClient,
			observationsSql: serviceDb.$client,
			environment: env.DEPLOY_ENVIRONMENT ?? "unknown",
			// Compute receipts and skipped invalid definitions must reach Loki.
			log: (event) => log.info(event, "metric.event"),
			metricsQuery,
			// story.5031 S4b: poly.market-delta@2 reads the saved-rows capability as node-ai (app role).
			marketDeltaReader: createNodeAiMarketDeltaReader({
				db: getAppDb,
				log,
			}),
			// task.1791071044: poly.algorithm-net-pnl@1 reads the ledger capability as node-ai (app role).
			algorithmNetPnlReader,
			// task.1791071281: poly.maker-execution-health@1 reads poly_copy_trade_fills as node-ai (app role, agent_has_scope).
			makerExecutionHealthReader: createNodeAiMakerExecutionHealthReader({
				db: getAppDb,
			}),
			// task.1791071317: poly.backtest-health@1 reads poly_backtest_runs (service-only) on the service pool.
			backtestHealthReader: createBacktestHealthReader({
				sql: serviceDb.$client,
				environment: env.DEPLOY_ENVIRONMENT ?? "unknown",
			}),
			// task.1791071327: poly.backtest-accuracy@1 reads poly_backtest_calibrations (service-only) on the service pool.
			backtestAccuracyReader: createBacktestAccuracyReader({
				sql: serviceDb.$client,
				environment: env.DEPLOY_ENVIRONMENT ?? "unknown",
			}),
			// bug.5326: poly.db-runway@2 reads poly_db_storage_samples (service-only table) on the service pool, bounded
			// by statement_timeout 2 s and a 2.5 s acquire-and-run timer. Not service-read: see db-runway-samples-reader.ts.
			dbRunwaySamplesReader: createDbRunwaySamplesReader({
				sql: serviceDb.$client,
			}),
			twinCalculators: [...twinCalculators, twinFidelityCalculator],
		});
		knowledgeCapability = createKnowledgeCapability(knowledgePort);
		const listGoals =
			knowledgeCapability.listActiveGoals?.bind(knowledgeCapability);
		if (listGoals)
			knowledgeCapability.listActiveGoals = async () => {
				const goals = await listGoals();
				return Promise.all(
					goals.map(async (goal) => {
						const row = await knowledgePort.getKnowledge(goal.id);
						// Invalid stored bindings never break the goal list.
						const parsed = KpiBindingsSchema.safeParse(row?.kpiBindings ?? []);
						const bindings = parsed.success ? parsed.data : [];
						return {
							...goal,
							kpis:
								bindings.length && goalMetrics
									? await goalMetrics.bindings(bindings, {
											deadline: goal.evaluateAt,
										})
									: [],
						};
					}),
				);
			};
		const edoResolver = new DoltgresEdoResolverAdapter({
			sql: doltClient,
			store: knowledgePort,
		});
		edoCapability = createEdoCapability(knowledgePort, edoResolver);
		const contributionPort = new DoltgresKnowledgeContributionAdapter({
			sql: doltClient,
			writerSession: knowledgeWriter,
			logger: log,
		});
		// Optional post-merge mirror to DoltHub (task.5069). Disabled when
		// DOLTHUB_REMOTE_URL is unset. Gate-by-secret-presence follows the
		// established pattern (Langfuse, Privy, PostHog) — DOLTHUB_REMOTE_URL
		// is only granted to the production GitHub Environment Secret scope, so
		// candidate-a/preview boot with the hook undefined and never push. v0
		// invariant: prod is the only writer. Bootstrap: see
		// https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/runbooks/dolthub-remote-bootstrap.md.
		const remoteUrl = env.DOLTHUB_REMOTE_URL;
		const pushMainOnMerge = remoteUrl
			? wrapPushSafe(
					createDoltgresPusher({
						sql: doltClient,
						remoteName: "origin",
						remoteUrl,
					}),
					{
						onSuccess: () => log.info({ remote: remoteUrl }, "dolthub_push_ok"),
						onFailure: (err) =>
							log.warn({ err, remote: remoteUrl }, "dolthub_push_failed"),
					},
				)
			: undefined;
		knowledgeContributionService = createContributionService({
			port: contributionPort,
			// ONE_ADMIN_CHECK (bug.5677): who may merge or close another's inbox is decided by `agentAuthority.adminCheck`
			// alone, for a session and a bearer alike, so the kind gate is open and `nodeAdmin` below is the gate.
			canMergeKnowledge: () => true,
			rateLimit: { maxOpenPerPrincipal: 10 },
			// Contribution write pipeline: shape + no_human_quotes edit gates plus
			// same-hub ToC-to-citations parity enforcement (`toc_parity`).
			// Provenance is stamped by the adapter (`source_type='external'`,
			// `source_ref='contribution:<id>:<seq>'`), so the provenance gate stays
			// on internal `core__knowledge_write` where callers control those fields.
			gates: V0_CONTRIBUTION_EDIT_GATES,
			enforceTocParity: true,
			nodeAdmin: createAdminCheckNodeAdminAuthority(
				() => agentAuthority.adminCheck,
			),
			...(pushMainOnMerge ? { pushMainOnMerge } : {}),
		});
		log.info(
			{ dolthubMirror: Boolean(env.DOLTHUB_REMOTE_URL) },
			"Knowledge store + EDO capability configured (Doltgres)",
		);
	} else {
		const notConfigured = () => {
			throw new Error("KnowledgeCapability not configured. Set DOLTGRES_URL.");
		};
		knowledgeCapability = {
			search: notConfigured,
			list: notConfigured,
			get: notConfigured,
			write: notConfigured,
		};
		edoCapability = {
			hypothesize: notConfigured,
			decide: notConfigured,
			recordOutcome: notConfigured,
			getChain: notConfigured,
		};
		knowledgeContributionService = undefined;
		knowledgeStorePort = undefined;
		log.warn("Knowledge store not configured (DOLTGRES_URL not set)");
	}

	// ACTING_PRINCIPAL_FOR_WRITES (task.0133): every tool write of the work-item capability is attributed here, and only here: see `createWorkItemWriters` in `@cogni/work-items`.
	// `workItemAdapter` is reassigned above when Doltgres is configured, so the store is read at call time.
	const workItemWriters = createWorkItemWriters({
		log,
		scope: getExecutionScope,
		traceId: getCurrentTraceId,
		store: () => workItemAdapter,
		artifacts: () => workItemArtifacts,
	});
	const workItemCapability = createWorkItemCapability({
		workItemQuery: workItemAdapter,
		workItemCommand,
		moveReadings: moveMetrics.readings,
		// task.0118: first page of an item's citation links, the same read the UI and the route use.
		links: createCitationLinksPort(() => knowledgeStorePort),
		log: (event) => log.warn(event, "work.items.envelope_degraded"),
		backlogWriter: workItemWriters.backlogWriter,
		rankPolicy: workItemRankPolicy,
	});

	// ACTING_PRINCIPAL_FOR_WRITES (task.0133): a tool never builds an attribution; the host binds the run's at each call.
	const edoToolCapability: EdoCapability = bindEdoToolCapability(
		edoCapability,
		runAttribution,
	);

	// ToolSource with real implementations (per CAPABILITY_INJECTION)
	const toolBindings = createToolBindings({
		nodePublicOrigin: env.APP_BASE_URL,
		knowledgeCapability,
		edoCapability: edoToolCapability,
		metricsCapability,
		webSearchCapability,
		repoCapability,
		scheduleCapability,
		vcsCapability: stubVcsCapability,
		workItemCapability,
		sandboxShellCapability: createSandboxShellCapability(env),
	});
	const goalProgress = createGoalProgressReader({
		metrics: () => goalMetrics,
		knowledge: () => knowledgeStorePort,
		// Same fallback as createGoalMetrics, so payload environment == observation scope.
		environment: env.DEPLOY_ENVIRONMENT ?? "unknown",
	});
	const metricTools = createGoalMetricTools({
		metrics: () => goalMetrics,
		goalProgress,
	});
	const toolSource = createBoundToolSource([...POLY_CORE_TOOL_BUNDLE], {
		...toolBindings,
		...metricTools.bindings,
	});

	// One authority: its permission catalog derives from the tool contracts (DECLARED_ONCE_SHOWN_EVERYWHERE).
	const agentAuthority = createAgentToolAuthority({
		// Service role: agent_roles / agent_principals are deny-all for the app role.
		sql: serviceDb.$client as unknown as AgentAuthoritySql,
		nodeAdmin: createApproversNodeAdminAuthority(),
		log,
		toolBundle: [...POLY_CORE_TOOL_BUNDLE],
		// NO_NESTED_SERVICE_CONNECTION (bug.5084): the authority calls this INSIDE its own service-role transaction, which holds the
		// service pool's connection (pool max 1 on shared-tier lanes). A service-pool query here waits for itself until the
		// connection closes (30 s, 503 on Approve). The person's own (app_user) pool is a separate connection and is the right plane.
		ensureBillingAccount: async (userId) => {
			const own = new UserDrizzleAccountService(
				db,
				toUserId(userId),
				financialLedger,
			);
			return (await own.getOrCreateBillingAccountForUser({ userId })).id;
		},
	});
	const nodeAdminPort = createNodeAdminPort(agentAuthority);
	const serviceLinksConfig = loadServiceLinksConfig({
		environment: env.DEPLOY_ENVIRONMENT,
		repoRoot: env.COGNI_REPO_ROOT,
		log,
	});
	const serviceAuth = createServiceAuth({
		trustedHomes: serviceLinksConfig.trustedHomes,
		nodeId,
		log,
	});

	// Config: rethrow in dev/test for diagnosis, respond_500 in production for safety
	const config: ContainerConfig = {
		unhandledErrorPolicy: env.isProd ? "respond_500" : "rethrow",
		// Rate limit bypass: only enabled in test mode (APP_ENV=test)
		// Security: Production builds will never enable bypass regardless of header
		rateLimitBypass: {
			enabled: env.isTestMode,
			headerName: "x-stack-test",
			headerValue: "1",
		},
		// Deploy environment for metrics/logging
		DEPLOY_ENVIRONMENT: env.DEPLOY_ENVIRONMENT ?? "local",
	};

	// OperatorWallet: test uses fake, production uses Privy (optional — only when configured)
	const operatorWalletConfig = getOperatorWalletConfig();
	const operatorWallet: OperatorWalletPort | undefined = env.isTestMode
		? getTestOperatorWallet()
		: (() => {
				if (
					!env.PRIVY_APP_ID ||
					!env.PRIVY_APP_SECRET ||
					!env.PRIVY_SIGNING_KEY
				) {
					return undefined;
				}
				if (!operatorWalletConfig) {
					log.warn(
						"PRIVY_APP_ID set but operator_wallet missing from repo-spec — skipping operator wallet",
					);
					return undefined;
				}
				const treasuryAddress = getDaoTreasuryAddress();
				if (!treasuryAddress) {
					log.warn(
						"operator_wallet configured but governance.dao_contract missing — skipping operator wallet",
					);
					return undefined;
				}
				const paymentConfig = getPaymentConfig();
				if (!paymentConfig) {
					log.warn(
						"PRIVY_APP_ID set but payments_in missing from repo-spec — run `pnpm node:activate-payments`",
					);
					return undefined;
				}
				if (!env.EVM_RPC_URL) {
					log.warn(
						"PRIVY_APP_ID set but EVM_RPC_URL missing — operator wallet requires RPC for tx confirmation",
					);
					return undefined;
				}
				// Steward wallet is optional — when payments_out is absent the adapter
				// fails closed on withdrawToSteward but inbound/distribute still work.
				const stewardWalletConfig = getStewardWalletConfig();
				return new PrivyOperatorWalletAdapter({
					appId: env.PRIVY_APP_ID,
					appSecret: env.PRIVY_APP_SECRET,
					signingKey: env.PRIVY_SIGNING_KEY,
					expectedAddress: operatorWalletConfig.address,
					splitAddress: paymentConfig.receivingAddress,
					treasuryAddress,
					markupPpm: numberToPpm(env.USER_PRICE_MARKUP_FACTOR),
					revenueSharePpm: numberToPpm(env.SYSTEM_TENANT_REVENUE_SHARE),
					maxTopUpUsd: env.OPERATOR_MAX_TOPUP_USD,
					rpcUrl: env.EVM_RPC_URL,
					...(stewardWalletConfig
						? { stewardAddress: stewardWalletConfig.address }
						: {}),
				});
			})();

	// ProviderFunding (OpenRouter/Coinbase top-up) was retired — OpenRouter 410'd
	// programmatic crypto top-up. Outbound vendor funding now flows through the
	// operator wallet's withdrawToSteward + a manual human checkout. The post-credit
	// chain here is now just inbound credit + Split distribute (treasurySettlement below).

	// Connection broker — BYO-AI credential resolution
	// Undefined when CONNECTIONS_ENCRYPTION_KEY not set
	const connectionBroker: ConnectionBrokerPort | undefined = (() => {
		if (!env.CONNECTIONS_ENCRYPTION_KEY) return undefined;
		const keyBuf = Buffer.from(env.CONNECTIONS_ENCRYPTION_KEY, "hex");
		if (keyBuf.length !== 32) {
			log.warn(
				"CONNECTIONS_ENCRYPTION_KEY must be 64 hex chars (32 bytes). BYO-AI disabled.",
			);
			return undefined;
		}
		return new DrizzleConnectionBrokerAdapter({
			db: db as unknown as import("drizzle-orm/node-postgres").NodePgDatabase,
			encryptionKey: keyBuf,
			encryptionKeyId: "v1",
			log,
		});
	})();

	// Redis client for run event streaming (ephemeral stream plane)
	// Per REDIS_IS_STREAM_PLANE: only transient data, no durable state
	const redisClient = createStreamRedisClient(env.REDIS_URL);
	const runStream = new RedisRunStreamAdapter(redisClient);
	const nodeStream = new RedisNodeStreamAdapter(redisClient);

	// Process health publisher (node-local metrics only — external sources use Temporal)
	const publisherAbort = new AbortController();
	process.on("SIGTERM", () => publisherAbort.abort());
	process.on("SIGINT", () => publisherAbort.abort());
	startProcessHealthPublisher({
		port: nodeStream,
		streamKey: `node:${nodeId}:events`,
		signal: publisherAbort.signal,
		logger: log,
		environment: env.DEPLOY_ENVIRONMENT ?? "local",
	});

	return {
		log,
		config,
		llmService,
		accountsForUser: (userId: UserId) =>
			new UserDrizzleAccountService(db, userId, financialLedger),
		serviceAccountService,
		clock,
		paymentAttemptsForUser: (userId: UserId) =>
			new UserDrizzlePaymentAttemptRepository(db, userId),
		paymentAttemptServiceRepository,
		onChainVerifier,
		evmOnchainClient,
		paymentRailsActive: !!getPaymentConfig(),
		metricsQuery,
		treasuryReadPort,
		aiTelemetry,
		langfuse,
		nodeId,
		scheduleControl,
		executionGrantPort,
		executionGrantWorkerPort,
		executionRequestPort,
		graphRunRepository,
		scheduleManager,
		scheduleRunReader,
		metricsCapability,
		goalMetrics,
		goalProgress,
		webSearchCapability,
		repoCapability,
		toolSource,
		knowledgeContributionService,
		knowledgeStorePort,
		edoCapability,
		threadPersistenceForUser: (userId: UserId) =>
			new DrizzleThreadPersistenceAdapter(db, userActor(userId)),
		governanceStatus: new DrizzleGovernanceStatusAdapter(
			db,
			userActor(toUserId(COGNI_SYSTEM_PRINCIPAL_USER_ID)),
		),
		attributionStore: new DrizzleAttributionAdapter(serviceDb, getScopeId()),
		workItemQuery: workItemAdapter,
		workItemCommand,
		doltgresWorkItems: workItemAdapter,
		workItemArtifacts,
		workItemRankPolicy,
		runStream,
		nodeStream,
		get webhookRegistrations() {
			return getWebhookRegistrations();
		},
		get registries() {
			return getCollectRegistries();
		},
		// Collect over webhook-delivered receipts: reuse the webhook-only registrations.
		// No poll adapter → runCollectPass skips polling and selects delivered receipts.
		get sourceRegistrations() {
			return getWebhookRegistrations();
		},
		financialLedger,
		operatorWallet,
		treasurySettlement: operatorWallet
			? new SplitTreasurySettlementAdapter(operatorWallet, USDC_TOKEN_ADDRESS)
			: undefined,
		connectionBroker,
		serviceDb,
		sharedScheduleCapability: scheduleCapability,
		agentAuthority,
		serviceAuth,
		nodeAdminPort,
		orderLedger,
		getBoundedPaperExecutor: polyTradeExecutorFactory.getBoundedPaperExecutor,
		redeemPipelineFor: (billingAccountId: string) =>
			redeemPipelines.get(billingAccountId),
		invalidatePolyTradeExecutorFor(billingAccountId: string) {
			polyTradeExecutorFactory?.invalidatePolyTradeExecutorFor(
				billingAccountId,
			);
		},
		// Multi-provider model ports
		...(() => {
			const platformProvider = new PlatformModelProvider(llmService);
			// Parse MCP server config for Codex native MCP support (bug.0232).
			// parseMcpConfigFromEnv is synchronous (reads file + env vars).
			const codexMcpConfig = mcpServersToCodexConfig(parseMcpConfigFromEnv());
			const codexProvider = new CodexModelProvider(codexMcpConfig);
			const openAiCompatibleProvider = new OpenAiCompatibleModelProvider(
				connectionBroker,
				resolveAppDb,
			);
			const providers = [
				platformProvider,
				codexProvider,
				openAiCompatibleProvider,
			];
			return {
				modelCatalog: new AggregatingModelCatalog(providers),
				providerResolver: new ProviderResolver(providers),
			};
		})(),
	};
}

/**
 * Resolves dependencies for AI adapter construction.
 * Used by graph-executor.factory.ts.
 */
export function resolveAiAdapterDeps(userId: UserId): AiAdapterDeps {
	const container = getContainer();
	return {
		llmService: container.llmService,
		accountService: container.accountsForUser(userId),
		clock: container.clock,
		aiTelemetry: container.aiTelemetry,
		langfuse: container.langfuse,
		nodeId: container.nodeId,
	};
}

export function resolveActivityDeps(userId: UserId): ActivityDeps {
	const container = getContainer();
	return {
		accountService: container.accountsForUser(userId),
	};
}

/**
 * Scheduling dependencies for CRUD operations.
 * Used by schedule routes.
 */
export type SchedulingDeps = Pick<
	Container,
	| "scheduleControl"
	| "executionGrantPort"
	| "executionGrantWorkerPort"
	| "graphRunRepository"
	| "scheduleManager"
>;

export function resolveSchedulingDeps(): SchedulingDeps {
	const container = getContainer();
	return {
		scheduleControl: container.scheduleControl,
		executionGrantPort: container.executionGrantPort,
		executionGrantWorkerPort: container.executionGrantWorkerPort,
		graphRunRepository: container.graphRunRepository,
		scheduleManager: container.scheduleManager,
	};
}

/**
 * Resolve appDb for facade-level queries that don't need a full port abstraction.
 * Uses appDb (RLS-scoped) — caller must be authenticated.
 */
export function resolveAppDb(): Database {
	return getAppDb();
}

/**
 * Resolve serviceDb for pre-auth or system-level writes that must bypass RLS.
 * Background jobs and writers stay on this pool (DB_SERVICE_POOL_MAX).
 */
export function resolveServiceDb(): Database {
	return getServiceDb();
}

/**
 * Resolve the service READ pool (BYPASSRLS, same app_service credentials as
 * resolveServiceDb but a separate postgres-js pool: DB_READ_POOL_MAX when injected by the operator catalog, default 1,
 * application_name cogni_service_read). Dashboard/research READ routes use this
 * so background jobs cannot starve them (task.5014). Never use for writes/jobs.
 */
export function resolveServiceReadDb(): Database {
	return getServiceReadDb();
}
