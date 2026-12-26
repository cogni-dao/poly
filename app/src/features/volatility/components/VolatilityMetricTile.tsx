// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/VolatilityMetricTile`
 * Purpose: Humanized metric tile backed by `@/components` `Popover` showing a
 *   1-sentence plain-English explanation and exact quant formula on desktop
 *   hover (`pointerType === "mouse"`) or mobile tap (>=44px touch target).
 * Scope: Client component. Explicitly styled for the dark radar card chrome.
 * Side-effects: short hover open/close delay timer preventing flicker.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/task.1791071347
 * @public
 */

"use client";

import { Info } from "lucide-react";
import type { ReactElement, PointerEvent as ReactPointerEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components";
import { cn } from "@/shared/util/cn";

export interface MetricDefinition {
	readonly id:
		| "volatility"
		| "crunch"
		| "chop"
		| "spikes"
		| "timeLeft"
		| "mood";
	readonly label: string;
	readonly symbol: string;
	readonly unit: string;
	readonly explanation: string;
	readonly updatesWhen: string;
	readonly formula: string;
}

export const METRIC_DEFINITIONS: Readonly<
	Record<MetricDefinition["id"], MetricDefinition>
> = {
	volatility: {
		id: "volatility",
		label: "Volatility",
		symbol: "Eff. σ",
		unit: "¢/√min",
		explanation:
			"How wild this market can swing right now, counting both clock pressure and recent wobbles.",
		updatesWhen:
			"Live on WebSocket ticks; leaderboard rank refreshes every 30s.",
		formula: "Eff. σ = Pin γ × (1 + ln(1 + BPV σ)) × liqFactor",
	},
	crunch: {
		id: "crunch",
		label: "Crunch",
		symbol: "Pin γ",
		unit: "¢/√min",
		explanation:
			"How fast odds swing as time runs out while the score is still close.",
		updatesWhen: "Live on WebSocket ticks and countdown.",
		formula: "Pin γ = 100 · √(p(1 − p) / max(τ, 2))",
	},
	chop: {
		id: "chop",
		label: "Chop",
		symbol: "BPV σ",
		unit: "¢/√min",
		explanation:
			"How much the odds have been bouncing back and forth over the recent price window.",
		updatesWhen: "Live on WebSocket ticks once at least 3 price buckets form.",
		formula: "BPV σ = √((π/2) Σ |dᵢ||dᵢ₋₁| / W_min)",
	},
	spikes: {
		id: "spikes",
		label: "Spikes",
		symbol: "Jump %",
		unit: "0–100%",
		explanation:
			"How much of the action came from sudden shocks instead of steady wiggle.",
		updatesWhen: "Live on WebSocket ticks once at least 3 price buckets form.",
		formula: "Jump % = clamp((RV − BV) / RV, 0, 1)",
	},
	timeLeft: {
		id: "timeLeft",
		label: "Time Left",
		symbol: "Est. τ",
		unit: "minutes",
		explanation: "Roughly how many minutes remain before this market finishes.",
		updatesWhen: "Every second for short crypto; every 30s for live sports.",
		formula: "Est. τ = live clock or endDate − now",
	},
	mood: {
		id: "mood",
		label: "Mood",
		symbol: "Regime",
		unit: "state",
		explanation:
			"A quick label for whether odds are steady, bouncy, jumpy, or still warming up.",
		updatesWhen: "Live on WebSocket ticks from Chop and Spikes.",
		formula: "quiet | chop | jump | balanced",
	},
};

export interface VolatilityMetricTileProps {
	readonly definition: MetricDefinition;
	readonly children: ReactElement;
	readonly updatesWhenOverride?: string | undefined;
	readonly className?: string | undefined;
}

export function VolatilityMetricTile({
	definition,
	children,
	updatesWhenOverride,
	className,
}: VolatilityMetricTileProps): ReactElement {
	const [open, setOpen] = useState(false);
	const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const openedByHoverRef = useRef(false);
	const suppressHoverUntilRef = useRef(0);

	const clearCloseTimer = () => {
		if (closeTimerRef.current !== null) {
			clearTimeout(closeTimerRef.current);
			closeTimerRef.current = null;
		}
	};

	useEffect(
		() => () => {
			if (closeTimerRef.current !== null) {
				clearTimeout(closeTimerRef.current);
				closeTimerRef.current = null;
			}
		},
		[],
	);

	const handlePointerEnter = (e: ReactPointerEvent<HTMLElement>) => {
		if (e.pointerType !== "mouse") return;
		if (Date.now() < suppressHoverUntilRef.current) return;
		clearCloseTimer();
		if (!open) {
			openedByHoverRef.current = true;
			setOpen(true);
		}
	};

	const handlePointerLeave = (e: ReactPointerEvent<HTMLElement>) => {
		if (e.pointerType !== "mouse") return;
		clearCloseTimer();
		closeTimerRef.current = setTimeout(() => {
			openedByHoverRef.current = false;
			setOpen(false);
		}, 120);
	};

	const handleOpenChange = (nextOpen: boolean) => {
		clearCloseTimer();
		if (!nextOpen && openedByHoverRef.current) {
			// Prevent hover-then-click flash-close double toggle.
			suppressHoverUntilRef.current = Date.now() + 300;
		}
		openedByHoverRef.current = false;
		setOpen(nextOpen);
	};

	return (
		<Popover open={open} onOpenChange={handleOpenChange}>
			<PopoverTrigger asChild>
				<button
					type="button"
					onPointerEnter={handlePointerEnter}
					onPointerLeave={handlePointerLeave}
					className={cn(
						"group flex min-h-[44px] w-full flex-col justify-center bg-[#0b0e14] px-3 py-2.5 text-left transition-colors hover:bg-white/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-venue-polymarket focus-visible:ring-inset",
						className,
					)}
				>
					<span className="flex items-center justify-between gap-1 font-mono text-[10px] text-slate-400 uppercase tracking-wider">
						<span className="truncate">{definition.label}</span>
						<Info
							className="size-3 shrink-0 text-slate-400 opacity-60 transition-opacity group-hover:opacity-100"
							aria-hidden="true"
						/>
					</span>
					{children}
				</button>
			</PopoverTrigger>
			<PopoverContent
				side="top"
				align="start"
				onPointerEnter={handlePointerEnter}
				onPointerLeave={handlePointerLeave}
				className="w-64 rounded-xl border border-white/10 bg-[#0f1520] p-3 text-slate-100 shadow-2xl"
			>
				<div className="flex items-baseline justify-between gap-2">
					<span className="font-semibold text-sm text-white">
						{definition.label}
					</span>
					<span className="font-mono text-[11px] text-slate-400">
						{definition.symbol} · {definition.unit}
					</span>
				</div>
				<p className="mt-1.5 text-slate-200 text-xs leading-relaxed">
					{definition.explanation}
				</p>
				<p className="mt-1.5 text-[11px] text-slate-400 leading-snug">
					<span className="font-medium text-slate-300">Updates:</span>{" "}
					{updatesWhenOverride ?? definition.updatesWhen}
				</p>
				<div className="mt-2 rounded-lg bg-white/[0.05] px-2.5 py-1.5 font-mono text-[11px] text-slate-300">
					{definition.formula}
				</div>
			</PopoverContent>
		</Popover>
	);
}
