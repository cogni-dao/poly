// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof of the paper metric publication and `poly.paper-experiment@1`
 * (task.1791071148, design atom `paper-metric-publication`, scenario table).
 *
 * Invariants proven:
 *   - PUBLISH_SCENARIOS: created, unchanged, already_published, alias_taken, not paper-only,
 *     no owned account, production CHECK, publication_closed and unpublish-is-final.
 *   - GUARDS: the identity guard freezes every column but `unpublished_at`; while published the
 *     connection guard refuses a new connection, a revoke and a kind change.
 *   - PUBLICATION_IS_NOT_A_GRANT: `node-ai` gets `published` for `paper-metrics:read` only;
 *     `account:read` stays denied; a stranger is denied; the owner is `owner`.
 *   - RLS: `node-ai` sees paper rows of a published account and never its live rows; nothing
 *     after unpublish.
 *   - CALCULATOR: (a) net per settled market with the pins, `config_changed` on an older fill
 *     under another hash, `version_unproven` on another digest, `publication_mismatch`,
 *     `not_published`; (e) paired mean; (b) cohort counts, and one unpublished arm makes the
 *     cohort row unavailable.
 *   - DISCOVERY: `.well-known` actions never carry `paper-metrics:read`.
 * Side-effects: IO (testcontainers Postgres)
 */

import { randomUUID } from "node:crypto";
import { toUserId, userActor } from "@cogni/ids";
import {
	polyCopyTradeDecisions,
	polyCopyTradeFills,
} from "@cogni/poly-db-schema/copy-trade";
import { polyMarketOutcomes } from "@cogni/poly-db-schema/trader-activity";
import {
	ACCOUNT_READ_SCOPE,
	PAPER_METRICS_READ_SCOPE,
	polyAccountReadAlgorithmNetPnlOperation,
	polyPaperExperimentArmMetricsOperation,
} from "@cogni/poly-node-contracts";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppDb, withTenantScope } from "@/adapters/server/db/client";
import { NODE_AI_PRINCIPAL_ID } from "@/bootstrap/capabilities/market-delta-node-ai-reader";
import { createPaperExperimentCalculator } from "@/bootstrap/capabilities/paper-experiment-calculator";
import { createNodeAiPaperExperimentReader } from "@/bootstrap/paper-arm-metrics-node-ai-reader";
import { authorize } from "@/features/agent-grants/authorization";
import {
	accountReadDiscoveryActions,
	algorithmNetPnlAccountReadHandler,
	executeAccountRead,
	PAPER_ARM_METRICS_TERMINAL_EVENT,
	paperArmMetricsAccountReadHandler,
} from "@/features/capability-plane";
import {
	classifyPublishError,
	provisionPaperAccount,
	publishPaperAccount,
	unpublishPaperAccount,
} from "@/features/paper-accounts";
import type { PaperAccountTx } from "@/features/paper-accounts/server/provision-paper-account";
import {
	billingAccounts,
	polyWalletConnections,
	users,
} from "@/shared/db/schema";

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
const C = mk(); // challenger arm
const R = mk(); // reference arm
const OLD = mk(); // older fill under another config hash
const SQUAT = mk(); // takes an alias first
const EMPTY = mk(); // no connection: not paper-only
const NO_ACCOUNT = randomUUID(); // user without an account
const STRANGER = randomUUID();

const scoped = <T>(userId: string, fn: (tx: PaperAccountTx) => Promise<T>) =>
	withTenantScope(getAppDb(), userActor(toUserId(userId)), fn);

const publish = (arm: Arm | string, alias: string, environment = "local") =>
	scoped(typeof arm === "string" ? arm : arm.owner, (tx) =>
		publishPaperAccount(tx, {
			ownerUserId: typeof arm === "string" ? arm : arm.owner,
			alias,
			environment: environment as "local",
		}),
	);

const refusalOf = async (promise: Promise<unknown>) => {
	try {
		await promise;
		return "resolved";
	} catch (error) {
		const messages: string[] = [];
		for (
			let e = error as { message?: unknown; cause?: unknown } | undefined;
			e;
			e = e.cause as typeof e
		)
			messages.push(String(e.message));
		return classifyPublishError(error) ?? messages.join(" | ");
	}
};

let seq = 0;

const liveConnection = (arm: Arm) => ({
	billingAccountId: arm.account,
	createdByUserId: arm.owner,
	kind: "privy_live" as const,
	privyWalletId: randomUUID(),
	address: hex40(),
	clobApiKeyCiphertext: Buffer.from("x"),
	encryptionKeyId: "test",
	custodialConsentAcceptedAt: new Date(),
	custodialConsentActorKind: "user" as const,
	custodialConsentActorId: arm.owner,
});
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
		fillId: `pub:${tag}:${seq}`,
		marketId: `prediction-market:polymarket:${condition(args.market)}`,
		observedAt: new Date(NOW - args.agoMs),
		clientOrderId: `pub-${tag}-${seq}`,
		orderId: `pub-order-${tag}-${seq}`,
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
		fillId: `pub-decision:${tag}:${seq}`,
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
		maxSourceCalls: 7,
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

describe("paper metric publication (task.1791071148)", () => {
	const seed = getSeedDb();
	const reader = createNodeAiPaperExperimentReader({ db: getAppDb, log });
	const calculator = createPaperExperimentCalculator({ reader });
	const ids: Record<string, string> = {};

	beforeAll(async () => {
		const arms = [C, R, OLD, SQUAT, EMPTY];
		await seed.insert(users).values(
			[...arms.map((a) => a.owner), NO_ACCOUNT, STRANGER].map((id) => ({
				id,
				name: `pub-${id}`,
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
		for (const arm of [C, R, OLD, SQUAT])
			await scoped(arm.owner, (tx) =>
				provisionPaperAccount(tx, {
					billingAccountId: arm.account,
					createdByUserId: arm.owner,
					actorKind: "agent",
					actorId: arm.owner,
					seedUsdc: 1000,
					defaultGrant: { perOrderUsdcCap: 8, dailyUsdcCap: 1000 },
				}),
			);
		// Markets 1-4 settle in the window: side 1 wins. C pays 0.40/share, R pays 0.50/share.
		const fills = [];
		for (const market of [1, 2, 3, 4]) {
			fills.push(
				fill({
					arm: C,
					market,
					side: 1,
					price: "0.40",
					shares: "10",
					fees: "0.01",
					agoMs: 3 * DAY,
					configHash: CFG,
				}),
				fill({
					arm: R,
					market,
					side: 1,
					price: "0.50",
					shares: "10",
					fees: "0.01",
					agoMs: 3 * DAY,
					configHash: CFG_R,
				}),
				fill({
					arm: OLD,
					market,
					side: 1,
					price: "0.40",
					shares: "10",
					fees: "0.01",
					agoMs: 3 * DAY,
					configHash: CFG,
				}),
			);
		}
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
		// Older fill (inside the 30-day lookback) under another config hash.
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
		await seed.insert(polyCopyTradeFills).values(fills);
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
		await seed.insert(polyCopyTradeDecisions).values([
			decision({
				arm: C,
				outcome: "placed",
				digest: DIGEST,
				agoMs: 3 * DAY,
				configHash: CFG,
			}),
			decision({
				arm: C,
				outcome: "skipped",
				reason: "spread_too_wide",
				digest: DIGEST,
				agoMs: 2 * DAY,
				configHash: CFG,
			}),
			decision({
				arm: C,
				outcome: "skipped",
				reason: "spread_too_wide",
				digest: DIGEST,
				agoMs: 2 * DAY,
				configHash: CFG,
			}),
			decision({
				arm: R,
				outcome: "placed",
				digest: DIGEST,
				agoMs: 3 * DAY,
				configHash: CFG_R,
			}),
			decision({
				arm: R,
				outcome: "skipped",
				reason: "spread_too_wide",
				digest: DIGEST,
				agoMs: 2 * DAY,
				configHash: CFG_R,
			}),
			decision({
				arm: OLD,
				outcome: "placed",
				digest: DIGEST,
				agoMs: 3 * DAY,
				configHash: CFG,
			}),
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
			decision({
				arm: C,
				outcome: "placed",
				digest: DIGEST,
				agoMs: 40 * DAY,
				configHash: CFG,
			}),
			decision({
				arm: C,
				outcome: "placed",
				digest: DIGEST_OTHER,
				agoMs: 50 * DAY,
				configHash: CFG,
			}),
		]);
	});

	afterAll(async () => {
		await seed.execute(
			sql`DELETE FROM poly_market_outcomes WHERE condition_id LIKE ${`0x${tag}%`}`,
		);
	});

	it("publishes, refuses every publish case, and freezes identity", async () => {
		const created = await publish(C, "arm-c");
		expect(created.kind).toBe("created");
		if (created.kind !== "created") throw new Error("not created");
		ids.c = created.publication.publicationId;
		expect((await publish(C, "arm-c")).kind).toBe("unchanged");
		expect((await publish(C, "arm-other")).kind).toBe("already_published");
		expect(await refusalOf(publish(SQUAT, "arm-c"))).toBe("alias_taken");
		expect(await refusalOf(publish(EMPTY, "arm-empty"))).toBe(
			"publication_not_paper_only",
		);
		expect((await publish(NO_ACCOUNT, "arm-none")).kind).toBe("no_account");
		expect(await refusalOf(publish(SQUAT, "arm-prod", "production"))).toMatch(
			/environment_check|violates check constraint/,
		);
		const r = await publish(R, "arm-r");
		const old = await publish(OLD, "arm-old");
		if (r.kind !== "created" || old.kind !== "created")
			throw new Error("setup");
		ids.r = r.publication.publicationId;
		ids.old = old.publication.publicationId;
		await expect(
			seed.execute(
				sql`UPDATE poly_paper_metric_publications SET alias = 'renamed' WHERE billing_account_id = ${C.account}`,
			),
		).rejects.toMatchObject({
			cause: { message: "paper metric publication is frozen" },
		});
	});

	it("freezes the published account's connections", async () => {
		await expect(
			seed.insert(polyWalletConnections).values(liveConnection(C)),
		).rejects.toMatchObject({
			cause: { message: "paper metric publication freezes connections" },
		});
		await expect(
			seed
				.update(polyWalletConnections)
				.set({ revokedAt: new Date() })
				.where(eq(polyWalletConnections.billingAccountId, C.account)),
		).rejects.toMatchObject({
			cause: { message: "paper metric publication freezes connections" },
		});
		await expect(
			seed
				.update(polyWalletConnections)
				.set({ kind: "privy_live" })
				.where(eq(polyWalletConnections.billingAccountId, C.account)),
		).rejects.toMatchObject({
			cause: { message: "paper metric publication freezes connections" },
		});
	});

	it("serialises a publish racing a new connection on the account lock", async () => {
		let publishing: Promise<string> | undefined;
		await seed.transaction(async (tx) => {
			// The connection guard takes the account lock and holds it until commit.
			await tx.insert(polyWalletConnections).values(liveConnection(SQUAT));
			publishing = refusalOf(publish(SQUAT, "arm-squat"));
			const early = await Promise.race([
				publishing,
				new Promise((resolve) => setTimeout(() => resolve("blocked"), 500)),
			]);
			expect(early).toBe("blocked");
		});
		// After commit the publish guard sees the live connection and refuses.
		expect(await publishing).toBe("publication_not_paper_only");
	});

	it("authorizes node-ai for paper-metrics:read only, and RLS shows paper rows only", async () => {
		const decide = (principalId: string, requiredScope: string) =>
			scoped(principalId, (tx) =>
				authorize(tx, {
					principalId,
					accountId: C.account,
					requiredScope: requiredScope as typeof PAPER_METRICS_READ_SCOPE,
				}),
			);
		expect(
			await decide(NODE_AI_PRINCIPAL_ID, PAPER_METRICS_READ_SCOPE),
		).toEqual({
			accessKind: "published",
			grantId: null,
		});
		expect(await decide(NODE_AI_PRINCIPAL_ID, ACCOUNT_READ_SCOPE)).toBeNull();
		expect(await decide(STRANGER, PAPER_METRICS_READ_SCOPE)).toBeNull();
		expect((await decide(C.owner, PAPER_METRICS_READ_SCOPE))?.accessKind).toBe(
			"owner",
		);

		// A live row on the published account (written past the app) stays invisible to node-ai.
		await seed
			.insert(polyCopyTradeFills)
			.values(
				fill({
					arm: C,
					market: 7,
					side: 1,
					price: "0.5",
					shares: "1",
					fees: "0.01",
					agoMs: DAY,
					configHash: CFG,
					mode: "live",
				}),
			);
		const visible = await scoped(NODE_AI_PRINCIPAL_ID, async (tx) => {
			const rows = await tx.execute(
				sql`SELECT mode, count(*)::int AS n FROM poly_copy_trade_fills WHERE billing_account_id = ${C.account} GROUP BY mode`,
			);
			return (
				Array.isArray(rows) ? rows : (rows as { rows: unknown[] }).rows
			) as {
				mode: string;
				n: number;
			}[];
		});
		expect(visible).toEqual([{ mode: "paper", n: 4 }]);

		// account:read capabilities stay denied to node-ai on a published account.
		const netRead = await executeAccountRead({
			db: getAppDb(),
			ctx: {
				log,
				reqId: randomUUID(),
				traceId: randomUUID(),
				routeId: "test",
				clock: { now: () => new Date().toISOString() },
			},
			operation: polyAccountReadAlgorithmNetPnlOperation,
			principalId: NODE_AI_PRINCIPAL_ID,
			rawInput: {
				billing_account_id: C.account,
				algorithm_id: MAKER,
				window_start: WINDOW.start,
				window_end: WINDOW.end,
			},
			eventName: "feature.poly_account.algorithm_net_pnl.complete",
			handler: algorithmNetPnlAccountReadHandler,
		});
		expect(netRead.status).toBe("denied");

		// The owner and a stranger call the same arm-metrics capability.
		const armRead = (principalId: string, accountId = C.account) =>
			executeAccountRead({
				db: getAppDb(),
				ctx: {
					log,
					reqId: randomUUID(),
					traceId: randomUUID(),
					routeId: "test",
					clock: { now: () => new Date().toISOString() },
				},
				operation: polyPaperExperimentArmMetricsOperation,
				principalId,
				rawInput: {
					billing_account_id: accountId,
					algorithm_id: MAKER,
					window_start: WINDOW.start,
					window_end: WINDOW.end,
				},
				eventName: PAPER_ARM_METRICS_TERMINAL_EVENT,
				handler: paperArmMetricsAccountReadHandler,
			});
		const owner = await armRead(C.owner);
		expect(owner.status).toBe("ok");
		if (owner.status !== "ok") throw new Error("owner read");
		expect(owner.access.accessKind).toBe("owner");
		expect(owner.data.net.modes).toEqual(["paper"]);
		expect(owner.data.version).toMatchObject({
			config_hashes: [CFG],
			planner_digests: [DIGEST],
			placed_without_digest: 0,
		});
		expect(owner.data.skip_rows).toEqual([
			{ reason: "spread_too_wide", count: 2 },
			{ reason: "adopted_resting", count: 1 },
		]);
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
		expect((await armRead(STRANGER)).status).toBe("denied");

		expect(
			JSON.stringify(accountReadDiscoveryActions("https://example.test")),
		).not.toContain("paper-metrics:read");
	});

	it("computes (a), (e) and (b), and refuses pins, aliases and unpublished arms", async () => {
		const compute = (params: Record<string, unknown>) =>
			calculator.compute(
				{ algorithm_id: MAKER, days: 7, ...params },
				ctx() as never,
			);
		const armC = {
			arm_alias: "arm-c",
			publication_id: ids.c,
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

		// Both pin limits are known holes: C carries another digest on a skipped row and on a
		// placed row older than the newest earlier one, and still passes (above).
		const unknown = await compute({
			output: "arm_net",
			...armC,
			publication_id: randomUUID(),
		});
		expect(unknown).toMatchObject({
			complete: false,
			reason: "metric_authority_unavailable",
		});
		expect(unknown.evidenceRefs.at(-1)).toBe("detail=not_published");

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

		const changed = await compute({
			output: "arm_net",
			arm_alias: "arm-old",
			publication_id: ids.old,
			planner_digest: DIGEST,
			config_hash: CFG,
		});
		expect(changed.evidenceRefs.at(-1)).toMatch(/^detail=config_changed/);

		const mismatch = await compute({
			output: "arm_net",
			...armC,
			arm_alias: "arm-x",
		});
		expect(mismatch).toMatchObject({
			complete: false,
			reason: "metric_authority_unavailable",
		});
		expect(mismatch.evidenceRefs.at(-1)).toBe("detail=publication_mismatch");

		// (e): C − R = (10 − 4) − (10 − 5) = +1 per paired condition, n = 4.
		const delta = await compute({
			output: "arm_delta_vs_ref",
			...armC,
			reference_alias: "arm-r",
			reference_publication_id: ids.r,
			reference_planner_digest: DIGEST,
			reference_config_hash: CFG_R,
		});
		expect(delta).toMatchObject({ complete: true, value: 1 });
		expect(delta.evidenceRefs.join(" ")).toContain("paired:n=4");
		expect(delta.evidenceRefs.join(" ")).toContain(
			"skips_c_minus_r:adopted_resting=1,spread_too_wide=1",
		);

		// (b): two arms, two preset hashes, four markets.
		const cohort = { arm_publication_ids: [ids.c, ids.r] };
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

		// Unpublish is final: the next node-ai read refuses, and the cohort row goes unavailable.
		expect(
			(
				await scoped(R.owner, (tx) =>
					unpublishPaperAccount(tx, { ownerUserId: R.owner }),
				)
			).kind,
		).toBe("unpublished");
		const after = await compute({ output: "presets_tested", ...cohort });
		expect(after).toMatchObject({
			complete: false,
			reason: "metric_authority_unavailable",
		});
		expect(after.evidenceRefs.at(-1)).toBe("detail=not_published");
		expect((await publish(R, "arm-r")).kind).toBe("publication_closed");
		expect(
			(
				await scoped(R.owner, (tx) =>
					unpublishPaperAccount(tx, { ownerUserId: R.owner }),
				)
			).kind,
		).toBe("not_published");
		const nodeAiAfter = await scoped(NODE_AI_PRINCIPAL_ID, (tx) =>
			authorize(tx, {
				principalId: NODE_AI_PRINCIPAL_ID,
				accountId: R.account,
				requiredScope: PAPER_METRICS_READ_SCOPE,
			}),
		);
		expect(nodeAiAfter).toBeNull();
	});
});
