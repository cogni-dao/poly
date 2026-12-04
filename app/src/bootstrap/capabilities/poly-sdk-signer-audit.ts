// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/poly-sdk-signer-audit`
 * Purpose: Make the `@polymarket/client` 0.11 AUTO-APPROVAL visible. When the CLOB answers an
 *   order POST with 400 "allowance is not enough" and its own balance-allowance read is below the
 *   order's maker amount, the SDK (`gi` -> `Mf`, order placement) signs and sends an UNLIMITED
 *   ERC-20 `approve` (BUY) or `setApprovalForAll` (SELL) from the tenant wallet, waits for it, then
 *   retries the order. The SDK has no option to turn that off (`SecureClientOptions` is
 *   `environment` / `apiKey` / `onRateLimitUpdate` / `wallet` / `signer` / credentials). Every such
 *   approval must pass through the `Signer` we hand the SDK, so this wrapper logs each one.
 * Scope: Wraps a `Signer`-shaped object; delegates every call unchanged. Logs only addresses,
 *   selectors and the unlimited flag. Never logs signatures, keys or calldata bodies.
 * Invariants:
 *   - AUDIT_NEVER_CHANGES_SIGNING — the wrapper returns exactly what the inner signer returns and
 *     re-throws exactly what it throws. A logging failure never affects a signature.
 *   - ORDER_AND_AUTH_SIGNATURES_ARE_QUIET — the normal order flow is not logged: typed data with
 *     primaryType `Order` or `ClobAuth`, and a deposit-wallet (POLY_1271) order, which the SDK
 *     signs as `TypedDataSign` whose `contents` field is the `Order` type (SDK exchange `St`).
 *     Any other typed data (a `Batch`, an unknown type, a `TypedDataSign` wrapping anything but
 *     an `Order`) and every `sendTransaction` is logged.
 * Side-effects: log lines only.
 * Links: work/items/bug.5080, app/src/shared/observability/events/index.ts
 * @internal
 */

import { EVENT_NAMES } from "@/shared/observability/events";

const ERC20_APPROVE = "0x095ea7b3";
const ERC1155_SET_APPROVAL_FOR_ALL = "0xa22cb465";
const UINT256_MAX_HEX = "f".repeat(64);

type AuditLog = {
  warn: (obj: Record<string, unknown>, msg: string) => void;
};

interface SignerLike {
  signTypedData: (payload: never) => Promise<unknown>;
  sendTransaction: (request: never) => Promise<unknown>;
}

/**
 * A POLY_1271 order: `TypedDataSign` whose `contents` field is the `Order` type, and the
 * payload's own types declare both. Anything else under that name is not an order.
 */
function isWrappedOrder(payload: {
  primaryType?: unknown;
  types?: Record<string, unknown>;
}): boolean {
  if (payload?.primaryType !== "TypedDataSign") return false;
  const types = payload.types;
  const wrapper = types?.TypedDataSign;
  return (
    Array.isArray(types?.Order) &&
    Array.isArray(wrapper) &&
    wrapper.some(
      (field: { name?: unknown; type?: unknown }) =>
        field?.name === "contents" && field?.type === "Order",
    )
  );
}

export type SdkApprovalKind =
  | "erc20_approve"
  | "erc1155_set_approval_for_all"
  | "other_transaction"
  | "non_order_typed_data";

function describeCalldata(
  data: unknown,
): { kind: SdkApprovalKind; spender?: string; unlimited?: boolean } {
  if (typeof data !== "string" || !data.startsWith("0x")) {
    return { kind: "other_transaction" };
  }
  const selector = data.slice(0, 10).toLowerCase();
  const word = (index: number): string =>
    data.slice(10 + index * 64, 10 + (index + 1) * 64).toLowerCase();
  if (selector === ERC20_APPROVE) {
    return {
      kind: "erc20_approve",
      spender: `0x${word(0).slice(24)}`,
      unlimited: word(1) === UINT256_MAX_HEX,
    };
  }
  if (selector === ERC1155_SET_APPROVAL_FOR_ALL) {
    return {
      kind: "erc1155_set_approval_for_all",
      spender: `0x${word(0).slice(24)}`,
      unlimited: word(1).endsWith("1"),
    };
  }
  return { kind: "other_transaction" };
}

function emit(
  log: AuditLog,
  context: Record<string, unknown>,
  fields: Record<string, unknown>,
): void {
  try {
    log.warn(
      {
        event: EVENT_NAMES.POLY_CLOB_SDK_APPROVAL_SIGNED,
        ...context,
        ...fields,
      },
      "polymarket sdk signed a non-order operation (SDK auto-approval path); the SDK cannot be told not to",
    );
  } catch {
    // AUDIT_NEVER_CHANGES_SIGNING
  }
}

/**
 * Wrap the `Signer` given to `createSecureClient`. `context` is merged into every
 * log line (tenant, funder).
 */
export function auditSdkSigner<S extends SignerLike>(
  signer: S,
  log: AuditLog,
  context: Record<string, unknown>,
): S {
  return {
    ...signer,
    signTypedData: async (payload: {
      primaryType?: unknown;
      domain?: { name?: unknown };
      message?: { calls?: unknown };
      types?: Record<string, unknown>;
    }) => {
      const primaryType = payload?.primaryType;
      if (
        primaryType !== "Order" &&
        primaryType !== "ClobAuth" &&
        !isWrappedOrder(payload)
      ) {
        const calls = Array.isArray(payload?.message?.calls)
          ? (payload.message.calls as { target?: unknown; data?: unknown }[])
          : [];
        emit(log, context, {
          kind: "non_order_typed_data" satisfies SdkApprovalKind,
          primary_type: typeof primaryType === "string" ? primaryType : null,
          domain_name:
            typeof payload?.domain?.name === "string" ? payload.domain.name : null,
          calls: calls.slice(0, 8).map((call) => ({
            target: typeof call?.target === "string" ? call.target : null,
            ...describeCalldata(call?.data),
          })),
        });
      }
      return signer.signTypedData(payload as never);
    },
    sendTransaction: async (request: {
      to?: unknown;
      data?: unknown;
      chainId?: unknown;
    }) => {
      emit(log, context, {
        to: typeof request?.to === "string" ? request.to : null,
        chain_id: typeof request?.chainId === "number" ? request.chainId : null,
        ...describeCalldata(request?.data),
      });
      return signer.sendTransaction(request as never);
    },
  } as unknown as S;
}
