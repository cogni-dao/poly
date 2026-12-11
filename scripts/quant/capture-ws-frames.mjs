#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `scripts/quant/capture-ws-frames`
 * Purpose: Record live Polymarket market-channel WebSocket frames for the outcome tokens of one market into a JSON fixture that `@cogni/poly-market-provider` unit tests replay (task.1791071064).
 * Scope: Read-only. Public endpoints only (Gamma market read + the unauthenticated market channel). No credentials, no orders, no env reads, no repo imports.
 * Invariants:
 *   - BOUNDED: stops after `--seconds` (default 90, max 600) or `--max-frames` (default 4000), whichever comes first.
 *   - RAW_FRAMES: each frame is stored as the venue sent it (parsed JSON), with its wall-clock and monotonic receive time; `PONG` replies are not stored.
 * Side-effects: one HTTPS GET to gamma-api.polymarket.com (only with --slug), one WSS connection, one file write.
 * Usage:
 *   node scripts/quant/capture-ws-frames.mjs --slug nba-cle-mia-2026-12-10 --seconds 90 --out /tmp/frames.json
 *   node scripts/quant/capture-ws-frames.mjs --tokens <tokenA>,<tokenB> --seconds 60 --out /tmp/frames.json
 * Links: https://docs.polymarket.com/market-data/realtime-data, https://poly.cognidao.org/work/items/task.1791071064
 * @internal
 */

import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

const ENDPOINT = "wss://ws-subscriptions-clob.polymarket.com/ws/market";
const GAMMA = "https://gamma-api.polymarket.com";
const MAX_SECONDS = 600;

function parseArgs(argv) {
  const args = { seconds: 90, maxFrames: 4000 };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === "--slug") args.slug = value;
    else if (key === "--tokens") args.tokens = value?.split(",").filter(Boolean);
    else if (key === "--seconds") args.seconds = Number(value);
    else if (key === "--max-frames") args.maxFrames = Number(value);
    else if (key === "--out") args.out = value;
    else continue;
    i += 1;
  }
  if (!args.out) throw new Error("--out <path> is required");
  if (!args.slug && !args.tokens?.length) {
    throw new Error("one of --slug <gamma market slug> or --tokens a,b is required");
  }
  if (!Number.isFinite(args.seconds) || args.seconds <= 0) {
    throw new Error("--seconds must be a positive number");
  }
  args.seconds = Math.min(args.seconds, MAX_SECONDS);
  return args;
}

async function resolveMarket(slug) {
  const res = await fetch(`${GAMMA}/markets?slug=${encodeURIComponent(slug)}`, {
    headers: { "user-agent": "Mozilla/5.0 (cogni capture-ws-frames)" },
  });
  if (!res.ok) throw new Error(`gamma ${res.status} for slug ${slug}`);
  const rows = await res.json();
  const market = Array.isArray(rows) ? rows[0] : undefined;
  if (!market) throw new Error(`no gamma market for slug ${slug}`);
  const tokenIds = JSON.parse(market.clobTokenIds ?? "[]");
  if (tokenIds.length !== 2) {
    throw new Error(`expected two outcome tokens, got ${tokenIds.length}`);
  }
  return {
    slug,
    question: market.question ?? null,
    conditionId: market.conditionId ?? null,
    outcomes: JSON.parse(market.outcomes ?? "[]"),
    gameStartTime: market.gameStartTime ?? null,
    tokenIds,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const market = args.slug
    ? await resolveMarket(args.slug)
    : { slug: null, question: null, conditionId: null, outcomes: [], tokenIds: args.tokens };

  const frames = [];
  const startedWallMs = Date.now();
  const startedMono = performance.now();
  const ws = new WebSocket(ENDPOINT);
  let heartbeat = null;

  const finish = (reason) => {
    if (heartbeat) clearInterval(heartbeat);
    try {
      ws.close();
    } catch {
      /* already closed */
    }
    const fixture = {
      source: "polymarket-market-channel",
      endpoint: ENDPOINT,
      capturedAt: new Date(startedWallMs).toISOString(),
      durationMs: Math.round(performance.now() - startedMono),
      stopReason: reason,
      market,
      frames,
    };
    // One frame per line keeps the committed fixture small and diffable.
    const { frames: recorded, ...header } = fixture;
    const head = JSON.stringify(header, null, 2).replace(/\n}$/, "");
    const body = recorded.map((frame) => `    ${JSON.stringify(frame)}`).join(",\n");
    writeFileSync(args.out, `${head},\n  "frames": [\n${body}\n  ]\n}\n`);
    process.stdout.write(
      `${JSON.stringify({ out: args.out, frames: frames.length, stopReason: reason, durationMs: fixture.durationMs })}\n`
    );
    process.exit(0);
  };

  const timer = setTimeout(() => finish("time_bound"), args.seconds * 1000);

  ws.addEventListener("open", () => {
    ws.send(JSON.stringify({ assets_ids: market.tokenIds, type: "market" }));
    heartbeat = setInterval(() => ws.send("PING"), 10_000);
  });
  ws.addEventListener("message", (ev) => {
    const text = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8");
    if (text === "PONG" || text === "pong") return;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { non_json: text };
    }
    frames.push({
      recvWallMs: Date.now(),
      recvMonoMs: Math.round((performance.now() - startedMono) * 1000) / 1000,
      data,
    });
    if (frames.length >= args.maxFrames) {
      clearTimeout(timer);
      finish("frame_bound");
    }
  });
  ws.addEventListener("close", (ev) => {
    clearTimeout(timer);
    finish(`socket_closed:${ev.code}`);
  });
  ws.addEventListener("error", () => {
    /* close follows */
  });
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
