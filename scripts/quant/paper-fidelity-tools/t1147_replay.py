#!/usr/bin/env python3
"""Replay-agreement scorer for task.1791071147 (hosted paper maker fills on NautilusTrader).

Usage (run with the NT 1.231.0 venv python):
  .context/tmp/nt/.venv/bin/python .context/tmp/t1147_replay.py \
      --start 2026-12-20T03:45:00Z --end 2026-12-20T04:05:00Z \
      [--tapes '.context/captures/*-t1147.jsonl']

What it does (read-only, public + operator log API; no orders, no synthetic data):
  1. Fetches hosted paper-sidecar lifecycles from candidate-a logs (place / cancel / fill / start / feed_gap).
     Understands the NEW sidecar (order_filled: last_qty,last_px,commission) and the OLD pm_trader
     sidecar (order_filled: total_shares,fill_price,fees_usdc).
  2. Keeps orders whose token is on a capture tape and whose life lies inside the tape's coverage.
  3. Replays each order through the REAL sidecar engine code (paper_engine.Venue / AccountEngine: L2_MBP,
     trade_execution, queue_position=True, PolymarketFeeModel, use_message_queue=False, complement-print
     mirroring) fed by the capture tape, one fresh account (engine) per order, submit at the logged place
     time, cancel at the logged cancel time.
  4. Prints per-order hosted vs replay, agreement counts, totals, skips and a VERDICT vs the spike.5019
     screening limits: 1 pp filled-order rate, 10% filled shares, 0.5 c/share slippage, 0.5 c/share 30 s
     markout, 0.01 USDC fees. A cell with no matched fills is UNMEASURED and cannot pass.

Clock assumptions (printed again in the report):
  * Hosted times come from each JSON line's own `ts` ("%Y-%m-%dT%H:%M:%S%z", whole seconds, pod clock).
    The Loki line timestamp is NOT used: Alloy stamps batches 15-20 s late (seen in the 02:55-03:10Z logs).
  * Capture times are `recvMs` (the capturing Mac's wall clock, when each WS frame arrived).
  * Pod clock is assumed equal to the Mac clock (shift with --clock-offset-s: capture_time = pod_ts + offset).
  * A whole-second pod ts hides the sub-second place/cancel time, so every order is replayed at three
    sub-second offsets (0.0, 0.5, 0.999 s). The 0.5 s replay is the primary result; orders whose replay
    outcome differs across offsets are flagged `time-sensitive`.
"""
from __future__ import annotations

import argparse
import asyncio
import glob
import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlencode

sys.dont_write_bytecode = True  # never write pycache into the (read-only) sidecar worktree

SIDECAR_CANDIDATES = [
    "/Users/derek/dev/poly/.claude/worktrees/agent-aa269848d42a58ec7/sidecars/paper-trader",
    "/Users/derek/dev/poly/sidecars/paper-trader",
]
ENV_FILE = "/Users/derek/conductor/workspaces/poly/port-moresby/.env.cogni"
LOG_URL = "https://cognidao.org/api/v1/nodes/poly/observability/logs"
LOG_STAGE = '|~ "place_order.complete|cancel_order.complete|order_filled|paper_sidecar.started|paper_sidecar.feed_gap"'
OFFSETS = (0.0, 0.5, 0.999)
PRIMARY = 0.5
START_BALANCE = 10_000.0
NS = 1_000_000_000
# spike.5019 screening limits (registered before scoring)
LIM_FILLED_RATE_PP = 1.0
LIM_SHARES_PCT = 10.0
LIM_SLIP_C = 0.5
LIM_MARKOUT_C = 0.5
LIM_FEES_USDC = 0.01


def die(msg: str) -> None:
    print(f"ERROR: {msg}", file=sys.stderr)
    sys.exit(2)


def parse_rfc3339(s: str) -> float:
    return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()


def iso(sec: float) -> str:
    return datetime.fromtimestamp(sec, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


# ───────────────────────────── hosted logs ─────────────────────────────

def operator_key() -> str:
    key = None
    for line in open(ENV_FILE):
        if line.startswith("COGNI_OPERATOR_API_KEY="):
            key = line.split("=", 1)[1].strip().strip('"')
    if not key:
        die("COGNI_OPERATOR_API_KEY missing in .env.cogni")
    return key


def fetch_chunk(key: str, a: float, b: float, limit: int = 1000) -> list[dict]:
    params = urlencode(
        {"env": __import__("os").environ.get("T1147_ENV", "candidate-a"), "service": "paper-trader", "start": iso(a), "end": iso(b),
         "limit": limit, "query": LOG_STAGE}
    )
    cfg = f'header = "Authorization: Bearer {key}"\n'  # key via stdin config, never on argv
    out = subprocess.run(
        ["curl", "-s", "--max-time", "60", "-K", "-", f"{LOG_URL}?{params}"],
        input=cfg, capture_output=True, text=True, check=True,
    ).stdout
    d = json.loads(out)
    if "lines" not in d:
        die(f"log API: {out[:300]}")
    return d["lines"]


def fetch_hosted(start: float, end: float, chunk_s: int = 300) -> tuple[list[dict], list[str]]:
    key = operator_key()
    seen: set[str] = set()
    events: list[dict] = []
    warns: list[str] = []
    t = start
    while t < end:
        t2 = min(t + chunk_s, end)
        lines = fetch_chunk(key, t, t2)
        if len(lines) >= 1000:
            warns.append(f"log chunk {iso(t)}..{iso(t2)} hit the 1000-line limit: lifecycles may be truncated")
        for r in lines:
            raw = r["line"]
            if raw in seen:
                continue
            seen.add(raw)
            try:
                j = json.loads(raw)
            except ValueError:
                continue
            ev = j.get("event", "")
            if not ev.startswith("adapter.paper_sidecar."):
                continue
            try:
                j["_t"] = datetime.strptime(j["ts"], "%Y-%m-%dT%H:%M:%S%z").timestamp()
            except (KeyError, ValueError):
                continue
            events.append(j)
        t = t2
    # Same-second ordering matters: pod ts is whole seconds and the log API returns newest-first, so a
    # place and its cancel in one second would otherwise be applied cancel-first and the cancel lost.
    rank = lambda ev: 3 if ev.endswith("cancel_order.complete") else 2 if ev.endswith("order_filled") else 1 if ev.endswith("place_order.complete") else 0
    events.sort(key=lambda j: (j["_t"], rank(j.get("event", ""))))
    return events, warns


def build_orders(events: list[dict], end: float) -> tuple[dict[str, dict], list[tuple[float, str]], list[float]]:
    """order_id -> lifecycle; boot starts [(t, bootId)]; hosted feed gaps [t]."""
    orders: dict[str, dict] = {}
    boots: list[tuple[float, str]] = []
    gaps: list[float] = []
    last_by_boot: dict[str, float] = {}
    for j in events:
        ev, t = j["event"], j["_t"]
        if j.get("bootId") and not ev.endswith("simulator_state_lost"):
            last_by_boot[j["bootId"]] = max(last_by_boot.get(j["bootId"], 0.0), t)
        oid = j.get("order_id")
        if ev.endswith("started"):
            boots.append((t, j.get("bootId", "")))
        elif ev.endswith("feed_gap"):
            gaps.append(t)
        elif ev.endswith("place_order.complete"):
            orders[oid] = {
                "order_id": oid, "client_order_id": j.get("client_order_id"), "boot": j.get("bootId", ""),
                "t_place": t, "side": j.get("side"), "size_usdc": float(j["size_usdc"]),
                "price": float(j["limit_price"]), "token": str(j.get("token_id") or ""), "maker": j.get("maker"),
                "t_cancel": None, "fills": [], "fmt": "new" if "maker" in j else "old",
            }
        elif oid in orders and ev.endswith("cancel_order.complete"):
            orders[oid]["t_cancel"] = t
        elif oid in orders and ev.endswith("order_filled"):
            o = orders[oid]
            if "last_qty" in j:  # new sidecar: one line per NT fill event
                o["fills"].append({"t": t, "qty": float(j["last_qty"]), "px": float(j["last_px"]),
                                   "fee": float(j.get("commission", 0.0)), "liq": j.get("liquidity")})
            else:  # old pm_trader sidecar: one line per order, total_shares at fill_price
                o["fills"].append({"t": t, "qty": float(j["total_shares"]), "px": float(j["fill_price"]),
                                   "fee": float(j.get("fees_usdc", 0.0)), "liq": None})
    # a later boot ends every earlier boot's open orders (simulator_state_lost)
    boots.sort()
    for o in orders.values():
        later = [bt for bt, bid in boots if bt > o["t_place"] and bid != o["boot"]]
        # The superseded pod keeps serving until it is torn down (rolling deploy): it logged cancels up to
        # ~30 s after the new boot's `started` line. The old boot ends no earlier than its last logged event.
        last_old = last_by_boot.get(o["boot"], 0.0)
        o["t_boot_end"] = max(min(later), last_old) if later else None
    return orders, boots, gaps


# ───────────────────────────── tapes ─────────────────────────────

def load_tape(path: str) -> dict:
    header = None
    frames: list[tuple[int, str]] = []
    meta: dict[str, dict] = {}
    gamma: dict = {}
    gaps: list[tuple[float, float, str]] = []
    footer = None
    with open(path) as f:
        for line in f:
            try:
                d = json.loads(line)
            except ValueError:
                continue  # file is still growing: ignore a partial trailing line
            k = d.get("kind")
            if k == "header":
                header = d
            elif k == "ws":
                frames.append((int(round(d["recvMs"] * 1_000_000)), json.dumps(d["frame"])))
            elif k == "metadata" and d.get("source") == "clob:/markets/{conditionId}" and d["key"] not in meta:
                meta[d["key"]] = d["body"]
            elif k == "game" and d["key"] not in gamma:
                # Gamma market (feeSchedule) like the hosted instrument provider sees; merged below.
                b = d.get("body")
                gm = b[0] if isinstance(b, list) and b else b
                if isinstance(gm, dict):
                    gamma[d["key"]] = gm
            elif k == "gap":
                gaps.append((d["fromMs"] / 1000, d["toMs"] / 1000, d.get("reason", "")))
            elif k == "footer":
                footer = d
    if header is None or not frames:
        return {}
    for key, gm in gamma.items():
        if key in meta and isinstance(meta[key], dict):
            meta[key] = {**meta[key], "_gamma_original": gm}
    frames.sort(key=lambda x: x[0])
    tokens = {t for m in header["markets"] for t in m["tokenIds"]}
    return {"path": path, "name": Path(path).name, "header": header, "frames": frames, "meta": meta,
            "gaps": gaps, "tokens": tokens, "t0": frames[0][0] / NS, "t1": frames[-1][0] / NS, "footer": footer}


def load_fixture(path: str) -> dict:
    """TEST ONLY: the PR's recorded real market-WS fixture (frames already raw strings, ns receive times)."""
    import gzip
    fx = json.load(gzip.open(path, "rt"))
    rec = fx["clob_market"]
    frames = [(int(ns), raw) for ns, raw in fx["frames"]]
    return {"path": path, "name": Path(path).name, "header": None, "frames": frames,
            "meta": {rec["condition_id"]: rec}, "gaps": [], "tokens": {t["token_id"] for t in rec["tokens"]},
            "t0": frames[0][0] / NS, "t1": frames[-1][0] / NS, "footer": {"fixture": True}}


def make_feed(tape: dict, sidecar: Path):
    sys.path.insert(0, str(sidecar / "tests"))
    sys.path.insert(0, str(sidecar))
    from nautilus_trader.adapters.polymarket.common.parsing import parse_polymarket_instrument
    from nautilus_trader.adapters.polymarket.common.symbol import get_polymarket_instrument_id
    from nautilus_trader.model.book import OrderBook  # noqa: F401
    import msgspec
    from nautilus_trader.adapters.polymarket.websocket.types import MARKET_WS_MESSAGE
    import tape_feed as tf

    class CaptureFeed(tf.TapeFeed):
        """tests/tape_feed.TapeFeed (NT's own WS parsers) over a capture-game tape, many markets."""

        def __init__(self) -> None:  # noqa: D107 - mirrors TapeFeed.__init__ without the fixture
            self.frames = tape["frames"]
            self.cursor = 0
            self._now = self.frames[0][0] - 1
            self.instruments = {}
            self.cid_of: dict[str, str] = {}
            for cid, rec in tape["meta"].items():
                for tok in rec["tokens"]:
                    iid = get_polymarket_instrument_id(rec["condition_id"], tok["token_id"])
                    self.instruments[iid] = parse_polymarket_instrument(
                        rec, tok["token_id"], tok["outcome"], ts_init=self._now)
                    self.cid_of[tok["token_id"]] = rec["condition_id"]
            self.iids = list(self.instruments)
            self.books, self._local, self._raw_seen, self._epochs = {}, {}, set(), {}
            self.subscribed = set()
            self.venue = None
            self.connected = True
            self._decoder = msgspec.json.Decoder(MARKET_WS_MESSAGE)
            self.trades = []

    return CaptureFeed()


class Budget:
    def remaining(self) -> float:
        return 5.0


def replay_tape(tape: dict, orders: list[dict], end: float, sidecar: Path, clock_offset: float) -> dict:
    """One pass over the tape. Returns {(order_id, offset): result}."""
    sys.path.insert(0, str(sidecar))
    import paper_engine as pe

    feed = make_feed(tape, sidecar)
    records = {rec["condition_id"].lower(): rec for rec in tape["meta"].values()}

    async def source(condition_id, deadline):
        return records[condition_id.lower()]

    venue = pe.Venue(feed, source, boot_id="replay0000000", queue_position=True)
    feed.attach(venue)
    loop = asyncio.new_event_loop()

    # subscribe every ordered market from tape start (hosted subscribed at its first placement)
    markets = {}
    for o in orders:
        cid = feed.cid_of[o["token"]]
        if cid not in markets:
            markets[cid] = loop.run_until_complete(venue.market(cid, Budget()))
            feed.subscribe(list(markets[cid].iids))
            venue.subscribed.add(cid)

    events = []  # (t_ns, seq, kind, order, offset)
    for o in orders:
        for off in OFFSETS:
            tp = o["t_place"] + clock_offset + off
            events.append((int(tp * NS), 0, "place", o, off))
            if o["t_end"] is not None and o["end_kind"] in ("cancel", "boot_end"):
                tc = o["t_end"] + clock_offset + off
                events.append((int(tc * NS), 1, "cancel", o, off))
    events.sort(key=lambda e: (e[0], e[1]))
    end_ns = int(min(end + clock_offset, o_end_cap(orders, tape, clock_offset)) * NS)

    res: dict = {}
    accts: dict = {}
    for t_ns, _, kind, o, off in events:
        feed.play_until(t_ns)
        key = (o["order_id"], off)
        if kind == "place":
            acct = venue.get_or_create(f"{o['order_id']}@{off}", START_BALANCE)
            m = markets[feed.cid_of[o["token"]]]
            try:
                venue.prepare(acct, m)
                po = acct.place(
                    instrument=feed.instrument(m.iid_for_token(o["token"])), side=o["side"],
                    size_usdc=o["size_usdc"], limit_price=o["price"], post_only=bool(o.get("maker", True)),
                    client_order_id=o["client_order_id"] or "", market_id=m.condition_id,
                    token_id=o["token"], outcome="", now_iso=iso(t_ns / NS))
                accts[key] = (acct, po)
                res[key] = {"placed": True}
            except pe.VenueError as exc:
                res[key] = {"placed": False, "refused": f"{exc.status}:{exc.detail}:{exc.reason}"}
        elif key in accts:
            acct, po = accts[key]
            acct.cancel(po)
    feed.play_until(end_ns)
    for key, (acct, po) in accts.items():
        res[key].update(
            qty=po.filled_shares, notional=po.filled_notional,
            px=(po.filled_notional / po.filled_shares) if po.filled_shares else None,
            fee=po.fees_paid - po.maker_rebate, fill_ts=[ts / NS for ts in po.fill_ts],
            gap_unknown=po.gap_unknown, faulted=acct.faulted, status=po.cogni_status)
    loop.close()
    return res


def o_end_cap(orders, tape, clock_offset):
    return tape["t1"]


def midpoints(tape: dict, sidecar: Path, probes: list[tuple[str, float]]) -> dict:
    """Tape mid of `token` at each (token, capture_time) via a plain feed pass (no engines)."""
    if not probes:
        return {}
    feed = make_feed(tape, sidecar)
    from nautilus_trader.adapters.polymarket.common.symbol import get_polymarket_instrument_id
    for cid in {feed.cid_of[t] for t, _ in probes}:
        feed.subscribe([get_polymarket_instrument_id(cid, t["token_id"])
                        for rec in tape["meta"].values() if rec["condition_id"] == cid for t in rec["tokens"]])
    out = {}
    for tok, t in sorted(probes, key=lambda p: p[1]):
        feed.play_until(int(t * NS))
        cid = feed.cid_of[tok]
        iid = get_polymarket_instrument_id(cid, tok)
        b = feed.book(iid)
        if b is None or b.best_bid_price() is None or b.best_ask_price() is None:
            out[(tok, t)] = None
        else:
            out[(tok, t)] = (b.best_bid_price().as_double() + b.best_ask_price().as_double()) / 2
    return out


# ───────────────────────────── scoring ─────────────────────────────

def hosted_totals(o: dict, until: float) -> tuple[float, float | None, float, float | None]:
    fs = [f for f in o["fills"] if f["t"] <= until + 1.0]
    q = sum(f["qty"] for f in fs)
    notional = sum(f["qty"] * f["px"] for f in fs)
    t_first = min((f["t"] for f in fs), default=None)
    return q, (notional / q if q else None), sum(f["fee"] for f in fs), t_first


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--start", required=True)
    ap.add_argument("--end", required=True)
    ap.add_argument("--tapes", default="/Users/derek/conductor/workspaces/poly/port-moresby/.context/captures/*-t1147.jsonl")
    ap.add_argument("--sidecar-dir", default=os.environ.get("T1147_SIDECAR_DIR"))
    ap.add_argument("--clock-offset-s", type=float, default=0.0, help="capture_time = pod_ts + offset")
    ap.add_argument("--qty-tol-pct", type=float, default=10.0, help="per-order agree: |dqty| <= this %% of hosted qty")
    ap.add_argument("--px-tol-c", type=float, default=0.5, help="per-order agree: |dpx| <= this cents")
    ap.add_argument("--fixture", help="TEST ONLY: use this PR fixture tape (*.market-ws.json.gz) instead of --tapes")
    ap.add_argument("--rebase-to-tape-start", action="store_true",
                    help="TEST ONLY: a real order placed before the tape began, still resting, is submitted at tape start +1 s")
    ap.add_argument("--orders-json", help="TEST ONLY: read hosted lifecycles (real logged) from this JSON instead of the log API")
    a = ap.parse_args()

    sidecar = Path(a.sidecar_dir) if a.sidecar_dir else next((Path(p) for p in SIDECAR_CANDIDATES if (Path(p) / "paper_engine.py").exists()), None)
    if sidecar is None:
        die("sidecar source not found; pass --sidecar-dir")
    t_start, t_end = parse_rfc3339(a.start), parse_rfc3339(a.end)

    tapes = [load_fixture(a.fixture)] if a.fixture else [t for t in (load_tape(p) for p in sorted(glob.glob(a.tapes))) if t]
    if not tapes:
        die(f"no usable tapes for {a.tapes}")
    print(f"window {a.start} .. {a.end}   sidecar source {sidecar}")
    for t in tapes:
        print(f"  tape {t['name']}: {iso(t['t0'])} .. {iso(t['t1'])}  {len(t['frames'])} frames, {len(t['tokens'])} tokens, "
              f"{len(t['gaps'])} gap line(s), footer={'yes' if t['footer'] else 'no (still recording)'}")

    if a.orders_json:
        events = json.load(open(a.orders_json))
        warns: list[str] = []
        for j in events:
            j.setdefault("_t", datetime.strptime(j["ts"], "%Y-%m-%dT%H:%M:%S%z").timestamp())
    else:
        events, warns = fetch_hosted(t_start, t_end)
    orders, boots, hgaps = build_orders(events, t_end)
    print(f"hosted: {len(events)} sidecar events, {len(orders)} placed orders, {sum(1 for o in orders.values() if o['fills'])} with fills, "
          f"{len(boots)} sidecar start(s), {len(hgaps)} hosted feed_gap event(s)")
    for w in warns:
        print("WARN", w)

    skipped: dict[str, list[str]] = {}

    def skip(why: str, o: dict) -> None:
        skipped.setdefault(why, []).append(o["order_id"])

    per_tape: dict[str, list[dict]] = {}
    for o in orders.values():
        tape = next((t for t in tapes if o["token"] in t["tokens"]), None)
        if not o["token"]:
            skip("log line has no token_id (cannot map to a tape)", o)
            continue
        if tape is None:
            skip("token not captured", o)
            continue
        if o["side"] != "BUY":
            skip("non-BUY side (replay cash model BUY only)", o)
            continue
        cap_end = min(t_end, tape["t1"] - a.clock_offset_s)
        ends = [(o["t_cancel"], "cancel"), (o["t_boot_end"], "boot_end"), (cap_end, "window_or_tape_end")]
        o["t_end"], o["end_kind"] = min((t, k) for t, k in ends if t is not None)
        o["tape"] = tape["name"]
        if a.rebase_to_tape_start and o["t_place"] + a.clock_offset_s < tape["t0"] + 1 and \
                (o["t_cancel"] is None or o["t_cancel"] > tape["t0"]):
            o["t_place"] = tape["t0"] + 1 - a.clock_offset_s
            o["rebased"] = True
        if o["t_place"] + a.clock_offset_s < tape["t0"] + 1:
            skip("placed before tape start", o)
            continue
        lo, hi = o["t_place"] + a.clock_offset_s, o["t_end"] + a.clock_offset_s + 1
        if any(g0 < hi and g1 > lo for g0, g1, _ in tape["gaps"]):
            skip("tape gap overlaps order life", o)
            continue
        # A hosted order already filled before a later gap is unaffected by that gap.
        gap_end = max(f["t"] for f in o["fills"]) if o["fills"] else o["t_end"]
        if any(o["t_place"] <= g <= min(o["t_end"], gap_end) + 1 for g in hgaps):
            skip("hosted feed_gap during order life", o)
            continue
        per_tape.setdefault(tape["name"], []).append(o)

    results: dict = {}
    for t in tapes:
        os_ = per_tape.get(t["name"], [])
        if not os_:
            continue
        r = replay_tape(t, os_, t_end, sidecar, a.clock_offset_s)
        results.update({(k[0], k[1]): v for k, v in r.items()})

    scored = [o for tp in per_tape.values() for o in tp]

    # 30 s markout probes (tape mid at fill time + 30 s) for hosted and replay fills
    probes: dict[str, list[tuple[str, float]]] = {}
    for o in scored:
        rp = results.get((o["order_id"], PRIMARY), {})
        times = [f["t"] + 0.5 + a.clock_offset_s for f in o["fills"]] + rp.get("fill_ts", [])
        for ft in times:
            if ft + 30 <= next(t for t in tapes if t["name"] == o["tape"])["t1"]:
                probes.setdefault(o["tape"], []).append((o["token"], ft + 30))
    mids: dict = {}
    for t in tapes:
        mids.update(midpoints(t, sidecar, probes.get(t["name"], [])))

    def markout(o, px, ft):
        m = mids.get((o["token"], ft + 30))
        return None if m is None or px is None else (m - px) * 100.0  # BUY, cents/share

    # per-order table
    print("\nPER-ORDER (replay @0.5 s offset; hosted times are whole seconds)")
    print(f"{'order_id':34} {'tape':14} {'px':>5} {'shs':>6} {'life_s':>6} | {'hosted qty@px':>16} | {'replay qty@px':>16} | verdict")
    cnt = {"agree_filled": 0, "agree_unfilled": 0, "hosted_only": 0, "replay_only": 0, "size_or_px_mismatch": 0, "replay_refused": 0}
    hq = rq = 0.0
    h_filled = r_filled = 0
    slip, mko, fee_h, fee_r, matched_fee = [], [], 0.0, 0.0, 0
    sens = 0
    for o in sorted(scored, key=lambda x: x["t_place"]):
        rp = results.get((o["order_id"], PRIMARY), {})
        shares = o["size_usdc"] / o["price"]
        hqty, hpx, hfee, hfirst = hosted_totals(o, o["t_end"])
        outcomes = {bool(results.get((o["order_id"], off), {}).get("qty")) for off in OFFSETS}
        tsens = len(outcomes) > 1
        sens += tsens
        if not rp.get("placed"):
            v = "replay_refused(" + rp.get("refused", "?") + ")" + (" hosted_filled" if hqty else "")
            cnt["replay_refused"] += 1
            rqty, rpx = 0.0, None
        else:
            rqty, rpx = rp["qty"], rp["px"]
            hf, rf = hqty > 1e-9, rqty > 1e-9
            if hf and rf:
                ok = abs(rqty - hqty) <= a.qty_tol_pct / 100 * hqty and abs(rpx - hpx) * 100 <= a.px_tol_c
                v = "AGREE fill" if ok else "BOTH FILLED, size/px differ"
                cnt["agree_filled" if ok else "size_or_px_mismatch"] += 1
                slip.append(abs(rpx - hpx) * 100)
                fee_h += hfee
                fee_r += rp["fee"]
                matched_fee += 1
                # Same fill event when the replay fill lies inside the hosted whole-second stamp:
                # probe both at the replay's sub-second time (hosted has 1 s resolution).
                h_t = hfirst + 0.5 + a.clock_offset_s
                if hfirst + a.clock_offset_s <= rp["fill_ts"][0] < hfirst + 1 + a.clock_offset_s:
                    h_t = rp["fill_ts"][0]
                mh = markout(o, hpx, h_t)
                mr = markout(o, rpx, rp["fill_ts"][0])
                if mh is not None and mr is not None:
                    mko.append(abs(mh - mr))
                import os as _os
                if _os.environ.get("T1147_DEBUG"):
                    print(f"  DEBUG {o['order_id']} hosted_fill_t={hfirst:.1f} replay_fill_t={rp['fill_ts'][0]:.3f} mh={mh} mr={mr} hfee={hfee} rfee={rp['fee']}")
            elif hf:
                v = "HOSTED-ONLY fill"
                cnt["hosted_only"] += 1
            elif rf and tsens:
                # replay fill exists only at some sub-second offsets: the whole-second pod ts cannot decide it
                v = "INDETERMINATE (replay fills at some offsets only)"
                cnt["indeterminate"] = cnt.get("indeterminate", 0) + 1
            elif rf:
                v = "REPLAY-ONLY fill"
                cnt["replay_only"] += 1
            else:
                v = "agree no fill"
                cnt["agree_unfilled"] += 1
            if rp.get("gap_unknown"):
                v += " [gap_unknown]"
        if tsens:
            v += " [time-sensitive]"
        hq += hqty
        rq += rqty
        h_filled += hqty > 1e-9
        r_filled += (rqty > 1e-9) and not (tsens and hqty <= 1e-9)
        if tsens and hqty <= 1e-9 and rqty > 1e-9:
            rq -= rqty
        f = lambda q, p: f"{q:6.2f}@{p:.3f}" if q else "      none     "
        if o.get("rebased"):
            v += " [rebased to tape start]"
        print(f"{o['order_id']:34} {o['tape'][:14]:14} {o['price']:5.2f} {shares:6.2f} {o['t_end']-o['t_place']:6.0f} | {f(hqty,hpx):>16} | {f(rqty,rpx):>16} | {v}")

    n = len(scored)
    print("\nSKIPPED")
    if not skipped:
        print("  none")
    for why, ids in skipped.items():
        print(f"  {len(ids):4d}  {why}")
    print(f"\nSCORED orders: {n}   (placed in window: {len(orders)})")
    print("COUNTS", cnt, f"time-sensitive={sens}")
    print(f"FILLED ORDERS  hosted {h_filled}  replay {r_filled}")
    print(f"FILLED SHARES  hosted {hq:.4f}  replay {rq:.4f}  delta {rq-hq:+.4f}")

    # verdict cells
    cells = []
    if n:
        pp = abs(r_filled - h_filled) / n * 100
        cells.append(("filled-order rate", f"{pp:.2f} pp (h {h_filled/n*100:.1f}% r {r_filled/n*100:.1f}%)", pp <= LIM_FILLED_RATE_PP))
        if hq > 0:
            pct = abs(rq - hq) / hq * 100
            cells.append(("filled shares", f"{pct:.2f}% (limit {LIM_SHARES_PCT}%)", pct <= LIM_SHARES_PCT))
        else:
            cells.append(("filled shares", "UNMEASURED: hosted filled 0 shares" if rq == 0 else f"replay {rq:.2f} vs hosted 0", None if rq == 0 else False))
    else:
        cells += [("filled-order rate", "UNMEASURED: 0 scored orders", None), ("filled shares", "UNMEASURED", None)]
    for name, vals, lim, unit in (("slippage", slip, LIM_SLIP_C, "c/share mean |dpx|"), ("30s markout", mko, LIM_MARKOUT_C, "c/share mean |d|")):
        if vals:
            m = sum(vals) / len(vals)
            cells.append((name, f"{m:.3f} {unit} over {len(vals)} matched fills (limit {lim})", m <= lim))
        else:
            cells.append((name, "UNMEASURED: no matched fills", None))
    if matched_fee:
        d = abs(fee_h - fee_r)
        cells.append(("fees", f"|dfee| {d:.5f} USDC over {matched_fee} matched fills (h {fee_h:.5f} r {fee_r:.5f}; limit {LIM_FEES_USDC})", d <= LIM_FEES_USDC))
    else:
        cells.append(("fees", "UNMEASURED: no matched fills", None))
    print("\nLIMIT CELLS (spike.5019 screening limits)")
    for name, txt, ok in cells:
        print(f"  {'PASS' if ok else 'FAIL' if ok is False else 'n/m '}  {name}: {txt}")
    if any(ok is False for *_, ok in cells):
        verdict = "FAIL: at least one measured cell exceeds its limit"
    elif any(ok is None for *_, ok in cells):
        verdict = "INCOMPLETE: unmeasured cells cannot pass (see n/m)"
    else:
        verdict = "PASS: all five cells within limits"
    print(f"\nVERDICT {verdict}")
    print("NOTE small samples: the 1 pp rate limit needs >=100 scored orders to be resolvable; "
          f"this run scored {n}.")


if __name__ == "__main__":
    main()
