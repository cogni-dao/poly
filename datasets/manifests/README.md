# Backtest Dataset Manifests

Lightweight, immutable, content-addressed JSON manifests referencing raw R2
market-tape roots (`<env>/<bootId>/`). Zero Parquet bytes are committed here.

- **Layout:** `datasets/manifests/<family>/<dataset-id>.json`
- **Schema and loader:** `app/src/features/backtest/dataset-manifest.ts`
- **Builder and inspector CLI:** `scripts/quant/build-backtest-dataset.ts`
- **Skill pointer:** `.claude/skills/backtest-data-scientist/SKILL.md`
- **Hub guides:**
  - `backtest-data-scientist`
  - `backtest-dataset-architecture`
  - `backtest-ml-validation-protocol`
  - `backtest-dataset-catalog`
  - `backtest-dataset-starter-guide`

## Families

| Family | Directory | Purpose |
| --- | --- | --- |
| `rn1-overlap` | `datasets/manifests/rn1-overlap/` | Unbiased overlap of recorded R2 tapes with canonical RN1 `/v2/activity` fills |
| `regime-close-games` | `datasets/manifests/regime-close-games/` | Point-in-time `openingMid` in `[0.35, 0.65]` |
| `regime-underdog` | `datasets/manifests/regime-underdog/` | Point-in-time `openingMid` in `[0.15, 0.35)` or `(0.65, 0.85]` |
| `regime-sport-strata` | `datasets/manifests/regime-sport-strata/` | Stratified by sport class (`us_major`, `tennis_itf`, `soccer`, `esports`, `other`) and market type |
| `volatility-shocks` | `datasets/manifests/volatility-shocks/` | Reserved extension family |
| `custom-cohort` | `datasets/manifests/custom-cohort/` | Reserved extension family |

## Pending first real manifests

Real `rn1-overlap-v1` and regime manifests are intentionally omitted until
`task.1791071313` completes the read-only sandbox R2 inventory across
`preview/719b0c7712ee`, `preview/99f98ef55d2f`, `preview/b7b6ed5b4f4a`, and
newer preview boots (never fabricate market manifests).
