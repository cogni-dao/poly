// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { randomUUID } from "node:crypto";
import { COGNI_SYSTEM_PRINCIPAL_USER_ID } from "@cogni/node-shared/constants";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createAlgorithmApplyHandler } from "@/features/capability-plane/algorithm-control-handler";
import { createPaperVenue } from "@/features/paper-accounts";
import { createPreviewPaperExperimentExecution } from "@/features/paper-accounts/server/experiment-execution";
import { provisionPaperAccount } from "@/features/paper-accounts/server/provision-paper-account";
import { billingAccounts, users } from "@/shared/db/schema";

// bug.5247 / use-account-controls: an owner de-enrolls a never-ran enrollment
// after its deadline. Exactly the merged conditions, nothing more.
const ALGORITHM = "poly.market-maker.two-sided";
const CONDITION = `0x${"a".repeat(64)}`;
const POLICY = {
	market: { kind: "condition" as const, conditionId: CONDITION },
	config: {
		pairSum: 0.99,
		levels: 1 as const,
		sizeShares: 5,
		maxSpreadCents: 10,
		inventoryCapShares: 10,
		marketCapUsd: 20,
		realizedLegCap: false,
	},
	maxMarkets: 1,
	risk: { nightLossStopUsd: 30, lossBudgetUsd: 100, maxOpenCostUsd: 100 },
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function enrolled(deadlineMs: number) {
	const db = getSeedDb();
	const owner = randomUUID();
	const account = randomUUID();
	await db
		.insert(users)
		.values({
			id: COGNI_SYSTEM_PRINCIPAL_USER_ID,
			name: "system safety actor",
			walletAddress: `0x${randomUUID().replaceAll("-", "").padEnd(40, "0")}`,
		})
		.onConflictDoNothing({ target: users.id });
	await db.insert(users).values({
		id: owner,
		name: "deenroll fixture",
		walletAddress: `0x${randomUUID().replaceAll("-", "").padEnd(40, "0")}`,
	});
	await db
		.insert(billingAccounts)
		.values({ id: account, ownerUserId: owner, balanceCredits: 0n });
	const stopAt = new Date(Date.now() + deadlineMs).toISOString();
	await db.transaction((tx) =>
		provisionPaperAccount(tx, {
			billingAccountId: account,
			createdByUserId: owner,
			actorKind: "agent",
			actorId: owner,
			seedUsdc: 10000,
			defaultGrant: { perOrderUsdcCap: 8, dailyUsdcCap: 10000 },
			experiment: {
				experimentId: randomUUID(),
				arm: "deenroll",
				stopPolicy: "continuous",
				stopAt,
				credentialExpiresAtMs: Date.parse(stopAt),
				environment: "local",
			},
		}),
	);
	const command = createAlgorithmApplyHandler("local");
	const apply = (
		principalId: string,
		input:
			| { action: "disable"; retire?: boolean; expected_revision: number }
			| { action: "configure"; expected_revision: number },
	) =>
		db.transaction((tx) =>
			command(
				tx,
				{
					billing_account_id: account,
					algorithm_id: ALGORITHM,
					idempotency_key: randomUUID(),
					...(input.action === "configure"
						? { ...input, config: POLICY }
						: input),
				} as never,
				{
					accountId: account,
					principalId,
					access: { accessKind: "owner", grantId: null },
				},
			),
		);
	const row = async () =>
		(
			(await db.execute(
				sql`select e.retired_at, g.expires_at from poly_paper_experiments e join poly_wallet_grants g on g.id=e.grant_id where e.billing_account_id=${account}`,
			)) as unknown as Array<{
				retired_at: Date | null;
				expires_at: Date | null;
			}>
		)[0];
	const experiments = createPreviewPaperExperimentExecution({
		db,
		readDb: db,
		environment: "local",
		systemPrincipalId: COGNI_SYSTEM_PRINCIPAL_USER_ID,
	});
	return { db, owner, account, apply, row, experiments };
}

describe("owner de-enrolls a never-ran, past-deadline enrollment", () => {
	it("de-enrolls, frees the grant, and lets the account run as an ordinary one", async () => {
		const f = await enrolled(1500);
		const venue = createPaperVenue({
			db: f.db,
			hotPathDb: f.db,
			experiments: f.experiments,
		});
		const intent = {
			side: "BUY" as const,
			usdcAmount: 20,
			marketConditionId: CONDITION,
		};
		expect(await venue.authorizeIntent(f.account, intent)).toMatchObject({
			ok: false,
			reason: "cap_exceeded_per_order",
		});
		await wait(1700);
		expect(
			await f.apply(f.owner, {
				action: "disable",
				retire: true,
				expected_revision: 0,
			}),
		).toMatchObject({ status: "ok", data: { revision: 0 } });
		const after = await f.row();
		expect(after?.retired_at).not.toBeNull();
		expect(after?.expires_at).toBeNull();
		// The 8 USDC per-order cap no longer applies; only the runaway fuse does.
		expect(await venue.authorizeIntent(f.account, intent)).toMatchObject({
			ok: true,
		});
		// No longer fenced: the owner configures it like an ordinary account.
		expect(
			await f.apply(f.owner, { action: "configure", expected_revision: 0 }),
		).toMatchObject({ status: "ok", data: { revision: 1 } });
	});

	it("refuses before the deadline and for a principal that is not the owner", async () => {
		const f = await enrolled(60000);
		expect(
			await f.apply(f.owner, {
				action: "disable",
				retire: true,
				expected_revision: 0,
			}),
		).toMatchObject({ status: "conflict" });
		expect((await f.row())?.retired_at).toBeNull();
		const g = await enrolled(1500);
		await wait(1700);
		expect(
			await g.apply(randomUUID(), {
				action: "disable",
				retire: true,
				expected_revision: 0,
			}),
		).toMatchObject({ status: "conflict" });
		expect((await g.row())?.retired_at).toBeNull();
	});

	it("refuses once any control row exists", async () => {
		const f = await enrolled(1500);
		expect(
			await f.apply(f.owner, { action: "configure", expected_revision: 0 }),
		).toMatchObject({ status: "ok" });
		await wait(1700);
		expect(
			await f.apply(f.owner, {
				action: "disable",
				retire: true,
				expected_revision: 0,
			}),
		).toMatchObject({ status: "conflict" });
		const r = await f.row();
		expect(r?.retired_at).toBeNull();
		expect(r?.expires_at).not.toBeNull();
	});
});
