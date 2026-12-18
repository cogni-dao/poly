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

import type { BoundToolRuntime } from "@cogni/ai-core";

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
}): RunToolBudget {
  const { max, grace, refusal } = options;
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
          }
          throw new Error(refusal);
        }
        calls += 1;
        return runtime.exec(validatedArgs, ctx, ...rest);
      },
    }),
  };
}
