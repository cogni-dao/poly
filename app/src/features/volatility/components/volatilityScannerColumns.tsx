// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/volatilityScannerColumns`
 * Purpose: TanStack column definitions powering the `/volatility` scanner
 *   inside the shared `MarketDataGrid` (replacing bespoke `VolatilityScannerTable`).
 * Scope: Pure column factory. `MOBILE_FIRST` compliant: below `sm` keeps
 *   identity (with inline prob + regime/score) and Volatility score.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   https://poly.cognidao.org/knowledge/dashboard-market-trace-design,
 *   work/items/task.1791071385
 * @public
 */

"use client";

import type {
	PolyVolatilityMarket,
	PredictionVenueQuoteEnvelope,
} from "@cogni/poly-node-contracts";
import { type ColumnDef, createColumnHelper } from "@tanstack/react-table";
import { ArrowUpRight } from "lucide-react";
import { DataGridColumnHeader } from "@/components/reui/data-grid/data-grid-column-header";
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

export interface VolatilityScannerMeta {
	readonly nowMs: number;
	readonly heroConditionId: string | null;
	readonly effectiveJurisdiction: SiteJurisdiction;
	readonly quotesByConditionId?:
		| Readonly<Record<string, LiveMarketQuote>>
		| undefined;
	readonly kalshiEnvelopesByConditionId?:
		| Readonly<Record<string, PredictionVenueQuoteEnvelope>>
		| undefined;
}

const col = createColumnHelper<PolyVolatilityMarket>();

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous TanStack column array
export type VolatilityScannerColumn = ColumnDef<PolyVolatilityMarket, any>;

export function makeVolatilityScannerColumns(): VolatilityScannerColumn[] {
	return [
		col.accessor((row) => row.question, {
			id: "market",
			header: ({ column }) => (
				<DataGridColumnHeader column={column} title="Market" />
			),
			minSize: 220,
			meta: {
				headerTitle: "Market",
				cellClassName: "min-w-0 py-2.5",
			},
			cell: ({ row, table }) => {
				const market = row.original;
				const meta = table.options.meta as VolatilityScannerMeta;
				const isHero = market.conditionId === meta.heroConditionId;
				const liveMid =
					meta.quotesByConditionId?.[market.conditionId]?.mid ?? market.mid;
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
					meta.kalshiEnvelopesByConditionId?.[market.conditionId] ??
					market.venues?.find((v) => v.venue === "kalshi");
				const hasExactKalshi =
					kalshiEnv !== undefined &&
					(kalshiEnv.status === "live" || kalshiEnv.status === "stale") &&
					kalshiEnv.attribution.isExactMarketUrl;
				const venueLinks = buildJurisdictionVenueLinks({
					jurisdiction: meta.effectiveJurisdiction,
					eventSlug: market.eventSlug,
					marketSlug: market.marketSlug,
					polymarketUrl: market.polymarketUrl,
					polymarketUsUrl: market.polymarketUsUrl,
					kalshiUrl: kalshiEnv?.attribution.url,
				});
				return (
					<div className="flex min-w-0 items-start gap-2">
						<span className="mt-0.5 shrink-0 font-mono text-slate-500 text-xs tabular-nums">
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
								<AnimatedNumber
									value={liveMid}
									format={formatPct}
									className={cn(
										"font-mono font-semibold text-[11px] sm:hidden",
										isHero ? "text-sky-300" : "text-venue-polymarket",
									)}
								/>
							</div>
							<div className="mt-1 flex min-w-0 items-start gap-1 sm:items-center">
								<div className="min-w-0 flex-1">
									<button
										type="button"
										className="block w-full min-w-0 cursor-pointer rounded-sm text-left whitespace-normal break-words font-medium text-slate-100 text-sm hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 sm:truncate sm:whitespace-nowrap"
									>
										{humanTitle.title}
									</button>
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
									className="inline-flex size-6 shrink-0 items-center justify-center rounded text-slate-500 transition-colors hover:text-venue-polymarket focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-venue-polymarket"
								>
									<ArrowUpRight className="size-3.5" aria-hidden="true" />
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
				);
			},
		}),
		col.accessor((row) => row.mid, {
			id: "prob",
			size: 86,
			header: ({ column }) => (
				<div className="flex w-full justify-end">
					<DataGridColumnHeader column={column} title="Prob" />
				</div>
			),
			meta: {
				headerTitle: "Prob",
				headerClassName: "hidden text-right sm:table-cell",
				cellClassName: "hidden text-right sm:table-cell",
			},
			cell: ({ row, table }) => {
				const meta = table.options.meta as VolatilityScannerMeta;
				const isHero = row.original.conditionId === meta.heroConditionId;
				const liveMid =
					meta.quotesByConditionId?.[row.original.conditionId]?.mid ??
					row.original.mid;
				return (
					<AnimatedNumber
						value={liveMid}
						format={formatPct}
						className={cn(
							"justify-end font-mono font-semibold text-xs tabular-nums",
							isHero ? "text-sky-300" : "text-venue-polymarket",
						)}
					/>
				);
			},
		}),
		col.accessor((row) => row.metrics.estimatedMinutesRemaining, {
			id: "tau",
			size: 76,
			header: ({ column }) => (
				<div className="flex w-full justify-end">
					<DataGridColumnHeader column={column} title="Left" />
				</div>
			),
			meta: {
				headerTitle: "Time Left",
				headerClassName: "hidden text-right md:table-cell",
				cellClassName:
					"hidden text-right font-mono text-slate-300 text-xs tabular-nums md:table-cell",
			},
			cell: ({ row, table }) => {
				const meta = table.options.meta as VolatilityScannerMeta;
				return formatTau(
					row.original.metrics.estimatedMinutesRemaining,
					row.original.endDateIso,
					meta.nowMs,
					row.original.marketClass,
				);
			},
		}),
		col.accessor((row) => row.metrics.impendingGamma, {
			id: "impendingGamma",
			size: 78,
			header: ({ column }) => (
				<div className="flex w-full justify-end">
					<DataGridColumnHeader column={column} title="Crunch" />
				</div>
			),
			meta: {
				headerTitle: "Crunch",
				headerClassName: "hidden text-right md:table-cell",
				cellClassName:
					"hidden text-right font-mono text-slate-200 text-xs tabular-nums md:table-cell",
			},
			cell: ({ getValue }) => Number(getValue()).toFixed(1),
		}),
		col.accessor((row) => row.metrics.oscillationBv ?? undefined, {
			id: "oscillationBv",
			sortUndefined: "last",
			size: 72,
			header: ({ column }) => (
				<div className="flex w-full justify-end">
					<DataGridColumnHeader column={column} title="Chop" />
				</div>
			),
			meta: {
				headerTitle: "Chop",
				headerClassName: "hidden text-right lg:table-cell",
				cellClassName:
					"hidden text-right font-mono text-slate-300 text-xs tabular-nums lg:table-cell",
			},
			cell: ({ row }) =>
				row.original.metrics.oscillationBv !== null
					? row.original.metrics.oscillationBv.toFixed(2)
					: "—",
		}),
		col.accessor((row) => row.metrics.jumpShare ?? undefined, {
			id: "jumpShare",
			sortUndefined: "last",
			size: 74,
			header: ({ column }) => (
				<div className="flex w-full justify-end">
					<DataGridColumnHeader column={column} title="Spikes" />
				</div>
			),
			meta: {
				headerTitle: "Spikes",
				headerClassName: "hidden text-right lg:table-cell",
				cellClassName:
					"hidden text-right font-mono text-slate-300 text-xs tabular-nums lg:table-cell",
			},
			cell: ({ row }) =>
				row.original.metrics.jumpShare !== null
					? `${Math.round(row.original.metrics.jumpShare * 100)}%`
					: "—",
		}),
		col.accessor((row) => row.volumeUsd ?? undefined, {
			id: "volume",
			sortUndefined: "last",
			size: 88,
			header: ({ column }) => (
				<div className="flex w-full justify-end">
					<DataGridColumnHeader column={column} title="Vol" />
				</div>
			),
			meta: {
				headerTitle: "Volume",
				headerClassName: "hidden text-right lg:table-cell",
				cellClassName:
					"hidden text-right font-mono text-slate-400 text-xs tabular-nums lg:table-cell",
			},
			cell: ({ row }) => formatCompactUsd(row.original.volumeUsd),
		}),
		col.accessor((row) => row.metrics.score, {
			id: "score",
			size: 92,
			header: ({ column }) => (
				<div className="flex w-full justify-end">
					<DataGridColumnHeader column={column} title="Score" />
				</div>
			),
			meta: {
				headerTitle: "Volatility",
				headerClassName: "text-right",
				cellClassName:
					"text-right font-bold font-mono text-amber-300 text-sm tabular-nums",
			},
			cell: ({ getValue }) => Number(getValue()).toFixed(1),
		}),
	];
}
