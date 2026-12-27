// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** AlgorithmControlsPanel + MakerActivityCard unit tests. @vitest-environment jsdom */

import {
	MAKER_OBSERVATION_TTL_MS,
	MARKET_MAKER_ALGORITHM_ID,
	REWARDS_MAKER_ALGORITHM_ID,
	RewardsMakerControlPolicySchema,
} from "@cogni/poly-node-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountAlgorithm } from "@/app/(app)/dashboard/_api/fetchAccountAlgorithms";
import {
	AlgorithmControlsPanel,
	deriveAlgorithmState,
} from "@/app/(app)/dashboard/_components/AlgorithmControlsPanel";
import { MakerActivityCard } from "@/app/(app)/dashboard/_components/MakerActivityCard";
import { DashboardPrincipalProvider } from "@/app/(app)/dashboard/_hooks/useDashboardPrincipal";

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
			),
		).toMatchObject({
			badgeLabel: "UNCONFIRMED",
			detail: "Stale obs (>30s)",
		});

		expect(
			deriveAlgorithmState(
				{
					...base,
					desiredEnabled: false,
					stopStatus: "confirmed",
					observation: {
						...observation,
						status: "STOPPED",
						freshUntil: null,
					},
				},
				Date.parse("2026-12-15T06:00:00.000Z"),
			).badgeLabel,
		).toBe("STOPPED");

		// Even if an older server payload included freshUntil on confirmed STOPPED, UI stays STOPPED.
		expect(
			deriveAlgorithmState(
				{
					...base,
					desiredEnabled: false,
					stopStatus: "confirmed",
					observation: { ...observation, status: "STOPPED" },
				},
				Date.parse("2026-12-15T06:00:00.000Z"),
			).badgeLabel,
		).toBe("STOPPED");

		// Exact boundary (freshUntil === nowMs) & expiry degrade ENABLED / STOPPING to UNCONFIRMED.
		expect(
			deriveAlgorithmState(base, Date.parse("2026-12-15T00:00:05.000Z"))
				.badgeLabel,
		).toBe("UNCONFIRMED");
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
										freshUntil: new Date(
											Date.now() + MAKER_OBSERVATION_TTL_MS,
										).toISOString(),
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
		expect(screen.queryByText(/rev 4/i)).not.toBeInTheDocument();
		expect(screen.queryByText(/Ranked \(8L\/0P\)/i)).not.toBeInTheDocument();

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

	it("a dashboard save keeps the saved config keys the form does not edit (engineVersion, v1 keys)", async () => {
		const v1Policy = {
			...VALID_POLICY,
			market: { ...VALID_POLICY.market, sports: ["nba", "cs2"] },
			config: {
				...VALID_POLICY.config,
				engineVersion: "v1",
				cancelP95Ms: 1500,
			},
		};
		const posts: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (
					url.includes("/api/v1/poly/account/algorithms") &&
					init?.method === "POST"
				) {
					posts.push(JSON.parse(String(init.body)));
					return new Response(
						JSON.stringify({ code: "stop", message: "stop" }),
						{ status: 422, headers: { "Content-Type": "application/json" } },
					);
				}
				if (url.includes("/api/v1/poly/account/algorithms")) {
					return new Response(
						JSON.stringify({
							billing_account_id: "acct-1",
							environment: "local",
							complete: true,
							algorithms: [
								{
									assignmentId: "market-maker:local",
									algorithmId: "poly.market-maker.two-sided",
									desiredEnabled: false,
									revision: 4,
									configStatus: "available",
									effectiveConfig: v1Policy,
									riskStartMs: null,
									stopStatus: "confirmed",
									stopObservedAt: new Date().toISOString(),
									observation: null,
								},
							],
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				if (url.includes("/api/v1/poly/wallet/grants")) {
					return new Response(
						JSON.stringify({ connected: true, grant: null }),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					);
				}
				return new Response("Not found", { status: 404 });
			},
		);
		vi.stubGlobal("fetch", fetchMock);

		renderWithQuery(<AlgorithmControlsPanel principalId="user-1" />);
		fireEvent.click(await screen.findByRole("button", { name: "Config" }));
		fireEvent.click(screen.getByRole("button", { name: "Save" }));

		await waitFor(() => expect(posts).toHaveLength(1));
		expect(posts[0]).toMatchObject({
			action: "configure",
			config: {
				market: { kind: "ranked_universe", sports: ["nba", "cs2"] },
				config: {
					engineVersion: "v1",
					cancelP95Ms: 1500,
					pairSum: 0.99,
					realizedLegCap: true,
				},
				risk: { nightLossStopUsd: 25 },
			},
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

	it("stays ENABLED under browser clock skew via evaluatedAt offset and still flips UNCONFIRMED when hung fetches miss freshUntil (bug.5157)", async () => {
		vi.useFakeTimers();
		try {
			const serverNowMs = Date.parse("2026-12-16T00:00:00.000Z");
			// Client clock runs 45s ahead of server UTC — beyond the 30s TTL without offset compensation.
			vi.setSystemTime(serverNowMs + 45_000);

			let callCount = 0;
			vi.stubGlobal(
				"fetch",
				vi.fn(async (input: RequestInfo | URL) => {
					const url = String(input);
					if (url.includes("/api/v1/poly/account/algorithms")) {
						callCount += 1;
						if (callCount === 1) {
							return new Response(
								JSON.stringify({
									billing_account_id: "acct-1",
									environment: "production",
									evaluatedAt: new Date(serverNowMs).toISOString(),
									complete: true,
									algorithms: [
										{
											assignmentId: "market-maker:production",
											algorithmId: "poly.market-maker.two-sided",
											desiredEnabled: true,
											revision: 6,
											configStatus: "available",
											effectiveConfig: VALID_POLICY,
											riskStartMs: 1_700_000_000_000,
											stopStatus: null,
											stopObservedAt: null,
											observation: {
												observedRevision: 6,
												leaderEpoch: 1,
												buildSha: "84ce581505",
												status: "ENABLED",
												observedAt: new Date(serverNowMs - 5_000).toISOString(),
												freshUntil: new Date(
													serverNowMs + MAKER_OBSERVATION_TTL_MS - 5_000,
												).toISOString(),
												availabilityReason: null,
											},
										},
									],
								}),
								{
									status: 200,
									headers: { "Content-Type": "application/json" },
								},
							);
						}
						// Second refetch hangs indefinitely while local timer reaches freshUntil.
						return await new Promise<Response>(() => {});
					}
					return new Response(JSON.stringify({ connected: false }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}),
			);

			renderWithQuery(<AlgorithmControlsPanel principalId="user-1" />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});
			expect(screen.getByText("ENABLED")).toBeInTheDocument();

			// Advance past 5s refetch interval (fetch hangs in-flight) but still inside 25s remaining TTL.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(10_000);
			});
			expect(screen.getByText("ENABLED")).toBeInTheDocument();

			// Advance past the remaining 25s server TTL while the refetch is still hung: flips UNCONFIRMED.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(16_000);
			});
			expect(screen.getByText("UNCONFIRMED")).toBeInTheDocument();
			expect(screen.getByText("Stale obs (>30s)")).toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it("stays steadily ENABLED across multiple 5s structural-shared refetches past 30s after mount (bug.5157)", async () => {
		vi.useFakeTimers();
		try {
			const baseServerMs = Date.parse("2026-12-16T00:00:00.000Z");
			vi.setSystemTime(baseServerMs);

			let pollCount = 0;
			vi.stubGlobal(
				"fetch",
				vi.fn(async (input: RequestInfo | URL) => {
					if (String(input).includes("/api/v1/poly/account/algorithms")) {
						pollCount += 1;
						const serverNowMs = Date.now();
						const observedMs = serverNowMs - 5_000;
						return new Response(
							JSON.stringify({
								billing_account_id: "acct-1",
								environment: "production",
								evaluatedAt: new Date(serverNowMs).toISOString(),
								complete: true,
								algorithms: [
									{
										assignmentId: "market-maker:production",
										algorithmId: "poly.market-maker.two-sided",
										desiredEnabled: true,
										revision: 6,
										configStatus: "available",
										effectiveConfig: VALID_POLICY,
										riskStartMs: 1_700_000_000_000,
										stopStatus: null,
										stopObservedAt: null,
										observation: {
											observedRevision: 6,
											leaderEpoch: 1,
											buildSha: "84ce581505",
											status: "ENABLED",
											observedAt: new Date(observedMs).toISOString(),
											freshUntil: new Date(
												observedMs + MAKER_OBSERVATION_TTL_MS,
											).toISOString(),
											availabilityReason: null,
										},
									},
								],
							}),
							{ status: 200, headers: { "Content-Type": "application/json" } },
						);
					}
					return new Response(JSON.stringify({ connected: false }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}),
			);

			renderWithQuery(<AlgorithmControlsPanel principalId="user-1" />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});
			expect(screen.getByText("ENABLED")).toBeInTheDocument();

			// Step past MAKER_OBSERVATION_TTL_MS (9 x 5s = 45s) verifying every structural-shared refetch stays ENABLED.
			for (let step = 0; step < 9; step += 1) {
				await act(async () => {
					await vi.advanceTimersByTimeAsync(5_000);
				});
				expect(screen.getByText("ENABLED")).toBeInTheDocument();
				expect(screen.queryByText("UNCONFIRMED")).not.toBeInTheDocument();
			}
			expect(pollCount).toBeGreaterThanOrEqual(9);
		} finally {
			vi.useRealTimers();
		}
	});

	it("unifies Rewards maker with Config and Turn off/on without raw IDs or rev labels", async () => {
		const rewardsPolicy = {
			market: {
				kind: "rewards_ranked_universe",
				version: "rewards-ranker/v1",
			},
			config: {
				quoteOffsetFraction: 0.35,
				maxQuoteOffsetCents: 1.5,
				sizeShares: 25,
				marketCapUsd: 50,
				maxInventorySkewShares: 25,
				requoteTicks: 1,
				staleBookMs: 45_000,
				minMid: 0.1,
				maxMid: 0.9,
				minHoursToExpiry: 1.5,
			},
			maxMarkets: 3,
			risk: {
				nightLossStopUsd: 40,
				lossBudgetUsd: 100,
				maxOpenCostUsd: 250,
			},
		};
		let rewardsEnabled = true;
		const posts: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (
					url.includes("/api/v1/poly/account/algorithms") &&
					init?.method === "POST"
				) {
					const body = JSON.parse(String(init.body)) as Record<string, unknown>;
					posts.push(body);
					if (body.action === "disable") {
						rewardsEnabled = false;
					}
					return new Response(
						JSON.stringify({ revision: 3, status: "accepted" }),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				if (url.includes("/api/v1/poly/account/algorithms")) {
					return new Response(
						JSON.stringify({
							billing_account_id: "acct-1",
							environment: "local",
							complete: true,
							algorithms: [
								{
									assignmentId: "market-maker:local",
									algorithmId: MARKET_MAKER_ALGORITHM_ID,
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
										freshUntil: null,
										availabilityReason: null,
									},
								},
								{
									assignmentId: "rewards-maker:local",
									algorithmId: REWARDS_MAKER_ALGORITHM_ID,
									desiredEnabled: rewardsEnabled,
									revision: 2,
									configStatus: "available",
									effectiveConfig: rewardsPolicy,
									riskStartMs: 1_700_000_000_000,
									stopStatus: rewardsEnabled ? null : "confirmed",
									stopObservedAt: new Date().toISOString(),
									observation: {
										observedRevision: 2,
										leaderEpoch: 1,
										buildSha: "e4dc5a42c1bc",
										status: rewardsEnabled ? "ENABLED" : "STOPPED",
										observedAt: new Date().toISOString(),
										freshUntil: rewardsEnabled
											? new Date(
													Date.now() + MAKER_OBSERVATION_TTL_MS,
												).toISOString()
											: null,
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
						JSON.stringify({ connected: true, grant: null }),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					);
				}
				return new Response("Not found", { status: 404 });
			},
		);
		vi.stubGlobal("fetch", fetchMock);

		renderWithQuery(<AlgorithmControlsPanel principalId="user-1" />);

		// Auto-selects the live algorithm (Rewards maker) with zero raw ID/rev clutter.
		expect(await screen.findByText("ENABLED")).toBeInTheDocument();
		expect(screen.queryByText(/poly\.rewards-maker/i)).not.toBeInTheDocument();
		expect(screen.queryByText(/rev 2/i)).not.toBeInTheDocument();
		expect(
			screen.getByText(/rewards-ranker\/v1.*3 mkts.*\$100 budget/i),
		).toBeInTheDocument();

		// Turn off sends disable for poly.rewards-maker.
		fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
		await waitFor(() =>
			expect(posts[0]).toMatchObject({
				algorithm_id: REWARDS_MAKER_ALGORITHM_ID,
				action: "disable",
				expected_revision: 2,
			}),
		);
		expect(await screen.findByText("STOPPED")).toBeInTheDocument();

		// Edit and save Rewards maker config validates RewardsMakerControlPolicySchema.
		fireEvent.click(screen.getByRole("button", { name: "Config" }));
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(posts).toHaveLength(2));
		expect(posts[1]).toMatchObject({
			algorithm_id: REWARDS_MAKER_ALGORITHM_ID,
			action: "configure",
		});
		expect(
			RewardsMakerControlPolicySchema.safeParse(posts[1]?.config).success,
		).toBe(true);

		// One-click switch back to Market maker.
		fireEvent.click(screen.getByRole("button", { name: "Market maker" }));
		expect(screen.getByText("STOPPED")).toBeInTheDocument();
	});

	it("offers standardized market-ranker versions without legacy presets and strips purged keys on v2 switch", async () => {
		const v1Policy = {
			...VALID_POLICY,
			market: {
				kind: "ranked_universe",
				liveSlots: 8,
				paperSlots: 0,
				version: "market-ranker/v1.8",
			},
			config: {
				...VALID_POLICY.config,
				engineVersion: "v1",
				cancelP95Ms: 1500,
			},
		};
		const posts: Array<Record<string, unknown>> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (
					url.includes("/api/v1/poly/account/algorithms") &&
					init?.method === "POST"
				) {
					posts.push(JSON.parse(String(init.body)));
					return new Response(
						JSON.stringify({ revision: 5, status: "accepted" }),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				if (url.includes("/api/v1/poly/account/algorithms")) {
					return new Response(
						JSON.stringify({
							billing_account_id: "acct-1",
							environment: "local",
							complete: true,
							algorithms: [
								{
									assignmentId: "market-maker:local",
									algorithmId: MARKET_MAKER_ALGORITHM_ID,
									desiredEnabled: false,
									revision: 4,
									configStatus: "available",
									effectiveConfig: v1Policy,
									riskStartMs: null,
									stopStatus: "confirmed",
									stopObservedAt: new Date().toISOString(),
									observation: null,
								},
							],
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ connected: true, grant: null }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);

		// Polyfill Radix Select jsdom APIs locally for this test.
		const origScroll = HTMLElement.prototype.scrollIntoView;
		const origHasPointer = HTMLElement.prototype.hasPointerCapture;
		HTMLElement.prototype.scrollIntoView = vi.fn();
		HTMLElement.prototype.hasPointerCapture = vi.fn(() => false);
		try {
			renderWithQuery(<AlgorithmControlsPanel principalId="user-1" />);
			fireEvent.click(await screen.findByRole("button", { name: "Config" }));

			// Open Market selector: standardized versions + Single market; no legacy presets.
			fireEvent.click(
				screen.getByRole("combobox", { name: "Market selector" }),
			);
			expect(
				await screen.findByRole("option", { name: "market-ranker/v1.9" }),
			).toBeInTheDocument();
			expect(
				screen.getByRole("option", { name: "Single market" }),
			).toBeInTheDocument();
			expect(
				screen.queryByRole("option", { name: /Soccer/i }),
			).not.toBeInTheDocument();
			expect(
				screen.queryByRole("option", { name: /NBA ML/i }),
			).not.toBeInTheDocument();
			fireEvent.click(
				screen.getByRole("option", { name: "market-ranker/v1.9" }),
			);

			// Switch Algorithm version v1 -> v2 and save: cancelP95Ms must be stripped.
			fireEvent.click(
				screen.getByRole("combobox", { name: "Algorithm version" }),
			);
			fireEvent.click(
				await screen.findByRole("option", { name: /v2 · RN1 core/i }),
			);
			fireEvent.click(screen.getByRole("button", { name: "Save" }));

			await waitFor(() => expect(posts).toHaveLength(1));
			const postedConfig = posts[0]?.config as {
				market: { version?: string };
				config: Record<string, unknown>;
			};
			expect(postedConfig.market.version).toBe("market-ranker/v1.9");
			expect(postedConfig.config.engineVersion).toBe("v2");
			expect(postedConfig.config).not.toHaveProperty("cancelP95Ms");
		} finally {
			HTMLElement.prototype.scrollIntoView = origScroll;
			HTMLElement.prototype.hasPointerCapture = origHasPointer;
		}
	});

	it("flips active Rewards maker to UNCONFIRMED when freshUntil expires on a hung fetch", async () => {
		vi.useFakeTimers();
		try {
			const serverNowMs = Date.parse("2026-12-16T00:00:00.000Z");
			vi.setSystemTime(serverNowMs);

			let callCount = 0;
			vi.stubGlobal(
				"fetch",
				vi.fn(async (input: RequestInfo | URL) => {
					if (String(input).includes("/api/v1/poly/account/algorithms")) {
						callCount += 1;
						if (callCount === 1) {
							return new Response(
								JSON.stringify({
									billing_account_id: "acct-1",
									environment: "production",
									evaluatedAt: new Date(serverNowMs).toISOString(),
									complete: true,
									algorithms: [
										{
											assignmentId: "rewards-maker:production",
											algorithmId: REWARDS_MAKER_ALGORITHM_ID,
											desiredEnabled: true,
											revision: 2,
											configStatus: "available",
											effectiveConfig: null,
											riskStartMs: 1_700_000_000_000,
											stopStatus: null,
											stopObservedAt: null,
											observation: {
												observedRevision: 2,
												leaderEpoch: 1,
												buildSha: "84ce581505",
												status: "ENABLED",
												observedAt: new Date(serverNowMs - 5_000).toISOString(),
												freshUntil: new Date(
													serverNowMs + MAKER_OBSERVATION_TTL_MS - 5_000,
												).toISOString(),
												availabilityReason: null,
											},
										},
									],
								}),
								{
									status: 200,
									headers: { "Content-Type": "application/json" },
								},
							);
						}
						return await new Promise<Response>(() => {});
					}
					return new Response(JSON.stringify({ connected: false }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}),
			);

			renderWithQuery(<AlgorithmControlsPanel principalId="user-1" />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});
			expect(screen.getByText("ENABLED")).toBeInTheDocument();

			await act(async () => {
				await vi.advanceTimersByTimeAsync(26_000);
			});
			expect(screen.getByText("UNCONFIRMED")).toBeInTheDocument();
			expect(screen.getByText("Stale obs (>30s)")).toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it("warns inline in Rewards maker when worst-case leg exceeds per-trade cap and stays silent within cap", async () => {
		const mkRewards = (sizeShares: number, maxMid: number) => ({
			market: { kind: "rewards_ranked_universe", version: "rewards-ranker/v1" },
			config: {
				quoteOffsetFraction: 0.35,
				maxQuoteOffsetCents: 1.5,
				sizeShares,
				marketCapUsd: 50,
				maxInventorySkewShares: 25,
				requoteTicks: 1,
				staleBookMs: 45_000,
				minMid: 0.1,
				maxMid,
				minHoursToExpiry: 1.5,
			},
			maxMarkets: 3,
			risk: { nightLossStopUsd: 40, lossBudgetUsd: 100, maxOpenCostUsd: 250 },
		});
		let currentConfig = mkRewards(25, 0.9);
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/api/v1/poly/wallet/grants")) {
					return new Response(
						JSON.stringify({
							connected: true,
							grant: { per_order_usdc_cap: 15, daily_usdc_cap: 5000 },
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response(
					JSON.stringify({
						billing_account_id: "acct-1",
						environment: "local",
						complete: true,
						algorithms: [
							{
								assignmentId: "rewards-maker:local",
								algorithmId: REWARDS_MAKER_ALGORITHM_ID,
								desiredEnabled: false,
								revision: 2,
								configStatus: "available",
								effectiveConfig: currentConfig,
								riskStartMs: 1_700_000_000_000,
								stopStatus: "confirmed",
								stopObservedAt: new Date().toISOString(),
								observation: null,
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}),
		);

		const { unmount } = renderWithQuery(
			<AlgorithmControlsPanel principalId="user-1" />,
		);
		fireEvent.click(await screen.findByRole("button", { name: "Config" }));
		expect(
			await screen.findByText(
				"Max leg (~$22.50) exceeds $15.00 per-trade cap.",
			),
		).toBeInTheDocument();
		unmount();

		currentConfig = mkRewards(20, 0.73);
		renderWithQuery(<AlgorithmControlsPanel principalId="user-1" />);
		fireEvent.click(await screen.findByRole("button", { name: "Config" }));
		expect(
			screen.queryByText(/exceeds \$15\.00 per-trade cap/i),
		).not.toBeInTheDocument();
	});

	it("still flips active Rewards maker to UNCONFIRMED when another algorithm carries an already-expired freshUntil (bug.5157)", async () => {
		vi.useFakeTimers();
		try {
			const serverNowMs = Date.parse("2026-12-16T00:00:00.000Z");
			vi.setSystemTime(serverNowMs);

			let callCount = 0;
			vi.stubGlobal(
				"fetch",
				vi.fn(async (input: RequestInfo | URL) => {
					if (String(input).includes("/api/v1/poly/account/algorithms")) {
						callCount += 1;
						if (callCount === 1) {
							return new Response(
								JSON.stringify({
									billing_account_id: "acct-1",
									environment: "production",
									evaluatedAt: new Date(serverNowMs).toISOString(),
									complete: true,
									algorithms: [
										{
											assignmentId: "market-maker:production",
											algorithmId: MARKET_MAKER_ALGORITHM_ID,
											desiredEnabled: false,
											revision: 4,
											configStatus: "available",
											effectiveConfig: null,
											riskStartMs: 1_700_000_000_000,
											stopStatus: "unavailable",
											stopObservedAt: new Date(
												serverNowMs - 120_000,
											).toISOString(),
											observation: {
												observedRevision: 4,
												leaderEpoch: 1,
												buildSha: "84ce581505",
												status: "STOPPED",
												observedAt: new Date(
													serverNowMs - 120_000,
												).toISOString(),
												freshUntil: new Date(
													serverNowMs - 90_000,
												).toISOString(),
												availabilityReason: "stale",
											},
										},
										{
											assignmentId: "rewards-maker:production",
											algorithmId: REWARDS_MAKER_ALGORITHM_ID,
											desiredEnabled: true,
											revision: 2,
											configStatus: "available",
											effectiveConfig: null,
											riskStartMs: 1_700_000_000_000,
											stopStatus: null,
											stopObservedAt: null,
											observation: {
												observedRevision: 2,
												leaderEpoch: 1,
												buildSha: "84ce581505",
												status: "ENABLED",
												observedAt: new Date(serverNowMs - 5_000).toISOString(),
												freshUntil: new Date(
													serverNowMs + MAKER_OBSERVATION_TTL_MS - 5_000,
												).toISOString(),
												availabilityReason: null,
											},
										},
									],
								}),
								{
									status: 200,
									headers: { "Content-Type": "application/json" },
								},
							);
						}
						return await new Promise<Response>(() => {});
					}
					return new Response(JSON.stringify({ connected: false }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}),
			);

			renderWithQuery(<AlgorithmControlsPanel principalId="user-1" />);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});
			expect(screen.getByText("ENABLED")).toBeInTheDocument();

			await act(async () => {
				await vi.advanceTimersByTimeAsync(26_000);
			});
			expect(screen.getByText("UNCONFIRMED")).toBeInTheDocument();
			expect(screen.getByText("Stale obs (>30s)")).toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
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

	it("renders resolved market titles, multi-leg quote detail, skip detail, and keeps Detail and When readable on mobile (bug.5146)", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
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
						next_cursor: null,
						truncated: false,
						freshness: {
							most_recent_attempt_at: "2026-12-15T00:00:00.000Z",
							staleness_seconds: 5,
							status: "fresh",
						},
						completeness: {
							complete: true,
							truncated: false,
							attempts_missing_ledger_row: 0,
							attempts_missing_mark: 0,
							spine: "poly_copy_trade_decisions",
						},
						attempts: [
							{
								attempt_id: "a1",
								decided_at: "2026-12-15T00:00:00.000Z",
								target_id: "00000000-0000-0000-0000-000000000000",
								fill_id: "s:decision:1",
								market_id: `prediction-market:polymarket:0x${"a1".repeat(32)}`,
								market_title: "Celtics vs Heat",
								outcome_label: null,
								mode: "live",
								algorithm: {
									availability: "unavailable",
									reason: "not_captured",
								},
								decision: { outcome: "placed", reason: "quoted" },
								intended: {
									side: "BUY",
									token_id: null,
									limit_price: null,
									size_usdc: 9.8,
									position_branch: null,
									target_position_usdc: null,
									detail: "2 quotes @ 99c",
									cancel_count: 1,
									quotes: [
										{
											token_id: "y",
											outcome: "Yes",
											side: "BUY",
											limit_price: 0.48,
											shares: 10,
											size_usdc: 4.8,
										},
										{
											token_id: "n",
											outcome: "No",
											side: "BUY",
											limit_price: 0.5,
											shares: 10,
											size_usdc: 5,
										},
									],
								},
								executed: {
									availability: "observed",
									status: "filled",
									fill_count: 2,
									order_id: null,
									observed_at: "2026-12-15T00:00:01.000Z",
									position_lifecycle: "open",
									price: null,
									shares: 20,
									fees_usdc: 0,
									filled_size_usdc: 9.8,
									fill_accounting: null,
									terminal_reason: null,
									synced_at: null,
								},
								mark: {
									availability: "unavailable",
									reason: "no_token_id_on_attempt",
								},
								outcome_resolution: {
									availability: "unavailable",
									reason: "no_token_id_on_attempt",
								},
							},
							{
								attempt_id: "a2",
								decided_at: "2026-12-15T00:00:00.000Z",
								target_id: "00000000-0000-0000-0000-000000000000",
								fill_id: "s:decision:0",
								market_id: `prediction-market:polymarket:0x${"b2".repeat(32)}`,
								market_title: "Lakers vs Nuggets",
								outcome_label: null,
								mode: "live",
								algorithm: {
									availability: "unavailable",
									reason: "not_captured",
								},
								decision: { outcome: "skipped", reason: "spread_too_wide" },
								intended: {
									side: null,
									token_id: null,
									limit_price: null,
									size_usdc: null,
									position_branch: null,
									target_position_usdc: null,
									detail: "spread 18c > 10c",
								},
								executed: {
									availability: "no_order_placed",
									reason: "decision_skipped",
								},
								mark: {
									availability: "unavailable",
									reason: "no_token_id_on_attempt",
								},
								outcome_resolution: {
									availability: "unavailable",
									reason: "no_token_id_on_attempt",
								},
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}),
		);

		renderWithQuery(<MakerActivityCard />);

		expect(await screen.findByText("Celtics vs Heat")).toBeInTheDocument();
		expect(screen.getByText("Lakers vs Nuggets")).toBeInTheDocument();
		expect(screen.getByText(/Yes @0\.480.*No @0\.500/)).toBeInTheDocument();
		expect(screen.getByText(/spread 18c > 10c/)).toBeInTheDocument();
		expect(screen.queryByText("—")).not.toBeInTheDocument();
		expect(
			screen.getByRole("columnheader", { name: "Detail" }).className,
		).not.toContain("hidden");
		// Below sm the When column folds into the market cell (stacked tape), so
		// the decision time stays readable on a phone (bug.5146, task.1791071170).
		expect(
			screen.getByText("Celtics vs Heat").closest("td")?.querySelector("time"),
		).not.toBeNull();
	});

	it("renders neutral Active · idle when maker is ENABLED with fresh heartbeat and old attempts, and red Stalled when heartbeat fails", async () => {
		const nowMs = Date.now();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/api/v1/poly/copy-trade/attempts")) {
					return new Response(
						JSON.stringify({
							billing_account_id: "acct-1",
							mode: "live",
							outcome: "all",
							target_id: null,
							since: null,
							until: null,
							captured_at: new Date(nowMs).toISOString(),
							limit: 20,
							attempts: [
								{
									attempt_id: "a1",
									decided_at: new Date(nowMs - 1_200_000).toISOString(),
									target_id: "00000000-0000-0000-0000-000000000000",
									fill_id: "s:decision:1",
									market_id: `prediction-market:polymarket:0x${"a1".repeat(32)}`,
									market_title: "Celtics vs Heat",
									outcome_label: null,
									mode: "live",
									algorithm: {
										availability: "unavailable",
										reason: "not_captured",
									},
									decision: { outcome: "placed", reason: "quoted" },
									intended: {
										side: "BUY",
										token_id: null,
										limit_price: null,
										size_usdc: 5,
										position_branch: null,
										target_position_usdc: null,
									},
									executed: {
										availability: "no_order_placed",
										reason: "decision_skipped",
									},
									mark: {
										availability: "unavailable",
										reason: "no_token_id_on_attempt",
									},
									outcome_resolution: {
										availability: "unavailable",
										reason: "no_token_id_on_attempt",
									},
								},
							],
							next_cursor: null,
							truncated: false,
							freshness: {
								most_recent_attempt_at: new Date(
									nowMs - 1_200_000,
								).toISOString(),
								staleness_seconds: 1200,
								status: "stale",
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
				}
				return new Response("Not found", { status: 404 });
			}),
		);

		const client = new QueryClient({
			defaultOptions: {
				queries: { retry: false },
				mutations: { retry: false },
			},
		});
		client.setQueryData(["account-algorithms", "owner", "user-1"], {
			billing_account_id: "acct-1",
			environment: "production",
			evaluatedAt: new Date(nowMs).toISOString(),
			complete: true,
			algorithms: [
				{
					assignmentId: "market-maker:production",
					algorithmId: "poly.market-maker.two-sided",
					desiredEnabled: true,
					revision: 1,
					configStatus: "available",
					effectiveConfig: VALID_POLICY,
					riskStartMs: 1_700_000_000_000,
					stopStatus: null,
					stopObservedAt: null,
					observation: {
						observedRevision: 1,
						leaderEpoch: 1,
						buildSha: "abc123",
						status: "ENABLED",
						observedAt: new Date(nowMs - 2_000).toISOString(),
						freshUntil: new Date(
							nowMs + MAKER_OBSERVATION_TTL_MS,
						).toISOString(),
						availabilityReason: null,
					},
				},
			],
		});

		const { rerender } = render(
			<QueryClientProvider client={client}>
				<DashboardPrincipalProvider principalId="user-1">
					<MakerActivityCard />
				</DashboardPrincipalProvider>
			</QueryClientProvider>,
		);

		const idleBadge = await screen.findByText(/Active · idle · 20m ago/);
		expect(idleBadge.className).not.toContain("text-destructive");
		expect(screen.queryByText(/Stale ·/)).not.toBeInTheDocument();

		client.setQueryData(["account-algorithms", "owner", "user-1"], {
			billing_account_id: "acct-1",
			environment: "production",
			evaluatedAt: new Date(nowMs).toISOString(),
			complete: true,
			algorithms: [
				{
					assignmentId: "market-maker:production",
					algorithmId: "poly.market-maker.two-sided",
					desiredEnabled: true,
					revision: 1,
					configStatus: "available",
					effectiveConfig: VALID_POLICY,
					riskStartMs: 1_700_000_000_000,
					stopStatus: null,
					stopObservedAt: null,
					observation: {
						observedRevision: 1,
						leaderEpoch: 1,
						buildSha: "abc123",
						status: "ENABLED",
						observedAt: new Date(nowMs - 60_000).toISOString(),
						freshUntil: new Date(nowMs - 30_000).toISOString(),
						availabilityReason: "stale",
					},
				},
			],
		});
		rerender(
			<QueryClientProvider client={client}>
				<DashboardPrincipalProvider principalId="user-1">
					<MakerActivityCard />
				</DashboardPrincipalProvider>
			</QueryClientProvider>,
		);

		const stalledBadge = await screen.findByText(/Stalled · 20m ago/);
		expect(stalledBadge.className).toContain("text-destructive");
	});

	it("tracks ?algo= focus in MakerActivityCard instead of hardcoding market-maker (task.1791071362)", async () => {
		window.history.replaceState(null, "", "/dashboard?algo=poly.rewards-maker");
		const fetchMock = vi.fn(async () => {
			return new Response(
				JSON.stringify({
					billing_account_id: "acct-1",
					mode: "paper",
					outcome: "all",
					target_id: null,
					since: null,
					until: null,
					captured_at: "2026-12-27T00:00:00.000Z",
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
				"/api/v1/poly/copy-trade/attempts?limit=20&algorithm_id=poly.rewards-maker&outcome=all",
				expect.any(Object),
			);
		});
		expect(screen.getByText("Rewards maker Activity")).toBeInTheDocument();
	});

	it("displays live codeVersion (or Unavailable when absent) instead of hardcoded v0 · Rewards (task.1791071362)", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/api/v1/poly/wallet/grants")) {
					return new Response(
						JSON.stringify({ connected: false, grant: null }),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				if (url.includes("/api/v1/poly/account/algorithms")) {
					return new Response(
						JSON.stringify({
							billing_account_id: "acct-1",
							environment: "production",
							evaluatedAt: "2026-12-27T00:00:00.000Z",
							complete: true,
							algorithms: [
								{
									assignmentId: "rewards-maker:production",
									algorithmId: REWARDS_MAKER_ALGORITHM_ID,
									codeVersion: "rewards-maker/v2",
									desiredEnabled: false,
									revision: 1,
									configStatus: "available",
									effectiveConfig: {
										market: {
											kind: "rewards_ranked_universe",
											version: "rewards-ranker/v1",
											liveSlots: 3,
											paperSlots: 0,
										},
										config: {
											sizeShares: 10,
											marketCapUsd: 25,
											minMid: 0.15,
											maxMid: 0.85,
											maxSpreadCents: 6,
											offsetFromMidCents: 1,
											minHoursToExpiry: 2,
											weatherFloorBufferC: 1,
											maxWeatherBookAgeSec: 900,
										},
										maxMarkets: 3,
										risk: {
											nightLossStopUsd: 25,
											lossBudgetUsd: 100,
											maxOpenCostUsd: 150,
										},
									},
									riskStartMs: 1_700_000_000_000,
									stopStatus: "confirmed",
									stopObservedAt: "2026-12-27T00:00:00.000Z",
									observation: null,
								},
							],
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response("Not found", { status: 404 });
			}),
		);

		renderWithQuery(<AlgorithmControlsPanel principalId="user-1" />);
		fireEvent.click(await screen.findByRole("button", { name: "Config" }));
		expect(
			screen.getByRole("status", { name: "Algorithm version" }),
		).toHaveTextContent("rewards-maker/v2");
		expect(screen.queryByText("v0 · Rewards")).not.toBeInTheDocument();
	});
});
