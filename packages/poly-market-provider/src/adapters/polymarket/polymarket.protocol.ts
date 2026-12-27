// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/polymarket/protocol`
 * Purpose: The ONE Polymarket protocol registry. Maps each protocol (`ctf` = Conditional Tokens markets on the two CTF exchanges, `pm_v2` = Protocol V2 markets on ExchangeV3 + PositionManager) to its `OrderFilled` emitters, ERC-1155 ledger, EIP-712 domain version, BUY spender, SELL operator and redeem target, and maps each emitter address back to its protocol. Also holds the pure position-ID ledger rule and the per-condition market-protocol resolver used by placements that have no target fill.
 * Scope: Constants, pure functions, and an in-process bounded cache over `PolymarketClobPublicClient.getMarketVersion`. Holds no signer, submits no transactions, reads no env, and never touches the wallet-watch subscription or the CLOB order adapter (their consumers import from here).
 * Invariants:
 *   - ONE_PROTOCOL_REGISTRY — every protocol -> address mapping lives in `POLYMARKET_PROTOCOLS`; the CTF, NegRiskAdapter and exchange address literals stay in their owner files and are imported, never restated.
 *   - EXCHANGE_FROM_FILL — a fill-driven placement takes its protocol from the fill emitter via `protocolFromEmitter` (no call). It never needs the resolver.
 *   - EXCHANGE_FROM_MARKET — a fill-less placement takes its protocol from CLOB `/clob-markets/{conditionId}` field `v` through `createPolymarketMarketProtocolResolver`: keyed by the 66-char condition id, LRU capped at 4,096 conditions, no expiry (a market never changes protocol), in-flight lookups for one condition coalesced. A lookup failure returns `{ ok: false }`; it never throws and is never an input to a fill-triggered order.
 *   - LEDGER_FROM_ID_LAYOUT — `ledgerFromPositionId` decides the ERC-1155 ledger of a token from its id alone: module byte (bits 248-255) in 1..3 AND reserved bits 40-103 all zero means PositionManager, every other id means Conditional Tokens. Zero network calls.
 *   - NEG_RISK_IS_NOT_A_VENUE — `neg_risk` never chooses the exchange of a `pm_v2` market; the `negRisk` flag only selects among `ctf` spenders and redeem targets.
 *   - UNKNOWN_PROTOCOL_IS_UNAVAILABLE — an unknown emitter, id shape, `v` value or module string yields `null` / `{ ok: false }`, never a default protocol.
 *   - PROTOCOL_MISMATCH_FAILS_CLOSED — when the caller passes the trading token id, a market `v` that disagrees with the id shape resolves to `{ ok: false, reason: "protocol_mismatch" }`.
 * Side-effects: none by itself; the resolver performs HTTP only through the injected client and writes only its own in-memory cache.
 * Links: https://poly.cognidao.org/knowledge/poly-protocol-v2-adoption, https://poly.cognidao.org/knowledge/polymarket-protocol-v2, https://docs.polymarket.com/resources/contracts, work/items/task.1791071013
 * @public
 */

import { parseAbi } from "viem";
import { POLYGON_NEG_RISK_ADAPTER } from "./polymarket.neg-risk-adapter.js";
import { POLYGON_CONDITIONAL_TOKENS } from "./polymarket.ctf.js";
import {
  POLYGON_POLYMARKET_EXCHANGE_V2,
  POLYGON_POLYMARKET_EXCHANGE_V3,
  POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2,
} from "./polymarket.exchange.js";

type Address = `0x${string}`;

/** PositionManager — the Protocol V2 ERC-1155 ledger. */
export const POLYGON_POLYMARKET_POSITION_MANAGER =
  "0x006F54F7f9A22e0000CC2AB60031000000ae9fEF" as const;

/** Router — Protocol V2 split, merge and redeem. */
export const POLYGON_POLYMARKET_ROUTER =
  "0x12121212006e4CD160D18e3f00711DA5c3372600" as const;

/** Minimal ABI for Protocol V2 `Router.merge(bytes31,uint256)` (`0x5b63685e`, task.1791071364). */
export const polymarketRouterMergeAbi = parseAbi([
  "function merge(bytes31 conditionId, uint256 amount) external",
]);

/** Protocol V2 modules (own the market logic and emit `ConditionResolved`). */
export const POLYGON_POLYMARKET_BINARY_MODULE =
  "0x1000008dD9001B968442c1000017eaE6E0dA00Ba" as const;
export const POLYGON_POLYMARKET_NEG_RISK_MODULE =
  "0x200000900045e3B6259600682756002200028933" as const;
export const POLYGON_POLYMARKET_COMBINATORIAL_MODULE =
  "0x30000034706C7d8e12009DAB006Be20000c031A8" as const;

/** AutoRedeemer — Polymarket's operator-run redeemer for approved holders. */
export const POLYGON_POLYMARKET_AUTO_REDEEMER =
  "0xa1200000d0002264C9a1698e001292D00E1b00af" as const;

/** `ctf` = Conditional Tokens markets (CLOB `v: "v1"`); `pm_v2` = Protocol V2 markets (`v: "v2"`). */
export type PolymarketProtocol = "ctf" | "pm_v2";

/** The `neg_risk` market-logic flag. Chooses among `ctf` contracts only. */
export interface PolymarketNegRiskSplit<T> {
  readonly standard: T;
  readonly negRisk: T;
}

export interface PolymarketProtocolEntry {
  readonly protocol: PolymarketProtocol;
  /** Contracts that emit `OrderFilled` for this protocol. */
  readonly orderFilledEmitters: readonly Address[];
  /** ERC-1155 contract holding the outcome balances. */
  readonly ledger: Address;
  /** EIP-712 order domain version the exchange verifies. */
  readonly eip712DomainVersion: "2" | "3";
  /** pUSD spenders a BUY needs approved by the maker. */
  readonly buySpenders: PolymarketNegRiskSplit<readonly Address[]>;
  /** ERC-1155 operators a SELL needs approved (`setApprovalForAll`) on the ledger. */
  readonly sellOperators: PolymarketNegRiskSplit<readonly Address[]>;
  /** Contract a redeem call is sent to. */
  readonly redeemTarget: PolymarketNegRiskSplit<Address>;
  /** Contract a merge call is sent to (task.1791071364). */
  readonly mergeTarget: PolymarketNegRiskSplit<Address>;
}

export const POLYMARKET_PROTOCOLS = {
  ctf: {
    protocol: "ctf",
    orderFilledEmitters: [
      POLYGON_POLYMARKET_EXCHANGE_V2,
      POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2,
    ],
    ledger: POLYGON_CONDITIONAL_TOKENS,
    eip712DomainVersion: "2",
    buySpenders: {
      standard: [POLYGON_POLYMARKET_EXCHANGE_V2],
      negRisk: [POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2, POLYGON_NEG_RISK_ADAPTER],
    },
    sellOperators: {
      standard: [POLYGON_POLYMARKET_EXCHANGE_V2],
      negRisk: [POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2, POLYGON_NEG_RISK_ADAPTER],
    },
    redeemTarget: {
      standard: POLYGON_CONDITIONAL_TOKENS,
      negRisk: POLYGON_NEG_RISK_ADAPTER,
    },
    mergeTarget: {
      standard: POLYGON_CONDITIONAL_TOKENS,
      negRisk: POLYGON_NEG_RISK_ADAPTER,
    },
  },
  pm_v2: {
    protocol: "pm_v2",
    orderFilledEmitters: [POLYGON_POLYMARKET_EXCHANGE_V3],
    ledger: POLYGON_POLYMARKET_POSITION_MANAGER,
    eip712DomainVersion: "3",
    // NEG_RISK_IS_NOT_A_VENUE: both halves are identical on purpose.
    buySpenders: {
      standard: [POLYGON_POLYMARKET_EXCHANGE_V3],
      negRisk: [POLYGON_POLYMARKET_EXCHANGE_V3],
    },
    sellOperators: {
      standard: [POLYGON_POLYMARKET_EXCHANGE_V3],
      negRisk: [POLYGON_POLYMARKET_EXCHANGE_V3],
    },
    redeemTarget: {
      standard: POLYGON_POLYMARKET_ROUTER,
      negRisk: POLYGON_POLYMARKET_ROUTER,
    },
    mergeTarget: {
      standard: POLYGON_POLYMARKET_ROUTER,
      negRisk: POLYGON_POLYMARKET_ROUTER,
    },
  },
} as const satisfies Record<PolymarketProtocol, PolymarketProtocolEntry>;

/** Every `OrderFilled` emitter of every protocol — the address array of ONE per-target subscription. */
export const POLYMARKET_ORDER_FILLED_EMITTERS: readonly Address[] = [
  ...POLYMARKET_PROTOCOLS.ctf.orderFilledEmitters,
  ...POLYMARKET_PROTOCOLS.pm_v2.orderFilledEmitters,
];

const PROTOCOL_BY_EMITTER: ReadonlyMap<string, PolymarketProtocol> = new Map(
  (Object.values(POLYMARKET_PROTOCOLS) as readonly PolymarketProtocolEntry[]).flatMap(
    (entry) =>
      entry.orderFilledEmitters.map(
        (address) => [address.toLowerCase(), entry.protocol] as const
      )
  )
);

/**
 * The protocol of the contract that emitted a target's `OrderFilled`.
 * Case-insensitive, no call. `null` = not a registry emitter (unavailable,
 * never a default).
 */
export function protocolFromEmitter(
  address: string | null | undefined
): PolymarketProtocol | null {
  if (typeof address !== "string") return null;
  return PROTOCOL_BY_EMITTER.get(address.toLowerCase()) ?? null;
}

/** pUSD spenders a BUY on this market needs. */
export function buySpendersFor(
  protocol: PolymarketProtocol,
  negRisk: boolean
): readonly Address[] {
  const { buySpenders } = POLYMARKET_PROTOCOLS[protocol];
  return negRisk ? buySpenders.negRisk : buySpenders.standard;
}

/** ERC-1155 operators a SELL on this market needs approved on the ledger. */
export function sellOperatorsFor(
  protocol: PolymarketProtocol,
  negRisk: boolean
): readonly Address[] {
  const { sellOperators } = POLYMARKET_PROTOCOLS[protocol];
  return negRisk ? sellOperators.negRisk : sellOperators.standard;
}

/** Contract a redeem for this market is sent to. */
export function redeemTargetFor(
  protocol: PolymarketProtocol,
  negRisk: boolean
): Address {
  const { redeemTarget } = POLYMARKET_PROTOCOLS[protocol];
  return negRisk ? redeemTarget.negRisk : redeemTarget.standard;
}

/** Contract a merge for this market is sent to (task.1791071364). */
export function mergeTargetFor(
  protocol: PolymarketProtocol,
  negRisk: boolean
): Address {
  const { mergeTarget } = POLYMARKET_PROTOCOLS[protocol];
  return negRisk ? mergeTarget.negRisk : mergeTarget.standard;
}

// ─── Ledger from position-ID layout (zero network) ────────────────────────

const UINT256_MAX = (1n << 256n) - 1n;
/** Reserved bits 40-103 of a Protocol V2 position id (64 bits). */
const RESERVED_MASK = ((1n << 64n) - 1n) << 40n;

/**
 * Position id layout, high to low:
 * `moduleId(8) | baseHash(128) | arity(16) | reserved(64) | resolutionChain(16) | conditionIndex(16) | outcomeIndex(8)`.
 * Module 1 = Binary, 2 = NegRisk, 3 = Combinatorial.
 */
function parsePositionId(tokenId: string | bigint): bigint | null {
  if (typeof tokenId === "bigint") {
    return tokenId >= 0n && tokenId <= UINT256_MAX ? tokenId : null;
  }
  if (typeof tokenId !== "string" || !/^\d{1,78}$/.test(tokenId)) return null;
  const value = BigInt(tokenId);
  return value <= UINT256_MAX ? value : null;
}

/**
 * Which ERC-1155 ledger holds this token, from its id alone. Module byte 1-3
 * and reserved bits 40-103 all zero = PositionManager (`pm_v2`); any other
 * uint256 = Conditional Tokens (`ctf`). Matched `/v2/tokens` `module` on
 * 158/158 sampled RN1 tokens (design review wia-d93f4b39). A `v1` market's
 * V2-shaped migration family correctly reads `pm_v2` — the ledger is per token.
 *
 * `null` = not a decimal uint256 (unavailable, never a guess).
 */
export function ledgerFromPositionId(
  tokenId: string | bigint
): PolymarketProtocol | null {
  const id = parsePositionId(tokenId);
  if (id === null) return null;
  const moduleId = id >> 248n;
  return moduleId >= 1n && moduleId <= 3n && (id & RESERVED_MASK) === 0n
    ? "pm_v2"
    : "ctf";
}

/** Address of the ERC-1155 ledger that holds this token, or `null` when the id is unusable. */
export function ledgerAddressFromPositionId(
  tokenId: string | bigint
): Address | null {
  const protocol = ledgerFromPositionId(tokenId);
  return protocol === null ? null : POLYMARKET_PROTOCOLS[protocol].ledger;
}

/**
 * Map a Data API `/v2/tokens` `module` to a ledger. `v1_ctf` = Conditional
 * Tokens; `binary`, `neg_risk` and `combinatorial` = PositionManager. Any
 * other string is `null` (unknown, not a mismatch).
 */
export function ledgerFromTokenModule(
  moduleName: string
): PolymarketProtocol | null {
  switch (moduleName) {
    case "v1_ctf":
      return "ctf";
    case "binary":
    case "neg_risk":
    case "combinatorial":
      return "pm_v2";
    default:
      return null;
  }
}

export interface PolymarketLedgerMismatch {
  readonly tokenId: string;
  readonly module: string;
  readonly fromLayout: PolymarketProtocol | null;
  readonly fromModule: PolymarketProtocol;
}

/**
 * Pure cross-check of the id-layout rule against `/v2/tokens` rows. Returns
 * only definite disagreements; a row with an unknown module or an unusable id
 * is unavailable, not a mismatch. Callers log `protocol_mismatch` on a
 * non-empty result and never block a chain read on the sample.
 */
export function findLedgerMismatches(
  rows: readonly { readonly tokenId: string; readonly module: string }[]
): PolymarketLedgerMismatch[] {
  const mismatches: PolymarketLedgerMismatch[] = [];
  for (const row of rows) {
    const fromModule = ledgerFromTokenModule(row.module);
    const fromLayout = ledgerFromPositionId(row.tokenId);
    if (fromModule === null || fromLayout === null) continue;
    if (fromLayout !== fromModule) {
      mismatches.push({
        tokenId: row.tokenId,
        module: row.module,
        fromLayout,
        fromModule,
      });
    }
  }
  return mismatches;
}

// ─── Market protocol resolver (fill-less placements) ──────────────────────

/** LRU cap of the per-condition protocol cache (design: 4,096 conditions). */
export const POLYMARKET_MARKET_PROTOCOL_CACHE_MAX = 4096;

/** Structured events the resolver emits through its optional logger. */
export const POLYMARKET_MARKET_PROTOCOL_EVENTS = {
  resolved: "poly.market_protocol.resolved",
  lookupFailed: "poly.market_protocol.lookup_failed",
  protocolMismatch: "poly.market_protocol.protocol_mismatch",
} as const;

const CONDITION_ID_66 = /^0x[0-9a-fA-F]{64}$/;

/** Result of one CLOB `/clob-markets/{conditionId}` version read. */
export type ClobMarketVersionResult =
  | { readonly ok: true; readonly version: "v1" | "v2" }
  | {
      readonly ok: false;
      readonly reason: "http_error" | "network" | "unparseable" | "unknown_version";
    };

/** The slice of `PolymarketClobPublicClient` the resolver needs. */
export interface PolymarketMarketVersionSource {
  getMarketVersion(
    conditionId: string,
    signal?: AbortSignal
  ): Promise<ClobMarketVersionResult>;
}

export type MarketProtocolUnavailableReason =
  | "invalid_condition_id"
  | "lookup_failed"
  | "unknown_version"
  | "protocol_mismatch";

export type MarketProtocolResolution =
  | {
      readonly ok: true;
      readonly protocol: PolymarketProtocol;
      /** Lower-cased 66-char cache key. */
      readonly conditionId: string;
      readonly source: "cache" | "clob";
    }
  | {
      readonly ok: false;
      readonly reason: MarketProtocolUnavailableReason;
      /** Lower-cased key, or `null` when the input was not a condition id. */
      readonly conditionId: string | null;
    };

export interface PolymarketMarketProtocolLogger {
  info(payload: Record<string, unknown>): void;
  warn(payload: Record<string, unknown>): void;
}

export interface PolymarketMarketProtocolResolverConfig {
  readonly client: PolymarketMarketVersionSource;
  /** LRU cap (default `POLYMARKET_MARKET_PROTOCOL_CACHE_MAX`). */
  readonly maxEntries?: number;
  readonly logger?: PolymarketMarketProtocolLogger;
}

export interface ResolveMarketProtocolOptions {
  /**
   * The token id the order will trade. When given, its id shape must agree
   * with the market `v`; a disagreement fails closed as `protocol_mismatch`.
   */
  readonly tokenId?: string;
}

export interface PolymarketMarketProtocolResolver {
  /** Resolve a market's protocol from cache, else one CLOB read. Never throws. */
  resolve(
    conditionId: string,
    options?: ResolveMarketProtocolOptions
  ): Promise<MarketProtocolResolution>;
  /** Cache-only read: no IO and no LRU refresh. `null` = not cached. */
  peek(conditionId: string): PolymarketProtocol | null;
  /** Number of cached conditions. */
  readonly size: number;
}

function protocolFromVersion(version: "v1" | "v2"): PolymarketProtocol {
  return version === "v2" ? "pm_v2" : "ctf";
}

/**
 * Build the per-condition market-protocol resolver. Use it only on paths that
 * have no target fill (owner close, exit, position-gap). A fill-driven
 * placement reads `protocolFromEmitter` instead and never calls this, so a
 * lookup error cannot block it. Budget: at most one `/clob-markets` call per
 * new condition, then cache hits forever (LRU eviction only).
 */
export function createPolymarketMarketProtocolResolver(
  config: PolymarketMarketProtocolResolverConfig
): PolymarketMarketProtocolResolver {
  const { client, logger } = config;
  const maxEntries =
    config.maxEntries !== undefined && config.maxEntries >= 1
      ? Math.floor(config.maxEntries)
      : POLYMARKET_MARKET_PROTOCOL_CACHE_MAX;
  /** Insertion-ordered: first key = least recently used. */
  const cache = new Map<string, PolymarketProtocol>();
  const inFlight = new Map<string, Promise<ClobMarketVersionResult>>();

  const remember = (key: string, protocol: PolymarketProtocol): void => {
    cache.delete(key);
    cache.set(key, protocol);
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  };

  const check = (
    key: string,
    protocol: PolymarketProtocol,
    source: "cache" | "clob",
    tokenId: string | undefined
  ): MarketProtocolResolution => {
    if (tokenId !== undefined) {
      const fromLayout = ledgerFromPositionId(tokenId);
      if (fromLayout !== protocol) {
        logger?.warn({
          event: POLYMARKET_MARKET_PROTOCOL_EVENTS.protocolMismatch,
          condition_id: key,
          market_protocol: protocol,
          token_layout: fromLayout,
        });
        return { ok: false, reason: "protocol_mismatch", conditionId: key };
      }
    }
    return { ok: true, protocol, conditionId: key, source };
  };

  return {
    get size() {
      return cache.size;
    },

    peek(conditionId) {
      if (!CONDITION_ID_66.test(conditionId)) return null;
      return cache.get(conditionId.toLowerCase()) ?? null;
    },

    async resolve(conditionId, options) {
      if (typeof conditionId !== "string" || !CONDITION_ID_66.test(conditionId)) {
        return { ok: false, reason: "invalid_condition_id", conditionId: null };
      }
      const key = conditionId.toLowerCase();
      const cached = cache.get(key);
      if (cached !== undefined) {
        remember(key, cached);
        return check(key, cached, "cache", options?.tokenId);
      }

      let pending = inFlight.get(key);
      if (pending === undefined) {
        // Bounded by the client's own request timeout; coalesced callers share it.
        pending = (async (): Promise<ClobMarketVersionResult> => {
          try {
            return await client.getMarketVersion(key);
          } catch {
            return { ok: false, reason: "network" };
          }
        })().finally(() => {
          inFlight.delete(key);
        });
        inFlight.set(key, pending);
      }
      const result = await pending;

      if (!result.ok) {
        const reason: MarketProtocolUnavailableReason =
          result.reason === "unknown_version"
            ? "unknown_version"
            : "lookup_failed";
        logger?.warn({
          event: POLYMARKET_MARKET_PROTOCOL_EVENTS.lookupFailed,
          condition_id: key,
          reason: result.reason,
        });
        return { ok: false, reason, conditionId: key };
      }

      const protocol = protocolFromVersion(result.version);
      remember(key, protocol);
      logger?.info({
        event: POLYMARKET_MARKET_PROTOCOL_EVENTS.resolved,
        condition_id: key,
        market_version: result.version,
        protocol,
      });
      return check(key, protocol, "clob", options?.tokenId);
    },
  };
}
