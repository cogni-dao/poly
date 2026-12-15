// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** AlgorithmControlsPanel + MakerActivityCard unit tests. @vitest-environment jsdom */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountAlgorithm } from "@/app/(app)/dashboard/_api/fetchAccountAlgorithms";
import {
	AlgorithmControlsPanel,
	deriveAlgorithmState,
} from "@/app/(app)/dashboard/_components/AlgorithmControlsPanel";
import { MakerActivityCard } from "@/app/(app)/dashboard/_components/MakerActivityCard";

function renderWithQuery(ui: ReactElement) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>{ui}</QueryClientProvider>,
	);
}

const VALID_POLICY = {
	market: { kind: "ranked_universe", liveSlots: 8, paperSlots: 0 },
	config: {
		pairSum: 0.99,
		levels: 1,
		sizeShares: 5,
		maxSpreadCents: 20,
		inventoryCapShares: 50,
		marketCapUsd: 25,
		realizedLegCap: true,
	},
	maxMarkets: 8,
	risk: {
		nightLossStopUsd: 25,
		lossBudgetUsd: 50,
		maxOpenCostUsd: 100,
	},
};

beforeEach(() => {
	window.history.replaceState(null, "", "/");
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("deriveAlgorithmState", () => {
	const now = Date.parse("2026-12-15T00:00:00.000Z");

	it("reports ENABLED, STOPPING, STOPPED, and UNCONFIRMED truthfully", () => {
		const observation = {
			observedRevision: 3,
			leaderEpoch: 2,
			buildSha: "e4dc5a42c1bc",
			status: "ENABLED",
			observedAt: "2026-12-14T23:59:55.000Z",
			freshUntil: "2026-12-15T00:00:05.000Z",
			availabilityReason: null,
		};
		const base: AccountAlgorithm = {
			assignmentId: "market-maker:local",
			algorithmId: "poly.market-maker.two-sided",
			desiredEnabled: true,
			revision: 3,
			configStatus: "available",
			effectiveConfig: VALID_POLICY,
			riskStartMs: 1_700_000_000_000,
			stopStatus: null,
			stopObservedAt: "2026-12-14T23:59:55.000Z",
			observation,
		};
		expect(deriveAlgorithmState(base, now).badgeLabel).toBe("ENABLED");

		expect(
			deriveAlgorithmState(
				{
					...base,
					desiredEnabled: false,
					stopStatus: "confirming",
					observation: { ...observation, status: "STOPPING" },
				},
				now,
			).badgeLabel,
		).toBe("STOPPING");

		expect(
			deriveAlgorithmState(
				{
					...base,
					desiredEnabled: false,
					stopStatus: "confirmed",
					observation: { ...observation, status: "STOPPED" },
				},
				now,
			).badgeLabel,
		).toBe("STOPPED");

		expect(
			deriveAlgorithmState(
				{
					...base,
					desiredEnabled: false,
					stopStatus: "unavailable",
					observation: {
						...observation,
						status: "STOPPED",
						availabilityReason: "revision_mismatch",
						observedRevision: 2,
					},
				},
				now,
			).badgeLabel,
		).toBe("UNCONFIRMED");

		expect(
			deriveAlgorithmState(
				{
					...base,
					desiredEnabled: false,
					stopStatus: "unavailable",
					observation: {
						...observation,
						status: "STOPPING",
						availabilityReason: "stale",
					},
				},
				now,
			).badgeLabel,
		).toBe("UNCONFIRMED");

		// Client-side freshUntil expiry also degrades to UNCONFIRMED.
		expect(
			deriveAlgorithmState(base, Date.parse("2026-12-15T00:00:10.000Z"))
				.badgeLabel,
		).toBe("UNCONFIRMED");
	});
});

describe("AlgorithmControlsPanel", () => {
	it("preserves Global policy, filters copy-mirror clutter, simplifies config, and surfaces errors", async () => {
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (
					url.includes("/api/v1/poly/account/algorithms") &&
					(!init || init.method === undefined)
				) {
					return new Response(
						JSON.stringify({
							billing_account_id: "acct-1",
							environment: "local",
							complete: true,
							algorithms: [
								{
									assignmentId: "copy:legacy-1",
									algorithmId: "poly.copy-mirror.position-gap",
									desiredEnabled: false,
									revision: null,
									configStatus: "available",
									effectiveConfig: {},
									riskStartMs: null,
									stopStatus: null,
									stopObservedAt: null,
									observation: null,
								},
								{
									assignmentId: "market-maker:local",
									algorithmId: "poly.market-maker.two-sided",
									desiredEnabled: false,
									revision: 4,
									configStatus: "available",
									effectiveConfig: VALID_POLICY,
									riskStartMs: 1_700_000_000_000,
									stopStatus: "confirmed",
									stopObservedAt: new Date().toISOString(),
									observation: {
										observedRevision: 4,
										leaderEpoch: 1,
										buildSha: "e4dc5a42c1bc",
										status: "STOPPED",
										observedAt: new Date().toISOString(),
										freshUntil: new Date(Date.now() + 10_000).toISOString(),
										availabilityReason: null,
									},
								},
							],
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				if (url.includes("/api/v1/poly/wallet/grants")) {
					return new Response(
						JSON.stringify({
							connected: true,
							grant: {
								per_order_usdc_cap: 20,
								daily_usdc_cap: 200,
							},
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				if (
					url.includes("/api/v1/poly/account/algorithms") &&
					init?.method === "POST"
				) {
					return new Response(
						JSON.stringify({
							code: "wallet_connection_missing",
							message: "No active trading wallet connection.",
						}),
						{ status: 422, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response("Not found", { status: 404 });
			},
		);
		vi.stubGlobal("fetch", fetchMock);

		renderWithQuery(<AlgorithmControlsPanel principalId="user-1" />);

		expect(await screen.findByText("STOPPED")).toBeInTheDocument();
		expect(screen.getByText(/Global policy/i)).toBeInTheDocument();
		expect(screen.getByText("$20.00")).toBeInTheDocument();
		expect(screen.queryByText(/position-gap/i)).not.toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "Config" }));
		expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
		expect(screen.queryByText("Pair sum")).not.toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "+ Advanced" }));
		expect(screen.getByText("Pair sum")).toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
		await waitFor(() => {
			expect(screen.getByRole("alert")).toHaveTextContent(
				/422.*wallet_connection_missing.*No active trading wallet connection/,
			);
		});
	});

	it("surfaces read errors transparently instead of hiding them", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				if (String(input).includes("/api/v1/poly/account/algorithms")) {
					return new Response(
						JSON.stringify({ error: "Internal server error" }),
						{ status: 500, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ connected: false }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);

		renderWithQuery(<AlgorithmControlsPanel principalId="user-1" />);

		await waitFor(() => {
			expect(screen.getByRole("alert")).toHaveTextContent(
				/Failed to load algorithms \(500\): Internal server error/,
			);
		});
		expect(screen.queryByText("UNCONFIGURED")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
	});
});

describe("MakerActivityCard", () => {
	it("scopes strictly to market-maker and filters outcome without legacy copy toggles", async () => {
		const fetchMock = vi.fn(async () => {
			return new Response(
				JSON.stringify({
					billing_account_id: "acct-1",
					mode: "live",
					outcome: "all",
					target_id: null,
					since: null,
					until: null,
					captured_at: "2026-12-15T00:00:00.000Z",
					limit: 20,
					attempts: [],
					next_cursor: null,
					truncated: false,
					freshness: {
						most_recent_attempt_at: null,
						staleness_seconds: null,
						status: "never_attempted",
					},
					completeness: {
						complete: true,
						truncated: false,
						attempts_missing_ledger_row: 0,
						attempts_missing_mark: 0,
						spine: "poly_copy_trade_decisions",
					},
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		renderWithQuery(<MakerActivityCard />);

		await waitFor(() => {
			expect(fetchMock).toHaveBeenCalledWith(
				"/api/v1/poly/copy-trade/attempts?limit=20&algorithm_id=poly.market-maker.two-sided&outcome=all",
				expect.any(Object),
			);
		});

		fireEvent.click(screen.getByRole("radio", { name: "Quoted" }));
		await waitFor(() => {
			expect(fetchMock).toHaveBeenCalledWith(
				"/api/v1/poly/copy-trade/attempts?limit=20&algorithm_id=poly.market-maker.two-sided&outcome=placed",
				expect.any(Object),
			);
		});

		fireEvent.click(screen.getByRole("radio", { name: "Errors" }));
		await waitFor(() => {
			expect(fetchMock).toHaveBeenCalledWith(
				"/api/v1/poly/copy-trade/attempts?limit=20&algorithm_id=poly.market-maker.two-sided&outcome=error",
				expect.any(Object),
			);
		});
	});
});
