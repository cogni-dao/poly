// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@shared/env/server-env`
 * Purpose: Server-side environment variable validation and type-safe configuration schema using Zod.
 * Scope: Validates process.env for server runtime; provides lazy server environment access. Does not handle client-side env vars.
 * Invariants: All required env vars validated on first access; provides boolean flags for runtime and test modes; fails fast on invalid env.
 * Side-effects: process.env
 * Notes: Extracted from server.ts so that bootstrap/job code can import without pulling in "server-only".
 *        APP_ENV for adapter wiring; SERVICE_NAME for observability; LLM config; DATABASE_URL required (no component-piece fallback).
 *        Lazy init prevents build-time access. Per DATABASE_RLS_SPEC.md design decision 7: no DSN construction in runtime code.
 * Links: Environment configuration specification
 * @public
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

import { ZodError, z } from "zod";

import { assertEnvInvariants } from "./invariants";

// Env vars are strings - empty string "" should be treated as "not set" for optional fields.
// Docker-compose passes through empty strings from shell even when .env file omits the var.
// Note: whitespace-only strings are kept as-is (will fail validation, not silently accepted).
const emptyToUndefined = (v: unknown) =>
  typeof v === "string" && v === "" ? undefined : v;
const optionalUrl = z.preprocess(emptyToUndefined, z.string().url().optional());
const optionalString = z.preprocess(
  emptyToUndefined,
  z.string().min(1).optional(),
);

export interface EnvValidationMeta {
  code: "INVALID_ENV";
  missing: string[];
  invalid: string[];
}

export type ResearchPrewarmDisabledReason = "non_prod_default" | "env_disabled";

export interface ResearchPrewarmState {
  enabled: boolean;
  reason: ResearchPrewarmDisabledReason | null;
}

/**
 * Resolve `POLY_RESEARCH_PREWARM_ENABLED` and its disable reason from the raw
 * optional env value and `DEPLOY_ENVIRONMENT`. Explicit `"true"` / `"false"`
 * overrides win on every lane; when unset, prewarm defaults ON only on
 * `production` so non-production lanes (`preview`, `candidate-a`, unspecified)
 * do not burn shared-VM DB headroom.
 */
export function resolveResearchPrewarmState(
  rawFlag: "true" | "false" | undefined,
  deployEnvironment: string | undefined,
): ResearchPrewarmState {
  if (rawFlag === "true") return { enabled: true, reason: null };
  if (rawFlag === "false") return { enabled: false, reason: "env_disabled" };
  return deployEnvironment === "production"
    ? { enabled: true, reason: null }
    : { enabled: false, reason: "non_prod_default" };
}

export function resolveResearchPrewarmEnabled(
  rawFlag: "true" | "false" | undefined,
  deployEnvironment: string | undefined,
): boolean {
  return resolveResearchPrewarmState(rawFlag, deployEnvironment).enabled;
}

export class EnvValidationError extends Error {
  readonly meta: EnvValidationMeta;

  constructor(meta: EnvValidationMeta) {
    super(`Invalid server env: ${JSON.stringify(meta)}`);
    this.name = "EnvValidationError";
    this.meta = meta;
  }
}

// Server schema with all environment variables
export const serverSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),

  // Application environment (controls adapter wiring)
  APP_ENV: z.enum(["test", "production"]),
  APP_BASE_URL: z.string().url().optional(),
  // Optional (bug.5078): one or more comma-separated owner/repo; when set, only a pull request of those repositories is a
  // code deliverable for the work-item gates. Unset, the gate accepts a PR of any github.com repository and the container
  // logs `adapter.work_items.pr_repo_unpinned` once at boot. No default; runtime env, not a secret.
  WORK_ITEMS_PR_REPO: z.string().optional(),
  // Exact authenticated actors permitted to use shared Cogni coding.
  COGNI_CODING_ACTOR_IDS: z
    .string()
    .default("")
    .transform((value, ctx) => {
      const ids = value
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      if (ids.some((id) => !z.string().uuid().safeParse(id).success)) {
        ctx.addIssue({
          code: "custom",
          message: "Expected comma-separated UUIDs",
        });
        return z.NEVER;
      }
      return ids;
    }),
  DOMAIN: z.string().optional(),

  // Deployment environment (for observability labels and analytics filtering)
  DEPLOY_ENVIRONMENT: z.string().optional(),

  // Build SHA for observability (canonical source for /metrics, /readyz, agent.json)
  APP_BUILD_SHA: z.string().optional(),

  // Service identity for observability (multi-service deployments)
  SERVICE_NAME: z.string().default("app"),

  // LLM (Stage 8) - App only needs proxy access, not provider keys
  LITELLM_BASE_URL: z
    .string()
    .url()
    .default(
      process.env.NODE_ENV === "production"
        ? "http://litellm:4000"
        : "http://localhost:4000",
    ),
  LITELLM_MASTER_KEY: z.string().min(1),

  // TODO: Remove when proper wallet→key registry exists (MVP crutch)
  // Wallet link MVP - single API key for all wallets (temporary)
  LITELLM_MVP_API_KEY: z.string().default("test-mvp-api-key"),

  // Billing (Stage 6.5)
  USER_PRICE_MARKUP_FACTOR: z.coerce.number().min(1.0).default(2.0),

  // System tenant revenue share — fraction of user credits minted as bonus to system tenant
  // 0 = disabled, 0.75 = 75% bonus (default). Per https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/system-tenant.md
  SYSTEM_TENANT_REVENUE_SHARE: z.coerce.number().min(0).max(1).default(0.75),

  // Database connections — both required, no component-piece fallback.
  // Per DATABASE_RLS_SPEC.md design decision 7: runtime app consumes explicit DSNs only.
  // app_user role (RLS enforced) — used by Next.js request paths
  DATABASE_URL: z.string().url(),
  // app_service role (BYPASSRLS) — used by auth, workers, bootstrap
  DATABASE_SERVICE_URL: z.string().url(),

  // DB pool sizing (task.5014, bug.5045, bug.5064) — per-pool postgres-js `max`, non-secret env.
  // Three pools per pod: app (RLS, app_poly), service (jobs/writers, service_poly),
  // service-read (dashboard/research reads, service_poly — separate pool so jobs
  // can't starve them). The budget is per Postgres ROLE: app_poly carries the app
  // pool; service_poly carries service + read + the leader connection (task.5016).
  // AUTHORITY: the operator catalog `database.<env>.runtimePoolLimits {app, service,
  // read}` (hub: database-state-cell-lifecycle). When it is injected, DB_SERVICE_POOL_MAX
  // and DB_READ_POOL_MAX are used EXACTLY (the pod holds declared service + read + leader).
  // They are therefore optional here: ABSENT means "no injected limits"
  // (candidate-a/preview on the shared tier, `shared-default-v1` = 4 service
  // connections), and the node falls back to defaults service 1 / read 1 + leader 1 = 3,
  // one spare, bounded by DB_SERVICE_ROLE_BUDGET (default 3). The old defaults 4 + 2 + 1 = 7
  // exceeded the shared-tier role and caused SQLSTATE 53300 (bug.5064).
  // emptyToUndefined: compose passes "" through for unset vars — treat as absent.
  DB_POOL_MAX: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().positive().default(1),
  ),
  // bug.5093: app pool idle timeout override; absent = 2 s on candidate-a/preview, db-client default elsewhere.
  DB_POOL_IDLE_TIMEOUT_SECONDS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().positive().optional(),
  ),
  DB_SERVICE_POOL_MAX: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().positive().optional(),
  ),
  DB_READ_POOL_MAX: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().positive().optional(),
  ),
  // Per-POD ceiling on service_poly backends (service + read + leader) when NO pool
  // limits are injected. Default 3 = service 1 + read 1 + leader 1, leaving one spare
  // under the shared-tier service role (4). Minimum 3 (leader + one connection per pool).
  DB_SERVICE_ROLE_BUDGET: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(3).default(3),
  ),
  // bug.5129: trading hot-path pool (authorize, venue lookup, order mark writes) on
  // service_poly. Absent = the per-DEPLOY_ENVIRONMENT table in
  // adapters/server/db/service-role-budget.ts (TRADING_POOL_BY_DEPLOY_ENV); 0 = off.
  DB_TRADING_POOL_MAX: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(0).optional(),
  ),

  // NextAuth secret (required for JWT signing)
  AUTH_SECRET: z.string().min(32),

  // Optional
  PORT: z.coerce.number().default(3000),
  PINO_LOG_LEVEL: z
    .enum(["trace", "debug", "info", "warn", "error"])
    .default("info"),

  // Metrics (Stage 9) - Prometheus scraping (min 32 chars to reduce weak-token risk)
  // Note: PROMETHEUS_* vars are Alloy-only (infra); app only needs the scrape token.
  METRICS_TOKEN: z.string().min(32).optional(),

  // Scheduler API token - Bearer auth for scheduler-worker → internal graph execution API
  // Per SCHEDULER_SPEC.md: scheduler worker authenticates via shared secret to call
  // POST /api/internal/graphs/{graphId}/runs. Min 32 chars to reduce weak-token risk.
  // Required: Internal execution API will not function without this token.
  SCHEDULER_API_TOKEN: z.string().min(32),

  // Governance schedules - Deploy-time schedule sync control
  // When false, governance schedule sync job is skipped (prevents duplicate ops in preview)
  // Default: true (enabled in production/staging)
  GOVERNANCE_SCHEDULES_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),

  // GitHub webhook secret - HMAC-SHA256 verification for incoming GitHub webhook payloads.
  // Required when GitHub webhook ingestion is enabled. Per WEBHOOK_SECRET_NOT_IN_CODE.
  GH_WEBHOOK_SECRET: optionalString,

  // Alchemy webhook secret - HMAC-SHA256 verification for incoming Alchemy webhook payloads.
  // Required when on-chain governance signal execution is enabled.
  ALCHEMY_WEBHOOK_SECRET: optionalString,

  // GitHub App credentials - used by governance signal dispatch (Alchemy webhook).
  // Optional: signal dispatch is skipped when not configured.
  // These are the same env vars used by scheduler-worker for ingestion.
  GH_REVIEW_APP_ID: optionalString,
  GH_REVIEW_APP_PRIVATE_KEY_BASE64: optionalString,

  // Billing ingest token - Bearer auth for LiteLLM generic_api callback → billing ingest endpoint
  // Per billing-ingest-spec: CALLBACK_AUTHENTICATED invariant. Min 32 chars to reduce weak-token risk.
  // Required: Billing ingest endpoint will reject all callbacks without this token.
  BILLING_INGEST_TOKEN: z.string().min(32),

  // Prometheus Query (Grafana Cloud) - READ path for app metrics queries
  // Query URL derived from PROMETHEUS_REMOTE_WRITE_URL (must end with /api/prom/push)
  // Or set PROMETHEUS_QUERY_URL explicitly for non-standard endpoints
  // Security: Use read-only token, separate from Alloy's write token
  PROMETHEUS_REMOTE_WRITE_URL: optionalUrl,
  PROMETHEUS_QUERY_URL: optionalUrl,
  PROMETHEUS_READ_USERNAME: optionalString,
  PROMETHEUS_READ_PASSWORD: optionalString,
  ANALYTICS_K_THRESHOLD: z.coerce.number().int().positive().default(50),
  ANALYTICS_QUERY_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),

  // EVM RPC - On-chain verification (Phase 3)
  // Required for production/preview/dev; not used in test mode (FakeEvmOnchainClient)
  EVM_RPC_URL: optionalUrl,

  // Langfuse (AI observability) - Optional
  // Only required when Langfuse tracing is enabled
  LANGFUSE_PUBLIC_KEY: optionalString,
  LANGFUSE_SECRET_KEY: optionalString,
  LANGFUSE_BASE_URL: optionalUrl,

  // AI Telemetry - Router policy version for reproducibility
  // Per AI_SETUP_SPEC.md: semver or git SHA identifying model routing policy
  ROUTER_POLICY_VERSION: z.string().default("1.0.0"),

  // LangGraph Dev Server - Optional
  // When set, graph execution uses langgraph dev server instead of in-process
  // Per LANGGRAPH_SERVER.md MVP: default port 2024 for langgraph dev
  LANGGRAPH_DEV_URL: z.string().url().optional(),

  // Doltgres (Knowledge Data Plane) - Optional
  // Per knowledge-data-plane spec: versioned knowledge store for agent domain expertise.
  // Writer URL used by knowledge tools (auto-commit on write). Reader URL for read-only agents.
  DOLTGRES_URL: optionalUrl,

  // DoltHub credentials — service-side push of knowledge hubs to DoltHub
  // remote (cogni-dao/knowledge-<node>). v0 push uses DoltHub Dolt creds
  // (keypair, see https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/runbooks/dolthub-remote-bootstrap.md). DOLTHUB_REMOTE_URL
  // gates the push job — when unset, merges still succeed locally and never
  // attempt a push. DOLTHUB_API_TOKEN (PAT) is for the REST/SQL HTTP API only
  // (future librarian/x402 reads). DoltHub OAuth pair is reserved for v1
  // per-user identity (task.5070, blocked on DoltHub app approval). Per
  // proj.knowledge-syntropy (W0c tier) + task.5069.
  DOLTHUB_REMOTE_URL: optionalString,
  DOLTHUB_API_TOKEN: optionalString,
  DOLTHUB_OAUTH_CLIENT_ID: optionalString,
  DOLTHUB_OAUTH_CLIENT_SECRET: optionalString,

  // Remote sandbox workspace (services/sandbox, isolated lease) - Optional.
  // SANDBOX_EXECD_TOKEN: shared execd access token; the sandbox refuses to start without a
  // >=32-char value. SANDBOX_BASE_URL: override for local dev; otherwise the origin is
  // derived from APP_BASE_URL (poly-test.* -> poly-sandbox-test.*).
  SANDBOX_EXECD_TOKEN: z.preprocess(
    emptyToUndefined,
    z.string().min(32).optional(),
  ),
  SANDBOX_BASE_URL: optionalUrl,

  // Node AI push token (hub node-ai-push-token): NODE_AI_OPERATOR_KEY (the node AI's operator principal, role
  // developer) + COGNI_OPERATOR_URL; the operator mints from its App, narrowed to this repo. Optional: without
  // them only git push fails.
  NODE_AI_OPERATOR_KEY: optionalString,
  COGNI_OPERATOR_URL: optionalUrl.refine(
    (url) => !url || url.startsWith("https://"),
    {
      message:
        "COGNI_OPERATOR_URL must be https: the node AI's operator key travels to it",
    },
  ),

  // Tavily Web Search - Optional
  // Required for research graph web search capability
  NODE_TAVILY_API_KEY: optionalString,

  // Market Provider: Kalshi - Optional
  // Required for Kalshi market data in poly-brain. Polymarket works without credentials.
  KALSHI_API_KEY: optionalString,
  KALSHI_API_SECRET: optionalString,

  // Redis (stream plane — ephemeral only)
  // Per unified-graph-launch spec: REDIS_IS_STREAM_PLANE
  // Default: localhost for host-mode dev; docker-compose overrides to redis://redis:6379
  REDIS_URL: z.string().url().default("redis://localhost:6379"),

  // Temporal (Schedule orchestration) - Required
  // Per SCHEDULER_SPEC.md: Temporal is required infrastructure, no fallback
  // Start Temporal with: pnpm dev:infra
  TEMPORAL_ADDRESS: z.string().min(1), // e.g., "localhost:7233" or "temporal:7233"
  TEMPORAL_NAMESPACE: z.string().min(1), // e.g., "cogni-test" or "cogni-production"
  TEMPORAL_TASK_QUEUE: z.string().default("scheduler-tasks"),

  // Scheduler-worker health check URL
  // Used by /readyz to verify scheduler-worker is ready before stack tests
  // Default: http://scheduler-worker:9000 (Docker network)
  // Override: http://localhost:9001 for test:stack:dev (app on host)
  SCHEDULER_WORKER_HEALTH_URL: z
    .string()
    .url()
    .default("http://scheduler-worker:9000"),

  // Repo access (in-process ripgrep) — required, no default
  // Must be explicitly set in every environment (.env.local, CI, compose)
  // to prevent green-CI / broken-prod blind spots from silent cwd() fallback
  COGNI_REPO_PATH: optionalString,
  // SHA override for mounts without .git (e.g., git-sync worktree)
  COGNI_REPO_SHA: optionalString,

  // TigerBeetle (Financial Ledger) - Optional
  // Required only when double-entry ledger is enabled.
  // Per financial-ledger-spec: address of TigerBeetle cluster.
  TIGERBEETLE_ADDRESS: optionalString,

  // Privy (Operator Wallet) - Optional
  // Required only when operator wallet features are enabled.
  // Per operator-wallet.md: KEY_NEVER_IN_APP — Privy HSM holds signing keys.
  PRIVY_APP_ID: optionalString,
  PRIVY_APP_SECRET: optionalString,
  PRIVY_SIGNING_KEY: optionalString,

  // Poly tenant trading wallets - Optional.
  // Separate from operator-wallet Privy credentials. Routes fail closed when
  // unset so candidate-a can render Poly surfaces without enabling execution.
  PRIVY_USER_WALLETS_APP_ID: optionalString,
  PRIVY_USER_WALLETS_APP_SECRET: optionalString,
  PRIVY_USER_WALLETS_SIGNING_KEY: optionalString,
  POLY_WALLET_AEAD_KEY_HEX: optionalString,
  POLY_WALLET_AEAD_KEY_ID: optionalString,

  // Polymarket / paper execution knobs - Optional.
  POLYGON_RPC_URL: optionalUrl,
  // WSS endpoint for the copy-trade chain fill source (viem watchContractEvent
  // via eth_subscribe). Falls back to deriving wss:// from POLYGON_RPC_URL.
  POLYGON_RPC_WSS_URL: optionalUrl,
  POLY_CLOB_GEO_BLOCK_TOKEN: optionalString,
  // User-boundary IP/country-domain awareness (task.1791071341). Optional; default false keeps
  // redirects off until operator task.5555 lands poly-us*.cognidao.org DNS and keeps CF-*
  // headers untrusted unless origin ingress is locked to Cloudflare.
  POLY_US_HOSTS: optionalString,
  POLY_GLOBAL_HOST: optionalString,
  POLY_GEO_REDIRECT_ENABLED: z.enum(["true", "false"]).optional(),
  POLY_TRUST_CLOUDFLARE_HEADERS: z.enum(["true", "false"]).optional(),
  PAPER_SIDECAR_URL: optionalUrl,
  // Tri-state ON THE WIRE, binary IN CODE. The deployed secret value is one of
  // unset | "live" | "paper" — `.cogni/repo-spec.yaml` documents production as
  // `PAPER_ENFORCE_MODE=live`, and OpenBao holds that literal. Only "paper" is
  // meaningful to consumers, so "live" normalizes to `undefined` and the
  // exported type stays `"paper" | undefined` (no downstream churn).
  //
  // Why this is not `.catch(undefined)`: an unrecognized value (a typo like
  // "papper") MUST still hard-fail. Failing open on this knob would silently
  // route a paper-only env onto the live CLOB with real USDC. Fail-safe for
  // PAPER_ENFORCE_MODE is "refuse to boot", never "assume live".
  //
  // DECLARED_BUT_UNREAD: no application code reads this value any more.
  // Execution mode is a property of the account — `poly_wallet_connections.kind`
  // (migration 0082), resolved by `@features/paper-accounts` execution-venue.
  // The declaration stays because changing a declared secret's presence has
  // broken every poly promote (bug.5277); removing it is a separate, deliberate
  // step. If you are adding a new read of this var, you are re-introducing the
  // process-wide switch that made paper headless.
  PAPER_ENFORCE_MODE: z
    .preprocess(emptyToUndefined, z.enum(["paper", "live"]).optional())
    .optional()
    .transform((v) => (v === "paper" ? ("paper" as const) : undefined)),
  // Grace window (ms) before a not_found CLOB order is promoted to canceled by
  // the order reconciler. Default 15 min (task.0328 GRACE_WINDOW_IS_CONFIG).
  POLY_CLOB_NOT_FOUND_GRACE_MS: z.coerce
    .number()
    .int()
    .nonnegative()
    .default(900_000),
  // Per-asset price-history writer. Gated OFF by default; enable only where the
  // read-model is needed AND the asset set is small (bug.5172 OOM guard).
  POLY_PRICE_HISTORY_WRITER_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),

  // Paper-account projection writer (bug.5141). Gated OFF by default so idle
  // shared-tier pods do not saturate service_poly when paper trading is unused.
  POLY_PAPER_PROJECTION_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),

  // Live-forward trader observation writer (bug.5297). Default ON so
  // production keeps collecting; set false on NON-PROD lanes to stop them
  // spending production's IO headroom.
  //
  // Why this lever exists: by custody (bug.5206) the candidate-a and preview
  // poly DATABASES live on the PRODUCTION VM. So each non-prod lane's
  // observation loop writes to prod's disk for zero user value. The operator
  // measured swap-thrash waves at load 34-42 / 60-80% iowait with poly writes
  // in WAL waits on ALL THREE lanes simultaneously, taking the actuator's
  // allocation ledger down with them.
  POLY_TRADER_OBSERVATION_WRITER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),

  // Top-wallets leaderboard mirror (bug.5017). Default ON: the Top Wallets
  // card reads only from `poly_top_wallet_stats`, so disabling the writer
  // leaves the card serving stale (or, pre-first-tick, empty) rows.
  POLY_TOP_WALLET_STATS_WRITER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),

  // Research prewarm (fix/research-route-caching; extended by
  // fix/comparison-per-wallet-cache; task.1791071276): one-shot boot warm of
  // the SWR-cached snapshot/benchmark/target-overlap aggregates PLUS a
  // recurring 4min tick that keeps the two fixed comparison targets (RN1,
  // swisstony) warm at the board-default 1W interval, so no page load pays the
  // 5-8s cold per-wallet aggregate.
  // Default: ON only when `DEPLOY_ENVIRONMENT === "production"`; OFF on
  // `preview`, `candidate-a`, and unspecified non-prod lanes to avoid burning
  // shared-VM DB headroom. Set `"true"` / `"false"` explicitly to override on
  // any lane (empty string treated as unset). Resolved in `serverEnv()` via
  // `resolveResearchPrewarmEnabled` so `serverSchema` stays a `ZodObject`
  // (preserving `.shape` and `.pick`). Runs on the job leader only (task.5016).
  POLY_RESEARCH_PREWARM_ENABLED: z.preprocess(
    emptyToUndefined,
    z.enum(["true", "false"]).optional(),
  ),
  // task.research-rollup-read-models — one-shot boot walker that drains
  // historical fills into `poly_trader_fill_rollups_daily`. Cheap no-op once
  // caught up (the observation tick keeps rollups fresh); the gate is an
  // emergency brake for the initial multi-million-row drain.
  POLY_FILL_ROLLUP_BACKFILL_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  // Per-wallet time budget (ms) for the trader-comparison aggregate. Past it
  // the wallet is omitted with a `wallet_budget_exceeded` warning (200, not a
  // 520). Default MUST match DEFAULT_TRADER_COMPARISON_WALLET_BUDGET_MS
  // (trader-comparison-service; asserted by a unit test): 8s returns a pool
  // slot before the 15s boot-SLO probe fails. The old 25_000 default shadowed
  // the code-side 8s (#99 never took effect in prod — every caller routes
  // through this env value). Operators can still override per env.
  POLY_RESEARCH_WALLET_BUDGET_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(8_000),
  // fix/prewarm-budget-split — BACKGROUND budget (ms) for the same per-wallet
  // comparison aggregate when computed OFF the request path: the recurring
  // research prewarm tick and the post-burn background heal. Prod build
  // 4ceff2e1 (2026-10-05) measured RN1/swisstony COLD computes exceeding the
  // 8s request budget under load; degraded results are never cached
  // (DEGRADED_NOT_PINNED), so the prewarm's own computes burned the same 8s
  // and the cache could never be populated — a self-defeating loop. Background
  // computes carry no user latency SLA, so they get a generous ceiling and
  // COMPLETE un-degraded, populating the cache that user requests then hit
  // warm. Still budgeted (installs statement_timeout) so a runaway aggregate
  // cannot hold a pool slot for minutes.
  POLY_RESEARCH_PREWARM_BUDGET_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(45_000),

  // task.5016 — single-writer leader election for ALL in-process background
  // jobs. Default ON: every pod runs the elector and only the holder of
  // pg_try_advisory_lock(hashtext('poly:job-runner')) starts jobs, making a
  // second replica safe (standby, not double-writer). Kill-switch: set
  // "false" in a single-pod env to start jobs unconditionally at boot,
  // exactly as before task.5016 (also what the test fixtures do).
  JOB_LEADER_ELECTION_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),

  // Operator wallet top-up cap (USD)
  // Per operator-wallet.md: MAX_TOPUP_CAP — per-tx ceiling for OpenRouter top-ups.
  OPERATOR_MAX_TOPUP_USD: z.coerce.number().positive().default(500),

  // OpenRouter API key — optional. Provider funding disabled when not set.
  OPENROUTER_API_KEY: optionalString,

  // OpenRouter crypto payment fee (0–1, default 0.05 = 5%)
  // Per web3-openrouter-payments spec: Coinbase Commerce protocol fee.
  OPENROUTER_CRYPTO_FEE: z.coerce.number().min(0).max(1).default(0.05),

  // BYO-AI: AEAD encryption key for connections table (hex-encoded 32 bytes)
  // Optional — BYO-AI features disabled when not set.
  CONNECTIONS_ENCRYPTION_KEY: optionalString,

  // PostHog product analytics — required
  // See https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/guides/posthog-setup.md for setup
  // PostHog Cloud free tier: 1M events/month at https://us.i.posthog.com
  POSTHOG_API_KEY: optionalString,
  POSTHOG_HOST: optionalUrl,
  POSTHOG_PROJECT_ID: optionalString,
});

type ServerEnv = Omit<
  z.infer<typeof serverSchema>,
  "POLY_RESEARCH_PREWARM_ENABLED"
> & {
  POLY_RESEARCH_PREWARM_ENABLED: boolean;
  POLY_RESEARCH_PREWARM_DISABLED_REASON: ResearchPrewarmDisabledReason | null;
  /** Validated repo root path (resolved from COGNI_REPO_PATH) */
  COGNI_REPO_ROOT: string | undefined;
  isDev: boolean;
  isTest: boolean;
  isProd: boolean;
  isTestMode: boolean;
};

let ENV: ServerEnv | null = null;

export function serverEnv(): ServerEnv {
  if (ENV === null) {
    try {
      const parsed = serverSchema.parse(process.env);
      const isDev = parsed.NODE_ENV === "development";
      const isTest = parsed.NODE_ENV === "test";
      const isProd = parsed.NODE_ENV === "production";
      const isTestMode = parsed.APP_ENV === "test";

      // Cross-field invariants (beyond Zod schema)
      // Per DATABASE_RLS_SPEC.md design decision 7: enforce role separation at boot
      assertEnvInvariants(parsed);

      // Per DATABASE_RLS_SPEC.md §SSL_REQUIRED_NON_LOCAL: reject non-localhost
      // PostgreSQL URLs without sslmode= to prevent credential sniffing.
      if (parsed.DATABASE_URL.startsWith("postgresql://")) {
        try {
          const dbUrl = new URL(parsed.DATABASE_URL);
          const host = dbUrl.hostname;
          const isLocal = host === "localhost" || host === "127.0.0.1";
          if (!isLocal && !dbUrl.searchParams.has("sslmode")) {
            throw new Error(
              `DATABASE_URL points to non-localhost host "${host}" but is missing sslmode= parameter. ` +
                "Add ?sslmode=require (or stricter) for production safety.",
            );
          }
        } catch (e) {
          // URL parse failure on non-standard schemes (e.g., sqlite://) is fine
          if (e instanceof Error && e.message.includes("sslmode")) throw e;
        }
      }

      // Per DATABASE_RLS_SPEC.md §SSL_REQUIRED_NON_LOCAL: enforce sslmode on DATABASE_SERVICE_URL too.
      if (parsed.DATABASE_SERVICE_URL?.startsWith("postgresql://")) {
        try {
          const svcUrl = new URL(parsed.DATABASE_SERVICE_URL);
          const host = svcUrl.hostname;
          const isLocal = host === "localhost" || host === "127.0.0.1";
          if (!isLocal && !svcUrl.searchParams.has("sslmode")) {
            throw new Error(
              `DATABASE_SERVICE_URL points to non-localhost host "${host}" but is missing sslmode= parameter. ` +
                "Add ?sslmode=require (or stricter) for production safety.",
            );
          }
        } catch (e) {
          if (e instanceof Error && e.message.includes("sslmode")) throw e;
        }
      }

      // Resolve COGNI_REPO_ROOT from optional COGNI_REPO_PATH.
      // When unset, repo tools are disabled — no crash, no fallback.
      let COGNI_REPO_ROOT: string | undefined;
      if (parsed.COGNI_REPO_PATH) {
        COGNI_REPO_ROOT = parsed.COGNI_REPO_PATH;
        if (!existsSync(COGNI_REPO_ROOT)) {
          throw new Error(`COGNI_REPO_ROOT does not exist: ${COGNI_REPO_ROOT}`);
        }
        if (
          !existsSync(join(COGNI_REPO_ROOT, "package.json")) &&
          !existsSync(join(COGNI_REPO_ROOT, ".cogni", "repo-spec.yaml")) &&
          !existsSync(join(COGNI_REPO_ROOT, ".git"))
        ) {
          throw new Error(
            `COGNI_REPO_ROOT missing package.json, .cogni/repo-spec.yaml, and .git: ${COGNI_REPO_ROOT}`,
          );
        }
      }

      const researchPrewarm = resolveResearchPrewarmState(
        parsed.POLY_RESEARCH_PREWARM_ENABLED,
        parsed.DEPLOY_ENVIRONMENT,
      );

      ENV = {
        ...parsed,
        POLY_RESEARCH_PREWARM_ENABLED: researchPrewarm.enabled,
        POLY_RESEARCH_PREWARM_DISABLED_REASON: researchPrewarm.reason,
        COGNI_REPO_ROOT,
        isDev,
        isTest,
        isProd,
        isTestMode,
      };
    } catch (error) {
      if (error instanceof ZodError) {
        const missing = new Set<string>();
        const invalid = new Set<string>();

        for (const issue of error.issues) {
          const key = issue.path[0]?.toString();
          if (!key) continue;

          /*
           * Treat all invalid_type as missing (avoids any casting)
           */
          if (issue.code === "invalid_type") {
            missing.add(key);
          } else {
            invalid.add(key);
          }
        }

        const meta: EnvValidationMeta = {
          code: "INVALID_ENV",
          missing: [...missing],
          invalid: [...invalid],
        };

        throw new EnvValidationError(meta);
      }

      throw error;
    }
  }
  return ENV;
}

export type { ServerEnv };
