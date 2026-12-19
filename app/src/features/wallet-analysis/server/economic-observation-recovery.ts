// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/economic-observation-recovery`
 * Purpose: Bounded internal observation recovery. No signer, order executor,
 *   ledger cursor reset or canonical-fill mutation. Native economics REPLACE an
 *   observation envelope; they are never added to fill-rollup totals.
 *   PAGE_LOAD_DB_ONLY readers consume these saved facts; this module is
 *   reachable only from the observer.
 * Invariants:
 *   - CHAIN_QUANTITIES: every share quantity is proven against chain (redeem
 *     receipt shares, one `balanceOfBatch`), never the 4-decimal Data API size.
 *   - OUTCOME_CONSENSUS: winner/loser comes from `poly_market_outcomes`
 *     consensus, never the Data API price.
 *   - V2_AUTOREDEEMER_ONLY: a PositionManager winner settles only through the
 *     AutoRedeemer `Redemption` log plus its PositionManager exit and pUSD
 *     credit in the same tx, each matched by emitter. CTF paths are unchanged;
 *     any other V2 redeem path stays `settlement_unverified`.
 *   - HELD_LOSER_AT_ZERO: a consensus loser whose chain balance equals
 *     `bought - sold` closes at 0 (AutoRedeemer pays winners only).
 *   - LIFETIME_HISTORY: activity is read from start=0; a truncated page throws.
 *   - TERMINAL_ONLY_SCHEDULING: a condition is attempted only when every held
 *     token has a terminal outcome row, newly terminal first.
 * Links: bug.5147, bug.5195, knowledge wallet-snapshot-coherence,
 *   polymarket-protocol-v2, poly-position-redeem-lifecycle
 * @public
 */
import { createHash } from "node:crypto";
import type { LoggerPort } from "@cogni/poly-market-provider";
import {
  ledgerAddressFromPositionId,
  ledgerFromPositionId,
  type PolymarketActivityV2,
  type PolymarketDataApiClient,
  type PolymarketUserPositionV2,
  POLYGON_CONDITIONAL_TOKENS,
  POLYGON_POLYMARKET_AUTO_REDEEMER,
  POLYGON_POLYMARKET_POSITION_MANAGER,
  POLYGON_PUSD,
  POLYGON_USDC_E,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { type SQL, sql } from "drizzle-orm";
import {
  createPublicClient,
  type DecodeEventLogReturnType,
  decodeEventLog,
  http,
  parseAbi,
  type TransactionReceipt,
} from "viem";
import { polygon } from "viem/chains";
import { EVENT_NAMES } from "@/shared/observability/events";

const LOOKBACK_MS = 35 * 86_400_000;
const RETRY_MS = 30 * 60_000;
/** GLOBAL per observer tick, not multiplied by wallet count. */
export const ECONOMIC_RECOVERY_BUDGET = {
  conditions: 1,
  dataRequests: 4,
  rpcRequests: 4,
  tokens: 20,
} as const;
type Db = { execute(query: SQL): Promise<unknown> };
const ZERO = "0x0000000000000000000000000000000000000000";
// Published Polygon deployments and routed semantics:
// https://github.com/Polymarket/polymarket-v2-external/blob/main/README.md
// src/utils/AutoRedeemer.sol redeemBinary; src/collateral/CollateralToken.sol Wrapped.
const AUTO_REDEEMER = POLYGON_POLYMARKET_AUTO_REDEEMER.toLowerCase();
const POSITION_MANAGER = POLYGON_POLYMARKET_POSITION_MANAGER.toLowerCase();
const COLLATERAL_ONRAMP = "0x93070a847efef7f70739046a929d47a521f5b8ee";
const ZERO_COLLECTION = `0x${"00".repeat(32)}`;
const EVENTS = parseAbi([
  "event Wrapped(address indexed caller, address indexed asset, address indexed to, uint256 amount)",
  "event BinaryRedemption(address indexed from, bytes32 indexed conditionId, uint256 payout)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)",
  "event TransferBatch(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] values)",
  "event PayoutRedemption(address indexed redeemer, address indexed collateralToken, bytes32 indexed parentCollectionId, bytes32 conditionId, uint256[] indexSets, uint256 payout)",
  // Protocol V2 AutoRedeemer; PositionId is a uint256 value type (topic0 0xeebddedd...).
  "event Redemption(address indexed from, uint256 indexed positionId, uint256 payout)",
]);
const BALANCE_OF_BATCH = parseAbi([
  "function balanceOfBatch(address[] accounts, uint256[] ids) view returns (uint256[])",
]);

export type EconomicSettlementProof = {
  txHash: string;
  blockNumber: string;
  blockHash: string;
  logIndex: number;
  collateral: string;
  atomicAmount: string;
  recipient: string;
  conditionId: string;
  tokenId: string;
  sharesAtomic: string;
};
/** Chain reads for one attempt: one receipt proof (3 RPCs) and one balanceOfBatch. */
export type EconomicSettlementReader = {
  readSettlement(input: {
    walletAddress: string;
    conditionId: string;
    tokenId: string;
    txHash: string;
    expectedAtomic: bigint;
    signal?: AbortSignal | undefined;
  }): Promise<EconomicSettlementProof | null>;
  /** Atoms per token from ONE ledger; `null` when the tokens span ledgers. */
  readBalances(input: {
    walletAddress: string;
    tokenIds: readonly string[];
    signal?: AbortSignal | undefined;
  }): Promise<ReadonlyMap<string, bigint> | null>;
};

export type EconomicObservationV1 = {
  version: 1;
  wallet: string;
  conditionId: string;
  tokenId: string;
  fetchedAt: string;
  windowStart: string;
  windowEnd: string;
  coverage: "complete" | "partial";
  reasons: string[];
  closedPosition: PolymarketUserPositionV2 | null;
  lifetimeBuyUsdc: number;
  lifetimeBuyShares: number;
  lifetimeSellUsdc: number;
  lifetimePnlUsdc: number | null;
  redeemUsdc: number;
  constituents: readonly PolymarketActivityV2[];
  settlements: readonly EconomicSettlementProof[];
};

function atoms(value: number): bigint {
  if (!Number.isFinite(value) || value < 0 || value > 1e9) throw new Error("invalid native amount");
  return BigInt(Math.round(value * 1e6));
}
function units(value: bigint): number {
  return Number(value) / 1e6;
}
function rows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && "rows" in result)
    return (result as { rows: T[] }).rows;
  return [];
}

type DecodedLog = {
  log: TransactionReceipt["logs"][number];
  event: DecodeEventLogReturnType<typeof EVENTS>;
};
type Movement = { operator: string; from: string; to: string; id: bigint; amount: bigint | undefined; index: number };

/** ERC-1155 transfers emitted by exactly one ledger address. */
function movementsOf(decoded: readonly DecodedLog[], ledger: string): Movement[] {
  return decoded.flatMap(({ log, event }): Movement[] => {
    if (log.address.toLowerCase() !== ledger) return [];
    if (event.eventName !== "TransferSingle" && event.eventName !== "TransferBatch") return [];
    const party = {
      operator: event.args.operator.toLowerCase(),
      from: event.args.from.toLowerCase(),
      to: event.args.to.toLowerCase(),
      index: log.logIndex,
    };
    return event.eventName === "TransferSingle"
      ? [{ ...party, id: event.args.id, amount: event.args.value }]
      : event.args.ids.map((id, i) => ({ ...party, id, amount: event.args.values[i] }));
  });
}

/**
 * Protocol V2 (polymarket-protocol-v2): AutoRedeemer moves the holder's whole
 * PositionManager balance to the module, credits pUSD, then emits
 * `Redemption(from, positionId, payout)`. Exactly one log per leg, each matched
 * by its emitter, ordered exit < credit < Redemption. A batched receipt holds
 * many holders, so every leg binds this wallet and this position id.
 */
function verifyAutoRedeemerV2(
  input: { walletAddress: string; conditionId: string; tokenId: string; expectedAtomic: bigint },
  decoded: readonly DecodedLog[],
  movements: readonly Movement[],
): EconomicSettlementProof | null {
  const wallet = input.walletAddress.toLowerCase();
  const positionId = BigInt(input.tokenId);
  const redemptions = decoded.flatMap(({ log, event }) =>
    log.address.toLowerCase() === AUTO_REDEEMER && event.eventName === "Redemption" &&
    event.args.from.toLowerCase() === wallet && event.args.positionId === positionId
      ? [{ index: log.logIndex, payout: event.args.payout }] : []);
  const exits = movements.filter((move) => move.from === wallet && move.id === positionId);
  const [redemption] = redemptions;
  const [exit] = exits;
  if (redemptions.length !== 1 || exits.length !== 1 || !redemption || !exit) return null;
  if (redemption.payout !== input.expectedAtomic || exit.amount !== input.expectedAtomic ||
    exit.operator !== AUTO_REDEEMER || exit.index >= redemption.index) return null;
  const credits = decoded.filter(({ log, event }) =>
    log.address.toLowerCase() === POLYGON_PUSD.toLowerCase() && event.eventName === "Transfer" &&
    event.args.from.toLowerCase() === AUTO_REDEEMER && event.args.to.toLowerCase() === wallet &&
    log.logIndex > exit.index && log.logIndex < redemption.index);
  const [credit] = credits;
  if (credits.length !== 1 || !credit || credit.event.eventName !== "Transfer" ||
    credit.event.args.value !== input.expectedAtomic) return null;
  return {
    txHash: credit.log.transactionHash,
    blockNumber: credit.log.blockNumber.toString(),
    blockHash: credit.log.blockHash,
    logIndex: credit.log.logIndex,
    collateral: credit.log.address.toLowerCase(),
    atomicAmount: input.expectedAtomic.toString(),
    recipient: wallet,
    conditionId: input.conditionId.toLowerCase(),
    tokenId: input.tokenId,
    sharesAtomic: input.expectedAtomic.toString(),
  };
}

/** Pure receipt proof: CTF routed redemption, or the V2 AutoRedeemer receipt. */
export function verifyEconomicSettlement(input: {
  receipt: TransactionReceipt;
  walletAddress: string;
  conditionId: string;
  tokenId: string;
  expectedAtomic: bigint;
  canonicalBlockHash: string;
  head: bigint;
  chainId: number;
}): EconomicSettlementProof | null {
  const { receipt } = input;
  if (
    input.chainId !== polygon.id ||
    receipt.status !== "success" ||
    receipt.blockHash !== input.canonicalBlockHash ||
    input.head < receipt.blockNumber + 5n ||
    input.expectedAtomic <= 0n
  )
    return null;
  const relevant = receipt.logs.filter((log) =>
    [
      POLYGON_CONDITIONAL_TOKENS.toLowerCase(),
      POLYGON_USDC_E.toLowerCase(),
      POLYGON_PUSD.toLowerCase(),
      AUTO_REDEEMER,
      POSITION_MANAGER,
    ].includes(log.address.toLowerCase()),
  );
  if (
    new Set(relevant.map((log) => log.logIndex)).size !== relevant.length ||
    relevant.some(
      (log) =>
        log.removed ||
        log.blockHash !== receipt.blockHash ||
        log.transactionHash !== receipt.transactionHash ||
        log.blockNumber !== receipt.blockNumber ||
        !Number.isInteger(log.logIndex) ||
        log.logIndex < 0,
    )
  )
    return null;
  const wallet = input.walletAddress.toLowerCase();
  const decoded: DecodedLog[] = receipt.logs.flatMap((log) => {
    try {
      return [{ log, event: decodeEventLog({ abi: EVENTS, data: log.data, topics: log.topics }) }];
    } catch {
      return [];
    }
  });
  if (ledgerFromPositionId(input.tokenId) === "pm_v2")
    return verifyAutoRedeemerV2(input, decoded, movementsOf(decoded, POSITION_MANAGER));
  const movements = movementsOf(decoded, POLYGON_CONDITIONAL_TOKENS.toLowerCase());
  const exits = movements.filter(
    (move) =>
      move.from === wallet &&
      move.id.toString() === input.tokenId &&
      move.amount === input.expectedAtomic,
  );
  // A batched router receipt can contain many tenants: identify this account's
  // exact transfer, its matching burn, condition payout, and collateral credit.
  if (exits.length !== 1) return null;
  const exit = exits[0];
  if (!exit) return null;
  // Only this supported router binds the exact account/condition/token via
  // redeemBinary's derived binary token IDs. Unknown/direct paths stay partial.
  if (exit.to !== AUTO_REDEEMER) return null;
  const redeemer = exit.to;
  const burns = movements.filter(
    (move) =>
      move.from === redeemer &&
      move.to === ZERO &&
      move.id.toString() === input.tokenId &&
      move.amount === input.expectedAtomic &&
      move.index >= exit.index,
  );
  if (burns.length !== 1) return null;
  const burn = burns[0];
  if (!burn) return null;
  const payouts = decoded.filter(
    ({ log, event }) =>
      log.address.toLowerCase() === POLYGON_CONDITIONAL_TOKENS.toLowerCase() &&
      event.eventName === "PayoutRedemption" &&
      event.args.redeemer.toLowerCase() === redeemer &&
      event.args.conditionId.toLowerCase() === input.conditionId.toLowerCase() &&
      event.args.collateralToken.toLowerCase() ===
        POLYGON_USDC_E.toLowerCase() &&
      event.args.parentCollectionId.toLowerCase() === ZERO_COLLECTION &&
      event.args.indexSets.length === 2 &&
      event.args.indexSets[0] === 1n &&
      event.args.indexSets[1] === 2n &&
      event.args.payout === input.expectedAtomic &&
      log.logIndex >= (burn?.index ?? exit.index),
  );
  if (payouts.length !== 1) return null;
  const payout = payouts[0];
  if (!payout) return null;
  const matches = (
    address: string,
    from: string,
    to: string,
    after: number,
    before: number,
  ) =>
    decoded.filter(
      ({ log, event }) =>
        log.address.toLowerCase() === address.toLowerCase() &&
        event.eventName === "Transfer" &&
        event.args.from.toLowerCase() === from &&
        event.args.to.toLowerCase() === to &&
        event.args.value === input.expectedAtomic &&
        log.logIndex > after &&
        log.logIndex < before,
    );
  // CTF transfers USDC.e before emitting PayoutRedemption.
  if (
    matches(
      POLYGON_USDC_E,
      POLYGON_CONDITIONAL_TOKENS.toLowerCase(),
      redeemer,
      burn.index,
      payout.log.logIndex,
    ).length !== 1) return null;
  const credits = decoded.filter(
    ({ log, event }) =>
        log.address.toLowerCase() === POLYGON_PUSD.toLowerCase() &&
      event.eventName === "Transfer" &&
      event.args.from.toLowerCase() === ZERO &&
      event.args.to.toLowerCase() === wallet &&
      event.args.value === input.expectedAtomic &&
      log.logIndex >= payout.log.logIndex,
  );
  if (credits.length !== 1) return null;
  const credit = credits[0];
  if (!credit) return null;
  if (
    matches(
      POLYGON_USDC_E,
      redeemer,
      POLYGON_PUSD.toLowerCase(),
      payout.log.logIndex,
      credit.log.logIndex,
    ).length !== 1
  )
    return null;
  const wrapped = decoded.filter(
    ({ log, event }) =>
      log.address.toLowerCase() === POLYGON_PUSD.toLowerCase() &&
      event.eventName === "Wrapped" &&
      event.args.caller.toLowerCase() === COLLATERAL_ONRAMP &&
      event.args.asset.toLowerCase() === POLYGON_USDC_E.toLowerCase() &&
      event.args.to.toLowerCase() === wallet &&
      event.args.amount === input.expectedAtomic &&
      log.logIndex > credit.log.logIndex,
  );
  if (wrapped.length !== 1) return null;
  const wrap = wrapped[0];
  if (!wrap) return null;
  const redemptions = decoded.filter(
    ({ log, event }) =>
      log.address.toLowerCase() === AUTO_REDEEMER &&
      event.eventName === "BinaryRedemption" &&
      event.args.from.toLowerCase() === wallet &&
      event.args.conditionId.toLowerCase() ===
        input.conditionId.toLowerCase() &&
      event.args.payout === input.expectedAtomic &&
      log.logIndex > wrap.log.logIndex,
  );
  if (redemptions.length !== 1) return null;
  return {
    txHash: receipt.transactionHash,
    blockNumber: receipt.blockNumber.toString(),
    blockHash: receipt.blockHash,
    logIndex: credit.log.logIndex,
    collateral: credit.log.address,
    atomicAmount: input.expectedAtomic.toString(),
    recipient: wallet,
    conditionId: input.conditionId.toLowerCase(),
    tokenId: input.tokenId,
    sharesAtomic: input.expectedAtomic.toString(),
  };
}

/**
 * Receipt proof: three network requests, four fixed methods (chain/head share
 * the final batch). Balances: one `balanceOfBatch` on the tokens' one ledger.
 */
export function createEconomicSettlementReader(input: {
  rpcUrl: string;
}): EconomicSettlementReader {
  const clientFor = (signal: AbortSignal | undefined) =>
    createPublicClient({
      chain: polygon,
      transport: http(input.rpcUrl, {
        timeout: 5_000, retryCount: 0, batch: { batchSize: 2, wait: 0 },
        ...(signal ? { fetchOptions: { signal } } : {}),
      }),
    });
  return {
    async readSettlement(request) {
      request.signal?.throwIfAborted();
      const client = clientFor(request.signal);
      const receipt = await client.getTransactionReceipt({ hash: request.txHash as `0x${string}` });
      request.signal?.throwIfAborted();
      const block = await client.getBlock({ blockNumber: receipt.blockNumber });
      request.signal?.throwIfAborted();
      const [head, chainId] = await Promise.all([
        client.getBlockNumber({ cacheTime: 0 }), client.getChainId(),
      ]);
      request.signal?.throwIfAborted();
      return verifyEconomicSettlement({ ...request, receipt, canonicalBlockHash: block.hash, head, chainId });
    },
    async readBalances(request) {
      request.signal?.throwIfAborted();
      const ledgers = new Set(request.tokenIds.map((id) => ledgerAddressFromPositionId(id)));
      const [ledger] = ledgers;
      if (ledgers.size !== 1 || !ledger) return null;
      const balances = await clientFor(request.signal).readContract({
        address: ledger,
        abi: BALANCE_OF_BATCH,
        functionName: "balanceOfBatch",
        args: [
          request.tokenIds.map(() => request.walletAddress as `0x${string}`),
          request.tokenIds.map((id) => BigInt(id)),
        ],
      });
      request.signal?.throwIfAborted();
      if (balances.length !== request.tokenIds.length) return null;
      return new Map(request.tokenIds.map((id, i) => [id, balances[i] ?? -1n]));
    },
  };
}

/**
 * Source multiplicity is accepted only after independent chain corroboration.
 * `positions` are CLOSED Data API rows kept as metadata only; a held loser has
 * none. `windowStart` must be epoch: only a lifetime read proves history.
 */
export function buildEconomicObservations(input: {
  walletAddress: string;
  conditionId: string;
  positions: readonly PolymarketUserPositionV2[];
  activity: readonly PolymarketActivityV2[];
  fetchedAt: Date;
  windowStart: Date;
  settlements: readonly EconomicSettlementProof[];
  /** Consensus terminal outcomes from poly_market_outcomes. */
  resolvedOutcomes?: ReadonlyMap<string, "winner" | "loser">;
  /** Chain balance atoms from one balanceOfBatch over the condition's tokens. */
  balances?: ReadonlyMap<string, bigint> | null;
}): EconomicObservationV1[] {
  const ids = new Map<string, PolymarketActivityV2>();
  const source: PolymarketActivityV2[] = [];
  let conflictingId = false;
  for (const row of input.activity) {
    const nativeId =
      row.trade_id ??
      row.id ??
      (row.log_index === undefined ? null : `${row.transaction_hash}:${row.log_index}`);
    if (nativeId !== null) {
      const id = `${row.type}:${String(nativeId)}`;
      const previous = ids.get(id);
      if (previous) {
        if (JSON.stringify(previous) !== JSON.stringify(row)) conflictingId = true;
        continue;
      }
      ids.set(id, row);
    }
    source.push(row);
  }
  const redemptions = source.filter((row) => row.type === "REDEEM");
  const payout = redemptions.reduce((sum, row) => sum + atoms(row.usdc_size), 0n);
  const positionsByToken = new Map(input.positions.map((position) => [position.token_id, position]));
  const tokens = new Set([
    ...positionsByToken.keys(),
    ...source.filter((row) => row.type === "TRADE").map((row) => row.token_id)
      .filter((tokenId): tokenId is string => typeof tokenId === "string" && tokenId.length > 0),
  ]);
  const unidentifiedTrade = source.some((row) => row.type === "TRADE" &&
    (typeof row.token_id !== "string" || row.token_id.length === 0));
  // A sibling the wallet holds on chain but never traded is a missing hedge leg.
  const untracedHolding = [...(input.balances?.entries() ?? [])]
    .some(([tokenId, balance]) => !tokens.has(tokenId) && balance !== 0n);
  const membershipConflict = unidentifiedTrade || untracedHolding ||
    input.positions.length !== positionsByToken.size;
  const completeWindow = input.windowStart.getTime() === 0;
  const observations = [...tokens].map((tokenId): EconomicObservationV1 => {
    const position = positionsByToken.get(tokenId) ?? null;
    const activity = source.filter(
      (row) => row.type === "TRADE" && row.token_id === tokenId,
    );
    const buys = activity.filter((row) => row.side === "BUY");
    const sells = activity.filter((row) => row.side === "SELL");
    const bought = buys.reduce((sum, row) => sum + atoms(row.size), 0n);
    const sold = sells.reduce((sum, row) => sum + atoms(row.size), 0n);
    const buy = buys.reduce((sum, row) => sum + atoms(row.usdc_size), 0n);
    const sell = sells.reduce((sum, row) => sum + atoms(row.usdc_size), 0n);
    const net = bought - sold;
    const proof = input.settlements.filter(
      (row) =>
        row.conditionId === input.conditionId.toLowerCase() &&
        row.tokenId === tokenId &&
        row.recipient === input.walletAddress.toLowerCase(),
    );
    const proved = proof.reduce((sum, row) => sum + BigInt(row.atomicAmount), 0n);
    const balance = input.balances?.get(tokenId);
    const outcome = input.resolvedOutcomes?.get(tokenId);
    const isWinner = outcome === "winner";
    // Chain balance is 0 (exited/redeemed) or exactly the net held shares.
    const quantityMatches = bought > 0n && net >= 0n &&
      (balance === undefined || balance === 0n || balance === net);
    // Full SELL exit: nothing left on chain, nothing redeemed for this token.
    const fullSellExit = net === 0n && balance === 0n && proof.length === 0;
    // Exactly one redeem whose receipt moved exactly the held winner shares.
    const settledWinner = isWinner && net > 0n && balance === 0n &&
      redemptions.length === 1 && input.settlements.length === 1 && proof.length === 1 &&
      // 1:1 binary payout: collateral atoms = redeemed share atoms = bought - sold.
      proved === payout && proof.every((row) => BigInt(row.sharesAtomic) === net && BigInt(row.atomicAmount) === net);
    // Held loser (AutoRedeemer pays winners only), or a CTF loser burned at 0
    // in a zero-redeem or single-proof cohort. Chain holds no quantity for the
    // burned case, so it keeps the bug.5147 CLOSED-aggregate corroboration.
    const closedLoser = outcome === "loser" && net > 0n && proof.length === 0 &&
      (balance === net || (balance === 0n && ledgerFromPositionId(tokenId) === "ctf" && position?.current_price === 0 &&
        bought === atoms(position.total_size) &&
        redemptions.length <= 1 && input.settlements.length === redemptions.length));
    const reasons = [
      ...(membershipConflict ? ["native_token_membership_incomplete"] : []),
      ...(unidentifiedTrade ? ["native_token_identity_missing"] : []),
      ...(balance === undefined ? ["chain_balance_unavailable"] : []),
      ...(!completeWindow ? ["history_window_incomplete"] : []),
      ...(!quantityMatches ? ["native_quantity_conflict"] : []),
      ...(redemptions.length > 1 || !(fullSellExit || settledWinner || closedLoser)
        ? ["settlement_unverified"] : []),
      ...(conflictingId ? ["constituent_identity_conflict"] : []),
      ...(source.some((row) => !["TRADE", "REDEEM"].includes(row.type))
        ? ["unsupported_economic_event"]
        : []),
    ];
    const complete = reasons.length === 0;
    // Verified receipt cash stays visible on a partial row; P/L stays null.
    const redeem = proved;
    return {
      version: 1,
      wallet: input.walletAddress.toLowerCase(),
      conditionId: input.conditionId.toLowerCase(),
      tokenId,
      fetchedAt: input.fetchedAt.toISOString(),
      windowStart: input.windowStart.toISOString(),
      windowEnd: input.fetchedAt.toISOString(),
      coverage: complete ? "complete" : "partial",
      reasons,
      closedPosition: position,
      lifetimeBuyUsdc: units(buy),
      lifetimeBuyShares: units(bought),
      lifetimeSellUsdc: units(sell),
      lifetimePnlUsdc: complete ? units(sell + redeem - buy) : null,
      redeemUsdc: units(redeem),
      constituents: activity,
      settlements: proof,
    };
  });
  // A market cash result cannot be called complete while its hedge is missing,
  // nor while a REDEEM's cash is not carried by a settled winner.
  const redeemTraced = redemptions.length === 0 || observations.some((row) => row.redeemUsdc > 0);
  return redeemTraced && observations.every((row) => row.coverage === "complete")
    ? observations
    : observations.map((row) => ({
        ...row,
        coverage: "partial" as const,
        lifetimePnlUsdc: null,
        reasons: [...row.reasons, "cohort_incomplete"],
      }));
}

type RecoveryInput = {
  db: Db;
  client: PolymarketDataApiClient;
  readSettlement: EconomicSettlementReader;
  logger: LoggerPort;
  now: Date;
  signal?: AbortSignal | undefined;
};
type RecoveryCandidate = { wallet_id: string; wallet_address: string; condition_id: string; token_id: string };

/** A failed attempt, carrying the condition so the deferred warn can name it. */
export class EconomicRecoveryDeferredError extends Error {
  readonly wallet: string;
  readonly conditionId: string;
  readonly errorCode: string;
  constructor(candidate: RecoveryCandidate, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "EconomicRecoveryDeferredError";
    this.wallet = candidate.wallet_address;
    this.conditionId = candidate.condition_id;
    const fields = (cause ?? {}) as { code?: unknown; reason?: unknown; status?: unknown; name?: unknown };
    const code = [fields.code, fields.reason].filter((part) => typeof part === "string" && part).join(":");
    this.errorCode = code || (typeof fields.status === "number" ? `http_${fields.status}` : "") ||
      (typeof fields.name === "string" ? fields.name : "unknown");
  }
}

/** One global cohort after the ordinary wallet loop, within the existing leader. */
export async function recoverEconomicObservations(input: RecoveryInput): Promise<void> {
  const windowStart = new Date(input.now.getTime() - LOOKBACK_MS);
  const nowIso = input.now.toISOString();
  // Only conditions whose every held token has a terminal outcome row. Newly
  // terminal (no attempt since resolution) first, newest resolution first;
  // then retries, oldest attempt first. Seeds come from the 35-day lookback;
  // discovery seeds include audit errors but never imply they executed.
  const [candidate] = rows<RecoveryCandidate>(
    await input.db.execute(sql`
    WITH owned_wallets AS MATERIALIZED (
      SELECT DISTINCT w.id, lower(w.wallet_address) AS wallet_address, connection.billing_account_id
      FROM poly_trader_wallets w
      JOIN poly_wallet_connections connection ON lower(connection.funder_address) = lower(w.wallet_address) AND connection.revoked_at IS NULL
      WHERE w.kind = 'cogni_wallet' AND w.active_for_research AND w.disabled_at IS NULL
    ), seed_facts AS (
      SELECT w.id AS wallet_id, w.wallet_address,
        lower(COALESCE(NULLIF(f.attributes->>'condition_id', ''), regexp_replace(f.market_id, '^prediction-market:polymarket:', ''))) AS condition_id,
        max(f.attributes->>'token_id') AS token_id, max(f.observed_at) AS latest_at,
        sum(CASE WHEN COALESCE(f.attributes->>'size_usdc','') ~ '^[0-9]+(\\.[0-9]+)?$' THEN (f.attributes->>'size_usdc')::numeric ELSE 0 END) AS materiality
      FROM owned_wallets w JOIN poly_copy_trade_fills f ON f.billing_account_id = w.billing_account_id AND f.mode = 'live'
      WHERE f.observed_at >= ${windowStart.toISOString()}::timestamptz AND f.observed_at <= ${input.now.toISOString()}::timestamptz
      GROUP BY w.id, w.wallet_address, lower(COALESCE(NULLIF(f.attributes->>'condition_id', ''), regexp_replace(f.market_id, '^prediction-market:polymarket:', '')))
      UNION ALL
      SELECT w.id, w.wallet_address, lower(p.condition_id), p.token_id,
        p.first_observed_at, p.cost_basis_usdc
      FROM owned_wallets w JOIN poly_trader_current_positions p ON p.trader_wallet_id = w.id
      WHERE p.last_observed_at >= ${windowStart.toISOString()}::timestamptz
        AND p.last_observed_at <= ${input.now.toISOString()}::timestamptz
      UNION ALL
      SELECT w.id, w.wallet_address, lower(r.condition_id), r.token_id,
        max(r.last_observed_at), sum(r.buy_usdc)
      FROM owned_wallets w JOIN poly_trader_fill_rollups_daily r ON r.trader_wallet_id = w.id
      WHERE r.day >= ${windowStart.toISOString()}::timestamptz::date
      GROUP BY w.id, w.wallet_address, lower(r.condition_id), r.token_id
      UNION ALL
      SELECT w.id, w.wallet_address, lower(f.condition_id), f.token_id,
        max(f.observed_at), sum(f.size_usdc) FILTER (WHERE f.side = 'BUY')
      FROM owned_wallets w JOIN poly_trader_fills f ON f.trader_wallet_id = w.id
      LEFT JOIN poly_trader_fill_rollup_cursors cursor ON cursor.trader_wallet_id = w.id
      WHERE f.observed_at >= ${windowStart.toISOString()}::timestamptz AND f.observed_at <= ${input.now.toISOString()}::timestamptz
        AND (f.created_at,f.id) > (COALESCE(cursor.last_created_at,'epoch'::timestamptz), COALESCE(cursor.last_fill_id,'00000000-0000-0000-0000-000000000000'::uuid))
      GROUP BY w.id, w.wallet_address, lower(f.condition_id), f.token_id
    ), seeds AS (
      SELECT wallet_id,wallet_address,condition_id,max(token_id) AS token_id,
        max(latest_at) AS latest_at,max(materiality) AS materiality FROM seed_facts
      GROUP BY wallet_id,wallet_address,condition_id
    ), terminal AS (
      SELECT seeds.*, resolved.terminal_at FROM seeds
      JOIN LATERAL (
        SELECT max(o.resolved_at) AS terminal_at FROM poly_market_outcomes o
        WHERE lower(o.condition_id) = seeds.condition_id AND o.outcome IN ('winner','loser')
          AND o.resolved_at IS NOT NULL AND o.resolved_at <= ${nowIso}::timestamptz
      ) resolved ON resolved.terminal_at IS NOT NULL
      WHERE NOT EXISTS (
        SELECT 1 FROM seed_facts held
        WHERE held.wallet_id = seeds.wallet_id AND held.condition_id = seeds.condition_id
          AND held.token_id ~ '^[0-9]+$'
          AND NOT EXISTS (
            SELECT 1 FROM poly_market_outcomes o
            WHERE lower(o.condition_id) = held.condition_id AND o.token_id = held.token_id
              AND o.outcome IN ('winner','loser') AND o.resolved_at IS NOT NULL
              AND o.resolved_at <= ${nowIso}::timestamptz))
    ), candidates AS (
      SELECT terminal.*, history.captured_at AS last_attempt_at,
        (history.captured_at IS NULL OR history.captured_at < terminal.terminal_at) AS newly,
        history.raw->'economicObservationV1'->>'coverage' AS coverage
      FROM terminal LEFT JOIN LATERAL (
        SELECT s.captured_at, s.raw FROM poly_trader_position_snapshots s
        WHERE s.trader_wallet_id = terminal.wallet_id AND lower(s.condition_id) = terminal.condition_id
          AND s.raw ? 'economicObservationV1'
        ORDER BY s.captured_at DESC,
          (s.raw->'economicObservationV1'->>'coverage' = 'complete') DESC, s.id LIMIT 1
      ) history ON TRUE
      WHERE terminal.condition_id ~ '^0x[0-9a-f]{64}$'
    ) SELECT wallet_id, wallet_address, condition_id, token_id FROM candidates
    WHERE (coverage IS DISTINCT FROM 'complete' OR latest_at > last_attempt_at) AND token_id ~ '^[0-9]+$'
      AND (last_attempt_at IS NULL OR last_attempt_at < ${new Date(input.now.getTime() - RETRY_MS).toISOString()}::timestamptz)
    ORDER BY newly DESC, CASE WHEN newly THEN terminal_at END DESC NULLS LAST,
      last_attempt_at ASC NULLS FIRST, materiality DESC, latest_at DESC, wallet_id, condition_id LIMIT 1
  `),
  );
  if (!candidate) return;
  try {
    await recoverCandidate(input, candidate);
  } catch (err) {
    if (input.signal?.aborted) throw err;
    throw new EconomicRecoveryDeferredError(candidate, err);
  }
}

/** One bounded attempt; every outcome, including a refusal, logs its reasons. */
async function recoverCandidate(input: RecoveryInput, candidate: RecoveryCandidate): Promise<void> {
  // History is read for the lifetime (start=0).
  const historyStart = new Date(0);
  const nowIso = input.now.toISOString();
  let rpcRequestsMax = 0;
  let dataRequests = 0;
  const logAttempt = (tokens: number, complete: number, reasons: string[]) =>
    input.logger.info(
      {
        event: EVENT_NAMES.POLY_ECONOMIC_OBSERVATION_RECOVERY,
        wallet: candidate.wallet_address,
        condition_id: candidate.condition_id,
        tokens,
        complete,
        data_requests: dataRequests,
        rpc_requests_max: rpcRequestsMax,
        // Why the condition stayed partial; prod proof reads this.
        reasons,
      },
      "bounded economic history observed",
    );
  input.signal?.throwIfAborted();
  // Reserve ceilings, not actual counts: 2 CLOSED pages + 2 activity pages +
  // ONE balanceOfBatch + ONE receipt proof (3 RPCs). No nested multiplier.
  // Record a bounded attempt first so empty CLOSED cohorts and transient
  // upstream failures cannot monopolize the global slot after every restart.
  await input.db.execute(sql`
    INSERT INTO poly_trader_position_snapshots (trader_wallet_id,condition_id,token_id,shares,cost_basis_usdc,current_value_usdc,avg_price,content_hash,captured_at,raw)
    VALUES (${candidate.wallet_id}::uuid,${candidate.condition_id},${candidate.token_id},0,0,0,0,
      ${`economic-attempt:${Math.floor(input.now.getTime() / RETRY_MS)}`},${input.now.toISOString()}::timestamptz,
      ${JSON.stringify({ economicObservationV1: { version: 1, coverage: "partial", reasons: ["recovery_pending"], fetchedAt: input.now.toISOString() } })}::jsonb)
    ON CONFLICT (trader_wallet_id,condition_id,token_id,content_hash) DO NOTHING
  `);
  const closed = await input.client.listUserPositionsV2Raw(candidate.wallet_address, {
    conditions: [candidate.condition_id],
    status: "CLOSED",
    includeArchived: false,
    maxRequests: 2,
    signal: input.signal,
  });
  dataRequests += closed.requestCount;
  if (closed.positions.length > ECONOMIC_RECOVERY_BUDGET.tokens) {
    logAttempt(closed.positions.length, 0, ["closed_rows_budget_exceeded"]);
    return;
  }
  // Lifetime history; the client throws on a truncated page or exhausted budget.
  const native = await input.client.listConditionActivityV2(candidate.wallet_address, {
    conditionId: candidate.condition_id,
    start: 0,
    end: Math.floor(input.now.getTime() / 1000),
    maxRequests: 2,
    signal: input.signal,
  });
  dataRequests += native.requestCount;
  const outcomeRows = rows<{
    token_id: string;
    terminal_outcome: string | null;
    terminal_variants: number | string;
    payout_variants: number | string;
    payout_consistent: boolean | null;
    resolved_at: Date | string | null;
  }>(
    await input.db.execute(sql`
      SELECT
        o.token_id,
        max(o.outcome) FILTER (WHERE o.outcome IN ('winner', 'loser')) AS terminal_outcome,
        count(DISTINCT o.outcome) FILTER (WHERE o.outcome IN ('winner', 'loser'))::int AS terminal_variants,
        -- The CLOB writer records winner/loser with a null payout; null means the
        -- binary default (winner 1, loser 0). A stated payout must match it.
        count(DISTINCT CASE
          WHEN o.outcome = 'loser' THEN COALESCE(o.payout, 0)
          WHEN o.outcome = 'winner' THEN COALESCE(o.payout, 1)
        END) FILTER (WHERE o.outcome IN ('winner', 'loser'))::int AS payout_variants,
        bool_and(
          (o.outcome = 'loser' AND COALESCE(o.payout, 0) = 0) OR
          (o.outcome = 'winner' AND COALESCE(o.payout, 1) = 1)
        ) FILTER (WHERE o.outcome IN ('winner', 'loser')) AS payout_consistent,
        min(o.resolved_at) FILTER (WHERE o.outcome IN ('winner', 'loser') AND o.resolved_at IS NOT NULL) AS resolved_at
      FROM poly_market_outcomes o
      WHERE lower(o.condition_id) = ${candidate.condition_id.toLowerCase()}
        AND (o.resolved_at IS NULL OR o.resolved_at <= ${nowIso}::timestamptz)
      GROUP BY o.token_id
    `),
  );
  const resolvedOutcomes = new Map<string, "winner" | "loser">();
  for (const outcomeRow of outcomeRows) {
    if (
      Number(outcomeRow.terminal_variants) === 1 &&
      Number(outcomeRow.payout_variants) === 1 &&
      outcomeRow.payout_consistent === true &&
      outcomeRow.resolved_at !== null &&
      (outcomeRow.terminal_outcome === "winner" || outcomeRow.terminal_outcome === "loser")
    ) {
      resolvedOutcomes.set(outcomeRow.token_id, outcomeRow.terminal_outcome);
    }
  }
  const tokenIds = [...new Set([
    ...outcomeRows.map((row) => row.token_id),
    ...closed.positions.map((row) => row.token_id),
    ...native.activity.flatMap((row) => (row.type === "TRADE" && row.token_id ? [row.token_id] : [])),
  ])].filter((tokenId) => /^[0-9]+$/.test(tokenId));
  if (tokenIds.length > ECONOMIC_RECOVERY_BUDGET.tokens) {
    logAttempt(tokenIds.length, 0, ["token_budget_exceeded"]);
    return;
  }
  rpcRequestsMax = tokenIds.length === 0 ? 0 : 1;
  const balances = tokenIds.length === 0 ? null : await input.readSettlement.readBalances({
    walletAddress: candidate.wallet_address,
    tokenIds,
    signal: input.signal,
  });
  const redeems = native.activity.filter((row) => row.type === "REDEEM");
  const winners = [...resolvedOutcomes].filter(([, outcome]) => outcome === "winner");
  const settlements: EconomicSettlementProof[] = [];
  const [redeem] = redeems;
  const [winner] = winners;
  // More than one redeem refuses; a redeem naming another token refuses.
  if (redeems.length === 1 && winners.length === 1 && redeem && winner &&
    (!redeem.token_id || redeem.token_id === winner[0])) {
    rpcRequestsMax = ECONOMIC_RECOVERY_BUDGET.rpcRequests;
    const proof = await input.readSettlement.readSettlement({
      walletAddress: candidate.wallet_address,
      conditionId: candidate.condition_id,
      tokenId: winner[0],
      txHash: redeem.transaction_hash,
      expectedAtomic: atoms(redeem.usdc_size),
      signal: input.signal,
    });
    if (proof) settlements.push(proof);
  }
  const observations = buildEconomicObservations({
    walletAddress: candidate.wallet_address,
    conditionId: candidate.condition_id,
    positions: closed.positions,
    activity: native.activity,
    fetchedAt: input.now,
    windowStart: historyStart,
    settlements,
    resolvedOutcomes,
    balances,
  });
  input.signal?.throwIfAborted();
  // No CLOSED row and no traded token: nothing to publish. The attempt row
  // above already spaces the retry; an empty VALUES list is invalid SQL.
  if (observations.length === 0) {
    logAttempt(0, 0, ["no_history"]);
    return;
  }
  if (observations.length > ECONOMIC_RECOVERY_BUDGET.tokens) {
    logAttempt(observations.length, 0, ["token_budget_exceeded"]);
    return;
  }
  const values = observations.map((observation) => {
    const raw = JSON.stringify({ economicObservationV1: observation });
    const hash = createHash("sha256")
      .update(
        JSON.stringify({
          ...observation,
          fetchedAt: undefined,
          windowEnd: undefined,
          retryWindow:
            observation.coverage === "partial"
              ? Math.floor(input.now.getTime() / RETRY_MS)
              : undefined,
        }),
      )
      .digest("hex");
    return sql`(${candidate.wallet_id}::uuid,${observation.conditionId},${observation.tokenId},${`economic-v1:${hash}`},${raw}::jsonb)`;
  });
  // One statement publishes the WHOLE condition cohort atomically. Snapshots
  // carry history only; current quantity/active/mark/timestamps remain untouched.
  await input.db.execute(sql`
    WITH facts(wallet_id,condition_id,token_id,content_hash,raw) AS (VALUES ${sql.join(values, sql`, `)}),
    saved AS (
      INSERT INTO poly_trader_position_snapshots (trader_wallet_id,condition_id,token_id,shares,cost_basis_usdc,current_value_usdc,avg_price,content_hash,captured_at,raw)
      SELECT wallet_id,condition_id,token_id,0,0,0,0,content_hash,${input.now.toISOString()}::timestamptz,raw FROM facts
      ON CONFLICT (trader_wallet_id,condition_id,token_id,content_hash) DO NOTHING
    ) UPDATE poly_trader_current_positions p SET raw = COALESCE(p.raw,'{}'::jsonb) || facts.raw
      FROM facts WHERE p.trader_wallet_id = facts.wallet_id AND lower(p.condition_id) = facts.condition_id AND p.token_id = facts.token_id
        AND COALESCE(p.raw->'economicObservationV1'->>'fetchedAt','') <= facts.raw->'economicObservationV1'->>'fetchedAt'
  `);
  logAttempt(
    observations.length,
    observations.filter((row) => row.coverage === "complete").length,
    [...new Set(observations.flatMap((row) => row.reasons))],
  );
}
