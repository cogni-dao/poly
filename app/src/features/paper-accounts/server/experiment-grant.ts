// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { sql } from "drizzle-orm";

/** Queries use g for the grant and e for its immutable enrollment snapshot. */
export const enrolledPaperGrantAuthority = sql`jsonb_build_object('perOrderUsdcCap',g.per_order_usdc_cap,
    'dailyUsdcCap',g.daily_usdc_cap,'hourlyFillsCap',g.hourly_fills_cap,
    'scopes',g.scopes)`;

export const enrolledPaperGrantMatches = sql`g.id=e.grant_id and ${enrolledPaperGrantAuthority}=e.grant_authority`;
