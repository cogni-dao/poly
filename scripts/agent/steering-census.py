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

Stop rows (task.1791071071): --stops counts turn-ending status blocks instead of human messages. A stop is
the agent's last text before a human message, or at the end of the transcript, when it holds a Bottom line.
It is an agent-row stop when scripts/agent/validate-status-contract.sh would block it (a 🔵, 👀 or 🔴 status
row), so the hook and the measure share one rule. --started-after keeps sessions whose first human message
is at or after that instant. Baseline: docs/research/steering-census-2026-12-09/stops-baseline.jsonl.

Checkpoint cohort (hub atom poly-cognition-expert): --exposed "<exact orientation text>" keeps only
sessions whose first delivered cognition bundle (the first SessionStart hook context) contains that
text. --first N then keeps the first N such CEO messages by full timestamp (ties: session, line).
"""

import argparse
from datetime import datetime, timezone
import glob
import hashlib
import json
import os
import re
import subprocess
import tempfile

TAGS = {
    "poll": r"\bstatus\b|are we done|are you done|donedone|done here|what did you ship|what have you"
    r"|what progress|what'?s going on|whats going on|hours? later|day later|next day|it'?s been"
    r"|its been|\bupdate\b|check ?in|are we healthy|where'?s the|has this shipped"
    r"|did (this|it|bug).*(heal|ship|fix)|\?\?\?\?+$",
    "nudge": r"keep going|\bcontinue\b|\bgo\.|\bgo$|drive|you tell me|/aidr|don'?t (ask|rely)"
    r"|dont as|you'?re in charge|take ownership|i'?m afk|until green|finish up|now what"
    r"|do something|did you do anything|waiting|twiddl|thumbs|don'?t leave|limbo|well fix them",
}


def parse_instant(value):
    """A timezone-aware UTC instant from an ISO timestamp; a bare minute or date counts as UTC."""
    value = value.strip()
    if value.endswith("Z"):
        value = value[:-1] + "+00:00"
    t = datetime.fromisoformat(value)
    return (t if t.tzinfo else t.replace(tzinfo=timezone.utc)).astimezone(timezone.utc)


def bound(value):
    """An open bound is "" or 9999; anything else must parse, or the run stops."""
    if value in ("", "9999"):
        return None
    try:
        return parse_instant(value)
    except ValueError:
        raise SystemExit(f"invalid timestamp bound: {value!r}")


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
        yield d.get("timestamp", ""), os.path.basename(path)[:8], text


HOOK = os.path.join(os.path.dirname(os.path.abspath(__file__)), "validate-status-contract.sh")


def human_text(d):
    """The text of a human message event, or "" for tool results, meta, hook feedback and continuations."""
    if not isinstance(d, dict) or d.get("type") != "user" or d.get("isMeta") or d.get("isSidechain"):
        return ""
    content = d.get("message", {}).get("content")
    if isinstance(content, list):
        if any(isinstance(x, dict) and x.get("type") == "tool_result" for x in content):
            return ""
        content = " ".join(x.get("text", "") for x in content if isinstance(x, dict))
    text = (content or "").strip() if isinstance(content, str) else ""
    if text.startswith(("<", "This session is being continued", "Stop hook feedback")):
        return ""
    return text


def turn_ends(path):
    """Yield (timestamp, message) for each turn end in one transcript: the agent's last text before a
    human message, or at the end of the transcript."""
    last = None
    for line in open(path, errors="ignore"):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if not isinstance(d, dict) or d.get("isSidechain"):
            continue
        if d.get("type") == "assistant":
            for x in d.get("message", {}).get("content") or []:
                if isinstance(x, dict) and x.get("type") == "text" and x.get("text", "").strip():
                    last = (d.get("timestamp", ""), x["text"])
        elif human_text(d):
            if last:
                yield last
            last = None
    if last:
        yield last


AGENT_STAGE = re.compile(r"needs_(triage|research|design|design_review|implement|implementation_review|validation|closeout)\b")
HUMAN_MARK = re.compile("👉|⏳|🟢|🔵|👀|🔴")


def evaded_row(message):
    """True when a status row hides agent work from the hook: a 👉, ⏳ or 🟢 on an agent stage, or no emoji."""
    col = 0
    for line in message.splitlines():
        if not line.lstrip().startswith("|"):
            col = 0
            continue
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        if not col:
            col = next((i for i, c in enumerate(cells) if c.lower() == "status"), -1) + 1
            continue
        if set(line.strip()) <= set("|-: ") or col > len(cells):
            continue
        cell = cells[col - 1]
        if AGENT_STAGE.search(cell) or not HUMAN_MARK.search(cell):
            if not re.search("🔵|👀|🔴", cell):
                return True
    return False


def first_human_at(path):
    """The timestamp of a transcript's first human message, or "" when it has none."""
    for line in open(path, errors="ignore"):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if human_text(d):
            return d.get("timestamp", "")
    return ""


HOOK_TMP = tempfile.mkdtemp(prefix="steering-census-hook-")


def agent_row(message):
    """True when the Stop hook would block this message: one rule for the hook and the measure.
    A hook that fails or prints nothing parseable stops the run; it never reads as zero agent rows."""
    done = subprocess.run(["bash", HOOK], input=json.dumps({"last_assistant_message": message, "session_id": "census"}),
                          capture_output=True, text=True, timeout=10,
                          env={**os.environ, "COGNI_STOP_MAX_BLOCKS": "1000000", "TMPDIR": HOOK_TMP})
    if done.returncode != 0 or (done.stdout.strip() and not done.stdout.strip().startswith("{")):
        raise SystemExit(f"stop hook failed (exit {done.returncode}): {done.stderr.strip()[:200]}")
    return '"decision":"block"' in done.stdout


def first_bundle(path):
    """The bundle a session received before its first prompt, or "" when none was delivered.

    Only SessionStart hook contexts before the first non-meta user event count. A later
    resume hook cannot repair a session that started without a bundle."""
    parts = []
    for line in open(path, errors="ignore"):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        att = d.get("attachment") if isinstance(d.get("attachment"), dict) else {}
        if att.get("type") == "hook_additional_context" and att.get("hookEvent") == "SessionStart":
            content = att.get("content")
            parts.append("\n".join(content) if isinstance(content, list) else str(content or ""))
        elif d.get("type") == "user" and not d.get("isMeta"):
            break
    return "\n".join(parts)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--since", default="2026-11-09")
    ap.add_argument("--until", default="9999")
    ap.add_argument("--projects", default=os.path.expanduser("~/.claude/projects/*poly*/*.jsonl"))
    ap.add_argument("--show", action="store_true", help="print each drive-failure message")
    ap.add_argument("--ledger", help="write one hashed row per message to this jsonl file")
    ap.add_argument("--from-ledger", help="reduce a frozen ledger instead of reading transcripts")
    ap.add_argument("--exposed", help="keep sessions whose first delivered bundle contains this text")
    ap.add_argument("--first", type=int, help="keep only the first N CEO messages, by full timestamp")
    ap.add_argument("--stops", action="store_true", help="count turn-ending status blocks and agent-row stops")
    ap.add_argument("--started-after", help="keep sessions whose first human message is at or after this instant")
    a = ap.parse_args()
    if a.stops:
        return stop_census(a)
    rows = []
    if a.from_ledger:
        rows = [json.loads(line) for line in open(a.from_ledger)]
    else:
        for path in glob.glob(a.projects):
            bundle = first_bundle(path) if a.exposed else ""
            if a.exposed and a.exposed not in bundle:
                continue
            exposure = hashlib.sha256(bundle.encode()).hexdigest() if bundle else None
            session_id = os.path.splitext(os.path.basename(path))[0]
            for n, (at, sess, text) in enumerate(human_messages(path)):
                low = text.lower()
                rows.append({"ts": at[:16], "at": at, "line": n, "session": sess, "session_id": session_id,
                             "exposure": exposure,
                             "tags": [t for t, rx in TAGS.items() if re.search(rx, low)],
                             "sha256": hashlib.sha256(text.encode()).hexdigest(),
                             "text": text})
    since, until = bound(a.since), bound(a.until)
    kept, skipped = [], 0
    for r in rows:
        try:
            r["instant"] = parse_instant(r.get("at") or r["ts"])
        except (ValueError, KeyError):
            skipped += 1  # a row without a valid timestamp is counted out loud, never guessed
            continue
        if (since is None or r["instant"] >= since) and (until is None or r["instant"] < until):
            kept.append(r)
    rows = sorted(kept, key=lambda r: (r["instant"], r.get("session_id", r["session"]), r.get("line", 0)))
    if a.first:
        rows = rows[:a.first]
    if a.ledger:
        with open(a.ledger, "w") as out:
            for r in rows:
                keys = ("ts", "session", "tags", "sha256") + tuple(k for k in ("at", "line", "session_id", "exposure") if k in r)
                row = {k: r[k] for k in keys}
                if "at" in r:
                    row["instant"] = r["instant"].isoformat(timespec="microseconds")
                out.write(json.dumps(row) + "\n")
    total, sessions = len(rows), {r["session"] for r in rows}
    failures = [(r["ts"], r["session"], "+".join(r["tags"]), r.get("text", "").replace("\n", " ")[:160])
                for r in rows if r["tags"]]
    if a.show:
        for row in sorted(failures):
            print(" | ".join(row))
    share = round(100 * len(failures) / total, 1) if total else None
    print(json.dumps({"since": a.since, "until": a.until, "sessions": len(sessions),
                      "human_messages": total, "drive_failures": len(failures),
                      "drive_failure_share_pct": share, "baseline_pct": 39.3,
                      **({"skipped_no_timestamp": skipped} if skipped else {})}))


def stop_census(a):
    rows = []
    if a.from_ledger:
        rows = [json.loads(line) for line in open(a.from_ledger) if line.strip()]
    else:
        start = bound(a.started_after) if a.started_after else None
        for path in glob.glob(a.projects):
            session_id = os.path.splitext(os.path.basename(path))[0]
            if start is not None:
                first = first_human_at(path)
                if not first or parse_instant(first) < start:
                    continue
            for n, (at, message) in enumerate(turn_ends(path)):
                block = "Bottom line" in message
                rows.append({"at": at, "line": n, "session_id": session_id, "block": block,
                             "agent_row": block and agent_row(message), "evaded_row": block and evaded_row(message),
                             "sha256": hashlib.sha256(message.encode()).hexdigest()})
    since, until = bound(a.since), bound(a.until)
    kept = []
    for r in rows:
        try:
            r["instant"] = parse_instant(r["at"])
        except (ValueError, KeyError):
            continue
        if (since is None or r["instant"] >= since) and (until is None or r["instant"] < until):
            kept.append(r)
    rows = sorted(kept, key=lambda r: (r["instant"], r["session_id"], r["line"]))
    ends = rows
    rows = [r for r in rows if r.get("block", True)]
    if a.first:
        rows = rows[:a.first]
        last = rows[-1]["instant"] if rows else None
        ends = [r for r in ends if last is not None and r["instant"] <= last]
    if a.ledger:
        with open(a.ledger, "w") as out:
            for r in ends:
                keys = ("at", "line", "session_id", "block", "agent_row", "evaded_row", "sha256")
                out.write(json.dumps({k: r[k] for k in keys if k in r}) + "\n")
    hits = sum(1 for r in rows if r["agent_row"])
    evaded = sum(1 for r in rows if r.get("evaded_row"))
    pct = lambda n, d: round(100 * n / d, 1) if d else None
    print(json.dumps({"since": a.since, "until": a.until, "sessions": len({r["session_id"] for r in rows}),
                      "stops": len(rows), "agent_row_stops": hits, "agent_row_share_pct": pct(hits, len(rows)),
                      "turn_ends": len(ends), "no_block_ends": len(ends) - len(rows),
                      "no_block_share_pct": pct(len(ends) - len(rows), len(ends)),
                      "evaded_row_stops": evaded, "evaded_row_share_pct": pct(evaded, len(rows))}))


if __name__ == "__main__":
    main()
