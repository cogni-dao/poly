// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/volatility/layout`
 * Purpose: Adaptive shell layout for the public `/volatility` route. Renders
 *   `AppShell` (sidebar nav) when signed in and `AppHeader`/`AppFooter` when
 *   logged out. Outside `(app)` so `proxy.ts` leaves `/volatility` public.
 * Side-effects: reads NextAuth server session and repo-spec brand mark.
 * @public
 */

import type { ReactNode } from "react";
import { AppFooter, AppHeader, AppShell } from "@/features/layout";
import { getServerSessionUser } from "@/lib/auth/server";
import { getBrandMark } from "@/shared/config/repoSpec.server";

export default async function VolatilityLayout({
	children,
}: {
	readonly children: ReactNode;
}): Promise<ReactNode> {
	const brandMark = getBrandMark();
	const user = await getServerSessionUser();
	if (user) {
		return <AppShell brandMark={brandMark}>{children}</AppShell>;
	}
	return (
		<div className="flex min-h-screen flex-col">
			<AppHeader brandMark={brandMark} />
			<main className="flex-1">{children}</main>
			<AppFooter />
		</div>
	);
}
