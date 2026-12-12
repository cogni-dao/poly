// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/trading/clob-executor`
 * Purpose: Generic Polymarket placement seam. Adapts `MarketProviderPort.placeOrder` into a single `(intent) => receipt` function with structured logs + bounded-label metrics. Shared across every placement path in the poly app — agent tool (via `bootstrap/capabilities/poly-trade.ts`), autonomous mirror-coordinator (CP4.3), and future WS ingester (P4).
 * Scope: Pure composition. Does not instantiate adapters, does not read env, does not import `@polymarket/clob-client` or `@privy-io/node` (those live behind the `bootstrap/capabilities/poly-trade.ts` dynamic-import boundary).
 * Invariants:
 *   - EXECUTOR_SEAM_IS_PLACE_ORDER_FN — callers inject `placeOrder`, not the adapter instance. Stack tests substitute without monkey-patching.
 *   - NO_STATIC_CLOB_IMPORT — this module MUST NOT import `@polymarket/clob-client`; Biome `noRestrictedImports` enforces at review.
 *   - BOUNDED_METRIC_RESULT — the `result` label is one of {ok, rejected, error}.
 *   - TRADING_IS_GENERIC — MUST NOT import from `features/copy-trade/` or `features/wallet-watch/`.
 * Side-effects: logger + metrics calls only (both are caller-supplied sinks; default no-op).
 * @public
 */

import { EVENT_NAMES } from "@cogni/node-shared/observability/events";
import type {
  LoggerPort,
  MetricsPort,
  OrderIntent,
  OrderReceipt,
} from "@cogni/poly-market-provider";
import { BELOW_MARKET_MIN_CODE } from "@cogni/poly-market-provider";
import {
	ClobRejectionError,
	POLY_CLOB_ERROR_CODES,
} from "@cogni/poly-market-provider/adapters/polymarket";
import type { NonExecutionProof } from "./order-ledger.types";

/** Affirmative phase evidence, minted only outside the venue placement call.
 * Keep the original error (including its stack, details and cause) as cause.
 */
export class PlacementPreDispatchError extends Error {
	public readonly details = {
		error_class: "PlacementPreDispatchError",
		phase: "placement_dispatch_not_started",
	} as const;

	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "PlacementPreDispatchError";
	}
}

/**
 * Metric names emitted by the executor. Dashboards reference these.
 * Names retain the `poly_copy_trade_execute_*` prefix from PR #900 for
 * prom-series continuity; the executor itself is generic (any placement path),
 * so `CLOB_EXECUTOR_METRICS` is the canonical name going forward.
 */
export const CLOB_EXECUTOR_METRICS = {
  placeTotal: "poly_copy_trade_execute_total",
  placeDurationMs: "poly_copy_trade_execute_duration_ms",
} as const;

/** @deprecated Renamed to `CLOB_EXECUTOR_METRICS` in CP4.3b. Kept as alias. */
export const COPY_TRADE_EXECUTOR_METRICS = CLOB_EXECUTOR_METRICS;

export interface ClobExecutorDeps {
  /**
   * The mockable seam. In production `bootstrap/capabilities/copy-trade.ts`
   * binds `PolymarketClobAdapter.placeOrder`. In stack/unit tests callers
   * substitute a fake fn implementing `MarketProviderPort["placeOrder"]`.
   */
  placeOrder: (intent: OrderIntent) => Promise<OrderReceipt>;
  /** Structured log sink (pino-compatible). Defaults to caller-provided. */
  logger: LoggerPort;
  /** Metrics sink (prom-client via adapter). Defaults to caller-provided. */
  metrics: MetricsPort;
}

/** @deprecated Renamed to `ClobExecutorDeps` in CP4.3b. Kept as alias. */
export type CopyTradeExecutorDeps = ClobExecutorDeps;

export type ClobExecutor = (intent: OrderIntent) => Promise<OrderReceipt>;

/** @deprecated Renamed to `ClobExecutor` in CP4.3b. Kept as alias. */
export type CopyTradeExecutor = ClobExecutor;

/**
 * Build the executor function. Structured-log shape:
 *   {event: "poly.copy_trade.execute", phase: "start|ok|rejected|error",
 *    client_order_id, market_id, side, size_usdc, limit_price,
 *    duration_ms, order_id?, error?}
 *
 * Rejections (CLOB returned `success:false` or missing `orderID`) are
 * distinguished from errors (network/bug) via the `result` metric label.
 * The adapter throws a message containing `"CLOB rejected order"` on
 * rejection — the executor parses that prefix to bucket correctly.
 */
export function createClobExecutor(deps: ClobExecutorDeps): ClobExecutor {
  // `subcomponent` (not `component`) so pino bindings layer cleanly with the
  // downstream adapter's `component: "poly-clob-adapter"` child — we want both
  // fields visible in Loki, not shadowed.
  const log = deps.logger.child({ subcomponent: "copy-trade-executor" });

  return async function executePlacement(
    intent: OrderIntent
  ): Promise<OrderReceipt> {
    const start = Date.now();
    const baseFields = {
      event: EVENT_NAMES.POLY_COPY_TRADE_EXECUTE,
      client_order_id: intent.client_order_id,
      market_id: intent.market_id,
      side: intent.side,
      size_usdc: intent.size_usdc,
      limit_price: intent.limit_price,
    };
    log.info({ ...baseFields, phase: "start" }, "execute: start");

    try {
      const receipt = await deps.placeOrder(intent);
      const duration_ms = Date.now() - start;
      deps.metrics.incr(COPY_TRADE_EXECUTOR_METRICS.placeTotal, {
        result: "ok",
      });
      deps.metrics.observeDurationMs(
        COPY_TRADE_EXECUTOR_METRICS.placeDurationMs,
        duration_ms,
        { result: "ok" }
      );
      log.info(
        {
          ...baseFields,
          phase: "ok",
          duration_ms,
          order_id: receipt.order_id,
          status: receipt.status,
          filled_size_usdc: receipt.filled_size_usdc,
        },
        "execute: ok"
      );
      return receipt;
    } catch (err: unknown) {
      const duration_ms = Date.now() - start;
      const msg = err instanceof Error ? err.message : String(err);
      const result = msg.includes("CLOB rejected order") ? "rejected" : "error";
      deps.metrics.incr(COPY_TRADE_EXECUTOR_METRICS.placeTotal, { result });
      deps.metrics.observeDurationMs(
        COPY_TRADE_EXECUTOR_METRICS.placeDurationMs,
        duration_ms,
        { result }
      );
      // CLOB rejection bodies can contain EIP-712 domain dumps; cap at 512 to
      // keep log lines bounded. Matches adapter's truncation behavior.
      const truncated = msg.length > 512 ? `${msg.slice(0, 512)}…` : msg;
      log.error(
        { ...baseFields, phase: result, duration_ms, error: truncated },
        `execute: ${result}`
      );
      throw err;
    }
  };
}

const CLOB_ERROR_CODES = new Set<string>(Object.values(POLY_CLOB_ERROR_CODES));
const CANONICAL_BELOW_MIN_ORDER_SIZE =
	/^invalid amount for a marketable BUY order \(\$\d+(?:\.\d+)?\), min size: \$\d+(?:\.\d+)? \(https:\/\/clob\.polymarket\.com\/order\)$/;

/**
 * Production bundles may load two copies of the provider package, so
 * `instanceof ClobRejectionError` is not a stable boundary. The error name and
 * complete structured details are the cross-bundle contract. The one generic
 * client error accepted here must carry both the adapter's below-min code and
 * the CLOB's canonical pre-acceptance rejection; transport errors fail closed.
 */
export function isStructuredClobRejection(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const candidate = error as {
		name?: unknown;
		message?: unknown;
		details?: {
			error_code?: unknown;
			reason?: unknown;
			response_keys?: unknown;
		};
	};
	const hasStructuredDetails =
		candidate.details !== null &&
		typeof candidate.details === "object" &&
		typeof candidate.details.error_code === "string" &&
		CLOB_ERROR_CODES.has(candidate.details.error_code) &&
		Array.isArray(candidate.details.response_keys) &&
		candidate.details.response_keys.every((key) => typeof key === "string");
	if (!hasStructuredDetails) return false;
	if (candidate.name === "ClobRejectionError") return true;
	return (
		candidate.details?.error_code === POLY_CLOB_ERROR_CODES.belowMinOrderSize &&
		candidate.details?.reason === POLY_CLOB_ERROR_CODES.belowMinOrderSize &&
		typeof candidate.message === "string" &&
		CANONICAL_BELOW_MIN_ORDER_SIZE.test(candidate.message)
	);
}

/** Preserve affirmative placement evidence across shared callers. Transport errors,
 * missing IDs and free-form text never establish nonexecution. The timestamp is
 * supplied by the runtime; no clock or IO belongs to this translation.
 */
export function placementNonExecutionProof(
	error: unknown,
	observedAt: string,
): NonExecutionProof | undefined {
	// The mirror executor also publishes a bundler-stable denial contract.
	const details = error && typeof error === "object" && "details" in error
		? error.details as { error_class?: unknown; error_code?: unknown; reason?: unknown; phase?: unknown } | null
		: null;
	if (
		details?.error_class === "PlacementPreDispatchError" &&
		details.phase === "placement_dispatch_not_started"
	) {
		const message =
			error && typeof error === "object" && "message" in error
				? error.message
				: undefined;
		return {
			source: "pre_dispatch_retirement",
			reason:
				typeof message === "string" && message.length > 0
					? message.slice(0, 512)
					: "placement_dispatch_not_started",
			observed_at: observedAt,
		};
	}
	if (details?.error_class === "PolyTradeExecutorError" && details.error_code === "authorize_denied") {
		return {
			source: "executor_authorize_denied",
			reason: typeof details.reason === "string" && details.reason.length > 0
				? details.reason.slice(0, 512) : "authorize_denied",
			observed_at: observedAt,
		};
	}
	if (!(error instanceof Error)) return undefined;
	const typed = error as Error & {
		code?: unknown;
		details?: { error_code?: unknown };
	};
	let source: NonExecutionProof["source"];
	if (
		error.name === "PolyTradeExecutorError" &&
		typed.code === "not_authorized"
	) {
		source = "executor_authorize_denied";
	} else if (typed.code === BELOW_MARKET_MIN_CODE) {
		source = "pre_dispatch_retirement";
	} else if (
		error instanceof ClobRejectionError ||
		isStructuredClobRejection(error)
	) {
		source = [
			"dispatch_aborted",
			"dispatch_deadline_exceeded",
			"dispatch_guard_unavailable",
		].includes(String(typed.details?.error_code))
			? "pre_dispatch_retirement"
			: "venue_explicit_rejection";
	} else return undefined;
	return {
		source,
		reason: (error.message || error.name).slice(0, 512),
		observed_at: observedAt,
	};
}
