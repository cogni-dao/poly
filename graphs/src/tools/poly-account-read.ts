// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-graphs/tools/poly-account-read`
 * Purpose: ONE agent tool over the whole account-read capability plane. The
 *   agent names any operation in the published catalog and passes that
 *   operation's own input; the answer always arrives in the same envelope.
 * Scope: Pure contract — name, schemas, description. The app binds execution
 *   per request in `@bootstrap/ai/principal-tool-source`.
 * Invariants:
 *   - ENVELOPE_IS_THE_CONTRACT — the envelope fields below are the only shape
 *     this tool owns, and they are versioned by `envelope`. Operation inputs
 *     and outputs belong to the capability descriptors and pass through
 *     unchanged, so a capability can be added or revised with no change here.
 *   - CATALOG_IS_GENERATED — the operation list and each input schema are
 *     projected from `POLY_ACCOUNT_READ_OPERATIONS` at call time. Nothing about
 *     an individual operation is written in this file or in a prompt.
 *   - PRINCIPAL_NEVER_IN_ARGS — the caller is never an argument. An operation
 *     may take a `billing_account_id`; authority to read it is decided by the
 *     capability plane from the run's principal.
 *   - FLAT_OUTPUT_NO_UNIONS — one flat object with optional fields, so every
 *     provider's tool-schema dialect can represent it.
 *   - NO_FABRICATED_VALUES — a non-ok envelope carries no `data`. Absence of a
 *     value is never a zero.
 * Side-effects: none
 * Links: task.1791071039, story.5006
 * @public
 */

import type { BoundTool, ToolContract } from "@cogni/local-ai-tools";
import { z } from "zod";

export const POLY_ACCOUNT_READ_TOOL_NAME = "core__poly_account_read" as const;

/** Version of the envelope. Bump only when an envelope field changes meaning. */
export const POLY_ACCOUNT_READ_ENVELOPE_VERSION =
  "poly.account-read.v1" as const;

/** Largest `data` this tool returns in one call, in UTF-8 bytes of JSON. */
export const POLY_ACCOUNT_READ_MAX_DATA_BYTES = 24_000;

export type PolyAccountReadToolInput = {
  operation?: string | undefined;
  input?: Record<string, unknown> | undefined;
  select?: string[] | undefined;
};

const inputSchema = z.object({
  operation: z
    .string()
    .min(1)
    .max(120)
    .optional()
    .describe(
      "Id of the read to run, exactly as the catalog lists it. Omit it to get the catalog: every operation with its input schema, plus the accounts you can read."
    ),
  // Some models send a nested object as a JSON string. Accept that spelling;
  // the published schema stays a plain object.
  input: z
    .preprocess((value) => {
      if (typeof value !== "string") return value;
      try {
        return JSON.parse(value);
      } catch {
        return value;
      }
    }, z.record(z.string(), z.unknown()))
    .optional()
    .describe(
      "Arguments for that operation, as its input schema in the catalog describes them."
    ),
  select: z
    .array(z.string().min(1).max(200))
    .max(40)
    .optional()
    .describe(
      "Optional dot paths to keep from the result, for example `summary` or `markets.net_pnl_usdc`. A path through a list applies to every item. Use it when a result is too large."
    ),
});

/**
 * The `input` preprocess widens zod's inferred INPUT type to `unknown`, which a
 * `ToolContract` does not accept. The parsed type is exactly the one declared.
 */
export const PolyAccountReadToolInputSchema =
  inputSchema as unknown as z.ZodType<PolyAccountReadToolInput>;

/** Why a call produced no facts. */
export const PolyAccountReadToolReasonSchema = z.enum([
  /** The id is not in the catalog. The envelope lists the valid ids. */
  "unknown_operation",
  /** The operation rejected its arguments. `message` says why. */
  "invalid_input",
  /**
   * Denied, or no such saved fact. Deliberately one code: the difference is
   * what the capability plane withholds from a caller without access.
   */
  "no_readable_account",
  /** The operation's upstream source did not answer. Retry later. */
  "source_unavailable",
  /** Internal failure. Not a statement about the data. */
  "read_failed",
  /** The result exceeds the byte limit. `outline` shows what to select. */
  "too_large",
]);

export type PolyAccountReadToolReason = z.infer<
  typeof PolyAccountReadToolReasonSchema
>;

export const PolyAccountReadToolOutputSchema = z.object({
  envelope: z
    .literal(POLY_ACCOUNT_READ_ENVELOPE_VERSION)
    .describe("Version of this envelope."),
  status: z
    .enum(["ok", "unavailable"])
    .describe(
      "ok = `data` or the catalog is included. unavailable = no facts were returned; read `reason` and `message`. Never substitute your own numbers."
    ),
  operation: z
    .string()
    .nullable()
    .describe("The operation id this envelope answers, or null for the catalog."),
  read_at: z.string().describe("When this tool answered, ISO 8601 UTC."),
  data: z
    .unknown()
    .optional()
    .describe(
      "The operation's own saved-fact response, unchanged, or only the selected paths. Absent unless status is ok and an operation ran."
    ),
  selected: z
    .array(z.string())
    .optional()
    .describe("The paths kept in `data`, when `select` was applied."),
  bytes: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Size of the full result as JSON, before any selection."),
  operations: z
    .array(
      z.object({
        id: z.string(),
        summary: z.string(),
        input_schema: z.unknown().optional(),
      })
    )
    .optional()
    .describe(
      "The catalog. Present when no operation was named, or the named one is unknown."
    ),
  accounts: z
    .array(z.string())
    .optional()
    .describe(
      "Billing account ids you can read. Present with the catalog, and when you must choose one. An empty list means no account has granted you access."
    ),
  reason: PolyAccountReadToolReasonSchema.optional().describe(
    "Machine-readable cause when status is unavailable."
  ),
  message: z
    .string()
    .optional()
    .describe("What to do next when status is unavailable."),
  input_schema: z
    .unknown()
    .optional()
    .describe("The operation's input schema, returned when its input was rejected."),
  outline: z
    .record(
      z.string(),
      z.object({
        type: z.string(),
        bytes: z.number().int().min(0),
        items: z.number().int().min(0).optional(),
        keys: z.array(z.string()).optional(),
      })
    )
    .optional()
    .describe(
      "Top-level fields of a result that was too large: type, size, item count and item keys. Pick paths from it for `select`."
    ),
});

export type PolyAccountReadToolOutput = z.infer<
  typeof PolyAccountReadToolOutputSchema
>;

/** Every field is already model-safe: operation outputs are published facts. */
export type PolyAccountReadToolRedacted = PolyAccountReadToolOutput;

export const polyAccountReadToolContract: ToolContract<
  typeof POLY_ACCOUNT_READ_TOOL_NAME,
  PolyAccountReadToolInput,
  PolyAccountReadToolOutput,
  PolyAccountReadToolRedacted
> = {
  name: POLY_ACCOUNT_READ_TOOL_NAME,
  description:
    "Read Poly's saved account and trading facts: algorithm net P&L, maker fills and telemetry, portfolio, orders, attempts, market deltas and whatever else the node publishes. " +
    "Call it with no arguments first. That returns the catalog of operations with each input schema, and the billing account ids you are allowed to read. " +
    "Then call it with `operation` and that operation's `input`. " +
    "Never ask a person for an account id: leave `billing_account_id` out when you can read one account, and pick from `accounts` when you can read several. " +
    "Every answer uses the same envelope: `status`, `operation`, `read_at`, then `data` holding the operation's own response unchanged. " +
    "The catalog is generated from the live code, so trust it over anything you remember about an operation. " +
    "If `status` is `unavailable`, follow `message` and report no numbers of your own. " +
    "If `reason` is `too_large`, narrow the operation's own window or limit, or pass `select` with paths taken from `outline`.",
  effect: "read_only",
  inputSchema: PolyAccountReadToolInputSchema,
  outputSchema: PolyAccountReadToolOutputSchema,
  redact: (output) => output,
  allowlist: [
    "envelope",
    "status",
    "operation",
    "read_at",
    "data",
    "selected",
    "bytes",
    "operations",
    "accounts",
    "reason",
    "message",
    "input_schema",
    "outline",
  ] as const,
};

/**
 * Catalog registration stub. The real runtime is bound per request by
 * `@bootstrap/ai/principal-tool-source`, which closes over the run's principal.
 */
export const polyAccountReadBoundTool: BoundTool<
  typeof POLY_ACCOUNT_READ_TOOL_NAME,
  PolyAccountReadToolInput,
  PolyAccountReadToolOutput,
  PolyAccountReadToolRedacted
> = {
  contract: polyAccountReadToolContract,
  implementation: {
    execute: () => {
      throw new Error(
        "PRINCIPAL_NEVER_IN_ARGS: core__poly_account_read has no " +
          "principal-free implementation. Resolve it from the per-request source " +
          "built by @bootstrap/ai/principal-tool-source, never from the " +
          "module-scoped container tool source."
      );
    },
  },
};
