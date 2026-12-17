# trader · AGENTS.md

## Metadata

- **Owners:** @derekg1729
- **Status:** active
- **Last reviewed:** 2026-12-17

## Purpose

Passive DB-less runtime configuration, HTTP reads and native health startup. No app-private imports, DSNs, signing, wallet or venue capability. index.ts composition belongs to the packaging owner.

## Public Surface

See exported TypeScript interfaces in this directory.

## Boundaries

Keep injected policy separate from native runtime composition.
