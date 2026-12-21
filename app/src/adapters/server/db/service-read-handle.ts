// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/service-read-handle`
 * Purpose: One stable service-read handle over recyclable client generations, with a
 *   watchdog fed by read outcomes (bug.5200).
 * Scope: Generation lifecycle, read tracking and the recycle sequence. The pool factory,
 *   the pg_stat_activity read and the backend termination are injected (the singleton in
 *   drizzle.service-read-client.ts wires them to the service pool). No env reads.
 * Invariants:
 *   - STABLE_HANDLE: every reader keeps `handle.db`. Its drizzle API and its `$client`
 *     (also called as a tagged template) delegate to the CURRENT generation, so readers
 *     built at boot reach the fresh client after a recycle.
 *   - TAGGED_GENERATIONS: generation N's application_name is
 *     `cogni_service_read:<boot>:<N>` (<= 63 bytes); match by prefix.
 *   - PROGRESS_IS_A_SERVER_ANSWER: a completed read, a completed statement inside a
 *     transaction, or a Postgres server error (e.g. 57014, also wrapped as `cause`) is
 *     progress. A client-side timeout, 53300/53000/53400 and class 08 are not.
 *   - ROLE_BOUNDED_TIMEOUT: the read connection's statement_timeout is min(10 s, role
 *     default), 10 s when the role has none, resolved once on the service pool. A read
 *     counts as timed out only when silent past that value plus a margin.
 *   - RECYCLE_RULE: no progress for `stallMs` (15 s) while reads time out -> reject every
 *     pending read with `service_read_stalled`, log the old generation's pg_stat_activity
 *     rows, end the old client (timeout 0), terminate ONLY its tagged backends from the
 *     service pool within `terminateBudgetMs` (2 s), then swap in the next generation.
 *     Terminating first frees the role slot the reconnect needs. A missed terminate is
 *     retried with backoff (1 s doubling to 30 s, 2 s per attempt) until it lands.
 *   - RETIRED_FAILS_FAST: a read issued to a retired generation (during a recycle)
 *     rejects with `service_read_stalled` without touching the driver.
 * Side-effects: IO through the injected client factory and service-pool callbacks; timers.
 * Links: work/items/bug.5200, hub atom poly-runtime-budgets
 * @internal
 */

import type { Database } from "@cogni/db-client";
import {
  type InstrumentClient,
  SERVICE_READ_APPLICATION_NAME,
} from "@cogni/db-client/service";

import {
  SERVICE_READ_TIMEOUT_SINK,
  serviceReadStalledError,
} from "@/shared/db/service-read-stall";
import { EVENT_NAMES } from "@/shared/observability/events";

type Sql = Parameters<InstrumentClient>[0];

export const SERVICE_READ_STALL_MS = 15_000;
/** Upper bound of the read client's connection `statement_timeout` (hub: poly-runtime-budgets). */
export const SERVICE_READ_STATEMENT_CAP_MS = 10_000;
/** A read silent this long past the resolved connection statement_timeout counts as timed out. */
export const SERVICE_READ_PENDING_MARGIN_MS = 5_000;
/** Retired-generation terminate retries: first delay, doubling, capped. */
export const SERVICE_READ_TERMINATE_RETRY_MS = 1_000;
export const SERVICE_READ_TERMINATE_RETRY_MAX_MS = 30_000;
export const SERVICE_READ_TERMINATE_BUDGET_MS = 2_000;
export const SERVICE_READ_INSPECT_BUDGET_MS = 1_000;

export interface ServiceReadHandleLog {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface ServiceReadHandleOptions {
  /** Unique per process; `cogni_service_read:<bootId>:<generation>`. */
  bootId: string;
  /**
   * Build one generation's client. Must pass `instrument` to the factory and, when
   * defined, `statementTimeoutMs` as the connection `statement_timeout`.
   */
  connect(
    applicationName: string,
    instrument: InstrumentClient,
    settings: { statementTimeoutMs?: number },
  ): Database;
  /**
   * The role's effective default `statement_timeout` in ms (0 = none), read once on the
   * service pool (same role). Until it resolves, generations add no connection timeout
   * (the role default applies) and only reported timeouts feed the watchdog.
   */
  resolveRoleStatementTimeoutMs?(): Promise<number>;
  /** The generation's pg_stat_activity rows, read on the job-leader-lock connection (service-pool-diagnostics), never the service pool. */
  inspectGeneration(
    applicationName: string,
  ): Promise<ReadonlyArray<Record<string, unknown>>>;
  /** `pg_terminate_backend` on the generation's tagged pids from the service pool; returns the count. */
  terminateGeneration(applicationName: string): Promise<number>;
  log: ServiceReadHandleLog;
  /** Called after each generation is created (pool receipt log). */
  onGeneration?(generation: number, applicationName: string): void;
  stallMs?: number;
  /** Override the derived pending-as-timed-out threshold (tests). */
  pendingTimeoutMs?: number;
  terminateBudgetMs?: number;
  inspectBudgetMs?: number;
  now?: () => number;
}

export interface ServiceReadRecycle {
  generation: number;
  nextGeneration: number;
  applicationName: string;
  nextApplicationName: string;
  stallMs: number;
  terminated: number;
  rejectedReads: number;
  terminateMs: number;
  terminateError: string | null;
}

export interface ServiceReadHandle {
  readonly db: Database;
  generation(): number;
  applicationName(): string;
  /** A caller's own read deadline expired (also reachable via `noteServiceReadTimeout(db)`). */
  noteTimeout(): void;
  /** Force a recycle now (tests, operator tooling). Concurrent calls share one recycle. */
  recycle(reason: string): Promise<ServiceReadRecycle>;
  /** Retired generations whose backends are not yet confirmed terminated. */
  unterminatedGenerations(): string[];
  /** End the current client and stop the watchdog. */
  close(): Promise<void>;
}

/** The old generation's backends as pg_stat_activity sees them (same role, exact tag). */
export async function inspectServiceReadGeneration(
  serviceDb: Database,
  applicationName: string
): Promise<Array<Record<string, unknown>>> {
  const rows = await serviceDb.$client`SELECT pid, state, wait_event_type, wait_event,
      backend_start, xact_start, query_start, state_change, left(query, 200) AS query
    FROM pg_stat_activity
    WHERE application_name = ${applicationName}
      AND usename = current_user
      AND pid <> pg_backend_pid()`;
  return rows.map((row) => ({ ...row }));
}

/** The role's default statement_timeout in ms as this (same-role) session sees it; 0 = none. */
export async function readRoleStatementTimeoutMs(
  serviceDb: Database
): Promise<number> {
  const rows = await serviceDb.$client`SELECT setting, unit FROM pg_settings
    WHERE name = 'statement_timeout'`;
  const value = Number(rows[0]?.setting);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("statement_timeout_unreadable");
  }
  return rows[0]?.unit === "s" ? value * 1000 : value;
}

/** min(10 s, role default); 10 s when the role has none. Never looser than the role. */
export function serviceReadConnectionStatementTimeoutMs(roleMs: number): number {
  return roleMs > 0
    ? Math.min(SERVICE_READ_STATEMENT_CAP_MS, roleMs)
    : SERVICE_READ_STATEMENT_CAP_MS;
}

/** pg_terminate_backend on ONLY this generation's tagged pids; returns how many ended. */
export async function terminateServiceReadGeneration(
  serviceDb: Database,
  applicationName: string
): Promise<number> {
  const rows = await serviceDb.$client`SELECT pid, pg_terminate_backend(pid) AS terminated
    FROM pg_stat_activity
    WHERE application_name = ${applicationName}
      AND usename = current_user
      AND pid <> pg_backend_pid()`;
  return rows.filter((row) => row.terminated === true).length;
}

export function serviceReadApplicationName(
  bootId: string,
  generation: number,
): string {
  return `${SERVICE_READ_APPLICATION_NAME}:${bootId}:${generation}`;
}

interface TrackedRead {
  readonly startedAt: number;
  /** Last statement completion inside this read (a transaction's statements), else its start. */
  activeAt: number;
  reject(err: Error): void;
}

interface Generation {
  readonly id: number;
  readonly applicationName: string;
  readonly pending: Set<TrackedRead>;
  retired: boolean;
  raw: Sql | null;
  client: Sql | null;
  db: Database | null;
}

type RejectableQuery = PromiseLike<unknown> & {
  reject?: (err: unknown) => void;
};

/** Connection-capacity refusals and connection exceptions say nothing about a live backend. */
function isConnectionFailureCode(code: unknown): boolean {
  return (
    typeof code === "string" &&
    (code === "53300" ||
      code === "53000" ||
      code === "53400" ||
      code.startsWith("08"))
  );
}

/**
 * True when Postgres answered: a PostgresError (e.g. 57014), also when an ORM or a
 * transaction wrapped it as `cause` (drizzle 0.44 DrizzleQueryError), up to depth 4.
 * Capacity (53300/53000/53400) and class 08 connection errors are not progress.
 */
export function isServerProgressError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current; depth++) {
    if (typeof current !== "object") return false;
    const record = current as {
      name?: unknown;
      severity?: unknown;
      code?: unknown;
    };
    if (record.name === "PostgresError" || typeof record.severity === "string") {
      return !isConnectionFailureCode(record.code);
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function withBudget<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The abandoned work may still settle later; never let it go unhandled.
  void work.catch(() => {});
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

export function createServiceReadHandle(
  options: ServiceReadHandleOptions,
): ServiceReadHandle {
  const now = options.now ?? (() => Date.now());
  const stallMs = options.stallMs ?? SERVICE_READ_STALL_MS;
  const terminateBudgetMs =
    options.terminateBudgetMs ?? SERVICE_READ_TERMINATE_BUDGET_MS;
  const inspectBudgetMs =
    options.inspectBudgetMs ?? SERVICE_READ_INSPECT_BUDGET_MS;

  let current: Generation = newGeneration(1);
  let recycling: Promise<ServiceReadRecycle> | null = null;
  let closed = false;
  // Watchdog state for the current generation.
  let windowStart: number | null = null;
  let timeouts = 0;
  let checkTimer: ReturnType<typeof setTimeout> | undefined;
  // Connection statement_timeout resolved from the role default (undefined until read).
  let connectionStatementTimeoutMs: number | undefined;
  let resolving: Promise<void> | null = null;
  // Retired generations whose tagged backends are not yet confirmed terminated.
  const unterminated = new Map<
    string,
    { generation: number; attempt: number; timer?: ReturnType<typeof setTimeout> }
  >();

  /** Pending-as-timed-out threshold: resolved connection timeout + margin; none until resolved. */
  function pendingTimeoutMs(): number {
    if (options.pendingTimeoutMs !== undefined) return options.pendingTimeoutMs;
    return connectionStatementTimeoutMs === undefined
      ? Number.POSITIVE_INFINITY
      : connectionStatementTimeoutMs + SERVICE_READ_PENDING_MARGIN_MS;
  }

  function resolveStatementTimeout(): void {
    if (
      resolving ||
      connectionStatementTimeoutMs !== undefined ||
      !options.resolveRoleStatementTimeoutMs
    )
      return;
    resolving = options
      .resolveRoleStatementTimeoutMs()
      .then((roleMs) => {
        const resolved = serviceReadConnectionStatementTimeoutMs(roleMs);
        connectionStatementTimeoutMs = resolved;
        // postgres.js reads options.connection at every connect: the live
        // generation's next connection carries it too.
        const raw = current.raw as unknown as {
          options?: { connection?: Record<string, unknown> };
        } | null;
        const connection = raw?.options?.connection;
        if (connection) connection.statement_timeout = resolved;
        options.log.info(
          {
            event: EVENT_NAMES.DB_POOL_CONFIGURED,
            role: "service_read",
            roleStatementTimeoutMs: roleMs,
            statementTimeoutMs: resolved,
            generation: current.id,
          },
          EVENT_NAMES.DB_POOL_CONFIGURED,
        );
      })
      .catch(() => {})
      .finally(() => {
        resolving = null;
      });
  }

  function newGeneration(id: number): Generation {
    return {
      id,
      applicationName: serviceReadApplicationName(options.bootId, id),
      pending: new Set(),
      retired: false,
      raw: null,
      client: null,
      db: null,
    };
  }

  /** Lazily open the generation's client (postgres.js connects on first query). */
  function materialize(gen: Generation): Generation {
    if (gen.db) return gen;
    const instrument: InstrumentClient = (raw) => {
      gen.raw = raw;
      gen.client = instrumentClient(gen, raw);
      return gen.client;
    };
    resolveStatementTimeout();
    gen.db = options.connect(gen.applicationName, instrument, {
      ...(connectionStatementTimeoutMs !== undefined
        ? { statementTimeoutMs: connectionStatementTimeoutMs }
        : {}),
    });
    if (!gen.client) throw new Error("service_read_instrument_not_applied");
    options.onGeneration?.(gen.id, gen.applicationName);
    return gen;
  }

  function instrumentClient(gen: Generation, raw: Sql): Sql {
    return new Proxy(raw, {
      apply(target, thisArg, args) {
        return trackQuery(gen, Reflect.apply(target, thisArg, args));
      },
      get(target, prop) {
        if (prop === "unsafe") {
          return (...args: Parameters<Sql["unsafe"]>) =>
            trackQuery(gen, target.unsafe(...args));
        }
        if (prop === "begin") {
          return (...args: unknown[]) =>
            trackPromise(gen, (entry) =>
              (target.begin as (...a: unknown[]) => Promise<unknown>)(
                ...wrapScopeArgs(gen, entry, args),
              ),
            );
        }
        return Reflect.get(target, prop, target);
      },
    });
  }

  /** Replace the scope callback so the transaction's own sql is observed per statement. */
  function wrapScopeArgs(
    gen: Generation,
    entry: TrackedRead,
    args: unknown[],
  ): unknown[] {
    const last = args.length - 1;
    const fn = args[last];
    if (typeof fn !== "function") return args;
    const wrapped = (tx: Sql) =>
      (fn as (tx: Sql) => unknown)(instrumentScope(gen, entry, tx));
    return [...args.slice(0, last), wrapped];
  }

  /**
   * A transaction (or savepoint) sql: each completed statement is progress and keeps the
   * enclosing read alive, so a healthy multi-statement transaction is never "silent".
   */
  function instrumentScope(gen: Generation, entry: TrackedRead, tx: Sql): Sql {
    return new Proxy(tx, {
      apply(target, thisArg, args) {
        return observeStatement(
          gen,
          entry,
          Reflect.apply(target, thisArg, args),
        );
      },
      get(target, prop) {
        if (prop === "unsafe") {
          return (...args: Parameters<Sql["unsafe"]>) =>
            observeStatement(gen, entry, target.unsafe(...args));
        }
        if (prop === "savepoint") {
          return (...args: unknown[]) =>
            (
              (target as unknown as { savepoint: (...a: unknown[]) => Promise<unknown> })
                .savepoint
            )(
              ...wrapScopeArgs(gen, entry, args),
            );
        }
        return Reflect.get(target, prop, target);
      },
    });
  }

  function observeStatement<T>(
    gen: Generation,
    entry: TrackedRead,
    query: T,
  ): T {
    const q = query as unknown as RejectableQuery;
    if (!q || typeof q.then !== "function") return query;
    const originalThen = q.then;
    let observed = false;
    // biome-ignore lint/suspicious/noThenProperty: wraps the driver's own lazy then; the Query object stays the caller's.
    Object.defineProperty(q, "then", {
      configurable: true,
      writable: true,
      value(
        this: RejectableQuery,
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) {
        if (!observed) {
          observed = true;
          const done = (err: unknown) => {
            if (!gen.pending.has(entry) || gen !== current || gen.retired) {
              return;
            }
            if (err !== null && !isServerProgressError(err)) return;
            entry.activeAt = now();
            progress();
          };
          originalThen.call(
            q,
            () => done(null),
            (err: unknown) => done(err),
          );
        }
        return originalThen.call(this, onFulfilled, onRejected);
      },
    });
    return query;
  }

  /**
   * Observe a postgres.js Query without replacing it: callers keep `state`, `active`,
   * `cancel()` and `values()`. Tracking starts on the first `then` (the moment the
   * driver executes it), so template fragments that are never awaited are never tracked.
   */
  function trackQuery<T>(gen: Generation, query: T): T {
    const q = query as unknown as RejectableQuery;
    if (!q || typeof q.then !== "function") return query;
    const originalThen = q.then;
    let tracked = false;
    // biome-ignore lint/suspicious/noThenProperty: wraps the driver's own lazy then; the Query object stays the caller's.
    Object.defineProperty(q, "then", {
      configurable: true,
      writable: true,
      value(
        this: RejectableQuery,
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) {
        if (!tracked && gen.retired) {
          // Never hand a retired client to the driver: fail fast, execute nothing.
          return Promise.reject(serviceReadStalledError()).then(
            onFulfilled,
            onRejected,
          );
        }
        if (!tracked) {
          tracked = true;
          const startedAt = now();
          const entry: TrackedRead = {
            startedAt,
            activeAt: startedAt,
            reject: (err) => q.reject?.(err),
          };
          gen.pending.add(entry);
          onStart(gen);
          originalThen.call(
            q,
            () => settle(gen, entry, null),
            (err: unknown) => settle(gen, entry, err),
          );
        }
        return originalThen.call(this, onFulfilled, onRejected);
      },
    });
    return query;
  }

  function trackPromise<T>(
    gen: Generation,
    start: (entry: TrackedRead) => Promise<T>,
  ): Promise<T> {
    if (gen.retired) return Promise.reject(serviceReadStalledError());
    return new Promise<T>((resolve, reject) => {
      const startedAt = now();
      const entry: TrackedRead = { startedAt, activeAt: startedAt, reject };
      gen.pending.add(entry);
      onStart(gen);
      start(entry).then(
        (value) => {
          settle(gen, entry, null);
          resolve(value);
        },
        (err: unknown) => {
          settle(gen, entry, err);
          reject(err);
        },
      );
    });
  }

  function onStart(gen: Generation): void {
    if (gen !== current || gen.retired) return;
    if (windowStart === null) windowStart = now();
    arm();
  }

  function settle(gen: Generation, entry: TrackedRead, err: unknown): void {
    if (!gen.pending.delete(entry)) return;
    if (gen !== current || gen.retired) return;
    if (err === null || isServerProgressError(err)) progress();
  }

  function progress(): void {
    timeouts = 0;
    disarm();
    windowStart = current.pending.size > 0 ? now() : null;
    if (windowStart !== null) arm();
  }

  function noteTimeout(): void {
    if (closed || current.retired) return;
    timeouts += 1;
    if (windowStart === null) windowStart = now();
    check();
  }

  function disarm(): void {
    if (checkTimer !== undefined) clearTimeout(checkTimer);
    checkTimer = undefined;
  }

  function arm(delayMs?: number): void {
    if (closed || checkTimer !== undefined || windowStart === null) return;
    const delay = delayMs ?? Math.max(0, windowStart + stallMs - now());
    checkTimer = setTimeout(() => {
      checkTimer = undefined;
      check();
    }, delay);
    checkTimer.unref?.();
  }

  function check(): void {
    if (closed || recycling || windowStart === null) return;
    const elapsed = now() - windowStart;
    if (elapsed < stallMs) {
      arm();
      return;
    }
    let inferred = 0;
    const silentAfter = pendingTimeoutMs();
    for (const entry of current.pending) {
      if (now() - entry.activeAt >= silentAfter) inferred += 1;
    }
    if (timeouts + inferred > 0) {
      void recycle("watchdog");
      return;
    }
    if (current.pending.size === 0) {
      windowStart = null;
      return;
    }
    arm(1_000);
  }

  async function runRecycle(reason: string): Promise<ServiceReadRecycle> {
    const old = current;
    old.retired = true;
    const stalledFor = windowStart === null ? 0 : now() - windowStart;
    disarm();
    windowStart = null;
    timeouts = 0;

    // Pending reads fail now with the distinct code; their callers stop waiting.
    const stalled = serviceReadStalledError();
    const rejectedReads = old.pending.size;
    for (const entry of old.pending) entry.reject(stalled);
    old.pending.clear();

    if (old.raw) {
      let rows: ReadonlyArray<Record<string, unknown>> = [];
      let inspectError: string | null = null;
      try {
        rows = await withBudget(
          options.inspectGeneration(old.applicationName),
          inspectBudgetMs,
          "inspect_timeout",
        );
      } catch (err) {
        inspectError = err instanceof Error ? err.message : String(err);
      }
      options.log.warn(
        {
          event: EVENT_NAMES.DB_SERVICE_READ_STALLED,
          reason,
          generation: old.id,
          application_name: old.applicationName,
          stall_ms: stalledFor,
          rejected_reads: rejectedReads,
          backend_count: rows.length,
          backends: rows,
          inspect_error: inspectError,
        },
        EVENT_NAMES.DB_SERVICE_READ_STALLED,
      );
      // End without draining: a silent socket would never drain.
      void old.raw.end({ timeout: 0 }).catch(() => {});
    }

    const terminateStarted = now();
    let terminated = 0;
    let terminateError: string | null = null;
    if (old.raw) {
      try {
        terminated = await withBudget(
          options.terminateGeneration(old.applicationName),
          terminateBudgetMs,
          "terminate_timeout",
        );
      } catch (err) {
        terminateError = err instanceof Error ? err.message : String(err);
      }
    }
    const terminateMs = now() - terminateStarted;

    const next = newGeneration(old.id + 1);
    current = next;
    const result: ServiceReadRecycle = {
      generation: old.id,
      nextGeneration: next.id,
      applicationName: old.applicationName,
      nextApplicationName: next.applicationName,
      stallMs: stalledFor,
      terminated,
      rejectedReads,
      terminateMs,
      terminateError,
    };
    options.log.warn(
      {
        event: EVENT_NAMES.DB_SERVICE_READ_RECYCLED,
        reason,
        generation: result.generation,
        next_generation: result.nextGeneration,
        application_name: result.applicationName,
        next_application_name: result.nextApplicationName,
        stall_ms: result.stallMs,
        terminated: result.terminated,
        rejected_reads: result.rejectedReads,
        terminate_ms: result.terminateMs,
        terminate_error: result.terminateError,
      },
      EVENT_NAMES.DB_SERVICE_READ_RECYCLED,
    );
    if (old.raw && terminateError !== null) {
      // A missed terminate leaves the old backend holding the role slot the next
      // generation needs: retry it, bounded and backed off, until it lands.
      scheduleTerminateRetry(old.applicationName, old.id, 1);
    }
    return result;
  }

  function scheduleTerminateRetry(
    applicationName: string,
    generation: number,
    attempt: number,
  ): void {
    if (closed) return;
    const delay = Math.min(
      SERVICE_READ_TERMINATE_RETRY_MAX_MS,
      SERVICE_READ_TERMINATE_RETRY_MS * 2 ** (attempt - 1),
    );
    const timer = setTimeout(() => {
      void retryTerminate(applicationName, generation, attempt);
    }, delay);
    timer.unref?.();
    unterminated.set(applicationName, { generation, attempt, timer });
  }

  async function retryTerminate(
    applicationName: string,
    generation: number,
    attempt: number,
  ): Promise<void> {
    if (closed) return;
    let terminated = 0;
    let error: string | null = null;
    try {
      terminated = await withBudget(
        options.terminateGeneration(applicationName),
        terminateBudgetMs,
        "terminate_timeout",
      );
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    options.log.warn(
      {
        event: EVENT_NAMES.DB_SERVICE_READ_TERMINATE_RETRIED,
        generation,
        application_name: applicationName,
        attempt,
        terminated,
        terminate_error: error,
      },
      EVENT_NAMES.DB_SERVICE_READ_TERMINATE_RETRIED,
    );
    if (error === null) {
      unterminated.delete(applicationName);
      return;
    }
    scheduleTerminateRetry(applicationName, generation, attempt + 1);
  }

  function recycle(reason: string): Promise<ServiceReadRecycle> {
    if (!recycling) {
      recycling = runRecycle(reason).finally(() => {
        recycling = null;
      });
    }
    return recycling;
  }

  /**
   * The current generation's db. While a recycle is in flight this is the retired
   * generation, whose reads fail fast. A recycle of a never-opened generation swaps
   * synchronously, so a retired generation is always materialized.
   */
  function currentDb(): Database {
    return materialize(current).db as Database;
  }

  function currentClient(): Sql {
    currentDb();
    return current.client as Sql;
  }

  const stableClient = new Proxy(function serviceReadClient() {}, {
    apply(_target, thisArg, args) {
      return Reflect.apply(currentClient(), thisArg, args);
    },
    get(_target, prop) {
      const client = currentClient();
      const value = Reflect.get(client, prop, client);
      return typeof value === "function" ? value.bind(client) : value;
    },
    has(_target, prop) {
      return Reflect.has(currentClient(), prop);
    },
  }) as unknown as Sql;

  const db = new Proxy({} as Database, {
    get(_target, prop) {
      if (prop === "$client") return stableClient;
      if (prop === SERVICE_READ_TIMEOUT_SINK) return noteTimeout;
      const target = currentDb();
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    has(_target, prop) {
      if (prop === "$client" || prop === SERVICE_READ_TIMEOUT_SINK) return true;
      return Reflect.has(currentDb(), prop);
    },
  });

  return {
    db,
    generation: () => current.id,
    applicationName: () => current.applicationName,
    noteTimeout,
    recycle,
    unterminatedGenerations: () => [...unterminated.keys()],
    async close() {
      closed = true;
      disarm();
      for (const retry of unterminated.values()) clearTimeout(retry.timer);
      unterminated.clear();
      const raw = current.raw;
      if (raw) await raw.end({ timeout: 0 }).catch(() => {});
    },
  };
}
