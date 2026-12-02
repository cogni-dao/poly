// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/finished-position-divergence`
 * Purpose: ONE reader for finished-position return divergence |Δ| between a Cogni
 *   wallet and the copy targets its account actually mirrored (story.5027). The
 *   goal KPI calculator, the dashboard Closed |Δ| view and quant research read
 *   these same pairs; none re-derives returns.
 * Scope: Read-only SQL over saved facts plus pure return/summary math. No
 *   Polymarket, CLOB or RPC call.
 * Invariants:
 *   - FINISHED_MEANS_RESOLVED: a pair is finished only when `poly_market_outcomes`
 *     holds a winner/loser row with a payout for the exact condition+token and its
 *     `resolved_at` is inside the window. A zero mark alone never finishes a position.
 *   - DURABLE_LINEAGE: the target side is the wallet whose `target_id`
 *     (uuidv5 of the wallet) sits on this account's live `poly_copy_trade_fills`.
 *     Removing or replacing a target never drops or re-attributes its pairs.
 *   - TARGET_DENOMINATOR (E = C + D): every resolved exact-token position the
 *     target opened after the account began copying it is eligible. Positions we
 *     did not mirror count as omitted `not_mirrored`, so infidelity stays visible.
 *   - ONE_RETURN_FORMULA: both sides use `terminalReturnPct` on lifetime flows from
 *     `lifetimeFillFlowsForConditionsSelect` (rollups + unrolled tail; no new scan):
 *     (sell + held × payout − buy) ÷ buy. Pre-fee: fills carry no fee facts.
 *   - SPLIT_SHARED_EXPOSURE: when several targets share one of our tokens, our BUY
 *     USDC weight is split evenly across that token's comparable pairs, so the
 *     summary never counts our capital twice.
 *   - LIVE_ONLY: only `mode = 'live'` lineage counts; paper tenants are excluded.
 *   - UNKNOWN_IS_UNAVAILABLE: incomplete observed history or a share conflict is an
 *     omitted pair with a reason, never a zero gap.
 *   - BOUNDED: two small lookups + one statement under an 8s statement timeout;
 *     at most MAX_TARGET_WALLETS targets and MAX_PAIRS pairs, otherwise it throws.
 * Side-effects: IO (database reads)
 * Links: https://poly.cognidao.org/work/items/story.5027
 * @public
 */

import { sql } from "drizzle-orm";
import { targetIdFromWallet } from "@/shared/util/poly-target-id";
import {
  lifetimeFillFlowsForConditionsSelect,
  withResearchReadTimeout,
} from "./fill-rollup-service";

/** Absolute gap (pp) above which a finished pair needs a root-cause look. */
export const DIVERGENCE_THRESHOLD_PP = 10;
/** Below this many comparable pairs a gap reading is unavailable, not a number. */
export const MIN_COMPARABLE_PAIRS = 20;
export const MAX_TARGET_WALLETS = 2_000;
export const MAX_PAIRS = 5_000;
/** Share dust tolerated between lifetime BUY and SELL quantities. */
const SHARE_EPSILON = 1e-6;

type Db = Parameters<typeof withResearchReadTimeout>[0];

export type DivergenceOmitReason =
  | "not_mirrored"
  | "our_history_incomplete"
  | "target_history_incomplete"
  | "share_conflict";

export interface PositionFlows {
  buyUsdc: number;
  sellUsdc: number;
  buyShares: number;
  sellShares: number;
}

export interface FinishedDivergencePair {
  conditionId: string;
  tokenId: string;
  targetWallet: string;
  resolvedAt: string;
  payout: number;
  ourBuyUsdc: number | null;
  ourReturnPct: number | null;
  targetBuyUsdc: number;
  targetReturnPct: number | null;
  /** target − ours, percentage points; positive = target ahead. */
  signedGapPp: number | null;
  omitReason: DivergenceOmitReason | null;
}

export interface FinishedDivergenceSummary {
  eligibleCount: number;
  comparableCount: number;
  omittedCount: number;
  omitted: Record<DivergenceOmitReason, number>;
  /** Σ our BUY USDC over comparable pairs: the capital the weighted mean covers. */
  comparableExposureUsdc: number;
  /** Mean |Δ| weighted by our BUY USDC; null below MIN_COMPARABLE_PAIRS. */
  weightedMeanAbsGapPp: number | null;
  unweightedMeanAbsGapPp: number | null;
  withinThresholdRatio: number | null;
  coverageRatio: number | null;
  overThreshold: FinishedDivergencePair[];
}

/** Return of a finished position in percent: (sell + held × payout − buy) ÷ buy. */
export function terminalReturnPct(
  flows: PositionFlows,
  payout: number
): number | null {
  if (!(flows.buyUsdc > 0)) return null;
  const held = flows.buyShares - flows.sellShares;
  if (held < -SHARE_EPSILON) return null;
  return (
    ((flows.sellUsdc + Math.max(held, 0) * payout - flows.buyUsdc) /
      flows.buyUsdc) *
    100
  );
}

export function summarizeFinishedDivergence(
  pairs: readonly FinishedDivergencePair[],
  minComparable = MIN_COMPARABLE_PAIRS
): FinishedDivergenceSummary {
  const omitted: Record<DivergenceOmitReason, number> = {
    not_mirrored: 0,
    our_history_incomplete: 0,
    target_history_incomplete: 0,
    share_conflict: 0,
  };
  let weight = 0;
  let weighted = 0;
  let unweighted = 0;
  let within = 0;
  const comparable: FinishedDivergencePair[] = [];
  const sharers = new Map<string, number>();
  for (const pair of pairs) {
    if (pair.omitReason !== null || pair.signedGapPp === null) continue;
    const key = positionKey(pair);
    sharers.set(key, (sharers.get(key) ?? 0) + 1);
  }
  for (const pair of pairs) {
    if (pair.omitReason !== null || pair.signedGapPp === null) {
      if (pair.omitReason) omitted[pair.omitReason] += 1;
      continue;
    }
    const abs = Math.abs(pair.signedGapPp);
    const w = (pair.ourBuyUsdc ?? 0) / (sharers.get(positionKey(pair)) ?? 1);
    comparable.push(pair);
    weight += w;
    weighted += w * abs;
    unweighted += abs;
    if (abs <= DIVERGENCE_THRESHOLD_PP) within += 1;
  }
  const n = comparable.length;
  const valid = n >= minComparable && weight > 0;
  return {
    eligibleCount: pairs.length,
    comparableCount: n,
    omittedCount: pairs.length - n,
    omitted,
    comparableExposureUsdc: round(weight, 6),
    weightedMeanAbsGapPp: valid ? round(weighted / weight, 4) : null,
    unweightedMeanAbsGapPp: valid ? round(unweighted / n, 4) : null,
    withinThresholdRatio: valid ? round(within / n, 6) : null,
    coverageRatio: pairs.length > 0 ? round(n / pairs.length, 6) : null,
    overThreshold: comparable
      .filter((pair) => Math.abs(pair.signedGapPp ?? 0) > DIVERGENCE_THRESHOLD_PP)
      .sort((a, b) => Math.abs(b.signedGapPp ?? 0) - Math.abs(a.signedGapPp ?? 0)),
  };
}

function positionKey(pair: FinishedDivergencePair): string {
  return `${pair.conditionId.toLowerCase()}:${pair.tokenId}`;
}

type WalletRow = {
  id: string;
  address: string;
  kind: string;
  first_observed_at: Date | string | null;
};

type PairRow = {
  condition_id: string;
  token_id: string;
  payout: string | number;
  resolved_at: Date | string;
  target_id: string;
  target_buy_usdc: string | number;
  target_sell_usdc: string | number;
  target_buy_shares: string | number;
  target_sell_shares: string | number;
  target_first_buy_at: Date | string | null;
  our_buy_usdc: string | number | null;
  our_sell_usdc: string | number | null;
  our_buy_shares: string | number | null;
  our_sell_shares: string | number | null;
  our_first_buy_at: Date | string | null;
  mirrored: boolean;
  copying_since: Date | string;
};

/**
 * Finished pairs for one Cogni wallet whose markets resolved in
 * [windowStart, windowEnd). Throws when the wallet is not observed or a bound
 * is exceeded; callers map that to unavailable.
 */
export async function readFinishedPositionDivergence(
  db: Db,
  input: { walletAddress: string; windowStart: Date; windowEnd: Date }
): Promise<FinishedDivergencePair[]> {
  return await withResearchReadTimeout(db, async (tx) => {
    const wallets = rows<WalletRow>(
      await tx.execute(sql`
        SELECT w.id, lower(w.wallet_address) AS address, w.kind, w.first_observed_at
        FROM poly_trader_wallets w
        WHERE w.kind = 'copy_target'
           OR (w.kind = 'cogni_wallet' AND lower(w.wallet_address) = lower(${input.walletAddress}))
        LIMIT ${MAX_TARGET_WALLETS + 2}
      `)
    );
    const ours = wallets.find((w) => w.kind === "cogni_wallet");
    if (!ours) throw new Error("divergence_wallet_not_observed");
    const targets = wallets.filter((w) => w.kind === "copy_target");
    if (targets.length > MAX_TARGET_WALLETS)
      throw new Error("divergence_target_budget");
    const byTargetId = new Map(
      targets.map((w) => [targetIdFromWallet(w.address as `0x${string}`), w])
    );
    if (byTargetId.size === 0) return [];

    const targetIds = sql.join(
      [...byTargetId.keys()].map((id) => sql`${id}::uuid`),
      sql`, `
    );
    const copied = rows<{ target_id: string; copying_since: Date | string }>(
      await tx.execute(sql`
        SELECT f.target_id::text AS target_id, min(f.observed_at) AS copying_since
        FROM poly_copy_trade_fills f
        WHERE f.billing_account_id IN (
            SELECT c.billing_account_id FROM poly_wallet_connections c
            WHERE lower(c.funder_address) = lower(${input.walletAddress}))
          AND f.mode = 'live'
          AND f.target_id IN (${targetIds})
          AND f.observed_at < ${input.windowEnd.toISOString()}::timestamptz
        GROUP BY f.target_id
      `)
    );
    const copiedTargets = copied
      .map((row) => ({ ...row, wallet: byTargetId.get(row.target_id) }))
      .filter(
        (row): row is typeof row & { wallet: WalletRow } => row.wallet !== undefined
      );
    if (copiedTargets.length === 0) return [];

    const resolvedConditions = sql`resolved_conditions`;
    const targetFlows = sql.join(
      copiedTargets.map(
        (target) => sql`
          SELECT ${target.target_id}::text AS target_id,
            ${toIso(target.copying_since)}::timestamptz AS copying_since, x.*
          FROM (${lifetimeFillFlowsForConditionsSelect({
            conditions: resolvedConditions,
            walletId: target.wallet.id,
          })}) x`
      ),
      sql` UNION ALL `
    );
    const copiedIds = sql.join(
      copiedTargets.map((t) => sql`${t.target_id}::uuid`),
      sql`, `
    );
    const pairRows = rows<PairRow>(
      await tx.execute(sql`
        WITH resolved AS MATERIALIZED (
          SELECT DISTINCT ON (lower(o.condition_id), o.token_id)
            lower(o.condition_id) AS condition_key, o.condition_id, o.token_id,
            o.payout, o.resolved_at
          FROM poly_market_outcomes o
          WHERE o.outcome IN ('winner', 'loser') AND o.payout IS NOT NULL
            AND o.resolved_at >= ${input.windowStart.toISOString()}::timestamptz
            AND o.resolved_at < ${input.windowEnd.toISOString()}::timestamptz
          ORDER BY lower(o.condition_id), o.token_id, o.updated_at DESC
        ), resolved_conditions AS MATERIALIZED (
          SELECT condition_id FROM resolved
          UNION SELECT condition_key FROM resolved
        ), target_flows AS (${targetFlows}
        ), our_flows AS (${lifetimeFillFlowsForConditionsSelect({
          conditions: resolvedConditions,
          walletId: ours.id,
        })}
        ), lineage AS (
          SELECT DISTINCT f.target_id::text AS target_id,
            lower(COALESCE(NULLIF(f.attributes->>'condition_id', ''),
              regexp_replace(f.market_id, '^prediction-market:polymarket:', ''))) AS condition_key,
            f.attributes->>'token_id' AS token_id
          FROM poly_copy_trade_fills f
          WHERE f.billing_account_id IN (
              SELECT c.billing_account_id FROM poly_wallet_connections c
              WHERE lower(c.funder_address) = lower(${input.walletAddress}))
            AND f.mode = 'live' AND f.target_id IN (${copiedIds})
        )
        SELECT r.condition_id, r.token_id, r.payout, r.resolved_at,
          t.target_id, t.copying_since,
          t.buy_usdc AS target_buy_usdc, t.sell_usdc AS target_sell_usdc,
          t.buy_shares AS target_buy_shares, t.sell_shares AS target_sell_shares,
          t.first_buy_observed_at AS target_first_buy_at,
          o.buy_usdc AS our_buy_usdc, o.sell_usdc AS our_sell_usdc,
          o.buy_shares AS our_buy_shares, o.sell_shares AS our_sell_shares,
          o.first_buy_observed_at AS our_first_buy_at,
          (l.target_id IS NOT NULL) AS mirrored
        FROM resolved r
        JOIN target_flows t
          ON lower(t.condition_id) = r.condition_key AND t.token_id = r.token_id
          AND t.buy_usdc > 0 AND t.first_buy_observed_at >= t.copying_since
        LEFT JOIN our_flows o
          ON lower(o.condition_id) = r.condition_key AND o.token_id = r.token_id
        LEFT JOIN lineage l
          ON l.target_id = t.target_id AND l.condition_key = r.condition_key
          AND l.token_id = r.token_id
        ORDER BY r.resolved_at, r.condition_id, r.token_id, t.target_id
        LIMIT ${MAX_PAIRS + 1}
      `)
    );
    if (pairRows.length > MAX_PAIRS) throw new Error("divergence_pair_budget");
    return pairRows.map((row) =>
      toPair(row, byTargetId, Date.parse(toIso(ours.first_observed_at) ?? ""))
    );
  });
}

function toPair(
  row: PairRow,
  byTargetId: ReadonlyMap<string, WalletRow>,
  ourObservedSinceMs: number
): FinishedDivergencePair {
  const target = byTargetId.get(row.target_id);
  const payout = Number(row.payout);
  const targetFlows: PositionFlows = {
    buyUsdc: Number(row.target_buy_usdc),
    sellUsdc: Number(row.target_sell_usdc),
    buyShares: Number(row.target_buy_shares),
    sellShares: Number(row.target_sell_shares),
  };
  const ourFlows: PositionFlows | null =
    row.our_buy_usdc === null
      ? null
      : {
          buyUsdc: Number(row.our_buy_usdc),
          sellUsdc: Number(row.our_sell_usdc ?? 0),
          buyShares: Number(row.our_buy_shares ?? 0),
          sellShares: Number(row.our_sell_shares ?? 0),
        };
  const targetReturnPct = terminalReturnPct(targetFlows, payout);
  const ourReturnPct = ourFlows ? terminalReturnPct(ourFlows, payout) : null;
  const targetObservedSinceMs = Date.parse(toIso(target?.first_observed_at ?? null) ?? "");
  const before = (at: Date | string | null, sinceMs: number) =>
    !Number.isFinite(sinceMs) || at === null || Date.parse(toIso(at) ?? "") < sinceMs;

  let omitReason: DivergenceOmitReason | null = null;
  if (!row.mirrored || ourFlows === null || !(ourFlows.buyUsdc > 0))
    omitReason = "not_mirrored";
  else if (before(row.our_first_buy_at, ourObservedSinceMs))
    omitReason = "our_history_incomplete";
  else if (before(row.target_first_buy_at, targetObservedSinceMs))
    omitReason = "target_history_incomplete";
  else if (ourReturnPct === null || targetReturnPct === null)
    omitReason = "share_conflict";

  return {
    conditionId: row.condition_id,
    tokenId: row.token_id,
    targetWallet: target?.address ?? row.target_id,
    resolvedAt: toIso(row.resolved_at) ?? "",
    payout,
    ourBuyUsdc: ourFlows ? ourFlows.buyUsdc : null,
    ourReturnPct: ourReturnPct === null ? null : round(ourReturnPct, 4),
    targetBuyUsdc: targetFlows.buyUsdc,
    targetReturnPct: targetReturnPct === null ? null : round(targetReturnPct, 4),
    signedGapPp:
      omitReason === null && ourReturnPct !== null && targetReturnPct !== null
        ? round(targetReturnPct - ourReturnPct, 4)
        : null,
    omitReason,
  };
}

function toIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function round(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function rows<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === "object" && "rows" in value && Array.isArray((value as { rows?: unknown }).rows)) {
    return (value as { rows: T[] }).rows;
  }
  return [];
}

