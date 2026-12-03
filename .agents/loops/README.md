# Poly recurring loops (story.5017)

Two loops, kept separate. Each file is the complete, self-contained prompt for one scheduled
cloud agent (Claude Code routine). The analysis loop never codes or trades; the ship loop never
analyzes beyond its one item.

| loop | file | cadence (UTC) | needs |
|---|---|---|---|
| fidelity review (analysis) | `fidelity-review.md` | every 4h `0 */4 * * *` (6 runs/day; the KPI recomputes hourly) | `COGNI_NODE_API_KEY` in the routine environment; outbound HTTPS; python3 |
| fidelity ship (coding) | `fidelity-ship.md` | every 6h `30 */6 * * *`, idempotent: resumes the open item from its status | the above plus GitHub connected to the scheduling account and the operator key for flight |

Governing knowledge: [poly-architect](https://poly.cognidao.org/knowledge/poly-architect) ·
[poly-goal-kpi-review](https://poly.cognidao.org/knowledge/poly-goal-kpi-review) ·
[agent-quant-investigation](https://poly.cognidao.org/knowledge/agent-quant-investigation) ·
[metrics-expert](https://cognidao.org/knowledge/metrics-expert).

Both loops are idempotent per work item: a run resumes the open item instead of minting a new one, so cadence only bounds latency, never duplicates.
