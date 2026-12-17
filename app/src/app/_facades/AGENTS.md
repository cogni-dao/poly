# \_facades · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** draft
- **Last reviewed:** 2026-12-17

## Purpose

Thin app-layer wrappers that resolve dependencies, bind request context, map DTOs, wrap telemetry, and normalize errors. Facades never contain business logic.

## Pointers

- [Root AGENTS.md](../../../../../AGENTS.md)
- [Architecture](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/architecture.md)

## Boundaries

```json
{
  "layer": "app",
  "may_import": [
    "app",
    "features",
    "bootstrap",
    "contracts",
    "shared",
    "types"
  ],
  "must_not_import": ["adapters/server", "adapters/worker", "core"]
}
```

## Public Surface

- **Exports:** `scheduleOverview` (owned schedule summaries and counts), `beginMakerReview` (binds the verified scheduled identity to private review dependencies), `authenticateQualification / qualifyDeployment` (service-authenticated release qualification); feature facade functions for use-case coordination, including operator-attested identity nonce creation and redemption; `algorithmNetPnlGet` (authenticated app-role account-read transport), `getPublicJwks` (public key set or null; never exposes the signer)
- **Files considered API:** \*_/_.server.ts

## Ports (optional)

- **Uses ports:** Via bootstrap dependency resolution
- **Implements ports:** none
- **Contracts:** none

## Responsibilities

- This directory **does**: Validate input with contracts, resolve dependencies, map DTOs, add tracing/usage tracking
- This directory **does not**: Contain business logic, persistence, provider calls, or domain rules

## Usage

```bash
pnpm test tests/unit/app/_facades/
pnpm typecheck
```

## Standards

- File naming: `<feature>/<usecase>.server.ts` (Node-only code)
- Create when ≥2 endpoints share wiring; otherwise compose inline in routes. A single-endpoint facade is allowed when needed to satisfy the API resource boundary, which forbids routes from resolving native resources directly.
- Unit tests with mocked containers required

## Dependencies

- **Internal:** features/**/services/**, bootstrap/container, contracts, shared
- **External:** None (composition only)

## Change Protocol

- Update this file when **Exports** or boundaries change
- Bump **Last reviewed** date
- Ensure ESLint app-layer rules pass

## Notes

- Underscore prefix signals internal app code (not routes)
- Facades provide streaming variants when needed
