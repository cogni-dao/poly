// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Wire the account feature to fresh custody and a native venue adapter.
 * Poly custody supplies a fresh signer and saved L2 credentials; the provider
 * rejects unsupported owner visibility. It does not report independent balances.
 * Side effects: wallet and venue reads.
 * Links: https://poly.cognidao.org/knowledge/maker-venue-truth
 */

import type { PolyTraderSigningContext } from "@cogni/poly-wallet";
import { getExecutionVenueResolver } from "@/bootstrap/poly-execution-venue";
import { getPolyTraderWalletAdapter } from "@/bootstrap/poly-trader-wallet";
import { executeVenueOpenOrders } from "@/features/capability-plane/venue-open-orders";
import { serverEnv } from "@/shared/env";
import { makeLogger } from "@/shared/observability/server";

export function readVenueOpenOrders(accountId: string) {
	const wallet = getPolyTraderWalletAdapter(
		makeLogger({ component: "venue-open-orders" }),
	);
	return executeVenueOpenOrders(accountId, {
		environment: () => serverEnv().DEPLOY_ENVIRONMENT,
		venue: getExecutionVenueResolver(),
		resolve: (id) => wallet.resolve(id),
		read: readDepositWallet,
	});
}

async function readDepositWallet(resolved: PolyTraderSigningContext) {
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
	const signatureType = SignatureTypeV2.POLY_1271;
	// Use saved credentials without secure client startup, which can provision a wallet.
	const adapter = new PolymarketClobAdapter({
		// biome-ignore lint/suspicious/noExplicitAny: viem peer dependency types differ
		signer: signer as any,
		creds: resolved.clobCreds,
		funderAddress: resolved.funderAddress,
		signatureType,
	});
	return adapter.readVenueOpenOrders();
}
