#!/usr/bin/env python3
"""Steering census: how often the human had to push a Poly agent (task.1791071041).

Reads local Claude Code transcripts (~/.claude/projects/*poly*/*.jsonl) and tags each human
message. "poll" = the human asked what happened; "nudge" = the human told a stopped agent to
keep going or decide. The KPI is drive_failure_share = messages tagged poll or nudge / all
human messages in the window. Baseline: 39.3% (130/331, 22 sessions), 2026-11-09 to 2026-12-09T19:28Z.
Tags are keyword-based, so read the share as a trend, not an exact count.

Usage: python3 -I scripts/agent/steering-census.py [--since 2026-12-10] [--until 2026-12-13] [--show]
"""

import argparse
import glob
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
    a = ap.parse_args()
    total, failures, sessions = 0, [], set()
    for path in glob.glob(a.projects):
        for ts, sess, text in human_messages(path):
            if not (a.since <= ts < a.until):
                continue
            total += 1
            sessions.add(sess)
            low = text.lower()
            tags = [t for t, rx in TAGS.items() if re.search(rx, low)]
            if tags:
                failures.append((ts, sess, "+".join(tags), text.replace("\n", " ")[:160]))
    if a.show:
        for row in sorted(failures):
            print(" | ".join(row))
    share = round(100 * len(failures) / total, 1) if total else None
    print(json.dumps({"since": a.since, "until": a.until, "sessions": len(sessions),
                      "human_messages": total, "drive_failures": len(failures),
                      "drive_failure_share_pct": share, "baseline_pct": 39.3}))


if __name__ == "__main__":
    main()
