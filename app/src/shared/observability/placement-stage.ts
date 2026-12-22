// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@shared/observability/placement-stage`
 * Purpose: bug.5129 — the ONE timing seam for an order placement. The executor opens
 *   a stage record around `placeIntent`; code deeper in the call (the wallet adapter's
 *   authorize statement, the CLOB signer) adds its own stage durations to the same
 *   record without a new parameter on any port. The executor's
 *   `poly.trade.executor.place_timing` line reads it once at the end.
 * Scope: AsyncLocalStorage plumbing only. No logging, no IO.
 * Invariants:
 *   - ONE_PER_PROCESS (bug.5066): the AsyncLocalStorage lives in the process registry.
 *   - OUTSIDE_A_PLACEMENT_IS_A_NO_OP: recording with no open record does nothing.
 *   - Durations add up, so a stage that runs twice (two signatures) reports its sum.
 * Side-effects: none
 * Links: work/items/bug.5129
 * @public
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { processSingleton } from "@/shared/util/process-singleton";

/** Stage durations (ms) and counts of one placement, keyed by log field name. */
export type PlacementStageRecord = Record<string, number>;

const placementStageStore = processSingleton(
  "poly.placement-stage.als",
  () => new AsyncLocalStorage<PlacementStageRecord>(),
  { persistent: true }
);

/** Run `fn` with `record` as the open placement stage record. */
export function runInPlacementStage<T>(
  record: PlacementStageRecord,
  fn: () => T
): T {
  return placementStageStore.run(record, fn);
}

/**
 * bug.5264 — string fields of a record (e.g. the op a guard read waited
 * behind). Kept beside the numeric record so its consumers stay numeric.
 */
const placementStageLabels = processSingleton(
  "poly.placement-stage.labels",
  () => new WeakMap<PlacementStageRecord, Record<string, string>>(),
  { persistent: true }
);

/** Set the string field `key` on the open placement record, if any. */
export function labelPlacementStage(key: string, value: string): void {
  const record = placementStageStore.getStore();
  if (!record) return;
  const labels = placementStageLabels.get(record) ?? {};
  labels[key] = value;
  placementStageLabels.set(record, labels);
}

/** The string fields set on `record` (empty when none). */
export function placementStageLabelsOf(
  record: PlacementStageRecord
): Readonly<Record<string, string>> {
  return placementStageLabels.get(record) ?? {};
}

/** Set `key` to `value` on the open placement record, if any (no adding). */
export function setPlacementStage(key: string, value: number): void {
  const record = placementStageStore.getStore();
  if (!record || !Number.isFinite(value)) return;
  record[key] = value;
}

/** Add `value` to `key` on the open placement record, if any. */
export function recordPlacementStage(key: string, value: number): void {
  const record = placementStageStore.getStore();
  if (!record || !Number.isFinite(value)) return;
  record[key] = (record[key] ?? 0) + value;
}
