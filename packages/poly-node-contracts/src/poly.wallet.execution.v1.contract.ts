// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@contracts/poly.wallet.execution.v1.contract`
 * Purpose: Defines the trading-wallet execution route contract for the dashboard trade-cadence chart and positions view.
 * Scope: GET /api/v1/poly/wallet/execution. Read-only; session-authenticated; does not mutate wallet state or infer wallet totals.
 * Invariants:
 *   - Address is always the configured tenant wallet (or zero-address when unconfigured).
 *   - Position timelines are price-series traces, not fabricated balance curves.
 *   - Market links must come from upstream slugs, never title guessing.
 *   - Exactly one economic bucket owns each lifetime token leg: unresolved
 *     positive-net legs are live; resolved or zero-net legs are closed.
 *   - A resolved unredeemed winner is economically closed but may retain
 *     `status=redeemable` and `lifecycleState=winner` so the Redeem action survives.
 *   - lifecycleState (optional) reflects redeem-pipeline operations. It never
 *     drives Open vs History membership; absent / null means unclassified.
 *   - A closed maker group's P/L, payout and trades come from the KPI calculator rows
 *     (bug.5195); unknown is null with `settledUnknownReason`, never 0.
 * Side-effects: none
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-copy-trade-execution.md, https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/design/wallet-analysis-components.md,
 *   work/items/bug.5195, https://poly.cognidao.org/knowledge/net-pnl-market-rows
 * @public
 */

import { z } from "zod";
import { PolyWalletDataFreshnessSchema } from "./poly.wallet.overview.v1.contract";
import { PolyAddressSchema } from "./poly.wallet-analysis.v1.contract";

export const WalletExecutionPositionStatusSchema = z.enum([
  "open",
  "closed",
  "redeemable",
]);
export type WalletExecutionPositionStatus = z.infer<
  typeof WalletExecutionPositionStatusSchema
>;

/**
 * Lifecycle state from the redeem pipeline (`poly_redeem_jobs`). It gates
 * actions but does not classify economic membership. `null` when the pipeline
 * has not classified the position yet.
 */
export const WalletExecutionLifecycleStateSchema = z.enum([
  "unresolved",
  "open",
  "closing",
  "closed",
  "resolving",
  "winner",
  "redeem_pending",
  "redeemed",
  "loser",
  "dust",
  "abandoned",
]);
export type WalletExecutionLifecycleState = z.infer<
  typeof WalletExecutionLifecycleStateSchema
>;
/**
 * Lifecycle states that mean the underlying *position* is gone — tokens
 * burned (`redeemed`), worthless (`loser`), too small to matter (`dust`),
 * or explicitly closed by the operator (`closed`). Dashboard zeros
 * `currentValue` only for these.
 *
 * Notably absent: `abandoned`. That means the redeem-job pipeline gave up
 * on a specific tx flow (e.g. 3 transient submission failures) — the
 * SHARES ARE STILL ON CHAIN. Treating abandoned as terminal hid real
 * winnings on the dashboard whenever `redeemPositions` reverted in a way
 * the worker couldn't auto-recover from. (bug.5040 follow-up)
 *
 * Position state derives from chain truth — `marketOutcome` from
 * `poly_market_outcomes.payoutNumerator` — not from job pipeline state.
 */
export const WALLET_EXECUTION_TERMINAL_LIFECYCLE_STATES: ReadonlySet<WalletExecutionLifecycleState> =
  new Set<WalletExecutionLifecycleState>([
    "closed",
    "redeemed",
    "loser",
    "dust",
  ]);

export const WalletExecutionTimelinePointSchema = z.object({
  ts: z.string(),
  price: z.number().min(0),
  size: z.number().nonnegative(),
});
export type WalletExecutionTimelinePoint = z.infer<
  typeof WalletExecutionTimelinePointSchema
>;

export const WalletExecutionEventKindSchema = z.enum([
  "entry",
  "add",
  "reduce",
  "close",
  "redeemable",
]);
export type WalletExecutionEventKind = z.infer<
  typeof WalletExecutionEventKindSchema
>;

export const WalletExecutionEventSchema = z.object({
  ts: z.string(),
  kind: WalletExecutionEventKindSchema,
  price: z.number().min(0),
  shares: z.number().nonnegative(),
});
export type WalletExecutionEvent = z.infer<typeof WalletExecutionEventSchema>;

export const WalletExecutionAlgorithmIdSchema = z.enum([
  "poly.copy-mirror.min-bet",
  "poly.copy-mirror.target-percentile",
  "poly.copy-mirror.target-percentile-scaled",
  "poly.copy-mirror.fill-exact",
  "poly.copy-mirror.position-gap",
]);

export const WalletExecutionCopyOriginFactSchema = z.object({
  walletAddress: PolyAddressSchema,
  conditionId: z.string().min(1),
  tokenId: z.string().min(1),
  shares: z.number().nonnegative().nullable(),
  costBasisUsdc: z.number().nonnegative().nullable(),
  currentValueUsdc: z.number().nonnegative().nullable(),
  averagePrice: z.number().min(0).nullable(),
  observedAt: z.string().nullable(),
});
export type WalletExecutionCopyOriginFact = z.infer<
  typeof WalletExecutionCopyOriginFactSchema
>;

/**
 * One durable algorithm-origin layer for a lifetime token leg. Provenance is
 * immutable decision-time evidence; `targetNow` is optional comparison state
 * and may disappear without erasing the origin.
 */
export const WalletExecutionCopyOriginSchema = z.object({
  layerId: z.string().min(1),
  algorithmId: WalletExecutionAlgorithmIdSchema,
  algorithmVersionId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  configHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  inputSnapshotId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  assignmentId: z.string().min(1),
  correlationId: z.string().min(1),
  evidence: z.enum(["complete", "legacy_partial"]),
  targetWalletAddress: PolyAddressSchema,
  firstExecutedAt: z.string(),
  lastExecutedAt: z.string(),
  executedFillCount: z.number().int().positive(),
  targetAtDecision: WalletExecutionCopyOriginFactSchema.nullable(),
  targetNow: WalletExecutionCopyOriginFactSchema.nullable(),
  comparisonStatus: z.enum([
    "comparable",
    "target_at_decision_unavailable",
    "target_now_unavailable",
    "target_now_identity_ambiguous",
  ]),
});
export type WalletExecutionCopyOrigin = z.infer<
  typeof WalletExecutionCopyOriginSchema
>;

export const WalletExecutionPositionSchema = z.object({
  positionId: z.string(),
  conditionId: z.string(),
  asset: z.string(),
  marketTitle: z.string(),
  eventTitle: z.string().nullable().optional(),
  marketSlug: z.string().nullable(),
  eventSlug: z.string().nullable(),
  marketUrl: z.string().url().nullable(),
  outcome: z.string(),
  status: WalletExecutionPositionStatusSchema,
  lifecycleState: WalletExecutionLifecycleStateSchema.nullable().optional(),
  openedAt: z.string(),
  closedAt: z.string().nullable(),
  resolvesAt: z.string().nullable(),
  gameStartTime: z.string().nullable().optional(),
  heldMinutes: z.number().int().nonnegative(),
  entryPrice: z.number().min(0),
  /** Null when no fresh, identity-consistent saved mark is available. */
  currentPrice: z.number().min(0).nullable(),
  size: z.number().nonnegative(),
  /** Live valuation fields are null together when the saved mark is unavailable. */
  currentValue: z.number().nonnegative().nullable(),
  pnlUsd: z.number().nullable(),
  pnlPct: z.number().nullable(),
  syncedAt: z.string().nullable().optional(),
  syncAgeMs: z.number().int().nonnegative().nullable().optional(),
  syncStale: z.boolean().optional(),
  /** Bounded preview; exact row/global totals accompany it. */
  copyOrigins: z.array(WalletExecutionCopyOriginSchema).max(20).optional(),
  copyOriginLayerCount: z.number().int().nonnegative().optional(),
  copyOriginsTruncated: z.boolean().optional(),
  /** Saved source proof, independently covered from inventory/algorithm lineage. */
  economicProof: z.object({
    source: z.literal("native_activity"),
    coverage: z.enum(["complete", "partial"]),
    buyUsdc: z.number().nonnegative(),
    buyShares: z.number().nonnegative(),
    sellUsdc: z.number().nonnegative(),
    redeemUsdc: z.number().nonnegative(),
    lifetimePnlUsdc: z.number().nullable(),
    sourceRecordCount: z.number().int().nonnegative(),
    windowStart: z.string(),
    windowEnd: z.string(),
    settlements: z.array(z.object({
      txHash: z.string(), blockNumber: z.string(), logIndex: z.number().int().nonnegative(),
      collateral: z.string(), atomicAmount: z.string(), conditionId: z.string(), tokenId: z.string(),
    })).max(3),
  }).optional(),
  timeline: z.array(WalletExecutionTimelinePointSchema),
  events: z.array(WalletExecutionEventSchema),
});
export type WalletExecutionPosition = z.infer<
  typeof WalletExecutionPositionSchema
>;

export const WalletExecutionMarketPositionSourceSchema = z.enum([
  "ledger",
  "trader_current_positions",
]);
export const WalletExecutionMarketPositionSideSchema = z.enum([
  "our_wallet",
  "copy_target",
]);

/**
 * Per-condition lifecycle for a single token leg. `unknown` is the v0 default
 * until `poly_market_outcomes` is populated; once that backfill lands, joined
 * outcome rows promote `unknown` to `winner`/`loser`/`resolved`. `inactive`
 * means the leg dropped out of the latest complete position fetch but is
 * retained for historical context.
 */
export const WalletExecutionMarketLegLifecycleSchema = z.enum([
  "active",
  "inactive",
  "resolved",
  "winner",
  "loser",
  "unknown",
]);
export type WalletExecutionMarketLegLifecycle = z.infer<
  typeof WalletExecutionMarketLegLifecycleSchema
>;

/**
 * One token leg of a participant's exposure to a single condition. A
 * participant has up to two legs per condition (primary + optional hedge).
 */
export const WalletExecutionMarketLegSchema = z.object({
  tokenId: z.string(),
  outcome: z.string(),
  shares: z.number().nonnegative(),
  currentValueUsdc: z.number().nonnegative().nullable(),
  costBasisUsdc: z.number().nonnegative().nullable(),
  vwap: z.number().min(0).nullable(),
  pnlUsdc: z.number().nullable(),
  unrealizedPnlUsdc: z.number().nullable().optional(),
  realizedPnlUsdc: z.number().nullable().optional(),
  economicsCoverage: z.string().optional(),
  lifecycle: WalletExecutionMarketLegLifecycleSchema,
});
export type WalletExecutionMarketLeg = z.infer<
  typeof WalletExecutionMarketLegSchema
>;

/**
 * One row per (wallet, conditionId): the participant's primary leg + optional
 * hedge leg pivoted onto a single shape so the dashboard can render value,
 * VWAP, and P/L for both legs side-by-side and a `net` summary across them.
 * Hedge classification is current-state only (smaller cost-basis leg of a
 * two-leg condition). Server-side pivot per
 * https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-copy-trade-execution.md.
 */
export const WalletExecutionMarketParticipantRowSchema = z.object({
  side: WalletExecutionMarketPositionSideSchema,
  source: WalletExecutionMarketPositionSourceSchema,
  label: z.string(),
  walletAddress: PolyAddressSchema,
  conditionId: z.string(),
  primary: WalletExecutionMarketLegSchema.nullable(),
  hedge: WalletExecutionMarketLegSchema.nullable(),
  /** All legs; primary/hedge are wallet-relative presentation only. */
  legs: z.array(WalletExecutionMarketLegSchema).optional(),
  net: z.object({
    currentValueUsdc: z.number().nonnegative().nullable(),
    costBasisUsdc: z.number().nonnegative().nullable(),
    pnlUsdc: z.number().nullable(),
  }),
  lastObservedAt: z.string().nullable(),
});
export type WalletExecutionMarketParticipantRow = z.infer<
  typeof WalletExecutionMarketParticipantRowSchema
>;

/**
 * Whether the row represents a market we still hold (`live`) or have already
 * closed/redeemed (`closed`). Drives the dashboard status filter.
 */
export const WalletExecutionMarketLineStatusSchema = z.enum(["live", "closed"]);
export type WalletExecutionMarketLineStatus = z.infer<
  typeof WalletExecutionMarketLineStatusSchema
>;

export const WalletExecutionMakerQuoteLegSchema = z.object({
  tokenId: z.string(),
  outcome: z.string().nullable(),
  side: z.string(),
  limitPrice: z.number().min(0).max(1),
  shares: z.number().nonnegative().nullable(),
  openOrdersCount: z.number().int().nonnegative(),
});
export type WalletExecutionMakerQuoteLeg = z.infer<
  typeof WalletExecutionMakerQuoteLegSchema
>;

export const WalletExecutionMakerConditionStatsSchema = z.object({
  conditionId: z.string(),
  fillsCount: z.number().int().nonnegative(),
  buyFillsCount: z.number().int().nonnegative(),
  sellFillsCount: z.number().int().nonnegative(),
  openOrdersCount: z.number().int().nonnegative(),
  /** Resting open-order bids grouped by (tokenId, side) — ground truth even on unchanged ticks. */
  restingQuotes: z.array(WalletExecutionMakerQuoteLegSchema),
  /** Latest planned quotes from poly_copy_trade_decisions (for desired pair spread / diagnostics). */
  plannedQuotes: z.array(WalletExecutionMakerQuoteLegSchema),
  latestDecisionAt: z.string().nullable(),
  latestDecisionOutcome: z.enum(["placed", "skipped", "error"]).nullable(),
  latestPlanStatus: z.enum(["ready", "no_action", "blocked"]).nullable(),
  waitingReason: z.string().nullable(),
  waitingDetail: z.string().nullable(),
});
export type WalletExecutionMakerConditionStats = z.infer<
  typeof WalletExecutionMakerConditionStatsSchema
>;

export const WalletExecutionMarketLineSchema = z.object({
  conditionId: z.string(),
  marketTitle: z.string(),
  marketSlug: z.string().nullable(),
  resolvesAt: z.string().nullable(),
  /** Saved terminal/latest position close or observation timestamp for closed-row rendering. */
  closedAt: z.string().nullable().optional(),
  status: WalletExecutionMarketLineStatusSchema,
  ourValueUsdc: z.number().nonnegative().nullable(),
  /** Null when no saved exact target position facts exist for this line. */
  targetValueUsdc: z.number().nonnegative().nullable(),
  /**
   * Σ snapshot.cost_basis_usdc on currently held shares — Polymarket
   * vendor-FIFO cost of the position as it exists right now. Used as the
   * P/L denominator (returns, Δ). Post-merge / post-partial-close aware:
   * shares disposed via SELL, negRisk merge, or redemption have already
   * been deducted from this number by Polymarket's accounting. After full
   * exit collapses to 0; for closed-line display reach for
   * `ourGrossBuyNotionalUsdc` to show lifetime entry instead.
   */
  ourEntryValueUsdc: z.number().nonnegative().nullable(),
  /** Same as `ourEntryValueUsdc` — Σ snapshot.cost_basis_usdc — but for
   * the target side. P/L denominator for target return %. */
  targetEntryValueUsdc: z.number().nonnegative().nullable(),
  /**
   * Σ poly_trader_fills BUY size_usdc for our wallet × condition.
   * "Lifetime BUY activity" — every dollar that left our wallet to buy
   * shares on this market, ever, including shares since disposed
   * (sold / merged / redeemed). Distinct from `ourEntryValueUsdc` for
   * partial-close traders and market-maker targets: for a target who
   * BOUGHT $36k and merged most of it back, gross = $36k while cost
   * basis on held shares ≈ $3k. NEVER use this as a P/L denominator;
   * surface in a separate, labeled column for activity awareness.
   */
  ourGrossBuyNotionalUsdc: z.number().nonnegative(),
  /** Same as `ourGrossBuyNotionalUsdc` — lifetime BUY activity — but
   * Σ'd across all target wallets on this condition. */
  targetGrossBuyNotionalUsdc: z.number().nonnegative().nullable(),
  ourVwap: z.number().min(0).nullable(),
  targetVwap: z.number().min(0).nullable(),
  hedgeCount: z.number().int().nonnegative(),
  /** Live + realized P/L for our wallet on this line (`null` when unavailable). */
  pnlUsd: z.number().nullable().optional(),
  /** Per-condition MM fills, resting open orders, active quotes, and waiting reason (`null` when unavailable). */
  makerStats: WalletExecutionMakerConditionStatsSchema.nullable().optional(),
  /**
   * @deprecated Always null since story.5031 and removed next release. The copy gap of a
   * market is a saved market-delta row (`poly.account.market-deltas.v1`, `abs_gap_pct`).
   */
  edgeGapUsdc: z.number().nullable(),
  /** @deprecated Always null since story.5031 and removed next release; see `edgeGapUsdc`. */
  edgeGapPct: z.number().nullable(),
  participants: z.array(WalletExecutionMarketParticipantRowSchema),
  tokenComparisons: z.array(z.object({
    ourTokenId: z.string(), targetWallet: PolyAddressSchema, targetTokenId: z.string().nullable(),
    relation: z.enum(["same", "opposite", "unrelated", "unavailable"]), reason: z.string(),
    /** Proven opposite exposure may coexist with the exact-token counterpart. */
    oppositeTargetTokenIds: z.array(z.string()).optional(),
    metadataAvailability: z.enum(["available", "unavailable"]),
    economicsAvailability: z.enum(["available", "unavailable"]), observedAt: z.string().nullable(),
  })).optional(),
});
export type WalletExecutionMarketLine = z.infer<
  typeof WalletExecutionMarketLineSchema
>;

/**
 * Why a closed market group's settled P/L is unknown (bug.5195). The first five are the KPI
 * calculator's own row reasons; the rest belong to the dashboard attach only, so the KPI
 * never sees them.
 */
export const WalletExecutionSettledUnknownReasonSchema = z.enum([
  "fee_unknown",
  "fill_size_unknown",
  "net_short",
  "outcome_conflict",
  "lookback_truncated",
  "awaiting_outcome",
  "not_algorithm_market",
  "outside_window",
  "ledger_gap",
  "unverified",
]);
export type WalletExecutionSettledUnknownReason = z.infer<
  typeof WalletExecutionSettledUnknownReasonSchema
>;

export const WalletExecutionMarketGroupSchema = z.object({
  groupKey: z.string(),
  eventTitle: z.string().nullable(),
  eventSlug: z.string().nullable(),
  marketCount: z.number().int().nonnegative(),
  /** `live` if any line in the group is still held, else `closed`. */
  status: WalletExecutionMarketLineStatusSchema,
  ourValueUsdc: z.number().nonnegative().nullable(),
  /** Null when any child line lacks saved target position facts. */
  targetValueUsdc: z.number().nonnegative().nullable(),
  /** Group-level Σ of per-line `ourEntryValueUsdc`. */
  ourEntryValueUsdc: z.number().nonnegative().nullable(),
  /** Group-level Σ of per-line `targetEntryValueUsdc`. */
  targetEntryValueUsdc: z.number().nonnegative().nullable(),
  /** Group-level Σ of per-line `ourGrossBuyNotionalUsdc`. */
  ourGrossBuyNotionalUsdc: z.number().nonnegative(),
  /** Group-level Σ of per-line `targetGrossBuyNotionalUsdc`. */
  targetGrossBuyNotionalUsdc: z.number().nonnegative().nullable(),
  pnlUsd: z.number().nullable(),
  /** Aggregate unrealized P/L across held live legs (`null` when unavailable). */
  unrealizedPnlUsd: z.number().nullable().optional(),
  /** Aggregate realized P/L across legs (`null` when unavailable). */
  realizedPnlUsd: z.number().nullable().optional(),
  /** Latest saved close timestamp across closed lines (`null` when live or unavailable). */
  closedAt: z.string().nullable().optional(),
  /** Sum of MM fills across lines in this event group (`null` when maker stats unavailable). */
  fillsCount: z.number().int().nonnegative().nullable().optional(),
  /** Sum of resting MM open orders across lines in this event group (`null` when unavailable). */
  openOrdersCount: z.number().int().nonnegative().nullable().optional(),
  /**
   * Closed maker group only (bug.5195): Σ settlement + sell proceeds of the KPI calculator
   * `poly.algorithm-net-pnl@1`, in place of the live mark; null when a market has no usable row.
   */
  payoutUsdc: z.number().nullable().optional(),
  /** Why a closed group's `pnlUsd`/`payoutUsdc` is null; `null` when known. */
  settledUnknownReason: WalletExecutionSettledUnknownReasonSchema.nullable().optional(),
  /** @deprecated Always null since story.5031 and removed next release. */
  edgeGapUsdc: z.number().nullable(),
  /** @deprecated Always null since story.5031 and removed next release. */
  edgeGapPct: z.number().nullable(),
  hedgeCount: z.number().int().nonnegative(),
  lines: z.array(WalletExecutionMarketLineSchema),
});
export type WalletExecutionMarketGroup = z.infer<
  typeof WalletExecutionMarketGroupSchema
>;

export const WalletExecutionWarningSchema = z.object({
  code: z.string(),
  message: z.string(),
});
export type WalletExecutionWarning = z.infer<
  typeof WalletExecutionWarningSchema
>;

export const WalletExecutionDailyCountSchema = z.object({
  day: z.string(),
  n: z.number().int().nonnegative(),
});
export type WalletExecutionDailyCount = z.infer<
  typeof WalletExecutionDailyCountSchema
>;

export const WalletExecutionTradeBucketUnitSchema = z.enum([
  "hour",
  "day",
  "month",
  "year",
]);
export type WalletExecutionTradeBucketUnit = z.infer<
  typeof WalletExecutionTradeBucketUnitSchema
>;

export const WalletExecutionTradeActivitySchema = z.object({
  bucketUnit: WalletExecutionTradeBucketUnitSchema,
  buckets: z.array(
    z.object({
      start: z.string(),
      n: z.number().int().nonnegative(),
    })
  ),
});
export type WalletExecutionTradeActivity = z.infer<
  typeof WalletExecutionTradeActivitySchema
>;

export const PolyWalletExecutionOutputSchema = z.object({
  address: PolyAddressSchema,
  freshness: PolyWalletDataFreshnessSchema,
  capturedAt: z.string(),
  /** @deprecated Legacy standalone execution-route series. */
  dailyTradeCounts: z.array(WalletExecutionDailyCountSchema).optional(),
  /** Interval-scoped saved trade facts for the shared portfolio selector. */
  tradeActivity: WalletExecutionTradeActivitySchema.optional(),
  /** Currently held positions (status open or redeemable). Powers the Open tab. */
  live_positions: z.array(WalletExecutionPositionSchema),
  /** Exact DB count; live_positions is a bounded preview. */
  live_position_count: z.number().int().nonnegative().optional(),
  /** Event/market grouped exposure for comparing our positions with active copy targets. */
  market_groups: z.array(WalletExecutionMarketGroupSchema),
  /** Trade-derived closed position history. Powers the Position History tab. */
  closed_positions: z.array(WalletExecutionPositionSchema),
  warnings: z.array(WalletExecutionWarningSchema),
});
export type PolyWalletExecutionOutput = z.infer<
  typeof PolyWalletExecutionOutputSchema
>;

export const polyWalletExecutionOperation = {
  id: "poly.wallet.execution.v1",
  summary:
    "Trading-wallet execution positions and interval-scoped trade activity",
  description:
    "Returns the signed-in user's DB-backed trade activity, open positions (live_positions), and closed position history (closed_positions) for the trading-wallet dashboard.",
  input: z.object({
    freshness: PolyWalletDataFreshnessSchema.optional().default("read_model"),
  }),
  output: PolyWalletExecutionOutputSchema,
} as const;
