// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_components/MakerActivityCard`
 * Purpose: Helps a human decide whether `poly.market-maker.two-sided` is
 *   quoting live or hitting errors/skips.
 * Scope: Client component. Read-only. Sources `/api/v1/poly/copy-trade/attempts`
 *   filtered to `poly.market-maker.two-sided` (with an optional Placed/Errors
 *   outcome filter, no legacy copy toggle).
 * Invariants:
 *   - FAILURES_ARE_THE_POINT (bug.5279) — never hide errors or skips.
 *   - SUCCINCT_COLUMNS — omits empty side/price/size columns unless populated.
 * @public
 */

"use client";

import type {
	PolyAccountRecentAttemptsQuery,
	PolyCopyTradeAttempt,
} from "@cogni/poly-node-contracts";
import { useQuery } from "@tanstack/react-query";
import { type ReactElement, useEffect, useState } from "react";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	ToggleGroup,
	ToggleGroupItem,
} from "@/components";
import { cn } from "@/shared/util/cn";
import { fetchCopyTradeAttempts } from "../_api/fetchCopyTradeAttempts";
import { summarizeLedgerError } from "./summarizeLedgerError";

const REFETCH_MS = 15_000;
const ROW_LIMIT = 20;
const MAKER_ID = "poly.market-maker.two-sided" as const;

type OutcomeFilter = PolyAccountRecentAttemptsQuery["outcome"];

function formatAttemptTime(iso: string): string {
	return new Date(iso).toLocaleString(undefined, {
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	});
}

function formatDecisionAge(seconds: number): string {
	if (seconds < 60) return "just now";
	if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ago`;
	if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h ago`;
	return `${Math.floor(seconds / 86_400)}d ${Math.floor((seconds % 86_400) / 3_600)}h ago`;
}

function attemptMarketLabel(row: PolyCopyTradeAttempt): string {
	const title = row.market_title?.trim();
	if (title && title !== "0" && title !== "1") return title;
	const conditionId = row.market_id?.replace(
		/^prediction-market:polymarket:/,
		"",
	);
	return conditionId ? `${conditionId.slice(0, 10)}…` : "—";
}

function outcomeLabel(row: PolyCopyTradeAttempt): string {
	if (row.decision.outcome === "placed") {
		return row.decision.reason === "quoted"
			? "Quoted"
			: `Placed${row.decision.reason ? ` · ${row.decision.reason}` : ""}`;
	}
	if (row.decision.outcome === "error") {
		return `Error${row.decision.reason ? ` · ${row.decision.reason}` : ""}`;
	}
	return `Skipped${row.decision.reason ? ` · ${row.decision.reason}` : ""}`;
}

function detailLabel(row: PolyCopyTradeAttempt): string {
	const parts: string[] = [];
	const quotes = row.intended.quotes;
	if (quotes && quotes.length > 0) {
		const quoteSummary = quotes
			.map(
				(q) =>
					`${q.outcome ?? q.side} @${q.limit_price.toFixed(3)} ×${q.shares}`,
			)
			.join(" · ");
		parts.push(
			row.intended.size_usdc !== null
				? `${quoteSummary} ($${row.intended.size_usdc.toFixed(2)})`
				: quoteSummary,
		);
	} else {
		if (row.intended.side) parts.push(row.intended.side);
		if (row.intended.limit_price !== null) {
			parts.push(`@${row.intended.limit_price.toFixed(3)}`);
		}
		if (row.intended.size_usdc !== null) {
			parts.push(`$${row.intended.size_usdc.toFixed(2)}`);
		}
	}
	if (row.intended.cancel_count && row.intended.cancel_count > 0) {
		parts.push(`cancel ×${row.intended.cancel_count}`);
	}
	if ((!quotes || quotes.length === 0) && row.intended.detail) {
		parts.push(row.intended.detail);
	}
	if (row.executed.availability === "observed") {
		const sizeSuffix =
			row.executed.filled_size_usdc !== null
				? ` $${row.executed.filled_size_usdc.toFixed(2)}`
				: "";
		const err = row.executed.terminal_reason
			? ` · ${summarizeLedgerError(row.executed.terminal_reason)}`
			: "";
		parts.push(`${row.executed.status}${sizeSuffix}${err}`);
	} else if (row.executed.availability === "ledger_row_missing") {
		parts.push("ledger missing");
	}
	return parts.length > 0 ? parts.join(" · ") : "—";
}

export function MakerActivityCard(): ReactElement {
	const [outcome, setOutcome] = useState<OutcomeFilter>("all");

	useEffect(() => {
		const param = new URLSearchParams(window.location.search).get("maker");
		if (param === "placed" || param === "error" || param === "all") {
			setOutcome(param);
		}
	}, []);

	function handleOutcomeChange(value: string) {
		if (value !== "all" && value !== "placed" && value !== "error") {
			return;
		}
		setOutcome(value);
		const url = new URL(window.location.href);
		if (value === "all") url.searchParams.delete("maker");
		else url.searchParams.set("maker", value);
		window.history.replaceState(null, "", url.toString());
	}
	const { data, isLoading, isError, error } = useQuery({
		queryKey: ["poly-maker-activity", outcome, ROW_LIMIT],
		queryFn: () =>
			fetchCopyTradeAttempts({
				limit: ROW_LIMIT,
				algorithm_id: MAKER_ID,
				outcome,
			}),
		refetchInterval: REFETCH_MS,
	});

	const rows = data?.attempts ?? [];
	const freshness = data?.freshness;
	const errorCount = rows.filter(
		(r) =>
			r.decision.outcome === "error" ||
			(r.executed.availability === "observed" && r.executed.status === "error"),
	).length;

	return (
		<Card>
			<CardHeader className="flex flex-col gap-2 px-5 py-3 sm:flex-row sm:items-center sm:justify-between">
				<div className="flex flex-wrap items-center gap-3">
					<CardTitle className="font-semibold text-muted-foreground text-xs uppercase tracking-wider">
						Maker Activity
					</CardTitle>
					{errorCount > 0 ? (
						<span className="font-medium text-destructive text-xs">
							{errorCount} errored
						</span>
					) : null}
					{rows.length > 0 && freshness?.most_recent_attempt_at ? (
						<span
							className={cn(
								"text-xs",
								freshness.status === "stale"
									? "text-destructive"
									: "text-muted-foreground",
							)}
						>
							{freshness.status === "stale" ? "Stale · " : ""}
							{freshness.staleness_seconds !== null
								? formatDecisionAge(freshness.staleness_seconds)
								: formatAttemptTime(freshness.most_recent_attempt_at)}
						</span>
					) : null}
				</div>
				<ToggleGroup
					type="single"
					size="sm"
					value={outcome}
					onValueChange={handleOutcomeChange}
					className="rounded-lg border"
					aria-label="Filter maker decisions"
				>
					<ToggleGroupItem value="all" className="px-2.5 text-xs">
						All
					</ToggleGroupItem>
					<ToggleGroupItem value="placed" className="px-2.5 text-xs">
						Quoted
					</ToggleGroupItem>
					<ToggleGroupItem value="error" className="px-2.5 text-xs">
						Errors
					</ToggleGroupItem>
				</ToggleGroup>
			</CardHeader>
			<CardContent className="p-0">
				{isError && rows.length > 0 ? (
					<p role="alert" className="px-5 pb-3 text-destructive text-sm">
						{error instanceof Error ? error.message : "Refresh failed."}
					</p>
				) : null}
				{isLoading ? (
					<div className="animate-pulse space-y-px px-5 pb-4">
						<div className="h-10 rounded bg-muted" />
						<div className="h-10 rounded bg-muted" />
					</div>
				) : isError && rows.length === 0 ? (
					<p role="alert" className="px-5 pb-4 text-destructive text-sm">
						{error instanceof Error
							? error.message
							: "Could not load maker activity."}
					</p>
				) : rows.length === 0 ? (
					<p className="px-5 pb-4 text-muted-foreground text-sm">
						No maker {outcome === "all" ? "decisions" : `${outcome} decisions`}{" "}
						yet.
					</p>
				) : (
					<div className="overflow-x-auto">
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Market</TableHead>
									<TableHead>Outcome</TableHead>
									<TableHead>Detail</TableHead>
									<TableHead>When</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{rows.map((r) => (
									<TableRow key={r.attempt_id}>
										<TableCell className="max-w-44 truncate text-sm sm:max-w-80">
											<span>{attemptMarketLabel(r)}</span>
											{r.outcome_label ? (
												<span className="ml-2 text-muted-foreground text-xs">
													{r.outcome_label}
												</span>
											) : null}
										</TableCell>
										<TableCell
											className={cn(
												"whitespace-nowrap text-sm",
												r.decision.outcome === "placed"
													? "text-success"
													: r.decision.outcome === "error"
														? "font-medium text-destructive"
														: "text-muted-foreground",
											)}
										>
											{outcomeLabel(r)}
										</TableCell>
										<TableCell className="max-w-60 truncate font-mono text-muted-foreground text-xs sm:max-w-80">
											{detailLabel(r)}
										</TableCell>
										<TableCell className="whitespace-nowrap text-muted-foreground text-xs">
											<time dateTime={r.decided_at} suppressHydrationWarning>
												{formatAttemptTime(r.decided_at)}
											</time>
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					</div>
				)}
			</CardContent>
		</Card>
	);
}
