Run /test guidance for: #$ITEM

Keep #$ITEM bound to the current node; preserve all invocation arguments.
Read the complete owning test contract before deciding whether any test should be written or run:

```bash
set -euo pipefail
set -a
source "$(git rev-parse --show-toplevel)/.env.cogni"
set +a
operator_key="${COGNI_OPERATOR_NODE_API_KEY-${COGNI_OPERATOR_API_KEY-}}"
: "${operator_key:?saved operator credential required}"
body=$(curl -fsS --max-time 20 --retry 1 \
  -H "Authorization: Bearer $operator_key" \
  "https://cognidao.org/api/v1/knowledge/node-test-contract")
printf '%s\n' "$body" | jq -er '.content | select(type == "string" and length > 0)'
```

Use the saved canonical operator credential; the legacy alias applies only when
the canonical variable is absent. Never forward a sovereign node bearer or retry
another key or host after a 401/403.
Prioritize live E2E validation (`validate-candidate`) over unit tests. Author or edit
tests only for Pareto critical invariants, never chase coverage or run local
`pnpm test:ci` / workspace `pnpm typecheck` loops by default.
