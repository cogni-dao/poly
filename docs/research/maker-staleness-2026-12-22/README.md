# Staleness at the moment of the fill (task.1791071222, pre-registration 7)

Pre-registered on the item (rev 19) before any decision tape was pulled. Run once.

**Verdict: FAIL.** Fresh fills (quote under 30 s old, no lost cancel race) still mark out at −0.95 c a share at 5 minutes (n 270). STALE minus FRESH is −0.65 c a share, with an event-bootstrap 95% CI of [−2.01, +0.79].

## Data

| item | value |
|---|---|
| Fills | the 1,820 resolved production maker fills of the fair-lead research. Fill loading and the 5-minute mark are copied unchanged from its `cells.py` |
| Decisions | production `/api/v1/poly/account/recent-attempts`, maker account `2aa53f4c`, 12-08 to 12-21, 79,487 rows, read-only (`pull_all.py`) |
| Join | 1,789 fills (98.3%) |
| Stall minutes | operator log proxy (`pull_stall.py`): event loop delay max ≥ 1 s (every fill covered), or ledger read wait ≥ 1 s (logged from 12-16) |

`results.txt` holds the pre-registered table and the verdict.

## Descriptive only (`descr.txt`, post hoc, not part of the verdict)

| cell | 5-min c/sh | n |
|---|---|---|
| lost cancel race | −1.78 | 1,264 (71%) |
| no race | −0.82 | 525 |
| stall minute | −2.52 | 549 |
| race and stall | −2.81 | 392 |
| neither | −0.45 | 368 |

Race-and-stall minus neither is −2.36 c a share, with CI [−3.79, −1.02]. It has the same sign in both halves. Because this cell is post hoc, it needs an out-of-sample confirmation before anyone acts on it.
