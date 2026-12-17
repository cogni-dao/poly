# features/merge · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Last reviewed:** 2026-12-17
- **Status:** draft

## Purpose

Explicit, on-demand library helper for gasless V2 Deposit Wallet CTF `mergePositions` recycling (task.1791071119 Phase A). Converts matched YES/NO ERC-1155 share pairs on unresolved binary CTF conditions back into pUSD so inventory capital does not sit locked until resolution.

## Pointers

- [Pure merge policy](../../core/merge/merge-policy.ts) — `evaluateMatchedPairMerge` decision rules
- [Deposit Wallet factory](../../bootstrap/poly-trader-wallet.ts) — `createOfficialDepositWalletMergeFactory`
- [CTF ABI surface](../../../../packages/poly-market-provider/src/adapters/polymarket/polymarket.ctf.ts) — `polymarketCtfMergeReadAbi`, `polymarketCtfMergeEventsAbi`

## Boundaries

```json
{
  "layer": "features",
  "may_import": ["ports", "core", "shared", "types", "contracts"],
  "must_not_import": [
    "app",
    "adapters/server",
    "adapters/worker",
    "bootstrap",
    "styles"
  ]
}
```

## Public Surface

- **Exports** (via `index.ts`):
  - `isAutoMergeEnabled(env?)` — opt-in gate (`POLY_AUTO_MERGE_ENABLED === "true"`, strictly `false` by default).
  - `mergeMatchedPairsForCondition(input, deps)` — zero-RPC pre-checks, 4-call CTF multicall, pure `evaluateMatchedPairMerge` policy check, injected gasless `mergePositions`, and ERC-1155 funder burn proof verification (`TransferSingle` / `TransferBatch`).
  - Types: `MergeMatchedPairsInput`, `MergeMatchedPairsDeps`, `MergeMatchedPairsResult`, `MergePositionsFn`, `MergePositionsCallInput`, `MergePositionsCallResult`, `MergeTransactionReceipt`, `MergeReceiptLog`, `MergeLoggerLike`.
- **Env/Config keys:** `POLY_AUTO_MERGE_ENABLED` (opt-in boolean string `"true"`, defaults to `false`).

## Responsibilities

- This directory **does**: evaluate a single condition's YES/NO CTF balances and unresolved binary status on-demand, invoke the injected Deposit Wallet `mergePositions` function, and verify funder ERC-1155 burn proof on receipt logs.
- This directory **does not**: run a cron or Data-API sweep loop; touch DB tables; touch Protocol V2 (`PositionManager`) tokens; mutate order reservations; or hold signers directly.

## Invariants

- **SWEEP_IS_NOT_AN_ARCHITECTURE** — strictly an explicit on-demand library helper; never schedules a periodic sweep or enumerates Data-API positions.
- **WINNER_HOLDS_RESERVATION** — merging only burns matched complementary pairs on unresolved (`payoutDenominator === 0n`) binary CTF conditions; resolved conditions skip with `already_resolved` so the redeem pipeline retains exclusive ownership of winner reservations.
- **REDEEM_PROTOCOL_GATE** — zero-RPC `ledgerFromPositionId` guard skips any `PositionManager` / non-CTF token ID (`protocol_v2_unsupported`), and multicall `outcomeSlotCount !== 2n` blocks Protocol V2 conditions (`0n`) and multi-outcome CTF conditions (`>2n`).
- **DEPOSIT_WALLET_VALUE_CALL_CONTRACT** — legacy direct-EOA accounts (`funderAddress === null`) skip with zero RPC calls (`legacy_eoa_unsupported`); execution routes strictly through the injected Deposit Wallet relayer path asserting `expectedFunderAddress`.
- **FAIL_CLOSED_BURN_PROOF** — a merge is `"merged"` only when `receipt.logs` on `POLYGON_CONDITIONAL_TOKENS` proves an ERC-1155 `TransferSingle` (`from === funder && value > 0n`) or `TransferBatch` (`from === funder && values.some(v => v > 0n)`); `PositionsMerge.stakeholder` is never required to match `funder` because SDK merges route through collateral adapters.
