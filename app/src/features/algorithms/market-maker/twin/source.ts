// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/twin/source`
 * Purpose: Build the public `poly.maker.twin-source.v1` stamp from one account's
 *   `poly.account.algorithms.v1` maker row and its settled `poly.account.algorithm-net-pnl.v1`
 *   aggregate, and pick the whole-hour window that aggregate covers (task.1791071152).
 * Scope: Pure. The bootstrap service does the authorized reads and the caching.
 * Invariants:
 *   - NOTHING_MORE: only the control revision, desired flag and policy, the policy hash, the
 *     version, and the settled subset leave the node. No account id, lineage, activity, slate,
 *     build or epoch.
 *   - HOUR_WINDOW: the settled window is `[H − W, H)` for the start H of the current UTC hour and
 *     W `7d` (default) or `24h` (bug.5237), so every reader in one hour gets one window per W and
 *     the aggregate is read once per hour per W.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/production-twin
 * @public
 */

import type {
	PolyAccountAlgorithmNetPnlResponse,
	PolyMakerStampWindow,
	PolyMakerTwinSettled,
	PolyMakerTwinSource,
} from "@cogni/poly-node-contracts";
import type { TwinSideVersion } from "./follow";
import {
	type MakerRunningFacts,
	makerFollowedPolicyHash,
	makerPolicyHash,
	resolveMakerVersion,
	type Sha256Text,
} from "./version-key";

export const TWIN_SETTLED_WINDOW_DAYS = 7;
const HOUR_MS = 3_600_000;

const WINDOW_HOURS: Readonly<Record<PolyMakerStampWindow, number>> = {
	"24h": 24,
	"7d": TWIN_SETTLED_WINDOW_DAYS * 24,
};

/** `[H − W, H)` for the start H of the current UTC hour; `W` defaults to 7 days. */
export function twinSettledWindow(
	nowMs: number,
	window: PolyMakerStampWindow = "7d",
): {
	startMs: number;
	endMs: number;
} {
	const endMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
	return { startMs: endMs - WINDOW_HOURS[window] * HOUR_MS, endMs };
}

const usd = (value: number): number => Math.round(value * 1e6) / 1e6;

/**
 * The settled subset the stamp publishes. `perMarket` (bug.5237) adds the two ratios of the same
 * aggregate; only a reader that asked for a window gets them.
 */
export function twinSettledOf(
	a: PolyAccountAlgorithmNetPnlResponse,
	options: { readonly perMarket?: boolean } = {},
): PolyMakerTwinSettled {
	const s = a.settled;
	return {
		window_start: a.window_start,
		window_end: a.window_end,
		read_at: a.read_at,
		outcomes_as_of: a.outcomes_as_of,
		modes: [...a.modes],
		markets: s.markets,
		fills: s.fills,
		net_pnl_usdc: s.net_pnl_usdc,
		lookback_complete: s.lookback_complete,
		fill_size_unknown: s.fill_size_unknown,
		unknown_fee_fills: s.unknown_fee_fills,
		net_short_tokens: s.net_short_tokens,
		outcome_conflicts: s.outcome_conflicts,
		...(options.perMarket
			? {
					net_pnl_per_market_usdc:
						s.markets > 0 && s.net_pnl_usdc !== null
							? usd(s.net_pnl_usdc / s.markets)
							: null,
					fills_per_market: s.markets > 0 ? usd(s.fills / s.markets) : null,
				}
			: {}),
	};
}

export function buildTwinSource(input: {
	readonly facts: MakerRunningFacts;
	/** The whole control policy, as `poly.account.algorithms.v1` `effectiveConfig` returns it. */
	readonly policy: Readonly<Record<string, unknown>> | null;
	readonly settled:
		| { readonly status: "ok"; readonly value: PolyMakerTwinSettled }
		| { readonly status: "unavailable"; readonly reason: string };
}): PolyMakerTwinSource {
	const version = resolveMakerVersion(input.facts);
	return {
		control: {
			revision: input.facts.revision,
			desired_enabled: input.facts.desiredEnabled,
			policy: input.policy ? { ...input.policy } : null,
		},
		policy_hash: makerPolicyHash(input.policy),
		version: {
			key: version.state === "known" ? version.key : null,
			state: version.state,
			reason: version.state === "unknown" ? version.reason : null,
		},
		settled: input.settled.status === "ok" ? input.settled.value : null,
		settled_reason:
			input.settled.status === "unavailable" ? input.settled.reason : null,
	};
}

/** The source side's version and followed policy hash, read back from a parsed stamp. */
export function sourceSideOf(source: PolyMakerTwinSource): TwinSideVersion {
	const v = source.version;
	const version: TwinSideVersion["version"] =
		v.state === "known" && v.key
			? {
					state: "known",
					key: {
						algorithm_id: v.key.algorithm_id,
						planner_digest: v.key.planner_digest,
						config_hash: v.key.config_hash as Sha256Text,
					},
				}
			: v.state === "off"
				? { state: "off" }
				: { state: "unknown", reason: v.reason ?? "unknown" };
	return {
		version,
		followedPolicyHash: makerFollowedPolicyHash(source.control.policy),
	};
}
