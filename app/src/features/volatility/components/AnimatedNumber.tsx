// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/AnimatedNumber`
 * Purpose: Tabular numeric readout that flashes briefly green/red when its live
 *   Polymarket WebSocket value ticks up or down, giving immediate motion cues
 *   without shifting layout width (`tabular-nums`).
 * Scope: Presentational client component. Respects `prefers-reduced-motion`.
 * Side-effects: short 650ms CSS flash timeout on value change.
 * @public
 */

"use client";

import type { ReactElement } from "react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/shared/util/cn";

export interface AnimatedNumberProps {
	readonly value: number;
	readonly format: (value: number) => string;
	readonly className?: string;
	readonly flash?: boolean;
}

export function AnimatedNumber({
	value,
	format,
	className,
	flash = true,
}: AnimatedNumberProps): ReactElement {
	const prevRef = useRef<number>(value);
	const [direction, setDirection] = useState<"up" | "down" | null>(null);

	useEffect(() => {
		const prev = prevRef.current;
		if (prev === value) return;
		prevRef.current = value;
		if (!flash || !Number.isFinite(prev) || !Number.isFinite(value)) return;
		setDirection(value > prev ? "up" : "down");
		const timer = setTimeout(() => setDirection(null), 650);
		return () => clearTimeout(timer);
	}, [value, flash]);

	return (
		<span
			className={cn(
				className,
				"tabular-nums transition-colors duration-300 motion-reduce:transition-none",
				direction === "up"
					? "text-emerald-300"
					: direction === "down"
						? "text-rose-300"
						: undefined,
			)}
		>
			{format(value)}
		</span>
	);
}
