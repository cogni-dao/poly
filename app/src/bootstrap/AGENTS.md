# bootstrap · AGENTS.md

> Scope: this directory only. ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** stable
- **Last reviewed:** 2026-12-17

## Purpose

Application composition root. Provides environment validation and dependency injection wiring for runtime.  
System setup installers were moved to `scripts/bootstrap/` and are out of scope here.

## Pointers

- [Root AGENTS.md](../../../../AGENTS.md)
- [Architecture](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/architecture.md)
- [Platform bootstrap (installers)](../../../../scripts/bootstrap/README.md)

## Boundaries

```json
{
  "layer": "bootstrap",
  "may_import": [
    "ports",
    "adapters/server",
    "adapters/worker",
    "adapters/cli",
    "shared",
    "types",
    "features",
    "bootstrap"
  ],
  "must_not_import": [
    "app",
    "core",
    "contracts",
    "components",
    "styles",
    "assets"
  ]
}
```

Feature imports construct services or bind their injected ports. Feature policy,
wire parsing and observation orchestration stay in features; native resources,
adapter construction and disposal stay here. Contracts remain forbidden.
This reconciles the inherited feature prohibition with this directory's composition
role and deploy-qualification's feature contract. Node composition is locally owned;
operator dependency-cruiser rules do not run in this repository.

## Public Surface

- **Exports:**
  - `resolveScheduleOverview()` - Bind the Poly overview to the app-role pool
  - `resolveMakerReviewDeps(identity)` - App-role persistence and read dependencies for the authenticated maker review facade
  - `verifySystemTenant(serviceAccountService)` - Startup healthcheck: fails fast if cogni_system billing account missing (per SYSTEM_TENANT_STARTUP_CHECK)
  - `startSystemTenantAssertionOnBoot(serviceAccountService)` - Native startup awaits the retained tenant qualification; failures exit 1. Inert in tests
  - `runGovernanceSchedulesSyncJob()` - Job: advisory lock + governance schedule sync via container
  - `startGovernanceSyncOnBoot(log)` - Direct, bounded, observable schedule reconcile at process startup
  - `createStreamRedisClient(url)` - Lazy stream Redis client with a native error listener
  - `getContainer()` - Process-wide singleton DI container with logger and config (held in the `globalThis` registry, `shared/util/process-singleton.ts`, so the instrumentation hook, pages and route handlers share ONE container, one job elector and one DB pool set — bug.5066)
  - `resetContainer()` - Reset singleton (tests only)
  - `resolveQualificationDependencies(fixture, sidecarUrl, signal, deadlineAt)` — existing RLS ledger and authorized bounded paper executor composition; action-owned app-role connection with dispose(), native deadline cancellation and one transient backend maximum per process; the app role is CONNECTION LIMIT 2 on candidate-a/preview (dedicated-high-throughput-v1), so a non-leader green holds only this one backend; a 53300 refusal while it is first established is retried inside the deadline, then the route answers `qualification_db_budget_exhausted`; before claiming, another release's active fixture-target row older than 60s is superseded (a timed-out run otherwise blocks every later claim on the one_open_per_market index)
  - `createPaperCompanionTransport(binding, deadlineAt, timeoutError)` — configured native fetch resource; one observation budget, no redirects and a final dispatch fence; feature service owns wire validation and version/readiness/version policy
  - `Container` interface - Ports + logger + config (includes scheduleRunReader using the existing app-role Sql, accountsForUser(userId), serviceAccountService, metricsQuery, metricsCapability, repoCapability, toolSource, threadPersistenceForUser(userId), modelCatalog, providerResolver; no usageService)
  - `Container.prioritizerGuidance` - optional public JWKS and five fixed upstream guidance reads, composed only into work-prioritizer; actual acting principal required, no enrollment or remote writes
  - `ContainerConfig` interface - Runtime config (unhandledErrorPolicy, rateLimitBypass, DEPLOY_ENVIRONMENT)
  - `resolveIdentityBindingDependencies()` - Identity binding adapter/clock/randomness composition; policy remains in the feature service
  - `UnhandledErrorPolicy` type - `"rethrow" | "respond_500"`
  - `getTemporalWorkflowClient()` - Process-wide Temporal WorkflowClient singleton (race-safe init, cleaned up by resetContainer)
  - `resolveAiAdapterDeps()` - AI adapter dependencies for factory
  - `createGraphExecutor(completionStreamFn, userId)` - Factory for the static inner GraphExecutorPort router (from `graph-executor.factory.ts`)
  - `createScopedGraphExecutor({ executor, billing, preflightCheckFn, resolver, actorId, abortSignal?, broker?, commitByoUsage? })` - Per-run wrapper: resolves LlmService from ModelProviderResolverPort, applies billing/preflight/observability/usage-commit decorators, seeds ALS ExecutionScope
  - `runGraphWithScope({ executor, req, ctx?, billing, llmService, abortSignal? })` - App-local helper that seeds per-run ALS scope with resolved LlmService
  - `createAgentCatalog()`, `listAgentsForApi()` - Discovery factory (from `agent-discovery.ts`)
  - `wrapRouteHandlerWithLogging()` - Route logging wrapper with metrics (from `http/`); opt-in deferred lifecycle lets a route emit one terminal decision with HTTP status and duration, while other requests retain the envelope
  - `wrapPublicRoute()` - Lazy singleton wrapper for public routes with rate limiting (from `http/`)
  - `makeWrapPublicRoute()` - Pure factory for testing (from `http/wrapPublicRoute`)
  - `RateLimitBypassConfig` - Test bypass config type (from `http/wrapPublicRoute`)
  - `TokenBucketRateLimiter`, `publicApiLimiter`, `extractClientIp` - Rate limiting utilities (from `http/`)
  - `createPolyWalletResetStateAdapter()` - RLS-scoped wallet-reset state adapter factory
- **Env/Config keys:** none (uses `@/shared/env`)
- **Files considered API:** `container.ts`, `graph-executor.factory.ts`, `agent-discovery.ts`, `identity.ts`, `http/index.ts`, `http/wrapPublicRoute.ts`, `http/rateLimiter.ts`

**Subdirectories:**

- `ai/` - AI tool bindings and tool source factory
- `capabilities/` - Capability factories (MetricsCapability, RepoCapability, WebSearchCapability)
- `http/` - Route wrappers and rate limiting
- `jobs/` - Job modules (advisory lock + container wiring for CLI-invoked tasks)

## Responsibilities

- This directory **does**:
  - Dependency injection wiring with singleton container
  - Factory functions for adapter construction and per-run executor composition (e.g., createGraphExecutor, createScopedGraphExecutor, createAgentCatalog)
  - Sandbox provider registration (LazySandboxGraphProvider + SandboxAgentCatalogProvider, gated by LITELLM_MASTER_KEY; sandbox adapter loaded via dynamic import to avoid Turbopack bundling native deps)
  - Discovery factory for agent listing (listAgentsForApi per DISCOVERY_PIPELINE invariant)
  - Environment-based adapter selection (APP_ENV=test → fakes, production → real adapters including RipgrepAdapter)
  - Logger initialization (one per process)
  - Route logging wrapper with type-safe auth config (envelope-only)
  - Public API rate limiting (10 req/min/IP + burst 5) with test bypass via wrapPublicRoute()
- This directory **does not**:
  - System installation or platform configuration
  - Handle request-scoped context (see `@/shared/observability`)
  - Map domain errors to HTTP responses (routes handle locally)

## Usage

Bootstrap application runtime dependencies.

## Standards

- Environment validation before startup
- Clean dependency injection patterns

## Dependencies

- **Internal:** ports, adapters, shared, types; features for service construction and port binding only
- **External:** Node.js runtime

## Change Protocol

- Update this file when **bootstrap interfaces** change
- Bump **Last reviewed** date

## Notes

- System installers moved to scripts/bootstrap/
- Focus on runtime composition only
