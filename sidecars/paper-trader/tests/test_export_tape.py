# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""export_tape.py slices a recorded catalog into a directory a backtest reads
(task.1791071223, G3). The store is a real recorder run on the recorded NFL tape."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pyarrow.dataset as ds
import pytest
from nautilus_trader.persistence.catalog import ParquetDataCatalog

import export_tape as ex
import recorder as rec
from tape_feed import TapeFeed
from test_recorder import at, make_recorder, make_venue, touch

ENV = "test"


@pytest.fixture()
def store(tmp_path):
    """Two flushes of the NFL tape: file one holds the first 70 s."""
    store_dir = tmp_path / "store"
    store_dir.mkdir()
    recorder = make_recorder(store_dir)
    feed, venue = make_venue(recorder)

    async def scenario():
        await recorder.start()
        await touch(feed, venue)
        feed.play_until(at(feed, 70))
        await recorder.flush()
        feed.play_until(feed.frames[-1][0])
        await recorder.stop()

    asyncio.run(scenario())
    return store_dir, feed, recorder


def ns_iso(ns: int) -> str:
    from datetime import datetime, timezone

    return datetime.fromtimestamp(ns / 1e9, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def run(store_dir: Path, out: Path, start_ns: int, end_ns: int, *extra: str) -> int:
    return ex.main(
        ["--env", ENV, "--from", ns_iso(start_ns), "--to", ns_iso(end_ns), "--out", str(out), "--uri", f"file://{store_dir}", *extra],
        environ={},
    )


def test_window_slices_whole_files_and_the_export_reads_as_a_catalog(store, tmp_path):
    store_dir, feed, recorder = store
    first, last = feed.frames[0][0], feed.frames[-1][0]
    full = tmp_path / "full"
    assert run(store_dir, full, first - 10**9, last + 10**9) == 0
    early = tmp_path / "early"
    assert run(store_dir, early, first - 10**9, first + 30 * 10**9) == 0

    boot = recorder.config.boot_id
    all_deltas = ParquetDataCatalog(str(full / boot)).order_book_deltas()
    early_deltas = ParquetDataCatalog(str(early / boot)).order_book_deltas()
    assert len(all_deltas) == feed.emitted_deltas
    assert 0 < len(early_deltas) < len(all_deltas)  # the second flush's file is out of the window
    assert len(ParquetDataCatalog(str(early / boot)).instruments()) == 2  # written at first touch, kept
    manifest = json.loads((early / "manifest.json").read_text())
    assert manifest["env"] == ENV and manifest["files"] > 0 and boot in manifest["boots"]


def test_token_filter_keeps_one_instrument_and_keeps_markers_without_a_token(store, tmp_path):
    store_dir, feed, recorder = store
    first, last = feed.frames[0][0], feed.frames[-1][0]
    token = feed.market_record["tokens"][0]["token_id"]
    other = feed.market_record["tokens"][1]["token_id"]
    out = tmp_path / "one"
    assert run(store_dir, out, first - 10**9, last + 10**9, "--tokens", token) == 0
    catalog = ParquetDataCatalog(str(out / recorder.config.boot_id))
    assert len(catalog.order_book_deltas()) > 0
    assert {str(d.instrument_id).split("-")[-1].split(".")[0] for d in catalog.order_book_deltas()} == {token}
    markers = ds.dataset(str(out / recorder.config.boot_id / "tables" / "feed_markers")).to_table().to_pylist()
    kinds = {m["kind"] for m in markers}
    assert "boot_start" in kinds and "boot_end" in kinds  # no token: never hidden
    assert all(m["token_id"] in (None, token) for m in markers)
    assert not any(m["token_id"] == other for m in markers)


def test_marker_rows_outside_the_window_are_dropped(store, tmp_path):
    store_dir, feed, recorder = store
    first = feed.frames[0][0]
    out = tmp_path / "w"
    run(store_dir, out, first - 10**9, first + 5 * 10**9)
    rows = ds.dataset(str(out / recorder.config.boot_id / "tables" / "feed_markers")).to_table().to_pylist()
    assert rows and all(r["ts_ns"] <= first + 5 * 10**9 for r in rows)
    assert "boot_end" not in {r["kind"] for r in rows}


def test_an_empty_slice_exits_3_and_a_missing_env_writes_nothing(store, tmp_path):
    store_dir, feed, _ = store
    assert run(store_dir, tmp_path / "none", ex.parse_utc("2020-01-01T00:00:00Z"), ex.parse_utc("2020-01-02T00:00:00Z")) == 3
    assert ex.main(["--env", "nope", "--from", "2026-01-01T00:00:00Z", "--to", "2026-01-02T00:00:00Z", "--out", str(tmp_path / "x"), "--uri", f"file://{store_dir}"], environ={}) == 3


def test_utc_parsing_and_credentials_only_from_the_environment(tmp_path):
    assert ex.parse_utc("2026-12-22T01:15:00Z") == 1797902100 * 10**9
    with pytest.raises(SystemExit) as err:
        ex.open_store(None, {"POLY_TAPE_S3_BUCKET": "b"})
    assert "POLY_TAPE_S3_READ_KEY_ID" in str(err.value) and "b" not in str(err.value).replace("POLY_TAPE_S3_BUCKET", "")
