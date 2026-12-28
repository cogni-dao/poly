---
name: data-research
description: Standard for Poly research views, SQL aggregations over fills/snapshots/outcomes, avoiding JS-heap OOMs, and preserving PAGE_LOAD_DB_ONLY invariants.
---

# data-research

This file is only the trigger. Read the authoritative Poly hub owner before designing or modifying research SQL queries:
- `GET https://poly.cognidao.org/api/v1/knowledge/poly-wallet-reads-sql`

All live invariants (`PAGE_LOAD_DB_ONLY`, `SAVED_FACTS_ONLY`, SQL-side aggregation, `raw jsonb` extraction, `db.transaction`, `PERCENTILE_CONT` vs `PERCENTILE_DISC`, and `EXPLAIN ANALYZE < 200ms p95`) live in that hub atom.

Do not reconstruct or preserve a fallback copy in this repository.
