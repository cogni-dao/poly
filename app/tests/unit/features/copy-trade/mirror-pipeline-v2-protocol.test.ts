// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5080 — fill-driven protocol seam of the mirror pipeline.
 *
 * EXCHANGE_FROM_FILL: the intent carries the target fill's emitter
 * (`fill.attributes.exchange`) so the adapter takes the protocol from it with no
 * market lookup. V2_PLACEMENT_SWITCH: with `v2PlacementEnabled: false` a fill
 * whose emitter is a Protocol V2 exchange is decided and recorded as
 * `skipped / protocol_v2_placement_disabled` before any planning read or
 * placement; the same switch never touches a CTF-emitter fill.
 */

import {
	type Fill,
	type LoggerPort,
	noopMetrics,
	type OrderIntent,
	type OrderReceipt,
} from "@cogni/poly-market-provider";
import {
	POLYGON_POLYMARKET_EXCHANGE_V2,
	POLYGON_POLYMARKET_EXCHANGE_V3,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { describe, expect, it, vi } from "vitest";
import { buildMirrorTargetConfig } from "@/bootstrap/jobs/copy-trade-mirror.job";
import { runMirrorTick } from "@/features/copy-trade/mirror-pipeline";
import type {
	OrderLedger,
	TenantOrderLedger,
	TenantScopedRecordDecisionInput,
} from "@/features/trading/order-ledger.types";

const WALLET = "0x2005d16a00000000000000000000000000000000";
const OBSERVED_AT = "2026-10-07T00:00:00.000Z";

const target = buildMirrorTargetConfig({
	targetWallet: WALLET,
	billingAccountId: "billing-1",
	createdByUserId: "user-1",
	sizingPolicyKind: "mirror_fill_exact",
});

/** A Protocol V2 position id (PositionManager layout) and a Conditional Tokens id. */
const V2_ASSET = (
	(1n << 248n) |
	(0xabcdef0123456789n << 120n) |
	(2n << 104n) |
	1n
).toString();
const CTF_ASSET = "4242424242424242424242424242424242424242";

function fillOn(
	exchange: string | undefined,
	side: "BUY" | "SELL",
	asset = side === "BUY" && exchange === POLYGON_POLYMARKET_EXCHANGE_V2
		? CTF_ASSET
		: V2_ASSET,
): Fill {
	return {
		target_wallet: WALLET,
		fill_id: `chain:tx:0:${side}`,
		source: "chain",
		market_id: "prediction-market:polymarket:condition",
		outcome: "YES",
		side,
		price: 0.5,
		size_usdc: 5,
		observed_at: OBSERVED_AT,
		// The real chain-source fill shape (bug.5079): `exchange` is `log.address`
		// lower-cased, `protocol` its registry lookup.
		attributes: {
			asset,
			condition_id: "condition",
			end_date: "2027-10-07T00:00:00.000Z",
			transaction_hash: "0xtx",
			log_index: 0,
			block_number: "1001",
			...(exchange
				? {
						exchange: exchange.toLowerCase(),
						protocol: exchange === POLYGON_POLYMARKET_EXCHANGE_V3 ? "pm_v2" : "ctf",
					}
				: {}),
		},
	};
}

function recordingLogger(entries: Record<string, unknown>[]): LoggerPort {
	const build = (bindings: Record<string, unknown>): LoggerPort => {
		const sink = (obj: Record<string, unknown>) => {
			entries.push({ ...bindings, ...obj });
		};
		return {
			debug: sink,
			info: sink,
			warn: sink,
			error: sink,
			child: (b) => build({ ...bindings, ...b }),
		} as LoggerPort;
	};
	return build({});
}

function harness(args: {
	fill: Fill;
	v2PlacementEnabled?: boolean;
	placeIntent?: (intent: OrderIntent) => Promise<OrderReceipt>;
}) {
	const decisions: TenantScopedRecordDecisionInput[] = [];
	const inserted: OrderIntent[] = [];
	const logs: Record<string, unknown>[] = [];
	const noop = async () => undefined;
	const tenant = {
		snapshotState: async () => ({
			today_spent_usdc: 0,
			fills_last_hour: 0,
			already_placed_ids: [],
			placed_fill_ids: [],
			position_aggregates: [],
		}),
		cumulativeIntentForMarketToken: async () => 0,
		findOpenForMarket: async () => [],
		insertPending: async (input: { intent: OrderIntent }) => {
			inserted.push(input.intent);
			return "live" as const;
		},
		recordDecision: async (d: TenantScopedRecordDecisionInput) => {
			decisions.push(d);
		},
		markOrderId: noop,
		markError: noop,
		markCanceled: noop,
	} as unknown as TenantOrderLedger;
	const ledger = { forTenant: () => tenant } as unknown as OrderLedger;
	const getTargetPortfolioCurrentValue = vi.fn(async () => {
		throw new Error("the portfolio read must not run before the protocol gate");
	});
	const acceptedReceipt = (id: string): OrderReceipt => ({
		order_id: "0xorder",
		client_order_id: id as `0x${string}`,
		status: "open",
		filled_size_usdc: 0,
		submitted_at: "2026-10-07T00:00:06.000Z",
	});
	const placeIntent = vi.fn(
		args.placeIntent ??
			(async (intent: OrderIntent) =>
				acceptedReceipt(intent.client_order_id)),
	);
	// The SELL-to-close seam: a held position of 10 shares on the fill's token.
	const closePosition = vi.fn(
		async (params: { client_order_id: `0x${string}` }) =>
			acceptedReceipt(params.client_order_id),
	);
	const run = () =>
		runMirrorTick({
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			targetRowId: "target-row-1",
			assignmentId: "target:2026-10-07T00:00:00.000Z",
			isAssignmentCurrent: async () => true,
			source: {
				fetchSince: async () => ({ fills: [args.fill], newSince: 1 }),
			},
			ledger,
			getExecutionMode: async () => "live" as const,
			placeIntent,
			target,
			getCursor: () => undefined,
			setCursor: () => undefined,
			logger: recordingLogger(logs),
			metrics: noopMetrics,
			clock: () => new Date("2026-10-07T00:00:05.000Z"),
			getMarketConstraints: async () => ({
				minShares: 1,
				minUsdcNotional: 1,
				tickSize: 0.001,
			}),
			closePosition,
			getOperatorPositions: async () => [
				{ asset: V2_ASSET, size: 10 },
				{ asset: CTF_ASSET, size: 10 },
			],
			getTargetPortfolioCurrentValue,
			getMirrorPortfolioSnapshot: async () => ({
				currentValueUsdc: 100,
				positions: [],
			}),
			orderRouting: { v2PlacementEnabled: args.v2PlacementEnabled ?? true },
		});
	return {
		run,
		decisions,
		inserted,
		logs,
		placeIntent,
		closePosition,
		getTargetPortfolioCurrentValue,
	};
}

describe("mirror pipeline — V2_PLACEMENT_SWITCH (bug.5080)", () => {
	it("records a V2-emitter BUY as skipped/protocol_v2_placement_disabled BEFORE the portfolio read, and never places", async () => {
		const h = harness({
			fill: fillOn(POLYGON_POLYMARKET_EXCHANGE_V3, "BUY"),
			v2PlacementEnabled: false,
		});

		await h.run();

		expect(h.getTargetPortfolioCurrentValue).not.toHaveBeenCalled();
		expect(h.placeIntent).not.toHaveBeenCalled();
		expect(h.inserted).toHaveLength(0);
		expect(h.decisions).toHaveLength(1);
		expect(h.decisions[0]).toMatchObject({
			outcome: "skipped",
			reason: "protocol_v2_placement_disabled",
			fill_id: "chain:tx:0:BUY",
		});
		expect(
			h.logs.find((l) => l.reason === "protocol_v2_placement_disabled"),
		).toMatchObject({
			event: "poly.mirror.decision",
			outcome: "skipped",
			protocol: "pm_v2",
			exchange: POLYGON_POLYMARKET_EXCHANGE_V3.toLowerCase(),
		});
	});

	it("gates on the token-id layout when the fill carries no emitter", async () => {
		const h = harness({
			fill: fillOn(undefined, "BUY", V2_ASSET),
			v2PlacementEnabled: false,
		});
		await h.run();
		expect(h.decisions[0]).toMatchObject({
			reason: "protocol_v2_placement_disabled",
		});
	});

	it("never gates a V2 SELL: the close is actually placed, carrying the fill's protocol and emitter", async () => {
		const h = harness({
			fill: fillOn(POLYGON_POLYMARKET_EXCHANGE_V3, "SELL"),
			v2PlacementEnabled: false,
		});

		await h.run();

		expect(
			h.decisions.some((d) => d.reason === "protocol_v2_placement_disabled"),
		).toBe(false);
		expect(h.closePosition).toHaveBeenCalledOnce();
		expect(h.closePosition.mock.calls[0]?.[0]).toMatchObject({
			tokenId: V2_ASSET,
			protocol: "pm_v2",
			exchange: POLYGON_POLYMARKET_EXCHANGE_V3.toLowerCase(),
		});
	});

	it("never blocks a CTF-emitter fill, or any fill while the switch is on or unset", async () => {
		for (const [exchange, enabled] of [
			[POLYGON_POLYMARKET_EXCHANGE_V2, false],
			[POLYGON_POLYMARKET_EXCHANGE_V3, true],
			[POLYGON_POLYMARKET_EXCHANGE_V3, undefined],
		] as const) {
			const h = harness({
				fill: fillOn(exchange, "BUY"),
				...(enabled !== undefined ? { v2PlacementEnabled: enabled } : {}),
			});
			await h.run();
			expect(
				h.decisions.some((d) => d.reason === "protocol_v2_placement_disabled"),
			).toBe(false);
			// Not merely "not skipped for this reason": the order is placed.
			expect(h.placeIntent).toHaveBeenCalledOnce();
		}
	});

	it("places a CTF SELL close with its protocol while the switch is off", async () => {
		const h = harness({
			fill: fillOn(POLYGON_POLYMARKET_EXCHANGE_V2, "SELL", CTF_ASSET),
			v2PlacementEnabled: false,
		});

		await h.run();

		expect(h.closePosition).toHaveBeenCalledOnce();
		expect(h.closePosition.mock.calls[0]?.[0]).toMatchObject({
			tokenId: CTF_ASSET,
			protocol: "ctf",
		});
	});
});

describe("mirror pipeline — EXCHANGE_FROM_FILL (bug.5080)", () => {
	it("fails closed, logged, when the emitter and the token-id layout disagree", async () => {
		// ExchangeV3 emitted, but the asset has the Conditional Tokens layout.
		const h = harness({
			fill: fillOn(POLYGON_POLYMARKET_EXCHANGE_V3, "BUY", CTF_ASSET),
		});

		await h.run();

		expect(h.placeIntent).not.toHaveBeenCalled();
		expect(h.decisions[0]).toMatchObject({
			outcome: "skipped",
			reason: "protocol_unavailable",
		});
		expect(
			h.logs.find((l) => l.reason === "protocol_unavailable"),
		).toMatchObject({ protocol_detail: "protocol_mismatch" });
	});

	it.each([
		["an emitter outside the registry", "0x1234567890123456789012345678901234567890", V2_ASSET, "unknown_exchange"],
		["no emitter and an unusable asset", undefined, "token-1", "no_signal"],
	] as const)("fails closed on %s", async (_name, exchange, asset, detail) => {
		const fill = fillOn(undefined, "BUY", asset);
		if (exchange) fill.attributes = { ...fill.attributes, exchange };
		const h = harness({ fill });

		await h.run();

		expect(h.placeIntent).not.toHaveBeenCalled();
		expect(h.decisions[0]).toMatchObject({ reason: "protocol_unavailable" });
		expect(h.logs.find((l) => l.reason === "protocol_unavailable")).toMatchObject({
			protocol_detail: detail,
		});
	});

	it("stamps the decided protocol and the emitter onto the placed intent", async () => {
		const h = harness({ fill: fillOn(POLYGON_POLYMARKET_EXCHANGE_V3, "BUY") });

		await h.run();

		expect(h.inserted).toHaveLength(1);
		expect(h.inserted[0]?.attributes).toMatchObject({
			token_id: V2_ASSET,
			protocol: "pm_v2",
			exchange: POLYGON_POLYMARKET_EXCHANGE_V3.toLowerCase(),
		});
		expect(h.placeIntent).toHaveBeenCalledOnce();
	});

	it("derives the protocol from the token-id layout when the fill has no emitter", async () => {
		const h = harness({ fill: fillOn(undefined, "BUY", V2_ASSET) });
		await h.run();
		expect(h.inserted[0]?.attributes).toMatchObject({ protocol: "pm_v2" });
	});
});
