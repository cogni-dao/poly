// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/RunnerUpStrip`
 * Purpose: Compact #2–#5 live runner-up queue allowing one-click pinning into
 *   the Hero Spotlight and showing challenger swap progress.
 * Side-effects: none
 * @public
 */

"use client";

import type {
	PolyVolatilityChallenger,
	PolyVolatilityMarket,
} from "@cogni/poly-node-contracts";
import { Pin } from "lucide-react";
import { memo, type ReactElement } from "react";
import { cn } from "@/shared/util/cn";
import type { LiveMarketQuote } from "../hooks/usePolymarketLiveFeed";
import { AnimatedNumber } from "./AnimatedNumber";
import {
	formatClassBadge,
	formatDisplayClock,
	formatDisplayScore,
	formatHumanMarketTitle,
	formatPct,
	formatShortMarketType,
	formatTau,
	isEsportsMarket,
	regimeBadgeStyle,
} from "./format";

export interface RunnerUpStripProps {
	readonly markets: readonly PolyVolatilityMarket[];
	readonly heroConditionId: string | null;
	readonly pinnedConditionId: string | null;
	readonly challenger: PolyVolatilityChallenger | null;
	readonly nowMs: number;
	readonly quotesByConditionId?: Readonly<Record<string, LiveMarketQuote>>;
	readonly onSelectMarket: (conditionId: string) => void;
}

export const RunnerUpStrip = memo(function RunnerUpStrip({
	markets,
	heroConditionId,
	pinnedConditionId,
	challenger,
	nowMs,
	quotesByConditionId,
	onSelectMarket,
}: RunnerUpStripProps): ReactElement | null {
	if (markets.length === 0) return null;

	return (
		<aside
			aria-label="Top runner-up markets"
			className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-1"
		>
			{markets.map((market) => {
				const isHero = market.conditionId === heroConditionId;
				const isPinned = market.conditionId === pinnedConditionId;
				const isChallenger = challenger?.conditionId === market.conditionId;
				const liveMid =
					quotesByConditionId?.[market.conditionId]?.mid ?? market.mid;
				const esports = isEsportsMarket(market.sportOrAsset);
				const displayScore = formatDisplayScore(
					market.score,
					market.period,
					market.clock,
					esports,
				);
				const clockLabel = formatDisplayClock(
					market.period,
					market.clock,
					esports,
				);
				const humanTitle = formatHumanMarketTitle(
					market.question,
					market.sportOrAsset,
				);
				const progressPct =
					isChallenger && challenger
						? Math.min(
								100,
								(challenger.heldSeconds / challenger.requiredSeconds) * 100,
							)
						: 0;

				return (
					<button
						key={market.conditionId}
						type="button"
						onClick={() => onSelectMarket(market.conditionId)}
						className={cn(
							"group relative flex w-full flex-col gap-2 overflow-hidden rounded-xl border p-3 text-left transition-colors",
							isHero
								? "border-sky-400/50 bg-[#101826] text-white"
								: "border-white/[0.07] bg-[#0b0e14] text-slate-200 hover:border-white/20 hover:bg-[#0f1520]",
						)}
					>
						<div className="flex items-center justify-between gap-2">
							<div className="flex flex-wrap items-center gap-1.5">
								<span className="font-mono font-semibold text-amber-300 text-xs tabular-nums">
									#{market.rank}
								</span>
								<span className="rounded bg-white/[0.07] px-1.5 py-0.5 font-mono text-[10px] text-slate-300 uppercase">
									{formatClassBadge(market)}
								</span>
								<span className="rounded bg-sky-500/12 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
									{formatShortMarketType(market.marketType)}
								</span>
								{market.phase === "climax_hold" ? (
									<span className="rounded bg-rose-500/20 px-1.5 py-0.5 font-mono text-[10px] text-rose-300">
										CLIMAX
									</span>
								) : null}
							</div>
							<span className="inline-flex items-center gap-1 font-mono text-[11px] text-slate-400 group-hover:text-sky-300">
								{isPinned ? (
									<>
										<Pin className="size-3 text-sky-400" aria-hidden="true" />
										Pinned
									</>
								) : (
									"Focus"
								)}
							</span>
						</div>

						<div className="min-w-0">
							<div className="line-clamp-2 font-medium text-slate-100 text-sm leading-snug">
								{humanTitle.title}
							</div>
							{humanTitle.subtitle ? (
								<div className="mt-0.5 truncate text-[11px] text-slate-400">
									{humanTitle.subtitle}
								</div>
							) : null}
						</div>

						<div className="flex items-center justify-between gap-2 font-mono text-xs tabular-nums">
							<div className="flex items-center gap-2">
								<AnimatedNumber
									value={liveMid}
									format={formatPct}
									className="font-bold text-venue-polymarket"
								/>
								<span className="text-slate-400">
									{displayScore?.primary ??
										clockLabel ??
										formatTau(
											market.metrics.estimatedMinutesRemaining,
											market.endDateIso,
											nowMs,
											market.marketClass,
										)}
								</span>
							</div>
							<div className="flex items-center gap-1.5">
								<span
									className={cn(
										"rounded border px-1 py-0.5 text-[10px] uppercase",
										regimeBadgeStyle(market.metrics.regime),
									)}
								>
									{market.metrics.regime}
								</span>
								<span
									className="font-semibold text-amber-300"
									title="Volatility (Eff. σ ¢/√min)"
								>
									<span className="sr-only">Volatility </span>
									{market.metrics.score.toFixed(1)}
								</span>
							</div>
						</div>

						{isChallenger && challenger ? (
							<div className="mt-0.5">
								<div className="mb-1 flex justify-between font-mono text-[10px] text-sky-300">
									<span>+{challenger.leadPct.toFixed(1)}% vs #1</span>
									<span>{Math.round(progressPct)}%</span>
								</div>
								<div className="h-1 w-full overflow-hidden rounded-full bg-white/10">
									<div
										className="h-full bg-sky-400 transition-all"
										style={{ width: `${progressPct}%` }}
									/>
								</div>
							</div>
						) : null}
					</button>
				);
			})}
		</aside>
	);
});
