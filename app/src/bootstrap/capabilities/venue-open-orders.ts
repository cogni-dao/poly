// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Fresh live venue reads for an authorized account.
 * Poly custody supplies a fresh signer and saved L2 credentials; the provider
 * rejects unsupported owner visibility. It does not report independent balances.
 * Side effects: wallet and venue reads.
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
	// Use saved credentials without secure client startup, which can provision a wallet.
	const adapter = new PolymarketClobAdapter({
		// biome-ignore lint/suspicious/noExplicitAny: viem peer dependency types differ
		signer: signer as any,
		creds: resolved.clobCreds,
		funderAddress: resolved.funderAddress,
		signatureType,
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
	if (Date.now() - Date.parse(observation.observedAt) > 5000)
		throw new Error("venue observation expired");
	return observation;
}
