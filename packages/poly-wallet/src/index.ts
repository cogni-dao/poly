// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-wallet`
 * Purpose: Re-exports the PolyTraderWalletPort interface + types. Adapters are
 *   accessed via subpath imports (`@cogni/poly-wallet/adapters/privy`) so
 *   consumers opt into vendor deps only when wiring an adapter.
 * Scope: Type + interface re-exports only. Does not export adapter implementations or expose runtime.
 * Invariants: none (barrel file).
 * Side-effects: none
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md
 * @public
 */

export type {
  AuthorizationFailure,
  AuthorizedSigningContext,
  AuthorizeIntentResult,
  CustodialConsent,
  EnableTradingPreflightError,
  OrderIntentSummary,
  PolyClobApiKeyCreds,
  PolyTraderSigningContext,
  PolyTraderWalletPort,
  PolyWalletDeliveredAsset,
  PolyWalletWithdrawalAsset,
  PolyWalletWithdrawalInput,
  PolyWalletWithdrawalResult,
  TradingApprovalStep,
  TradingApprovalStepKind,
  TradingApprovalStepState,
  TradingApprovalsState,
  WrapIdleUsdcEResult,
} from "./port";
