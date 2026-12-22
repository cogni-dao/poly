// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@bootstrap/graph-executor.factory`
 * Purpose: Factory for creating GraphExecutorPort implementations with observability and billing.
 * Scope: Bridges app layer (facades) to adapters layer via bootstrap. Does NOT contain business logic.
 * Invariants:
 *   - Facade NEVER imports adapters directly (use this factory)
 *   - Per UNIFIED_GRAPH_EXECUTOR: all graph execution flows through GraphExecutorPort
 *   - Per ROUTING_BY_NAMESPACE_ONLY: NamespaceGraphRouter routes by graphId prefix via Map
 *   - Per LANGFUSE_INTEGRATION: ObservabilityGraphExecutorDecorator wraps for Langfuse traces
 *   - Per CALLBACK_WRITES_PLATFORM_RECEIPTS: UsageCommitDecorator validates usage_report events. Platform receipts via LiteLLM callback; BYO receipts committed directly.
 *   - Per CREDITS_ENFORCED_AT_EXECUTION_PORT: PreflightCreditCheckDecorator rejects runs with insufficient credits
 *   - LAZY_SANDBOX_IMPORT: Sandbox provider loaded via dynamic import() to defer dockerode native addon chain (SandboxRunnerAdapter)
 *   - MCP_NOT_SINGLETON: MCP connections use McpConnectionCache with reconnect-on-error + TTL backstop
 *   - MCP_RECONNECT_ON_ERROR: ErrorDetectingMcpToolSource invalidates cache on transport-level connection errors
 *   - PRINCIPAL_IS_PER_REQUEST: createInProcProvider builds a principal-scoped
 *     ToolSourcePort per request (userId closed over) and composes it in FRONT of
 *     the module-scoped container source. This is how the capability plane's
 *     internal-agent principal reaches a graph tool; see
 *     ./ai/principal-tool-source and https://poly.cognidao.org/knowledge/capability-plane-contract. NEVER cache
 *     or hoist that source.
 *   - NODE_RUNTIME_CATALOG_BOUNDARY: graph sets come from the one composed
 *     POLY_NODE_LANGGRAPH_CATALOG (app runtime policy), not from the shared
 *     @cogni/langgraph-graphs base catalog.
 * Side-effects: global (module-scoped McpConnectionCache, cached sandbox provider promise)
 * Links: container.ts, NamespaceGraphRouter, https://node-template.cognidao.org/knowledge/graph-execution-invariants, https://cognidao.org/knowledge/node-observability-finish-pass, https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/mcp-control-plane.md
 * @public
 */

import type {
  BoundToolRuntime,
  SourceSystem,
  ToolSourcePort,
} from "@cogni/ai-core";
import { POLY_CORE_TOOL_BUNDLE } from "@/bootstrap/ai/evaluation-baseline";
import { type CatalogBoundTool, EDO_HYPOTHESIZE_NAME } from "@cogni/ai-tools";
import type {
  ExecutionContext,
  GraphFinal,
  GraphRunRequest,
  GraphRunResult,
} from "@cogni/graph-execution-core";
import {
  BillingEnrichmentGraphExecutorDecorator,
  type CommitUsageFactFn,
  NamespaceGraphRouter,
  ObservabilityGraphExecutorDecorator,
  PreflightCreditCheckDecorator,
  UsageCommitDecorator,
} from "@cogni/graph-execution-host";
import type { UserId } from "@cogni/ids";
import {
  POLY_ALGO_AUTORESEARCH_EDO_DOMAIN,
  POLY_ALGO_AUTORESEARCH_TAG,
  POLY_ALGORITHM_EVALUATION_GRAPH_NAME,
  POLY_FAILURE_BUG_FILE_ENVELOPE_VERSION,
  POLY_FAILURE_BUG_FILE_TOOL_NAME,
} from "@cogni/poly-graphs";
import {
  refusalMessage,
  usesFailureBugRunSlot,
} from "@/features/agent-tools";
import { COGNI_SYSTEM_PRINCIPAL_USER_ID } from "@cogni/node-shared";
import type { WriteRunKind } from "@cogni/work-items";
import {
  loadMcpTools,
  McpToolSource,
  parseMcpConfigFromEnv,
  requiresInProcess,
  resolveNodeSourceContext,
} from "@cogni/langgraph-graphs";
import {
  contractToRuntime,
  createScheduleListImplementation,
  createScheduleManageImplementation,
  scheduleListContract,
  scheduleManageContract,
} from "@cogni-dao/ai-tools";
import { trace } from "@opentelemetry/api";
import {
  type CompletionStreamFn,
  createLangGraphDevClient,
  InProcCompletionUnitAdapter,
  LangGraphDevProvider,
  LangGraphInProcProvider,
} from "@/adapters/server";
import { runInScope } from "@/adapters/server/ai/execution-scope";
import { createLangGraphDispatch } from "@/adapters/server/ai/langgraph/dispatch";
import {
  packageToolBundle,
  type RunTools,
} from "@/adapters/server/ai/langgraph";
import { ACCOUNT_READ_TOOL_BINDINGS } from "@/bootstrap/capabilities/account-read-tool-bindings";
import { resolveSandboxWorkspaceOrigin } from "@/bootstrap/capabilities/sandbox-workspace";
import { bindScheduleModel } from "@/bootstrap/capabilities/schedule-model";
import type {
  AiExecutionErrorCode,
  BillingContext,
  ConnectionBrokerPort,
  GraphExecutorPort,
  LlmService,
  ModelProviderResolverPort,
  PreflightCreditCheckFn,
} from "@/ports";
import { getNodeMission, getNodeName } from "@/shared/config";
import { serverEnv } from "@/shared/env";
import { EVENT_NAMES, logEvent, makeLogger } from "@/shared/observability";
import { runAttribution } from "./run-attribution";
import { POLY_NODE_LANGGRAPH_CATALOG } from "./ai/node-catalog";
import {
  budgetToolSource,
  createRunToolBudget,
  limitCountedResultsPerRun,
  limitToolSuccessesPerRun,
  withFixedArgs,
  withFixedTag,
} from "./ai/run-tool-limit";
import {
  composeToolSources,
  createFailureBugToolSource,
  createLaneReadToolSource,
  createPrincipalToolSource,
  FAILURE_BUG_TOOL_BUNDLE,
  LANE_READ_TOOL_BUNDLE,
  PRINCIPAL_TOOL_BUNDLE,
} from "./ai/principal-tool-source";
import {
  ARM_LANES,
  armAliasesFor,
  armStampUrl,
} from "./twin/bindings";
import { fetchArmStamp } from "./twin/stamp-fetch";
import {
  type AiAdapterDeps,
  getContainer,
  resolveAiAdapterDeps,
  resolveAppDb,
} from "./container";

/** Poly's tool contracts: the node's core bundle plus the principal-scoped tools. The provider reads `requires`, `effect` and `secretArgs` from them. */
const NODE_TOOL_BUNDLE: readonly CatalogBoundTool[] = [
  ...POLY_CORE_TOOL_BUNDLE,
  ...PRINCIPAL_TOOL_BUNDLE,
  ...LANE_READ_TOOL_BUNDLE,
  ...FAILURE_BUG_TOOL_BUNDLE,
];

/**
 * task.1791071166: the principal-free lane read over the public arm stamps of the lanes named in
 * code. Module-scoped on purpose: it holds no principal and no credential.
 */
const LANE_STAMP_TTL_MS = 60_000;
const laneStampCache = new Map<
  string,
  { at: number; result: Awaited<ReturnType<typeof fetchArmStamp>> }
>();
const LANE_READ_TOOL_SOURCE = createLaneReadToolSource({
  lanes: Object.keys(ARM_LANES).map((lane) => ({
    lane,
    arms: armAliasesFor(lane),
  })),
  // A stamp's settled part changes at most hourly; caching an ok stamp 60 s keeps one tick's
  // re-reads (other `select`s, the researcher) under the lane's public rate limit.
  fetchArmStamp: async (lane, alias) => {
    const url = armStampUrl(lane, alias);
    if (!url) return { status: "failed", reason: "not_named" };
    const hit = laneStampCache.get(url);
    if (hit && Date.now() - hit.at < LANE_STAMP_TTL_MS) return hit.result;
    const result = await fetchArmStamp(url, alias);
    if (result.status === "ok") laneStampCache.set(url, { at: Date.now(), result });
    return result;
  },
});

/**
 * Factory for creating NamespaceGraphRouter with all configured providers.
 * Per UNIFIED_GRAPH_EXECUTOR: all graph execution flows through GraphExecutorPort.
 * Per ROUTING_BY_NAMESPACE_ONLY: NamespaceGraphRouter routes by graphId namespace via Map.
 * Per NODE_RUNTIME_CATALOG_BOUNDARY: providers read POLY_NODE_LANGGRAPH_CATALOG, this
 * node's catalog, rather than the shared @cogni/langgraph-graphs base catalog.
 * Per MUTUAL_EXCLUSION: Register exactly one langgraph provider (InProc XOR Dev) based on env.
 *
 * Architecture boundary: Facade calls this factory (app → bootstrap),
 * factory creates router (bootstrap → adapters). Facade never imports adapters.
 *
 * Static inner executor:
 *   NamespaceGraphRouter
 *
 * @param completionStreamFn - Feature function for LLM streaming (from features/ai)
 * @param userId - User ID for adapter dependency resolution
 * @returns GraphExecutorPort implementation with routing only
 */
export function createGraphExecutor(
  completionStreamFn: CompletionStreamFn,
  userId: UserId,
): GraphExecutorPort {
  const deps = resolveAiAdapterDeps(userId);

  // Per MUTUAL_EXCLUSION: choose provider based on LANGGRAPH_DEV_URL env
  const devUrl = serverEnv().LANGGRAPH_DEV_URL;
  // `userId` is threaded into the in-process provider so graph tools can be bound to THIS
  // request's principal. See PRINCIPAL_IS_PER_REQUEST on createInProcProvider; this function
  // is already called once per request. Cogni always runs in-process (dispatch); other graphs
  // keep dev-server routing.
  const inproc = createInProcProvider(deps, completionStreamFn, userId);
  const dev = devUrl ? createDevProvider(devUrl) : undefined;
  const langGraphProvider = createLangGraphDispatch(
    inproc,
    POLY_NODE_LANGGRAPH_CATALOG,
    NODE_TOOL_BUNDLE,
    dev
  );

  // Build namespace → provider map
  const env = serverEnv();
  // Both LangGraphInProcProvider and LangGraphDevProvider expose providerId
  const providerId = (langGraphProvider as LangGraphInProcProvider).providerId;
  const providers = new Map<string, GraphExecutorPort>([
    [providerId, langGraphProvider],
    ["sandbox", new LazySandboxGraphProvider(env.LITELLM_MASTER_KEY)],
  ]);

  // Create namespace router with all configured providers
  const router = new NamespaceGraphRouter(
    providers,
    makeLogger({ component: "NamespaceGraphRouter" }),
  );

  return router;
}

/**
 * Compose a per-run scoped executor.
 *
 * Bootstrap owns per-run wrapper composition so launchers do not construct ad hoc
 * scoped executors in facades or routes.
 *
 * Provider resolution happens here: the ModelProviderResolverPort resolves the
 * LlmService from req.modelRef BEFORE execution starts. No more llmServiceOverride
 * via AsyncLocalStorage — the resolved LlmService is set on the execution scope.
 */
export function createScopedGraphExecutor(params: {
  readonly executor: GraphExecutorPort;
  readonly billing: BillingContext;
  readonly preflightCheckFn: PreflightCreditCheckFn;
  readonly commitByoUsage: CommitUsageFactFn;
  readonly abortSignal?: AbortSignal;
  readonly broker?: ConnectionBrokerPort;
  readonly resolver: ModelProviderResolverPort;
  readonly actorId: string;
  /** The run record's kind (`graph_runs.run_kind`), read by the host that started the run; undefined when no record names one. */
  readonly runKind: WriteRunKind | undefined;
}): GraphExecutorPort {
  const container = getContainer();

  const enriched = new BillingEnrichmentGraphExecutorDecorator(
    params.executor,
    params.billing,
  );

  // Validate usage_report events; commit BYO receipts directly, defer platform to callback.
  const billed = new UsageCommitDecorator(
    enriched,
    container.log,
    params.commitByoUsage,
  );

  // Wrap with preflight credit check — uses provider resolver for billing policy
  const preflighted = new PreflightCreditCheckDecorator(
    billed,
    params.preflightCheckFn as import("@cogni/graph-execution-host").PreflightCreditCheckFn,
    params.billing.billingAccountId,
    params.resolver,
    container.log,
  );

  // Wrap with observability decorator for Langfuse traces (outermost)
  const observed = new ObservabilityGraphExecutorDecorator(
    preflighted,
    container.langfuse,
    {
      finalizationTimeoutMs: 15_000,
      getTraceId: () =>
        trace.getActiveSpan()?.spanContext().traceId ??
        "00000000000000000000000000000000",
      // Per LANGFUSE_NODE_ATTRIBUTION: stamp this node's identity on every trace.
      nodeId: container.nodeId,
    },
    container.log,
    params.billing.billingAccountId,
  );

  return {
    runGraph(req: GraphRunRequest, ctx?: ExecutionContext): GraphRunResult {
      // Resolve LlmService from provider BEFORE execution
      const provider = params.resolver.resolve(req.modelRef.providerKey);

      // Fail fast: connection-required providers must have connectionId + broker
      if (provider.requiresConnection) {
        if (!req.modelRef.connectionId) {
          throw new Error(
            `Provider "${req.modelRef.providerKey}" requires a connection but modelRef.connectionId is missing. ` +
              `Ensure the model picker sends connectionId and the status endpoint returns it.`,
          );
        }
        if (!params.broker) {
          throw new Error(
            `Provider "${req.modelRef.providerKey}" requires a connection but ConnectionBroker is not configured. ` +
              `Set CONNECTIONS_ENCRYPTION_KEY to enable BYO-AI.`,
          );
        }
      }

      if (
        provider.requiresConnection &&
        req.modelRef.connectionId &&
        params.broker
      ) {
        // BYO path: resolve credentials async, then run graph with provider's LlmService.
        const broker = params.broker;
        const connectionId = req.modelRef.connectionId;
        let innerResult: GraphRunResult | undefined;
        let resolveOuterFinal: ((v: GraphFinal) => void) | undefined;
        const outerFinal = new Promise<GraphFinal>((r) => {
          resolveOuterFinal = r;
        });

        const stream = (async function* () {
          let llmService: LlmService;
          try {
            const connection = await broker.resolve(connectionId, {
              actorId: params.actorId,
              tenantId: params.billing.billingAccountId,
            });
            llmService = provider.createLlmService(connection);
          } catch (err) {
            container.log.error(
              {
                connectionId,
                error: err instanceof Error ? err.message : String(err),
              },
              "Connection resolution failed",
            );
            yield {
              type: "error" as const,
              error:
                "internal" as import("@cogni/ai-core").AiExecutionErrorCode,
            };
            yield { type: "done" as const };
            // biome-ignore lint/style/noNonNullAssertion: assigned synchronously in Promise constructor
            resolveOuterFinal!({
              ok: false,
              runId: req.runId,
              requestId: ctx?.requestId ?? req.runId,
              error:
                "internal" as import("@cogni/ai-core").AiExecutionErrorCode,
            });
            return;
          }

          innerResult = runGraphWithScope({
            executor: observed,
            req,
            ...(ctx ? { ctx } : {}),
            billing: params.billing,
            llmService,
            usageSource: provider.usageSource,
            runKind: params.runKind,
            ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
          });

          yield* innerResult.stream;
          const f = await innerResult.final;
          // biome-ignore lint/style/noNonNullAssertion: assigned synchronously in Promise constructor
          resolveOuterFinal!(f);
        })();

        return { stream, final: outerFinal };
      }

      // Standard path: use provider's LlmService (no connection needed)
      const llmService = provider.createLlmService();
      return runGraphWithScope({
        executor: observed,
        req,
        ...(ctx ? { ctx } : {}),
        billing: params.billing,
        llmService,
        usageSource: provider.usageSource,
        runKind: params.runKind,
        ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
      });
    },
  };
}

/**
 * Run a graph within an execution scope.
 *
 * This is the ONLY app-local launch entrypoint. Every launcher (chat, schedule,
 * webhook, review) calls this — never executor.runGraph() directly.
 *
 * Sets AsyncLocalStorage scope so static inner providers can read billing context
 * and the resolved LlmService.
 */
export function runGraphWithScope(params: {
  readonly executor: GraphExecutorPort;
  readonly req: GraphRunRequest;
  readonly ctx?: ExecutionContext;
  readonly billing: BillingContext;
  readonly llmService: LlmService;
  readonly usageSource: SourceSystem;
  /** The run record's kind, host-set. The scope carries it with the request's run id; without it a write carries no `Run:` line. */
  readonly runKind?: WriteRunKind | undefined;
  readonly abortSignal?: AbortSignal;
}): GraphRunResult {
  const { executor, req, ctx, billing, llmService, usageSource } = params;
  return runInScope(
    {
      billing,
      llmService,
      usageSource,
      runId: req.runId,
      ...(params.runKind ? { runKind: params.runKind } : {}),
      // Poly's tools (schedule CRUD, account reads) read the launcher's caller here; never a write's actor.
      ...(ctx?.actorUserId ? { actorUserId: ctx.actorUserId } : {}),
      // THREE_IDENTITIES: the authenticated caller is the subject, bearer agents included. The system
      // principal never acts as a subject; a run with no caller has none.
      ...(ctx?.actorUserId && ctx.actorUserId !== COGNI_SYSTEM_PRINCIPAL_USER_ID
        ? { subjectUserId: ctx.actorUserId }
        : {}),
      ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    },
    () => executor.runGraph(req, ctx),
  );
}

// ---------------------------------------------------------------------------
// MCP connection cache — shared connection with reconnect-on-error + TTL backstop
// ---------------------------------------------------------------------------

const mcpLog = makeLogger({ component: "mcp-bootstrap" });

/**
 * Shared MCP connection cache with reconnect-on-error (correctness) and
 * TTL backstop (cleanup insurance for silent session expiry).
 *
 * This is the MVP seam — not the final control plane. Phase 1 replaces
 * `parseMcpConfigFromEnv()` with DB registry reads. The `getSource()` interface
 * stays the same. See https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/mcp-control-plane.md.
 *
 * Invariants:
 *   - MCP_NOT_SINGLETON: Connections have bounded lifetime, not forever cache
 *   - MCP_RECONNECT_ON_ERROR: Connection errors invalidate cache; next call reconnects
 *   - GRACEFUL_DEGRADATION: Failed connections → null → agents work without MCP tools
 */
class McpConnectionCache {
  private state: {
    source: ToolSourcePort;
    close: () => Promise<void>;
    createdAt: number;
  } | null = null;
  private connecting: Promise<ToolSourcePort | null> | null = null;

  constructor(private readonly ttlMs: number = 5 * 60 * 1000) {}

  /**
   * Get MCP tool source, reconnecting if stale or on first access.
   * Cache hit returns immediately. Cache miss or TTL expiry triggers reconnect.
   * Concurrent callers coalesce on a single reconnect attempt.
   */
  async getSource(): Promise<ToolSourcePort | null> {
    // Fast path: cached and within TTL
    if (this.state && Date.now() - this.state.createdAt < this.ttlMs) {
      return this.state.source;
    }
    // Coalesce concurrent reconnect attempts
    if (!this.connecting) {
      this.connecting = this.connect().finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  /**
   * Invalidate cached connection. Called on connection errors during tool exec.
   * Next `getSource()` call will reconnect.
   */
  invalidate(): void {
    if (this.state) {
      const { close } = this.state;
      this.state = null;
      // Fire-and-forget close of dead connection
      close().catch((err) =>
        mcpLog.warn({ err }, "Error closing stale MCP connection"),
      );
    }
  }

  /** Graceful shutdown. Call on SIGTERM/SIGINT. */
  async close(): Promise<void> {
    if (this.state) {
      mcpLog.info("Closing MCP server connections");
      try {
        await this.state.close();
      } catch (err) {
        mcpLog.error({ err }, "Error closing MCP connections");
      }
      this.state = null;
    }
  }

  private async connect(): Promise<ToolSourcePort | null> {
    // Close previous connection if any
    this.invalidate();

    const config = parseMcpConfigFromEnv();
    const serverNames = Object.keys(config);
    if (serverNames.length === 0) {
      mcpLog.warn(
        "No MCP servers configured — agents with mcpServerIds will have no tools",
      );
      return null;
    }

    mcpLog.info({ servers: serverNames }, "Connecting to MCP servers");
    try {
      const result = await loadMcpTools(config);
      const innerSource = new McpToolSource(result.tools);

      // Wrap with error detection — connection errors trigger cache invalidation
      const source = new ErrorDetectingMcpToolSource(innerSource, () =>
        this.invalidate(),
      );

      this.state = {
        source,
        close: () => result.close(),
        createdAt: Date.now(),
      };
      mcpLog.info(
        {
          toolCount: result.tools.length,
          toolNames: result.tools.map((t) => t.name),
        },
        "MCP tools connected",
      );
      return source;
    } catch (err) {
      mcpLog.error({ err }, "Failed to connect MCP tools; continuing without");
      return null;
    }
  }
}

/**
 * ToolSourcePort wrapper that detects connection errors during tool exec
 * and triggers cache invalidation for reconnect-on-error.
 *
 * The error is still thrown (toolRunner handles it) — but the cache is
 * invalidated so the next request gets a fresh connection.
 */
class ErrorDetectingMcpToolSource implements ToolSourcePort {
  constructor(
    private readonly delegate: McpToolSource,
    private readonly onConnectionError: () => void,
  ) {}

  getBoundTool(
    toolId: string,
  ): import("@cogni/ai-core").BoundToolRuntime | undefined {
    const bound = this.delegate.getBoundTool(toolId);
    if (!bound) return undefined;

    const onErr = this.onConnectionError;
    return {
      ...bound,
      async exec(
        args: unknown,
        ctx: import("@cogni/ai-core").ToolInvocationContext,
        caps: import("@cogni/ai-core").ToolCapabilities,
      ): Promise<unknown> {
        try {
          return await bound.exec(args, ctx, caps);
        } catch (err) {
          if (isConnectionError(err)) {
            mcpLog.warn(
              { toolId, err },
              "MCP connection error — invalidating cache for reconnect",
            );
            onErr();
          }
          throw err;
        }
      },
    };
  }

  listToolSpecs(): readonly import("@cogni/ai-core").ToolSpec[] {
    return this.delegate.listToolSpecs();
  }

  hasToolId(toolId: string): boolean {
    return this.delegate.hasToolId(toolId);
  }
}

/** Detect transport-level connection errors (not application errors from MCP tools). */
function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const m = err.message.toLowerCase();
  return (
    m.includes("econnrefused") ||
    m.includes("econnreset") ||
    m.includes("socket hang up") ||
    m.includes("fetch failed") ||
    m.includes("network error") ||
    m.includes("session not found")
  );
}

/** Module-scoped MCP cache instance */
let _mcpCache: McpConnectionCache | null = null;

function getMcpCache(): McpConnectionCache {
  if (!_mcpCache) {
    _mcpCache = new McpConnectionCache();
  }
  return _mcpCache;
}

/**
 * Close all MCP server connections. Call on process shutdown.
 * With HTTP transport, this disconnects the client (no subprocess cleanup needed).
 */
export async function closeMcpConnections(): Promise<void> {
  if (_mcpCache) {
    await _mcpCache.close();
    _mcpCache = null;
  }
}

/**
 * Create InProc provider for in-process graph execution.
 * Per CAPABILITY_INJECTION: toolSource contains real implementations with I/O.
 * MCP tools resolved via shared cache with reconnect-on-error.
 *
 * Per PRINCIPAL_IS_PER_REQUEST (task.1791070967): this is the composition point
 * where the capability plane's THIRD principal is bound. `container.toolSource`
 * is module-scoped and principal-free, and `container.ts` is a port-frozen P0
 * entry so it cannot grow a per-request tool. The principal-scoped source is
 * therefore built HERE — once per request, with `userId` closed over — and
 * composed in FRONT of the container source. Nothing about it is cached: a
 * hoisted source would answer one user's graph run with another user's
 * authority.
 *
 * The matching `toolIds` allowlist lives in `POLY_NODE_LANGGRAPH_CATALOG`
 * (app runtime policy per NODE_RUNTIME_CATALOG_BOUNDARY), so a graph only sees
 * these tools if its catalog entry names them.
 */
function createInProcProvider(
  deps: AiAdapterDeps,
  completionStreamFn: CompletionStreamFn,
  userId: UserId
): GraphExecutorPort {
  const container = getContainer();
  const inprocAdapter = new InProcCompletionUnitAdapter(
    deps,
    completionStreamFn,
  );

  // `resolveDb` is passed as a factory, not a resolved handle: it is called per
  // tool invocation so a long-lived run cannot pin a stale pool handle. Always
  // the app-role pool — NO_PRIVILEGED_TRANSPORT means RLS stays the backstop
  // under an agent-initiated read exactly as it is under the REST route.
  const principalToolSource = createPrincipalToolSource({
    principalId: userId,
    resolveDb: resolveAppDb,
    accountReadBindings: ACCOUNT_READ_TOOL_BINDINGS,
    baseLog: container.log,
  });

  // task.1791071150: the failure-bug write also closes over this request's principal (the re-read runs as the
  // run's subject), so it is built here per request, never at module scope. Its lock `work:file` is the host guard's.
  const failureBugToolSource = createFailureBugToolSource({
    principalId: userId,
    resolveDb: resolveAppDb,
    accountReadBindings: ACCOUNT_READ_TOOL_BINDINGS,
    workItems: () => getContainer().doltgresWorkItems,
    attribution: runAttribution,
    environment: () => serverEnv().DEPLOY_ENVIRONMENT ?? "unknown",
    build: () => serverEnv().APP_BUILD_SHA ?? "unknown",
    baseLog: container.log,
  });

  const cache = getMcpCache();
  const baseTools = composeToolSources(
    failureBugToolSource,
    composeToolSources(
      principalToolSource,
      composeToolSources(LANE_READ_TOOL_SOURCE, container.toolSource)
    )
  );
  return new LangGraphInProcProvider({
    catalog: POLY_NODE_LANGGRAPH_CATALOG,
    completion: inprocAdapter,
    tools: baseTools,
    toolBundle: NODE_TOOL_BUNDLE,
    mcpTools: () => cache.getSource(),
    authority: container.agentAuthority,
    // The schedule tools carry the run's model (`bindScheduleModel`), so Poly composes them per run.
    composeTools: (req) => composeScheduleTools(container, baseTools, req),
    // COGNI_CODING_ACTOR_IDS is the coding audience (.cogni/workloads/poly.yaml). The shell opens only for a claimed run by one of them.
    coding: {
      isCodingActor: (actor) =>
        serverEnv().COGNI_CODING_ACTOR_IDS.includes(actor),
      prerequisitesReady: () => {
        const env = serverEnv();
        return Boolean(
          env.SANDBOX_EXECD_TOKEN &&
            env.NODE_AI_OPERATOR_KEY &&
            env.COGNI_OPERATOR_URL &&
            resolveSandboxWorkspaceOrigin(env, getNodeName())
        );
      },
    },
    sourceContext: async (required) => {
      const env = serverEnv();
      return resolveNodeSourceContext(
        required,
        container.nodeId,
        env.APP_BASE_URL,
        getNodeMission(),
        env.APP_BUILD_SHA,
        container.knowledgeStorePort
      );
    },
  });
}

/**
 * A runaway fuse, not a budget the model manages: far above any useful tick (a real one used 6 tool calls), so it
 * never shapes a normal run. Past it every tool refuses; after a few ignored refusals the run is aborted.
 */
const AUTORESEARCH_RUN_TOOL_CALLS = 300;
const AUTORESEARCH_RUN_REFUSALS = 5;
const runFuseLog = makeLogger({ component: "autoresearch-run-fuse" });

/**
 * The tool source and contracts for one run: the released schedule contracts, with the run's model bound into `schedule_manage`.
 * Every other tool is the per-request composed source's.
 */
function composeScheduleTools(
  container: ReturnType<typeof getContainer>,
  base: ToolSourcePort,
  req: GraphRunRequest
): RunTools {
  const overrides: Record<
    string,
    { contract: CatalogBoundTool["contract"]; runtime: BoundToolRuntime }
  > = {
    [scheduleListContract.name]: {
      contract: scheduleListContract as unknown as CatalogBoundTool["contract"],
      runtime: contractToRuntime(
        scheduleListContract,
        createScheduleListImplementation({
          scheduleCapability: container.sharedScheduleCapability,
        })
      ),
    },
    [scheduleManageContract.name]: {
      contract:
        scheduleManageContract as unknown as CatalogBoundTool["contract"],
      runtime: contractToRuntime(
        scheduleManageContract,
        createScheduleManageImplementation({
          scheduleCapability: bindScheduleModel(
            container.sharedScheduleCapability,
            req.modelRef
          ),
        })
      ),
    },
  };
  // Autoresearch records at most one new hypothesis in a run. The playbook asks for it; this holds it
  // (hourly-decision-loop-postmortem: a loop once filed 658 rows). Built per run, so the count is the run's own.
  const autoresearch =
    req.graphId === `langgraph:${POLY_ALGORITHM_EVALUATION_GRAPH_NAME}`;
  const hypothesize = autoresearch
    ? base.getBoundTool(EDO_HYPOTHESIZE_NAME)
    : undefined;
  // The hypothesis domain is the node's choice, not the model's: a tick that sent another one lost its only write.
  // The node also tags every hypothesis, so the next tick lists the standing ones by tag (bug.5192).
  const limitedHypothesize = hypothesize
    ? limitToolSuccessesPerRun(
        withFixedTag(
          withFixedArgs(hypothesize, {
            domain: POLY_ALGO_AUTORESEARCH_EDO_DOMAIN,
          }),
          POLY_ALGO_AUTORESEARCH_TAG
        ),
        1,
        "This run already recorded one hypothesis. Record at most one in a tick; put anything else in your receipt."
      )
    : undefined;
  // One failure bug a run, counted by what was CREATED (task.1791071150), including a create whose read-back did
  // not match: a refusal before the write or an `exists` answer is an ordinary result and keeps the slot. A second created bug is refused here with the tool's own typed answer and
  // terminal event.
  const failureBug = autoresearch
    ? base.getBoundTool(POLY_FAILURE_BUG_FILE_TOOL_NAME)
    : undefined;
  const limitedFailureBug = failureBug
    ? limitCountedResultsPerRun(failureBug, {
        max: 1,
        counts: usesFailureBugRunSlot,
        exhausted: (args) => {
          const input = args as {
            account?: string;
            algorithm?: string;
            mode?: string;
          };
          logEvent(runFuseLog, EVENT_NAMES.POLY_FAILURE_BUG_FILE_COMPLETE, {
            reqId: req.runId,
            routeId: "poly.agent.failure_bug_file",
            outcome: "refused",
            reason: "run_slot_used",
            algorithm: input.algorithm ?? "",
            mode: input.mode ?? "",
            accountAlias: (input.account ?? "").slice(0, 8),
            durationMs: 0,
          });
          return {
            envelope: POLY_FAILURE_BUG_FILE_ENVELOPE_VERSION,
            outcome: "refused",
            reason: "run_slot_used",
            message: refusalMessage("run_slot_used"),
          };
        },
      })
    : undefined;
  // A_RUN_ENDS: one fuse for the whole run, the researcher's calls included. On candidate-a one free-model run
  // made 207 tool calls over 10 min 38 s, longer than its tick. The model is never told a number to manage.
  const budget = autoresearch
    ? createRunToolBudget({
        max: AUTORESEARCH_RUN_TOOL_CALLS,
        grace: AUTORESEARCH_RUN_REFUSALS,
        refusal:
          "This run has made too many tool calls. Call no more tools. Write your receipt now from what you have read.",
        onTrip: ({ calls, refused }) =>
          runFuseLog.warn(
            {
              event: EVENT_NAMES.AGENT_RUN_TOOL_FUSE_TRIPPED,
              runId: req.runId,
              graphId: req.graphId,
              toolCalls: calls,
              refusedCalls: refused,
            },
            "autoresearch run aborted by its tool-call fuse"
          ),
      })
    : undefined;
  const tools: ToolSourcePort = {
    getBoundTool: (id) =>
      overrides[id]?.runtime ??
      (id === EDO_HYPOTHESIZE_NAME && limitedHypothesize
        ? limitedHypothesize
        : id === POLY_FAILURE_BUG_FILE_TOOL_NAME && limitedFailureBug
          ? limitedFailureBug
          : base.getBoundTool(id)),
    listToolSpecs: () => base.listToolSpecs(),
    hasToolId: (id) => id in overrides || base.hasToolId(id),
  };
  return {
    ...(budget ? { abortSignal: budget.signal } : {}),
    tools: budget ? budgetToolSource(tools, budget) : tools,
    toolBundle: NODE_TOOL_BUNDLE.map((bound) => {
      const override = overrides[bound.contract.name];
      return override ? { ...bound, contract: override.contract } : bound;
    }),
  };
}

/**
 * Create Dev provider for langgraph dev server execution.
 * Per MVP_DEV_ONLY: connects to langgraph dev (port 2024).
 */
function createDevProvider(apiUrl: string): LangGraphDevProvider {
  const client = createLangGraphDevClient({ apiUrl });
  // The dev server runs only plain read-only graphs; anything the package routes in-process never reaches it.
  const availableGraphs = Object.entries(POLY_NODE_LANGGRAPH_CATALOG)
    .filter(([, entry]) => !requiresInProcess(entry, packageToolBundle(NODE_TOOL_BUNDLE)))
    .map(([name]) => name);
  return new LangGraphDevProvider(client, {
    availableGraphs,
    catalog: POLY_NODE_LANGGRAPH_CATALOG,
  });
}

// ---------------------------------------------------------------------------
// Lazy sandbox provider — defers dockerode import to first runGraph() call
// ---------------------------------------------------------------------------

/** Module-scoped singleton: caches the dynamic import + provider construction */
let _sandboxProvider: Promise<GraphExecutorPort> | null = null;

function loadSandboxProvider(
  litellmMasterKey: string,
): Promise<GraphExecutorPort> {
  if (!_sandboxProvider) {
    _sandboxProvider = import("@/adapters/server/sandbox").then(
      ({ SandboxRunnerAdapter, SandboxGraphProvider }) => {
        const runner = new SandboxRunnerAdapter({ litellmMasterKey });
        return new SandboxGraphProvider(runner) as GraphExecutorPort;
      },
    );
  }
  return _sandboxProvider;
}

/**
 * GraphExecutorPort that lazy-loads SandboxGraphProvider on first use.
 *
 * Avoids top-level import of dockerode → ssh2 → cpu-features (native addon)
 * which breaks Turbopack bundling when the barrel re-exports it.
 *
 * Per LAZY_SANDBOX_IMPORT: runGraph() returns {stream, final} synchronously;
 * the async generator inside awaits the cached import before delegating.
 */
class LazySandboxGraphProvider implements GraphExecutorPort {
  private readonly delegate: Promise<GraphExecutorPort>;

  constructor(litellmMasterKey: string) {
    this.delegate = loadSandboxProvider(litellmMasterKey);
  }

  runGraph(req: GraphRunRequest, ctx?: ExecutionContext): GraphRunResult {
    const delegate = this.delegate;

    // Shared promise: resolves to delegate's runGraph result once module loads
    const innerResult = delegate.then((p) => p.runGraph(req, ctx));

    const stream = (async function* () {
      let inner: GraphRunResult;
      try {
        inner = await innerResult;
      } catch {
        yield {
          type: "error" as const,
          error: "internal" as AiExecutionErrorCode,
        };
        yield { type: "done" as const };
        return;
      }
      yield* inner.stream;
    })();

    const final = innerResult.then(
      (r) => r.final,
      () =>
        ({
          ok: false,
          runId: req.runId,
          requestId: ctx?.requestId ?? req.runId,
          error: "internal",
        }) as const,
    );

    return { stream, final };
  }
}
