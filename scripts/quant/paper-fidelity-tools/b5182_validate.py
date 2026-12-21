"""bug.5182 candidate-a validation: read paper-trader logs for a window and
check the placement gate against the public Data API tape.

Usage: python3 -I b5182_validate.py <env> <start_rfc3339> [end_rfc3339]
Reads COGNI_OPERATOR_API_KEY from ../../.env.cogni (last line).
"""
import json, re, subprocess, sys, urllib.parse, datetime as dt
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
KEY = [l.split("=", 1)[1].strip() for l in (ROOT / ".env.cogni").read_text().splitlines()
       if l.startswith("COGNI_OPERATOR_API_KEY=")][-1]
env, start = sys.argv[1], sys.argv[2]
end = sys.argv[3] if len(sys.argv) > 3 else None


def curl_json(url, headers=()):
    args = ["curl", "-s", "--max-time", "60", url]
    for h in headers:
        args += ["-H", h]
    return json.loads(subprocess.run(args, capture_output=True, text=True).stdout)


def logs(query):
    q = {"env": env, "service": "paper-trader", "start": start, "limit": "1000", "query": query}
    if end:
        q["end"] = end
    url = "https://cognidao.org/api/v1/nodes/poly/observability/logs?" + urllib.parse.urlencode(q)
    d = curl_json(url, [f"Authorization: Bearer {KEY}"])
    seen, out = set(), []
    for r in d.get("lines", []):
        if r["line"] in seen:
            continue  # pump duplicates
        seen.add(r["line"])
        out.append(r)
    return out


def kv(msg):
    return dict(re.findall(r"(\w+)=([^\s]+)", msg))


def msg_of(line):
    try:
        j = json.loads(line)
        return j.get("msg", line), j.get("ts")
    except Exception:
        return line, None


# 1. scan detail counters
detail = [kv(msg_of(r["line"])[0]) for r in logs('|= "event=maker_fill_scan_detail"')]
blocked = sum(int(d.get("crossing_before_placement", 0)) for d in detail)
unread = sum(int(d.get("unreadable_placement", 0)) for d in detail)
would = sum(int(d.get("would_match", 0)) for d in detail)
new_fmt = sum(1 for d in detail if "crossing_before_placement" in d)
print(f"scan_detail lines={len(detail)} new_format={new_fmt} crossing_before_placement={blocked} "
      f"unreadable_placement={unread} would_match={would}")

# 2. pod clock bound: pod line time minus pump collect time (pod ahead => positive)
ahead = []
for r in logs('|= "event=maker_fill_scan"')[:300]:
    _, ts = msg_of(r["line"])
    if not ts:
        continue
    pod = dt.datetime.strptime(ts, "%Y-%m-%dT%H:%M:%S%z").timestamp()
    collect = int(r["ts"]) / 1e9
    ahead.append(pod - collect)
if ahead:
    print(f"pod_clock_minus_collect: max={max(ahead):.1f}s (pod ahead of operator clock by at most this, "
          f"1 s log resolution) n={len(ahead)}")

# 3. every trade-print fill against the public tape
applied = [kv(msg_of(r["line"])[0]) for r in logs('|= "event=maker_fill_applied"')]
print(f"maker_fill_applied lines={len(applied)}")
cond_cache = {}
bad = 0
for a in applied:
    tok = a["token_id"]
    if tok not in cond_cache:
        g = curl_json(f"https://gamma-api.polymarket.com/markets?clob_token_ids={tok}")
        cond_cache[tok] = g[0]["conditionId"] if g else None
    cond = cond_cache[tok]
    placed, pts, fts = float(a["placed_ts"]), float(a["print_ts"]), float(a["fill_ts"])
    found, cur = None, None
    for _ in range(40):
        url = f"https://data-api.polymarket.com/v2/trades?condition={cond}&limit=500" + (
            f"&cursor={urllib.parse.quote(cur)}" if cur else "")
        d = curl_json(url)
        rows = d.get("data") or []
        for t in rows:
            if (t["token_id"] == tok and int(t["timestamp"]) == int(pts) and t["side"] == a["print_side"]
                    and abs(float(t["price"]) - float(a["print_price"])) < 5e-5
                    and abs(float(t["size"]) - float(a["print_size"])) < 5e-5):
                found = t
        cur = (d.get("pagination") or {}).get("next_cursor")
        if found or not rows or not cur or min(int(t["timestamp"]) for t in rows) < pts:
            break
    ok = found is not None and placed <= pts <= fts
    bad += not ok
    print(f"  order={a['order_id']} placed={placed:.0f} print={pts:.0f} fill={fts:.0f} "
          f"tape_match={'yes ' + found['transaction_hash'][:12] if found else 'NO'} order_ok={ok}")

print("VERDICT", "PASS" if new_fmt and blocked > 0 and unread == 0 and bad == 0 else "NOT-PASS",
      f"(blocked={blocked} unreadable={unread} bad_fills={bad})")
