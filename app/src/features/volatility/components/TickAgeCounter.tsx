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
	const referenceMsRef = useRef<number | null>(referenceMs);
	const fallbackLabelRef = useRef<string>(fallbackLabel);
	referenceMsRef.current = referenceMs;
	fallbackLabelRef.current = fallbackLabel;

	const hasReference = referenceMs !== null && Number.isFinite(referenceMs);

	// Keep the leaf DOM text synced immediately when props change without resubscribing.
	useEffect(() => {
		const el = spanRef.current;
		if (!el) return;
		referenceMsRef.current = referenceMs;
		fallbackLabelRef.current = fallbackLabel;
		if (referenceMs === null || !Number.isFinite(referenceMs)) {
			el.textContent = fallbackLabel;
		} else {
			const reduced =
				typeof window !== "undefined" &&
				typeof window.matchMedia === "function" &&
				window.matchMedia("(prefers-reduced-motion: reduce)").matches;
			el.textContent = formatTickAge(Date.now() - referenceMs, reduced);
		}
	}, [referenceMs, fallbackLabel]);

	// Subscribe once while a valid timestamp exists (zero 1s / 10Hz resubscribe churn).
	useEffect(() => {
		if (!hasReference) return;
		const el = spanRef.current;
		if (!el) return;
		return subscribeTickAgeClock((nowMs, reducedMotion) => {
			const refMs = referenceMsRef.current;
			if (refMs === null || !Number.isFinite(refMs)) {
				el.textContent = fallbackLabelRef.current;
				return;
			}
			el.textContent = formatTickAge(nowMs - refMs, reducedMotion);
		});
	}, [hasReference]);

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
