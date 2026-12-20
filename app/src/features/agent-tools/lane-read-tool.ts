// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/agent-tools/lane-read-tool`
 * Purpose: Runner for `core__poly_lane_read` (task.1791071166): list the lanes and arm aliases
 *   named in code, or read one arm's public stamp from one lane, in the `poly.account-read.v1`
 *   envelope.
 * Scope: Transport only. The lane directory and the bounded fetch are injected, so this module
 *   holds no URL, no credential and no IO of its own.
 * Invariants:
 *   - LANES_FROM_CODE: a lane or alias outside the injected directory is refused before any IO.
 *   - NO_FABRICATED_VALUES: a failed fetch is `unavailable` with no `data`, never zeros.
 *   - SAME_SELECT_AND_CAP: `select`, the 24 KB cap and the outline come from the account-read
 *     runner, so both tools read alike.
 *   - NEVER_THROWS: every fault becomes a typed `unavailable`.
 * Side-effects: IO only through the injected `fetchArmStamp`.
 * Links: task.1791071166, https://poly.cognidao.org/knowledge/production-twin
 * @public
 */

import {
  POLY_ACCOUNT_READ_ENVELOPE_VERSION,
  POLY_ACCOUNT_READ_MAX_DATA_BYTES,
  type PolyAccountReadToolReason,
  type PolyLaneReadToolInput,
  type PolyLaneReadToolOutput,
} from "@cogni/poly-graphs";

import { jsonBytes, outline, project, selectTree } from "./account-read-tool";

/** The operation id the envelope names for one arm stamp. */
export const LANE_ARM_STAMP_OPERATION = "poly.maker.arm-stamp.v1" as const;

export type LaneArmStampFetch = (
  lane: string,
  alias: string
) => Promise<
  | { readonly status: "ok"; readonly stamp: unknown }
  | { readonly status: "failed"; readonly reason: string }
>;

export type PolyLaneReadToolDeps = {
  /** Lanes this node may read and the arm aliases each publishes, from code. */
  readonly lanes: readonly { readonly lane: string; readonly arms: readonly string[] }[];
  readonly fetchArmStamp: LaneArmStampFetch;
  readonly now: () => string;
};

const MESSAGES: Record<PolyAccountReadToolReason, string> = {
  unknown_operation: "Unused by this tool.",
  invalid_input:
    "That lane or arm is not in `lanes`. Pick one exactly as listed. Call with no arguments to see them.",
  no_readable_account: "Unused by this tool.",
  source_unavailable:
    "The lane did not return this arm's stamp. Report a gap for this arm and no numbers. Try again on a later tick.",
  read_failed:
    "The read failed inside Poly. This says nothing about the arm. Report a gap and no numbers.",
  too_large:
    "The stamp is over the size limit. Pass `select` with paths from `outline`.",
};

export async function runPolyLaneReadTool(
  deps: PolyLaneReadToolDeps,
  input: PolyLaneReadToolInput
): Promise<PolyLaneReadToolOutput> {
  const lanes = deps.lanes.map((l) => ({ lane: l.lane, arms: [...l.arms] }));
  const envelope = (
    lane: string | null,
    rest: Omit<PolyLaneReadToolOutput, "envelope" | "operation" | "read_at" | "lane">
  ): PolyLaneReadToolOutput => ({
    envelope: POLY_ACCOUNT_READ_ENVELOPE_VERSION,
    operation: lane === null ? null : LANE_ARM_STAMP_OPERATION,
    read_at: deps.now(),
    lane,
    ...rest,
  });
  const unavailable = (
    lane: string | null,
    reason: PolyAccountReadToolReason,
    rest: Partial<PolyLaneReadToolOutput> = {}
  ): PolyLaneReadToolOutput =>
    envelope(lane, {
      status: "unavailable",
      reason,
      message: MESSAGES[reason],
      ...rest,
    });

  if (!input.lane) return envelope(null, { status: "ok", lanes });

  const lane = lanes.find((l) => l.lane === input.lane);
  if (!lane || !input.arm || !lane.arms.includes(input.arm)) {
    return unavailable(input.lane, "invalid_input", { lanes });
  }

  let fetched: Awaited<ReturnType<LaneArmStampFetch>>;
  try {
    fetched = await deps.fetchArmStamp(lane.lane, input.arm);
  } catch {
    return unavailable(lane.lane, "read_failed");
  }
  if (fetched.status !== "ok") {
    return unavailable(lane.lane, "source_unavailable", {
      message: `${MESSAGES.source_unavailable} (${fetched.reason})`,
    });
  }

  const full = fetched.stamp;
  const bytes = jsonBytes(full);
  let data: unknown = full;
  let selected: string[] | undefined;
  if (input.select && input.select.length > 0) {
    const matched = new Set<string>();
    data = project(full, selectTree(input.select), "", matched);
    selected = [...matched].sort();
    if (selected.length === 0) {
      return unavailable(lane.lane, "invalid_input", {
        message: "No `select` path matched the stamp. Pick paths from `outline`.",
        bytes,
        outline: outline(full),
      });
    }
  }
  if (jsonBytes(data) > POLY_ACCOUNT_READ_MAX_DATA_BYTES) {
    return unavailable(lane.lane, "too_large", { bytes, outline: outline(full) });
  }
  return envelope(lane.lane, {
    status: "ok",
    data,
    bytes,
    ...(selected ? { selected } : {}),
  });
}
