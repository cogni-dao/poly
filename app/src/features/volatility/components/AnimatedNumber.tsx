// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/AnimatedNumber`
 * Purpose: Accessible GPU-composited odometer numeric readout with optional
 *   fixed-width directional tick micro-icon (`▲`/`▼`/`–`). Screen readers and
 *   text queries read a clean `sr-only` string while visual digit reels roll
 *   vertically with `transform: translateY(...)`.
 * Scope: Presentational client component. Respects `prefers-reduced-motion`.
 * Side-effects: short 650ms directional highlight timeout on value change.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/task.1791071347
 * @public
 */

"use client";

import type { ReactElement } from "react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/shared/util/cn";

const DIGITS = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;

export interface AnimatedNumberProps {
	readonly value: number;
	readonly format: (value: number) => string;
	readonly className?: string | undefined;
	readonly flash?: boolean | undefined;
	readonly showTickIcon?: boolean | undefined;
}

export function AnimatedNumber({
	value,
	format,
	className,
	flash = true,
	showTickIcon,
}: AnimatedNumberProps): ReactElement {
	const prevRef = useRef<number>(value);
	const [direction, setDirection] = useState<"up" | "down" | null>(null);
	const renderTickIcon = showTickIcon ?? flash;

	useEffect(() => {
		const prev = prevRef.current;
		if (prev === value) return;
		prevRef.current = value;
		if (
			(!flash && !renderTickIcon) ||
			!Number.isFinite(prev) ||
			!Number.isFinite(value)
		) {
			return;
		}
		setDirection(value > prev ? "up" : "down");
		const timer = setTimeout(() => setDirection(null), 650);
		return () => clearTimeout(timer);
	}, [value, flash, renderTickIcon]);

	const formatted = format(value);
	const chars = Array.from(formatted);

	return (
		<span
			className={cn(
				className,
				"inline-flex items-center tabular-nums transition-colors duration-300 motion-reduce:transition-none",
				flash && direction === "up"
					? "text-emerald-300"
					: flash && direction === "down"
						? "text-rose-300"
						: undefined,
			)}
		>
			<span className="sr-only">{formatted}</span>
			<span aria-hidden="true" className="inline-flex items-center">
				{chars.map((char, idx) => {
					const digit = char >= "0" && char <= "9" ? Number(char) : Number.NaN;
					const slotKey = `${chars.length - idx}-${Number.isFinite(digit) ? "d" : char}`;
					if (!Number.isFinite(digit)) {
						return (
							<span key={slotKey} className="inline-block leading-[1.15em]">
								{char}
							</span>
						);
					}
					return (
						<span
							key={slotKey}
							className="inline-flex h-[1.15em] items-start overflow-hidden leading-[1.15em]"
						>
							<span
								className="inline-flex flex-col self-start transition-transform duration-300 ease-out motion-reduce:transition-none"
								style={{ transform: `translateY(-${digit * 10}%)` }}
							>
								{DIGITS.map((d) => (
									<span
										key={d}
										className="block h-[1.15em] shrink-0 text-center leading-[1.15em]"
									>
										{d}
									</span>
								))}
							</span>
						</span>
					);
				})}
			</span>
			{renderTickIcon ? (
				<span
					aria-hidden="true"
					className={cn(
						"ml-0.5 inline-flex w-[0.75em] shrink-0 justify-center text-[0.65em] leading-none transition-colors duration-200",
						direction === "up"
							? "text-emerald-400"
							: direction === "down"
								? "text-rose-400"
								: "text-slate-400",
					)}
				>
					{direction === "up" ? "▲" : direction === "down" ? "▼" : "–"}
				</span>
			) : null}
		</span>
	);
}
