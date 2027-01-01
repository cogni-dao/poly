// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.account.copy-operations.v1.contract`
 * Purpose: The delegable recent-attempts read, defined once as a pure wire
 *   contract: a frozen, cursor-paginated, account-wide latest-N cross-market
 *   tape of ATTEMPTS, carrying the decision reason, the placement/fill result,
 *   intended vs executed size, mode, mark/outcome availability, freshness,
 *   completeness, and explicit truncation. Old copy-mirror rows stay readable;
 *   the copy-setup read left with the copy-trade runtime (task.1791071283).
 * Scope: Pure metadata — zod schemas and plain literals. No handler, no DB, no
 *   env, no container. Transport coordinates and `requiredScope` are attached in
 *   `poly.capability-plane.v1.contract` so this module stays scope-agnostic.
 * Invariants:
 *   - ATTEMPT_IS_THE_DECISION_ROW — the tape's spine is
 *     `poly_copy_trade_decisions`, NOT the fills ledger. An attempt exists the
 *     moment the mirror decides, so `outcome='skipped'` rows — the MAJORITY of
 *     mirror activity — are first-class here. The legacy dashboard card reads
 *     the fills ledger and therefore cannot see a single skip or its reason.
 *   - INTENDED_VS_EXECUTED_ARE_SEPARATE_OBJECTS — `intended` comes from the
 *     decision's `intent`, `executed` from the correlated fills row. They are
 *     never merged or coalesced, because the entire diagnostic value is in the
 *     gap between them.
 *   - NO_FABRICATED_VALUES — every absent fact is a typed `unavailable` variant
 *     or an explicit `null`, never `0` and never invented.
 *   - SNAPSHOT_CUTOFF — `captured_at` freezes tape membership across pages. It
 *     is optional on the first request (the server freezes and returns it) and
 *     MUST be echoed back with the cursor for every subsequent page.
 *   - BOUNDED_PAGES — hard max 200 attempts per page,
 *     and an explicit `truncated` flag. No exhaustive per-market paging.
 *   - SAVED_FACTS_ONLY — every field is a persisted Postgres fact. This is not a
 *     proxy to Polymarket.
 * Side-effects: none
 * Links: story.5004, story.5006, story.5051, task.1791070959,
 *   https://poly.cognidao.org/knowledge/capability-plane-contract, https://poly.cognidao.org/knowledge/dashboard-parity-field-map
 * @public
 */

import { z } from "zod";

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

const IsoTimestampSchema = z.string().datetime({ offset: true });
const OptionalIsoTimestampSchema = IsoTimestampSchema.optional();

/**
 * Execution mode. Re-declared rather than imported from the frozen P/L contract
 * so this module adds no coupling to a port-frozen file, and so `"all"` can
 * mean "both modes" on the tape without widening the frozen enum.
 */
export const PolyCopyOperationsModeSchema = z.enum(["live", "paper"]);
export type PolyCopyOperationsMode = z.infer<
  typeof PolyCopyOperationsModeSchema
>;

export const PolyCopyOperationsModeFilterSchema = z.enum([
  "live",
  "paper",
  "all",
]);

/** Hard page/collection bounds. Clients cannot raise these. */
export const POLY_COPY_ATTEMPTS_DEFAULT_LIMIT = 50;
export const POLY_COPY_ATTEMPTS_MAX_LIMIT = 200;

export const PolyPositionGapFillAccountingMismatchReasonSchema = z.enum([
  "activity_history_incomplete",
  "ambiguous_activity",
  "ambiguous_position",
  "evidence_window_too_wide",
  "invalid_time_bounds",
  "missing_activity",
  "missing_position",
  "overlapping_position_gap_order",
  "position_cost_mismatch",
  "position_fee_missing",
  "position_share_mismatch",
  "position_total_bought_mismatch",
  "trade_share_mismatch",
]);

/** Realized economics publish only after exact CLOB or Data-API evidence. */
export const PolyPositionGapFillAccountingSchema = z.discriminatedUnion(
  "status",
  [
    z
      .object({
        status: z.literal("pending"),
        source: z.literal("clob_order_receipt"),
      })
      .strict(),
    z
      .object({
        status: z.literal("mismatch"),
        source: z.literal("data_api_activity_position"),
        reason: PolyPositionGapFillAccountingMismatchReasonSchema,
      })
      .strict(),
    z
      .object({
        status: z.literal("verified"),
        source: z.enum([
          "clob_associated_trades",
          "data_api_activity_position",
          "mixed_verified_sources",
        ]),
        matched_order_count: z.number().int().positive(),
        realized_shares: z.number().positive(),
        /** Entry notional at execution VWAP; authoritative fees are excluded. */
        realized_entry_notional_usdc: z.number().positive(),
      })
      .strict(),
  ],
);

// ---------------------------------------------------------------------------
// Capability 2 — recent attempts (the decision tape)
// ---------------------------------------------------------------------------

export const PolyAttemptOutcomeSchema = z.enum(["placed", "skipped", "error"]);
export const PolyAttemptOutcomeFilterSchema = z.enum([
  "placed",
  "skipped",
  "error",
  "all",
]);

export const PolyAlgorithmIdSchema = z.enum([
  "poly.copy-mirror.min-bet",
  "poly.copy-mirror.target-percentile",
  "poly.copy-mirror.target-percentile-scaled",
  "poly.copy-mirror.fill-exact",
  "poly.copy-mirror.position-gap",
  // task.1791071054 — quote-session decision rows; without it recent-attempts
  // reads them as legacy_attempt_without_lineage.
  "poly.market-maker.two-sided",
  "poly.late-settle",
  "poly.rewards-maker",
  "poly.metar-lock",
  "poly.weather-parity",
  "poly.macro-parity",
]);

const PolyAccountRecentAttemptsQueryFields = {
    mode: PolyCopyOperationsModeFilterSchema.default("all"),
    /**
     * Decision outcome filter. Pushed into SQL as a real predicate — NEVER
     * applied in JS after the LIMIT, which is the defect this capability
     * replaces (`copy-trade/orders/route.ts` filters `status` post-LIMIT, so a
     * page can come back short or empty while more matches exist).
     */
    outcome: PolyAttemptOutcomeFilterSchema.default("all"),
    target_id: z.string().uuid().optional(),
    algorithm_id: PolyAlgorithmIdSchema.optional(),
    since: OptionalIsoTimestampSchema,
    until: OptionalIsoTimestampSchema,
    /**
     * Frozen snapshot cutoff. OMIT on the first request — the server freezes
     * `clock_timestamp()` and returns it. Echo it back, with `cursor`, on every
     * subsequent page so tape membership cannot shift underneath pagination.
     */
    captured_at: OptionalIsoTimestampSchema,
    /** Opaque keyset cursor. Never parse or construct this client-side. */
    cursor: z.string().min(1).max(2048).optional(),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(POLY_COPY_ATTEMPTS_MAX_LIMIT)
      .default(POLY_COPY_ATTEMPTS_DEFAULT_LIMIT),
};

const orderedAttemptWindow = <
  T extends { since?: string | undefined; until?: string | undefined },
>(
  query: T,
) =>
  !(query.since && query.until) ||
  Date.parse(query.since) <= Date.parse(query.until);

export const PolyAccountRecentAttemptsQuerySchema = z
  .object({
    billing_account_id: z.string().uuid(),
    ...PolyAccountRecentAttemptsQueryFields,
  })
  .refine(orderedAttemptWindow, {
    message: "`since` must be ≤ `until`",
    path: ["since"],
  });
export type PolyAccountRecentAttemptsQuery = z.infer<
  typeof PolyAccountRecentAttemptsQuerySchema
>;

/** Owner-session alias; account identity comes from the authenticated principal. */
export const PolyAccountRecentAttemptsOwnerQuerySchema = z
	.object(PolyAccountRecentAttemptsQueryFields)
	.refine(orderedAttemptWindow, {
    message: "`since` must be ≤ `until`",
    path: ["since"],
  });
export type PolyAccountRecentAttemptsOwnerQuery = z.infer<
  typeof PolyAccountRecentAttemptsOwnerQuerySchema
>;

/**
 * Whether a mark price / market resolution is ON FILE for this attempt's token.
 * Availability only — this capability reports whether the fact exists and when
 * it was observed, and never invents a price for an unpriced token.
 */
export const PolyAttemptMarkSchema = z.discriminatedUnion("availability", [
  z.object({
    availability: z.literal("available"),
    price: z.number().nonnegative(),
    observed_at: IsoTimestampSchema,
  }),
  z.object({
    availability: z.literal("unavailable"),
    reason: z.enum(["no_mark_on_file", "no_token_id_on_attempt"]),
  }),
]);
export type PolyAttemptMark = z.infer<typeof PolyAttemptMarkSchema>;

export const PolyAttemptOutcomeResolutionSchema = z.discriminatedUnion(
  "availability",
  [
    z.object({
      availability: z.literal("resolved"),
      resolution: z.enum(["winner", "loser", "unknown"]),
      payout: z.number().nullable(),
      resolved_at: IsoTimestampSchema.nullable(),
    }),
    z.object({
      availability: z.literal("unavailable"),
      reason: z.enum(["market_unresolved", "no_token_id_on_attempt"]),
    }),
  ],
);
export type PolyAttemptOutcomeResolution = z.infer<
  typeof PolyAttemptOutcomeResolutionSchema
>;

export const PolyAttemptMarkout60sSchema = z.discriminatedUnion(
  "availability",
  [
    z.object({
      availability: z.literal("available"),
      horizon_sec: z.literal(60),
      side: z.enum(["BUY", "SELL"]),
      fill_price: z.number().nonnegative(),
      mid_60s: z.number().gt(0).lt(1),
      markout_cents: z.number().finite(),
      observed_at: IsoTimestampSchema,
      source: z.literal("decision_book_top"),
    }),
    z.object({
      availability: z.literal("unavailable"),
      reason: z.enum([
        "no_filled_leg",
        "multi_token_fill_ambiguous",
        "horizon_incomplete",
        "no_mid_at_60s",
        "snapshot_expired",
      ]),
    }),
  ],
);
export type PolyAttemptMarkout60s = z.infer<typeof PolyAttemptMarkout60sSchema>;

export const PolyAttemptQuoteLegSchema = z.object({
  token_id: z.string(),
  outcome: z.string().nullable(),
  side: z.enum(["BUY", "SELL"]),
  limit_price: z.number().nonnegative(),
  shares: z.number().nonnegative(),
  size_usdc: z.number().nonnegative(),
  mark: PolyAttemptMarkSchema.optional(),
  outcome_resolution: PolyAttemptOutcomeResolutionSchema.optional(),
});
export type PolyAttemptQuoteLeg = z.infer<typeof PolyAttemptQuoteLegSchema>;

/**
 * What the mirror MEANT to do, straight from the decision's `intent` JSONB.
 * Present for every attempt including skips — a skip still has a sizing intent,
 * and comparing it against `executed` is the point.
 */
export const PolyAttemptIntendedSchema = z.object({
  side: z.enum(["BUY", "SELL"]).nullable(),
  token_id: z.string().nullable(),
  limit_price: z.number().nonnegative().nullable(),
  /** Intended notional. `null` when the decision recorded no size. */
  size_usdc: z.number().nonnegative().nullable(),
  position_branch: z.string().nullable(),
  target_position_usdc: z.number().nonnegative().nullable(),
  detail: z.string().nullable().optional(),
  cancel_count: z.number().int().nonnegative().optional(),
  quotes: z.array(PolyAttemptQuoteLegSchema).optional(),
});

/**
 * What actually happened on the ledger, correlated from `poly_copy_trade_fills`
 * on `(billing_account_id, target_id, fill_id)`.
 *
 * `availability` is the honest tag. A `skipped` decision has NO ledger row at
 * all, and that is a correct, expected state — not missing data. An absent row
 * is never rendered as zero shares or a zero price.
 */
export const PolyAttemptExecutedSchema = z.discriminatedUnion("availability", [
  z.object({
    availability: z.literal("observed"),
    status: z.string(),
    fill_count: z.number().int().min(1).optional(),
    order_id: z.string().nullable(),
    observed_at: IsoTimestampSchema,
    position_lifecycle: z.string().nullable(),
    /** Realized VWAP. `null` before any fill is observed. */
    price: z.number().nonnegative().nullable(),
    shares: z.number().nonnegative().nullable(),
    fees_usdc: z.number().nonnegative().nullable(),
    /** Executed notional, `price * shares`. `null` until a fill lands. */
    filled_size_usdc: z.number().nonnegative().nullable(),
    /** Null for legacy/non-PG attempts; PG v3 is pending or trade-verified. */
    fill_accounting: PolyPositionGapFillAccountingSchema.nullable(),
    /** Runtime-owned terminal cause; distinct from the algorithm decision reason. */
    terminal_reason: z.string().nullable(),
    /** Last reconciler tick that got a typed CLOB response for this row. */
    synced_at: IsoTimestampSchema.nullable(),
  }),
  z.object({
    /** No ledger row — correct and expected for a skip. */
    availability: z.literal("no_order_placed"),
    reason: z.enum(["decision_skipped", "decision_errored"]),
  }),
  z.object({
    /**
     * The decision says `placed`, but no correlated ledger row exists. This is
     * a genuine INCONSISTENCY, not an expected absence, and it is called out
     * separately so it cannot be mistaken for a skip.
     */
    availability: z.literal("ledger_row_missing"),
    reason: z.literal("placed_decision_without_ledger_row"),
  }),
]);

export const PolyCopyTradeAttemptSchema = z.object({
  /** The decision row's uuid. Stable, and half of the keyset cursor. */
  attempt_id: z.string().uuid(),
  decided_at: IsoTimestampSchema,
  target_id: z.string().uuid(),
  target_wallet: z.string().nullable(),
  /** The observed target fill this attempt mirrors. */
  fill_id: z.string(),
  /** Market, from the decision intent; the ledger row is the fallback. */
  market_id: z.string().nullable(),
  /** Shared metadata projection; never authored by an algorithm. */
  market_title: z.string().nullable(),
  outcome_label: z.string().nullable(),
  mode: PolyCopyOperationsModeSchema,
  algorithm: z.discriminatedUnion("availability", [
    z.object({
      availability: z.literal("observed"),
      algorithm_id: PolyAlgorithmIdSchema,
      algorithm_version_id: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      config_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      input_snapshot_id: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      assignment_id: z.string().min(1),
      correlation_id: z.string().min(1),
    }),
    z.object({
      availability: z.literal("unavailable"),
      /**
       * `input_snapshot_expired`: the attempt carries lineage, but the input snapshot
       * was deleted by the 48-hour retention (poly-storage-retention); never "observed".
       */
      reason: z.enum([
        "legacy_attempt_without_lineage",
        "input_snapshot_expired",
      ]),
    }),
  ]),
  /**
   * WHY. `reason` is the single most valuable field on this tape and is
   * invisible in the dashboard today, because that card reads the fills ledger
   * and a skip never reaches it.
   */
  decision: z.object({
    outcome: PolyAttemptOutcomeSchema,
    reason: z.string().nullable(),
  }),
  intended: PolyAttemptIntendedSchema,
  executed: PolyAttemptExecutedSchema,
  mark: PolyAttemptMarkSchema,
  outcome_resolution: PolyAttemptOutcomeResolutionSchema,
  markout_60s: PolyAttemptMarkout60sSchema.optional(),
});
export type PolyCopyTradeAttempt = z.infer<typeof PolyCopyTradeAttemptSchema>;

export const PolyAccountRecentAttemptsResponseSchema = z.object({
  billing_account_id: z.string().uuid(),
  mode: PolyCopyOperationsModeFilterSchema,
  outcome: PolyAttemptOutcomeFilterSchema,
  target_id: z.string().uuid().nullable(),
  since: IsoTimestampSchema.nullable(),
  until: IsoTimestampSchema.nullable(),
  /** The frozen cutoff. Echo this back with `next_cursor`. */
  captured_at: IsoTimestampSchema,
  limit: z.number().int().positive(),
  attempts: z.array(PolyCopyTradeAttemptSchema),
  /** Opaque. `null` means this is the last page. */
  next_cursor: z.string().nullable(),
  /** True when more attempts match beyond this page. */
  truncated: z.boolean(),
  /**
   * How current the tape is. `most_recent_attempt_at` is the newest decision at
   * or before the cutoff; `null` means this account has never attempted a
   * mirror — a real and distinct state from "stale".
   */
  freshness: z.object({
    most_recent_attempt_at: IsoTimestampSchema.nullable(),
    staleness_seconds: z.number().nonnegative().nullable(),
    status: z.enum(["fresh", "stale", "never_attempted"]),
  }),
  completeness: z.object({
    complete: z.boolean(),
    truncated: z.boolean(),
    /** Attempts on this page whose `placed` decision has no ledger row. */
    attempts_missing_ledger_row: z.number().int().nonnegative(),
    /** Attempts on this page with no mark price on file. */
    attempts_missing_mark: z.number().int().nonnegative(),
    /** Named so nobody mistakes the spine for the fills ledger. */
    spine: z.literal("poly_copy_trade_decisions"),
  }),
});
export type PolyAccountRecentAttemptsResponse = z.infer<
  typeof PolyAccountRecentAttemptsResponseSchema
>;

// ---------------------------------------------------------------------------
// Pure operation descriptors
// ---------------------------------------------------------------------------

export const polyAccountRecentAttemptsOperation = {
  id: "poly.account.recent-attempts.v1",
  summary:
    "Frozen, cursor-paginated, account-wide tape of recent copy-trade mirror attempts including skip reasons, with intended vs executed size",
  input: PolyAccountRecentAttemptsQuerySchema,
  output: PolyAccountRecentAttemptsResponseSchema,
} as const;
