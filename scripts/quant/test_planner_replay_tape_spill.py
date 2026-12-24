#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
"""Stdlib unittest for bounded chunk-spill external merge sort in planner-replay-tape.py (bug.5334)."""

from __future__ import annotations

import importlib.util
import json
import random
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "planner-replay-tape.py"


def _load_tape_module():
    """Load planner-replay-tape.py even on hosts without numpy/pyarrow (stubbed only when absent)."""
    stubs: dict[str, types.ModuleType] = {}
    for name in ("numpy", "pyarrow", "pyarrow.parquet"):
        if name in sys.modules:
            continue
        try:
            __import__(name)
        except ModuleNotFoundError:
            mod = types.ModuleType(name)
            if name == "numpy":
                mod.ndarray = object  # type: ignore[attr-defined]
            elif name == "pyarrow":
                mod.Table = object  # type: ignore[attr-defined]
                mod.ChunkedArray = object  # type: ignore[attr-defined]
            stubs[name] = mod
    with mock.patch.dict(sys.modules, stubs):
        spec = importlib.util.spec_from_file_location("planner_replay_tape_spill_mod", SCRIPT)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod


tape = _load_tape_module()


class TestOutExternalMerge(unittest.TestCase):
    def test_small_event_uses_zero_temp_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            spill_dir = Path(tmp)
            out_path = spill_dir / "small.jsonl"
            with tape.Out(spill_dir=spill_dir, spill_rows=100, spill_bytes=1024 * 1024) as out:
                out.add(200, "trade", '{"k":"trade"}')
                out.add(100, "book", '{"k":"book"}')
                out.add(100, "gap", '{"k":"gap"}')
                self.assertEqual(out.spill_count, 0)
                self.assertEqual(list(spill_dir.glob(".out-spill-*")), [])
                out.write_to(out_path, '{"kind":"header"}\n')
            self.assertEqual(
                out_path.read_text(),
                '{"kind":"header"}\n{"k":"gap"}\n{"k":"book"}\n{"k":"trade"}\n',
            )
            self.assertEqual(list(spill_dir.glob(".out-spill-*")), [])

    def test_multi_chunk_and_multipass_are_byte_identical_to_in_memory(self) -> None:
        rng = random.Random(5334)
        kinds = ["gap", "game", "meta", "book", "trade", "change"]
        rows: list[tuple[int, str, str]] = []
        # Exercise timestamp ties, game==meta ORDER ties (arrival order), tabs, and Unicode-free JSON.
        for i in range(600):
            t = 1_800_000_000_000 + rng.randint(0, 25) * 100
            kind = kinds[rng.randint(0, len(kinds) - 1)]
            line = json.dumps({"kind": kind, "seq": i, "t": t, "note": "a\tb" if i % 17 == 0 else "ok"}, separators=(",", ":"))
            rows.append((t, kind, line))

        head = '{"kind":"header","startedAtMs":1800000000000}\n'
        expected_lines = [head] + [
            f"{line}\n"
            for _t, _k, _seq, line in sorted(
                [(t, tape.ORDER[k], seq, line) for seq, (t, k, line) in enumerate(rows)],
                key=lambda r: r[:3],
            )
        ]
        expected_bytes = "".join(expected_lines).encode("utf-8")

        for label, kwargs in (
            ("unspilled", {"spill_rows": 10_000, "spill_bytes": 10 * 1024 * 1024}),
            ("spill_rows_5_fanin_4", {"spill_rows": 5, "spill_bytes": 10 * 1024 * 1024, "max_merge_fanin": 4}),
            ("spill_bytes_300_fanin_3", {"spill_rows": 10_000, "spill_bytes": 300, "max_merge_fanin": 3}),
        ):
            with self.subTest(label=label), tempfile.TemporaryDirectory() as tmp:
                spill_dir = Path(tmp)
                out_path = spill_dir / "cap.jsonl"
                with tape.Out(spill_dir=spill_dir, **kwargs) as out:
                    out.begin_span()
                    for t, kind, line in rows:
                        out.add(t, kind, line)
                    span = out.end_span()
                    self.assertEqual(span, (min(r[0] for r in rows), max(r[0] for r in rows)))
                    self.assertEqual(out.first_t, min(r[0] for r in rows))
                    self.assertEqual(len(out), len(rows))
                    self.assertEqual(out.total_bytes, len(expected_bytes) - len(head))
                    if label != "unspilled":
                        self.assertGreater(out.spill_count, 5)
                    out.write_to(out_path, head)
                self.assertEqual(out_path.read_bytes(), expected_bytes)
                # Zero leftover temp chunk dirs/files after completion.
                self.assertEqual(list(spill_dir.glob(".out-spill-*")), [])

    def test_span_tracking_matches_per_root_min_max(self) -> None:
        with tape.Out(spill_rows=2) as out:
            out.begin_span()
            self.assertIsNone(out.end_span())
            out.add(500, "book", '{"r":1}')
            out.add(300, "trade", '{"r":1}')
            out.add(900, "change", '{"r":1}')
            self.assertEqual(out.end_span(), (300, 900))
            # Gap between roots does not pollute next root's span.
            out.add(10, "gap", '{"between":true}')
            out.begin_span()
            out.add(1200, "book", '{"r":2}')
            out.add(1100, "trade", '{"r":2}')
            self.assertEqual(out.end_span(), (1100, 1200))
            self.assertEqual(out.first_t, 10)

    def test_temp_files_and_partial_output_cleaned_on_exception(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            spill_dir = Path(tmp)
            out_path = spill_dir / "broken.jsonl"
            with self.assertRaisesRegex(RuntimeError, "boom"):
                with tape.Out(spill_dir=spill_dir, spill_rows=3) as out:
                    for i in range(10):
                        out.add(1000 - i, "book", f'{{"i":{i}}}')
                    self.assertGreater(len(list(spill_dir.glob(".out-spill-*"))), 0)
                    with mock.patch.object(tape.heapq, "merge", side_effect=RuntimeError("boom")):
                        out.write_to(out_path, '{"kind":"header"}\n')
            self.assertFalse(out_path.exists())
            self.assertEqual(list(spill_dir.glob(".out-spill-*")), [])

        with self.assertRaises(ValueError):
            with tape.Out() as out:
                out.add(100, "book", '{"bad":\n1}')

    def test_synthetic_large_event_rss_stays_bounded(self) -> None:
        """Write ~136 MiB of JSONL in a fresh subprocess with spill_bytes=4 MiB; assert RSS < 128 MiB."""
        code = f"""
import importlib.util, json, resource, sys, tempfile, types
from pathlib import Path

for name in ("numpy", "pyarrow", "pyarrow.parquet"):
    if name not in sys.modules:
        try:
            __import__(name)
        except ModuleNotFoundError:
            mod = types.ModuleType(name)
            if name == "numpy": mod.ndarray = object
            elif name == "pyarrow": mod.Table = object; mod.ChunkedArray = object
            sys.modules[name] = mod

spec = importlib.util.spec_from_file_location("tape_mod", {str(SCRIPT)!r})
tape = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tape)

payload = "x" * 1024
line_tpl = '{{"kind":"ws","i":%d,"pad":"' + payload + '"}}'
target_rows = 128 * 1024  # ~136 MiB uncompressed JSONL

with tempfile.TemporaryDirectory() as tmp:
    d = Path(tmp)
    out_path = d / "big.jsonl"
    with tape.Out(spill_dir=d, spill_rows=50_000, spill_bytes=4 * 1024 * 1024) as out:
        for i in range(target_rows):
            out.add(target_rows - i, "change", line_tpl % i)
        spills = out.spill_count
        total_bytes = out.total_bytes
        out.write_to(out_path, '{{"kind":"header"}}\\n')
    leftovers = list(d.glob(".out-spill-*"))
    out_size = out_path.stat().st_size

rss_raw = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
# macOS reports bytes; Linux reports KiB.
rss_mb = rss_raw / (1024 * 1024) if sys.platform == "darwin" else rss_raw / 1024
print(json.dumps({{"spills": spills, "totalBytes": total_bytes, "outSize": out_size, "leftovers": len(leftovers), "rssMb": round(rss_mb, 2)}}))
"""
        res = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True, check=True)
        stats = json.loads(res.stdout.strip())
        self.assertGreater(stats["spills"], 10)
        self.assertEqual(stats["leftovers"], 0)
        self.assertEqual(stats["outSize"], stats["totalBytes"] + len('{"kind":"header"}\n'))
        # 136 MiB JSONL event (which would need ~200+ MiB in-memory) stays well under 128 MiB RSS here.
        self.assertLess(stats["rssMb"], 128.0, msg=f"unexpectedly high RSS: {stats}")


if __name__ == "__main__":
    unittest.main()
