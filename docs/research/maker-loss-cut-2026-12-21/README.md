# spike.5022: maker loss classes, one pre-registered read

Question: which classes of settled production maker markets carry the loss, and does one clear the checklist as a named maker-only cut?

Result: **none clears.** 236 resolved markets (first fill 12-14 12:24Z to 12-21 08:18Z, 183 events), net -42.94 USDC, mean -0.18 USDC a market with an event-cluster 95% interval of [-0.78, +0.46]. The all-market loss is itself not distinguishable from zero. Wallet 0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296 (production maker 2aa53f4c), public Data API and Gamma, fees 0, cap-10 era only (the cap-5 era has no settled market yet).

Pre-registration: `PREREGISTRATION.txt`, committed at ed454f0 before any per-class number was computed. Script `scripts/loss_classes.py` (sha256 prefix 9b8892ea8031d872) ran once; output in `results.txt`. N = 15 tested bins, one-sided alpha 0.0033. The pass rule: at least 30 markets and 20 events, bootstrap upper bound below 0, both event halves negative, negative after dropping the worst 5.

Nearest misses (descriptive; each fails the multiplicity-adjusted upper bound, so neither is named):

| class | markets | net USDC | mean a market | upper bound | rules met (n, bound, halves, worst-5) |
|---|---|---|---|---|---|
| first fill priced 0.40-0.60 | 98 | -94.41 | -0.96 | +0.36 | 1011 |
| 5-10 unmatched at settlement | 52 | -55.20 | -1.06 | +0.73 | 1011 |

The same data show the first-fill band 0.20-0.40 at +44.06 (68 markets) and the matched pair cost above 1.00 at -58.81 (35 markets, halves disagree). These are single-bin reads from one week. They are leads for a pre-registered arm, never proof.

Power: unit sd 4.95 USDC. The checklist needs n* = 197 markets for a 1.00 USDC a market effect and 789 for 0.50 (z = 2). Production settles about 34 markets a day, so one effect of 1 USDC a market needs about 6 days of arm data.

Limits: one week and one account; classes were fixed before the per-class read, but the dev-manager descriptive reads (disclosed in the pre-registration) were not blind; bins overlap (a market sits in one bin per dimension, so bins are not additive); the removal counterfactual ignores how other markets would change; markets with a first fill before 12-14 12:24Z were dropped, unresolved markets excluded (6).
