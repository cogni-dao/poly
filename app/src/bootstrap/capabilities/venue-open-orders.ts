// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Fresh live venue reads and candidate-a exact cancellation for an authorized account.
 * Poly custody supplies a fresh signer and saved L2 credentials; the provider
 * rejects unsupported owner visibility. It does not report independent balances.
 * Side effects: wallet and venue reads; cancellation sends one venue request.
 * Links: https://poly.cognidao.org/knowledge/maker-venue-truth
 */
import { createHash } from "node:crypto";
import type { PolyTraderSigningContext } from "@cogni/poly-wallet";
import {
	adaptLogger,
	cancelTenantOrder,
} from "@/bootstrap/capabilities/poly-trade-executor";
import { getExecutionVenueResolver } from "@/bootstrap/poly-execution-venue";
import { getPolyTraderWalletAdapter } from "@/bootstrap/poly-trader-wallet";
import { serverEnv } from "@/shared/env";
import { makeLogger } from "@/shared/observability/server";

function binding(
	context: PolyTraderSigningContext,
	environment: string | undefined,
): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				environment,
				context.connectionId,
				context.account.address.toLowerCase(),
				context.funderAddress.toLowerCase(),
				context.clobCreds.key,
				context.clobCreds.secret,
				context.clobCreds.passphrase,
			]),
		)
		.digest("hex");
}

async function openBoundVenue(accountId: string) {
	const environment = serverEnv().DEPLOY_ENVIRONMENT;
	const venue = getExecutionVenueResolver();
	const logger = makeLogger({
		component: "venue-open-orders",
		billing_account_id: accountId,
	});
	const wallet = getPolyTraderWalletAdapter(logger);
	if ((await venue(accountId)) !== "live") throw new Error("venue unavailable");
	const resolved = await wallet.resolve(accountId);
	if (!resolved) throw new Error("venue unavailable");
	const initial = binding(resolved, environment);
	const [
		{ PolymarketClobAdapter },
		{ createWalletClient, http },
		{ polygon },
		{ SignatureTypeV2 },
	] = await Promise.all([
		import("@cogni/poly-market-provider/adapters/polymarket"),
		import("viem"),
		import("viem/chains"),
		import("@polymarket/clob-client-v2"),
	]);
	const signer = createWalletClient({
		account: resolved.account,
		chain: polygon,
		transport: http(serverEnv().POLYGON_RPC_URL),
	});
	// Custody creates either the signer as funder or the derived deposit wallet:
	// PrivyPolyTraderWalletAdapter.provisionInsideTx and
	// createOfficialDepositWalletFactory own those two bindings.
	// EOA visibility is not established, so refuse it before venue I/O.
	if (
		resolved.funderAddress.toLowerCase() ===
		resolved.account.address.toLowerCase()
	)
		throw new Error("venue scope unavailable");
	const signatureType = SignatureTypeV2.POLY_1271;
	// The adapter's native v2 client uses saved credentials without the secure
	// client startup that can derive keys or deploy a missing wallet.
	const adapter = new PolymarketClobAdapter({
		// biome-ignore lint/suspicious/noExplicitAny: viem peer dependency types differ
		signer: signer as any,
		creds: resolved.clobCreds,
		funderAddress: resolved.funderAddress,
		signatureType,
		logger: adaptLogger(logger),
	});
	const recheck = async () => {
		if (
			serverEnv().DEPLOY_ENVIRONMENT !== environment ||
			(await venue(accountId)) !== "live"
		)
			throw new Error("venue binding changed");
		const current = await wallet.resolve(accountId);
		if (!current || binding(current, environment) !== initial)
			throw new Error("venue binding changed");
	};
	return { adapter, recheck, logger };
}

/** Caller must have authorized account read before calling and reauthorize afterwards. */
export async function readVenueOpenOrders(accountId: string) {
	const bound = await openBoundVenue(accountId);
	const observation = await bound.adapter.readVenueOpenOrders();
	await bound.recheck();
	if (Date.now() - Date.parse(observation.observedAt) > 5000)
		throw new Error("venue observation expired");
	return observation;
}

/** The callback must reauthorize and confirm this account's disabled maker revision. */
export async function cancelVenueOrder(
	accountId: string,
	orderId: string,
	expectedRevision: number,
	verifyDisabled: () => Promise<void>,
	reqId: string,
): Promise<{ orderId: string; canceled: true }> {
	if (
		!Number.isSafeInteger(expectedRevision) ||
		expectedRevision < 1 ||
		!orderId
	)
		throw new Error("invalid cancellation request");
	if (serverEnv().DEPLOY_ENVIRONMENT !== "candidate-a")
		throw new Error("cancellation unavailable");
	const bound = await openBoundVenue(accountId);
	const observation = await bound.adapter.readVenueOpenOrders();
	await bound.recheck();
	if (!observation.orders.some((order) => order.orderId === orderId))
		throw new Error("order unavailable");
	await verifyDisabled();
	await bound.recheck();
	if (Date.now() - Date.parse(observation.observedAt) > 5000)
		throw new Error("venue observation expired");
	const evidence = {
		billing_account_id: accountId,
		order_id: orderId,
		expected_revision: expectedRevision,
		request_id: reqId,
		environment: "candidate-a",
	};
	bound.logger.info(
		{ event: "poly.venue.cancel", phase: "intent", ...evidence },
		"venue cancellation intent",
	);
	let outcome: Awaited<ReturnType<typeof cancelTenantOrder>>;
	try {
		outcome = await cancelTenantOrder(
			bound.adapter,
			bound.logger,
			accountId,
			orderId,
		);
	} catch (error) {
		bound.logger.info(
			{ event: "poly.venue.cancel", phase: "unknown", ...evidence },
			"venue cancellation outcome unknown",
		);
		throw error;
	}
	bound.logger.info(
		{
			event: "poly.venue.cancel",
			phase: outcome.status === "canceled" ? "confirmed" : "unknown",
			...evidence,
		},
		"venue cancellation outcome",
	);
	await bound.recheck();
	if (outcome.status !== "canceled") throw new Error("order not canceled");
	return { orderId, canceled: true };
}
