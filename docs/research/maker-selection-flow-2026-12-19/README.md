# Maker selection: flow toxicity by market feature (2026-12-19)

Hub atom: https://poly.cognidao.org/knowledge/maker-selection-flow-evidence · work: task.1791071179 (balance and flow selector version), task.1791071176 (selector versions), task.1791071172 (type score).

Question: which pre-entry market features predict a two-sided BUY-only maker's edge? It uses full taker tapes, with no simulator and no wallet's own fills.

## Method
- Inputs: Gamma market metadata (`all_mk.json`) and `/v2/trades?taker_only=true` tapes (`tapes/<conditionId>.json.gz`), pulled by `../maker-market-type-2026-12-19/scripts/{gamma2,tapes}.py`. Covers 2026-12-05..19 and 2,267 tapes; 1,503 markets qualify.
- Each taker print is a maker BUY. A taker SELL of i at p is a maker BUY of i at p. A taker BUY of i at p is a maker BUY of 1-i at 1-p.
- Window: 0-75 min after `gameStartTime`. Maker price is in [0.20, 0.80]. Size is capped at 5 shares.
- Edge = settlement minus price, per maker dollar. The 5-min markout uses the last implied price 300 s later.
- `an.py`: group means, with 95% CIs from an event-cluster bootstrap, plus a paired same-event check (only 30 events).
- `an2.py`: OLS of edge on type, |mid-0.5|, log pre-start $ and log prints, with an event-cluster bootstrap.

## Run
`python3 build.py <dir with all_mk.json and tapes/>`, then `python3 an.py`, `python3 an2.py` and `python3 an3.py <dir>` (split halves, combined cut). Results: `results.txt`.

## Limits
- There is one binary outcome per market.
- Fill share is assumed uniform across prints; queue position is unmodelled.
- Each market counts equally.
