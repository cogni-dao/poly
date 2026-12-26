// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/VolatilityScannerTable`
 * Purpose: Sortable full scanner table for impending volatility radar markets.
 * Scope: Presentational. `MOBILE_FIRST` compliant: below `sm` keeps identity
 *   (+ compact probability/class) and one decision metric (`Eff. σ`), hiding
 *   secondary columns with CSS defaults (`CLS <= 0.1`).
 * Side-effects: none
 * @public
 */

"use client";

import type {
	PolyVolatilityMarket,
	PredictionVenueQuoteEnvelope,
} from "@cogni/poly-node-contracts";
import { ArrowDownWideNarrow, ArrowUpRight } from "lucide-react";
import { memo, type ReactElement, useMemo, useState } from "react";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components";
import {
	buildJurisdictionVenueLinks,
	type SiteJurisdiction,
} from "@/shared/geo/venue-links";
import { cn } from "@/shared/util/cn";
import type { LiveMarketQuote } from "../hooks/usePolymarketLiveFeed";
import { AnimatedNumber } from "./AnimatedNumber";
import {
	formatClassBadge,
	formatCompactUsd,
	formatDisplayClock,
	formatDisplayScore,
	formatHumanMarketTitle,
	formatPct,
	formatShortMarketType,
	formatTau,
	isEsportsMarket,
	regimeBadgeStyle,
} from "./format";
import { KalshiLogo } from "./VenueLogos";

export type VolatilitySortKey =
	| "score"
	| "impendingGamma"
	| "oscillationBv"
	| "jumpShare"
	| "tau"
	| "volume";

export interface VolatilityScannerTableProps {
	readonly markets: readonly PolyVolatilityMarket[];
	readonly heroConditionId: string | null;
	readonly nowMs: number;
	readonly effectiveJurisdiction?: SiteJurisdiction;
	readonly quotesByConditionId?: Readonly<Record<string, LiveMarketQuote>>;
	readonly kalshiEnvelopesByConditionId?:
		| Readonly<Record<string, PredictionVenueQuoteEnvelope>>
		| undefined;
	readonly onSelectMarket: (conditionId: string) => void;
}

const SORT_OPTIONS: readonly { key: VolatilitySortKey; label: string }[] = [
	{ key: "score", label: "Volatility" },
	{ key: "impendingGamma", label: "Crunch" },
	{ key: "oscillationBv", label: "Chop" },
	{ key: "jumpShare", label: "Spikes" },
	{ key: "tau", label: "Time Left" },
	{ key: "volume", label: "Volume" },
];

export const VolatilityScannerTable = memo(function VolatilityScannerTable({
	markets,
	heroConditionId,
	nowMs,
	effectiveJurisdiction = "global",
	quotesByConditionId,
	kalshiEnvelopesByConditionId,
	onSelectMarket,
}: VolatilityScannerTableProps): ReactElement {
	const [sortKey, setSortKey] = useState<VolatilitySortKey>("score");

	const sorted = useMemo(() => {
		const copy = [...markets];
		copy.sort((a, b) => {
			switch (sortKey) {
				case "score":
					return b.metrics.score - a.metrics.score;
				case "impendingGamma":
					return b.metrics.impendingGamma - a.metrics.impendingGamma;
				case "oscillationBv":
					return (
						(b.metrics.oscillationBv ?? -1) - (a.metrics.oscillationBv ?? -1)
					);
				case "jumpShare":
					return (b.metrics.jumpShare ?? -1) - (a.metrics.jumpShare ?? -1);
				case "tau":
					return (
						a.metrics.estimatedMinutesRemaining -
						b.metrics.estimatedMinutesRemaining
					);
				case "volume":
					return (b.volumeUsd ?? -1) - (a.volumeUsd ?? -1);
				default:
					return 0;
			}
		});
		return copy;
	}, [markets, sortKey]);

	return (
		<div className="overflow-hidden rounded-2xl border border-white/[0.07] bg-[#0b0e14] text-slate-100">
			<div className="flex flex-wrap items-center justify-between gap-2 border-white/[0.06] border-b px-4 py-3">
				<div className="flex items-center gap-2 font-semibold text-sm text-white">
					<ArrowDownWideNarrow
						className="size-4 text-sky-400"
						aria-hidden="true"
					/>
					<span>Live Scanner ({sorted.length})</span>
				</div>
				<div className="flex flex-wrap items-center gap-1.5">
					{SORT_OPTIONS.map((opt) => (
						<button
							key={opt.key}
							type="button"
							aria-pressed={sortKey === opt.key}
							onClick={() => setSortKey(opt.key)}
							className={cn(
								"rounded-full px-2.5 py-1 font-mono text-[11px] transition-colors",
								sortKey === opt.key
									? "bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40"
									: "bg-white/5 text-slate-400 hover:bg-white/10 hover:text-slate-200",
							)}
						>
							{opt.label}
						</button>
					))}
				</div>
			</div>

			<div className="overflow-x-auto">
				<Table className="w-full table-fixed">
					<TableHeader>
						<TableRow className="border-white/10 hover:bg-transparent">
							<TableHead className="text-slate-400 text-xs">Market</TableHead>
							<TableHead className="hidden w-16 text-right text-slate-400 text-xs sm:table-cell">
								Prob
							</TableHead>
							<TableHead className="hidden w-20 text-right text-slate-400 text-xs md:table-cell">
								Time Left
							</TableHead>
							<TableHead className="hidden w-20 text-right text-slate-400 text-xs md:table-cell">
								Crunch
							</TableHead>
							<TableHead className="hidden w-20 text-right text-slate-400 text-xs lg:table-cell">
								Chop
							</TableHead>
							<TableHead className="hidden w-20 text-right text-slate-400 text-xs lg:table-cell">
								Spikes
							</TableHead>
							<TableHead className="hidden w-24 text-right text-slate-400 text-xs lg:table-cell">
								Volume
							</TableHead>
							<TableHead className="w-24 text-right text-slate-400 text-xs">
								Volatility
							</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{sorted.map((market) => {
							const isHero = market.conditionId === heroConditionId;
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
							const kalshiEnv =
								kalshiEnvelopesByConditionId?.[market.conditionId] ??
								market.venues?.find((v) => v.venue === "kalshi");
							const hasExactKalshi =
								kalshiEnv !== undefined &&
								(kalshiEnv.status === "live" || kalshiEnv.status === "stale") &&
								kalshiEnv.attribution.isExactMarketUrl;
							const venueLinks = buildJurisdictionVenueLinks({
								jurisdiction: effectiveJurisdiction,
								eventSlug: market.eventSlug,
								marketSlug: market.marketSlug,
								polymarketUrl: market.polymarketUrl,
								polymarketUsUrl: market.polymarketUsUrl,
								kalshiUrl: kalshiEnv?.attribution.url,
							});
							return (
								<TableRow
									key={market.conditionId}
									tabIndex={0}
									data-selected={isHero}
									onClick={() => onSelectMarket(market.conditionId)}
									onKeyDown={(event) => {
										if (event.target !== event.currentTarget) return;
										if (event.key === "Enter" || event.key === " ") {
											event.preventDefault();
											onSelectMarket(market.conditionId);
										}
									}}
									className={cn(
										"cursor-pointer border-white/5 transition-colors",
										isHero
											? "bg-sky-500/10 hover:bg-sky-500/15"
											: "hover:bg-white/[0.04]",
									)}
								>
									<TableCell className="min-w-0 py-3">
										<div className="flex min-w-0 items-start gap-2">
											<span className="mt-0.5 shrink-0 font-mono text-slate-400 text-xs tabular-nums">
												{market.rank}
											</span>
											<div className="min-w-0 flex-1">
												<div className="flex flex-wrap items-center gap-1.5">
													<span className="rounded bg-white/[0.07] px-1.5 py-0.5 font-mono text-[10px] text-slate-300 uppercase">
														{formatClassBadge(market)}
													</span>
													<span className="rounded bg-sky-500/12 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
														{formatShortMarketType(market.marketType)}
													</span>
													<span
														className={cn(
															"rounded border px-1 py-0.5 font-mono text-[10px] uppercase",
															regimeBadgeStyle(market.metrics.regime),
														)}
													>
														{market.metrics.regime}
													</span>
													{displayScore ? (
														<span className="font-mono text-[11px] text-slate-300 tabular-nums">
															{[displayScore.primary, displayScore.secondary]
																.filter(Boolean)
																.join(" · ")}
														</span>
													) : clockLabel ? (
														<span className="font-mono text-[11px] text-slate-300 tabular-nums">
															{clockLabel}
														</span>
													) : null}
													{/* Folded onto identity cell on narrow mobile (<sm) */}
													<AnimatedNumber
														value={liveMid}
														format={formatPct}
														className={cn(
															"font-mono font-semibold text-[11px] sm:hidden",
															isHero ? "text-sky-300" : "text-venue-polymarket",
														)}
													/>
												</div>
												<div className="mt-1 flex min-w-0 items-start gap-1.5 sm:items-center">
													<div className="min-w-0 flex-1">
														<span className="block min-w-0 whitespace-normal break-words font-medium text-slate-100 text-sm sm:truncate sm:whitespace-nowrap">
															{humanTitle.title}
														</span>
														{humanTitle.subtitle ? (
															<span className="block truncate text-[11px] text-slate-400">
																{humanTitle.subtitle}
															</span>
														) : null}
													</div>
													<a
														href={venueLinks.polymarketUrl}
														target="_blank"
														rel="noopener noreferrer"
														onClick={(event) => event.stopPropagation()}
														aria-label={`Open ${market.question} on ${venueLinks.polymarketLabel}`}
														className="inline-flex size-6 shrink-0 items-center justify-center rounded text-slate-400 transition-colors hover:text-venue-polymarket focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-venue-polymarket"
													>
														<ArrowUpRight
															className="size-3.5"
															aria-hidden="true"
														/>
													</a>
													{hasExactKalshi && venueLinks.kalshiIsExact ? (
														<a
															href={venueLinks.kalshiUrl}
															target="_blank"
															rel="noopener noreferrer"
															onClick={(event) => event.stopPropagation()}
															aria-label={`Open ${market.question} on Kalshi`}
															className="inline-flex size-6 shrink-0 items-center justify-center rounded text-venue-kalshi/90 transition-colors hover:text-venue-kalshi focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-venue-kalshi"
														>
															<KalshiLogo className="size-3.5" />
														</a>
													) : null}
												</div>
											</div>
										</div>
									</TableCell>
									<TableCell
										className={cn(
											"hidden text-right font-mono font-semibold text-xs tabular-nums sm:table-cell",
											isHero ? "text-sky-300" : "text-venue-polymarket",
										)}
									>
										<AnimatedNumber value={liveMid} format={formatPct} />
									</TableCell>
									<TableCell className="hidden text-right font-mono text-slate-300 text-xs tabular-nums md:table-cell">
										{formatTau(
											market.metrics.estimatedMinutesRemaining,
											market.endDateIso,
											nowMs,
											market.marketClass,
										)}
									</TableCell>
									<TableCell className="hidden text-right font-mono text-slate-200 text-xs tabular-nums md:table-cell">
										{market.metrics.impendingGamma.toFixed(1)}
									</TableCell>
									<TableCell className="hidden text-right font-mono text-slate-300 text-xs tabular-nums lg:table-cell">
										{market.metrics.oscillationBv !== null
											? market.metrics.oscillationBv.toFixed(2)
											: "—"}
									</TableCell>
									<TableCell className="hidden text-right font-mono text-slate-300 text-xs tabular-nums lg:table-cell">
										{market.metrics.jumpShare !== null
											? `${Math.round(market.metrics.jumpShare * 100)}%`
											: "—"}
									</TableCell>
									<TableCell className="hidden text-right font-mono text-slate-400 text-xs tabular-nums lg:table-cell">
										{formatCompactUsd(market.volumeUsd)}
									</TableCell>
									<TableCell className="text-right font-bold font-mono text-amber-300 text-sm tabular-nums">
										{market.metrics.score.toFixed(1)}
									</TableCell>
								</TableRow>
							);
						})}
					</TableBody>
				</Table>
			</div>
		</div>
	);
});
