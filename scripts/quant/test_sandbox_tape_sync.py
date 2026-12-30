#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
"""Unit tests for scripts/quant/sandbox_tape_sync.py (stdlib unittest, zero network)."""

from __future__ import annotations

import datetime as dt
import json
import sys
import tempfile
import threading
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

    def download_file(self, bucket: str, key: str, dest: str, Config=None) -> None:
        if Config is not None and getattr(Config, "max_concurrency", 1) != 1:
            raise AssertionError(f"expected max_concurrency=1, got {Config.max_concurrency}")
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

    def test_cli_list_scopes_prefix_to_boot_id(self) -> None:
        env = {
            "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
            "POLY_TAPE_S3_BUCKET": "tape-bucket",
            "POLY_TAPE_S3_READ_KEY_ID": "key",
            "POLY_TAPE_S3_READ_SECRET": "secret",
        }
        client_boot = FakeS3Client(
            [
                {
                    "Contents": [{"Key": "preview/b1/data/a.parquet", "Size": 10, "LastModified": "2026-12-23T01:00:00Z"}],
                    "IsTruncated": False,
                }
            ]
        )
        rc_boot = sync.run_cli(
            ["list", "--env-prefix", "preview/", "--boot-id", "b1", "--since-hours", "0"],
            env=env,
            client_factory=lambda _cfg: client_boot,
        )
        self.assertEqual(rc_boot, 0)
        self.assertEqual(client_boot.calls[0]["Prefix"], "preview/b1/")

        client_all = FakeS3Client([{"Contents": [], "IsTruncated": False}])
        rc_all = sync.run_cli(
            ["list", "--env-prefix", "preview/", "--since-hours", "0"],
            env=env,
            client_factory=lambda _cfg: client_all,
        )
        self.assertEqual(rc_all, 0)
        self.assertEqual(client_all.calls[0]["Prefix"], "preview/")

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
        with self.assertRaises(sync.TapeSyncError):
            sync.validate_selectors("./", "", 24, 200, 3072)
        with self.assertRaises(sync.TapeSyncError):
            sync.validate_selectors("preview/", ".", 24, 200, 3072)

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

    def test_sync_reuses_matching_etag_redownloads_mismatch_and_cleans_part(self) -> None:
        now = dt.datetime(2026, 12, 24, 4, 0, 0, tzinfo=dt.timezone.utc)
        objs_v1 = [
            {"Key": "preview/b1/data/a.parquet", "Size": 4, "ETag": '"etag-v1"', "LastModified": "2026-12-24T03:00:00Z"},
            {"Key": "preview/b1/data/b.parquet", "Size": 4, "ETag": '"etag-b1"', "LastModified": "2026-12-24T03:00:00Z"},
        ]
        sel_v1 = sync.select_roots(objs_v1, env_prefix="preview/", boot_id="b1", since_hours=24, now=now)
        client = FakeS3Client([], {"preview/b1/data/a.parquet": b"aaa1", "preview/b1/data/b.parquet": b"bbb1"})
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp)
            # First sync downloads both objects and records manifestDigest.
            r1 = sync.sync_selected_roots(client, "b", sel_v1, cache, max_cache_mb=100, min_free_mb=0, now_fn=lambda: 100.0)
            self.assertEqual(r1["downloadedObjects"], 2)
            self.assertEqual(r1["reusedObjects"], 0)
            digest_v1 = r1["roots"][0]["manifestDigest"]
            self.assertEqual(r1["roots"][0]["bootId"], "b1")
            self.assertEqual(Path(r1["roots"][0]["path"]), cache / "preview" / "b1")

            # Drop a stray .part file left by SIGKILL and re-sync same ETags -> full reuse, .part cleaned.
            part_file = cache / "preview" / "b1" / "data" / ".a.parquet.part"
            part_file.write_bytes(b"partial")
            client.downloads.clear()
            r2 = sync.sync_selected_roots(client, "b", sel_v1, cache, max_cache_mb=100, min_free_mb=0, now_fn=lambda: 200.0)
            self.assertEqual(r2["downloadedObjects"], 0)
            self.assertEqual(r2["reusedObjects"], 2)
            self.assertEqual(r2["reusedBytes"], 8)
            self.assertEqual(client.downloads, [])
            self.assertFalse(part_file.exists())
            self.assertEqual(r2["roots"][0]["manifestDigest"], digest_v1)

            # Change ETag of a.parquet (same size!) -> re-downloads only a.parquet and invalidates manifestDigest.
            objs_v2 = [
                {"Key": "preview/b1/data/a.parquet", "Size": 4, "ETag": '"etag-v2"', "LastModified": "2026-12-24T03:00:00Z"},
                {"Key": "preview/b1/data/b.parquet", "Size": 4, "ETag": '"etag-b1"', "LastModified": "2026-12-24T03:00:00Z"},
            ]
            sel_v2 = sync.select_roots(objs_v2, env_prefix="preview/", boot_id="b1", since_hours=24, now=now)
            client.blobs["preview/b1/data/a.parquet"] = b"aaa2"
            client.downloads.clear()
            r3 = sync.sync_selected_roots(client, "b", sel_v2, cache, max_cache_mb=100, min_free_mb=0, now_fn=lambda: 300.0)
            self.assertEqual(client.downloads, ["preview/b1/data/a.parquet"])
            self.assertEqual(r3["downloadedObjects"], 1)
            self.assertEqual(r3["reusedObjects"], 1)
            self.assertNotEqual(r3["roots"][0]["manifestDigest"], digest_v1)
            self.assertEqual((cache / "preview" / "b1" / "data" / "a.parquet").read_bytes(), b"aaa2")

    def test_tape_cache_lru_eviction_and_low_disk_reclaim(self) -> None:
        now = dt.datetime(2026, 12, 24, 4, 0, 0, tzinfo=dt.timezone.utc)
        mib = 1024 * 1024
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp)
            # Seed three 900 KiB cached boots (fits 2 under 2 MiB incl. meta, 3 exceeds 2 MiB) with old (10), mid (20), new (30).
            for name, ts in (("old", 10.0), ("mid", 20.0), ("new", 30.0)):
                root_dir = cache / "preview" / name / "data"
                root_dir.mkdir(parents=True)
                (root_dir / "x.parquet").write_bytes(b"z" * (900 * 1024))
                sync._write_cache_meta(cache / "preview" / name, {"lastUsedAt": ts, "etagByRel": {}})

            # Cap at 2 MiB while protecting "old" -> must evict "mid" (next oldest), keep "old" and "new".
            res = sync.evict_lru_tape_cache(cache, max_cache_mb=2, protected_roots={"preview/old"})
            self.assertEqual(res["evictedRoots"], 1)
            self.assertTrue((cache / "preview" / "old").exists())
            self.assertFalse((cache / "preview" / "mid").exists())
            self.assertTrue((cache / "preview" / "new").exists())

            # Low-disk emergency reclaim evicts non-protected cached boots before failing.
            objs = [{"Key": "preview/incoming/data/a.parquet", "Size": mib, "ETag": '"e1"', "LastModified": "2026-12-24T03:00:00Z"}]
            sel = sync.select_roots(objs, env_prefix="preview/", boot_id="incoming", since_hours=24, now=now)
            client = FakeS3Client([], {"preview/incoming/data/a.parquet": b"ok"})
            free_calls = {"n": 0}

            def fake_free(_p: Path) -> int:
                free_calls["n"] += 1
                # First check too low -> triggers emergency eviction of old/new; second check recovers!
                return 500 if free_calls["n"] == 1 else 2000

            r = sync.sync_selected_roots(client, "b", sel, cache, max_cache_mb=10, min_free_mb=1024, free_mb_fn=fake_free)
            self.assertEqual(r["downloadedObjects"], 1)
            self.assertGreaterEqual(r["evictedRoots"], 2)
            self.assertFalse((cache / "preview" / "old").exists())
            self.assertFalse((cache / "preview" / "new").exists())
            self.assertTrue((cache / "preview" / "incoming").exists())

    def test_download_object_with_retry_handles_r2_throttling_and_cleans_tmp(self) -> None:
        class ThrottledError(Exception):
            def __init__(self, code: str, status: int, msg: str = "") -> None:
                super().__init__(msg or code)
                self.response = {"Error": {"Code": code}, "ResponseMetadata": {"HTTPStatusCode": status}}

        class FlakyClient:
            def __init__(self, outcomes: list[Exception | bytes]) -> None:
                self.outcomes = outcomes
                self.calls = 0
                self.dest_existed_on_entry: list[bool] = []
                self.seen_configs: list[object] = []

            def download_file(self, _bucket: str, _key: str, dest: str, Config=None) -> None:
                idx = self.calls
                self.calls += 1
                self.dest_existed_on_entry.append(Path(dest).exists())
                self.seen_configs.append(Config)
                outcome = self.outcomes[idx]
                if isinstance(outcome, Exception):
                    # Leave behind partial bytes to verify cleanup between attempts.
                    Path(dest).write_bytes(b"partial")
                    raise outcome
                Path(dest).write_bytes(outcome)

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp) / ".a.parquet.part"
            sleeps: list[float] = []
            sentinel_cfg = object()
            client = FlakyClient([
                ThrottledError("ServiceUnavailable", 503, "Reduce your rate of simultaneous reads on the same object"),
                ThrottledError("SlowDown", 503),
                b"ok-bytes",
            ])
            sync.download_object_with_retry(
                client,
                "b",
                "k",
                tmp_path,
                max_attempts=5,
                base_delay_s=0.5,
                sleep_fn=sleeps.append,
                jitter_fn=lambda: 1.0,
                transfer_config=sentinel_cfg,
            )
            self.assertEqual(client.calls, 3)
            self.assertEqual(client.dest_existed_on_entry, [False, False, False])
            self.assertEqual(client.seen_configs, [sentinel_cfg, sentinel_cfg, sentinel_cfg])
            self.assertEqual(tmp_path.read_bytes(), b"ok-bytes")
            self.assertEqual(sleeps, [0.5, 1.0])

            # Exhaustion raises and leaves no partial tmp file.
            tmp_fail = Path(tmp) / ".b.parquet.part"
            always_fail = FlakyClient([ThrottledError("ServiceUnavailable", 503)] * 4)
            with self.assertRaises(ThrottledError):
                sync.download_object_with_retry(
                    always_fail, "b", "k", tmp_fail, max_attempts=3, sleep_fn=lambda _s: None, jitter_fn=lambda: 0.0
                )
            self.assertEqual(always_fail.calls, 3)
            self.assertFalse(tmp_fail.exists())

            # Non-retryable 404 fails immediately without sleeping.
            no_retry_sleeps: list[float] = []
            not_found = FlakyClient([ThrottledError("NoSuchKey", 404)])
            with self.assertRaises(ThrottledError):
                sync.download_object_with_retry(
                    not_found, "b", "k", tmp_fail, max_attempts=5, sleep_fn=no_retry_sleeps.append
                )
            self.assertEqual(not_found.calls, 1)
            self.assertEqual(no_retry_sleeps, [])
            self.assertFalse(tmp_fail.exists())

    def test_cli_returns_2_when_creds_missing(self) -> None:
        rc = sync.run_cli(["list"], env={})
        self.assertEqual(rc, 2)

    def test_sync_downloads_concurrently_and_preserves_determinism(self) -> None:
        now = dt.datetime(2026, 12, 24, 4, 0, 0, tzinfo=dt.timezone.utc)
        names = ("d.parquet", "b.parquet", "a.parquet", "c.parquet")
        objs = [
            {
                "Key": f"preview/b1/data/{name}",
                "Size": 4,
                "ETag": f'"etag-{name}"',
                "LastModified": "2026-12-24T03:00:00Z",
            }
            for name in names
        ]
        blobs = {f"preview/b1/data/{name}": name[:4].encode("ascii") for name in names}
        sel = sync.select_roots(objs, env_prefix="preview/", boot_id="b1", since_hours=24, now=now)

        barrier = threading.Barrier(len(names), timeout=5.0)
        lock = threading.Lock()
        active = {"cur": 0, "peak": 0}
        seen_configs: list[object] = []

        class ConcurrentClient:
            def download_file(self, _bucket: str, key: str, dest: str, Config=None) -> None:
                if Config is not None and getattr(Config, "max_concurrency", 1) != 1:
                    raise AssertionError(f"expected max_concurrency=1, got {Config.max_concurrency}")
                with lock:
                    seen_configs.append(Config)
                    active["cur"] += 1
                    active["peak"] = max(active["peak"], active["cur"])
                try:
                    # Deadlocks if downloads do not overlap across 4 worker threads.
                    barrier.wait()
                    Path(dest).write_bytes(blobs[key])
                finally:
                    with lock:
                        active["cur"] -= 1

        seq_client = FakeS3Client([], blobs)
        with tempfile.TemporaryDirectory() as tmp_par, tempfile.TemporaryDirectory() as tmp_seq:
            par_res = sync.sync_selected_roots(
                ConcurrentClient(), "b", sel, Path(tmp_par), max_workers=4, min_free_mb=0, now_fn=lambda: 500.0
            )
            seq_res = sync.sync_selected_roots(
                seq_client, "b", sel, Path(tmp_seq), max_workers=1, min_free_mb=0, now_fn=lambda: 500.0
            )

            self.assertEqual(active["peak"], len(names))
            self.assertEqual(len(seen_configs), len(names))
            for field in ("downloadedObjects", "downloadedBytes", "reusedObjects", "reusedBytes", "selectedBytes", "selectedObjects"):
                self.assertEqual(par_res[field], seq_res[field])
            par_meta_raw = (Path(tmp_par) / "preview" / "b1" / sync.CACHE_META_FILE).read_text()
            seq_meta_raw = (Path(tmp_seq) / "preview" / "b1" / sync.CACHE_META_FILE).read_text()
            self.assertEqual(par_meta_raw, seq_meta_raw)
            par_meta = json.loads(par_meta_raw)
            self.assertEqual(list(par_meta["etagByRel"].keys()), sorted(par_meta["etagByRel"].keys()))
            for name in names:
                self.assertEqual((Path(tmp_par) / "preview" / "b1" / "data" / name).read_bytes(), blobs[f"preview/b1/data/{name}"])

    def test_sync_dedupes_identical_keys_and_rejects_conflicting_duplicates(self) -> None:
        now = dt.datetime(2026, 12, 24, 4, 0, 0, tzinfo=dt.timezone.utc)
        objs_dup = [
            {"Key": "preview/b1/data/a.parquet", "Size": 4, "ETag": '"e1"', "LastModified": "2026-12-24T03:00:00Z"},
            {"Key": "preview/b1/data/a.parquet", "Size": 4, "ETag": '"e1"', "LastModified": "2026-12-24T03:00:00Z"},
        ]
        sel_dup = sync.select_roots(objs_dup, env_prefix="preview/", boot_id="b1", since_hours=24, now=now)
        client = FakeS3Client([], {"preview/b1/data/a.parquet": b"same"})
        with tempfile.TemporaryDirectory() as tmp:
            res = sync.sync_selected_roots(client, "b", sel_dup, Path(tmp), max_workers=4, min_free_mb=0)
            self.assertEqual(client.downloads, ["preview/b1/data/a.parquet"])
            self.assertEqual(res["downloadedObjects"], 1)
            self.assertEqual(res["downloadedBytes"], 4)

        objs_conflict = [
            {"Key": "preview/b1/data/a.parquet", "Size": 4, "ETag": '"e1"', "LastModified": "2026-12-24T03:00:00Z"},
            {"Key": "preview/b1/data/a.parquet", "Size": 4, "ETag": '"e2"', "LastModified": "2026-12-24T03:00:00Z"},
        ]
        sel_conflict = sync.select_roots(objs_conflict, env_prefix="preview/", boot_id="b1", since_hours=24, now=now)
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(sync.TapeSyncError) as ctx:
                sync.sync_selected_roots(FakeS3Client([]), "b", sel_conflict, Path(tmp), max_workers=4, min_free_mb=0)
            self.assertEqual(ctx.exception.code, "invalid_object_key")

    def test_sync_failure_cleans_parts_and_does_not_write_partial_cache_meta(self) -> None:
        now = dt.datetime(2026, 12, 24, 4, 0, 0, tzinfo=dt.timezone.utc)
        objs = [
            {"Key": f"preview/b1/data/f{i}.parquet", "Size": 4, "ETag": f'"e{i}"', "LastModified": "2026-12-24T03:00:00Z"}
            for i in range(6)
        ]
        sel = sync.select_roots(objs, env_prefix="preview/", boot_id="b1", since_hours=24, now=now)

        class NotFoundError(Exception):
            def __init__(self) -> None:
                super().__init__("NoSuchKey")
                self.response = {"Error": {"Code": "NoSuchKey"}, "ResponseMetadata": {"HTTPStatusCode": 404}}

        started_gate = threading.Barrier(2, timeout=5.0)

        class FailingClient:
            def download_file(self, _bucket: str, key: str, dest: str, Config=None) -> None:
                if key.endswith("f0.parquet"):
                    started_gate.wait()
                    Path(dest).write_bytes(b"pa")
                    raise NotFoundError()
                if key.endswith("f1.parquet"):
                    Path(dest).write_bytes(b"part-in-flight")
                    started_gate.wait()
                    Path(dest).write_bytes(b"ok11")
                    return
                Path(dest).write_bytes(b"okxx")

        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp)
            root_dir = cache / "preview" / "b1"
            with self.assertRaises(NotFoundError):
                sync.sync_selected_roots(FailingClient(), "b", sel, cache, max_workers=2, min_free_mb=0)
            self.assertEqual(list(root_dir.rglob("*.part")), [])
            self.assertFalse((root_dir / sync.CACHE_META_FILE).exists())

            # Existing valid metadata must remain untouched when a later sync fails.
            sentinel_meta = '{"etagByRel":{"data/f0.parquet":"old"},"lastUsedAt":1,"version":1}'
            (root_dir / sync.CACHE_META_FILE).write_text(sentinel_meta)
            with self.assertRaises(NotFoundError):
                sync.sync_selected_roots(FailingClient(), "b", sel, cache, max_workers=2, min_free_mb=0)
            self.assertEqual(list(root_dir.rglob("*.part")), [])
            self.assertEqual((root_dir / sync.CACHE_META_FILE).read_text(), sentinel_meta)

    def test_sync_disk_headroom_checks_total_missing_bytes_before_downloading(self) -> None:
        now = dt.datetime(2026, 12, 24, 4, 0, 0, tzinfo=dt.timezone.utc)
        # Four 600 KiB objects = 2.34 MiB -> rounds up to 3 MiB total, while each object alone rounds to 1 MiB.
        objs = [
            {"Key": f"preview/b1/data/f{i}.parquet", "Size": 600 * 1024, "ETag": f'"e{i}"', "LastModified": "2026-12-24T03:00:00Z"}
            for i in range(4)
        ]
        sel = sync.select_roots(objs, env_prefix="preview/", boot_id="b1", since_hours=24, now=now)
        client = FakeS3Client([], {obj["Key"]: b"x" * (600 * 1024) for obj in objs})
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(sync.TapeSyncError) as ctx:
                sync.sync_selected_roots(
                    client,
                    "b",
                    sel,
                    Path(tmp),
                    max_workers=4,
                    min_free_mb=100,
                    free_mb_fn=lambda _p: 102,
                )
            self.assertEqual(ctx.exception.code, "disk_headroom_low")
            self.assertEqual(client.downloads, [])
            self.assertFalse((Path(tmp) / "preview" / "b1").exists())

    def test_invalid_max_workers_fails_closed(self) -> None:
        now = dt.datetime(2026, 12, 24, 4, 0, 0, tzinfo=dt.timezone.utc)
        objs = [{"Key": "preview/b1/data/a.parquet", "Size": 4, "ETag": '"e1"', "LastModified": "2026-12-24T03:00:00Z"}]
        sel = sync.select_roots(objs, env_prefix="preview/", boot_id="b1", since_hours=24, now=now)
        cfg = {
            "POLY_TAPE_S3_ENDPOINT": "https://r2.invalid",
            "POLY_TAPE_S3_READ_KEY_ID": "k",
            "POLY_TAPE_S3_READ_SECRET": "s",
        }
        with tempfile.TemporaryDirectory() as tmp:
            for bad in (0, -1, 65, True, False):
                with self.assertRaises(sync.TapeSyncError) as v_err:
                    sync.validate_max_workers(bad)  # type: ignore[arg-type]
                self.assertEqual(v_err.exception.code, "invalid_request")
                with self.assertRaises(sync.TapeSyncError) as s_err:
                    sync.sync_selected_roots(FakeS3Client([]), "b", sel, Path(tmp), max_workers=bad, min_free_mb=0)  # type: ignore[arg-type]
                self.assertEqual(s_err.exception.code, "invalid_request")
                with self.assertRaises(sync.TapeSyncError) as c_err:
                    sync.make_s3_client(cfg, max_workers=bad)  # type: ignore[arg-type]
                self.assertEqual(c_err.exception.code, "invalid_request")

    def test_make_s3_client_uses_bounded_standard_retries(self) -> None:
        import sys
        import types

        captured: dict[str, object] = {}
        fake_boto3 = types.ModuleType("boto3")
        fake_botocore = types.ModuleType("botocore")
        fake_botocore_config = types.ModuleType("botocore.config")

        def fake_config(**kwargs):
            captured["config"] = kwargs
            return kwargs

        def fake_client(service, **kwargs):
            captured["service"] = service
            captured["client"] = kwargs
            return object()

        fake_boto3.client = fake_client  # type: ignore[attr-defined]
        fake_botocore_config.Config = fake_config  # type: ignore[attr-defined]
        orig = {k: sys.modules.get(k) for k in ("boto3", "botocore", "botocore.config")}
        try:
            sys.modules["boto3"] = fake_boto3
            sys.modules["botocore"] = fake_botocore
            sys.modules["botocore.config"] = fake_botocore_config
            cfg = {
                "POLY_TAPE_S3_ENDPOINT": "https://r2.invalid",
                "POLY_TAPE_S3_READ_KEY_ID": "k",
                "POLY_TAPE_S3_READ_SECRET": "s",
            }
            sync.make_s3_client(cfg)
            default_cfg = dict(captured["config"])  # type: ignore[arg-type]
            sync.make_s3_client(cfg, max_workers=64)
            max_cfg = dict(captured["config"])  # type: ignore[arg-type]
        finally:
            for k, v in orig.items():
                if v is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = v

        self.assertEqual(captured["service"], "s3")
        self.assertEqual(default_cfg["retries"], {"max_attempts": 2, "mode": "standard"})
        self.assertEqual(default_cfg["max_pool_connections"], max(32, sync.DEFAULT_MAX_WORKERS + 8))
        self.assertEqual(max_cfg["max_pool_connections"], 72)

    def test_protected_root_survives_lru_and_emergency_eviction(self) -> None:
        now = dt.datetime(2026, 12, 24, 4, 0, 0, tzinfo=dt.timezone.utc)
        objs_a = [{"Key": "preview/b1/data/a.parquet", "Size": 600 * 1024, "ETag": '"ea"', "LastModified": "2026-12-24T02:00:00Z"}]
        objs_b = [{"Key": "preview/b2/data/b.parquet", "Size": 600 * 1024, "ETag": '"eb"', "LastModified": "2026-12-24T03:00:00Z"}]
        objs_stale = [{"Key": "preview/stale/data/s.parquet", "Size": 600 * 1024, "ETag": '"es"', "LastModified": "2026-12-24T01:00:00Z"}]
        sel_a = sync.select_roots(objs_a, env_prefix="preview/", boot_id="b1", since_hours=24, now=now)
        sel_b = sync.select_roots(objs_b, env_prefix="preview/", boot_id="b2", since_hours=24, now=now)
        sel_stale = sync.select_roots(objs_stale, env_prefix="preview/", boot_id="stale", since_hours=24, now=now)
        payloads = {
            "preview/b1/data/a.parquet": b"a" * (600 * 1024),
            "preview/b2/data/b.parquet": b"b" * (600 * 1024),
            "preview/stale/data/s.parquet": b"s" * (600 * 1024),
        }
        client = FakeS3Client([], payloads)
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp)
            sync.sync_selected_roots(client, "b", sel_stale, out_dir, min_free_mb=0, now_fn=lambda: 100.0)
            sync.sync_selected_roots(client, "b", sel_a, out_dir, min_free_mb=0, now_fn=lambda: 200.0)
            self.assertTrue((out_dir / "preview" / "b1").is_dir())
            self.assertTrue((out_dir / "preview" / "stale").is_dir())

            # Force emergency eviction (free_mb - needed_mb < min_free_mb): stale is evicted, b1 is protected!
            calls = {"n": 0}
            def fake_free(_p: Path) -> int:
                calls["n"] += 1
                return 50 if calls["n"] == 1 else 200

            sync.sync_selected_roots(
                client,
                "b",
                sel_b,
                out_dir,
                max_cache_mb=1,
                min_free_mb=100,
                protected_roots=("preview/b1", str(out_dir / "preview" / "b1")),
                free_mb_fn=fake_free,
                now_fn=lambda: 300.0,
            )
            self.assertFalse((out_dir / "preview" / "stale").exists())
            self.assertTrue((out_dir / "preview" / "b1").is_dir())
            self.assertTrue((out_dir / "preview" / "b2").is_dir())

            # Invalid protected root escaping out_dir or malformed fails closed.
            for bad in ("../escape", "onlyone", "/tmp/outside/root"):
                with self.assertRaises(sync.TapeSyncError) as err:
                    sync.normalize_protected_root(bad, out_dir)
                self.assertEqual(err.exception.code, "invalid_request")

    def test_download_object_uses_get_object_stream_closes_body_and_retries_truncation(self) -> None:
        class FakeBody:
            def __init__(self, chunks: list[bytes], raise_exc: Exception | None = None) -> None:
                self._chunks = chunks
                self._raise_exc = raise_exc
                self.closed = False

            def iter_chunks(self, chunk_size: int = 65536):
                for ch in self._chunks:
                    yield ch
                if self._raise_exc is not None:
                    raise self._raise_exc

            def close(self) -> None:
                self.closed = True

        class IncompleteReadError(Exception):
            pass

        class ClientError404(Exception):
            def __init__(self, msg: str) -> None:
                super().__init__(msg)
                self.response = {
                    "Error": {"Code": "NoSuchKey"},
                    "ResponseMetadata": {"HTTPStatusCode": 404},
                }

        bodies: list[FakeBody] = []

        class GetObjectClient:
            def __init__(self) -> None:
                self.get_calls = 0
                self.download_calls = 0

            def get_object(self, Bucket: str, Key: str) -> dict:  # noqa: N803
                self.get_calls += 1
                if self.get_calls == 1:
                    body = FakeBody([b"ab"])  # truncated: expected 5 bytes
                elif self.get_calls == 2:
                    body = FakeBody(
                        [b"abc"],
                        raise_exc=IncompleteReadError("3 read, but total bytes expected is 5."),
                    )
                elif self.get_calls == 3:
                    body = FakeBody([b"abc"], raise_exc=ConnectionResetError("reset"))
                else:
                    body = FakeBody([b"abc", b"de"])
                bodies.append(body)
                return {"Body": body}

            def download_file(self, *_args, **_kwargs) -> None:
                self.download_calls += 1
                raise AssertionError("download_file should not be called when get_object exists")

        client = GetObjectClient()
        sleeps: list[float] = []
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp) / ".a.parquet.part"
            sync.download_object_with_retry(
                client,
                "tape-bucket",
                "preview/b1/data/a.parquet",
                tmp_path,
                expected_size=5,
                max_attempts=5,
                base_delay_s=0.1,
                sleep_fn=sleeps.append,
                jitter_fn=lambda: 0.0,
            )
            self.assertEqual(client.get_calls, 4)
            self.assertEqual(client.download_calls, 0)
            self.assertTrue(all(b.closed for b in bodies))
            self.assertEqual(tmp_path.read_bytes(), b"abcde")
            self.assertEqual(len(sleeps), 3)

            # Non-retryable HTTP 404 must fail immediately even if message echoes a retry token.
            class MissingClient:
                def __init__(self) -> None:
                    self.calls = 0

                def get_object(self, **_kwargs) -> dict:
                    self.calls += 1
                    raise ClientError404("NoSuchKey: preview/SlowDown/missing.parquet")

            missing_client = MissingClient()
            missing_path = Path(tmp) / ".missing.parquet.part"
            with self.assertRaises(ClientError404):
                sync.download_object_with_retry(
                    missing_client,
                    "tape-bucket",
                    "preview/SlowDown/missing.parquet",
                    missing_path,
                    expected_size=5,
                    max_attempts=3,
                    sleep_fn=lambda _s: None,
                )
            self.assertEqual(missing_client.calls, 1)
            self.assertFalse(missing_path.exists())

            # Truncation exhausting max_attempts deletes .part and raises OSError.
            always_short = FakeBody([b"x"])

            class ShortClient:
                def get_object(self, **_kwargs) -> dict:
                    return {"Body": always_short}

            fail_path = Path(tmp) / ".b.parquet.part"
            with self.assertRaises(OSError):
                sync.download_object_with_retry(
                    ShortClient(),
                    "tape-bucket",
                    "k",
                    fail_path,
                    expected_size=10,
                    max_attempts=2,
                    sleep_fn=lambda _s: None,
                )
            self.assertFalse(fail_path.exists())
            self.assertTrue(always_short.closed)

    def test_list_env_objects_fans_out_common_prefixes_and_falls_back_flat(self) -> None:
        barrier = threading.Barrier(2, timeout=5.0)
        lock = threading.Lock()
        calls: list[dict] = []

        class DelimitedClient:
            def list_objects_v2(self, **kwargs):
                with lock:
                    calls.append(kwargs)
                if kwargs.get("Delimiter") == "/":
                    return {
                        "CommonPrefixes": [{"Prefix": "preview/b2/"}, {"Prefix": "preview/b1/"}],
                        "IsTruncated": False,
                    }
                prefix = kwargs["Prefix"]
                # Deadlocks if per-boot listings do not run concurrently.
                barrier.wait()
                return {
                    "Contents": [
                        {
                            "Key": f"{prefix}data/a.parquet",
                            "Size": 10,
                            "LastModified": "2026-12-23T01:00:00Z",
                        }
                    ],
                    "IsTruncated": False,
                }

        objs = sync.list_env_objects(DelimitedClient(), "tape-bucket", "preview/", max_workers=4)
        self.assertEqual(
            [o["Key"] for o in objs],
            ["preview/b1/data/a.parquet", "preview/b2/data/a.parquet"],
        )
        self.assertEqual(len(calls), 3)

        flat_client = FakeS3Client(
            [
                {
                    "Contents": [
                        {
                            "Key": "preview/flat/data/x.parquet",
                            "Size": 7,
                            "LastModified": "2026-12-23T01:00:00Z",
                        }
                    ],
                    "IsTruncated": False,
                }
            ]
        )
        flat_objs = sync.list_env_objects(flat_client, "tape-bucket", "preview/", max_workers=4)
        self.assertEqual([o["Key"] for o in flat_objs], ["preview/flat/data/x.parquet"])
        self.assertEqual(len(flat_client.calls), 1)
        self.assertEqual(flat_client.calls[0].get("Delimiter"), "/")

    def test_cli_max_workers_accepts_valid_and_rejects_out_of_range(self) -> None:
        env = {
            "POLY_TAPE_S3_ENDPOINT": "https://example.invalid",
            "POLY_TAPE_S3_BUCKET": "tape-bucket",
            "POLY_TAPE_S3_READ_KEY_ID": "key",
            "POLY_TAPE_S3_READ_SECRET": "secret",
        }
        client = FakeS3Client([{"Contents": [], "IsTruncated": False}])
        rc_ok = sync.run_cli(
            ["list", "--env-prefix", "preview/", "--since-hours", "0", "--max-workers", "32"],
            env=env,
            client_factory=lambda _cfg: client,
        )
        self.assertEqual(rc_ok, 0)
        rc_bad = sync.run_cli(
            ["list", "--env-prefix", "preview/", "--since-hours", "0", "--max-workers", "65"],
            env=env,
            client_factory=lambda _cfg: client,
        )
        self.assertEqual(rc_bad, 1)

    def test_sync_selected_roots_returns_skipped_over_budget_roots(self) -> None:
        now = dt.datetime(2026, 12, 24, 4, 0, 0, tzinfo=dt.timezone.utc)
        mib = 1024 * 1024
        objs = [
            {"Key": "preview/b1/data/a.parquet", "Size": 1 * mib, "LastModified": now.isoformat().replace("+00:00", "Z")},
            {
                "Key": "preview/too-big/data/h.parquet",
                "Size": 5 * mib,
                "LastModified": (now - dt.timedelta(minutes=5)).isoformat().replace("+00:00", "Z"),
            },
        ]
        sel = sync.select_roots(objs, env_prefix="preview/", boot_id="", since_hours=24, max_roots=10, max_tape_mb=2, now=now)
        self.assertEqual(sel["skippedOverBudgetRoots"], 1)
        client = FakeS3Client([], blobs={"preview/b1/data/a.parquet": b"abc"})
        with tempfile.TemporaryDirectory() as tmp:
            out = sync.sync_selected_roots(
                client,
                "tape-bucket",
                sel,
                Path(tmp),
                max_tape_mb=2,
                max_cache_mb=64,
                min_free_mb=0,
                free_mb_fn=lambda _p: 4096,
            )
            self.assertEqual(out["skippedOverBudgetRoots"], 1)


if __name__ == "__main__":
    unittest.main()
