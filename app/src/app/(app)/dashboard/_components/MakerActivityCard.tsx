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
import {
	accountAlgorithmsQueryOptions,
	getAlgorithmsClockOffsetMs,
} from "../_api/fetchAccountAlgorithms";
import { fetchCopyTradeAttempts } from "../_api/fetchCopyTradeAttempts";
import { useDashboardPrincipal } from "../_hooks/useDashboardPrincipal";
import {
	algorithmFocusLabel,
	resolveFocusedAlgorithmId,
	useFocusedAlgorithm,
} from "../_hooks/useFocusedAlgorithm";
import { deriveAlgorithmState } from "./AlgorithmControlsPanel";
import { summarizeLedgerError } from "./summarizeLedgerError";

const REFETCH_MS = 15_000;
const ROW_LIMIT = 20;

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

function outcomeClass(row: PolyCopyTradeAttempt): string {
	return row.decision.outcome === "placed"
		? "text-success"
		: row.decision.outcome === "error"
			? "font-medium text-destructive"
			: "text-muted-foreground";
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

export function MakerActivityCard({
	principalId,
}: {
	principalId?: string;
} = {}): ReactElement {
	const contextPrincipalId = useDashboardPrincipal();
	const resolvedPrincipalId = principalId ?? contextPrincipalId;
	const { focusedAlgorithmId } = useFocusedAlgorithm();
	const [outcome, setOutcome] = useState<OutcomeFilter>("all");
	const [nowMs, setNowMs] = useState<number | null>(null);
	const [mountClientMs, setMountClientMs] = useState<number | null>(null);

	useEffect(() => {
		const mountedAt = Date.now();
		setMountClientMs(mountedAt);
		setNowMs(mountedAt);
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
	const algorithmsInventory = useQuery({
		...accountAlgorithmsQueryOptions(resolvedPrincipalId ?? "anonymous"),
		enabled: Boolean(resolvedPrincipalId),
	});
	const activeAlgorithmId = resolveFocusedAlgorithmId(
		algorithmsInventory.data?.algorithms,
		focusedAlgorithmId,
	);
	const { data, isLoading, isError, error } = useQuery({
		queryKey: ["poly-maker-activity", activeAlgorithmId, outcome, ROW_LIMIT],
		queryFn: () =>
			fetchCopyTradeAttempts({
				limit: ROW_LIMIT,
				algorithm_id: activeAlgorithmId,
				outcome,
			}),
		refetchInterval: REFETCH_MS,
	});
	const maker = algorithmsInventory.data?.algorithms.find(
		(item) => item.algorithmId === activeAlgorithmId,
	);
	const freshUntilMs = maker?.observation?.freshUntil
		? Date.parse(maker.observation.freshUntil)
		: Number.NaN;
	const inventoryData = algorithmsInventory.data;
	useEffect(() => {
		if (!Number.isFinite(freshUntilMs)) return;
		const now = Date.now();
		const offsetMs = getAlgorithmsClockOffsetMs(
			inventoryData,
			mountClientMs ?? now,
		);
		const remaining = freshUntilMs - (now + offsetMs);
		if (remaining <= 0) {
			setNowMs(now);
			return;
		}
		const timer = setTimeout(() => setNowMs(Date.now()), remaining + 250);
		return () => clearTimeout(timer);
	}, [freshUntilMs, inventoryData, mountClientMs]);

	const clockOffsetMs =
		nowMs === null
			? 0
			: getAlgorithmsClockOffsetMs(inventoryData, mountClientMs ?? nowMs);
	const effectiveNowMs =
		nowMs === null ? Number.NEGATIVE_INFINITY : nowMs + clockOffsetMs;
	const makerState = deriveAlgorithmState(maker, effectiveNowMs);

	const rows = data?.attempts ?? [];
	const freshness = data?.freshness;
	const ageLabel = freshness?.most_recent_attempt_at
		? freshness.staleness_seconds !== null
			? formatDecisionAge(freshness.staleness_seconds)
			: formatAttemptTime(freshness.most_recent_attempt_at)
		: null;
	const hasMakerRuntimeStatus = Boolean(
		resolvedPrincipalId && inventoryData && maker,
	);
	const makerIsHealthyActive =
		hasMakerRuntimeStatus && makerState.badgeLabel === "ENABLED";
	const makerIsStalled =
		hasMakerRuntimeStatus &&
		maker?.desiredEnabled === true &&
		(maker.observation?.availabilityReason != null ||
			makerState.badgeLabel !== "ENABLED");
	const freshnessLabel = (() => {
		if (makerIsStalled) {
			return {
				text: ageLabel
					? `Stalled · ${ageLabel}`
					: makerState.detail
						? `Stalled · ${makerState.detail}`
						: "Stalled",
				destructive: true,
			};
		}
		if (makerIsHealthyActive) {
			if (
				freshness?.status === "stale" ||
				freshness?.status === "never_attempted"
			) {
				return {
					text: ageLabel ? `Active · idle · ${ageLabel}` : "Active · idle",
					destructive: false,
				};
			}
			return ageLabel ? { text: ageLabel, destructive: false } : null;
		}
		if (hasMakerRuntimeStatus && maker?.desiredEnabled === false) {
			return rows.length > 0 && ageLabel
				? { text: ageLabel, destructive: false }
				: null;
		}
		if (rows.length > 0 && ageLabel) {
			return {
				text: `${freshness?.status === "stale" ? "Stale · " : ""}${ageLabel}`,
				destructive: freshness?.status === "stale",
			};
		}
		return null;
	})();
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
						{algorithmFocusLabel(activeAlgorithmId)} Activity
					</CardTitle>
					{errorCount > 0 ? (
						<span className="font-medium text-destructive text-xs">
							{errorCount} errored
						</span>
					) : null}
					{freshnessLabel ? (
						<span
							className={cn(
								"text-xs",
								freshnessLabel.destructive
									? "text-destructive"
									: "text-muted-foreground",
							)}
						>
							{freshnessLabel.text}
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
									<TableHead className="hidden sm:table-cell">
										Outcome
									</TableHead>
									<TableHead>Detail</TableHead>
									<TableHead className="hidden sm:table-cell">When</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{rows.map((r) => (
									<TableRow key={r.attempt_id}>
										<TableCell className="max-w-40 whitespace-normal text-sm sm:max-w-80 sm:truncate sm:whitespace-nowrap">
											<span className="block truncate sm:inline">
												{attemptMarketLabel(r)}
											</span>
											{r.outcome_label ? (
												<span className="ml-2 hidden text-muted-foreground text-xs sm:inline">
													{r.outcome_label}
												</span>
											) : null}
											{/* MOBILE_FIRST (poly-frontend-expert): below sm the tape
											    stacks Outcome and When under the market and the line
											    wraps, never clips; Detail stays visible (bug.5146). */}
											<span className="mt-0.5 flex flex-wrap gap-x-2 text-xs [overflow-wrap:anywhere] sm:hidden">
												{r.outcome_label ? (
													<span className="text-muted-foreground">
														{r.outcome_label}
													</span>
												) : null}
												<span className={outcomeClass(r)}>
													{outcomeLabel(r)}
												</span>
												<time
													dateTime={r.decided_at}
													suppressHydrationWarning
													className="text-muted-foreground"
												>
													{formatAttemptTime(r.decided_at)}
												</time>
											</span>
										</TableCell>
										<TableCell
											className={cn(
												"hidden whitespace-nowrap text-sm sm:table-cell",
												outcomeClass(r),
											)}
										>
											{outcomeLabel(r)}
										</TableCell>
										<TableCell className="max-w-36 whitespace-normal break-words font-mono text-muted-foreground text-xs sm:max-w-80 sm:truncate sm:whitespace-nowrap">
											{detailLabel(r)}
										</TableCell>
										<TableCell className="hidden whitespace-nowrap text-muted-foreground text-xs sm:table-cell">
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
