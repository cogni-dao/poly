// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/maker-twin-follow-job`
 * Purpose: The production twin follower's orchestration (task.1791071152, hub atom
 *   `production-twin`): no write on doubt (live twin, failed reads, backwards stamp), the
 *   chained three-step cycle, a conflict ending the tick, refusal-code mapping; the journal's
 *   hold/refresh/new-row rule; the stamp fetch bounds; and the config-hash pin against the
 *   production reference hash. Fakes only; no database, no network.
 * Links: https://poly.cognidao.org/knowledge/production-twin
 */

import type { PolyMakerTwinSource } from "@cogni/poly-node-contracts";
import { describe, expect, it, vi } from "vitest";
import {
	refusalReason,
	runTwinFollowTick,
	type TwinApplyOutcome,
	type TwinFollowDeps,
} from "@/bootstrap/jobs/maker-twin-follow.job";
import type { TwinFollowBinding } from "@/bootstrap/twin/bindings";
import { createTwinJournalWriter } from "@/bootstrap/twin/journal";
import {
	type MakerRow,
	makerSideOf,
} from "@/bootstrap/twin/node-ai-maker-reads";
import {
	fetchTwinStamp,
	TWIN_STAMP_MAX_BYTES,
} from "@/bootstrap/twin/stamp-fetch";
import {
	MARKET_MAKER_REFERENCE_CONFIG,
	MARKET_MAKER_REFERENCE_CONFIG_HASH,
} from "@/features/algorithms/market-maker/presets";
import {
	makerConfigHash,
	makerPolicyHash,
} from "@/features/algorithms/market-maker/twin";

const MAKER = "poly.market-maker.two-sided" as const;
const DIGEST = "46037dc0cb10916235b0bf6daabd09145b240b58";
const T = Date.parse("2026-12-18T21:00:00.000Z");

const policy = (maxOpen: number): Record<string, unknown> => ({
	market: { kind: "ranked_universe", liveSlots: 4, paperSlots: 0 },
	config: { ...MARKET_MAKER_REFERENCE_CONFIG },
	maxMarkets: 4,
	risk: { nightLossStopUsd: 40, lossBudgetUsd: 50, maxOpenCostUsd: maxOpen },
});
const SOURCE_POLICY = policy(500);
// Differs from production in market and maxMarkets (followed) and in risk (the twin owner's).
const TWIN_POLICY = {
	...policy(120),
	market: { kind: "ranked_universe", liveSlots: 2, paperSlots: 0 },
	maxMarkets: 2,
};
// Differs from production in risk only.
const TWIN_RISK_ONLY = policy(120);

function makerRow(over: Partial<MakerRow> & { revision: number }): MakerRow & {
	revision: number;
} {
	return {
		assignmentId: "market-maker:preview",
		algorithmId: MAKER,
		desiredEnabled: true,
		configStatus: "available",
		effectiveConfig: TWIN_POLICY,
		riskStartMs: 0,
		stopStatus: null,
		stopObservedAt: null,
		observation: {
			observedRevision: over.revision,
			leaderEpoch: 1,
			buildSha: "a".repeat(40),
			plannerDigest: DIGEST,
			status: "ENABLED",
			observedAt: new Date(T).toISOString(),
			freshUntil: null,
			availabilityReason: null,
		},
		...over,
	};
}

function stamp(revision: number): PolyMakerTwinSource {
	return {
		control: { revision, desired_enabled: true, policy: SOURCE_POLICY },
		policy_hash: makerPolicyHash(SOURCE_POLICY) as string,
		version: {
			key: {
				algorithm_id: MAKER,
				planner_digest: DIGEST,
				config_hash: MARKET_MAKER_REFERENCE_CONFIG_HASH,
			},
			state: "known",
			reason: null,
		},
		settled: null,
		settled_reason: "not_requested",
	};
}

const binding: TwinFollowBinding = {
	sourceEnvironment: "production",
	sourceUrl: "https://example.invalid/api/v1/public/poly/maker-twin-source",
	twinBillingAccountId: "6ff6ea71-3a86-4a65-b3ed-435df1e27b0d",
	algorithmId: MAKER,
};

const logger = () => {
	const l = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		child: vi.fn(),
	};
	l.child.mockReturnValue(l);
	return l;
};

function deps(over: Partial<TwinFollowDeps> = {}) {
	const apply = vi.fn(
		async (_input: unknown): Promise<TwinApplyOutcome> => ({
			status: "ok",
			revision: 1,
		}),
	);
	const record = vi.fn(
		async (_entry: unknown, _nowMs: number) => "inserted" as const,
	);
	const d: TwinFollowDeps = {
		binding,
		environment: "preview",
		fetchStamp: async () => ({ status: "ok", stamp: stamp(22) }),
		readTwin: async () => ({
			status: "ok",
			side: makerSideOf(makerRow({ revision: 18 }), "paper"),
		}),
		readLastCommand: async () => null,
		apply,
		journal: {
			lastSourceRevision: async () => 19,
			record,
			prune: async () => {},
		},
		logger: logger() as never,
		now: () => T,
		...over,
	};
	return { d, apply, record };
}

describe("runTwinFollowTick", () => {
	it("cycles an enabled twin with chained revisions and keys, and journals policy skew", async () => {
		const { d, apply, record } = deps();
		await runTwinFollowTick(d);
		expect(
			apply.mock.calls.map(([a]) => [
				(a as { step: { action: string } }).step.action,
				(a as { step: { expectedRevision: number } }).step.expectedRevision,
				(a as { step: { idempotencyKey: string } }).step.idempotencyKey,
			]),
		).toEqual([
			["disable", 18, "twin-follow:22:18:disable"],
			["configure", 19, "twin-follow:22:19:configure"],
			["enable", 20, "twin-follow:22:20:enable"],
		]);
		expect(record).toHaveBeenCalledWith(
			expect.objectContaining({ state: "skew", reason: "policy" }),
			T,
		);
	});

	it("carries the twin's own risk into the configure it sends (bug.5244)", async () => {
		const { d, apply } = deps();
		await runTwinFollowTick(d);
		const configure = apply.mock.calls
			.map(([a]) => a as { step: { action: string }; policy: unknown })
			.find((a) => a.step.action === "configure");
		expect(configure?.policy).toEqual({
			...SOURCE_POLICY,
			risk: TWIN_POLICY.risk,
		});
	});

	it("writes nothing to an enabled twin that differs only in risk, journals match with full policy hashes, and logs risk_differs (bug.5339)", async () => {
		const { d, apply, record } = deps({
			readTwin: async () => ({
				status: "ok",
				side: makerSideOf(
					makerRow({ revision: 18, effectiveConfig: TWIN_RISK_ONLY }),
					"paper",
				),
			}),
		});
		await runTwinFollowTick(d);
		expect(apply).not.toHaveBeenCalled();
		expect(record).toHaveBeenCalledWith(
			expect.objectContaining({
				state: "match",
				reason: null,
				sourcePolicyHash: makerPolicyHash(SOURCE_POLICY),
				twinPolicyHash: makerPolicyHash(TWIN_RISK_ONLY),
			}),
			T,
		);
		expect(makerPolicyHash(SOURCE_POLICY)).not.toBe(
			makerPolicyHash(TWIN_RISK_ONLY),
		);
		const tick = (d.logger.info as ReturnType<typeof vi.fn>).mock.calls.find(
			([f]) => (f as { plan?: string }).plan !== undefined,
		);
		expect(tick?.[0]).toEqual(
			expect.objectContaining({
				plan: "in_sync",
				risk_differs: true,
				state: "match",
				state_reason: null,
			}),
		);
	});

	it("never writes and journals source_unknown when the stamp policy is missing", async () => {
		const missingPolicyStamp: PolyMakerTwinSource = {
			...stamp(22),
			control: { revision: 22, desired_enabled: true, policy: null },
		};
		const { d, apply, record } = deps({
			fetchStamp: async () => ({ status: "ok", stamp: missingPolicyStamp }),
		});
		await runTwinFollowTick(d);
		expect(apply).not.toHaveBeenCalled();
		expect(record).toHaveBeenCalledWith(
			expect.objectContaining({ state: "unknown", reason: "source_unknown" }),
			T,
		);
	});

	it("re-enables a follower-disabled twin that differs only in risk, without a configure", async () => {
		const { d, apply } = deps({
			readTwin: async () => ({
				status: "ok",
				side: makerSideOf(
					makerRow({
						revision: 9,
						desiredEnabled: false,
						effectiveConfig: TWIN_RISK_ONLY,
					}),
					"paper",
				),
			}),
			readLastCommand: async () => ({
				actorIsFollower: true,
				action: "disable",
				idempotencyKey: "twin-follow:40:8:disable",
			}),
		});
		await runTwinFollowTick(d);
		expect(
			apply.mock.calls.map(
				([a]) => (a as { step: { action: string } }).step.action,
			),
		).toEqual(["enable"]);
	});

	it("logs risk_differs false when the twin equals production", async () => {
		const { d } = deps({
			readTwin: async () => ({
				status: "ok",
				side: makerSideOf(
					makerRow({ revision: 18, effectiveConfig: SOURCE_POLICY }),
					"paper",
				),
			}),
		});
		await runTwinFollowTick(d);
		const tick = (d.logger.info as ReturnType<typeof vi.fn>).mock.calls.find(
			([f]) => (f as { plan?: string }).plan !== undefined,
		);
		expect(tick?.[0]).toEqual(
			expect.objectContaining({ plan: "in_sync", risk_differs: false }),
		);
	});

	it("ends the tick at a conflict", async () => {
		const apply = vi
			.fn()
			.mockResolvedValueOnce({ status: "ok", revision: 19 })
			.mockResolvedValueOnce({ status: "refused", code: "revision_conflict" });
		const { d } = deps({ apply });
		await runTwinFollowTick(d);
		expect(apply).toHaveBeenCalledTimes(2);
	});

	it("never writes a live-venue twin", async () => {
		const { d, apply } = deps({
			readTwin: async () => ({
				status: "ok",
				side: makerSideOf(makerRow({ revision: 18 }), "live"),
			}),
		});
		await runTwinFollowTick(d);
		expect(apply).not.toHaveBeenCalled();
	});

	it("never writes when the last command cannot be read", async () => {
		const { d, apply, record } = deps({
			readLastCommand: async () => {
				throw new Error("db down");
			},
		});
		await runTwinFollowTick(d);
		expect(apply).not.toHaveBeenCalled();
		expect(record).toHaveBeenCalled();
	});

	it("never writes on a backwards source revision, and journals source_unknown", async () => {
		const { d, apply, record } = deps({
			fetchStamp: async () => ({ status: "ok", stamp: stamp(18) }),
		});
		await runTwinFollowTick(d);
		expect(apply).not.toHaveBeenCalled();
		expect(record).toHaveBeenCalledWith(
			expect.objectContaining({ state: "unknown", reason: "source_unknown" }),
			T,
		);
	});

	it("never writes on an unreadable stamp", async () => {
		const { d, apply } = deps({
			fetchStamp: async () => ({ status: "failed", reason: "stamp_http_404" }),
		});
		await runTwinFollowTick(d);
		expect(apply).not.toHaveBeenCalled();
	});

	it("maps refusals to the design's reasons", () => {
		expect(refusalReason("denied")).toBe("grant_missing");
		expect(refusalReason("paper_experiment_fenced")).toBe("twin_not_eligible");
		expect(refusalReason("stop_unconfirmed")).toBe("stop_unconfirmed");
	});
});

describe("config hash pin", () => {
	it("hashes the production policy's resolved entry config to the reference decision hash", () => {
		const side = makerSideOf(
			makerRow({ revision: 22, effectiveConfig: SOURCE_POLICY }),
			"live",
		);
		expect(makerConfigHash(side.facts.entryConfig)).toBe(
			MARKET_MAKER_REFERENCE_CONFIG_HASH,
		);
	});
});

describe("twin journal writer", () => {
	const entry = {
		billingAccountId: binding.twinBillingAccountId,
		environment: "preview",
		algorithmId: MAKER,
		state: "match" as const,
		reason: null,
		sourceRevision: 22,
		sourceKey: "k",
		sourcePolicyHash: "p",
		twinRevision: 20,
		twinKey: "k",
		twinPolicyHash: "p",
	};
	const latest = (lastSeenMs: number, state = "match") => [
		{
			started_at: new Date(T - 3_600_000),
			last_seen_at: new Date(lastSeenMs),
			state,
			reason: null,
			source_revision: 22,
			source_key: "k",
			source_policy_hash: "p",
			twin_revision: 20,
			twin_key: "k",
			twin_policy_hash: "p",
		},
	];
	const writer = (rows: unknown[]) => {
		const execute = vi.fn().mockResolvedValueOnce(rows).mockResolvedValue([]);
		return {
			execute,
			w: createTwinJournalWriter({ db: () => ({ execute }) as never }),
		};
	};

	it("holds a same-state row refreshed under 120 s ago", async () => {
		const { w, execute } = writer(latest(T - 60_000));
		expect(await w.record(entry, T)).toBe("held");
		expect(execute).toHaveBeenCalledTimes(1);
	});

	it("refreshes a same-state row after 120 s", async () => {
		const { w } = writer(latest(T - 150_000));
		expect(await w.record(entry, T)).toBe("refreshed");
	});

	it("starts a new row after a gap past 210 s, or on any change", async () => {
		expect(await writer(latest(T - 300_000)).w.record(entry, T)).toBe(
			"inserted",
		);
		expect(await writer(latest(T - 60_000, "skew")).w.record(entry, T)).toBe(
			"inserted",
		);
	});
});

describe("fetchTwinStamp", () => {
	const respond = (body: string, init: ResponseInit = {}) =>
		(async () => new Response(body, init)) as unknown as typeof fetch;

	it("parses a valid stamp", async () => {
		const r = await fetchTwinStamp(
			binding.sourceUrl,
			respond(JSON.stringify(stamp(22))),
		);
		expect(r.status).toBe("ok");
	});

	it("refuses an oversize body", async () => {
		const r = await fetchTwinStamp(
			binding.sourceUrl,
			respond("x".repeat(TWIN_STAMP_MAX_BYTES + 1)),
		);
		expect(r).toEqual({ status: "failed", reason: "stamp_oversize" });
	});

	it("refuses an invalid body and a non-2xx answer", async () => {
		expect(
			await fetchTwinStamp(binding.sourceUrl, respond('{"control":1}')),
		).toEqual({ status: "failed", reason: "stamp_invalid" });
		expect(
			await fetchTwinStamp(binding.sourceUrl, respond("{}", { status: 404 })),
		).toEqual({ status: "failed", reason: "stamp_http_404" });
	});

	it("refuses a redirect or network failure as unreachable", async () => {
		const throwing = (async () => {
			throw new TypeError("redirect mode is set to error");
		}) as unknown as typeof fetch;
		expect(await fetchTwinStamp(binding.sourceUrl, throwing)).toEqual({
			status: "failed",
			reason: "stamp_unreachable",
		});
	});
});
