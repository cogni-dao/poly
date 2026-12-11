#!/usr/bin/env python3
"""SHA256 manifest of every raw response. For gzipped files, `sha256_raw` hashes the decompressed bytes
(the exact API response body) and `sha256_file` hashes the stored .gz."""
import glob, gzip, hashlib, os, sys

RAW = sys.argv[1]
out = open(os.path.join(RAW, "..", "MANIFEST.sha256.tsv"), "w")
out.write("path\tbytes_raw\tsha256_raw\tsha256_file\n")
n = 0
for p in sorted(glob.glob(os.path.join(RAW, "**", "*"), recursive=True)):
    if os.path.isdir(p) or p.endswith(".done") or p.endswith(".log"):
        continue
    fb = open(p, "rb").read()
    rb = gzip.decompress(fb) if p.endswith(".gz") else fb
    out.write(f"{os.path.relpath(p, os.path.join(RAW, '..'))}\t{len(rb)}\t{hashlib.sha256(rb).hexdigest()}\t{hashlib.sha256(fb).hexdigest()}\n")
    n += 1
out.close()
print("files", n)
