// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Purpose: Read complete authenticated venue orders and exact commitments.
 * Links: https://poly.cognidao.org/knowledge/maker-venue-truth
 * Side-effects: Authenticated CLOB GET requests.
 */
import {
	type ClobClient,
	createL2Headers,
	SignatureTypeV2,
} from "@polymarket/clob-client-v2";
import { z } from "zod";

type Config = {
	signer: NonNullable<ConstructorParameters<typeof ClobClient>[0]["signer"]>;
	creds: NonNullable<ConstructorParameters<typeof ClobClient>[0]["creds"]>;
	funderAddress: string;
	signatureType: SignatureTypeV2 | undefined;
	host: string;
	fetchImpl: typeof fetch;
};

const rowSchema = z.object({
	id: z.string().regex(/^0x[0-9a-f]{64}$/i),
	market: z.string().regex(/^0x[0-9a-f]{64}$/i),
	asset_id: z.string().regex(/^\d{1,78}$/),
	owner: z.string().nullable(),
	signer_address: z.string().regex(/^0x[0-9a-f]{40}$/i),
	maker_address: z.string(),
	status: z.literal("LIVE"),
	side: z.enum(["BUY", "SELL"]),
	price: z.string(),
	original_size: z.string(),
	size_matched: z.string(),
});
const pageSchema = z
	.strictObject({
		data: z.array(rowSchema),
		next_cursor: z.string().refine((s) => s.trim() === s),
		count: z.number().int().nonnegative().optional(),
		limit: z.number().int().positive().optional(),
		success: z.literal(true).optional(),
	})
	.refine(
		(p) =>
			(p.count === undefined || p.count === p.data.length) &&
			(p.limit === undefined || p.limit >= p.data.length),
	);
function orderFromRow(row: z.infer<typeof rowSchema>) {
	return {
		orderId: row.id,
		conditionId: row.market,
		tokenId: row.asset_id,
		side: row.side,
		price: row.price,
		originalSize: row.original_size,
		matchedSize: row.size_matched,
	};
}
const SCALE = 10n ** 18n;
function decimal(value: unknown): bigint {
	if (typeof value !== "string" || !/^\d{1,40}(?:\.\d{1,18})?$/.test(value))
		throw new Error("invalid decimal");
	const [whole, fraction = ""] = value.split(".");
	return BigInt(whole ?? "0") * SCALE + BigInt(fraction.padEnd(18, "0"));
}
function format(value: bigint, places: number): string {
	const digits = value.toString().padStart(places + 1, "0");
	const fraction = digits.slice(-places).replace(/0+$/, "");
	return digits.slice(0, -places) + (fraction ? `.${fraction}` : "");
}
function nonempty(value: unknown): value is string {
	return (
		typeof value === "string" && value.length > 0 && value.trim() === value
	);
}

/** A bounded, all-or-nothing walk; failures never expose partial orders. */
export async function readVenueOpenOrders(config: Config) {
	const start = Date.now();
	const startedAt = new Date(start).toISOString();
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new Error("deadline"));
		}, 5000);
	});
	try {
		return await Promise.race([
			walk(config, startedAt, controller.signal, start + 5000),
			deadline,
		]);
	} catch {
		controller.abort();
		throw new Error("Venue open orders unavailable");
	} finally {
		clearTimeout(timer);
	}
}

async function walk(
	config: Config,
	startedAt: string,
	signal: AbortSignal,
	deadlineAt: number,
) {
	if (
		config.signatureType !== SignatureTypeV2.POLY_1271 ||
		!nonempty(config.creds.key) ||
		!nonempty(config.creds.secret) ||
		!nonempty(config.creds.passphrase) ||
		!/^0x[0-9a-f]{40}$/i.test(config.funderAddress)
	)
		throw new Error("invalid binding");
	const headers = await createL2Headers(config.signer, config.creds, {
		method: "GET",
		requestPath: "/data/wallet-open-orders",
	});
	if (
		!/^0x[0-9a-f]{40}$/i.test(headers.POLY_ADDRESS) ||
		headers.POLY_ADDRESS.toLowerCase() === config.funderAddress.toLowerCase()
	)
		throw new Error("invalid signer");
	const orders: ReturnType<typeof orderFromRow>[] = [];
	const ids = new Set<string>();
	const cursors = new Set<string>();
	const tokenConditions = new Map<string, string>();
	const sells = new Map<string, bigint>();
	let buy = 0n;
	let cursor: string | undefined;
	let bytes = 0;
	let pages = 0;
	do {
		if (
			signal.aborted ||
			pages >= 10 ||
			(cursor !== undefined && cursors.has(cursor))
		)
			throw new Error("incomplete walk");
		if (cursor !== undefined) cursors.add(cursor);
		const url = new URL(
			`${config.host.replace(/\/$/, "")}/data/wallet-open-orders`,
		);
		if (cursor !== undefined) url.searchParams.set("cursor", cursor);
		const response = await config.fetchImpl(url.toString(), {
			method: "GET",
			headers: {
				POLY_ADDRESS: headers.POLY_ADDRESS,
				POLY_SIGNATURE: headers.POLY_SIGNATURE,
				POLY_TIMESTAMP: headers.POLY_TIMESTAMP,
				POLY_API_KEY: headers.POLY_API_KEY,
				POLY_PASSPHRASE: headers.POLY_PASSPHRASE,
			},
			redirect: "error",
			cache: "no-store",
			signal,
		});
		if (
			response.status !== 200 ||
			response.redirected ||
			!response.body ||
			(response.headers.has("age") && response.headers.get("age") !== "0")
		)
			throw new Error("response failure");
		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > 2 * 1024 * 1024) {
				await reader.cancel();
				throw new Error("body limit");
			}
			chunks.push(value);
		}
		const page = pageSchema.parse(
			JSON.parse(
				new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
			),
		);
		if (signal.aborted || Date.now() >= deadlineAt) throw new Error("deadline");
		pages++;
		for (const row of page.data) {
			if (
				row.maker_address.toLowerCase() !==
					config.funderAddress.toLowerCase() ||
				ids.has(row.id.toLowerCase())
			)
				throw new Error("invalid identity");
			const condition = row.market.toLowerCase();
			if (
				tokenConditions.has(row.asset_id) &&
				tokenConditions.get(row.asset_id) !== condition
			)
				throw new Error("conflicting token");
			tokenConditions.set(row.asset_id, condition);
			const price = decimal(row.price),
				original = decimal(row.original_size),
				matched = decimal(row.size_matched);
			if (price <= 0n || price >= SCALE || original <= 0n || matched > original)
				throw new Error("invalid quantity");
			const remaining = original - matched;
			if (row.side === "BUY") buy += remaining * price;
			else sells.set(row.asset_id, (sells.get(row.asset_id) ?? 0n) + remaining);
			ids.add(row.id.toLowerCase());
			if (ids.size > 1000) throw new Error("order limit");
			orders.push(orderFromRow(row));
		}
		cursor = page.next_cursor;
	} while (cursor !== "");
	if (signal.aborted || Date.now() >= deadlineAt) throw new Error("deadline");
	return {
		source: "polymarket" as const,
		scope: "deposit_wallet_all_signers" as const,
		complete: true as const,
		startedAt,
		observedAt: new Date().toISOString(),
		pages,
		orders,
		buyCollateral: format(buy, 36),
		sellShares: Object.fromEntries(
			[...sells].map(([token, amount]) => [token, format(amount, 18)]),
		),
	};
}
