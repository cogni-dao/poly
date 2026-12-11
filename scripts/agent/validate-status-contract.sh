#!/usr/bin/env bash
# Claude Code Stop hook for the agent-contract status block.
# BLOCKS a stop when the final block still has a row whose status cell is 🔵, 👀 or 🔴: that row is agent
# work, and the contract lets a turn end only on 👉, ⏳ or 🟢 (task.1791071071, hub atom poly-cognition-expert).
# At most MAX_BLOCKS blocks in a row per turn, then it lets the stop through with a warning.
# Otherwise it only WARNS (non-blocking) when the message is not the status block.
set -euo pipefail
MAX_BLOCKS="${COGNI_STOP_MAX_BLOCKS:-8}"
INPUT="$(cat)"
MESSAGE="$(printf '%s' "$INPUT" | jq -r '.last_assistant_message // .message // empty' 2>/dev/null || true)"
[[ -n "$MESSAGE" ]] || exit 0
SESSION="$(printf '%s' "$INPUT" | jq -r '.session_id // "unknown"' 2>/dev/null | tr -cd '[:alnum:]_-' || true)"
ACTIVE="$(printf '%s' "$INPUT" | jq -r '.stop_hook_active // false' 2>/dev/null || true)"
COUNTER="${TMPDIR:-/tmp}/cogni-stop-blocks-${SESSION:-unknown}"
warn() { jq -cn --arg reason "contract advisory (non-blocking): $1" '{systemMessage:$reason}'; exit 0; }

# In a status block (it has a Bottom line), rows of the items table (header has a `status` cell) whose status
# cell holds 🔵, 👀 or 🔴. Prints each row's item cell.
agent_rows=""
if [[ "$MESSAGE" == *"Bottom line"* ]]; then
  agent_rows="$(printf '%s\n' "$MESSAGE" | awk -F'|' '
    function trim(s) { gsub(/^[ \t]+|[ \t]+$/, "", s); return s }
    !/^[ \t]*\|/ { col = 0; next }
    /^[ \t]*\|[ \t:-]*-[ \t:|-]*$/ { next }
    col == 0 { for (i = 2; i < NF; i++) if (tolower(trim($i)) == "status") col = i; next }
    $col ~ /🔵|👀|🔴/ { print trim($2) }
  ')"
fi

if [[ -n "$agent_rows" ]]; then
  # A new turn (stop_hook_active false) starts a new push budget; a counter that is not a number counts as 0.
  n="$(cat "$COUNTER" 2>/dev/null || true)"
  [[ "$ACTIVE" == "true" && "$n" =~ ^[0-9]+$ ]] || n=0
  count=$(( n + 1 ))
  if (( count > MAX_BLOCKS )); then
    rm -f "$COUNTER"
    warn "stopped with agent work after $MAX_BLOCKS pushes: $(printf '%s' "$agent_rows" | head -1)"
  fi
  printf '%s' "$count" > "$COUNTER"
  jq -cn --arg rows "$agent_rows" '{decision:"block", reason:("Do not stop: these rows are still agent work (🔵, 👀 or 🔴):\n" + $rows + "\nDo the next step of each now. A turn ends only when every row is 👉 (a human checkpoint, a 403 or a missing balance), ⏳ (a KPI window recorded in the item) or 🟢. Then send the status block again.")}'
  exit 0
fi
rm -f "$COUNTER"

first="$(printf '%s\n' "$MESSAGE" | awk 'NF { print; exit }')"
last="$(printf '%s\n' "$MESSAGE" | awk 'NF { line=$0 } END { print line }')"
case "$first" in '| 🎯 **Goal**'*) ;; *) warn "the last message of a turn is the status block: start with the Goal row.";; esac
case "$last" in '>'*'**Bottom line —**'*) ;; *) warn "end the status block with the Bottom line and nothing after it.";; esac
exit 0
