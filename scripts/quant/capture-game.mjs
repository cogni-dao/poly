#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/capture-game`
 * Purpose: Record one whole live sports game across several of its markets as JSON Lines: raw market-channel frames, game-state reads and market-metadata reads, each with its receive time, for fill-engine replay (task.1791071143).
 * Scope: Read-only. Public endpoints only (Gamma `/events` + `/markets`, CLOB `/markets/{conditionId}`, the unauthenticated market channel). No credentials, no orders, no account data, no repo imports.
 * Invariants:
 *   - REAL_ONLY: every `ws`, `game` and `metadata` line carries a response exactly as the venue sent it. A gap is recorded as a `gap` line and never filled.
 *   - SERVING_READS: game state is `GET gamma /markets?condition_ids=<id>` every 10 s and metadata is `GET clob /markets/<id>` and `/clob-markets/<id>` every 30 s, the reads the market-maker lane polls (facts-feed.ts).
 *   - BOUNDED: stops when Gamma reports the game ended, at `--max-hours` (default 5, cap 5) or `--max-mb` (default 200), or on SIGINT/SIGTERM.
 *   - FAILED_READS_RECORDED: a read that fails writes no `game`/`metadata` line; the failure is timestamped and counted in the footer, so absence is visible.
 * Side-effects: HTTPS GETs to gamma-api.polymarket.com and clob.polymarket.com, one WSS connection (reconnects), exclusively creates one append-only file.
 * Usage:
 *   node scripts/quant/capture-game.mjs --event nba-por-ind-2026-12-17 --out .context/captures/game.jsonl
 *   node scripts/quant/capture-game.mjs --event <slug> --markets 4 --max-hours 1 --out <path>
 * Links: https://poly.cognidao.org/work/items/task.1791071143, https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @internal
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const WS_ENDPOINT = "wss://ws-subscriptions-clob.polymarket.com/ws/market";
const GAMMA = "https://gamma-api.polymarket.com";
const CLOB = "https://clob.polymarket.com";
const GAME_POLL_MS = 10_000;
const METADATA_POLL_MS = 30_000;
const HARD_MAX_HOURS = 5;
const RECONNECT_MS = 1_000;
const GAME_SOURCE = "gamma:/markets?condition_ids";
const METADATA_SOURCES = {
	market: "clob:/markets/{conditionId}",
	clobMarket: "clob:/clob-markets/{conditionId}",
};
const PING_MS = 2_500;
const PONG_TIMEOUT_MS = 5_000;
const SNAPSHOT_TIMEOUT_MS = 10_000;
const TERMINAL_RESERVE = 1024;
const WS_TYPES = [
	"book",
	"price_change",
	"tick_size_change",
	"last_trade_price",
];

// ---- pure parts -----------------------------------------------------------

export function line(record) {
	return `${JSON.stringify(record)}\n`;
}

export function headerRecord({ startedAtMs, event, markets, script, gitSha }) {
	return {
		kind: "header",
		version: 1,
		startedAtMs,
		event: { slug: event.slug, id: event.id },
		markets: markets.map((m) => ({
			conditionId: m.conditionId,
			slug: m.slug,
			tokenIds: m.tokenIds,
			outcomes: m.outcomes,
		})),
		source: { script, gitSha },
	};
}

export const wsRecord = (recvMs, monoMs, frame) => ({
	kind: "ws",
	recvMs,
	monoMs,
	frame,
});
export const gameRecord = (recvMs, key, body, source = GAME_SOURCE) => ({
	kind: "game",
	recvMs,
	source,
	key,
	body,
});
export const metadataRecord = (recvMs, source, key, body) => ({
	kind: "metadata",
	recvMs,
	source,
	key,
	body,
});
export const readFailedRecord = (recvMs, source, key, reason) => ({
	kind: "read_failed",
	recvMs,
	source,
	key,
	reason,
});
export const gapRecord = (fromMs, toMs, reason) => ({
	kind: "gap",
	fromMs,
	toMs,
	reason,
});
export const footerRecord = (endedAtMs, reason, counts) => ({
	kind: "footer",
	endedAtMs,
	reason,
	counts,
});

/** Frames may arrive singly or as an array; count each by `event_type`. */
export function countFrame(counts, frame) {
	for (const f of Array.isArray(frame) ? frame : [frame]) {
		const type =
			f && typeof f === "object" && typeof f.event_type === "string"
				? f.event_type
				: "other";
		const key = WS_TYPES.includes(type) ? type : "other";
		counts.ws[key] = (counts.ws[key] ?? 0) + 1;
	}
}

export function newCounts() {
	return { ws: {}, game: 0, metadata: 0, gaps: 0, readFailures: 0 };
}

/**
 * Tracks the interval the socket was not delivering. `lost` opens a gap once;
 * `restored` closes it and returns the gap record to write (never filled).
 */
export function createGapTracker() {
	let open = null;
	return {
		lost(atMs, reason) {
			if (open === null) open = { fromMs: atMs, reason };
		},
		restored(atMs) {
			if (open === null) return null;
			const record = gapRecord(open.fromMs, atMs, open.reason);
			open = null;
			return record;
		},
		/** Close an open gap at shutdown so an unfinished outage is still recorded. */
		flush(atMs) {
			return this.restored(atMs);
		},
	};
}

/** Empty or unrelated Gamma responses cannot establish an event ending. */
export function gameEnded(body, conditionId, eventId) {
	return (
		Array.isArray(body) &&
		body.some(
			(row) =>
				row?.conditionId === conditionId &&
				Array.isArray(row.events) &&
				row.events.some(
					(ev) => String(ev?.id) === eventId && ev.ended === true,
				),
		)
	);
}

/** A heartbeat cannot restore the books lost on disconnect. */
export function createCoverage(markets, startedAtMs) {
	const expected = new Map(
		markets.flatMap((m) => m.tokenIds.map((id) => [id, m.conditionId])),
	);
	const gaps = createGapTracker();
	let waiting = new Set(expected.keys());
	let firstBookSetMs = null;
	let lastConfirmed = startedAtMs;
	return {
		ready: () => waiting.size === 0,
		firstBookSetMs: () => firstBookSetMs,
		lost(reason) {
			gaps.lost(
				waiting.size && firstBookSetMs === null ? startedAtMs : lastConfirmed,
				reason,
			);
			waiting = new Set(expected.keys());
		},
		receive(at, frame) {
			lastConfirmed = at;
			if (!waiting.size) return null;
			for (const f of Array.isArray(frame) ? frame : [frame]) {
				if (
					f?.event_type === "book" &&
					waiting.has(f.asset_id) &&
					expected.get(f.asset_id) === f.market &&
					Array.isArray(f.bids) &&
					Array.isArray(f.asks)
				)
					waiting.delete(f.asset_id);
			}
			if (waiting.size) return null;
			firstBookSetMs ??= at;
			return gaps.restored(at);
		},
		finish(at) {
			if (firstBookSetMs === null)
				gaps.lost(startedAtMs, "initial_books_missing");
			return gaps.flush(at);
		},
	};
}

/** Reserve room for a final bounded gap and footer, even during a burst. */
export function createTape(out, header, maxBytes) {
	const first = line(header);
	let bytes = Buffer.byteLength(first);
	if (bytes + TERMINAL_RESERVE > maxBytes)
		throw new Error("size limit too small for header and footer");
	writeFileSync(out, first, { flag: "wx", mode: 0o600 });
	return {
		bytes: () => bytes,
		append(record, terminal = false) {
			const text = line(record);
			const length = Buffer.byteLength(text);
			if (bytes + length + (terminal ? 0 : TERMINAL_RESERVE) > maxBytes) {
				if (terminal) throw new Error("terminal records exceed reserve");
				return false;
			}
			appendFileSync(out, text);
			bytes += length;
			return true;
		},
	};
}

/** Why to stop now, or null. Order: game end, duration, size. */
export function stopReason({
	nowMs,
	startedAtMs,
	maxMs,
	bytes,
	maxBytes,
	ended,
}) {
	if (ended) return "game_ended";
	if (nowMs - startedAtMs >= maxMs) return "max_duration";
	if (bytes >= maxBytes) return "max_size";
	return null;
}

/** Moneyline first, then the highest-volume spread and total, then next by volume. */
export function selectMarkets(markets, count) {
	const open = markets
		.filter(
			(m) =>
				m.acceptingOrders !== false &&
				m.closed !== true &&
				m.enableOrderBook !== false,
		)
		.map((m) => ({
			...m,
			v: Number(m.volumeNum ?? 0),
			tokens: safeJson(m.clobTokenIds),
		}))
		.filter((m) => m.tokens.length >= 2)
		.sort((a, b) => b.v - a.v);
	const picked = [];
	for (const type of ["moneyline", "spreads", "totals"]) {
		const m = open.find((x) => x.sportsMarketType === type);
		if (m) picked.push(m);
	}
	for (const m of open) {
		if (picked.length >= count) break;
		if (
			["moneyline", "spreads", "totals"].includes(m.sportsMarketType) &&
			!picked.includes(m)
		)
			picked.push(m);
	}
	return picked.slice(0, count).map((m) => ({
		conditionId: m.conditionId,
		slug: m.slug,
		tokenIds: m.tokens,
		outcomes: safeJson(m.outcomes),
	}));
}

function safeJson(value) {
	if (Array.isArray(value)) return value;
	try {
		const parsed = JSON.parse(value ?? "[]");
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

export function parseArgs(argv) {
	const args = { markets: 3, maxHours: HARD_MAX_HOURS, maxMb: 200 };
	const keys = {
		"--event": "event",
		"--out": "out",
		"--markets": "markets",
		"--max-hours": "maxHours",
		"--max-mb": "maxMb",
	};
	for (let i = 0; i < argv.length; i += 2) {
		const key = keys[argv[i]];
		if (!key) throw new Error(`unknown argument ${argv[i]}`);
		args[key] =
			key === "event" || key === "out" ? argv[i + 1] : Number(argv[i + 1]);
	}
	if (!args.event) throw new Error("--event <gamma event slug> is required");
	if (!args.out) throw new Error("--out <path> is required");
	for (const k of ["markets", "maxHours", "maxMb"]) {
		if (!Number.isFinite(args[k]) || args[k] <= 0)
			throw new Error(`--${k} must be positive`);
	}
	if (!Number.isSafeInteger(args.markets))
		throw new Error("--markets must be an integer");
	if (!Number.isSafeInteger(Math.floor(args.maxMb * 1_048_576)))
		throw new Error("invalid byte budget");
	args.maxHours = Math.min(args.maxHours, HARD_MAX_HOURS);
	return args;
}

// ---- IO -------------------------------------------------------------------

const UA = {
	"user-agent": "Mozilla/5.0 (cogni capture-game)",
	accept: "application/json",
};

async function getJson(url) {
	const res = await fetch(url, {
		headers: UA,
		signal: AbortSignal.timeout(8_000),
	});
	if (!res.ok) throw new Error(`http_${res.status}`);
	return res.json();
}

async function resolveEvent(slug, count) {
	const rows = await getJson(
		`${GAMMA}/events?slug=${encodeURIComponent(slug)}`,
	);
	const event = Array.isArray(rows)
		? rows.find((r) => r?.slug === slug && r.id != null)
		: undefined;
	if (!event) throw new Error(`no gamma event for slug ${slug}`);
	const markets = selectMarkets(event.markets ?? [], count);
	if (markets.length === 0)
		throw new Error("no open markets with an order book on this event");
	return { event: { slug: event.slug, id: String(event.id) }, markets };
}

function gitSha() {
	try {
		return execFileSync("git", ["rev-parse", "HEAD"], {
			encoding: "utf8",
			cwd: new URL(".", import.meta.url),
		}).trim();
	} catch {
		return "unknown";
	}
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const { event, markets } = await resolveEvent(args.event, args.markets);
	const tokenIds = markets.flatMap((m) => m.tokenIds);
	const startedAtMs = Date.now();
	const startMono = performance.now();
	const counts = newCounts();
	const coverage = createCoverage(markets, startedAtMs);
	const maxMs = args.maxHours * 3_600_000;
	const maxBytes = args.maxMb * 1_048_576;
	let tick;
	let ended = false;
	let done = false;
	let ws = null;
	let heartbeat = null;
	let lastInboundMs = 0;
	const tape = createTape(
		args.out,
		headerRecord({
			startedAtMs,
			event,
			markets,
			script: "scripts/quant/capture-game.mjs",
			gitSha: gitSha(),
		}),
		maxBytes,
	);
	const write = (record) => {
		if (!tape.append(record)) finish("max_size");
		if (record.kind === "read_failed") counts.readFailures++;
		if (record.kind === "game") counts.game++;
	};

	const finish = (reason) => {
		if (done) return;
		done = true;
		clearInterval(heartbeat);
		clearInterval(tick);
		try {
			ws?.close();
		} catch {
			/* already closed */
		}
		const now = Date.now();
		const gap = coverage.finish(now);
		if (gap) {
			counts.gaps += 1;
			tape.append(gap, true);
		}
		if (gap && reason === "game_ended") reason = "incomplete_books";
		tape.append(
			{
				...footerRecord(now, reason, counts),
				coverageStartMs: coverage.firstBookSetMs(),
			},
			true,
		);
		process.stdout.write(
			`${JSON.stringify({ out: args.out, reason, bytes: tape.bytes(), counts })}\n`,
		);
		process.exit(reason === "error" ? 1 : 0);
	};

	const connect = () => {
		if (done) return;
		const socket = new WebSocket(WS_ENDPOINT);
		ws = socket;
		let handled = false;
		const lost = (reason) => {
			if (done || handled) return;
			handled = true;
			clearInterval(heartbeat);
			coverage.lost(reason);
			clearTimeout(snapshotTimer);
			try {
				socket.close();
			} catch {
				/* already closed */
			}
			setTimeout(connect, RECONNECT_MS);
		};
		const snapshotTimer = setTimeout(
			() => lost("snapshot_timeout"),
			SNAPSHOT_TIMEOUT_MS,
		);
		socket.addEventListener("open", () => {
			if (done || handled) return;
			socket.send(JSON.stringify({ assets_ids: tokenIds, type: "market" }));
			lastInboundMs = Date.now();
			clearInterval(heartbeat);
			heartbeat = setInterval(() => {
				if (Date.now() - lastInboundMs > PONG_TIMEOUT_MS) {
					lost("pong_timeout");
					return;
				}
				try {
					socket.send("PING");
				} catch {
					lost("ping_failed");
				}
			}, PING_MS);
		});
		socket.addEventListener("message", (ev) => {
			if (done || handled) return;
			lastInboundMs = Date.now();
			const text =
				typeof ev.data === "string"
					? ev.data
					: Buffer.from(ev.data).toString("utf8");
			if (text === "PONG" || text === "pong") {
				coverage.receive(lastInboundMs, null);
				return;
			}
			let frame;
			try {
				frame = JSON.parse(text);
			} catch {
				frame = { non_json: text };
			}
			const recvMs = Date.now();
			const monoMs = Math.round((performance.now() - startMono) * 1000) / 1000;
			write(wsRecord(recvMs, monoMs, frame));
			countFrame(counts, frame);
			const gap = coverage.receive(recvMs, frame);
			if (coverage.ready()) clearTimeout(snapshotTimer);
			if (gap) {
				counts.gaps += 1;
				if (!tape.append(gap)) {
					tape.append(gap, true);
					finish("max_size");
				}
			}
		});
		socket.addEventListener("close", (ev) => lost(`socket_closed:${ev.code}`));
		socket.addEventListener("error", () => lost("socket_error"));
	};

	const failed = (source, key, err) => {
		write(
			readFailedRecord(
				Date.now(),
				source,
				key,
				err instanceof Error ? err.message : String(err),
			),
		);
	};
	const pollGame = async ({ conditionId }) => {
		let source = GAME_SOURCE;
		try {
			const url = `${GAMMA}/markets?condition_ids=${encodeURIComponent(conditionId)}`;
			let body = await getJson(url);
			write(gameRecord(Date.now(), conditionId, body));
			// Gamma can hide closed markets. Require a positive end signal even then.
			if (Array.isArray(body) && body.length === 0) {
				source = `${GAME_SOURCE}&closed=true`;
				body = await getJson(`${url}&closed=true`);
				write(gameRecord(Date.now(), conditionId, body, source));
			}
			if (
				!Array.isArray(body) ||
				!body.some(
					(r) =>
						r?.conditionId === conditionId &&
						r.events?.some((ev) => String(ev?.id) === event.id),
				)
			) {
				failed(source, conditionId, new Error("missing_event"));
				return;
			}
			ended ||= gameEnded(body, conditionId, event.id);
		} catch (err) {
			failed(source, conditionId, err);
		}
	};
	const pollMetadata = async (market) => {
		for (const [name, path] of [
			["market", "markets"],
			["clobMarket", "clob-markets"],
		]) {
			try {
				const body = await getJson(`${CLOB}/${path}/${market.conditionId}`);
				write(
					metadataRecord(
						Date.now(),
						METADATA_SOURCES[name],
						market.conditionId,
						body,
					),
				);
				counts.metadata += 1;
			} catch (err) {
				failed(METADATA_SOURCES[name], market.conditionId, err);
			}
		}
	};

	connect();
	const gameTimer = setInterval(() => markets.forEach(pollGame), GAME_POLL_MS);
	const metaTimer = setInterval(
		() => markets.forEach(pollMetadata),
		METADATA_POLL_MS,
	);
	markets.forEach(pollGame);
	markets.forEach(pollMetadata);
	tick = setInterval(() => {
		const reason = stopReason({
			nowMs: Date.now(),
			startedAtMs,
			maxMs,
			bytes: tape.bytes(),
			maxBytes,
			ended,
		});
		if (reason) {
			clearInterval(gameTimer);
			clearInterval(metaTimer);
			finish(reason);
		}
	}, 1_000);
	process.on("SIGINT", () => finish("signal"));
	process.on("SIGTERM", () => finish("signal"));
	process.on("uncaughtException", (err) => {
		process.stderr.write(
			`${err instanceof Error ? err.message : String(err)}\n`,
		);
		finish("error");
	});
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	main().catch((err) => {
		process.stderr.write(
			`${err instanceof Error ? err.message : String(err)}\n`,
		);
		process.exit(1);
	});
}
