# RN1 public evidence, frozen 2026-12-09

Raw Data API v2 responses behind the hub atom `rn1-edge-decomposition` (story.5032), plus the reducer that reproduces every number. No auth, public wallet `0x2005d16a84ceefa912d4e380cd32e7ff827875ea`.

| file | what | sha256 |
|---|---|---|
| `user-pnl-all-1d.json` | `/v2/user-pnl?interval=all&fidelity=1d`, 519 daily points, final 1796835597 | in `manifest.json` |
| `trades-8000.json.gz` | 16 pages × 500 of `/v2/trades`, cursors in `manifest.json` | in `manifest.json` |
| `reduce.py` | `python3 -I docs/research/rn1-2026-12-09/reduce.py` prints the atom's facts | — |

The P&L series re-pulls identically up to its final point; later pulls add points. The trades window rolls, so only this frozen copy reproduces the fill statistics.
