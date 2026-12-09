// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof that the owner can grant `node-ai` the account read from /profile, and that the KPI reader then sees the wallet.
 *
 * Purpose: the /profile table is `authority.listMine`; a switch turns On through `authority.turnMineOn`. This test drives that exact pair over the real
 *   node authority (real tool bundle, real graph catalog, real RLS), then runs `createNodeAiMarketDeltaReader` on the app role.
 * Invariants proven:
 *   - PROFILE_LISTS_NODE_AI_ACCOUNT_READ: the owner's table holds one `node-ai` row for `account:read`, Off until turned On. Before this fix no graph of
 *     `node-ai` offered an account-kind tool, so the package listed no such row and the owner had nothing to turn On.
 *   - TOGGLE_ON_UNLOCKS_THE_READER: after that switch the reader resolves the owner's wallet (not `authority_unavailable`).
 *   - TOGGLE_OFF_LOCKS_IT_AGAIN: turning the same row Off returns the reader to `authority_unavailable`.
 * Side-effects: IO (testcontainers Postgres)
 */

import { randomUUID } from "node:crypto";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import {
	type AgentAuthoritySql,
	createAgentToolAuthority,
} from "@/bootstrap/agent-authority";
import { POLY_CORE_TOOL_BUNDLE } from "@/bootstrap/ai/evaluation-baseline";
import {
	createNodeAiMarketDeltaReader,
	NODE_AI_PRINCIPAL_ID,
} from "@/bootstrap/capabilities/market-delta-node-ai-reader";
import {
	billingAccounts,
	polyWalletConnections,
	users,
} from "@/shared/db/schema";

const hex40 = () => `0x${randomUUID().replaceAll("-", "")}${"0".repeat(8)}`;
const OWNER = randomUUID();
const ACCOUNT = randomUUID();
const WALLET = hex40();

const log = {
	info: () => undefined,
	warn: () => undefined,
	error: () => undefined,
	debug: () => undefined,
	child() {
		return log;
	},
} as never;

const request = {
	wallet: WALLET,
	target: hex40(),
	windowStart: new Date(Date.now() - 7 * 86_400_000).toISOString(),
	windowEnd: new Date().toISOString(),
	thresholdPct: 10,
};

describe("node-ai account:read from the owner's profile", () => {
	const seed = getSeedDb();
	const authority = createAgentToolAuthority({
		sql: seed.$client as unknown as AgentAuthoritySql,
		nodeAdmin: { check: async () => ({ ok: false, errorCode: "authz_denied" }) },
		log,
		toolBundle: [...POLY_CORE_TOOL_BUNDLE],
		ensureBillingAccount: async () => ACCOUNT,
	});

	beforeAll(async () => {
		await seed
			.insert(users)
			.values({ id: OWNER, name: "node-ai-profile-owner", walletAddress: hex40() });
		await seed
			.insert(billingAccounts)
			.values({ id: ACCOUNT, ownerUserId: OWNER, balanceCredits: 0n });
		await seed.insert(polyWalletConnections).values({
			billingAccountId: ACCOUNT,
			createdByUserId: OWNER,
			privyWalletId: `privy-${ACCOUNT}`,
			address: WALLET,
			funderAddress: WALLET,
			clobApiKeyCiphertext: Buffer.from("component-test"),
			encryptionKeyId: "component-test",
			custodialConsentAcceptedAt: new Date(),
			custodialConsentActorKind: "user",
			custodialConsentActorId: OWNER,
		});
	});

	afterAll(async () => {
		const sql = seed.$client as unknown as AgentAuthoritySql;
		await sql`DELETE FROM agent_roles WHERE account_id = ${ACCOUNT}`;
	});

	it("lists node-ai account:read Off, turns it On, and the reader then resolves the wallet", async () => {
		const reader = createNodeAiMarketDeltaReader({ db: getAppDb, log });
		expect(await reader(request)).toEqual({ status: "authority_unavailable" });

		const before = await authority.listMine(OWNER);
		const row = before.permissions.find(
			(p) => p.principalUserId === NODE_AI_PRINCIPAL_ID && p.scope === "account:read",
		);
		expect(row, "the profile table must list node-ai for account:read").toBeDefined();
		expect(row?.on).toBe(false);

		const on = await authority.turnMineOn(
			{ userId: OWNER, admin: null },
			{ principalUserId: NODE_AI_PRINCIPAL_ID, scope: "account:read" },
		);
		expect(on.changed).toBe(true);

		const after = await authority.listMine(OWNER);
		const live = after.permissions.find(
			(p) => p.principalUserId === NODE_AI_PRINCIPAL_ID && p.scope === "account:read",
		);
		expect(live?.on).toBe(true);
		// Past the wallet lookup: the reader no longer answers authority_unavailable.
		expect((await reader(request)).status).not.toBe("authority_unavailable");

		await authority.turnMineOff(
			{ userId: OWNER, admin: null },
			{ rowId: live?.rowId as string },
		);
		expect(await reader(request)).toEqual({ status: "authority_unavailable" });
	});
});
