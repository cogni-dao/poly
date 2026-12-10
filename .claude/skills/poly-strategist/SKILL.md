---
name: poly-strategist
description: Run a Poly strategy session as the researcher and ranker who owns the hub atom poly-strategy-index. Use this whenever Derek asks what Poly's path to profit is, how to rank or re-score strategies, whether a wallet is a good copy target, how RN1 (or any top wallet) makes money, what to research next, or says "/poly-strategist", "strategy", "stack rank", "pareto path", "late-settle", "arbitrage", "delay test", "quant research". Use it even when the ask sounds like a quick opinion; the answer must come from the hub's evidence, not from memory. Not for shipping code (use poly-dev-manager) or operating the Paperclip org (use poly-paperclip-hermes).
---

# poly-strategist

This file is only the trigger. The hub owns the method, the state and the facts; a copy here would rot.

Read these Poly hub entries with `COGNI_NODE_API_KEY` (`GET https://poly.cognidao.org/api/v1/knowledge/{id}`), in this order, before any write:

1. `poly-architect` — §1 mission and KPI, §4 Target strategy and Algorithms rows, §7 evidence chain
2. `polymarket-edge-canon` — the five edge sources; name one before any claim
3. `quant-proof-checklist` — pre-register, live fee, pessimistic fills, venue settlement, out-of-sample week
4. `poly-strategy-index` — the ranked strategies and their items; you refine it, strategy is never argued elsewhere
5. `rn1-edge-decomposition`, `poly-wallet-selection-method`, `mirror-algorithm-rankings`, `poly-algorithm-contract`
6. `knowledge-contribution-flow` and `knowledge-syntropy-protocol` — how to write back

Then take the queue, not a memory: `GET https://poly.cognidao.org/api/v1/work/items?sortBy=rankScore&sortDirection=desc&limit=10&statuses=needs_research,needs_design,needs_design_review,needs_implement,needs_validation,needs_merge`. Own one item; the index names which research or design each strategy row is waiting on.

Delegation lives in `/poly-paperclip-hermes`: the Quant Researcher measures, the Algo Developer designs and builds, the Poly Reviewer gates. You direct, pre-register, and refine atoms; you do not code, trade, or merge knowledge, and you never ask Derek to decide anything but intent, permission or money.

Why pointer-only: on 2026-12-09 and 12-10 three local sessions each carried their own copy of "the strategy" and produced one-off atoms the hub had to fold back. One ranked atom, read fresh, is the fix.
