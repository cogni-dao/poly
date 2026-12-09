#!/usr/bin/env bash
# Claude Code Stop hook: WARN (non-blocking) when the final message is not the agent-contract's status block.
# Two checks only: the message starts with the Goal row and ends with the Bottom line. The bundle's
# agent-contract owns everything else; this hook never grades truth and never blocks (cognition-expert: warn-only).
set -euo pipefail
INPUT="$(cat)"
MESSAGE="$(printf '%s' "$INPUT" | jq -r '.last_assistant_message // .message // empty' 2>/dev/null || true)"
[[ -n "$MESSAGE" ]] || exit 0
warn() { jq -cn --arg reason "contract advisory (non-blocking): $1" '{systemMessage:$reason}'; exit 0; }
first="$(printf '%s\n' "$MESSAGE" | awk 'NF { print; exit }')"
last="$(printf '%s\n' "$MESSAGE" | awk 'NF { line=$0 } END { print line }')"
case "$first" in '| 🎯 **Goal**'*) ;; *) warn "the last message of a turn is the status block: start with the Goal row.";; esac
case "$last" in '>'*'**Bottom line —**'*) ;; *) warn "end the status block with the Bottom line and nothing after it.";; esac
exit 0
