# trading-runtime · AGENTS.md

## Metadata

- **Owners:** @derekg1729
- **Status:** active
- **Last reviewed:** 2026-12-17

## Purpose

Read-only bounded saved-fact SQL over the existing service-read pool. No app, feature or bootstrap imports; no pool creation or writes.

## Public Surface

See exported TypeScript interfaces in this directory.

## Boundaries

Keep injected policy separate from native runtime composition.
