// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Two-sided market-maker pair accounting for one named account
 * (task.1791071065): per condition legs, matched pairs, pair cost, unmatched
 * shares and cost, and fees, read from the order ledger.
 *
 * Transport binding only. Authorization, isolation, output validation and the
 * single terminal event live in the executor.
 */

import { polyAccountReadMarketMakerPairsOperation } from "@cogni/poly-node-contracts";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
  ACCOUNT_READ_TERMINAL_EVENTS,
  marketMakerPairsAccountReadHandler,
  marketMakerPairsExtra,
} from "@/features/capability-plane";

export const dynamic = "force-dynamic";

export const GET = wrapRouteHandlerWithLogging(
  {
    routeId: "poly.account.market_maker_pairs",
    auth: { mode: "required", getSessionUser },
  },
  accountReadGetHandler({
    resolveDb: resolveAppDb,
    operation: polyAccountReadMarketMakerPairsOperation,
    eventName:
      ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadMarketMakerPairsOperation.id],
    handler: marketMakerPairsAccountReadHandler,
    extra: marketMakerPairsExtra,
  })
);
