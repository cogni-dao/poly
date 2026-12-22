# Selector v1.3 evidence and design drafts (task.1791071176, task.1791071179)

Preserved from the riyadh worktree on 2026-12-20, before that workspace was deleted.

- `heldout_fit.py`: held-out test. Fit on games starting in the first half of 12-05..19, test on the second half. Reads `tox_rows.json` from `../build.py`. Week-2 result, more balanced half minus the rest: +5.2 pts [-0.1, +10.1]. Flow alone: +4.4. Combined: +4.4. No n and no output file are committed for these figures; they are unverified until the script is rerun.
- Maker edge per dollar by |mid-0.5| at start: 0-0.05 +4.7%, 0.05-0.10 +2.3%, 0.10-0.15 -3.1%, 0.15-0.20 -1.5%, 0.20-0.30 -2.9%, 0.30-0.50 +1.9%. No n and no output file are committed for these figures; they are unverified until the script is rerun.
- `centrality_sweep.ts`: replays the 3 golden snapshots (`app/tests/fixtures/market-selector`) at `oddsCentralityWeight` 1.5, 3, 6, 12 and 24. Weight 6 is the smallest that puts the entry slate's mean |mid-0.5| below 0.10 on all three snapshots (0.068 / 0.085 / 0.074, against v1.2's 0.113 / 0.133 / 0.131). Run it from the repo root with `rank-markets.ts` copied alongside.
- `version_golden_crosscheck.ts`: shows that the registry's v1 and v1.1 reproduce the historical rule files (git `57e21895^` and `57e21895`) byte for byte on all 6 snapshot requests.
- `design-inbox-task.1791071176.json`: the drafted design inbox. It contains the market-selector-versions atom, edits to market-selector-contract, market-making-roadmap and poly-algo-experiments, and their edges. Cut it from main after inbox 7252f22e merges.
- `design-inbox-task.1791071179.json`: re-cut atoms maker-selection-flow-evidence (with the held-out rows) and maker-market-type-score, from closed inbox a0cc96c1 (seq 10).
