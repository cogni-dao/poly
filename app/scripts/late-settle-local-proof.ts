// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Script: `app/scripts/late-settle-local-proof.ts`
 * Purpose: Local dev proof for task.1791071063. Runs the REAL late-settle tick
 *   (`runLateSettleTick`: trigger read, official finals, books, registry planner,
 *   ledger-first intents) against LIVE public Gamma + CLOB data for a fake
 *   assignment. The ledger is in memory and the venue only RECORDS intents:
 *   nothing is signed or sent (local machines are geoblocked anyway).
 * Usage (from app/): npx tsx scripts/late-settle-local-proof.ts [ticks=1] [maxFinalAgeSec=300]
 *   A large maxFinalAgeSec shows what the planner would bid on every current
 *   final; the shipped default (300 s) only bids inside the post-final window.
 * Side-effects: HTTPS GETs to gamma-api.polymarket.com and clob.polymarket.com.
 * @internal
 */

import type { OrderIntent, OrderReceipt } from "@cogni/poly-market-provider";
import { PolymarketSportsResultsClient } from "../../packages/poly-market-provider/src/adapters/polymarket/polymarket.sports-results";
import { resolveLateSettleLane } from "../src/bootstrap/jobs/late-settle.job";
import {
	createLateSettleMemory,
	type LateSettleLedgerPort,
	runLateSettleTick,
} from "../src/features/copy-trade/late-settle/runtime";
import type { LedgerRow } from "../src/features/trading";

const ticks = Number(process.argv[2] ?? 1);
const maxFinalAgeSec = Number(process.argv[3] ?? 300);

const lane = resolveLateSettleLane("candidate-a");
if (!lane.ok) throw new Error("candidate-a assignment missing");

const rows: LedgerRow[] = [];
const ledger: LateSettleLedgerPort = {
	async listRows(targetId) {
		return rows.filter((r) => r.target_id === targetId);
	},
	async claimPending(input) {
		if (rows.some((r) => r.target_id === input.target_id && r.fill_id === input.fill_id))
			return { inserted: false, mode: "live" };
		rows.push({
			target_id: input.target_id,
			fill_id: input.fill_id,
			observed_at: input.observed_at,
			client_order_id: input.intent.client_order_id,
			order_id: null,
			status: "pending",
			position_lifecycle: null,
			attributes: {
				size_usdc: input.intent.size_usdc,
				limit_price: input.intent.limit_price,
				token_id: input.intent.attributes?.token_id,
			},
			synced_at: null,
			created_at: new Date(),
			updated_at: new Date(),
			billing_account_id: "local-proof",
			mode: "live",
		});
		return { inserted: true, mode: "live" };
	},
	async markOrderId({ client_order_id, receipt }) {
		const r = rows.find((x) => x.client_order_id === client_order_id);
		if (r) {
			r.order_id = receipt.order_id;
			r.status = "open";
		}
	},
	async markError() {},
	async markCanceled({ client_order_id }) {
		const r = rows.find((x) => x.client_order_id === client_order_id);
		if (r) r.status = "canceled";
	},
	async recordDecision() {},
};

const intents: OrderIntent[] = [];
const venue = {
	async placeBuy(intent: OrderIntent): Promise<OrderReceipt> {
		intents.push(intent);
		return {
			order_id: `local-${intents.length}`,
			client_order_id: intent.client_order_id,
			status: "open",
			filled_size_usdc: 0,
			submitted_at: new Date().toISOString(),
		};
	},
	async cancelOrder() {},
	async getOrder(orderId: string) {
		return {
			found: {
				order_id: orderId,
				client_order_id: "local",
				status: "canceled" as const,
				filled_size_usdc: 0,
				submitted_at: new Date().toISOString(),
			},
		};
	},
};

const lines: Record<string, unknown>[] = [];
const logger = {
	info: (o: Record<string, unknown>) => lines.push(o),
	warn: (o: Record<string, unknown>) => lines.push(o),
	error: (o: Record<string, unknown>) => lines.push(o),
	debug: () => {},
	child: () => logger,
};

async function main(): Promise<void> {
	const memory = createLateSettleMemory();
	for (let i = 0; i < ticks; i += 1) {
		const result = await runLateSettleTick({
			assignment: {
				assignmentId: "late-settle:local-proof:v0",
				billingAccountId: "00000000-0000-4000-8000-000000000000",
				createdByUserId: "local-proof-user",
				config: { ...lane.config, maxFinalAgeSec },
			},
			client: new PolymarketSportsResultsClient(),
			ledger,
			venueFor: async () => venue,
			logger: logger as never,
			implementationRevision: "0".repeat(40),
			now: Date.now,
			memory,
		});
		const tick = lines.filter((l) => l.event === "poly.late_settle.tick").at(-1);
		console.log(
			JSON.stringify({
				tick: i + 1,
				at: new Date().toISOString(),
				placed: result.placed,
				refused: result.refused,
				reasons: result.plan?.reasonCounts ?? null,
				live_events: tick?.live_events,
				new_ended_events: tick?.new_ended_events,
				events_read: tick?.events_read,
				official_finals: tick?.official_finals,
				fresh_finals: tick?.fresh_finals,
				book_reads: tick?.book_reads,
				duration_ms: tick?.duration_ms,
			}),
		);
		if (i + 1 < ticks) await new Promise((r) => setTimeout(r, 5_000));
	}
	for (const l of lines.filter((x) => x.event === "poly.late_settle.refused")) {
		console.log(
			"refused",
			JSON.stringify({
				slug: l.event_slug,
				level: l.level,
				reason: l.reason,
				detail: l.detail,
				ask: l.ask,
				final_age_s: Math.round(Number(l.final_latency_ms) / 1000),
				score: l.result_score,
			}),
		);
	}
	for (const intent of intents) {
		const placed = lines.find(
			(l) =>
				l.event === "poly.late_settle.placed" &&
				l.client_order_id === intent.client_order_id,
		);
		console.log(
			"WOULD PLACE",
			JSON.stringify({
				slug: intent.attributes?.event_slug,
				outcome: intent.outcome,
				side: intent.side,
				limit_price: intent.limit_price,
				size_usdc: intent.size_usdc,
				placement: intent.attributes?.placement,
				post_only: intent.attributes?.post_only,
				allow_taker: intent.attributes?.allow_taker ?? null,
				algorithm_id: intent.attributes?.algorithm_id,
				token_id: intent.attributes?.token_id,
				final_latency_s: Math.round(Number(placed?.final_latency_ms) / 1000),
				uma: placed?.uma_resolution_status ?? null,
				score: placed?.result_score,
			}),
		);
	}
	console.log(`intents=${intents.length} ledger_rows=${rows.length}`);
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
