# AGENTS.md — Poly bootstrap floor

Your contract is the agent-contract in the cognition bundle. `scripts/agent/session-cognition.sh`
fetches it from `/api/v1/cognition` at session start; it must be model-visible before normal work.
If no complete bundle loaded, run that script once from the repo root and report its output.
Until then, do not start task work, invent a format, or ask the human to waive the contract.
First setup: `POST /api/v1/agent/register`, then save `COGNI_NODE_API_KEY` in the gitignored `.env.cogni`.

Local red lines, each from an incident:
- Local compute red line: never run `catalog-replay.ts`, multi-market backtests, bulk API crawls (>30 s), or looped shadow collectors locally. Use `scripts/quant/sandbox-backtest-run.ts` (`POST /api/v1/poly/backtest`) for maker/rewards tape replays and `scripts/quant/sandbox-research-run.ts` (`POST /api/v1/poly/backtest/research`) for TS/ESM research scripts; continuous shadow recorders belong in hosted sidecars (`sidecars/paper-trader/external_signals.py`).
- `pnpm check`, `pnpm check:fast`, `pnpm dev` and the unfiltered `pnpm test` need the human's request this session.
- Biome on touched paths, `pnpm typecheck` and up to two test files run freely.
- The git stash is shared across worktrees: never bare `git stash` or `pop`; use a WIP commit.
- Write only to Poly's hub and repo. Node-template and operator changes need the human's yes this session.
- Hard stage-action lock (task.1791071289): read live work-item status before acting. Run only actions allowed for that stage. Never skip stages or dispatch subagents ahead of status.
- Distill, never quote chat (task.1791071283): treat chat as pointers grounded in mission, goals, and KPIs. Never paste quotes or authority stamps into items or hub knowledge.

Subdirectory AGENTS.md files extend this floor; the closest file wins.
