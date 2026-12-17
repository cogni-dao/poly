// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import { randomUUID } from "node:crypto";
import { toUserId, userActor } from "@cogni/ids";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { getAppDb, withTenantScope } from "@/adapters/server/db/client";
import {
	algorithmInventoryHandler,
	createAlgorithmApplyHandler,
} from "@/features/capability-plane/algorithm-control-handler";
import {
	provisionPaperAccount,
	readPaperExperiment,
} from "@/features/paper-accounts";
import type { PaperAccountTx } from "@/features/paper-accounts/server/provision-paper-account";
import {
	billingAccounts,
	polyWalletConnections,
	polyWalletGrants,
	users,
} from "@/shared/db/schema";

it("isolates enrollment, blocks live linking, and refuses retry after grant revocation", async () => {
	const owner = randomUUID();
	const foreign = randomUUID();
	const account = randomUUID();
	const seed = getSeedDb();
	await seed.insert(users).values([
		{
			id: owner,
			name: "experiment owner",
			walletAddress: `0x${randomUUID().replace(/-/g, "").padEnd(40, "0")}`,
		},
		{
			id: foreign,
			name: "foreign",
			walletAddress: `0x${randomUUID().replace(/-/g, "").padEnd(40, "0")}`,
		},
	]);
	await seed
		.insert(billingAccounts)
		.values({ id: account, ownerUserId: owner, balanceCredits: 0n });
	const input = {
		billingAccountId: account,
		createdByUserId: owner,
		actorKind: "agent" as const,
		actorId: owner,
		seedUsdc: 10000,
		defaultGrant: { perOrderUsdcCap: 8, dailyUsdcCap: 10000 },
		experiment: {
			experimentId: randomUUID(),
			arm: "control",
			stopPolicy: "first_order" as const,
			stopAt: new Date(Date.now() + 600000).toISOString(),
			environment: "local" as const,
			credentialExpiresAtMs: Date.now() + 1200000,
		},
	};
	const scoped = <T>(userId: string, fn: (tx: PaperAccountTx) => Promise<T>) =>
		withTenantScope(getAppDb(), userActor(toUserId(userId)), fn);
	await expect(
		scoped(owner, (tx) =>
			provisionPaperAccount(tx, {
				...input,
				experiment: {
					...input.experiment,
					credentialExpiresAtMs: Date.now() + 1000,
				},
			}),
		),
	).rejects.toThrow("invalid_paper_experiment");
	const created = await scoped(owner, (tx) => provisionPaperAccount(tx, input));
	await expect(
		seed.execute(
			sql`update poly_paper_experiments set grant_id=gen_random_uuid() where billing_account_id=${account}`,
		),
	).rejects.toMatchObject({
		cause: { message: "paper experiment identity is frozen" },
	});
	await expect(
		seed.execute(
			sql`update poly_paper_experiments set grant_authority=grant_authority || '{"dailyUsdcCap":200}'::jsonb where billing_account_id=${account}`,
		),
	).rejects.toMatchObject({
		cause: { message: "paper experiment identity is frozen" },
	});
	expect(
		await scoped(owner, (tx) => readPaperExperiment(tx, owner)),
	).toMatchObject({ experimentId: input.experiment.experimentId });
	expect(
		await scoped(foreign, (tx) => readPaperExperiment(tx, owner)),
	).toBeNull();
	const inventory = algorithmInventoryHandler(
		{ implementationRevision: null, resolveEffectiveKind: () => "min_bet" },
		"local",
	);
	expect(
		(await scoped(owner, (tx) => inventory(tx, {}, account)))?.experiment,
	).toMatchObject({
		experimentId: input.experiment.experimentId,
		perOrderUsdcCap: 8,
		dailyUsdcCap: 10000,
	});
	expect(
		(await scoped(foreign, (tx) => inventory(tx, {}, account)))?.experiment,
	).toBeNull();
	await expect(
		seed.insert(polyWalletConnections).values({
			billingAccountId: account,
			createdByUserId: owner,
			kind: "privy_live",
			privyWalletId: randomUUID(),
			address: `0x${randomUUID().replace(/-/g, "").padEnd(40, "0")}`,
			clobApiKeyCiphertext: Buffer.from("x"),
			encryptionKeyId: "test",
			custodialConsentAcceptedAt: new Date(),
			custodialConsentActorKind: "user",
			custodialConsentActorId: owner,
		}),
	).rejects.toThrow();
	await seed
		.update(polyWalletGrants)
		.set({ revokedAt: new Date() })
		.where(eq(polyWalletGrants.walletConnectionId, created.connectionId));
	expect(
		(await scoped(owner, (tx) => inventory(tx, {}, account)))?.experiment,
	).toMatchObject({ perOrderUsdcCap: null, dailyUsdcCap: null });
	await expect(
		scoped(owner, (tx) => provisionPaperAccount(tx, input)),
	).rejects.toThrow("paper_experiment_conflict");
	await seed.execute(
		sql`insert into poly_algorithm_controls (billing_account_id, environment, algorithm_id, desired_enabled, revision, config, risk_start) values (${account}, 'local', 'poly.market-maker.two-sided', 0, 3, '{}'::jsonb, now())`,
	);
	await seed.execute(
		sql`insert into poly_algorithm_observations (billing_account_id, environment, algorithm_id, observed_revision, leader_epoch, build_sha, stop_status, observed_at) values (${account}, 'local', 'poly.market-maker.two-sided', 3, 1, ${"d".repeat(40)}, 'STOPPED', now())`,
	);
	const retireInput = {
		billing_account_id: account,
		algorithm_id: "poly.market-maker.two-sided" as const,
		action: "disable" as const,
		expected_revision: 3,
		idempotency_key: "retire",
		retire: true,
	};
	const retire = () =>
		scoped(owner, (tx) =>
			createAlgorithmApplyHandler("local")(tx, retireInput, {
				accountId: account,
				principalId: owner,
				access: { accessKind: "owner", grantId: null },
			}),
		);
	expect(await retire()).toMatchObject({
		status: "conflict",
		code: "paper_experiment_reconciliation_incomplete",
	});
	await seed.execute(
		sql`insert into poly_algorithm_commands (billing_account_id, environment, algorithm_id, idempotency_key, actor_id, request, result) values (${account}, 'local', 'poly.market-maker.two-sided', 'enable-evidence', ${owner}, '{"action":"enable"}'::jsonb, '{"status":"accepted"}'::jsonb)`,
	);
	expect(await retire()).toMatchObject({ status: "ok", data: { revision: 3 } });
	expect(await retire()).toMatchObject({ status: "ok", data: { revision: 3 } });
	expect(
		(await scoped(owner, (tx) => inventory(tx, {}, account)))?.experiment
			?.retiredAt,
	).toEqual(expect.any(String));
	const rows = await seed.execute(
		sql`select count(*) as n from poly_paper_experiments where billing_account_id=${account}`,
	);
	expect(Number((rows as unknown as Array<{ n: string }>)[0]?.n)).toBe(1);
});
