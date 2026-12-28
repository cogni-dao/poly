// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/VolatilityMethodologyFooter`
 * Purpose: Bottom-of-page methodology, live admission-filter citations, and
 *   Knowledge Hub atom links defining the standard textbook quantities
 *   (`Eff. σ`, `Pin γ`, `BPV σ`, `Jump %`, `Est. τ`, `Regime`).
 * Scope: Presentational only. Renders inline definitions so logged-out visitors
 *   understand every metric even when `/knowledge/*` requires hub sign-in.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-roadmap,
 *   https://poly.cognidao.org/knowledge/maximum-volatility-radar
 * @public
 */

"use client";

import type { PolyVolatilityAdmissionThresholds } from "@cogni/poly-node-contracts";
import { ArrowUpRight, BookOpen } from "lucide-react";
import { memo, type ReactElement } from "react";
import { formatCompactUsd } from "./format";
import { METRIC_DEFINITIONS } from "./VolatilityMetricTile";

export interface VolatilityMethodologyFooterProps {
	readonly selectorVersion: string;
	readonly admissionThresholds?: PolyVolatilityAdmissionThresholds | undefined;
}

const QUANT_DEFINITIONS: readonly {
	readonly term: string;
	readonly symbol: string;
	readonly unit: string;
	readonly summary: string;
}[] = [
	{
		term: METRIC_DEFINITIONS.volatility.label,
		symbol: METRIC_DEFINITIONS.volatility.symbol,
		unit: METRIC_DEFINITIONS.volatility.unit,
		summary:
			"Liquidity- and bipower-oscillation-weighted effective short-horizon volatility score used as the default ranker.",
	},
	{
		term: METRIC_DEFINITIONS.crunch.label,
		symbol: METRIC_DEFINITIONS.crunch.symbol,
		unit: METRIC_DEFINITIONS.crunch.unit,
		summary:
			"Forward-looking binary martingale pin pressure 100·√(p(1−p)/τ_eff), peaking at 50% odds near expiry.",
	},
	{
		term: METRIC_DEFINITIONS.chop.label,
		symbol: METRIC_DEFINITIONS.chop.symbol,
		unit: METRIC_DEFINITIONS.chop.unit,
		summary:
			"10-minute Barndorff-Nielsen–Shephard bipower variation √(BV/W), measuring sustained two-way oscillation rather than single jumps.",
	},
	{
		term: METRIC_DEFINITIONS.spikes.label,
		symbol: METRIC_DEFINITIONS.spikes.symbol,
		unit: METRIC_DEFINITIONS.spikes.unit,
		summary:
			"Fraction of realized variance driven by discrete shocks: (RV − BV) / RV. Separates score jumps from continuous chop.",
	},
	{
		term: METRIC_DEFINITIONS.timeLeft.label,
		symbol: METRIC_DEFINITIONS.timeLeft.symbol,
		unit: METRIC_DEFINITIONS.timeLeft.unit,
		summary:
			"Estimated wall-clock time to resolution from live Gamma remaining-period clocks (sports) or exact endDate (short crypto).",
	},
	{
		term: METRIC_DEFINITIONS.mood.label,
		symbol: METRIC_DEFINITIONS.mood.symbol,
		unit: METRIC_DEFINITIONS.mood.unit,
		summary:
			"Classified as chop (sustained oscillation), jump (shock-dominated), balanced, or quiet (below oscillation floor / warming).",
	},
];

const HUB_ATOMS: readonly {
	readonly slug: string;
	readonly title: string;
	readonly description: string;
}[] = [
	{
		slug: "maximum-volatility-roadmap",
		title: "Maximum Volatility Roadmap",
		description: "P1–P6 delivery phases, exit criteria, and kill gates.",
	},
	{
		slug: "maximum-volatility-radar",
		title: "Maximum Volatility Radar",
		description: "Architecture, selector contract, and live-data boundaries.",
	},
	{
		slug: "prediction-market-mm-principles",
		title: "Prediction-Market MM Principles",
		description: "Why binary pin risk and continuous chop drive maker edge.",
	},
	{
		slug: "quant-mm-research-canon",
		title: "Quant MM Research Canon",
		description:
			"Textbook bipower variation, jump-diffusion, and binary gamma.",
	},
	{
		slug: "market-selector-contract",
		title: "Market Selector Contract",
		description: "Frozen append-only versioning and ABSENT_IS_OLD invariants.",
	},
	{
		slug: "poly-copy-data-sources",
		title: "Poly Market Data Sources",
		description: "Gamma, Data-API v2 history, and CLOB WebSocket ground truth.",
	},
];

export const VolatilityMethodologyFooter = memo(
	function VolatilityMethodologyFooter({
		selectorVersion,
		admissionThresholds,
	}: VolatilityMethodologyFooterProps): ReactElement {
		return (
			<footer className="mt-2 space-y-2">
				<details className="group rounded-xl border border-white/[0.07] bg-[#0b0e14] text-slate-300">
					<summary
						id="vol-methodology-heading"
						className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-2.5 text-xs hover:text-white"
					>
						<span className="flex items-center gap-2 font-medium text-slate-300 group-open:text-white">
							<BookOpen className="size-3.5 text-sky-400" aria-hidden="true" />
							<span>Methodology</span>
						</span>
						<span className="font-mono text-[11px] text-slate-500">
							{selectorVersion}
						</span>
					</summary>
					<div className="border-white/[0.06] border-t px-4 pt-3.5 pb-4 sm:px-5">
						<dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
							{QUANT_DEFINITIONS.map((item) => (
								<div key={item.term} className="space-y-0.5">
									<dt className="flex items-baseline gap-2 font-mono text-xs">
										<span className="font-semibold text-sky-300">
											{item.term}
										</span>
										<span className="text-[10px] text-slate-400">
											{item.symbol} · {item.unit}
										</span>
									</dt>
									<dd className="text-slate-400 text-xs leading-relaxed">
										{item.summary}
									</dd>
								</div>
							))}
						</dl>

						{admissionThresholds ? (
							<div className="mt-4 flex flex-wrap gap-x-4 gap-y-1.5 rounded-xl bg-white/[0.03] px-3.5 py-2.5 font-mono text-[11px] text-slate-400 tabular-nums">
								<span className="text-slate-300">Filters:</span>
								<span>
									Sports ≥{" "}
									{formatCompactUsd(
										admissionThresholds.minLiquidityByClass.sports_esports,
									)}{" "}
									/{" "}
									{formatCompactUsd(
										admissionThresholds.minVolumeByClass.sports_esports,
									)}
								</span>
								<span>
									Crypto ≥{" "}
									{formatCompactUsd(
										admissionThresholds.minLiquidityByClass.crypto_short,
									)}{" "}
									/{" "}
									{formatCompactUsd(
										admissionThresholds.minVolumeByClass.crypto_short,
									)}
								</span>
								<span>Spread ≤ {admissionThresholds.maxSpreadCents}¢</span>
								<span>
									Mid {Math.round(admissionThresholds.minMid * 100)}–
									{Math.round(admissionThresholds.maxMid * 100)}%
								</span>
								<span>Hold {admissionThresholds.climaxHoldSec}s</span>
								<span>
									{admissionThresholds.dedupeMode === "event_and_type"
										? "event + type"
										: "1 / event"}
								</span>
							</div>
						) : null}

						<div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
							{HUB_ATOMS.map((atom) => (
								<a
									key={atom.slug}
									href={`/knowledge/${atom.slug}`}
									className="group/link flex items-start justify-between gap-2 rounded-xl bg-white/[0.025] px-3 py-2 transition-colors hover:bg-white/[0.06]"
								>
									<div className="min-w-0">
										<div className="truncate font-medium text-slate-200 text-xs group-hover/link:text-sky-300">
											{atom.title}
										</div>
										<div className="mt-0.5 line-clamp-1 text-[11px] text-slate-400">
											{atom.description}
										</div>
									</div>
									<ArrowUpRight
										className="mt-0.5 size-3.5 shrink-0 text-slate-400 group-hover/link:text-sky-300"
										aria-hidden="true"
									/>
								</a>
							))}
						</div>
					</div>
				</details>
				<p className="px-1 text-[11px] text-slate-500">
					GeoLite2 data by{" "}
					<a
						href="https://www.maxmind.com"
						target="_blank"
						rel="noopener noreferrer"
						className="underline decoration-slate-600 underline-offset-2 hover:text-slate-300"
					>
						MaxMind
					</a>
					.
				</p>
			</footer>
		);
	},
);
