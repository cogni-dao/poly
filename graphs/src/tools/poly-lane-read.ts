// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-graphs/tools/poly-lane-read`
 * Purpose: ONE read-only agent tool over the public paper-arm stamps that Poly's other lanes
 *   publish (task.1791071166): preview and candidate-a. Production's autoresearch reads where
 *   experiments run without any credential crossing environments.
 * Scope: Pure contract — name, schemas, description. The app binds execution in
 *   `@bootstrap/ai/principal-tool-source` (`createLaneReadToolSource`).
 * Invariants:
 *   - LANES_FROM_CODE: lanes and arm aliases are an allowlist in app code; the tool takes no URL.
 *   - PUBLIC_ONLY: it reads only public, owner-approved stamps, so it holds no credential and
 *     declares no `requires` (like `core__web_search`).
 *   - SAME_ENVELOPE: the answer is the `poly.account-read.v1` envelope plus `lane` and `lanes`.
 *   - NO_FABRICATED_VALUES: a non-ok envelope carries no `data`.
 * Side-effects: none
 * Links: task.1791071166, https://poly.cognidao.org/knowledge/production-twin
 * @public
 */

import type { BoundTool, ToolContract } from "@cogni/local-ai-tools";
import { z } from "zod";

import { PolyAccountReadToolOutputSchema } from "./poly-account-read";

export const POLY_LANE_READ_TOOL_NAME = "core__poly_lane_read" as const;

export type PolyLaneReadToolInput = {
  lane?: string | undefined;
  arm?: string | undefined;
  select?: string[] | undefined;
};

export const PolyLaneReadToolInputSchema: z.ZodType<PolyLaneReadToolInput> =
  z.object({
    lane: z
      .string()
      .min(1)
      .max(40)
      .optional()
      .describe(
        "Lane to read, exactly as `lanes` lists it. Omit it to list the lanes and each lane's arm aliases."
      ),
    arm: z
      .string()
      .min(1)
      .max(40)
      .optional()
      .describe("Arm alias on that lane, exactly as `lanes` lists it."),
    select: z
      .array(z.string().min(1).max(200))
      .max(40)
      .optional()
      .describe(
        "Optional dot paths to keep from the stamp, for example `settled` or `version.key`."
      ),
  });

export const PolyLaneReadToolOutputSchema =
  PolyAccountReadToolOutputSchema.extend({
    lane: z
      .string()
      .nullable()
      .optional()
      .describe("The lane this envelope answers, or null for the listing."),
    lanes: z
      .array(z.object({ lane: z.string(), arms: z.array(z.string()) }))
      .optional()
      .describe("Every lane you can read and the arm aliases it publishes."),
  });

export type PolyLaneReadToolOutput = z.infer<typeof PolyLaneReadToolOutputSchema>;

export const polyLaneReadToolContract: ToolContract<
  typeof POLY_LANE_READ_TOOL_NAME,
  PolyLaneReadToolInput,
  PolyLaneReadToolOutput,
  PolyLaneReadToolOutput
> = {
  name: POLY_LANE_READ_TOOL_NAME,
  description:
    "Read the paper arms Poly runs on its other lanes (preview, candidate-a), where experiments run before production. " +
    "Call it with no arguments first: it lists the lanes and each lane's arm aliases. " +
    "Then call it with `lane` and `arm`. `data` is that arm's public stamp: control revision and policy (the preset), version key, " +
    "and the last whole-hour 7-day settled result (markets, fills, net P&L, refusal counts) with its buy and open cost. " +
    "Paper results are simulated: judge them by the playbook's lane rules and never count them as DAO profit. " +
    "If `status` is `unavailable`, report a gap and no numbers of your own.",
  effect: "read_only",
  inputSchema: PolyLaneReadToolInputSchema,
  outputSchema: PolyLaneReadToolOutputSchema,
  redact: (output) => output,
  allowlist: [
    "envelope",
    "status",
    "operation",
    "read_at",
    "data",
    "selected",
    "bytes",
    "reason",
    "message",
    "outline",
    "lane",
    "lanes",
  ] as const,
};

/** Catalog registration stub; the app binds the runtime (it owns the lane allowlist and fetch). */
export const polyLaneReadBoundTool: BoundTool<
  typeof POLY_LANE_READ_TOOL_NAME,
  PolyLaneReadToolInput,
  PolyLaneReadToolOutput,
  PolyLaneReadToolOutput
> = {
  contract: polyLaneReadToolContract,
  implementation: {
    execute: () => {
      throw new Error(
        "core__poly_lane_read has no package implementation. Resolve it from the app source built by " +
          "@bootstrap/ai/principal-tool-source createLaneReadToolSource."
      );
    },
  },
};
