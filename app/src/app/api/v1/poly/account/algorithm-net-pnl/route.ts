// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Delegable agent transport for the net P&L after fees of one algorithm in one account
 * (task.1791071044). Transport binding only: authorization, isolation, output
 * validation and the single terminal event live in the executor.
 */

import { algorithmNetPnlGet } from "@/app/_facades/poly/algorithm-net-pnl.server";

export const dynamic = "force-dynamic";
export const GET = algorithmNetPnlGet;
