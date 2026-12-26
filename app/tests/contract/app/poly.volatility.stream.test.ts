// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { PredictionVenueQuoteEnvelope } from "@cogni/poly-node-contracts";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { processSingleton } from "@/shared/util/process-singleton";

const mockGetSnapshotEnvelopes = vi.hoisted(() => vi.fn());
const mockSubscribeUpdates = vi.hoisted(() => vi.fn());
const mockGetState = vi.hoisted(() => vi.fn(() => "disabled"));
const mockUnsub = vi.hoisted(() => vi.fn());

vi.mock("@/bootstrap/http", () => ({
	wrapPublicRoute:
		(_cfg: unknown, handler: (...args: unknown[]) => unknown) =>
		(request: NextRequest) =>
			handler(
				{ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, reqId: "r1" },
				request,
			),
}));

vi.mock("@/bootstrap/volatility", () => ({
	getKalshiVolatilityStream: () => ({
		getState: mockGetState,
		getSnapshotEnvelopes: mockGetSnapshotEnvelopes,
		subscribeUpdates: mockSubscribeUpdates,
	}),
}));

import { GET } from "@/app/api/v1/public/poly/volatility/stream/route";

const SAMPLE_ENVELOPE: PredictionVenueQuoteEnvelope = {
	envelopeVersion: "poly.venue-quote.v1",
	venue: "kalshi",
	conditionId: "0xabc",
	venueMarketId: null,
	status: "unavailable",
	outcomes: ["Yes", "No"],
	mid: null,
	bestBid: null,
	bestAsk: null,
	spreadCents: null,
	volumeUsd: null,
	liquidityUsd: null,
	asOfMs: null,
	invertedFromVenue: false,
	matchConfidence: null,
	matchKey: null,
	attribution: {
		label: "Kalshi",
		url: "https://kalshi.com",
		jurisdictionScope: "us",
		isExactMarketUrl: false,
	},
	unavailabilityReason: "credentials_missing",
};

describe("GET /api/v1/public/poly/volatility/stream", () => {
	const viewers = () =>
		processSingleton("poly.volatility.stream-viewers", () => ({ count: 0 }));

	beforeEach(() => {
		viewers().count = 0;
		mockGetSnapshotEnvelopes.mockReset();
		mockSubscribeUpdates.mockReset();
		mockUnsub.mockReset();
		mockGetSnapshotEnvelopes.mockResolvedValue([SAMPLE_ENVELOPE]);
		mockSubscribeUpdates.mockReturnValue(mockUnsub);
	});

	it("returns 400 on missing or invalid conditionIds", async () => {
		const resMissing = await GET(
			new NextRequest(
				"https://poly.cognidao.org/api/v1/public/poly/volatility/stream",
			),
		);
		expect(resMissing.status).toBe(400);

		const resBad = await GET(
			new NextRequest(
				"https://poly.cognidao.org/api/v1/public/poly/volatility/stream?conditionIds=bad%20id",
			),
		);
		expect(resBad.status).toBe(400);

		const eleven = Array.from({ length: 11 }, (_, i) => `c${i}`).join(",");
		const resTooMany = await GET(
			new NextRequest(
				`https://poly.cognidao.org/api/v1/public/poly/volatility/stream?conditionIds=${eleven}`,
			),
		);
		expect(resTooMany.status).toBe(400);
	});

	it("serves SSE with no-cache/no-transform, flushes snapshot frame, and releases idempotently on cancel/abort", async () => {
		const controller = new AbortController();
		const req = new NextRequest(
			"https://poly.cognidao.org/api/v1/public/poly/volatility/stream?conditionIds=0xabc",
			{ signal: controller.signal },
		);
		const res = await GET(req);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/event-stream");
		expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
		expect(res.headers.get("x-accel-buffering")).toBe("no");
		expect(viewers().count).toBe(1);

		const reader = res.body?.getReader();
		const first = await reader?.read();
		const text = new TextDecoder().decode(first?.value);
		expect(text).toContain("event: snapshot");
		expect(text).toContain('"envelopeVersion":"poly.venue-quote.v1"');

		controller.abort();
		await reader?.cancel();
		expect(viewers().count).toBe(0);
		expect(mockUnsub).toHaveBeenCalledTimes(1);
	});

	it("rejects already-aborted requests with 204 and enforces 200-viewer cap with 503", async () => {
		const aborted = new AbortController();
		aborted.abort();
		const resAborted = await GET(
			new NextRequest(
				"https://poly.cognidao.org/api/v1/public/poly/volatility/stream?conditionIds=0xabc",
				{ signal: aborted.signal },
			),
		);
		expect(resAborted.status).toBe(204);
		expect(viewers().count).toBe(0);

		viewers().count = 200;
		const resFull = await GET(
			new NextRequest(
				"https://poly.cognidao.org/api/v1/public/poly/volatility/stream?conditionIds=0xabc",
			),
		);
		expect(resFull.status).toBe(503);
		expect(resFull.headers.get("cache-control")).toBe("no-store");
		expect(resFull.headers.get("retry-after")).toBe("10");
	});
});
