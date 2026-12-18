// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Execute a live venue observation inside the authorized account boundary.
 * Poly custody supplies a fresh signer and saved L2 credentials; the provider
 * rejects unsupported owner visibility. It does not report independent balances.
 * Side effects: wallet and venue reads.
 * Links: https://poly.cognidao.org/knowledge/maker-venue-truth
 */
import { createHash } from "node:crypto";
import type { polyAccountReadVenueOpenOrdersOperation } from "@cogni/poly-node-contracts";
import type { PolyTraderSigningContext } from "@cogni/poly-wallet";
import type { z } from "zod";

type VenueOpenOrdersOutput = z.infer<
	typeof polyAccountReadVenueOpenOrdersOperation.output
>;

/** Terminal-event counts for one venue open-orders read. Shared by every transport. */
export function venueOpenOrdersExtra(context: {
	data: VenueOpenOrdersOutput | null;
}): Record<string, unknown> {
	const { data } = context;
	return {
		complete: data && "complete" in data ? data.complete : false,
		pages: data && "pages" in data ? data.pages : undefined,
		orderCount: data && "orders" in data ? data.orders.length : undefined,
		scope: data && "scope" in data ? data.scope : undefined,
		source: data && "source" in data ? data.source : undefined,
		venueDurationMs:
			data &&
			"startedAt" in data &&
			Number.isFinite(Date.parse(data.observedAt) - Date.parse(data.startedAt))
				? Date.parse(data.observedAt) - Date.parse(data.startedAt)
				: undefined,
	};
}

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

/** Runs outside tenant transactions, between the two account access checks. */
export async function executeVenueOpenOrders<T>(
	accountId: string,
	deps: {
		environment: () => string | undefined;
		venue: (id: string) => Promise<"live" | "paper">;
		resolve: (id: string) => Promise<PolyTraderSigningContext | null>;
		read: (context: PolyTraderSigningContext) => Promise<T>;
	},
): Promise<T> {
	const environment = deps.environment();
	if ((await deps.venue(accountId)) !== "live")
		throw new Error("venue unavailable");
	const resolved = await deps.resolve(accountId);
	if (!resolved) throw new Error("venue unavailable");
	// Custody creates either the signer as funder or the derived deposit wallet:
	// PrivyPolyTraderWalletAdapter.provisionInsideTx and
	// createOfficialDepositWalletFactory own those two bindings.
	// EOA visibility is not established, so refuse it before venue I/O.
	if (
		resolved.funderAddress.toLowerCase() ===
		resolved.account.address.toLowerCase()
	)
		throw new Error("venue scope unavailable");

	const initial = binding(resolved, environment);
	const observation = await deps.read(resolved);
	if (
		deps.environment() !== environment ||
		(await deps.venue(accountId)) !== "live"
	)
		throw new Error("venue binding changed");
	const current = await deps.resolve(accountId);
	if (!current || binding(current, environment) !== initial)
		throw new Error("venue binding changed");
	return observation;
}
