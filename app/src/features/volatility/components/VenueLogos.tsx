// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/VenueLogos`
 * Purpose: Lightweight inline SVG attribution marks for Polymarket and Kalshi
 *   used inside outbound attribution links (ToS-compliant, zero external asset
 *   requests, semantic `currentColor` styling).
 * Scope: Pure presentational components.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/task.1791071346
 * @public
 */

import type { ReactElement } from "react";
import { cn } from "@/shared/util/cn";

export function PolymarketLogo({
	className,
}: {
	readonly className?: string | undefined;
}): ReactElement {
	return (
		<svg
			viewBox="0 0 24 24"
			fill="none"
			aria-hidden="true"
			className={cn("size-4 shrink-0", className)}
		>
			<path
				d="M5 4.5v15l14-4.2V8.7L5 4.5Z"
				stroke="currentColor"
				strokeWidth="1.9"
				strokeLinejoin="round"
			/>
			<path
				d="M5 9.2l14 2.8-14 2.8"
				stroke="currentColor"
				strokeWidth="1.6"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function KalshiLogo({
	className,
}: {
	readonly className?: string | undefined;
}): ReactElement {
	return (
		<svg
			viewBox="0 0 24 24"
			fill="none"
			aria-hidden="true"
			className={cn("size-4 shrink-0", className)}
		>
			<path
				d="M6.5 4.5v15M17.5 4.5 9.5 12l8 7.5"
				stroke="currentColor"
				strokeWidth="2.4"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}
