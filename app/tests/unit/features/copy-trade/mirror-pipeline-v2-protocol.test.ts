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

function fillOn(exchange: string | undefined, side: "BUY" | "SELL"): Fill {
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
		attributes: {
			asset: "token-1",
			condition_id: "condition",
			end_date: "2027-10-07T00:00:00.000Z",
			transaction_hash: "0xtx",
			log_index: 0,
			block_number: "1001",
			...(exchange ? { exchange } : {}),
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
	const placeIntent = vi.fn(
		args.placeIntent ??
			(async () => {
				throw new Error("stop after insert");
			}),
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
			...(args.v2PlacementEnabled !== undefined
				? { v2PlacementEnabled: args.v2PlacementEnabled }
				: {}),
		});
	return { run, decisions, inserted, logs, placeIntent };
}

describe("mirror pipeline — V2_PLACEMENT_SWITCH (bug.5080)", () => {
	it.each(["BUY", "SELL"] as const)(
		"records a V2-emitter %s fill as skipped/protocol_v2_placement_disabled and never places",
		async (side) => {
			const h = harness({
				fill: fillOn(POLYGON_POLYMARKET_EXCHANGE_V3.toLowerCase(), side),
				v2PlacementEnabled: false,
			});

			await h.run();

			expect(h.placeIntent).not.toHaveBeenCalled();
			expect(h.inserted).toHaveLength(0);
			expect(h.decisions).toHaveLength(1);
			expect(h.decisions[0]).toMatchObject({
				outcome: "skipped",
				reason: "protocol_v2_placement_disabled",
				fill_id: `chain:tx:0:${side}`,
			});
			expect(
				h.logs.find((l) => l.reason === "protocol_v2_placement_disabled"),
			).toMatchObject({
				event: "poly.mirror.decision",
				outcome: "skipped",
				protocol: "pm_v2",
				exchange: POLYGON_POLYMARKET_EXCHANGE_V3.toLowerCase(),
			});
		},
	);

	it("never blocks a CTF-emitter fill, a fill with no emitter, or any fill while the switch is on", async () => {
		for (const [exchange, enabled] of [
			[POLYGON_POLYMARKET_EXCHANGE_V2, false],
			[undefined, false],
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
		}
	});
});

describe("mirror pipeline — EXCHANGE_FROM_FILL (bug.5080)", () => {
	it("stamps the target fill's emitter onto the placed intent", async () => {
		const h = harness({
			fill: fillOn(POLYGON_POLYMARKET_EXCHANGE_V3, "BUY"),
		});

		await h.run();

		expect(h.inserted).toHaveLength(1);
		expect(h.inserted[0]?.attributes).toMatchObject({
			token_id: "token-1",
			exchange: POLYGON_POLYMARKET_EXCHANGE_V3,
		});
		expect(h.placeIntent).toHaveBeenCalledOnce();
		expect(h.placeIntent.mock.calls[0]?.[0].attributes).toMatchObject({
			exchange: POLYGON_POLYMARKET_EXCHANGE_V3,
		});
	});
});
