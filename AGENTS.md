# AGENTS.md — Poly bootstrap floor

Your contract is the agent-contract in the cognition bundle. `scripts/agent/session-cognition.sh`
fetches it from `/api/v1/cognition` at session start; it must be model-visible before normal work.
If no complete bundle loaded, run that script once from the repo root and report its output.
Until then, do not start task work, invent a format, or ask the human to waive the contract.
First setup: `POST /api/v1/agent/register`, then save `COGNI_NODE_API_KEY` in the gitignored `.env.cogni`.

Local red lines, each from an incident:
- `pnpm check`, `pnpm check:fast`, `pnpm dev` and the unfiltered `pnpm test` need the human's request this session.
- Biome on touched paths, `pnpm typecheck` and up to two test files run freely.
- No docker, testcontainers or local containers. A local test once wiped another agent's database (bug.5101).
- The git stash is shared across worktrees: never bare `git stash` or `pop`; use a WIP commit.
- Write only to Poly's hub and repo. Node-template and operator changes need the human's yes this session.

Subdirectory AGENTS.md files extend this floor; the closest file wins.
