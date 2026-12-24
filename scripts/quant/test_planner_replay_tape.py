# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
"""pytest for planner-replay-tape.py against a synthetic NautilusTrader-shaped catalog.

  <nautilus venv>/bin/python -I -m pytest scripts/quant/test_planner_replay_tape.py
"""

import importlib.util
import json
import re
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("tape", HERE / "planner-replay-tape.py")
tape = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tape)

COND = "0x" + "ab" * 32
TOK_A, TOK_B = "111", "222"
BASE = 1_800_000_000_000  # ms
NS = 1_000_000


def raw(x: float) -> bytes:
    return int(round(x * 1e16)).to_bytes(16, "little", signed=True)


def iid(tok: str) -> str:
    return f"{COND}-{tok}.POLYMARKET"


def write_deltas(root: Path, tok: str, rows: list[tuple]) -> None:
    """rows: (t_ms, action, side, price, size, flags)"""
    t = pa.table(
        {
            "action": pa.array([r[1] for r in rows], pa.uint8()),
            "side": pa.array([r[2] for r in rows], pa.uint8()),
            "price": pa.array([raw(r[3]) for r in rows], pa.binary(16)),
            "size": pa.array([raw(r[4]) for r in rows], pa.binary(16)),
            "order_id": pa.array([0] * len(rows), pa.uint64()),
            "flags": pa.array([r[5] for r in rows], pa.uint8()),
            "sequence": pa.array([0] * len(rows), pa.uint64()),
            "ts_event": pa.array([(BASE + r[0]) * NS for r in rows], pa.uint64()),
            "ts_init": pa.array([(BASE + r[0]) * NS for r in rows], pa.uint64()),
        }
    )
    d = root / "data" / "order_book_deltas" / iid(tok)
    d.mkdir(parents=True)
    pq.write_table(t, d / "a_b.parquet")


def build(tmp: Path) -> Path:
    root = tmp / "dev" / "boot1"
    for tok in (TOK_A, TOK_B):
        write_deltas(
            root,
            tok,
            [
                (0, 4, 0, 0.0, 0.0, 32),  # CLEAR + snapshot
                (0, 1, 1, 0.40, 100.0, 32),
                (0, 1, 2, 0.44, 80.0, 32 | 128),
                (1000, 2, 1, 0.40, 90.0, 128),  # level update -> price_change
                (2000, 3, 2, 0.44, 0.0, 128),  # delete
                (6500, 2, 1, 0.41, 50.0, 128),  # 5 s after the raw_book at 1.5 s -> a window book
            ],
        )
    trades = pa.table(
        {
            "price": pa.array([raw(0.40), raw(0.41), raw(0.42)], pa.binary(16)),
            "size": pa.array([raw(5.0), raw(6.0), raw(7.0)], pa.binary(16)),
            "aggressor_side": pa.array([1, 2, 0], pa.uint8()),
            "trade_id": pa.array(["a", "b", "c"]),
            "ts_event": pa.array([(BASE + 3000) * NS] * 3, pa.uint64()),
            "ts_init": pa.array([(BASE + 3000) * NS] * 3, pa.uint64()),
        }
    )
    d = root / "data" / "trade_tick" / iid(TOK_A)
    d.mkdir(parents=True)
    pq.write_table(trades, d / "a_b.parquet")
    for tok, outcome, tick in ((TOK_A, "Yes", "0.01"), (TOK_B, "No", "0.01")):
        info = {
            "market_slug": "nba-aaa-bbb-2026-12-21-total-200pt5",
            "game_start_time": "2026-12-21T00:00:00Z",
            "minimum_order_size": 5,
            "neg_risk": False,
            "accepting_orders": True,
            "tokens": [{"token_id": TOK_A, "outcome": "Yes"}, {"token_id": TOK_B, "outcome": "No"}],
        }
        rows = [(BASE * NS, tick), ((BASE + 4000) * NS, "0.001")]  # a tick-size change mid-tape
        t = pa.table(
            {
                "id": [iid(tok)] * 2,
                "price_increment": [r[1] for r in rows],
                "maker_fee": ["0"] * 2,
                "outcome": [outcome] * 2,
                "info": [json.dumps(info).encode()] * 2,
                "ts_init": pa.array([r[0] for r in rows], pa.uint64()),
            }
        )
        d = root / "data" / "binary_option" / iid(tok)
        d.mkdir(parents=True)
        pq.write_table(t, d / "a_b.parquet")
    markers = [
        {"ts": (BASE + 1500) * NS, "kind": "raw_book", "iid": iid(TOK_A)},
        {"ts": (BASE + 8000) * NS, "kind": "gap", "iid": iid(TOK_A), "cause": "feed"},
    ]
    (root / "markers.jsonl").write_text("\n".join(json.dumps(m) for m in markers))
    return root


def convert(tmp_path: Path) -> list[dict]:
    build(tmp_path)
    out = tmp_path / "out"
    tape.convert(str(tmp_path / "dev"), out, offline=True, refresh=False, gamma_cache=None)
    files = list(out.glob("*.jsonl"))
    assert [f.name for f in files] == ["nba-aaa-bbb-2026-12-21.jsonl"]  # grouped by the slug's event
    return [json.loads(line) for line in files[0].read_text().splitlines()]


def frames(lines: list[dict], event_type: str, tok: str) -> list[dict]:
    return [
        f
        for ln in lines
        if ln["kind"] == "ws"
        for f in ([ln["frame"]] if isinstance(ln["frame"], dict) else ln["frame"])
        if f["event_type"] == event_type and (f.get("asset_id") == tok or event_type == "price_change")
    ]


def test_capture_shape_and_book_rules(tmp_path: Path) -> None:
    lines = convert(tmp_path)
    head = lines[0]
    assert head["kind"] == "header" and head["event"]["slug"] == "nba-aaa-bbb-2026-12-21"
    assert head["markets"] == [
        {"conditionId": COND, "slug": "nba-aaa-bbb-2026-12-21-total-200pt5", "tokenIds": [TOK_A, TOK_B], "outcomes": ["Yes", "No"]}
    ]
    assert any("APPROXIMATED" in a for a in head["approximations"])
    books = frames(lines, "book", TOK_A)
    # snapshot at 0, raw_book at 1.5 s, window book at 6.5 s
    assert [b["timestamp"] - BASE for b in books][:3] == [0, 1500, 6500]
    assert books[0]["bids"] == [{"price": 0.4, "size": 100.0}] and books[0]["asks"] == [{"price": 0.44, "size": 80.0}]
    assert books[1]["bids"] == [{"price": 0.4, "size": 90.0}] and books[1]["asks"] == [{"price": 0.44, "size": 80.0}]
    assert books[2]["bids"] == [{"price": 0.4, "size": 90.0}, {"price": 0.41, "size": 50.0}] and books[2]["asks"] == []
    changes = [c for f in frames(lines, "price_change", "") for c in f["price_changes"] if c["asset_id"] == TOK_A]
    assert [(c["side"], c["price"], c["size"]) for c in changes] == [("BUY", 0.4, 90.0), ("SELL", 0.44, 0.0)]


def test_trades_gap_game_and_meta(tmp_path: Path) -> None:
    lines = convert(tmp_path)
    trades = frames(lines, "last_trade_price", TOK_A)
    assert [(t["side"], t["price"], t["size"]) for t in trades] == [("BUY", 0.4, 5.0), ("SELL", 0.41, 6.0)]  # no-aggressor dropped
    gaps = [ln for ln in lines if ln["kind"] == "gap"]
    assert [g["fromMs"] - BASE for g in gaps] == [8000]
    metas = [ln for ln in lines if ln["kind"] == "metadata"]
    assert [m["body"]["minimum_tick_size"] for m in metas][:2] == [0.01, 0.001]  # the mid-tape tick change
    assert metas[0]["body"]["minimum_order_size"] == 5 and metas[0]["body"]["maker_base_fee"] == 0
    games = [ln for ln in lines if ln["kind"] == "game"]
    body = games[0]["body"][0]
    assert body["events"]["live"] is True and body["events"]["period"] is None and body["closed"] is False
    assert body["events"]["startTime"] == "2026-12-21T00:00:00.000Z"
    # every game line is parseable by parseCaptureLine's start rule and heartbeats stay inside the 60 s staleness window
    stamps = [g["recvMs"] for g in games]
    assert max(b - a for a, b in zip(stamps, stamps[1:])) <= 60_000


def test_book_window_matches_replay_lib() -> None:
    lib = (HERE / "planner-replay-lib.ts").read_text()
    m = re.search(r"export const BOOK_WINDOW_MS = ([\d_]+);", lib)
    assert m and int(m.group(1).replace("_", "")) == tape.BOOK_WINDOW_MS


def test_fixed_point_decode_and_game_spec() -> None:
    arr = pa.array([raw(0.47), raw(1257.73)], pa.binary(16))
    assert [round(x, 6) for x in tape.decode128(arr).tolist()] == [0.47, 1257.73]
    g = tape.game_spec(
        {"gameStartTime": "2026-12-22 00:00:00+00", "closed": True, "closedTime": "2026-12-22 03:00:00+00", "outcomePrices": '["1","0"]'},
        {},
        None,
    )
    assert g["start"] == 1_797_897_600_000 and g["end"] == g["start"] + 3 * 3600_000 and g["prices"] == [1.0, 0.0]
    after = json.loads(tape.game_line(g["end"], "c", g))["body"][0]
    assert after["events"]["ended"] is True and after["closed"] is True and after["outcomePrices"] == "[1.0, 0.0]"


def write_trades(root: Path, tok: str, name: str, rows: list[tuple]) -> None:
    """rows: (t_ms, aggressor, price, size)"""
    t = pa.table(
        {
            "price": pa.array([raw(r[2]) for r in rows], pa.binary(16)),
            "size": pa.array([raw(r[3]) for r in rows], pa.binary(16)),
            "aggressor_side": pa.array([r[1] for r in rows], pa.uint8()),
            "trade_id": pa.array([f"t{r[0]}" for r in rows]),
            "ts_event": pa.array([(BASE + r[0]) * NS for r in rows], pa.uint64()),
            "ts_init": pa.array([(BASE + r[0]) * NS for r in rows], pa.uint64()),
        }
    )
    d = root / "data" / "trade_tick" / iid(tok)
    d.mkdir(parents=True, exist_ok=True)
    pq.write_table(t, d / name)


def test_two_overlapping_roots_are_clipped_to_their_active_windows(tmp_path: Path) -> None:
    boot1 = build(tmp_path)  # active 0..4000 ms: boot2's first data is at 4000
    write_trades(boot1, TOK_A, "c_d.parquet", [(5000, 1, 0.43, 9.0)])  # boot1 still recorded this print
    boot2 = tmp_path / "dev" / "boot2"
    for tok in (TOK_A, TOK_B):
        write_deltas(
            boot2,
            tok,
            [
                (4000, 4, 0, 0.0, 0.0, 32),
                (4000, 1, 1, 0.42, 70.0, 32),
                (4000, 1, 2, 0.46, 60.0, 32 | 128),
                (7000, 2, 1, 0.42, 65.0, 128),
            ],
        )
    write_trades(boot2, TOK_A, "a_b.parquet", [(5000, 1, 0.43, 9.0), (7000, 2, 0.42, 3.0)])
    out = tmp_path / "out"
    tape.convert(str(tmp_path / "dev"), out, offline=True, refresh=False, gamma_cache=None)
    (cap,) = out.glob("*.jsonl")
    lines = [json.loads(line) for line in cap.read_text().splitlines()]
    trades = frames(lines, "last_trade_price", TOK_A)
    # boot1 up to its handover, boot2 after it: the print at 5000 appears once, not twice
    assert [(t["timestamp"] - BASE, t["price"]) for t in trades] == [(3000, 0.4), (3000, 0.41), (5000, 0.43), (7000, 0.42)]
    books = frames(lines, "book", TOK_A)
    assert [b["timestamp"] - BASE for b in books if b["timestamp"] - BASE >= 4000][:1] == [4000]
    assert all(b["timestamp"] - BASE < 4000 or b["bids"][0]["price"] == 0.42 for b in books if b["timestamp"] - BASE >= 4000 and b["bids"])
    gaps = [ln for ln in lines if ln["kind"] == "gap"]
    assert gaps and all(g["toMs"] >= g["fromMs"] for g in gaps)
    assert [(g["fromMs"] - BASE, g["toMs"] - BASE) for g in gaps] == [(3000, 4000)]  # the boot change; boot1's 8 s gap is outside its window


def test_gamma_lookup_retries_a_closed_market_with_closed_true(monkeypatch) -> None:
    import io

    cond = "0xabc"
    seen: list[str] = []

    def fake_urlopen(req, timeout=20):  # noqa: ANN001
        url = req.full_url
        seen.append(url)
        rows = [{"conditionId": cond, "slug": "s", "closed": True, "events": []}] if "closed=true" in url else []
        return io.BytesIO(json.dumps(rows).encode())

    monkeypatch.setattr(tape.urllib.request, "urlopen", fake_urlopen)
    got = tape._fetch_gamma(cond)
    assert got is not None and got["closed"] is True
    assert len(seen) == 2 and "closed" not in seen[0] and "closed=true" in seen[1] and "limit=5" in seen[1]

    monkeypatch.setattr(tape.urllib.request, "urlopen", lambda req, timeout=20: io.BytesIO(b"[]"))
    assert tape._fetch_gamma(cond) is None


def load_root(tmp_path: Path):
    build(tmp_path)
    ((fs, path),) = tape.find_roots(str(tmp_path / "dev"))
    root = tape.Root(fs, path)
    root.load()
    return root


def test_loading_a_root_reads_only_ts_init_and_the_series_come_on_demand(tmp_path: Path, monkeypatch) -> None:
    build(tmp_path)
    reads: list[tuple[str, object]] = []
    real = tape.read_table

    def spy(fs, path, columns=None):
        reads.append((path, columns))
        return real(fs, path, columns)

    monkeypatch.setattr(tape, "read_table", spy)
    ((fs, path),) = tape.find_roots(str(tmp_path / "dev"))
    root = tape.Root(fs, path)
    root.load()
    book_reads = [c for p, c in reads if "/order_book_deltas/" in p or "/trade_tick/" in p]
    assert book_reads and all(c == ["ts_init"] for c in book_reads)  # no row of either series was held
    assert set(root.deltas) == {TOK_A, TOK_B} and set(root.trades) == {TOK_A}
    assert TOK_A in root.deltas and "999" not in root.deltas and TOK_B not in root.trades
    assert (root.first_ns, root.last_ns) == (BASE * NS, (BASE + 6500) * NS)
    reads.clear()
    assert "999" not in root.deltas and TOK_A in root.deltas  # a membership test reads nothing
    assert reads == []
    d = root.deltas[TOK_A]  # now the whole table
    assert len(d["ts"]) == 6 and [c for _, c in reads] == [None]
    assert root.deltas.get("999", {}) == {}


def test_a_clipped_root_gives_the_arrays_an_up_front_cut_gave(tmp_path: Path) -> None:
    root = load_root(tmp_path)
    lo, hi = (BASE + 1000) * NS, (BASE + 6500) * NS  # deltas straddle both edges, trades sit inside
    clipped = tape.clip(root, lo, hi)
    d = root.deltas[TOK_A]
    m = (d["ts"] >= lo) & (d["ts"] < hi)
    got = clipped.deltas[TOK_A]
    assert list(got["ts"]) == list(d["ts"][m]) and list(got["price"]) == list(d["price"][m])
    assert 0 < len(got["ts"]) < len(d["ts"])
    assert set(clipped.deltas) == {TOK_A, TOK_B} and set(clipped.trades) == {TOK_A}
    assert len(clipped.trades[TOK_A]["ts"]) == 3  # all inside: returned as is
    assert len(tape.clip(root, (BASE - 1) * NS, (BASE + 7000) * NS).deltas[TOK_A]["ts"]) == 6
    # straddles both edges but has no row inside: absent, like an empty cut
    gap = tape.clip(root, (BASE + 2500) * NS, (BASE + 6000) * NS)
    assert TOK_A not in gap.deltas and set(gap.deltas) == set() and set(gap.trades) == {TOK_A}
    # wholly outside
    none = tape.clip(root, (BASE + 20000) * NS, (BASE + 30000) * NS)
    assert set(none.deltas) == set() and set(none.trades) == set() and len(none.deltas) == 0


# --- disk bound (task.1791071242): captures wait for the replay to delete earlier ones ---


def fill(out: Path, name: str, size: int) -> Path:
    out.mkdir(parents=True, exist_ok=True)
    f = out / name
    f.write_bytes(b"x" * size)
    return f


def test_wait_for_room_returns_at_once_when_unbounded_empty_or_fitting(tmp_path: Path) -> None:
    out = tmp_path / "caps"
    slept: list[float] = []
    assert tape.wait_for_room(out if out.exists() else tmp_path, 10**9, 0, sleep=slept.append) == 0  # no limit
    fill(out, "a.jsonl", 40)
    assert tape.wait_for_room(out, 50, 100, sleep=slept.append) == 40  # 40 + 50 <= 100
    assert slept == []


def test_wait_for_room_holds_until_the_replay_deletes_a_capture(tmp_path: Path) -> None:
    out = tmp_path / "caps"
    a, b = fill(out, "a.jsonl", 60), fill(out, "b.jsonl", 30)
    slept: list[float] = []

    def consume(seconds: float) -> None:
        slept.append(seconds)
        (a if a.exists() else b).unlink()  # the replay deletes the oldest finished capture

    # 90 pending + 50 > 100: waits for a, then 30 + 50 <= 100
    assert tape.wait_for_room(out, 50, 100, sleep=consume) == 30
    assert len(slept) == 1


def test_a_lone_capture_larger_than_the_limit_goes_through_when_nothing_is_pending(tmp_path: Path) -> None:
    out = tmp_path / "caps"
    out.mkdir()
    (out / "half.jsonl.part").write_bytes(b"x" * 500)  # an unfinished write is not pending
    assert tape.wait_for_room(out, 10_000, 100, sleep=lambda s: (_ for _ in ()).throw(AssertionError("waited"))) == 0


def test_wait_for_room_gives_up_when_nothing_is_ever_deleted(tmp_path: Path) -> None:
    out = tmp_path / "caps"
    fill(out, "a.jsonl", 90)
    now = [0.0]

    def tick(seconds: float) -> None:
        now[0] += seconds

    try:
        tape.wait_for_room(out, 50, 100, sleep=tick, clock=lambda: now[0], max_wait_s=2)
    except SystemExit as e:
        assert "deleted no capture" in str(e)
    else:
        raise AssertionError("expected the wait to give up")


def test_convert_waits_for_room_per_capture_and_leaves_only_whole_files(tmp_path: Path, monkeypatch) -> None:
    build(tmp_path)
    out = tmp_path / "out"
    asked: list[tuple[int, int]] = []
    monkeypatch.setattr(tape, "wait_for_room", lambda d, size, limit, **kw: asked.append((size, limit)) or 0)
    report = tape.convert(str(tmp_path / "dev"), out, offline=True, refresh=False, gamma_cache=None, max_pending_bytes=777)
    (cap,) = out.glob("*.jsonl")
    assert list(out.glob("*.part")) == []  # renamed whole
    assert asked == [(cap.stat().st_size, 777)]  # the size asked for is the size written
    assert report["peakPendingBytes"] == cap.stat().st_size


def test_main_streaming_writes_done_even_when_the_conversion_fails(tmp_path: Path, monkeypatch) -> None:
    out = tmp_path / "caps"
    out.mkdir()
    (out / tape.DONE_FILE).write_text("")  # a stale sentinel from an earlier run
    seen: list[bool] = []

    def boom(*a, **k):
        seen.append((out / tape.DONE_FILE).exists())
        raise RuntimeError("tape unreadable")

    monkeypatch.setattr(tape, "convert", boom)
    try:
        tape.main(["--tape", str(tmp_path), "--out", str(out), "--max-pending-mb", "1"])
    except RuntimeError:
        pass
    assert seen == [False]  # the stale one is gone before the conversion starts
    assert (out / tape.DONE_FILE).exists()  # and the consumer is released at the end


def test_main_writes_no_sentinel_when_not_streaming(tmp_path: Path, monkeypatch) -> None:
    out = tmp_path / "caps"
    monkeypatch.setattr(tape, "convert", lambda *a, **k: {"events": {}, "gammaMissing": [], "peakPendingBytes": 0})
    assert tape.main(["--tape", str(tmp_path), "--out", str(out)]) == 0
    assert not (out / tape.DONE_FILE).exists()
