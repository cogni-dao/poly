// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Slice-1a sources for the market maker (task.1791071054) on recorded facts:
 * the 1a NBA market-channel capture (Cavaliers vs. Heat, 2026-12-10) through
 * 1a's real book tracker, recorded CLOB rules and a recorded Gamma game.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import type {
	BookTopRead,
	TokenMetadataRead,
} from "@cogni/poly-market-provider";
import {
	createPolymarketBookTracker,
	POLYMARKET_BOOK_EVENTS,
	POLYMARKET_TOKEN_METADATA_EVENTS,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { describe, expect, it } from "vitest";

import { parseGammaMarketGames } from "@/adapters/server/market-data/gamma-live-game";
import {
	bookSourceFromStream,
	bookUpdateFromRead,
	metadataFromRead,
} from "@/bootstrap/jobs/market-maker-sources";
import { DEFAULT_MARKET_MAKER_CONFIG } from "@/features/algorithms/market-maker";
import {
	createMarketMakerDecider,
	createMarketMakerFactsFeed,
	marketMakerAssignment,
} from "@/features/algorithms/market-maker/runtime";
import { EVENT_NAMES } from "@/shared/observability/events";
import { marketMakerTargetId } from "@/shared/util/poly-target-id";

type Frame = { recvWallMs: number; recvMonoMs: number; data: unknown };
const capture = JSON.parse(
	readFileSync(
		path.resolve(
			"../packages/poly-market-provider/tests/fixtures/polymarket-ws-nba-frames.json",
		),
		"utf8",
	),
) as { market: { conditionId: string; tokenIds: string[] }; frames: Frame[] };
const gamma = JSON.parse(
	readFileSync(
		path.resolve("tests/_fixtures/poly/gamma-nba-moneylines.json"),
		"utf8",
	),
) as { market: unknown[] };

const CONDITION = capture.market.conditionId;
const [TOKEN_A, TOKEN_B] = capture.market.tokenIds as [string, string];
const LAST_MS = capture.frames.at(-1)?.recvWallMs ?? 0;
const ASSIGNMENT = marketMakerAssignment(
	{
		lane: "candidate-a",
		billingAccountId: "7d9d3380-cc6f-4a43-9c68-dc0c4830c900",
		createdByUserId: "22222222-2222-4222-8222-222222222222",
		venue: "paper",
		market: { kind: "first_live_nba_moneyline" },
		config: DEFAULT_MARKET_MAKER_CONFIG,
	},
	CONDITION,
	[
		{ tokenId: TOKEN_A, outcome: "Cavaliers" },
		{ tokenId: TOKEN_B, outcome: "Heat" },
	],
);

function recordedReads(): BookTopRead[] {
	const tracker = createPolymarketBookTracker();
	const reads: BookTopRead[] = [];
	for (const frame of capture.frames) {
		const messages = Array.isArray(frame.data) ? frame.data : [frame.data];
		for (const message of messages) {
			reads.push(
				...tracker.apply(message, {
					receivedAtMonoMs: frame.recvMonoMs,
					receivedAtWallMs: frame.recvWallMs,
					connectionEpoch: 1,
				}).facts,
			);
		}
	}
	return reads;
}

/** Recorded CLOB rules for the condition (`/markets/{conditionId}`, 2026-12-10). */
function rules(tokenId: string, closed = false): TokenMetadataRead {
	return {
		status: "available",
		source: "clob",
		metadata: {
			conditionId: CONDITION,
			tokenId,
			outcome: tokenId === TOKEN_A ? "Cavaliers" : "Heat",
			tickSize: 0.01,
			minOrderSize: 5,
			negRisk: false,
			acceptingOrders: true,
			closed,
			feeSchedule: null,
			observedAtMs: LAST_MS - 1_000,
		},
	};
}

function fakeStream(getBookTop?: (tokenId: string) => BookTopRead | null) {
	const listeners = new Set<(read: BookTopRead) => void>();
	const subscribed = new Set<string>();
	return {
		subscribed,
		emit: (read: BookTopRead) => {
			for (const listener of listeners) listener(read);
		},
		subscribeAsset: (id: string) => subscribed.add(id),
		unsubscribeAsset: (id: string) => subscribed.delete(id),
		onBook(listener: (read: BookTopRead) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		...(getBookTop ? { getBookTop } : {}),
	};
}

const silent = {
	debug() {},
	info() {},
	warn() {},
	error() {},
	child() {
		return silent;
	},
};

async function decideOnCapture(startedAt: string, period: string) {
	const stream = fakeStream();
	const state = parseGammaMarketGames(gamma.market)[0]?.state ?? null;
	const feed = createMarketMakerFactsFeed({
		assignment: ASSIGNMENT,
		books: bookSourceFromStream(stream),
		readMetadata: async (_condition, tokenId) =>
			metadataFromRead(rules(tokenId), 1),
		readGame: async () => (state ? { ...state, startedAt, period } : null),
		wallNow: () => LAST_MS,
		logger: silent,
		setInterval: (() => 0) as unknown as typeof globalThis.setInterval,
		clearInterval: (() => {}) as unknown as typeof globalThis.clearInterval,
	});
	expect([...stream.subscribed]).toEqual([TOKEN_A, TOKEN_B]);
	for (const read of recordedReads()) stream.emit(read);
	await feed.refresh();
	const decision = await createMarketMakerDecider({
		assignment: ASSIGNMENT,
		targetId: marketMakerTargetId(CONDITION),
		implementationRevision: "0123456789abcdef0123456789abcdef01234567",
		plannerDigest: "f".repeat(40),
		facts: feed,
		readMarketExposure: async () => [],
		now: () => LAST_MS + 100,
	})({
		nowMs: LAST_MS + 100,
		correlationId: "session-1:1",
		trigger: { reason: "book_change", observedAtMs: LAST_MS },
		ownOrders: [],
	});
	return { decision, feed, stream };
}

describe("market-maker slice-1a sources on the recorded NBA capture", () => {
	it("quotes both outcomes under pairSum once the recorded game is live", async () => {
		const { decision, feed, stream } = await decideOnCapture(
			"2026-12-10T22:00:00Z",
			"Q2",
		);
		expect(decision.reason).toBe("quoted");
		expect(decision.orders.map((order) => order.tokenId)).toEqual([
			TOKEN_A,
			TOKEN_B,
		]);
		const sum = decision.orders.reduce(
			(total, order) => total + order.limitPrice,
			0,
		);
		expect(sum).toBeLessThanOrEqual(0.99 + 1e-9);
		expect(feed.bookQuality()).toEqual({ [TOKEN_A]: null, [TOKEN_B]: null });
		feed.stop();
		expect([...stream.subscribed]).toEqual([]);
	});

	it("refuses pre_game on the capture's real start (it predates tip-off)", async () => {
		const { decision } = await decideOnCapture("2026-12-11T00:30:00Z", "NS");
		expect(decision.reason).toBe("pre_game");
		expect(decision.orders).toEqual([]);
	});

	it("maps an unavailable read to a null book with its reason, and a closed market to not accepting", () => {
		const update = bookUpdateFromRead({
			status: "unavailable",
			tokenId: TOKEN_A,
			conditionId: CONDITION,
			reason: "disconnected",
			trigger: "disconnect",
			sourceTimestampMs: null,
			receivedAtMonoMs: 1,
			receivedAtWallMs: LAST_MS + 10,
			connectionEpoch: 1,
		});
		expect(update).toEqual({
			tokenId: TOKEN_A,
			book: null,
			unavailableReason: "disconnected",
			tickSize: null,
			bidDepthWithin2c: null,
			askDepthWithin2c: null,
			topBids: null,
			topAsks: null,
			observedAtMs: LAST_MS + 10,
			sourceTsMs: null,
		});
		expect(metadataFromRead(rules(TOKEN_A, true), 1)?.acceptingOrders).toBe(
			false,
		);
		expect(
			metadataFromRead(
				{
					status: "unavailable",
					conditionId: CONDITION,
					tokenId: TOKEN_A,
					reason: "network",
				},
				1,
			),
		).toBeNull();
	});

	it("applies the $1 minimum order value to the paper venue only", () => {
		expect(metadataFromRead(rules(TOKEN_A), 1)?.minOrderUsdc).toBe(1);
		expect(metadataFromRead(rules(TOKEN_A), null)?.minOrderUsdc).toBeNull();
	});

	it("registers slice 1a's market-data log events", () => {
		const registered = new Set<string>(Object.values(EVENT_NAMES));
		for (const name of [
			...Object.values(POLYMARKET_BOOK_EVENTS),
			...Object.values(POLYMARKET_TOKEN_METADATA_EVENTS),
		]) {
			expect(registered.has(name)).toBe(true);
		}
	});

	it("keeps quiet available books fresh via stream getBookTop and fails closed when unavailable", async () => {
		const liveTops = new Map<string, BookTopRead>();
		const stream = fakeStream((tokenId) => liveTops.get(tokenId) ?? null);
		let nowMs = LAST_MS + 100;
		const state = parseGammaMarketGames(gamma.market)[0]?.state ?? null;
		const feed = createMarketMakerFactsFeed({
			assignment: ASSIGNMENT,
			books: bookSourceFromStream(stream),
			readMetadata: async (_condition, tokenId) =>
				metadataFromRead(rules(tokenId), 1),
			readGame: async () =>
				state
					? { ...state, startedAt: "2026-12-10T22:00:00Z", period: "Q2" }
					: null,
			wallNow: () => nowMs,
			logger: silent,
			setInterval: (() => 0) as unknown as typeof globalThis.setInterval,
			clearInterval: (() => {}) as unknown as typeof globalThis.clearInterval,
		});
		for (const read of recordedReads()) {
			const id = read.status === "available" ? read.top.tokenId : read.tokenId;
			liveTops.set(id, read);
			stream.emit(read);
		}
		await feed.refresh();

		// 12 s later with no new book frames: transport PONG refreshes getBookTop timestamps.
		nowMs += 12_000;
		for (const [id, read] of liveTops) {
			if (read.status === "available") {
				liveTops.set(id, {
					status: "available",
					top: { ...read.top, receivedAtWallMs: nowMs - 1_500 },
				});
			}
		}
		const snapshot = feed.current();
		expect(snapshot?.tokens[0]?.book?.observedAtMs).toBe(nowMs - 1_500);
		expect(feed.bookQuality()).toEqual({ [TOKEN_A]: null, [TOKEN_B]: null });

		// Dead socket: stream getBookTop flips to stale/disconnected -> book becomes null immediately.
		liveTops.set(TOKEN_A, {
			status: "unavailable",
			tokenId: TOKEN_A,
			conditionId: CONDITION,
			reason: "stale",
			trigger: "book",
			sourceTimestampMs: null,
			receivedAtMonoMs: 1,
			receivedAtWallMs: nowMs - 6_000,
			connectionEpoch: 1,
		});
		expect(feed.current()?.tokens[0]?.book).toBeNull();
		expect(feed.bookQuality()).toEqual({
			[TOKEN_A]: "stale",
			[TOKEN_B]: null,
		});

		// Explicit null from live getBookTop overrides stale subscribe cache (no stale fallback).
		liveTops.delete(TOKEN_A);
		expect(feed.current()?.tokens[0]?.book).toBeNull();
		expect(feed.bookQuality()).toEqual({
			[TOKEN_A]: "no_snapshot",
			[TOKEN_B]: null,
		});
		feed.stop();
	});
});
