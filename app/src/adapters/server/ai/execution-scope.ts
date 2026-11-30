// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@adapters/server/ai/execution-scope`
 * Purpose: AsyncLocalStorage-based execution scope for billing, abort signal, and usage source.
 * Scope: Provides per-run billing context, abort signal, and usage source (SourceSystem) to static inner providers via Node-native ALS. Does not carry shared contract types — billing is app-local.
 * Invariants:
 *   - ALS_NOT_SHARED: ExecutionScope is app-local, never exported to @cogni/graph-execution-core
 *   - BILLING_SET_BY_LAUNCHER: runInScope is called by the launcher (chat, schedule, webhook)
 *   - PROCESS_WIDE_STORE: the store lives in the process registry (`processSingleton`,
 *     persistent), not in a module variable — see CONTEXT_CARRIERS_ARE_PROCESS_WIDE in
 *     shared/util/process-singleton.ts. Writer (`runInScope`, request graph) and reader
 *     (`getExecutionScope`, the container's tools) may be different module copies.
 *   - ABORT_CHAT_ONLY: abortSignal is temporary tech debt for browser disconnect, not durable cancellation
 * Side-effects: none (ALS is process-scoped, no I/O)
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/unified-graph-launch.md
 * @public
 */

import { AsyncLocalStorage } from "node:async_hooks";

import type { SourceSystem } from "@cogni/ai-core";
import type { WriteRunKind } from "@cogni/work-items";
import type { BillingContext, LlmService } from "@/ports";
import { processSingleton } from "@/shared/util/process-singleton";

/**
 * Per-run execution scope set by the launcher, read by static inner providers.
 *
 * Contains only billing + optional abort + resolved LlmService. Tracing flows via OTel.
 * Shared ExecutionContext (actorUserId, sessionId, etc.) flows via runGraph(req, ctx).
 */
export interface ExecutionScope {
  readonly billing: BillingContext;
  /** The run this scope serves. A tool that needs per-run state (the sandbox folder) reads it here. */
  readonly runId?: string;
  /** Actor who initiated this run. Used by tools that need user-scoped operations (e.g., schedule CRUD). */
  readonly actorUserId?: string;
  /** The acting agent principal's user id (agent_principals.user_id). Bound per tool call by the guard. */
  readonly principalId?: string;
  /** The run record's kind (`graph_runs.run_kind`), host-set when the record names one. Absent when the record is missing or unreadable: the write then carries no `Run:` line. */
  readonly runKind?: WriteRunKind;
  readonly subjectUserId?: string;
  /** Chat-only temporary tech debt — browser disconnect, not durable cancellation. */
  readonly abortSignal?: AbortSignal;
  /** Resolved LlmService for this run (from ModelProviderPort.createLlmService). */
  readonly llmService: LlmService;
  /** Billing source system for usage attribution (from ModelProviderPort.usageSource). */
  readonly usageSource: SourceSystem;
}

// CONTEXT_CARRIERS_ARE_PROCESS_WIDE (bug.5066): the process-wide container's tools
// (schedule, sandbox, ...) call getExecutionScope() from the bundle graph that built
// the container, while runInScope() runs in the graph serving the request. A
// module-level store would be two stores: the tool would read an empty one.
const executionScopeStorage = processSingleton(
  "ai.execution-scope.als",
  () => new AsyncLocalStorage<ExecutionScope>(),
  { persistent: true }
);

/**
 * Get the current execution scope. Throws if called outside runInScope.
 */
export function getExecutionScope(): ExecutionScope {
  const scope = executionScopeStorage.getStore();
  if (!scope) {
    throw new Error(
      "getExecutionScope() called outside runInScope — billing context not available",
    );
  }
  return scope;
}

/** The current execution scope, or undefined outside runInScope. For observers that must never throw (story.0061). */
export function findExecutionScope(): ExecutionScope | undefined {
  return executionScopeStorage.getStore();
}

/**
 * Run a function within an execution scope.
 * Sets billing + abort for the duration of the call (and all async continuations).
 */
export function runInScope<T>(scope: ExecutionScope, fn: () => T): T {
  return executionScopeStorage.run(scope, fn);
}
