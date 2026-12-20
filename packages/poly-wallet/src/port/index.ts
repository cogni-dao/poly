// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-wallet/port`
 * Purpose: Re-exports the PolyTraderWalletPort interface + types from one place.
 * Scope: Type re-exports only. Does not contain runtime code or export any adapter.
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
} from "./poly-trader-wallet.port";
