#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
"""Unit tests for scripts/quant/sandbox_tape_sync.py (stdlib unittest, zero network)."""

from __future__ import annotations

import datetime as dt
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import sandbox_tape_sync as sync  # noqa: E402


class FakeS3Client:
    def __init__(self, pages: list[dict], blobs: dict[str, bytes] | None = None) -> None:
        self.pages = pages
        self.blobs = blobs or {}
        self.calls: list[dict] = []
        self.downloads: list[str] = []

    def list_objects_v2(self, **kwargs):
        self.calls.append(kwargs)
        token = kwargs.get("ContinuationToken")
        idx = int(token) if token is not None else 0
        return self.pages[idx]

    def download_file(self, bucket: str, key: str, dest: str) -> None:
        self.downloads.append(key)
        Path(dest).write_bytes(self.blobs.get(key, b"x"))


class TestSandboxTapeSync(unittest.TestCase):
    def test_validate_tape_env_fails_closed(self) -> None:
        with self.assertRaises(sync.TapeSyncError) as ctx:
            sync.validate_tape_env({"POLY_TAPE_S3_ENDPOINT": "https://example.invalid"})
        self.assertEqual(ctx.exception.code, "tape_credentials_missing")
        self.assertIn("POLY_TAPE_S3_READ_KEY_ID", str(ctx.exception))

    def test_list_all_objects_paginates(self) -> None:
        client = FakeS3Client(
            [
                {
                    "Contents": [{"Key": "preview/b1/data/a.parquet", "Size": 10, "LastModified": "2026-12-23T01:00:00Z"}],
                    "IsTruncated": True,
                    "NextContinuationToken": "1",
                },
                {
                    "Contents": [{"Key": "preview/b2/data/b.parquet", "Size": 20, "LastModified": "2026-12-23T02:00:00Z"}],
                    "IsTruncated": False,
                },
            ]
        )
        objs = sync.list_all_objects(client, "tape-bucket", "preview/")
        self.assertEqual(len(objs), 2)
        self.assertEqual(len(client.calls), 2)

    def test_select_roots_filters_window_and_boot(self) -> None:
        now = dt.datetime(2026, 12, 23, 12, 0, 0, tzinfo=dt.timezone.utc)
        objs = [
            {"Key": "preview/old/data/a.parquet", "Size": 100, "LastModified": "2026-12-21T00:00:00Z"},
            {"Key": "preview/new1/data/a.parquet", "Size": 200, "LastModified": "2026-12-23T10:00:00Z"},
            {"Key": "preview/new2/data/b.parquet", "Size": 300, "LastModified": "2026-12-23T11:00:00Z"},
            {"Key": "preview/new2/data/folder/", "Size": 0, "LastModified": "2026-12-23T11:05:00Z"},
            {"Key": "preview/new3/data/e.parquet", "Size": 300, "LastModified": "2026-12-23T11:00:00.500Z"},
            {"Key": "candidate-a/other/data/c.parquet", "Size": 400, "LastModified": "2026-12-23T11:30:00Z"},
            {"Key": "preview/bad..root/data/d.parquet", "Size": 50, "LastModified": "2026-12-23T11:30:00Z"},
        ]
        sel = sync.select_roots(objs, env_prefix="preview/", boot_id="", since_hours=24, max_roots=1, now=now)
        self.assertEqual([r["root"] for r in sel["selectedRoots"]], ["preview/new3"])
        self.assertEqual(sel["inWindowRoots"], 3)

        sel_boot = sync.select_roots(objs, env_prefix="preview/", boot_id="new1", since_hours=24, max_roots=10, now=now)
        self.assertEqual([r["root"] for r in sel_boot["selectedRoots"]], ["preview/new1"])

    def test_select_roots_byte_budget_prevents_count_starvation(self) -> None:
        now = dt.datetime(2026, 12, 24, 4, 0, 0, tzinfo=dt.timezone.utc)
        mib = 1024 * 1024
        objs = []
        # 15 newest tiny 1 MiB deploy roots
        for i in range(15):
            ts = (now - dt.timedelta(minutes=i)).isoformat().replace("+00:00", "Z")
            objs.append({"Key": f"preview/tiny-{i:02d}/data/a.parquet", "Size": 1 * mib, "LastModified": ts})
        # 2 large older-in-window roots (1 GiB and 600 MiB) — previously starved by [:10]
        objs.append({
            "Key": "preview/719b0c7712ee/data/big.parquet",
            "Size": 1024 * mib,
            "LastModified": (now - dt.timedelta(hours=3)).isoformat().replace("+00:00", "Z"),
        })
        objs.append({
            "Key": "preview/cd7425ab858c/data/med.parquet",
            "Size": 600 * mib,
            "LastModified": (now - dt.timedelta(hours=5)).isoformat().replace("+00:00", "Z"),
        })
        # One oversized 2 GiB root that overflows remaining budget (skipped), plus a small 10 MiB root that still fits
        objs.append({
            "Key": "preview/too-big/data/huge.parquet",
            "Size": 2048 * mib,
            "LastModified": (now - dt.timedelta(hours=6)).isoformat().replace("+00:00", "Z"),
        })
        objs.append({
            "Key": "preview/small-fits/data/s.parquet",
            "Size": 10 * mib,
            "LastModified": (now - dt.timedelta(hours=7)).isoformat().replace("+00:00", "Z"),
        })
        sel = sync.select_roots(objs, env_prefix="preview/", boot_id="", since_hours=24, max_roots=200, max_tape_mb=3072, now=now)
        selected_names = [r["root"] for r in sel["selectedRoots"]]
        self.assertEqual(len(selected_names), 18)
        self.assertIn("preview/719b0c7712ee", selected_names)
        self.assertIn("preview/cd7425ab858c", selected_names)
        self.assertIn("preview/small-fits", selected_names)
        self.assertNotIn("preview/too-big", selected_names)
        self.assertEqual(sel["skippedOverBudgetRoots"], 1)
        self.assertEqual(sel["selectedBytes"], (15 + 1024 + 600 + 10) * mib)

    def test_select_roots_oversized_single_root_fails_closed(self) -> None:
        now = dt.datetime(2026, 12, 24, 4, 0, 0, tzinfo=dt.timezone.utc)
        mib = 1024 * 1024
        objs = [{"Key": "preview/giant/data/a.parquet", "Size": 4096 * mib, "LastModified": now.isoformat().replace("+00:00", "Z")}]
        with self.assertRaises(sync.TapeSyncError) as ctx:
            sync.select_roots(objs, env_prefix="preview/", boot_id="", since_hours=24, max_roots=200, max_tape_mb=3072, now=now)
        self.assertEqual(ctx.exception.code, "tape_budget_exceeded")

        # Explicit boot_id still returns the root from select_roots so sync_selected_roots fails closed with tape_budget_exceeded
        sel = sync.select_roots(objs, env_prefix="preview/", boot_id="giant", since_hours=24, max_roots=200, max_tape_mb=3072, now=now)
        self.assertEqual([r["root"] for r in sel["selectedRoots"]], ["preview/giant"])
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(sync.TapeSyncError) as sync_err:
                sync.sync_selected_roots(FakeS3Client([]), "b", sel, Path(tmp), max_tape_mb=3072, min_free_mb=0)
            self.assertEqual(sync_err.exception.code, "tape_budget_exceeded")

        with self.assertRaises(sync.TapeSyncError):
            sync.validate_selectors("preview/", "", 24, 201, 3072)
        with self.assertRaises(sync.TapeSyncError):
            sync.validate_selectors("preview/", "", 24, 200, 0)

    def test_safe_object_relpath_blocks_traversal(self) -> None:
        with self.assertRaises(sync.TapeSyncError) as ctx:
            sync.safe_object_relpath("preview/b1/../escape.parquet", "preview/b1")
        self.assertEqual(ctx.exception.code, "invalid_object_key")

    def test_sync_enforces_tape_budget_and_disk_headroom(self) -> None:
        now = dt.datetime(2026, 12, 23, 12, 0, 0, tzinfo=dt.timezone.utc)
        objs = [{"Key": "preview/b1/data/a.parquet", "Size": 2 * 1024 * 1024, "LastModified": "2026-12-23T11:00:00Z"}]
        sel = sync.select_roots(objs, env_prefix="preview/", boot_id="", since_hours=24, max_roots=10, now=now)
        client = FakeS3Client([], {"preview/b1/data/a.parquet": b"ok"})
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(sync.TapeSyncError) as budget_err:
                sync.sync_selected_roots(client, "b", sel, Path(tmp), max_tape_mb=1, min_free_mb=0)
            self.assertEqual(budget_err.exception.code, "tape_budget_exceeded")

            with self.assertRaises(sync.TapeSyncError) as disk_err:
                sync.sync_selected_roots(
                    client,
                    "b",
                    sel,
                    Path(tmp),
                    max_tape_mb=10,
                    min_free_mb=1024,
                    free_mb_fn=lambda _p: 500,
                )
            self.assertEqual(disk_err.exception.code, "disk_headroom_low")

            res = sync.sync_selected_roots(
                client,
                "b",
                sel,
                Path(tmp),
                max_tape_mb=10,
                min_free_mb=100,
                free_mb_fn=lambda _p: 5000,
            )
            self.assertEqual(res["downloadedObjects"], 1)
            self.assertEqual(client.downloads, ["preview/b1/data/a.parquet"])

    def test_cli_returns_2_when_creds_missing(self) -> None:
        rc = sync.run_cli(["list"], env={})
        self.assertEqual(rc, 2)


if __name__ == "__main__":
    unittest.main()
