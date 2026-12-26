// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/public/poly/volatility/stream`
 * Purpose: Public SSE endpoint streaming multi-venue `poly.venue-quote.v1`
 *   updates (Polymarket/Kalshi) for up to 10 requested `conditionIds`.
 * Scope: Transport only, wrapped in `wrapPublicRoute`. Zero DB/session access.
 * Invariants:
 *   - PROCESS_WIDE_CAP: caps concurrent viewers at 200 via `processSingleton`.
 *   - IDEMPOTENT_CLEANUP: single `release()` clears timers, bus subscription,
 *     abort listener, and viewer slot across abort/cancel/max_age/throw.
 *   - NO_PROXY_BUFFERING: explicit `Cache-Control: no-cache, no-transform` and
 *     `X-Accel-Buffering: no`.
 * Side-effects: emits `poly.volatility.stream.connect` and opens SSE stream.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/task.1791071344
 * @public
 */

import { NextResponse } from "next/server";
import { wrapPublicRoute } from "@/bootstrap/http";
import { getKalshiVolatilityStream } from "@/bootstrap/volatility";
import { EVENT_NAMES } from "@/shared/observability";
import { processSingleton } from "@/shared/util/process-singleton";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const CONDITION_ID_PATTERN = /^[a-zA-Z0-9:_-]{1,128}$/;
const MAX_CONDITION_IDS = 10;
const MAX_ACTIVE_VIEWERS = 200;
const KEEPALIVE_INTERVAL_MS = 15_000;
const MAX_STREAM_LIFETIME_MS = 300_000;
const VIEWERS_KEY = "poly.volatility.stream-viewers";

function getViewerCounter(): { count: number } {
	return processSingleton(VIEWERS_KEY, () => ({ count: 0 }));
}

function parseConditionIds(raw: string | null): string[] | null {
	if (!raw) return null;
	const parts = [
		...new Set(
			raw
				.split(",")
				.map((p) => p.trim())
				.filter((p) => p.length > 0),
		),
	];
	if (parts.length === 0 || parts.length > MAX_CONDITION_IDS) return null;
	if (parts.some((id) => !CONDITION_ID_PATTERN.test(id))) return null;
	return parts;
}

function formatSseFrame(eventName: string, payload: unknown): string {
	return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

export const GET = wrapPublicRoute(
	{
		routeId: "poly.volatility.stream",
		cacheTtlSeconds: 0,
		staleWhileRevalidateSeconds: 0,
	},
	async (ctx, request) => {
		const conditionIds = parseConditionIds(
			new URL(request.url).searchParams.get("conditionIds"),
		);
		if (!conditionIds) {
			return NextResponse.json(
				{ error: "invalid_condition_ids" },
				{ status: 400, headers: { "Cache-Control": "no-store" } },
			);
		}

		if (request.signal.aborted) {
			return new NextResponse(null, {
				status: 204,
				headers: { "Cache-Control": "no-store" },
			});
		}

		const viewers = getViewerCounter();
		if (viewers.count >= MAX_ACTIVE_VIEWERS) {
			return NextResponse.json(
				{ error: "stream_capacity_reached" },
				{
					status: 503,
					headers: {
						"Cache-Control": "no-store",
						"Retry-After": "10",
					},
				},
			);
		}

		const kalshiStream = getKalshiVolatilityStream();
		const wanted = new Set(conditionIds);
		const encoder = new TextEncoder();

		viewers.count += 1;
		let released = false;
		let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
		let maxAgeTimer: ReturnType<typeof setTimeout> | null = null;
		let unsubscribe: (() => void) | null = null;
		let onAbort: (() => void) | null = null;

		const release = () => {
			if (released) return;
			released = true;
			viewers.count = Math.max(0, viewers.count - 1);
			if (keepaliveTimer) {
				clearInterval(keepaliveTimer);
				keepaliveTimer = null;
			}
			if (maxAgeTimer) {
				clearTimeout(maxAgeTimer);
				maxAgeTimer = null;
			}
			if (unsubscribe) {
				unsubscribe();
				unsubscribe = null;
			}
			if (onAbort) {
				request.signal.removeEventListener("abort", onAbort);
				onAbort = null;
			}
		};

		try {
			ctx.log.info(
				{
					event: EVENT_NAMES.POLY_VOLATILITY_STREAM_CONNECT,
					condition_count: conditionIds.length,
					kalshi_state: kalshiStream.getState(),
					active_viewers: viewers.count,
				},
				EVENT_NAMES.POLY_VOLATILITY_STREAM_CONNECT,
			);

			const initialEnvelopes =
				await kalshiStream.getSnapshotEnvelopes(conditionIds);
			if (request.signal.aborted) {
				release();
				return new NextResponse(null, {
					status: 204,
					headers: { "Cache-Control": "no-store" },
				});
			}

			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					const safeEnqueue = (chunk: string) => {
						if (released) return;
						try {
							controller.enqueue(encoder.encode(chunk));
						} catch {
							release();
						}
					};
					const safeClose = () => {
						try {
							controller.close();
						} catch {
							// Already closed/errored.
						}
					};

					safeEnqueue(
						formatSseFrame("snapshot", {
							type: "snapshot",
							asOfMs: Date.now(),
							envelopes: initialEnvelopes,
						}),
					);
					if (released) return;

					unsubscribe = kalshiStream.subscribeUpdates(
						(conditionId, envelope) => {
							if (!wanted.has(conditionId)) return;
							safeEnqueue(
								formatSseFrame("quote", {
									type: "quote",
									conditionId,
									envelope,
								}),
							);
						},
					);

					keepaliveTimer = setInterval(() => {
						safeEnqueue(": keepalive\n\n");
					}, KEEPALIVE_INTERVAL_MS);
					keepaliveTimer.unref?.();

					maxAgeTimer = setTimeout(() => {
						safeEnqueue(formatSseFrame("close", { reason: "max_age" }));
						release();
						safeClose();
					}, MAX_STREAM_LIFETIME_MS);
					maxAgeTimer.unref?.();

					onAbort = () => {
						release();
						safeClose();
					};
					if (request.signal.aborted) {
						onAbort();
					} else {
						request.signal.addEventListener("abort", onAbort, { once: true });
					}
				},
				cancel() {
					release();
				},
			});

			return new NextResponse(stream, {
				status: 200,
				headers: {
					"Content-Type": "text/event-stream; charset=utf-8",
					"Cache-Control": "no-cache, no-transform",
					Connection: "keep-alive",
					"X-Accel-Buffering": "no",
				},
			});
		} catch (err) {
			release();
			throw err;
		}
	},
);
