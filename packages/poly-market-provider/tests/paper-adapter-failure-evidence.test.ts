// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/tests/paper-adapter-failure-evidence`
 * Purpose: bug.5173 — a failed paper placement carries a bounded `reason_code`
 *   that tells a known refusal, a timeout and an ambiguous response apart,
 *   without any response-body text in the token or the HTTP-failure message.
 * Scope: Unit tests only; `fetch` is stubbed.
 * Invariants tested:
 *   - REASON_CODE_IS_A_TOKEN — only a JSON `detail` string (or `detail.code`)
 *     that is lowercase words and underscores becomes a `reason_code`.
 *   - NO_BODY_IN_MESSAGE — an HTTP-failure message names status and token only.
 *   - FENCE_AND_AUTHORIZE — a dispatch fence passes through untouched; an
 *     authorize failure is its own token and never reaches the wire.
 * @internal
 */

import { describe, expect, it, vi } from "vitest";

import {
	PaperAdapter,
	PaperAdapterError,
	PaperDispatchFenceError,
} from "../src/adapters/paper/paper.adapter.js";
import type { OrderIntent } from "../src/domain/order.js";

const COID = `0x${"a".repeat(64)}`;

function ordinary(overrides?: Partial<OrderIntent>): OrderIntent {
	return {
		provider: "polymarket",
		market_id: "prediction-market:polymarket:0xabc",
		outcome: "YES",
		side: "BUY",
		size_usdc: 5,
		limit_price: 0.42,
		client_order_id: COID,
		attributes: { token_id: "tok-1", mode: "paper", placement: "limit" },
		...overrides,
	};
}

function maker(): OrderIntent {
	return ordinary({
		attributes: { token_id: "tok-1", quote_level: "0", placement: "limit" },
	});
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function adapter(fetchImpl: ReturnType<typeof vi.fn>): PaperAdapter {
	return new PaperAdapter({
		accountId: "paper-account-test",
		startingBalanceUsdc: 10_000,
		sidecarBaseUrl: "http://sidecar:9100",
		fetchImpl,
	});
}

async function failure(
	run: () => Promise<unknown>,
): Promise<PaperAdapterError> {
	try {
		await run();
	} catch (err) {
		expect(err).toBeInstanceOf(PaperAdapterError);
		return err as PaperAdapterError;
	}
	throw new Error("expected a PaperAdapterError");
}

describe("sidecar HTTP refusal (bug.5173)", () => {
	it("keeps the status and the sidecar's own token, and keeps the body out of the message", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValue(
				json({ detail: "paper_maker_admission_refused" }, 422),
			);
		const e = await failure(() => adapter(fetchImpl).placeOrder(ordinary()));
		expect(e.details).toMatchObject({
			error_code: "paper_sidecar_http_error",
			http_status: 422,
			reason_code: "paper_maker_admission_refused",
		});
		expect(e.message).toBe(
			"paper sidecar place-order failed: 422 paper_maker_admission_refused",
		);
	});

	it("reads detail.code when detail is an object", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValue(
				json({ detail: { code: "simulator_state_lost", issuedBoot: "x" } }, 410),
			);
		const e = await failure(() => adapter(fetchImpl).placeOrder(ordinary()));
		expect(e.details.reason_code).toBe("simulator_state_lost");
		expect(e.message).toBe(
			"paper sidecar place-order failed: 410 simulator_state_lost",
		);
	});

	it.each([
		["html", "<html>502 Bad Gateway token=sk_live_abc</html>", 502],
		["plain lowercase word", "boom", 500],
		["free text", "upstream said: no", 503],
		["json list detail", JSON.stringify({ detail: [{ loc: ["body"] }] }), 422],
		["capitalised detail", JSON.stringify({ detail: "Not Found" }), 404],
		["hex detail", JSON.stringify({ detail: "deadbeef0123456789" }), 500],
		["digit detail", JSON.stringify({ detail: "clob_404" }), 503],
		["long detail", JSON.stringify({ detail: `${"a".repeat(60)}` }), 500],
		[
			"secret-like sentence",
			JSON.stringify({ detail: "api key abc leaked" }),
			500,
		],
	])("a %s body yields the status only", async (_name, body, status) => {
		const fetchImpl = vi.fn().mockResolvedValue(new Response(body, { status }));
		const e = await failure(() => adapter(fetchImpl).placeOrder(ordinary()));
		expect(e.details.reason_code).toBeUndefined();
		expect("reason_code" in e.details).toBe(false);
		expect(e.details.http_status).toBe(status);
		expect(e.message).toBe(`paper sidecar place-order failed: ${status}`);
		expect(e.message).not.toMatch(/sk_live|Bad Gateway|leaked|deadbeef/);
	});
});

describe("no-response failures (bug.5173)", () => {
	it("a deadline or abort is `timeout`", async () => {
		for (const name of ["TimeoutError", "AbortError"]) {
			const fetchImpl = vi
				.fn()
				.mockRejectedValue(new DOMException("took too long", name));
			const e = await failure(() => adapter(fetchImpl).placeOrder(ordinary()));
			expect(e.details).toMatchObject({
				error_code: "paper_sidecar_unavailable",
				reason_code: "timeout",
			});
		}
	});

	it("any other fetch failure is `fetch_failed`, never a guessed cause", async () => {
		const fetchImpl = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
		const e = await failure(() => adapter(fetchImpl).placeOrder(ordinary()));
		expect(e.details).toMatchObject({
			error_code: "paper_sidecar_unavailable",
			reason_code: "fetch_failed",
		});
		expect(e.message).toBe("paper sidecar unreachable: fetch failed");
	});
});

describe("dispatch authorization (bug.5173)", () => {
	it("a failing authorize is its own token and never reaches the wire", async () => {
		const fetchImpl = vi.fn();
		const intent = {
			...ordinary(),
			authorize_dispatch: async () => {
				throw new Error("preview_paper_authority_changed");
			},
		} as OrderIntent;
		const e = await failure(() => adapter(fetchImpl).placeOrder(intent));
		expect(e.details).toMatchObject({
			error_code: "paper_sidecar_unavailable",
			reason_code: "authorize_dispatch_failed",
		});
		// The existing integration test matches this substring of the message.
		expect(e.message).toContain("preview_paper_authority_changed");
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("a dispatch fence thrown by authorize passes through untouched", async () => {
		const fetchImpl = vi.fn();
		const intent = {
			...ordinary(),
			authorize_dispatch: async () => {
				throw new PaperDispatchFenceError();
			},
		} as OrderIntent;
		await expect(
			adapter(fetchImpl).placeOrder(intent),
		).rejects.toBeInstanceOf(PaperDispatchFenceError);
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});

describe("ambiguous or invalid responses (bug.5173)", () => {
	it("a 200 that is not JSON is `receipt_unreadable` with a constant message", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValue(new Response("<html>token=sk_live_abc</html>"));
		const e = await failure(() => adapter(fetchImpl).placeOrder(ordinary()));
		expect(e.details).toMatchObject({
			error_code: "paper_sidecar_unavailable",
			reason: "receipt_unreadable",
			reason_code: "receipt_unreadable",
		});
		expect(e.message).toBe("paper sidecar receipt unreadable");
	});

	it("a 200 whose JSON is not a receipt is `receipt_unreadable`", async () => {
		const fetchImpl = vi.fn().mockResolvedValue(json({ hello: "world" }));
		const e = await failure(() => adapter(fetchImpl).placeOrder(ordinary()));
		expect(e.details.reason_code).toBe("receipt_unreadable");
	});

	it("a maker receipt for the wrong identity is `maker_receipt_identity`", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(json({ makerAdmission: "exact-token-post-only-v1" }))
			.mockResolvedValueOnce(
				json({
					order_id: "1",
					client_order_id: "other",
					status: "open",
					filled_size_usdc: 0,
					submitted_at: "2026-05-14T12:00:00Z",
					attributes: { tokenId: "tok-1", post_only: true },
				}),
			);
		const e = await failure(() => adapter(fetchImpl).placeOrder(maker()));
		expect(e.details).toMatchObject({
			error_code: "paper_sidecar_unavailable",
			reason_code: "maker_receipt_identity",
		});
	});
});

describe("capability preflight (bug.5173)", () => {
	it("an old companion is `capability_unsupported`", async () => {
		const fetchImpl = vi.fn().mockResolvedValue(json({ buildSha: "old" }));
		const e = await failure(() => adapter(fetchImpl).placeOrder(maker()));
		expect(e.details.reason_code).toBe("capability_unsupported");
	});

	it("a `/version` that is not JSON is `capability_unsupported`", async () => {
		const fetchImpl = vi.fn().mockResolvedValue(new Response("not json"));
		const e = await failure(() => adapter(fetchImpl).placeOrder(maker()));
		expect(e.details.reason_code).toBe("capability_unsupported");
	});

	it("an unreachable `/version` is `capability_unreachable`", async () => {
		const fetchImpl = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
		const e = await failure(() => adapter(fetchImpl).placeOrder(maker()));
		expect(e.details.reason_code).toBe("capability_unreachable");
	});

	it("an abort on `/version` is `capability_timeout`", async () => {
		const fetchImpl = vi
			.fn()
			.mockRejectedValue(new DOMException("aborted", "AbortError"));
		const e = await failure(() => adapter(fetchImpl).placeOrder(maker()));
		expect(e.details.reason_code).toBe("capability_timeout");
	});
});

describe("pre-dispatch refusals (bug.5173)", () => {
	it("an intent with no token is `token_identity`, and nothing is sent", async () => {
		const fetchImpl = vi.fn();
		const e = await failure(() =>
			adapter(fetchImpl).placeOrder(ordinary({
					attributes: { quote_level: "0", placement: "limit" },
				})),
		);
		expect(e.details).toMatchObject({
			error_code: "paper_intent_invalid",
			reason_code: "token_identity",
		});
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("a post-only maker with a non-GTC order type is `unsupported_maker_order_type`", async () => {
		const fetchImpl = vi.fn();
		const e = await failure(() =>
			adapter(fetchImpl).placeOrder(
				ordinary({
					attributes: {
						token_id: "tok-1",
						quote_level: "0",
						post_only: true,
						orderType: "FOK",
					},
				}),
			),
		);
		expect(e.details.error_code).toBe("paper_intent_invalid");
		expect(e.details.reason_code).toBe("unsupported_maker_order_type");
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("a maker without post-only is `post_only_required`", async () => {
		const fetchImpl = vi.fn();
		const e = await failure(() =>
			adapter(fetchImpl).placeOrder(
				ordinary({
					attributes: { token_id: "tok-1", quote_level: 0, placement: "limit" },
				}),
			),
		);
		expect(e.details).toMatchObject({
			error_code: "paper_intent_invalid",
			reason_code: "post_only_required",
		});
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("a request that fails the schema is `request_schema_invalid`, with no issue text", async () => {
		const fetchImpl = vi.fn();
		const e = await failure(() =>
			adapter(fetchImpl).placeOrder(ordinary({ size_usdc: -1 })),
		);
		expect(e.details).toMatchObject({
			error_code: "paper_intent_invalid",
			reason_code: "request_schema_invalid",
		});
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});
