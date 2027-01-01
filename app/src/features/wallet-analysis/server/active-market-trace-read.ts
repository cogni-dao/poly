// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/active-market-trace-read`
 * Purpose: Bounded, RLS-protected, saved-facts read behind
 *   `poly.account.active-market-trace.v1`.
 * Scope: Database reads inside the caller's `REPEATABLE READ READ ONLY`
 *   transaction + pure projection via `projectAlgorithmMarketTrace` and
 *   `renderAlgorithmMarketTraceSvg`. Zero live Polymarket HTTP calls.
 * Invariants:
 *   - ACCOUNT_IS_EXPLICIT: every tenant query filters by the authorized `accountId`.
 *   - ACCOUNT_ASSOCIATION_REQUIRED: public market metadata and price history
 *     are queried only after proving account association (fills, resting orders,
 *     or decisions on this condition and mode); unassociated returns `null` (404).
 *   - SAVED_FACTS_ONLY & PAGE_LOAD_DB_ONLY: zero venue calls.
 *   - DETERMINISTIC_TRACE_AS_OF: `asOfMs` derives from saved fact timestamps
 *     (never raw sub-second wall clock when facts exist), so repeated reads over
 *     unchanged DB state return byte-identical `trace_digest` and `image.sha256`.
 * Links: work/items/task.1791071342,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @internal
 */

import type {
	PolyAccountActiveMarketTraceQuery,
	PolyAccountActiveMarketTraceResponse,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";
import {
	type AlgorithmTraceFill,
	type AlgorithmTraceFillSource,
	type AlgorithmTraceHolding,
	type AlgorithmTraceHoldingLot,
	type AlgorithmTraceOrder,
	type AlgorithmTracePricePoint,
	type AlgorithmTraceQuote,
	computeAlgorithmTraceDigests,
	DEFAULT_TRACE_SVG_HEIGHT,
	DEFAULT_TRACE_SVG_WIDTH,
	hashCanonical,
	projectAlgorithmMarketTrace,
	renderAlgorithmMarketTraceSvg,
} from "@/features/algorithms";
import {
	activeRestingPositionLifecycle,
	pendingCutoffSql,
	restingOrder,
} from "@/shared/db/order-ledger-predicates";

const STATEMENT_TIMEOUT_MS = 5_000;
const FILLS_LIMIT = 200;
const RESTING_LIMIT = 100;
const TRADES_LIMIT = 400;
const PRICE_1H_LIMIT = 168;
const PRICE_1D_LIMIT = 90;

interface WalletRow {
	kind: string;
	address: string;
	funder_address: string | null;
}

interface FillLedgerRow {
	target_id: string;
	fill_id: string;
	client_order_id: string;
	order_id: string | null;
	status: string;
	position_lifecycle: string | null;
	observed_at: Date | string;
	created_at: Date | string;
	price: string | null;
	shares: string | null;
	fees_usdc: string | null;
	algorithm_id: string | null;
	algorithm_version_id: string | null;
	config_hash: string | null;
	token_id: string | null;
	side: string | null;
	outcome: string | null;
	limit_price: string | null;
	size_usdc: string | null;
	filled_size_usdc: string | null;
	venue_fill_role: string | null;
}

interface OrderTradeRow {
	venue_trade_id: string;
	order_id: string;
	condition_id: string | null;
	token_id: string;
	side: string;
	price: string;
	shares: string;
	fee_usdc: string | null;
	venue_fill_role: string;
	match_time: Date | string;
	algorithm_id: string | null;
	config_hash: string | null;
}

interface DecisionRow {
	decided_at: Date | string;
	outcome: string;
	reason: string | null;
	algorithm_id: string | null;
	algorithm_version_id: string | null;
	config_hash: string | null;
	plan_status: string | null;
	plan_detail: string | null;
	plan_quotes: unknown;
}

const DECISION_TAPE_SCAN_LIMIT = 500;
const SUPPORTED_DECISION_ALGORITHMS = [
	"poly.market-maker.two-sided",
	"poly.rewards-maker",
	"poly.metar-lock",
	"poly.weather-parity",
	"poly.macro-parity",
] as const;

/**
 * Exact Query 4 builder (bug.5358, Option A):
 * `jsonb_object_field_text` (`intent->>'market_id'`) has `proleakproof = false`,
 * so Postgres refuses to push `poly_copy_trade_decisions_investigation_idx`
 * past RLS on `appDb`. Instead, bound each algorithm inside `recent AS MATERIALIZED`
 * via `LEAKPROOF` `poly_copy_trade_decisions_account_algorithm_tape_idx`
 * (`billing_account_id`, `algorithm_id`, `decided_at DESC NULLS FIRST`,
 * `id DESC NULLS FIRST`), keeping BOTH `mode` and `intent->>'market_id'` outside
 * the CTE and extracting `plan_*` fields only for the single winning row.
 */
export function buildActiveMarketDecisionBatchQuery(args: {
	accountId: string;
	marketId: string;
	mode: "live" | "paper";
	resolvedAlgorithmId: string | null;
	limit?: number;
}) {
	const limit = args.limit ?? DECISION_TAPE_SCAN_LIMIT;
	const algos = args.resolvedAlgorithmId
		? [args.resolvedAlgorithmId]
		: [...SUPPORTED_DECISION_ALGORITHMS];
	const branchFor = (algorithmId: string) => sql`
		SELECT
			d.id,
			d.decided_at,
			d.algorithm_id,
			d.mode
		FROM poly_copy_trade_decisions d
		WHERE d.billing_account_id = ${args.accountId}
		  AND d.algorithm_id = ${algorithmId}
		  AND d.algorithm_id IS NOT NULL
		ORDER BY d.decided_at DESC NULLS FIRST, d.id DESC NULLS FIRST
		LIMIT ${limit}
	`;
	const cteBody =
		algos.length === 1
			? branchFor(algos[0] as string)
			: sql.join(
					algos.map((algorithmId) => sql`(${branchFor(algorithmId)})`),
					sql` UNION ALL `,
				);
	return sql`
		WITH recent AS MATERIALIZED (
			${cteBody}
		),
		matched AS (
			SELECT r.id, r.decided_at
			FROM recent r
			INNER JOIN poly_copy_trade_decisions d_filter
				ON d_filter.id = r.id
				AND d_filter.billing_account_id = ${args.accountId}
			WHERE r.mode = ${args.mode}
			  AND (d_filter.intent->>'market_id') = ${args.marketId}
			ORDER BY r.decided_at DESC NULLS LAST, r.id DESC NULLS LAST
			LIMIT 1
		)
		SELECT
			d.decided_at,
			d.outcome,
			d.reason,
			d.algorithm_id,
			d.algorithm_version_id,
			d.config_hash,
			COALESCE(d.intent->'plan'->>'status', d.intent->>'status') AS plan_status,
			COALESCE(d.intent->'plan'->>'detail', d.intent->>'detail', d.reason) AS plan_detail,
			COALESCE(d.intent->'plan'->'quotes', d.intent->'orders') AS plan_quotes
		FROM matched m
		INNER JOIN poly_copy_trade_decisions d
			ON d.id = m.id
			AND d.billing_account_id = ${args.accountId}
	`;
}

interface ObservationSlateRow {
	algorithm_id: string;
	observed_at: Date | string;
	slate: unknown;
}

interface MatchedSlateItem {
	title: string | null;
	eventSlug: string | null;
	stage: string | null;
	algorithmId: string;
	changedAtMs: number | null;
}

interface ControlRow {
	algorithm_id: string;
	desired_enabled: number;
	config: unknown;
	updated_at: Date | string | null;
}

interface MetadataRow {
	condition_id: string;
	market_title: string | null;
	event_title: string | null;
	event_slug: string | null;
	market_slug: string | null;
	raw: Record<string, unknown> | null;
}

interface OutcomeRow {
	token_id: string;
}

interface PriceRow {
	ts: Date | string;
	price: string;
}

export interface ActiveMarketTraceReadTimings {
	readonly dbMs: number;
	readonly traceMs: number;
	readonly totalMs: number;
}

export interface ActiveMarketTraceReadResult {
	readonly response: PolyAccountActiveMarketTraceResponse;
	readonly timings: ActiveMarketTraceReadTimings;
}

function rowsOf<T>(result: unknown): T[] {
	return Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);
}

function toMs(value: Date | string | null | undefined): number | null {
	if (value === null || value === undefined) return null;
	const ms = value instanceof Date ? value.getTime() : Date.parse(value);
	return Number.isFinite(ms) ? ms : null;
}

function toNum(value: string | number | null | undefined): number | null {
	if (value === null || value === undefined) return null;
	const n = typeof value === "number" ? value : Number(value);
	return Number.isFinite(n) ? n : null;
}

function parseJsonStringArray(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value
			.filter((item) => typeof item === "string" && item.trim().length > 0)
			.map((item) => (item as string).trim());
	}
	if (typeof value === "string" && value.trim().startsWith("[")) {
		try {
			const parsed: unknown = JSON.parse(value);
			if (Array.isArray(parsed)) {
				return parsed
					.filter((item) => typeof item === "string" && item.trim().length > 0)
					.map((item) => (item as string).trim());
			}
		} catch {
			return [];
		}
	}
	return [];
}

function extractDesiredQuotes(rawQuotes: unknown): AlgorithmTraceQuote[] {
	if (!Array.isArray(rawQuotes)) return [];
	const out: AlgorithmTraceQuote[] = [];
	for (const item of rawQuotes) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const rec = item as Record<string, unknown>;
		const tokenId =
			typeof rec.tokenId === "string"
				? rec.tokenId
				: typeof rec.token_id === "string"
					? rec.token_id
					: null;
		const limitPrice = toNum(
			(rec.limitPrice as string | number | undefined) ??
				(rec.limit_price as string | number | undefined),
		);
		if (!tokenId || limitPrice === null || limitPrice < 0 || limitPrice > 1) {
			continue;
		}
		const sizeUsdc = toNum(
			(rec.sizeUsdc as string | number | undefined) ??
				(rec.size_usdc as string | number | undefined),
		);
		const rawShares = toNum(rec.shares as string | number | undefined);
		const shares =
			rawShares !== null && rawShares > 0
				? rawShares
				: sizeUsdc !== null && limitPrice > 0
					? sizeUsdc / limitPrice
					: null;
		const side = rec.side === "SELL" ? "SELL" : "BUY";
		const outcome = typeof rec.outcome === "string" ? rec.outcome : null;
		const level = toNum(rec.level as string | number | undefined);
		out.push({ tokenId, outcome, side, limitPrice, shares, level });
	}
	return out;
}

interface EventSiblingRow {
	condition_id: string;
	event_title: string | null;
	market_title: string | null;
	market_slug: string | null;
	raw: Record<string, unknown> | null;
}

const SIBLINGS_LIMIT = 24;

function parseJsonNumberArray(value: unknown): number[] {
	let arr: unknown[] | null = null;
	if (Array.isArray(value)) arr = value;
	else if (typeof value === "string" && value.trim().startsWith("[")) {
		try {
			const parsed: unknown = JSON.parse(value);
			if (Array.isArray(parsed)) arr = parsed;
		} catch {
			return [];
		}
	}
	if (!arr) return [];
	return arr
		.map((item) => toNum(item as string | number | null | undefined))
		.filter((n): n is number => n !== null && n >= 0 && n <= 1);
}

function shortSiblingLabel(args: {
	raw: Record<string, unknown> | null;
	marketTitle: string | null;
	marketSlug: string | null;
	conditionId: string;
}): string {
	const groupItem = args.raw?.groupItemTitle;
	if (typeof groupItem === "string" && groupItem.trim().length > 0) {
		return groupItem.trim();
	}
	const title = args.marketTitle?.trim() ?? "";
	const betweenMatch = title.match(
		/between\s+(-?\d+)(?:\s*°[CF])?\s+and\s+(-?\d+)\s*°([CF])/i,
	);
	if (betweenMatch?.[1] && betweenMatch[2] && betweenMatch[3]) {
		return `${betweenMatch[1]}-${betweenMatch[2]}°${betweenMatch[3].toUpperCase()}`;
	}
	const rangeMatch = title.match(/(-?\d+)\s*[-–]\s*(-?\d+)\s*°([CF])/i);
	if (rangeMatch?.[1] && rangeMatch[2] && rangeMatch[3]) {
		return `${rangeMatch[1]}-${rangeMatch[2]}°${rangeMatch[3].toUpperCase()}`;
	}
	const higherMatch = title.match(/(-?\d+)\s*°([CF])\s+or\s+(?:higher|above)/i);
	if (higherMatch?.[1] && higherMatch[2]) {
		return `${higherMatch[1]}°${higherMatch[2].toUpperCase()}+`;
	}
	const lowerMatch = title.match(/(-?\d+)\s*°([CF])\s+or\s+(?:lower|below)/i);
	if (lowerMatch?.[1] && lowerMatch[2]) {
		return `≤${lowerMatch[1]}°${lowerMatch[2].toUpperCase()}`;
	}
	const tempMatch = title.match(/(-?\d+\s*°[CF])/i);
	if (tempMatch?.[1]) return tempMatch[1].replace(/\s+/g, "");
	const slug = args.marketSlug?.trim() ?? "";
	if (slug.length > 0) {
		const parts = slug.split("-").filter(Boolean);
		const tail = parts.slice(-2).join(" ");
		if (tail.length > 0 && tail.length <= 24) return tail;
	}
	if (title.length > 0) {
		return title.length <= 24 ? title : `${title.slice(0, 23)}…`;
	}
	return args.conditionId.slice(0, 10);
}

function buildHoldingsFromFills(
	fills: readonly AlgorithmTraceFill[],
): AlgorithmTraceHolding[] {
	const chronological = [...fills].sort(
		(a, b) => a.tsMs - b.tsMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	);
	const byToken = new Map<
		string,
		{ lots: Array<{ shares: number; costUsdc: number }> }
	>();
	for (const fill of chronological) {
		if (
			!Number.isFinite(fill.shares) ||
			fill.shares <= 0 ||
			!Number.isFinite(fill.price) ||
			fill.price < 0
		) {
			continue;
		}
		let entry = byToken.get(fill.tokenId);
		if (!entry) {
			entry = { lots: [] };
			byToken.set(fill.tokenId, entry);
		}
		if (fill.side === "BUY") {
			entry.lots.push({
				shares: fill.shares,
				costUsdc: fill.shares * fill.price,
			});
		} else {
			// Consume oldest lots first (FIFO)
			let toSell = fill.shares;
			while (toSell > 1e-9 && entry.lots.length > 0) {
				const head = entry.lots[0];
				if (!head) break;
				if (head.shares <= toSell + 1e-9) {
					toSell -= head.shares;
					entry.lots.shift();
				} else {
					const fraction = toSell / head.shares;
					head.shares -= toSell;
					head.costUsdc = Math.max(0, head.costUsdc * (1 - fraction));
					toSell = 0;
				}
			}
		}
	}
	const out: AlgorithmTraceHolding[] = [];
	for (const [tokenId, state] of byToken.entries()) {
		let shares = 0;
		let costUsdc = 0;
		const lots: AlgorithmTraceHoldingLot[] = [];
		for (const lot of state.lots) {
			if (lot.shares <= 1e-9) continue;
			shares += lot.shares;
			costUsdc += lot.costUsdc;
			lots.push({ shares: lot.shares, costUsdc: lot.costUsdc });
		}
		out.push({
			tokenId,
			outcome: null,
			shares,
			costUsdc,
			vwap: shares > 0 ? costUsdc / shares : null,
			lots,
		});
	}
	return out.sort((a, b) =>
		a.tokenId < b.tokenId ? -1 : a.tokenId > b.tokenId ? 1 : 0,
	);
}

function resolvePairIdentity(args: {
	metadata: MetadataRow | null;
	outcomeRows: readonly OutcomeRow[];
	fills: readonly AlgorithmTraceFill[];
	fillOutcomeLabels: ReadonlyMap<string, string>;
	restingOrders: readonly AlgorithmTraceOrder[];
	desiredQuotes: readonly AlgorithmTraceQuote[];
}): {
	tokenIds: readonly [string, string];
	outcomes: readonly [string, string];
} {
	const raw = args.metadata?.raw ?? null;
	const metaTokens = raw ? parseJsonStringArray(raw.clobTokenIds) : [];
	const metaOutcomes = raw ? parseJsonStringArray(raw.outcomes) : [];

	const seenTokens = new Set<string>();
	const addToken = (tok: string | null | undefined) => {
		if (tok && tok.trim().length > 0) seenTokens.add(tok.trim());
	};
	for (const tok of metaTokens) addToken(tok);
	for (const row of args.outcomeRows) addToken(row.token_id);
	for (const f of args.fills) addToken(f.tokenId);
	for (const o of args.restingOrders) addToken(o.tokenId);
	for (const q of args.desiredQuotes) addToken(q.tokenId);

	const orderedTokens = [...seenTokens];
	const tokenA = orderedTokens[0] ?? "unknown-token-a";
	const tokenB = orderedTokens[1] ?? "unknown-token-b";

	const metaOutcomeByToken = new Map<string, string>();
	if (metaTokens.length >= 2 && metaOutcomes.length >= 2) {
		metaTokens.forEach((tok, idx) => {
			const label = metaOutcomes[idx];
			if (label) metaOutcomeByToken.set(tok, label);
		});
	}
	const labelFor = (tok: string, fallback: string): string =>
		metaOutcomeByToken.get(tok) ?? args.fillOutcomeLabels.get(tok) ?? fallback;

	return {
		tokenIds: [tokenA, tokenB],
		outcomes: [labelFor(tokenA, "Outcome A"), labelFor(tokenB, "Outcome B")],
	};
}

export async function getActiveMarketTraceForAccount(
	tx: AgentGrantTransaction,
	accountId: string,
	input: Omit<PolyAccountActiveMarketTraceQuery, "billing_account_id">,
	environment: string,
): Promise<ActiveMarketTraceReadResult | null> {
	const tStart = performance.now();
	await tx.execute(
		sql`SET LOCAL statement_timeout = ${sql.raw(`'${STATEMENT_TIMEOUT_MS}ms'`)}`,
	);

	const clockRows = rowsOf<{ captured_at: Date | string }>(
		await tx.execute(sql`SELECT clock_timestamp() AS captured_at`),
	);
	const capturedAtMs = toMs(clockRows[0]?.captured_at) ?? 0;
	const capturedAtIso = new Date(capturedAtMs).toISOString();

	const lcCondition = input.condition_id.toLowerCase();
	const marketId = `prediction-market:polymarket:${lcCondition}`;

	// Query 1: active wallet connection(s) for account
	const wallets = rowsOf<WalletRow>(
		await tx.execute(sql`
			SELECT kind, address, funder_address
			FROM poly_wallet_connections
			WHERE billing_account_id = ${accountId}
			  AND revoked_at IS NULL
			ORDER BY CASE WHEN kind = 'privy_live' THEN 0 ELSE 1 END, created_at ASC
			LIMIT 2
		`),
	);

	let mode: "live" | "paper";
	let wallet: WalletRow | null = null;
	if (input.mode !== undefined) {
		mode = input.mode;
		const wantedKind = mode === "paper" ? "paper" : "privy_live";
		wallet = wallets.find((w) => w.kind === wantedKind) ?? null;
	} else {
		const primary = wallets[0] ?? null;
		if (!primary) return null; // Zero active wallet and omitted mode -> non-disclosing 404
		wallet = primary;
		mode = primary.kind === "paper" ? "paper" : "live";
	}

	// Query 2a: bounded market fills / ledger rows via poly_copy_trade_fills_investigation_idx
	const rawFills2a = rowsOf<FillLedgerRow>(
		await tx.execute(sql`
			SELECT target_id, fill_id, client_order_id, order_id, status, position_lifecycle,
			       observed_at, created_at, price::text AS price, shares::text AS shares,
			       fees_usdc::text AS fees_usdc, algorithm_id, algorithm_version_id, config_hash,
			       attributes->>'token_id' AS token_id,
			       attributes->>'side' AS side,
			       attributes->>'outcome' AS outcome,
			       attributes->>'limit_price' AS limit_price,
			       attributes->>'size_usdc' AS size_usdc,
			       attributes->>'filled_size_usdc' AS filled_size_usdc,
			       attributes->>'venue_fill_role' AS venue_fill_role
			FROM poly_copy_trade_fills
			WHERE billing_account_id = ${accountId}
			  AND market_id = ${marketId}
			  AND mode = ${mode}
			ORDER BY observed_at DESC, target_id DESC, fill_id DESC
			LIMIT ${FILLS_LIMIT + 1}
		`),
	);
	const fillsTruncated = rawFills2a.length > FILLS_LIMIT;
	const fills2a = fillsTruncated
		? rawFills2a.slice(0, FILLS_LIMIT)
		: rawFills2a;

	// Query 2b: active resting orders via poly_copy_trade_fills_account_open_orders_idx
	// Table MUST remain unaliased so shared predicate fragments match verbatim.
	const rawResting2b = rowsOf<FillLedgerRow>(
		await tx.execute(sql`
			SELECT target_id, fill_id, client_order_id, order_id, status, position_lifecycle,
			       observed_at, created_at, price::text AS price, shares::text AS shares,
			       fees_usdc::text AS fees_usdc, algorithm_id, algorithm_version_id, config_hash,
			       attributes->>'token_id' AS token_id,
			       attributes->>'side' AS side,
			       attributes->>'outcome' AS outcome,
			       attributes->>'limit_price' AS limit_price,
			       attributes->>'size_usdc' AS size_usdc,
			       attributes->>'filled_size_usdc' AS filled_size_usdc,
			       attributes->>'venue_fill_role' AS venue_fill_role
			FROM poly_copy_trade_fills
			WHERE billing_account_id = ${accountId}
			  AND ${restingOrder}
			  AND ${activeRestingPositionLifecycle}
			  AND market_id = ${marketId}
			  AND mode = ${mode}
			  AND ${pendingCutoffSql}
			ORDER BY observed_at DESC, client_order_id DESC
			LIMIT ${RESTING_LIMIT + 1}
		`),
	);
	const restingOrdersTruncated = rawResting2b.length > RESTING_LIMIT;
	const resting2b = restingOrdersTruncated
		? rawResting2b.slice(0, RESTING_LIMIT)
		: rawResting2b;

	// Query 3: PK probe of poly_order_trades for union of order_ids from 2a + 2b
	const orderIdSet = new Set<string>();
	for (const row of fills2a) {
		if (row.order_id) orderIdSet.add(row.order_id);
	}
	for (const row of resting2b) {
		if (row.order_id) orderIdSet.add(row.order_id);
	}
	const orderIds = [...orderIdSet];
	let rawTrades: OrderTradeRow[] = [];
	if (orderIds.length > 0) {
		rawTrades = rowsOf<OrderTradeRow>(
			await tx.execute(sql`
				SELECT venue_trade_id, order_id, condition_id, token_id, side,
				       price::text AS price, shares::text AS shares,
				       fee_usdc::text AS fee_usdc, venue_fill_role,
				       match_time, algorithm_id, config_hash
				FROM poly_order_trades
				WHERE billing_account_id = ${accountId}
				  AND order_id IN (${sql.join(
						orderIds.map((id) => sql`${id}`),
						sql`, `,
					)})
				ORDER BY order_id ASC, match_time ASC, venue_trade_id ASC
				LIMIT ${TRADES_LIMIT + 1}
			`),
		);
	}
	const tradesTruncated = rawTrades.length > TRADES_LIMIT;
	const tradeRows = tradesTruncated
		? rawTrades.slice(0, TRADES_LIMIT)
		: rawTrades;

	// Resolve algorithm id from input, newest fill/resting order, or controls
	let resolvedAlgorithmId: string | null = input.algorithm_id ?? null;
	if (!resolvedAlgorithmId) {
		resolvedAlgorithmId =
			fills2a.find((r) => r.algorithm_id !== null)?.algorithm_id ??
			resting2b.find((r) => r.algorithm_id !== null)?.algorithm_id ??
			null;
	}

	// Query 4: latest decision plan for `poly.market-maker.two-sided` or `poly.rewards-maker`
	// via bounded `recent AS MATERIALIZED` over `poly_copy_trade_decisions_account_algorithm_tape_idx`
	// (bug.5358 Option A: RLS-safe `LEAKPROOF` index seek; quiet markets outside newest 500/algo return null).
	let decisionRow: DecisionRow | null = null;
	const canQueryDecisions =
		resolvedAlgorithmId === null ||
		resolvedAlgorithmId === "poly.market-maker.two-sided" ||
		resolvedAlgorithmId === "poly.rewards-maker" ||
		resolvedAlgorithmId === "poly.metar-lock" ||
		resolvedAlgorithmId === "poly.weather-parity" ||
		resolvedAlgorithmId === "poly.macro-parity";
	if (canQueryDecisions) {
		const decisions = rowsOf<DecisionRow>(
			await tx.execute(
				buildActiveMarketDecisionBatchQuery({
					accountId,
					marketId,
					mode,
					resolvedAlgorithmId,
				}),
			),
		);
		decisionRow = decisions[0] ?? null;
		if (!resolvedAlgorithmId && decisionRow?.algorithm_id) {
			resolvedAlgorithmId = decisionRow.algorithm_id;
		}
	}

	// Query 4b: bounded lookup of this account's latest algorithm observation slate
	// so all active and upcoming (`prepared` / `eligible`) markets on the account's
	// market selector pass association and resolve deterministic timestamps/titles.
	let matchedSlateItem: MatchedSlateItem | null = null;
	const obsRows = rowsOf<ObservationSlateRow>(
		resolvedAlgorithmId
			? await tx.execute(sql`
				SELECT algorithm_id, observed_at, slate
				FROM poly_algorithm_observations
				WHERE billing_account_id = ${accountId}
				  AND environment = ${environment}
				  AND algorithm_id = ${resolvedAlgorithmId}
				LIMIT 1
			`)
			: await tx.execute(sql`
				SELECT algorithm_id, observed_at, slate
				FROM poly_algorithm_observations
				WHERE billing_account_id = ${accountId}
				  AND environment = ${environment}
				ORDER BY observed_at DESC
				LIMIT 4
			`),
	);
	for (const obs of obsRows) {
		const slateObj =
			obs.slate && typeof obs.slate === "object" && !Array.isArray(obs.slate)
				? (obs.slate as Record<string, unknown>)
				: null;
		const items = Array.isArray(slateObj?.items)
			? (slateObj.items as unknown[])
			: [];
		for (const rawItem of items) {
			if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
				continue;
			}
			const rec = rawItem as Record<string, unknown>;
			if (
				typeof rec.conditionId === "string" &&
				rec.conditionId.toLowerCase() === lcCondition
			) {
				const rawEventSlug =
					typeof rec.eventSlug === "string" && rec.eventSlug.trim().length > 0
						? rec.eventSlug.trim()
						: null;
				const cleanEventSlug =
					rawEventSlug && rawEventSlug.toLowerCase() !== lcCondition
						? rawEventSlug
						: null;
				matchedSlateItem = {
					title:
						typeof rec.title === "string" && rec.title.trim().length > 0
							? rec.title.trim()
							: null,
					eventSlug: cleanEventSlug,
					stage: typeof rec.stage === "string" ? rec.stage : null,
					algorithmId: obs.algorithm_id,
					changedAtMs:
						(typeof slateObj?.changedAt === "string"
							? toMs(slateObj.changedAt)
							: null) ?? toMs(obs.observed_at),
				};
				break;
			}
		}
		if (matchedSlateItem) break;
	}
	if (!resolvedAlgorithmId && matchedSlateItem) {
		resolvedAlgorithmId = matchedSlateItem.algorithmId;
	}

	// ACCOUNT_ASSOCIATION_REQUIRED: refuse unassociated markets before reading public metadata/prices
	if (
		fills2a.length === 0 &&
		resting2b.length === 0 &&
		decisionRow === null &&
		matchedSlateItem === null
	) {
		return null;
	}

	// Load effective algorithm control config (scoped by account + environment)
	const controlRows = rowsOf<ControlRow>(
		resolvedAlgorithmId
			? await tx.execute(sql`
				SELECT algorithm_id, desired_enabled, config, updated_at
				FROM poly_algorithm_controls
				WHERE billing_account_id = ${accountId}
				  AND environment = ${environment}
				  AND algorithm_id = ${resolvedAlgorithmId}
				LIMIT 1
			`)
			: await tx.execute(sql`
				SELECT algorithm_id, desired_enabled, config, updated_at
				FROM poly_algorithm_controls
				WHERE billing_account_id = ${accountId}
				  AND environment = ${environment}
				ORDER BY desired_enabled DESC, updated_at DESC
				LIMIT 1
			`),
	);
	const controlRow = controlRows[0] ?? null;
	const finalAlgorithmId =
		resolvedAlgorithmId ??
		controlRow?.algorithm_id ??
		"poly.market-maker.two-sided";

	// Query 5: public metadata and outcomes (non-RLS, gated behind association proof above)
	const metadataRows = rowsOf<MetadataRow>(
		await tx.execute(sql`
			SELECT condition_id, market_title, event_title, event_slug, market_slug, raw
			FROM poly_market_metadata
			WHERE lower(condition_id) = ${lcCondition}
			ORDER BY fetched_at DESC, condition_id ASC
			LIMIT 1
		`),
	);
	const metadata = metadataRows[0] ?? null;

	const outcomeRows = rowsOf<OutcomeRow>(
		await tx.execute(sql`
			SELECT token_id
			FROM poly_market_outcomes
			WHERE lower(condition_id) = ${lcCondition}
			ORDER BY token_id ASC, updated_at DESC, condition_id ASC
			LIMIT 8
		`),
	);

	// Query 5b: sibling public market metadata sharing this event_slug (strictly after association proof above)
	const rawMetaEventSlug =
		metadata?.event_slug && metadata.event_slug.trim().length > 0
			? metadata.event_slug.trim()
			: null;
	const cleanMetaEventSlug =
		rawMetaEventSlug && rawMetaEventSlug.toLowerCase() !== lcCondition
			? rawMetaEventSlug
			: null;
	const resolvedEventSlug =
		cleanMetaEventSlug ?? matchedSlateItem?.eventSlug ?? null;
	let siblingRows: EventSiblingRow[] = [];
	if (resolvedEventSlug) {
		siblingRows = rowsOf<EventSiblingRow>(
			await tx.execute(sql`
				SELECT condition_id, event_title, market_title, market_slug, raw
				FROM poly_market_metadata
				WHERE event_slug = ${resolvedEventSlug}
				ORDER BY condition_id ASC
				LIMIT ${SIBLINGS_LIMIT}
			`),
		);
	}
	const eventSiblings = siblingRows
		.map((s) => {
			const sCid = s.condition_id.toLowerCase();
			if (!/^0x[0-9a-f]{64}$/.test(sCid)) return null;
			const sRaw = s.raw ?? null;
			const sTokens = sRaw ? parseJsonStringArray(sRaw.clobTokenIds) : [];
			const sOutcomes = sRaw ? parseJsonStringArray(sRaw.outcomes) : [];
			const sPrices = sRaw ? parseJsonNumberArray(sRaw.outcomePrices) : [];
			if (sTokens.length < 2 || !sTokens[0] || !sTokens[1]) return null;
			const sTitle =
				(s.market_title && s.market_title.trim().length > 0
					? s.market_title.trim()
					: null) ??
				s.market_slug ??
				`Condition ${sCid.slice(0, 10)}…`;
			return {
				condition_id: sCid,
				label: shortSiblingLabel({
					raw: sRaw,
					marketTitle: s.market_title,
					marketSlug: s.market_slug,
					conditionId: sCid,
				}),
				title: sTitle,
				market_slug: s.market_slug ?? null,
				token_ids: [sTokens[0], sTokens[1]] as [string, string],
				outcomes: [sOutcomes[0] ?? "Yes", sOutcomes[1] ?? "No"] as [
					string,
					string,
				],
				last_price_a: sPrices[0] ?? null,
			};
		})
		.filter((s): s is NonNullable<typeof s> => s !== null);

	// Merge fills: prefer poly_order_trades rows; fall back per order_id to ledger rows without trades
	const coveredOrderIds = new Set(tradeRows.map((t) => t.order_id));
	const fillOutcomeLabels = new Map<string, string>();
	for (const row of fills2a) {
		if (row.token_id && row.outcome)
			fillOutcomeLabels.set(row.token_id, row.outcome);
	}
	for (const row of resting2b) {
		if (row.token_id && row.outcome && !fillOutcomeLabels.has(row.token_id)) {
			fillOutcomeLabels.set(row.token_id, row.outcome);
		}
	}

	const mergedFills: AlgorithmTraceFill[] = [];
	let tradeFillCount = 0;
	let fallbackFillCount = 0;
	for (const trade of tradeRows) {
		const price = toNum(trade.price);
		const shares = toNum(trade.shares);
		const tsMs = toMs(trade.match_time);
		if (
			price === null ||
			shares === null ||
			shares <= 0 ||
			tsMs === null ||
			price < 0 ||
			price > 1
		) {
			continue;
		}
		tradeFillCount += 1;
		mergedFills.push({
			id: `trade:${trade.order_id}:${trade.venue_trade_id}`,
			tsMs,
			tokenId: trade.token_id,
			side: trade.side === "SELL" ? "SELL" : "BUY",
			price,
			shares,
			role: trade.venue_fill_role === "taker" ? "taker" : "maker",
			orderId: trade.order_id,
			feeUsdc: toNum(trade.fee_usdc),
		});
	}
	for (const row of fills2a) {
		if (row.order_id && coveredOrderIds.has(row.order_id)) continue;
		const shares = toNum(row.shares);
		const tsMs = toMs(row.observed_at);
		if (shares === null || shares <= 0 || tsMs === null || !row.token_id) {
			continue;
		}
		const rawPrice = toNum(row.price);
		const filledUsdc = toNum(row.filled_size_usdc);
		const price =
			rawPrice !== null && rawPrice >= 0 && rawPrice <= 1
				? rawPrice
				: filledUsdc !== null && filledUsdc >= 0
					? filledUsdc / shares
					: null;
		if (price === null || price < 0 || price > 1) continue;
		fallbackFillCount += 1;
		mergedFills.push({
			id: `ledger:${row.fill_id}`,
			tsMs,
			tokenId: row.token_id,
			side: row.side === "SELL" ? "SELL" : "BUY",
			price,
			shares,
			role: row.venue_fill_role === "taker" ? "taker" : "maker",
			orderId: row.order_id ?? row.client_order_id,
			feeUsdc: toNum(row.fees_usdc),
		});
	}

	const fillSource: AlgorithmTraceFillSource =
		tradeFillCount > 0 && fallbackFillCount > 0
			? "mixed"
			: tradeFillCount > 0
				? "order_trades"
				: fallbackFillCount > 0
					? "ledger_fallback"
					: "none";

	const restingOrders: AlgorithmTraceOrder[] = [];
	for (const row of resting2b) {
		const limitPrice = toNum(row.limit_price) ?? toNum(row.price);
		if (
			limitPrice === null ||
			limitPrice < 0 ||
			limitPrice > 1 ||
			!row.token_id
		) {
			continue;
		}
		const sizeUsdc = toNum(row.size_usdc);
		const shares =
			sizeUsdc !== null && limitPrice > 0
				? sizeUsdc / limitPrice
				: toNum(row.shares);
		restingOrders.push({
			orderId: row.order_id ?? row.client_order_id,
			tokenId: row.token_id,
			side: row.side === "SELL" ? "SELL" : "BUY",
			limitPrice,
			shares,
			placedAtMs: toMs(row.observed_at) ?? toMs(row.created_at),
			status: row.status,
		});
	}

	const desiredQuotes = extractDesiredQuotes(decisionRow?.plan_quotes);
	for (const q of desiredQuotes) {
		if (q.outcome && !fillOutcomeLabels.has(q.tokenId)) {
			fillOutcomeLabels.set(q.tokenId, q.outcome);
		}
	}

	const { tokenIds, outcomes } = resolvePairIdentity({
		metadata,
		outcomeRows,
		fills: mergedFills,
		fillOutcomeLabels,
		restingOrders,
		desiredQuotes,
	});

	// Query 6: saved price history for tokenA (`1h` preferred, `1d` fallback, snapshot-bounded)
	let priceRows: PriceRow[] = [];
	if (tokenIds[0] !== "unknown-token-a") {
		priceRows = rowsOf<PriceRow>(
			await tx.execute(sql`
				SELECT ts, price::text AS price
				FROM poly_market_price_history
				WHERE asset = ${tokenIds[0]}
				  AND fidelity = '1h'
				  AND ts <= ${capturedAtIso}::timestamptz
				ORDER BY ts DESC
				LIMIT ${PRICE_1H_LIMIT}
			`),
		);
		if (priceRows.length < 2) {
			const dailyRows = rowsOf<PriceRow>(
				await tx.execute(sql`
					SELECT ts, price::text AS price
					FROM poly_market_price_history
					WHERE asset = ${tokenIds[0]}
					  AND fidelity = '1d'
					  AND ts <= ${capturedAtIso}::timestamptz
					ORDER BY ts DESC
					LIMIT ${PRICE_1D_LIMIT}
				`),
			);
			if (dailyRows.length >= priceRows.length) priceRows = dailyRows;
		}
	}
	const priceSeries: AlgorithmTracePricePoint[] = priceRows
		.map((r) => ({ tsMs: toMs(r.ts), mid: toNum(r.price) }))
		.filter(
			(p): p is AlgorithmTracePricePoint =>
				p.tsMs !== null && p.mid !== null && p.mid >= 0 && p.mid <= 1,
		)
		.reverse();

	const tAfterDb = performance.now();

	// Deterministic `asOfMs` derived strictly from saved fact timestamps (minute-floored fallback only if empty)
	const factTimestamps: number[] = [];
	for (const p of priceSeries) factTimestamps.push(p.tsMs);
	for (const f of mergedFills) factTimestamps.push(f.tsMs);
	for (const o of restingOrders) {
		if (o.placedAtMs !== null) factTimestamps.push(o.placedAtMs);
	}
	const decisionMs = toMs(decisionRow?.decided_at);
	if (decisionMs !== null) factTimestamps.push(decisionMs);
	const controlMs = toMs(controlRow?.updated_at);
	if (controlMs !== null) factTimestamps.push(controlMs);
	if (
		matchedSlateItem?.changedAtMs !== null &&
		matchedSlateItem?.changedAtMs !== undefined
	) {
		factTimestamps.push(matchedSlateItem.changedAtMs);
	}
	const asOfMs =
		factTimestamps.length > 0
			? Math.max(...factTimestamps)
			: Math.floor(capturedAtMs / 60_000) * 60_000;

	const rawTitle = metadata?.market_title ?? metadata?.event_title ?? null;
	const usableTitle =
		rawTitle &&
		rawTitle.trim().length > 0 &&
		rawTitle.trim().toUpperCase() !== "UNKNOWN" &&
		rawTitle.trim() !== "Polymarket" &&
		!/^Market 0x/i.test(rawTitle.trim())
			? rawTitle.trim()
			: null;
	const marketTitle =
		usableTitle ??
		matchedSlateItem?.title ??
		metadata?.market_slug ??
		metadata?.event_slug ??
		matchedSlateItem?.eventSlug ??
		`Condition ${lcCondition.slice(0, 10)}…${lcCondition.slice(-6)}`;

	const effectiveConfig =
		controlRow?.config &&
		typeof controlRow.config === "object" &&
		!Array.isArray(controlRow.config)
			? (controlRow.config as Record<string, unknown>)
			: null;

	const latestVersionId =
		decisionRow?.algorithm_version_id ??
		fills2a.find((r) => r.algorithm_version_id !== null)
			?.algorithm_version_id ??
		resting2b.find((r) => r.algorithm_version_id !== null)
			?.algorithm_version_id ??
		null;
	const latestConfigHash =
		decisionRow?.config_hash ??
		fills2a.find((r) => r.config_hash !== null)?.config_hash ??
		resting2b.find((r) => r.config_hash !== null)?.config_hash ??
		null;

	const trace = projectAlgorithmMarketTrace({
		algorithmId: finalAlgorithmId,
		algorithmVersionId: latestVersionId,
		configHash: latestConfigHash,
		effectiveConfig,
		asOfMs,
		conditionId: lcCondition,
		marketTitle,
		outcomes,
		tokenIds,
		priceSeries,
		fills: mergedFills,
		restingOrders,
		desiredQuotes,
		holdings: buildHoldingsFromFills(mergedFills),
		latestDecision: decisionRow?.outcome
			? {
					decidedAtMs: decisionMs,
					status: decisionRow.plan_status,
					outcome: decisionRow.outcome,
					reason: decisionRow.reason,
					detail: decisionRow.plan_detail,
				}
			: null,
		fillSource,
		fillsTruncated,
		tradesTruncated,
		restingOrdersTruncated,
	});

	const includeSvg = input.include_svg !== "false";
	const svg = includeSvg
		? renderAlgorithmMarketTraceSvg(trace, {
				width: DEFAULT_TRACE_SVG_WIDTH,
				height: DEFAULT_TRACE_SVG_HEIGHT,
			})
		: null;
	const digests =
		svg !== null ? computeAlgorithmTraceDigests(trace, svg) : null;
	const traceDigest = digests ? digests.traceDigest : hashCanonical(trace);
	const imageSha256 = digests ? digests.imageSha256 : null;

	const outcomeLabelFor = (tokenId: string): string =>
		tokenId === tokenIds[1] ? outcomes[1] : outcomes[0];

	const { positionTimeline, ...traceRest } = trace;
	const response: PolyAccountActiveMarketTraceResponse = {
		billing_account_id: accountId,
		mode,
		condition_id: lcCondition,
		captured_at: capturedAtIso,
		account: {
			wallet_address:
				wallet?.kind === "paper" ? null : (wallet?.address ?? null),
			funder_address:
				wallet?.kind === "paper" ? null : (wallet?.funder_address ?? null),
			wallet_kind:
				wallet?.kind === "paper"
					? "paper"
					: wallet?.kind === "privy_live"
						? "privy_live"
						: null,
		},
		market: {
			title: marketTitle,
			event_slug: metadata?.event_slug ?? matchedSlateItem?.eventSlug ?? null,
			market_slug: metadata?.market_slug ?? null,
			outcomes: [outcomes[0], outcomes[1]],
			token_ids: [tokenIds[0], tokenIds[1]],
		},
		trace: {
			...traceRest,
			outcomes: [traceRest.outcomes[0], traceRest.outcomes[1]],
			tokenIds: [traceRest.tokenIds[0], traceRest.tokenIds[1]],
			priceSeries: [...traceRest.priceSeries],
			markers: [...traceRest.markers],
			lines: [...traceRest.lines],
			zones: [...traceRest.zones],
			...(positionTimeline ? { positionTimeline: [...positionTimeline] } : {}),
		},
		trace_digest: traceDigest,
		...(svg !== null && imageSha256 !== null
			? {
					image: {
						mime: "image/svg+xml" as const,
						width: DEFAULT_TRACE_SVG_WIDTH,
						height: DEFAULT_TRACE_SVG_HEIGHT,
						svg,
						sha256: imageSha256,
					},
				}
			: {}),
		resting_orders: restingOrders.map((o) => ({
			order_id: o.orderId,
			token_id: o.tokenId,
			side: o.side,
			limit_price: o.limitPrice,
			shares: o.shares,
			placed_at:
				o.placedAtMs !== null ? new Date(o.placedAtMs).toISOString() : null,
			status: o.status,
		})),
		recent_fills: [...mergedFills]
			.sort(
				(a, b) => b.tsMs - a.tsMs || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
			)
			.slice(0, 60)
			.map((f) => ({
				id: f.id,
				ts_ms: f.tsMs,
				token_id: f.tokenId,
				outcome: outcomeLabelFor(f.tokenId),
				side: f.side,
				price: f.price,
				shares: f.shares,
				role: f.role,
				order_id: f.orderId,
				fee_usdc: f.feeUsdc,
			})),
		...(eventSiblings.length > 0 ? { event_siblings: eventSiblings } : {}),
	};

	const tEnd = performance.now();
	return {
		response,
		timings: {
			dbMs: Math.round((tAfterDb - tStart) * 10) / 10,
			traceMs: Math.round((tEnd - tAfterDb) * 10) / 10,
			totalMs: Math.round((tEnd - tStart) * 10) / 10,
		},
	};
}
