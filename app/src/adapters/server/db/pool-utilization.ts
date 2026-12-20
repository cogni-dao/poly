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
 *   - The summary carries table names and timings only: no SQL text, no parameters.
 * Side-effects: one unref'd interval timer per tracker; one info log per non-empty window.
 * Links: https://poly.cognidao.org/knowledge/poly-runtime-budgets, https://poly.cognidao.org/work/items/bug.5226
 * @internal
 */

import type { InstrumentClient } from "@cogni/db-client/service";
import type { Sql } from "postgres";

import { EVENT_NAMES } from "@/shared/observability";

const NO_TABLE = "(none)";
const TOP_TABLES = 3;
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
  top: Array<{ table: string; held_ms: number; units: number }>;
}

export interface PoolUtilization {
  instrument: InstrumentClient;
  /** Close the current window and return its summary (null when no unit completed). */
  flush(): PoolUtilizationSummary | null;
  stop(): void;
}

interface Unit {
  calledAt: number;
  table: string | null;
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
  log?: { info(obj: Record<string, unknown>, msg: string): void };
  intervalMs?: number;
  now?: () => number;
}): PoolUtilization {
  const now = options.now ?? (() => performance.now());
  const oneConnection = options.max === 1;
  let windowStart = now();
  let lastCompletion = Number.NEGATIVE_INFINITY;
  let busy = 0;
  let queued = 0;
  let waits: number[] = [];
  let tables = new Map<string, TableTotals>();

  function complete(unit: Unit): void {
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
          const unit: Unit = { calledAt: now(), table };
          originalThen.call(
            q,
            () => complete(unit),
            () => complete(unit),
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
            const unit: Unit = { calledAt: now(), table: null };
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
              () => complete(unit),
              () => complete(unit),
            );
            return run;
          };
        }
        return Reflect.get(target, prop, target);
      },
    });

  function flush(): PoolUtilizationSummary | null {
    const end = now();
    const windowMs = end - windowStart;
    windowStart = end;
    const units = waits.length;
    if (units === 0) return null;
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
      top,
    };
    busy = 0;
    queued = 0;
    waits = [];
    tables = new Map();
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

  return {
    instrument,
    flush,
    stop: () => {
      if (timer) clearInterval(timer);
    },
  };
}
