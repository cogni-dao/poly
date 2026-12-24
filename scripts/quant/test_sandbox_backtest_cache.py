#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
"""Unit tests for scripts/quant/sandbox_backtest_cache.py (stdlib unittest, zero network)."""

from __future__ import annotations

import gzip
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import sandbox_backtest_cache as cache  # noqa: E402


class TestParityMarkers(unittest.TestCase):
    def test_plan_record_and_invalidation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            parity_dir = Path(tmp) / "parity"
            roots = [
                {"bootId": "boot-a", "path": "/tape/preview/boot-a", "manifestDigest": "d-a1"},
                {"bootId": "boot-b", "path": "/tape/preview/boot-b", "manifestDigest": "d-b1"},
            ]

            # Initial miss -> both boots run.
            p1 = cache.plan_parity(
                roots,
                parity_dir,
                nautilus_version="1.231.0",
                replay_tape_sha256="sha-r1",
                skip_parity=False,
                force_parity=False,
            )
            self.assertEqual(p1["status"], "ran_miss")
            self.assertEqual(len(p1["bootsToRun"]), 2)
            self.assertEqual(p1["cacheHits"], 0)

            # Record markers: boot-b is faulted so ONLY boot-a gets a marker.
            written = cache.record_parity_markers(
                p1["bootsToRun"],
                parity_dir,
                nautilus_version="1.231.0",
                replay_tape_sha256="sha-r1",
                report={"orders": 10, "agree": 10, "tape": {"read_error_count": 0}, "faults": [{"boot": "boot-b"}]},
                parity_exit=0,
            )
            self.assertEqual(written, 1)
            self.assertTrue((parity_dir / "boot-a.ok").is_file())
            self.assertFalse((parity_dir / "boot-b.ok").is_file())

            # Re-plan -> boot-a hits, boot-b runs (ran_partial).
            p2 = cache.plan_parity(
                roots,
                parity_dir,
                nautilus_version="1.231.0",
                replay_tape_sha256="sha-r1",
                skip_parity=False,
                force_parity=False,
            )
            self.assertEqual(p2["status"], "ran_partial")
            self.assertEqual(p2["cacheHits"], 1)
            self.assertEqual([r["bootId"] for r in p2["bootsToRun"]], ["boot-b"])

            # Non-zero exit or read_error_count > 0 never writes markers.
            self.assertEqual(
                cache.record_parity_markers(
                    p2["bootsToRun"],
                    parity_dir,
                    nautilus_version="1.231.0",
                    replay_tape_sha256="sha-r1",
                    report={"orders": 1, "agree": 1, "tape": {"read_error_count": 0}, "faults": []},
                    parity_exit=1,
                ),
                0,
            )
            self.assertEqual(
                cache.record_parity_markers(
                    p2["bootsToRun"],
                    parity_dir,
                    nautilus_version="1.231.0",
                    replay_tape_sha256="sha-r1",
                    report={"orders": 1, "agree": 1, "tape": {"read_error_count": 2}, "faults": []},
                    parity_exit=0,
                ),
                0,
            )

            # Clean record for boot-b -> next plan skips both (skipped_cached).
            self.assertEqual(
                cache.record_parity_markers(
                    p2["bootsToRun"],
                    parity_dir,
                    nautilus_version="1.231.0",
                    replay_tape_sha256="sha-r1",
                    report={"orders": 5, "agree": 5, "tape": {"read_error_count": 0}, "faults": []},
                    parity_exit=0,
                ),
                1,
            )
            p3 = cache.plan_parity(
                roots,
                parity_dir,
                nautilus_version="1.231.0",
                replay_tape_sha256="sha-r1",
                skip_parity=False,
                force_parity=False,
            )
            self.assertEqual(p3["status"], "skipped_cached")
            self.assertEqual(p3["cacheHits"], 2)
            self.assertEqual(p3["bootsToRun"], [])

            # Invalidated by nautilus_version, replay_tape sha256, or manifestDigest.
            for nv, sha, digest in (
                ("1.232.0", "sha-r1", "d-a1"),
                ("1.231.0", "sha-r2", "d-a1"),
                ("1.231.0", "sha-r1", "d-a2"),
            ):
                inv = cache.plan_parity(
                    [{"bootId": "boot-a", "path": "/tape/preview/boot-a", "manifestDigest": digest}],
                    parity_dir,
                    nautilus_version=nv,
                    replay_tape_sha256=sha,
                    skip_parity=False,
                    force_parity=False,
                )
                self.assertEqual(inv["status"], "ran_miss")
                self.assertEqual(inv["cacheHits"], 0)

            # forceParity bypasses matching markers.
            forced = cache.plan_parity(
                roots,
                parity_dir,
                nautilus_version="1.231.0",
                replay_tape_sha256="sha-r1",
                skip_parity=False,
                force_parity=True,
            )
            self.assertEqual(forced["status"], "ran_forced")
            self.assertEqual(len(forced["bootsToRun"]), 2)

            # skipParity always skips even without markers.
            skipped = cache.plan_parity(
                roots,
                parity_dir,
                nautilus_version="9.9.9",
                replay_tape_sha256="sha-x",
                skip_parity=True,
                force_parity=False,
            )
            self.assertEqual(skipped["status"], "skipped_requested")
            self.assertEqual(skipped["bootsToRun"], [])

            # Mutual exclusion fails closed.
            with self.assertRaises(cache.CacheError) as ctx:
                cache.plan_parity(
                    roots,
                    parity_dir,
                    nautilus_version="1.231.0",
                    replay_tape_sha256="sha-r1",
                    skip_parity=True,
                    force_parity=True,
                )
            self.assertEqual(ctx.exception.code, "invalid_request")

            # Faulted boot longer than 17 chars matches replay_tape.py's [:24] truncation (no false .ok marker).
            long_boot = "boot-long-identifier-1234567890"
            trunc = f"replay-{long_boot}"[:24].removeprefix("replay-")
            self.assertEqual(
                cache.record_parity_markers(
                    [{"bootId": long_boot, "path": f"/tape/preview/{long_boot}", "manifestDigest": "d-long"}],
                    parity_dir,
                    nautilus_version="1.231.0",
                    replay_tape_sha256="sha-r1",
                    report={"orders": 1, "agree": 1, "tape": {"read_error_count": 0}, "faults": [{"boot": trunc}]},
                    parity_exit=0,
                ),
                0,
            )
            self.assertFalse((parity_dir / f"{long_boot}.ok").exists())

            # Missing/null/bool read_error_count and nautilus_version="unknown" fail closed.
            for bad_report in (
                {"orders": 1, "agree": 1, "tape": {}, "faults": []},
                {"orders": 1, "agree": 1, "tape": {"read_error_count": None}, "faults": []},
                {"orders": 1, "agree": 1, "tape": {"read_error_count": False}, "faults": []},
            ):
                self.assertEqual(
                    cache.record_parity_markers(
                        [{"bootId": "boot-bad-rc", "path": "/p", "manifestDigest": "d"}],
                        parity_dir,
                        nautilus_version="1.231.0",
                        replay_tape_sha256="sha-r1",
                        report=bad_report,
                        parity_exit=0,
                    ),
                    0,
                )
            self.assertEqual(
                cache.record_parity_markers(
                    [{"bootId": "boot-unk", "path": "/p", "manifestDigest": "d"}],
                    parity_dir,
                    nautilus_version="unknown",
                    replay_tape_sha256="sha-r1",
                    report={"orders": 1, "agree": 1, "tape": {"read_error_count": 0}, "faults": []},
                    parity_exit=0,
                ),
                0,
            )
            self.assertFalse(
                cache.check_parity_marker(
                    parity_dir,
                    boot_id="boot-a",
                    nautilus_version="unknown",
                    replay_tape_sha256="sha-r1",
                    manifest_digest="d-a1",
                )
            )
            with self.assertRaises(cache.CacheError):
                cache.validate_boot_id(".")


class TestCaptureCache(unittest.TestCase):
    def test_stage_commit_lookup_invalidation_and_waves(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cap_dir = root / "captures"
            raw_dir = root / "raw"
            stage_dir = root / "stage"
            raw_dir.mkdir()
            (raw_dir / "evt-1.jsonl").write_text('{"kind":"header","eventSlug":"evt-1"}\n')
            (raw_dir / "evt-2.jsonl").write_text('{"kind":"header","eventSlug":"evt-2"}\n')

            files = cache.stage_capture_wave(raw_dir, stage_dir)
            self.assertEqual(len(files), 2)
            # Raw .jsonl files deleted immediately after gzip staging.
            self.assertEqual(list(raw_dir.glob("*.jsonl")), [])
            self.assertTrue((stage_dir / "evt-1.jsonl.gz").is_file())

            # Miss before commit.
            self.assertIsNone(
                cache.lookup_capture_cache(
                    cap_dir,
                    boot_id="boot-1",
                    converter_sha256="conv-1",
                    manifest_digest="dig-1",
                )
            )

            committed = cache.commit_capture_cache(
                cap_dir,
                stage_dir,
                boot_id="boot-1",
                converter_sha256="conv-1",
                manifest_digest="dig-1",
                files=files,
                max_cache_mb=10,
                now=100.0,
            )
            self.assertTrue(committed["cached"])
            self.assertFalse(stage_dir.exists())

            # Hit with matching key.
            hit = cache.lookup_capture_cache(
                cap_dir,
                boot_id="boot-1",
                converter_sha256="conv-1",
                manifest_digest="dig-1",
                now=200.0,
            )
            self.assertIsNotNone(hit)
            assert hit is not None
            self.assertTrue(hit["hit"])
            meta = json.loads((Path(hit["dir"]) / cache.META_FILE).read_text())
            self.assertEqual(meta["lastUsedAt"], 200.0)

            # Invalidation on converter sha or manifest digest change.
            self.assertIsNone(
                cache.lookup_capture_cache(cap_dir, boot_id="boot-1", converter_sha256="conv-2", manifest_digest="dig-1")
            )
            self.assertIsNone(
                cache.lookup_capture_cache(cap_dir, boot_id="boot-1", converter_sha256="conv-1", manifest_digest="dig-2")
            )

            # Materialize replay wave preserves content and prefixes bootId.
            waves = cache.plan_replay_waves([hit], wave_mb=1)
            self.assertEqual(len(waves), 1)
            out_dir = root / "mat"
            raw_bytes = cache.materialize_wave(waves[0], out_dir)
            self.assertGreater(raw_bytes, 0)
            self.assertEqual(
                (out_dir / "boot-1__evt-1.jsonl").read_text(),
                '{"kind":"header","eventSlug":"evt-1"}\n',
            )

    def test_evict_incomplete_lru_and_oversized_uncached(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cap_dir = root / "captures"
            mib = 1024 * 1024

            # Incomplete entry lacking .meta.json (SIGKILL leftover) is purged.
            incomplete = cap_dir / "boot-bad" / ("0" * 64)
            incomplete.mkdir(parents=True)
            (incomplete / "partial.jsonl.gz").write_bytes(b"junk")

            # Two complete entries of ~800 KiB each (1 fits under 1 MiB incl. meta + gz, 2 exceed 1 MiB).
            entry_bytes = 800 * 1024
            for boot_id, ts in (("boot-old", 10.0), ("boot-new", 20.0)):
                entry_dir = cap_dir / boot_id / cache.capture_key(boot_id=boot_id, converter_sha256="c", manifest_digest="d")
                entry_dir.mkdir(parents=True)
                with gzip.open(entry_dir / "e.jsonl.gz", "wb") as gz:
                    gz.write(b"x" * 100)
                (entry_dir / "pad.bin").write_bytes(b"p" * entry_bytes)
                (entry_dir / cache.META_FILE).write_text(
                    json.dumps(
                        {
                            "bootId": boot_id,
                            "key": entry_dir.name,
                            "bytes": entry_bytes,
                            "files": [{"name": "e.jsonl.gz", "rawBytes": 100, "gzBytes": entry_bytes}],
                            "lastUsedAt": ts,
                        }
                    )
                )

            ev = cache.evict_lru_capture_cache(cap_dir, max_cache_mb=1)
            self.assertEqual(ev["evictedEntries"], 2)  # incomplete + boot-old
            self.assertFalse((cap_dir / "boot-bad").exists())
            self.assertFalse((cap_dir / "boot-old").exists())
            self.assertTrue((cap_dir / "boot-new").exists())

            # Oversized single boot stays uncached in staging directory.
            big_stage = root / "big-stage"
            big_stage.mkdir()
            (big_stage / "huge.jsonl.gz").write_bytes(b"h")
            res = cache.commit_capture_cache(
                cap_dir,
                big_stage,
                boot_id="boot-huge",
                converter_sha256="c",
                manifest_digest="d",
                files=[{"name": "huge.jsonl.gz", "rawBytes": 10 * mib, "gzBytes": 3 * mib}],
                max_cache_mb=1,
            )
            self.assertFalse(res["cached"])
            self.assertEqual(res["dir"], str(big_stage))
            self.assertTrue(big_stage.exists())

            # Empty capture boot stays uncached and lookup ignores empty meta files.
            empty_stage = root / "empty-stage"
            empty_stage.mkdir()
            empty_res = cache.commit_capture_cache(
                cap_dir,
                empty_stage,
                boot_id="boot-empty",
                converter_sha256="c",
                manifest_digest="d",
                files=[],
                max_cache_mb=10,
            )
            self.assertFalse(empty_res["cached"])
            self.assertIsNone(
                cache.lookup_capture_cache(cap_dir, boot_id="boot-empty", converter_sha256="c", manifest_digest="d")
            )

            # Dot-dot capture filenames fail closed during staging.
            dotdot_raw = root / "dotdot-raw"
            dotdot_raw.mkdir()
            (dotdot_raw / "bad..slug.jsonl").write_text("{}\n")
            with self.assertRaises(cache.CacheError) as stage_err:
                cache.stage_capture_wave(dotdot_raw, root / "dotdot-stage")
            self.assertEqual(stage_err.exception.code, "invalid_object_key")


if __name__ == "__main__":
    unittest.main()
