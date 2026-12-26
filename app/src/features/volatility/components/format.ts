// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/components/format`
 * Purpose: Pure display formatters for Maximum Volatility Radar UI.
 * Side-effects: none
 * @internal
 */

import type { PolyVolatilityMarket } from "@cogni/poly-node-contracts";

export function formatPct(prob: number): string {
	const pct = Math.round(prob * 100);
	return `${pct}%`;
}

export function formatCents(prob: number): string {
	const cents = Math.round(prob * 100);
	return `${cents}¢`;
}

export function formatCompactUsd(value: number | null): string {
	if (value === null || !Number.isFinite(value)) return "—";
	if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
	if (value >= 1_000)
		return `$${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}K`;
	return `$${Math.round(value)}`;
}

export function formatTau(
	minutes: number,
	endDateIso: string | null,
	nowMs: number,
	marketClass?: PolyVolatilityMarket["marketClass"],
): string {
	// Live sports `endDateIso` from Gamma reflects start time, not resolution time.
	if (endDateIso && marketClass !== "sports_esports") {
		const endMs = Date.parse(endDateIso);
		if (
			Number.isFinite(endMs) &&
			endMs > nowMs &&
			minutes <= 240 &&
			endMs - nowMs <= 4 * 3_600_000
		) {
			const diffSec = Math.max(0, Math.floor((endMs - nowMs) / 1_000));
			const h = Math.floor(diffSec / 3_600);
			const m = Math.floor((diffSec % 3_600) / 60);
			const s = diffSec % 60;
			if (h > 0) return `${h}h ${m}m`;
			return `${m}:${String(s).padStart(2, "0")}`;
		}
	}
	if (!Number.isFinite(minutes)) return "—";
	if (minutes <= 0) return "<1m";
	if (minutes >= 60) {
		const roundedMinutes = Math.round(minutes);
		const h = Math.floor(roundedMinutes / 60);
		const m = roundedMinutes % 60;
		return `${h}h ${m}m`;
	}
	return `${minutes.toFixed(minutes < 10 ? 1 : 0)}m`;
}

export function formatMarketType(marketType: string): string {
	switch (marketType) {
		case "updown_5m":
			return "5m Up/Down";
		case "updown_15m":
			return "15m Up/Down";
		case "updown_1h":
			return "1h Up/Down";
		case "updown_4h":
			return "4h Up/Down";
		case "crypto_strike":
			return "Price Target";
		case "moneyline":
			return "Moneyline";
		case "spreads":
			return "Spread";
		case "totals":
			return "Total";
		default:
			return marketType.replace(/_/g, " ");
	}
}

export function formatShortMarketType(marketType: string): string {
	switch (marketType) {
		case "moneyline":
			return "ML";
		case "spreads":
			return "Spread";
		case "totals":
			return "Total";
		case "updown_5m":
			return "5m";
		case "updown_15m":
			return "15m";
		case "updown_1h":
			return "1h";
		case "updown_4h":
			return "4h";
		case "crypto_strike":
			return "Strike";
		default:
			return marketType.replace(/_/g, " ");
	}
}

export function formatLiveClock(
	period: string | null,
	clock?: string | null,
): string | null {
	const p = period?.trim() ?? "";
	const c = clock?.trim() ?? "";
	if (p && c) return `${p} · ${c}`;
	if (p) return p;
	if (c) return c;
	return null;
}

export function formatClassBadge(market: PolyVolatilityMarket): string {
	return market.sportOrAsset.toUpperCase();
}

export function regimeBadgeStyle(
	regime: PolyVolatilityMarket["metrics"]["regime"],
): string {
	switch (regime) {
		case "chop":
			return "border-sky-500/40 bg-sky-500/15 text-sky-300";
		case "jump":
			return "border-amber-500/40 bg-amber-500/15 text-amber-300";
		case "balanced":
			return "border-emerald-500/40 bg-emerald-500/15 text-emerald-300";
		case "quiet":
			return "border-slate-500/40 bg-slate-500/15 text-slate-300";
	}
}

export function shortOutcomeLabel(label: string, max = 10): string {
	const clean = label.trim();
	return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}
