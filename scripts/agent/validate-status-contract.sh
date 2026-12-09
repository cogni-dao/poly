#!/usr/bin/env bash
# Claude Code Stop hook for the agent-contract's status block (task.1791071041).
# DRIVE (blocking, best effort): the final block's Bottom line does not start with 🟢, and an
# items-table row has neither a status cell starting with 🟢 nor a `next` cell holding 👉. That is
# a premature stop, so the hook returns decision=block and the agent keeps working. At most
# MAX_BLOCKS blocks in a row per session, then the stop goes through with a warning.
# FORMAT (warn-only): the message starts with the Goal row and ends with the Bottom line. A message
# without the block fails open. Claude Code only. The hook never grades truth.
# Poly-only exception to cognition-expert's warn-only rule; see poly-agent-orientation.
set -euo pipefail
MAX_BLOCKS=3
INPUT="$(cat)"
field() { printf '%s' "$INPUT" | jq -r "$1 // empty" 2>/dev/null || true; }
MESSAGE="$(field '.last_assistant_message')"
TRANSCRIPT="$(field '.transcript_path')"
if [[ -z "$MESSAGE" && -n "$TRANSCRIPT" && -f "$TRANSCRIPT" ]]; then
	MESSAGE="$(jq -rs 'map(select(.type=="assistant")) | last | .message.content
		| if type=="array" then map(select(.type=="text") | .text) | join("\n") else (. // "") end' \
		"$TRANSCRIPT" 2>/dev/null || true)"
fi
[[ -n "$MESSAGE" ]] || exit 0
SESSION="$(field '.session_id')"
COUNTER="${TMPDIR:-/tmp}/cogni-stop-blocks-${SESSION:-none}"

warn() { jq -cn --arg reason "contract advisory (non-blocking): $1" '{systemMessage:$reason}'; exit 0; }
allow() { rm -f "$COUNTER"; [[ $# -eq 0 ]] || warn "$1"; exit 0; }

first="$(printf '%s\n' "$MESSAGE" | awk 'NF { print; exit }')"
last="$(printf '%s\n' "$MESSAGE" | awk 'NF { line=$0 } END { print line }')"
case "$first" in '| 🎯 **Goal**'*) ;; *) allow "the last message of a turn is the status block: start with the Goal row.";; esac
case "$last" in '>'*'**Bottom line —**'*) ;; *) allow "end the status block with the Bottom line and nothing after it.";; esac
bottom="${last#>}"; bottom="${bottom#"${bottom%%[![:space:]]*}"}"
case "$bottom" in '🟢'*) allow;; esac

# Item rows: the table whose header is `| item | ...`. Cells: item | links | status | next.
open_rows="$(printf '%s\n' "$MESSAGE" | awk '
	/^\| *item *\|/ { in_items=1; next }
	in_items && /^\|[ -:|]*$/ { next }
	in_items && !/^\|/ { in_items=0 }
	in_items {
		n = split($0, cell, "|"); status = cell[4]; nxt = cell[5]
		sub(/^[ \t]+/, "", status)
		if (index(status, "🟢") != 1 && index(nxt, "👉") == 0) print
	}')"
[[ -n "$open_rows" ]] || allow

blocks=$(( $(cat "$COUNTER" 2>/dev/null || echo 0) + 1 ))
if (( blocks > MAX_BLOCKS )); then
	allow "stopped with open agent rows after ${MAX_BLOCKS} drive blocks; the human will see this as a premature stop."
fi
echo "$blocks" > "$COUNTER"
jq -cn --arg rows "$open_rows" '{decision:"block", reason:("Premature stop: these rows still have agent work and no 👉:\n" + $rows + "\nDo the next agent action now. Stop only when every open row waits on a 👉 for intent, permission or money, or the Goal is 🟢. If a row is truly blocked on a human, mark it 👉 with the exact ask.")}'
