# poly-trading-runtime · AGENTS.md

## Metadata

- **Owners:** @derekg1729
- **Status:** active
- **Last reviewed:** 2026-12-17

## Purpose

Shared pure algorithm evaluation and passive replay. No DB, wallet, SDK, environment reads or process startup. Preserve the four maker planner files byte-for-byte; normal callers use evaluateAlgorithm. app files are compatibility exports.

## Public Surface

See exported TypeScript interfaces in this directory.

## Boundaries

Keep injected policy separate from native runtime composition.
