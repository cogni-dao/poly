// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Fresh live venue reads and candidate-a exact cancellation for an authorized account.
 * Poly custody supplies the owner signer and its derived L2 credentials; this does
 * not establish visibility into third-party session keys or independent balances.
 * Side effects: wallet and venue reads; cancellation sends one venue request.
 * Links: https://poly.cognidao.org/knowledge/maker-venue-truth
 */
import { createHash } from "node:crypto";
import type { PolyTraderSigningContext } from "@cogni/poly-wallet";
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
	const wallet = getPolyTraderWalletAdapter(
		makeLogger({ component: "venue-open-orders" }),
	);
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
	const adapter = new PolymarketClobAdapter({
		// biome-ignore lint/suspicious/noExplicitAny: viem peer dependency types differ
		signer: signer as any,
		creds: resolved.clobCreds,
		funderAddress: resolved.funderAddress,
		signatureType:
			resolved.funderAddress.toLowerCase() ===
			resolved.account.address.toLowerCase()
				? SignatureTypeV2.EOA
				: SignatureTypeV2.POLY_1271,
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
	return { adapter, recheck };
}

/** Caller must have authorized account read before calling and reauthorize afterwards. */
export async function readVenueOpenOrders(accountId: string) {
	const bound = await openBoundVenue(accountId);
	const observation = await bound.adapter.readVenueOpenOrders();
	await bound.recheck();
	return observation;
}

/** The callback must reauthorize and confirm this account's disabled maker revision. */
export async function cancelVenueOrder(
	accountId: string,
	orderId: string,
	expectedRevision: number,
	verifyDisabled: () => Promise<void>,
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
	const outcome = await bound.adapter.cancelOrderWithOutcome(orderId);
	await bound.recheck();
	if (outcome.status !== "canceled") throw new Error("order not canceled");
	return { orderId, canceled: true };
}
