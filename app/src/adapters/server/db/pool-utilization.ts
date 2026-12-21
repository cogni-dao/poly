// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@adapters/server/db/pool-utilization`
 * Purpose: Report where a pool's connections go, once a minute (bug.5226).
 * Scope: An `InstrumentClient` for `buildClient` plus a per-window summary. Does not
 *   change pool size, timeouts or any query; does not read SQL parameters.
 * Invariants:
 *   - A unit is one top-level statement or one whole transaction (`begin`); statements
 *     inside a transaction are not separate units.
 *   - A unit is attributed to the first table it touches (the first `from`/`into`/
 *     `update` target in its first statement that names one); none → `(none)`.
 *   - On a one-connection pool, held = completion − max(call, previous completion);
 *     queued = elapsed − held. On a larger pool held = elapsed, queued = 0.
 *   - A unit also carries the job label in effect when it was created (`caller`, from
 *     `@/shared/observability/pool-caller`; `unlabeled` when none); a transaction takes the
 *     label of its `begin`, a lazy query the label at its first `then`. Observability only.
 *   - The summary carries table names, caller labels and timings only: no SQL text, no parameters.
 *   - Freeze (poly-runtime-budgets): a one-connection pool with a pending unit and no
 *     progress for `freezeAfterMs` on two consecutive checks. Progress = a unit completes,
 *     or a statement (a savepoint too) is issued inside an open transaction. The clock is
 *     max(last progress, oldest pending call), so an idle pool and the first call after
 *     boot never trip. Larger pools never freeze. A freeze logs `adapter.db_pool.frozen`
 *     once, then (only when `exitOnFreeze`) exits 70; it re-arms after the next progress.
 * Side-effects: one unref'd interval timer per tracker (log window; freeze check); one
 *   info log per window with a completed or pending unit; at most one error log and one
 *   `exit(70)` per freeze.
 * Links: https://poly.cognidao.org/knowledge/poly-runtime-budgets, https://poly.cognidao.org/work/items/bug.5226
 * @internal
 */

import type { InstrumentClient } from "@cogni/db-client/service";
import type { Sql } from "postgres";

import { EVENT_NAMES } from "@/shared/observability";
import { currentCaller } from "@/shared/observability/pool-caller";

const NO_TABLE = "(none)";
const FREEZE_AFTER_MS = 300_000;
const FREEZE_CHECK_MS = 5_000;
/** Distinct exit code: the platform restarts the pod; logs name the freeze. */
export const POOL_FREEZE_EXIT_CODE = 70;
/** Maker bookkeeping tables: their held ms and units are named on every window (task.1791071193). */
export const MAKER_TABLES = [
  "poly_algorithm_controls",
  "poly_algorithm_observations",
  "poly_algorithm_input_snapshots",
  "poly_maker_runtime_state",
] as const;
const TOP_TABLES = 3;
const TOP_CALLERS = 3;
const TABLE_RE = /\b(?:from|into|update)\s+(?:"?[a-z_][a-z0-9_]*"?\.)?"?([a-z_][a-z0-9_]*)"?/i;

interface TableTotals {
  heldMs: number;
  units: number;
}

export interface PoolUtilizationSummary {
  pool: string;
  max: number;
  windowMs: number;
  units: number;
  busy_ms: number;
  queued_ms: number;
  wait_p50_ms: number;
  wait_max_ms: number;
  wait_p95_ms: number;
  /** Held ms and units for every maker table, zero when none ran. */
  maker: Record<string, { held_ms: number; units: number }>;
  /** Seconds since process start; separates a restart from a steady window. */
  uptime_s: number;
  build_sha?: string;
  /** Units pending at the close of the window (called, not yet completed). */
  pending: number;
  oldest_pending_ms: number;
  top: Array<{ table: string; held_ms: number; units: number }>;
  /** Top callers by held time (task.1791071195); `unlabeled` when no job label was set. */
  callers: Array<{ caller: string; held_ms: number; units: number }>;
}

export type UnitKind = "statement" | "begin" | "reserve";

/** What a freeze line carries: counts, ages and one table name; no SQL text. */
export interface PoolFreeze {
  pool: string;
  max: number;
  pending: number;
  oldest_pending_ms: number;
  kind: UnitKind;
  table: string;
  caller: string;
  since_progress_ms: number;
  /** Statements the oldest pending unit issued (0 for a plain statement or a reservation). */
  statements: number;
  exiting: boolean;
}

/** Read-only view of the tracker for the deep readiness probe. */
export interface PoolSnapshot {
  pool: string;
  max: number;
  pending: number;
  oldest_pending_ms: number;
  /** Age of the last unit that finished without error; null before the first. */
  last_success_age_ms: number | null;
}

export interface PoolUtilization {
  instrument: InstrumentClient;
  /** Pool state now; never touches the database. */
  snapshot(): PoolSnapshot;
  /** Close the current window and return its summary (null when nothing completed or is pending). */
  flush(): PoolUtilizationSummary | null;
  /** One freeze check; the interval timer calls this every `freezeCheckMs`. */
  check(): void;
  stop(): void;
}

interface Unit {
  calledAt: number;
  table: string | null;
  kind: UnitKind;
  statements: number;
  /** The job label in effect when the unit was created (`unlabeled` when none). */
  caller: string;
}

/** First table a statement names, from its SQL text. */
export function firstTable(sqlText: unknown): string | null {
  if (typeof sqlText !== "string") return null;
  const m = TABLE_RE.exec(sqlText);
  return m?.[1] ? m[1].toLowerCase() : null;
}

/** SQL text of a postgres.js call: `unsafe(text)` or a tagged template's strings. */
function textOf(args: unknown[]): string | null {
  const first = args[0];
  if (typeof first === "string") return first;
  if (Array.isArray(first)) return first.join(" ");
  return null;
}

export function createPoolUtilization(options: {
  pool: string;
  max: number;
  log?: {
    info(obj: Record<string, unknown>, msg: string): void;
    error(obj: Record<string, unknown>, msg: string): void;
  };
  intervalMs?: number;
  now?: () => number;
  /** Exit when the pool freezes (preview only; the caller reads the environment). */
  exitOnFreeze?: boolean;
  exit?: (code: number) => void;
  freezeAfterMs?: number;
  freezeCheckMs?: number;
  buildSha?: string | undefined;
  uptimeS?: () => number;
}): PoolUtilization {
  const now = options.now ?? (() => performance.now());
  const oneConnection = options.max === 1;
  let windowStart = now();
  let lastCompletion = Number.NEGATIVE_INFINITY;
  let busy = 0;
  let queued = 0;
  let waits: number[] = [];
  let tables = new Map<string, TableTotals>();
  let callers = new Map<string, TableTotals>();
  const pending = new Set<Unit>();
  const freezeAfterMs = options.freezeAfterMs ?? FREEZE_AFTER_MS;
  let lastProgress = Number.NEGATIVE_INFINITY;
  let lastSuccess = Number.NEGATIVE_INFINITY;
  let stalledChecks = 0;
  let frozen = false;

  /** Something moved: the freeze clock restarts and a reported freeze re-arms. */
  function progress(): void {
    lastProgress = now();
    stalledChecks = 0;
    frozen = false;
  }

  function begin(unit: Unit): void {
    pending.add(unit);
  }

  /** A statement issued inside an open transaction or reservation counts as progress. */
  function statementIssued(unit: Unit): void {
    unit.statements += 1;
    progress();
  }

  function oldestPending(): Unit | null {
    let oldest: Unit | null = null;
    for (const u of pending) if (!oldest || u.calledAt < oldest.calledAt) oldest = u;
    return oldest;
  }

  function check(): void {
    const oldest = oneConnection ? oldestPending() : null;
    if (!oldest) {
      stalledChecks = 0;
      return;
    }
    const at = now();
    const clockStart = Math.max(lastProgress, oldest.calledAt);
    if (at - clockStart < freezeAfterMs) {
      stalledChecks = 0;
      return;
    }
    stalledChecks += 1;
    if (stalledChecks < 2 || frozen) return;
    frozen = true;
    const info: PoolFreeze = {
      pool: options.pool,
      max: options.max,
      pending: pending.size,
      oldest_pending_ms: Math.round(at - oldest.calledAt),
      kind: oldest.kind,
      table: oldest.table ?? NO_TABLE,
      caller: oldest.caller,
      since_progress_ms: Math.round(
        Number.isFinite(lastProgress) ? at - lastProgress : at - oldest.calledAt,
      ),
      statements: oldest.statements,
      exiting: options.exitOnFreeze === true,
    };
    // The line goes out before the exit so the freeze is never silent.
    options.log?.error(
      { event: EVENT_NAMES.DB_POOL_FROZEN, ...info },
      EVENT_NAMES.DB_POOL_FROZEN,
    );
    if (options.exitOnFreeze) {
      (options.exit ?? ((code: number) => process.exit(code)))(
        POOL_FREEZE_EXIT_CODE,
      );
    }
  }

  function complete(unit: Unit, ok = true): void {
    pending.delete(unit);
    progress();
    // A reservation's release is not a statement: it never counts as database success.
    if (ok && unit.kind !== "reserve") lastSuccess = now();
    const at = now();
    const elapsed = Math.max(0, at - unit.calledAt);
    const held = oneConnection
      ? Math.max(0, at - Math.max(unit.calledAt, lastCompletion))
      : elapsed;
    if (at > lastCompletion) lastCompletion = at;
    busy += held;
    queued += elapsed - held;
    waits.push(elapsed - held);
    const key = unit.table ?? NO_TABLE;
    const t = tables.get(key) ?? { heldMs: 0, units: 0 };
    t.heldMs += held;
    t.units += 1;
    tables.set(key, t);
    const c = callers.get(unit.caller) ?? { heldMs: 0, units: 0 };
    c.heldMs += held;
    c.units += 1;
    callers.set(unit.caller, c);
  }

  /** Observe a lazy postgres.js Query from its first `then` (when the driver runs it). */
  function trackQuery<T>(query: T, table: string | null): T {
    const q = query as unknown as {
      then?: (a?: (v: unknown) => unknown, b?: (e: unknown) => unknown) => unknown;
    };
    if (!q || typeof q.then !== "function") return query;
    const originalThen = q.then;
    let tracked = false;
    // biome-ignore lint/suspicious/noThenProperty: wraps the driver's own lazy then; the Query object stays the caller's.
    Object.defineProperty(q, "then", {
      configurable: true,
      writable: true,
      value(
        this: unknown,
        onFulfilled?: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) {
        if (!tracked) {
          tracked = true;
          const unit: Unit = {
            calledAt: now(),
            table,
            kind: "statement",
            statements: 0,
            caller: currentCaller(),
          };
          begin(unit);
          originalThen.call(
            q,
            () => complete(unit, true),
            () => complete(unit, false),
          );
        }
        return originalThen.call(this, onFulfilled, onRejected);
      },
    });
    return query;
  }

  /** The transaction's sql names the unit's table on its first statement that has one. */
  function scope(tx: Sql, unit: Unit): Sql {
    const name = (args: unknown[]) => {
      if (unit.table === null) unit.table = firstTable(textOf(args));
      statementIssued(unit);
    };
    return new Proxy(tx, {
      apply(target, thisArg, args) {
        name(args);
        return Reflect.apply(target, thisArg, args);
      },
      get(target, prop) {
        if (prop === "unsafe") {
          return (...args: Parameters<Sql["unsafe"]>) => {
            name(args);
            return target.unsafe(...args);
          };
        }
        if (prop === "savepoint") {
          return (...args: unknown[]) => {
            statementIssued(unit);
            const last = args.length - 1;
            const fn = args[last];
            const wrapped =
              typeof fn === "function"
                ? [
                    ...args.slice(0, last),
                    (sp: Sql) => (fn as (sp: Sql) => unknown)(scope(sp, unit)),
                  ]
                : args;
            return (
              target as unknown as { savepoint: (...a: unknown[]) => unknown }
            ).savepoint(...wrapped);
          };
        }
        return Reflect.get(target, prop, target);
      },
    });
  }

  const instrument: InstrumentClient = (raw) =>
    new Proxy(raw, {
      apply(target, thisArg, args) {
        return trackQuery(
          Reflect.apply(target, thisArg, args),
          firstTable(textOf(args)),
        );
      },
      get(target, prop) {
        if (prop === "unsafe") {
          return (...args: Parameters<Sql["unsafe"]>) =>
            trackQuery(target.unsafe(...args), firstTable(textOf(args)));
        }
        if (prop === "begin") {
          return (...args: unknown[]) => {
            const unit: Unit = {
              calledAt: now(),
              table: null,
              kind: "begin",
              statements: 0,
              caller: currentCaller(),
            };
            begin(unit);
            const last = args.length - 1;
            const fn = args[last];
            const wrapped =
              typeof fn === "function"
                ? [
                    ...args.slice(0, last),
                    (tx: Sql) => (fn as (tx: Sql) => unknown)(scope(tx, unit)),
                  ]
                : args;
            const run = (
              target.begin as (...a: unknown[]) => Promise<unknown>
            )(...wrapped);
            run.then(
              () => complete(unit, true),
              () => complete(unit, false),
            );
            return run;
          };
        }
        if (prop === "reserve") {
          // A reservation holds the only connection from acquire until release.
          return async (...args: unknown[]) => {
            const unit: Unit = {
              calledAt: now(),
              table: null,
              kind: "reserve",
              statements: 0,
              caller: currentCaller(),
            };
            begin(unit);
            let reserved: { release?: () => unknown };
            try {
              reserved = await (
                target as unknown as {
                  reserve: (...a: unknown[]) => Promise<{ release?: () => unknown }>;
                }
              ).reserve(...args);
            } catch (error) {
              complete(unit, false);
              throw error;
            }
            const release = reserved.release;
            if (typeof release === "function") {
              reserved.release = () => {
                try {
                  return release.call(reserved);
                } finally {
                  complete(unit);
                }
              };
            }
            return reserved;
          };
        }
        return Reflect.get(target, prop, target);
      },
    });

  function snapshot(): PoolSnapshot {
    const at = now();
    const oldest = oldestPending();
    return {
      pool: options.pool,
      max: options.max,
      pending: pending.size,
      oldest_pending_ms: oldest ? Math.round(at - oldest.calledAt) : 0,
      last_success_age_ms: Number.isFinite(lastSuccess)
        ? Math.round(at - lastSuccess)
        : null,
    };
  }

  function flush(): PoolUtilizationSummary | null {
    const end = now();
    const windowMs = end - windowStart;
    windowStart = end;
    const units = waits.length;
    if (units === 0 && pending.size === 0) return null;
    const oldest = oldestPending();
    const sorted = [...waits].sort((a, b) => a - b);
    const top = [...tables.entries()]
      .sort((a, b) => b[1].heldMs - a[1].heldMs)
      .slice(0, TOP_TABLES)
      .map(([table, t]) => ({
        table,
        held_ms: Math.round(t.heldMs),
        units: t.units,
      }));
    const summary: PoolUtilizationSummary = {
      pool: options.pool,
      max: options.max,
      windowMs: Math.round(windowMs),
      units,
      busy_ms: Math.round(busy),
      queued_ms: Math.round(queued),
      wait_p50_ms: Math.round(sorted[Math.floor((units - 1) / 2)] ?? 0),
      wait_max_ms: Math.round(sorted[units - 1] ?? 0),
      wait_p95_ms: Math.round(
        sorted[Math.max(0, Math.ceil(units * 0.95) - 1)] ?? 0,
      ),
      maker: Object.fromEntries(
        MAKER_TABLES.map((name) => {
          const t = tables.get(name);
          return [
            name,
            { held_ms: Math.round(t?.heldMs ?? 0), units: t?.units ?? 0 },
          ];
        }),
      ),
      uptime_s: Math.round(
        options.uptimeS ? options.uptimeS() : process.uptime(),
      ),
      ...(options.buildSha ? { build_sha: options.buildSha } : {}),
      pending: pending.size,
      oldest_pending_ms: oldest ? Math.round(end - oldest.calledAt) : 0,
      top,
      callers: [...callers.entries()]
        .sort((a, b) => b[1].heldMs - a[1].heldMs)
        .slice(0, TOP_CALLERS)
        .map(([caller, t]) => ({
          caller,
          held_ms: Math.round(t.heldMs),
          units: t.units,
        })),
    };
    busy = 0;
    queued = 0;
    waits = [];
    tables = new Map();
    callers = new Map();
    return summary;
  }

  const log = options.log;
  const timer = log
    ? setInterval(() => {
        const summary = flush();
        if (summary) {
          log.info(
            { event: EVENT_NAMES.DB_POOL_UTILIZATION, ...summary },
            EVENT_NAMES.DB_POOL_UTILIZATION,
          );
        }
      }, options.intervalMs ?? 60_000)
    : null;
  timer?.unref?.();
  // Not behind the log guard: the freeze check must run when nothing completes.
  const checkTimer =
    log || options.exitOnFreeze
      ? setInterval(check, options.freezeCheckMs ?? FREEZE_CHECK_MS)
      : null;
  checkTimer?.unref?.();

  return {
    instrument,
    snapshot,
    flush,
    check,
    stop: () => {
      if (timer) clearInterval(timer);
      if (checkTimer) clearInterval(checkTimer);
    },
  };
}
