# cognition · AGENTS.md

Owns audience-aware cognition composition. Pure functions only; no HTTP, environment or persistence access.

Public surface: `bundle.ts` exports `RenderBundleInput` and `renderBundleMarkdown`. It consumes the shared knowledge-base composer; callers supply node-specific directives. Default rendering must remain unchanged. Worker projection and document editing belong here, never in the API adapter.
