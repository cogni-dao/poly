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

## Committed v1 manifests

| Dataset ID | Family | R2 Root(s) | Markets / Events | `dev` (timed + untimed) | `val` | `lockbox` | Kickoff Range (UTC) |
| --- | --- | --- | ---: | --- | --- | --- | --- |
| `sports-preview-dec22-v1` | `regime-sport-strata` | `preview/99f98ef55d2f` (`671.4 MB`, `10,260` objs) | `144` / `48` | `25+1` ev (`93` m) | `11` ev (`37` m) | `11` ev (`14` m) | `2026-12-22 12:00..18:45` |
| `sports-preview-dec23-v1` | `regime-sport-strata` | `preview/719b0c7712ee` (`1,045.4 MB`, `19,120` objs) | `310` / `123` | `67+1` ev (`187` m) | `30` ev (`51` m) | `25` ev (`72` m) | `2026-12-23 01:00..13:10` |
| `multi-regime-preview-dec25-28-v1` | `custom-cohort` | `preview/cba2c57e97e9` (`591.5 MB`, `26,985` objs) + `preview/2eff17b03dec` (`104.1 MB`, `7,363` objs) | `237` / `78` | `25+31` ev (`126` m) | `11` ev (`57` m) | `11` ev (`54` m) | `2026-12-25 11:00..2026-12-28 19:00` |

All three manifests enforce `pnlFiltering: false`, canonicalized `-more-markets` sibling grouping, zero mixed-start events, zero `LOW_SPLIT_POWER` warnings (`>= 11` events per split), and zero cross-manifest lockbox overlap (`xi-jinping-out-before-2027` is untimed and routes strictly to `dev`). `sports-preview-dec22-v1` and `sports-preview-dec23-v1` lockboxes derive from warm FIT boots; `preview/cd7425ab858c` remains reserved untouched. `openingMid` is `null` (`"unknown"`) pending bounded first-frame tape scans, so `regime-close-games`, `regime-underdog`, and full non-truncated `rn1-overlap` remain pending.
