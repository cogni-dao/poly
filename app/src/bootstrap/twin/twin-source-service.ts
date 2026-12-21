// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/twin/twin-source-service`
 * Purpose: Serve this environment's public `poly.maker.twin-source.v1` stamp
 *   (task.1791071152, hub atom `production-twin`) from two `node-ai` capability reads, with the
 *   load bounds the design names; or, with `armAlias`, one named paper arm's
 *   `poly.maker.arm-stamp.v1` (task.1791071166), one service and cache per alias.
 * Scope: Read orchestration and caching. The body is built by the pure `buildTwinSource`.
 * Invariants:
 *   - NAMED_SOURCE_ONLY: with no named source the service answers `not_configured` and reads
 *     nothing.
 *   - LOAD_BOUND: the policy part is cached 15 s; the settled part (only on request) is cached
 *     10 min per hour window and per window length (`7d` default, `24h` on request, bug.5237)
 *     with one read in flight per length; a failure is cached 5 min.
 *   - UNKNOWN_IS_NULL: a failed settled read is `settled: null` with a reason, never zeros.
 * Side-effects: DB reads through the injected readers.
 * Links: https://poly.cognidao.org/knowledge/production-twin
 * @internal
 */

import {
	MARKET_MAKER_ALGORITHM_ID,
	type PolyMakerArmFacts,
	PolyMakerArmStampSchema,
	type PolyMakerStampWindow,
	type PolyMakerTwinSettled,
	type PolyMakerTwinSource,
	PolyMakerTwinSourceSchema,
} from "@cogni/poly-node-contracts";
import {
	buildTwinSource,
	twinSettledOf,
	twinSettledWindow,
} from "@/features/algorithms/market-maker/twin";
import type { AlgorithmNetPnlReader } from "../capabilities/algorithm-net-pnl-calculator";
import type { MakerSideResult } from "./node-ai-maker-reads";

export const TWIN_SOURCE_POLICY_TTL_MS = 15_000;
export const TWIN_SOURCE_SETTLED_TTL_MS = 10 * 60_000;
export const TWIN_SOURCE_FAILURE_TTL_MS = 5 * 60_000;

export type TwinSourceResult =
	| {
			readonly status: "ok";
			/** A `poly.maker.arm-stamp.v1` body when the service serves an arm. */
			readonly body: PolyMakerTwinSource;
	  }
	| { readonly status: "not_configured" }
	| { readonly status: "unavailable"; readonly reason: string };

type ArmCost = Omit<PolyMakerArmFacts, "alias">;

type Settled =
	| {
			readonly status: "ok";
			readonly value: PolyMakerTwinSettled;
			readonly cost: ArmCost;
	  }
	| { readonly status: "unavailable"; readonly reason: string };

const UNKNOWN_COST: ArmCost = {
	buy_cost_usdc: null,
	open_markets: null,
	open_cost_usdc: null,
};

/**
 * The cache holds the per-market ratios for both window keys. A reader that sent no `window`
 * gets the old body shape without them (rollout compatibility with strict parsers, bug.5237).
 */
function withoutUnaskedRatios(settled: Settled, asked: boolean): Settled {
	if (asked || settled.status !== "ok") return settled;
	const {
		net_pnl_per_market_usdc: _net,
		fills_per_market: _fills,
		...rest
	} = settled.value;
	return { ...settled, value: rest };
}

export function createTwinSourceService(deps: {
	readonly sourceAccountId: string | null;
	readonly readSide: (
		billingAccountId: string,
		routeId: string,
	) => Promise<MakerSideResult>;
	readonly readNetPnl: AlgorithmNetPnlReader;
	readonly now?: () => number;
	/**
	 * task.1791071166: when set, the body is a `poly.maker.arm-stamp.v1` for this public alias:
	 * the same twin-source body plus the alias and the settled read's buy and open cost.
	 */
	readonly armAlias?: string;
}) {
	const now = deps.now ?? Date.now;
	let policy: { at: number; result: MakerSideResult } | null = null;
	type SettledCache = {
		windowEndMs: number;
		at: number;
		ttl: number;
		value: Settled;
	};
	// One cache and one read in flight per window length: at most two keys, so no unbounded map.
	const settledCache: Record<PolyMakerStampWindow, SettledCache | null> = {
		"7d": null,
		"24h": null,
	};
	const settledInFlight: Record<PolyMakerStampWindow, Promise<Settled> | null> =
		{ "7d": null, "24h": null };

	const readPolicy = async (accountId: string): Promise<MakerSideResult> => {
		if (policy && now() - policy.at < TWIN_SOURCE_POLICY_TTL_MS)
			return policy.result;
		const result = await deps.readSide(accountId, "poly.maker.twin_source");
		policy = { at: now(), result };
		return result;
	};

	const readSettled = async (
		accountId: string,
		length: PolyMakerStampWindow,
	): Promise<Settled> => {
		const window = twinSettledWindow(now(), length);
		const cached = settledCache[length];
		if (
			cached &&
			cached.windowEndMs === window.endMs &&
			now() - cached.at < cached.ttl
		)
			return cached.value;
		const inFlight = settledInFlight[length];
		if (inFlight) return inFlight;
		settledInFlight[length] = (async (): Promise<Settled> => {
			let value: Settled;
			try {
				const r = await deps.readNetPnl({
					billingAccountId: accountId,
					algorithmId: MARKET_MAKER_ALGORITHM_ID,
					windowStart: new Date(window.startMs).toISOString(),
					windowEnd: new Date(window.endMs).toISOString(),
				});
				value =
					r.status === "ok"
						? {
								status: "ok",
								value: twinSettledOf(r.aggregate, { perMarket: true }),
								cost: {
									buy_cost_usdc: r.aggregate.settled.buy_cost_usdc,
									open_markets: r.aggregate.open.markets,
									open_cost_usdc: r.aggregate.open.cost_usdc,
								},
							}
						: { status: "unavailable", reason: `settled_${r.status}` };
			} catch {
				value = { status: "unavailable", reason: "settled_failed" };
			}
			settledCache[length] = {
				windowEndMs: window.endMs,
				at: now(),
				ttl:
					value.status === "ok"
						? TWIN_SOURCE_SETTLED_TTL_MS
						: TWIN_SOURCE_FAILURE_TTL_MS,
				value,
			};
			return value;
		})().finally(() => {
			settledInFlight[length] = null;
		});
		return settledInFlight[length] as Promise<Settled>;
	};

	return async (options: {
		readonly settled: boolean;
		/** bug.5237: the window the reader asked for. Absent: the `7d` default and the old body shape. */
		readonly window?: PolyMakerStampWindow;
	}): Promise<TwinSourceResult> => {
		const accountId = deps.sourceAccountId;
		if (!accountId) return { status: "not_configured" };
		const side = await readPolicy(accountId);
		if (side.status === "no_control")
			return { status: "unavailable", reason: "no_control" };
		if (side.status === "authority_unavailable")
			return { status: "unavailable", reason: "authority_unavailable" };
		if (side.status === "failed")
			return { status: "unavailable", reason: side.reason };
		const settledPart: Settled = options.settled
			? withoutUnaskedRatios(
					await readSettled(accountId, options.window ?? "7d"),
					options.window !== undefined,
				)
			: { status: "unavailable", reason: "not_requested" };
		const body = buildTwinSource({
			facts: side.side.facts,
			policy: side.side.policy,
			settled: settledPart,
		});
		if (deps.armAlias !== undefined) {
			const cost = settledPart.status === "ok" ? settledPart.cost : UNKNOWN_COST;
			const arm = PolyMakerArmStampSchema.safeParse({
				...body,
				arm: { alias: deps.armAlias, ...cost },
			});
			return arm.success
				? { status: "ok", body: arm.data }
				: { status: "unavailable", reason: "invalid_output" };
		}
		const parsed = PolyMakerTwinSourceSchema.safeParse(body);
		return parsed.success
			? { status: "ok", body: parsed.data }
			: { status: "unavailable", reason: "invalid_output" };
	};
}

export type TwinSourceService = ReturnType<typeof createTwinSourceService>;
