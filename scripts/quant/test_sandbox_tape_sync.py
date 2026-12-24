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
