// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/ai/run-tool-limit`
 * Purpose: Bound one graph run in code: how many times one tool may succeed,
 *   and how many tool calls the whole run may make. A prompt or playbook can
 *   ask a model to write once and to stop; only code can hold it.
 * Scope: Pure wrappers over `BoundToolRuntime`. Build them once per run so
 *   the counts are the run's own. They change nothing else about a tool.
 * Invariants:
 *   - COUNT_SUCCESSES_ONLY — a call that throws does not use up the budget, so
 *     a denied or failed write can be retried.
 *   - SLOT_RESERVED_BEFORE_THE_WRITE — a call in flight holds a slot, so two
 *     calls made in the same model turn cannot both land.
 *   - REFUSAL_IS_A_TOOL_ERROR — past the budget the call throws with a message
 *     the model can read; the underlying tool is not invoked.
 *   - A_RUN_ENDS — a run that keeps calling tools after the budget is refused
 *     `grace` times and then aborted. On 2026-12-18 one run on a free model
 *     made 207 tool calls over 10 minutes 38 seconds on candidate-a, longer
 *     than the 10-minute tick it would run on.
 * Side-effects: none of its own.
 * Links: task.1791071039, hourly-decision-loop-postmortem
 * @internal
 */

import type { BoundToolRuntime, ToolSourcePort } from "@cogni/ai-core";

export function limitToolSuccessesPerRun(
  runtime: BoundToolRuntime,
  max: number,
  refusal: string
): BoundToolRuntime {
  let succeeded = 0;
  let inFlight = 0;
  return {
    ...runtime,
    exec: async (validatedArgs, ctx, ...rest) => {
      // Reserve the slot before the write: tool calls from one model message
      // run together, so a count taken only after the write lets both through.
      if (succeeded + inFlight >= max) throw new Error(refusal);
      inFlight += 1;
      try {
        const result = await runtime.exec(validatedArgs, ctx, ...rest);
        succeeded += 1;
        return result;
      } finally {
        inFlight -= 1;
      }
    },
  };
}

/**
 * One tool may land `max` counted results per run, and only a counted result uses a slot.
 * `limitToolSuccessesPerRun` counts any call that does not throw; a tool whose refusals and
 * duplicate answers are ordinary results (`core__poly_failure_bug_file`: `refused`, `exists`)
 * must not spend its one write on them (task.1791071150).
 *   - Calls run one at a time: a call made in the same model turn waits for the one in flight,
 *     then sees the true count, so a second `created` cannot land and a pending `exists` does
 *     not block a later write.
 *   - Past the budget the tool is not invoked; `exhausted()` supplies the typed result (the
 *     tool's own terminal event is the caller's to emit there).
 *   - A call that throws does not use a slot.
 */
export function limitCountedResultsPerRun(
  runtime: BoundToolRuntime,
  options: {
    readonly max: number;
    readonly counts: (result: unknown) => boolean;
    readonly exhausted: (args: unknown) => unknown;
  }
): BoundToolRuntime {
  let counted = 0;
  let tail: Promise<unknown> = Promise.resolve();
  return {
    ...runtime,
    exec: (validatedArgs, ctx, ...rest) => {
      const turn = tail.then(async () => {
        if (counted >= options.max) return options.exhausted(validatedArgs);
        const result = await runtime.exec(validatedArgs, ctx, ...rest);
        if (options.counts(result)) counted += 1;
        return result;
      });
      // The next call waits for this one to settle either way.
      tail = turn.catch(() => undefined);
      return turn;
    },
  };
}

/** The abort reason a run carries when it ignored its tool budget. */
export const RUN_TOOL_BUDGET_EXCEEDED = "run_tool_budget_exceeded" as const;

export interface RunToolBudget {
  /** Count this tool's calls against the run's budget. */
  wrap(runtime: BoundToolRuntime): BoundToolRuntime;
  /** Aborts when the run kept calling tools after `grace` refusals. */
  readonly signal: AbortSignal;
}

/**
 * One budget shared by every tool of one run. The first `max` calls run. Each
 * later call is refused with `refusal`; after `grace` refusals the run aborts.
 */
export function createRunToolBudget(options: {
  readonly max: number;
  readonly grace: number;
  readonly refusal: string;
  /** Called once, when the run is aborted. A stopped tick must be traceable to the fuse. */
  readonly onTrip?: (info: {
    readonly calls: number;
    readonly refused: number;
  }) => void;
}): RunToolBudget {
  const { max, grace, refusal, onTrip } = options;
  const abort = new AbortController();
  let calls = 0;
  let refused = 0;
  return {
    signal: abort.signal,
    wrap: (runtime) => ({
      ...runtime,
      exec: async (validatedArgs, ctx, ...rest) => {
        if (calls >= max) {
          refused += 1;
          if (refused > grace && !abort.signal.aborted) {
            abort.abort(new Error(RUN_TOOL_BUDGET_EXCEEDED));
            onTrip?.({ calls, refused });
          }
          throw new Error(refusal);
        }
        calls += 1;
        return runtime.exec(validatedArgs, ctx, ...rest);
      },
    }),
  };
}

/** The same tool source with every tool counted against one run's budget. */
export function budgetToolSource(
  base: ToolSourcePort,
  budget: RunToolBudget
): ToolSourcePort {
  // Wrapped once per id, so a tool looked up twice keeps one runtime.
  const wrapped = new Map<string, BoundToolRuntime>();
  return {
    getBoundTool: (id) => {
      const known = wrapped.get(id);
      if (known) return known;
      const runtime = base.getBoundTool(id);
      if (!runtime) return runtime;
      const counted = budget.wrap(runtime);
      wrapped.set(id, counted);
      return counted;
    },
    listToolSpecs: () => base.listToolSpecs(),
    hasToolId: (id) => base.hasToolId(id),
  };
}

/**
 * ARGS_CODE_KNOWS: fix arguments the node already knows, whatever the model
 * sent. On 2026-12-18 a tick on candidate-a was told the hypothesis domain,
 * sent another one, and its one write was refused.
 */
export function withFixedArgs(
  runtime: BoundToolRuntime,
  fixed: Readonly<Record<string, unknown>>
): BoundToolRuntime {
  return {
    ...runtime,
    exec: (validatedArgs, ctx, ...rest) =>
      runtime.exec(
        { ...(validatedArgs as Record<string, unknown>), ...fixed },
        ctx,
        ...rest
      ),
  };
}

/**
 * TAG_CODE_KNOWS: add a tag the node needs on every write, kept beside the model's own tags. On 2026-12-18
 * three production ticks filed three hypotheses on one loss: hub search could not find the earlier ones,
 * and a fixed tag lets a tick list them all (bug.5192).
 */
export function withFixedTag(
  runtime: BoundToolRuntime,
  tag: string
): BoundToolRuntime {
  return {
    ...runtime,
    exec: (validatedArgs, ctx, ...rest) => {
      const args = validatedArgs as Record<string, unknown>;
      const sent = Array.isArray(args.tags)
        ? args.tags.filter((t): t is string => typeof t === "string")
        : [];
      return runtime.exec(
        { ...args, tags: [...new Set([...sent, tag])] },
        ctx,
        ...rest
      );
    },
  };
}
