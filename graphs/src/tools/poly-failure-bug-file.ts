// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-graphs/tools/poly-failure-bug-file`
 * Purpose: ONE write tool for the autoresearch graph: file one failure bug for an algorithm failure
 *   that the host itself re-reads from `poly.account.algorithm-failures.v1` (task.1791071150, hub
 *   `graph-poly-algorithm-evaluation` §Failure bugs). The model picks which open failure to file and
 *   writes a suspected cause; code finds the evidence, builds the label and the body, dedupes, and
 *   writes.
 * Scope: Pure contract: name, schemas, description, authority. The app binds execution per request
 *   in `@bootstrap/ai/principal-tool-source` over `@features/agent-tools` (`fileFailureBug`).
 * Invariants:
 *   - ADMIN_LOCK_REQUIRED: `requires` is the node lock `work:file`, subject `admin`. Lock off: the
 *     host withholds the tool; a signed-in member's chat cannot file hub bugs as the node AI.
 *   - EVIDENCE_FROM_CODE: the input names a row, never numbers. Counts, label and body are the host's.
 *   - FLAT_OUTPUT_NO_UNIONS: one flat object with optional fields.
 *   - NO_FABRICATED_VALUES: a refusal carries no item id unless an item already exists for the label.
 * Side-effects: none
 * Links: task.1791071150, https://poly.cognidao.org/knowledge/graph-poly-algorithm-evaluation
 * @public
 */

import type { BoundTool, ToolContract } from "@cogni/local-ai-tools";
import { z } from "zod";

export const POLY_FAILURE_BUG_FILE_TOOL_NAME =
  "core__poly_failure_bug_file" as const;

/** Version of this tool's answer. Bump only when a field changes meaning. */
export const POLY_FAILURE_BUG_FILE_ENVELOPE_VERSION =
  "poly.failure-bug-file.v1" as const;

/** The node lock that gates the tool. */
export const POLY_FAILURE_BUG_FILE_SCOPE = "work:file" as const;

/** The cause the host keeps; the model may send more and the host cuts it. */
export const POLY_FAILURE_BUG_CAUSE_MAX_CHARS = 600;

export type PolyFailureBugFileToolInput = {
  account: string;
  algorithm: string;
  mode: string;
  outcome: string;
  reason?: string | null | undefined;
  cause: string;
};

export const PolyFailureBugFileToolInputSchema: z.ZodType<PolyFailureBugFileToolInput> =
  z.object({
    account: z
      .string()
      .min(1)
      .max(64)
      .describe(
        "Billing account id exactly as `core__poly_account_read` lists it in `accounts`. Never ask a person for it."
      ),
    algorithm: z
      .string()
      .min(1)
      .max(80)
      .describe(
        "Dotted algorithm family id, for example `poly.market-maker.two-sided`."
      ),
    mode: z
      .string()
      .min(1)
      .max(20)
      .describe("The failure row's `mode`, exactly as the read returned it."),
    outcome: z
      .string()
      .min(1)
      .max(20)
      .describe("The failure row's `outcome`, exactly as the read returned it."),
    reason: z
      .string()
      .max(200)
      .nullable()
      .optional()
      .describe(
        "The failure row's `reason`, exactly as the read returned it. Omit or send null when the row's reason is null."
      ),
    cause: z
      .string()
      .min(1)
      .max(2_000)
      .describe(
        `Your suspected cause in plain words, at most ${POLY_FAILURE_BUG_CAUSE_MAX_CHARS} characters. The host files it as an unverified hypothesis. No links.`
      ),
  });

export const PolyFailureBugFileOutcomeSchema = z.enum([
  "created",
  "exists",
  "refused",
]);
export type PolyFailureBugFileOutcome = z.infer<
  typeof PolyFailureBugFileOutcomeSchema
>;

/** Why a call filed nothing. One terminal event carries the same value. */
export const PolyFailureBugFileRefusalSchema = z.enum([
  /** The account id is not a billing account id. */
  "invalid_input",
  /** Denied, or no such saved fact. One code on purpose, as for the account read. */
  "no_readable_account",
  /** The failures read's source did not answer. */
  "source_unavailable",
  /** The failures read failed inside Poly. */
  "read_failed",
  /** The read was partial (`complete: false`). */
  "read_incomplete",
  /** The read is over the 24 KB tool limit. */
  "read_too_large",
  /** No row matches the mode, outcome and reason. */
  "row_not_found",
  /** The matched row is a hold or acting, not a failure. */
  "not_a_failure",
  /** Fewer than 3 markets and under 1,800 seconds in state. */
  "below_floor",
  /** Five failure items already wait at `needs_triage`. */
  "backpressure",
  /** A human cancelled this label's bug. It stays closed. */
  "cancelled",
  /** The label's bug is done and the failure has not returned at the floor since. */
  "not_recurring",
  /** The work-item list could not be read, so duplicates cannot be ruled out. */
  "dedupe_unavailable",
  /** The create failed. Nothing was filed. */
  "create_failed",
  /** The item was created but its read-back differs; `item_id` names it. Do not refile. */
  "readback_mismatch",
  /** This run already filed one bug. */
  "run_slot_used",
]);
export type PolyFailureBugFileRefusal = z.infer<
  typeof PolyFailureBugFileRefusalSchema
>;

export const PolyFailureBugFileToolOutputSchema = z.object({
  envelope: z
    .literal(POLY_FAILURE_BUG_FILE_ENVELOPE_VERSION)
    .describe("Version of this answer."),
  outcome: PolyFailureBugFileOutcomeSchema.describe(
    "created = a bug was filed. exists = an open bug already holds this label. refused = nothing was filed; read `reason`."
  ),
  reason: PolyFailureBugFileRefusalSchema.optional().describe(
    "Why nothing was filed, when outcome is refused."
  ),
  message: z.string().describe("What happened and what to do next."),
  item_id: z
    .string()
    .optional()
    .describe("The bug that was created, or the open one that already exists."),
  revision: z.number().int().min(0).optional().describe("Its revision."),
  label: z
    .string()
    .optional()
    .describe("The `failure-class:` label the host built from the matched row."),
  work_status: z.string().optional().describe("Its status."),
  creator: z
    .string()
    .optional()
    .describe("Who filed it, as the store recorded the write."),
});

export type PolyFailureBugFileToolOutput = z.infer<
  typeof PolyFailureBugFileToolOutputSchema
>;

export const polyFailureBugFileToolContract: ToolContract<
  typeof POLY_FAILURE_BUG_FILE_TOOL_NAME,
  PolyFailureBugFileToolInput,
  PolyFailureBugFileToolOutput,
  PolyFailureBugFileToolOutput
> = {
  name: POLY_FAILURE_BUG_FILE_TOOL_NAME,
  description:
    "File ONE bug for an algorithm failure you found with `core__poly_account_read` (`poly.account.algorithm-failures.v1`). " +
    "Name the account, the algorithm and the failure row's mode, outcome and reason exactly as the read returned them, and write your suspected cause. " +
    "The host re-reads the failure itself, refuses a hold, a partial read or noise (under 3 markets and under 1,800 seconds), " +
    "builds the label and the evidence, and answers `exists` when an open bug already holds the label. " +
    "It files at most one bug a run, and a refusal or `exists` does not use that. Report the answer as it is; never claim a bug the answer does not name.",
  effect: "state_change",
  requires: {
    scope: POLY_FAILURE_BUG_FILE_SCOPE,
    kind: "node",
    subject: "admin",
    label: "File failure bugs",
    description:
      "Let the node AI file one bug for an algorithm failure it can show evidence for.",
  },
  inputSchema: PolyFailureBugFileToolInputSchema,
  outputSchema: PolyFailureBugFileToolOutputSchema,
  redact: (output) => output,
  allowlist: [
    "envelope",
    "outcome",
    "reason",
    "message",
    "item_id",
    "revision",
    "label",
    "work_status",
    "creator",
  ] as const,
};

/** Catalog registration stub; the app binds the runtime per request (it holds the principal, the read and the store). */
export const polyFailureBugFileBoundTool: BoundTool<
  typeof POLY_FAILURE_BUG_FILE_TOOL_NAME,
  PolyFailureBugFileToolInput,
  PolyFailureBugFileToolOutput,
  PolyFailureBugFileToolOutput
> = {
  contract: polyFailureBugFileToolContract,
  implementation: {
    execute: () => {
      throw new Error(
        "core__poly_failure_bug_file has no package implementation. Resolve it from the per-request source " +
          "built by @bootstrap/ai/principal-tool-source createFailureBugToolSource."
      );
    },
  },
};
