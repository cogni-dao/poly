# kit/policy · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** draft

## Purpose

Presentational UI for copy-target policy controls — the user-facing surface over `polyCopyTradeTargets` (per-target active flag and copy policy). Composes into the dashboard and Research wallet detail. No fetching, no DB awareness, no business logic — pure props in, callback out.

## Pointers

- [Root AGENTS.md](../../../../../../AGENTS.md)
- [proj.poly-bet-sizer](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/work/projects/proj.poly-bet-sizer.md)
- [Sketch + current state](../../../../../../docs/design/poly-policy-ui/)
- [UI Implementation Guide](https://node-template.cognidao.org/knowledge/frontend-development)

## Boundaries

```json
{
  "layer": "components",
  "may_import": ["shared", "types"],
  "must_not_import": [
    "app",
    "features",
    "core",
    "ports",
    "adapters",
    "bootstrap"
  ]
}
```

## Public Surface

- **Exports:**
  - `TargetActiveToggle` — single-row enable/disable button for one copy-trade target. `active` prop is the source of truth; `onToggle` Promise rejection silently reverts.

## Conventions

- Both components are pure-props/callback; never own fetch, never import from `app/` or `features/`.
- Numeric inputs use `inputMode="decimal"`, NOT `type="number"` — the spinner UI is wrong for cents-precision USDC values.
- Save/toggle promise rejection contracts are documented per-component in their TSDoc headers; parents translate route errors into typed reject reasons.
- Visual idiom matches the existing Money page balances row (`bg-muted/40 px-3 py-2`, mono uppercase labels, tabular-nums values) — see `app/(app)/credits/TradingWalletPanel.tsx` for the parent card style.

## Responsibilities

- Own the visual + interaction layer for the policy surface.
- Stay testable in isolation — render with fixture props, assert callback shape.
- NOT in scope: API routes, React Query wiring, RLS, schema. Those live in `app/(app)/credits/` (Money page) and `features/wallet-analysis/` (Research detail) per task.0347.

## Notes

- No wallet-grant caps editor: grant numbers are not editable; money limits are the assignment guard `risk` ([grant-custody-limit-homes](https://poly.cognidao.org/knowledge/grant-custody-limit-homes)).
- The Input kit primitive is intentionally NOT used here: its CVA-only style contract conflicts with the bare borderless inline-edit treatment this surface needs. Raw `<input>` is fine within a single, audited kit family.
