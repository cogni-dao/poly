// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

// Purpose: Helps an account owner see and control algorithm enablement.

"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button, Card, CardContent, CardHeader, CardTitle } from "@/components";
import {
	fetchAccountAlgorithms,
	setMakerEnabled,
} from "../_api/fetchAccountAlgorithms";

const MAKER = "poly.market-maker.two-sided";

function configurationFields(
	value: Record<string, unknown>,
	path: string[] = [],
): Array<{ label: string; value: string }> {
	return Object.entries(value).flatMap(([key, entry]) => {
		if (path.join("/") === "risk" && key === "maxOpenCostUsd") {
			return [
				{
					label: "Observed open-cost stop threshold",
					value: entry == null ? "Unavailable" : `$${String(entry)}`,
				},
			];
		}
		if (path.join("/") === "risk" && key === "canaryStartMs") {
			const time = typeof entry === "number" ? new Date(entry) : null;
			return [
				{
					label: "Risk window starts",
					value:
						time && Number.isFinite(time.getTime())
							? time.toISOString()
							: "Unavailable",
				},
			];
		}
		const next = [
			...path,
			key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " "),
		];
		if (entry && typeof entry === "object" && !Array.isArray(entry)) {
			return configurationFields(entry as Record<string, unknown>, next);
		}
		return [
			{
				label: next.join(" / "),
				value:
					entry == null
						? "Unavailable"
						: Array.isArray(entry)
							? JSON.stringify(entry)
							: String(entry),
			},
		];
	});
}

export function MakerControlPanel({ principalId }: { principalId: string }) {
	const queryClient = useQueryClient();
	const [stopRequestedAt, setStopRequestedAt] = useState<number | null>(null);
	const inventory = useQuery({
		queryKey: ["account-algorithms", "owner", principalId],
		queryFn: fetchAccountAlgorithms,
		staleTime: 5_000,
		refetchInterval: (query) => {
			const stop = query.state.data?.algorithms.find(
				(item) => item.algorithmId === MAKER,
			)?.stopStatus;
			return stopRequestedAt !== null &&
				Date.now() - stopRequestedAt < 60_000 &&
				stop !== "confirmed"
				? 2_000
				: false;
		},
	});
	const mutation = useMutation({
		mutationFn: setMakerEnabled,
		onSuccess: (_data, input) => {
			setStopRequestedAt(input.action === "disable" ? Date.now() : null);
			void queryClient.invalidateQueries({
				queryKey: ["account-algorithms", "owner", principalId],
			});
		},
		onError: () => {
			void queryClient.invalidateQueries({
				queryKey: ["account-algorithms", "owner", principalId],
			});
		},
	});
	const maker = inventory.data?.algorithms.find(
		(item) => item.algorithmId === MAKER,
	);
	const observedAt = maker?.stopObservedAt
		? Date.parse(maker.stopObservedAt)
		: NaN;
	const [clock, setClock] = useState(() => Date.now());
	useEffect(() => {
		setClock(Date.now());
		if (!Number.isFinite(observedAt)) return;
		const delay = observedAt + 10_000 - Date.now();
		if (delay <= 0) return;
		const timer = setTimeout(() => setClock(Date.now()), delay);
		return () => clearTimeout(timer);
	}, [observedAt]);
	const observationFresh =
		Number.isFinite(observedAt) &&
		observedAt <= clock &&
		clock - observedAt < 10_000;
	const stop =
		inventory.dataUpdatedAt >= (stopRequestedAt ?? Infinity)
			? maker?.stopStatus === "confirmed" && !observationFresh
				? "unavailable"
				: maker?.stopStatus
			: null;
	const stopMessage =
		stopRequestedAt !== null
			? stop === "confirmed"
				? "Stop confirmed: owned orders cancelled."
				: stop === "unavailable" || Date.now() - stopRequestedAt >= 60_000
					? "Stop confirmation unavailable."
					: stop === "accepted"
						? "Stop accepted; confirming cancellation."
						: "Confirming cancellation of owned orders."
			: maker?.desiredEnabled === false &&
					maker.stopStatus === "confirmed" &&
					!observationFresh
				? "Stop confirmation unavailable."
				: null;

	return (
		<Card>
			<CardHeader>
				<CardTitle>Algorithms</CardTitle>
			</CardHeader>
			<CardContent className="space-y-4">
				{inventory.isLoading ? <p>Loading algorithms…</p> : null}
				{inventory.isError ? (
					<p role="alert">Algorithm inventory unavailable. Please refresh.</p>
				) : null}
				{inventory.data && !inventory.data.complete ? (
					<p role="status">
						Some algorithms may be missing. Inventory is incomplete.
					</p>
				) : null}
				{inventory.data?.complete && inventory.data.algorithms.length === 0 ? (
					<p>No configured algorithms.</p>
				) : null}
				{inventory.data?.algorithms.map((item) => (
					<div
						key={item.assignmentId}
						className="space-y-2 border-b pb-4 last:border-0 last:pb-0"
					>
						<div className="flex flex-wrap items-center justify-between gap-3">
							<div className="min-w-0 break-words">
								<p className="font-medium">
									{item.algorithmId === MAKER
										? "Market maker"
										: item.algorithmId}
								</p>
								<p className="text-muted-foreground text-sm">
									{item.desiredEnabled === null
										? "Enablement unavailable"
										: item.desiredEnabled
											? "On"
											: "Off"}{" "}
									· Configuration {item.configStatus}
								</p>
							</div>
							{item.algorithmId === MAKER && (
								<Button
									className="min-h-11"
									disabled={
										mutation.isPending ||
										item.desiredEnabled === null ||
										item.revision === null ||
										!inventory.data?.billing_account_id ||
										(!item.desiredEnabled &&
											(inventory.isStale ||
												inventory.data.environment !== "candidate-a" ||
												item.configStatus !== "available" ||
												item.stopStatus !== "confirmed" ||
												!observationFresh))
									}
									onClick={() => {
										if (
											!inventory.data?.billing_account_id ||
											item.revision === null ||
											item.desiredEnabled === null
										)
											return;
										mutation.mutate({
											billing_account_id: inventory.data.billing_account_id,
											algorithm_id: MAKER,
											action: item.desiredEnabled ? "disable" : "enable",
											expected_revision: item.revision,
											idempotency_key: crypto.randomUUID(),
										});
									}}
								>
									{item.desiredEnabled ? "Turn off" : "Turn on"}
								</Button>
							)}
						</div>
						{item.effectiveConfig && (
							<details>
								<summary className="min-h-6 cursor-pointer text-sm">
									View configuration
								</summary>
								<dl className="mt-2 space-y-2">
									{configurationFields(
										item.algorithmId === MAKER
											? item.effectiveConfig.policy &&
												typeof item.effectiveConfig.policy === "object" &&
												!Array.isArray(item.effectiveConfig.policy)
												? (item.effectiveConfig.policy as Record<
														string,
														unknown
													>)
												: {}
											: item.effectiveConfig,
									).map(({ label, value }) => (
										<div key={label} className="break-words">
											<dt>{label}</dt>
											<dd>{value}</dd>
										</div>
									))}
								</dl>
								{item.algorithmId === MAKER && (
									<p className="mt-2 text-sm text-muted-foreground">
										Open cost is the cost of maker fills since the risk window
										started in markets not reported closed. The current
										measurement and its observation time are unavailable. Fills
										and resting orders may cross the threshold before the next
										check; market closure does not confirm redemption or
										returned collateral.
									</p>
								)}
							</details>
						)}
						{item.algorithmId === MAKER && stopMessage && (
							<p role="status" className="text-sm">
								{stopMessage}
							</p>
						)}
					</div>
				))}
				{mutation.isError && (
					<p role="alert" className="text-destructive text-sm">
						{mutation.error.message}
					</p>
				)}
			</CardContent>
		</Card>
	);
}
