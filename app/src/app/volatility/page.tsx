// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/volatility/page`
 * Purpose: Public Maximum Volatility Radar page (`/volatility`).
 * Scope: Server component performing a bounded 1.5s SSR warm snapshot read
 *   (returns `status: "warming"` if cold scan exceeds 1.5s, keeping total cold
 *   load inside the 3s `poly-frontend-expert` budget).
 * Side-effects: invokes singleton `getVolatilityService().peekOrWarmSnapshot`.
 * @public
 */

import type { Metadata } from "next";
import { getVolatilityService } from "@/bootstrap/volatility";
import { VolatilityRadarView } from "@/features/volatility";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
	title: "Maximum Volatility — Cogni Poly",
	description:
		"Live Polymarket impending-volatility radar ranking contested sports, esports, and short-horizon crypto markets near resolution.",
};

export default async function VolatilityPage() {
	const initialSnapshot =
		await getVolatilityService().peekOrWarmSnapshot(1_500);
	return <VolatilityRadarView initialSnapshot={initialSnapshot} />;
}
