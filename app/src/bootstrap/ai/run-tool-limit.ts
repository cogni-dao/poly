// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/ai/run-tool-limit`
 * Purpose: Bound how many times one tool may succeed inside one graph run. The
 *   bound is node policy held in code: a prompt or playbook can ask a model to
 *   write once, but only code can stop the second write.
 * Scope: A pure wrapper over one `BoundToolRuntime`. Build it once per run so
 *   the count is the run's own. It changes nothing else about the tool.
 * Invariants:
 *   - COUNT_SUCCESSES_ONLY — a call that throws does not use up the budget, so
 *     a denied or failed write can be retried.
 *   - SLOT_RESERVED_BEFORE_THE_WRITE — a call in flight holds a slot, so two
 *     calls made in the same model turn cannot both land.
 *   - REFUSAL_IS_A_TOOL_ERROR — past the budget the call throws with a message
 *     the model can read; the underlying tool is not invoked.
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
