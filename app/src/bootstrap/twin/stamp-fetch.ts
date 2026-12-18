// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/twin/stamp-fetch`
 * Purpose: One bounded GET of a public `poly.maker.twin-source.v1` stamp (task.1791071152), shared
 *   by the twin follower and the hosted-delta calculator.
 * Scope: HTTP only. No database.
 * Invariants:
 *   - BOUNDED: 5 s timeout, 64 KiB body cap, no redirects, no HTTP cache; the body must parse
 *     against the contract or the read fails.
 * Side-effects: IO (one HTTPS GET).
 * Links: https://poly.cognidao.org/knowledge/production-twin
 * @internal
 */

import {
	type PolyMakerTwinSource,
	PolyMakerTwinSourceSchema,
} from "@cogni/poly-node-contracts";

export const TWIN_STAMP_TIMEOUT_MS = 5_000;
export const TWIN_STAMP_MAX_BYTES = 64 * 1024;

export type StampFetchResult =
	| { readonly status: "ok"; readonly stamp: PolyMakerTwinSource }
	| { readonly status: "failed"; readonly reason: string };

/** One bounded GET of the public stamp: 5 s, 64 KiB, no redirects, schema-checked. */
export async function fetchTwinStamp(
	url: string,
	fetchImpl: typeof fetch = fetch,
): Promise<StampFetchResult> {
	let response: Response;
	try {
		response = await fetchImpl(url, {
			redirect: "error",
			signal: AbortSignal.timeout(TWIN_STAMP_TIMEOUT_MS),
			headers: { accept: "application/json" },
			cache: "no-store",
		});
	} catch {
		return { status: "failed", reason: "stamp_unreachable" };
	}
	if (!response.ok)
		return { status: "failed", reason: `stamp_http_${response.status}` };
	const declared = Number(response.headers.get("content-length") ?? "0");
	if (declared > TWIN_STAMP_MAX_BYTES)
		return { status: "failed", reason: "stamp_oversize" };
	let text: string;
	try {
		const reader = response.body?.getReader();
		if (!reader) return { status: "failed", reason: "stamp_empty" };
		const chunks: Uint8Array[] = [];
		let size = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > TWIN_STAMP_MAX_BYTES) {
				await reader.cancel();
				return { status: "failed", reason: "stamp_oversize" };
			}
			chunks.push(value);
		}
		text = Buffer.concat(chunks).toString("utf8");
	} catch {
		return { status: "failed", reason: "stamp_unreachable" };
	}
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return { status: "failed", reason: "stamp_invalid" };
	}
	const parsed = PolyMakerTwinSourceSchema.safeParse(json);
	return parsed.success
		? { status: "ok", stamp: parsed.data }
		: { status: "failed", reason: "stamp_invalid" };
}
