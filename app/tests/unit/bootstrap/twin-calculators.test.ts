// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `poly.twin-hosted-delta@1` and `poly.twin-hosted-delta@2`
 * (`task.1791071234`):
 *   - `@2` `24h` and `7d` window acceptance, `windowSeconds`, `unitFor`, and `fetchStamp(window)`
 *   - Cross-window stamp span refusal (7d stamp rejected on 24h request & 24h stamp rejected on 7d request)
 *   - `source_off_in_window`, `stamp_window_stale`, `cohort_skew`, and side refusal checks
 *   - `@1` backward compatibility (rejects `window` param and 24h stamps; keeps 7d window)
 */
import type {
	PolyAccountAlgorithmNetPnlResponse,
	PolyMakerTwinSettled,
	PolyMakerTwinSource,
} from "@cogni/poly-node-contracts";
import type { CalculatorContext } from "@cogni-dao/metrics";
import { describe, expect, it, vi } from "vitest";
import {
	compareTwinSettled,
	createTwinHostedDeltaCalculator,
	createTwinHostedDeltaV2Calculator,
	isTwinStampWindow,
	TWIN_COHORT_MAX_GAP_MS,
	TWIN_HOSTED_DELTA_CALCULATOR_ID,
	TWIN_HOSTED_DELTA_V2_CALCULATOR_ID,
	TWIN_STAMP_MAX_LAG_MS,
	TwinHostedDeltaParamsSchema,
	TwinHostedDeltaV2ParamsSchema,
	TwinHostedDeltaWindowSchema,
} from "@/bootstrap/capabilities/twin-calculators";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const END_MS = Date.parse("2026-12-24T10:00:00.000Z");
const MAKER = "poly.market-maker.two-sided";
const TWIN_ACCOUNT = "6ff6ea71-3a86-4a65-b3ed-435df1e27b0d";

function makeSettled(
	hoursBack: number,
	over: Partial<PolyMakerTwinSettled> = {},
): PolyMakerTwinSettled {
	return {
		window_start: new Date(END_MS - hoursBack * HOUR).toISOString(),
		window_end: new Date(END_MS).toISOString(),
		read_at: new Date(END_MS + 60_000).toISOString(),
		outcomes_as_of: new Date(END_MS).toISOString(),
		modes: ["live"],
		markets: 4,
		fills: 20,
		net_pnl_usdc: -1.5,
		lookback_complete: true,
		fill_size_unknown: 0,
		unknown_fee_fills: 0,
		net_short_tokens: 0,
		outcome_conflicts: 0,
		...over,
	};
}

function makeStamp(settled: PolyMakerTwinSettled | null): PolyMakerTwinSource {
	return {
		control: { revision: 12, desired_enabled: true, policy: null },
		policy_hash: `sha256:${"a".repeat(64)}`,
		version: {
			key: {
				algorithm_id: MAKER,
				planner_digest: "b".repeat(40),
				config_hash: `sha256:${"c".repeat(64)}`,
			},
			state: "known",
			reason: null,
		},
		settled,
		settled_reason: settled ? null : "settled_timeout",
	};
}

function makeAggregate(
	settled: PolyMakerTwinSettled,
): PolyAccountAlgorithmNetPnlResponse {
	return {
		billing_account_id: TWIN_ACCOUNT,
		algorithm_id: MAKER,
		window_start: settled.window_start,
		window_end: settled.window_end,
		lookback_start: new Date(END_MS - 30 * DAY).toISOString(),
		read_at: settled.read_at,
		outcomes_as_of: settled.outcomes_as_of,
		modes: [...settled.modes],
		settled: {
			markets: settled.markets,
			fills: settled.fills,
			buy_cost_usdc: 10,
			sell_proceeds_usdc: 0,
			settlement_usdc: 10 + (settled.net_pnl_usdc ?? 0),
			fees_usdc: 0,
			net_pnl_usdc: settled.net_pnl_usdc,
			maker_fills: settled.fills,
			recorded_fee_fills: settled.fills,
			unknown_fee_fills: settled.unknown_fee_fills,
			fill_size_unknown: settled.fill_size_unknown,
			net_short_tokens: settled.net_short_tokens,
			outcome_conflicts: settled.outcome_conflicts,
			lookback_truncated: 0,
			lookback_complete: settled.lookback_complete,
		},
		open: {
			markets: 0,
			cost_usdc: 0,
		},
		orders: {
			placed: settled.fills,
			taker: 0,
			unproven: 0,
		},
		spine: "poly_copy_trade_fills",
	};
}

function makeCtx(hoursBack: number, endMs = END_MS): CalculatorContext {
	return {
		window: {
			start: new Date(endMs - hoursBack * HOUR).toISOString(),
			end: new Date(endMs).toISOString(),
		},
		signal: new AbortController().signal,
		budget: {
			timeoutMs: 16_000,
			maxSourceCalls: 3,
			maxRows: 20_000,
			maxResponseBytes: 1024 * 1024,
		},
		read: (source) =>
			source(new AbortController().signal, {
				timeoutMs: 16_000,
				maxSourceCalls: 3,
				maxRows: 20_000,
				maxResponseBytes: 1024 * 1024,
			}),
	};
}

describe("twin-hosted-delta schemas and window helpers", () => {
	it("exposes @1 and @2 ids and validates strict param schemas", () => {
		expect(TWIN_HOSTED_DELTA_CALCULATOR_ID).toBe("poly.twin-hosted-delta@1");
		expect(TWIN_HOSTED_DELTA_V2_CALCULATOR_ID).toBe("poly.twin-hosted-delta@2");
		expect(TwinHostedDeltaWindowSchema.options).toEqual(["24h", "7d"]);

		expect(
			TwinHostedDeltaParamsSchema.safeParse({
				algorithm_id: MAKER,
				twin_billing_account_id: TWIN_ACCOUNT,
				output: "fills_abs_delta",
			}).success,
		).toBe(true);
		expect(
			TwinHostedDeltaParamsSchema.safeParse({
				algorithm_id: MAKER,
				twin_billing_account_id: TWIN_ACCOUNT,
				output: "fills_abs_delta",
				window: "24h",
			}).success,
		).toBe(false);

		expect(
			TwinHostedDeltaV2ParamsSchema.safeParse({
				algorithm_id: MAKER,
				twin_billing_account_id: TWIN_ACCOUNT,
				output: "net_pnl_abs_delta",
				window: "24h",
			}).success,
		).toBe(true);
		expect(
			TwinHostedDeltaV2ParamsSchema.safeParse({
				algorithm_id: MAKER,
				twin_billing_account_id: TWIN_ACCOUNT,
				output: "net_pnl_abs_delta",
				window: "12h",
			}).success,
		).toBe(false);
		expect(
			TwinHostedDeltaV2ParamsSchema.safeParse({
				algorithm_id: MAKER,
				twin_billing_account_id: TWIN_ACCOUNT,
				output: "net_pnl_abs_delta",
			}).success,
		).toBe(false);
	});

	it("validates exact window spans and whole UTC hour boundaries", () => {
		const w7d = {
			window_start: new Date(END_MS - 7 * DAY).toISOString(),
			window_end: new Date(END_MS).toISOString(),
		};
		const w24h = {
			window_start: new Date(END_MS - DAY).toISOString(),
			window_end: new Date(END_MS).toISOString(),
		};
		expect(isTwinStampWindow(w7d)).toBe(true);
		expect(isTwinStampWindow(w7d, 168)).toBe(true);
		expect(isTwinStampWindow(w7d, 24)).toBe(false);
		expect(isTwinStampWindow(w24h, 24)).toBe(true);
		expect(isTwinStampWindow(w24h)).toBe(false);
		expect(
			isTwinStampWindow(
				{
					window_start: new Date(END_MS - DAY + 60_000).toISOString(),
					window_end: new Date(END_MS + 60_000).toISOString(),
				},
				24,
			),
		).toBe(false);
	});

	it("checks compareTwinSettled for 24h/7d acceptance, cross-window mismatch, source_off_in_window, staleness, and cohort skew", () => {
		const src24 = makeSettled(24, { fills: 15, net_pnl_usdc: -2 });
		const twin24 = makeSettled(24, {
			modes: ["paper"],
			fills: 18,
			net_pnl_usdc: 1.25,
		});
		expect(
			compareTwinSettled({
				output: "net_pnl_abs_delta",
				source: src24,
				twin: twin24,
				engineEndMs: END_MS,
				sourceOffMs: 0,
				windowHours: 24,
			}),
		).toEqual({ status: "ok", value: 3.25, signed: 3.25 });

		// Cross-window refusals (source span mismatch and twin span mismatch)
		expect(
			compareTwinSettled({
				output: "fills_abs_delta",
				source: makeSettled(168),
				twin: twin24,
				engineEndMs: END_MS,
				sourceOffMs: 0,
				windowHours: 24,
			}),
		).toEqual({
			status: "refused",
			refusal: {
				reason: "incomplete_or_invalid_source",
				detail: "stamp_window_invalid",
			},
		});
		expect(
			compareTwinSettled({
				output: "fills_abs_delta",
				source: src24,
				twin: makeSettled(168, { modes: ["paper"] }),
				engineEndMs: END_MS,
				sourceOffMs: 0,
				windowHours: 24,
			}),
		).toEqual({
			status: "refused",
			refusal: {
				reason: "incomplete_or_invalid_source",
				detail: "twin_window_mismatch",
			},
		});
		expect(
			compareTwinSettled({
				output: "fills_abs_delta",
				source: src24,
				twin: makeSettled(168, { modes: ["paper"] }),
				engineEndMs: END_MS,
				sourceOffMs: 0,
				windowHours: 168,
			}),
		).toEqual({
			status: "refused",
			refusal: {
				reason: "incomplete_or_invalid_source",
				detail: "stamp_window_invalid",
			},
		});
		expect(isTwinStampWindow(src24, 0)).toBe(false);
		expect(isTwinStampWindow(src24, Number.NaN)).toBe(false);

		// source_off_in_window (even 1 ms)
		expect(
			compareTwinSettled({
				output: "fills_abs_delta",
				source: src24,
				twin: twin24,
				engineEndMs: END_MS,
				sourceOffMs: 1,
				windowHours: 24,
			}),
		).toEqual({
			status: "refused",
			refusal: {
				reason: "incomplete_or_invalid_source",
				detail: "source_off_in_window",
			},
		});

		// Stale stamp (> 2h lag)
		expect(
			compareTwinSettled({
				output: "fills_abs_delta",
				source: src24,
				twin: twin24,
				engineEndMs: END_MS + TWIN_STAMP_MAX_LAG_MS + 1,
				sourceOffMs: 0,
				windowHours: 24,
			}),
		).toEqual({
			status: "refused",
			refusal: {
				reason: "history_unavailable",
				detail: "stamp_window_stale",
			},
		});

		// Cohort skew (> 15m read gap)
		expect(
			compareTwinSettled({
				output: "fills_abs_delta",
				source: src24,
				twin: makeSettled(24, {
					modes: ["paper"],
					read_at: new Date(
						Date.parse(src24.read_at) + TWIN_COHORT_MAX_GAP_MS + 1,
					).toISOString(),
				}),
				engineEndMs: END_MS,
				sourceOffMs: 0,
				windowHours: 24,
			}),
		).toEqual({
			status: "refused",
			refusal: {
				reason: "incomplete_or_invalid_source",
				detail: "cohort_skew",
			},
		});
	});
});

describe("createTwinHostedDeltaV2Calculator and @1 backward compatibility", () => {
	it("computes 24h and 7d deltas with dynamic windowSeconds, unitFor, and window param propagation", async () => {
		const src24 = makeSettled(24, { fills: 12, net_pnl_usdc: -1.25 });
		const twin24 = makeSettled(24, {
			modes: ["paper"],
			fills: 17,
			net_pnl_usdc: 0.75,
		});
		const src7 = makeSettled(168, { fills: 40, net_pnl_usdc: -3.5 });
		const twin7 = makeSettled(168, {
			modes: ["paper"],
			fills: 45,
			net_pnl_usdc: -1.0,
		});
		const fetchStamp = vi.fn(async (window: "24h" | "7d") => ({
			status: "ok" as const,
			stamp: makeStamp(window === "24h" ? src24 : src7),
		}));
		const readTwin = vi.fn(async (req: { windowStart: string }) => ({
			status: "ok" as const,
			aggregate: makeAggregate(
				req.windowStart === src24.window_start ? twin24 : twin7,
			),
		}));
		const readJournal = vi.fn(async () => ({
			rows: [
				{
					startedAt: END_MS - 8 * DAY,
					lastSeenAt: END_MS,
					state: "match" as const,
					reason: null,
				},
			],
			firstStartedAtMs: END_MS - 8 * DAY,
		}));
		const calc = createTwinHostedDeltaV2Calculator({
			environment: "preview",
			sourceEnvironment: "production",
			fetchStamp,
			readTwin,
			readJournal,
		});

		const p24 = {
			algorithm_id: MAKER,
			twin_billing_account_id: TWIN_ACCOUNT,
			output: "fills_abs_delta",
			window: "24h",
		};
		const p7 = {
			algorithm_id: MAKER,
			twin_billing_account_id: TWIN_ACCOUNT,
			output: "net_pnl_abs_delta",
			window: "7d",
		};
		expect(calc.id).toBe("poly.twin-hosted-delta@2");
		expect(calc.windowSeconds(p24)).toBe(86_400);
		expect(calc.windowSeconds(p7)).toBe(7 * 86_400);
		expect(calc.unitFor?.(p24)).toBe("fills");
		expect(calc.unitFor?.(p7)).toBe("usdc");

		const s24 = await calc.compute(p24, makeCtx(24));
		expect(fetchStamp).toHaveBeenCalledWith("24h");
		expect(readTwin).toHaveBeenCalledWith({
			billingAccountId: TWIN_ACCOUNT,
			algorithmId: MAKER,
			windowStart: src24.window_start,
			windowEnd: src24.window_end,
		});
		expect(readJournal).toHaveBeenCalledWith({
			billingAccountId: TWIN_ACCOUNT,
			environment: "preview",
			algorithmId: MAKER,
			startMs: Date.parse(src24.window_start),
			endMs: Date.parse(src24.window_end),
		});
		expect(s24.complete).toBe(true);
		expect(s24.unit).toBe("fills");
		expect(s24.value).toBe(5);
		expect(s24.evidenceRefs).toContain("window=24h");
		expect(s24.evidenceRefs).toContain("signed_delta=5");

		const s7 = await calc.compute(p7, makeCtx(168));
		expect(fetchStamp).toHaveBeenCalledWith("7d");
		expect(readTwin).toHaveBeenCalledWith({
			billingAccountId: TWIN_ACCOUNT,
			algorithmId: MAKER,
			windowStart: src7.window_start,
			windowEnd: src7.window_end,
		});
		expect(readJournal).toHaveBeenCalledWith({
			billingAccountId: TWIN_ACCOUNT,
			environment: "preview",
			algorithmId: MAKER,
			startMs: Date.parse(src7.window_start),
			endMs: Date.parse(src7.window_end),
		});
		expect(s7.complete).toBe(true);
		expect(s7.unit).toBe("usdc");
		expect(s7.value).toBe(2.5);
		expect(s7.evidenceRefs).toContain("window=7d");
		expect(s7.evidenceRefs).toContain("signed_delta=2.5");
	});

	it("refuses cross-window stamps before reading twin or journal", async () => {
		const readTwin = vi.fn();
		const readJournal = vi.fn();
		const calc = createTwinHostedDeltaV2Calculator({
			environment: "preview",
			sourceEnvironment: "production",
			fetchStamp: async (window) => ({
				status: "ok",
				stamp: makeStamp(makeSettled(window === "24h" ? 168 : 24)),
			}),
			readTwin,
			readJournal,
		});

		const r24 = await calc.compute(
			{
				algorithm_id: MAKER,
				twin_billing_account_id: TWIN_ACCOUNT,
				output: "fills_abs_delta",
				window: "24h",
			},
			makeCtx(24),
		);
		expect(r24.complete).toBe(false);
		expect(r24.reason).toBe("incomplete_or_invalid_source");
		expect(r24.evidenceRefs).toContain("detail=stamp_window_invalid");

		const r7 = await calc.compute(
			{
				algorithm_id: MAKER,
				twin_billing_account_id: TWIN_ACCOUNT,
				output: "fills_abs_delta",
				window: "7d",
			},
			makeCtx(168),
		);
		expect(r7.complete).toBe(false);
		expect(r7.reason).toBe("incomplete_or_invalid_source");
		expect(r7.evidenceRefs).toContain("detail=stamp_window_invalid");

		expect(readTwin).not.toHaveBeenCalled();
		expect(readJournal).not.toHaveBeenCalled();
	});

	it("refuses source_off_in_window inside a 24h window and keeps @1 strictly 7d", async () => {
		const src24 = makeSettled(24);
		const calcV2 = createTwinHostedDeltaV2Calculator({
			environment: "preview",
			sourceEnvironment: "production",
			fetchStamp: async () => ({ status: "ok", stamp: makeStamp(src24) }),
			readTwin: async () => ({
				status: "ok",
				aggregate: makeAggregate(makeSettled(24, { modes: ["paper"] })),
			}),
			readJournal: async () => ({
				rows: [
					{
						startedAt: END_MS - 2 * HOUR,
						lastSeenAt: END_MS - HOUR,
						state: "source_off",
						reason: null,
					},
				],
				firstStartedAtMs: END_MS - 24 * HOUR,
			}),
		});
		const off = await calcV2.compute(
			{
				algorithm_id: MAKER,
				twin_billing_account_id: TWIN_ACCOUNT,
				output: "net_pnl_abs_delta",
				window: "24h",
			},
			makeCtx(24),
		);
		expect(off.complete).toBe(false);
		expect(off.reason).toBe("incomplete_or_invalid_source");
		expect(off.evidenceRefs).toContain("detail=source_off_in_window");

		const calcV1 = createTwinHostedDeltaCalculator({
			environment: "preview",
			sourceEnvironment: "production",
			fetchStamp: async () => ({ status: "ok", stamp: makeStamp(src24) }),
			readTwin: vi.fn(),
			readJournal: vi.fn(),
		});
		expect(calcV1.id).toBe("poly.twin-hosted-delta@1");
		expect(
			calcV1.windowSeconds({
				algorithm_id: MAKER,
				twin_billing_account_id: TWIN_ACCOUNT,
				output: "fills_abs_delta",
			}),
		).toBe(7 * 86_400);
		const v1Refused = await calcV1.compute(
			{
				algorithm_id: MAKER,
				twin_billing_account_id: TWIN_ACCOUNT,
				output: "fills_abs_delta",
			},
			makeCtx(168),
		);
		expect(v1Refused.complete).toBe(false);
		expect(v1Refused.evidenceRefs).toContain("detail=stamp_window_invalid");
		expect(v1Refused.evidenceRefs.some((r) => r.startsWith("window="))).toBe(
			false,
		);
	});

	it("preserves @2 window tags and refusal semantics for source/authority/timeout/failed errors", async () => {
		const p24 = {
			algorithm_id: MAKER,
			twin_billing_account_id: TWIN_ACCOUNT,
			output: "fills_abs_delta",
			window: "24h",
		};
		const fetchErr = createTwinHostedDeltaV2Calculator({
			environment: "preview",
			sourceEnvironment: "production",
			fetchStamp: async () => ({ status: "failed", reason: "http_503" }),
			readTwin: vi.fn(),
			readJournal: vi.fn(),
		});
		const rFetch = await fetchErr.compute(p24, makeCtx(24));
		expect(rFetch.reason).toBe("source_failed");
		expect(rFetch.evidenceRefs).toContain("window=24h");
		expect(rFetch.evidenceRefs).toContain("detail=http_503");

		const noSettled = createTwinHostedDeltaV2Calculator({
			environment: "preview",
			sourceEnvironment: "production",
			fetchStamp: async () => ({ status: "ok", stamp: makeStamp(null) }),
			readTwin: vi.fn(),
			readJournal: vi.fn(),
		});
		const rNoSettled = await noSettled.compute(p24, makeCtx(24));
		expect(rNoSettled.reason).toBe("source_failed");
		expect(rNoSettled.evidenceRefs).toContain("window=24h");
		expect(rNoSettled.evidenceRefs).toContain(
			"detail=source_settled:settled_timeout",
		);

		const makeWithTwinStatus = (
			status: "authority_unavailable" | "timeout" | "failed",
		) =>
			createTwinHostedDeltaV2Calculator({
				environment: "preview",
				sourceEnvironment: "production",
				fetchStamp: async () => ({
					status: "ok",
					stamp: makeStamp(makeSettled(24)),
				}),
				readTwin: async () => ({ status }),
				readJournal: vi.fn(),
			});
		const rAuth = await makeWithTwinStatus("authority_unavailable").compute(
			p24,
			makeCtx(24),
		);
		expect(rAuth.reason).toBe("metric_authority_unavailable");
		expect(rAuth.evidenceRefs).toContain("window=24h");
		const rTimeout = await makeWithTwinStatus("timeout").compute(
			p24,
			makeCtx(24),
		);
		expect(rTimeout.reason).toBe("source_timeout");
		await expect(
			makeWithTwinStatus("failed").compute(p24, makeCtx(24)),
		).rejects.toThrow("twin_hosted_delta_twin_read_failed");
	});
});
