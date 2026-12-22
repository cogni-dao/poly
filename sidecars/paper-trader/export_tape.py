# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

"""
Export one slice of the market tape to a directory (task.1791071223, G3).

A later workflow job uploads that directory as an artifact; a backtest reads
each `<out>/<bootId>/` as a NautilusTrader `ParquetDataCatalog` root. Nothing
here writes to the store.

  python export_tape.py --env preview --from 2026-12-21T23:00:00Z \
      --to 2026-12-22T03:00:00Z [--tokens id1,id2 | --tokens-file f] --out DIR

Store: `--uri file:///dir` (tests, local) or, by default, the bucket named in
`POLY_TAPE_S3_ENDPOINT`, `POLY_TAPE_S3_BUCKET`, `POLY_TAPE_S3_READ_KEY_ID`,
`POLY_TAPE_S3_READ_SECRET`. Credentials come from the environment only, never
argv, and are never logged or written.

Slice rules, per boot under `<env>/`:
- `data/<class>/<instrument>/<start>_<end>.parquet`: copied whole when its time
  range meets the window, for the listed tokens (all when none are listed).
  A file is never cut, so the replay's own time query trims it.
- Instruments (`binary_option`): copied for each instrument that has data in
  the slice, whatever their write time (written once, at first touch).
- `tables/{feed_markers,paper_commands,paper_fills}`: rows inside the window
  and on the listed tokens; rows with no token (reconnect, boot start, boot end,
  gap lists) are kept, so a gap in the window is never hidden.
- `manifest.json` lists what was written. Exit 0 with data, 3 with none.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime, timezone
from typing import Any, Mapping, Optional

INSTRUMENT_DIR = "binary_option"
# (table, time column, token column, instrument column)
TABLES = {
    "feed_markers": ("ts_ns", "token_id", "instrument_id"),
    "paper_commands": ("received_ns", "token_id", None),
    "paper_fills": ("ts_ns", None, "instrument_id"),
}


def parse_utc(text: str) -> int:
    """`2026-12-22T01:15:00Z` (or with `+00:00`) to epoch nanoseconds."""
    value = text.strip().replace("Z", "+00:00")
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return int(parsed.timestamp()) * 1_000_000_000 + parsed.microsecond * 1_000


def open_store(uri: Optional[str], environ: Mapping[str, str]) -> tuple[Any, str]:
    """`(filesystem, root path)` for the tape store."""
    import fsspec

    if uri:
        scheme, _, rest = uri.partition("://")
        if scheme == "file":
            return fsspec.filesystem("file"), "/" + rest.lstrip("/").rstrip("/")
        raise SystemExit("export_tape: --uri accepts file:// only; the bucket comes from POLY_TAPE_S3_*")
    keys = ("POLY_TAPE_S3_ENDPOINT", "POLY_TAPE_S3_BUCKET", "POLY_TAPE_S3_READ_KEY_ID", "POLY_TAPE_S3_READ_SECRET")
    missing = [k for k in keys if not (environ.get(k) or "").strip()]
    if missing:
        raise SystemExit("export_tape: missing " + ", ".join(missing))
    fs = fsspec.filesystem(
        "s3",
        key=environ["POLY_TAPE_S3_READ_KEY_ID"].strip(),
        secret=environ["POLY_TAPE_S3_READ_SECRET"].strip(),
        client_kwargs={"endpoint_url": environ["POLY_TAPE_S3_ENDPOINT"].strip()},
    )
    return fs, environ["POLY_TAPE_S3_BUCKET"].strip()


def file_interval(path: str) -> Optional[tuple[int, int]]:
    from nautilus_trader.persistence.catalog.parquet import _parse_filename_timestamps

    return _parse_filename_timestamps(path.rsplit("/", 1)[-1])


def export_tape(
    fs: Any,
    root: str,
    *,
    env: str,
    start_ns: int,
    end_ns: int,
    tokens: frozenset[str],
    out: str,
) -> dict[str, Any]:
    import pyarrow as pa
    import pyarrow.parquet as pq

    env_root = f"{root}/{env}"
    manifest: dict[str, Any] = {
        "env": env,
        "from_ns": start_ns,
        "to_ns": end_ns,
        "tokens": sorted(tokens),
        "boots": {},
    }
    if not fs.exists(env_root):
        return {**manifest, "files": 0, "bytes": 0, "rows": {}}
    total_files = total_bytes = 0
    total_rows = {name: 0 for name in TABLES}
    for boot_path in sorted(p for p in fs.ls(env_root, detail=False) if fs.isdir(p)):
        boot = boot_path.rstrip("/").rsplit("/", 1)[-1]
        data_files: list[tuple[str, str]] = []  # (store path, relative path)
        instrument_files: dict[str, list[tuple[str, str]]] = {}
        has_data: set[str] = set()
        for path in sorted(fs.find(f"{boot_path}/data")):
            if not path.endswith(".parquet"):
                continue
            parts = path.split("/")
            cls, instrument = parts[-3], parts[-2]
            if tokens and not any(t in instrument for t in tokens):
                continue
            rel = f"data/{cls}/{instrument}/{parts[-1]}"
            if cls == INSTRUMENT_DIR:
                instrument_files.setdefault(instrument, []).append((path, rel))
                continue
            span = file_interval(path)
            if span is None or span[1] < start_ns or span[0] > end_ns:
                continue
            data_files.append((path, rel))
            has_data.add(instrument)
        for instrument in sorted(has_data):
            data_files += instrument_files.get(instrument, [])
        written = nbytes = 0
        for path, rel in data_files:
            dest = f"{out}/{boot}/{rel}"
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with fs.open(path, "rb") as src, open(dest, "wb") as dst:
                while chunk := src.read(1 << 20):
                    dst.write(chunk)
            written += 1
            nbytes += os.path.getsize(dest)
        rows: dict[str, int] = {}
        for name, (time_col, token_col, instrument_col) in TABLES.items():
            rows[name] = 0
            table_dir = f"{boot_path}/tables/{name}"
            if not fs.exists(table_dir):
                continue
            for path in sorted(fs.find(table_dir)):
                if not path.endswith(".parquet"):
                    continue
                with fs.open(path, "rb") as f:
                    table = pq.read_table(f)
                keep = [
                    _row_in_slice(row, time_col, token_col, instrument_col, start_ns, end_ns, tokens)
                    for row in table.to_pylist()
                ]
                if not any(keep):
                    continue
                table = table.filter(pa.array(keep))
                dest = f"{out}/{boot}/tables/{name}/{path.rsplit('/', 1)[-1]}"
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                pq.write_table(table, dest)
                rows[name] += table.num_rows
                written += 1
                nbytes += os.path.getsize(dest)
        if written:
            manifest["boots"][boot] = {"files": written, "bytes": nbytes, "rows": rows}
            total_files += written
            total_bytes += nbytes
            for name, n in rows.items():
                total_rows[name] += n
    manifest.update({"files": total_files, "bytes": total_bytes, "rows": total_rows})
    os.makedirs(out, exist_ok=True)
    with open(f"{out}/manifest.json", "w") as f:
        json.dump(manifest, f, indent=2, sort_keys=True)
    return manifest


def _row_in_slice(
    row: dict[str, Any],
    time_col: str,
    token_col: Optional[str],
    instrument_col: Optional[str],
    start_ns: int,
    end_ns: int,
    tokens: frozenset[str],
) -> bool:
    ts = row.get(time_col)
    if ts is None or not (start_ns <= ts <= end_ns):
        return False
    if not tokens:
        return True
    token = row.get(token_col) if token_col else None
    instrument = row.get(instrument_col) if instrument_col else None
    if token is None and instrument is None:
        return True  # reconnect, boot markers, gap lists: never hidden
    if token is not None and token in tokens:
        return True
    return instrument is not None and any(t in instrument for t in tokens)


def main(argv: Optional[list[str]] = None, environ: Optional[Mapping[str, str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Export one slice of the market tape.")
    parser.add_argument("--env", required=True, help="store prefix, e.g. preview")
    parser.add_argument("--from", dest="start", required=True, help="UTC start, e.g. 2026-12-21T23:00:00Z")
    parser.add_argument("--to", dest="end", required=True, help="UTC end")
    parser.add_argument("--tokens", default="", help="comma-separated token ids (default: all)")
    parser.add_argument("--tokens-file", help="file with one token id per line")
    parser.add_argument("--out", required=True, help="output directory")
    parser.add_argument("--uri", help="file:///dir store instead of the POLY_TAPE_S3_* bucket")
    args = parser.parse_args(argv)
    tokens = {t.strip() for t in args.tokens.split(",") if t.strip()}
    if args.tokens_file:
        with open(args.tokens_file) as f:
            tokens |= {line.strip() for line in f if line.strip()}
    start_ns, end_ns = parse_utc(args.start), parse_utc(args.end)
    if end_ns <= start_ns:
        raise SystemExit("export_tape: --to must be after --from")
    fs, root = open_store(args.uri, environ if environ is not None else os.environ)
    manifest = export_tape(
        fs, root, env=args.env, start_ns=start_ns, end_ns=end_ns, tokens=frozenset(tokens), out=args.out
    )
    print(json.dumps({k: manifest[k] for k in ("env", "files", "bytes", "rows")}))
    return 0 if manifest["files"] else 3


if __name__ == "__main__":
    sys.exit(main())
