// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@shared/observability/pool-caller`
 * Purpose: task.1791071195 — name the job behind every unit on the service pool. A job
 *   starts under `asCaller("order-reconciler", start)`; every timer and continuation it
 *   creates inherits the label, so the pool's utilization log can say whose held seconds
 *   they are. The db adapter reads `currentCaller()` when it creates a unit.
 * Scope: AsyncLocalStorage plumbing only. No logging, no IO, no gate, cap or refusal:
 *   a missing label reads `unlabeled` and changes nothing else.
 * Invariants:
 *   - ONE_PER_PROCESS (bug.5066): the AsyncLocalStorage lives in the process registry, so
 *     the db adapter and the container share it across bundle graphs.
 *   - UNLABELED_IS_A_VALUE: no label is reported as `unlabeled`, never dropped.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-service-pool-callers, work/items/task.1791071195
 * @public
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { processSingleton } from "@/shared/util/process-singleton";

export const UNLABELED_CALLER = "unlabeled";

const callerStore = processSingleton(
  "poly.pool-caller.als",
  () => new AsyncLocalStorage<string>(),
  { persistent: true },
);

/** Run `fn` under the caller label `name`. */
export function runAsCaller<T>(name: string, fn: () => T): T {
  return callerStore.run(name, fn);
}

/** `fn` that runs under the caller label `name`; arguments and result pass through. */
export function asCaller<A extends unknown[], R>(
  name: string,
  fn: (...args: A) => R,
): (...args: A) => R {
  return (...args: A) => callerStore.run(name, () => fn(...args));
}

/** The label of the job running now, or `unlabeled`. */
export function currentCaller(): string {
  return callerStore.getStore() ?? UNLABELED_CALLER;
}
