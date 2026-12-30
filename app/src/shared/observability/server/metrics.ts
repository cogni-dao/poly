// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@shared/observability/server/metrics`
 * Purpose: Prometheus metrics registry and metric definitions for observability.
 * Scope: Shared observability singleton. Provides metrics registry and recording helpers. Does not implement HTTP transport or scrape endpoints.
 * Invariants: Single registry per process via globalThis; labels always low-cardinality; survives HMR; node_id from repo-spec (NODE_IDENTITY_IN_OBSERVABILITY).
 * Side-effects: global (module-scoped registry via globalThis)
 * Notes: Uses getOrCreate pattern to prevent duplicate registration errors during HMR/tests.
 * Links: Consumed by route handlers and features; exposed via /api/metrics endpoint.
 * @public
 */

import fs from "node:fs";
import path from "node:path";

import type { AiExecutionErrorCode } from "@cogni/ai-core";
import { extractNodeId, parseRepoSpec } from "@cogni/repo-spec";
import type { Counter, Gauge, Histogram, Registry } from "prom-client";
import client from "prom-client";

function getOrCreateGauge<T extends string>(
  name: string,
  help: string,
  labelNames: readonly T[] = [] as readonly T[]
): Gauge<T> {
  const existing = metricsRegistry.getSingleMetric(name);
  if (existing) return existing as Gauge<T>;
  return new client.Gauge({
    name,
    help,
    labelNames: labelNames as T[],
    registers: [metricsRegistry],
  });
}

/**
 * Read node_id from .cogni/repo-spec.yaml at module scope.
 * Uses @cogni/repo-spec pure functions directly (no serverEnv() dependency).
 * Falls back to "unknown" if repo-spec is missing (e.g., in unit tests).
 */
function readNodeIdForMetrics(): string {
  try {
    const repoRoot = process.env.COGNI_REPO_ROOT ?? process.cwd();
    const specPath = path.join(repoRoot, ".cogni", "repo-spec.yaml");
    const content = fs.readFileSync(specPath, "utf8");
    return extractNodeId(parseRepoSpec(content));
  } catch {
    return "unknown";
  }
}

// Singleton via globalThis to survive HMR/test reloads
const globalForMetrics = globalThis as typeof globalThis & {
  metricsRegistry?: Registry;
  metricsInitialized?: boolean;
};

export const metricsRegistry: Registry =
  globalForMetrics.metricsRegistry ?? new client.Registry();

if (!globalForMetrics.metricsInitialized) {
  globalForMetrics.metricsRegistry = metricsRegistry;
  globalForMetrics.metricsInitialized = true;

  metricsRegistry.setDefaultLabels({
    app: "cogni-template",
    env: process.env.DEPLOY_ENVIRONMENT ?? "local",
    node_id: readNodeIdForMetrics(),
  });
  client.collectDefaultMetrics({ register: metricsRegistry });
}

// =============================================================================
// Metric Factory Helpers (prevent duplicate registration)
// =============================================================================

function getOrCreateCounter<T extends string>(
  name: string,
  help: string,
  labelNames: readonly T[] = [] as readonly T[]
): Counter<T> {
  const existing = metricsRegistry.getSingleMetric(name);
  if (existing) return existing as Counter<T>;
  return new client.Counter({
    name,
    help,
    labelNames: labelNames as T[],
    registers: [metricsRegistry],
  });
}

function getOrCreateHistogram<T extends string>(
  name: string,
  help: string,
  labelNames: readonly T[] = [] as readonly T[],
  buckets: number[]
): Histogram<T> {
  const existing = metricsRegistry.getSingleMetric(name);
  if (existing) return existing as Histogram<T>;
  return new client.Histogram({
    name,
    help,
    labelNames: labelNames as T[],
    buckets,
    registers: [metricsRegistry],
  });
}

// =============================================================================
// HTTP Metrics
// =============================================================================

export const httpRequestsTotal = getOrCreateCounter(
  "http_requests_total",
  "Total number of HTTP requests",
  ["route", "method", "status"] as const
);

export const httpRequestDurationMs = getOrCreateHistogram(
  "http_request_duration_ms",
  "HTTP request duration in milliseconds",
  ["route", "method"] as const,
  [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]
);

// =============================================================================
// AI Chat Streaming Metrics
// =============================================================================

export const aiChatStreamDurationMs = getOrCreateHistogram(
  "ai_chat_stream_duration_ms",
  "AI chat response-body stream duration in milliseconds (from body execution to stream closed)",
  [] as const,
  [100, 500, 1000, 2500, 5000, 10000, 30000, 60000]
);

export const aiChatPhaseDurationMs = getOrCreateHistogram(
  "ai_chat_phase_duration_ms",
  "AI chat request phase duration in milliseconds",
  ["phase"] as const,
  [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000]
);

export const aiChatDuplicateTurnsTotal = getOrCreateCounter(
  "ai_chat_duplicate_turns_total",
  "Total idempotent chat turn retries suppressed before execution",
  [] as const
);

export const aiChatPersistenceFailuresTotal = getOrCreateCounter(
  "ai_chat_persistence_failures_total",
  "Total stateful assistant transcript persistence failures",
  [] as const
);

export const aiChatTerminalPublishFailuresTotal = getOrCreateCounter(
  "ai_chat_terminal_publish_failures_total",
  "Total terminal chat stream publication failures",
  [] as const
);

// =============================================================================
// AI LLM Call Metrics
// =============================================================================

export const aiLlmCallDurationMs = getOrCreateHistogram(
  "ai_llm_call_duration_ms",
  "AI LLM call duration in milliseconds",
  ["provider", "model_class"] as const,
  [100, 500, 1000, 2500, 5000, 10000, 30000, 60000]
);

export const aiLlmTokensTotal = getOrCreateCounter(
  "ai_llm_tokens_total",
  "Total tokens used in LLM calls",
  ["provider", "model_class"] as const
);

export const aiLlmCostUsdTotal = getOrCreateCounter(
  "ai_llm_cost_usd_total",
  "Total cost in USD for LLM calls",
  ["provider", "model_class"] as const
);

// =============================================================================
// AI LLM Error Metrics (alertable)
// =============================================================================

/**
 * Re-export AiExecutionErrorCode for metrics consumers.
 * Per ERROR_NORMALIZATION_ONCE: metrics receives pre-normalized codes, no introspection.
 */
export type { AiExecutionErrorCode };

export const aiLlmErrorsTotal = getOrCreateCounter(
  "ai_llm_errors_total",
  "Total LLM call errors by type",
  ["provider", "code", "model_class"] as const
);

// =============================================================================
// Public API Metrics
// =============================================================================

export const publicRateLimitExceededTotal = getOrCreateCounter(
  "public_rate_limit_exceeded_total",
  "Public API rate limit violations (aggregated, no PII)",
  ["route", "env"] as const
);

// =============================================================================
// Billing Metrics (alertable)
// =============================================================================

export const billingMissingCostDeferredTotal = getOrCreateCounter(
  "billing_missing_cost_deferred_total",
  "Usage facts deferred due to missing cost (callback expected)",
  ["source_system"] as const
);

export const billingInvariantViolationTotal = getOrCreateCounter(
  "billing_invariant_violation_total",
  "Billing invariant violations by type",
  ["type"] as const
);

export const appBuildInfo = getOrCreateGauge(
  "app_build_info",
  "Build metadata (version, commit SHA) — updated at runtime from APP_BUILD_SHA",
  ["version", "commit_sha"] as const
);

export function setBuildInfo(version: string, commitSha: string) {
  appBuildInfo.labels({ version, commit_sha: commitSha }).set(1);
}

// =============================================================================
// Poly database storage (task.1791071027): sampled by the leader job from the
// Postgres catalog; the operator cannot read node databases.
// =============================================================================

export const polyDbDatabaseBytes = getOrCreateGauge(
  "poly_db_database_bytes",
  "Poly database size in bytes (pg_database_size), sampled every 10 minutes by the job leader",
  ["database"] as const
);

// task.1791071052: freshness of the bytes above. A stalled sampler keeps exporting its last
// bytes; poly.db-runway@1 reads this to refuse a stale sample instead of reading zero growth.
export const polyDbStorageSampledSeconds = getOrCreateGauge(
  "poly_db_storage_sampled_seconds",
  "Unix seconds of the last successful storage sample, set only by the job leader",
  ["database"] as const
);

export const polyDbRelationBytes = getOrCreateGauge(
  "poly_db_relation_bytes",
  "Total relation bytes (table + indexes + TOAST) of the 25 largest public tables",
  ["database", "relation"] as const
);

export const polyDbRelationDeadTuples = getOrCreateGauge(
  "poly_db_relation_dead_tuples",
  "Estimated dead tuples (n_dead_tup) of the 25 largest public tables",
  ["database", "relation"] as const
);

// bug.5113: proof that vacuum completes on the heap AND on the TOAST relation of each sampled table.
export const polyDbRelationToastDeadTuples = getOrCreateGauge(
  "poly_db_relation_toast_dead_tuples",
  "Estimated dead tuples (n_dead_tup) of the TOAST relation of the 25 largest public tables; no series for a table without TOAST",
  ["database", "relation"] as const
);

export const polyDbRelationVacuums = getOrCreateGauge(
  "poly_db_relation_vacuums",
  "vacuum_count + autovacuum_count of a sampled table (part=heap) or its TOAST relation (part=toast)",
  ["database", "relation", "part"] as const
);

export const polyDbRelationLastVacuumSeconds = getOrCreateGauge(
  "poly_db_relation_last_vacuum_seconds",
  "Unix seconds of the later of last_vacuum and last_autovacuum (part=heap|toast); no series for a relation never vacuumed",
  ["database", "relation", "part"] as const
);

// task.1791071201: row counters of the sampled tables, from pg_stat_all_tables. n_tup_ins and n_tup_del are
// cumulative since the stats were last reset (a crash or reset sends them backwards, which reads unavailable);
// n_live_tup is the live row estimate. Rows per day = the window difference; never a relation-bytes delta.
export const polyDbRelationInsertedTuples = getOrCreateGauge(
  "poly_db_relation_inserted_tuples",
  "n_tup_ins (rows inserted since the last stats reset) of the 25 largest public tables",
  ["database", "relation"] as const
);

export const polyDbRelationDeletedTuples = getOrCreateGauge(
  "poly_db_relation_deleted_tuples",
  "n_tup_del (rows deleted since the last stats reset) of the 25 largest public tables",
  ["database", "relation"] as const
);

export const polyDbRelationLiveTuples = getOrCreateGauge(
  "poly_db_relation_live_tuples",
  "n_live_tup (estimated live rows) of the 25 largest public tables",
  ["database", "relation"] as const
);

// task.1791071055: the retention window check. Only the retention job leader sets these, and only when its
// resumable walk over every account completes with every window counted; a pod with no complete walk exports
// no series. A completion older than 26 hours, or no series, reads unknown, never healthy.
export const polyDbRetentionEligibleOver7d = getOrCreateGauge(
  "poly_db_retention_eligible_over_7d",
  "Eligible, non-sample lineage snapshots older than 7 days, counted by the last complete retention window-check walk",
  ["database"] as const
);

export const polyDbRetentionWalkCompletedSeconds = getOrCreateGauge(
  "poly_db_retention_walk_completed_seconds",
  "Unix seconds when the last complete retention window-check walk finished",
  ["database"] as const
);

// =============================================================================
// Polymarket responses (task.1791071155): one process-level diagnostics_channel
// subscriber (polymarket-http-diagnostics.ts) counts every Polymarket HTTP response
// and WebSocket handshake. Closed label sets, zeroed at boot; no URL, wallet, order
// id or body in any label. Read by poly.polymarket-http@1.
// =============================================================================

export const polyPolymarketHttpResponsesTotal = getOrCreateCounter(
  "poly_polymarket_http_responses_total",
  "Polymarket HTTP responses and WebSocket handshakes seen by this process, by API and status class (network = transport error)",
  ["api", "status_class"] as const
);

export const polyKalshiWsPongTimeoutsTotal = getOrCreateCounter(
  "poly_kalshi_ws_pong_timeouts_total",
  "Total Kalshi WebSocket RFC 6455 pong timeouts forcing reconnect",
  ["channel"] as const
);
polyKalshiWsPongTimeoutsTotal.inc({ channel: "orderbook_delta" }, 0);
polyKalshiWsPongTimeoutsTotal.inc({ channel: "ticker" }, 0);

// =============================================================================
// User-boundary geo/domain alignment (task.1791071341): zero raw IPs; closed
// label sets pre-zeroed at boot so poly.geo-domain-alignment@1 sees series.
// =============================================================================

export const polyGeoDomainAccessTotal = getOrCreateCounter(
  "poly_geo_domain_access_total",
  "Incoming request country-vs-domain alignment outcomes (no raw IPs; closed label sets)",
  ["site_jurisdiction", "alignment", "action"] as const
);

for (const labels of [
  { site_jurisdiction: "global", alignment: "aligned", action: "pass" },
  {
    site_jurisdiction: "global",
    alignment: "internal_or_unknown",
    action: "pass",
  },
  {
    site_jurisdiction: "global",
    alignment: "misaligned_blocked",
    action: "block_451",
  },
  {
    site_jurisdiction: "global",
    alignment: "misaligned_blocked",
    action: "redirect_us",
  },
  {
    site_jurisdiction: "global",
    alignment: "misaligned_served",
    action: "header_us_fallback",
  },
  { site_jurisdiction: "us", alignment: "aligned", action: "pass" },
  {
    site_jurisdiction: "us",
    alignment: "internal_or_unknown",
    action: "pass",
  },
  {
    site_jurisdiction: "us",
    alignment: "misaligned_blocked",
    action: "block_451",
  },
  {
    site_jurisdiction: "us",
    alignment: "misaligned_blocked",
    action: "redirect_global",
  },
  {
    site_jurisdiction: "us",
    alignment: "misaligned_served",
    action: "header_global_fallback",
  },
] as const) {
  polyGeoDomainAccessTotal.inc(labels, 0);
}

// =============================================================================
// BYO-AI Auth Metrics (alertable — critical auth path)
// =============================================================================

export const byoAuthTotal = getOrCreateCounter(
  "byo_auth_total",
  "BYO-AI auth flow outcomes (device code + token exchange)",
  ["route", "outcome", "error_code"] as const
);

export const byoAuthDurationMs = getOrCreateHistogram(
  "byo_auth_duration_ms",
  "BYO-AI auth flow latency",
  ["route"] as const,
  [100, 500, 1000, 2000, 5000, 10000, 30000]
);

// =============================================================================
// Helpers
// =============================================================================

/**
 * Map HTTP status code to bucket for low-cardinality label.
 * Returns '2xx', '4xx', or '5xx'.
 */
export function statusBucket(status: number): "2xx" | "4xx" | "5xx" {
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 400 && status < 500) return "4xx";
  return "5xx";
}
