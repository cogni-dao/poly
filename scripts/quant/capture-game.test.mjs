// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
// Fixtures are recorded-shape stand-ins: they prove code paths only, never venue behaviour.
// Links: https://poly.cognidao.org/work/items/task.1791071143
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	countFrame,
	createCoverage,
	createGapTracker,
	createTape,
	footerRecord,
	gameEnded,
	gameRecord,
	gapRecord,
	headerRecord,
	line,
	metadataRecord,
	newCounts,
	parseArgs,
	readFailedRecord,
	selectMarkets,
	stopReason,
	wsRecord,
} from "./capture-game.mjs";

// line building: one JSON object per line, contract field names
assert.equal(line({ a: 1 }), '{"a":1}\n');
const markets = [
	{
		conditionId: "0xc1",
		slug: "g",
		tokenIds: ["1", "2"],
		outcomes: ["A", "B"],
		extra: "dropped",
	},
];
assert.deepEqual(
	headerRecord({
		startedAtMs: 5,
		event: { slug: "s", id: "9", x: 1 },
		markets,
		script: "sc",
		gitSha: "abc",
	}),
	{
		kind: "header",
		version: 1,
		startedAtMs: 5,
		event: { slug: "s", id: "9" },
		markets: [
			{
				conditionId: "0xc1",
				slug: "g",
				tokenIds: ["1", "2"],
				outcomes: ["A", "B"],
			},
		],
		source: { script: "sc", gitSha: "abc" },
	},
);
const frame = [{ event_type: "book", asset_id: "1", bids: [], asks: [] }];
assert.deepEqual(wsRecord(10, 1.5, frame), {
	kind: "ws",
	recvMs: 10,
	monoMs: 1.5,
	frame,
});
assert.deepEqual(Object.keys(gameRecord(1, "0xc1", [])), [
	"kind",
	"recvMs",
	"source",
	"key",
	"body",
]);
assert.deepEqual(Object.keys(metadataRecord(1, "src", "0xc1", {})), [
	"kind",
	"recvMs",
	"source",
	"key",
	"body",
]);
assert.deepEqual(readFailedRecord(1, "s", "k", "http_500"), {
	kind: "read_failed",
	recvMs: 1,
	source: "s",
	key: "k",
	reason: "http_500",
});
const final = [{ conditionId: "a", events: [{ id: "g", ended: true }] }];
assert.equal(gameEnded(final, "a", "g"), true);
assert.equal(gameEnded(final, "b", "g"), false);
assert.equal(gameEnded(final, "a", "other"), false);
assert.equal(gameRecord(1, "a", []).key, "a");
const coverage = createCoverage(markets, 1);
const book = (id) => ({ ...frame[0], asset_id: id, market: "0xc1" });
assert.equal(coverage.receive(5, book("1")), null);
assert.deepEqual(coverage.finish(6), gapRecord(1, 6, "initial_books_missing"));
const session = createCoverage(markets, 10);
session.receive(15, [book("1"), book("2")]);
assert.equal(session.firstBookSetMs(), 15);
assert.equal(session.ready(), true);
session.receive(16, null);
session.lost("pong_timeout");
assert.equal(session.receive(30, null), null);
assert.equal(session.receive(31, { ...book("1"), market: "wrong" }), null);
assert.equal(session.receive(32, book("2")), null);
assert.equal(session.ready(), false);
assert.deepEqual(
	session.receive(33, book("1")),
	gapRecord(16, 33, "pong_timeout"),
);
assert.equal(session.firstBookSetMs(), 15);
session.lost("close");
assert.deepEqual(session.finish(40), gapRecord(33, 40, "close"));
const dir = mkdtempSync(join(tmpdir(), "capture-game-"));
try {
	const file = join(dir, "test.jsonl");
	const header = { kind: "header" };
	const tape = createTape(file, header, 1100);
	assert.throws(() => createTape(file, header, 1100), { code: "EEXIST" });
	assert.equal(readFileSync(file, "utf8"), line(header));
	assert.equal(tape.append({ body: "é".repeat(50) }), false);
	assert.equal(
		tape.append(gapRecord(0, 5, "initial_books_missing"), true),
		true,
	);
	assert.equal(
		tape.append(footerRecord(5, "max_size", newCounts()), true),
		true,
	);
	assert.equal(statSync(file).size, tape.bytes());
	assert.ok(tape.bytes() <= 1100);
	assert.throws(() => createTape(join(dir, "small"), header, 512), /too small/);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
assert.deepEqual(gapRecord(1, 2, "r"), {
	kind: "gap",
	fromMs: 1,
	toMs: 2,
	reason: "r",
});
assert.deepEqual(footerRecord(9, "signal", { a: 1 }), {
	kind: "footer",
	endedAtMs: 9,
	reason: "signal",
	counts: { a: 1 },
});

// frame counting: single and array frames, unknown types kept visible
const counts = newCounts();
countFrame(counts, frame);
countFrame(counts, [
	{ event_type: "last_trade_price" },
	{ event_type: "price_change" },
]);
countFrame(counts, { event_type: "tick_size_change" });
countFrame(counts, { weird: true });
assert.deepEqual(counts.ws, {
	book: 1,
	last_trade_price: 1,
	price_change: 1,
	tick_size_change: 1,
	other: 1,
});

// gap recording: opens once, closes on restore, never fabricates
const gaps = createGapTracker();
assert.equal(gaps.restored(5), null);
gaps.lost(100, "socket_closed:1006");
gaps.lost(200, "later");
assert.deepEqual(gaps.restored(300), gapRecord(100, 300, "socket_closed:1006"));
assert.equal(gaps.restored(400), null);
gaps.lost(500, "socket_closed:1001");
assert.deepEqual(gaps.flush(900), gapRecord(500, 900, "socket_closed:1001"));

// stop conditions
const base = {
	nowMs: 1000,
	startedAtMs: 0,
	maxMs: 5000,
	bytes: 10,
	maxBytes: 100,
	ended: false,
};
assert.equal(stopReason(base), null);
assert.equal(stopReason({ ...base, ended: true }), "game_ended");
assert.equal(stopReason({ ...base, nowMs: 5000 }), "max_duration");
assert.equal(stopReason({ ...base, bytes: 100 }), "max_size");
assert.equal(gameEnded([{ events: [{ ended: true }] }], "a", "g"), false);
assert.equal(gameEnded([{ events: [{ ended: false }] }]), false);
assert.equal(gameEnded([]), false);
assert.equal(gameEnded({ error: "x" }), false);

// market selection: moneyline, top spread, top total; skips closed and one-token rows
const row = (type, vol, id, extra = {}) => ({
	sportsMarketType: type,
	volumeNum: vol,
	conditionId: id,
	slug: id,
	clobTokenIds: `["a${id}","b${id}"]`,
	outcomes: '["Yes","No"]',
	acceptingOrders: true,
	...extra,
});
const picked = selectMarkets(
	[
		row("spreads", 5, "s1"),
		row("totals", 3, "t1"),
		row("moneyline", 9, "m1"),
		row("spreads", 4, "s2"),
		row("moneyline", 99, "mc", { closed: true }),
		row("points", 50, "p1"),
		row("totals", 1, "bad", { clobTokenIds: '["x"]' }),
	],
	3,
);
assert.deepEqual(
	picked.map((m) => m.conditionId),
	["m1", "s1", "t1"],
);
assert.deepEqual(picked[0].tokenIds, ["am1", "bm1"]);
assert.equal(
	selectMarkets([row("spreads", 5, "s1"), row("spreads", 4, "s2")], 2).length,
	2,
);

// args
assert.throws(() => parseArgs(["--out", "x"]), /--event/);
assert.throws(() => parseArgs(["--event", "e"]), /--out/);
assert.equal(
	parseArgs(["--event", "e", "--out", "o", "--max-hours", "99"]).maxHours,
	5,
);
console.log("capture-game tests ok");
