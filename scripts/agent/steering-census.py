#!/usr/bin/env python3
"""Steering census: how often the human had to push a Poly agent (task.1791071041).

Reads local Claude Code transcripts (~/.claude/projects/*poly*/*.jsonl) and tags each human
message. "poll" = the human asked what happened; "nudge" = the human told a stopped agent to
keep going or decide. The KPI is drive_failure_share = messages tagged poll or nudge / all
human messages in the window. Baseline: 39.3% (130/331, 22 sessions), 2026-11-09 to 2026-12-09T19:28Z.
Tags are keyword-based, so read the share as a trend, not an exact count.

Scope: Claude Code sessions on the CEO's Mac only. Paperclip/Hermes runs are not counted.
Frozen baseline: docs/research/steering-census-2026-12-09/baseline.jsonl holds one row per message
(timestamp, session prefix, tags, sha256 of the text; no text, the repo is public). Reproduce the
share from it with --from-ledger, or re-derive it from local transcripts with --until 2026-12-09T19:28.

Usage: python3 -I scripts/agent/steering-census.py [--since 2026-12-10] [--until 2026-12-13]
       [--show] [--ledger out.jsonl] [--from-ledger baseline.jsonl]
"""

import argparse
import glob
import hashlib
import json
import os
import re

TAGS = {
    "poll": r"\bstatus\b|are we done|are you done|donedone|done here|what did you ship|what have you"
    r"|what progress|what'?s going on|whats going on|hours? later|day later|next day|it'?s been"
    r"|its been|\bupdate\b|check ?in|are we healthy|where'?s the|has this shipped"
    r"|did (this|it|bug).*(heal|ship|fix)|\?\?\?\?+$",
    "nudge": r"keep going|\bcontinue\b|\bgo\.|\bgo$|drive|you tell me|/aidr|don'?t (ask|rely)"
    r"|dont as|you'?re in charge|take ownership|i'?m afk|until green|finish up|now what"
    r"|do something|did you do anything|waiting|twiddl|thumbs|don'?t leave|limbo|well fix them",
}


def human_messages(path):
    for line in open(path, errors="ignore"):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if d.get("type") != "user" or d.get("isMeta") or d.get("isSidechain"):
            continue
        content = d.get("message", {}).get("content")
        if isinstance(content, list):
            if any(isinstance(x, dict) and x.get("type") == "tool_result" for x in content):
                continue
            content = " ".join(x.get("text", "") for x in content if isinstance(x, dict))
        text = (content or "").strip() if isinstance(content, str) else ""
        if not text or text.startswith("<") or text.startswith("This session is being continued"):
            continue
        yield d.get("timestamp", "")[:16], os.path.basename(path)[:8], text


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--since", default="2026-11-09")
    ap.add_argument("--until", default="9999")
    ap.add_argument("--projects", default=os.path.expanduser("~/.claude/projects/*poly*/*.jsonl"))
    ap.add_argument("--show", action="store_true", help="print each drive-failure message")
    ap.add_argument("--ledger", help="write one hashed row per message to this jsonl file")
    ap.add_argument("--from-ledger", help="reduce a frozen ledger instead of reading transcripts")
    a = ap.parse_args()
    rows = []
    if a.from_ledger:
        rows = [json.loads(line) for line in open(a.from_ledger)]
    else:
        for path in glob.glob(a.projects):
            for ts, sess, text in human_messages(path):
                low = text.lower()
                rows.append({"ts": ts, "session": sess,
                             "tags": [t for t, rx in TAGS.items() if re.search(rx, low)],
                             "sha256": hashlib.sha256(text.encode()).hexdigest(),
                             "text": text})
    rows = sorted((r for r in rows if a.since <= r["ts"] < a.until), key=lambda r: (r["ts"], r["session"]))
    if a.ledger:
        with open(a.ledger, "w") as out:
            for r in rows:
                out.write(json.dumps({k: r[k] for k in ("ts", "session", "tags", "sha256")}) + "\n")
    total, sessions = len(rows), {r["session"] for r in rows}
    failures = [(r["ts"], r["session"], "+".join(r["tags"]), r.get("text", "").replace("\n", " ")[:160])
                for r in rows if r["tags"]]
    if a.show:
        for row in sorted(failures):
            print(" | ".join(row))
    share = round(100 * len(failures) / total, 1) if total else None
    print(json.dumps({"since": a.since, "until": a.until, "sessions": len(sessions),
                      "human_messages": total, "drive_failures": len(failures),
                      "drive_failure_share_pct": share, "baseline_pct": 39.3}))


if __name__ == "__main__":
    main()
