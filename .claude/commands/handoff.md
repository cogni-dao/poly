A human typed `/handoff`. You are handing your lane to a fresh agent. Give it pointers, not your conclusions, so it can recheck your work with fresh eyes while keeping the same goal and the same hub. The handoff lives in the hub: write no Markdown file and create no `work/handoffs/`.

ARGUMENTS: $ARGUMENTS (a work item id, or empty for your session's item)

## 1. Name the lane

Pick your lane from the Lanes table in [poly-edo-loop](https://poly.cognidao.org/knowledge/poly-edo-loop). Re-fetch that atom first. Then note the lane's domain and the entry atoms the next agent reads:

| Lane | Domain | Entry atoms |
| --- | --- | --- |
| Algorithm | `build-algorithms` | [poly-strategist](https://poly.cognidao.org/knowledge/poly-strategist), [maker-experiment-board](https://poly.cognidao.org/knowledge/maker-experiment-board), [poly-algo-experiments](https://poly.cognidao.org/knowledge/poly-algo-experiments) |
| Infra | `build-trading` | [poly-dev-manager](https://poly.cognidao.org/knowledge/poly-dev-manager), [candidate-a-throughput](https://poly.cognidao.org/knowledge/candidate-a-throughput), [poly-runtime-budgets](https://poly.cognidao.org/knowledge/poly-runtime-budgets) |
| Agent syntropy | `meta` | [poly-cognition-expert](https://poly.cognidao.org/knowledge/poly-cognition-expert), [knowledge-syntropy-expert](https://node-template.cognidao.org/knowledge/knowledge-syntropy-expert) |

## 2. Close your loop before you hand off

Leave nothing durable only in your head, the chat or the work item ([record-homes](https://node-template.cognidao.org/knowledge/record-homes): work items hold state, not substance).

- Every change you made carries its bet. Resolve your lane's due bets ([poly-edo-loop](https://poly.cognidao.org/knowledge/poly-edo-loop) steps 1, 4 and 5).
- Every learning goes into an atom through your open inbox ([knowledge-syntropy-protocol](https://node-template.cognidao.org/knowledge/knowledge-syntropy-protocol)). If the inbox is not merged, say so in the pointer block. The next agent owns it now.
- Commit or WIP-commit the worktree. Never use `git stash`.

## 3. Reconcile the work item in place

Read the operator's [work-item-field-reference](https://cognidao.org/knowledge/work-item-field-reference) ("Keep a current brief" and the PATCH contract). Then send one `PATCH` to `https://poly.cognidao.org/api/v1/work/items/{id}` with `expectedRevision`, `set` and a reason of at most 25 words:

- Keep the approved Goal and Done when byte for byte.
- `outcome` holds the current state only: the checklist, proof links (PR, SHA, inbox, bet ids) and the next gate. Add no dated log, prediction or learning; those belong in bets and atoms.

Read the item back.

## 4. Final output to the human

Send one fenced block that the incoming agent reads cold, with no prose above it:

1. **Worktree**: the `pwd` output.
2. **Branch**: `git branch --show-current`, its upstream and the last commit.
3. **Lane**: lane, domain and entry atoms (step 1).
4. **Goal and read**: the item's Goal, plus the specific read it moves with its baseline and source. Never name the goal's 7-day P&L.
5. **Work item**: its URL and status.
6. **Open bets**: id, read and `evaluateAt` for each open bet in the lane.
7. **Open inboxes and PRs**: URLs, each with its reviewed-or-not state.
8. **First action**: always "Run the orientation recall, resolve due bets, read the work item and the entry atoms, then <first concrete step>. Recheck my last plan and bet against the atoms before you trust them; from there you are in charge."
9. **Human unblock**: what only the human can do (intent, permission or money) and the link, or `none`.

Name atoms, items, bets and files. Paste no logs, transcripts, findings or long code.
