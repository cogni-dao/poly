// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof of `poly.paper-experiment.arm-metrics.v1` and `poly.paper-experiment@1`
 * on standard owner grants (task.1791071148, design atom `paper-metric-publication`, scenario
 * table).
 *
 * Invariants proven:
 *   - GRANT_IS_AUTHORITY: the owner reads as `owner`; `node-ai` reads as `delegated` only on an
 *     account whose owner granted it `account:read`; a stranger and `node-ai` without a grant
 *     are denied; after the owner turns the grant Off the next calculator read refuses.
 *   - PAPER_ONLY: a live fill on the same account never enters the arm read.
 *   - READ_CONTRACT: settled net per condition sums to the account net, including a SELL leg.
 *   - CALCULATOR: (a) net per settled market; `version_unproven` on another digest and on the
 *     newest placed row before `lookback_start` carrying another digest; COHORT_PIN: an
 *     older fill under another hash refuses `config_changed` only on a cohort market (resolved
 *     in the window), never on a market resolved before it; (e) paired mean; (b) cohort counts.
 *   - DISCOVERY: the capability is listed under `account:read`.
 * Side-effects: IO (testcontainers Postgres)
 */

import { randomUUID } from "node:crypto";
import {
	polyCopyTradeDecisions,
	polyCopyTradeFills,
} from "@cogni/poly-db-schema/copy-trade";
import { polyMarketOutcomes } from "@cogni/poly-db-schema/trader-activity";
import {
	ACCOUNT_READ_SCOPE,
	polyPaperReadArmMetricsOperation,
} from "@cogni/poly-node-contracts";
import {
	deleteAccountGrants,
	seedAccountGrant,
} from "@tests/_fixtures/db/account-grants";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import { NODE_AI_PRINCIPAL_ID } from "@/bootstrap/capabilities/market-delta-node-ai-reader";
import { createPaperExperimentCalculator } from "@/bootstrap/capabilities/paper-experiment-calculator";
import { createNodeAiPaperExperimentReader } from "@/bootstrap/paper-arm-metrics-node-ai-reader";
import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	accountReadDiscoveryActions,
	executeAccountRead,
	paperArmMetricsAccountReadHandler,
} from "@/features/capability-plane";
import { billingAccounts, users } from "@/shared/db/schema";

const hex40 = () => `0x${randomUUID().replaceAll("-", "")}${"0".repeat(8)}`;
const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WINDOW = {
	start: new Date(NOW - 7 * DAY).toISOString(),
	end: new Date(NOW + HOUR).toISOString(),
};
const MAKER = "poly.market-maker.two-sided";
const CFG = `sha256:${"c".repeat(64)}`;
const CFG_R = `sha256:${"e".repeat(64)}`;
const CFG_OLD = `sha256:${"0".repeat(64)}`;
const DIGEST = `sha256:${"d".repeat(64)}`;
const DIGEST_OTHER = `sha256:${"f".repeat(64)}`;
// The 0114 lineage CHECK wants sha256 hex for version, config and input snapshot ids.
const lineage = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;
const tag = randomUUID().replaceAll("-", "").slice(0, 12);
const condition = (n: number) => `0x${tag}${String(n).padStart(52, "0")}`;
const token = (n: number, side: 1 | 2) =>
	`${n}${side}${tag.replace(/\D/g, "7")}`;

const log = {
	info: () => undefined,
	warn: () => undefined,
	error: () => undefined,
	debug: () => undefined,
	child() {
		return log;
	},
} as never;

type Arm = { owner: string; account: string };
const mk = (): Arm => ({ owner: randomUUID(), account: randomUUID() });
const C = mk(); // challenger arm, granted
const R = mk(); // reference arm, granted
const OLD = mk(); // older fill under another hash on a market resolved before the window, granted
const MIX = mk(); // older fill under another hash on a cohort market, granted
const PIN = mk(); // newest placed row before lookback_start carries another digest, granted
const NOGRANT = mk(); // paper rows, no grant to node-ai
const STRANGER = randomUUID();

let seq = 0;

function fill(args: {
	arm: Arm;
	market: number;
	side: 1 | 2;
	price: string;
	shares: string;
	fees: string;
	agoMs: number;
	configHash: string;
	mode?: "paper" | "live";
	sell?: boolean;
}) {
	seq += 1;
	return {
		billingAccountId: args.arm.account,
		createdByUserId: args.arm.owner,
		targetId: randomUUID(),
		fillId: `arm:${tag}:${seq}`,
		marketId: `prediction-market:polymarket:${condition(args.market)}`,
		observedAt: new Date(NOW - args.agoMs),
		clientOrderId: `arm-${tag}-${seq}`,
		orderId: `arm-order-${tag}-${seq}`,
		status: "filled",
		mode: args.mode ?? "paper",
		algorithmId: MAKER,
		algorithmVersionId: lineage(seq),
		configHash: args.configHash,
		inputSnapshotId: lineage(seq),
		assignmentId: `assign-${tag}`,
		correlationId: `corr-${tag}-${seq}`,
		price: args.price,
		shares: args.shares,
		feesUsdc: args.fees,
		attributes: {
			condition_id: condition(args.market),
			token_id: token(args.market, args.side),
			side: args.sell ? "SELL" : "BUY",
			placement: "limit",
			post_only: true,
		},
	};
}

function decision(args: {
	arm: Arm;
	outcome: "placed" | "skipped";
	reason?: string;
	digest: string | null;
	agoMs: number;
	configHash: string;
}) {
	seq += 1;
	return {
		billingAccountId: args.arm.account,
		createdByUserId: args.arm.owner,
		targetId: randomUUID(),
		fillId: `arm-decision:${tag}:${seq}`,
		outcome: args.outcome,
		reason: args.reason ?? null,
		intent: {
			market_id: `prediction-market:polymarket:${condition(1)}`,
			...(args.digest ? { planner_digest: args.digest } : {}),
		},
		decidedAt: new Date(NOW - args.agoMs),
		mode: "paper",
		algorithmId: MAKER,
		algorithmVersionId: lineage(seq),
		configHash: args.configHash,
		inputSnapshotId: lineage(seq),
		assignmentId: `assign-${tag}`,
		correlationId: `corr-d-${tag}-${seq}`,
	};
}

const ctx = () => {
	const controller = new AbortController();
	const budget = {
		timeoutMs: 60_000,
		maxSourceCalls: 6,
		maxRows: 1,
		maxResponseBytes: 65536,
	};
	return {
		window: WINDOW,
		signal: controller.signal,
		budget,
		read: <T>(source: (s: AbortSignal, b: typeof budget) => Promise<T>) =>
			source(controller.signal, budget),
	};
};

const armRead = (principalId: string, accountId: string) =>
	executeAccountRead({
		db: getAppDb(),
		ctx: {
			log,
			reqId: randomUUID(),
			traceId: randomUUID(),
			routeId: "test",
			clock: { now: () => new Date().toISOString() },
		},
		operation: polyPaperReadArmMetricsOperation,
		principalId,
		rawInput: {
			billing_account_id: accountId,
			algorithm_id: MAKER,
			window_start: WINDOW.start,
			window_end: WINDOW.end,
		},
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyPaperReadArmMetricsOperation.id],
		handler: paperArmMetricsAccountReadHandler,
	});

describe("paper arm metrics on owner grants (task.1791071148)", () => {
	const seed = getSeedDb();
	const calculator = createPaperExperimentCalculator({
		reader: createNodeAiPaperExperimentReader({ db: getAppDb, log }),
	});
	const arms = [C, R, OLD, MIX, PIN, NOGRANT];
	const grants: Record<string, string> = {};

	beforeAll(async () => {
		await seed.insert(users).values(
			[...arms.map((a) => a.owner), STRANGER].map((id) => ({
				id,
				name: `arm-${id}`,
				walletAddress: hex40(),
			})),
		);
		await seed.insert(billingAccounts).values(
			arms.map((a) => ({
				id: a.account,
				ownerUserId: a.owner,
				balanceCredits: 0n,
			})),
		);
		for (const arm of [C, R, OLD, MIX, PIN])
			grants[arm.account] = await seedAccountGrant(seed, {
				principalId: NODE_AI_PRINCIPAL_ID,
				accountId: arm.account,
				approvedBy: arm.owner,
			});
		// Markets 1-4 settle in the window: side 1 wins. C pays 0.40/share, R pays 0.50/share.
		const fills = [];
		for (const market of [1, 2, 3, 4]) {
			for (const [arm, price, configHash] of [
				[C, "0.40", CFG],
				[R, "0.50", CFG_R],
				[OLD, "0.40", CFG],
				[NOGRANT, "0.40", CFG],
			] as const)
				fills.push(
					fill({
						arm,
						market,
						side: 1,
						price,
						shares: "10",
						fees: "0.01",
						agoMs: 3 * DAY,
						configHash,
					}),
				);
		}
		fills.push(
			fill({
				arm: PIN,
				market: 1,
				side: 1,
				price: "0.40",
				shares: "10",
				fees: "0.01",
				agoMs: 3 * DAY,
				configHash: CFG,
			}),
		);
		// A SELL leg on OLD's market 1: (10 − 5) × 1 + 3 − 4 − 0.02 = 3.98 (per-condition sum proof).
		fills.push(
			fill({
				arm: OLD,
				market: 1,
				side: 1,
				price: "0.60",
				shares: "5",
				fees: "0.01",
				agoMs: 2 * DAY,
				configHash: CFG,
				sell: true,
			}),
		);
		// MIX: its cohort market 2 holds a fill from before the window under another hash.
		fills.push(
			fill({
				arm: MIX,
				market: 2,
				side: 1,
				price: "0.40",
				shares: "10",
				fees: "0.01",
				agoMs: 3 * DAY,
				configHash: CFG,
			}),
			fill({
				arm: MIX,
				market: 2,
				side: 1,
				price: "0.40",
				shares: "1",
				fees: "0.01",
				agoMs: 8 * DAY,
				configHash: CFG_OLD,
			}),
		);
		// OLD: a canceled requote in the window under another hash, on market 8, which is not a
		// cohort market (no outcome). It feeds neither (a) nor (e).
		fills.push({
			...fill({
				arm: OLD,
				market: 8,
				side: 1,
				price: "0.40",
				shares: "0",
				fees: "0",
				agoMs: DAY,
				configHash: CFG_OLD,
			}),
			status: "canceled",
		});
		// OLD: an older fill (inside the 30-day lookback) under another hash, on market 9,
		// which resolved before the window. It prices nothing in the cohort.
		fills.push(
			fill({
				arm: OLD,
				market: 9,
				side: 1,
				price: "0.40",
				shares: "1",
				fees: "0.01",
				agoMs: 10 * DAY,
				configHash: CFG_OLD,
			}),
		);
		// A live fill on C, written past the app: the paper read never counts it.
		fills.push(
			fill({
				arm: C,
				market: 2,
				side: 1,
				price: "0.50",
				shares: "3",
				fees: "0.01",
				agoMs: DAY,
				configHash: CFG,
				mode: "live",
			}),
		);
		await seed.insert(polyCopyTradeFills).values(fills);
		await seed.insert(polyMarketOutcomes).values([
			{
				conditionId: condition(9),
				tokenId: token(9, 1),
				outcome: "winner",
				payout: null,
				resolvedAt: new Date(NOW - 9 * DAY),
			},
			{
				conditionId: condition(9),
				tokenId: token(9, 2),
				outcome: "loser",
				payout: null,
				resolvedAt: new Date(NOW - 9 * DAY),
			},
		]);
		await seed.insert(polyMarketOutcomes).values(
			[1, 2, 3, 4].flatMap((market) => [
				{
					conditionId: condition(market),
					tokenId: token(market, 1),
					outcome: "winner",
					payout: null,
					resolvedAt: new Date(NOW - DAY),
				},
				{
					conditionId: condition(market),
					tokenId: token(market, 2),
					outcome: "loser",
					payout: null,
					resolvedAt: new Date(NOW - DAY),
				},
			]),
		);
		const placed = (arm: Arm, configHash: string, agoMs = 3 * DAY) =>
			decision({ arm, outcome: "placed", digest: DIGEST, agoMs, configHash });
		const skipped = (arm: Arm, configHash: string, reason: string) =>
			decision({
				arm,
				outcome: "skipped",
				reason,
				digest: DIGEST,
				agoMs: 2 * DAY,
				configHash,
			});
		await seed.insert(polyCopyTradeDecisions).values([
			placed(C, CFG),
			skipped(C, CFG, "spread_too_wide"),
			skipped(C, CFG, "spread_too_wide"),
			placed(R, CFG_R),
			skipped(R, CFG_R, "spread_too_wide"),
			placed(OLD, CFG),
			placed(MIX, CFG),
			placed(NOGRANT, CFG),
			// Pin limit 1: a new leader adopting resting orders writes a skipped row; another digest
			// on a skipped row is not a placed plan, so the version pin does not see it.
			decision({
				arm: C,
				outcome: "skipped",
				reason: "adopted_resting",
				digest: DIGEST_OTHER,
				agoMs: 2 * DAY,
				configHash: CFG,
			}),
			// Pin limit 2: only the newest placed row before lookback_start (window − 30 d) is
			// checked; an older placed row under another digest escapes.
			placed(C, CFG, 40 * DAY),
			decision({
				arm: C,
				outcome: "placed",
				digest: DIGEST_OTHER,
				agoMs: 50 * DAY,
				configHash: CFG,
			}),
			// PIN: in-window placed rows carry DIGEST, but the newest placed row before
			// lookback_start carries another digest. The pin must see it and refuse.
			placed(PIN, CFG),
			decision({
				arm: PIN,
				outcome: "placed",
				digest: DIGEST_OTHER,
				agoMs: 40 * DAY,
				configHash: CFG,
			}),
		]);
	});

	afterAll(async () => {
		await deleteAccountGrants(
			seed,
			arms.map((a) => a.account),
		);
		await seed.execute(
			sql`DELETE FROM poly_market_outcomes WHERE condition_id LIKE ${`0x${tag}%`}`,
		);
	});

	it("authorizes the owner and a granted node-ai, denies everyone else, reads paper rows only", async () => {
		const owner = await armRead(C.owner, C.account);
		expect(owner.status).toBe("ok");
		if (owner.status !== "ok") throw new Error("owner read");
		expect(owner.access.accessKind).toBe("owner");
		expect(owner.data.net.modes).toEqual(["paper"]);
		expect(owner.data.net.settled).toMatchObject({ markets: 4, fills: 4 });
		expect(owner.data.version).toMatchObject({
			config_hashes: [CFG],
			planner_digests: [DIGEST],
			placed_without_digest: 0,
		});
		expect(owner.data.skip_rows).toEqual([
			{ reason: "spread_too_wide", count: 2 },
			{ reason: "adopted_resting", count: 1 },
		]);

		const delegated = await armRead(NODE_AI_PRINCIPAL_ID, C.account);
		expect(delegated.status).toBe("ok");
		if (delegated.status !== "ok") throw new Error("node-ai read");
		expect(delegated.access.accessKind).toBe("delegated");
		expect(delegated.data.net.settled).toEqual(owner.data.net.settled);

		expect((await armRead(STRANGER, C.account)).status).toBe("denied");
		expect((await armRead(NODE_AI_PRINCIPAL_ID, NOGRANT.account)).status).toBe(
			"denied",
		);

		const sumOf = (rows: { net_pnl_usdc: number }[]) =>
			rows.reduce((total, row) => total + row.net_pnl_usdc, 0);
		expect(sumOf(owner.data.by_condition)).toBeCloseTo(
			Number(owner.data.net.settled.net_pnl_usdc),
			5,
		);
		const old = await armRead(OLD.owner, OLD.account);
		if (old.status !== "ok") throw new Error("old owner read");
		expect(
			old.data.by_condition.find((row) => row.condition_id === condition(1))
				?.net_pnl_usdc,
		).toBeCloseTo(3.98, 5);
		expect(sumOf(old.data.by_condition)).toBeCloseTo(
			Number(old.data.net.settled.net_pnl_usdc),
			5,
		);

		const action = accountReadDiscoveryActions(
			"https://example.test",
		).readPaperArmMetrics;
		expect(action?.auth.requiredScope).toBe(ACCOUNT_READ_SCOPE);
		expect(action?.endpoint).toBe(
			"https://example.test/api/v1/poly/paper-account/arm-metrics",
		);
	});

	it("computes (a), (e) and (b), and refuses pins and arms without a grant", async () => {
		const compute = (params: Record<string, unknown>) =>
			calculator.compute(
				{ algorithm_id: MAKER, days: 7, ...params },
				ctx() as never,
			);
		const armC = {
			arm_alias: "arm-c",
			billing_account_id: C.account,
			planner_digest: DIGEST,
			config_hash: CFG,
		};

		// (a): 4 markets × (10 − 4 − 0.01) = 23.96 → 5.99 per market.
		const net = await compute({ output: "arm_net", ...armC });
		expect(net).toMatchObject({
			complete: true,
			value: 5.99,
			unit: "usdc per market",
		});
		expect(net.evidenceRefs.join(" ")).not.toContain(C.account);
		expect(net.evidenceRefs).toContain("fidelity=unproven");

		const noGrant = await compute({
			output: "arm_net",
			...armC,
			arm_alias: "arm-n",
			billing_account_id: NOGRANT.account,
		});
		expect(noGrant).toMatchObject({
			complete: false,
			reason: "metric_authority_unavailable",
		});
		expect(noGrant.evidenceRefs.at(-1)).toBe(
			"detail=no_account_read_grant:arm=arm-n",
		);

		const wrongDigest = await compute({
			output: "arm_net",
			...armC,
			planner_digest: DIGEST_OTHER,
		});
		expect(wrongDigest).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});
		expect(wrongDigest.evidenceRefs.at(-1)).toMatch(/^detail=version_unproven/);

		// The newest placed row before lookback_start carries another digest: refuse.
		const olderDigest = await compute({
			output: "arm_net",
			arm_alias: "arm-p",
			billing_account_id: PIN.account,
			planner_digest: DIGEST,
			config_hash: CFG,
		});
		expect(olderDigest).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});
		expect(olderDigest.evidenceRefs.at(-1)).toMatch(
			/^detail=version_unproven:digests=2,without_digest=0:arm=arm-p$/,
		);

		// COHORT_PIN: OLD's other-hash fill sits on a market resolved before the window and its
		// other-hash requote on a market outside the cohort, so the pin holds:
		// 3 × 5.99 + 3.98 = 21.95 over 4 markets.
		const outside = await compute({
			output: "arm_net",
			arm_alias: "arm-old",
			billing_account_id: OLD.account,
			planner_digest: DIGEST,
			config_hash: CFG,
		});
		expect(outside).toMatchObject({ complete: true });
		expect(outside.value).toBeCloseTo(5.4875, 4);
		// MIX's other-hash fill is on cohort market 2, before the window: the pin refuses.
		const changed = await compute({
			output: "arm_net",
			arm_alias: "arm-mix",
			billing_account_id: MIX.account,
			planner_digest: DIGEST,
			config_hash: CFG,
		});
		expect(changed).toMatchObject({ complete: false });
		expect(changed.evidenceRefs.at(-1)).toMatch(
			/^detail=config_changed:hashes=2,null_rows=0:arm=arm-mix$/,
		);

		// (e): C − R = (10 − 4) − (10 − 5) = +1 per paired condition, n = 4.
		const delta = await compute({
			output: "arm_delta_vs_ref",
			...armC,
			reference_alias: "arm-r",
			reference_billing_account_id: R.account,
			reference_planner_digest: DIGEST,
			reference_config_hash: CFG_R,
		});
		expect(delta).toMatchObject({ complete: true, value: 1 });
		expect(delta.evidenceRefs.join(" ")).toContain(
			"paired:n=4,fills_c=4,fills_r=4,mean_without_top3=1",
		);
		expect(delta.evidenceRefs.join(" ")).toContain(
			"skips_c_minus_r:adopted_resting=1,spread_too_wide=1",
		);

		// (b): two arms, two preset hashes, four markets.
		const cohort = {
			arms: [
				{ alias: "arm-c", billing_account_id: C.account },
				{ alias: "arm-r", billing_account_id: R.account },
			],
		};
		expect(
			await compute({ output: "presets_tested", ...cohort }),
		).toMatchObject({ complete: true, value: 2 });
		expect(
			await compute({ output: "markets_tested", ...cohort }),
		).toMatchObject({ complete: true, value: 4 });
		expect(await compute({ output: "avg_return", ...cohort })).toMatchObject({
			complete: false,
			reason: "zero_denominator",
		});

		// The owner turns R's grant Off: the next read refuses, and the cohort row goes unavailable.
		await seed.execute(
			sql`UPDATE agent_roles SET revoked_at = now() WHERE id = ${grants[R.account] as string}`,
		);
		const after = await compute({ output: "presets_tested", ...cohort });
		expect(after).toMatchObject({
			complete: false,
			reason: "metric_authority_unavailable",
		});
		expect(after.evidenceRefs.at(-1)).toBe(
			"detail=no_account_read_grant:arm=arm-r",
		);
	});
});
