// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/TickAgeCounter`
 * Purpose: Zero-thrash continuous freshness counter (`-1.294s`) powered by
 *   `tickAgeClock`. Mutates a leaf `<span>`'s `textContent` directly so React
 *   re-renders zero times per animation frame.
 * Scope: Client component. Renders SSR-safe `fallbackLabel` until hydrated.
 * Side-effects: subscribes to singleton `tickAgeClock` while mounted with a
 *   finite `referenceMs`.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/task.1791071347
 * @public
 */

"use client";

import type { ReactElement } from "react";
import { useEffect, useRef } from "react";
import { cn } from "@/shared/util/cn";
import { formatTickAge, subscribeTickAgeClock } from "../hooks/tickAgeClock";

export interface TickAgeCounterProps {
	readonly referenceMs: number | null;
	readonly fallbackLabel?: string | undefined;
	readonly className?: string | undefined;
}

export function TickAgeCounter({
	referenceMs,
	fallbackLabel = "—",
	className,
}: TickAgeCounterProps): ReactElement {
	const spanRef = useRef<HTMLSpanElement | null>(null);

	useEffect(() => {
		const el = spanRef.current;
		if (!el) return;
		if (referenceMs === null || !Number.isFinite(referenceMs)) {
			el.textContent = fallbackLabel;
			return;
		}
		return subscribeTickAgeClock((nowMs, reducedMotion) => {
			el.textContent = formatTickAge(nowMs - referenceMs, reducedMotion);
		});
	}, [referenceMs, fallbackLabel]);

	return (
		<span
			ref={spanRef}
			className={cn(
				"inline-block min-w-[8ch] text-right tabular-nums",
				className,
			)}
		>
			{fallbackLabel}
		</span>
	);
}
